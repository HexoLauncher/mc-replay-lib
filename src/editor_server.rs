//! Local HTTP server for the MC Replay editor and launcher.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fmt;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Value, json};

use crate::Marker;
use crate::archive_edit::ArchiveEdits;
use crate::block_icons::{self, BlockIconCache};
use crate::editor_api::{EditorSession, export_camera_json, import_camera_json};
use crate::free_camera::FreeCameraTrack;
pub use crate::preview_clients::{PreviewClient, PreviewNeed, RecordingVersion};
use crate::preview_clients::{self, PreviewNeedKey};
use crate::timeline_io::{camera_track_to_markers, markers_to_camera_track};

const MAX_UPLOAD_BYTES: usize = 512 * 1024 * 1024;

/// Callback invoked when the open recording needs a preview client that is missing or unreachable.
pub type PreviewProvider = Arc<dyn Fn(PreviewNeed) + Send + Sync>;

/// Configuration for one HTTP server and its recording session.
#[derive(Clone)]
pub struct EditorServerConfig {
    pub host: String,
    /// Set to zero to have the OS pick an available port.
    pub port: u16,
    /// An optional recording to open before accepting requests.
    pub initial_recording: Option<PathBuf>,
    /// Directory served at `/editor/`, defaulting to `editor/dist`. Use `None` for API-only mode.
    pub static_root: Option<PathBuf>,
    /// Directory served at `/demo/` when static serving is enabled.
    pub demo_root: Option<PathBuf>,
    /// Accepted browser origins. Use exact origins or the loopback patterns
    /// `http://localhost:*` and `http://127.0.0.1:*`.
    pub allowed_origins: Vec<String>,
    /// Initial runtime preview client table. When `None`, `preview-clients.json` (or built-in
    /// defaults) is loaded once at server startup as the initial table.
    pub preview_clients: Option<Vec<PreviewClient>>,
    /// Optional provider hook notified when the open recording needs a preview client that is
    /// not yet registered or cannot be reached.
    pub preview_provider: Option<PreviewProvider>,
    /// Optional explicit Minecraft client JAR used to render `/api/blocks/icon`.
    /// When `None`, installed launcher JARs are discovered automatically.
    pub client_jar: Option<PathBuf>,
    /// Internal test hook invoked inside `POST /api/replay/terrain.mesh` before meshing.
    #[doc(hidden)]
    pub on_terrain_mesh_hook: Option<Arc<dyn Fn() + Send + Sync>>,
    /// Internal test hook replacing OS file-manager spawning in `POST /api/reveal`.
    #[doc(hidden)]
    pub on_reveal_hook: Option<Arc<dyn Fn(&Path) -> Result<(), String> + Send + Sync>>,
}

impl fmt::Debug for EditorServerConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("EditorServerConfig")
            .field("host", &self.host)
            .field("port", &self.port)
            .field("initial_recording", &self.initial_recording)
            .field("static_root", &self.static_root)
            .field("demo_root", &self.demo_root)
            .field("allowed_origins", &self.allowed_origins)
            .field("preview_clients", &self.preview_clients)
            .field(
                "preview_provider",
                &self.preview_provider.as_ref().map(|_| "<callback>"),
            )
            .field("client_jar", &self.client_jar)
            .field(
                "on_terrain_mesh_hook",
                &self.on_terrain_mesh_hook.as_ref().map(|_| "<hook>"),
            )
            .field(
                "on_reveal_hook",
                &self.on_reveal_hook.as_ref().map(|_| "<hook>"),
            )
            .finish()
    }
}

impl Default for EditorServerConfig {
    fn default() -> Self {
        let workspace = std::env::current_dir()
            .ok()
            .filter(|cwd| cwd.join("editor/index.html").is_file())
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")));
        Self {
            host: "127.0.0.1".into(),
            port: 7878,
            initial_recording: None,
            static_root: Some(workspace.join("editor/dist")),
            demo_root: Some(workspace.join("demo")),
            allowed_origins: [
                "https://tauri.localhost",
                "http://tauri.localhost",
                "tauri://localhost",
                "http://localhost:*",
                "http://127.0.0.1:*",
            ]
            .map(String::from)
            .into(),
            preview_clients: None,
            preview_provider: None,
            client_jar: None,
            on_terrain_mesh_hook: None,
            on_reveal_hook: None,
        }
    }
}

/// Thread-safe runtime registry for preview clients, provider hook, and startup progress.
#[derive(Clone)]
pub struct PreviewRegistry {
    inner: Arc<PreviewRegistryInner>,
}

struct PreviewRegistryInner {
    state: Mutex<PreviewRegistryState>,
    bridge_opened: Arc<Mutex<Option<String>>>,
}

struct PreviewRegistryState {
    clients: Vec<PreviewClient>,
    config_path: Option<PathBuf>,
    config_error: Option<String>,
    provider: Option<PreviewProvider>,
    starting: HashMap<PreviewNeedKey, StartingEntry>,
    in_flight: HashSet<PreviewNeedKey>,
}

struct StartingEntry {
    need: PreviewNeed,
    message: Option<String>,
}

impl PreviewRegistry {
    fn from_config(
        initial_clients: Option<Vec<PreviewClient>>,
        provider: Option<PreviewProvider>,
        bridge_opened: Arc<Mutex<Option<String>>>,
    ) -> Self {
        let (clients, config_path, config_error) = match initial_clients {
            Some(list) => (list, None, None),
            None => match preview_clients::load_clients() {
                Ok((list, path)) => (list, path, None),
                Err(err) => (Vec::new(), None, Some(err)),
            },
        };
        Self {
            inner: Arc::new(PreviewRegistryInner {
                state: Mutex::new(PreviewRegistryState {
                    clients,
                    config_path,
                    config_error,
                    provider,
                    starting: HashMap::new(),
                    in_flight: HashSet::new(),
                }),
                bridge_opened,
            }),
        }
    }

    /// Replaces the entire preview client table at runtime.
    pub fn set_clients(&self, clients: Vec<PreviewClient>) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.clients = clients;
        guard.config_path = None;
        guard.config_error = None;
        let satisfied: Vec<PreviewNeedKey> = guard
            .starting
            .iter()
            .filter(|(_, entry)| {
                let rec = entry.need.as_recording_version();
                preview_clients::route(&guard.clients, &rec).is_ok()
            })
            .map(|(k, _)| k.clone())
            .collect();
        for key in satisfied {
            guard.starting.remove(&key);
            guard.in_flight.remove(&key);
        }
        drop(guard);
        self.clear_bridge_opened();
    }

    /// Inserts or updates one preview client at runtime (matching by `instance` or backend/version).
    pub fn upsert_client(&self, client: PreviewClient) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.config_error = None;
        if let Some(existing) = guard.clients.iter_mut().find(|c| {
            c.instance == client.instance
                || (c.backend == client.backend
                    && c.minecraft == client.minecraft
                    && c.protocol() == client.protocol())
        }) {
            *existing = client.clone();
        } else {
            guard.clients.push(client.clone());
        }
        let satisfied: Vec<PreviewNeedKey> = guard
            .starting
            .iter()
            .filter(|(_, entry)| entry.need.matches_client(&client))
            .map(|(k, _)| k.clone())
            .collect();
        for key in satisfied {
            guard.starting.remove(&key);
            guard.in_flight.remove(&key);
        }
        let need_key = PreviewNeed::new(
            client.backend.clone(),
            Some(client.minecraft.clone()),
            client.protocol(),
        )
        .key();
        guard.in_flight.remove(&need_key);
        drop(guard);
        self.clear_bridge_opened();
    }

    /// Removes any preview client whose `instance` or `address` matches `instance_or_address`.
    pub fn remove_client(&self, instance_or_address: &str) -> bool {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let before = guard.clients.len();
        guard
            .clients
            .retain(|c| c.instance != instance_or_address && c.address != instance_or_address);
        let removed = guard.clients.len() != before;
        drop(guard);
        if removed {
            self.clear_bridge_opened();
        }
        removed
    }

    /// Returns a snapshot of the currently registered preview clients.
    pub fn clients(&self) -> Vec<PreviewClient> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clients
            .clone()
    }

    /// Installs or clears the preview provider hook.
    pub fn set_provider(&self, provider: Option<PreviewProvider>) {
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .provider = provider;
    }

    /// Marks a preview client need as currently starting with an optional progress message.
    /// While marked starting, duplicate provider notifications for the same need are suppressed.
    pub fn set_starting(&self, need: PreviewNeed, message: Option<String>) {
        let key = need.key();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.in_flight.insert(key.clone());
        guard.starting.insert(key, StartingEntry { need, message });
    }

    /// Clears the starting state and deduplication marker for `need` (e.g. after failure or cancel).
    pub fn clear_starting(&self, need: &PreviewNeed) {
        let key = need.key();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.starting.remove(&key);
        guard.in_flight.remove(&key);
    }

    /// Clears all starting states and deduplication markers.
    pub fn clear_all_starting(&self) {
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.starting.clear();
        guard.in_flight.clear();
    }

    /// Returns `Some(progress)` if `need` is currently marked as starting.
    pub fn starting_message(&self, need: &PreviewNeed) -> Option<Option<String>> {
        let key = need.key();
        self.inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .starting
            .get(&key)
            .map(|entry| entry.message.clone())
    }

    fn snapshot_clients(&self) -> Result<(Vec<PreviewClient>, Option<PathBuf>), String> {
        let guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(err) = &guard.config_error {
            return Err(err.clone());
        }
        Ok((guard.clients.clone(), guard.config_path.clone()))
    }

    fn mark_online(&self, need: &PreviewNeed) {
        let key = need.key();
        let mut guard = self
            .inner
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.starting.remove(&key);
        guard.in_flight.remove(&key);
    }

    fn notify_need(&self, recording: &RecordingVersion) {
        let need = PreviewNeed::from_recording(recording);
        let key = need.key();
        let provider = {
            let mut guard = self
                .inner
                .state
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if guard.in_flight.contains(&key) || guard.starting.contains_key(&key) {
                return;
            }
            let Some(provider) = guard.provider.clone() else {
                return;
            };
            guard.in_flight.insert(key);
            provider
        };
        // Invoke provider outside the lock so it can call set_starting / upsert_client safely.
        provider(need);
    }

    fn clear_bridge_opened(&self) {
        if let Ok(mut opened) = self.inner.bridge_opened.lock() {
            *opened = None;
        }
    }
}

/// Owns the listening thread. Dropping the handle shuts down the server.
pub struct EditorServerHandle {
    address: SocketAddr,
    shutdown: Arc<ShutdownState>,
    preview: PreviewRegistry,
    thread: Option<JoinHandle<io::Result<()>>>,
}

impl EditorServerHandle {
    pub fn local_addr(&self) -> SocketAddr {
        self.address
    }

    pub fn port(&self) -> u16 {
        self.address.port()
    }

    /// Returns a cloneable, thread-safe handle to the runtime preview client registry.
    pub fn preview_registry(&self) -> PreviewRegistry {
        self.preview.clone()
    }

    pub fn set_preview_clients(&self, clients: Vec<PreviewClient>) {
        self.preview.set_clients(clients);
    }

    pub fn upsert_preview_client(&self, client: PreviewClient) {
        self.preview.upsert_client(client);
    }

    pub fn remove_preview_client(&self, instance_or_address: &str) -> bool {
        self.preview.remove_client(instance_or_address)
    }

    pub fn preview_clients(&self) -> Vec<PreviewClient> {
        self.preview.clients()
    }

    pub fn set_preview_provider(&self, provider: Option<PreviewProvider>) {
        self.preview.set_provider(provider);
    }

    pub fn set_preview_starting(&self, need: PreviewNeed, message: Option<String>) {
        self.preview.set_starting(need, message);
    }

    pub fn clear_preview_starting(&self, need: &PreviewNeed) {
        self.preview.clear_starting(need);
    }

    pub fn clear_all_preview_starting(&self) {
        self.preview.clear_all_starting();
    }

    /// Close the listener and active sockets, then join the workers.
    /// A recording operation already executing may finish before this returns.
    pub fn stop(&mut self) -> io::Result<()> {
        self.shutdown.interrupt();
        if self
            .thread
            .as_ref()
            .is_some_and(|thread| !thread.is_finished())
        {
            // Wake a blocking accept, including when the listener is bound to all interfaces.
            let ip = match self.address.ip() {
                IpAddr::V4(ip) if ip.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
                IpAddr::V6(ip) if ip.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
                ip => ip,
            };
            let wake = SocketAddr::new(ip, self.port());
            let _ = TcpStream::connect_timeout(&wake, Duration::from_millis(250));
        }
        self.join()
    }

    /// Run the server in the foreground until the listener exits.
    pub fn wait(mut self) -> io::Result<()> {
        self.join()
    }

    fn join(&mut self) -> io::Result<()> {
        match self.thread.take() {
            Some(thread) => thread
                .join()
                .map_err(|_| io::Error::other("editor server thread panicked"))?,
            None => Ok(()),
        }
    }
}

impl Drop for EditorServerHandle {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// Bind and start the HTTP server. The returned port is ready to use.
pub fn spawn(mut config: EditorServerConfig) -> io::Result<EditorServerHandle> {
    let listener = TcpListener::bind((config.host.as_str(), config.port))?;
    let address = listener.local_addr()?;
    let session =
        config
            .initial_recording
            .take()
            .and_then(|path| match EditorSession::open(&path) {
                Ok(session) => {
                    println!("Loaded initial recording: {}", path.display());
                    Some(Arc::new(session))
                }
                Err(error) => {
                    eprintln!("Warning: failed to open {}: {error}", path.display());
                    None
                }
            });
    let shutdown = Arc::new(ShutdownState::default());
    let bridge_opened = Arc::new(Mutex::new(None));
    let preview = PreviewRegistry::from_config(
        config.preview_clients.take(),
        config.preview_provider.take(),
        Arc::clone(&bridge_opened),
    );
    let block_icons = BlockIconCache::new(config.client_jar.clone());
    let state = Arc::new(ServerState {
        config,
        session: RwLock::new(session),
        bridge_opened,
        bridge_save_lock: RwLock::new(()),
        preview: preview.clone(),
        block_icons,
        shutdown: Arc::clone(&shutdown),
    });
    let thread = thread::Builder::new()
        .name("mc-replay-editor".into())
        .spawn(move || serve(listener, state))?;
    Ok(EditorServerHandle {
        address,
        shutdown,
        preview,
        thread: Some(thread),
    })
}

struct ServerState {
    config: EditorServerConfig,
    /// Only locked briefly to clone or swap the `Arc<EditorSession>`, never during computation or I/O.
    session: RwLock<Option<Arc<EditorSession>>>,
    bridge_opened: Arc<Mutex<Option<String>>>,
    /// Write-locked across `POST /api/replay/save` (close -> overwrite -> reopen) so concurrent
    /// preview frame/reopen requests cannot re-open the archive on the bridge mid-save.
    bridge_save_lock: RwLock<()>,
    preview: PreviewRegistry,
    block_icons: BlockIconCache,
    shutdown: Arc<ShutdownState>,
}

impl ServerState {
    fn current_session(&self) -> Result<Option<Arc<EditorSession>>, String> {
        let guard = self.session.read().map_err(|_| "session lock poisoned")?;
        Ok(guard.as_ref().map(Arc::clone))
    }

    fn require_session(&self, empty_msg: &'static str) -> Result<Arc<EditorSession>, String> {
        self.current_session()?.ok_or_else(|| empty_msg.to_owned())
    }
}

fn serve(listener: TcpListener, state: Arc<ServerState>) -> io::Result<()> {
    let mut workers: Vec<JoinHandle<()>> = Vec::new();
    let result = loop {
        let mut index = 0;
        while index < workers.len() {
            if workers[index].is_finished() {
                let _ = workers.swap_remove(index).join();
            } else {
                index += 1;
            }
        }
        if state.shutdown.stopped.load(Ordering::Acquire) {
            break Ok(());
        }
        match listener.accept() {
            Ok(_) if state.shutdown.stopped.load(Ordering::Acquire) => break Ok(()),
            Ok((stream, _)) => {
                let state = Arc::clone(&state);
                match thread::Builder::new().spawn(move || {
                    let _ = handle_connection(stream, &state);
                }) {
                    Ok(worker) => workers.push(worker),
                    Err(error) => break Err(error),
                }
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::Interrupted | io::ErrorKind::ConnectionAborted
                ) => {}
            Err(error) => break Err(error),
        }
    };
    drop(listener);
    state.shutdown.interrupt();
    for worker in workers {
        let _ = worker.join();
    }
    result
}

#[derive(Default)]
struct ShutdownState {
    stopped: AtomicBool,
    sockets: Mutex<ActiveSockets>,
}

#[derive(Default)]
struct ActiveSockets {
    next_id: usize,
    streams: BTreeMap<usize, TcpStream>,
}

impl ShutdownState {
    fn track(&self, stream: &TcpStream) -> io::Result<TrackedSocket<'_>> {
        let mut active = self.sockets.lock().unwrap_or_else(|e| e.into_inner());
        if self.stopped.load(Ordering::Acquire) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "editor server stopping",
            ));
        }
        let id = active.next_id;
        active.next_id = id.wrapping_add(1);
        active.streams.insert(id, stream.try_clone()?);
        Ok(TrackedSocket { shutdown: self, id })
    }

    fn interrupt(&self) {
        self.stopped.store(true, Ordering::Release);
        let active = self.sockets.lock().unwrap_or_else(|e| e.into_inner());
        for stream in active.streams.values() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

struct TrackedSocket<'a> {
    shutdown: &'a ShutdownState,
    id: usize,
}

impl Drop for TrackedSocket<'_> {
    fn drop(&mut self) {
        self.shutdown
            .sockets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .streams
            .remove(&self.id);
    }
}

#[derive(Deserialize)]
struct OpenReplayRequest {
    path: String,
    #[serde(default = "default_radius")]
    radius: i32,
}
fn default_radius() -> i32 {
    6
}

#[derive(Deserialize)]
struct SaveReplayRequest {
    #[serde(default)]
    output_path: Option<String>,
    #[serde(default)]
    edits: ArchiveEdits,
}

#[derive(Deserialize)]
struct ExportTrackRequest {
    format: String,
    track: FreeCameraTrack,
    #[serde(default)]
    markers: Option<Vec<Marker>>,
}

#[derive(Deserialize)]
struct MarkersConvertRequest {
    markers: Vec<Marker>,
    #[serde(default = "default_fov")]
    fov_deg: f64,
}
fn default_fov() -> f64 {
    70.0
}

struct HttpRequest {
    method: String,
    path: String,
    query: BTreeMap<String, String>,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<HttpRequest> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(stream.try_clone().ok()?);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).ok()? == 0 {
        return None;
    }
    let mut parts = request_line.trim_end().split_whitespace();
    let method = parts.next()?.to_uppercase();
    let raw_target = parts.next()?;

    let (raw_path, raw_query) = match raw_target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (raw_target, ""),
    };
    let path = percent_decode(raw_path);
    let query = parse_query(raw_query);

    let mut headers = BTreeMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_len > MAX_UPLOAD_BYTES {
        return None;
    }
    let mut body = vec![0u8; content_len];
    if content_len > 0 {
        reader.read_exact(&mut body).ok()?;
    }

    Some(HttpRequest {
        method,
        path,
        query,
        headers,
        body,
    })
}

fn handle_connection(mut stream: TcpStream, server: &ServerState) -> io::Result<()> {
    stream.set_nonblocking(false)?;
    stream.set_write_timeout(Some(Duration::from_secs(30)))?;
    let _socket = server.shutdown.track(&stream)?;
    let Some(req) = read_request(&mut stream) else {
        return Ok(());
    };

    let origin = req.headers.get("origin").map(String::as_str);
    let allowed_origin =
        origin.filter(|origin| origin_allowed(origin, &server.config.allowed_origins));
    let preflight = req.method == "OPTIONS";
    let mut response = ResponseWriter {
        stream: &mut stream,
        origin: allowed_origin,
        preflight,
        private_network: preflight
            && req
                .headers
                .get("access-control-request-private-network")
                .is_some_and(|value| value.eq_ignore_ascii_case("true")),
    };

    if origin.is_some() && allowed_origin.is_none() {
        return response.write(403, "text/plain", b"Forbidden origin", &[]);
    }
    if preflight {
        if !preflight_allowed(&req) {
            return response.write(403, "text/plain", b"Forbidden preflight", &[]);
        }
        return response.write(204, "text/plain", &[], &[]);
    }
    if req.path.starts_with("/api/") {
        return handle_api(&mut response, &req, server);
    }

    serve_static(&mut response, &server.config, &req)
}

fn handle_api(
    response: &mut ResponseWriter<'_>,
    req: &HttpRequest,
    server: &ServerState,
) -> io::Result<()> {
    let res: Result<ApiReply, String> = (|| match (req.method.as_str(), req.path.as_str()) {
        ("POST", "/api/replay/frame") => {
            let payload: Value = serde_json::from_slice(&req.body).map_err(|e| e.to_string())?;
            let session = server.require_session("請先開啟錄影檔")?;
            let rec_path = session.path().to_path_buf();
            let recording = session.recording_version();

            // Accept either direct pose fields or legacy `track` wrapper
            let (replay_ms, pos, fwd, roll_deg, fov_deg) = if payload.get("position").is_some() {
                let p = [
                    payload["position"][0].as_f64().unwrap_or(0.0),
                    payload["position"][1].as_f64().unwrap_or(80.0),
                    payload["position"][2].as_f64().unwrap_or(0.0),
                ];
                let f = [
                    payload["forward"][0].as_f64().unwrap_or(0.0),
                    payload["forward"][1].as_f64().unwrap_or(0.0),
                    payload["forward"][2].as_f64().unwrap_or(-1.0),
                ];
                (
                    payload["replay_ms"].as_u64().unwrap_or(0),
                    p,
                    f,
                    payload["roll_deg"].as_f64().unwrap_or(0.0),
                    payload["fov_deg"].as_f64().unwrap_or(70.0),
                )
            } else {
                let track: FreeCameraTrack =
                    serde_json::from_value(payload["track"].clone()).map_err(|e| e.to_string())?;
                track.validate().map_err(|e| e.to_string())?;
                let sample = track.sample(0).ok_or("empty camera track")?;
                (
                    sample.replay_ms.round().max(0.0) as u64,
                    sample.pose.position,
                    sample.pose.forward(),
                    sample.pose.roll_deg(),
                    sample.pose.fov_deg,
                )
            };

            let width = payload["width"].as_u64().unwrap_or(800).clamp(240, 1600) as u32;
            let height = payload["height"].as_u64().unwrap_or(450).clamp(135, 900) as u32;

            // Frames come from the resident Minecraft client running the mc-replay-bridge mod.
            let mut bridge_body = json!({
                "replay_ms": replay_ms,
                "position": pos,
                "forward": fwd,
                "roll_deg": roll_deg,
                "fov_deg": fov_deg,
                "width": width,
                "height": height,
            });
            // View settings pass through to the client (render distance in chunks, fog and shaders on/off).
            if let Some(chunks) = payload["render_distance"].as_u64() {
                bridge_body["render_distance"] = json!(chunks.clamp(2, 32));
            }
            if let Some(fog) = payload["fog"].as_bool() {
                bridge_body["fog"] = json!(fog);
            }
            if let Some(shaders) = payload["shaders"].as_bool() {
                bridge_body["shaders"] = json!(shaders);
            }
            for key in ["interactive", "wait_terrain", "depth"] {
                if let Some(value) = payload[key].as_bool() {
                    bridge_body[key] = json!(value);
                }
            }
            if let Some(frames) = payload["max_wait_frames"].as_u64() {
                bridge_body["max_wait_frames"] = json!(frames.clamp(1, 600));
            }
            let need = PreviewNeed::from_recording(&recording);
            if let Some(progress) = server.preview.starting_message(&need) {
                return Ok(ApiReply::StatusJson(
                    503,
                    json!({
                        "ok": false,
                        "starting": true,
                        "progress": progress,
                        "error": progress.unwrap_or_else(|| "預覽客戶端啟動中…".to_owned()),
                    }),
                ));
            }
            let (clients, _) = server.preview.snapshot_clients()?;
            let client = match preview_clients::route(&clients, &recording) {
                Ok(client) => client,
                Err(message) => {
                    server.preview.notify_need(&recording);
                    if let Some(progress) = server.preview.starting_message(&need) {
                        return Ok(ApiReply::StatusJson(
                            503,
                            json!({
                                "ok": false,
                                "starting": true,
                                "progress": progress,
                                "error": progress.unwrap_or_else(|| "預覽客戶端啟動中…".to_owned()),
                            }),
                        ));
                    }
                    return Err(message);
                }
            };
            match client_bridge_frame(client, &recording, &rec_path, &bridge_body, server)? {
                BridgeFrameReply::Frame(mime, bytes, headers) => Ok(ApiReply::Binary {
                    mime,
                    bytes,
                    headers,
                }),
                BridgeFrameReply::StatusJson(code, val) => Ok(ApiReply::StatusJson(code, val)),
                BridgeFrameReply::Unreachable => {
                    server.preview.notify_need(&recording);
                    if let Some(progress) = server.preview.starting_message(&need) {
                        return Ok(ApiReply::StatusJson(
                            503,
                            json!({
                                "ok": false,
                                "starting": true,
                                "progress": progress,
                                "error": progress.unwrap_or_else(|| "預覽客戶端啟動中…".to_owned()),
                            }),
                        ));
                    }
                    Err(format!(
                        "找不到 Minecraft {} 預覽客戶端（{}）。請先啟動 {} 實例",
                        client.minecraft, client.address, client.instance
                    ))
                }
            }
        }
        ("GET", "/api/preview/mask") => {
            proxy_bridge_json(server, "GET", "/mask", b"", Duration::from_secs(10))
        }
        ("POST", "/api/preview/mask") => {
            proxy_bridge_json(server, "POST", "/mask", &req.body, Duration::from_secs(10))
        }
        ("GET", "/api/preview/export") => {
            proxy_bridge_json(server, "GET", "/export", b"", Duration::from_secs(10))
        }
        ("POST", "/api/preview/export") => {
            proxy_bridge_json(server, "POST", "/export", &req.body, Duration::from_secs(30))
        }
        ("POST", "/api/preview/export/cancel") => proxy_bridge_json(
            server,
            "POST",
            "/export/cancel",
            b"",
            Duration::from_secs(10),
        ),
        ("POST", "/api/preview/reopen") => proxy_bridge_reopen(server),
        ("GET", "/api/preview/status") => {
            // Cheap probe for the UI badge; never opens a recording. Probes the client
            // the open recording routes to (the first configured one when none is open).
            let recording = server
                .current_session()?
                .map(|s| s.recording_version());
            let need = recording.as_ref().map(PreviewNeed::from_recording);
            let (clients, config) = server.preview.snapshot_clients()?;
            let config = config.map(|p| p.display().to_string());
            let routed = match &recording {
                Some(r) => preview_clients::route(&clients, r),
                None => clients
                    .first()
                    .ok_or_else(|| "preview-clients.json 沒有任何客戶端".to_owned()),
            };
            let client = match routed {
                Ok(client) => client,
                Err(message) => {
                    if let Some(r) = &recording {
                        server.preview.notify_need(r);
                    }
                    if let Some(need) = &need
                        && let Some(progress) = server.preview.starting_message(need)
                    {
                        return Ok(ApiReply::Json(json!({
                            "ok": true,
                            "online": false,
                            "starting": true,
                            "progress": progress,
                            "backend": need.backend,
                            "minecraft": need.minecraft,
                            "recording_minecraft": need.minecraft,
                            "config": config,
                        })));
                    }
                    let r = recording.as_ref();
                    return Ok(ApiReply::Json(json!({
                        "ok": true,
                        "online": false,
                        "starting": false,
                        "unsupported": true,
                        "error": message,
                        "backend": r.map(|r| r.backend),
                        "minecraft": r.and_then(|r| r.minecraft.clone()),
                        "config": config,
                    })));
                }
            };
            let info = json!({
                "ok": true,
                "backend": client.backend,
                "minecraft": client.minecraft,
                "instance": client.instance,
                "recording_minecraft": recording.as_ref().and_then(|r| r.minecraft.clone()),
                "config": config,
            });
            let addr = client.address.clone();
            match bridge_http(
                &addr,
                "GET",
                "/status",
                b"",
                Duration::from_millis(250),
                Duration::from_secs(3),
                &server.shutdown,
            ) {
                Ok((200, _, body)) => {
                    if let Some(need) = &need {
                        server.preview.mark_online(need);
                    }
                    let status: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    Ok(ApiReply::Json(merge(
                        info,
                        json!({ "online": true, "starting": false, "address": addr, "client": status }),
                    )))
                }
                _ => {
                    if let Some(r) = &recording {
                        server.preview.notify_need(r);
                    }
                    if let Some(need) = &need
                        && let Some(progress) = server.preview.starting_message(need)
                    {
                        return Ok(ApiReply::Json(merge(
                            info,
                            json!({
                                "online": false,
                                "starting": true,
                                "progress": progress,
                                "address": addr,
                            }),
                        )));
                    }
                    Ok(ApiReply::Json(merge(
                        info,
                        json!({ "online": false, "starting": false, "address": addr }),
                    )))
                }
            }
        }
        ("GET", "/api/blocks") => {
            let recording_protocol = server
                .current_session()?
                .and_then(|s| s.recording_version().protocol);
            let (protocol, blocks) = crate::terrain::block_names_for_protocol(recording_protocol);
            Ok(ApiReply::Json(json!({
                "ok": true,
                "protocol": protocol,
                "blocks": blocks,
            })))
        }
        ("GET", "/api/blocks/icon") => {
            let id = req.query.get("id").map(String::as_str).unwrap_or("");
            block_icons::validate_block_id(id).map_err(str::to_owned)?;
            let recording_version = server
                .current_session()?
                .and_then(|s| s.recording_version().minecraft);
            match server
                .block_icons
                .render_svg(id, recording_version.as_deref())
            {
                Some(svg) => Ok(ApiReply::Binary {
                    mime: "image/svg+xml",
                    bytes: svg.as_ref().clone(),
                    headers: vec![("Cache-Control", "max-age=86400".to_owned())],
                }),
                None => Ok(ApiReply::StatusJson(
                    404,
                    json!({ "ok": false, "error": format!("block icon unavailable: {id}") }),
                )),
            }
        }
        ("GET", "/api/status") => {
            let session = server.current_session()?;
            let summary = match session.as_deref() {
                Some(session) => Some(session.summary(6).map_err(|e| e.to_string())?),
                None => None,
            };
            Ok(ApiReply::Json(json!({
                "ok": true,
                "has_replay": summary.is_some(),
                "summary": summary,
            })))
        }
        ("POST", "/api/replay/open") => {
            let payload: OpenReplayRequest =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let cleaned = payload.path.trim().trim_matches('"');
            if cleaned.is_empty() {
                return Err("path cannot be empty".into());
            }
            let session = Arc::new(EditorSession::open(cleaned).map_err(|e| e.to_string())?);
            let recording = session.recording_version();
            let summary = session.summary(payload.radius).map_err(|e| e.to_string())?;
            {
                let mut guard = server
                    .session
                    .write()
                    .map_err(|_| "session lock poisoned")?;
                *guard = Some(session);
            }
            if let Ok((clients, _)) = server.preview.snapshot_clients()
                && preview_clients::route(&clients, &recording).is_err()
            {
                server.preview.notify_need(&recording);
            }
            Ok(ApiReply::Json(json!({ "ok": true, "summary": summary })))
        }
        ("POST", "/api/replay/upload") => {
            if req.body.is_empty() {
                return Err("empty upload payload".into());
            }
            let name = req
                .query
                .get("name")
                .map(String::as_str)
                .unwrap_or("recording.mcpr");
            let radius = req
                .query
                .get("radius")
                .and_then(|s| s.parse::<i32>().ok())
                .unwrap_or(6);
            let session = Arc::new(
                EditorSession::from_uploaded_bytes(name, &req.body).map_err(|e| e.to_string())?,
            );
            let recording = session.recording_version();
            let summary = session.summary(radius).map_err(|e| e.to_string())?;
            {
                let mut guard = server
                    .session
                    .write()
                    .map_err(|_| "session lock poisoned")?;
                *guard = Some(session);
            }
            if let Ok((clients, _)) = server.preview.snapshot_clients()
                && preview_clients::route(&clients, &recording).is_err()
            {
                server.preview.notify_need(&recording);
            }
            Ok(ApiReply::Json(json!({ "ok": true, "summary": summary })))
        }
        ("POST", "/api/replay/terrain.mesh") => {
            // {"time_ms", "center": [cx, cz] | null, "radius", "known": [[cx, cz, key], ...]}
            let payload: Value = serde_json::from_slice(&req.body).map_err(|e| e.to_string())?;
            let session = server.require_session("尚未載入任何錄影檔")?;
            let center = payload["center"]
                .as_array()
                .and_then(|c| Some((c.first()?.as_i64()? as i32, c.get(1)?.as_i64()? as i32)));
            let radius = payload["radius"].as_i64().unwrap_or(12).clamp(1, 64) as i32;
            let time_ms = payload["time_ms"].as_f64().unwrap_or(0.0).max(0.0) as u64;
            let known: std::collections::HashMap<(i32, i32), u32> = payload["known"]
                .as_array()
                .map(|list| {
                    list.iter()
                        .filter_map(|e| {
                            let e = e.as_array()?;
                            Some((
                                (e.first()?.as_i64()? as i32, e.get(1)?.as_i64()? as i32),
                                e.get(2)?.as_u64()? as u32,
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default();
            if let Some(hook) = &server.config.on_terrain_mesh_hook {
                hook();
            }
            let terrain = session
                .live_terrain(time_ms, center, radius, &known)
                .map_err(|e| e.to_string())?;
            Ok(ApiReply::Binary {
                mime: "application/octet-stream",
                bytes: terrain.bytes,
                headers: vec![
                    ("X-Terrain-Chunks", terrain.chunk_count.to_string()),
                    ("X-Terrain-Sent-Chunks", terrain.sent_chunks.to_string()),
                    ("X-Terrain-Quads", terrain.quad_count.to_string()),
                    ("X-Terrain-Loaded-Chunks", terrain.loaded_chunks.to_string()),
                    ("X-Terrain-Colours", terrain.colours_known.to_string()),
                    ("X-Terrain-Elapsed-Ms", format!("{:.1}", terrain.elapsed_ms)),
                ],
            })
        }
        ("GET", "/api/replay/occupancy") => {
            // ?time_ms&min_x&min_y&min_z&max_x&max_y&max_z -> one byte per block (x, then z, then y)
            let session = server.require_session("尚未載入任何錄影檔")?;
            let int = |key: &str| {
                req.query
                    .get(key)
                    .and_then(|v| v.parse::<f64>().ok())
                    .map(|v| v.floor() as i32)
                    .ok_or_else(|| format!("缺少 {key}"))
            };
            let min = [int("min_x")?, int("min_y")?, int("min_z")?];
            let max = [int("max_x")?, int("max_y")?, int("max_z")?];
            let time_ms = req
                .query
                .get("time_ms")
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(0.0)
                .max(0.0) as u64;
            let bytes = session
                .occupancy(time_ms, min, max)
                .map_err(|e| e.to_string())?;
            Ok(ApiReply::Binary {
                mime: "application/octet-stream",
                bytes,
                headers: vec![
                    (
                        "X-Occupancy-Min",
                        format!("{},{},{}", min[0], min[1], min[2]),
                    ),
                    (
                        "X-Occupancy-Size",
                        format!(
                            "{},{},{}",
                            max[0] - min[0] + 1,
                            max[1] - min[1] + 1,
                            max[2] - min[2] + 1
                        ),
                    ),
                ],
            })
        }
        ("GET", "/api/replay/terrain") => {
            let session = server.require_session("尚未載入任何錄影檔")?;
            let cx = req
                .query
                .get("center_x")
                .and_then(|v| v.parse::<i32>().ok());
            let cz = req
                .query
                .get("center_z")
                .and_then(|v| v.parse::<i32>().ok());
            let center = cx.zip(cz);
            let radius = req
                .query
                .get("radius")
                .and_then(|v| v.parse::<i32>().ok())
                .unwrap_or(6);
            let time_ms = req.query.get("time_ms").and_then(|v| v.parse::<u64>().ok());
            let terrain = session
                .terrain_map(center, radius, time_ms)
                .map_err(|e| e.to_string())?;
            Ok(ApiReply::Json(json!({ "ok": true, "terrain": terrain })))
        }
        ("GET", "/api/replay/entities") => {
            let session = server.require_session("尚未載入任何錄影檔")?;
            let time_ms = req
                .query
                .get("time_ms")
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let entities = session.entities_at(time_ms);
            Ok(ApiReply::Json(json!({
                "ok": true,
                "time_ms": time_ms,
                "entities": entities,
            })))
        }
        ("GET", "/api/replay/entity-path") => {
            let session = server.require_session("尚未載入任何錄影檔")?;
            let num = |key: &str| req.query.get(key).and_then(|v| v.parse::<u64>().ok());
            let id = num("id").ok_or("缺少實體 id")? as u32;
            let start_ms = num("start_ms").unwrap_or(0);
            let end_ms = num("end_ms").unwrap_or(u64::MAX / 2);
            let samples = session.entity_path(id, start_ms, end_ms);
            Ok(ApiReply::Json(
                json!({ "ok": true, "id": id, "samples": samples }),
            ))
        }
        ("POST", "/api/convert/import") => {
            let fov = req
                .query
                .get("fov")
                .and_then(|v| v.parse::<f64>().ok())
                .unwrap_or(70.0);
            let bundle = import_camera_json(&req.body, fov).map_err(|e| e.to_string())?;
            Ok(ApiReply::Json(json!({ "ok": true, "bundle": bundle })))
        }
        ("POST", "/api/convert/export") => {
            let payload: ExportTrackRequest =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            // A Flashback path for the open Flashback recording is merged into its editor
            // state and named as Flashback expects: `editor_states/<uuid>.json`.
            let session_state = (payload.format == "flashback_editor")
                .then(|| server.current_session().ok().flatten())
                .flatten()
                .and_then(|session| session.flashback_editor_state_for(&payload.track));
            let (file_name, bytes) = match session_state {
                Some((name, editor_state, _)) => (
                    name,
                    serde_json::to_vec_pretty(&editor_state).map_err(|e| e.to_string())?,
                ),
                None => {
                    export_camera_json(&payload.format, &payload.track, payload.markers.as_deref())
                        .map_err(|e| e.to_string())?
                }
            };
            let content = String::from_utf8(bytes).map_err(|e| e.to_string())?;
            Ok(ApiReply::Json(json!({
                "ok": true,
                "file_name": file_name,
                "content": content,
            })))
        }
        ("POST", "/api/convert/markers-to-track") => {
            let payload: MarkersConvertRequest =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let track = markers_to_camera_track(&payload.markers, payload.fov_deg)
                .map_err(|e| e.to_string())?;
            Ok(ApiReply::Json(json!({ "ok": true, "track": track })))
        }
        ("POST", "/api/convert/track-to-markers") => {
            let track: FreeCameraTrack =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let markers = camera_track_to_markers(&track);
            Ok(ApiReply::Json(json!({ "ok": true, "markers": markers })))
        }
        ("POST", "/api/replay/save") => {
            let payload: SaveReplayRequest =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let _bridge_save_guard = server
                .bridge_save_lock
                .write()
                .map_err(|_| "bridge save lock poisoned")?;
            let session = server.require_session("尚未載入任何錄影檔")?;
            let out_ref = payload
                .output_path
                .as_deref()
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
                .map(Path::new);
            let target_path = out_ref.unwrap_or_else(|| session.path());
            let bridge_guard = match prepare_bridge_for_save(server, &session, target_path) {
                Ok(guard) => guard,
                Err(reply) => return Ok(reply),
            };
            let save_result = session.save_to_path_shared(out_ref, &payload.edits);
            let (saved, refreshed) = match save_result {
                Ok(ok) => ok,
                Err(err) => {
                    if let SaveBridgeGuard::Closed { client, reopen_path } = bridge_guard {
                        let _ = reopen_bridge_after_save(server, &client, &reopen_path);
                    } else if let SaveBridgeGuard::CloseUnsupported { client } = bridge_guard
                        && is_file_lock_error(&err)
                    {
                        return Err(format!(
                            "無法覆寫錄影檔：預覽客戶端（{} {}）正開啟此檔案且不支援自動釋放檔案控制權（POST /close 回傳 404）。請更新 mc-replay-bridge 或先關閉預覽客戶端後再儲存。（{err}）",
                            client.minecraft, client.address
                        ));
                    }
                    return Err(err.to_string());
                }
            };
            let active = refreshed.map(Arc::new);
            let summary = active
                .as_deref()
                .unwrap_or(session.as_ref())
                .summary(6)
                .map_err(|e| e.to_string())?;
            if let Some(new_session) = active {
                let mut guard = server
                    .session
                    .write()
                    .map_err(|_| "session lock poisoned")?;
                if guard
                    .as_ref()
                    .is_some_and(|current| Arc::ptr_eq(current, &session))
                {
                    *guard = Some(new_session);
                }
            }
            if let Ok(mut opened) = server.bridge_opened.lock() {
                *opened = None;
            }
            let bridge_reopened = match bridge_guard {
                SaveBridgeGuard::Closed { client, reopen_path } => {
                    reopen_bridge_after_save(server, &client, &reopen_path)
                }
                _ => false,
            };
            Ok(ApiReply::Json(json!({
                "ok": true,
                "saved_path": saved.archive.to_string_lossy(),
                "flashback_editor_state": saved.flashback_editor_state.map(|p| p.to_string_lossy().into_owned()),
                "bridge_reopened": bridge_reopened,
                "summary": summary,
            })))
        }
        ("POST", "/api/replay/download") => {
            let edits: ArchiveEdits =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let session = server.require_session("尚未載入任何錄影檔")?;
            let (file_name, bytes) = session
                .export_edited_bytes(&edits)
                .map_err(|e| e.to_string())?;
            Ok(ApiReply::Download { file_name, bytes })
        }
        ("POST", "/api/reveal") => {
            #[derive(Deserialize)]
            struct RevealRequest {
                path: String,
            }
            let payload: RevealRequest =
                serde_json::from_slice(&req.body).map_err(|e| format!("invalid JSON: {e}"))?;
            let target = match validate_reveal_path(&payload.path) {
                Ok(path) => path,
                Err((status, msg)) => {
                    return Ok(ApiReply::StatusJson(
                        status,
                        json!({ "ok": false, "error": msg }),
                    ));
                }
            };
            if let Some(hook) = &server.config.on_reveal_hook {
                hook(&target)?;
            } else {
                reveal_in_file_manager(&target)?;
            }
            Ok(ApiReply::Json(json!({
                "ok": true,
                "path": target.to_string_lossy(),
            })))
        }
        _ => Err(format!("unknown endpoint: {} {}", req.method, req.path)),
    })();

    match res {
        Ok(ApiReply::Binary {
            mime,
            bytes,
            headers,
        }) => response.write(200, mime, &bytes, &headers),
        Ok(ApiReply::Json(val)) => {
            let body = serde_json::to_vec(&val).unwrap_or_default();
            response.write(200, "application/json; charset=utf-8", &body, &[])
        }
        Ok(ApiReply::StatusJson(status, val)) => {
            let body = serde_json::to_vec(&val).unwrap_or_default();
            response.write(status, "application/json; charset=utf-8", &body, &[])
        }
        Ok(ApiReply::Download { file_name, bytes }) => response.write(
            200,
            "application/octet-stream",
            &bytes,
            &[(
                "Content-Disposition",
                format!("attachment; filename=\"{file_name}\""),
            )],
        ),
        Err(msg) => {
            let body =
                serde_json::to_vec(&json!({ "ok": false, "error": msg })).unwrap_or_default();
            response.write(400, "application/json; charset=utf-8", &body, &[])
        }
    }
}

fn merge(mut base: Value, extra: Value) -> Value {
    if let (Some(base), Value::Object(extra)) = (base.as_object_mut(), extra) {
        base.extend(extra);
    }
    base
}

/// One HTTP/1.1 request to the bridge (it always answers `Connection: close`).
fn bridge_http(
    addr: &str,
    method: &str,
    path: &str,
    body: &[u8],
    connect_timeout: Duration,
    read_timeout: Duration,
    shutdown: &ShutdownState,
) -> io::Result<(u16, Vec<(String, String)>, Vec<u8>)> {
    let socket = addr
        .parse()
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidInput, format!("{addr}: {e}")))?;
    let mut stream = TcpStream::connect_timeout(&socket, connect_timeout)?;
    let _connection = shutdown.track(&stream)?;
    stream.set_read_timeout(Some(read_timeout))?;
    stream.set_write_timeout(Some(read_timeout))?;
    stream.set_nodelay(true)?;
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(body)?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    let split = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "bridge reply has no header end")
        })?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "bridge reply has no status"))?;
    let headers = lines
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
        .collect();
    Ok((status, headers, raw[split + 4..].to_vec()))
}

fn bridge_error(status: u16, body: &[u8]) -> String {
    let json = serde_json::from_slice::<Value>(body).ok();
    let message = json
        .as_ref()
        .and_then(|v| v["error"].as_str().map(str::to_owned))
        .unwrap_or_else(|| String::from_utf8_lossy(body).into_owned());
    // 503: the client is still preparing the replay (e.g. Replay Mod indexing); not a failure.
    if status == 503 && json.is_some_and(|v| v["busy"].as_bool() == Some(true)) {
        return message;
    }
    format!("Minecraft 客戶端預覽失敗（HTTP {status}）：{message}")
}

enum BridgeFrameReply {
    Frame(&'static str, Vec<u8>, Vec<(&'static str, String)>),
    StatusJson(u16, Value),
    Unreachable,
}

enum SaveBridgeGuard {
    None,
    Closed {
        client: PreviewClient,
        reopen_path: String,
    },
    CloseUnsupported {
        client: PreviewClient,
    },
}

fn is_file_lock_error(err: &crate::ReplayError) -> bool {
    let crate::ReplayError::Io(io_err) = err else {
        return false;
    };
    matches!(io_err.raw_os_error(), Some(32) | Some(33))
        || io_err.kind() == io::ErrorKind::PermissionDenied
}

fn canonical_bridge_path(rec_path: &Path) -> String {
    let wanted = fs::canonicalize(rec_path).unwrap_or_else(|_| rec_path.to_path_buf());
    let wanted = wanted.to_string_lossy();
    wanted
        .strip_prefix(r"\\?\")
        .unwrap_or(&wanted)
        .replace('/', "\\")
}

fn bridge_path_matches(raw_bridge_path: &str, wanted_canonical: &str) -> bool {
    let normalized = raw_bridge_path
        .trim()
        .strip_prefix(r"\\?\")
        .unwrap_or(raw_bridge_path.trim())
        .replace('/', "\\");
    if normalized.eq_ignore_ascii_case(wanted_canonical) {
        return true;
    }
    canonical_bridge_path(Path::new(&normalized)).eq_ignore_ascii_case(wanted_canonical)
}

/// If the routed preview client currently holds either the source or target archive open,
/// ask it to release the file handle via `POST /close` before overwriting on disk.
fn prepare_bridge_for_save(
    server: &ServerState,
    session: &EditorSession,
    target_path: &Path,
) -> Result<SaveBridgeGuard, ApiReply> {
    let recording = session.recording_version();
    let Ok((clients, _)) = server.preview.snapshot_clients() else {
        return Ok(SaveBridgeGuard::None);
    };
    let Ok(client) = preview_clients::route(&clients, &recording).cloned() else {
        return Ok(SaveBridgeGuard::None);
    };
    let Ok((status_code, _, status_bytes)) = bridge_http(
        &client.address,
        "GET",
        "/status",
        b"",
        Duration::from_millis(250),
        Duration::from_secs(3),
        &server.shutdown,
    ) else {
        return Ok(SaveBridgeGuard::None);
    };
    if status_code != 200 {
        return Ok(SaveBridgeGuard::None);
    }
    let Ok(status) = serde_json::from_slice::<Value>(&status_bytes) else {
        return Ok(SaveBridgeGuard::None);
    };
    if status["replay_open"].as_bool() != Some(true) {
        return Ok(SaveBridgeGuard::None);
    }
    let Some(open_path_raw) = status["path"].as_str() else {
        return Ok(SaveBridgeGuard::None);
    };
    let wanted_source = canonical_bridge_path(session.path());
    let wanted_target = canonical_bridge_path(target_path);
    let matches_source = bridge_path_matches(open_path_raw, &wanted_source);
    let matches_target = bridge_path_matches(open_path_raw, &wanted_target);
    if !matches_source && !matches_target {
        return Ok(SaveBridgeGuard::None);
    }
    let reopen_path = if matches_target {
        wanted_target
    } else {
        wanted_source
    };
    match bridge_http(
        &client.address,
        "POST",
        "/close",
        b"{}",
        Duration::from_millis(500),
        Duration::from_secs(15),
        &server.shutdown,
    ) {
        Ok((200, _, body)) => {
            if let Ok(mut opened) = server.bridge_opened.lock() {
                *opened = None;
            }
            let closed = serde_json::from_slice::<Value>(&body)
                .ok()
                .and_then(|v| v["closed"].as_bool())
                .unwrap_or(true);
            if closed {
                Ok(SaveBridgeGuard::Closed {
                    client,
                    reopen_path,
                })
            } else {
                Ok(SaveBridgeGuard::None)
            }
        }
        Ok((409, _, body)) => Err(ApiReply::StatusJson(409, parse_bridge_json_body(409, &body))),
        Ok((404, _, _)) => Ok(SaveBridgeGuard::CloseUnsupported { client }),
        _ => Ok(SaveBridgeGuard::None),
    }
}

fn reopen_bridge_after_save(
    server: &ServerState,
    client: &PreviewClient,
    reopen_path: &str,
) -> bool {
    let Ok(open_request) = serde_json::to_vec(&json!({ "path": reopen_path })) else {
        return false;
    };
    match bridge_http(
        &client.address,
        "POST",
        "/open",
        &open_request,
        Duration::from_secs(2),
        Duration::from_secs(300),
        &server.shutdown,
    ) {
        Ok((200, _, _)) => {
            if let Ok(mut opened) = server.bridge_opened.lock() {
                *opened = Some(format!("{}|{reopen_path}", client.address));
            }
            true
        }
        _ => false,
    }
}

fn parse_bridge_json_body(status: u16, body: &[u8]) -> Value {
    if let Ok(val) = serde_json::from_slice::<Value>(body) {
        val
    } else {
        let text = String::from_utf8_lossy(body).trim().to_owned();
        if (200..300).contains(&status) {
            json!({ "ok": true, "message": text })
        } else {
            json!({ "ok": false, "error": if text.is_empty() { format!("HTTP {status}") } else { text } })
        }
    }
}

fn route_preview_client(
    server: &ServerState,
) -> Result<(Arc<EditorSession>, RecordingVersion, PreviewClient), ApiReply> {
    let session = match server.require_session("尚未載入任何錄影檔") {
        Ok(s) => s,
        Err(msg) => return Err(ApiReply::StatusJson(400, json!({ "ok": false, "error": msg }))),
    };
    let recording = session.recording_version();
    let (clients, _) = match server.preview.snapshot_clients() {
        Ok(c) => c,
        Err(msg) => return Err(ApiReply::StatusJson(500, json!({ "ok": false, "error": msg }))),
    };
    match preview_clients::route(&clients, &recording) {
        Ok(client) => Ok((session, recording, client.clone())),
        Err(msg) => Err(ApiReply::StatusJson(
            503,
            json!({ "ok": false, "unsupported": true, "error": msg }),
        )),
    }
}

fn proxy_bridge_json(
    server: &ServerState,
    method: &str,
    bridge_path: &str,
    body: &[u8],
    read_timeout: Duration,
) -> Result<ApiReply, String> {
    let (_, _, client) = match route_preview_client(server) {
        Ok(v) => v,
        Err(reply) => return Ok(reply),
    };
    match bridge_http(
        &client.address,
        method,
        bridge_path,
        body,
        Duration::from_millis(500),
        read_timeout,
        &server.shutdown,
    ) {
        Ok((status, _, reply_body)) => Ok(ApiReply::StatusJson(
            status,
            parse_bridge_json_body(status, &reply_body),
        )),
        Err(err) => Ok(ApiReply::StatusJson(
            503,
            json!({
                "ok": false,
                "offline": true,
                "error": format!(
                    "無法連線至 Minecraft {} 預覽客戶端（{}）：{err}",
                    client.minecraft, client.address
                ),
            }),
        )),
    }
}

fn proxy_bridge_reopen(server: &ServerState) -> Result<ApiReply, String> {
    let Ok(_bridge_read_guard) = server.bridge_save_lock.try_read() else {
        return Ok(ApiReply::StatusJson(
            409,
            json!({
                "ok": false,
                "saving": true,
                "error": "正在寫入錄影檔，寫入完成後會自動重新開啟預覽",
            }),
        ));
    };
    let (session, recording, client) = match route_preview_client(server) {
        Ok(v) => v,
        Err(reply) => return Ok(reply),
    };
    let rec_path = session.path().to_path_buf();
    let wanted = canonical_bridge_path(&rec_path);
    let addr = client.address.clone();

    let (status_code, _, status_bytes) = match bridge_http(
        &addr,
        "GET",
        "/status",
        b"",
        Duration::from_millis(500),
        Duration::from_secs(10),
        &server.shutdown,
    ) {
        Ok(r) => r,
        Err(err) => {
            return Ok(ApiReply::StatusJson(
                503,
                json!({
                    "ok": false,
                    "offline": true,
                    "error": format!(
                        "無法連線至 Minecraft {} 預覽客戶端（{addr}）：{err}",
                        client.minecraft
                    ),
                }),
            ));
        }
    };
    if status_code != 200 {
        return Ok(ApiReply::StatusJson(
            status_code,
            parse_bridge_json_body(status_code, &status_bytes),
        ));
    }
    let status: Value = serde_json::from_slice(&status_bytes).map_err(|e| e.to_string())?;
    let backend = status["backend"].as_str().unwrap_or("replaymod");
    let actual_mc = status["minecraft"]
        .as_str()
        .unwrap_or(&client.minecraft)
        .to_owned();
    let actual = PreviewClient {
        backend: backend.to_owned(),
        minecraft: actual_mc.clone(),
        protocol: status["protocol"]
            .as_u64()
            .map(|p| p as u32)
            .or(client.protocol),
        ..client.clone()
    };
    if preview_clients::route(std::slice::from_ref(&actual), &recording).is_err() {
        return Ok(ApiReply::StatusJson(
            400,
            json!({
                "ok": false,
                "error": format!(
                    "{addr} 上的預覽客戶端是 {} {actual_mc}，無法播放這份錄影（{}）。請檢查 preview-clients.json 中 {} 的設定",
                    preview_clients::backend_name(backend),
                    recording.label(),
                    client.instance
                ),
            }),
        ));
    }

    let open_request = serde_json::to_vec(&json!({ "path": wanted })).map_err(|e| e.to_string())?;
    let (code, _, body) = match bridge_http(
        &addr,
        "POST",
        "/open",
        &open_request,
        Duration::from_secs(2),
        Duration::from_secs(300),
        &server.shutdown,
    ) {
        Ok(r) => r,
        Err(err) => {
            return Ok(ApiReply::StatusJson(
                503,
                json!({
                    "ok": false,
                    "offline": true,
                    "error": format!("Minecraft 客戶端重新開啟錄影失敗：{err}"),
                }),
            ));
        }
    };
    if code == 200
        && let Ok(mut opened) = server.bridge_opened.lock()
    {
        *opened = Some(format!("{addr}|{wanted}"));
    }
    Ok(ApiReply::StatusJson(
        code,
        parse_bridge_json_body(code, &body),
    ))
}

/// Render through the real Minecraft client the recording routes to. `Unreachable` means
/// that client is not reachable.
fn client_bridge_frame(
    client: &PreviewClient,
    recording: &RecordingVersion,
    rec_path: &Path,
    body: &Value,
    server: &ServerState,
) -> Result<BridgeFrameReply, String> {
    let Ok(_bridge_read_guard) = server.bridge_save_lock.try_read() else {
        return Ok(BridgeFrameReply::StatusJson(
            503,
            json!({
                "ok": false,
                "saving": true,
                "error": "正在寫入錄影檔，寫入完成後自動恢復預覽",
            }),
        ));
    };
    let started = std::time::Instant::now();
    let addr = client.address.clone();
    let wanted = canonical_bridge_path(rec_path);
    // Remember what the client has open so steady playback costs one request per frame.
    // Keyed by address too: each format has its own client.
    let opened = &server.bridge_opened;
    let wanted_key = format!("{addr}|{wanted}");
    let known_open = opened
        .lock()
        .map(|o| {
            o.as_deref()
                .is_some_and(|p| p.eq_ignore_ascii_case(&wanted_key))
        })
        .unwrap_or(false);
    let request = serde_json::to_vec(body).map_err(|e| e.to_string())?;
    let send_frame = || {
        bridge_http(
            &addr,
            "POST",
            "/frame",
            &request,
            Duration::from_millis(300),
            Duration::from_secs(180),
            &server.shutdown,
        )
    };
    let mut reply = if known_open {
        match send_frame() {
            Ok(reply) => Some(reply),
            // The client went away: fall back to the built-in renderer.
            Err(e)
                if e.kind() == io::ErrorKind::ConnectionRefused
                    || e.kind() == io::ErrorKind::TimedOut =>
            {
                *opened.lock().map_err(|_| "bridge lock poisoned")? = None;
                return Ok(BridgeFrameReply::Unreachable);
            }
            Err(e) => return Err(format!("Minecraft 客戶端預覽失敗：{e}")),
        }
    } else {
        None
    };
    // A restarted client reports that no replay is open; reopen once and retry.
    let needs_open = match &reply {
        None => true,
        Some((code, _, bytes)) => {
            *code != 200 && String::from_utf8_lossy(bytes).contains("no replay open")
        }
    };
    if needs_open {
        let Ok((code, _, status)) = bridge_http(
            &addr,
            "GET",
            "/status",
            b"",
            Duration::from_millis(300),
            Duration::from_secs(10),
            &server.shutdown,
        ) else {
            return Ok(BridgeFrameReply::Unreachable);
        };
        if code != 200 {
            return Err(bridge_error(code, &status));
        }
        let status: Value = serde_json::from_slice(&status).map_err(|e| e.to_string())?;
        // Bridges before 0.2 only drove Replay Mod and do not report a backend.
        let backend = status["backend"].as_str().unwrap_or("replaymod");
        // The table can be wrong about what runs on a port; trust the client.
        let actual_mc = status["minecraft"]
            .as_str()
            .unwrap_or(&client.minecraft)
            .to_owned();
        let actual = PreviewClient {
            backend: backend.to_owned(),
            minecraft: actual_mc.clone(),
            protocol: status["protocol"]
                .as_u64()
                .map(|p| p as u32)
                .or(client.protocol),
            ..client.clone()
        };
        if preview_clients::route(std::slice::from_ref(&actual), recording).is_err() {
            return Err(format!(
                "{addr} 上的預覽客戶端是 {} {actual_mc}，無法播放這份錄影（{}）。請檢查 preview-clients.json 中 {} 的設定",
                preview_clients::backend_name(backend),
                recording.label(),
                client.instance
            ));
        }
        let open = status["replay_open"].as_bool() == Some(true)
            && status["path"]
                .as_str()
                .is_some_and(|p| p.eq_ignore_ascii_case(&wanted));
        if !open {
            let open_request =
                serde_json::to_vec(&json!({ "path": wanted })).map_err(|e| e.to_string())?;
            let (code, _, body) = bridge_http(
                &addr,
                "POST",
                "/open",
                &open_request,
                Duration::from_secs(2),
                Duration::from_secs(300),
                &server.shutdown,
            )
            .map_err(|e| format!("Minecraft 客戶端開啟錄影失敗：{e}"))?;
            if code == 409 {
                return Ok(BridgeFrameReply::StatusJson(
                    409,
                    parse_bridge_json_body(409, &body),
                ));
            }
            if code != 200 {
                return Err(bridge_error(code, &body));
            }
        }
        *opened.lock().map_err(|_| "bridge lock poisoned")? = Some(wanted_key.clone());
        reply = Some(send_frame().map_err(|e| format!("Minecraft 客戶端預覽失敗：{e}"))?);
    }
    let (code, headers, bytes) = reply.expect("frame reply");
    if code == 409 {
        return Ok(BridgeFrameReply::StatusJson(
            409,
            parse_bridge_json_body(409, &bytes),
        ));
    }
    if code != 200 {
        return Err(bridge_error(code, &bytes));
    }
    let header = |name: &str| {
        headers
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
            .unwrap_or_default()
    };
    Ok(BridgeFrameReply::Frame(
        frame_content_type(&header("content-type"))?,
        bytes,
        vec![
            ("X-Render-Elapsed-Ms", header("x-bridge-total-ms")),
            ("X-Mesh-Key", "minecraft-client".to_owned()),
            ("X-Preview-Backend", "minecraft-client".to_owned()),
            ("X-Bridge-Jump-Ms", header("x-bridge-jump-ms")),
            ("X-Bridge-Total-Ms", header("x-bridge-total-ms")),
            ("X-Bridge-Replay-Ms", header("x-bridge-replay-ms")),
            ("X-Bridge-Wait-Frames", header("x-bridge-wait-frames")),
            (
                "X-Bridge-Terrain-Complete",
                header("x-bridge-terrain-complete"),
            ),
            ("X-Bridge-Size", header("x-bridge-size")),
            ("X-Bridge-Readback-Ms", header("x-bridge-readback-ms")),
            ("X-Bridge-Scale-Ms", header("x-bridge-scale-ms")),
            ("X-Bridge-Encode-Ms", header("x-bridge-encode-ms")),
            ("X-Bridge-Http-Ms", header("x-bridge-http-ms")),
            ("X-Bridge-Depth", header("x-bridge-depth")),
            ("X-Bridge-Depth-Ms", header("x-bridge-depth-ms")),
            // Includes bridge transfer and proxy bookkeeping, excludes capture/encoding.
            (
                "X-Editor-Proxy-Ms",
                header("x-bridge-http-ms")
                    .parse::<f64>()
                    .map(|ms| {
                        format!(
                            "{:.2}",
                            (started.elapsed().as_secs_f64() * 1000.0 - ms).max(0.0)
                        )
                    })
                    .unwrap_or_default(),
            ),
        ],
    ))
}

fn frame_content_type(value: &str) -> Result<&'static str, String> {
    match value {
        "image/bmp" => Ok("image/bmp"),
        "application/x-mcreplay-frame" => Ok("application/x-mcreplay-frame"),
        _ => Err(format!("Unexpected bridge frame Content-Type: {value}")),
    }
}

fn validate_reveal_path(raw: &str) -> Result<PathBuf, (u16, String)> {
    let cleaned = raw.trim().trim_matches('"');
    if cleaned.is_empty() {
        return Err((400, "path cannot be empty".into()));
    }
    if cleaned.contains('\0') {
        return Err((400, "invalid path".into()));
    }
    let path = Path::new(cleaned);
    if !path.exists() {
        return Err((404, format!("路徑不存在：{cleaned}")));
    }
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    #[cfg(target_os = "windows")]
    let normalized = {
        let s = canonical.to_string_lossy();
        if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{unc}"))
        } else if let Some(stripped) = s.strip_prefix(r"\\?\") {
            PathBuf::from(stripped)
        } else {
            canonical
        }
    };
    #[cfg(not(target_os = "windows"))]
    let normalized = canonical;
    Ok(normalized)
}

fn reveal_in_file_manager(path: &Path) -> Result<(), String> {
    use std::process::Command;

    #[cfg(target_os = "windows")]
    let mut cmd = {
        use std::os::windows::process::CommandExt;
        let mut c = Command::new("explorer.exe");
        // raw_arg: Rust's default quoting would wrap the whole `/select,<path>` token and
        // break explorer's parsing for paths containing spaces.
        if path.is_dir() {
            c.raw_arg(format!("\"{}\"", path.display()));
        } else {
            c.raw_arg(format!("/select,\"{}\"", path.display()));
        }
        c
    };

    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("open");
        if path.is_dir() {
            c.arg(path);
        } else {
            c.arg("-R").arg(path);
        }
        c
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let target = if path.is_file() {
            path.parent().unwrap_or(path)
        } else {
            path
        };
        let mut c = Command::new("xdg-open");
        c.arg(target);
        c
    };

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("無法開啟檔案管理員：{e}"))
}

#[test]
fn reveal_path_validation_rejects_empty_nul_and_missing_and_accepts_existing() {
    assert_eq!(validate_reveal_path("").unwrap_err().0, 400);
    assert_eq!(validate_reveal_path("   \"\"  ").unwrap_err().0, 400);
    assert_eq!(validate_reveal_path("bad\0path").unwrap_err().0, 400);

    let dir = tempfile::tempdir().unwrap();
    let missing = dir.path().join("does-not-exist.mp4");
    assert_eq!(
        validate_reveal_path(&missing.to_string_lossy()).unwrap_err().0,
        404
    );

    let file = dir.path().join("render_mask.mp4");
    fs::write(&file, b"mp4").unwrap();
    let validated_file = validate_reveal_path(&file.to_string_lossy()).unwrap();
    assert!(validated_file.is_file());
    #[cfg(target_os = "windows")]
    assert!(!validated_file.to_string_lossy().starts_with(r"\\?\"));

    let validated_dir = validate_reveal_path(&dir.path().to_string_lossy()).unwrap();
    assert!(validated_dir.is_dir());
}

#[test]
fn bridge_frame_content_types() {
    assert_eq!(frame_content_type("image/bmp").unwrap(), "image/bmp");
    assert_eq!(
        frame_content_type("application/x-mcreplay-frame").unwrap(),
        "application/x-mcreplay-frame"
    );
    assert!(frame_content_type("text/html").is_err());
    assert!(frame_content_type("").is_err());
}

enum ApiReply {
    Binary {
        mime: &'static str,
        bytes: Vec<u8>,
        headers: Vec<(&'static str, String)>,
    },
    Json(Value),
    StatusJson(u16, Value),
    Download {
        file_name: String,
        bytes: Vec<u8>,
    },
}

fn serve_static(
    response: &mut ResponseWriter<'_>,
    config: &EditorServerConfig,
    req: &HttpRequest,
) -> io::Result<()> {
    let Some(static_root) = config.static_root.as_deref() else {
        return response.write(404, "text/plain", b"Not Found", &[]);
    };
    if req.path == "/" || req.path == "/editor" {
        return response.write(
            302,
            "text/plain; charset=utf-8",
            b"Redirecting to /editor/",
            &[("Location", "/editor/".to_owned())],
        );
    }

    let (root, relative) = if let Some(relative) = req.path.strip_prefix("/editor/") {
        (
            static_root,
            if relative.is_empty() {
                "index.html"
            } else {
                relative
            },
        )
    } else if let Some(relative) = req.path.strip_prefix("/demo/")
        && let Some(demo_root) = config.demo_root.as_deref()
    {
        (demo_root, relative)
    } else {
        return response.write(404, "text/plain", b"Not Found", &[]);
    };

    let Some(path) = safe_join(root, relative) else {
        return response.write(403, "text/plain", b"Forbidden", &[]);
    };
    let (Ok(root), Ok(path)) = (root.canonicalize(), path.canonicalize()) else {
        return response.write(404, "text/plain", b"Not Found", &[]);
    };
    if !path.starts_with(root) {
        return response.write(403, "text/plain", b"Forbidden", &[]);
    }
    if !path.is_file() {
        return response.write(404, "text/plain", b"Not Found", &[]);
    }

    let mime = content_type_for(&path);
    let mut file = File::open(&path)?;
    let total_len = file.metadata()?.len();
    if let Some((start, end)) = req
        .headers
        .get("range")
        .and_then(|range| parse_byte_range(range, total_len))
    {
        let mut bytes = vec![0; (end - start + 1) as usize];
        file.seek(SeekFrom::Start(start))?;
        file.read_exact(&mut bytes)?;
        return response.write(
            206,
            mime,
            &bytes,
            &[
                ("Accept-Ranges", "bytes".into()),
                ("Content-Range", format!("bytes {start}-{end}/{total_len}")),
            ],
        );
    }

    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    response.write(200, mime, &bytes, &[("Accept-Ranges", "bytes".into())])
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.trim().is_empty() {
        (start + 2 * 1024 * 1024).min(total - 1)
    } else {
        end_s.trim().parse::<u64>().ok()?.min(total - 1)
    };
    (end >= start).then_some((start, end))
}

fn safe_join(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.contains(['\\', ':']) {
        return None;
    }
    let mut out = root.to_path_buf();
    for comp in Path::new(rel).components() {
        match comp {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(out)
}

fn content_type_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("mp4") => "video/mp4",
        Some("csv") => "text/csv; charset=utf-8",
        _ => "application/octet-stream",
    }
}

const EXPOSED_HEADERS: &str = concat!(
    "Content-Type, Content-Disposition, Accept-Ranges, Content-Range, ",
    "X-Render-Elapsed-Ms, X-Editor-Proxy-Ms, X-Mesh-Key, X-Preview-Backend, ",
    "X-Bridge-Jump-Ms, X-Bridge-Total-Ms, X-Bridge-Replay-Ms, X-Bridge-Wait-Frames, ",
    "X-Bridge-Terrain-Complete, X-Bridge-Size, X-Bridge-Readback-Ms, X-Bridge-Scale-Ms, ",
    "X-Bridge-Encode-Ms, X-Bridge-Http-Ms, X-Bridge-Depth, X-Bridge-Depth-Ms, ",
    "X-Terrain-Chunks, X-Terrain-Sent-Chunks, X-Terrain-Quads, ",
    "X-Terrain-Loaded-Chunks, X-Terrain-Colours, X-Terrain-Elapsed-Ms, ",
    "X-Occupancy-Min, X-Occupancy-Size",
);

fn origin_allowed(origin: &str, allowed: &[String]) -> bool {
    if origin.is_empty()
        || !origin
            .bytes()
            .all(|byte| byte.is_ascii_graphic() && byte != b',')
    {
        return false;
    }
    allowed.iter().any(|entry| match entry.as_str() {
        "http://localhost:*" | "http://127.0.0.1:*" => {
            let host = entry.trim_end_matches(":*");
            origin == host
                || origin
                    .strip_prefix(host)
                    .and_then(|suffix| suffix.strip_prefix(':'))
                    .is_some_and(|port| {
                        port.bytes().all(|byte| byte.is_ascii_digit())
                            && port.parse::<u16>().is_ok()
                    })
        }
        exact => exact == origin,
    })
}

fn preflight_allowed(request: &HttpRequest) -> bool {
    let method_allowed = request
        .headers
        .get("access-control-request-method")
        .is_none_or(|method| matches!(method.as_str(), "GET" | "POST" | "OPTIONS"));
    let headers_allowed = request
        .headers
        .get("access-control-request-headers")
        .is_none_or(|headers| {
            headers.split(',').all(|name| {
                let name = name.trim();
                name.eq_ignore_ascii_case("content-type") || name.eq_ignore_ascii_case("range")
            })
        });
    method_allowed && headers_allowed
}

struct ResponseWriter<'a> {
    stream: &'a mut TcpStream,
    origin: Option<&'a str>,
    preflight: bool,
    private_network: bool,
}

impl ResponseWriter<'_> {
    fn write(
        &mut self,
        status: u16,
        content_type: &str,
        body: &[u8],
        extra_headers: &[(&str, String)],
    ) -> io::Result<()> {
        let reason = match status {
            200 => "OK",
            204 => "No Content",
            206 => "Partial Content",
            302 => "Found",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            503 => "Service Unavailable",
            _ => "Server Error",
        };
        let has_cache_control = extra_headers
            .iter()
            .any(|(key, _)| key.eq_ignore_ascii_case("cache-control"));
        let mut header = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\n"
        );
        if !has_cache_control {
            header.push_str("Cache-Control: no-cache\r\n");
        }
        header.push_str("Connection: close\r\n");
        if status != 204 {
            header.push_str(&format!("Content-Length: {}\r\n", body.len()));
        }
        if self.preflight {
            header.push_str(
                "Vary: Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network\r\n",
            );
        } else {
            header.push_str("Vary: Origin\r\n");
        }
        if let Some(origin) = self.origin {
            header.push_str(&format!("Access-Control-Allow-Origin: {origin}\r\n"));
            if self.preflight {
                if status == 204 {
                    header.push_str(
                        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Range\r\n",
                    );
                    if self.private_network {
                        header.push_str("Access-Control-Allow-Private-Network: true\r\n");
                    }
                }
            } else {
                header.push_str(&format!(
                    "Access-Control-Expose-Headers: {EXPOSED_HEADERS}\r\n"
                ));
            }
        }
        for (key, value) in extra_headers {
            header.push_str(&format!("{key}: {value}\r\n"));
        }
        header.push_str("\r\n");
        self.stream.write_all(header.as_bytes())?;
        self.stream.write_all(body)?;
        self.stream.flush()
    }
}

fn parse_query(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        out.insert(percent_decode(k), percent_decode(v));
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((hi << 4) | lo);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

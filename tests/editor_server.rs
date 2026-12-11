use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

use mc_replay_lib::editor_server::{EditorServerConfig, PreviewClient, PreviewNeed, spawn};
use serde_json::{Value, json};

struct Response {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

fn request(address: SocketAddr, method: &str, path: &str, headers: &[(&str, &str)]) -> Response {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(stream, "{method} {path} HTTP/1.1\r\nHost: {address}\r\n").unwrap();
    for (name, value) in headers {
        write!(stream, "{name}: {value}\r\n").unwrap();
    }
    stream.write_all(b"\r\n").unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let end = raw
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .unwrap();
    let mut lines = std::str::from_utf8(&raw[..end]).unwrap().lines();
    let status = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .map(|line| {
            let (name, value) = line.split_once(':').unwrap();
            (name.to_ascii_lowercase(), value.trim().into())
        })
        .collect();
    Response {
        status,
        headers,
        body: raw[end + 4..].to_vec(),
    }
}

fn api_only() -> EditorServerConfig {
    EditorServerConfig {
        port: 0,
        static_root: None,
        ..EditorServerConfig::default()
    }
}

#[test]
fn port_zero_initializes_a_session_and_stop_interrupts_an_incomplete_request() {
    let mut server = spawn(api_only()).unwrap();
    let address = server.local_addr();
    assert!(address.ip().is_loopback());
    assert_ne!(server.port(), 0);
    assert_eq!(server.port(), address.port());

    let status = request(address, "GET", "/api/status", &[]);
    assert_eq!(status.status, 200);
    assert_eq!(
        serde_json::from_slice::<Value>(&status.body).unwrap(),
        json!({"ok": true, "has_replay": false, "summary": null}),
    );

    let mut partial = TcpStream::connect(address).unwrap();
    partial
        .write_all(b"POST /api/replay/open HTTP/1.1\r\nContent-Length: 90\r\n\r\n{")
        .unwrap();
    let start = Instant::now();
    server.stop().unwrap();
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_err());
    server.stop().unwrap();
}

#[test]
fn default_cors_allows_tauri_and_loopback_and_exposes_named_headers() {
    let server = spawn(api_only()).unwrap();
    let address = server.local_addr();
    for origin in [
        "https://tauri.localhost",
        "http://tauri.localhost",
        "tauri://localhost",
        "http://localhost:5174",
        "http://127.0.0.1:7878",
        "http://localhost",
    ] {
        let reply = request(address, "GET", "/api/status", &[("Origin", origin)]);
        assert_eq!(reply.status, 200, "{origin}");
        assert_eq!(reply.header("access-control-allow-origin"), Some(origin));
        assert_eq!(reply.header("vary"), Some("Origin"));
        let exposed: Vec<_> = reply
            .header("access-control-expose-headers")
            .unwrap()
            .split(", ")
            .collect();
        for name in [
            "X-Bridge-Jump-Ms",
            "X-Bridge-Total-Ms",
            "X-Bridge-Replay-Ms",
            "X-Bridge-Wait-Frames",
            "X-Bridge-Terrain-Complete",
            "X-Bridge-Size",
            "X-Bridge-Readback-Ms",
            "X-Bridge-Scale-Ms",
            "X-Bridge-Encode-Ms",
            "X-Bridge-Http-Ms",
            "X-Bridge-Depth",
            "X-Bridge-Depth-Ms",
            "X-Terrain-Chunks",
            "X-Terrain-Sent-Chunks",
            "X-Terrain-Quads",
            "X-Terrain-Loaded-Chunks",
            "X-Terrain-Colours",
            "X-Terrain-Elapsed-Ms",
            "X-Render-Elapsed-Ms",
            "Content-Disposition",
            "Content-Type",
        ] {
            assert!(exposed.contains(&name), "{name} was not exposed");
        }
    }
    let originless = request(address, "GET", "/api/status", &[]);
    assert_eq!(originless.header("access-control-allow-origin"), None);
    for denied in [
        "https://other.example",
        "http://localhost.example:5174",
        "http://127.0.0.1:5174/path",
    ] {
        let reply = request(address, "GET", "/api/status", &[("Origin", denied)]);
        assert_eq!(reply.status, 403, "{denied}");
        assert_eq!(reply.header("access-control-allow-origin"), None);
    }
    let address = server.local_addr();
    drop(server);
    assert!(TcpStream::connect_timeout(&address, Duration::from_millis(500)).is_err());
}

#[test]
fn configured_origin_controls_preflight_and_private_network_access() {
    let origin = "https://launcher.example";
    let server = spawn(EditorServerConfig {
        allowed_origins: vec![origin.into()],
        ..api_only()
    })
    .unwrap();
    let address = server.local_addr();
    let reply = request(
        address,
        "OPTIONS",
        "/api/replay/open",
        &[
            ("Origin", origin),
            ("Access-Control-Request-Method", "POST"),
            ("Access-Control-Request-Headers", "content-type, Range"),
            ("Access-Control-Request-Private-Network", "true"),
        ],
    );
    assert_eq!(reply.status, 204);
    assert!(reply.body.is_empty());
    assert_eq!(reply.header("access-control-allow-origin"), Some(origin));
    assert_eq!(
        reply.header("access-control-allow-methods"),
        Some("GET, POST, OPTIONS")
    );
    assert_eq!(
        reply.header("access-control-allow-headers"),
        Some("Content-Type, Range")
    );
    assert_eq!(
        reply.header("access-control-allow-private-network"),
        Some("true")
    );
    assert!(
        reply
            .header("vary")
            .unwrap()
            .contains("Access-Control-Request-Private-Network")
    );

    let plain = request(address, "OPTIONS", "/api/status", &[("Origin", origin)]);
    assert_eq!(plain.status, 204);
    assert_eq!(plain.header("access-control-allow-private-network"), None);

    let denied = request(
        address,
        "OPTIONS",
        "/api/replay/open",
        &[
            ("Origin", "https://tauri.localhost"),
            ("Access-Control-Request-Method", "POST"),
            ("Access-Control-Request-Private-Network", "true"),
        ],
    );
    assert_eq!(denied.status, 403);
    assert_eq!(denied.header("access-control-allow-origin"), None);
    assert_eq!(denied.header("access-control-allow-private-network"), None);
    assert_eq!(
        request(
            address,
            "OPTIONS",
            "/api/replay/open",
            &[
                ("Origin", origin),
                ("Access-Control-Request-Method", "DELETE"),
            ]
        )
        .status,
        403
    );
    assert_eq!(
        request(
            address,
            "OPTIONS",
            "/api/replay/open",
            &[
                ("Origin", origin),
                ("Access-Control-Request-Headers", "Authorization"),
            ]
        )
        .status,
        403
    );

    let malformed = request(address, "POST", "/api/replay/open", &[("Origin", origin)]);
    assert_eq!(malformed.status, 400);
    assert_eq!(
        malformed.header("access-control-allow-origin"),
        Some(origin)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&malformed.body).unwrap()["ok"],
        false
    );
}

#[test]
fn serves_dist_under_editor_and_retains_demo_range_support() {
    let fixture = tempfile::tempdir().unwrap();
    let dist = fixture.path().join("editor/dist");
    let demo = fixture.path().join("demo");
    fs::create_dir_all(dist.join("assets")).unwrap();
    fs::create_dir_all(&demo).unwrap();
    let index = b"<script type=module src=/editor/assets/editor.js></script>";
    fs::write(dist.join("index.html"), index).unwrap();
    fs::write(dist.join("assets/editor.js"), b"export {};").unwrap();
    fs::write(demo.join("clip.mp4"), b"0123456789").unwrap();
    fs::write(
        dist.parent().unwrap().join("source.ts"),
        b"not a built asset",
    )
    .unwrap();

    let config = EditorServerConfig {
        static_root: Some(dist),
        demo_root: Some(demo),
        ..api_only()
    };
    let server = spawn(config.clone()).unwrap();
    let address = server.local_addr();
    for path in ["/", "/editor"] {
        let redirect = request(address, "GET", path, &[]);
        assert_eq!(redirect.status, 302);
        assert_eq!(redirect.header("location"), Some("/editor/"));
    }
    let html = request(address, "GET", "/editor/", &[]);
    assert_eq!(html.status, 200);
    assert_eq!(html.body, index);
    assert_eq!(
        html.header("content-type"),
        Some("text/html; charset=utf-8")
    );
    let js = request(address, "GET", "/editor/assets/editor.js", &[]);
    assert_eq!(js.status, 200);
    assert_eq!(
        js.header("content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        request(address, "GET", "/editor/source.ts", &[]).status,
        404
    );
    assert_eq!(
        request(address, "GET", "/editor/%2e%2e/source.ts", &[]).status,
        403
    );

    let range = request(address, "GET", "/demo/clip.mp4", &[("Range", "bytes=2-5")]);
    assert_eq!(range.status, 206);
    assert_eq!(range.body, b"2345");
    assert_eq!(range.header("content-type"), Some("video/mp4"));
    assert_eq!(range.header("content-range"), Some("bytes 2-5/10"));

    let api = spawn(EditorServerConfig {
        static_root: None,
        ..config
    })
    .unwrap();
    for path in ["/", "/editor", "/editor/", "/demo/clip.mp4"] {
        assert_eq!(request(api.local_addr(), "GET", path, &[]).status, 404);
    }
    assert_eq!(
        request(api.local_addr(), "GET", "/api/status", &[]).status,
        200
    );
}

fn request_with_body(
    address: SocketAddr,
    method: &str,
    path: &str,
    body: &[u8],
) -> Response {
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {address}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )
    .unwrap();
    stream.write_all(body).unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let end = raw
        .windows(4)
        .position(|bytes| bytes == b"\r\n\r\n")
        .unwrap();
    let mut lines = std::str::from_utf8(&raw[..end]).unwrap().lines();
    let status = lines
        .next()
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers = lines
        .map(|line| {
            let (name, value) = line.split_once(':').unwrap();
            (name.to_ascii_lowercase(), value.trim().into())
        })
        .collect();
    Response {
        status,
        headers,
        body: raw[end + 4..].to_vec(),
    }
}

fn create_flashback_recording(dir: &std::path::Path, version: &str, protocol: u32) {
    fs::write(
        dir.join("metadata.json"),
        serde_json::to_vec(&json!({
            "uuid": "test-uuid",
            "name": "P1 Test Recording",
            "version_string": version,
            "protocol_version": protocol,
            "total_ticks": 40,
            "chunks": {}
        }))
        .unwrap(),
    )
    .unwrap();
}

struct MockBridge {
    addr: SocketAddr,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl MockBridge {
    fn start(backend: &'static str, minecraft: &'static str, protocol: u32) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let thread = thread::spawn(move || {
            while !flag.load(Ordering::Acquire) {
                let Ok((mut stream, _)) = listener.accept() else {
                    break;
                };
                if flag.load(Ordering::Acquire) {
                    break;
                }
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let n = stream.read(&mut chunk).unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    raw.extend_from_slice(&chunk[..n]);
                    if header_end.is_none()
                        && let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n")
                    {
                        header_end = Some(pos + 4);
                        let head_str = String::from_utf8_lossy(&raw[..pos]);
                        for line in head_str.lines().skip(1) {
                            if let Some((k, v)) = line.split_once(':')
                                && k.trim().eq_ignore_ascii_case("content-length")
                            {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    if let Some(end) = header_end
                        && raw.len() >= end + content_length
                    {
                        break;
                    }
                }
                let head = String::from_utf8_lossy(&raw[..header_end.unwrap_or(raw.len())]);
                let first = head.lines().next().unwrap_or("");
                if first.starts_with("GET /status") {
                    let body = serde_json::to_vec(&json!({
                        "ok": true,
                        "backend": backend,
                        "minecraft": minecraft,
                        "protocol": protocol,
                        "ready": true,
                        "replay_open": true,
                        "fps": 60
                    }))
                    .unwrap();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(&body);
                } else if first.starts_with("POST /open") {
                    let body = br#"{"ok":true}"#;
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(body);
                } else if first.starts_with("POST /frame") {
                    let bmp = b"BMmockbmp";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: image/bmp\r\nX-Bridge-Total-Ms: 4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bmp.len()
                    );
                    let _ = stream.write_all(bmp);
                }
            }
        });
        Self {
            addr,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for MockBridge {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(100));
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

#[test]
fn runtime_preview_clients_register_route_update_and_remove() {
    let rec_dir = tempfile::tempdir().unwrap();
    create_flashback_recording(rec_dir.path(), "26.1.2", 775);

    let server = spawn(EditorServerConfig {
        preview_clients: Some(Vec::new()),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    let open_body = serde_json::to_vec(&json!({ "path": rec_dir.path() })).unwrap();
    assert_eq!(request_with_body(addr, "POST", "/api/replay/open", &open_body).status, 200);

    // Initially empty -> unsupported
    let st0: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st0["online"], false);
    assert_eq!(st0["unsupported"], true);

    // Start mock bridge and register at runtime
    let bridge = MockBridge::start("flashback", "26.1.2", 775);
    server.upsert_preview_client(PreviewClient {
        backend: "flashback".into(),
        minecraft: "26.1.2".into(),
        protocol: Some(775),
        instance: "mock-fb-26.1.2".into(),
        address: bridge.addr.to_string(),
    });
    assert_eq!(server.preview_clients().len(), 1);

    // Status now routes to the runtime client and reports online
    let st1: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st1["online"], true);
    assert_eq!(st1["starting"], false);
    assert_eq!(st1["address"], bridge.addr.to_string());

    // Frame request routes through the runtime client and returns BMP
    let frame_body = serde_json::to_vec(&json!({
        "replay_ms": 0,
        "position": [0.0, 80.0, 0.0],
        "forward": [0.0, 0.0, -1.0],
        "roll_deg": 0.0,
        "fov_deg": 70.0,
        "width": 320,
        "height": 180
    }))
    .unwrap();
    let frame_resp = request_with_body(addr, "POST", "/api/replay/frame", &frame_body);
    assert_eq!(frame_resp.status, 200);
    assert_eq!(frame_resp.header("content-type"), Some("image/bmp"));
    assert_eq!(frame_resp.body, b"BMmockbmp");

    // Removing the client takes effect immediately
    assert!(server.remove_preview_client("mock-fb-26.1.2"));
    assert!(!server.remove_preview_client("mock-fb-26.1.2"));
    assert!(server.preview_clients().is_empty());
    let st2: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st2["online"], false);
    assert_eq!(st2["unsupported"], true);

    // set_preview_clients replaces the table
    server.set_preview_clients(vec![PreviewClient {
        backend: "flashback".into(),
        minecraft: "26.1.2".into(),
        protocol: Some(775),
        instance: "replaced-26.1.2".into(),
        address: bridge.addr.to_string(),
    }]);
    let st3: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st3["online"], true);
    assert_eq!(st3["instance"], "replaced-26.1.2");
}

#[test]
fn preview_provider_triggers_once_while_starting_and_recovers_when_registered() {
    let rec_dir = tempfile::tempdir().unwrap();
    create_flashback_recording(rec_dir.path(), "26.1.2", 775);

    let server = spawn(EditorServerConfig {
        preview_clients: Some(Vec::new()),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();
    let registry = server.preview_registry();

    let calls = Arc::new(AtomicUsize::new(0));
    let seen = Arc::new(Mutex::new(Vec::<PreviewNeed>::new()));
    {
        let calls = Arc::clone(&calls);
        let seen = Arc::clone(&seen);
        let reg = registry.clone();
        server.set_preview_provider(Some(Arc::new(move |need: PreviewNeed| {
            calls.fetch_add(1, Ordering::SeqCst);
            seen.lock().unwrap().push(need.clone());
            // Re-entering registry inside callback must not deadlock.
            reg.set_starting(need, Some("正在啟動 Minecraft 26.1.2…".into()));
        })));
    }

    // Opening the recording triggers the provider immediately (no client in table)
    let open_body = serde_json::to_vec(&json!({ "path": rec_dir.path() })).unwrap();
    assert_eq!(request_with_body(addr, "POST", "/api/replay/open", &open_body).status, 200);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    let need = seen.lock().unwrap()[0].clone();
    assert_eq!(need.backend, "flashback");
    assert_eq!(need.minecraft.as_deref(), Some("26.1.2"));
    assert_eq!(need.protocol, Some(775));

    // Repeated status polls & frame requests while starting must report starting and NOT re-trigger provider
    for _ in 0..3 {
        let st: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
        assert_eq!(st["ok"], true);
        assert_eq!(st["online"], false);
        assert_eq!(st["starting"], true);
        assert_eq!(st["progress"], "正在啟動 Minecraft 26.1.2…");
        assert!(st.get("unsupported").is_none());
    }
    let frame_body = serde_json::to_vec(&json!({
        "replay_ms": 0,
        "position": [0.0, 80.0, 0.0],
        "forward": [0.0, 0.0, -1.0],
        "roll_deg": 0.0,
        "fov_deg": 70.0,
        "width": 320,
        "height": 180
    }))
    .unwrap();
    for _ in 0..2 {
        let resp = request_with_body(addr, "POST", "/api/replay/frame", &frame_body);
        assert_eq!(resp.status, 503);
        let body: Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(body["ok"], false);
        assert_eq!(body["starting"], true);
        assert_eq!(body["progress"], "正在啟動 Minecraft 26.1.2…");
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1, "provider must not re-trigger while starting");

    // Updating progress text updates /api/preview/status immediately
    server.set_preview_starting(need.clone(), Some("正在載入模組與資源…".into()));
    let st_prog: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st_prog["starting"], true);
    assert_eq!(st_prog["progress"], "正在載入模組與資源…");

    // Once the bridge is up and registered, starting auto-clears and status flips to online
    let bridge = MockBridge::start("flashback", "26.1.2", 775);
    server.upsert_preview_client(PreviewClient {
        backend: "flashback".into(),
        minecraft: "26.1.2".into(),
        protocol: Some(775),
        instance: "auto-26.1.2".into(),
        address: bridge.addr.to_string(),
    });
    let st_ready: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st_ready["online"], true);
    assert_eq!(st_ready["starting"], false);
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    // If the client later stops (unreachable), provider triggers again once
    drop(bridge);
    let st_down: Value = serde_json::from_slice(&request(addr, "GET", "/api/preview/status", &[]).body).unwrap();
    assert_eq!(st_down["online"], false);
    assert_eq!(st_down["starting"], true);
    assert_eq!(calls.load(Ordering::SeqCst), 2);

    // Clearing starting state allows a manual retry to trigger again
    server.clear_preview_starting(&need);
    let _ = request(addr, "GET", "/api/preview/status", &[]);
    assert_eq!(calls.load(Ordering::SeqCst), 3);
}

#[test]
fn slow_terrain_mesh_does_not_block_frame_status_or_entities() {
    let rec_dir = tempfile::tempdir().unwrap();
    create_flashback_recording(rec_dir.path(), "26.1.2", 775);

    let bridge = MockBridge::start("flashback", "26.1.2", 775);
    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let entered_tx = Mutex::new(Some(entered_tx));
    let release_rx = Mutex::new(release_rx);

    let server = spawn(EditorServerConfig {
        preview_clients: Some(vec![PreviewClient {
            backend: "flashback".into(),
            minecraft: "26.1.2".into(),
            protocol: Some(775),
            instance: "mock-fb-26.1.2".into(),
            address: bridge.addr.to_string(),
        }]),
        on_terrain_mesh_hook: Some(Arc::new(move || {
            if let Some(tx) = entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5));
        })),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    let open_body = serde_json::to_vec(&json!({ "path": rec_dir.path() })).unwrap();
    assert_eq!(
        request_with_body(addr, "POST", "/api/replay/open", &open_body).status,
        200
    );

    // Start a slow terrain.mesh request on a background thread and wait until it is executing.
    let mesh_thread = thread::spawn(move || {
        let body = serde_json::to_vec(&json!({
            "time_ms": 0,
            "center": [0, 0],
            "radius": 2,
            "known": []
        }))
        .unwrap();
        request_with_body(addr, "POST", "/api/replay/terrain.mesh", &body)
    });
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("terrain.mesh handler did not enter hook");

    // While terrain.mesh is blocked inside its hook, preview/status, frame, and entities
    // must all complete promptly without waiting for terrain.mesh to finish.
    let start = Instant::now();

    let status_resp = request(addr, "GET", "/api/preview/status", &[]);
    assert_eq!(status_resp.status, 200);
    let status_json: Value = serde_json::from_slice(&status_resp.body).unwrap();
    assert_eq!(status_json["online"], true);

    let frame_body = serde_json::to_vec(&json!({
        "replay_ms": 0,
        "position": [0.0, 80.0, 0.0],
        "forward": [0.0, 0.0, -1.0],
        "roll_deg": 0.0,
        "fov_deg": 70.0,
        "width": 320,
        "height": 180
    }))
    .unwrap();
    let frame_resp = request_with_body(addr, "POST", "/api/replay/frame", &frame_body);
    assert_eq!(frame_resp.status, 200);
    assert_eq!(frame_resp.header("content-type"), Some("image/bmp"));
    assert_eq!(frame_resp.body, b"BMmockbmp");

    let entities_resp = request(addr, "GET", "/api/replay/entities?time_ms=0", &[]);
    assert_eq!(entities_resp.status, 200);
    let entities_json: Value = serde_json::from_slice(&entities_resp.body).unwrap();
    assert_eq!(entities_json["ok"], true);

    assert!(
        start.elapsed() < Duration::from_millis(500),
        "concurrent status/frame/entities took {:?} while terrain.mesh was paused",
        start.elapsed()
    );

    // Release terrain.mesh and verify it also completes cleanly.
    release_tx.send(()).unwrap();
    let mesh_resp = mesh_thread.join().unwrap();
    assert_eq!(mesh_resp.status, 200);
}

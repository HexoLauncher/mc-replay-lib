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

#[test]
fn preview_mask_reopen_and_export_proxies_preserve_bridge_status_codes() {
    let rec_dir = tempfile::tempdir().unwrap();
    create_flashback_recording(rec_dir.path(), "26.1.2", 775);

    #[derive(Default)]
    struct BridgeState {
        open_count: usize,
        mask_mode: String,
        mask_status_override: Option<(u16, Value)>,
        exporting: bool,
        export_state: String,
        last_export_body: Option<Value>,
        last_mask_body: Option<Value>,
    }

    let state = Arc::new(Mutex::new(BridgeState {
        mask_mode: "off".into(),
        export_state: "idle".into(),
        ..Default::default()
    }));
    let rec_canonical = fs::canonicalize(rec_dir.path())
        .unwrap()
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('/', "\\");

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let bridge_addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let state_bg = Arc::clone(&state);
    let rec_path_bg = rec_canonical.clone();

    let bridge_thread = thread::spawn(move || {
        for stream in listener.incoming() {
            if stop_bg.load(Ordering::Acquire) {
                break;
            }
            let Ok(mut stream) = stream else { break };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut header_end = None;
            let mut content_length = 0usize;
            while let Ok(n) = stream.read(&mut chunk) {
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
            let end = header_end.unwrap_or(raw.len());
            let head = String::from_utf8_lossy(&raw[..end]);
            let first = head.lines().next().unwrap_or("");
            let body_bytes = &raw[end..];
            let mut st = state_bg.lock().unwrap();

            let write_json = |stream: &mut TcpStream, code: u16, reason: &str, val: &Value| {
                let bytes = serde_json::to_vec(val).unwrap();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(&bytes);
            };

            if first.starts_with("GET /status") {
                write_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "ok": true,
                        "backend": "flashback",
                        "minecraft": "26.1.2",
                        "protocol": 775,
                        "ready": true,
                        "replay_open": true,
                        "path": rec_path_bg,
                    }),
                );
            } else if first.starts_with("POST /open") {
                if st.exporting {
                    write_json(
                        &mut stream,
                        409,
                        "Conflict",
                        &json!({ "ok": false, "error": "export in progress" }),
                    );
                } else {
                    st.open_count += 1;
                    write_json(&mut stream, 200, "OK", &json!({ "ok": true }));
                }
            } else if first.starts_with("POST /frame") {
                if st.exporting {
                    write_json(
                        &mut stream,
                        409,
                        "Conflict",
                        &json!({ "ok": false, "error": "export in progress" }),
                    );
                } else {
                    let bmp = b"BMmockbmp";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: image/bmp\r\nX-Bridge-Total-Ms: 4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bmp.len()
                    );
                    let _ = stream.write_all(bmp);
                }
            } else if first.starts_with("GET /mask") {
                if let Some((code, val)) = st.mask_status_override.clone() {
                    write_json(&mut stream, code, "Error", &val);
                } else {
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "ok": true,
                            "mode": st.mask_mode,
                            "boxes": [],
                            "active": [],
                            "hidden": 0,
                            "available": true
                        }),
                    );
                }
            } else if first.starts_with("POST /mask") {
                if st.exporting {
                    write_json(
                        &mut stream,
                        409,
                        "Conflict",
                        &json!({ "ok": false, "error": "export in progress" }),
                    );
                } else if let Some((code, val)) = st.mask_status_override.clone() {
                    write_json(&mut stream, code, "Error", &val);
                } else {
                    let val: Value = serde_json::from_slice(body_bytes).unwrap();
                    st.mask_mode = val["mode"].as_str().unwrap_or("off").into();
                    st.last_mask_body = Some(val.clone());
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "ok": true,
                            "mode": st.mask_mode,
                            "boxes": val["boxes"],
                            "active": [0],
                            "hidden": 42,
                            "available": true
                        }),
                    );
                }
            } else if first.starts_with("POST /export/cancel") {
                st.exporting = false;
                st.export_state = "cancelled".into();
                write_json(&mut stream, 200, "OK", &json!({ "ok": true, "state": "cancelled" }));
            } else if first.starts_with("POST /export") {
                let val: Value = serde_json::from_slice(body_bytes).unwrap();
                st.last_export_body = Some(val);
                st.exporting = true;
                st.export_state = "rendering".into();
                write_json(&mut stream, 202, "Accepted", &json!({ "ok": true, "state": "preparing" }));
            } else if first.starts_with("GET /export") {
                write_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "state": st.export_state,
                        "frame": 12,
                        "frames": 120,
                        "output": "C:\\tmp\\out.mp4",
                        "error": null,
                        "elapsed_ms": 1500
                    }),
                );
            }
        }
    });

    let server = spawn(EditorServerConfig {
        preview_clients: Some(vec![PreviewClient {
            backend: "flashback".into(),
            minecraft: "26.1.2".into(),
            protocol: Some(775),
            instance: "mock-fb-26.1.2".into(),
            address: bridge_addr.to_string(),
        }]),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    // Open recording
    let open_body = serde_json::to_vec(&json!({ "path": rec_dir.path() })).unwrap();
    assert_eq!(request_with_body(addr, "POST", "/api/replay/open", &open_body).status, 200);

    // 1. Reopen unconditionally calls POST /open even though /status already reports path == wanted
    let reopen_resp = request_with_body(addr, "POST", "/api/preview/reopen", b"{}");
    assert_eq!(reopen_resp.status, 200);
    assert_eq!(state.lock().unwrap().open_count, 1);
    let reopen_resp2 = request_with_body(addr, "POST", "/api/preview/reopen", b"{}");
    assert_eq!(reopen_resp2.status, 200);
    assert_eq!(state.lock().unwrap().open_count, 2);

    // 2. Mask GET & POST pass through 200, 400 (old bridge), 404 (no /mask)
    let mask_payload = serde_json::to_vec(&json!({
        "mode": "blacklist",
        "boxes": [{ "box": [0, 64, 0, 5, 70, 5], "from_ms": 1000, "to_ms": 3000 }]
    }))
    .unwrap();
    let m_post = request_with_body(addr, "POST", "/api/preview/mask", &mask_payload);
    assert_eq!(m_post.status, 200);
    let m_json: Value = serde_json::from_slice(&m_post.body).unwrap();
    assert_eq!(m_json["mode"], "blacklist");
    assert_eq!(m_json["hidden"], 42);

    state.lock().unwrap().mask_status_override = Some((400, json!({ "ok": false, "error": "expected 6-int array" })));
    let m_400 = request_with_body(addr, "POST", "/api/preview/mask", &mask_payload);
    assert_eq!(m_400.status, 400);

    state.lock().unwrap().mask_status_override = Some((404, json!({ "ok": false, "error": "not found" })));
    let m_404 = request(addr, "GET", "/api/preview/mask", &[]);
    assert_eq!(m_404.status, 404);
    state.lock().unwrap().mask_status_override = None;

    // 3. Save with mask persists mcreplay/mask.json into the archive and returns summary.mask
    let save_body = serde_json::to_vec(&json!({
        "edits": {
            "mask": {
                "mode": "whitelist",
                "boxes": [{
                    "id": "box-1",
                    "name": "Stage",
                    "min": [1, 64, 2],
                    "max": [8, 72, 9],
                    "from_ms": 500,
                    "to_ms": null,
                    "enabled": true
                }],
                "block_mode": "blacklist",
                "blocks": [" Stone ", "minecraft:stone", "mod:custom_block"]
            }
        }
    }))
    .unwrap();
    let save_resp = request_with_body(addr, "POST", "/api/replay/save", &save_body);
    assert_eq!(save_resp.status, 200);
    let save_json: Value = serde_json::from_slice(&save_resp.body).unwrap();
    assert_eq!(save_json["summary"]["mask"]["mode"], "whitelist");
    assert_eq!(save_json["summary"]["mask"]["boxes"][0]["name"], "Stage");
    assert_eq!(save_json["summary"]["mask"]["block_mode"], "blacklist");
    assert_eq!(
        save_json["summary"]["mask"]["blocks"],
        json!(["minecraft:stone", "mod:custom_block"])
    );

    // 4. Export lifecycle: POST /export -> 202, GET /export -> 200, frame/mask/reopen -> 409, cancel -> 200
    let export_body = serde_json::to_vec(&json!({
        "output": "C:\\tmp\\out.mp4",
        "width": 1920,
        "height": 1080,
        "fps": 60,
        "start_ms": 0,
        "end_ms": 2000
    }))
    .unwrap();
    let exp_start = request_with_body(addr, "POST", "/api/preview/export", &export_body);
    assert_eq!(exp_start.status, 202);

    let exp_status = request(addr, "GET", "/api/preview/export", &[]);
    assert_eq!(exp_status.status, 200);
    let exp_json: Value = serde_json::from_slice(&exp_status.body).unwrap();
    assert_eq!(exp_json["state"], "rendering");
    assert_eq!(exp_json["frame"], 12);

    // While exporting, mask POST, reopen, and frame return 409
    assert_eq!(request_with_body(addr, "POST", "/api/preview/mask", &mask_payload).status, 409);
    assert_eq!(request_with_body(addr, "POST", "/api/preview/reopen", b"{}").status, 409);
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
    assert_eq!(request_with_body(addr, "POST", "/api/replay/frame", &frame_body).status, 409);

    // Cancel clears exporting state
    let cancel = request_with_body(addr, "POST", "/api/preview/export/cancel", b"{}");
    assert_eq!(cancel.status, 200);
    let exp_after = request(addr, "GET", "/api/preview/export", &[]);
    let exp_after_json: Value = serde_json::from_slice(&exp_after.body).unwrap();
    assert_eq!(exp_after_json["state"], "cancelled");

    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect_timeout(&bridge_addr, Duration::from_millis(100));
    let _ = bridge_thread.join();
}

#[test]
fn save_closes_and_reopens_preview_client_and_handles_409_and_404_cleanly() {
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    let dir = tempfile::tempdir().unwrap();
    let mcpr_path = dir.path().join("clip.mcpr");
    {
        let mut zip = ZipWriter::new(fs::File::create(&mcpr_path).unwrap());
        let opts = SimpleFileOptions::default();
        zip.start_file("metaData.json", opts).unwrap();
        zip.write_all(
            br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":763,"duration":5000,"mcversion":"1.20.1"}"#,
        )
        .unwrap();
        zip.start_file("recording.tmcpr", opts).unwrap();
        zip.finish().unwrap();
    }

    let canonical_mcpr = fs::canonicalize(&mcpr_path)
        .unwrap()
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('/', "\\");

    #[derive(Default)]
    struct LockBridgeState {
        replay_open: bool,
        close_mode: u16, // 200 = close & release, 409 = exporting conflict, 404 = old bridge
        close_calls: usize,
        open_calls: usize,
        held_file: Option<fs::File>,
    }

    let lock_file = |p: &std::path::Path| -> fs::File {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .read(true)
                .share_mode(1) // FILE_SHARE_READ: lets save read zip, blocks delete/rename!
                .open(p)
                .unwrap()
        }
        #[cfg(not(windows))]
        {
            fs::File::open(p).unwrap()
        }
    };

    let state = Arc::new(Mutex::new(LockBridgeState {
        replay_open: true,
        close_mode: 200,
        close_calls: 0,
        open_calls: 0,
        held_file: Some(lock_file(&mcpr_path)),
    }));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let bridge_addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let state_bg = Arc::clone(&state);
    let path_bg = canonical_mcpr.clone();
    let mcpr_bg = mcpr_path.clone();

    let bridge_thread = thread::spawn(move || {
        for stream in listener.incoming() {
            if stop_bg.load(Ordering::Acquire) {
                break;
            }
            let Ok(mut stream) = stream else { break };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut raw = Vec::new();
            let mut chunk = [0u8; 4096];
            let mut header_end = None;
            let mut content_length = 0usize;
            while let Ok(n) = stream.read(&mut chunk) {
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
            let end = header_end.unwrap_or(raw.len());
            let head = String::from_utf8_lossy(&raw[..end]);
            let first = head.lines().next().unwrap_or("");
            let mut st = state_bg.lock().unwrap();
            let write_json = |stream: &mut TcpStream, code: u16, reason: &str, val: &Value| {
                let bytes = serde_json::to_vec(val).unwrap();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    bytes.len()
                );
                let _ = stream.write_all(&bytes);
            };
            if first.starts_with("GET /status") {
                write_json(
                    &mut stream,
                    200,
                    "OK",
                    &json!({
                        "ok": true,
                        "backend": "replaymod",
                        "minecraft": "1.20.1",
                        "protocol": 763,
                        "ready": true,
                        "replay_open": st.replay_open,
                        "path": path_bg,
                    }),
                );
            } else if first.starts_with("POST /close") {
                st.close_calls += 1;
                match st.close_mode {
                    200 => {
                        st.held_file = None;
                        st.replay_open = false;
                        write_json(&mut stream, 200, "OK", &json!({ "ok": true, "closed": true }));
                    }
                    409 => {
                        write_json(
                            &mut stream,
                            409,
                            "Conflict",
                            &json!({ "ok": false, "error": "export in progress" }),
                        );
                    }
                    _ => {
                        write_json(
                            &mut stream,
                            404,
                            "Not Found",
                            &json!({ "ok": false, "error": "not found" }),
                        );
                    }
                }
            } else if first.starts_with("POST /open") {
                st.open_calls += 1;
                st.held_file = Some(lock_file(&mcpr_bg));
                st.replay_open = true;
                write_json(&mut stream, 200, "OK", &json!({ "ok": true }));
            }
        }
    });

    let server = spawn(EditorServerConfig {
        preview_clients: Some(vec![PreviewClient {
            backend: "replaymod".into(),
            minecraft: "1.20.1".into(),
            protocol: Some(763),
            instance: "mock-rm-1.20.1".into(),
            address: bridge_addr.to_string(),
        }]),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    let open_body = serde_json::to_vec(&json!({ "path": mcpr_path })).unwrap();
    assert_eq!(request_with_body(addr, "POST", "/api/replay/open", &open_body).status, 200);

    // 1. Bridge supports POST /close -> closes, saves in place despite Windows file lock, reopens once
    let save_body = serde_json::to_vec(&json!({
        "edits": { "rename": "Saved Cleanly" }
    }))
    .unwrap();
    let save_resp = request_with_body(addr, "POST", "/api/replay/save", &save_body);
    assert_eq!(save_resp.status, 200, "save failed: {}", String::from_utf8_lossy(&save_resp.body));
    let save_json: Value = serde_json::from_slice(&save_resp.body).unwrap();
    assert_eq!(save_json["bridge_reopened"], true);
    assert_eq!(save_json["summary"]["server_name"], "Saved Cleanly");
    {
        let st = state.lock().unwrap();
        assert_eq!(st.close_calls, 1);
        assert_eq!(st.open_calls, 1);
        assert!(st.replay_open);
    }

    // 2. Bridge returns 409 on POST /close (exporting) -> save returns 409 cleanly
    state.lock().unwrap().close_mode = 409;
    let save_409 = request_with_body(addr, "POST", "/api/replay/save", &save_body);
    assert_eq!(save_409.status, 409);

    // 3. Old bridge returns 404 on POST /close while holding lock on Windows -> clear error & no leftover .tmp
    #[cfg(windows)]
    {
        state.lock().unwrap().close_mode = 404;
        let save_404 = request_with_body(addr, "POST", "/api/replay/save", &save_body);
        assert_eq!(save_404.status, 400);
        let err_json: Value = serde_json::from_slice(&save_404.body).unwrap();
        let err_msg = err_json["error"].as_str().unwrap_or("");
        assert!(
            err_msg.contains("POST /close") && err_msg.contains("404"),
            "expected clear cause message, got: {err_msg}"
        );
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftover_tmps.is_empty(), "leftover tmp files: {leftover_tmps:?}");
    }

    state.lock().unwrap().held_file = None;
    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect_timeout(&bridge_addr, Duration::from_millis(100));
    let _ = bridge_thread.join();
}

#[test]
fn save_blocks_concurrent_frame_and_reopen_from_relocking_file() {
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    let dir = tempfile::tempdir().unwrap();
    let mcpr_path = dir.path().join("concurrent.mcpr");
    {
        let mut zip = ZipWriter::new(fs::File::create(&mcpr_path).unwrap());
        let opts = SimpleFileOptions::default();
        zip.start_file("metaData.json", opts).unwrap();
        zip.write_all(
            br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":763,"duration":5000,"mcversion":"1.20.1"}"#,
        )
        .unwrap();
        zip.start_file("recording.tmcpr", opts).unwrap();
        zip.finish().unwrap();
    }

    let canonical_mcpr = fs::canonicalize(&mcpr_path)
        .unwrap_or_else(|_| mcpr_path.clone())
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('/', "\\");

    let (close_entered_tx, close_entered_rx) = mpsc::channel::<()>();
    let (allow_close_tx, allow_close_rx) = mpsc::channel::<()>();
    let allow_close_rx = Arc::new(Mutex::new(allow_close_rx));

    struct ConcurrentBridgeState {
        replay_open: bool,
        close_calls: usize,
        open_calls: usize,
        frame_calls: usize,
    }
    let state = Arc::new(Mutex::new(ConcurrentBridgeState {
        replay_open: true,
        close_calls: 0,
        open_calls: 0,
        frame_calls: 0,
    }));

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let bridge_addr = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let state_bg = Arc::clone(&state);
    let path_bg = canonical_mcpr.clone();

    let bridge_thread = thread::spawn(move || {
        let mut workers = Vec::new();
        for stream in listener.incoming() {
            if stop_bg.load(Ordering::Acquire) {
                break;
            }
            let Ok(mut stream) = stream else { break };
            let state_w = Arc::clone(&state_bg);
            let path_w = path_bg.clone();
            let close_entered = close_entered_tx.clone();
            let allow_close = Arc::clone(&allow_close_rx);
            workers.push(thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let mut raw = Vec::new();
                let mut chunk = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                while let Ok(n) = stream.read(&mut chunk) {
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
                let end = header_end.unwrap_or(raw.len());
                let head = String::from_utf8_lossy(&raw[..end]);
                let first = head.lines().next().unwrap_or("");
                let write_json = |stream: &mut TcpStream, code: u16, reason: &str, val: &Value| {
                    let bytes = serde_json::to_vec(val).unwrap();
                    let _ = write!(
                        stream,
                        "HTTP/1.1 {code} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bytes.len()
                    );
                    let _ = stream.write_all(&bytes);
                };
                if first.starts_with("GET /status") {
                    let open = state_w.lock().unwrap().replay_open;
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &json!({
                            "ok": true,
                            "backend": "replaymod",
                            "minecraft": "1.20.1",
                            "protocol": 763,
                            "ready": true,
                            "replay_open": open,
                            "path": path_w,
                        }),
                    );
                } else if first.starts_with("POST /close") {
                    {
                        let mut st = state_w.lock().unwrap();
                        st.close_calls += 1;
                        st.replay_open = false;
                    }
                    let _ = close_entered.send(());
                    let _ = allow_close
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    write_json(&mut stream, 200, "OK", &json!({ "ok": true, "closed": true }));
                } else if first.starts_with("POST /open") {
                    let mut st = state_w.lock().unwrap();
                    st.open_calls += 1;
                    st.replay_open = true;
                    write_json(&mut stream, 200, "OK", &json!({ "ok": true }));
                } else if first.starts_with("POST /frame") {
                    state_w.lock().unwrap().frame_calls += 1;
                    let bmp = b"BMmockbmp";
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: image/bmp\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        bmp.len()
                    );
                    let _ = stream.write_all(bmp);
                }
            }));
        }
        for w in workers {
            let _ = w.join();
        }
    });

    let server = spawn(EditorServerConfig {
        preview_clients: Some(vec![PreviewClient {
            backend: "replaymod".into(),
            minecraft: "1.20.1".into(),
            protocol: Some(763),
            instance: "mock-rm-1.20.1".into(),
            address: bridge_addr.to_string(),
        }]),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    let open_body = serde_json::to_vec(&json!({ "path": mcpr_path })).unwrap();
    assert_eq!(request_with_body(addr, "POST", "/api/replay/open", &open_body).status, 200);

    // Kick off save in background; pause inside bridge POST /close while bridge_save_lock is write-locked.
    let save_thread = thread::spawn(move || {
        let save_body = serde_json::to_vec(&json!({
            "edits": { "rename": "Saved Without Race" }
        }))
        .unwrap();
        request_with_body(addr, "POST", "/api/replay/save", &save_body)
    });

    close_entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("save must call POST /close on bridge");

    // While save is in progress:
    // 1. POST /api/replay/frame returns 503 { saving: true } immediately without calling /open or /frame.
    let frame_body = serde_json::to_vec(&json!({
        "replay_ms": 1000,
        "position": [0.0, 64.0, 0.0],
        "forward": [0.0, 0.0, 1.0],
        "fov_deg": 70.0
    }))
    .unwrap();
    let frame_resp = request_with_body(addr, "POST", "/api/replay/frame", &frame_body);
    assert_eq!(frame_resp.status, 503);
    let frame_json: Value = serde_json::from_slice(&frame_resp.body).unwrap();
    assert_eq!(frame_json["saving"], true);

    // 2. POST /api/preview/reopen returns 409 { saving: true } without calling /open.
    let reopen_resp = request_with_body(addr, "POST", "/api/preview/reopen", b"{}");
    assert_eq!(reopen_resp.status, 409);
    let reopen_json: Value = serde_json::from_slice(&reopen_resp.body).unwrap();
    assert_eq!(reopen_json["saving"], true);

    // 3. GET /api/preview/status remains non-blocking and returns 200.
    let status_resp = request(addr, "GET", "/api/preview/status", &[]);
    assert_eq!(status_resp.status, 200);

    // Let save finish and verify clean reopen with zero stray bridge /open or /frame calls.
    allow_close_tx.send(()).unwrap();
    let save_resp = save_thread.join().unwrap();
    assert_eq!(save_resp.status, 200, "save failed: {}", String::from_utf8_lossy(&save_resp.body));
    let save_json: Value = serde_json::from_slice(&save_resp.body).unwrap();
    assert_eq!(save_json["bridge_reopened"], true);
    {
        let st = state.lock().unwrap();
        assert_eq!(st.close_calls, 1);
        assert_eq!(st.open_calls, 1);
        assert_eq!(st.frame_calls, 0);
    }

    stop.store(true, Ordering::Release);
    let _ = TcpStream::connect_timeout(&bridge_addr, Duration::from_millis(100));
    let _ = bridge_thread.join();
}

#[test]
fn reveal_endpoint_validates_paths_and_invokes_hook_only_for_existing() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("clip_mask.mp4");
    fs::write(&file, b"test-mp4").unwrap();
    let missing = dir.path().join("missing.mp4");

    let revealed: Arc<Mutex<Vec<std::path::PathBuf>>> = Arc::new(Mutex::new(Vec::new()));
    let revealed_cb = Arc::clone(&revealed);

    let server = spawn(EditorServerConfig {
        on_reveal_hook: Some(Arc::new(move |p| {
            revealed_cb.lock().unwrap().push(p.to_path_buf());
            Ok(())
        })),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    // Empty path -> 400
    let empty_resp = request_with_body(
        addr,
        "POST",
        "/api/reveal",
        &serde_json::to_vec(&json!({ "path": "   " })).unwrap(),
    );
    assert_eq!(empty_resp.status, 400);

    // Non-existent path -> 404
    let missing_resp = request_with_body(
        addr,
        "POST",
        "/api/reveal",
        &serde_json::to_vec(&json!({ "path": missing })).unwrap(),
    );
    assert_eq!(missing_resp.status, 404);
    assert!(revealed.lock().unwrap().is_empty());

    // Existing file -> 200 and hook invoked with canonical path
    let ok_file = request_with_body(
        addr,
        "POST",
        "/api/reveal",
        &serde_json::to_vec(&json!({ "path": file })).unwrap(),
    );
    assert_eq!(ok_file.status, 200);
    let ok_json: Value = serde_json::from_slice(&ok_file.body).unwrap();
    assert_eq!(ok_json["ok"], true);
    assert_eq!(revealed.lock().unwrap().len(), 1);
    assert!(revealed.lock().unwrap()[0].ends_with("clip_mask.mp4"));

    // Existing directory -> 200
    let ok_dir = request_with_body(
        addr,
        "POST",
        "/api/reveal",
        &serde_json::to_vec(&json!({ "path": dir.path() })).unwrap(),
    );
    assert_eq!(ok_dir.status, 200);
    assert_eq!(revealed.lock().unwrap().len(), 2);
}

#[test]
fn blocks_endpoint_returns_sorted_unique_non_air_blocks_by_protocol() {
    let server = spawn(api_only()).unwrap();
    let addr = server.local_addr();

    let assert_valid_blocks = |val: &Value| -> Vec<String> {
        let arr = val["blocks"].as_array().expect("blocks array");
        assert!(!arr.is_empty());
        let list: Vec<String> = arr
            .iter()
            .map(|v| v.as_str().expect("string block id").to_owned())
            .collect();
        for pair in list.windows(2) {
            assert!(
                pair[0] < pair[1],
                "blocks must be strictly sorted & unique: {:?}",
                pair
            );
        }
        assert!(list.iter().all(|id| id.starts_with("minecraft:")));
        assert!(!list.iter().any(|id| {
            matches!(
                id.as_str(),
                "minecraft:air" | "minecraft:cave_air" | "minecraft:void_air"
            )
        }));
        assert!(list.iter().any(|id| id == "minecraft:stone"));
        list
    };

    // 1. No open recording -> newest bundled table, protocol null
    let r_none = request(addr, "GET", "/api/blocks", &[]);
    assert_eq!(r_none.status, 200);
    let v_none: Value = serde_json::from_slice(&r_none.body).unwrap();
    assert!(v_none["protocol"].is_null());
    let newest_blocks = assert_valid_blocks(&v_none);
    assert!(
        newest_blocks
            .iter()
            .any(|id| id == "minecraft:pale_oak_planks")
    );

    // 2. Recording with known protocol 763 (1.20.1) -> protocol 763, 1.20.1 block table
    let dir = tempfile::tempdir().unwrap();
    let rec_763 = dir.path().join("rec_763");
    fs::create_dir_all(&rec_763).unwrap();
    fs::write(
        rec_763.join("metadata.json"),
        br#"{"uuid":"00000000-0000-0000-0000-000000000763","name":"r763","protocol_version":763,"version_string":"1.20.1","total_ticks":4,"chunks":{}}"#,
    )
    .unwrap();
    let open_763 = serde_json::to_vec(&json!({ "path": rec_763 })).unwrap();
    assert_eq!(
        request_with_body(addr, "POST", "/api/replay/open", &open_763).status,
        200
    );

    let r_763 = request(addr, "GET", "/api/blocks", &[]);
    assert_eq!(r_763.status, 200);
    let v_763: Value = serde_json::from_slice(&r_763.body).unwrap();
    assert_eq!(v_763["protocol"], 763);
    let blocks_763 = assert_valid_blocks(&v_763);
    assert!(
        !blocks_763
            .iter()
            .any(|id| id == "minecraft:pale_oak_planks")
    );
    assert!(blocks_763.len() < newest_blocks.len());

    // 3. Recording with unknown protocol -> falls back to newest bundled table, protocol null
    let rec_unknown = dir.path().join("rec_unknown");
    fs::create_dir_all(&rec_unknown).unwrap();
    fs::write(
        rec_unknown.join("metadata.json"),
        br#"{"uuid":"00000000-0000-0000-0000-000000099999","name":"r99999","protocol_version":99999,"version_string":"99.0","total_ticks":4,"chunks":{}}"#,
    )
    .unwrap();
    let open_unknown = serde_json::to_vec(&json!({ "path": rec_unknown })).unwrap();
    assert_eq!(
        request_with_body(addr, "POST", "/api/replay/open", &open_unknown).status,
        200
    );

    let r_unknown = request(addr, "GET", "/api/blocks", &[]);
    assert_eq!(r_unknown.status, 200);
    let v_unknown: Value = serde_json::from_slice(&r_unknown.body).unwrap();
    assert!(v_unknown["protocol"].is_null());
    let blocks_unknown = assert_valid_blocks(&v_unknown);
    assert_eq!(blocks_unknown, newest_blocks);
}

#[test]
fn block_icon_endpoint_serves_svg_cache_control_and_errors() {
    let dir = tempfile::tempdir().unwrap();
    let jar_path = dir.path().join("fake-client.jar");
    {
        let file = fs::File::create(&jar_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = zip::write::SimpleFileOptions::default();

        let mut png = Vec::new();
        png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&16u32.to_be_bytes());
        png.extend_from_slice(&16u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&[0xAE, 0x42, 0x60, 0x82]);

        let entries: &[(&str, &[u8])] = &[
            (
                "assets/minecraft/items/stone.json",
                br#"{"model":{"type":"minecraft:model","model":"minecraft:block/stone"}}"#,
            ),
            (
                "assets/minecraft/models/block/stone.json",
                br##"{
                    "textures":{"all":"minecraft:block/stone"},
                    "elements":[{
                        "from":[0,0,0],"to":[16,16,16],
                        "faces":{
                            "up":{"texture":"#all"},
                            "north":{"texture":"#all"},
                            "east":{"texture":"#all"}
                        }
                    }]
                }"##,
            ),
            ("assets/minecraft/textures/block/stone.png", &png),
        ];
        for (name, bytes) in entries {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(bytes).unwrap();
        }
        zip.finish().unwrap();
    }

    let server = spawn(EditorServerConfig {
        client_jar: Some(jar_path),
        ..api_only()
    })
    .unwrap();
    let addr = server.local_addr();

    // Valid block icon -> 200 image/svg+xml + single Cache-Control: max-age=86400
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write!(
        stream,
        "GET /api/blocks/icon?id=minecraft%3Astone&v=1.21.4 HTTP/1.1\r\nHost: {addr}\r\n\r\n"
    )
    .unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
    let head = std::str::from_utf8(&raw[..split]).unwrap();
    let body = std::str::from_utf8(&raw[split + 4..]).unwrap();
    assert!(head.starts_with("HTTP/1.1 200 OK\r\n"), "{head}");
    let cc_headers: Vec<&str> = head
        .lines()
        .filter(|l| l.to_ascii_lowercase().starts_with("cache-control:"))
        .collect();
    assert_eq!(cc_headers, vec!["Cache-Control: max-age=86400"]);
    assert!(
        head.lines()
            .any(|l| l.eq_ignore_ascii_case("Content-Type: image/svg+xml"))
    );
    assert!(body.starts_with("<svg ") && body.contains("data:image/png;base64,"));

    // Invalid IDs -> 400 JSON
    for bad in [
        "/api/blocks/icon",
        "/api/blocks/icon?id=stone",
        "/api/blocks/icon?id=minecraft:..%2Fsecret",
        "/api/blocks/icon?id=Minecraft:stone",
    ] {
        let resp = request(addr, "GET", bad, &[]);
        assert_eq!(resp.status, 400, "{bad}");
        let v: Value = serde_json::from_slice(&resp.body).unwrap();
        assert_eq!(v["ok"], false);
    }

    // Missing block -> 404 JSON
    let miss = request(addr, "GET", "/api/blocks/icon?id=minecraft%3Aunknown_block", &[]);
    assert_eq!(miss.status, 404);
    let miss_json: Value = serde_json::from_slice(&miss.body).unwrap();
    assert_eq!(miss_json["ok"], false);
    assert_eq!(miss.header("cache-control"), Some("no-cache"));

    // Server with nonexistent explicit jar -> 404 JSON
    let no_jar_server = spawn(EditorServerConfig {
        client_jar: Some(dir.path().join("does-not-exist.jar")),
        ..api_only()
    })
    .unwrap();
    let no_jar = request(
        no_jar_server.local_addr(),
        "GET",
        "/api/blocks/icon?id=minecraft%3Astone",
        &[],
    );
    assert_eq!(no_jar.status, 404);
    let no_jar_json: Value = serde_json::from_slice(&no_jar.body).unwrap();
    assert_eq!(no_jar_json["ok"], false);
}

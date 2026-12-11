//! Which resident Minecraft client renders previews for a recording.
//!
//! Each preview client is one Minecraft instance running a replay mod plus
//! the mc-replay-bridge mod build for its version. The editor picks a client by the
//! recording's replay mod and Minecraft version:
//!
//! * Flashback only opens recordings made with the client's own protocol version
//!   (1.21 recordings open in 1.21.1, which shares protocol 767).
//! * Replay Mod converts older recordings with its bundled ViaVersion, never newer ones,
//!   so any client at or above the recording's version can play it. The closest one wins,
//!   since it translates the least.
//!
//! The table comes from `preview-clients.json` (see [`load_clients`]); without one the
//! two clients the README sets up are used.

use std::cmp::Ordering;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

/// One configured preview client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PreviewClient {
    /// Replay mod the client runs, as its bridge reports it: `replaymod` or `flashback`.
    pub backend: String,
    /// Minecraft version of the client, e.g. `1.21.1`.
    pub minecraft: String,
    /// Network protocol of that version. Needed only for versions missing from
    /// [`protocol_for_version`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<u32>,
    /// Launcher instance to start, named in messages.
    pub instance: String,
    /// Bridge address (`host:port`).
    pub address: String,
}

impl PreviewClient {
    pub fn protocol(&self) -> Option<u32> {
        self.protocol.or_else(|| protocol_for_version(&self.minecraft))
    }
}

/// The recording side of the match.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecordingVersion {
    /// `replaymod` for .mcpr, `flashback` for Flashback .zip.
    pub backend: &'static str,
    pub minecraft: Option<String>,
    pub protocol: Option<u32>,
}

impl RecordingVersion {
    pub fn for_path(path: &Path, minecraft: Option<String>, protocol: Option<u32>) -> Self {
        let mcpr = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("mcpr"));
        let backend = if mcpr { "replaymod" } else { "flashback" };
        let protocol = protocol
            .filter(|p| *p > 0)
            .or_else(|| minecraft.as_deref().and_then(protocol_for_version));
        Self { backend, minecraft, protocol }
    }

    /// `Minecraft 1.21 · Flashback`-style label for messages.
    pub fn label(&self) -> String {
        format!(
            "Minecraft {}（{}）",
            self.minecraft.as_deref().unwrap_or("未知版本"),
            backend_name(self.backend)
        )
    }
}

/// Owned description of a preview client needed by the currently open recording,
/// reported to an embedder's preview provider hook.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PreviewNeed {
    /// Replay mod backend required: `"flashback"` or `"replaymod"`.
    pub backend: String,
    /// Minecraft version reported by the recording, if known.
    pub minecraft: Option<String>,
    /// Minecraft network protocol version reported or inferred, if known.
    pub protocol: Option<u32>,
}

/// Deduplication key for a [`PreviewNeed`]. Recordings sharing a backend and protocol
/// (e.g. Flashback 1.21 and 1.21.1, both protocol 767) collapse to the same key.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct PreviewNeedKey {
    pub backend: String,
    pub protocol: Option<u32>,
    pub minecraft: Option<String>,
}

impl PreviewNeed {
    pub fn new(backend: impl Into<String>, minecraft: Option<String>, protocol: Option<u32>) -> Self {
        let protocol = protocol
            .filter(|p| *p > 0)
            .or_else(|| minecraft.as_deref().and_then(protocol_for_version));
        Self {
            backend: backend.into(),
            minecraft,
            protocol,
        }
    }

    pub fn from_recording(recording: &RecordingVersion) -> Self {
        Self {
            backend: recording.backend.to_owned(),
            minecraft: recording.minecraft.clone(),
            protocol: recording.protocol,
        }
    }

    /// Checks whether `client` can satisfy this need using the same routing rules as [`route`].
    pub fn matches_client(&self, client: &PreviewClient) -> bool {
        let rec = self.as_recording_version();
        route(std::slice::from_ref(client), &rec).is_ok()
    }

    pub(crate) fn as_recording_version(&self) -> RecordingVersion {
        let backend: &'static str = match self.backend.as_str() {
            "replaymod" => "replaymod",
            _ => "flashback",
        };
        RecordingVersion {
            backend,
            minecraft: self.minecraft.clone(),
            protocol: self.protocol,
        }
    }

    pub(crate) fn key(&self) -> PreviewNeedKey {
        PreviewNeedKey {
            backend: self.backend.clone(),
            protocol: self.protocol,
            minecraft: if self.protocol.is_some() {
                None
            } else {
                self.minecraft.clone()
            },
        }
    }
}

impl From<&RecordingVersion> for PreviewNeed {
    fn from(recording: &RecordingVersion) -> Self {
        Self::from_recording(recording)
    }
}

pub fn backend_name(backend: &str) -> &str {
    match backend {
        "replaymod" => "Replay Mod",
        "flashback" => "Flashback",
        other => other,
    }
}

/// The built-in table: the 1.20.1 Replay Mod client and the 1.21.1 and 26.1.2 Flashback clients.
pub fn default_clients() -> Vec<PreviewClient> {
    vec![
        PreviewClient {
            backend: "replaymod".into(),
            minecraft: "1.20.1".into(),
            protocol: None,
            instance: "mc-replay-preview".into(),
            address: "127.0.0.1:7879".into(),
        },
        PreviewClient {
            backend: "flashback".into(),
            minecraft: "1.21.1".into(),
            protocol: None,
            instance: "mc-replay-preview-1.21.1".into(),
            address: "127.0.0.1:7880".into(),
        },
        PreviewClient {
            backend: "flashback".into(),
            minecraft: "26.1.2".into(),
            protocol: None,
            instance: "mc-replay-preview-26.1.2".into(),
            address: "127.0.0.1:7881".into(),
        },
    ]
}

#[derive(Deserialize)]
struct ClientsFile {
    clients: Vec<PreviewClient>,
}

/// Reads the client table: the file named by `MC_REPLAY_PREVIEW_CLIENTS`, else
/// `preview-clients.json` in the working directory or next to the executable, else
/// [`default_clients`]. Read on every call so edits apply without a restart.
pub fn load_clients() -> Result<(Vec<PreviewClient>, Option<PathBuf>), String> {
    let explicit = std::env::var_os("MC_REPLAY_PREVIEW_CLIENTS").map(PathBuf::from);
    let candidates: Vec<PathBuf> = match &explicit {
        Some(path) => vec![path.clone()],
        None => {
            let mut c = vec![PathBuf::from("preview-clients.json")];
            if let Ok(exe) = std::env::current_exe()
                && let Some(dir) = exe.parent()
            {
                c.push(dir.join("preview-clients.json"));
            }
            c
        }
    };
    for path in candidates {
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                let file: ClientsFile = serde_json::from_str(&text)
                    .map_err(|e| format!("{} 格式錯誤：{e}", path.display()))?;
                return Ok((file.clients, Some(path)));
            }
            Err(e) if explicit.is_some() => return Err(format!("無法讀取 {}：{e}", path.display())),
            Err(_) => {}
        }
    }
    Ok((default_clients(), None))
}

/// Minimum protocol supported by Replay Mod's ViaVersion upgrade chain (MC 1.8).
pub const MIN_REPLAYMOD_PROTOCOL: u32 = 47;

/// Picks the client for a recording, or explains which one is missing.
pub fn route<'a>(clients: &'a [PreviewClient], recording: &RecordingVersion) -> Result<&'a PreviewClient, String> {
    if recording.backend != "flashback" {
        let too_old = match recording.protocol {
            Some(p) => p < MIN_REPLAYMOD_PROTOCOL,
            None => recording
                .minecraft
                .as_deref()
                .is_some_and(|v| compare_versions(v, "1.8") == Ordering::Less),
        };
        if too_old {
            return Err(format!(
                "這份錄影是 {}，早於 Replay Mod 內建升級鏈支援的下限（Minecraft 1.8，協定 {}），無法預覽",
                recording.label(),
                MIN_REPLAYMOD_PROTOCOL
            ));
        }
    }
    let same_backend = clients.iter().filter(|c| c.backend == recording.backend);
    let chosen = match recording.backend {
        "flashback" => same_backend.into_iter().find(|c| same_version(c, recording)),
        _ => same_backend
            .filter(|c| version_cmp(c, recording).is_some_and(|o| o != Ordering::Less))
            .min_by(|a, b| client_cmp(a, b)),
    };
    chosen.ok_or_else(|| missing_message(clients, recording))
}

fn same_version(client: &PreviewClient, recording: &RecordingVersion) -> bool {
    match (client.protocol(), recording.protocol) {
        (Some(a), Some(b)) => a == b,
        _ => recording.minecraft.as_deref().is_some_and(|v| v == client.minecraft),
    }
}

/// Client version compared with the recording's: protocol numbers when both are known,
/// otherwise the version strings.
fn version_cmp(client: &PreviewClient, recording: &RecordingVersion) -> Option<Ordering> {
    match (client.protocol(), recording.protocol) {
        (Some(a), Some(b)) => Some(a.cmp(&b)),
        _ => recording
            .minecraft
            .as_deref()
            .map(|v| compare_versions(&client.minecraft, v)),
    }
}

fn client_cmp(a: &PreviewClient, b: &PreviewClient) -> Ordering {
    match (a.protocol(), b.protocol()) {
        (Some(x), Some(y)) if x != y => x.cmp(&y),
        _ => compare_versions(&a.minecraft, &b.minecraft),
    }
}

fn missing_message(clients: &[PreviewClient], recording: &RecordingVersion) -> String {
    let need = match (recording.backend, recording.minecraft.as_deref()) {
        ("flashback", Some(v)) => format!("Minecraft {v} 相同協定版本的 Flashback 預覽客戶端"),
        (_, Some(v)) => format!("Minecraft {v} 或更新版本的 Replay Mod 預覽客戶端"),
        (backend, None) => format!("{} 預覽客戶端", backend_name(backend)),
    };
    let have: Vec<String> = clients
        .iter()
        .map(|c| format!("{} {}（{}）", backend_name(&c.backend), c.minecraft, c.instance))
        .collect();
    let have = if have.is_empty() { "無".to_owned() } else { have.join("、") };
    format!(
        "這份錄影是 {}，需要 {}。目前設定的預覽客戶端：{have}。請建立對應實例並加入 preview-clients.json",
        recording.label(),
        need
    )
}

/// Orders `1.20.1` < `1.21` < `1.21.1` < `26.1`; non-numeric parts compare as 0.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let parts = |s: &str| -> Vec<u32> {
        s.trim().split('.').map(|p| p.trim().parse().unwrap_or(0)).collect()
    };
    let (a, b) = (parts(a), parts(b));
    for i in 0..a.len().max(b.len()) {
        let o = a.get(i).copied().unwrap_or(0).cmp(&b.get(i).copied().unwrap_or(0));
        if o != Ordering::Equal {
            return o;
        }
    }
    Ordering::Equal
}

/// Network protocol of Java Edition releases that Replay Mod or Flashback support.
pub fn protocol_for_version(version: &str) -> Option<u32> {
    let p = match version.trim() {
        "1.14.4" => 498,
        "1.15.2" => 578,
        "1.16.1" => 736,
        "1.16.2" => 751,
        "1.16.3" => 753,
        "1.16.4" | "1.16.5" => 754,
        "1.17" => 755,
        "1.17.1" => 756,
        "1.18" | "1.18.1" => 757,
        "1.18.2" => 758,
        "1.19" => 759,
        "1.19.1" | "1.19.2" => 760,
        "1.19.3" => 761,
        "1.19.4" => 762,
        "1.20" | "1.20.1" => 763,
        "1.20.2" => 764,
        "1.20.3" | "1.20.4" => 765,
        "1.20.5" | "1.20.6" => 766,
        "1.21" | "1.21.1" => 767,
        "1.21.2" | "1.21.3" => 768,
        "1.21.4" => 769,
        "1.21.5" => 770,
        "1.21.6" => 771,
        "1.21.7" | "1.21.8" => 772,
        "1.21.9" | "1.21.10" => 773,
        "1.21.11" => 774,
        // 26.1 from minecraft-data, 26.1.2 from a Flashback recording; hotfixes keep the protocol.
        "26.1" | "26.1.1" | "26.1.2" => 775,
        "26.2" => 776,
        "26.3" => 777,
        "26.4" => 778,
        _ => return None,
    };
    Some(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(backend: &'static str, v: &str) -> RecordingVersion {
        let ext = if backend == "replaymod" { "a.mcpr" } else { "a.zip" };
        RecordingVersion::for_path(Path::new(ext), Some(v.into()), None)
    }

    fn client(backend: &str, v: &str, port: u16) -> PreviewClient {
        PreviewClient {
            backend: backend.into(),
            minecraft: v.into(),
            protocol: None,
            instance: format!("{backend}-{v}"),
            address: format!("127.0.0.1:{port}"),
        }
    }

    #[test]
    fn defaults_cover_the_readme_clients() {
        let clients = default_clients();
        assert_eq!(route(&clients, &rec("replaymod", "1.20.1")).unwrap().address, "127.0.0.1:7879");
        assert_eq!(route(&clients, &rec("replaymod", "1.16.5")).unwrap().address, "127.0.0.1:7879");
        assert_eq!(route(&clients, &rec("replaymod", "1.17.1")).unwrap().address, "127.0.0.1:7879");
        assert_eq!(route(&clients, &rec("replaymod", "1.8")).unwrap().address, "127.0.0.1:7879");
        let old_1710 = RecordingVersion::for_path(Path::new("old.mcpr"), Some("1.7.10".into()), Some(5));
        assert!(route(&clients, &old_1710).is_err());
        let old_ver_only = RecordingVersion::for_path(Path::new("old.mcpr"), Some("1.7.10".into()), None);
        assert!(route(&clients, &old_ver_only).is_err());
        // Flashback 1.21 shares protocol 767 with the 1.21.1 client.
        assert_eq!(route(&clients, &rec("flashback", "1.21")).unwrap().address, "127.0.0.1:7880");
        assert_eq!(route(&clients, &rec("flashback", "26.1.2")).unwrap().address, "127.0.0.1:7881");
    }

    #[test]
    fn flashback_needs_the_same_protocol() {
        let clients = vec![client("flashback", "1.21.1", 1), client("flashback", "1.21.11", 2)];
        assert_eq!(route(&clients, &rec("flashback", "1.21.11")).unwrap().address, "127.0.0.1:2");
        let err = route(&clients, &rec("flashback", "1.21.4")).unwrap_err();
        assert!(err.contains("Minecraft 1.21.4"), "{err}");
    }

    #[test]
    fn replay_mod_picks_the_closest_client_not_older() {
        let clients = vec![
            client("replaymod", "1.21.11", 3),
            client("replaymod", "1.20.1", 1),
            client("replaymod", "1.21.4", 2),
        ];
        assert_eq!(route(&clients, &rec("replaymod", "1.19.2")).unwrap().address, "127.0.0.1:1");
        assert_eq!(route(&clients, &rec("replaymod", "1.20.4")).unwrap().address, "127.0.0.1:2");
        assert_eq!(route(&clients, &rec("replaymod", "1.21.5")).unwrap().address, "127.0.0.1:3");
        // Never downgrades.
        assert!(route(&clients, &rec("replaymod", "26.1")).is_err());
    }

    #[test]
    fn unknown_versions_fall_back_to_version_strings() {
        let clients = vec![client("replaymod", "27.1", 1), client("flashback", "26.1.2", 2)];
        assert_eq!(route(&clients, &rec("replaymod", "26.4")).unwrap().address, "127.0.0.1:1");
        assert_eq!(route(&clients, &rec("flashback", "26.1.2")).unwrap().address, "127.0.0.1:2");
        // An explicit protocol in the table lets patch releases share a client.
        let mut fb = client("flashback", "26.1.2", 3);
        fb.protocol = Some(900);
        let r = RecordingVersion::for_path(Path::new("a.zip"), Some("26.1".into()), Some(900));
        assert_eq!(route(&[fb], &r).unwrap().address, "127.0.0.1:3");
    }

    #[test]
    fn routes_all_11_flashback_protocols_and_3_replay_mod_clients() {
        let clients = vec![
            // 11 Flashback protocols (767, 769..=778)
            client("flashback", "1.21.1", 767),
            client("flashback", "1.21.4", 769),
            client("flashback", "1.21.5", 770),
            client("flashback", "1.21.6", 771),
            client("flashback", "1.21.8", 772),
            client("flashback", "1.21.10", 773),
            client("flashback", "1.21.11", 774),
            client("flashback", "26.1.2", 775),
            client("flashback", "26.2", 776),
            client("flashback", "26.3", 777),
            client("flashback", "26.4", 778),
            // 3 Replay Mod clients (Plan B: 1.20.1, 1.21.11, 26.3)
            client("replaymod", "1.20.1", 1201),
            client("replaymod", "1.21.11", 12111),
            client("replaymod", "26.3", 2603),
        ];

        // Flashback: exact protocol match (patch versions sharing a protocol route together)
        for (mc, expected_port) in [
            ("1.21", 767), ("1.21.1", 767),
            ("1.21.4", 769),
            ("1.21.5", 770),
            ("1.21.6", 771),
            ("1.21.7", 772), ("1.21.8", 772),
            ("1.21.9", 773), ("1.21.10", 773),
            ("1.21.11", 774),
            ("26.1", 775), ("26.1.1", 775), ("26.1.2", 775),
            ("26.2", 776),
            ("26.3", 777),
            ("26.4", 778),
        ] {
            let matched = route(&clients, &rec("flashback", mc)).unwrap();
            assert_eq!(matched.address, format!("127.0.0.1:{expected_port}"), "flashback {mc}");
        }
        // 1.21.2 / 1.21.3 have no Flashback release
        assert!(route(&clients, &rec("flashback", "1.21.2")).is_err());
        assert!(route(&clients, &rec("flashback", "1.21.3")).is_err());

        // Replay Mod: closest client with version >= recording version
        assert_eq!(route(&clients, &rec("replaymod", "1.20.1")).unwrap().address, "127.0.0.1:1201");
        for mc in [
            "1.20.2", "1.20.3", "1.20.4", "1.20.5", "1.20.6",
            "1.21", "1.21.1", "1.21.2", "1.21.3", "1.21.4", "1.21.5",
            "1.21.6", "1.21.7", "1.21.8", "1.21.9", "1.21.10", "1.21.11",
        ] {
            assert_eq!(
                route(&clients, &rec("replaymod", mc)).unwrap().address,
                "127.0.0.1:12111",
                "replaymod {mc}"
            );
        }
        for mc in ["26.1", "26.1.1", "26.1.2", "26.2", "26.3"] {
            assert_eq!(
                route(&clients, &rec("replaymod", mc)).unwrap().address,
                "127.0.0.1:2603",
                "replaymod {mc}"
            );
        }
        // Never downgrades Replay Mod 26.4 to 26.3
        assert!(route(&clients, &rec("replaymod", "26.4")).is_err());
    }

    #[test]
    fn version_ordering() {
        assert_eq!(compare_versions("1.21", "1.21.1"), Ordering::Less);
        assert_eq!(compare_versions("1.21.10", "1.21.9"), Ordering::Greater);
        assert_eq!(compare_versions("26.1", "1.21.11"), Ordering::Greater);
        assert_eq!(compare_versions("1.21.0", "1.21"), Ordering::Equal);
    }

    #[test]
    fn clients_file_parses() {
        let text = r#"{ "clients": [ { "backend": "flashback", "minecraft": "1.21.11",
            "instance": "mc-replay-preview-1.21.11", "address": "127.0.0.1:7881" } ] }"#;
        let file: ClientsFile = serde_json::from_str(text).unwrap();
        assert_eq!(file.clients[0].protocol(), Some(774));
    }

    #[test]
    fn preview_need_key_and_matching() {
        let fb_121 = PreviewNeed::from_recording(&rec("flashback", "1.21"));
        let fb_1211 = PreviewNeed::from_recording(&rec("flashback", "1.21.1"));
        assert_eq!(fb_121.key(), fb_1211.key());
        assert!(fb_121.matches_client(&client("flashback", "1.21.1", 7880)));
        assert!(!fb_121.matches_client(&client("flashback", "1.21.4", 7880)));

        let rm_1201 = PreviewNeed::from_recording(&rec("replaymod", "1.20.1"));
        assert!(rm_1201.matches_client(&client("replaymod", "1.21.4", 7879)));
        assert!(!rm_1201.matches_client(&client("replaymod", "1.19.4", 7879)));
        assert!(!rm_1201.matches_client(&client("flashback", "1.20.1", 7880)));
    }
}

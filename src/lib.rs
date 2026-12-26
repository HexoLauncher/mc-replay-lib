//! Read-only access to Replay Mod and Flashback recordings.
//!
//! This crate intentionally keeps Minecraft protocol decoding separate from archive
//! parsing. Packet IDs and payloads are version dependent; callers must use the
//! recording's protocol version when interpreting them.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use thiserror::Error;
use zip::ZipArchive;

pub mod archive_edit;
pub mod block_icons;
pub mod camera;
pub mod editor_api;
pub mod editor_server;
pub mod entities;
pub mod free_camera;
pub mod gamestate;
pub mod preview_clients;
pub mod protocol;
pub mod terrain;
pub mod voxel;
pub mod timeline_io;
pub mod world;

const MAX_JSON_BYTES: u64 = 8 * 1024 * 1024;
const MAX_PACKET_BYTES: usize = 32 * 1024 * 1024;
const MAX_THUMB_BYTES: u64 = 32 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum ReplayError {
    #[error("I/O error: {0}")]
    Io(#[from] io::Error),
    #[error("ZIP error: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("unsupported replay archive: expected metaData.json or metadata.json")]
    UnknownFormat,
    #[error("missing archive entry: {0}")]
    MissingEntry(String),
    #[error("invalid recording: {0}")]
    Invalid(&'static str),
    #[error("archive entry exceeds size limit")]
    TooLarge,
}

pub type Result<T> = std::result::Result<T, ReplayError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReplayFormat {
    ReplayMod,
    Flashback,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayModMetadata {
    pub duration: u64, // milliseconds
    #[serde(default)]
    pub date: Option<i64>,
    #[serde(default)]
    pub mcversion: Option<String>,
    #[serde(default)]
    pub file_format: Option<String>,
    #[serde(default)]
    pub file_format_version: Option<u32>,
    #[serde(default)]
    pub protocol: Option<u32>,
    #[serde(default)]
    pub server_name: Option<String>,
    #[serde(default)]
    pub custom_server_name: Option<String>,
    #[serde(default)]
    pub singleplayer: Option<bool>,
    #[serde(default)]
    pub players: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlashbackChunk {
    pub duration: u64, // ticks
    #[serde(default, rename = "forcePlaySnapshot")]
    pub force_play_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlashbackMetadata {
    pub uuid: String,
    pub name: String,
    #[serde(default)]
    pub version_string: Option<String>,
    #[serde(default)]
    pub world_name: Option<String>,
    #[serde(default)]
    pub data_version: Option<u32>,
    #[serde(default)]
    pub protocol_version: Option<u32>,
    #[serde(default)]
    pub total_ticks: Option<u64>,
    /// Ordered recording segments. Order is significant for playback.
    pub chunks: indexmap::IndexMap<String, FlashbackChunk>,
    #[serde(default)]
    pub markers: std::collections::BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Metadata {
    ReplayMod(ReplayModMetadata),
    Flashback(FlashbackMetadata),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Marker {
    /// Replay time in milliseconds. Flashback ticks use the nominal 20 ticks/s clock.
    pub time_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<[f64; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub yaw: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pitch: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roll: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<i32>,
}

#[derive(Debug, Clone)]
pub struct Packet {
    pub time_ms: u32,
    pub id: u32,
    /// Complete Minecraft packet, including the VarInt packet ID.
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlashbackSegment<'a> {
    pub entry_name: &'a str,
    pub start_tick: u64,
    pub duration_ticks: u64,
    pub force_play_snapshot: bool,
}

#[derive(Debug, Clone)]
pub struct FlashbackAction {
    pub name: String,
    pub snapshot: bool,
    /// Replay tick at which this action is applied. `next_tick` closes this tick.
    pub tick: u64,
    /// Action-specific data. Minecraft packet actions still need versioned decoding.
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct ReplayArchive {
    path: PathBuf,
    metadata: Metadata,
    markers: Vec<Marker>,
}

impl ReplayArchive {
    /// Opens a ZIP recording or an unpacked Flashback recording directory.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let replay_mod = read_optional_entry(&path, "metaData.json", MAX_JSON_BYTES)?;
        let flashback = read_optional_entry(&path, "metadata.json", MAX_JSON_BYTES)?;
        let (metadata, markers) = if let Some(json) = replay_mod {
            let decoded = decode_json_text(&json);
            let meta: ReplayModMetadata = serde_json::from_str(&decoded)?;
            if meta.file_format.as_deref().is_some_and(|v| v != "MCPR") {
                return Err(ReplayError::Invalid("fileFormat is not MCPR"));
            }
            let markers = match read_optional_entry(&path, "markers.json", MAX_JSON_BYTES)? {
                Some(data) => parse_replay_mod_markers(&data)?,
                None => Vec::new(),
            };
            (Metadata::ReplayMod(meta), markers)
        } else if let Some(json) = flashback {
            let meta: FlashbackMetadata = serde_json::from_slice(&json)?;
            let markers = parse_flashback_markers(&meta.markers);
            (Metadata::Flashback(meta), markers)
        } else {
            return Err(ReplayError::UnknownFormat);
        };
        Ok(Self {
            path,
            metadata,
            markers,
        })
    }

    pub fn format(&self) -> ReplayFormat {
        match self.metadata {
            Metadata::ReplayMod(_) => ReplayFormat::ReplayMod,
            Metadata::Flashback(_) => ReplayFormat::Flashback,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn metadata(&self) -> &Metadata {
        &self.metadata
    }
    pub fn markers(&self) -> &[Marker] {
        &self.markers
    }

    /// Reads ReplayMod's `timelines.json` when present in the archive.
    pub fn replay_mod_timelines(&self) -> Result<Option<timeline_io::ReplayModTimelines>> {
        if self.format() != ReplayFormat::ReplayMod {
            return Ok(None);
        }
        match read_optional_entry(&self.path, "timelines.json", MAX_JSON_BYTES)? {
            Some(bytes) => Ok(Some(timeline_io::ReplayModTimelines::from_slice(&bytes)?)),
            None => Ok(None),
        }
    }

    /// Extracts an embedded camera track from `timelines.json` (ReplayMod) or
    /// `camera_track.json` / `editor_state.json` (Flashback), if present.
    pub fn camera_track(
        &self,
        default_fov_deg: f64,
    ) -> Result<Option<free_camera::FreeCameraTrack>> {
        match self.format() {
            ReplayFormat::ReplayMod => {
                let Some(timelines) = self.replay_mod_timelines()? else {
                    return Ok(None);
                };
                if timelines.timelines.is_empty() {
                    return Ok(None);
                }
                match timelines.to_free_camera_track("", default_fov_deg) {
                    Ok(track) => Ok(Some(track)),
                    Err(_) => Ok(None),
                }
            }
            ReplayFormat::Flashback => {
                if let Some(bytes) =
                    read_optional_entry(&self.path, "camera_track.json", MAX_JSON_BYTES)?
                {
                    let track: free_camera::FreeCameraTrack = serde_json::from_slice(&bytes)?;
                    track.validate().map_err(ReplayError::Invalid)?;
                    return Ok(Some(track));
                }
                if let Metadata::Flashback(meta) = &self.metadata {
                    let uuid: String = meta
                        .uuid
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                        .collect();
                    if !uuid.is_empty()
                        && let Some(bytes) = read_optional_entry(
                            &self.path,
                            &format!("editor_states/{uuid}.json"),
                            MAX_JSON_BYTES,
                        )?
                    {
                        let val: Value = serde_json::from_slice(&bytes)?;
                        if let Ok(track) =
                            timeline_io::flashback_editor_state_to_track(&val, default_fov_deg)
                        {
                            return Ok(Some(track));
                        }
                    }
                }
                if let Some(bytes) =
                    read_optional_entry(&self.path, "editor_state.json", MAX_JSON_BYTES)?
                {
                    let val: Value = serde_json::from_slice(&bytes)?;
                    if let Ok(track) =
                        timeline_io::flashback_editor_state_to_track(&val, default_fov_deg)
                    {
                        return Ok(Some(track));
                    }
                }
                Ok(None)
            }
        }
    }

    /// Reads the saved block mask schedule (`mcreplay/mask.json`), if present.
    /// Invalid or unrecognized JSON is logged and ignored instead of failing open.
    pub fn mask_schedule(&self) -> Option<archive_edit::MaskSchedule> {
        let bytes = match read_optional_entry(
            &self.path,
            archive_edit::MASK_ARCHIVE_ENTRY,
            MAX_JSON_BYTES,
        ) {
            Ok(Some(bytes)) => bytes,
            Ok(None) => return None,
            Err(err) => {
                eprintln!(
                    "warning: failed to read {} from {}: {err}",
                    archive_edit::MASK_ARCHIVE_ENTRY,
                    self.path.display()
                );
                return None;
            }
        };
        let text = decode_json_text(&bytes);
        match serde_json::from_str::<archive_edit::MaskSchedule>(&text) {
            Ok(schedule) => Some(schedule.normalized()),
            Err(err) => {
                eprintln!(
                    "warning: ignoring invalid {} in {}: {err}",
                    archive_edit::MASK_ARCHIVE_ENTRY,
                    self.path.display()
                );
                None
            }
        }
    }

    /// Ordered Flashback recording segments with their cumulative start ticks.
    pub fn flashback_segments(&self) -> Option<Vec<FlashbackSegment<'_>>> {
        let Metadata::Flashback(metadata) = &self.metadata else {
            return None;
        };
        let mut start_tick = 0u64;
        Some(
            metadata
                .chunks
                .iter()
                .map(|(name, chunk)| {
                    let segment = FlashbackSegment {
                        entry_name: name,
                        start_tick,
                        duration_ticks: chunk.duration,
                        force_play_snapshot: chunk.force_play_snapshot,
                    };
                    start_tick = start_tick.saturating_add(chunk.duration);
                    segment
                })
                .collect(),
        )
    }

    /// Nominal duration in milliseconds. Flashback stores ticks at 20 ticks/s.
    pub fn duration_ms(&self) -> u64 {
        match &self.metadata {
            Metadata::ReplayMod(m) => m.duration,
            Metadata::Flashback(m) => m
                .total_ticks
                .unwrap_or_else(|| {
                    m.chunks
                        .values()
                        .fold(0u64, |sum, c| sum.saturating_add(c.duration))
                })
                .saturating_mul(50),
        }
    }

    /// Reads the Replay Mod cover or Flashback screenshot, when present.
    pub fn thumbnail(&self) -> Result<Option<Vec<u8>>> {
        let names: &[&str] = match self.format() {
            ReplayFormat::ReplayMod => &["thumb.jpg", "thumb"],
            ReplayFormat::Flashback => &["icon.png", "screenshot.png"],
        };
        for name in names {
            if let Some(mut bytes) = read_optional_entry(&self.path, name, MAX_THUMB_BYTES)? {
                // Old Replay Mod thumbnails can have a seven-byte prefix.
                if *name == "thumb" && bytes.starts_with(&[0, 1, 1, 2, 3, 5, 8]) {
                    bytes.drain(..7);
                }
                return Ok(Some(bytes));
            }
        }
        Ok(None)
    }

    /// Streams Replay Mod Play-phase packets, skipping any initial LOGIN-phase prefix.
    ///
    /// If a packet matching [`protocol::looks_like_login_success`] occurs within the first
    /// 16 packets, every packet up to and including that `LoginSuccess` is treated as
    /// login phase and skipped (regardless of timestamp). Otherwise nothing is skipped.
    pub fn for_each_replay_mod_play_packet(
        &self,
        mut callback: impl FnMut(Packet) -> Result<()>,
    ) -> Result<()> {
        const LOGIN_LOOKAHEAD_PACKETS: usize = 16;
        let mut prefix: Vec<Packet> = Vec::with_capacity(LOGIN_LOOKAHEAD_PACKETS);
        let mut decided = false;
        self.for_each_replay_mod_packet(|packet| {
            if decided {
                return callback(packet);
            }
            if protocol::looks_like_login_success(&packet.bytes) {
                prefix.clear();
                decided = true;
                return Ok(());
            }
            prefix.push(packet);
            if prefix.len() >= LOGIN_LOOKAHEAD_PACKETS {
                decided = true;
                for buffered in prefix.drain(..) {
                    callback(buffered)?;
                }
            }
            Ok(())
        })?;
        if !decided {
            for buffered in prefix {
                callback(buffered)?;
            }
        }
        Ok(())
    }

    /// Streams raw Replay Mod packets without loading the full recording into memory.
    /// The callback receives one packet at a time and may stop by returning an error.
    pub fn for_each_replay_mod_packet(
        &self,
        mut callback: impl FnMut(Packet) -> Result<()>,
    ) -> Result<()> {
        if self.format() != ReplayFormat::ReplayMod {
            return Err(ReplayError::Invalid(
                "packet stream is only available for Replay Mod",
            ));
        }
        with_entry(&self.path, "recording.tmcpr", |reader| {
            loop {
                let mut header = [0u8; 8];
                let first = reader.read(&mut header[..1])?;
                if first == 0 {
                    return Ok(());
                }
                reader.read_exact(&mut header[1..])?;
                let time_ms = i32::from_be_bytes(header[..4].try_into().unwrap());
                let length = i32::from_be_bytes(header[4..].try_into().unwrap());
                if time_ms < 0 || length < 0 {
                    return Err(ReplayError::Invalid("negative packet time or length"));
                }
                if length == 0 {
                    continue;
                }
                let length = length as usize;
                if length > MAX_PACKET_BYTES {
                    return Err(ReplayError::TooLarge);
                }
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes)?;
                let id = decode_varint(&bytes)?;
                callback(Packet {
                    time_ms: time_ms as u32,
                    id,
                    bytes,
                })?;
            }
        })
    }

    /// Streams the framed actions of one Flashback recording segment.
    /// Snapshot actions are yielded first, followed by the segment's timed actions.
    pub fn for_each_flashback_action(
        &self,
        segment_name: &str,
        mut callback: impl FnMut(FlashbackAction) -> Result<()>,
    ) -> Result<()> {
        let Metadata::Flashback(meta) = &self.metadata else {
            return Err(ReplayError::Invalid(
                "actions are only available for Flashback",
            ));
        };
        if !meta.chunks.contains_key(segment_name)
            || Path::new(segment_name).components().count() != 1
            || segment_name.contains(['/', '\\'])
        {
            return Err(ReplayError::Invalid("unknown or invalid Flashback segment"));
        }
        let start_tick = self
            .flashback_segments()
            .unwrap()
            .iter()
            .find(|segment| segment.entry_name == segment_name)
            .map(|segment| segment.start_tick)
            .unwrap();
        with_entry(&self.path, segment_name, |reader| {
            let mut magic = [0u8; 4];
            reader.read_exact(&mut magic)?;
            if u32::from_be_bytes(magic) != 0xD780_E884 {
                return Err(ReplayError::Invalid("Flashback segment magic mismatch"));
            }
            let count = read_varint(reader)?.ok_or(ReplayError::Invalid("missing action table"))?;
            if count > 1024 {
                return Err(ReplayError::TooLarge);
            }
            let mut names = Vec::with_capacity(count as usize);
            for _ in 0..count {
                let len = read_varint(reader)?
                    .ok_or(ReplayError::Invalid("truncated action name"))?
                    as usize;
                if len > 1024 {
                    return Err(ReplayError::TooLarge);
                }
                let mut bytes = vec![0; len];
                reader.read_exact(&mut bytes)?;
                names.push(
                    String::from_utf8(bytes)
                        .map_err(|_| ReplayError::Invalid("invalid action name"))?,
                );
            }
            let mut size = [0u8; 4];
            reader.read_exact(&mut size)?;
            let snapshot_size = u32::from_be_bytes(size) as u64;
            let mut snapshot_reader = reader.take(snapshot_size);
            let mut tick = start_tick;
            read_flashback_actions(&mut snapshot_reader, &names, true, &mut tick, &mut callback)?;
            if snapshot_reader.limit() != 0 {
                return Err(ReplayError::Invalid("Flashback snapshot size mismatch"));
            }
            read_flashback_actions(reader, &names, false, &mut tick, &mut callback)
        })
    }
}

fn read_flashback_actions(
    reader: &mut dyn Read,
    names: &[String],
    snapshot: bool,
    tick: &mut u64,
    callback: &mut impl FnMut(FlashbackAction) -> Result<()>,
) -> Result<()> {
    while let Some(id) = read_varint(reader)? {
        let name = names
            .get(id as usize)
            .ok_or(ReplayError::Invalid("unknown Flashback action ID"))?;
        let mut size = [0u8; 4];
        reader.read_exact(&mut size)?;
        let size = i32::from_be_bytes(size);
        if size < 0 {
            return Err(ReplayError::Invalid("negative Flashback action size"));
        }
        if size as usize > MAX_PACKET_BYTES {
            return Err(ReplayError::TooLarge);
        }
        let mut bytes = vec![0; size as usize];
        reader.read_exact(&mut bytes)?;
        callback(FlashbackAction {
            name: name.clone(),
            snapshot,
            tick: *tick,
            bytes,
        })?;
        if !snapshot && name == "flashback:action/next_tick" {
            *tick = tick.saturating_add(1);
        }
    }
    Ok(())
}

fn read_varint(reader: &mut dyn Read) -> Result<Option<u32>> {
    let mut value = 0u32;
    for index in 0..5 {
        let mut byte = [0u8; 1];
        if reader.read(&mut byte)? == 0 {
            if index == 0 {
                return Ok(None);
            }
            return Err(ReplayError::Invalid("truncated VarInt"));
        }
        let byte = byte[0];
        if index == 4 && byte & 0xf0 != 0 {
            return Err(ReplayError::Invalid("VarInt overflow"));
        }
        value |= ((byte & 0x7f) as u32) << (index * 7);
        if byte & 0x80 == 0 {
            return Ok(Some(value));
        }
    }
    Err(ReplayError::Invalid("VarInt too long"))
}

fn decode_varint(bytes: &[u8]) -> Result<u32> {
    let mut value = 0u32;
    for (index, byte) in bytes.iter().take(5).enumerate() {
        if index == 4 && byte & 0xf0 != 0 {
            return Err(ReplayError::Invalid("packet ID VarInt overflow"));
        }
        value |= ((byte & 0x7f) as u32) << (index * 7);
        if byte & 0x80 == 0 {
            return Ok(value);
        }
    }
    Err(ReplayError::Invalid("invalid packet ID VarInt"))
}

/// Decodes a Replay Mod JSON text entry into UTF-8.
///
/// 1. Strips a UTF-8 BOM; if valid UTF-8, returns it as-is.
/// 2. On Windows, falls back to the system ANSI codepage (`CP_ACP`) via `MultiByteToWideChar`
///    (older Replay Mod versions on Java 16/Windows wrote `metaData.json` in the JVM default charset).
/// 3. Falls back to `String::from_utf8_lossy` on non-Windows or if ACP decoding fails.
pub(crate) fn decode_json_text(bytes: &[u8]) -> String {
    let stripped = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    if let Ok(text) = std::str::from_utf8(stripped) {
        return text.to_owned();
    }
    #[cfg(windows)]
    if let Some(decoded) = decode_windows_acp(stripped) {
        return decoded;
    }
    String::from_utf8_lossy(stripped).into_owned()
}

#[cfg(windows)]
fn decode_windows_acp(bytes: &[u8]) -> Option<String> {
    const CP_ACP: u32 = 0;
    const MB_ERR_INVALID_CHARS: u32 = 0x0000_0008;
    unsafe extern "system" {
        fn MultiByteToWideChar(
            code_page: u32,
            dw_flags: u32,
            lp_multi_byte_str: *const u8,
            cb_multi_byte: i32,
            lp_wide_char_str: *mut u16,
            cch_wide_char: i32,
        ) -> i32;
    }
    if bytes.is_empty() {
        return Some(String::new());
    }
    let len = i32::try_from(bytes.len()).ok()?;
    // SAFETY: `bytes` is a valid non-empty slice of length `len`; null/0 queries required UTF-16 length.
    let wide_len = unsafe {
        MultiByteToWideChar(
            CP_ACP,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            len,
            std::ptr::null_mut(),
            0,
        )
    };
    if wide_len <= 0 {
        return None;
    }
    let mut wide = vec![0u16; wide_len as usize];
    // SAFETY: `wide` has length `wide_len` UTF-16 code units as queried above.
    let written = unsafe {
        MultiByteToWideChar(
            CP_ACP,
            MB_ERR_INVALID_CHARS,
            bytes.as_ptr(),
            len,
            wide.as_mut_ptr(),
            wide_len,
        )
    };
    if written <= 0 {
        return None;
    }
    String::from_utf16(&wide[..written as usize]).ok()
}

/// Escapes every non-ASCII character in serialized JSON as `\uXXXX` (using UTF-16 surrogate pairs
/// above the BMP), so readers using any JVM default charset decode it identically.
pub(crate) fn escape_json_to_ascii(json: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(json.len());
    for ch in json.chars() {
        if ch.is_ascii() {
            out.push(ch);
        } else {
            let mut units = [0u16; 2];
            for unit in ch.encode_utf16(&mut units) {
                let _ = write!(out, "\\u{unit:04x}");
            }
        }
    }
    out
}

pub(crate) fn parse_replay_mod_markers(bytes: &[u8]) -> Result<Vec<Marker>> {
    let decoded = decode_json_text(bytes);
    let values: Vec<Value> = serde_json::from_str(&decoded)?;
    let mut result = Vec::new();
    for item in values {
        let Some(time_ms) = item.get("realTimestamp").and_then(Value::as_u64) else {
            continue;
        };
        let value = &item["value"];
        let pos = &value["position"];
        result.push(Marker {
            time_ms,
            name: value.get("name").and_then(Value::as_str).map(str::to_owned),
            position: xyz(pos),
            yaw: pos.get("yaw").and_then(Value::as_f64),
            pitch: pos.get("pitch").and_then(Value::as_f64),
            roll: pos.get("roll").and_then(Value::as_f64),
            dimension: None,
            color: None,
        });
    }
    result.sort_by_key(|m| m.time_ms);
    Ok(result)
}

pub(crate) fn parse_flashback_markers(
    markers: &std::collections::BTreeMap<String, Value>,
) -> Vec<Marker> {
    let mut result = Vec::new();
    for (tick, value) in markers {
        let Ok(tick) = tick.parse::<u64>() else {
            continue;
        };
        let pos = &value["position"];
        let coordinates = xyz(&pos["position"]).or_else(|| xyz(pos));
        let dimension = pos
            .get("dimension")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let color = value
            .get("colour")
            .or_else(|| value.get("color"))
            .and_then(Value::as_i64)
            .map(|c| c as i32);
        result.push(Marker {
            time_ms: tick.saturating_mul(50),
            name: value
                .get("description")
                .and_then(Value::as_str)
                .map(str::to_owned),
            position: coordinates,
            yaw: None,
            pitch: None,
            roll: None,
            dimension,
            color,
        });
    }
    result.sort_by_key(|m| m.time_ms);
    result
}

fn xyz(value: &Value) -> Option<[f64; 3]> {
    Some([
        value.get("x")?.as_f64()?,
        value.get("y")?.as_f64()?,
        value.get("z")?.as_f64()?,
    ])
}

fn read_optional_entry(path: &Path, name: &str, limit: u64) -> Result<Option<Vec<u8>>> {
    if path.is_dir() {
        // Windows resolves metaData.json and metadata.json to the same file.
        // Recording format detection needs the exact archive member spelling.
        let mut entry = path.to_path_buf();
        for component in Path::new(name).components() {
            let std::path::Component::Normal(name) = component else {
                return Err(ReplayError::Invalid("invalid archive entry name"));
            };
            let found = fs::read_dir(&entry)?
                .filter_map(|entry| entry.ok())
                .find(|candidate| candidate.file_name() == name)
                .map(|candidate| candidate.path());
            let Some(found) = found else { return Ok(None) };
            entry = found;
        }
        if !entry.is_file() {
            return Ok(None);
        }
        if fs::metadata(&entry)?.len() > limit {
            return Err(ReplayError::TooLarge);
        }
        return Ok(Some(fs::read(entry)?));
    }
    let mut archive = ZipArchive::new(std::io::BufReader::new(File::open(path)?))?;
    let mut entry = match archive.by_name(name) {
        Ok(entry) => entry,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if entry.size() > limit {
        return Err(ReplayError::TooLarge);
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    entry.read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

fn with_entry<T>(path: &Path, name: &str, f: impl FnOnce(&mut dyn Read) -> Result<T>) -> Result<T> {
    if path.is_dir() {
        let mut file = std::io::BufReader::new(File::open(path.join(name))?);
        return f(&mut file);
    }
    let mut archive = ZipArchive::new(std::io::BufReader::new(File::open(path)?))?;
    let mut entry = archive
        .by_name(name)
        .map_err(|_| ReplayError::MissingEntry(name.to_owned()))?;
    f(&mut std::io::BufReader::with_capacity(
        256 * 1024,
        &mut entry,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn replay_mod_archive_reads_metadata_markers_and_packets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sample.mcpr");
        let mut zip = zip::ZipWriter::new(File::create(&path).unwrap());
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("metaData.json", options).unwrap();
        zip.write_all(br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":765,"duration":1250,"mcversion":"1.20.4"}"#).unwrap();
        zip.start_file("markers.json", options).unwrap();
        zip.write_all(br#"[{"realTimestamp":500,"value":{"name":"start","position":{"x":1,"y":2,"z":3,"yaw":90}}}]"#).unwrap();
        zip.start_file("recording.tmcpr", options).unwrap();
        zip.write_all(&[0, 0, 1, 244, 0, 0, 0, 3, 0xac, 0x02, 0xff])
            .unwrap();
        zip.finish().unwrap();

        let replay = ReplayArchive::open(&path).unwrap();
        assert_eq!(replay.format(), ReplayFormat::ReplayMod);
        assert_eq!(replay.duration_ms(), 1250);
        assert_eq!(replay.markers()[0].position, Some([1.0, 2.0, 3.0]));
        let mut packets = Vec::new();
        replay
            .for_each_replay_mod_packet(|packet| {
                packets.push(packet);
                Ok(())
            })
            .unwrap();
        assert_eq!(packets.len(), 1);
        assert_eq!(packets[0].time_ms, 500);
        assert_eq!(packets[0].id, 300);
    }

    #[test]
    fn flashback_directory_reads_chunks_and_markers() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("metadata.json"), br#"{"uuid":"abc","name":"test","total_ticks":50,"chunks":{"chunk_9":{"duration":40,"forcePlaySnapshot":true},"chunk_10":{"duration":10}},"markers":{"10":{"description":"jump","position":{"position":{"x":1.5,"y":2,"z":3}}}}}"#).unwrap();
        let replay = ReplayArchive::open(dir.path()).unwrap();
        assert_eq!(replay.format(), ReplayFormat::Flashback);
        assert_eq!(replay.duration_ms(), 2500);
        assert_eq!(replay.markers()[0].time_ms, 500);
        assert_eq!(replay.markers()[0].position, Some([1.5, 2.0, 3.0]));
        let segments = replay.flashback_segments().unwrap();
        assert_eq!(segments[0].entry_name, "chunk_9");
        assert_eq!(segments[1].start_tick, 40);
        assert!(replay.for_each_replay_mod_packet(|_| Ok(())).is_err());
    }

    #[test]
    fn rejects_truncated_packet() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("metaData.json"), br#"{"duration":100}"#).unwrap();
        fs::write(dir.path().join("recording.tmcpr"), [0, 0, 0, 1]).unwrap();
        let replay = ReplayArchive::open(dir.path()).unwrap();
        assert!(matches!(
            replay.for_each_replay_mod_packet(|_| Ok(())),
            Err(ReplayError::Io(_))
        ));
    }

    #[test]
    fn flashback_action_frames_keep_snapshot_boundary() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("metadata.json"),
            br#"{"uuid":"abc","name":"test","chunks":{"c0.flashback":{"duration":1}}}"#,
        )
        .unwrap();
        let bytes = [
            0xd7, 0x80, 0xe8, 0x84, // magic
            1, 1, b'a', // one action named "a"
            0, 0, 0, 6, // snapshot is six bytes
            0, 0, 0, 0, 1, 42, // snapshot action with one-byte payload
            0, 0, 0, 0, 0, // stream action with empty payload
        ];
        fs::write(dir.path().join("c0.flashback"), bytes).unwrap();
        let replay = ReplayArchive::open(dir.path()).unwrap();
        let mut actions = Vec::new();
        replay
            .for_each_flashback_action("c0.flashback", |action| {
                actions.push(action);
                Ok(())
            })
            .unwrap();
        assert_eq!(actions.len(), 2);
        assert_eq!(actions[0].name, "a");
        assert!(actions[0].snapshot);
        assert_eq!(actions[0].bytes, [42]);
        assert!(!actions[1].snapshot);
    }

    #[test]
    fn decode_json_text_handles_utf8_bom_acp_and_lossy_fallback() {
        // Plain UTF-8
        assert_eq!(decode_json_text("{\"name\":\"新的世界\"}".as_bytes()), "{\"name\":\"新的世界\"}");
        // UTF-8 with BOM stripped
        let mut with_bom = vec![0xEF, 0xBB, 0xBF];
        with_bom.extend_from_slice("{\"name\":\"新的世界\"}".as_bytes());
        assert_eq!(decode_json_text(&with_bom), "{\"name\":\"新的世界\"}");

        // Invalid UTF-8 & invalid Big5/CP_ACP bytes hit lossy fallback (contains U+FFFD, never panics)
        let invalid = b"{\"name\":\"ok\xff\xfe\"}";
        let lossy = decode_json_text(invalid);
        assert!(lossy.starts_with("{\"name\":\"ok"));
        assert!(lossy.ends_with("\"}"));

        // On Windows CP950 (zh-TW Big5), verify real Big5 bytes for 「新的世界」 decode cleanly.
        #[cfg(windows)]
        {
            unsafe extern "system" {
                fn GetACP() -> u32;
            }
            if unsafe { GetACP() } == 950 {
                let mut big5 = b"{\"serverName\":\"".to_vec();
                big5.extend_from_slice(&[0xb7, 0x73, 0xaa, 0xba, 0xa5, 0x40, 0xac, 0xc9]);
                big5.extend_from_slice(b"\"}");
                assert_eq!(decode_json_text(&big5), "{\"serverName\":\"新的世界\"}");
            }
        }
    }

    #[test]
    fn escape_json_to_ascii_escapes_bmp_and_surrogate_pairs() {
        let raw = r#"{"name":"新的世界😀","ascii":"hello"}"#;
        let escaped = escape_json_to_ascii(raw);
        assert!(escaped.is_ascii(), "escaped JSON must be pure ASCII: {escaped}");
        assert!(escaped.contains("\\u65b0\\u7684\\u4e16\\u754c"), "{escaped}");
        assert!(escaped.contains("\\ud83d\\ude00"), "{escaped}");
        let parsed: Value = serde_json::from_str(&escaped).unwrap();
        assert_eq!(parsed["name"], "新的世界😀");
        assert_eq!(parsed["ascii"], "hello");
    }
}

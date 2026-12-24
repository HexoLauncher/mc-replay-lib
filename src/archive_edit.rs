//! Non-destructive editing, write-back, and clip trimming for ReplayMod (`.mcpr`)
//! and Flashback (`.zip` / directory) recordings.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::free_camera::FreeCameraTrack;
use crate::timeline_io::{
    ReplayModTimelines, merge_flashback_editor_state, serialize_replay_mod_markers,
    update_flashback_metadata_markers,
};
use crate::{
    Marker, ReplayArchive, ReplayError, ReplayFormat, Result, decode_json_text,
    escape_json_to_ascii, read_optional_entry,
};

pub const MASK_ARCHIVE_ENTRY: &str = "mcreplay/mask.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MaskMode {
    #[default]
    Off,
    Blacklist,
    Whitelist,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MaskBox {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub name: String,
    pub min: [i32; 3],
    pub max: [i32; 3],
    #[serde(default)]
    pub from_ms: Option<u64>,
    #[serde(default)]
    pub to_ms: Option<u64>,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl MaskBox {
    pub fn normalized(&self) -> Self {
        let mut min = self.min;
        let mut max = self.max;
        for i in 0..3 {
            if min[i] > max[i] {
                std::mem::swap(&mut min[i], &mut max[i]);
            }
        }
        let (from_ms, to_ms) = match (self.from_ms, self.to_ms) {
            (Some(a), Some(b)) if a > b => (Some(b), Some(a)),
            other => other,
        };
        Self {
            id: self.id.clone(),
            name: self.name.clone(),
            min,
            max,
            from_ms,
            to_ms,
            enabled: self.enabled,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MaskSchedule {
    #[serde(default)]
    pub mode: MaskMode,
    #[serde(default)]
    pub boxes: Vec<MaskBox>,
    #[serde(default)]
    pub block_mode: MaskMode,
    #[serde(default)]
    pub blocks: Vec<String>,
}

fn normalize_block_id(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    let candidate = if trimmed.contains(':') {
        trimmed
    } else {
        format!("minecraft:{trimmed}")
    };
    let (namespace, path) = candidate.split_once(':')?;
    if namespace.is_empty() || path.is_empty() {
        return None;
    }
    if !namespace
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'-'))
    {
        return None;
    }
    if !path
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'_' | b'.' | b'/' | b'-'))
    {
        return None;
    }
    Some(candidate)
}

impl MaskSchedule {
    pub fn normalized(&self) -> Self {
        let mut seen = HashSet::new();
        let mut blocks = Vec::new();
        for raw in &self.blocks {
            if let Some(id) = normalize_block_id(raw)
                && seen.insert(id.clone())
            {
                blocks.push(id);
            }
        }
        Self {
            mode: self.mode,
            boxes: self.boxes.iter().map(MaskBox::normalized).collect(),
            block_mode: self.block_mode,
            blocks,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ArchiveEdits {
    /// Replace recording markers when `Some`.
    #[serde(default)]
    pub markers: Option<Vec<Marker>>,
    /// Save camera track (`timelines.json` in ReplayMod; `editor_state.json` + `camera_track.json` in Flashback).
    #[serde(default)]
    pub camera_track: Option<FreeCameraTrack>,
    /// Optional `[start_ms, end_ms]` clip window to trim the recording.
    #[serde(default)]
    pub trim_range_ms: Option<(u64, u64)>,
    /// Optional display name update (`customServerName` in ReplayMod, `name` in Flashback).
    #[serde(default)]
    pub rename: Option<String>,
    /// Save block mask schedule (`mcreplay/mask.json`) when `Some`.
    #[serde(default)]
    pub mask: Option<MaskSchedule>,
}

/// Applies `edits` to `source` and writes the resulting archive (or directory) to `target`.
/// `target` may be identical to `source` for safe atomic in-place updates.
pub fn save_replay_edits(source: &Path, target: &Path, edits: &ArchiveEdits) -> Result<()> {
    let archive = ReplayArchive::open(source)?;
    if let Some((start_ms, end_ms)) = edits.trim_range_ms
        && end_ms <= start_ms
    {
        return Err(ReplayError::Invalid("trim end_ms must exceed start_ms"));
    }
    if let Some(track) = &edits.camera_track {
        track.validate().map_err(ReplayError::Invalid)?;
    }

    match archive.format() {
        ReplayFormat::ReplayMod => save_replay_mod(source, target, &archive, edits),
        ReplayFormat::Flashback => save_flashback(source, target, &archive, edits),
    }
}

fn save_replay_mod(
    source: &Path,
    target: &Path,
    archive: &ReplayArchive,
    edits: &ArchiveEdits,
) -> Result<()> {
    let raw_meta = read_optional_entry(source, "metaData.json", 8 * 1024 * 1024)?
        .ok_or_else(|| ReplayError::MissingEntry("metaData.json".into()))?;
    let decoded_meta = decode_json_text(&raw_meta);
    let mut meta_val: Value = serde_json::from_str(&decoded_meta)?;

    if let Some(name) = &edits.rename
        && let Some(obj) = meta_val.as_object_mut()
    {
        obj.insert("customServerName".to_owned(), json!(name));
    }

    let mut replacements: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let removals: BTreeSet<String> = BTreeSet::new();

    if let Some((start_ms, end_ms)) = edits.trim_range_ms {
        let mut trimmed_tmcpr = Vec::new();
        archive.for_each_replay_mod_packet(|packet| {
            let pkt_ms = packet.time_ms as u64;
            if pkt_ms > end_ms {
                return Ok(());
            }
            let new_ms = pkt_ms.saturating_sub(start_ms).min(i32::MAX as u64) as i32;
            let len = i32::try_from(packet.bytes.len()).map_err(|_| ReplayError::TooLarge)?;
            trimmed_tmcpr.extend_from_slice(&new_ms.to_be_bytes());
            trimmed_tmcpr.extend_from_slice(&len.to_be_bytes());
            trimmed_tmcpr.extend_from_slice(&packet.bytes);
            Ok(())
        })?;
        let crc = crc32_ieee(&trimmed_tmcpr);
        replacements.insert("recording.tmcpr".to_owned(), trimmed_tmcpr);
        replacements.insert(
            "recording.tmcpr.crc32".to_owned(),
            crc.to_string().into_bytes(),
        );
        if let Some(obj) = meta_val.as_object_mut() {
            obj.insert("duration".to_owned(), json!(end_ms - start_ms));
        }
    }

    let base_markers = edits
        .markers
        .clone()
        .or_else(|| edits.trim_range_ms.map(|_| archive.markers().to_vec()));
    if let Some(mut markers) = base_markers {
        if let Some((start_ms, end_ms)) = edits.trim_range_ms
            && edits.markers.is_none()
        {
            markers = shift_markers(&markers, start_ms, end_ms);
        }
        let markers_bytes = serialize_replay_mod_markers(&markers)?;
        let markers_str = String::from_utf8(markers_bytes)
            .map_err(|_| ReplayError::Invalid("serialized markers are not UTF-8"))?;
        replacements.insert(
            "markers.json".to_owned(),
            escape_json_to_ascii(&markers_str).into_bytes(),
        );
    }

    if let Some(track) = &edits.camera_track {
        let mut rm_timelines = match read_optional_entry(source, "timelines.json", 8 * 1024 * 1024)?
        {
            Some(existing) => ReplayModTimelines::from_slice(&existing).unwrap_or_default(),
            None => ReplayModTimelines::default(),
        };
        let converted = ReplayModTimelines::from_free_camera_track(track, "")?;
        if let Some(default_paths) = converted.timelines.get("") {
            rm_timelines
                .timelines
                .insert(String::new(), default_paths.clone());
        }
        replacements.insert("timelines.json".to_owned(), rm_timelines.to_pretty_json()?);
    }

    if let Some(mask) = &edits.mask {
        let normalized = mask.normalized();
        replacements.insert(
            MASK_ARCHIVE_ENTRY.to_owned(),
            serde_json::to_vec_pretty(&normalized)?,
        );
    }

    let meta_json = serde_json::to_string_pretty(&meta_val)?;
    replacements.insert(
        "metaData.json".to_owned(),
        escape_json_to_ascii(&meta_json).into_bytes(),
    );

    write_archive_or_dir(source, target, &replacements, &removals)
}

fn save_flashback(
    source: &Path,
    target: &Path,
    archive: &ReplayArchive,
    edits: &ArchiveEdits,
) -> Result<()> {
    let raw_meta = read_optional_entry(source, "metadata.json", 8 * 1024 * 1024)?
        .ok_or_else(|| ReplayError::MissingEntry("metadata.json".into()))?;
    let mut meta_val: Value = serde_json::from_slice(&raw_meta)?;

    if let Some(name) = &edits.rename
        && let Some(obj) = meta_val.as_object_mut()
    {
        obj.insert("name".to_owned(), json!(name));
    }

    let mut replacements: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut removals: BTreeSet<String> = BTreeSet::new();
    let mut trimmed_start_ms = 0u64;

    if let Some((start_ms, end_ms)) = edits.trim_range_ms {
        let start_tick = start_ms / 50;
        let end_tick = end_ms.div_ceil(50).max(start_tick + 1);
        let segments = archive
            .flashback_segments()
            .ok_or(ReplayError::Invalid("missing Flashback segments"))?;
        if segments.is_empty() {
            return Err(ReplayError::Invalid("Flashback archive has no segments"));
        }

        let mut new_chunks = serde_json::Map::new();
        let mut total_kept_ticks = 0u64;
        let mut effective_first_tick: Option<u64> = None;

        for seg in &segments {
            let seg_end = seg.start_tick.saturating_add(seg.duration_ticks);
            let overlaps = if seg.duration_ticks == 0 {
                seg.start_tick >= start_tick && seg.start_tick <= end_tick
            } else {
                seg_end > start_tick && seg.start_tick < end_tick
            };
            if !overlaps {
                removals.insert(seg.entry_name.to_owned());
                continue;
            }
            let keep_from = start_tick.max(seg.start_tick);
            let keep_to = end_tick.min(seg_end);
            if effective_first_tick.is_none() {
                effective_first_tick = Some(keep_from);
            }
            let raw_seg = read_optional_entry(source, seg.entry_name, 512 * 1024 * 1024)?
                .ok_or_else(|| ReplayError::MissingEntry(seg.entry_name.to_owned()))?;
            let (rewritten, kept_ticks) = trim_flashback_segment_bytes(
                &raw_seg,
                keep_from.saturating_sub(seg.start_tick),
                keep_to.saturating_sub(seg.start_tick),
            )?;
            replacements.insert(seg.entry_name.to_owned(), rewritten);
            let mut chunk_obj = serde_json::Map::new();
            chunk_obj.insert("duration".to_owned(), json!(kept_ticks));
            if seg.force_play_snapshot || new_chunks.is_empty() {
                chunk_obj.insert("forcePlaySnapshot".to_owned(), json!(true));
            }
            new_chunks.insert(seg.entry_name.to_owned(), Value::Object(chunk_obj));
            total_kept_ticks = total_kept_ticks.saturating_add(kept_ticks);
        }

        if new_chunks.is_empty() {
            return Err(ReplayError::Invalid(
                "trim range does not overlap any Flashback segment",
            ));
        }
        trimmed_start_ms = effective_first_tick.unwrap_or(start_tick) * 50;
        if let Some(obj) = meta_val.as_object_mut() {
            obj.insert("chunks".to_owned(), Value::Object(new_chunks));
            obj.insert("total_ticks".to_owned(), json!(total_kept_ticks));
        }
    }

    if let Some(markers) = &edits.markers {
        meta_val = update_flashback_metadata_markers(&meta_val, markers);
    } else if let Some((_, end_ms)) = edits.trim_range_ms {
        let shifted = shift_markers(archive.markers(), trimmed_start_ms, end_ms);
        meta_val = update_flashback_metadata_markers(&meta_val, &shifted);
    }

    if let Some(track) = &edits.camera_track {
        // Legacy root-level copy is no longer used; drop it.
        removals.insert("editor_state.json".to_owned());
        replacements.insert(
            "camera_track.json".to_owned(),
            serde_json::to_vec_pretty(track)?,
        );
        // Always write a native Flashback EditorState inside the archive at
        // `editor_states/<uuid>.json` so Flashback / mc-replay-bridge can export
        // recordings stored outside a Flashback `replays/` folder as well.
        let uuid: String = meta_val["uuid"]
            .as_str()
            .unwrap_or_default()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .collect();
        if !uuid.is_empty() {
            let entry_name = format!("editor_states/{uuid}.json");
            let existing = read_optional_entry(source, &entry_name, 8 * 1024 * 1024)?
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .or_else(|| {
                    let replays = source.parent()?;
                    if !replays.file_name()?.to_str()?.eq_ignore_ascii_case("replays") {
                        return None;
                    }
                    let ext_path = replays.parent()?.join("editor_states").join(format!("{uuid}.json"));
                    fs::read(ext_path)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                });
            let replay_path_str = target
                .to_string_lossy()
                .replace(['/', '\\'], std::path::MAIN_SEPARATOR_STR);
            let merged = merge_flashback_editor_state(
                existing.as_ref(),
                track,
                "Scene 1",
                Some(&replay_path_str),
            );
            replacements.insert(entry_name, serde_json::to_vec_pretty(&merged)?);
        }
    }

    if let Some(mask) = &edits.mask {
        let normalized = mask.normalized();
        replacements.insert(
            MASK_ARCHIVE_ENTRY.to_owned(),
            serde_json::to_vec_pretty(&normalized)?,
        );
    }

    replacements.insert(
        "metadata.json".to_owned(),
        serde_json::to_vec_pretty(&meta_val)?,
    );

    write_archive_or_dir(source, target, &replacements, &removals)
}

fn shift_markers(markers: &[Marker], start_ms: u64, end_ms: u64) -> Vec<Marker> {
    markers
        .iter()
        .filter(|m| m.time_ms >= start_ms && m.time_ms <= end_ms)
        .map(|m| {
            let mut copy = m.clone();
            copy.time_ms = m.time_ms.saturating_sub(start_ms);
            copy
        })
        .collect()
}

/// Trims a single Flashback segment binary (`0xD780E884`) to local tick interval
/// `[local_start_tick, local_end_tick]`, keeping snapshot + pre-start state actions at local tick 0.
fn trim_flashback_segment_bytes(
    bytes: &[u8],
    local_start_tick: u64,
    local_end_tick: u64,
) -> Result<(Vec<u8>, u64)> {
    let mut at = 0usize;
    if bytes.len() < 8 {
        return Err(ReplayError::Invalid("truncated Flashback segment"));
    }
    let magic = u32::from_be_bytes(bytes[0..4].try_into().unwrap());
    if magic != 0xD780_E884 {
        return Err(ReplayError::Invalid("Flashback segment magic mismatch"));
    }
    at += 4;
    let count = read_varint_slice(bytes, &mut at)
        .ok_or(ReplayError::Invalid("missing Flashback action table"))?;
    if count > 1024 {
        return Err(ReplayError::TooLarge);
    }
    let mut names = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let len = read_varint_slice(bytes, &mut at)
            .ok_or(ReplayError::Invalid("truncated action name"))? as usize;
        let end = at
            .checked_add(len)
            .filter(|&e| e <= bytes.len())
            .ok_or(ReplayError::Invalid("truncated action name"))?;
        let name = std::str::from_utf8(&bytes[at..end])
            .map_err(|_| ReplayError::Invalid("invalid action name"))?
            .to_owned();
        names.push(name);
        at = end;
    }
    let snapshot_size_end = at
        .checked_add(4)
        .filter(|&e| e <= bytes.len())
        .ok_or(ReplayError::Invalid("missing snapshot size"))?;
    let snapshot_size =
        u32::from_be_bytes(bytes[at..snapshot_size_end].try_into().unwrap()) as usize;
    let actions_offset = snapshot_size_end
        .checked_add(snapshot_size)
        .filter(|&e| e <= bytes.len())
        .ok_or(ReplayError::Invalid("Flashback snapshot size mismatch"))?;

    let mut out = Vec::with_capacity(bytes.len());
    // Copy header + action table + snapshot verbatim
    out.extend_from_slice(&bytes[..actions_offset]);

    let mut cur_tick = 0u64;
    let mut kept_ticks = 0u64;
    let mut cursor = actions_offset;

    while cursor < bytes.len() {
        let frame_start = cursor;
        let action_id = read_varint_slice(bytes, &mut cursor)
            .ok_or(ReplayError::Invalid("truncated Flashback action id"))?;
        let name = names
            .get(action_id as usize)
            .ok_or(ReplayError::Invalid("unknown Flashback action id"))?;
        let size_end = cursor
            .checked_add(4)
            .filter(|&e| e <= bytes.len())
            .ok_or(ReplayError::Invalid("truncated Flashback action size"))?;
        let size = i32::from_be_bytes(bytes[cursor..size_end].try_into().unwrap());
        if size < 0 {
            return Err(ReplayError::Invalid("negative Flashback action size"));
        }
        let frame_end = size_end
            .checked_add(size as usize)
            .filter(|&e| e <= bytes.len())
            .ok_or(ReplayError::Invalid("truncated Flashback action payload"))?;
        cursor = frame_end;

        if cur_tick >= local_end_tick {
            break;
        }
        let is_next_tick = name == "flashback:action/next_tick";
        if cur_tick < local_start_tick {
            if is_next_tick {
                cur_tick += 1;
            } else {
                // Keep world/entity setup actions collapsed into initial tick 0
                out.extend_from_slice(&bytes[frame_start..frame_end]);
            }
        } else {
            out.extend_from_slice(&bytes[frame_start..frame_end]);
            if is_next_tick {
                cur_tick += 1;
                kept_ticks += 1;
            }
        }
    }

    Ok((out, kept_ticks))
}

fn read_varint_slice(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let mut value = 0u32;
    for index in 0..5 {
        let byte = *bytes.get(*at)?;
        *at += 1;
        if index == 4 && byte & 0xf0 != 0 {
            return None;
        }
        value |= ((byte & 0x7f) as u32) << (index * 7);
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn write_archive_or_dir(
    source: &Path,
    target: &Path,
    replacements: &BTreeMap<String, Vec<u8>>,
    removals: &BTreeSet<String>,
) -> Result<()> {
    let write_as_dir = target.exists() && target.is_dir();
    if write_as_dir {
        if source != target {
            copy_dir_filtered(source, target, replacements, removals)?;
        }
        for name in removals {
            let p = target.join(name);
            if p.is_file() {
                let _ = fs::remove_file(p);
            }
        }
        for (name, content) in replacements {
            let p = target.join(name);
            if let Some(parent) = p.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(p, content)?;
        }
        return Ok(());
    }

    if let Some(parent) = target.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let tmp_path = temp_sibling_path(target);
    let result = write_zip_file(source, &tmp_path, replacements, removals);
    if let Err(err) = result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp_path, target) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err.into());
    }
    Ok(())
}

fn temp_sibling_path(target: &Path) -> PathBuf {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    let stem = target
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("replay");
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    parent.join(format!(".{stem}.{nonce}.tmp"))
}

fn write_zip_file(
    source: &Path,
    tmp_path: &Path,
    replacements: &BTreeMap<String, Vec<u8>>,
    removals: &BTreeSet<String>,
) -> Result<()> {
    let out_file = File::create(tmp_path)?;
    let mut zip_out = ZipWriter::new(io::BufWriter::new(out_file));
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);

    if source.is_dir() {
        let mut existing = Vec::new();
        collect_dir_files(source, source, &mut existing)?;
        for (rel_name, full_path) in existing {
            if replacements.contains_key(&rel_name) || removals.contains(&rel_name) {
                continue;
            }
            zip_out.start_file(&rel_name, options)?;
            let mut f = File::open(full_path)?;
            io::copy(&mut f, &mut zip_out)?;
        }
    } else {
        let mut zip_in = ZipArchive::new(File::open(source)?)?;
        for idx in 0..zip_in.len() {
            let entry = zip_in.by_index(idx)?;
            let name = entry.name().replace('\\', "/");
            if entry.is_dir() || replacements.contains_key(&name) || removals.contains(&name) {
                continue;
            }
            zip_out.raw_copy_file_rename(entry, name)?;
        }
    }

    for (name, bytes) in replacements {
        if removals.contains(name) {
            continue;
        }
        zip_out.start_file(name, options)?;
        zip_out.write_all(bytes)?;
    }

    let mut buf = zip_out.finish()?;
    buf.flush()?;
    Ok(())
}

fn copy_dir_filtered(
    source: &Path,
    target: &Path,
    replacements: &BTreeMap<String, Vec<u8>>,
    removals: &BTreeSet<String>,
) -> Result<()> {
    if !source.is_dir() {
        let mut zip_in = ZipArchive::new(File::open(source)?)?;
        for idx in 0..zip_in.len() {
            let mut entry = zip_in.by_index(idx)?;
            let name = entry.name().replace('\\', "/");
            if entry.is_dir() || replacements.contains_key(&name) || removals.contains(&name) {
                continue;
            }
            let out_path = target.join(&name);
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)?;
            }
            let mut out = File::create(out_path)?;
            io::copy(&mut entry, &mut out)?;
        }
        return Ok(());
    }
    let mut files = Vec::new();
    collect_dir_files(source, source, &mut files)?;
    for (rel_name, full_path) in files {
        if replacements.contains_key(&rel_name) || removals.contains(&rel_name) {
            continue;
        }
        let out_path = target.join(&rel_name);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::copy(full_path, out_path)?;
    }
    Ok(())
}

fn collect_dir_files(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let path = entry.path();
        if path.is_dir() {
            collect_dir_files(root, &path, out)?;
        } else if path.is_file()
            && let Ok(rel) = path.strip_prefix(root)
        {
            let name = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push((name, path));
        }
    }
    Ok(())
}

/// Computes standard IEEE 802.3 CRC-32 matching `java.util.zip.CRC32`.
pub fn crc32_ieee(bytes: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in bytes {
        crc ^= byte as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::free_camera::{FreeCameraKeyframe, FreeCameraPose};

    #[test]
    fn crc32_matches_ieee_check_value() {
        assert_eq!(crc32_ieee(b"123456789"), 0xCBF4_3926);
    }

    #[test]
    fn edits_and_trims_replay_mod_archive() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("in.mcpr");
        let dst = dir.path().join("out.mcpr");
        {
            let mut zip = ZipWriter::new(File::create(&src).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metaData.json", opts).unwrap();
            zip.write_all(
                br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":765,"duration":5000,"mcversion":"1.20.4"}"#,
            )
            .unwrap();
            zip.start_file("markers.json", opts).unwrap();
            zip.write_all(
                br#"[{"realTimestamp":1500,"value":{"name":"keep","position":{"x":1,"y":2,"z":3}}}]"#,
            )
            .unwrap();
            zip.start_file("recording.tmcpr", opts).unwrap();
            // Three packets at 200ms, 1500ms, 4500ms
            let mut tmcpr = Vec::new();
            for (ms, payload) in [
                (200i32, &[0x01u8, 0x07][..]),
                (1500, &[0x09, 0x00]),
                (4500, &[0x09, 0x01]),
            ] {
                tmcpr.extend_from_slice(&ms.to_be_bytes());
                tmcpr.extend_from_slice(&(payload.len() as i32).to_be_bytes());
                tmcpr.extend_from_slice(payload);
            }
            zip.write_all(&tmcpr).unwrap();
            zip.finish().unwrap();
        }

        let track = FreeCameraTrack {
            keyframes: vec![
                FreeCameraKeyframe {
                    output_ms: 0,
                    replay_ms: 0.0,
                    pose: FreeCameraPose {
                        position: [0.0, 70.0, 0.0],
                        rotation: [0.0, 0.0, 0.0, 1.0],
                        fov_deg: 70.0,
                    },
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: None,
                    position_in: None,
                    rotation_out: None,
                    rotation_in: None,
                    fov_out: None,
                    fov_in: None,
                    replay_out_ms: None,
                    replay_in_ms: None,
                },
                FreeCameraKeyframe {
                    output_ms: 2000,
                    replay_ms: 2000.0,
                    pose: FreeCameraPose {
                        position: [10.0, 75.0, -10.0],
                        rotation: [0.0, 0.0, 0.0, 1.0],
                        fov_deg: 65.0,
                    },
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: None,
                    position_in: None,
                    rotation_out: None,
                    rotation_in: None,
                    fov_out: None,
                    fov_in: None,
                    replay_out_ms: None,
                    replay_in_ms: None,
                },
            ],
        };

        save_replay_edits(
            &src,
            &dst,
            &ArchiveEdits {
                markers: None,
                camera_track: Some(track),
                trim_range_ms: Some((1000, 3000)),
                rename: Some("Edited Clip".into()),
                mask: None,
            },
        )
        .unwrap();

        let reopened = ReplayArchive::open(&dst).unwrap();
        assert_eq!(reopened.duration_ms(), 2000);
        assert_eq!(reopened.markers().len(), 1);
        assert_eq!(reopened.markers()[0].time_ms, 500);
        let mut packets = Vec::new();
        reopened
            .for_each_replay_mod_packet(|p| {
                packets.push(p);
                Ok(())
            })
            .unwrap();
        assert_eq!(packets.len(), 2);
        assert_eq!(packets[0].time_ms, 0); // 200ms setup clamped to 0
        assert_eq!(packets[1].time_ms, 500); // 1500ms shifted by 1000ms
        let embedded = reopened.camera_track(70.0).unwrap().unwrap();
        assert_eq!(embedded.keyframes.len(), 2);
    }

    #[test]
    fn edits_and_trims_flashback_archive() {
        let dir = tempfile::tempdir().unwrap();
        let src_dir = dir.path().join("fb_src");
        fs::create_dir_all(&src_dir).unwrap();
        fs::write(
            src_dir.join("metadata.json"),
            br#"{"uuid":"00000000-0000-0000-0000-000000000001","name":"orig","total_ticks":4,"chunks":{"c0.flashback":{"duration":4,"forcePlaySnapshot":true}},"markers":{"2":{"colour":-1,"description":"mid","position":{"position":{"x":5,"y":64,"z":5},"dimension":"minecraft:overworld"}}}}"#,
        )
        .unwrap();

        // Build segment with 2 actions: id 0 = "flashback:action/next_tick", id 1 = "flashback:action/game_packet"
        let mut seg = Vec::new();
        seg.extend_from_slice(&0xD780_E884u32.to_be_bytes());
        seg.push(2); // 2 action names
        for name in ["flashback:action/next_tick", "flashback:action/game_packet"] {
            seg.push(name.len() as u8);
            seg.extend_from_slice(name.as_bytes());
        }
        seg.extend_from_slice(&0u32.to_be_bytes()); // empty snapshot
        for tick in 0..4u8 {
            // game_packet with 2-byte payload [0x09, tick]
            seg.push(1);
            seg.extend_from_slice(&2i32.to_be_bytes());
            seg.extend_from_slice(&[0x09, tick]);
            // next_tick
            seg.push(0);
            seg.extend_from_slice(&0i32.to_be_bytes());
        }
        fs::write(src_dir.join("c0.flashback"), &seg).unwrap();

        let out_zip = dir.path().join("trimmed_fb.zip");
        save_replay_edits(
            &src_dir,
            &out_zip,
            &ArchiveEdits {
                markers: None,
                camera_track: None,
                trim_range_ms: Some((50, 150)), // ticks 1..3 (duration 2 ticks = 100ms)
                rename: Some("Trimmed FB".into()),
                mask: None,
            },
        )
        .unwrap();

        let reopened = ReplayArchive::open(&out_zip).unwrap();
        assert_eq!(reopened.duration_ms(), 100);
        assert_eq!(reopened.markers().len(), 1);
        assert_eq!(reopened.markers()[0].time_ms, 50); // tick 2 - tick 1 = tick 1 (50ms)
    }

    #[test]
    fn save_replay_mod_writes_ascii_escaped_json_and_roundtrips_unicode() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("legacy_meta.mcpr");
        let dst = dir.path().join("saved_ascii.mcpr");
        {
            let mut zip = ZipWriter::new(File::create(&src).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metaData.json", opts).unwrap();
            // Include a UTF-8 BOM + non-ASCII serverName to exercise decode_json_text on open and save.
            let mut raw = vec![0xEF, 0xBB, 0xBF];
            raw.extend_from_slice(
                r#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":756,"duration":2000,"mcversion":"1.17.1","serverName":"新的世界"}"#
                    .as_bytes(),
            );
            zip.write_all(&raw).unwrap();
            zip.start_file("recording.tmcpr", opts).unwrap();
            zip.finish().unwrap();
        }

        let marker = Marker {
            time_ms: 500,
            name: Some("起點😀".into()),
            position: Some([1.0, 64.0, 2.0]),
            yaw: Some(0.0),
            pitch: Some(0.0),
            roll: Some(0.0),
            dimension: None,
            color: None,
        };

        save_replay_edits(
            &src,
            &dst,
            &ArchiveEdits {
                markers: Some(vec![marker]),
                camera_track: None,
                trim_range_ms: None,
                rename: Some("新的世界2".into()),
                mask: None,
            },
        )
        .unwrap();

        // Raw saved JSON entries must be strictly ASCII so any JVM default charset reads them identically.
        let saved_meta = read_optional_entry(&dst, "metaData.json", 1024 * 1024)
            .unwrap()
            .unwrap();
        assert!(saved_meta.is_ascii(), "metaData.json must be ASCII-only");
        let saved_markers = read_optional_entry(&dst, "markers.json", 1024 * 1024)
            .unwrap()
            .unwrap();
        assert!(saved_markers.is_ascii(), "markers.json must be ASCII-only");

        let reopened = ReplayArchive::open(&dst).unwrap();
        let crate::Metadata::ReplayMod(meta) = reopened.metadata() else {
            panic!("expected ReplayMod metadata");
        };
        assert_eq!(meta.custom_server_name.as_deref(), Some("新的世界2"));
        assert_eq!(meta.server_name.as_deref(), Some("新的世界"));
        assert_eq!(reopened.markers().len(), 1);
        assert_eq!(reopened.markers()[0].name.as_deref(), Some("起點😀"));
    }

    #[test]
    fn mask_schedule_roundtrips_across_mcpr_flashback_zip_and_dir() {
        let dir = tempfile::tempdir().unwrap();
        let sample_mask = MaskSchedule {
            mode: MaskMode::Blacklist,
            boxes: vec![
                MaskBox {
                    id: "b1".into(),
                    name: "House".into(),
                    min: [10, 80, -5],
                    max: [-2, 64, 12], // intentionally inverted to verify normalization
                    from_ms: Some(4000),
                    to_ms: Some(1500), // intentionally inverted
                    enabled: true,
                },
                MaskBox {
                    id: "b2".into(),
                    name: "Open ended".into(),
                    min: [0, 60, 0],
                    max: [5, 70, 5],
                    from_ms: None,
                    to_ms: None,
                    enabled: false,
                },
            ],
            block_mode: MaskMode::Whitelist,
            blocks: vec![
                "  Stone  ".into(),
                "Mod_A-1.0:dir/sub_block-2.0".into(),
                "minecraft:stone".into(),
                "bad/ns:stone".into(),
                "dirt".into(),
            ],
        };
        let expected = sample_mask.normalized();
        assert_eq!(expected.boxes[0].min, [-2, 64, -5]);
        assert_eq!(expected.boxes[0].max, [10, 80, 12]);
        assert_eq!(expected.boxes[0].from_ms, Some(1500));
        assert_eq!(expected.boxes[0].to_ms, Some(4000));
        assert_eq!(expected.block_mode, MaskMode::Whitelist);
        assert_eq!(
            expected.blocks,
            vec![
                "minecraft:stone",
                "mod_a-1.0:dir/sub_block-2.0",
                "minecraft:dirt",
            ]
        );

        // 1. Replay Mod .mcpr
        let mcpr_src = dir.path().join("in.mcpr");
        let mcpr_dst = dir.path().join("out.mcpr");
        {
            let mut zip = ZipWriter::new(File::create(&mcpr_src).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metaData.json", opts).unwrap();
            zip.write_all(
                br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":763,"duration":5000,"mcversion":"1.20.1"}"#,
            )
            .unwrap();
            zip.start_file("recording.tmcpr", opts).unwrap();
            zip.finish().unwrap();
        }
        save_replay_edits(
            &mcpr_src,
            &mcpr_dst,
            &ArchiveEdits {
                mask: Some(sample_mask.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        let reopened_mcpr = ReplayArchive::open(&mcpr_dst).unwrap();
        assert_eq!(reopened_mcpr.mask_schedule(), Some(expected.clone()));

        // 2. Flashback directory (in-place update)
        let fb_dir = dir.path().join("fb_dir");
        fs::create_dir_all(&fb_dir).unwrap();
        fs::write(
            fb_dir.join("metadata.json"),
            br#"{"uuid":"00000000-0000-0000-0000-000000000002","name":"fb-dir","total_ticks":4,"chunks":{}}"#,
        )
        .unwrap();
        save_replay_edits(
            &fb_dir,
            &fb_dir,
            &ArchiveEdits {
                mask: Some(sample_mask.clone()),
                ..Default::default()
            },
        )
        .unwrap();
        assert!(fb_dir.join("mcreplay").join("mask.json").is_file());
        let reopened_dir = ReplayArchive::open(&fb_dir).unwrap();
        assert_eq!(reopened_dir.mask_schedule(), Some(expected.clone()));

        // 3. Flashback .zip
        let fb_zip = dir.path().join("fb.zip");
        save_replay_edits(
            &fb_dir,
            &fb_zip,
            &ArchiveEdits {
                mask: Some(sample_mask),
                ..Default::default()
            },
        )
        .unwrap();
        let reopened_zip = ReplayArchive::open(&fb_zip).unwrap();
        assert_eq!(reopened_zip.mask_schedule(), Some(expected));
    }

    #[test]
    fn invalid_mask_json_is_ignored_without_failing_open() {
        let dir = tempfile::tempdir().unwrap();
        let fb_dir = dir.path().join("fb_bad_mask");
        fs::create_dir_all(fb_dir.join("mcreplay")).unwrap();
        fs::write(
            fb_dir.join("metadata.json"),
            br#"{"uuid":"00000000-0000-0000-0000-000000000003","name":"fb-bad","total_ticks":4,"chunks":{}}"#,
        )
        .unwrap();
        fs::write(fb_dir.join("mcreplay").join("mask.json"), b"{not valid json").unwrap();

        let archive = ReplayArchive::open(&fb_dir).expect("open must not fail on invalid mask");
        assert_eq!(archive.mask_schedule(), None);

        // Unknown mode enum value also returns None rather than failing open
        fs::write(
            fb_dir.join("mcreplay").join("mask.json"),
            br#"{"mode":"bogus_mode","boxes":[]}"#,
        )
        .unwrap();
        assert_eq!(archive.mask_schedule(), None);
    }

    #[test]
    fn mask_schedule_normalizes_blocks_and_reads_legacy_json() {
        // Legacy mask.json without block_mode / blocks loads with defaults
        let legacy: MaskSchedule = serde_json::from_str(
            r#"{"mode":"blacklist","boxes":[{"id":"b1","name":"A","min":[0,60,0],"max":[4,70,4]}]}"#,
        )
        .unwrap();
        assert_eq!(legacy.mode, MaskMode::Blacklist);
        assert_eq!(legacy.block_mode, MaskMode::Off);
        assert!(legacy.blocks.is_empty());
        assert_eq!(legacy.boxes.len(), 1);

        // Normalization: trim, lowercase, default minecraft:, regex validation, dedupe preserving order
        let raw = MaskSchedule {
            mode: MaskMode::Off,
            boxes: vec![],
            block_mode: MaskMode::Blacklist,
            blocks: vec![
                "  Oak_Planks \t".into(),
                "MOD:Custom/Block_1-2.3".into(),
                "minecraft:oak_planks".into(),
                "".into(),
                "   ".into(),
                ":no_ns".into(),
                "minecraft:".into(),
                "a:b:c".into(),
                "bad/ns:block".into(),
                "minecraft:stone[facing=north]".into(),
                "minecraft:has space".into(),
                "mod:custom/block_1-2.3".into(),
                "STONE".into(),
            ],
        };
        let normalized = raw.normalized();
        assert_eq!(normalized.block_mode, MaskMode::Blacklist);
        assert_eq!(
            normalized.blocks,
            vec![
                "minecraft:oak_planks",
                "mod:custom/block_1-2.3",
                "minecraft:stone",
            ]
        );

        // JSON roundtrip preserves block_mode and blocks
        let encoded = serde_json::to_string(&normalized).unwrap();
        let decoded: MaskSchedule = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, normalized);
    }

    #[test]
    fn flashback_save_writes_native_editor_state_inside_archive_fresh_merged_and_in_replays_dir() {
        use crate::editor_api::EditorSession;
        use crate::free_camera::{FreeCameraKeyframe, FreeCameraPose};

        let sample_track = |x_end: f64| FreeCameraTrack {
            keyframes: vec![
                FreeCameraKeyframe {
                    output_ms: 0,
                    replay_ms: 1000.0,
                    pose: FreeCameraPose {
                        position: [0.0, 75.0, 0.0],
                        rotation: [0.0, 0.0, 0.0, 1.0],
                        fov_deg: 70.0,
                    },
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: None,
                    position_in: None,
                    rotation_out: None,
                    rotation_in: None,
                    fov_out: None,
                    fov_in: None,
                    replay_out_ms: None,
                    replay_in_ms: None,
                },
                FreeCameraKeyframe {
                    output_ms: 4000,
                    replay_ms: 5000.0,
                    pose: FreeCameraPose {
                        position: [x_end, 78.0, -10.0],
                        rotation: [0.0, 0.0, 0.0, 1.0],
                        fov_deg: 65.0,
                    },
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: None,
                    position_in: None,
                    rotation_out: None,
                    rotation_in: None,
                    fov_out: None,
                    fov_in: None,
                    replay_out_ms: None,
                    replay_in_ms: None,
                },
            ],
        };

        let dir = tempfile::tempdir().unwrap();
        let uuid = "11111111-2222-3333-4444-555555555555";
        let entry_name = format!("editor_states/{uuid}.json");

        // Case 1: Standalone Flashback .zip outside a `replays/` folder, NO native editor state yet
        let standalone_zip = dir.path().join("standalone.zip");
        {
            let mut zip = ZipWriter::new(File::create(&standalone_zip).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metadata.json", opts).unwrap();
            zip.write_all(
                format!(r#"{{"uuid":"{uuid}","name":"standalone","total_ticks":200,"chunks":{{}}}}"#)
                    .as_bytes(),
            )
            .unwrap();
            zip.finish().unwrap();
        }
        save_replay_edits(
            &standalone_zip,
            &standalone_zip,
            &ArchiveEdits {
                camera_track: Some(sample_track(12.0)),
                ..Default::default()
            },
        )
        .unwrap();

        let state_bytes = read_optional_entry(&standalone_zip, &entry_name, 8 * 1024 * 1024)
            .unwrap()
            .expect("editor_states/<uuid>.json must be written into standalone archive");
        let state_val: Value = serde_json::from_slice(&state_bytes).unwrap();
        let tracks = state_val["scenes"][0]["keyframeTracks"].as_array().unwrap();
        assert!(!tracks.is_empty(), "native editor state must contain camera keyframe tracks");

        // Case 2: Existing `editor_states/<uuid>.json` inside archive is merged, preserving other fields
        let merge_zip = dir.path().join("merge_src.zip");
        {
            let mut zip = ZipWriter::new(File::create(&merge_zip).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metadata.json", opts).unwrap();
            zip.write_all(
                format!(r#"{{"uuid":"{uuid}","name":"merge","total_ticks":200,"chunks":{{}}}}"#)
                    .as_bytes(),
            )
            .unwrap();
            zip.start_file(&entry_name, opts).unwrap();
            zip.write_all(
                br#"{"sceneIndex":0,"customSetting":42,"scenes":[{"name":"My Scene","exportStartTicks":20,"exportEndTicks":100,"keyframeTracks":[]}]}"#,
            )
            .unwrap();
            zip.finish().unwrap();
        }
        save_replay_edits(
            &merge_zip,
            &merge_zip,
            &ArchiveEdits {
                camera_track: Some(sample_track(25.0)),
                ..Default::default()
            },
        )
        .unwrap();
        let merged_bytes = read_optional_entry(&merge_zip, &entry_name, 8 * 1024 * 1024)
            .unwrap()
            .unwrap();
        let merged_val: Value = serde_json::from_slice(&merged_bytes).unwrap();
        assert_eq!(merged_val["customSetting"], 42);
        assert_eq!(merged_val["scenes"][0]["name"], "My Scene");
        assert!(
            !merged_val["scenes"][0]["keyframeTracks"]
                .as_array()
                .unwrap()
                .is_empty()
        );

        // Case 3: Recording inside a Flashback `replays/` folder keeps external editor_states/<uuid>.json too
        let fb_root = dir.path().join("flashback");
        let replays_dir = fb_root.join("replays");
        fs::create_dir_all(&replays_dir).unwrap();
        let in_replays_zip = replays_dir.join("clip.zip");
        fs::copy(&standalone_zip, &in_replays_zip).unwrap();

        let session = EditorSession::open(&in_replays_zip).unwrap();
        let (outcome, _) = session
            .save_to_path_shared(
                None,
                &ArchiveEdits {
                    camera_track: Some(sample_track(30.0)),
                    ..Default::default()
                },
            )
            .unwrap();
        let ext_path = outcome
            .flashback_editor_state
            .expect("recording in replays/ must still write external editor_states/<uuid>.json");
        assert_eq!(ext_path, fb_root.join("editor_states").join(format!("{uuid}.json")));
        assert!(ext_path.is_file());
        assert!(
            read_optional_entry(&in_replays_zip, &entry_name, 8 * 1024 * 1024)
                .unwrap()
                .is_some()
        );
    }

    #[cfg(windows)]
    #[test]
    fn failed_overwrite_of_locked_zip_cleans_up_temp_file() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempfile::tempdir().unwrap();
        let mcpr = dir.path().join("locked.mcpr");
        {
            let mut zip = ZipWriter::new(File::create(&mcpr).unwrap());
            let opts = SimpleFileOptions::default();
            zip.start_file("metaData.json", opts).unwrap();
            zip.write_all(
                br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":763,"duration":5000,"mcversion":"1.20.1"}"#,
            )
            .unwrap();
            zip.start_file("recording.tmcpr", opts).unwrap();
            zip.finish().unwrap();
        }
        // Hold a handle with FILE_SHARE_READ (blocks delete/rename while still allowing read)
        let _lock = fs::OpenOptions::new()
            .read(true)
            .share_mode(1) // FILE_SHARE_READ
            .open(&mcpr)
            .unwrap();

        let err = save_replay_edits(
            &mcpr,
            &mcpr,
            &ArchiveEdits {
                rename: Some("Will Fail".into()),
                ..Default::default()
            },
        )
        .expect_err("overwriting locked file must fail");
        assert!(matches!(err, ReplayError::Io(_)));

        // No `.tmp` sibling should be left behind!
        let leftover_tmps: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(
            leftover_tmps.is_empty(),
            "temp archive must be cleaned up on failure, found: {leftover_tmps:?}"
        );
    }
}

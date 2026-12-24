//! Terrain data for the editor's 3D map.
//!
//! - [`BlockPalette`]: colour and map behaviour of every numeric block state, per
//!   protocol version. The block mesh itself is built in [`crate::voxel`].
//! - [`SurfaceScene`]: a cheap overview from the chunk packets' `WORLD_SURFACE`
//!   heightmaps, used to frame the first view before block data is decoded.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::OnceLock;

use crate::protocol::{
    ChunkFormat, ProtocolSpec, parse_legacy_login_dimensions, parse_respawn_bounds,
};
use crate::{Metadata, ReplayArchive, ReplayError, Result, read_optional_entry};

/// How the map treats a block state (low nibble of a palette entry's kind byte).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum SurfaceKind {
    /// Air, barriers, light blocks: looked through.
    Invisible = 0,
    Solid = 1,
    Water = 2,
    Lava = 3,
    /// Flowers, grass, torches, rails: looked through so the ground below shows.
    Decoration = 4,
    /// Snow layers and carpets: colour the block below.
    Cover = 5,
}

/// Palette entry flag: the state holds water (waterlogged blocks, seagrass, kelp).
pub const HOLDS_WATER: u8 = 0x10;

/// Per-version block list from minecraft-data (`assets/block_states/<protocol>.txt`,
/// written by `scripts/gen_block_tables.py`): block names in state-ID order.
const BLOCK_STATE_TABLES: &[(u32, &str)] = &[
    (751, include_str!("../assets/block_states/751.txt")),
    (753, include_str!("../assets/block_states/753.txt")),
    (754, include_str!("../assets/block_states/754.txt")),
    (755, include_str!("../assets/block_states/755.txt")),
    (756, include_str!("../assets/block_states/756.txt")),
    (757, include_str!("../assets/block_states/757.txt")),
    (758, include_str!("../assets/block_states/758.txt")),
    (759, include_str!("../assets/block_states/759.txt")),
    (760, include_str!("../assets/block_states/760.txt")),
    (761, include_str!("../assets/block_states/761.txt")),
    (762, include_str!("../assets/block_states/762.txt")),
    (763, include_str!("../assets/block_states/763.txt")),
    (764, include_str!("../assets/block_states/764.txt")),
    (765, include_str!("../assets/block_states/765.txt")),
    (766, include_str!("../assets/block_states/766.txt")),
    (767, include_str!("../assets/block_states/767.txt")),
    (768, include_str!("../assets/block_states/768.txt")),
    (769, include_str!("../assets/block_states/769.txt")),
    (770, include_str!("../assets/block_states/770.txt")),
    (771, include_str!("../assets/block_states/771.txt")),
    (772, include_str!("../assets/block_states/772.txt")),
    (773, include_str!("../assets/block_states/773.txt")),
    (774, include_str!("../assets/block_states/774.txt")),
    (775, include_str!("../assets/block_states/775.txt")),
    (776, include_str!("../assets/block_states/776.txt")),
    (777, include_str!("../assets/block_states/777.txt")),
    (778, include_str!("../assets/block_states/778.txt")),
];

/// Sorted, unique namespaced block IDs for `protocol`, excluding air variants.
/// Returns `(Some(protocol), blocks)` when `protocol` matches a bundled table, or
/// `(None, blocks)` from the newest bundled table when `protocol` is absent or unknown.
pub fn block_names_for_protocol(protocol: Option<u32>) -> (Option<u32>, Vec<String>) {
    let (resolved, table) =
        match protocol.and_then(|p| BLOCK_STATE_TABLES.iter().find(|(tp, _)| *tp == p)) {
            Some(&(p, table)) => (Some(p), table),
            None => (
                None,
                BLOCK_STATE_TABLES
                    .last()
                    .map(|(_, table)| *table)
                    .unwrap_or(""),
            ),
        };
    let mut names = BTreeSet::new();
    for line in table.lines() {
        let Some(raw) = line.split_whitespace().next() else {
            continue;
        };
        let short = raw.strip_prefix("minecraft:").unwrap_or(raw);
        if matches!(short, "air" | "cave_air" | "void_air") {
            continue;
        }
        if raw.contains(':') {
            names.insert(raw.to_owned());
        } else {
            names.insert(format!("minecraft:{raw}"));
        }
    }
    (resolved, names.into_iter().collect())
}

/// Block-state colours and map behaviour, as exported by the mc-replay-bridge mod's `GET /palette`.
#[derive(Debug, Clone)]
pub struct BlockPalette {
    /// Per state ID: r, g, b, kind (low nibble [`SurfaceKind`], plus [`HOLDS_WATER`]).
    entries: Vec<[u8; 4]>,
    /// (first state ID, block name), sorted by state ID.
    blocks: Vec<(u32, String)>,
}

impl BlockPalette {
    /// Parses the `MCBP` export.
    pub fn parse(bytes: &[u8]) -> Option<Self> {
        if bytes.get(..4)? != b"MCBP" || u32_le(bytes, 4)? != 1 {
            return None;
        }
        let count = u32_le(bytes, 8)? as usize;
        let table = bytes.get(12..12 + count.checked_mul(4)?)?;
        let entries = table.chunks_exact(4).map(|e| [e[0], e[1], e[2], e[3]]).collect();
        let mut at = 12 + count * 4;
        let block_count = u32_le(bytes, at)? as usize;
        at += 4;
        let mut blocks = Vec::with_capacity(block_count);
        for _ in 0..block_count {
            let first = u32_le(bytes, at)?;
            let len = u16::from_le_bytes(bytes.get(at + 4..at + 6)?.try_into().ok()?) as usize;
            let name = std::str::from_utf8(bytes.get(at + 6..at + 6 + len)?).ok()?;
            blocks.push((first, name.to_owned()));
            at += 6 + len;
        }
        blocks.sort_by_key(|(first, _)| *first);
        Some(Self { entries, blocks })
    }

    /// The vanilla 1.20 / 1.20.1 table (protocol 763), exported from the preview client.
    pub fn vanilla_1_20_1() -> &'static Self {
        static PALETTE: OnceLock<BlockPalette> = OnceLock::new();
        PALETTE.get_or_init(|| {
            Self::parse(include_bytes!("../assets/block_palette_1_20_1.bin"))
                .expect("bundled block palette is valid")
        })
    }

    /// The table for a protocol version: the client export for 1.20 / 1.20.1, and for
    /// other supported versions the same colours matched by block name (see
    /// [`Self::remap_by_name`]). `None` for versions without a bundled block list.
    pub fn for_protocol(protocol: u32) -> Option<&'static Self> {
        if protocol == 763 {
            return Some(Self::vanilla_1_20_1());
        }
        static REMAPPED: OnceLock<std::sync::Mutex<HashMap<u32, &'static BlockPalette>>> = OnceLock::new();
        let table = BLOCK_STATE_TABLES.iter().find(|(p, _)| *p == protocol)?.1;
        let mut cache = REMAPPED.get_or_init(Default::default).lock().ok()?;
        Some(*cache.entry(protocol).or_insert_with(|| {
            Box::leak(Box::new(Self::vanilla_1_20_1().remap_by_name(table)))
        }))
    }

    /// Builds a palette for another version's state IDs from its block list (lines of
    /// `name state_count has_collision`). Blocks present in this palette keep their
    /// per-state entries when the state count matches, otherwise the first state's
    /// entry. New blocks borrow the colour of a related block (`tuff_bricks` -> `tuff`,
    /// `exposed_copper_grate` -> `exposed_copper`), else plain grey or decoration.
    pub fn remap_by_name(&self, table: &str) -> Self {
        let mut ranges: HashMap<&str, (u32, u32)> = HashMap::new();
        for (i, (first, name)) in self.blocks.iter().enumerate() {
            let end = self.blocks.get(i + 1).map_or(self.entries.len() as u32, |(next, _)| *next);
            ranges.insert(name.trim_start_matches("minecraft:"), (*first, end - first));
        }
        let mut entries = Vec::new();
        let mut blocks = Vec::new();
        for line in table.lines() {
            let mut parts = line.split_whitespace();
            let (Some(name), Some(count), collision) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let count: u32 = count.parse().unwrap_or(1);
            let first = entries.len() as u32;
            blocks.push((first, format!("minecraft:{name}")));
            match related_block(name, &ranges) {
                Some((base, base_count)) => {
                    for i in 0..count {
                        let index = if base_count == count { base + i } else { base };
                        entries.push(self.entry(index));
                    }
                }
                None => {
                    let entry = if collision == Some("0") {
                        [0, 0, 0, SurfaceKind::Decoration as u8]
                    } else {
                        [0x70, 0x70, 0x70, SurfaceKind::Solid as u8]
                    };
                    entries.extend(std::iter::repeat_n(entry, count as usize));
                }
            }
        }
        Self { entries, blocks }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn entry(&self, state: u32) -> [u8; 4] {
        self.entries.get(state as usize).copied().unwrap_or([0, 0, 0, SurfaceKind::Invisible as u8])
    }

    pub fn kind(&self, state: u32) -> SurfaceKind {
        kind_from_byte(self.entry(state)[3])
    }

    pub fn block_name(&self, state: u32) -> Option<&str> {
        if state as usize >= self.entries.len() {
            return None;
        }
        let index = self.blocks.partition_point(|(first, _)| *first <= state).checked_sub(1)?;
        Some(&self.blocks[index].1)
    }
}

/// The state range of `name`, or of the closest older block it resembles.
fn related_block(name: &str, ranges: &HashMap<&str, (u32, u32)>) -> Option<(u32, u32)> {
    const RENAMED: &[(&str, &str)] = &[("short_grass", "grass"), ("grass_path", "dirt_path")];
    const SUFFIXES: &[&str] = &[
        "_slab", "_stairs", "_wall", "_bricks", "_brick", "_tiles", "_door", "_trapdoor", "_grate",
        "_bulb", "_block", "_log", "_wood", "_planks", "_leaves",
    ];
    const PREFIXES: &[&str] = &["waxed_", "polished_", "chiseled_", "cut_", "cracked_", "pale_", "stripped_"];
    if let Some(&range) = ranges.get(name) {
        return Some(range);
    }
    if let Some((_, old)) = RENAMED.iter().find(|(new, _)| *new == name) {
        return ranges.get(old).copied();
    }
    let mut candidate = name.to_owned();
    for _ in 0..4 {
        for suffix in SUFFIXES {
            if let Some(stem) = candidate.strip_suffix(suffix) {
                for guess in [stem.to_owned(), format!("{stem}_block"), format!("{stem}s"), format!("{stem}_planks")] {
                    if let Some(&(first, _)) = ranges.get(guess.as_str()) {
                        return Some((first, 1));
                    }
                }
                candidate = stem.to_owned();
            }
        }
        for prefix in PREFIXES {
            if let Some(rest) = candidate.strip_prefix(prefix) {
                if let Some(&(first, _)) = ranges.get(rest) {
                    return Some((first, 1));
                }
                candidate = rest.to_owned();
            }
        }
    }
    for guess in [candidate.clone(), format!("{candidate}_block"), format!("oak_{candidate}")] {
        if let Some(&(first, _)) = ranges.get(guess.as_str()) {
            return Some((first, 1));
        }
    }
    None
}

fn kind_from_byte(byte: u8) -> SurfaceKind {
    match byte & 0x0f {
        1 => SurfaceKind::Solid,
        2 => SurfaceKind::Water,
        3 => SurfaceKind::Lava,
        4 => SurfaceKind::Decoration,
        5 => SurfaceKind::Cover,
        _ => SurfaceKind::Invisible,
    }
}

fn u32_le(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

#[derive(Debug, Clone)]
pub struct SurfaceChunk {
    pub x: i32,
    pub z: i32,
    /// Highest non-air block Y for each local X/Z column, indexed `z * 16 + x`.
    pub heights: [i16; 256],
}

#[derive(Debug, Default, Clone)]
pub struct SurfaceScene {
    pub chunks: BTreeMap<(i32, i32), SurfaceChunk>,
}

impl SurfaceScene {
    /// Extracts chunk surface heightmaps around `center` (or the first available chunk / `(0, 0)`)
    /// up to `time_ms` (or across the full recording when `time_ms` is `None`).
    pub fn from_archive_region(
        archive: &ReplayArchive,
        center: Option<(i32, i32)>,
        radius: i32,
        time_ms: Option<u64>,
    ) -> Result<Self> {
        let radius = radius.max(0);
        let mut scene = Self::default();
        match archive.metadata() {
            Metadata::Flashback(_) => {
                let mut cached = Vec::new();
                for cache_index in 0.. {
                    let name = format!("level_chunk_caches/{cache_index}");
                    let Some(data) = read_cache_entry(archive, &name)? else {
                        break;
                    };
                    let mut offset = 0usize;
                    while offset < data.len() {
                        let size = read_i32(&data, &mut offset)
                            .ok_or(ReplayError::Invalid("truncated chunk cache"))?;
                        if size < 0 {
                            return Err(ReplayError::Invalid("negative chunk cache packet size"));
                        }
                        let end = offset
                            .checked_add(size as usize)
                            .filter(|&end| end <= data.len())
                            .ok_or(ReplayError::Invalid("truncated chunk cache packet"))?;
                        cached.push(parse_chunk_surface(&data[offset..end]));
                        offset = end;
                    }
                }
                let fallback_center = cached
                    .iter()
                    .flatten()
                    .next()
                    .map(|c| (c.x, c.z))
                    .unwrap_or((0, 0));
                let origin = center.unwrap_or(fallback_center);
                if let Some(limit_ms) = time_ms {
                    let max_tick = limit_ms / 50;
                    for segment in archive.flashback_segments().unwrap() {
                        if segment.start_tick > max_tick {
                            break;
                        }
                        archive.for_each_flashback_action(segment.entry_name, |action| {
                            if action.tick <= max_tick
                                && action.name == "flashback:action/level_chunk_cached"
                            {
                                let mut offset = 0;
                                if let Some(idx) = read_varint(&action.bytes, &mut offset)
                                    && let Some(Some(chunk)) = cached.get(idx as usize)
                                    && (chunk.x as i64 - origin.0 as i64).abs() <= radius as i64
                                    && (chunk.z as i64 - origin.1 as i64).abs() <= radius as i64
                                {
                                    scene.chunks.insert((chunk.x, chunk.z), chunk.clone());
                                }
                            }
                            Ok(())
                        })?;
                    }
                } else {
                    for chunk in cached.into_iter().flatten() {
                        if (chunk.x as i64 - origin.0 as i64).abs() <= radius as i64
                            && (chunk.z as i64 - origin.1 as i64).abs() <= radius as i64
                        {
                            scene.chunks.entry((chunk.x, chunk.z)).or_insert(chunk);
                        }
                    }
                }
            }
            Metadata::ReplayMod(_) => {
                let limit_ms = time_ms.unwrap_or(u64::MAX);
                let mut auto_center = center;
                let legacy_spec = ProtocolSpec::for_archive(archive)
                    .ok()
                    .filter(|s| s.protocol < 763);
                let mut current_min_y = legacy_spec.map_or(-64, |s| s.default_min_y);
                let mut codec_bounds: BTreeMap<String, (i32, i32)> = BTreeMap::new();
                archive.for_each_replay_mod_play_packet(|packet| {
                    if let Some(spec) = legacy_spec {
                        if (packet.time_ms as u64) > limit_ms {
                            return Ok(());
                        }
                        if packet.id == spec.login {
                            let mut at = 0;
                            if read_varint(&packet.bytes, &mut at).is_some()
                                && let Some(info) =
                                    parse_legacy_login_dimensions(&packet.bytes[at..], &spec)
                            {
                                if !info.codec_bounds.is_empty() {
                                    codec_bounds = info.codec_bounds;
                                }
                                if let Some((min_y, _)) = info.current_bounds {
                                    current_min_y = min_y;
                                }
                            }
                        } else if packet.id == spec.respawn {
                            let mut at = 0;
                            if read_varint(&packet.bytes, &mut at).is_some()
                                && let Some((min_y, _)) = parse_respawn_bounds(
                                    &packet.bytes[at..],
                                    &spec,
                                    &codec_bounds,
                                )
                            {
                                current_min_y = min_y;
                            }
                        } else if packet.id == spec.chunk
                            && let Some(chunk) = parse_chunk_surface_with_format(
                                &packet.bytes,
                                spec.chunk_format,
                                current_min_y,
                            )
                        {
                            let (cx, cz) = *auto_center.get_or_insert((chunk.x, chunk.z));
                            if (chunk.x as i64 - cx as i64).abs() <= radius as i64
                                && (chunk.z as i64 - cz as i64).abs() <= radius as i64
                            {
                                scene.chunks.insert((chunk.x, chunk.z), chunk);
                            }
                        }
                    } else if (packet.time_ms as u64) <= limit_ms
                        && let Some(chunk) = parse_chunk_surface(&packet.bytes)
                    {
                        let (cx, cz) = *auto_center.get_or_insert((chunk.x, chunk.z));
                        if (chunk.x as i64 - cx as i64).abs() <= radius as i64
                            && (chunk.z as i64 - cz as i64).abs() <= radius as i64
                        {
                            scene.chunks.insert((chunk.x, chunk.z), chunk);
                        }
                    }
                    Ok(())
                })?;
            }
        }
        Ok(scene)
    }

    /// Extracts nearby chunk surfaces from a Flashback recording's cache.
    /// `radius` is measured in chunks from (0, 0).
    pub fn from_flashback(archive: &ReplayArchive, radius: i32) -> Result<Self> {
        if !matches!(archive.metadata(), Metadata::Flashback(_)) {
            return Err(ReplayError::Invalid("expected Flashback recording"));
        }
        let mut scene = Self::default();
        for cache_index in 0.. {
            let name = format!("level_chunk_caches/{cache_index}");
            let Some(data) = read_cache_entry(archive, &name)? else {
                break;
            };
            let mut offset = 0usize;
            while offset < data.len() {
                let size = read_i32(&data, &mut offset)
                    .ok_or(ReplayError::Invalid("truncated chunk cache"))?;
                if size < 0 {
                    return Err(ReplayError::Invalid("negative chunk cache packet size"));
                }
                let end = offset
                    .checked_add(size as usize)
                    .filter(|&end| end <= data.len())
                    .ok_or(ReplayError::Invalid("truncated chunk cache packet"))?;
                if let Some(chunk) = parse_chunk_surface(&data[offset..end]) {
                    if chunk.x.abs() <= radius && chunk.z.abs() <= radius {
                        scene.chunks.entry((chunk.x, chunk.z)).or_insert(chunk);
                    }
                }
                offset = end;
            }
        }
        Ok(scene)
    }

    /// Rebuilds the visible chunk surfaces at a Flashback replay tick from
    /// cached chunk actions. Block updates within a loaded chunk are not yet
    /// decoded, so this tracks chunk loading rather than every terrain change.
    pub fn from_flashback_at_tick(archive: &ReplayArchive, tick: u64, radius: i32) -> Result<Self> {
        if !matches!(archive.metadata(), Metadata::Flashback(_)) {
            return Err(ReplayError::Invalid("expected Flashback recording"));
        }
        let mut cached = Vec::new();
        for cache_index in 0.. {
            let name = format!("level_chunk_caches/{cache_index}");
            let Some(data) = read_cache_entry(archive, &name)? else {
                break;
            };
            let mut offset = 0usize;
            while offset < data.len() {
                let size = read_i32(&data, &mut offset)
                    .ok_or(ReplayError::Invalid("truncated chunk cache"))?;
                if size < 0 {
                    return Err(ReplayError::Invalid("negative chunk cache packet size"));
                }
                let end = offset
                    .checked_add(size as usize)
                    .filter(|&end| end <= data.len())
                    .ok_or(ReplayError::Invalid("truncated chunk cache packet"))?;
                cached.push(parse_chunk_surface(&data[offset..end]));
                offset = end;
            }
        }
        let mut scene = Self::default();
        for segment in archive.flashback_segments().unwrap() {
            if segment.start_tick > tick {
                break;
            }
            archive.for_each_flashback_action(segment.entry_name, |action| {
                if action.tick <= tick && action.name == "flashback:action/level_chunk_cached" {
                    let mut offset = 0;
                    let index = read_varint(&action.bytes, &mut offset)
                        .ok_or(ReplayError::Invalid("invalid chunk cache reference"))?
                        as usize;
                    if let Some(Some(chunk)) = cached.get(index) {
                        if chunk.x.abs() <= radius && chunk.z.abs() <= radius {
                            scene.chunks.insert((chunk.x, chunk.z), chunk.clone());
                        }
                    }
                }
                Ok(())
            })?;
        }
        Ok(scene)
    }

    /// Extracts surfaces from Replay Mod chunk packets up to `time_ms`.
    /// This preview does not yet process chunk unloads or block updates.
    pub fn from_replay_mod(archive: &ReplayArchive, time_ms: u32, radius: i32) -> Result<Self> {
        if !matches!(archive.metadata(), Metadata::ReplayMod(_)) {
            return Err(ReplayError::Invalid("expected Replay Mod recording"));
        }
        Self::from_archive_region(archive, None, radius, Some(time_ms as u64))
    }

    pub fn height_at(&self, x: i32, z: i32) -> Option<i16> {
        let chunk = self.chunks.get(&(x.div_euclid(16), z.div_euclid(16)))?;
        let height = chunk.heights[(z.rem_euclid(16) * 16 + x.rem_euclid(16)) as usize];
        (height != i16::MIN).then_some(height)
    }

    pub fn bounds(&self) -> Option<[[f32; 3]; 2]> {
        if self.chunks.is_empty() {
            return None;
        }
        let min_x = self.chunks.keys().map(|(x, _)| x * 16).min()?;
        let max_x = self.chunks.keys().map(|(x, _)| x * 16 + 16).max()?;
        let min_z = self.chunks.keys().map(|(_, z)| z * 16).min()?;
        let max_z = self.chunks.keys().map(|(_, z)| z * 16 + 16).max()?;
        let min_y = self
            .chunks
            .values()
            .flat_map(|c| c.heights)
            .filter(|&height| height != i16::MIN)
            .min()? as f32;
        let max_y = self
            .chunks
            .values()
            .flat_map(|c| c.heights)
            .filter(|&height| height != i16::MIN)
            .max()? as f32;
        Some([
            [min_x as f32, min_y, min_z as f32],
            [max_x as f32, max_y + 1.0, max_z as f32],
        ])
    }
}

fn read_cache_entry(archive: &ReplayArchive, name: &str) -> Result<Option<Vec<u8>>> {
    read_optional_entry(&archive.path, name, 512 * 1024 * 1024)
}

fn read_i32(bytes: &[u8], offset: &mut usize) -> Option<i32> {
    let end = offset.checked_add(4)?;
    let value = i32::from_be_bytes(bytes.get(*offset..end)?.try_into().ok()?);
    *offset = end;
    Some(value)
}

fn read_varint(bytes: &[u8], offset: &mut usize) -> Option<u32> {
    let mut value = 0u32;
    for shift in (0..35).step_by(7) {
        let byte = *bytes.get(*offset)?;
        *offset += 1;
        value |= ((byte & 0x7f) as u32) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

/// Reads the chunk coordinates and `WORLD_SURFACE` heightmap of a Minecraft
/// level-chunk-with-light packet (1.18+, assuming `min_y = -64`). Returns None for other packet types.
pub fn parse_chunk_surface(packet: &[u8]) -> Option<SurfaceChunk> {
    parse_chunk_surface_with_format(packet, ChunkFormat::V1_18, -64)
}

/// Version-aware surface heightmap parser supporting 1.16.2+ chunk packet headers and custom `min_y`.
pub(crate) fn parse_chunk_surface_with_format(
    packet: &[u8],
    format: ChunkFormat,
    min_y: i32,
) -> Option<SurfaceChunk> {
    let mut offset = 0usize;
    read_varint(packet, &mut offset)?; // versioned packet ID
    let x = read_i32(packet, &mut offset)?;
    let z = read_i32(packet, &mut offset)?;
    match format {
        ChunkFormat::Pre1_17 => {
            let ground_up = *packet.get(offset)?;
            if ground_up > 1 {
                return None;
            }
            offset += 1;
            read_varint(packet, &mut offset)?; // bitMap
        }
        ChunkFormat::V1_17 => {
            let word_count = read_varint(packet, &mut offset)? as usize;
            if word_count > 16 {
                return None;
            }
            let end = offset.checked_add(word_count.checked_mul(8)?)?;
            packet.get(offset..end)?;
            offset = end;
        }
        ChunkFormat::V1_18 | ChunkFormat::Modern => {}
    }
    let surface = if packet.get(offset) == Some(&10) {
        nbt_world_surface(packet, &mut offset)?
    } else {
        // 1.21.5+: varint count, then per heightmap a varint type and a long array.
        let mut surface = None;
        for _ in 0..read_varint(packet, &mut offset)?.min(16) {
            let kind = read_varint(packet, &mut offset)?;
            let count = read_varint(packet, &mut offset)? as usize;
            let bytes = packet.get(offset..offset.checked_add(count.checked_mul(8)?)?)?;
            offset += count * 8;
            if kind == WORLD_SURFACE_TYPE {
                surface = Some(bytes);
            }
        }
        surface?
    };
    let count = surface.len() / 8;
    let bits = (1..=16).find(|bits| 256usize.div_ceil(64 / bits) == count)?;
    let per_word = 64 / bits;
    let mask = (1u64 << bits) - 1;
    let mut heights = [0i16; 256];
    for (index, height) in heights.iter_mut().enumerate() {
        let start = index / per_word * 8;
        let word = u64::from_be_bytes(surface.get(start..start + 8)?.try_into().ok()?);
        let raw = (word >> ((index % per_word) * bits)) & mask;
        // The heightmap stores the first air block above the column, relative to min_y.
        *height = if raw == 0 {
            i16::MIN
        } else {
            (raw as i32 + min_y - 1) as i16
        };
    }
    Some(SurfaceChunk { x, z, heights })
}

/// `Heightmap.Types.WORLD_SURFACE` in the 1.21.5+ packet encoding.
const WORLD_SURFACE_TYPE: u32 = 1;

/// The `WORLD_SURFACE` long array from an NBT heightmap compound (before 1.21.5).
fn nbt_world_surface<'a>(packet: &'a [u8], offset: &mut usize) -> Option<&'a [u8]> {
    *offset += 1; // unnamed NBT compound
    // 1.20.1 includes an empty root name; newer network NBT omits it.
    if packet.get(*offset..*offset + 2) == Some(&[0, 0][..]) {
        *offset += 2;
    }
    loop {
        let tag = *packet.get(*offset)?;
        *offset += 1;
        if tag != 12 {
            return None; // end of compound, or not a long array
        }
        let name_len = u16::from_be_bytes(packet.get(*offset..*offset + 2)?.try_into().ok()?) as usize;
        *offset += 2;
        let name = packet.get(*offset..*offset + name_len)?;
        *offset += name_len;
        let count = read_i32(packet, offset)?;
        if !(1..=1024).contains(&count) {
            return None;
        }
        let bytes = packet.get(*offset..*offset + count as usize * 8)?;
        *offset += count as usize * 8;
        if name == b"WORLD_SURFACE" {
            return Some(bytes);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bundled_palette_matches_vanilla_ids() {
        let palette = BlockPalette::vanilla_1_20_1();
        assert_eq!(palette.block_name(0), Some("minecraft:air"));
        assert_eq!(palette.block_name(1), Some("minecraft:stone"));
        assert_eq!(palette.block_name(9), Some("minecraft:grass_block"));
        assert_eq!(palette.kind(9), SurfaceKind::Solid);
        assert_eq!(palette.entry(9)[..3], [0x7f, 0xb2, 0x38]);
        assert_eq!(palette.block_name(80), Some("minecraft:water"));
        assert_eq!(palette.kind(80), SurfaceKind::Water);
    }

    #[test]
    fn newer_versions_borrow_colours_by_block_name() {
        let base = BlockPalette::vanilla_1_20_1();
        let p = BlockPalette::for_protocol(767).unwrap(); // 1.21.1
        assert_eq!(p.block_name(0), Some("minecraft:air"));
        assert_eq!(p.kind(0), SurfaceKind::Invisible);
        for name in ["minecraft:grass_block", "minecraft:water", "minecraft:oak_log", "minecraft:white_concrete"] {
            let old = (0..base.len() as u32).find(|&i| base.block_name(i) == Some(name)).unwrap();
            let new = (0..p.len() as u32).find(|&i| p.block_name(i) == Some(name)).unwrap();
            assert_eq!(p.entry(new), base.entry(old), "{name}");
        }
        let id = |n: &str| (0..p.len() as u32).find(|&i| p.block_name(i) == Some(n)).unwrap();
        let tuff = (0..base.len() as u32).find(|&i| base.block_name(i) == Some("minecraft:tuff")).unwrap();
        assert_eq!(p.entry(id("minecraft:tuff_bricks"))[..3], base.entry(tuff)[..3]);
        assert_eq!(p.kind(id("minecraft:short_grass")), SurfaceKind::Decoration);
        assert_eq!(p.kind(id("minecraft:crafter")), SurfaceKind::Solid);
        for protocol in 764..=778 {
            assert!(BlockPalette::for_protocol(protocol).is_some_and(|p| p.len() > 24_000), "protocol {protocol}");
        }
        // Spot-check newly added blocks in 26.2 (776), 26.3 (777), and 26.4 (778)
        let p776 = BlockPalette::for_protocol(776).unwrap();
        assert_eq!(p776.len(), 32_366);
        assert!((0..p776.len() as u32).any(|i| p776.block_name(i) == Some("minecraft:sulfur")));
        let p777 = BlockPalette::for_protocol(777).unwrap();
        assert_eq!(p777.len(), 35_723);
        let sapling = (0..p777.len() as u32).find(|&i| p777.block_name(i) == Some("minecraft:poplar_sapling")).unwrap();
        assert_eq!(p777.kind(sapling), SurfaceKind::Decoration);
        let p778 = BlockPalette::for_protocol(778).unwrap();
        assert_eq!(p778.len(), 37_840);
        assert!((0..p778.len() as u32).any(|i| p778.block_name(i) == Some("minecraft:snow_bricks")));
    }

    #[test]
    fn parses_named_and_unnamed_heightmap_roots() {
        for named in [false, true] {
            let mut packet = vec![0x27];
            packet.extend(3i32.to_be_bytes());
            packet.extend((-1i32).to_be_bytes());
            packet.push(10);
            if named {
                packet.extend([0, 0]);
            }
            packet.push(12);
            packet.extend(13u16.to_be_bytes());
            packet.extend(b"WORLD_SURFACE");
            packet.extend(37i32.to_be_bytes());
            packet.extend(70u64.to_be_bytes());
            packet.extend(vec![0; 36 * 8]);
            let chunk = parse_chunk_surface(&packet).unwrap();
            assert_eq!((chunk.x, chunk.z), (3, -1));
            assert_eq!(chunk.heights[0], 5);
            assert_eq!(chunk.heights[1], i16::MIN);
        }
    }

    #[test]
    fn parses_1_21_5_varint_heightmaps() {
        let mut packet = vec![0x2d];
        packet.extend(2i32.to_be_bytes());
        packet.extend((-1i32).to_be_bytes());
        packet.extend([2, 4, 37]); // MOTION_BLOCKING first, all zero
        packet.extend(vec![0; 37 * 8]);
        packet.extend([1, 37]); // then WORLD_SURFACE: first column at raw 129 (Y 64)
        let mut words = vec![0u8; 37 * 8];
        words[6..8].copy_from_slice(&129u16.to_be_bytes());
        packet.extend(words);
        let chunk = parse_chunk_surface(&packet).unwrap();
        assert_eq!((chunk.x, chunk.z), (2, -1));
        assert_eq!(chunk.heights[0], 64);
        assert_eq!(chunk.heights[1], i16::MIN);
    }
}

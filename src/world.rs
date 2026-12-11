//! Decode paletted block-state sections from modern Minecraft chunk packets.
//! State IDs are preserved as numeric protocol IDs until a version-specific
//! registry mapping is supplied.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::protocol::{
    ChunkFormat, ProtocolSpec, parse_legacy_login_dimensions, parse_respawn_bounds,
};
use crate::{Metadata, ReplayArchive, ReplayError, Result, read_optional_entry};

pub const SECTION_SIZE: usize = 16 * 16 * 16;

static NEXT_CHUNK_REVISION: AtomicU64 = AtomicU64::new(1);

fn next_chunk_revision() -> u64 {
    NEXT_CHUNK_REVISION.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug, Clone)]
pub struct BlockChunk {
    pub x: i32,
    pub z: i32,
    /// Section zero starts at `min_y`; section entries are indexed Y, Z, X.
    /// A section holding a single entry is uniform (all 4096 blocks share that state).
    pub min_y: i32,
    pub sections: Vec<Vec<u32>>,
    /// Process-wide unique stamp of this chunk's contents. A new value is taken on every
    /// change, so equal revisions mean equal blocks (cache key for derived data).
    pub revision: u64,
}

impl PartialEq for BlockChunk {
    fn eq(&self, other: &Self) -> bool {
        self.x == other.x
            && self.z == other.z
            && self.min_y == other.min_y
            && self.sections == other.sections
    }
}

impl Eq for BlockChunk {}

impl BlockChunk {
    pub fn new(x: i32, z: i32, min_y: i32, sections: Vec<Vec<u32>>) -> Self {
        let sections = sections.into_iter().map(compact_section).collect();
        Self { x, z, min_y, sections, revision: next_chunk_revision() }
    }

    pub fn state_at(&self, x: u8, y: i32, z: u8) -> Option<u32> {
        if x >= 16 || z >= 16 || y < self.min_y {
            return None;
        }
        let relative = (y - self.min_y) as usize;
        let section = self.sections.get(relative / 16)?;
        if let [uniform] = section.as_slice() {
            return Some(*uniform);
        }
        section
            .get((relative % 16) * 256 + z as usize * 16 + x as usize)
            .copied()
    }

    /// The single state filling section `index`, if the section is uniform.
    pub fn uniform_section(&self, index: usize) -> Option<u32> {
        match self.sections.get(index)?.as_slice() {
            [uniform] => Some(*uniform),
            _ => None,
        }
    }

    pub fn non_air_count(&self) -> usize {
        self.sections
            .iter()
            .map(|section| match section.as_slice() {
                [0] => 0,
                [_] => SECTION_SIZE,
                blocks => blocks.iter().filter(|&&state| state != 0).count(),
            })
            .sum()
    }
}

/// Stores a section whose blocks are all the same state as one entry.
fn compact_section(section: Vec<u32>) -> Vec<u32> {
    match section.first() {
        Some(&first) if section.len() > 1 && section.iter().all(|&s| s == first) => vec![first],
        _ => section,
    }
}

#[derive(Debug, Default, Clone)]
pub struct BlockWorld {
    /// Chunks are shared between cursor checkpoints and copied only when changed.
    pub chunks: BTreeMap<(i32, i32), Arc<BlockChunk>>,
    /// Changes whenever exported block geometry can differ.
    pub mesh_revision: u64,
    pub applied_single_updates: u64,
    pub applied_multi_updates: u64,
    pub unloaded_chunks: u64,
    pub world_age: Option<i64>,
    pub day_time: Option<i64>,
    /// Dimension build-height bounds from `login`/`respawn` NBT (for pre-1.20 protocols).
    current_bounds: Option<(i32, i32)>,
}

#[derive(Clone, Copy)]
struct PacketIds {
    chunk: u32,
    chunk_format: ChunkFormat,
    single: u32,
    multi: u32,
    multi_has_trust_edges: bool,
    unload: u32,
    time: u32,
    login: u32,
    respawn: u32,
    unload_z_first: bool,
    time_has_tick_bool: bool,
    world_clocks: bool,
    default_min_y: i32,
    default_height: i32,
    protocol: u32,
    spec: ProtocolSpec,
}

enum WorldEventKind {
    Chunk(Vec<u8>),
    CachedChunk(usize),
    Packet(Vec<u8>),
    SetBounds { min_y: i32, height: i32 },
    Reset { bounds: Option<(i32, i32)> },
}

struct TimedWorldEvent {
    time_ms: u64,
    kind: WorldEventKind,
}

/// Indexed packet events for repeated preview seeks and frame rendering.
pub struct WorldTimeline {
    events: Vec<TimedWorldEvent>,
    cache: Vec<Option<Vec<u8>>>,
    ids: PacketIds,
}

pub struct WorldCursor<'a> {
    timeline: &'a WorldTimeline,
    state: CursorState,
}

/// Self-contained world timeline cursor for long-lived sessions.
pub struct OwnedWorldCursor {
    timeline: WorldTimeline,
    state: CursorState,
}

/// Snapshot spacing while replaying forward. Snapshots share unchanged chunks, so
/// they cost roughly the chunks that changed in between.
const CHECKPOINT_SPACING_MS: u64 = 5_000;

#[derive(Default)]
struct CursorState {
    world: BlockWorld,
    next_event: usize,
    time_ms: u64,
    /// World state containing every event at or before the key time.
    checkpoints: BTreeMap<u64, (usize, BlockWorld)>,
}

impl CursorState {
    fn seek(&mut self, timeline: &WorldTimeline, time_ms: u64) -> &BlockWorld {
        let restore = self
            .checkpoints
            .range(..=time_ms)
            .next_back()
            .filter(|(at, _)| time_ms < self.time_ms || **at > self.time_ms)
            .map(|(at, (next, world))| (*at, *next, world.clone()));
        if let Some((at, next_event, world)) = restore {
            self.world = world;
            self.next_event = next_event;
            self.time_ms = at;
        } else if time_ms < self.time_ms {
            self.world = BlockWorld::default();
            self.next_event = 0;
        }
        let mut last_checkpoint = self
            .checkpoints
            .range(..=self.time_ms)
            .next_back()
            .map(|(at, _)| *at);
        while let Some(event) = timeline.events.get(self.next_event) {
            if event.time_ms > time_ms {
                break;
            }
            // Everything before this event is applied: a valid snapshot for the time just before it.
            if event.time_ms > 0 {
                let snapshot_at = event.time_ms - 1;
                if last_checkpoint.is_none_or(|at| snapshot_at >= at + CHECKPOINT_SPACING_MS)
                    && snapshot_at >= CHECKPOINT_SPACING_MS
                {
                    let next_known = self.checkpoints.range(snapshot_at..).next().map(|(at, _)| *at);
                    if next_known.is_none_or(|at| at >= snapshot_at + CHECKPOINT_SPACING_MS) {
                        self.checkpoints
                            .insert(snapshot_at, (self.next_event, self.world.clone()));
                    }
                    last_checkpoint = Some(snapshot_at);
                }
            }
            match &event.kind {
                WorldEventKind::SetBounds { min_y, height } => {
                    self.world.current_bounds = Some((*min_y, *height));
                }
                WorldEventKind::Reset { bounds } => {
                    let next_revision = self.world.mesh_revision.saturating_add(1);
                    let next_bounds = bounds.or(self.world.current_bounds);
                    self.world = BlockWorld::default();
                    self.world.mesh_revision = next_revision;
                    self.world.current_bounds = next_bounds;
                }
                WorldEventKind::Chunk(packet) => self.world.insert_packet_chunk(packet, timeline.ids),
                WorldEventKind::CachedChunk(index) => {
                    if let Some(Some(packet)) = timeline.cache.get(*index) {
                        self.world.insert_packet_chunk(packet, timeline.ids);
                    }
                }
                WorldEventKind::Packet(packet) => self.world.apply_world_packet(packet, timeline.ids),
            }
            self.next_event += 1;
        }
        self.time_ms = time_ms;
        &self.world
    }
}

impl WorldTimeline {
    pub fn from_archive(
        archive: &ReplayArchive,
        center: Option<(i32, i32)>,
        radius: i32,
    ) -> Result<Self> {
        if radius < 0 {
            return Err(ReplayError::Invalid("negative chunk radius"));
        }
        let ids = PacketIds::for_archive(archive)?;
        let mut events = Vec::new();
        let mut cache = Vec::new();
        match archive.metadata() {
            Metadata::Flashback(_) => {
                let center = center.unwrap_or((0, 0));
                for cache_index in 0.. {
                    let name = format!("level_chunk_caches/{cache_index}");
                    let Some(bytes) = read_optional_entry(&archive.path, &name, 512 * 1024 * 1024)?
                    else {
                        break;
                    };
                    let mut at = 0;
                    while at < bytes.len() {
                        let size = read_i32(&bytes, &mut at)
                            .ok_or(ReplayError::Invalid("truncated chunk cache"))?;
                        if size < 0 {
                            return Err(ReplayError::Invalid("negative chunk cache packet size"));
                        }
                        let end = at
                            .checked_add(size as usize)
                            .filter(|&end| end <= bytes.len())
                            .ok_or(ReplayError::Invalid("truncated chunk cache packet"))?;
                        let packet = &bytes[at..end];
                        cache.push(
                            chunk_coords(packet, ids.chunk)
                                .filter(|&(x, z)| nearby((x, z), center, radius))
                                .map(|_| packet.to_vec()),
                        );
                        at = end;
                    }
                }
                for segment in archive.flashback_segments().unwrap() {
                    if segment.force_play_snapshot && segment.start_tick > 0 {
                        events.push(TimedWorldEvent {
                            time_ms: segment.start_tick * 50,
                            kind: WorldEventKind::Reset { bounds: None },
                        });
                    }
                    archive.for_each_flashback_action(segment.entry_name, |action| {
                        let time_ms = action.tick.saturating_mul(50);
                        if action.name == "flashback:action/level_chunk_cached" {
                            let mut at = 0;
                            if let Some(index) = read_varint(&action.bytes, &mut at) {
                                if cache.get(index as usize).is_some_and(Option::is_some) {
                                    events.push(TimedWorldEvent {
                                        time_ms,
                                        kind: WorldEventKind::CachedChunk(index as usize),
                                    });
                                }
                            }
                        } else if action.name == "flashback:action/game_packet" {
                            let mut at = 0;
                            if read_varint(&action.bytes, &mut at).is_some_and(|id| {
                                id == ids.single
                                    || id == ids.multi
                                    || id == ids.unload
                                    || id == ids.time
                            }) {
                                events.push(TimedWorldEvent {
                                    time_ms,
                                    kind: WorldEventKind::Packet(action.bytes),
                                });
                            }
                        }
                        Ok(())
                    })?;
                }
            }
            Metadata::ReplayMod(_) => {
                let mut center = center;
                let mut codec_bounds: BTreeMap<String, (i32, i32)> = BTreeMap::new();
                archive.for_each_replay_mod_play_packet(|packet| {
                    if ids.protocol < 763 && packet.id == ids.login {
                        let mut at = 0;
                        if read_varint(&packet.bytes, &mut at).is_some()
                            && let Some(info) =
                                parse_legacy_login_dimensions(&packet.bytes[at..], &ids.spec)
                        {
                            if !info.codec_bounds.is_empty() {
                                codec_bounds = info.codec_bounds;
                            }
                            if let Some((min_y, height)) = info.current_bounds {
                                events.push(TimedWorldEvent {
                                    time_ms: packet.time_ms as u64,
                                    kind: WorldEventKind::SetBounds { min_y, height },
                                });
                            }
                        }
                    } else if packet.id == ids.chunk {
                        if let Some(coords) = chunk_coords(&packet.bytes, ids.chunk) {
                            let origin = *center.get_or_insert(coords);
                            if nearby(coords, origin, radius) {
                                events.push(TimedWorldEvent {
                                    time_ms: packet.time_ms as u64,
                                    kind: WorldEventKind::Chunk(packet.bytes),
                                });
                            }
                        }
                    } else if packet.id == ids.respawn {
                        // The client drops its level on respawn; the server resends chunks.
                        let bounds = if ids.protocol < 763 {
                            let mut at = 0;
                            read_varint(&packet.bytes, &mut at).and_then(|_| {
                                parse_respawn_bounds(
                                    &packet.bytes[at..],
                                    &ids.spec,
                                    &codec_bounds,
                                )
                            })
                        } else {
                            None
                        };
                        events.push(TimedWorldEvent {
                            time_ms: packet.time_ms as u64,
                            kind: WorldEventKind::Reset { bounds },
                        });
                    } else if packet.id == ids.single
                        || packet.id == ids.multi
                        || packet.id == ids.unload
                        || packet.id == ids.time
                    {
                        events.push(TimedWorldEvent {
                            time_ms: packet.time_ms as u64,
                            kind: WorldEventKind::Packet(packet.bytes),
                        });
                    }
                    Ok(())
                })?;
            }
        }
        // Stable: same-time events keep packet order (a respawn before its chunks).
        events.sort_by_key(|event| event.time_ms);
        Ok(Self { events, cache, ids })
    }

    pub fn cursor(&self) -> WorldCursor<'_> {
        WorldCursor { timeline: self, state: CursorState::default() }
    }

    pub fn into_owned_cursor(self) -> OwnedWorldCursor {
        OwnedWorldCursor { timeline: self, state: CursorState::default() }
    }

    pub fn event_count(&self) -> usize {
        self.events.len()
    }

    /// Earliest time at which an included chunk can exist in this region.
    pub fn first_chunk_time_ms(&self) -> Option<u64> {
        self.events.iter().find_map(|event| match event.kind {
            WorldEventKind::Chunk(_) | WorldEventKind::CachedChunk(_) => Some(event.time_ms),
            _ => None,
        })
    }
}

impl WorldCursor<'_> {
    pub fn seek_ms(&mut self, time_ms: u64) -> &BlockWorld {
        self.state.seek(self.timeline, time_ms)
    }
}

impl OwnedWorldCursor {
    pub fn timeline(&self) -> &WorldTimeline {
        &self.timeline
    }

    pub fn seek_ms(&mut self, time_ms: u64) -> &BlockWorld {
        self.state.seek(&self.timeline, time_ms)
    }

    /// The world at the last seek.
    pub fn world(&self) -> &BlockWorld {
        &self.state.world
    }

    pub fn time_ms(&self) -> u64 {
        self.state.time_ms
    }
}

fn nearby(coords: (i32, i32), center: (i32, i32), radius: i32) -> bool {
    (coords.0 as i64 - center.0 as i64).abs() <= radius as i64
        && (coords.1 as i64 - center.1 as i64).abs() <= radius as i64
}

fn chunk_coords(packet: &[u8], chunk_id: u32) -> Option<(i32, i32)> {
    let mut at = 0;
    if read_varint(packet, &mut at)? != chunk_id {
        return None;
    }
    Some((read_i32(packet, &mut at)?, read_i32(packet, &mut at)?))
}

impl PacketIds {
    fn for_archive(archive: &ReplayArchive) -> Result<Self> {
        Ok(Self::for_archive_spec(&ProtocolSpec::for_archive(archive)?))
    }

    fn for_archive_spec(spec: &ProtocolSpec) -> Self {
        Self {
            chunk: spec.chunk,
            chunk_format: spec.chunk_format,
            single: spec.single_block,
            multi: spec.multi_block,
            multi_has_trust_edges: spec.multi_block_has_trust_edges,
            unload: spec.unload_chunk,
            time: spec.update_time,
            login: spec.login,
            respawn: spec.respawn,
            unload_z_first: spec.unload_z_first,
            time_has_tick_bool: spec.time_has_tick_bool,
            world_clocks: spec.world_clocks,
            default_min_y: spec.default_min_y,
            default_height: spec.default_height,
            protocol: spec.protocol,
            spec: *spec,
        }
    }
}

impl BlockWorld {
    fn insert_chunk(&mut self, chunk: BlockChunk) {
        let key = (chunk.x, chunk.z);
        if self.chunks.get(&key).map(|c| c.as_ref()) != Some(&chunk) {
            self.chunks.insert(key, Arc::new(chunk));
            self.mesh_revision = self.mesh_revision.saturating_add(1);
        }
    }

    fn insert_packet_chunk(&mut self, packet: &[u8], ids: PacketIds) {
        let (min_y, height) = self
            .current_bounds
            .unwrap_or((ids.default_min_y, ids.default_height));
        let explicit_bounds = self.current_bounds.is_some();
        let Some(decoded) = decode_chunk_packet_for_format(
            packet,
            min_y,
            height,
            ids.chunk_format,
            explicit_bounds,
        ) else {
            return;
        };
        if !decoded.full_chunk
            && let Some(mask) = decoded.section_mask
            && let Some(existing) = self.chunks.get_mut(&(decoded.chunk.x, decoded.chunk.z))
        {
            let mut changed = false;
            let target = Arc::make_mut(existing);
            if target.sections.len() < decoded.chunk.sections.len() {
                target.sections.resize(decoded.chunk.sections.len(), vec![0]);
            }
            for (idx, present) in mask.into_iter().enumerate() {
                if present
                    && let Some(sec) = decoded.chunk.sections.get(idx)
                    && target.sections.get(idx) != Some(sec)
                {
                    target.sections[idx] = sec.clone();
                    changed = true;
                }
            }
            if changed {
                target.revision = next_chunk_revision();
                self.mesh_revision = self.mesh_revision.saturating_add(1);
            }
            return;
        }
        self.insert_chunk(decoded.chunk);
    }

    pub fn lighting_phase(&self) -> Option<&'static str> {
        let time = self.day_time?.unsigned_abs() % 24_000;
        Some(match time {
            0..=1_000 | 12_000..=13_999 | 23_000..=23_999 => "sunset",
            14_000..=22_999 => "night",
            _ => "day",
        })
    }

    fn set_state(&mut self, x: i32, y: i32, z: i32, state: u32) -> bool {
        let Some(chunk) = self.chunks.get_mut(&(x.div_euclid(16), z.div_euclid(16))) else {
            return false;
        };
        let relative_y = y - chunk.min_y;
        if relative_y < 0 {
            return false;
        }
        let Some(section) = chunk.sections.get(relative_y as usize / 16) else {
            return false;
        };
        let index = (relative_y as usize % 16) * 256
            + z.rem_euclid(16) as usize * 16
            + x.rem_euclid(16) as usize;
        let current = if let [uniform] = section.as_slice() { *uniform } else { section[index] };
        if current != state {
            let chunk = Arc::make_mut(chunk);
            let section = &mut chunk.sections[relative_y as usize / 16];
            if section.len() == 1 {
                *section = vec![current; SECTION_SIZE];
            }
            section[index] = state;
            chunk.revision = next_chunk_revision();
            self.mesh_revision = self.mesh_revision.saturating_add(1);
        }
        true
    }

    fn apply_world_packet(&mut self, packet: &[u8], ids: PacketIds) {
        let mut at = 0;
        let Some(id) = read_varint(packet, &mut at) else {
            return;
        };
        match id {
            id if id == ids.time && ids.world_clocks => {
                // 26.1+: age, then the clocks that changed: [varint id, varlong total ticks,
                // f32 partial tick, f32 rate]. The dimension's day clock comes first.
                let Some(age) = read_i64(packet, &mut at) else {
                    return;
                };
                let Some(count) = read_varint(packet, &mut at) else {
                    return;
                };
                let mut day_time = None;
                for _ in 0..count {
                    let (Some(_id), Some(ticks)) = (read_varint(packet, &mut at), read_varlong(packet, &mut at)) else {
                        return;
                    };
                    if packet.get(at..at + 8).is_none() {
                        return;
                    }
                    at += 8;
                    day_time.get_or_insert(ticks as i64);
                }
                if at != packet.len() {
                    return;
                }
                self.world_age = Some(age);
                if day_time.is_some() {
                    self.day_time = day_time;
                }
            }
            id if id == ids.time => {
                let Some(age) = read_i64(packet, &mut at) else {
                    return;
                };
                let Some(day_time) = read_i64(packet, &mut at) else {
                    return;
                };
                if ids.time_has_tick_bool && at + 1 == packet.len() {
                    at += 1;
                }
                if at != packet.len() {
                    return;
                }
                self.world_age = Some(age);
                self.day_time = Some(day_time);
            }
            id if id == ids.single => {
                let Some(position) = read_i64(packet, &mut at) else {
                    return;
                };
                let Some(state) = read_varint(packet, &mut at) else {
                    return;
                };
                if at != packet.len() {
                    return;
                }
                let x = (position >> 38) as i32;
                let z = (position << 26 >> 38) as i32;
                let y = (position << 52 >> 52) as i32;
                if self.set_state(x, y, z, state) {
                    self.applied_single_updates += 1;
                }
            }
            id if id == ids.multi => {
                let Some(section_pos) = read_i64(packet, &mut at) else {
                    return;
                };
                if ids.multi_has_trust_edges {
                    let Some(&flag) = packet.get(at) else {
                        return;
                    };
                    if flag > 1 {
                        return;
                    }
                    at += 1;
                }
                let Some(count) = read_varint(packet, &mut at) else {
                    return;
                };
                if count > 4096 {
                    return;
                }
                let section_x = (section_pos >> 42) as i32;
                let section_z = (section_pos << 22 >> 42) as i32;
                let section_y = (section_pos << 44 >> 44) as i32;
                let mut updates = Vec::with_capacity(count as usize);
                for _ in 0..count {
                    let Some(value) = read_varlong(packet, &mut at) else {
                        return;
                    };
                    let state = (value >> 12) as u32;
                    let x = section_x * 16 + ((value >> 8) & 15) as i32;
                    let z = section_z * 16 + ((value >> 4) & 15) as i32;
                    let y = section_y * 16 + (value & 15) as i32;
                    updates.push((x, y, z, state));
                }
                if at != packet.len() {
                    return;
                }
                for (x, y, z, state) in updates {
                    if self.set_state(x, y, z, state) {
                        self.applied_multi_updates += 1;
                    }
                }
            }
            id if id == ids.unload => {
                let Some(first) = read_i32(packet, &mut at) else {
                    return;
                };
                let Some(second) = read_i32(packet, &mut at) else {
                    return;
                };
                if at != packet.len() {
                    return;
                }
                let key = if ids.unload_z_first {
                    (second, first)
                } else {
                    (first, second)
                };
                if self.chunks.remove(&key).is_some() {
                    self.unloaded_chunks += 1;
                    self.mesh_revision = self.mesh_revision.saturating_add(1);
                }
            }
            _ => {}
        }
    }

    pub fn from_flashback_at_tick(archive: &ReplayArchive, tick: u64, radius: i32) -> Result<Self> {
        Self::from_flashback_at_tick_centered(archive, tick, (0, 0), radius)
    }

    pub fn from_flashback_at_tick_centered(
        archive: &ReplayArchive,
        tick: u64,
        center: (i32, i32),
        radius: i32,
    ) -> Result<Self> {
        if !matches!(archive.metadata(), Metadata::Flashback(_)) {
            return Err(ReplayError::Invalid("expected Flashback recording"));
        }
        let ids = PacketIds::for_archive(archive)?;
        let mut cache = Vec::new();
        for cache_index in 0.. {
            let name = format!("level_chunk_caches/{cache_index}");
            let Some(bytes) = read_optional_entry(&archive.path, &name, 512 * 1024 * 1024)? else {
                break;
            };
            let mut at = 0;
            while at < bytes.len() {
                let size = read_i32(&bytes, &mut at)
                    .ok_or(ReplayError::Invalid("truncated chunk cache"))?;
                if size < 0 {
                    return Err(ReplayError::Invalid("negative chunk cache packet size"));
                }
                let end = at
                    .checked_add(size as usize)
                    .filter(|&end| end <= bytes.len())
                    .ok_or(ReplayError::Invalid("truncated chunk cache packet"))?;
                let packet = &bytes[at..end];
                let mut coord_at = 0;
                let nearby = read_varint(packet, &mut coord_at).is_some()
                    && read_i32(packet, &mut coord_at)
                        .is_some_and(|x| (x as i64 - center.0 as i64).abs() <= radius as i64)
                    && read_i32(packet, &mut coord_at)
                        .is_some_and(|z| (z as i64 - center.1 as i64).abs() <= radius as i64);
                cache.push(if nearby {
                    decode_chunk_packet(
                        packet,
                        ids.default_min_y,
                        ids.chunk_format == ChunkFormat::Modern,
                    )
                } else {
                    None
                });
                at = end;
            }
        }
        let mut world = Self::default();
        for segment in archive.flashback_segments().unwrap() {
            if segment.start_tick > tick {
                break;
            }
            archive.for_each_flashback_action(segment.entry_name, |action| {
                if action.tick > tick {
                    return Ok(());
                }
                if action.name == "flashback:action/game_packet" {
                    world.apply_world_packet(&action.bytes, ids);
                } else if action.name == "flashback:action/level_chunk_cached" {
                    let mut at = 0;
                    let index = read_varint(&action.bytes, &mut at)
                        .ok_or(ReplayError::Invalid("invalid chunk cache reference"))?
                        as usize;
                    if let Some(Some(chunk)) = cache.get(index) {
                        if (chunk.x as i64 - center.0 as i64).abs() <= radius as i64
                            && (chunk.z as i64 - center.1 as i64).abs() <= radius as i64
                        {
                            world.chunks.insert((chunk.x, chunk.z), Arc::new(chunk.clone()));
                        }
                    }
                }
                Ok(())
            })?;
        }
        Ok(world)
    }

    pub fn from_replay_mod_at_ms(
        archive: &ReplayArchive,
        time_ms: u32,
        radius: i32,
    ) -> Result<Self> {
        if !matches!(archive.metadata(), Metadata::ReplayMod(_)) {
            return Err(ReplayError::Invalid("expected Replay Mod recording"));
        }
        let ids = PacketIds::for_archive(archive)?;
        let mut world = Self::default();
        let mut center = None;
        let mut codec_bounds: BTreeMap<String, (i32, i32)> = BTreeMap::new();
        archive.for_each_replay_mod_play_packet(|packet| {
            if packet.time_ms <= time_ms {
                if ids.protocol < 763 && packet.id == ids.login {
                    let mut at = 0;
                    if read_varint(&packet.bytes, &mut at).is_some()
                        && let Some(info) =
                            parse_legacy_login_dimensions(&packet.bytes[at..], &ids.spec)
                    {
                        if !info.codec_bounds.is_empty() {
                            codec_bounds = info.codec_bounds;
                        }
                        if let Some(bounds) = info.current_bounds {
                            world.current_bounds = Some(bounds);
                        }
                    }
                } else if ids.protocol < 763 && packet.id == ids.respawn {
                    let mut at = 0;
                    let bounds = read_varint(&packet.bytes, &mut at)
                        .and_then(|_| {
                            parse_respawn_bounds(&packet.bytes[at..], &ids.spec, &codec_bounds)
                        })
                        .or(world.current_bounds);
                    world = Self::default();
                    world.current_bounds = bounds;
                } else if packet.id == ids.chunk {
                    if let Some(coords) = chunk_coords(&packet.bytes, ids.chunk) {
                        let origin = *center.get_or_insert(coords);
                        if nearby(coords, origin, radius) {
                            world.insert_packet_chunk(&packet.bytes, ids);
                        }
                    }
                } else {
                    world.apply_world_packet(&packet.bytes, ids);
                }
            }
            Ok(())
        })?;
        Ok(world)
    }

    pub fn state_at(&self, x: i32, y: i32, z: i32) -> Option<u32> {
        let chunk = self.chunks.get(&(x.div_euclid(16), z.div_euclid(16)))?;
        chunk.state_at(x.rem_euclid(16) as u8, y, z.rem_euclid(16) as u8)
    }

    pub fn non_air_count(&self) -> usize {
        self.chunks.values().map(|chunk| chunk.non_air_count()).sum()
    }
}

struct DecodedChunkPacket {
    chunk: BlockChunk,
    full_chunk: bool,
    section_mask: Option<Vec<bool>>,
}

/// Returns None for non-chunk packets or malformed chunk section data.
/// Decodes a level-chunk-with-light packet's block states. `modern_sections` selects the
/// 1.21.5+ section layout (packed arrays without a length; a fluid count after the block
/// count where present); the heightmap format is recognised on its own.
pub fn decode_chunk_packet(packet: &[u8], min_y: i32, modern_sections: bool) -> Option<BlockChunk> {
    let format = if modern_sections {
        ChunkFormat::Modern
    } else {
        ChunkFormat::V1_18
    };
    decode_chunk_packet_for_format(packet, min_y, 384, format, false).map(|d| d.chunk)
}

fn decode_chunk_packet_for_format(
    packet: &[u8],
    min_y: i32,
    height: i32,
    format: ChunkFormat,
    explicit_bounds: bool,
) -> Option<DecodedChunkPacket> {
    let mut at = 0;
    read_varint(packet, &mut at)?; // versioned packet ID
    let x = read_i32(packet, &mut at)?;
    let z = read_i32(packet, &mut at)?;
    match format {
        ChunkFormat::Pre1_17 => {
            let ground_up = *packet.get(at)?;
            if ground_up > 1 {
                return None;
            }
            at += 1;
            let bit_mask = read_varint(packet, &mut at)?;
            skip_heightmaps(packet, &mut at)?;
            if ground_up == 1 {
                let biomes_len = read_varint(packet, &mut at)? as usize;
                if biomes_len > 65_536 {
                    return None;
                }
                for _ in 0..biomes_len {
                    read_varint(packet, &mut at)?;
                }
            }
            let section_len = read_varint(packet, &mut at)? as usize;
            if section_len > 16 * 1024 * 1024 {
                return None;
            }
            let section_end = at.checked_add(section_len)?;
            let data = packet.get(at..section_end)?;
            let section_count = (height / 16).clamp(16, 64) as usize;
            let mask: Vec<bool> = (0..section_count)
                .map(|i| i < 32 && ((bit_mask >> i) & 1) != 0)
                .collect();
            let sections = decode_sparse_sections_1_16(data, &mask)?;
            Some(DecodedChunkPacket {
                chunk: BlockChunk::new(x, z, min_y, sections),
                full_chunk: ground_up == 1,
                section_mask: Some(mask),
            })
        }
        ChunkFormat::V1_17 => {
            let word_count = read_varint(packet, &mut at)? as usize;
            if word_count > 16 {
                return None;
            }
            let mut words = Vec::with_capacity(word_count);
            for _ in 0..word_count {
                words.push(read_i64(packet, &mut at)? as u64);
            }
            skip_heightmaps(packet, &mut at)?;
            let biomes_len = read_varint(packet, &mut at)? as usize;
            if biomes_len > 65_536 {
                return None;
            }
            for _ in 0..biomes_len {
                read_varint(packet, &mut at)?;
            }
            let section_len = read_varint(packet, &mut at)? as usize;
            if section_len > 16 * 1024 * 1024 {
                return None;
            }
            let section_end = at.checked_add(section_len)?;
            let data = packet.get(at..section_end)?;
            let highest_bit = words
                .iter()
                .enumerate()
                .rev()
                .find_map(|(wi, &w)| (w != 0).then(|| wi * 64 + (63 - w.leading_zeros() as usize) + 1))
                .unwrap_or(0);
            let section_count = ((height / 16).max(1) as usize).max(highest_bit).min(64);
            let mask: Vec<bool> = (0..section_count)
                .map(|i| words.get(i / 64).is_some_and(|w| (w >> (i % 64)) & 1 != 0))
                .collect();
            let sections = decode_sparse_sections_1_16(data, &mask)?;
            Some(DecodedChunkPacket {
                chunk: BlockChunk::new(x, z, min_y, sections),
                full_chunk: true,
                section_mask: None,
            })
        }
        ChunkFormat::V1_18 | ChunkFormat::Modern => {
            skip_heightmaps(packet, &mut at)?;
            let section_len = read_varint(packet, &mut at)? as usize;
            if section_len > 16 * 1024 * 1024 {
                return None;
            }
            let section_end = at.checked_add(section_len)?;
            let data = packet.get(at..section_end)?;
            let sections = if format == ChunkFormat::Modern {
                // 26.1 writes a fluid count; keep the layout without it as a fallback.
                decode_sections(data, true, false).or_else(|| decode_sections(data, false, false))?
            } else {
                decode_sections(data, false, true)?
            };
            let min_y = if !explicit_bounds && sections.len() == 16 {
                0
            } else {
                min_y
            };
            Some(DecodedChunkPacket {
                chunk: BlockChunk::new(x, z, min_y, sections),
                full_chunk: true,
                section_mask: None,
            })
        }
    }
}

/// Decodes sparse 1.16–1.17.1 sections (`ChunkSectionType1_16`): each set bit in `mask`
/// has `non_air: u16` followed by a block-state paletted container (no biomes inside).
fn decode_sparse_sections_1_16(data: &[u8], mask: &[bool]) -> Option<Vec<Vec<u32>>> {
    let mut at = 0usize;
    let mut sections = Vec::with_capacity(mask.len());
    for &present in mask {
        if !present {
            sections.push(vec![0]);
            continue;
        }
        let _non_air = read_u16(data, &mut at)?;
        let blocks = read_paletted_1_16(data, &mut at)?;
        sections.push(blocks);
    }
    (at == data.len()).then_some(sections)
}

/// Decodes a 1.16–1.17.1 `ChunkSectionType1_16` block-state container:
/// `bits > 8` uses global direct palette (15 bits), `bits < 4` clamps to 4,
/// no single-valued `bits == 0` form, and longs are padded per 64-bit word.
fn read_paletted_1_16(bytes: &[u8], at: &mut usize) -> Option<Vec<u32>> {
    let raw_bits = *bytes.get(*at)?;
    *at += 1;
    let (bits, palette) = if raw_bits > 8 {
        (15u8, Vec::new())
    } else {
        let bits = raw_bits.max(4);
        let count = read_varint(bytes, at)? as usize;
        if count == 0 || count > (1usize << bits) {
            return None;
        }
        let mut palette = Vec::with_capacity(count);
        for _ in 0..count {
            palette.push(read_varint(bytes, at)?);
        }
        (bits, palette)
    };
    let long_count = read_varint(bytes, at)? as usize;
    if long_count == 0 {
        return Some(vec![palette.first().copied().unwrap_or(0)]);
    }
    let per_word = 64 / bits as usize;
    let expected_longs = SECTION_SIZE.div_ceil(per_word);
    if long_count != expected_longs {
        return None;
    }
    let mask = (1u64 << bits) - 1;
    let mut out = Vec::with_capacity(SECTION_SIZE);
    for _ in 0..long_count {
        let word = read_i64(bytes, at)? as u64;
        for slot in 0..per_word {
            if out.len() == SECTION_SIZE {
                break;
            }
            let raw = ((word >> (slot * bits as usize)) & mask) as u32;
            let state = if palette.is_empty() {
                raw
            } else {
                *palette.get(raw as usize)?
            };
            out.push(state);
        }
    }
    Some(out)
}

/// The block states of every section, or None unless the layout reads `data` exactly.
fn decode_sections(data: &[u8], fluid_count: bool, length_prefix: bool) -> Option<Vec<Vec<u32>>> {
    let mut at = 0;
    let mut sections = Vec::new();
    while at < data.len() {
        let _non_air = read_u16(data, &mut at)?;
        if fluid_count {
            read_u16(data, &mut at)?;
        }
        let blocks = read_paletted(data, &mut at, 4096, 8, length_prefix)?;
        let _biomes = read_paletted(data, &mut at, 64, 3, length_prefix)?;
        sections.push(blocks);
        if sections.len() > 64 {
            return None;
        }
    }
    (!sections.is_empty() && at == data.len()).then_some(sections)
}

fn skip_heightmaps(bytes: &[u8], at: &mut usize) -> Option<()> {
    if *bytes.get(*at)? != 10 {
        // 1.21.5+: varint count, then per heightmap a varint type and a long array.
        let count = read_varint(bytes, at)?;
        if count > 16 {
            return None;
        }
        for _ in 0..count {
            read_varint(bytes, at)?;
            let longs = read_varint(bytes, at)? as usize;
            if longs > 1024 {
                return None;
            }
            let end = at.checked_add(longs * 8)?;
            bytes.get(*at..end)?;
            *at = end;
        }
        return Some(());
    }
    *at += 1;
    if bytes.get(*at..*at + 2) == Some(&[0, 0][..]) {
        *at += 2;
    }
    loop {
        let kind = *bytes.get(*at)?;
        *at += 1;
        if kind == 0 {
            return Some(());
        }
        if kind != 12 {
            return None;
        }
        let name_len = read_u16(bytes, at)? as usize;
        *at = at.checked_add(name_len)?;
        bytes.get(*at - name_len..*at)?;
        let count = read_i32(bytes, at)?;
        if !(0..=1024).contains(&count) {
            return None;
        }
        let end = at.checked_add(count as usize * 8)?;
        bytes.get(*at..end)?;
        *at = end;
    }
}

fn read_paletted(
    bytes: &[u8],
    at: &mut usize,
    entries: usize,
    max_local_bits: u8,
    length_prefix: bool,
) -> Option<Vec<u32>> {
    let bits = *bytes.get(*at)?;
    *at += 1;
    if bits > 32 {
        return None;
    }
    let palette = if bits == 0 {
        vec![read_varint(bytes, at)?]
    } else if bits <= max_local_bits {
        let count = read_varint(bytes, at)? as usize;
        if count == 0 || count > (1usize << bits) {
            return None;
        }
        let mut palette = Vec::with_capacity(count);
        for _ in 0..count {
            palette.push(read_varint(bytes, at)?);
        }
        palette
    } else {
        Vec::new()
    };
    let expected = if bits == 0 {
        0
    } else {
        entries.div_ceil(64 / bits as usize)
    };
    let longs = if length_prefix { read_varint(bytes, at)? as usize } else { expected };
    if longs != expected {
        return None;
    }
    let start = *at;
    *at = at.checked_add(longs.checked_mul(8)?)?;
    let words = bytes.get(start..*at)?;
    let mut values = Vec::with_capacity(entries);
    for index in 0..entries {
        let id = if bits == 0 {
            palette[0]
        } else {
            let per_word = 64 / bits as usize;
            let offset = index / per_word * 8;
            let word = u64::from_be_bytes(words.get(offset..offset + 8)?.try_into().ok()?);
            let packed =
                ((word >> ((index % per_word) * bits as usize)) & ((1u64 << bits) - 1)) as usize;
            if palette.is_empty() {
                packed as u32
            } else {
                *palette.get(packed)?
            }
        };
        values.push(id);
    }
    Some(values)
}

fn read_u16(bytes: &[u8], at: &mut usize) -> Option<u16> {
    let end = at.checked_add(2)?;
    let value = u16::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}

fn read_i32(bytes: &[u8], at: &mut usize) -> Option<i32> {
    let end = at.checked_add(4)?;
    let value = i32::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}

fn read_i64(bytes: &[u8], at: &mut usize) -> Option<i64> {
    let end = at.checked_add(8)?;
    let value = i64::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}

fn read_varlong(bytes: &[u8], at: &mut usize) -> Option<u64> {
    let mut value = 0u64;
    for index in 0..10 {
        let byte = *bytes.get(*at)?;
        *at += 1;
        if index == 9 && byte > 1 {
            return None;
        }
        value |= ((byte & 0x7f) as u64) << (index * 7);
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn read_varint(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let mut value = 0u32;
    for shift in (0..35).step_by(7) {
        let byte = *bytes.get(*at)?;
        *at += 1;
        value |= ((byte & 0x7f) as u32) << shift;
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identical_chunk_snapshot_preserves_mesh_revision() {
        let chunk = BlockChunk::new(-2, 3, -64, vec![vec![0; SECTION_SIZE]]);
        let mut world = BlockWorld::default();
        world.insert_chunk(chunk.clone());
        assert_eq!(world.mesh_revision, 1);
        world.insert_chunk(chunk.clone());
        assert_eq!(world.mesh_revision, 1);
        let mut sections = vec![vec![0; SECTION_SIZE]];
        sections[0][12] = 5;
        let changed = BlockChunk::new(-2, 3, -64, sections);
        world.insert_chunk(changed);
        assert_eq!(world.mesh_revision, 2);
        world.insert_chunk(chunk);
        assert_eq!(world.mesh_revision, 3);
    }

    #[test]
    fn local_palette_unpacking_uses_y_z_x_order() {
        let mut bytes = vec![4, 2, 0, 42, 0x80, 0x02]; // bits, palette, 256 longs
        bytes.extend(vec![0; 256 * 8]);
        bytes[6 + 8 + 7] = 1; // second word's low entry
        let mut at = 0;
        let values = read_paletted(&bytes, &mut at, 4096, 8, true).unwrap();
        assert_eq!(values[0], 0);
        assert_eq!(values[16], 42);
    }

    #[test]
    fn block_packets_change_and_unload_loaded_chunk() {
        let ids = PacketIds::for_archive_spec(&ProtocolSpec::v1_20_6());
        let mut world = BlockWorld::default();
        world
            .chunks
            .insert((-1, 2), Arc::new(BlockChunk::new(-1, 2, 0, vec![vec![0; SECTION_SIZE]])));
        let revision_before = world.chunks[&(-1, 2)].revision;
        let packed_pos = (((-15i64) & 0x3ffffff) << 38) | ((33i64 & 0x3ffffff) << 12) | 4;
        let mut single = vec![0x09];
        single.extend(packed_pos.to_be_bytes());
        single.push(5);
        world.apply_world_packet(&single, ids);
        assert_eq!(world.state_at(-15, 4, 33), Some(5));
        assert_eq!(world.state_at(-14, 4, 33), Some(0)); // uniform section expanded
        assert_eq!(world.mesh_revision, 1);
        assert_ne!(world.chunks[&(-1, 2)].revision, revision_before);
        world.apply_world_packet(&single, ids);
        assert_eq!(world.mesh_revision, 1); // identical update needs no remesh
        let section_pos = (((-1i64) & 0x3fffff) << 42) | (2i64 << 20);
        let mut multi = vec![0x49];
        multi.extend(section_pos.to_be_bytes());
        multi.push(1);
        multi.extend([0xb2, 0x01]); // state 0, local x=0 z=11 y=2
        world.apply_world_packet(&multi, ids);
        assert_eq!(world.state_at(-16, 2, 43), Some(0));
        assert_eq!(
            (world.applied_single_updates, world.applied_multi_updates),
            (2, 1)
        );
        let mut unload = vec![0x21];
        unload.extend(2i32.to_be_bytes());
        unload.extend((-1i32).to_be_bytes());
        world.apply_world_packet(&unload, ids);
        assert_eq!(world.state_at(-15, 4, 33), None);
        assert_eq!(world.unloaded_chunks, 1);
        assert_eq!(world.mesh_revision, 2);
        let mut time = vec![0x64];
        time.extend(24000i64.to_be_bytes());
        time.extend(13000i64.to_be_bytes());
        world.apply_world_packet(&time, ids);
        assert_eq!(world.day_time, Some(13000));
        assert_eq!(world.lighting_phase(), Some("sunset"));
        assert_eq!(world.mesh_revision, 2); // lighting is independent of geometry
    }

    #[test]
    fn cursor_rewinds_and_replays_world_events() {
        let ids = PacketIds::for_archive_spec(&ProtocolSpec::v1_20_6());
        let mut chunk = vec![0x27];
        chunk.extend(0i32.to_be_bytes());
        chunk.extend(0i32.to_be_bytes());
        chunk.extend([10, 0, 8]); // unnamed heightmap compound, section length
        chunk.extend([0, 0, 0, 0, 0, 0, 0, 0]); // one air section and one biome
        let mut update = vec![0x09];
        update.extend(0xfc0i64.to_be_bytes()); // y = -64
        update.push(5);
        let timeline = WorldTimeline {
            events: vec![
                TimedWorldEvent {
                    time_ms: 0,
                    kind: WorldEventKind::Chunk(chunk),
                },
                TimedWorldEvent {
                    time_ms: 6_000,
                    kind: WorldEventKind::Packet(update),
                },
            ],
            cache: vec![],
            ids,
        };
        let mut cursor = timeline.cursor();
        assert_eq!(cursor.seek_ms(12_000).state_at(0, -64, 0), Some(5));
        // Snapshot taken just before the 6 s update while replaying forward.
        assert_eq!(cursor.state.checkpoints.keys().copied().collect::<Vec<_>>(), vec![5_999]);
        assert_eq!(cursor.seek_ms(0).state_at(0, -64, 0), Some(0));
        assert_eq!(cursor.seek_ms(5_999).state_at(0, -64, 0), Some(0));
        assert_eq!(cursor.seek_ms(6_000).state_at(0, -64, 0), Some(5));
        assert_eq!(cursor.seek_ms(12_000).state_at(0, -64, 0), Some(5));
        assert_eq!(cursor.seek_ms(6_000).state_at(0, -64, 0), Some(5));
        assert_eq!(cursor.state.checkpoints.len(), 1);
    }

    /// A 1.21.5+ chunk packet: varint heightmaps, sections with a fluid count and packed
    /// arrays without a length. One single-value section of `state`, plus a 4-bit one.
    fn modern_chunk(state: u32) -> Vec<u8> {
        let mut packet = vec![0x2d];
        packet.extend(3i32.to_be_bytes());
        packet.extend((-4i32).to_be_bytes());
        packet.extend([1, 1, 37]); // one heightmap: WORLD_SURFACE, 37 longs
        packet.extend(vec![0; 37 * 8]);
        let mut data = vec![0x10, 0x00, 0, 0, 0, state as u8, 0, 1];
        data.extend([0x00, 0x01, 0, 0, 4, 2, 0, 9]); // 4 bits, palette [air, 9]
        let mut words = vec![0u8; 256 * 8];
        words[7] = 0x10; // index 1 -> palette[1]
        data.extend(words);
        data.extend([0, 1]);
        packet.push(data.len() as u8 | 0x80);
        packet.push((data.len() >> 7) as u8);
        packet.extend(data);
        packet
    }

    #[test]
    fn decodes_1_21_5_and_later_chunk_sections() {
        let chunk = decode_chunk_packet(&modern_chunk(5), -64, true).unwrap();
        assert_eq!((chunk.x, chunk.z), (3, -4));
        let mut world = BlockWorld::default();
        world.insert_chunk(chunk);
        assert_eq!(world.state_at(48, -64, -64), Some(5));
        assert_eq!(world.state_at(48, -48, -64), Some(0));
        assert_eq!(world.state_at(49, -48, -64), Some(9));
        // The legacy layout rejects it instead of misreading it.
        assert!(decode_chunk_packet(&modern_chunk(5), -64, false).is_none());
    }

    #[test]
    fn world_clocks_set_the_day_time() {
        let mut ids = PacketIds::for_archive_spec(&ProtocolSpec::v26_1());
        ids.chunk = 0x2d;
        let mut world = BlockWorld::default();
        let mut packet = vec![0x71];
        packet.extend(1234i64.to_be_bytes());
        packet.extend([1, 0, 0xe8, 0x07]); // one clock: id 0, 1000 ticks
        packet.extend(0.5f32.to_be_bytes());
        packet.extend(1.0f32.to_be_bytes());
        world.apply_world_packet(&packet, ids);
        assert_eq!((world.world_age, world.day_time), (Some(1234), Some(1000)));
        // An update without clocks keeps the last day time.
        let mut packet = vec![0x71];
        packet.extend(1300i64.to_be_bytes());
        packet.push(0);
        world.apply_world_packet(&packet, ids);
        assert_eq!((world.world_age, world.day_time), (Some(1300), Some(1000)));
    }

    #[test]
    fn decodes_26_2_through_26_4_world_packets_and_clocks() {
        for spec in [ProtocolSpec::v26_2(), ProtocolSpec::v26_3(), ProtocolSpec::v26_4()] {
            let ids = PacketIds::for_archive_spec(&spec);
            let mut chunk_pkt = modern_chunk(5);
            chunk_pkt[0] = spec.chunk as u8;
            let mut world = BlockWorld::default();
            world.insert_packet_chunk(&chunk_pkt, ids);
            assert_eq!(world.state_at(48, -64, -64), Some(5), "proto {}", spec.protocol);

            // Single block update at (48, -64, -64)
            let packed_pos: i64 = ((48i64 & 0x3ffffff) << 38) | ((-64i64 & 0x3ffffff) << 12) | (-64i64 & 0xfff);
            let mut single = vec![spec.single_block as u8];
            single.extend(packed_pos.to_be_bytes());
            single.push(12);
            world.apply_world_packet(&single, ids);
            assert_eq!(world.state_at(48, -64, -64), Some(12), "proto {}", spec.protocol);

            // World clocks packet
            let mut time_pkt = vec![spec.update_time as u8];
            time_pkt.extend(5000i64.to_be_bytes());
            time_pkt.extend([1, 0, 0x90, 0x4e]); // id=0, ticks=10000
            time_pkt.extend(0.25f32.to_be_bytes());
            time_pkt.extend(1.0f32.to_be_bytes());
            world.apply_world_packet(&time_pkt, ids);
            assert_eq!((world.world_age, world.day_time), (Some(5000), Some(10_000)), "proto {}", spec.protocol);
        }
    }
}

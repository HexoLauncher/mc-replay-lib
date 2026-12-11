//! Time-indexed entity transforms from Replay Mod packets and Flashback actions.
//! Geometry and animation are deliberately separate from protocol state.

use crate::protocol::ProtocolSpec;
use crate::{Metadata, ReplayArchive, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EntityState {
    pub id: u32,
    pub uuid: [u8; 16],
    pub type_id: u32,
    pub position: [f64; 3],
    pub yaw: f32,
    pub pitch: f32,
    pub head_yaw: f32,
    pub dimension: Option<String>,
    #[serde(default)]
    pub is_player: bool,
}

enum EntityEventKind {
    Packet(Vec<u8>),
    FlashbackMove(Vec<u8>),
    /// Flashback's `create_local_player`: the recording player, with the entity id
    /// the login packet gave it.
    FlashbackLocalPlayer { id: u32, bytes: Vec<u8> },
    /// Flashback's `accurate_player_position_optional`: the recording player's
    /// per-frame positions during the previous tick.
    FlashbackAccurate(Vec<u8>),
    Reset,
}
struct TimedEntityEvent {
    time_ms: u64,
    kind: EntityEventKind,
}

pub struct EntityTimeline {
    events: Vec<TimedEntityEvent>,
    spec: ProtocolSpec,
}
pub struct EntityCursor<'a> {
    timeline: &'a EntityTimeline,
    entities: BTreeMap<u32, EntityState>,
    next_event: usize,
    time_ms: u64,
    checkpoints: Vec<(u64, usize, BTreeMap<u32, EntityState>)>,
}

impl EntityTimeline {
    pub fn from_archive(archive: &ReplayArchive) -> Result<Self> {
        let spec = ProtocolSpec::for_archive(archive)?;
        let mut events = Vec::new();
        match archive.metadata() {
            Metadata::Flashback(_) => {
                let mut local_id = None;
                for segment in archive.flashback_segments().unwrap() {
                    if segment.force_play_snapshot && segment.start_tick > 0 {
                        events.push(TimedEntityEvent {
                            time_ms: segment.start_tick * 50,
                            kind: EntityEventKind::Reset,
                        });
                    }
                    archive.for_each_flashback_action(segment.entry_name, |action| {
                        let time_ms = action.tick.saturating_mul(50);
                        match action.name.as_str() {
                            "flashback:action/move_entities" => events.push(TimedEntityEvent {
                                time_ms,
                                kind: EntityEventKind::FlashbackMove(action.bytes),
                            }),
                            "flashback:action/create_local_player" => {
                                if let Some(id) = local_id {
                                    events.push(TimedEntityEvent {
                                        time_ms,
                                        kind: EntityEventKind::FlashbackLocalPlayer {
                                            id,
                                            bytes: action.bytes,
                                        },
                                    });
                                }
                            }
                            "flashback:action/accurate_player_position_optional" => {
                                events.push(TimedEntityEvent {
                                    time_ms,
                                    kind: EntityEventKind::FlashbackAccurate(action.bytes),
                                })
                            }
                            "flashback:action/game_packet" => {
                                let mut at = 0;
                                let id = read_varint(&action.bytes, &mut at);
                                if id == Some(spec.login) {
                                    local_id = login_player_id(&action.bytes[at..]).or(local_id);
                                } else if id.is_some_and(|id| spec.accepts_entity_packet(id)) {
                                    events.push(TimedEntityEvent {
                                        time_ms,
                                        kind: EntityEventKind::Packet(action.bytes),
                                    });
                                }
                            }
                            _ => {}
                        }
                        Ok(())
                    })?;
                }
            }
            Metadata::ReplayMod(_) => archive.for_each_replay_mod_play_packet(|packet| {
                if spec.accepts_entity_packet(packet.id) {
                    events.push(TimedEntityEvent {
                        time_ms: packet.time_ms as u64,
                        kind: EntityEventKind::Packet(packet.bytes),
                    });
                }
                Ok(())
            })?,
        }
        events.sort_by_key(|event| event.time_ms);
        Ok(Self { events, spec })
    }
    pub fn cursor(&self) -> EntityCursor<'_> {
        EntityCursor {
            timeline: self,
            entities: BTreeMap::new(),
            next_event: 0,
            time_ms: 0,
            checkpoints: Vec::new(),
        }
    }
    pub fn event_count(&self) -> usize {
        self.events.len()
    }

    /// Every recorded pose of entity `entity_id` between `start_ms` and `end_ms`, as
    /// `[time_ms, x, y, z, yaw, pitch]` with the head's yaw. Movement packets arrive
    /// once per tick; Flashback's recording player also has per-frame positions, which
    /// are spread evenly over the tick they were recorded in.
    pub fn path(&self, entity_id: u32, start_ms: u64, end_ms: u64) -> Vec<[f64; 6]> {
        let mut entities = BTreeMap::new();
        let mut path: Vec<[f64; 6]> = Vec::new();
        let push = |path: &mut Vec<[f64; 6]>, t: f64, p: [f64; 5]| {
            if t < start_ms as f64 - 50.0 || t > end_ms as f64 + 50.0 {
                return;
            }
            let point = [t, p[0], p[1], p[2], p[3], p[4]];
            match path.last_mut() {
                Some(last) if (last[0] - t).abs() < 1e-6 => *last = point,
                Some(last) if last[0] > t => {}
                _ => path.push(point),
            }
        };
        for event in &self.events {
            if event.time_ms > end_ms + 50 {
                break;
            }
            let t = event.time_ms as f64;
            match &event.kind {
                EntityEventKind::Packet(packet) => apply_packet(&mut entities, packet, &self.spec),
                EntityEventKind::FlashbackMove(bytes) => apply_flashback_move(&mut entities, bytes),
                EntityEventKind::FlashbackLocalPlayer { id, bytes } => {
                    apply_flashback_local_player(&mut entities, *id, bytes)
                }
                EntityEventKind::FlashbackAccurate(bytes) => {
                    if let Some((id, frames)) = parse_flashback_accurate(bytes)
                        && id == entity_id
                        && entities.contains_key(&id)
                    {
                        let n = frames.len() as f64;
                        for (i, f) in frames.iter().enumerate() {
                            push(&mut path, t - 50.0 + 50.0 * (i + 1) as f64 / n, *f);
                        }
                        let last = frames.last().unwrap();
                        let entity = entities.get_mut(&id).unwrap();
                        entity.position = [last[0], last[1], last[2]];
                        entity.yaw = last[3] as f32;
                        entity.head_yaw = last[3] as f32;
                        entity.pitch = last[4] as f32;
                        continue;
                    }
                }
                EntityEventKind::Reset => entities.clear(),
            }
            if let Some(e) = entities.get(&entity_id) {
                let pose = [
                    e.position[0],
                    e.position[1],
                    e.position[2],
                    e.head_yaw as f64,
                    e.pitch as f64,
                ];
                let changed = path.last().is_none_or(|l| {
                    l[1..].iter().zip(pose).any(|(a, b)| (a - b).abs() > 1e-6)
                });
                if changed {
                    push(&mut path, t, pose);
                }
            }
        }
        path
    }
}

impl EntityCursor<'_> {
    pub fn seek_ms(&mut self, time_ms: u64) -> &BTreeMap<u32, EntityState> {
        if time_ms < self.time_ms {
            if let Some((_, next_event, entities)) = self
                .checkpoints
                .iter()
                .filter(|(at, _, _)| *at <= time_ms)
                .max_by_key(|(at, _, _)| *at)
            {
                self.entities = entities.clone();
                self.next_event = *next_event;
            } else {
                self.entities.clear();
                self.next_event = 0;
            }
        }
        while let Some(event) = self.timeline.events.get(self.next_event) {
            if event.time_ms > time_ms {
                break;
            }
            match &event.kind {
                EntityEventKind::Packet(packet) => {
                    apply_packet(&mut self.entities, packet, &self.timeline.spec)
                }
                EntityEventKind::FlashbackMove(bytes) => {
                    apply_flashback_move(&mut self.entities, bytes)
                }
                EntityEventKind::FlashbackLocalPlayer { id, bytes } => {
                    apply_flashback_local_player(&mut self.entities, *id, bytes)
                }
                EntityEventKind::FlashbackAccurate(bytes) => {
                    if let Some((id, frames)) = parse_flashback_accurate(bytes)
                        && let (Some(entity), Some(last)) = (self.entities.get_mut(&id), frames.last())
                    {
                        entity.position = [last[0], last[1], last[2]];
                        entity.yaw = last[3] as f32;
                        entity.head_yaw = last[3] as f32;
                        entity.pitch = last[4] as f32;
                    }
                }
                EntityEventKind::Reset => self.entities.clear(),
            }
            self.next_event += 1;
        }
        self.time_ms = time_ms;
        if time_ms >= 5_000
            && self
                .checkpoints
                .iter()
                .all(|(at, _, _)| at.abs_diff(time_ms) >= 5_000)
        {
            self.checkpoints
                .push((time_ms, self.next_event, self.entities.clone()));
            if self.checkpoints.len() > 3 {
                self.checkpoints.remove(0);
            }
        }
        &self.entities
    }
}

pub(crate) fn apply_packet(
    entities: &mut BTreeMap<u32, EntityState>,
    bytes: &[u8],
    spec: &ProtocolSpec,
) {
    let mut at = 0;
    let Some(id) = read_varint(bytes, &mut at) else {
        return;
    };
    match id {
        id if id == spec.spawn_entity => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(uuid_bytes) = bytes.get(at..at + 16) else {
                return;
            };
            let uuid: [u8; 16] = uuid_bytes.try_into().unwrap();
            at += 16;
            let Some(type_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            if spec.spawn_lp_velocity && skip_lp_vec3(bytes, &mut at).is_none() {
                return;
            }
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let head_yaw = if spec.spawn_has_head_yaw {
                let Some(&hy) = bytes.get(at) else {
                    return;
                };
                angle(hy)
            } else {
                angle(yaw)
            };
            entities.insert(
                entity_id,
                EntityState {
                    id: entity_id,
                    uuid,
                    type_id,
                    position,
                    yaw: angle(yaw),
                    pitch: angle(pitch),
                    head_yaw,
                    dimension: None,
                    is_player: false,
                },
            );
        }
        id if spec.spawn_entity_living == Some(id) => {
            // 1.16.2–1.18.2: entityId, uuid(16), type, x/y/z(f64), yaw(i8), pitch(i8), headPitch(i8), vel(3*i16).
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(uuid_bytes) = bytes.get(at..at + 16) else {
                return;
            };
            let uuid: [u8; 16] = uuid_bytes.try_into().unwrap();
            at += 16;
            let Some(type_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&head_yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            // Velocity (3x i16 = 6 bytes) terminates the packet in 1.15+.
            if at + 6 != bytes.len() {
                return;
            }
            entities.insert(
                entity_id,
                EntityState {
                    id: entity_id,
                    uuid,
                    type_id,
                    position,
                    yaw: angle(yaw),
                    pitch: angle(pitch),
                    head_yaw: angle(head_yaw),
                    dimension: None,
                    is_player: false,
                },
            );
        }
        id if spec.named_entity_spawn == Some(id) => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(uuid_bytes) = bytes.get(at..at + 16) else {
                return;
            };
            let uuid: [u8; 16] = uuid_bytes.try_into().unwrap();
            at += 16;
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            let y = angle(yaw);
            entities.insert(
                entity_id,
                EntityState {
                    id: entity_id,
                    uuid,
                    type_id: u32::MAX,
                    position,
                    yaw: y,
                    pitch: angle(pitch),
                    head_yaw: y,
                    dimension: None,
                    is_player: true,
                },
            );
        }
        id if id == spec.entity_destroy && spec.destroy_single_entity => {
            // 1.17 (protocol 755) only: single VarInt entityId.
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            if at == bytes.len() {
                entities.remove(&entity_id);
            }
        }
        id if id == spec.entity_destroy => {
            let Some(count) = read_varint(bytes, &mut at) else {
                return;
            };
            if count > 1_000_000 {
                return;
            }
            let mut removed = Vec::with_capacity(count as usize);
            for _ in 0..count {
                let Some(id) = read_varint(bytes, &mut at) else {
                    return;
                };
                removed.push(id);
            }
            if at == bytes.len() {
                for id in removed {
                    entities.remove(&id);
                }
            }
        }
        id if id == spec.entity_teleport && !spec.modern_teleport => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            at += 1;
            if bytes.get(at).is_none() {
                return;
            }
            at += 1; // onGround
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                entity.position = position;
                entity.yaw = angle(yaw);
                entity.pitch = angle(pitch);
            }
        }
        id if spec.sync_entity_position == Some(id) && spec.stepped_movement => {
            // 26.3+ (777): varint id, PositionPath (0=Linear Vec3, 1=Stepped List<PositionStep>),
            //   f32 yRot, f32 xRot, bool onGround.
            // 26.4+ (778): Stepped PositionPath adds bool startImmediately after steps,
            //   and packet adds f32 yHeadRot after xRot.
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(path_type) = read_varint(bytes, &mut at) else {
                return;
            };
            let position = match path_type {
                0 => {
                    let Some(pos) = read_position(bytes, &mut at) else {
                        return;
                    };
                    pos
                }
                1 => {
                    let Some(count) = read_varint(bytes, &mut at) else {
                        return;
                    };
                    if count == 0 || count > 10_000 {
                        return;
                    }
                    let mut last_pos = None;
                    for _ in 0..count {
                        let Some(pos) = read_position(bytes, &mut at) else {
                            return;
                        };
                        if read_varint(bytes, &mut at).is_none() {
                            return;
                        }
                        last_pos = Some(pos);
                    }
                    if spec.stepped_movement_v2 {
                        if bytes.get(at).is_none() {
                            return;
                        }
                        at += 1; // startImmediately
                    }
                    let Some(pos) = last_pos else {
                        return;
                    };
                    pos
                }
                _ => return,
            };
            let Some(yaw) = read_f32(bytes, &mut at) else {
                return;
            };
            let Some(pitch) = read_f32(bytes, &mut at) else {
                return;
            };
            let head_yaw = if spec.stepped_movement_v2 {
                let Some(h) = read_f32(bytes, &mut at) else {
                    return;
                };
                Some(h)
            } else {
                None
            };
            if bytes.get(at).is_none() {
                return;
            }
            at += 1; // onGround
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                entity.position = position;
                entity.yaw = yaw;
                entity.pitch = pitch;
                if let Some(h) = head_yaw {
                    entity.head_yaw = h;
                }
            }
        }
        id if (id == spec.entity_teleport && spec.modern_teleport)
            || spec.sync_entity_position == Some(id) =>
        {
            let has_flags = id == spec.entity_teleport && spec.modern_teleport;
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(_velocity) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(yaw) = read_f32(bytes, &mut at) else {
                return;
            };
            let Some(pitch) = read_f32(bytes, &mut at) else {
                return;
            };
            let flags = if has_flags {
                let Some(f) = read_i32(bytes, &mut at) else {
                    return;
                };
                f as u32
            } else {
                0
            };
            if bytes.get(at).is_none() {
                return;
            }
            at += 1; // onGround
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                for axis in 0..3 {
                    if flags & (1 << axis) != 0 {
                        entity.position[axis] += position[axis];
                    } else {
                        entity.position[axis] = position[axis];
                    }
                }
                entity.yaw = if flags & 0x08 != 0 {
                    entity.yaw + yaw
                } else {
                    yaw
                };
                entity.pitch = if flags & 0x10 != 0 {
                    entity.pitch + pitch
                } else {
                    pitch
                };
            }
        }
        id if (id == spec.rel_move || id == spec.move_look) && spec.stepped_movement => {
            // 26.3+ (777): varint id, varint packed = (onGround | (stepCount << 1)), VecDelta,
            //   [u8 yRot, u8 xRot if move_look].
            // 26.4+ (778): when stepCount > 0, VecDelta$Stepped starts with bool startImmediately.
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(packed) = read_varint(bytes, &mut at) else {
                return;
            };
            let step_count = packed >> 1;
            let (mut dx, mut dy, mut dz) = (0i64, 0i64, 0i64);
            if step_count == 0 {
                let (Some(x), Some(y), Some(z)) = (
                    read_i16(bytes, &mut at),
                    read_i16(bytes, &mut at),
                    read_i16(bytes, &mut at),
                ) else {
                    return;
                };
                dx = x as i64;
                dy = y as i64;
                dz = z as i64;
            } else {
                if step_count > 10_000 {
                    return;
                }
                if spec.stepped_movement_v2 {
                    if bytes.get(at).is_none() {
                        return;
                    }
                    at += 1; // startImmediately
                }
                for _ in 0..step_count {
                    if read_varint(bytes, &mut at).is_none() {
                        return;
                    }
                    let (Some(x), Some(y), Some(z)) = (
                        read_i16(bytes, &mut at),
                        read_i16(bytes, &mut at),
                        read_i16(bytes, &mut at),
                    ) else {
                        return;
                    };
                    dx += x as i64;
                    dy += y as i64;
                    dz += z as i64;
                }
            }
            let look = if id == spec.move_look {
                let Some(&yaw) = bytes.get(at) else {
                    return;
                };
                at += 1;
                let Some(&pitch) = bytes.get(at) else {
                    return;
                };
                at += 1;
                Some((angle(yaw), angle(pitch)))
            } else {
                None
            };
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                for (v, delta) in entity.position.iter_mut().zip([dx, dy, dz]) {
                    *v += delta as f64 / 4096.0;
                }
                if let Some((yaw, pitch)) = look {
                    entity.yaw = yaw;
                    entity.pitch = pitch;
                }
            }
        }
        id if id == spec.rel_move || id == spec.move_look => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(dx) = read_i16(bytes, &mut at) else {
                return;
            };
            let Some(dy) = read_i16(bytes, &mut at) else {
                return;
            };
            let Some(dz) = read_i16(bytes, &mut at) else {
                return;
            };
            let look = if id == spec.move_look {
                let Some(&yaw) = bytes.get(at) else {
                    return;
                };
                at += 1;
                let Some(&pitch) = bytes.get(at) else {
                    return;
                };
                at += 1;
                Some((angle(yaw), angle(pitch)))
            } else {
                None
            };
            if bytes.get(at).is_none() {
                return;
            }
            at += 1;
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                for (v, delta) in entity.position.iter_mut().zip([dx, dy, dz]) {
                    *v += delta as f64 / 4096.0;
                }
                if let Some((yaw, pitch)) = look {
                    entity.yaw = yaw;
                    entity.pitch = pitch;
                }
            }
        }
        id if id == spec.look && spec.stepped_movement => {
            // 26.3+ (777): varint id, bool onGround FIRST, u8 yRot, u8 xRot.
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            if bytes.get(at).is_none() {
                return;
            }
            at += 1; // onGround
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            at += 1;
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                entity.yaw = angle(yaw);
                entity.pitch = angle(pitch);
            }
        }
        id if id == spec.look => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(&yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            let Some(&pitch) = bytes.get(at) else {
                return;
            };
            at += 1;
            if bytes.get(at).is_none() {
                return;
            }
            at += 1;
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                entity.yaw = angle(yaw);
                entity.pitch = angle(pitch);
            }
        }
        id if id == spec.head_rotation => {
            let Some(entity_id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(&head_yaw) = bytes.get(at) else {
                return;
            };
            at += 1;
            if at != bytes.len() {
                return;
            }
            if let Some(entity) = entities.get_mut(&entity_id) {
                entity.head_yaw = angle(head_yaw);
            }
        }
        _ => {}
    }
}

pub(crate) fn apply_flashback_move(entities: &mut BTreeMap<u32, EntityState>, bytes: &[u8]) {
    let mut at = 0;
    let Some(level_count) = read_varint(bytes, &mut at) else {
        return;
    };
    if level_count > 128 {
        return;
    }
    for _ in 0..level_count {
        let Some(name_len) = read_varint(bytes, &mut at) else {
            return;
        };
        let Some(name_bytes) = bytes.get(at..at.saturating_add(name_len as usize)) else {
            return;
        };
        let Ok(dimension) = std::str::from_utf8(name_bytes) else {
            return;
        };
        at += name_len as usize;
        let Some(count) = read_varint(bytes, &mut at) else {
            return;
        };
        if count > 1_000_000 {
            return;
        }
        for _ in 0..count {
            let Some(id) = read_varint(bytes, &mut at) else {
                return;
            };
            let Some(position) = read_position(bytes, &mut at) else {
                return;
            };
            let Some(yaw) = read_f32(bytes, &mut at) else {
                return;
            };
            let Some(pitch) = read_f32(bytes, &mut at) else {
                return;
            };
            let Some(head_yaw) = read_f32(bytes, &mut at) else {
                return;
            };
            if bytes.get(at).is_none() {
                return;
            }
            at += 1; // onGround
            if let Some(entity) = entities.get_mut(&id) {
                entity.position = position;
                entity.yaw = yaw;
                entity.pitch = pitch;
                entity.head_yaw = head_yaw;
                entity.dimension = Some(dimension.to_owned());
            }
        }
    }
}

/// The player's entity id: the first field of the login packet (after its id).
pub(crate) fn login_player_id(body: &[u8]) -> Option<u32> {
    Some(i32::from_be_bytes(body.get(0..4)?.try_into().ok()?) as u32)
}

/// Adds the recording player from Flashback's `create_local_player`: UUID, position
/// (3 doubles), pitch, yaw and head yaw (floats), then velocity and the profile.
pub(crate) fn apply_flashback_local_player(
    entities: &mut BTreeMap<u32, EntityState>,
    id: u32,
    bytes: &[u8],
) {
    let Some(uuid) = bytes.get(0..16).and_then(|b| <[u8; 16]>::try_from(b).ok()) else {
        return;
    };
    let mut at = 16;
    let Some(position) = read_position(bytes, &mut at) else {
        return;
    };
    let (Some(pitch), Some(yaw), Some(head_yaw)) = (
        read_f32(bytes, &mut at),
        read_f32(bytes, &mut at),
        read_f32(bytes, &mut at),
    ) else {
        return;
    };
    let dimension = entities.get(&id).and_then(|e| e.dimension.clone());
    entities.insert(
        id,
        EntityState {
            id,
            uuid,
            type_id: u32::MAX,
            position,
            yaw,
            pitch,
            head_yaw,
            dimension,
            is_player: true,
        },
    );
}

/// Flashback's per-frame positions of the recording player: entity id, then a count
/// of `x, y, z` (doubles), `yaw, pitch` (floats). Returns `[x, y, z, yaw, pitch]`s.
pub(crate) fn parse_flashback_accurate(bytes: &[u8]) -> Option<(u32, Vec<[f64; 5]>)> {
    let mut at = 0;
    let id = read_varint(bytes, &mut at)?;
    let count = read_varint(bytes, &mut at)?;
    if count == 0 || count > 1000 {
        return None;
    }
    let mut frames = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let p = read_position(bytes, &mut at)?;
        let yaw = read_f32(bytes, &mut at)?;
        let pitch = read_f32(bytes, &mut at)?;
        frames.push([p[0], p[1], p[2], yaw as f64, pitch as f64]);
    }
    Some((id, frames))
}

fn angle(byte: u8) -> f32 {
    byte as f32 * 360.0 / 256.0
}
fn read_varint(bytes: &[u8], at: &mut usize) -> Option<u32> {
    let mut value = 0u32;
    for index in 0..5 {
        let byte = *bytes.get(*at)?;
        *at += 1;
        value |= ((byte & 0x7f) as u32) << (index * 7);
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}
fn read_i16(bytes: &[u8], at: &mut usize) -> Option<i16> {
    let end = at.checked_add(2)?;
    let value = i16::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}
fn read_i32(bytes: &[u8], at: &mut usize) -> Option<i32> {
    let end = at.checked_add(4)?;
    let value = i32::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}
fn read_f32(bytes: &[u8], at: &mut usize) -> Option<f32> {
    let end = at.checked_add(4)?;
    let value = f32::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(value)
}
/// Skips a 1.21.9+ `LpVec3` (packed low-precision vector): one zero byte for no motion,
/// else 6 bytes whose first byte's bit 2 says a varint scale extension follows.
fn skip_lp_vec3(bytes: &[u8], at: &mut usize) -> Option<()> {
    let first = *bytes.get(*at)?;
    if first == 0 {
        *at += 1;
        return Some(());
    }
    bytes.get(*at..*at + 6)?;
    *at += 6;
    if first & 0x04 != 0 {
        read_varint(bytes, at)?;
    }
    Some(())
}

fn read_position(bytes: &[u8], at: &mut usize) -> Option<[f64; 3]> {
    let mut position = [0.0; 3];
    for value in &mut position {
        let end = at.checked_add(8)?;
        *value = f64::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
        *at = end;
    }
    Some(position)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spawn_move_and_destroy_entity() {
        let spec = ProtocolSpec::v1_21_1();
        let mut entities = BTreeMap::new();
        let mut spawn = vec![1, 7];
        spawn.extend([1; 16]);
        spawn.push(3);
        for value in [1.0f64, 2.0, 3.0] {
            spawn.extend(value.to_be_bytes());
        }
        spawn.extend([0, 64, 0]);
        apply_packet(&mut entities, &spawn, &spec);
        assert_eq!(entities[&7].position, [1.0, 2.0, 3.0]);
        let mut relative = vec![0x2e, 7];
        relative.extend(4096i16.to_be_bytes());
        relative.extend(0i16.to_be_bytes());
        relative.extend(0i16.to_be_bytes());
        relative.push(1);
        apply_packet(&mut entities, &relative, &spec);
        assert_eq!(entities[&7].position, [2.0, 2.0, 3.0]);
        apply_packet(&mut entities, &[0x42, 1, 7], &spec);
        assert!(entities.is_empty());
    }

    #[test]
    fn supports_1_20_1_named_player_and_1_21_4_modern_teleport() {
        let spec_120 = ProtocolSpec::v1_20_1();
        let mut entities = BTreeMap::new();
        let mut named = vec![0x03, 12];
        named.extend([9; 16]);
        for value in [10.0f64, 64.0, -5.0] {
            named.extend(value.to_be_bytes());
        }
        named.extend([128, 0]); // yaw=180, pitch=0
        apply_packet(&mut entities, &named, &spec_120);
        assert!(entities[&12].is_player);
        assert_eq!(entities[&12].position, [10.0, 64.0, -5.0]);

        let spec_1214 = ProtocolSpec::v1_21_4();
        let mut tp = vec![0x77, 12];
        for v in [2.0f64, 1.0, -3.0, 0.0, 0.0, 0.0] {
            tp.extend(v.to_be_bytes());
        }
        tp.extend(90.0f32.to_be_bytes());
        tp.extend(15.0f32.to_be_bytes());
        tp.extend(0x01i32.to_be_bytes()); // relative X only!
        tp.push(1);
        apply_packet(&mut entities, &tp, &spec_1214);
        assert_eq!(entities[&12].position, [12.0, 1.0, -3.0]);
        assert!((entities[&12].yaw - 90.0).abs() < 1e-4);
    }

    #[test]
    fn spawn_skips_the_1_21_9_lp_vec3_velocity() {
        let spec = ProtocolSpec::v26_1();
        for (velocity, label) in [(vec![0u8], "still"), (vec![0x05, 1, 2, 3, 4, 5, 0x7f], "moving, scale extension")] {
            let mut entities = BTreeMap::new();
            let mut spawn = vec![1, 7];
            spawn.extend([1; 16]);
            spawn.push(3);
            for value in [1.0f64, 2.0, 3.0] {
                spawn.extend(value.to_be_bytes());
            }
            spawn.extend(&velocity);
            spawn.extend([32, 64, 128, 0]); // pitch 45, yaw 90, head yaw 180, data
            apply_packet(&mut entities, &spawn, &spec);
            let e = &entities[&7];
            assert_eq!(e.position, [1.0, 2.0, 3.0], "{label}");
            assert!((e.pitch - 45.0).abs() < 1e-4 && (e.yaw - 90.0).abs() < 1e-4, "{label}: {} {}", e.pitch, e.yaw);
        }
    }

    #[test]
    fn decodes_26_3_stepped_movement_and_position_path() {
        let spec = ProtocolSpec::v26_3();
        let mut entities = BTreeMap::new();
        // Spawn entity 7 at (10, 64, -2)
        let mut spawn = vec![spec.spawn_entity as u8, 7];
        spawn.extend([2; 16]);
        spawn.push(3);
        for v in [10.0f64, 64.0, -2.0] {
            spawn.extend(v.to_be_bytes());
        }
        spawn.extend([0, 0, 0, 0, 0]); // LpVec3 zero + pitch/yaw/head/data
        apply_packet(&mut entities, &spawn, &spec);

        // Linear rel_move (0x36): packed = (onGround=1 | stepCount=0 << 1) = 1
        let mut pos_linear = vec![spec.rel_move as u8, 7, 1];
        pos_linear.extend(4096i16.to_be_bytes()); // +1.0 X
        pos_linear.extend((-2048i16).to_be_bytes()); // -0.5 Y
        pos_linear.extend(0i16.to_be_bytes());
        apply_packet(&mut entities, &pos_linear, &spec);
        assert_eq!(entities[&7].position, [11.0, 63.5, -2.0]);

        // Stepped move_look (0x37): packed = (onGround=0 | stepCount=2 << 1) = 4
        let mut pos_rot_stepped = vec![spec.move_look as u8, 7, 4];
        pos_rot_stepped.push(1); // ticks=1
        pos_rot_stepped.extend(2048i16.to_be_bytes()); // +0.5 X
        pos_rot_stepped.extend(0i16.to_be_bytes());
        pos_rot_stepped.extend(4096i16.to_be_bytes()); // +1.0 Z
        pos_rot_stepped.push(2); // ticks=2
        pos_rot_stepped.extend(2048i16.to_be_bytes()); // +0.5 X
        pos_rot_stepped.extend(4096i16.to_be_bytes()); // +1.0 Y
        pos_rot_stepped.extend(0i16.to_be_bytes());
        pos_rot_stepped.extend([64, 32]); // yaw=90, pitch=45
        apply_packet(&mut entities, &pos_rot_stepped, &spec);
        assert_eq!(entities[&7].position, [12.0, 64.5, -1.0]);
        assert!((entities[&7].yaw - 90.0).abs() < 1e-4);
        assert!((entities[&7].pitch - 45.0).abs() < 1e-4);

        // Look (0x39): onGround FIRST, then yaw, pitch
        let look = vec![spec.look as u8, 7, 1, 128, 16]; // onGround=1, yaw=180, pitch=22.5
        apply_packet(&mut entities, &look, &spec);
        assert!((entities[&7].yaw - 180.0).abs() < 1e-4);
        assert!((entities[&7].pitch - 22.5).abs() < 1e-4);

        // EntityPositionSync (0x23): Linear PositionPath (type=0)
        let mut sync_linear = vec![spec.sync_entity_position.unwrap() as u8, 7, 0];
        for v in [30.0f64, 70.0, 5.0] {
            sync_linear.extend(v.to_be_bytes());
        }
        sync_linear.extend(45.0f32.to_be_bytes());
        sync_linear.extend((-10.0f32).to_be_bytes());
        sync_linear.push(1); // onGround
        apply_packet(&mut entities, &sync_linear, &spec);
        assert_eq!(entities[&7].position, [30.0, 70.0, 5.0]);
        assert!((entities[&7].yaw - 45.0).abs() < 1e-4);
        assert!((entities[&7].pitch - (-10.0)).abs() < 1e-4);

        // EntityPositionSync (0x23): Stepped PositionPath (type=1, 2 steps, no startImmediately in 26.3)
        let mut sync_stepped = vec![spec.sync_entity_position.unwrap() as u8, 7, 1, 2];
        for v in [31.0f64, 70.0, 5.0] {
            sync_stepped.extend(v.to_be_bytes());
        }
        sync_stepped.push(1); // tickOffset
        for v in [35.0f64, 72.0, 8.0] {
            sync_stepped.extend(v.to_be_bytes());
        }
        sync_stepped.push(2); // tickOffset
        sync_stepped.extend(120.0f32.to_be_bytes());
        sync_stepped.extend(5.0f32.to_be_bytes());
        sync_stepped.push(0); // onGround
        apply_packet(&mut entities, &sync_stepped, &spec);
        assert_eq!(entities[&7].position, [35.0, 72.0, 8.0]);
        assert!((entities[&7].yaw - 120.0).abs() < 1e-4);
    }

    #[test]
    fn decodes_26_4_start_immediately_and_sync_head_yaw() {
        let spec = ProtocolSpec::v26_4();
        let mut entities = BTreeMap::new();
        let mut spawn = vec![spec.spawn_entity as u8, 9];
        spawn.extend([3; 16]);
        spawn.push(3);
        for v in [0.0f64, 64.0, 0.0] {
            spawn.extend(v.to_be_bytes());
        }
        spawn.extend([0, 0, 0, 0, 0]);
        apply_packet(&mut entities, &spawn, &spec);

        // Stepped rel_move (0x37): packed = (onGround=1 | stepCount=1 << 1) = 3, followed by startImmediately=1
        let mut stepped_pos = vec![spec.rel_move as u8, 9, 3, 1];
        stepped_pos.push(1); // ticks=1
        stepped_pos.extend(8192i16.to_be_bytes()); // +2.0 X
        stepped_pos.extend(0i16.to_be_bytes());
        stepped_pos.extend((-4096i16).to_be_bytes()); // -1.0 Z
        apply_packet(&mut entities, &stepped_pos, &spec);
        assert_eq!(entities[&9].position, [2.0, 64.0, -1.0]);

        // EntityPositionSync (0x24): Stepped PositionPath (type=1, 1 step, startImmediately=0) + yRot, xRot, yHeadRot, onGround
        let mut sync_v2 = vec![spec.sync_entity_position.unwrap() as u8, 9, 1, 1];
        for v in [50.0f64, 80.0, -10.0] {
            sync_v2.extend(v.to_be_bytes());
        }
        sync_v2.push(3); // tickOffset
        sync_v2.push(0); // startImmediately (26.4+)
        sync_v2.extend(135.0f32.to_be_bytes()); // yRot
        sync_v2.extend((-20.0f32).to_be_bytes()); // xRot
        sync_v2.extend(150.0f32.to_be_bytes()); // yHeadRot (26.4+)
        sync_v2.push(1); // onGround
        apply_packet(&mut entities, &sync_v2, &spec);
        assert_eq!(entities[&9].position, [50.0, 80.0, -10.0]);
        assert!((entities[&9].yaw - 135.0).abs() < 1e-4);
        assert!((entities[&9].pitch - (-20.0)).abs() < 1e-4);
        assert!((entities[&9].head_yaw - 150.0).abs() < 1e-4);
    }
}

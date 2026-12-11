//! Replay-wide game state extraction for editor context:
//! - Player UUID to username resolution (`player_info_update`, metadata, entity spawns)
//! - Chat and system messages (`player_chat`, `system_chat`)
//! - Dimension switches (`respawn`, `login`, Flashback `move_entities`)
//! - Compact sampled player/entity trajectories for 2D overhead visualization

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::entities::{
    EntityState, apply_flashback_local_player, apply_flashback_move, apply_packet,
    login_player_id, parse_flashback_accurate,
};
use crate::protocol::{
    ProtocolSpec, format_uuid, parse_legacy_login_dimensions, read_named_nbt_dim_bounds,
};
use crate::{Metadata, ReplayArchive, Result};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PlayerProfile {
    pub uuid: String,
    pub name: String,
    pub entity_ids: Vec<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum GameEventKind {
    PlayerJoin {
        uuid: String,
        name: String,
    },
    Chat {
        #[serde(skip_serializing_if = "Option::is_none")]
        sender_uuid: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sender_name: Option<String>,
        message: String,
        system: bool,
    },
    DimensionChange {
        dimension: String,
    },
    SegmentReset {
        segment: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TimedGameEvent {
    pub time_ms: u64,
    #[serde(flatten)]
    pub kind: GameEventKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EntityTrajectory {
    pub entity_id: u32,
    pub uuid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub is_player: bool,
    pub type_id: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
    /// Sampled `[time_ms, x, y, z, yaw_deg, pitch_deg]` points ordered by `time_ms`.
    pub samples: Vec<[f64; 6]>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ReplayGameState {
    pub resolved_version: Option<String>,
    pub resolved_protocol: Option<u32>,
    pub players: Vec<PlayerProfile>,
    pub dimensions: Vec<String>,
    pub events: Vec<TimedGameEvent>,
    pub trajectories: Vec<EntityTrajectory>,
}

impl ReplayGameState {
    /// Scans the archive once to extract player profiles, chat/dimension events, and
    /// compact movement trajectories (downsampled to `sample_interval_ms`).
    pub fn from_archive(archive: &ReplayArchive, sample_interval_ms: u64) -> Result<Self> {
        let interval = sample_interval_ms.max(50);
        let mut player_names: BTreeMap<String, String> = BTreeMap::new();
        let player_entities: BTreeMap<String, BTreeSet<u32>> = BTreeMap::new();
        let dimensions_set: BTreeSet<String> = BTreeSet::new();
        let events: Vec<TimedGameEvent> = Vec::new();

        if let Metadata::ReplayMod(meta) = archive.metadata() {
            for p in &meta.players {
                let norm = normalize_uuid_str(p);
                player_names
                    .entry(norm.clone())
                    .or_insert_with(|| short_uuid(&norm));
            }
        }

        let Ok(spec) = ProtocolSpec::for_archive(archive) else {
            // Even when protocol version is unknown, return metadata-level info gracefully.
            let players = player_names
                .into_iter()
                .map(|(uuid, name)| PlayerProfile {
                    uuid,
                    name,
                    entity_ids: Vec::new(),
                })
                .collect();
            return Ok(Self {
                resolved_version: None,
                resolved_protocol: None,
                players,
                dimensions: Vec::new(),
                events,
                trajectories: Vec::new(),
            });
        };

        struct ScanState {
            interval: u64,
            player_names: BTreeMap<String, String>,
            player_entities: BTreeMap<String, BTreeSet<u32>>,
            dimensions_set: BTreeSet<String>,
            events: Vec<TimedGameEvent>,
            active_entities: BTreeMap<u32, EntityState>,
            tracks: BTreeMap<u32, (EntityState, u64, Vec<[f64; 6]>)>,
            current_dimension: Option<String>,
            /// The recording player's entity id (Flashback), from the login packet.
            local_id: Option<u32>,
        }

        impl ScanState {
            fn record_samples(&mut self, time_ms: u64) {
                for (&eid, state) in &self.active_entities {
                    let uuid_str = format_uuid(&state.uuid);
                    let is_known_player =
                        state.is_player || self.player_names.contains_key(&uuid_str);
                    if is_known_player {
                        self.player_entities
                            .entry(uuid_str)
                            .or_default()
                            .insert(eid);
                    }
                    let entry = self
                        .tracks
                        .entry(eid)
                        .or_insert_with(|| (state.clone(), 0, Vec::new()));
                    entry.0 = state.clone();
                    if is_known_player {
                        entry.0.is_player = true;
                    }
                    let should_push = match entry.2.last() {
                        None => true,
                        Some(last) => {
                            let dt = time_ms.saturating_sub(entry.1);
                            let moved = (last[1] - state.position[0])
                                .hypot(last[3] - state.position[2])
                                + (last[2] - state.position[1]).abs();
                            dt >= self.interval && (moved > 0.05 || dt >= self.interval * 8)
                        }
                    };
                    if should_push && entry.2.len() < 1200 {
                        entry.1 = time_ms;
                        entry.2.push([
                            time_ms as f64,
                            state.position[0],
                            state.position[1],
                            state.position[2],
                            state.yaw as f64,
                            state.pitch as f64,
                        ]);
                    }
                }
            }

            fn process_game_packet(&mut self, time_ms: u64, bytes: &[u8], spec: &ProtocolSpec) {
                let mut at = 0usize;
                let Some(pkt_id) = read_varint(bytes, &mut at) else {
                    return;
                };
                if pkt_id == spec.player_info {
                    for (uuid, name) in parse_player_info_additions(&bytes[at..], spec) {
                        let is_new = self
                            .player_names
                            .get(&uuid)
                            .is_none_or(|existing| existing.starts_with("player-"));
                        self.player_names.insert(uuid.clone(), name.clone());
                        if is_new && self.events.len() < 500 {
                            self.events.push(TimedGameEvent {
                                time_ms,
                                kind: GameEventKind::PlayerJoin { uuid, name },
                            });
                        }
                    }
                } else if spec.legacy_chat == Some(pkt_id) {
                    if let Some((sender_uuid, msg, system)) = parse_legacy_chat(&bytes[at..])
                        && !msg.trim().is_empty()
                        && self.events.len() < 500
                    {
                        let sender_name = sender_uuid
                            .as_ref()
                            .and_then(|u| self.player_names.get(u).cloned());
                        self.events.push(TimedGameEvent {
                            time_ms,
                            kind: GameEventKind::Chat {
                                sender_uuid,
                                sender_name,
                                message: msg,
                                system,
                            },
                        });
                    }
                } else if spec.player_chat == Some(pkt_id) {
                    if let Some((uuid, msg)) = parse_player_chat(&bytes[at..], spec)
                        && !msg.trim().is_empty()
                        && self.events.len() < 500
                    {
                        let sender_name = self.player_names.get(&uuid).cloned();
                        self.events.push(TimedGameEvent {
                            time_ms,
                            kind: GameEventKind::Chat {
                                sender_uuid: Some(uuid),
                                sender_name,
                                message: msg,
                                system: false,
                            },
                        });
                    }
                } else if spec.system_chat == Some(pkt_id) {
                    if let Some(msg) = parse_system_chat(&bytes[at..], spec)
                        && !msg.trim().is_empty()
                        && self.events.len() < 500
                    {
                        self.events.push(TimedGameEvent {
                            time_ms,
                            kind: GameEventKind::Chat {
                                sender_uuid: None,
                                sender_name: None,
                                message: msg,
                                system: true,
                            },
                        });
                    }
                } else if pkt_id == spec.respawn {
                    if let Some(dim) = parse_respawn_dimension(&bytes[at..], spec) {
                        self.set_dimension(time_ms, dim);
                    }
                } else if pkt_id == spec.login {
                    self.local_id = login_player_id(&bytes[at..]).or(self.local_id);
                    if spec.protocol < 763
                        && let Some(info) = parse_legacy_login_dimensions(&bytes[at..], spec)
                    {
                        if let Some(current) = info.current_world {
                            self.set_dimension(time_ms, current);
                        }
                        for dim in info.world_names {
                            if self.current_dimension.is_none() {
                                self.set_dimension(time_ms, dim);
                            } else {
                                self.dimensions_set.insert(dim);
                            }
                        }
                    } else {
                        for dim in parse_login_dimensions(&bytes[at..]) {
                            if self.current_dimension.is_none() {
                                self.set_dimension(time_ms, dim);
                            } else {
                                self.dimensions_set.insert(dim);
                            }
                        }
                    }
                }

                if spec.accepts_entity_packet(pkt_id) {
                    apply_packet(&mut self.active_entities, bytes, spec);
                    // Only spawns introduce an entity without a dimension. Updating every
                    // active entity for every movement packet made large snapshots quadratic.
                    if (pkt_id == spec.spawn_entity
                        || Some(pkt_id) == spec.spawn_entity_living
                        || Some(pkt_id) == spec.named_entity_spawn)
                        && let Some(id) = read_varint(bytes, &mut at)
                        && let Some(ent) = self.active_entities.get_mut(&id)
                    {
                        ent.dimension = self.current_dimension.clone();
                    }
                }
            }

            fn set_dimension(&mut self, time_ms: u64, dim: String) {
                self.dimensions_set.insert(dim.clone());
                if self.current_dimension.as_ref() != Some(&dim) {
                    self.current_dimension = Some(dim.clone());
                    self.events.push(TimedGameEvent {
                        time_ms,
                        kind: GameEventKind::DimensionChange { dimension: dim },
                    });
                }
            }
        }

        let mut scan = ScanState {
            interval,
            player_names,
            player_entities,
            dimensions_set,
            events,
            active_entities: BTreeMap::new(),
            tracks: BTreeMap::new(),
            current_dimension: None,
            local_id: None,
        };

        match archive.metadata() {
            Metadata::Flashback(meta) => {
                if let Some(w) = &meta.world_name
                    && w.contains(':')
                {
                    scan.dimensions_set.insert(w.clone());
                }
                for segment in archive.flashback_segments().unwrap() {
                    if segment.force_play_snapshot && segment.start_tick > 0 {
                        let time_ms = segment.start_tick * 50;
                        scan.active_entities.clear();
                        scan.events.push(TimedGameEvent {
                            time_ms,
                            kind: GameEventKind::SegmentReset {
                                segment: segment.entry_name.to_owned(),
                            },
                        });
                    }
                    let mut last_sampled_tick = u64::MAX;
                    archive.for_each_flashback_action(segment.entry_name, |action| {
                        let time_ms = action.tick.saturating_mul(50);
                        if action.name == "flashback:action/game_packet" {
                            scan.process_game_packet(time_ms, &action.bytes, &spec);
                        } else if action.name == "flashback:action/move_entities" {
                            for dim in extract_flashback_move_dimensions(&action.bytes) {
                                scan.set_dimension(time_ms, dim);
                            }
                            apply_flashback_move(&mut scan.active_entities, &action.bytes);
                        } else if action.name == "flashback:action/create_local_player"
                            && let Some(id) = scan.local_id
                        {
                            apply_flashback_local_player(&mut scan.active_entities, id, &action.bytes);
                            if let Some(e) = scan.active_entities.get_mut(&id) {
                                e.dimension = scan.current_dimension.clone();
                            }
                        } else if action.name == "flashback:action/accurate_player_position_optional"
                            && let Some((id, frames)) = parse_flashback_accurate(&action.bytes)
                            && let (Some(e), Some(f)) = (scan.active_entities.get_mut(&id), frames.last())
                        {
                            e.position = [f[0], f[1], f[2]];
                            e.yaw = f[3] as f32;
                            e.head_yaw = f[3] as f32;
                            e.pitch = f[4] as f32;
                        }
                        if action.tick != last_sampled_tick {
                            last_sampled_tick = action.tick;
                            scan.record_samples(time_ms);
                        }
                        Ok(())
                    })?;
                }
            }
            Metadata::ReplayMod(_) => {
                let mut last_sample_bucket = u64::MAX;
                archive.for_each_replay_mod_play_packet(|packet| {
                    let time_ms = packet.time_ms as u64;
                    scan.process_game_packet(time_ms, &packet.bytes, &spec);
                    let bucket = time_ms / scan.interval;
                    if bucket != last_sample_bucket {
                        last_sample_bucket = bucket;
                        scan.record_samples(time_ms);
                    }
                    Ok(())
                })?;
                scan.record_samples(archive.duration_ms());
            }
        }

        let ScanState {
            player_names,
            player_entities,
            dimensions_set,
            mut events,
            tracks,
            ..
        } = scan;

        let mut players: Vec<PlayerProfile> = player_names
            .iter()
            .map(|(uuid, name)| PlayerProfile {
                uuid: uuid.clone(),
                name: name.clone(),
                entity_ids: player_entities
                    .get(uuid)
                    .map(|s| s.iter().copied().collect())
                    .unwrap_or_default(),
            })
            .collect();
        players.sort_by(|a, b| a.name.cmp(&b.name));

        let mut trajectories: Vec<EntityTrajectory> = tracks
            .into_iter()
            .filter(|(_, (st, _, samples))| {
                let uuid_str = format_uuid(&st.uuid);
                let is_player = st.is_player || player_names.contains_key(&uuid_str);
                // Always include players; for non-players include entities that actually moved or persisted
                is_player || samples.len() >= 2
            })
            .map(|(eid, (st, _, samples))| {
                let uuid = format_uuid(&st.uuid);
                let name = player_names.get(&uuid).cloned();
                let is_player = st.is_player || name.is_some();
                EntityTrajectory {
                    entity_id: eid,
                    uuid,
                    name,
                    is_player,
                    type_id: st.type_id,
                    dimension: st.dimension,
                    samples,
                }
            })
            .collect();
        // Sort players first, then by sample count descending, capped to keep payload crisp
        trajectories.sort_by(|a, b| {
            b.is_player
                .cmp(&a.is_player)
                .then_with(|| b.samples.len().cmp(&a.samples.len()))
                .then_with(|| a.entity_id.cmp(&b.entity_id))
        });
        if trajectories.len() > 64 {
            trajectories.truncate(64);
        }

        events.sort_by_key(|e| e.time_ms);

        Ok(Self {
            resolved_version: Some(spec.mc_version.to_owned()),
            resolved_protocol: Some(spec.protocol),
            players,
            dimensions: dimensions_set.into_iter().collect(),
            events,
            trajectories,
        })
    }
}

fn normalize_uuid_str(raw: &str) -> String {
    let hex: String = raw
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    if hex.len() == 32 {
        format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        )
    } else {
        raw.to_lowercase()
    }
}

fn short_uuid(uuid: &str) -> String {
    format!("player-{}", &uuid[..uuid.len().min(8)])
}

/// Parses `PlayerInfo` (`<=1.19.2` action VarInt `0=add_player`) or `PlayerInfoUpdate`
/// (`>=1.19.3` bitflags `0x01=add_player`) entries to extract `(uuid, username)`.
fn parse_player_info_additions(payload: &[u8], spec: &ProtocolSpec) -> Vec<(String, String)> {
    if spec.legacy_player_info {
        return parse_legacy_player_info_additions(payload, spec.legacy_player_info_crypto);
    }
    let mut at = 0usize;
    let Some(&actions) = payload.get(at) else {
        return Vec::new();
    };
    at += 1;
    if actions & 0x01 == 0 {
        return Vec::new();
    }
    let Some(count) = read_varint(payload, &mut at) else {
        return Vec::new();
    };
    if count == 0 || count > 1024 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry_idx in 0..count {
        let Some(uuid_slice) = payload.get(at..at + 16) else {
            break;
        };
        let uuid_bytes: [u8; 16] = uuid_slice.try_into().unwrap();
        at += 16;
        let uuid = format_uuid(&uuid_bytes);

        // bit 0x01: add_player -> name: String, properties: Array
        let Some(name) = read_mc_string(payload, &mut at, 64) else {
            break;
        };
        out.push((uuid, name));
        if entry_idx + 1 == count {
            break;
        }
        let Some(prop_count) = read_varint(payload, &mut at) else {
            break;
        };
        if prop_count > 256 {
            break;
        }
        let mut ok = true;
        for _ in 0..prop_count {
            if read_mc_string(payload, &mut at, 32767).is_none()
                || read_mc_string(payload, &mut at, 32767).is_none()
            {
                ok = false;
                break;
            }
            let Some(&signed) = payload.get(at) else {
                ok = false;
                break;
            };
            at += 1;
            if signed != 0 && read_mc_string(payload, &mut at, 32767).is_none() {
                ok = false;
                break;
            }
        }
        if !ok {
            break;
        }
        // bit 0x02: initialize_chat
        if actions & 0x02 != 0 {
            let Some(&has_chat) = payload.get(at) else {
                break;
            };
            at += 1;
            if has_chat != 0 {
                // session_id (16) + expires_at (8) + pub_key bytes + sig bytes
                if at + 24 > payload.len() {
                    break;
                }
                at += 24;
                if skip_byte_array(payload, &mut at).is_none()
                    || skip_byte_array(payload, &mut at).is_none()
                {
                    break;
                }
            }
        }
        // bit 0x04: update_game_mode
        if actions & 0x04 != 0 && read_varint(payload, &mut at).is_none() {
            break;
        }
        // bit 0x08: update_listed (bool / 1-byte varint)
        if actions & 0x08 != 0 {
            if at >= payload.len() {
                break;
            }
            at += 1;
        }
        // bit 0x10: update_latency
        if actions & 0x10 != 0 && read_varint(payload, &mut at).is_none() {
            break;
        }
        // bit 0x20: update_display_name
        if actions & 0x20 != 0 {
            let Some(&has_dn) = payload.get(at) else {
                break;
            };
            at += 1;
            if has_dn != 0 {
                let skipped = if spec.nbt_text_components {
                    read_nbt_text(payload, &mut at).is_some()
                } else {
                    read_mc_string(payload, &mut at, 262144).is_some()
                };
                if !skipped {
                    break;
                }
            }
        }
        // bit 0x40 & 0x80 in 1.21.2+ (list_order varint / hat bool)
        if spec.protocol >= 769 {
            // 1.21.4+: Action ordinal 6 (0x40) = UPDATE_LIST_ORDER (varint),
            // ordinal 7 (0x80) = UPDATE_HAT (bool).
            if actions & 0x40 != 0 && read_varint(payload, &mut at).is_none() {
                break;
            }
            if actions & 0x80 != 0 {
                if at >= payload.len() {
                    break;
                }
                at += 1;
            }
        } else if spec.protocol == 768
            && actions & 0x40 != 0
            && read_varint(payload, &mut at).is_none()
        {
            break;
        }
    }
    out
}

fn parse_legacy_player_info_additions(payload: &[u8], has_crypto: bool) -> Vec<(String, String)> {
    let mut at = 0usize;
    let Some(action) = read_varint(payload, &mut at) else {
        return Vec::new();
    };
    if action != 0 {
        return Vec::new(); // only 0 (add_player) carries usernames
    }
    let Some(count) = read_varint(payload, &mut at) else {
        return Vec::new();
    };
    if count == 0 || count > 1024 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for entry_idx in 0..count {
        let Some(uuid_slice) = payload.get(at..at + 16) else {
            break;
        };
        let uuid_bytes: [u8; 16] = uuid_slice.try_into().unwrap();
        at += 16;
        let uuid = format_uuid(&uuid_bytes);
        let Some(name) = read_mc_string(payload, &mut at, 64) else {
            break;
        };
        out.push((uuid, name));
        if entry_idx + 1 == count {
            break;
        }
        let Some(prop_count) = read_varint(payload, &mut at) else {
            break;
        };
        if prop_count > 256 {
            break;
        }
        let mut ok = true;
        for _ in 0..prop_count {
            if read_mc_string(payload, &mut at, 32767).is_none()
                || read_mc_string(payload, &mut at, 32767).is_none()
            {
                ok = false;
                break;
            }
            let Some(&signed) = payload.get(at) else {
                ok = false;
                break;
            };
            at += 1;
            if signed != 0 && read_mc_string(payload, &mut at, 32767).is_none() {
                ok = false;
                break;
            }
        }
        if !ok {
            break;
        }
        // gamemode (VarInt), ping (VarInt), displayName (Option<String>)
        if read_varint(payload, &mut at).is_none() || read_varint(payload, &mut at).is_none() {
            break;
        }
        let Some(&has_dn) = payload.get(at) else {
            break;
        };
        at += 1;
        if has_dn != 0 && read_mc_string(payload, &mut at, 262144).is_none() {
            break;
        }
        // 1.19–1.19.2: optional crypto profile (timestamp i64, publicKey ByteArray, signature ByteArray).
        if has_crypto {
            let Some(&present) = payload.get(at) else {
                break;
            };
            at += 1;
            if present != 0 {
                if at + 8 > payload.len() {
                    break;
                }
                at += 8;
                if skip_byte_array(payload, &mut at).is_none()
                    || skip_byte_array(payload, &mut at).is_none()
                {
                    break;
                }
            }
        }
    }
    out
}

/// Parses 1.16.2–1.18.2 unified `chat` (`message: JSON String`, `position: i8`, `sender: UUID`).
fn parse_legacy_chat(payload: &[u8]) -> Option<(Option<String>, String, bool)> {
    let mut at = 0usize;
    let raw_json = read_mc_string(payload, &mut at, 262144)?;
    let position = *payload.get(at)? as i8;
    at += 1;
    if position == 2 {
        return None; // actionbar / game_info
    }
    let uuid_slice = payload.get(at..at + 16)?;
    let uuid_bytes: [u8; 16] = uuid_slice.try_into().ok()?;
    let text = extract_json_component_text(&raw_json);
    let is_zero = uuid_bytes.iter().all(|&b| b == 0);
    if position == 1 || is_zero {
        Some((None, text, true))
    } else {
        Some((Some(format_uuid(&uuid_bytes)), text, false))
    }
}

fn parse_player_chat(payload: &[u8], spec: &ProtocolSpec) -> Option<(String, String)> {
    let mut at = 0usize;
    if spec.protocol == 759 {
        // 1.19: signedChatContent (JSON), unsignedChatContent (Option<JSON>), type (VarInt), senderUuid (UUID).
        let signed = read_mc_string(payload, &mut at, 262144)?;
        let has_unsigned = *payload.get(at)?;
        at += 1;
        let unsigned = if has_unsigned != 0 {
            Some(read_mc_string(payload, &mut at, 262144)?)
        } else {
            None
        };
        let _chat_type = read_varint(payload, &mut at)?;
        let uuid_slice = payload.get(at..at + 16)?;
        let uuid_bytes: [u8; 16] = uuid_slice.try_into().ok()?;
        let text = extract_json_component_text(unsigned.as_deref().unwrap_or(&signed));
        return Some((format_uuid(&uuid_bytes), text));
    }
    if spec.protocol == 760 {
        // 1.19.1/1.19.2: previousSignature (Option<ByteArray>), senderUuid (UUID), signature (ByteArray), plainMessage (String).
        let has_prev = *payload.get(at)?;
        at += 1;
        if has_prev != 0 {
            skip_byte_array(payload, &mut at)?;
        }
        let uuid_slice = payload.get(at..at + 16)?;
        let uuid_bytes: [u8; 16] = uuid_slice.try_into().ok()?;
        at += 16;
        skip_byte_array(payload, &mut at)?;
        let plain = read_mc_string(payload, &mut at, 1024)?;
        return Some((format_uuid(&uuid_bytes), plain));
    }
    // 1.21.5+ (protocol 770+): globalIndex VarInt precedes sender UUID.
    if spec.protocol >= 770 {
        let _global_index = read_varint(payload, &mut at)?;
    }
    let uuid_slice = payload.get(at..at + 16)?;
    let uuid_bytes: [u8; 16] = uuid_slice.try_into().ok()?;
    at += 16;
    let _index = read_varint(payload, &mut at)?;
    let has_sig = *payload.get(at)?;
    at += 1;
    if has_sig != 0 {
        at = at.checked_add(256)?;
        payload.get(..at)?;
    }
    let plain = read_mc_string(payload, &mut at, 1024)?;
    Some((format_uuid(&uuid_bytes), plain))
}

fn parse_system_chat(payload: &[u8], spec: &ProtocolSpec) -> Option<String> {
    let mut at = 0usize;
    let text = if spec.nbt_text_components {
        read_nbt_text(payload, &mut at)?
    } else {
        let raw_json = read_mc_string(payload, &mut at, 262144)?;
        extract_json_component_text(&raw_json)
    };
    if spec.protocol == 759 {
        // 1.19: `type` is a VarInt (2 = game_info / action bar).
        let kind = read_varint(payload, &mut at)?;
        if kind == 2 {
            return None;
        }
        return Some(text);
    }
    let is_action_bar = *payload.get(at)? != 0;
    if is_action_bar {
        return None;
    }
    Some(text)
}

fn parse_respawn_dimension(payload: &[u8], spec: &ProtocolSpec) -> Option<String> {
    let mut at = 0usize;
    if spec.respawn_nbt_dim_type {
        let _bounds = read_named_nbt_dim_bounds(payload, &mut at)?;
        read_mc_string(payload, &mut at, 256)
    } else if spec.respawn_varint_dim_type {
        let _dim_type = read_varint(payload, &mut at)?;
        read_mc_string(payload, &mut at, 256)
    } else {
        let _dim_type = read_mc_string(payload, &mut at, 256)?;
        read_mc_string(payload, &mut at, 256)
    }
}

fn parse_login_dimensions(payload: &[u8]) -> Vec<String> {
    // entityId (i32) + isHardcore (bool) -> in 1.20.2+ worldNames array immediately follows;
    // in 1.20/1.20.1 gameMode (u8) + previousGameMode (i8) precede worldNames.
    for start in [5usize, 7usize] {
        let mut at = start;
        let Some(count) = read_varint(payload, &mut at) else {
            continue;
        };
        if !(1..=64).contains(&count) {
            continue;
        }
        let mut names = Vec::with_capacity(count as usize);
        let mut valid = true;
        for _ in 0..count {
            if let Some(s) = read_mc_string(payload, &mut at, 256)
                && s.contains(':')
            {
                names.push(s);
            } else {
                valid = false;
                break;
            }
        }
        if valid && !names.is_empty() {
            return names;
        }
    }
    Vec::new()
}

fn extract_flashback_move_dimensions(bytes: &[u8]) -> Vec<String> {
    let mut out = Vec::new();
    let mut at = 0usize;
    let Some(level_count) = read_varint(bytes, &mut at) else {
        return out;
    };
    if level_count > 128 {
        return out;
    }
    for _ in 0..level_count {
        let Some(dim) = read_mc_string(bytes, &mut at, 256) else {
            break;
        };
        out.push(dim);
        let Some(count) = read_varint(bytes, &mut at) else {
            break;
        };
        for _ in 0..count {
            if read_varint(bytes, &mut at).is_none() {
                return out;
            }
            // 3 * f64 (24) + 3 * f32 (12) + 1 bool = 37 bytes
            let Some(next) = at.checked_add(37).filter(|&n| n <= bytes.len()) else {
                return out;
            };
            at = next;
        }
    }
    out
}

fn extract_json_component_text(raw: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return raw.to_owned();
    };
    let mut out = String::new();
    collect_component_value_text(&val, &mut out);
    out
}

fn collect_component_value_text(val: &Value, out: &mut String) {
    match val {
        Value::String(s) => out.push_str(s),
        Value::Array(arr) => {
            for item in arr {
                collect_component_value_text(item, out);
            }
        }
        Value::Object(map) => {
            if let Some(Value::String(t)) = map.get("text") {
                out.push_str(t);
            } else if let Some(Value::String(tr)) = map.get("translate") {
                if let Some(Value::Array(with_args)) = map.get("with") {
                    out.push('[');
                    out.push_str(tr);
                    out.push_str(": ");
                    for (i, arg) in with_args.iter().enumerate() {
                        if i > 0 {
                            out.push_str(", ");
                        }
                        collect_component_value_text(arg, out);
                    }
                    out.push(']');
                } else {
                    out.push_str(tr);
                }
            }
            if let Some(extra) = map.get("extra") {
                collect_component_value_text(extra, out);
            }
        }
        _ => {}
    }
}

/// Reads a Minecraft 1.20.3+ anonymous network NBT tag and extracts readable text.
fn read_nbt_text(bytes: &[u8], at: &mut usize) -> Option<String> {
    let tag_id = *bytes.get(*at)?;
    *at += 1;
    let mut out = String::new();
    read_nbt_payload(bytes, at, tag_id, None, &mut out, 0)?;
    Some(out)
}

fn read_nbt_payload(
    bytes: &[u8],
    at: &mut usize,
    tag_id: u8,
    field_name: Option<&str>,
    out: &mut String,
    depth: usize,
) -> Option<()> {
    if depth > 64 {
        return None;
    }
    match tag_id {
        0 => Some(()),
        1 => {
            *at = at.checked_add(1)?;
            bytes.get(..*at)?;
            Some(())
        }
        2 => {
            *at = at.checked_add(2)?;
            bytes.get(..*at)?;
            Some(())
        }
        3 | 5 => {
            *at = at.checked_add(4)?;
            bytes.get(..*at)?;
            Some(())
        }
        4 | 6 => {
            *at = at.checked_add(8)?;
            bytes.get(..*at)?;
            Some(())
        }
        7 => {
            let len = read_i32(bytes, at)?;
            if len < 0 {
                return None;
            }
            *at = at.checked_add(len as usize)?;
            bytes.get(..*at)?;
            Some(())
        }
        8 => {
            let s = read_nbt_utf8(bytes, at)?;
            if matches!(
                field_name,
                None | Some("") | Some("text") | Some("translate")
            ) {
                out.push_str(&s);
            }
            Some(())
        }
        9 => {
            let elem_id = *bytes.get(*at)?;
            *at += 1;
            let len = read_i32(bytes, at)?;
            if len < 0 || len > 65536 {
                return None;
            }
            for _ in 0..len {
                read_nbt_payload(bytes, at, elem_id, field_name, out, depth + 1)?;
            }
            Some(())
        }
        10 => {
            loop {
                let child_id = *bytes.get(*at)?;
                *at += 1;
                if child_id == 0 {
                    break;
                }
                let name = read_nbt_utf8(bytes, at)?;
                read_nbt_payload(bytes, at, child_id, Some(&name), out, depth + 1)?;
            }
            Some(())
        }
        11 => {
            let len = read_i32(bytes, at)?;
            if len < 0 {
                return None;
            }
            *at = at.checked_add((len as usize).checked_mul(4)?)?;
            bytes.get(..*at)?;
            Some(())
        }
        12 => {
            let len = read_i32(bytes, at)?;
            if len < 0 {
                return None;
            }
            *at = at.checked_add((len as usize).checked_mul(8)?)?;
            bytes.get(..*at)?;
            Some(())
        }
        _ => None,
    }
}

fn read_nbt_utf8(bytes: &[u8], at: &mut usize) -> Option<String> {
    let end_len = at.checked_add(2)?;
    let len = u16::from_be_bytes(bytes.get(*at..end_len)?.try_into().ok()?) as usize;
    *at = end_len;
    let end = at.checked_add(len)?;
    let s = String::from_utf8_lossy(bytes.get(*at..end)?).into_owned();
    *at = end;
    Some(s)
}

fn read_mc_string(bytes: &[u8], at: &mut usize, max_bytes: usize) -> Option<String> {
    let len = read_varint(bytes, at)? as usize;
    if len > max_bytes {
        return None;
    }
    let end = at.checked_add(len)?;
    let s = std::str::from_utf8(bytes.get(*at..end)?).ok()?.to_owned();
    *at = end;
    Some(s)
}

fn skip_byte_array(bytes: &[u8], at: &mut usize) -> Option<()> {
    let len = read_varint(bytes, at)? as usize;
    let end = at.checked_add(len)?;
    bytes.get(..end)?;
    *at = end;
    Some(())
}

fn read_i32(bytes: &[u8], at: &mut usize) -> Option<i32> {
    let end = at.checked_add(4)?;
    let val = i32::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(val)
}

fn read_varint(bytes: &[u8], at: &mut usize) -> Option<u32> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_player_info_chat_and_respawn_dimension() {
        let spec = ProtocolSpec::v1_21_1();
        let mut pkt = vec![0x01, 2]; // ADD_PLAYER flag, 2 players
        pkt.extend([0xaa; 16]);
        pkt.push(5);
        pkt.extend_from_slice(b"Steve");
        pkt.push(0); // 0 properties
        pkt.extend([0xbb; 16]);
        pkt.push(4);
        pkt.extend_from_slice(b"Alex");
        pkt.push(0);

        let added = parse_player_info_additions(&pkt, &spec);
        assert_eq!(added.len(), 2);
        assert_eq!(added[0].1, "Steve");
        assert_eq!(added[1].1, "Alex");

        // Respawn in 1.21.1: varint dim_type + string world_name
        let mut respawn = vec![0x00];
        let dim_name = "minecraft:the_nether";
        respawn.push(dim_name.len() as u8);
        respawn.extend_from_slice(dim_name.as_bytes());
        assert_eq!(
            parse_respawn_dimension(&respawn, &spec).as_deref(),
            Some("minecraft:the_nether")
        );

        // System chat in 1.21.1: anonymous NBT string (tag 8) + bool isActionBar=false
        let mut sys_chat = vec![8];
        let msg = "Player joined the game";
        sys_chat.extend_from_slice(&(msg.len() as u16).to_be_bytes());
        sys_chat.extend_from_slice(msg.as_bytes());
        sys_chat.push(0);
        assert_eq!(
            parse_system_chat(&sys_chat, &spec).as_deref(),
            Some("Player joined the game")
        );

        // Player chat in 26.3+ (770+): leading globalIndex VarInt before sender UUID
        let spec_263 = ProtocolSpec::v26_3();
        let mut pchat = vec![5]; // globalIndex=5
        pchat.extend([0x11; 16]); // sender UUID
        pchat.push(2); // index=2
        pchat.push(0); // has_sig=false
        let body = "hello 26.3";
        pchat.push(body.len() as u8);
        pchat.extend_from_slice(body.as_bytes());
        assert_eq!(
            parse_player_chat(&pchat, &spec_263),
            Some(("11111111-1111-1111-1111-111111111111".into(), body.into()))
        );
    }
}

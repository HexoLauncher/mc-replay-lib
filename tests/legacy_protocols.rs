//! Synthetic packet-stream integration tests for legacy Minecraft protocols
//! 1.16.2–1.19.4 (protocols 751, 753..=762), verifying the full EditorSession
//! pipeline (summary, terrain heightmap, live terrain mesh, occupancy, entities,
//! players, chat, dimensions, and block palettes).

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::Path;

use mc_replay_lib::editor_api::EditorSession;
use mc_replay_lib::gamestate::GameEventKind;
use mc_replay_lib::protocol::{ChunkFormat, ProtocolSpec};
use mc_replay_lib::terrain::{BlockPalette, SurfaceKind};
use mc_replay_lib::world::{BlockWorld, WorldTimeline};
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

fn write_varint(buf: &mut Vec<u8>, mut val: u32) {
    loop {
        let mut b = (val & 0x7f) as u8;
        val >>= 7;
        if val != 0 {
            b |= 0x80;
        }
        buf.push(b);
        if val == 0 {
            break;
        }
    }
}

fn write_varlong(buf: &mut Vec<u8>, mut val: u64) {
    loop {
        let mut b = (val & 0x7f) as u8;
        val >>= 7;
        if val != 0 {
            b |= 0x80;
        }
        buf.push(b);
        if val == 0 {
            break;
        }
    }
}

fn write_mc_string(buf: &mut Vec<u8>, s: &str) {
    write_varint(buf, s.len() as u32);
    buf.extend_from_slice(s.as_bytes());
}

fn write_nbt_str(buf: &mut Vec<u8>, s: &str) {
    buf.extend_from_slice(&(s.len() as u16).to_be_bytes());
    buf.extend_from_slice(s.as_bytes());
}

fn write_nbt_int(buf: &mut Vec<u8>, name: &str, value: i32) {
    buf.push(3); // TAG_Int
    write_nbt_str(buf, name);
    buf.extend_from_slice(&value.to_be_bytes());
}

fn write_nbt_byte(buf: &mut Vec<u8>, name: &str, value: i8) {
    buf.push(1); // TAG_Byte
    write_nbt_str(buf, name);
    buf.push(value as u8);
}

fn write_nbt_float(buf: &mut Vec<u8>, name: &str, value: f32) {
    buf.push(5); // TAG_Float
    write_nbt_str(buf, name);
    buf.extend_from_slice(&value.to_be_bytes());
}

fn write_nbt_double(buf: &mut Vec<u8>, name: &str, value: f64) {
    buf.push(6); // TAG_Double
    write_nbt_str(buf, name);
    buf.extend_from_slice(&value.to_be_bytes());
}

fn write_nbt_string(buf: &mut Vec<u8>, name: &str, value: &str) {
    buf.push(8); // TAG_String
    write_nbt_str(buf, name);
    write_nbt_str(buf, value);
}

/// Writes the fields inside a valid dimension_type NBT compound (including `min_y` and `height` for 1.17+).
fn write_dim_type_fields(buf: &mut Vec<u8>, protocol: u32, min_y: i32, height: i32, infiniburn: &str) {
    write_nbt_byte(buf, "piglin_safe", 0);
    write_nbt_byte(buf, "natural", 1);
    write_nbt_float(buf, "ambient_light", 0.0);
    write_nbt_string(buf, "infiniburn", infiniburn);
    write_nbt_byte(buf, "respawn_anchor_works", 0);
    write_nbt_byte(buf, "has_skylight", 1);
    write_nbt_byte(buf, "bed_works", 1);
    write_nbt_string(buf, "effects", "minecraft:overworld");
    write_nbt_byte(buf, "has_raids", 1);
    write_nbt_int(buf, "logical_height", height);
    write_nbt_double(buf, "coordinate_scale", 1.0);
    write_nbt_byte(buf, "ultrawarm", 0);
    write_nbt_byte(buf, "has_ceiling", 0);
    if protocol >= 755 {
        write_nbt_int(buf, "min_y", min_y);
        write_nbt_int(buf, "height", height);
    }
    if protocol >= 759 {
        write_nbt_int(buf, "monster_spawn_block_light_limit", 0);
        write_nbt_int(buf, "monster_spawn_light_level", 7);
    }
}

fn write_named_dim_type_compound(buf: &mut Vec<u8>, protocol: u32, min_y: i32, height: i32) {
    buf.push(10); // TAG_Compound
    write_nbt_str(buf, "");
    let infiniburn = if protocol >= 758 {
        "#minecraft:infiniburn_overworld"
    } else {
        "minecraft:infiniburn_overworld"
    };
    write_dim_type_fields(buf, protocol, min_y, height, infiniburn);
    buf.push(0); // TAG_End
}

fn write_dimension_codec(
    buf: &mut Vec<u8>,
    protocol: u32,
    overworld_bounds: (i32, i32),
    nether_bounds: (i32, i32),
) {
    let infiniburn = if protocol >= 758 {
        "#minecraft:infiniburn_overworld"
    } else {
        "minecraft:infiniburn_overworld"
    };
    buf.push(10); // root TAG_Compound
    write_nbt_str(buf, "");

    // minecraft:dimension_type registry
    buf.push(10);
    write_nbt_str(buf, "minecraft:dimension_type");
    write_nbt_string(buf, "type", "minecraft:dimension_type");
    buf.push(9); // TAG_List
    write_nbt_str(buf, "value");
    buf.push(10); // list of TAG_Compound
    buf.extend_from_slice(&2i32.to_be_bytes());
    for (idx, (name, (min_y, height))) in [
        ("minecraft:overworld", overworld_bounds),
        ("minecraft:the_nether", nether_bounds),
    ]
    .into_iter()
    .enumerate()
    {
        write_nbt_string(buf, "name", name);
        write_nbt_int(buf, "id", idx as i32);
        buf.push(10);
        write_nbt_str(buf, "element");
        write_dim_type_fields(buf, protocol, min_y, height, infiniburn);
        buf.push(0); // end element
        buf.push(0); // end entry
    }
    buf.push(0); // end dimension_type

    // minecraft:worldgen/biome registry (minimal valid plains entry for ViaVersion)
    buf.push(10);
    write_nbt_str(buf, "minecraft:worldgen/biome");
    write_nbt_string(buf, "type", "minecraft:worldgen/biome");
    buf.push(9);
    write_nbt_str(buf, "value");
    buf.push(10);
    buf.extend_from_slice(&1i32.to_be_bytes());
    write_nbt_string(buf, "name", "minecraft:plains");
    write_nbt_int(buf, "id", 1);
    buf.push(10);
    write_nbt_str(buf, "element");
    write_nbt_string(buf, "precipitation", "rain");
    write_nbt_float(buf, "depth", 0.125);
    write_nbt_float(buf, "temperature", 0.8);
    write_nbt_float(buf, "scale", 0.05);
    write_nbt_float(buf, "downfall", 0.4);
    write_nbt_string(buf, "category", "plains");
    buf.push(10);
    write_nbt_str(buf, "effects");
    write_nbt_int(buf, "sky_color", 7907327);
    write_nbt_int(buf, "water_fog_color", 329011);
    write_nbt_int(buf, "fog_color", 12638463);
    write_nbt_int(buf, "water_color", 4159204);
    buf.push(0); // end effects
    buf.push(0); // end element
    buf.push(0); // end entry
    buf.push(0); // end biome registry

    if protocol >= 759 {
        // minecraft:chat_type registry (required by 1.19 -> 1.19.1 ViaVersion)
        buf.push(10);
        write_nbt_str(buf, "minecraft:chat_type");
        write_nbt_string(buf, "type", "minecraft:chat_type");
        buf.push(9);
        write_nbt_str(buf, "value");
        buf.push(10);
        buf.extend_from_slice(&0i32.to_be_bytes());
        buf.push(0);
    }
    if protocol >= 762 {
        // minecraft:damage_type registry (required by 1.19.4 -> 1.20 ViaVersion)
        buf.push(10);
        write_nbt_str(buf, "minecraft:damage_type");
        write_nbt_string(buf, "type", "minecraft:damage_type");
        buf.push(9);
        write_nbt_str(buf, "value");
        buf.push(10);
        buf.extend_from_slice(&0i32.to_be_bytes());
        buf.push(0);
    }

    buf.push(0); // end root
}

fn encode_world_surface_heightmap(min_y: i32, height: i32, surface_y: i32) -> Vec<u8> {
    let bits = (32 - (height as u32).leading_zeros()).max(1) as usize;
    let per_word = 64 / bits;
    let word_count = 256usize.div_ceil(per_word);
    let raw = ((surface_y - min_y + 1).max(0)) as u64;
    let mut words = vec![0u64; word_count];
    for idx in 0..256 {
        words[idx / per_word] |= raw << ((idx % per_word) * bits);
    }
    let mut nbt = vec![10, 0, 0]; // named empty root compound
    nbt.push(12); // TAG_Long_Array
    write_nbt_str(&mut nbt, "WORLD_SURFACE");
    nbt.extend_from_slice(&(word_count as i32).to_be_bytes());
    for w in words {
        nbt.extend_from_slice(&w.to_be_bytes());
    }
    nbt.push(0);
    nbt
}

/// Encodes one 4-bit indirect paletted section (with state `fill_state` at local (0,0,0) and
/// `alt_state` at local (1,0,0); rest air=0).
fn encode_section_1_16_indirect(fill_state: u32, alt_state: u32) -> Vec<u8> {
    let mut sec = Vec::new();
    sec.extend_from_slice(&2u16.to_be_bytes()); // nonAirCount = 2
    sec.push(4); // 4 bits per block
    write_varint(&mut sec, 3); // palette len = 3: [0, fill_state, alt_state]
    write_varint(&mut sec, 0);
    write_varint(&mut sec, fill_state);
    write_varint(&mut sec, alt_state);
    // 4096 blocks * 4 bits = 256 longs (16 entries per long)
    write_varint(&mut sec, 256);
    let first_word: u64 = 1u64 | (2u64 << 4); // index 0 -> palette[1], index 1 -> palette[2]
    sec.extend_from_slice(&first_word.to_be_bytes());
    for _ in 1..256 {
        sec.extend_from_slice(&0u64.to_be_bytes());
    }
    sec
}

/// Encodes one direct 15-bit global palette section (for testing `bits > 8` in `ChunkSectionType1_16`).
fn encode_section_1_16_direct(state_at_origin: u32) -> Vec<u8> {
    let mut sec = Vec::new();
    sec.extend_from_slice(&1u16.to_be_bytes()); // nonAirCount = 1
    sec.push(15); // bits > 8 -> global direct palette (15 bits, no palette array)
    // 64 / 15 = 4 entries per long -> 4096 / 4 = 1024 longs
    write_varint(&mut sec, 1024);
    let first_word: u64 = state_at_origin as u64;
    sec.extend_from_slice(&first_word.to_be_bytes());
    for _ in 1..1024 {
        sec.extend_from_slice(&0u64.to_be_bytes());
    }
    sec
}

/// Encodes one 1.18+ dense section (blocks + single-value biome).
fn encode_section_1_18(fill_state: u32, alt_state: u32) -> Vec<u8> {
    let mut sec = encode_section_1_16_indirect(fill_state, alt_state);
    // Single-valued biome palette: bits=0, biome_id=1 (plains), data_len=0
    sec.push(0);
    write_varint(&mut sec, 1);
    write_varint(&mut sec, 0);
    sec
}

fn encode_empty_section_1_18() -> Vec<u8> {
    let mut sec = Vec::new();
    sec.extend_from_slice(&0u16.to_be_bytes()); // nonAir = 0
    sec.push(0); // single-valued blocks = air(0)
    write_varint(&mut sec, 0);
    write_varint(&mut sec, 0);
    sec.push(0); // single-valued biomes = 1
    write_varint(&mut sec, 1);
    write_varint(&mut sec, 0);
    sec
}

fn build_login_success(spec: &ProtocolSpec, uuid: [u8; 16], name: &str) -> Vec<u8> {
    let mut pkt = vec![0x02]; // LOGIN state LoginSuccess
    pkt.extend_from_slice(&uuid);
    write_mc_string(&mut pkt, name);
    if spec.protocol >= 759 {
        write_varint(&mut pkt, 0); // 0 properties
    }
    pkt
}

fn build_login_packet(
    spec: &ProtocolSpec,
    entity_id: i32,
    overworld_bounds: (i32, i32),
    nether_bounds: (i32, i32),
    initial_world: &str,
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.login);
    pkt.extend_from_slice(&entity_id.to_be_bytes());
    pkt.push(0); // isHardcore = false
    pkt.push(1); // gameMode = creative
    pkt.push(0xff); // previousGameMode = -1
    write_varint(&mut pkt, 2); // worldNames
    write_mc_string(&mut pkt, "minecraft:overworld");
    write_mc_string(&mut pkt, "minecraft:the_nether");
    write_dimension_codec(&mut pkt, spec.protocol, overworld_bounds, nether_bounds);
    let current_bounds = if initial_world == "minecraft:the_nether" {
        nether_bounds
    } else {
        overworld_bounds
    };
    if spec.respawn_nbt_dim_type {
        write_named_dim_type_compound(&mut pkt, spec.protocol, current_bounds.0, current_bounds.1);
    } else {
        write_mc_string(&mut pkt, initial_world);
    }
    write_mc_string(&mut pkt, initial_world); // worldName
    pkt.extend_from_slice(&0i64.to_be_bytes()); // hashedSeed
    write_varint(&mut pkt, 20); // maxPlayers
    write_varint(&mut pkt, 8); // viewDistance
    if spec.protocol >= 757 {
        write_varint(&mut pkt, 8); // simulationDistance
    }
    pkt.push(0); // reducedDebugInfo
    pkt.push(1); // enableRespawnScreen
    pkt.push(0); // isDebug
    pkt.push(0); // isFlat
    if spec.protocol >= 759 {
        pkt.push(0); // hasDeathLocation = false
    }
    pkt
}

fn build_respawn_packet(
    spec: &ProtocolSpec,
    dim_name: &str,
    bounds: (i32, i32),
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.respawn);
    if spec.respawn_nbt_dim_type {
        write_named_dim_type_compound(&mut pkt, spec.protocol, bounds.0, bounds.1);
    } else {
        write_mc_string(&mut pkt, dim_name);
    }
    write_mc_string(&mut pkt, dim_name); // worldName
    pkt.extend_from_slice(&0i64.to_be_bytes()); // hashedSeed
    pkt.push(1); // gamemode
    pkt.push(0xff); // previousGamemode
    pkt.push(0); // isDebug
    pkt.push(0); // isFlat
    pkt.push(0); // copyMetadata
    if spec.protocol >= 759 {
        pkt.push(0); // hasDeathLocation = false
    }
    pkt
}

#[allow(clippy::too_many_arguments)]
fn build_chunk_packet(
    spec: &ProtocolSpec,
    cx: i32,
    cz: i32,
    min_y: i32,
    height: i32,
    surface_y: i32,
    ground_up: bool,
    present_sections: &[(usize, Vec<u8>)],
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.chunk);
    pkt.extend_from_slice(&cx.to_be_bytes());
    pkt.extend_from_slice(&cz.to_be_bytes());

    let heightmaps = encode_world_surface_heightmap(min_y, height, surface_y);
    let section_count = (height / 16) as usize;

    match spec.chunk_format {
        ChunkFormat::Pre1_17 => {
            pkt.push(u8::from(ground_up));
            let mut mask = 0u32;
            for &(idx, _) in present_sections {
                mask |= 1u32 << idx;
            }
            write_varint(&mut pkt, mask);
            pkt.extend_from_slice(&heightmaps);
            if ground_up {
                write_varint(&mut pkt, 1024);
                for _ in 0..1024 {
                    write_varint(&mut pkt, 1); // plains
                }
            }
            let mut data = Vec::new();
            for idx in 0..section_count {
                if let Some((_, bytes)) = present_sections.iter().find(|(i, _)| *i == idx) {
                    data.extend_from_slice(bytes);
                }
            }
            write_varint(&mut pkt, data.len() as u32);
            pkt.extend_from_slice(&data);
            write_varint(&mut pkt, 0); // blockEntities
        }
        ChunkFormat::V1_17 => {
            let mut mask = 0u64;
            for &(idx, _) in present_sections {
                mask |= 1u64 << idx;
            }
            write_varint(&mut pkt, 1); // 1 long in BitSet
            pkt.extend_from_slice(&(mask as i64).to_be_bytes());
            pkt.extend_from_slice(&heightmaps);
            let biome_count = (section_count * 64) as u32;
            write_varint(&mut pkt, biome_count);
            for _ in 0..biome_count {
                write_varint(&mut pkt, 1);
            }
            let mut data = Vec::new();
            for idx in 0..section_count {
                if let Some((_, bytes)) = present_sections.iter().find(|(i, _)| *i == idx) {
                    data.extend_from_slice(bytes);
                }
            }
            write_varint(&mut pkt, data.len() as u32);
            pkt.extend_from_slice(&data);
            write_varint(&mut pkt, 0); // blockEntities
        }
        ChunkFormat::V1_18 => {
            pkt.extend_from_slice(&heightmaps);
            let mut data = Vec::new();
            for idx in 0..section_count {
                if let Some((_, bytes)) = present_sections.iter().find(|(i, _)| *i == idx) {
                    data.extend_from_slice(bytes);
                } else {
                    data.extend_from_slice(&encode_empty_section_1_18());
                }
            }
            write_varint(&mut pkt, data.len() as u32);
            pkt.extend_from_slice(&data);
            write_varint(&mut pkt, 0); // blockEntities
            pkt.push(1); // trustEdges
            // 4 empty light BitSets + 2 empty light arrays
            for _ in 0..6 {
                write_varint(&mut pkt, 0);
            }
        }
        ChunkFormat::Modern => unreachable!("only legacy protocols tested here"),
    }
    pkt
}

fn build_multi_block_change(
    spec: &ProtocolSpec,
    section_x: i32,
    section_y: i32,
    section_z: i32,
    updates: &[(u8, u8, u8, u32)],
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.multi_block);
    let pos: i64 = ((section_x as i64 & 0x3fffff) << 42)
        | ((section_z as i64 & 0x3fffff) << 20)
        | (section_y as i64 & 0xfffff);
    pkt.extend_from_slice(&pos.to_be_bytes());
    if spec.multi_block_has_trust_edges {
        pkt.push(1); // notTrustEdges / suppressLightUpdates
    }
    write_varint(&mut pkt, updates.len() as u32);
    for &(lx, ly, lz, state) in updates {
        let encoded = ((state as u64) << 12) | ((lx as u64) << 8) | ((lz as u64) << 4) | (ly as u64);
        write_varlong(&mut pkt, encoded);
    }
    pkt
}

fn build_single_block_change(spec: &ProtocolSpec, x: i32, y: i32, z: i32, state: u32) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.single_block);
    let packed: i64 =
        ((x as i64 & 0x3ffffff) << 38) | ((z as i64 & 0x3ffffff) << 12) | (y as i64 & 0xfff);
    pkt.extend_from_slice(&packed.to_be_bytes());
    write_varint(&mut pkt, state);
    pkt
}

fn build_update_time(spec: &ProtocolSpec, age: i64, day_time: i64) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.update_time);
    pkt.extend_from_slice(&age.to_be_bytes());
    pkt.extend_from_slice(&day_time.to_be_bytes());
    pkt
}

fn build_spawn_entity(
    spec: &ProtocolSpec,
    entity_id: u32,
    uuid: [u8; 16],
    type_id: u32,
    pos: [f64; 3],
    pitch: u8,
    yaw: u8,
    head_yaw: u8,
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.spawn_entity);
    write_varint(&mut pkt, entity_id);
    pkt.extend_from_slice(&uuid);
    write_varint(&mut pkt, type_id);
    for v in pos {
        pkt.extend_from_slice(&v.to_be_bytes());
    }
    pkt.push(pitch);
    pkt.push(yaw);
    if spec.spawn_has_head_yaw {
        pkt.push(head_yaw);
        write_varint(&mut pkt, 0); // objectData: VarInt in 1.19+
    } else {
        pkt.extend_from_slice(&0i32.to_be_bytes()); // objectData: i32 in <=1.18.2
    }
    pkt.extend_from_slice(&[0u8; 6]); // velocity 3x i16
    pkt
}

fn build_spawn_entity_living(
    spec: &ProtocolSpec,
    entity_id: u32,
    uuid: [u8; 16],
    type_id: u32,
    pos: [f64; 3],
    yaw: u8,
    pitch: u8,
    head_yaw: u8,
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.spawn_entity_living.expect("has living spawn"));
    write_varint(&mut pkt, entity_id);
    pkt.extend_from_slice(&uuid);
    write_varint(&mut pkt, type_id);
    for v in pos {
        pkt.extend_from_slice(&v.to_be_bytes());
    }
    pkt.push(yaw);
    pkt.push(pitch);
    pkt.push(head_yaw);
    pkt.extend_from_slice(&[0u8; 6]); // velocity 3x i16
    pkt
}

fn build_named_entity_spawn(
    spec: &ProtocolSpec,
    entity_id: u32,
    uuid: [u8; 16],
    pos: [f64; 3],
    yaw: u8,
    pitch: u8,
) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.named_entity_spawn.expect("has named spawn"));
    write_varint(&mut pkt, entity_id);
    pkt.extend_from_slice(&uuid);
    for v in pos {
        pkt.extend_from_slice(&v.to_be_bytes());
    }
    pkt.push(yaw);
    pkt.push(pitch);
    pkt
}

fn build_rel_move(spec: &ProtocolSpec, entity_id: u32, dx: i16, dy: i16, dz: i16) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.rel_move);
    write_varint(&mut pkt, entity_id);
    pkt.extend_from_slice(&dx.to_be_bytes());
    pkt.extend_from_slice(&dy.to_be_bytes());
    pkt.extend_from_slice(&dz.to_be_bytes());
    pkt.push(1); // onGround
    pkt
}

fn build_destroy_entities(spec: &ProtocolSpec, ids: &[u32]) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.entity_destroy);
    if spec.destroy_single_entity {
        assert_eq!(ids.len(), 1);
        write_varint(&mut pkt, ids[0]);
    } else {
        write_varint(&mut pkt, ids.len() as u32);
        for &id in ids {
            write_varint(&mut pkt, id);
        }
    }
    pkt
}

fn build_player_info_add(spec: &ProtocolSpec, players: &[([u8; 16], &str)]) -> Vec<u8> {
    let mut pkt = Vec::new();
    write_varint(&mut pkt, spec.player_info);
    if spec.legacy_player_info {
        write_varint(&mut pkt, 0); // action = add_player
        write_varint(&mut pkt, players.len() as u32);
        for &(uuid, name) in players {
            pkt.extend_from_slice(&uuid);
            write_mc_string(&mut pkt, name);
            write_varint(&mut pkt, 0); // 0 properties
            write_varint(&mut pkt, 1); // gamemode
            write_varint(&mut pkt, 20); // ping
            pkt.push(0); // hasDisplayName = false
            if spec.legacy_player_info_crypto {
                pkt.push(0); // hasCrypto = false
            }
        }
    } else {
        pkt.push(0x01); // bitflags: ADD_PLAYER
        write_varint(&mut pkt, players.len() as u32);
        for &(uuid, name) in players {
            pkt.extend_from_slice(&uuid);
            write_mc_string(&mut pkt, name);
            write_varint(&mut pkt, 0); // 0 properties
        }
    }
    pkt
}

fn build_player_chat_pkt(spec: &ProtocolSpec, sender: [u8; 16], msg: &str) -> Vec<u8> {
    let mut pkt = Vec::new();
    if let Some(id) = spec.legacy_chat {
        write_varint(&mut pkt, id);
        write_mc_string(&mut pkt, &format!(r#"{{"text":"{msg}"}}"#));
        pkt.push(0); // position = chat
        pkt.extend_from_slice(&sender);
        return pkt;
    }
    write_varint(&mut pkt, spec.player_chat.expect("has player_chat"));
    match spec.protocol {
        759 => {
            write_mc_string(&mut pkt, &format!(r#"{{"text":"{msg}"}}"#));
            pkt.push(0); // no unsigned
            write_varint(&mut pkt, 0); // chat type
            pkt.extend_from_slice(&sender);
            write_mc_string(&mut pkt, r#"{"text":"Steve"}"#);
            pkt.push(0); // no team
            pkt.extend_from_slice(&1000i64.to_be_bytes());
            pkt.extend_from_slice(&0i64.to_be_bytes());
            write_varint(&mut pkt, 0); // signature len
        }
        760 => {
            pkt.push(0); // no previousSignature
            pkt.extend_from_slice(&sender);
            write_varint(&mut pkt, 0); // signature len
            write_mc_string(&mut pkt, msg); // plainMessage
            pkt.push(0); // no formatted
            pkt.extend_from_slice(&1000i64.to_be_bytes());
            pkt.extend_from_slice(&0i64.to_be_bytes());
            write_varint(&mut pkt, 0); // previousMessages
            pkt.push(0); // no unsigned
            write_varint(&mut pkt, 0); // filterType = pass_through
            write_varint(&mut pkt, 0); // chatType
            write_mc_string(&mut pkt, r#"{"text":"Steve"}"#);
            pkt.push(0); // no target
        }
        _ => {
            // 761 (1.19.3) / 762 (1.19.4)
            pkt.extend_from_slice(&sender);
            write_varint(&mut pkt, 0); // index
            pkt.push(0); // no signature
            write_mc_string(&mut pkt, msg);
            pkt.extend_from_slice(&1000i64.to_be_bytes());
            pkt.extend_from_slice(&0i64.to_be_bytes());
            write_varint(&mut pkt, 0); // previousMessages
            pkt.push(0); // no unsigned
            write_varint(&mut pkt, 0); // filterType
            write_varint(&mut pkt, 0); // chatType
            write_mc_string(&mut pkt, r#"{"text":"Steve"}"#);
            pkt.push(0); // no target
        }
    }
    pkt
}

fn build_system_chat_pkt(spec: &ProtocolSpec, msg: &str) -> Vec<u8> {
    let mut pkt = Vec::new();
    if let Some(id) = spec.legacy_chat {
        write_varint(&mut pkt, id);
        write_mc_string(&mut pkt, &format!(r#"{{"text":"{msg}"}}"#));
        pkt.push(1); // position = system
        pkt.extend_from_slice(&[0u8; 16]);
        return pkt;
    }
    write_varint(&mut pkt, spec.system_chat.expect("has system_chat"));
    write_mc_string(&mut pkt, &format!(r#"{{"text":"{msg}"}}"#));
    if spec.protocol == 759 {
        write_varint(&mut pkt, 1); // system chat type (not 2=actionbar)
    } else {
        pkt.push(0); // isActionBar = false
    }
    pkt
}

fn write_mcpr(path: &Path, spec: &ProtocolSpec, duration_ms: u64, packets: &[(i32, Vec<u8>)]) {
    let mut zip = ZipWriter::new(File::create(path).unwrap());
    let opts = SimpleFileOptions::default();
    zip.start_file("metaData.json", opts).unwrap();
    let meta = format!(
        r#"{{"singleplayer":true,"serverName":"Synth","duration":{duration_ms},"date":1700000000000,"mcversion":"{}","fileFormat":"MCPR","fileFormatVersion":14,"protocol":{},"generator":"ReplayMod","selfId":-1,"players":[]}}"#,
        spec.mc_version, spec.protocol
    );
    zip.write_all(meta.as_bytes()).unwrap();
    zip.start_file("recording.tmcpr", opts).unwrap();
    let mut tmcpr = Vec::new();
    for (time_ms, payload) in packets {
        tmcpr.extend_from_slice(&time_ms.to_be_bytes());
        tmcpr.extend_from_slice(&(payload.len() as i32).to_be_bytes());
        tmcpr.extend_from_slice(payload);
    }
    zip.write_all(&tmcpr).unwrap();
    zip.finish().unwrap();
}

const LEGACY_PROTOCOLS: &[u32] = &[751, 753, 754, 755, 756, 757, 758, 759, 760, 761, 762];

#[test]
fn all_11_legacy_protocols_resolve_palettes_and_run_full_editor_session() {
    let dir = tempfile::tempdir().unwrap();
    let steve_uuid = [0x11; 16];
    let alex_uuid = [0x22; 16];
    let mob_uuid = [0x33; 16];
    let boat_uuid = [0x44; 16];

    for &proto in LEGACY_PROTOCOLS {
        let spec = ProtocolSpec::from_protocol_number(proto)
            .unwrap_or_else(|| panic!("missing spec for protocol {proto}"));
        let palette = BlockPalette::for_protocol(proto)
            .unwrap_or_else(|| panic!("missing block palette for protocol {proto}"));
        assert!(palette.len() > 17_000, "proto {proto} palette too small");
        assert_eq!(palette.kind(1), SurfaceKind::Solid, "stone state 1 in proto {proto}");

        // 1.16.2–1.16.5 (751/753/754): verify `grass_path` remapped to `dirt_path` colour (not fallback grey).
        if proto <= 754 {
            let gp_state = (0..palette.len() as u32)
                .find(|&s| palette.block_name(s) == Some("minecraft:grass_path"))
                .expect("grass_path exists in 1.16.x");
            assert_eq!(palette.kind(gp_state), SurfaceKind::Solid);
            assert_ne!(palette.entry(gp_state)[..3], [0x70, 0x70, 0x70]);
        }

        let (ow_min_y, ow_height) = (spec.default_min_y, spec.default_height);
        let nether_bounds = (0, 256);
        let surface_y = ow_min_y + 64;
        // Section containing `surface_y`: section_idx = 4 (4 * 16 = 64 above min_y).
        let sec4_bytes = match spec.chunk_format {
            ChunkFormat::Pre1_17 | ChunkFormat::V1_17 => encode_section_1_16_indirect(1, 2),
            ChunkFormat::V1_18 => encode_section_1_18(1, 2),
            ChunkFormat::Modern => unreachable!(),
        };
        let sec0_bytes = match spec.chunk_format {
            ChunkFormat::Pre1_17 | ChunkFormat::V1_17 => encode_section_1_16_direct(1),
            ChunkFormat::V1_18 => encode_section_1_18(1, 1),
            ChunkFormat::Modern => unreachable!(),
        };

        let mut packets = Vec::new();
        // LOGIN-phase LoginSuccess (0x02): must NOT collide with spawn_entity_living (0x02) or named_entity_spawn (0x02).
        packets.push((0, build_login_success(&spec, steve_uuid, "Steve")));
        packets.push((
            0,
            build_login_packet(&spec, 1, (ow_min_y, ow_height), nether_bounds, "minecraft:overworld"),
        ));
        packets.push((
            0,
            build_player_info_add(&spec, &[(steve_uuid, "Steve"), (alex_uuid, "Alex")]),
        ));
        // Full chunk at (0, 0) with sparse sections 0 and 4.
        packets.push((
            100,
            build_chunk_packet(
                &spec,
                0,
                0,
                ow_min_y,
                ow_height,
                surface_y,
                true,
                &[(0, sec0_bytes), (4, sec4_bytes)],
            ),
        ));
        // For 1.16.2–1.16.5 (Pre1_17): send a partial chunk update (`groundUp = false`) adding section 1 only!
        if spec.chunk_format == ChunkFormat::Pre1_17 {
            packets.push((
                150,
                build_chunk_packet(
                    &spec,
                    0,
                    0,
                    ow_min_y,
                    ow_height,
                    surface_y,
                    false,
                    &[(1, encode_section_1_16_indirect(1, 1))],
                ),
            ));
        }
        // Single block change at (2, surface_y, 0) -> state 1 (stone)
        packets.push((200, build_single_block_change(&spec, 2, surface_y, 0, 1)));
        // Multi-block change (with notTrustEdges/suppressLightUpdates bool!) in section (0, surface_y/16, 0)
        packets.push((
            300,
            build_multi_block_change(&spec, 0, surface_y.div_euclid(16), 0, &[(3, 0, 0, 1)]),
        ));
        packets.push((350, build_update_time(&spec, 2400, 6000)));

        // Entities: player (id 10), living mob (id 20) or spawn_entity on 1.19+, and object entity (id 30)
        packets.push((
            400,
            build_named_entity_spawn(&spec, 10, alex_uuid, [4.0, surface_y as f64 + 1.0, 4.0], 64, 0),
        ));
        if spec.spawn_entity_living.is_some() {
            packets.push((
                400,
                build_spawn_entity_living(
                    &spec,
                    20,
                    mob_uuid,
                    12,
                    [8.0, surface_y as f64 + 1.0, 8.0],
                    128,
                    16,
                    192,
                ),
            ));
        } else {
            packets.push((
                400,
                build_spawn_entity(
                    &spec,
                    20,
                    mob_uuid,
                    12,
                    [8.0, surface_y as f64 + 1.0, 8.0],
                    16,
                    128,
                    192,
                ),
            ));
        }
        packets.push((
            400,
            build_spawn_entity(
                &spec,
                30,
                boat_uuid,
                7,
                [12.0, surface_y as f64 + 1.0, 12.0],
                0,
                64,
                64,
            ),
        ));
        // Move mob & player so they produce trajectories
        packets.push((700, build_rel_move(&spec, 10, 4096, 0, 0)));
        packets.push((700, build_rel_move(&spec, 20, 0, 0, 4096)));
        // Destroy object entity 30 at 1000ms (tests single-VarInt destroy_entity on 755 vs array on others)
        packets.push((1000, build_destroy_entities(&spec, &[30])));
        // Player chat + system chat
        packets.push((1200, build_player_chat_pkt(&spec, steve_uuid, "hello legacy")));
        packets.push((1300, build_system_chat_pkt(&spec, "server notice")));

        // Respawn into minecraft:the_nether (0..256) at 2000ms + nether chunk at (0, 0)
        packets.push((
            2000,
            build_respawn_packet(&spec, "minecraft:the_nether", nether_bounds),
        ));
        let nether_sec2 = match spec.chunk_format {
            ChunkFormat::Pre1_17 | ChunkFormat::V1_17 => encode_section_1_16_indirect(1, 1),
            ChunkFormat::V1_18 => encode_section_1_18(1, 1),
            ChunkFormat::Modern => unreachable!(),
        };
        packets.push((
            2100,
            build_chunk_packet(&spec, 0, 0, 0, 256, 32, true, &[(2, nether_sec2)]),
        ));

        let mcpr_path = dir.path().join(format!("synth_{proto}.mcpr"));
        write_mcpr(&mcpr_path, &spec, 3000, &packets);
        if let Ok(dump_dir) = std::env::var("MC_REPLAY_DUMP_SYNTH_DIR") {
            let _ = std::fs::create_dir_all(&dump_dir);
            let _ = std::fs::copy(&mcpr_path, Path::new(&dump_dir).join(format!("synth_{proto}.mcpr")));
        }

        // Full EditorSession pipeline!
        let session = EditorSession::open(&mcpr_path)
            .unwrap_or_else(|e| panic!("open failed for proto {proto}: {e}"));
        let summary = session
            .summary(4)
            .unwrap_or_else(|e| panic!("summary failed for proto {proto}: {e}"));

        assert_eq!(summary.protocol, Some(proto), "proto {proto}");
        assert_eq!(summary.mc_version.as_deref(), Some(spec.mc_version));
        assert!(
            summary.players.iter().any(|p| p.name == "Steve")
                && summary.players.iter().any(|p| p.name == "Alex"),
            "proto {proto}: missing players: {:?}",
            summary.players
        );
        assert!(
            summary.dimensions.contains(&"minecraft:overworld".to_owned())
                && summary.dimensions.contains(&"minecraft:the_nether".to_owned()),
            "proto {proto}: missing dimensions: {:?}",
            summary.dimensions
        );
        assert!(
            summary.events.iter().any(|e| matches!(
                &e.kind,
                GameEventKind::Chat { sender_name: Some(n), message, system: false, .. }
                if n == "Steve" && message.contains("hello legacy")
            )),
            "proto {proto}: missing player chat in {:?}",
            summary.events
        );
        assert!(
            summary.events.iter().any(|e| matches!(
                &e.kind,
                GameEventKind::Chat { message, system: true, .. }
                if message.contains("server notice")
            )),
            "proto {proto}: missing system chat in {:?}",
            summary.events
        );
        assert!(
            summary.events.iter().any(|e| matches!(
                &e.kind,
                GameEventKind::DimensionChange { dimension } if dimension == "minecraft:the_nether"
            )),
            "proto {proto}: missing nether DimensionChange"
        );

        // Verify terrain heightmap at t=500ms (Overworld, respects ow_min_y!) and t=2500ms (Nether, min_y=0!)
        let ow_map = session.terrain_map(Some((0, 0)), 2, Some(500)).unwrap().unwrap();
        assert_eq!(ow_map.min_y, surface_y as i16, "proto {proto} overworld surface height");
        let nether_map = session.terrain_map(Some((0, 0)), 2, Some(2500)).unwrap().unwrap();
        assert_eq!(nether_map.min_y, 32, "proto {proto} nether surface height");

        // Verify entities at 800ms (all 3 alive, moved) and 1100ms (entity 30 destroyed!)
        let ents_before = session.entities_at(800);
        assert_eq!(ents_before.len(), 3, "proto {proto}: expected 3 entities at 800ms");
        let alex = ents_before.iter().find(|e| e.id == 10).unwrap();
        assert!(alex.is_player && alex.name.as_deref() == Some("Alex"));
        assert!((alex.position[0] - 5.0).abs() < 1e-6);
        let mob = ents_before.iter().find(|e| e.id == 20).unwrap();
        assert!(!mob.is_player && (mob.position[2] - 9.0).abs() < 1e-6);
        assert!((mob.yaw - 180.0).abs() < 1e-3 && (mob.head_yaw - 270.0).abs() < 1e-3);

        let ents_after = session.entities_at(1100);
        assert_eq!(ents_after.len(), 2, "proto {proto}: entity 30 should be destroyed");
        assert!(ents_after.iter().all(|e| e.id != 30));

        // Verify live_terrain mesh & occupancy & exact block states (including multi_block_change & partial merge!)
        let terrain = session
            .live_terrain(500, Some((0, 0)), 2, &HashMap::new())
            .unwrap();
        assert!(terrain.colours_known, "proto {proto} should have known block colours");
        assert_eq!(terrain.chunk_count, 1, "proto {proto} chunk count");
        assert!(terrain.quad_count > 0, "proto {proto} should emit quads");

        let occ = session
            .occupancy(500, [0, surface_y, 0], [3, surface_y, 0])
            .unwrap();
        assert_eq!(occ, vec![1, 1, 1, 1], "proto {proto} occupancy across chunk+single+multi updates");

        // Direct WorldTimeline check: verify section 0 (min_y), section 1 (Pre1_17 partial merge!),
        // section 4 (surface_y), and nether respawn at 2500ms!
        let timeline = WorldTimeline::from_archive(session.archive(), None, 4).unwrap();
        let mut cursor = timeline.cursor();
        let w500 = cursor.seek_ms(500);
        assert_eq!(w500.state_at(0, ow_min_y, 0), Some(1), "proto {proto} section 0 origin");
        assert_eq!(w500.state_at(0, surface_y, 0), Some(1), "proto {proto} section 4 origin");
        assert_eq!(w500.state_at(1, surface_y, 0), Some(2), "proto {proto} section 4 (1,0,0)");
        assert_eq!(w500.state_at(2, surface_y, 0), Some(1), "proto {proto} single_block update");
        assert_eq!(w500.state_at(3, surface_y, 0), Some(1), "proto {proto} multi_block update");
        assert_eq!(w500.day_time, Some(6000), "proto {proto} update_time");
        if spec.chunk_format == ChunkFormat::Pre1_17 {
            assert_eq!(
                w500.state_at(0, ow_min_y + 16, 0),
                Some(1),
                "proto {proto} partial groundUp=false chunk merge into section 1"
            );
        }
        let w2500 = cursor.seek_ms(2500);
        assert_eq!(w2500.state_at(0, 32, 0), Some(1), "proto {proto} nether section 2 after respawn");
        assert_eq!(w2500.state_at(0, surface_y, 0), Some(0), "proto {proto} old overworld blocks cleared");

        // Also test BlockWorld::from_replay_mod_at_ms
        let direct = BlockWorld::from_replay_mod_at_ms(session.archive(), 500, 4).unwrap();
        assert_eq!(direct.state_at(3, surface_y, 0), Some(1), "proto {proto} direct from_replay_mod_at_ms");
    }
}

#[test]
fn protocol_756_supports_both_default_and_custom_datapack_min_y_height() {
    let dir = tempfile::tempdir().unwrap();
    let spec = ProtocolSpec::v1_17_1();
    let steve = [0xaa; 16];

    // Variant 2: 1.17.1 with Caves & Cliffs custom height datapack (-64..320, 24 sections)!
    let custom_bounds = (-64, 384);
    let nether_bounds = (0, 256);
    let packets = vec![
        (0, build_login_success(&spec, steve, "Steve")),
        (0, build_login_packet(&spec, 1, custom_bounds, nether_bounds, "minecraft:overworld")),
        // Sparse sections 0 (y=-64..-49) and 8 (y=64..79)
        (
            100,
            build_chunk_packet(
                &spec,
                0,
                0,
                -64,
                384,
                64,
                true,
                &[
                    (0, encode_section_1_16_indirect(1, 1)),
                    (8, encode_section_1_16_indirect(1, 2)),
                ],
            ),
        ),
        // Negative section_y = -4 (y=-64..-49) multi_block_change!
        (200, build_multi_block_change(&spec, 0, -4, 0, &[(5, 0, 5, 1)])),
    ];

    let mcpr = dir.path().join("v1_17_1_datapack.mcpr");
    write_mcpr(&mcpr, &spec, 1000, &packets);
    if let Ok(dump_dir) = std::env::var("MC_REPLAY_DUMP_SYNTH_DIR") {
        let _ = std::fs::create_dir_all(&dump_dir);
        let _ = std::fs::copy(&mcpr, Path::new(&dump_dir).join("synth_756_datapack.mcpr"));
    }

    let session = EditorSession::open(&mcpr).unwrap();
    let map = session.terrain_map(Some((0, 0)), 2, Some(500)).unwrap().unwrap();
    assert_eq!(map.min_y, 64, "1.17.1 datapack (-64..320) heightmap should decode y=64 accurately");

    let timeline = WorldTimeline::from_archive(session.archive(), None, 4).unwrap();
    let mut cursor = timeline.cursor();
    let world = cursor.seek_ms(500);
    assert_eq!(world.state_at(0, -64, 0), Some(1));
    assert_eq!(world.state_at(5, -64, 5), Some(1));
    assert_eq!(world.state_at(0, 64, 0), Some(1));
    assert_eq!(world.state_at(1, 64, 0), Some(2));
    assert_eq!(world.state_at(0, 0, 0), Some(0)); // omitted sparse section 4 is air

    let occ = session.occupancy(500, [5, -64, 5], [5, -64, 5]).unwrap();
    assert_eq!(occ, vec![1]);
}

#[test]
fn protocol_756_skips_nonzero_time_login_plugin_request_and_avoids_ghost_player() {
    let dir = tempfile::tempdir().unwrap();
    let spec = ProtocolSpec::v1_17_1();
    let player_uuid = [0x55; 16];

    // Real Fabric 1.17.1 LOGIN plugin request (0x04) at 680ms:
    //   packet_id = 0x04, messageId = VarInt(0), channel = "fabric-networking-api-v1:early_registration",
    //   plus payload bytes so that naive play-phase `named_entity_spawn` (also 0x04 in 756)
    //   would decode ghost entity id=0 with bogus coords (~6.7e223) and UUID "+fabric-networki".
    let mut login_query = vec![0x04];
    write_varint(&mut login_query, 0); // messageId = 0
    write_mc_string(&mut login_query, "fabric-networking-api-v1:early_registration");
    login_query.extend_from_slice(&[0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]);

    let packets = vec![
        (680, login_query),
        (697, build_login_success(&spec, player_uuid, "TestPlayer")),
        (780, build_login_packet(&spec, 185, (0, 256), (0, 256), "minecraft:overworld")),
        (800, build_player_info_add(&spec, &[(player_uuid, "TestPlayer")])),
        (820, build_named_entity_spawn(&spec, 185, player_uuid, [10.0, 64.0, -5.0], 64, 0)),
        (1200, build_rel_move(&spec, 185, 4096, 0, 0)),
    ];

    let mcpr = dir.path().join("v1_17_1_login_query.mcpr");
    write_mcpr(&mcpr, &spec, 2000, &packets);

    let session = EditorSession::open(&mcpr).unwrap();
    let summary = session.summary(4).unwrap();
    assert_eq!(summary.players.len(), 1);
    assert_eq!(summary.players[0].name, "TestPlayer");

    let ents = session.entities_at(1500);
    assert_eq!(ents.len(), 1, "ghost entity from login query 0x04 must not appear: {ents:?}");
    let player = &ents[0];
    assert_eq!(player.id, 185);
    assert!(player.is_player);
    assert_eq!(player.name.as_deref(), Some("TestPlayer"));
    assert!(
        player.position.iter().all(|c| c.abs() <= 3e7),
        "unexpected coordinates: {:?}",
        player.position
    );
    assert!((player.position[0] - 11.0).abs() < 1e-6);
}

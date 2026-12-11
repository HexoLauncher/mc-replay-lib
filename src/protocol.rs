//! Versioned Minecraft Play-phase clientbound packet IDs and wire layout flags
//! for Minecraft 1.16.2 through 26.4 (protocols 751, 753..=778).

use std::collections::BTreeMap;

use crate::{Metadata, ReplayArchive, ReplayError, Result};

/// Chunk packet and section wire layout family.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChunkFormat {
    /// 1.16.2–1.16.5 (751..=754): `groundUp` bool + `bitMap` VarInt + heightmaps NBT +
    /// optional `biomes` VarInt[] (when `groundUp` is true) + sparse `ChunkSectionType1_16`
    /// (blocks only, no biomes inside sections).
    Pre1_17,
    /// 1.17–1.17.1 (755..=756): `primaryBitMask` BitSet (`VarInt` len + `i64[]`) +
    /// heightmaps NBT + `biomes` VarInt[] + sparse `ChunkSectionType1_16` (blocks only).
    V1_17,
    /// 1.18–1.21.4 (757..=769): heightmaps NBT + dense `ChunkSectionType1_18`
    /// (blocks + biomes per section, length-prefixed packed arrays).
    V1_18,
    /// 1.21.5+ (770+): lengthless packed arrays; 26.1+ adds fluid count per section.
    Modern,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProtocolSpec {
    pub protocol: u32,
    pub mc_version: &'static str,
    // World packets
    pub chunk: u32,
    pub chunk_format: ChunkFormat,
    pub single_block: u32,
    pub multi_block: u32,
    /// 1.16.2–1.19.4 (751..=762): 1-byte `notTrustEdges`/`suppressLightUpdates` bool
    /// between `chunkSectionPos` and `records`.
    pub multi_block_has_trust_edges: bool,
    pub unload_chunk: u32,
    pub update_time: u32,
    pub unload_z_first: bool,
    pub time_has_tick_bool: bool,
    /// Fallback world build height bounds when no `login`/`respawn` dimension NBT is seen.
    pub default_min_y: i32,
    pub default_height: i32,
    // Entity packets
    pub spawn_entity: u32,
    /// 1.16.2–1.18.2 (751..=758): separate living mob spawn packet (merged in 1.19).
    pub spawn_entity_living: Option<u32>,
    /// 1.19+ (759+): `spawn_entity` includes a `head_yaw` byte after `pitch, yaw`.
    pub spawn_has_head_yaw: bool,
    pub named_entity_spawn: Option<u32>,
    pub entity_destroy: u32,
    /// 1.17 (755) only: `destroy_entity` carries a single VarInt ID rather than an array.
    pub destroy_single_entity: bool,
    pub entity_teleport: u32,
    pub sync_entity_position: Option<u32>,
    pub rel_move: u32,
    pub move_look: u32,
    pub look: u32,
    pub head_rotation: u32,
    pub modern_teleport: bool,
    // Game state / player / chat / dimension packets
    pub player_info: u32,
    /// 1.16.2–1.19.2 (751..=760): unified `player_info` with `action: VarInt` (0..=4).
    pub legacy_player_info: bool,
    /// 1.19–1.19.2 (759..=760): `player_info` `add_player` appends optional signature data.
    pub legacy_player_info_crypto: bool,
    pub player_remove: Option<u32>,
    pub login: u32,
    pub respawn: u32,
    /// 1.16.2–1.18.2 (751..=758): unified `chat` packet (`message`, `position`, `sender`).
    pub legacy_chat: Option<u32>,
    pub system_chat: Option<u32>,
    pub player_chat: Option<u32>,
    /// 1.16.2–1.18.2 (751..=758): `login.dimension` and `respawn.dimension` are named NBT
    /// compounds describing the dimension type (`min_y`, `height`).
    pub respawn_nbt_dim_type: bool,
    pub respawn_varint_dim_type: bool,
    pub nbt_text_components: bool,
    /// 1.21.9+: spawn-entity velocity is an `LpVec3` (1 or 6+ bytes) placed before the angles.
    pub spawn_lp_velocity: bool,
    /// 26.1+: update-time carries world clocks (`[id, total ticks, partial tick, rate]`)
    /// instead of a single day time.
    pub world_clocks: bool,
    /// 26.3+ (protocol 777+): relative moves use packed `(on_ground | step_count << 1)` +
    /// `VecDelta`, `look` puts `onGround` first, and `entity_position_sync` uses `PositionPath`.
    pub stepped_movement: bool,
    /// 26.4+ (protocol 778+): stepped `VecDelta`/`PositionPath` carry `startImmediately`
    /// and `entity_position_sync` adds `yHeadRot` after `xRot`.
    pub stepped_movement_v2: bool,
}

/// Every Minecraft network protocol supported by [`ProtocolSpec`] and the bundled block tables.
pub const SUPPORTED_PROTOCOLS: &[u32] = &[
    751, 753, 754, 755, 756, 757, 758, 759, 760, 761, 762,
    763, 764, 765, 766, 767, 768, 769, 770, 771, 772, 773, 774, 775, 776, 777, 778,
];

impl ProtocolSpec {
    pub fn for_archive(archive: &ReplayArchive) -> Result<Self> {
        let (version_str, proto_num) = match archive.metadata() {
            Metadata::Flashback(meta) => (meta.version_string.as_deref(), meta.protocol_version),
            Metadata::ReplayMod(meta) => (meta.mcversion.as_deref(), meta.protocol),
        };
        if let Some(v) = version_str
            && let Some(spec) = Self::from_version_str(v)
        {
            return Ok(spec);
        }
        if let Some(p) = proto_num
            && p > 0
            && let Some(spec) = Self::from_protocol_number(p)
        {
            return Ok(spec);
        }
        Err(ReplayError::Invalid(
            "unsupported Minecraft version or protocol for packet decoding",
        ))
    }

    pub fn from_version_str(version: &str) -> Option<Self> {
        // The release number alone: "1.21.10" must not match "1.21.1", and suffixes such
        // as "-rc1" or " (modded)" are ignored.
        let v = version.trim();
        let number = &v[..v.find(|c: char| !c.is_ascii_digit() && c != '.').unwrap_or(v.len())];
        match number.trim_end_matches('.') {
            "1.16.2" => Some(Self::v1_16_2()),
            "1.16.3" => Some(Self::v1_16_3()),
            "1.16.4" | "1.16.5" => Some(Self::v1_16_5()),
            "1.17" | "1.17.0" => Some(Self::v1_17()),
            "1.17.1" => Some(Self::v1_17_1()),
            "1.18" | "1.18.0" | "1.18.1" => Some(Self::v1_18()),
            "1.18.2" => Some(Self::v1_18_2()),
            "1.19" | "1.19.0" => Some(Self::v1_19()),
            "1.19.1" | "1.19.2" => Some(Self::v1_19_2()),
            "1.19.3" => Some(Self::v1_19_3()),
            "1.19.4" => Some(Self::v1_19_4()),
            "1.20" | "1.20.0" | "1.20.1" => Some(Self::v1_20_1()),
            "1.20.2" => Some(Self::v1_20_2()),
            "1.20.3" | "1.20.4" => Some(Self::v1_20_4()),
            "1.20.5" | "1.20.6" => Some(Self::v1_20_6()),
            "1.21" | "1.21.0" | "1.21.1" => Some(Self::v1_21_1()),
            "1.21.2" | "1.21.3" => Some(Self::v1_21_3()),
            "1.21.4" => Some(Self::v1_21_4()),
            "1.21.5" => Some(Self::v1_21_5()),
            "1.21.6" => Some(Self::v1_21_6()),
            "1.21.7" | "1.21.8" => Some(Self::v1_21_8()),
            "1.21.9" | "1.21.10" => Some(Self::v1_21_9()),
            "1.21.11" => Some(Self::v1_21_11()),
            "26.1" | "26.1.0" | "26.1.1" | "26.1.2" => Some(Self::v26_1()),
            "26.2" | "26.2.0" => Some(Self::v26_2()),
            "26.3" | "26.3.0" => Some(Self::v26_3()),
            "26.4" | "26.4.0" => Some(Self::v26_4()),
            _ => None,
        }
    }

    pub const fn supported_protocols() -> &'static [u32] {
        SUPPORTED_PROTOCOLS
    }

    pub fn from_protocol_number(protocol: u32) -> Option<Self> {
        match protocol {
            751 => Some(Self::v1_16_2()),
            753 => Some(Self::v1_16_3()),
            754 => Some(Self::v1_16_5()),
            755 => Some(Self::v1_17()),
            756 => Some(Self::v1_17_1()),
            757 => Some(Self::v1_18()),
            758 => Some(Self::v1_18_2()),
            759 => Some(Self::v1_19()),
            760 => Some(Self::v1_19_2()),
            761 => Some(Self::v1_19_3()),
            762 => Some(Self::v1_19_4()),
            763 => Some(Self::v1_20_1()),
            764 => Some(Self::v1_20_2()),
            765 => Some(Self::v1_20_4()),
            766 => Some(Self::v1_20_6()),
            767 => Some(Self::v1_21_1()),
            768 => Some(Self::v1_21_3()),
            769 => Some(Self::v1_21_4()),
            770 => Some(Self::v1_21_5()),
            771 => Some(Self::v1_21_6()),
            772 => Some(Self::v1_21_8()),
            773 => Some(Self::v1_21_9()),
            774 => Some(Self::v1_21_11()),
            775 => Some(Self::v26_1()),
            776 => Some(Self::v26_2()),
            777 => Some(Self::v26_3()),
            778 => Some(Self::v26_4()),
            _ => None,
        }
    }

    /// 1.16.2 (protocol 751, `minecraft-data` `pc/1.16.2`).
    pub const fn v1_16_2() -> Self {
        Self {
            protocol: 751,
            mc_version: "1.16.2",
            chunk: 0x20,
            chunk_format: ChunkFormat::Pre1_17,
            single_block: 0x0b,
            multi_block: 0x3b,
            multi_block_has_trust_edges: true,
            unload_chunk: 0x1c,
            update_time: 0x4e,
            unload_z_first: false,
            time_has_tick_bool: false,
            default_min_y: 0,
            default_height: 256,
            spawn_entity: 0x00,
            spawn_entity_living: Some(0x02),
            spawn_has_head_yaw: false,
            named_entity_spawn: Some(0x04),
            entity_destroy: 0x36,
            destroy_single_entity: false,
            entity_teleport: 0x56,
            sync_entity_position: None,
            rel_move: 0x27,
            move_look: 0x28,
            look: 0x29,
            head_rotation: 0x3a,
            modern_teleport: false,
            player_info: 0x32,
            legacy_player_info: true,
            legacy_player_info_crypto: false,
            player_remove: None,
            login: 0x24,
            respawn: 0x39,
            legacy_chat: Some(0x0e),
            system_chat: None,
            player_chat: None,
            respawn_nbt_dim_type: true,
            respawn_varint_dim_type: false,
            nbt_text_components: false,
            spawn_lp_velocity: false,
            world_clocks: false,
            stepped_movement: false,
            stepped_movement_v2: false,
        }
    }

    /// 1.16.3 (protocol 753, shares Play IDs and layouts with 1.16.2).
    pub const fn v1_16_3() -> Self {
        Self {
            protocol: 753,
            mc_version: "1.16.3",
            ..Self::v1_16_2()
        }
    }

    /// 1.16.4 and 1.16.5 (protocol 754, shares Play IDs and layouts with 1.16.2).
    pub const fn v1_16_5() -> Self {
        Self {
            protocol: 754,
            mc_version: "1.16.5",
            ..Self::v1_16_2()
        }
    }

    /// 1.17 (protocol 755): identical to 1.17.1 except `destroy_entity` (0x3a) is a single VarInt.
    pub const fn v1_17() -> Self {
        Self {
            protocol: 755,
            mc_version: "1.17",
            destroy_single_entity: true,
            ..Self::v1_17_1()
        }
    }

    /// 1.17.1 (protocol 756, `minecraft-data` `pc/1.17.1`).
    pub const fn v1_17_1() -> Self {
        Self {
            protocol: 756,
            mc_version: "1.17.1",
            chunk: 0x22,
            chunk_format: ChunkFormat::V1_17,
            single_block: 0x0c,
            multi_block: 0x3f,
            multi_block_has_trust_edges: true,
            unload_chunk: 0x1d,
            update_time: 0x58,
            unload_z_first: false,
            time_has_tick_bool: false,
            default_min_y: 0,
            default_height: 256,
            spawn_entity: 0x00,
            spawn_entity_living: Some(0x02),
            spawn_has_head_yaw: false,
            named_entity_spawn: Some(0x04),
            entity_destroy: 0x3a,
            destroy_single_entity: false,
            entity_teleport: 0x61,
            sync_entity_position: None,
            rel_move: 0x29,
            move_look: 0x2a,
            look: 0x2b,
            head_rotation: 0x3e,
            modern_teleport: false,
            player_info: 0x36,
            legacy_player_info: true,
            legacy_player_info_crypto: false,
            player_remove: None,
            login: 0x26,
            respawn: 0x3d,
            legacy_chat: Some(0x0f),
            system_chat: None,
            player_chat: None,
            respawn_nbt_dim_type: true,
            respawn_varint_dim_type: false,
            nbt_text_components: false,
            spawn_lp_velocity: false,
            world_clocks: false,
            stepped_movement: false,
            stepped_movement_v2: false,
        }
    }

    /// 1.18 and 1.18.1 (protocol 757, `minecraft-data` `pc/1.18`).
    pub const fn v1_18() -> Self {
        Self {
            protocol: 757,
            mc_version: "1.18",
            chunk_format: ChunkFormat::V1_18,
            update_time: 0x59,
            default_min_y: -64,
            default_height: 384,
            entity_teleport: 0x62,
            ..Self::v1_17_1()
        }
    }

    /// 1.18.2 (protocol 758, shares Play IDs and layouts with 1.18).
    pub const fn v1_18_2() -> Self {
        Self {
            protocol: 758,
            mc_version: "1.18.2",
            ..Self::v1_18()
        }
    }

    /// 1.19 (protocol 759, `minecraft-data` `pc/1.19`).
    pub const fn v1_19() -> Self {
        Self {
            protocol: 759,
            mc_version: "1.19",
            chunk: 0x1f,
            chunk_format: ChunkFormat::V1_18,
            single_block: 0x09,
            multi_block: 0x3d,
            multi_block_has_trust_edges: true,
            unload_chunk: 0x1a,
            update_time: 0x59,
            unload_z_first: false,
            time_has_tick_bool: false,
            default_min_y: -64,
            default_height: 384,
            spawn_entity: 0x00,
            spawn_entity_living: None,
            spawn_has_head_yaw: true,
            named_entity_spawn: Some(0x02),
            entity_destroy: 0x38,
            destroy_single_entity: false,
            entity_teleport: 0x63,
            sync_entity_position: None,
            rel_move: 0x26,
            move_look: 0x27,
            look: 0x28,
            head_rotation: 0x3c,
            modern_teleport: false,
            player_info: 0x34,
            legacy_player_info: true,
            legacy_player_info_crypto: true,
            player_remove: None,
            login: 0x23,
            respawn: 0x3b,
            legacy_chat: None,
            system_chat: Some(0x5f),
            player_chat: Some(0x30),
            respawn_nbt_dim_type: false,
            respawn_varint_dim_type: false,
            nbt_text_components: false,
            spawn_lp_velocity: false,
            world_clocks: false,
            stepped_movement: false,
            stepped_movement_v2: false,
        }
    }

    /// 1.19.1 and 1.19.2 (protocol 760, `minecraft-data` `pc/1.19.2`).
    pub const fn v1_19_2() -> Self {
        Self {
            protocol: 760,
            mc_version: "1.19.2",
            chunk: 0x21,
            single_block: 0x09,
            multi_block: 0x40,
            unload_chunk: 0x1c,
            update_time: 0x5c,
            entity_destroy: 0x3b,
            entity_teleport: 0x66,
            rel_move: 0x28,
            move_look: 0x29,
            look: 0x2a,
            head_rotation: 0x3f,
            player_info: 0x37,
            login: 0x25,
            respawn: 0x3e,
            system_chat: Some(0x62),
            player_chat: Some(0x33),
            ..Self::v1_19()
        }
    }

    /// 1.19.3 (protocol 761, `minecraft-data` `pc/1.19.3`).
    pub const fn v1_19_3() -> Self {
        Self {
            protocol: 761,
            mc_version: "1.19.3",
            chunk: 0x20,
            single_block: 0x09,
            multi_block: 0x3f,
            unload_chunk: 0x1b,
            update_time: 0x5a,
            spawn_entity: 0x00,
            named_entity_spawn: Some(0x02),
            entity_destroy: 0x3a,
            entity_teleport: 0x64,
            rel_move: 0x27,
            move_look: 0x28,
            look: 0x29,
            head_rotation: 0x3e,
            player_info: 0x36,
            legacy_player_info: false,
            legacy_player_info_crypto: false,
            player_remove: Some(0x35),
            login: 0x24,
            respawn: 0x3d,
            system_chat: Some(0x60),
            player_chat: Some(0x31),
            ..Self::v1_19()
        }
    }

    /// 1.19.4 (protocol 762, `minecraft-data` `pc/1.19.4`).
    pub const fn v1_19_4() -> Self {
        Self {
            protocol: 762,
            mc_version: "1.19.4",
            multi_block_has_trust_edges: true,
            ..Self::v1_20_1()
        }
    }

    pub const fn v1_20_1() -> Self {
        Self {
            protocol: 763,
            mc_version: "1.20.1",
            chunk: 0x24,
            chunk_format: ChunkFormat::V1_18,
            single_block: 0x0a,
            multi_block: 0x43,
            multi_block_has_trust_edges: false,
            unload_chunk: 0x1e,
            update_time: 0x5e,
            unload_z_first: false,
            time_has_tick_bool: false,
            default_min_y: -64,
            default_height: 384,
            spawn_entity: 0x01,
            spawn_entity_living: None,
            spawn_has_head_yaw: true,
            named_entity_spawn: Some(0x03),
            entity_destroy: 0x3e,
            destroy_single_entity: false,
            entity_teleport: 0x68,
            sync_entity_position: None,
            rel_move: 0x2b,
            move_look: 0x2c,
            look: 0x2d,
            head_rotation: 0x42,
            modern_teleport: false,
            player_info: 0x3a,
            legacy_player_info: false,
            legacy_player_info_crypto: false,
            player_remove: Some(0x39),
            login: 0x28,
            respawn: 0x41,
            legacy_chat: None,
            system_chat: Some(0x64),
            player_chat: Some(0x35),
            respawn_nbt_dim_type: false,
            respawn_varint_dim_type: false,
            nbt_text_components: false,
            spawn_lp_velocity: false,
            world_clocks: false,
            stepped_movement: false,
            stepped_movement_v2: false,
        }
    }

    pub const fn v1_20_2() -> Self {
        Self {
            protocol: 764,
            mc_version: "1.20.2",
            chunk: 0x25,
            single_block: 0x09,
            multi_block: 0x45,
            unload_chunk: 0x1f,
            update_time: 0x60,
            unload_z_first: true,
            named_entity_spawn: None,
            entity_destroy: 0x40,
            entity_teleport: 0x6b,
            rel_move: 0x2c,
            move_look: 0x2d,
            look: 0x2e,
            head_rotation: 0x44,
            player_info: 0x3c,
            player_remove: Some(0x3b),
            login: 0x29,
            respawn: 0x43,
            system_chat: Some(0x67),
            player_chat: Some(0x37),
            ..Self::v1_20_1()
        }
    }

    pub const fn v1_20_4() -> Self {
        Self {
            protocol: 765,
            mc_version: "1.20.4",
            multi_block: 0x47,
            update_time: 0x62,
            entity_teleport: 0x6d,
            head_rotation: 0x46,
            respawn: 0x45,
            system_chat: Some(0x69),
            nbt_text_components: true,
            ..Self::v1_20_2()
        }
    }

    pub const fn v1_20_6() -> Self {
        Self {
            protocol: 766,
            mc_version: "1.20.6",
            chunk: 0x27,
            multi_block: 0x49,
            unload_chunk: 0x21,
            update_time: 0x64,
            entity_destroy: 0x42,
            entity_teleport: 0x70,
            rel_move: 0x2e,
            move_look: 0x2f,
            look: 0x30,
            head_rotation: 0x48,
            player_info: 0x3e,
            player_remove: Some(0x3d),
            login: 0x2b,
            respawn: 0x47,
            system_chat: Some(0x6c),
            player_chat: Some(0x39),
            respawn_varint_dim_type: true,
            ..Self::v1_20_4()
        }
    }

    pub const fn v1_21_1() -> Self {
        Self {
            protocol: 767,
            mc_version: "1.21.1",
            ..Self::v1_20_6()
        }
    }

    pub const fn v1_21_3() -> Self {
        Self {
            protocol: 768,
            mc_version: "1.21.3",
            chunk: 0x28,
            multi_block: 0x4e,
            unload_chunk: 0x22,
            update_time: 0x6b,
            time_has_tick_bool: true,
            entity_destroy: 0x47,
            entity_teleport: 0x77,
            sync_entity_position: Some(0x20),
            rel_move: 0x2f,
            move_look: 0x30,
            look: 0x32,
            head_rotation: 0x4d,
            modern_teleport: true,
            player_info: 0x40,
            player_remove: Some(0x3f),
            login: 0x2c,
            respawn: 0x4c,
            system_chat: Some(0x73),
            player_chat: Some(0x3b),
            ..Self::v1_20_6()
        }
    }

    pub const fn v1_21_4() -> Self {
        Self {
            protocol: 769,
            mc_version: "1.21.4",
            ..Self::v1_21_3()
        }
    }

    pub const fn v1_21_5() -> Self {
        Self {
            protocol: 770,
            mc_version: "1.21.5",
            chunk: 0x27,
            chunk_format: ChunkFormat::Modern,
            single_block: 0x08,
            multi_block: 0x4d,
            unload_chunk: 0x21,
            update_time: 0x6a,
            entity_destroy: 0x46,
            entity_teleport: 0x76,
            sync_entity_position: Some(0x1f),
            rel_move: 0x2e,
            move_look: 0x2f,
            look: 0x31,
            head_rotation: 0x4c,
            player_info: 0x3f,
            player_remove: Some(0x3e),
            login: 0x2b,
            respawn: 0x4b,
            system_chat: Some(0x72),
            player_chat: Some(0x3a),
            ..Self::v1_21_3()
        }
    }

    /// 1.21.6 kept 1.21.5's packet IDs and layouts.
    pub const fn v1_21_6() -> Self {
        Self {
            protocol: 771,
            mc_version: "1.21.6",
            ..Self::v1_21_5()
        }
    }

    /// 1.21.7 and 1.21.8.
    pub const fn v1_21_8() -> Self {
        Self {
            protocol: 772,
            mc_version: "1.21.8",
            ..Self::v1_21_5()
        }
    }

    /// 1.21.9 and 1.21.10: most IDs moved by five or so, and spawn velocity became an `LpVec3`.
    pub const fn v1_21_9() -> Self {
        Self {
            protocol: 773,
            mc_version: "1.21.9",
            chunk: 0x2c,
            multi_block: 0x52,
            unload_chunk: 0x25,
            update_time: 0x6f,
            entity_destroy: 0x4b,
            entity_teleport: 0x7b,
            sync_entity_position: Some(0x23),
            rel_move: 0x33,
            move_look: 0x34,
            look: 0x36,
            head_rotation: 0x51,
            player_info: 0x44,
            player_remove: Some(0x43),
            login: 0x30,
            respawn: 0x50,
            system_chat: Some(0x77),
            player_chat: Some(0x3f),
            spawn_lp_velocity: true,
            ..Self::v1_21_5()
        }
    }

    pub const fn v1_21_11() -> Self {
        Self {
            protocol: 774,
            mc_version: "1.21.11",
            ..Self::v1_21_9()
        }
    }

    /// 26.1, 26.1.1 and 26.1.2.
    pub const fn v26_1() -> Self {
        Self {
            protocol: 775,
            mc_version: "26.1",
            chunk: 0x2d,
            multi_block: 0x54,
            update_time: 0x71,
            time_has_tick_bool: false,
            entity_destroy: 0x4d,
            entity_teleport: 0x7d,
            rel_move: 0x35,
            move_look: 0x36,
            look: 0x38,
            head_rotation: 0x53,
            player_info: 0x46,
            player_remove: Some(0x45),
            login: 0x31,
            respawn: 0x52,
            system_chat: Some(0x79),
            player_chat: Some(0x41),
            world_clocks: true,
            ..Self::v1_21_9()
        }
    }

    /// 26.2 (protocol 776, from Mojang server `--reports`).
    pub const fn v26_2() -> Self {
        Self {
            protocol: 776,
            mc_version: "26.2",
            ..Self::v26_1()
        }
    }

    /// 26.3 (protocol 777, from Mojang server `--reports`).
    pub const fn v26_3() -> Self {
        Self {
            protocol: 777,
            mc_version: "26.3",
            chunk: 0x2e,
            multi_block: 0x56,
            unload_chunk: 0x26,
            update_time: 0x73,
            entity_destroy: 0x4e,
            entity_teleport: 0x80,
            rel_move: 0x36,
            move_look: 0x37,
            look: 0x39,
            head_rotation: 0x55,
            player_info: 0x47,
            player_remove: Some(0x46),
            login: 0x32,
            respawn: 0x54,
            system_chat: Some(0x7c),
            player_chat: Some(0x42),
            stepped_movement: true,
            ..Self::v26_1()
        }
    }

    /// 26.4 (protocol 778, from Mojang server `--reports`).
    pub const fn v26_4() -> Self {
        Self {
            protocol: 778,
            mc_version: "26.4",
            chunk: 0x2f,
            single_block: 0x09,
            multi_block: 0x57,
            unload_chunk: 0x27,
            update_time: 0x74,
            entity_destroy: 0x4f,
            entity_teleport: 0x81,
            sync_entity_position: Some(0x24),
            rel_move: 0x37,
            move_look: 0x38,
            look: 0x3a,
            head_rotation: 0x56,
            player_info: 0x48,
            player_remove: Some(0x47),
            login: 0x33,
            respawn: 0x55,
            system_chat: Some(0x7d),
            player_chat: Some(0x43),
            stepped_movement_v2: true,
            ..Self::v26_3()
        }
    }

    pub fn accepts_entity_packet(&self, id: u32) -> bool {
        id == self.spawn_entity
            || self.spawn_entity_living == Some(id)
            || self.named_entity_spawn == Some(id)
            || id == self.entity_destroy
            || id == self.entity_teleport
            || self.sync_entity_position == Some(id)
            || id == self.rel_move
            || id == self.move_look
            || id == self.look
            || id == self.head_rotation
    }

    pub fn accepts_world_packet(&self, id: u32) -> bool {
        id == self.single_block
            || id == self.multi_block
            || id == self.unload_chunk
            || id == self.update_time
    }
}

pub fn format_uuid(bytes: &[u8; 16]) -> String {
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15]
    )
}

/// Dimension metadata extracted from a Play `login` packet (1.16.2–1.20.1).
#[derive(Debug, Clone, Default)]
pub(crate) struct LoginDimensionInfo {
    pub world_names: Vec<String>,
    pub current_world: Option<String>,
    pub current_bounds: Option<(i32, i32)>,
    pub codec_bounds: BTreeMap<String, (i32, i32)>,
}

/// Parses dimension build-height bounds `(min_y, height)` from a Play `respawn`
/// packet body (without the leading packet ID).
pub(crate) fn parse_respawn_bounds(
    body: &[u8],
    spec: &ProtocolSpec,
    codec_bounds: &BTreeMap<String, (i32, i32)>,
) -> Option<(i32, i32)> {
    let mut at = 0usize;
    if spec.respawn_nbt_dim_type {
        let (min_y, height) = read_named_nbt_dim_bounds(body, &mut at)?;
        let _world_name = read_mc_string_p(body, &mut at, 256)?;
        return Some((
            min_y.unwrap_or(spec.default_min_y),
            height.unwrap_or(spec.default_height),
        ));
    }
    let dim_type_name = if spec.respawn_varint_dim_type {
        read_varint_p(body, &mut at)?;
        None
    } else {
        Some(read_mc_string_p(body, &mut at, 256)?)
    };
    let _world_name = read_mc_string_p(body, &mut at, 256)?;
    dim_type_name
        .as_deref()
        .and_then(|k| codec_bounds.get(k).copied())
}

/// Returns true if `packet` matches a Replay Mod `fileFormatVersion >= 14` LOGIN-phase
/// `LoginSuccess` packet (`0x02`, 16-byte UUID, username, optional 1.19+ properties).
pub(crate) fn looks_like_login_success(packet: &[u8]) -> bool {
    if packet.first() != Some(&0x02) || packet.len() < 18 {
        return false;
    }
    let mut at = 1 + 16; // id + UUID
    let Some(name_len) = read_varint_p(packet, &mut at).map(|v| v as usize) else {
        return false;
    };
    if !(1..=16).contains(&name_len) {
        return false;
    }
    let Some(name_bytes) = packet.get(at..at + name_len) else {
        return false;
    };
    if !name_bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return false;
    }
    at += name_len;
    if at == packet.len() {
        return true; // 1.16–1.18.2 LoginSuccess ends right after username
    }
    // 1.19+: VarInt property count, each (name, value, bool has_sig, [sig]).
    let Some(prop_count) = read_varint_p(packet, &mut at) else {
        return false;
    };
    if prop_count > 32 {
        return false;
    }
    for _ in 0..prop_count {
        if read_mc_string_p(packet, &mut at, 128).is_none()
            || read_mc_string_p(packet, &mut at, 32_768).is_none()
        {
            return false;
        }
        let Some(&has_sig) = packet.get(at) else {
            return false;
        };
        if has_sig > 1 {
            return false;
        }
        at += 1;
        if has_sig == 1 && read_mc_string_p(packet, &mut at, 32_768).is_none() {
            return false;
        }
    }
    at == packet.len()
}

/// Parses `worldNames`, `dimensionCodec` bounds, current `dimension` bounds, and `worldName`
/// from a 1.16.2–1.20.1 Play `login` packet body (without the leading packet ID).
pub(crate) fn parse_legacy_login_dimensions(
    body: &[u8],
    spec: &ProtocolSpec,
) -> Option<LoginDimensionInfo> {
    // 1.16.2–1.20.1: entityId (i32) + isHardcore (bool) + gameMode (u8) + prevGameMode (i8/u8) = 7 bytes.
    if body.len() < 8 {
        return None;
    }
    let mut at = 7;
    let count = read_varint_p(body, &mut at)? as usize;
    if count > 64 {
        return None;
    }
    let mut world_names = Vec::with_capacity(count);
    for _ in 0..count {
        world_names.push(read_mc_string_p(body, &mut at, 256)?);
    }
    let codec_bounds = read_named_nbt_dim_codec_bounds(body, &mut at)?;
    let (dim_bounds, dim_type_name) = if spec.respawn_nbt_dim_type {
        // 1.16.2–1.18.2: `dimension` is an inline named NBT compound.
        let (min_y, height) = read_named_nbt_dim_bounds(body, &mut at)?;
        (
            Some((
                min_y.unwrap_or(spec.default_min_y),
                height.unwrap_or(spec.default_height),
            )),
            None,
        )
    } else {
        // 1.19–1.20.1: `worldType` is a String key into `dimensionCodec`.
        let key = read_mc_string_p(body, &mut at, 256)?;
        let bounds = codec_bounds.get(&key).copied();
        (bounds, Some(key))
    };
    let current_world = read_mc_string_p(body, &mut at, 256);
    let current_bounds = dim_bounds.or_else(|| {
        dim_type_name
            .as_deref()
            .and_then(|k| codec_bounds.get(k).copied())
    });
    Some(LoginDimensionInfo {
        world_names,
        current_world,
        current_bounds,
        codec_bounds,
    })
}

/// Reads a Minecraft named root NBT Compound (`0x0a + u16 name_len + name + fields + 0x00`)
/// and extracts top-level `min_y` and `height` `TAG_Int` fields if present.
pub(crate) fn read_named_nbt_dim_bounds(
    bytes: &[u8],
    at: &mut usize,
) -> Option<(Option<i32>, Option<i32>)> {
    if *bytes.get(*at)? != 10 {
        return None;
    }
    *at += 1;
    let _root_name = read_nbt_utf8_p(bytes, at)?;
    let mut min_y = None;
    let mut height = None;
    loop {
        let child_id = *bytes.get(*at)?;
        *at += 1;
        if child_id == 0 {
            break;
        }
        let name = read_nbt_utf8_p(bytes, at)?;
        if child_id == 3 && name == "min_y" {
            min_y = Some(read_i32_p(bytes, at)?);
        } else if child_id == 3 && name == "height" {
            height = Some(read_i32_p(bytes, at)?);
        } else {
            skip_nbt_payload_p(bytes, at, child_id, 0)?;
        }
    }
    Some((min_y, height))
}

/// Reads a `dimensionCodec` named root NBT Compound and extracts `name -> (min_y, height)`
/// from `minecraft:dimension_type -> value -> [{ name, element: { min_y, height } }]`.
pub(crate) fn read_named_nbt_dim_codec_bounds(
    bytes: &[u8],
    at: &mut usize,
) -> Option<BTreeMap<String, (i32, i32)>> {
    if *bytes.get(*at)? != 10 {
        return None;
    }
    *at += 1;
    let _root_name = read_nbt_utf8_p(bytes, at)?;
    let mut map = BTreeMap::new();
    loop {
        let child_id = *bytes.get(*at)?;
        *at += 1;
        if child_id == 0 {
            break;
        }
        let name = read_nbt_utf8_p(bytes, at)?;
        if child_id == 10 && (name == "minecraft:dimension_type" || name == "dimension_type") {
            read_dim_type_registry_compound(bytes, at, &mut map)?;
        } else {
            skip_nbt_payload_p(bytes, at, child_id, 0)?;
        }
    }
    Some(map)
}

fn read_dim_type_registry_compound(
    bytes: &[u8],
    at: &mut usize,
    out: &mut BTreeMap<String, (i32, i32)>,
) -> Option<()> {
    loop {
        let child_id = *bytes.get(*at)?;
        *at += 1;
        if child_id == 0 {
            return Some(());
        }
        let name = read_nbt_utf8_p(bytes, at)?;
        if child_id == 9 && name == "value" {
            let elem_id = *bytes.get(*at)?;
            *at += 1;
            let len = read_i32_p(bytes, at)?;
            if len < 0 || len > 1024 {
                return None;
            }
            for _ in 0..len {
                if elem_id == 10 {
                    read_dim_type_entry_compound(bytes, at, out)?;
                } else {
                    skip_nbt_payload_p(bytes, at, elem_id, 1)?;
                }
            }
        } else {
            skip_nbt_payload_p(bytes, at, child_id, 1)?;
        }
    }
}

fn read_dim_type_entry_compound(
    bytes: &[u8],
    at: &mut usize,
    out: &mut BTreeMap<String, (i32, i32)>,
) -> Option<()> {
    let mut entry_name = None;
    let mut bounds = None;
    loop {
        let child_id = *bytes.get(*at)?;
        *at += 1;
        if child_id == 0 {
            break;
        }
        let name = read_nbt_utf8_p(bytes, at)?;
        if child_id == 8 && name == "name" {
            entry_name = Some(read_nbt_utf8_p(bytes, at)?);
        } else if child_id == 10 && name == "element" {
            let mut min_y = None;
            let mut height = None;
            loop {
                let f_id = *bytes.get(*at)?;
                *at += 1;
                if f_id == 0 {
                    break;
                }
                let f_name = read_nbt_utf8_p(bytes, at)?;
                if f_id == 3 && f_name == "min_y" {
                    min_y = Some(read_i32_p(bytes, at)?);
                } else if f_id == 3 && f_name == "height" {
                    height = Some(read_i32_p(bytes, at)?);
                } else {
                    skip_nbt_payload_p(bytes, at, f_id, 2)?;
                }
            }
            if let (Some(y), Some(h)) = (min_y, height) {
                bounds = Some((y, h));
            }
        } else {
            skip_nbt_payload_p(bytes, at, child_id, 2)?;
        }
    }
    if let (Some(name), Some(b)) = (entry_name, bounds) {
        out.insert(name, b);
    }
    Some(())
}

fn skip_nbt_payload_p(bytes: &[u8], at: &mut usize, tag_id: u8, depth: usize) -> Option<()> {
    if depth > 64 {
        return None;
    }
    match tag_id {
        0 => Some(()),
        1 => {
            bytes.get(*at)?;
            *at += 1;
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
            let len = read_i32_p(bytes, at)?;
            if len < 0 {
                return None;
            }
            *at = at.checked_add(len as usize)?;
            bytes.get(..*at)?;
            Some(())
        }
        8 => {
            let len = read_u16_p(bytes, at)? as usize;
            *at = at.checked_add(len)?;
            bytes.get(..*at)?;
            Some(())
        }
        9 => {
            let elem_id = *bytes.get(*at)?;
            *at += 1;
            let len = read_i32_p(bytes, at)?;
            if len < 0 {
                return None;
            }
            for _ in 0..len {
                skip_nbt_payload_p(bytes, at, elem_id, depth + 1)?;
            }
            Some(())
        }
        10 => {
            loop {
                let child_id = *bytes.get(*at)?;
                *at += 1;
                if child_id == 0 {
                    return Some(());
                }
                let name_len = read_u16_p(bytes, at)? as usize;
                *at = at.checked_add(name_len)?;
                bytes.get(..*at)?;
                skip_nbt_payload_p(bytes, at, child_id, depth + 1)?;
            }
        }
        11 => {
            let len = read_i32_p(bytes, at)?;
            if len < 0 {
                return None;
            }
            *at = at.checked_add((len as usize).checked_mul(4)?)?;
            bytes.get(..*at)?;
            Some(())
        }
        12 => {
            let len = read_i32_p(bytes, at)?;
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

fn read_u16_p(bytes: &[u8], at: &mut usize) -> Option<u16> {
    let end = at.checked_add(2)?;
    let val = u16::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(val)
}

fn read_i32_p(bytes: &[u8], at: &mut usize) -> Option<i32> {
    let end = at.checked_add(4)?;
    let val = i32::from_be_bytes(bytes.get(*at..end)?.try_into().ok()?);
    *at = end;
    Some(val)
}

fn read_nbt_utf8_p(bytes: &[u8], at: &mut usize) -> Option<String> {
    let len = read_u16_p(bytes, at)? as usize;
    let end = at.checked_add(len)?;
    let s = String::from_utf8_lossy(bytes.get(*at..end)?).into_owned();
    *at = end;
    Some(s)
}

fn read_mc_string_p(bytes: &[u8], at: &mut usize, max_bytes: usize) -> Option<String> {
    let len = read_varint_p(bytes, at)? as usize;
    if len > max_bytes {
        return None;
    }
    let end = at.checked_add(len)?;
    let s = std::str::from_utf8(bytes.get(*at..end)?).ok()?.to_owned();
    *at = end;
    Some(s)
}

fn read_varint_p(bytes: &[u8], at: &mut usize) -> Option<u32> {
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
    fn resolves_versions_and_protocols_across_1_20_and_1_21() {
        assert_eq!(
            ProtocolSpec::from_version_str("1.20.4").unwrap().protocol,
            765
        );
        assert_eq!(
            ProtocolSpec::from_version_str("1.21.4").unwrap().chunk,
            0x28
        );
        assert_eq!(
            ProtocolSpec::from_protocol_number(766).unwrap().mc_version,
            "1.20.6"
        );
        assert_eq!(
            ProtocolSpec::from_protocol_number(770).unwrap().mc_version,
            "1.21.5"
        );
        assert!(
            ProtocolSpec::from_version_str("1.20.1")
                .unwrap()
                .named_entity_spawn
                .is_some()
        );
        assert!(
            ProtocolSpec::from_version_str("1.21.4")
                .unwrap()
                .modern_teleport
        );
    }

    #[test]
    fn resolves_1_21_6_through_26_1() {
        for (version, protocol) in [("1.21.1", 767), ("1.21.6", 771), ("1.21.8", 772), ("1.21.10", 773), ("1.21.11", 774), ("26.1.2", 775), ("1.20.1-rc1", 763)] {
            assert_eq!(ProtocolSpec::from_version_str(version).unwrap().protocol, protocol, "{version}");
            assert_eq!(ProtocolSpec::from_protocol_number(protocol).unwrap().protocol, protocol);
        }
        let v26 = ProtocolSpec::from_version_str("26.1").unwrap();
        assert_eq!((v26.chunk, v26.update_time, v26.player_info), (0x2d, 0x71, 0x46));
        assert!(v26.spawn_lp_velocity && v26.world_clocks);
        let v1219 = ProtocolSpec::from_protocol_number(773).unwrap();
        assert!(v1219.spawn_lp_velocity && !v1219.world_clocks);
        assert!(!ProtocolSpec::v1_21_8().spawn_lp_velocity);
    }

    #[test]
    fn resolves_26_2_through_26_4_and_supported_protocols() {
        for &proto in ProtocolSpec::supported_protocols() {
            assert_eq!(ProtocolSpec::from_protocol_number(proto).unwrap().protocol, proto);
        }
        assert_eq!(ProtocolSpec::supported_protocols().first(), Some(&751));
        assert_eq!(ProtocolSpec::supported_protocols().last(), Some(&778));

        let v262 = ProtocolSpec::from_version_str("26.2").unwrap();
        assert_eq!(v262.protocol, 776);
        assert_eq!((v262.chunk, v262.update_time, v262.entity_teleport), (0x2d, 0x71, 0x7d));
        assert!(v262.world_clocks && !v262.stepped_movement && !v262.stepped_movement_v2);

        let v263 = ProtocolSpec::from_version_str("26.3").unwrap();
        assert_eq!(v263.protocol, 777);
        assert_eq!((v263.chunk, v263.update_time, v263.rel_move, v263.entity_teleport), (0x2e, 0x73, 0x36, 0x80));
        assert!(v263.stepped_movement && !v263.stepped_movement_v2);

        let v264 = ProtocolSpec::from_version_str("26.4").unwrap();
        assert_eq!(v264.protocol, 778);
        assert_eq!((v264.chunk, v264.single_block, v264.sync_entity_position, v264.entity_teleport), (0x2f, 0x09, Some(0x24), 0x81));
        assert!(v264.stepped_movement && v264.stepped_movement_v2);
    }
}

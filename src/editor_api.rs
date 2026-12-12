//! High-level backend session and DTOs for the replay editor UI and launcher IPC.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::archive_edit::{ArchiveEdits, MaskSchedule, save_replay_edits};
use crate::camera::CameraTrack;
use crate::entities::EntityTimeline;
use crate::free_camera::{FreeCameraKeyframe, FreeCameraPose, FreeCameraTrack};
use crate::gamestate::{EntityTrajectory, GameEventKind, PlayerProfile, ReplayGameState, TimedGameEvent};
use crate::protocol::format_uuid;
use crate::protocol::ProtocolSpec;
use crate::terrain::{BlockPalette, SurfaceKind, SurfaceScene};
use crate::voxel::{MeshCache, encode_meshes};
use crate::world::{OwnedWorldCursor, WorldTimeline};
use crate::timeline_io::{
    ReplayModTimelines, camera_track_to_markers, flashback_editor_state_to_track,
    markers_to_camera_track, merge_flashback_editor_state, serialize_replay_mod_markers,
    track_to_flashback_editor_state,
};
use crate::{Marker, Metadata, ReplayArchive, ReplayError, ReplayFormat, Result};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditorSegmentDto {
    pub entry_name: String,
    pub start_tick: u64,
    pub duration_ticks: u64,
    pub start_ms: u64,
    pub duration_ms: u64,
    pub force_play_snapshot: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TerrainMapDto {
    pub center_chunk: [i32; 2],
    pub radius: i32,
    pub min_x: i32,
    pub min_z: i32,
    pub width: u32,
    pub depth: u32,
    pub step: u32,
    pub min_y: i16,
    pub max_y: i16,
    pub chunk_count: usize,
    pub chunks: Vec<[i32; 2]>,
    /// Row-major (`z` outer, `x` inner) heights; `i16::MIN` (-32768) marks unloaded columns.
    pub heights: Vec<i16>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveEntityDto {
    pub id: u32,
    pub uuid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub is_player: bool,
    pub type_id: u32,
    pub position: [f64; 3],
    pub yaw: f32,
    pub pitch: f32,
    pub head_yaw: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimension: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditorReplaySummary {
    pub format: ReplayFormat,
    pub path: String,
    pub file_name: String,
    pub is_uploaded_temp: bool,
    pub duration_ms: u64,
    pub mc_version: Option<String>,
    pub protocol: Option<u32>,
    pub world_name: Option<String>,
    pub server_name: Option<String>,
    pub singleplayer: Option<bool>,
    pub segments: Vec<EditorSegmentDto>,
    pub markers: Vec<Marker>,
    pub players: Vec<PlayerProfile>,
    pub dimensions: Vec<String>,
    pub events: Vec<TimedGameEvent>,
    pub trajectories: Vec<EntityTrajectory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub embedded_track: Option<FreeCameraTrack>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terrain: Option<TerrainMapDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mask: Option<MaskSchedule>,
}

/// A path as the OS spells it (Flashback lists recordings with `\` on Windows).
fn native_path_string(path: &Path) -> String {
    path.to_string_lossy().replace(['/', '\\'], std::path::MAIN_SEPARATOR_STR)
}

/// Files written by `EditorSession::save_to_path`.
#[derive(Debug, Clone)]
pub struct SaveOutcome {
    pub archive: PathBuf,
    /// Flashback's editor state file holding the camera path, when written.
    pub flashback_editor_state: Option<PathBuf>,
}

pub struct EditorSession {
    path: PathBuf,
    display_name: String,
    is_uploaded_temp: bool,
    archive: ReplayArchive,
    entity_timeline: Arc<Option<EntityTimeline>>,
    game_state: Arc<ReplayGameState>,
    player_map: Arc<BTreeMap<String, String>>,
    /// Decoded block world for the live terrain map, built on first use.
    live_world: Arc<Mutex<Option<LiveWorld>>>,
}

struct LiveWorld {
    cursor: OwnedWorldCursor,
    cache: MeshCache,
    palette: Option<&'static BlockPalette>,
}

impl EditorSession {
    /// The dimension the recording player is in at `time_ms`.
    pub fn dimension_at(&self, time_ms: u64) -> Option<&str> {
        let mut current = None;
        for event in &self.game_state.events {
            if event.time_ms > time_ms {
                break;
            }
            if let GameEventKind::DimensionChange { dimension } = &event.kind {
                current = Some(dimension.as_str());
            }
        }
        current.or_else(|| match self.game_state.dimensions.as_slice() {
            [only] => Some(only.as_str()),
            _ => None,
        })
    }
}

/// Result of [`EditorSession::live_terrain`].
pub struct LiveTerrain {
    /// [`encode_meshes`] payload.
    pub bytes: Vec<u8>,
    pub chunk_count: usize,
    /// Chunks whose mesh was sent (the rest the client already has).
    pub sent_chunks: usize,
    pub quad_count: usize,
    /// Chunks loaded in the recording at this time, before the radius filter.
    pub loaded_chunks: usize,
    pub colours_known: bool,
    pub elapsed_ms: f64,
}

impl Drop for EditorSession {
    fn drop(&mut self) {
        if self.is_uploaded_temp && release_upload(&self.path) {
            let _ = fs::remove_file(&self.path);
        }
    }
}

/// Sessions using each uploaded temp file. Uploads of the same bytes share one file, so
/// a session closed after its replacement opened must not delete it.
static UPLOAD_USERS: std::sync::Mutex<Vec<(PathBuf, usize)>> = std::sync::Mutex::new(Vec::new());

fn retain_upload(path: &Path) {
    let mut users = UPLOAD_USERS.lock().unwrap_or_else(|e| e.into_inner());
    match users.iter_mut().find(|(p, _)| p == path) {
        Some((_, n)) => *n += 1,
        None => users.push((path.to_path_buf(), 1)),
    }
}

/// True when the last session using `path` is gone.
fn release_upload(path: &Path) -> bool {
    let mut users = UPLOAD_USERS.lock().unwrap_or_else(|e| e.into_inner());
    let Some(i) = users.iter().position(|(p, _)| p == path) else { return true };
    users[i].1 -= 1;
    if users[i].1 > 0 {
        return false;
    }
    users.remove(i);
    true
}

/// FNV-1a: names uploaded temp files by content.
fn content_hash(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |h, b| (h ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3))
}

impl EditorSession {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref().to_path_buf();
        let display_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.to_string_lossy().into_owned());
        Self::open_internal(path, display_name, false)
    }

    pub fn from_uploaded_bytes(file_name: &str, bytes: &[u8]) -> Result<Self> {
        let clean_name: String = file_name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
            .collect();
        let safe_name = if clean_name.is_empty() {
            "uploaded_replay.zip".to_owned()
        } else {
            clean_name
        };
        // Named by content: the same recording uploaded again gets the same path, so the
        // preview client finds the quick-seek index Replay Mod cached for that path
        // (building it takes minutes for long multiplayer recordings).
        let hash = content_hash(bytes);
        let temp_path = std::env::temp_dir().join(format!("mc-replay-upload-{hash:016x}-{safe_name}"));
        let same = fs::metadata(&temp_path).is_ok_and(|m| m.len() == bytes.len() as u64);
        if !same {
            fs::write(&temp_path, bytes)?;
        }
        retain_upload(&temp_path);
        match Self::open_internal(temp_path.clone(), file_name.to_owned(), true) {
            Ok(session) => Ok(session),
            Err(err) => {
                if release_upload(&temp_path) {
                    let _ = fs::remove_file(&temp_path);
                }
                Err(err)
            }
        }
    }

    fn open_internal(path: PathBuf, display_name: String, is_uploaded_temp: bool) -> Result<Self> {
        let started = std::time::Instant::now();
        let archive = ReplayArchive::open(&path)?;
        eprintln!("editor archive opened: {:?}", started.elapsed());
        let entity_timeline = EntityTimeline::from_archive(&archive).ok();
        eprintln!("editor entity timeline: {:?}", started.elapsed());
        let game_state = ReplayGameState::from_archive(&archive, 250)?;
        eprintln!("editor game state: {:?}", started.elapsed());
        let player_map = game_state
            .players
            .iter()
            .map(|p| (p.uuid.clone(), p.name.clone()))
            .collect();
        Ok(Self {
            path,
            display_name,
            is_uploaded_temp,
            archive,
            entity_timeline: Arc::new(entity_timeline),
            game_state: Arc::new(game_state),
            player_map: Arc::new(player_map),
            live_world: Arc::new(Mutex::new(None)),
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Replay mod, Minecraft version and protocol of the recording, for picking a
    /// preview client.
    pub fn recording_version(&self) -> crate::preview_clients::RecordingVersion {
        let (minecraft, protocol) = match self.archive.metadata() {
            Metadata::ReplayMod(m) => (m.mcversion.clone(), m.protocol),
            Metadata::Flashback(m) => (m.version_string.clone(), m.protocol_version),
        };
        crate::preview_clients::RecordingVersion::for_path(
            &self.path,
            minecraft.or_else(|| self.game_state.resolved_version.clone()),
            protocol.or(self.game_state.resolved_protocol),
        )
    }

    pub fn is_uploaded_temp(&self) -> bool {
        self.is_uploaded_temp
    }

    pub fn archive(&self) -> &ReplayArchive {
        &self.archive
    }

    pub fn summary(&self, terrain_radius: i32) -> Result<EditorReplaySummary> {
        let embedded_track = self.archive.camera_track(70.0).ok().flatten();
        let (mc_version, protocol, world_name, server_name, singleplayer) =
            match self.archive.metadata() {
                Metadata::ReplayMod(m) => (
                    m.mcversion
                        .clone()
                        .or_else(|| self.game_state.resolved_version.clone()),
                    m.protocol.or(self.game_state.resolved_protocol),
                    None,
                    m.custom_server_name
                        .clone()
                        .or_else(|| m.server_name.clone()),
                    m.singleplayer,
                ),
                Metadata::Flashback(m) => (
                    m.version_string
                        .clone()
                        .or_else(|| self.game_state.resolved_version.clone()),
                    m.protocol_version.or(self.game_state.resolved_protocol),
                    m.world_name.clone(),
                    Some(m.name.clone()),
                    None,
                ),
            };

        let segments = self
            .archive
            .flashback_segments()
            .unwrap_or_default()
            .into_iter()
            .map(|s| EditorSegmentDto {
                entry_name: s.entry_name.to_owned(),
                start_tick: s.start_tick,
                duration_ticks: s.duration_ticks,
                start_ms: s.start_tick.saturating_mul(50),
                duration_ms: s.duration_ticks.saturating_mul(50),
                force_play_snapshot: s.force_play_snapshot,
            })
            .collect();

        let thumbnail_data_url = self
            .archive
            .thumbnail()
            .ok()
            .flatten()
            .map(|bytes| bytes_to_image_data_url(&bytes));

        let auto_center = embedded_track
            .as_ref()
            .and_then(|t| t.start_view_chunk(32.0))
            .or_else(|| {
                self.archive
                    .markers()
                    .iter()
                    .find_map(|m| m.position)
                    .map(|p| ((p[0] / 16.0).floor() as i32, (p[2] / 16.0).floor() as i32))
            })
            .or_else(|| {
                self.game_state
                    .trajectories
                    .first()
                    .and_then(|t| t.samples.first())
                    .map(|s| ((s[1] / 16.0).floor() as i32, (s[3] / 16.0).floor() as i32))
            });

        let terrain = self
            .terrain_map(auto_center, terrain_radius.clamp(1, 16), None)
            .ok()
            .flatten();

        Ok(EditorReplaySummary {
            format: self.archive.format(),
            path: if self.is_uploaded_temp {
                self.display_name.clone()
            } else {
                self.path.to_string_lossy().into_owned()
            },
            file_name: self.display_name.clone(),
            is_uploaded_temp: self.is_uploaded_temp,
            duration_ms: self.archive.duration_ms(),
            mc_version,
            protocol,
            world_name,
            server_name,
            singleplayer,
            segments,
            markers: self.archive.markers().to_vec(),
            players: self.game_state.players.clone(),
            dimensions: self.game_state.dimensions.clone(),
            events: self.game_state.events.clone(),
            trajectories: self.game_state.trajectories.clone(),
            embedded_track,
            thumbnail_data_url,
            terrain,
            mask: self.archive.mask_schedule(),
        })
    }

    pub fn terrain_map(
        &self,
        center: Option<(i32, i32)>,
        radius: i32,
        time_ms: Option<u64>,
    ) -> Result<Option<TerrainMapDto>> {
        let radius = radius.clamp(1, 16);
        let scene = SurfaceScene::from_archive_region(&self.archive, center, radius, time_ms)?;
        Ok(build_terrain_dto(&scene, center, radius))
    }

    /// The block mesh at `time_ms`: every chunk loaded at that moment (after block
    /// updates and unloads), limited to `radius` chunks around `center` when given.
    /// Chunks listed in `known` with their current mesh key are sent as unchanged.
    /// The first call decodes the recording's world events; later calls replay only
    /// the events between the previous and the new time.
    /// Camera collision grid at `time_ms` for the box `min..=max` (block coordinates):
    /// one byte per block, x fastest, then z, then y. 0 = passable (air, plants, torches),
    /// 1 = solid, 2 = water or lava. Blocks in chunks that are not loaded read as 0.
    pub fn occupancy(&self, time_ms: u64, min: [i32; 3], max: [i32; 3]) -> Result<Vec<u8>> {
        let size = [0, 1, 2].map(|i| (max[i] - min[i] + 1).max(0) as usize);
        let total = size[0] * size[1] * size[2];
        if total == 0 || total > 32_000_000 {
            return Err(ReplayError::Invalid("occupancy box is empty or larger than 32M blocks"));
        }
        let mut guard = self
            .live_world
            .lock()
            .map_err(|_| ReplayError::Invalid("live terrain lock poisoned"))?;
        if guard.is_none() {
            let timeline = WorldTimeline::from_archive(&self.archive, None, i32::MAX / 4)?;
            let palette = ProtocolSpec::for_archive(&self.archive)
                .ok()
                .and_then(|spec| BlockPalette::for_protocol(spec.protocol));
            *guard = Some(LiveWorld {
                cursor: timeline.into_owned_cursor(),
                cache: MeshCache::default(),
                palette,
            });
        }
        let live = guard.as_mut().expect("initialised above");
        let palette = live.palette;
        let world = live.cursor.seek_ms(time_ms);
        let mut out = vec![0u8; total];
        let mut index = 0;
        for y in min[1]..=max[1] {
            for z in min[2]..=max[2] {
                for x in min[0]..=max[0] {
                    if let Some(state) = world.state_at(x, y, z) {
                        out[index] = match palette.map(|p| p.kind(state)) {
                            Some(SurfaceKind::Solid) => 1,
                            Some(SurfaceKind::Water) | Some(SurfaceKind::Lava) => 2,
                            Some(_) => 0,
                            // No palette: anything that is not air counts as solid.
                            None => u8::from(state != 0),
                        };
                    }
                    index += 1;
                }
            }
        }
        Ok(out)
    }

    pub fn live_terrain(
        &self,
        time_ms: u64,
        center: Option<(i32, i32)>,
        radius: i32,
        known: &std::collections::HashMap<(i32, i32), u32>,
    ) -> Result<LiveTerrain> {
        let started = std::time::Instant::now();
        let mut guard = self
            .live_world
            .lock()
            .map_err(|_| ReplayError::Invalid("live terrain lock poisoned"))?;
        if guard.is_none() {
            let timeline = WorldTimeline::from_archive(&self.archive, None, i32::MAX / 4)?;
            eprintln!(
                "editor world timeline: {} events in {:?}",
                timeline.event_count(),
                started.elapsed()
            );
            let palette = ProtocolSpec::for_archive(&self.archive)
                .ok()
                .and_then(|spec| BlockPalette::for_protocol(spec.protocol));
            *guard = Some(LiveWorld {
                cursor: timeline.into_owned_cursor(),
                cache: MeshCache::default(),
                palette,
            });
        }
        let live = guard.as_mut().expect("initialised above");
        let world = live.cursor.seek_ms(time_ms);
        let loaded_chunks = world.chunks.len();
        // The Nether's bedrock roof tops out at Y127; cut it to show the caverns.
        let roof = self
            .dimension_at(time_ms)
            .is_some_and(|d| d.contains("nether"))
            .then_some(127);
        let meshes = live.cache.meshes(world, live.palette, center, radius.max(0), roof);
        let colours_known = live.palette.is_some();
        Ok(LiveTerrain {
            bytes: encode_meshes(&meshes, known, colours_known),
            chunk_count: meshes.len(),
            sent_chunks: meshes.iter().filter(|m| known.get(&(m.x, m.z)) != Some(&m.key)).count(),
            quad_count: meshes.iter().map(|m| m.quads.len()).sum(),
            loaded_chunks,
            colours_known,
            elapsed_ms: started.elapsed().as_secs_f64() * 1000.0,
        })
    }

    pub fn entities_at(&self, time_ms: u64) -> Vec<LiveEntityDto> {
        let Some(timeline) = self.entity_timeline.as_ref() else {
            return Vec::new();
        };
        let mut cursor = timeline.cursor();
        let map = cursor.seek_ms(time_ms);
        let mut list: Vec<LiveEntityDto> = map
            .values()
            .map(|e| {
                let uuid = format_uuid(&e.uuid);
                let name = self.player_map.get(&uuid).cloned();
                let is_player = e.is_player || name.is_some();
                LiveEntityDto {
                    id: e.id,
                    uuid,
                    name,
                    is_player,
                    type_id: e.type_id,
                    position: e.position,
                    yaw: e.yaw,
                    pitch: e.pitch,
                    head_yaw: e.head_yaw,
                    dimension: e.dimension.clone(),
                }
            })
            .collect();
        list.sort_by(|a, b| b.is_player.cmp(&a.is_player).then_with(|| a.id.cmp(&b.id)));
        list
    }

    /// Every recorded pose of one entity between two recording times, as
    /// `[time_ms, x, y, z, head_yaw, pitch]`, for following it with the camera.
    pub fn entity_path(&self, entity_id: u32, start_ms: u64, end_ms: u64) -> Vec<[f64; 6]> {
        self.entity_timeline
            .as_ref()
            .as_ref()
            .map(|t| t.path(entity_id, start_ms, end_ms.max(start_ms)))
            .unwrap_or_default()
    }

    /// The recording's Flashback editor state file, when the recording sits in a
    /// Flashback `replays` folder: `<flashback>/editor_states/<metadata uuid>.json`.
    pub fn flashback_editor_state_path(&self, archive_path: &Path) -> Option<PathBuf> {
        let Metadata::Flashback(meta) = self.archive.metadata() else {
            return None;
        };
        let replays = archive_path.parent()?;
        if !replays.file_name()?.to_str()?.eq_ignore_ascii_case("replays") {
            return None;
        }
        let uuid: String = meta.uuid.chars().filter(|c| c.is_ascii_hexdigit() || *c == '-').collect();
        if uuid.is_empty() {
            return None;
        }
        Some(replays.parent()?.join("editor_states").join(format!("{uuid}.json")))
    }

    /// `track` merged into the recording's Flashback editor state (or Flashback's
    /// defaults when it has none yet), with the file name Flashback looks for.
    pub fn flashback_editor_state_for(&self, track: &FreeCameraTrack) -> Option<(String, Value, Option<PathBuf>)> {
        let Metadata::Flashback(meta) = self.archive.metadata() else {
            return None;
        };
        let path = self.flashback_editor_state_path(&self.path);
        let existing = path
            .as_ref()
            .and_then(|p| fs::read(p).ok())
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .or_else(|| {
                let uuid: String = meta
                    .uuid
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
                    .collect();
                if uuid.is_empty() {
                    return None;
                }
                crate::read_optional_entry(
                    &self.path,
                    &format!("editor_states/{uuid}.json"),
                    8 * 1024 * 1024,
                )
                .ok()
                .flatten()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            });
        let replay = (!self.is_uploaded_temp).then(|| native_path_string(&self.path));
        let state = merge_flashback_editor_state(existing.as_ref(), track, "Scene 1", replay.as_deref());
        Some((format!("{}.json", meta.uuid), state, path))
    }

    /// Writes the Flashback editor state for `archive_path` (see
    /// `flashback_editor_state_path`). Returns the file written, or `None` when the
    /// recording is not in a Flashback folder.
    fn write_flashback_editor_state(&self, archive_path: &Path, track: &FreeCameraTrack) -> Result<Option<PathBuf>> {
        let Some(path) = self.flashback_editor_state_path(archive_path) else {
            return Ok(None);
        };
        let existing = fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
        let replay = native_path_string(archive_path);
        let state = merge_flashback_editor_state(existing.as_ref(), track, "Scene 1", Some(&replay));
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        // Flashback autosaves this file too; replace it whole rather than half-written.
        let temp = path.with_extension("json.mc-replay-tmp");
        fs::write(&temp, serde_json::to_vec(&state)?)?;
        if let Err(err) = fs::rename(&temp, &path) {
            let _ = fs::remove_file(&temp);
            return Err(err.into());
        }
        Ok(Some(path))
    }

    pub fn save_to_path(&mut self, output: Option<&Path>, edits: &ArchiveEdits) -> Result<SaveOutcome> {
        let (outcome, refreshed) = self.save_to_path_shared(output, edits)?;
        if let Some(refreshed) = refreshed {
            *self = refreshed;
        }
        Ok(outcome)
    }

    /// Saves edits without requiring `&mut self`, returning a refreshed session when the open
    /// recording file was overwritten in place.
    pub fn save_to_path_shared(
        &self,
        output: Option<&Path>,
        edits: &ArchiveEdits,
    ) -> Result<(SaveOutcome, Option<EditorSession>)> {
        let dest = match output {
            Some(p) => p.to_path_buf(),
            None => {
                if self.is_uploaded_temp {
                    return Err(ReplayError::Invalid(
                        "uploaded archive requires an explicit output path or browser download",
                    ));
                }
                self.path.clone()
            }
        };
        let started = std::time::Instant::now();
        save_replay_edits(&self.path, &dest, edits)?;
        eprintln!("editor save archive: {:?}", started.elapsed());
        let editor_state = match &edits.camera_track {
            Some(track) => self.write_flashback_editor_state(&dest, track)?,
            None => None,
        };
        let refreshing = std::time::Instant::now();
        let refreshed = if dest != self.path {
            None
        } else if edits.trim_range_ms.is_some() {
            Some(Self::open_internal(
                self.path.clone(),
                self.display_name.clone(),
                false,
            )?)
        } else {
            // Metadata edits leave packets and their timestamps intact. Refresh the archive
            // metadata and reuse the decoded timelines and terrain from this session.
            Some(Self {
                path: self.path.clone(),
                display_name: self.display_name.clone(),
                is_uploaded_temp: false,
                archive: ReplayArchive::open(&self.path)?,
                entity_timeline: Arc::clone(&self.entity_timeline),
                game_state: Arc::clone(&self.game_state),
                player_map: Arc::clone(&self.player_map),
                live_world: Arc::clone(&self.live_world),
            })
        };
        eprintln!("editor save refresh: {:?}", refreshing.elapsed());
        Ok((
            SaveOutcome {
                archive: dest,
                flashback_editor_state: editor_state,
            },
            refreshed,
        ))
    }

    pub fn export_edited_bytes(&self, edits: &ArchiveEdits) -> Result<(String, Vec<u8>)> {
        let ext = match self.archive.format() {
            ReplayFormat::ReplayMod => "mcpr",
            ReplayFormat::Flashback => "zip",
        };
        let stem = Path::new(&self.display_name)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("replay");
        let download_name = if edits.trim_range_ms.is_some() {
            format!("{stem}-trimmed.{ext}")
        } else {
            format!("{stem}-edited.{ext}")
        };
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let temp_out = std::env::temp_dir().join(format!("mc-replay-export-{nonce}.{ext}"));
        save_replay_edits(&self.path, &temp_out, edits)?;
        let bytes = fs::read(&temp_out);
        let _ = fs::remove_file(&temp_out);
        Ok((download_name, bytes?))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportedTrackBundle {
    pub source_format: String,
    pub track: FreeCameraTrack,
    #[serde(default)]
    pub markers: Vec<Marker>,
}

/// Auto-detects and imports any supported JSON camera/timeline/marker format into `FreeCameraTrack`.
pub fn import_camera_json(bytes: &[u8], default_fov_deg: f64) -> Result<ImportedTrackBundle> {
    let decoded = crate::decode_json_text(bytes);
    let val: Value = serde_json::from_str(&decoded)?;

    // 1. Native FreeCameraTrack or Orbit CameraTrack (`{ "keyframes": [...] }`)
    if let Some(kfs) = val.get("keyframes").and_then(Value::as_array)
        && let Some(first) = kfs.first()
    {
        if first.get("pose").and_then(|p| p.get("position")).is_some() {
            let track: FreeCameraTrack = serde_json::from_value(val)?;
            track.validate().map_err(ReplayError::Invalid)?;
            return Ok(ImportedTrackBundle {
                source_format: "free_camera".into(),
                track,
                markers: Vec::new(),
            });
        }
        if first.get("pose").and_then(|p| p.get("yaw")).is_some() {
            let orbit: CameraTrack = serde_json::from_value(val)?;
            let track = orbit_to_free_track(&orbit, [0.0, 80.0, 0.0], 45.0, default_fov_deg)?;
            return Ok(ImportedTrackBundle {
                source_format: "orbit_camera".into(),
                track,
                markers: Vec::new(),
            });
        }
    }

    // 2. Flashback EditorState (`{ "scenes": [...] }`)
    if val.get("scenes").is_some() {
        let track = flashback_editor_state_to_track(&val, default_fov_deg)?;
        return Ok(ImportedTrackBundle {
            source_format: "flashback_editor".into(),
            track,
            markers: Vec::new(),
        });
    }

    // 3. ReplayMod `markers.json` (`[ { "realTimestamp": ..., "value": ... } ]`)
    if val.is_array() {
        let markers = parse_replay_mod_markers_value(&val);
        let track = markers_to_camera_track(&markers, default_fov_deg)?;
        return Ok(ImportedTrackBundle {
            source_format: "replaymod_markers".into(),
            track,
            markers,
        });
    }

    // 4. Flashback `metadata.json` (`{ "uuid": ..., "markers": { ... } }`)
    if let Some(m_obj) = val.get("markers").and_then(Value::as_object) {
        let btree: BTreeMap<String, Value> =
            m_obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        let markers = crate::parse_flashback_markers(&btree);
        let track = markers_to_camera_track(&markers, default_fov_deg)?;
        return Ok(ImportedTrackBundle {
            source_format: "flashback_markers".into(),
            track,
            markers,
        });
    }

    // 5. ReplayMod `timelines.json` (`{ "": [ { "keyframes": ... }, ... ] }`)
    if val.is_object() {
        let rm = ReplayModTimelines::from_slice(bytes)?;
        let track = rm.to_free_camera_track("", default_fov_deg)?;
        return Ok(ImportedTrackBundle {
            source_format: "replaymod_timelines".into(),
            track,
            markers: Vec::new(),
        });
    }

    Err(ReplayError::Invalid(
        "unrecognized camera or timeline JSON format",
    ))
}

/// Exports a `FreeCameraTrack` (and optional `Marker`s) to the requested format.
pub fn export_camera_json(
    format: &str,
    track: &FreeCameraTrack,
    markers: Option<&[Marker]>,
) -> Result<(String, Vec<u8>)> {
    track.validate().map_err(ReplayError::Invalid)?;
    match format {
        "free_camera" => Ok((
            "replay-camera-track.json".into(),
            serde_json::to_vec_pretty(track)?,
        )),
        "replaymod_timelines" => {
            let rm = ReplayModTimelines::from_free_camera_track(track, "")?;
            Ok(("timelines.json".into(), rm.to_pretty_json()?))
        }
        "replaymod_markers" => {
            let owned;
            let list = match markers {
                Some(m) if !m.is_empty() => m,
                _ => {
                    owned = camera_track_to_markers(track);
                    &owned
                }
            };
            Ok(("markers.json".into(), serialize_replay_mod_markers(list)?))
        }
        "flashback_editor" => {
            let state = track_to_flashback_editor_state(track, "Scene 1");
            Ok((
                "editor_state.json".into(),
                serde_json::to_vec_pretty(&state)?,
            ))
        }
        _ => Err(ReplayError::Invalid("unsupported export format")),
    }
}

fn orbit_to_free_track(
    orbit: &CameraTrack,
    target: [f64; 3],
    base_distance: f64,
    default_fov_deg: f64,
) -> Result<FreeCameraTrack> {
    if orbit.keyframes.is_empty() {
        return Err(ReplayError::Invalid("empty orbit camera track"));
    }
    let keyframes = orbit
        .keyframes
        .iter()
        .map(|k| {
            let yaw_rad = (k.pose.yaw as f64).to_radians();
            let pitch_rad = (k.pose.pitch as f64).to_radians();
            let dist = (base_distance / (k.pose.zoom.max(0.05) as f64)).max(1.0);
            let pos = [
                target[0] + pitch_rad.cos() * yaw_rad.sin() * dist,
                target[1] + pitch_rad.sin() * dist,
                target[2] + pitch_rad.cos() * yaw_rad.cos() * dist,
            ];
            let rotation = FreeCameraPose::rotation_from_yaw_pitch_roll(
                k.pose.yaw as f64,
                k.pose.pitch as f64,
                0.0,
            );
            FreeCameraKeyframe {
                output_ms: k.output_ms,
                replay_ms: k.replay_ms as f64,
                pose: FreeCameraPose {
                    position: pos,
                    rotation,
                    fov_deg: default_fov_deg.clamp(1.001, 178.999),
                },
                output_out_ms: None,
                output_in_ms: None,
                position_out: None,
                position_in: None,
                rotation_out: None,
                rotation_in: None,
                fov_out: None,
                fov_in: None,
                replay_out_ms: k.replay_out_ms,
                replay_in_ms: k.replay_in_ms,
            }
        })
        .collect();
    let track = FreeCameraTrack { keyframes };
    track.validate().map_err(ReplayError::Invalid)?;
    Ok(track)
}

fn parse_replay_mod_markers_value(val: &Value) -> Vec<Marker> {
    let Ok(bytes) = serde_json::to_vec(val) else {
        return Vec::new();
    };
    crate::parse_replay_mod_markers(&bytes).unwrap_or_default()
}

fn build_terrain_dto(
    scene: &SurfaceScene,
    requested_center: Option<(i32, i32)>,
    radius: i32,
) -> Option<TerrainMapDto> {
    if scene.chunks.is_empty() {
        return None;
    }
    let min_cx = scene.chunks.keys().map(|(x, _)| *x).min()?;
    let max_cx = scene.chunks.keys().map(|(x, _)| *x).max()?;
    let min_cz = scene.chunks.keys().map(|(_, z)| *z).min()?;
    let max_cz = scene.chunks.keys().map(|(_, z)| *z).max()?;

    let min_x = min_cx * 16;
    let max_x = (max_cx + 1) * 16;
    let min_z = min_cz * 16;
    let max_z = (max_cz + 1) * 16;

    let span_x = (max_x - min_x) as u32;
    let span_z = (max_z - min_z) as u32;
    let step = if span_x.max(span_z) > 320 { 2u32 } else { 1u32 };
    let width = span_x / step;
    let depth = span_z / step;

    let mut min_y = i16::MAX;
    let mut max_y = i16::MIN;
    let mut heights = Vec::with_capacity((width * depth) as usize);

    for gz in 0..depth {
        let wz = min_z + (gz * step) as i32;
        for gx in 0..width {
            let wx = min_x + (gx * step) as i32;
            let h = scene.height_at(wx, wz).unwrap_or(i16::MIN);
            if h != i16::MIN {
                min_y = min_y.min(h);
                max_y = max_y.max(h);
            }
            heights.push(h);
        }
    }
    if min_y > max_y {
        min_y = 60;
        max_y = 80;
    }
    let center_chunk = requested_center
        .map(|(x, z)| [x, z])
        .unwrap_or([(min_cx + max_cx) / 2, (min_cz + max_cz) / 2]);
    let chunks: Vec<[i32; 2]> = scene.chunks.keys().map(|&(x, z)| [x, z]).collect();

    Some(TerrainMapDto {
        center_chunk,
        radius,
        min_x,
        min_z,
        width,
        depth,
        step,
        min_y,
        max_y,
        chunk_count: chunks.len(),
        chunks,
        heights,
    })
}

fn bytes_to_image_data_url(bytes: &[u8]) -> String {
    let mime = if bytes.starts_with(&[0x89, b'P', b'N', b'G']) {
        "image/png"
    } else if bytes.starts_with(&[0xFF, 0xD8]) {
        "image/jpeg"
    } else {
        "application/octet-stream"
    };
    format!("data:{mime};base64,{}", base64_encode(bytes))
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tiny_mcpr(mcversion: &str) -> Vec<u8> {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        zip.start_file("metaData.json", options).unwrap();
        write!(zip, r#"{{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":763,"duration":1000,"mcversion":"{mcversion}"}}"#).unwrap();
        zip.start_file("recording.tmcpr", options).unwrap();
        zip.finish().unwrap().into_inner()
    }

    #[test]
    fn same_upload_shares_one_temp_file_until_the_last_session_closes() {
        // Unique content per test run so parallel runs do not share the file.
        let nonce = format!("1.20.1-{}", std::process::id());
        let bytes = tiny_mcpr(&nonce);
        let first = EditorSession::from_uploaded_bytes("same.mcpr", &bytes).unwrap();
        let second = EditorSession::from_uploaded_bytes("same.mcpr", &bytes).unwrap();
        assert_eq!(first.path(), second.path());
        let path = first.path().to_path_buf();
        drop(first);
        assert!(path.exists(), "still used by the second session");
        let version = second.recording_version();
        assert_eq!((version.backend, version.protocol), ("replaymod", Some(763)));
        drop(second);
        assert!(!path.exists());
    }

    #[test]
    fn auto_imports_orbit_timelines_and_markers_json() {
        let orbit_json = br#"{"keyframes":[{"output_ms":0,"replay_ms":0,"pose":{"yaw":25,"pitch":35,"zoom":1.2}},{"output_ms":1000,"replay_ms":1000,"pose":{"yaw":90,"pitch":40,"zoom":1.5}}]}"#;
        let imported = import_camera_json(orbit_json, 70.0).unwrap();
        assert_eq!(imported.source_format, "orbit_camera");
        assert_eq!(imported.track.keyframes.len(), 2);

        let (_, rm_bytes) =
            export_camera_json("replaymod_timelines", &imported.track, None).unwrap();
        let reimported = import_camera_json(&rm_bytes, 70.0).unwrap();
        assert_eq!(reimported.source_format, "replaymod_timelines");
        assert_eq!(reimported.track.keyframes.len(), 2);
    }
}

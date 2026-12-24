export type Vec3 = [number, number, number];
export type Quaternion = [number, number, number, number];

export interface CameraPose {
  position: Vec3;
  rotation: Quaternion;
  fov_deg: number;
}

export interface CameraKeyframe {
  output_ms: number;
  replay_ms: number;
  pose: CameraPose;
  output_in_ms?: number;
  output_out_ms?: number;
  replay_in_ms?: number;
  replay_out_ms?: number;
  position_in?: Vec3;
  position_out?: Vec3;
  rotation_in?: Quaternion;
  rotation_out?: Quaternion;
  fov_in?: number;
  fov_out?: number;
}

export interface CameraTrack {
  keyframes: CameraKeyframe[];
}

export interface ReplayMarker {
  time_ms: number;
  name?: string;
  position?: Vec3;
  yaw?: number;
  pitch?: number;
  roll?: number;
  dimension?: string;
  color?: number;
}

export type ReplayFormat = 'replay_mod' | 'flashback';
export type ChunkPosition = [number, number];
export type EntitySample = [timeMs: number, x: number, y: number, z: number, yaw: number, pitch: number];

export interface ReplayEntity {
  id: number;
  uuid: string;
  name?: string;
  is_player: boolean;
  type_id: number;
  position: Vec3;
  yaw: number;
  pitch: number;
  head_yaw: number;
  dimension?: string;
}

export interface ReplayTrajectory {
  entity_id: number;
  uuid: string;
  name?: string;
  is_player: boolean;
  type_id: number;
  dimension?: string;
  samples: EntitySample[];
}

export type ReplayEvent = { time_ms: number } & (
  | { type: 'player_join'; uuid: string; name: string }
  | { type: 'chat'; sender_uuid?: string; sender_name?: string; message: string; system: boolean }
  | { type: 'dimension_change'; dimension: string }
  | { type: 'segment_reset'; segment: string }
);

export interface ReplayTerrain {
  center_chunk: ChunkPosition;
  radius: number;
  min_x: number;
  min_z: number;
  min_y: number;
  max_y: number;
  width: number;
  depth: number;
  step: number;
  chunk_count: number;
  chunks: ChunkPosition[];
  heights: number[];
}

export type MaskMode = 'off' | 'blacklist' | 'whitelist';

export interface MaskBox {
  id: string;
  name: string;
  min: Vec3;
  max: Vec3;
  from_ms: number | null;
  to_ms: number | null;
  enabled: boolean;
}

export interface MaskSchedule {
  mode: MaskMode;
  boxes: MaskBox[];
  block_mode?: MaskMode;
  blocks?: string[];
}

export interface NormalizedMaskSchedule extends MaskSchedule {
  block_mode: MaskMode;
  blocks: string[];
}

export interface BridgeMaskBox {
  box: [number, number, number, number, number, number];
  from_ms: number | null;
  to_ms: number | null;
}

export interface BridgeMaskBlocksRequest {
  mode: Exclude<MaskMode, 'off'>;
  ids: string[];
}

export interface BridgeMaskRequest {
  mode: MaskMode;
  boxes: BridgeMaskBox[];
  blocks?: BridgeMaskBlocksRequest;
}

export interface BridgeMaskBlocksStatus {
  mode: MaskMode;
  ids: number;
  unknown?: string[];
}

export interface BridgeMaskStatus {
  ok?: boolean;
  mode: MaskMode;
  boxes: BridgeMaskBox[];
  blocks?: BridgeMaskBlocksStatus;
  active?: number[];
  hidden?: number;
  available?: boolean;
}

export interface BlocksCatalogResponse {
  ok?: true;
  protocol: number | null;
  blocks: string[];
}

export type ExportStateName =
  | 'idle'
  | 'preparing'
  | 'rendering'
  | 'encoding'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface ExportRequest {
  output: string;
  width: number;
  height: number;
  fps: number;
  start_ms: number;
  end_ms: number;
  shader_pack?: string;
  shaders?: boolean;
}

export interface ExportStatus {
  state: ExportStateName;
  frame: number;
  frames: number;
  output: string | null;
  error: string | null;
  elapsed_ms: number;
}

export interface ReplaySummary {
  format: ReplayFormat;
  path: string;
  file_name: string;
  is_uploaded_temp: boolean;
  duration_ms: number;
  mc_version: string | null;
  protocol: number | null;
  world_name: string | null;
  server_name: string | null;
  singleplayer: boolean | null;
  segments: {
    entry_name: string;
    start_tick: number;
    duration_ticks: number;
    start_ms: number;
    duration_ms: number;
    force_play_snapshot: boolean;
  }[];
  markers: ReplayMarker[];
  players: { uuid: string; name: string; entity_ids: number[] }[];
  dimensions: string[];
  events: ReplayEvent[];
  trajectories: ReplayTrajectory[];
  embedded_track?: CameraTrack;
  thumbnail_data_url?: string;
  terrain?: ReplayTerrain;
  mask?: MaskSchedule;
}

export interface ArchiveEdits {
  camera_track?: CameraTrack;
  markers?: ReplayMarker[];
  trim_range_ms?: [number, number];
  rename?: string;
  mask?: MaskSchedule;
}

export type TrackExportFormat =
  | 'free_camera'
  | 'replaymod_timelines'
  | 'replaymod_markers'
  | 'flashback_editor';

export interface ImportedTrack {
  source_format: string;
  track: CameraTrack;
  markers: ReplayMarker[];
}

export interface OccupancyBox {
  timeMs: number;
  min: Vec3;
  max: Vec3;
}

export interface TerrainMeshRequest {
  time_ms: number;
  center: ChunkPosition | null;
  radius: number;
  known: [x: number, z: number, hash: number][];
}

export interface FrameRequest {
  replay_ms: number;
  position: Vec3;
  forward: Vec3;
  roll_deg: number;
  fov_deg: number;
  width: number;
  height: number;
  interactive?: boolean;
  depth?: boolean;
  render_distance?: number;
  fog?: boolean;
  shaders?: boolean;
  shader_pack?: string;
  wait_terrain?: boolean;
  max_wait_frames?: number;
}

export interface PreviewStatus {
  ok: true;
  online: boolean;
  starting?: boolean;
  progress?: string | null;
  unsupported?: boolean;
  address?: string;
  backend?: string | null;
  minecraft?: string | null;
  recording_minecraft?: string | null;
  config?: string | null;
  instance?: string;
  error?: string;
  client?: {
    minecraft?: string;
    backend?: string;
    ready?: boolean;
    replay_open?: boolean;
    quick_mode?: boolean;
    quick_mode_pending?: boolean;
    fps?: number;
    shaders?: {
      available?: boolean;
      pack_selection?: boolean;
      enabled?: boolean;
      in_use?: boolean;
      pack?: string | null;
      fog_removed?: boolean;
      packs?: string[];
    };
  } | null;
}

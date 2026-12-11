//! Bidirectional conversion between `FreeCameraTrack`, ReplayMod `timelines.json`,
//! ReplayMod `markers.json`, and Flashback `metadata.json` markers / `EditorState`.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::free_camera::{FreeCameraKeyframe, FreeCameraPose, FreeCameraTrack};
use crate::{Marker, ReplayError, Result};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReplayModInterpolatorType {
    Simple(String),
    Object {
        #[serde(rename = "type")]
        kind: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alpha: Option<f64>,
    },
}

impl ReplayModInterpolatorType {
    pub fn is_spline(&self) -> bool {
        match self {
            Self::Simple(name) => name.contains("spline"),
            Self::Object { kind, .. } => kind.contains("spline"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplayModInterpolator {
    #[serde(rename = "type")]
    pub kind: ReplayModInterpolatorType,
    #[serde(default)]
    pub properties: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplayModKeyframe {
    pub time: u64,
    #[serde(default)]
    pub properties: IndexMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReplayModPath {
    #[serde(default)]
    pub keyframes: Vec<ReplayModKeyframe>,
    #[serde(default)]
    pub segments: Vec<Option<usize>>,
    #[serde(default)]
    pub interpolators: Vec<ReplayModInterpolator>,
}

/// Represents ReplayStudio's `timelines.json` root map (`""` is the default active timeline).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ReplayModTimelines {
    pub timelines: IndexMap<String, Vec<ReplayModPath>>,
}

impl ReplayModTimelines {
    pub fn from_slice(bytes: &[u8]) -> Result<Self> {
        let decoded = crate::decode_json_text(bytes);
        Ok(serde_json::from_str(&decoded)?)
    }

    pub fn to_pretty_json(&self) -> Result<Vec<u8>> {
        Ok(serde_json::to_vec_pretty(self)?)
    }

    pub fn timeline_names(&self) -> Vec<&str> {
        self.timelines.keys().map(String::as_str).collect()
    }

    /// Converts a ReplayMod timeline (`""` by default) into a `FreeCameraTrack`.
    pub fn to_free_camera_track(
        &self,
        timeline_name: &str,
        default_fov_deg: f64,
    ) -> Result<FreeCameraTrack> {
        let paths = self
            .timelines
            .get(timeline_name)
            .or_else(|| self.timelines.get(""))
            .or_else(|| self.timelines.values().next())
            .ok_or(ReplayError::Invalid("timelines.json has no timelines"))?;

        #[derive(Clone, Copy)]
        struct PosNode {
            time: u64,
            pos: [f64; 3],
            angles: [f64; 3], // mc_yaw, mc_pitch, roll
            spline_after: bool,
        }

        let mut time_nodes: Vec<(u64, f64)> = Vec::new();
        let mut pos_nodes: Vec<PosNode> = Vec::new();

        for path in paths {
            for (idx, kf) in path.keyframes.iter().enumerate() {
                if let Some(ts) = kf.properties.get("timestamp").and_then(Value::as_f64) {
                    time_nodes.push((kf.time, ts.max(0.0)));
                }
                if let Some(pos) = parse_f64_triple(kf.properties.get("camera:position")) {
                    let angles = parse_f64_triple(kf.properties.get("camera:rotation"))
                        .unwrap_or([180.0, 0.0, 0.0]);
                    let seg_interp = path
                        .segments
                        .get(idx)
                        .and_then(|opt| *opt)
                        .and_then(|interp_idx| path.interpolators.get(interp_idx));
                    let spline_after = seg_interp.is_some_and(|i| i.kind.is_spline());
                    pos_nodes.push(PosNode {
                        time: kf.time,
                        pos,
                        angles,
                        spline_after,
                    });
                }
            }
        }

        time_nodes.sort_by_key(|(t, _)| *t);
        time_nodes.dedup_by_key(|(t, _)| *t);
        pos_nodes.sort_by_key(|n| n.time);
        pos_nodes.dedup_by_key(|n| n.time);

        if time_nodes.is_empty() && pos_nodes.is_empty() {
            return Err(ReplayError::Invalid(
                "ReplayMod timeline contains no camera or timestamp keyframes",
            ));
        }

        let mut all_times: Vec<u64> = time_nodes
            .iter()
            .map(|(t, _)| *t)
            .chain(pos_nodes.iter().map(|n| n.time))
            .collect();
        all_times.sort_unstable();
        all_times.dedup();

        let sample_replay_ms = |t: u64| -> f64 {
            if time_nodes.is_empty() {
                return t as f64;
            }
            if t <= time_nodes[0].0 {
                return time_nodes[0].1;
            }
            for pair in time_nodes.windows(2) {
                let (a, b) = (pair[0], pair[1]);
                if t <= b.0 {
                    let frac = (t - a.0) as f64 / (b.0 - a.0).max(1) as f64;
                    return a.1 + (b.1 - a.1) * frac;
                }
            }
            time_nodes.last().unwrap().1
        };

        let sample_pos_node = |t: u64| -> ([f64; 3], [f64; 3], bool) {
            if pos_nodes.is_empty() {
                return ([0.0, 80.0, 0.0], [180.0, 0.0, 0.0], false);
            }
            if let Some(exact) = pos_nodes.iter().find(|n| n.time == t) {
                return (exact.pos, exact.angles, exact.spline_after);
            }
            if t <= pos_nodes[0].time {
                return (
                    pos_nodes[0].pos,
                    pos_nodes[0].angles,
                    pos_nodes[0].spline_after,
                );
            }
            for pair in pos_nodes.windows(2) {
                let (a, b) = (&pair[0], &pair[1]);
                if t <= b.time {
                    let frac = (t - a.time) as f64 / (b.time - a.time).max(1) as f64;
                    let pos = std::array::from_fn(|i| a.pos[i] + (b.pos[i] - a.pos[i]) * frac);
                    let angles =
                        std::array::from_fn(|i| lerp_angle_deg(a.angles[i], b.angles[i], frac));
                    return (pos, angles, a.spline_after);
                }
            }
            let last = pos_nodes.last().unwrap();
            (last.pos, last.angles, false)
        };

        let fov = default_fov_deg.clamp(1.001, 178.999);
        let mut spline_flags = Vec::with_capacity(all_times.len());
        let mut keyframes: Vec<FreeCameraKeyframe> = all_times
            .iter()
            .map(|&output_ms| {
                let (position, angles, spline_after) = sample_pos_node(output_ms);
                spline_flags.push(spline_after);
                FreeCameraKeyframe {
                    output_ms,
                    replay_ms: sample_replay_ms(output_ms),
                    pose: FreeCameraPose {
                        position,
                        rotation: FreeCameraPose::rotation_from_minecraft_angles(
                            angles[0], angles[1], angles[2],
                        ),
                        fov_deg: fov,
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
                }
            })
            .collect();

        // Populate Catmull-Rom cubic Bezier position handles for spline segments
        let n = keyframes.len();
        if n >= 2 {
            let positions: Vec<[f64; 3]> = keyframes.iter().map(|k| k.pose.position).collect();
            for i in 0..n - 1 {
                if !spline_flags[i] {
                    continue;
                }
                let p0 = if i > 0 {
                    positions[i - 1]
                } else {
                    positions[i]
                };
                let p1 = positions[i];
                let p2 = positions[i + 1];
                let p3 = if i + 2 < n {
                    positions[i + 2]
                } else {
                    positions[i + 1]
                };
                keyframes[i].position_out =
                    Some(std::array::from_fn(|a| p1[a] + (p2[a] - p0[a]) / 6.0));
                keyframes[i + 1].position_in =
                    Some(std::array::from_fn(|a| p2[a] - (p3[a] - p1[a]) / 6.0));
            }
        }

        let track = FreeCameraTrack { keyframes };
        track.validate().map_err(ReplayError::Invalid)?;
        Ok(track)
    }

    /// Serializes a `FreeCameraTrack` into ReplayMod's `timelines.json` schema.
    pub fn from_free_camera_track(track: &FreeCameraTrack, timeline_name: &str) -> Result<Self> {
        track.validate().map_err(ReplayError::Invalid)?;
        let mut timelines = IndexMap::new();
        let seg_count = track.keyframes.len().saturating_sub(1);

        // Replay Mod interpolates the time path linearly; speed ramps get extra points.
        let time_keyframes: Vec<ReplayModKeyframe> = track
            .baked_samples(BAKE_STEP_MS)
            .iter()
            .map(|b| {
                let mut props = IndexMap::new();
                props.insert(
                    "timestamp".to_owned(),
                    json!(b.sample.replay_ms.round().max(0.0) as i64),
                );
                ReplayModKeyframe {
                    time: b.output_ms,
                    properties: props,
                }
            })
            .collect();
        let time_segs = time_keyframes.len().saturating_sub(1);
        let time_path = ReplayModPath {
            keyframes: time_keyframes,
            segments: vec![Some(0); time_segs],
            interpolators: if time_segs > 0 {
                vec![ReplayModInterpolator {
                    kind: ReplayModInterpolatorType::Simple("linear".to_owned()),
                    properties: vec!["timestamp".to_owned()],
                }]
            } else {
                Vec::new()
            },
        };

        let pos_keyframes = track
            .keyframes
            .iter()
            .map(|k| {
                let mut props = IndexMap::new();
                props.insert("camera:position".to_owned(), json!(k.pose.position));
                props.insert(
                    "camera:rotation".to_owned(),
                    json!(k.pose.to_minecraft_angles()),
                );
                ReplayModKeyframe {
                    time: k.output_ms,
                    properties: props,
                }
            })
            .collect();

        let mut pos_segments = Vec::with_capacity(seg_count);
        let mut pos_interpolators: Vec<ReplayModInterpolator> = Vec::new();
        let mut last_spline: Option<bool> = None;
        for pair in track.keyframes.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            let curved = a.position_out.is_some()
                || b.position_in.is_some()
                || a.rotation_out.is_some()
                || b.rotation_in.is_some();
            let interp_idx = if last_spline == Some(curved) {
                pos_interpolators.len() - 1
            } else {
                last_spline = Some(curved);
                pos_interpolators.push(ReplayModInterpolator {
                    kind: ReplayModInterpolatorType::Simple(
                        if curved { "cubic-spline" } else { "linear" }.to_owned(),
                    ),
                    properties: vec!["camera:position".to_owned(), "camera:rotation".to_owned()],
                });
                pos_interpolators.len() - 1
            };
            pos_segments.push(Some(interp_idx));
        }

        let pos_path = ReplayModPath {
            keyframes: pos_keyframes,
            segments: pos_segments,
            interpolators: pos_interpolators,
        };

        timelines.insert(timeline_name.to_owned(), vec![time_path, pos_path]);
        Ok(Self { timelines })
    }
}

/// Converts a list of `Marker`s into a playable `FreeCameraTrack`.
pub fn markers_to_camera_track(
    markers: &[Marker],
    default_fov_deg: f64,
) -> Result<FreeCameraTrack> {
    if markers.is_empty() {
        return Err(ReplayError::Invalid("no markers available to convert"));
    }
    let mut sorted = markers.to_vec();
    sorted.sort_by_key(|m| m.time_ms);

    let fov = default_fov_deg.clamp(1.001, 178.999);
    let mut keyframes = Vec::with_capacity(sorted.len());
    let mut last_out: Option<u64> = None;

    for marker in &sorted {
        let output_ms = match last_out {
            Some(prev) if marker.time_ms <= prev => prev.saturating_add(50),
            _ => marker.time_ms,
        };
        last_out = Some(output_ms);
        let position = marker.position.unwrap_or([0.0, 80.0, 0.0]);
        let rotation = FreeCameraPose::rotation_from_minecraft_angles(
            marker.yaw.unwrap_or(180.0),
            marker.pitch.unwrap_or(0.0),
            marker.roll.unwrap_or(0.0),
        );
        keyframes.push(FreeCameraKeyframe {
            output_ms,
            replay_ms: marker.time_ms as f64,
            pose: FreeCameraPose {
                position,
                rotation,
                fov_deg: fov,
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
        });
    }

    let track = FreeCameraTrack { keyframes };
    track.validate().map_err(ReplayError::Invalid)?;
    Ok(track)
}

/// Converts a `FreeCameraTrack`'s keyframes into recording `Marker`s at their `replay_ms` times.
pub fn camera_track_to_markers(track: &FreeCameraTrack) -> Vec<Marker> {
    let mut markers: Vec<Marker> = track
        .keyframes
        .iter()
        .enumerate()
        .map(|(i, key)| {
            let [yaw, pitch, roll] = key.pose.to_minecraft_angles();
            Marker {
                time_ms: key.replay_ms.round().max(0.0) as u64,
                name: Some(format!("Key {}", i + 1)),
                position: Some(key.pose.position),
                yaw: Some(yaw),
                pitch: Some(pitch),
                roll: Some(roll),
                dimension: None,
                color: None,
            }
        })
        .collect();
    markers.sort_by_key(|m| m.time_ms);
    markers
}

/// Serializes markers into ReplayMod's `markers.json` format.
pub fn serialize_replay_mod_markers(markers: &[Marker]) -> Result<Vec<u8>> {
    let mut items = Vec::with_capacity(markers.len());
    for marker in markers {
        let pos = marker.position.unwrap_or([0.0, 80.0, 0.0]);
        let mut position_obj = serde_json::Map::new();
        position_obj.insert("x".to_owned(), json!(pos[0]));
        position_obj.insert("y".to_owned(), json!(pos[1]));
        position_obj.insert("z".to_owned(), json!(pos[2]));
        position_obj.insert("yaw".to_owned(), json!(marker.yaw.unwrap_or(0.0)));
        position_obj.insert("pitch".to_owned(), json!(marker.pitch.unwrap_or(0.0)));
        position_obj.insert("roll".to_owned(), json!(marker.roll.unwrap_or(0.0)));

        let mut value_obj = serde_json::Map::new();
        if let Some(name) = &marker.name {
            value_obj.insert("name".to_owned(), json!(name));
        }
        value_obj.insert("position".to_owned(), Value::Object(position_obj));

        items.push(json!({
            "realTimestamp": marker.time_ms,
            "value": Value::Object(value_obj),
        }));
    }
    Ok(serde_json::to_vec_pretty(&items)?)
}

/// Updates the `"markers"` dictionary inside a Flashback `metadata.json` object,
/// preserving all other metadata keys intact.
pub fn update_flashback_metadata_markers(meta_json: &Value, markers: &[Marker]) -> Value {
    let mut root = meta_json.clone();
    let Some(obj) = root.as_object_mut() else {
        return root;
    };
    if markers.is_empty() {
        obj.remove("markers");
        return root;
    }
    let mut markers_map = serde_json::Map::new();
    for marker in markers {
        let mut tick = marker.time_ms / 50;
        while markers_map.contains_key(&tick.to_string()) {
            tick = tick.saturating_add(1);
        }
        let mut entry = serde_json::Map::new();
        entry.insert("colour".to_owned(), json!(marker.color.unwrap_or(-1)));
        if let Some(pos) = marker.position {
            entry.insert(
                "position".to_owned(),
                json!({
                    "position": { "x": pos[0], "y": pos[1], "z": pos[2] },
                    "dimension": marker.dimension.as_deref().unwrap_or("minecraft:overworld"),
                }),
            );
        }
        if let Some(desc) = &marker.name {
            entry.insert("description".to_owned(), json!(desc));
        }
        markers_map.insert(tick.to_string(), Value::Object(entry));
    }
    obj.insert("markers".to_owned(), Value::Object(markers_map));
    root
}

/// Imports a Flashback `EditorState` JSON (`scenes[].keyframeTracks[]`) into `FreeCameraTrack`.
pub fn flashback_editor_state_to_track(
    state: &Value,
    default_fov_deg: f64,
) -> Result<FreeCameraTrack> {
    let scene_index = state.get("sceneIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
    let scenes = state
        .get("scenes")
        .and_then(Value::as_array)
        .ok_or(ReplayError::Invalid("missing Flashback scenes array"))?;
    let scene = scenes
        .get(scene_index)
        .or_else(|| scenes.first())
        .ok_or(ReplayError::Invalid("Flashback EditorState has no scene"))?;
    let tracks = scene
        .get("keyframeTracks")
        .and_then(Value::as_array)
        .ok_or(ReplayError::Invalid("missing Flashback keyframeTracks"))?;

    #[derive(Clone, Copy)]
    struct CamTick {
        tick: u64,
        pos: [f64; 3],
        angles: [f64; 3],
        smooth: bool,
    }

    let mut cam_ticks: Vec<CamTick> = Vec::new();
    let mut fov_ticks: Vec<(u64, f64)> = Vec::new();
    let mut speed_ticks: Vec<(u64, f64)> = Vec::new();
    // (recording tick, output tick) pairs from a timelapse track.
    let mut lapse_ticks: Vec<(u64, f64)> = Vec::new();

    for track in tracks {
        if track.get("enabled").and_then(Value::as_bool) == Some(false) {
            continue;
        }
        let kind = track
            .get("keyframeType")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let Some(by_tick) = track.get("keyframesByTick").and_then(Value::as_object) else {
            continue;
        };
        for (tick_str, kf) in by_tick {
            let Ok(tick) = tick_str.parse::<u64>() else {
                continue;
            };
            let kf_type = kf.get("type").and_then(Value::as_str).unwrap_or(&kind);
            match kf_type {
                "camera" => {
                    let Some(pos) = parse_pos_value(kf.get("position")) else {
                        continue;
                    };
                    let yaw = kf.get("yaw").and_then(Value::as_f64).unwrap_or(0.0);
                    let pitch = kf.get("pitch").and_then(Value::as_f64).unwrap_or(0.0);
                    let roll = kf.get("roll").and_then(Value::as_f64).unwrap_or(0.0);
                    let interp = kf
                        .get("interpolation_type")
                        .and_then(Value::as_str)
                        .unwrap_or("SMOOTH");
                    cam_ticks.push(CamTick {
                        tick,
                        pos,
                        angles: [yaw, pitch, roll],
                        smooth: interp == "SMOOTH" || interp == "HERMITE",
                    });
                }
                "fov" => {
                    if let Some(fov) = kf.get("fov").and_then(Value::as_f64) {
                        fov_ticks.push((tick, fov.clamp(1.001, 178.999)));
                    }
                }
                "tickrate" | "speed" => {
                    if let Some(tr) = kf.get("tickrate").and_then(Value::as_f64) {
                        speed_ticks.push((tick, (tr / 20.0).max(0.01)));
                    }
                }
                "timelapse" => {
                    if let Some(out) = kf.get("ticks").and_then(Value::as_f64) {
                        lapse_ticks.push((tick, out));
                    }
                }
                _ => {}
            }
        }
    }

    cam_ticks.sort_by_key(|c| c.tick);
    cam_ticks.dedup_by_key(|c| c.tick);
    fov_ticks.sort_by_key(|(t, _)| *t);
    fov_ticks.dedup_by_key(|(t, _)| *t);
    speed_ticks.sort_by_key(|(t, _)| *t);
    speed_ticks.dedup_by_key(|(t, _)| *t);
    lapse_ticks.sort_by_key(|(t, _)| *t);
    lapse_ticks.dedup_by_key(|(t, _)| *t);
    // Flashback only uses timelapse keyframes whose output time keeps growing.
    let lapse_valid = lapse_ticks.len() >= 2 && lapse_ticks.windows(2).all(|w| w[1].1 > w[0].1);
    // Output ms at a recording tick, from the timelapse track; 1x outside it.
    let lapse_output_ms = |tick: u64| -> f64 {
        let (first, last) = (lapse_ticks[0], *lapse_ticks.last().unwrap());
        if tick <= first.0 {
            return (first.1 * 50.0 - (first.0 - tick) as f64 * 50.0).max(0.0);
        }
        if tick >= last.0 {
            return last.1 * 50.0 + (tick - last.0) as f64 * 50.0;
        }
        let i = lapse_ticks.partition_point(|(t, _)| *t <= tick) - 1;
        let (a, b) = (lapse_ticks[i], lapse_ticks[i + 1]);
        let frac = (tick - a.0) as f64 / (b.0 - a.0) as f64;
        (a.1 + (b.1 - a.1) * frac) * 50.0
    };

    if cam_ticks.is_empty() {
        return Err(ReplayError::Invalid(
            "Flashback EditorState has no camera keyframes",
        ));
    }

    let sample_fov = |tick: u64| -> f64 {
        if fov_ticks.is_empty() {
            return default_fov_deg.clamp(1.001, 178.999);
        }
        if tick <= fov_ticks[0].0 {
            return fov_ticks[0].1;
        }
        for pair in fov_ticks.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if tick <= b.0 {
                let frac = (tick - a.0) as f64 / (b.0 - a.0).max(1) as f64;
                return (a.1 + (b.1 - a.1) * frac).clamp(1.001, 178.999);
            }
        }
        fov_ticks.last().unwrap().1
    };

    let speed_at = |tick: u64| -> f64 {
        if speed_ticks.is_empty() {
            return 1.0;
        }
        if tick <= speed_ticks[0].0 {
            return speed_ticks[0].1;
        }
        for pair in speed_ticks.windows(2) {
            let (a, b) = (pair[0], pair[1]);
            if tick <= b.0 {
                let frac = (tick - a.0) as f64 / (b.0 - a.0).max(1) as f64;
                return (a.1 + (b.1 - a.1) * frac).max(0.01);
            }
        }
        speed_ticks.last().unwrap().1
    };

    let mut output_ms_acc = 0.0f64;
    let mut prev_tick = cam_ticks[0].tick;
    let mut keyframes = Vec::with_capacity(cam_ticks.len());
    let mut last_out_u64: Option<u64> = None;

    for cam in &cam_ticks {
        for t in prev_tick..cam.tick {
            output_ms_acc += 50.0 / speed_at(t);
        }
        prev_tick = cam.tick;
        let mut out_ms = if lapse_valid {
            lapse_output_ms(cam.tick).round() as u64
        } else {
            output_ms_acc.round() as u64
        };
        if let Some(prev) = last_out_u64
            && out_ms <= prev
        {
            out_ms = prev + 1;
        }
        last_out_u64 = Some(out_ms);

        keyframes.push(FreeCameraKeyframe {
            output_ms: out_ms,
            replay_ms: (cam.tick * 50) as f64,
            pose: FreeCameraPose {
                position: cam.pos,
                rotation: FreeCameraPose::rotation_from_minecraft_angles(
                    cam.angles[0],
                    cam.angles[1],
                    cam.angles[2],
                ),
                fov_deg: sample_fov(cam.tick),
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
        });
    }

    let n = keyframes.len();
    if n >= 2 {
        let positions: Vec<[f64; 3]> = keyframes.iter().map(|k| k.pose.position).collect();
        for i in 0..n - 1 {
            if !cam_ticks[i].smooth {
                continue;
            }
            let p0 = if i > 0 {
                positions[i - 1]
            } else {
                positions[i]
            };
            let p1 = positions[i];
            let p2 = positions[i + 1];
            let p3 = if i + 2 < n {
                positions[i + 2]
            } else {
                positions[i + 1]
            };
            keyframes[i].position_out =
                Some(std::array::from_fn(|a| p1[a] + (p2[a] - p0[a]) / 6.0));
            keyframes[i + 1].position_in =
                Some(std::array::from_fn(|a| p2[a] - (p3[a] - p1[a]) / 6.0));
        }
    }

    let track = FreeCameraTrack { keyframes };
    track.validate().map_err(ReplayError::Invalid)?;
    Ok(track)
}

/// Output-time spacing of the points added inside speed-ramp segments on export.
const BAKE_STEP_MS: u64 = 100;

/// Exports a `FreeCameraTrack` as a complete Flashback `EditorState`: the file Flashback
/// keeps per recording at `<flashback>/editor_states/<metadata uuid>.json`.
///
/// Flashback's timeline runs in recording ticks. Output time goes into a timelapse
/// track: each of its keyframes sits at a recording tick and holds the output tick it
/// is reached at, and Flashback plays the recording linearly between them, at any
/// speed (its speed keyframes stop at 10x). Inside speed ramps the camera is sampled
/// at the same points, since Flashback interpolates it over recording time.
pub fn track_to_flashback_editor_state(track: &FreeCameraTrack, scene_name: &str) -> Value {
    merge_flashback_editor_state(None, track, scene_name, None)
}

/// Puts `track` into a Flashback `EditorState`: the active scene's keyframe tracks are
/// replaced (and its undo history cleared, since it describes the old tracks), and
/// everything else in `existing` (visual settings, other scenes, hidden entities) is
/// kept. Without `existing`, Flashback's defaults are used. `replay_path` is added to
/// `usedByPaths`, Flashback's list of recordings that use this state.
pub fn merge_flashback_editor_state(
    existing: Option<&Value>,
    track: &FreeCameraTrack,
    scene_name: &str,
    replay_path: Option<&str>,
) -> Value {
    let mut state = match existing {
        Some(v) if v.is_object() => v.clone(),
        _ => default_flashback_editor_state(),
    };
    let obj = state.as_object_mut().expect("object checked above");
    if !obj.get("scenes").is_some_and(Value::is_array) {
        obj.insert("scenes".to_owned(), json!([]));
    }
    let scene_count = obj["scenes"].as_array().map_or(0, Vec::len);
    let index = obj
        .get("sceneIndex")
        .and_then(Value::as_u64)
        .map_or(0, |i| i as usize)
        .min(scene_count.saturating_sub(1));
    obj.insert("sceneIndex".to_owned(), json!(index));
    let scenes = obj["scenes"].as_array_mut().expect("array ensured above");
    if scenes.is_empty() {
        scenes.push(json!({
            "name": if scene_name.is_empty() { "Scene 1" } else { scene_name },
            "exportStartTicks": -1,
            "exportEndTicks": -1,
        }));
    }
    let scene = scenes[index].as_object_mut();
    if let Some(scene) = scene {
        scene.insert("keyframeTracks".to_owned(), Value::Array(flashback_keyframe_tracks(track)));
        scene.insert("history".to_owned(), json!({ "entries": [], "position": 0 }));
        scene.entry("name").or_insert_with(|| json!("Scene 1"));
        scene.entry("exportStartTicks").or_insert(json!(-1));
        scene.entry("exportEndTicks").or_insert(json!(-1));
    }
    if let Some(path) = replay_path {
        let used = obj.entry("usedByPaths").or_insert_with(|| json!([]));
        // The same file may be spelled with either slash or another letter case.
        let same = |a: &str, b: &str| a.replace('\\', "/").eq_ignore_ascii_case(&b.replace('\\', "/"));
        if let Some(list) = used.as_array_mut()
            && !list.iter().any(|p| p.as_str().is_some_and(|p| same(p, path)))
        {
            list.push(json!(path));
        }
    }
    state
}

/// Flashback's `EditorState` defaults (as Flashback 0.40 writes a fresh one). Its
/// visual settings are left out: Flashback's own defaults fill them in.
fn default_flashback_editor_state() -> Value {
    json!({
        "sceneLock": {},
        "scenes": [],
        "sceneIndex": 0,
        "zoomMin": 0.0,
        "zoomMax": 1.0,
        "usedByPaths": [],
        "hideDuringExport": [],
        "muteVoice": [],
        "hideNametags": [],
        "skinOverride": {},
        "skinOverrideFromFile": {},
        "nameOverride": {},
        "glowingOverride": {},
        "hideTeamPrefix": [],
        "hideTeamSuffix": [],
        "hideBelowName": [],
        "hideCape": [],
        "filteredEntities": [],
        "filteredParticles": [],
        "hiddenEquipment": {},
        "hiddenModelParts": {},
    })
}

/// The camera, FOV and timelapse tracks of a scene. Track types use the ids of
/// Flashback's keyframe registry (`CAMERA`, ...); keyframes name their own type in
/// lower case.
fn flashback_keyframe_tracks(track: &FreeCameraTrack) -> Vec<Value> {
    let mut cam_by_tick = serde_json::Map::new();
    let mut fov_by_tick = serde_json::Map::new();
    let mut timelapse_by_tick = serde_json::Map::new();
    let mut last_lapse: Option<(u64, u64)> = None;

    let ticks = |b: &crate::free_camera::BakedSample| {
        (
            (b.sample.replay_ms / 50.0).round().max(0.0) as u64,
            (b.output_ms as f64 / 50.0).round() as u64,
        )
    };
    let baked = track.baked_samples(BAKE_STEP_MS);
    for (i, sample) in baked.iter().enumerate() {
        let (replay_tick, output_tick) = ticks(sample);
        // An added point must not land on or past the next keyframe's ticks.
        if sample.key.is_none()
            && let Some(next) = baked[i + 1..].iter().find(|b| b.key.is_some())
        {
            let (nr, no) = ticks(next);
            if replay_tick >= nr || output_tick >= no {
                continue;
            }
        }
        // Both times must grow from one timelapse keyframe to the next.
        let advances = last_lapse.is_none_or(|(r, o)| replay_tick > r && output_tick > o);
        if !advances && sample.key.is_none() {
            continue;
        }
        if advances {
            last_lapse = Some((replay_tick, output_tick));
            timelapse_by_tick.insert(
                replay_tick.to_string(),
                json!({ "ticks": output_tick, "type": "timelapse" }),
            );
        }
        let mut tick = replay_tick;
        while cam_by_tick.contains_key(&tick.to_string()) {
            tick += 1;
        }
        let pose = &sample.sample.pose;
        let [yaw, pitch, roll] = pose.to_minecraft_angles();
        let interp = if sample.smooth { "SMOOTH" } else { "LINEAR" };
        cam_by_tick.insert(
            tick.to_string(),
            json!({
                "position": pose.position,
                "yaw": yaw,
                "pitch": pitch,
                "roll": roll,
                "type": "camera",
                "interpolation_type": interp,
            }),
        );
        fov_by_tick.insert(
            tick.to_string(),
            json!({
                "fov": pose.fov_deg,
                "type": "fov",
                "interpolation_type": interp,
            }),
        );
    }

    let track = |kind: &str, keyframes| {
        json!({ "keyframeType": kind, "keyframesByTick": keyframes, "enabled": true, "customColour": 0 })
    };
    let mut tracks = vec![track("CAMERA", cam_by_tick), track("FOV", fov_by_tick)];
    // One timelapse keyframe does nothing; Flashback plays at normal speed then.
    if timelapse_by_tick.len() >= 2 {
        tracks.push(track("TIMELAPSE", timelapse_by_tick));
    }
    tracks
}

fn parse_f64_triple(value: Option<&Value>) -> Option<[f64; 3]> {
    let arr = value?.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    Some([arr[0].as_f64()?, arr[1].as_f64()?, arr[2].as_f64()?])
}

fn parse_pos_value(value: Option<&Value>) -> Option<[f64; 3]> {
    let v = value?;
    if let Some(arr) = parse_f64_triple(Some(v)) {
        return Some(arr);
    }
    Some([
        v.get("x")?.as_f64()?,
        v.get("y")?.as_f64()?,
        v.get("z")?.as_f64()?,
    ])
}

fn lerp_angle_deg(a: f64, b: f64, t: f64) -> f64 {
    let mut delta = (b - a).rem_euclid(360.0);
    if delta > 180.0 {
        delta -= 360.0;
    }
    a + delta * t
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_mod_timelines_roundtrip_and_angle_conventions_match() {
        // mc_yaw = 0 faces +Z South, mc_yaw = 90 faces -X West
        let south = FreeCameraPose {
            position: [0.0, 70.0, 0.0],
            rotation: FreeCameraPose::rotation_from_minecraft_angles(0.0, 0.0, 0.0),
            fov_deg: 70.0,
        };
        let f_south = south.forward();
        assert!(f_south[0].abs() < 1e-8 && (f_south[2] - 1.0).abs() < 1e-8);
        assert!((south.to_minecraft_angles()[0] - 0.0).abs() < 1e-8);

        let west = FreeCameraPose {
            position: [10.0, 75.0, -5.0],
            rotation: FreeCameraPose::rotation_from_minecraft_angles(90.0, 25.0, 10.0),
            fov_deg: 65.0,
        };
        let angles = west.to_minecraft_angles();
        assert!((angles[0] - 90.0).abs() < 1e-6);
        assert!((angles[1] - 25.0).abs() < 1e-6);
        assert!((angles[2] - 10.0).abs() < 1e-6);

        let track = FreeCameraTrack {
            keyframes: vec![
                FreeCameraKeyframe {
                    output_ms: 0,
                    replay_ms: 1000.0,
                    pose: south,
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: Some([3.0, 72.0, -1.0]),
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
                    pose: west,
                    output_out_ms: None,
                    output_in_ms: None,
                    position_out: None,
                    position_in: Some([7.0, 74.0, -4.0]),
                    rotation_out: None,
                    rotation_in: None,
                    fov_out: None,
                    fov_in: None,
                    replay_out_ms: None,
                    replay_in_ms: None,
                },
            ],
        };
        track.validate().unwrap();

        let rm = ReplayModTimelines::from_free_camera_track(&track, "").unwrap();
        let bytes = rm.to_pretty_json().unwrap();
        let parsed = ReplayModTimelines::from_slice(&bytes).unwrap();
        assert_eq!(
            parsed.timelines[""][1].interpolators[0].kind,
            ReplayModInterpolatorType::Simple("cubic-spline".into())
        );

        let reimported = parsed.to_free_camera_track("", 70.0).unwrap();
        assert_eq!(reimported.keyframes.len(), 2);
        assert_eq!(reimported.keyframes[0].replay_ms, 1000.0);
        assert_eq!(reimported.keyframes[1].output_ms, 4000);
        assert!(reimported.keyframes[0].position_out.is_some());
        assert!((reimported.keyframes[1].pose.to_minecraft_angles()[0] - 90.0).abs() < 1e-4);
    }

    #[test]
    fn flashback_editor_state_and_markers_roundtrip() {
        let markers = vec![
            Marker {
                time_ms: 500,
                name: Some("Start".into()),
                position: Some([-10.0, 72.0, 15.0]),
                yaw: Some(45.0),
                pitch: Some(15.0),
                roll: Some(0.0),
                dimension: Some("minecraft:overworld".into()),
                color: Some(-256),
            },
            Marker {
                time_ms: 2500,
                name: Some("End".into()),
                position: Some([12.0, 80.0, 30.0]),
                yaw: Some(135.0),
                pitch: Some(20.0),
                roll: Some(5.0),
                dimension: Some("minecraft:overworld".into()),
                color: Some(-1),
            },
        ];
        let track = markers_to_camera_track(&markers, 60.0).unwrap();
        assert_eq!(track.keyframes.len(), 2);

        let fb_state = track_to_flashback_editor_state(&track, "Main");
        let fb_reimported = flashback_editor_state_to_track(&fb_state, 70.0).unwrap();
        assert_eq!(fb_reimported.keyframes.len(), 2);
        assert!((fb_reimported.keyframes[0].pose.fov_deg - 60.0).abs() < 1e-4);

        let meta = json!({"uuid": "abc", "name": "demo", "chunks": {"c0": {"duration": 100}}});
        let updated = update_flashback_metadata_markers(&meta, &markers);
        assert_eq!(updated["markers"]["10"]["description"], "Start");
        assert_eq!(updated["markers"]["50"]["description"], "End");
    }

    fn ramp_key(output_ms: u64, replay_ms: f64, x: f64) -> FreeCameraKeyframe {
        FreeCameraKeyframe {
            output_ms,
            replay_ms,
            pose: FreeCameraPose {
                position: [x, 70.0, 0.0],
                rotation: FreeCameraPose::rotation_from_minecraft_angles(0.0, 10.0, 0.0),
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
        }
    }

    /// Ease-in speed ramp over 4 s of output, then a 30x time-lapse.
    fn ramp_track() -> FreeCameraTrack {
        let mut a = ramp_key(0, 1000.0, 0.0);
        let mut b = ramp_key(4000, 5000.0, 10.0);
        a.replay_out_ms = Some(1000.0);
        b.replay_in_ms = Some(5000.0);
        let c = ramp_key(6000, 65000.0, 20.0);
        let track = FreeCameraTrack { keyframes: vec![a, b, c] };
        track.validate().unwrap();
        track
    }

    #[test]
    fn replay_mod_time_path_follows_speed_ramps() {
        let track = ramp_track();
        assert!(track.segment_changes_speed(0));
        assert!(!track.segment_changes_speed(1));
        let rm = ReplayModTimelines::from_free_camera_track(&track, "").unwrap();
        let time_path = &rm.timelines[""][0];
        // 3 keyframes plus points every 100 ms inside the ramp only.
        assert_eq!(time_path.keyframes.len(), 3 + 39);
        assert_eq!(time_path.segments.len(), time_path.keyframes.len() - 1);
        for kf in &time_path.keyframes {
            let expected = track.sample(kf.time).unwrap().replay_ms.round();
            assert_eq!(kf.properties["timestamp"], json!(expected as i64));
        }
        // Positions keep one keyframe per camera keyframe.
        assert_eq!(rm.timelines[""][1].keyframes.len(), 3);
    }

    #[test]
    fn flashback_export_uses_timelapse_beyond_10x() {
        let track = ramp_track();
        let state = track_to_flashback_editor_state(&track, "Main");
        let tracks = state["scenes"][0]["keyframeTracks"].as_array().unwrap();
        let lapse = tracks
            .iter()
            .find(|t| t["keyframeType"] == "TIMELAPSE")
            .unwrap()["keyframesByTick"]
            .as_object()
            .unwrap();
        // The 30x segment: recording tick 100 -> 1300 over output tick 80 -> 120.
        assert_eq!(lapse["100"]["ticks"], json!(80));
        assert_eq!(lapse["1300"]["ticks"], json!(120));
        assert!(lapse.len() > 3, "ramp points are included");
        assert!(tracks.iter().all(|t| t["keyframeType"] != "SPEED"));

        let back = flashback_editor_state_to_track(&state, 70.0).unwrap();
        let last = back.keyframes.last().unwrap();
        assert_eq!(last.output_ms, 6000);
        assert_eq!(last.replay_ms, 65000.0);
        for key in &back.keyframes {
            let want = track.sample(key.output_ms).unwrap().replay_ms;
            assert!((key.replay_ms - want).abs() <= 50.0, "{} vs {}", key.replay_ms, want);
        }
    }

    #[test]
    fn flashback_editor_state_merges_into_existing_file() {
        let existing = json!({
            "replayVisuals": { "showChat": false, "renderSky": true },
            "scenes": [
                { "name": "Scene 1", "keyframeTracks": [], "exportStartTicks": -1, "exportEndTicks": -1,
                  "history": { "entries": [{"old": 1}], "position": 1 } },
                { "name": "B-roll", "keyframeTracks": [{"keyframeType": "FOV"}] }
            ],
            "sceneIndex": 0,
            "usedByPaths": ["C:/r/a.zip"],
            "hideNametags": ["x"],
        });
        let track = ramp_track();
        let merged = merge_flashback_editor_state(Some(&existing), &track, "Scene 1", Some("C:/r/b.zip"));
        assert_eq!(merged["replayVisuals"], existing["replayVisuals"]);
        assert_eq!(merged["hideNametags"], existing["hideNametags"]);
        assert_eq!(merged["scenes"][1], existing["scenes"][1]);
        assert_eq!(merged["usedByPaths"], json!(["C:/r/a.zip", "C:/r/b.zip"]));
        let scene = &merged["scenes"][0];
        assert_eq!(scene["history"], json!({ "entries": [], "position": 0 }));
        let kinds: Vec<&str> = scene["keyframeTracks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["keyframeType"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["CAMERA", "FOV", "TIMELAPSE"]);
        let camera = &scene["keyframeTracks"][0]["keyframesByTick"]["20"];
        assert_eq!(camera["type"], "camera");
        assert_eq!(camera["position"], json!([0.0, 70.0, 0.0]));

        // A fresh state has every field Flashback's EditorScene needs.
        let fresh = track_to_flashback_editor_state(&track, "Scene 1");
        assert_eq!(fresh["scenes"][0]["history"]["position"], 0);
        assert!(fresh["usedByPaths"].is_array());
        let back = flashback_editor_state_to_track(&merged, 70.0).unwrap();
        assert_eq!(back.keyframes.last().unwrap().replay_ms, 65000.0);
    }
}

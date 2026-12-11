//! World-space camera path. Coordinates, orientation, FOV and replay time can
//! each be shaped with cubic Bezier handles before a viewport is attached.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct FreeCameraPose {
    pub position: [f64; 3],
    /// Unit quaternion in x, y, z, w order.
    pub rotation: [f64; 4],
    pub fov_deg: f64,
}

impl FreeCameraPose {
    /// World-space view direction, treating camera-local negative Z as forward.
    pub fn forward(&self) -> [f64; 3] {
        let [x, y, z, w] = normalized(self.rotation);
        [
            -2.0 * (x * z + w * y),
            -2.0 * (y * z - w * x),
            -1.0 + 2.0 * (x * x + y * y),
        ]
    }

    pub fn roll_deg(&self) -> f64 {
        self.to_yaw_pitch_roll()[2]
    }

    /// Creates a unit quaternion from editor Yaw/Pitch/Roll angles in degrees
    /// (where yaw = 0 faces -Z North, yaw = 90 faces -X West, pitch > 0 looks down).
    pub fn rotation_from_yaw_pitch_roll(yaw_deg: f64, pitch_deg: f64, roll_deg: f64) -> [f64; 4] {
        let half = std::f64::consts::PI / 360.0;
        let (sy, cy) = (yaw_deg * half).sin_cos();
        let (sp, cp) = (-pitch_deg * half).sin_cos();
        let (sr, cr) = (-roll_deg * half).sin_cos();
        let yp = quat_mul([0.0, sy, 0.0, cy], [sp, 0.0, 0.0, cp]);
        normalized(quat_mul(yp, [0.0, 0.0, sr, cr]))
    }

    /// Decomposes `self.rotation` into editor `[yaw_deg, pitch_deg, roll_deg]`.
    pub fn to_yaw_pitch_roll(&self) -> [f64; 3] {
        let [x, y, z, w] = normalized(self.rotation);
        let forward = self.forward();
        let yaw = (-forward[0]).atan2(-forward[2]).to_degrees();
        let pitch = (-forward[1])
            .atan2(forward[0].hypot(forward[2]))
            .to_degrees();
        let up = [
            2.0 * (x * y - z * w),
            1.0 - 2.0 * (x * x + z * z),
            2.0 * (y * z + x * w),
        ];
        let right = [-forward[2], 0.0, forward[0]];
        let length = right[0].hypot(right[2]);
        if length < 1e-8 {
            return [yaw, pitch, 0.0];
        }
        let right = [right[0] / length, 0.0, right[2] / length];
        let base_up = [
            right[1] * forward[2] - right[2] * forward[1],
            right[2] * forward[0] - right[0] * forward[2],
            right[0] * forward[1] - right[1] * forward[0],
        ];
        let dot = |a: [f64; 3], b: [f64; 3]| a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
        let roll = dot(up, right).atan2(dot(up, base_up)).to_degrees();
        [yaw, pitch, roll]
    }

    /// Creates a unit quaternion from Minecraft / ReplayMod / Flashback angles
    /// (where mc_yaw = 0 faces +Z South, mc_yaw = 90 faces -X West, pitch > 0 looks down).
    pub fn rotation_from_minecraft_angles(
        mc_yaw_deg: f64,
        mc_pitch_deg: f64,
        roll_deg: f64,
    ) -> [f64; 4] {
        let editor_yaw = wrap_deg_180(180.0 - mc_yaw_deg);
        Self::rotation_from_yaw_pitch_roll(editor_yaw, mc_pitch_deg, roll_deg)
    }

    /// Returns `[mc_yaw_deg, mc_pitch_deg, roll_deg]` using Minecraft's yaw convention.
    pub fn to_minecraft_angles(&self) -> [f64; 3] {
        let [yaw, pitch, roll] = self.to_yaw_pitch_roll();
        [wrap_deg_180(180.0 - yaw), pitch, roll]
    }
}

fn quat_mul(a: [f64; 4], b: [f64; 4]) -> [f64; 4] {
    let [x, y, z, w] = a;
    let [bx, by, bz, bw] = b;
    [
        w * bx + x * bw + y * bz - z * by,
        w * by - x * bz + y * bw + z * bx,
        w * bz + x * by - y * bx + z * bw,
        w * bw - x * bx - y * by - z * bz,
    ]
}

fn wrap_deg_180(deg: f64) -> f64 {
    let mut wrapped = (deg + 180.0).rem_euclid(360.0) - 180.0;
    if (wrapped + 180.0).abs() < 1e-9 && deg > 0.0 {
        wrapped = 180.0;
    }
    wrapped
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreeCameraKeyframe {
    pub output_ms: u64,
    pub replay_ms: f64,
    pub pose: FreeCameraPose,
    /// Horizontal Bezier handle for the segment starting at this keyframe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_out_ms: Option<f64>,
    /// Horizontal Bezier handle for the segment ending at this keyframe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_in_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_out: Option<[f64; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position_in: Option<[f64; 3]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation_out: Option<[f64; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation_in: Option<[f64; 4]>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fov_out: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fov_in: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_out_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay_in_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FreeCameraTrack {
    pub keyframes: Vec<FreeCameraKeyframe>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FreeCameraSample {
    pub pose: FreeCameraPose,
    pub replay_ms: f64,
}

/// One point of a track sampled for export: a keyframe, or a point added inside a
/// segment whose recording time does not advance at a constant speed.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BakedSample {
    pub output_ms: u64,
    pub sample: FreeCameraSample,
    /// Index of the keyframe this is, or `None` for an added point.
    pub key: Option<usize>,
    /// The segment this point belongs to curves its position (Bezier handles).
    pub smooth: bool,
}

impl FreeCameraTrack {
    /// Whether the recording time between keyframes `i` and `i + 1` follows a curve
    /// rather than a straight line, so the playback speed changes inside the segment.
    pub fn segment_changes_speed(&self, i: usize) -> bool {
        let (Some(a), Some(b)) = (self.keyframes.get(i), self.keyframes.get(i + 1)) else {
            return false;
        };
        if a.replay_out_ms.is_none()
            && b.replay_in_ms.is_none()
            && a.output_out_ms.is_none()
            && b.output_in_ms.is_none()
        {
            return false;
        }
        // Handles placed exactly on the straight line still give a constant speed.
        let span = (b.output_ms - a.output_ms) as f64;
        (1..8).any(|n| {
            let out = a.output_ms + (span * n as f64 / 8.0).round() as u64;
            let linear = a.replay_ms + (b.replay_ms - a.replay_ms) * (out - a.output_ms) as f64 / span;
            self.sample(out).is_some_and(|s| (s.replay_ms - linear).abs() > 1.0)
        })
    }

    /// Every keyframe, plus a point every `step_ms` of output time inside segments
    /// whose speed changes. Formats that interpolate recording time linearly between
    /// keyframes (Replay Mod's time path, Flashback's timelapse) follow the curve
    /// closely when given these points.
    pub fn baked_samples(&self, step_ms: u64) -> Vec<BakedSample> {
        let step = step_ms.max(10);
        let mut out = Vec::new();
        for (i, key) in self.keyframes.iter().enumerate() {
            let smooth_out = key.position_out.is_some()
                || self.keyframes.get(i + 1).is_some_and(|n| n.position_in.is_some());
            let smooth_in = i > 0
                && (key.position_in.is_some() || self.keyframes[i - 1].position_out.is_some());
            out.push(BakedSample {
                output_ms: key.output_ms,
                sample: key_sample(key),
                key: Some(i),
                smooth: smooth_out || smooth_in,
            });
            let Some(next) = self.keyframes.get(i + 1) else {
                continue;
            };
            if !self.segment_changes_speed(i) {
                continue;
            }
            let mut t = key.output_ms + step;
            while t + step / 2 < next.output_ms {
                if let Some(sample) = self.sample(t) {
                    out.push(BakedSample {
                        output_ms: t,
                        sample,
                        key: None,
                        smooth: smooth_out,
                    });
                }
                t += step;
            }
        }
        out
    }

    /// Chunk in front of the first camera pose, useful as a preview default.
    pub fn start_view_chunk(&self, look_ahead_blocks: f64) -> Option<(i32, i32)> {
        let pose = self.keyframes.first()?.pose;
        let forward = pose.forward();
        let x = pose.position[0] + forward[0] * look_ahead_blocks;
        let z = pose.position[2] + forward[2] * look_ahead_blocks;
        Some(((x / 16.0).floor() as i32, (z / 16.0).floor() as i32))
    }

    pub fn validate(&self) -> Result<(), &'static str> {
        if self.keyframes.is_empty() {
            return Err("empty camera track");
        }
        for pair in self.keyframes.windows(2) {
            if pair[0].output_ms >= pair[1].output_ms {
                return Err("camera output times must increase");
            }
            let start = pair[0].output_ms as f64;
            let end = pair[1].output_ms as f64;
            let out = pair[0].output_out_ms.unwrap_or(start + (end - start) / 3.0);
            let incoming = pair[1]
                .output_in_ms
                .unwrap_or(start + 2.0 * (end - start) / 3.0);
            if !out.is_finite()
                || !incoming.is_finite()
                || out < start
                || incoming > end
                || out > incoming
            {
                return Err("output Bezier handles must increase within their segment");
            }
        }
        for key in &self.keyframes {
            if !key
                .pose
                .position
                .iter()
                .chain(key.pose.rotation.iter())
                .all(|n| n.is_finite())
                || !key.pose.fov_deg.is_finite()
                || !(1.0..179.0).contains(&key.pose.fov_deg)
                || !key.replay_ms.is_finite()
                || key.replay_ms < 0.0
            {
                return Err("invalid camera keyframe");
            }
            if key.pose.rotation.iter().map(|v| v * v).sum::<f64>() < 1e-12 {
                return Err("zero camera quaternion");
            }
        }
        Ok(())
    }

    pub fn sample(&self, output_ms: u64) -> Option<FreeCameraSample> {
        let first = self.keyframes.first()?;
        if output_ms <= first.output_ms {
            return Some(key_sample(first));
        }
        for pair in self.keyframes.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            if output_ms > b.output_ms {
                continue;
            }
            let start = a.output_ms as f64;
            let end = b.output_ms as f64;
            let t = match (a.output_out_ms, b.output_in_ms) {
                (None, None) => {
                    (output_ms - a.output_ms) as f64 / (b.output_ms - a.output_ms) as f64
                }
                _ => {
                    let out = a.output_out_ms.unwrap_or(start + (end - start) / 3.0);
                    let incoming = b.output_in_ms.unwrap_or(start + 2.0 * (end - start) / 3.0);
                    invert_cubic_time(start, out, incoming, end, output_ms as f64)
                }
            };
            let mut position = [0.0; 3];
            for axis in 0..3 {
                position[axis] = cubic(
                    a.pose.position[axis],
                    a.position_out.map(|p| p[axis]),
                    b.position_in.map(|p| p[axis]),
                    b.pose.position[axis],
                    t,
                );
            }
            let q0 = normalized(a.pose.rotation);
            let q3 = normalized(b.pose.rotation);
            let rotation = if a.rotation_out.is_none() && b.rotation_in.is_none() {
                slerp(q0, q3, t)
            } else {
                let q1 = normalized(a.rotation_out.unwrap_or(q0));
                let q2 = normalized(b.rotation_in.unwrap_or(q3));
                let l0 = slerp(q0, q1, t);
                let l1 = slerp(q1, q2, t);
                let l2 = slerp(q2, q3, t);
                slerp(slerp(l0, l1, t), slerp(l1, l2, t), t)
            };
            return Some(FreeCameraSample {
                pose: FreeCameraPose {
                    position,
                    rotation,
                    fov_deg: cubic(a.pose.fov_deg, a.fov_out, b.fov_in, b.pose.fov_deg, t)
                        .clamp(1.0, 179.0),
                },
                replay_ms: cubic(a.replay_ms, a.replay_out_ms, b.replay_in_ms, b.replay_ms, t)
                    .max(0.0),
            });
        }
        Some(key_sample(self.keyframes.last().unwrap()))
    }
}

fn key_sample(key: &FreeCameraKeyframe) -> FreeCameraSample {
    FreeCameraSample {
        pose: FreeCameraPose {
            rotation: normalized(key.pose.rotation),
            ..key.pose
        },
        replay_ms: key.replay_ms,
    }
}

fn cubic(a: f64, out: Option<f64>, incoming: Option<f64>, b: f64, t: f64) -> f64 {
    if out.is_none() && incoming.is_none() {
        return a + (b - a) * t;
    }
    let p1 = out.unwrap_or(a + (b - a) / 3.0);
    let p2 = incoming.unwrap_or(a + (b - a) * 2.0 / 3.0);
    let u = 1.0 - t;
    a * u * u * u + 3.0 * p1 * u * u * t + 3.0 * p2 * u * t * t + b * t * t * t
}

fn invert_cubic_time(start: f64, out: f64, incoming: f64, end: f64, target: f64) -> f64 {
    let mut low = 0.0;
    let mut high = 1.0;
    for _ in 0..40 {
        let mid = (low + high) / 2.0;
        let x = cubic(start, Some(out), Some(incoming), end, mid);
        if x < target {
            low = mid;
        } else {
            high = mid;
        }
    }
    (low + high) / 2.0
}

fn normalized(q: [f64; 4]) -> [f64; 4] {
    let length = q.iter().map(|v| v * v).sum::<f64>().sqrt();
    if length < 1e-12 {
        return [0.0, 0.0, 0.0, 1.0];
    }
    q.map(|v| v / length)
}

fn slerp(a: [f64; 4], mut b: [f64; 4], t: f64) -> [f64; 4] {
    let mut dot: f64 = a.iter().zip(b.iter()).map(|(x, y)| x * y).sum();
    if dot < 0.0 {
        b = b.map(|v| -v);
        dot = -dot;
    }
    if dot > 0.9995 {
        return normalized(std::array::from_fn(|i| a[i] + (b[i] - a[i]) * t));
    }
    let theta = dot.clamp(-1.0, 1.0).acos();
    let scale = theta.sin();
    let left = ((1.0 - t) * theta).sin() / scale;
    let right = (t * theta).sin() / scale;
    normalized(std::array::from_fn(|i| a[i] * left + b[i] * right))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn samples_position_orientation_fov_and_replay_time() {
        let key = |output_ms, replay_ms, x, rotation, fov_deg| FreeCameraKeyframe {
            output_ms,
            replay_ms,
            pose: FreeCameraPose {
                position: [x, 70.0, 0.0],
                rotation,
                fov_deg,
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
        };
        let mut track = FreeCameraTrack {
            keyframes: vec![
                key(0, 0.0, 0.0, [0.0, 0.0, 0.0, 1.0], 70.0),
                key(1000, 2000.0, 10.0, [0.0, 1.0, 0.0, 0.0], 90.0),
            ],
        };
        track.keyframes[0].position_out = Some([10.0, 70.0, 0.0]);
        track.keyframes[1].position_in = Some([10.0, 70.0, 0.0]);
        track.validate().unwrap();
        assert_eq!(track.start_view_chunk(50.0), Some((0, -4)));
        let sample = track.sample(500).unwrap();
        assert!(sample.pose.position[0] > 5.0);
        assert_eq!(sample.pose.fov_deg, 80.0);
        assert_eq!(sample.replay_ms, 1000.0);
        assert!((sample.pose.rotation.iter().map(|v| v * v).sum::<f64>() - 1.0).abs() < 1e-10);
        assert!((sample.pose.forward().iter().map(|v| v * v).sum::<f64>() - 1.0).abs() < 1e-10);
        track.keyframes[0].output_out_ms = Some(100.0);
        track.keyframes[1].output_in_ms = Some(400.0);
        track.validate().unwrap();
        assert!(track.sample(500).unwrap().replay_ms > 1000.0);
        track.keyframes[0].output_out_ms = Some(800.0);
        assert!(track.validate().is_err());
        let roll_pose = FreeCameraPose {
            position: [0.0; 3],
            rotation: [
                0.0,
                0.0,
                -std::f64::consts::FRAC_1_SQRT_2,
                std::f64::consts::FRAC_1_SQRT_2,
            ],
            fov_deg: 70.0,
        };
        assert!((roll_pose.roll_deg() - 90.0).abs() < 1e-8);
    }
}

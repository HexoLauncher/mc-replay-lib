//! Camera animation timeline. Output time and replay time are independent.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct CameraPose {
    /// Horizontal orbit angle, degrees.
    pub yaw: f32,
    /// Vertical orbit angle, degrees.
    pub pitch: f32,
    /// Scale relative to automatic scene framing; 2 is twice as close.
    pub zoom: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CameraKeyframe {
    pub output_ms: u64,
    pub replay_ms: u64,
    pub pose: CameraPose,
    #[serde(default)]
    pub yaw_out: Option<f32>,
    #[serde(default)]
    pub yaw_in: Option<f32>,
    #[serde(default)]
    pub pitch_out: Option<f32>,
    #[serde(default)]
    pub pitch_in: Option<f32>,
    #[serde(default)]
    pub zoom_out: Option<f32>,
    #[serde(default)]
    pub zoom_in: Option<f32>,
    /// Absolute Bezier control times for replay-time remapping.
    #[serde(default)]
    pub replay_out_ms: Option<f64>,
    #[serde(default)]
    pub replay_in_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CameraTrack {
    pub keyframes: Vec<CameraKeyframe>,
}

impl CameraTrack {
    pub fn sample(&self, output_ms: u64) -> Option<(CameraPose, u64)> {
        let keys = &self.keyframes;
        let first = keys.first()?;
        if output_ms <= first.output_ms {
            return Some((first.pose, first.replay_ms));
        }
        for pair in keys.windows(2) {
            let (a, b) = (&pair[0], &pair[1]);
            if output_ms > b.output_ms {
                continue;
            }
            let span = b.output_ms.saturating_sub(a.output_ms);
            if span == 0 {
                return Some((b.pose, b.replay_ms));
            }
            let t = (output_ms - a.output_ms) as f32 / span as f32;
            let pose = CameraPose {
                yaw: curve(a.pose.yaw, a.yaw_out, b.yaw_in, b.pose.yaw, t),
                pitch: curve(a.pose.pitch, a.pitch_out, b.pitch_in, b.pose.pitch, t),
                zoom: curve(a.pose.zoom, a.zoom_out, b.zoom_in, b.pose.zoom, t).max(0.01),
            };
            let replay_ms = curve_f64(
                a.replay_ms as f64,
                a.replay_out_ms,
                b.replay_in_ms,
                b.replay_ms as f64,
                t as f64,
            )
            .round()
            .max(0.0) as u64;
            return Some((pose, replay_ms));
        }
        let last = keys.last().unwrap();
        Some((last.pose, last.replay_ms))
    }

    pub fn orbit_demo(duration_ms: u64, replay_duration_ms: u64) -> Self {
        let key = |output_ms, replay_ms, yaw, pitch, zoom| CameraKeyframe {
            output_ms,
            replay_ms,
            pose: CameraPose { yaw, pitch, zoom },
            yaw_out: None,
            yaw_in: None,
            pitch_out: None,
            pitch_in: None,
            zoom_out: None,
            zoom_in: None,
            replay_out_ms: None,
            replay_in_ms: None,
        };
        Self {
            keyframes: vec![
                key(0, 0, 25.0, 38.0, 1.2),
                key(duration_ms / 2, replay_duration_ms / 2, 115.0, 50.0, 1.35),
                key(duration_ms, replay_duration_ms, 205.0, 35.0, 1.1),
            ],
        }
    }
}

fn curve(a: f32, out: Option<f32>, incoming: Option<f32>, b: f32, t: f32) -> f32 {
    if out.is_none() && incoming.is_none() {
        return a + (b - a) * t;
    }
    let p1 = out.unwrap_or(a + (b - a) / 3.0);
    let p2 = incoming.unwrap_or(a + (b - a) * 2.0 / 3.0);
    let u = 1.0 - t;
    a * u.powi(3) + 3.0 * p1 * u * u * t + 3.0 * p2 * u * t * t + b * t.powi(3)
}

fn curve_f64(a: f64, out: Option<f64>, incoming: Option<f64>, b: f64, t: f64) -> f64 {
    if out.is_none() && incoming.is_none() {
        return a + (b - a) * t;
    }
    let p1 = out.unwrap_or(a + (b - a) / 3.0);
    let p2 = incoming.unwrap_or(a + (b - a) * 2.0 / 3.0);
    let u = 1.0 - t;
    a * u.powi(3) + 3.0 * p1 * u * u * t + 3.0 * p2 * u * t * t + b * t.powi(3)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_and_replay_clock_interpolate() {
        let mut track = CameraTrack::orbit_demo(1000, 2000);
        track.keyframes[0].yaw_out = Some(200.0);
        track.keyframes[1].yaw_in = Some(200.0);
        let (pose, replay_ms) = track.sample(250).unwrap();
        assert_eq!(replay_ms, 500);
        assert!(pose.yaw > 100.0);
    }

    #[test]
    fn replay_time_handles_change_speed() {
        let mut track = CameraTrack::orbit_demo(1000, 1000);
        track.keyframes[0].replay_out_ms = Some(0.0);
        track.keyframes[1].replay_in_ms = Some(0.0);
        let (_, replay_ms) = track.sample(250).unwrap();
        assert!(replay_ms < 250);
    }
}

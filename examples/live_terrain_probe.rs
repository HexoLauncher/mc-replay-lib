//! Times the editor's live block mesh: first decode, then seeks forward and backward.
//! Each step reports the chunks remeshed and sent since the previous step.
//! cargo run --release --example live_terrain_probe -- recording.mcpr [radius]
use std::collections::HashMap;
use std::time::Instant;

use mc_replay_lib::editor_api::EditorSession;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).ok_or("usage: live_terrain_probe <recording> [radius]")?;
    let radius: i32 = std::env::args().nth(2).map(|r| r.parse()).transpose()?.unwrap_or(12);
    let session = EditorSession::open(&path)?;
    let duration = session.archive().duration_ms();
    let mut times: Vec<u64> = (0..=10).map(|i| duration * i / 10).collect();
    times.extend([duration / 2, duration / 2 + 50, duration / 2 + 100, 1_000, duration - 1]);
    let mut known = HashMap::new();
    for t in times {
        let started = Instant::now();
        let terrain = session.live_terrain(t, None, radius, &known)?;
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        let dimension = session.dimension_at(t).unwrap_or("?").to_string();
        // Remember what a client would now hold.
        known = decode_keys(&terrain.bytes);
        println!(
            "t={:>7} ms  chunks={:>4} sent={:>4} quads={:>8} bytes={:>9}  {:>8.1} ms  {}",
            t, terrain.chunk_count, terrain.sent_chunks, terrain.quad_count, terrain.bytes.len(), elapsed, dimension
        );
    }
    Ok(())
}

fn decode_keys(bytes: &[u8]) -> HashMap<(i32, i32), u32> {
    let u32_at = |at: usize| u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap());
    let mut keys = HashMap::new();
    let mut at = 12;
    for _ in 0..u32_at(8) {
        let (x, z, key, quads) = (u32_at(at) as i32, u32_at(at + 4) as i32, u32_at(at + 8), u32_at(at + 12));
        keys.insert((x, z), key);
        at += 16 + if quads == u32::MAX { 0 } else { quads as usize * 8 };
    }
    keys
}

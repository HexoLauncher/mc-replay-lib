use mc_replay_lib::{Metadata, ReplayArchive, ReplayFormat};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    for path in std::env::args().skip(1) {
        let replay = ReplayArchive::open(&path)?;
        println!("{path}");
        println!("  format: {:?}", replay.format());
        println!("  duration: {} ms", replay.duration_ms());
        println!("  markers: {}", replay.markers().len());
        println!("  thumbnail: {}", replay.thumbnail()?.is_some());
        match replay.metadata() {
            Metadata::ReplayMod(meta) => {
                println!(
                    "  Minecraft: {:?}, protocol: {:?}",
                    meta.mcversion, meta.protocol
                );
            }
            Metadata::Flashback(meta) => {
                println!(
                    "  Minecraft: {:?}, segments: {}",
                    meta.version_string,
                    meta.chunks.len()
                );
                for segment in replay.flashback_segments().unwrap() {
                    println!(
                        "    {}: tick {} +{}",
                        segment.entry_name, segment.start_tick, segment.duration_ticks
                    );
                    let mut actions = 0u64;
                    let mut snapshots = 0u64;
                    let mut ticks = 0u64;
                    let mut last_tick = 0u64;
                    let mut action_counts = std::collections::BTreeMap::<String, u64>::new();
                    replay.for_each_flashback_action(segment.entry_name, |action| {
                        actions += 1;
                        snapshots += u64::from(action.snapshot);
                        ticks += u64::from(action.name == "flashback:action/next_tick");
                        last_tick = action.tick;
                        *action_counts.entry(action.name).or_default() += 1;
                        Ok(())
                    })?;
                    println!(
                        "      actions: {actions}, snapshot: {snapshots}, ticks: {ticks}, last action tick: {last_tick}"
                    );
                    for (name, count) in action_counts {
                        println!("        {name}: {count}");
                    }
                }
            }
        }
        if replay.format() == ReplayFormat::ReplayMod {
            let mut count = 0u64;
            let mut last = 0u32;
            replay.for_each_replay_mod_packet(|packet| {
                count += 1;
                last = packet.time_ms;
                Ok(())
            })?;
            println!("  packets: {count}, last packet: {last} ms");
        }
    }
    Ok(())
}

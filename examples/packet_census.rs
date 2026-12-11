use mc_replay_lib::{ReplayArchive, ReplayFormat};
use std::collections::BTreeMap;

fn varint(bytes: &[u8]) -> Option<u32> {
    let mut value = 0u32;
    for (index, &byte) in bytes.iter().take(5).enumerate() {
        value |= ((byte & 0x7f) as u32) << (index * 7);
        if byte & 0x80 == 0 {
            return Some(value);
        }
    }
    None
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).expect("recording path");
    let replay = ReplayArchive::open(path)?;
    let mut counts = BTreeMap::<u32, (usize, Vec<u8>)>::new();
    match replay.format() {
        ReplayFormat::Flashback => {
            for segment in replay.flashback_segments().unwrap() {
                replay.for_each_flashback_action(segment.entry_name, |action| {
                    if action.name == "flashback:action/game_packet" {
                        if let Some(id) = varint(&action.bytes) {
                            let entry = counts
                                .entry(id)
                                .or_insert((0, action.bytes.iter().take(16).copied().collect()));
                            entry.0 += 1;
                        }
                    }
                    Ok(())
                })?;
            }
        }
        ReplayFormat::ReplayMod => replay.for_each_replay_mod_packet(|packet| {
            let entry = counts
                .entry(packet.id)
                .or_insert((0, packet.bytes.iter().take(16).copied().collect()));
            entry.0 += 1;
            Ok(())
        })?,
    }
    for (id, (count, sample)) in counts {
        println!("{id:02x} {count:>6} {sample:02x?}");
    }
    Ok(())
}

use mc_replay_lib::ReplayArchive;
use std::collections::BTreeMap;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let replay = ReplayArchive::open(std::env::args().nth(1).expect("recording"))?;
    let mut chunks = BTreeMap::<(i32, i32), (u64, u64, u64)>::new();
    for segment in replay.flashback_segments().unwrap() {
        replay.for_each_flashback_action(segment.entry_name, |action| {
            if action.name == "flashback:action/game_packet"
                && action.bytes.first() == Some(&0x09)
                && action.bytes.len() >= 9
            {
                let pos = i64::from_be_bytes(action.bytes[1..9].try_into().unwrap());
                let x = (pos >> 38) as i32;
                let z = (pos << 26 >> 38) as i32;
                let record = chunks
                    .entry((x.div_euclid(16), z.div_euclid(16)))
                    .or_insert((0, action.tick, action.tick));
                record.0 += 1;
                record.1 = record.1.min(action.tick);
                record.2 = record.2.max(action.tick);
            }
            Ok(())
        })?;
    }
    let mut entries: Vec<_> = chunks.into_iter().collect();
    entries.sort_by_key(|(_, (count, _, _))| std::cmp::Reverse(*count));
    for (chunk, (count, first, last)) in entries.into_iter().take(20) {
        println!("{chunk:?}: {count}, ticks {first}..{last}");
    }
    Ok(())
}

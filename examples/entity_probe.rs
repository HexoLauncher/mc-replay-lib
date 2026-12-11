use mc_replay_lib::{ReplayArchive, entities::EntityTimeline};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    if args.is_empty() {
        return Err("expected: recording [time_ms ...]".into());
    }
    let archive = ReplayArchive::open(&args[0])?;
    let timeline = EntityTimeline::from_archive(&archive)?;
    println!("indexed {} entity events", timeline.event_count());
    let mut cursor = timeline.cursor();
    for time in args.iter().skip(1) {
        let time_ms = time.parse()?;
        let entities = cursor.seek_ms(time_ms);
        println!("time_ms={time_ms}, entities={}", entities.len());
        for entity in entities.values().take(3) {
            println!(
                "  id={} type={} pos={:?} yaw={:.1} dimension={:?}",
                entity.id, entity.type_id, entity.position, entity.yaw, entity.dimension
            );
        }
    }
    Ok(())
}

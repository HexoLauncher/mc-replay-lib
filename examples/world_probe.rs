use mc_replay_lib::{ReplayArchive, ReplayFormat, world::BlockWorld};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).expect("recording path");
    let archive = ReplayArchive::open(path)?;
    let world = match archive.format() {
        ReplayFormat::Flashback => BlockWorld::from_flashback_at_tick(&archive, 400, 2)?,
        ReplayFormat::ReplayMod => {
            BlockWorld::from_replay_mod_at_ms(&archive, archive.duration_ms() as u32, 4)?
        }
    };
    println!(
        "chunks: {}, non-air blocks: {}",
        world.chunks.len(),
        world.non_air_count()
    );
    if let Some(chunk) = world.chunks.values().next() {
        println!(
            "first chunk: ({}, {}), sections: {}, non-air: {}",
            chunk.x,
            chunk.z,
            chunk.sections.len(),
            chunk.non_air_count()
        );
    }
    Ok(())
}

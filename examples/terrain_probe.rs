use mc_replay_lib::{ReplayArchive, ReplayFormat, terrain::SurfaceScene};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args().nth(1).expect("recording path");
    let archive = ReplayArchive::open(path)?;
    let tick = std::env::args()
        .nth(2)
        .map(|value| value.parse::<u64>())
        .transpose()?;
    let scene = match archive.format() {
        ReplayFormat::Flashback => match tick {
            Some(tick) => SurfaceScene::from_flashback_at_tick(&archive, tick, 4)?,
            None => SurfaceScene::from_flashback(&archive, 4)?,
        },
        ReplayFormat::ReplayMod => {
            SurfaceScene::from_replay_mod(&archive, archive.duration_ms() as u32, 4)?
        }
    };
    println!(
        "chunks: {} bounds: {:?}",
        scene.chunks.len(),
        scene.bounds()
    );
    println!("height(0, 0): {:?}", scene.height_at(0, 0));
    Ok(())
}

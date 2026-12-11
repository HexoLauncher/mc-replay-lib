//! Command-line entry point for the local MC Replay editor server.

use std::path::PathBuf;

use mc_replay_lib::editor_server::{EditorServerConfig, spawn};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut config = EditorServerConfig::default();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--port" | "-p" => {
                config.port = args.next().ok_or("--port requires a number")?.parse()?;
            }
            "--host" => {
                config.host = args.next().ok_or("--host requires an address")?;
            }
            "--help" | "-h" => {
                println!(
                    "Usage: mc-replay-editor [--port 7878] [--host 127.0.0.1] [recording.mcpr|.zip]"
                );
                return Ok(());
            }
            other => config.initial_recording = Some(PathBuf::from(other)),
        }
    }

    let server = spawn(config)?;
    println!(
        "MC Replay Editor server listening at http://{}/editor/",
        server.local_addr()
    );
    server.wait()?;
    Ok(())
}

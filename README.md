# mc-replay-lib

Rust library and camera editor for Minecraft **Replay Mod** (`.mcpr`) and **Flashback** recordings. Previews are rendered by a real Minecraft client through [mc-replay-bridge](https://github.com/HexoLauncher/mc-replay-bridge).

![Editor](editor/screenshot.png)

## Features

- Read recordings from 1.16.2 to 26.4: metadata, markers, chunks, block changes, entities, players and chat.
- Seek the world and entities to any moment.
- Edit camera paths and markers in a Blender-style editor, with time-lapse, speed ramps and follow-player.
- Convert camera paths between Replay Mod, Flashback and JSON, and write them back into the recording, optionally trimmed.

## Run the editor

```sh
pnpm --dir editor install
pnpm --dir editor build
cargo run --release --bin mc-replay-editor -- [recording]
```

Then open http://127.0.0.1:7878/editor/. To embed the editor in a launcher, see [editor/INTEGRATION.md](editor/INTEGRATION.md).

## Rendered previews

The editor forwards each frame to a hidden Minecraft client running mc-replay-bridge, chosen from `preview-clients.json`:

- Flashback only plays recordings with the same protocol.
- Replay Mod also upgrades older recordings, down to 1.8.

Without a client, the editor still shows terrain in Solid mode.

## Tests

```sh
cargo test
pnpm --dir editor test
```

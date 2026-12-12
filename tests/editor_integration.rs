use std::fs::File;
use std::io::Write;

use mc_replay_lib::archive_edit::ArchiveEdits;
use mc_replay_lib::editor_api::{EditorSession, export_camera_json, import_camera_json};
use mc_replay_lib::gamestate::GameEventKind;
use mc_replay_lib::timeline_io::markers_to_camera_track;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

fn build_heightmap_chunk_packet(packet_id: u8, cx: i32, cz: i32, raw_height: u64) -> Vec<u8> {
    let mut pkt = vec![packet_id];
    pkt.extend_from_slice(&cx.to_be_bytes());
    pkt.extend_from_slice(&cz.to_be_bytes());
    pkt.push(10); // anonymous NBT compound (1.20.2+)
    pkt.push(12); // LongArray tag
    pkt.extend_from_slice(&13u16.to_be_bytes());
    pkt.extend_from_slice(b"WORLD_SURFACE");
    pkt.extend_from_slice(&37i32.to_be_bytes());
    pkt.extend_from_slice(&raw_height.to_be_bytes());
    pkt.extend(vec![0u8; 36 * 8]);
    pkt.push(0); // end compound
    pkt
}

#[test]
fn replay_mod_1_20_4_full_editor_session_and_writeback() {
    let dir = tempfile::tempdir().unwrap();
    let mcpr_path = dir.path().join("test_1_20_4.mcpr");
    {
        let mut zip = ZipWriter::new(File::create(&mcpr_path).unwrap());
        let opts = SimpleFileOptions::default();
        zip.start_file("metaData.json", opts).unwrap();
        zip.write_all(
            br#"{"fileFormat":"MCPR","fileFormatVersion":14,"protocol":765,"duration":6000,"mcversion":"1.20.4","serverName":"TestServer"}"#,
        )
        .unwrap();
        zip.start_file("markers.json", opts).unwrap();
        zip.write_all(
            br#"[{"realTimestamp":1000,"value":{"name":"Intro","position":{"x":4.0,"y":72.0,"z":8.0,"yaw":0.0,"pitch":15.0,"roll":0.0}}},{"realTimestamp":4000,"value":{"name":"Outro","position":{"x":12.0,"y":76.0,"z":14.0,"yaw":90.0,"pitch":20.0,"roll":0.0}}}]"#,
        )
        .unwrap();

        // Build recording.tmcpr for 1.20.4 (protocol 765):
        // - map_chunk = 0x25
        // - player_info = 0x3c
        // - spawn_entity = 0x01
        // - rel_entity_move = 0x2c
        // - system_chat = 0x69
        // - respawn = 0x45
        let mut tmcpr = Vec::new();
        let append_pkt = |buf: &mut Vec<u8>, ms: i32, payload: &[u8]| {
            buf.extend_from_slice(&ms.to_be_bytes());
            buf.extend_from_slice(&(payload.len() as i32).to_be_bytes());
            buf.extend_from_slice(payload);
        };

        // 1) Chunk (0, 0) at 50ms
        let chunk_pkt = build_heightmap_chunk_packet(0x25, 0, 0, 135); // Y = 135 - 65 = 70
        append_pkt(&mut tmcpr, 50, &chunk_pkt);

        // 2) PlayerInfo ADD_PLAYER for UUID [0x11; 16] -> "BuilderBob"
        let mut pinfo = vec![0x3c, 0x01, 0x01];
        pinfo.extend([0x11; 16]);
        pinfo.push(10);
        pinfo.extend_from_slice(b"BuilderBob");
        pinfo.push(0);
        append_pkt(&mut tmcpr, 100, &pinfo);

        // 3) SpawnEntity id=5 with BuilderBob's UUID
        let mut spawn = vec![0x01, 5];
        spawn.extend([0x11; 16]);
        spawn.push(122); // player entity type
        for c in [2.0f64, 70.0, 3.0] {
            spawn.extend_from_slice(&c.to_be_bytes());
        }
        spawn.extend_from_slice(&[0, 64, 64]); // pitch, yaw, head_yaw
        append_pkt(&mut tmcpr, 150, &spawn);

        // 4) Move BuilderBob at 1200ms
        let mut mv = vec![0x2c, 5];
        mv.extend_from_slice(&(4 * 4096i16).to_be_bytes());
        mv.extend_from_slice(&0i16.to_be_bytes());
        mv.extend_from_slice(&(2 * 4096i16).to_be_bytes());
        mv.push(1);
        append_pkt(&mut tmcpr, 1200, &mv);

        // 5) SystemChat at 2000ms (1.20.4 uses NBT text component)
        let mut chat = vec![0x69, 8]; // packet 0x69 + TAG_String (8)
        let msg = "Hello Replay Editor!";
        chat.extend_from_slice(&(msg.len() as u16).to_be_bytes());
        chat.extend_from_slice(msg.as_bytes());
        chat.push(0); // isActionBar = false
        append_pkt(&mut tmcpr, 2000, &chat);

        // 6) Respawn into nether at 3500ms (1.20.4: dim_type string + world_name string)
        let mut respawn = vec![0x45];
        for s in ["minecraft:the_nether", "minecraft:the_nether"] {
            respawn.push(s.len() as u8);
            respawn.extend_from_slice(s.as_bytes());
        }
        append_pkt(&mut tmcpr, 3500, &respawn);

        zip.start_file("recording.tmcpr", opts).unwrap();
        zip.write_all(&tmcpr).unwrap();
        zip.finish().unwrap();
    }

    let mut session = EditorSession::open(&mcpr_path).unwrap();
    let summary = session.summary(4).unwrap();

    assert_eq!(summary.mc_version.as_deref(), Some("1.20.4"));
    assert_eq!(summary.players.len(), 1);
    assert_eq!(summary.players[0].name, "BuilderBob");
    assert!(
        summary
            .dimensions
            .contains(&"minecraft:the_nether".to_string())
    );
    assert!(summary.events.iter().any(|ev| matches!(
        &ev.kind,
        GameEventKind::Chat { message, .. } if message == "Hello Replay Editor!"
    )));

    let terrain = summary
        .terrain
        .as_ref()
        .expect("terrain heightmap extracted");
    assert_eq!(terrain.chunk_count, 1);
    assert_eq!(terrain.heights[0], 70);

    let ents = session.entities_at(1500);
    assert_eq!(ents.len(), 1);
    assert_eq!(ents[0].name.as_deref(), Some("BuilderBob"));
    assert!(ents[0].is_player);
    assert_eq!(ents[0].position, [6.0, 70.0, 5.0]);

    // Convert markers -> camera track, write back to trimmed .mcpr, and verify
    let track = markers_to_camera_track(&summary.markers, 65.0).unwrap();
    let (_, exported_fb) = export_camera_json("flashback_editor", &track, None).unwrap();
    let reimported = import_camera_json(&exported_fb, 65.0).unwrap();
    assert_eq!(reimported.source_format, "flashback_editor");

    let trimmed_path = dir.path().join("trimmed_out.mcpr");
    session
        .save_to_path(
            Some(&trimmed_path),
            &ArchiveEdits {
                markers: None,
                camera_track: Some(track),
                trim_range_ms: Some((500, 4500)),
                rename: Some("Edited 1.20.4".into()),
                mask: None,
            },
        )
        .unwrap();

    let trimmed_session = EditorSession::open(&trimmed_path).unwrap();
    let trimmed_summary = trimmed_session.summary(4).unwrap();
    assert_eq!(trimmed_summary.duration_ms, 4000);
    assert_eq!(
        trimmed_summary.server_name.as_deref(),
        Some("Edited 1.20.4")
    );
    assert!(trimmed_summary.embedded_track.is_some());
    // Setup chunk & player spawn before 500ms were preserved at t=0!
    assert!(trimmed_summary.terrain.is_some());
    assert_eq!(
        trimmed_session.entities_at(700)[0].name.as_deref(),
        Some("BuilderBob")
    );
}

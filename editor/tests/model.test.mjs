import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  cleanTrackForExport, clone, duplicateKey, exportReplayModTimelinesLocal,
  fromMinecraftAngles, fromYawPitchRoll, getChannelHandleValue, getChannelValue,
  importAnyTrackJsonLocal, insertKey, markersToTrackLocal, moveOutputKey,
  movePositionKey, sampleTrack, setChannelHandle, setChannelValue,
  setKeyTangentMode, toMinecraftAngles, toYawPitchRoll, validateTrack,
} from '../src/lib/core/model.js';

const demo = JSON.parse(readFileSync(new URL('../../demo/camera_free_12s.json', import.meta.url)));

test('the shipped camera path opens and samples its output and replay clocks', () => {
  validateTrack(demo);
  assert.equal(sampleTrack(demo, 0).replay_ms, 1000);
  assert.equal(sampleTrack(demo, 6000).replay_ms, 4500);
  assert.equal(sampleTrack(demo, 12000).replay_ms, 8500);
  assert.equal(sampleTrack(demo, 6000).pose.position[0], -40);
});

test('horizontal Bezier handles change the time parameter', () => {
  const track = { keyframes: [
    { output_ms: 0, replay_ms: 0, pose: { position: [0, 0, 0], rotation: [0, 0, 0, 1], fov_deg: 70 }, output_out_ms: 100 },
    { output_ms: 1000, replay_ms: 2000, pose: { position: [10, 0, 0], rotation: [0, 0, 0, 1], fov_deg: 90 }, output_in_ms: 400 },
  ] };
  validateTrack(track);
  assert.ok(sampleTrack(track, 500).replay_ms > 1000);
  track.keyframes[0].output_out_ms = 800;
  assert.throws(() => validateTrack(track));
});

test('dragging a key moves its own handles and preserves order', () => {
  const track = clone(demo);
  track.keyframes[1].output_in_ms = 5000;
  track.keyframes[1].output_out_ms = 7000;
  moveOutputKey(track, 1, 6500);
  assert.equal(track.keyframes[1].output_ms, 6500);
  assert.equal(track.keyframes[1].output_in_ms, 5500);
  assert.equal(track.keyframes[1].output_out_ms, 7500);
  validateTrack(track);
  movePositionKey(track, 1, 0, -35);
  assert.equal(track.keyframes[1].position_in[0], -39);
  validateTrack(track);
});

test('inserting and duplicating keys preserve valid ordering and values', () => {
  const track = clone(demo), before = sampleTrack(track, 3000);
  const index = insertKey(track, 3000);
  assert.equal(track.keyframes[index].output_ms, 3000);
  assert.ok(Math.abs(track.keyframes[index].replay_ms - before.replay_ms) < 1e-8);
  const dupIdx = duplicateKey(track, index, 400);
  assert.equal(dupIdx, index + 1);
  assert.equal(track.keyframes[dupIdx].output_ms, 3400);
  validateTrack(track);
});

test('yaw pitch roll and Minecraft angles round trip accurately', () => {
  const angles = toYawPitchRoll(fromYawPitchRoll(30, 25, 15));
  for (const [i, expected] of [30, 25, 15].entries()) assert.ok(Math.abs(angles[i] - expected) < 1e-8);

  const mcAngles = toMinecraftAngles(fromMinecraftAngles(90, 20, -10));
  for (const [i, expected] of [90, 20, -10].entries()) assert.ok(Math.abs(mcAngles[i] - expected) < 1e-8);
});

test('yaw pitch roll curve channels and tangent modes edit valid rotation handles', () => {
  const track = clone(demo);
  setChannelValue(track, 1, 'yaw', 45);
  assert.ok(Math.abs(getChannelValue(track, 1, 'yaw') - 45) < 1e-6);
  setChannelHandle(track, 0, 'out', 'yaw', 2000, 30);
  assert.ok(Array.isArray(track.keyframes[0].rotation_out));
  assert.ok(Math.abs(getChannelHandleValue(track, 0, 1, 'out', 'yaw') - 30) < 1e-5);
  validateTrack(track);

  setKeyTangentMode(track, 1, 'smooth');
  assert.ok(track.keyframes[1].position_in && track.keyframes[1].position_out);
  assert.ok(track.keyframes[1].rotation_in && track.keyframes[1].rotation_out);
  validateTrack(cleanTrackForExport(track));

  setKeyTangentMode(track, 1, 'linear');
  assert.equal(track.keyframes[1].position_in, undefined);
  assert.equal(track.keyframes[1].rotation_in, undefined);
  validateTrack(cleanTrackForExport(track));
});

test('local ReplayMod timelines and markers conversions round trip', () => {
  const rmJson = exportReplayModTimelinesLocal(demo);
  const imported = importAnyTrackJsonLocal(rmJson, 50);
  assert.equal(imported.source_format, 'replaymod_timelines');
  assert.equal(imported.track.keyframes.length, 3);
  assert.equal(imported.track.keyframes[1].replay_ms, 4500);

  const markerTrack = markersToTrackLocal([
    { time_ms: 500, position: [1, 70, 2], yaw: 0, pitch: 10, roll: 0 },
    { time_ms: 1500, position: [5, 72, 8], yaw: 90, pitch: 15, roll: 0 },
  ], 65);
  assert.equal(markerTrack.keyframes.length, 2);
});

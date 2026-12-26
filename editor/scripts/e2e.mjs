import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Semantic E2E behavior baseline for ReplayEditor (zero hardcoded page coordinates).
 * Usage: node scripts/e2e.mjs [launcher-node_modules] [editor-url] [--url <url>] [--shots <dir>] [--mock]
 * Env:   EDITOR_URL / BASE_URL, HOST_NODE_MODULES
 */
const args = process.argv.slice(2);
let shotsDir = null;
let urlFlag = null;
let forceMock = false;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--shots') {
    shotsDir = args[++i];
  } else if (args[i] === '--url') {
    urlFlag = args[++i];
  } else if (args[i] === '--mock') {
    forceMock = true;
  } else {
    positional.push(args[i]);
  }
}

const hostModules = positional[0] || process.env.HOST_NODE_MODULES || resolve('..', '..', 'HexoLauncher', 'node_modules');
const url = urlFlag || positional[1] || process.env.EDITOR_URL || process.env.BASE_URL || 'http://127.0.0.1:5180/';

const { chromium } = createRequire(resolve(hostModules, 'playwright/package.json'))('playwright');

const RULER_H = 24;
function timelineCoords(box) {
  const gap = 3;
  const topPad = 3;
  const bottomPad = 3;
  const avail = Math.max(36, box.height - RULER_H - topPad - bottomPad - gap * 2);
  const lane1Top = RULER_H + topPad;
  const lane1H = Math.max(12, Math.floor(avail * 0.34));
  const lane2Top = lane1Top + lane1H + gap;
  const lane2H = Math.max(12, Math.floor(avail * 0.34));
  const lane3Top = lane2Top + lane2H + gap;
  const lane3H = Math.max(12, box.height - lane3Top - bottomPad);
  return {
    rulerY: box.y + Math.min(12, RULER_H / 2),
    lane1MidY: box.y + lane1Top + lane1H * 0.5,
    lane2MidY: box.y + lane2Top + lane2H * 0.5,
    lane3MidY: box.y + lane3Top + lane3H * 0.5,
    lane3TopY: box.y + lane3Top,
    lane3H,
  };
}

function buildMockTerrainMesh() {
  // Build 4 chunks (-1..0, -1..0) with solid grass blocks at y=64 and a central stone courtyard at y=65
  const chunks = [];
  for (let cx = -1; cx <= 0; cx++) {
    for (let cz = -1; cz <= 0; cz++) {
      const quads = [];
      for (let lx = 0; lx < 16; lx++) {
        for (let lz = 0; lz < 16; lz++) {
          const wx = cx * 16 + lx;
          const wz = cz * 16 + lz;
          const plaza = (wx >= -6 && wx <= 5 && wz >= -6 && wz <= 5);
          const y = plaza ? 65 : 64;
          const shade = ((wx + wz) & 1) ? 0 : -8;
          const r = (plaza ? 130 : 94) + shade;
          const g = (plaza ? 132 : 158) + shade;
          const b = (plaza ? 138 : 72) + shade;
          quads.push([
            ((lx & 15) << 4) | (lz & 15),
            y & 0xff,
            (y >> 8) & 0xff,
            1, // FACE_UP, full block
            r, g, b, 15, // light = 15
          ]);
        }
      }
      chunks.push({ cx, cz, key: 1, quads });
    }
  }
  const totalBytes = 12 + chunks.reduce((sum, c) => sum + 16 + c.quads.length * 8, 0);
  const buf = new ArrayBuffer(totalBytes);
  const u8 = new Uint8Array(buf);
  const view = new DataView(buf);
  u8.set([77, 67, 82, 77], 0); // 'MCRM'
  view.setUint16(4, 1, true);
  view.setUint16(6, 1, true); // coloursKnown = true
  view.setUint32(8, chunks.length, true);
  let at = 12;
  for (const c of chunks) {
    view.setInt32(at, c.cx, true);
    view.setInt32(at + 4, c.cz, true);
    view.setUint32(at + 8, c.key, true);
    view.setUint32(at + 12, c.quads.length, true);
    at += 16;
    for (const q of c.quads) {
      u8.set(q, at);
      at += 8;
    }
  }
  return Buffer.from(u8);
}

function buildMockSummary() {
  const heights = new Array(32 * 32).fill(64);
  return {
    format: 'flashback',
    path: 'C:\\Replays\\mock_scene.zip',
    file_name: 'mock_scene.zip',
    is_uploaded_temp: false,
    duration_ms: 12000,
    mc_version: '26.1.2',
    protocol: 775,
    world_name: 'Overworld',
    server_name: 'Mock Scene',
    singleplayer: true,
    segments: [{ entry_name: 'c0.flashback', start_tick: 0, duration_ticks: 240, start_ms: 0, duration_ms: 12000, force_play_snapshot: true }],
    markers: [{ time_ms: 3000, name: 'Tower', position: [2, 67, -2] }],
    players: [{ uuid: '00000000-0000-0000-0000-000000000001', name: 'Steve', entity_ids: [1] }],
    dimensions: ['minecraft:overworld'],
    events: [{ time_ms: 1500, type: 'chat', sender_name: 'Steve', message: 'Ready', system: false }],
    trajectories: [{
      entity_id: 1,
      uuid: '00000000-0000-0000-0000-000000000001',
      name: 'Steve',
      is_player: true,
      type_id: 1,
      samples: [
        [0, -8, 65, 6, 0, 0],
        [6000, 0, 67, 0, 10, 0],
        [12000, 10, 65, -8, -10, 0],
      ],
    }],
    embedded_track: {
      keyframes: [
        { output_ms: 0, replay_ms: 0, pose: { position: [-14, 78, 16], rotation: [-0.21, -0.35, -0.08, 0.91], fov_deg: 65 } },
        { output_ms: 6000, replay_ms: 6000, pose: { position: [0, 80, 18], rotation: [-0.24, 0, 0, 0.97], fov_deg: 65 } },
        { output_ms: 12000, replay_ms: 12000, pose: { position: [14, 78, 14], rotation: [-0.21, 0.35, 0.08, 0.91], fov_deg: 65 } },
      ],
    },
    terrain: {
      center_chunk: [0, 0],
      radius: 2,
      min_x: -16,
      min_z: -16,
      min_y: 62,
      max_y: 68,
      width: 32,
      depth: 32,
      step: 1,
      chunk_count: 4,
      chunks: [[-1, -1], [-1, 0], [0, -1], [0, 0]],
      heights,
    },
  };
}

async function detectLiveBackend() {
  if (forceMock) return false;
  try {
    const res = await fetch('http://127.0.0.1:7878/api/status', { signal: AbortSignal.timeout(600) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.has_replay);
  } catch {
    return false;
  }
}

async function waitUntil(predicate, message, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  const msg = typeof message === 'function' ? await message() : message;
  assert.ok(await predicate(), msg);
}

async function installMockRoutes(page, origin, useMockBackend, mockState) {
  const cors = { 'Access-Control-Allow-Origin': origin };

  // Always intercept preview & write endpoints so live preview ports (7879-7881) and real recordings are NEVER touched.
  await page.route('**/api/preview/status', route => route.fulfill({
    status: 200,
    headers: cors,
    contentType: 'application/json',
    body: JSON.stringify({
      ok: true,
      online: true,
      starting: false,
      backend: 'flashback',
      minecraft: '26.1.2',
      instance: 'mock-preview',
      address: '127.0.0.1:19999',
      client: {
        minecraft: '26.1.2', backend: 'flashback', ready: true, replay_open: true, fps: 60,
        shaders: { available: true, pack_selection: true, enabled: true, in_use: true, pack: 'BSL.zip', packs: ['BSL.zip', 'Test.zip'] },
      },
    }),
  }));

  await page.route('**/api/preview/mask', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      mockState.maskPosts.push(body);
      mockState.lastMask = body;
      const hasBlocks = Boolean(body.blocks && body.blocks.mode !== 'off' && body.blocks.ids?.length > 0);
      const hidden = (body.mode === 'off' && !hasBlocks) ? 0 : Math.max(body.boxes.length, 1) * 128;
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          mode: body.mode,
          boxes: body.boxes,
          blocks: {
            mode: body.blocks?.mode ?? 'off',
            ids: body.blocks?.ids?.length ?? 0,
            unknown: [],
          },
          active: body.boxes.map((_, i) => i),
          hidden,
          available: true,
        }),
      });
    } else {
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: true,
          mode: mockState.lastMask.mode,
          boxes: mockState.lastMask.boxes,
          blocks: {
            mode: mockState.lastMask.blocks?.mode ?? 'off',
            ids: mockState.lastMask.blocks?.ids?.length ?? 0,
            unknown: [],
          },
          active: [],
          hidden: 0,
          available: true,
        }),
      });
    }
  });

  await page.route('**/api/preview/reopen', async route => {
    mockState.reopenCalls += 1;
    await route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.route('**/api/preview/export/cancel', async route => {
    mockState.cancelCalls += 1;
    mockState.exportJob = { ...mockState.exportJob, state: 'cancelled' };
    await route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, state: 'cancelled' }),
    });
  });

  await page.route('**/api/preview/export', async route => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON();
      mockState.exportStarts.push(body);
      mockState.exportJob = {
        state: 'rendering',
        frame: 48,
        frames: 120,
        output: body.output,
        error: null,
        elapsed_ms: 4200,
      };
      await route.fulfill({
        status: 202,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, state: 'preparing' }),
      });
    } else {
      mockState.exportPolls += 1;
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify(mockState.exportJob),
      });
    }
  });

  await page.route('**/api/reveal', async route => {
    const body = route.request().postDataJSON();
    mockState.revealCalls.push(body?.path ?? '');
    await route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true }),
    });
  });

  await page.route('**/api/replay/save', async route => {
    const body = route.request().postDataJSON();
    mockState.saveCalls.push(body);
    await route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        saved_path: mockState.summary.path,
        flashback_editor_state: null,
        summary: { ...mockState.summary, mask: body?.edits?.mask ?? undefined },
      }),
    });
  });

  await page.route('**/api/replay/frame', async route => {
    const body = route.request().postDataJSON();
    mockState.frameRequests.push({
      replay_ms: body.replay_ms,
      width: body.width,
      height: body.height,
      interactive: Boolean(body.interactive),
      depth: Boolean(body.depth),
      shader_pack: body.shader_pack,
    });
    if (mockState.framePng) {
      await route.fulfill({ status: 200, headers: cors, contentType: 'image/png', body: Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64') });
      return;
    }
    await route.fulfill({
      status: 400,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'Preview client offline in E2E' }),
    });
  });

  if (useMockBackend) {
    const terrainBuf = buildMockTerrainMesh();
    await page.route('**/api/status', route => route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, has_replay: true, summary: mockState.summary }),
    }));
    await page.route('**/api/replay/open', async route => {
      const body = route.request().postDataJSON();
      const durationMs = String(body?.path ?? '').includes('88768') ? 88768 : mockState.summary.duration_ms;
      mockState.summary = { ...mockState.summary, path: body?.path ?? mockState.summary.path, duration_ms: durationMs };
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, summary: mockState.summary }),
      });
    });
    await page.route('**/api/replay/terrain.mesh', route => route.fulfill({
      status: 200,
      headers: {
        ...cors,
        'X-Terrain-Chunks': '4',
        'X-Terrain-Sent-Chunks': '4',
        'X-Terrain-Quads': '256',
        'X-Terrain-Loaded-Chunks': '4',
        'X-Terrain-Colours': 'true',
        'X-Terrain-Elapsed-Ms': '1.2',
      },
      contentType: 'application/octet-stream',
      body: terrainBuf,
    }));
    await page.route('**/api/replay/entities*', route => route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        time_ms: 0,
        entities: [{
          id: 1,
          uuid: '00000000-0000-0000-0000-000000000001',
          name: 'Steve',
          is_player: true,
          type_id: 1,
          position: [0, 67, 0],
          yaw: 0,
          pitch: 0,
          head_yaw: 0,
        }],
      }),
    }));
    await page.route('**/api/blocks/icon*', route => {
      const reqUrl = new URL(route.request().url());
      const id = reqUrl.searchParams.get('id') ?? '';
      if (!id.startsWith('minecraft:')) {
        return route.fulfill({
          status: 404,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({ ok: false, error: 'block icon unavailable' }),
        });
      }
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'Cache-Control': 'max-age=86400' },
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16"><rect width="16" height="16" fill="#888"/></svg>',
      });
    });
    await page.route('**/api/blocks', route => {
      const blocks = [
        'minecraft:acacia_planks',
        'minecraft:cobblestone',
        'minecraft:cobblestone_slab',
        'minecraft:deepslate',
        'minecraft:dirt',
        'minecraft:end_stone',
        'minecraft:glass',
        'minecraft:grass_block',
        'minecraft:oak_log',
        'minecraft:oak_planks',
        'minecraft:redstone_block',
        'minecraft:smooth_stone',
        'minecraft:stone',
        'minecraft:stone_bricks',
        'minecraft:stone_slab',
        ...Array.from({ length: 105 }, (_, i) => `minecraft:copper_block_${String(i).padStart(3, '0')}`),
      ].sort();
      return route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({ protocol: 775, blocks }),
      });
    });
    await page.route('**/demo/camera_free_12s.json', route => route.fulfill({ status: 404, headers: cors, body: 'Not Found' }));
  }
}

async function warmupUrl(browser, targetUrl, origin, useMockBackend) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  try {
    const dummyState = {
      summary: buildMockSummary(),
      frameRequests: [],
      maskPosts: [],
      lastMask: { mode: 'off', boxes: [] },
      reopenCalls: 0,
      saveCalls: [],
      exportStarts: [],
      exportPolls: 0,
      cancelCalls: 0,
      exportJob: { state: 'idle', frame: 0, frames: 0, output: null, error: null, elapsed_ms: 0 },
    };
    await installMockRoutes(page, origin, useMockBackend, dummyState);
    let navCount = 0;
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) navCount += 1;
    });
    await page.goto(targetUrl, { waitUntil: 'load' }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    if (navCount > 1) {
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    }
  } finally {
    await page.close();
  }
}

async function gotoAndWaitReady(page, targetUrl, waitReady, resetState) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let navCount = 0;
    let viteReloaded = false;
    const onNav = frame => {
      if (frame === page.mainFrame()) navCount += 1;
    };
    const onConsole = msg => {
      if (/\[vite\].*(page reload|reloading|full-reload|outdated)/i.test(msg.text())) {
        viteReloaded = true;
      }
    };
    page.on('framenavigated', onNav);
    page.on('console', onConsole);
    try {
      resetState();
      await page.goto(targetUrl, { waitUntil: 'load' });
      await waitReady();
      if ((navCount > 1 || viteReloaded) && attempt === 0) {
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        continue;
      }
      return;
    } catch (err) {
      const msg = String(err?.message ?? err);
      const reloadInterrupted =
        navCount > 1 ||
        viteReloaded ||
        /Execution context was destroyed|frame was detached|Navigation/i.test(msg);
      if (attempt === 0 && reloadInterrupted) {
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        continue;
      }
      throw err;
    } finally {
      page.off('framenavigated', onNav);
      page.off('console', onConsole);
    }
  }
}

const useMockBackend = !(await detectLiveBackend());
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

try {
  const origin = new URL(url).origin;
  const hostUrl = new URL('/examples/host/', url).href;

  await warmupUrl(browser, url, origin, useMockBackend);
  await warmupUrl(browser, hostUrl, origin, useMockBackend);

  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  const derivedInertWarnings = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', msg => {
    if (msg.type() === 'warning' && /derived_inert/i.test(msg.text())) {
      derivedInertWarnings.push(msg.text());
    }
  });

  const mockState = {
    summary: buildMockSummary(),
    frameRequests: [],
    maskPosts: [],
    lastMask: { mode: 'off', boxes: [] },
    reopenCalls: 0,
    saveCalls: [],
    exportStarts: [],
    exportPolls: 0,
    cancelCalls: 0,
    revealCalls: [],
    exportJob: { state: 'idle', frame: 0, frames: 0, output: null, error: null, elapsed_ms: 0 },
  };
  await installMockRoutes(page, origin, useMockBackend, mockState);

  const control = id => page.locator(`[data-control="${id}"]`);
  const menuTrigger = name => page.locator('.menubar summary, [role="menubar"] [role="menuitem"]').filter({ hasText: name }).first();
  const nextFrames = (targetPage = page) =>
    targetPage.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const parseKeyTotal = async () => {
    const text = (await control('keyCount').textContent()) ?? '';
    const match = text.match(/\/\s*(\d+)/);
    assert.ok(match, `Expected keyCount to contain "/ <total>", got "${text}"`);
    return Number(match[1]);
  };
  const captureShot = async name => {
    if (!shotsDir) return;
    await mkdir(shotsDir, { recursive: true });
    await nextFrames();
    await page.screenshot({ path: resolve(shotsDir, `${name}.png`), animations: 'disabled' });
  };

  await gotoAndWaitReady(
    page,
    url,
    async () => {
      await page.waitForFunction(() => document.querySelector('.statusbar')?.dataset.backend === 'online' && document.querySelector('[data-control="replayMetaBar"]')?.hidden === false);
      await page.waitForFunction(() => document.querySelector('[data-control="viewport3d"]')?.dataset.terrainInfo?.includes('個區塊'));
      await page.waitForFunction(() => {
        const tl = document.querySelector('[data-control="timelineCanvas"]');
        const kc = document.querySelector('[data-control="keyCount"]')?.textContent ?? '';
        return Boolean(tl && tl.width > 100 && tl.height > 40 && /\/\s*\d+/.test(kc));
      });
      await page.evaluate(() => document.fonts.ready);
      await nextFrames();
    },
    () => {
      pageErrors.length = 0;
      mockState.frameRequests.length = 0;
      mockState.maskPosts.length = 0;
    },
  );

  // 1. Initial keyframe count, clock, and autofocus
  await captureShot('ui-keyframes');
  const activeInsideEditor = await page.evaluate(() => Boolean(document.activeElement?.closest('.mcr-editor')));
  assert.equal(activeInsideEditor, true, 'Editor root should receive autofocus on mount');
  const initialCount = await parseKeyTotal();
  assert.ok(initialCount >= 2, `Expected at least 2 initial keyframes, got ${initialCount}`);
  assert.equal((await control('outputClock').textContent())?.trim(), '00:00.000');
  assert.match((await control('tlKeySummary').textContent()) ?? '', new RegExp(`${initialCount} 個關鍵影格`));

  const shadingOptions = page.getByRole('button', { name: '視埠著色選項' });
  await shadingOptions.click();
  const shaderPack = control('shaderPackList');
  await shaderPack.waitFor({ state: 'visible' });
  assert.equal((await shaderPack.textContent()).trim(), 'BSL');
  await shaderPack.click();
  await page.getByRole('option', { name: 'Test', exact: true }).click();
  await waitUntil(() => mockState.frameRequests.some(r => r.shader_pack === 'Test.zip'), 'Selecting a shader pack must request a frame using that pack');
  await page.keyboard.press('Escape');
  await shaderPack.waitFor({ state: 'hidden' });

  // 2. Scrub timeline ruler -> output clock changes
  const tlBox = await control('timelineCanvas').boundingBox();
  assert.ok(tlBox && tlBox.width > 100 && tlBox.height > 40, 'Timeline canvas must have a valid bounding box');
  const { rulerY, lane1MidY, lane3MidY } = timelineCoords(tlBox);
  await page.mouse.move(tlBox.x + tlBox.width * 0.3, rulerY);
  await page.mouse.down();
  await page.mouse.move(tlBox.x + tlBox.width * 0.52, rulerY, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('[data-control="outputClock"]')?.textContent?.trim() !== '00:00.000');
  const scrubbedClock = (await control('outputClock').textContent())?.trim();
  assert.notEqual(scrubbedClock, '00:00.000', 'Dragging timeline ruler must advance outputClock');

  // 3. Insert keyframe (+1) and Undo restores count
  if (scrubbedClock?.endsWith('00')) {
    await page.locator('.mcr-editor').focus();
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(prev => document.querySelector('[data-control="outputClock"]')?.textContent?.trim() !== prev, scrubbedClock);
  }
  await control('addKey').click();
  await page.waitForFunction(expected => {
    const m = (document.querySelector('[data-control="keyCount"]')?.textContent ?? '').match(/\/\s*(\d+)/);
    return m && Number(m[1]) === expected;
  }, initialCount + 1);
  assert.equal(await parseKeyTotal(), initialCount + 1, 'Inserting keyframe must increment count by 1');
  await page.locator('.mcr-editor').focus();
  await page.keyboard.press('Control+z');
  await page.waitForFunction(expected => {
    const m = (document.querySelector('[data-control="keyCount"]')?.textContent ?? '').match(/\/\s*(\d+)/);
    return m && Number(m[1]) === expected;
  }, initialCount);
  assert.equal(await parseKeyTotal(), initialCount, 'Undo must restore initial keyframe count');

  // 4. Inspector numeric field input -> Undo restores exact value
  const xInput = page.locator('[data-field="x"]');
  const initialX = Number(await xInput.inputValue());
  const editedX = Number((initialX + 12.5).toFixed(4));
  await xInput.fill(String(editedX));
  await xInput.dispatchEvent('change');
  await page.waitForFunction(expected => Number(document.querySelector('[data-field="x"]')?.value) === expected, editedX);
  assert.equal(Number(await xInput.inputValue()), editedX, 'Inspector X input must commit new value');
  await menuTrigger('編輯').click();
  await control('undo').waitFor({ state: 'visible', timeout: 2000 });
  await control('undo').click();
  await page.waitForFunction(expected => Number(document.querySelector('[data-field="x"]')?.value) === expected, initialX);
  assert.equal(Number(await xInput.inputValue()), initialX, 'Undo must restore original X value');

  // 5. Drag a keyframe across multiple pointermove steps -> produces exactly 1 undo
  const keyX = tlBox.x + tlBox.width * 0.5;
  await page.mouse.click(keyX, lane1MidY);
  await nextFrames();
  const outputField = page.locator('[data-field="output"]');
  const outputBeforeDrag = Number(await outputField.inputValue());
  await page.mouse.move(keyX, lane1MidY);
  await page.mouse.down();
  for (let step = 1; step <= 8; step++) {
    await page.mouse.move(keyX + step * 10, lane1MidY);
    await nextFrames();
  }
  await page.mouse.up();
  await page.waitForFunction(prev => Number(document.querySelector('[data-field="output"]')?.value) !== prev, outputBeforeDrag);
  const outputAfterDrag = Number(await outputField.inputValue());
  assert.notEqual(outputAfterDrag, outputBeforeDrag, 'Dragging timeline keyframe must change output time');
  await page.locator('.mcr-editor').focus();
  await page.keyboard.press('Control+z');
  await page.waitForFunction(prev => Number(document.querySelector('[data-field="output"]')?.value) === prev, outputBeforeDrag);
  assert.equal(Number(await outputField.inputValue()), outputBeforeDrag, 'Single Ctrl+Z must restore pre-drag output time');
  await menuTrigger('編輯').click();
  await control('undo').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('undo').isDisabled(), true, 'Undo must be disabled after undoing the single drag gesture');
  // The hovered disabled item shows a "why" tooltip; Escape dismisses the tooltip first, then the menu.
  await control('undo').locator('..').hover();
  await page.getByText('目前沒有可復原的動作').first().waitFor({ state: 'visible', timeout: 2000 });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await control('undo').waitFor({ state: 'hidden', timeout: 2000 });

  // 6. Space playback advances clock; stopping sends exactly 1 hi-res preview request
  await control('tlStart').click();
  await page.waitForFunction(() => document.querySelector('[data-control="outputClock"]')?.textContent?.trim() === '00:00.000');
  await nextFrames();
  await page.locator('.mcr-editor').focus();
  const playStartIdx = mockState.frameRequests.length;
  await page.keyboard.press('Space');
  await page.waitForFunction(() =>
    document.querySelector('[data-control="play"]')?.textContent?.trim() === 'Ⅱ' &&
    document.querySelector('[data-control="outputClock"]')?.textContent?.trim() !== '00:00.000'
  );
  await waitUntil(
    () => mockState.frameRequests.slice(playStartIdx).some(r => r.interactive && r.height === 225),
    'Playback should send interactive low-res frames',
  );
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('[data-control="play"]')?.textContent?.trim() === '▶');
  const clockStopped = (await control('outputClock').textContent())?.trim();
  await waitUntil(
    () => {
      const last = mockState.frameRequests.slice(playStartIdx).at(-1);
      return Boolean(last && !last.interactive && last.height === 450);
    },
    'Last frame after stop must be hi-res',
  );
  await page.waitForTimeout(200);
  assert.equal((await control('outputClock').textContent())?.trim(), clockStopped, 'Clock must stay stopped');
  const playSessionFrames = mockState.frameRequests.slice(playStartIdx);
  const lastFrame = playSessionFrames.at(-1);
  const hiResAtStop = playSessionFrames.filter(r => !r.interactive && r.height === 450 && r.replay_ms === lastFrame.replay_ms);
  assert.equal(hiResAtStop.length, 1, `Expected 1 hi-res frame at stop, got ${hiResAtStop.length}`);

  // 7. Switch property tabs (including Mask tab; reference video tab removed)
  assert.equal(await control('tabVideo').count(), 0, 'Reference video tab must be removed');
  await control('tabContext').click();
  await control('viewContextPane').waitFor({ state: 'visible', timeout: 2000 });
  await captureShot('ui-context');
  await control('tabMask').click();
  await control('viewMaskPane').waitFor({ state: 'visible', timeout: 2000 });

  // 7b. Block-type list: search, multi-select (stays open), shortcuts suppressed, POST /mask, remove, save, undo
  {
    const searchInput = control('maskBlockSearch');
    await searchInput.click();
    // Typing shortcut keys (g, r, i, Space) must not trigger playback or viewport modal
    await searchInput.pressSequentially('g r i');
    assert.equal((await control('play').textContent())?.trim(), '▶', 'Typing space in block search must not start playback');
    // Unknown-namespace custom id keeps the icon slot aligned but drops the broken <img> on 404
    await searchInput.fill('mymod:custom_block');
    const customOpt = control('maskBlockCustomAdd');
    await customOpt.waitFor({ state: 'visible', timeout: 2000 });
    const customIconSlot = customOpt.locator('[data-control="maskBlockIcon"]');
    await customIconSlot.waitFor({ state: 'visible', timeout: 2000 });
    await waitUntil(
      async () => (await customIconSlot.locator('img').count()) === 0,
      'Unknown-namespace custom block icon must drop <img> after 404 while keeping its slot',
    );
    assert.equal(await customIconSlot.isVisible(), true, 'Custom block icon slot must remain visible after error');

    await searchInput.fill('stone');
    const stoneOpt = page.locator('[data-combobox-item][data-value="minecraft:stone"]');
    const bricksOpt = page.locator('[data-combobox-item][data-value="minecraft:stone_bricks"]');
    await stoneOpt.waitFor({ state: 'visible', timeout: 2000 });
    const stoneIconSlot = stoneOpt.locator('[data-control="maskBlockIcon"]');
    await stoneIconSlot.waitFor({ state: 'visible', timeout: 2000 });
    const stoneIconImg = stoneIconSlot.locator('img');
    if (useMockBackend) {
      await stoneIconImg.waitFor({ state: 'visible', timeout: 2000 });
      assert.equal(await stoneIconImg.count(), 1, 'Dropdown block icon <img> must exist in mock mode');
      const iconSrc = await stoneIconImg.getAttribute('src');
      assert.ok(
        iconSrc && iconSrc.includes('/api/blocks/icon?id=minecraft%3Astone'),
        `Expected block icon src to point to /api/blocks/icon for minecraft:stone, got ${iconSrc}`,
      );
      await waitUntil(
        () => stoneIconImg.evaluate(el => el.complete && el.naturalWidth > 0),
        'Dropdown block icon image must load in mock mode',
      );
    } else if (await stoneIconImg.count() > 0) {
      const iconSrc = await stoneIconImg.getAttribute('src');
      assert.ok(
        iconSrc && iconSrc.includes('/api/blocks/icon?id=minecraft%3Astone'),
        `Expected block icon src to point to /api/blocks/icon for minecraft:stone, got ${iconSrc}`,
      );
    }
    await stoneOpt.click();
    await bricksOpt.waitFor({ state: 'visible', timeout: 2000 });
    await bricksOpt.click();
    // Dropdown stays open on multi-select and first pick auto-switches block_mode to blacklist
    await waitUntil(
      async () => (await page.locator('[data-mask-block-mode="blacklist"]').getAttribute('data-state')) === 'on',
      'Picking first block while off must auto-switch block_mode to blacklist',
    );
    await captureShot('ui-mask-blocks');
    await page.keyboard.press('Escape');
    await stoneOpt.waitFor({ state: 'hidden', timeout: 2000 });

    await waitUntil(async () => (await control('maskBlockRow').count()) === 2, 'Two block rows must be listed');
    const rowIconSlot = control('maskBlockRow').nth(0).locator('[data-control="maskBlockIcon"]');
    assert.equal(await rowIconSlot.count(), 1, 'Chosen block row must include a maskBlockIcon slot');
    if (useMockBackend) {
      const rowIconImg = rowIconSlot.locator('img');
      await rowIconImg.waitFor({ state: 'visible', timeout: 2000 });
      await waitUntil(
        () => rowIconImg.evaluate(el => el.complete && el.naturalWidth > 0),
        'Chosen block row icon image must load in mock mode',
      );
    }
    await waitUntil(
      () =>
        mockState.lastMask.mode === 'off'
        && mockState.lastMask.blocks?.mode === 'blacklist'
        && mockState.lastMask.blocks?.ids?.length === 2
        && mockState.lastMask.blocks.ids[0] === 'minecraft:stone'
        && mockState.lastMask.blocks.ids[1] === 'minecraft:stone_bricks',
      'POST /api/preview/mask must include blocks filter with both selected ids',
    );

    // Remove first block -> 1 row left and POST /api/preview/mask updates
    await control('maskBlockRow').nth(0).locator('[data-control="maskBlockRemove"]').click();
    await waitUntil(async () => (await control('maskBlockRow').count()) === 1, 'Removing one block must leave 1 row');
    await waitUntil(
      () =>
        mockState.lastMask.blocks?.mode === 'blacklist'
        && mockState.lastMask.blocks?.ids?.length === 1
        && mockState.lastMask.blocks.ids[0] === 'minecraft:stone_bricks',
      'POST /api/preview/mask must reflect block removal',
    );

    // Save archive -> verify save body carries block_mode & blocks
    await menuTrigger('檔案').click();
    await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
    await control('writeArchiveBtn').click();
    await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
    const blockSavesBefore = mockState.saveCalls.length;
    await control('saveArchiveDiskBtn').click();
    await waitUntil(() => mockState.saveCalls.length === blockSavesBefore + 1, 'Archive save must submit with block list');
    assert.equal(mockState.saveCalls.at(-1)?.edits?.mask?.block_mode, 'blacklist');
    assert.deepEqual(mockState.saveCalls.at(-1)?.edits?.mask?.blocks, ['minecraft:stone_bricks']);
    await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });

    // Undo restores the removed block
    await page.locator('.mcr-editor').focus();
    await page.keyboard.press('Control+z');
    await waitUntil(async () => (await control('maskBlockRow').count()) === 2, 'Ctrl+Z must restore removed block');

    // Clean up block list before subsequent box-only assertions
    await control('maskBlockClear').click();
    await waitUntil(async () => (await control('maskBlockRow').count()) === 0, 'Clearing block list must remove rows');
    await page.locator('[data-mask-block-mode="off"]').click();
    await waitUntil(() => mockState.lastMask.blocks === undefined, 'Disabling block_mode must omit blocks field from POST /mask');
    assert.equal(await control('maskTabDot').count(), 0, 'Mask tab dot must not show when block list is off and no boxes are active');
  }

  await control('tabKey').click();
  await control('viewKeyPane').waitFor({ state: 'visible', timeout: 2000 });

  // 8. Follow panel: switch to manual planning and add/remove a shot
  await page.locator('[data-plan="manual"]').click();
  await control('followManual').waitFor({ state: 'visible', timeout: 2000 });
  const shotRows = control('followShots').locator('.follow-shot');
  assert.equal(await shotRows.count(), 1);
  await control('followAddShot').click();
  await waitUntil(async () => (await shotRows.count()) === 2, 'Adding manual shot must append a second row');
  await shotRows.nth(1).locator('[data-remove]').click();
  await waitUntil(async () => (await shotRows.count()) === 1, 'Removing manual shot must leave 1 row');
  await page.locator('[data-plan="auto"]').click();
  await control('followAutoOptions').waitFor({ state: 'visible', timeout: 2000 });

  // 9. Menu open/close via outside click and Escape
  await menuTrigger('檔案').click();
  await control('openReplay').waitFor({ state: 'visible', timeout: 2000 });
  await control('status').click();
  await control('openReplay').waitFor({ state: 'hidden', timeout: 2000 });
  await menuTrigger('編輯').click();
  await control('undo').waitFor({ state: 'visible', timeout: 2000 });
  // A hovered disabled item's "why" tooltip takes the first Escape; the menu closes on the next one.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await control('undo').waitFor({ state: 'hidden', timeout: 2000 });

  // 10. Archive dialog: verify non-step-multiple duration (88768 ms -> 88.768 s / 88.77 s) never blocks submit
  await menuTrigger('檔案').click();
  await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
  await control('writeArchiveBtn').click();
  await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('writeMaskCheck').isVisible(), true, 'Archive dialog must show block mask checkbox');
  // Hidden trim inputs must be disabled so HTML5 constraint validation cannot block plain save
  assert.equal(await control('trimEndSec').isDisabled(), true, 'Hidden trimEndSec input must be disabled when trim is unchecked');
  // Toggle trim on, enter a non-0.05-multiple value (88.77), then toggle trim off and submit plain save
  await control('trimEnableCheck').click();
  await control('trimFields').waitFor({ state: 'visible', timeout: 2000 });
  await control('trimEndSec').fill('88.77');
  await control('trimEnableCheck').click();
  const plainSavesBefore = mockState.saveCalls.length;
  await control('saveArchiveDiskBtn').click();
  await waitUntil(
    () => mockState.saveCalls.length === plainSavesBefore + 1,
    'Plain save with hidden 88.77 trimEnd must submit /api/replay/save without HTML5 validation failure',
  );
  await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });
  // Also verify submitting with trim enabled and a non-0.05-multiple end (11.768 s within 12000 ms duration)
  await menuTrigger('檔案').click();
  await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
  await control('writeArchiveBtn').click();
  await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
  await control('trimEnableCheck').click();
  await control('trimFields').waitFor({ state: 'visible', timeout: 2000 });
  await control('trimEndSec').fill('11.768');
  const trimSavesBefore = mockState.saveCalls.length;
  await control('saveArchiveDiskBtn').click();
  await waitUntil(
    () => mockState.saveCalls.length === trimSavesBefore + 1,
    'Trimmed save with non-0.05-multiple 11.768 s must submit /api/replay/save',
  );
  assert.deepEqual(mockState.saveCalls.at(-1)?.edits?.trim_range_ms, [0, 11768]);
  await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });
  // Reset trim checkbox back off so later steps start cleanly
  await menuTrigger('檔案').click();
  await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
  await control('writeArchiveBtn').click();
  await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
  await control('trimEnableCheck').click();
  await page.keyboard.press('Escape');
  await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });

  // 12. Mask drawing in 3D viewport -> creates box, opens Mask tab, pushes debounced POST /api/preview/mask
  const vpBox = await control('viewport3d').boundingBox();
  assert.ok(vpBox && vpBox.width > 200 && vpBox.height > 200, 'Viewport canvas must have valid bounds');
  const maskPostsBefore = mockState.maskPosts.length;
  await control('vpMaskBoxTool').click();
  await page.mouse.move(vpBox.x + vpBox.width * 0.42, vpBox.y + vpBox.height * 0.56);
  await page.mouse.down();
  await page.mouse.move(vpBox.x + vpBox.width * 0.58, vpBox.y + vpBox.height * 0.48, { steps: 6 });
  await page.mouse.up();
  await control('viewMaskPane').waitFor({ state: 'visible', timeout: 2000 });
  await waitUntil(async () => (await page.locator('[data-mask-box-row]').count()) === 1, 'Drawing mask box must add 1 row');
  await waitUntil(
    () => mockState.maskPosts.length > maskPostsBefore,
    async () => {
      const badge = await control('previewBadge').textContent();
      const errEl = await control('maskBridgeError').textContent().catch(() => null);
      const statusTxt = await control('status').textContent();
      return `Debounced POST /api/preview/mask must fire (posts=${mockState.maskPosts.length}, badge=${JSON.stringify(badge)}, err=${JSON.stringify(errEl)}, status=${JSON.stringify(statusTxt)}, pageErrors=${JSON.stringify(pageErrors)})`;
    },
  );
  assert.equal(mockState.lastMask.mode, 'blacklist');
  assert.equal(mockState.lastMask.boxes.length, 1);

  // Add a second box so screenshots show both selected (#ffaa40) and unselected (grey) boxes
  await control('maskAddBox').click();
  await waitUntil(async () => (await page.locator('[data-mask-box-row]').count()) === 2, 'Add mask box button must add 2nd row');
  // Position the two boxes clearly in view for screenshot
  await control('maskMinX').fill('-6');
  await control('maskMinX').dispatchEvent('change');
  await control('maskMinY').fill('64');
  await control('maskMinY').dispatchEvent('change');
  await control('maskMinZ').fill('-5');
  await control('maskMinZ').dispatchEvent('change');
  await control('maskMaxX').fill('3');
  await control('maskMaxX').dispatchEvent('change');
  await control('maskMaxY').fill('72');
  await control('maskMaxY').dispatchEvent('change');
  await control('maskMaxZ').fill('4');
  await control('maskMaxZ').dispatchEvent('change');
  await nextFrames();
  await captureShot('viewport-mask-boxes');

  // 13. Properties Mask section edits (mode, inline rename, from/to time range + set to playhead + clear)
  const secondNameInput = page.locator('[data-mask-box-row]').nth(1).locator('[data-control="maskBoxInlineName"]');
  await secondNameInput.fill('建築遮蔽');
  await secondNameInput.dispatchEvent('change');
  await waitUntil(async () => (await secondNameInput.inputValue()) === '建築遮蔽', 'Inline rename must commit');

  await page.locator('[data-mask-mode="whitelist"]').click();
  await waitUntil(() => mockState.lastMask.mode === 'whitelist', 'Mode switch must push whitelist to bridge');
  await page.locator('[data-mask-mode="blacklist"]').click();
  await waitUntil(() => mockState.lastMask.mode === 'blacklist', 'Mode switch back to blacklist must push');

  // Set From = 1.00s, To = 6.00s
  await control('maskFromSec').fill('1.00');
  await control('maskFromSec').dispatchEvent('change');
  await control('maskToSec').fill('6.00');
  await control('maskToSec').dispatchEvent('change');
  await waitUntil(
    () => mockState.lastMask.boxes.some(b => b.from_ms === 1000 && b.to_ms === 6000),
    'Mask time range edits must push from_ms=1000, to_ms=6000',
  );
  await captureShot('properties-mask-section');

  // Test "set to playhead" and clear button
  await control('maskFromNow').click();
  await control('maskToClear').click();
  await waitUntil(async () => (await control('maskToSec').inputValue()) === '', 'Clear To must reset to open end');
  // Restore finite range for timeline drag test
  await control('maskFromSec').fill('1.00');
  await control('maskFromSec').dispatchEvent('change');
  await control('maskToSec').fill('5.00');
  await control('maskToSec').dispatchEvent('change');
  await waitUntil(async () => (await control('maskToSec').inputValue()) === '5.00', 'Restored finite range');
  await nextFrames();
  await captureShot('timeline-mask-row');

  // 14. Timeline mask row range bar drag -> shifts from_ms & to_ms, single Ctrl+Z restores
  const fromBeforeTlDrag = Number(await control('maskFromSec').inputValue());
  const toBeforeTlDrag = Number(await control('maskToSec').inputValue());
  // Locate the 2nd (selected) box's bar in Lane 3 (2nd sub-row, 1s..5s within ~0..12s => ~28% across plot)
  const { lane3TopY, lane3H } = timelineCoords(tlBox);
  const barX = tlBox.x + 14 + (tlBox.width - 28) * 0.28;
  const barY = lane3TopY + lane3H * 0.75;
  await page.mouse.move(barX, barY);
  await page.mouse.down();
  await page.mouse.move(barX + 120, barY, { steps: 6 });
  await page.mouse.up();
  await waitUntil(
    async () => Number(await control('maskFromSec').inputValue()) !== fromBeforeTlDrag,
    'Dragging mask range bar in timeline Lane 3 must shift from_ms',
  );
  const fromAfterTlDrag = Number(await control('maskFromSec').inputValue());
  const toAfterTlDrag = Number(await control('maskToSec').inputValue());
  assert.ok(fromAfterTlDrag > fromBeforeTlDrag, `Expected from_ms to shift right: ${fromBeforeTlDrag} -> ${fromAfterTlDrag}`);
  assert.ok(toAfterTlDrag > toBeforeTlDrag, `Expected to_ms to shift right: ${toBeforeTlDrag} -> ${toAfterTlDrag}`);

  // 15. Undo/redo restores mask range in one step, and Delete removes selected mask box (undoable)
  await page.locator('.mcr-editor').focus();
  await page.keyboard.press('Control+z');
  await waitUntil(
    async () => Number(await control('maskFromSec').inputValue()) === fromBeforeTlDrag,
    'Single Ctrl+Z must restore pre-drag mask range',
  );
  await page.keyboard.press('Control+y');
  await waitUntil(
    async () => Number(await control('maskFromSec').inputValue()) === fromAfterTlDrag,
    'Ctrl+Y must redo mask range drag',
  );
  await page.keyboard.press('Delete');
  await waitUntil(async () => (await page.locator('[data-mask-box-row]').count()) === 1, 'Delete must remove selected mask box');
  await page.keyboard.press('Control+z');
  await waitUntil(async () => (await page.locator('[data-mask-box-row]').count()) === 2, 'Ctrl+Z must restore deleted mask box');

  // 16. Export ("Render Animation…") dialog flow with active masks:
  // folder + filename + dual mask output (both -> 1/2 _mask.mp4 -> 2/2 _full.mp4) + restore mask + reveal buttons
  await menuTrigger('算繪').click();
  await control('renderAnimation').waitFor({ state: 'visible', timeout: 2000 });
  await control('renderAnimation').click();
  await control('renderDialog').waitFor({ state: 'visible', timeout: 2000 });
  assert.match(await control('exportOutputName').inputValue(), /\.mp4$/i, 'Default output filename must end with .mp4');
  assert.ok((await control('exportOutputDir').inputValue()).length > 0, 'Default output directory must be populated');
  assert.equal(await control('exportMaskMode').isVisible(), true, 'Mask output mode selector must be visible when boxes exist');
  assert.match((await control('exportResolvedOutputs').textContent()) ?? '', /_mask\.mp4[\s\S]*_full\.mp4/, 'Default both mode must preview _mask.mp4 and _full.mp4');
  assert.match((await control('exportResolvedRange').textContent()) ?? '', /錄影\s+0\.00s\s*–\s*12\.00s/, 'Track range must display replay time span');
  await captureShot('export-dialog-idle');

  const savesBefore = mockState.saveCalls.length;
  const reopensBefore = mockState.reopenCalls;
  await control('exportStartBtn').click();
  await control('exportProgressView').waitFor({ state: 'visible', timeout: 3000 });
  await waitUntil(() => mockState.exportPolls >= 1, 'Export must poll GET /api/preview/export');
  assert.equal(mockState.saveCalls.length, savesBefore + 1, 'Export must save recording before starting');
  assert.equal(mockState.reopenCalls, reopensBefore + 1, 'Export must reopen recording on preview client');
  assert.equal(mockState.exportStarts.length, 1, 'Pass 1 must POST /api/preview/export once');
  assert.equal(mockState.exportStarts[0].shader_pack, 'Test.zip', 'Export must apply the selected shader pack');
  assert.equal(mockState.exportStarts[0].shaders, true, 'Export must preserve the viewport shader toggle');
  assert.match(mockState.exportStarts[0].output, /_mask\.mp4$/i, 'Pass 1 output must end with _mask.mp4');
  assert.equal((await control('exportStepBadge').textContent())?.trim(), '1/2', 'Pass 1 must show 1/2 badge');
  assert.equal(await control('previewExportOverlay').isVisible(), true, 'Preview area must show exporting overlay');
  assert.match((await control('exportFrameCount').textContent()) ?? '', /48\s*\/\s*120/);
  await captureShot('export-dialog-progress');

  // Close dialog while running -> status bar badge appears with 1/2 and reopens dialog
  await control('exportBackgroundBtn').click();
  await control('renderDialog').waitFor({ state: 'hidden', timeout: 2000 });
  await control('exportStatusBadge').waitFor({ state: 'visible', timeout: 2000 });
  assert.match((await control('exportStatusBadge').textContent()) ?? '', /1\/2\s+48\/120/);
  await control('exportStatusBadge').click();
  await control('renderDialog').waitFor({ state: 'visible', timeout: 2000 });

  // Advance Pass 1 to done -> Pass 2 starts automatically with mask cleared and _full.mp4
  mockState.exportJob = {
    state: 'done',
    frame: 120,
    frames: 120,
    output: mockState.exportStarts[0].output,
    error: null,
    elapsed_ms: 9800,
  };
  await waitUntil(
    () => mockState.exportStarts.length === 2,
    'Pass 2 must start automatically after Pass 1 finishes',
  );
  assert.match(mockState.exportStarts[1].output, /_full\.mp4$/i, 'Pass 2 output must end with _full.mp4');
  assert.equal(mockState.lastMask.mode, 'off', 'Mask must be cleared during Pass 2');
  assert.equal((await control('exportStepBadge').textContent())?.trim(), '2/2', 'Pass 2 must show 2/2 badge');

  // Advance Pass 2 to done -> original mask restored and both outputs listed with reveal buttons
  mockState.exportJob = {
    state: 'done',
    frame: 120,
    frames: 120,
    output: mockState.exportStarts[1].output,
    error: null,
    elapsed_ms: 9500,
  };
  await waitUntil(
    async () => ((await control('exportStateBadge').textContent()) ?? '').trim() === '完成',
    'Export dialog must transition to the 完成 state after Pass 2',
  );
  assert.equal(mockState.lastMask.mode, 'blacklist', 'Original mask must be restored after dual export');
  assert.equal(await control('exportResultPath').count(), 2, 'Done view must list both outputs');
  assert.equal((await control('exportResultPath').nth(0).textContent())?.trim(), mockState.exportStarts[0].output);
  assert.equal((await control('exportResultPath').nth(1).textContent())?.trim(), mockState.exportStarts[1].output);
  assert.equal(await control('exportRevealBtn').count(), 2, 'Each output must have an 開啟資料夾 button');
  await control('exportRevealBtn').nth(1).click();
  await waitUntil(() => mockState.revealCalls.length === 1, 'Clicking reveal in dialog must POST /api/reveal');
  assert.equal(mockState.revealCalls[0], mockState.exportStarts[1].output);
  await captureShot('export-dialog-done');
  await control('exportCloseBtn').click();
  await control('renderDialog').waitFor({ state: 'hidden', timeout: 2000 });
  await control('exportStatusRevealBtn').waitFor({ state: 'visible', timeout: 2000 });
  await control('exportStatusRevealBtn').click();
  await waitUntil(() => mockState.revealCalls.length === 2, 'Clicking reveal on status bar must POST /api/reveal');
  assert.equal(mockState.revealCalls[1], mockState.exportStarts[0].output);

  // Exercise shading options dropdown (Slider mount/unmount) and ensure zero Svelte derived_inert warnings
  await page.getByRole('button', { name: '視埠著色選項' }).click();
  await control('viewDistance').waitFor({ state: 'visible', timeout: 2000 });
  await page.keyboard.press('Escape');
  await control('viewDistance').waitFor({ state: 'hidden', timeout: 2000 });

  // 16b. Rendered shading: viewport backdrop and camera panel share the one preview client
  {
    mockState.framePng = true;
    const liveSrc = () => page.evaluate(() => document.querySelector('[data-control="livePreview"]')?.getAttribute('src') ?? '');
    const sinceDepth = (from, depth) => mockState.frameRequests.slice(from).filter(r => r.depth === depth);
    const mark = () => mockState.frameRequests.length;
    let from = mark();
    await page.locator('[data-shade="rendered"]').click();
    await waitUntil(() => sinceDepth(from, true).length > 0, 'Rendered shading must request a viewport frame');

    // Scrub: camera frames for the new time, viewport refreshed once idle.
    from = mark();
    await control('tlEnd').click();
    await waitUntil(() => sinceDepth(from, false).length > 0 && sinceDepth(from, true).length > 0,
      'Scrub in Rendered shading must update camera panel and viewport');
    await waitUntil(async () => (await liveSrc()).startsWith('blob:'), 'Camera panel must show a frame in Rendered shading');
    const lastCam = sinceDepth(from, false).at(-1), lastVp = sinceDepth(from, true).at(-1);
    assert.equal(lastCam.replay_ms, lastVp.replay_ms, 'Both targets converge on the same replay time when idle');
    await page.waitForTimeout(300);
    const settled = mark();
    await page.waitForTimeout(400);
    assert.equal(mark(), settled, 'Idle Rendered preview must not keep requesting frames');

    // Play: camera panel gets interactive frames.
    await control('tlStart').click();
    await page.waitForTimeout(200);
    // The newest viewport frame overall counts (not only ones after Space): if the playhead barely moved, the viewport already holds the settled frame
    // for that time and (correctly) is not re-requested.
    from = mark();
    await page.locator('.mcr-editor').focus();
    await page.keyboard.press('Space');
    await waitUntil(() => sinceDepth(from, false).some(r => r.interactive), 'Playback in Rendered shading must feed the camera panel');
    await page.keyboard.press('Space');
    await waitUntil(() => {
      const cam = sinceDepth(from, false).at(-1), vp = sinceDepth(0, true).at(-1);
      return cam && vp && !cam.interactive && !vp.interactive && cam.replay_ms === vp.replay_ms;
    }, 'After playback stops both targets settle on the same hi-res time');

    // Orbit: viewport frames only, camera panel left alone.
    const box = await control('viewport3d').boundingBox();
    await page.waitForTimeout(300);
    from = mark();
    await page.keyboard.down('Alt');
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.55, { steps: 6 });
    await waitUntil(() => sinceDepth(from, true).length > 0, 'Orbit in Rendered shading must request viewport frames');
    await page.mouse.up();
    await page.keyboard.up('Alt');
    await page.waitForTimeout(600);
    assert.equal(sinceDepth(from, false).length, 0, 'Orbiting must not re-render the unchanged camera preview');

    await page.locator('[data-shade="solid"]').click();
    mockState.framePng = false;
  }

  // 17. Open an 88768 ms recording and verify default trimEnd (88.768) passes both plain and trimmed save
  if (useMockBackend) {
    await menuTrigger('檔案').click();
    await control('openReplayPath').waitFor({ state: 'visible', timeout: 2000 });
    await control('openReplayPath').click();
    await control('pathDialog').waitFor({ state: 'visible', timeout: 2000 });
    await control('localPathInput').fill('C:\\mock\\replay-88768.mcpr');
    await control('pathForm').locator('button[type="submit"]').click();
    await control('pathDialog').waitFor({ state: 'hidden', timeout: 2000 });

    await menuTrigger('檔案').click();
    await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
    await control('writeArchiveBtn').click();
    await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
    assert.equal(await control('trimEndSec').inputValue(), '88.768', '88768 ms recording must initialize trimEndSec to 88.768');
    assert.equal(await control('trimEndSec').isDisabled(), true, 'Hidden trimEndSec must be disabled when trim is unchecked');
    const saves88Before = mockState.saveCalls.length;
    await control('saveArchiveDiskBtn').click();
    await waitUntil(
      () => mockState.saveCalls.length === saves88Before + 1,
      'Plain save on 88768 ms recording must submit /api/replay/save',
    );
    await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });

    await menuTrigger('檔案').click();
    await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
    await control('writeArchiveBtn').click();
    await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
    await control('trimEnableCheck').click();
    await control('trimFields').waitFor({ state: 'visible', timeout: 2000 });
    const trim88Before = mockState.saveCalls.length;
    await control('saveArchiveDiskBtn').click();
    await waitUntil(
      () => mockState.saveCalls.length === trim88Before + 1,
      'Trimmed save with default 88.768 s on 88768 ms recording must submit /api/replay/save',
    );
    assert.deepEqual(mockState.saveCalls.at(-1)?.edits?.trim_range_ms, [0, 88768]);
    await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });
  }

  assert.deepEqual(pageErrors, [], `Standalone E2E page errors: ${pageErrors.join('; ')}`);
  assert.deepEqual(derivedInertWarnings, [], `Standalone E2E Svelte derived_inert warnings: ${derivedInertWarnings.join('; ')}`);
  await page.close();

  // Capture ui-idle shot (no recording open, preview offline)
  if (shotsDir) {
    const idlePage = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    const cors = { 'Access-Control-Allow-Origin': origin };
    await idlePage.route('**/api/status', route => route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, has_replay: false, summary: null }),
    }));
    await idlePage.route('**/api/preview/status', route => route.fulfill({
      status: 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, online: false, starting: false, instance: 'mc-replay-preview', client: null }),
    }));
    await idlePage.route('**/demo/camera_free_12s.json', route => route.fulfill({ status: 404, headers: cors, body: 'Not Found' }));
    await idlePage.goto(url, { waitUntil: 'load' });
    await idlePage.waitForFunction(() => document.querySelector('.statusbar')?.dataset.backend === 'online');
    await idlePage.evaluate(() => document.fonts.ready);
    await nextFrames(idlePage);
    await mkdir(shotsDir, { recursive: true });
    await idlePage.screenshot({ path: resolve(shotsDir, 'ui-idle.png'), animations: 'disabled' });
    await idlePage.close();
  }

  // 11. Two instances keyboard isolation (host example)
  const hostPage = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const hostErrors = [];
  const hostDerivedInertWarnings = [];
  hostPage.on('pageerror', error => hostErrors.push(error.message));
  hostPage.on('console', msg => {
    if (msg.type() === 'warning' && /derived_inert/i.test(msg.text())) {
      hostDerivedInertWarnings.push(msg.text());
    }
  });
  const hostMockState = {
    summary: buildMockSummary(),
    frameRequests: [],
    maskPosts: [],
    lastMask: { mode: 'off', boxes: [] },
    reopenCalls: 0,
    saveCalls: [],
    exportStarts: [],
    exportPolls: 0,
    cancelCalls: 0,
    revealCalls: [],
    exportJob: { state: 'idle', frame: 0, frames: 0, output: null, error: null, elapsed_ms: 0 },
  };
  await installMockRoutes(hostPage, origin, useMockBackend, hostMockState);
  await gotoAndWaitReady(
    hostPage,
    hostUrl,
    async () => {
      await hostPage.locator('[data-slot="a"] .statusbar[data-backend="online"]').waitFor();
    },
    () => {
      hostErrors.length = 0;
    },
  );
  await hostPage.getByRole('button', { name: '雙實例', exact: true }).click();
  await hostPage.locator('[data-slot="b"] .statusbar[data-backend="online"]').waitFor();
  await nextFrames(hostPage);

  const slot = name => hostPage.locator(`[data-slot="${name}"] .mcr-editor`);
  const slotClock = name => slot(name).locator('[data-control="outputClock"]').textContent();
  const clockA0 = (await slotClock('a'))?.trim();
  const clockB0 = (await slotClock('b'))?.trim();

  await slot('a').focus();
  await hostPage.keyboard.press('ArrowRight');
  await hostPage.waitForFunction(prev =>
    document.querySelector('[data-slot="a"] [data-control="outputClock"]')?.textContent?.trim() !== prev, clockA0);
  const clockA1 = (await slotClock('a'))?.trim();
  assert.notEqual(clockA1, clockA0, 'ArrowRight in slot A must advance slot A');
  assert.equal((await slotClock('b'))?.trim(), clockB0, 'ArrowRight in slot A must not affect slot B');

  const hostBtn = hostPage.getByRole('button', { name: /^宿主操作/ });
  await hostBtn.focus();
  await hostPage.keyboard.press('Space');
  await waitUntil(async () => /1/.test((await hostBtn.textContent()) ?? ''), 'Host button must receive Space without editor interception');
  assert.equal((await slotClock('a'))?.trim(), clockA1, 'Host Space must not play slot A');
  assert.equal((await slotClock('b'))?.trim(), clockB0, 'Host Space must not play slot B');

  await slot('b').focus();
  await hostPage.keyboard.press('Shift+ArrowRight');
  await hostPage.waitForFunction(prev =>
    document.querySelector('[data-slot="b"] [data-control="outputClock"]')?.textContent?.trim() !== prev, clockB0);
  assert.equal((await slotClock('a'))?.trim(), clockA1, 'Shift+ArrowRight in slot B must not affect slot A');
  assert.notEqual((await slotClock('b'))?.trim(), clockB0, 'Shift+ArrowRight in slot B must advance slot B');

  assert.deepEqual(hostErrors, [], `Host E2E page errors: ${hostErrors.join('; ')}`);
  assert.deepEqual(hostDerivedInertWarnings, [], `Host E2E Svelte derived_inert warnings: ${hostDerivedInertWarnings.join('; ')}`);
  await hostPage.close();

  console.log(`E2E baseline passed (${useMockBackend ? 'mocked backend' : 'live backend + mocked preview/save'}): all 16 behavior groups verified with 0 page errors and 0 derived_inert warnings.`);
} finally {
  await browser.close();
}

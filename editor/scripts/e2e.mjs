import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * Semantic E2E behavior baseline for ReplayEditor (zero hardcoded page coordinates).
 * Usage: node scripts/e2e.mjs [launcher-node_modules] [editor-url] [--url <url>] [--shots <dir>]
 * Env:   EDITOR_URL / BASE_URL, HOST_NODE_MODULES
 */
const args = process.argv.slice(2);
let shotsDir = null;
let urlFlag = null;
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--shots') {
    shotsDir = args[++i];
  } else if (args[i] === '--url') {
    urlFlag = args[++i];
  } else {
    positional.push(args[i]);
  }
}

const hostModules = positional[0] || process.env.HOST_NODE_MODULES || resolve('..', '..', 'HexoLauncher', 'node_modules');
const url = urlFlag || positional[1] || process.env.EDITOR_URL || process.env.BASE_URL || 'http://127.0.0.1:5180/';

const { chromium } = createRequire(resolve(hostModules, 'playwright/package.json'))('playwright');
const browser = await chromium.launch({
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
});

const RULER_H = 24;
function timelineCoords(box) {
  const lane1Top = RULER_H + 6;
  const lane1H = Math.round((box.height - RULER_H - 22) * 0.46);
  return {
    rulerY: box.y + Math.min(12, RULER_H / 2),
    lane1MidY: box.y + lane1Top + lane1H * 0.5,
  };
}

async function waitUntil(predicate, message, timeoutMs = 4000, intervalMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  assert.ok(await predicate(), message);
}

async function warmupUrl(browser, targetUrl, origin) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  try {
    await page.route('**/api/replay/frame', route => route.fulfill({
      status: 400,
      headers: { 'Access-Control-Allow-Origin': origin },
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'Preview client offline in E2E warmup' }),
    }));
    let navCount = 0;
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) navCount += 1;
    });
    await page.goto(targetUrl, { waitUntil: 'load' }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    // If Vite triggered a full-reload (e.g. dep re-optimization right after pnpm package),
    // wait once more for the reloaded page to settle.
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

try {
  const origin = new URL(url).origin;
  const hostUrl = new URL('/examples/host/', url).href;

  // Warmup both standalone and host routes before assertions so any Vite dep re-optimization
  // or module invalidation triggered by a preceding `pnpm package` settles first.
  await warmupUrl(browser, url, origin);
  await warmupUrl(browser, hostUrl, origin);

  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  const frameRequests = [];
  await page.route('**/api/replay/frame', async route => {
    const body = route.request().postDataJSON();
    frameRequests.push({
      replay_ms: body.replay_ms,
      width: body.width,
      height: body.height,
      interactive: Boolean(body.interactive),
    });
    await route.fulfill({
      status: 400,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: 'Preview client offline in E2E' }),
    });
  });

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
      await page.waitForFunction(() => document.querySelector('[data-control="status"]')?.textContent.includes('已連線本地後端'));
      await page.waitForFunction(() => document.querySelector('[data-control="terrainInfo"]')?.textContent.includes('個區塊'));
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
      frameRequests.length = 0;
    },
  );

  // 1. Initial keyframe count, clock, and autofocus
  const activeInsideEditor = await page.evaluate(() => Boolean(document.activeElement?.closest('.mcr-editor')));
  assert.equal(activeInsideEditor, true, 'Editor root should receive autofocus on mount');
  const initialCount = await parseKeyTotal();
  assert.ok(initialCount >= 2, `Expected at least 2 initial keyframes, got ${initialCount}`);
  assert.equal((await control('outputClock').textContent())?.trim(), '00:00.000');
  assert.match((await control('tlKeySummary').textContent()) ?? '', new RegExp(`${initialCount} 個關鍵影格`));
  await captureShot('initial');

  // 2. Scrub timeline ruler -> output clock changes
  const tlBox = await control('timelineCanvas').boundingBox();
  assert.ok(tlBox && tlBox.width > 100 && tlBox.height > 40, 'Timeline canvas must have a valid bounding box');
  const { rulerY, lane1MidY } = timelineCoords(tlBox);
  await page.mouse.move(tlBox.x + tlBox.width * 0.3, rulerY);
  await page.mouse.down();
  await page.mouse.move(tlBox.x + tlBox.width * 0.52, rulerY, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector('[data-control="outputClock"]')?.textContent?.trim() !== '00:00.000');
  const scrubbedClock = (await control('outputClock').textContent())?.trim();
  assert.notEqual(scrubbedClock, '00:00.000', 'Dragging timeline ruler must advance outputClock');

  // 3. Insert keyframe (+1) and Undo restores count
  // If snapped onto an existing 100 ms keyframe, nudge +50 ms (1 tick) to land between keyframes.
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
  await page.keyboard.press('Escape');
  await control('undo').waitFor({ state: 'hidden', timeout: 2000 });

  // 6. Space playback advances clock; stopping sends exactly 1 hi-res preview request
  await control('tlStart').click();
  await page.waitForFunction(() => document.querySelector('[data-control="outputClock"]')?.textContent?.trim() === '00:00.000');
  // Wait for any in-flight preview request triggered by tlStart to settle before recording playback frames.
  await nextFrames();
  await page.locator('.mcr-editor').focus();
  const playStartIdx = frameRequests.length;
  await page.keyboard.press('Space');
  await page.waitForFunction(() =>
    document.querySelector('[data-control="play"]')?.textContent?.trim() === 'Ⅱ' &&
    document.querySelector('[data-control="outputClock"]')?.textContent?.trim() !== '00:00.000'
  );
  await waitUntil(
    () => frameRequests.slice(playStartIdx).some(r => r.interactive && r.height === 225),
    'Playback should send interactive low-res frames',
  );
  assert.equal((await control('play').textContent())?.trim(), 'Ⅱ', 'Play button must show pause while playing');
  const clockPlaying = (await control('outputClock').textContent())?.trim();
  assert.notEqual(clockPlaying, '00:00.000', 'Clock must advance during playback');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.querySelector('[data-control="play"]')?.textContent?.trim() === '▶');
  assert.equal((await control('play').textContent())?.trim(), '▶', 'Play button must show play after stopping');
  const clockStopped = (await control('outputClock').textContent())?.trim();
  await waitUntil(
    () => {
      const last = frameRequests.slice(playStartIdx).at(-1);
      return Boolean(last && !last.interactive && last.height === 450);
    },
    `Last frame after stop must be hi-res, got ${JSON.stringify(frameRequests.slice(playStartIdx).slice(-3))}`,
  );
  // Confirm playback stays stopped and does not emit duplicate hi-res requests after settling.
  await page.waitForTimeout(200);
  assert.equal((await control('outputClock').textContent())?.trim(), clockStopped, 'Clock must stay stopped');
  const playSessionFrames = frameRequests.slice(playStartIdx);
  assert.ok(playSessionFrames.some(r => r.interactive && r.height === 225), 'Playback should send interactive low-res frames');
  const lastFrame = playSessionFrames.at(-1);
  assert.ok(lastFrame && !lastFrame.interactive && lastFrame.height === 450, `Last frame after stop must be hi-res, got ${JSON.stringify(playSessionFrames.slice(-3))}`);
  const hiResAtStop = playSessionFrames.filter(r => !r.interactive && r.height === 450 && r.replay_ms === lastFrame.replay_ms);
  assert.equal(hiResAtStop.length, 1, `Expected exactly 1 hi-res frame at stopped replay_ms ${lastFrame.replay_ms}, got ${hiResAtStop.length}`);

  // 7. Switch property tabs
  await control('tabContext').click();
  await control('viewContextPane').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('viewContextPane').isVisible(), true);
  assert.equal(await control('viewKeyPane').isHidden(), true);
  await control('tabVideo').click();
  await control('viewVideoPane').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('viewVideoPane').isVisible(), true);
  assert.equal(await control('viewContextPane').isHidden(), true);
  await control('tabKey').click();
  await control('viewKeyPane').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('viewKeyPane').isVisible(), true);

  // 8. Follow panel: switch to manual planning and add/remove a shot
  await page.locator('[data-plan="manual"]').click();
  await control('followManual').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('followManual').isVisible(), true);
  assert.equal(await control('followAutoOptions').isHidden(), true);
  const shotRows = control('followShots').locator('.follow-shot');
  assert.equal(await shotRows.count(), 1);
  await control('followAddShot').click();
  await waitUntil(async () => (await shotRows.count()) === 2, 'Adding manual shot must append a second row');
  assert.equal(await shotRows.count(), 2, 'Adding manual shot must append a second row');
  await control('followRangeLabel').evaluate(el => el.scrollIntoView({ block: 'end' }));
  await captureShot('follow-manual');
  await shotRows.nth(1).locator('[data-remove]').click();
  await waitUntil(async () => (await shotRows.count()) === 1, 'Removing manual shot must leave 1 row');
  assert.equal(await shotRows.count(), 1);
  await page.locator('[data-plan="auto"]').click();
  await control('followAutoOptions').waitFor({ state: 'visible', timeout: 2000 });

  // 9. Menu open/close via outside click and Escape
  await menuTrigger('檔案').click();
  await control('openReplay').waitFor({ state: 'visible', timeout: 2000 });
  await captureShot('file-menu');
  await control('status').click();
  await control('openReplay').waitFor({ state: 'hidden', timeout: 2000 });
  await menuTrigger('編輯').click();
  await control('undo').waitFor({ state: 'visible', timeout: 2000 });
  await page.keyboard.press('Escape');
  await control('undo').waitFor({ state: 'hidden', timeout: 2000 });

  // 10. Archive dialog: check trim toggle & close via Escape
  await menuTrigger('檔案').click();
  await control('writeArchiveBtn').waitFor({ state: 'visible', timeout: 2000 });
  await control('writeArchiveBtn').click();
  await control('archiveDialog').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('archiveDialog').isVisible(), true, 'Archive dialog must open');
  assert.equal(await control('trimFields').isHidden(), true, 'Trim fields start hidden');
  await control('trimEnableCheck').click();
  await control('trimFields').waitFor({ state: 'visible', timeout: 2000 });
  assert.equal(await control('trimFields').isVisible(), true, 'Checking trim reveals start/end fields');
  assert.ok(Number(await control('trimEndSec').inputValue()) > 0, 'Trim end defaults to replay duration');
  await captureShot('archive-dialog');
  await page.keyboard.press('Escape');
  await control('archiveDialog').waitFor({ state: 'hidden', timeout: 2000 });
  assert.equal(await control('archiveDialog').isVisible(), false, 'Pressing Escape must close archive dialog');

  assert.deepEqual(pageErrors, [], `Standalone E2E page errors: ${pageErrors.join('; ')}`);
  await page.close();

  // 11. Two instances keyboard isolation (host example)
  const hostPage = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const hostErrors = [];
  hostPage.on('pageerror', error => hostErrors.push(error.message));
  await hostPage.route('**/api/replay/frame', route => route.fulfill({
    status: 400,
    headers: { 'Access-Control-Allow-Origin': new URL(url).origin },
    contentType: 'application/json',
    body: JSON.stringify({ ok: false, error: 'Preview client offline in E2E' }),
  }));
  await gotoAndWaitReady(
    hostPage,
    hostUrl,
    async () => {
      await hostPage.locator('[data-slot="a"] [data-control="backendBadge"].online').waitFor();
    },
    () => {
      hostErrors.length = 0;
    },
  );
  await hostPage.getByRole('button', { name: '雙實例', exact: true }).click();
  await hostPage.locator('[data-slot="b"] [data-control="backendBadge"].online').waitFor();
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
  assert.match((await hostBtn.textContent()) ?? '', /1/, 'Host button must receive Space without editor interception');
  assert.equal((await slotClock('a'))?.trim(), clockA1, 'Host Space must not play slot A');
  assert.equal((await slotClock('b'))?.trim(), clockB0, 'Host Space must not play slot B');

  await slot('b').focus();
  await hostPage.keyboard.press('Shift+ArrowRight');
  await hostPage.waitForFunction(prev =>
    document.querySelector('[data-slot="b"] [data-control="outputClock"]')?.textContent?.trim() !== prev, clockB0);
  assert.equal((await slotClock('a'))?.trim(), clockA1, 'Shift+ArrowRight in slot B must not affect slot A');
  assert.notEqual((await slotClock('b'))?.trim(), clockB0, 'Shift+ArrowRight in slot B must advance slot B');

  assert.deepEqual(hostErrors, [], `Host E2E page errors: ${hostErrors.join('; ')}`);
  await hostPage.close();

  console.log('E2E baseline passed: all 11 behavior groups verified with 0 page errors.');
} finally {
  await browser.close();
}

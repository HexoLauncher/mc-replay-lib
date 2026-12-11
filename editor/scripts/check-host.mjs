import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const [hostModules, url] = process.argv.slice(2);
if (!hostModules || !url) {
  throw new Error('Usage: node scripts/check-host.mjs <launcher node_modules> <host example URL>');
}
const { chromium } = createRequire(resolve(hostModules, 'playwright/package.json'))('playwright');
const backend = 'http://127.0.0.1:7878';
const out = resolve('ui-comparison');
await mkdir(out, { recursive: true });

const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const stats = new WeakMap();
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...options) {
      const gl = getContext.call(this, type, ...options);
      if (type === 'webgl2' && gl && !stats.has(this)) {
        const counts = { createProgram: 0, createBuffer: 0, createVertexArray: 0, drawElements: 0 };
        stats.set(this, counts);
        for (const key of Object.keys(counts)) {
          const original = gl[key].bind(gl);
          gl[key] = (...args) => {
            counts[key] += 1;
            return original(...args);
          };
        }
      }
      return gl;
    };
    window.viewportCounts = canvas => stats.get(canvas);
  });

  // The terrain and session requests hit the real server. The capture does not need Minecraft.
  await page.route(`${backend}/api/replay/frame`, route => route.fulfill({
    status: 400,
    headers: { 'Access-Control-Allow-Origin': new URL(url).origin },
    json: { ok: false, error: 'Preview is outside this smoke test' },
  }));
  const isOk = path => response => response.url() === backend + path && response.status() === 200;
  const status = page.waitForResponse(isOk('/api/status'));
  const mesh = page.waitForResponse(isOk('/api/replay/terrain.mesh'));
  await page.goto(url);
  assert.equal((await status).headers()['access-control-allow-origin'], new URL(url).origin);
  assert.ok((await mesh).headers()['x-terrain-loaded-chunks']);

  const preflightLoaded = await page.evaluate(() => {
    const heading = document.createElement('h1');
    document.body.append(heading);
    const computed = getComputedStyle(heading);
    const loaded = computed.marginBlockStart === '0px' && computed.fontSize === getComputedStyle(document.body).fontSize;
    heading.remove();
    return loaded;
  });
  assert.equal(preflightLoaded, true);

  // Confirm editor CSS did not leak onto the host toolbar or its button
  const hostStyles = await page.evaluate(() => {
    const toolbar = document.querySelector('.host-toolbar');
    const action = document.querySelector('.host-action');
    return {
      toolbarHeight: toolbar?.getBoundingClientRect().height ?? 0,
      toolbarBg: toolbar ? getComputedStyle(toolbar).backgroundColor : '',
      actionBg: action ? getComputedStyle(action).backgroundColor : '',
      bodyBg: getComputedStyle(document.body).backgroundColor,
    };
  });
  assert.ok(hostStyles.toolbarHeight >= 40, `Host toolbar height should stay intact, got ${hostStyles.toolbarHeight}`);
  assert.notEqual(hostStyles.toolbarBg, 'rgb(37, 29, 32)', 'Editor background must not override host toolbar');
  assert.notEqual(hostStyles.actionBg, 'rgb(229, 52, 63)', 'Editor primary must not override host button');

  const editor = slot => page.locator(`[data-slot="${slot}"] .mcr-editor`);
  const clock = slot => editor(slot).locator('[data-control="outputClock"]').textContent();
  const canvas = editor('a').locator('canvas[data-control="viewport3d"]');
  await page.waitForFunction(() => window.viewportCounts(document.querySelector('canvas[data-control="viewport3d"]'))?.drawElements > 0);
  const counts = () => canvas.evaluate(el => ({ ...window.viewportCounts(el) }));
  const before = await canvas.screenshot({ path: resolve(out, 'context-before.png') });

  await canvas.evaluate(el => {
    const gl = el.getContext('webgl2');
    const extension = gl?.getExtension('WEBGL_lose_context');
    if (!extension) throw new Error('WEBGL_lose_context unavailable');
    el.contextLossExtension = extension;
    el.addEventListener('webglcontextlost', event => {
      el.dataset.lossPrevented = String(event.defaultPrevented);
    }, { once: true });
    el.addEventListener('webglcontextrestored', () => { el.dataset.restored = 'true'; }, { once: true });
    extension.loseContext();
  });
  await page.waitForFunction(() => document.querySelector('canvas[data-control="viewport3d"]')?.dataset.lossPrevented === 'true');
  const lost = await counts();
  await page.setViewportSize({ width: 1590, height: 900 });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.deepEqual(await counts(), lost, 'drawing and GL allocation stop during context loss');

  await canvas.evaluate(el => el.contextLossExtension.restoreContext());
  await page.waitForFunction(() => document.querySelector('canvas[data-control="viewport3d"]')?.dataset.restored === 'true');
  await page.waitForFunction(previous => {
    const el = document.querySelector('canvas[data-control="viewport3d"]');
    return window.viewportCounts(el)?.drawElements > previous;
  }, lost.drawElements);
  const restored = await counts();
  for (const key of ['createProgram', 'createBuffer', 'createVertexArray']) assert.ok(restored[key] > lost[key], key);
  const after = await canvas.screenshot({ path: resolve(out, 'context-restored.png') });
  assert.ok(before.equals(after), 'the restored viewport matches the pre-loss terrain and overlays');

  const secondStatus = page.waitForResponse(isOk('/api/status'));
  await page.getByRole('button', { name: '雙實例', exact: true }).click();
  await secondStatus;
  await editor('b').locator('[data-control="backendBadge"].online').waitFor();
  const beforeA = await clock('a');
  const beforeB = await clock('b');
  await editor('a').focus();
  await page.keyboard.press('ArrowRight');
  assert.notEqual(await clock('a'), beforeA);
  assert.equal(await clock('b'), beforeB);
  const hostAction = page.getByRole('button', { name: /^宿主操作/ });
  await hostAction.focus();
  await page.keyboard.press('Space');
  assert.match(await hostAction.textContent(), /1/);

  await page.getByRole('button', { name: '卸載', exact: true }).click();
  assert.equal(await page.locator('.mcr-editor').count(), 0);
  const remountStatus = page.waitForResponse(isOk('/api/status'));
  await page.getByRole('button', { name: '掛載', exact: true }).click();
  await remountStatus;
  await editor('a').locator('[data-control="backendBadge"].online').waitFor();
  assert.equal(await page.locator('.mcr-editor').count(), 1);
  assert.deepEqual(errors, []);
  console.log('Packaged host, Tailwind Preflight, cross-origin terrain, GL context recovery and pixel match, and instance controls passed.');
} finally {
  await browser.close();
}

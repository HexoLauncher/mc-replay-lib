import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const [hostModules, url] = process.argv.slice(2);
if (!hostModules || !url) throw new Error('Usage: node check-ui-isolation.mjs <launcher node_modules> <Vite URL>');
const { chromium } = createRequire(resolve(hostModules, 'playwright/package.json'))('playwright');
const directory = resolve('ui-comparison');
await mkdir(directory, { recursive: true });
const fixture = resolve(directory, 'isolation.html');
await writeFile(fixture, `<!doctype html><html lang="zh-Hant"><body>
  <button id="host">宿主按鈕</button>
  <div id="a" style="width:1000px;height:720px"></div>
  <div id="b" style="width:1000px;height:720px"></div>
  <script type="module">
    import { mount, unmount } from 'svelte';
    import { ReplayEditor } from '/src/lib/index.ts';

    const pending = new Set();
    const observers = new Set();
    const timers = new Set();
    const animationFrames = new Set();
    const contexts = new Set();
    const urls = new Set();
    const set = window.setInterval.bind(window);
    const clear = window.clearInterval.bind(window);
    const frame = window.requestAnimationFrame.bind(window);
    const cancel = window.cancelAnimationFrame.bind(window);
    const createUrl = URL.createObjectURL.bind(URL);
    const revokeUrl = URL.revokeObjectURL.bind(URL);
    const getContext = HTMLCanvasElement.prototype.getContext;
    const NativeResizeObserver = ResizeObserver;
    window.setInterval = (...args) => {
      const id = set(...args);
      timers.add(id);
      return id;
    };
    window.clearInterval = id => { timers.delete(id); clear(id); };
    window.requestAnimationFrame = callback => {
      const id = frame(time => { animationFrames.delete(id); callback(time); });
      animationFrames.add(id);
      return id;
    };
    window.cancelAnimationFrame = id => { animationFrames.delete(id); cancel(id); };
    window.ResizeObserver = class extends NativeResizeObserver {
      observe(...args) { observers.add(this); return super.observe(...args); }
      disconnect() { observers.delete(this); return super.disconnect(); }
    };
    HTMLCanvasElement.prototype.getContext = function(kind, ...args) {
      const context = getContext.call(this, kind, ...args);
      if (kind === 'webgl2' && context) contexts.add(context);
      return context;
    };
    URL.createObjectURL = value => {
      const url = createUrl(value);
      urls.add(url);
      return url;
    };
    URL.revokeObjectURL = url => { urls.delete(url); revokeUrl(url); };

    const track = {
      keyframes: [
        { output_ms: 0, replay_ms: 0, pose: { position: [0,80,0], rotation: [0,0,0,1], fov_deg: 70 } },
        { output_ms: 1000, replay_ms: 1000, pose: { position: [0,80,-3], rotation: [0,0,0,1], fov_deg: 70 } },
      ],
    };
    const slowBackend = {
      demoTrack: async () => track,
      status: async () => ({ ok: true, has_replay: false, summary: null }),
      previewStatus(signal) {
        return new Promise((resolve, reject) => {
          pending.add(signal);
          signal.addEventListener('abort', () => {
            pending.delete(signal);
            reject(signal.reason);
          }, { once: true });
        });
      },
    };
    const instances = new Map();
    window.harness = {
      start(id) {
        instances.set(id, mount(ReplayEditor, {
          target: document.getElementById(id),
          props: { backend: slowBackend, storageKey: id },
        }));
      },
      async stop(id) {
        await unmount(instances.get(id));
        instances.delete(id);
      },
      counts() {
        for (const context of contexts) if (context.isContextLost()) contexts.delete(context);
        return { observers: observers.size, timers: timers.size, pending: pending.size,
          frames: animationFrames.size, gl: contexts.size, urls: urls.size };
      },
    };
  </script>
</body></html>`);

let browser;
try {
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 950 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(new URL('/ui-comparison/isolation.html', url).href);
  await page.waitForFunction(() => window.harness);
  await page.evaluate(() => {
    window.harness.start('a');
    window.harness.start('b');
  });
  await page.waitForFunction(() => window.harness.counts().pending === 2);
  const root = id => page.locator(`#${id} .mcr-editor`);
  const control = (id, name) => root(id).locator(`[data-control="${name}"]`);
  const clock = id => control(id, 'outputClock').textContent();

  await root('a').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await clock('a'), '00:00.050');
  assert.equal(await clock('b'), '00:00.000');
  await page.locator('#host').focus();
  await page.keyboard.press('ArrowRight');
  assert.equal(await clock('a'), '00:00.050');
  assert.equal(await clock('b'), '00:00.000');
  await root('b').focus();
  await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await clock('a'), '00:00.050');
  assert.equal(await clock('b'), '00:01.000');
  await control('a', 'autoKeyBtn').click();
  assert.match(await control('a', 'autoKeyBtn').getAttribute('class'), /\bactive\b/);
  assert.doesNotMatch(await control('b', 'autoKeyBtn').getAttribute('class'), /\bactive\b/);
  const splitter = await root('a').locator('.splitter-x').boundingBox();
  await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + 100);
  await page.mouse.down();
  await page.mouse.move(splitter.x - 42, splitter.y + 100);
  await page.mouse.up();
  const layout = await page.evaluate(() => ({
    a: JSON.parse(localStorage.getItem('a.mcReplay.layout.v1')),
    b: localStorage.getItem('b.mcReplay.layout.v1'),
    standalone: localStorage.getItem('mcReplay.layout.v1'),
  }));
  assert.ok(layout.a['right-w'] > 380);
  assert.equal(layout.b, null);
  assert.equal(layout.standalone, null);

  await control('a', 'videoFile').setInputFiles({ name: 'reference.webm', mimeType: 'video/webm', buffer: Buffer.from([0]) });
  await page.waitForFunction(() => window.harness.counts().urls === 1);

  // Open a portaled dropdown menu in instance A, confirm it stays inside #a .mcr-portal-root (not document.body), then unmount A
  await root('a').locator('.menubar [role="menuitem"]').filter({ hasText: '檔案' }).click();
  await root('a').locator('.mcr-portal-root [data-control="openReplay"]').waitFor({ state: 'visible' });
  const bodyDirectMenus = await page.evaluate(() => document.querySelectorAll('body > [data-dropdown-menu-content], body > [data-bits-floating-content-wrapper]').length);
  assert.equal(bodyDirectMenus, 0, 'Portal content must stay inside .mcr-editor, never directly under document.body');

  await page.evaluate(() => window.harness.stop('a'));
  assert.equal(await page.locator('[data-control="openReplay"]').count(), 0, 'Portaled menu must disappear when instance A unmounts');
  assert.equal(await clock('b'), '00:01.000');
  assert.equal(await page.evaluate(() => window.harness.counts().urls), 0);
  await page.evaluate(() => window.harness.stop('b'));
  for (let cycle = 0; cycle < 20; cycle++) {
    await page.evaluate(() => window.harness.start('a'));
    await page.waitForFunction(() => window.harness.counts().pending === 1);
    await page.evaluate(() => window.harness.stop('a'));
    assert.deepEqual(await page.evaluate(() => window.harness.counts()),
      { observers: 0, timers: 0, pending: 0, frames: 0, gl: 0, urls: 0 });
  }
  assert.deepEqual(errors, []);
  console.log('Two editors, host focus, layout storage, object URL disposal, and 20 mount/unmount cycles passed.');
} finally {
  await browser?.close();
  await unlink(fixture);
}

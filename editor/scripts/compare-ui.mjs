import { createRequire } from 'node:module';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const [hostModules, url, prefix, ...flags] = process.argv.slice(2);
if (!hostModules || !url || !prefix) {
  throw new Error('Usage: node compare-ui.mjs <launcher node_modules> <url> <output prefix>');
}
const hostRequire = createRequire(resolve(hostModules, 'playwright/package.json'));
const { chromium } = hostRequire('playwright');
await mkdir(dirname(prefix), { recursive: true });
const browser = await chromium.launch(flags.includes('--software-webgl') ? {
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
} : {});
try {
  const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => {
    errors.push(error.message);
    console.error(error);
  });
  const control = id => page.locator(`[data-control="${id}"], #${id}`);
  const capture = async name => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.screenshot({ path: `${prefix}-${name}.png`, animations: 'disabled' });
  };
  await page.goto(url);
  if (flags.includes('--preflight')) {
    const css = await readFile(hostRequire.resolve('tailwindcss/preflight.css'), 'utf8');
    await page.addStyleTag({ content: `@layer base { ${css} }` });
  }
  await page.waitForFunction(() => document.querySelector('[data-control="status"], #status')?.textContent.includes('已連線本地後端'));
  await page.waitForFunction(() => document.querySelector('[data-control="terrainInfo"], #terrainInfo')?.textContent.includes('個區塊'));
  await page.waitForFunction(() => {
    const canvas = document.querySelector('[data-control="viewport3d"], #viewport3d');
    const status = document.querySelector('[data-control="renderStatus"], #renderStatus');
    return canvas?.width > 300 && status?.dataset.state === 'error';
  });
  await page.evaluate(() => document.fonts.ready);
  await capture('initial');
  const fileMenu = page.locator('.menubar summary, .menubar [role="menuitem"]').filter({ hasText: '檔案' }).first();
  await fileMenu.click();
  await capture('file-menu');
  await page.keyboard.press('Escape');
  await control('followRangeLabel').evaluate(el => el.scrollIntoView({ block: 'end' }));
  await capture('follow-auto');
  await page.locator('[data-plan="manual"]').click();
  await control('followAddShot').click();
  await control('followRangeLabel').evaluate(el => el.scrollIntoView({ block: 'end' }));
  await capture('follow-manual');
  await fileMenu.click();
  await control('writeArchiveBtn').click();
  await capture('archive-dialog');
  await control('trimEnableCheck').click();
  await capture('archive-trim');
  if (flags.includes('--geometry')) {
    const trim = control('trimEnableCheck');
    console.log(await trim.evaluate(input => {
      const label = input.closest('label');
      const dialog = input.closest('dialog');
      const text = document.createRange();
      text.selectNode(label.lastChild);
      const box = element => {
        const { top, left, width, height } = element.getBoundingClientRect();
        return { top, left, width, height };
      };
      return {
        input: box(input), label: box(label), text: box(text), dialog: box(dialog),
        position: getComputedStyle(dialog).position, align: getComputedStyle(label).alignItems,
        transform: getComputedStyle(label).transform,
      };
    }));
  }
  await page.keyboard.press('Escape');
  if (errors.length) throw new Error(errors.join('\n'));
} finally {
  await browser.close();
}

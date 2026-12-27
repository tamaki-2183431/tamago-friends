/**
 * 20種×3段階のコンタクトシートを作る（開発専用・dist には含めない）。
 *   node tools/contact-sheet.mjs
 * 出力: screenshots/pet-contact-{36,132,36-gray}.png
 *  - 36px : カードのサイズ指定 44px（dpr 2 で実効 36 CSS px）
 *  - 132px: 詳細のサイズ指定 132px
 *  - 36-gray: 36 CSS px をグレースケールにしたもの
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.CONTACT_PORT ?? 4397);
const BASE = `http://localhost:${PORT}`;
const OUT = path.join(ROOT, 'screenshots');

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const stop = () => server.kill('SIGTERM');
process.on('exit', stop);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SHEETS = [
  // 36 CSS px（カードの指定 44px）をカラーとグレースケールで並べたもの
  { file: 'pet-contact-36.png', size: 44, gray: 'both', perRow: 4, scale: 2 },
  // 132 CSS px（詳細）は 20種×3段階を 3列で
  { file: 'pet-contact-132.png', size: 132, gray: '0', perRow: 3, scale: 2 },
];

try {
  await wait(700);
  const browser = await chromium.launch();
  await mkdir(OUT, { recursive: true });
  const results = [];
  for (const sheet of SHEETS) {
    const context = await browser.newContext({ deviceScaleFactor: sheet.scale, viewport: { width: 1600, height: 1200 } });
    const page = await context.newPage();
    await page.goto(`${BASE}/tools/contact-sheet.html?size=${sheet.size}&gray=${sheet.gray}&perRow=${sheet.perRow}`, { waitUntil: 'networkidle' });
    await page.waitForFunction(() => window.__ready === true, null, { timeout: 10000 });
    await wait(150);
    const target = page.locator('#sheets');
    const box = await target.boundingBox();
    await target.screenshot({ path: path.join(OUT, sheet.file) });
    const meta = await page.evaluate(() => ({
      canvases: document.querySelectorAll('.block canvas').length,
      cssWidth: Math.round(parseFloat(document.querySelector('.block canvas').style.width)),
      deviceWidth: document.querySelector('.block canvas').width,
    }));
    results.push({
      ...sheet,
      ...meta,
      box: box ? { width: Math.round(box.width), height: Math.round(box.height) } : null,
      pixels: box ? { width: Math.round(box.width * sheet.scale), height: Math.round(box.height * sheet.scale) } : null,
    });
    await context.close();
  }
  console.log(JSON.stringify(results, null, 2));
  await browser.close();
} finally {
  stop();
}

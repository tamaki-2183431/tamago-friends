/**
 * ショップ商品の実アートを書き出す開発用スクリプト（dist には含めない）。
 *
 *   node tools/shop-preview.mjs [outDir]
 *
 * 出るもの: shop-items.png（23点）／shop-hats.png（帽子6点×3段階）／shop-initial.png（初期家具6点）
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = process.argv[2] ?? '/tmp/shop-preview';
const PORT = Number(process.env.PORT ?? 4333);
await mkdir(outDir, { recursive: true });

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
await new Promise((resolve) => setTimeout(resolve, 600));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1, timezoneId: 'Asia/Tokyo' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message ?? error)));
await page.goto(`http://localhost:${PORT}/tools/shop-preview.html`);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 });

for (const [name, fn] of [['shop-items', '__render'], ['shop-hats', '__renderHats'], ['shop-initial', '__renderInitial']]) {
  const dataUrl = await page.evaluate((key) => window[key](), fn);
  await writeFile(path.join(outDir, `${name}.png`), Buffer.from(String(dataUrl).split(',')[1], 'base64'));
}

await browser.close();
server.kill('SIGKILL');
console.log(JSON.stringify({ outDir, errors }));

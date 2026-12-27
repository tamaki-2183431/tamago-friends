/**
 * 部屋セットの実描画を書き出す開発用スクリプト（dist には含めない）。
 *
 *   node tools/render-room.mjs <outDir>             … 画素比較用の1枚＋4×4コンタクトシート
 *
 * 起動: ローカルの server.mjs（既定 http://localhost:4320）を使う。
 */
import { chromium } from 'playwright';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const outDir = process.argv[2] ?? '/tmp/room-out';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT ?? 4331);
await mkdir(outDir, { recursive: true });

/** ローカルの静的サーバーを自分で起動して、終わったら必ず止める */
const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const BASE = (process.env.BASE_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
await new Promise((resolve) => setTimeout(resolve, 600));

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1, timezoneId: 'Asia/Tokyo', locale: 'ja-JP' });
const page = await context.newPage();
const errors = [];
page.on('pageerror', (error) => errors.push(String(error.message ?? error)));
await page.goto(`${BASE}/tools/room-preview.html`);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 });

async function render(options) {
  const dataUrl = await page.evaluate((opts) => window.__render(opts), options);
  return Buffer.from(String(dataUrl).split(',')[1], 'base64');
}

// 1) 画素比較用（時計は 10:10 = 参考画像と同じ時刻にする）
const tenTen = new Date('2026-10-27T10:10:00+09:00').getTime();
await writeFile(path.join(outDir, 'render-day.png'), await render({ period: 'day', weather: 'sunny', clockNow: tenTen }));

// 2) 4時間帯 × 4天気のコンタクトシート（実描画を並べる）
const periods = ['morning', 'day', 'evening', 'night'];
const weathers = ['sunny', 'cloudy', 'rain', 'snow'];
const sheet = await page.evaluate(async ({ periods, weathers }) => {
  const tile = document.createElement('canvas');
  tile.width = 528 * 4 + 10 * 5;
  tile.height = 352 * 4 + 10 * 5;
  const ctx = tile.getContext('2d');
  ctx.fillStyle = '#222';
  ctx.fillRect(0, 0, tile.width, tile.height);
  for (let row = 0; row < periods.length; row += 1) {
    for (let col = 0; col < weathers.length; col += 1) {
      const url = window.__render({ period: periods[row], weather: weathers[col], lighting: true, clockNow: new Date('2026-10-27T10:10:00+09:00').getTime() });
      const image = new Image();
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { image.onload = resolve; image.src = url; });
      ctx.drawImage(image, 10 + col * (528 + 10), 10 + row * (352 + 10));
    }
  }
  return tile.toDataURL('image/png');
}, { periods, weathers });
await writeFile(path.join(outDir, 'contact-4x4.png'), Buffer.from(String(sheet).split(',')[1], 'base64'));

await browser.close();
server.kill('SIGKILL');
console.log(JSON.stringify({ outDir, errors }));

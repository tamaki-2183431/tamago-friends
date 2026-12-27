/**
 * 部屋の実描画と基準画像の画素比較（開発用・dist には含めない）。
 *
 *   node tools/compare-room.mjs [基準PNG] [--out ディレクトリ] [--placed]
 *
 * `--placed` を付けると、所持品（ごはんばち c5r7・ボール c7r7）を置いた状態を描く
 * （`art/room-day-03-placed.png` との比較用）。付けないときは初期状態＝`room-day-02.png` 基準。
 *
 * - `tools/render-room.mjs` と同じ手順で部屋を1枚に描き、基準画像と1ピクセルずつ比べる
 * - 差分を「時計まわり」「接地影」「その他」に分けて数える（内訳を報告できるように）
 * - 差分画像（diff.png）を書き出す
 */
import { chromium } from 'playwright';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { decodePng } from './png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const baselineArg = args.find((arg) => !arg.startsWith('--')) ?? 'art/room-day-02.png';
const placedItems = args.includes('--placed');
const PLACED = placedItems
  ? [
      { itemId: 'gohanbachi', col: 5, row: 7, layer: 'floor' },
      { itemId: 'ball', col: 7, row: 7, layer: 'floor' },
    ]
  : null;
const outIndex = args.indexOf('--out');
const outDir = outIndex >= 0 ? args[outIndex + 1] : '/tmp/room-compare';
const PORT = Number(process.env.PORT ?? 4332);
await mkdir(outDir, { recursive: true });

const server = spawn(process.execPath, [path.join(ROOT, 'server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const BASE = `http://localhost:${PORT}`;
await new Promise((resolve) => setTimeout(resolve, 600));

const browser = await chromium.launch();
const context = await browser.newContext({
  viewport: { width: 1400, height: 900 },
  deviceScaleFactor: 1,
  timezoneId: 'Asia/Tokyo',
  locale: 'ja-JP',
});
const page = await context.newPage();
await page.goto(`${BASE}/tools/room-preview.html`);
await page.waitForFunction(() => window.__ready === true, null, { timeout: 15000 });
const dataUrl = await page.evaluate(
  ({ clockNow, extra }) => {
    const base = window.__baseFurniture ?? null;
    return window.__render({ period: 'day', weather: 'sunny', clockNow, furniture: extra ? [...(base ?? []), ...extra] : null });
  },
  { clockNow: new Date('2026-10-27T10:10:00+09:00').getTime(), extra: PLACED }
);
await browser.close();
server.kill('SIGKILL');

const render = decodePng(Buffer.from(String(dataUrl).split(',')[1], 'base64'));
const baseline = decodePng(await readFile(path.join(ROOT, baselineArg)));
if (render.width !== baseline.width || render.height !== baseline.height) {
  throw new Error(`サイズが違う: render ${render.width}×${render.height} / baseline ${baseline.width}×${baseline.height}`);
}
await writeFile(path.join(outDir, 'render-day.png'), Buffer.from(String(dataUrl).split(',')[1], 'base64'));

const diffOut = Buffer.alloc(render.width * render.height * 3);
const bucket = { clock: 0, shadow: 0, other: 0 };
const rows = new Set();
const cols = new Set();
const cells = new Map();
const detail = [];
for (let y = 0; y < render.height; y += 1) {
  for (let x = 0; x < render.width; x += 1) {
    const index = (y * render.width + x) * 3;
    const same =
      render.data[index] === baseline.data[index] &&
      render.data[index + 1] === baseline.data[index + 1] &&
      render.data[index + 2] === baseline.data[index + 2];
    if (same) {
      diffOut[index] = render.data[index];
      diffOut[index + 1] = render.data[index + 1];
      diffOut[index + 2] = render.data[index + 2];
      continue;
    }
    diffOut[index] = 255;
    diffOut[index + 1] = 0;
    diffOut[index + 2] = 120;
    rows.add(y);
    cols.add(x);
    const cellKey = `${Math.floor(x / 44)},${Math.floor(y / 44)}`;
    cells.set(cellKey, (cells.get(cellKey) ?? 0) + 1);
    detail.push({ x, y });
    // 時計（x352..395 / y2..45）の中か、接地影（家具の下の1〜2行）か
    if (x >= 352 && x <= 395 && y >= 2 && y <= 45) bucket.clock += 1;
    else if (isShadowColor(baseline, render, x, y)) bucket.shadow += 1;
    else bucket.other += 1;
  }
}

/** 差分のうち「描いた側が接地影の色（#EBC59A）で、その上に家具が乗っている」ものを影とみなす */
function isShadowColor(baselinePng, renderPng, x, y) {
  const index = (y * renderPng.width + x) * 3;
  const [r, g, b] = [renderPng.data[index], renderPng.data[index + 1], renderPng.data[index + 2]];
  return r === 0xeb && g === 0xc5 && b === 0x9a;
}

await writeFile(path.join(outDir, 'diff.png'), encodePng(diffOut, render.width, render.height));

/** 差分画像の PNG エンコード（zlib の無圧縮ブロックで十分） */
function encodePng(rgb, width, height) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    rgb.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = deflateSync(raw);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([length, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const total = detail.length;
const ratio = (total / (render.width * render.height)) * 100;
console.log(
  JSON.stringify(
    {
      baseline: baselineArg,
      size: `${render.width}×${render.height}`,
      diffPixels: total,
      ratioPercent: Number(ratio.toFixed(3)),
      breakdown: bucket,
      cells: [...cells.entries()].sort((a, b) => b[1] - a[1]).map(([cell, count]) => `${cell}:${count}`),
      bounds: detail.length
        ? {
            x: [Math.min(...cols), Math.max(...cols)],
            y: [Math.min(...rows), Math.max(...rows)],
          }
        : null,
      outDir,
    },
    null,
    2
  )
);

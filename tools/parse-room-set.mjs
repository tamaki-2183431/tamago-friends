/**
 * `room-set-01.md`（アートディレクターの部屋セット設計仕様 v1）を読み、
 * `data/room-set.js` を生成する開発用スクリプト（dist には含めない）。
 *
 *   node tools/parse-room-set.mjs ../room-set-01.md
 *
 * 仕様のグリッドは2種類ある:
 *   1) 文字グリッド（見出し2行が x の10の位／1の位、行頭4桁が y）
 *   2) 行ごとの塗り分け（`0049 93-170:C 99-110:O`）
 * どちらも「行ごとの連続区間（run）」に正規化して書き出す。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const input = process.argv[2];
if (!input) {
  console.error('usage: node tools/parse-room-set.mjs <room-set-01.md>');
  process.exit(1);
}

const text = await readFile(input, 'utf8');
const lines = text.split(/\r?\n/);

/** `### 3.12 空 夕方` → { id: 'sky-evening', ... } */
const IDS = {
  '壁紙': 'wallpaper',
  '床': 'floor',
  '幅木': 'baseboard',
  'ドア': 'door',
  'ドアマット': 'mat',
  '窓枠': 'windowFrame',
  'サッシ': 'sash',
  'カーテン': 'curtain',
  'カーテンレール': 'curtainRail',
  '空 朝': 'skyMorning',
  '空 昼': 'skyDay',
  '空 夕方': 'skyEvening',
  '空 夜': 'skyNight',
  '天気 はれ': 'weatherSunny',
  '天気 くもり': 'weatherCloudy',
  '天気 あめ': 'weatherRain',
  '天気 ゆき': 'weatherSnow',
  'ベッド': 'bed',
  '机': 'desk',
  '本棚': 'bookshelf',
  '掛け時計': 'clock',
  '絵画A': 'paintingA',
  '絵画B': 'paintingB',
  '壁の棚': 'wallShelf',
  '観葉植物': 'plant',
  '丸ラグ': 'rug',
};

const parts = [];
let current = null;
let mode = null; // 'grid' | 'runs'

function pushCell(store, y, x1, x2, ch) {
  if (!store[ch]) store[ch] = [];
  const rows = store[ch];
  const last = rows[rows.length - 1];
  if (last && last[0] === y && last[2] + 1 === x1) last[2] = x2;
  else rows.push([y, x1, x2]);
}

for (let index = 0; index < lines.length; index += 1) {
  const line = lines[index];
  const heading = line.match(/^### 3\.(\d+)\s+(.*)$/);
  if (heading) {
    const label = heading[2].trim();
    current = {
      id: IDS[label] ?? `part${heading[1]}`,
      name: label,
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      colors: {},
      runs: {},
    };
    parts.push(current);
    mode = null;
    continue;
  }
  if (!current) continue;

  const bbox = line.match(/bbox 原点 \((\d+),(\d+)\)/);
  if (bbox) {
    current.x = Number(bbox[1]);
    current.y = Number(bbox[2]);
  }
  const size = line.match(/サイズ: \*\*(\d+)×(\d+)ドット/);
  if (size) {
    current.w = Number(size[1]);
    current.h = Number(size[2]);
  }
  const colorRow = line.match(/^\|\s*`([A-Z])`\s*\|\s*`(#[0-9A-Fa-f]{6})`\s*\|/);
  if (colorRow) current.colors[colorRow[1]] = colorRow[2].toUpperCase();

  if (/^```/.test(line)) {
    mode = mode === null ? 'open' : null;
    continue;
  }
  if (mode === 'open') {
    // 行ごとの塗り分け（RLE）
    const rle = line.match(/^(\d{4})\s+(.+)$/);
    if (rle && /\d+-\d+:/.test(rle[2])) {
      const y = Number(rle[1]);
      for (const token of rle[2].trim().split(/\s+/)) {
        const m = token.match(/^(\d+)-(\d+):([A-Z])$/);
        if (m) pushCell(current.runs, y, Number(m[1]), Number(m[2]), m[3]);
      }
      current.format = 'runs';
      continue;
    }
  }
}

// 文字グリッド（見出し2行＋行頭4桁）は別パスで拾う
let gridPart = null;
let gridXStart = 0;
let gridWidth = 0;
for (let index = 0; index < lines.length; index += 1) {
  const line = lines[index];
  const heading = line.match(/^### 3\.(\d+)\s+(.*)$/);
  if (heading) {
    const label = heading[2].trim();
    const id = IDS[label] ?? null;
    gridPart = parts.find((part) => part.id === id) ?? null;
    gridXStart = 0;
    gridWidth = 0;
    continue;
  }
  if (!gridPart) continue;
  // 見出し2行（"     0000000000111111111122" / "     0123456789012345678901"）
  const header = line.match(/^ {5}(\d{10,})$/);
  if (header && gridWidth === 0) {
    const tens = header[1];
    const units = (lines[index + 1] ?? '').match(/^ {5}(\d{10,})$/);
    if (units && units[1].length === tens.length) {
      // 見出しは下2桁だけのことがある（x=177 → "77"）。bbox 原点を基準に補正する
      const hint = Number(tens[0]) * 10 + Number(units[1][0]);
      const base = gridPart.x ?? 0;
      gridXStart = base + (hint - (base % 100));
      if (gridXStart > base + 1) gridXStart -= 100;
      gridWidth = tens.length;
      index += 1;
      continue;
    }
  }
  const row = line.match(/^(\d{4})\s+([.A-Z]+)\s*$/);
  if (row && gridWidth > 0 && row[2].length <= gridWidth) {
    const y = Number(row[1]);
    const cells = row[2];
    for (let offset = 0; offset < cells.length; offset += 1) {
      const ch = cells[offset];
      if (ch === '.') continue;
      pushCell(gridPart.runs, y, gridXStart + offset, gridXStart + offset, ch);
    }
    gridPart.format = 'grid';
  }
}

// 出力
const out = parts
  .filter((part) => Object.keys(part.runs).length || part.id === 'weatherSunny')
  .map((part) => {
    const colors = Object.entries(part.colors)
      .map(([key, value]) => `${key}:'${value}'`)
      .join(',');
    const runs = Object.entries(part.runs)
      .map(([ch, rows]) => `${ch}:${JSON.stringify(rows)}`)
      .join(',');
    return `  ${part.id}: { name: '${part.name}', x: ${part.x}, y: ${part.y}, w: ${part.w}, h: ${part.h}, colors: {${colors}}, runs: {${runs}} },`;
  })
  .join('\n');

const module = `/**
 * 部屋セット（room-set-01.md v1）のドット絵データ。
 * **tools/parse-room-set.mjs が仕様書から生成**（手で編集しない）。
 *
 * 座標はすべてドット（264×176・1ドット=2px）。runs は「行ごとの連続区間」:
 *   runs.B = [[y, x1, x2], ...]  → y 行の x1..x2（両端含む）を B の色で塗る
 */
export const ROOM_DOTS = Object.freeze({ width: 264, height: 176, scale: 2 });
export const GLASS = Object.freeze({ x: 93, y: 5, w: 78, h: 50 });

export const ROOM_PARTS = Object.freeze({
${out}
});
`;

const target = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../data/room-set.js');
await writeFile(target, module, 'utf8');

const summary = parts.map((part) => `${part.id}:${part.w}x${part.h}@${part.x},${part.y}(${Object.keys(part.runs).join('')})`);
console.log(`wrote ${target}`);
console.log(summary.join('\n'));

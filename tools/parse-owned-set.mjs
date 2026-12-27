/**
 * `bowl-ball-spec-01.md`（ごはんばち・ボールの設計仕様 v1）を読み、
 * `data/owned-set.js` を生成する開発用スクリプト（dist には含まない）。
 *
 *   node tools/parse-owned-set.mjs art/bowl-ball-spec-01.md
 *
 * 仕様のグリッドは shop-spec-01.md と同じ書式:
 *   - 見出し2行が x の10の位／1の位（行頭に5スペース）
 *   - 行頭4桁が y、そのあとが1文字1ドット
 *   - セル内の置き位置は見出し直後の「セル内オフセット **(x, y)**」
 * 座標は「各点の占有セルの左上が (0,0)」。runs は**バウンディングボックスの左上を
 * 原点に直した**連続区間で書き出す（描く側は dots.x/dots.y を足すだけ）。
 *
 * 接地影（仕様 §2.3・`#EBC59A`・セル最下段 y=21）は**スプライトに含める**。
 * 影の範囲は仕様の2点に共通する規則（アートの左右から2ドット内側・幅 w-4）で作る。
 * そのため描画側は `shadow: false` を見て、自動の影を引かない。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const input = process.argv[2] ?? 'art/bowl-ball-spec-01.md';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = await readFile(path.resolve(ROOT, input), 'utf8');
const lines = text.split(/\r?\n/);

/** 1ドット=2px・1マス=22ドット */
const CELL_DOTS = 22;
/** 接地影の色（既存家具と同じ） */
const SHADOW = '#EBC59A';

const items = [];
let current = null;
let mode = null;

function pushCell(store, y, x1, x2, ch) {
  if (!store[ch]) store[ch] = [];
  const rows = store[ch];
  const last = rows[rows.length - 1];
  if (last && last[0] === y && last[2] + 1 === x1) last[2] = x2;
  else rows.push([y, x1, x2]);
}

for (let index = 0; index < lines.length; index += 1) {
  const line = lines[index];
  const heading = line.match(/^###\s+[\d.]+\s+(.*?)\s+—\s+`([a-z-]+)`/);
  if (heading) {
    current = {
      id: heading[2],
      label: heading[1].trim(),
      cellW: 1,
      cellH: 1,
      offsetX: 0,
      offsetY: 0,
      dotW: 0,
      dotH: 0,
      colors: {},
      cells: [],
      gridW: 0,
      gridX: 0,
    };
    items.push(current);
    mode = null;
    continue;
  }
  if (!current) continue;

  // - 16×10ドット = **32×20px** / 1×1マス（22×22ドット）内、セル内オフセット **(3, 11)** / 色数 **4**
  const size = line.match(/^\s*-\s*(\d+)×(\d+)ドット/);
  if (size) {
    current.dotW = Number(size[1]);
    current.dotH = Number(size[2]);
  }
  const cell = line.match(/(\d+)×(\d+)マス/);
  if (cell) {
    current.cellW = Number(cell[1]);
    current.cellH = Number(cell[2]);
  }
  const offset = line.match(/セル内オフセット\s*\*\*\((\d+),\s*(\d+)\)\*\*/);
  if (offset) {
    current.offsetX = Number(offset[1]);
    current.offsetY = Number(offset[2]);
  }
  const colorRow = line.match(/^\|\s*`([A-Z])`\s*\|\s*`(#[0-9A-Fa-f]{6})`\s*\|/);
  if (colorRow) current.colors[colorRow[1]] = colorRow[2].toUpperCase();

  if (/^```/.test(line)) {
    mode = mode === null ? 'grid' : null;
    continue;
  }
  if (mode !== 'grid') continue;

  const header = line.match(/^ {5}(\d{10,})$/);
  if (header && !current.gridW) {
    const units = (lines[index + 1] ?? '').match(/^ {5}(\d{10,})$/);
    current.gridW = header[1].length;
    current.gridX = Number(header[1][0]) * 10 + (units ? Number(units[1][0]) : 0);
    index += 1; // 次の行（1の位）は読み飛ばす
    continue;
  }
  const row = line.match(/^(\d{4}) (.+?)\s*$/);
  if (row && current.gridW) {
    const y = Number(row[1]);
    for (let offsetX = 0; offsetX < row[2].length; offsetX += 1) {
      const ch = row[2][offsetX];
      if (ch === '.' || ch === ' ') continue;
      current.cells.push([offsetX + current.gridX, y, ch]);
    }
  }
}

/** バウンディングボックス→原点そろえの runs に変換する */
function normalize(item) {
  if (!item.cells.length) throw new Error(`${item.id}: グリッドが空`);
  const xs = item.cells.map(([x]) => x);
  const ys = item.cells.map(([, y]) => y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const runs = {};
  const sorted = [...item.cells].sort((a, b) => (a[1] - b[1]) || (a[0] - b[0]));
  for (const [x, y, ch] of sorted) pushCell(runs, y - minY, x - minX, x - minX, ch);

  // 仕様 §2.3 の接地影（セル最下段）。スプライトに含めるので `shadow: false` で描画側の自動影を止める
  const shadowY = CELL_DOTS - 1 - (item.offsetY + minY);
  if (maxY + item.offsetY < CELL_DOTS - 1) {
    runs.S = [[shadowY, 2, maxX - minX - 2]];
    item.colors.S = SHADOW;
  }

  return {
    ...item,
    dots: { x: item.offsetX + minX, y: item.offsetY + minY, w: maxX - minX + 1, h: maxY - minY + 1 },
    runs,
  };
}

const out = items.map(normalize);
const problems = [];
for (const item of out) {
  if (item.dots.w !== item.dotW || item.dots.h !== item.dotH) {
    problems.push(`${item.id}: 実寸 ${item.dotW}×${item.dotH} とグリッド ${item.dots.w}×${item.dots.h} が違う`);
  }
  if (item.dots.x + item.dots.w > item.cellW * CELL_DOTS || item.dots.y + item.dots.h > item.cellH * CELL_DOTS) {
    problems.push(`${item.id}: 占有セルからはみ出す`);
  }
  const colors = Object.keys(item.runs).filter((ch) => ch !== 'S');
  if (colors.length > 5) problems.push(`${item.id}: 色数が5を超える (${colors.length})`);
  for (const ch of colors) if (!item.colors[ch]) problems.push(`${item.id}: 色が未定義 ${ch}`);
}

const body = out.map((item) => {
  const colors = Object.entries(item.colors).map(([k, v]) => `${k}:'${v}'`).join(',');
  const runs = Object.entries(item.runs).map(([ch, rows]) => `${ch}:${JSON.stringify(rows)}`).join(',');
  const dots = `{x:${item.dots.x},y:${item.dots.y},w:${item.dots.w},h:${item.dots.h}}`;
  return `  '${item.id}': { name: '${item.label}', category: 'toy', layer: 'floor', cellW: ${item.cellW}, cellH: ${item.cellH}, tile: false, price: null, shadow: false, colors: {${colors}}, dots: ${dots}, runs: {${runs}} },`;
}).join('\n');

const module = `/**
 * 所持品（ごはんばち・ボール）のドット絵データ（art/bowl-ball-spec-01.md v1）。
 * **tools/parse-owned-set.mjs が仕様書から生成**（手で編集しない）。
 *
 * 座標はすべてドット（1マス = 22ドット = 44px・1ドット = 2px）。
 * runs は「行ごとの連続区間」で、**点のバウンディングボックス左上が原点**:
 *   runs.B = [[y, x1, x2], ...]  → (x1..x2, y) を B の色で塗る
 * 占有セル内の位置は \`dots\`（x/y はセル左上からのドット数）。
 * 接地影（S = #EBC59A）はスプライト内包なので、描画側は自動の影を引かない（\`shadow: false\`）。
 */
export const OWNED_ART = Object.freeze({
${body}
});
`;

const target = path.join(ROOT, 'data/owned-set.js');
await writeFile(target, module, 'utf8');
console.log(`wrote ${target} (${out.length} items)`);
console.log(out.map((item) => `${item.id}:${item.category}/${item.layer}/${item.cellW}x${item.cellH}/${item.dots.w}x${item.dots.h}@${item.dots.x},${item.dots.y}`).join('\n'));
if (problems.length) {
  console.error(`NG:\n${problems.join('\n')}`);
  process.exitCode = 1;
}

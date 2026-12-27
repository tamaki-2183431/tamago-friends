/**
 * `shop-spec-01.md`（アートディレクターのショップ設計仕様 v1）を読み、
 * `data/shop-set.js` を生成する開発用スクリプト（dist には含めない）。
 *
 *   node tools/parse-shop-set.mjs art/shop-spec-01.md
 *
 * 仕様のグリッド:
 *   - 見出し2行が x の10の位／1の位（行頭に5スペース）
 *   - 行頭4桁が y、そのあとが1文字1ドット
 * 座標は「各点の占有セルの左上が (0,0)」。runs は**バウンディングボックスの左上を
 * 原点に直した**連続区間で書き出す（描く側は dots.x/dots.y を足すだけ）。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const input = process.argv[2] ?? 'art/shop-spec-01.md';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const text = await readFile(path.resolve(ROOT, input), 'utf8');
const lines = text.split(/\r?\n/);

/** 仕様のカテゴリ表記 → 実装のカテゴリID（data/shop.js の CATEGORIES と揃える） */
const CATEGORY = {
  すわる: 'sit',
  おく: 'store',
  ねる: 'sleep',
  かざる: 'decorate',
  みどり: 'green',
  じゅうたん: 'rug',
  かべとゆか: 'surface',
};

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
  const heading = line.match(/^### 2\.(\d+)\s+(.*?)\s+—\s+`([a-z-]+)`/);
  if (heading) {
    current = {
      id: heading[3],
      label: heading[2],
      category: null,
      layer: null,
      cellW: 0,
      cellH: 0,
      tile: false,
      price: 0,
      dotW: 0,
      dotH: 0,
      colors: {},
      cells: [],
    };
    items.push(current);
    mode = null;
    continue;
  }
  if (!current) continue;

  const meta = line.match(/^- (.+?)\s*\/\s*(床置き|壁掛け|じゅうたん|かべ|ゆか)\s*\/\s*(\d+)×(\d+)マス（(\d+)×(\d+)ドット）\s*\/\s*(\d+)コイン/);
  if (meta) {
    current.category = CATEGORY[meta[1].trim()] ?? meta[1].trim();
    current.layer = meta[2];
    current.cellW = Number(meta[3]);
    current.cellH = Number(meta[4]);
    current.price = Number(meta[7]);
  }
  // タイル（1行だけの表記）
  const tileMeta = line.match(/^- (.+?)\s*\/\s*(壁掛け|じゅうたん|かべ|ゆか)\s*\/\s*(\d+)×(\d+)ドットタイル\s*\/\s*(\d+)コイン/);
  if (tileMeta) {
    current.category = CATEGORY[tileMeta[1].trim()] ?? tileMeta[1].trim();
    current.layer = tileMeta[2];
    current.tile = true;
    current.cellW = 1;
    current.cellH = 1;
    current.price = Number(tileMeta[5]);
  }
  const size = line.match(/実寸 \*\*(\d+)×(\d+)ドット/);
  if (size) {
    current.dotW = Number(size[1]);
    current.dotH = Number(size[2]);
  }
  const colorRow = line.match(/^\|\s*`([A-Z])`\s*\|\s*`(#[0-9A-Fa-f]{6})`\s*\|/);
  if (colorRow) current.colors[colorRow[1]] = colorRow[2].toUpperCase();

  if (/^```/.test(line)) {
    mode = mode === null ? 'grid' : null;
    continue;
  }
  if (mode === 'grid') {
    // 行ごとの塗り分け（`0049 93-170:C 99-110:O`）形式も混在している
    const rle = line.match(/^(\d{4}) (.+)$/);
    if (rle && /\d+-\d+:[A-Z]/.test(rle[2])) {
      const y = Number(rle[1]);
      for (const token of rle[2].trim().split(/\s+/)) {
        const m = token.match(/^(\d+)-(\d+):([A-Z])$/);
        if (!m) continue;
        for (let x = Number(m[1]); x <= Number(m[2]); x += 1) current.cells.push([x, y, m[3]]);
      }
      continue;
    }
    const header = line.match(/^ {5}(\d{10,})$/);
    if (header && !current.gridW) {
      const units = (lines[index + 1] ?? '').match(/^ {5}(\d{10,})$/);
      current.gridW = header[1].length;
      current.gridX = units ? Number(header[1][0]) * 10 + Number(units[1][0]) : 0;
      index += 1; // 次の行（1の位）は読み飛ばす
      continue;
    }
    const row = line.match(/^(\d{4}) (.+?)\s*$/);
    if (row && current.gridW) {
      const y = Number(row[1]);
      for (let offset = 0; offset < row[2].length; offset += 1) {
        const ch = row[2][offset];
        if (ch === '.' || ch === ' ') continue;
        current.cells.push([offset + (current.gridX ?? 0), y, ch]);
      }
    }
  }
}

/** バウンディングボックス→原点そろえの runs に変換する */
function normalize(item) {
  const xs = item.cells.map(([x]) => x);
  const ys = item.cells.map(([, y]) => y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  const maxX = Math.max(...xs);
  const maxY = Math.max(...ys);
  const runs = {};
  const sorted = [...item.cells].sort((a, b) => (a[1] - b[1]) || (a[0] - b[0]));
  for (const [x, y, ch] of sorted) pushCell(runs, y - minY, x - minX, x - minX, ch);
  return {
    ...item,
    dots: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 },
    runs,
  };
}

const out = items.map(normalize);
const problems = [];
for (const item of out) {
  if (item.tile) {
    if (item.dots.w !== 22 || item.dots.h !== 22) problems.push(`${item.id}: タイルが22×22でない ${item.dots.w}×${item.dots.h}`);
  } else if (item.dots.w !== item.dotW || item.dots.h !== item.dotH) {
    problems.push(`${item.id}: 実寸 ${item.dotW}×${item.dotH} とグリッド ${item.dots.w}×${item.dots.h} が違う`);
  }
  if (item.dots.x + item.dots.w > item.cellW * 22 || item.dots.y + item.dots.h > item.cellH * 22) {
    problems.push(`${item.id}: 占有セルからはみ出す`);
  }
  const colors = Object.keys(item.runs);
  for (const ch of colors) if (!item.colors[ch]) problems.push(`${item.id}: 色が未定義 ${ch}`);
}

const body = out.map((item) => {
  const colors = Object.entries(item.colors).map(([k, v]) => `${k}:'${v}'`).join(',');
  const runs = Object.entries(item.runs).map(([ch, rows]) => `${ch}:${JSON.stringify(rows)}`).join(',');
  const dots = `{x:${item.dots.x},y:${item.dots.y},w:${item.dots.w},h:${item.dots.h}}`;
  return `  '${item.id}': { name: '${item.label}', category: '${item.category}', layer: '${item.layer}', cellW: ${item.cellW}, cellH: ${item.cellH}, tile: ${item.tile}, price: ${item.price}, colors: {${colors}}, dots: ${dots}, runs: {${runs}} },`;
}).join('\n');

const module = `/**
 * ショップ商品のドット絵データ（art/shop-spec-01.md v1）。
 * **tools/parse-shop-set.mjs が仕様書から生成**（手で編集しない）。
 *
 * 座標はすべてドット（1マス = 22ドット = 44px・1ドット = 2px）。
 * runs は「行ごとの連続区間」で、**点のバウンディングボックス左上が原点**:
 *   runs.B = [[y, x1, x2], ...]  → (x1..x2, y) を B の色で塗る
 * 占有セル内の位置は \`dots\`（x/y はセル左上からのドット数）。
 */
export const SHOP_ART = Object.freeze({
${body}
});

/** 22×22 のタイル（壁紙・床）だけを取り出す */
export const SHOP_TILES = Object.freeze(
  Object.fromEntries(Object.entries(SHOP_ART).filter(([, art]) => art.tile))
);
`;

const target = path.join(ROOT, 'data/shop-set.js');
await writeFile(target, module, 'utf8');
console.log(`wrote ${target} (${out.length} items)`);
console.log(out.map((item) => `${item.id}:${item.category}/${item.layer}/${item.cellW}x${item.cellH}/${item.price}/${item.dots.w}x${item.dots.h}@${item.dots.x},${item.dots.y}`).join('\n'));
if (problems.length) {
  console.error(`NG:\n${problems.join('\n')}`);
  process.exitCode = 1;
}

/**
 * 掛け時計（22ドット版）を基準画像 `art/room-day-02.png` から作り直し、
 * `data/room-set.js` の `clock` 部品だけを差し替える開発用スクリプト（dist には含めない）。
 *
 *   node tools/make-clock.mjs
 *
 * 仕様（room-set §3.21a）:
 *   文字盤 22ドット・目盛り半径 7.8・長針 7ドット・短針 5ドット
 * 基準画像の時計は x352..395 / y2..45 px（2px = 1ドット → x176..197 / y1..22）。
 * 針は画像から**取り除いて**部品に入れない（針は毎分 js/ui/room-art.js が別レイヤーで描く）。
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng } from './png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const png = decodePng(await readFile(path.join(ROOT, 'art/room-day-02.png')));
const hex = (r, g, b) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
const pixel = (x, y) => {
  const index = (y * png.width + x) * 3;
  return hex(png.data[index], png.data[index + 1], png.data[index + 2]);
};

const ORIGIN = { px: 352, py: 2, dots: 22, dotX: 176, dotY: 1 };
const PALETTE = { '#B97E8F': 'O', '#FAC2CF': 'P', '#FFFDF6': 'W', '#C28F60': 'C' };

// 1) 2×2 ブロックの多数決で 22×22 のドットへ落とす
const grid = [];
for (let y = 0; y < ORIGIN.dots; y += 1) {
  const row = [];
  for (let x = 0; x < ORIGIN.dots; x += 1) {
    const counts = new Map();
    for (const dy of [0, 1]) {
      for (const dx of [0, 1]) {
        const color = pixel(ORIGIN.px + x * 2 + dx, ORIGIN.py + y * 2 + dy);
        counts.set(color, (counts.get(color) ?? 0) + 1);
      }
    }
    const [color] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
    row.push(PALETTE[color] ?? '.');
  }
  grid.push(row);
}

// 2) 針（画像に写っている時刻の針）を消す。中心付近の C セルだけを落とし、目盛り（半径7.8）は残す
const CENTER = { x: 11, y: 11 };
const TICK_RADIUS = 7.0;
let removed = 0;
for (let y = 0; y < ORIGIN.dots; y += 1) {
  for (let x = 0; x < ORIGIN.dots; x += 1) {
    if (grid[y][x] !== 'C') continue;
    if (Math.hypot(x - CENTER.x, y - CENTER.y) < TICK_RADIUS) {
      // 針の下は文字盤（W）。透明にすると壁紙が透けて穴が空く
      grid[y][x] = 'W';
      removed += 1;
    }
  }
}

// 3) 部屋の絶対座標の runs に直す
const runs = {};
for (let y = 0; y < ORIGIN.dots; y += 1) {
  let start = null;
  for (let x = 0; x <= ORIGIN.dots; x += 1) {
    const ch = x < ORIGIN.dots ? grid[y][x] : '.';
    // 連続区間は「同じ記号が続く間」だけ（色が変わったら区間を切る）
    if (ch !== '.' && start !== null && grid[y][start] === ch) continue;
    if (ch !== '.' && start === null) {
      start = x;
      continue;
    }
    if (ch !== '.') {
      // 記号が変わった: 直前までの区間を確定して、ここから新しい区間
      const previousKey = grid[y][start];
      const row = ORIGIN.dotY + y;
      if (!runs[previousKey]) runs[previousKey] = [];
      runs[previousKey].push([row, ORIGIN.dotX + start, ORIGIN.dotX + x - 1]);
      start = x;
      continue;
    }
    if (start === null) continue;
    const key = grid[y][start];
    const row = ORIGIN.dotY + y;
    if (!runs[key]) runs[key] = [];
    runs[key].push([row, ORIGIN.dotX + start, ORIGIN.dotX + x - 1]);
    start = null;
  }
}

const colors = { O: '#B97E8F', P: '#FAC2CF', W: '#FFFDF6', C: '#C28F60' };
const runsText = Object.entries(runs)
  .map(([ch, rows]) => `${ch}:${JSON.stringify(rows)}`)
  .join(',');
const line = `  clock: { name: '掛け時計', x: ${ORIGIN.dotX}, y: ${ORIGIN.dotY}, w: ${ORIGIN.dots}, h: ${ORIGIN.dots}, colors: {O:'#B97E8F',P:'#FAC2CF',W:'#FFFDF6',C:'#C28F60'}, runs: {${runsText}} },`;

const file = path.join(ROOT, 'data/room-set.js');
const source = await readFile(file, 'utf8');
const pattern = /^ {2}clock: \{.*\},$/m;
if (!pattern.test(source)) throw new Error('data/room-set.js の clock 行が見つからない');
const next = source.replace(pattern, line);
await writeFile(file, next, 'utf8');

// 4) 検算（仕様の数値）
const widths = Object.values(runs).flat().map(([, x1, x2]) => x2 - x1 + 1);
console.log(JSON.stringify({
  file,
  size: `${ORIGIN.dots}×${ORIGIN.dots}`,
  dotOrigin: [ORIGIN.dotX, ORIGIN.dotY],
  removedHandCells: removed,
  colors: Object.keys(colors).length,
  usedColors: Object.keys(runs),
  totalDots: widths.reduce((sum, v) => sum + v, 0),
}, null, 2));

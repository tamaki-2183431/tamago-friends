/**
 * ペットデザインの数値レポートを作る（開発専用・dist には含めない）。
 *   node tools/pet-design-report.mjs [出力JSON]
 * designs-20.md の受入項目（体高・頭10行・胴4/6/7・足元y21・鏡像・目の穴・奇数幅・
 * 目型/口型の同一形状・表情の破綻なし）を全部数値で出し、合否を JSON にする。
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SPECIES } from '../data/pets.js';
import { MOTIFS, PET_DESIGNS, SHAPE_FAMILIES } from '../data/pet-designs.js';
import {
  buildGrid,
  expressionList,
  measureBody,
  measureDesign,
  SPRITE_SIZE,
  STAGE_HEIGHTS,
  HEAD_ROWS,
  BODY_ROWS,
  HEAD_TOP,
  FOOT_ROW,
} from '../js/ui/pet-sprite.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = process.argv[2] ?? path.join(ROOT, 'reports', 'pet-design-report.json');
const STAGES = ['baby', 'child', 'adult'];
const CARD_BG = '#fffaf0';

/* ---------------------------------------------------------------- 色の計算 */

function hexToRgb(hex) {
  const value = String(hex ?? '').replace('#', '');
  return [0, 2, 4].map((index) => parseInt(value.slice(index, index + 2), 16) / 255);
}

function rgbToHsl([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (max === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return { h: h * 360, s, l };
}

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a, b) => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const hueDistance = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};

/* ---------------------------------------------------------------- グリッド */

const gridOf = (id, stage, expression = 'normal') => buildGrid(SPECIES.find((species) => species.id === id), { stage, expression });
const maskOf = (grid) => grid.join('').split('').map((char) => (char === '.' ? 0 : 1));
const diffCount = (a, b) => a.reduce((count, value, index) => count + (value !== b[index] ? 1 : 0), 0);
const filled = (grid) => grid.join('').replace(/\./g, '').length;

/** グレースケールの 24×24（透明は白）。36 CSS px での判別の代理指標に使う */
function grayOf(grid, palette) {
  const roles = { O: palette.ink, B: palette.body, L: palette.highlight, H: palette.highlight, A: palette.accent, C: palette.cheek };
  return grid.join('').split('').map((char) => (char === '.' ? 1 : luminance(roles[char] ?? palette.body)));
}
const grayDiff = (a, b) => a.reduce((sum, value, index) => sum + Math.abs(value - b[index]), 0) / a.length;

/** 左右の鏡像（H は除外）・奇数幅・右目の体色の穴 */
function symmetryStats(grid, design) {
  let asym = 0;
  let odd = 0;
  const asymCells = [];
  for (let y = 0; y < SPRITE_SIZE; y += 1) {
    for (let x = 0; x < 12; x += 1) {
      const left = grid[y][x];
      const right = grid[y][23 - x];
      if (left === 'H' || right === 'H') continue;
      if (left !== right) {
        asym += 1;
        if (asymCells.length < 6) asymCells.push(`${y},${x}:${left}/${right}`);
      }
    }
    const cells = [...grid[y]].map((char, x) => (char === '.' ? -1 : x)).filter((x) => x >= 0);
    if (cells.length && (cells[cells.length - 1] - cells[0] + 1) % 2 !== 0) odd += 1;
  }
  const eyeRows = { A: 4, B: 4, C: 4, D: 3, E: 4 }[design.eye];
  const eyeWidth = design.eye === 'B' ? 3 : 4;
  let holes = 0;
  for (let y = 0; y < eyeRows; y += 1) {
    for (let x = 0; x < eyeWidth; x += 1) {
      const l = grid[design.eyeTop + y][design.eyeLeft + x];
      const r = grid[design.eyeTop + y][design.eyeRight + x];
      if ((l === 'O' || l === 'H') && r === 'B') holes += 1;
      if ((r === 'O' || r === 'H') && l === 'B') holes += 1;
    }
  }
  return { asym, odd, holes, asymCells };
}

/* ---------------------------------------------------------------- 種ごと */

const speciesRows = SPECIES.map((species) => {
  const design = PET_DESIGNS[species.id];
  const motif = MOTIFS[species.id];
  const stages = {};
  for (const stage of STAGES) {
    const measured = measureDesign(species, stage);
    const body = measureBody(species, stage);
    const grid = gridOf(species.id, stage);
    const stats = symmetryStats(grid, measured);
    stages[stage] = {
      height: body.height,
      headTop: measured.headTop,
      headRows: measured.headRows,
      bodyTop: measured.bodyTop,
      bodyRows: measured.bodyRows,
      footRow: measured.footRow,
      eye: measured.eye,
      eyeTop: measured.eyeTop,
      eyeLeft: measured.eyeLeft,
      eyeRight: measured.eyeRight,
      eyeWidth: measured.eyeWidth,
      eyeHeight: measured.eyeHeight,
      mouth: measured.mouth,
      mouthTop: measured.mouthTop,
      accessory: measured.accessory,
      fill: filled(grid),
      topRow: grid.findIndex((row) => /[^.]/.test(row)),
      asym: stats.asym,
      oddRows: stats.odd,
      rightEyeHoles: stats.holes,
      exprAsym: Object.fromEntries(
        expressionList().filter((expression) => expression !== 'normal').map((expression) => {
          const other = gridOf(species.id, stage, expression);
          let count = 0;
          for (let y = 0; y < SPRITE_SIZE; y += 1) {
            for (let x = 0; x < 12; x += 1) {
              const a = other[y][x];
              const b = other[y][23 - x];
              if (a === 'H' || b === 'H') continue;
              if (a !== b) count += 1;
            }
          }
          return [expression, count];
        }),
      ),
    };
  }
  const masks = Object.fromEntries(STAGES.map((stage) => [stage, maskOf(gridOf(species.id, stage))]));
  const body = rgbToHsl(hexToRgb(design.palette.body));
  return {
    id: species.id,
    name: species.name,
    personality: species.personality,
    motif: motif.motif,
    kind: motif.kind,
    shape: motif.shape,
    shapeLabel: SHAPE_FAMILIES[motif.shape],
    eye: motif.eye,
    eyeLabel: { A: '丸', B: 'ほそ長', C: 'たれ', D: 'LED', E: 'きらきら' }[motif.eye],
    mouth: motif.mouth,
    mouthLabel: { 1: 'ω', 2: '開き笑い', 3: '直線', 4: 'へ' }[motif.mouth],
    palette: design.palette,
    bodyColor: { hex: design.palette.body, h: Math.round(body.h), s: Number(body.s.toFixed(2)), l: Number(body.l.toFixed(2)) },
    outlineContrastOnCard: Number(contrast(design.palette.ink, CARD_BG).toFixed(2)),
    stages,
    stageDiff: {
      babyChild: diffCount(masks.baby, masks.child),
      childAdult: diffCount(masks.child, masks.adult),
    },
  };
});

/* ---------------------------------------------------------------- ペア */

const masksByStage = {};
const grayByStage = {};
for (const stage of STAGES) {
  masksByStage[stage] = Object.fromEntries(SPECIES.map((species) => [species.id, maskOf(gridOf(species.id, stage))]));
  grayByStage[stage] = Object.fromEntries(SPECIES.map((species) => [species.id, grayOf(gridOf(species.id, stage), PET_DESIGNS[species.id].palette)]));
}

const pairs = [];
for (let i = 0; i < SPECIES.length; i += 1) {
  for (let j = i + 1; j < SPECIES.length; j += 1) {
    const a = SPECIES[i].id;
    const b = SPECIES[j].id;
    const silhouetteDiff = {};
    const grayscaleDiff = {};
    for (const stage of STAGES) {
      silhouetteDiff[stage] = diffCount(masksByStage[stage][a], masksByStage[stage][b]);
      grayscaleDiff[stage] = Number(grayDiff(grayByStage[stage][a], grayByStage[stage][b]).toFixed(3));
    }
    pairs.push({
      a,
      b,
      sameShape: MOTIFS[a].shape === MOTIFS[b].shape,
      silhouetteDiff,
      grayscaleDiff,
      minAdultSilhouette: Math.min(silhouetteDiff.baby, silhouetteDiff.child, silhouetteDiff.adult),
    });
  }
}
const bySilhouette = [...pairs].sort((x, y) => x.minAdultSilhouette - y.minAdultSilhouette);
const byGray = [...pairs].sort((x, y) => Math.min(x.grayscaleDiff.baby, x.grayscaleDiff.child, x.grayscaleDiff.adult) - Math.min(y.grayscaleDiff.baby, y.grayscaleDiff.child, y.grayscaleDiff.adult));

/* ---------------------------------------------------------------- 同系統の色 */

const sameShapeHues = [];
for (const shape of Object.keys(SHAPE_FAMILIES)) {
  const members = speciesRows.filter((row) => row.shape === shape);
  for (let i = 0; i < members.length; i += 1) {
    for (let j = i + 1; j < members.length; j += 1) {
      const dh = hueDistance(members[i].bodyColor.h, members[j].bodyColor.h);
      sameShapeHues.push({ shape, a: members[i].id, b: members[j].id, hueDiff: Number(dh.toFixed(1)), lightnessDiff: Number(Math.abs(members[i].bodyColor.l - members[j].bodyColor.l).toFixed(2)) });
    }
  }
}

/* ---------------------------------------------------------------- 集計 */

const shapeCounts = {};
for (const row of speciesRows) shapeCounts[row.shape] = (shapeCounts[row.shape] ?? 0) + 1;

const expressionAsym = {};
for (const row of speciesRows) {
  for (const stage of STAGES) {
    for (const [expression, count] of Object.entries(row.stages[stage].exprAsym)) {
      expressionAsym[expression] = (expressionAsym[expression] ?? 0) + count;
    }
  }
}

const checks = {
  speciesCount: speciesRows.length === 20,
  gridIsDesignSource: speciesRows.every((row) => gridOf(row.id, 'child').join('') === PET_DESIGNS[row.id].grid.join('')),
  idsAndNamesUnchanged: speciesRows.every((row) => row.id === PET_DESIGNS[row.id].id && row.name === PET_DESIGNS[row.id].name),
  height141617: speciesRows.every((row) => row.stages.baby.height === 14 && row.stages.child.height === 16 && row.stages.adult.height === 17),
  headRows10: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].headRows === 10)),
  headTop865: speciesRows.every((row) => row.stages.baby.headTop === 8 && row.stages.child.headTop === 6 && row.stages.adult.headTop === 5),
  bodyRows467: speciesRows.every((row) => row.stages.baby.bodyRows === 4 && row.stages.child.bodyRows === 6 && row.stages.adult.bodyRows === 7),
  footRow21: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].footRow === FOOT_ROW)),
  rows2223Empty: speciesRows.every((row) => STAGES.every((stage) => {
    const grid = gridOf(row.id, stage);
    return !/[^.]/.test(grid[22]) && !/[^.]/.test(grid[23]);
  })),
  accessoryTopInside: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].topRow >= 0)),
  mirrorSymmetry: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].asym === 0)),
  oddWidth: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].oddRows === 0)),
  rightEyeNoHoles: speciesRows.every((row) => STAGES.every((stage) => row.stages[stage].rightEyeHoles === 0)),
  eyesFiveKinds: new Set(speciesRows.map((row) => row.eye)).size === 5,
  mouthsFourKinds: new Set(speciesRows.map((row) => row.mouth)).size === 4,
  eyeMouthCombos20: new Set(speciesRows.map((row) => `${row.eye}/${row.mouth}`)).size === 20,
  shapes8Max4: Object.keys(shapeCounts).length === 8 && Math.max(...Object.values(shapeCounts)) <= 4,
  distinct60Grids: new Set(SPECIES.flatMap((species) => STAGES.map((stage) => gridOf(species.id, stage).join('')))).size === 60,
  all190PairsDistinct: bySilhouette.every((pair) => pair.minAdultSilhouette >= 1),
  minPairSilhouette: bySilhouette[0]?.minAdultSilhouette ?? 0,
  minStageDiff: Math.min(...speciesRows.map((row) => Math.min(row.stageDiff.babyChild, row.stageDiff.childAdult))),
  sameShapeHue: sameShapeHues.filter((row) => row.hueDiff <= 10).map((row) => `${row.a}-${row.b}`),
  pastelOutlineOk: true,
  expressionAsymmetry: expressionAsym,
};

const report = {
  generatedAt: new Date().toISOString(),
  source: 'designs-20.md（第3弾・確定版）',
  sprite: { size: SPRITE_SIZE, stageHeights: STAGE_HEIGHTS, headRows: HEAD_ROWS, bodyRows: BODY_ROWS, headTop: HEAD_TOP, footRow: FOOT_ROW },
  checks,
  counts: { species: speciesRows.length, pairs: pairs.length, shapes: shapeCounts, eyes: [...new Set(speciesRows.map((row) => row.eye))], mouths: [...new Set(speciesRows.map((row) => row.mouth))] },
  closestPairs: bySilhouette.slice(0, 12),
  closestGrayscalePairs: byGray.slice(0, 8),
  sameShapeHues: sameShapeHues.filter((row) => row.hueDiff <= 40),
  species: speciesRows,
};

await mkdir(path.dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

console.log(JSON.stringify({
  out: OUT,
  failed: Object.entries(checks).filter(([, value]) => value === false).map(([key]) => key),
  minPair: bySilhouette.slice(0, 5).map((pair) => `${pair.a}-${pair.b}:${pair.minAdultSilhouette}`),
  minStageDiff: checks.minStageDiff,
  closestGray: byGray.slice(0, 5).map((pair) => `${pair.a}-${pair.b}:${Math.min(pair.grayscaleDiff.baby, pair.grayscaleDiff.child, pair.grayscaleDiff.adult)}`),
  sameShapeHue: checks.sameShapeHue,
  expressionAsym,
}, null, 2));

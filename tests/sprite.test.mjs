import test from 'node:test';
import assert from 'node:assert/strict';

import { SPECIES, findSpecies } from '../data/pets.js';
import { MOTIFS, PET_DESIGNS, SPECIES_INTROS, STAGE_IDS, SHAPE_FAMILIES, EYE_TYPES, MOUTH_TYPES } from '../data/pet-designs.js';
import {
  buildGrid,
  drawPet,
  expressionList,
  measureBody,
  measureDesign,
  resolveDesign,
  speciesIntro,
  SPRITE_SIZE,
  STAGE_HEIGHTS,
  HEAD_ROWS,
  BODY_ROWS,
  HEAD_TOP,
  FOOT_ROW,
} from '../js/ui/pet-sprite.js';

const CHARS = /^[.OBLHAC]{24}$/;
const STAGES = ['baby', 'child', 'adult'];

/** designs-20.md §2 の目型（左目）。20体で同一形状であることを固定する */
const EYE_PATTERNS = {
  A: ['.OO.', 'OHOO', 'OOOO', '.OO.'],
  B: ['OOO', 'OHO', 'OOO', 'OOO'],
  C: ['OOOO', 'OHOO', 'OOOO', '.OO.'],
  D: ['.OO.', 'OHHO', '.OO.'],
  E: ['OHHO', 'OHHO', 'OOOO', 'OOHO'],
};
/** designs-20.md §3 の口型（左端 x=10） */
const MOUTH_PATTERNS = {
  1: ['O..O', '.OO.'],
  2: ['OCCO', 'OOOO'],
  3: ['OOOO'],
  4: ['.OO.', 'O..O'],
};

const gridOf = (speciesId, stage = 'child', expression = 'normal', blink = false) =>
  buildGrid(findSpecies(speciesId), { stage, expression, blink });

const mask = (grid) => grid.join('').split('').map((char) => (char === '.' ? 0 : 1));
const diffCount = (a, b) => a.reduce((count, value, index) => count + (value !== b[index] ? 1 : 0), 0);
const topRow = (grid) => grid.findIndex((row) => row.replace(/\./g, '').length > 0);
const bottomRow = (grid) => {
  for (let y = grid.length - 1; y >= 0; y -= 1) if (grid[y].replace(/\./g, '').length) return y;
  return -1;
};
const filled = (grid) => grid.join('').replace(/\./g, '').length;

/* 色（同系統の色相チェック用） */
function hexToRgb(hex) {
  const value = hex.replace('#', '');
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
const hueDistance = (a, b) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

test('ドット絵: 20種×3段階すべてが 24×24 のグリッドになる', () => {
  assert.equal(SPECIES.length, 20);
  assert.equal(SPRITE_SIZE, 24);
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const grid = buildGrid(species, { stage });
      assert.equal(grid.length, 24, `${species.id}/${stage} の行数`);
      for (const row of grid) {
        assert.equal(row.length, 24, `${species.id}/${stage} の列数`);
        assert.match(row, CHARS, `${species.id}/${stage} に不明な文字がある: ${row}`);
      }
      assert.ok(filled(grid) > 90, `${species.id}/${stage} の塗りが少なすぎる: ${filled(grid)}`);
    }
  }
});

test('ドット絵: 同じ種・段階なら同じグリッド（再現性）', () => {
  const a = buildGrid(findSpecies('neko'), { stage: 'child' });
  const b = buildGrid(findSpecies('neko'), { stage: 'child' });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, buildGrid(findSpecies('ryu'), { stage: 'child' }));
});

test('設計データ: 20種すべて final・種IDと表示名が現状のまま・5色そろう', () => {
  assert.equal(Object.keys(PET_DESIGNS).length, SPECIES.length);
  const names = { mochi: 'モチモチ', poko: 'ポコ', muni: 'ムニ', shiro: 'シロ', kuri: 'クリ', mizu: 'ミズ', hane: 'ハネ', mame: 'マメ', tono: 'トノ', suna: 'スナ', hoshi: 'ホシ', kumo: 'クモ', momiji: 'モミジ', yuki: 'ユキ', kaze: 'カゼ', tori: 'トリ', neko: 'ネコ', inu: 'イヌ', usagi: 'ウサギ', ryu: 'リュウ' };
  for (const species of SPECIES) {
    const design = resolveDesign(species);
    assert.equal(design.status, 'final', `${species.id} が final ではない`);
    assert.equal(PET_DESIGNS[species.id]?.status, 'final', `${species.id} が PET_DESIGNS に無い（暫定のまま）`);
    assert.equal(design.provisional, undefined, `${species.id} が暫定デザイン`);
    // 保存キー（petId）を変えない: 種IDと表示名は不変
    assert.equal(design.id, species.id, `${species.id} の種IDが変わっている`);
    assert.equal(design.name, species.name, `${species.id} の表示名が変わっている`);
    assert.equal(species.name, names[species.id], `${species.id} の表示名`);
    // 5色（O/B/L(H)/A/C）
    for (const key of ['ink', 'body', 'highlight', 'accent', 'cheek']) {
      assert.match(design.palette[key] ?? '', /^#[0-9a-f]{6}$/i, `${species.id} の ${key}`);
    }
    assert.equal(design.grid.length, 24, `${species.id} のグリッド行数`);
    for (const row of design.grid) assert.match(row, CHARS, `${species.id} のグリッドに不明な文字: ${row}`);
  }
});

test('設計データ: こども段階のグリッドが designs-20.md のグリッドと一字一句同じ', () => {
  // buildGrid（実装）が設計データをそのまま使っていることの固定。
  // 表情 normal・こども段階で、データの文字列と完全一致する。
  for (const species of SPECIES) {
    const design = PET_DESIGNS[species.id];
    assert.deepEqual(buildGrid(species, { stage: 'child' }), design.grid, `${species.id}: こどものグリッドが設計データと違う`);
    assert.deepEqual(buildGrid(species, { stage: 'child', expression: 'normal', blink: false }), design.grid, `${species.id}: normal の再現`);
  }
});

test('段階: 体高14/16/17・頭10行固定・胴4/6/7行・足元y21・y22-23は空', () => {
  assert.deepEqual(STAGE_HEIGHTS, { baby: 14, child: 16, adult: 17 });
  assert.equal(HEAD_ROWS, 10);
  assert.deepEqual(BODY_ROWS, { baby: 4, child: 6, adult: 7 });
  assert.deepEqual(HEAD_TOP, { baby: 8, child: 6, adult: 5 });
  assert.equal(FOOT_ROW, 21);
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const body = measureBody(species, stage);
      assert.equal(body.height, STAGE_HEIGHTS[stage], `${species.id}/${stage} の体高`);
      assert.equal(body.bottom, FOOT_ROW, `${species.id}/${stage} の足元`);
      assert.equal(body.top, HEAD_TOP[stage], `${species.id}/${stage} の頭の上端`);
      assert.equal(body.bodyTop, HEAD_TOP[stage] + HEAD_ROWS, `${species.id}/${stage} の胴の上端`);
      assert.equal(body.bodyRows, BODY_ROWS[stage], `${species.id}/${stage} の胴の行数`);
      const design = measureDesign(species, stage);
      assert.equal(design.headRows, 10, `${species.id}/${stage} の頭の行数`);
      const grid = buildGrid(species, { stage });
      assert.equal(bottomRow(grid), FOOT_ROW, `${species.id}/${stage} の最下段`);
      assert.ok(topRow(grid) >= 0, `${species.id}/${stage} が枠の上にはみ出す`);
      assert.equal(grid[22].replace(/\./g, ''), '', `${species.id}/${stage} の y22`);
      assert.equal(grid[23].replace(/\./g, ''), '', `${species.id}/${stage} の y23`);
    }
  }
});

test('段階: 付属物の上端が全段階で y0 以上・段階で伸びる', () => {
  for (const species of SPECIES) {
    const tops = STAGES.map((stage) => topRow(buildGrid(species, { stage })));
    for (const top of tops) assert.ok(top >= 0 && top < 24, `${species.id}: 付属物が枠の外`);
    assert.ok(tops[2] <= tops[0], `${species.id}: おとなの上端がベビーより下（伸びていない）: ${tops.join(',')}`);
  }
  // designs-20.md §4 で本数が明示され、こどもグリッドと一致する2種
  for (const [id, heights] of [['usagi', [3, 4, 5]], ['ryu', [2, 3, 3]]]) {
    const species = findSpecies(id);
    const actual = STAGES.map((stage) => measureDesign(species, stage).accessory?.height);
    assert.deepEqual(actual, heights, `${id} の付属物の高さ`);
  }
});

test('段階: 全20種で隣接段階のシルエットが変わり、おとなの塗りが増える', () => {
  let minStage = Infinity;
  let worst = '';
  for (const species of SPECIES) {
    const baby = mask(gridOf(species.id, 'baby'));
    const child = mask(gridOf(species.id, 'child'));
    const adult = mask(gridOf(species.id, 'adult'));
    const d1 = diffCount(baby, child);
    const d2 = diffCount(child, adult);
    if (Math.min(d1, d2) < minStage) {
      minStage = Math.min(d1, d2);
      worst = `${species.id}:${d1}/${d2}`;
    }
    assert.ok(d1 >= 10, `${species.id}: ベビーとこどもの差 ${d1}`);
    assert.ok(d2 >= 10, `${species.id}: こどもとおとなの差 ${d2}`);
    assert.ok(filled(gridOf(species.id, 'adult')) > filled(gridOf(species.id, 'baby')), `${species.id}: おとなの塗りが増えていない`);
  }
  // 実測の最小は kumo 14（頭10行固定のため段階差は胴の行数差に出る）
  assert.ok(minStage >= 14, `最小の段階差が ${minStage}（${worst}）`);
});

test('判別性: 20種×3段階の60グリッドがすべて異なる', () => {
  const signatures = new Set();
  for (const species of SPECIES) for (const stage of STAGES) signatures.add(buildGrid(species, { stage }).join(''));
  assert.equal(signatures.size, 60);
});

test('判別性: おとな同士の全190ペアが別シルエット（最小差は記録）', () => {
  const masks = Object.fromEntries(SPECIES.map((species) => [species.id, mask(gridOf(species.id, 'adult'))]));
  let pairs = 0;
  let min = Infinity;
  let worst = '';
  for (let i = 0; i < SPECIES.length; i += 1) {
    for (let j = i + 1; j < SPECIES.length; j += 1) {
      const a = SPECIES[i].id;
      const b = SPECIES[j].id;
      const diff = diffCount(masks[a], masks[b]);
      pairs += 1;
      if (diff < min) {
        min = diff;
        worst = `${a}-${b}`;
      }
      assert.ok(diff >= 1, `${a} と ${b} が同じシルエット`);
    }
  }
  assert.equal(pairs, 190);
  // 実測の最小は 8ドット（poko-shiro など）。色と顔で分ける設計なので 1 以上を固定し、実測値はレポートに出す
  assert.ok(min >= 8, `最小ペア: ${worst} ${min}`);
});

test('左右対称: 20種×3段階の全行が鏡像一致（H は除外）・奇数幅0', () => {
  let asym = 0;
  let odd = 0;
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const grid = buildGrid(species, { stage });
      for (let y = 0; y < SPRITE_SIZE; y += 1) {
        for (let x = 0; x < 12; x += 1) {
          const left = grid[y][x];
          const right = grid[y][23 - x];
          if (left === 'H' || right === 'H') continue;
          if (left !== right) asym += 1;
        }
        const cells = [...grid[y]].map((char, x) => (char === '.' ? -1 : x)).filter((x) => x >= 0);
        if (cells.length && (cells[cells.length - 1] - cells[0] + 1) % 2 !== 0) odd += 1;
      }
    }
  }
  assert.equal(asym, 0, `左右非対称のセル: ${asym}`);
  assert.equal(odd, 0, `奇数幅の行: ${odd}`);
});

test('目: A〜E が20体×3段階で同一形状・右目に体色の穴0', () => {
  const seen = new Set();
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const grid = buildGrid(species, { stage });
      const design = measureDesign(species, stage);
      const pattern = EYE_PATTERNS[design.eye];
      seen.add(design.eye);
      for (const left of [design.eyeLeft, design.eyeRight]) {
        for (let y = 0; y < pattern.length; y += 1) {
          for (let x = 0; x < pattern[y].length; x += 1) {
            const want = pattern[y][x];
            const got = grid[design.eyeTop + y][left + x];
            if (want === '.') assert.ok(got !== 'O' && got !== 'H', `${species.id}/${stage}: 目の外側に線が出ている (${x},${y})`);
            else assert.equal(got, want, `${species.id}/${stage}: 目型${design.eye} の形が違う (${x},${y})`);
          }
        }
      }
      // 右目: 左目にある O/H が体色 B に置き換わっていない（体色の穴0）
      let holes = 0;
      for (let y = 0; y < pattern.length; y += 1) {
        for (let x = 0; x < pattern[y].length; x += 1) {
          const l = grid[design.eyeTop + y][design.eyeLeft + x];
          const r = grid[design.eyeTop + y][design.eyeRight + x];
          if ((l === 'O' || l === 'H') && r === 'B') holes += 1;
          if ((r === 'O' || r === 'H') && l === 'B') holes += 1;
        }
      }
      assert.equal(holes, 0, `${species.id}/${stage}: 右目の体色の穴 ${holes}`);
    }
  }
  assert.deepEqual([...seen].sort(), ['A', 'B', 'C', 'D', 'E']);
});

test('目: ハイライトが輪郭（シルエット）に接しない', () => {
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const grid = buildGrid(species, { stage });
      for (let y = 0; y < SPRITE_SIZE; y += 1) {
        for (let x = 0; x < SPRITE_SIZE; x += 1) {
          if (grid[y][x] !== 'H') continue;
          const neighbors = [grid[y]?.[x - 1], grid[y]?.[x + 1], grid[y - 1]?.[x], grid[y + 1]?.[x]];
          assert.ok(!neighbors.includes('.'), `${species.id}/${stage}: ハイライトが枠に接している (${x},${y})`);
        }
      }
    }
  }
});

test('口: 1〜4 が20体×3段階で同一形状（左端 x=10 の4幅）', () => {
  const seen = new Set();
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const grid = buildGrid(species, { stage });
      const design = measureDesign(species, stage);
      const pattern = MOUTH_PATTERNS[design.mouth];
      seen.add(String(design.mouth));
      for (let y = 0; y < pattern.length; y += 1) {
        for (let x = 0; x < pattern[y].length; x += 1) {
          const want = pattern[y][x];
          if (want === '.') continue; // 下地（体・角型の首の線）を残す
          assert.equal(grid[design.mouthTop + y][10 + x], want, `${species.id}/${stage}: 口型${design.mouth} の形が違う`);
        }
      }
      // 目と口の間は体色1ドット（口の真上・中心2ドットに線を置かない。差し色のくちばし等は許容）
      const gapRow = grid[design.mouthTop - 1];
      assert.ok(!/O/.test(gapRow.slice(11, 13)), `${species.id}/${stage}: 目と口の間が体色でない`);
    }
  }
  assert.deepEqual([...seen].sort(), ['1', '2', '3', '4']);
});

test('表情: 6段階＋まばたきが 20種×3段階 すべてで壊れず、目と口のセルだけが変わる', () => {
  const expressions = expressionList();
  assert.equal(expressions.length, 6);
  for (const species of SPECIES) {
    for (const stage of STAGES) {
      const normal = buildGrid(species, { stage });
      const design = measureDesign(species, stage);
      const faceRows = new Set();
      for (let y = design.eyeTop; y < design.eyeTop + Math.max(design.eyeHeight, 4); y += 1) faceRows.add(y);
      for (let y = design.mouthTop; y < design.mouthTop + 2; y += 1) faceRows.add(y);
      let changed = 0;
      for (const expression of expressions) {
        const grid = buildGrid(species, { stage, expression });
        for (const row of grid) {
          assert.equal(row.length, 24);
          assert.match(row, CHARS, `${species.id}/${stage}/${expression} に不明な文字: ${row}`);
        }
        if (grid.join('') !== normal.join('')) changed += 1;
        if (expression === 'normal') continue;
        // 体・輪郭・ほっぺの位置は動かさない（顔の行の外は一切変わらない）
        for (let y = 0; y < 24; y += 1) {
          if (faceRows.has(y)) continue;
          assert.equal(grid[y], normal[y], `${species.id}/${stage}/${expression}: 顔の外の行 y${y} が変わった`);
        }
        // ほっぺ（C）は口の内側の色を除いて動かさない
        for (const y of faceRows) {
          for (let x = 0; x < 24; x += 1) {
            if (normal[y][x] !== 'C') continue;
            const inMouth = x >= 10 && x <= 13 && y >= design.mouthTop && y <= design.mouthTop + 1;
            if (inMouth) continue;
            assert.equal(grid[y][x], 'C', `${species.id}/${stage}/${expression}: ほっぺが消えた (${x},${y})`);
          }
        }
      }
      assert.ok(changed >= 5, `${species.id}/${stage}: 表情で絵が変わるのが ${changed} 種類だけ`);
      const blink = buildGrid(species, { stage, blink: true });
      assert.notDeepEqual(blink, normal, `${species.id}/${stage}: まばたきで目が変わらない`);
      for (let y = 0; y < 24; y += 1) {
        if (faceRows.has(y)) continue;
        assert.equal(blink[y], normal[y], `${species.id}/${stage}: まばたきで顔の外が変わった`);
      }
    }
  }
});

test('モチーフ: 20種すべてに割当があり、8系統を使い、同一系統は最大4種', () => {
  assert.equal(Object.keys(MOTIFS).length, 20);
  const counts = {};
  for (const species of SPECIES) {
    const motif = MOTIFS[species.id];
    assert.ok(motif, `${species.id} のモチーフ割当がない`);
    counts[motif.shape] = (counts[motif.shape] ?? 0) + 1;
    assert.equal(PET_DESIGNS[species.id].shape, motif.shape, `${species.id} の系統が割当と違う`);
    assert.equal(PET_DESIGNS[species.id].face.eye, motif.eye, `${species.id} の目型が割当と違う`);
    assert.equal(PET_DESIGNS[species.id].face.mouth, motif.mouth, `${species.id} の口型が割当と違う`);
  }
  assert.deepEqual(Object.keys(counts).sort(), Object.keys(SHAPE_FAMILIES).sort());
  assert.ok(Math.max(...Object.values(counts)) <= 4, `同一系統が多い: ${JSON.stringify(counts)}`);
});

test('同系統の色相: ΔH≤10 のペアは S4 のイヌ–ウサギだけ（designs-20.md §6⑥）', () => {
  const close = [];
  for (const [shape, label] of Object.entries(SHAPE_FAMILIES)) {
    const members = SPECIES.filter((species) => MOTIFS[species.id].shape === shape);
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = rgbToHsl(hexToRgb(PET_DESIGNS[members[i].id].palette.body)).h;
        const b = rgbToHsl(hexToRgb(PET_DESIGNS[members[j].id].palette.body)).h;
        const dh = hueDistance(a, b);
        if (dh <= 10) close.push(`${members[i].id}-${members[j].id}:${dh.toFixed(0)} ${label}`);
      }
    }
  }
  assert.equal(close.length, 1, `ΔH≤10 のペア: ${close.join(', ')}`);
  assert.ok(close[0].startsWith('inu-usagi'), `ΔH≤10 のペア: ${close.join(', ')}`);
});

test('目型・口型の組合せ: 20種が20通り（重複なし）', () => {
  const combos = new Set();
  for (const species of SPECIES) {
    const design = PET_DESIGNS[species.id];
    combos.add(`${design.face.eye}/${design.face.mouth}`);
  }
  assert.equal(combos.size, 20);
  assert.equal(Object.keys(EYE_TYPES).length, 5);
  assert.equal(Object.keys(MOUTH_TYPES).length, 4);
});

test('1行紹介: 20種すべてに文言があり、詳細で使える', () => {
  for (const species of SPECIES) {
    assert.ok(SPECIES_INTROS[species.id], `${species.id} の紹介文がない`);
    const text = speciesIntro(species);
    assert.ok(text.length >= 8, `${species.id} の紹介文が短い`);
    assert.ok(!text.includes('\n'), `${species.id} の紹介文が複数行`);
  }
});

test('ドット絵: 既存 shape データからも描ける（暫定フォールバックの経路は残す）', () => {
  const round = buildGrid({ id: 'a', shape: { body: 'round', ears: 'none', tail: 'none', pattern: 'none' }, palette: {} });
  const wide = buildGrid({ id: 'b', shape: { body: 'wide', ears: 'none', tail: 'none', pattern: 'none' }, palette: {} });
  assert.equal(round.length, 24);
  assert.ok(filled(wide) > filled(round), 'wide の方が塗りが多い');
  assert.ok(wide[12].replace(/\./g, '').length > round[12].replace(/\./g, '').length, 'wide の方が横幅が広い');
  const withEars = buildGrid({ id: 'c', shape: { body: 'round', ears: 'pointy', tail: 'none', pattern: 'none' }, palette: {} });
  assert.ok(filled(withEars) > filled(round), '耳が描かれている');
  assert.notDeepEqual(withEars[5], round[5], '耳は頭の上の行に出る');
});

test('描画: drawPet が段階を受け取り、canvas に段階を記録する（整数倍スナップ）', () => {
  const canvas = {
    width: 0,
    height: 0,
    style: {},
    dataset: {},
    getContext: () => ({
      clearRect() {},
      fillRect() {},
      set fillStyle(value) {},
      set imageSmoothingEnabled(value) {},
    }),
  };
  const result = drawPet(canvas, findSpecies('mochi'), { expression: 'happy', size: 132, stage: 'adult' });
  const dpr = globalThis.devicePixelRatio || 1;
  const scale = Math.max(1, Math.floor((132 * dpr) / 24));
  assert.equal(result.dimension, 24 * scale);
  assert.equal(canvas.style.width, `${(24 * scale) / dpr}px`);
  assert.equal(canvas.dataset.stage, 'adult');
  assert.equal(canvas.dataset.species, 'mochi');
  assert.deepEqual(result.grid, buildGrid(findSpecies('mochi'), { stage: 'adult', expression: 'happy' }));
  assert.deepEqual(STAGE_IDS, ['baby', 'child', 'adult']);
});

test('描画: 画面のサイズ指定（44/132/42/150）で整数倍になる', () => {
  for (const size of [44, 132, 42, 150]) {
    for (const dpr of [1, 2, 3]) {
      const scale = Math.max(1, Math.floor((size * dpr) / 24));
      assert.ok(Number.isInteger(scale) && scale >= 1, `${size}@${dpr}`);
      assert.ok(scale * 24 <= size * dpr + 24, `${size}@${dpr} がはみ出す`);
    }
  }
});

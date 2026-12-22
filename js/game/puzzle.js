/**
 * 面積パズル（v96）の**ロジックだけ**。DOM / DB / 時刻に依存しない。
 * - 問題の数字は「絵画の順番 × ピース」で決める（乱数なし）→ 保存して再開しても同じ問題
 * - 計算式の選択肢は**すべて正しい**（どれを選んでも同じ面積になる）。
 *   複数の求め方から好きな方法を選ばせることが目的
 * - ヒントは3段階。最終的な答えは**決して表示しない**
 */
import { SPECIES } from '../../data/pets.js';
import {
  BOARD_COLS,
  BOARD_ROWS,
  L_POOL,
  LEVEL1_PLAN,
  LEVEL2_AT,
  LEVEL2_PLAN,
  MULTI_POOL,
  PIECES,
  RECT_POOL,
  SQUARE_SIDES,
  TRANSFORM_POOL,
  pick,
  repeatedAdditionHint,
} from '../../data/puzzle.js';

/** 盤面データの品質保証: 12ピースが 6×5=30こまを 重なり・すき間なしで敷き詰めること */
export function validateLayout() {
  const seen = new Set();
  for (const piece of PIECES) {
    for (const [x, y] of piece.cells) {
      const key = `${x},${y}`;
      if (x < 0 || y < 0 || x >= BOARD_COLS || y >= BOARD_ROWS || seen.has(key)) return { ok: false, cell: key };
      seen.add(key);
    }
  }
  return { ok: seen.size === BOARD_COLS * BOARD_ROWS, filled: seen.size };
}

/** 絵画の完成枚数 → レベル（3枚でレベル2＝平行四辺形の解放） */
export function levelForPaintingCount(count) {
  return count >= LEVEL2_AT ? 2 : 1;
}

/** レベルごとのピース構成（ピース番号 → 問題の種類） */
export function planFor(level) {
  return level >= 2 ? LEVEL2_PLAN : LEVEL1_PLAN;
}

/**
 * 出題する絵の順番: 育てているペット → 所有ペット → 未入手（data/pets.js の並び順）。
 * 未入手のペットは シルエットで だんだん姿を あらわす。
 */
export function puzzleOrder({ selectedId = null, ownedIds = [] } = {}) {
  const owned = new Set(ownedIds);
  const order = [];
  if (selectedId && SPECIES.some((s) => s.id === selectedId)) order.push(selectedId);
  for (const s of SPECIES) if (owned.has(s.id) && !order.includes(s.id)) order.push(s.id);
  for (const s of SPECIES) if (!order.includes(s.id)) order.push(s.id);
  return order;
}

/** 保存の入れ物（c_room.puzzle に入る） */
export function createPuzzleState() {
  return { v: 1, paintings: [], current: null, tutorialDone: false };
}

/** つぎに挑む絵画のペット（完成済みを飛ばす。全部完成なら null） */
export function nextSpeciesId(state, order) {
  for (const id of order) if (!state.paintings.includes(id)) return id;
  return null;
}

/* ------------------------------------------------------------ 問題づくり */

/** 1けた目安の「くり返しの たしざん」ヒント（data/puzzle.js の委譲） */

function partialHint(terms, op) {
  const parts = terms.map((t) => `${t.x} × ${t.y} ＝ ${t.x * t.y}`).join('・');
  const q = terms.map((t) => t.x * t.y).join(` ${op} `);
  return `${parts}。「${q}」を じぶんで けいさんしてみよう！`;
}

const SPLIT_HINTS = (terms, op) => (op === '－'
  ? [
    'おおきな ちょうほうけいと、てんせんの なかの おぎなう ぶぶんを みよう',
    'おおきな ちょうほうけいの めんせきから、おぎなった ぶぶんの めんせきを ひこう！',
    partialHint(terms, op),
  ]
  : [
    'いろの ちがう ちょうほうけいごとに、たて × よこで めんせきを もとめよう',
    'さきに それぞれの めんせきを もとめて、そのあと たそう！',
    partialHint(terms, op),
  ]);

function directMethod(x, y, rects, dashed = []) {
  return {
    id: 'direct',
    label: 'そのまま もとめる',
    terms: [{ x, y, color: 0 }],
    combine: null,
    paren: false,
    rects,
    dashed,
    hints: [
      'いろの ついた 2つの へんの ながさを みよう',
      'たての こまちぶんだけ、よこの ながさを ならえて かけると こまちぜんぶの かずになるよ',
      repeatedAdditionHint(x, y),
    ],
  };
}

/** 図形の面積（ピースの問題ごと・テストと UI で使う） */
export function questionArea(q) {
  const s = q.shape;
  if (q.kind === 'sq' || q.kind === 're') return s.w * s.h;
  if (q.kind === 'L') return s.w * s.h - s.cutW * s.cutH;
  if (q.kind === 'mu') return s.w * s.h - 2 * s.cutW * s.cutH;
  return q.transform.base * q.transform.height;
}

/**
 * ピース1ぶんの問題をつくる（絵画の順番・ピース・レベルで完全に決まる）。
 * shape は UI が図を描くためのセル単位のデータ。rects/dashed は cm単位の長方形（色分け用）。
 */
export function buildQuestion(paintingIndex, pieceIndex, level) {
  const kind = planFor(level)[pieceIndex] ?? 're';

  if (kind === 'sq') {
    const a = pick(SQUARE_SIDES, paintingIndex, pieceIndex);
    const m = directMethod(a, a, [{ x: 0, y: 0, w: a, h: a, color: 0 }]);
    return { pieceIndex, kind, shape: { w: a, h: a, cut: null, cutW: 0, cutH: 0 }, transform: null, methods: [m] };
  }

  if (kind === 're') {
    const [w, h] = pick(RECT_POOL, paintingIndex, pieceIndex);
    const m = directMethod(h, w, [{ x: 0, y: 0, w, h, color: 0 }]);
    return { pieceIndex, kind, shape: { w, h, cut: null, cutW: 0, cutH: 0 }, transform: null, methods: [m] };
  }

  if (kind === 'L') {
    const [w, h, cw, ch] = pick(L_POOL, paintingIndex, pieceIndex);
    const methods = [
      {
        id: 'fill', label: 'おぎなって もとめる',
        terms: [{ x: w, y: h, color: 0 }, { x: cw, y: ch, color: 1 }], combine: '－', paren: true,
        rects: [{ x: 0, y: 0, w, h, color: 0 }], dashed: [{ x: w - cw, y: h - ch, w: cw, h: ch, color: 1 }],
        hints: SPLIT_HINTS([{ x: w, y: h }, { x: cw, y: ch }], '－'),
      },
      {
        id: 'splitV', label: 'よこで わいて もとめる',
        terms: [{ x: w - cw, y: h, color: 0 }, { x: cw, y: h - ch, color: 1 }], combine: '＋', paren: true,
        rects: [{ x: 0, y: 0, w: w - cw, h, color: 0 }, { x: w - cw, y: 0, w: cw, h: h - ch, color: 1 }], dashed: [],
        hints: SPLIT_HINTS([{ x: w - cw, y: h }, { x: cw, y: h - ch }], '＋'),
      },
      {
        id: 'splitH', label: 'たてで わいて もとめる',
        terms: [{ x: w, y: h - ch, color: 0 }, { x: w - cw, y: ch, color: 1 }], combine: '＋', paren: true,
        rects: [{ x: 0, y: 0, w, h: h - ch, color: 0 }, { x: 0, y: h - ch, w: w - cw, h: ch, color: 1 }], dashed: [],
        hints: SPLIT_HINTS([{ x: w, y: h - ch }, { x: w - cw, y: ch }], '＋'),
      },
    ];
    return { pieceIndex, kind, shape: { w, h, cut: 'br', cutW: cw, cutH: ch }, transform: null, methods };
  }

  if (kind === 'mu') {
    const [w, h, cw, ch, cut] = pick(MULTI_POOL, paintingIndex, pieceIndex);
    const top = cut === 'top';
    const sideY = top ? ch : 0;
    const barY = top ? ch : 0;
    const methods = [
      {
        id: 'fill', label: 'おぎなって もとめる',
        terms: [{ x: w, y: h, color: 0 }, { x: cw, y: ch, color: 1 }, { x: cw, y: ch, color: 2 }],
        combine: '－', paren: true,
        rects: [{ x: 0, y: 0, w, h, color: 0 }],
        dashed: [{ x: 0, y: sideY === 0 ? h - ch : 0, w: cw, h: ch, color: 1 }, { x: w - cw, y: sideY === 0 ? h - ch : 0, w: cw, h: ch, color: 2 }],
        hints: [
          'おおきな ちょうほうけいと、てんせんの なかの おぎなう 2か所を みよう',
          'おおきな ちょうほうけいの めんせきから、おぎなった 2か所ぶんを ひこう！',
          partialHint([{ x: w, y: h }, { x: cw, y: ch }, { x: cw, y: ch }], '－'),
        ],
      },
      {
        id: 'splitV', label: 'よこに 3つに わいて もとめる',
        terms: [{ x: cw, y: h - ch, color: 0 }, { x: w - 2 * cw, y: h, color: 1 }, { x: cw, y: h - ch, color: 2 }],
        combine: '＋', paren: true,
        rects: top
          ? [{ x: 0, y: ch, w: cw, h: h - ch, color: 0 }, { x: cw, y: 0, w: w - 2 * cw, h, color: 1 }, { x: w - cw, y: ch, w: cw, h: h - ch, color: 2 }]
          : [{ x: 0, y: 0, w: cw, h: h - ch, color: 0 }, { x: cw, y: 0, w: w - 2 * cw, h, color: 1 }, { x: w - cw, y: 0, w: cw, h: h - ch, color: 2 }],
        dashed: [],
        hints: [
          'みっつの ちょうほうけいに わかれているよ',
          'それぞれの めんせきを もとめて、ぜんぶ たそう！',
          partialHint([{ x: cw, y: h - ch }, { x: w - 2 * cw, y: h }, { x: cw, y: h - ch }], '＋'),
        ],
      },
      {
        id: 'splitH', label: 'たてに わいて もとめる',
        terms: top
          ? [{ x: w - 2 * cw, y: ch, color: 0 }, { x: w, y: h - ch, color: 1 }]
          : [{ x: w, y: h - ch, color: 0 }, { x: w - 2 * cw, y: ch, color: 1 }],
        combine: '＋', paren: true,
        rects: top
          ? [{ x: cw, y: 0, w: w - 2 * cw, h: ch, color: 0 }, { x: 0, y: ch, w, h: h - ch, color: 1 }]
          : [{ x: 0, y: 0, w, h: h - ch, color: 0 }, { x: cw, y: h - ch, w: w - 2 * cw, h: ch, color: 1 }],
        dashed: [],
        hints: [
          'ふたつの ちょうほうけいに わかれているよ',
          'それぞれの めんせきを もとめて、そのあと たそう！',
          partialHint(top
            ? [{ x: w - 2 * cw, y: ch }, { x: w, y: h - ch }]
            : [{ x: w, y: h - ch }, { x: w - 2 * cw, y: ch }], '＋'),
        ],
      },
    ];
    return { pieceIndex, kind, shape: { w, h, cut, cutW: cw, cutH: ch }, transform: null, methods };
  }

  // 平行四辺形（レベル2）: まず変形あそび → そのあと ちょうほうけいとして けいさん
  const [base, height, shift] = pick(TRANSFORM_POOL, paintingIndex, pieceIndex);
  return {
    pieceIndex,
    kind: 'tr',
    shape: { w: base, h: height, cut: null, cutW: 0, cutH: 0 },
    transform: { base, height, shift },
    methods: [
      {
        id: 'direct', label: 'ちょうほうけいで もとめる',
        terms: [{ x: base, y: height, color: 0 }], combine: null, paren: false,
        rects: [{ x: 0, y: 0, w: base, h: height, color: 0 }], dashed: [],
        hints: [
          'へんけいして できた ちょうほうけいの、よこと たての ながさを みよう',
          'がたは かわっても めんせきは おなじ。よこ × たてで もとめられるよ',
          repeatedAdditionHint(base, height),
        ],
      },
    ],
  };
}

/**
 * 3択のこたえ（正解＋ひっかけ2つ）。**乱数なし**: 絵画とピースの順番で正解の位置と
 * ひっかけをきめる（保存して再開しても同じ選択肢）。ひっかけは ±1・±2 の「おしい」かず。
 */
export function answerChoices(area, paintingIndex, pieceIndex) {
  const candidates = [area + 1, area - 1, area + 2, area - 2, area + 3, area - 3];
  const wrong = [];
  for (const c of candidates) {
    if (c > 0 && c !== area && !wrong.includes(c)) wrong.push(c);
    if (wrong.length === 2) break;
  }
  const choices = [area, ...wrong];
  const slot = ((paintingIndex + pieceIndex) % choices.length + choices.length) % choices.length;
  [choices[0], choices[slot]] = [choices[slot], choices[0]];
  return choices;
}

/** 絵画1枚ぶんの12問（ピース番号順） */
export function questionsForPainting(paintingIndex, level) {
  return planFor(level).map((_, pieceIndex) => buildQuestion(paintingIndex, pieceIndex, level));
}

/* ------------------------------------------------------------ 保存される進行状態 */

export function solvePiece(state, pieceIndex) {
  const cur = state.current;
  if (!cur || cur.solved.includes(pieceIndex)) return state;
  return { ...state, current: { ...cur, solved: [...cur.solved, pieceIndex] } };
}

/** 不正解: 不正解回数 +1・ヒントを1段階開放（最大3・ペナルティなし） */
export function markWrong(state, pieceIndex) {
  const cur = state.current;
  if (!cur) return state;
  return {
    ...state,
    current: {
      ...cur,
      wrong: { ...cur.wrong, [pieceIndex]: (cur.wrong[pieceIndex] ?? 0) + 1 },
      hints: { ...cur.hints, [pieceIndex]: Math.min(3, (cur.hints[pieceIndex] ?? 0) + 1) },
    },
  };
}

/** 計算方法の変更（ヒントの開放段階は維持する） */
export function setMethod(state, pieceIndex, methodId) {
  const cur = state.current;
  if (!cur) return state;
  return { ...state, current: { ...cur, methods: { ...cur.methods, [pieceIndex]: methodId } } };
}

/** 変形完了の記録・やりなおし（やりなおしで不正解回数はふえない） */
export function setTransformDone(state, pieceIndex, done = true) {
  const cur = state.current;
  if (!cur) return state;
  const transforms = { ...cur.transforms };
  if (done) transforms[pieceIndex] = true;
  else delete transforms[pieceIndex];
  return { ...state, current: { ...cur, transforms } };
}

/** チュートリアル Seen */
export function markTutorialDone(state) {
  return { ...state, tutorialDone: true };
}

/** 絵画の完成（同じペットの絵画は二重に数えない） */
export function completePainting(state, speciesId) {
  if (state.paintings.includes(speciesId)) return { state, granted: false };
  return {
    state: { ...state, paintings: [...state.paintings, speciesId], current: null },
    granted: true,
  };
}

/* ------------------------------------------------------------ 平行四辺形の変形（図形データ） */

/**
 * 平行四辺形（左に寄った底辺・右上にずれた上辺）を、左端の直角三角形を切り取って
 * みぎへ動かすと ちょうほうけいになる形。すべてのデータはこの形に限定する。
 * 戻り値は viewBox 単位（1cm = 1）の座標。
 */
export function parallelogram({ base, height, shift }) {
  const b = Math.round(Number(base));
  const h = Math.round(Number(height));
  const s = Math.round(Number(shift));
  if (!(b > 0 && h > 0 && s > 0 && s < b)) return null;
  return {
    base: b,
    height: h,
    shift: s,
    area: b * h,
    vertices: [[0, 0], [b, 0], [b + s, h], [s, h]],
    cutLine: [[s, 0], [s, h]],
    triangle: [[0, 0], [s, 0], [s, h]],
    target: [[b, 0], [b + s, 0], [b + s, h]],
    targetOffset: [b, 0],
    rect: { x: s, y: 0, w: b, h },
  };
}

/** 吸着判定（viewBox 単位。正しい位置の近くで さくしょん） */
export function isSnapPosition(dx, dy, base) {
  return Math.abs(dx - base) <= 0.35 && Math.abs(dy) <= 0.35;
}

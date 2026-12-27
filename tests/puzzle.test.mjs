import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PIECES, BOARD_COLS, BOARD_ROWS, LEVEL2_AT, PAINTING_ITEMS } from '../data/puzzle.js';
import { SPECIES } from '../data/pets.js';
import {
  validateLayout,
  levelForPaintingCount,
  planFor,
  buildQuestion,
  questionsForPainting,
  questionArea,
  puzzleOrder,
  nextSpeciesId,
  createPuzzleState,
  solvePiece,
  markWrong,
  setMethod,
  setTransformDone,
  completePainting,
  parallelogram,
  isSnapPosition,
} from '../js/game/puzzle.js';

/** 選択した計算方法の式を、こどもの計算順に素直になぞった値 */
function methodValue(m) {
  const vals = m.terms.map((t) => t.x * t.y);
  if (m.combine === '＋') return vals.reduce((a, b) => a + b, 0);
  if (m.combine === '－') return vals.reduce((a, b) => a - b);
  return vals[0];
}

test('v96 盤面: 12ピースが 6×5 を重なり・すき間なく敷き詰める', () => {
  assert.equal(PIECES.length, 12);
  const check = validateLayout();
  assert.deepEqual(check, { ok: true, filled: BOARD_COLS * BOARD_ROWS });
});

test('v96 問題データ: どの計算方法でも同じ面積・式と図形が一致（絵画6枚ぶん全検査）', () => {
  for (let paintingIndex = 0; paintingIndex < 6; paintingIndex += 1) {
    for (const level of [1, 2]) {
      for (const q of questionsForPainting(paintingIndex, level)) {
        const area = questionArea(q);
        assert.ok(area > 0, `area > 0: ${paintingIndex}/${q.pieceIndex}/${q.kind}`);
        assert.ok(q.methods.length >= 1, '計算方法が少なくとも1つ');
        for (const m of q.methods) {
          assert.equal(methodValue(m), area, `${q.kind}#${q.pieceIndex} method=${m.id}`);
          assert.equal(m.hints.length, 3, 'ヒントは3段階');
          for (const hint of m.hints) {
            assert.ok(hint.length > 0, 'ヒントが空');
            assert.ok(!hint.includes(String(area)), `ヒントに最終的な答え(${area})が出ていない: ${hint}`);
          }
        }
        // 選択肢の中に、たし算・ひき算を間違える構成（0個の項など）がない
        for (const m of q.methods) assert.ok(m.terms.length >= 1);
      }
    }
  }
});

test('v96 レベル: 絵画3枚で平行四辺形が解放（レベル1には出ない・レベル2でも基本は続く）', () => {
  assert.equal(levelForPaintingCount(0), 1);
  assert.equal(levelForPaintingCount(LEVEL2_AT - 1), 1);
  assert.equal(levelForPaintingCount(LEVEL2_AT), 2);
  assert.equal(planFor(1).filter((k) => k === 'tr').length, 0);
  assert.equal(planFor(2).filter((k) => k === 'tr').length, 2);
  assert.equal(planFor(1).length, 12);
  assert.equal(planFor(2).length, 12);
  assert.equal(planFor(1).filter((k) => k === 'sq').length, 3);
  assert.equal(planFor(1).filter((k) => k === 're').length, 4);
});

test('v96 平行四辺形: 切り取った三角形を右へ動かすと ちょうほうけいになる', () => {
  for (let paintingIndex = 0; paintingIndex < 6; paintingIndex += 1) {
    for (const q of questionsForPainting(paintingIndex, 2).filter((q) => q.kind === 'tr')) {
      const { base, height, shift } = q.transform;
      const geo = parallelogram(q.transform);
      assert.ok(geo, '変形データがつくれる');
      assert.equal(geo.area, base * height, '変形前の面積 = 底辺 × 高さ');
      assert.equal(geo.rect.w, base, '変形後の横 = 底辺');
      assert.equal(geo.rect.h, height, '変形後のたて = 高さ');
      assert.ok(shift > 0 && shift < base, 'ずらしは底辺より小さい正の整数');
      // 切り取った三角形と、うめるべき みぎの かく が ぞっちょう（同じ大きさ）
      const [ax1, ay1] = geo.triangle[0];
      const [ax2, ay2] = geo.triangle[1];
      const [bx1, by1] = geo.target[0];
      const [bx2, by2] = geo.target[1];
      assert.equal(ax2 - ax1, bx2 - bx1);
      assert.equal(ay2 - ay1, by2 - by1);
      // 面積が保存される（平行四辺形 = 変形後の長方形）
      assert.equal(methodValue(q.methods[0]), base * height);
    }
  }
  assert.equal(parallelogram({ base: 8, height: 4, shift: 8 }), null, 'ずらし=底辺は つくれない');
  assert.equal(parallelogram({ base: 8, height: 4, shift: 0 }), null, 'ずらし0は平行四辺形でない');
});

test('v96 吸着: 正しい位置の近くだけ くっつく', () => {
  assert.ok(isSnapPosition(8, 0, 8));
  assert.ok(isSnapPosition(7.8, 0.2, 8));
  assert.equal(isSnapPosition(7, 0, 8), false);
  assert.equal(isSnapPosition(8, 3, 8), false);
});

test('v96 出題順: 育てているペット → 所有 → 未入手。全部で20枚', () => {
  const all = SPECIES.map((s) => s.id);
  const order = puzzleOrder({ selectedId: 'mochi', ownedIds: ['poko', 'mochi'] });
  assert.equal(order[0], 'mochi');
  assert.equal(order[1], 'poko');
  assert.equal(order.length, SPECIES.length);
  assert.deepEqual([...order].sort(), [...all].sort(), '重複なし・もれなし');
  const unowned = order.filter((id) => !['mochi', 'poko'].includes(id));
  const ownedAll = SPECIES.filter((s) => ['poko', 'mochi'].includes(s.id)).map((s) => s.id);
  for (const id of unowned) assert.ok(!ownedAll.includes(id));
});

test('v96 進行状態: 保存 → 解答 → 再開のあいだに問題が変わらない', () => {
  const q1 = buildQuestion(2, 5, 2);
  const q2 = buildQuestion(2, 5, 2);
  assert.deepEqual(q1, q2);
});

test('v96 進行状態: 正解・不正解・ヒント・方法変更のすすみかた', () => {
  let state = { ...createPuzzleState(), current: { speciesId: 'mochi', solved: [], wrong: {}, hints: {}, methods: {}, transforms: {} } };
  state = solvePiece(state, 3);
  assert.deepEqual(state.current.solved, [3]);
  assert.equal(solvePiece(state, 3), state, '2回とくと すすすみは変わらない');
  let wrongState = markWrong(state, 3);
  assert.equal(wrongState.current.wrong[3], 1);
  assert.equal(wrongState.current.hints[3], 1);
  wrongState = markWrong(wrongState, 3);
  wrongState = markWrong(wrongState, 3);
  wrongState = markWrong(wrongState, 3);
  assert.equal(wrongState.current.hints[3], 3, 'ヒントは3段階まで');
  const switched = setMethod(wrongState, 3, 'fill');
  assert.equal(switched.current.methods[3], 'fill');
  assert.equal(switched.current.hints[3], 3, '方法を変えてもヒントの開放段階は維持');
  const transformed = setTransformDone(switched, 10);
  assert.equal(transformed.current.transforms[10], true);
  const undone = setTransformDone(transformed, 10, false);
  assert.equal(undone.current.transforms[10], undefined, '変形のやりなおしができる');
});

test('v96 完成: 絵画は二重に数えない・つぎの絵画が決まる', () => {
  let state = createPuzzleState();
  state = { ...state, current: { speciesId: 'mochi', solved: [], wrong: {}, hints: {}, methods: {}, transforms: {} } };
  const done = completePainting(state, 'mochi');
  assert.equal(done.granted, true);
  assert.deepEqual(done.state.paintings, ['mochi']);
  assert.equal(done.state.current, null);
  const again = completePainting(done.state, 'mochi');
  assert.equal(again.granted, false, '同じ絵画は二重付与されない');
  const order = puzzleOrder({ selectedId: 'mochi', ownedIds: ['mochi'] });
  assert.equal(nextSpeciesId(done.state, order), 'poko', '完成済みを飛ばして つぎへ');
});

test('v96 絵画アイテム: 20種ぶん・壁掛け・重複idなし', () => {
  assert.equal(PAINTING_ITEMS.length, SPECIES.length);
  const ids = new Set(PAINTING_ITEMS.map((i) => i.id));
  assert.equal(ids.size, SPECIES.length);
  for (const item of PAINTING_ITEMS) {
    assert.equal(item.layer, 'wall');
    assert.equal(item.category, 'decor');
    assert.ok(item.painting?.speciesId, 'speciesId を持つ');
    assert.equal(item.price, undefined, 'ショップでは買えない（商品でない）');
  }
});

import { answerChoices } from '../js/game/puzzle.js';

test('v99 3択: 正解を必ず1つ含む3択・乱数なしで同じ選択肢・正解の位置が回る', () => {
  for (const [pi, qi, area] of [[0, 0, 16], [2, 5, 30], [5, 11, 45]]) {
    const a = answerChoices(area, pi, qi);
    assert.equal(a.length, 3);
    assert.equal(new Set(a).size, 3, '重複なし');
    assert.ok(a.includes(area), '正解を含む');
    for (const v of a) assert.ok(v > 0, 'こたえは正の整数');
    assert.deepEqual(answerChoices(area, pi, qi), a, '乱数なしで同じ選択肢');
  }
  const spots = new Set();
  for (let pi = 0; pi < 6; pi += 1) for (let qi = 0; qi < 12; qi += 1) spots.add(answerChoices(24, pi, qi).indexOf(24));
  assert.ok(spots.has(0) && spots.has(1) && spots.has(2), '正解の位置が3か所に回る');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  POINTS_PER_HATCH,
  applyDelta,
  applyTotal,
  createState,
  crossedThresholds,
  summarize,
  sumPoints,
  validatePointsInput,
} from '../js/game/points.js';

const state = (total, hatchTokens = Math.floor(total / 1000), highWaterMark = total) =>
  createState({ total, highWaterMark, hatchTokens });

test('受け入れ条件1-a: 累計999 → +1 で孵化権1', () => {
  const result = applyDelta(state(999, 0, 999), 1);
  assert.equal(result.state.total, 1000);
  assert.equal(result.granted, 1);
  assert.equal(result.state.hatchTokens, 1);
  assert.equal(result.clamped, false);
});

test('受け入れ条件1-b: 2,500 → +600 で 3,100（合計3・新規1）', () => {
  const result = applyDelta(state(2500, 2), 600);
  assert.equal(result.state.total, 3100);
  // 2,500 は既に 2 個分。3,100 で 3 個目に到達するので、この入力での新規付与は 1。
  assert.equal(result.granted, 1);
  assert.equal(result.state.hatchTokens, 3);
});

test('受け入れ条件1-c: 1回の入力で複数の1,000点を跨ぐと跨いだ数だけ付与', () => {
  const result = applyDelta(state(100, 0, 100), 2600);
  assert.equal(result.state.total, 2700);
  assert.equal(result.granted, 2);
  assert.equal(result.state.hatchTokens, 2);

  const big = applyDelta(state(0, 0, 0), 3500);
  assert.equal(big.granted, 3);
  assert.equal(big.state.hatchTokens, 3);
});

test('余りは次へ繰り越す（999 + 1 + 1 で 1,001）', () => {
  let current = state(0, 0, 0);
  current = applyDelta(current, 999).state;
  assert.equal(summarize(current).nextHatchNeed, 1);
  current = applyDelta(current, 1).state;
  assert.equal(summarize(current).nextHatchNeed, 1000);
  assert.equal(summarize(current).remainder, 0);
  current = applyDelta(current, 1).state;
  assert.equal(current.total, 1001);
  assert.equal(summarize(current).nextHatchNeed, 999);
});

test('受け入れ条件2-a: 訂正で累計が下がっても孵化権は減らない', () => {
  const first = applyDelta(state(0, 0, 0), 1200);
  assert.equal(first.state.hatchTokens, 1);
  assert.equal(first.state.highWaterMark, 1200);

  const corrected = applyDelta(first.state, -500);
  assert.equal(corrected.state.total, 700);
  assert.equal(corrected.state.hatchTokens, 1);
  assert.equal(corrected.state.highWaterMark, 1200);
  assert.equal(corrected.granted, 0);
});

test('受け入れ条件2-b: 訂正後に再び跨いでも二重付与しない', () => {
  let current = applyDelta(state(0, 0, 0), 1200).state; // total 1200 / high 1200 / tokens 1
  current = applyDelta(current, -500).state; // total 700 / high 1200 / tokens 1
  current = applyDelta(current, 600).state; // total 1300 / high 1300 / tokens 1（1000 の再通過は付与なし）
  assert.equal(current.total, 1300);
  assert.equal(current.hatchTokens, 1);
  assert.equal(current.granted, undefined);

  const after = applyDelta(current, 700); // total 2000 → 2個目
  assert.equal(after.state.total, 2000);
  assert.equal(after.granted, 1);
  assert.equal(after.state.hatchTokens, 2);
});

test('applyTotal: 再計算値に合わせて最高到達点だけ更新する', () => {
  let current = applyDelta(state(0, 0, 0), 2100).state; // tokens 2
  current = applyTotal(current, 300).state; // 記録を削除して再計算
  assert.equal(current.total, 300);
  assert.equal(current.hatchTokens, 2);
  assert.equal(current.highWaterMark, 2100);

  current = applyTotal(current, 1500).state; // 再計算で 1,500（high は 2,100 のまま）
  assert.equal(current.total, 1500);
  assert.equal(current.hatchTokens, 2);

  const next = applyDelta(current, 700); // 2,200（2,000 は通過済みなので付与なし）
  assert.equal(next.state.total, 2200);
  assert.equal(next.granted, 0);
  assert.equal(next.state.hatchTokens, 2);

  const third = applyDelta(next.state, 800); // 3,000 → 3個目
  assert.equal(third.granted, 1);
  assert.equal(third.state.hatchTokens, 3);
});

test('累計は0未満にならない', () => {
  const result = applyDelta(state(100, 0, 100), -300);
  assert.equal(result.state.total, 0);
  assert.equal(result.clamped, true);
  assert.equal(result.state.hatchTokens, 0);
});

test('sumPoints: 論理削除を除いて合計する', () => {
  const records = [{ points: 80 }, { points: 20, deleted: true }, { points: 40 }, null];
  assert.equal(sumPoints(records), 120);
});

test('summarize: 進捗と次回までの残り', () => {
  const summary = summarize({ total: 1680, highWaterMark: 1680, hatchTokens: 1 });
  assert.equal(summary.remainder, 680);
  assert.equal(summary.nextHatchNeed, 320);
  assert.ok(Math.abs(summary.progress - 0.68) < 1e-9);
  assert.equal(summary.earnedHatches, 1);
});

test('crossedThresholds: 演出用に跨いだ1,000点を返す', () => {
  assert.deepEqual(crossedThresholds({ total: 2500, highWaterMark: 2500 }, 3100), [3000]);
  assert.deepEqual(crossedThresholds({ total: 0, highWaterMark: 0 }, 3500), [1000, 2000, 3000]);
  assert.deepEqual(crossedThresholds({ total: 900, highWaterMark: 900 }, 1000), [1000]);
});

test('入力チェック: 0〜100,000 の整数のみ', () => {
  assert.equal(validatePointsInput(85).ok, true);
  assert.equal(validatePointsInput('100').value, 100);
  // 0 点も記録できる（下限は 0）
  assert.equal(validatePointsInput(0).ok, true);
  assert.equal(validatePointsInput(0).value, 0);
  assert.equal(validatePointsInput('0').ok, true);
  // マイナス・小数・非数・上限超過は不可
  assert.equal(validatePointsInput(-5).ok, false);
  assert.equal(validatePointsInput(-1).ok, false);
  assert.equal(validatePointsInput(1.5).ok, false);
  assert.equal(validatePointsInput('abc').ok, false);
  assert.equal(validatePointsInput(100000).ok, true);
  assert.equal(validatePointsInput(100001).ok, false);
  assert.equal(POINTS_PER_HATCH, 1000);
});

test('0点を記録しても累計・孵化権は変わらない', () => {
  const before = applyDelta(state(0, 0, 0), 1000).state;
  const zero = applyDelta(before, 0);
  assert.equal(zero.state.total, 1000);
  assert.equal(zero.state.hatchTokens, 1);
  assert.equal(zero.granted, 0);
});

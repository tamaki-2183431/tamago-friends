import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMergeRun, dropMergeItem, stepMergeRun } from '../js/game/merge.js';
import { GAME_CONFIG } from '../data/games.js';
import { rewardFor } from '../js/game/games.js';

const config = GAME_CONFIG.merge;
const at = () => 1_000_000;
const size = { width: 300, height: 440 };
const seqRng = (values) => {
  let i = 0;
  return () => values[i++ % values.length];
};
const makeRun = (rngValues) => createMergeRun({ config, ...size, rng: seqRng(rngValues), now: at() });
const put = (run, level, x, y, extra = {}) => {
  const item = {
    id: run.nextId++,
    level,
    r: config.chain[level].radius,
    x, y,
    vx: 0, vy: 0,
    settled: true,
    vanished: false,
    ...extra,
  };
  run.items.push(item);
  return item;
};

test('たまごつみつみ: 初期状態（空・スコア0・次に落とす段は範囲内）', () => {
  const run = makeRun([0, 0.5, 0.99]);
  assert.equal(run.items.length, 0);
  assert.equal(run.score, 0);
  assert.equal(run.over, false);
  assert.ok(run.nextLevel >= 0 && run.nextLevel <= config.dropMaxLevel);
});

test('落とす: x はフィールド内に収まり、クールダウン中は落ちない', () => {
  const run = makeRun([0, 0]);
  const item = dropMergeItem(run, 5, at());
  assert.ok(item);
  assert.ok(item.x >= item.r, '左はみ出しを丸ごとクランプ');
  const again = dropMergeItem(run, 150, at() + 10);
  assert.equal(again, null, 'クールダウン中は落とせない');
  assert.ok(dropMergeItem(run, 150, at() + config.dropGapMs + 1), '時間が経てば落とせる');
});

test('合成: 同じ大きさが触れるとひと回り大きくなり、スコアが入る', () => {
  const run = makeRun([0]);
  put(run, 0, 100, 400);
  put(run, 0, 100 + config.chain[0].radius * 1.4, 400);
  stepMergeRun(run, 16, at());
  assert.equal(run.items.length, 1, '2つが1つに');
  assert.equal(run.items[0].level, 1);
  assert.equal(run.score, config.chain[1].score);
  assert.equal(run.merges, 1);
  assert.ok(run.events.some((e) => e.type === 'merge' && e.level === 1));
});

test('ちがう大きさは合成しない（重なりはほどける）', () => {
  const run = makeRun([0]);
  put(run, 0, 100, 400);
  put(run, 1, 100 + 20, 400);
  stepMergeRun(run, 16, at());
  assert.equal(run.items.length, 2);
  const [a, b] = run.items;
  assert.ok(Math.hypot(b.x - a.x, b.y - a.y) >= (a.r + b.r) * 0.98, '分離している');
});

test('最大同士の合体は消えてボーナス（チェーンの外を作らない）', () => {
  const run = makeRun([0]);
  const top = config.chain.length - 1;
  put(run, top, 150, 400);
  put(run, top, 150 + config.chain[top].radius * 1.6, 400);
  stepMergeRun(run, 16, at());
  assert.equal(run.items.length, 0, '最大同士は消える');
  assert.equal(run.score, config.chain[top].score);
  assert.ok(run.events.some((e) => e.type === 'bigmerge'));
});

test('あふれ: 触れた積み上げがラインを越え続けるとおわり、落ちている最中は数えない', () => {
  const run = makeRun([0]);
  // 落ちている最中（settled=false）はあふれ判定の外
  put(run, 6, 150, 60, { settled: false });
  stepMergeRun(run, 16, at());
  assert.equal(run.over, false, '落下中はカウントしない');
  // 触れた状態でライン越えが続くと warnMs 後におわり
  const item = put(run, 5, 60, 60, {});
  assert.ok(item.y - item.r < config.overflowY);
  stepMergeRun(run, 16, at());
  assert.equal(run.over, false, 'まず警告の猶予に入る');
  stepMergeRun(run, 16, at() + config.warnMs + 1);
  assert.equal(run.over, true);
  assert.ok(run.events.some((e) => e.type === 'over'));
});

test('あふれ: ラインより下に収まっているならおわりにならない', () => {
  const run = makeRun([0]);
  put(run, 0, 150, config.height - config.chain[0].radius);
  for (let i = 0; i < 10; i += 1) stepMergeRun(run, 16, at() + i * config.warnMs);
  assert.equal(run.over, false);
});

test('報酬: score に応じて rewards 表どおりのコイン', () => {
  assert.equal(rewardFor('merge', 0), 1);
  assert.equal(rewardFor('merge', 24), 1);
  assert.equal(rewardFor('merge', 25), 2);
  assert.equal(rewardFor('merge', 100), 4);
  assert.equal(rewardFor('merge', 150), 5);
  assert.equal(rewardFor('merge', 9999), 6);
});

import { scaledMergeConfig } from '../js/game/merge.js';

test('v89 つみつみ: 盤面の高さで卵の大きさを変え、積める個数を端末共通にする', () => {
  const ratios = [];
  for (const height of [500, 560, 700]) {
    const scaled = scaledMergeConfig(GAME_CONFIG.merge, height);
    const maxR = scaled.chain[scaled.chain.length - 1].radius;
    ratios.push((height - scaled.overflowY) / maxR);
  }
  for (const ratio of ratios) {
    assert(Math.abs(ratio - ratios[1]) < 0.01, `ratio differs: ${ratios.join(',')}`);
  }
});

test('v89 つみつみ: 基準高さでは元のconfigそのまま・極端な高さはクランプされる', () => {
  assert.equal(scaledMergeConfig(GAME_CONFIG.merge, 560), GAME_CONFIG.merge);
  const tall = scaledMergeConfig(GAME_CONFIG.merge, 1200);
  assert.equal(tall.chain[0].radius, 21);
  const small = scaledMergeConfig(GAME_CONFIG.merge, 200);
  assert.equal(small.chain[0].radius, 11.9);
});

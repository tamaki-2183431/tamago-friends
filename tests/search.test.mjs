import test from 'node:test';
import assert from 'node:assert/strict';

import { GAME_CONFIG, GAME_DAILY_CAP } from '../data/games.js';
import { createLedger } from '../js/game/coins.js';
import { applyGameResult, rewardFor } from '../js/game/games.js';
import {
  buildSearchPets,
  createSearchRun,
  currentSearchTarget,
  isBehindFurniture,
  petBox,
  pickSearchTargets,
  searchLocked,
  searchPetCount,
  searchScore,
  stepSearch,
  tapSearch,
} from '../js/game/search.js';

/**
 * v38 パスB 後半（ペットをさがせ！）の単体テスト。
 * エンジンは純関数（DOM も Date.now() も使わない）ので、時刻と乱数を渡して検証する。
 */
const at = (day = 2, hour = 12) => new Date(2026, 10, day, hour, 0, 0, 0).getTime();

/** 決まった値を順に返す rng */
const seq = (...values) => {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    return value;
  };
};

/** 毎回同じ値を返す rng */
const fixed = (value) => () => value;

const FURNITURE = [
  { left: 0, right: 120, top: 180, bottom: 280, hide: true },
  { left: 180, right: 260, top: 180, bottom: 280, hide: true },
];

const ownedPets = [
  { id: 'p1', name: 'モチ', speciesId: 'mochi', stage: 'child' },
  { id: 'p2', name: 'ポコ', speciesId: 'poko', stage: 'child' },
];

/* ------------------------------------------------------------ 報酬表 */

test('v38: さがせの報酬表（0=1／1=2／2=4／3=6）', () => {
  assert.equal(rewardFor('search', 0), 1);
  assert.equal(rewardFor('search', 1), 2);
  assert.equal(rewardFor('search', 2), 4);
  assert.equal(rewardFor('search', 3), 6);
  assert.equal(rewardFor('search', 4), 6, '表の最大を超えたら最後の段');
  assert.equal(rewardFor('search', -1), 1);
  assert.equal(rewardFor('search', Number.NaN), 1, 'NaN でも落ちない');
  assert.equal(rewardFor('search', '2'), 4, '文字列のスコア');
});

test('v38: さがせの調整値は data/games.js に集約（40秒・5〜8匹・3匹・0.8秒）', () => {
  const config = GAME_CONFIG.search;
  assert.equal(config.seconds, 40);
  assert.equal(config.petMin, 5);
  assert.equal(config.petMax, 8);
  assert.equal(config.targetCount, 3);
  assert.equal(config.penaltyMs, 800, 'ペナルティは 0.8秒');
  assert.equal(config.hiddenOpacity, 0.4, '隠れた子は半透明');
  assert.equal(config.rewards.length, 4);
});

/* ------------------------------------------------------------ 出てくる子 */

test('v38: 出てくる数は 5〜8匹（乱数の両端で決まる）', () => {
  assert.equal(searchPetCount(GAME_CONFIG.search, fixed(0)), 5);
  assert.equal(searchPetCount(GAME_CONFIG.search, fixed(0.999999)), 8);
});

test('v38: 出てくる子は人数ぶん・種は重複なし・所持している子が先', () => {
  const pets = buildSearchPets({ owned: ownedPets, count: 6, rng: seq(0.1, 0.9, 0.4, 0.7) });
  assert.equal(pets.length, 6);
  assert.deepEqual(pets.slice(0, 2).map((pet) => pet.id), ['p1', 'p2'], '所持している子が先頭に来ていない');
  assert.equal(pets[0].name, 'モチ');
  assert.equal(pets[0].owned, true);
  const species = pets.map((pet) => pet.speciesId);
  assert.equal(new Set(species).size, 6, '同じ種が2匹出ている');
  assert.equal(pets.filter((pet) => pet.owned).length, 2);
  assert(pets.slice(2).every((pet) => pet.owned === false), '未所持の子の印が違う');
  assert(pets.slice(2).every((pet) => pet.id.startsWith('wild-')), '未所持の子のIDが違う');
});

test('v38: 所持が多くても人数で頭打ち・同じ種の所持は1匹だけ', () => {
  const many = [
    ...ownedPets,
    { id: 'p3', name: 'モチ2', speciesId: 'mochi' },
    { id: 'p4', name: 'ムニ', speciesId: 'muni' },
  ];
  const pets = buildSearchPets({ owned: many, count: 5, rng: fixed(0.5) });
  assert.equal(pets.length, 5);
  assert.deepEqual(pets.map((pet) => pet.speciesId).slice(0, 3), ['mochi', 'poko', 'muni']);
  assert.equal(new Set(pets.map((pet) => pet.speciesId)).size, 5);
});

test('v38: さがす子は3匹・重複なし（同じ顔を2回さがさない）', () => {
  const pets = buildSearchPets({ owned: [], count: 6, rng: fixed(0.3) });
  const targets = pickSearchTargets(pets, 3, seq(0.9, 0.1, 0.5, 0.2));
  assert.equal(targets.length, 3);
  assert.equal(new Set(targets).size, 3);
  for (const id of targets) assert.ok(pets.some((pet) => pet.id === id), `知らないID: ${id}`);
  // 端末の乱数が偏っても3匹そろう
  assert.equal(pickSearchTargets(pets, 3, fixed(0)).length, 3);
  assert.equal(pickSearchTargets(pets, 3, fixed(0.999999)).length, 3);
});

/* ------------------------------------------------------------ 隠れ方 */

test('v38: 家具の矩形と重なったら「後ろ」＝隠れる（半透明の判定）', () => {
  const pet = { x: 40, y: 200, w: 44, h: 44 };
  assert.equal(isBehindFurniture(pet, FURNITURE), true, '家具の前で隠れていない');
  assert.equal(isBehindFurniture({ ...pet, x: 130 }, FURNITURE), false, '家具の外なのに隠れている');
  assert.equal(isBehindFurniture(pet, [{ ...FURNITURE[0], hide: false }]), false, '隠さない飾りで隠れている');
  assert.equal(isBehindFurniture(pet, []), false);
  // 上下が離れていれば隠れない（壁掛けなど）
  assert.equal(isBehindFurniture(pet, [{ left: 0, right: 200, top: 0, bottom: 50, hide: true }]), false);
});

test('v38: 最初から家具の後ろにいる子が1匹いる（隠れ方が伝わる）', () => {
  const pets = buildSearchPets({ owned: [], count: 5, rng: fixed(0.4) });
  const run = createSearchRun({
    config: GAME_CONFIG.search, width: 320, height: 300, pets, furniture: FURNITURE, rng: fixed(0.4), now: 0,
  });
  assert.equal(run.pets.filter((pet) => pet.hidden).length >= 1, true, '最初に隠れている子がいない');
  for (const pet of run.pets) {
    assert(pet.x >= 0 && pet.x + pet.w <= 320, `フィールドの外にいる: ${pet.x}`);
    assert.equal(pet.w, GAME_CONFIG.search.petPx);
  }
  // 半透明は「隠れている」の1か所で決まる（エンジンは真偽だけ持つ）
  assert.equal(typeof run.pets[0].hidden, 'boolean');
});

test('v38: 歩く（時間が進むと位置が変わる・フィールドから出ない）', () => {
  const pets = buildSearchPets({ owned: [], count: 5, rng: fixed(0.2) });
  const run = createSearchRun({ config: GAME_CONFIG.search, width: 300, height: 300, pets, furniture: [], rng: fixed(0.2), now: 0 });
  const before = run.pets.map((pet) => pet.x);
  for (let now = 0; now <= 6000; now += 33) stepSearch(run, now);
  const after = run.pets.map((pet) => pet.x);
  assert.ok(after.some((x, index) => Math.abs(x - before[index]) > 1), '6秒たっても誰も歩いていない');
  for (const pet of run.pets) {
    assert(pet.x >= 0 && pet.x + pet.w <= 300, `歩いてフィールドの外に出た: ${pet.x}`);
  }
});

/* ------------------------------------------------------------ タップ */

test('v38: 指定の子をタップで発見＋1・次の指定に切り替わる', () => {
  const pets = buildSearchPets({ owned: [], count: 6, rng: fixed(0.5) });
  const run = createSearchRun({ config: GAME_CONFIG.search, width: 320, height: 300, pets, furniture: [], rng: fixed(0.5), now: 0 });
  const first = currentSearchTarget(run);
  assert.ok(first, 'さがす子がいない');

  const hit = tapSearch(run, first.id, 1000);
  assert.equal(hit.ok, true);
  assert.equal(hit.hit, true);
  assert.equal(hit.found, 1);
  assert.equal(hit.ended, false);
  assert.equal(searchScore(run), 1);
  const second = currentSearchTarget(run);
  assert.notEqual(second.id, first.id, '見つけたのに同じ子のまま');
  assert.equal(second.id, run.targets[1]);
});

test('v38: ちがう子で 0.8秒 操作できない（その間は正しい子も押せない）', () => {
  const pets = buildSearchPets({ owned: [], count: 6, rng: fixed(0.5) });
  const run = createSearchRun({ config: GAME_CONFIG.search, width: 320, height: 300, pets, furniture: [], rng: fixed(0.5), now: 0 });
  const target = currentSearchTarget(run);
  const wrongPet = run.pets.find((pet) => pet.id !== target.id);

  const wrong = tapSearch(run, wrongPet.id, 1000);
  assert.equal(wrong.ok, true);
  assert.equal(wrong.hit, false, 'ちがう子なのに発見になった');
  assert.equal(wrong.penalty, true);
  assert.equal(wrong.penaltyUntil, 1800, 'ペナルティが 0.8秒でない');
  assert.equal(searchScore(run), 0);

  assert.equal(searchLocked(run, 1200), true);
  assert.equal(tapSearch(run, target.id, 1200).ok, false, 'ペナルティ中に押せてしまう');
  assert.equal(tapSearch(run, target.id, 1799).ok, false, 'ペナルティの終わり際に押せてしまう');
  assert.equal(searchLocked(run, 1800), false);
  assert.equal(tapSearch(run, target.id, 1800).hit, true, '0.8秒たっても押せない');
  assert.equal(searchScore(run), 1);
});

test('v38: 3匹みつけたら達成で終了（残り時間は待たない・加点なし）', () => {
  const pets = buildSearchPets({ owned: [], count: 6, rng: fixed(0.5) });
  const run = createSearchRun({ config: GAME_CONFIG.search, width: 320, height: 300, pets, furniture: [], rng: fixed(0.5), now: 0 });
  let now = 1000;
  for (let index = 0; index < 3; index += 1) {
    const target = currentSearchTarget(run);
    const result = tapSearch(run, target.id, now);
    assert.equal(result.hit, true, `${index + 1}匹目が発見できない`);
    assert.equal(result.ended, index === 2, `${index + 1}匹目で終了判定が違う`);
    now += 2000;
  }
  assert.equal(run.ended, true);
  assert.equal(searchScore(run), 3);
  assert.equal(currentSearchTarget(run), null, '全部見つけたのに次の指定が残っている');
  assert.equal(tapSearch(run, run.pets[0].id, now).ok, false, '達成後も押せる');
  // 30上限は 3匹=+6（報酬表）
  assert.equal(rewardFor('search', searchScore(run)), 6);
});

test('v38: 40秒で時間切れ（終了イベントは1回だけ）', () => {
  const pets = buildSearchPets({ owned: [], count: 5, rng: fixed(0.5) });
  const run = createSearchRun({ config: GAME_CONFIG.search, width: 320, height: 300, pets, furniture: [], rng: fixed(0.5), now: 0 });
  const events = [];
  for (let now = 0; now <= 40000; now += 100) events.push(...stepSearch(run, now));
  assert.deepEqual(events.map((event) => event.type), ['end']);
  assert.equal(events[0].reason, 'time');
  assert.equal(run.ended, true);
  assert.equal(tapSearch(run, run.pets[0].id, 41000).ok, false, '時間切れ後に押せる');
});

test('v38: ペットの矩形は左上と大きさから決まる（隠れ判定の共通の形）', () => {
  assert.deepEqual(petBox({ x: 10, y: 20, w: 44, h: 44 }), { left: 10, top: 20, right: 54, bottom: 64 });
  assert.deepEqual(petBox(null), { left: 0, top: 0, right: 0, bottom: 0 });
});

/* ------------------------------------------------------------ 上限は6ゲーム共通 */

test('v38: 日次30上限は さがせ・リズム も6ゲーム共通（capped で +0）', () => {
  assert.equal(GAME_DAILY_CAP, 30);
  const ledger = { ...createLedger(at()), daily: { date: '2026-11-02', care: 0, game: 29 } };
  const search = applyGameResult(ledger, { gameId: 'search', score: 3, playId: 'search-1', now: at() });
  assert.equal(search.result.base, 6, '3匹の素の報酬が+6でない');
  assert.equal(search.result.coins, 1, '上限に当たったら残りぶんだけ');
  assert.equal(search.result.capped, true);

  const rhythm = applyGameResult(search.ledger, { gameId: 'rhythm', score: 6, playId: 'rhythm-1', now: at() });
  assert.equal(rhythm.result.base, 7);
  assert.equal(rhythm.result.coins, 0, '上限に達したのにコインが増えた');
  assert.equal(rhythm.result.capped, true);
  // 同じ playId は二重付与しない
  const again = applyGameResult(rhythm.ledger, { gameId: 'rhythm', score: 6, playId: 'rhythm-1', now: at() });
  assert.equal(again.duplicate, true);
  assert.equal(again.result.coins, 0);
});

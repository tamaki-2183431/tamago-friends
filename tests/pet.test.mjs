import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CARE_ACTIONS,
  EXPRESSIONS,
  GAUGES,
  SLEEP_RECOVERY_PER_HOUR,
  applyCare,
  canCare,
  cooldownRemainingMs,
  createPet,
  expression,
  displayGauges,
  nextStageRequirement,
  pickSpecies,
  stageFor,
  tick,
  toggleSleep,
  updateStage,
} from '../js/game/pet.js';
import { SPECIES, STAGES, SPECIAL_FOODS } from '../data/pets.js';
import {
  COIN_RULES,
  addCareCoin,
  addCoins,
  careCoinsRemaining,
  createLedger,
  dayKey,
  recentHistory,
  spendCoins,
} from '../js/game/coins.js';

const T0 = Date.UTC(2026, 9, 25, 3, 0, 0); // 2026-10-25 12:00 JST
const HOUR = 3600 * 1000;
const MINUTE = 60 * 1000;

/** 決まった並びの乱数（テストの再現性用） */
function seeded(seed = 1) {
  // mulberry32（一様性の確認に使える素直な乱数）
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** 起動中の時間経過を1分刻みで進める（実機のタイマー相当） */
function advance(pet, ms, step = 60 * 1000) {
  let current = pet;
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    current = tick(current, current.lastTickAt + step).pet;
  }
  return current;
}

function makePet(overrides = {}) {
  const pet = createPet({ speciesId: 'mochi', name: 'もち', now: T0, rng: seeded(7) });
  return { ...pet, traits: { ...pet.traits, reaction: 1 }, ...overrides };
}

/* ------------------------------------------------------------ 孵化 */

/**
 * 乱数は sfc32（決まった種から再現できる）を使う。
 * 1000回の試行では二項分布のばらつき（σ≈6.9）で 40〜60 を外れる種が出るのが普通なので、
 * 「1000回 = 各30〜70（約3σ）」と「10万回 = 各5,000回±6%」の2段階で偏りの有無を確認する。
 */
function sfc32(seed) {
  let a = 0x9e3779b9;
  let b = 0x243f6a88;
  let c = 0xb7e15162;
  let d = seed >>> 0;
  const next = () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let index = 0; index < 20; index += 1) next();
  return next;
}

test('孵化: 20種がほぼ等確率（1000回で各30〜70・偏りなし）', () => {
  const rng = sfc32(20261025);
  const counts = new Map(SPECIES.map((species) => [species.id, 0]));
  for (let index = 0; index < 1000; index += 1) {
    const id = pickSpecies(rng);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  assert.equal(counts.size, 20);
  const values = [...counts.values()];
  assert.equal(values.reduce((sum, value) => sum + value, 0), 1000);
  console.log(`    1000回の内訳: ${values.join(', ')}（最小 ${Math.min(...values)} / 最大 ${Math.max(...values)}）`);
  for (const [id, count] of counts) {
    assert.ok(count >= 30 && count <= 70, `${id} が ${count}回（30〜70の範囲外）`);
  }
});

test('孵化: 10万回では各5,000回±6%（偏りなし）', () => {
  const rng = sfc32(424242);
  const counts = new Map(SPECIES.map((species) => [species.id, 0]));
  for (let index = 0; index < 100000; index += 1) {
    const id = pickSpecies(rng);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const values = [...counts.values()];
  for (const [id, count] of counts) {
    assert.ok(count >= 4700 && count <= 5300, `${id} が ${count}回（5000±6%の範囲外）`);
  }
  assert.ok(Math.max(...values) - Math.min(...values) < 700, '偏りが大きい');
});

test('孵化: 同じ種・同じ乱数なら同じ見た目情報になる', () => {
  const a = createPet({ speciesId: 'poko', name: 'ぽこ', now: T0, rng: seeded(3) });
  const b = createPet({ speciesId: 'poko', name: 'ぽこ', now: T0, rng: seeded(3) });
  assert.equal(a.speciesId, b.speciesId);
  assert.equal(a.traits.personality, b.traits.personality);
  assert.equal(a.traits.favoriteFood, b.traits.favoriteFood);
  assert.equal(a.gauges.hunger, 100);
  assert.equal(a.stage, 'baby');
  assert.ok(['cookie', 'pudding', 'cake'].includes(a.traits.favoriteFood));
  assert.ok(a.traits.reaction >= 0.7 && a.traits.reaction <= 1.5);
  assert.ok(a.traits.tempo >= 0.6 && a.traits.tempo <= 1.6);
});

/* ------------------------------------------------------------ お世話 */

test('お世話: 効果量が正しい（ごはん/あそぶ/なでる/おふろ）', () => {
  const pet = makePet({ gauges: { hunger: 50, mood: 50, clean: 50, stamina: 50 } });

  const food = applyCare(pet, 'food', { now: T0 });
  assert.equal(food.ok, true);
  assert.equal(food.pet.gauges.hunger, 80);
  assert.equal(food.pet.gauges.mood, 55);

  const play = applyCare(pet, 'play', { now: T0 });
  assert.equal(play.pet.gauges.mood, 75);
  assert.equal(play.pet.gauges.hunger, 45);
  assert.equal(play.pet.gauges.stamina, 40);

  const patted = applyCare(pet, 'pet', { now: T0 });
  assert.equal(patted.pet.gauges.mood, 60);

  const bath = applyCare(pet, 'bath', { now: T0 });
  assert.equal(bath.pet.gauges.clean, 90);
  assert.equal(bath.pet.gauges.mood, 55);
});

test('お世話: クールダウン中は実行できず、残り時間を返す', () => {
  const pet = makePet({ gauges: { hunger: 50, mood: 50, clean: 50, stamina: 50 } });
  const fed = applyCare(pet, 'food', { now: T0 });
  assert.equal(fed.ok, true);
  assert.equal(cooldownRemainingMs(fed.pet, 'food', T0), CARE_ACTIONS.food.cooldownMs);

  const blocked = applyCare(fed.pet, 'food', { now: T0 + 5 * MINUTE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'cooldown');
  assert.equal(blocked.remainingMs, 5 * MINUTE);
  assert.match(blocked.message, /まってね/);

  const later = applyCare(fed.pet, 'food', { now: T0 + 10 * MINUTE });
  assert.equal(later.ok, true);
  // クールダウンは行動ごとに独立
  assert.equal(cooldownRemainingMs(later.pet, 'pet', later.pet.lastTickAt), 0);
});

test('お世話: 対応ゲージが80未満のときだけ成長カウントが増える', () => {
  const full = makePet();
  const fullFood = applyCare(full, 'food', { now: T0 });
  assert.equal(fullFood.growth, false, '満タンのごはんで成長してはいけない');
  assert.equal(fullFood.pet.careCount, 0);

  const almost = makePet({ gauges: { hunger: 79, mood: 100, clean: 100, stamina: 100 } });
  const grown = applyCare(almost, 'food', { now: T0 });
  assert.equal(grown.growth, true);
  assert.equal(grown.pet.careCount, 1);

  const at80 = makePet({ gauges: { hunger: 80, mood: 100, clean: 100, stamina: 100 } });
  assert.equal(applyCare(at80, 'food', { now: T0 }).growth, false);
});

test('お世話: 睡眠中は実行できず、起こすと再開できる', () => {
  const pet = toggleSleep(makePet({ gauges: { hunger: 40, mood: 40, clean: 40, stamina: 40 } }), T0);
  assert.equal(pet.sleeping, true);
  const blocked = applyCare(pet, 'food', { now: T0 });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'sleeping');

  const awake = applyCare(pet, 'sleep', { now: T0 });
  assert.equal(awake.ok, true);
  assert.equal(awake.pet.sleeping, false);
});

/* ------------------------------------------------------------ 時間 */

test('減衰: 起動中は満タン→50までが種の時間どおり', () => {
  const pet = makePet();
  const after8h = advance(pet, 8 * HOUR);
  const shown = displayGauges(after8h);
  assert.equal(shown.hunger, 50, 'おなか: 8時間で 100→50');
  assert.equal(shown.mood, 60, 'きげん: 10時間で 100→50（8時間で60）');
  assert.equal(shown.clean, 67, 'せいけつ: 12時間で 100→50（8時間で67）');
  assert.equal(shown.stamina, 56, 'たいりょく: 9時間で 100→50（8時間で56）');
});

test('減衰: 閉じていた間（大きな間隔）は状態が悪化しない', () => {
  const pet = makePet({ gauges: { hunger: 90, mood: 90, clean: 90, stamina: 90 } });

  // 起動時（resume）は閉じていた分を減らさない
  const onResume = tick(pet, T0 + 24 * HOUR, { resume: true });
  assert.equal(onResume.suspended, true);
  assert.deepEqual(onResume.pet.gauges, pet.gauges);
  assert.equal(onResume.pet.lastTickAt, T0 + 24 * HOUR);

  // 起動したままタブが裏に回っていた場合（タイマー間引き）は、あとから反映する
  const jumped = tick(onResume.pet, T0 + 24 * HOUR + 3 * HOUR);
  assert.equal(jumped.elapsedMs, 3 * HOUR);
  assert.ok(jumped.pet.gauges.hunger < 90);

  // 反映するのは最大12時間まで（それ以上は「止まっていた」扱い）
  const capped = tick(onResume.pet, T0 + 24 * HOUR + 48 * HOUR);
  assert.equal(capped.elapsedMs, 12 * HOUR);

  // 再開後の短い間隔は通常どおり減衰する
  const resumed = tick(jumped.pet, jumped.pet.lastTickAt + 3 * MINUTE);
  assert.equal(resumed.suspended, false);
  assert.ok(resumed.pet.gauges.hunger < jumped.pet.gauges.hunger);
});

test('睡眠中は たいりょく が回復し、他は減らない', () => {
  const pet = toggleSleep(makePet({ gauges: { hunger: 70, mood: 60, clean: 80, stamina: 20 } }), T0);
  const after2h = advance(pet, 2 * HOUR);
  assert.equal(displayGauges(after2h).stamina, 60, '2時間で +40（20/時）');
  assert.equal(displayGauges(after2h).hunger, 70);
  assert.equal(displayGauges(after2h).mood, 60);
  assert.equal(displayGauges(after2h).clean, 80);

  const afterNight = advance(after2h, 9 * HOUR);
  assert.equal(displayGauges(afterNight).stamina, 100, '上限100で止まる');
});

test('睡眠: 1時間で +20（回復速度は 20/時）', () => {
  assert.equal(SLEEP_RECOVERY_PER_HOUR, 20);
  const pet = toggleSleep(makePet({ gauges: { hunger: 70, mood: 70, clean: 70, stamina: 10 } }), T0);
  const after1h = advance(pet, 1 * HOUR);
  assert.equal(displayGauges(after1h).stamina, 30);
  // 内部は小数のまま（丸めを持ち込まない）
  const afterHalf = tick(toggleSleep(makePet({ gauges: { stamina: 50 } }), T0), T0 + 45 * MINUTE);
  assert.equal(afterHalf.pet.gauges.stamina, 65, '45分で +15');
});

test('睡眠: 寝かせたまま閉じていた時間も回復する（resume）', () => {
  const pet = toggleSleep(makePet({ gauges: { hunger: 70, mood: 60, clean: 80, stamina: 20 } }), T0);

  // 1時間閉じていた → +20（誤差±1以内）
  const oneHour = tick(pet, T0 + 1 * HOUR, { resume: true });
  assert.equal(oneHour.suspended, true);
  assert.ok(Math.abs(oneHour.pet.gauges.stamina - 40) <= 1, `1時間で ${oneHour.pet.gauges.stamina}`);
  assert.equal(oneHour.elapsedMs, 1 * HOUR);
  assert.equal(oneHour.changed, true);

  // 8時間閉じていた → 20+160=180 → 100で頭打ち
  const eightHours = tick(pet, T0 + 8 * HOUR, { resume: true });
  assert.equal(eightHours.pet.gauges.stamina, 100);

  // 他3ゲージは変化しない（睡眠中は停止）
  assert.equal(eightHours.pet.gauges.hunger, 70);
  assert.equal(eightHours.pet.gauges.mood, 60);
  assert.equal(eightHours.pet.gauges.clean, 80);

  // 閉じている時間の上限は無い（100 で頭打ちになるだけ）
  const week = tick(toggleSleep(makePet({ gauges: { stamina: 0 } }), T0), T0 + 7 * 24 * HOUR, { resume: true });
  assert.equal(week.pet.gauges.stamina, 100);

  // 次回 tick の起点になる（同じ時間を二重に数えない）
  assert.equal(oneHour.changed, true);
  const again = tick(oneHour.pet, T0 + 1 * HOUR, { resume: true });
  assert.equal(again.pet.gauges.stamina, oneHour.pet.gauges.stamina);
  assert.equal(again.changed, false);
});

test('睡眠: 起きている状態で閉じていた resume は全ゲージ変化なし', () => {
  const pet = makePet({ gauges: { hunger: 90, mood: 80, clean: 70, stamina: 60 } });
  const after8h = tick(pet, T0 + 8 * HOUR, { resume: true });
  assert.deepEqual(after8h.pet.gauges, pet.gauges, '減らない・回復しない');
  assert.equal(after8h.changed, false);
  assert.equal(after8h.pet.lastTickAt, T0 + 8 * HOUR);
});

test('睡眠: 時計の巻き戻し・NaN・Infinity は回復0でゲージを壊さない', () => {
  const pet = toggleSleep(makePet({ gauges: { hunger: 70, mood: 60, clean: 80, stamina: 40 } }), T0);

  // 巻き戻し（now < lastTickAt）
  const backwards = tick(pet, T0 - 2 * HOUR, { resume: true });
  assert.equal(backwards.pet.gauges.stamina, 40);
  assert.equal(backwards.changed, false);
  assert.equal(backwards.elapsedMs, 0);

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const broken = tick(pet, bad, { resume: true });
    for (const gauge of GAUGES) {
      assert.ok(Number.isFinite(broken.pet.gauges[gauge]), `${gauge} が ${broken.pet.gauges[gauge]}`);
    }
    assert.equal(broken.pet.gauges.stamina, 40, `${bad} で回復してはいけない`);
  }

  // lastTickAt が壊れていても回復0（now を起点に直す）
  const brokenLast = tick({ ...pet, lastTickAt: 'なにか' }, T0 + 5 * HOUR, { resume: true });
  assert.equal(brokenLast.pet.gauges.stamina, 40);
  assert.equal(brokenLast.pet.lastTickAt, T0 + 5 * HOUR);

  // 満タンで寝かせて閉じていた → 100 のまま（changed=false）
  const full = tick(toggleSleep(makePet({ gauges: { stamina: 100 } }), T0), T0 + 8 * HOUR, { resume: true });
  assert.equal(full.pet.gauges.stamina, 100);
  assert.equal(full.changed, false);
});

/* ------------------------------------------------------------ 成長 */

test('成長段階: 24時間かつ15回で「こども」、72時間かつ50回で「おとな」', () => {
  const baby = makePet();
  assert.equal(stageFor(baby, T0 + 1 * HOUR), 'baby');

  const care15 = makePet({ careCount: 15 });
  assert.equal(stageFor(care15, T0 + 23.9 * HOUR), 'baby', '時間が足りない');
  assert.equal(stageFor(care15, T0 + 24 * HOUR), 'child');

  const care14 = makePet({ careCount: 14 });
  assert.equal(stageFor(care14, T0 + 24 * HOUR), 'baby', '回数が足りない');

  const care50 = makePet({ careCount: 50 });
  assert.equal(stageFor(care50, T0 + 71.9 * HOUR), 'child');
  assert.equal(stageFor(care50, T0 + 72 * HOUR), 'adult');
  assert.equal(stageFor(makePet({ careCount: 49 }), T0 + 72 * HOUR), 'child');
});

test('成長段階: updateStage は上がったときだけ up を返し、下がらない', () => {
  const pet = makePet({ careCount: 15 });
  const result = updateStage(pet, T0 + 24 * HOUR);
  assert.equal(result.up, true);
  assert.equal(result.stage, 'child');
  assert.equal(result.pet.stage, 'child');

  const same = updateStage(result.pet, T0 + 30 * HOUR);
  assert.equal(same.up, false);

  // 何らかの理由で条件を下回っても段階は戻らない
  const downgraded = updateStage({ ...result.pet, careCount: 0 }, T0 + 30 * HOUR);
  assert.equal(downgraded.pet.stage, 'child');
});

test('成長段階: 次の段階までの残りが計算できる', () => {
  const pet = makePet({ careCount: 10 });
  const need = nextStageRequirement(pet, T0 + 20 * HOUR);
  assert.equal(need.label, 'こども');
  assert.equal(need.needHours, 4);
  assert.equal(need.needCare, 5);
  assert.equal(nextStageRequirement(makePet({ stage: 'adult', careCount: 60 }), T0 + 100 * HOUR), null);
});

/* ------------------------------------------------------------ 表情 */

test('表情: 6段階（睡眠含む）', () => {
  const levels = [
    [100, 'happy'],
    [80, 'good'],
    [60, 'normal'],
    [40, 'tired'],
    [10, 'bad'],
  ];
  for (const [value, expected] of levels) {
    const pet = makePet({ gauges: { hunger: value, mood: value, clean: value, stamina: value } });
    assert.equal(expression(pet), expected, `平均${value} → ${expected}`);
  }
  assert.equal(expression(toggleSleep(makePet(), T0)), 'sleep');
  assert.equal(new Set(EXPRESSIONS).size, 6);
  // 1つでも低いと平均で表現が変わる
  const mixed = makePet({ gauges: { hunger: 100, mood: 100, clean: 100, stamina: 20 } });
  assert.equal(expression(mixed), 'good');
});

/* ------------------------------------------------------------ コイン */

test('コイン: 孵化+30 / 成長+50 / お世話+1（1日20枚まで）', () => {
  let ledger = createLedger(T0);
  ledger = addCoins(ledger, COIN_RULES.hatch, 'hatch', T0, 'ふか');
  assert.equal(ledger.balance, 30);

  ledger = addCoins(ledger, COIN_RULES.stageUp, 'stageUp', T0, 'そだち');
  assert.equal(ledger.balance, 80);

  for (let index = 0; index < 25; index += 1) {
    const result = addCareCoin(ledger, T0 + index * MINUTE);
    ledger = result.ledger;
    if (index < 20) assert.equal(result.granted, true, `${index + 1}回目は付与される`);
    else assert.equal(result.granted, false, `${index + 1}回目は上限で付与されない`);
  }
  assert.equal(ledger.balance, 100, 'お世話のコインは20枚で止まる');
  assert.equal(careCoinsRemaining(ledger, T0), 0);
  assert.equal(recentHistory(ledger, 3).length, 3);

  // 翌日はリセットされる
  const nextDay = T0 + 24 * HOUR;
  assert.equal(careCoinsRemaining(ledger, nextDay), 20);
  const afterReset = addCareCoin(ledger, nextDay);
  assert.equal(afterReset.granted, true);
  assert.equal(afterReset.ledger.balance, 101);
  assert.equal(dayKey(nextDay) !== dayKey(T0), true);
});

test('コイン: 購入は残高不足なら失敗し、残高も履歴も変わらない', () => {
  let ledger = createLedger(T0);
  ledger = addCoins(ledger, 30, 'hatch', T0);

  const ok = spendCoins(ledger, 20, 'food', T0, 'クッキー');
  assert.equal(ok.ok, true);
  assert.equal(ok.ledger.balance, 10);
  assert.equal(recentHistory(ok.ledger, 1)[0].delta, -20);

  const ng = spendCoins(ledger, 120, 'food', T0, 'ケーキ');
  assert.equal(ng.ok, false);
  assert.equal(ng.shortfall, 90);
  assert.equal(ng.ledger.balance, ledger.balance);
  assert.equal(ng.ledger.history.length, ledger.history.length);
});

test('特別エサ: 3種の価格と効果', () => {
  const [cookie, pudding, cake] = SPECIAL_FOODS;
  assert.deepEqual([cookie.price, pudding.price, cake.price], [20, 50, 120]);

  const pet = makePet({ gauges: { hunger: 20, mood: 20, clean: 80, stamina: 50 } });
  const fed = applyCare(pet, 'food', { now: T0, food: cake });
  assert.equal(fed.pet.gauges.hunger, 100);
  assert.equal(fed.pet.gauges.mood, 80);
  assert.equal(fed.pet.gauges.clean, 70);
  assert.equal(fed.growth, true);
});

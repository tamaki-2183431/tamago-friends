import test from 'node:test';
import assert from 'node:assert/strict';

import { COUNTDOWN, GAME_CONFIG, GAME_DAILY_CAP } from '../data/games.js';
import { createLedger } from '../js/game/coins.js';
import { applyGameResult, rewardFor } from '../js/game/games.js';
import {
  catchPhaseAt,
  catchScore,
  createCatchRun,
  createJumpRun,
  jumpAirTime,
  jumpArcFor,
  jumpCrowBox,
  jumpRunScore,
  jumpScore,
  jumpSpeedAt,
  phaseAt,
  stepCatch,
  stepJump,
  tapCatch,
  triggerJump,
} from '../js/game/arcade.js';

/**
 * v34 パスB（ごはんキャッチ／ジャンプチャレンジ）＋ v35 手触り調整の単体テスト。
 * エンジンは純関数（DOM も Date.now() も使わない）ので、時刻と乱数を渡して検証する。
 */
const at = (day = 31, hour = 12) => new Date(2026, 9, day, hour, 0, 0, 0).getTime();

/** 33ms ずつ now を進めて、その区間のイベントを集める */
function advanceCatch(run, from, to, step = 33) {
  const events = [];
  for (let now = from; now <= to; now += step) events.push(...stepCatch(run, now));
  return events;
}

function advanceJump(run, from, to, step = 33) {
  const events = [];
  for (let now = from; now <= to; now += step) events.push(...stepJump(run, now));
  return events;
}

/* ------------------------------------------------------------ 報酬表 */

test('v34: ごはんキャッチの報酬表（0-4=1／5-9=3／10-14=5／15+=6）', () => {
  assert.equal(rewardFor('catch', 0), 1);
  assert.equal(rewardFor('catch', 4), 1);
  assert.equal(rewardFor('catch', 5), 3);
  assert.equal(rewardFor('catch', 9), 3);
  assert.equal(rewardFor('catch', 10), 5);
  assert.equal(rewardFor('catch', 14), 5);
  assert.equal(rewardFor('catch', 15), 6, '15個は +6');
  assert.equal(rewardFor('catch', 40), 6, '表の最大を超えたら最後の段');
  assert.equal(rewardFor('catch', -2), 1);
  assert.equal(rewardFor('catch', Number.NaN), 1);
  assert.equal(rewardFor('catch', '9'), 3, '文字列のスコア');
});

test('v34: ジャンプチャレンジの報酬表（0-4=1／5-9=3／10-19=5／20+=7）', () => {
  assert.equal(rewardFor('jump', 0), 1);
  assert.equal(rewardFor('jump', 4), 1);
  assert.equal(rewardFor('jump', 5), 3);
  assert.equal(rewardFor('jump', 9), 3);
  assert.equal(rewardFor('jump', 10), 5);
  assert.equal(rewardFor('jump', 19), 5);
  assert.equal(rewardFor('jump', 20), 7, '20回避は +7');
  assert.equal(rewardFor('jump', 99), 7);
});

test('v34: ジャンプのスコア＝避けた数 − ぶつかった数（0未満は0）', () => {
  assert.equal(jumpScore(0, 0), 0);
  assert.equal(jumpScore(20, 0), 20);
  assert.equal(jumpScore(20, 3), 17);
  assert.equal(jumpScore(2, 9), 0, 'ぶつかった数が多くても0未満にしない');
  assert.equal(jumpScore(-5, -5), 0);
  assert.equal(jumpScore('7', '2'), 5);
  assert.equal(jumpScore(Number.NaN, 3), 0);
});

/* ------------------------------------------------------------ 調整値 */

test('v35: 調整値は data/games.js に集約（56px/実効84px・140/215/300・880/610/400）', () => {
  const catchConfig = GAME_CONFIG.catch;
  assert.equal(catchConfig.seconds, 30);
  assert.equal(catchConfig.itemPx, 56, '食べもの/石ころは56px');
  assert.equal(catchConfig.tapPaddingPx, 14, '判定は上下左右14px広い');
  assert.equal(catchConfig.itemPx + catchConfig.tapPaddingPx * 2, 84, '実効84px');
  assert.equal(catchConfig.rockChance, 0.25, '石ころは25%');
  assert.equal(catchConfig.rockId, 'rock');
  assert.equal(catchConfig.phases.length, 3);
  assert.deepEqual(catchConfig.phases.map((phase) => phase.fallPxPerSec), [140, 215, 300]);
  assert.deepEqual(catchConfig.phases.map((phase) => phase.spawnMs), [880, 610, 400]);
  assert.deepEqual(catchConfig.foods, ['apple', 'banana', 'cookie', 'pudding', 'cake']);
});

test('v36: ジャンプの調整値（横クリア110px・空中0.42〜1.05秒・高さ66px・岩34/体44は据え置き）', () => {
  const config = GAME_CONFIG.jump;
  assert.equal(config.seconds, 40);
  assert.equal(config.speedStartPxPerSec, 100);
  assert.equal(config.speedEndPxPerSec, 300);
  assert.equal(config.speedCurve, 1.6);
  assert.equal(config.gapPx, 260, '障害物の間隔は260px固定');
  assert.deepEqual(config.obstacles, ['rock'], '地上の障害物は岩だけ');
  assert.equal(config.obstaclePx, 34, '岩の高さは34pxのまま');
  assert.equal(config.playerPx, 44, '体の高さは44pxのまま');
  assert.equal(config.invincibleMs, 800);
  assert.equal(config.jumpClearPx, 110, '横に進む距離の目標が110pxでない');
  assert.equal(config.jumpAirMinSec, 0.42);
  assert.equal(config.jumpAirMaxSec, 1.05);
  assert.ok(config.jumpHeightPx >= 62 && config.jumpHeightPx <= 70, `山なりが62〜70pxでない: ${config.jumpHeightPx}`);
  // カラスは 52〜62px の帯・判定は上下4px内側
  assert.equal(config.crowChance, 0.25);
  assert.equal(config.crowMinPx, 52);
  assert.equal(config.crowMaxPx, 62);
  assert.equal(config.crowInsetPx, 4);
  assert.equal(config.crowSpeedFactor, 1.25);
});

test('v36: カウントダウンは全ゲーム共通（よーい0.8秒＋スタート0.7秒）・石ころ演出の数値も1か所', () => {
  assert.equal(COUNTDOWN.readyMs, 800, '「よーい…」が0.8秒でない');
  assert.equal(COUNTDOWN.startMs, 700, '「スタート！」が0.7秒でない');
  assert.equal(COUNTDOWN.readyMs + COUNTDOWN.startMs, 1500);
  const penalty = GAME_CONFIG.catch.penalty;
  assert.equal(penalty.shakePx, 6, '揺れの振幅が6pxでない');
  assert.equal(penalty.shakeMs, 300);
  assert.equal(penalty.flashMs, 250, 'フラッシュが0.25秒でない');
  assert.equal(penalty.flashOpacity, 0.18, 'フラッシュの濃さが0.18でない');
  assert.equal(penalty.minusMs, 700, '「−1」が0.7秒でない');
  assert.equal(penalty.shards, 6);
  assert.equal(penalty.shardMs, 300, '破片が0.3秒でない');
});

test('v35: ジャンプの速度は3段ではなく連続で上がる（10秒ごと・単調増加）', () => {
  const config = GAME_CONFIG.jump;
  assert.equal(Math.round(jumpSpeedAt(config, 0)), 100);
  assert.equal(Math.round(jumpSpeedAt(config, 40000)), 300);
  const speeds = [0, 10000, 20000, 30000, 40000].map((ms) => jumpSpeedAt(config, ms));
  for (let index = 1; index < speeds.length; index += 1) {
    assert.ok(speeds[index] > speeds[index - 1], `10秒ごとに上がっていない: ${speeds.join(',')}`);
  }
  // 例: 100 + 200 * (t/40)^1.6
  const expected = 100 + 200 * (10 / 40) ** 1.6;
  assert.ok(Math.abs(speeds[1] - expected) < 0.001, `式が違う: ${speeds[1]} vs ${expected}`);
  // 終盤ほど伸びが大きい（10秒あたりの伸び）
  const gains = speeds.slice(1).map((value, index) => value - speeds[index]);
  for (let index = 1; index < gains.length; index += 1) {
    assert.ok(gains[index] > gains[index - 1], `終盤ほど伸びない: ${gains.join(',')}`);
  }
  // 40秒を超えても300で頭打ち
  assert.equal(Math.round(jumpSpeedAt(config, 60000)), 300);
});

test('v34: 経過秒→キャッチの段の境界（10/20秒・最後で頭打ち・不正値は最初）', () => {
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 0), GAME_CONFIG.catch.phases[0]);
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 9999), GAME_CONFIG.catch.phases[0]);
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 10000), GAME_CONFIG.catch.phases[1]);
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 19999), GAME_CONFIG.catch.phases[1]);
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 20000), GAME_CONFIG.catch.phases[2]);
  assert.equal(catchPhaseAt(GAME_CONFIG.catch, 30000), GAME_CONFIG.catch.phases[2]);
  assert.equal(phaseAt([], 5), null);
  assert.equal(phaseAt(GAME_CONFIG.catch.phases, Number.NaN), GAME_CONFIG.catch.phases[0]);
  assert.equal(phaseAt(GAME_CONFIG.catch.phases, -3), GAME_CONFIG.catch.phases[0]);
});

/* ------------------------------------------------------------ ごはんキャッチ */

test('v35: キャッチは石ころが25%（4個に1個）・食べものは5種', () => {
  const config = GAME_CONFIG.catch;
  // 種類の乱数が 0.25 未満なら石ころ、それ以外は食べもの
  const run = createCatchRun({ config, width: 300, height: 300, rng: () => 0, now: 0 });
  advanceCatch(run, 0, 400);
  assert.equal(run.items[0]?.foodId, 'rock', 'rng=0 で石ころにならない');
  const foodRun = createCatchRun({ config, width: 300, height: 300, rng: () => 0.9, now: 0 });
  advanceCatch(foodRun, 0, 400);
  assert.notEqual(foodRun.items[0]?.foodId, 'rock', 'rng=0.9 で石ころが出た');

  // 1000個ぶんの抽選で 25% 前後（素朴な LCG で毎回ちがう値）
  let seed = 12345;
  const rand = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const sampleRun = createCatchRun({ config, width: 300, height: 4000, rng: rand, now: 0 });
  sampleRun.endsAt = 300000; // 十分な数を抽出するため10分ぶん回す
  let spawned = 0;
  let rocks = 0;
  // イベントから種類を数える（落下はさせたくないので stepCatch の spawned を見る）
  for (let now = 0; now <= 300000; now += 33) {
    for (const event of stepCatch(sampleRun, now)) {
      if (event.type !== 'spawned') continue;
      spawned += 1;
      if (event.rock) rocks += 1;
    }
    if (sampleRun.ended) break;
  }
  assert.ok(spawned > 300, `生成数が少なすぎる: ${spawned}`);
  const ratio = rocks / spawned;
  assert.ok(ratio > 0.22 && ratio < 0.28, `石ころの割合が25%前後でない: ${(ratio * 100).toFixed(1)}%（${rocks}/${spawned}）`);
});

test('v35: 石ころをタップすると −1・食べものは +1（スコアは0未満にしない）', () => {
  const config = GAME_CONFIG.catch;
  const run = createCatchRun({ config, width: 300, height: 300, rng: () => 0.5, now: 0 });
  run.items = [
    { id: 'food-x', foodId: 'apple', rock: false, x: 0, y: 0, w: config.itemPx, h: config.itemPx },
    { id: 'rock-x', foodId: 'rock', rock: true, x: 100, y: 0, w: config.itemPx, h: config.itemPx },
  ];
  assert.equal(catchScore(run), 0);
  assert.deepEqual(tapCatch(run, 'food-x', 1000), { ok: true, kind: 'food', foodId: 'apple', id: 'food-x' });
  assert.equal(run.caught, 1);
  assert.equal(catchScore(run), 1);
  assert.deepEqual(tapCatch(run, 'rock-x', 1100), { ok: true, kind: 'rock', foodId: 'rock', id: 'rock-x' });
  assert.equal(run.rockHits, 1, '石ころのタップが数えられていない');
  assert.equal(run.caught, 1, '石ころを食べた数に入れている');
  assert.equal(catchScore(run), 0, 'スコアが 0 でない');
  assert.equal(tapCatch(run, 'rock-x', 1200).ok, false, '同じ石ころを2回取れる');
  // 石ころばかりでも 0 未満にしない
  run.rockHits = 5;
  assert.equal(catchScore(run), 0);
});

test('v35: 落ちてきた石ころを取らなければ減点なし（missed だけ増える）', () => {
  const config = GAME_CONFIG.catch;
  const run = createCatchRun({ config, width: 300, height: 300, rng: () => 0, now: 0 });
  const events = advanceCatch(run, 0, 6000);
  assert.ok(run.missed >= 1, `逃した数が増えない: ${run.missed}`);
  assert.ok(events.some((event) => event.type === 'missed' && event.rock === true), '石ころの missed が無い');
  assert.equal(run.rockHits, 0);
  assert.equal(catchScore(run), 0, '取っていないのに減点された');
});

test('v35: キャッチは時間で速く・量が増える（140→215→300px/s・880→610→400ms）', () => {
  const config = GAME_CONFIG.catch;
  const measure = (startedAt) => {
    const run = createCatchRun({ config, width: 300, height: 400, rng: () => 0.9, now: 0 });
    if (startedAt) {
      run.startedAt = -startedAt;
      run.lastAt = 0;
      run.nextSpawnAt = 0;
      run.endsAt = 40000;
    }
    let falls = 0;
    let previous = new Map();
    const ids = new Set();
    for (let now = 33; now <= 2000; now += 33) {
      stepCatch(run, now);
      const current = new Map(run.items.map((item) => [item.id, item.y]));
      for (const [id, y] of current) {
        if (previous.has(id)) falls = Math.max(falls, y - previous.get(id));
        ids.add(id);
      }
      previous = current;
    }
    return { falls, spawns: ids.size };
  };
  const early = measure(0);
  const late = measure(25000);
  assert.ok(late.falls > early.falls * 1.5, `落下が速くならない: ${early.falls.toFixed(1)} → ${late.falls.toFixed(1)}`);
  assert.ok(late.spawns > early.spawns, `出現量が増えない: ${early.spawns} → ${late.spawns}`);
});

/* ------------------------------------------------------------ ジャンプチャレンジ */

test('v34: ジャンプはぶつかっても終了しない（-1して続行・残り時間は減り続ける）', () => {
  const config = GAME_CONFIG.jump;
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  // ペットの真横に岩を置いて、確実にぶつける
  run.obstacles.push({ id: 'hit-1', kind: 'rock', x: run.player.x + 8, w: config.obstaclePx, h: config.obstaclePx });
  const events = stepJump(run, 33);
  const hit = events.find((event) => event.type === 'hit');
  assert(hit, 'ぶつかったイベントが無い');
  assert.equal(hit.kind, 'rock');
  assert.equal(run.hits, 1);
  assert.equal(run.ended, false, 'ぶつかっただけで終了している');
  assert.equal(jumpRunScore(run), 0, 'スコアが0未満になっている');
  assert.equal(run.invincibleUntil, 33 + config.invincibleMs, '無敵の時間が0.8秒でない');

  // 時間は減り続け、40秒で終わる（ぶつかった後も続く）
  const after = advanceJump(run, 66, 39900);
  after.push(...stepJump(run, 40000));
  assert.equal(run.ended, true, '40秒で終わらない');
  assert.ok(after.some((event) => event.type === 'end'));
});

test('v34: ぶつかった直後0.8秒は無敵（その間は減点しない）', () => {
  const config = GAME_CONFIG.jump;
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  const place = (id) => run.obstacles.push({ id, kind: 'rock', x: run.player.x + 6, w: config.obstaclePx, h: config.obstaclePx });

  place('a');
  stepJump(run, 33);
  assert.equal(run.hits, 1);

  place('b');
  stepJump(run, 500); // 被弾から467ms＝無敵中
  assert.equal(run.hits, 1, '無敵中なのに減点された');

  place('c');
  stepJump(run, 900); // 被弾から867ms＝無敵が切れている
  assert.equal(run.hits, 2, '無敵が切れたのに減点されない');
  assert.equal(run.ended, false);
});

test('v34: 障害物をよけると dodged が増える（通過イベント・スコアは避けた数−ぶつかった数）', () => {
  const config = GAME_CONFIG.jump;
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  run.obstacles.push({ id: 'passed-1', kind: 'rock', x: 0, w: config.obstaclePx, h: config.obstaclePx });
  const events = stepJump(run, 33);
  assert.equal(run.dodged, 1, 'よけた数が増えない');
  assert(events.some((event) => event.type === 'pass'), 'pass イベントが無い');
  assert.equal(jumpRunScore(run), 1);
});

/**
 * 1回ジャンプして、山なりの最高点と着地までの時間（ms）を実測する。
 * エンジンを 16ms 刻みで進める（画面の 33ms ループより細かい）。
 */
function measureJump(config, jumpAtMs, step = 16) {
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  // 指定の時刻まで進めてからジャンプする（速度をその時刻のものにする）
  for (let now = step; now <= jumpAtMs; now += step) stepJump(run, now);
  assert.equal(triggerJump(run, jumpAtMs), true, '地面からジャンプできない');
  assert.equal(triggerJump(run, jumpAtMs + 1), false, '空中で2段ジャンプできる');
  let peak = 0;
  let landedAt = null;
  for (let now = jumpAtMs + step; now <= jumpAtMs + 2000; now += step) {
    stepJump(run, now);
    peak = Math.max(peak, run.player.y);
    if (run.player.grounded) {
      landedAt = now - jumpAtMs;
      break;
    }
  }
  return { run, peak, landedAt, speed: jumpSpeedAt(config, jumpAtMs) };
}

test('v36: 空中時間は速さに連動（横クリア約110px一定・山なり66px固定）', () => {
  const config = GAME_CONFIG.jump;
  // 式そのもの: clamp(110/速さ, 0.42, 1.05)
  assert.equal(jumpAirTime(config, 100), 1.05, '100px/s は上限1.05秒');
  assert.equal(jumpAirTime(config, 300), 0.42, '300px/s は下限0.42秒');
  assert.ok(Math.abs(jumpAirTime(config, 220) - 0.5) < 0.001, `220px/s が0.5秒でない: ${jumpAirTime(config, 220)}`);
  assert.ok(Math.abs(jumpAirTime(config, 262) - 0.42) < 0.002, '262px/s 付近で下限に当たる');

  // 実測: 開始直後（100px/s）・中盤・最高速（300px/s）で、高さは同じ・横クリアはほぼ一定
  for (const jumpAt of [0, 12000, 20000, 28000, 39000]) {
    const { peak, landedAt, speed } = measureJump(config, jumpAt);
    assert.ok(Math.abs(peak - config.jumpHeightPx) <= 1.5, `${Math.round(speed)}px/s の山なりが${config.jumpHeightPx}pxでない: ${peak.toFixed(1)}`);
    const airSec = (landedAt ?? 0) / 1000;
    const clearPx = speed * airSec;
    assert.ok(clearPx > 100 && clearPx < 130, `${Math.round(speed)}px/s の横クリアが約110pxでない: ${clearPx.toFixed(1)}px（空中${airSec.toFixed(2)}秒）`);
  }

  // 速いほど短く、遅いほど長い（0.4秒固定ではなくなる）
  const slow = measureJump(config, 0);
  const fast = measureJump(config, 39000);
  assert.ok(slow.landedAt > 1000, `100px/s の空中が1秒未満: ${slow.landedAt}ms`);
  assert.ok(fast.landedAt < 500, `300px/s の空中が0.5秒以上: ${fast.landedAt}ms`);
});

test('v36: 自動ジャンプbotが100〜300px/sのすべてで岩を越えられる（計算ではなく実測）', () => {
  const config = GAME_CONFIG.jump;
  // 当たり判定の幅（岩は中央60%・体は中央40%）と、岩の高さ34pxを越える時間帯（T に対する割合）
  const overlapPx = config.obstaclePx * 0.6 + config.playerPx * 0.4;
  const ratio = Math.sqrt(1 - config.obstaclePx / config.jumpHeightPx);
  const u1 = (1 - ratio) / 2;
  const u2 = (1 + ratio) / 2;

  /**
   * 岩が近づいたら跳ぶ bot。跳ぶ距離の帯（早すぎると着地して当たり・遅すぎると跳ぶ前に当たる）の
   * 真ん中で跳ぶ。エンジンは本物（createJumpRun / stepJump）を 16ms 刻みで進める。
   */
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.99, now: 0 }); // カラスは出さない
  /** 区間ごとの記録（その時刻の速度・被弾・回避） */
  const checkpoints = [];
  const checkAt = [6000, 14000, 24000, 34000, 40000];
  let jumps = 0;

  for (let now = 16; now <= 40000; now += 16) {
    const next = run.obstacles.reduce((best, obstacle) => (best === null || obstacle.x < best.x ? obstacle : best), null);
    if (next && run.player.grounded) {
      const speed = jumpSpeedAt(config, now - run.startedAt);
      const arc = jumpArcFor(config, speed);
      const early = arc.clearPx * u1;
      const late = arc.clearPx * u2 - overlapPx;
      // 岩の左端から「当たり始める位置」までの距離（岩の判定 20%・体の判定 70% の位置）
      const distance = next.x - (run.player.x + config.playerPx * 0.7 - config.obstaclePx * 0.2);
      if (distance > 0 && distance <= (early + late) / 2) {
        triggerJump(run, now);
        jumps += 1;
      }
    }
    stepJump(run, now);
    if (checkAt.includes(now)) {
      checkpoints.push({ at: now, speed: Math.round(jumpSpeedAt(config, now)), hits: run.hits, dodged: run.dodged });
    }
    if (run.ended) break;
  }

  assert.ok(jumps > 20, `bot が跳べていない: ${jumps}回`);
  assert.equal(run.hits, 0, `通しで岩にぶつかった: hits=${run.hits}（${checkpoints.map((row) => `${row.speed}px/s:${row.hits}`).join(' / ')}）`);
  // 100px/s の開始直後から 300px/s の最後まで、区間ごとに岩を越えている
  assert.equal(checkpoints[0].hits, 0, '開始直後（100px/s）で岩にぶつかった');
  assert.ok(checkpoints[0].dodged >= 1, `開始直後（100px/s）で岩を越えられていない: ${checkpoints[0].dodged}`);
  assert.ok(checkpoints[4].dodged > checkpoints[0].dodged, '岩を越えた数が増えていない');
  assert.ok(checkpoints[4].hits === 0, `最高速（300px/s）まで岩にぶつかった: ${checkpoints[4].hits}`);
  assert.ok(run.dodged >= 20, `通しで越えた岩が少ない: ${run.dodged}`);
});

test('v35: 障害物は岩だけ・間隔は260px固定（速度が上がっても距離は同じ）', () => {
  const config = GAME_CONFIG.jump;
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.9, now: 0 });
  for (let now = 33; now <= 3000; now += 33) stepJump(run, now);
  assert.ok(run.obstacles.length >= 1, '岩が出ていない');
  for (const obstacle of run.obstacles) {
    assert.equal(obstacle.kind, 'rock', `岩以外が出た: ${obstacle.kind}`);
    assert.equal(obstacle.w, config.obstaclePx);
  }
  // 連続で出た岩の間隔（画面上の x の差）は 260px
  const xs = run.obstacles.map((obstacle) => obstacle.x).sort((a, b) => a - b);
  for (let index = 1; index < xs.length; index += 1) {
    assert.ok(Math.abs((xs[index] - xs[index - 1]) - config.gapPx) <= 2, `間隔が260pxでない: ${(xs[index] - xs[index - 1]).toFixed(1)}`);
  }
});

test('v36: カラスは52〜62pxの帯・判定は上下4px内側（地上では当たらない／ジャンプ中は当たる）', () => {
  const config = GAME_CONFIG.jump;
  // 当たり帯そのもの（上下4px内側＝56〜58px）
  const box = jumpCrowBox({ x: 100, w: config.crowPx }, 262, config);
  assert.equal(Math.round(box.bottom), 262 - 56, `当たり帯の下端が56pxでない: ${262 - box.bottom}`);
  assert.equal(Math.round(box.top), 262 - 58, `当たり帯の上端が58pxでない: ${262 - box.top}`);
  // 立っている体（当たり判定の上端 37.4px）は帯の下端 56px に届かない
  const standing = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  const playerTop = standing.groundY - config.playerPx * 0.85;
  assert.ok(playerTop > standing.groundY - 56, `地上の頭がカラスの帯に入っている: ${(standing.groundY - playerTop).toFixed(1)}px`);

  // 地上: カラスが真上を通過しても当たらない
  const ground = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  ground.crows.push({ id: 'crow-g', x: ground.player.x + 6, w: config.crowPx });
  const groundEvents = stepJump(ground, 33);
  assert.equal(ground.hits, 0, '地上にいるのにカラスに当たった');
  assert.equal(groundEvents.some((event) => event.type === 'hit'), false);
  // 山なりの途中（y=66px＝最高点）でも当たる
  const peakRun = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  peakRun.player.y = config.jumpHeightPx;
  peakRun.player.grounded = false;
  peakRun.crows.push({ id: 'crow-p', x: peakRun.player.x + 6, w: config.crowPx });
  assert.equal(stepJump(peakRun, 33).filter((event) => event.type === 'hit').length, 1, '最高点でカラスに当たらない');

  // ジャンプ中: 同じ位置で当たる
  const air = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  triggerJump(air, 0);
  for (let now = 33; now <= 120; now += 33) stepJump(air, now);
  air.crows.push({ id: 'crow-a', x: air.player.x + 6, w: config.crowPx });
  const airEvents = stepJump(air, 150);
  const hit = airEvents.find((event) => event.type === 'hit');
  assert(hit, 'ジャンプ中なのにカラスに当たらない');
  assert.equal(hit.kind, 'crow');
  assert.equal(air.hits, 1);
  assert.equal(air.invincibleUntil, 150 + config.invincibleMs);
});

test('v35: カラスは岩の1/4程度・スクロールの1.25倍で飛ぶ', () => {
  const config = GAME_CONFIG.jump;
  // 岩を100個出して、カラスが出た割合を見る（rng を 0..1 で振る）
  let rocks = 0;
  let crows = 0;
  for (let index = 0; index < 100; index += 1) {
    const roll = (index % 100) / 100;
    const run = createJumpRun({ config, width: 320, height: 300, rng: () => roll, now: 0 });
    // 1個目の岩を出した直後に「1/4」の判定を見る（岩の crowPending）
    stepJump(run, 33);
    if (run.obstacles[0]) {
      rocks += 1;
      if (run.obstacles[0].crowPending) crows += 1;
    }
  }
  assert.equal(rocks, 100, '岩が出ていない');
  assert.ok(crows > 15 && crows < 35, `カラスの割合が1/4前後でない: ${crows}/100`);

  // カラスの速度はスクロールの1.25倍
  const run = createJumpRun({ config, width: 320, height: 300, rng: () => 0.5, now: 0 });
  const rock = { id: 'r', kind: 'rock', x: 200, w: config.obstaclePx, h: config.obstaclePx, crowPending: false, crowDone: true };
  run.obstacles = [rock];
  run.crows = [{ id: 'c', x: 200, w: config.crowPx }];
  const before = { rock: rock.x, crow: run.crows[0].x };
  stepJump(run, 1000); // dt は 0.06 で頭打ち
  const movedRock = before.rock - run.obstacles[0].x;
  const movedCrow = before.crow - run.crows[0].x;
  assert.ok(Math.abs(movedCrow / movedRock - 1.25) < 0.001, `カラスの速度比が1.25でない: ${(movedCrow / movedRock).toFixed(3)}`);
});

/* ------------------------------------------------------------ 上限・二重付与（6ゲーム共通） */

test('v34: 日次30上限は6ゲーム共通（キャッチ→ジャンプ→神経衰弱で残りが減る）', () => {
  const now = at(31, 12);
  let ledger = createLedger(now);
  ledger = { ...ledger, daily: { ...ledger.daily, game: 25 } };

  // 残り5で キャッチ15個（素の報酬6）→ 5だけ付与・capped
  const catchPlay = applyGameResult(ledger, { gameId: 'catch', score: 15, playId: 'c1', now });
  assert.equal(catchPlay.result.base, 6);
  assert.equal(catchPlay.result.coins, 5, '残り5で6が付与された');
  assert.equal(catchPlay.result.capped, true);
  assert.equal(catchPlay.ledger.daily.game, GAME_DAILY_CAP);

  // 上限に達したら ジャンプも神経衰弱も 0
  const jumpPlay = applyGameResult(catchPlay.ledger, { gameId: 'jump', score: 25, playId: 'j1', now });
  assert.equal(jumpPlay.result.coins, 0);
  assert.equal(jumpPlay.result.capped, true);
  const memoryPlay = applyGameResult(jumpPlay.ledger, { gameId: 'memory', score: 6, playId: 'm1', now });
  assert.equal(memoryPlay.result.coins, 0);
  assert.equal(memoryPlay.ledger.daily.game, GAME_DAILY_CAP, '日次上限を超えている');
  assert.equal(memoryPlay.ledger.games.playCount, 3, 'プレイ数が3件でない');
  assert.equal(memoryPlay.ledger.games.bestByGame.catch, 15);
  assert.equal(memoryPlay.ledger.games.bestByGame.jump, 25);
});

test('v34: 1プレイ=1 playId（同じ playId は二重付与しない・抽選も引き直さない）', () => {
  const now = at(31, 12);
  const ledger = createLedger(now);
  const first = applyGameResult(ledger, { gameId: 'catch', score: 15, playId: 'same', now });
  assert.equal(first.result.coins, 6);
  const second = applyGameResult(first.ledger, { gameId: 'catch', score: 15, playId: 'same', now });
  assert.equal(second.duplicate, true);
  assert.equal(second.ledger.balance, first.ledger.balance, '同じ playId でコインが増えた');
  assert.equal(second.ledger.daily.game, 6);
  assert.equal(second.ledger.games.playCount, 1);
  // 別の playId なら付与される
  const third = applyGameResult(second.ledger, { gameId: 'jump', score: 20, playId: 'next', now });
  assert.equal(third.duplicate, false);
  assert.equal(third.result.coins, 7);
  assert.equal(third.ledger.daily.game, 13);
});

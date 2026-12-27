import test from 'node:test';
import assert from 'node:assert/strict';

import { GAME_CONFIG } from '../data/games.js';
import { rewardFor } from '../js/game/games.js';
import {
  buildFirstSequence,
  createRhythmRun,
  randomPad,
  rhythmProgress,
  rhythmScore,
  rhythmSlotMs,
  stepRhythm,
  tapRhythm,
} from '../js/game/rhythm.js';

/**
 * v38 パスB 後半（リズムあそび）の単体テスト。
 * 再生は時刻で決まるので、`stepRhythm(run, now)` に時刻を渡して進める。
 */
const config = GAME_CONFIG.rhythm;

/** 決まった値を順に返す rng */
const seq = (...values) => {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    return value;
  };
};
const fixed = (value) => () => value;

/** 入力の番になるまで進める（最後の時刻を返す） */
function advanceToInput(run, from, step = 33) {
  let now = from;
  for (let guard = 0; guard < 800; guard += 1) {
    now += step;
    const events = stepRhythm(run, now);
    if (events.some((event) => event.type === 'input')) return now;
    if (run.ended) break;
  }
  throw new Error('入力の番にならない');
}

/* ------------------------------------------------------------ 報酬表 */

test('v38: リズムの報酬表（0-1=1／2-3=3／4-5=5／6+=7）', () => {
  assert.equal(rewardFor('rhythm', 0), 1);
  assert.equal(rewardFor('rhythm', 1), 1);
  assert.equal(rewardFor('rhythm', 2), 3);
  assert.equal(rewardFor('rhythm', 3), 3);
  assert.equal(rewardFor('rhythm', 4), 5);
  assert.equal(rewardFor('rhythm', 5), 5);
  assert.equal(rewardFor('rhythm', 6), 7);
  assert.equal(rewardFor('rhythm', 9), 7, '表の最大を超えたら最後の段');
  assert.equal(rewardFor('rhythm', -1), 1);
});

test('v38: リズムの調整値は data/games.js に集約（40秒・2音から・最大10音・0.45/0.15秒）', () => {
  assert.equal(config.seconds, 40);
  assert.equal(config.startLength, 2);
  assert.equal(config.growth, 1);
  assert.equal(config.maxLength, 10);
  assert.equal(config.noteMs, 450);
  assert.equal(config.gapMs, 150);
  assert.equal(config.pads, 4);
  assert.deepEqual([...config.notes], [523.25, 659.25, 783.99, 1046.5], 'ド・ミ・ソ・ドでない');
  assert.deepEqual([...config.padLabels], ['ド', 'ミ', 'ソ', 'ド']);
});

/* ------------------------------------------------------------ 順番 */

test('v38: ランプの選択は 0〜3・1段目は2音', () => {
  assert.equal(randomPad(fixed(0), 4), 0);
  assert.equal(randomPad(fixed(0.999999), 4), 3);
  assert.equal(randomPad(seq(0.1, 0.3, 0.5, 0.7), 4), 0);
  assert.equal(buildFirstSequence({ length: 2, pads: 4, rng: seq(0.9, 0.1) }).length, 2);
  assert.deepEqual(buildFirstSequence({ length: 2, pads: 4, rng: seq(0.9, 0.1) }), [3, 0]);
});

/* ------------------------------------------------------------ 再生 */

test('v38: 再生は 0.45秒光って 0.15秒あく（1音ずつ・順番どおり）', () => {
  const run = createRhythmRun({ config, rng: seq(0.1, 0.4), now: 0 });
  assert.equal(run.phase, 'play');
  assert.equal(run.stage, 0);
  assert.deepEqual(run.sequence, [0, 1], '1段目が2音でない');
  assert.equal(rhythmSlotMs(config), 600);

  const lit = [];
  const off = [];
  let now = 0;
  let inputAt = null;
  for (let guard = 0; guard < 400; guard += 1) {
    now += 33;
    for (const event of stepRhythm(run, now)) {
      if (event.type === 'lit') lit.push({ pad: event.pad, at: now, index: event.index });
      else if (event.type === 'off') off.push({ pad: event.pad, at: now });
      else if (event.type === 'input') inputAt = now;
    }
    if (inputAt !== null) break;
  }

  // leadMs(450) 後に1音目・noteMs+gapMs(600) ごとに次
  assert.equal(lit.length, 2);
  assert.deepEqual(lit.map((event) => event.pad), [0, 1], '順番が違う');
  assert.equal(lit[0].at, 462, `1音目の開始が遅い/早い: ${lit[0].at}`);
  assert.equal(lit[1].at, 1056, `2音目の間隔が600msでない: ${lit[1].at}`);
  assert.equal(off[0].at - lit[0].at, 462, '光っている時間が0.45秒でない');
  assert.equal(run.phase, 'input', '光り終わっても入力の番にならない');
  assert.equal(run.inputIndex, 0);
});

test('v38: 再生中はタップを受け付けない（順番を見る時間）', () => {
  const run = createRhythmRun({ config, rng: seq(0.1, 0.4), now: 0 });
  stepRhythm(run, 500);
  const result = tapRhythm(run, 0, 500);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'play');
  assert.equal(run.ended, false, '再生中に押したら終了してしまった');
});

/* ------------------------------------------------------------ 入力・段階 */

test('v38: 同じ順で押すと段階クリア・音が1つ増える', () => {
  const run = createRhythmRun({ config, rng: seq(0.1, 0.4, 0.8), now: 0 });
  const inputAt = advanceToInput(run, 0);
  assert.deepEqual(run.sequence, [0, 1]);

  const first = tapRhythm(run, 0, inputAt + 100);
  assert.equal(first.correct, true);
  assert.equal(first.cleared, false);
  assert.equal(run.stage, 0);
  assert.equal(run.inputIndex, 1);
  const last = tapRhythm(run, 1, inputAt + 200);
  assert.equal(last.ok, true);
  assert.equal(last.cleared, true, '全部押しても段階クリアにならない');
  assert.equal(run.stage, 1);
  assert.equal(rhythmScore(run), 1);
  assert.equal(run.sequence.length, 3, '成功しても音が増えない');
  assert.equal(run.phase, 'play', '次の段階の再生に戻らない');
  assert.equal(run.playIndex, 0);
  assert.equal(run.inputIndex, 0);
  assert.equal(run.nextNoteAt, inputAt + 200 + config.restartMs);
});

test('v38: 1音でも間違えたら即終了（その時点の段階がスコア）', () => {
  const run = createRhythmRun({ config, rng: seq(0.1, 0.4), now: 0 });
  const inputAt = advanceToInput(run, 0);
  // 1段目の2音目をわざと違うランプで押す
  tapRhythm(run, 0, inputAt + 50);
  const wrong = tapRhythm(run, (run.sequence[1] + 1) % config.pads, inputAt + 100);
  assert.equal(wrong.ok, true);
  assert.equal(wrong.correct, false);
  assert.equal(wrong.ended, true, '間違えても終了しない');
  assert.equal(rhythmScore(run), 0, '間違えた段階がスコアに入っている');
  assert.equal(run.ended, true);
  assert.equal(tapRhythm(run, 0, inputAt + 200).ok, false, '終了後も押せる');
  assert.equal(stepRhythm(run, inputAt + 500).length, 0);
});

test('v38: 段階クリア後は1音ずつ伸び、最大10音をクリアしたら終了', () => {
  const run = createRhythmRun({ config, rng: fixed(0.1), now: 0 });
  // 10音の段階を入力中にする（最大音数の終了条件を見る）
  run.sequence = Array.from({ length: config.maxLength }, (_, index) => index % config.pads);
  run.length = config.maxLength;
  run.stage = 8;
  run.phase = 'input';
  run.inputIndex = 0;
  let result = null;
  for (const [index, pad] of run.sequence.entries()) {
    result = tapRhythm(run, pad, 1000 + index * 100);
    assert.equal(result.correct, true, `${index + 1}音目が正解にならない`);
    assert.equal(result.ended, index === config.maxLength - 1, `${index + 1}音目の終了判定が違う`);
  }
  assert.equal(run.ended, true);
  assert.equal(rhythmScore(run), 9, '10音をクリアしたら9段階目');
  assert.equal(rewardFor('rhythm', rhythmScore(run)), 7);
});

test('v38: 40秒で時間切れ（再生中でも終了・スコアはクリア段階）', () => {
  const run = createRhythmRun({ config, rng: fixed(0.2), now: 0 });
  const inputAt = advanceToInput(run, 0);
  tapRhythm(run, run.sequence[0], inputAt + 10);
  // 段階はまだクリアしていない
  const events = stepRhythm(run, 40000);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'end');
  assert.equal(events[0].reason, 'time');
  assert.equal(rhythmScore(run), 0);
  assert.equal(run.ended, true);
  assert.equal(stepRhythm(run, 40100).length, 0);
});

test('v38: 進み具合（何音目か）とスコアの取り出し', () => {
  const run = createRhythmRun({ config, rng: seq(0.1, 0.4), now: 0 });
  const inputAt = advanceToInput(run, 0);
  assert.deepEqual(rhythmProgress(run), { input: 0, length: 2 });
  tapRhythm(run, run.sequence[0], inputAt + 10);
  assert.deepEqual(rhythmProgress(run), { input: 1, length: 2 });
  assert.equal(rhythmScore(run), 0);
});

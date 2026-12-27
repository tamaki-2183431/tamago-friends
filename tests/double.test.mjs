import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAME_CONFIG, GAMES } from '../data/games.js';
import { questionFor, createDoubleRun, answerDouble, timeoutDouble, doubleScore, formatKanjiNumber } from '../js/game/double.js';

const config = GAME_CONFIG.double;

test('v91 ばいばいクイズ: 問いは 1+1 から どんどん ばいになる', () => {
  const q0 = questionFor(0, () => 0);
  assert.equal(q0.a, 1);
  assert.equal(q0.b, 1);
  assert.equal(q0.answer, 2);
  const q5 = questionFor(5, () => 0);
  assert.equal(q5.a, 32);
  assert.equal(q5.b, 32);
  assert.equal(q5.answer, 64);
});

test('v91 ばいばいクイズ: 選択肢は3つ・重なりなし・正解を必ず含む', () => {
  for (let level = 0; level <= 20; level += 1) {
    const q = questionFor(level, Math.random);
    assert.equal(q.choices.length, 3);
    assert.equal(new Set(q.choices).size, 3);
    assert.ok(q.choices.includes(q.answer));
    assert.equal(q.choices[q.correctIndex], q.answer);
  }
});

test('v91 ばいばいクイズ: 正解するとレベル・ペット・スコアがばいずつ増える', () => {
  const run = createDoubleRun({ config, rng: () => 0, now: 1000 });
  assert.equal(run.level, 0);
  assert.equal(run.pets, 1);
  assert.equal(run.hearts, config.hearts);
  const r1 = answerDouble(run, 2);
  assert.equal(r1.correct, true);
  assert.equal(run.level, 1);
  assert.equal(run.pets, 2);
  assert.equal(doubleScore(run), 2);
  const r2 = answerDouble(run, 4);
  assert.equal(run.level, 2);
  assert.equal(run.pets, 4);
  assert.equal(doubleScore(run), 4);
  assert.equal(r2.ended, false);
});

test('v91 ばいばいクイズ: まちがえるとハートがへり、コンボが0に戻る', () => {
  const run = createDoubleRun({ config, rng: () => 0, now: 0 });
  answerDouble(run, 2);
  const r = answerDouble(run, 999);
  assert.equal(r.correct, false);
  assert.equal(run.hearts, config.hearts - 1);
  assert.equal(run.combo, 0);
  assert.equal(run.level, 1);
  assert.equal(run.question.level, 1);
  assert.equal(r.ended, false);
});

test('v91 ばいばいクイズ: ハートが0になったらおわり・時間切りも同じ', () => {
  const run = createDoubleRun({ config, rng: () => 0, now: 0 });
  timeoutDouble(run);
  timeoutDouble(run);
  const r = timeoutDouble(run);
  assert.equal(run.hearts, 0);
  assert.equal(r.ended, true);
  assert.equal(run.ended, true);
  assert.equal(run.clear, false);
});

test('v92 ばいばいクイズ: カンストはなく ハートがなくなるまで どこまでも ばいになる', () => {
  assert.ok(!('maxLevel' in config), 'maxLevel は撤廃済みのはず');
  const run = createDoubleRun({ config, rng: () => 0, now: 0 });
  for (let level = 0; level < 16; level += 1) {
    const r = answerDouble(run, run.question.answer);
    assert.equal(r.correct, true);
    assert.equal(r.ended, false);
    assert.equal(run.level, level + 1);
    assert.equal(run.pets, 2 ** (level + 1));
  }
  assert.equal(run.pets, 65536);
  assert.equal(doubleScore(run), 65536);
  const last = timeoutDouble(run);
  assert.equal(last.ended, false);
  assert.equal(run.hearts, config.hearts - 1);
});

test('v91 ばいばいクイズ: 一覧に登録されている', () => {
  const entry = GAMES.find((game) => game.id === 'double');
  assert.ok(entry, 'GAMES に double がない');
  assert.equal(entry.ready, true);
  assert.equal(config.hearts, 3);
  assert.ok(config.fullSizePets >= 128, 'fullSizePets は 1匹ずつはっきり描く上限');
  assert.ok(config.petMinPx > 0 && config.maxRenderPets > config.fullSizePets);
  assert.ok(config.rewards.length >= 4);
});

test('v94 結果画面の「nびき」は 万・億・兆・京 の漢字単位表記', () => {
  // 小さいうちは今までどおりの数字
  assert.equal(formatKanjiNumber(0), '0');
  assert.equal(formatKanjiNumber(16), '16');
  assert.equal(formatKanjiNumber(9999), '9999');
  // 単位つき（4けたごと・0の位は飛ばす）
  assert.equal(formatKanjiNumber(10000), '1万');
  assert.equal(formatKanjiNumber(131072), '13万1072');
  assert.equal(formatKanjiNumber(2 ** 24), '1677万7216');
  assert.equal(formatKanjiNumber(2 ** 40), '1兆995億1162万7776');
  assert.equal(formatKanjiNumber(2 ** 44), '17兆5921億8604万4416');
  // スクショで出ていた 2の60じょう
  assert.equal(formatKanjiNumber(2 ** 60), '115京2921兆5046億684万6976');
});

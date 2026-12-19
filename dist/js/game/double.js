/**
 * ばいばいクイズ（v91）の**ロジックだけ**。画面は js/ui/games.js の openDoubleGame。
 * - 問いは 1+1、2+2、4+4…（level の数を足すと答えは ばい: 2^(level+1)）
 * - 選択肢は3つ: せいかい・まちがい2つ（問いの数をそのまま選ぶ 2^level と 3・2^level）
 * - 正解すると ペットの数（= 2^level）が ばい になる。まちがえ・時間切りで ハートを1つなくす
 * - スコア = 正解の問いの答え × コンボ（最大4）。画面・時間の扱いは ui 側
 */

/** level の問いを作る（選択肢は3つ・シャッフル付き・正解の場所も返す） */
export function questionFor(level, rng = Math.random) {
  const safeLevel = Math.max(0, Math.round(Number(level) || 0));
  const operand = 2 ** safeLevel;
  const answer = operand * 2;
  const choices = [answer, operand, operand * 3];
  const random = typeof rng === 'function' ? rng : Math.random;
  for (let index = choices.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const tmp = choices[index];
    choices[index] = choices[swap];
    choices[swap] = tmp;
  }
  return { level: safeLevel, a: operand, b: operand, answer, choices, correctIndex: choices.indexOf(answer) };
}

/** プレイの入れ物。ハート・スコア・ペットの数（=2^level）を持ち、question は今の問い */
export function createDoubleRun({ config, rng = Math.random, now = 0 } = {}) {
  return {
    config,
    level: 0,
    score: 0,
    combo: 0,
    bestCombo: 0,
    hearts: Math.max(1, Math.round(config?.hearts ?? 3)),
    pets: 1,
    ended: false,
    clear: false,
    question: questionFor(0, rng),
    /** 制限時間の締切は ui 側が render のたびに設定する（演出の間は止めるため） */
    deadline: now + (config?.questionMs ?? 5000),
  };
}

/** 答える。正解は level+1・ペットばい・スコア加算。まちがえは ハート-1で 同じlevelを出し直す */
export function answerDouble(run, choice) {
  if (run.ended) return { ok: false, correct: false, ended: true, clear: run.clear === true };
  const correct = Number(choice) === run.question.answer;
  if (correct) {
    run.combo += 1;
    run.bestCombo = Math.max(run.bestCombo, run.combo);
    run.score += run.question.answer * Math.min(run.combo, 4);
    run.level += 1;
    run.pets = 2 ** run.level;
    run.question = questionFor(run.level);
    if (run.level >= (run.config?.maxLevel ?? 12)) {
      run.ended = true;
      run.clear = true;
    }
  } else {
    run.combo = 0;
    run.hearts -= 1;
    run.question = questionFor(run.level);
    if (run.hearts <= 0) run.ended = true;
  }
  return { ok: true, correct, ended: run.ended, clear: run.clear === true };
}

/** 時間切りは まちがえ と同じ扱い（ハート-1・同じlevelを出し直す） */
export function timeoutDouble(run) {
  if (run.ended) return { ok: false, correct: false, ended: true, clear: run.clear === true };
  run.combo = 0;
  run.hearts -= 1;
  run.question = questionFor(run.level);
  if (run.hearts <= 0) run.ended = true;
  return { ok: true, correct: false, ended: run.ended, clear: run.clear === true };
}

export function doubleScore(run) {
  return run.score;
}

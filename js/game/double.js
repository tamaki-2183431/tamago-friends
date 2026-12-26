/**
 * ばいばいクイズ（v91）の**ロジックだけ**。画面は js/ui/games.js の openDoubleGame。
 * - 問いは 1+1、2+2、4+4…（level の数を足すと答えは ばい: 2^(level+1)）
 * - 選択肢は3つ: せいかい・まちがい2つ（問いの数をそのまま選ぶ 2^level と 3・2^level）
 * - 正解すると ペットの数（= 2^level）が ばい になる。まちがえ・時間切りで ハートを1つなくす
 * - カンストはなし（v92）: 正解し続けるかぎり level・ペットは どこまでも ばいになる
 * - スコア = 最終的なペットの数（2のn乗）。こどもが計算で出した答えが そのまま 得点（v93）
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
    run.level += 1;
    run.pets = 2 ** run.level;
    /** v93: スコア＝最後に出た答え＝ペットの数（2のn乗） */
    run.score = run.pets;
    run.question = questionFor(run.level);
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

/**
 * v94: 大きな数を 万・億・兆・京 の単位付きで出す（結果画面の「nびき になったよ」用）。
 * こどもは単位の大きな数字が大好き — 「115京2921兆5046億684万6976」で達成感を。
 * 4けたごとに区切り、0 の位は飛ばす（1兆0001億 → 1兆1億）。1万未満は今までどおりの数字。
 */
const KANJI_UNITS = ['', '万', '億', '兆', '京'];
export function formatKanjiNumber(value) {
  const number = Math.floor(Math.max(0, Number(value) || 0));
  if (number < 10000) return String(number);
  const groups = [];
  let rest = number;
  while (rest > 0) {
    groups.push(rest % 10000);
    rest = Math.floor(rest / 10000);
  }
  let out = '';
  for (let i = groups.length - 1; i >= 0; i -= 1) {
    if (groups[i] === 0) continue;
    out += `${groups[i]}${KANJI_UNITS[i] ?? ''}`;
  }
  return out || '0';
}

/** v103: ゲーム画面の表示用（1万以上は漢字単位で折り返さない。1万未満はカンマ付き） */
export function formatGameCount(value) {
  const number = Math.floor(Math.max(0, Number(value) || 0));
  if (number >= 10000) return formatKanjiNumber(number);
  return number.toLocaleString('ja-JP');
}

/** v103: ばいばいクイズの桁到達演出リスト（小さい順） */
export const DOUBLE_MILESTONES = [
  { value: 100, se: 'ms100' },
  { value: 1000, se: 'ms1000' },
  { value: 10000, se: 'ms1man' },
  { value: 100000000, se: 'ms1oku' },
  { value: 1000000000000, se: 'ms1chou' },
  { value: 10000000000000000, se: 'ms1kei' },
];

/** v103: pets匹 が到達した、まだ発表していない最大のマイルストーン。なければ null */
export function milestoneFor(pets, claimed) {
  const count = Math.max(0, Math.floor(Number(pets) || 0));
  const seen = Array.isArray(claimed) ? claimed : [];
  let hit = null;
  for (const item of DOUBLE_MILESTONES) {
    if (count >= item.value && !seen.includes(item.value)) hit = item;
  }
  return hit;
}

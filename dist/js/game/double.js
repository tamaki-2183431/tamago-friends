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
const KANJI_UNITS = ['', '万', '億', '兆', '京', '垓', '秭', '穣', '溝', '澗', '正', '載', '極', '恒河沙', '阿僧祇', '那由他', '不可思議', '無量大数'];
export function formatKanjiNumber(value) {
  const number = Math.floor(Math.max(0, Number(value) || 0));
  if (number < 10000) return String(number);
  /** v107: BigInt で4けた区切りにする（大きい数も桁ぐずれしない。ゲームのペット数は2の累乗で常に正確） */
  const groups = [];
  let rest = BigInt(number);
  while (rest > 0n) {
    groups.push(Number(rest % 10000n));
    rest /= 10000n;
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

/** v107: 桁の単位ごとの到達演出リスト（十〜無量大数の20種・小さい順。label は floating point で崩れない正しい表記） */
export const DOUBLE_MILESTONES = [
  { value: 10, label: '10', se: 'ms10' },
  { value: 100, label: '100', se: 'ms100' },
  { value: 1000, label: '1000', se: 'ms1000' },
  { value: 1e4, label: '1万', se: 'ms1man' },
  { value: 1e8, label: '1億', se: 'ms1oku' },
  { value: 1e12, label: '1兆', se: 'ms1chou' },
  { value: 1e16, label: '1京', se: 'ms1kei' },
  { value: 1e20, label: '1垓', se: 'ms1gai' },
  { value: 1e24, label: '1秭', se: 'ms1jo' },
  { value: 1e28, label: '1穣', se: 'ms1jou' },
  { value: 1e32, label: '1溝', se: 'ms1kou' },
  { value: 1e36, label: '1澗', se: 'ms1kan' },
  { value: 1e40, label: '1正', se: 'ms1sei' },
  { value: 1e44, label: '1載', se: 'ms1sai' },
  { value: 1e48, label: '1極', se: 'ms1goku' },
  { value: 1e52, label: '1恒河沙', se: 'ms1gousha' },
  { value: 1e56, label: '1阿僧祇', se: 'ms1asougi' },
  { value: 1e60, label: '1那由他', se: 'ms1nayuta' },
  { value: 1e64, label: '1不可思議', se: 'ms1fukashigi' },
  { value: 1e68, label: '1無量大数', se: 'ms1muryou' },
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

/**
 * v117: 世界変化。ペットの数が 大きなけたに届くと モーダル内の世界が入れかわる。
 * - 1兆=おうごん世界 → 1京=てんくう世界 → 1垓=オーロラ世界 → 1極=うちゅう世界
 *   → 1不可思議=いじげん世界 → 1無量大数=そうせ世界
 * - 判定は BigInt（2^level を正確に比べる。2の53じょうを超えても桁がぐずれない）
 * - image は アプリのルートからの 相対パス（ui 側が import.meta.url で解決する）
 */
export const DOUBLE_WORLDS = [
  { id: 'golden', name: 'おうごん世界', threshold: 10n ** 12n, image: 'assets/worlds/01_cho_golden.webp' },
  { id: 'sky', name: 'てんくう世界', threshold: 10n ** 16n, image: 'assets/worlds/02_kei_sky.webp' },
  { id: 'aurora', name: 'オーロラ世界', threshold: 10n ** 20n, image: 'assets/worlds/03_gai_aurora.webp' },
  { id: 'cosmos', name: 'うちゅう世界', threshold: 10n ** 48n, image: 'assets/worlds/04_goku_cosmos.webp' },
  { id: 'dimension', name: 'いじげん世界', threshold: 10n ** 64n, image: 'assets/worlds/05_fukashigi_dimension.webp' },
  { id: 'creation', name: 'そうせ世界', threshold: 10n ** 68n, image: 'assets/worlds/06_muryoutaisuu_creation.webp' },
];

/** level（ペット=2^level）から いま いる世界の番号。どこにも届いていなければ -1（現行背景のまま） */
export function worldIndexForLevel(level) {
  const safeLevel = Math.floor(Number(level));
  if (!Number.isFinite(safeLevel) || safeLevel < 0) return -1;
  const pets = 2n ** BigInt(safeLevel);
  let hit = -1;
  for (let index = 0; index < DOUBLE_WORLDS.length; index += 1) {
    if (pets >= DOUBLE_WORLDS[index].threshold) hit = index;
  }
  return hit;
}

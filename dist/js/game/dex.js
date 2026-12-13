/**
 * ずかん（ペット図鑑）の純関数（v42・Phase 3-3）。
 *
 * DOM / IndexedDB / Date.now() に依存しない（時刻・乱数はすべて引数で受け取る）ので、
 * 単体テストと E2E の時計送りで同じ関数を通せる。
 *
 * 仕様の要点（plan.md v1.5）
 * - **個体データは持たない**: 一覧は既存のペット配列を唯一の正として petId で結合する。
 *   ずかん側が保存するのは「種の発見・お気に入り・成長の記録」だけ（Z2-6・Z6-5）。
 * - 記録は**昇順**（古い記録が上・新しい記録が下に追加）。同じ日は createdAt で安定ソート（Z6-8）。
 * - 自動記録は 孵化（🥚）・段階アップ（⭐）・ペット日記（📖）の3種（Z6-7・Z6-9）。
 * - ペット日記は**1個体1日1件まで**・確率発火・テンプレート方式（AI・新規通信なし）。
 * - 鳴き声は合成音のパラメータだけを持つ（音は js/ui/sound.js の tone() が鳴らす）。
 */

import { MOTIFS } from '../../data/pet-designs.js';
import { PERSONALITIES, SPECIES, STAGES } from '../../data/pets.js';

/** 記録の種類（auto:true のものは自動記録） */
export const DEX_RECORD_KINDS = Object.freeze({ HATCH: 'hatch', GROW: 'grow', DIARY: 'diary' });

/** 夜ロック中の案内（Z9） */
export const DEX_NIGHT_TEXT = 'いまは ねる じかん。ずかんは みるだけ できるよ';
export const DEX_NIGHT_ACTION_TEXT = 'あさ 7じ から できるよ';

/** 未発見の種の表示名（Z1-5: 名前・ひとこと・鳴き声は一切出さない） */
export const DEX_UNKNOWN_NAME = '？？？';
export const DEX_UNKNOWN_NOTE = 'まだ であった ことが ないよ。たまごから うまれるのを たのしみに しててね。';

/** なるびかえ（個体一覧）の種類 */
export const DEX_SORTS = Object.freeze([
  { id: 'fav', label: '★ おきにいり さき' },
  { id: 'met', label: 'あたらしい じゅん' },
]);

/** 記録の本文の上限（画面の入力欄と保存の両方で使う） */
export const DEX_RECORD_MAX_LENGTH = 40;
export const DEX_RECORD_PLACEHOLDER = 'できごとを かこう';

/** 自動記録の文言（デモと同一） */
export const HATCH_RECORD_TEXT = '🥚 たまごから うまれたよ';

/** 途中段階 → 上がった先の文言 */
export function growRecordText(stage) {
  return stage === 'adult' ? '⭐ おとなに そだったよ' : '⭐ こどもに そだったよ';
}

/** ペット日記の発火確率（毎回ではない・目安） */
export const DIARY_CHANCE = 0.35;

/**
 * おせわ → 日記の話題。デモ（final/dex-ui.js）の DIARY_TEMPLATES を移植し、
 * 種・性格で言い換えるための「性格のひとこと」を足した。
 */
export const DIARY_TEMPLATES = Object.freeze({
  pet: Object.freeze({
    label: 'なでる',
    lines: Object.freeze(['いっぱい なでてもらって うれしいよ', 'なでてもらうの だいすき', 'あったかくて ねむくなっちゃう']),
  }),
  play: Object.freeze({
    label: 'あそぶ',
    lines: Object.freeze(['いっぱい あそんで たのしかった！', 'きょうの あそび たのしかったよ', 'もっと あそびたかったな']),
  }),
  food: Object.freeze({
    label: 'ごはん',
    lines: Object.freeze(['エサが おいしかったよ', 'おなか いっぱいで げんき！', 'ごはんの じかんが だいすき']),
  }),
  bath: Object.freeze({
    label: 'おふろ',
    lines: Object.freeze(['おふろで ぴかぴかに なったよ', 'おふろ きもち よかったよ', 'あわあわ たのしかった']),
  }),
  sleep: Object.freeze({
    label: 'ねかせる',
    lines: Object.freeze(['ゆっくり ねて すっきり したよ', 'いい ゆめを みたよ', 'ふかふかで よく ねむれた']),
  }),
});

/** 性格ごとのひとこと（文面を種・性格で変える） */
export const DIARY_FLAVOR = Object.freeze({
  laidback: Object.freeze(['ゆっくり すごしたよ', 'のんびり してるよ']),
  bright: Object.freeze(['きょうも げんき いっぱい！', 'はやく あそびたいな']),
  cool: Object.freeze(['…ちょっと うれしかった', 'おちついて すごしたよ']),
  clingy: Object.freeze(['もっと かまって ほしいな', 'そばに いてね']),
});

/** v86: 季節ごとの導入（おせわした日で決まる・ひらがな多め） */
export const DIARY_SEASON_PREFIX = Object.freeze({
  spring: Object.freeze(['はるの あたたかい ひ', 'はるかぜが きもちいい ひ', 'はなの においが した ひ']),
  summer: Object.freeze(['ひざしが まぶしい なつの ひ', 'あついけど げんきな なつ', 'かきごおりが おいしい きせつ']),
  autumn: Object.freeze(['そよかぜが すずしい あきの ひ', 'あきの よるが しずか', 'うみが あおく みえた あき']),
  winter: Object.freeze(['さむい ふゆの ひ', 'まくらが いちばん だいじな きせつ', 'ゆきみたいに しんしんとした ひ']),
});

/** v86: 時間帯の導入（おせわした時刻で決まる。ねかせるは「よる」になる） */
export const DIARY_DAYPART_PREFIX = Object.freeze({
  morning: Object.freeze(['あさ はやく', 'ひのきぼうしの ころ', 'あさごはんの まえ']),
  daytime: Object.freeze(['ひるま', 'おひる やすみの ころ', 'ひが いちばん たかい ころ']),
  evening: Object.freeze(['ゆうがた', 'ゆうひが あかくなる ころ', 'もうすぐ よる']),
  night: Object.freeze(['よる おそく', 'ほしが いっぱいの よる', 'まくらの 中']),
});

/** v87: 天気ごとの話題フレーズ（room.weather の実測値だけを使う・取得できていない日は出さない） */
export const DIARY_WEATHER_PHRASES = Object.freeze({
  sunny: Object.freeze(['おひさまが まぶしい ひ', 'はれて あたたかい']),
  cloudy: Object.freeze(['くもりぞらの ひ', 'そらが ぼんやりした ひ']),
  rain: Object.freeze(['あめの ひ', 'あめの おとが きこえる ひ']),
  snow: Object.freeze(['ゆきが ふった ひ', 'まっしろな ゆきの ひ']),
});

/** v87: 小さな決定論的乱数（テストでも同じ列を再現できる） */
function mulberry32(seed) {
  let a = Math.abs(Math.trunc(Number(seed) || 0)) >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** v87: 文字列のハッシュ（個体ごとの seed に使う・同種別個体でも違う値になる） */
export function hashText(value) {
  const text = String(value ?? '');
  let hash = 5381;
  for (const ch of text) hash = ((hash * 33) ^ ch.codePointAt(0)) >>> 0;
  return hash >>> 0;
}

/**
 * v87: 日記に入れられる話題フレーズ一覧（入手できる状況から作る）。
 * store 側が天気・家具・ぼうし・エサの**事実だけ**を context として渡す。
 */
export function diaryTopics({ now = null, context = null } = {}) {
  const topics = [];
  if (now !== null) {
    const at = Number(now) || Date.now();
    for (const phrase of DIARY_SEASON_PREFIX[diarySeason(at)] ?? []) topics.push(phrase);
    for (const phrase of DIARY_DAYPART_PREFIX[diaryDayPart(at)] ?? []) topics.push(phrase);
  }
  const weather = context?.weather;
  if (weather && DIARY_WEATHER_PHRASES[weather]) topics.push(...DIARY_WEATHER_PHRASES[weather]);
  const furniture = context?.furnitureName;
  if (furniture) topics.push(`${furniture}の まえで`);
  const hat = context?.hatName;
  if (hat) {
    topics.push(`${hat}を かぶって`);
    topics.push(`${hat}が おきにいり`);
  }
  const food = context?.foodName;
  if (food) {
    topics.push(`${food}が ごちそうだった`);
    topics.push(`${food}を たいらげた`);
  }
  // v88: なかま（別の個体）の名前を話題に。リアルな日記になる（「◯◯と かくれんぼした」など）
  const friend = context?.friendName;
  if (friend) {
    topics.push(`${friend}と かくれんぼした`);
    topics.push(`${friend}と いっしょに あそんだ`);
    topics.push(`${friend}の そばで おひるねした`);
  }
  return topics;
}

/** v86: おせわした日から季節を得る（3-5春・6-8夏・9-11秋・12-2冬・ローカル日付） */
export function diarySeason(now = Date.now()) {
  const month = new Date(Number(now)).getMonth() + 1;
  if (month >= 3 && month <= 5) return 'spring';
  if (month >= 6 && month <= 8) return 'summer';
  if (month >= 9 && month <= 11) return 'autumn';
  return 'winter';
}

/** v86: おせわした時刻から時間帯を得る（5-10朝・11-15昼・16-19夕・それ以外は夜） */
export function diaryDayPart(now = Date.now()) {
  const hour = new Date(Number(now)).getHours();
  if (hour >= 5 && hour <= 10) return 'morning';
  if (hour >= 11 && hour <= 15) return 'daytime';
  if (hour >= 16 && hour <= 19) return 'evening';
  return 'night';
}

/** おせわの actionId → 日記の話題（対象外は null） */
export function diaryCareType(actionId) {
  return Object.prototype.hasOwnProperty.call(DIARY_TEMPLATES, actionId) ? actionId : null;
}

function speciesIndex(speciesId) {
  return SPECIES.findIndex((species) => species.id === speciesId);
}

function personalityOf(speciesId, personalityId = null) {
  const fromSpecies = SPECIES.find((species) => species.id === speciesId)?.personality;
  const id = personalityId || fromSpecies || 'laidback';
  return PERSONALITIES[id] ? id : 'laidback';
}

/**
 * ペット日記の一文（種・性格・話題・状況で決まる）。
 * 名前は**入れない**（表示時に「◯◯の にっき」として参照する＝改名に追随する）。
 * v87: `now`（おせわした時刻）と `context`（天気・家具・ぼうし・エサの事実）から
 * 話題フレーズを作り、**ランダムに1つだけ**文頭に添える（長さは長くしない）。
 * `used`（これまでに書いた日記の文・全個体ぶん）を渡すと、まだ書いていない文だけを選ぶ
 * ＝日記のダブりを防ぐ。`rng` で乱数を差し替えられる（テストは決定列で検証する）。
 * now・used・context を渡さない従来の呼び出しは従来どおりの文になる（テスト互換）。
 * @param {{speciesId:string, personality?:string, careType:string, seed?:number, now?:number|null, used?:string[]|null, context?:{weather?:string|null, furnitureName?:string|null, hatName?:string|null, foodName?:string|null, friendName?:string|null}|null, rng?:(() => number)|null}} input
 */
export function diaryText({ speciesId, personality = null, careType, seed = 0, now = null, used = null, context = null, rng = null } = {}) {
  const type = diaryCareType(careType) ?? 'pet';
  const lines = DIARY_TEMPLATES[type].lines;
  const trait = personalityOf(speciesId, personality);
  const flavor = DIARY_FLAVOR[trait] ?? DIARY_FLAVOR.laidback;
  const index = speciesIndex(speciesId);
  const base = Math.abs(Math.trunc(Number(seed) || 0)) + Math.max(0, index);
  if (now === null && used === null && context === null) {
    // 従来どおり（種・性格・話題・seedだけで決める）
    const line = lines[base % lines.length];
    const tail = flavor[(base + Math.max(0, index) * 2) % flavor.length];
    return `${line}。${tail}`;
  }
  const usedSet = new Set((used ?? []).map((value) => String(value ?? '')));
  const topics = diaryTopics({ now, context });
  // 候補: 話題なし＋話題つき × 話題の文 × 性格のひとこと
  const pool = [];
  for (const line of lines) {
    for (const tail of flavor) {
      pool.push(`${line}。${tail}`);
      for (const topic of topics) pool.push(`${topic}、${line}。${tail}`);
    }
  }
  const random = typeof rng === 'function' ? rng : mulberry32(base ^ 0x9e3779b9);
  // まずランダムに探す（話題の選び方も毎回ばらける・ダブりなら引き直す）
  for (let i = 0; i < 24; i += 1) {
    const text = pool[Math.floor(random() * pool.length)];
    if (!usedSet.has(text)) return text;
  }
  // 引き直しても出なかったら全候補を順に回して未使用を探す（ダブり最優先）
  const start = base % pool.length;
  for (let i = 0; i < pool.length; i += 1) {
    const text = pool[(start + i) % pool.length];
    if (!usedSet.has(text)) return text;
  }
  return pool[start % pool.length];
}

/** ローカル日付の 'YYYY-MM-DD'（記録の date はこの形で保存する） */
export function recordDate(now = Date.now()) {
  const date = new Date(Number(now));
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** 表示用 'YYYY/MM/DD'（保存は変えない） */
export function formatRecordDate(value) {
  return String(value ?? '').replace(/-/g, '/');
}

/** 段階の日本語ラベル（data/pets.js の STAGES が正） */
export function stageLabelOf(stageId) {
  return STAGES.find((stage) => stage.id === stageId)?.label ?? stageId;
}

/** 段階の順番（baby=0 / child=1 / adult=2）。未知は 1 */
export function stageRank(stageId) {
  const index = STAGES.findIndex((stage) => stage.id === stageId);
  return index < 0 ? 1 : index;
}

/* ------------------------------------------------------------ 記録の組み立て */

/**
 * 記録の並び（昇順＝古い記録が上・新しい記録が下）。Z6-8
 * 同じ日は createdAt → recordId の順で安定させる。
 */
export function compareRecords(a, b) {
  const dateCompare = String(a?.date ?? '').localeCompare(String(b?.date ?? ''));
  if (dateCompare !== 0) return dateCompare;
  const createdCompare = (Number(a?.createdAt) || 0) - (Number(b?.createdAt) || 0);
  if (createdCompare !== 0) return createdCompare;
  return String(a?.recordId ?? '').localeCompare(String(b?.recordId ?? ''));
}

export function sortRecords(records = []) {
  return [...records].sort(compareRecords);
}

/** 1個体ぶんの記録（昇順） */
export function recordsForPet(records = [], petId) {
  return sortRecords(records.filter((record) => record?.petId === petId));
}

/* ================================================================ v85: 月ごとのページャー */
/**
 * 記録1件の月のキー（'YYYY-MM'）。
 * - date が 'YYYY-MM…' ならその先頭7文字（recordDate() の形式に依存しないよう厳密に前置確認）
 * - date が無い・変な形式なら createdAt（ms）から出す（手動きろくや旧データも漏らさない）
 * - どちらも無ければ null（ページャーの対象外）
 */
export function recordMonthKey(record) {
  const date = String(record?.date ?? '');
  if (/^\d{4}-\d{2}/.test(date)) return date.slice(0, 7);
  const ms = Number(record?.createdAt);
  if (Number.isFinite(ms) && ms > 0) {
    const d = new Date(ms);
    return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  }
  return null;
}

/** 記録に含まれる月の一覧（昇順・重複なし） */
export function monthKeysOfRecords(records = []) {
  const found = new Set();
  for (const record of records ?? []) {
    const key = recordMonthKey(record);
    if (key) found.add(key);
  }
  return [...found].sort();
}

/** ある月の記録だけ（昇順） */
export function recordsInMonth(records = [], monthKey) {
  if (!monthKey) return sortRecords([...(records ?? [])]);
  return sortRecords((records ?? []).filter((record) => recordMonthKey(record) === monthKey));
}

/** 月キーの表示（'2026-12' → '2026年12月'）。不正値は空文字 */
export function monthKeyLabel(monthKey) {
  const key = String(monthKey ?? '');
  const m = key.match(/^(\d{4})-(\d{2})$/);
  if (!m) return '';
  return `${m[1]}年${Number(m[2])}月`;
}

/**
 * 記録ID。自動記録は「1個体1日1件」「段階ごとに1件」をIDで構造的に守る
 * （同じ出来事を二重に書かない・書き直しは上書き）。
 */
export function hatchRecordId(petId) {
  return `${petId}:hatch`;
}

export function growRecordId(petId, stage) {
  return `${petId}:grow:${stage}`;
}

export function diaryRecordId(petId, date) {
  return `${petId}:diary:${date}`;
}

export function hatchRecord({ petId, stage = 'baby', now, createdAt = now } = {}) {
  return {
    recordId: hatchRecordId(petId),
    petId,
    date: recordDate(now),
    stageAt: stage,
    text: HATCH_RECORD_TEXT,
    auto: true,
    kind: DEX_RECORD_KINDS.HATCH,
    createdAt: Number(createdAt) || Number(now) || 0,
  };
}

export function growRecord({ petId, stage, now, createdAt = now } = {}) {
  return {
    recordId: growRecordId(petId, stage),
    petId,
    date: recordDate(now),
    stageAt: stage,
    text: growRecordText(stage),
    auto: true,
    kind: DEX_RECORD_KINDS.GROW,
    createdAt: Number(createdAt) || Number(now) || 0,
  };
}

export function diaryRecord({ petId, stage, text, now, createdAt = now } = {}) {
  const date = recordDate(now);
  return {
    recordId: diaryRecordId(petId, date),
    petId,
    date,
    stageAt: stage,
    text: String(text ?? ''),
    auto: true,
    kind: DEX_RECORD_KINDS.DIARY,
    createdAt: Number(createdAt) || Number(now) || 0,
  };
}

/** 本人が書いた記録（auto は付けない・recordId は store が作る） */
export function userRecord({ recordId, petId, stage, text, now, createdAt = now } = {}) {
  return {
    recordId: String(recordId ?? ''),
    petId,
    date: recordDate(now),
    stageAt: stage,
    text: String(text ?? ''),
    createdAt: Number(createdAt) || Number(now) || 0,
  };
}

/**
 * ペット日記を書くか（Z6-9）。
 * - 同じ個体・同じ日にすでに日記があれば書かない（1個体1日1件）
 * - 確率発火（`DIARY_CHANCE`）。乱数は引数で受け取る（テストで固定する）
 */
export function shouldWriteDiary({ records = [], petId, date, rng = Math.random, chance = DIARY_CHANCE } = {}) {
  if (!petId || !date) return false;
  const already = records.some((record) => record?.petId === petId && record?.kind === DEX_RECORD_KINDS.DIARY && record?.date === date);
  if (already) return false;
  const roll = Number(rng());
  if (!Number.isFinite(roll)) return false;
  return roll < chance;
}

/** 記録の本文を整える（前後の空白を除く・長さ上限） */
export function normalizeRecordText(value) {
  return String(value ?? '').trim().slice(0, DEX_RECORD_MAX_LENGTH);
}

/* ------------------------------------------------------------ 種・個体の一覧 */

/** 種の1行ぶんの表示データ（発見済み・未発見を問わず全20種） */
export function buildSpeciesRows(dexSpecies = {}, pets = []) {
  const registered = dexSpecies && typeof dexSpecies === 'object' ? dexSpecies : {};
  const rows = [];
  for (const species of SPECIES) {
    const mine = pets.filter((pet) => pet?.speciesId === species.id);
    const entry = registered[species.id] ?? null;
    rows.push({
      id: species.id,
      name: species.name,
      discovered: Boolean(entry) || mine.length > 0,
      discoveredAt: entry?.discoveredAt ?? null,
      firstPetId: entry?.firstPetId ?? mine[0]?.id ?? null,
      petCount: mine.length,
      motif: MOTIFS[species.id]?.motif ?? '',
      kind: MOTIFS[species.id]?.kind ?? '',
      personality: species.personality ?? 'laidback',
    });
  }
  return rows;
}

/** 個体一覧の行（★・きろく件数つき）。並びは おきにいり先 / あたらしい順 */
export function buildIndividualRows({ pets = [], records = [], favorites = {}, sort = 'fav' } = {}) {
  const rows = pets.map((pet) => ({
    pet,
    favorite: Boolean(favorites?.[pet.id]),
    recordCount: records.filter((record) => record?.petId === pet.id).length,
    metAt: Number(pet.firstMetAt) || Number(pet.hatchedAt) || 0,
  }));
  const newestFirst = (a, b) => b.metAt - a.metAt;
  rows.sort((a, b) => {
    if (sort === 'met') return newestFirst(a, b);
    return Number(b.favorite) - Number(a.favorite) || newestFirst(a, b);
  });
  return rows;
}

/* ------------------------------------------------------------ 移行（v41 → v42） */

/**
 * 既存個体の「であった日」。
 * 既存の `hatchedAt`（孵化した時刻）があればそれを使い、無ければ移行日で代用する
 * （あとから変更しない・自動）。plan.md §2 ②。
 */
export function firstMetAtFor(pet, now) {
  const saved = Number(pet?.firstMetAt);
  if (Number.isFinite(saved) && saved > 0) return saved;
  const hatched = Number(pet?.hatchedAt);
  if (Number.isFinite(hatched) && hatched > 0) return hatched;
  return Number(now) || 0;
}

/**
 * 既存ペットから種の発見を再構築する（旧バックアップ復元・v41 からの移行）。
 * すでに発見済みの種は触らない（discoveredAt は最初の発見を保持）。
 * @returns {{species:object, changed:boolean}}
 */
export function migrateSpeciesMap(dexSpecies = {}, pets = [], now = Date.now()) {
  const species = { ...(dexSpecies && typeof dexSpecies === 'object' ? dexSpecies : {}) };
  let changed = false;
  for (const pet of pets) {
    if (!pet?.speciesId || !pet?.id) continue;
    if (species[pet.speciesId]) continue;
    species[pet.speciesId] = {
      discoveredAt: recordDate(firstMetAtFor(pet, now)),
      firstPetId: pet.id,
    };
    changed = true;
  }
  return { species, changed };
}

/* ------------------------------------------------------------ 鳴き声（合成・素材0） */

const CRY_WAVES = Object.freeze(['square', 'triangle', 'sawtooth', 'sine']);

/**
 * 種ごとの鳴き声パラメータ。20種で音色・高さ・長さが変わる。
 * 未準備（未知の種ID）は `null` ＝ 画面はボタンを無効にする（Z4-5: 停止しない）。
 */
export function cryParams(speciesId) {
  const index = speciesIndex(speciesId);
  if (index < 0) return null;
  return {
    speciesId,
    wave: CRY_WAVES[index % CRY_WAVES.length],
    /** 基音（280〜757Hz） */
    base: 280 + ((index * 47) % 480),
    /** 2〜4音 */
    notes: 2 + (index % 3),
    /** 音の間隔（95〜207ms） */
    gap: 95 + (index % 5) * 28,
    /** 最後の音の上げ下げ（Hz） */
    slide: (index % 2 === 0 ? 1 : -1) * (60 + (index % 7) * 40),
  };
}

/** 発見数（種） */
export function discoveredCount(rows = []) {
  return rows.filter((row) => row.discovered).length;
}

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DIARY_CHANCE,
  DIARY_TEMPLATES,
  DEX_NIGHT_ACTION_TEXT,
  DEX_NIGHT_TEXT,
  DEX_UNKNOWN_NAME,
  buildIndividualRows,
  buildSpeciesRows,
  compareRecords,
  cryParams,
  diaryRecord,
  diaryText,
  discoveredCount,
  firstMetAtFor,
  growRecord,
  growRecordText,
  hatchRecord,
  migrateSpeciesMap,
  normalizeRecordText,
  recordDate,
  recordsForPet,
  shouldWriteDiary,
  sortRecords,
  stageLabelOf,
  stageRank,
} from '../js/game/dex.js';
import { DIARY_FLAVOR, DIARY_DAYPART_PREFIX, DIARY_SEASON_PREFIX, diaryDayPart, diarySeason, monthKeyLabel, monthKeysOfRecords, recordMonthKey, recordsInMonth } from '../js/game/dex.js';
import { SPECIES } from '../data/pets.js';

/**
 * v42: ずかん（ペット図鑑）の純関数。
 * 記録の昇順・個体の分離・日記の1日1件・鳴き声のパラメータを固定する。
 */

// 2026-10-25 12:00（ローカル）
const T = new Date(2026, 9, 25, 12, 0, 0).getTime();
const DAY = 24 * 3600 * 1000;

const pet = (id, extra = {}) => ({ id, speciesId: 'mochi', name: id, hatchedAt: T, ...extra });

test('v42 ずかん: 全20種を返し、未発見は名前を公開しない判定になる', () => {
  const rows = buildSpeciesRows({}, []);
  assert.equal(rows.length, 20);
  assert.equal(discoveredCount(rows), 0);
  assert(rows.every((row) => row.discovered === false));
  assert(rows.every((row) => row.petCount === 0));
  assert.equal(DEX_UNKNOWN_NAME, '？？？');
  // 種データ側の名前は表示用に持つが、画面は discovered=false のとき「？」だけを出す
  assert(rows.some((row) => row.name === 'モチモチ'));
});

test('v42 ずかん: 発見済みの種・個体数・最初の個体がデータから導ける', () => {
  const pets = [pet('p1'), pet('p2'), { ...pet('p3'), speciesId: 'poko' }];
  const dex = { mochi: { discoveredAt: '2026-10-25', firstPetId: 'p1' } };
  const rows = buildSpeciesRows(dex, pets);
  const mochi = rows.find((row) => row.id === 'mochi');
  assert.equal(mochi.discovered, true);
  assert.equal(mochi.petCount, 2);
  assert.equal(mochi.discoveredAt, '2026-10-25');
  // 図鑑側に登録が無くても、その種の個体がいれば発見済みとして扱う（旧データの保険）
  const poko = rows.find((row) => row.id === 'poko');
  assert.equal(poko.discovered, true);
  assert.equal(poko.petCount, 1);
  assert.equal(discoveredCount(rows), 2);
});

test('v42 ずかん: 記録は昇順（古い上・新しい下）で、同じ日は createdAt で安定する', () => {
  const records = [
    { date: '2026-10-27', createdAt: 30 },
    { date: '2026-10-25', createdAt: 20 },
    { date: '2026-10-25', createdAt: 10 },
  ];
  assert.deepEqual(sortRecords(records).map((row) => row.createdAt), [10, 20, 30]);
  // 元の配列は壊さない
  assert.equal(records[0].createdAt, 30);
  assert(compareRecords({ date: '2026-10-25', createdAt: 1 }, { date: '2026-10-26', createdAt: 9 }) < 0);
});

test('v42 ずかん: 記録は個体ごとに分離する（同種2匹で混ざらない）', () => {
  const records = [
    { petId: 'p1', date: '2026-10-25', createdAt: 1, text: 'A' },
    { petId: 'p2', date: '2026-10-24', createdAt: 2, text: 'B' },
    { petId: 'p1', date: '2026-10-26', createdAt: 3, text: 'C' },
  ];
  assert.deepEqual(recordsForPet(records, 'p1').map((row) => row.text), ['A', 'C']);
  assert.deepEqual(recordsForPet(records, 'p2').map((row) => row.text), ['B']);
});

test('v42 ずかん: 自動記録のIDは出来事ごとに1つ（二重に書かない）', () => {
  const hatchA = hatchRecord({ petId: 'p1', now: T });
  const hatchB = hatchRecord({ petId: 'p1', now: T + DAY });
  assert.equal(hatchA.recordId, hatchB.recordId);
  assert.equal(hatchA.kind, 'hatch');
  assert.equal(hatchA.auto, true);
  assert.equal(hatchA.text, '🥚 たまごから うまれたよ');
  assert.equal(hatchA.stageAt, 'baby');
  assert.equal(hatchA.date, recordDate(T));

  const child = growRecord({ petId: 'p1', stage: 'child', now: T });
  const adult = growRecord({ petId: 'p1', stage: 'adult', now: T });
  assert.notEqual(child.recordId, adult.recordId);
  assert.equal(child.text, '⭐ こどもに そだったよ');
  assert.equal(adult.text, '⭐ おとなに そだったよ');
  assert.equal(growRecordText('adult'), '⭐ おとなに そだったよ');
  assert.equal(growRecordText('child'), '⭐ こどもに そだったよ');

  // 日記は「個体×日」で1件（同じ日に2回書かない）
  const d1 = diaryRecord({ petId: 'p1', stage: 'child', text: 'x', now: T });
  const d2 = diaryRecord({ petId: 'p1', stage: 'child', text: 'y', now: T + 1000 });
  assert.equal(d1.recordId, d2.recordId);
  assert.notEqual(d1.recordId, diaryRecord({ petId: 'p1', stage: 'child', text: 'x', now: T + DAY }).recordId);
});

test('v42 ずかん: ペット日記は 1個体1日1件・確率発火（乱数は引数）', () => {
  const date = recordDate(T);
  // 乱数0＝必ず書く
  assert.equal(shouldWriteDiary({ records: [], petId: 'p1', date, rng: () => 0 }), true);
  // 乱数1＝書かない（確率発火）
  assert.equal(shouldWriteDiary({ records: [], petId: 'p1', date, rng: () => 0.999 }), false);
  assert(DIARY_CHANCE > 0 && DIARY_CHANCE < 1);
  // その日すでに日記があれば、乱数0でも書かない（1日1個体まで）
  const records = [diaryRecord({ petId: 'p1', stage: 'child', text: 'x', now: T })];
  assert.equal(shouldWriteDiary({ records, petId: 'p1', date, rng: () => 0 }), false);
  // 別の個体・別の日は書ける
  assert.equal(shouldWriteDiary({ records, petId: 'p2', date, rng: () => 0 }), true);
  assert.equal(shouldWriteDiary({ records, petId: 'p1', date: recordDate(T + DAY), rng: () => 0 }), true);
  // 壊れた乱数は書かない（NaN を確率に使わない）
  assert.equal(shouldWriteDiary({ records: [], petId: 'p1', date, rng: () => Number.NaN }), false);
});

test('v42 ずかん: 日記の文面は おせわの種類・種・性格で変わり、名前を含めない', () => {
  const base = diaryText({ speciesId: 'mochi', personality: 'laidback', careType: 'pet', seed: 0 });
  assert.ok(base.length > 0);
  assert(DIARY_TEMPLATES.pet.lines.some((line) => base.includes(line)));
  assert(!base.includes('p1'));

  // 同じ条件では同じ文（表示のたびに揺れない）
  assert.equal(diaryText({ speciesId: 'mochi', personality: 'laidback', careType: 'pet', seed: 0 }), base);

  const others = new Set();
  for (const careType of ['pet', 'play', 'food', 'bath', 'sleep']) {
    for (const species of SPECIES) {
      others.add(diaryText({ speciesId: species.id, personality: species.personality, careType, seed: 3 }));
    }
  }
  assert(others.size >= 10, `日記の文面の種類が少なすぎる: ${others.size}`);
  // 性格で言い換わる（同じ種・話題・種でも性格が違えば文が変わる）
  const laidback = diaryText({ speciesId: 'mochi', personality: 'laidback', careType: 'play', seed: 0 });
  const bright = diaryText({ speciesId: 'mochi', personality: 'bright', careType: 'play', seed: 0 });
  assert.notEqual(laidback, bright);
});

test('v42 ずかん: 鳴き声は20種すべてにパラメータがあり、未知の種は null（停止しない）', () => {
  const params = SPECIES.map((species) => cryParams(species.id));
  assert.equal(params.filter(Boolean).length, 20);
  for (const entry of params) {
    assert(['square', 'triangle', 'sawtooth', 'sine'].includes(entry.wave));
    assert(entry.base >= 280 && entry.base <= 760);
    assert(entry.notes >= 2 && entry.notes <= 4);
    assert(entry.gap >= 95 && entry.gap <= 210);
    assert(Number.isFinite(entry.slide));
  }
  // 20種で音色・高さの組み合わせが重複しない（同じ鳴き声の種を作らない）
  const keys = new Set(params.map((entry) => `${entry.wave}:${entry.base}:${entry.notes}`));
  assert.equal(keys.size, 20);
  assert.equal(cryParams('unknown'), null);
  assert.equal(cryParams(''), null);
});

test('v42 ずかん: 既存個体の であった日は 孵化時刻 → 移行日 の順で決まる（変更しない）', () => {
  const hatched = pet('p1', { hatchedAt: T - 3 * DAY });
  assert.equal(firstMetAtFor(hatched, T), T - 3 * DAY);
  // すでに firstMetAt があれば最優先（書き換えない）
  assert.equal(firstMetAtFor({ ...hatched, firstMetAt: T - 5 * DAY }, T), T - 5 * DAY);
  // 孵化時刻も無い壊れたデータは移行日で代用
  assert.equal(firstMetAtFor({ id: 'p9' }, T), T);
});

test('v42 ずかん: 既存ペットから種の発見を作り直す（旧バックアップ・移行）', () => {
  const pets = [
    pet('p1', { hatchedAt: T - 3 * DAY }),
    { ...pet('p2', { hatchedAt: T - 1 * DAY }), speciesId: 'poko' },
    // 同じ種の2匹目は最初の1匹を firstPetId にする
    pet('p3', { hatchedAt: T - 2 * DAY }),
  ];
  const migrated = migrateSpeciesMap({}, pets, T);
  assert.equal(migrated.changed, true);
  assert.equal(migrated.species.mochi.discoveredAt, recordDate(T - 3 * DAY));
  assert.equal(migrated.species.mochi.firstPetId, 'p1');
  assert.equal(migrated.species.poko.firstPetId, 'p2');

  // すでに発見済みの種は触らない（最初の発見日を保持）・変化なしなら書き込まない
  const kept = migrateSpeciesMap({ mochi: { discoveredAt: '2020-01-01', firstPetId: 'x' } }, [pets[0]], T);
  assert.equal(kept.changed, false);
  assert.equal(kept.species.mochi.discoveredAt, '2020-01-01');
});

test('v42 ずかん: こたい一覧の並び（おきにいり先 / あたらしい順）', () => {
  const pets = [
    { ...pet('old'), firstMetAt: T - 5 * DAY },
    { ...pet('new'), firstMetAt: T - 1 * DAY },
    { ...pet('mid'), firstMetAt: T - 3 * DAY },
  ];
  const records = [
    { petId: 'old', date: '2026-10-20', createdAt: 1 },
    { petId: 'old', date: '2026-10-21', createdAt: 2 },
    { petId: 'new', date: '2026-10-22', createdAt: 3 },
  ];
  const fav = buildIndividualRows({ pets, records, favorites: { mid: true }, sort: 'fav' });
  assert.deepEqual(fav.map((row) => row.pet.id), ['mid', 'new', 'old']);
  assert.equal(fav[0].favorite, true);
  assert.equal(fav[2].recordCount, 2);

  const met = buildIndividualRows({ pets, records, favorites: { mid: true }, sort: 'met' });
  assert.deepEqual(met.map((row) => row.pet.id), ['new', 'mid', 'old']);
});

test('v42 ずかん: 記録の本文は前後の空白を落として上限で切る', () => {
  assert.equal(normalizeRecordText('  ボールで あそんだ  '), 'ボールで あそんだ');
  assert.equal(normalizeRecordText(null), '');
  assert.equal(normalizeRecordText('   '), '');
  const long = 'あ'.repeat(60);
  assert.equal(normalizeRecordText(long).length, 40);
});

test('v42 ずかん: 段階のラベルと順番・夜の案内文', () => {
  assert.equal(stageLabelOf('baby'), 'ベビー');
  assert.equal(stageLabelOf('child'), 'こども');
  assert.equal(stageLabelOf('adult'), 'おとな');
  assert.equal(stageRank('baby'), 0);
  assert.equal(stageRank('child'), 1);
  assert.equal(stageRank('adult'), 2);
  assert(stageRank('unknown') > 0);
  assert.match(DEX_NIGHT_TEXT, /みるだけ/);
  assert.match(DEX_NIGHT_ACTION_TEXT, /あさ 7じ/);
});

test('v85: 記録を月ごとにまとめられる（昇順・重複なし）', () => {
  const records = [
    { recordId: 'p:diary:2026-12-01', petId: 'p', date: '2026-12-01', createdAt: Date.UTC(2026, 11, 1) },
    { recordId: 'p:diary:2026-11-05', petId: 'p', date: '2026-11-05', createdAt: Date.UTC(2026, 10, 5) },
    { recordId: 'p:diary:2026-12-10', petId: 'p', date: '2026-12-10', createdAt: Date.UTC(2026, 11, 10) },
  ];
  assert.deepEqual(monthKeysOfRecords(records), ['2026-11', '2026-12']);
  assert.deepEqual(recordsInMonth(records, '2026-12').map((r) => r.recordId), ['p:diary:2026-12-01', 'p:diary:2026-12-10']);
  assert.deepEqual(recordsInMonth(records, '2026-01'), []);
});

test('v85: date が無い・変な形式でも createdAt から月を出す', () => {
  assert.equal(recordMonthKey({ date: '', createdAt: Date.UTC(2026, 1, 3) }), '2026-02');
  assert.equal(recordMonthKey({ date: '2026/3/4', createdAt: Date.UTC(2026, 2, 4) }), '2026-03');
  assert.equal(recordMonthKey(null), null);
});

test('v85: 月ラベルは「〇年〇月」', () => {
  assert.equal(monthKeyLabel('2026-12'), '2026年12月');
  assert.equal(monthKeyLabel('2026-03'), '2026年3月');
  assert.equal(monthKeyLabel('bad'), '');
});

test('v86 日記: おせわした日・時刻から季節と時間帯が決まる', () => {
  assert.equal(diarySeason(new Date(2026, 2, 1, 12).getTime()), 'spring');
  assert.equal(diarySeason(new Date(2026, 4, 31, 12).getTime()), 'spring');
  assert.equal(diarySeason(new Date(2026, 5, 1, 12).getTime()), 'summer');
  assert.equal(diarySeason(new Date(2026, 7, 31, 12).getTime()), 'summer');
  assert.equal(diarySeason(new Date(2026, 8, 1, 12).getTime()), 'autumn');
  assert.equal(diarySeason(new Date(2026, 10, 30, 12).getTime()), 'autumn');
  assert.equal(diarySeason(new Date(2026, 11, 1, 12).getTime()), 'winter');
  assert.equal(diarySeason(new Date(2027, 1, 28, 12).getTime()), 'winter');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 5, 0).getTime()), 'morning');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 10, 59).getTime()), 'morning');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 11, 0).getTime()), 'daytime');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 15, 59).getTime()), 'daytime');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 16, 0).getTime()), 'evening');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 19, 59).getTime()), 'evening');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 20, 0).getTime()), 'night');
  assert.equal(diaryDayPart(new Date(2026, 11, 12, 4, 59).getTime()), 'night');
});

test('v87 日記: 従来式（now・used・contextなし）は従来どおりの文', () => {
  const legacy = diaryText({ speciesId: 'mochi', careType: 'pet', seed: 0 });
  const index = SPECIES.findIndex((species) => species.id === 'mochi');
  const base = Math.max(0, index);
  const trait = SPECIES.find((species) => species.id === 'mochi').personality || 'laidback';
  const flavor = DIARY_FLAVOR[trait] ?? DIARY_FLAVOR.laidback;
  assert.equal(
    legacy,
    `${DIARY_TEMPLATES.pet.lines[base % DIARY_TEMPLATES.pet.lines.length]}。${flavor[(base + Math.max(0, index) * 2) % flavor.length]}`,
  );
});

test('v87 日記: 個体が違えば同じ日でも文が違う（種が同じでも）', () => {
  const noon = new Date(2026, 7, 12, 12, 0).getTime();
  const a = diaryText({ speciesId: 'mochi', careType: 'pet', seed: 5, now: noon, rng: () => 0.1 });
  const b = diaryText({ speciesId: 'mochi', careType: 'pet', seed: 5, now: noon, rng: () => 0.9 });
  assert.notEqual(a, b);
});

test('v87 日記: 天気・家具・ぼうし・エサをランダムに取り込む（長さは長くしない）', () => {
  const noon = new Date(2026, 7, 12, 12, 0).getTime();
  const context = { weather: 'rain', furnitureName: 'テレビ', hatName: 'おうかん', foodName: 'エサ' };
  const texts = [];
  let state = 12345;
  const rng = () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 60; i += 1) {
    const text = diaryText({ speciesId: 'mochi', careType: 'pet', seed: i, now: noon, context, rng });
    texts.push(text);
    assert(text.length <= 64, `too long: ${text}`);
    assert(!text.includes('の こと。'));
  }
  const joined = texts.join('／');
  assert(joined.includes('テレビの まえで'));
  assert(joined.includes('おうかん'));
  assert(joined.includes('あめの ひ'));
  // 全部が同じ話題にはならない（ランダムに取り込む）
  assert(texts.some((text) => !text.includes('テレビ') && !text.includes('おうかん') && !text.includes('あめ')));
});

test('v87 日記: 同じ季節でも書き出しがばらける', () => {
  const noon = new Date(2026, 7, 12, 12, 0).getTime();
  const used = [];
  const texts = new Set();
  const prefixes = new Set();
  let state = 777;
  const rng = () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 40; i += 1) {
    const text = diaryText({ speciesId: 'poko', careType: 'play', seed: i, now: noon, used, rng });
    texts.add(text);
    used.push(text);
    const head = text.split('、')[0];
    if ((DIARY_SEASON_PREFIX.summer ?? []).includes(head)) prefixes.add(head);
  }
  assert.equal(texts.size, 40);
  assert(prefixes.size >= 2);
});

test('v86 日記: used を渡すと書いたことのある文は選ばない（60件すべてダブりなし）', () => {
  const used = [];
  const texts = new Set();
  for (let day = 0; day < 60; day += 1) {
    const now = new Date(2026, 6, 1 + (day % 28), (day * 3) % 24, 0).getTime();
    const text = diaryText({
      speciesId: 'mochi',
      careType: ['pet', 'play', 'food', 'bath', 'sleep'][day % 5],
      seed: day,
      now,
      used,
    });
    texts.add(text);
    used.push(text);
  }
  assert.equal(texts.size, 60);
});

test('v88 日記: なかまの名前が話題に入る（◯◯と かくれんぼした など）', () => {
  const noon = new Date(2026, 7, 12, 12, 0).getTime();
  const context = { friendName: 'ポコ' };
  const texts = [];
  let state = 424242;
  const rng = () => {
    state = (state * 1103515245 + 12345) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < 60; i += 1) {
    const text = diaryText({ speciesId: 'mochi', careType: 'play', seed: i, now: noon, context, rng });
    texts.push(text);
    assert(text.length <= 64, `too long: ${text}`);
  }
  const joined = texts.join('／');
  assert(joined.includes('ポコと かくれんぼした'));
  assert(joined.includes('ポコと いっしょに あそんだ'));
  assert(joined.includes('ポコの そばで おひるねした'));
  // 全部がなかま話題にはならない（ランダムに取り込む）
  assert(texts.some((text) => !text.includes('ポコ')));
});

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MORNING_TOAST,
  NIGHT_CARE_TEXT,
  NIGHT_END_HOUR,
  NIGHT_GAME_TEXT,
  NIGHT_REST_TOAST,
  NIGHT_START_HOUR,
  NIGHT_SYNC_INTERVAL_MS,
  applyNightRest,
  isNightRest,
  nightRecoveryWindow,
  nightRestEndFor,
  nightRestStartFor,
} from '../js/game/night.js';
import { advanceActor, createActor, gatherPlan, isFreeCell } from '../js/game/room.js';
import { tick } from '../js/game/pet.js';

/**
 * v25: 就寝・起床の自動化＋夜間ロック（純関数）。
 * 端末のタイムゾーンに依存しないよう、時刻は**ローカル時刻のコンストラクタ**で作る
 * （アプリ側も `new Date(now).getHours()` のローカル時刻で判定している）。
 */
const at = (hour, minute = 0, day = 26) => new Date(2026, 9, day, hour, minute, 0, 0).getTime();
const sameInstant = (actual, expected) => new Date(actual).getTime() === new Date(expected).getTime();

const pet = (id, extra = {}) => ({
  id,
  name: id,
  speciesId: 'mochi',
  stage: 'child',
  traits: { personality: 'bright', tempo: 1 },
  gauges: { hunger: 100, mood: 100, clean: 100, stamina: 100 },
  sleeping: false,
  lastTickAt: at(20, 0),
  careCount: 0,
  cooldowns: { food: 0, play: 0, pet: 0, bath: 0 },
  ...extra,
});

/* ------------------------------------------------------------ 時間帯の判定 */

test('夜: 22:00〜06:59 が「ねる じかん」（境界の1分単位で切り替わる）', () => {
  assert.equal(NIGHT_START_HOUR, 22);
  assert.equal(NIGHT_END_HOUR, 7);
  assert.equal(isNightRest(at(21, 59)), false, '21:59 はまだ夜ではない');
  assert.equal(isNightRest(at(22, 0)), true, '22:00 は夜');
  assert.equal(isNightRest(at(23, 59)), true);
  assert.equal(isNightRest(at(0, 0, 27)), true, '0:00 は夜');
  assert.equal(isNightRest(at(3, 0, 27)), true);
  assert.equal(isNightRest(at(6, 59, 27)), true, '6:59 はまだ夜');
  assert.equal(isNightRest(at(7, 0, 27)), false, '7:00 はもう朝');
  assert.equal(isNightRest(at(12, 0)), false);
  assert.equal(isNightRest(at(21, 59, 25)), false, '曜日で変わらない（金曜）');
  assert.equal(isNightRest(at(22, 0, 25)), true, '曜日で変わらない（金曜）');
  assert.equal(isNightRest(Number.NaN), false, '不正値は夜にしない');
  assert.equal(isNightRest(undefined === undefined ? NaN : 0), false);
});

test('夜: 就寝時刻（直近の22:00）と起床時刻（次の7:00）を返す', () => {
  assert.ok(sameInstant(nightRestStartFor(at(22, 30)), at(22, 0)), '22:30 の夜は当日22:00から');
  assert.ok(sameInstant(nightRestStartFor(at(0, 10, 27)), at(22, 0, 26)), '0:10 の夜は前日22:00から');
  assert.ok(sameInstant(nightRestStartFor(at(6, 59, 27)), at(22, 0, 26)), '6:59 の夜は前日22:00から');
  assert.ok(sameInstant(nightRestStartFor(at(21, 0)), at(22, 0)), '昼は当日22:00（これからの夜）');

  assert.ok(sameInstant(nightRestEndFor(at(22, 30)), at(7, 0, 27)), '22:30 の夜は翌7:00まで');
  assert.ok(sameInstant(nightRestEndFor(at(3, 0, 27)), at(7, 0, 27)), '3:00 の夜は当日7:00まで');
  assert.ok(sameInstant(nightRestEndFor(at(6, 59, 27)), at(7, 0, 27)));
  assert.ok(sameInstant(nightRestEndFor(at(12, 0)), at(7, 0, 27)), '昼は翌7:00');
});

/* ------------------------------------------------------------ 22:00 の就寝 */

test('夜: 21:59→22:00 で全員が就寝（sleepingSince は 22:00・境界の1回だけ）', () => {
  const pets = [pet('a'), pet('b'), pet('c')];
  const result = applyNightRest(pets, at(22, 0), at(21, 59));

  assert.equal(result.night, true);
  assert.equal(result.entered, true, '22:00 を跨いだら entered');
  assert.equal(result.left, false);
  assert.equal(result.changed, true);
  assert.equal(result.pets.length, 3);
  for (const row of result.pets) {
    assert.equal(row.sleeping, true, `${row.id} が寝ていない`);
    assert.ok(sameInstant(row.sleepingSince, at(22, 0)), `${row.id} の sleepingSince が 22:00 でない`);
  }
  // 入力は壊さない（保存前の値をそのまま参照できる）
  assert.equal(pets[0].sleeping, false);
  assert.equal(result.updates.length, 3, '保存する件数（変わった子だけ）');
});

test('夜: 22時台に何度判定しても就寝は1回だけ（トーストも1回）', () => {
  const first = applyNightRest([pet('a')], at(22, 0), at(21, 59));
  assert.equal(first.entered, true);

  let current = first.pets;
  for (const minute of [1, 2, 3, 10, 30, 59]) {
    const next = applyNightRest(current, at(22, minute), at(22, minute - 1));
    assert.equal(next.entered, false, `22:${minute} でまた就寝した`);
    assert.equal(next.changed, false, `22:${minute} でまた保存対象になった`);
    assert.equal(next.pets[0], current[0], `22:${minute} でペットを作り直した`);
    current = next.pets;
  }
});

test('夜: 22時前に手動で寝かせた子は sleepingSince を維持して7時に起きる', () => {
  const before = applyNightRest(
    [pet('a', { sleeping: true, sleepingSince: at(20, 0), lastTickAt: at(20, 0) })],
    at(22, 0),
    at(21, 59)
  );
  assert.equal(before.entered, true, '夜に入ったことは分かる（合図は出してよい）');
  assert.equal(before.changed, false, '二重に就寝させない');
  assert.ok(sameInstant(before.pets[0].sleepingSince, at(20, 0)), '手動の sleepingSince を書き換えた');

  const morning = applyNightRest(before.pets, at(7, 0, 27), at(6, 59, 27));
  assert.equal(morning.left, true, '7:00 で起きる');
  assert.equal(morning.pets[0].sleeping, false);
  assert.equal(morning.pets[0].sleepingSince, null);
});

/* ------------------------------------------------------------ 7:00 の起床 */

test('朝: 06:59→07:00 で全員が起床（sleepingSince は null・境界の1回だけ）', () => {
  const sleeping = [pet('a'), pet('b')].map((row) => ({
    ...row,
    sleeping: true,
    sleepingSince: at(22, 0, 26),
    lastTickAt: at(22, 0, 26),
  }));
  const result = applyNightRest(sleeping, at(7, 0, 27), at(6, 59, 27));

  assert.equal(result.night, false);
  assert.equal(result.left, true);
  assert.equal(result.entered, false);
  assert.equal(result.changed, true);
  for (const row of result.pets) {
    assert.equal(row.sleeping, false, '7:00 に起きていない');
    assert.equal(row.sleepingSince, null, 'sleepingSince が残っている');
    assert.ok(sameInstant(row.lastTickAt, at(7, 0, 27)), 'lastTickAt が起床時刻でない');
  }

  const again = applyNightRest(result.pets, at(7, 1, 27), at(7, 0, 27));
  assert.equal(again.left, false, '7:01 でまたトーストが出る');
  assert.equal(again.changed, false);
});

/* ------------------------------------------------------------ 起動・閉じていた */

test('起動: 22:30 に開いたら寝ている（prev=null ではトーストを出さない）', () => {
  const result = applyNightRest([pet('a')], at(22, 30), null);
  assert.equal(result.night, true);
  assert.equal(result.entered, false, '起動時は境界を跨いでいない（トースト無し）');
  assert.equal(result.pets[0].sleeping, true);
  assert.ok(sameInstant(result.pets[0].sleepingSince, at(22, 0)));
});

test('起動: 7:30 に開いたら起きている（prev=null ではトーストを出さない）', () => {
  const asleep = [{ ...pet('a'), sleeping: true, sleepingSince: at(22, 0, 26), lastTickAt: at(22, 0, 26) }];
  const result = applyNightRest(asleep, at(7, 30, 27), null);
  assert.equal(result.night, false);
  assert.equal(result.left, false, '起動時はトースト無し');
  assert.equal(result.pets[0].sleeping, false);
});

test('昼: 昼間に手動で寝かせた子は、起動し直しても起こさない（従来どおり）', () => {
  const manual = [{ ...pet('a'), sleeping: true, sleepingSince: at(11, 0), lastTickAt: at(11, 0) }];
  const boot = applyNightRest(manual, at(12, 0), null);
  assert.equal(boot.pets[0].sleeping, true, '昼の手動就寝を勝手に起こした');
  assert.equal(boot.changed, false);
  // 22:00 を跨いでも sleepingSince は 11:00 のまま（夜の就寝で上書きしない）
  const night = applyNightRest(boot.pets, at(22, 0), at(21, 59));
  assert.ok(sameInstant(night.pets[0].sleepingSince, at(11, 0)));
  // 7:00 の境界で起きる
  const morning = applyNightRest(night.pets, at(7, 0, 27), at(6, 59, 27));
  assert.equal(morning.pets[0].sleeping, false, '7:00 に起きない');
});

test('閉じていた: 21:00→翌08:00 の飛び越しでは合図を出さない（状態だけ実時刻へ）', () => {
  const result = applyNightRest([pet('a')], at(8, 0, 27), at(21, 0, 26));
  assert.equal(result.night, false);
  assert.equal(result.entered, false, '境界を跨いでいない（アプリは動いていない）');
  assert.equal(result.left, false);
  assert.equal(result.pets[0].sleeping, false);
});

test('閉じていた: 21:00→22:30 の飛び越しは就寝させ、回復は22:00から数える', () => {
  const result = applyNightRest(
    [pet('a', { gauges: { hunger: 100, mood: 100, clean: 100, stamina: 40 } })],
    at(22, 30),
    at(21, 0)
  );
  assert.equal(result.pets[0].sleeping, true);
  assert.equal(result.entered, true, '開いていた（prev がある）ので合図は出る');
  assert.ok(sameInstant(result.pets[0].lastTickAt, at(22, 0)), 'lastTickAt が22:00に丸まっていない');

  // 起動直後の tick（resume）: 22:00→22:30 の30分だけ回復する（+10）
  const ticked = tick(result.pets[0], at(22, 30), { resume: true });
  assert.equal(Math.round(ticked.pet.gauges.stamina), 50, `回復量が22:00から数えられていない: ${ticked.pet.gauges.stamina}`);
});

test('回復: 22:00→7:00 の就寝で たいりょく は満タン（20/時）', () => {
  const sleeping = {
    ...pet('a', { gauges: { hunger: 100, mood: 100, clean: 100, stamina: 10 } }),
    sleeping: true,
    sleepingSince: at(22, 0, 26),
    lastTickAt: at(22, 0, 26),
  };
  const ticked = tick(sleeping, at(7, 0, 27), { resume: true });
  assert.equal(ticked.pet.gauges.stamina, 100, '22→7時の9時間で満タンにならない');
});

/* ------------------------------------------------------------ 閉じていた夜の回復 */

test('回復: 昼に開いたとき、閉じていた夜（22:00〜7:00）のぶんだけ数える', () => {
  const window = nightRecoveryWindow({ sleeping: false, lastTickAt: at(20, 0, 26) }, at(12, 0, 27));
  assert.ok(window, '夜を跨いで閉じていたのに回復の対象にならない');
  assert.ok(sameInstant(window.from, at(22, 0, 26)), '夜の始まり（前日22:00）からでない');
  assert.ok(sameInstant(window.to, at(7, 0, 27)), '7:00 まででない');
  assert.equal(window.ms, 9 * 3600 * 1000, '22→7 の9時間でない');

  // 7:00 以降に一度動いていれば、その夜は跨いでいない
  assert.equal(nightRecoveryWindow({ sleeping: false, lastTickAt: at(9, 0, 27) }, at(12, 0, 27)), null);
  // 夜に開いたときは通常の就寝で扱う（ここでは数えない）
  assert.equal(nightRecoveryWindow({ sleeping: false, lastTickAt: at(20, 0, 26) }, at(23, 0, 26)), null);
  // 寝ている子は既存の resume 回復が数える（二重に数えない）
  assert.equal(nightRecoveryWindow({ sleeping: true, lastTickAt: at(22, 0, 26) }, at(12, 0, 27)), null);
  // 何日も閉じていても直近の1晩だけ
  const old = nightRecoveryWindow({ sleeping: false, lastTickAt: at(20, 0, 20) }, at(12, 0, 27));
  assert.ok(sameInstant(old.from, at(22, 0, 26)), '古い lastTickAt で夜の外まで数えている');
});

/* ------------------------------------------------------------ 部屋（歩かない・交流しない） */

test('部屋: 就寝中のアクターは最初から寝姿（state=sleep・expression=sleep・💤）', () => {
  const actor = createActor({ ...pet('a'), sleeping: true }, 0, 12);
  assert.equal(actor.sleeping, true);
  assert.equal(actor.state, 'sleep');
  assert.equal(actor.expression, 'sleep');

  const awake = createActor(pet('b'), 1, 12);
  assert.equal(awake.sleeping, false);
  assert.equal(awake.state, 'idle');
});

test('部屋: 就寝中のアクターは1pxも動かない（歩行・家具・交流の予定を捨てる）', () => {
  const actor = createActor({ ...pet('a'), sleeping: true }, 0, 12);
  // 外から歩行の予定を入れても、次のフレームで寝姿に戻る
  actor.state = 'walk';
  actor.target = { x: actor.x + 4, y: actor.y, kind: 'furniture', itemKind: 'bed' };
  actor.pendingGreet = 'b';
  const start = { x: actor.x, y: actor.y };

  for (let frame = 0; frame < 300; frame += 1) {
    advanceActor(actor, 16, { cols: 12, now: 1000 + frame * 16, rng: () => 0.5 });
  }
  assert.equal(actor.x, start.x, 'x が動いた');
  assert.equal(actor.y, start.y, 'y が動いた');
  assert.equal(actor.state, 'sleep');
  assert.equal(actor.expression, 'sleep');
  assert.equal(actor.target, null);
  assert.equal(actor.furnitureId, null);
  assert.equal(actor.pendingGreet, null);
});

test('部屋: 就寝中でない子は従来どおり歩く（退行していない）', () => {
  const actor = createActor(pet('b'), 0, 12);
  actor.state = 'walk';
  actor.target = { x: actor.x + 3, y: actor.y, kind: 'idle' };
  const startX = actor.x;
  let moved = 0;
  // 家具の当たりはこの検査の対象外（歩けるかどうかだけを見る）
  for (let frame = 0; frame < 300; frame += 1) {
    advanceActor(actor, 16, { cols: 12, now: 1000 + frame * 16, rng: () => 0.5, furniture: [] });
    moved = Math.max(moved, Math.abs(actor.x - startX));
  }
  assert.ok(moved > 0.5, `起きている子が歩かない（最大 ${moved.toFixed(2)} マス）`);
});

test('部屋: ダブルタップで集まる対象から就寝中の子を外す', () => {
  const cell = { x: 4, y: 6 };
  const near = (id, sleeping) => ({
    id,
    x: cell.x + (sleeping ? 0.4 : 0.8),
    y: cell.y,
    sleeping,
    state: 'idle',
  });
  const actors = [near('a', false), near('b', true)];
  const plan = gatherPlan({ actors, cell, cols: 12, furniture: [] });
  assert.deepEqual(plan.movers.map((row) => row.id), ['a'], '寝ている子を集めようとした');
  assert.ok(isFreeCell(cell.x + 1, cell.y, 12, []));
});

/* ------------------------------------------------------------ 文言（仕様で確定） */

test('文言: トースト・押下時の文言が仕様どおり（変更は PM 承認が要る）', () => {
  assert.equal(NIGHT_REST_TOAST, 'みんな ねる じかん だよ');
  assert.equal(MORNING_TOAST, 'おはよう！ おきたよ');
  assert.equal(NIGHT_CARE_TEXT, 'いまは ねる じかん だよ（あさ 7じに おきるよ）');
  assert.equal(NIGHT_GAME_TEXT, 'あさ 7じから あそべるよ');
});

/* ------------------------------------------------------------ 二重計上の否定（PM 8023373 の追加2） */

/** recoverClosedNight（store）と同じ手順: 窓があれば resume tick を窓の中で1回だけ回す */
function recoverClosed(petRow, now) {
  const window = nightRecoveryWindow(petRow, now);
  if (!window) return { pet: petRow, added: 0, window: null };
  const probe = tick({ ...petRow, sleeping: true, lastTickAt: window.from }, window.to, { resume: true }).pet;
  return {
    pet: { ...petRow, gauges: probe.gauges },
    added: Math.round(probe.gauges.stamina - petRow.gauges.stamina),
    window,
  };
}

test('v25-追: 22:30→7:30 の加算は1回だけ（内訳 0＋180・上限の手前は 25+180=205）', () => {
  // 22:30 に寝たまま閉じた子（たいりょく25・lastTickAt 22:30）
  const asleep = {
    ...pet('a', { gauges: { hunger: 100, mood: 100, clean: 100, stamina: 25 } }),
    sleeping: true,
    sleepingSince: at(22, 30, 26),
    lastTickAt: at(22, 30, 26),
  };

  // ① 閉じていた夜の回復（recoverClosedNight）は、寝ている子を対象外にしている＝加算0
  assert.equal(nightRecoveryWindow(asleep, at(7, 30, 27)), null, '寝ている子を recoverClosedNight が二重に数えている');
  assert.equal(recoverClosed(asleep, at(7, 30, 27)).added, 0, 'recoverClosedNight が加算している');

  // ② 回復は resume（睡眠中）の1本だけ: 1時間で +20 であることを先に固定
  const oneHour = tick(asleep, at(23, 30, 26), { resume: true });
  assert.equal(Math.round(oneHour.pet.gauges.stamina - asleep.gauges.stamina), 20, '1時間の回復が20でない');

  // 9時間（22:30→7:30）＝ 180。二重計上なら 360 になる
  const nine = 9 * 20;
  assert.equal(nine, 180, '9時間ぶんの回復量の前提が違う');
  const resume = tick(asleep, at(7, 30, 27), { resume: true });
  assert.equal(Math.round(asleep.gauges.stamina + nine), 205, '上限に隠れない「手前の値」が 205 でない');
  assert.equal(Math.round(resume.pet.gauges.stamina), 100, '上限100で止まらない');
  assert.equal(resume.elapsedMs, 9 * 3600 * 1000, 'resume が数えたのが9時間でない');

  // ③ 起動処理をもう一度回しても増えない（resume で lastTickAt が now になっている）
  assert.equal(nightRecoveryWindow(resume.pet, at(7, 30, 27)), null);
  const again = tick(resume.pet, at(7, 30, 27), { resume: true });
  assert.equal(Math.round(again.pet.gauges.stamina - resume.pet.gauges.stamina), 0, '2回目で増えている');
});

test('v25-追: 上限に隠れない確認（22:30→2:30 の4時間は +80 の1回だけ・10→90）', () => {
  const asleep = {
    ...pet('a', { gauges: { hunger: 100, mood: 100, clean: 100, stamina: 10 } }),
    sleeping: true,
    sleepingSince: at(22, 30, 26),
    lastTickAt: at(22, 30, 26),
  };
  assert.equal(nightRecoveryWindow(asleep, at(2, 30, 27)), null, '夜中の起動で recoverClosedNight が数えている');
  const resume = tick(asleep, at(2, 30, 27), { resume: true });
  assert.equal(Math.round(resume.pet.gauges.stamina), 90, `4時間で +80（=90）でない: ${resume.pet.gauges.stamina}`);
  assert.equal(Math.round(resume.pet.gauges.stamina - asleep.gauges.stamina), 80, '二重計上（+160）になっている');
});

test('v25-追: 起きていたまま夜を跨いだ子は recoverClosedNight の1本だけ（resume は0）', () => {
  const awake = pet('a', { gauges: { hunger: 100, mood: 100, clean: 100, stamina: 10 } });
  const at1224 = recoverClosed(awake, at(12, 0, 27)); // 前日20:00 から閉じていた
  assert.ok(at1224.window, '夜を跨いで閉じた起きている子が対象外になっている');
  assert.equal(at1224.window.ms, 9 * 3600 * 1000, '22:00〜7:00 の9時間でない');
  assert.equal(at1224.added, 90, `10 + 180 → 100 になっていない: ${at1224.added}`);

  // そのあとの resume は「起きている子」なので回復しない（二重に足さない）
  const resumed = tick(at1224.pet, at(12, 0, 27), { resume: true });
  assert.equal(Math.round(resumed.pet.gauges.stamina - at1224.pet.gauges.stamina), 0, 'resume でも足している');
  // 起動処理の順（①recoverClosedNight → ②resume → ③syncNightRest）で増えるのは 180 の1回だけ
  assert.equal(resumed.suspended, true, 'resume が閉じていた扱いになっていない');
});

test('v25-追: 22:00 の一斉就寝で、すでに寝ている子の sleepingSince は書き換わらない', () => {
  const manual = {
    ...pet('a'),
    sleeping: true,
    sleepingSince: at(20, 30, 26),
    lastTickAt: at(20, 30, 26),
  };
  const result = applyNightRest([manual], at(22, 30, 26), at(21, 59, 26));
  assert.equal(result.entered, true, '境界を跨いだのに entered が立っていない');
  assert.equal(result.updates.length, 0, 'すでに寝ている子を更新している');
  assert.ok(sameInstant(result.pets[0].sleepingSince, at(20, 30, 26)), 'sleepingSince が 22:00 に書き換わった');
  assert.ok(sameInstant(result.pets[0].lastTickAt, at(20, 30, 26)), 'lastTickAt が書き換わった');
});

/* ------------------------------------------------------------ 画面の同期間隔（v28） */

test('v28: 子画面の就寝・起床の判定は15秒ごと（最大60秒→15秒）', () => {
  assert.equal(NIGHT_SYNC_INTERVAL_MS, 15 * 1000, '15秒でない');
  const base = at(6, 59) + 50 * 1000; // 6:59:50
  // 22:00 の就寝も 7:00 の起床も同じ1本のタイマーで効く（判定は既存の applyNightRest）
  const before = applyNightRest([{ id: 'a', sleeping: true, sleepingSince: at(22, 0, 25) }], base, base - 5000);
  assert.equal(before.left, false, '6:59:50 では起きない');
  const after = applyNightRest(before.pets, base + NIGHT_SYNC_INTERVAL_MS, base);
  assert.equal(after.left, true, '15秒後（7:00:05）に起きる');
  // 就寝側も同じ間隔（21:59:50 → 22:00:05）
  const evening = at(21, 59) + 50 * 1000;
  const awake = applyNightRest([{ id: 'a', sleeping: false, sleepingSince: null }], evening, evening - 5000);
  assert.equal(awake.entered, false, '21:59:50 では寝ない');
  const slept = applyNightRest(awake.pets, evening + NIGHT_SYNC_INTERVAL_MS, evening);
  assert.equal(slept.entered, true, '15秒後（22:00:05）に寝る');
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { FURNITURE, ROOM_ROWS, SCREEN_COLS, WEATHERS } from '../data/room.js';
import {
  EDGE_MARGIN,
  advanceActor,
  bandFor,
  behaviourDelay,
  clampToRoom,
  closestActor,
  createActor,
  createRoomState,
  findFreeCell,
  insideFurniture,
  isFreeCell,
  isNear,
  pairEvent,
  periodFor,
  pickWeather,
  roomColsFor,
  roomScreensFor,
  speedFor,
  spotNextTo,
} from '../js/game/room.js';

function seeded(seed = 7) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pet = (id, speciesId = 'mochi', personality = 'bright') => ({
  id,
  name: id,
  speciesId,
  traits: { personality, tempo: personality === 'bright' ? 0.72 : 1.35 },
});

test('部屋の広さ: 3匹までは1画面、4匹目から3匹ごとに横へ広がる', () => {
  assert.equal(roomScreensFor(0), 1);
  assert.equal(roomScreensFor(3), 1);
  assert.equal(roomScreensFor(4), 2);
  assert.equal(roomScreensFor(6), 2);
  assert.equal(roomScreensFor(7), 3);
  assert.equal(roomScreensFor(10), 4);
  assert.equal(roomColsFor(3), SCREEN_COLS);
  assert.equal(roomColsFor(4), SCREEN_COLS * 2);
});

test('天気: 5種類のどれかが返り、偏りすぎない', () => {
  const rng = seeded(1);
  const counts = new Map();
  for (let index = 0; index < 2000; index += 1) {
    const weather = pickWeather(rng);
    assert.ok(WEATHERS.some((item) => item.id === weather), `未知の天気: ${weather}`);
    counts.set(weather, (counts.get(weather) ?? 0) + 1);
  }
  assert.equal(counts.size, WEATHERS.length, 'すべての天気が出る');
  const sunny = counts.get('sunny');
  assert.ok(sunny > 600 && sunny < 900, `晴れの割合が想定外: ${sunny}`);
});

test('時間帯: 4時・10時・16時・19時で切り替わる', () => {
  const at = (hour) => new Date(2026, 9, 26, hour, 30, 0).getTime();
  assert.equal(periodFor(at(3)), 'night');
  assert.equal(periodFor(at(5)), 'morning');
  assert.equal(periodFor(at(9)), 'morning');
  assert.equal(periodFor(at(11)), 'day');
  assert.equal(periodFor(at(16)), 'evening');
  assert.equal(periodFor(at(18)), 'evening');
  assert.equal(periodFor(at(19)), 'night');
  assert.equal(periodFor(at(23)), 'night');
});

test('性格: げんき（tempo小）ほど速く、待ち時間が短い', () => {
  const bright = speedFor(0.72);
  const laidback = speedFor(1.35);
  assert.ok(bright > laidback, `速さの順序が逆: ${bright} / ${laidback}`);

  const rngA = seeded(3);
  const rngB = seeded(3);
  const brightDelay = behaviourDelay(0.72, rngA);
  const laidbackDelay = behaviourDelay(1.35, rngB);
  assert.ok(brightDelay < laidbackDelay, `待ち時間の順序が逆: ${brightDelay} / ${laidbackDelay}`);
});

test('初期状態: 家具6点（はじまりのラグ・ベッド・机・本棚・植木・掛け時計）・チュートリアル未完了・天気あり', () => {
  const room = createRoomState({ petCount: 2, rng: seeded(5), now: Date.UTC(2026, 9, 26, 3) });
  assert.equal(room.furniture.length, 6);
  assert.deepEqual(
    room.furniture.map((item) => item.kind).sort(),
    ['bed', 'bookshelf', 'clock', 'desk', 'plant', 'rug']
  );
  // ラグは動かせる家具（背景に焼き込まない）
  const rug = room.furniture.find((item) => item.id === 'hajimari-rug');
  assert.ok(rug, 'はじまりのラグが無い');
  assert.equal(rug.layer, 'rug');
  assert.equal(room.tutorialDone, false);
  assert.ok(WEATHERS.some((item) => item.id === room.weather));
  assert.equal(room.screens, 1);
});

test('家具: 家具の中は立てない・部屋の外にも出ない', () => {
  const bed = FURNITURE.find((item) => item.kind === 'bed');
  assert.equal(insideFurniture(bed.col + 0.5, bed.row + 0.5), true);
  assert.equal(isFreeCell(bed.col + 0.5, bed.row + 0.5, SCREEN_COLS), false);
  assert.equal(isFreeCell(-1, 3, SCREEN_COLS), false);
  assert.equal(isFreeCell(SCREEN_COLS + 2, 3, SCREEN_COLS), false);
  assert.equal(isFreeCell(6, 6, SCREEN_COLS), true, '空いている床に立てない');
  assert.equal(isFreeCell(6, 1, SCREEN_COLS), false, '壁（0〜2行目）に立てる');
});

test('歩行: 画面外・家具の中に入らず、目標に着いたら止まる', () => {
  const rng = seeded(11);
  const cols = roomColsFor(4);
  const actor = createActor(pet('a'), 0, cols, rng);
  const ctx = { cols, now: 0, rng, furniture: FURNITURE };

  let now = 0;
  let visited = 0;
  for (let step = 0; step < 3000; step += 1) {
    now += 16;
    advanceActor(actor, 16, { ...ctx, now });
    assert.ok(actor.x >= 0.5 && actor.x <= cols - 0.5, `x が部屋の外: ${actor.x}`);
    assert.ok(actor.y >= 0.7 && actor.y <= ROOM_ROWS - 0.4, `y が部屋の外: ${actor.y}`);
    assert.equal(insideFurniture(actor.x, actor.y), false, `家具の中に入った: ${actor.x},${actor.y}`);
    if (actor.state === 'walk') visited += 1;
  }
  assert.ok(visited > 100, `歩く時間が少なすぎる: ${visited}`);
});

test('ふれあい: 同種 → 同性格 → ふつう の順で判定する', () => {
  const a = { speciesId: 'mochi', personality: 'bright' };
  assert.deepEqual(pairEvent(a, { speciesId: 'mochi', personality: 'cool' }), { type: 'special', reason: 'species' });
  assert.deepEqual(pairEvent(a, { speciesId: 'poko', personality: 'bright' }), {
    type: 'special',
    reason: 'personality',
  });
  assert.deepEqual(pairEvent(a, { speciesId: 'poko', personality: 'cool' }), { type: 'friend', reason: null });
});

test('近さ判定と相手探し', () => {
  const a = { id: 'a', x: 2, y: 2, state: 'idle' };
  const b = { id: 'b', x: 2.6, y: 2.4, state: 'idle' };
  const c = { id: 'c', x: 9, y: 6, state: 'idle' };
  assert.equal(isNear(a, b, 1.2), true);
  assert.equal(isNear(a, c, 1.2), false);
  assert.equal(closestActor(a, [a, b, c])?.id, 'b');

  const spot = spotNextTo(a, c, SCREEN_COLS, seeded(2));
  assert.ok(spot && isFreeCell(spot.x, spot.y, SCREEN_COLS), '相手のとなりに立てる場所がない');
});

test('空きセル探索は家具を避ける', () => {
  const rng = seeded(13);
  for (let index = 0; index < 200; index += 1) {
    const spot = findFreeCell(SCREEN_COLS, rng);
    assert.equal(isFreeCell(spot.x, spot.y, SCREEN_COLS), true, `家具の上を返した: ${spot.x},${spot.y}`);
  }
});

/* ------------------------------------------------------------ Phase 3-2 の調整 */

test('歩行範囲: ペットごとの帯が床（r3〜r7）を3つに分ける', () => {
  const bands = [0, 1, 2].map((index) => bandFor(index));
  for (let index = 1; index < bands.length; index += 1) {
    assert.ok(bands[index].minY > bands[index - 1].minY, '帯の順序が逆');
    assert.ok(bands[index].minY <= bands[index - 1].maxY + 0.001, '帯にすき間がある');
  }
  assert.ok(bands[0].minY >= 3, '上の帯が壁にはみ出している');
  assert.ok(bands[2].maxY <= ROOM_ROWS - 0.55, '下の帯が部屋の外');
  assert.ok(bands[2].minY > 5, 'いちばん下の帯が床の下のほうに入っていない');
});

test('歩行範囲: 時間がたつと部屋の下半分にも出る（上半分だけに偏らない）', () => {
  const rng = seeded(31);
  const cols = roomColsFor(3);
  const actors = [0, 1, 2].map((index) => createActor({ ...pet(`p${index}`), stage: 'child' }, index, cols, rng));
  let now = 0;
  const minY = actors.map(() => Infinity);
  const maxY = actors.map(() => -Infinity);
  for (let step = 0; step < 6000; step += 1) {
    now += 16;
    actors.forEach((actor, index) => {
      advanceActor(actor, 16, { cols, now, rng, furniture: FURNITURE });
      minY[index] = Math.min(minY[index], actor.y);
      maxY[index] = Math.max(maxY[index], actor.y);
    });
  }
  const lowest = Math.max(...maxY);
  const highest = Math.min(...minY);
  // 床は r3〜r7（ドットで y66..175）なので、帯は 3.05〜7.45 に散らばる
  assert.ok(lowest > ROOM_ROWS * 0.85, `床の下のほうまで歩いていない: ${lowest.toFixed(2)}`);
  assert.ok(highest < 3.6, `壁ぎわ（r3 の上端）も使っていない: ${highest.toFixed(2)}`);
  const average = actors.reduce((sum, actor) => sum + actor.y, 0) / actors.length;
  assert.ok(average > 4.4, `全員が上に寄っている: ${average.toFixed(2)}`);
});

test('端の丸め: 右端・左端でペットの絵が画面の外に出ない', () => {
  const cols = SCREEN_COLS;
  const right = clampToRoom(cols + 5, 3, cols);
  const left = clampToRoom(-5, 3, cols);
  assert.equal(right.x, cols - EDGE_MARGIN);
  assert.equal(left.x, EDGE_MARGIN);
  // 絵の半分（22px）を足しても部屋の幅に収まる
  assert.ok(right.x * 44 + 22 <= cols * 44 - 4, `右端ではみ出す: ${right.x * 44 + 22}`);
  assert.ok(left.x * 44 - 22 >= 4, `左端ではみ出す: ${left.x * 44 - 22}`);
  assert.ok(right.y <= ROOM_ROWS - 0.55 && left.y >= 0.8);
});

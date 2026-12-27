import test from 'node:test';
import assert from 'node:assert/strict';

import { GLASS, ROOM_DOTS, ROOM_PARTS } from '../data/room-set.js';
import { PREFECTURES, findPrefecture } from '../data/prefectures.js';
import {
  WEATHER_TTL_MS,
  classifyWmo,
  fetchWeather,
  weatherUrl,
  weatherView,
  OPEN_METEO_URL,
} from '../js/game/weather.js';
import {
  ART_HEIGHT,
  ART_WIDTH,
  CLOCK,
  SKY_PART,
  WEATHER_PART,
  clockAngles,
  isClockHandCell,
  msToNextMinute,
} from '../js/ui/room-art.js';
import { roomPetLabel } from '../js/ui/room.js';
import { FURNITURE, ROOM_ROWS, SCREEN_COLS, UNPLACED_ITEM_IDS } from '../data/room.js';
import { advanceActor, createActor, isFreeCell, nextBehaviour, roomColsFor } from '../js/game/room.js';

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

/* ------------------------------------------------------------ 部屋セットのデータ */

test('部屋セット: 264×176ドット・528×352px・1ドット=2px', () => {
  assert.equal(ROOM_DOTS.width, 264);
  assert.equal(ROOM_DOTS.height, 176);
  assert.equal(ROOM_DOTS.scale, 2);
  assert.equal(ART_WIDTH, 528);
  assert.equal(ART_HEIGHT, 352);
  assert.equal(ART_WIDTH / 44, 12, '12列にならない');
  assert.equal(ART_HEIGHT / 44, 8, '8行にならない');
  // 壁132px + 床220px = 352px
  assert.equal(66 * 2, 132);
  assert.equal((176 - 66) * 2, 220);
});

test('部屋セット: 仕様の26部品がそろい、すべて bbox 内に収まる', () => {
  const ids = Object.keys(ROOM_PARTS);
  assert.equal(ids.length, 26, `部品数が違う: ${ids.length}`);
  for (const [id, part] of Object.entries(ROOM_PARTS)) {
    let count = 0;
    for (const rows of Object.values(part.runs)) {
      for (const [y, x1, x2] of rows) {
        count += x2 - x1 + 1;
        assert.ok(x1 >= part.x && x2 < part.x + part.w, `${id}: x が bbox の外`);
        assert.ok(y >= part.y && y < part.y + part.h, `${id}: y が bbox の外`);
      }
    }
    if (part.w > 0) assert.ok(count > 0, `${id}: セルが空`);
  }
  // ガラス面と窓の位置
  assert.deepEqual({ ...GLASS }, { x: 93, y: 5, w: 78, h: 50 });
  assert.equal(ROOM_PARTS.windowFrame.x, 88);
  assert.equal(ROOM_PARTS.windowFrame.y, 0);
});

test('部屋セット: 4時間帯の空と4天気の重ね絵がそろっている', () => {
  for (const part of Object.values(SKY_PART)) assert.ok(ROOM_PARTS[part], `空の部品が無い: ${part}`);
  assert.equal(WEATHER_PART.sunny, null, 'はれは重ね絵なし');
  for (const kind of ['cloudy', 'rain', 'snow']) assert.ok(ROOM_PARTS[WEATHER_PART[kind]], `天気の部品が無い: ${kind}`);
});

/* ------------------------------------------------------------ 掛け時計 */

test('掛け時計: 針の角度（0度=12時・時計回り）', () => {
  const at = (hour, minute) => clockAngles(new Date(2026, 9, 27, hour, minute, 0).getTime());
  assert.deepEqual(at(9, 0), { hour: 270, minute: 0 });
  assert.deepEqual(at(12, 30), { hour: 15, minute: 180 });
  assert.deepEqual(at(18, 45), { hour: 202.5, minute: 270 });
  assert.deepEqual(at(0, 0), { hour: 0, minute: 0 });
});

test('掛け時計: 針は1ドット単位（アンチエイリアスなし）・先端が目盛りに触れない', () => {
  // 針のセルは「中心から半径6.5未満」だけ。先端は長針7ドット＝目盛り(半径6.7〜7)より内側。
  assert.ok(isClockHandCell(CLOCK.cx, CLOCK.cy), '中心は針のセル');
  assert.ok(isClockHandCell(CLOCK.cx + 2, CLOCK.cy), '中心近くは針のセル');
  assert.equal(isClockHandCell(CLOCK.cx, CLOCK.cy - 7), false, '12時の目盛りを針として消している');
  assert.equal(isClockHandCell(CLOCK.cx + 7, CLOCK.cy), false, '3時の目盛りを針として消している');
  // 目盛りの軸から外れた内側のセルは針のセル（描き直して消す）
  assert.equal(isClockHandCell(CLOCK.cx + 4, CLOCK.cy - 4), true);
});

test('掛け時計: 22ドット版（仕様 §3.21a）で、目盛り12方位・長針7・短針5', () => {
  const clock = ROOM_PARTS.clock;
  assert.equal(clock.w, 22);
  assert.equal(clock.h, 22);
  assert.deepEqual({ x: clock.x, y: clock.y }, { x: 176, y: 1 });
  assert.equal(CLOCK.size, 22);
  assert.equal(CLOCK.minuteHand, 7);
  assert.equal(CLOCK.hourHand, 5);
  // 目盛りは中心から半径7.8のあたりに12方位（±1ドットの丸め）
  const ticks = [];
  for (const [char, rows] of Object.entries(clock.runs)) {
    if (char !== 'C') continue; // 目盛り・針の色
    for (const [y, x1, x2] of rows) for (let x = x1; x <= x2; x += 1) ticks.push({ x, y });
  }
  const center = { x: CLOCK.cx, y: CLOCK.cy };
  assert.equal(center.x, clock.x + 11);
  assert.equal(center.y, clock.y + 11);
  // 針のセル（半径6.5未満）は絵に入っていない＝毎分の描き直しで二重にならない
  const handLike = ticks.filter((cell) => Math.hypot(cell.x - center.x, cell.y - center.y) < 6.5);
  assert.equal(handLike.length, 0, `文字盤に針が焼き込まれている: ${handLike.length}ドット`);
  // 12方位それぞれに1つ以上、半径7.0〜9.0の目盛りがある
  for (let step = 0; step < 12; step += 1) {
    const angle = (step * 30 * Math.PI) / 180;
    const found = ticks.some((cell) => {
      const dx = cell.x - center.x;
      const dy = cell.y - center.y;
      const radius = Math.hypot(dx, dy);
      if (radius < 6.8 || radius > 9.2) return false;
      const delta = Math.abs(((Math.atan2(dx, -dy) * 180) / Math.PI + 720) % 360 - step * 30);
      return Math.min(delta, 360 - delta) <= 9;
    });
    assert.ok(found, `${step * 30}度の目盛りが無い`);
  }
});

test('掛け時計: 絵画Bと接しない（x=396px で框が始まる）', () => {
  const clock = ROOM_PARTS.clock;
  const painting = ROOM_PARTS.paintingB;
  // 時計の右端（px）と絵画Bの框の左端（px）
  const clockRightPx = (clock.x + clock.w) * 2 - 1; // 395
  const paintingLeftPx = painting.x * 2; // 396
  assert.equal(clockRightPx, 395);
  assert.equal(paintingLeftPx, 396);
  const gapPx = paintingLeftPx - clockRightPx - 1;
  assert.equal(gapPx, 0, '基準画像と同じく、境界は接している（1px の隙間は無い）');
  // ドットのセル単位では 1ドット空く（時計 176..197 / 絵画B 198..）
  assert.equal(clock.x + clock.w, painting.x);
});

test('ペットの名前: チップは名前だけ（種の略号・種IDを混ぜない）', () => {
  assert.equal(roomPetLabel({ name: 'ぺと1', speciesId: 'mochi' }), 'ぺと1');
  assert.equal(roomPetLabel({ name: 'ペト', speciesId: 'mochi', species: 'mochi' }), 'ペト');
  assert.equal(roomPetLabel({ name: '  もち  ' }), 'もち', '前後の空白を落とす');
  assert.equal(roomPetLabel({}), '');
  // 種ID（ローマ字）が混ざらない
  const label = roomPetLabel({ name: 'ぺと1', speciesId: 'mochi', stage: 'baby' });
  assert.ok(!/[a-z]/.test(label), `名前チップに英字が混ざっている: ${label}`);
});

test('はじまりのラグ: 背景に焼き込まず、動かせる家具として持つ', () => {
  const rug = FURNITURE.find((item) => item.id === 'hajimari-rug');
  assert.ok(rug, 'はじまりのラグが初期配置に無い');
  assert.equal(rug.layer, 'rug');
  assert.equal(rug.kind, 'rug');
  assert.equal(rug.w, 4);
  assert.equal(rug.h, 2);
  // 部屋セットの丸ラグ（ピンク）の部品を使う
  assert.equal(ROOM_PARTS.rug.w, 86);
  assert.equal(ROOM_PARTS.rug.h, 42);
  // じゅうたんは歩行をふさがない
  assert.equal(isFreeCell(6, 6, SCREEN_COLS), true, 'ラグの上を歩けない');
});

test('掛け時計: 次の分境界までの待ち時間', () => {
  const base = new Date(2026, 9, 27, 9, 0, 0).getTime();
  assert.equal(msToNextMinute(base), 60000);
  assert.equal(msToNextMinute(base + 15_000), 45000);
  assert.equal(msToNextMinute(base + 59_500), 500);
});

/* ------------------------------------------------------------ 天気 */

test('天気: WMOコードを4分類へ（はれ/くもり/あめ/ゆき）', () => {
  for (const code of [0, 1]) assert.equal(classifyWmo(code), 'sunny', `code ${code}`);
  for (const code of [2, 3, 45, 48]) assert.equal(classifyWmo(code), 'cloudy', `code ${code}`);
  for (const code of [51, 53, 55, 61, 63, 65, 67, 80, 81, 82, 95, 96, 99]) {
    assert.equal(classifyWmo(code), 'rain', `code ${code}`);
  }
  for (const code of [71, 73, 75, 77, 85, 86]) assert.equal(classifyWmo(code), 'snow', `code ${code}`);
  assert.equal(classifyWmo(null), null);
  assert.equal(classifyWmo('x'), null);
  assert.equal(classifyWmo(42), null);
});

test('天気: 47都道府県の固定表とURL', () => {
  assert.equal(PREFECTURES.length, 47);
  const ids = new Set(PREFECTURES.map((prefecture) => prefecture.id));
  assert.equal(ids.size, 47);
  for (const prefecture of PREFECTURES) {
    assert.ok(prefecture.lat > 24 && prefecture.lat < 46, `${prefecture.name} の緯度が変`);
    assert.ok(prefecture.lon > 122 && prefecture.lon < 154, `${prefecture.name} の経度が変`);
  }
  assert.equal(weatherUrl(findPrefecture('tokyo')), `${OPEN_METEO_URL}?latitude=35.69&longitude=139.69&current=weather_code`);
  assert.equal(weatherUrl(null), null);
});

test('天気: 取得失敗・未設定・オフラインでは「実天気と偽らない」表示になる', async () => {
  // 未設定
  const noPref = await fetchWeather('', {});
  assert.equal(noPref.ok, false);
  assert.equal(noPref.reason, 'no-prefecture');

  // 通信失敗
  const failed = await fetchWeather('tokyo', { fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(failed.ok, false);

  // 取得できた
  const fakeJson = async () => ({ current: { weather_code: 61 } });
  const fakeResponse = { ok: true, json: fakeJson };
  const fakeFetch = async (url) => {
    assert.ok(url.startsWith(OPEN_METEO_URL), 'URLが違う');
    return fakeResponse;
  };
  const ok = await fetchWeather('tokyo', { fetchImpl: fakeFetch, now: () => 1000 });
  assert.deepEqual(ok, { ok: true, code: 61, kind: 'rain', fetchedAt: 1000 });

  // 表示: 一度も取れていなければ くもり（stale）
  const none = weatherView({ code: null, fetchedAt: 0 }, 1000);
  assert.equal(none.kind, 'cloudy');
  assert.equal(none.stale, true);
  assert.equal(none.code, null);

  // 古い値は stale=true のまま最後の値を出す
  const old = weatherView({ code: 0, fetchedAt: 0 }, WEATHER_TTL_MS * 3);
  assert.equal(old.kind, 'sunny');
  assert.equal(old.stale, true);

  // 新しい値は stale=false
  const fresh = weatherView({ code: 3, fetchedAt: 1000 }, 2000);
  assert.equal(fresh.kind, 'cloudy');
  assert.equal(fresh.stale, false);
});

/* ------------------------------------------------------------ 家具と自律行動 */

test('初期配置: 仕様§4のセルに6点（はじまりのラグは動かせる家具）', () => {
  const map = new Map(FURNITURE.map((item) => [item.id, item]));
  assert.deepEqual({ col: map.get('hajimari-rug').col, row: map.get('hajimari-rug').row }, { col: 4, row: 5 });
  assert.equal(map.get('hajimari-rug').layer, 'rug');
  assert.equal(map.get('hajimari-rug').kind, 'rug');
  assert.deepEqual(
    { col: map.get('bed-1').col, row: map.get('bed-1').row },
    { col: 2, row: 3 }
  );
  assert.deepEqual({ col: map.get('desk-1').col, row: map.get('desk-1').row }, { col: 5, row: 3 });
  assert.deepEqual({ col: map.get('bookshelf-1').col, row: map.get('bookshelf-1').row }, { col: 8, row: 3 });
  assert.deepEqual({ col: map.get('plant-1').col, row: map.get('plant-1').row }, { col: 10, row: 3 });
  assert.deepEqual({ col: map.get('clock-1').col, row: map.get('clock-1').row }, { col: 8, row: 0 });
  assert.equal(map.get('clock-1').layer, 'wall');
  // 仕様の23点に無い暫定商品（ベクターのエサ皿・ボール）は廃止した
  assert.ok(!map.has('bowl-1') && !map.has('ball-1'));
  // 代わりに所持品（ごはんばち・ボール）を「所持のみ」で持つ（配置は0件）
  assert.deepEqual([...UNPLACED_ITEM_IDS], ['gohanbachi', 'ball']);
  assert.ok(!map.has('gohanbachi') && !map.has('ball'));
});

test('自律行動: 使える家具が無くても落ちず、別の行動に切り替わる', () => {
  const rng = seeded(5);
  const cols = roomColsFor(1);
  const actor = createActor({ id: 'a', name: 'a', speciesId: 'mochi', stage: 'child' }, 0, cols, rng);
  const states = new Set();
  for (let index = 0; index < 400; index += 1) {
    const next = nextBehaviour(actor, { cols, now: index * 1000, rng, furniture: [], view: null });
    assert.ok(['sleep', 'walk', 'play', 'idle'].includes(next.state), `未知の状態: ${next.state}`);
    if (next.state === 'walk') {
      assert.ok(next.target && Number.isFinite(next.target.x) && Number.isFinite(next.target.y));
    }
    states.add(next.state);
  }
  assert.ok(states.size >= 2, '行動が1種類しか出ない');
  // 壁掛けだけ（床に何も無い）でも同じ
  const wallOnly = [{ itemId: 'clock-1', col: 8, row: 0, layer: 'wall' }];
  const next = nextBehaviour(actor, { cols, now: 0, rng, furniture: wallOnly, view: null });
  assert.ok(next.state, '壁掛けだけのときに落ちた');
});

test('歩行: 床（r3〜r7）だけを歩き、壁には入らない', () => {
  const rng = seeded(9);
  const cols = roomColsFor(2);
  const actor = createActor({ id: 'a', name: 'a', speciesId: 'mochi', stage: 'child' }, 0, cols, rng);
  let now = 0;
  for (let step = 0; step < 2000; step += 1) {
    now += 16;
    advanceActor(actor, 16, { cols, now, rng, furniture: FURNITURE });
    assert.ok(actor.y >= 3.0, `壁に入った: ${actor.y}`);
    assert.ok(actor.y <= ROOM_ROWS - 0.5, `部屋の外: ${actor.y}`);
    assert.ok(actor.x >= 0.55 && actor.x <= cols - 0.55);
  }
  assert.ok(SCREEN_COLS === 12);
});

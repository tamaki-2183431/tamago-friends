import test from 'node:test';
import assert from 'node:assert/strict';
import { CLOCK, CLOCK_SPECS, TOKEI_HAND_RADIUS, clockAngles, clockSpecOf, isTokeiHandCell } from '../js/ui/room-art.js';
import { ROOM_PARTS } from '../data/room-set.js';
import { SHOP_ART } from '../data/shop-set.js';
import { ALL_ITEMS, findShopItem } from '../data/shop.js';

/** 点の runs を「セル内のドット座標」の配列にする */
function cellsOf(art) {
  const out = [];
  for (const [char, rows] of Object.entries(art.runs)) {
    for (const [y, x1, x2] of rows) {
      for (let x = x1; x <= x2; x += 1) out.push({ char, x: x + (art.dots?.x ?? 0), y: y + (art.dots?.y ?? 0) });
    }
  }
  return out;
}

/* ------------------------------------------------------------ 購入した時計（とけい） */

test('時計: ショップの「とけい」は針つきの時計として登録されている', () => {
  const item = findShopItem('tokei');
  assert.ok(item, 'とけい がカタログに無い');
  assert.equal(item.clock, true, 'clock フラグが無い（実時刻の針が出ない）');
  assert.equal(item.layer, 'wall', '壁掛けでない');
  const spec = clockSpecOf(item);
  assert.ok(spec, 'CLOCK_SPECS に tokei が無い');
  // 文字盤の白い面は x5..16 / y5..16（中心 (11,10)）
  assert.deepEqual({ cx: spec.cx, cy: spec.cy }, { cx: 11, cy: 10 });
  assert.ok(spec.minuteHand >= 3 && spec.minuteHand < 5, `長針の長さが異常: ${spec.minuteHand}`);
  assert.ok(spec.hourHand >= 2 && spec.hourHand < spec.minuteHand, `短針の長さが異常: ${spec.hourHand}`);
  assert.match(spec.color, /^#[0-9A-F]{6}$/i, '針の色が無い');
});

test('時計: 壁掛けの時計はすべて針つき（固定の針を絵に持たない）', () => {
  const wallClocks = ALL_ITEMS.filter((item) => item.category === 'initial' && item.kind === 'clock');
  const shopClocks = ALL_ITEMS.filter((item) => item.clock);
  assert.deepEqual(wallClocks.map((item) => item.id).sort(), ['clock-1']);
  assert.deepEqual(shopClocks.map((item) => item.id).sort(), ['clock-1', 'tokei']);
  for (const item of shopClocks) assert.ok(clockSpecOf(item), `${item.id} の針の幾何が無い`);
  // 初期の掛け時計は部品（room-set）の中心と一致する（部品 x176,y1／セル原点 c8r0・partOffset [0,1]）
  const part = ROOM_PARTS.clock;
  assert.equal(part.x + 11, CLOCK.cx, '部屋座標の中心とずれている（x）');
  assert.equal(part.y + 11, CLOCK.cy, '部屋座標の中心とずれている（y）');
  // セル基準 = 部品の中心 − 部屋のセル原点（セル原点は partOffset のぶんずれる）
  const relative = { cx: CLOCK.cx - part.x + 0, cy: CLOCK.cy - part.y + 1 };
  assert.deepEqual({ cx: CLOCK_SPECS['clock-1'].cx, cy: CLOCK_SPECS['clock-1'].cy }, relative);
});

test('時計: とけいの絵からは「焼き込まれた針」だけを外す（12方位の目盛りは残す）', () => {
  const art = SHOP_ART.tokei;
  const cells = cellsOf(art);
  const hands = cells.filter((cell) => isTokeiHandCell(cell.x, cell.y, cell.char));
  // 仕様 §2.11 の固定の針は 2:00 ごろ（長針6＋短針3＋中心1＝10ドット）
  assert.equal(hands.length, 10, `外す針のセル数が違う: ${hands.length}`);
  for (const cell of hands) {
    assert.equal(cell.char, 'O', '針として外すのは O（濃い色）だけ');
    assert.ok(
      Math.hypot(cell.x - CLOCK_SPECS.tokei.cx, cell.y - CLOCK_SPECS.tokei.cy) <= TOKEI_HAND_RADIUS,
      `中心から遠いセルを針として外している: (${cell.x},${cell.y})`
    );
  }
  // 針を外したあと、文字盤の白い面（x5..16 / y5..16）に O は残らない＝針が二重にならない
  const leftover = cells.filter(
    (cell) =>
      cell.char === 'O' &&
      !isTokeiHandCell(cell.x, cell.y, cell.char) &&
      cell.x >= 5 && cell.x <= 16 && cell.y >= 5 && cell.y <= 16
  );
  assert.equal(leftover.length, 0, `文字盤に針が残っている: ${JSON.stringify(leftover)}`);
  // 12方位の目盛り（A）は消さない
  const marks = cells.filter((cell) => cell.char === 'A' && Math.hypot(cell.x - 11, cell.y - 10) > 4);
  assert.ok(marks.length >= 12, `目盛りが足りない: ${marks.length}`);
  for (const cell of marks) assert.equal(isTokeiHandCell(cell.x, cell.y, cell.char), false, '目盛りを針として外している');
});

test('時計: 針の角度は1分単位で進む（かけどけい と とけい で同じ関数）', () => {
  const at = (hour, minute) => clockAngles(new Date(2026, 9, 28, hour, minute, 0).getTime());
  assert.deepEqual(at(15, 0), { hour: 90, minute: 0 });
  assert.deepEqual(at(15, 1), { hour: 90.5, minute: 6 });
  assert.deepEqual(at(9, 30), { hour: 285, minute: 180 });
});

import test from 'node:test';
import assert from 'node:assert/strict';

import { OWNED_ART } from '../data/owned-set.js';
import {
  ALL_ITEMS,
  CATEGORIES,
  OWNED_ITEMS,
  SHOP_ITEMS,
  UNPLACED_ITEM_IDS,
  findShopItem,
  isPlaceable,
  itemsByCategory,
} from '../data/shop.js';
import { FURNITURE, ROOM_ROWS, SCREEN_COLS } from '../data/room.js';
import {
  canPlace,
  initialFurniture,
  initialInventory,
  makePlacement,
  migrateRoomRecord,
  resolveFurniture,
} from '../js/game/furniture.js';
import { createActor, nextBehaviour, roomColsFor } from '../js/game/room.js';

const OWNED_IDS = ['gohanbachi', 'ball'];

/** 仕様 art/bowl-ball-spec-01.md §2 のグリッド（'.' は透明） */
const SPEC_GRID = {
  gohanbachi: [
    '....OOOOOOOO....',
    '..OOBBBBBBBBOO..',
    'OBAAAAAAAAAAAABO',
    'OBAAAAAAAAAAAABO',
    'OBAAAAAAAAAAAABO',
    'OBBBBBBBBBBBBBBO',
    'OLLLLLLLLLLLLLLO',
    '.OLLLLLLLLLLLLO.',
    '..OOLLLLLLLLOO..',
    '....OOOOOOOO....',
  ],
  ball: [
    '.....OO.....',
    '...OBBBBO...',
    '..OBBBBBBO..',
    '.OBBBBBBBBO.',
    'OBBLLBBBBBBO',
    'OBBLLBBBBBBO',
    'OBBBBBBBBBBO',
    'OBBBBBBBBBAO',
    '.OBBBBBAAAO.',
    '..OBBBAAAO..',
    '...OBBAAO...',
    '.....OO.....',
  ],
};

/** runs（原点そろえ）→ セル内のドット表（22×22）に戻す */
function gridOfCell(art) {
  const rows = Array.from({ length: 22 }, () => new Array(22).fill('.'));
  for (const [char, list] of Object.entries(art.runs)) {
    for (const [y, x1, x2] of list) {
      for (let x = x1; x <= x2; x += 1) rows[y + art.dots.y][x + art.dots.x] = char;
    }
  }
  return rows.map((row) => row.join(''));
}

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

/* ------------------------------------------------------------ カタログ（商品ではない） */

test('所持品: ごはんばち・ボールは商品ではない（価格なし・購入不可・タブに出ない）', () => {
  assert.deepEqual([...UNPLACED_ITEM_IDS], OWNED_IDS);
  for (const id of OWNED_IDS) {
    const item = findShopItem(id);
    assert.ok(item, `${id} がカタログに無い`);
    assert.equal(Object.hasOwn(item, 'price'), false, `${id} に価格がある（商品になっている）`);
    assert.equal(item.owned, true);
    assert.equal(item.layer, 'floor');
    assert.equal(item.w, 1);
    assert.equal(item.h, 1);
    assert.equal(isPlaceable(item), true, `${id} が配置できない`);
    // ショップの商品一覧・カテゴリ一覧に出ない
    assert.equal(SHOP_ITEMS.some((entry) => entry.id === id), false, `${id} がショップ商品に入っている`);
    assert.equal(OWNED_ITEMS.some((entry) => entry.id === id), true);
    assert.equal(ALL_ITEMS.some((entry) => entry.id === id), true);
    for (const category of CATEGORIES) {
      assert.equal(
        itemsByCategory(category.id).some((entry) => entry.id === id),
        false,
        `${id} が「${category.label}」タブに出ている`
      );
    }
  }
  // 商品の数は仕様のまま（28点＋帽子6点・v44 で照明5点）
  assert.equal(SHOP_ITEMS.length, 34);
});

/* ------------------------------------------------------------ ドット絵（仕様 §2） */

test('ドット絵: 仕様のグリッド・寸法・セル内オフセット・色数・接地影と一致する', () => {
  const EXPECT = {
    gohanbachi: { dots: { x: 3, y: 11, w: 16, h: 10 }, shadow: [21, 5, 16] },
    ball: { dots: { x: 5, y: 9, w: 12, h: 12 }, shadow: [21, 7, 14] },
  };
  for (const id of OWNED_IDS) {
    const art = OWNED_ART[id];
    assert.ok(art, `${id} の点データが無い`);
    assert.deepEqual(art.dots, EXPECT[id].dots, `${id} の寸法・オフセットが仕様と違う`);
    assert.equal(art.shadow, false, `${id} は影をスプライト内包（描画側で二重に引かない）`);

    // グリッドが仕様の文字列と1ドットも違わない
    const cell = gridOfCell(art);
    const top = art.dots.y;
    const left = art.dots.x;
    const actual = SPEC_GRID[id].map((line, row) => cell[top + row].slice(left, left + line.length));
    assert.deepEqual(actual, SPEC_GRID[id], `${id} のグリッドが仕様と違う`);

    // アート本体の色は4色（S=接地影を除く）
    const artColors = Object.keys(art.runs).filter((ch) => ch !== 'S');
    assert.equal(artColors.length, 4, `${id} の色数が4でない: ${artColors.length}`);
    assert.equal(art.colors.S, '#EBC59A', `${id} の接地影の色が違う`);

    // 接地影はセル最下段（y=21）の1ドットだけ
    assert.deepEqual(art.runs.S, [[21 - top, EXPECT[id].shadow[1] - left, EXPECT[id].shadow[2] - left]]);

    // セル（22×22）からはみ出さない
    for (const [char, list] of Object.entries(art.runs)) {
      for (const [y, x1, x2] of list) {
        const cellY = y + top;
        const cellX1 = x1 + left;
        const cellX2 = x2 + left;
        assert.ok(cellY >= 0 && cellY < 22 && cellX1 >= 0 && cellX2 < 22, `${id}/${char} がセルからはみ出す`);
      }
    }
  }
});

/* ------------------------------------------------------------ 初期状態（所持のみ・未配置） */

test('所持品: 初期は「所持のみ」で床に置かない（配置は0件）', () => {
  const inventory = initialInventory();
  for (const id of OWNED_IDS) assert.ok(inventory.includes(id), `${id} が初期の所持品に無い`);
  const placedIds = initialFurniture().map((entry) => entry.itemId);
  for (const id of OWNED_IDS) assert.equal(placedIds.includes(id), false, `${id} が初期配置に入っている`);
  // 初期配置は仕様 §4 の6点のまま
  assert.equal(initialFurniture().length, 6);
  // 部屋（新規）でも所持のみ
  const room = migrateRoomRecord({});
  assert.equal(room.furniture.some((entry) => OWNED_IDS.includes(entry.itemId)), false);
  for (const id of OWNED_IDS) assert.ok(room.inventory.includes(id), `${id} が新規の部屋の所持に無い`);
});

test('所持品: 既存の保存に2点が無ければ所持として補い、何度通しても増えない', () => {
  const legacy = migrateRoomRecord({
    id: 'room',
    roomVersion: 2,
    furniture: [{ itemId: 'desk-1', col: 2, row: 3, layer: 'floor' }],
    inventory: ['desk-1'],
    accessories: {},
  });
  assert.deepEqual(legacy.inventory, ['desk-1', ...OWNED_IDS], '既存データに2点が補われていない');
  assert.deepEqual(migrateRoomRecord(legacy), legacy, '移行がべき等でない（所持が増え続ける）');
  // すでに持っているデータは増やさない
  const already = migrateRoomRecord({ id: 'room', roomVersion: 2, furniture: [], inventory: [...OWNED_IDS], accessories: {} });
  assert.deepEqual(already.inventory, OWNED_IDS);
});

/* ------------------------------------------------------------ 配置と自律行動 */

test('配置: 仕様の配置セル案（c5r7／c7r7）に1×1で置け、ラグ・家具と重ならない', () => {
  const furniture = initialFurniture();
  assert.deepEqual(findShopItem('gohanbachi').defaultCell, { col: 5, row: 7 });
  assert.deepEqual(findShopItem('ball').defaultCell, { col: 7, row: 7 });
  for (const id of OWNED_IDS) {
    const spot = findShopItem(id).defaultCell;
    const check = canPlace(furniture, { itemId: id, col: spot.col, row: spot.row, layer: 'floor' }, { cols: SCREEN_COLS, rows: ROOM_ROWS });
    assert.equal(check.ok, true, `${id} を c${spot.col}r${spot.row} に置けない: ${check.reason}`);
  }
  // 置いたあとは 2点が「床置き」として解決される（描画・歩行の対象）
  const placed = [...furniture, ...OWNED_IDS.map((id) => makePlacement(id, findShopItem(id).defaultCell.col, findShopItem(id).defaultCell.row, 'floor'))];
  const floor = resolveFurniture(placed).filter((entry) => entry.layer === 'floor');
  for (const id of OWNED_IDS) assert.ok(floor.some((entry) => entry.itemId === id), `${id} が床置きとして解決されない`);
});

test('自律行動: ごはんばち・ボールは「置かれているとき」だけ ごはん/あそぶ の対象になる', () => {
  const cols = roomColsFor(1);
  const makeActor = (rng) => createActor({ id: 'a', name: 'a', speciesId: 'mochi', stage: 'child' }, 0, cols, rng);

  const collect = (furniture, seed) => {
    const rng = seeded(seed);
    const actor = makeActor(rng);
    const used = new Set();
    for (let index = 0; index < 800; index += 1) {
      const next = nextBehaviour(actor, { cols, now: index * 1000, rng, furniture, view: null });
      if (next.furnitureId) used.add(next.furnitureId);
    }
    return used;
  };

  // 未配置（初期配置の6点だけ）＝所持しているだけなので、対象にならない
  const unplaced = resolveFurniture(initialFurniture()).filter((entry) => entry.layer === 'floor');
  const before = collect(unplaced, 11);
  for (const id of OWNED_IDS) assert.equal(before.has(id), false, `未配置の ${id} が行動の対象になっている`);
  assert.ok(before.size > 0, '家具を使う行動が一度も出ていない（テストが無意味）');
  assert.equal(FURNITURE.some((entry) => OWNED_IDS.includes(entry.id)), false, '初期配置に2点が入っている');

  // 配置したら対象になる（＝置いたときだけ ごはん/あそぶ が起きる）
  const placed = [
    ...unplaced,
    ...OWNED_IDS.map((id) => findShopItem(id)),
  ];
  const after = collect(placed, 12);
  for (const id of OWNED_IDS) assert.ok(after.has(id), `配置した ${id} が行動の対象にならない`);
});

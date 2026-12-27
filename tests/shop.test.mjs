import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CATEGORIES,
  DEFAULT_FLOOR,
  DEFAULT_ITEM_IDS,
  DEFAULT_WALLPAPER,
  HAT_ITEMS,
  INITIAL_ITEMS,
  LAYERS,
  PRICE_TIERS,
  SHOP_ITEMS,
  WALL_ROWS,
  findShopItem,
  isPlaceable,
  itemsByCategory,
} from '../data/shop.js';
import { SHOP_ART } from '../data/shop-set.js';
import { ROOM_PARTS } from '../data/room-set.js';
import { ROOM_ROWS, SCREEN_COLS, UNPLACED_ITEM_IDS } from '../data/room.js';
import {
  canPlace,
  freeSpotFor,
  initialFurniture,
  makePlacement,
  migrateFurniture,
  migrateRoomRecord,
  moveFurniture,
  rectsOverlap,
  removeFurniture,
  resolveFurniture,
} from '../js/game/furniture.js';
import { createLedger, addCoins, historyWithBalances, spendCoins } from '../js/game/coins.js';
import { hatCells, hatPlacement } from '../js/ui/pet-accessory.js';

const STAGES = ['baby', 'child', 'adult'];

/* ------------------------------------------------------------ カタログ（仕様 shop-spec-01） */

/** 仕様 §1 のカタログ表そのまま（検算用の正） */
const SPEC = [
  ['maruiisu', 'まるいす', 'sit', 1, 1, 20, 4, 16, 14],
  ['zabuton', 'ざぶとん', 'sit', 1, 1, 20, 5, 18, 8],
  ['mori-no-isu', 'もりのいす', 'sit', 1, 2, 40, 5, 20, 30],
  ['tsukue', 'つくえ', 'place', 2, 2, 60, 5, 42, 32],
  ['ochadai', 'おちゃだい', 'place', 2, 1, 40, 5, 36, 19],
  ['hondana', 'ほんだな', 'place', 2, 2, 60, 5, 42, 36],
  ['tansu', 'たんす', 'place', 2, 2, 60, 5, 42, 34],
  ['nedoko', 'ねどこ', 'sleep', 2, 2, 60, 5, 40, 32],
  ['futon', 'ふとん', 'sleep', 3, 1, 40, 4, 62, 13],
  ['yumemakura', 'ゆめまくら', 'sleep', 1, 1, 20, 3, 16, 10],
  ['tokei', 'とけい', 'decor', 1, 1, 20, 5, 18, 18],
  ['oekaki', 'おえかき', 'decor', 1, 1, 20, 5, 20, 20],
  ['hanabin', 'はなびん', 'decor', 1, 2, 40, 5, 16, 40],
  ['ranpu', 'らんぷ', 'decor', 1, 2, 40, 5, 16, 33],
  ['kinoko-ranpu', 'きのこらんぷ', 'decor', 1, 1, 40, 5, 20, 17],
  ['tamago-ranpu', 'たまごらんぷ', 'decor', 1, 1, 100, 5, 18, 15],
  ['hotaru-bin', 'ほたるびん', 'decor', 1, 1, 20, 5, 12, 18],
  ['mikaduki-ranpu', 'みかづきらんぷ', 'decor', 1, 2, 60, 4, 15, 32],
  ['pengin-light', 'ぺんぎんライト', 'decor', 1, 1, 60, 5, 14, 19],
  ['happa', 'はっぱ', 'green', 1, 2, 40, 5, 22, 39],
  ['saboten', 'さぼてん', 'green', 1, 1, 20, 5, 14, 18],
  ['hana', 'はな', 'green', 1, 1, 20, 5, 16, 21],
  ['maruragu', 'まるらぐ', 'rug', 4, 2, 60, 3, 86, 42],
  ['shimaragu', 'しまらぐ', 'rug', 3, 2, 40, 4, 66, 40],
  ['hoshizora', 'ほしぞら', 'surface', 1, 1, 100, 3, 22, 22],
  ['mizutama', 'みずたま', 'surface', 1, 1, 40, 3, 22, 22],
  ['kinoyuka', 'きのゆか', 'surface', 1, 1, 40, 3, 22, 22],
  ['ishinoyuka', 'いしのゆか', 'surface', 1, 1, 60, 4, 22, 22],
];

test('ショップ: 28点ちょうど（＋帽子6点）で、IDが重複しない', () => {
  assert.equal(SHOP_ITEMS.length, 34);
  const products = SHOP_ITEMS.filter((item) => item.category !== 'hat');
  assert.equal(products.length, 28, `商品数が仕様と違う: ${products.length}`);
  const ids = SHOP_ITEMS.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, 'IDが重複している');
  // 仕様の種IDをそのまま使う（改名しない）
  assert.deepEqual(products.map((item) => item.id), SPEC.map(([id]) => id));
  assert.deepEqual(products.map((item) => item.name), SPEC.map(([, name]) => name));
});

test('ショップ: 8カテゴリの内訳が仕様どおり（3／4／3／9／3／2／4＋帽子6）', () => {
  assert.deepEqual(CATEGORIES.map((entry) => entry.label), [
    'すわる', 'おく', 'ねる', 'かざる', 'みどり', 'じゅうたん', 'かべとゆか', 'ぼうし',
  ]);
  const counts = CATEGORIES.map((entry) => itemsByCategory(entry.id).length);
  assert.deepEqual(counts, [3, 4, 3, 9, 3, 2, 4, 6]);
});

test('ショップ: 価格は20/40/60/100の4帯だけ（20が8・40が10・60が8・100が2・合計1240）', () => {
  const products = SHOP_ITEMS.filter((item) => item.category !== 'hat');
  const tiers = products.map((item) => item.price);
  assert.equal(tiers.filter((price) => price === 20).length, 8);
  assert.equal(tiers.filter((price) => price === 40).length, 10);
  assert.equal(tiers.filter((price) => price === 60).length, 8);
  assert.equal(tiers.filter((price) => price === 100).length, 2);
  for (const item of SHOP_ITEMS) assert.ok(PRICE_TIERS.includes(item.price), `${item.name} の価格が4帯以外: ${item.price}`);
  assert.equal(products.reduce((sum, item) => sum + item.price, 0), 1240);
});

test('ショップ: 帽子6点は4帯のうち20/40/60だけ・合計220（総額1460）', () => {
  assert.equal(HAT_ITEMS.length, 6);
  assert.deepEqual(HAT_ITEMS.map((item) => item.name), ['ぼうし', 'りぼん', 'はなかんむり', 'ほしのぼうし', 'おうかん', 'ゆきのぼうし']);
  for (const hat of HAT_ITEMS) assert.ok([20, 40, 60].includes(hat.price), `${hat.name} の価格が4帯以外: ${hat.price}`);
  const total = SHOP_ITEMS.reduce((sum, item) => sum + item.price, 0);
  assert.equal(total, 1460, `総額が仕様と違う: ${total}`);
});

test('ショップ: 各商品のドット絵が仕様の実寸・占有セル内・5色以内・偶数幅', () => {
  assert.equal(Object.keys(SHOP_ART).length, 28);
  // 月のかたち（みかづきらんぷ）は左右非対称なので、仕様どおり奇数幅15ドットを許す
  const ODD_WIDTH_OK = new Set(['mikaduki-ranpu']);
  for (const [id, , , w, h, , colors, dotW, dotH] of SPEC) {
    const art = SHOP_ART[id];
    assert.ok(art, `絵が無い: ${id}`);
    assert.equal(art.dots.w, dotW, `${id}: 実寸の幅が違う`);
    assert.equal(art.dots.h, dotH, `${id}: 実寸の高さが違う`);
    if (!ODD_WIDTH_OK.has(id)) assert.ok(art.dots.w % 2 === 0, `${id}: 幅が偶数でない`);
    assert.equal(Object.keys(art.colors).length, colors, `${id}: 色数が違う`);
    assert.ok(Object.keys(art.runs).length <= 5, `${id}: 5色を超えている`);
    // 占有セル（22×22×マス）の中に収まる
    assert.ok(art.dots.x >= 0 && art.dots.y >= 0, `${id}: 原点がセルの外`);
    assert.ok(art.dots.x + art.dots.w <= w * 22, `${id}: 占有セルからはみ出す（横）`);
    assert.ok(art.dots.y + art.dots.h <= h * 22, `${id}: 占有セルからはみ出す（縦）`);
    assert.equal(art.price, findShopItem(id).price, `${id}: 仕様と価格が違う`);
  }
});

test('ショップ: かべとゆかは22×22のタイル4種（色の差し替えではない）', () => {
  for (const id of ['hoshizora', 'mizutama', 'kinoyuka', 'ishinoyuka']) {
    const item = findShopItem(id);
    assert.equal(item.surface === 'wallpaper' || item.surface === 'floor', true, `${id}: surface が無い`);
    const tile = SHOP_ART[item.tile];
    assert.equal(tile.tile, true, `${id}: タイルではない`);
    assert.equal(tile.dots.w, 22);
    assert.equal(tile.dots.h, 22);
  }
  assert.equal(itemsByCategory('surface').filter((item) => item.surface === 'wallpaper').length, 2);
  assert.equal(itemsByCategory('surface').filter((item) => item.surface === 'floor').length, 2);
});

test('ショップ: じゅうたん2点は「はじまりのラグ」と別デザイン（同じ絵を2枚にしない）', () => {
  const rugs = itemsByCategory('rug');
  assert.deepEqual(rugs.map((item) => item.id), ['maruragu', 'shimaragu']);
  for (const rug of rugs) assert.equal(rug.layer, LAYERS.RUG);
  const initial = findShopItem('hajimari-rug');
  assert.ok(initial?.part, 'はじまりのラグは部屋セットの部品で描く');
  for (const rug of rugs) assert.notEqual(rug.art, initial.part, `${rug.name} が はじまりのラグと同じ絵`);
});

test('ショップ: 初期家具6点は無料で所持済み・絵（部品）を持つ', () => {
  assert.equal(DEFAULT_ITEM_IDS.length, 6);
  assert.deepEqual(DEFAULT_ITEM_IDS, ['hajimari-rug', 'bed-1', 'desk-1', 'bookshelf-1', 'plant-1', 'clock-1']);
  for (const item of INITIAL_ITEMS) {
    assert.equal(item.price, 0, `${item.name} が無料ではない`);
    assert.equal(item.free, true);
    assert.ok(item.part, `初期家具に部屋セットの部品が無い: ${item.id}`);
    assert.ok(ROOM_PARTS[item.part], `部品が無い: ${item.id}`);
    assert.ok(findShopItem(item.id), `カタログから引けない: ${item.id}`);
  }
});

test('ショップ: 絵を持たない商品は無い（ベクターのフォールバックを残さない）', () => {
  for (const item of SHOP_ITEMS) {
    if (item.category === 'hat') {
      assert.ok(item.hat, `${item.name}: 帽子の絵が無い`);
      continue;
    }
    assert.ok(item.art && SHOP_ART[item.art], `${item.name}: ドット絵が無い`);
  }
  for (const item of INITIAL_ITEMS) assert.ok(item.part && ROOM_PARTS[item.part], `${item.name}: 部品が無い`);
  // 一時しのぎの色見本（palette/look）はカタログから消えている
  for (const item of SHOP_ITEMS) {
    assert.equal(item.look, undefined, `${item.name}: look が残っている`);
    assert.equal(item.palette, undefined, `${item.name}: palette が残っている`);
  }
});

test('ショップ: 置ける商品はレイヤー3種のどれかで、壁掛けは壁面に収まる', () => {
  for (const item of SHOP_ITEMS) {
    if (!isPlaceable(item)) continue;
    assert.ok([LAYERS.FLOOR, LAYERS.WALL, LAYERS.RUG].includes(item.layer), `${item.name} のレイヤーが変: ${item.layer}`);
    assert.ok((item.w ?? 0) >= 1 && (item.h ?? 0) >= 1, `${item.name} のサイズが変`);
    assert.ok((item.w ?? 1) <= SCREEN_COLS && (item.h ?? 1) <= ROOM_ROWS, `${item.name} が部屋より大きい`);
    if (item.layer === LAYERS.WALL) assert.ok((item.h ?? 1) <= WALL_ROWS, `${item.name} が壁面に収まらない`);
  }
  const layers = new Set(SHOP_ITEMS.filter(isPlaceable).map((item) => item.layer));
  assert.deepEqual([...layers].sort(), [LAYERS.FLOOR, LAYERS.RUG, LAYERS.WALL].sort());
});

test('ショップ: 帽子6点は仕様の寸法・色数で、下端が頭頂の行に載る', () => {
  const SPEC_HATS = [
    ['hat-cap', 15, 6, 2],
    ['hat-ribbon', 14, 5, 2],
    ['hat-flower-crown', 15, 4, 3],
    ['hat-star-cap', 12, 6, 3],
    ['hat-crown', 14, 5, 2],
    ['hat-snow-cap', 13, 6, 4],
  ];
  assert.deepEqual(HAT_ITEMS.map((hat) => hat.id), SPEC_HATS.map(([id]) => id));
  for (const [id, w, h, colors] of SPEC_HATS) {
    const hat = findShopItem(id);
    assert.equal(hat.hat.rows.length, h, `${id}: 高さが違う`);
    for (const row of hat.hat.rows) assert.equal(row.length, w, `${id}: 幅が違う`);
    assert.equal(Object.keys(hat.hat.colors).length, colors, `${id}: 色数が違う`);
    assert.ok(Object.keys(hat.hat.colors).length <= 5, `${id}: 5色を超えている`);
    // 装着位置: 帽子の下端 = 頭頂（ベビーy8・こどもy6・おとなy5）
    for (const [stage, headTop] of [['baby', 8], ['child', 6], ['adult', 5]]) {
      const place = hatPlacement(hat, stage);
      assert.equal(place.headTop, headTop);
      assert.equal(place.y0 + h - 1, headTop, `${id}/${stage}: 下端が頭頂に載っていない`);
      for (const cell of hatCells(hat, stage)) {
        assert.ok(cell.x >= 0 && cell.x <= 23 && cell.y >= 0 && cell.y <= 23, `${id}/${stage}: 24×24の枠の外`);
      }
      assert.ok(hatCells(hat, stage).length > 8, `${id}/${stage}: セルが少ない`);
    }
  }
});

test('ショップ: 帽子はペットの背面（うさぎの耳・アンテナが前に出る）', () => {
  // CSS の重なり順（.room-pet__hat の z-index がペット本体より下）で担保する
  // ここでは「帽子のデータが24×24の上端（y0..5）に収まる」ことだけを機械的に確認する
  for (const hat of HAT_ITEMS) {
    const cells = hatCells(hat, 'adult');
    assert.ok(cells.every((cell) => cell.y <= 5), `${hat.name}: おとなの帽子が y0..5 の外に出ている`);
  }
});

/* ------------------------------------------------------------ 配置 */

const bedPlacement = { itemId: 'bed-1', col: 1, row: 5, layer: LAYERS.FLOOR };

test('配置: 部屋の外・壁の外の行には置けない', () => {
  const furniture = [bedPlacement];
  assert.equal(canPlace(furniture, { itemId: 'zabuton', col: -1, row: 3 }).ok, false);
  assert.equal(canPlace(furniture, { itemId: 'zabuton', col: 0, row: -1 }).ok, false);
  assert.equal(canPlace(furniture, { itemId: 'bed-1', col: SCREEN_COLS - 1, row: 0 }).reason, 'bounds');
  assert.equal(canPlace(furniture, { itemId: 'zabuton', col: SCREEN_COLS - 1, row: ROOM_ROWS - 1 }).ok, true);
  // 壁掛けは壁面（0〜2行目）の外に出せない
  assert.equal(canPlace([], { itemId: 'tokei', col: 2, row: 3 }).reason, 'wall-area');
  assert.equal(canPlace([], { itemId: 'tokei', col: 2, row: WALL_ROWS - 1 }).ok, true);
});

test('配置: 同一レイヤーのセル重なりは不可・レイヤーが違えば重ねられる', () => {
  const furniture = [bedPlacement];
  const onBed = canPlace(furniture, { itemId: 'hana', col: 2, row: 5 });
  assert.equal(onBed.ok, false);
  assert.equal(onBed.reason, 'overlap');
  assert.equal(onBed.conflictId, 'bed-1');

  // じゅうたん（床下）はベッドと重ねられる
  const rug = canPlace(furniture, { itemId: 'maruragu', col: 1, row: 5 });
  assert.equal(rug.ok, true, 'じゅうたんと床置きの重なりが禁止されている');

  // 壁掛けは床置きと重ねられる（別レイヤー）
  assert.equal(canPlace(furniture, { itemId: 'tokei', col: 1, row: 1 }).ok, true);
});

test('配置: 自分自身とは重ならない（同じ場所への移動はOK）', () => {
  const furniture = [bedPlacement];
  assert.equal(canPlace(furniture, { itemId: 'bed-1', col: 1, row: 5 }).ok, true);
});

test('配置: 動かせない位置では配列が変わらない（元の位置に戻る）', () => {
  const furniture = [bedPlacement];
  const snapshot = JSON.stringify(furniture);
  const blocked = moveFurniture(furniture, 'bed-1', 9, 7, { cols: SCREEN_COLS });
  assert.equal(blocked.ok, false);
  assert.equal(JSON.stringify(furniture), snapshot, '失敗時に家具が動いている');
  assert.equal(JSON.stringify(blocked.furniture), snapshot);

  const ok = moveFurniture(furniture, 'bed-1', 3, 3, { cols: SCREEN_COLS });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.furniture.find((entry) => entry.itemId === 'bed-1'), { itemId: 'bed-1', col: 3, row: 3, layer: 'floor' });
  assert.equal(furniture[0].col, 1, '元の配列を書き換えている');
});

test('配置: かたづけると配列から消える（所持は別で残る）', () => {
  const furniture = [bedPlacement, { itemId: 'yumemakura', col: 6, row: 6, layer: LAYERS.FLOOR }];
  const result = removeFurniture(furniture, 'yumemakura');
  assert.equal(result.ok, true);
  assert.deepEqual(result.furniture.map((entry) => entry.itemId), ['bed-1']);
});

test('配置: 空きセル探索は重ならない場所を返し、埋まっていれば null', () => {
  const furniture = initialFurniture();
  const spot = freeSpotFor(furniture, 'hana', { cols: SCREEN_COLS });
  assert.ok(spot, '空きが見つからない');
  const check = canPlace(furniture, { itemId: 'hana', col: spot.col, row: spot.row }, { cols: SCREEN_COLS });
  assert.equal(check.ok, true);
});

test('互換: 3-1の家具（id/kind/col/row）を保存形式へ移行しても座標が変わらない', () => {
  const legacy = [
    { id: 'bed-1', kind: 'bed', name: 'ベッド', col: 1, row: 5, w: 3, h: 2 },
    { id: 'clock-1', kind: 'clock', name: 'かけどけい', col: 9, row: 0, w: 1, h: 2 },
    { id: 'unknown-1', kind: 'lamp', name: 'ランプ', col: 4, row: 1, w: 1, h: 2 },
  ];
  const migrated = migrateFurniture(legacy);
  assert.deepEqual(migrated, [
    { itemId: 'bed-1', col: 1, row: 5, layer: 'floor' },
    { itemId: 'clock-1', col: 9, row: 0, layer: 'wall' },
  ], 'カタログに無い家具は捨て、壁掛けは wall になる');
});

test('互換: v1の部屋は新レイアウト（room-set-01 §4）へ移行し、他の項目は消さない', () => {
  const legacy = {
    id: 'room',
    screens: 1,
    weather: 'rain',
    tutorialDone: true,
    pickedAt: 123,
    updatedAt: '2026-10-20T00:00:00.000Z',
    furniture: [
      { id: 'bed-1', kind: 'bed', name: 'ベッド', col: 1, row: 5, w: 3, h: 2 },
      { id: 'bowl-1', kind: 'bowl', name: 'エサ皿', col: 6, row: 6, w: 1, h: 1 },
      { id: 'ball-1', kind: 'ball', name: 'ボール', col: 9, row: 4, w: 1, h: 1 },
      { id: 'plant-1', kind: 'plant', name: '植木', col: 10, row: 1, w: 1, h: 2 },
      { id: 'lamp-1', kind: 'lamp', name: 'ランプ', col: 4, row: 1, w: 1, h: 2 },
    ],
  };
  const room = migrateRoomRecord(legacy);
  assert.equal(room.roomVersion, 2);
  assert.deepEqual(room.furniture, [
    { itemId: 'hajimari-rug', col: 4, row: 5, layer: 'rug' },
    { itemId: 'bed-1', col: 2, row: 3, layer: 'floor' },
    { itemId: 'desk-1', col: 5, row: 3, layer: 'floor' },
    { itemId: 'bookshelf-1', col: 8, row: 3, layer: 'floor' },
    { itemId: 'plant-1', col: 10, row: 3, layer: 'floor' },
    { itemId: 'clock-1', col: 8, row: 0, layer: 'wall' },
  ], '新レイアウトで初期化されない');
  // 所持品（ごはんばち・ボール）は商品ではないが、ショップで買えないので初期所持に必ず入る
  assert.deepEqual(room.inventory.sort(), ['bed-1', 'bookshelf-1', 'clock-1', 'desk-1', 'hajimari-rug', 'plant-1', 'gohanbachi', 'ball'].sort());
  assert.equal(room.wallpaper, DEFAULT_WALLPAPER);
  assert.equal(room.floor, DEFAULT_FLOOR);
  assert.deepEqual(room.accessories, {});
  assert.deepEqual(room.weather, { code: null, fetchedAt: 0 });
  assert.equal(room.prefecture, '');
  assert.equal(room.tutorialDone, true, 'チュートリアルの記録が消えている');
  assert.equal(room.pickedAt, 123, '既存の項目が消えている');

  // 家具がまったく無いレコードも初期5点で立ち上がる
  const empty = migrateRoomRecord({ id: 'room', screens: 2, weather: 'sunny' });
  assert.equal(empty.furniture.length, 6);
  assert.equal(empty.screens, 2);

  // 何度通しても同じ（べき等）
  assert.deepEqual(migrateRoomRecord(room), room);
});

test('互換: 旧カタログの壁紙・床は新しいタイルへ移行する（選んだもようがえを消さない）', () => {
  const record = migrateRoomRecord({
    id: 'room',
    roomVersion: 2,
    furniture: [{ itemId: 'desk-1', col: 2, row: 3, layer: 'floor' }],
    inventory: ['bed-1', 'desk-1'],
    wallpaper: 'wal-sky',
    floor: 'flr-wood',
    accessories: {},
  });
  assert.equal(record.wallpaper, 'mizutama');
  assert.equal(record.floor, 'kinoyuka');
  // 旧商品の家具はカタログに無いので落ちる（クラッシュしない）
  const legacy = migrateRoomRecord({
    id: 'room',
    roomVersion: 2,
    furniture: [
      { itemId: 'bed-1', col: 2, row: 3, layer: 'floor' },
      { itemId: 'rug-round', col: 6, row: 6, layer: 'rug' },
      { itemId: 'poster-1', col: 2, row: 1, layer: 'wall' },
    ],
    inventory: ['bed-1', 'rug-round', 'poster-1'],
    accessories: {},
  });
  assert.deepEqual(legacy.furniture.map((entry) => entry.itemId), ['bed-1']);
  assert.deepEqual(legacy.inventory, ['bed-1', 'gohanbachi', 'ball']);
});

test('互換: すでに3-2のデータがあれば尊重する（買った物・もようがえ・装着品）', () => {
  const record = migrateRoomRecord({
    id: 'room',
    roomVersion: 2,
    furniture: [{ itemId: 'desk-1', col: 2, row: 3, layer: 'floor' }],
    inventory: ['bed-1', 'desk-1'],
    wallpaper: 'mizutama',
    floor: 'kinoyuka',
    accessories: { pet1: 'hat-cap' },
  });
  assert.equal(record.furniture.length, 1);
  assert.equal(record.furniture[0].itemId, 'desk-1');
  assert.deepEqual(record.inventory, ['bed-1', 'desk-1', 'gohanbachi', 'ball']);
  assert.equal(record.wallpaper, 'mizutama');
  assert.equal(record.floor, 'kinoyuka');
  assert.deepEqual(record.accessories, { pet1: 'hat-cap' });
});

test('表示用の解決: カタログに無いIDは捨て、サイズをカタログから補う', () => {
  const rows = resolveFurniture([
    { itemId: 'bed-1', col: 1, row: 5, layer: 'floor' },
    { itemId: 'unknown-1', col: 0, row: 0, layer: 'floor' },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].w, 3);
  assert.equal(rows[0].h, 2);
  assert.equal(rows[0].kind, 'bed');
});

test('矩形: 境界が接するだけなら重ならない', () => {
  assert.equal(rectsOverlap({ col: 0, row: 0, w: 2, h: 1 }, { col: 2, row: 0, w: 1, h: 1 }), false);
  assert.equal(rectsOverlap({ col: 0, row: 0, w: 2, h: 2 }, { col: 1, row: 1, w: 1, h: 1 }), true);
});

test('保存形式: 余計なキーを持たない（itemId/セル/レイヤーだけ）', () => {
  assert.deepEqual(makePlacement('bed-1', 1.4, 5.6), { itemId: 'bed-1', col: 1, row: 6, layer: 'floor' });
  assert.deepEqual(makePlacement('maruragu', 2, 2), { itemId: 'maruragu', col: 2, row: 2, layer: 'rug' });
});

/* ------------------------------------------------------------ コイン履歴 */

test('コイン履歴: 増減の両方が残り、各件の残高が逆算できる', () => {
  const now = Date.UTC(2026, 9, 27, 0, 0, 0);
  let ledger = createLedger(now);
  ledger = addCoins(ledger, 30, 'hatch', now, 'ふか');
  ledger = addCoins(ledger, 50, 'stageUp', now, 'そだち');
  const buy = spendCoins(ledger, 40, 'shop', now, 'こうにゅう: ソファ');
  assert.equal(buy.ok, true);
  ledger = buy.ledger;

  assert.equal(ledger.balance, 40);
  const rows = historyWithBalances(ledger, 20);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => row.delta), [-40, 50, 30]);
  assert.deepEqual(rows.map((row) => row.balance), [40, 80, 30], '残高の逆算が違う');
  assert.equal(rows[0].label, 'こうにゅう: ソファ');

  // 古い履歴（balance を持たない）でも逆算できる
  const legacy = { balance: 5, history: [{ at: now, delta: 1, reason: 'care', label: 'おせわ' }], daily: { date: '2026-10-27', care: 1 } };
  assert.deepEqual(historyWithBalances(legacy, 20).map((row) => row.balance), [5]);
});

test('コイン履歴: 直近20件までしか返さない', () => {
  const now = Date.UTC(2026, 9, 27, 0, 0, 0);
  let ledger = createLedger(now);
  for (let index = 0; index < 40; index += 1) ledger = addCoins(ledger, 1, 'care', now, 'おせわ');
  assert.equal(historyWithBalances(ledger, 20).length, 20);
});

test('購入: 残高不足なら台帳を変えない', () => {
  const now = Date.UTC(2026, 9, 27, 0, 0, 0);
  const ledger = addCoins(createLedger(now), 20, 'hatch', now, 'ふか');
  const buy = spendCoins(ledger, 100, 'shop', now, 'こうにゅう: ほしぞらの かべがみ');
  assert.equal(buy.ok, false);
  assert.equal(buy.shortfall, 80);
  assert.equal(buy.ledger.balance, 20);
  assert.equal(buy.ledger.history.length, 1);
});

/* ------------------------------------------------------------ 帽子の位置 */

test('帽子: 段階ごとに頭の上端へ追従し、24×24の枠から出ない', () => {
  const cap = findShopItem('hat-cap');
  const placements = STAGES.map((stage) => hatPlacement(cap, stage));
  assert.deepEqual(placements.map((place) => place.headTop), [8, 6, 5], '段階ごとの頭の上端が違う');
  assert.ok(placements[0].y0 > placements[2].y0, 'ベビーのほうが帽子が下にある（頭が低い）');

  for (const stage of STAGES) {
    for (const cell of hatCells(cap, stage)) {
      assert.ok(cell.x >= 0 && cell.x <= 23, `枠の外（x）: ${cell.x}`);
      assert.ok(cell.y >= 0 && cell.y <= 23, `枠の外（y）: ${cell.y}`);
    }
  }
});

test('帽子: 装着ロジックは変えない（帽子の下端が頭頂＝段階ごとに +3/+1/0 ずれる）', () => {
  const cap = findShopItem('hat-cap');
  const adult = hatPlacement(cap, 'adult').y0;
  assert.equal(hatPlacement(cap, 'child').y0 - adult, 1, 'こどものずらし量が+1でない');
  assert.equal(hatPlacement(cap, 'baby').y0 - adult, 3, 'ベビーのずらし量が+3でない');
});

test('帽子: 24×24のペットグリッドは変更していない（帽子は別レイヤー）', async () => {
  const { PET_DESIGNS } = await import('../data/pet-designs.js');
  for (const design of Object.values(PET_DESIGNS)) {
    assert.equal(design.grid.length, 24, 'グリッドの行数が変わっている');
    for (const row of design.grid) assert.equal(String(row).length, 24, 'グリッドの列数が変わっている');
  }
});

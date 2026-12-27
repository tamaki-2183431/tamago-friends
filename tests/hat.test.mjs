import test from 'node:test';
import assert from 'node:assert/strict';
import { migrateRoomRecord, normalizeAccessories, wearerOf } from '../js/game/furniture.js';
import { createRoomState } from '../js/game/room.js';
import { HAT_ITEMS } from '../data/shop.js';

/**
 * 帽子の重複装着（1アイテムは1匹だけ）の回帰テスト。
 * 不具合: 同じ帽子を複数のペットに付けられてしまい、2匹が同じ帽子を着けていた。
 */

test('帽子: カタログの帽子は6点・IDが重複しない', () => {
  assert.equal(HAT_ITEMS.length, 6);
  assert.equal(new Set(HAT_ITEMS.map((item) => item.id)).size, 6);
  for (const item of HAT_ITEMS) {
    assert.equal(item.category, 'hat');
    assert.ok(item.hat?.rows?.length, `${item.id} に絵が無い`);
  }
});

test('帽子: 正規化で同じ帽子は1匹だけ残る（先に見つかった子）', () => {
  const normalized = normalizeAccessories({
    pet_a: 'hat-cap',
    pet_b: 'hat-cap',
    pet_c: 'hat-ribbon',
    pet_d: 'hat-ribbon',
    pet_e: 'hat-crown',
  });
  assert.deepEqual(normalized, { pet_a: 'hat-cap', pet_c: 'hat-ribbon', pet_e: 'hat-crown' });
  // 何度通しても同じ（べき等）
  assert.deepEqual(normalizeAccessories(normalized), normalized);
});

test('帽子: 帽子以外・未知ID・空の値は落とす', () => {
  const normalized = normalizeAccessories({
    pet_a: 'hat-cap',
    pet_b: 'bed-1', // 家具
    pet_c: 'unknown-item',
    pet_d: '',
    '': 'hat-crown',
  });
  assert.deepEqual(normalized, { pet_a: 'hat-cap' });
  assert.deepEqual(normalizeAccessories(undefined), {});
  assert.deepEqual(normalizeAccessories(null), {});
});

test('帽子: 部屋の読み込み（migrateRoomRecord）で重複が1匹に正規化される', () => {
  const base = {
    ...createRoomState({ petCount: 3, now: 1 }),
    roomVersion: 2,
    accessories: { pet_a: 'hat-cap', pet_b: 'hat-cap', pet_c: 'hat-crown' },
    wallpaper: 'wall-default',
    floor: 'floor-default',
    inventory: ['hat-cap', 'hat-crown'],
  };
  const room = migrateRoomRecord(base);
  assert.deepEqual(room.accessories, { pet_a: 'hat-cap', pet_c: 'hat-crown' });
  // 正規化しても家具・所持品・壁紙は壊れない（置いてある家具は所持に補われる）
  for (const id of ['hat-cap', 'hat-crown', 'gohanbachi', 'ball', 'bed-1', 'clock-1']) {
    assert.ok(room.inventory.includes(id), `${id} が所持から消えた`);
  }
  assert.equal(room.wallpaper, 'wall-default');
  assert.ok(room.furniture.length > 0);
});

test('帽子: 装着者を引ける（自分は除く）', () => {
  const accessories = { pet_a: 'hat-cap', pet_c: 'hat-crown' };
  assert.equal(wearerOf(accessories, 'hat-cap'), 'pet_a');
  assert.equal(wearerOf(accessories, 'hat-cap', 'pet_a'), null, '自分は装着者に数えない');
  assert.equal(wearerOf(accessories, 'hat-ribbon'), null, '誰も着けていない');
});

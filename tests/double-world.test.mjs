import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOUBLE_WORLDS, worldIndexForLevel } from '../js/game/double.js';
import { WORLD_IMAGES } from '../js/game/world-images.js';

test('v117 世界変化: 6世界が 小さいけた順・名前と画像をもつ', () => {
  assert.equal(DOUBLE_WORLDS.length, 6);
  for (let i = 1; i < DOUBLE_WORLDS.length; i += 1) {
    assert.ok(DOUBLE_WORLDS[i - 1].threshold < DOUBLE_WORLDS[i].threshold);
  }
  assert.equal(new Set(DOUBLE_WORLDS.map((w) => w.id)).size, 6);
  for (const world of DOUBLE_WORLDS) {
    assert.ok(world.id.length > 0);
    assert.ok(world.name.length > 0);
    /** v120: 画像はJS内蔵のデータURI（配信環境で画像ファイルが届かない問題の対策） */
    const uri = WORLD_IMAGES[world.imageKey];
    assert.ok(typeof uri === 'string' && uri.startsWith('data:image/jpeg;base64,'), world.imageKey);
  }
});

test('v117 世界変化: 到達判定は BigInt で正確（兆=level40・京=54・垓=67・極=160・不可思議=213・無量大数=226）', () => {
  assert.equal(worldIndexForLevel(0), -1);
  assert.equal(worldIndexForLevel(39), -1);
  assert.equal(worldIndexForLevel(40), 0);
  assert.equal(worldIndexForLevel(53), 0);
  assert.equal(worldIndexForLevel(54), 1);
  assert.equal(worldIndexForLevel(66), 1);
  assert.equal(worldIndexForLevel(67), 2);
  assert.equal(worldIndexForLevel(159), 2);
  assert.equal(worldIndexForLevel(160), 3);
  assert.equal(worldIndexForLevel(212), 3);
  assert.equal(worldIndexForLevel(213), 4);
  assert.equal(worldIndexForLevel(225), 4);
  assert.equal(worldIndexForLevel(226), 5);
  assert.equal(worldIndexForLevel(300), 5);
});

test('v117 世界変化: 変な入力は 現行背景のまま', () => {
  assert.equal(worldIndexForLevel(-5), -1);
  assert.equal(worldIndexForLevel(NaN), -1);
  assert.equal(worldIndexForLevel(undefined), -1);
  assert.equal(worldIndexForLevel(1.9), -1);
});

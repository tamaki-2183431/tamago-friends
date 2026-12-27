import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LAYER_COUNT,
  auditLayers,
  coverageMap,
  isGlassCell,
  layerCovers,
  lightLayers,
} from '../js/game/lighting.js';
import { GLASS, ROOM_DOTS } from '../data/room-set.js';
import { roomScreensFor } from '../js/game/room.js';

/**
 * 不具合1（部屋がグレーアウトする）の回帰テスト。
 * 19匹＝7画面でも矩形は 3枚×2種類＝6枚のままで、重なり0。
 */

test('照明: 矩形は画面数に依存しない（常に3枚・world 幅1組）', () => {
  for (const screens of [1, 2, 3, 7]) {
    const layers = lightLayers({ screens });
    assert.equal(layers.length, LAYER_COUNT, `${screens}画面で枚数が違う`);
    assert.deepEqual(layers.map((layer) => layer.id), ['top', 'band', 'bottom']);
    for (const layer of layers) {
      assert.equal(layer.left, 0, '左端は 0 から');
      assert.equal(layer.width, ROOM_DOTS.width * screens, `幅が world 幅でない: ${screens}画面`);
    }
  }
});

test('照明: 3枚は縦に並ぶだけで重ならない（1〜7画面・全ドット走査）', () => {
  for (const screens of [1, 2, 3, 4, 5, 6, 7, 10]) {
    const report = auditLayers({ screens });
    assert.equal(report.worldWidth, ROOM_DOTS.width * screens);
    assert.equal(report.overlaps, 0, `${screens}画面で重なりが ${report.overlaps} ドット`);
    assert.equal(report.holes, 0, `${screens}画面で覆われていないドットが ${report.holes}`);
  }
});

test('照明: 窓ガラスには掛けない（各画面の x=93..170 / y=5..54）', () => {
  const screens = 3;
  const layers = lightLayers({ screens });
  for (let screen = 0; screen < screens; screen += 1) {
    const left = screen * ROOM_DOTS.width + GLASS.x;
    const right = left + GLASS.w;
    // ガラスの内側は 3枚すべてが避ける
    for (const y of [GLASS.y, GLASS.y + 10, GLASS.y + GLASS.h - 1]) {
      for (const x of [left, left + 20, right - 1]) {
        const covering = layers.filter((layer) => layerCovers(layer, x, y));
        assert.equal(covering.length, 0, `窓 (${x},${y}) に照明が掛かっている: ${covering.map((l) => l.id)}`);
      }
    }
    // ガラスの左隣・右隣・下は塗る
    assert.equal(layers.filter((layer) => layerCovers(layer, left - 1, GLASS.y + 5)).length, 1, '窓の左が塗られていない');
    assert.equal(layers.filter((layer) => layerCovers(layer, right, GLASS.y + 5)).length, 1, '窓の右が塗られていない');
    assert.equal(layers.filter((layer) => layerCovers(layer, left + 10, GLASS.y + GLASS.h)).length, 1, '窓の下が塗られていない');
    // 窓の上（壁）も塗る
    assert.equal(layers.filter((layer) => layerCovers(layer, left + 10, GLASS.y - 1)).length, 1, '窓の上が塗られていない');
  }
});

test('照明: 窓と窓のあいだの壁も塗る（画面のつなぎ目に穴を作らない）', () => {
  const screens = 4;
  const layers = lightLayers({ screens });
  const glassRight = GLASS.x + GLASS.w;
  // 1枚目の窓の右から2枚目の窓の左まで（=171..264+93）は連続した壁
  for (let x = glassRight; x < ROOM_DOTS.width + GLASS.x; x += 1) {
    const covering = layers.filter((layer) => layerCovers(layer, x, GLASS.y + 5));
    assert.equal(covering.length, 1, `つなぎ目の壁 (${x}) が塗られていない`);
  }
});

test('照明: isGlassCell は画面ごとに繰り返す', () => {
  assert.equal(isGlassCell(GLASS.x, GLASS.y), true);
  assert.equal(isGlassCell(GLASS.x - 1, GLASS.y), false);
  assert.equal(isGlassCell(GLASS.x + GLASS.w, GLASS.y), false, '右端はガラスではない（半開区間）');
  assert.equal(isGlassCell(GLASS.x, GLASS.y - 1), false);
  assert.equal(isGlassCell(GLASS.x, GLASS.y + GLASS.h), false);
  assert.equal(isGlassCell(ROOM_DOTS.width + GLASS.x, GLASS.y), true, '2画面目のガラス');
});

test('照明: 匹数が違っても同じ座標の被覆は同じ（1匹=1画面 / 19匹=7画面）', () => {
  // 部屋の広さ（画面数）と匹数の対応はデータ側の規則どおり
  const one = roomScreensFor(1);
  const many = roomScreensFor(19);
  assert.equal(one, 1);
  assert.equal(many, 7, '19匹は7画面（3匹超えで3匹ごとに1画面）');

  const a = coverageMap({ screens: one });
  const b = coverageMap({ screens: many });
  // 1画面目の全ドットで、被覆の枚数が一致する（＝明るさが匹数に依存しない）
  for (let y = 0; y < ROOM_DOTS.height; y += 1) {
    for (let x = 0; x < ROOM_DOTS.width; x += 1) {
      const va = a.map[y * a.worldWidth + x];
      const vb = b.map[y * b.worldWidth + x];
      assert.equal(va, vb, `(${x},${y}) の被覆が違う: ${va} vs ${vb}`);
      assert.ok(va <= 1, `(${x},${y}) で重なっている`);
    }
  }
});

test('照明: 3枚は部屋の高さいっぱいを隙間なく覆う', () => {
  const layers = lightLayers({ screens: 2 });
  assert.equal(layers[0].top, 0);
  assert.equal(layers[1].top, layers[0].top + layers[0].height);
  assert.equal(layers[2].top, layers[1].top + layers[1].height);
  assert.equal(layers[2].top + layers[2].height, ROOM_DOTS.height);
  assert.ok(layers.every((layer) => layer.height > 0));
});

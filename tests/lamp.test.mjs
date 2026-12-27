import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIGHT_CENTER_TRANSMISSION,
  LIGHT_RADIUS_PX,
  NIGHT_OPACITY,
  lampIsLit,
  lightMaskImage,
  lightSourcesOf,
  lightTransmission,
  nightWindowKey,
  toggleLamp,
  warmMaskImage,
} from '../js/game/lighting.js';
import { ALL_ITEMS, findShopItem } from '../data/shop.js';
import { SHOP_ART } from '../data/shop-set.js';
import { migrateFurniture, makePlacement, resolveFurniture } from '../js/game/furniture.js';
import { hitOf, itemInkAt } from '../js/game/ink.js';

/**
 * v21: 照明の実用化。
 * 「夜のオーバーレイの不透明度を、光源のまわりだけ下げる」純関数の回帰テスト。
 */

/**
 * 端末のローカル時刻で作る（アプリの時間帯は端末の local hour で決まる）。
 * ISO 文字列だとテストを走らせる環境の TZ に左右される。
 */
const at = (year, month, day, hour, minute = 0) => new Date(year, month - 1, day, hour, minute, 0);
const KEY_NIGHT = '2026-10-28';

test('照明v21: 夜の区切りは 19:00〜翌 3:59（0〜3時台は前日のキー）', () => {
  assert.equal(nightWindowKey(at(2026, 10, 28, 19, 0)), KEY_NIGHT);
  assert.equal(nightWindowKey(at(2026, 10, 28, 23, 59)), KEY_NIGHT);
  assert.equal(nightWindowKey(at(2026, 10, 29, 0, 0)), KEY_NIGHT, '日付が変わるだけではキーを変えない');
  assert.equal(nightWindowKey(at(2026, 10, 29, 3, 59)), KEY_NIGHT);
  assert.equal(nightWindowKey(at(2026, 10, 29, 4, 0)), '2026-10-29', '4:00 で別のキー（＝手動は無効になる）');
  assert.equal(nightWindowKey(at(2026, 10, 29, 12, 0)), '2026-10-29');
  assert.equal(nightWindowKey(at(2027, 1, 1, 1, 0)), '2026-12-31', '年またぎ');
});

test('照明v21: 点灯は夜だけ・光源を持つ家具だけ・手動はその夜のあいだだけ', () => {
  const lamp = findShopItem('ranpu');
  const bed = findShopItem('bed-1');
  assert.ok(lamp?.light, 'らんぷが光源を持っていない');
  assert.equal(lampIsLit({ light: lamp.light }, { period: 'night', windowKey: KEY_NIGHT }), true, '既存セーブ（記録なし）は自動点灯');
  assert.equal(lampIsLit({ light: bed?.light ?? null }, { period: 'night', windowKey: KEY_NIGHT }), false, '光源を持たない家具は点かない');
  for (const period of ['morning', 'day', 'evening']) {
    assert.equal(lampIsLit({ light: lamp.light, lit: true, lightWindow: KEY_NIGHT }, { period, windowKey: KEY_NIGHT }), false, `${period} に点いてしまう`);
  }
  // 同じ夜の手動OFFは保持
  assert.equal(lampIsLit({ light: lamp.light, lit: false, lightWindow: KEY_NIGHT }, { period: 'night', windowKey: KEY_NIGHT }), false);
  // 前の夜の手動OFFは持ち越さない（朝までOFF → 次の夜は自動ON）
  assert.equal(lampIsLit({ light: lamp.light, lit: false, lightWindow: '2026-10-27' }, { period: 'night', windowKey: KEY_NIGHT }), true);
  // 手動ONも同じ夜だけ
  assert.equal(lampIsLit({ light: lamp.light, lit: true, lightWindow: '2026-10-27' }, { period: 'night', windowKey: KEY_NIGHT }), true);
  // 記録が壊れていても落ちない（自動に倒す）
  assert.equal(lampIsLit({ light: lamp.light, lit: 'x', lightWindow: 3 }, { period: 'night', windowKey: KEY_NIGHT }), true);
});

test('照明v21: タップは夜だけ効き、その夜のキーを一緒に覚える', () => {
  const lamp = findShopItem('ranpu');
  const day = toggleLamp({ light: lamp.light }, { period: 'day', windowKey: '2026-10-28' });
  assert.equal(day.changed, false);
  assert.equal(day.reason, 'daytime', '昼・夕方・朝は点かない（手動でも）');
  const notLamp = toggleLamp({}, { period: 'night', windowKey: KEY_NIGHT });
  assert.equal(notLamp.changed, false);
  assert.equal(notLamp.reason, 'not-lamp');

  const off = toggleLamp({ light: lamp.light }, { period: 'night', windowKey: KEY_NIGHT });
  assert.equal(off.changed, true);
  assert.equal(off.lit, false, '自動点灯の状態から押したら消える');
  assert.equal(off.lightWindow, KEY_NIGHT);
  const on = toggleLamp({ light: lamp.light, lit: false, lightWindow: KEY_NIGHT }, { period: 'night', windowKey: KEY_NIGHT });
  assert.equal(on.lit, true, '消えている状態から押したら点く');
  assert.equal(on.lightWindow, KEY_NIGHT);
});

test('照明v21: 透過率は 中心0.18（＝不透明度0.081）から半径88pxで1へ単調に戻る', () => {
  const center = lightTransmission(0);
  assert.equal(center, LIGHT_CENTER_TRANSMISSION);
  assert.ok(NIGHT_OPACITY * center >= 0.05 && NIGHT_OPACITY * center <= 0.1,
    `中心の不透明度が 0.05〜0.10 でない: ${(NIGHT_OPACITY * center).toFixed(3)}`);
  assert.equal(lightTransmission(LIGHT_RADIUS_PX), 1);
  assert.equal(lightTransmission(LIGHT_RADIUS_PX + 40), 1);
  assert.equal(LIGHT_RADIUS_PX, 88, '半径は2マス（44px×2）');

  // 単調（広義）＋1px あたりの段差が小さい（硬い円・二重リングにしない）
  let previous = -1;
  let maxStep = 0;
  for (let d = 0; d <= LIGHT_RADIUS_PX + 4; d += 1) {
    const value = lightTransmission(d);
    assert.ok(value >= previous - 1e-9, `${d}px で戻り方向に反転している`);
    if (previous >= 0) maxStep = Math.max(maxStep, value - previous);
    previous = value;
  }
  // 88px を 1px 刻みで見て、いちばん急なところでも 0.04/px 未満（4px で 0.16 未満＝ふわっと）
  assert.ok(maxStep < 0.04, `縁の段差が大きい（硬い円）: ${maxStep.toFixed(3)}/px`);
  // 中心付近（20〜30px）も仕様の範囲に入る
  for (const d of [10, 20, 30]) {
    const opacity = NIGHT_OPACITY * lightTransmission(d);
    assert.ok(opacity >= 0.05 && opacity <= 0.1, `${d}px の不透明度が範囲外: ${opacity.toFixed(3)}`);
  }
  // 曲げたパラメータでも壊れない
  assert.equal(lightTransmission(20, { radius: 40 }), 0.18, 'カスタム半径');
  assert.ok(lightTransmission(-5) >= 0.05);
  assert.ok(lightTransmission(Number.NaN) >= 0.05);
});

test('照明v21: マスクは1枚の radial-gradient（光源が増えても足すだけ・0件なら空）', () => {
  assert.equal(lightMaskImage([]), '', '光源0件はマスクを外す（現行と同じ見た目）');
  const one = lightMaskImage([{ x: 155, y: 254 }]);
  assert.equal(one.split('radial-gradient').length - 1, 1);
  assert.ok(one.includes('88px 88px at 155px 254px'), `中心座標が入っていない: ${one.slice(0, 60)}`);
  assert.ok(one.includes('rgba(0, 0, 0, 0.180) 0.00%'), '中心の透過率が 0.18 でない');
  assert.ok(/rgba\(0, 0, 0, 1\.000\) 100\.00%/.test(one), '半径の外が不透明（＝元の暗さ）でない');
  const two = lightMaskImage([{ x: 100, y: 100 }, { x: 200, y: 120 }]);
  assert.equal(two.split('radial-gradient').length - 1, 2, '光源1本につき1枚のグラデーション（要素は増やさない）');
  assert.ok(two.includes('at 200px 120px'));
  // 壊れた入力は無視する
  assert.equal(lightMaskImage([{ x: Number.NaN, y: 1 }]), '');
  assert.equal(lightMaskImage(null), '');
});

test('照明v21: 暖色のマスクは夜のマスクの逆（中心で濃く、半径で0）', () => {
  const warm = warmMaskImage([{ x: 10, y: 20 }]);
  assert.ok(warm.includes('rgba(0, 0, 0, 0.820) 0.00%'), `中心が 1−0.18 でない: ${warm.slice(0, 70)}`);
  assert.ok(/rgba\(0, 0, 0, 0\.000\) 100\.00%/.test(warm), '半径の外は透明でない');
  assert.equal(warmMaskImage([]), '');
});

test('照明v21: 光源の座標は 配置セル＋light オフセット（px）', () => {
  const list = [
    { itemId: 'desk-1', col: 5, row: 3, light: { cx: 9, cy: 8 }, lit: true },
    { itemId: 'ranpu', col: 3, row: 5, light: { cx: 11.5, cy: 17 }, lit: true },
    { itemId: 'bed-1', col: 2, row: 3, lit: true }, // light を持たない
    { itemId: 'ranpu', col: 6, row: 5, light: { cx: 11.5, cy: 17 }, lit: false },
  ];
  assert.deepEqual(lightSourcesOf(list, { tile: 44 }), [
    { itemId: 'desk-1', x: 5 * 44 + 18, y: 3 * 44 + 16 },
    { itemId: 'ranpu', x: 3 * 44 + 23, y: 5 * 44 + 34 },
  ], '点いている光源だけ・座標が違う');
  // 期間を渡すと lampIsLit で判定する（夜だけ・手動の記録に従う）
  const room = [{ itemId: 'ranpu', col: 0, row: 0, light: { cx: 0, cy: 0 } }];
  assert.equal(lightSourcesOf(room, { period: 'night', windowKey: KEY_NIGHT }).length, 1, '夜は自動点灯');
  assert.equal(lightSourcesOf(room, { period: 'evening', windowKey: KEY_NIGHT }).length, 0, '夕方は点かない');
});

test('照明v21: 光源を持つのはランプ系だけ（机のデスクライト＋らんぷ＋v44の照明5点）', () => {
  const lamps = ALL_ITEMS.filter((item) => item.light).map((item) => item.id).sort();
  assert.deepEqual(lamps, [
    'desk-1', 'hotaru-bin', 'kinoko-ranpu', 'mikaduki-ranpu', 'pengin-light', 'ranpu', 'tamago-ranpu',
  ], `光源の定義が想定と違う: ${lamps.join(',')}`);
  for (const id of lamps) {
    const item = findShopItem(id);
    assert.equal(item.layer, 'floor', `${id} が床置きでない`);
    assert.ok(Number.isFinite(item.light.cx) && Number.isFinite(item.light.cy), `${id} の light が数値でない`);
  }
  // ランプ以外の家具（本棚・ベッド・植物・時計…）は光源にしない
  for (const item of ALL_ITEMS) {
    if (item.light) continue;
    assert.equal(Boolean(item.light), false, `${item.id} が光源になっている`);
  }
  // 机のデスクライトは現行のドット(119,74)付近＝セル(5,3)基準で (9,8)
  assert.deepEqual(findShopItem('desk-1').light, { cx: 9, cy: 8 });
});

test('照明v21: 当たり判定は絵の範囲だけ（セルの余白を押させない）', () => {
  const lamp = findShopItem('ranpu');
  const desk = findShopItem('desk-1');
  // らんぷ: 傘の中心（dot 11.5,10）は当たり、セルのすみ（1,1）は外れ
  assert.equal(itemInkAt(lamp, 11.5, 10), true);
  assert.equal(itemInkAt(lamp, 11.5, 17), true, '足元（光源の中心）も絵の内側');
  assert.equal(itemInkAt(lamp, 1, 1), false);
  assert.equal(itemInkAt(lamp, 20, 30), false);
  // 机: デスクライトの位置（9,8）は当たり、セルのすみ（1,1）は外れ
  assert.equal(itemInkAt(desk, 9, 8), true);
  assert.equal(itemInkAt(desk, 1, 1), false);
  assert.equal(itemInkAt(null, 1, 1), false);
  // 配置（セル座標）から当たりを引く
  const entries = [
    { item: lamp, itemId: 'ranpu', col: 3, row: 5 },
    { item: desk, itemId: 'desk-1', col: 5, row: 3 },
  ];
  const at = (x, y) => hitOf(entries, { x, y }, 44);
  assert.equal(at(3 + 11.5 / 22, 5 + 10 / 22)?.itemId, 'ranpu', '傘の中心が当たらない');
  assert.equal(at(5 + 9 / 22, 3 + 8 / 22)?.itemId, 'desk-1', 'デスクライトが当たらない');
  assert.equal(at(3 + 1 / 22, 5 + 1 / 22), null, 'セルのすみ（絵の外）が当たっている');
  assert.equal(at(0.5, 7.5), null);
});

test('照明v21: 手動の点灯状態は光源の家具だけ保存される（既存セーブは自動のまま）', () => {
  // 光源を持つ家具: lit / lightWindow を持ち回る
  const kept = makePlacement('ranpu', 3, 5, 'floor', { lit: false, lightWindow: KEY_NIGHT });
  assert.deepEqual(kept, { itemId: 'ranpu', col: 3, row: 5, layer: 'floor', lit: false, lightWindow: KEY_NIGHT });
  // 光源を持たない家具: 余計なキーを持たない
  assert.deepEqual(makePlacement('bed-1', 2, 3, 'floor', { lit: false, lightWindow: KEY_NIGHT }),
    { itemId: 'bed-1', col: 2, row: 3, layer: 'floor' });
  // 既存セーブ（lit なし）は「点灯（自動）」で初期化される＝自動点灯の判定になる
  const migrated = migrateFurniture([{ itemId: 'desk-1', col: 5, row: 3, layer: 'floor' }]);
  assert.equal(migrated[0].lit, undefined);
  assert.equal(lampIsLit({ ...migrated[0], light: findShopItem('desk-1').light }, { period: 'night', windowKey: KEY_NIGHT }), true);
  // 読み込み（resolveFurniture）でも lit / lightWindow が残る
  const resolved = resolveFurniture([{ itemId: 'ranpu', col: 3, row: 5, layer: 'floor', lit: false, lightWindow: KEY_NIGHT }]);
  assert.equal(resolved[0].lit, false);
  assert.equal(resolved[0].lightWindow, KEY_NIGHT);
  assert.deepEqual(resolved[0].light, { cx: 11.5, cy: 17 });
  // 壊れた値は捨てる
  const broken = migrateFurniture([{ itemId: 'ranpu', col: 0, row: 0, layer: 'floor', lit: 'yes', lightWindow: 3 }]);
  assert.equal(broken[0].lit, undefined);
  assert.equal(broken[0].lightWindow, undefined);
});

test('v44: 照明5点は「絵の内側に光の中心」があり、占有セルの中に収まっている', () => {
  // 仕様（patch.md）の light。README とは 2〜3ドット違うが、PNG 見本と突き合わせて patch を採用した
  const NEW_LAMPS = {
    'kinoko-ranpu': { w: 1, h: 1, light: { cx: 11, cy: 12 }, price: 40 },
    'tamago-ranpu': { w: 1, h: 1, light: { cx: 11, cy: 13 }, price: 100 },
    'hotaru-bin': { w: 1, h: 1, light: { cx: 11, cy: 14 }, price: 20 },
    'mikaduki-ranpu': { w: 1, h: 2, light: { cx: 10, cy: 10 }, price: 60 },
    'pengin-light': { w: 1, h: 1, light: { cx: 11, cy: 18 }, price: 60 },
  };
  for (const [id, spec] of Object.entries(NEW_LAMPS)) {
    const item = findShopItem(id);
    assert.ok(item, `${id} がカタログに無い`);
    assert.equal(item.category, 'decor', `${id} のカテゴリが かざる でない`);
    assert.equal(item.layer, 'floor', `${id} が床置きでない`);
    assert.equal(item.w, spec.w, `${id}: w が仕様と違う`);
    assert.equal(item.h, spec.h, `${id}: h が仕様と違う`);
    assert.equal(item.price, spec.price, `${id}: 価格が仕様と違う`);
    assert.deepEqual(item.light, spec.light, `${id}: light が仕様と違う`);
    // 光の中心は占有セルの中（px にしたとき家具の箱から出ない）
    assert.ok(item.light.cx > 0 && item.light.cx < spec.w * 22, `${id}: light.cx がセルの外`);
    assert.ok(item.light.cy > 0 && item.light.cy < spec.h * 22, `${id}: light.cy がセルの外`);
    // 光の中心が絵の箱（dots）の中にある（＝見えない余白に光が浮かない）。
    // みかづきらんぷだけは、三日月の「くぼみ」に光を置く仕様（左右の月の腹は塗られていない）
    const art = SHOP_ART[item.art];
    assert.ok(item.light.cx >= art.dots.x && item.light.cx < art.dots.x + art.dots.w, `${id}: light.cx が絵の外`);
    assert.ok(item.light.cy >= art.dots.y && item.light.cy < art.dots.y + art.dots.h, `${id}: light.cy が絵の外`);
    if (id !== 'mikaduki-ranpu') {
      // 光の中心が絵のインクの上（＝そこをタップしても当たる）
      assert.equal(itemInkAt(item, item.light.cx, item.light.cy), true, `${id}: 光の中心が絵の外`);
    }
  }
});

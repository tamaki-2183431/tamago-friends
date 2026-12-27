import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOUBLE_TAP_MS,
  FLOOR_MIN_Y,
  GATHER_LIMIT,
  GATHER_RADIUS,
  gatherPlan,
  isFreeCell,
  snapToDevicePixel,
} from '../js/game/room.js';
import { ROOM_ROWS } from '../data/room.js';

/* ------------------------------------------------------------ 描画の丸め（グレー化の再発防止） */

test('描画: ペットの位置は端末ピクセルに丸める（合成時の補間で色が濁らないように）', () => {
  assert.equal(snapToDevicePixel(81.4, 1), 81);
  assert.equal(snapToDevicePixel(81.6, 1), 82);
  assert.equal(snapToDevicePixel(81.4, 3), 81.33333333333333);
  // 丸めた結果は必ず「1/dpr の整数倍」＝端末ピクセルに乗る
  for (const dpr of [1, 2, 3]) {
    for (const value of [0, 12.34, 81.4, 137.99, 352, -3.2]) {
      const snapped = snapToDevicePixel(value, dpr);
      assert.ok(Math.abs(snapped * dpr - Math.round(snapped * dpr)) < 1e-9, `${dpr}dpr ${value} → ${snapped}`);
      assert.ok(Math.abs(snapped - value) <= 1 / dpr, `丸めすぎ: ${value} → ${snapped}`);
    }
  }
  // 壊れた入力でも NaN を transform に書かない
  assert.equal(snapToDevicePixel(Number.NaN, 3), 0);
  assert.equal(snapToDevicePixel(10, 0), 10);
  assert.equal(snapToDevicePixel(10.4, Number.NaN), 10);
});

/* ------------------------------------------------------------ ダブルタップで集まる */

const makeActor = (id, x, y) => ({ id, x, y, state: 'idle', target: null });

/** 家具なし・12×8 の部屋 */
const EMPTY = [];

test('集合: 半径2マス以内の子だけが、近い順に最大5匹くる', () => {
  const actors = [
    makeActor('far', 1, 7), // タップ(6,5) から チェビシェフ5 → 対象外
    makeActor('near1', 5, 5), // 1
    makeActor('near2', 6, 6), // 1
    makeActor('near3', 8, 5), // 2
    makeActor('near4', 7, 4), // 1
    makeActor('near5', 4, 5), // 2
    makeActor('near6', 6, 3), // 2
    makeActor('near7', 8, 7), // 2
  ];
  const plan = gatherPlan({ actors, cell: { x: 6, y: 5 }, cols: 12, furniture: EMPTY });
  assert.equal(plan.movers.length, GATHER_LIMIT, `上限${GATHER_LIMIT}匹でない: ${plan.movers.length}`);
  const ids = plan.movers.map((row) => row.id);
  assert(!ids.includes('far'), '半径2マスより遠い子が来ている');
  for (const id of ids) assert.notEqual(id, 'far');
  // 近い順（距離1が先）
  const distances = ids.map((id) => {
    const a = actors.find((row) => row.id === id);
    return Math.max(Math.abs(a.x - 6), Math.abs(a.y - 5));
  });
  assert.deepEqual(distances, [1, 1, 1, 2, 2], `近い順になっていない: ${distances}`);
});

test('集合: タップはマスの中心に落ちるので、切り捨てでそのマスを決める', () => {
  const actors = [makeActor('a', 5, 5), makeActor('b', 7, 5)];
  const plan = gatherPlan({ actors, cell: { x: 6.5, y: 5.5 }, cols: 12, furniture: EMPTY });
  assert.equal(plan.movers.length, 2);
  for (const mover of plan.movers) {
    const { x, y } = mover.target;
    assert.equal(Math.max(Math.abs(x - 6), Math.abs(y - 5)), 1, `中心が(6,5)でない: ${x},${y}`);
  }
});

test('集合: 行き先はタップ地点の周囲1マスで、重ならず・家具の上ではない', () => {
  const actors = [makeActor('a', 5, 5), makeActor('b', 6, 7), makeActor('c', 7, 5)];
  const plan = gatherPlan({ actors, cell: { x: 6, y: 5 }, cols: 12, furniture: EMPTY });
  assert.equal(plan.movers.length, 3);
  const seen = new Set();
  for (const mover of plan.movers) {
    const { x, y } = mover.target;
    assert.equal(mover.target.kind, 'gather');
    assert.ok(Math.max(Math.abs(x - 6), Math.abs(y - 5)) === 1, `周囲1マスでない: ${x},${y}`);
    assert.ok(isFreeCell(x, y, 12, EMPTY), `歩けないマス: ${x},${y}`);
    assert.ok(y >= FLOOR_MIN_Y && y <= ROOM_ROWS - 1, `床の外: ${y}`);
    const key = `${x},${y}`;
    assert(!seen.has(key), `同じマスに2匹: ${key}`);
    seen.add(key);
  }
});

test('集合: 行き先が空いていない子は来ない（壁際・家具だらけ）', () => {
  // タップ地点(1,4) の周囲1マスは 左端(x=0)・壁(y=3) が使えないので、使えるのは3マスだけ
  const actors = [
    makeActor('a', 1, 4), makeActor('b', 2, 4), makeActor('c', 1, 5),
    makeActor('d', 2, 5), makeActor('e', 3, 4),
  ];
  const plan = gatherPlan({ actors, cell: { x: 1, y: 4 }, cols: 12, furniture: EMPTY });
  for (const mover of plan.movers) assert.ok(isFreeCell(mover.target.x, mover.target.y, 12, EMPTY));
  assert.ok(plan.movers.length < actors.length, '使えるマスが少ないのに全員来ている');

  // 周囲を家具で塞ぐと誰も来ない
  const blocked = [
    { id: 'x', col: 0, row: 3, w: 4, h: 4, layer: 'floor' },
  ];
  const none = gatherPlan({ actors, cell: { x: 1, y: 4 }, cols: 12, furniture: blocked });
  assert.equal(none.movers.length, 0, '家具の上に行こうとしている');
});

test('集合: 家具の上は行き先にしない・先に立っている子のマスも使わない', () => {
  const furniture = [{ id: 'desk', col: 6, row: 5, w: 1, h: 1, layer: 'floor' }];
  const actors = [makeActor('a', 5, 5), makeActor('b', 6, 6), makeActor('c', 7, 5)];
  const plan = gatherPlan({ actors, cell: { x: 6, y: 6 }, cols: 12, furniture });
  for (const mover of plan.movers) {
    assert.equal(isFreeCell(mover.target.x, mover.target.y, 12, furniture), true, `家具の中: ${JSON.stringify(mover.target)}`);
  }
  // 動かない子（近くにいるが対象外の子）が立っているマスは避ける
  const withStander = [makeActor('stand', 6, 7), ...actors];
  const plan2 = gatherPlan({ actors: withStander, cell: { x: 6, y: 7 }, cols: 12, furniture: EMPTY });
  for (const mover of plan2.movers) {
    const { x, y } = mover.target;
    const dist = Math.hypot(x - 6, y - 7);
    if (dist < 0.6) assert.fail(`先に立っている子のマスへ行かせている: ${x},${y}`);
  }
});

test('集合: 計画はアクターを書き換えない（ゲージ・コイン・保存に触らない）', () => {
  const actors = [makeActor('a', 5, 5), makeActor('b', 6, 6)];
  const snapshot = JSON.stringify(actors);
  gatherPlan({ actors, cell: { x: 6, y: 5 }, cols: 12, furniture: EMPTY });
  assert.equal(JSON.stringify(actors), snapshot, '計画だけでアクターが動いた');
  assert.equal(DOUBLE_TAP_MS, 400, 'ダブルタップの間隔が仕様と違う');
  assert.equal(GATHER_RADIUS, 2);
  assert.equal(GATHER_LIMIT, 5);
});

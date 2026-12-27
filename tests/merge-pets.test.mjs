import test from 'node:test';
import assert from 'node:assert/strict';
import { createMergeRun, dropMergeItem, stepMergeRun, useMergePet } from '../js/game/merge.js';
import { GAME_CONFIG } from '../data/games.js';

const config = GAME_CONFIG.merge;

test('v58: 落とした卵はゆっくり回り続ける', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.5 });
  const item = dropMergeItem(run, 150, 0);
  assert.ok(Number.isFinite(item.angle));
  assert.ok(item.spin > 0);
  const before = item.angle;
  stepMergeRun(run, 16, 0);
  assert.notEqual(item.angle, before);
});

test('v58: 最大同士が合体するとペットが生まれるイベントが出る', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.2 });
  const top = config.chain.length - 1;
  const r = config.chain[top].radius;
  run.items.push(
    { id: 1, level: top, r, x: 120, y: 350, vx: 0, vy: 0, angle: 0, spin: 0.2, settled: true, vanished: false },
    { id: 2, level: top, r, x: 190, y: 350, vx: 0, vy: 0, angle: 0.4, spin: 0.2, settled: true, vanished: false },
  );
  stepMergeRun(run, 16, 0);
  const big = run.events.find((event) => event.type === 'bigmerge');
  assert.ok(big, 'bigmerge event');
  assert.ok(config.pets.some((pet) => pet.id === big.pet?.id));
  assert.ok(['grow', 'stir', 'sweep'].includes(big.pet?.help));
  assert.equal(run.items.length, 0);
});

test('v58: ひよこ（grow）は一番下の小さい卵を1段成長させる', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.5 });
  const item = dropMergeItem(run, 150, 0);
  assert.deepEqual(useMergePet(run, 'grow', 300), ['grow']);
  assert.equal(item.level, 4);
  assert.equal(item.r, config.chain[4].radius);
});

test('v64: 個数制限は廃止（dropsLeftはnullで落とし放題）', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.4 });
  assert.equal(run.dropsLeft, null);
  assert.ok(dropMergeItem(run, 150, 0), '落とせる');
  assert.equal(run.dropsLeft, null);
  assert.ok(dropMergeItem(run, 150, 400), 'クールダウン後も落とせる');
});

test('v62: レベル8同士の合体でもペットがうまれ、最大卵も同時にできる', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.3 });
  const level = config.petBirthLevel;
  const r = config.chain[level].radius;
  run.items.push(
    { id: 1, level, r, x: 100, y: 350, vx: 0, vy: 0, angle: 0, spin: 0.2, settled: true, vanished: false },
    { id: 2, level, r, x: 160, y: 350, vx: 0, vy: 0, angle: 0.4, spin: 0.2, settled: true, vanished: false },
  );
  stepMergeRun(run, 16, 0);
  const big = run.events.find((event) => event.type === 'bigmerge');
  assert.ok(big, 'bigmerge event');
  assert.ok(big.pet, 'ペットがうまれる');
  assert.ok(run.items.some((item) => item.level === config.petBirthLevel + 1), '最大卵の1つ下（レベル9）ができる');
  assert.equal(run.score, config.chain[level].score + config.chain[level + 1].score);
});

test('v65: レベル9同士の合体でキンキラたまご（最大段）がうまれる', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.3 });
  const level = config.petBirthLevel + 1;
  const r = config.chain[level].radius;
  run.items.push(
    { id: 1, level, r, x: 100, y: 350, vx: 0, vy: 0, angle: 0, spin: 0.2, settled: true, vanished: false },
    { id: 2, level, r, x: 170, y: 350, vx: 0, vy: 0, angle: 0.4, spin: 0.2, settled: true, vanished: false },
  );
  stepMergeRun(run, 16, 0);
  const big = run.events.find((event) => event.type === 'bigmerge');
  assert.ok(big?.pet, 'ペットもいっしょにうまれる');
  assert.ok(run.items.some((item) => item.level === config.chain.length - 1), 'キンキラたまごができる');
  assert.ok(run.events.some((event) => event.type === 'kira'), 'キンキラ演出イベント');
  assert.equal(run.score, config.chain[level].score + config.chain[level + 1].score);
});

test('v58: 最大しかいないとき grow は何もしない', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.5 });
  const top = config.chain.length - 1;
  run.items.push({ id: 1, level: top, r: config.chain[top].radius, x: 150, y: 350, vx: 0, vy: 0, angle: 0, spin: 0.2, settled: true, vanished: false });
  assert.deepEqual(useMergePet(run, 'grow', 10), []);
  assert.equal(run.items[0].level, top);
});

test('v58: ペンギン（pop）は小さい卵を2こ消す', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.5 });
  dropMergeItem(run, 80, 0);
  for (let t = 0; t < 500; t += 16) stepMergeRun(run, 16, t);
  dropMergeItem(run, 150, 1000);
  for (let t = 1000; t < 1500; t += 16) stepMergeRun(run, 16, t);
  dropMergeItem(run, 220, 2000);
  for (let t = 2000; t < 2500; t += 16) stepMergeRun(run, 16, t);
  const before = run.items.length;
  assert.deepEqual(useMergePet(run, 'pop', 2600), ['erase']);
  stepMergeRun(run, 16, 2700);
  assert.equal(run.items.length, before - 2);
});

test('v65: 卵は11段・最後はキンキラたまご', () => {
  assert.equal(config.chain.length, 11);
  const kira = config.chain[config.chain.length - 1];
  assert.equal(kira.radius, 82);
  assert.equal(kira.score, 77);
  assert.equal(config.dropMaxLevel, 5);
  assert.equal(config.dropGapMs, 350);
  assert.equal(config.petBirthLevel, 8);
  const helps = new Set(config.pets.map((pet) => pet.help));
  assert.deepEqual([...helps].sort(), ['grow', 'stir', 'sweep']);
  for (const pet of config.pets) {
    assert.equal(typeof pet.id, 'string');
    assert.ok(pet.id.length > 0);
  }
});

test('v61: stir（かき混ぜる）は卵の位置を入れ替えて警告をリセットする', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.4 });
  dropMergeItem(run, 80, 0);
  for (let t = 0; t < 400; t += 16) stepMergeRun(run, 16, t);
  dropMergeItem(run, 150, 500);
  for (let t = 500; t < 900; t += 16) stepMergeRun(run, 16, t);
  dropMergeItem(run, 220, 1000);
  for (let t = 1000; t < 1400; t += 16) stepMergeRun(run, 16, t);
  assert.equal(run.items.length, 3);
  const before = run.items.map((item) => `${Math.round(item.x)},${Math.round(item.y)}`).join('|');
  assert.deepEqual(useMergePet(run, 'stir', 1500), ['stir']);
  const after = run.items.map((item) => `${Math.round(item.x)},${Math.round(item.y)}`).join('|');
  assert.notEqual(before, after, '卵の位置が入れ替わる');
  assert.equal(run.warnSince, null);
});

test('v61: stirは卵が1こでも使える（位置はかわらないがイベントは出る）', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.4 });
  dropMergeItem(run, 150, 0);
  for (let t = 0; t < 400; t += 16) stepMergeRun(run, 16, t);
  assert.deepEqual(useMergePet(run, 'stir', 500), ['stir']);
  assert.equal(run.items.length, 1);
});

test('v58: 知らないペットidは何もしない', () => {
  const run = createMergeRun({ config, width: 300, height: 420, rng: () => 0.5 });
  dropMergeItem(run, 150, 0);
  assert.deepEqual(useMergePet(run, 'nai', 100), []);
});

test('v74: お助け猶予中はあふれていてもゲームオーバーにならない', () => {
  const make = () => createMergeRun({ config, width: 300, height: 420, rng: () => 0.4 });
  const line = config.overflowY;
  /** 物理を無視して常に線の上に接触した卵ペアがある状態を強制する直接テスト */
  const probe = (run) => {
    let p = run.items.find((i) => i.tag === 'probe');
    let q = run.items.find((i) => i.tag === 'probe2');
    if (!p) {
      p = { id: run.nextId++, level: 0, r: run.chain[0].radius, x: 150, y: line - 30, vx: 0, vy: 0, angle: 0, spin: 0, settled: true, vanished: false, tag: 'probe' };
      q = { id: run.nextId++, level: 0, r: run.chain[0].radius, x: 150, y: line - 30 + run.chain[0].radius * 2 - 1, vx: 0, vy: 0, angle: 0, spin: 0, settled: true, vanished: false, tag: 'probe2' };
      run.items.push(p, q);
    }
    for (const it of [p, q]) { it.vx = 0; it.vy = 0; it.settled = true; }
    p.y = line - 30;
    q.y = p.y + run.chain[0].radius * 2 - 1;
  };

  // 猶予なし: 警告（warnMs=900ms）ののちゲームオーバー
  const a = make();
  let now = 0;
  for (let i = 0; i < 90; i += 1) { probe(a); stepMergeRun(a, 16, now); now += 16; }
  assert.equal(a.over, true);

  // 猶予あり: あふれ続けても警告期間を超えてもゲームオーバーしない
  const b = make();
  b.overIgnoreUntil = 5200;
  now = 0;
  for (let i = 0; i < 90; i += 1) { probe(b); stepMergeRun(b, 16, now); now += 16; }
  assert.equal(b.over, false);
  // 猶予が明けると警告ののちゲームオーバー
  for (let i = 0; i < 320; i += 1) { probe(b); stepMergeRun(b, 16, now); now += 16; }
  assert.equal(b.over, true);
});

test('v76: キンキラ卵同士の合体はbigmerge→novaの順でイベントを出し、卵は消滅する', () => {
  const run = createMergeRun({ config, width: 400, height: 420, rng: () => 0.4 });
  const max = config.chain.length - 1;
  const mk = (x) => ({ id: run.nextId++, level: max, r: run.chain[max].radius, x, y: 300, vx: 0, vy: 0, angle: 0, spin: 0, settled: true, vanished: false });
  run.items.push(mk(100), mk(240));
  stepMergeRun(run, 16, 0);
  const types = run.events.map((e) => e.type);
  assert.ok(types.includes('nova'));
  assert.ok(types.indexOf('bigmerge') < types.indexOf('nova'));
  assert.equal(run.items.filter((i) => !i.vanished).length, 0);
});

test('v81: お助け猶予は演出ぶんだけ。連打しても猶予が尽きれば警告ののちゲームオーバー', () => {
  const make = () => createMergeRun({ config, width: 300, height: 420, rng: () => 0.4 });
  const line = config.overflowY;
  const probe = (run) => {
    let p = run.items.find((i) => i.tag === 'probe');
    let q = run.items.find((i) => i.tag === 'probe2');
    if (!p) {
      p = { id: run.nextId++, level: 0, r: run.chain[0].radius, x: 150, y: line - 30, vx: 0, vy: 0, angle: 0, spin: 0, settled: true, vanished: false, tag: 'probe' };
      q = { id: run.nextId++, level: 0, r: run.chain[0].radius, x: 150, y: line - 30 + run.chain[0].radius * 2 - 1, vx: 0, vy: 0, angle: 0, spin: 0, settled: true, vanished: false, tag: 'probe2' };
      run.items.push(p, q);
    }
    for (const it of [p, q]) { it.vx = 0; it.vy = 0; it.settled = true; }
    p.y = line - 30;
    q.y = p.y + run.chain[0].radius * 2 - 1;
  };
  const run = make();
  run.overIgnoreUntil = 2000;
  let now = 0;
  for (let i = 0; i < 125; i += 1) { probe(run); stepMergeRun(run, 16, now); now += 16; }
  assert.equal(run.over, false);
  run.overIgnoreUntil = 6000;
  for (let i = 0; i < 250; i += 1) { probe(run); stepMergeRun(run, 16, now); now += 16; }
  assert.equal(run.over, false);
  for (let i = 0; i < 120; i += 1) { probe(run); stepMergeRun(run, 16, now); now += 16; }
  assert.equal(run.over, true);
});

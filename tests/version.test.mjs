import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { APP_VERSION, BUILD_DATE, CHILD_VERSION_LABEL, PARENT_VERSION_LABEL } from '../js/version.js';
import { parseSwVersion } from '../js/ui/reload.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * v24: 版（バージョン）表示。
 * 版の出どころは `js/version.js` の1か所だけ。sw.js と食い違ったらここで落とす。
 */

test('版: sw.js の VERSION と表示用の APP_VERSION が一致する（食い違ったら落ちる）', async () => {
  const source = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
  const swVersion = parseSwVersion(source);
  assert.ok(swVersion, 'sw.js から VERSION を読めない');
  assert.equal(APP_VERSION, swVersion, `表示用 ${APP_VERSION} と sw.js の ${swVersion} が食い違っている`);
});

test('版: 形式は v + 数字、BUILD_DATE は実在する YYYY-MM-DD', () => {
  assert.match(APP_VERSION, /^v\d+$/, `APP_VERSION の形式が違う: ${APP_VERSION}`);
  assert.match(BUILD_DATE, /^\d{4}-\d{2}-\d{2}$/, `BUILD_DATE の形式が違う: ${BUILD_DATE}`);
  const [year, month, day] = BUILD_DATE.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  assert.equal(date.getUTCFullYear(), year, `BUILD_DATE の年が実在しない: ${BUILD_DATE}`);
  assert.equal(date.getUTCMonth() + 1, month, `BUILD_DATE の月が実在しない: ${BUILD_DATE}`);
  assert.equal(date.getUTCDate(), day, `BUILD_DATE の日が実在しない: ${BUILD_DATE}`);
});

test('版: 子ども画面は「ばーじょん v24」・親画面は「v24（2026-10-29）」', () => {
  assert.equal(CHILD_VERSION_LABEL, `ばーじょん ${APP_VERSION}`);
  assert.equal(PARENT_VERSION_LABEL, `${APP_VERSION}（${BUILD_DATE}）`);
  // 仕様で確定した見た目（全角のかっこ・区切りなし）
  assert.match(CHILD_VERSION_LABEL, /^ばーじょん v\d+$/);
  assert.match(PARENT_VERSION_LABEL, /^v\d+（\d{4}-\d{2}-\d{2}）$/);
});

test('版: 2画面は版を直書きせず version.js の定数を使う（手で二重管理しない）', async () => {
  const targets = [
    { file: 'js/ui/pets.js', constant: 'CHILD_VERSION_LABEL' },
    { file: 'js/ui/parent.js', constant: 'PARENT_VERSION_LABEL' },
  ];
  for (const { file, constant } of targets) {
    const source = await readFile(path.join(ROOT, file), 'utf8');
    assert.ok(source.includes(`import { ${constant} }`), `${file} が ${constant} を import していない`);
    assert.ok(source.includes(constant), `${file} で ${constant} を使っていない`);
    assert.equal(source.includes(`'${APP_VERSION}'`), false, `${file} に版が直書きされている（${APP_VERSION}）`);
  }
});

test('版: sw.js の precache に js/version.js が入っている（オフラインでも表示できる）', async () => {
  const source = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
  const match = source.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'sw.js に ASSETS がない');
  const entries = [...match[1].matchAll(/'([^']+)'/g)].map((row) => row[1]);
  assert.ok(entries.includes('./js/version.js'), 'precache に ./js/version.js が無い');
});

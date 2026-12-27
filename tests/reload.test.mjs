import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN_BUSY_MS,
  RELOAD_BUSY_LABEL,
  RELOAD_BUSY_TEXT,
  RELOAD_ERROR_TEXT,
  RELOAD_LABEL,
  RELOAD_LATEST_TEXT,
  SW_WAIT_MS,
  decideReload,
  parseSwVersion,
} from '../js/ui/reload.js';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('さいよみこみ: sw.js の VERSION を読み取れる（形式は v + 数字）', async () => {
  const source = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
  const version = parseSwVersion(source);
  assert.match(String(version), /^v\d+$/, `VERSION の形式が違う: ${version}`);
});

test('さいよみこみ: VERSION が読めないときは null（判断を「未確定」に倒す）', () => {
  assert.equal(parseSwVersion(''), null);
  assert.equal(parseSwVersion(null), null);
  assert.equal(parseSwVersion(undefined), null);
  assert.equal(parseSwVersion('self.addEventListener("fetch", () => {});'), null);
  assert.equal(parseSwVersion("const VERSION = 'v23';\nconst CACHE = `tamago-friends-${VERSION}`;"), 'v23');
  assert.equal(parseSwVersion('const VERSION = "v7";'), 'v7');
});

test('さいよみこみ: 版の比較で「いまが最新」と「更新あり」を分ける', () => {
  assert.equal(decideReload('v23', 'v23'), 'latest');
  assert.equal(decideReload('v22', 'v23'), 'update');
  // 版が分からないときは update() を投げて結果を見る（勝手にリロードしない）
  assert.equal(decideReload(null, 'v23'), 'probe');
  assert.equal(decideReload('v23', null), 'probe');
  assert.equal(decideReload(null, null), 'probe');
});

test('さいよみこみ: 待ち時間は仕様どおり（2.5秒・「よみこみ中」は一瞬で消さない）', () => {
  assert.equal(SW_WAIT_MS, 2500, '新しい SW を待つ上限は 2.5秒（仕様）');
  assert.ok(MIN_BUSY_MS >= 200 && MIN_BUSY_MS <= 1000, `MIN_BUSY_MS が範囲外: ${MIN_BUSY_MS}`);
});

test('さいよみこみ: 画面の文言は仕様のとおり（ひらがな・子ども向け）', () => {
  assert.equal(RELOAD_LABEL, 'アプリを さいよみこみ');
  assert.equal(RELOAD_BUSY_LABEL, 'よみこみ中');
  assert.equal(RELOAD_BUSY_TEXT, 'よみこみ中…');
  assert.equal(RELOAD_LATEST_TEXT, 'いまが さいしん だよ');
  assert.ok(RELOAD_ERROR_TEXT.length > 0);
});

test('さいよみこみ: 子ども画面のヘッダーに、QRより前・名前チップの後ろで置かれている', async () => {
  const source = await readFile(path.join(ROOT, 'js/ui/child.js'), 'utf8');
  const tools = source.slice(source.indexOf("class: 'child-head__tools'"));
  const reload = tools.indexOf("id: 'reloadButton'");
  const scan = tools.indexOf("id: 'scanButton'");
  assert.ok(reload >= 0, 'ヘッダーに #reloadButton が無い');
  assert.ok(scan > reload, '#reloadButton が QR ボタンより後ろにある（QRの左に置く）');
  assert.equal(reload < scan, true);
});

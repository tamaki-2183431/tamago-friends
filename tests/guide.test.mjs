import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/**
 * v41: あそびかたガイド（単体HTML）の設置とアプリ内リンク3か所。
 * - guide.html はサイト直下にそのまま置く（内容は編集しない）
 * - チュートリアル最終ページ／子ども「せってい」／親画面の最下部から別タブで開く
 * - SW は precache しない・オフラインで SPA シェルに置き換えない
 */

const read = (file) => readFile(path.join(ROOT, file), 'utf8');

async function precacheList() {
  const source = await read('sw.js');
  const match = source.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'sw.js に ASSETS がない');
  return [...match[1].matchAll(/'([^']+)'/g)].map((row) => row[1]);
}

test('ガイド: guide.html がサイト直下にあり、単体HTMLとして成立している（サイズ固定）', async () => {
  const file = path.join(ROOT, 'guide.html');
  const info = await stat(file);
  assert.ok(info.isFile(), 'guide.html が無い');
  // v41 の確定版 389,667B → v43 で「ずかん」の節を追記し、
  // 320px の見出しが語中で折れないよう nowrap を足して 392,788B。
  // v45 で「いちばん だいじな こと」（PWA・7日削除・リカバリー）と「← ゲームに もどる」を足して 396,285B。
  // 意図しない再生成・編集が入ったらサイズが変わる＝ここで落ちる
  assert.equal(info.size, 396285, `guide.html のサイズが確定版と違う: ${info.size}`);

  const html = await readFile(file, 'utf8');
  assert.ok(html.includes('<title>たまごフレンズ はじめての あそびかたガイド</title>'), 'タイトルが違う');
  // 外部依存なし（スクリプト/スタイル/画像はインライン。外部URLは本文リンクのみ）
  assert.equal(/<script[^>]+src=/.test(html), false, '外部スクリプトを読み込んでいる');
  assert.equal(/<link[^>]+href="https?:/.test(html), false, '外部スタイルを読み込んでいる');
  assert.equal(/<img[^>]+src="(?!data:)/.test(html), false, '外部画像を読み込んでいる');
  assert.ok(html.includes('data:image'), 'base64画像が入っていない');

  // 差し替え版の表記ゆれ・改訂前の記述が戻っていないこと
  assert.equal(html.includes('パパ'), false, '「パパ」が残っている');
  assert.equal(html.includes('ママ'), false, '「ママ」が残っている');
  assert.equal(html.includes('V25_UPDATE'), false, '改訂マーカー V25_UPDATE が残っている');
  assert.equal(html.includes('v25予定'), false, '実装済みの機能が「v25予定」のままになっている');
});

test('ガイド: SW の precache に guide.html が入っていない（約380KBを常時ぶら下げない）', async () => {
  const entries = await precacheList();
  const guides = entries.filter((entry) => /guide/i.test(entry));
  assert.deepEqual(guides, [], `precache にガイドが入っている: ${guides.join(', ')}`);
});

test('ガイド: オフラインのナビゲーションで SPA シェルを返さない（ガードが本体より先にある）', async () => {
  const source = await read('sw.js');
  assert.ok(source.includes("GUIDE_PATHS = new Set(['/guide', '/guide.html', '/guide/'])"), 'GUIDE_PATHS が無い');
  const guard = source.indexOf('GUIDE_PATHS.has(url.pathname)');
  assert.ok(guard > 0, 'offlineFallback にガイドのガードが無い');
  const shell = source.indexOf("caches.match('./')");
  assert.ok(guard < shell, 'ガイドのガードより後に SPA シェルを返している');
  assert.ok(source.includes('オフラインでは ガイドを ひらけません'), 'オフライン時の文言が無い');
});

test('ガイド: 配布物（dist）に guide.html が含まれる', async () => {
  const source = await read('tools/build-dist.mjs');
  const match = source.match(/const FILES = \[([\s\S]*?)\];/);
  assert.ok(match, 'build-dist.mjs に FILES がない');
  const entries = [...match[1].matchAll(/'([^']+)'/g)].map((row) => row[1]);
  assert.ok(entries.includes('guide.html'), 'dist に guide.html が入っていない');
});

test('ガイド: noindex の _headers が guide.html にも効く（/* で全パス）', async () => {
  const headers = await read('_headers');
  assert.match(headers, /^\/\*\s*$/m, '_headers の対象が /* になっていない');
  assert.match(headers, /X-Robots-Tag:\s*noindex/i, 'X-Robots-Tag: noindex が無い');
});

test('ガイド: リンク3か所（チュートリアル最終／子どもせってい／親画面）が別タブ・noopener', async () => {
  const targets = [
    { file: 'js/ui/room.js', id: 'tutorialGuideLink', label: 'あそびかたガイドを みる' },
    { file: 'js/ui/pets.js', id: 'childGuideLink', label: 'あそびかたガイド' },
    { file: 'js/ui/parent.js', id: 'parentGuideLink', label: 'あそびかたガイド' },
  ];
  for (const { file, id, label } of targets) {
    const source = await read(file);
    const block = source.slice(source.indexOf(id), source.indexOf(id) + 320);
    assert.ok(block.length > 0, `${file}: ${id} が無い`);
    assert.ok(block.includes("href: './guide.html'"), `${file}: ${id} の href が ./guide.html でない`);
    assert.ok(block.includes("target: '_blank'"), `${file}: ${id} が別タブで開かない`);
    assert.ok(block.includes("rel: 'noopener noreferrer'"), `${file}: ${id} に rel が無い`);
    assert.ok(block.includes(`text: '${label}'`), `${file}: ${id} の文言が違う`);
  }
});

test('ガイド: チュートリアルのリンクは最終ページだけ・主操作の外（はじめるを動かさない）', async () => {
  const source = await read('js/ui/room.js');
  const block = source.slice(source.indexOf('v41: 最後のページから'), source.indexOf('v41: 最後のページから') + 500);
  assert.ok(block.includes('last'), '最終ページ判定が無い');
  const guideAt = source.indexOf('tutorialGuideLink');
  const actionsClose = source.lastIndexOf(']),', guideAt);
  assert.ok(actionsClose > 0, 'リンクの位置が読めない');
  // `room-tutorial__actions` の div を閉じた後に置く＝2つのボタンと横並びにしない
  assert.ok(guideAt > source.indexOf("class: 'room-tutorial__actions'"), 'リンクが actions より前にある');
});

test('ガイド: 44px以上のタップ領域（--tap は 48px）と、版表示の上に置く順序', async () => {
  const base = await read('css/base.css');
  assert.match(base, /\.guide-link\s*\{[^}]*min-height:\s*var\(--tap\)/s, '.guide-link に min-height: var(--tap) が無い');
  assert.match(base, /--tap:\s*48px/, '--tap が44px未満');

  const child = await read('js/ui/pets.js');
  assert.ok(child.indexOf('childGuideLink') < child.indexOf('childVersionNote'), 'せってい: ガイドが版表示より下にある');
  const parent = await read('js/ui/parent.js');
  assert.ok(parent.indexOf('parentGuideLink') < parent.indexOf('parentVersionNote'), '親画面: ガイドが版表示より下にある');
});

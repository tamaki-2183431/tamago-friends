import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** sw.js の ASSETS（precache 一覧）を取り出す */
async function precacheList() {
  const source = await readFile(path.join(ROOT, 'sw.js'), 'utf8');
  const match = source.match(/const ASSETS = \[([\s\S]*?)\];/);
  assert.ok(match, 'sw.js に ASSETS がない');
  const entries = [...match[1].matchAll(/'([^']+)'/g)].map((row) => row[1]);
  return entries;
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full)));
    else out.push(full);
  }
  return out;
}

test('Service Worker: js/・data/ のモジュールがすべて precache に入っている', async () => {
  const entries = await precacheList();
  const listed = new Set(entries.map((entry) => path.posix.normalize(entry)));
  const files = [
    ...(await walk(path.join(ROOT, 'js'))),
    ...(await walk(path.join(ROOT, 'data'))),
  ].filter((file) => file.endsWith('.js'));

  const missing = files
    .map((file) => `./${path.relative(ROOT, file).split(path.sep).join('/')}`)
    .filter((entry) => !listed.has(path.posix.normalize(entry)));

  assert.deepEqual(missing, [], `precache に無いモジュール: ${missing.join(', ')}`);
});

test('Service Worker: precache の全エントリが実在する', async () => {
  const entries = await precacheList();
  for (const entry of entries) {
    const relative = entry.replace(/^\.\//, '');
    // '/' は index.html、拡張子なしは Cloudflare Pages のクリーンURL（parent → parent.html）
    const target = relative === ''
      ? path.join(ROOT, 'index.html')
      : path.extname(relative)
        ? path.join(ROOT, relative)
        : path.join(ROOT, `${relative}.html`);
    const info = await stat(target).catch(() => null);
    assert.ok(info?.isFile(), `precache のエントリが存在しない: ${entry}`);
  }
});

test('Service Worker: モジュールの import 先がすべて precache に入っている（オフライン起動の再発防止）', async () => {
  const entries = await precacheList();
  const listed = new Set(entries.map((entry) => path.posix.normalize(entry)));
  const files = [
    ...(await walk(path.join(ROOT, 'js'))),
    ...(await walk(path.join(ROOT, 'data'))),
  ].filter((file) => file.endsWith('.js'));

  const problems = [];
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const specifiers = [
      ...source.matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*from\s*['"]([^'"]+)['"]/g),
      ...source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g),
    ].map((match) => match[1]);

    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), specifier);
      const relative = `./${path.relative(ROOT, target).split(path.sep).join('/')}`;
      if (!listed.has(path.posix.normalize(relative))) {
        problems.push(`${path.relative(ROOT, file)} → ${relative}`);
      }
    }
  }
  assert.deepEqual(problems, [], `precache に無い import 先: ${problems.join(', ')}`);
});

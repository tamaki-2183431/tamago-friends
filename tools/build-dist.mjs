/**
 * デプロイ用の dist/ を作る（静的ファイルだけをコピーする）。
 *   node tools/build-dist.mjs
 *
 * dist/ には node_modules / tests / tools / screenshots / .git / wrangler 設定を含めない。
 */
import { cp, mkdir, rm, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');

const FILES = [
  'index.html',
  'parent.html',
  // あそびかたガイド（v41）。単体HTML（約380KB）をサイト直下にそのまま配信する
  'guide.html',
  'manifest.webmanifest',
  'sw.js',
  '_headers',
  'robots.txt',
];
const DIRS = ['css', 'js', 'data', 'vendor', 'icons', 'assets'];

await rm(DIST, { recursive: true, force: true });
await mkdir(DIST, { recursive: true });

for (const file of FILES) {
  await cp(path.join(ROOT, file), path.join(DIST, file));
}
for (const dir of DIRS) {
  await cp(path.join(ROOT, dir), path.join(DIST, dir), { recursive: true });
}

let count = 0;
let bytes = 0;
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full);
    } else {
      count += 1;
      bytes += (await stat(full)).size;
    }
  }
}
await walk(DIST);

console.log(`dist/ を作成: ${count}ファイル / ${(bytes / 1024).toFixed(0)}KB`);

/**
 * ドット絵の確認シートを作る（開発専用。dist には含めない）。
 *   node tools/preview-sprites.mjs [出力先]
 * ローカルサーバーを一時的に起動し、Chromium で 2x スクリーンショットを撮る。
 */
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PREVIEW_PORT ?? 4399);
const outFile = process.argv[2] ?? path.join(ROOT, 'screenshots', 'pet-sprites-20x3.png');

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const stop = () => server.kill('SIGTERM');
process.on('exit', stop);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  await wait(700);
  const browser = await chromium.launch();
  const page = await browser.newPage({ deviceScaleFactor: 2, viewport: { width: 1100, height: 900 } });
  await page.goto(`http://localhost:${PORT}/tools/sprite-preview.html`, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => window.__ready === true, null, { timeout: 10000 });
  await wait(200);
  await mkdir(path.dirname(outFile), { recursive: true });
  const table = page.locator('#sheet');
  await table.screenshot({ path: outFile });
  const box = await table.boundingBox();
  console.log(JSON.stringify({ outFile, width: box?.width, height: box?.height }, null, 2));
  await browser.close();
} finally {
  stop();
}

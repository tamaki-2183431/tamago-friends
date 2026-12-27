import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
const server = createServer(async (req, res) => {
  try {
    const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
    const data = await readFile(p);
    res.writeHead(200, { 'content-type': MIME[path.extname(p)] ?? 'application/octet-stream' });
    res.end(data);
  } catch { res.writeHead(404); res.end('nf'); }
});
await new Promise((r) => server.listen(4399, r));

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('requestfailed', (r) => errors.push('reqfail: ' + r.url() + ' ' + (r.failure()?.errorText ?? '')));
await page.goto('http://localhost:4399/__diag.html');
await page.waitForTimeout(12000);
const diag = await page.evaluate(async () => {
  const out = { errors: window.__errors ?? [], bodyLen: document.body.innerHTML.length, sheet: !!document.querySelector('.sheet'), doubleHtml: document.querySelector('.double')?.innerHTML.slice(0, 500) ?? null };
  const mods = ['./js/ui/games.js', './js/game/double.js', './js/ui/sound.js', './js/store/child.js', './js/ui/dom.js', './js/ui/countdown.js'];
  out.modResults = {};
  for (const m of mods) {
    try { await import(m); out.modResults[m] = 'ok'; } catch (e) { out.modResults[m] = 'ERR ' + (e?.message ?? e); }
  }
  try {
    const g = await import('./js/ui/games.js');
    const s = await g.openDoubleGame();
    out.opened = !!s?.close;
    out.sheetAfterOpen = !!document.querySelector('.sheet');
    await new Promise((r) => setTimeout(r, 6000));
    out.doubleHtmlAfter = document.querySelector('.double')?.innerHTML.slice(0, 600) ?? null;
    out.sheetClass = document.querySelector('.sheet')?.className ?? null;
  } catch (e) { out.openErr = String(e?.message ?? e); }
  return out;
});
console.log(JSON.stringify(diag, null, 2));
console.log('PAGE_ERRORS:', errors.join(' || ') || 'none');
await browser.close();
server.close();

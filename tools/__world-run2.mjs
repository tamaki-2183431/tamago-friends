import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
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
page.on('response', (r) => { if (r.status() >= 400) errors.push(r.status() + ' ' + r.url()); });
await page.goto('http://localhost:4399/__diag.html');
await page.waitForTimeout(2000);

const info = await page.evaluate(async () => {
  const out = {};
  out.links = [...document.querySelectorAll('link')].map((l) => l.getAttribute('href'));
  out.sheetCount = document.styleSheets.length;
  out.sheets = [...document.styleSheets].map((sh) => {
    let n = -1, hasWorld = false;
    try { n = sh.cssRules.length; for (const r of sh.cssRules) { if ((r.cssText ?? '').includes('world-bg')) hasWorld = true; } } catch (e) { n = -2; }
    return { href: sh.ownerNode?.getAttribute?.('href'), rules: n, hasWorld };
  });
  try {
    const g = await import('./js/ui/games.js');
    await g.openDoubleGame();
  } catch (e) { out.fail = 'open: ' + String(e?.message ?? e); return out; }
  const { formatGameCount } = await import('./js/game/double.js');
  const sheet = () => document.querySelector('.sheet');
  out.clicked = 0; out.level = 0; out.worldApplied = false; out.worldAt = null; out.fail = null;
  for (let i = 0; i < 60; i += 1) {
    let btns = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 15000) {
      btns = [...document.querySelectorAll('.double-choice:not(:disabled)')];
      if (btns.length) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!btns?.length) { out.fail = 'no enabled buttons @' + i; break; }
    const target = formatGameCount(2 ** (out.level + 1));
    const btn = btns.find((b) => b.textContent === target);
    if (!btn) { out.fail = 'no button for ' + target; break; }
    btn.click();
    out.clicked += 1;
    out.level += 1;
    const tw = Date.now();
    while (Date.now() - tw < 4000) {
      await new Promise((r) => setTimeout(r, 200));
      if (document.querySelectorAll('.double-choice:not(:disabled)').length) break;
    }
    if (sheet().classList.contains('sheet--world')) { out.worldApplied = true; out.worldAt = out.level; break; }
  }
  await new Promise((r) => setTimeout(r, 1600));
  out.sheetClass = sheet().className;
  out.datasetWorld = sheet().dataset.world ?? null;
  out.bgs = [...document.querySelectorAll('.double__world-bg')].map((n) => ({ opacity: getComputedStyle(n).opacity, bg: n.style.backgroundImage.slice(0, 90) }));
  out.scrimOpacity = getComputedStyle(document.querySelector('.double__world-scrim')).opacity;
  out.errors = window.__errors ?? [];
  return out;
});
console.log(JSON.stringify(info, null, 2));
await page.screenshot({ path: '/tmp/opencode/world-run2.png' });
await browser.close();
server.close();
console.log('PAGE_ERRORS:', errors.join(' || ') || 'none');

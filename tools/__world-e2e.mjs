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
await page.goto('http://localhost:4399/__diag.html');
await page.waitForSelector('.double-choice', { timeout: 30000 });

const info = await page.evaluate(async () => {
  const { formatGameCount } = await import('./js/game/double.js');
  const sheet = () => document.querySelector('.sheet');
  const state = { clicked: 0, level: 0, worldApplied: false, worldAt: null, fail: null };
  for (let i = 0; i < 60; i += 1) {
    const btns = [...document.querySelectorAll('.double-choice')];
    if (!btns.length) { state.fail = 'no buttons'; break; }
    const target = formatGameCount(2 ** (state.level + 1));
    const btn = btns.find((b) => b.textContent === target);
    if (!btn) { state.fail = 'no button for ' + target + ' / ' + btns.map((b) => b.textContent).join('|'); break; }
    btn.click();
    state.clicked += 1;
    state.level += 1;
    await new Promise((r) => setTimeout(r, 2100));
    if (sheet().classList.contains('sheet--world')) { state.worldApplied = true; state.worldAt = state.level; break; }
  }
  state.sheetClass = sheet().className;
  state.datasetWorld = sheet().dataset.world ?? null;
  state.bgs = [...document.querySelectorAll('.double__world-bg')].map((n) => ({ opacity: getComputedStyle(n).opacity, bg: n.style.backgroundImage.slice(0, 70) }));
  state.scrimOpacity = getComputedStyle(document.querySelector('.double__world-scrim')).opacity;
  state.fxClass = document.querySelector('.double__world-fx').className;
  state.panelCount = document.querySelectorAll('.sheet').length;
  state.errors = window.__errors ?? [];
  return state;
});
console.log(JSON.stringify(info, null, 2));
await page.screenshot({ path: '/tmp/opencode/world-e2e.png', fullPage: false });
await browser.close();
server.close();
console.log('SCRIPT_ERRORS:', errors.join('\n') || 'none');

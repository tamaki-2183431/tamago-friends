import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MIME = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' };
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
const page = await browser.newPage();
await page.goto('http://localhost:4399/__diag.html');
await page.waitForTimeout(1500);
const probe = await page.evaluate(() => {
  const out = { sheets: [] };
  for (const sh of document.styleSheets) {
    let n = 0, hasWorld = false, err = null;
    try { n = sh.cssRules.length; for (const r of sh.cssRules) { if ((r.cssText ?? '').includes('world-bg')) hasWorld = true; } }
    catch (e) { err = String(e.message); }
    out.sheets.push({ href: sh.href?.split('/').pop(), rules: n, hasWorld, err });
  }
  const d = document.createElement('div');
  d.className = 'double__world-scrim';
  document.body.append(d);
  out.scrimOpacityFresh = getComputedStyle(d).opacity;
  const b = document.createElement('div');
  b.className = 'double__world-bg';
  document.body.append(b);
  out.bgOpacityFresh = getComputedStyle(b).opacity;
  return out;
});
console.log(JSON.stringify(probe, null, 2));
await browser.close();
server.close();

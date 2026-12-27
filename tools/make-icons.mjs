/**
 * PWA アイコンを生成する（Playwright で HTML を描画して PNG 保存）。
 *   node tools/make-icons.mjs
 */
import { chromium } from 'playwright';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'icons');

function page(padding) {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;width:100%;height:100%;background:transparent}
    .wrap{width:100%;height:100%;display:grid;place-items:center;
      background:radial-gradient(circle at 30% 22%,#ffe9a8,#ffd166 45%,#ff9a5a 100%);}
    .inner{transform:translateY(${padding}px) scale(${1 - padding / 320});}
    svg{display:block}
  </style></head><body>
    <div class="wrap"><div class="inner">
      <svg width="320" height="320" viewBox="0 0 200 200">
        <defs>
          <linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#fffaf3"/><stop offset="1" stop-color="#ffe3c9"/>
          </linearGradient>
        </defs>
        <ellipse cx="100" cy="176" rx="62" ry="10" fill="#e08a3c" opacity=".18"/>
        <path d="M100 26c36 0 62 48 62 84 0 34-28 56-62 56s-62-22-62-56c0-36 26-84 62-84Z" fill="url(#g)" stroke="#c4712f" stroke-width="5"/>
        <path d="M72 74c-9 11-15 26-16 40" stroke="#fff" stroke-width="10" stroke-linecap="round" opacity=".85" fill="none"/>
        <circle cx="84" cy="112" r="5" fill="#c4712f"/>
        <circle cx="118" cy="112" r="5" fill="#c4712f"/>
        <path d="M92 126c5 5 11 5 16 0" stroke="#c4712f" stroke-width="5" stroke-linecap="round" fill="none"/>
        <path d="M100 44c4-10 12-14 20-12-2 9-9 13-20 12Z" fill="#7ccf9a"/>
        <path d="M100 44c-1-9-6-15-14-17-1 9 4 15 14 17Z" fill="#59b981"/>
      </svg>
    </div></div></body></html>`;
}

const jobs = [
  { file: 'icon-192.png', size: 192, padding: 0 },
  { file: 'icon-512.png', size: 512, padding: 0 },
  { file: 'icon-maskable-512.png', size: 512, padding: 46 },
];

await mkdir(OUT, { recursive: true });
const browser = await chromium.launch();
const context = await browser.newContext({ deviceScaleFactor: 1 });
const tab = await context.newPage();

for (const job of jobs) {
  await tab.setViewportSize({ width: job.size, height: job.size });
  await tab.setContent(page(job.padding), { waitUntil: 'load' });
  await tab.screenshot({ path: path.join(OUT, job.file), omitBackground: false });
  console.log(`wrote icons/${job.file}`);
}

await browser.close();

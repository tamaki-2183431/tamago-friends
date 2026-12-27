/**
 * ペットの見た目（段階・種）のスクリーンショットを撮る（開発専用・dist には含めない）。
 *   node tools/capture-pet-designs.mjs
 * 出力: screenshots/pet-cards-{375,320}.png / pet-detail-*.png / pet-room-*.png / pet-hatch-*.png
 */
import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.CAPTURE_PORT ?? 4398);
const BASE = `http://localhost:${PORT}`;
const PIN = '2580';
const OUT = path.join(ROOT, 'screenshots');

const server = spawn(process.execPath, ['server.mjs'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT) },
  stdio: 'ignore',
});
const stop = () => server.kill('SIGTERM');
process.on('exit', stop);

/* ---------------------------------------------------------------- helpers */

const newDevice = async (browser, width) => {
  const context = await browser.newContext({ viewport: { width, height: 812 }, deviceScaleFactor: 2, hasTouch: true });
  const page = await context.newPage();
  return { context, page };
};

async function createFamily(page) {
  await page.goto(`${BASE}/parent.html`);
  await page.waitForSelector('#setupFamilyName, .pin-key, .tabs');
  await page.fill('#setupFamilyName', 'やまだ け');
  await page.fill('#setupPin', PIN);
  await page.fill('#setupPinConfirm', PIN);
  await page.click('button:has-text("はじめる")');
  await page.waitForSelector('.tabs');
}

async function addChild(page, name) {
  await page.click('#addChildButton');
  await page.waitForSelector('#newChildName');
  await page.fill('#newChildName', name);
  await page.click('.sheet__foot button:has-text("追加する")');
  await page.waitForSelector(`.child-row:has-text("${name}")`);
}

async function openChildDetail(page, name) {
  await page.click(`.child-row:has-text("${name}")`);
  await page.waitForSelector('#scoreForm');
}

async function addScore(page, points) {
  await page.fill('#scoreName', 'ためた てんすう');
  await page.fill('#scoreDate', '2026-10-20');
  await page.fill('#scorePoints', String(points));
  await page.click('#scoreSubmit');
  await page.waitForFunction(() => !document.querySelector('#scoreName')?.value);
}

async function closeSheet(page) {
  const close = page.locator('.sheet__close').last();
  if (await close.count()) await close.click();
  await page.waitForFunction(() => document.querySelectorAll('.sheet-overlay').length === 0);
}

async function pairingPayload(page) {
  await page.click('#pairingQrButton');
  await page.click('.sheet__foot button:has-text("表示する")');
  await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
  const value = await page.locator('textarea[data-qr-payload]').first().inputValue();
  await closeSheet(page);
  return value;
}

async function showQr(page, selector) {
  await page.click(selector);
  await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
  const payloads = await page.locator('textarea[data-qr-payload]').evaluateAll((nodes) => nodes.map((node) => node.value));
  await closeSheet(page);
  return payloads;
}

async function pairChild(page, payload) {
  await page.goto(`${BASE}/index.html`);
  await page.waitForSelector('#childApp > *');
  await page.click('button:has-text("かぞくQRを よみとる")');
  await page.waitForSelector('.scanner textarea');
  await page.fill('.scanner textarea', payload);
  await page.click('button:has-text("貼り付けたコードを読み取る")');
  await page.waitForSelector('#totalValue');
}

async function receive(page, payload) {
  await page.click('#scanButton');
  await page.waitForSelector('.scanner textarea');
  await page.fill('.scanner textarea', payload);
  await page.click('button:has-text("貼り付けたコードを読み取る")');
  await page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 15000 });
  await page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled);
}

/** 子端末にペットを作り、段階を直接そろえる */
async function seedPets(page, seeds) {
  const made = await page.evaluate(async (list) => {
    const mod = await import('/js/store/child.js');
    const db = await import('/js/db.js');
    let count = 0;
    for (const [index, seed] of list.entries()) {
      const result = await mod.hatchPet({ name: seed.name ?? `ぺと${index + 1}`, speciesId: seed.speciesId, now: Date.now(), rng: Math.random });
      if (!result.ok) continue;
      count += 1;
      if (seed.stage && seed.stage !== 'baby') {
        const pet = await mod.getPet(result.pet.id);
        await db.put('c_pets', { ...pet, stage: seed.stage, stageChangedAt: Date.now() });
      }
    }
    return count;
  }, seeds);
  await page.reload();
  await page.waitForSelector('#petSection', { timeout: 15000 });
  await page.waitForTimeout(300);
  return made;
}

async function finishTutorial(page) {
  if (!(await page.locator('#roomTutorial').count())) return;
  let guard = 0;
  while ((await page.locator('#tutorialNext').count()) && guard < 6) {
    await page.click('#tutorialNext');
    guard += 1;
  }
  await page.click('#tutorialDone');
  await page.waitForSelector('#roomTutorial', { state: 'detached', timeout: 5000 });
}

async function shot(page, target, file) {
  const locator = target ? page.locator(target) : page;
  await page.waitForTimeout(250);
  await locator.screenshot({ path: path.join(OUT, file) });
}

/* ---------------------------------------------------------------- main */

try {
  await new Promise((resolve) => setTimeout(resolve, 700));
  const browser = await chromium.launch();
  await mkdir(OUT, { recursive: true });

  const parent = await newDevice(browser, 375);
  await createFamily(parent.page);
  await addChild(parent.page, 'みお');
  await openChildDetail(parent.page, 'みお');
  const pair = await pairingPayload(parent.page);
  await addScore(parent.page, 12000);
  const scoreQrs = await showQr(parent.page, '#scoreQrButton');

  const results = [];
  for (const width of [375, 320]) {
    const child = await newDevice(browser, width);
    const page = child.page;
    await pairChild(page, pair);
    for (const qr of scoreQrs) await receive(page, qr);
    await page.waitForSelector('#petSection');
    await finishTutorial(page);

    const seeded = await seedPets(page, [
      { speciesId: 'mochi', stage: 'baby', name: 'ベビー' },
      { speciesId: 'mochi', stage: 'child', name: 'こども' },
      { speciesId: 'mochi', stage: 'adult', name: 'おとな' },
      { speciesId: 'ryu', stage: 'adult' },
      { speciesId: 'tono', stage: 'adult' },
      { speciesId: 'kumo', stage: 'baby' },
      { speciesId: 'usagi', stage: 'child' },
      { speciesId: 'hoshi', stage: 'adult' },
    ]);
    await finishTutorial(page);

    // カード（44px 指定＝実効36px）
    await page.evaluate(() => document.querySelector('#petCards')?.scrollIntoView({ block: 'center' }));
    await shot(page, '#petCards', `pet-cards-${width}.png`);

    // 詳細（132px＋1行紹介）
    await page.click('.pet-card[data-pet-id]:has-text("おとな")');
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('#petDetail')?.scrollIntoView({ block: 'center' }));
    await shot(page, null, `pet-detail-${width}.png`);
    const intro = await page.evaluate(() => {
      const node = document.querySelector('#petIntro');
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {
        text: node.textContent,
        width: Math.round(rect.width),
        height: Math.round(rect.height * 10) / 10,
        overflowX: document.documentElement.scrollWidth > window.innerWidth,
      };
    });

    // 部屋（42px）
    await page.evaluate(() => document.querySelector('#roomSection')?.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(400);
    await shot(page, '#roomSection', `pet-room-${width}.png`);
    const room = await page.evaluate(() => ({
      pets: document.querySelectorAll('.room-pet').length,
      stages: [...document.querySelectorAll('.room-pet')].map((node) => node.dataset.stage ?? null),
    }));

    // 孵化（150px・ベビー）
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    await page.click('#eggButton');
    await page.waitForSelector('#hatchPet', { timeout: 15000 });
    await page.waitForTimeout(400);
    await shot(page, null, `pet-hatch-${width}.png`);
    const hatch = await page.evaluate(() => {
      const canvas = document.querySelector('#hatchPet');
      const rect = canvas?.getBoundingClientRect();
      return { stage: canvas?.dataset.stage ?? null, width: rect ? Math.round(rect.width) : null };
    });
    await page.keyboard.press('Escape').catch(() => {});
    await page.evaluate(() => document.querySelectorAll('.sheet__overlay').forEach((node) => node.remove()));

    results.push({ width, seeded, intro, room, hatch });
    await child.context.close();
  }

  console.log(JSON.stringify(results, null, 2));
  await browser.close();
} finally {
  stop();
}

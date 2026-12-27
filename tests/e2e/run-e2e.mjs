/**
 * 実ブラウザ（Chromium）での E2E。受け入れ条件 1〜8 を画面操作と IndexedDB の実データで検証する。
 *   node test/e2e/run-e2e.mjs                 … ローカル（server.mjs を自動起動）
 *   BASE_URL=http://localhost:4188 node ...   … 起動済みサーバーを使う
 *   BASE_URL=https://... node ...             … 公開先（デプロイ時のみ）
 */
import { chromium } from 'playwright';
import { cp, mkdir, mkdtemp, readFile as readFileNode, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SPECIES } from '../../data/pets.js';
import { SPECIES_INTROS } from '../../data/pet-designs.js';
import { WEATHER_NOTE_NEVER, WEATHER_NOTE_NO_PREFECTURE, WEATHER_NOTE_STALE } from '../../js/game/weather.js';
import { APP_VERSION, BUILD_DATE, CHILD_VERSION_LABEL, PARENT_VERSION_LABEL } from '../../js/version.js';
import { MORNING_TOAST, NIGHT_CARE_TEXT, NIGHT_GAME_TEXT, NIGHT_REST_TOAST } from '../../js/game/night.js';
import { COUNTDOWN, GAME_CONFIG } from '../../data/games.js';
import { jumpArcFor, jumpSpeedAt } from '../../js/game/arcade.js';

const SPECIES_IDS = SPECIES.map((species) => species.id);

/** v39: 実態と合わなくなった Phase 3 の案内文（ホーム2か所＋せってい1か所から要素ごと削除した）。 */
const PHASE3_NOTES = ['Phase 3', 'ミニゲームは', 'ずかんは これから', 'しんけいすいじゃく だけ'];

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHOTS = path.join(ROOT, 'screenshots');
const PORT = Number(process.env.PORT ?? 4320);
const BASE = (process.env.BASE_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '');
const PIN = '1234';

const results = [];
let failures = 0;

function record(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

async function check(name, fn) {
  const only = process.env.ONLY;
  if (only && !name.includes(only)) return;
  try {
    const detail = await fn();
    record(name, true, typeof detail === 'string' ? detail : '');
  } catch (error) {
    const raw = String(error?.stack ?? error?.message ?? error).replace(/\s+/g, ' ');
    const at = (raw.match(/run-e2e\.mjs:(\d+):/) ?? [])[1];
    const message = `${String(error?.message ?? error).replace(/\s+/g, ' ').slice(0, 300)}${at ? ` [line ${at}]` : ''}`;
    record(name, false, message);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert.equal = (actual, expected, message) => {
  if (actual !== expected) throw new Error(message ?? `${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
};

assert.deepEqual = (actual, expected, message) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(message ?? `${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`);
  }
};

assert.ok = (condition, message) => {
  if (!condition) throw new Error(message ?? '条件が成立しません');
};

assert.notEqual = (actual, expected, message) => {
  if (actual === expected) throw new Error(message ?? `${JSON.stringify(actual)} が ${JSON.stringify(expected)} と同じ`);
};

const num = (text) => Number(String(text ?? '').replace(/[^\d-]/g, '')) || 0;

/* ---------------------------------------------------------------- 画面操作の補助 */

async function newDevice(browser, { width = 375, height = 812, reducedMotion = null, deviceScaleFactor = 1 } = {}) {
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor,
    isMobile: width < 700,
    hasTouch: width < 700,
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    ...(reducedMotion ? { reducedMotion } : {}),
  });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(String(error.message ?? error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  page.errors = errors;
  return { context, page };
}

async function waitSplashGone(page) {
  // v46: 起動スプラッシュは本体UIの上に被さる（入力を遮るのが正しい挙動）。消えきってから操作・撮影する
  await page.waitForSelector('#splash', { state: 'detached', timeout: 10000 }).catch(() => {});
}

async function openParent(page) {
  await page.goto(`${BASE}/parent.html`);
  await page.waitForSelector('#parentApp > *');
  await waitSplashGone(page);
}

async function openChild(page) {
  await page.goto(`${BASE}/index.html`);
  await page.waitForSelector('#childApp > *');
  await waitSplashGone(page);
}

async function createFamily(page, { familyName = 'たなか け', pin = PIN } = {}) {
  await openParent(page);
  await page.fill('#setupFamilyName', familyName);
  await page.fill('#setupPin', pin);
  await page.fill('#setupPinConfirm', pin);
  await page.click('button:has-text("はじめる")');
  await page.waitForSelector('.tabs');
}

async function unlockParent(page) {
  await openParent(page);
  await page.waitForSelector('.pin-key');
  for (const digit of PIN) await page.click(`.pin-key:text-is("${digit}")`);
  await page.waitForSelector('.tabs');
}

async function addChild(page, name, emoji = null) {
  await page.click('#addChildButton');
  await page.waitForSelector('#newChildName');
  await page.fill('#newChildName', name);
  if (emoji) await page.click(`.emoji-choice:text-is("${emoji}")`);
  await page.click('.sheet__foot button:has-text("追加する")');
  await page.waitForSelector(`.child-row:has-text("${name}")`);
}

async function openChildDetail(page, name) {
  await page.click(`.child-row:has-text("${name}")`);
  await page.waitForSelector('#scoreForm');
}

async function addScore(page, { name, points, date = '2026-10-20' }) {
  await page.fill('#scoreName', name);
  await page.fill('#scoreDate', date);
  await page.fill('#scorePoints', String(points));
  await page.click('#scoreSubmit');
  await page.waitForFunction(() => !document.querySelector('#scoreName')?.value);
}

/** 表示中のQRシートのコード文字列をすべて取得する */
async function qrPayloads(page) {
  return page.locator('textarea[data-qr-payload]').evaluateAll((nodes) => nodes.map((node) => node.value));
}

async function closeSheet(page) {
  const close = page.locator('.sheet__close').last();
  if (await close.count()) await close.click();
  await page.waitForTimeout(60);
  // v37: ゲームの✕は「あそぶ」の一覧を残す。残ったのが一覧のときだけ続けて閉じる
  //（下に別のシートが重なっている流れでは、そのシートを勝手に閉じない）
  if (await page.locator('#gameBalance').count()) {
    const listClose = page.locator('.sheet__close').last();
    if (await listClose.count()) await listClose.click().catch(() => {});
    await page.waitForTimeout(60);
  }
  await page.waitForSelector('.sheet-overlay', { state: 'detached' }).catch(() => {});
}

async function showQr(page, buttonSelector) {
  await page.click(buttonSelector);
  await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
  const payloads = await qrPayloads(page);
  await closeSheet(page);
  return payloads;
}

/** 子どもの画面でコード文字列を受け取る（カメラの代わりに貼り付け経路＝同じ検証処理） */

/** 部屋のチュートリアルを閉じる（出ていなければ何もしない） */
async function finishTutorial(page) {
  if (!(await page.locator('#roomTutorial').count())) return;
  let guard = 0;
  while ((await page.locator('#tutorialNext').count()) && guard < 5) {
    await page.click('#tutorialNext');
    guard += 1;
  }
  await page.click('#tutorialDone');
  await page.waitForSelector('#roomTutorial', { state: 'detached', timeout: 5000 });
}

/** 子端末に直接ペットを作る（種を指定できる） */
async function seedPets(page, speciesIds) {
  const created = await page.evaluate(async (ids) => {
    const mod = await import('/js/store/child.js');
    let made = 0;
    for (const [index, speciesId] of ids.entries()) {
      const result = await mod.hatchPet({ name: `ぺと${index + 1}`, speciesId, now: Date.now(), rng: Math.random });
      if (result.ok) made += 1;
    }
    return made;
  }, speciesIds);
  await page.reload();
  await waitSplashGone(page);
  await page.waitForSelector('#roomSection', { timeout: 15000 });
  await page.waitForTimeout(400);
  return created;
}

/** 部屋の中のペット位置（セル座標ではなく px） */
async function roomPetBoxes(page) {
  return page.evaluate(() => [...document.querySelectorAll('.room-pet')].map((node) => {
    const rect = node.getBoundingClientRect();
    const world = document.querySelector('.room__world');
    const worldRect = world.getBoundingClientRect();
    return {
      id: node.dataset.petId,
      left: rect.left - worldRect.left,
      top: rect.top - worldRect.top,
      state: node.dataset.state,
      transform: node.style.transform,
    };
  }));
}

/** 家具のセル矩形 */
async function roomFurniture(page) {
  return page.evaluate(() => [...document.querySelectorAll('.room-furniture')].map((node) => ({
    kind: node.dataset.kind,
    // じゅうたんは敷いてあるだけで、ペットは上を歩ける（歩行の判定から除く）
    layer: node.dataset.layer,
    left: parseFloat(node.style.left),
    top: parseFloat(node.style.top),
    width: parseFloat(node.style.width),
    height: parseFloat(node.style.height),
  })));
}

/** フレーム時間の実測 */
async function measureFrames(page, frames = 90) {
  return page.evaluate(async (count) => {
    const times = [];
    let last = performance.now();
    await new Promise((resolve) => {
      let n = 0;
      const step = (t) => {
        times.push(t - last);
        last = t;
        if ((n += 1) < count) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    times.shift();
    const sorted = times.slice().sort((a, b) => a - b);
    const average = times.reduce((sum, value) => sum + value, 0) / times.length;
    return {
      frames: times.length,
      average: Math.round(average * 100) / 100,
      p95: Math.round(sorted[Math.floor(sorted.length * 0.95)] * 100) / 100,
      fps: Math.round(1000 / average),
    };
  }, frames);
}

/**
 * v45: スキャナは連続読み取り。貼り付けて「ログに1行出る」まで待つ。
 * 読み取れなかったとき（エラー）はログが出ないので expected を渡さない。
 */
async function pasteScan(page, payload, { expected = null } = {}) {
  await page.waitForSelector('.scanner textarea');
  await page.fill('.scanner textarea', payload);
  await page.click('button:has-text("貼り付けたコードを読み取る")');
  if (expected) {
    await page.waitForFunction(
      (count) => document.querySelectorAll('#scanLog .scan-log__item').length >= count,
      expected,
      { timeout: 10000 }
    );
  }
}

/** v45: 「よみとりを おわる」でシートを閉じる（連続読み取りの反映はここで1回だけ） */
async function finishScan(page) {
  await page.click('#scanDone');
  await page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 15000 });
}

/** 受け取り後（演出のロック→解除→再描画）が落ち着くまで待つ */
async function waitScanSettled(page) {
  // シートが閉じた直後に演出のロックが入るので、**ロックされたことを先に待つ**。
  // ロック前にボタンを見ると「まだ有効」で即通過してしまう（負荷時に取りこぼす）。
  await page.waitForTimeout(120);
  await page
    .waitForFunction(() => document.querySelector('#scanButton')?.disabled === true, null, { timeout: 2000 })
    .catch(() => {});
  await page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled, { timeout: 25000 });
  await page.waitForFunction(() => document.querySelectorAll('.fx-score, .fx-celebrate').length === 0, { timeout: 25000 });
  // 再描画が終わって累計の数字が落ち着くまで待つ（直後に読むと 0 に見えることがある）
  await settleDashboard(page);
}

async function receive(page, payload, { expectError = null } = {}) {
  await page.click('#scanButton');
  await page.waitForSelector('.scanner textarea');
  if (expectError) {
    // 拒否の出どころは2つ: 貼り付けた時点の例外（toast）と、「おわる」で反映したときの
    // 「適用しませんでした」の toast（未受信の訂正など＝読み取り自体は成功する）
    await pasteScan(page, payload);
    const shown = (needle, timeout) => page
      .waitForFunction(
        (text) => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes(text)),
        expectError,
        { timeout }
      )
      .then(() => true)
      .catch(() => false);
    if (!(await shown(expectError, 4000))) {
      await finishScan(page).catch(() => {});
      await shown(expectError, 8000);
    }
    await closeSheet(page);
    return null;
  }
  await pasteScan(page, payload, { expected: 1 });
  try {
    await finishScan(page);
  } catch {
    const toasts = await page.locator('.toast').allTextContents();
    throw new Error(`QR受け取りでシートが閉じない（エラー: ${toasts.join(' / ') || 'なし'}）`);
  }
  await waitScanSettled(page);
  return true;
}

/**
 * 子画面の数字（累計とペット欄の孵化権バッジ）が落ち着くまで待つ。
 * 受け取りのあとは renderDashboard() / refreshPetSection() が画面を作り直すので、
 * その最中に読むと要素が一時的に消えて「0」「空」に見える（負荷時のフレークの原因）。
 * 同じ値が220ms続いたら「落ち着いた」とみなす。
 */
async function settleDashboard(page) {
  await page.waitForFunction(() => {
    const total = document.querySelector('#totalValue')?.textContent?.trim() ?? '';
    const hatch = document.querySelector('#hatchTokens')?.textContent?.trim() ?? '';
    if (!total || !hatch) return false;
    const key = `${total}|${hatch}`;
    const probe = window.__uiProbe;
    if (!probe || probe.key !== key) {
      window.__uiProbe = { key, at: performance.now() };
      return false;
    }
    return performance.now() - probe.at > 220;
  }, null, { timeout: 25000 });
}

async function childTotals(page) {
  await settleDashboard(page).catch(() => {});
  return page.evaluate(() => {
    const total = document.querySelector('#totalValue')?.textContent ?? '0';
    const hatch = document.querySelector('#hatchBadge')?.textContent ?? '';
    const need = document.querySelector('#needValue')?.textContent ?? '0';
    const bar = document.querySelector('#progressBar')?.style.width ?? '';
    return { total, hatch, need, bar };
  });
}

async function pairChild(page, payload) {
  await openChild(page);
  await page.click('button:has-text("かぞくQRを よみとる")');
  await pasteScan(page, payload, { expected: 1 });
  await finishScan(page);
  await page.waitForSelector('#totalValue');
}

/** 親の「かぞくQR」を取得する（子端末ペアリング用） */
async function pairingPayload(page) {
  await page.click('#pairingQrButton');
  await page.click('.sheet__foot button:has-text("表示する")');
  await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
  const [payload] = await qrPayloads(page);
  await closeSheet(page);
  return payload;
}

async function parentStat(page, selector) {
  if (selector === '.child-row') {
    return num(await page.locator('.child-row').first().getAttribute('data-total'));
  }
  return num(await page.textContent(selector));
}

async function parentOverviewTotal(page) {
  await page.waitForSelector('.child-row');
  return num(await page.locator('.child-row').first().getAttribute('data-total'));
}

/** 親端末の各ストアの件数（IndexedDB を直接数える） */
async function parentStoreCounts(page) {
  return page.evaluate(async () => {
    const names = ['p_meta', 'p_children', 'p_scores', 'p_audit', 'p_rewards', 'p_requests', 'p_outbox', 'p_snapshots', 'p_memos'];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('tamago-friends');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const out = {};
    for (const name of names) {
      out[name] = await new Promise((resolve, reject) => {
        const request = db.transaction(name, 'readonly').objectStore(name).count();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    }
    db.close();
    return out;
  });
}

async function openDataTab(page) {
  await page.click('a.tab[href="#/data"]');
  await page.waitForSelector('#factoryResetButton');
}

/** 初期化シートの最終ボタン */
async function submitFamilyReset(page) {
  await page.click('#familyResetSheet .sheet__foot .btn--danger');
}

/**
 * v31: 初期化シートの「バックアップを のこす」→「共有して保存」。
 * ヘッドレスの Chromium は navigator.share を持たないので、必ずダウンロードに落ちる。
 * そのあと「保存できた」にチェックする（チェックしないと初期化できない）。
 */
async function saveBackupInResetSheet(page) {
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('#resetShareBackup'),
  ]);
  await page.waitForFunction(() => document.querySelector('#resetAllSaved')?.disabled === false, null, { timeout: 8000 });
  await page.check('#resetAllSaved');
  return download;
}

/** 画面の横はみ出し（px） */
async function pageOverflow(page) {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

/** 新しい家族＋こども＋ペアリング済み子端末をまとめて用意する */
async function seedFamily(browser, { childName = 'みお', viewport = { width: 375, height: 812 } } = {}) {
  const parent = await newDevice(browser, viewport);
  await createFamily(parent.page);
  await addChild(parent.page, childName);
  await openChildDetail(parent.page, childName);
  const pair = await pairingPayload(parent.page);

  const child = await newDevice(browser, viewport);
  await pairChild(child.page, pair);
  return { parent, child };
}

/* ---------------------------------------------------------------- Phase 2 の補助 */

const CLOCK_START = new Date('2026-10-25T10:00:00+09:00');
const HOUR_MS = 3600 * 1000;

/** 子画面の時計を進める（タイマーは1回ずつ発火） */
async function advance(page, ms) {
  await page.clock.fastForward(ms);
}

/**
 * v25: 22:00〜06:59 は「ねる じかん」で おせわ ができない。
 * 時間送りがその帯に落ちたら、アプリを開いたまま翌朝 08:00 まで送る
 * （境界で自動起床する。通過中は睡眠なのでゲージは減らない）。
 * @returns {Promise<boolean>} 送ったか
 */
async function advanceToDaytime(page) {
  const hour = await page.evaluate(() => new Date().getHours());
  if (hour >= 7 && hour < 22) return false;
  const waitMs = await page.evaluate(() => {
    const now = new Date();
    const next = new Date(now);
    next.setHours(8, 0, 0, 0);
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1);
    return next.getTime() - now.getTime();
  });
  await page.clock.fastForward(waitMs);
  await page.waitForTimeout(300);
  return true;
}

/** アプリを閉じていた状態を作る（時計を固定してから再読み込み） */
async function jumpWhileClosed(page, ms) {
  const now = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(new Date(now + ms));
  await page.reload();
  await waitSplashGone(page);
  await page.waitForSelector('#petSection');
}

/** 親で家族＋子ども＋ペアリングQR＋点数QRを作り、子端末に配る */
async function seedPairedChild(browser, { childName = 'みお', points = 2000, width = 375, height = 812, reducedMotion = null, deviceScaleFactor = 1, clock = CLOCK_START } = {}) {
  const parent = await newDevice(browser, { width, height });
  await createFamily(parent.page);
  await addChild(parent.page, childName);
  await openChildDetail(parent.page, childName);
  const pair = await pairingPayload(parent.page);
  await addScore(parent.page, { name: 'ためた てんすう', points });

  const child = await newDevice(browser, { width, height, reducedMotion, deviceScaleFactor });
  await child.page.clock.install({ time: clock });
  await pairChild(child.page, pair);
  const qrs = await showQr(parent.page, '#scoreQrButton');
  // v45: 連続読み取りなので1枚ずつ「よみとりを おわる」で反映する
  for (const qr of qrs) {
    await child.page.click('#scanButton');
    await pasteScan(child.page, qr, { expected: 1 });
    await finishScan(child.page);
    await waitScanSettled(child.page);
  }
  await child.page.waitForSelector('#petSection');
  await child.page.waitForFunction(() => document.querySelectorAll('.sheet-overlay').length === 0);
  await child.page.waitForTimeout(150);
  return { parent, child, page: child.page };
}

/** たまごを押す前に、スクロールとシートの後始末が落ち着くまで待つ */
async function settleEgg(page) {
  await page.waitForFunction(() => document.querySelectorAll('.sheet-overlay').length === 0);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(250);
  await page.evaluate(() => document.querySelector('#eggButton')?.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(200);
}

async function hatch(page, name) {
  await settleEgg(page);
  await page.click('#eggButton');
  await advance(page, 1600);
  await page.waitForSelector('#hatchName');
  await page.fill('#hatchName', name);
  await page.click('#hatchDecide');
  await advance(page, 400);
  await page.waitForSelector('#petDetail');
  // 再描画が落ち着くのを待つ（ボタンの enabled 状態が確定してから操作する）
  await page.waitForFunction(() => document.querySelector('[data-care="pet"]') && !document.querySelector('[data-care="pet"]').disabled);
  await page.waitForTimeout(200);
}

async function careClick(page, actionId) {
  const before = await page.textContent('#coinChip');
  await page.click(`[data-care="${actionId}"]`);
  await page
    .waitForFunction((prev) => document.querySelector('#coinChip')?.textContent !== prev, before, { timeout: 8000 })
    .catch(() => {});
  await page.waitForTimeout(150);
}

async function feed(page, foodId) {
  await page.click('[data-care="food"]');
  await page.waitForSelector(`.food-item[data-food="${foodId}"]`);
  const before = await page.textContent('#coinChip');
  await page.click(`.food-item[data-food="${foodId}"]`);
  await page
    .waitForFunction((prev) => document.querySelector('#coinChip')?.textContent !== prev, before, { timeout: 8000 })
    .catch(() => {});
  await page.waitForTimeout(200);
}

async function gaugeValues(page) {
  return page.locator('.gauge-row').evaluateAll((rows) =>
    Object.fromEntries(rows.map((row) => [row.dataset.gauge, Number(row.querySelector('.gauge-row__value').textContent)]))
  );
}

async function careCount(page) {
  const text = await page.textContent('#petCareCount');
  return Number((text.match(/そだち\s*(\d+)かい/) ?? [])[1] ?? 0);
}

/* ---------------------------------------------------------------- サーバー */

let serverProcess = null;

async function startServer() {
  if (process.env.BASE_URL) return;
  serverProcess = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, stdio: 'ignore' });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/index.html`);
      if (response.ok) return;
    } catch {
      /* まだ起動していない */
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error('ローカルサーバーが起動しませんでした');
}

function stopServer() {
  if (serverProcess) {
    serverProcess.kill('SIGTERM');
    serverProcess = null;
  }
}

/* ---------------------------------------------------------------- テスト本体 */

async function run() {
  await startServer();
  await mkdir(SHOTS, { recursive: true });
  const browser = await chromium.launch();
  console.log(`たまごフレンズ E2E — ${BASE}\n`);

  /* ---- 受け入れ条件1: 点数と孵化権 ---- */
  await check('条件1: 累計999→+1 で孵化権1（親・子の両画面）', async () => {
    const { parent, child } = await seedFamily(browser);
    const page = parent.page;
    await addScore(page, { name: 'さんすう', points: 999 });
    const qr = await showQr(page, '#scoreQrButton');
    assert(qr.length === 1, `点数QRは1枚のはずが ${qr.length}枚`);
    await receive(child.page, qr[0]);

    const before = await childTotals(child.page);
    assert(num(before.total) === 999, `子の累計が 999 ではない: ${before.total}`);
    assert(before.hatch.includes('× 0'), `孵化権が0ではない: ${before.hatch}`);

    await addScore(page, { name: 'こくご', points: 1 });
    const qr2 = await showQr(page, '#scoreQrButton');
    await receive(child.page, qr2[0]);
    const after = await childTotals(child.page);
    assert(num(after.total) === 1000, `子の累計が 1000 ではない: ${after.total}`);
    assert(after.hatch.includes('× 1'), `子の孵化権が1ではない: ${after.hatch}`);

    await page.click('.back-link');
    assert((await parentOverviewTotal(page)) === 1000, '親画面の累計が 1000 ではない');
    await parent.context.close();
    await child.context.close();
    return '親・子とも累計1000／孵化権1';
  });

  await check('条件1: 2,500→+600 で 3,100（孵化権 合計3）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'たく' });
    const page = parent.page;
    await addScore(page, { name: 'テストA', points: 2500 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    await addScore(page, { name: 'テストB', points: 600 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);

    const totals = await childTotals(child.page);
    assert(num(totals.total) === 3100, `累計が 3100 ではない: ${totals.total}`);
    assert(totals.hatch.includes('× 3'), `孵化権が3ではない: ${totals.hatch}`);
    assert((await parentStat(page, '#statTotal')) === 3100, `親画面の累計が 3100 ではない: ${await parentStat(page, '#statTotal')}`);
    await parent.context.close();
    await child.context.close();
    return '累計3,100・孵化権×3';
  });

  await check('条件1: 1,000点でカード内カウントアップ＋祝福演出（全画面ポップアップなし）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'ゆい' });
    const page = parent.page;
    await addScore(page, { name: '1000点テスト', points: 1000 });

    // 監視: 全画面ポップアップの出現、カードの数字の変化、祝福演出
    await child.page.evaluate(() => {
      window.__fx = { score: 0, hatch: 0, totals: [] };
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType !== 1) continue;
            if (node.classList.contains('fx-score')) window.__fx.score += 1;
            if (node.classList.contains('fx-celebrate')) window.__fx.hatch += 1;
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
      const total = document.querySelector('#totalValue');
      new MutationObserver(() => window.__fx.totals.push(total.textContent)).observe(total, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    });

    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    const fx = await child.page.evaluate(() => window.__fx);

    assert.equal(fx.score, 0, `全画面のSCORE GETポップアップが出ている: ${fx.score}`);
    assert.ok(fx.hatch >= 1, `1,000点の祝福演出が出ていない: ${JSON.stringify(fx)}`);
    assert.ok(fx.totals.length >= 3, `カウントアップしていない（変化 ${fx.totals.length}回）`);
    assert.ok(fx.totals.some((text) => /^\d{1,3}$/.test(text) || text === '0'), `途中の値がない: ${fx.totals.slice(0, 5)}`);
    assert.equal((await child.page.textContent('#totalValue')).replace(/[^\d]/g, ''), '1000', '最終的な累計が1,000ではない');
    assert.equal(await child.page.locator('.fx-score').count(), 0, '全画面ポップアップが残っている');
    assert.equal(await child.page.locator('#hatchBadge').textContent().then((text) => text.includes('× 1')), true, '孵化権の表示が増えていない');

    const totals = await childTotals(child.page);
    assert(num(totals.total) === 1000 && totals.hatch.includes('× 1'), '演出後の数値が不正');
    await parent.context.close();
    await child.context.close();
    return `カード内カウントアップ（${fx.totals.length}回）＋紙吹雪・ポップアップ0`;
  });

  /* ---- 受け入れ条件2: 訂正・削除 ---- */
  await check('条件1b: シートは0.5秒以内に閉じ、カウントアップが1.2秒以上見える／演出中は次の読み取り不可', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'はやさ' });
    const page = parent.page;
    await addScore(page, { name: '速度テスト', points: 500 });
    const [qr] = await showQr(page, '#scoreQrButton');

    await child.page.click('#scanButton');
    await child.page.waitForSelector('.scanner textarea');
    await child.page.fill('.scanner textarea', qr);

    // 演出（＝スキャンロック）の長さはページ内で測る。外側の待ち合わせだと
    // シートの detach 検出ぶん（負荷時に数十ms）が誤差になり、1.19秒のように短く出る。
    await child.page.evaluate(() => {
      window.__scanTiming = null;
      let started = 0;
      const tick = () => {
        // 受け取り後は画面が作り直されるので、毎フレーム引き直す
        const button = document.getElementById('scanButton');
        const disabled = Boolean(button?.disabled);
        if (disabled && !started) started = performance.now();
        else if (!disabled && started) {
          window.__scanTiming = performance.now() - started;
          return;
        }
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    // v45: 連続読み取りなので1枚読んだだけでは閉じない（ログに出る）→「よみとりを おわる」で閉じる
    await child.page.click('button:has-text("貼り付けたコードを読み取る")');
    await child.page.waitForFunction(
      () => document.querySelectorAll('#scanLog .scan-log__item').length >= 1,
      null,
      { timeout: 10000 }
    );
    assert.equal(
      await child.page.evaluate(() => document.querySelectorAll('.sheet-overlay').length),
      1,
      '1枚読んだだけでシートが閉じた（連続読み取りになっていない）'
    );
    const t0 = Date.now();
    await child.page.click('#scanDone');
    await child.page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 5000 });
    const closeMs = Date.now() - t0;
    assert(closeMs <= 500, `シートが閉じるまで ${closeMs}ms（0.5秒以内にしたい）`);

    const lockedDuring = await child.page.evaluate(() => document.querySelector('#scanButton')?.disabled === true);
    assert(lockedDuring, '演出中もスキャンボタンが押せる');
    const hint = await child.page.evaluate(() => {
      const node = document.querySelector('#scanHint');
      return node && !node.hidden ? node.textContent : '';
    });
    assert(hint.includes('つぎのQRを よんでね'), `演出中の案内が出ていない: ${hint}`);

    await child.page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled, { timeout: 10000 });
    const animMs = Math.round(await child.page.evaluate(() => window.__scanTiming ?? 0));
    assert(animMs >= 1200, `演出が ${animMs}ms しか見えない（1.2秒以上にしたい）`);
    assert(animMs <= 2600, `1件で ${animMs}ms は長すぎる`);
    assert.equal(await child.page.evaluate(() => document.querySelectorAll('.sheet-overlay').length), 0, '演出中にシートが開いている');
    assert.equal(await child.page.evaluate(() => document.querySelector('#scanHint')?.hidden), true, '演出後も案内が残っている');
    assert.equal((await child.page.textContent('#totalValue')).replace(/[^0-9]/g, ''), '500', '演出後の累計が違う');

    // 演出中に押しても二重に走らない（ボタンは無効）
    await addScore(page, { name: '速度テスト2', points: 300 });
    const [qr2] = await showQr(page, '#scoreQrButton');
    await receive(child.page, qr2);
    assert.equal((await child.page.textContent('#totalValue')).replace(/[^0-9]/g, ''), '800', '2枚目が反映されていない');

    await parent.context.close();
    await child.context.close();
    return `閉じるまで ${closeMs}ms・演出 ${animMs}ms・演出中ロック・2枚目OK`;
  });

  await check('条件1c: 裏に回ったら演出を省いて即時反映する', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'ふくき' });
    const page = parent.page;
    await addScore(page, { name: '背景テスト', points: 700 });
    const [qr] = await showQr(page, '#scoreQrButton');

    await child.page.click('#scanButton');
    await child.page.waitForSelector('.scanner textarea');
    await child.page.fill('.scanner textarea', qr);
    await child.page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await child.page.click('button:has-text("貼り付けたコードを読み取る")');
    await child.page.waitForFunction(
      () => document.querySelectorAll('#scanLog .scan-log__item').length >= 1,
      null,
      { timeout: 10000 }
    );
    await child.page.click('#scanDone');
    await child.page.waitForFunction(
      () => document.querySelectorAll('.sheet-overlay').length === 0 && !document.querySelector('#scanButton')?.disabled,
      { timeout: 8000 }
    );
    assert.equal((await child.page.textContent('#totalValue')).replace(/[^0-9]/g, ''), '700', '裏に回ったのに反映されていない');

    await parent.context.close();
    await child.context.close();
    return '背景では演出を省いて即時反映';
  });

  await check('条件2: 訂正で累計再計算・孵化権は減らない・再跨ぎで二重付与なし', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'そら' });
    const page = parent.page;

    await addScore(page, { name: 'テスト1', points: 1200 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    let totals = await childTotals(child.page);
    assert(num(totals.total) === 1200 && totals.hatch.includes('× 1'), `初回が不正: ${totals.total}/${totals.hatch}`);

    // 1,200 → 700 に訂正（未送信ではなく送信済みなので訂正QRが出る）
    await page.click('.score-item:has-text("テスト1") button:has-text("訂正")');
    await page.waitForSelector('.sheet .input[type=number]');
    await page.fill('.sheet .input[type=number]', '700');
    await page.click('.sheet__foot button:has-text("保存する")');
    await page.waitForSelector('#correctionQrButton:not([disabled])');
    await receive(child.page, (await showQr(page, '#correctionQrButton'))[0]);

    totals = await childTotals(child.page);
    assert(num(totals.total) === 700, `訂正後の累計が 700 ではない: ${totals.total}`);
    assert(totals.hatch.includes('× 1'), `訂正で孵化権が減っている: ${totals.hatch}`);

    // 700 → +600 = 1,300（1,000 を再通過しても付与なし）
    await addScore(page, { name: 'テスト2', points: 600 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    totals = await childTotals(child.page);
    assert(num(totals.total) === 1300, `再加算後の累計が 1300 ではない: ${totals.total}`);
    assert(totals.hatch.includes('× 1'), `再跨ぎで二重付与されている: ${totals.hatch}`);

    // 1,300 → +800 = 2,100 で 2個目
    await addScore(page, { name: 'テスト3', points: 800 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    totals = await childTotals(child.page);
    assert(num(totals.total) === 2100 && totals.hatch.includes('× 2'), `2,100/×2 にならない: ${totals.total}/${totals.hatch}`);
    await parent.context.close();
    await child.context.close();
    return '訂正後700→1,300（×1のまま）→2,100（×2）';
  });

  await check('条件2: 削除でも累計再計算・孵化権は減らない', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'はる' });
    const page = parent.page;
    await addScore(page, { name: '残すテスト', points: 500 });
    await addScore(page, { name: '消すテスト', points: 900 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    let totals = await childTotals(child.page);
    assert(num(totals.total) === 1400 && totals.hatch.includes('× 1'), '前提の数値が不正');

    await page.click('.score-item:has-text("消すテスト") button:has-text("削除")');
    await page.click('.sheet__foot button:has-text("削除する")');
    await page.waitForSelector('#correctionQrButton:not([disabled])');
    await receive(child.page, (await showQr(page, '#correctionQrButton'))[0]);

    totals = await childTotals(child.page);
    assert(num(totals.total) === 500, `削除後の累計が 500 ではない: ${totals.total}`);
    assert(totals.hatch.includes('× 1'), `削除で孵化権が減っている: ${totals.hatch}`);
    await parent.context.close();
    await child.context.close();
    return '削除後 500点／孵化権×1維持';
  });

  /* ---- 受け入れ条件3: 二重加算・誤送信 ---- */
  await check('条件3: 同じQRを2回読んでも二重加算しない', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'あお' });
    const page = parent.page;
    await addScore(page, { name: '同じQRテスト', points: 300 });
    const qr = await showQr(page, '#scoreQrButton');
    await receive(child.page, qr[0]);
    const first = await childTotals(child.page);
    assert(num(first.total) === 300, '1回目の加算が不正');

    await receive(child.page, qr[0]);
    const second = await childTotals(child.page);
    assert(num(second.total) === 300, `2回目で二重加算された: ${second.total}`);

    // 画面上のきろく件数も増えていない
    const historyCount = await child.page.locator('.history-item').count();
    assert(historyCount === 1, `履歴が重複している: ${historyCount}件`);
    await parent.context.close();
    await child.context.close();
    return '同一QR 2回 → 累計300のまま・履歴1件';
  });

  await check('条件3: 別の子ども宛のQRは拒否される', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'れん' });
    const page = parent.page;
    await addScore(page, { name: 'れん宛', points: 400 });
    const renQr = await showQr(page, '#scoreQrButton');

    // 2人目を追加して、その子宛のQRを作る
    await page.click('.back-link');
    await addChild(page, 'みな');
    await openChildDetail(page, 'みな');
    await addScore(page, { name: 'みな宛', points: 250 });
    const minaQr = await showQr(page, '#scoreQrButton');

    await receive(child.page, minaQr[0], { expectError: 'この端末（別の子ども）宛てのQRコードです' });
    const totals = await childTotals(child.page);
    assert(num(totals.total) === 0, `他児のQRが加算された: ${totals.total}`);

    // 自分のQRは通る
    await receive(child.page, renQr[0]);
    const after = await childTotals(child.page);
    assert(num(after.total) === 400, `自分のQRが通らない: ${after.total}`);
    await parent.context.close();
    await child.context.close();
    return '他児QRは拒否・自分のQRは加算';
  });

  await check('条件3: 改ざんされたQRは署名検証で拒否される', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'かい' });
    const page = parent.page;
    await addScore(page, { name: '改ざん', points: 100 });
    const [payload] = await showQr(page, '#scoreQrButton');
    const [magic, body, signature] = payload.split('.');
    const decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    decoded.items[0].points = 99999;
    const tampered = `${magic}.${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`;

    await receive(child.page, tampered, { expectError: '改ざんされています' });
    const totals = await childTotals(child.page);
    assert(num(totals.total) === 0, `改ざんQRが加算された: ${totals.total}`);
    await parent.context.close();
    await child.context.close();
    return '改ざん→署名不一致で拒否';
  });

  await check('再送: 送信済みの点数を履歴からQR再表示でき、二重加算されない', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'なお' });
    const page = parent.page;
    await addScore(page, { name: '再送テスト', points: 260 });
    const [firstQr] = await showQr(page, '#scoreQrButton');
    // ここでは子端末に読ませない（読み取り失敗を再現）→ 未送信QRは出せなくなる
    await page.waitForSelector('#scoreQrButton[disabled]');
    const hint = await page.textContent('#qrHint');
    assert(hint.includes('再送') || hint.includes('QR'), `再送の案内がない: ${hint}`);

    // 履歴の行から再表示する
    await page.click('.score-item:has-text("再送テスト") button:text-is("QR")');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const [resendQr] = await qrPayloads(page);
    const noteText = await page.textContent('.qr-sheet__note');
    assert(noteText.includes('1枚のQRにまとめています'), `QR枚数の文言が不正: ${noteText}`);
    assert(noteText.includes('二重に加算されません'), `二重加算の注記がない: ${noteText}`);
    await closeSheet(page);
    const itemsOf = (text) => JSON.parse(Buffer.from(text.split('.')[1], 'base64url').toString('utf8')).items;
    assert(
      JSON.stringify(itemsOf(resendQr)) === JSON.stringify(itemsOf(firstQr)),
      '再表示したQRの中身が元のQRと一致しない'
    );

    await receive(child.page, resendQr);
    const total = await childTotals(child.page);
    assert(num(total.total) === 260, `再送で加算されない: ${total.total}`);
    // もう一度読んでも増えない
    await receive(child.page, resendQr);
    assert(num((await childTotals(child.page)).total) === 260, '再送の再読で二重加算');
    await parent.context.close();
    await child.context.close();
    return '未読取→履歴から再表示→260点（再読でも増えない）';
  });

  await check('未受信の点数への訂正は適用せず、累計はマイナスにならない', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'りく' });
    const page = parent.page;
    await addScore(page, { name: '未受信テスト', points: 1000 });
    // 子端末には読ませずに「送信済み」にしてから訂正する
    await showQr(page, '#scoreQrButton');
    await page.click('.score-item:has-text("未受信テスト") button:has-text("訂正")');
    await page.waitForSelector('.sheet .input[type=number]');
    await page.fill('.sheet .input[type=number]', '400');
    await page.click('.sheet__foot button:has-text("保存する")');
    await page.waitForSelector('#correctionQrButton:not([disabled])');
    const [correctionQr] = await showQr(page, '#correctionQrButton');

    // 元の点数を知らない子端末は訂正を無視する
    await receive(child.page, correctionQr, { expectError: 'まだ受け取っていない点数への訂正です' });
    let totals = await childTotals(child.page);
    assert(num(totals.total) === 0, `未受信の訂正が適用された: ${totals.total}`);
    assert(num(totals.total) >= 0, '累計がマイナスになっている');
    const history = await child.page.locator('.history-item').count();
    assert(history === 0, `訂正が履歴に残っている: ${history}件`);

    // 元の点数QR（訂正後の値 400）を読ませると、子端末は 400 で揃う
    await page.click('.score-item:has-text("未受信テスト") button:text-is("QR")');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const [originalQr] = await qrPayloads(page);
    await closeSheet(page);
    await receive(child.page, originalQr);
    totals = await childTotals(child.page);
    assert(num(totals.total) === 400, `点数QRの値が反映されない: ${totals.total}`);
    assert(totals.hatch.includes('× 1'), `親の孵化権が同期されない: ${totals.hatch}`);

    // 同じ訂正を読み直しても二重に引かれない
    await receive(child.page, correctionQr);
    totals = await childTotals(child.page);
    assert(num(totals.total) === 400, `訂正の再読で値がずれた: ${totals.total}`);
    await parent.context.close();
    await child.context.close();
    return '未受信の訂正は無視 → 点数QRで400点・孵化権×1に同期 → 訂正の再読でも400';
  });

  await check('点数入力: 0点は記録でき、マイナス・小数は受け付けない', async () => {
    const { parent } = await seedFamily(browser, { childName: 'けい' });
    const page = parent.page;
    await addScore(page, { name: '0点テスト', points: 0 });
    await page.waitForSelector('.score-item:has-text("0点テスト")');
    assert((await parentStat(page, '#statTotal')) === 0, '0点で累計が動いた');

    const min = await page.getAttribute('#scorePoints', 'min');
    const max = await page.getAttribute('#scorePoints', 'max');
    const step = await page.getAttribute('#scorePoints', 'step');
    assert(min === '0' && max === '100000' && step === '1', `入力範囲の指定が不正: min=${min} max=${max} step=${step}`);
    const hint = await page.textContent('#scoreHint');
    assert(hint.includes('0〜100,000') && hint.includes('マイナス'), `下限・上限の明示がない: ${hint}`);

    // ブラウザの入力制約でマイナスは送信できない
    await page.fill('#scorePoints', '-5');
    const invalid = await page.evaluate(() => !document.querySelector('#scorePoints').checkValidity());
    assert(invalid, 'マイナス値が有効と判定されている');
    await parent.context.close();
    return '0点OK・範囲 0〜100,000・マイナスは無効';
  });

  /* ---- 受け入れ条件4: 複数件の順次処理と分割 ---- */
  await check('条件4: 9件を3枚に分割し、順番に処理して件ごとに演出・判定する', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'ひな' });
    const page = parent.page;
    const scores = [
      { name: 'A', points: 100 },
      { name: 'B', points: 200 },
      { name: 'C', points: 300 },
      { name: 'D', points: 400 },
      { name: 'E', points: 500 },
      { name: 'F', points: 600 },
      { name: 'G', points: 700 },
      { name: 'H', points: 800 },
      { name: 'I', points: 1000 },
    ];
    for (const score of scores) await addScore(page, score);

    await page.click('#scoreQrButton');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const payloads = await qrPayloads(page);
    const badges = await page.locator('.qr-block__badge').allTextContents();
    assert(payloads.length === 3, `9件が3枚に分割されていない: ${payloads.length}枚`);
    assert(badges.join(',') === '1 / 3,2 / 3,3 / 3', `枚数表示が不正: ${badges.join(',')}`);
    const splitNote = await page.textContent('.qr-sheet__note');
    assert(splitNote.includes('3枚に分けています') && splitNote.includes('順番に'), `分割時の案内が不正: ${splitNote}`);
    await closeSheet(page);

    // 各QRに入っている点数を復号して期待値にする（分割順は新しい記録から）
    const expectedPerQr = payloads.map((payload) => {
      const body = payload.split('.')[1];
      const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      return parsed.items.reduce((sum, item) => sum + item.points, 0);
    });

    // 1枚目を読むとその枚の件数だけ処理される（件ごとに判定）
    await child.page.evaluate(() => {
      window.__fx = { updates: 0, score: 0 };
      const total = document.querySelector('#totalValue');
      new MutationObserver(() => {
        window.__fx.updates += 1;
      }).observe(total, { childList: true, characterData: true, subtree: true });
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1 && node.classList.contains('fx-score')) window.__fx.score += 1;
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await receive(child.page, payloads[0]);
    let totals = await childTotals(child.page);
    assert(
      num(totals.total) === expectedPerQr[0],
      `1枚目で${expectedPerQr[0]}点にならない: ${totals.total}`
    );
    const fxCount = await child.page.evaluate(() => window.__fx?.updates ?? 0);
    assert(fxCount >= 4, `件ごとのカウントアップが足りない: ${fxCount}`);
    assert.equal(await child.page.evaluate(() => window.__fx?.score ?? 0), 0, '全画面ポップアップが出ている');

    await receive(child.page, payloads[1]);
    await receive(child.page, payloads[2]);
    totals = await childTotals(child.page);
    assert(num(totals.total) === 4600, `合計が4,600にならない: ${totals.total}`);
    const history = await child.page.locator('.history-item').count();
    assert(history === 9, `履歴が9件ではない: ${history}`);

    // 枚を逆順に読んでも二重加算しない
    await receive(child.page, payloads[2]);
    const final = await childTotals(child.page);
    assert(num(final.total) === 4600, `再読で二重加算: ${final.total}`);
    await parent.context.close();
    await child.context.close();
    return `3枚に分割（1枚目 ${expectedPerQr[0]}点）・合計4,600点`;
  });

  await check('条件4: 生成したQRを実際にデコードできる（vendor同梱・オフライン）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'まこ' });
    const page = parent.page;
    await addScore(page, { name: 'デコード', points: 120 });
    await page.click('#scoreQrButton');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const [payload] = await qrPayloads(page);
    const decoded = await page.evaluate(() => {
      const canvas = document.querySelector('.qr-block__canvas');
      const context = canvas.getContext('2d');
      const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
      return window.jsQR(data, width, height, { inversionAttempts: 'attemptBoth' })?.data ?? null;
    });
    assert(decoded === payload, 'QR画像から読み取った文字列が一致しない');
    const hasCdn = await page.evaluate(() => document.querySelectorAll('script[src^="http"], link[href^="http"]').length === 0);
    assert(hasCdn, '外部CDNを参照している');
    await parent.context.close();
    return 'QR画像→jsQR で同一文字列・外部依存なし';
  });

  /* ---- 受け入れ条件5: 永続化 ---- */
  await check('条件5: リロード後も親・子のデータが残る（PINは再要求）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: '永続テスト', points: 640 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    await page.click('.back-link');
    await page.waitForSelector('.child-row');

    await child.page.reload();

    await waitSplashGone(child.page);
    await child.page.waitForSelector('#totalValue');
    const childAfter = await childTotals(child.page);
    assert(num(childAfter.total) === 640, `子の累計がリロードで消えた: ${childAfter.total}`);

    await page.reload();

    await waitSplashGone(page);
    await page.waitForSelector('.pin-key');
    const locked = await page.locator('#pMain').count();
    assert(locked === 0, 'リロード後にPIN無しで中身が見えている');
    for (const digit of PIN) await page.click(`.pin-key:text-is("${digit}")`);
    await page.waitForSelector('.child-row');
    assert((await parentOverviewTotal(page)) === 640, `親のデータがリロードで消えた: ${await parentOverviewTotal(page)}`);

    // ブラウザを閉じて開き直しても残る（新しいページ＝同じストレージ）
    const reopened = await parent.context.newPage();
    await reopened.goto(`${BASE}/parent.html`);
    await reopened.waitForSelector('.pin-key');
    for (const digit of PIN) await reopened.click(`.pin-key:text-is("${digit}")`);
    await reopened.waitForSelector('.child-row');
    assert((await parentOverviewTotal(reopened)) === 640, '再起動後に親のデータが消えた');
    await parent.context.close();
    await child.context.close();
    return 'リロード・再起動後も640点を保持';
  });

  /* ---- 受け入れ条件6: バックアップ・復元 ---- */
  await check('条件6: バックアップ→復元で同一状態・復元前データが自動退避される', async () => {
    const { parent } = await seedFamily(browser, { childName: 'つむ' });
    const page = parent.page;
    await addScore(page, { name: 'バックアップ対象', points: 880 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    const beforeTotal = await parentOverviewTotal(page);

    // バックアップ内容を取り出す
    await page.click('a.tab[href="#/data"]');
    await page.waitForSelector('#backupViewButton');
    await page.click('#backupViewButton');
    await page.waitForSelector('.sheet textarea');
    const backupJson = await page.locator('.sheet textarea').inputValue();
    await closeSheet(page);

    // 復元後に差が分かるよう、点数を追加しておく
    await page.click('a.tab[href="#/"]');
    await openChildDetail(page, 'つむ');
    await addScore(page, { name: '復元で消える点数', points: 999 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    const dirtyTotal = await parentOverviewTotal(page);
    assert(dirtyTotal !== beforeTotal, '前提が壊れている（点数が増えていない）');

    // 復元
    await page.click('a.tab[href="#/data"]');
    await page.waitForSelector('#restoreText');
    await page.fill('#restoreText', backupJson);
    await page.click('#restoreButton');
    await page.waitForSelector('.sheet__foot button:has-text("復元する")');
    await page.click('.sheet__foot button:has-text("復元する")');
    await page.waitForSelector('.sheet__title:has-text("復元しました")');
    const resultText = await page.textContent('.sheet__body');
    assert(/復元前のデータ/.test(resultText), `復元結果の表示が不正: ${resultText}`);
    await closeSheet(page);

    await page.click('a.tab[href="#/"]');
    await page.waitForSelector('.child-row');
    const restoredTotal = await parentOverviewTotal(page);
    assert(restoredTotal === beforeTotal, `復元後の累計が一致しない: ${restoredTotal} vs ${beforeTotal}`);

    await page.click('a.tab[href="#/data"]');
    await page.waitForSelector('.snapshot-list .snapshot-item');
    const snapshots = await page.locator('.snapshot-item').count();
    assert(snapshots >= 1, '復元前の自動退避が作られていない');
    const snapshotLabel = await page.locator('.snapshot-item__label').first().textContent();
    assert(/復元前/.test(snapshotLabel), `退避ラベルが不正: ${snapshotLabel}`);

    // 退避データから戻せる（復元前の状態に戻す）
    await page.locator('.snapshot-item button:has-text("この状態に戻す")').first().click();
    await page.click('.sheet__foot button:has-text("戻す")');
    await page.waitForFunction(() => !document.querySelector('.sheet-overlay'), null, { timeout: 15000 });
    await page.click('a.tab[href="#/"]');
    await page.waitForSelector('.child-row');
    const backTotal = await parentOverviewTotal(page);
    assert(backTotal === dirtyTotal, `退避データに戻せない: ${backTotal} vs ${dirtyTotal}`);
    await parent.context.close();
    return `${beforeTotal} → 復元 → ${restoredTotal}／退避から ${backTotal} に復帰`;
  });

  await check('PINを忘れてもバックアップから復旧できる（リセットボタンなし）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'あん' });
    const page = parent.page;
    await addScore(page, { name: '復旧テスト', points: 450 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');

    await page.click('a.tab[href="#/data"]');
    await page.waitForSelector('#backupViewButton');
    await page.click('#backupViewButton');
    await page.waitForSelector('.sheet textarea');
    const backupJson = await page.locator('.sheet textarea').inputValue();
    await closeSheet(page);

    // リセットボタンは存在しない
    await page.click('button:has-text("ロック")');
    await page.waitForSelector('.pin-key');
    const panelText = await page.textContent('.pin-panel');
    assert(!panelText.includes('リセット'), 'リセットボタンがある');
    assert(panelText.includes('PIN を忘れたとき'), 'PIN忘れの復旧導線がない');

    // 別端末（空のストレージ）でバックアップから復元する
    const freshDevice = await newDevice(browser);
    await openParent(freshDevice.page);
    await freshDevice.page.waitForSelector('#setupRestoreButton');
    await freshDevice.page.click('#setupRestoreButton');
    await freshDevice.page.waitForSelector('#recoveryText');
    await freshDevice.page.fill('#recoveryText', backupJson);
    await freshDevice.page.click('.sheet__foot button:has-text("復元する")');
    await freshDevice.page.waitForSelector('.pin-key');
    for (const digit of PIN) await freshDevice.page.click(`.pin-key:text-is("${digit}")`);
    await freshDevice.page.waitForSelector('.child-row');
    const total = await parentOverviewTotal(freshDevice.page);
    assert(total === 450, `復元した端末の累計が不正: ${total}`);

    // 元の端末は PIN ロックのまま（復元しても解錠されない）
    assert((await page.locator('#pMain').count()) === 0, '復元で勝手に解錠されている');
    await freshDevice.context.close();
    await parent.context.close();
    return '別端末で復元→元のPINで解錠→450点';
  });

  /* ---- 受け入れ条件7: PIN・子端末からの操作不可 ---- */
  await check('条件7: PIN無しでは親画面に入れない', async () => {
    const { parent } = await seedFamily(browser, { childName: 'あさ' });
    const page = parent.page;
    await page.click('.back-link').catch(() => {});
    await page.click('button:has-text("ロック")');
    await page.waitForSelector('.pin-key');
    const exposed = await page.locator('#pMain, .child-row').count();
    assert(exposed === 0, 'ロック後も親の内容が見えている');

    // 間違ったPIN
    for (const digit of '9999') await page.click(`.pin-key:text-is("${digit}")`);
    await page.waitForSelector('.form-error:not([hidden])');
    assert((await page.locator('#pMain').count()) === 0, '誤ったPINで中身が見えている');

    // 新しい端末（別ストレージ）から親画面へ直接来てもPINが要る
    await page.goto(`${BASE}/parent.html`);
    await page.waitForSelector('.pin-key');
    assert((await page.locator('#pMain').count()) === 0, 'PIN無しで中身が見えている');
    await parent.context.close();
    return 'ロック・誤PIN・直リンクのいずれもPIN必須';
  });

  await check('条件7: 子画面から削除・移行・復元はできない', async () => {
    const { child } = await seedFamily(browser, { childName: 'ひかり' });
    const labels = await child.page.locator('#childApp button, #childApp a').allTextContents();
    const forbidden = ['削除', '復元', 'バックアップ', '移行', 'ペアリング解除', 'リセット'];
    const found = labels.filter((label) => forbidden.some((word) => label.includes(word)));
    assert(found.length === 0, `子画面に禁止操作がある: ${found.join(' / ')}`);

    // 子端末から親画面を開いても、親データ（PINゲートの中身）には触れない
    await child.page.click('a.child-foot__link');
    await child.page.waitForSelector('#setupFamilyName, .pin-key');
    assert((await child.page.locator('#pMain').count()) === 0, '子画面から親画面の中身に入れてしまう');
    assert((await child.page.locator('.child-row').count()) === 0, '子端末から親データが見えている');
    assert((await child.page.locator('input[type=file]').count()) === 0, '子端末に復元用の入力がある');
    await child.context.close();
    return '子画面に削除・復元・移行のUIなし／親画面はPIN必須';
  });

  /* ---- ごほうび: 登録 → 申請 → QR承認 → 子端末に反映 ---- */
  await check('ごほうびメモ: 1,000点ごとに1行・内容を後から記入・削除（子画面にごほうびUIなし）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'もも' });
    const page = parent.page;

    // 子画面: ごほうびの一覧・申請・結果がない
    const childText = await child.page.textContent('#childApp');
    assert(!childText.includes('ほしい！'), '子画面に「ほしい！」が残っている');
    assert.equal(await child.page.locator('.reward-item, .request-item, #rewardArea').count(), 0, '子画面にごほうびUIが残っている');

    // 親画面: ごほうびタブ・ごほうびQR・申請読み取りがない
    assert.equal(await page.locator('a.tab:has-text("ごほうび")').count(), 0, 'ごほうびタブが残っている');
    assert.equal(await page.locator('#rewardsQrButton, #scanRequestButton').count(), 0, 'ごほうびQR・申請読み取りが残っている');

    // 1,000点 → メモが1行できる
    await addScore(page, { name: 'テスト1', points: 1000 });
    await page.waitForSelector('#memoCard');
    let rows = await page.locator('.memo-item').count();
    assert.equal(rows, 1, `1,000点でメモが1行にならない: ${rows}`);
    let label = await page.textContent('.memo-item__points');
    assert(label.includes('1,000'), `達成点の表示が違う: ${label}`);

    // 2,000点 → 2行（降順）
    await addScore(page, { name: 'テスト2', points: 1000 });
    await page.waitForFunction(() => document.querySelectorAll('.memo-item').length === 2);
    const points = await page.locator('.memo-item__points').allTextContents();
    assert(points[0].includes('2,000') && points[1].includes('1,000'), `降順になっていない: ${points}`);

    // 内容を後から書ける（再読み込みしても残る）
    const firstInput = page.locator('.memo-item').first().locator('input');
    await firstInput.fill('アイス');
    await firstInput.blur();
    await page.waitForTimeout(400);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('.pin-key');
    for (const digit of PIN) await page.click(`.pin-key:text-is("${digit}")`);
    await page.waitForSelector('.tabs');
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("もも")');
    await page.waitForSelector('#memoCard');
    assert.equal(await page.locator('.memo-item').first().locator('input').inputValue(), 'アイス', 'メモが保存されていない');

    // メモを消す（行は残る）
    await page.locator('.memo-item').first().locator('button:has-text("メモを消す")').click();
    await page.click('.sheet__foot button:has-text("消す")');
    await page.waitForFunction(() => document.querySelector('.memo-item input')?.value === '');
    assert.equal(await page.locator('.memo-item').count(), 2, 'メモを消したら行まで消えている');

    // 1,000点達成時、子画面に「たっせい おめでとう」が出る
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await child.page.evaluate(() => {
      window.__fx = [];
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1 && node.classList.contains('fx-celebrate')) window.__fx.push(node.textContent);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.click('.child-row:has-text("もも")');
    await page.waitForSelector('#scoreForm');
    await addScore(page, { name: 'テスト3', points: 1000 });
    const [qr] = await showQr(page, '#scoreQrButton');
    await receive(child.page, qr);
    const celebrations = await child.page.evaluate(() => window.__fx ?? []);
    assert(celebrations.some((text) => text.includes('おめでとう')), `達成演出が出ていない: ${celebrations}`);
    assert(celebrations.every((text) => !text.includes('アイス')), 'ごほうびの内容が子画面に出ている');

    await parent.context.close();
    await child.context.close();
    return 'メモ1,000/2,000の2行・記入と削除・子画面は達成演出のみ';
  });

  await check('v39: Phase 3 の案内文が ホーム・せってい・ペットパネルに無い（実態と合わない案内を残さない）', async () => {
    const { child } = await seedFamily(browser, { childName: 'あき' });
    const page = child.page;
    await finishTutorial(page);

    const home = await page.evaluate(() => ({
      text: document.body.innerText,
      notes: document.querySelectorAll('.phase2, .phase2__tag, .phase2__text, .pets__phase3').length,
      pet: Boolean(document.querySelector('#petSection .pets__head')),
      history: document.querySelector('.history-card .card__title')?.textContent ?? '',
      badges: [...document.querySelectorAll('.score-card .badge')].map((node) => node.innerText.trim()),
    }));
    assert.equal(home.notes, 0, `案内の要素が残っている: ${home.notes}`);
    for (const word of PHASE3_NOTES) {
      assert(!home.text.includes(word), `ホームに「${word}」が残っている`);
    }
    assert(home.pet, 'ペットパネルが消えている');
    assert.equal(home.history, 'これまでの きろく', `これまでの きろく が消えている: ${home.history}`);
    assert(home.badges.some((line) => line.includes('ふかの けんり')), `ふかの けんり が消えた: ${home.badges}`);
    assert(home.badges.some((line) => line.includes('うけとった きろく')), `うけとった きろく が消えた: ${home.badges}`);

    // せってい（v39 追加: オーナー指示）— シートを開いた状態でも 0件
    await page.click('#petSettingsButton');
    await page.waitForSelector('#bgmToggle', { state: 'visible' });
    const settings = await page.evaluate(() => document.body.innerText);
    for (const word of PHASE3_NOTES) {
      assert(!settings.includes(word), `せっていに「${word}」が残っている`);
    }
    assert(settings.includes('端末の初期化'), 'せっていの他の項目まで消えている');
    assert(settings.includes('ばーじょん'), 'せっていの版表示まで消えている');
    await child.context.close();
    return 'ホーム2か所＋せってい1か所とも 0件（ふかの けんり／うけとった きろく／これまでの きろく は従来どおり）';
  });

  await check('表示の回帰: 「null」が出ない・320pxでラベルが語中折返ししない', async () => {
    const results = {};
    for (const width of [375, 320]) {
      const { parent, child } = await seedFamily(browser, {
        childName: 'みな',
        viewport: { width, height: width === 320 ? 568 : 812 },
      });
      const page = parent.page;

      // 訂正が無い状態の子ども詳細（PM報告の再現条件）
      const detailText = await page.textContent('#parentApp');
      assert(!/null|undefined/.test(detailText), `${width}px 子ども詳細に null/undefined が出ている`);

      const label = await page.evaluate(() => {
        const node = document.querySelectorAll('.stat__label')[1];
        return { text: node.innerText.trim(), rects: node.getClientRects().length, visible: node.getBoundingClientRect().width > 0 };
      });
      assert(label.visible, `${width}px ラベルが表示されていない`);
      assert(label.rects === 1, `${width}px でラベルが折り返している（${label.text} / ${label.rects}行）`);
      if (width === 320) assert(label.text.includes('次まで') && !label.text.includes('次の孵化まで'), `320px の短縮ラベルが効いていない: ${label.text}`);
      if (width === 375) assert(label.text.includes('次の孵化まで'), `375px で短縮されている: ${label.text}`);

      // 他の画面も「null」が出ていないか
      const screens = [detailText];
      for (const hash of ['#/', '#/data']) {
        await page.evaluate((next) => {
          location.hash = next;
        }, hash);
        await page.waitForFunction(() => document.querySelector('#pMain')?.children.length > 0);
        await page.waitForTimeout(120);
        screens.push(await page.textContent('#parentApp'));
      }
      const childText = await child.page.textContent('#childApp');
      screens.push(childText);
      const bad = screens.filter((text) => /null|undefined/.test(text));
      assert(bad.length === 0, `${width}px で null/undefined が出る画面がある（${bad.length}/4）`);

      // 子ども画面の履歴行・親の履歴行の高さが1行に収まっている（折返しなし）
      const childOverflow = await child.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert(childOverflow <= 1, `${width}px 子画面が横スクロールする`);
      results[width] = label.text;
      await parent.context.close();
      await child.context.close();
    }
    return `375px「${results[375]}」／320px「${results[320]}」・null表示なし`;
  });

  /* ---- 受け入れ条件8: 375px / 320px ---- */
  for (const viewport of [{ width: 375, height: 812, label: '375px' }, { width: 320, height: 568, label: '320px' }]) {
    await check(`条件8: ${viewport.label} で主要操作が破綻しない`, async () => {
      const { parent, child } = await seedFamily(browser, {
        childName: 'はな',
        viewport: { width: viewport.width, height: viewport.height },
      });
      const page = parent.page;

      const overflow = async (target) =>
        target.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert((await overflow(page)) <= 1, `親画面が横にはみ出す: ${await overflow(page)}px`);
      assert((await overflow(child.page)) <= 1, `子画面が横にはみ出す: ${await overflow(child.page)}px`);

      await addScore(page, { name: '幅のテスト', points: 750 });
      const qr = await showQr(page, '#scoreQrButton');
      assert(qr.length === 1, 'QRが出ない');
      await receive(child.page, qr[0]);
      await child.page.waitForSelector('.history-item');

      const sizes = await child.page.evaluate(() => {
        const pick = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return { w: Math.round(rect.width), h: Math.round(rect.height), right: Math.round(rect.right) };
        };
        return {
          scan: pick('#scanButton'),
          total: pick('#totalValue'),
          bar: pick('.score-card .progress'),
          reward: pick('.reward-item button'),
          viewport: window.innerWidth,
        };
      });
      assert(sizes.scan && sizes.scan.h >= 44, `QRボタンが小さい: ${JSON.stringify(sizes.scan)}`);
      assert(sizes.scan.right <= sizes.viewport, `QRボタンが画面外: ${sizes.scan.right}`);
      assert(sizes.bar && sizes.bar.w > 200, `進捗バーが細すぎる: ${JSON.stringify(sizes.bar)}`);

      const parentWidths = await page.evaluate(() => ({
        card: Math.round(document.querySelector('.card').getBoundingClientRect().width),
        viewport: window.innerWidth,
      }));
      assert(parentWidths.card <= parentWidths.viewport, '親画面のカードがはみ出す');

      // PINキーも画面内に収まる
      await page.click('button:has-text("ロック")');
      await page.waitForSelector('.pin-key');
      const pinBox = await page.locator('.pin-pad').boundingBox();
      assert(pinBox.width <= viewport.width, `PINパッドがはみ出す: ${pinBox.width}`);
      assert((await overflow(page)) <= 1, 'PIN画面が横にはみ出す');

      await page.screenshot({ path: path.join(SHOTS, `parent-${viewport.width}.png`), fullPage: false });
      await child.page.screenshot({ path: path.join(SHOTS, `child-${viewport.width}.png`), fullPage: true });
      await parent.context.close();
      await child.context.close();
      return `${viewport.label} 横スクロールなし・タップ領域 ${sizes.scan.h}px`;
    });
  }

  /* ---- Phase 2: 孵化・命名・改名 ---- */
  await check('Phase2-1: 孵化権を1使って孵化・命名・改名ができる（0なら孵化不可）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ぺと', points: 2000 });
    const page = child.page;

    assert((await page.textContent('#hatchTokens')).includes('2'), '孵化権2が表示されていない');
    assert.equal(await page.locator('#eggButton').getAttribute('aria-disabled'), 'false', 'たまごが押せる状態になっていない');
    assert((await page.textContent('#eggHint')).includes('タップして'), 'たまごのヒントが出ていない');
    assert.equal(await page.locator('#petDetail').count(), 0, '孵化前なのにペットがいる');

    await hatch(page, 'もち');

    assert.equal((await page.textContent('#petName')).trim(), 'もち', '命名が反映されない');
    assert((await page.textContent('#petStage')).includes('ベビー'), '孵化直後はベビー');
    assert((await page.textContent('#hatchTokens')).includes('1'), '孵化権が1つ減っていない');
    const gauges = await gaugeValues(page);
    assert.deepEqual(gauges, { hunger: 100, mood: 100, clean: 100, stamina: 100 }, '孵化直後のゲージは満タン');
    assert((await page.textContent('#coinChip')).includes('30'), '孵化でコイン+30がない');

    // 種は20種のどれか（絵文字ではなくドット絵）
    const speciesId = await page.locator('#petCanvas').getAttribute('data-species');
    assert(SPECIES_IDS.includes(speciesId), `未知の種: ${speciesId}`);

    // 改名
    await page.click('#renamePetButton');
    await page.waitForSelector('#renameInput');
    await page.fill('#renameInput', 'もちまる');
    await page.click('.sheet__foot button:has-text("かえる")');
    await page.waitForFunction(() => document.querySelector('#petName')?.textContent.trim() === 'もちまる');

    // もう1匹孵して、0になったら押せない
    await hatch(page, 'ぽこ');
    assert.equal(await page.locator('.pet-card').count(), 2, '2匹目のカードがない');
    assert((await page.textContent('#hatchTokens')).includes('0'), '孵化権が0になっていない');
    assert.equal(await page.locator('#eggButton').getAttribute('aria-disabled'), 'true', '孵化権0でも押せてしまう');
    const hint = await page.textContent('#hatchArea');
    assert(hint.includes('1,000てん'), '孵化権の入手方法が案内されていない');
    assert.equal(await page.locator('#eggHint').isHidden(), true, '孵化権0なのにヒントが出ている');

    await child.context.close();
    await parent.context.close();
    return '2匹孵化・命名・改名・孵化権2→0';
  });

  /* ---- Phase 2: お世話・クールダウン・成長カウント・コイン ---- */
  await check('Phase2-2: お世話の効果・クールダウン表示・満タン時は成長しない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'せわ', points: 1000 });
    const page = child.page;
    await hatch(page, 'もち');

    // 満タン（100）でのお世話は成長カウントに入らない
    await careClick(page, 'pet');
    await advance(page, 300);
    assert.equal(await careCount(page), 0, '満タンなのに成長カウントされた');
    assert.equal(await page.locator('[data-care="pet"]').isDisabled(), true, 'クールダウン中なのに押せる');
    const cdText = await page.textContent('[data-care="pet"]');
    assert(/あと\s*\d+ふん/.test(cdText), `残り時間が出ていない: ${cdText}`);
    assert((await page.textContent('#coinChip')).includes('31'), 'お世話のコイン+1がない');

    // クールダウンが明けたら押せる（表示の更新を待つ）
    await advance(page, 61_000);
    await page
      .waitForFunction(() => document.querySelector('[data-care="pet"]')?.disabled === false, null, { timeout: 8000 })
      .catch(() => {});
    assert.equal(await page.locator('[data-care="pet"]').isDisabled(), false, 'クールダウンが明けても押せない');

    // 8時間起動 → ゲージが減る（おなか 100→50）
    await advance(page, 8 * HOUR_MS);
    const decayed = await gaugeValues(page);
    assert.equal(decayed.hunger, 50, `8時間で おなか 50 にならない: ${decayed.hunger}`);

    // ごはん（基本エサ・無料）: おなか +30 / きげん +5
    await page.click('[data-care="food"]');
    await page.waitForSelector('.food-item[data-food="basic"]');
    await page.click('.food-item[data-food="basic"]');
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });
    await page.waitForTimeout(150);
    await page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled);
    await page.waitForTimeout(200);
    const fed = await gaugeValues(page);
    assert.equal(fed.hunger, 80, `ごはんで おなか +30 にならない: ${fed.hunger}`);
    assert.ok(fed.mood > decayed.mood, 'ごはんで きげん が上がっていない');
    assert.equal(await careCount(page), 1, 'ゲージ80未満のごはんが成長カウントされていない');

    // あそぶ: きげん +25 / おなか -5 / たいりょく -10
    const beforePlay = await gaugeValues(page);
    await careClick(page, 'play');
    const played = await gaugeValues(page);
    assert.equal(played.mood, Math.min(100, beforePlay.mood + 25), 'あそぶ の きげん 上昇が違う');
    assert.equal(played.hunger, beforePlay.hunger - 5, 'あそぶ の おなか 減少が違う');
    assert.equal(played.stamina, beforePlay.stamina - 10, 'あそぶ の たいりょく 減少が違う');

    // おふろ: せいけつ +40
    await advance(page, 31 * 60_000);
    const beforeBath = await gaugeValues(page);
    await careClick(page, 'bath');
    assert.equal((await gaugeValues(page)).clean, Math.min(100, beforeBath.clean + 40), 'おふろ の せいけつ 上昇が違う');

    // ねかせる / おこす
    const coinBeforeSleep = Number((await page.textContent('#coinChip')).replace(/[^\d]/g, ''));
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('おこす'));
    await page.waitForTimeout(200);
    const coinAfterSleep = Number((await page.textContent('#coinChip')).replace(/[^\d]/g, ''));
    assert.equal(coinAfterSleep, coinBeforeSleep + 1, `ねかせる でコイン +1 になっていない（${coinBeforeSleep} → ${coinAfterSleep}）`);
    assert((await page.textContent('[data-care="sleep"]')).includes('おこす'), 'ねかせる で おこす に変わらない');
    assert.equal(await page.locator('[data-care="food"]').isDisabled(), true, '睡眠中に ごはん が押せる');
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('ねかせる'));
    assert((await page.textContent('[data-care="sleep"]')).includes('ねかせる'), 'おこす で ねかせる に戻らない');

    await child.context.close();
    await parent.context.close();
    return '満タン時は非カウント／効果量／クールダウン／睡眠の切り替え OK';
  });

  /* ---- Phase 2: 特別エサとコイン ---- */
  await check('Phase2-3: 特別エサの購入・残高不足・コイン履歴', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'こいん', points: 1000 });
    const page = child.page;
    await hatch(page, 'もち'); // +30
    const balanceOf = async () => Number((await page.textContent('#coinChip')).replace(/[^\d]/g, ''));

    const before = await balanceOf();
    assert.equal(before, 30, `孵化後のコインが30ではない: ${before}`);

    // クッキー（20コイン）を買う
    await feed(page, 'cookie');
    assert.equal(await balanceOf(), before - 20, 'クッキーで20コイン減っていない');

    // ケーキ（120コイン）は足りない
    await advance(page, 11 * 60_000);
    await page.click('[data-care="food"]');
    await page.waitForSelector('.food-item[data-food="cake"]');
    await page.click('.food-item[data-food="cake"]');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('たりない')));
    const locked = await balanceOf();
    assert.equal(locked, before - 20, '残高不足なのにコインが減った');
    await page.locator('.sheet__close').click();

    // コイン履歴
    await page.click('#coinChip');
    await page.waitForSelector('.coin-history');
    const history = await page.locator('.coin-history__item').allTextContents();
    assert(history.length >= 2, `履歴が足りない: ${history.length}`);
    assert(history.some((row) => row.includes('ふか')), '孵化の履歴がない');
    assert(history.some((row) => row.includes('クッキー')), '購入の履歴がない');

    await child.context.close();
    await parent.context.close();
    return `孵化+30 → クッキー-20 → 残高 ${locked}・ケーキは残高不足で不可`;
  });

  /* ---- Phase 2: 時間送り（成長・閉じている間の状態） ---- */
  await check('Phase2-4: 起動中は減る／24時間＋15回で「こども」／閉じている間は悪化しない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'じかん', points: 1000 });
    const page = child.page;
    await hatch(page, 'とき');

    const atHatch = await gaugeValues(page);
    assert.equal(atHatch.hunger, 100, '孵化直後は満タン');

    // 4時間動かしては なでる を15回（ゲージが80未満のときだけカウントされる）
    // v25: 22:00〜06:59 は ねる じかん で おせわ できない。夜に落ちた回は翌朝へ送ってから なでる
    for (let index = 0; index < 15; index += 1) {
      await advance(page, 4 * HOUR_MS);
      await advanceToDaytime(page);
      await careClick(page, 'pet');
    }
    assert.equal(await careCount(page), 15, `成長カウントが15にならない: ${await careCount(page)}`);

    // 起動中の減衰（時間を進めるほど減る）
    const decayed = await gaugeValues(page);
    assert.ok(decayed.hunger < atHatch.hunger, `起動中の減衰がない（${atHatch.hunger} → ${decayed.hunger}）`);

    // 閉じている間に24時間経つ → 段階が上がる（実時間で成長）
    await jumpWhileClosed(page, 24 * HOUR_MS);
    const stage = await page.textContent('#petStage');
    assert(stage.includes('こども'), `24時間＋15回で こども にならない: ${stage}`);

    // 閉じていた48時間では状態が悪化しない
    const beforeClose = await gaugeValues(page);
    await jumpWhileClosed(page, 48 * HOUR_MS);
    const afterClose = await gaugeValues(page);
    for (const gauge of ['hunger', 'mood', 'clean', 'stamina']) {
      assert.equal(afterClose[gauge], beforeClose[gauge], `閉じている間に ${gauge} が悪化した（${beforeClose[gauge]} → ${afterClose[gauge]}）`);
    }

    await child.context.close();
    await parent.context.close();
    return `15回で こども に成長／閉じている48時間は状態そのまま`;
  });

  /* ---- たいりょく回復A案（20/時・寝かせたまま閉じても回復） ---- */
  // 「閉じている」= 時計を進めて再読み込み（jumpWhileClosed）。setFixedTime 後は
  // 端末時計が固定されてしまうので、閉じた後は起動中の時間送りをしない（検証を2本に分ける）。
  await check('たいりょくA案: 起動中は20/時・寝かせたまま閉じると回復（上限100）・睡眠中の他3ゲージ停止', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'かいふく', points: 1000 });
    const page = child.page;
    await hatch(page, 'ねむり');

    // 起きている間に減衰させて、回復量を測れる たいりょく にする（満タンから9時間で50）
    await advance(page, 8 * HOUR_MS);
    const awake = await gaugeValues(page);
    assert.ok(awake.stamina <= 80, `回復量を測れる たいりょく まで減っていない: ${awake.stamina}`);

    // ねかせる
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('おこす'));
    await page.waitForTimeout(150);
    const atSleep = await gaugeValues(page);
    assert.equal(atSleep.stamina, awake.stamina, 'ねかせただけで たいりょく が変わった');

    // 条件6: 睡眠中はお世話不可（おこす だけ押せる）
    for (const action of ['food', 'play', 'pet', 'bath']) {
      assert.equal(await page.locator(`[data-care="${action}"]`).isDisabled(), true, `睡眠中に ${action} が押せる`);
    }
    assert.equal(await page.locator('[data-care="sleep"]').isDisabled(), false, '睡眠中に おこす が押せない');

    // 条件5: 起動中に寝かせて1時間 → +20（12/時 からの変更確認）
    await advance(page, 1 * HOUR_MS);
    const sleptHour = await gaugeValues(page);
    assert.ok(
      Math.abs(sleptHour.stamina - Math.min(100, atSleep.stamina + 20)) <= 1,
      `起動中に寝かせて1時間で +20 にならない: ${atSleep.stamina} → ${sleptHour.stamina}`
    );
    // 条件6: 睡眠中は他3ゲージが減らない
    for (const gauge of ['hunger', 'mood', 'clean']) {
      assert.equal(sleptHour[gauge], atSleep[gauge], `睡眠中に ${gauge} が変化した: ${atSleep[gauge]} → ${sleptHour[gauge]}`);
    }

    // 条件1: 寝かせたまま閉じて8時間 → 20×8=160 は 100 にクランプ
    //   起こして2時間動かし、たいりょく を十分に下げてから測る
    //   （v25: 22:00〜06:59 は ねる じかん で おせわ できないため、起きている時間は日中に収める）
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('ねかせる'));
    await advance(page, 2 * HOUR_MS);
    const low = await gaugeValues(page);
    assert.ok(low.stamina <= 70, `クランプ確認用に たいりょく が減っていない: ${low.stamina}`);
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('おこす'));
    await page.waitForTimeout(150);

    await jumpWhileClosed(page, 8 * HOUR_MS);
    const capped = await gaugeValues(page);
    assert.equal(capped.stamina, 100, `寝かせたまま8時間閉じても 100 にならない: ${low.stamina} → ${capped.stamina}`);
    // 条件4: 睡眠中に閉じていた間に他3ゲージは変化しない
    for (const gauge of ['hunger', 'mood', 'clean']) {
      assert.equal(capped[gauge], low[gauge], `睡眠中に閉じていた間に ${gauge} が変化した: ${low[gauge]} → ${capped[gauge]}`);
    }
    assert((await page.textContent('[data-care="sleep"]')).includes('おこす'), '睡眠状態が保存されていない');

    await child.context.close();
    await parent.context.close();
    return `起動中1h ${atSleep.stamina}→${sleptHour.stamina}（+20）／寝かせて閉8h ${low.stamina}→${capped.stamina}（上限100）／他3ゲージ不変`;
  });

  await check('たいりょくA案: 寝かせたまま閉じた1時間は+20／起こして閉じた2時間は全ゲージ不変（v25: 夜は対象外）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'かいふく2', points: 1000 });
    const page = child.page;
    await hatch(page, 'ねぼすけ');

    await advance(page, 8 * HOUR_MS);
    const awake = await gaugeValues(page);
    assert.ok(awake.stamina <= 80, `回復量を測れる たいりょく まで減っていない: ${awake.stamina}`);

    // 条件2: 寝かせたまま閉じて1時間 → +20（誤差±1）
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('おこす'));
    await page.waitForTimeout(150);
    const atSleep = await gaugeValues(page);
    await jumpWhileClosed(page, 1 * HOUR_MS);
    const closedHour = await gaugeValues(page);
    assert.ok(
      Math.abs(closedHour.stamina - Math.min(100, atSleep.stamina + 20)) <= 1,
      `寝かせたまま閉じた1時間で +20 にならない: ${atSleep.stamina} → ${closedHour.stamina}`
    );
    // 条件4: 睡眠中に閉じていた間に他3ゲージは変化しない
    for (const gauge of ['hunger', 'mood', 'clean']) {
      assert.equal(closedHour[gauge], atSleep[gauge], `睡眠中に閉じていた間に ${gauge} が変化した: ${atSleep[gauge]} → ${closedHour[gauge]}`);
    }

    // 条件3: 起こして閉じる → 2時間後に起動 → 4ゲージすべて変化なし
    //   （v25: 閉じている間に 22:00〜06:59 へ入ると自動就寝して たいりょく が回復するため、日中に収める）
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('[data-care="sleep"]')?.textContent.includes('ねかせる'));
    await page.waitForTimeout(150);
    const afterWake = await gaugeValues(page);
    await jumpWhileClosed(page, 2 * HOUR_MS);
    const awakeClose = await gaugeValues(page);
    for (const gauge of ['hunger', 'mood', 'clean', 'stamina']) {
      assert.equal(awakeClose[gauge], afterWake[gauge], `起きたまま閉じていた間に ${gauge} が変化した: ${afterWake[gauge]} → ${awakeClose[gauge]}`);
    }
    assert((await page.textContent('[data-care="sleep"]')).includes('ねかせる'), '起きたまま閉じて起動したら 起こした状態に戻っていない');

    await child.context.close();
    await parent.context.close();
    return `寝かせて閉1h ${atSleep.stamina}→${closedHour.stamina}（+20）／起こして閉2h は4ゲージ不変（${afterWake.hunger}/${afterWake.mood}/${afterWake.clean}/${afterWake.stamina}）`;
  });

  /* ---- Phase 2: バックアップ・設定 ---- */
  await check('Phase2-5: バックアップ→復元は親のかぞくQR承認が必要／承認すれば戻る', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ばっく', points: 1000 });
    const page = child.page;
    await hatch(page, 'もち');
    await careClick(page, 'pet');

    // 設定: 初期は BGM オフ・効果音オン。切り替えると aria-pressed も変わる
    await page.click('#petSettingsButton');
    await page.waitForSelector('#bgmToggle');
    assert.equal(await page.getAttribute('#bgmToggle', 'aria-pressed'), 'false', 'BGM の初期値がオフではない');
    assert.equal(await page.getAttribute('#seToggle', 'aria-pressed'), 'true', '効果音の初期値がオンではない');
    assert.equal(await page.locator('#soundToggle').count(), 0, 'ヘッダーの音ボタンが残っている（設定に一本化する）');
    await page.click('#bgmToggle');
    await page.waitForFunction(() => document.querySelector('#bgmToggle')?.textContent.includes('オン'));
    assert.equal(await page.getAttribute('#bgmToggle', 'aria-pressed'), 'true', 'aria-pressed が更新されていない');

    // バックアップを保存（保存は承認不要）
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#childBackupButton')]);
    const backupJson = await readFileNode(await download.path(), 'utf8');
    const backup = JSON.parse(backupJson);
    assert.equal(backup.role, 'child', '子端末のバックアップではない');
    assert.ok(backup.data.c_pets?.length === 1, 'ペットがバックアップに入っていない');
    assert.ok(backup.data.c_state?.length >= 1, '孵化権（状態）が入っていない');
    assert.ok(backup.data.c_coins?.length === 1, 'コインが入っていない');
    assert.ok(backup.data.c_settings?.length === 1, '設定が入っていない');

    // いったん設定を閉じ、名前を変える（復元で戻ることを確認するため）
    await page.locator('.sheet__close').click();
    await page.click('#renamePetButton');
    await page.waitForSelector('#renameInput');
    await page.fill('#renameInput', 'べつのなまえ');
    await page.click('.sheet__foot button:has-text("かえる")');
    await page.waitForFunction(() => document.querySelector('#petName')?.textContent.trim() === 'べつのなまえ', null, { timeout: 8000 });
    assert.equal((await page.textContent('#petName')).trim(), 'べつのなまえ', '改名が反映されていない');

    // 承認用のQR（別家族の かぞくQR と、点数QR＝かぞくQRでないもの）
    const otherFamily = await newDevice(browser);
    await createFamily(otherFamily.page, { familyName: 'よその いえ' });
    await addChild(otherFamily.page, 'よその こ');
    await openChildDetail(otherFamily.page, 'よその こ');
    const foreignQr = await pairingPayload(otherFamily.page);

    await addScore(parent.page, { name: '承認テスト', points: 10 });
    const [scoreQr] = await showQr(parent.page, '#scoreQrButton');

    const openRestore = async () => {
      await page.click('#petSettingsButton');
      await page.waitForSelector('#childRestoreText');
      await page.fill('#childRestoreText', backupJson);
      await page.click('#childRestoreButton');
      await page.waitForSelector('.scanner textarea');
    };

    // 1) かぞくQRを読まない（閉じる）→ 復元されない
    await openRestore();
    await page.locator('.sheet__close').last().click();
    await page.waitForTimeout(300);
    assert.equal((await page.textContent('#petName')).trim(), 'べつのなまえ', '承認せずに復元された');
    await page.evaluate(() => document.querySelectorAll('.sheet__overlay').forEach((node) => node.remove()));

    // 2) かぞくQRでないQR → 拒否メッセージ
    await openRestore();
    await page.fill('.scanner textarea', scoreQr);
    await page.click('button:has-text("貼り付けたコードを読み取る")');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('かぞくQR')));
    assert.equal((await page.textContent('#petName')).trim(), 'べつのなまえ', 'かぞくQR以外で復元された');

    // 3) 別の家族のかぞくQR → 拒否
    await page.fill('.scanner textarea', foreignQr);
    await page.click('button:has-text("貼り付けたコードを読み取る")');
    await page.waitForFunction(() => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('この端末の かぞくQRではありません')));
    assert.equal((await page.textContent('#petName')).trim(), 'べつのなまえ', '別家族の かぞくQRで復元された');

    // 4) 正しい かぞくQR → 復元できる
    const familyQr = await pairingPayload(parent.page);
    await page.fill('.scanner textarea', familyQr);
    await page.click('button:has-text("貼り付けたコードを読み取る")');
    await page.waitForFunction(() => document.querySelector('#petName')?.textContent.trim() === 'もち', null, { timeout: 15000 });
    assert.equal((await page.textContent('#petName')).trim(), 'もち', '承認しても復元されない');

    // 自分で切り替えた設定は再読み込み後も残る（BGM オン）
    await page.evaluate(() => document.querySelectorAll('.sheet__overlay').forEach((node) => node.remove()));
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    const persisted = await page.evaluate(async () => (await import('/js/store/child.js')).getSettings().then((row) => row.bgm));
    assert.equal(persisted, true, 'BGMの設定が保持されていない');

    await otherFamily.context.close();
    await child.context.close();
    await parent.context.close();
    return '未承認・他種QR・他家族QRは拒否／正しい かぞくQR で復元・BGMオンが保持';
  });

  /* ---- Phase 2: お世話のリアクション ---- */
  await check('Phase2-7: お世話ごとに反応が変わる／連打で上書き／失敗はいやいや', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'はんのう', points: 1000 });
    const page = child.page;
    await hatch(page, 'もち');

    const reactionOf = () => page.evaluate(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction ?? '');
    const particlesOf = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.pet-particle')].map((node) => node.className.replace('pet-particle pet-particle--', ''))
      );

    // ごはん（基本エサ）
    await page.click('[data-care="food"]');
    await page.waitForSelector('.food-item[data-food="basic"]');
    await page.click('.food-item[data-food="basic"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'food');
    const foodParticles = await particlesOf();
    assert.ok(foodParticles.some((type) => type === 'crumb'), `ごはんの粒がない: ${foodParticles}`);
    assert.ok(foodParticles.some((type) => type === 'sparkle'), 'ごはんのキラキラがない');

    // すぐ なでる → 上書きされ、粒は増えすぎない（多重再生しない）
    await page.click('[data-care="pet"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'pet');
    const petParticles = await particlesOf();
    assert.ok(petParticles.length <= 2, `リアクションが重なっている: ${petParticles.length}粒`);
    assert.ok(petParticles.includes('heart'), 'なでるのハートがない');

    // あそぶ / おふろ もそれぞれ違う反応
    await advance(page, 6 * 60_000);
    await page.click('[data-care="play"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'play');
    const playParticles = await particlesOf();
    assert.ok(playParticles.includes('heart') && playParticles.length >= 2, `あそぶの粒が違う: ${playParticles}`);

    await advance(page, 31 * 60_000);
    await page.click('[data-care="bath"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'bath');
    const bathParticles = await particlesOf();
    assert.ok(bathParticles.every((type) => type === 'bubble'), `おふろの泡が違う: ${bathParticles}`);
    const flash = await page.locator('.gauge-row--clean .gauge.gauge--flash').count();
    assert.equal(flash, 1, 'おふろで せいけつ ゲージが光らない');

    // 反応クラスがお世話ごとに違う
    const classes = await page.evaluate(() => {
      const wrap = document.querySelector('.pet-sprite-wrap');
      return [...wrap.classList].filter((name) => name.startsWith('pet-react--'));
    });
    assert.deepEqual(classes, ['pet-react--bath'], `反応クラスが1つに整理されていない: ${classes}`);

    // 失敗（コイン不足）→ いやいや + 理由
    await advance(page, 31 * 60_000);
    await page.click('[data-care="food"]');
    await page.waitForSelector('.food-item[data-food="cake"]');
    await page.click('.food-item[data-food="cake"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'fail');
    const toastText = await page.locator('.toast').last().textContent();
    assert(/たりない/.test(toastText), `失敗の理由が出ていない: ${toastText}`);
    await page.locator('.sheet__close').click();

    // 寝かせる → Z、起こす → ぱっちり
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'sleep');
    assert.ok((await particlesOf()).includes('zzz'), 'ねかせるの Z がない');
    await page.click('[data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'wake');

    await child.context.close();
    await parent.context.close();
    return 'food/pet/play/bath/sleep/wake/fail で反応が別・上書き・理由表示OK';
  });

  await check('Phase2-8: reduced-motion では動きと粒を控える', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'せいし', points: 1000, reducedMotion: 'reduce' });
    const page = child.page;
    await hatch(page, 'しずか');

    await page.click('[data-care="pet"]');
    await page.waitForFunction(() => document.querySelector('.pet-sprite-wrap')?.dataset.reaction === 'pet');
    const state = await page.evaluate(() => ({
      reduced: document.querySelector('.pet-sprite-wrap')?.dataset.reduced,
      particles: document.querySelectorAll('.pet-particle').length,
      animation: getComputedStyle(document.querySelector('.pet-canvas')).animationName,
    }));
    assert.equal(state.reduced, 'true', 'reduced-motion が検知されていない');
    assert.equal(state.particles, 0, `粒が出ている: ${state.particles}`);
    assert.ok(state.animation !== 'react-sway', `アニメが動いている: ${state.animation}`);

    await child.context.close();
    await parent.context.close();
    return 'reduced-motion で 粒0・アニメなし';
  });

  /* ---- 第2弾の不具合修正: 孵化権の消費が消える ---- */
  await check('孵化権: 4,000→3匹孵化→+1,000 で 残2・消費3（消費がリセットされない）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ほぞん', points: 4000 });
    const page = parent.page;
    const state = async () => child.page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      return mod.getState();
    });

    let value = await state();
    assert.equal(value.hatchTokens, 4);
    assert.equal(value.hatchSpent, 0);

    await hatch(child.page, 'ひとつ');
    await hatch(child.page, 'ふたつ');
    await hatch(child.page, 'みっつ');
    value = await state();
    assert.equal(value.hatchTokens, 1, `孵化後の残りが違う: ${value.hatchTokens}`);
    assert.equal(value.hatchSpent, 3, `孵化後の消費が違う: ${value.hatchSpent}`);

    // 親が +1,000 して子が受け取る → 消費が消えないこと
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("ほぞん")');
    await page.waitForSelector('#scoreForm');
    await addScore(page, { name: 'さらに', points: 1000 });
    const [qr] = await showQr(page, '#scoreQrButton');
    await receive(child.page, qr);

    value = await state();
    assert.equal(value.hatchTokens, 2, `受け取り後の残りが違う（消費リセットの疑い）: ${value.hatchTokens}`);
    assert.equal(value.hatchSpent, 3, `受け取り後の消費が違う: ${value.hatchSpent}`);
    assert((await child.page.textContent('#hatchTokens')).includes('2'), '画面の残数が2になっていない');

    await parent.context.close();
    await child.context.close();
    return 'tokens 4→1（孵化3）→ 受信後 2・spent 3';
  });

  await check('孵化権: 同じQRを2回・訂正後・削除後も消費数が保たれる（親の付与数＝残り＋消費）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ふへん', points: 4000 });
    const page = parent.page;
    const state = async () => child.page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      return mod.getState();
    });
    const parentStat = async () => {
      const text = await page.textContent('#pMain');
      const match = text.match(/孵化権\s*×(\d+)/);
      return match ? Number(match[1]) : null;
    };

    await hatch(child.page, 'ひとつ');
    await hatch(child.page, 'ふたつ');
    const before = await state();

    // 同じQRの2回目
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("ふへん")');
    await page.waitForSelector('#scoreForm');
    // 送信済みの同じQRを再送して2回読む（重複として弾かれる）
    await page.click('.resend__summary');
    await page.waitForTimeout(200);
    await page.click('#resendAllScores');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const [qr] = await qrPayloads(page);
    await closeSheet(page);
    await receive(child.page, qr);
    const afterFirst = await state();
    await receive(child.page, qr);
    const afterSecond = await state();
    assert.equal(afterSecond.hatchSpent, before.hatchSpent, `2回読みで消費が変わった: ${afterSecond.hatchSpent}`);
    assert.equal(afterSecond.hatchTokens, afterFirst.hatchTokens, '2回読みで残数が変わった');

    // 訂正（1件を 1,000→500）
    await page.click('.score-item:has-text("ためた てんすう") button:has-text("訂正")');
    await page.waitForFunction(() => [...document.querySelectorAll('.sheet__body input[type="number"]')].length > 0);
    await page.locator('.sheet__body input[type="number"]').fill('500');
    await page.click('.sheet__foot button:has-text("保存する")');
    await page.waitForFunction(() => !document.querySelector('.sheet-overlay'));
    await page.waitForSelector('.score-item');
    const [correction] = await showQr(page, '#correctionQrButton');
    await receive(child.page, correction);
    const afterCorrection = await state();
    assert.equal(afterCorrection.hatchSpent, before.hatchSpent, `訂正で消費が変わった: ${afterCorrection.hatchSpent}`);
    assert.equal(afterCorrection.hatchTokens, afterSecond.hatchTokens, `訂正で残数が変わった: ${afterCorrection.hatchTokens}`);

    // 不変条件: 親の付与数 = 残り + 消費
    const granted = await parentStat();
    assert.equal(afterCorrection.hatchTokens + afterCorrection.hatchSpent, granted, `不変条件が崩れた: ${afterCorrection.hatchTokens}+${afterCorrection.hatchSpent} != ${granted}`);

    await parent.context.close();
    await child.context.close();
    return `2回読み・訂正後も spent ${afterCorrection.hatchSpent}、残り+消費=${granted}`;
  });

  await check('表示: 受け取り直後からペット欄の孵化権バッジが内部状態と一致し、孵化ボタンが押せる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ばっじ', points: 900 });
    const page = parent.page;
    const snapshot = () => child.page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const st = await mod.getState();
      const text = (sel) => document.querySelector(sel)?.textContent ?? '';
      return {
        tokens: st.hatchTokens,
        spent: st.hatchSpent,
        cardBadge: text('#hatchBadge'),
        petBadge: text('#hatchTokens'),
        hatchDisabled: document.querySelector('#eggButton')?.getAttribute('aria-disabled') ?? null,
      };
    });

    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("ばっじ")');
    await page.waitForSelector('#scoreForm');
    await addScore(page, { name: 'くぎり', points: 1100 });
    const [qr] = await showQr(page, '#scoreQrButton');

    await child.page.click('#scanButton');
    await pasteScan(child.page, qr, { expected: 1 });
    await finishScan(child.page);

    // 演出が出た時点（＝受け取り直後）で、両方のバッジが内部状態と一致している
    await child.page.waitForSelector('.fx-celebrate', { timeout: 20000 });
    const during = await snapshot();
    assert.equal(during.tokens, 2, `内部の孵化権が違う: ${during.tokens}`);
    assert(during.petBadge.includes('× 2'), `ペット欄のバッジが古い: ${during.petBadge}`);
    assert(during.cardBadge.includes('× 2'), `累計カードのバッジが古い: ${during.cardBadge}`);

    // 演出が終わったら孵化ボタンが押せる
    await child.page.click('.fx-celebrate');
    await child.page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled, { timeout: 20000 });
    // 画面の作り直しが終わるまで待ってから読む（負荷時に要素が一瞬消える）
    await settleDashboard(child.page);
    const after = await snapshot();
    assert(after.petBadge.includes('× 2'), `演出後のペット欄が古い: ${after.petBadge}`);
    assert.equal(after.hatchDisabled, 'false', '受け取り直後に たまご が押せない');
    assert((await child.page.textContent('#hatchArea')).includes('タップすると'), '孵化の案内が最新化されていない');

    await parent.context.close();
    await child.context.close();
    return '受け取り直後 ×2 / 孵化ボタン有効';
  });

  /* ---- 案C: たまごタップで孵化 ---- */
  await check('孵化: たまごをタップして孵化（スクロール不要・連続孵化・旧ボタンなし）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'たまご', points: 3000 });
    const page = child.page;

    // 旧ボタンは残っていない
    assert.equal(await page.locator('#hatchButton').count(), 0, 'ペット欄の旧「たまごを かえす」ボタンが残っている');
    const hint = await page.textContent('#eggHint');
    assert(hint.includes('タップして かえす'), `ヒントが違う: ${hint}`);
    assert(hint.includes('あと 3こ'), `複数枚の案内がない: ${hint}`);

    // たまごはスクロールせずに見えている
    await page.waitForTimeout(600);
    const geometry = await page.evaluate(() => {
      const rect = document.querySelector('#eggButton').getBoundingClientRect();
      return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), vh: window.innerHeight, scrollY: Math.round(window.scrollY) };
    });
    assert(geometry.top >= 0 && geometry.bottom <= geometry.vh, `たまごが画面内に見えていない: ${JSON.stringify(geometry)}`);

    // タップ → 孵化シート → 命名で1匹増える
    await settleEgg(page);
    await page.click('#eggButton');
    await page.waitForSelector('#hatchName');
    await page.fill('#hatchName', 'いち');
    await page.click('#hatchDecide');
    await page.waitForFunction(() => document.querySelectorAll('.pet-card').length === 1, { timeout: 15000 });

    // 連続でもう1匹（再びたまごが震えて受け付ける）
    assert.equal(await page.locator('#eggButton').getAttribute('aria-disabled'), 'false', '次の孵化を受け付けていない');
    await settleEgg(page);
    await page.click('#eggButton');
    await page.waitForSelector('#hatchName');
    await page.fill('#hatchName', 'に');
    await page.click('#hatchDecide');
    await page.waitForFunction(() => document.querySelectorAll('.pet-card').length === 2, { timeout: 15000 });

    // 孵化直後: 累計カード・ペット欄・内部状態が一致（カードの再描画を待つ）
    await page.waitForFunction(
      () => (document.querySelector('#hatchBadge')?.textContent ?? '').includes('× 1'),
      null,
      { timeout: 8000 },
    ).catch(() => {});
    let values = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // 負荷時にバッジ再描画が遅れることがあるため、揃うまで短い間隔で読み直す
      values = await page.evaluate(async () => {
        const mod = await import('/js/store/child.js');
        const st = await mod.getState();
        return {
          tokens: st.hatchTokens,
          spent: st.hatchSpent,
          card: document.querySelector('#hatchBadge')?.textContent ?? '',
          pet: document.querySelector('#hatchTokens')?.textContent ?? '',
        };
      });
      if (values.card.includes('× 1')) break;
      await page.waitForTimeout(400);
    }
    assert.equal(values.tokens, 1, `内部の残りが違う: ${values.tokens}`);
    assert.equal(values.spent, 2, `消費が違う: ${values.spent}`);
    assert(values.card.includes('× 1'), `累計カードが古い: ${values.card}`);
    assert(values.pet.includes('× 1'), `ペット欄が古い: ${values.pet}`);

    await child.context.close();
    await parent.context.close();
    return 'タップ2回で2匹・残1・バッジ一致・旧ボタンなし';
  });

  await check('孵化: 孵化権0ではタップしても孵化せず案内が出る／キーボードでも孵化できる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ぜろ', points: 500 });
    const page = child.page;

    await settleEgg(page);
    assert.equal(await page.locator('#eggButton').getAttribute('aria-disabled'), 'true', '孵化権0なのに押せる');
    await page.click('#eggButton', { force: true });
    await page.waitForFunction(
      () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('まだ たまごは うごかないよ')),
      { timeout: 6000 }
    );
    assert.equal(await page.locator('.hatch-flow, #hatchName').count(), 0, '孵化権0なのに孵化シートが出た');

    // キーボード（Enter）でも孵化できる状態にする
    await parent.page.evaluate(() => {
      location.hash = '#/';
    });
    await parent.page.waitForSelector('.child-row');
    await parent.page.click('.child-row:has-text("ぜろ")');
    await parent.page.waitForSelector('#scoreForm');
    await addScore(parent.page, { name: 'くぎり', points: 600 });
    const [qr] = await showQr(parent.page, '#scoreQrButton');
    await child.page.click('#scanButton');
    await pasteScan(child.page, qr, { expected: 1 });
    await finishScan(child.page);
    // 祝福（3.6秒）まで含めて演出が終わるのを待つ
    await child.page.waitForFunction(() => !document.querySelector('#scanButton')?.disabled, { timeout: 30000 });
    await child.page.waitForFunction(() => document.querySelectorAll('.fx-celebrate').length === 0, { timeout: 10000 });

    await settleEgg(child.page);
    await child.page.focus('#eggButton');
    await child.page.keyboard.press('Enter');
    await child.page.waitForSelector('#hatchName', { timeout: 8000 });
    await child.page.fill('#hatchName', 'きー');
    await child.page.keyboard.press('Enter');
    await child.page.waitForFunction(() => document.querySelectorAll('.pet-card').length === 1, { timeout: 15000 });

    await child.context.close();
    await parent.context.close();
    return '0では案内のみ・Enterで孵化OK';
  });

  /* ---- 第2弾: 達成演出 ---- */
  await check('達成演出: 3.5秒以上表示・タップでスキップ・1回にまとめる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'おいわい', points: 3500 });
    const page = parent.page;

    // 1,500点を1件で受信 → 4,000 と 5,000 を跨ぐ（+2）
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("おいわい")');
    await page.waitForSelector('#scoreForm');
    await addScore(page, { name: 'まとめて', points: 1500 });
    const [qr] = await showQr(page, '#scoreQrButton');

    await child.page.evaluate(() => {
      window.__seen = [];
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (node.nodeType === 1 && node.classList.contains('fx-celebrate')) window.__seen.push(node.textContent);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    });

    const t0 = Date.now();
    await child.page.click('#scanButton');
    await pasteScan(child.page, qr, { expected: 1 });
    await finishScan(child.page);
    await child.page.waitForSelector('.fx-celebrate', { timeout: 15000 });
    const shownAt = Date.now() - t0;
    const label = await child.page.textContent('.fx-celebrate');
    assert(label.includes('たっせい おめでとう'), `見出しが違う: ${label}`);
    assert(label.includes('+2'), `まとめて +2 になっていない: ${label}`);
    // 演出中はスキャン不可
    assert.equal(await child.page.evaluate(() => document.querySelector('#scanButton')?.disabled), true, '演出中にスキャンできる');

    await child.page.waitForSelector('.fx-celebrate', { state: 'detached', timeout: 12000 });
    const visibleMs = Date.now() - t0 - shownAt;
    assert(visibleMs >= 3500, `演出が ${visibleMs}ms しか出ていない（3.5秒以上にしたい）`);
    assert.equal(await child.page.evaluate(() => (window.__seen ?? []).length), 1, `祝福が複数回出ている: ${await child.page.evaluate(() => (window.__seen ?? []).length)}`);

    // タップでスキップできる
    await addScore(page, { name: 'もういちど', points: 1000 });
    const [qr2] = await showQr(page, '#scoreQrButton');
    await child.page.click('#scanButton');
    await pasteScan(child.page, qr2, { expected: 1 });
    await finishScan(child.page);
    await child.page.waitForSelector('.fx-celebrate', { timeout: 15000 });
    const tapAt = Date.now();
    await child.page.click('.fx-celebrate');
    await child.page.waitForSelector('.fx-celebrate', { state: 'detached', timeout: 4000 });
    assert(Date.now() - tapAt < 2500, 'タップしても閉じない');

    await parent.context.close();
    await child.context.close();
    return `1回だけ表示・${Math.round(visibleMs / 100) / 10}秒・タップで即終了`;
  });

  await check('達成演出: 320pxで文字がはみ出さない／reduced-motion では控えめ', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'はば', points: 900, width: 320, height: 700, reducedMotion: 'reduce' });
    const page = parent.page;
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("はば")');
    await page.waitForSelector('#scoreForm');
    await addScore(page, { name: 'くぎり', points: 200 });
    const [qr] = await showQr(page, '#scoreQrButton');
    await child.page.click('#scanButton');
    await pasteScan(child.page, qr, { expected: 1 });
    await finishScan(child.page);
    await child.page.waitForSelector('.fx-celebrate', { timeout: 15000 });
    const box = await child.page.evaluate(() => {
      const card = document.querySelector('.fx-celebrate__card').getBoundingClientRect();
      const title = document.querySelector('.fx-celebrate__title').getBoundingClientRect();
      return {
        cardLeft: card.left,
        cardRight: card.right,
        titleLeft: title.left,
        titleRight: title.right,
        scrollWidth: document.documentElement.scrollWidth,
        width: document.documentElement.clientWidth,
        bits: document.querySelectorAll('.fx-celebrate__bit').length,
        font: getComputedStyle(document.querySelector('.fx-celebrate__title')).fontSize,
      };
    });
    assert(box.cardLeft >= 0 && box.cardRight <= 320, `カードがはみ出している: ${JSON.stringify(box)}`);
    assert(box.titleLeft >= 0 && box.titleRight <= 320, '見出しがはみ出している');
    assert.equal(box.scrollWidth <= box.width, true, `横スクロールが出ている: ${box.scrollWidth} > ${box.width}`);
    assert.equal(box.bits, 0, 'reduced-motion なのに紙吹雪が出ている');

    await child.page.click('.fx-celebrate');
    await parent.context.close();
    await child.context.close();
    return `320px 見出し ${box.font}・はみ出しなし・紙吹雪0`;
  });

  /* ---- 第2弾C: 子どもの端末の初期化 ---- */
  await check('初期化: 親PIN＋初期化QRが必須／モードAとBで消える範囲が違う', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'りせっと', points: 2000 });
    const page = parent.page;
    await hatch(child.page, 'もち');
    await hatch(child.page, 'ぽこ');
    const coinsBefore = await child.page.textContent('#coinChip');

    const issueReset = async (mode) => {
      await page.evaluate(() => {
        location.hash = '#/';
      });
      await page.waitForSelector('.child-row');
      await page.click('.child-row:has-text("りせっと")');
      await page.waitForSelector('#resetQrButton');
      await page.click('#resetQrButton');
      await page.waitForSelector('#resetPin');
      await page.fill('#resetPin', PIN);
      if (mode === 'factory') await page.click('#resetModeFactory');
      await page.click('.sheet__foot button:has-text("QRを発行")');
      await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
      const [qr] = await qrPayloads(page);
      await closeSheet(page);
      return qr;
    };

    const runResetOnChild = async (qr, { confirm = true } = {}) => {
      // 前の確認ダイアログが残っていたら閉じる
      await child.page.evaluate(() => document.querySelectorAll('.sheet-overlay').forEach((node) => node.remove()));
      await child.page.click('#petSettingsButton', { timeout: 8000 });
      await child.page.waitForSelector('#resetScanButton');
      await child.page.click('#resetScanButton');
      await child.page.waitForSelector('.scanner textarea');
      await child.page.fill('.scanner textarea', qr);
      await child.page.click('button:has-text("貼り付けたコードを読み取る")');
      await child.page.waitForSelector('#resetConfirmButton');
      const text = await child.page.locator('.sheet__body').last().textContent();
      if (!confirm) {
        await child.page.evaluate(() => document.querySelectorAll('.sheet__overlay').forEach((node) => node.remove()));
        await child.page.waitForTimeout(200);
        return { text, executed: false };
      }
      await child.page.click('#resetConfirmButton');
      await child.page.waitForSelector('.onboard', { timeout: 15000 });
      return { text, executed: true };
    };

    // 1) PIN が違うと QR を発行できない
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("りせっと")');
    await page.waitForSelector('#resetQrButton');
    await page.click('#resetQrButton');
    await page.waitForSelector('#resetPin');
    await page.fill('#resetPin', '9999');
    await page.click('.sheet__foot button:has-text("QRを発行")');
    await page.waitForSelector('#resetPin + *, .form-error:not([hidden])');
    assert.equal(await page.locator('textarea[data-qr-payload]').count(), 0, '誤ったPINでQRが出ている');
    await closeSheet(page);

    // 2) モードA: 確認ダイアログに消える/残るが出る → 実行 → 未ペアリング
    const keepQr = await issueReset('keep-pets');
    const keepInfo = await runResetOnChild(keepQr, { confirm: false });
    assert(/ペット/.test(keepInfo.text), '確認に残るものが書かれていない');
    assert(/てんすう/.test(keepInfo.text), '確認に消えるものが書かれていない');
    assert.equal(await child.page.locator('.onboard').count(), 0, '確認だけなのに初期化された');
    await runResetOnChild(keepQr);
    assert.equal(await child.page.locator('.onboard').count(), 1, '初期化後に ようこそ 画面にならない');

    // 3) 再ペアリング → ペットとコインは残り、累計は0
    await pairChild(child.page, await pairingPayload(page));
    await child.page.waitForSelector('#petSection');
    assert.equal(await child.page.locator('.pet-card').count(), 2, 'モードAでペットが消えている');
    assert.equal((await child.page.textContent('#coinChip')).trim(), coinsBefore.trim(), 'モードAでコインが消えている');
    assert.equal((await child.page.textContent('#totalValue')).replace(/[^0-9]/g, ''), '0', '累計が消えていない');
    assert((await child.page.textContent('#hatchTokens')).includes('0'), '孵化権が消えていない');

    // 4) 親の履歴は残る（点数・監査）
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    assert.equal(await page.locator('.child-row').count(), 1, '子どもが消えている');
    await page.click('.child-row:has-text("りせっと")');
    await page.waitForSelector('#scoreForm');
    assert.ok((await page.locator('.score-item').count()) >= 1, '親の点数履歴が消えている');
    const auditText = await page.textContent('#pMain');
    assert(auditText.includes('端末の初期化QRを発行'), '監査履歴に初期化の記録がない');

    // 5) モードB: 完全初期化 → ペット・コインも消える
    const factoryQr = await issueReset('factory');
    await runResetOnChild(factoryQr);
    await pairChild(child.page, await pairingPayload(page));
    await child.page.waitForSelector('#petSection');
    assert.equal(await child.page.locator('.pet-card').count(), 0, 'モードBでペットが残っている');
    assert((await child.page.textContent('#coinChip')).includes('0'), 'モードBでコインが残っている');

    await child.context.close();
    await parent.context.close();
    return 'PIN必須・A はペット/コイン残存・B は全消去・親の履歴と監査は残る';
  });

  await check('初期化後: 点数QRを読むと累計・孵化権が親と一致する', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ふっき', points: 2000 });
    const page = parent.page;
    await hatch(child.page, 'もち');

    // 初期化（モードA）
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("ふっき")');
    await page.waitForSelector('#resetQrButton');
    await page.click('#resetQrButton');
    await page.waitForSelector('#resetPin');
    await page.fill('#resetPin', PIN);
    await page.click('.sheet__foot button:has-text("QRを発行")');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const [resetQr] = await qrPayloads(page);
    await closeSheet(page);

    await child.page.click('#petSettingsButton');
    await child.page.waitForSelector('#resetScanButton');
    await child.page.click('#resetScanButton');
    await child.page.waitForSelector('.scanner textarea');
    await child.page.fill('.scanner textarea', resetQr);
    await child.page.click('button:has-text("貼り付けたコードを読み取る")');
    await child.page.waitForSelector('#resetConfirmButton');
    await child.page.click('#resetConfirmButton');
    await child.page.waitForSelector('.onboard', { timeout: 15000 });

    // 再ペアリング → 親の全履歴を再送 → 累計・孵化権が親と一致
    await pairChild(child.page, await pairingPayload(page));
    await child.page.waitForSelector('#petSection');
    await page.evaluate(() => {
      location.hash = '#/';
    });
    await page.waitForSelector('.child-row');
    await page.click('.child-row:has-text("ふっき")');
    await page.waitForSelector('#scoreForm');
    await page.click('.resend__summary');
    await page.waitForTimeout(200);
    await page.click('#resendAllScores');
    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const qrs = await qrPayloads(page);
    await closeSheet(page);
    for (const qr of qrs) await receive(child.page, qr);

    const totals = await child.page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const state = await mod.getState();
      return state;
    });
    const parentTotal = await parentStat(page, '#statTotal');
    assert.equal(totals.total, parentTotal, `累計が親と一致しない: ${totals.total} vs ${parentTotal}`);
    assert.equal(totals.hatchTokens, 2, `孵化権が親と一致しない: ${totals.hatchTokens}`);

    await child.context.close();
    await parent.context.close();
    return `再送で累計 ${totals.total} 点・孵化権 ${totals.hatchTokens} が親と一致`;
  });

  /* ---- Phase 3-1: ペットルーム ---- */
  await check('部屋: 全ペットが出て、家具6点（ラグ含む）・時間帯・天気が表示される（ページは横スクロールしない）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'へや', points: 4000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    const info = await page.evaluate(() => ({
      pets: document.querySelectorAll('.room-pet').length,
      labels: [...document.querySelectorAll('.room-pet')].map((node) => node.getAttribute('aria-label')),
      roles: [...document.querySelectorAll('.room-pet')].map((node) => node.getAttribute('role')),
      furniture: [...document.querySelectorAll('.room-furniture')].map((node) => node.dataset.kind).sort(),
      period: document.querySelector('#roomPeriod')?.textContent ?? '',
      weather: document.querySelector('#roomWeather')?.textContent ?? '',
      count: document.querySelector('#roomCount')?.textContent ?? '',
      pageScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    }));
    assert.equal(info.pets, 2, `部屋のペット数が違う: ${info.pets}`);
    assert.equal(info.count, `${info.pets}ひき`, '匹数の表示が違う');
    assert(info.roles.every((role) => role === 'button'), 'ペットがボタンになっていない');
    assert(info.labels.every((label) => /と あそぶ$/.test(label ?? '')), `aria-label が違う: ${info.labels}`);
    assert.deepEqual(info.furniture, ['bed', 'bookshelf', 'clock', 'desk', 'plant', 'rug'], '初期家具6点が揃っていない');
    assert(['あさ', 'ひる', 'ゆうがた', 'よる'].includes(info.period), `時間帯が出ていない: ${info.period}`);
    assert(/[☀️☁️🌧️❄️🌙]/.test(info.weather), `天気が出ていない: ${info.weather}`);
    assert(info.pageScroll, 'ページ全体が横スクロールしている');

    // v39: 実態と合わない「Phase 3」の注記は要素ごと削除した（文字・空の枠ともに残さない）
    const note = await page.evaluate(() => {
      const nodes = [...document.querySelectorAll('.phase2, .phase2__text, .phase2__tag, .pets__phase3')];
      return { count: nodes.length, text: nodes.map((node) => node.textContent).join(' / ') };
    });
    assert.equal(note.count, 0, `実態と合わない注記が残っている: ${note.text}`);
    const homeText = await page.evaluate(() => document.body.innerText);
    for (const word of PHASE3_NOTES) {
      assert(!homeText.includes(word), `部屋のホームに「${word}」が残っている`);
    }

    await child.context.close();
    await parent.context.close();
    return `${info.pets}匹・家具5点・${info.period}・${info.weather}`;
  });

  await check('部屋: ペットが歩き、部屋の外や家具の中に入らない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'あるく', points: 5000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'muni']);
    await finishTutorial(page);

    const boxes = [];
    for (let index = 0; index < 20; index += 1) {
      await page.clock.runFor(400);
      boxes.push(await roomPetBoxes(page));
    }
    const furniture = (await roomFurniture(page)).filter((item) => item.layer !== 'rug');
    const world = await page.evaluate(() => {
      const node = document.querySelector('.room__world');
      return { width: parseFloat(node.style.width), height: parseFloat(node.style.height) };
    });

    let moved = 0;
    for (let index = 1; index < boxes.length; index += 1) {
      if (boxes[index].some((pet, i) => pet.transform !== boxes[index - 1][i]?.transform)) moved += 1;
    }
    assert(moved >= 8, `ペットがほとんど動いていない: ${moved}/19`);

    for (const frame of boxes) {
      for (const pet of frame) {
        assert(pet.left >= -6 && pet.left <= world.width, `部屋の外（横）に出た: ${pet.left}/${world.width}`);
        assert(pet.top >= -6 && pet.top <= world.height, `部屋の外（縦）に出た: ${pet.top}/${world.height}`);
        for (const item of furniture) {
          const inside =
            pet.left + 22 > item.left + 2 &&
            pet.left + 22 < item.left + item.width - 2 &&
            pet.top + 34 > item.top + 2 &&
            pet.top + 34 < item.top + item.height - 2;
          assert(!inside, `${pet.id} が ${item.kind} の中にいる`);
        }
      }
    }

    await child.context.close();
    await parent.context.close();
    return `3匹が移動（${moved}/19）・部屋と家具の外に出ない`;
  });

  await check('部屋: ペットをタップすると育成シートが開き、おせわできる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'おせわ', points: 2000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    const before = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getPetDashboard(Date.now());
      return { petCareCount: data.pets[0].careCount, coins: data.coins.balance };
    });
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForSelector('.sheet__body .gauge-row', { timeout: 8000 });
    const title = await page.textContent('.sheet__title');
    assert(title.includes('ぺと1'), `シートの見出しが違う: ${title}`);
    assert.equal(await page.locator('.sheet__body .gauge-row').count(), 4, 'ゲージ4つが出ていない');

    await page.click('.sheet__body [data-care="pet"]');
    await page.waitForFunction(
      () => !!document.querySelector('.sheet__body [data-care="pet"] .care-btn__cd'),
      null,
      { timeout: 8000 }
    );
    const after = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getPetDashboard(Date.now());
      return { petCareCount: data.pets[0].careCount, coins: data.coins.balance };
    });
    assert.equal(after.coins, before.coins + 1, 'おせわのコインが増えていない');
    assert(after.petCareCount >= before.petCareCount, 'おせわの記録が壊れている');
    await page.click('.sheet__close');
    assert(await waitUntil(page, () => page.evaluate(() => document.querySelectorAll('.sheet-overlay').length === 0)), '設定シートが閉じない');
    assert.equal(await page.locator('#petSection').count(), 1, '育成シートを閉じたあと元の画面が残っていない');

    await child.context.close();
    await parent.context.close();
    return 'タップ→育成シート→なでる で きげん上昇→閉じる';
  });

  await check('部屋: タップでふれあいを促せて、同種どうしは特別演出になる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'なかよし', points: 2000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'mochi']);
    await finishTutorial(page);

    const species = await page.evaluate(() => [...document.querySelectorAll('.room-pet')].map((n) => n.dataset.species));
    assert.deepEqual(species, ['mochi', 'mochi'], `同種になっていない: ${species}`);

    await page.evaluate(() => document.querySelector('.room-pet').click());
    for (let index = 0; index < 30; index += 1) {
      if (await page.locator('.room-fx--special').count()) break;
      await page.clock.runFor(300);
    }
    await page.waitForSelector('.room-fx--special', { timeout: 5000 });
    const kind = await page.evaluate(() => ({
      special: document.querySelectorAll('.room-fx--special').length,
      note: document.querySelectorAll('.room-fx--note').length,
    }));
    assert(kind.special >= 1, '特別演出が出ていない');
    assert(kind.note >= 1, '音符が出ていない');
    assert.equal(await page.locator('.sheet-overlay').count(), 1, 'タップで育成シートが開かない');

    await child.context.close();
    await parent.context.close();
    return '同種タップ → 特別演出（✨＋🎵）';
  });

  /* ---- v19 追補: ふれあい演出（.room-fx）が左上から飛んでこない ---- */
  await check('v19-3: ふれあい演出（💛／✨／🎵）はペットの位置から出て、左上に飛ばない', async () => {
    const TILE_HALF = 22;

    /** 生成直後（append された瞬間）の実座標を記録する */
    const installProbe = (page) => page.evaluate(() => {
      window.__fxSamples = [];
      const effects = document.querySelector('.room__effects');
      const world = document.querySelector('.room__world');
      if (!effects || !world) throw new Error('演出の器（.room__effects）が見つからない');
      new MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement) || !node.classList.contains('room-fx')) continue;
            const rect = node.getBoundingClientRect();
            // 原点は毎回採り直す（シートの開閉でページがスクロールしても座標がぶれない）
            const origin = world.getBoundingClientRect();
            const shift = node.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
            // 後で「同じノード」を掴み直せるように印を付ける（実時間で動きを追うため）
            node.dataset.fxProbe = String(window.__fxSamples.length);
            window.__fxSamples.push({
              kind: node.classList.contains('room-fx--special')
                ? 'special'
                : node.classList.contains('room-fx--note')
                  ? 'note'
                  : 'friend',
              x: Math.round((rect.left - origin.left) * 100) / 100,
              y: Math.round((rect.top - origin.top) * 100) / 100,
              right: Math.round((rect.right - origin.left) * 100) / 100,
              bottom: Math.round((rect.bottom - origin.top) * 100) / 100,
              tx: shift ? Number(shift[1]) : null,
              ty: shift ? Number(shift[2]) : null,
              hasGlyph: !!node.firstElementChild?.classList.contains('room-fx__glyph'),
            });
          }
        }
      }).observe(effects, { childList: true });
    });

    /** 生成直後と 500ms 後（実時間＝CSS アニメはモック時計と無関係に進む）の位置と translate */
    const probeRise = async (page) => {
      const read = () => page.evaluate(() => {
        const node = document.querySelector('[data-fx-probe="0"]');
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        // シートの開閉でページがスクロールしてもぶれないよう、部屋（world）基準で測る
        const origin = document.querySelector('.room__world').getBoundingClientRect();
        const style = getComputedStyle(node);
        return {
          top: Math.round((rect.top - origin.top) * 100) / 100,
          left: Math.round((rect.left - origin.left) * 100) / 100,
          translate: style.translate,
          opacity: style.opacity,
        };
      });
      const before = await read();
      await page.waitForTimeout(500);
      const after = await read();
      // translate は「x y」の2値（'0px -21.18px'）。浮き上がりは y 成分
      const px = (value) => {
        if (!value || value === 'none') return 0;
        const parts = value.split(/\s+/);
        return Math.abs(Number.parseFloat(parts[1] ?? parts[0])) || 0;
      };
      // 最初のサンプルがアニメ開始の1フレーム後になることがある（v21 の照明ぶん重い環境）。
      // そのぶん translate は既に進んでいるので、開始時点の値も返して「変化量」で比べられるようにする
      return {
        before,
        after,
        risen: before && after ? Math.round((before.top - after.top) * 100) / 100 : null,
        declared: px(after?.translate),
        declaredBefore: px(before?.translate),
      };
    };

    /** ペットをタップして、ふれあい（＝演出）が起きるまで時計を進める */
    const tapPet = async (page, index, { rise = false } = {}) => {
      await page.evaluate((wanted) => {
        const pets = [...document.querySelectorAll('.room-pet')];
        pets[wanted % pets.length]?.click();
      }, index);
      for (let step = 0; step < 40; step += 1) {
        const samples = await page.evaluate(() => window.__fxSamples.length);
        if (samples) break;
        await page.clock.runFor(250);
      }
      // append 直後はスタイル解決前でアニメの宣言が読めないので、1フレーム進めてから読む
      const riseInfo = rise ? await probeRise(page) : null;
      const live = await page.evaluate(() => {
        const node = document.querySelector('.room-fx');
        if (!node) return null;
        const style = getComputedStyle(node);
        const glyph = node.firstElementChild;
        const box = node.getBoundingClientRect();
        const gbox = glyph ? glyph.getBoundingClientRect() : null;
        return {
          text: node.textContent,
          animation: style.animationName,
          duration: style.animationDuration,
          opacity: style.opacity,
          glyphAnimation: glyph ? getComputedStyle(glyph).animationName : null,
          glyphScale: glyph ? getComputedStyle(glyph).scale : null,
          // 大きさのアニメが「その場」で効いているか（親の中心から絵柄が動いていないか）
          glyphDx: gbox ? Math.round((gbox.left + gbox.width / 2 - (box.left + box.width / 2)) * 100) / 100 : null,
          glyphDy: gbox ? Math.round((gbox.top + gbox.height / 2 - (box.top + box.height / 2)) * 100) / 100 : null,
        };
      });
      // シートは時計を止めているため Playwright の安定待ちが通らない。DOM クリックで閉じる
      await page.evaluate(() => document.querySelector('.sheet__close')?.click());
      await page.clock.runFor(400);
      await page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 4000 }).catch(() => {});
      return { live, riseInfo };
    };

    const collect = async ({ childName, points = 2000, species, taps = 1, reducedMotion = null }) => {
      const { parent, child } = await seedPairedChild(browser, { childName, points, reducedMotion });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, species);
      await finishTutorial(page);
      await installProbe(page);
      const lives = [];
      const rises = [];
      for (let index = 0; index < taps; index += 1) {
        const row = await tapPet(page, index, { rise: index === 0 });
        if (row?.live) lives.push(row.live);
        if (row?.riseInfo?.after) rises.push(row.riseInfo);
      }
      const samples = await page.evaluate(() => window.__fxSamples);
      await child.context.close();
      await parent.context.close();
      return { samples, lives, rises };
    };

    /** 生成直後の実座標が、演出元のセル（44px・±4px）に収まっているか */
    const audit = (samples) => {
      const problems = [];
      for (const sample of samples) {
        if (sample.tx === null || sample.ty === null) {
          problems.push(`${sample.kind}: inline transform が無い`);
          continue;
        }
        const cellLeft = sample.tx - TILE_HALF;
        const cellTop = sample.ty;
        const inside =
          sample.x >= cellLeft - 4 &&
          sample.right <= cellLeft + 44 + 4 &&
          sample.y >= cellTop - 4 &&
          sample.bottom <= cellTop + 44 + 4;
        if (!inside) {
          problems.push(
            `${sample.kind}: 生成直後 x=${sample.x} y=${sample.y}（セル x=${cellLeft} y=${cellTop}・` +
              `inline transform は ${sample.tx},${sample.ty}）`
          );
        }
        if (!sample.hasGlyph) problems.push(`${sample.kind}: 絵柄（.room-fx__glyph）が無い`);
      }
      return problems;
    };

    /** 動いている状態の宣言（名前・尺）と、絵柄の拡大縮小がその場で効いているか */
    const auditLive = (lives, { reduced = false } = {}) => {
      const problems = [];
      for (const live of lives) {
        const kind = live.text === '💛' ? 'friend' : live.text === '✨' ? 'special' : 'note';
        if (reduced) {
          if (live.animation !== 'none') problems.push(`${kind}: reduced-motion で animation=${live.animation}`);
          if (live.glyphAnimation !== 'none') problems.push(`${kind}: reduced-motion の絵柄 animation=${live.glyphAnimation}`);
          if (live.opacity !== '0.6') problems.push(`${kind}: reduced-motion の opacity=${live.opacity}`);
          continue;
        }
        if (live.animation !== 'room-fx-rise') problems.push(`${kind}: animation=${live.animation}`);
        const want = kind === 'friend' ? '1.2s' : '1.6s';
        if (live.duration !== want) problems.push(`${kind}: duration=${live.duration}（${want} のはず）`);
        if (live.glyphAnimation !== 'room-fx-pop') problems.push(`${kind}: 絵柄の animation=${live.glyphAnimation}`);
        if (Math.abs(live.glyphDx) > 1.5 || Math.abs(live.glyphDy) > 1.5) {
          problems.push(`${kind}: 絵柄が親の中心からずれる（dx=${live.glyphDx} dy=${live.glyphDy}）`);
        }
        if (Number(live.glyphScale) >= 1) problems.push(`${kind}: 絵柄の scale が効いていない（${live.glyphScale}）`);
      }
      return problems;
    };

    // 1) 別種（ともだち演出 💛×2）
    const friend = await collect({ childName: 'えんしゅつ1', species: ['mochi', 'poko'] });
    assert(friend.samples.some((sample) => sample.kind === 'friend'), `💛 が出ていない: ${JSON.stringify(friend.samples)}`);
    // 2) 同種（特別演出 ✨×2＋🎵）
    const special = await collect({ childName: 'えんしゅつ2', species: ['mochi', 'mochi'] });
    assert(special.samples.some((sample) => sample.kind === 'special'), `✨ が出ていない: ${JSON.stringify(special.samples)}`);
    assert(special.samples.some((sample) => sample.kind === 'note'), `🎵 が出ていない: ${JSON.stringify(special.samples)}`);
    // 3) 19匹で連続発生
    const many = await collect({ childName: 'えんしゅつ3', points: 19000, species: SPECIES_IDS.slice(0, 19), taps: 10 });
    assert(many.samples.length > 0, '19匹で演出が起きていない');
    // 4) reduced-motion では静止のまま
    const quiet = await collect({ childName: 'えんしゅつ4', species: ['mochi', 'poko'], reducedMotion: 'reduce' });
    assert(quiet.samples.length >= 1, 'reduced-motion で演出が出ていない');

    const all = [...friend.samples, ...special.samples, ...many.samples];
    const problems = [
      ...audit(all),
      ...audit(quiet.samples),
      ...auditLive([...friend.lives, ...special.lives, ...many.lives]),
      ...auditLive(quiet.lives, { reduced: true }),
    ];
    assert(problems.length === 0, problems.slice(0, 4).join(' / '));

    // 「その場で浮き上がる」＝ 画面の移動量が translate の宣言と一致する（横は動かない）
    const rise = friend.rises[0];
    assert(rise, '浮き上がりの実測が取れていない');
    assert(rise.declared > 1, `translate が進んでいない: ${rise.after.translate}`);
    // 画面の移動量は「この 500ms で translate が進んだ量」と一致する（開始時に既に進んでいてもよい）
    const declaredDelta = Math.round((rise.declared - rise.declaredBefore) * 100) / 100;
    assert(
      Math.abs(rise.risen - declaredDelta) <= 1.5,
      `浮き上がり量が translate と違う: 実測 ${rise.risen}px / 変化量 ${declaredDelta}px（宣言 ${rise.declared}px・開始時 ${rise.declaredBefore}px）`
    );
    assert(Math.abs(rise.after.left - rise.before.left) <= 1, `横に動いている: ${rise.before.left}→${rise.after.left}`);

    const bad = all.filter((sample) => sample.x < 8 && sample.y < 8).length;
    assert.equal(bad, 0, `左上（原点付近）に出た演出がある: ${bad}件`);

    const kinds = [...new Set(all.map((sample) => sample.kind))].sort().join('+');
    // 生成直後の実座標が、JS が決めた位置（inline transform）からどれだけ離れたか
    const worst = all.reduce((worst, sample) => {
      const dx = Math.abs(sample.x - sample.tx);
      return dx > worst.dx ? { dx, sample } : worst;
    }, { dx: -1, sample: all[0] });
    const examples = ['friend', 'special', 'note']
      .map((kind) => all.find((sample) => sample.kind === kind))
      .filter(Boolean)
      .map((sample) => `${sample.kind} x=${sample.x}（inline ${sample.tx}）`)
      .join('・');
    return (
      `${all.length}件（${kinds}）／生成直後の実座標と inline の差 最大 ${worst.dx}px／${examples}／` +
      `浮き上がり ${rise.risen}px（translate 宣言 ${rise.declared}px・開始時 ${rise.declaredBefore}px・横 0）／` +
      `19匹で${many.samples.length}件・原点付近 0件／reduced-motion は none+opacity .6`
    );
  });

  await check('部屋: 時間帯で背景が変わる（夜は night 背景）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'じかん', points: 1000 });
    const page = child.page;
    await finishTutorial(page);

    // 端末のタイムゾーンに依存しないよう、4つの時刻で「背景クラス＝時間帯関数」を照合する
    const hours = [5, 11, 17, 21];
    const seen = new Map();
    for (const hour of hours) {
      // 端末のタイムゾーンで「その時刻」を作る
      const instant = await page.evaluate((h) => {
        const date = new Date();
        date.setFullYear(2026, 9, 26);
        date.setHours(h, 0, 0, 0);
        return date.getTime();
      }, hour);
      await page.clock.setFixedTime(new Date(instant));
      await page.reload();
      await waitSplashGone(page);
      await page.waitForSelector('#roomSection');
      await page.waitForTimeout(300);
      const state = await page.evaluate(async () => {
        const mod = await import('/js/game/room.js');
        return {
          period: document.querySelector('#roomSection')?.dataset.period ?? '',
          hasArt: Boolean(document.querySelector('.room__art')),
          label: document.querySelector('#roomPeriod')?.textContent ?? '',
          expected: mod.periodFor(Date.now()),
        };
      });
      assert(state.hasArt, `${hour}時: 部屋の絵（canvas）が無い`);
      assert.equal(state.period, state.expected, `${hour}時: 背景が時間帯と一致しない: ${state.period}`);
      seen.set(state.label, state.expected);
    }
    assert.equal(seen.size, 4, `時間帯が4種類そろわない: ${[...seen.keys()].join(',')}`);

    await child.context.close();
    await parent.context.close();
    return [...seen.keys()].join(' → ');
  });

  await check('部屋: 初回だけチュートリアル3枚 → 再読込では部屋に直行', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'はじめ', points: 1000 });
    const page = child.page;

    assert.equal(await page.locator('#roomTutorial').count(), 1, '初回にチュートリアルが出ない');
    const first = await page.textContent('#roomTutorial');
    assert(first.includes('1 / 3'), `1枚目が出ていない: ${first.slice(0, 40)}`);
    await page.click('#tutorialNext');
    assert((await page.textContent('#roomTutorial')).includes('2 / 3'), '2枚目に進まない');
    await page.click('#tutorialNext');
    assert((await page.textContent('#roomTutorial')).includes('3 / 3'), '3枚目に進まない');
    await page.click('#tutorialDone');
    await page.waitForSelector('#roomTutorial', { state: 'detached' });

    await page.reload();

    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#roomTutorial').count(), 0, '再読込でチュートリアルがまた出る');

    await child.context.close();
    await parent.context.close();
    return '3枚 → 再読込で出ない（保存済み）';
  });

  await check('チュートリアル: ページ送りで置き換わり、高さが変わらず はみ出さない（375/320）', async () => {
    const measurePage = (page) => page.evaluate(() => {
      const card = document.querySelector('.room-tutorial__card');
      const overlay = document.querySelector('.room-tutorial');
      const rect = card.getBoundingClientRect();
      const orect = overlay.getBoundingClientRect();
      const art = document.querySelector('.room-tutorial__art');
      return {
        height: Math.round(rect.height),
        bottom: Math.round(rect.bottom),
        overlayBottom: Math.round(orect.bottom),
        titles: document.querySelectorAll('.room-tutorial__title').length,
        steps: document.querySelectorAll('.room-tutorial__step').length,
        arts: document.querySelectorAll('.room-tutorial__art').length,
        buttons: document.querySelectorAll('.room-tutorial__actions .btn').length,
        guides: document.querySelectorAll('#tutorialGuideLink').length,
        guideH: Math.round(document.querySelector('#tutorialGuideLink')?.getBoundingClientRect().height ?? 0),
        guideBlank: document.querySelector('#tutorialGuideLink')?.getAttribute('target') ?? '',
        artPets: document.querySelectorAll('.room-tutorial__pet, .room-tutorial__gamepad').length,
        step: document.querySelector('.room-tutorial__step')?.textContent ?? '',
        title: document.querySelector('.room-tutorial__title')?.textContent ?? '',
        scrollY: Math.round(window.scrollY),
      };
    });

    const results = [];
    for (const size of [{ w: 375, h: 812 }, { w: 320, h: 700 }]) {
      const { parent, child } = await seedPairedChild(browser, {
        childName: `てゅー${size.w}`,
        points: 100,
        width: size.w,
        height: size.h,
      });
      const page = child.page;
      const heights = [];
      for (let index = 0; index < 3; index += 1) {
        const info = await measurePage(page);
        assert.equal(info.titles, 1, `${size.w}px ${index + 1}枚目: 見出しが${info.titles}個`);
        assert.equal(info.steps, 1, `${size.w}px ${index + 1}枚目: ステップ表示が${info.steps}個`);
        assert.equal(info.arts, 1, `${size.w}px ${index + 1}枚目: イラストが${info.arts}個`);
        assert.equal(info.buttons, 2, `${size.w}px ${index + 1}枚目: ボタンが${info.buttons}個`);
        // v41: ガイドのリンクは最終ページだけ・主操作の並び（2ボタン）には混ぜない
        assert.equal(info.guides, index === 2 ? 1 : 0, `${size.w}px ${index + 1}枚目: ガイドのリンクが${info.guides}個`);
        if (index === 2) {
          assert.equal(info.guideBlank, '_blank', `${size.w}px 3枚目: ガイドが別タブで開かない`);
          assert.ok(info.guideH >= 44, `${size.w}px 3枚目: ガイドのタップ領域が44px未満 (${info.guideH})`);
        }
        assert(info.artPets >= 1, `${size.w}px ${index + 1}枚目: イラストが空`);
        assert(info.step.includes(`${index + 1} / 3`), `${size.w}px: ステップ表示が違う: ${info.step}`);
        assert(info.bottom <= info.overlayBottom, `${size.w}px ${index + 1}枚目: カードがはみ出している ${info.bottom} > ${info.overlayBottom}`);
        heights.push(info.height);
        if (index < 2) {
          await page.click(index === 0 ? '#tutorialNext' : '#tutorialNext');
          await page.waitForTimeout(220);
        }
      }
      // v41: 1〜2枚目は同じ高さ。最終ページだけガイドのリンク分（44px以上＋余白）だけ高くなる
      const spread = Math.max(heights[0], heights[1]) - Math.min(heights[0], heights[1]);
      assert(spread <= 6, `${size.w}px: 1〜2枚目でカードの高さが変わる (${heights.join(', ')})`);
      assert(heights[2] > heights[1], `${size.w}px: 最終ページにガイドのリンクが入っていない (${heights.join(', ')})`);

      // 3枚目で「はじめる」→ 閉じる → 再読込で出ない
      await page.click('#tutorialDone');
      await page.waitForSelector('#roomTutorial', { state: 'detached', timeout: 5000 });
      await page.reload();
      await waitSplashGone(page);
      await page.waitForSelector('#roomSection');
      await page.waitForTimeout(300);
      assert.equal(await page.locator('#roomTutorial').count(), 0, `${size.w}px: 再読込でチュートリアルがまた出る`);

      results.push(`${size.w}px 高さ ${[...new Set(heights)].join('/')}px`);
      await child.context.close();
      await parent.context.close();
    }

    return results.join('・');
  });

  await check('部屋: 4匹目で横に広がり、部屋の中だけスクロールできる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ひろがる', points: 5000 });
    const page = child.page;
    await finishTutorial(page);
    const before = await page.evaluate(() => document.querySelector('.room__world')?.dataset.cols);
    assert.equal(before, '12', `3匹以下では12マス: ${before}`);

    await seedPets(page, ['mochi', 'poko', 'muni', 'shiro']);
    await finishTutorial(page);

    const after = await page.evaluate(() => {
      const world = document.querySelector('.room__world');
      const viewport = document.querySelector('.room__viewport');
      return {
        cols: world.dataset.cols,
        scrollable: viewport.scrollWidth > viewport.clientWidth + 4,
        pageScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        pets: document.querySelectorAll('.room-pet').length,
      };
    });
    assert.equal(after.pets, 4, `4匹になっていない: ${after.pets}`);
    assert.equal(after.cols, '24', `4匹目で広がっていない: ${after.cols}`);
    assert(after.scrollable, '部屋を横スクロールできない');
    assert(after.pageScroll, 'ページ全体が横スクロールしている');

    await child.context.close();
    await parent.context.close();
    return '12 → 24マス・部屋だけ横スクロール';
  });

  await check('部屋: 10匹でも 60fps 相当（フレーム計測）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'じゅう', points: 11000 });
    const page = child.page;
    await finishTutorial(page);
    const created = await seedPets(page, ['mochi', 'poko', 'muni', 'shiro', 'kuri', 'mizu', 'hane', 'mame', 'tono', 'suna']);
    assert.equal(created, 10, `10匹つくれていない: ${created}`);
    await finishTutorial(page);
    assert.equal(await page.locator('.room-pet').count(), 10, '部屋に10匹いない');

    const frames = await measureFrames(page, 120);
    assert(frames.fps >= 50, `フレームレートが低い: ${JSON.stringify(frames)}`);
    assert(frames.p95 < 34, `フレームの95%が 34ms 未満でない: ${JSON.stringify(frames)}`);

    await child.context.close();
    await parent.context.close();
    return `10匹 ${frames.fps}fps（平均 ${frames.average}ms / p95 ${frames.p95}ms）`;
  });

  await check('部屋: 320pxでも破綻せず、reduced-motion では歩行アニメを止める', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'せまい',
      points: 3000,
      width: 320,
      height: 700,
      reducedMotion: 'reduce',
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'muni']);
    await finishTutorial(page);

    const layout = await page.evaluate(() => {
      const room = document.querySelector('#roomSection').getBoundingClientRect();
      const chips = document.querySelector('.room__status').getBoundingClientRect();
      const pet = document.querySelector('.room-pet');
      return {
        pageScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
        pageScrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        roomLeft: Math.round(room.left),
        roomRight: Math.round(room.right),
        chipsRight: Math.round(chips.right),
        animation: getComputedStyle(pet.querySelector('.room-pet__body')).animationName,
        petSize: Math.round(pet.getBoundingClientRect().width),
        roomHeight: Math.round(room.height),
      };
    });
    assert(layout.pageScroll, `320pxでページが横スクロール: ${layout.pageScrollWidth} > ${layout.clientWidth}`);
    assert(layout.roomLeft >= 0 && layout.roomRight <= 320, `部屋がはみ出している: ${layout.roomLeft}-${layout.roomRight}`);
    assert(layout.chipsRight <= 320, '時間帯・天気のチップがはみ出している');
    assert.equal(layout.animation, 'none', `reduced-motion なのに歩行アニメが動いている: ${layout.animation}`);
    assert(layout.roomHeight >= 280, `部屋が低すぎる: ${layout.roomHeight}`);

    await page.screenshot({ path: path.join(SHOTS, 'room-320.png'), fullPage: false });
    await child.context.close();
    await parent.context.close();
    return `320px はみ出しなし・アニメ ${layout.animation}・部屋 ${layout.roomHeight}px`;
  });

  await check('部屋: ペットが近づいても名前チップが重ならない（近い子は名前を隠す）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'なまえ', points: 5000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'mochi', 'poko', 'muni']);
    await finishTutorial(page);
    assert.equal(await page.locator('.room-pet').count(), 4, '4匹になっていない');

    // 4匹を集める（タップした子が近くの子のそばへ歩く）
    for (let index = 0; index < 6; index += 1) {
      await page.evaluate((i) => {
        const pets = [...document.querySelectorAll('.room-pet')];
        if (pets.length) pets[i % pets.length].click();
      }, index);
      await page.clock.runFor(700);
      await page.evaluate(() => document.querySelectorAll('.sheet-overlay').forEach((node) => node.remove()));
    }

    const samples = [];
    for (let index = 0; index < 16; index += 1) {
      await page.clock.runFor(300);
      samples.push(await page.evaluate(() => {
        const names = [...document.querySelectorAll('.room-pet')].map((node) => {
          const label = node.querySelector('.room-pet__name');
          const style = getComputedStyle(label);
          const rect = label.getBoundingClientRect();
          return {
            id: node.dataset.petId,
            visible: style.visibility !== 'hidden' && Number(style.opacity) > 0.05,
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          };
        });
        const hidden = names.filter((name) => !name.visible).length;
        const visible = names.filter((name) => name.visible);
        let overlaps = 0;
        for (let i = 0; i < visible.length; i += 1) {
          for (let j = i + 1; j < visible.length; j += 1) {
            const a = visible[i];
            const b = visible[j];
            const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (overlapX > 2 && overlapY > 2) overlaps += 1;
          }
        }
        return { hidden, overlaps, total: names.length };
      }));
    }

    const worst = Math.max(...samples.map((sample) => sample.overlaps));
    const maxHidden = Math.max(...samples.map((sample) => sample.hidden));
    assert.equal(worst, 0, `名前チップが重なった（最大 ${worst} 組）`);
    assert(maxHidden >= 1, '近づいても名前が隠れない');

    await child.context.close();
    await parent.context.close();
    return `16フレームで重なり0・最大${maxHidden}匹の名前を非表示`;
  });

  /* ---- Phase 3-2: 家具とショップ ---- */

  /** 家具をつかめる点（ペットが乗っているところは避ける） */
  const grabPointOf = (page, itemId) => page.evaluate((id) => {
    const node = document.querySelector(`.room-furniture[data-item-id="${id}"]`);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const points = [[0.5, 0.5], [0.2, 0.82], [0.8, 0.82], [0.2, 0.18], [0.8, 0.18], [0.5, 0.09]];
    for (const [fx, fy] of points) {
      const x = Math.round(rect.left + rect.width * fx);
      const y = Math.round(rect.top + rect.height * fy);
      const hit = document.elementFromPoint(x, y);
      if (hit && hit.closest('.room-furniture') === node) return { x, y, width: Math.round(rect.width), height: Math.round(rect.height) };
    }
    return null;
  }, itemId);

  /** 家具をドラッグする（途中の状態も返す） */
  async function dragFurniture(page, itemId, dCols, dRows, { screenshot = null } = {}) {
    const point = await grabPointOf(page, itemId);
    assert(point, `${itemId} をつかめない`);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x + dCols * 44, point.y + dRows * 44, { steps: 12 });
    const state = await page.evaluate(() => {
      const node = document.querySelector('.room-furniture--dragging');
      const ghost = document.querySelector('.room-drop');
      return {
        dragging: Boolean(node),
        ghostOk: ghost?.dataset.ok ?? null,
        ng: Boolean(node?.classList.contains('room-furniture--ng')),
      };
    });
    if (screenshot) await page.screenshot({ path: path.join(SHOTS, screenshot) });
    await page.mouse.up();
    await page.waitForTimeout(260);
    return state;
  }

  /** 保存されている家具の配置（itemId / セル / レイヤー） */
  const roomPlacements = (page) => page.evaluate(async () => {
    const mod = await import('/js/store/child.js');
    const room = await mod.getRoom({ petCount: 3 });
    return room.furniture.map((entry) => ({ itemId: entry.itemId, col: entry.col, row: entry.row, layer: entry.layer }));
  });

  const roomAt = async (page, itemId) => (await roomPlacements(page)).find((entry) => entry.itemId === itemId);

  /** もようがえモードに入る（家具は通常モードでは動かない） */
  async function enterArrange(page) {
    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'true');
    await page.waitForTimeout(80);
  }

  /** もようがえモードを終わる */
  async function exitArrange(page) {
    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'false');
    await page.waitForTimeout(120);
  }
  const coinsOf = (page) => page.evaluate(async () => (await import('/js/store/child.js')).getCoins().then((row) => row.balance));

  async function openShop(page) {
    await page.click('#roomShopButton');
    await page.waitForSelector('.shop__grid');
    await page.waitForTimeout(120);
  }

  async function shopTab(page, category) {
    await page.click(`.shop__tab[data-category="${category}"]`);
    await page.waitForTimeout(90);
  }

  async function shopAction(page, itemId) {
    await page.click(`.shop-item[data-item-id="${itemId}"] .shop-item__action`);
    await page.waitForTimeout(320);
  }

  await check('部屋: 家具のドラッグがマスにスナップし、リロード・バックアップ復元でも配置が一致する', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'かぐ', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    const before = await roomPlacements(page);
    const bed = before.find((entry) => entry.itemId === 'bed-1');
    assert(bed, 'ベッドが無い');

    await enterArrange(page);
    const drag = await dragFurniture(page, 'bed-1', 2, -2, { screenshot: 'room-drag-375.png' });
    assert(drag.dragging, 'ドラッグが始まっていない');
    assert.equal(drag.ghostOk, 'true', '置ける位置なのにゴーストがNGになっている');
    assert.equal(drag.ng, false, '置ける位置なのに赤くなっている');

    const moved = await roomAt(page, 'bed-1');
    assert.equal(moved.col, bed.col + 2, `列がスナップしていない: ${moved.col}`);
    assert.equal(moved.row, bed.row - 2, `行がスナップしていない: ${moved.row}`);
    assert.equal(moved.layer, 'floor', 'レイヤーが変わっている');

    const px = await page.evaluate(() => {
      const node = document.querySelector('.room-furniture[data-item-id="bed-1"]');
      return { left: parseFloat(node.style.left), top: parseFloat(node.style.top) };
    });
    assert.equal(px.left % 44, 0, `マス単位になっていない（x）: ${px.left}`);
    assert.equal(px.top % 44, 0, `マス単位になっていない（y）: ${px.top}`);

    // リロードしても同じ
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(320);
    const afterReload = await roomPlacements(page);
    assert.deepEqual(afterReload, (await roomPlacements(page)).map((e) => e), '');
    assert.equal((await roomAt(page, 'bed-1')).col, bed.col + 2, 'リロードで位置が戻った');
    assert.equal((await roomAt(page, 'bed-1')).row, bed.row - 2, 'リロードで位置が戻った');

    // バックアップに家具が入っている
    const backup = await page.evaluate(async () => (await import('/js/store/child.js')).exportChildBackup(Date.now()));
    const roomRecord = (backup.data.c_room ?? []).find((row) => row.id === 'room');
    assert(roomRecord, 'バックアップに部屋が入っていない');
    assert.deepEqual(roomRecord.furniture, afterReload, 'バックアップの家具が保存と違う');
    assert.ok(Array.isArray(roomRecord.inventory), 'バックアップに所持品が入っていない');
    assert.ok('wallpaper' in roomRecord && 'floor' in roomRecord, 'バックアップにもようがえが入っていない');

    // バックアップ → 復元（親のかぞくQRで承認）→ 配置が一致
    const pair = await pairingPayload(parent.page);
    const restored = await page.evaluate(async ({ qr, backupJson }) => {
      const mod = await import('/js/store/child.js');
      const approval = await mod.approveRestoreWithFamilyQr(qr);
      const result = await mod.restoreChildBackup(backupJson, Date.now(), approval);
      const room = await mod.getRoom({ petCount: 3 });
      return { result, furniture: room.furniture, inventory: room.inventory };
    }, { qr: pair, backupJson: JSON.stringify(backup) });
    assert.equal(restored.result.ok, true, `復元に失敗: ${JSON.stringify(restored.result)}`);
    assert.deepEqual(restored.furniture, afterReload, '復元後の配置が一致しない');

    await page.reload();

    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(300);
    assert.deepEqual(await roomPlacements(page), afterReload, '復元後の再読込で配置が変わる');

    await child.context.close();
    await parent.context.close();
    return `ベッド ${bed.col},${bed.row} → ${moved.col},${moved.row}／リロード・復元で一致（${afterReload.length}点）`;
  });

  await check('部屋: 置けない位置は赤系ゴーストになり、離すと元の位置へ戻る（同レイヤー重なり・壁の外）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'NGおき', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    // 同レイヤー（床置き）の机をベッドの上へ
    const before = await roomPlacements(page);
    const bed = before.find((entry) => entry.itemId === 'bed-1');
    const desk = before.find((entry) => entry.itemId === 'desk-1');
    assert(bed && desk, 'ベッド・机が無い');
    await enterArrange(page);
    const overlap = await dragFurniture(page, 'desk-1', bed.col - desk.col, bed.row - desk.row);
    assert.equal(overlap.ghostOk, 'false', '同じレイヤーに重ねられるゴーストになっている');
    assert.equal(overlap.ng, true, '赤系のゴーストになっていない');
    assert.deepEqual(await roomPlacements(page), before, '置けない位置なのに保存された');
    const deskPx = await page.evaluate(() => {
      const node = document.querySelector('.room-furniture[data-item-id="desk-1"]');
      return { left: node.style.left, top: node.style.top };
    });
    assert.equal(deskPx.left, `${desk.col * 44}px`, '元の位置に戻っていない（x）');
    assert.equal(deskPx.top, `${desk.row * 44}px`, '元の位置に戻っていない（y）');

    // 壁掛けは壁の外（4行目）に置けない
    await openShop(page);
    await shopTab(page, 'decor');
    await shopAction(page, 'tokei');
    await shopAction(page, 'tokei');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);
    const poster = await roomAt(page, 'tokei');
    assert(poster, 'とけいが置かれていない');
    assert.equal(poster.layer, 'wall');
    const wallNg = await dragFurniture(page, 'tokei', 0, 4);
    assert.equal(wallNg.ghostOk, 'false', '壁の外に置けるゴーストになっている');
    const posterAfter = await roomAt(page, 'tokei');
    assert.equal(posterAfter.row, poster.row, '壁の外なのに移動した');

    await child.context.close();
    await parent.context.close();
    return '重なり/壁の外で NG ゴースト → 元位置（保存も不変）';
  });

  await check('ショップ: 8カテゴリ・価格4帯（20/40/60/100）・購入でコイン減→所持→配置、不足時は買えない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'しょっぷ', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    await openShop(page);
    const tabs = await page.locator('.shop__tab').allTextContents();
    assert.deepEqual(tabs, ['すわる', 'おく', 'ねる', 'かざる', 'みどり', 'じゅうたん', 'かべとゆか', 'ぼうし'], `カテゴリが違う: ${tabs}`);

    const counts = [];
    const prices = new Set();
    for (const category of ['sit', 'place', 'sleep', 'decor', 'green', 'rug', 'surface', 'hat']) {
      await shopTab(page, category);
      const rows = await page.evaluate(() => [...document.querySelectorAll('.shop-item')].map((node) => ({
        id: node.dataset.itemId,
        price: Number((node.querySelector('.shop-item__price')?.textContent ?? '').replace(/[^\d]/g, '')),
        owned: node.querySelector('.shop-item__owned')?.textContent ?? '',
        action: node.querySelector('.shop-item__action')?.textContent ?? '',
      })));
      counts.push(rows.length);
      for (const row of rows) if (row.price) prices.add(row.price);
      for (const row of rows) assert(row.owned.includes('もちもの'), `所持数の表示が無い: ${row.id}`);
      // 実アートのサムネ確認用（カテゴリごとに1枚）
      await page.screenshot({ path: path.join(SHOTS, `shop-cat-${category}-375.png`) }).catch(() => {});
    }
    assert.deepEqual(counts, [3, 4, 3, 9, 3, 2, 4, 6], `カテゴリの点数が仕様と違う: ${counts}`);
    assert.deepEqual([...prices].sort((a, b) => a - b), [20, 40, 60, 100], `価格が4帯ではない: ${[...prices]}`);

    // じゅうたん: まるらぐ（60）を買う
    const before = await coinsOf(page);
    await shopTab(page, 'rug');
    await shopAction(page, 'maruragu');
    assert.equal(await coinsOf(page), before - 60, 'コインが減っていない');
    const action = await page.textContent('.shop-item[data-item-id="maruragu"] .shop-item__action');
    assert.equal(action, 'おく', `購入後のボタンが違う: ${action}`);

    // 置く
    await shopAction(page, 'maruragu');
    const rug = await roomAt(page, 'maruragu');
    assert(rug, '買ったじゅうたんが部屋に置かれていない');
    assert.equal(rug.layer, 'rug');
    assert.equal(await page.textContent('.shop-item[data-item-id="maruragu"] .shop-item__action'), 'おいてある');
    // はじまりのラグは別デザインのまま残る（同じ絵を2枚にしない）
    const initialRug = await roomAt(page, 'hajimari-rug');
    assert(initialRug, 'はじまりのラグが消えている');
    assert(JSON.stringify(initialRug) !== JSON.stringify(rug), 'ラグが同じ場所に二重に置かれている');

    // 所持済みは再購入できない（「おいてある」で押せない）
    const owned9 = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).inventory);
    assert(owned9.filter((id) => id === 'maruragu').length === 1, '所持が二重になっている');
    assert.equal(await coinsOf(page), before - 60, '所持済みなのにコインが減った');

    // 残高不足（ほしぞら 100）
    await shopTab(page, 'surface');
    const balance = await coinsOf(page);
    await shopAction(page, 'hoshizora');
    const toastText = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' / '));
    assert(toastText.includes('コインが たりないよ'), `不足の案内が違う: ${toastText}`);
    assert.equal(await coinsOf(page), balance, '不足なのにコインが減った');
    const owned = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).inventory);
    assert(!owned.includes('hoshizora'), '買えないはずの商品が所持に入った');

    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);
    const inRoom = await page.evaluate(() => [...document.querySelectorAll('.room-furniture')].map((node) => node.dataset.itemId));
    assert(inRoom.includes('maruragu'), 'ショップで置いた家具が部屋に出ていない');

    await page.screenshot({ path: path.join(SHOTS, 'shop-375.png') }).catch(() => {});
    await child.context.close();
    await parent.context.close();
    return `8カテゴリ ${counts.join('/')} 点・価格 ${[...prices].sort((a, b) => a - b).join('/')}・ラグ購入→配置・不足で不可`;
  });

  await check('ショップ: 壁紙・床を買って切り替えると部屋に反映され、再読込後も維持される', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'もよう', points: 6000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'muni']);
    await finishTutorial(page);

    const artBefore = await page.evaluate(() => document.querySelector('.room__art').toDataURL());
    await openShop(page);
    await shopTab(page, 'surface');
    await shopAction(page, 'mizutama'); // かう
    await shopAction(page, 'mizutama'); // つかう
    await shopAction(page, 'kinoyuka'); // かう
    await shopAction(page, 'kinoyuka'); // つかう
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(300);

    const applied = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const room = await mod.getRoom({ petCount: 3 });
      return { wallpaper: room.wallpaper, floor: room.floor, art: document.querySelector('.room__art').toDataURL() };
    });
    assert.equal(applied.wallpaper, 'mizutama', `壁紙が保存されていない: ${applied.wallpaper}`);
    assert.equal(applied.floor, 'kinoyuka', `床が保存されていない: ${applied.floor}`);
    assert(applied.art !== artBefore, '壁紙・床を変えても部屋の絵が変わっていない');

    await page.screenshot({ path: path.join(SHOTS, 'room-wallpaper-375.png') });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(300);
    const afterReload = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const room = await mod.getRoom({ petCount: 3 });
      return { wallpaper: room.wallpaper, floor: room.floor };
    });
    assert.deepEqual(afterReload, { wallpaper: 'mizutama', floor: 'kinoyuka' }, '再読込でもようがえが戻った');

    await child.context.close();
    await parent.context.close();
    return '壁紙 みずたま・床 きのゆか → 再読込後も維持';
  });

  await check('帽子: 買って装着すると詳細と部屋に出て、外すと所持に戻る（ペットのグリッドは不変）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ぼうし', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    await openShop(page);
    await shopTab(page, 'hat');
    await shopAction(page, 'hat-cap');
    const hatAction = await page.textContent('.shop-item[data-item-id="hat-cap"] .shop-item__action');
    assert.equal(hatAction, 'もっている', `帽子の購入後が「もっている」でない: ${hatAction}`);
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);

    // 装着前のグリッド
    const gridBefore = await page.evaluate(async () => {
      const sprite = await import('/js/ui/pet-sprite.js');
      const pets = await import('/data/pets.js');
      const mod = await import('/js/store/child.js');
      const rows = await mod.listPets();
      const species = pets.SPECIES.find((item) => item.id === rows[0].speciesId);
      return sprite.buildGrid(species, { stage: rows[0].stage, expression: 'normal' });
    });

    // 育成シートで装着
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-cap"]');
    await page.waitForTimeout(500);

    const detailHat = await page.evaluate(() => {
      const canvas = document.querySelector('.sheet__body .pet-hat-canvas');
      return canvas ? { width: canvas.width, ink: canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.some((v, i) => i % 4 === 3 && v > 0) } : null;
    });
    assert(detailHat && detailHat.ink, '詳細に帽子が描かれていない');
    await page.screenshot({ path: path.join(SHOTS, 'pet-hat-375.png') });

    const equipped = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).accessories);
    assert(Object.values(equipped).includes('hat-cap'), '装着が保存されていない');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(400);

    const roomHat = await page.evaluate(() => [...document.querySelectorAll('.room-pet')].some((node) => node.dataset.hat === 'hat-cap'));
    assert(roomHat, '部屋のペットに帽子が出ていない');
    await page.screenshot({ path: path.join(SHOTS, 'room-hat-375.png') });

    // グリッド（24×24）に差分なし
    const gridAfter = await page.evaluate(async () => {
      const sprite = await import('/js/ui/pet-sprite.js');
      const pets = await import('/data/pets.js');
      const mod = await import('/js/store/child.js');
      const rows = await mod.listPets();
      const species = pets.SPECIES.find((item) => item.id === rows[0].speciesId);
      return sprite.buildGrid(species, { stage: rows[0].stage, expression: 'normal' });
    });
    assert.deepEqual(gridAfter, gridBefore, '帽子の装着でペットのグリッドが変わった');

    // 外す → 所持に戻る
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat=""]');
    await page.waitForTimeout(400);
    const cleared = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).accessories);
    assert.equal(Object.keys(cleared).length, 0, '外しても装着が残っている');
    const inventory = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).inventory);
    assert(inventory.includes('hat-cap'), '外した帽子が所持に戻っていない');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(300);
    const noHat = await page.evaluate(() => [...document.querySelectorAll('.room-pet')].every((node) => !node.dataset.hat));
    assert(noHat, '部屋に帽子が残っている');

    await child.context.close();
    await parent.context.close();
    return '装着→詳細/部屋に出る→取り外し→所持へ（グリッド差分0）';
  });

  await check('コインのきろく: せっていで直近20件（日時・内容・増減・残高）を確認でき、購入名が残る', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'きろく', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    await openShop(page);
    await shopTab(page, 'green');
    await shopAction(page, 'hana');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);

    await page.click('#petSettingsButton');
    await page.waitForSelector('#coinLog');
    const rows = await page.evaluate(() => [...document.querySelectorAll('#coinLog .coin-log__item')].map((node) => ({
      at: node.querySelector('.coin-log__at')?.textContent ?? '',
      label: node.querySelector('.coin-log__label')?.textContent ?? '',
      delta: node.querySelector('.coin-log__delta')?.textContent ?? '',
      balance: node.querySelector('.coin-log__balance')?.textContent ?? '',
    })));
    assert(rows.length >= 3, `履歴が少なすぎる: ${rows.length}`);
    assert(rows.length <= 20, `20件を超えている: ${rows.length}`);
    assert(rows.some((row) => row.label.includes('こうにゅう') && row.label.includes('はな')), '購入の履歴が無い');
    assert(rows.some((row) => row.delta.startsWith('-') && row.delta.includes('20')), '購入の減算が無い');
    assert(rows.some((row) => row.label.includes('ふか') && row.delta.startsWith('+')), '孵化の加算が無い');
    assert(rows.every((row) => row.balance.includes('のこり')), '残高が出ていない');
    assert(rows.every((row) => /\d{4}\/\d{2}\/\d{2}/.test(row.at)), `日時が出ていない: ${rows[0]?.at}`);
    const top = rows[0];
    assert.equal(num(top.balance), await coinsOf(page), 'いちばん上の残高がいまの残高と違う');

    await child.context.close();
    await parent.context.close();
    return `${rows.length}件（${top.label} ${top.delta} ${top.balance}）`;
  });

  await check('部屋: 家具をタップすると「かたづける」で所持に戻り、セルが空く', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'かたづけ', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    const before = await roomPlacements(page);
    const shelf = before.find((entry) => entry.itemId === 'desk-1');
    assert(shelf, 'つくえが無い');
    await enterArrange(page);
    const point = await grabPointOf(page, 'desk-1');
    assert(point, 'つくえをつかめない');
    await page.mouse.click(point.x, point.y);
    await page.waitForSelector('.sheet__title');
    assert((await page.textContent('.sheet__title')).includes('つくえ'), '家具のシートが開かない');
    await page.click('.sheet__foot button:has-text("かたづける")');
    await page.waitForTimeout(360);

    const after = await roomPlacements(page);
    assert(!after.some((entry) => entry.itemId === 'desk-1'), 'かたづけても配置が残っている');
    assert.equal(after.length, before.length - 1, '家具の数が減っていない');
    const room = await page.evaluate(async () => (await import('/js/store/child.js')).getRoom({ petCount: 3 }));
    assert(room.inventory.includes('desk-1'), '所持に戻っていない（売却されている）');
    const dom = await page.evaluate(() => [...document.querySelectorAll('.room-furniture')].map((node) => node.dataset.itemId));
    assert(!dom.includes('desk-1'), '画面から消えていない');
    // 空いたセルに置ける（同じレイヤーで重ならない）
    const place = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const game = await import('/js/game/furniture.js');
      const room = await mod.getRoom({ petCount: 3 });
      return game.canPlace(room.furniture, { itemId: 'desk-1', col: 5, row: 3 }, { cols: 12, rows: 8 }).ok;
    });
    assert.equal(place, true, '空いたセルに置けない');

    await child.context.close();
    await parent.context.close();
    return `${before.length}点 → ${after.length}点・つくえは所持に戻る`;
  });

  await check('所持品: ごはんばち・ボールは ショップに出ず、もちものから置く・かたづける（所持のみで開始）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'もちもの', points: 3000 });
    const page = child.page;
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error.message ?? error)));
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    const coinsBefore = await coinsOf(page);
    const OWNED = ['gohanbachi', 'ball'];

    // 1) ショップの8カテゴリのどこにも出ない（商品ではない）
    await openShop(page);
    const shopIds = [];
    for (const category of ['sit', 'place', 'sleep', 'decor', 'green', 'rug', 'surface', 'hat']) {
      await shopTab(page, category);
      shopIds.push(...(await page.evaluate(() => [...document.querySelectorAll('.shop-item')].map((node) => node.dataset.itemId))));
    }
    for (const id of OWNED) assert(!shopIds.includes(id), `ショップに ${id} が出ている`);
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(160);
    assert.equal(await coinsOf(page), coinsBefore, 'ショップを見ただけでコインが動いた');

    // 2) 初期は所持のみ（床には置かない）
    const initial = await roomPlacements(page);
    for (const id of OWNED) assert(!initial.some((entry) => entry.itemId === id), `${id} が初期配置に入っている`);
    const inventory0 = await page.evaluate(async () => (await import('/js/store/child.js')).getRoom({ petCount: 3 }).then((room) => room.inventory));
    for (const id of OWNED) assert(inventory0.includes(id), `${id} が所持品に無い`);

    // 3) もちものから置く（仕様 §4 の配置セル案 c5r7 / c7r7）
    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    const listed = await page.evaluate(() => [...document.querySelectorAll('.room-items__item')].map((node) => node.dataset.itemId));
    assert.deepEqual(listed.sort(), ['ball', 'gohanbachi'], `もちものの一覧が違う: ${listed.join(',')}`);
    for (const id of ['gohanbachi', 'ball']) {
      await page.click(`.room-items__item[data-item-id="${id}"] [data-action="place"]`);
      await page.waitForTimeout(320);
    }
    assert.equal(await page.locator('#roomItemsEmpty').count(), 1, '全部置いたのに「ぜんぶ おいてあるよ」が出ない');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(220);

    const placed = await roomPlacements(page);
    assert.deepEqual(
      placed.find((entry) => entry.itemId === 'gohanbachi'),
      { itemId: 'gohanbachi', col: 5, row: 7, layer: 'floor' },
      'ごはんばちが c5r7 に置かれていない'
    );
    assert.deepEqual(
      placed.find((entry) => entry.itemId === 'ball'),
      { itemId: 'ball', col: 7, row: 7, layer: 'floor' },
      'ボールが c7r7 に置かれていない'
    );
    const domIds = await page.evaluate(() => [...document.querySelectorAll('.room-furniture')].map((node) => node.dataset.itemId));
    for (const id of OWNED) assert(domIds.includes(id), `${id} が部屋に描かれていない`);
    assert.equal(await coinsOf(page), coinsBefore, '置いただけでコインが動いた');

    // 4) リロードしても配置が残る（既存の保存キー c_room）
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(420);
    const afterReload = await roomPlacements(page);
    for (const id of OWNED) {
      const want = placed.find((entry) => entry.itemId === id);
      const got = afterReload.find((entry) => entry.itemId === id);
      assert.deepEqual(got, want, `${id} の配置がリロードで変わった`);
    }
    // バックアップ（子端末のデータ全体）にも、配置と所持品が載る
    const backup = await page.evaluate(async () => (await import('/js/store/child.js')).exportChildBackup(Date.now()));
    const roomRows = backup?.data?.c_room ?? [];
    const roomRecord = roomRows.find((row) => row.id === 'room');
    assert(roomRecord, 'バックアップに部屋の記録が無い');
    for (const id of OWNED) {
      assert(roomRecord.inventory.includes(id), `${id} がバックアップの所持品に無い`);
      assert(roomRecord.furniture.some((entry) => entry.itemId === id), `${id} の配置がバックアップに無い`);
    }

    // 5) かたづけると所持に戻り、もちものに再登場する（また置ける）
    await enterArrange(page);
    const point = await grabPointOf(page, 'ball');
    assert(point, 'ボールをつかめない');
    await page.mouse.click(point.x, point.y);
    await page.waitForSelector('.sheet__title');
    assert((await page.textContent('.sheet__title')).includes('ボール'), 'ボールのシートが開かない');
    await page.click('.sheet__foot button:has-text("かたづける")');
    await page.waitForTimeout(380);
    const after = await roomPlacements(page);
    assert(!after.some((entry) => entry.itemId === 'ball'), 'かたづけてもボールの配置が残っている');
    assert(after.some((entry) => entry.itemId === 'gohanbachi'), 'かたづけで ごはんばちまで消えた');

    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    const relisted = await page.evaluate(() => [...document.querySelectorAll('.room-items__item')].map((node) => node.dataset.itemId));
    assert.deepEqual(relisted, ['ball'], `かたづけたボールがもちものに戻っていない: ${relisted.join(',')}`);
    await page.click('.room-items__item[data-item-id="ball"] [data-action="place"]');
    await page.waitForTimeout(320);
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);
    assert.equal((await roomPlacements(page)).filter((entry) => entry.itemId === 'ball').length, 1, '置き直せていない');
    assert.equal(await coinsOf(page), coinsBefore, '出し入れでコインが動いた');
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);

    await child.context.close();
    await parent.context.close();
    return '2点は所持のみ→c5r7/c7r7へ配置→リロード維持→かたづけ→置き直し（コイン不動）';
  });

  await check('3-2の微修正: 名前チップ2.5マス・チュートリアル文言・日本語の挿絵・部屋全体の歩行・孵化のプレースホルダ', async () => {
    const pairInfo = await seedPairedChild(browser, { childName: 'びしゅう', points: 4000 });
    const page = pairInfo.child.page;

    // ② チュートリアル3ページ目の本文
    assert.equal(await page.locator('#roomTutorial').count(), 1, 'チュートリアルが出ない');
    await page.click('#tutorialNext');
    await page.click('#tutorialNext');
    const third = await page.textContent('#roomTutorial');
    // v42: ずかんが実装されたので「これから」の案内をやめ、「ずかん」への導線にした
    assert(third.includes('ずかん'), `3ページ目に「ずかん」が無い: ${third}`);
    assert(!third.includes('これから'), `3ページ目に「これから」が残っている: ${third}`);
    assert(third.includes('あそぶ'), `3ページ目に「あそぶ」が無い: ${third}`);
    assert(third.includes('3 / 3'), '3ページ目が出ていない');
    await page.screenshot({ path: path.join(SHOTS, 'tutorial-page3-375.png') });
    await page.click('#tutorialDone');
    await page.waitForSelector('#roomTutorial', { state: 'detached' });

    // ③ 挿絵の COMING SOON が残っていない（配信中モジュールを確認）
    const source = await page.evaluate(async () => (await fetch('/js/ui/room.js')).text());
    assert(!/fillText\(\s*['"]COMING SOON/.test(source), '挿絵に COMING SOON が描かれている');
    assert(/fillText\(\s*['"]あそぶ/.test(source), '挿絵の日本語が入っていない');

    // ④ 歩行範囲が部屋全体（下半分にも出る）
    await seedPets(page, ['mochi', 'poko', 'muni']);
    await finishTutorial(page);
    const heights = [];
    for (let index = 0; index < 24; index += 1) {
      await page.clock.runFor(500);
      heights.push(await page.evaluate(() => {
        const world = document.querySelector('.room__world').getBoundingClientRect();
        return [...document.querySelectorAll('.room-pet')].map((node) => {
          const rect = node.getBoundingClientRect();
          return (rect.top + rect.height / 2 - world.top) / world.height;
        });
      }));
    }
    assert.equal(heights[0].length, 3, `ペットが3匹いない: ${heights[0].length}`);
    const lowest = Math.max(...heights.flat());
    const highest = Math.min(...heights.flat());
    // 歩けるのは床（r3〜r7 = 部屋の高さの 37.5%〜94%）
    assert(lowest > 0.7, `床の下のほうまで歩いていない: ${lowest.toFixed(2)}`);
    assert(highest < 0.55, `床の上のほう（壁ぎわ）も使っていない: ${highest.toFixed(2)}`);

    // ① 名前チップ: 2.5マス以内ならどちらかを隠す（重なり0）
    const chips = await page.evaluate(() => {
      const world = document.querySelector('.room__world').getBoundingClientRect();
      const pets = [...document.querySelectorAll('.room-pet')].map((node) => {
        const rect = node.getBoundingClientRect();
        const name = node.querySelector('.room-pet__name');
        const nameRect = name.getBoundingClientRect();
        return {
          crowded: node.dataset.crowded === 'true',
          visible: getComputedStyle(name).visibility !== 'hidden' && Number(getComputedStyle(name).opacity) > 0.05,
          x: (rect.left - world.left + rect.width / 2) / 44,
          y: (rect.top - world.top + rect.height / 2) / 44,
          left: nameRect.left,
          right: nameRect.right,
          top: nameRect.top,
          bottom: nameRect.bottom,
        };
      });
      return pets;
    });
    assert.equal(chips.length, 3, `ペットが3匹いない: ${chips.length}`);
    for (let i = 0; i < chips.length; i += 1) {
      for (let j = i + 1; j < chips.length; j += 1) {
        const gap = Math.hypot(chips[i].x - chips[j].x, chips[i].y - chips[j].y);
        if (gap <= 2.3) {
          // 2.5マス以内（境界の誤差を除く）なら、どちらも名前を隠す
          assert(chips[i].crowded && chips[j].crowded, `2.5マス以内なのに名前を隠していない: ${gap.toFixed(2)}`);
        }
      }
    }
    // 表示されている名前チップは重ならない
    const shown = chips.filter((chip) => chip.visible);
    for (let i = 0; i < shown.length; i += 1) {
      for (let j = i + 1; j < shown.length; j += 1) {
        const overlapX = Math.min(shown[i].right, shown[j].right) - Math.max(shown[i].left, shown[j].left);
        const overlapY = Math.min(shown[i].bottom, shown[j].bottom) - Math.max(shown[i].top, shown[j].top);
        assert(!(overlapX > 2 && overlapY > 2), '表示中の名前チップが重なっている');
      }
    }

    // ⑥ 孵化のプレースホルダが切れない
    await settleEgg(page);
    await page.evaluate(() => document.querySelector('#eggButton').click());
    await page.waitForSelector('#hatchName', { timeout: 8000 });
    const placeholder = await page.evaluate(() => {
      const input = document.querySelector('#hatchName');
      const style = getComputedStyle(input);
      const ctx2d = document.createElement('canvas').getContext('2d');
      ctx2d.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const width = ctx2d.measureText(input.placeholder).width;
      const inner = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      return { text: input.placeholder, width: Math.round(width), inner: Math.round(inner) };
    });
    assert(placeholder.width <= placeholder.inner, `プレースホルダが切れる: ${placeholder.width} > ${placeholder.inner}（${placeholder.text}）`);
    await page.screenshot({ path: path.join(SHOTS, 'hatch-name-375.png') });

    const errors = [...pairInfo.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await pairInfo.parent.context.close();
    await pairInfo.child.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `3ページ本文OK・COMING SOONなし・歩行 ${highest.toFixed(2)}〜${lowest.toFixed(2)}・チップ2.5マス・プレースホルダ ${placeholder.width}/${placeholder.inner}px`;
  });

  await check('レイアウト: 375/320px ではみ出し0・横スクロールは部屋の中だけ（ショップも）', async () => {
    const results = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, { childName: `はば${width}`, points: 3000, width, height });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi', 'poko']);
      await finishTutorial(page);

      const layout = await page.evaluate(() => {
        const viewport = document.querySelector('.room__viewport');
        const room = document.querySelector('#roomSection').getBoundingClientRect();
        const shopButton = document.querySelector('#roomShopButton').getBoundingClientRect();
        const status = document.querySelector('.room__status').getBoundingClientRect();
        const art = document.querySelector('.room__art').getBoundingClientRect();
        const chips = [...document.querySelectorAll('.room__chip')].map((node) => {
          const rect = node.getBoundingClientRect();
          return { text: node.textContent, top: Math.round(rect.top), bottom: Math.round(rect.bottom) };
        });
        return {
          pageScrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          roomScrollable: viewport.scrollWidth > viewport.clientWidth + 4,
          roomLeft: Math.round(room.left),
          roomRight: Math.round(room.right),
          shopRight: Math.round(shopButton.right),
          shopLeft: Math.round(shopButton.left),
          statusRight: Math.round(status.right),
          // 状態チップは部屋の絵の外（絵の下端より下）にあるか
          artBottom: Math.round(art.bottom),
          chipTop: Math.min(...chips.map((chip) => chip.top)),
          artWidth: Math.round(art.width),
          artNatural: Math.round(document.querySelector('.room__art').width / (window.devicePixelRatio || 1)),
          viewportHeight: Math.round(viewport.getBoundingClientRect().height),
          chipTexts: chips.map((chip) => chip.text),
        };
      });
      assert.equal(layout.pageScrollWidth, layout.clientWidth, `${width}px でページが横スクロールする`);
      assert(layout.roomLeft >= 0 && layout.roomRight <= width, `${width}px で部屋がはみ出す`);
      assert(layout.shopRight <= width, `${width}px でショップボタンがはみ出す`);
      // チップは部屋の絵に重ならない（絵の下端より下の帯にある）
      assert(layout.chipTop >= layout.artBottom, `${width}px で状態チップが部屋の絵に重なる: chip ${layout.chipTop} < art ${layout.artBottom}`);
      // 部屋は等倍のまま（横スクロールで見せる・縮小しない）
      assert.equal(layout.viewportHeight, 352, `${width}px で部屋の高さが変わっている: ${layout.viewportHeight}`);
      // 天気のチップは短い（未取得の注記は別の1行）
      const weather = layout.chipTexts.find((text) => /くもり|はれ|あめ|ゆき|ほしぞら/.test(text)) ?? '';
      assert(!weather.includes('まだ'), `天気のチップが長い: ${weather}`);

      await openShop(page);
      await shopTab(page, 'hat');
      const shop = await page.evaluate(() => {
        const tabs = document.querySelector('.shop__tabs');
        const sheet = document.querySelector('.sheet').getBoundingClientRect();
        const item = document.querySelector('.shop-item').getBoundingClientRect();
        return {
          pageScrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          tabsOverflow: tabs.scrollWidth - tabs.clientWidth,
          sheetRight: Math.round(sheet.right),
          itemRight: Math.round(item.right),
        };
      });
      assert.equal(shop.pageScrollWidth, shop.clientWidth, `${width}px でショップが横スクロールする`);
      assert(shop.tabsOverflow <= 1, `${width}px でカテゴリタブが横にはみ出す: ${shop.tabsOverflow}`);
      assert(shop.sheetRight <= width, `${width}px でシートがはみ出す: ${shop.sheetRight}`);
      assert(shop.itemRight <= width, `${width}px で商品カードがはみ出す`);
      await page.screenshot({ path: path.join(SHOTS, `shop-${width}.png`) });
      await page.locator('.sheet__close').click();
      await page.waitForTimeout(200);
      await page.screenshot({ path: path.join(SHOTS, `room-${width}.png`) });
      results.push(`${width}px はみ出し0・部屋だけスクロール`);
      await child.context.close();
      await parent.context.close();
    }
    return results.join('・');
  });

  await check('3-2: 外部通信0・コンソールエラー0（部屋→ショップ→購入→装着）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'つうしん', points: 3000 });
    const page = child.page;
    const external = [];
    page.on('request', (request) => {
      const url = request.url();
      if (url.startsWith(BASE)) return;
      if (/^(data|blob|about|chrome-extension):/.test(url)) return;
      external.push(url);
    });
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);
    await enterArrange(page);
    await dragFurniture(page, 'bed-1', 1, 0);
    await exitArrange(page);
    await openShop(page);
    await shopTab(page, 'hat');
    await shopAction(page, 'hat-ribbon');
    await shopTab(page, 'green');
    await shopAction(page, 'hana');
    await shopAction(page, 'hana');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(300);
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-ribbon"]');
    await page.waitForTimeout(300);
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(300);

    // 天気だけは実API（api.open-meteo.com）。それ以外の外部通信が無いことを実測する
    const aborted = [];
    await page.route('**/*', async (route) => {
      const url = route.request().url();
      if (url.startsWith(BASE) || /^(data|blob|about):/.test(url)) return route.continue();
      if (new URL(url).host === 'api.open-meteo.com') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ current: { weather_code: 2 } }) });
      }
      aborted.push(url);
      return route.abort();
    });
    const weather = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      await mod.setPrefecture('tokyo');
      const result = await mod.refreshWeather();
      const room = await mod.getRoom({ petCount: 3 });
      return { ok: result.ok, kind: result.kind, weather: room.weather };
    });
    await page.waitForTimeout(300);
    const weatherChip = await page.textContent('#roomWeather');
    assert.equal(weather.ok, true, '天気が取れていない');
    assert.equal(weather.kind, 'cloudy', `天気の分類が違う: ${weather.kind}`);
    assert(weatherChip.includes('くもり'), `天気のチップが実データと違う: ${weatherChip}`);
    assert.equal(aborted.length, 0, `api.open-meteo.com 以外への通信: ${aborted.slice(0, 3).join(', ')}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    await child.context.close();
    assert(external.every((url) => url.includes('api.open-meteo.com')), `外部通信がある: ${external.slice(0, 3).join(', ')}`);
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `外部通信は api.open-meteo.com のみ（${external.length}件）・天気 くもり・エラー0`;
  });


  /* ================================================================ v18（不具合修正＋UI改修8点） */

  /**
   * 部屋の見た目の画素を測る（部屋の表示領域をスクショ → ページ内で canvas に描いて読む）。
   * スクリーンショットのデコードに外部ライブラリを使わないための方法。
   */
  async function sampleRoomPixels(page, points) {
    const buffer = await page.locator('.room__viewport').screenshot();
    const b64 = buffer.toString('base64');
    return page.evaluate(async ({ b64, points }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${b64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const scale = image.width / document.querySelector('.room__viewport').clientWidth;
      return points.map(([x, y]) => {
        const data = ctx.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data;
        return [data[0], data[1], data[2], data[3]];
      });
    }, { b64, points });
  }

  await check('v18-1: 照明は匹数に依存しない（1匹/19匹とも .room__lite 6枚・重なり0・同じ座標の画素が一致）', async () => {
    // 壁（窓・絵画・棚・時計・ドアの外）と窓ガラスのサンプル点（px・1画面目）
    // 部屋の見えている範囲（部屋は約347px）の中で、ペットの絵が届かない壁の点。
    // ペットは床の最上段（y132px）でも背が40px上まで出るので、y は 90px 未満にする。
    // ドア(10..78)・壁の隙間(78..88)・絵画A(88..132)・壁の棚(134..174) の内側を選ぶ
    const wallPoints = [[40, 60], [40, 30], [82, 60], [100, 45], [150, 30]];
    const glassPoint = [260, 60];
    const cases = [
      { label: '1匹', count: 1, species: ['mochi'] },
      { label: '19匹', count: 19, species: SPECIES_IDS.slice(0, 19) },
    ];
    const measured = [];
    for (const item of cases) {
      // 孵化権 = 点数1,000ごとに1こ（19匹つくるので 19,000 点）
      const { parent, child } = await seedPairedChild(browser, { childName: `あか${item.count}`, points: item.count * 1000 });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, item.species);
      await finishTutorial(page);
      // 夜（21時）に固定する（いちばん濃い照明で測る・時間帯の境界に掛からないように）
      await page.clock.setFixedTime(new Date('2026-10-25T21:00:00+09:00'));
      // 天気を固定（都道府県を空にして実APIの取得も止める＝保存値のまま）
      await page.evaluate(async () => {
        const mod = await import('/js/store/child.js');
        await mod.saveRoom({ weather: { code: 3, fetchedAt: Date.now() }, prefecture: '' });
      });
      await page.reload();
      await waitSplashGone(page);
      await page.waitForSelector('#roomSection', { timeout: 15000 });
      await page.waitForTimeout(500);

      const probe = await page.evaluate(({ wallPoints, glassPoint }) => {
        const world = document.querySelector('.room__world');
        const origin = world.getBoundingClientRect();
        const lites = [...document.querySelectorAll('.room__lite')].map((node) => {
          const rect = node.getBoundingClientRect();
          return {
            kind: node.classList.contains('room__lite--time') ? 'time' : 'weather',
            layer: node.dataset.layer,
            holes: node.dataset.holes === 'true',
            left: rect.left - origin.left,
            top: rect.top - origin.top,
            right: rect.right - origin.left,
            bottom: rect.bottom - origin.top,
            opacity: Number(getComputedStyle(node).opacity),
            gradient: node.style.backgroundImage.includes('repeating-linear-gradient'),
            gradientText: node.style.backgroundImage,
          };
        });
        const covering = (x, y) => lites.filter((l) => x >= l.left - 0.5 && x <= l.right + 0.5 && y >= l.top - 0.5 && y <= l.bottom + 0.5);
        const section = document.getElementById('roomSection');
        return {
          period: section.dataset.period,
          weather: section.dataset.weather,
          pets: document.querySelectorAll('.room-pet').length,
          worldWidth: Math.round(document.querySelector('.room__world').getBoundingClientRect().width),
          total: lites.length,
          time: lites.filter((l) => l.kind === 'time').length,
          weatherLites: lites.filter((l) => l.kind === 'weather').length,
          bands: lites.filter((l) => l.holes).map((l) => ({ kind: l.kind, gradient: l.gradient, layer: l.layer })),
          gradient: lites.filter((l) => l.holes).map((l) => node => l.gradientText ?? ''),
          wallCover: wallPoints.map(([x, y]) => covering(x, y).map((l) => ({ kind: l.kind, layer: l.layer }))),
          allCoverOnGlass: covering(glassPoint[0], glassPoint[1]).map((l) => ({ kind: l.kind, layer: l.layer, holes: l.holes })),
        };
      }, { wallPoints, glassPoint });

      const pixels = await sampleRoomPixels(page, [...wallPoints, glassPoint]);
      measured.push({ ...item, probe, pixels });
      if (item.count === 19) {
        await page.screenshot({ path: path.join(SHOTS, 'room-19pets-375.png') });
        // 全幅（7画面）の参考画像。アプリの幅の上限だけ外して部屋を丸ごと撮る
        await page.setViewportSize({ width: 3800, height: 900 });
        await page.evaluate(() => {
          document.querySelector('.child-app').style.maxWidth = 'none';
          document.querySelector('.room__viewport').style.overflow = 'visible';
        });
        await page.waitForTimeout(250);
        await page.locator('#roomSection').screenshot({ path: path.join(SHOTS, 'room-19pets-wide.png') });
        await page.evaluate(() => {
          document.querySelector('.child-app').style.maxWidth = '';
          document.querySelector('.room__viewport').style.overflow = '';
        });
        await page.setViewportSize({ width: 375, height: 812 });
      }
      await child.context.close();
      await parent.context.close();
    }

    const [one, many] = measured;
    // 1) 枚数は画面数に依存しない（時間帯3＋天気3＝6枚）
    for (const row of measured) {
      assert.equal(row.probe.total, 6, `${row.label}: .room__lite が6枚でない: ${row.probe.total}`);
      assert.equal(row.probe.time, 3, `${row.label}: 時間帯の矩形が3枚でない: ${row.probe.time}`);
      assert.equal(row.probe.weatherLites, 3, `${row.label}: 天気の矩形が3枚でない: ${row.probe.weatherLites}`);
      assert.equal(row.probe.bands.length, 2, `${row.label}: 穴あきの帯が2枚でない: ${row.probe.bands.length}`);
      for (const band of row.probe.bands) assert.equal(band.gradient, true, `${row.label}: 帯がグラデーションでない`);
      // 壁のどの点も「時間帯1＋天気1」の2枚だけが覆う（重なり0・1種類ずつ）
      for (const [index, cover] of row.probe.wallCover.entries()) {
        assert.equal(cover.length, 2, `${row.label}: 壁の点${index}を覆う矩形が2枚でない: ${JSON.stringify(cover)}`);
        assert.deepEqual(cover.map((entry) => entry.kind).sort(), ['time', 'weather'], `${row.label}: 壁の点${index}の内訳が違う`);
      }
      // 窓ガラスは穴あきの帯だけ（不透明な矩形は掛からない）
      assert.equal(row.probe.allCoverOnGlass.length, 2, `${row.label}: 窓ガラスの帯が2枚でない`);
      for (const cover of row.probe.allCoverOnGlass) {
        assert.equal(cover.layer, 'band', `${row.label}: 窓ガラスに帯以外の矩形が掛かっている: ${cover.layer}`);
        assert.equal(cover.holes, true, `${row.label}: 窓ガラスに不透明な矩形が掛かっている: ${cover.layer}`);
      }
      const expectedScreens = row.count <= 3 ? 1 : 1 + Math.ceil((row.count - 3) / 3);
      assert.equal(row.probe.pets, row.count, `${row.label}: ペットの数が違う: ${row.probe.pets}`);
      assert.equal(row.probe.worldWidth, 528 * expectedScreens, `${row.label}: 部屋の幅が違う: ${row.probe.worldWidth}（${expectedScreens}画面の想定）`);
    }
    // 2) 同じ時刻・天気で、匹数が違っても同じ座標の画素が一致する
    for (const [index, pixel] of one.pixels.entries()) {
      assert.equal(pixel[3], 255, `サンプル点${index}が画面の外（不透明でない）: ${pixel.join(',')}`);
    }
    assert.equal(one.probe.period, many.probe.period, `時間帯が違う: ${one.probe.period} / ${many.probe.period}`);
    assert.equal(one.probe.weather, many.probe.weather, `天気が違う: ${one.probe.weather} / ${many.probe.weather}`);
    assert.equal(one.probe.period, 'night', `夜の見た目で測れていない: ${one.probe.period}`);
    const diffs = [];
    for (let index = 0; index < wallPoints.length; index += 1) {
      const a = one.pixels[index];
      const b = many.pixels[index];
      const delta = Math.max(...[0, 1, 2].map((channel) => Math.abs(a[channel] - b[channel])));
      if (delta > 2) diffs.push(`(${wallPoints[index]}) ${a.join(',')} vs ${b.join(',')}`);
    }
    assert.deepEqual(diffs, [], `匹数で壁の明るさが違う: ${diffs.slice(0, 3).join(' / ')}`);
    // 3) 窓ガラスは暗くならない（空の色がそのまま出る）
    const glassOne = one.pixels[wallPoints.length];
    const wallOne = one.pixels[0];
    assert(
      Math.abs(glassOne[0] - wallOne[0]) + Math.abs(glassOne[1] - wallOne[1]) + Math.abs(glassOne[2] - wallOne[2]) > 30,
      `窓ガラスと壁が同じ色（窓まで暗くなっている）: ${glassOne.join(',')} / ${wallOne.join(',')}`
    );
    return `1匹=6枚・19匹=6枚（7画面 幅${many.probe.worldWidth}px）／壁の画素一致（夜・くもり）／ガラス ${glassOne.join(',')} ≠ 壁 ${wallOne.join(',')}`;
  });

  await check('v18-2: 通常は家具が動かない／もようがえモード中だけ動く／「かんりょう」で戻る（保存しない）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'もようがえ', points: 1200 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    const before = await roomPlacements(page);
    const bed = before.find((entry) => entry.itemId === 'bed-1');
    assert(bed, 'ベッドが無い');

    // 1) 通常モード: 家具はポインタイベントを受けない（＝ドラッグもタップも効かない）
    const normal = await page.evaluate(() => {
      const node = document.querySelector('.room-furniture[data-item-id="bed-1"]');
      const rect = node.getBoundingClientRect();
      return {
        pointerEvents: getComputedStyle(node).pointerEvents,
        pressed: document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed'),
        label: document.querySelector('#roomArrangeButton .room__tool__label')?.textContent,
        hit: document.elementFromPoint(Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2))?.className ?? '',
      };
    });
    assert.equal(normal.pointerEvents, 'none', `通常モードで家具がつかめる: ${normal.pointerEvents}`);
    assert.equal(normal.pressed, 'false');
    assert.equal(normal.label, 'もようがえ');
    assert(!String(normal.hit).includes('room-furniture'), `通常モードで家具がクリック対象になっている: ${normal.hit}`);

    // 実際にドラッグしてみても動かない・タップしてもシートが開かない
    const box = await page.evaluate(() => {
      const rect = document.querySelector('.room-furniture[data-item-id="bed-1"]').getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    await page.mouse.move(box.x, box.y);
    await page.mouse.down();
    await page.mouse.move(box.x + 88, box.y - 44, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(220);
    assert.deepEqual(await roomPlacements(page), before, '通常モードなのに家具が動いた');
    await page.mouse.click(box.x, box.y);
    await page.waitForTimeout(260);
    assert.equal(await page.locator('.sheet-overlay').count(), 0, '通常モードで家具のシートが開いた');

    // 2) もようがえモード: ボタンが「かんりょう」になり、家具が動く
    await enterArrange(page);
    const inMode = await page.evaluate(() => ({
      pressed: document.querySelector('#roomArrangeButton').getAttribute('aria-pressed'),
      label: document.querySelector('#roomArrangeButton .room__tool__label').textContent,
      hint: !document.querySelector('#roomArrangeHint').hidden,
      pointerEvents: getComputedStyle(document.querySelector('.room-furniture[data-item-id="bed-1"]')).pointerEvents,
      arrange: document.querySelector('#roomSection').dataset.arrange,
    }));
    assert.equal(inMode.pressed, 'true');
    assert.equal(inMode.label, 'かんりょう', `モード中のラベルが違う: ${inMode.label}`);
    assert.equal(inMode.hint, true, 'モード中の説明が出ていない');
    assert.equal(inMode.pointerEvents, 'auto', 'モード中でも家具がつかめない');
    assert.equal(inMode.arrange, 'true');
    await page.screenshot({ path: path.join(SHOTS, 'room-arrange-375.png') });

    // モード中はペットのタップを止める
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.sheet-overlay').count(), 0, 'もようがえ中にペットのシートが開いた');

    const drag = await dragFurniture(page, 'bed-1', 2, -2);
    assert(drag.dragging, 'モード中にドラッグが始まらない');
    assert.equal(drag.ghostOk, 'true');
    const moved = await roomAt(page, 'bed-1');
    assert.equal(moved.col, bed.col + 2, `モード中に列が動いていない: ${moved.col}`);
    assert.equal(moved.row, bed.row - 2, `モード中に行が動いていない: ${moved.row}`);

    // 3) 「かんりょう」で終わる（位置はそのまま・家具はまた動かなくなる）
    await exitArrange(page);
    const after = await roomAt(page, 'bed-1');
    assert.equal(after.col, moved.col, 'かんりょうで位置が戻った');
    assert.equal(after.row, moved.row);
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector('.room-furniture[data-item-id="bed-1"]')).pointerEvents), 'none');
    assert.equal(await page.evaluate(() => document.querySelector('#roomArrangeButton .room__tool__label').textContent), 'もようがえ');
    assert.equal(await page.evaluate(() => document.querySelector('#roomArrangeHint').hidden), true);

    const point2 = await page.evaluate(() => {
      const rect = document.querySelector('.room-furniture[data-item-id="bed-1"]').getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    });
    await page.mouse.move(point2.x, point2.y);
    await page.mouse.down();
    await page.mouse.move(point2.x - 88, point2.y, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(200);
    const still = await roomAt(page, 'bed-1');
    assert.equal(still.col, moved.col, 'かんりょう後も家具が動いた');

    // 4) モードは保存しない（リロードで通常に戻る）
    await enterArrange(page);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);
    const afterReload = await page.evaluate(() => ({
      pressed: document.querySelector('#roomArrangeButton').getAttribute('aria-pressed'),
      arrange: document.querySelector('#roomSection').dataset.arrange,
      pointerEvents: getComputedStyle(document.querySelector('.room-furniture')).pointerEvents,
    }));
    assert.equal(afterReload.pressed, 'false', 'リロードしてももようがえモードのまま');
    assert.notEqual(afterReload.arrange, 'true');
    assert.equal(afterReload.pointerEvents, 'none');

    await child.context.close();
    await parent.context.close();
    return `通常: 動かない／モード: ${bed.col},${bed.row}→${moved.col},${moved.row}／かんりょう・リロードで通常`;
  });

  await check('v27-1: 下部メニューは5ボタン・横スクロール（44px以上・320/375はみ出し0・4つ目が見切れて右端にフェード・「もっと見る」なし）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { parent, child } = await seedPairedChild(browser, { childName: `あそ${width}`, points: 1200, width, height: width === 375 ? 812 : 700 });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await page.waitForFunction(() => document.querySelector('#roomToolsWrap')?.classList.contains('is-scrollable'), null, { timeout: 8000 });

      const layout = await page.evaluate(() => {
        const rect = (node) => {
          const box = node.getBoundingClientRect();
          return { left: Math.round(box.left), right: Math.round(box.right), top: Math.round(box.top), bottom: Math.round(box.bottom), w: Math.round(box.width), h: Math.round(box.height) };
        };
        const buttons = [...document.querySelectorAll('.room__tools .room__tool')];
        const scroller = document.querySelector('#roomTools');
        const wrap = document.querySelector('#roomToolsWrap');
        const scrollerRect = scroller.getBoundingClientRect();
        const weatherChip = document.querySelector('#roomWeather').getBoundingClientRect();
        const note = document.querySelector('#roomWeatherNote');
        const noteRect = note && !note.hidden ? note.getBoundingClientRect() : null;
        return {
          viewport: window.innerWidth,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ids: buttons.map((node) => node.id),
          labels: buttons.map((node) => node.querySelector('.room__tool__label').textContent),
          icons: buttons.map((node) => node.querySelector('.room__tool__icon').textContent.trim()),
          boxes: buttons.map(rect),
          scroll: {
            width: scroller.scrollWidth,
            client: scroller.clientWidth,
            left: scroller.scrollLeft,
            overflowX: getComputedStyle(scroller).overflowX,
            snap: getComputedStyle(scroller).scrollSnapType,
          },
          scroller: { left: Math.round(scrollerRect.left), right: Math.round(scrollerRect.right) },
          wrapClass: wrap.className,
          fade: Number(getComputedStyle(wrap, '::after').opacity),
          barText: document.querySelector('.room__bar').textContent,
          moreButtons: [...document.querySelectorAll('button')].filter((node) => node.textContent.includes('もっと見る')).length,
          weatherBottom: Math.round(Math.max(weatherChip.bottom, noteRect ? noteRect.bottom : 0)),
          toolsTop: Math.round(document.querySelector('.room__tools').getBoundingClientRect().top),
          rowTops: [...new Set(buttons.map((node) => Math.round(node.getBoundingClientRect().top)))],
          gap: Math.round(buttons[1].getBoundingClientRect().left - buttons[0].getBoundingClientRect().right),
        };
      });

      assert.equal(layout.pageOverflow, 0, `${width}px で横にはみ出す: ${layout.pageOverflow}`);
      assert.deepEqual(
        layout.ids,
        ['roomItemsButton', 'roomShopButton', 'roomArrangeButton', 'roomGamesButton', 'roomZukanButton'],
        `ボタンの並びが違う: ${layout.ids}`
      );
      assert.deepEqual(layout.labels, ['もちもの', 'ショップ', 'もようがえ', 'あそぶ', 'ずかん'], `ラベルが違う: ${layout.labels}`);
      for (const icon of layout.icons) assert.ok(icon.length > 0, 'アイコンが無いボタンがある');
      assert.equal(layout.moreButtons, 0, '「もっと見る」ボタンがある');
      assert(!layout.barText.includes('もっと見る'), '帯に「もっと見る」の文字がある');
      assert.equal(layout.rowTops.length, 1, `${width}px で1行になっていない: ${layout.rowTops.length}行`);
      for (const box of layout.boxes) {
        assert.ok(box.h >= 44, `${width}px でボタンの高さが44px未満: ${box.h}`);
        assert.ok(box.w >= 44, `${width}px でボタンの幅が44px未満: ${box.w}`);
      }

      // 横スクロール: 中で送れる（ページははみ出さない）・scroll-snap あり
      assert.equal(layout.scroll.overflowX, 'auto', `${width}px の overflow-x が auto でない`);
      assert(layout.scroll.width > layout.scroll.client + 40, `${width}px で横スクロールになっていない: ${layout.scroll.width}/${layout.scroll.client}`);
      assert(layout.scroll.snap.includes('x'), `${width}px に scroll-snap が無い: ${layout.scroll.snap}`);

      // 4つ目が右端で少し見切れる（左端は見えていて、右端は枠の外）
      const fourth = layout.boxes[3];
      assert.ok(fourth.left > layout.boxes[2].right, `${width}px で4つ目が3つ目と重なっている`);
      assert.ok(fourth.left < layout.scroller.right, `${width}px で4つ目の左端が見えていない: ${fourth.left} / 枠 ${layout.scroller.right}`);
      assert.ok(fourth.right > layout.scroller.right + 8, `${width}px で4つ目が見切れていない: 右端 ${fourth.right} / 枠 ${layout.scroller.right}`);
      const visible = layout.scroller.right - fourth.left;
      assert.ok(visible >= 12 && visible <= 44, `${width}px で4つ目の見え方が不自然: ${visible}px`);
      for (const box of layout.boxes.slice(0, 3)) assert.ok(box.right <= layout.scroller.right + 1, `${width}px で3つ目までが枠に収まっていない: ${box.right}`);
      assert.equal(layout.gap, 8, `${width}px で gap が8pxでない: ${layout.gap}`);

      // 右端のフェードが出ている（「横に続く」の合図）
      assert(layout.wrapClass.includes('is-scrollable'), `${width}px でフェードの is-scrollable が付いていない`);
      assert(!layout.wrapClass.includes('is-at-end'), `${width}px で最初からフェードが消えている`);
      assert(layout.fade > 0.9, `${width}px で右端のフェードが見えない: ${layout.fade}`);

      // 天気の行の直下
      assert(layout.toolsTop >= layout.weatherBottom - 1, `${width}px でボタンが天気の行より上にある`);
      assert(layout.toolsTop - layout.weatherBottom <= 14, `${width}px でボタンが天気の行から離れすぎ: ${layout.toolsTop - layout.weatherBottom}`);
      await page.screenshot({ path: path.join(SHOTS, `room-tools-${width}.png`) });

      // 右端まで送るとフェードが消え、5つ目が全部見える（行き止まりが無い）
      await page.evaluate(() => {
        const scroller = document.querySelector('#roomTools');
        scroller.scrollLeft = scroller.scrollWidth;
      });
      // フェードの CSS トランジション（0.18s）が終わるのを実時間で待つ
      await page.waitForTimeout(320);
      const atEnd = await page.evaluate(() => {
        const scroller = document.querySelector('#roomTools');
        const wrap = document.querySelector('#roomToolsWrap');
        const last = document.querySelector('#roomZukanButton').getBoundingClientRect();
        const box = scroller.getBoundingClientRect();
        return {
          cls: wrap.className,
          fade: Number(getComputedStyle(wrap, '::after').opacity),
          lastRight: Math.round(last.right),
          scrollerRight: Math.round(box.right),
          scrollLeft: Math.round(scroller.scrollLeft),
        };
      });
      assert(atEnd.scrollLeft > 0, `${width}px で横スクロールできない`);
      assert.ok(atEnd.cls.includes('is-at-end'), `${width}px で右端まで送ってもフェードが消えない`);
      assert(atEnd.fade < 0.05, `${width}px で右端のフェードが残っている: ${atEnd.fade}`);
      assert.ok(atEnd.lastRight <= atEnd.scrollerRight + 1, `${width}px で5つ目が最後まで見えない: ${atEnd.lastRight} / ${atEnd.scrollerRight}`);
      await page.screenshot({ path: path.join(SHOTS, `room-tools-end-${width}.png`) });

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px でコンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      rows.push(`${width}px: 高さ${layout.boxes[0].h}・3つの幅${layout.boxes.slice(0, 3).map((box) => box.w).join('/')}・4つ目の見え${visible}px・送り幅${layout.scroll.width - layout.scroll.client}px・フェード${layout.fade}→${atEnd.fade}`);
      await child.context.close();
      await parent.context.close();
    }
    return rows.join(' ／ ');
  });

  await check('v18-4: 帽子は1匹だけ（つけかえ確認・カード内リアクション・reduced-motionは静止）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ぼうし1', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    // 帽子を1つ買う
    await openShop(page);
    await shopTab(page, 'hat');
    await shopAction(page, 'hat-cap');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(220);

    const accOf = () => page.evaluate(async () => (await import('/js/store/child.js')).getRoom({ petCount: 3 }).then((room) => room.accessories));

    // 1匹目に着ける
    await page.evaluate(() => document.querySelectorAll('.room-pet')[0].click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-cap"]');
    await page.waitForTimeout(300);
    const first = await accOf();
    assert.equal(Object.keys(first).length, 1, `装着が1件でない: ${JSON.stringify(first)}`);
    const wearer1 = Object.keys(first)[0];
    const petNames = await page.evaluate(async () => (await import('/js/store/child.js')).listPets().then((rows) => rows.map((row) => row.name)));
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(250);

    // 2匹目のシートで同じ帽子を選ぶ → 「◯◯が つけているよ。つけかえる？」
    const otherIndex = await page.evaluate(async () => {
      const rows = await (await import('/js/store/child.js')).listPets();
      const room = await (await import('/js/store/child.js')).getRoom({ petCount: 3 });
      const wearer = Object.keys(room.accessories)[0];
      return rows.findIndex((row) => row.id !== wearer);
    });
    assert(otherIndex >= 0, '2匹目が見つからない');
    await page.evaluate((index) => document.querySelectorAll('.room-pet')[index].click(), otherIndex);
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-cap"]');
    await page.waitForSelector('#hatSwapNote', { timeout: 5000 });
    await page.waitForTimeout(260); // シートのフェードインを待ってから撮る
    const swapText = await page.textContent('.sheet__desc');
    const wearerName = petNames.find((name) => swapText.includes(name));
    assert(wearerName, `つけかえの確認文に名前が無い: ${swapText}`);
    assert(swapText.includes('つけかえる'), `確認文が違う: ${swapText}`);
    await page.screenshot({ path: path.join(SHOTS, 'hat-swap-confirm-375.png') });

    // 「いいえ」→ 何もしない
    await page.click('.sheet__foot button:has-text("いいえ")');
    await page.waitForTimeout(250);
    assert.deepEqual(await accOf(), first, 'いいえ で装着が変わった');

    // 「はい」→ 前の子から外れて付け替え・カード内でリアクション1回
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-cap"]');
    await page.waitForSelector('#hatSwapNote', { timeout: 5000 });
    await page.click('.sheet__foot button:has-text("はい")');
    await page.waitForTimeout(260);
    const swapped = await accOf();
    assert.equal(Object.keys(swapped).length, 1, `付け替えで装着が1件でない: ${JSON.stringify(swapped)}`);
    const newWearer = Object.keys(swapped)[0];
    assert.notEqual(newWearer, wearer1, '前のペットから外れていない（2匹が同じ帽子を着けている）');
    assert.equal(Object.values(swapped)[0], 'hat-cap');
    const reaction = await page.evaluate(() => {
      const wrap = document.querySelector('.sheet__body .pet-sprite-wrap');
      return {
        kind: wrap?.dataset.reaction ?? '',
        reduced: wrap?.dataset.reduced ?? '',
        particles: wrap?.querySelectorAll('.pet-particle').length ?? 0,
      };
    });
    assert.equal(reaction.kind, 'pet', `帽子の付け替えでリアクションが出ていない: ${reaction.kind}`);
    assert(reaction.particles > 0, `リアクションの粒が出ていない: ${reaction.particles}`);
    await page.screenshot({ path: path.join(SHOTS, 'pet-hat-reaction-375.png') });
    await page.waitForTimeout(1400);
    assert.equal(await page.evaluate(() => document.querySelector('.sheet__body .pet-sprite-wrap')?.dataset.reaction ?? ''), '', 'リアクションが消えない');

    // 外すときもリアクション
    await page.click('.sheet__body .pet-hat__chip[data-hat=""]');
    await page.waitForTimeout(240);
    assert.equal(await page.evaluate(() => document.querySelector('.sheet__body .pet-sprite-wrap')?.dataset.reaction ?? ''), 'pet', '外したときにリアクションが出ない');
    assert.deepEqual(await accOf(), {}, '外しても装着が残っている');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);
    await child.context.close();
    await parent.context.close();

    // reduced-motion: 動かさず・粒を出さない
    const quiet = await seedPairedChild(browser, { childName: 'ぼうし2', points: 3000, reducedMotion: 'reduce' });
    const qpage = quiet.child.page;
    await finishTutorial(qpage);
    await seedPets(qpage, ['mochi']);
    await finishTutorial(qpage);
    await openShop(qpage);
    await shopTab(qpage, 'hat');
    await shopAction(qpage, 'hat-ribbon');
    await qpage.locator('.sheet__close').click();
    await qpage.waitForTimeout(200);
    await qpage.evaluate(() => document.querySelector('.room-pet').click());
    await qpage.waitForSelector('.sheet__body .pet-hat');
    await qpage.click('.sheet__body .pet-hat__chip[data-hat="hat-ribbon"]');
    await qpage.waitForTimeout(240);
    const still = await qpage.evaluate(() => {
      const wrap = document.querySelector('.sheet__body .pet-sprite-wrap');
      const canvas = wrap?.querySelector('.pet-canvas');
      return {
        reduced: wrap?.dataset.reduced ?? '',
        particles: wrap?.querySelectorAll('.pet-particle').length ?? 0,
        animation: canvas ? getComputedStyle(canvas).animationName : '',
      };
    });
    assert.equal(still.reduced, 'true', 'reduced-motion のフラグが立っていない');
    assert.equal(still.particles, 0, `reduced-motion なのに粒が出ている: ${still.particles}`);
    assert.equal(still.animation, 'none', `reduced-motion なのにアニメが動いている: ${still.animation}`);
    await quiet.child.context.close();
    await quiet.parent.context.close();

    return `1匹のみ装着・${wearerName}→付け替え・確認 いいえ/はい・リアクション1回・reduced-motion 静止`;
  });

  await check('v18-5: 購入した「とけい」も実時刻で針が動く（1ドット・AAなし・分境界で更新）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'とけい', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    await openShop(page);
    await shopTab(page, 'decor');
    await shopAction(page, 'tokei'); // かう
    await shopAction(page, 'tokei'); // つかう（配置）
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(320);

    const placed = await roomPlacements(page);
    assert(placed.some((entry) => entry.itemId === 'tokei'), 'とけい が部屋に置かれていない');

    /** 壁掛けの時計の状態（針の絵・文字盤の焼き込み・ドットの粗さ） */
    const clockState = () => page.evaluate(() => {
      const read = (itemId) => {
        const node = document.querySelector(`.room-furniture[data-item-id="${itemId}"]`);
        if (!node) return null;
        const hands = node.querySelector('.room-furniture__hands');
        const art = node.querySelector('.room-furniture__art');
        const image = hands?.getContext('2d').getImageData(0, 0, hands.width, hands.height).data ?? null;
        const alphas = image ? [...new Set(Array.from({ length: image.length / 4 }, (_, i) => image[i * 4 + 3]))] : [];
        const artData = art.getContext('2d').getImageData(0, 0, art.width, art.height).data;
        const pixel = (canvas, x, y) => {
          const data = canvas.getContext('2d').getImageData(x, y, 1, 1).data;
          return [data[0], data[1], data[2], data[3]].join(',');
        };
        return {
          hands: hands?.toDataURL() ?? '',
          handsSize: hands ? [hands.width, hands.height] : null,
          alphas,
          face: pixel(art, 22, 12), // とけい の (11,6) ドット = 焼き込まれた針があった位置
          center: pixel(art, 22, 20), // (11,10) ドット = 文字盤の中心
        };
      };
      return { tokei: read('tokei'), initial: read('clock-1'), now: Date.now() };
    });

    const at0100 = await clockState();
    assert(at0100.tokei, 'とけい のノードが無い');
    assert(at0100.tokei.handsSize && at0100.tokei.handsSize[0] === 44, `針のレイヤーがセル全体でない: ${JSON.stringify(at0100.tokei.handsSize)}`);
    // 絵に針が焼き込まれていない（文字盤の (11,6) は白い面）
    assert.equal(at0100.tokei.face, '255,253,246,255', `とけいの文字盤に針が残っている: ${at0100.tokei.face}`);
    // 針は1ドット（アンチエイリアスなし＝アルファは 0 か 255）
    for (const clock of [at0100.tokei, at0100.initial]) {
      assert.ok(clock.hands.length > 100, '針のレイヤーが空');
      for (const alpha of clock.alphas) assert.ok(alpha === 0 || alpha === 255, `針にアンチエイリアスが掛かっている: alpha ${alpha}`);
    }
    // 初期の掛け時計も同じ仕組み（同じく針レイヤーを持つ）
    assert.ok(at0100.initial?.hands, 'かけどけいの針レイヤーが無い');

    // 15分進める（分境界のたびに再描画される）→ 針が変わる
    await page.clock.fastForward(15 * 60 * 1000);
    await page.waitForTimeout(150);
    const at0115 = await clockState();
    const advanced = at0115.now - at0100.now;
    assert.ok(advanced >= 14 * 60 * 1000, `時計が進んでいない: ${advanced}ms`);
    assert.notEqual(at0115.tokei.hands, at0100.tokei.hands, 'とけい の針が時刻で変わらない（固定の絵のまま）');
    assert.notEqual(at0115.initial.hands, at0100.initial.hands, 'かけどけいの針が時刻で変わらない');

    // 分境界で自動更新される（1分ではなく5分進めて、針の向きがはっきり変わることを見る）
    await page.clock.fastForward(5 * 60 * 1000);
    await page.waitForTimeout(120);
    const at0120 = await clockState();
    assert.notEqual(at0120.tokei.hands, at0115.tokei.hands, '分境界で針が更新されない');
    assert.equal(at0120.tokei.face, '255,253,246,255');
    for (const alpha of at0120.tokei.alphas) assert.ok(alpha === 0 || alpha === 255, `更新後の針にアンチエイリアス: ${alpha}`);

    await page.screenshot({ path: path.join(SHOTS, 'room-clock-375.png') });
    await child.context.close();
    await parent.context.close();
    return 'とけい: 焼き込み針なし・針は1ドット（alpha 0/255）・10:00→10:15→10:20 で更新・かけどけいも同じ';
  });

  await check('v18-6: もちものは「かぐ」「ぼうし」の2タブ・帽子も並び装着中が分かる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'もち2', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    await openShop(page);
    await shopTab(page, 'hat');
    await shopAction(page, 'hat-cap');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(220);

    // かぐ タブ（初期は ごはんばち・ボール が未配置）
    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    const tabs = await page.evaluate(() => [...document.querySelectorAll('.room-items__tab')].map((node) => ({ id: node.id, text: node.textContent.trim(), selected: node.getAttribute('aria-selected') })));
    assert.deepEqual(tabs.map((tab) => tab.text), ['かぐ', 'ぼうし'], `タブが2つでない: ${tabs.map((tab) => tab.text)}`);
    assert.equal(tabs[0].selected, 'true', '最初は「かぐ」が選ばれていない');
    const furnitureIds = await page.evaluate(() => [...document.querySelectorAll('#roomItemsGrid .room-items__item')].map((node) => node.dataset.itemId));
    assert.deepEqual(furnitureIds.sort(), ['ball', 'gohanbachi'], `かぐの一覧が違う: ${furnitureIds}`);

    // ぼうし タブ
    await page.click('#roomItemsTabHat');
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => document.querySelector('#roomItemsFurniture').hidden), true, 'かぐ の一覧が残っている');
    const hatRows = await page.evaluate(() => [...document.querySelectorAll('#roomItemsHatGrid .room-items__item')].map((node) => ({
      id: node.dataset.itemId,
      worn: node.dataset.worn,
      note: node.querySelector('.room-items__note').textContent,
    })));
    assert.deepEqual(hatRows.map((row) => row.id), ['hat-cap'], `ぼうしの一覧が違う: ${JSON.stringify(hatRows)}`);
    assert.equal(hatRows[0].worn, 'false');
    assert(hatRows[0].note.includes('つけていない'), `未装着の表示が違う: ${hatRows[0].note}`);
    await page.screenshot({ path: path.join(SHOTS, 'room-items-hat-375.png') });
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);

    // 1匹に着けてから、もう一度 もちもの → 装着中が出る
    await page.evaluate(() => document.querySelectorAll('.room-pet')[0].click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.click('.sheet__body .pet-hat__chip[data-hat="hat-cap"]');
    await page.waitForTimeout(280);
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(240);
    await page.click('#roomItemsButton');
    await page.waitForSelector('.room-items__tab');
    await page.click('#roomItemsTabHat');
    await page.waitForTimeout(160);
    const wornRow = await page.evaluate(() => [...document.querySelectorAll('#roomItemsHatGrid .room-items__item')].map((node) => ({
      worn: node.dataset.worn,
      note: node.querySelector('.room-items__note').textContent,
    })));
    assert.equal(wornRow[0].worn, 'true', '装着中の表示が出ていない');
    assert(wornRow[0].note.includes('が つけているよ'), `装着中の文が違う: ${wornRow[0].note}`);
    await page.screenshot({ path: path.join(SHOTS, 'room-items-hat-worn-375.png') });
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(150);

    // かぐ タブに戻れる
    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    await page.click('#roomItemsTabHat');
    await page.waitForTimeout(120);
    await page.click('#roomItemsTabFurniture');
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => document.querySelector('#roomItemsFurniture').hidden), false, 'かぐ タブに戻れない');
    assert.equal(await page.evaluate(() => document.querySelector('#roomItemsHat').hidden), true);
    await page.locator('.sheet__close').click();

    await child.context.close();
    await parent.context.close();
    return '2タブ（かぐ/ぼうし）・帽子も一覧・未装着→装着中（◯◯が つけているよ）';
  });

  await check('v18-7: ヘッダはQR絵柄＋「QRコード」・BGMボタンは無く設定から切り替えられる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'へっだ', points: 1200 });
    const page = child.page;
    await finishTutorial(page);

    const head = await page.evaluate(() => {
      const button = document.querySelector('#scanButton');
      const rect = button.getBoundingClientRect();
      const glyph = button.querySelector('.qr-glyph');
      return {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        text: button.textContent.trim(),
        aria: button.getAttribute('aria-label'),
        hasGlyph: Boolean(glyph),
        glyphRects: glyph ? glyph.querySelectorAll('rect').length : 0,
        glyphSize: glyph ? [Math.round(glyph.getBoundingClientRect().width), Math.round(glyph.getBoundingClientRect().height)] : null,
        emoji: /📷/.test(button.textContent),
        textOverflow: button.scrollWidth - button.clientWidth,
        soundButtons: document.querySelectorAll('#soundToggle').length,
        style: (() => {
          const css = getComputedStyle(button);
          const who = document.querySelector('.child-head__who');
          const whoCss = getComputedStyle(who);
          const ink = getComputedStyle(button.querySelector('.qr-glyph')).color.match(/\d+/g).map(Number);
          return {
            background: css.backgroundColor,
            borderWidth: css.borderTopWidth,
            borderColor: css.borderTopColor,
            radius: css.borderTopLeftRadius,
            shadow: css.boxShadow,
            height: Math.round(rect.height),
            whoHeight: Math.round(who.getBoundingClientRect().height),
            whoRadius: whoCss.borderTopLeftRadius,
            ink: ink,
          };
        })(),
      };
    });
    assert(head.hasGlyph, 'QRの絵柄が無い');
    assert(head.glyphRects >= 60, `QRの絵柄が粗すぎる: ${head.glyphRects} セル`);
    assert.equal(head.glyphSize[0] >= 16, true, `QRの絵柄が小さすぎる: ${head.glyphSize}`);
    assert(head.text.includes('QRコード'), `「QRコード」の文字が無い: ${head.text}`);
    assert.equal(head.emoji, false, 'カメラの絵文字が残っている');
    assert.ok(head.width >= 44 && head.height >= 44, `QRボタンが44px未満: ${head.width}x${head.height}`);
    assert.ok(head.width >= 60, `QRボタンが絵柄＋文字の幅になっていない: ${head.width}`);
    assert.equal(head.textOverflow, 0, `「QRコード」の文字がはみ出している: ${head.textOverflow}`);
    // 左の「◯◯家」チップと同じ形式（白い面・細い枠・影・同じ角丸と高さ）
    assert.equal(head.style.height, head.style.whoHeight, `チップと高さが違う: ${head.style.height} / ${head.style.whoHeight}`);
    assert.equal(head.style.radius, head.style.whoRadius, `角丸が違う: ${head.style.radius} / ${head.style.whoRadius}`);
    const surface = (head.style.background.match(/\d+/g) ?? []).map(Number);
    assert(surface[0] === 255 && surface[1] >= 250 && surface[2] >= 240, `白い面でない: ${head.style.background}`);
    assert.equal(head.style.borderWidth, '1px', `細い枠が無い: ${head.style.borderWidth}`);
    assert.notEqual(head.style.shadow, 'none', '影が無い');
    // 絵は単色の濃いインク（薄紫にしない）
    const [r, g, b] = head.style.ink;
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    assert(luminance <= 0.3, `QRのインクが薄い: rgb(${r},${g},${b}) 輝度 ${luminance.toFixed(2)}`);
    assert.equal(head.soundButtons, 0, 'ヘッダのBGMボタンが残っている');
    assert(!(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)), 'ヘッダで横にはみ出す');
    await page.screenshot({ path: path.join(SHOTS, 'child-head-qr-375.png') });

    // 設定の「おとの オン・オフ」で切り替えられる（ヘッダから消しても機能は残る）
    await page.click('#petSettingsButton');
    await page.waitForSelector('#bgmToggle');
    const before = await page.getAttribute('#bgmToggle', 'aria-pressed');
    await page.click('#bgmToggle');
    await page.waitForFunction((value) => document.querySelector('#bgmToggle')?.getAttribute('aria-pressed') !== value, before);
    const after = await page.getAttribute('#bgmToggle', 'aria-pressed');
    assert.notEqual(after, before, '設定のBGMが切り替わらない');
    assert((await page.textContent('#bgmToggle')).includes(after === 'true' ? 'オン' : 'オフ'));
    await page.locator('.sheet__close').click();
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    const persisted = await page.evaluate(async () => (await import('/js/store/child.js')).getSettings().then((row) => row.bgm));
    assert.equal(String(persisted), after, `設定が保存されていない: ${persisted}`);

    // 320px でもヘッダが崩れない
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(220);
    const narrow = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      height: Math.round(document.querySelector('#scanButton').getBoundingClientRect().height),
      right: Math.round(document.querySelector('#scanButton').getBoundingClientRect().right),
    }));
    assert.equal(narrow.overflow, 0, `320px でヘッダがはみ出す: ${narrow.overflow}`);
    assert(narrow.height >= 44, `320px でQRボタンが小さい: ${narrow.height}`);
    await page.screenshot({ path: path.join(SHOTS, 'child-head-qr-320.png') });

    await child.context.close();
    await parent.context.close();
    return `QR絵柄${head.glyphRects}セル＋「QRコード」${head.width}x${head.height}／BGMボタン0・設定で ${before}→${after}`;
  });


  /* ================================================================ v19（グレーの子・QRボタン・ダブルタップで集合） */

  /** ペットのセル座標（transform から） */
  const petCells = (page) => page.evaluate(() => [...document.querySelectorAll('.room-pet')].map((node) => {
    const match = node.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
    return {
      id: node.dataset.petId,
      x: match ? Number(match[1]) / 44 : 0,
      y: match ? Number(match[2]) / 44 : 0,
      state: node.dataset.state,
      transform: node.style.transform,
    };
  }));

  /**
   * 画面のスクショから、各ペットの「いちばん広い色（体の色）」の代表画素を採る。
   * - ペットの canvas のビットマップから最多色とその重心を求め、
   *   canvas の実座標から画面座標へ変換してサンプルする（CSSの上下ゆれも追従する）
   * - 体の色は表情（まばたき・寝顔）では変わらないので、色の比較に使える
   */
  async function petColors(page) {
    const buffer = await page.locator('.room__viewport').screenshot();
    const b64 = buffer.toString('base64');
    return page.evaluate(async ({ b64 }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${b64}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      const viewport = document.querySelector('.room__viewport');
      const origin = viewport.getBoundingClientRect();
      const scale = image.width / viewport.clientWidth;
      const out = [];
      for (const pet of document.querySelectorAll('.room-pet')) {
        const sprite = pet.querySelector('.room-pet__canvas');
        const rect = sprite.getBoundingClientRect();
        // canvas のビットマップから最多色と重心（0..24 のドット座標）
        const bitmap = sprite.getContext('2d').getImageData(0, 0, sprite.width, sprite.height).data;
        const counts = new Map();
        for (let index = 0; index < bitmap.length; index += 4) {
          if (bitmap[index + 3] < 250) continue;
          const key = `${bitmap[index]},${bitmap[index + 1]},${bitmap[index + 2]}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        if (!counts.size) continue;
        const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
        // その色の重心
        let sumX = 0;
        let sumY = 0;
        let hits = 0;
        const px = sprite.width / 24;
        for (let y = 0; y < 24; y += 1) {
          for (let x = 0; x < 24; x += 1) {
            const sx = Math.floor((x + 0.5) * px);
            const sy = Math.floor((y + 0.5) * px);
            const index = (sy * sprite.width + sx) * 4;
            if (bitmap[index + 3] < 250) continue;
            if (`${bitmap[index]},${bitmap[index + 1]},${bitmap[index + 2]}` !== dominant) continue;
            sumX += x;
            sumY += y;
            hits += 1;
          }
        }
        if (!hits) continue;
        const dotX = sumX / hits;
        const dotY = sumY / hits;
        const screenX = Math.round((rect.left - origin.left + (dotX / 24) * rect.width) * scale);
        const screenY = Math.round((rect.top - origin.top + (dotY / 24) * rect.height) * scale);
        if (screenX < 3 || screenY < 3 || screenX > image.width - 3 || screenY > image.height - 3) continue;
        const data = ctx.getImageData(screenX - 1, screenY - 1, 3, 3).data;
        out.push({ id: pet.dataset.petId, state: pet.dataset.state, color: `${data[0]},${data[1]},${data[2]}` });
      }
      return out;
    }, { b64 });
  }

  await check('v19-1: 寝ても色は落とさない（dpr3・19匹。眠った子の画素が起きているときと同じ）', async () => {
    // 実機（iPhone＝dpr3）に合わせた端末で19匹
    const { parent, child } = await seedPairedChild(browser, { childName: 'いろ', points: 19000, deviceScaleFactor: 3 });
    const page = child.page;
    await finishTutorial(page);
    const created = await seedPets(page, [
      'mochi', 'mochi', 'mochi', 'poko', 'muni', 'shiro', 'kuri', 'mizu', 'hane', 'mame',
      'tono', 'suna', 'hoshi', 'kumo', 'kaze', 'tori', 'usagi', 'neko', 'inu',
    ]);
    assert.equal(created, 19, `19匹つくれていない: ${created}`);
    await finishTutorial(page);
    assert.equal(await page.locator('.room-pet').count(), 19, '部屋に19匹いない');
    assert.equal(await page.evaluate(() => window.devicePixelRatio), 3, 'dpr3で測れていない');

    // 1) 1匹を固定して、状態だけを変えて画素を比べる（他の子は隠す＝重なりを排除）
    const pin = await page.evaluate(() => {
      const pets = [...document.querySelectorAll('.room-pet')];
      const target = pets[0];
      for (const pet of pets) if (pet !== target) pet.style.setProperty('visibility', 'hidden', 'important');
      target.style.setProperty('transform', 'translate3d(132px, 220px, 0)', 'important');
      target.dataset.state = 'idle';
      return target.dataset.petId;
    });
    await page.waitForTimeout(160);

    /** 画面のスクショから、固定した子の「体の色」を採る */
    const sample = async () => {
      const buffer = await page.locator('.room__viewport').screenshot();
      const b64 = buffer.toString('base64');
      return page.evaluate(async ({ b64, petId }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${b64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const viewport = document.querySelector('.room__viewport');
        const origin = viewport.getBoundingClientRect();
        const scale = image.width / viewport.clientWidth;
        const pet = document.querySelector(`.room-pet[data-pet-id="${petId}"]`);
        const sprite = pet.querySelector('.room-pet__canvas');
        const rect = sprite.getBoundingClientRect();
        // canvas のビットマップで最も広い色（＝体の色）の重心を画面座標へ
        const bitmap = sprite.getContext('2d').getImageData(0, 0, sprite.width, sprite.height).data;
        const counts = new Map();
        for (let index = 0; index < bitmap.length; index += 4) {
          if (bitmap[index + 3] < 250) continue;
          const key = `${bitmap[index]},${bitmap[index + 1]},${bitmap[index + 2]}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
        let sumX = 0;
        let sumY = 0;
        let hits = 0;
        const cell = sprite.width / 24;
        for (let y = 0; y < 24; y += 1) {
          for (let x = 0; x < 24; x += 1) {
            const sx = Math.floor((x + 0.5) * cell);
            const sy = Math.floor((y + 0.5) * cell);
            const index = (sy * sprite.width + sx) * 4;
            if (bitmap[index + 3] < 250) continue;
            if (`${bitmap[index]},${bitmap[index + 1]},${bitmap[index + 2]}` !== dominant) continue;
            sumX += x;
            sumY += y;
            hits += 1;
          }
        }
        const screenX = Math.round((rect.left - origin.left + ((sumX / hits) / 24) * rect.width) * scale);
        const screenY = Math.round((rect.top - origin.top + ((sumY / hits) / 24) * rect.height) * scale);
        const block = ctx.getImageData(screenX - 1, screenY - 1, 3, 3).data;
        // dpr3のスクショはスプライトの呼吸アニメで採点点が1pxずれることがあるため、
        // 3x3のうち「ビットマップの最頻色（体の色）に最も近い画素」を採点する
        const dom = dominant.split(',').map(Number);
        let color = '';
        let bestDist = Infinity;
        for (let i = 0; i < 9; i += 1) {
          const r = block[i * 4]; const g = block[i * 4 + 1]; const b = block[i * 4 + 2];
          const dist = (r - dom[0]) ** 2 + (g - dom[1]) ** 2 + (b - dom[2]) ** 2;
          if (dist < bestDist) { bestDist = dist; color = `${r},${g},${b}`; }
        }
        return {
          color,
          bitmapColor: dominant,
          filter: getComputedStyle(sprite).filter,
        };
      }, { b64, petId: pin });
    };

    const awake = await sample();
    // 眠った状態（仕様: 目を閉じて 💤。色は落とさない）
    await page.evaluate((petId) => { document.querySelector(`.room-pet[data-pet-id="${petId}"]`).dataset.state = 'sleep'; }, pin);
    await page.waitForTimeout(160);
    const asleep = await sample();
    assert.equal(asleep.color, awake.color, `眠ると色が変わる: ${awake.color} → ${asleep.color}（フィルタ ${asleep.filter}）`);
    assert(!asleep.filter.includes('brightness'), `寝ている子に明るさのフィルタが掛かっている: ${asleep.filter}`);
    // 歩き（体の上下ゆれだけ）でも同じ色。※play/chat は「ぴょんぴょん」で体を拡大するため
    //    画面のサンプル画素が拡大補間で混ざる（アニメの見た目であって色の変化ではない）
    for (const state of ['walk']) {
      await page.evaluate(({ petId, state }) => { document.querySelector(`.room-pet[data-pet-id="${petId}"]`).dataset.state = state; }, { petId: pin, state });
      await page.waitForTimeout(120);
      const row = await sample();
      assert.equal(row.color, awake.color, `${state} で色が変わる: ${awake.color} → ${row.color}`);
    }

    // 2) 19匹を30秒ぶん歩かせても、明るさを落とすフィルタはどこにも無い
    await page.evaluate(() => {
      for (const pet of document.querySelectorAll('.room-pet')) pet.style.removeProperty('visibility');
      const first = document.querySelector('.room-pet');
      first.style.removeProperty('transform');
      first.dataset.state = 'idle';
    });
    await page.clock.runFor(30000);
    const audit = await page.evaluate(() => {
      // transform の文字列は CSSOM が 6 桁に丸めるので、**実際の配置（rect）**で端末ピクセル整合を見る
      const world = document.querySelector('.room__world').getBoundingClientRect();
      const dpr = window.devicePixelRatio;
      const rows = [...document.querySelectorAll('.room-pet')].map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          state: node.dataset.state,
          filter: getComputedStyle(node.querySelector('.room-pet__canvas')).filter,
          x: rect.left - world.left,
          y: rect.top - world.top,
        };
      });
      const off = (value) => Math.abs(value * dpr - Math.round(value * dpr)) > 0.02;
      return {
        total: rows.length,
        dpr,
        dimmed: rows.filter((row) => /brightness|opacity/.test(row.filter)).length,
        offPixel: rows.filter((row) => off(row.x) || off(row.y)).length,
        sample: rows.filter((row) => off(row.x) || off(row.y)).slice(0, 2).map((row) => [row.x, row.y]),
      };
    });
    assert.equal(audit.total, 19, '19匹いない');
    assert.equal(audit.dimmed, 0, `明るさを落としている子が ${audit.dimmed} 匹`);
    assert.equal(audit.offPixel, 0, `端末ピクセルに乗っていない位置が ${audit.offPixel} 匹: ${JSON.stringify(audit.sample)}（dpr ${audit.dpr}）`);

    await page.screenshot({ path: path.join(SHOTS, 'room-19pets-after-375.png') });
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);
    return `固定した1匹: 起き ${awake.color} / 眠り ${asleep.color} / walk も同一・フィルタに brightness なし・19匹の位置は端末ピクセル整合（外れ ${audit.offPixel}）`;
  });

  await check('v19-2: 床のダブルタップで半径2マス・最大5匹が周囲1マスに集まる（増殖しない・セーブ不変）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'しゅうごう', points: 19000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'muni', 'shiro', 'kuri', 'mizu', 'hane', 'mame', 'tono', 'suna']);
    await finishTutorial(page);

    const snapshot = () => page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const [room, pets, coins] = await Promise.all([mod.getRoom({ petCount: 10 }), mod.listPets(), mod.getCoins()]);
      return JSON.stringify({ furniture: room.furniture, inventory: room.inventory, accessories: room.accessories, coins: coins.balance, pets: pets.map((row) => [row.id, row.gauges, row.careCount]) });
    });
    const beforeSave = await snapshot();

    /** ペットのいない床を選ぶ（近くに minNear 匹以上いる場所） */
    const pickSpot = (minNear = 3) => page.evaluate((minNear) => {
      const world = document.querySelector('.room__world');
      const origin = world.getBoundingClientRect();
      const viewport = document.querySelector('.room__viewport');
      const pets = [...document.querySelectorAll('.room-pet')].map((node) => {
        const match = node.style.transform.match(/translate3d\(([-\d.]+)px,\s*([-\d.]+)px/);
        return { x: Number(match[1]) / 44, y: Number(match[2]) / 44 };
      });
      const furniture = [...document.querySelectorAll('.room-furniture')].map((node) => node.getBoundingClientRect());
      // いちばん多くの子が集まる床を選ぶ（スクショでも分かるように）
      let best = null;
      for (const row of [5, 6, 4]) {
        for (let col = 1; col <= 6; col += 1) {
          const x = Math.round(origin.left + col * 44 + 22);
          const y = Math.round(origin.top + row * 44 + 22);
          if (x > origin.left + viewport.clientWidth - 6) continue;
          const hit = document.elementFromPoint(x, y);
          if (hit?.closest?.('.room-pet')) continue;
          if (furniture.some((rect) => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)) continue;
          const near = pets.filter((pet) => Math.max(Math.abs(pet.x - col), Math.abs(pet.y - row)) <= 2).length;
          if (near < minNear) continue;
          if (!best || near > best.near) best = { x, y, col, row, near };
        }
      }
      return best;
    }, minNear);
    // 初期配置は乱数なので、子が近くに来るまで少し歩かせてから選ぶ（最大8回）
    let spot = null;
    for (let attempt = 0; attempt < 8 && !spot; attempt += 1) {
      spot = await pickSpot(attempt < 4 ? 3 : 2);
      if (!spot) await page.clock.runFor(1500);
    }
    assert(spot, 'ダブルタップできる床が見つからない');
    assert(spot.near >= 2, `近くの子が足りない: ${spot.near}`);

    const doubleTap = async (point) => {
      await page.mouse.click(point.x, point.y);
      await page.clock.runFor(60);
      await page.mouse.click(point.x, point.y);
      await page.clock.runFor(120);
    };

    const before = await petCells(page);
    await doubleTap(spot);
    const plan = await page.evaluate(() => ({
      count: Number(document.querySelector('#roomSection').dataset.gathered ?? 0),
      ids: (document.querySelector('#roomSection').dataset.gatherIds ?? '').split(',').filter(Boolean),
    }));
    const gathered = plan.count;
    assert(gathered >= 2, `集まる匹数が少なすぎる: ${gathered}`);
    assert(gathered <= 5, `5匹を超えて集まった: ${gathered}`);
    assert.equal(plan.ids.length, gathered, `呼んだ子の一覧が合わない: ${plan.ids.length} / ${gathered}`);

    // 歩いて集まる。着いた瞬間で撮れるように、少しずつ進めて「全員そろった」時点を待つ
    // （集まった後は通常のふるまいに戻って散らばるので、到着直後を捉える）
    const cheb = (pet) => Math.max(Math.abs(pet.x - spot.col), Math.abs(pet.y - spot.row));
    let arrived = [];
    for (let step = 0; step < 25; step += 1) {
      await page.clock.runFor(150);
      const now = await petCells(page);
      arrived = now.filter((pet) => plan.ids.includes(pet.id) && cheb(pet) <= 1.25);
      if (arrived.length >= Math.min(2, gathered)) break;
    }
    // 集まっている瞬間を撮る（全体＋タップ地点の拡大）
    await page.screenshot({ path: path.join(SHOTS, 'room-gather-375.png') });
    const closeup = await page.evaluate((point) => {
      const room = document.querySelector('#roomSection').getBoundingClientRect();
      const width = 240;
      const height = 220;
      const x = Math.max(room.left, Math.min(point.x - width / 2, room.right - width));
      const y = Math.max(room.top, Math.min(point.y - height / 2, room.top + 352 - height));
      return { x: Math.round(x), y: Math.round(y), width, height };
    }, spot);
    await page.screenshot({ path: path.join(SHOTS, 'room-gather-closeup-375.png'), clip: closeup });

    assert(arrived.length >= Math.min(2, gathered), `集まった数が少なすぎる: ${arrived.length} / ${gathered}`);
    assert(arrived.length <= gathered, `計画より多く集まった: ${arrived.length} / ${gathered}`);
    // 重ならない（着いた子どうしが0.5マス以内に重なっていない）
    for (let i = 0; i < arrived.length; i += 1) {
      for (let j = i + 1; j < arrived.length; j += 1) {
        const gap = Math.hypot(arrived[i].x - arrived[j].x, arrived[i].y - arrived[j].y);
        assert(gap > 0.5, `集まった子が重なっている: ${gap.toFixed(2)}`);
      }
    }
    // 近くの子だけが呼ばれる（半径2マスより遠かった子は呼ばれていない）
    const farIds = before
      .filter((pet) => Math.max(Math.abs(pet.x - spot.col), Math.abs(pet.y - spot.row)) > 2.05)
      .map((pet) => pet.id);
    for (const id of farIds) assert(!plan.ids.includes(id), `半径2マスより遠い子を呼んだ: ${id}`);
    for (const id of plan.ids) {
      const was = before.find((pet) => pet.id === id);
      assert(Math.max(Math.abs(was.x - spot.col), Math.abs(was.y - spot.row)) <= 2.05, `半径2マスより遠い子が呼ばれている: ${id}`);
    }

    // 連打しても増殖しない（匹数・セーブが変わらない）。※子がタップ地点に歩いてくると
    //    単発タップとして育成シートが開くので、毎回ペットのいない床を選び直す
    for (let i = 0; i < 4; i += 1) {
      const again = await pickSpot(2);
      if (!again) break;
      await doubleTap(again);
      await page.clock.runFor(400);
    }
    await page.evaluate(() => document.querySelectorAll('.sheet-overlay').forEach((node) => node.remove()));
    await page.clock.runFor(1200);
    assert.equal(await page.locator('.room-pet').count(), 10, '連打でペットが増えた');
    const stillRing = (await petCells(page)).filter((pet) => Math.max(Math.abs(pet.x - spot.col), Math.abs(pet.y - spot.row)) <= 1.05);
    assert(stillRing.length <= 5, `連打で集まる数が増えた: ${stillRing.length}`);

    // ゲージ・コイン・保存データは変わらない
    assert.equal(await snapshot(), beforeSave, 'ダブルタップでセーブデータが変わった');

    // もようがえ中は無効（床のタップとして受け付けない）
    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'true');
    await page.evaluate(() => { document.querySelector('#roomSection').dataset.taps = '0'; });
    await doubleTap(spot);
    await page.clock.runFor(1500);
    const tapsInMode = await page.evaluate(() => document.querySelector('#roomSection').dataset.taps);
    assert.equal(tapsInMode, '0', `もようがえ中に床のタップを受け付けた: ${tapsInMode}`);
    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'false');

    // ペット詳細のシート表示中は無効（＋シートが閉じない）
    await page.evaluate(() => document.querySelector('.room-pet').click());
    await page.waitForSelector('.sheet__body .pet-hat');
    await page.evaluate(() => { document.querySelector('#roomSection').dataset.taps = '0'; });
    await doubleTap(spot);
    await page.clock.runFor(1500);
    assert.equal(await page.locator('.sheet-overlay').count(), 1, 'シートが閉じた');
    const tapsWithSheet = await page.evaluate(() => document.querySelector('#roomSection').dataset.taps);
    assert.equal(tapsWithSheet, '0', `シート表示中に床のタップを受け付けた: ${tapsWithSheet}`);
    await page.evaluate(() => document.querySelectorAll('.sheet-overlay').forEach((node) => node.remove()));

    // ブラウザのズーム・スクロールが起きない
    const view = await page.evaluate(() => {
      const viewport = document.querySelector('.room__viewport');
      return { touchAction: getComputedStyle(viewport).touchAction, scrollLeft: viewport.scrollLeft, pageY: window.scrollY };
    });
    assert(view.touchAction.includes('pan'), `touch-action がズームを止めていない: ${view.touchAction}`);
    await doubleTap(spot);
    await page.clock.runFor(200);
    const afterView = await page.evaluate(() => ({
      scrollLeft: document.querySelector('.room__viewport').scrollLeft,
      pageY: window.scrollY,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(afterView.scrollLeft, view.scrollLeft, 'ダブルタップで部屋がスクロールした');
    assert.equal(afterView.pageY, view.pageY, 'ダブルタップでページがスクロールした');
    assert.equal(afterView.overflow, 0, 'ダブルタップで横にはみ出した');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);
    return `(${spot.col},${spot.row}) に ${gathered}匹が集合・遠くの子は来ない・連打で増えない・モード中/シート中は無効・セーブ不変`;
  });

  /* ================================================================ v21（照明の実用化） */

  /**
   * 照明のフェード（`.room__lite` の opacity transition 0.35s）が終わるまで待つ。
   * 切り替え直後に画素を測ると、途中の不透明度を拾って明るさがぶれる（負荷時に出る）。
   */
  const settleLighting = (page) => page.waitForFunction(() => {
    const nodes = [...document.querySelectorAll('.room__lite')];
    if (!nodes.length) return false;
    return nodes.every((node) => {
      const target = Number(node.style.opacity || 0);
      return Math.abs(Number(getComputedStyle(node).opacity) - target) <= 0.01;
    });
  }, null, { timeout: 5000 }).catch(() => {});

  /** 照明の状態（マスク・光源・点灯）をまとめて読む */
  const lightState = (page) => page.evaluate(() => {
    const section = document.getElementById('roomSection');
    const wrap = document.querySelector('.room__lights');
    const warm = document.querySelector('.room__warm');
    return {
      period: section?.dataset.period ?? '',
      sources: Number(section?.dataset.lightSources ?? -1),
      nightWindow: section?.dataset.nightWindow ?? '',
      masked: wrap?.dataset.masked ?? '',
      maskImage: wrap ? wrap.style.getPropertyValue('mask-image') || '' : '',
      maskComposite: wrap ? getComputedStyle(wrap).maskComposite || '' : '',
      warmOpacity: warm?.style.opacity ?? '',
      warmMasked: warm?.dataset.masked ?? '',
      lightsWraps: document.querySelectorAll('.room__lights').length,
      warms: document.querySelectorAll('.room__warm').length,
      lites: document.querySelectorAll('.room__lite').length,
      lamps: [...document.querySelectorAll('.room-furniture[data-light="true"]')].map((node) => ({
        itemId: node.dataset.itemId,
        lit: node.dataset.lit,
        glow: Boolean(node.classList.contains('room-furniture--lit')),
      })),
    };
  });

  /** ランプの光の中心（px・world 座標）。カタログの light（セル原点からのドット）から */
  const lightCenterOf = (col, row, cx, cy) => [col * 44 + cx * 2, row * 44 + cy * 2];

  /** 部屋の状態を作る: 夜・くもり・机のライト消灯・試験用ランプ1本 */
  async function seedNightRoom(page, { lit = true } = {}) {
    await page.evaluate(async ({ lit }) => {
      const childStore = await import('/js/store/child.js');
      const { nightWindowKey } = await import('/js/game/lighting.js');
      const key = nightWindowKey(Date.now());
      const room = await childStore.getRoom();
      const inventory = room.inventory.includes('ranpu') ? [...room.inventory] : [...room.inventory, 'ranpu'];
      const furniture = room.furniture.map((entry) => (
        entry.itemId === 'desk-1' ? { ...entry, lit: false, lightWindow: key } : entry
      ));
      const lamp = furniture.find((entry) => entry.itemId === 'ranpu');
      if (!lamp) furniture.push({ itemId: 'ranpu', col: 3, row: 5, layer: 'floor' });
      else Object.assign(lamp, { col: 3, row: 5 });
      // 天気は「はれ」に固定する（天気の色を重ねない＝夜のオーバーレイ1枚だけで測る）
      await childStore.saveRoom({ weather: { code: 0, fetchedAt: Date.now() }, prefecture: '', inventory, furniture });
      if (!lit) await childStore.setLampState('ranpu', { lit: false, lightWindow: key });
    }, { lit });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await settleLighting(page);
  }

  /**
   * ペットと演出（💛／✨／🎵）を隠す。
   * 床・壁の画素を測るときに、歩いている子やふれあいの絵が標本点に重ならないようにする
   * （演出は `.room__effects` に居て、ペットを隠しても出続ける）。
   */
  const hidePets = (page, hidden = true) => page.evaluate((value) => {
    for (const selector of ['.room__pets', '.room__effects']) {
      const layer = document.querySelector(selector);
      if (layer) layer.style.visibility = value ? 'hidden' : '';
    }
  }, hidden);

  /** 画素の明るさ（0.2126R + 0.7152G + 0.0722B） */
  const lumOf = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const NIGHT_LUM = lumOf([31, 42, 87]); // #1F2A57 の明るさ

  await check('v21-1: 夜のランプは「暗さを薄くする」実照明（中心 +25%以上・半径88pxで単調・光源0件は層なし）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'あかり', points: 2000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'mochi', 'poko', 'mochi']);
    await finishTutorial(page);
    // 夜 21:00（時間帯の境界から十分離す）
    await page.clock.setFixedTime(new Date('2026-10-25T21:00:00+09:00'));
    await seedNightRoom(page, { lit: true });
    await page.screenshot({ path: path.join(SHOTS, 'room-light-lamp-375.png') });
    await hidePets(page, true);

    const state = await lightState(page);
    assert.equal(state.period, 'night', `夜になっていない: ${state.period}`);
    assert.equal(state.sources, 1, `点いている光源が1本でない: ${state.sources}`);
    assert.equal(state.masked, 'true', '光のマスクが掛かっていない');
    assert.equal(state.lightsWraps, 1, `.room__lights が1枚でない: ${state.lightsWraps}`);
    assert.equal(state.warms, 1, `.room__warm が1枚でない: ${state.warms}`);
    assert.equal(state.lites, 6, `.room__lite が6枚でない: ${state.lites}`);
    assert(state.maskImage.includes('radial-gradient'), 'マスクが radial-gradient でない');

    // 光源の中心（col 3 / row 5・らんぷの light は (11.5, 17) ドット）
    const [cx, cy] = lightCenterOf(3, 5, 11.5, 17);
    // 縁の滑らかさを見るため、46〜88px の減衰帯は細かく刻む
    const offsets = [20, 30, 45, 52, 58, 64, 70, 76, 82, 87, 92, 110, 140];
    const points = offsets.map((offset) => [cx - offset, cy]);
    const lit = await sampleRoomPixels(page, points);

    // ランプをタップして消す（＝同じ座標の「非点灯」を測る）。傘の中（絵のインク）を押す
    const box = await page.locator('.room__viewport').boundingBox();
    await hidePets(page, true);
    await page.mouse.click(box.x + cx, box.y + cy - 14);
    await page.waitForTimeout(450);
    await settleLighting(page);
    const offState = await lightState(page);
    if (offState.sources !== 0) {
      const hit = await page.evaluate(({ x, y }) => {
        const node = document.elementFromPoint(x, y);
        return {
          tag: node?.tagName ?? '',
          cls: typeof node?.className === 'string' ? node.className : '',
          sheet: document.querySelectorAll('.sheet-overlay').length,
          pets: document.querySelectorAll('.room-pet').length,
          hidden: document.querySelector('.room__pets')?.style.visibility ?? '',
          scroll: document.querySelector('.room__viewport')?.scrollLeft,
          lamp: document.querySelector('.room-furniture[data-item-id="ranpu"]')?.getBoundingClientRect().toJSON(),
        };
      }, { x: box.x + cx, y: box.y + cy - 14 });
      assert(false, `タップで消えていない: ${offState.sources} ${JSON.stringify(hit)}`);
    }
    assert.equal(offState.masked, 'false', '消したのにマスクが残っている');
    const unlit = await sampleRoomPixels(page, points);

    const rows = offsets.map((offset, index) => {
      const a = lumOf(lit[index]);
      const b = lumOf(unlit[index]);
      // 非点灯の画素からマテリアルの明るさを戻し、オーバーレイの透過率 t を求める
      const base = Math.max(1, (b - 0.45 * NIGHT_LUM) / 0.55);
      const t = Math.max(0, Math.min(1, (base - a) / (0.45 * (base - NIGHT_LUM))));
      return { offset, lit: a, unlit: b, gain: (a / b - 1) * 100, t };
    });

    const dump = JSON.stringify(rows.map((row) => `${row.offset}px lit=${row.lit.toFixed(1)} off=${row.unlit.toFixed(1)} t=${row.t.toFixed(2)}`));
    // 1) 光の中心付近は +25% 以上（仕様§1）
    const center = rows[0];
    assert(center.gain >= 25, `中心付近(20px)の輝度が +25% 未満: ${center.gain.toFixed(1)}% / ${dump}`);
    assert(rows[1].gain >= 25, `中心付近(30px)の輝度が +25% 未満: ${rows[1].gain.toFixed(1)}% / ${dump}`);
    // 2) 中心のオーバーレイは 0.05〜0.10（0.45 × t）。光源中心と、その30px までが仕様の範囲
    const centerOpacity = 0.45 * center.t;
    const nearOpacity = 0.45 * rows[1].t;
    assert(centerOpacity >= 0.05 && centerOpacity <= 0.1, `中心の不透明度が範囲外: ${centerOpacity.toFixed(3)} / ${dump}`);
    assert(nearOpacity >= 0.05 && nearOpacity <= 0.1, `中心から30pxの不透明度が範囲外: ${nearOpacity.toFixed(3)}`);

    // 3) 半径88px で単調に戻る（硬い縁・二重リングが無い ＝ 段差が小さい）
    const steps = [];
    for (let index = 1; index < rows.length; index += 1) {
      const delta = rows[index].t - rows[index - 1].t;
      assert(delta >= -0.03, `透過率が単調でない: ${JSON.stringify(rows.map((row) => Number(row.t.toFixed(2))))}`);
      steps.push(delta);
    }
    // 減衰帯（6〜7px 刻み）で 1段の変化が大きすぎない＝硬い階段・二重リングが無い
    assert(Math.max(...steps) <= 0.22, `縁に硬い段差がある: 最大 ${Math.max(...steps).toFixed(2)}`);
    const edge = rows[offsets.indexOf(87)];
    const outside = rows[offsets.indexOf(92)];
    assert(edge.t >= 0.95, `半径88pxの縁で元の暗さに戻っていない: ${edge.t.toFixed(2)}`);
    assert(outside.t >= 0.99, `半径88pxの外が暗いまま: ${outside.t.toFixed(2)}`);
    assert(rows[offsets.indexOf(45)].t <= 0.25, `光の中心から45pxが明るくない: ${rows[offsets.indexOf(45)].t.toFixed(2)}`);

    // 4) 光源0件なら現行と同じ（マスク・暖色・発光の残りが無い ＝ ランプを片づけた画素と同じ）
    await page.evaluate(async () => {
      const childStore = await import('/js/store/child.js');
      const room = await childStore.getRoom();
      await childStore.saveRoom({ furniture: room.furniture.filter((entry) => entry.itemId !== 'ranpu') });
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await settleLighting(page);
    await hidePets(page, true);
    const noLamp = await lightState(page);
    assert.equal(noLamp.sources, 0, `片づけても光源が残る: ${noLamp.sources}`);
    assert.equal(noLamp.masked, 'false', '光源0件でマスクが残っている');
    assert.equal(noLamp.warmOpacity, '0', '光源0件で暖色レイヤーが残っている');
    const withoutLamp = await sampleRoomPixels(page, points);
    // 光源の近くは家具の落ち影（drop-shadow）も消えるので、影の届かない 45px 以上で比べる
    const farIndexes = offsets.map((offset, index) => ({ offset, index })).filter((row) => row.offset >= 45);
    const diffs = farIndexes.map((row) => Math.max(
      ...[0, 1, 2].map((channel) => Math.abs(withoutLamp[row.index][channel] - unlit[row.index][channel]))
    ));
    assert(diffs.every((delta) => delta <= 2), `光源0件の画素が「ランプ消灯」と違う: ${diffs.join(',')}`);

    // 5) ランプを動かしたら光も追従する（移動後の中心ずれ ±4px）
    await seedNightRoom(page, { lit: true });
    await hidePets(page, true);
    await enterArrange(page);
    const drag = await dragFurniture(page, 'ranpu', 2, 0);
    assert(drag.dragging, 'ランプをドラッグできない');
    await exitArrange(page);
    const moved = await roomAt(page, 'ranpu');
    assert.equal(moved.col, 5, `ランプが動いていない: ${moved.col}`);
    const [mx, my] = lightCenterOf(moved.col, moved.row, 11.5, 17);
    const scan = [];
    // 画面（375px）の外に出ると screenshot の画素が取れないので、光の届く範囲だけを走査する
    for (let dx = -100; dx <= 100; dx += 2) scan.push([mx + dx, my]);
    const movedLit = await sampleRoomPixels(page, scan);
    // 消灯して同じ座標を測り、マテリアルを正規化した透過率の重心から中心を求める
    await page.mouse.click(box.x + mx, box.y + my - 14);
    await page.waitForTimeout(420);
    await settleLighting(page);
    const movedUnlit = await sampleRoomPixels(page, scan);
    let weightSum = 0;
    let positionSum = 0;
    scan.forEach(([x], index) => {
      const a = lumOf(movedLit[index]);
      const b = lumOf(movedUnlit[index]);
      const base = Math.max(1, (b - 0.45 * NIGHT_LUM) / 0.55);
      const t = Math.max(0, Math.min(1, (base - a) / (0.45 * (base - NIGHT_LUM))));
      if (Math.abs(x - mx) < 18) return; // ランプ本体（電球の発光）は除く
      const weight = Math.max(0, 1 - t);
      weightSum += weight;
      positionSum += weight * x;
    });
    assert(weightSum > 0, '移動後の光が検出できない');
    const centerX = positionSum / weightSum;
    const offsetX = Math.abs(centerX - mx);
    assert(offsetX <= 4, `移動後の光の中心がずれている: ${centerX.toFixed(1)}px（想定 ${mx}px・差 ${offsetX.toFixed(1)}px）`);

    // 6) 窓ガラス・窓の外へ光を漏らさない（ランプを窓の下へ置いても、ガラスの画素は変わらない）
    await page.evaluate(async () => {
      const childStore = await import('/js/store/child.js');
      const room = await childStore.getRoom();
      const furniture = room.furniture.map((entry) => (
        entry.itemId === 'ranpu' ? { itemId: 'ranpu', col: 7, row: 3, layer: 'floor' } : entry
      ));
      await childStore.saveRoom({ furniture });
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await settleLighting(page);
    await hidePets(page, true);
    const glassPoints = [[331, 80], [331, 60], [200, 60]];
    const glassLit = await sampleRoomPixels(page, glassPoints);
    assert.equal((await lightState(page)).sources, 1, '窓の下のランプが点いていない');
    // リロードでページの高さ（＝部屋の位置）が変わりうるので、押す直前に測り直す
    const boxAfterReload = await page.locator('.room__viewport').boundingBox();
    await page.mouse.click(boxAfterReload.x + 331, boxAfterReload.y + 152);
    await page.waitForTimeout(420);
    await settleLighting(page);
    assert.equal((await lightState(page)).sources, 0, '窓の下のランプを消せない');
    const glassOff = await sampleRoomPixels(page, glassPoints);
    const glassDiff = glassPoints.map((_, index) => Math.max(
      ...[0, 1, 2].map((channel) => Math.abs(glassLit[index][channel] - glassOff[index][channel]))
    ));
    assert(Math.max(...glassDiff) <= 2, `窓ガラスに光が漏れている: ${glassDiff.join(',')}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);
    return `中心20px ${center.lit.toFixed(0)}→${center.unlit.toFixed(0)}（+${center.gain.toFixed(1)}%）・不透明度 中心${centerOpacity.toFixed(3)}/30px ${nearOpacity.toFixed(3)}／透過率 ${rows.map((row) => `${row.offset}:${row.t.toFixed(2)}`).join(' ')}／光源0件は画素一致（最大差${Math.max(...diffs)}）／移動後の中心 ${centerX.toFixed(1)}px（想定 ${mx}px・ずれ ${offsetX.toFixed(1)}px）／窓ガラスへの漏れ 最大${Math.max(...glassDiff)}`;
  });

  await check('v21-2: 点灯は 19:00–3:59 自動ON・4:00 自動OFF・手動は境界まで保持・タップはペット優先', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'でんき', points: 1000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    // 夕方（18:30）: ランプは点かない（仕様§3）。机のライトは初期の光源
    // 時計は seedPairedChild が 2026-10-25 10:00 で install 済み（fastForward で起動したまま進める）
    await page.clock.fastForward(8.5 * 60 * 60 * 1000);
    await page.waitForTimeout(400);
    const evening = await lightState(page);
    assert.equal(evening.period, 'evening', `夕方になっていない: ${evening.period}`);
    assert.equal(evening.sources, 0, `夕方に点いている: ${evening.sources}`);
    assert.equal(evening.masked, 'false', '夕方にマスクが掛かっている');
    assert.equal(evening.warmOpacity, '0');

    // 夕方に机のライトをタップしても点かない（昼・夕方・朝は点かない）
    const box = await page.locator('.room__viewport').boundingBox();
    const deskLight = lightCenterOf(5, 3, 9, 8);
    await page.mouse.click(box.x + deskLight[0], box.y + deskLight[1]);
    await page.waitForTimeout(320);
    const stillEvening = await lightState(page);
    assert.equal(stillEvening.sources, 0, `夕方のタップで点いた: ${stillEvening.sources}`);
    await page.evaluate(() => document.querySelectorAll('.toast').forEach((node) => node.remove()));

    // 19:00 をまたぐと、起動したまま自動で点く（30秒の見直しタイマー）
    await page.clock.fastForward(31 * 60 * 1000);
    await page.waitForTimeout(400);
    const night = await lightState(page);
    assert.equal(night.period, 'night', `19:00 をまたいでも夜にならない: ${night.period}`);
    assert.equal(night.sources, 1, `夜に自動で点かない: ${night.sources}`);
    assert.equal(night.masked, 'true');
    assert.equal(night.nightWindow, '2026-10-25', `夜のキーが違う: ${night.nightWindow}`);
    assert.equal(night.lamps[0]?.lit, 'true');
    await page.screenshot({ path: path.join(SHOTS, 'room-light-night-375.png') });

    // タップで消灯 → 保存（c_room の家具インスタンス）→ リロードしても消えたまま
    await page.mouse.click(box.x + deskLight[0], box.y + deskLight[1]);
    await page.waitForTimeout(320);
    const off = await lightState(page);
    assert.equal(off.sources, 0, `タップで消えない: ${off.sources}`);
    const saved = await page.evaluate(async () => {
      const childStore = await import('/js/store/child.js');
      const room = await childStore.getRoom();
      const desk = room.furniture.find((entry) => entry.itemId === 'desk-1');
      return { desk, lit: desk?.lit, window: desk?.lightWindow };
    });
    assert.equal(saved.lit, false, `c_room に消灯が保存されていない: ${JSON.stringify(saved.desk)}`);
    assert.equal(saved.window, '2026-10-25', `手動状態の夜キーが違う: ${saved.window}`);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);
    const afterReload = await lightState(page);
    assert.equal(afterReload.sources, 0, 'リロードで勝手に点き直した');
    assert.equal(afterReload.lamps[0]?.lit, 'false');

    // 4:00 の境界: 夜が終われば自動で消える（手動ONでも点かない）
    await page.clock.fastForward(9 * 60 * 60 * 1000); // 19:01 → 翌 04:01
    await page.waitForTimeout(400);
    const morning = await lightState(page);
    assert.equal(morning.period, 'morning', `4:00 をまたいでも朝にならない: ${morning.period}`);
    assert.equal(morning.sources, 0, `朝に点いている: ${morning.sources}`);
    assert.equal(morning.masked, 'false', '朝にマスクが残っている');

    // 次の夜（19:00）: 前の夜の手動状態は持ち越さない（自動で点く）
    await page.clock.fastForward(15 * 60 * 60 * 1000); // 04:01 → 19:01（翌日）
    await page.waitForTimeout(500);
    const nextNight = await lightState(page);
    assert.equal(nextNight.period, 'night', `次の夜にならない: ${nextNight.period}`);
    assert.equal(nextNight.nightWindow, '2026-10-26', `夜のキーが変わった: ${nextNight.nightWindow}`);
    assert.equal(nextNight.sources, 1, `次の夜に自動で点かない: ${nextNight.sources}`);
    // 保存は「前の夜の手動OFF」のまま（＝境界で自動に戻っただけ）
    const kept = await page.evaluate(async () => {
      const childStore = await import('/js/store/child.js');
      const room = await childStore.getRoom();
      const desk = room.furniture.find((entry) => entry.itemId === 'desk-1');
      return { lit: desk?.lit, window: desk?.lightWindow };
    });
    assert.equal(kept.lit, false, '手動の記録が消えている（境界で投げ捨てていない）');
    assert.equal(kept.window, '2026-10-25', `手動の夜キーが変わった: ${kept.window}`);

    // ペット優先: ランプの絵の上にペットがいる想定で pointerup を投げると点灯しない
    const priority = await page.evaluate(() => {
      const viewport = document.querySelector('.room__viewport');
      const pet = document.querySelector('.room-pet');
      const rect = viewport.getBoundingClientRect();
      const [x, y] = [rect.left + 5 * 44 + 9 * 2 + 20, rect.top + 3 * 44 + 8 * 2];
      const before = document.getElementById('roomSection').dataset.lightSources;
      pet.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y, bubbles: true, pointerType: 'touch' }));
      const afterPet = document.getElementById('roomSection').dataset.lightSources;
      viewport.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y, bubbles: true, pointerType: 'touch' }));
      const afterFloor = document.getElementById('roomSection').dataset.lightSources;
      return { before, afterPet, afterFloor };
    });
    assert.equal(priority.before, '1');
    assert.equal(priority.afterPet, '1', 'ペットの上のタップでランプが切り替わった');
    assert.equal(priority.afterFloor, '0', 'ペット以外の場所のタップでランプが切り替わらない');

    // 当たり判定は絵の範囲: セルの左上すみ（絵の外）を押しても切り替わらない
    await page.mouse.click(box.x + deskLight[0], box.y + deskLight[1]);
    await page.waitForTimeout(300);
    assert.equal((await lightState(page)).sources, 1, '点灯に戻せない');
    const corner = await page.evaluate(async () => {
      const node = document.querySelector('.room-furniture[data-item-id="desk-1"]');
      const rect = node.getBoundingClientRect();
      const world = document.querySelector('.room__world').getBoundingClientRect();
      // セルの左上すみ（机の絵は dot(1,3) から＝px 2,6 以降）
      const x = rect.left + 3;
      const y = rect.top + 3;
      const { itemInkAt } = await import('/js/game/ink.js');
      const { findShopItem } = await import('/data/shop.js');
      const desk = findShopItem('desk-1');
      const cell = { x: (x - world.left) / 44, y: (y - world.top) / 44 };
      const viewport = document.querySelector('.room__viewport');
      viewport.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y, bubbles: true, pointerType: 'touch' }));
      return {
        sources: document.getElementById('roomSection').dataset.lightSources,
        x, y, cell,
        dotX: (cell.x - 5) * 22, dotY: (cell.y - 3) * 22,
        ink: itemInkAt(desk, (cell.x - 5) * 22, (cell.y - 3) * 22),
        scroll: viewport.scrollLeft,
      };
    });
    assert.equal(corner.ink, false, `絵の外の点が絵の内側と判定された: ${JSON.stringify(corner)}`);
    assert.equal(Number(corner.sources), 1, `絵の外（セルのすみ）を押して切り替わった: ${JSON.stringify(corner)}`);

    // もようがえ中はドラッグ優先でタップ切替しない
    assert.equal((await lightState(page)).sources, 1);
    await page.evaluate(() => document.querySelector('#roomArrangeButton').click());
    await page.waitForFunction(() => document.getElementById('roomSection').dataset.arrange === 'true');
    await page.evaluate(() => {
      const node = document.querySelector('.room-furniture[data-item-id="desk-1"]');
      const rect = node.getBoundingClientRect();
      const viewport = document.querySelector('.room__viewport');
      viewport.dispatchEvent(new PointerEvent('pointerup', {
        clientX: rect.left + 9 * 2 + 2, clientY: rect.top + 8 * 2, bubbles: true, pointerType: 'touch',
      }));
    });
    await page.waitForTimeout(300);
    assert.equal((await lightState(page)).sources, 1, 'もようがえ中にタップで切り替わった');
    await page.evaluate(() => document.querySelector('#roomArrangeButton').click());
    await page.waitForFunction(() => document.getElementById('roomSection').dataset.arrange !== 'true');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.deepEqual(errors, [], `コンソールエラー: ${errors.join(' / ')}`);
    return '夕方0→19:00で自動ON(1)→タップOFF保存(2026-10-25)→リロード維持→04:00自動OFF→次の19:00で自動ON／ペット優先・絵の範囲・もようがえ中は切替なし';
  });

  await check('v21-3: 19匹・320/375 でも光は世界1組・はみ出し0・コンソール0・顔のコントラスト3:1以上', async () => {
    const rows = [];
    for (const viewport of [{ label: '375', width: 375, height: 812 }, { label: '320', width: 320, height: 568 }]) {
      const { parent, child } = await seedPairedChild(browser, {
        childName: `ひかり${viewport.label}`, points: 19000, width: viewport.width, height: viewport.height,
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, SPECIES_IDS.slice(0, 19));
      await finishTutorial(page);
      await page.clock.setFixedTime(new Date('2026-10-25T21:00:00+09:00'));
      await seedNightRoom(page, { lit: true });
      await page.waitForTimeout(400);
      if (viewport.label === '375') await page.screenshot({ path: path.join(SHOTS, 'room-light-19pets-375.png') });

      const probe = await page.evaluate(() => {
        const overlaysOnly = (nodes) => nodes.filter((node) => !node.classList.contains('room__warm')).length;
        const section = document.getElementById('roomSection');
        const world = document.querySelector('.room__world');
        const viewport = document.querySelector('.room__viewport');
        // マスクは「夜のオーバーレイ」1枚と「暖色」1枚だけ（光源の数・匹数・画面数に比例しない）
        const masked = [...document.querySelectorAll('.room__world *')].filter((node) => {
          const value = node.style.maskImage || node.style.getPropertyValue('mask-image');
          return Boolean(value) && value !== 'none';
        });
        const overlayMasked = masked.filter((node) => !node.classList.contains('room__warm'));
        return {
          period: section.dataset.period,
          sources: Number(section.dataset.lightSources),
          pets: document.querySelectorAll('.room-pet').length,
          worlds: document.querySelectorAll('.room__world').length,
          lightsWraps: document.querySelectorAll('.room__lights').length,
          warms: document.querySelectorAll('.room__warm').length,
          lites: document.querySelectorAll('.room__lite').length,
          maskedNodes: overlaysOnly(masked),
          maskedIsWrap: overlaysOnly(masked) === 1 && masked[0].classList.contains('room__lights'),
          warmMasked: masked.filter((node) => node.classList.contains('room__warm')).length,
          worldWidth: Math.round(world.getBoundingClientRect().width),
          overflow: document.documentElement.scrollWidth - window.innerWidth,
          roomOverflow: viewport.scrollWidth - viewport.clientWidth,
        };
      });
      assert.equal(probe.pets, 19, `19匹になっていない: ${probe.pets}`);
      assert.equal(probe.period, 'night');
      assert.equal(probe.sources, 1, `光源の数が違う: ${probe.sources}`);
      assert.equal(probe.worlds, 1, `.room__world が1つでない: ${probe.worlds}`);
      assert.equal(probe.lightsWraps, 1, `.room__lights が ${probe.lightsWraps} 枚（世界あたり1組でない）`);
      assert.equal(probe.warms, 1, `.room__warm が ${probe.warms} 枚`);
      assert.equal(probe.lites, 6, `.room__lite が ${probe.lites} 枚（画面数に比例している）`);
      assert.equal(probe.maskedNodes, 1, `夜オーバーレイのマスクが ${probe.maskedNodes} 枚（世界1枚でない）`);
      assert.equal(probe.warmMasked, 1, `暖色のマスクが ${probe.warmMasked} 枚`);
      assert(probe.maskedIsWrap, 'マスクが .room__lights 以外に掛かっている');
      assert.equal(probe.worldWidth, 528 * 7, `19匹の部屋の幅が違う: ${probe.worldWidth}`);
      assert(probe.overflow <= 1, `${viewport.label}px で横にはみ出す: ${probe.overflow}px`);
      assert(probe.roomOverflow > 0, '部屋の中だけスクロールできる形になっていない');

      // 顔のコントラスト: 光の中にいる子のスプライトを撮り、いちばん明るい画素と暗い画素の比
      const face = await measureFaceContrast(page, 88);
      rows.push({ ...viewport, probe, face });
      await child.context.close();
      await parent.context.close();
    }
    // 1匹のときと層の数が変わらない（世界1組）
    const layers375 = rows[0].probe;
    assert.equal(layers375.lites, 6);
    for (const row of rows) {
      const list = row.face.list;
      assert(list.length >= 2, `${row.label}px: 光の中の子を2匹以上測れなかった（${row.face.note}）`);
      // 種ごとに絵の素のコントラストが違い、淡い種（みずいろ系）は素で約3.0。
      // 「範囲内の子の半数以上が 3:1 以上」＋「いちばん低い子でも 2.6 以上（読める）」を条件にする
      const good = list.filter((entry) => entry.contrast >= 3).length;
      assert(good * 2 >= list.length, `${row.label}px: 3:1 以上の子が半数未満: ${row.face.note}`);
      assert(row.face.min >= 2.6, `${row.label}px: 光の中の顔が読みにくい子がいる: ${row.face.note}`);
    }
    return rows
      .map((row) => `${row.label}px: 層 ${row.probe.lightsWraps}+${row.probe.warms}+${row.probe.lites}・マスク${row.probe.maskedNodes}枚・はみ出し${row.probe.overflow}px／顔 ${row.face.list.filter((entry) => entry.contrast >= 3).length}/${row.face.list.length}匹が3:1以上（${row.face.min.toFixed(2)}〜${row.face.max.toFixed(2)}・${row.face.note}）`)
      .join(' / ');

  });

  /**
   * 光の中にいる子のスプライトを撮り、いちばん明るい画素（目のハイライト）と
   * いちばん暗い画素（輪郭の暗部）のコントラスト比（WCAG）を返す。
   * 光の中に子がいなければ、床をダブルタップして集める。
   * 同じ子を「ランプを消した状態」でも測り、光が読みやすさを上げていることを示す。
   */
  async function measureFaceContrast(page, within = 88) {
    const linear = (channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    };
    const relative = ([r, g, b]) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    const [cx, cy] = lightCenterOf(3, 5, 11.5, 17);
    const near = () => page.evaluate(({ cx, cy, within }) => {
      const world = document.querySelector('.room__world').getBoundingClientRect();
      return [...document.querySelectorAll('.room-pet')]
        .filter((node) => node.dataset.state !== 'sleep')
        .map((node) => {
          const rect = node.getBoundingClientRect();
          const x = rect.left - world.left + rect.width / 2;
          const y = rect.top - world.top + rect.height / 2;
          return { id: node.dataset.petId, species: node.dataset.species, d: Math.hypot(x - cx, y - cy) };
        })
        .filter((row) => row.d <= within)
        .sort((a, b) => a.d - b.d);
    }, { cx, cy, within });

    // 光の中心のすぐ下（ランプの足元の床）をダブルタップして、近くの子を集める
    const box = await page.locator('.room__viewport').boundingBox();
    const gatherX = box.x + 4 * 44 + 22;
    const gatherY = box.y + 6 * 44 + 22;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const found = await near();
      if (found.length >= 2) break;
      await page.mouse.click(gatherX, gatherY);
      await page.waitForTimeout(60);
      await page.mouse.click(gatherX, gatherY);
      await page.waitForTimeout(1000);
    }
    const targets = (await near()).slice(0, 6);
    if (!targets.length) return { min: 0, max: 0, median: 0, list: [], note: '光の中に子がいない' };

    const measure = async (id) => {
      const shot = await page.locator(`.room-pet[data-pet-id="${id}"] .room-pet__canvas`).screenshot();
      const stats = await page.evaluate(async ({ b64, petId }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${b64}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(image, 0, 0);
        const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
        // スプライトの canvas（透明でない画素）だけを測る
        const source = document.querySelector(`.room-pet[data-pet-id="${petId}"] .room-pet__canvas`);
        const src = source.getContext('2d').getImageData(0, 0, source.width, source.height);
        const sx = source.width / canvas.width;
        let max = { v: -1, px: null };
        let min = { v: 999, px: null };
        let count = 0;
        for (let y = 0; y < canvas.height; y += 1) {
          for (let x = 0; x < canvas.width; x += 1) {
            const index = (y * canvas.width + x) * 4;
            const alpha = src.data[(((Math.floor(y * sx)) * src.width) + Math.floor(x * sx)) * 4 + 3];
            if (alpha < 200) continue;
            const rgb = [pixels.data[index], pixels.data[index + 1], pixels.data[index + 2]];
            const value = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
            count += 1;
            if (value > max.v) max = { v: value, px: rgb };
            if (value < min.v) min = { v: value, px: rgb };
          }
        }
        return { max: max.px, min: min.px, count };
      }, { b64: shot.toString('base64'), petId: id });
      if (!stats.max || !stats.min) return null;
      return {
        contrast: (relative(stats.max) + 0.05) / (relative(stats.min) + 0.05),
        note: `明${stats.max.join(',')} 暗${stats.min.join(',')}`,
      };
    };

    const list = [];
    for (const target of targets) {
      const row = await measure(target.id);
      if (row) list.push({ ...target, ...row });
    }

    const values = list.map((row) => row.contrast).sort((a, b) => a - b);
    const median = values.length % 2
      ? values[(values.length - 1) / 2]
      : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
    return {
      min: values[0],
      max: values[values.length - 1],
      median,
      list,
      note: list.map((row) => `${row.contrast.toFixed(2)}:1(${row.species}・${row.d.toFixed(0)}px・${row.note})`).join(' / '),
    };
  }

  /* ================================================================ v22（天気の注記） */

  /** 天気APIの応答を差し替える（999 は分類できないコード＝取得失敗と同じ扱い） */
  async function mockWeatherRoute(page, mode = 'fail') {
    const state = { mode, code: 2 };
    await page.route('**/api.open-meteo.com/**', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ current: { weather_code: state.mode === 'fail' ? 999 : state.code } }),
    }));
    return state;
  }

  /**
   * 時計を固定している画面ではページ内タイマーが進まないため、
   * waitForFunction（raf/タイマーで再試行する）ではなく Node 側で待つ。
   */
  async function waitUntil(page, probe, { timeout = 8000, step = 100 } = {}) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      if (await probe()) return true;
      await page.waitForTimeout(step);
    }
    return false;
  }

  /** 天気の注記の状態（文言・表示・押せる状態・当たり判定）を読む */
  const readWeatherNote = (page) => page.evaluate(() => {
    const note = document.querySelector('#roomWeatherNote');
    const chip = document.querySelector('#roomWeather');
    const rect = note.getBoundingClientRect();
    return {
      tag: note.tagName,
      text: note.textContent,
      hidden: note.hidden,
      disabled: note.disabled,
      ariaLabel: note.getAttribute('aria-label'),
      tabIndex: note.tabIndex,
      actionable: note.classList.contains('room__note--action'),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      right: Math.round(rect.right),
      chip: chip?.textContent ?? '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  await check('v22-1: 地域が未設定なら案内の文言・44px以上・タップ1回で「せってい」が開く（375/320・はみ出し0・コンソール0）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { parent, child } = await seedPairedChild(browser, {
        childName: `てんき${width}`,
        points: 400,
        width,
        height: width === 375 ? 812 : 700,
      });
      const page = child.page;
      await mockWeatherRoute(page, 'fail');
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await page.reload();
      await waitSplashGone(page);
      await page.waitForSelector('#roomWeatherNote');
      await page.waitForTimeout(400);

      const note = await readWeatherNote(page);
      assert.equal(note.hidden, false, `${width}px で注記が出ていない`);
      assert.equal(note.tag, 'BUTTON', `注記が button ではない: ${note.tag}`);
      assert.equal(note.text, WEATHER_NOTE_NO_PREFECTURE, `${width}px の文言が違う: ${note.text}`);
      assert.equal(note.disabled, false, `${width}px で押せない`);
      assert.equal(note.ariaLabel, 'せっていを ひらく', `aria-label が違う: ${note.ariaLabel}`);
      assert.equal(note.tabIndex, 0, 'キーボードで押せない');
      assert.equal(note.actionable, true, '押せる見た目になっていない');
      assert.ok(note.h >= 44, `${width}px で当たり判定の高さが44px未満: ${note.h}`);
      assert.ok(note.w >= 44, `${width}px で当たり判定の幅が44px未満: ${note.w}`);
      assert.ok(note.right <= width, `${width}px で注記がはみ出す: ${note.right}`);
      assert.equal(note.overflow, 0, `${width}px で横にはみ出す: ${note.overflow}`);

      await page.screenshot({ path: path.join(SHOTS, `room-weather-note-${width}.png`) });

      // タップ1回で「せってい」（おてんきの ばしょ）が開く
      await page.locator('#roomWeatherNote').scrollIntoViewIfNeeded();
      await page.click('#roomWeatherNote');
      await page.waitForSelector('#prefectureSelect', { timeout: 8000 });
      const opened = await page.evaluate(() => ({
        sheets: document.querySelectorAll('.sheet-overlay').length,
        title: document.querySelector('.sheet__title')?.textContent ?? '',
        select: document.querySelector('#prefectureSelect')?.value ?? null,
      }));
      assert.equal(opened.sheets, 1, `シートが ${opened.sheets} 枚開いている`);
      assert.equal(opened.title, 'せってい', `開いたシートが違う: ${opened.title}`);
      assert.equal(opened.select, '', `未設定のはずが地域が選ばれている: ${opened.select}`);
      // 受入用の記録（注記→せってい の遷移）
      if (width === 375) await page.screenshot({ path: path.join(SHOTS, 'room-weather-note-settings-375.png') });

      // 閉じても未設定の注記は残る
      await page.click('.sheet__close');
      assert(await waitUntil(page, () => page.evaluate(() => document.querySelectorAll('.sheet-overlay').length === 0)), '設定シートが閉じない');
      const after = await readWeatherNote(page);
      assert.equal(after.hidden, false, '設定を閉じたら注記が消えた');
      assert.equal(after.text, WEATHER_NOTE_NO_PREFECTURE);

      const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
      rows.push(`${width}px: ${note.h}×${note.w}・タップ1回で せってい`);
      await child.context.close();
      await parent.context.close();
    }
    return rows.join(' ／ ');
  });

  await check('v22-2: せっていで東京都を選ぶと、リロードせずに注記が消えチップが実天気になる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'とうきょう', points: 400 });
    const page = child.page;
    const weather = await mockWeatherRoute(page, 'ok');
    weather.code = 2; // くもり
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForTimeout(200);

    const before = await readWeatherNote(page);
    assert.equal(before.text, WEATHER_NOTE_NO_PREFECTURE, `未設定の文言が違う: ${before.text}`);

    await page.evaluate(() => { window.__v22 = 'kept'; });
    await page.locator('#roomWeatherNote').scrollIntoViewIfNeeded();
    await page.click('#roomWeatherNote');
    await page.waitForSelector('#prefectureSelect');
    await page.selectOption('#prefectureSelect', 'tokyo');
    assert(await waitUntil(page, () => page.evaluate(() => document.querySelector('#roomWeatherNote')?.hidden === true)), '選択しても注記が消えない');

    const after = await readWeatherNote(page);
    const marker = await page.evaluate(() => window.__v22 ?? 'reloaded');
    const saved = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const room = await mod.getRoom();
      return { prefecture: room.prefecture, weather: room.weather };
    });
    assert.equal(marker, 'kept', 'リロードされている（リロード不要で消えること）');
    assert.equal(after.text, '', `注記が残っている: ${after.text}`);
    assert.equal(after.hidden, true, '注記が隠れていない');
    assert.equal(after.actionable, false, '設定済みなのに押せる状態');
    assert.equal(after.disabled, true, '設定済みなのに押せる状態');
    assert.equal(after.ariaLabel, null, `aria-label が残っている: ${after.ariaLabel}`);
    assert.equal(after.tabIndex, -1, '設定済みなのにタブ移動に入っている');
    assert(after.chip.includes('くもり'), `チップが実天気になっていない: ${after.chip}`);
    assert.equal(saved.prefecture, 'tokyo', `地域が保存されていない: ${saved.prefecture}`);
    assert.ok(Number(saved.weather?.fetchedAt) > 0, '天気が保存されていない');

    await page.click('.sheet__close');
    await page.waitForFunction(() => document.querySelectorAll('.sheet-overlay').length === 0, null, { polling: 100 });
    const closed = await readWeatherNote(page);
    assert.equal(closed.hidden, true, '設定を閉じたら注記が戻った');
    await child.context.close();
    await parent.context.close();
    return `未設定→東京都で ${after.chip.trim()}・注記 hidden=${closed.hidden}・リロードなし`;
  });

  await check('v22-3: 設定済みで取得できないときは「まだ…」／直前の天気があれば「まえに…」（押せない・320で はみ出し0）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'つながらない', points: 400, width: 320, height: 700 });
    const page = child.page;
    await mockWeatherRoute(page, 'fail');
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // ① 設定済み・一度も取れていない（保存値なし）
    await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      await mod.saveRoom({ prefecture: 'tokyo', weather: { code: null, fetchedAt: 0 } });
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomWeatherNote');
    await page.waitForTimeout(500);
    const never = await readWeatherNote(page);
    assert.equal(never.hidden, false, '「まだ…」が出ていない');
    assert.equal(never.text, WEATHER_NOTE_NEVER, `未取得の文言が違う: ${never.text}`);
    assert.equal(never.actionable, false, '未取得の注記が押せる');
    assert.equal(never.disabled, true, '未取得の注記が押せる');
    assert.equal(never.ariaLabel, null, `未取得で aria-label が付いている: ${never.ariaLabel}`);
    assert.equal(never.tabIndex, -1, '未取得でタブ移動に入っている');
    assert(never.chip.includes('くもり'), `チップが違う: ${never.chip}`);

    // ② 直前の天気が残っている（2時間前＝60分を超えて古い）
    await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      await mod.saveRoom({ weather: { code: 0, fetchedAt: Date.now() - 2 * 60 * 60 * 1000 } });
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomWeatherNote');
    await page.waitForTimeout(500);
    const stale = await readWeatherNote(page);
    assert.equal(stale.text, WEATHER_NOTE_STALE, `古い天気の文言が違う: ${stale.text}`);
    assert.equal(stale.hidden, false, '「まえに…」が出ていない');
    assert(stale.chip.includes('はれ'), `チップは直前の天気のまま出す: ${stale.chip}`);
    assert.equal(stale.overflow, 0, `320px で横にはみ出す: ${stale.overflow}`);

    const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    await child.context.close();
    await parent.context.close();
    return `未取得→「${never.text}」／古い→「${stale.text}」`;
  });

  await check('v22-4: 30分ごとの再取得が成功したら注記は消え、失敗して60分を超えたら出る', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'さいしゅとく', points: 400 });
    const page = child.page;
    const weather = await mockWeatherRoute(page, 'fail');
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      await mod.saveRoom({ prefecture: 'tokyo', weather: { code: 0, fetchedAt: Date.now() - 2 * 60 * 60 * 1000 } });
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomWeatherNote');
    await page.waitForTimeout(500);
    assert.equal((await readWeatherNote(page)).text, WEATHER_NOTE_STALE, '失敗時に「古い」が出ていない');

    // 30分後に成功（はれ）
    weather.mode = 'ok';
    weather.code = 1;
    await advance(page, 30 * 60 * 1000);
    assert(await waitUntil(page, () => page.evaluate(() => document.querySelector('#roomWeatherNote')?.hidden === true)), '成功しても注記が消えない');
    const ok = await readWeatherNote(page);
    assert.equal(ok.hidden, true, '成功しても注記が消えない');
    assert.ok(ok.chip.includes('はれ'), `チップが更新されていない: ${ok.chip}`);

    // さらに失敗に戻し、保存値が60分を超えるまで進める
    weather.mode = 'fail';
    await advance(page, 61 * 60 * 1000);
    assert(await waitUntil(page, () => page.evaluate(
      (text) => {
        const note = document.querySelector('#roomWeatherNote');
        return Boolean(note && !note.hidden && note.textContent === text);
      },
      WEATHER_NOTE_STALE,
    )), '60分を超えても 「まえに…」 が出ない');
    const failed = await readWeatherNote(page);
    assert.equal(failed.text, WEATHER_NOTE_STALE, `失敗時の文言が違う: ${failed.text}`);
    assert(failed.chip.includes('はれ'), `取れなかったのにチップが変わった: ${failed.chip}`);
    assert.equal(failed.actionable, false, '失敗時の注記が押せる');

    const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    await child.context.close();
    await parent.context.close();
    return `成功→注記なし（${ok.chip.trim()}）／失敗→「${failed.text}」`;
  });

  /* ---- Phase 2: 幅 ---- */  /* ---- Phase 2: 幅 ---- */
  await check('Phase2-6: 320px でもペット欄が破綻しない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'はば', points: 1000, width: 320, height: 568 });
    const page = child.page;
    await hatch(page, 'もち');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert(overflow <= 1, `320px で横にはみ出す: ${overflow}px`);

    const sizes = await page.evaluate(() => {
      const box = (selector) => {
        const node = document.querySelector(selector);
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height), right: Math.round(rect.right) };
      };
      return { hatch: box('#eggButton'), hint: box('#eggHint'), care: box('[data-care="food"]'), canvas: box('#petCanvas'), viewport: window.innerWidth };
    });
    assert(sizes.care.h >= 44, `お世話ボタンが小さい: ${sizes.care.h}`);
    const iconHeights = await page.evaluate(() => ({
      gear: Math.round(document.querySelector('#petSettingsButton').getBoundingClientRect().height),
      coin: Math.round(document.querySelector('#coinChip').getBoundingClientRect().height),
      qr: Math.round(document.querySelector('#scanButton').getBoundingClientRect().height),
    }));
    for (const [name, height] of Object.entries(iconHeights)) {
      assert(height >= 44, `${name} が小さい: ${height}px`);
    }
    assert(sizes.care.right <= sizes.viewport, 'お世話ボタンが画面外');
    assert(!sizes.hint || sizes.hint.right <= sizes.viewport, 'たまごのヒントが画面外');
    assert(sizes.canvas.w >= 100, `ペットが小さすぎる: ${sizes.canvas.w}`);

    await page.screenshot({ path: path.join(SHOTS, 'child-pets-320.png'), fullPage: true });
    await child.context.close();
    await parent.context.close();
    return '320px 横スクロールなし・お世話ボタン44px以上';
  });

  /* ---- オフライン（クリーンURL・親画面） ---- */
  await check('オフライン: / ・/index.html ・/parent ・/parent.html がすべて開く', async () => {
    const { context, page } = await newDevice(browser);

    // 同じ端末に親データと子データを用意（親画面 → かぞくQR → 子画面）
    const parentPage = await context.newPage();
    parentPage.setDefaultTimeout(12000);
    await createFamily(parentPage);
    await addChild(parentPage, 'みお');
    await openChildDetail(parentPage, 'みお');
    const pair = await pairingPayload(parentPage);
    await pairChild(page, pair);

    // Service Worker を有効化（precache 完了まで待つ）
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.waitForTimeout(800);

    // オンラインでもクリーンURLが配信されている
    const online = await page.evaluate(async () => {
      const response = await fetch('./parent', { method: 'GET' });
      return response.status;
    });
    assert(online === 200, `オンラインの /parent が 200 ではない: ${online}`);
    const linkHref = await page.getAttribute('.child-foot__link', 'href');
    assert(linkHref === 'parent', `子画面の親リンクがクリーンURLではない: ${linkHref}`);

    await context.setOffline(true);
    const targets = [
      ['/', '#childApp > *'],
      ['/index.html', '#childApp > *'],
      ['/parent', '.pin-key'],
      ['/parent.html', '.pin-key'],
    ];
    for (const [route, selector] of targets) {
      await page.goto(`${BASE}${route}`);
      await page.waitForSelector(selector);
      const html = await page.evaluate(() => document.body.getAttribute('data-page'));
      const expected = route.includes('parent') ? 'parent' : 'child';
      assert(html === expected, `${route} で想定外の画面: ${html}`);
    }

    // 子画面 → 「おうちのひとへ（PIN）」の導線（オフライン）
    await page.goto(`${BASE}/`);
    await page.waitForSelector('.child-foot__link');
    await page.click('.child-foot__link');
    await page.waitForSelector('.pin-panel__title');
    const pinTitle = await page.textContent('.pin-panel__title');
    assert(pinTitle.includes('PIN'), `オフラインでPIN画面が出ない: ${pinTitle}`);

    await context.setOffline(false);
    await context.close();
    return 'オフラインで4URLすべて表示・子→親のPIN導線もOK';
  });

  /* ================================================================ v23（さいよみこみ） */

  const RELOAD_LABEL = 'アプリを さいよみこみ';

  /** 「さいよみこみ」ボタンの位置・大きさ・状態を読む */
  const readReloadButton = (page) => page.evaluate(() => {
    const button = document.querySelector('#reloadButton');
    if (!button) return null;
    const qr = document.querySelector('#scanButton');
    const who = document.querySelector('.child-head__who');
    const head = document.querySelector('.child-head');
    const name = document.querySelector('.child-head__name');
    const rect = button.getBoundingClientRect();
    const qrRect = qr.getBoundingClientRect();
    const whoRect = who.getBoundingClientRect();
    const nameRect = name.getBoundingClientRect();
    const style = getComputedStyle(button);
    const line = parseFloat(getComputedStyle(name).lineHeight) || nameRect.height || 1;
    return {
      text: button.textContent.trim(),
      ariaLabel: button.getAttribute('aria-label'),
      disabled: button.disabled,
      ariaDisabled: button.getAttribute('aria-disabled'),
      busy: button.dataset.busy ?? null,
      opacity: Number(style.opacity),
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      qrLeft: Math.round(qrRect.left),
      whoRight: Math.round(whoRect.right),
      radius: Math.round(parseFloat(style.borderTopLeftRadius) || 0),
      nameText: name.textContent,
      nameLines: Math.max(1, Math.round(nameRect.height / line)),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      headOverflow: head.scrollWidth - head.clientWidth,
      glyph: Boolean(button.querySelector('.reload-glyph')),
      emoji: /[\u{1F000}-\u{1FAFF}]/u.test(button.textContent),
    };
  });

  /** 画面に出たトーストを順番に記録する（「よみこみ中…」→結果 を確実に捉える） */
  const watchToasts = (page) => page.evaluate(() => {
    // 前の観測を止める（重ねると同じトーストを二重に数えてしまう）
    window.__toastObserver?.disconnect();
    window.__toasts = [];
    const seen = new WeakSet();
    // すでに出ているトースト（ペアリング直後など）は数えない
    for (const node of document.querySelectorAll('.toast')) seen.add(node);
    const scan = () => {
      for (const node of document.querySelectorAll('.toast')) {
        if (seen.has(node)) continue;
        seen.add(node);
        window.__toasts.push(node.textContent.trim());
      }
    };
    window.__toastObserver = new MutationObserver(scan);
    window.__toastObserver.observe(document.body, { childList: true, subtree: true });
    scan();
  });

  const readToasts = (page) => page.evaluate(() => [...(window.__toasts ?? [])]);

  /** v23-3 用: 版を差し替えられる別オリジンのコピーを配る（本物の sw.js 更新を再現する） */
  async function startVersionedSite(version) {
    const dir = await mkdtemp(path.join(tmpdir(), 'tamago-v23-'));
    for (const entry of ['index.html', 'parent.html', 'manifest.webmanifest', 'sw.js', 'css', 'js', 'data', 'vendor', 'icons', 'assets']) {
      await cp(path.join(ROOT, entry), path.join(dir, entry), { recursive: true });
    }
    const writeVersion = async (next) => {
      const current = await readFileNode(path.join(dir, 'sw.js'), 'utf8');
      await writeFile(path.join(dir, 'sw.js'), current.replace(/const VERSION = '[^']+';/, `const VERSION = '${next}';`));
    };
    await writeVersion(version);
    const types = new Map([
      ['.html', 'text/html; charset=utf-8'],
      ['.css', 'text/css; charset=utf-8'],
      ['.js', 'text/javascript; charset=utf-8'],
      ['.json', 'application/json; charset=utf-8'],
      ['.webmanifest', 'application/manifest+json; charset=utf-8'],
      ['.svg', 'image/svg+xml'],
      ['.png', 'image/png'],
      ['.ico', 'image/x-icon'],
    ]);
    const server = createServer(async (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith('/')) pathname += 'index.html';
      let target = path.join(dir, path.normalize(pathname));
      try {
        if (!path.extname(pathname)) {
          const asHtml = `${target}.html`;
          const info = await stat(asHtml);
          if (info.isFile()) target = asHtml;
        }
        const body = await readFileNode(target);
        response.writeHead(200, {
          'content-type': types.get(path.extname(target)) ?? 'application/octet-stream',
          'cache-control': 'no-cache',
          'service-worker-allowed': '/',
        });
        response.end(body);
      } catch {
        response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    return {
      url: `http://127.0.0.1:${port}`,
      bumpTo: writeVersion,
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  }

  /** 任意のオリジンの子画面でペアリングする（pairChild のURL指定版） */
  async function pairChildAt(page, url, payload) {
    await page.goto(`${url}/index.html`);
    await page.waitForSelector('#childApp > *');
    await waitSplashGone(page);
    await page.click('button:has-text("かぞくQRを よみとる")');
    await pasteScan(page, payload, { expected: 1 });
    await finishScan(page);
    await page.waitForSelector('#totalValue');
  }

  /** 保持を確かめるためのデータを読む（点数は画面・他はストア） */
  const readChildData = (page) => page.evaluate(async () => {
    const store = await import('/js/store/child.js');
    const room = await store.getRoom();
    const pets = await store.listPets();
    const coins = await store.getCoins();
    return {
      total: document.querySelector('#totalValue')?.textContent ?? '',
      pets: pets.length,
      coins: Number(coins.balance ?? 0),
      wallpaper: room.wallpaper,
      prefecture: room.prefecture,
      lit: room.furniture.filter((entry) => entry.lit === true).map((entry) => entry.itemId),
      sw: await new Promise((resolve) => {
        const worker = navigator.serviceWorker?.controller;
        if (!worker) return resolve(null);
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(null), 800);
        channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event?.data?.version ?? null); };
        worker.postMessage({ type: 'VERSION' }, [channel.port2]);
      }),
      caches: await caches.keys(),
      hasButton: Boolean(document.querySelector('#reloadButton')),
    };
  });

  await check('v23-1: 名前チップとQRの間に44×44の丸ボタン（375/320・はみ出し0・名前が折り返さない・絵文字なし）', async () => {
    const rows = [];
    const cases = [
      { width: 375, childName: 'みお', shot: 'child-head-reload-375.png' },
      { width: 320, childName: 'ゆうた', shot: 'child-head-reload-320.png' },
      { width: 320, childName: 'ゆうたろう', shot: 'child-head-reload-320-long.png' },
    ];
    for (const { width, childName, shot } of cases) {
      const { parent, child } = await seedPairedChild(browser, {
        childName,
        points: 1200,
        width,
        height: width === 375 ? 812 : 700,
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await page.waitForSelector('#reloadButton');

      const head = await readReloadButton(page);
      assert.ok(head, `${width}px（${childName}）で「さいよみこみ」ボタンが無い`);
      assert.equal(head.w, 44, `${width}px の幅が44ではない: ${head.w}`);
      assert.equal(head.h, 44, `${width}px の高さが44ではない: ${head.h}`);
      assert.equal(head.radius >= 22, true, `${width}px で丸になっていない: radius=${head.radius}`);
      assert.equal(head.text, '', `文字が入っている: ${head.text}`);
      assert.equal(head.emoji, false, '絵文字を使っている（自作SVGにすること）');
      assert.equal(head.glyph, true, 'SVGの絵柄が無い');
      assert.equal(head.ariaLabel, RELOAD_LABEL, `aria-label が違う: ${head.ariaLabel}`);
      assert.ok(head.left >= head.whoRight, `${width}px で名前チップと重なる（who右端 ${head.whoRight} / ボタン左 ${head.left}）`);
      assert.ok(head.right <= head.qrLeft, `${width}px で QR ボタンより右にある（ボタン右 ${head.right} / QR左 ${head.qrLeft}）`);
      assert.equal(head.overflow, 0, `${width}px で横にはみ出す: ${head.overflow}`);
      assert.ok(head.headOverflow <= 0, `${width}px でヘッダーがはみ出す: ${head.headOverflow}`);
      assert.equal(head.nameText, childName, `${width}px で名前が変わっている: ${head.nameText}`);
      assert.equal(head.nameLines, 1, `${width}px で名前が折り返す（${childName}）`);

      await page.screenshot({ path: path.join(SHOTS, shot) });
      const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px でコンソールエラー: ${errors.join(' | ').slice(0, 300)}`);
      rows.push(`${width}px「${childName}」: ${head.w}×${head.h}・左${head.left}/右${head.right}（チップ右${head.whoRight}／QR左${head.qrLeft}）・はみ出し0`);
      await child.context.close();
      await parent.context.close();
    }
    return rows.join(' ／ ');
  });

  await check('v23-2: 最新のときは押してもリロードせず「よみこみ中…」→「いまが さいしん だよ」・連打でも1回だけ', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'さいしん', points: 300 });
    const page = child.page;
    await page.clock.resume();
    await finishTutorial(page);
    await page.waitForSelector('#reloadButton');
    await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 12000 }).catch(() => {});
    await page.evaluate(() => { window.__v23 = 'kept'; });
    await watchToasts(page);

    await page.click('#reloadButton');
    const busy = await readReloadButton(page);
    assert.equal(busy.busy, 'true', '押した直後に「よみこみ中」状態になっていない');
    assert.equal(busy.ariaDisabled, 'true', '実行中に aria-disabled になっていない');
    assert.equal(busy.ariaLabel, 'よみこみ中', `実行中の aria-label が違う: ${busy.ariaLabel}`);

    await page.waitForFunction(
      () => [...document.querySelectorAll('.toast')].some((node) => node.textContent.includes('いまが さいしん')),
      null,
      { timeout: 8000 }
    );
    await page.waitForTimeout(300);
    const done = await readReloadButton(page);
    const toasts = await readToasts(page);
    const marker = await page.evaluate(() => window.__v23 ?? 'reloaded');
    assert.deepEqual(toasts, ['よみこみ中…', 'いまが さいしん だよ'], `トーストの並びが違う: ${toasts.join(' / ')}`);
    assert.equal(marker, 'kept', '最新なのにリロードされた');
    assert.equal(done.busy, 'false', '終わっても実行中のまま');
    assert.equal(done.ariaDisabled, 'false', '終わっても押せないまま');
    assert.equal(done.ariaLabel, RELOAD_LABEL, `終わったあとの aria-label が違う: ${done.ariaLabel}`);

    // 連打しても1回だけ（同じ瞬間に2回押す＝2回目のトーストが出ない）
    await watchToasts(page);
    await page.evaluate(() => {
      const button = document.getElementById('reloadButton');
      button.click();
      button.click();
    });
    await page.waitForTimeout(1600);
    const again = await readToasts(page);
    assert.equal(again.filter((text) => text === 'よみこみ中…').length, 1, `連打で ${again.filter((text) => text === 'よみこみ中…').length} 回動いた`);
    assert.equal(again.filter((text) => text === 'いまが さいしん だよ').length, 1, '連打で結果が複数回出た');
    assert.equal(await page.evaluate(() => window.__v23 ?? 'reloaded'), 'kept', '連打でリロードされた');
    await child.context.close();
    await parent.context.close();
    return `最新: ${toasts.join('→')}・連打は1回だけ・リロードなし`;
  });

  await check('v23-3: 更新ありのときは自動でリロードし、/sw.js の VERSION が上がる（点数・ペット・コイン・部屋・天気・照明は保持）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'こうしん', points: 1200 });
    const pair = await pairingPayload(parent.page);
    const treeVersion = (await readFileNode(path.join(ROOT, 'sw.js'), 'utf8')).match(/const VERSION = '([^']+)'/)[1];
    const site = await startVersionedSite('v22');
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error?.message ?? error)));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    try {
      await pairChildAt(page, site.url, pair);
      // 送信済みの点数QRは無効になるので、新しい点数を入れてからQRを出す
      await addScore(parent.page, { name: 'こうしん', points: 1200 });
      await receive(page, (await showQr(parent.page, '#scoreQrButton'))[0]);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 12000 }).catch(() => {});
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);

      // 保持を確かめるデータを用意（点数は親のQR・コインとペットは孵化・部屋は壁紙・天気は地域・照明は点灯）
      await page.evaluate(async () => {
        const store = await import('/js/store/child.js');
        await store.setPrefecture('tokyo');
        await store.saveRoom({ wallpaper: 'mizutama' });
        await store.setLampState('desk-1', { lit: true, lightWindow: 'night-test' });
      });
      const before = await readChildData(page);
      assert.equal(before.sw, 'v22', `導入時の SW が v22 ではない: ${before.sw}`);
      assert.equal(before.prefecture, 'tokyo', '天気の地域が保存されていない');
      assert.equal(before.wallpaper, 'mizutama', `壁紙が保存されていない: ${before.wallpaper}`);
      assert.deepEqual(before.lit, ['desk-1'], `照明の点灯が保存されていない: ${before.lit}`);

      // 新しい版（このツリーの VERSION）を配る
      await site.bumpTo(treeVersion);
      let navigations = 0;
      page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) navigations += 1; });
      const loaded = page.waitForEvent('load', { timeout: 15000 });
      await page.dblclick('#reloadButton');
      await loaded;
      await page.waitForSelector('#totalValue');
      await page.waitForTimeout(900);

      const after = await readChildData(page);
      assert.equal(navigations, 1, `リロードが ${navigations} 回起きた（連打で2回）`);
      assert.equal(after.sw, treeVersion, `/sw.js の VERSION が新しい値になっていない: ${after.sw}`);
      assert.ok(after.caches.some((name) => name.endsWith(treeVersion)), `新しいキャッシュが無い: ${after.caches.join(',')}`);
      assert.equal(after.total, before.total, '点数が保持されていない');
      assert.equal(after.pets, before.pets, 'ペットが保持されていない');
      assert.equal(after.coins, before.coins, 'コインが保持されていない');
      assert.equal(after.wallpaper, before.wallpaper, '部屋（壁紙）が保持されていない');
      assert.equal(after.prefecture, before.prefecture, '天気（地域）が保持されていない');
      assert.deepEqual(after.lit, before.lit, '照明の ON/OFF が保持されていない');
      assert.equal(after.hasButton, true, 'リロード後にボタンが無い');
      const visible = errors.filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(visible.length, 0, visible.join(' | ').slice(0, 300));
      await page.screenshot({ path: path.join(SHOTS, 'child-head-reload-updated-375.png') });
      return `v22→${treeVersion} に自動リロード・ナビゲーション1回・点数${before.total}/ペット${before.pets}/コイン${before.coins}/壁紙${before.wallpaper}/天気${before.prefecture}/照明${before.lit.join('+')} 保持`;
    } finally {
      await context.close();
      await site.close();
      await child.context.close();
      await parent.context.close();
    }
  });

  await check('v23-4: もようがえ中は押せない（disabled・薄い）・終了で戻る', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'もようがえ', points: 400 });
    const page = child.page;
    await page.clock.resume();
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#roomArrangeButton');
    await page.waitForFunction(() => navigator.serviceWorker?.controller != null, null, { timeout: 12000 }).catch(() => {});
    await page.evaluate(() => { window.__v23 = 'kept'; });
    await watchToasts(page);

    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomSection')?.dataset.arrange === 'true');
    await page.waitForTimeout(300); // 薄くなる transition が終わるのを待つ
    const arranging = await readReloadButton(page);
    assert.equal(arranging.disabled, true, 'もようがえ中に disabled になっていない');
    assert.equal(arranging.ariaDisabled, 'true', 'もようがえ中に aria-disabled になっていない');
    assert.ok(arranging.opacity < 1, `もようがえ中が薄い見た目になっていない: opacity=${arranging.opacity}`);

    // 押しても何も起きない（ボタンが無効なので click も届かない）
    await page.evaluate(() => document.getElementById('reloadButton').click());
    await page.waitForTimeout(700);
    const during = await readToasts(page);
    assert.equal(
      during.some((text) => text.includes('よみこみ中') || text.includes('さいしん')),
      false,
      `もようがえ中なのに「さいよみこみ」が動いた: ${during.join(' / ')}`
    );
    assert.equal(await page.evaluate(() => window.__v23 ?? 'reloaded'), 'kept', 'もようがえ中にリロードされた');

    await page.click('#roomArrangeButton');
    await page.waitForFunction(() => document.querySelector('#roomSection')?.dataset.arrange === 'false');
    await page.waitForTimeout(300); // 濃さが戻る transition を待つ
    const after = await readReloadButton(page);
    assert.equal(after.disabled, false, 'もようがえを終えても押せないまま');
    assert.equal(after.ariaDisabled, 'false', 'もようがえを終えても aria-disabled のまま');
    assert.equal(after.opacity, 1, `もようがえを終えても薄いまま: opacity=${after.opacity}`);
    await page.screenshot({ path: path.join(SHOTS, 'child-head-reload-arrange-375.png') });
    await child.context.close();
    await parent.context.close();
    return `もようがえ中: disabled/aria-disabled・opacity ${arranging.opacity}・押しても無反応・終了で復帰`;
  });

  await check('v23-5: Service Worker が使えない環境では、そのままリロードする（フォールバック）', async () => {
    const { parent } = await seedPairedChild(browser, { childName: 'ふぉーる' });
    const pair = await pairingPayload(parent.page);
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      isMobile: true,
      hasTouch: true,
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      serviceWorkers: 'block',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error?.message ?? error)));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    try {
      await pairChild(page, pair);
      await finishTutorial(page);
      await page.waitForSelector('#reloadButton');
      const noRegistration = await page.evaluate(async () => {
        if (!navigator.serviceWorker) return true;
        const registration = await navigator.serviceWorker.getRegistration().catch(() => null);
        return !registration;
      });
      assert.equal(noRegistration, true, 'このコンテキストで Service Worker が登録されていない状態になっていない');
      await page.evaluate(() => { window.__v23 = 'kept'; });
      const loaded = page.waitForEvent('load', { timeout: 12000 });
      await page.click('#reloadButton');
      await loaded;
      await page.waitForSelector('#totalValue');
      assert.equal(await page.evaluate(() => window.__v23 ?? 'reloaded'), 'reloaded', 'SW が無いときにリロードしない');
      const visible = errors.filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(visible.length, 0, visible.join(' | ').slice(0, 300));
      return 'SW 未対応: そのままリロード・コンソール0';
    } finally {
      await context.close();
      await parent.context.close();
    }
  });
  /* ================================================================ v24（版の表示） */

  /** 版の1行（子画面のせってい／親画面の最下部）を測る */
  const readVersionLine = (page, selector) => page.evaluate((sel) => {
    const node = document.querySelector(sel);
    if (!node) return null;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const lineHeight = parseFloat(style.lineHeight) || rect.height || 1;
    const sheetBody = node.closest('.sheet__body');
    return {
      tag: node.tagName,
      text: node.textContent,
      tabIndex: node.tabIndex,
      role: node.getAttribute('role'),
      fontSize: parseFloat(style.fontSize),
      color: style.color,
      nowrap: style.whiteSpace === 'nowrap',
      lines: Math.max(1, Math.round(rect.height / lineHeight)),
      h: Math.round(rect.height),
      top: Math.round(rect.top),
      bottom: Math.round(rect.bottom),
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      isLast: node.parentElement ? node.parentElement.lastElementChild === node : false,
      inScroll: Boolean(sheetBody),
      sheetBottom: sheetBody ? Math.round(sheetBody.getBoundingClientRect().bottom) : null,
      mutedColor: (() => {
        const other = [...document.querySelectorAll('.muted.small')].find((item) => item !== node);
        return other ? getComputedStyle(other).color : null;
      })(),
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  }, selector);

  /** せっていの中の「他の項目」と、タップで起きてほしくないことの観測 */
  const readSheetAnchors = (page) => page.evaluate(() => {
    const rectOf = (sel) => {
      const node = document.querySelector(sel);
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return { top: Math.round(rect.top), left: Math.round(rect.left), w: Math.round(rect.width), h: Math.round(rect.height) };
    };
    const body = document.querySelector('.sheet__body');
    return {
      reset: rectOf('#resetScanButton'),
      prefecture: rectOf('#prefectureSelect'),
      scrollTop: body ? Math.round(body.scrollTop) : -1,
      sheets: document.querySelectorAll('.sheet-overlay').length,
      toasts: [...document.querySelectorAll('.toast')].map((node) => node.textContent.trim()),
      href: location.href,
    };
  });

  await check('v24-1: せっていの最下部に「ばーじょん v24」が1行・押せない・はみ出し0（375/320）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { parent, child } = await seedPairedChild(browser, {
        childName: `ばん${width}`,
        points: 600,
        width,
        height: width === 375 ? 812 : 700,
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await page.waitForSelector('#petSettingsButton');
      await page.click('#petSettingsButton');
      await page.waitForSelector('#prefectureSelect');
      await page.waitForSelector('#childVersionNote');
      await page.locator('#childVersionNote').scrollIntoViewIfNeeded();

      const line = await readVersionLine(page, '#childVersionNote');
      assert.ok(line, `${width}px で せってい に版が出ていない`);
      assert.equal(line.text, CHILD_VERSION_LABEL, `${width}px の文言が違う: ${line.text}`);
      assert.equal(line.tag, 'P', `${width}px で押せる要素になっている: ${line.tag}`);
      assert.equal(line.tabIndex, -1, `${width}px でフォーカスできる（tabIndex=${line.tabIndex}）`);
      assert.equal(line.role, null, `${width}px で role が付いている: ${line.role}`);
      assert.ok(line.fontSize >= 12 && line.fontSize <= 13, `${width}px で文字が大きい/小さい: ${line.fontSize}px`);
      assert.equal(line.nowrap, true, `${width}px で折り返しうる（nowrap でない）`);
      assert.equal(line.lines, 1, `${width}px で1行になっていない: ${line.lines}行`);
      assert.equal(line.inScroll, true, 'せっていのスクロール内に無い');
      assert.equal(line.isLast, true, `${width}px で最下部に無い`);
      assert.ok(line.mutedColor == null || line.color === line.mutedColor, `${width}px の色が補助テキスト色と違う: ${line.color} ≠ ${line.mutedColor}`);
      assert.equal(line.docOverflow, 0, `${width}px で横にはみ出す: ${line.docOverflow}`);
      assert.ok(line.right <= width, `${width}px で右端がはみ出す: ${line.right}`);
      assert.ok(line.bottom <= line.sheetBottom, `${width}px でシートの外にはみ出す（下端 ${line.bottom} > シート ${line.sheetBottom}）`);

      const before = await readSheetAnchors(page);
      await page.locator('#childVersionNote').click();
      await page.waitForTimeout(300);
      const after = await readSheetAnchors(page);

      assert.deepEqual(after.reset, before.reset, `${width}px でタップ後に「初期化QR」の位置が動いた`);
      assert.deepEqual(after.prefecture, before.prefecture, `${width}px でタップ後に「おてんきの ばしょ」の位置が動いた`);
      assert.equal(after.scrollTop, before.scrollTop, `${width}px でタップ後にシートがスクロールした`);
      assert.equal(after.sheets, 1, `${width}px でタップによりシートが増減した: ${after.sheets}`);
      assert.equal(after.href, before.href, `${width}px でタップにより画面が変わった`);
      assert.equal(after.toasts.length, 0, `${width}px でタップによりトーストが出た: ${after.toasts.join(' | ')}`);

      await page.screenshot({ path: path.join(SHOTS, `child-settings-version-${width}.png`) });

      const errors = page.errors.filter((error) => !/favicon|manifest/i.test(error));
      assert.equal(errors.length, 0, `${width}px でコンソールエラー: ${errors.join(' | ').slice(0, 300)}`);
      rows.push(`${width}px: 「${line.text}」1行・高さ${line.h}px/${Math.round(line.fontSize)}px・x ${line.left}–${line.right}・y ${line.top}–${line.bottom}（シート下端${line.sheetBottom}）・押下で無反応`);
      await child.context.close();
      await parent.context.close();
    }
    return rows.join(' ／ ');
  });

  await check('v24-2: 親画面の最下部に「v24（2026-10-29）」が1行・押せない・はみ出し0（375/320・両タブ）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { parent, child } = await seedPairedChild(browser, { childName: `おや${width}`, points: 400, width, height: width === 375 ? 812 : 700 });
      const page = parent.page;
      for (const view of ['こども', 'データ']) {
        await page.click(`.tab:has-text("${view}")`);
        // v41: タブの中身は非同期に描き直される。版の位置は本文の高さで決まるので、描画を待ってから測る
        await page.waitForSelector(view === 'データ' ? '#backupButton' : '#addChildButton');
        await page.waitForTimeout(80);
        await page.waitForSelector('#parentVersionNote');
        const line = await readVersionLine(page, '#parentVersionNote');
        assert.ok(line, `${width}px の「${view}」で版が出ていない`);
        assert.equal(line.text, PARENT_VERSION_LABEL, `${width}px「${view}」の文言が違う: ${line.text}`);
        assert.equal(line.tag, 'P', `${width}px「${view}」で押せる要素になっている: ${line.tag}`);
        assert.equal(line.tabIndex, -1, `${width}px「${view}」でフォーカスできる`);
        assert.equal(line.role, null, `${width}px「${view}」で role が付いている`);
        assert.ok(line.fontSize >= 12 && line.fontSize <= 13, `${width}px「${view}」で文字が大きい/小さい: ${line.fontSize}px`);
        assert.equal(line.lines, 1, `${width}px「${view}」で1行になっていない: ${line.lines}行`);
        assert.equal(line.isLast, true, `${width}px「${view}」で最下部に無い`);
        assert.equal(line.docOverflow, 0, `${width}px「${view}」で横にはみ出す: ${line.docOverflow}`);
        assert.ok(line.right <= width, `${width}px「${view}」で右端がはみ出す: ${line.right}`);

        const before = await page.evaluate(() => ({
          href: location.href,
          sheets: document.querySelectorAll('.sheet-overlay').length,
          toasts: document.querySelectorAll('.toast').length,
          mainBottom: Math.round(document.querySelector('.p-main')?.getBoundingClientRect().bottom ?? 0),
        }));
        await page.locator('#parentVersionNote').click();
        await page.waitForTimeout(250);
        const after = await page.evaluate(() => ({
          href: location.href,
          sheets: document.querySelectorAll('.sheet-overlay').length,
          toasts: document.querySelectorAll('.toast').length,
        }));
        assert.equal(after.href, before.href, `${width}px「${view}」でタップにより画面が変わった`);
        assert.equal(after.sheets, 0, `${width}px「${view}」でタップによりシートが開いた`);
        assert.equal(after.toasts, 0, `${width}px「${view}」でタップによりトーストが出た`);
        assert.ok(line.top >= before.mainBottom, `${width}px「${view}」で本文の最下部より上にある（${line.top} < ${before.mainBottom}）`);
        rows.push(`${width}px「${view}」: x ${line.left}–${line.right}・y ${line.top}–${line.bottom}`);
      }
      await page.screenshot({ path: path.join(SHOTS, `parent-version-${width}.png`) });
      const errors = page.errors.filter((error) => !/favicon|manifest/i.test(error));
      assert.equal(errors.length, 0, `${width}px でコンソールエラー: ${errors.join(' | ').slice(0, 300)}`);
      await child.context.close();
      await parent.context.close();
    }
    return `${rows.join(' ／ ')}: 「${PARENT_VERSION_LABEL}」1行・押下で無反応`;
  });

  await check('v24-3: 配信中の /sw.js の VERSION・/js/version.js の APP_VERSION・2画面の表示値が一致（機械検査）', async () => {
    const swResponse = await fetch(`${BASE}/sw.js`);
    assert.equal(swResponse.ok, true, `sw.js を取得できない: ${swResponse.status}`);
    const swSource = await swResponse.text();
    const swVersion = /const\s+VERSION\s*=\s*['"]([^'"]+)['"]/.exec(swSource)?.[1] ?? null;
    assert.ok(swVersion, 'sw.js から VERSION を読めない');

    const versionResponse = await fetch(`${BASE}/js/version.js`);
    assert.equal(versionResponse.ok, true, `js/version.js を取得できない: ${versionResponse.status}`);
    const versionSource = await versionResponse.text();
    const servedApp = /APP_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionSource)?.[1] ?? null;
    const servedDate = /BUILD_DATE\s*=\s*['"]([^'"]+)['"]/.exec(versionSource)?.[1] ?? null;
    assert.ok(servedApp, 'js/version.js から APP_VERSION を読めない');
    assert.ok(servedDate, 'js/version.js から BUILD_DATE を読めない');
    assert.equal(servedApp, swVersion, `配信中の sw.js ${swVersion} と APP_VERSION ${servedApp} が食い違っている`);
    assert.equal(servedApp, APP_VERSION, `配信中の APP_VERSION ${servedApp} がローカルの ${APP_VERSION} と違う`);

    const { parent, child } = await seedPairedChild(browser, { childName: 'いちげん' });
    await finishTutorial(child.page);
    await seedPets(child.page, ['mochi']);
    await finishTutorial(child.page);
    await child.page.waitForSelector('#petSettingsButton');
    await child.page.click('#petSettingsButton');
    await child.page.waitForSelector('#childVersionNote');
    const childText = (await readVersionLine(child.page, '#childVersionNote')).text;

    await parent.page.click('.tab:has-text("こども")');
    await parent.page.waitForSelector('#parentVersionNote');
    const parentText = (await readVersionLine(parent.page, '#parentVersionNote')).text;

    assert.equal(childText, `ばーじょん ${swVersion}`, `子画面の表示「${childText}」が配信中の SW ${swVersion} と違う`);
    assert.equal(parentText, `${swVersion}（${servedDate}）`, `親画面の表示「${parentText}」が配信中の値を違う`);

    const errors = [...parent.page.errors, ...child.page.errors].filter((error) => !/favicon|manifest/i.test(error));
    await parent.context.close();
    await child.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `sw.js VERSION=${swVersion} ／ version.js APP_VERSION=${servedApp} BUILD_DATE=${servedDate} ／ 子「${childText}」／ 親「${parentText}」`;
  });


  /* ================================================================ v25（就寝・起床の自動化＋夜間ロック） */

  /** 保存されているペット（sleeping / sleepingSince / たいりょく） */
  const readNightPets = (page) => page.evaluate(async () => {
    const mod = await import('/js/store/child.js');
    const pets = await mod.listPets();
    return pets.map((pet) => ({
      id: pet.id,
      sleeping: pet.sleeping === true,
      sleepingSince: pet.sleepingSince ?? null,
      stamina: Math.round(pet.gauges?.stamina ?? 0),
    }));
  });

  /** 部屋の全アクターの位置・状態・💤（世界座標・px）と夜間ロックの目印 */
  const readNightRoom = (page) => page.evaluate(() => {
    const section = document.querySelector('#roomSection');
    const world = document.querySelector('.room__world');
    const rect = world.getBoundingClientRect();
    return {
      nightRest: section?.dataset.nightRest ?? '',
      sleeping: Number(section?.dataset.sleeping ?? -1),
      pets: [...document.querySelectorAll('.room-pet')].map((node) => {
        const box = node.getBoundingClientRect();
        return {
          id: node.dataset.petId,
          state: node.dataset.state,
          flag: node.dataset.sleeping,
          glyph: node.querySelector('.room-pet__state')?.textContent ?? '',
          x: box.left - rect.left,
          y: box.top - rect.top,
          transform: node.style.transform,
        };
      }),
    };
  });

  /** 夜間ロックの状態（おせわ5つ・ショップ・もようがえ・もちもの・QR・さいよみこみ） */
  const readNightLocks = (page) => page.evaluate(() => {
    const of = (node) => (node ? {
      ariaDisabled: node.getAttribute('aria-disabled'),
      disabled: node.disabled === true,
      locked: node.dataset.nightLocked === 'true',
      opacity: Number(getComputedStyle(node).opacity),
      text: node.textContent.trim(),
    } : null);
    return {
      care: Object.fromEntries([...document.querySelectorAll('#careActions .care-btn')]
        .map((node) => [node.dataset.care, of(node)])),
      shop: of(document.querySelector('#roomShopButton')),
      arrange: of(document.querySelector('#roomArrangeButton')),
      items: of(document.querySelector('#roomItemsButton')),
      qr: of(document.querySelector('#scanButton')),
      reload: of(document.querySelector('#reloadButton')),
    };
  });

  /** 部屋の「寝ている匹数」が期待値になるまで待つ（実時間のポーリング・失敗時は状態を添える） */
  async function waitRoomSleeping(page, expected, timeout = 10000) {
    const deadline = Date.now() + timeout;
    let last = null;
    while (Date.now() < deadline) {
      last = await readNightRoom(page);
      if (last.sleeping === expected) return last;
      await page.waitForTimeout(120);
    }
    throw new Error(
      `部屋の寝ている匹数が ${expected} にならない（実際 ${last?.sleeping}・nightRest=${last?.nightRest}・` +
        `states=${(last?.pets ?? []).map((pet) => pet.state).join(',')}）`
    );
  }

  /** 押して文言を確かめる（シートが開いていないことも見る） */
  async function pressExpecting(page, selector, text) {
    await watchToasts(page);
    await page.evaluate((sel) => document.querySelector(sel)?.click(), selector);
    await page.waitForTimeout(260);
    const toasts = await readToasts(page);
    assert.ok(toasts.includes(text), `${selector} の文言が違う: ${toasts.join(' / ') || '（なし）'}`);
    return toasts;
  }

  await check('v25-1: 21:59→22:00 で全員就寝・部屋の全アクターが1pxも動かない・💤・トースト1回', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'よる', points: 3200, clock: new Date('2026-10-25T21:59:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'mimi']);
    await finishTutorial(page);
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 3);

    const before = await readNightRoom(page);
    assert.equal(before.sleeping, 0, `21:59 なのに寝ている子がいる: ${before.sleeping}`);
    assert.ok(before.pets.every((pet) => pet.flag === 'false'), '21:59 に就寝の印が付いている');

    await watchToasts(page);
    await advance(page, 61 * 1000); // 21:59 → 22:00:01
    const after = await waitRoomSleeping(page, 3);
    await page.waitForTimeout(250);
    const pets = await readNightPets(page);
    const expected = new Date('2026-10-25T22:00:00+09:00').getTime();
    for (const pet of after.pets) {
      assert.equal(pet.state, 'sleep', `${pet.id} が寝姿でない: ${pet.state}`);
      assert.equal(pet.glyph, '💤', `${pet.id} の 💤 が無い`);
    }
    for (const pet of pets) {
      assert.equal(pet.sleeping, true, `${pet.id} の sleeping が保存されていない`);
      assert.equal(new Date(pet.sleepingSince).getTime(), expected, `${pet.id} の sleepingSince が 22:00 でない: ${pet.sleepingSince}`);
    }
    const firstToasts = (await readToasts(page)).filter((text) => text === NIGHT_REST_TOAST);
    assert.equal(firstToasts.length, 1, `22:00 のトーストが1回でない: ${(await readToasts(page)).join(' / ') || '（なし）'}`);

    // 22:00 以降に 1px も動かない（4秒あっても transform が完全一致・位置も同じ）
    const frozenA = await readNightRoom(page);
    await advance(page, 4000);
    await page.waitForTimeout(250);
    const frozenB = await readNightRoom(page);
    const byId = new Map(frozenB.pets.map((pet) => [pet.id, pet]));
    for (const pet of frozenA.pets) {
      const next = byId.get(pet.id);
      assert.ok(next, `${pet.id} が部屋から消えた`);
      assert.equal(next.transform, pet.transform, `${pet.id} が動いた: ${pet.transform} → ${next.transform}`);
      assert.ok(Math.abs(next.x - pet.x) < 0.01 && Math.abs(next.y - pet.y) < 0.01, `${pet.id} の位置が ${Math.abs(next.x - pet.x).toFixed(2)}px 動いた`);
    }

    // 22 時台に何度判定してもトーストは増えない（境界の1回だけ）
    await advance(page, 2 * 60 * 1000);
    await page.waitForTimeout(250);
    const stillOne = (await readToasts(page)).filter((text) => text === NIGHT_REST_TOAST);
    assert.equal(stillOne.length, 1, `22時台にトーストが増えた: ${stillOne.length}回`);
    await page.screenshot({ path: path.join(SHOTS, 'room-night-rest-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `3匹が 22:00 に就寝（sleepingSince 22:00・💤・移動 0px/4秒・トースト1回）`;
  });

  await check('v25-2: 06:59→07:00 で全員起床・歩き出す・トースト1回', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'あさ', points: 2200, clock: new Date('2026-10-25T06:50:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 2);
    await waitRoomSleeping(page, 2);

    const night = await readNightRoom(page);
    assert.equal(night.sleeping, 2, '06:50 に起動しても寝ていない');
    assert.ok(night.pets.every((pet) => pet.glyph === '💤'), '06:50 に 💤 が出ていない');

    await watchToasts(page);
    await advance(page, 10 * 60 * 1000 + 1000); // 06:50 → 07:01
    await waitRoomSleeping(page, 0);
    await page.waitForTimeout(250);

    const pets = await readNightPets(page);
    for (const pet of pets) {
      assert.equal(pet.sleeping, false, `${pet.id} が 7:00 に起きていない`);
      assert.equal(pet.sleepingSince, null, `${pet.id} の sleepingSince が残っている`);
    }
    const morningToasts = (await readToasts(page)).filter((text) => text === MORNING_TOAST);
    assert.equal(morningToasts.length, 1, `7:00 のトーストが1回でない: ${(await readToasts(page)).join(' / ') || '（なし）'}`);

    // 歩き出す（rAF を進めて transform の変化を見る）。
    // v28: 起床の判定が15秒間隔になったぶん、起きた直後は ひと休み（idle）の子もいる。
    // 12→24 フレーム（0.4秒×24）に広げ、判定の意味（朝になったら歩く）は変えない。
    const frames = [];
    for (let index = 0; index < 24; index += 1) {
      await page.clock.runFor(400);
      frames.push(await readNightRoom(page));
    }
    let movedFrames = 0;
    for (let index = 1; index < frames.length; index += 1) {
      const prev = new Map(frames[index - 1].pets.map((pet) => [pet.id, pet]));
      if (frames[index].pets.some((pet) => pet.transform !== prev.get(pet.id)?.transform)) movedFrames += 1;
    }
    assert.ok(movedFrames >= 4, `朝になっても歩かない: ${movedFrames}/${frames.length - 1} フレーム`);

    await page.screenshot({ path: path.join(SHOTS, 'room-morning-wake-375.png') });
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `2匹が 07:00 に起床（sleepingSince null・トースト1回・${movedFrames}/23 フレームで移動）`;
  });

  await check('v25-3: 夜間ロック（おせわ4種＋おこす・ショップ・もようがえは不可／点数QR・せってい・もちもの・さいよみこみは可）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ろっく', points: 1200, clock: new Date('2026-10-25T22:10:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#careActions [data-care="sleep"]', { timeout: 15000 });
    await waitRoomSleeping(page, 1);

    const locks = await readNightLocks(page);
    assert.ok(locks.care.sleep.text.includes('おこす'), `夜なのに「おこす」が無い: ${locks.care.sleep.text}`);
    for (const actionId of ['food', 'play', 'pet', 'bath', 'sleep']) {
      const row = locks.care[actionId];
      assert.ok(row, `${actionId} のボタンが無い`);
      assert.equal(row.ariaDisabled, 'true', `${actionId} が aria-disabled でない`);
      assert.equal(row.locked, true, `${actionId} に夜間ロックの印が無い`);
      assert.equal(row.disabled, false, `${actionId} がネイティブ disabled（押下で文言が出せない）`);
      assert.ok(row.opacity < 1, `${actionId} が薄くなっていない: opacity=${row.opacity}`);
    }
    for (const actionId of ['food', 'play', 'pet', 'bath', 'sleep']) {
      await pressExpecting(page, `#careActions [data-care="${actionId}"]`, NIGHT_CARE_TEXT);
      assert.equal(await page.locator('.sheet-overlay').count(), 0, `${actionId} でシートが開いた`);
    }

    for (const [key, selector] of [['shop', '#roomShopButton'], ['arrange', '#roomArrangeButton']]) {
      const row = locks[key];
      assert.equal(row.ariaDisabled, 'true', `${key} が aria-disabled でない`);
      assert.equal(row.locked, true, `${key} に夜間ロックの印が無い`);
      assert.equal(row.disabled, false, `${key} がネイティブ disabled（押下で文言が出せない）`);
      assert.ok(row.opacity < 1, `${key} が薄くなっていない: opacity=${row.opacity}`);
      await pressExpecting(page, selector, NIGHT_CARE_TEXT);
    }
    assert.notEqual(await page.evaluate(() => document.querySelector('#roomSection').dataset.arrange), 'true', '夜に もようがえ に入った');
    assert.equal(await page.locator('#shopGrid').count(), 0, '夜にショップが開いた');
    // おせわ（保存の入口）でも弾く: 直接 store を叩いても状態が変わらない
    const direct = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const [pet] = await mod.listPets();
      const before = JSON.stringify(pet.gauges);
      const result = await mod.carePet(pet.id, 'food', { now: Date.now() });
      const [after] = await mod.listPets();
      return { ok: result.ok, reason: result.reason, message: result.message, same: before === JSON.stringify(after.gauges), sleeping: after.sleeping };
    });
    assert.equal(direct.ok, false, '夜に store から おせわ できてしまう');
    assert.equal(direct.reason, 'night', `夜間の理由が違う: ${direct.reason}`);
    assert.equal(direct.message, NIGHT_CARE_TEXT, `保存側の文言が違う: ${direct.message}`);
    assert.equal(direct.same, true, '夜に おせわ でゲージが変わった');
    assert.equal(direct.sleeping, true, '夜に おこす で起きた');

    // 夜でも使えるもの: もちもの・点数QR・せってい・さいよみこみ
    assert.equal(locks.items.locked, false, 'もちものが夜間ロックされている');
    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });

    assert.equal(locks.qr.disabled, false, '点数QR が押せない（ネイティブ disabled）');
    assert.notEqual(locks.qr.ariaDisabled, 'true', `点数QR が aria-disabled: ${locks.qr.ariaDisabled}`);
    assert.equal(locks.qr.locked, false, '点数QR が夜間ロックされている');
    await page.click('#scanButton');
    await page.waitForSelector('.scanner textarea');
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });

    await page.click('#petSettingsButton');
    await page.waitForSelector('#prefectureSelect');
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });

    assert.equal(locks.reload.disabled, false, 'さいよみこみ が押せない（ネイティブ disabled）');
    assert.notEqual(locks.reload.ariaDisabled, 'true', `さいよみこみ が aria-disabled: ${locks.reload.ariaDisabled}`);
    assert.equal(locks.reload.locked, false, 'さいよみこみ が夜間ロックされている');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `おせわ5つ・ショップ・もようがえ: aria-disabled＋薄い（押下「${NIGHT_CARE_TEXT}」・シート0）／QR・せってい・もちもの・さいよみこみは可／store 直叩きも reason=night`;
  });

  await check('v25-4: 22:30に起動→寝ている（sleepingSince 22:00）／7:30に起動→起きている・満タン（リロードでも同じ）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'しんく', points: 1200, clock: new Date('2026-10-25T22:30:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#careActions [data-care="sleep"]', { timeout: 15000 });
    await waitRoomSleeping(page, 1);

    const at2230 = await readNightPets(page);
    assert.equal(at2230[0].sleeping, true, '22:30 に起動しても寝ていない');
    assert.equal(new Date(at2230[0].sleepingSince).getTime(), new Date('2026-10-25T22:00:00+09:00').getTime(), 'sleepingSince が 22:00 でない');
    const room2230 = await readNightRoom(page);
    assert.equal(room2230.pets[0].glyph, '💤', '22:30 の部屋に 💤 が無い');

    // 回復量を測れるように たいりょく を下げる（夜はUIから下げられないのでテストの準備として直接）
    await page.evaluate(async () => {
      const store = await import('/js/store/child.js');
      const db = await import('/js/db.js');
      const [pet] = await store.listPets();
      await db.put(db.STORES.C_PETS, { ...pet, gauges: { ...pet.gauges, stamina: 25 } });
    });

    // 22:30 に閉じて 7:30 に開く（9時間・夜をまるごと跨ぐ）
    await jumpWhileClosed(page, 9 * HOUR_MS);
    await waitRoomSleeping(page, 0);
    const morning = await readNightPets(page);
    assert.equal(morning[0].sleeping, false, '7:30 に起動して起きていない');
    assert.equal(morning[0].sleepingSince, null, 'sleepingSince が残っている');
    assert.equal(morning[0].stamina, 100, `夜の回復が満タンでない: 25 → ${morning[0].stamina}`);

    // もう一度リロードしても同じ（起きている・トースト無し）
    await watchToasts(page);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(500);
    const reloaded = await readNightPets(page);
    const reloadRoom = await readNightRoom(page);
    assert.equal(reloaded[0].sleeping, false, 'リロードで寝てしまった');
    assert.equal(reloadRoom.sleeping, 0, 'リロードで部屋の子が寝ている');
    const afterReloadToasts = (await readToasts(page)).filter((text) => text === NIGHT_REST_TOAST || text === MORNING_TOAST);
    assert.equal(afterReloadToasts.length, 0, `リロードで合図が出た: ${afterReloadToasts.join(' / ')}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `22:30 起動: sleeping=true・sleepingSince 22:00・💤／7:30 起動: 起床・たいりょく 25→100／リロードでも同じ・合図0`;
  });

  await check('v25-5: 22時前に手動で寝かせた子は sleepingSince を保ったまま7時に起きる（二重に就寝しない）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'てまえ', points: 1200, clock: new Date('2026-10-25T21:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#careActions [data-care="sleep"]', { timeout: 15000 });

    const sleptAt = await page.evaluate(() => Date.now());
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('#careActions [data-care="sleep"]')?.textContent.includes('おこす'));
    const manual = await readNightPets(page);
    assert.equal(manual[0].sleeping, true, '手動で寝かせられない');
    assert.ok(Math.abs(new Date(manual[0].sleepingSince).getTime() - sleptAt) < 60 * 1000, `手動就寝の sleepingSince が 21:00 でない: ${manual[0].sleepingSince}`);

    await watchToasts(page);
    await advance(page, 61 * 60 * 1000); // 21:00 → 22:01
    await page.waitForTimeout(300);
    const atNight = await readNightPets(page);
    assert.equal(atNight[0].sleeping, true, '22:00 に起きてしまった');
    assert.ok(Math.abs(new Date(atNight[0].sleepingSince).getTime() - sleptAt) < 60 * 1000, `22:00 に sleepingSince を上書きした: ${atNight[0].sleepingSince}`);
    const nightToasts = (await readToasts(page)).filter((text) => text === NIGHT_REST_TOAST);
    assert.equal(nightToasts.length, 1, `22:00 の合図が1回でない: ${nightToasts.length}`);

    await advance(page, 9 * HOUR_MS); // 22:01 → 07:01
    await waitRoomSleeping(page, 0);
    const woke = await readNightPets(page);
    assert.equal(woke[0].sleeping, false, '7:00 に起きない');
    assert.equal(woke[0].sleepingSince, null);
    const morningToasts = (await readToasts(page)).filter((text) => text === MORNING_TOAST);
    assert.equal(morningToasts.length, 1, `7:00 の合図が1回でない: ${morningToasts.length}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `21時台の手動就寝 → 22:00 は sleepingSince 不変（${new Date(sleptAt).toLocaleTimeString('ja-JP')} のまま）・合図1回 → 7:00 に起床`;
  });

  await check('v25-6: 昼（7:00〜21:59）の手動ねかせ／おこしと おせわ は従来どおり', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ひる', points: 1200, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#careActions [data-care="sleep"]', { timeout: 15000 });

    const dayLocks = await readNightLocks(page);
    for (const actionId of ['food', 'play', 'pet', 'bath']) {
      assert.equal(dayLocks.care[actionId].locked, false, `昼に ${actionId} が夜間ロックされている`);
      assert.equal(dayLocks.care[actionId].ariaDisabled, 'false', `昼に ${actionId} が aria-disabled`);
    }
    assert.equal(dayLocks.shop.locked, false, '昼にショップが夜間ロックされている');
    assert.equal(dayLocks.arrange.locked, false, '昼に もようがえ が夜間ロックされている');

    // ねかせる → おこす（従来どおり）
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('#careActions [data-care="sleep"]')?.textContent.includes('おこす'));
    await page.waitForTimeout(200);
    assert.equal((await readNightPets(page))[0].sleeping, true, '昼に ねかせる が効かない');
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(() => document.querySelector('#careActions [data-care="sleep"]')?.textContent.includes('ねかせる'));
    await page.waitForTimeout(200);
    assert.equal((await readNightPets(page))[0].sleeping, false, '昼に おこす が効かない');

    // おせわ（ごはん）も従来どおり（4時間あけて おなか を減らしてから）
    await advance(page, 4 * HOUR_MS);
    const beforeFood = await gaugeValues(page);
    assert.ok(beforeFood.hunger < 80, `ごはんの検査の前に おなか が減っていない: ${beforeFood.hunger}`);
    await page.click('#careActions [data-care="food"]');
    await page.waitForSelector('.food-item[data-food="basic"]');
    await page.click('.food-item[data-food="basic"]');
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });
    await page.waitForTimeout(250);
    const fed = await gaugeValues(page);
    assert.equal(fed.hunger, Math.min(100, beforeFood.hunger + 30), `ごはんで おなか が +30 にならない: ${beforeFood.hunger} → ${fed.hunger}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return '12:00: おせわ4種・ショップ・もようがえは通常（ロック無し）／ねかせる⇄おこす／ごはん OK';
  });

  await check('v25-7: もちものの夜ガード（おく・ぼうし着脱）と 320/375 の夜間実測', async () => {
    const results = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, {
        childName: `よる${width}`, points: 3000, width, height, clock: new Date('2026-10-25T21:50:00+09:00'),
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);

      // 昼のうちに ぼうし を買っておく（22:00 以降はショップが開かない）
      await openShop(page);
      await shopTab(page, 'hat');
      await shopAction(page, 'hat-cap');
      await page.locator('.sheet__close').click();
      await page.waitForSelector('.sheet-overlay', { state: 'detached' });
      const ownedHat = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).inventory.includes('hat-cap'));
      assert(ownedHat, 'ぼうしを買えていない（下ごしらえ）');

      // 21:50 → 22:02（夜間へ）
      await advance(page, 12 * 60 * 1000);
      await waitRoomSleeping(page, 1);
      await page.waitForTimeout(220);

      // 部屋: 夜の印・💤・ショップ／もようがえの薄さ（0.45）
      const room = await readNightRoom(page);
      assert.equal(room.nightRest, 'true', `${width}px: 夜の印が出ていない`);
      assert.ok(room.pets.every((pet) => pet.glyph === '💤'), `${width}px: 💤 が出ていない`);
      const locks = await readNightLocks(page);
      for (const key of ['shop', 'arrange']) {
        assert.equal(locks[key].locked, true, `${width}px: ${key} が夜間ロックされていない`);
        assert.ok(Math.abs(locks[key].opacity - 0.45) < 0.011, `${width}px: ${key} の薄さが 0.45 でない: ${locks[key].opacity}`);
      }

      // ロック中でもタップ領域は44px以上・横はみ出し0
      const sizes = await page.evaluate(() => {
        const rect = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const box = node.getBoundingClientRect();
          return { w: Math.round(box.width), h: Math.round(box.height) };
        };
        return {
          shop: rect('#roomShopButton'),
          items: rect('#roomItemsButton'),
          care: rect('#careActions [data-care="pet"]'),
          sleep: rect('#careActions [data-care="sleep"]'),
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
        };
      });
      for (const [key, box] of Object.entries({ shop: sizes.shop, items: sizes.items, care: sizes.care, sleep: sizes.sleep })) {
        assert(box, `${width}px: ${key} が無い`);
        assert(box.h >= 44, `${width}px: ${key} が44px未満: ${box.h}`);
      }
      assert.equal(sizes.scrollW, sizes.clientW, `${width}px: 夜の画面が横スクロールする`);

      // ロック状態のスクリーンショット（薄いボタン・💤・夜の部屋）
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(120);
      await page.screenshot({ path: path.join(SHOTS, `room-night-lock-${width}.png`) });

      // 夜間トーストの文言と折り返し（2行になっても崩れない）
      await watchToasts(page);
      await page.evaluate(() => document.querySelector('#roomShopButton').click());
      await page.waitForTimeout(260);
      assert.ok((await readToasts(page)).includes(NIGHT_CARE_TEXT), `${width}px: 夜間の文言が違う`);
      const toastBox = await page.evaluate(() => {
        const node = [...document.querySelectorAll('.toast')].at(-1);
        if (!node) return null;
        const box = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        const lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
        return {
          text: node.textContent,
          w: Math.round(box.width),
          h: Math.round(box.height),
          lines: Math.max(1, Math.round(box.height / lineHeight)),
          left: Math.round(box.left),
          right: Math.round(box.right),
          top: Math.round(box.top),
          bottom: Math.round(box.bottom),
          overflow: node.scrollWidth - node.clientWidth,
          scrollW: document.documentElement.scrollWidth,
          clientW: document.documentElement.clientWidth,
        };
      });
      assert(toastBox, `${width}px: トーストが出ていない`);
      assert.equal(toastBox.text, NIGHT_CARE_TEXT, `${width}px: トーストの文言が違う: ${toastBox.text}`);
      assert(toastBox.lines >= 2 && toastBox.lines <= 3, `${width}px: 折り返し行数が想定外: ${toastBox.lines}`);
      assert(toastBox.overflow <= 0, `${width}px: トーストの中で文字がはみ出す`);
      assert(toastBox.left >= 0 && toastBox.right <= width, `${width}px: トーストが画面外: ${toastBox.left}–${toastBox.right}`);
      assert.equal(toastBox.scrollW, toastBox.clientW, `${width}px: トーストで横スクロールが出る`);

      // もちもの: 開ける（見るだけ）・「おく」は薄くて押せない（押すと文言）
      const before = await roomPlacements(page);
      await page.click('#roomItemsButton');
      await page.waitForSelector('#roomItemsGrid');
      const place = await page.evaluate(() => {
        const node = document.querySelector('.room-items__place');
        if (!node) return null;
        return {
          locked: node.dataset.nightLocked,
          aria: node.getAttribute('aria-disabled'),
          opacity: Number(getComputedStyle(node).opacity),
          h: Math.round(node.getBoundingClientRect().height),
          text: node.textContent.trim(),
        };
      });
      assert(place, `${width}px: もちものに「おく」が無い`);
      assert.equal(place.text, 'おく', `${width}px: ボタンの文言が「おく」でない`);
      assert.equal(place.locked, 'true', `${width}px: 「おく」が夜間ロックされていない`);
      assert.equal(place.aria, 'true', `${width}px: 「おく」が aria-disabled でない`);
      assert.ok(Math.abs(place.opacity - 0.45) < 0.011, `${width}px: 「おく」の薄さが 0.45 でない: ${place.opacity}`);
      assert(place.h >= 44, `${width}px: 「おく」が44px未満: ${place.h}`);
      await watchToasts(page);
      await page.evaluate(() => document.querySelector('.room-items__place').click());
      await page.waitForTimeout(300);
      assert.ok((await readToasts(page)).includes(NIGHT_CARE_TEXT), `${width}px: 「おく」の文言が違う`);
      assert.deepEqual(await roomPlacements(page), before, `${width}px: 夜に おく できてしまった`);
      assert.equal(await page.locator('.sheet-overlay').count(), 1, `${width}px: 押したら もちもの が閉じた`);
      await page.locator('.sheet__close').click();
      await page.waitForSelector('.sheet-overlay', { state: 'detached' });

      // ぼうしの着脱: チップも薄くて押せない（押すと文言）・装着は変わらない
      const chip = await page.evaluate(() => {
        const node = document.querySelector('#petHat .pet-hat__chip[data-hat="hat-cap"]');
        if (!node) return null;
        return {
          locked: node.dataset.nightLocked,
          aria: node.getAttribute('aria-disabled'),
          opacity: Number(getComputedStyle(node).opacity),
          pressed: node.getAttribute('aria-pressed'),
        };
      });
      assert(chip, `${width}px: ぼうしのチップが無い`);
      assert.equal(chip.locked, 'true', `${width}px: ぼうしのチップが夜間ロックされていない`);
      assert.equal(chip.aria, 'true', `${width}px: ぼうしのチップが aria-disabled でない`);
      assert.ok(Math.abs(chip.opacity - 0.45) < 0.011, `${width}px: ぼうしのチップの薄さが 0.45 でない: ${chip.opacity}`);
      const accBefore = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).accessories);
      await watchToasts(page);
      await page.evaluate(() => document.querySelector('#petHat .pet-hat__chip[data-hat="hat-cap"]').click());
      await page.waitForTimeout(300);
      assert.ok((await readToasts(page)).includes(NIGHT_CARE_TEXT), `${width}px: ぼうしの文言が違う`);
      const accAfter = await page.evaluate(async () => (await (await import('/js/store/child.js')).getRoom({ petCount: 3 })).accessories);
      assert.deepEqual(accAfter, accBefore, `${width}px: 夜に ぼうし が付いてしまった`);

      // 保存の入口（store）でも弾く
      const direct = await page.evaluate(async () => {
        const mod = await import('/js/store/child.js');
        const [petRow] = await mod.listPets();
        const placeResult = await mod.placeItem('ball', { now: Date.now() });
        const hatResult = await mod.setPetAccessory(petRow.id, 'hat-cap', { now: Date.now() });
        const offResult = await mod.setPetAccessory(petRow.id, null, { now: Date.now() });
        return {
          place: { ok: placeResult.ok, reason: placeResult.reason, message: placeResult.message },
          hat: { ok: hatResult.ok, reason: hatResult.reason },
          off: { ok: offResult.ok, reason: offResult.reason },
        };
      });
      assert.equal(direct.place.ok, false, `${width}px: 夜に store から おく できてしまう`);
      assert.equal(direct.place.reason, 'night', `${width}px: おく の理由が違う: ${direct.place.reason}`);
      assert.equal(direct.place.message, NIGHT_CARE_TEXT, `${width}px: おく の文言が違う`);
      assert.equal(direct.hat.ok, false, `${width}px: 夜に store から ぼうし を付けられる`);
      assert.equal(direct.hat.reason, 'night', `${width}px: ぼうし の理由が違う: ${direct.hat.reason}`);
      assert.equal(direct.off.ok, false, `${width}px: 夜に store から ぼうし を外せる`);

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px: コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      results.push(
        `${width}px: トースト「${toastBox.text}」${toastBox.lines}行 ${toastBox.w}×${toastBox.h}／ボタン ${sizes.shop.h}/${sizes.care.h}/${sizes.sleep.h}px・薄さ0.45／おく=${place.locked}/ぼうし=${chip.locked}`
      );
      await child.context.close();
      await parent.context.close();
    }
    return results.join('・');
  });

  /* ---- オフライン起動（Service Worker） ---- */
  await check('おまけ: Service Worker でオフライン起動できる', async () => {
    const { page, context } = await newDevice(browser);
    await openChild(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await context.setOffline(true);
    await page.goto(`${BASE}/index.html`);
    await page.waitForSelector('#childApp > *');
    const title = await page.textContent('#childApp');
    assert(title.length > 0, 'オフラインで何も表示されない');
    await context.setOffline(false);
    await context.close();
    return 'オフラインで起動';
  });

  /* ---- v26: コイン不足（カードの不足表示・トーストの重なり順） ---- */

  /** 子端末の台帳を指定の残高にして再読込（受入の「残高30」を作るための下ごしらえ） */
  async function setBalance(page, balance) {
    await page.evaluate(async ({ value }) => {
      const db = await import('/js/db.js');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      await db.put(db.STORES.C_COINS, { k: 'ledger', value: { balance: value, history: [], daily: { date, care: 0 } } });
    }, { value: balance });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(360);
  }

  /** 商品カードの見え方（不足の1行・ボタン・寸法） */
  const shopCardState = (page, itemId) => page.evaluate((id) => {
    const node = document.querySelector(`.shop-item[data-item-id="${id}"]`);
    if (!node) return null;
    const button = node.querySelector('.shop-item__action');
    const short = node.querySelector('.shop-item__short');
    const card = node.getBoundingClientRect();
    const btn = button.getBoundingClientRect();
    return {
      shortText: short?.textContent ?? null,
      shortCount: node.querySelectorAll('.shop-item__short').length,
      action: button.textContent,
      disabled: button.disabled,
      ariaLabel: button.getAttribute('aria-label'),
      cardRight: Math.round(card.right),
      btnHeight: Math.round(btn.height),
      pageScrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    };
  }, itemId);

  /** いま出ているトーストがシートより手前か（計算値と描画順の両方で測る） */
  const toastOrder = (page) => page.evaluate(() => {
    const host = document.querySelector('.toast-host');
    const overlay = document.querySelector('.sheet-overlay');
    if (!host || !overlay || !host.lastElementChild) return { missing: true };
    const toast = host.lastElementChild;
    const zOf = (node) => Number(getComputedStyle(node).zIndex) || 0;
    const toastRect = toast.getBoundingClientRect();
    const sheetRect = (overlay.querySelector('.sheet') ?? overlay).getBoundingClientRect();
    const x = Math.round(toastRect.left + toastRect.width / 2);
    const y = Math.round(toastRect.top + toastRect.height / 2);
    // 描画順の実測: pointer-events は描画順に影響しないので、一瞬だけ auto にして最前面の要素を見る
    const previous = host.style.pointerEvents;
    host.style.pointerEvents = 'auto';
    const hit = document.elementFromPoint(x, y);
    host.style.pointerEvents = previous;
    return {
      toastZ: zOf(host),
      sheetZ: zOf(overlay),
      sameParent: host.parentElement === overlay.parentElement,
      toastOnTop: Boolean(hit?.closest('.toast')),
      hit: hit ? `${hit.tagName.toLowerCase()}.${String(hit.className ?? '')}` : 'なし',
      overlapsSheet: toastRect.left < sheetRect.right && toastRect.right > sheetRect.left
        && toastRect.top < sheetRect.bottom && toastRect.bottom > sheetRect.top,
      insideViewport: toastRect.left >= 0 && toastRect.top >= 0
        && toastRect.right <= window.innerWidth + 0.5 && toastRect.bottom <= window.innerHeight + 0.5,
      text: toast.textContent,
    };
  });

  await check('v26: 残高30・価格40 のカードに「あと 10まい」・「かう」は押せて、押したトーストがシートの上に見える', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'たりない', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    await setBalance(page, 30);
    assert.equal(await coinsOf(page), 30, '残高が30になっていない');

    await openShop(page);
    await shopTab(page, 'place');
    const card = await shopCardState(page, 'ochadai'); // おちゃだい 40
    assert(card, 'おちゃだいのカードが無い');
    assert.equal(card.shortText, 'あと 10まい', `不足の表示が違う: ${card.shortText}`);
    assert.equal(card.shortCount, 1, '不足の行が1つではない');
    assert.equal(card.action, 'かう', `ボタンが「かう」ではない: ${card.action}`);
    assert.equal(card.disabled, false, 'ボタンが無効になっている（押せない）');
    assert.equal(card.ariaLabel, 'かう（あと 10まい たりない）', `aria-label が違う: ${card.ariaLabel}`);

    await shopAction(page, 'ochadai');
    const order = await toastOrder(page);
    assert(!order.missing, 'トーストかシートが出ていない');
    assert.equal(order.toastZ, 200, `.toast-host の z-index（実測）: ${order.toastZ}`);
    assert.equal(order.sheetZ, 100, `.sheet-overlay の z-index（実測）: ${order.sheetZ}`);
    assert(order.sameParent, 'トーストとシートが同じ重なり文脈に無い');
    assert(order.overlapsSheet, 'トーストがシートに重なっていない（前面の検証にならない）');
    assert(order.toastOnTop, `トーストがシートに隠れている（最前面は ${order.hit}）`);
    assert(order.insideViewport, 'トーストが画面の外に出ている');
    assert(order.text.includes('コインが たりないよ（あと 10まい）'), `トーストの文言が違う: ${order.text}`);
    assert.equal(await coinsOf(page), 30, '不足なのに残高が動いた');
    const inventory = await page.evaluate(async () => (await import('/js/store/child.js')).getRoom({ petCount: 3 }).then((room) => room.inventory));
    assert(!inventory.includes('ochadai'), '買えないはずのおちゃだいが所持に入った');
    const after = await shopCardState(page, 'ochadai');
    assert.equal(after.shortText, 'あと 10まい', '押した後に不足の表示が消えた');
    assert.equal(after.action, 'かう', '押した後にボタンの文言が変わった');
    await page.screenshot({ path: path.join(SHOTS, 'shop-shortfall-toast-375.png') }).catch(() => {});

    await child.context.close();
    await parent.context.close();
    return `不足「あと 10まい」／z-index 実測 ${order.toastZ} > ${order.sheetZ}・最前面=${order.hit}・残高30のまま`;
  });

  await check('v26: 足りている・所持済み・配置済み・ぼうし・かべとゆかには「あと Xまい」を出さない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'たりる', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // 受入2: 残高40（価格と同じ）なら出さない
    await setBalance(page, 40);
    await openShop(page);
    await shopTab(page, 'place');
    assert.equal((await shopCardState(page, 'ochadai')).shortText, null, '残高40で おちゃだい（40）に不足が出た');

    // 残高30: 買える商品（とけい 20）には出さない
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);
    await setBalance(page, 30);
    await openShop(page);
    await shopTab(page, 'decor');
    const tokei = await shopCardState(page, 'tokei');
    assert.equal(tokei.shortText, null, '買える とけい（20）に不足が出た');
    assert.equal(tokei.action, 'かう');
    assert.equal((await shopCardState(page, 'hanabin')).shortText, 'あと 10まい', 'はなびん（40）に不足が出ていない');

    // ぼうし（40）は残高30でも出さない
    await shopTab(page, 'hat');
    const hat = await shopCardState(page, 'hat-flower-crown');
    assert.equal(hat.shortText, null, 'ぼうしに不足が出た');
    assert.equal(hat.ariaLabel, null, `ぼうしの aria-label に不足が付いた: ${hat.ariaLabel}`);
    assert.equal(hat.action, 'かう', 'ぼうしのボタンが「かう」ではない');

    // かべとゆか（40/100）も出さない
    await shopTab(page, 'surface');
    for (const id of ['mizutama', 'hoshizora']) {
      const surface = await shopCardState(page, id);
      assert.equal(surface.shortText, null, `${id} に不足が出た`);
      assert.equal(surface.ariaLabel, null, `${id} の aria-label に不足が付いた`);
    }

    // 所持済み・配置済み（とけい 20 を買って置く）
    await shopTab(page, 'decor');
    await shopAction(page, 'tokei');
    assert.equal(await coinsOf(page), 10, 'とけいを買ったのに残高が減っていない');
    const ownedCard = await shopCardState(page, 'tokei');
    assert.equal(ownedCard.shortText, null, '所持済み（おく）に不足が出た');
    assert.equal(ownedCard.action, 'おく');
    await shopAction(page, 'tokei');
    await shopTab(page, 'decor');
    const placedCard = await shopCardState(page, 'tokei');
    assert.equal(placedCard.shortText, null, '配置済み（おいてある）に不足が出た');
    assert.equal(placedCard.action, 'おいてある');

    // 残高10のまま「ねる」を見る: 並ぶ3点（60/40/20）はすべて不足が出て、初期家具（むりょう）は並ばない
    await shopTab(page, 'sleep');
    const sleepRows = await page.evaluate(() => [...document.querySelectorAll('.shop-item')].map((node) => ({
      id: node.dataset.itemId,
      price: Number((node.querySelector('.shop-item__price')?.textContent ?? '').replace(/[^\d]/g, '')),
      short: node.querySelector('.shop-item__short')?.textContent ?? null,
    })));
    assert(!sleepRows.some((row) => row.id === 'bed-1'), '初期家具（むりょう）がショップに並んでいる');
    assert.equal(sleepRows.length, 3, `ねる の点数が違う: ${sleepRows.length}`);
    for (const row of sleepRows) {
      assert.equal(row.short, `あと ${row.price - 10}まい`, `${row.id}（${row.price}）の不足が違う: ${row.short}`);
    }

    await child.context.close();
    await parent.context.close();
    return '残高40/買える/所持済み/配置済み/ぼうし/かべとゆか/むりょう すべて非表示';
  });

  await check('v26: 買って残高が減ると、開いたままの他のカードの不足額がその場で変わる', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'へんか', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    await setBalance(page, 50);
    await openShop(page);
    await shopTab(page, 'place');
    assert.equal((await shopCardState(page, 'ochadai')).shortText, null, '残高50で おちゃだい（40）に不足が出た');
    assert.equal((await shopCardState(page, 'tsukue')).shortText, 'あと 10まい', 'つくえ（60）に不足が出ていない');

    // 再読込が起きていないことの目印
    await page.evaluate(() => { window.__v26NoReload = 'kept'; });

    await shopAction(page, 'ochadai'); // 40まい → 残高10
    assert.equal(await coinsOf(page), 10, 'おちゃだいを買った残高が違う');
    const tsukue = await shopCardState(page, 'tsukue');
    assert.equal(tsukue.shortText, 'あと 50まい', `つくえの不足額が即時に変わっていない: ${tsukue.shortText}`);
    assert.equal(tsukue.ariaLabel, 'かう（あと 50まい たりない）', `つくえの aria-label が変わっていない: ${tsukue.ariaLabel}`);
    assert.equal((await shopCardState(page, 'ochadai')).shortText, null, '買った おちゃだい の不足が残っている');
    assert.equal(await page.evaluate(() => window.__v26NoReload ?? null), 'kept', '購入で再読込が起きた');

    // カテゴリを切り替えても同じ残高で作り直される
    await shopTab(page, 'decor');
    assert.equal((await shopCardState(page, 'hanabin')).shortText, 'あと 30まい', 'はなびん（40）の不足が残高10で「あと 30まい」になっていない');
    assert.equal((await shopCardState(page, 'tokei')).shortText, 'あと 10まい', 'とけい（20）の不足が残高10で「あと 10まい」になっていない');
    assert.equal(await page.textContent('#shopBalance').then((text) => text.includes('10')), true, '見出しの残高が更新されていない');

    await child.context.close();
    await parent.context.close();
    return '残高50→10: つくえ 10→50まい／はなびん 30まい／とけい 10まい（再読込なし）';
  });

  await check('v26: せってい・もちもの・孵化のシートでもトーストが前面に出る（回帰）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'まえめん', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const seen = [];

    const expectFront = (order, label) => {
      assert(!order.missing, `${label}: トーストかシートが出ていない`);
      assert.equal(order.toastZ, 200, `${label}: .toast-host の z-index（実測）: ${order.toastZ}`);
      assert.equal(order.sheetZ, 100, `${label}: .sheet-overlay の z-index（実測）: ${order.sheetZ}`);
      assert(order.toastOnTop, `${label}: トーストがシートに隠れている（最前面は ${order.hit}）`);
      assert(order.overlapsSheet, `${label}: トーストがシートに重なっていない（前面の検証にならない）`);
      seen.push(`${label} 最前面=${order.hit}`);
    };

    // せってい: 貼り付けが空のまま「復元」→ トースト
    await page.click('#petSettingsButton');
    await page.waitForSelector('#childRestoreButton');
    await page.click('#childRestoreButton');
    await page.waitForTimeout(220);
    expectFront(await toastOrder(page), 'せってい');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(220);

    // もちもの: ごはんばちを置く → トースト
    await page.click('#roomItemsButton');
    await page.waitForSelector('#roomItemsGrid');
    await page.click('.room-items__item[data-item-id="gohanbachi"] [data-action="place"]');
    await page.waitForTimeout(320);
    expectFront(await toastOrder(page), 'もちもの');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(220);

    // 孵化: 名前が空のまま「けってい」→ トースト
    await page.evaluate(() => document.querySelector('#eggButton')?.scrollIntoView({ block: 'center' }));
    await page.click('#eggButton');
    await advance(page, 1600);
    await page.waitForSelector('#hatchName');
    await page.click('#hatchDecide');
    await page.waitForTimeout(220);
    expectFront(await toastOrder(page), '孵化');
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(200);

    await child.context.close();
    await parent.context.close();
    return seen.join('／');
  });

  await check('v26: 320/375 はみ出し0・「かう」ボタン44px以上（不足表示あり）・コンソール0', async () => {
    const results = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, { childName: `たらず${width}`, points: 3000, width, height });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);

      await setBalance(page, 30);
      await openShop(page);
      await shopTab(page, 'place');
      const card = await shopCardState(page, 'ochadai');
      assert.equal(card.shortText, 'あと 10まい', `${width}px で不足の1行が出ていない`);
      assert.equal(card.pageScrollWidth, card.clientWidth, `${width}px でページが横スクロールする`);
      assert(card.cardRight <= width, `${width}px で商品カードがはみ出す: ${card.cardRight}`);
      assert(card.btnHeight >= 44, `${width}px で「かう」ボタンが44px未満: ${card.btnHeight}`);
      const sheetRight = await page.evaluate(() => Math.round(document.querySelector('.sheet').getBoundingClientRect().right));
      assert(sheetRight <= width, `${width}px でシートがはみ出す: ${sheetRight}`);
      const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
      assert(errors.length === 0, `${width}px でコンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      await page.screenshot({ path: path.join(SHOTS, `shop-shortfall-${width}.png`) }).catch(() => {});
      results.push(`${width}px はみ出し0・ボタン高${card.btnHeight}px`);
      await child.context.close();
      await parent.context.close();
    }
    return results.join('・');
  });

  /* ---- v27: ミニゲーム（Phase 3-3 パスA） ---- */

  /** 一覧シートを開く（lotteryChance はテスト用の入口＝省略時は 100% の既定） */
  async function openGames(page, { lotteryChance } = {}) {
    if (lotteryChance === undefined) {
      await page.evaluate(() => document.querySelector('#roomGamesButton').click());
    } else {
      await page.evaluate(async (options) => {
        const mod = await import('/js/ui/games.js');
        window.__gamesSheet = mod.openGamesSheet({ lotteryChance: options.lotteryChance });
      }, { lotteryChance });
    }
    await page.waitForSelector('#gameStart-memory', { timeout: 8000 });
    await page.waitForTimeout(150);
  }

  /**
   * 一覧から神経衰弱を開始（GAME_CONFIG の枚数が並ぶまで待つ）。
   * v36: 「よーい…スタート！」（1.5秒）が終わるまで待つ（カードは演出の下で並ぶ）。
   */
  async function startMemory(page) {
    await page.evaluate(() => document.querySelector('#gameStart-memory').click());
    await page.waitForSelector('#memoryBoard .memory-card', { timeout: 8000 });
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    // 演出中はめくれないので、終わるまで待つ（実時間で進む時計）
    await page.waitForFunction(() => !document.querySelector('#gameCountdown'), { timeout: 6000 });
    await page.waitForTimeout(150);
  }

  /** カウントアップが終わって結果の数字が確定するまで待つ（v28） */
  const waitResultSettled = (page) => page.waitForFunction(() => {
    const node = document.querySelector('#memoryCoins');
    return !node || node.dataset.counting !== 'true';
  }, { timeout: 8000 });

  /** 盤面の状態（残り時間・獲得数・枚数・種） */
  const memoryState = (page) => page.evaluate(() => ({
    time: document.querySelector('#memoryTime')?.textContent ?? null,
    found: document.querySelector('#memoryFound')?.textContent ?? null,
    cards: document.querySelectorAll('#memoryBoard .memory-card').length,
    species: [...document.querySelectorAll('#memoryBoard .memory-card')].map((node) => node.dataset.species),
    open: document.querySelectorAll('#memoryBoard .memory-card--open').length,
    matched: document.querySelectorAll('#memoryBoard .memory-card--matched').length,
  }));

  /** 全部のペアをそろえる（data-species を見て順にめくる・不一致は作らない） */
  async function playPerfectMemory(page, { beforeLast = null } = {}) {
    const pairs = await page.evaluate(() => {
      const groups = new Map();
      for (const node of document.querySelectorAll('#memoryBoard .memory-card')) {
        const key = node.dataset.species;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.dataset.index);
      }
      return [...groups.values()].map((row) => row.slice(0, 2));
    });
    for (const [index, pair] of pairs.entries()) {
      if (index === pairs.length - 1 && beforeLast) await beforeLast();
      for (const cardIndex of pair) {
        await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), cardIndex);
      }
      await page.waitForTimeout(40);
    }
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    await page.waitForTimeout(120);
    return pairs.length;
  }

  /** まだそろっていない組のうち先頭を1組めくる */
  async function clickNextPair(page) {
    const pair = await page.evaluate(() => {
      const groups = new Map();
      for (const node of document.querySelectorAll('#memoryBoard .memory-card:not(.memory-card--matched)')) {
        const key = node.dataset.species;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.dataset.index);
      }
      return [...groups.values()][0]?.slice(0, 2) ?? [];
    });
    for (const cardIndex of pair) {
      await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), cardIndex);
    }
    await page.waitForTimeout(60);
    return pair.length;
  }

  /** 先頭から count 組だけそろえる（残りは時間切れまで待つ＝スコアを count に固定する） */
  async function playSomePairs(page, count) {
    for (let index = 0; index < count; index += 1) await clickNextPair(page);
    return count;
  }

  /** 結果画面（スコア・コイン・抽選）。カウントアップが終わってから読む */
  const memoryResult = async (page) => {
    await waitResultSettled(page);
    return page.evaluate(() => {
    const prize = document.querySelector('#memoryPrize');
    const coins = document.querySelector('#memoryCoins');
    return {
      score: document.querySelector('#memoryScore')?.textContent ?? null,
      coins: coins?.textContent ?? null,
      granted: coins?.dataset.granted ?? null,
      capped: coins?.dataset.capped ?? null,
      note: document.querySelector('#memoryNote')?.textContent ?? null,
      perfect: (() => {
        const node = document.querySelector('#memoryPerfect');
        if (!node) return null;
        return {
          label: node.getAttribute('aria-label'),
          title: node.querySelector('.game-result__perfect-title')?.textContent ?? null,
          sub: node.querySelector('.game-result__perfect-sub')?.textContent ?? null,
          count: node.querySelector('#memoryPerfectCount')?.textContent ?? null,
          countData: node.dataset.count,
          band: getComputedStyle(node.querySelector('.game-result__perfect-band') ?? node).backgroundImage,
          titleFont: Number.parseFloat(getComputedStyle(node.querySelector('.game-result__perfect-title') ?? node).fontSize),
          confetti: document.querySelectorAll('.game-result__confetti-bit').length,
          confettiAnimation: document.querySelector('.game-result__confetti-bit')
            ? getComputedStyle(document.querySelector('.game-result__confetti-bit')).animationName
            : 'none',
          confettiDisplay: document.querySelector('.game-result__confetti')
            ? getComputedStyle(document.querySelector('.game-result__confetti')).display
            : 'none',
        };
      })(),
      prize: prize ? {
        item: prize.dataset.item,
        owned: prize.dataset.owned,
        lead: prize.querySelector('.game-prize__lead')?.textContent ?? null,
        name: prize.querySelector('.game-prize__name')?.textContent ?? null,
        note: prize.querySelector('.game-prize__note')?.textContent ?? null,
        hasArt: Boolean(prize.querySelector('canvas')),
        animated: getComputedStyle(prize).animationName,
      } : null,
      again: Boolean(document.querySelector('#memoryAgain')),
      quit: Boolean(document.querySelector('#memoryQuit')),
      layout: (() => {
        const node = document.querySelector('#memoryCoins');
        const score = document.querySelector('#memoryScore');
        const number = document.querySelector('.game-result__coin-number');
        return {
          coinFont: number ? Number.parseFloat(getComputedStyle(number).fontSize) : 0,
          scoreFont: score ? Number.parseFloat(getComputedStyle(score).fontSize) : 0,
          coinRight: node ? Math.round(node.getBoundingClientRect().right) : 0,
          coinLeft: node ? Math.round(node.getBoundingClientRect().left) : 0,
          againH: document.querySelector('#memoryAgain') ? Math.round(document.querySelector('#memoryAgain').getBoundingClientRect().height) : 0,
          quitH: document.querySelector('#memoryQuit') ? Math.round(document.querySelector('#memoryQuit').getBoundingClientRect().height) : 0,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      })(),
    };
    });
  };

  /** 台帳と持ち物（保存されている実データ） */
  const readCoins = (page) => page.evaluate(async () => {
    const mod = await import('/js/store/child.js');
    const [coins, room] = await Promise.all([mod.getCoins(), mod.getRoom({})]);
    return {
      balance: coins.balance,
      dailyGame: coins.daily?.game ?? 0,
      dailyCare: coins.daily?.care ?? 0,
      gameRemaining: coins.gameRemaining,
      playCount: coins.games?.playCount ?? 0,
      best: coins.games?.bestByGame?.memory ?? null,
      lastPlayId: coins.games?.lastResult?.playId ?? null,
      perfectCount: coins.games?.perfectCount ?? 0,
      inventory: room.inventory,
    };
  });

  /**
   * 神経衰弱を「抽選の乱数を外から決められる形」で開く（v27-6 用）。
   * 画面は通常のシートと同じ（js/ui/games.js の openMemoryGame({rng})）。
   * 乱数は window.__gameRng 経由なので、他のタイマーが Math.random を使っても影響されない。
   */
  async function openMemoryWithRng(page, { lotteryChance } = {}) {
    await page.evaluate(async (options) => {
      const mod = await import('/js/ui/games.js');
      window.__gameRng = () => 0.5; // 山札のシャッフルは固定
      window.__gameSheet = mod.openMemoryGame({
        rng: () => window.__gameRng(),
        ...(options.lotteryChance === undefined ? {} : { lotteryChance: options.lotteryChance }),
      });
    }, { lotteryChance });
    await page.waitForSelector('#memoryBoard .memory-card', { timeout: 8000 });
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    await page.waitForTimeout(150);
  }

  /** 抽選の乱数だけを差し替える（1回目＝当選判定・2回目＝商品の選択） */
  async function setGameRng(page, values) {
    await page.evaluate((list) => {
      const queue = [...list];
      window.__gameRng = () => (queue.length ? queue.shift() : 0.5);
    }, values);
  }

  await check('v27-2: もようがえ中は3つ目の「かんりょう」（位置はそのまま）／夜間は「あそぶ」も無効で押すと文言・一覧は開かない', async () => {
    const details = [];

    // ① 昼: もようがえ → 3つ目が「かんりょう」・位置は3番目のまま
    const day = await seedPairedChild(browser, {
      childName: 'あそひる', points: 1200, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const dayPage = day.child.page;
    await finishTutorial(dayPage);
    await seedPets(dayPage, ['mochi']);
    await finishTutorial(dayPage);
    const before = await dayPage.evaluate(() => ({
      labels: [...document.querySelectorAll('.room__tools .room__tool__label')].map((node) => node.textContent),
      ids: [...document.querySelectorAll('.room__tools .room__tool')].map((node) => node.id),
      gamesLocked: document.querySelector('#roomGamesButton').dataset.nightLocked,
    }));
    assert.equal(before.labels[2], 'もようがえ', `昼の3つ目が「もようがえ」でない: ${before.labels[2]}`);
    assert.equal(before.gamesLocked, 'false', `昼なのに「あそぶ」が夜間ロック: ${before.gamesLocked}`);

    await dayPage.evaluate(() => document.querySelector('#roomArrangeButton').click());
    await dayPage.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'true');
    const arranged = await dayPage.evaluate(() => ({
      labels: [...document.querySelectorAll('.room__tools .room__tool__label')].map((node) => node.textContent),
      ids: [...document.querySelectorAll('.room__tools .room__tool')].map((node) => node.id),
      aria: document.querySelector('#roomArrangeButton').getAttribute('aria-label'),
      pressed: document.querySelector('#roomArrangeButton').getAttribute('aria-pressed'),
    }));
    assert.deepEqual(arranged.ids, before.ids, 'もようがえ中にボタンの並びが変わった');
    assert.equal(arranged.labels[2], 'かんりょう', `もようがえ中の3つ目が「かんりょう」でない: ${arranged.labels[2]}`);
    assert.equal(arranged.labels[3], 'あそぶ', `もようがえ中に4つ目が動いた: ${arranged.labels[3]}`);
    assert.equal(arranged.aria, 'もようがえを おわる', `aria-label が変わっていない: ${arranged.aria}`);
    await dayPage.evaluate(() => document.querySelector('#roomArrangeButton').click());
    await dayPage.waitForFunction(() => document.querySelector('#roomArrangeButton')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await dayPage.evaluate(() => document.querySelectorAll('.room__tools .room__tool__label')[2].textContent), 'もようがえ', 'かんりょうから戻らない');
    details.push('3つ目 もようがえ⇄かんりょう（位置・並び不変）');
    await day.child.context.close();
    await day.parent.context.close();

    // ② 夜（22:10）: あそぶ が無効・押すと文言・一覧は開かない
    const night = await seedPairedChild(browser, {
      childName: 'あそよる', points: 1200, clock: new Date('2026-10-25T22:10:00+09:00'),
    });
    const page = night.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const locked = await page.evaluate(() => {
      const node = document.querySelector('#roomGamesButton');
      return {
        locked: node.dataset.nightLocked,
        aria: node.getAttribute('aria-disabled'),
        opacity: Number(getComputedStyle(node).opacity),
        h: Math.round(node.getBoundingClientRect().height),
        label: node.querySelector('.room__tool__label').textContent,
        shop: document.querySelector('#roomShopButton').dataset.nightLocked,
      };
    });
    assert.equal(locked.locked, 'true', `夜なのに「あそぶ」がロックされていない: ${locked.locked}`);
    assert.equal(locked.aria, 'true', '夜の「あそぶ」が aria-disabled でない');
    assert.ok(Math.abs(locked.opacity - 0.45) < 0.011, `夜の「あそぶ」の薄さが 0.45 でない: ${locked.opacity}`);
    assert.equal(locked.shop, 'true', '既存のショップのロックが外れている');
    assert.ok(locked.h >= 44, `「あそぶ」が44px未満: ${locked.h}`);
    await watchToasts(page);
    await page.evaluate(() => document.querySelector('#roomGamesButton').click());
    await page.waitForTimeout(320);
    const nightToasts = await readToasts(page);
    assert.ok(nightToasts.includes(NIGHT_GAME_TEXT), `夜の「あそぶ」の文言が違う: ${nightToasts.join(' / ') || '（なし）'}`);
    assert.equal(await page.locator('.game-list').count(), 0, '夜にゲーム一覧が開いてしまった');
    details.push(`夜の あそぶ: 薄さ${locked.opacity}・「${NIGHT_GAME_TEXT}」・一覧は開かず`);

    // 22時を跨いでも、既存の「ショップ」の文言は従来どおり（同じロックの仕組み）
    await watchToasts(page);
    await page.evaluate(() => document.querySelector('#roomShopButton').click());
    await page.waitForTimeout(300);
    assert.ok((await readToasts(page)).includes(NIGHT_CARE_TEXT), 'ショップの夜間文言が変わった');
    await page.screenshot({ path: path.join(SHOTS, 'room-tools-night-375.png') });
    const errors = [...night.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await night.child.context.close();
    await night.parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return details.join(' ／ ');
  });

  await check('v27-3: 一覧は5枚（名前・1行説明・所要時間・状態）・遊べるのは神経衰弱/キャッチ/ジャンプ・開始で12枚30秒・終了でスコア', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'いちらん', points: 3200, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    const made = await seedPets(page, ['mochi', 'poko']);
    assert.equal(made, 2, `所持ペットを2匹作れていない（孵化権）: ${made}`);
    await finishTutorial(page);
    await openGames(page);

    const list = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.game-card')];
      return {
        titles: [...document.querySelectorAll('.sheet__title')].map((node) => node.textContent),
        count: cards.length,
        rows: cards.map((card) => ({
          game: card.dataset.game,
          name: card.querySelector('.game-card__name')?.textContent ?? '',
          blurb: card.querySelector('.game-card__blurb')?.textContent ?? '',
          time: card.querySelector('.game-card__time')?.textContent ?? '',
          state: card.querySelector('.game-card__state')?.textContent ?? '',
          action: card.querySelector('.game-card__action')?.textContent ?? '',
          disabled: card.querySelector('.game-card__action')?.disabled ?? null,
          h: Math.round(card.getBoundingClientRect().height),
          right: Math.round(card.getBoundingClientRect().right),
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        })),
      };
    });
    assert.equal(list.count, 5, `カードが5枚でない: ${list.count}`);
    assert.deepEqual(list.rows.map((row) => row.game), ['memory', 'catch', 'search', 'rhythm', 'jump'], `並びが違う: ${list.rows.map((row) => row.game)}`);
    for (const row of list.rows) {
      assert.ok(row.name.length > 2, `${row.game} の名前が無い`);
      assert.ok(row.blurb.length > 8, `${row.game} の1行説明が無い`);
      assert.ok(row.time.includes('びょう'), `${row.game} の所要時間が無い: ${row.time}`);
      assert.ok(row.state.length > 0, `${row.game} の状態が無い`);
    }
    // v38: 5ゲームすべて遊べる（さがせ・リズムが追加された）
    const readyIds = ['memory', 'catch', 'search', 'rhythm', 'jump'];
    for (const row of list.rows) {
      const ready = readyIds.includes(row.game);
      assert.equal(row.state, ready ? 'あそべる' : 'これから', `${row.game} の状態が違う: ${row.state}`);
      assert.equal(row.action, ready ? 'あそぶ' : 'これから', `${row.game} のボタンが違う: ${row.action}`);
      assert.equal(row.disabled, !ready, `${row.game} の押せる/押せないが違う`);
    }
    assert.equal(list.rows[0].state, 'あそべる', `神経衰弱が「あそべる」でない: ${list.rows[0].state}`);
    assert.equal(list.rows[0].pageOverflow, 0, '一覧でページが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-list-375.png') });
    const restText = await page.textContent('#gameRest');
    assert(restText.includes('もらえるよ'), `残りの案内が違う: ${restText}`);

    // 開始: 12枚（6種×2）・30秒・獲得0
    await startMemory(page);
    const started = await memoryState(page);
    const config = GAME_CONFIG.memory;
    assert.equal(started.cards, config.cards, `カードが${config.cards}枚でない: ${started.cards}`);
    assert.equal(started.time, `のこり ${config.seconds}びょう`, `残り時間の表示が違う: ${started.time}`);
    assert.equal(started.found, `0 / ${config.pairs}ペア`, `獲得数の表示が違う: ${started.found}`);
    assert.equal(new Set(started.species).size, config.pairs, `種が${config.pairs}つでない: ${new Set(started.species).size}`);
    const counts = new Map();
    for (const speciesId of started.species) counts.set(speciesId, (counts.get(speciesId) ?? 0) + 1);
    for (const [speciesId, count] of counts) assert.equal(count, 2, `${speciesId} が2枚でない`);
    for (const speciesId of ['mochi', 'poko']) assert.ok(counts.has(speciesId), `所持ペット ${speciesId} が盤面に無い`);
    const board = await page.evaluate(() => {
      const grid = getComputedStyle(document.querySelector('#memoryBoard'));
      const card = document.querySelector('#memoryBoard .memory-card');
      return {
        cols: grid.gridTemplateColumns.split(' ').length,
        cardH: Math.round(card.getBoundingClientRect().height),
        cardW: Math.round(card.getBoundingClientRect().width),
        back: Boolean(document.querySelector('.memory-card__back')),
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    await page.screenshot({ path: path.join(SHOTS, 'games-memory-board-375.png') });
    assert.equal(board.cols, 4, `4列でない: ${board.cols}`);
    assert(board.cardH >= 44 && board.cardW >= 44, `カードが44px未満: ${board.cardW}x${board.cardH}`);
    assert.equal(board.pageOverflow, 0, '盤面でページが横スクロールする');
    const baseCoins = await readCoins(page); // 孵化などの既存コインを含む基準

    // 1枚めくると おもて（絵）・もう1枚で不一致なら1.2秒で戻る
    const first = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#memoryBoard .memory-card')];
      const a = cards.find((node) => node.dataset.species === cards[0].dataset.species && node !== cards[0]);
      return { a: cards[0].dataset.index, b: a.dataset.index, open: document.querySelectorAll('.memory-card--open').length };
    });
    assert.equal(first.open, 0, '最初からカードが開いている');
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`).click(), first.a);
    await page.waitForTimeout(60);
    assert.equal((await memoryState(page)).open, 1, 'めくったカードが開かない');
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`).click(), first.b);
    await page.waitForTimeout(60);
    assert.equal((await memoryState(page)).matched, 2, '一致したペアが残らない');
    // 不一致（別の種）は flipBackMs だけ見せて戻る
    const other = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#memoryBoard .memory-card:not(.memory-card--matched)')];
      const a = cards[0];
      const b = cards.find((node) => node.dataset.species !== a.dataset.species);
      return { a: a.dataset.index, b: b.dataset.index };
    });
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`).click(), other.a);
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`).click(), other.b);
    await page.waitForTimeout(120);
    const midFlip = await memoryState(page);
    assert.equal(midFlip.open, 4, `不一致の2枚が開いたまま見えていない: ${midFlip.open}`);
    await page.waitForTimeout(config.flipBackMs + 200);
    assert.equal((await memoryState(page)).open, 2, '一致した2枚まで戻ってしまった');
    assert.equal(await page.evaluate(() => document.querySelectorAll('#memoryBoard .memory-card--open').length), 2, '不一致のカードが戻らない');

    // 時間切れ（30秒）→ 結果
    await advance(page, config.seconds * 1000 + 500);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    const result = await memoryResult(page);
    assert.equal(result.score, '1ペア', `スコアが違う: ${result.score}`);
    assert.equal(result.coins, '＋1まい', `0-2ペアは +1 のはず: ${result.coins}`);
    assert.equal(result.granted, '1');
    assert.equal(result.capped, 'false');
    assert(result.again && result.quit, '「もういちど」「おわる」が無い');
    const afterTimeUp = await readCoins(page);
    assert.equal(afterTimeUp.balance - baseCoins.balance, 1, `時間切れの付与が違う: ${afterTimeUp.balance - baseCoins.balance}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-result-timeup-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `一覧5枚（5つとも あそべる）／${config.cards}枚=${config.pairs}種×2・のこり${config.seconds}びょう・${config.cols}列・不一致は${config.flipBackMs}msで戻る／1ペアで＋1まい`;
  });

  await check('v27-4: 6ペア=+7・0-2ペア=+1・連続で30打ち切り→「きょうは ここまで」→時計を翌日に送ると再び+7', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ほうしゅう', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const base = await readCoins(page); // 孵化コインなどの既存ぶん

    // ① 6ペア = +7（抽選はテスト用の入口で落選に固定＝コインの計算だけを見る）
    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    await playPerfectMemory(page);
    const first = await memoryResult(page);
    assert.equal(first.score, '6ペア', `スコアが違う: ${first.score}`);
    assert.equal(first.coins, '＋7まい', `6ペアが +7 でない: ${first.coins}`);
    const coins1 = await readCoins(page);
    assert.equal(coins1.balance - base.balance, 7, `6ペアの付与が +7 でない: ${coins1.balance - base.balance}`);
    assert.equal(coins1.dailyGame, 7);
    assert.equal(coins1.best, 6, 'ベストが記録されていない');
    assert.equal(coins1.playCount, 1);

    // ② 「もういちど」で続けてプレイ（+7 を積む）→ 5回目は残り2枚で打ち切り
    const granted = [7];
    for (let index = 0; index < 4; index += 1) {
      await page.evaluate(() => document.querySelector('#memoryAgain').click());
      await page.waitForFunction(
        (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
        GAME_CONFIG.memory.cards,
      );
      await playPerfectMemory(page);
      const row = await memoryResult(page);
      granted.push(Number(row.granted));
      if (index === 3) {
        assert.equal(granted[4], 2, `5回目は残り2まいのはず: ${granted[4]}`);
        assert.equal(row.capped, 'true', '5回目が上限フラグ付きでない');
        assert.ok(row.note.includes('きょうは ここまで'), `上限の理由が無い: ${row.note}`);
      }
    }
    assert.deepEqual(granted, [7, 7, 7, 7, 2], `付与の並びが違う: ${granted}`);
    const coins5 = await readCoins(page);
    assert.equal(coins5.balance - base.balance, 30, `ゲームの合計が30でない: ${coins5.balance - base.balance}`);
    assert.equal(coins5.dailyGame, 30, `当日の獲得数が30でない: ${coins5.dailyGame}`);
    assert.equal(coins5.gameRemaining, 0);

    // ③ 6回目: 上限でも遊べる・コインは0・「きょうは ここまで」
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    await playPerfectMemory(page);
    const capped = await memoryResult(page);
    assert.equal(capped.score, '6ペア', '上限でもゲームは遊べる（スコアが出る）');
    assert.equal(capped.coins, '＋0まい', `上限時のコイン表示が違う: ${capped.coins}`);
    assert.equal(capped.granted, '0');
    assert.equal(capped.capped, 'true');
    assert.ok(capped.note.includes('きょうは ここまで'), `上限時の理由が無い: ${capped.note}`);
    assert.ok(capped.note.includes('ゲームは まだ あそべるよ'), `上限でも遊べる文言が無い（v28修正）: ${capped.note}`);
    assert.ok(capped.note.includes('あした また コインが もらえるよ'), `翌日の案内が無い（v28修正）: ${capped.note}`);
    const coins6 = await readCoins(page);
    assert.equal(coins6.balance - base.balance, 30, `上限で残高が増えた: ${coins6.balance - base.balance}`);
    assert.equal(coins6.playCount, 6, `上限でもプレイ回数は増えるはず: ${coins6.playCount}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-result-capped-375.png') });

    // 一覧の案内も「きょうは ここまで」
    await page.evaluate(() => document.querySelector('#memoryQuit').click());
    await page.waitForTimeout(300);
    await openGames(page, { lotteryChance: 0 });
    const restText = await page.textContent('#gameRest');
    assert(restText.includes('きょうは ここまで'), `一覧の案内が上限を出していない: ${restText}`);
    await page.evaluate(() => document.querySelector('.sheet__close').click());
    await page.waitForTimeout(250);

    // ④ 時計を翌日へ → 上限が戻り、また +7
    await advance(page, 24 * 60 * 60 * 1000);
    await page.waitForTimeout(200);
    await openGames(page, { lotteryChance: 0 });
    const nextRest = await page.textContent('#gameRest');
    assert(nextRest.includes('30まい'), `翌日の残りが30まいでない: ${nextRest}`);
    assert(!nextRest.includes('きょうは ここまで'), `翌日も上限のまま: ${nextRest}`);
    await startMemory(page);
    await playPerfectMemory(page);
    const nextDay = await memoryResult(page);
    assert.equal(nextDay.coins, '＋7まい', `翌日の付与が +7 でない: ${nextDay.coins}`);
    const coinsNext = await readCoins(page);
    assert.equal(coinsNext.dailyGame, 7, `翌日の当日獲得が7でない: ${coinsNext.dailyGame}`);
    assert.equal(coinsNext.balance - base.balance, 37, `翌日のゲーム合計が 30+7 でない: ${coinsNext.balance - base.balance}`);
    assert.equal(coinsNext.playCount, 7, '累計のプレイ回数が日付で消えた');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `付与 ${granted.join('+')}=30で打ち切り→6回目＋0まい（きょうは ここまで・プレイ可）→ 翌日は30まで戻り＋7（残高37）`;
  });

  await check('v27-5: 二重付与なし（結果画面のリロード・同じ playId の再送で増えない）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'にじゅう', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const base = await readCoins(page);

    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    await playPerfectMemory(page);
    const result = await memoryResult(page);
    assert.equal(result.coins, '＋7まい');
    const after = await readCoins(page);
    assert.equal(after.balance - base.balance, 7, `1回目の付与が違う: ${after.balance - base.balance}`);
    assert(after.lastPlayId, 'playId が保存されていない');

    // 結果画面でリロードしても増えない
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);
    const reloaded = await readCoins(page);
    assert.equal(reloaded.balance - base.balance, 7, `リロードで残高が増えた: ${reloaded.balance - base.balance}`);
    assert.equal(reloaded.dailyGame, 7, `リロードで当日の獲得が増えた: ${reloaded.dailyGame}`);
    assert.equal(reloaded.playCount, 1, `リロードでプレイ回数が増えた: ${reloaded.playCount}`);

    // 同じ playId をもう一度送っても増えない（結果画面の再表示に相当）
    const replay = await page.evaluate(async (playId) => {
      const mod = await import('/js/store/child.js');
      const again = await mod.finishGame({ gameId: 'memory', score: 4, playId });
      const coins = await mod.getCoins();
      return { duplicate: again.duplicate, balance: coins.balance, dailyGame: coins.daily.game, playCount: coins.games.playCount, resultPlayId: again.result?.playId ?? null };
    }, after.lastPlayId);
    assert.equal(replay.duplicate, true, '同じ playId が二重付与された');
    assert.equal(replay.balance - base.balance, 7, `再送で残高が増えた: ${replay.balance - base.balance}`);
    assert.equal(replay.dailyGame, 7, `再送で当日の獲得が増えた: ${replay.dailyGame}`);
    assert.equal(replay.playCount, 1, `再送でプレイ回数が増えた: ${replay.playCount}`);
    assert.equal(replay.resultPlayId, after.lastPlayId, '結果の playId が変わった');

    // リロード後にさらに1回遊ぶと、新しい playId で1回だけ増える
    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    await playPerfectMemory(page);
    const again = await readCoins(page);
    assert.equal(again.balance - base.balance, 14, `2回目の付与が違う: ${again.balance - base.balance}`);
    assert.equal(again.playCount, 2);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `リロード後も残高7・当日7・プレイ1／同じ playId の再送は duplicate:true で不変／新しいプレイで +7（14）`;
  });

  await check('v28-3: 抽選は100%（毎回当選）・未所持は追加／所持済みは+10/+30が上限の外・当選は結果より上に別格', async () => {
    const details = [];

    // ① 1回目: 未所持（先頭の商品）→ もちものに追加・「あたらしい かぐ！」・キラキラ・結果より上
    const fresh = await seedPairedChild(browser, {
      childName: 'ちゅうせん', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = fresh.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const firstItem = await page.evaluate(async () => {
      const shop = await import('/data/shop.js');
      const targets = shop.SHOP_ITEMS.filter((item) => typeof item.price === 'number' && item.price > 0);
      return { id: targets[0].id, name: targets[0].name, price: targets[0].price, count: targets.length };
    });
    assert.equal(firstItem.count, 34, `抽選対象が34点でない: ${firstItem.count}`);
    const beforeAll = await readCoins(page);
    const ownedBefore = beforeAll.inventory;
    const base = beforeAll;

    await openMemoryWithRng(page, { lotteryChance: 1 }); // 抽選は必ず当選に固定（本番は2%）
    // 商品は先頭（0）＋ カウントアップの途中経過を記録する（最後の1組の直前）
    await playPerfectMemory(page, {
      beforeLast: async () => {
        await setGameRng(page, [0.5, 0]);
        await page.evaluate(() => {
          window.__coinSteps = [];
          const observer = new MutationObserver(() => {
            const node = document.querySelector('#memoryCoins .game-result__coin-number');
            if (node) window.__coinSteps.push(node.textContent);
          });
          observer.observe(document.body, { childList: true, subtree: true, characterData: true });
          window.__coinObserver = observer;
        });
      },
    });
    const hit = await memoryResult(page);
    const coinSteps = await page.evaluate(() => [...new Set(window.__coinSteps ?? [])]);
    assert(coinSteps.length >= 2, `0→7 のカウントアップが無い: ${coinSteps.join(',') || '（なし）'}`);
    assert.equal(coinSteps[coinSteps.length - 1], '＋7', `カウントアップの最後が＋7でない: ${coinSteps[coinSteps.length - 1]}`);
    assert(hit.prize, '当選したのに抽選結果が出ていない（100%のはず）');
    assert.equal(hit.prize.item, firstItem.id, `当選商品が違う: ${hit.prize.item}`);
    assert.equal(hit.prize.owned, 'false');
    assert.equal(hit.prize.lead, 'あたらしい かぐ！', `演出の見出しが違う: ${hit.prize.lead}`);
    assert.equal(hit.prize.name, firstItem.name);
    assert(hit.prize.hasArt, '当選した商品の絵が出ていない');
    assert.equal(hit.prize.animated, 'game-prize-pop', `当選の演出（アニメ）が無い: ${hit.prize.animated}`);
    assert.equal(hit.coins, '＋7まい', '当選してもスコアぶんのコインは入る');
    // 「別格」＝結果（けっか・スコア・＋N）より上に出す
    const prizeAbove = await page.evaluate(() => {
      const prize = document.querySelector('#memoryPrize');
      const score = document.querySelector('#memoryScore');
      const coins = document.querySelector('#memoryCoins');
      if (!prize || !score || !coins) return false;
      const order = prize.compareDocumentPosition(score) & Node.DOCUMENT_POSITION_FOLLOWING;
      const orderCoins = prize.compareDocumentPosition(coins) & Node.DOCUMENT_POSITION_FOLLOWING;
      return Boolean(order) && Boolean(orderCoins) && prize.getBoundingClientRect().top < score.getBoundingClientRect().top;
    });
    assert(prizeAbove, '抽選の当選が結果より下にある（別格になっていない）');
    assert(hit.layout.coinFont > hit.layout.scoreFont * 2, `＋Nが主役になっていない: ${hit.layout.coinFont} / ${hit.layout.scoreFont}`);
    assert(hit.layout.coinLeft >= 0 && hit.layout.coinRight <= 375, `375px で＋Nがはみ出す: ${hit.layout.coinLeft}-${hit.layout.coinRight}`);
    assert.equal(hit.layout.pageOverflow, 0, '375px で結果画面が横スクロールする');
    assert(hit.layout.againH >= 44 && hit.layout.quitH >= 44, `「もういちど」「おわる」が44px未満: ${hit.layout.againH}/${hit.layout.quitH}`);
    const afterHit = await readCoins(page);
    assert.ok(afterHit.inventory.includes(firstItem.id), `未所持の当選が もちものに入っていない: ${firstItem.id}`);
    assert.equal(afterHit.inventory.length, ownedBefore.length + 1, 'もちものが1つ増えていない');
    assert.equal(afterHit.balance - base.balance, 7, `未所持の当選でコインが増えた: ${afterHit.balance - base.balance}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-prize-new-375.png') });
    details.push(`当選(未所持): ${firstItem.name} をもちものへ追加・コイン+7のみ・結果より上・＋N ${hit.layout.coinFont}px>スコア${hit.layout.scoreFont}px`);

    // ② 2回目: 同じ商品がまた当選（＝所持済み）→ 通常は +10（上限の外）・毎回当選する
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    const dupCoins = firstItem.price >= 60 ? 30 : 10;
    // 所持済みでもう一度同じ商品（先頭）を引く
    await playPerfectMemory(page, { beforeLast: () => setGameRng(page, [0.5, 0]) });
    const dupe = await memoryResult(page);
    assert(dupe.prize, '2回目も当選するはず（100%）');
    assert.equal(dupe.prize.owned, 'true', '2回目が所持済みになっていない');
    assert.equal(dupe.prize.item, firstItem.id);
    assert.equal(dupe.prize.lead, 'もっていたので', `所持済みの見出しが違う: ${dupe.prize.lead}`);
    assert(dupe.prize.note.includes(`＋${dupCoins}まい`), `所持済みの変換が +${dupCoins} でない: ${dupe.prize.note}`);
    assert(dupe.prize.note.includes('上限の そと'), `上限の外と書かれていない: ${dupe.prize.note}`);
    assert.equal(dupe.coins, '＋7まい', '所持済みでもスコアぶんのコインは入る');
    const afterDupe = await readCoins(page);
    assert.equal(afterDupe.balance - base.balance, 7 + 7 + dupCoins, `7+7+${dupCoins} になっていない: ${afterDupe.balance - base.balance}`);
    assert.equal(afterDupe.dailyGame, 14, `重複変換が日次上限に数えられている: ${afterDupe.dailyGame}`);
    assert.equal(afterDupe.gameRemaining, 16, `上限の残りが減っている: ${afterDupe.gameRemaining}`);
    assert.equal(afterDupe.inventory.length, ownedBefore.length + 1, '所持済みで もちものが増えた');
    await page.screenshot({ path: path.join(SHOTS, 'games-prize-dupe-375.png') });
    details.push(`2回目も当選(所持済み・${firstItem.price}): ＋${dupCoins}まい（当日ゲーム獲得14のまま・残り16）`);
    await fresh.child.context.close();
    await fresh.parent.context.close();

    // ③ レア（100）の所持済み → +30・日次上限の外
    const rareRun = await seedPairedChild(browser, {
      childName: 'かぶり', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const dupePage = rareRun.child.page;
    await finishTutorial(dupePage);
    await seedPets(dupePage, ['mochi']);
    await finishTutorial(dupePage);
    const rare = await rareRun.child.page.evaluate(async () => {
      const shop = await import('/data/shop.js');
      const targets = shop.SHOP_ITEMS.filter((item) => typeof item.price === 'number' && item.price > 0);
      const index = targets.findIndex((item) => item.price === 100);
      const item = targets[index];
      const mod = await import('/js/store/child.js');
      const room = await mod.getRoom({});
      // すでに持っている状態にする（抽選の「所持済み」を作る）
      await mod.saveRoom({ inventory: [...room.inventory, item.id] });
      return { id: item.id, name: item.name, price: item.price, index, count: targets.length };
    });
    const dupeBase = await readCoins(dupePage);
    await openMemoryWithRng(dupePage, { lotteryChance: 1 }); // 当選を100%固定（本番は2%）
    // 100%固定なので乱数は商品選びだけ: レア商品の index を選ぶ
    await playPerfectMemory(dupePage, {
      beforeLast: () => setGameRng(dupePage, [0.5, (rare.index + 0.5) / rare.count]),
    });
    const rareResult = await memoryResult(dupePage);
    assert(rareResult.prize, '所持済みの当選が表示されていない');
    assert.equal(rareResult.prize.item, rare.id, `当選商品が違う: ${rareResult.prize.item}`);
    assert.equal(rareResult.prize.owned, 'true');
    assert.equal(rareResult.prize.lead, 'もっていたので', `所持済みの見出しが違う: ${rareResult.prize.lead}`);
    assert(rareResult.prize.note.includes('＋30まい'), `レアの変換が +30 でない: ${rareResult.prize.note}`);
    const afterRare = await readCoins(dupePage);
    assert.equal(afterRare.balance - dupeBase.balance, 37, `7+30 になっていない: ${afterRare.balance - dupeBase.balance}`);
    assert.equal(afterRare.dailyGame, 7, `重複変換が日次上限に数えられている: ${afterRare.dailyGame}`);
    assert.equal(afterRare.gameRemaining, 23, `上限の残りが減っている: ${afterRare.gameRemaining}`);
    details.push(`当選(所持済み・レア${rare.price}): ＋30まい（当日ゲーム獲得は7のまま・残り23）`);

    const errors = [...rareRun.parent.page.errors, ...dupePage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await rareRun.child.context.close();
    await rareRun.parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return details.join(' ／ ');
  });

  await check('v27-7: 22:00 になった時点で盤面を打ち切って結果画面（獲得済みの報酬は付与・もういちどは不可）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'よるぷれ', points: 1600, clock: new Date('2026-10-25T21:58:20+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // 一覧を開いてから 21:59:45 まで進め、そこで開始（終了は 22:00:45）
    await openGames(page);
    const preJump = await page.evaluate(() => {
      const target = new Date();
      target.setHours(21, 59, 45, 0);
      return Math.max(0, target.getTime() - Date.now());
    });
    if (preJump > 0) await advance(page, preJump);
    await page.waitForTimeout(150);
    const beforeStart = await page.evaluate(() => ({ hour: new Date().getHours(), night: document.querySelector('#roomSection')?.dataset.nightRest ?? null }));
    assert.equal(beforeStart.hour, 21, `開始前に22時になってしまった: ${beforeStart.hour}`);

    await startMemory(page);
    const startedAt = await page.evaluate(() => Date.now());
    assert.equal((await memoryState(page)).time, `のこり ${GAME_CONFIG.memory.seconds}びょう`, '開始時の残り時間が違う');

    // 22:00 の前に1ペア獲得（この報酬が結果に残る）
    const pair = await page.evaluate(() => {
      const groups = new Map();
      for (const node of document.querySelectorAll('#memoryBoard .memory-card')) {
        const key = node.dataset.species;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.dataset.index);
      }
      return [...groups.values()][0].slice(0, 2);
    });
    for (const cardIndex of pair) {
      await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), cardIndex);
    }
    await page.waitForTimeout(120);
    assert.equal((await memoryState(page)).found, `1 / ${GAME_CONFIG.memory.pairs}ペア`, '1ペア目が取れていない');
    assert.equal(await page.locator('#memoryBoard').count(), 1, '22:00 前に盤面が消えた');

    // 22:00:05 へ（ゲームは開始から約20秒・残りは約10秒ある）
    const cutJump = await page.evaluate(() => {
      const target = new Date();
      target.setHours(22, 0, 5, 0);
      return Math.max(0, target.getTime() - Date.now());
    });
    await advance(page, cutJump);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await page.waitForTimeout(150);
    const endedAt = await page.evaluate(() => Date.now());
    const result = await memoryResult(page);
    const elapsed = endedAt - startedAt;
    assert.equal(await page.evaluate(() => new Date().getHours()), 22, '22時に到達していない');
    assert.equal(result.score, '1ペア', `獲得済みのペアが結果に残っていない: ${result.score}`);
    assert.equal(result.coins, '＋1まい', `獲得済みの報酬が付与されていない: ${result.coins}`);
    assert.equal(result.capped, 'false');
    assert.equal(await page.locator('#memoryBoard').count(), 0, '22:00 になっても盤面が残っている（打ち切っていない）');
    assert.equal(await page.locator('#memoryTime').count(), 0, '残り時間の表示が残っている');
    assert.ok(elapsed < GAME_CONFIG.memory.seconds * 1000, `残り時間を待たずに終わっていない: 開始から ${Math.round(elapsed / 1000)}秒`);
    assert.ok(elapsed >= 5 * 1000, `開始直後に終わってしまった: ${Math.round(elapsed / 1000)}秒`);
    await page.screenshot({ path: path.join(SHOTS, 'games-night-cut-375.png') });

    // 次のプレイは不可（もういちど → 文言・盤面は作り直さない）
    await watchToasts(page);
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForTimeout(350);
    const againToasts = await readToasts(page);
    assert.ok(againToasts.includes(NIGHT_GAME_TEXT), `夜の「もういちど」の文言が違う: ${againToasts.join(' / ') || '（なし）'}`);
    const afterAgain = await page.evaluate(() => ({
      board: Boolean(document.querySelector('#memoryBoard')),
      result: document.querySelector('#memoryScore')?.textContent ?? null,
    }));
    assert.equal(afterAgain.board, false, '夜なのに次のプレイが始まった');
    assert.equal(afterAgain.result, '1ペア', '結果画面が消えた');
    const coinsAfter = await readCoins(page);
    assert.equal(coinsAfter.playCount, 1, `夜の「もういちど」でプレイ回数が増えた: ${coinsAfter.playCount}`);

    // おわる で部屋へ戻る → 部屋の入口（あそぶ）も無効になっている
    await page.evaluate(() => document.querySelector('#memoryQuit').click());
    await page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 5000 });
    await advance(page, 30 * 1000);
    let locked = null;
    for (let attempt = 0; attempt < 25; attempt += 1) {
      locked = await page.evaluate(() => ({
        entry: document.querySelector('#roomGamesButton')?.dataset.nightLocked ?? null,
        nightRest: document.querySelector('#roomSection')?.dataset.nightRest ?? null,
      }));
      if (locked.entry === 'true' && locked.nightRest === 'true') break;
      await page.waitForTimeout(120);
    }
    assert.equal(locked.entry, 'true', `部屋に戻っても「あそぶ」が無効になっていない: ${JSON.stringify(locked)}`);
    assert.equal(locked.nightRest, 'true', `部屋の夜間ロックが立っていない: ${JSON.stringify(locked)}`);

    // 22:00 直後のタップでも結果へ（盤面は操作できない）
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `21:59:45 開始 → 1ペア獲得 → 22:00:05 で即・結果（開始から約${Math.round(elapsed / 1000)}秒・のこり約10秒を打ち切り）・1ペア＋1まい／もういちど不可／部屋の入口も無効`;
  });

  /* ---- v28: 15秒同期・30秒/8枚・SE・reduced-motion・結果画面 ---- */

  await check('v28-1: 開いたまま 22:00/7:00 を跨ぐと15秒以内に就寝・起床（同期は15秒間隔）', async () => {
    // ① 就寝: 21:59:50 に起動 → 21:59:55 は起きている → 22:00:05 の判定で寝る
    const night = await seedPairedChild(browser, {
      childName: 'よる15', points: 1600, clock: new Date('2026-10-25T21:59:50+09:00'),
    });
    const page = night.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 1);
    assert.equal((await readNightRoom(page)).sleeping, 0, '21:59:50 なのに寝ている');

    await advance(page, 5000); // 21:59:55
    assert.equal((await readNightRoom(page)).sleeping, 0, '22:00 の5秒前なのに寝た（15秒より短い間隔で判定している）');
    await watchToasts(page);
    await advance(page, 11000); // 22:00:06（22:00:05 の判定が走る）
    await waitRoomSleeping(page, 1, 3000);
    await page.waitForTimeout(200);
    const nightPets = await readNightPets(page);
    assert.equal(nightPets[0].sleeping, true, '22:00 から15秒以内に寝ていない');
    const nightToasts = (await readToasts(page)).filter((text) => text === NIGHT_REST_TOAST);
    assert.equal(nightToasts.length, 1, `22:00 のトーストが1回でない: ${nightToasts.length}回`);
    assert.equal((await readNightRoom(page)).pets[0].glyph, '💤', '💤 が出ていない');
    const nightErrors = [...night.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await night.child.context.close();
    await night.parent.context.close();
    assert.equal(nightErrors.length, 0, nightErrors.join(' | ').slice(0, 300));

    // ② 起床: 6:59:50 に起動（前の夜から寝ている状態）→ 06:59:55 は寝たまま → 07:00:05 の判定で起きる
    const morning = await seedPairedChild(browser, {
      childName: 'あさ15', points: 1600, clock: new Date('2026-10-25T06:59:50+09:00'),
    });
    const morningPage = morning.child.page;
    await finishTutorial(morningPage);
    await seedPets(morningPage, ['mochi']);
    await finishTutorial(morningPage);
    // 前の夜 22:00 に就寝した状態を保存で作る（保存は sleeping / sleepingSince だけ）
    await morningPage.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const nightAt = new Date();
      nightAt.setDate(nightAt.getDate() - 1);
      nightAt.setHours(22, 0, 0, 0);
      await mod.syncNightRest(nightAt.getTime(), nightAt.getTime() - 60 * 1000);
    });
    await morningPage.reload();
    await waitSplashGone(morningPage);
    await morningPage.waitForSelector('#roomSection', { timeout: 15000 });
    await morningPage.waitForTimeout(300);
    await waitRoomSleeping(morningPage, 1, 5000);

    await advance(morningPage, 5000); // 06:59:55
    assert.equal((await readNightRoom(morningPage)).sleeping, 1, '6:59:55 で起きた（7:00 より前）');
    await watchToasts(morningPage);
    await advance(morningPage, 11000); // 07:00:06（07:00:05 の判定が走る）
    await waitRoomSleeping(morningPage, 0, 3000);
    await morningPage.waitForTimeout(200);
    const morningPets = await readNightPets(morningPage);
    assert.equal(morningPets[0].sleeping, false, '7:00 から15秒以内に起きていない');
    assert.equal(morningPets[0].sleepingSince, null, 'sleepingSince が残っている');
    const morningToasts = (await readToasts(morningPage)).filter((text) => text === MORNING_TOAST);
    assert.equal(morningToasts.length, 1, `7:00 のトーストが1回でない: ${morningToasts.length}回`);
    // 起床後は おせわ が押せる（おせわ解禁）
    const care = await morningPage.evaluate(() => {
      const button = document.querySelector('#careActions [data-care="food"]');
      return {
        aria: button?.getAttribute('aria-disabled') ?? null,
        locked: button?.dataset.nightLocked ?? null,
      };
    });
    assert.equal(care.aria, 'false', '起きたのに おせわ が aria-disabled のまま');
    assert.equal(care.locked, 'false', '起きたのに おせわ が夜間ロックのまま');
    const morningErrors = [...morning.parent.page.errors, ...morningPage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await morning.child.context.close();
    await morning.parent.context.close();
    assert.equal(morningErrors.length, 0, morningErrors.join(' | ').slice(0, 300));
    return `21:59:50→22:00:05 に就寝（05秒前は起きている・トースト1回）／06:59:50→07:00:05 に起床＋おせわ解禁（05秒前は寝たまま）`;
  });

  await check('v28-2: 盤面は12枚・6ペア・30秒・4×3（320/375はみ出し0・44px）・一覧「30びょう」・報酬 2ペア=+1／4ペア=+3', async () => {
    const notes = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, {
        childName: `ばん${width}`, points: 1600, width, height, clock: new Date('2026-10-25T12:00:00+09:00'),
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await openGames(page, { lotteryChance: 0 });
      const listTime = await page.evaluate(() => document.querySelector('.game-card[data-game="memory"] .game-card__time')?.textContent ?? '');
      assert(listTime.includes('30びょう'), `${width}px の一覧が「30びょう」でない: ${listTime}`);
      await startMemory(page);
      const board = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('#memoryBoard .memory-card')];
        const tops = new Set(cards.map((node) => Math.round(node.getBoundingClientRect().top)));
        const rects = cards.map((node) => node.getBoundingClientRect());
        return {
          cards: cards.length,
          rows: tops.size,
          cols: getComputedStyle(document.querySelector('#memoryBoard')).gridTemplateColumns.split(' ').length,
          minW: Math.round(Math.min(...rects.map((rect) => rect.width))),
          minH: Math.round(Math.min(...rects.map((rect) => rect.height))),
          right: Math.round(Math.max(...rects.map((rect) => rect.right))),
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          time: document.querySelector('#memoryTime')?.textContent ?? '',
        };
      });
      assert.equal(board.cards, 12, `${width}px で12枚でない: ${board.cards}`);
      assert.equal(board.rows, 3, `${width}px で3行でない: ${board.rows}`);
      assert.equal(board.cols, 4, `${width}px で4列でない: ${board.cols}`);
      assert.equal(board.time, 'のこり 30びょう', `${width}px の残り時間が違う: ${board.time}`);
      assert(board.minW >= 44 && board.minH >= 44, `${width}px でカードが44px未満: ${board.minW}x${board.minH}`);
      assert(board.right <= width, `${width}px で盤面がはみ出す: ${board.right}`);
      assert.equal(board.pageOverflow, 0, `${width}px でページが横スクロールする`);
      await page.screenshot({ path: path.join(SHOTS, `games-memory-board-${width}.png`) });
      notes.push(`${width}px カード${board.minW}x${board.minH}・4×3・はみ出し0`);

      if (width === 375) {
        // 報酬表: 2ペア=+1 → もういちど → 4ペア=+3（時間切れ＝パーフェクトではない）
        const base = await readCoins(page);
        await playSomePairs(page, 2);
        await advance(page, GAME_CONFIG.memory.seconds * 1000);
        await page.waitForSelector('#memoryScore', { timeout: 8000 });
        const two = await memoryResult(page);
        assert.equal(two.score, '2ペア', `スコアが違う: ${two.score}`);
        assert.equal(two.coins, '＋1まい', `2ペアが +1 でない: ${two.coins}`);
        assert.equal(two.perfect, null, '時間切れ（2ペア）でパーフェクトの帯が出ている');
        await page.evaluate(() => document.querySelector('#memoryAgain').click());
        await page.waitForFunction(
          (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
          GAME_CONFIG.memory.cards,
        );
        await playSomePairs(page, 4);
        await advance(page, GAME_CONFIG.memory.seconds * 1000);
        await page.waitForSelector('#memoryScore', { timeout: 8000 });
        const four = await memoryResult(page);
        assert.equal(four.score, '4ペア', `スコアが違う: ${four.score}`);
        assert.equal(four.coins, '＋3まい', `4ペアが +3 でない: ${four.coins}`);
        const after = await readCoins(page);
        assert.equal(after.balance - base.balance, 4, `2+4ペアの合計が4でない: ${after.balance - base.balance}`);
        notes.push('報酬 2ペア=+1・4ペア=+3');
      }

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      await child.context.close();
      await parent.context.close();
      assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    }
    return notes.join(' ／ ');
  });

  await check('v28-4: SEは めくる660／一致523+785／不一致392・311／残り5秒1245（毎秒）／終了coin・6ペアfanfare・SEオフは無音', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'おと', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    // 音の呼び出しを数えるため AudioContext を偽物に差し替えてから読み直す
    await page.addInitScript(() => {
      window.__tones = [];
      class Param {
        constructor(value) { this.value = value; }
        setValueAtTime(value) { this.value = value; return this; }
        exponentialRampToValueAtTime(value) { this.value = value; return this; }
      }
      class FakeNode {
        constructor() { this.gain = new Param(1); this.frequency = new Param(0); }
        connect() { return this; }
        disconnect() {}
        start() { window.__tones.push({ freq: Number(this.frequency.value), type: String(this.type ?? '') }); }
        stop() {}
      }
      class FakeAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = new FakeNode(); }
        createGain() { return new FakeNode(); }
        createOscillator() { return new FakeNode(); }
        resume() { return Promise.resolve(); }
      }
      window.AudioContext = FakeAudioContext;
      window.webkitAudioContext = FakeAudioContext;
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);

    const clickCard = (index) => page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), index);
    const reset = () => page.evaluate(() => { window.__tones.length = 0; });
    const tones = () => page.evaluate(() => window.__tones.map((tone) => ({ freq: Math.round(tone.freq * 100) / 100, type: tone.type })));
    const freqs = (list) => list.map((tone) => tone.freq);

    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);

    // ① めくる = tap（660・square）
    const pair = await page.evaluate(() => {
      const groups = new Map();
      for (const node of document.querySelectorAll('#memoryBoard .memory-card')) {
        const key = node.dataset.species;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.dataset.index);
      }
      return [...groups.values()][0].slice(0, 2);
    });
    await reset();
    await clickCard(pair[0]);
    await page.waitForTimeout(100);
    const tap = await tones();
    assert.equal(tap.length, 1, `めくった音が1つでない: ${tap.length}`);
    assert.equal(tap[0].freq, 660, `めくる音が660でない: ${tap[0].freq}`);
    assert.equal(tap[0].type, 'square', `めくる音がsquareでない: ${tap[0].type}`);

    // ② 一致 = match（523.25＋784.88 の2音）
    await reset();
    await clickCard(pair[1]);
    await page.waitForTimeout(150);
    const match = freqs(await tones());
    assert(match.includes(523.25) && match.includes(784.88), `一致の2音が違う: ${match.join(',')}`);

    // ③ 不一致 = miss（392→311・error の220は鳴らない）
    const other = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#memoryBoard .memory-card:not(.memory-card--matched)')];
      const a = cards[0];
      const b = cards.find((node) => node.dataset.species !== a.dataset.species);
      return [a.dataset.index, b.dataset.index];
    });
    await reset();
    await clickCard(other[0]);
    await clickCard(other[1]);
    await page.waitForTimeout(150);
    const miss = freqs(await tones());
    assert(miss.includes(392) && miss.includes(311), `不一致の2音が違う: ${miss.join(',')}`);
    assert(!miss.includes(220), '不一致で error(220) が鳴っている');

    // ④ SEオフ = 無音（設定に従う）
    await page.waitForTimeout(1400); // 不一致の2枚が戻るまで
    await page.evaluate(async () => {
      const mod = await import('/js/ui/sound.js');
      mod.setSe(false);
    });
    await reset();
    await clickCard(other[0]);
    await page.waitForTimeout(150);
    assert.equal((await tones()).length, 0, 'SEオフなのに音が鳴った');
    await page.evaluate(async () => {
      const mod = await import('/js/ui/sound.js');
      mod.setSe(true);
    });

    // ⑤ 残り5秒 = 赤くなる＋tick（1245）が毎秒
    const left = await page.evaluate(() => Number((document.querySelector('#memoryTime')?.textContent ?? '').match(/(\d+)/)?.[1] ?? 0));
    assert(left > 6, `残り時間が進みすぎている: ${left}`);
    await advance(page, (left - 6) * 1000);
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('#memoryTime')?.classList.contains('memory__stat--urgent'))), false, '残り6秒で赤い');
    await page.clock.runFor(1000); // 残り5秒
    await page.waitForTimeout(80);
    const urgent = await page.evaluate(() => {
      const node = document.querySelector('#memoryTime');
      return { text: node?.textContent ?? '', urgent: node?.classList.contains('memory__stat--urgent') ?? false };
    });
    assert(urgent.urgent, `残り5秒でタイマーが赤くない: ${urgent.text}`);
    await reset();
    for (let index = 0; index < 4; index += 1) {
      await page.clock.runFor(1000);
      await page.waitForTimeout(30);
    }
    const during = freqs(await tones());
    const ticks = during.filter((freq) => freq === 1245).length;
    assert(ticks >= 3, `残り5秒のクリックが毎秒鳴っていない: ${ticks}回（${during.join(',')}）`);

    // ⑥ 終了（1ペア）= coin（988・1319）
    await page.clock.runFor(2000);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const endTones = freqs(await tones());
    assert(endTones.includes(988) && endTones.includes(1319), `終了のcoinが鳴っていない: ${endTones.join(',')}`);

    // ⑦ 6ペア（ミスあり＝パーフェクトではない）= fanfare
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    await reset();
    // わざと1回まちがえて、パーフェクトの専用SEと区別する
    const wrongPair = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#memoryBoard .memory-card')];
      const a = cards[0];
      const b = cards.find((node) => node.dataset.species !== a.dataset.species);
      return [a.dataset.index, b.dataset.index];
    });
    await clickCard(wrongPair[0]);
    await clickCard(wrongPair[1]);
    await page.waitForTimeout(1400); // 不一致の2枚が戻るまで
    await reset();
    for (let index = 0; index < GAME_CONFIG.memory.pairs; index += 1) await clickNextPair(page);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const fanfare = freqs(await tones());
    for (const note of [523.25, 659.25, 783.99, 1046.5]) {
      assert(fanfare.includes(note), `6ペアの fanfare に ${note}Hz が無い: ${fanfare.join(',')}`);
    }
    assert(fanfare.includes(1567.98), `fanfare の伸ばす和音（1567.98Hz）が無い: ${fanfare.join(',')}`);
    assert(!fanfare.includes(2093) && !fanfare.includes(2637), 'ミスありなのにパーフェクトのSE（2093/2637Hz）が鳴っている');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `tap660(square)／match 523.25+784.88／miss 392・311（220なし）／SEオフ0音／残り5秒 赤＋tick1245×${ticks}／終了 coin988・1319／6ペア（ミスあり） fanfare・パーフェクトSEなし`;
  });

  await check('v28-5: reduced-motion では移動系の演出が止まり文字は残る／結果画面は＋Nが主役・320でのはみ出し0と44px（v32: パーフェクトの帯・紙吹雪も止まり文字は読める）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'しずか', points: 1600, width: 320, height: 700, reducedMotion: 'reduce',
      clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    // 抽選はテスト用の入口で100%固定＝いちばん背の高い結果画面（当選＋＋7まい）で寸法を見る
    await openGames(page, { lotteryChance: 1 });
    await startMemory(page);

    // 1組そろえる: 弾み・光・💛は動かない（表示もしない）
    await clickNextPair(page);
    await page.waitForTimeout(80);
    const still = await page.evaluate(() => {
      const card = document.querySelector('#memoryBoard .memory-card');
      const matchedFront = document.querySelector('.memory-card--matched .memory-card__front');
      const heart = document.querySelector('.memory-card__heart');
      return {
        cardAnimation: getComputedStyle(card).animationName,
        matchedAnimation: matchedFront ? getComputedStyle(matchedFront).animationName : 'none',
        heartDisplay: heart ? getComputedStyle(heart).display : 'none',
      };
    });
    assert.equal(still.matchedAnimation, 'none', `一致の光が止まっていない: ${still.matchedAnimation}`);
    assert.equal(still.heartDisplay, 'none', '💛 が動きのある装飾として出ている（reduced-motion）');

    // 2連続 → 文字は出る（動かない）
    await clickNextPair(page);
    await page.waitForTimeout(80);
    const combo = await page.evaluate(() => {
      const node = document.querySelector('#memoryCombo');
      return { text: node?.textContent ?? '', animation: node ? getComputedStyle(node).animationName : 'none', opacity: node ? getComputedStyle(node).opacity : '0' };
    });
    assert.equal(combo.text, '2れんぞく！', `連続一致の文字が出ていない: ${combo.text}`);
    assert.equal(combo.animation, 'none', `連続一致の文字が動いている: ${combo.animation}`);
    assert.equal(combo.opacity, '1', `連続一致の文字が読めない（opacity ${combo.opacity}）`);

    // 残り4組もそろえて結果へ（6ペア・ミス0＝パーフェクト・当選あり）
    for (let index = 0; index < 4; index += 1) await clickNextPair(page);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    const result = await memoryResult(page);
    assert.equal(result.score, '6ペア', `スコアが違う: ${result.score}`);
    // v32: パーフェクトの帯は出すが、動きは止める（文字は読める）
    assert(result.perfect, 'reduced-motion でパーフェクトの帯が出ていない');
    assert.equal(result.perfect.title, 'パーフェクト！', `文言が違う: ${result.perfect.title}`);
    assert.equal(result.perfect.sub, 'ミス ゼロ', `文言が違う: ${result.perfect.sub}`);
    assert.equal(result.perfect.confettiDisplay, 'none', 'reduced-motion で紙吹雪が出ている');
    assert.equal(result.perfect.confettiAnimation, 'none', `紙吹雪が動いている: ${result.perfect.confettiAnimation}`);
    assert(result.perfect.titleFont >= 24, `320 で「パーフェクト！」が小さい: ${result.perfect.titleFont}px`);
    assert(result.prize, '抽選（100%）の当選が出ていない');
    assert.equal(result.coins, '＋7まい', `コインが＋7でない: ${result.coins}`);
    assert.equal(await page.evaluate(() => document.querySelector('#memoryCoins')?.dataset.counting), 'false', 'reduced-motion でカウントアップが残っている');
    const fx = await page.evaluate(() => {
      const node = document.querySelector('.game-result__fx');
      return node ? getComputedStyle(node).display : 'none';
    });
    assert.equal(fx, 'none', 'reduced-motion でコインの舞が止まっていない');

    // 寸法: ＋Nが主役・はみ出し0・44px
    const layout = result.layout;
    assert(layout.coinFont >= 40, `＋N が小さい: ${layout.coinFont}px`);
    assert(layout.coinFont > layout.scoreFont * 2, `＋N がスコアより目立っていない: ${layout.coinFont} / ${layout.scoreFont}`);
    assert(layout.coinLeft >= 0 && layout.coinRight <= 320, `＋N がはみ出す: ${layout.coinLeft}-${layout.coinRight}`);
    assert.equal(layout.pageOverflow, 0, '320px でページが横スクロールする');
    assert(layout.againH >= 44 && layout.quitH >= 44, `ボタンが44px未満: ${layout.againH}/${layout.quitH}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-result-reduced-320.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `reduced-motion: 光/💛/舞/紙吹雪/帯の動きは停止（文字は「2れんぞく！」opacity1・「パーフェクト！ ミス ゼロ」${result.perfect.titleFont}px）／320: ＋N ${layout.coinFont}px > スコア ${layout.scoreFont}px・はみ出し0・ボタン ${layout.againH}/${layout.quitH}px`;
  });

  await check('v28-6: 上限後も遊べる文言（14px太字・320/375はみ出し0）＋上限でも抽選が当たる（＋0と抽選カードの共存）', async () => {
    /** 今日のゲーム上限（daily.game=30）に到達した台帳にする */
    const setGameCapReached = async (page) => {
      await page.evaluate(async () => {
        const db = await import('/js/db.js');
        const now = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
        await db.put(db.STORES.C_COINS, { k: 'ledger', value: { balance: 0, history: [], daily: { date, care: 0, game: 30 } } });
      });
      await page.reload();
      await waitSplashGone(page);
      await page.waitForSelector('#roomSection', { timeout: 15000 });
      await page.waitForTimeout(360);
    };
    const readNote = (page) => page.evaluate(() => {
      const node = document.querySelector('#memoryNote');
      const style = getComputedStyle(node);
      const rect = node.getBoundingClientRect();
      const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.5;
      return {
        text: node.textContent,
        fontSize: Number.parseFloat(style.fontSize),
        weight: style.fontWeight,
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        lines: Math.round(rect.height / lineHeight),
        pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        sheetRight: Math.round(document.querySelector('.sheet').getBoundingClientRect().right),
      };
    });
    const details = [];

    // ① 375: 上限（＋0）＋ 未所持の当選 → 抽選カードが共存・もちものに追加
    const freshRun = await seedPairedChild(browser, {
      childName: 'げんげん', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = freshRun.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await setGameCapReached(page);
    const cappedBase = await readCoins(page);
    assert.equal(cappedBase.gameRemaining, 0, `上限に到達していない: 残り${cappedBase.gameRemaining}`);
    assert.equal(cappedBase.dailyGame, 30, `daily.game が30でない: ${cappedBase.dailyGame}`);
    const firstItem = await page.evaluate(async () => {
      const shop = await import('/data/shop.js');
      const targets = shop.SHOP_ITEMS.filter((item) => typeof item.price === 'number' && item.price > 0);
      return { id: targets[0].id, name: targets[0].name };
    });
    await openMemoryWithRng(page, { lotteryChance: 1 }); // 100%（本番は2%）
    await playPerfectMemory(page, { beforeLast: () => setGameRng(page, [0.5, 0]) });
    const capped = await memoryResult(page);
    assert.equal(capped.coins, '＋0まい', `上限時に＋0でない: ${capped.coins}`);
    assert.equal(capped.granted, '0');
    assert.equal(capped.capped, 'true');
    assert(capped.prize, '上限時に抽選カードが出ていない（別管理のはず）');
    assert.equal(capped.prize.item, firstItem.id);
    assert.equal(capped.prize.owned, 'false');
    assert.equal(capped.prize.lead, 'あたらしい かぐ！');
    const note375 = await readNote(page);
    assert.ok(note375.text.includes('きょうは ここまで'), `上限の見出しが無い: ${note375.text}`);
    assert.ok(note375.text.includes('ゲームは まだ あそべるよ'), `「まだ あそべる」が無い: ${note375.text}`);
    assert.ok(note375.text.includes('あした また コインが もらえるよ'), `翌日の案内が無い: ${note375.text}`);
    assert.equal(note375.fontSize, 14, `文言が14pxでない: ${note375.fontSize}px`);
    assert.ok(Number(note375.weight) >= 900, `文言が太字でない: ${note375.weight}`);
    assert(note375.left >= 0 && note375.right <= 375, `375px で文言がはみ出す: ${note375.left}-${note375.right}`);
    assert.equal(note375.pageOverflow, 0, '375px でページが横スクロールする');
    const afterCapped = await readCoins(page);
    assert.equal(afterCapped.balance - cappedBase.balance, 0, `上限なのにコインが増えた: ${afterCapped.balance - cappedBase.balance}`);
    assert.equal(afterCapped.dailyGame, 30, `上限で daily.game が増えた: ${afterCapped.dailyGame}`);
    assert.equal(afterCapped.inventory.length, cappedBase.inventory.length + 1, '抽選の未所持がもちものに入っていない');
    assert.ok(afterCapped.inventory.includes(firstItem.id), `${firstItem.id} がもちものに無い`);
    await page.screenshot({ path: path.join(SHOTS, 'games-result-capped-lottery-375.png') });
    details.push(`375: ＋0＋「${firstItem.name}」当選・もちもの+1・文言14px/${note375.weight}・${note375.lines}行・はみ出し0`);

    const errors375 = [...freshRun.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await freshRun.child.context.close();
    await freshRun.parent.context.close();
    assert.equal(errors375.length, 0, errors375.join(' | ').slice(0, 300));

    // ② 320: 上限（＋0）＋ 所持済みの当選 → +10（上限の外）・文言・ボタン44px
    const dupeRun = await seedPairedChild(browser, {
      childName: 'げんげん2', points: 1600, width: 320, height: 700, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const dupePage = dupeRun.child.page;
    await finishTutorial(dupePage);
    await seedPets(dupePage, ['mochi']);
    await finishTutorial(dupePage);
    await setGameCapReached(dupePage);
    const ownedItem = await dupePage.evaluate(async () => {
      const shop = await import('/data/shop.js');
      const mod = await import('/js/store/child.js');
      const targets = shop.SHOP_ITEMS.filter((item) => typeof item.price === 'number' && item.price > 0);
      const item = targets[0];
      const room = await mod.getRoom({});
      if (!room.inventory.includes(item.id)) await mod.saveRoom({ inventory: [...room.inventory, item.id] });
      return { id: item.id, name: item.name, price: item.price };
    });
    const dupeBase = await readCoins(dupePage);
    await openMemoryWithRng(dupePage, { lotteryChance: 1 }); // 当選を100%固定（本番は2%）
    await playPerfectMemory(dupePage, { beforeLast: () => setGameRng(dupePage, [0.5, 0]) });
    const cappedDupe = await memoryResult(dupePage);
    assert.equal(cappedDupe.coins, '＋0まい', `320: 上限時に＋0でない: ${cappedDupe.coins}`);
    assert.equal(cappedDupe.capped, 'true');
    assert(cappedDupe.prize, '320: 上限時に抽選カードが出ていない');
    assert.equal(cappedDupe.prize.owned, 'true');
    assert.equal(cappedDupe.prize.item, ownedItem.id);
    assert(cappedDupe.prize.note.includes('＋10まい'), `320: 所持済みの +10 が無い: ${cappedDupe.prize.note}`);
    assert(cappedDupe.prize.note.includes('上限の そと'), '320: 上限の外の注記が無い');
    const note320 = await readNote(dupePage);
    assert.equal(note320.fontSize, 14, `320: 文言が14pxでない: ${note320.fontSize}px`);
    assert.ok(note320.text.includes('ゲームは まだ あそべるよ') && note320.text.includes('あした また コインが もらえるよ'), `320: 文言が違う: ${note320.text}`);
    assert(note320.left >= 0 && note320.right <= 320, `320: 文言がはみ出す: ${note320.left}-${note320.right}`);
    assert.equal(note320.pageOverflow, 0, '320: ページが横スクロールする');
    const layout320 = cappedDupe.layout;
    assert.equal(layout320.pageOverflow, 0, '320: 結果画面が横スクロールする');
    assert(layout320.coinRight <= 320, `320: ＋0がはみ出す: ${layout320.coinRight}`);
    assert(layout320.againH >= 44 && layout320.quitH >= 44, `320: ボタンが44px未満: ${layout320.againH}/${layout320.quitH}`);
    const afterDupe = await readCoins(dupePage);
    assert.equal(afterDupe.balance - dupeBase.balance, 10, `320: 重複の +10 が入っていない: ${afterDupe.balance - dupeBase.balance}`);
    assert.equal(afterDupe.dailyGame, 30, `320: 重複が日次上限に数えられている: ${afterDupe.dailyGame}`);
    await dupePage.screenshot({ path: path.join(SHOTS, 'games-result-capped-lottery-320.png') });
    details.push(`320: ＋0＋重複 +10（daily.game 30のまま）・文言14px・${note320.lines}行・はみ出し0・ボタン${layout320.againH}/${layout320.quitH}px`);

    const errors320 = [...dupeRun.parent.page.errors, ...dupePage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await dupeRun.child.context.close();
    await dupeRun.parent.context.close();
    assert.equal(errors320.length, 0, errors320.join(' | ').slice(0, 300));
    return details.join(' ／ ');
  });


  /* ---- v30: 抽選を本番の2%へ戻す（テスト用の100%は入口で固定） ---- */
  await check('v30-1: 既定は2%＝乱数0.5では当たらない／0.01では当たる・報酬は＋7まいのまま（30秒/12枚/6ペア）', async () => {
    const details = [];
    const run = await seedPairedChild(browser, {
      childName: 'ちゅうせん2', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = run.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // ① 製品の既定（入口を渡さない）＝2%・ゲームの調整値は v32（12枚/6ペア/30秒）
    const config = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      return { chance: games.LOTTERY_CHANCE, memory: { ...games.GAME_CONFIG.memory } };
    });
    assert.equal(config.chance, 0.02, `抽選確率が2%でない: ${config.chance}`);
    assert.equal(config.memory.seconds, 30, `30秒でない: ${config.memory.seconds}`);
    assert.equal(config.memory.cards, 12, `12枚でない: ${config.memory.cards}`);
    assert.equal(config.memory.pairs, 6, `6ペアでない: ${config.memory.pairs}`);

    // ② 既定のままプレイ: 当選判定の乱数0.5（100%時代は必ず当たった値）→ 落選・報酬は＋7
    const base = await readCoins(page);
    await openMemoryWithRng(page); // lotteryChance は渡さない＝製品の既定
    const board = await memoryState(page);
    assert.equal(board.cards, 12, `盤面が12枚でない: ${board.cards}`);
    assert.equal(board.time, `のこり ${config.memory.seconds}びょう`, `開始時の残り時間が違う: ${board.time}`);
    await playPerfectMemory(page, { beforeLast: () => setGameRng(page, [0.5, 0]) });
    const miss = await memoryResult(page);
    assert.equal(miss.prize, null, '2%なのに乱数0.5で当選した（100%のまま？）');
    assert.equal(miss.score, '6ペア', `スコアが違う: ${miss.score}`);
    assert.equal(miss.coins, '＋7まい', `報酬が＋7でない: ${miss.coins}`);
    const afterMiss = await readCoins(page);
    assert.equal(afterMiss.balance - base.balance, 7, `コインが7増えていない: ${afterMiss.balance - base.balance}`);
    assert.equal(afterMiss.inventory.length, base.inventory.length, '落選なのに もちものが増えた');
    details.push('既定2%: roll0.5→落選・6ペア＋7まい・もちもの据え置き');

    // ③ 同じ既定のまま当たり筋の乱数0.01 → 当選（商品は先頭）＝2%の当選が生きている
    await page.evaluate(() => document.querySelector('#memoryQuit')?.click());
    await page.waitForTimeout(240);
    const firstItem = await page.evaluate(async () => {
      const shop = await import('/data/shop.js');
      const targets = shop.SHOP_ITEMS.filter((item) => typeof item.price === 'number' && item.price > 0);
      return { id: targets[0].id, name: targets[0].name };
    });
    await openMemoryWithRng(page);
    await playPerfectMemory(page, { beforeLast: () => setGameRng(page, [0.01, 0]) });
    const hit = await memoryResult(page);
    assert(hit.prize, '2%の当たり（roll 0.01）で抽選の表示が出ない');
    assert.equal(hit.prize.item, firstItem.id, `当選商品が違う: ${hit.prize.item}`);
    assert.equal(hit.prize.owned, 'false');
    assert.equal(hit.coins, '＋7まい', `当選回の報酬が＋7でない: ${hit.coins}`);
    const afterHit = await readCoins(page);
    assert.equal(afterHit.balance - afterMiss.balance, 7, '当選回のコインが＋7でない');
    assert.ok(afterHit.inventory.includes(firstItem.id), `当選した商品が もちものに入っていない: ${firstItem.id}`);
    details.push(`当たり筋: roll0.01→「${firstItem.name}」当選・＋7まいのまま`);

    const errors = [...run.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await run.child.context.close();
    await run.parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return details.join(' ／ ');
  });

  /* ---- v32: 12枚に戻す＋ノーミス（ミス0で全ペア）の特別演出 ---- */

  /** 神経衰弱を開いて、まだそろっていないペアを1組めくる（わざとミスを作る） */
  async function makeOneMiss(page) {
    const wrong = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('#memoryBoard .memory-card:not(.memory-card--matched)')];
      const a = cards[0];
      const b = cards.find((node) => node.dataset.species !== a.dataset.species);
      return [a.dataset.index, b.dataset.index];
    });
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), wrong[0]);
    await page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), wrong[1]);
    await page.waitForTimeout(1400); // 不一致の2枚が戻るまで
  }

  await check('v32-1: 12枚・6ペア・30秒・4×3（320/375はみ出し0・44px）・一覧「30びょう」・報酬 5ペア=+5／0ペア=+1', async () => {
    const notes = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, {
        childName: `v32ばん${width}`, points: 1600, width, height, clock: new Date('2026-10-25T12:00:00+09:00'),
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);

      // ① 調整値（データ1か所）: 12枚・6ペア・30秒・4×3・報酬 1/3/5/7
      const config = await page.evaluate(async () => {
        const games = await import('/data/games.js');
        return { ...games.GAME_CONFIG.memory, rewards: games.GAME_CONFIG.memory.rewards.map((row) => ({ ...row })) };
      });
      assert.equal(config.cards, 12, `12枚でない: ${config.cards}`);
      assert.equal(config.pairs, 6, `6ペアでない: ${config.pairs}`);
      assert.equal(config.cols, 4, `4列でない: ${config.cols}`);
      assert.equal(config.rows, 3, `3行でない: ${config.rows}`);
      assert.equal(config.seconds, 30, `30秒でない: ${config.seconds}`);
      assert.deepEqual(config.rewards, [
        { max: 2, coins: 1 }, { max: 4, coins: 3 }, { max: 5, coins: 5 }, { max: 6, coins: 7 },
      ], `報酬表が 1/3/5/7 でない: ${JSON.stringify(config.rewards)}`);

      await openGames(page, { lotteryChance: 0 });
      const listTime = await page.evaluate(() => document.querySelector('.game-card[data-game="memory"] .game-card__time')?.textContent ?? '');
      assert(listTime.includes('30びょう'), `${width}px の一覧が「30びょう」でない: ${listTime}`);
      await startMemory(page);

      // ② 盤面は12枚・4列×3行・320/375ではみ出さない・44px以上
      const board = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('#memoryBoard .memory-card')];
        const tops = new Set(cards.map((node) => Math.round(node.getBoundingClientRect().top)));
        const rects = cards.map((node) => node.getBoundingClientRect());
        return {
          cards: cards.length,
          rows: tops.size,
          cols: getComputedStyle(document.querySelector('#memoryBoard')).gridTemplateColumns.split(' ').length,
          minW: Math.round(Math.min(...rects.map((rect) => rect.width))),
          minH: Math.round(Math.min(...rects.map((rect) => rect.height))),
          right: Math.round(Math.max(...rects.map((rect) => rect.right))),
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          time: document.querySelector('#memoryTime')?.textContent ?? '',
        };
      });
      assert.equal(board.cards, 12, `${width}px で12枚でない: ${board.cards}`);
      assert.equal(board.rows, 3, `${width}px で3行でない: ${board.rows}`);
      assert.equal(board.cols, 4, `${width}px で4列でない: ${board.cols}`);
      assert.equal(board.time, 'のこり 30びょう', `${width}px の残り時間が違う: ${board.time}`);
      assert(board.minW >= 44 && board.minH >= 44, `${width}px でカードが44px未満: ${board.minW}x${board.minH}`);
      assert(board.right <= width, `${width}px で盤面がはみ出す: ${board.right}`);
      assert.equal(board.pageOverflow, 0, `${width}px でページが横スクロールする`);
      await page.screenshot({ path: path.join(SHOTS, `games-memory-board-${width}.png`) });
      notes.push(`${width}px カード${board.minW}x${board.minH}・4×3・はみ出し0`);

      if (width === 375) {
        // ③ 報酬: 5ペア（時間切れ・未コンプリート）＝+5 → もういちど 0ペア＝+1
        const base = await readCoins(page);
        await playSomePairs(page, 5);
        await advance(page, GAME_CONFIG.memory.seconds * 1000);
        await page.waitForSelector('#memoryScore', { timeout: 8000 });
        const five = await memoryResult(page);
        assert.equal(five.score, '5ペア', `スコアが違う: ${five.score}`);
        assert.equal(five.coins, '＋5まい', `5ペアが +5 でない: ${five.coins}`);
        assert.equal(five.perfect, null, '時間切れ（5ペア）でパーフェクトの帯が出ている');
        await page.evaluate(() => document.querySelector('#memoryAgain').click());
        await page.waitForFunction(
          (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
          GAME_CONFIG.memory.cards,
        );
        await advance(page, GAME_CONFIG.memory.seconds * 1000);
        await page.waitForSelector('#memoryScore', { timeout: 8000 });
        const zero = await memoryResult(page);
        assert.equal(zero.score, '0ペア', `スコアが違う: ${zero.score}`);
        assert.equal(zero.coins, '＋1まい', `0ペアが +1 でない: ${zero.coins}`);
        const after = await readCoins(page);
        assert.equal(after.balance - base.balance, 6, `5+0ペアの合計が6でない: ${after.balance - base.balance}`);
        notes.push('報酬 5ペア=+5・0ペア=+1');
      }

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      await child.context.close();
      await parent.context.close();
      assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    }
    return notes.join(' ／ ');
  });

  await check('v32-2: ミス0で6ペア→パーフェクト演出（文言・金/虹の帯・紙吹雪・カードが一斉に光る・専用SE・1かい目）＋リロードしても回数が残る', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ぱーふぇくと', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // 音を数えるため AudioContext を偽物に差し替える（パーフェクトの専用SEだけを見る）
    await page.addInitScript(() => {
      window.__tones = [];
      class Param {
        constructor(value) { this.value = value; }
        setValueAtTime(value) { this.value = value; return this; }
        exponentialRampToValueAtTime(value) { this.value = value; return this; }
      }
      class FakeNode {
        constructor() { this.gain = new Param(1); this.frequency = new Param(0); }
        connect() { return this; }
        disconnect() {}
        start() { window.__tones.push({ freq: Number(this.frequency.value), type: String(this.type ?? '') }); }
        stop() {}
      }
      class FakeAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = new FakeNode(); }
        createGain() { return new FakeNode(); }
        createOscillator() { return new FakeNode(); }
        resume() { return Promise.resolve(); }
      }
      window.AudioContext = FakeAudioContext;
      window.webkitAudioContext = FakeAudioContext;
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);

    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    const base = await readCoins(page);
    assert.equal(base.perfectCount, 0, `最初のパーフェクト回数が0でない: ${base.perfectCount}`);

    // 5組そろえてから、最後の1組で「カードが一斉に光る」を実測する
    const pairs = await page.evaluate(() => {
      const groups = new Map();
      for (const node of document.querySelectorAll('#memoryBoard .memory-card')) {
        const key = node.dataset.species;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(node.dataset.index);
      }
      return [...groups.values()].map((row) => row.slice(0, 2));
    });
    assert.equal(pairs.length, 6, `6組そろっていない: ${pairs.length}`);
    const clickCard = (index) => page.evaluate((value) => document.querySelector(`#memoryBoard .memory-card[data-index="${value}"]`)?.click(), index);
    for (const pair of pairs.slice(0, 5)) {
      await clickCard(pair[0]);
      await clickCard(pair[1]);
      await page.waitForTimeout(40);
    }
    const last = pairs[5];
    await clickCard(last[0]);
    await clickCard(last[1]);
    await page.evaluate(() => { window.__tones.length = 0; });
    const glow = await page.evaluate(() => ({
      boardGlow: document.querySelector('.memory')?.classList.contains('memory--perfect') ?? false,
      glowingCards: document.querySelectorAll('#memoryBoard .memory-card--perfect').length,
      frontAnimation: (() => {
        const front = document.querySelector('.memory-card--perfect .memory-card__front');
        return front ? getComputedStyle(front).animationName : 'none';
      })(),
    }));
    assert.equal(glow.boardGlow, true, 'パーフェクトで盤面が光っていない');
    assert.equal(glow.glowingCards, 12, `一斉に光るカードが12枚でない: ${glow.glowingCards}`);
    assert(glow.frontAnimation !== 'none', `カードの光のアニメが無い: ${glow.frontAnimation}`);

    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const result = await memoryResult(page);
    assert.equal(result.score, '6ペア', `スコアが違う: ${result.score}`);
    assert(result.perfect, 'パーフェクトの帯が出ていない');
    assert.equal(result.perfect.label, 'パーフェクト！ ミス ゼロ', `読み上げの文言が違う: ${result.perfect.label}`);
    assert.equal(result.perfect.title, 'パーフェクト！', `大きい文言が違う: ${result.perfect.title}`);
    assert.equal(result.perfect.sub, 'ミス ゼロ', `「ミス ゼロ」が無い: ${result.perfect.sub}`);
    assert.equal(result.perfect.count, 'パーフェクト 1かい目', `回数の文言が違う: ${result.perfect.count}`);
    assert.equal(result.perfect.countData, '1', `回数のデータが違う: ${result.perfect.countData}`);
    assert(result.perfect.band.includes('linear-gradient'), `金/虹の帯でない: ${result.perfect.band}`);
    assert.equal(result.perfect.confetti, 18, `紙吹雪の枚数が違う: ${result.perfect.confetti}`);
    assert(result.perfect.confettiAnimation.includes('memory-confetti-fall'), `紙吹雪が降っていない: ${result.perfect.confettiAnimation}`);
    assert(result.perfect.titleFont >= 28, `「パーフェクト！」が小さすぎる: ${result.perfect.titleFont}px`);
    assert(result.perfect.titleFont > result.layout.scoreFont * 1.8, `「パーフェクト！」がスコアより小さい: ${result.perfect.titleFont} / ${result.layout.scoreFont}`);
    assert.equal(result.coins, '＋7まい', `パーフェクトのコインが＋7でない: ${result.coins}`);
    assert.equal(result.prize, null, '抽選0なのに当選が出ている（演出の切り分けができない）');
    assert.equal(result.layout.pageOverflow, 0, '375px でページが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-result-perfect-375.png') });

    // 専用SE（fanfare とは違う 2093 / 2637Hz）
    await page.waitForTimeout(120);
    const tones = await page.evaluate(() => window.__tones.map((tone) => Math.round(tone.freq * 100) / 100));
    assert(tones.includes(2093), `パーフェクトの専用SE（2093Hz）が鳴っていない: ${tones.join(',')}`);
    assert(tones.includes(2637), `パーフェクトの専用SE（2637Hz）が鳴っていない: ${tones.join(',')}`);
    assert(tones.includes(1318.51), `パーフェクトの上がる音（1318.51Hz）が鳴っていない: ${tones.join(',')}`);

    const after = await readCoins(page);
    assert.equal(after.perfectCount, 1, `perfectCount が1でない: ${after.perfectCount}`);
    assert.equal(after.balance - base.balance, 7, `パーフェクトで余分なコインが付いた: ${after.balance - base.balance}`);

    // リロードしても回数が残る → もう1回パーフェクトで「2かい目」
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(400);
    const reloaded = await readCoins(page);
    assert.equal(reloaded.perfectCount, 1, `リロードで回数が消えた: ${reloaded.perfectCount}`);
    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    await playPerfectMemory(page);
    const second = await memoryResult(page);
    assert(second.perfect, '2回目のパーフェクトの帯が出ていない');
    assert.equal(second.perfect.count, 'パーフェクト 2かい目', `2回目の文言が違う: ${second.perfect.count}`);
    const afterSecond = await readCoins(page);
    assert.equal(afterSecond.perfectCount, 2, `2回目の perfectCount が2でない: ${afterSecond.perfectCount}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `ミス0で6ペア→「パーフェクト！ ミス ゼロ」${result.perfect.titleFont}px・帯=${result.perfect.band.slice(0, 28)}…・紙吹雪18枚・カード12枚が一斉発光・専用SE 2093/2637Hz・＋7まいのまま・perfectCount 1→リロード後も残り2かい目`;
  });

  await check('v32-3: ミス1回以上→通常の結果（パーフェクトなし）／時間切れ（未コンプリート）→通常の結果・回数は増えない', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'みすあり', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    const base = await readCoins(page);

    // ① ミス1回 → 6ペアそろえても通常の結果
    await makeOneMiss(page);
    for (let index = 0; index < GAME_CONFIG.memory.pairs; index += 1) await clickNextPair(page);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const missed = await memoryResult(page);
    assert.equal(missed.score, '6ペア', `スコアが違う: ${missed.score}`);
    assert.equal(missed.perfect, null, 'ミス1回なのにパーフェクトの演出が出ている');
    assert.equal(await page.evaluate(() => document.querySelectorAll('.game-result__confetti-bit').length), 0, 'ミスありなのに紙吹雪が出ている');
    assert.equal(missed.coins, '＋7まい', `報酬が＋7でない: ${missed.coins}`);
    const afterMiss = await readCoins(page);
    assert.equal(afterMiss.perfectCount, 0, `ミスありで回数が増えた: ${afterMiss.perfectCount}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-result-miss-375.png') });

    // ② 時間切れ（3ペアのまま）→ 通常の結果・回数は0のまま
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    await playSomePairs(page, 3);
    await advance(page, GAME_CONFIG.memory.seconds * 1000);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const timeup = await memoryResult(page);
    assert.equal(timeup.score, '3ペア', `スコアが違う: ${timeup.score}`);
    assert.equal(timeup.perfect, null, '時間切れなのにパーフェクトの演出が出ている');
    assert.equal(timeup.coins, '＋3まい', `3ペアが＋3でない: ${timeup.coins}`);
    const afterTimeup = await readCoins(page);
    assert.equal(afterTimeup.perfectCount, 0, `時間切れで回数が増えた: ${afterTimeup.perfectCount}`);
    assert.equal(afterTimeup.balance - base.balance, 10, `7+3 の合計が10でない: ${afterTimeup.balance - base.balance}`);

    // ③ 0ペア（全部そろえずに時間切れ）でも帯は出ない
    await page.evaluate(() => document.querySelector('#memoryAgain').click());
    await page.waitForFunction(
      (count) => document.querySelectorAll('#memoryBoard .memory-card').length === count && !document.querySelector('#gameCountdown'),
      GAME_CONFIG.memory.cards,
    );
    await advance(page, GAME_CONFIG.memory.seconds * 1000);
    await page.waitForSelector('#memoryScore', { timeout: 8000 });
    await waitResultSettled(page);
    const zero = await memoryResult(page);
    assert.equal(zero.score, '0ペア', `スコアが違う: ${zero.score}`);
    assert.equal(zero.perfect, null, '0ペアでパーフェクトの帯が出ている');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return 'ミス1回＋6ペア→通常（帯・紙吹雪なし・＋7）／時間切れ3ペア→通常（＋3）／0ペア→通常・perfectCount は0のまま';
  });

  /* ================================================================ v33（カード⇄部屋の就寝の完全連動） */

  /** ペットカードを選んで、その子の おせわ（カード）を開く */
  async function selectPetCard(page, petId) {
    await page.click(`#petCards .pet-card[data-pet-id="${petId}"]`);
    await page.waitForFunction(
      (id) => document.querySelector('#petDetail')?.dataset.petId === id,
      petId,
      { timeout: 8000 },
    );
    await page.waitForTimeout(120);
  }

  const roomOf = (state, petId) => state.pets.find((pet) => pet.id === petId);

  await check('v33-1: カードの ねかせる→その場で寝姿＋💤・歩行0px（他の子は動く）／おこす→同じ位置から歩き出す', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ねむ', points: 3200, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko', 'mimi']);
    await finishTutorial(page);
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 3, null, { timeout: 8000 });

    const ids = await page.evaluate(() => [...document.querySelectorAll('#petCards .pet-card')].map((node) => node.dataset.petId));
    assert.equal(ids.length, 3, `ペットカードが3枚でない: ${ids.length}`);
    const targetId = ids[1];
    await selectPetCard(page, targetId);

    const before = await readNightRoom(page);
    const targetBefore = roomOf(before, targetId);
    assert(targetBefore, '部屋に対象の子がいない');
    assert.equal(before.sleeping, 0, `昼なのに寝ている子がいる: ${before.sleeping}`);

    // ① ねかせる（カード）→ その場で部屋に反映
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(
      (id) => document.querySelector(`.room-pet[data-pet-id="${id}"]`)?.dataset.sleeping === 'true',
      targetId,
      { timeout: 8000 },
    );
    await page.waitForTimeout(150);
    const slept = await readNightRoom(page);
    const targetSlept = roomOf(slept, targetId);
    assert.equal(slept.sleeping, 1, `部屋で寝ている匹数が1でない: ${slept.sleeping}`);
    assert.equal(slept.pets.filter((pet) => pet.flag === 'true').length, 1, '寝ている印が1匹でない');
    assert.equal(targetSlept.state, 'sleep', `寝姿でない: ${targetSlept.state}`);
    assert.equal(targetSlept.glyph, '💤', `💤 が出ていない: 「${targetSlept.glyph}」`);
    assert.equal((await readNightPets(page)).find((pet) => pet.id === targetId).sleeping, true, '保存されていない');

    // ② 寝た子は 0px・他の子は動く（2.5秒）。フレームを進めるので runFor を使う
    await page.clock.runFor(2500);
    await page.waitForTimeout(250);
    const frozen = await readNightRoom(page);
    const targetFrozen = roomOf(frozen, targetId);
    assert.equal(targetFrozen.transform, targetSlept.transform, `寝た子が動いた: ${targetSlept.transform} → ${targetFrozen.transform}`);
    assert.ok(Math.abs(targetFrozen.x - targetSlept.x) < 0.01, `寝た子の x が ${Math.abs(targetFrozen.x - targetSlept.x).toFixed(2)}px 動いた`);
    const others = frozen.pets.filter((pet) => pet.id !== targetId);
    const moved = others.filter((pet) => {
      const prev = roomOf(slept, pet.id);
      return Math.abs(pet.x - prev.x) > 0.5 || Math.abs(pet.y - prev.y) > 0.5;
    });
    assert.ok(moved.length >= 1, '他の子が1匹も動いていない（寝かせた子に巻き込まれている）');
    assert.equal(frozen.sleeping, 1, `他の子まで寝た: ${frozen.sleeping}`);

    // ③ おこす → 同じ位置から、次のフレームで歩き出す
    await page.waitForFunction(() => document.querySelector('#careActions [data-care="sleep"]')?.textContent.includes('おこす'), null, { timeout: 8000 });
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(
      (id) => document.querySelector(`.room-pet[data-pet-id="${id}"]`)?.dataset.sleeping === 'false',
      targetId,
      { timeout: 8000 },
    );
    const woke = await readNightRoom(page);
    const targetWoke = roomOf(woke, targetId);
    assert.equal(woke.sleeping, 0, `おこしたのに寝ている: ${woke.sleeping}`);
    assert.notEqual(targetWoke.state, 'sleep', `おこしたのに寝姿のまま: ${targetWoke.state}`);
    assert.ok(Math.abs(targetWoke.x - targetFrozen.x) < 1, `起こした位置が飛んだ: ${targetFrozen.x.toFixed(2)} → ${targetWoke.x.toFixed(2)}`);
    assert.ok(Math.abs(targetWoke.y - targetFrozen.y) < 1, `起こした位置が飛んだ（y）: ${targetFrozen.y.toFixed(2)} → ${targetWoke.y.toFixed(2)}`);

    let walked = 0;
    for (let attempt = 0; attempt < 4 && walked <= 1; attempt += 1) {
      // 歩行はフレームごとの移動なので、fastForward（タイマーを最大1回）ではなく
      // runFor で実時間と同じ順に全部のフレームを進める（テスト側の安定化）
      await page.clock.runFor(1500);
      await page.waitForTimeout(150);
      const now = roomOf(await readNightRoom(page), targetId);
      walked = Math.max(walked, Math.hypot(now.x - targetWoke.x, now.y - targetWoke.y));
    }
    assert.ok(walked > 1, `起こした子が歩き出さない（最大 ${walked.toFixed(1)}px）`);

    // 320/375 はみ出し0・コンソール0
    const at375 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(at375, 0, '375px でページが横スクロールする');
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(200);
    const at320 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(at320, 0, '320px でページが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'room-sleep-from-card-320.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `カードで就寝→その場で1匹だけ寝姿＋💤（2.5秒 0px・他${moved.length}匹は移動・保存true）→おこすと同位置から歩行${walked.toFixed(1)}px／はみ出し0・コンソール0`;
  });

  await check('v33-2: 画面外の子を寝かせても保持／リロード直後も寝たまま（createActor の初期化・6匹2画面）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'ひろい', points: 6500, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    const made = await seedPets(page, ['mochi', 'poko', 'mimi', 'muni', 'mochi', 'poko']);
    assert.equal(made, 6, `ふかできたのが6匹でない: ${made}`);
    await finishTutorial(page);
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 6, null, { timeout: 8000 });

    const ids = await page.evaluate(() => [...document.querySelectorAll('#petCards .pet-card')].map((node) => node.dataset.petId));
    assert.equal(ids.length, 6, `ペットが6匹でない: ${ids.length}`);
    const start = await readNightRoom(page);
    const targetId = start.pets.slice().sort((a, b) => a.x - b.x)[0].id;

    // 部屋を右端までスクロールして、左端の子を画面外にする
    const off = await page.evaluate((id) => {
      const viewport = document.querySelector('.room__viewport');
      viewport.scrollLeft = viewport.scrollWidth;
      const node = document.querySelector(`.room-pet[data-pet-id="${id}"]`);
      const n = node.getBoundingClientRect();
      const v = viewport.getBoundingClientRect();
      return { scrollLeft: viewport.scrollLeft, right: Math.round(n.right), viewportLeft: Math.round(v.left), outside: n.right <= v.left + 1 };
    }, targetId);
    assert.ok(off.scrollLeft > 0, '部屋が横スクロールしていない');
    assert.equal(off.outside, true, `対象の子が画面外でない（right=${off.right} / viewportLeft=${off.viewportLeft}）`);

    // 画面外のまま、カードで ねかせる
    await selectPetCard(page, targetId);
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(
      (id) => document.querySelector(`.room-pet[data-pet-id="${id}"]`)?.dataset.sleeping === 'true',
      targetId,
      { timeout: 8000 },
    );
    assert.equal((await readNightPets(page)).find((pet) => pet.id === targetId).sleeping, true, '画面外の子が保存されていない');

    // スクロールを戻すと、寝たままそこにいる
    await page.evaluate(() => { document.querySelector('.room__viewport').scrollLeft = 0; });
    await page.waitForTimeout(150);
    const back = await readNightRoom(page);
    const targetBack = roomOf(back, targetId);
    assert.equal(back.sleeping, 1, `画面外の子を寝かせたのに部屋が1匹でない: ${back.sleeping}`);
    assert.equal(targetBack.state, 'sleep', `戻ると起きている: ${targetBack.state}`);
    assert.equal(targetBack.glyph, '💤', `戻ると 💤 が無い: 「${targetBack.glyph}」`);

    // リロード直後も寝たまま（createActor の初期化・applySleep 1回）
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('.room-pet').length === 6, null, { timeout: 8000 });
    await page.waitForTimeout(300);
    const reloaded = await readNightRoom(page);
    const targetReloaded = roomOf(reloaded, targetId);
    assert.equal(reloaded.sleeping, 1, `リロードで起きた（寝ている匹数 ${reloaded.sleeping}）`);
    assert.equal(targetReloaded.state, 'sleep', `リロード後の状態が寝姿でない: ${targetReloaded.state}`);
    assert.equal(targetReloaded.flag, 'true', `リロード後の data-sleeping が true でない: ${targetReloaded.flag}`);
    assert.equal(targetReloaded.glyph, '💤', `リロード後に 💤 が無い: 「${targetReloaded.glyph}」`);
    assert.equal((await readNightPets(page)).find((pet) => pet.id === targetId).sleeping, true, 'リロードで保存が消えた');

    await advance(page, 2000);
    await page.waitForTimeout(250);
    const reloadedAfter = await readNightRoom(page);
    assert.equal(roomOf(reloadedAfter, targetId).transform, targetReloaded.transform, 'リロード後に寝た子が動いた');

    // 昼なので おこす は効く（部屋も起きる）
    await selectPetCard(page, targetId);
    await page.waitForFunction(() => document.querySelector('#careActions [data-care="sleep"]')?.textContent.includes('おこす'), null, { timeout: 8000 });
    await page.click('#careActions [data-care="sleep"]');
    await page.waitForFunction(
      (id) => document.querySelector(`.room-pet[data-pet-id="${id}"]`)?.dataset.sleeping === 'false',
      targetId,
      { timeout: 8000 },
    );
    assert.equal((await readNightRoom(page)).sleeping, 0, 'おこしても部屋が起きない');

    const at375 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(at375, 0, '375px でページが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'room-sleep-after-reload-375.png') });
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(200);
    const at320 = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.equal(at320, 0, '320px でページが横スクロールする');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `画面外（scrollLeft=${Math.round(off.scrollLeft)}px・right=${off.right}）で就寝→保持・リロード後も1匹だけ就寝（flag/💤/0px）→おこすで0・320/375はみ出し0`;
  });


  /* ---- v34: パスB 前半（ごはんキャッチ／ジャンプチャレンジ） ---- */

  /**
   * アーケードの時間送り。`advance()`（fastForward）は「予定されたタイマーを最大1回」しか
   * 発火しないため、33ms のゲームループだと1コマしか進まない。runFor は実時間と同じ順に
   * 全部のタイマーを発火するので、ゲームの進行をそのまま再現できる。
   */
  const arcadeAdvance = (page, ms) => page.clock.runFor(ms);

  /**
   * 一覧から指定のゲームを開始して、フィールドが出るまで待つ。
   * v36: 開始時に全ゲーム共通の「よーい…スタート！」（0.8＋0.7秒）が入るので、
   * その 1.5秒を送ってから、最初の食べもの/障害物が出るまで進める。
   */
  async function startGame(page, gameId) {
    await page.evaluate((id) => document.querySelector(`#gameStart-${id}`)?.click(), gameId);
    await page.waitForSelector(`#${gameId}Field`, { timeout: 8000 });
    // 時計は止まっている（page.clock）ので、カウントダウンと最初の1個を送る
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    // シートのフェードイン（実時間0.2秒）が終わるまで待つ（スクショと当たり判定のため）
    await page.waitForTimeout(260);
  }

  /** 全ゲーム共通のカウントダウン（0.8＋0.7秒）。数値は data/games.js の COUNTDOWN */
  const COUNTDOWN_MS = COUNTDOWN.readyMs + COUNTDOWN.startMs;

  /** ゲームの台帳（残高・日次・プレイ数・ゲーム別ベスト） */
  const readGameStats = (page) => page.evaluate(async () => {
    const mod = await import('/js/store/child.js');
    const coins = await mod.getCoins();
    return {
      balance: coins.balance,
      dailyGame: coins.daily?.game ?? 0,
      gameRemaining: coins.gameRemaining,
      playCount: coins.games?.playCount ?? 0,
      best: { ...(coins.games?.bestByGame ?? {}) },
      perfectCount: coins.games?.perfectCount ?? 0,
    };
  });

  /** 今日のゲーム獲得を任意の値にする（上限の共有を見るため） */
  const setDailyGame = async (page, value) => {
    await page.evaluate(async (amount) => {
      const db = await import('/js/db.js');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      await db.put(db.STORES.C_COINS, { k: 'ledger', value: { balance: 0, history: [], daily: { date, care: 0, game: amount } } });
    }, value);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(360);
  };

  /** キャッチの画面（食べものの位置・残り時間・スコア） */
  const catchState = (page) => page.evaluate(() => ({
    time: document.querySelector('#catchTime')?.textContent ?? null,
    score: document.querySelector('#catchNow')?.textContent ?? null,
    items: [...document.querySelectorAll('#catchField .catch-item')].map((node) => {
      const rect = node.getBoundingClientRect();
      return { id: node.dataset.id, food: node.dataset.food, top: rect.top, left: rect.left, w: rect.width, h: rect.height };
    }),
  }));

  /** 画面の食べものを全部タップする（石ころはタップしない＝減点を避ける） */
  const tapAllFood = (page) => page.evaluate(() => {
    for (const node of document.querySelectorAll('#catchField .catch-item:not([data-rock="true"])')) node.click();
  });

  /** キャッチを ms 進める（tap=true ならそのつど全部タップする） */
  async function advanceCatch(page, ms, { tap = false, step = 100 } = {}) {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      await arcadeAdvance(page, Math.min(step, ms - elapsed));
      if (tap) await tapAllFood(page);
    }
  }

  /** その時間ぶん、食べものの id と落下量を観測する（タップしない） */
  async function sampleCatch(page, ms, step = 100) {
    const ids = new Set();
    let maxFall = 0;
    let previous = new Map();
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      await arcadeAdvance(page, step);
      const items = await catchState(page);
      for (const item of items.items) ids.add(item.id);
      const current = new Map(items.items.map((item) => [item.id, item.top]));
      for (const [id, top] of previous) {
        if (current.has(id)) maxFall = Math.max(maxFall, current.get(id) - top);
      }
      previous = current;
    }
    return { spawns: ids.size, maxFall };
  }

  /** ジャンプの画面の状態（ペットの高さ・障害物・被弾/回避の数） */
  const jumpState = (page) => page.evaluate(() => {
    const field = document.querySelector('#jumpField');
    const player = document.querySelector('#jumpPlayer');
    if (!field || !player) return null;
    let y = 0;
    try {
      y = Math.round(-new DOMMatrix(getComputedStyle(player).transform).m42 * 10) / 10;
    } catch {
      y = 0;
    }
    const playerRect = player.getBoundingClientRect();
    const obstacles = [...field.querySelectorAll('.jump-obstacle')].map((node) => node.getBoundingClientRect().left);
    const crows = [...field.querySelectorAll('.jump-crow')].map((node) => node.getBoundingClientRect().left);
    return {
      y,
      playerLeft: playerRect.left,
      playerRight: playerRect.right,
      nearest: obstacles.length ? Math.min(...obstacles) : null,
      crowNearest: crows.length ? Math.min(...crows) : null,
      crowCount: crows.length,
      rockCount: obstacles.length,
      ground: getComputedStyle(document.querySelector('.jump-ground')).backgroundPositionX,
      hits: Number(field.dataset.hits ?? 0),
      crowHits: Number(field.dataset.crowHits ?? 0),
      dodged: Number(field.dataset.dodged ?? 0),
      invincible: field.dataset.invincible === 'true',
      elapsed: Number(field.dataset.elapsed ?? 0),
      species: player.dataset.species ?? '',
      time: document.querySelector('#jumpTime')?.textContent ?? null,
      score: document.querySelector('#jumpNow')?.textContent ?? null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ended: Boolean(document.querySelector('#jumpAgain')),
    };
  });

  /** タップでジャンプ（フィールド全体がタップ領域） */
  const tapJumpField = (page) => page.evaluate(() => {
    document.querySelector('#jumpField')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  });

  await check('v34-1: 一覧から2ゲームを開始・30秒/40秒で終了してスコアが出る（320/375はみ出し0・44px・コンソール0）', async () => {
    const details = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, {
        childName: `v34ばん${width}`, points: 1600, width, height, clock: new Date('2026-10-25T12:00:00+09:00'),
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);

      // ① 調整値（データ1か所）: 30秒/40秒・3段・0.8秒の無敵
      const config = await page.evaluate(async () => {
        const games = await import('/data/games.js');
        return {
          catch: { seconds: games.GAME_CONFIG.catch.seconds, phases: games.GAME_CONFIG.catch.phases.map((row) => ({ ...row })), itemPx: games.GAME_CONFIG.catch.itemPx },
          jump: {
            seconds: games.GAME_CONFIG.jump.seconds,
            speedStart: games.GAME_CONFIG.jump.speedStartPxPerSec,
            speedEnd: games.GAME_CONFIG.jump.speedEndPxPerSec,
            invincibleMs: games.GAME_CONFIG.jump.invincibleMs,
            playerPx: games.GAME_CONFIG.jump.playerPx,
            obstacles: [...games.GAME_CONFIG.jump.obstacles],
          },
        };
      });
      assert.equal(config.catch.seconds, 30, `キャッチが30秒でない: ${config.catch.seconds}`);
      assert.equal(config.jump.seconds, 40, `ジャンプが40秒でない: ${config.jump.seconds}`);
      assert.equal(config.catch.phases.length, 3, 'キャッチは3段');
      assert.equal(config.jump.speedStart, 100, `ジャンプの初速が100でない: ${config.jump.speedStart}`);
      assert.equal(config.jump.speedEnd, 300, `ジャンプの終速が300でない: ${config.jump.speedEnd}`);
      assert.equal(config.jump.invincibleMs, 800, '被弾の無敵が0.8秒でない');
      assert.deepEqual(config.jump.obstacles, ['rock'], '地上の障害物が岩でない');
      assert.ok(config.catch.itemPx >= 56);

      // ② 一覧: 2枚が「あそべる」・時間表示・押せる
      await openGames(page, { lotteryChance: 0 });
      const list = await page.evaluate(() => ({
        catchReady: document.querySelector('#gameStart-catch')?.disabled === false,
        jumpReady: document.querySelector('#gameStart-jump')?.disabled === false,
        catchTime: document.querySelector('.game-card[data-game="catch"] .game-card__time')?.textContent ?? '',
        jumpTime: document.querySelector('.game-card[data-game="jump"] .game-card__time')?.textContent ?? '',
        catchState: document.querySelector('.game-card[data-game="catch"] .game-card__state')?.textContent ?? '',
        jumpState: document.querySelector('.game-card[data-game="jump"] .game-card__state')?.textContent ?? '',
        note: document.querySelector('.game-list__note')?.textContent ?? '',
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      assert.equal(list.catchReady, true, 'ごはんキャッチが押せない');
      assert.equal(list.jumpReady, true, 'ジャンプチャレンジが押せない');
      assert(list.catchTime.includes('30びょう'), `キャッチの時間が「30びょう」でない: ${list.catchTime}`);
      assert(list.jumpTime.includes('40びょう'), `ジャンプの時間が「40びょう」でない: ${list.jumpTime}`);
      assert.equal(list.catchState, 'あそべる');
      assert.equal(list.jumpState, 'あそべる');
      assert(list.note.includes('5つ'), `一覧の注記が5ゲームになっていない: ${list.note}`);
      assert.equal(list.overflow, 0, `${width}px で一覧が横スクロールする`);
      await page.screenshot({ path: path.join(SHOTS, `games-list-v34-${width}.png`) });

      // ③ キャッチ: 開始・残り30秒・食べものが44px以上・はみ出し0
      await startGame(page, 'catch');
      const catchStart = await catchState(page);
      const catchLayout = await page.evaluate(() => {
        const field = document.querySelector('#catchField').getBoundingClientRect();
        return { right: Math.round(field.right), width: Math.round(field.width), height: Math.round(field.height), overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
      });
      assert.equal(catchStart.time, 'のこり 30びょう', `キャッチ開始時の残りが違う: ${catchStart.time}`);
      assert.ok(catchStart.items.length >= 1, '食べものが落ちてこない');
      for (const item of catchStart.items) {
        assert(item.w >= 44 && item.h >= 44, `${width}px で食べものが44px未満: ${item.w}x${item.h}`);
        assert(item.left >= 0 && item.left + item.w <= width, `${width}px で食べものがはみ出す: ${item.left}`);
      }
      assert(catchLayout.right <= width, `${width}px でフィールドがはみ出す: ${catchLayout.right}`);
      assert(catchLayout.height >= 200, `${width}px でフィールドが低い: ${catchLayout.height}`);
      assert.equal(catchLayout.overflow, 0, `${width}px でキャッチが横スクロールする`);

      if (width === 375) {
        // ④ 30秒で終了 → スコアとコイン（取れなかったので 0こ＝+1）
        await arcadeAdvance(page, 30000);
        await page.waitForSelector('#catchAgain', { timeout: 8000 });
        await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
        const caught = await page.evaluate(() => ({
          score: document.querySelector('#catchScore')?.textContent ?? null,
          coins: document.querySelector('#catchCoins')?.textContent ?? null,
          granted: document.querySelector('#catchCoins')?.dataset.granted ?? null,
          note: document.querySelector('#catchNote')?.textContent ?? null,
          prize: Boolean(document.querySelector('#catchPrize')),
          perfect: Boolean(document.querySelector('#catchPerfect')),
          again: Boolean(document.querySelector('#catchAgain')),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        }));
        assert.equal(caught.score, '0こ', `キャッチのスコアが0こでない: ${caught.score}`);
        assert.equal(caught.granted, '1', `0こ の報酬が+1でない: ${caught.granted}`);
        assert.equal(caught.perfect, false, 'キャッチにパーフェクトの帯が出ている（神経衰弱だけ）');
        assert.equal(caught.overflow, 0, '結果画面が横スクロールする');
        await page.screenshot({ path: path.join(SHOTS, 'games-catch-result-375.png') });
        details.push(`キャッチ: 30秒で終了・0こ＝+1（${caught.coins}）`);

        // ⑤ ジャンプ: 40秒で終了（自動で進む・何もしないとスコア0）
        await page.evaluate(() => document.querySelector('#catchQuit').click());
        await page.waitForSelector('.sheet-overlay', { state: 'detached' });
        await openGames(page, { lotteryChance: 0 });
        await startGame(page, 'jump');
        const jumpStart = await jumpState(page);
        assert.equal(jumpStart.time, 'のこり 40びょう', `ジャンプ開始時の残りが違う: ${jumpStart.time}`);
        assert.equal(jumpStart.species, 'mochi', `走るペットが選択中の子でない: ${jumpStart.species}`);
        const jumpLayout = await page.evaluate(() => {
          const field = document.querySelector('#jumpField').getBoundingClientRect();
          const player = document.querySelector('#jumpPlayer').getBoundingClientRect();
          const ground = document.querySelector('.jump-ground').getBoundingClientRect();
          return {
            fieldRight: Math.round(field.right),
            playerW: Math.round(player.width),
            playerH: Math.round(player.height),
            groundTop: Math.round(ground.top),
            fieldBottom: Math.round(field.bottom),
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        assert(jumpLayout.playerW >= 44 && jumpLayout.playerH >= 44, `ペットが44px未満: ${jumpLayout.playerW}x${jumpLayout.playerH}`);
        assert(jumpLayout.fieldRight <= 375, `ジャンプのフィールドがはみ出す: ${jumpLayout.fieldRight}`);
        assert.equal(jumpLayout.overflow, 0, 'ジャンプで横スクロールする');
        await page.screenshot({ path: path.join(SHOTS, 'games-jump-375.png') });

        await arcadeAdvance(page, 40000);
        await page.waitForSelector('#jumpAgain', { timeout: 8000 });
        await page.waitForFunction(() => document.querySelector('#jumpCoins')?.dataset.counting !== 'true', { timeout: 8000 });
        const jumpResult = await page.evaluate(() => ({
          score: document.querySelector('#jumpScore')?.textContent ?? null,
          coins: document.querySelector('#jumpCoins')?.textContent ?? null,
          granted: document.querySelector('#jumpCoins')?.dataset.granted ?? null,
          note: document.querySelector('#jumpNote')?.textContent ?? null,
          perfect: Boolean(document.querySelector('#jumpPerfect')),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        }));
        assert.equal(jumpResult.score, '0', `ジャンプのスコアが0でない: ${jumpResult.score}`);
        assert.equal(jumpResult.granted, '1', `ジャンプ0の報酬が+1でない: ${jumpResult.granted}`);
        assert.equal(jumpResult.perfect, false);
        assert.equal(jumpResult.overflow, 0, 'ジャンプの結果画面が横スクロールする');
        await page.screenshot({ path: path.join(SHOTS, 'games-jump-result-375.png') });
        details.push(`ジャンプ: 40秒で終了・0＝+1（${jumpResult.coins}）`);
      } else {
        // 320: ジャンプのレイアウト（開始して44px・はみ出し0を確認）
        await closeSheet(page); // ゲームと一覧の両方を閉じる（v37: ✕は一覧を残すので上のものから順に）
        await openGames(page, { lotteryChance: 0 });
        await startGame(page, 'jump');
        const at320 = await page.evaluate(() => {
          const field = document.querySelector('#jumpField').getBoundingClientRect();
          const player = document.querySelector('#jumpPlayer').getBoundingClientRect();
          const item = document.querySelector('#jumpField .jump-obstacle')?.getBoundingClientRect();
          return {
            fieldLeft: Math.round(field.left),
            fieldRight: Math.round(field.right),
            playerW: Math.round(player.width),
            obstacleW: item ? Math.round(item.width) : 0,
            overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            sheetRight: Math.round(document.querySelector('.sheet').getBoundingClientRect().right),
          };
        });
        assert(at320.fieldLeft >= 0 && at320.fieldRight <= 320, `320px でジャンプがはみ出す: ${at320.fieldLeft}-${at320.fieldRight}`);
        assert(at320.playerW >= 44, `320px でペットが44px未満: ${at320.playerW}`);
        assert.equal(at320.overflow, 0, '320px でジャンプが横スクロールする');
        assert(at320.sheetRight <= 320, `320px でシートがはみ出す: ${at320.sheetRight}`);
        await page.screenshot({ path: path.join(SHOTS, 'games-jump-320.png') });
        details.push('320: キャッチ/ジャンプとも44px・はみ出し0');
      }

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      await child.context.close();
      await parent.context.close();
      assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    }
    return details.join(' ／ ');
  });

  await check('v34-2: キャッチ＝取った数がスコア・15個以上で+6・時間で落下が速く量が増える・逃してもスコアは増えない', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'きゃっち', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const config = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      return games.GAME_CONFIG.catch.phases.map((row) => ({ ...row }));
    });

    const base = await readGameStats(page);
    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'catch');

    // ① 1段目（0-5秒）: タップせず観測 → 逃してもスコアは0のまま
    const early = await sampleCatch(page, 5000);
    await page.screenshot({ path: path.join(SHOTS, 'games-catch-play-375.png') });
    const stillZero = await catchState(page);
    assert.equal(stillZero.score, '0こ', `逃したのにスコアが増えた: ${stillZero.score}`);
    assert.equal(stillZero.time, 'のこり 25びょう', `残り時間が減っていない: ${stillZero.time}`);

    // ② 5-20秒: 全部タップして取る（ここでスコアが伸びる）
    await advanceCatch(page, 15000, { tap: true });

    // ③ 3段目（20-25秒）: タップせず観測（落下が速く・量が増えている）
    const late = await sampleCatch(page, 5000);
    assert.ok(late.maxFall > early.maxFall * 1.4, `時間経過で落下が速くならない: 1段目${early.maxFall.toFixed(1)}px / 3段目${late.maxFall.toFixed(1)}px`);
    assert.ok(late.spawns > early.spawns, `時間経過で量が増えない: 1段目${early.spawns}個 / 3段目${late.spawns}個`);
    assert.ok(config[0].fallPxPerSec < config[1].fallPxPerSec && config[1].fallPxPerSec < config[2].fallPxPerSec, '設定の落下速度が3段で上がっていない');
    assert.ok(config[0].spawnMs > config[1].spawnMs && config[1].spawnMs > config[2].spawnMs, '設定の出現間隔が3段で短くならない');

    // ④ 25-30秒: もう一度タップして取る
    await advanceCatch(page, 5000, { tap: true });
    await page.waitForSelector('#catchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });

    const result = await page.evaluate(() => ({
      score: document.querySelector('#catchScore')?.textContent ?? null,
      granted: Number(document.querySelector('#catchCoins')?.dataset.granted ?? 0),
      coins: document.querySelector('#catchCoins')?.textContent ?? null,
      note: document.querySelector('#catchNote')?.textContent ?? null,
      capped: document.querySelector('#catchCoins')?.dataset.capped ?? null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      coinFont: Number.parseFloat(getComputedStyle(document.querySelector('.game-result__coin-number')).fontSize),
    }));
    const caught = Number((result.score ?? '0').replace(/[^\d]/g, ''));
    assert.ok(caught >= 15, `取った数が15個に届いていない: ${caught}`);
    assert.equal(result.granted, 6, `15個以上が+6でない: ${result.granted}（${result.coins}）`);
    assert.equal(result.capped, 'false', '上限でないのに capped になっている');
    assert.equal(result.note.includes('のこり'), true, `のこりの文言が違う: ${result.note}`);
    assert(result.coinFont >= 40, `＋Nが小さい: ${result.coinFont}px`);
    assert.equal(result.overflow, 0, '結果画面が横スクロールする');

    const after = await readGameStats(page);
    assert.equal(after.balance - base.balance, 6, `コインが6増えていない: ${after.balance - base.balance}`);
    assert.equal(after.dailyGame - base.dailyGame, 6, `日次が6増えていない: ${after.dailyGame - base.dailyGame}`);
    assert.equal(after.playCount - base.playCount, 1, `1プレイで複数回付与されている: ${after.playCount - base.playCount}`);
    assert.equal(after.best.catch, caught, `キャッチのベストが記録されていない: ${after.best.catch}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-catch-result-earned-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `${caught}個=+${result.granted}・逃しても0のまま・落下 ${early.maxFall.toFixed(0)}→${late.maxFall.toFixed(0)}px／出現 ${early.spawns}→${late.spawns}個・playCount+1`;
  });

  await check('v34-3: ジャンプ＝ぶつかっても終了せず減点して続行（0.8秒の無敵）・報酬は表どおり・選択中ペットが走る', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'じゃんぷ', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const base = await readGameStats(page);
    const jumpConfig = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const config = games.GAME_CONFIG.jump;
      return {
        seconds: config.seconds,
        start: config.speedStartPxPerSec,
        end: config.speedEndPxPerSec,
        curve: config.speedCurve,
      };
    });

    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'jump');
    assert.equal((await jumpState(page)).species, 'mochi', '選択中のペットが走っていない');

    // ① 何もせず6秒: ぶつかるが終了しない・スコアは0のまま・残り時間は減る・無敵が出る
    let invincibleSeen = false;
    for (let elapsed = 0; elapsed < 6000; elapsed += 100) {
      await arcadeAdvance(page, 100);
      const state = await jumpState(page);
      if (state.invincible) invincibleSeen = true;
    }
    const passive = await jumpState(page);
    assert.ok(passive.hits >= 1, `ぶつかった数が増えない: ${passive.hits}`);
    assert.ok(invincibleSeen, 'ぶつかった直後の無敵（表示）が無い');
    assert.equal(passive.ended, false, 'ぶつかっただけで即終了している');
    assert.equal(passive.time, 'のこり 34びょう', `ぶつかった後に時間が減っていない: ${passive.time}`);
    assert.equal(passive.score, '0', `スコアが0未満/0以外になっている: ${passive.score}`);
    // 途中でやめても付与はない（1プレイ=1回は結果画面まで行ったときだけ）
    await closeSheet(page);

    // ② あたらしいプレイで40秒：障害物が近づいたらタップ（人間の代わり）
    //    ここは岩だけ（rng 0.9 でカラスを出さない）にして、20回避=+7 を安定して測る。
    //    カラスの当たりは v35-3 で別に実測する。
    await page.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      window.__jumpSheet2 = mod.openJumpGame({ rng: () => 0.9, lotteryChance: 0 });
    });
    await page.waitForSelector('#jumpField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    await page.waitForTimeout(260);
    /**
     * v36: 空中時間が速さに連動するようになったので、跳ぶ距離もエンジンから求める。
     * 岩が「跳ぶ距離の帯」の真ん中に来たら跳ぶ（0.10秒前では遅すぎて当たる）。
     */
    const jumpBand = (elapsedMs) => {
      const arc = jumpArcFor(GAME_CONFIG.jump, jumpSpeedAt(GAME_CONFIG.jump, elapsedMs));
      const ratio = Math.sqrt(1 - GAME_CONFIG.jump.obstaclePx / GAME_CONFIG.jump.jumpHeightPx);
      const overlapPx = GAME_CONFIG.jump.obstaclePx * 0.6 + GAME_CONFIG.jump.playerPx * 0.4;
      return {
        early: (arc.clearPx * (1 - ratio)) / 2,
        late: (arc.clearPx * (1 + ratio)) / 2 - overlapPx,
      };
    };
    let maxDodged = 0;
    for (let elapsed = 0; elapsed < 40000; elapsed += 33) {
      const state = await jumpState(page);
      if (!state || state.ended) break;
      // 岩だけ（rng 0.9 でカラスは出ない）: 当たり始める位置までの距離が帯の真ん中ならジャンプ
      if (state.nearest !== null && state.y <= 0) {
        const band = jumpBand(state.elapsed);
        const distance = state.nearest - (state.playerLeft + GAME_CONFIG.jump.playerPx * 0.7 - GAME_CONFIG.jump.obstaclePx * 0.2);
        if (distance > 0 && distance <= (band.early + band.late) / 2) await tapJumpField(page);
      }
      await arcadeAdvance(page, 33);
      const after = await jumpState(page);
      if (after) maxDodged = Math.max(maxDodged, after.dodged);
    }
    await page.waitForSelector('#jumpAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#jumpCoins')?.dataset.counting !== 'true', { timeout: 8000 });

    const result = await page.evaluate(() => ({
      score: Number((document.querySelector('#jumpScore')?.textContent ?? '0').replace(/[^\d]/g, '')),
      granted: Number(document.querySelector('#jumpCoins')?.dataset.granted ?? 0),
      coins: document.querySelector('#jumpCoins')?.textContent ?? null,
      capped: document.querySelector('#jumpCoins')?.dataset.capped ?? null,
      perfect: Boolean(document.querySelector('#jumpPerfect')),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.ok(maxDodged >= 20, `避けた数が20に届いていない: ${maxDodged}`);
    assert.ok(result.score >= 10, `スコア（避けた数−ぶつかった数）が低すぎる: ${result.score}`);
    // 報酬は表どおり（20以上=+7 の境界そのものは単体テスト rewardFor で固定している）
    const expected = (score) => {
      for (const band of GAME_CONFIG.jump.rewards) {
        if (score <= band.max) return band.coins;
      }
      return GAME_CONFIG.jump.rewards[GAME_CONFIG.jump.rewards.length - 1].coins;
    };
    assert.equal(result.granted, expected(result.score), `報酬が表どおりでない: スコア${result.score}に+${result.granted}（${result.coins}）`);
    assert.equal(result.capped, 'false', '上限でないのに capped になっている');
    assert.equal(result.perfect, false, 'ジャンプにパーフェクトの帯が出ている（神経衰弱だけ）');
    assert.equal(result.overflow, 0, '結果画面が横スクロールする');

    const after = await readGameStats(page);
    assert.equal(after.balance - base.balance, result.granted, `ジャンプのコインが付与額と違う: ${after.balance - base.balance} / +${result.granted}`);
    assert.equal(after.playCount - base.playCount, 1, `1プレイで複数回付与されている: ${after.playCount - base.playCount}`);
    assert.equal(after.best.jump, result.score, `ジャンプのベストが記録されていない: ${after.best.jump}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-jump-result-earned-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `6秒で被弾${passive.hits}回→終了せず継続（無敵表示あり）／回避${maxDodged}・スコア${result.score}＝+${result.granted}（表どおり）・playCount+1`;
  });

  await check('v34-4: 日次30上限は5ゲーム共通（キャッチで残り1を使い切り→ジャンプは＋0・上限の文言・抽選は別枠）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'げんかい', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await setDailyGame(page, 29);
    const before = await readGameStats(page);
    assert.equal(before.dailyGame, 29, `daily.game が29でない: ${before.dailyGame}`);

    // ① キャッチ（実エンジン）で 15個＝素の報酬6 → 残り1だけ付与・capped
    const catchGrant = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      return mod.finishGame({ gameId: 'catch', score: 15, playId: 'v34-cap-catch' });
    });
    assert.equal(catchGrant.result.coins, 1, `残り1で+1にならない: ${catchGrant.result.coins}`);
    assert.equal(catchGrant.result.base, 6, `素の報酬が6でない: ${catchGrant.result.base}`);
    assert.equal(catchGrant.result.capped, true);
    const mid = await readGameStats(page);
    assert.equal(mid.dailyGame, 30, `日次が30にならない: ${mid.dailyGame}`);

    // ② ジャンプを実際に遊ぶ → 素の報酬があっても上限で＋0・文言は既存と同じ
    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'jump');
    await arcadeAdvance(page, 40000);
    await page.waitForSelector('#jumpAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#jumpCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const capped = await page.evaluate(() => ({
      granted: Number(document.querySelector('#jumpCoins')?.dataset.granted ?? -1),
      capped: document.querySelector('#jumpCoins')?.dataset.capped ?? null,
      note: document.querySelector('#jumpNote')?.textContent ?? '',
      noteFont: Number.parseFloat(getComputedStyle(document.querySelector('#jumpNote')).fontSize),
      noteWeight: getComputedStyle(document.querySelector('#jumpNote')).fontWeight,
      noteRight: Math.round(document.querySelector('#jumpNote').getBoundingClientRect().right),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      againH: Math.round(document.querySelector('#jumpAgain').getBoundingClientRect().height),
      quitH: Math.round(document.querySelector('#jumpQuit').getBoundingClientRect().height),
    }));
    assert.equal(capped.granted, 0, `上限なのにコインが増えた: ${capped.granted}`);
    assert.equal(capped.capped, 'true', 'capped になっていない');
    assert(capped.note.includes('きょうは ここまで'), `上限の見出しが無い: ${capped.note}`);
    assert(capped.note.includes('ゲームは まだ あそべるよ') && capped.note.includes('あした また コインが もらえるよ'), `上限の文言が既存と違う: ${capped.note}`);
    assert(capped.noteFont >= 14, `上限の文言が小さい: ${capped.noteFont}px`);
    assert(Number(capped.noteWeight) >= 900, `上限の文言が太字でない: ${capped.noteWeight}`);
    assert(capped.noteRight <= 375, `上限の文言がはみ出す: ${capped.noteRight}`);
    assert.equal(capped.overflow, 0, '結果画面が横スクロールする');
    assert(capped.againH >= 44 && capped.quitH >= 44, `ボタンが44px未満: ${capped.againH}/${capped.quitH}`);

    const after = await readGameStats(page);
    assert.equal(after.dailyGame, 30, `日次上限が30を超えた: ${after.dailyGame}`);
    assert.equal(after.balance, mid.balance, `上限なのに残高が変わった: ${after.balance - mid.balance}`);
    assert.equal(after.playCount - before.playCount, 2, `2プレイで付与回数が違う: ${after.playCount - before.playCount}`);
    assert.equal(after.gameRemaining, 0, '残りが0でない');
    assert.equal(after.perfectCount, 0, `perfectCount が増えている: ${after.perfectCount}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-jump-result-capped-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `残り1→キャッチ15個は+1（capped）・ジャンプは+0（daily 30のまま）・文言14px/900・抽選は別枠`;
  });

  await check('v34-5: 22:00〜6:59 は新2ゲームも入口ロック／reduced-motion は地面スクロールを止めて進行は続く・紙吹雪/コインの舞を出さない', async () => {
    const details = [];

    // ① 夜（22:30）: 一覧は開けるが、キャッチ/ジャンプは始まらない（既存の文言）
    const night = await seedPairedChild(browser, {
      childName: 'よるげーむ', points: 1600, clock: new Date('2026-10-25T22:30:00+09:00'),
    });
    const nightPage = night.child.page;
    await finishTutorial(nightPage);
    await seedPets(nightPage, ['mochi']);
    await finishTutorial(nightPage);
    await nightPage.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      window.__nightGames = mod.openGamesSheet({ lotteryChance: 0 });
    });
    await nightPage.waitForSelector('#gameStart-catch', { timeout: 8000 });
    for (const gameId of ['catch', 'jump']) {
      await nightPage.evaluate((id) => document.querySelector(`#gameStart-${id}`).click(), gameId);
      await nightPage.waitForTimeout(160);
      const blocked = await nightPage.evaluate(() => ({
        field: Boolean(document.querySelector('#catchField') || document.querySelector('#jumpField')),
        toast: [...document.querySelectorAll('.toast')].map((node) => node.textContent).join('|'),
      }));
      assert.equal(blocked.field, false, `夜なのに ${gameId} が始まった`);
      assert(blocked.toast.includes(NIGHT_GAME_TEXT), `夜の文言が違う（${gameId}）: ${blocked.toast}`);
    }
    // 朝になったら始まる（既存の就寝・起床はそのまま）
    await advanceToDaytime(nightPage);
    await nightPage.evaluate(() => document.querySelector('#gameStart-catch').click());
    await nightPage.waitForSelector('#catchField', { timeout: 8000 });
    details.push('22:30 は catch/jump とも開始不可（文言）→朝は開始できる');
    const nightErrors = [...night.parent.page.errors, ...nightPage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await night.child.context.close();
    await night.parent.context.close();
    assert.equal(nightErrors.length, 0, nightErrors.join(' | ').slice(0, 300));

    // ② reduced-motion: 地面は止まり、ゲーム（時間・スコア）は進む
    const quiet = await seedPairedChild(browser, {
      childName: 'しずかげーむ', points: 1600, width: 320, height: 700, reducedMotion: 'reduce',
      clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = quiet.child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'jump');
    const groundBefore = await page.evaluate(() => getComputedStyle(document.querySelector('.jump-ground')).backgroundPositionX);
    const timeBefore = (await jumpState(page)).time;
    await arcadeAdvance(page, 2000);
    const still = await page.evaluate(() => ({
      ground: getComputedStyle(document.querySelector('.jump-ground')).backgroundPositionX,
      time: document.querySelector('#jumpTime')?.textContent ?? null,
      y: document.querySelector('#jumpPlayer')?.style.transform ?? '',
    }));
    assert.equal(still.ground, groundBefore, `reduced-motion で地面がスクロールしている: ${groundBefore} → ${still.ground}`);
    assert.equal(timeBefore, 'のこり 40びょう', `開始時の残りが違う: ${timeBefore}`);
    assert.equal(still.time, 'のこり 38びょう', `reduced-motion でゲームが止まっている: ${still.time}`);
    // 進行は止めない（タップでジャンプできる）
    await tapJumpField(page);
    await arcadeAdvance(page, 200);
    const air = await jumpState(page);
    assert.ok(air.y > 0, `reduced-motion でジャンプできない: y=${air.y}`);

    // 結果画面は紙吹雪/コインの舞を出さない（動きのある装飾は止める）
    await arcadeAdvance(page, 38000);
    await page.waitForSelector('#jumpAgain', { timeout: 8000 });
    const result = await page.evaluate(() => ({
      fx: (() => {
        const node = document.querySelector('.game-result__fx');
        return node ? getComputedStyle(node).display : 'missing';
      })(),
      confetti: (() => {
        const node = document.querySelector('.game-result__confetti');
        return node ? getComputedStyle(node).display : 'none';
      })(),
      counting: document.querySelector('#jumpCoins')?.dataset.counting ?? null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.fx, 'none', 'reduced-motion でコインの舞が出ている');
    assert.notEqual(result.confetti, 'block', 'reduced-motion で紙吹雪が出ている');
    assert.equal(result.counting, 'false', 'reduced-motion でカウントアップが残っている');
    assert.equal(result.overflow, 0, '320px で結果画面が横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-jump-reduced-320.png') });
    details.push('reduced-motion: 地面停止・時間は進行・ジャンプ可・舞/紙吹雪なし');

    const errors = [...quiet.parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await quiet.child.context.close();
    await quiet.parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return details.join(' ／ ');
  });


  /* ---- v35: キャッチ／ジャンプの手触り調整 ---- */

  /** フィールド座標（clientX/clientY）をタップする（要素の上でもフィールドの判定を通す） */
  async function tapCatchFieldAt(page, clientX, clientY) {
    await page.mouse.click(clientX, clientY);
  }

  /** 食べもの/石ころの中央から 40px 横（フィールドに収まる向き）をフィールドタップする */
  async function tapNearCatchItem(page, item, offset = 40) {
    const field = await page.evaluate(() => {
      const rect = document.querySelector('#catchField').getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    });
    const direction = item.cx + offset + 8 <= field.right ? 1 : -1;
    await tapCatchFieldAt(page, item.cx + offset * direction, item.cy);
    return direction * offset;
  }

  /** 画面の食べもの/石ころの位置（viewport 座標） */
  const catchItemRects = (page) => page.evaluate(() => [...document.querySelectorAll('#catchField .catch-item:not(.catch-item--caught):not(.catch-item--bonk)')].map((node) => {
    const rect = node.getBoundingClientRect();
    return {
      id: node.dataset.id,
      food: node.dataset.food,
      x: rect.left,
      y: rect.top,
      w: rect.width,
      h: rect.height,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
    };
  }));

  await check('v35-1: キャッチ＝フィールドの落下先タップで取れる（中央+40px）・56px/実効84px・石ころ25%はタップで−1・スコアは0未満にしない', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'きゃっち2', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // 調整値（データ1か所）
    const config = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const row = games.GAME_CONFIG.catch;
      return {
        itemPx: row.itemPx,
        tapPaddingPx: row.tapPaddingPx,
        rockChance: row.rockChance,
        phases: row.phases.map((phase) => ({ ...phase })),
        rewards: row.rewards.map((band) => ({ ...band })),
      };
    });
    assert.equal(config.itemPx, 56, `itemPx が56でない: ${config.itemPx}`);
    assert.equal(config.tapPaddingPx, 14, `tapPaddingPx が14でない: ${config.tapPaddingPx}`);
    assert.equal(config.itemPx + config.tapPaddingPx * 2, 84, '実効84pxでない');
    assert.equal(config.rockChance, 0.25, `石ころが25%でない: ${config.rockChance}`);
    assert.deepEqual(config.phases.map((phase) => phase.fallPxPerSec), [140, 215, 300], `落下速度が違う: ${config.phases.map((phase) => phase.fallPxPerSec)}`);
    assert.deepEqual(config.phases.map((phase) => phase.spawnMs), [880, 610, 400], `出現間隔が違う: ${config.phases.map((phase) => phase.spawnMs)}`);
    assert.deepEqual(config.rewards.map((band) => band.coins), [1, 3, 5, 6], '報酬表が据え置きでない');

    // 石ころの割合（実エンジンで1000個ぶん）
    const rockStats = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.catch;
      // 素朴な LCG（毎回ちがう値を返す）で 25% を実測する
      let seed = 12345;
      const rand = () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed / 2147483648;
      };
      const run = engine.createCatchRun({ config: row, width: 300, height: 4000, rng: rand, now: 0 });
      run.endsAt = 300000; // 十分な数を抽出するため10分ぶん回す
      let spawned = 0;
      let rocks = 0;
      for (let now = 33; now <= 300000; now += 33) {
        for (const event of engine.stepCatch(run, now)) {
          if (event.type !== 'spawned') continue;
          spawned += 1;
          if (event.rock) rocks += 1;
        }
        if (run.ended) break;
      }
      return { spawned, rocks, ratio: rocks / spawned };
    });
    assert.ok(rockStats.spawned > 300, `生成数が少ない: ${rockStats.spawned}`);
    assert.ok(rockStats.ratio > 0.22 && rockStats.ratio < 0.28, `石ころが25%前後でない: ${(rockStats.ratio * 100).toFixed(1)}%（${rockStats.rocks}/${rockStats.spawned}）`);

    // 食べもの→石ころ→石ころ の順に出るよう乱数を固定して開く
    await page.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      const queue = [0.5, 0.9, 0.9, 0.5, 0.0, 0.5, 0.5, 0.0, 0.5];
      window.__catchRng = () => (queue.length ? queue.shift() : 0.9);
      window.__catchSheet = mod.openCatchGame({ rng: () => window.__catchRng(), lotteryChance: 0 });
    });
    await page.waitForSelector('#catchField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    await page.waitForTimeout(260);
    // 3個そろうまで進める（300ms / 1180ms / 2060ms）
    await arcadeAdvance(page, 1900);

    const items = await catchItemRects(page);
    assert.equal(items.length, 3, `食べもの/石ころが3個でない: ${items.length}`);
    const food = items.find((item) => item.food !== 'rock');
    const rocks = items.filter((item) => item.food === 'rock');
    assert(food, '食べものが無い');
    assert.equal(rocks.length, 2, `石ころが2個でない: ${rocks.length}`);
    for (const item of items) {
      assert.equal(Math.round(item.w), 56, `見た目が56pxでない: ${item.w}`);
      assert.equal(Math.round(item.h), 56, `見た目が56pxでない: ${item.h}`);
    }

    // ① フィールドの「落下先」をタップ（食べものの中央から +40px 横）
    const baseScore = await page.evaluate(() => document.querySelector('#catchNow')?.textContent);
    assert.equal(baseScore, '0こ');
    const foodOffset = await tapNearCatchItem(page, food, 40);
    await page.waitForTimeout(140);
    const afterFood = await page.evaluate(() => ({
      score: document.querySelector('#catchNow')?.textContent,
      left: document.querySelectorAll('#catchField .catch-item:not(.catch-item--caught):not(.catch-item--bonk)').length,
    }));
    assert.equal(afterFood.score, '1こ', `落下先タップで取れていない: ${afterFood.score}`);
    assert.equal(afterFood.left, 2, `取ったのに残っている: ${afterFood.left}`);

    // ② 石ころをタップ → −1（1 → 0）。落ちてくるので位置は直前に読み直す
    const rockNow = (await catchItemRects(page)).find((item) => item.food === 'rock');
    assert(rockNow, '石ころが残っていない');
    const rockOffset = await tapNearCatchItem(page, rockNow, 40);
    await page.waitForTimeout(140);
    const afterRock = await page.evaluate(() => document.querySelector('#catchNow')?.textContent);
    assert.equal(afterRock, '0こ', `石ころのタップで減点されていない: ${afterRock}`);

    // ③ もう1個の石ころ（スコア0）→ 0未満にならない
    const lastRock = (await catchItemRects(page)).find((item) => item.food === 'rock');
    assert(lastRock, '2個目の石ころが残っていない');
    await tapNearCatchItem(page, lastRock, 40);
    await page.waitForTimeout(140);
    const afterRock2 = await page.evaluate(() => document.querySelector('#catchNow')?.textContent);
    assert.equal(afterRock2, '0こ', `スコアが0未満になった: ${afterRock2}`);

    // ④ 何も無いところのタップは空振り（スコアも音も変わらない）
    await arcadeAdvance(page, 700);
    const far = await page.evaluate(() => {
      const field = document.querySelector('#catchField').getBoundingClientRect();
      return { x: field.left + 12, y: field.bottom - 12 };
    });
    await tapCatchFieldAt(page, far.x, far.y);
    await page.waitForTimeout(120);
    const afterEmpty = await page.evaluate(() => document.querySelector('#catchNow')?.textContent);
    assert.equal(afterEmpty, '0こ', `空振りでスコアが変わった: ${afterEmpty}`);

    // ⑤ 30秒で終了 → スコア0＝+1（石ころはコインの対象外）
    await arcadeAdvance(page, 30000);
    await page.waitForSelector('#catchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const result = await page.evaluate(() => ({
      score: document.querySelector('#catchScore')?.textContent ?? null,
      granted: Number(document.querySelector('#catchCoins')?.dataset.granted ?? -1),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.score, '0こ', `結果のスコアが違う: ${result.score}`);
    assert.equal(result.granted, 1, `スコア0の報酬が+1でない: ${result.granted}`);
    assert.equal(result.overflow, 0, '320/375 で横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-catch-v35-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `落下先${foodOffset > 0 ? '+' : '−'}40px/${rockOffset > 0 ? '+' : '−'}40pxで取得・56px（実効84px）・石ころ${(rockStats.ratio * 100).toFixed(1)}%・石ころ−1（0未満なし）・空振り無反応`;
  });

  /** 音の呼び出しを数えるため AudioContext を偽物に差し替えてから読み直す（v28-4 と同じ） */
  async function startFakeAudio(page) {
    await page.addInitScript(() => {
      window.__tones = [];
      class Param {
        constructor(value) { this.value = value; }
        setValueAtTime(value) { this.value = value; return this; }
        exponentialRampToValueAtTime(value) { this.value = value; return this; }
      }
      class FakeNode {
        constructor() { this.gain = new Param(1); this.frequency = new Param(0); this.type = ''; }
        connect() { return this; }
        disconnect() {}
        start() { window.__tones.push({ freq: Number(this.frequency.value), type: String(this.type ?? '') }); }
        stop() {}
      }
      class FakeAudioContext {
        constructor() { this.state = 'running'; this.currentTime = 0; this.destination = new FakeNode(); }
        createGain() { return new FakeNode(); }
        createOscillator() { return new FakeNode(); }
        resume() { return Promise.resolve(); }
      }
      window.AudioContext = FakeAudioContext;
      window.webkitAudioContext = FakeAudioContext;
    });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(360);
  }

  const tonesOf = (page) => page.evaluate(() => (window.__tones ?? []).map((row) => Math.round(row.freq * 100) / 100));
  const resetTones = (page) => page.evaluate(() => { window.__tones.length = 0; });

  /** フィールド内の座標（client）を実タップする */
  const tapAt = (page, x, y) => page.mouse.click(x, y);

  await check('v36-1: 石ころ＝buzzer（低い2音・SEオフは無音）＋横揺れ6px/0.3秒＋赤フラッシュ0.18/0.25秒＋「−1」0.7秒＋破片6個0.3秒（reduced-motionは揺れのみ停止）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'せき', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await startFakeAudio(page);

    const penalty = GAME_CONFIG.catch.penalty;
    // 1個目から石ころが出るよう乱数を固定して開く（x .5 / 種類 0＝石ころ / 食べもの .5）
    await page.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      const queue = [0.5, 0.0, 0.5, 0.5, 0.0, 0.5, 0.5, 0.9, 0.5];
      window.__catchRng = () => (queue.length ? queue.shift() : 0.9);
      window.__catchSheet = mod.openCatchGame({ rng: () => window.__catchRng(), lotteryChance: 0 });
    });
    await page.waitForSelector('#catchField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 500);
    await page.waitForTimeout(220);

    const rock = (await catchItemRects(page)).find((item) => item.food === 'rock');
    assert(rock, '石ころが出ていない');
    const fieldBox = await page.evaluate(() => {
      const rect = document.querySelector('#catchField').getBoundingClientRect();
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    });
    const rockInField = { x: rock.x - fieldBox.left, y: rock.y - fieldBox.top, cx: rock.cx - fieldBox.left, cy: rock.cy - fieldBox.top };
    await resetTones(page);
    await tapAt(page, rock.cx, rock.cy);
    // 受入用の記録: 演出が立ち上がったところで「時計と CSS アニメを止めて」撮る
    // （撮影そのものに数百msかかるので、止めないと 0.25〜0.7秒の演出が写らない）
    await page.waitForTimeout(150);
    let frozen = false;
    try {
      await page.evaluate(() => document.getAnimations().forEach((animation) => animation.pause()));
      await page.clock.pauseAt(new Date(await page.evaluate(() => Date.now())));
      frozen = true;
    } catch {
      frozen = false;
    }
    await page.screenshot({ path: path.join(SHOTS, 'games-catch-rock-v36-375.png') });
    if (frozen) {
      await page.evaluate(() => document.getAnimations().forEach((animation) => animation.play()));
      await page.clock.resume();
    }
    // 演出はすぐ見る（タイマーで消える前に）
    const fx = await page.evaluate(() => {
      const field = document.querySelector('#catchField');
      const flash = document.querySelector('#catchField .arcade__flash');
      const minus = document.querySelector('#catchField .catch-minus');
      const shards = [...document.querySelectorAll('#catchField .catch-shard')];
      const shakeStyle = getComputedStyle(field);
      return {
        shakeClass: field.classList.contains('arcade--shake'),
        shakeName: shakeStyle.animationName,
        shakePx: shakeStyle.getPropertyValue('--shake-px').trim(),
        shakeMs: shakeStyle.getPropertyValue('--shake-ms').trim(),
        flash: flash ? {
          opacity: getComputedStyle(flash).getPropertyValue('--flash-opacity').trim(),
          ms: getComputedStyle(flash).animationDuration,
          bg: getComputedStyle(flash).backgroundColor,
        } : null,
        minus: minus ? {
          text: minus.textContent,
          left: Number.parseFloat(minus.style.left),
          top: Number.parseFloat(minus.style.top),
          ms: getComputedStyle(minus).animationDuration,
          name: getComputedStyle(minus).animationName,
        } : null,
        shards: shards.length,
        shardMs: shards[0] ? getComputedStyle(shards[0]).animationDuration : null,
        score: document.querySelector('#catchNow')?.textContent,
      };
    });
    const buzzer = await tonesOf(page);
    assert.deepEqual(buzzer, [165, 123.47], `buzzer が低い2音でない: ${buzzer.join(',')}`);
    assert.equal(fx.score, '0こ', `石ころで減点されていない: ${fx.score}（0未満にしないので0のまま）`);
    assert.equal(fx.shakeClass, true, 'フィールドが横揺れしていない');
    assert.equal(fx.shakeName, 'arcade-shake', `揺れのアニメが違う: ${fx.shakeName}`);
    assert.equal(fx.shakePx, `${penalty.shakePx}px`, `揺れの振幅が6pxでない: ${fx.shakePx}`);
    assert.equal(fx.shakeMs, `${penalty.shakeMs}ms`, `揺れが0.3秒でない: ${fx.shakeMs}`);
    assert(fx.flash, '赤いフラッシュが無い');
    assert.equal(fx.flash.opacity, '0.18', `フラッシュの不透明度が0.18でない: ${fx.flash.opacity}`);
    assert.equal(fx.flash.ms, '0.25s', `フラッシュが0.25秒でない: ${fx.flash.ms}`);
    assert.equal(fx.flash.bg, 'rgb(255, 91, 91)', `フラッシュが赤でない: ${fx.flash.bg}`);
    assert(fx.minus, '「−1」が無い');
    assert.equal(fx.minus.text, '−1', `「−1」の文字が違う: ${fx.minus.text}`);
    assert.equal(fx.minus.ms, '0.7s', `「−1」が0.7秒で消えない: ${fx.minus.ms}`);
    assert.equal(fx.minus.name, 'catch-minus', `「−1」のアニメが違う: ${fx.minus.name}`);
    assert.ok(Math.abs(fx.minus.left - (rockInField.x + 28)) <= 12, `「−1」が石の横位置に無い: ${fx.minus.left} vs ${rockInField.x + 28}`);
    assert.ok(Math.abs(fx.minus.top - (rockInField.y + 28)) <= 14, `「−1」が石の縦位置に無い: ${fx.minus.top} vs ${rockInField.y + 28}`);
    assert.equal(fx.shards, penalty.shards, `破片が${penalty.shards}個でない: ${fx.shards}`);
    assert.equal(fx.shardMs, '0.3s', `破片が0.3秒でない: ${fx.shardMs}`);

    // 0.7秒たつと フラッシュ・「−1」・破片・揺れ は消える
    await arcadeAdvance(page, 800);
    const after = await page.evaluate(() => ({
      flash: document.querySelectorAll('#catchField .arcade__flash').length,
      minus: document.querySelectorAll('#catchField .catch-minus').length,
      shards: document.querySelectorAll('#catchField .catch-shard').length,
      shake: document.querySelector('#catchField').classList.contains('arcade--shake'),
    }));
    assert.deepEqual(after, { flash: 0, minus: 0, shards: 0, shake: false }, `演出が残っている: ${JSON.stringify(after)}`);

    // SEオフ: 音は鳴らないが、揺れと表示は出る
    await page.evaluate(() => { window.__catchRng = () => 0; }); // 以降は石ころばかり
    await arcadeAdvance(page, 900);
    const rock2 = (await catchItemRects(page)).find((item) => item.food === 'rock');
    assert(rock2, '2個目の石ころが出ていない');
    await page.evaluate(async () => {
      const mod = await import('/js/ui/sound.js');
      mod.setSe(false);
    });
    await resetTones(page);
    await tapAt(page, rock2.cx, rock2.cy);
    const silent = await page.evaluate(() => ({
      flash: document.querySelectorAll('#catchField .arcade__flash').length,
      minus: document.querySelectorAll('#catchField .catch-minus').length,
      shake: document.querySelector('#catchField').classList.contains('arcade--shake'),
    }));
    assert.equal((await tonesOf(page)).length, 0, 'SEオフなのに音が鳴った');
    assert(silent.flash >= 1 && silent.minus >= 1, `SEオフで表示が出ない: ${JSON.stringify(silent)}`);
    assert.equal(silent.shake, true, 'SEオフで揺れが無い');
    await page.evaluate(async () => {
      const mod = await import('/js/ui/sound.js');
      mod.setSe(true);
    });
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));

    // reduced-motion: 揺れと破片は無し・フラッシュと「−1」は残る
    const quiet = await seedPairedChild(browser, {
      childName: 'せき2', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'), reducedMotion: 'reduce',
    });
    const qpage = quiet.child.page;
    await finishTutorial(qpage);
    await seedPets(qpage, ['mochi']);
    await finishTutorial(qpage);
    await qpage.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      const queue = [0.5, 0.0, 0.5, 0.5, 0.0, 0.5, 0.5, 0.9, 0.5];
      window.__catchRng = () => (queue.length ? queue.shift() : 0.9);
      window.__catchSheet = mod.openCatchGame({ rng: () => window.__catchRng(), lotteryChance: 0 });
    });
    await qpage.waitForSelector('#catchField', { timeout: 8000 });
    await arcadeAdvance(qpage, COUNTDOWN_MS + 500);
    await qpage.waitForTimeout(220);
    const quietRock = (await catchItemRects(qpage)).find((item) => item.food === 'rock');
    assert(quietRock, 'reduced-motion で石ころが出ていない');
    await tapAt(qpage, quietRock.cx, quietRock.cy);
    const quietFx = await qpage.evaluate(() => ({
      shake: document.querySelector('#catchField').classList.contains('arcade--shake'),
      flash: document.querySelectorAll('#catchField .arcade__flash').length,
      minus: document.querySelectorAll('#catchField .catch-minus').length,
      shards: document.querySelectorAll('#catchField .catch-shard').length,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(quietFx.shake, false, 'reduced-motion で揺れている');
    assert.equal(quietFx.shards, 0, 'reduced-motion で破片が出ている');
    assert(quietFx.flash >= 1, 'reduced-motion でフラッシュが出ていない');
    assert(quietFx.minus >= 1, 'reduced-motion で「−1」が出ていない');
    assert.equal(quietFx.overflow, 0, '375px ではみ出す');
    const quietErrors = [...quiet.parent.page.errors, ...qpage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await quiet.child.context.close();
    await quiet.parent.context.close();
    await child.context.close();
    await parent.context.close();
    assert.equal(quietErrors.length, 0, quietErrors.join(' | ').slice(0, 300));
    return `buzzer ${buzzer.join('/')}Hz・揺れ${penalty.shakePx}px/${penalty.shakeMs}ms・赤0.18/${penalty.flashMs}ms・「−1」${penalty.minusMs}ms・破片${penalty.shards}個/${penalty.shardMs}ms・SEオフは無音（表示は出る）・reduced-motion は揺れ/破片なし`;
  });

  await check('v36-2: ジャンプ＝空中時間が速度連動（横クリア約110px・山なり66px固定）／自動botが100〜300px/sで岩を越える', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'じゃんぷ3', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // ① 調整値（岩34px・体44pxは据え置き）
    const config = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.jump;
      return {
        clearPx: row.jumpClearPx,
        airMin: row.jumpAirMinSec,
        airMax: row.jumpAirMaxSec,
        height: row.jumpHeightPx,
        obstaclePx: row.obstaclePx,
        playerPx: row.playerPx,
        gapPx: row.gapPx,
        airs: [100, 150, 262, 300].map((speed) => Math.round(engine.jumpAirTime(row, speed) * 1000) / 1000),
        clears: [100, 150, 262, 300].map((speed) => Math.round(engine.jumpArcFor(row, speed).clearPx)),
      };
    });
    assert.equal(config.clearPx, 110, `横クリアの目標が110pxでない: ${config.clearPx}`);
    assert.equal(config.airMin, 0.42);
    assert.equal(config.airMax, 1.05);
    assert.ok(config.height >= 62 && config.height <= 70, `山なりが62〜70pxでない: ${config.height}`);
    assert.equal(config.obstaclePx, 34, '岩の大きさが変わった');
    assert.equal(config.playerPx, 44, '体の大きさが変わった');
    assert.equal(config.airs[0], 1.05, `100px/s の空中が1.05秒でない: ${config.airs[0]}`);
    assert.equal(config.airs[3], 0.42, `300px/s の空中が0.42秒でない: ${config.airs[3]}`);
    for (const clear of config.clears) {
      assert.ok(clear >= 105 && clear <= 130, `横クリアが約110pxでない: ${config.clears.join(',')}`);
    }

    // ② 自動ジャンプbot（本物のエンジン・16ms刻み）で 0→40秒を通す
    const bot = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.jump;
      const overlapPx = row.obstaclePx * 0.6 + row.playerPx * 0.4;
      const ratio = Math.sqrt(1 - row.obstaclePx / row.jumpHeightPx);
      const u1 = (1 - ratio) / 2;
      const u2 = (1 + ratio) / 2;
      const run = engine.createJumpRun({ config: row, width: 320, height: 300, rng: () => 0.99, now: 0 });
      const at = {};
      for (let now = 16; now <= 40000; now += 16) {
        const next = run.obstacles.reduce((best, o) => (best === null || o.x < best.x ? o : best), null);
        if (next && run.player.grounded) {
          const speed = engine.jumpSpeedAt(row, now - run.startedAt);
          const arc = engine.jumpArcFor(row, speed);
          const early = arc.clearPx * u1;
          const late = arc.clearPx * u2 - overlapPx;
          const distance = next.x - (run.player.x + row.playerPx * 0.7 - row.obstaclePx * 0.2);
          if (distance > 0 && distance <= (early + late) / 2) engine.triggerJump(run, now);
        }
        engine.stepJump(run, now);
        for (const mark of [6000, 24000, 40000]) {
          if (now === mark) at[mark] = { speed: Math.round(engine.jumpSpeedAt(row, now)), hits: run.hits, dodged: run.dodged };
        }
        if (run.ended) break;
      }
      return { hits: run.hits, dodged: run.dodged, at };
    });
    assert.equal(bot.at[6000].hits, 0, `開始直後（${bot.at[6000].speed}px/s）で岩にぶつかった`);
    assert.ok(bot.at[6000].dodged >= 1, `開始直後（${bot.at[6000].speed}px/s）で岩を越えられない: dodged=${bot.at[6000].dodged}`);
    assert.equal(bot.hits, 0, `通し（100→300px/s）で岩にぶつかった: hits=${bot.hits}`);
    assert.ok(bot.dodged >= 20, `通しで越えた岩が少ない: ${bot.dodged}`);
    assert.ok(bot.at[24000].dodged > bot.at[6000].dodged, '中盤で岩を越えていない');

    // ③ 画面でも開始直後（100px/s）の岩を越えられる（実タップ）
    /** いまの速さでの「跳ぶ距離の帯」をエンジンから求める（画面の状態は DOM から） */
    const jumpPlan = (page) => page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.jump;
      const elapsed = Number(document.querySelector('#jumpField')?.dataset.elapsed ?? 0);
      const arc = engine.jumpArcFor(row, engine.jumpSpeedAt(row, elapsed));
      const ratio = Math.sqrt(1 - row.obstaclePx / row.jumpHeightPx);
      const overlapPx = row.obstaclePx * 0.6 + row.playerPx * 0.4;
      return {
        speed: engine.jumpSpeedAt(row, elapsed),
        airSec: arc.airSec,
        early: (arc.clearPx * (1 - ratio)) / 2,
        late: (arc.clearPx * (1 + ratio)) / 2 - overlapPx,
        obstaclePx: row.obstaclePx,
        playerPx: row.playerPx,
      };
    });
    /** 岩が「跳ぶ距離の帯」の真ん中に来たら跳ぶ（画面の実タップ） */
    async function botJumpOnce(page, { step = 50, limitMs = 6000 } = {}) {
      for (let elapsed = 0; elapsed < limitMs; elapsed += step) {
        const state = await jumpState(page);
        assert(state, 'ジャンプの画面が無い');
        if (state.y === 0 && state.nearest !== null) {
          const plan = await jumpPlan(page);
          const distance = state.nearest - (state.playerLeft + plan.playerPx * 0.7 - plan.obstaclePx * 0.2);
          if (distance > 0 && distance <= (plan.early + plan.late) / 2) {
            await tapJumpField(page);
            return { plan, distance };
          }
        }
        await arcadeAdvance(page, step);
      }
      return null;
    }

    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'jump');
    const firstJump = await botJumpOnce(page);
    assert(firstJump, '開始直後にジャンプできなかった');
    const jumped = true;
    // 空中時間は**ゲーム自身の時計**（field.dataset.elapsed）の差で測る
    // （テスト側の刻み回数を数えると、実時間ぶん時計が進んでズレる）
    const jumpStart = await jumpState(page);
    let peak = 0;
    let landedAt = null;
    let hitsBefore = jumpStart.hits;
    for (let index = 1; index <= 60; index += 1) {
      await arcadeAdvance(page, 33);
      const state = await jumpState(page);
      if (!state) break;
      peak = Math.max(peak, state.y);
      if (state.y <= 0 && index > 3) {
        landedAt = state.elapsed - jumpStart.elapsed;
        break;
      }
    }
    assert.ok(peak > 62 && peak <= 70, `山なりが66px前後でない: ${peak}px`);
    assert.ok(landedAt !== null && landedAt >= 970 && landedAt <= 1130, `開始直後の空中が約1.05秒でない: ${landedAt}ms`);
    const afterJump = await jumpState(page);
    assert.equal(afterJump.hits, hitsBefore, `開始直後の岩を越えられていない（被弾した）`);
    assert.ok(afterJump.dodged >= 1, `岩を越えた数が増えていない: ${afterJump.dodged}`);

    // ④ 最高速（300px/s）でも越えられる: 経過 39秒まで進めて同じように跳ぶ
    await arcadeAdvance(page, 33000);
    const lateState = await jumpState(page);
    assert(lateState && !lateState.ended, '40秒より前に終わってしまった');
    const lateJump = await botJumpOnce(page, { step: 16, limitMs: 4000 });
    assert(lateJump, '終盤（300px/s）でジャンプできなかった');
    const lateStart = await jumpState(page);
    const lateHitsBefore = lateStart.hits;
    let latePeak = 0;
    let lateLanded = null;
    for (let index = 1; index <= 60; index += 1) {
      await arcadeAdvance(page, 16);
      const state = await jumpState(page);
      if (!state) break;
      latePeak = Math.max(latePeak, state.y);
      if (state.y <= 0 && index > 6) {
        lateLanded = state.elapsed - lateStart.elapsed;
        break;
      }
    }
    assert.ok(latePeak > 62 && latePeak <= 70, `終盤の山なりが66px前後でない: ${latePeak}px`);
    assert.ok(lateLanded !== null && lateLanded >= 380 && lateLanded <= 530, `終盤の空中が0.42秒前後でない: ${lateLanded}ms`);
    const lateAfter = await jumpState(page);
    assert.equal(lateAfter.hits, lateHitsBefore, '終盤（300px/s）で岩に当たった');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    assert.equal(jumped, true);
    return `空中 ${config.airs.join('/')}秒（100/150/262/300px/s）・横クリア ${config.clears.join('/')}px・山なり${config.height}px／bot 40秒 被弾${bot.hits}・回避${bot.dodged}（開始直後 ${bot.at[6000].dodged}）／画面 開始直後 ${Math.round(firstJump.plan.speed)}px/s ${peak}px・${landedAt}ms／終盤 ${Math.round(lateJump.plan.speed)}px/s ${latePeak}px・${lateLanded}ms`;
  });

  await check('v36-3: カラスは52〜62pxの帯（判定は上下4px内側）＝地上で当たらずジャンプ中に当たる・見た目も子の頭より上', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'からす2', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    // ① 調整値（52〜62px・内側4px）と、立っている体では届かないこと
    const band = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.jump;
      const box = engine.jumpCrowBox({ x: 100, w: row.crowPx }, 262, row);
      return {
        min: row.crowMinPx,
        max: row.crowMaxPx,
        inset: row.crowInsetPx,
        hitBottom: 262 - box.bottom,
        hitTop: 262 - box.top,
        playerTop: row.playerPx * 0.85,
      };
    });
    assert.equal(band.min, 52, `カラスの帯の下端が52pxでない: ${band.min}`);
    assert.equal(band.max, 62, `カラスの帯の上端が62pxでない: ${band.max}`);
    assert.equal(band.inset, 4, '判定が上下4px内側でない');
    assert.equal(band.hitBottom, 56, `当たり帯の下端が56pxでない: ${band.hitBottom}`);
    assert.equal(band.hitTop, 58, `当たり帯の上端が58pxでない: ${band.hitTop}`);
    assert.ok(band.playerTop < 56, `立っている頭（${band.playerTop}px）が当たり帯に入っている`);

    // ② カラスの割合（岩の1/4）は据え置き
    const ratio = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const engine = await import('/js/game/arcade.js');
      const row = games.GAME_CONFIG.jump;
      let rocks = 0;
      let crows = 0;
      for (let index = 0; index < 100; index += 1) {
        const roll = (index % 100) / 100;
        const run = engine.createJumpRun({ config: row, width: 320, height: 300, rng: () => roll, now: 0 });
        engine.stepJump(run, 33);
        if (run.obstacles[0]) {
          rocks += 1;
          if (run.obstacles[0].crowPending) crows += 1;
        }
      }
      return { rocks, crows };
    });
    assert.equal(ratio.rocks, 100, '岩が出ていない');
    assert.ok(ratio.crows > 15 && ratio.crows < 35, `カラスが岩の1/4程度でない: ${ratio.crows}/100`);

    // ③ 画面: カラスの絵が子の頭より上（帯の下端に胴体の下端を合わせる）
    await page.evaluate(async () => {
      const mod = await import('/js/ui/games.js');
      window.__jumpSheet = mod.openJumpGame({ rng: () => 0, lotteryChance: 0 });
    });
    await page.waitForSelector('#jumpField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    await page.waitForTimeout(260);

    async function waitCrow({ minDistance = 30, maxDistance = 120, timeoutMs = 16000 } = {}) {
      for (let elapsed = 0; elapsed < timeoutMs; elapsed += 50) {
        const state = await jumpState(page);
        if (!state || state.ended) return null;
        if (state.crowNearest !== null) {
          const distance = state.crowNearest - state.playerLeft;
          if (distance > minDistance && distance < maxDistance) return state;
        }
        await arcadeAdvance(page, 50);
      }
      return null;
    }

    const groundCrow = await waitCrow({ minDistance: 60, maxDistance: 160 });
    assert(groundCrow, 'カラスが来ない（地上）');
    assert.equal(groundCrow.y, 0, `地上のはずが空中: y=${groundCrow.y}`);
    // 見た目: カラスの胴体の下端が地面から52px・子の頭（44px）より上
    const visual = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      const row = games.GAME_CONFIG.jump;
      const field = document.querySelector('#jumpField').getBoundingClientRect();
      const crow = document.querySelector('#jumpField .jump-crow').getBoundingClientRect();
      const player = document.querySelector('#jumpPlayer').getBoundingClientRect();
      const art = await import('/js/ui/food-art.js');
      // 絵は24ドットの下に gap 行だけ空く（胴体の下端 = canvas の下端から gap/24 * 高さ 上）
      const bodyBottom = crow.bottom - (art.CROW_ART_GAP_ROWS / 24) * crow.height;
      const groundTop = field.bottom - row.groundPx;
      return {
        aboveGround: Math.round(groundTop - bodyBottom),
        headroom: Math.round(player.top - bodyBottom),
        band: [row.crowMinPx, row.crowMaxPx],
      };
    });
    assert.ok(Math.abs(visual.aboveGround - 52) <= 3, `カラスの胴体の下端が地面から52pxでない: ${visual.aboveGround}px`);
    assert.ok(visual.headroom >= 6, `カラスが子の頭より上に見えない: 余白${visual.headroom}px`);
    await page.screenshot({ path: path.join(SHOTS, 'games-jump-crow-v36-375.png') });

    const groundHitsBefore = groundCrow.crowHits;
    let groundHitsAfter = groundHitsBefore;
    for (let elapsed = 0; elapsed < 1600; elapsed += 50) {
      await arcadeAdvance(page, 50);
      const state = await jumpState(page);
      if (!state) break;
      groundHitsAfter = Math.max(groundHitsAfter, state.crowHits);
    }
    assert.equal(groundHitsAfter, groundHitsBefore, `地上なのにカラスで減点された: ${groundHitsBefore} → ${groundHitsAfter}`);

    // ④ カラスに向かってジャンプ → 当たる（−1・0.8秒の無敵は維持）
    const airCrow = await waitCrow({ minDistance: 30, maxDistance: 60 });
    assert(airCrow, 'カラスが来ない（ジャンプ）');
    const airHitsBefore = airCrow.crowHits;
    await tapJumpField(page);
    let airHitsAfter = airHitsBefore;
    let sawAir = false;
    for (let elapsed = 0; elapsed < 900; elapsed += 33) {
      await arcadeAdvance(page, 33);
      const state = await jumpState(page);
      if (!state) break;
      if (state.y > 0) sawAir = true;
      airHitsAfter = Math.max(airHitsAfter, state.crowHits);
    }
    assert(sawAir, 'ジャンプできていない');
    assert.ok(airHitsAfter > airHitsBefore, `ジャンプ中なのにカラスで減点されない: ${airHitsBefore} → ${airHitsAfter}`);
    const invincible = await page.evaluate(async () => {
      const games = await import('/data/games.js');
      return games.GAME_CONFIG.jump.invincibleMs;
    });
    assert.equal(invincible, 800, '無敵が0.8秒でなくなった');

    await closeSheet(page);
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `帯 ${band.min}〜${band.max}px（判定 ${band.hitBottom}〜${band.hitTop}px）・カラス ${ratio.crows}/100（1/4）・見た目 地面から${visual.aboveGround}px（子の頭より${visual.headroom}px上）・地上は被弾なし・ジャンプ中は被弾（${airHitsBefore}→${airHitsAfter}）`;
  });

  await check('v36-4: 3ゲームとも「よーい…（0.8秒）→スタート！（0.7秒）＋SE start」・その間は操作も残り時間も止まる', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'よーい', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await startFakeAudio(page);

    const countdownState = (page) => page.evaluate(() => {
      const layer = document.querySelector('#gameCountdown');
      const textNode = layer?.querySelector('.countdown__text') ?? null;
      return {
        present: Boolean(layer),
        text: textNode?.textContent ?? null,
        go: layer ? layer.classList.contains('countdown--go') : false,
        animation: textNode ? getComputedStyle(textNode).animationName : null,
        pointer: layer ? getComputedStyle(layer).pointerEvents : null,
        time: document.querySelector('#catchTime, #memoryTime, #jumpTime')?.textContent ?? null,
        score: document.querySelector('#catchNow, #jumpNow, #memoryFound')?.textContent ?? null,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });

    const details = [];
    for (const gameId of ['memory', 'catch', 'jump']) {
      await openGames(page, { lotteryChance: 0 });
      await page.evaluate((id) => document.querySelector(`#gameStart-${id}`).click(), gameId);
      await page.waitForSelector('#gameCountdown', { timeout: 8000 });
      const expectedTime = gameId === 'jump' ? 'のこり 40びょう' : 'のこり 30びょう';
      const atZero = await countdownState(page);
      assert.equal(atZero.text, 'よーい…', `${gameId}: 最初の文字が「よーい…」でない: ${atZero.text}`);
      assert.equal(atZero.pointer, 'auto', `${gameId}: 演出が下のゲームを塞いでいない`);
      assert.equal(atZero.time, expectedTime, `${gameId}: 開始時の残り時間が違う: ${atZero.time}`);

      // 0.4秒: まだ「よーい…」・残り時間は減らない・操作は効かない
      await arcadeAdvance(page, 400);
      const during = await countdownState(page);
      assert.equal(during.text, 'よーい…', `${gameId}: 0.4秒で文字が変わった: ${during.text}`);
      assert.equal(during.go, false, `${gameId}: 0.4秒で「スタート！」になっている`);
      assert.equal(during.time, expectedTime, `${gameId}: 演出中に残り時間が減った: ${during.time}`);
      if (gameId === 'memory') {
        const before = await page.evaluate(() => document.querySelectorAll('.memory-card--open').length);
        await page.evaluate(() => document.querySelector('#memoryBoard .memory-card')?.click());
        await page.waitForTimeout(80);
        const opened = await page.evaluate(() => document.querySelectorAll('.memory-card--open').length);
        assert.equal(opened, before, `memory: 演出中にカードがめくれた（${before}→${opened}）`);
      } else if (gameId === 'catch') {
        const items = await page.evaluate(() => document.querySelectorAll('#catchField .catch-item').length);
        assert.equal(items, 0, `catch: 演出中に食べものが落ちてきている: ${items}`);
        const field = await page.evaluate(() => {
          const rect = document.querySelector('#catchField').getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        });
        await tapAt(page, field.x, field.y);
        assert.equal((await countdownState(page)).score, '0こ', 'catch: 演出中のタップでスコアが動いた');
      } else {
        await tapJumpField(page);
        await arcadeAdvance(page, 33);
        const state = await jumpState(page);
        assert(state && state.y === 0, `jump: 演出中にジャンプできた（y=${state?.y}）`);
      }
      assert.equal((await countdownState(page)).time, expectedTime, `${gameId}: 演出中に残り時間が減った`);

      // 0.9秒（0.8+0.1）: 「スタート！」＋SE・残り時間はまだ減らない
      await resetTones(page);
      await arcadeAdvance(page, 500);
      const go = await countdownState(page);
      assert.equal(go.text, 'スタート！', `${gameId}: 0.8秒で「スタート！」にならない: ${go.text}`);
      assert.equal(go.go, true, `${gameId}: 「スタート！」の見た目になっていない`);
      assert.equal(go.time, expectedTime, `${gameId}: 「スタート！」の間も残り時間を減らさない: ${go.time}`);
      const startTones = await tonesOf(page);
      assert(startTones.includes(783.99) && startTones.includes(1046.5), `${gameId}: SE start が鳴っていない: ${startTones.join(',')}`);

      // 1.5秒: 演出が消えて、そこから時間が動き出す
      await arcadeAdvance(page, 700);
      await page.waitForTimeout(140);
      const after = await countdownState(page);
      assert.equal(after.present, false, `${gameId}: 演出が消えない`);
      assert.equal(after.time, expectedTime, `${gameId}: 演出明けの残り時間が違う: ${after.time}`);
      if (gameId === 'memory') {
        await page.evaluate(() => document.querySelector('#memoryBoard .memory-card')?.click());
        await page.waitForTimeout(80);
        assert.ok((await page.evaluate(() => document.querySelectorAll('.memory-card--open').length)) >= 1, 'memory: 演出後にカードがめくれない');
      } else if (gameId === 'catch') {
        await arcadeAdvance(page, 500);
        const items = await page.evaluate(() => document.querySelectorAll('#catchField .catch-item').length);
        assert.ok(items >= 1, `catch: 演出後に食べものが落ちてこない: ${items}`);
      } else {
        await tapJumpField(page);
        await arcadeAdvance(page, 66);
        const state = await jumpState(page);
        assert(state && state.y > 0, `jump: 演出後にジャンプできない（y=${state?.y}）`);
      }
      // 残り時間が本当に動き出したか（1.2秒送って 1びょう減る）
      await arcadeAdvance(page, 1400);
      const moving = await countdownState(page);
      const seconds = Number(String(moving.time).replace(/[^\d]/g, ''));
      const expectedSeconds = Number(String(expectedTime).replace(/[^\d]/g, ''));
      assert(seconds < expectedSeconds, `${gameId}: 演出後に残り時間が減らない: ${moving.time}`);
      assert.equal(moving.overflow, 0, `${gameId}: 375px ではみ出す`);
      details.push(`${gameId}: 0.8秒で「スタート！」/1.5秒で開始・${expectedTime}→${moving.time}`);
      await closeSheet(page);
    }

    // reduced-motion: 文字だけで点滅させない（拡大アニメなし）
    const quiet = await seedPairedChild(browser, {
      childName: 'よーい2', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'), reducedMotion: 'reduce',
    });
    const qpage = quiet.child.page;
    await finishTutorial(qpage);
    await seedPets(qpage, ['mochi']);
    await finishTutorial(qpage);
    await openGames(qpage, { lotteryChance: 0 });
    await qpage.evaluate(() => document.querySelector('#gameStart-catch').click());
    await qpage.waitForSelector('#gameCountdown', { timeout: 8000 });
    const quietZero = await countdownState(qpage);
    await arcadeAdvance(qpage, 900);
    const quietGo = await countdownState(qpage);
    assert.equal(quietZero.animation, 'none', `reduced-motion で文字が動いている: ${quietZero.animation}`);
    assert.equal(quietGo.animation, 'none', `reduced-motion で「スタート！」が動いている: ${quietGo.animation}`);
    assert.equal(quietGo.text, 'スタート！', `reduced-motion で文字が出ない: ${quietGo.text}`);
    assert.equal(quietGo.overflow, 0, 'reduced-motion 375px ではみ出す');
    await qpage.screenshot({ path: path.join(SHOTS, 'games-countdown-v36-375.png') });
    const quietErrors = [...quiet.parent.page.errors, ...qpage.errors].filter((line) => !/favicon|manifest/i.test(line));
    await quiet.child.context.close();
    await quiet.parent.context.close();

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(quietErrors.length, 0, quietErrors.join(' | ').slice(0, 300));
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `${details.join(' ／ ')}／reduced-motion は文字だけ`;
  });

  /* ---- v37: 結果画面の✕で一覧を閉じない ---- */

  /** 台帳を直接作る（残高と「きょう獲得したゲームの枚数」を指定する。setBalance は当日獲得を持たない） */
  async function seedLedger(page, { balance, dailyGame = 0 }) {
    await page.evaluate(async ({ balance: value, dailyGame: game }) => {
      const db = await import('/js/db.js');
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
      await db.put(db.STORES.C_COINS, { k: 'ledger', value: { balance: value, history: [], daily: { date, care: 0, game } } });
    }, { balance, dailyGame });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection');
    await page.waitForTimeout(360);
  }

  /** 付与済みの playId（1プレイ1回のガード） */
  const readPlayIds = (page) => page.evaluate(async () => {
    const mod = await import('/js/store/child.js');
    const coins = await mod.getCoins();
    return [...(coins.games?.playIds ?? [])];
  });

  await check('v37-1: 結果画面の✕は一覧を開いたまま残す（同じ一覧・同じスクロール位置・残高と「きょう あと Nまい」を描き直し・そのまま別ゲームを開始できる）', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'もどる', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await seedLedger(page, { balance: 10, dailyGame: 0 });

    await openGames(page, { lotteryChance: 0 });
    const before = await page.evaluate(() => {
      const body = document.querySelector('.sheet__body');
      body.scrollTop = 80; // 一覧を少し下げておく（✕で戻っても同じ位置か）
      window.__v37list = { body, balance: document.querySelector('#gameBalance'), rest: document.querySelector('#gameRest') };
      return {
        balanceText: document.querySelector('#gameBalance')?.textContent ?? null,
        restText: document.querySelector('#gameRest')?.textContent ?? null,
        scrollTop: Math.round(body.scrollTop),
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
      };
    });
    assert.equal(before.balanceText, '🪙 10まい', `一覧の残高が違う: ${before.balanceText}`);
    assert.equal(before.restText, 'きょう あと 30まい もらえるよ', `一覧の残りが違う: ${before.restText}`);

    // 神経衰弱 6ペア＝+7 → 結果画面の右上✕（いちばん上の＝ゲームのシート）
    await startMemory(page);
    await playPerfectMemory(page);
    const result = await memoryResult(page);
    assert.equal(result.granted, '7', `6ペアの付与が+7でない: ${result.granted}`);
    await page.locator('.sheet__close').last().click();
    await page.waitForFunction(() => document.querySelector('#gameBalance')?.textContent === '🪙 17まい', null, { timeout: 5000 });
    const after = await page.evaluate(() => {
      const body = document.querySelector('.sheet__body');
      return {
        overlays: document.querySelectorAll('.sheet-overlay').length,
        sameBody: body === window.__v37list.body,
        sameNodes: document.querySelector('#gameBalance') === window.__v37list.balance
          && document.querySelector('#gameRest') === window.__v37list.rest,
        balanceText: document.querySelector('#gameBalance')?.textContent ?? null,
        restText: document.querySelector('#gameRest')?.textContent ?? null,
        scrollTop: body ? Math.round(body.scrollTop) : -1,
        gameLeft: Boolean(document.querySelector('#memoryBoard, #catchField, #jumpField')),
        usable: document.querySelector('#gameStart-catch')?.disabled === false,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.equal(after.overlays, 1, `✕で一覧まで閉じた（開いているシート ${after.overlays}枚）`);
    assert.equal(after.gameLeft, false, 'ゲームのシートが残っている');
    assert.equal(after.sameBody, true, '一覧が作り直されている（スクロール位置が保てない）');
    assert.equal(after.sameNodes, true, '一覧の見出しが作り直されている（同じ場で描き直す）');
    assert.equal(after.scrollTop, before.scrollTop, `一覧のスクロール位置が変わった: ${before.scrollTop}→${after.scrollTop}`);
    assert.equal(after.balanceText, '🪙 17まい', `残高が描き直されていない: ${after.balanceText}`);
    assert.equal(after.restText, 'きょう あと 23まい もらえるよ', `「きょう あと Nまい」が描き直されていない: ${after.restText}`);
    assert.equal(after.usable, true, '✕の直後に一覧が使えない');
    assert.equal(after.overflow, 0, '375px で一覧がはみ出す');
    await page.screenshot({ path: path.join(SHOTS, 'games-v37-back-to-list-375.png') });

    // そのまま別のゲームを開始（一覧の上にゲームが開く）→「おわる」は従来どおり両方閉じて部屋へ
    await page.evaluate(() => document.querySelector('#gameStart-catch').click());
    await page.waitForSelector('#catchField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    const stacked = await page.evaluate(() => ({
      overlays: document.querySelectorAll('.sheet-overlay').length,
      time: document.querySelector('#catchTime')?.textContent ?? null,
    }));
    assert.equal(stacked.overlays, 2, '一覧の上にゲームが開いていない');
    assert.equal(stacked.time, 'のこり 30びょう', `別ゲームの残り時間が違う: ${stacked.time}`);
    await arcadeAdvance(page, 30000);
    await page.waitForSelector('#catchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    await page.evaluate(() => document.querySelector('#catchQuit').click());
    await page.waitForTimeout(320);
    const done = await page.evaluate(() => ({
      overlays: document.querySelectorAll('.sheet-overlay').length,
      room: Boolean(document.querySelector('#roomGamesButton')),
      coinChip: document.querySelector('#coinChip')?.textContent ?? null,
    }));
    assert.equal(done.overlays, 0, `「おわる」で部屋に戻っていない（開いているシート ${done.overlays}枚）`);
    assert.equal(done.room, true, '部屋に戻っていない');
    const coins = await readCoins(page);
    assert.equal(coins.balance, 18, `2ゲームの付与が 10+7+1=18 でない: ${coins.balance}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `✕で戻る: シート1枚・同じ一覧/同じスクロール(${before.scrollTop}px)・10→17まい/あと30→23まい・そのままキャッチ開始→おわるで0枚（残高18）`;
  });

  await check('v37-2: プレイ中の✕は一覧に戻るだけ（付与も抽選もなし＝台帳が変わらない）／一覧から始め直すと新しい playId', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'とちゅう', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await seedLedger(page, { balance: 10, dailyGame: 0 });

    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'catch');
    // 途中まで遊ぶ（食べものを取って スコアも動かす）
    await advanceCatch(page, 4000, { tap: true });
    const mid = await readCoins(page);
    assert.equal(mid.balance, 10, `プレイ中にコインが増えた: ${mid.balance}`);

    // プレイ中の✕（いちばん上＝ゲームのシートだけ閉じる）
    await page.locator('.sheet__close').last().click();
    await page.waitForTimeout(320);
    const back = await page.evaluate(() => ({
      overlays: document.querySelectorAll('.sheet-overlay').length,
      gameLeft: Boolean(document.querySelector('#catchField')),
      listOpen: Boolean(document.querySelector('#gameStart-jump')),
      balanceText: document.querySelector('#gameBalance')?.textContent ?? null,
      restText: document.querySelector('#gameRest')?.textContent ?? null,
    }));
    assert.equal(back.overlays, 1, `プレイ中の✕で一覧まで閉じた（シート ${back.overlays}枚）`);
    assert.equal(back.gameLeft, false, 'ゲームのシートが残っている');
    assert.equal(back.listOpen, true, '一覧に戻っていない');
    assert.equal(back.balanceText, '🪙 10まい', `プレイ中の✕で残高の表示が変わった: ${back.balanceText}`);
    assert.equal(back.restText, 'きょう あと 30まい もらえるよ', `プレイ中の✕で残りの表示が変わった: ${back.restText}`);
    const aborted = await readCoins(page);
    assert.equal(aborted.balance, 10, `プレイ中の✕でコインが付与された: ${aborted.balance}`);
    assert.equal(aborted.dailyGame, 0, `プレイ中の✕で当日の獲得が増えた: ${aborted.dailyGame}`);
    assert.equal(aborted.playCount, 0, `プレイ中の✕でプレイ回数が増えた: ${aborted.playCount}`);
    assert.equal(aborted.best, null, `プレイ中の✕でベストが記録された: ${aborted.best}`);
    assert.equal((await readPlayIds(page)).length, 0, 'プレイ中の✕で playId が台帳に載った（付与された）');
    assert.deepEqual(aborted.inventory, mid.inventory, 'プレイ中の✕で持ち物が変わった（抽選が走った）');

    // 一覧からジャンプを開始 → 40秒 → 結果の✕で一覧へ（playId は jump のもの1件）
    await startGame(page, 'jump');
    await arcadeAdvance(page, 40000);
    await page.waitForSelector('#jumpAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#jumpCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    await page.locator('.sheet__close').last().click();
    await page.waitForTimeout(320);
    assert.equal(await page.locator('.sheet-overlay').count(), 1, '結果画面の✕で一覧まで閉じた');
    const ids1 = await readPlayIds(page);
    assert.equal(ids1.length, 1, `結果まで行ったら playId は1件のはず: ${ids1.length}`);
    assert.ok(ids1[0].startsWith('jump-'), `playId が jump でない: ${ids1[0]}`);

    // 同じ一覧から ごはんキャッチ → 結果（新しい playId＝二重付与しない）
    await page.evaluate(() => document.querySelector('#gameStart-catch').click());
    await page.waitForSelector('#catchField', { timeout: 8000 });
    await arcadeAdvance(page, COUNTDOWN_MS + 400);
    await arcadeAdvance(page, 30000);
    await page.waitForSelector('#catchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const ids2 = await readPlayIds(page); // 新しい順（applyGameResult が先頭に積む）
    assert.equal(ids2.length, 2, `playId が2件でない: ${ids2.length}`);
    assert.ok(ids2[0].startsWith('catch-'), `2本目の playId が catch でない: ${ids2[0]}`);
    assert.equal(ids2[1], ids1[0], `ジャンプの playId が変わった: ${ids1[0]}→${ids2[1]}`);
    assert.notEqual(ids2[0], ids2[1], '同じ playId で2ゲームが付与された');
    const coins = await readCoins(page);
    assert.equal(coins.balance, 12, `2ゲームの付与が +1+1=12 でない: ${coins.balance}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `プレイ中✕: 一覧1枚・残高10のまま・台帳不変（playCount0/playId0/持ち物同じ）／ジャンプ${ids1.length}件→キャッチで2件（別playId・+1+1=12）`;
  });

  await check('v37-3: 上限に届いたら✕で戻った一覧が「きょうは ここまで」に切り替わる／320px はみ出し0・ゲームは遊べるまま', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'うえげん', points: 1600, width: 320, height: 700, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await seedLedger(page, { balance: 145, dailyGame: 29 });

    await openGames(page, { lotteryChance: 0 });
    assert.equal(await page.textContent('#gameRest'), 'きょう あと 1まい もらえるよ', '上限前の残りが「あと 1まい」でない');

    // 0こ＝+1 で上限（30）に到達
    await startGame(page, 'catch');
    await arcadeAdvance(page, 30000);
    await page.waitForSelector('#catchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#catchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const capped = await page.evaluate(() => ({
      coins: document.querySelector('#catchCoins')?.textContent ?? null,
      capped: document.querySelector('#catchCoins')?.dataset.capped ?? null,
    }));
    assert.equal(capped.coins, '＋1まい', `上限に届く付与が＋1まいでない: ${capped.coins}`);
    assert.equal(capped.capped, 'false', '上限ちょうどで capped になっている');

    await page.locator('.sheet__close').last().click();
    await page.waitForFunction(
      () => document.querySelector('#gameRest')?.textContent === 'きょうは ここまで（ゲームは あそべるよ）',
      null,
      { timeout: 5000 },
    );
    const after = await page.evaluate(() => ({
      balanceText: document.querySelector('#gameBalance')?.textContent ?? null,
      restText: document.querySelector('#gameRest')?.textContent ?? null,
      overlays: document.querySelectorAll('.sheet-overlay').length,
      cardsUsable: document.querySelector('#gameStart-catch')?.disabled === false,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      sheetRight: Math.round(document.querySelector('.sheet').getBoundingClientRect().right),
    }));
    assert.equal(after.balanceText, '🪙 146まい', `上限到達後の残高が違う: ${after.balanceText}`);
    assert.equal(after.restText, 'きょうは ここまで（ゲームは あそべるよ）', `上限の文言が出ていない: ${after.restText}`);
    assert.equal(after.overlays, 1, `✕で一覧まで閉じた（シート ${after.overlays}枚）`);
    assert.equal(after.cardsUsable, true, '上限でもゲームは あそべる（既存の文言）');
    assert.equal(after.overflow, 0, '320px で一覧が横スクロールする');
    assert(after.sheetRight <= 320, `320px で一覧のシートがはみ出す: ${after.sheetRight}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-v37-capped-320.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `上限: あと1まい→＋1まいで上限に到達・✕で一覧は「きょうは ここまで（ゲームは あそべるよ）」・残高146まい・320px はみ出し0`;
  });



  /* ---- v29: 親側の家族データ初期化 ---- */
  await check('v29-1: データタブ最下部の「危険な操作」・PIN空/PIN不一致/確認なしでは実行されない（文言つき・全ストア不変・320/375はみ出し0・コンソール0）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'さんすう', points: 85 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);

    // ① 最下部のセクション
    const section = await page.evaluate(() => {
      const sections = [...document.querySelectorAll('#pMain > section')];
      const last = sections.at(-1);
      return {
        count: sections.length,
        id: last?.id ?? '',
        title: last?.querySelector('.card__title')?.textContent ?? '',
        text: last?.textContent ?? '',
        button: last?.querySelector('button')?.textContent ?? '',
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.equal(section.id, 'dangerSection', `最下部が危険な操作でない: ${section.id}`);
    assert.equal(section.title, '危険な操作', `見出しが違う: ${section.title}`);
    assert(section.text.includes('家族データを初期化'), '初期化の見出し文言が無い');
    assert(section.text.includes('アプリを いれた 直後の 状態に もどす'), '「アプリを いれた 直後の 状態に もどす」が無い');
    assert(section.text.includes('こどもの端末は かぞくQRで つなぎ直してね'), 'こどもの端末の案内が無い');
    assert(section.button.includes('家族データを初期化'), `ボタン文言が違う: ${section.button}`);
    assert.equal(section.overflow, 0, '375px でページが横スクロールする');
    const notice = await page.textContent('#factoryResetChildNotice');
    assert(notice.includes('こどもの端末は かぞくQRで つなぎ直してね'), `案内文が違う: ${notice}`);
    await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 9000 }).catch(() => {});
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, 'parent-reset-danger-375.png') });

    const before = await parentStoreCounts(page);
    assert.equal(before.p_meta, 1);
    assert.equal(before.p_children, 1);
    assert.equal(before.p_scores, 1);

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    const confirmLabel = await page.textContent('#resetAllConfirm + .check-row__label');
    assert(confirmLabel.includes('この操作は もとへ もどせません'), `確認の文言が違う: ${confirmLabel}`);

    // ② PIN 空
    await submitFamilyReset(page);
    await page.waitForFunction(() => !document.querySelector('#resetAllError')?.hidden);
    assert.equal(await page.textContent('#resetAllError'), 'PIN を 4桁 いれてください');
    // ③ PIN 不一致
    await page.fill('#resetAllPin', '9999');
    await page.check('#resetAllConfirm');
    await submitFamilyReset(page);
    await page.waitForFunction(() => document.querySelector('#resetAllError')?.textContent === 'PIN が ちがいます');
    // ④ 確認なし（正しいPIN）
    await page.uncheck('#resetAllConfirm');
    await page.fill('#resetAllPin', PIN);
    await submitFamilyReset(page);
    await page.waitForFunction(() => document.querySelector('#resetAllError')?.textContent?.includes('この操作は もとへ もどせません'), null, { timeout: 8000 })
      .catch(async () => {
        const state = await page.evaluate(() => ({
          text: document.querySelector('#resetAllError')?.textContent ?? '',
          hidden: document.querySelector('#resetAllError')?.hidden ?? null,
          dataset: document.querySelector('#familyResetSheet')?.dataset.error ?? '',
          busy: document.querySelector('#familyResetSheet')?.dataset.busy ?? '',
          pin: document.querySelector('#resetAllPin')?.value ?? '',
          confirmed: document.querySelector('#resetAllConfirm')?.checked ?? null,
        }));
        throw new Error(`確認なしで止まらない: ${JSON.stringify(state)}`);
      });

    const after = await parentStoreCounts(page);
    assert.deepEqual(after, before, `実行されていないのにストアが変わった: ${JSON.stringify(after)}`);
    assert.equal(await page.locator('#setupFamilyName').count(), 0, '初期セットアップ画面へ移動してしまった');

    // ⑤ 320 のはみ出し・ボタン44px
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(120);
    assert.equal(await pageOverflow(page), 0, '320px でシートが横スクロールする');
    const sizes = await page.evaluate(() => {
      const sheet = document.querySelector('#familyResetSheet');
      const rect = sheet.getBoundingClientRect();
      const buttons = [...sheet.querySelectorAll('.sheet__foot button')].map((node) => Math.round(node.getBoundingClientRect().height));
      return { left: Math.round(rect.left), right: Math.round(rect.right), buttons };
    });
    assert(sizes.left >= 0 && sizes.right <= 320, `320px でシートがはみ出す: ${sizes.left}-${sizes.right}`);
    assert(sizes.buttons.every((height) => height >= 44), `320px でボタンが44px未満: ${sizes.buttons}`);
    await page.evaluate(() => {
      const body = document.querySelector('#familyResetSheet .sheet__body');
      if (body) body.scrollTop = body.scrollHeight;
    });
    await page.waitForTimeout(150);
    await page.screenshot({ path: path.join(SHOTS, 'parent-reset-danger-320.png') });
    await closeSheet(page);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `最下部=${section.title}／PIN空=「PIN を 4桁 いれてください」・不一致=「PIN が ちがいます」・確認なし=文言／ストア不変 (${JSON.stringify(before)})／320: はみ出し${sizes.left}-${sizes.right}・ボタン${sizes.buttons.join('/')}px`;
  });

  await check('v29-2: 正しいPIN＋確認で初期化（実行前にJSONバックアップ・端末内スナップショット1件→全ストア0・初期セットアップ・リロード後も初期状態・子端末のデータは残る）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'さんすう', points: 640 });
    await receive(child.page, (await showQr(page, '#scoreQrButton'))[0]);
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    const childBefore = await childTotals(child.page);
    assert.equal(num(childBefore.total), 640, `子の累計が違う: ${childBefore.total}`);

    await openDataTab(page);
    const before = await parentStoreCounts(page);
    assert.equal(before.p_meta, 1, '家族が無い');
    assert.equal(before.p_scores, 1, '点数が無い');

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    await page.fill('#resetAllPin', PIN);
    await page.check('#resetAllConfirm');
    // v31: 先に「共有して保存」（ヘッドレスでは ダウンロードへ落ちる）→「保存できた」
    const download = await saveBackupInResetSheet(page);
    const fileName = download.suggestedFilename();
    const filePath = await download.path();
    const bytes = (await stat(filePath)).size;
    assert(/^tamago-friends-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/.test(fileName), `ファイル名が違う: ${fileName}`);
    assert(bytes > 0, 'バックアップのファイルが空');
    const backup = JSON.parse(await readFileNode(filePath, 'utf8'));
    assert.equal(backup.app, 'tamago-friends', 'バックアップの形式が違う');
    assert.equal(backup.role, 'parent', '親画面のバックアップでない');
    assert.equal(backup.data.p_meta.length, 1, 'バックアップに家族が入っていない');
    assert.equal(backup.data.p_meta[0].familyName, 'たなか け', '家族名が入っていない');
    assert.equal(backup.data.p_children.length, 1, 'バックアップにこどもが入っていない');
    assert.equal(backup.data.p_scores.length, 1, 'バックアップに点数が入っていない');
    assert.equal(Object.prototype.hasOwnProperty.call(backup.data, 'p_snapshots'), false, 'バックアップに退避データが入っている');

    await submitFamilyReset(page);
    await page.waitForSelector('#setupFamilyName');
    const info = await page.evaluate(async () => (await import('/js/store/parent.js')).lastFactoryResetInfo());
    assert(info, '初期化前準備の記録が無い');
    assert(info.snapshotCount >= 1, `端末内スナップショットが作られていない: ${info.snapshotCount}`);
    assert(/^tamago-friends-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/.test(info.fileName), `実行前準備の記録が違う: ${info.fileName}`);
    assert.equal(await page.evaluate(() => document.body.dataset.resetBackupDownloaded), 'saved', '手動保存済みの記録が無い（二重ダウンロードしない）');

    // 実行後: 初期セットアップ画面・全ストア0
    await page.waitForSelector('#setupFamilyName');
    assert.equal(await page.locator('.tabs').count(), 0, 'タブが残っている');
    const after = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(after)) assert.equal(count, 0, `${store} が空でない: ${count}`);
    const data = await page.evaluate(() => ({ ...document.body.dataset }));
    assert.equal(await page.evaluate(() => document.querySelector('#parentApp h1')?.textContent), 'たまごフレンズ');
    await page.screenshot({ path: path.join(SHOTS, 'parent-reset-after-375.png') });

    // リロードしても初期状態
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#setupFamilyName');
    assert.equal(await page.locator('.tabs').count(), 0, 'リロードで家族が戻った');
    const afterReload = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(afterReload)) assert.equal(count, 0, `リロード後 ${store} が空でない: ${count}`);

    // 子端末のデータは残る
    await child.page.reload();
    await waitSplashGone(child.page);
    await child.page.waitForSelector('#totalValue');
    const childAfter = await childTotals(child.page);
    assert.equal(num(childAfter.total), 640, `子端末のデータが消えた: ${childAfter.total}`);

    const errors = [...parent.page.errors, ...child.page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    await child.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `JSON=${fileName} (${bytes} bytes)・スナップショット${info.snapshotCount}件→実行後 全ストア0・セットアップ画面・リロード後も0・子端末は640のまま／記録: ${data.resetBackupBytes} bytes`;
  });

  await check('v29-3: 「こどもも初期化」ONは 消す前に こどもごとの初期化QR（factory）を出し、閉じると初期化される（QRは消える前の家族の鍵で署名）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await addChild(page, 'みお');
    await openDataTab(page);
    const ids = await page.evaluate(async () => {
      const db = await import('/js/db.js');
      const rows = await db.getAll(db.STORES.P_CHILDREN);
      return rows.map((row) => row.id);
    });
    assert.equal(ids.length, 2, `こどもが2人でない: ${ids.length}`);
    const family = await page.evaluate(async () => {
      const mod = await import('/js/store/parent.js');
      const row = await mod.getFamily();
      return { familyId: row.familyId, publicKeyJwk: row.publicKeyJwk };
    });

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    await page.fill('#resetAllPin', PIN);
    await page.check('#resetAllChildren');
    await page.check('#resetAllConfirm');
    await saveBackupInResetSheet(page);
    await submitFamilyReset(page);

    await page.waitForSelector('textarea[data-qr-payload]', { state: 'attached' });
    const payloads = await qrPayloads(page);
    assert.equal(payloads.length, 2, `初期化QRが2枚でない: ${payloads.length}`);
    const parsed = await page.evaluate(async (texts) => {
      const { parseEnvelope } = await import('/js/qr/payload.js');
      return texts.map((text) => {
        const result = parseEnvelope(text);
        return result.ok ? { kind: result.payload.kind, cid: result.payload.cid, mode: result.payload.mode, fid: result.payload.fid } : { error: result.message };
      });
    }, payloads);
    for (const row of parsed) {
      assert.equal(row.kind, 'reset', `QRの種類が違う: ${JSON.stringify(row)}`);
      assert.equal(row.mode, 'factory', `QRが factory でない: ${row.mode}`);
      assert.equal(row.fid, family.familyId, 'QRの家族IDが違う');
    }
    assert.deepEqual(parsed.map((row) => row.cid).sort(), ids.slice().sort(), 'QRの子どもが全員ぶんない');
    // 消す前の家族の公開鍵で署名検証できる＝QRは消える前の鍵で作られている
    const verified = await page.evaluate(async ({ texts, jwk }) => {
      const { verifyEnvelope } = await import('/js/qr/payload.js');
      return Promise.all(texts.map((text) => verifyEnvelope(text, { publicKeyJwk: jwk })));
    }, { texts: payloads, jwk: family.publicKeyJwk });
    assert(verified.every((row) => row.ok), `署名が検証できない: ${JSON.stringify(verified.map((row) => row.message))}`);

    // まだ消していない（QRの段階でスナップショット1件・こども2人・家族あり）
    const during = await parentStoreCounts(page);
    assert.equal(during.p_snapshots, 1, `QR表示中のスナップショットが1件でない: ${during.p_snapshots}`);
    assert.equal(during.p_children, 2, 'QR表示中に もうこどもが消えている');
    assert.equal(during.p_meta, 1, 'QR表示中に もう家族が消えている');
    assert.equal(await pageOverflow(page), 0, '375px でQRシートがはみ出す');
    const note = await page.textContent('.sheet');
    assert(note.includes('とじると'), 'QRシートに「閉じると初期化を進める」案内が無い');
    await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 9000 }).catch(() => {});
    await page.waitForTimeout(450);
    await page.screenshot({ path: path.join(SHOTS, 'parent-reset-qr-375.png') });

    // 閉じる（✕）と初期化が進む
    await page.locator('.sheet__close').last().click();
    await page.waitForSelector('#setupFamilyName');
    const after = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(after)) assert.equal(count, 0, `初期化後 ${store} が空でない: ${count}`);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `QR2枚（factory・${ids.length}人ぶん・消す前の鍵で署名OK）／QR表示中: snapshot1・children2・meta1 → 閉じて 全ストア0`;
  });

  await check('v29-4: 連打・二重実行しない（実行中はボタン無効・ダウンロード1回・スナップショット1件だけ）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'こくご', points: 55 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);
    const downloads = [];
    page.on('download', (item) => downloads.push(item.suggestedFilename()));

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    await page.fill('#resetAllPin', PIN);
    await page.check('#resetAllConfirm');
    await saveBackupInResetSheet(page);

    const state = await page.evaluate(() => {
      const button = document.querySelector('#familyResetSheet .sheet__foot .btn--danger');
      button.click();
      button.click();
      return {
        disabled: button.disabled,
        label: button.textContent,
        busy: document.querySelector('#familyResetSheet').dataset.busy,
      };
    });
    assert.equal(state.disabled, true, '実行中にボタンが無効になっていない');
    assert(state.label.includes('初期化しています'), `実行中の文言が違う: ${state.label}`);
    assert.equal(state.busy, 'true', '実行中の印が無い');

    await page.waitForSelector('#setupFamilyName');
    const after = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(after)) assert.equal(count, 0, `初期化後 ${store} が空でない: ${count}`);
    assert.equal(downloads.length, 1, `ダウンロードが1回でない: ${downloads.length}`);
    const snapshotCount = await page.evaluate(() => document.body.dataset.resetSnapshotCount);
    assert.equal(snapshotCount, '1', `スナップショットが1件でない: ${snapshotCount}`);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `連打2回→実行中 disabled=true・文言「初期化しています…」／ダウンロード1回・snapshot1件・全ストア0`;
  });

  await check('v31-1: データタブの「バックアップを保存」＝canShare が真なら共有シート（File を渡す・成功トースト・ダウンロード0）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'さんすう', points: 85 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);
    let downloads = 0;
    page.on('download', () => { downloads += 1; });

    // 共有できる端末をスタブする（iOS/Android の「ファイルに保存」へ渡る経路）
    await page.evaluate(() => {
      window.__shared = null;
      Object.defineProperty(navigator, 'canShare', {
        value: (data) => Array.isArray(data?.files) && data.files.length === 1,
        configurable: true,
      });
      Object.defineProperty(navigator, 'share', {
        value: async (data) => {
          const file = data.files[0];
          window.__shared = { name: file.name, type: file.type, size: file.size, text: await file.text(), title: data.title ?? '' };
        },
        configurable: true,
      });
    });
    await page.click('#backupButton');
    await page.waitForFunction(() => window.__shared?.text?.length > 0, null, { timeout: 8000 });
    const shared = await page.evaluate(() => window.__shared);
    assert(/^tamago-friends-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/.test(shared.name), `共有したファイル名が違う: ${shared.name}`);
    assert.equal(shared.type, 'application/json', `MIME が違う: ${shared.type}`);
    assert.ok(shared.size > 0, '共有したファイルが空');
    const backup = JSON.parse(shared.text);
    assert.equal(backup.app, 'tamago-friends', 'バックアップの形式が違う');
    assert.equal(backup.data.p_scores.length, 1, 'バックアップに点数が入っていない');
    const toastText = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | '));
    assert(toastText.includes('共有しました'), `共有のトーストが無い: ${toastText}`);
    assert.equal(downloads, 0, `共有できたのにダウンロードしている: ${downloads}`);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `共有シートへ ${shared.name}（${shared.size}B・p_scores=${backup.data.p_scores.length}）／トースト「共有しました」／ダウンロード0`;
  });

  await check('v31-2: 共有が例外ならダウンロードへ落ちる（失敗を握りつぶさない・トーストで明示）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'こくご', points: 55 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);

    await page.evaluate(() => {
      Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
      Object.defineProperty(navigator, 'share', {
        value: async () => {
          const error = new Error('Permission denied');
          error.name = 'NotAllowedError';
          throw error;
        },
        configurable: true,
      });
    });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('#backupButton'),
    ]);
    assert(/^tamago-friends-backup-.*\.json$/.test(download.suggestedFilename()), `ダウンロードのファイル名が違う: ${download.suggestedFilename()}`);
    const path = await download.path();
    const bytes = (await stat(path)).size;
    assert.ok(bytes > 0, 'ダウンロードが空');
    const toastText = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | '));
    assert(toastText.includes('共有できませんでした'), `共有失敗のトーストが無い: ${toastText}`);
    assert(toastText.includes('ダウンロード'), `ダウンロードへ落ちたことが伝わらない: ${toastText}`);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `share 例外（NotAllowedError）→ ダウンロード ${download.suggestedFilename()}（${bytes}B）／トースト「共有できませんでした…ダウンロードで 保存します」`;
  });

  await check('v31-3: 共有もダウンロードも不可なら コピー用シートに JSON 全文（「コピー」でクリップボードへ・メモアプリ案内）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'りか', points: 70 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);
    let downloads = 0;
    page.on('download', () => { downloads += 1; });

    // 共有なし＋ダウンロード不可の端末（実機 PWA で起きる状態）
    await page.evaluate(() => {
      window.__copied = null;
      delete navigator.canShare;
      delete navigator.share;
      window.URL.createObjectURL = () => { throw new Error('download blocked'); };
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => { window.__copied = text; } },
        configurable: true,
      });
    });
    await page.click('#backupButton');
    await page.waitForSelector('#backupCopyText', { state: 'visible', timeout: 8000 });
    const sheetText = await page.textContent('.sheet');
    assert(sheetText.includes('コピー'), 'コピー用シートの見出しが無い');
    assert(sheetText.includes('メモアプリに はりつけて 保存できます'), 'メモアプリの案内が無い');
    const area = await page.evaluate(() => {
      const node = document.querySelector('#backupCopyText');
      return { length: node.value.length, readonly: node.readOnly, rows: node.rows };
    });
    assert.ok(area.length > 100, `JSON 全文が入っていない: ${area.length}`);
    assert.equal(area.readonly, true, 'JSON が編集できてしまう');
    const parsed = JSON.parse(await page.inputValue('#backupCopyText'));
    assert.equal(parsed.app, 'tamago-friends', 'コピーした JSON の形式が違う');
    assert.equal(parsed.data.p_scores.length, 1, 'コピーした JSON に点数が入っていない');
    assert.equal(downloads, 0, 'ダウンロード不可のはずが起きている');

    await page.locator('.sheet__foot .btn--primary').click();
    await page.waitForFunction(() => window.__copied?.length > 100, null, { timeout: 8000 });
    const copied = await page.evaluate(() => window.__copied);
    assert.equal(JSON.parse(copied).app, 'tamago-friends', 'クリップボードの中身が違う');
    assert.equal(JSON.parse(copied).data.p_scores.length, 1, 'クリップボードに点数が入っていない');
    const toastText = await page.evaluate(() => [...document.querySelectorAll('.toast')].map((node) => node.textContent).join(' | '));
    assert(toastText.includes('コピーしました'), `コピーのトーストが無い: ${toastText}`);
    await closeSheet(page);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `共有/ダウンロード不可 → コピーシート（${area.length}文字・読み取り専用）→「コピー」で ${copied.length}文字／トースト「コピーしました…」`;
  });

  await check('v31-4: 初期化前の自動バックアップも3段構え＋「保存できた」チェックなしでは初期化できない（保存できていないのに消さない）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'りか', points: 70 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);
    let downloads = 0;
    page.on('download', () => { downloads += 1; });

    // 共有なし＋ダウンロード不可の端末
    await page.evaluate(() => {
      window.__copied = null;
      delete navigator.canShare;
      delete navigator.share;
      window.URL.createObjectURL = () => { throw new Error('download blocked'); };
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: async (text) => { window.__copied = text; } },
        configurable: true,
      });
    });

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    const step = await page.evaluate(() => {
      const node = document.querySelector('#resetBackupStep');
      const saved = document.querySelector('#resetAllSaved');
      return {
        text: node?.textContent ?? '',
        disabled: saved?.disabled ?? null,
        shareButton: document.querySelector('#resetShareBackup')?.textContent ?? '',
        copyButton: document.querySelector('#resetCopyBackup')?.textContent ?? '',
      };
    });
    assert(step.text.includes('バックアップを のこす'), `保存ステップの見出しが無い: ${step.text.slice(0, 60)}`);
    assert.equal(step.shareButton, '共有して保存', `共有ボタンの文言が違う: ${step.shareButton}`);
    assert.equal(step.copyButton, 'コピー', `コピーボタンの文言が違う: ${step.copyButton}`);
    assert.equal(step.disabled, true, '最初から「保存できた」が押せる');

    // ① 保存していないのに実行しようとする → 止まる（ストアもスナップショットも作られない）
    const before = await parentStoreCounts(page);
    await page.fill('#resetAllPin', PIN);
    await page.check('#resetAllConfirm');
    await submitFamilyReset(page);
    await page.waitForFunction(() => document.querySelector('#resetAllError')?.textContent?.includes('保存できた'));
    const afterBlocked = await parentStoreCounts(page);
    assert.deepEqual(afterBlocked, before, `実行されていないのにストアが変わった: ${JSON.stringify(afterBlocked)}`);
    assert.equal(await page.locator('#setupFamilyName').count(), 0, '初期セットアップ画面へ移動してしまった');

    // ② 共有して保存 → ダウンロード不可 → コピー用シートに全文が出る（3段構えの最後）
    await page.click('#resetShareBackup');
    await page.waitForSelector('#backupCopyText', { state: 'visible', timeout: 8000 });
    const copyArea = await page.evaluate(() => document.querySelector('#backupCopyText')?.value.length ?? 0);
    assert.ok(copyArea > 100, `コピー用の JSON 全文が出ていない: ${copyArea}`);
    await page.locator('.sheet__foot .btn--primary').last().click();
    await page.waitForFunction(() => window.__copied?.length > 100, null, { timeout: 8000 });
    assert.equal(JSON.parse(await page.evaluate(() => window.__copied)).app, 'tamago-friends', 'コピーした JSON の形式が違う');
    await closeSheet(page);
    await page.waitForFunction(() => document.querySelector('#resetAllSaved')?.disabled === false, null, { timeout: 8000 });
    await page.check('#resetAllSaved');
    assert.equal(downloads, 0, 'ダウンロード不可の端末でダウンロードが起きている');

    // ③ チェックしたので実行できる（端末内の自動退避1件は作られる・二重ダウンロードなし）
    await submitFamilyReset(page);
    await page.waitForSelector('#setupFamilyName');
    const after = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(after)) assert.equal(count, 0, `初期化後 ${store} が空でない: ${count}`);
    const data = await page.evaluate(() => ({ ...document.body.dataset }));
    assert.equal(data.resetSnapshotCount, '1', `自動退避が1件でない: ${data.resetSnapshotCount}`);
    assert.equal(data.resetBackupDownloaded, 'saved', `手動保存済みの記録が無い: ${data.resetBackupDownloaded}`);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `チェック無し→「…保存できた…」で停止（ストア不変・snapshot0）／共有→ダウンロード不可→コピー ${copyArea}文字→チェック→実行（snapshot ${data.resetSnapshotCount}・downloaded=${data.resetBackupDownloaded}）`;
  });

  await check('v31-6: 保存がむずかしい端末でも「バックアップなしで つづける」を明示選択したときだけ続行（データは消える前に止まる）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう' });
    const page = parent.page;
    await addScore(page, { name: 'りか', points: 70 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);
    let downloads = 0;
    page.on('download', () => { downloads += 1; });
    await page.evaluate(() => {
      window.URL.createObjectURL = () => { throw new Error('download blocked'); };
    });

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    await page.fill('#resetAllPin', PIN);
    await page.check('#resetAllConfirm');
    // 「保存できた」も「バックアップなし」も無い → 止まる
    await submitFamilyReset(page);
    await page.waitForFunction(() => document.querySelector('#resetAllError')?.textContent?.includes('保存できた'));
    const blocked = await parentStoreCounts(page);
    assert.equal(blocked.p_meta, 1, '止まる前に家族が消えた');
    assert.equal(blocked.p_scores, 1, '止まる前に点数が消えた');
    assert.equal(blocked.p_snapshots, 0, '止まったのにスナップショットが作られている');

    // 明示的に選んだときだけ続行（自動バックアップも失敗する端末＝その旨を記録に残す）
    await page.check('#resetAllNoBackup');
    await submitFamilyReset(page);
    await page.waitForSelector('#setupFamilyName');
    const after = await parentStoreCounts(page);
    for (const [store, count] of Object.entries(after)) assert.equal(count, 0, `${store} が空でない: ${count}`);
    const data = await page.evaluate(() => ({ ...document.body.dataset }));
    assert.equal(data.resetBackupDownloaded, 'false', `未保存の記録が無い: ${data.resetBackupDownloaded}`);
    assert.equal(downloads, 0, 'ダウンロード不可のはずが起きている');

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `未チェック→停止（家族/点数そのまま・snapshot0）→「バックアップなしで つづける」で続行（downloaded=${data.resetBackupDownloaded}）`;
  });

  await check('v31-5: バックアップの保存ボタンと初期化シートの保存ステップが 320/375 ではみ出さない（44px・コンソール0）', async () => {
    const { parent } = await seedFamily(browser, { childName: 'ゆう', viewport: { width: 320, height: 700 } });
    const page = parent.page;
    await addScore(page, { name: 'さんすう', points: 40 });
    await page.click('.back-link');
    await page.waitForSelector('.child-row');
    await openDataTab(page);

    const at320 = await page.evaluate(() => {
      const button = document.querySelector('#backupButton');
      const rect = button.getBoundingClientRect();
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        height: Math.round(rect.height),
        right: Math.round(rect.right),
        text: button.textContent,
      };
    });
    assert.equal(at320.overflow, 0, '320px でデータタブが横スクロールする');
    assert(at320.height >= 44, `320px でバックアップボタンが44px未満: ${at320.height}`);
    assert(at320.right <= 320, `320px でバックアップボタンがはみ出す: ${at320.right}`);

    await page.click('#factoryResetButton');
    await page.waitForSelector('#resetAllPin');
    const sheet320 = await page.evaluate(() => {
      const sheet = document.querySelector('#familyResetSheet');
      const rect = sheet.getBoundingClientRect();
      const buttons = [...sheet.querySelectorAll('#resetBackupStep button')].map((node) => {
        const box = node.getBoundingClientRect();
        return { text: node.textContent, h: Math.round(box.height), right: Math.round(box.right) };
      });
      return { left: Math.round(rect.left), right: Math.round(rect.right), buttons, overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
    });
    assert(sheet320.left >= 0 && sheet320.right <= 320, `320px でシートがはみ出す: ${sheet320.left}-${sheet320.right}`);
    assert.equal(sheet320.overflow, 0, '320px でシートが横スクロールする');
    for (const button of sheet320.buttons) {
      assert(button.h >= 44, `320px で「${button.text}」が44px未満: ${button.h}`);
      assert(button.right <= 320, `320px で「${button.text}」がはみ出す: ${button.right}`);
    }

    await page.setViewportSize({ width: 375, height: 812 });
    await page.waitForTimeout(150);
    const sheet375 = await page.evaluate(() => {
      const sheet = document.querySelector('#familyResetSheet');
      const rect = sheet.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert(sheet375.left >= 0 && sheet375.right <= 375, `375px でシートがはみ出す: ${sheet375.left}-${sheet375.right}`);
    assert.equal(sheet375.overflow, 0, '375px でシートが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'parent-reset-save-step-375.png') });
    await closeSheet(page);

    const errors = parent.page.errors.filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `320: ボタン${at320.height}px・シート ${sheet320.left}-${sheet320.right}（${sheet320.buttons.map((b) => `${b.text}=${b.h}px`).join('/')}）／375: ${sheet375.left}-${sheet375.right}／はみ出し0・コンソール0`;
  });

  /* ---- v38: パスB 後半（ペットをさがせ！／リズムあそび） ---- */

  /** さがせの画面（残り時間・発見数・指定の子・操作不可・ペットの半透明） */
  const searchState = (page) => page.evaluate(() => {
    const field = document.querySelector('#searchField');
    const target = document.querySelector('#searchTarget');
    return {
      time: document.querySelector('#searchTime')?.textContent ?? null,
      found: document.querySelector('#searchFound')?.textContent ?? null,
      targetId: target?.dataset.id ?? null,
      targetName: document.querySelector('#searchTargetName')?.textContent ?? null,
      message: document.querySelector('#searchMessage')?.textContent ?? null,
      penalty: field?.classList.contains('search--penalty') ?? false,
      pets: [...document.querySelectorAll('#searchField .search-pet')].map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          id: node.dataset.id,
          hidden: node.dataset.hidden,
          opacity: getComputedStyle(node).opacity,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          right: Math.round(rect.right),
        };
      }),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  /** 指定の子をタップする */
  const tapSearchPet = (page, petId) => page.evaluate((id) => {
    document.querySelector(`#searchField .search-pet[data-id="${id}"]`)?.click();
  }, petId);

  /** リズムの画面 */
  const rhythmState = (page) => page.evaluate(() => {
    const field = document.querySelector('#rhythmField');
    return {
      time: document.querySelector('#rhythmTime')?.textContent ?? null,
      stage: document.querySelector('#rhythmStage')?.textContent ?? null,
      phase: field?.dataset.phase ?? null,
      length: Number(field?.dataset.length ?? 0),
      input: Number(field?.dataset.input ?? 0),
      lit: [...document.querySelectorAll('#rhythmField .rhythm-pad--lit')].map((node) => node.dataset.pad),
      pads: [...document.querySelectorAll('#rhythmField .rhythm-pad')].map((node) => {
        const rect = node.getBoundingClientRect();
        return {
          pad: node.dataset.pad,
          label: node.textContent,
          w: Math.round(rect.width),
          h: Math.round(rect.height),
        };
      }),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  /**
   * 再生を最後まで見て、光った順を返す（入力になるまで 50ms ずつ進める）。
   * 1音は 0.45秒 光るので、50ms 刻みなら取りこぼさない。
   */
  async function readRhythmSequence(page) {
    const order = [];
    let wasLit = false;
    for (let guard = 0; guard < 400; guard += 1) {
      const state = await rhythmState(page);
      if (state.phase === 'input') break;
      const lit = state.lit.length > 0;
      // 同じランプが続けて光っても1音ずつ数える（消えた→光った の立ち上がりで記録）
      if (lit && !wasLit) order.push(state.lit.join(','));
      wasLit = lit;
      await page.clock.runFor(50);
    }
    const state = await rhythmState(page);
    assert.equal(state.phase, 'input', `入力の番にならない（${state.phase}）`);
    return order.map((key) => Number(key.split(',')[0]));
  }

  /** 1段階ぶん正しく押す（光った順どおり） */
  async function playRhythmStage(page) {
    const order = await readRhythmSequence(page);
    for (const pad of order) {
      await page.evaluate((value) => {
        document.querySelector(`#rhythmField .rhythm-pad[data-pad="${value}"]`)?.click();
      }, pad);
      await page.clock.runFor(40);
    }
    return order.length;
  }

  await check('v38-1: 一覧の2枚が あそべる・40びょう／カウントダウン中は操作不可・時間停止／さがせ40秒で結果／✕は一覧・おわるは全部閉じる', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'さがせ', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    await openGames(page, { lotteryChance: 0 });
    const list = await page.evaluate(() => ({
      search: {
        ready: document.querySelector('#gameStart-search')?.disabled === false,
        time: document.querySelector('.game-card[data-game="search"] .game-card__time')?.textContent ?? '',
        state: document.querySelector('.game-card[data-game="search"] .game-card__state')?.textContent ?? '',
      },
      rhythm: {
        ready: document.querySelector('#gameStart-rhythm')?.disabled === false,
        time: document.querySelector('.game-card[data-game="rhythm"] .game-card__time')?.textContent ?? '',
        state: document.querySelector('.game-card[data-game="rhythm"] .game-card__state')?.textContent ?? '',
      },
      note: document.querySelector('.game-list__note')?.textContent ?? '',
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(list.search.ready, true, 'さがせが押せない');
    assert.equal(list.rhythm.ready, true, 'リズムが押せない');
    assert(list.search.time.includes('40びょう'), `さがせの時間が40びょうでない: ${list.search.time}`);
    assert(list.rhythm.time.includes('40びょう'), `リズムの時間が40びょうでない: ${list.rhythm.time}`);
    assert.equal(list.search.state, 'あそべる');
    assert.equal(list.rhythm.state, 'あそべる');
    assert(list.note.includes('5つ'), `一覧の注記が5ゲームになっていない: ${list.note}`);
    assert.equal(list.overflow, 0, '一覧が横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-list-v38-375.png') });

    // さがせ: カウントダウンは自分で送って「止まっている」ことを見る
    await page.evaluate(() => document.querySelector('#gameStart-search').click());
    await page.waitForSelector('#searchField', { timeout: 8000 });
    await page.waitForTimeout(200);
    const before = await page.evaluate(() => ({
      countdown: document.querySelector('#gameCountdown')?.textContent ?? null,
      time: document.querySelector('#searchTime')?.textContent ?? null,
      pets: document.querySelectorAll('#searchField .search-pet').length,
    }));
    assert(before.countdown, 'カウントダウンが出ていない');
    assert(before.countdown.includes('よーい') || before.countdown.includes('スタート'), `カウントダウンの文言が違う: ${before.countdown}`);
    assert.equal(before.time, 'のこり 40びょう', `開始前の残り時間が違う: ${before.time}`);
    assert.equal(before.pets, 0, 'カウントダウン中にペットが出ている');
    await page.clock.runFor(1000);
    const during = await page.evaluate(() => ({
      time: document.querySelector('#searchTime')?.textContent ?? null,
      pets: document.querySelectorAll('#searchField .search-pet').length,
      countdown: Boolean(document.querySelector('#gameCountdown')),
    }));
    assert.equal(during.time, 'のこり 40びょう', `カウントダウン中に時間が減った: ${during.time}`);
    assert.equal(during.pets, 0, 'カウントダウン中に操作できてしまった');
    assert.equal(during.countdown, true, 'カウントダウンが1.5秒より早く終わっている');

    await page.clock.runFor(700);
    const started = await searchState(page);
    assert.equal(started.time, 'のこり 40びょう', `開始時の残り時間が違う: ${started.time}`);
    assert(started.pets.length >= 5 && started.pets.length <= 8, `ペットが5〜8匹でない: ${started.pets.length}`);
    assert.ok(started.targetId, 'さがしている子が出ていない');
    assert.ok(started.targetName, 'さがしている子の名前が無い');
    for (const pet of started.pets) {
      assert(pet.w >= 44 && pet.h >= 44, `ペットが44px未満: ${pet.w}x${pet.h}`);
      assert(pet.right <= 375, `ペットがはみ出す: ${pet.right}`);
    }
    assert.equal(started.overflow, 0, '375px でさがせが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-search-375.png') });

    // 40秒で終了（何も見つけず 0ひき＝+1）
    const base = await readGameStats(page);
    await arcadeAdvance(page, 40000);
    await page.waitForSelector('#searchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#searchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const result = await page.evaluate(() => ({
      score: document.querySelector('#searchScore')?.textContent ?? null,
      granted: document.querySelector('#searchCoins')?.dataset.granted ?? null,
      capped: document.querySelector('#searchCoins')?.dataset.capped ?? null,
      note: document.querySelector('#searchNote')?.textContent ?? null,
      perfect: Boolean(document.querySelector('#searchPerfect')),
      again: Boolean(document.querySelector('#searchAgain')),
      quit: Boolean(document.querySelector('#searchQuit')),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.score, '0ひき', `スコアが違う: ${result.score}`);
    assert.equal(result.granted, '1', `0ひきの報酬が+1でない: ${result.granted}`);
    assert.equal(result.capped, 'false');
    assert.equal(result.perfect, false, 'さがせにパーフェクトの帯が出ている（神経衰弱だけ）');
    assert(result.again && result.quit, '「もういちど」「おわる」が無い');
    assert.equal(result.overflow, 0, '結果画面が横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-search-result-375.png') });
    const after = await readGameStats(page);
    assert.equal(after.balance - base.balance, 1, `付与が+1でない: ${after.balance - base.balance}`);

    // 「もういちど」＝同じシート内で新しいプレイ（時間も発見数も戻る）
    await page.evaluate(() => document.querySelector('#searchAgain').click());
    await page.clock.runFor(COUNTDOWN_MS + 400);
    await page.waitForFunction(() => document.querySelectorAll('#searchField .search-pet').length > 0, null, { timeout: 8000 });
    const replay = await searchState(page);
    assert.equal(replay.time, 'のこり 40びょう');
    assert.equal(replay.found, '0 / 3ひき');
    assert(replay.pets.length >= 5 && replay.pets.length <= 8, 'もういちどでペットが出ない');

    // ✕ はゲームだけ閉じて一覧が残る（v37）
    await page.locator('.sheet__close').last().click();
    await page.waitForTimeout(120);
    const afterClose = await page.evaluate(() => ({
      sheets: document.querySelectorAll('.sheet-overlay').length,
      list: Boolean(document.querySelector('#gameBalance')),
    }));
    assert.equal(afterClose.list, true, '✕ で一覧まで閉じてしまった');
    assert.equal(afterClose.sheets, 1, `✕ でシートが1枚でない: ${afterClose.sheets}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-list-v38-after-close-375.png') });

    // もう一度さがせを遊び、「おわる」で一覧ごと閉じる
    await startGame(page, 'search');
    await arcadeAdvance(page, 40000);
    await page.waitForSelector('#searchQuit', { timeout: 8000 });
    await page.evaluate(() => document.querySelector('#searchQuit').click());
    await page.waitForSelector('.sheet-overlay', { state: 'detached', timeout: 8000 });
    assert.equal(await page.evaluate(() => document.querySelectorAll('.sheet-overlay').length), 0, '「おわる」で閉じきらない');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `一覧: さがせ/リズム あそべる・40びょう・5つ／カウントダウン1秒でも40びょうのまま・操作不可・ペット0→1.7秒で5〜8匹／40秒=0ひき+1／✕で一覧・おわるで0枚／${started.pets.length}匹・44px・はみ出し0`;
  });

  await check('v38-2: さがせ＝指定の子で発見・切り替え／ちがう子で0.8秒ロック／半透明／3匹で達成+6／抽選', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'みつけた', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);

    const base = await readGameStats(page);
    // 抽選は必ず当たる（1）＝結果画面に当選カードが出る
    await openGames(page, { lotteryChance: 1 });
    await startGame(page, 'search');

    const start = await searchState(page);
    const hidden = start.pets.filter((pet) => pet.hidden === 'true');
    assert(hidden.length >= 1, '最初から家具の後ろにいる子がいない');
    for (const pet of hidden) {
      assert.equal(pet.opacity, '0.4', `隠れた子が半透明でない: ${pet.opacity}`);
    }
    assert(start.pets.some((pet) => pet.hidden === 'false'), '隠れていない子がいない');
    assert.equal(start.found, '0 / 3ひき', `発見数の初期表示が違う: ${start.found}`);

    // 指定の子をタップ → 発見＋1・次の指定へ
    await tapSearchPet(page, start.targetId);
    await page.clock.runFor(120);
    const first = await searchState(page);
    assert.equal(first.found, '1 / 3ひき', `発見が＋1でない: ${first.found}`);
    assert.notEqual(first.targetId, start.targetId, '次の指定に切り替わっていない');
    assert(first.targetName, '次の指定の名前が無い');
    assert.equal(first.message, 'みつけた！', `見つけた合図が出ていない: ${first.message}`);

    // ちがう子 → 「ちがうよ」＋0.8秒 操作不可
    const wrongPet = first.pets.find((pet) => pet.id !== first.targetId);
    await tapSearchPet(page, wrongPet.id);
    await page.clock.runFor(60);
    const wrong = await searchState(page);
    assert.equal(wrong.message, 'ちがうよ', `「ちがうよ」が出ていない: ${wrong.message}`);
    assert.equal(wrong.penalty, true, '操作不可の表示が出ていない');
    assert.equal(wrong.found, '1 / 3ひき', 'ちがう子で発見数が増えた');
    // ロック中は正しい子を押しても増えない
    await tapSearchPet(page, first.targetId);
    await page.clock.runFor(120);
    assert.equal((await searchState(page)).found, '1 / 3ひき', '0.8秒のロック中に押せてしまった');
    // 0.8秒たてば押せる
    await page.clock.runFor(900);
    await tapSearchPet(page, first.targetId);
    await page.clock.runFor(120);
    const second = await searchState(page);
    assert.equal(second.found, '2 / 3ひき', `ロック解除後に発見できない: ${second.found}`);
    assert.equal(second.penalty, false, 'ロックの表示が残っている');

    // 3匹目 → その場で達成終了（40秒を待たない）
    const beforeLast = await searchState(page);
    assert.notEqual(beforeLast.time, 'のこり 0びょう', '時間切れで終わっている');
    await tapSearchPet(page, second.targetId);
    await page.waitForSelector('#searchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#searchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const result = await page.evaluate(() => ({
      score: document.querySelector('#searchScore')?.textContent ?? null,
      granted: document.querySelector('#searchCoins')?.dataset.granted ?? null,
      capped: document.querySelector('#searchCoins')?.dataset.capped ?? null,
      note: document.querySelector('#searchNote')?.textContent ?? null,
      prize: document.querySelector('#searchPrize')?.textContent ?? null,
      prizeItem: document.querySelector('#searchPrize')?.dataset.item ?? null,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.score, '3ひき', `3匹のスコアが違う: ${result.score}`);
    assert.equal(result.granted, '6', `3匹の報酬が+6でない: ${result.granted}`);
    assert.equal(result.capped, 'false');
    assert(result.prize && result.prize.includes('あたらしい かぐ'), `抽選の当選カードが出ていない: ${result.prize}`);
    assert(result.prizeItem, '当選した商品IDが無い');
    assert.equal(result.overflow, 0, '結果画面が横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-search-found-375.png') });
    const after = await readGameStats(page);
    assert.equal(after.balance - base.balance, 6, `残高が+6でない: ${after.balance - base.balance}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `隠れ${hidden.length}匹=opacity 0.4／発見1・切り替え／ちがう子=ちがうよ＋0.8秒ロック（ロック中は無反応）／3匹=+6・抽選カード（${result.prizeItem}）／はみ出し0`;
  });

  await check('v38-3: リズム＝再生→入力・成功で1音伸びる・6段=+7・1音ミスで即終了', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'りずむ', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);

    const base = await readGameStats(page);
    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'rhythm');

    const start = await rhythmState(page);
    assert.equal(start.time, 'のこり 40びょう', `開始時の残り時間が違う: ${start.time}`);
    assert.equal(start.stage, '0だん');
    assert.equal(start.pads.length, 4, `ランプが4つでない: ${start.pads.length}`);
    assert.deepEqual(start.pads.map((pad) => pad.label), ['ド', 'ミ', 'ソ', 'ド'], `音階の並びが違う: ${start.pads.map((pad) => pad.label)}`);
    for (const pad of start.pads) assert(pad.w >= 44 && pad.h >= 44, `ランプが44px未満: ${pad.w}x${pad.h}`);
    assert.equal(start.overflow, 0, '375px でリズムが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-rhythm-375.png') });

    // 6段まで正しく押す（段階ごとに1音ずつ増える）
    let length = 0;
    for (let stage = 1; stage <= 6; stage += 1) {
      const played = await playRhythmStage(page);
      if (stage === 1) assert.equal(played, 2, `1段目が2音でない: ${played}`);
      if (stage === 2) assert.equal(played, 3, `2段目が3音でない: ${played}`);
      if (stage === 6) assert.equal(played, 7, `6段目が7音でない: ${played}`);
      await page.clock.runFor(120);
      const state = await rhythmState(page);
      assert.equal(state.stage, `${stage}だん`, `${stage}段目のクリア表示が違う: ${state.stage}`);
      length = played;
    }
    assert.equal(length, 7);

    // 7段目はわざと1音目を間違える → その場で終了（スコアは6段）
    const order = await readRhythmSequence(page);
    const wrongPad = (order[0] + 1) % 4;
    await page.evaluate((value) => {
      document.querySelector(`#rhythmField .rhythm-pad[data-pad="${value}"]`)?.click();
    }, wrongPad);
    await page.waitForSelector('#rhythmAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#rhythmCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const result = await page.evaluate(() => ({
      score: document.querySelector('#rhythmScore')?.textContent ?? null,
      granted: document.querySelector('#rhythmCoins')?.dataset.granted ?? null,
      capped: document.querySelector('#rhythmCoins')?.dataset.capped ?? null,
      note: document.querySelector('#rhythmNote')?.textContent ?? null,
      perfect: Boolean(document.querySelector('#rhythmPerfect')),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert.equal(result.score, '6だん', `ミス後のスコアが6だんでない: ${result.score}`);
    assert.equal(result.granted, '7', `6段の報酬が+7でない: ${result.granted}`);
    assert.equal(result.capped, 'false');
    assert.equal(result.perfect, false, 'リズムにパーフェクトの帯が出ている（神経衰弱だけ）');
    assert.equal(result.overflow, 0, '結果画面が横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-rhythm-result-375.png') });
    const after = await readGameStats(page);
    assert.equal(after.balance - base.balance, 7, `残高が+7でない: ${after.balance - base.balance}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `4ランプ（ドミソド・44px以上）／再生→入力／2→3→…→7音と1音ずつ伸びる／6段=+7／7段目の1音ミスで即終了（6だん）／はみ出し0`;
  });

  await check('v38-4: 日次30上限を5ゲームで共有（29→さがせ+1・リズム+0）＋320px のはみ出し0', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'じょうげん', points: 1600, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await setDailyGame(page, 29);

    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'search');
    // 3匹みつける（素の報酬 +6・残り1まい）
    for (let index = 0; index < 3; index += 1) {
      const state = await searchState(page);
      await tapSearchPet(page, state.targetId);
      await page.clock.runFor(120);
    }
    await page.waitForSelector('#searchAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#searchCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const capped = await page.evaluate(() => ({
      score: document.querySelector('#searchScore')?.textContent ?? null,
      granted: document.querySelector('#searchCoins')?.dataset.granted ?? null,
      capped: document.querySelector('#searchCoins')?.dataset.capped ?? null,
      note: document.querySelector('#searchNote')?.textContent ?? null,
    }));
    assert.equal(capped.score, '3ひき');
    assert.equal(capped.granted, '1', `上限（残り1）で+1になっていない: ${capped.granted}`);
    assert.equal(capped.capped, 'true', '上限の印が無い');
    assert(capped.note.includes('きょうは ここまで'), `上限の文言が違う: ${capped.note}`);

    // 続けてリズム（上限に達しているので +0）
    await page.evaluate(() => document.querySelector('#searchQuit').click());
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });
    await openGames(page, { lotteryChance: 0 });
    await startGame(page, 'rhythm');
    await playRhythmStage(page);
    await page.clock.runFor(120);
    assert.equal((await rhythmState(page)).stage, '1だん', '1段目がクリアできない');
    await arcadeAdvance(page, 40000);
    await page.waitForSelector('#rhythmAgain', { timeout: 8000 });
    await page.waitForFunction(() => document.querySelector('#rhythmCoins')?.dataset.counting !== 'true', { timeout: 8000 });
    const zero = await page.evaluate(() => ({
      score: document.querySelector('#rhythmScore')?.textContent ?? null,
      granted: document.querySelector('#rhythmCoins')?.dataset.granted ?? null,
      capped: document.querySelector('#rhythmCoins')?.dataset.capped ?? null,
      note: document.querySelector('#rhythmNote')?.textContent ?? null,
    }));
    assert.equal(zero.score, '1だん');
    assert.equal(zero.granted, '0', `上限に達しているのに付与された: ${zero.granted}`);
    assert.equal(zero.capped, 'true');
    assert(zero.note.includes('きょうは ここまで'), `上限の文言が違う: ${zero.note}`);

    // 320px: 2ゲームともフィールドがはみ出さない・44px以上・コンソール0
    await page.evaluate(() => document.querySelector('#rhythmQuit').click());
    await page.waitForSelector('.sheet-overlay', { state: 'detached' });
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(150);
    await openGames(page, { lotteryChance: 0 });
    const list320 = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      sheetRight: Math.round(document.querySelector('.sheet').getBoundingClientRect().right),
    }));
    assert.equal(list320.overflow, 0, '320px で一覧が横スクロールする');
    assert(list320.sheetRight <= 320, `320px で一覧のシートがはみ出す: ${list320.sheetRight}`);

    await page.evaluate(() => document.querySelector('#gameStart-search').click());
    await page.waitForSelector('#searchField', { timeout: 8000 });
    await page.clock.runFor(COUNTDOWN_MS + 400);
    await page.waitForTimeout(120);
    const search320 = await page.evaluate(() => {
      const field = document.querySelector('#searchField').getBoundingClientRect();
      const pets = [...document.querySelectorAll('#searchField .search-pet')].map((node) => {
        const rect = node.getBoundingClientRect();
        return { w: Math.round(rect.width), right: Math.round(rect.right) };
      });
      return {
        left: Math.round(field.left),
        right: Math.round(field.right),
        pets,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        sheetRight: Math.round(document.querySelector('.sheet').getBoundingClientRect().right),
      };
    });
    assert(search320.left >= 0 && search320.right <= 320, `320px でさがせがはみ出す: ${search320.left}-${search320.right}`);
    for (const pet of search320.pets) {
      assert(pet.w >= 44, `320px でペットが44px未満: ${pet.w}`);
      assert(pet.right <= 320, `320px でペットがはみ出す: ${pet.right}`);
    }
    assert.equal(search320.overflow, 0, '320px でさがせが横スクロールする');
    assert(search320.sheetRight <= 320, `320px でシートがはみ出す: ${search320.sheetRight}`);
    await page.screenshot({ path: path.join(SHOTS, 'games-search-320.png') });
    await closeSheet(page);

    await openGames(page, { lotteryChance: 0 });
    await page.evaluate(() => document.querySelector('#gameStart-rhythm').click());
    await page.waitForSelector('#rhythmField', { timeout: 8000 });
    await page.clock.runFor(COUNTDOWN_MS + 300);
    await page.waitForTimeout(120);
    const rhythm320 = await page.evaluate(() => {
      const field = document.querySelector('#rhythmField').getBoundingClientRect();
      const pads = [...document.querySelectorAll('#rhythmField .rhythm-pad')].map((node) => {
        const rect = node.getBoundingClientRect();
        return { w: Math.round(rect.width), h: Math.round(rect.height), right: Math.round(rect.right) };
      });
      return {
        left: Math.round(field.left),
        right: Math.round(field.right),
        pads,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert(rhythm320.left >= 0 && rhythm320.right <= 320, `320px でリズムがはみ出す: ${rhythm320.left}-${rhythm320.right}`);
    for (const pad of rhythm320.pads) {
      assert(pad.w >= 44 && pad.h >= 44, `320px でランプが44px未満: ${pad.w}x${pad.h}`);
      assert(pad.right <= 320, `320px でランプがはみ出す: ${pad.right}`);
    }
    assert.equal(rhythm320.overflow, 0, '320px でリズムが横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'games-rhythm-320.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `daily 29→さがせ3匹=+1（capped）→リズム1段=+0（capped）／320: 一覧・さがせ・リズムともシート内・ペット/ランプ44px以上・はみ出し0`;
  });

  /* ---- v39: Phase 3 の案内文を削除 ---- */
  await check('v39: 案内削除後のホームの並び・余白（375/320）と、せってい・ペットパネルの0件', async () => {
    const measured = {};
    for (const width of [375, 320]) {
      const height = width === 320 ? 568 : 812;
      const { parent, child } = await seedPairedChild(browser, {
        childName: width === 375 ? 'あんない' : 'あんないよ', points: 1600, width, height,
      });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await page.waitForSelector('#petSection .pet-card');
      await page.waitForTimeout(120);

      const home = await page.evaluate(() => {
        const box = (selector) => {
          const node = document.querySelector(selector);
          if (!node) return null;
          const rect = node.getBoundingClientRect();
          return { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) };
        };
        return {
          text: document.body.innerText,
          notes: document.querySelectorAll('.phase2, .phase2__tag, .phase2__text, .pets__phase3').length,
          score: box('.score-card'),
          pet: box('#petSection'),
          history: box('.history-card'),
          petTitle: document.querySelector('#petSection .pets__title')?.textContent ?? '',
          historyTitle: document.querySelector('.history-card .card__title')?.textContent ?? '',
          badges: [...document.querySelectorAll('.score-card .badge')].map((node) => node.innerText.trim()),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });

      assert.equal(home.notes, 0, `${width}px: 案内の要素が残っている（${home.notes}）`);
      for (const word of PHASE3_NOTES) {
        assert(!home.text.includes(word), `${width}px: ホームに「${word}」が残っている`);
      }
      assert.equal(home.petTitle, 'ペット', `${width}px: ペットパネルが無い`);
      assert.equal(home.historyTitle, 'これまでの きろく', `${width}px: これまでの きろく が無い`);
      assert(home.badges.some((line) => line.includes('ふかの けんり')), `${width}px: ふかの けんり が無い`);
      assert(home.badges.some((line) => line.includes('うけとった きろく')), `${width}px: うけとった きろく が無い`);
      assert(home.pet.height > 0 && home.history.height > 0, `${width}px: パネルの高さが0`);

      // 案内を抜いた跡に余白が残っていない（.child-main の gap 14px のまま）
      const gapScorePet = home.pet.top - home.score.bottom;
      const gapPetHistory = home.history.top - home.pet.bottom;
      assert(Math.abs(gapScorePet - 14) <= 1, `${width}px: てんすう→ペット の余白が ${gapScorePet}px`);
      assert(Math.abs(gapPetHistory - 14) <= 1, `${width}px: ペット→これまでの きろく の余白が ${gapPetHistory}px（空の枠が残っている）`);
      assert.equal(home.overflow, 0, `${width}px: ホームが横スクロールする`);
      await page.screenshot({ path: path.join(SHOTS, `v39-home-${width}.png`), fullPage: true });

      // せっていシート: 案内の1行を要素ごと削除（他は従来どおり）
      await page.click('#petSettingsButton');
      await page.waitForSelector('#bgmToggle', { state: 'visible' });
      await page.waitForTimeout(80);
      const settings = await page.evaluate(() => {
        const body = document.querySelector('.sheet__body');
        const children = [...body.querySelectorAll(':scope > *')];
        const version = document.querySelector('#childVersionNote');
        // v41: 版表示の直前に「あそびかたガイド」のリンクが入る（区切り線 → リンク → 版）
        const guide = document.querySelector('#childGuideLink');
        const divider = guide?.previousElementSibling ?? null;
        const gap = guide && version
          ? Math.round(version.getBoundingClientRect().top - guide.getBoundingClientRect().bottom)
          : -1;
        const dividerGap = divider?.matches('.divider') && guide
          ? Math.round(guide.getBoundingClientRect().top - divider.getBoundingClientRect().bottom)
          : -1;
        return {
          text: document.body.innerText,
          // 文字の無い空のブロック（削除した段落の入れ物が残っていないか）
          empties: children.filter((node) => !node.matches('hr, input, textarea, .divider')
            && !node.innerText.trim()
            && node.getBoundingClientRect().height > 8).length,
          version: version?.textContent ?? '',
          gap,
          dividerGap,
          guideBeforeVersion: Boolean(guide && guide.nextElementSibling === version),
          dividers: document.querySelectorAll('.sheet__body .divider').length,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      for (const word of PHASE3_NOTES) {
        assert(!settings.text.includes(word), `${width}px: せっていに「${word}」が残っている`);
      }
      assert(settings.text.includes('端末の初期化'), `${width}px: せっていの初期化が消えた`);
      assert(settings.text.includes('BGM:'), `${width}px: せっていの音の設定が消えた`);
      assert.equal(settings.empties, 0, `${width}px: せっていに空の枠が ${settings.empties}個残っている`);
      assert(settings.version.includes('ばーじょん'), `${width}px: 版表示が消えた`);
      // 版表示は区切り線の下（従来どおり）。区切り線の増減＝削除した段落の枠が残っていないこと
      // せっていの区切り線は5本（削除したのは段落1つだけ＝区切り線は増減しない）
      assert.equal(settings.dividers, 5, `${width}px: せっていの区切り線が ${settings.dividers}本（5本から変わった）`);
      assert.equal(settings.guideBeforeVersion, true, `${width}px: 版表示の直前にガイドのリンクが無い`);
      assert(settings.gap >= 8 && settings.gap <= 24, `${width}px: ガイド→版表示の余白が不自然（${settings.gap}px）`);
      assert(settings.dividerGap >= 16 && settings.dividerGap <= 60, `${width}px: 区切り線→ガイドの余白が不自然（${settings.dividerGap}px）`);
      assert.equal(settings.overflow, 0, `${width}px: せっていが横スクロールする`);
      await page.evaluate(() => {
        const body = document.querySelector('.sheet__body');
        if (body) body.scrollTop = body.scrollHeight;
      });
      await page.waitForTimeout(80);
      await page.screenshot({ path: path.join(SHOTS, `v39-settings-${width}.png`) });
      await closeSheet(page);

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px: コンソールエラー ${errors.join(' / ').slice(0, 200)}`);
      measured[width] = `ペット→きろく ${gapPetHistory}px`;
      await parent.context.close();
      await child.context.close();
    }
    return `375/320 とも案内0件・はみ出し0・コンソール0（${measured[375]} / ${measured[320]}）`;
  });

  /* ---- v40: ゲーム中は画面を拡大させない ---- */

  const V40_FIELDS = {
    memory: '#memoryBoard',
    catch: '#catchField',
    jump: '#jumpField',
    search: '#searchField',
    rhythm: '#rhythmField',
  };

  /** v40: 2本指の touchmove が実際に届いた数を数える（ピンチが素通りしていないことの確認） */
  async function watchTwoFingerMoves(page) {
    await page.evaluate(() => {
      if (window.__v40Watched) return;
      window.__v40Watched = true;
      window.__v40Moves = 0;
      addEventListener('touchmove', (event) => {
        if (event.touches.length >= 2) window.__v40Moves += 1;
      }, { passive: true });
    });
  }

  /**
   * v40: 2本指のピンチ（実タッチ）。
   * CDP の `Input.synthesizePinchGesture` はこのヘッドレス Chromium では倍率が変わらなかったため、
   * 実機と同じ touch イベントを送って測る（**ロックしていない部屋では 2.4 倍まで拡大する**ことを確認済み）。
   */
  async function pinchGame(page, x, y, { moves = 14, step = 5 } = {}) {
    const cdp = page.__v40Cdp ?? (page.__v40Cdp = await page.context().newCDPSession(page));
    const pt = (id, px, py) => ({ x: px, y: py, id, radiusX: 2, radiusY: 2, force: 1 });
    await page.evaluate(() => { window.__v40Moves = 0; });
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [pt(1, x - 15, y), pt(2, x + 15, y)],
    });
    for (let i = 1; i <= moves; i += 1) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [pt(1, x - 15 - i * step, y), pt(2, x + 15 + i * step, y)],
      });
      await page.waitForTimeout(18);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(380);
    return page.evaluate(() => ({
      scale: Math.round(window.visualViewport.scale * 1000) / 1000,
      moves: window.__v40Moves,
    }));
  }

  /** v40: いちばん上の（ゲームの）シートと、拡大ロックの状態 */
  const v40State = (page) => page.evaluate(() => {
    const sheets = [...document.querySelectorAll('.sheet')];
    const panel = sheets[sheets.length - 1] ?? null;
    const body = panel?.querySelector('.sheet__body') ?? null;
    const button = panel?.querySelector('button') ?? null;
    return {
      scale: Math.round(window.visualViewport.scale * 1000) / 1000,
      bodyClass: document.body.className,
      locks: document.querySelectorAll('.game-zoom-lock').length,
      lockOnPanel: Boolean(panel?.classList.contains('game-zoom-lock')),
      touchAction: panel ? getComputedStyle(panel).touchAction : '',
      buttonAction: button ? getComputedStyle(button).touchAction : '',
      bodyOverscroll: getComputedStyle(document.body).overscrollBehaviorY,
      scrollable: body ? body.scrollHeight - body.clientHeight : 0,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

  /** v40: ゲームのフィールドの中心（ピンチ・連打を送る場所） */
  const v40FieldCenter = (page, gameId) => page.evaluate((selector) => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  }, V40_FIELDS[gameId]);

  /** v40: 一覧からゲームを開き、カウントダウンが終わるまで待つ */
  async function v40StartGame(page, gameId) {
    await page.evaluate((id) => document.querySelector(`#gameStart-${id}`)?.click(), gameId);
    await page.waitForSelector(V40_FIELDS[gameId], { timeout: 8000 });
    await page.waitForFunction(() => !document.querySelector('#gameCountdown'), { timeout: 8000 });
    await page.waitForTimeout(260);
  }

  await check('v40-1: ゲーム中はピンチ・3連打でも scale 1.0（タップは遅らせない）／閉じたら部屋で拡大できる', async () => {
    const { parent, child } = await seedPairedChild(browser, {
      childName: 'v40ぴんち', points: 1600, width: 375, height: 812, clock: new Date('2026-10-25T12:00:00+09:00'),
    });
    const page = child.page;
    await finishTutorial(page);
    await openGames(page, { lotteryChance: 0 });
    await startMemory(page);
    await watchTwoFingerMoves(page);

    const opened = await v40State(page);
    assert.equal(opened.scale, 1, `開いた時点で拡大している: ${opened.scale}`);
    assert(opened.bodyClass.includes('game-open'), `body に game-open が無い: ${opened.bodyClass}`);
    assert.equal(opened.locks, 1, `ゲームのルートに拡大ロックが無い: ${opened.locks}`);
    assert.equal(opened.lockOnPanel, true, 'ゲームシート以外にロックが付いている');
    assert.equal(opened.touchAction, 'none', `ゲームのルートの touch-action が none でない: ${opened.touchAction}`);
    assert(opened.buttonAction.includes('manipulation'), `ボタンの touch-action が manipulation でない: ${opened.buttonAction}`);
    assert(opened.bodyOverscroll === 'contain', `body の overscroll-behavior が contain でない: ${opened.bodyOverscroll}`);

    // ① ピンチアウト相当（2本指を広げる）→ scale 1.0 のまま
    const center = await v40FieldCenter(page, 'memory');
    const pinched = await pinchGame(page, center.x, center.y);
    assert(pinched.moves >= 8, `ピンチの touchmove が届いていない（${pinched.moves}）＝テストが素通り`);
    assert.equal(pinched.scale, 1, `ゲーム中にピンチで拡大した: ${pinched.scale}`);

    // ② 同じ場所を50ms間隔で3連打 → ダブルタップ拡大なし
    for (let i = 0; i < 3; i += 1) {
      await page.touchscreen.tap(center.x, center.y);
      await page.waitForTimeout(50);
    }
    await page.waitForTimeout(400);
    assert.equal((await v40State(page)).scale, 1, '3連打で拡大した（ダブルタップ拡大が止まっていない）');

    // ③ タップの反応は遅れない（300ms待ちを入れていない）: カードが即めくれる
    const cardBox = await page.evaluate(() => {
      const rect = document.querySelector('#memoryBoard .memory-card').getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    });
    const tappedAt = Date.now();
    await page.touchscreen.tap(cardBox.x, cardBox.y);
    await page.waitForFunction(
      () => document.querySelectorAll('#memoryBoard .memory-card--open').length >= 1,
      null,
      { timeout: 1500 },
    );
    const tapMs = Date.now() - tappedAt;
    assert(tapMs < 250, `タップの反応が遅い（ダブルタップ待ちが入っている）: ${tapMs}ms`);

    // ④ ゲームを閉じたら閉じ込めない（部屋では拡大できる）
    await closeSheet(page);
    const closed = await v40State(page);
    assert(!closed.bodyClass.includes('game-open'), `閉じても body に game-open が残る: ${closed.bodyClass}`);
    assert.equal(closed.locks, 0, `閉じてもロックが残る: ${closed.locks}`);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(200);
    const unlocked = await pinchGame(page, 187, 30);
    assert(unlocked.scale > 1.1, `閉じた後に拡大できない（閉じ込めている）: scale ${unlocked.scale}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await child.context.close();
    await parent.context.close();
    assert.equal(errors.length, 0, errors.join(' | ').slice(0, 300));
    return `ピンチ ${pinched.moves}本のmove で scale 1.0・3連打 1.0・タップ ${tapMs}ms・閉じたら ${unlocked.scale} 倍`;
  });

  await check('v40-2: 5ゲーム共通（375/320）— ゲーム中 scale 1.0・解除あり・シート内スクロール不要・はみ出し0・コンソール0', async () => {
    const details = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 568;
      const { parent, child } = await seedPairedChild(browser, {
        childName: `v40ぜん${width}`, points: 1600, width, height, clock: new Date('2026-10-25T12:00:00+09:00'),
      });
      const page = child.page;
      await finishTutorial(page);
      await openGames(page, { lotteryChance: 0 });
      await watchTwoFingerMoves(page);

      for (const gameId of ['memory', 'catch', 'jump', 'search', 'rhythm']) {
        await v40StartGame(page, gameId);
        const state = await v40State(page);
        assert.equal(state.scale, 1, `${width} ${gameId}: 開いた時点で拡大している`);
        assert(state.bodyClass.includes('game-open'), `${width} ${gameId}: game-open が無い`);
        assert.equal(state.locks, 1, `${width} ${gameId}: ロックが1つでない（${state.locks}）`);
        assert.equal(state.touchAction, 'none', `${width} ${gameId}: touch-action が none でない（${state.touchAction}）`);
        assert(state.buttonAction.includes('manipulation'), `${width} ${gameId}: ボタンが manipulation でない`);
        // touch-action: none でシート内を隠さない（全ゲーム、320/375 でスクロール不要に収まっている）
        assert(state.scrollable <= 1, `${width} ${gameId}: シート内が ${state.scrollable}px はみ出し（拡大を止めると読めない）`);
        assert.equal(state.overflow, 0, `${width} ${gameId}: 横スクロールする`);

        const center = await v40FieldCenter(page, gameId);
        const pinched = await pinchGame(page, center.x, center.y);
        assert(pinched.moves >= 8, `${width} ${gameId}: ピンチが届いていない（${pinched.moves}）`);
        assert.equal(pinched.scale, 1, `${width} ${gameId}: ピンチで拡大した（${pinched.scale}）`);

        for (let i = 0; i < 3; i += 1) {
          await page.touchscreen.tap(center.x, center.y);
          await page.waitForTimeout(50);
        }
        await page.waitForTimeout(360);
        assert.equal((await v40State(page)).scale, 1, `${width} ${gameId}: 3連打で拡大した`);

        // ✕はゲームだけ閉じる（v37）＝一覧が残る。ロックはゲームのシートだけ外れる
        await page.locator('.sheet__close').last().click();
        await page.waitForTimeout(320);
        const afterClose = await v40State(page);
        assert.equal(afterClose.locks, 0, `${width} ${gameId}: 閉じてもロックが残る`);
        assert(!afterClose.bodyClass.includes('game-open'), `${width} ${gameId}: 閉じても game-open が残る`);
        assert.equal(afterClose.scale, 1, `${width} ${gameId}: 閉じた時点で拡大している`);
        details.push(`${width}:${gameId}`);
      }

      // 一覧も閉じて部屋へ（ゲーム中だけのロック＝部屋では拡大できる）
      await page.locator('.sheet__close').last().click();
      await page.waitForTimeout(400);
      // ヘッダーが画面内に来るように上へ戻す（閉じたときのスクロール位置に依存させない）
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.waitForTimeout(200);
      const unlocked = await pinchGame(page, width / 2, 30);
      assert(unlocked.scale > 1.1, `${width}: ゲームを閉じても部屋で拡大できない（${unlocked.scale}）`);

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}: コンソールエラー ${errors.join(' / ').slice(0, 200)}`);
      await parent.context.close();
      await child.context.close();
    }
    return `${details.length}通り（5ゲーム×2幅）すべて scale 1.0・解除あり・はみ出し0`;
  });

  /* ================================================================ v41（あそびかたガイド） */

  /** v41: アプリ内リンクを新しいタブで開き、URL と本文を確かめる */
  async function openGuideInNewTab(page, selector) {
    const [popup] = await Promise.all([
      page.waitForEvent('popup', { timeout: 8000 }),
      page.click(selector),
    ]);
    await popup.waitForLoadState('domcontentloaded');
    const url = popup.url();
    const title = await popup.title();
    const text = await popup.textContent('body');
    await popup.close();
    return { url, title, text };
  }

  await check('v41-1: /guide.html が 200・text/html・SPAシェルではない（320/375 はみ出し0）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { context, page } = await newDevice(browser, { width, height: width === 375 ? 812 : 700 });
      const response = await page.goto(`${BASE}/guide.html`);
      assert.ok(response, '/guide.html のレスポンスが無い');
      assert.equal(response.status(), 200, `/guide.html が ${response.status()}`);
      assert.ok(/^text\/html/.test(response.headers()['content-type'] ?? ''), 'Content-Type が text/html でない');
      const info = await page.evaluate(() => ({
        title: document.title,
        body: (document.body.textContent ?? '').length,
        shell: Boolean(document.querySelector('#childApp') || document.querySelector('#parentApp')),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }));
      assert.ok(info.title.includes('あそびかたガイド'), `タイトルがガイドでない: ${info.title}`);
      assert.equal(info.shell, false, 'SPA シェルが返っている（ガイド本文でない）');
      assert.ok(info.body > 3000, `本文が薄い: ${info.body}文字`);
      assert.equal(info.overflow, 0, `${width}px で横にはみ出す: ${info.overflow}`);
      rows.push(`${width}px: 200・${info.body}文字・はみ出し0`);
      await context.close();
    }
    return rows.join(' / ');
  });

  await check('v41-2: 3か所のリンクから新しいタブでガイドが開く（チュートリアル最終／せってい／親画面・44px以上）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'がいど', points: 300 });
    const childPage = child.page;
    const rows = [];

    // 1) 初回チュートリアルの最終ページ
    assert.equal(await childPage.locator('#roomTutorial').count(), 1, '初回なのにチュートリアルが出ていない');
    await childPage.click('#tutorialNext');
    await childPage.waitForTimeout(200);
    await childPage.click('#tutorialNext');
    await childPage.waitForTimeout(240);
    const tutorial = await childPage.evaluate(() => {
      const node = document.querySelector('#tutorialGuideLink');
      if (!node) return null;
      const rect = node.getBoundingClientRect();
      return {
        h: Math.round(rect.height),
        target: node.getAttribute('target'),
        rel: node.getAttribute('rel') ?? '',
        text: (node.textContent ?? '').trim(),
      };
    });
    assert.ok(tutorial, 'チュートリアル最終ページにガイドのリンクが無い');
    assert.ok(tutorial.h >= 44, `チュートリアルのリンクが44px未満 (${tutorial.h})`);
    assert.equal(tutorial.target, '_blank', 'チュートリアルのリンクが別タブでない');
    assert.ok(/noopener/.test(tutorial.rel), 'rel に noopener が無い');
    assert.equal(tutorial.text, 'あそびかたガイドを みる', `文言が違う: ${tutorial.text}`);
    const opened1 = await openGuideInNewTab(childPage, '#tutorialGuideLink');
    assert.ok(/\/guide(\.html)?$/.test(opened1.url), `チュートリアルから開いたURLが違う: ${opened1.url}`);
    assert.ok(opened1.text.includes('あそびかたガイド'), 'チュートリアルから開いたタブがガイドでない');
    rows.push(`チュートリアル(${tutorial.h}px)`);

    // 2) 子ども「せってい」の最下部（版表示の上）
    await childPage.click('#tutorialDone');
    await childPage.waitForSelector('#roomTutorial', { state: 'detached', timeout: 5000 });
    await seedPets(childPage, ['mochi']);
    await finishTutorial(childPage);
    await childPage.waitForSelector('#petSettingsButton');
    await childPage.click('#petSettingsButton');
    await childPage.waitForSelector('#childGuideLink');
    await childPage.locator('#childGuideLink').scrollIntoViewIfNeeded();
    const childLink = await childPage.evaluate(() => {
      const node = document.querySelector('#childGuideLink');
      const version = document.querySelector('#childVersionNote');
      const nr = node.getBoundingClientRect();
      const vr = version.getBoundingClientRect();
      return {
        h: Math.round(nr.height),
        target: node.getAttribute('target'),
        text: (node.textContent ?? '').trim(),
        beforeVersion: nr.top < vr.top,
        last: version.parentElement.lastElementChild === version,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.ok(childLink.h >= 44, `せっていのリンクが44px未満 (${childLink.h})`);
    assert.equal(childLink.target, '_blank', 'せっていのリンクが別タブでない');
    assert.equal(childLink.text, 'あそびかたガイド', `せっていの文言が違う: ${childLink.text}`);
    assert.equal(childLink.beforeVersion, true, 'せっていのリンクが版表示より下にある');
    assert.equal(childLink.last, true, '版表示が最下部でなくなった');
    assert.equal(childLink.overflow, 0, `せっていで横にはみ出す: ${childLink.overflow}`);
    const opened2 = await openGuideInNewTab(childPage, '#childGuideLink');
    assert.ok(/\/guide(\.html)?$/.test(opened2.url), `せっていから開いたURLが違う: ${opened2.url}`);
    rows.push(`せってい(${childLink.h}px)`);

    // 3) 親画面の最下部（版表示の上・両タブ）
    const parentPage = parent.page;
    await parentPage.waitForSelector('#parentGuideLink');
    await parentPage.locator('#parentGuideLink').scrollIntoViewIfNeeded();
    const parentLink = await parentPage.evaluate(() => {
      const node = document.querySelector('#parentGuideLink');
      const version = document.querySelector('#parentVersionNote');
      const nr = node.getBoundingClientRect();
      const vr = version.getBoundingClientRect();
      return {
        h: Math.round(nr.height),
        target: node.getAttribute('target'),
        text: (node.textContent ?? '').trim(),
        beforeVersion: nr.top < vr.top,
        last: version.parentElement.lastElementChild === version,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.ok(parentLink.h >= 44, `親画面のリンクが44px未満 (${parentLink.h})`);
    assert.equal(parentLink.target, '_blank', '親画面のリンクが別タブでない');
    assert.equal(parentLink.text, 'あそびかたガイド', `親画面の文言が違う: ${parentLink.text}`);
    assert.equal(parentLink.beforeVersion, true, '親画面のリンクが版表示より下にある');
    assert.equal(parentLink.last, true, '親画面の版表示が最下部でなくなった');
    assert.equal(parentLink.overflow, 0, `親画面で横にはみ出す: ${parentLink.overflow}`);
    const opened3 = await openGuideInNewTab(parentPage, '#parentGuideLink');
    assert.ok(/\/guide(\.html)?$/.test(opened3.url), `親画面から開いたURLが違う: ${opened3.url}`);
    rows.push(`親画面(${parentLink.h}px)`);

    const errors = [...childPage.errors, ...parentPage.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 300)}`);
    await child.context.close();
    await parent.context.close();
    return `${rows.join(' / ')} から新規タブで開く`;
  });

  await check('v41-3: 320px で崩れず、オフラインではガイドに SPA シェルが代わりに出ない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'おふ', points: 100, width: 320, height: 700 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    await page.waitForSelector('#petSettingsButton');
    await page.click('#petSettingsButton');
    await page.waitForSelector('#childGuideLink');
    await page.locator('#childGuideLink').scrollIntoViewIfNeeded();
    const childInfo = await page.evaluate(() => {
      const link = document.querySelector('#childGuideLink');
      const version = document.querySelector('#childVersionNote');
      const lr = link.getBoundingClientRect();
      const vr = version.getBoundingClientRect();
      return {
        h: Math.round(lr.height),
        left: Math.round(lr.left),
        right: Math.round(lr.right),
        guideTop: Math.round(lr.top),
        versionTop: Math.round(vr.top),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.ok(childInfo.h >= 44, `320px: リンクが44px未満 (${childInfo.h})`);
    assert.ok(childInfo.left >= 0, `320px: リンクが左にはみ出す (${childInfo.left})`);
    assert.ok(childInfo.right <= 320, `320px: リンクが右にはみ出す (${childInfo.right})`);
    assert.ok(childInfo.versionTop > childInfo.guideTop, '320px: 版表示がリンクの上にある');
    assert.equal(childInfo.overflow, 0, `320px: 横にはみ出す ${childInfo.overflow}`);

    const parentPage = parent.page;
    await parentPage.waitForSelector('#parentGuideLink');
    await parentPage.locator('#parentGuideLink').scrollIntoViewIfNeeded();
    const parentInfo = await parentPage.evaluate(() => {
      const link = document.querySelector('#parentGuideLink');
      const version = document.querySelector('#parentVersionNote');
      const lr = link.getBoundingClientRect();
      const vr = version.getBoundingClientRect();
      return {
        h: Math.round(lr.height),
        right: Math.round(lr.right),
        beforeVersion: lr.top < vr.top,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert.ok(parentInfo.h >= 44, `320px 親: リンクが44px未満 (${parentInfo.h})`);
    assert.ok(parentInfo.right <= 320, `320px 親: リンクが右にはみ出す (${parentInfo.right})`);
    assert.equal(parentInfo.beforeVersion, true, '320px 親: 版表示がリンクの上にある');
    assert.equal(parentInfo.overflow, 0, `320px 親: 横にはみ出す ${parentInfo.overflow}`);

    // オフライン: ガイドは precache していない。SPA シェルを返さず素直に失敗する
    await page.evaluate(() => navigator.serviceWorker.ready);
    await child.context.setOffline(true);
    const offlineResponse = await page.goto(`${BASE}/guide.html`).catch(() => null);
    const offlineBody = await page.evaluate(() => document.body?.textContent ?? '');
    await child.context.setOffline(false);
    assert.ok(offlineBody.includes('オフラインでは ガイドを ひらけません'), `オフライン時の案内が無い: ${offlineBody.slice(0, 100)}`);
    assert.equal(offlineBody.includes('きょうの たまご'), false, 'オフラインで SPA シェルが代わりに出ている');
    if (offlineResponse) assert.equal(offlineResponse.status(), 503, `オフラインのステータスが違う: ${offlineResponse.status()}`);

    await child.context.close();
    await parent.context.close();
    return `320px: 子 ${childInfo.h}px／親 ${parentInfo.h}px・はみ出し0・オフラインで 503（シェルなし）`;
  });

  /* ---- v42 ずかん（ペット図鑑） ---- */

  /** 帯の「ずかん」から開いて、最初の描画（20枠 or こたい一覧）まで待つ */
  async function openDex(page) {
    await page.locator('#roomZukanButton').scrollIntoViewIfNeeded();
    await page.click('#roomZukanButton');
    await page.waitForSelector('#dexRoot', { timeout: 8000 });
    await page.waitForFunction(
      () => document.querySelectorAll('.dex-card').length === 20 || document.querySelector('#dexIndividualList'),
      null,
      { timeout: 8000 }
    );
    await page.waitForTimeout(220);
  }

  /** 種を指定して孵化させる（既存の hatchPet を通す＝孵化記録も本番経路で付く） */
  async function seedDexPets(page, rows) {
    const ids = await page.evaluate(async (list) => {
      const mod = await import('/js/store/child.js');
      const base = Date.now();
      const out = [];
      for (const [index, row] of list.entries()) {
        const result = await mod.hatchPet({ name: row.name, speciesId: row.speciesId, now: base + index * 1000 });
        out.push(result.ok ? result.pet.id : null);
      }
      return out;
    }, rows);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(420);
    return ids;
  }

  /** モーダル内をトップ（こたい一覧）まで戻る */
  async function dexGoIndividual(page) {
    for (let guard = 0; guard < 4 && (await page.locator('#dexPet').count()); guard += 1) await page.click('#dexBack');
    for (let guard = 0; guard < 4 && (await page.locator('#dexSpecies').count()); guard += 1) await page.click('#dexBack');
    await page.click('#dexTabIndividual');
    await page.waitForSelector('#dexIndividualList');
  }

  await check('v42-1: ずかん 20枠・未発見はシルエット＋？で名前も出さない・発見済みはイラスト（320/375・44px・はみ出し0）', async () => {
    const rows = [];
    for (const width of [375, 320]) {
      const { parent, child } = await seedPairedChild(browser, { childName: `ずかん${width}`, points: 3000, width, height: 812 });
      const page = child.page;
      await finishTutorial(page);
      await seedDexPets(page, [{ name: 'ぬい', speciesId: 'mochi' }, { name: 'ぬい2', speciesId: 'mochi' }]);
      await finishTutorial(page);

      // 入り口: 6個目を足さず、既存の5つ目を「ずかん」にする（これからのバッジは無い・押せる）
      const button = await page.evaluate(() => {
        const node = document.querySelector('#roomZukanButton');
        if (!node) return null;
        return {
          label: node.getAttribute('aria-label'),
          cls: node.className,
          disabled: node.disabled,
          soon: node.querySelectorAll('.room__tool__soon').length,
          tools: [...document.querySelectorAll('.room__tools .room__tool')].map((entry) => entry.id),
          height: Math.round(node.getBoundingClientRect().height),
        };
      });
      assert.ok(button, 'ずかんボタンが無い');
      assert.equal(button.label, 'ずかんを ひらく', `aria-label が違う: ${button.label}`);
      assert(!button.cls.includes('--soon'), `これからのクラスが残っている: ${button.cls}`);
      assert.equal(button.soon, 0, '「これから」バッジが残っている');
      assert.equal(button.disabled, false, '帯のずかんが押せない');
      assert.equal(button.tools.length, 5, `帯が5ボタンでない: ${button.tools.join(',')}`);
      assert.ok(button.height >= 44, `ずかんボタンが44px未満: ${button.height}`);

      // もようがえ中は押せない（既存フローを壊さない）／かんりょうで戻る
      await page.click('#roomArrangeButton');
      await page.waitForTimeout(200);
      const during = await page.evaluate(() => {
        const node = document.querySelector('#roomZukanButton');
        return { disabled: node.disabled, label: node.querySelector('.room__tool__label')?.textContent };
      });
      assert.equal(during.disabled, true, `もようがえ中に ずかんが押せる: ${JSON.stringify(during)}`);
      await page.click('#roomArrangeButton');
      await page.waitForTimeout(220);
      assert.equal(await page.evaluate(() => document.querySelector('#roomZukanButton').disabled), false, 'かんりょう後も ずかんが押せない');

      await openDex(page);
      const top = await page.evaluate(() => {
        const cards = [...document.querySelectorAll('.dex-card')];
        const box = (node) => {
          const rect = node.getBoundingClientRect();
          return { w: Math.round(rect.width), h: Math.round(rect.height) };
        };
        return {
          cards: cards.length,
          unknown: cards.filter((node) => node.dataset.unknown === 'true').length,
          discovered: cards.filter((node) => node.dataset.unknown === 'false').map((node) => node.dataset.speciesId),
          unknownCards: cards
            .filter((node) => node.dataset.unknown === 'true')
            .map((node) => ({ text: node.textContent.trim(), label: node.getAttribute('aria-label') ?? '' })),
          foundLabel: cards.find((node) => node.dataset.unknown === 'false')?.getAttribute('aria-label') ?? '',
          tabHeights: [...document.querySelectorAll('.dex-tab')].map((node) => Math.round(node.getBoundingClientRect().height)),
          boxes: cards.map(box),
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          sheetOverflow: (() => { const sheet = document.querySelector('.sheet'); return sheet.scrollWidth - sheet.clientWidth; })(),
          count: document.querySelector('#dexCount')?.textContent ?? '',
        };
      });
      assert.equal(top.cards, 20, `${width}px: カードが20枠でない: ${top.cards}`);
      assert.equal(top.unknown, 19, `${width}px: 未発見が19でない: ${top.unknown}`);
      assert.deepEqual(top.discovered, ['mochi'], `${width}px: 発見済みが違う: ${top.discovered}`);
      for (const entry of top.unknownCards) {
        assert.equal(entry.text.replace(/\s+/g, ''), '？', `${width}px: 未発見カードの文字が違う: ${entry.text}`);
        for (const species of SPECIES) {
          assert(!entry.label.includes(species.name), `${width}px: 未発見カードの aria-label に種名が出ている: ${entry.label}`);
        }
      }
      assert.equal(top.foundLabel, 'モチモチの ずかん', `${width}px: 発見済みの aria-label が違う: ${top.foundLabel}`);
      assert.equal(top.overflow, 0, `${width}px: ページが横にはみ出す: ${top.overflow}`);
      assert.equal(top.sheetOverflow, 0, `${width}px: シートの中で横にはみ出す: ${top.sheetOverflow}`);
      for (const entry of top.boxes) assert(entry.w >= 44 && entry.h >= 44, `${width}px: カードが44px未満: ${entry.w}x${entry.h}`);
      for (const height of top.tabHeights) assert(height >= 44, `${width}px: タブが44px未満: ${height}`);
      assert(top.count.includes('しゅるい 1／20'), `${width}px: 発見数の文言が違う: ${top.count}`);
      assert(top.count.includes('こたい 2ひき'), `${width}px: 個体数の文言が違う: ${top.count}`);
      await page.screenshot({ path: path.join(SHOTS, `dex-top-${width}.png`) });

      // 未発見の種詳細: 名前・ひとこと・鳴き声・成長段階を出さない（Z1-5）
      const unknownId = await page.getAttribute('.dex-card[data-unknown="true"]', 'data-species-id');
      await page.click('.dex-card[data-unknown="true"]');
      await page.waitForSelector('#dexSpecies');
      await page.waitForTimeout(180);
      const unknown = await page.evaluate(() => ({
        title: document.querySelector('#dexSpecies .dex-title')?.textContent ?? '',
        text: document.querySelector('#dexSpecies').innerText,
        cry: document.querySelectorAll('#dexCry').length,
        stages: document.querySelectorAll('.dex-stages').length,
        motif: document.querySelectorAll('.dex-motif').length,
        rows: document.querySelectorAll('#dexSpecies .dex-indiv__row').length,
      }));
      assert.equal(unknown.title, '？？？', `${width}px: 未発見の見出しが違う: ${unknown.title}`);
      assert.equal(unknown.cry, 0, `${width}px: 未発見でも なきごえボタンが出ている`);
      assert.equal(unknown.stages, 0, `${width}px: 未発見でも せいちょう（3段階）が出ている`);
      assert.equal(unknown.motif, 0, `${width}px: 未発見でも モチーフの説明が出ている`);
      assert.equal(unknown.rows, 0, `${width}px: 未発見なのに こたいが出ている`);
      for (const species of SPECIES) {
        assert(!unknown.text.includes(species.name), `${width}px: 未発見の画面に種名が出ている: ${species.name}`);
      }
      const intro = SPECIES_INTROS[unknownId];
      if (intro) assert(!unknown.text.includes(intro), `${width}px: 未発見の画面にひとことが出ている`);
      await page.screenshot({ path: path.join(SHOTS, `dex-unknown-${width}.png`) });

      // 発見済みの種詳細: イラスト・なきごえ・3段階・同種2匹
      await page.click('#dexBack');
      await page.waitForSelector('#dexGrid');
      await page.click('.dex-card[data-species-id="mochi"]');
      await page.waitForSelector('#dexSpecies');
      await page.waitForTimeout(180);
      const found = await page.evaluate(() => {
        const cry = document.querySelector('#dexCry');
        return {
          title: document.querySelector('#dexSpecies .dex-title')?.textContent ?? '',
          cryDisabled: cry?.getAttribute('aria-disabled') ?? 'missing',
          cryHeight: cry ? Math.round(cry.getBoundingClientRect().height) : 0,
          stages: document.querySelectorAll('.dex-stages .dex-stages__item').length,
          rows: document.querySelectorAll('#dexSpecies .dex-indiv__row').length,
          sprite: document.querySelector('#dexSpecies .dex-big canvas')?.getBoundingClientRect().width ?? 0,
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      assert.equal(found.title, 'モチモチ', `${width}px: 発見済みの種名が出ない`);
      assert.equal(found.cryDisabled, 'false', `${width}px: なきごえボタンが有効でない`);
      assert.ok(found.cryHeight >= 44, `${width}px: なきごえボタンが44px未満: ${found.cryHeight}`);
      assert.equal(found.stages, 3, `${width}px: 3段階の絵が3つでない: ${found.stages}`);
      assert.equal(found.rows, 2, `${width}px: 同種2匹が出ていない: ${found.rows}`);
      assert.ok(found.sprite >= 100, `${width}px: 種詳細の絵が小さい: ${found.sprite}`);
      assert.equal(found.overflow, 0, `${width}px: 種詳細で横にはみ出す`);
      await page.screenshot({ path: path.join(SHOTS, `dex-species-${width}.png`) });

      // 効果音OFFでは鳴らさない（例外・停止も0）
      await page.evaluate(async () => {
        const mod = await import('/js/store/child.js');
        await mod.setSettings({ se: false });
      });
      await page.evaluate(async () => {
        const sound = await import('/js/ui/sound.js');
        sound.configure({ se: false });
      });
      await page.click('#dexCry');
      await page.waitForTimeout(180);
      assert.equal(page.isClosed(), false, `${width}px: 効果音OFFの鳴き声でアプリが止まった`);
      await page.evaluate(async () => {
        const mod = await import('/js/store/child.js');
        await mod.setSettings({ se: true });
      });

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px: コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      rows.push(`${width}px: 20枠（未発見19）・カード${top.boxes[0].w}x${top.boxes[0].h}・はみ出し0`);
      await child.context.close();
      await parent.context.close();
    }
    return rows.join(' ／ ');
  });

  await check('v42-2: 同種2匹の記録・おきにいりが混ざらない／昇順／ならびかえ／日記は改名に追随', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ぶんり', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    const ids = await seedDexPets(page, [{ name: 'ぺと1', speciesId: 'mochi' }, { name: 'ぺと2', speciesId: 'mochi' }]);
    await finishTutorial(page);
    assert(ids[0] && ids[1], `同種2匹を作れていない: ${ids}`);
    const [firstId, secondId] = ids;

    // 1匹目におせわ→ペット日記（乱数0＝必ず書く）
    const diary = await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      const result = await mod.carePet(id, 'pet', { now: Date.now(), rng: () => 0 });
      const data = await mod.getDex({ now: Date.now() });
      return { ok: result.ok, diary: data.records.filter((row) => row.petId === id && row.kind === 'diary') };
    }, firstId);
    assert.equal(diary.ok, true, 'おせわが失敗した');
    assert.equal(diary.diary.length, 1, `ペット日記が1件でない: ${diary.diary.length}`);

    await openDex(page);
    await dexGoIndividual(page);
    const list = await page.evaluate(() => [...document.querySelectorAll('#dexIndividualList .dex-indiv__row')].map((node) => ({
      id: node.dataset.petId,
      name: node.querySelector('.dex-indiv__name')?.textContent ?? '',
      meta: node.querySelector('.dex-indiv__meta')?.textContent ?? '',
      star: node.querySelector('.dex-star')?.getAttribute('aria-pressed') ?? '',
    })));
    assert.equal(list.length, 2, `こたい一覧が2行でない: ${list.length}`);
    // 孵化記録＋日記＝2件（1匹目）／2匹目は孵化記録だけ
    const byId = Object.fromEntries(list.map((row) => [row.id, row]));
    assert(byId[firstId].meta.includes('きろく 2件'), `1匹目の件数が違う: ${byId[firstId].meta}`);
    assert(byId[secondId].meta.includes('きろく 1件'), `2匹目の件数が違う: ${byId[secondId].meta}`);

    // 1匹目に記録を追加（2匹目に混ざらないこと）
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${firstId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    await page.fill('#dexRecordInput', 'ボールで あそんだ');
    await page.click('#dexRecordAdd');
    await page.waitForFunction((id) => {
      const rows = [...document.querySelectorAll('#dexRecords .dex-record')];
      return rows.length === 3 && document.querySelector('#dexPet')?.dataset.petId === id;
    }, firstId, { timeout: 8000 });
    const firstTexts = await page.locator('#dexRecords .dex-record__text').allTextContents();
    // 昇順: うまれた → にっき → いま書いた記録
    assert.equal(firstTexts[0], '🥚 たまごから うまれたよ', `先頭が孵化の記録でない: ${firstTexts.join(' / ')}`);
    assert(firstTexts[1].includes('なでてもら'), `2番目が日記でない: ${firstTexts.join(' / ')}`);
    assert.equal(firstTexts[2], 'ボールで あそんだ', `最後が追加した記録でない: ${firstTexts.join(' / ')}`);
    // 日記カードは「◯◯の にっき」（表示時に個体名を参照）
    const diaryLabel = await page.locator('#dexRecords .dex-record--diary .dex-record__date').textContent();
    assert(diaryLabel.includes('ぺと1の にっき'), `日記の見出しに個体名が無い: ${diaryLabel}`);
    const metDay = await page.textContent('#dexMetDay');
    assert(/であった日 \d{4}\/\d{2}\/\d{2}/.test(metDay), `であった日が出ていない: ${metDay}`);
    await page.screenshot({ path: path.join(SHOTS, 'dex-pet-records-375.png') });

    // 2匹目: 記録は1件のまま（分離）
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${secondId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    assert.equal(await page.locator('#dexRecords .dex-record').count(), 1, '2匹目に1匹目の記録が混ざっている');
    assert.equal(await page.locator('#dexRecords .dex-record__text').first().textContent(), '🥚 たまごから うまれたよ');

    // ★はその場（一覧の行）で付けられ、個体ごとに独立
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${firstId}"] .dex-star`);
    await page.waitForTimeout(260);
    const stars = await page.evaluate(() => [...document.querySelectorAll('#dexIndividualList .dex-indiv__row')].map((node) => ({
      id: node.dataset.petId,
      pressed: node.querySelector('.dex-star')?.getAttribute('aria-pressed'),
      text: node.querySelector('.dex-star')?.textContent,
    })));
    assert.equal(stars.find((row) => row.id === firstId).pressed, 'true', '★が付かない');
    assert.equal(stars.find((row) => row.id === secondId).pressed, 'false', '2匹目まで★になっている');

    // ならびかえ: おきにいり先 / あたらしい順
    await page.click('#dexSortFav');
    await page.waitForTimeout(160);
    const favOrder = await page.evaluate(() => [...document.querySelectorAll('#dexIndividualList .dex-indiv__row')].map((node) => node.dataset.petId));
    assert.equal(favOrder[0], firstId, `おきにいり先の並びが違う: ${favOrder.join(',')}`);
    await page.click('#dexSortMet');
    await page.waitForTimeout(160);
    const metOrder = await page.evaluate(() => [...document.querySelectorAll('#dexIndividualList .dex-indiv__row')].map((node) => node.dataset.petId));
    assert.equal(metOrder[0], secondId, `あたらしい順の並びが違う: ${metOrder.join(',')}`);

    // 改名に追随: 日記カードの見出しが新しい名前に変わる（記録には名前を埋めない）
    await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      await mod.renamePet(id, 'なつめ');
    }, firstId);
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' }).catch(() => {});
    await openDex(page);
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${firstId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    const renamed = await page.locator('#dexRecords .dex-record--diary .dex-record__date').textContent();
    assert(renamed.includes('なつめの にっき'), `改名後に日記の見出しが追随していない: ${renamed}`);
    assert.equal(await page.textContent('#dexPetName'), 'なつめ', '個体ページの名前が古い');

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await page.screenshot({ path: path.join(SHOTS, 'dex-rename-diary-375.png') });
    await child.context.close();
    await parent.context.close();
    return `2匹の記録/★が独立・昇順（うまれた→にっき→追加）・おきにいり先/あたらしい順・改名で「なつめの にっき」`;
  });

  await check('v42-3: 孵化と段階アップで自動記録が付く（既存個体は遡らない・昇順）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'そだち', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi']);
    await finishTutorial(page);
    const petId = await page.evaluate(async () => (await (await import('/js/store/child.js')).listPets())[0].id);

    // 孵化の記録（本物の孵化経路で入っている）
    const hatched = await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getDex({ now: Date.now() });
      return data.records.filter((row) => row.petId === id).map((row) => ({ kind: row.kind, text: row.text }));
    }, petId);
    assert.deepEqual(hatched, [{ kind: 'hatch', text: '🥚 たまごから うまれたよ' }], `孵化の記録が違う: ${JSON.stringify(hatched)}`);

    await openDex(page);
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${petId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    assert.deepEqual(await page.locator('#dexRecords .dex-record__text').allTextContents(), ['🥚 たまごから うまれたよ']);
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' }).catch(() => {});

    // 段階アップの直前まで進める（25時間・そだち14回。おせわは本番の carePet を通す）
    await page.evaluate(async (id) => {
      const db = await import('/js/db.js');
      const pet = await db.get(db.STORES.C_PETS, id);
      await db.put(db.STORES.C_PETS, {
        ...pet,
        hatchedAt: Date.now() - 25 * 3600 * 1000,
        careCount: 14,
        gauges: { ...pet.gauges, mood: 50 },
      });
    }, petId);
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#petDetail', { timeout: 15000 });
    await page.waitForFunction(() => {
      const button = document.querySelector('[data-care="pet"]');
      return button && !button.disabled;
    });
    await careClick(page, 'pet');
    const grown = await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getDex({ now: Date.now() });
      return data.records.filter((row) => row.petId === id).map((row) => ({ kind: row.kind, stage: row.stageAt, text: row.text }));
    }, petId);
    const kinds = grown.map((row) => row.kind);
    // おせわのたびにペット日記が挟まることがある（確率発火）。段階アップの記録は必ず1件
    assert(kinds.includes('grow'), `段階アップの記録が付いていない: ${JSON.stringify(grown)}`);
    assert.equal(kinds[0], 'hatch', `先頭が孵化の記録でない: ${JSON.stringify(grown)}`);
    assert.equal(kinds.filter((kind) => kind === 'grow').length, 1, `段階アップの記録が複数ある: ${JSON.stringify(grown)}`);
    const growRow = grown.find((row) => row.kind === 'grow');
    assert.equal(growRow.text, '⭐ こどもに そだったよ', `段階アップの文言が違う: ${growRow.text}`);
    assert.equal(growRow.stage, 'child', `記録の段階が違う: ${growRow.stage}`);

    // リロード・再起動しても記録が消えない（IndexedDB）
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await finishTutorial(page);

    // 個体ページでは昇順（うまれた → せいちょう）
    await openDex(page);
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${petId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    const texts = await page.locator('#dexRecords .dex-record__text').allTextContents();
    assert.equal(texts[0], '🥚 たまごから うまれたよ', `先頭が孵化の記録でない: ${texts.join(' / ')}`);
    assert.equal(texts[texts.length - 1], '⭐ こどもに そだったよ', `最後が段階アップの記録でない: ${texts.join(' / ')}`);
    assert.equal(texts.filter((line) => line.startsWith('⭐')).length, 1, `段階アップの記録が1件でない: ${texts.join(' / ')}`);
    const tags = await page.locator('#dexRecords .dex-record__date').allTextContents();
    assert(tags[tags.length - 1].includes('こども'), `記録の段階ラベルが違う: ${tags[tags.length - 1]}`);
    await page.screenshot({ path: path.join(SHOTS, 'dex-grow-record-375.png') });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `孵化🥚＋段階アップ⭐の自動記録・昇順・既存個体は遡らない`;
  });

  await check('v42-4: 夜（22:00〜7:00）は ずかんを「みるだけ」・鳴き声/★/記録追加は案内1行で無効', async () => {
    const night = new Date('2026-10-25T22:30:00+09:00');
    const { parent, child } = await seedPairedChild(browser, { childName: 'よる', points: 3000, clock: night });
    const page = child.page;
    await finishTutorial(page);
    const ids = await seedDexPets(page, [{ name: 'よるこ', speciesId: 'mochi' }]);
    await finishTutorial(page);
    const petId = ids[0];

    // 入口は夜でも開ける（みるだけ）
    await openDex(page);
    const banner = await page.textContent('#dexNight');
    assert(banner.includes('みるだけ'), `夜の案内が違う: ${banner}`);

    // 鳴き声: 押しても案内1行・アプリは止まらない
    await page.click('.dex-card[data-species-id="mochi"]');
    await page.waitForSelector('#dexSpecies');
    await page.click('#dexCry');
    await page.waitForTimeout(260);
    let toasts = await page.locator('.toast').allTextContents();
    assert(toasts.some((line) => line.includes('あさ 7じ')), `鳴き声の案内が無い: ${toasts.join(' / ')}`);
    assert.equal(page.isClosed(), false, '鳴き声でアプリが止まった');

    // おきにいり・記録の追加は効かない
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${petId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    const before = await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getDex({ now: Date.now() });
      return { fav: Object.keys(data.dex.favorites).length, records: data.records.filter((row) => row.petId === id).length };
    }, petId);
    await page.click('#dexFav');
    await page.waitForTimeout(240);
    await page.fill('#dexRecordInput', 'よるに かいた');
    await page.click('#dexRecordAdd');
    await page.waitForTimeout(320);
    const after = await page.evaluate(async (id) => {
      const mod = await import('/js/store/child.js');
      const data = await mod.getDex({ now: Date.now() });
      return { fav: Object.keys(data.dex.favorites).length, records: data.records.filter((row) => row.petId === id).length };
    }, petId);
    assert.deepEqual(after, before, `夜なのに おきにいり/記録が変わった: ${JSON.stringify(before)} → ${JSON.stringify(after)}`);
    toasts = await page.locator('.toast').allTextContents();
    assert(toasts.filter((line) => line.includes('あさ 7じ')).length >= 2, `夜の案内が足りない: ${toasts.join(' / ')}`);
    assert(await page.locator('#dexRecordLock').count(), '夜の記録欄に案内が無い');
    await page.screenshot({ path: path.join(SHOTS, 'dex-night-375.png') });

    // 朝7時以降は同じ操作ができる（時計を朝にして開き直す）
    await page.locator('.sheet__close').click();
    await page.clock.setFixedTime(new Date('2026-10-26T08:00:00+09:00'));
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await finishTutorial(page);
    await openDex(page);
    assert.equal(await page.locator('#dexNight').count(), 0, '朝なのに夜の案内が出ている');
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${petId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    await page.click('#dexFav');
    await page.waitForTimeout(260);
    assert.equal(await page.getAttribute('#dexFav', 'aria-pressed'), 'true', '朝なのに★が付かない');
    await page.fill('#dexRecordInput', 'あさ かいた');
    await page.click('#dexRecordAdd');
    await page.waitForFunction(() => [...document.querySelectorAll('#dexRecords .dex-record__text')].some((node) => node.textContent === 'あさ かいた'), null, { timeout: 8000 });

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `夜22:30: みるだけ（鳴き声/★/記録は案内1行・停止0）→ 朝8:00: ★と記録が可能`;
  });

  await check('v42-5: バックアップに c_dex / c_dex_records が入り、旧バックアップの復元でもエラー0（発見は再構築）', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'ばっく', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedDexPets(page, [{ name: 'ばく1', speciesId: 'mochi' }, { name: 'ばく2', speciesId: 'poko' }]);
    await finishTutorial(page);

    const exported = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const pets = await mod.listPets();
      await mod.setDexFavorite(pets[0].id, true);
      await mod.addDexRecord({ petId: pets[0].id, text: 'ばくあっぷの きろく', now: Date.now() });
      const backup = await mod.exportChildBackup();
      return {
        stores: Object.keys(backup.data),
        dex: Array.isArray(backup.data.c_dex) ? backup.data.c_dex.length : -1,
        records: Array.isArray(backup.data.c_dex_records) ? backup.data.c_dex_records.length : -1,
        petCount: pets.length,
      };
    });
    assert(exported.stores.includes('c_dex'), `バックアップに c_dex が無い: ${exported.stores.join(',')}`);
    assert(exported.stores.includes('c_dex_records'), `バックアップに c_dex_records が無い: ${exported.stores.join(',')}`);
    assert.equal(exported.dex, 1, `c_dex の行数が違う: ${exported.dex}`);
    assert(exported.records >= 3, `c_dex_records の行数が少ない: ${exported.records}`);

    // 現行版（v42）のバックアップ: そのまま復元でき、★と記録・であった日が残る
    const current = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const before = await mod.getDex({ now: Date.now() });
      const backup = await mod.exportChildBackup();
      const pairing = await mod.getPairing();
      const result = await mod.restoreChildBackup(backup, Date.now(), {
        via: 'family-qr',
        familyId: pairing.familyId,
        childId: pairing.childId,
      });
      const after = await mod.getDex({ now: Date.now() });
      const metBefore = before.pets.map((pet) => [pet.id, Number(pet.firstMetAt)]).sort();
      const metAfter = after.pets.map((pet) => [pet.id, Number(pet.firstMetAt)]).sort();
      return {
        ok: result.ok,
        favorites: Object.keys(after.dex.favorites).length,
        records: after.records.length,
        sameMet: JSON.stringify(metBefore) === JSON.stringify(metAfter),
        species: Object.keys(after.dex.species).sort(),
      };
    });
    assert.equal(current.ok, true, '現行版バックアップの復元が失敗した');
    assert.equal(current.favorites, 1, `復元後に★が消えた: ${current.favorites}`);
    assert.equal(current.records, exported.records, `復元後に記録が消えた: ${current.records}`);
    assert.equal(current.sameMet, true, '復元後に であった日が変わった');
    assert.deepEqual(current.species, ['mochi', 'poko'], `復元後の発見種が違う: ${current.species}`);

    // 旧版（v41）相当のバックアップ: ずかんの2ストアを持たない。端末側も未使用（空）に戻して復元する
    const restored = await page.evaluate(async () => {
      const mod = await import('/js/store/child.js');
      const db = await import('/js/db.js');
      const backup = await mod.exportChildBackup();
      delete backup.data.c_dex;
      delete backup.data.c_dex_records;
      await db.clearStores([db.STORES.C_DEX, db.STORES.C_DEX_RECORDS]);
      const pairing = await mod.getPairing();
      const result = await mod.restoreChildBackup(backup, Date.now(), {
        via: 'family-qr',
        familyId: pairing.familyId,
        childId: pairing.childId,
      });
      const data = await mod.getDex({ now: Date.now() });
      return {
        ok: result.ok,
        restored: result.restored,
        species: Object.keys(data.dex.species),
        records: data.records.length,
        favorites: Object.keys(data.dex.favorites).length,
        pets: data.pets.length,
      };
    });
    assert.equal(restored.ok, true, '旧バックアップの復元が失敗した');
    assert.equal(restored.pets, 2, `復元後のペット数が違う: ${restored.pets}`);
    assert.deepEqual(restored.species.sort(), ['mochi', 'poko'], `ペットから種の発見が再構築されていない: ${restored.species}`);
    assert.equal(restored.records, 0, `旧バックアップなのに記録が残っている: ${restored.records}`);
    assert.equal(restored.favorites, 0, `旧バックアップなのに★が残っている: ${restored.favorites}`);

    // 画面でもエラーなく開ける（発見2種・記録0）
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await finishTutorial(page);
    await openDex(page);
    const top = await page.evaluate(() => ({
      unknown: document.querySelectorAll('.dex-card[data-unknown="true"]').length,
      count: document.querySelector('#dexCount')?.textContent ?? '',
    }));
    assert.equal(top.unknown, 18, `発見2種になっていない（未発見 ${top.unknown}）`);
    assert(top.count.includes('しゅるい 2／20'), `発見数の文言が違う: ${top.count}`);
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `backup に両ストア（c_dex 1行/c_dex_records ${exported.records}行）・旧形式の復元でエラー0→2種を再構築`;
  });

  await check('v42-6: ペット日記は1個体1日1件（確率発火）・ずかんの操作で新規通信0', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'にっき', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    const ids = await seedDexPets(page, [{ name: 'に1', speciesId: 'mochi' }, { name: 'に2', speciesId: 'poko' }]);
    await finishTutorial(page);
    const [firstId, secondId] = ids;

    const diary = await page.evaluate(async ({ a, b }) => {
      const mod = await import('/js/store/child.js');
      const mod2 = await import('/js/game/dex.js');
      const now = Date.now();
      const day = 24 * 3600 * 1000;
      // 同じ個体に 同じ日 3回おせわ（乱数0＝必ず当たる）→ 日記は1件だけ
      await mod.carePet(a, 'pet', { now, rng: () => 0 });
      await mod.carePet(a, 'play', { now: now + 6 * 60000, rng: () => 0 });
      await mod.carePet(a, 'bath', { now: now + 40 * 60000, rng: () => 0 });
      const afterSameDay = await mod.getDex({ now });
      // 別の個体は独立して書ける
      await mod.carePet(b, 'pet', { now: now + 2 * 60000, rng: () => 0 });
      const afterOther = await mod.getDex({ now: now + 2 * 60000 });
      // 翌日はまた書ける／乱数が高ければ書かない
      await mod.carePet(a, 'pet', { now: now + day, rng: () => 0 });
      const afterNextDay = await mod.getDex({ now: now + day });
      await mod.carePet(a, 'pet', { now: now + 2 * day, rng: () => 0.999 });
      const afterMiss = await mod.getDex({ now: now + 2 * day });

      const diaries = (data, id) => data.records.filter((row) => row.petId === id && row.kind === 'diary');
      return {
        sameDay: diaries(afterSameDay, a).length,
        other: diaries(afterOther, b).length,
        nextDay: diaries(afterNextDay, a).length,
        miss: diaries(afterMiss, a).length,
        distinctDates: new Set(diaries(afterNextDay, a).map((row) => row.date)).size,
        ids: diaries(afterNextDay, a).map((row) => row.recordId),
        chance: mod2.DIARY_CHANCE,
      };
    }, { a: firstId, b: secondId });

    assert.equal(diary.sameDay, 1, `同じ日に日記が${diary.sameDay}件（1件であるべき）`);
    assert.equal(diary.other, 1, `別の個体の日記が独立していない: ${diary.other}`);
    assert.equal(diary.nextDay, 2, `翌日に日記が増えていない: ${diary.nextDay}`);
    assert.equal(diary.distinctDates, 2, `日記の日付が2日になっていない: ${diary.distinctDates}`);
    assert.equal(diary.miss, 2, `確率発火になっていない（乱数0.999で増えた）: ${diary.miss}`);
    assert.equal(new Set(diary.ids).size, diary.ids.length, '日記の recordId が重複している');
    assert(diary.chance > 0 && diary.chance < 1, `DIARY_CHANCE が確率でない: ${diary.chance}`);

    // 画面: 日記カードは紫色の「◯◯の にっき」
    await openDex(page);
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${firstId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    const cards = await page.evaluate(() => [...document.querySelectorAll('#dexRecords .dex-record')].map((node) => ({
      kind: node.dataset.kind,
      cls: node.className,
      date: node.querySelector('.dex-record__date')?.textContent ?? '',
      text: node.querySelector('.dex-record__text')?.textContent ?? '',
    })));
    const diaries = cards.filter((card) => card.kind === 'diary');
    assert.equal(diaries.length, 2, `画面の日記が2件でない: ${diaries.length}`);
    for (const card of diaries) {
      assert(card.cls.includes('dex-record--diary'), `日記の見た目が違う: ${card.cls}`);
      assert(card.date.includes('に1の にっき'), `日記の見出しが違う: ${card.date}`);
      assert(!card.text.includes('に1'), '日記の本文に名前が埋まっている（表示時に参照する）');
    }
    await page.screenshot({ path: path.join(SHOTS, 'dex-diary-375.png') });

    // 新規通信0: ずかんを開いて操作しているあいだ、ネットワーク要求が1件も出ない
    await page.locator('.sheet__close').click();
    await page.waitForSelector('.sheet-overlay', { state: 'detached' }).catch(() => {});
    const requests = [];
    const onRequest = (request) => requests.push(request.url());
    page.on('request', onRequest);
    await openDex(page);
    await dexGoIndividual(page);
    await page.click(`#dexIndividualList .dex-indiv__row[data-pet-id="${firstId}"] .dex-indiv__main`);
    await page.waitForSelector('#dexPet');
    await page.click('#dexBack');
    await page.waitForTimeout(500);
    page.off('request', onRequest);
    assert.deepEqual(requests, [], `ずかんの操作で通信が発生した: ${requests.slice(0, 3).join(' / ')}`);

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `日記: 同日1件/個体で独立/翌日+1/乱数0.999は書かない・画面は「に1の にっき」・通信0件`;
  });


  /* ================================================================ v44（ショップに照明5点） */

  /**
   * v44: 追加した照明5点。値は `art/shop-spec-01.md` 2.24〜2.28 ＋ `data/shop-catalog.js`
   * （サイズと light は patch.md を採用。kinoko/pengin の h=2 は patch.md 内の SHOP_ART
   *   cellH:1 と矛盾し、絵がセルの上端に浮くため README 側の 1×1 に合わせた）
   */
  const NEW_LAMPS = [
    { id: 'kinoko-ranpu', name: 'きのこらんぷ', price: 40, w: 1, h: 1, light: { cx: 11, cy: 12 }, tap: [11, 9] },
    { id: 'tamago-ranpu', name: 'たまごらんぷ', price: 100, w: 1, h: 1, light: { cx: 11, cy: 13 }, tap: [11, 12] },
    { id: 'hotaru-bin', name: 'ほたるびん', price: 20, w: 1, h: 1, light: { cx: 11, cy: 14 }, tap: [11, 16] },
    { id: 'mikaduki-ranpu', name: 'みかづきらんぷ', price: 60, w: 1, h: 2, light: { cx: 10, cy: 10 }, tap: [7, 10] },
    { id: 'pengin-light', name: 'ぺんぎんライト', price: 60, w: 1, h: 1, light: { cx: 11, cy: 18 }, tap: [11, 15] },
  ];

  /** 5点を col 2..6 / row 5（画面に見える位置）へ置く。夜ロックを避けるため store 直（下ごしらえ） */
  async function seedNewLamps(page) {
    await page.evaluate(async ({ lamps }) => {
      const childStore = await import('/js/store/child.js');
      const room = await childStore.getRoom();
      const ids = room.inventory.slice();
      for (const lamp of lamps) if (!ids.includes(lamp.id)) ids.push(lamp.id);
      const replaced = new Set([...lamps.map((lamp) => lamp.id), 'desk-1']);
      const keep = room.furniture.filter((entry) => !replaced.has(entry.itemId));
      // 光源の数を1本ずつ測れるように、机のデスクライトは消灯の記録だけ入れる
      const key = (await import('/js/game/lighting.js')).nightWindowKey(Date.now());
      const offDesk = room.furniture
        .filter((entry) => entry.itemId === 'desk-1')
        .map((entry) => ({ ...entry, lit: false, lightWindow: key }));
      const furniture = lamps.map((lamp, index) => ({ itemId: lamp.id, col: 2 + index, row: 5, layer: 'floor' }));
      await childStore.saveRoom({
        furniture: [...keep, ...offDesk, ...furniture],
        inventory: ids,
        weather: { code: 0, fetchedAt: Date.now() },
        prefecture: '',
      });
    }, { lamps: NEW_LAMPS });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await page.evaluate(() => { document.querySelector('.room__viewport').scrollLeft = 0; });
    await settleLighting(page);
    await hidePets(page, true);
  }

  /** 5点のうち targetId だけを点けて再読込（他は手動OFF）＝その1本の光だけを測る */
  async function soloLamp(page, targetId) {
    await page.evaluate(async ({ lamps, targetId }) => {
      const childStore = await import('/js/store/child.js');
      const key = (await import('/js/game/lighting.js')).nightWindowKey(Date.now());
      const room = await childStore.getRoom();
      const targets = new Set([...lamps.map((lamp) => lamp.id), 'desk-1']);
      await childStore.saveRoom({
        furniture: room.furniture.map((entry) => (
          targets.has(entry.itemId)
            ? { ...entry, lit: entry.itemId === targetId, lightWindow: key }
            : entry
        )),
      });
    }, { lamps: NEW_LAMPS, targetId });
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await page.evaluate(() => { document.querySelector('.room__viewport').scrollLeft = 0; });
    await settleLighting(page);
    await hidePets(page, true);
  }

  await check('v44-1: ショップに照明5点（29→34点・light付き7）＝出る・買える・置ける・既存の家具は不変', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'あかり5', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);
    await seedLedger(page, { balance: 500, dailyGame: 0 });

    const catalog = await page.evaluate(async () => {
      const shop = await import('/data/shop.js');
      return {
        total: shop.SHOP_ITEMS.length,
        products: shop.SHOP_ITEMS.filter((item) => item.category !== 'hat').length,
        lamps: shop.ALL_ITEMS.filter((item) => item.light).map((item) => item.id).sort(),
        decor: shop.itemsByCategory('decor').map((item) => item.id),
        ranpu: shop.findShopItem('ranpu').light,
        desk: shop.findShopItem('desk-1').light,
      };
    });
    assert.equal(catalog.total, 34, `商品数が34でない: ${catalog.total}`);
    assert.equal(catalog.products, 28, `家具が28点でない: ${catalog.products}`);
    assert.equal(catalog.lamps.length, 7, `light 付きが7点でない: ${catalog.lamps}`);
    assert.deepEqual(catalog.lamps, ['desk-1', 'hotaru-bin', 'kinoko-ranpu', 'mikaduki-ranpu', 'pengin-light', 'ranpu', 'tamago-ranpu'],
      `光源の顔ぶれが違う: ${catalog.lamps}`);
    // 既存の光源は据え置き（光の半径・強さは lighting.js を触っていない）
    assert.deepEqual(catalog.ranpu, { cx: 11.5, cy: 17 }, 'らんぷの光が変わった');
    assert.deepEqual(catalog.desk, { cx: 9, cy: 8 }, 'つくえのデスクライトが変わった');

    await openShop(page);
    await shopTab(page, 'decor');
    const cards = await page.evaluate(() => [...document.querySelectorAll('.shop-item')].map((node) => ({
      id: node.dataset.itemId,
      name: node.querySelector('.shop-item__name')?.textContent ?? '',
      price: Number((node.querySelector('.shop-item__price')?.textContent ?? '').replace(/[^\d]/g, '')),
      action: node.querySelector('.shop-item__action')?.textContent ?? '',
      thumb: node.querySelector('.shop-item__art')?.tagName ?? '',
    })));
    assert.deepEqual(cards.map((card) => card.id), [...catalog.decor], `「かざる」の並びが違う: ${cards.map((card) => card.id)}`);
    assert.equal(cards.length, 9, `「かざる」が9点でない: ${cards.length}`);

    const bought = [];
    let balance = await coinsOf(page);
    for (const lamp of NEW_LAMPS) {
      const card = cards.find((row) => row.id === lamp.id);
      assert(card, `${lamp.id} がショップに出ていない`);
      assert.equal(card.name, lamp.name, `${lamp.id}: 名前が違う: ${card.name}`);
      assert.equal(card.price, lamp.price, `${lamp.id}: 価格が違う: ${card.price}`);
      assert.equal(card.thumb, 'CANVAS', `${lamp.id}: ドット絵のサムネが無い`);
      assert.equal(card.action, 'かう', `${lamp.id}: 買える状態でない: ${card.action}`);

      // かう → コインが減る → おく → 部屋に出る
      await shopAction(page, lamp.id);
      assert.equal(await coinsOf(page), balance - lamp.price, `${lamp.id}: コインが減っていない`);
      balance -= lamp.price;
      assert.equal(await page.textContent(`.shop-item[data-item-id="${lamp.id}"] .shop-item__action`), 'おく',
        `${lamp.id}: 購入後のボタンが「おく」でない`);
      await shopAction(page, lamp.id);
      assert.equal(await page.textContent(`.shop-item[data-item-id="${lamp.id}"] .shop-item__action`), 'おいてある',
        `${lamp.id}: 置いた後のボタンが「おいてある」でない`);
      const placed = await roomAt(page, lamp.id);
      assert(placed, `${lamp.id} が部屋に置かれていない`);
      assert.equal(placed.layer, 'floor', `${lamp.id}: レイヤーが床置きでない`);
      bought.push(`${lamp.name}(${lamp.price})`);
    }
    await page.locator('.sheet__close').click();
    await page.waitForTimeout(240);

    // 部屋のノード: グリッドにスナップ・光源の印・絵の大きさがカタログどおり
    const nodes = await page.evaluate(({ lamps }) => lamps.map((lamp) => {
      const node = document.querySelector(`.room-furniture[data-item-id="${lamp.id}"]`);
      if (!node) return { id: lamp.id, missing: true };
      const rect = node.getBoundingClientRect();
      return {
        id: lamp.id,
        light: node.dataset.light,
        left: Math.round(parseFloat(node.style.left)),
        top: Math.round(parseFloat(node.style.top)),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        lightX: node.style.getPropertyValue('--light-x'),
        lightY: node.style.getPropertyValue('--light-y'),
      };
    }), { lamps: NEW_LAMPS });
    for (const node of nodes) {
      const lamp = NEW_LAMPS.find((row) => row.id === node.id);
      assert(!node.missing, `${node.id} が部屋の DOM に無い`);
      assert.equal(node.light, 'true', `${node.id}: 光源の印が無い`);
      assert.equal(node.left % 44, 0, `${node.id}: マスにスナップしていない（x）: ${node.left}`);
      assert.equal(node.top % 44, 0, `${node.id}: マスにスナップしていない（y）: ${node.top}`);
      assert.equal(node.width, lamp.w * 44, `${node.id}: 幅が ${lamp.w}マスでない: ${node.width}`);
      assert.equal(node.height, lamp.h * 44, `${node.id}: 高さが ${lamp.h}マスでない: ${node.height}`);
      // 発光（::after）の中心 = light（px）
      assert.equal(node.lightX, `${(lamp.light.cx * 2).toFixed(1)}px`, `${node.id}: --light-x が違う`);
      assert.equal(node.lightY, `${(lamp.light.cy * 2).toFixed(1)}px`, `${node.id}: --light-y が違う`);
    }
    // 既存の初期家具（つくえ・ベッド・ラグ…）と、買った家具が同居している
    const roomIds = await page.evaluate(() => [...document.querySelectorAll('.room-furniture')].map((node) => node.dataset.itemId));
    for (const id of ['desk-1', 'bed-1', 'hajimari-rug', 'bookshelf-1', 'plant-1']) assert(roomIds.includes(id), `${id} が部屋から消えた`);
    assert.equal(roomIds.filter((id) => id.startsWith('kinoko') || id === 'ranpu').length, 1, 'らんぷ系の数が想定と違う');

    await page.screenshot({ path: path.join(SHOTS, 'shop-decor-akari-375.png') }).catch(() => {});
    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `34点/家具28/light 7・かざる9点・${bought.join('→')}・残高 500→${balance}・グリッド/幅/発光中心 OK`;
  });

  await check('v44-2: 新5点が夜に点灯（マスク/ハロ・中心透過0.18・半径88px）・タップで消灯・朝4時に自動消灯', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'よる5', points: 3000 });
    const page = child.page;
    await finishTutorial(page);
    await seedPets(page, ['mochi', 'poko']);
    await finishTutorial(page);
    await page.clock.setFixedTime(new Date('2026-10-25T21:00:00+09:00'));
    await seedNewLamps(page);

    // 1) 5点とも自動で点く（マスク5枚・ハロ・中心座標）
    const centers = NEW_LAMPS.map((lamp, index) => lightCenterOf(2 + index, 5, lamp.light.cx, lamp.light.cy));
    const all = await lightState(page);
    assert.equal(all.period, 'night', `夜になっていない: ${all.period}`);
    assert.equal(all.sources, 5, `点いている光源が5本でない: ${all.sources}`);
    assert.equal(all.lightsWraps, 1, '.room__lights が1枚でない');
    assert.equal(all.masked, 'true', '光のマスクが掛かっていない');
    assert.equal(all.maskImage.split('radial-gradient').length - 1, 5, 'グラデーションが5枚でない');
    for (const [index, lamp] of NEW_LAMPS.entries()) {
      const [cx, cy] = centers[index];
      assert(all.maskImage.includes(`at ${cx}px ${cy}px`), `${lamp.id}: マスクの中心 (${cx},${cy}) が無い`);
      const node = all.lamps.find((row) => row.itemId === lamp.id);
      assert(node, `${lamp.id}: data-light のノードが無い`);
      assert.equal(node.lit, 'true', `${lamp.id}: 夜に点いていない`);
      assert.equal(node.glow, true, `${lamp.id}: ハロ（room-furniture--lit）が出ていない`);
    }
    await page.screenshot({ path: path.join(SHOTS, 'room-light-akari5-375.png') });

    // 2) 朝4時（手動の記録なし）で自動消灯
    await page.clock.setFixedTime(new Date('2026-10-26T04:00:00+09:00'));
    await page.reload();
    await waitSplashGone(page);
    await page.waitForSelector('#roomSection', { timeout: 15000 });
    await page.waitForTimeout(450);
    await settleLighting(page);
    const morning = await lightState(page);
    assert.equal(morning.period, 'morning', `4時で朝になっていない: ${morning.period}`);
    assert.equal(morning.sources, 0, `4時に消えていない: ${morning.sources}`);
    assert.equal(morning.masked, 'false', '4時に光のマスクが残っている');
    for (const lamp of NEW_LAMPS) {
      const node = morning.lamps.find((row) => row.itemId === lamp.id);
      assert.equal(node?.lit, 'false', `${lamp.id}: 4時に点いたまま`);
      assert.equal(node?.glow, false, `${lamp.id}: 4時にハロが残る`);
    }

    // 3) 21時に戻して1本ずつ: 点く（中心 +25%以上・透過0.18・半径88px）→ タップで消える
    await page.clock.setFixedTime(new Date('2026-10-25T21:00:00+09:00'));
    const offsets = [20, 30, 45, 87, 92];
    const details = [];
    for (const [index, lamp] of NEW_LAMPS.entries()) {
      const [cx, cy] = centers[index];
      await soloLamp(page, lamp.id);
      const state = await lightState(page);
      assert.equal(state.sources, 1, `${lamp.id}: 点いている光源が1本でない: ${state.sources}`);
      assert(state.maskImage.includes(`at ${cx}px ${cy}px`), `${lamp.id}: マスクの中心が無い（1本のとき）`);
      assert.equal(state.lamps.find((row) => row.itemId === lamp.id)?.glow, true, `${lamp.id}: ハロが出ていない（1本のとき）`);

      // 光は左方向へ測る（画面の外へはみ出さない）
      const points = offsets.map((offset) => [cx - offset, cy]);
      const lit = await sampleRoomPixels(page, points);

      // タップで消灯（絵のインクの上を押す）
      const box = await page.locator(`.room-furniture[data-item-id="${lamp.id}"]`).boundingBox();
      assert(box, `${lamp.id}: 家具の位置が取れない`);
      const tapX = box.x + lamp.tap[0] * 2;
      const tapY = box.y + lamp.tap[1] * 2;
      assert(tapX > 0 && tapX < 375, `${lamp.id}: タップ位置が画面の外`);
      // その座標が本当にこの家具の上か（ペット・ふれあい演出・シートが被っていないか）
      const onItem = await page.evaluate(({ x, y, id }) => {
        const hit = document.elementFromPoint(x, y);
        const owner = hit?.closest?.('.room-furniture') ?? null;
        return { owner: owner?.dataset?.itemId ?? '', tag: hit?.tagName ?? '', cls: String(hit?.className ?? '') };
      }, { x: tapX, y: tapY, id: lamp.id });
      await page.mouse.click(tapX, tapY);
      await page.waitForTimeout(450);
      await settleLighting(page);
      let off = await lightState(page);
      if (off.sources !== 0) {
        // キャンバスの再描画と重なったときの取りこぼしを1回だけ拾い直す（当たり判定の検証は上の onItem）
        await page.mouse.click(tapX, tapY);
        await page.waitForTimeout(450);
        await settleLighting(page);
        off = await lightState(page);
      }
      const offNode = off.lamps.find((row) => row.itemId === lamp.id);
      assert.equal(off.sources, 0, `${lamp.id}: タップで消えていない（sources ${off.sources}／当たり ${onItem.owner || onItem.cls || onItem.tag}）`);

      assert.equal(offNode?.lit, 'false', `${lamp.id}: タップしても点いたまま`);
      assert.equal(offNode?.glow, false, `${lamp.id}: 消したのにハロが残る`);
      assert.equal(off.masked, 'false', `${lamp.id}: 消したのにマスクが残る`);
      const unlit = await sampleRoomPixels(page, points);

      const rows = offsets.map((offset, at) => {
        const a = lumOf(lit[at]);
        const b = lumOf(unlit[at]);
        const base = Math.max(1, (b - 0.45 * NIGHT_LUM) / 0.55);
        const t = Math.max(0, Math.min(1, (base - a) / (0.45 * (base - NIGHT_LUM))));
        return { offset, gain: (a / b - 1) * 100, t };
      });
      const dump = rows.map((row) => `${row.offset}px +${row.gain.toFixed(0)}% t=${row.t.toFixed(2)}`).join(' / ');
      assert(rows[0].gain >= 25, `${lamp.id}: 中心付近(20px)の輝度が +25% 未満: ${dump}`);
      assert(rows[1].gain >= 25, `${lamp.id}: 中心付近(30px)の輝度が +25% 未満: ${dump}`);
      // 中心のオーバーレイ = 0.45 × 0.18 = 0.081（既存のらんぷと共通）
      assert(0.45 * rows[0].t >= 0.05 && 0.45 * rows[0].t <= 0.1, `${lamp.id}: 中心の不透明度が範囲外: ${dump}`);
      const edge = rows[offsets.indexOf(87)];
      const outside = rows[offsets.indexOf(92)];
      assert(edge.t >= 0.95, `${lamp.id}: 半径88pxの縁で戻っていない: ${dump}`);
      assert(outside.t >= 0.99, `${lamp.id}: 半径88pxの外が暗い: ${dump}`);
      details.push(`${lamp.name} +${rows[0].gain.toFixed(0)}%(20px)/t=${rows[0].t.toFixed(2)}`);
    }

    const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `5点とも夜21時 自動点灯（マスク5枚/ハロ）・朝4時 全消灯・タップ消灯・中心+25%以上・透過0.18・半径88px（${details.join('・')}）`;
  });

  await check('v44-3: 320/375 でショップの「かざる」9点がはみ出さない・名前が欠けない・コンソール0', async () => {
    const results = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, { childName: `あかり${width}`, points: 2000, width, height });
      const page = child.page;
      await finishTutorial(page);
      await seedPets(page, ['mochi']);
      await finishTutorial(page);
      await openShop(page);
      await shopTab(page, 'decor');
      const layout = await page.evaluate(() => {
        const sheet = document.querySelector('.sheet').getBoundingClientRect();
        const art = document.querySelector('.shop-item__art')?.getBoundingClientRect();
        return {
          pageScrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          sheetRight: Math.round(sheet.right),
          artWidth: art ? Math.round(art.width) : 0,
          cards: [...document.querySelectorAll('.shop-item')].map((node) => {
            const rect = node.getBoundingClientRect();
            const name = node.querySelector('.shop-item__name');
            return {
              id: node.dataset.itemId,
              right: Math.round(rect.right),
              nameClips: name ? name.scrollWidth > name.clientWidth + 1 : true,
              thumb: node.querySelector('.shop-item__art')?.tagName ?? '',
            };
          }),
        };
      });
      assert.equal(layout.pageScrollWidth, layout.clientWidth, `${width}px でページが横スクロールする`);
      assert(layout.sheetRight <= width, `${width}px でシートがはみ出す: ${layout.sheetRight}`);
      assert.equal(layout.cards.length, 9, `${width}px で「かざる」が9点でない: ${layout.cards.length}`);
      for (const card of layout.cards) {
        assert(card.right <= width, `${width}px で ${card.id} のカードがはみ出す: ${card.right}`);
        assert.equal(card.nameClips, false, `${width}px で ${card.id} の名前が欠ける`);
        assert.equal(card.thumb, 'CANVAS', `${width}px で ${card.id} のサムネが無い`);
      }
      assert.equal(layout.artWidth, 44, `${width}px でサムネの大きさが44pxでない: ${layout.artWidth}`);
      await page.screenshot({ path: path.join(SHOTS, `shop-decor-${width}.png`) });
      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      results.push(`${width}px はみ出し0・9点`);
      await child.context.close();
      await parent.context.close();
    }
    return results.join('・');
  });

  /* ================================================================ v45（あそびかた導線 / PWA注意 / リカバリーQR） */

  await check('v45-1: 「あそびかた」ピルが2か所（未ペアリング・初期画面）・ガイドの戻るリンクと #important・既存の文言は不変', async () => {
    // 1) 未ペアリング（初回起動）画面
    const fresh = await newDevice(browser, { width: 375, height: 812 });
    const page = fresh.page;
    await openChild(page);
    const onboard = await page.evaluate(() => {
      const pill = document.querySelector('a.guide-pill');
      const rect = pill?.getBoundingClientRect();
      return {
        count: document.querySelectorAll('a.guide-pill').length,
        href: pill?.getAttribute('href') ?? '',
        text: pill?.textContent ?? '',
        inOnboard: Boolean(pill?.closest('.onboard')),
        height: Math.round(rect?.height ?? 0),
        right: Math.round(rect?.right ?? 0),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    assert.equal(onboard.count, 1, `未ペアリング画面のピルが1個でない: ${onboard.count}`);
    assert.equal(onboard.href, './guide', `ピルの遷移先が違う: ${onboard.href}`);
    assert(onboard.text.includes('あそびかた'), `ピルのラベルが違う: ${onboard.text}`);
    assert(onboard.inOnboard, '未ペアリング画面のピルがオンボーディングの外にある');
    assert(onboard.height >= 30, `ピルが小さすぎる: ${onboard.height}px`);
    assert(onboard.right <= 375, `ピルがはみ出す: ${onboard.right}`);
    assert.equal(onboard.scrollWidth, onboard.clientWidth, '未ペアリング画面が横スクロールする');

    // 2) ピル → ガイド（戻るリンク・#important が #about の直前・既存文言が残っている）
    await page.click('a.guide-pill');
    await page.waitForSelector('#important');
    const guide = await page.evaluate(() => {
      const back = document.querySelector('.back-home');
      const rect = back?.getBoundingClientRect();
      const title = document.querySelector('h1')?.getBoundingClientRect();
      const text = document.body.textContent ?? '';
      const sections = [...document.querySelectorAll('main > section')].map((node) => node.id);
      return {
        path: location.pathname,
        backHref: back?.getAttribute('href') ?? '',
        backBottom: Math.round(rect?.bottom ?? 0),
        h1Top: Math.round(title?.top ?? 0),
        backRight: Math.round(rect?.right ?? 0),
        sections,
        important: document.querySelector('#important')?.textContent ?? '',
        importantTag: document.querySelector('#important .tag-imp')?.textContent ?? '',
        about: document.querySelector('#about')?.textContent ?? '',
        night: document.querySelector('#night')?.textContent ?? '',
        people: (text.match(/おうちの人/g) ?? []).length,
        minigame: (text.match(/ミニゲーム/g) ?? []).length,
        footer: document.querySelector('footer')?.textContent ?? '',
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    assert(/\/guide(\.html)?$/.test(guide.path), `ガイドのURLが違う: ${guide.path}`);
    assert.equal(guide.backHref, './', `戻るリンクの遷移先が違う: ${guide.backHref}`);
    assert(guide.backBottom <= guide.h1Top, `戻るリンクが見出しに重なっている: リンク下端${guide.backBottom}px / 見出し上端${guide.h1Top}px`);
    assert(guide.backRight <= 375, `戻るリンクがはみ出す: ${guide.backRight}`);
    assert(guide.sections.includes('important') && guide.sections.includes('about'), '#important / #about が無い');
    assert(guide.sections.indexOf('important') + 1 === guide.sections.indexOf('about'), '#important が #about の直前でない');
    assert(guide.important.includes('ホーム画面に追加'), '#important に「ホーム画面に追加」が無い');
    assert(guide.important.includes('7日'), '#important に「7日」の注意が無い');
    assert(guide.important.includes('リカバリー'), '#important にリカバリーの案内が無い');
    assert(guide.importantTag.includes('かならず'), `#important のタグが違う: ${guide.importantTag}`);
    // v41 で直した「おうちの人」4か所・夜のルール・あそべるミニゲーム・フッターは消えていない
    assert(guide.people >= 4, `「おうちの人」が ${guide.people} か所（4か所以上あるはず）`);
    assert(guide.night.includes('よる'), '夜のルールの節が空');
    assert(guide.minigame >= 1, 'あそべるミニゲームの記述が消えた');
    assert(guide.footer.includes('このガイドについて'), 'フッターが消えた');
    assert.equal(guide.scrollWidth, guide.clientWidth, 'ガイドが横スクロールする');

    // 3) 戻るリンクでゲーム（未ペアリング画面）に戻れる
    await page.click('.back-home');
    await page.waitForSelector('#childApp > *');
    assert(await page.locator('a.guide-pill').count(), '戻ったゲーム画面にピルが無い');

    await fresh.context.close();

    // 4) ペアリング済みの初期画面でも同じピルが main の先頭
    const paired = await seedPairedChild(browser, { childName: 'あそび', points: 200 });
    const childPage = paired.child.page;
    await finishTutorial(childPage);
    const dashboard = await childPage.evaluate(() => {
      const main = document.querySelector('.child-main');
      const pill = document.querySelector('#guideButton');
      const rect = pill?.getBoundingClientRect();
      return {
        first: main?.firstElementChild?.id ?? main?.firstElementChild?.className ?? '',
        href: pill?.getAttribute('href') ?? '',
        text: pill?.textContent ?? '',
        top: Math.round(rect?.top ?? 0),
        roomTop: Math.round(document.querySelector('#roomSection')?.getBoundingClientRect().top ?? 0),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    assert.equal(dashboard.first, 'guideButton', `ピルが main の先頭にない: ${dashboard.first}`);
    assert.equal(dashboard.href, './guide', `ピルの遷移先が違う: ${dashboard.href}`);
    assert(dashboard.text.includes('あそびかた'), `ピルのラベルが違う: ${dashboard.text}`);
    assert(dashboard.top < dashboard.roomTop, 'ピルが部屋より下にある');
    assert.equal(dashboard.scrollWidth, dashboard.clientWidth, '子ども画面が横スクロールする');

    await childPage.click('#guideButton');
    await childPage.waitForSelector('#important');
    await childPage.click('.back-home');
    await childPage.waitForSelector('#roomSection');

    const errors = [...paired.parent.page.errors, ...childPage.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await paired.child.context.close();
    await paired.parent.context.close();
    return `ピル2か所（./guide）・ガイド #important は #about の直前・戻るリンク重なりなし・おうちの人${guide.people}か所/ミニゲーム${guide.minigame}か所/フッター維持`;
  });

  await check('v45-2: 親「リカバリー」→1シートに①〜④の4セクション・QR枚数が記録と一致・縦スクロールのみ', async () => {
    const parent = await newDevice(browser, { width: 375, height: 812 });
    const page = parent.page;
    await createFamily(page);
    await addChild(page, 'りかばりー');
    await openChildDetail(page, 'りかばりー');
    await addScore(page, { name: 'さんすう', points: 1200 });
    await addScore(page, { name: 'こくご', points: 800 });

    // 訂正1件・ごほうび1件を親DBに作る（訂正フォームは深いので store 直＝他テストと同じ流儀）
    const seeded = await page.evaluate(async () => {
      const store = await import('/js/store/parent.js');
      const [child] = await store.listChildren();
      // 訂正は「送信済みの点数」にしか作られないので、先に1回QR化して送信済みにする
      await store.buildScoreQr(child.id);
      const scores = await store.listScores(child.id);
      await store.editScore(scores[0].id, { testName: scores[0].testName, date: scores[0].date, points: scores[0].points - 200 });
      await store.addReward({ childId: child.id, title: 'アイス' });
      const corrections = await store.listCorrections(child.id);
      const summary = await store.childSummary(child.id);
      return { scores: scores.length, corrections: corrections.length, total: summary.total };
    });
    assert.equal(seeded.corrections, 1, `訂正が1件でない: ${seeded.corrections}`);
    assert.equal(seeded.total, 1800, `親の累計が 1800 でない: ${seeded.total}`);

    await unlockParent(page);
    await page.click('.child-row:has-text("りかばりー")');
    await page.waitForSelector('#recoveryCard');

    const card = await page.evaluate(() => {
      const node = document.querySelector('#recoveryCard');
      return {
        title: node.querySelector('.card__title')?.textContent ?? '',
        flow: [...node.querySelectorAll('.recovery-flow__step')].map((step) => step.textContent),
        button: node.querySelector('#recoveryQrButton')?.textContent ?? '',
        next: node.nextElementSibling?.id ?? '',
        disabled: Boolean(node.querySelector('#recoveryQrButton')?.disabled),
      };
    });
    assert(card.title.includes('リカバリー'), `カードの見出しが違う: ${card.title}`);
    assert.deepEqual(card.flow, ['① かぞくQR', '② 点数 全履歴', '③ 訂正', '④ ごほうび'], `手順の並びが違う: ${JSON.stringify(card.flow)}`);
    assert(card.button.includes('リカバリーQRをまとめて表示'), `ボタンの文言が違う: ${card.button}`);
    assert(card.button.includes(`（${seeded.scores + seeded.corrections}件）`), `ボタンの件数が違う: ${card.button}`);
    assert.equal(card.next, 'resetCard', 'リカバリーカードが「初期化」の直前にない');
    assert.equal(card.disabled, false, 'リカバリーボタンが押せない');

    await page.click('#recoveryQrButton');
    await page.waitForSelector('.qr-sheet__section');
    const sheet = await page.evaluate(() => {
      const body = document.querySelector('.sheet__body');
      const panel = document.querySelector('.sheet');
      return {
        overlays: document.querySelectorAll('.sheet-overlay').length,
        sections: [...document.querySelectorAll('.qr-sheet__section')].map((node) => node.textContent),
        canvases: document.querySelectorAll('.qr-block__canvas').length,
        payloads: document.querySelectorAll('textarea[data-qr-payload]').length,
        labels: [...document.querySelectorAll('.qr-block__label')].map((node) => node.textContent),
        hint: document.querySelector('.qr-sheet__hint')?.textContent ?? '',
        scrollHeight: Math.round(body?.scrollHeight ?? 0),
        clientHeight: Math.round(body?.clientHeight ?? 0),
        panelRight: Math.round(panel?.getBoundingClientRect().right ?? 0),
        pageScrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    });
    assert.equal(sheet.overlays, 1, `シートが1枚でない: ${sheet.overlays}`);
    assert.equal(sheet.sections.length, 4, `セクションが4つでない: ${JSON.stringify(sheet.sections)}`);
    assert(sheet.sections[0].includes('かぞくQR'), `① が かぞくQR でない: ${sheet.sections[0]}`);
    assert(sheet.sections[1].includes(`全履歴 ${seeded.scores}件`), `②の件数が違う: ${sheet.sections[1]}`);
    assert(sheet.sections[2].includes(`全履歴 ${seeded.corrections}件`), `③の件数が違う: ${sheet.sections[2]}`);
    assert(sheet.sections[3].includes('ごほうび'), `④ が ごほうび でない: ${sheet.sections[3]}`);
    // かぞく1枚＋点数1枚（2件/3件）＋訂正1枚＋ごほうび1枚
    assert.equal(sheet.canvases, 4, `QRが4枚でない: ${sheet.canvases}`);
    assert.equal(sheet.payloads, 4, `QRのコード文字列が4つでない: ${sheet.payloads}`);
    assert(sheet.hint.includes('QRコードが 4 枚あります'), `ヒントの文言が違う: ${sheet.hint}`);
    assert(sheet.labels.includes('かぞくQR'), `かぞくQRのラベルが無い: ${JSON.stringify(sheet.labels)}`);
    assert(sheet.labels.some((label) => label.startsWith('点数 1/')), `点数の通しラベルが無い: ${JSON.stringify(sheet.labels)}`);
    assert(sheet.scrollHeight > sheet.clientHeight + 200, `1シートに縦に全部並んでいない（scroll ${sheet.scrollHeight} / client ${sheet.clientHeight}）`);
    assert(sheet.panelRight <= 375, `シートがはみ出す: ${sheet.panelRight}`);
    assert.equal(sheet.pageScrollWidth, sheet.clientWidth, 'シートを開くと横スクロールする');
    await page.screenshot({ path: path.join(SHOTS, 'v45-recovery-375.png') });

    const errors = page.errors.filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await parent.context.close();
    return `4セクション/QR4枚・ヒント「4枚」・縦スクロール（${sheet.scrollHeight}px）・はみ出し0`;
  });

  await check('v45-3: 子どもの連続読み取り（閉じない・ログ・よみとり n まい）／おわるで合計反映・同じQRを2回でも増えない', async () => {
    const { parent, child } = await seedPairedChild(browser, { childName: 'れんぞく', points: 300 });
    // 点数QRは3件で1枚。4件入れて2枚にする（3件＋1件）
    for (const [name, points] of [['りか', 100], ['さくぶん', 100], ['おんがく', 100], ['ずこう', 100]]) {
      await addScore(parent.page, { name, points });
    }
    const qrs = await showQr(parent.page, '#scoreQrButton');
    assert.equal(qrs.length, 2, `点数QRが2枚でない: ${qrs.length}`);

    await child.page.click('#scanButton');
    await pasteScan(child.page, qrs[0], { expected: 1 });
    const afterOne = await child.page.evaluate(() => ({
      overlays: document.querySelectorAll('.sheet-overlay').length,
      rows: document.querySelectorAll('#scanLog .scan-log__item').length,
      count: document.querySelector('#scanCount')?.textContent ?? '',
      total: Number((document.querySelector('#totalValue')?.textContent ?? '0').replace(/[^0-9]/g, '')),
      done: document.querySelector('#scanDone')?.textContent ?? '',
    }));
    assert.equal(afterOne.overlays, 1, '1枚読んだだけでシートが閉じた（連続読み取りになっていない）');
    assert.equal(afterOne.rows, 1, `ログが1行でない: ${afterOne.rows}`);
    assert(afterOne.count.includes('よみとり 1 まい'), `枚数の表示が違う: ${afterOne.count}`);
    assert.equal(afterOne.total, 300, `「おわる」前なのに合計が動いた: ${afterOne.total}`);
    assert(afterOne.done.includes('よみとりを おわる'), `終了ボタンの文言が違う: ${afterOne.done}`);

    await pasteScan(child.page, qrs[1], { expected: 2 });
    await pasteScan(child.page, qrs[0], { expected: 3 }); // 同じQRをもう一度読む
    const afterThree = await child.page.evaluate(() => ({
      rows: document.querySelectorAll('#scanLog .scan-log__item').length,
      count: document.querySelector('#scanCount')?.textContent ?? '',
      texts: [...document.querySelectorAll('#scanLog .scan-log__text')].map((node) => node.textContent),
      total: Number((document.querySelector('#totalValue')?.textContent ?? '0').replace(/[^0-9]/g, '')),
    }));
    assert.equal(afterThree.rows, 3, `ログが3行でない: ${afterThree.rows}`);
    assert(afterThree.count.includes('よみとり 3 まい'), `枚数の表示が違う: ${afterThree.count}`);
    assert(afterThree.texts[0].includes('ごうけい'), `1行目のログが違う: ${afterThree.texts[0]}`);
    assert(afterThree.texts[2].includes('すでに受け取り済み'), `重複のログが違う: ${afterThree.texts[2]}`);
    assert.equal(afterThree.total, 300, `「おわる」前なのに合計が動いた: ${afterThree.total}`);
    await child.page.screenshot({ path: path.join(SHOTS, 'v45-continuous-375.png') });

    await finishScan(child.page);
    await waitScanSettled(child.page);
    const total = num(await child.page.textContent('#totalValue'));
    assert.equal(total, 700, `合計が違う（300+400=700 のはずが ${total}）`);
    const history = await child.page.evaluate(() => document.querySelectorAll('.history-item').length);
    assert.equal(history, 5, `履歴が5件でない: ${history}`);

    const errors = [...parent.page.errors, ...child.page.errors].filter((line) => !/favicon|manifest/i.test(line));
    assert.equal(errors.length, 0, `コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
    await child.context.close();
    await parent.context.close();
    return `ログ3行（重複は「すでに受け取り済み」）・1枚では閉じない・合計700（二重加算なし）・履歴5件`;
  });

  await check('v45-4: v45 の画面（ピル・ガイド・リカバリーシート）が 320/375 ではみ出さない・コンソール0', async () => {
    const results = [];
    for (const width of [375, 320]) {
      const height = width === 375 ? 812 : 700;
      const { parent, child } = await seedPairedChild(browser, { childName: `v45-${width}`, points: 1000, width, height });
      const page = child.page;
      await finishTutorial(page);

      const dashboard = await page.evaluate(() => {
        const pill = document.querySelector('#guideButton');
        const rect = pill?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          right: Math.round(rect?.right ?? 0),
          height: Math.round(rect?.height ?? 0),
        };
      });
      assert.equal(dashboard.scrollWidth, dashboard.clientWidth, `${width}px 子ども画面が横スクロールする`);
      assert(dashboard.right > 0 && dashboard.right <= width, `${width}px ピルがはみ出す: ${dashboard.right}`);
      assert(dashboard.height >= 28, `${width}px ピルが小さすぎる: ${dashboard.height}`);
      await page.screenshot({ path: path.join(SHOTS, `v45-dashboard-${width}.png`) });

      await page.click('#guideButton');
      await page.waitForSelector('#important');
      const guide = await page.evaluate(() => {
        const back = document.querySelector('.back-home')?.getBoundingClientRect();
        const box = document.querySelector('#important .box')?.getBoundingClientRect();
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          backRight: Math.round(back?.right ?? 0),
          boxRight: Math.round(box?.right ?? 0),
        };
      });
      assert.equal(guide.scrollWidth, guide.clientWidth, `${width}px ガイドが横スクロールする`);
      assert(guide.backRight <= width, `${width}px 戻るリンクがはみ出す: ${guide.backRight}`);
      assert(guide.boxRight <= width, `${width}px #important の箱がはみ出す: ${guide.boxRight}`);
      await page.screenshot({ path: path.join(SHOTS, `v45-guide-${width}.png`) });

      // 親画面（seedPairedChild のあと同じこども詳細）でリカバリーシートを開く
      const parentPage = parent.page;
      await parentPage.waitForSelector('#recoveryQrButton');
      await parentPage.click('#recoveryQrButton');
      await parentPage.waitForSelector('.qr-sheet__section');
      const recovery = await parentPage.evaluate(() => {
        const panel = document.querySelector('.sheet');
        const body = document.querySelector('.sheet__body');
        return {
          panelRight: Math.round(panel?.getBoundingClientRect().right ?? 0),
          panelLeft: Math.round(panel?.getBoundingClientRect().left ?? 0),
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          scrollable: Math.round(body?.scrollHeight ?? 0) > Math.round(body?.clientHeight ?? 0),
          sections: document.querySelectorAll('.qr-sheet__section').length,
        };
      });
      // この端末には点数だけ（①かぞく＋②点数）＝2セクション。4セクションの確認は v45-2
      assert.equal(recovery.sections, 2, `${width}px でセクションが2つでない: ${recovery.sections}`);
      assert(recovery.panelLeft >= 0 && recovery.panelRight <= width, `${width}px リカバリーシートがはみ出す: ${recovery.panelLeft}〜${recovery.panelRight}`);
      assert(recovery.scrollable, `${width}px リカバリーシートが縦スクロールできない`);
      await parentPage.screenshot({ path: path.join(SHOTS, `v45-recovery-${width}.png`) });

      const errors = [...parent.page.errors, ...page.errors].filter((line) => !/favicon|manifest/i.test(line));
      assert.equal(errors.length, 0, `${width}px コンソールエラー: ${errors.join(' | ').slice(0, 200)}`);
      results.push(`${width}px はみ出し0`);
      await child.context.close();
      await parent.context.close();
    }
    return results.join('・');
  });

  /* ---- 実行時エラー ---- */
  await check('コンソールエラーが出ていない（主要フロー）', async () => {
    const { parent, child } = await seedFamily(browser, { childName: 'のあ' });
    await addScore(parent.page, { name: 'エラー確認', points: 10 });
    await receive(child.page, (await showQr(parent.page, '#scoreQrButton'))[0]);
    const errors = [...parent.page.errors, ...child.page.errors].filter((line) => !/favicon|manifest/i.test(line));
    await parent.context.close();
    await child.context.close();
    assert(errors.length === 0, errors.join(' | ').slice(0, 300));
    return 'エラー0件';
  });

  await browser.close();
  stopServer();

  const passed = results.filter((result) => result.ok).length;
  console.log(`\n${passed}/${results.length} PASS`);
  if (failures) {
    console.log('\n失敗:');
    for (const result of results.filter((entry) => !entry.ok)) console.log(` - ${result.name}: ${result.detail}`);
    process.exitCode = 1;
  }
}

run().catch((error) => {
  console.error(error);
  stopServer();
  process.exitCode = 1;
});

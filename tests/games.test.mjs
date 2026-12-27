import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { SPECIES } from '../data/pets.js';
import { INITIAL_ITEMS, SHOP_ITEMS, findShopItem } from '../data/shop.js';
import { DUPLICATE_COINS, GAME_CONFIG, GAME_DAILY_CAP, GAMES, LOTTERY_CHANCE } from '../data/games.js';
import { addCareCoin, addCoins, createLedger, dayKey, normalizeLedger, recentHistory } from '../js/game/coins.js';
import {
  LOTTERY_ITEMS,
  applyGameResult,
  buildMemoryDeck,
  drawLottery,
  duplicateCoinsFor,
  gameCoinsRemaining,
  isPerfectClear,
  memoryCardsMatch,
  ownedSpeciesOf,
  playAlreadyGranted,
  rarityFor,
  rewardFor,
} from '../js/game/games.js';

/**
 * Phase 3-3 パスA の共通基盤（報酬・上限・抽選・山札）の単体テスト。
 * 時刻はローカル時刻のコンストラクタで作る（日付キーは端末のローカル日付のため）。
 */
const at = (day = 29, hour = 12) => new Date(2026, 9, day, hour, 0, 0, 0).getTime();

/** 決まった値を順に返す rng（抽選の当選・落選を再現する） */
const seq = (...values) => {
  let index = 0;
  return () => {
    const value = values[Math.min(index, values.length - 1)];
    index += 1;
    return value;
  };
};

/* ------------------------------------------------------------ 報酬表 */

test('v32: 報酬表（0-2=1／3-4=3／5=5／6=7）', () => {
  assert.equal(rewardFor('memory', 0), 1);
  assert.equal(rewardFor('memory', 1), 1);
  assert.equal(rewardFor('memory', 2), 1);
  assert.equal(rewardFor('memory', 3), 3);
  assert.equal(rewardFor('memory', 4), 3);
  assert.equal(rewardFor('memory', 5), 5);
  assert.equal(rewardFor('memory', 6), 7);
});

test('v32: 報酬表は 6ペア（GAME_CONFIG の最大）で頭打ち・不正値でも落ちない', () => {
  assert.equal(rewardFor('memory', 99), 7, '表の最大を超えたら最後の段');
  assert.equal(rewardFor('memory', -3), 1, '負のスコア');
  assert.equal(rewardFor('memory', Number.NaN), 1, 'NaN');
  assert.equal(rewardFor('memory', '3'), 3, '文字列のスコア');
  assert.equal(rewardFor('unknown', 4), 0, '知らないゲーム');
});

test('v32: 調整値は data/games.js に集約（12枚・6ペア・30秒・1.2秒・4×3）', () => {
  const config = GAME_CONFIG.memory;
  assert.equal(config.cards, 12);
  assert.equal(config.pairs, 6);
  assert.equal(config.cards, config.pairs * 2);
  assert.equal(config.cols * config.rows, config.cards, '4×3=12枚');
  assert.equal(config.cols, 4);
  assert.equal(config.rows, 3);
  assert.equal(config.seconds, 30, '30秒は据え置き');
  assert.equal(config.flipBackMs, 1200, '不一致は1.2秒で戻す');
  assert.equal(GAME_DAILY_CAP, 30);
});

test('v30: 抽選は本番2%（0.02）に戻っている・テストは lotteryChance の入口で固定する', async () => {
  assert.equal(LOTTERY_CHANCE, 0.02, '本番は2%');
  const source = await readFile(new URL('../data/games.js', import.meta.url), 'utf8');
  assert.equal(/export const LOTTERY_CHANCE = 0\.02;/.test(source), true, 'lotteryChance が1か所で0.02になっていない');
  assert.equal(source.includes('テスト用。本番は'), false, 'テスト用100%のコメントが残っている');
  // 2% の当選判定: roll < 0.02 だけ当選する
  assert.equal(drawLottery({ rng: seq(0.0) }).hit, true, 'roll=0 は当選するはず');
  assert.equal(drawLottery({ rng: seq(0.0199) }).hit, true, 'roll=0.0199 は当選するはず');
  assert.equal(drawLottery({ rng: seq(0.02) }).hit, false, 'roll=0.02 は落選するはず');
  assert.equal(drawLottery({ rng: seq(0.5) }).hit, false, 'roll=0.5 は落選するはず');
  // 100% はテスト用の入口で再現できる（乱数は当選の判定ではなく商品選びにだけ使う）
  for (const pick of [0, 0.5, 0.999]) {
    const hit = drawLottery({ rng: seq(pick), lotteryChance: 1 });
    assert.equal(hit.hit, true, 'lotteryChance:1 なら乱数に関係なく当選する');
    assert.ok(hit.item, '商品が選ばれていない');
  }
  // 全商品を引ける（等確率）
  const all = [];
  for (let index = 0; index < LOTTERY_ITEMS.length; index += 1) {
    all.push(drawLottery({ rng: seq((index + 0.5) / LOTTERY_ITEMS.length), lotteryChance: 1 }).item.id);
  }
  assert.equal(new Set(all).size, LOTTERY_ITEMS.length, '全商品が引ける');
  // テスト用の入口（lotteryChance: 0）は落選にできる＝報酬/上限の検証を壊さない
  assert.equal(drawLottery({ rng: seq(0.5), lotteryChance: 0 }).hit, false);
  assert.equal(drawLottery({ rng: seq(0.5), lotteryChance: 0.02 }).hit, false);
});

/* ------------------------------------------------------------ レア区分・抽選対象 */

test('v27: レア区分は価格（60/100=レア・20/40=通常・変換は30/10）', () => {
  assert.equal(rarityFor(20), 'normal');
  assert.equal(rarityFor(40), 'normal');
  assert.equal(rarityFor(60), 'rare');
  assert.equal(rarityFor(100), 'rare');
  assert.equal(rarityFor(0), 'normal', 'price 0 は抽選対象外だが区分は通常');
  assert.equal(duplicateCoinsFor(findShopItem('ochadai')), DUPLICATE_COINS.normal);
  assert.equal(duplicateCoinsFor(findShopItem('tsukue')), DUPLICATE_COINS.rare);
  assert.equal(duplicateCoinsFor(findShopItem('hoshizora')), DUPLICATE_COINS.rare);
  assert.equal(duplicateCoinsFor(findShopItem('hat-cap')), DUPLICATE_COINS.normal);
  assert.equal(duplicateCoinsFor(findShopItem('hat-crown')), DUPLICATE_COINS.rare);
  assert.equal(duplicateCoinsFor(null), 0);
});

test('v27: 抽選対象は価格>0 の全商品34点（初期家具と所持品は除く）', () => {
  assert.equal(SHOP_ITEMS.length, 34, 'カタログは28点＋帽子6点');
  assert.equal(LOTTERY_ITEMS.length, 34);
  for (const item of LOTTERY_ITEMS) assert.ok(item.price > 0, `${item.id} の price が 0 以下`);
  for (const item of INITIAL_ITEMS) {
    assert.equal(LOTTERY_ITEMS.some((row) => row.id === item.id), false, `初期家具 ${item.id} が対象に入っている`);
  }
  assert.equal(LOTTERY_ITEMS.some((row) => row.id === 'gohanbachi' || row.id === 'ball'), false, '所持品が対象に入っている');
  assert.ok(LOTTERY_ITEMS.some((row) => row.category === 'hat'), '帽子が対象に無い');
  assert.ok(LOTTERY_ITEMS.some((row) => row.surface === 'wallpaper'), '壁紙が対象に無い');
  assert.ok(LOTTERY_ITEMS.some((row) => row.surface === 'floor'), '床が対象に無い');
});

/* ------------------------------------------------------------ 抽選（rng 固定） */

test('v30: 既定は2%（roll<0.02 だけ当選）・100%は lotteryChance の入口で固定する', () => {
  assert.deepEqual(
    drawLottery({ rng: seq(0.02) }),
    { hit: false, item: null, owned: false, coins: 0 },
    '0.02 は落選（本番の確率）',
  );
  assert.equal(drawLottery({ rng: seq(0.0199) }).hit, true, '0.02 未満は当選');
  assert.equal(drawLottery({ rng: seq(0.5) }).hit, false, '0.5 は落選');
  assert.equal(drawLottery({ rng: seq(0.5), lotteryChance: 0 }).hit, false, '0 は必ず落選');
  // テストは 1 を渡して「必ず当選」を作る
  for (const roll of [0, 0.5, 0.999]) {
    assert.equal(drawLottery({ rng: seq(roll), lotteryChance: 1 }).hit, true, `${roll} が落選した（100%固定）`);
  }
});

test('v28: 当選時の商品は2回目の rng で選ぶ（1回目は当選判定・先頭/末尾/全商品）', () => {
  assert.equal(drawLottery({ rng: seq(0, 0), lotteryChance: 1 }).item.id, LOTTERY_ITEMS[0].id);
  assert.equal(drawLottery({ rng: seq(0, 0.999999), lotteryChance: 1 }).item.id, LOTTERY_ITEMS[LOTTERY_ITEMS.length - 1].id);
  // 34点を均等に引ける
  const all = [];
  for (let index = 0; index < LOTTERY_ITEMS.length; index += 1) {
    all.push(drawLottery({ rng: seq(0, (index + 0.5) / LOTTERY_ITEMS.length), lotteryChance: 1 }).item.id);
  }
  assert.equal(new Set(all).size, LOTTERY_ITEMS.length, '全商品が引けていない');
});

test('v28: 未所持は当選で獲得（コイン0）・所持済みは +10/+30', () => {
  const fresh = drawLottery({ rng: seq(0), inventory: [], lotteryChance: 1 });
  assert.equal(fresh.owned, false);
  assert.equal(fresh.coins, 0);

  const normalItem = LOTTERY_ITEMS.find((item) => item.price === 20);
  const normalIndex = LOTTERY_ITEMS.indexOf(normalItem);
  const normal = drawLottery({
    rng: seq((normalIndex + 0.5) / LOTTERY_ITEMS.length),
    inventory: [normalItem.id],
    lotteryChance: 1,
  });
  assert.equal(normal.item.id, normalItem.id);
  assert.equal(normal.owned, true);
  assert.equal(normal.coins, 10);

  const rareItem = LOTTERY_ITEMS.find((item) => item.price === 100);
  const rareIndex = LOTTERY_ITEMS.indexOf(rareItem);
  const rare = drawLottery({
    rng: seq((rareIndex + 0.5) / LOTTERY_ITEMS.length),
    inventory: [rareItem.id],
    lotteryChance: 1,
  });
  assert.equal(rare.item.id, rareItem.id);
  assert.equal(rare.owned, true);
  assert.equal(rare.coins, 30);
});

/* ------------------------------------------------------------ 付与（上限・二重付与） */

test('v32: 6ペア=+7 が台帳に入る（履歴・当日・累計）', () => {
  const now = at();
  const ledger = createLedger(now);
  const out = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: 'play-1', now });
  assert.equal(out.duplicate, false);
  assert.equal(out.result.coins, 7);
  assert.equal(out.result.capped, false);
  assert.equal(out.ledger.balance, 7);
  assert.equal(out.ledger.daily.game, 7);
  assert.equal(out.ledger.daily.date, dayKey(now));
  assert.equal(out.ledger.games.playCount, 1);
  assert.equal(out.ledger.games.bestByGame.memory, 6);
  assert.deepEqual(out.ledger.games.playIds, ['play-1']);
  const entry = recentHistory(out.ledger, 1)[0];
  assert.equal(entry.delta, 7);
  assert.equal(entry.reason, 'game');
});

test('v32: 0-2ペア=+1・3-4=+3・5=+5・6=+7（スコアどおり）', () => {
  for (const [score, coins] of [[0, 1], [1, 1], [2, 1], [3, 3], [4, 3], [5, 5], [6, 7]]) {
    const out = applyGameResult(createLedger(at()), { gameId: 'memory', score, playId: `s${score}`, now: at() });
    assert.equal(out.result.coins, coins, `${score}ペアの付与`);
  }
});

test('v28: 連続プレイで合計30で打ち切り・31枚目からは0（プレイは成立）', () => {
  const now = at();
  let ledger = createLedger(now);
  const granted = [];
  for (let index = 1; index <= 6; index += 1) {
    const out = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: `cap-${index}`, now });
    ledger = out.ledger;
    granted.push({ coins: out.result.coins, capped: out.result.capped, remaining: out.result.remainingToday });
  }
  assert.deepEqual(granted, [
    { coins: 7, capped: false, remaining: 23 },
    { coins: 7, capped: false, remaining: 16 },
    { coins: 7, capped: false, remaining: 9 },
    { coins: 7, capped: false, remaining: 2 },
    { coins: 2, capped: true, remaining: 0 }, // min(7, 30-28)=2
    { coins: 0, capped: true, remaining: 0 }, // 上限に到達
  ]);
  assert.equal(ledger.balance, 30);
  assert.equal(ledger.daily.game, 30);
  assert.equal(ledger.games.playCount, 6, '上限でもプレイ回数は増える');
  assert.equal(ledger.games.bestByGame.memory, 6);
  assert.equal(gameCoinsRemaining(ledger, now), 0);
});

test('v32: パーフェクト判定は「ミス0で全ペア」だけ（時間切れ・未コンプリートは対象外）', () => {
  assert.equal(isPerfectClear('memory', { score: 6, misses: 0 }), true, 'ミス0で6ペア');
  assert.equal(isPerfectClear('memory', { score: 6, misses: 1 }), false, 'ミス1回は対象外');
  assert.equal(isPerfectClear('memory', { score: 5, misses: 0 }), false, '6ペア未満（時間切れ）は対象外');
  assert.equal(isPerfectClear('memory', { score: 6 }), false, 'ミス回数が無い＝判定しない');
  assert.equal(isPerfectClear('memory', { score: 8, misses: 0 }), true, '全ペア以上でも成立');
  assert.equal(isPerfectClear('memory', { score: 6, misses: -1 }), false, '不正なミス回数');
  assert.equal(isPerfectClear('unknown', { score: 6, misses: 0 }), false, '知らないゲーム');
});

test('v32: パーフェクトは games.perfectCount を1増やすだけ（コインは増やさない）', () => {
  const now = at();
  const ledger = createLedger(now);
  assert.equal(ledger.games.perfectCount, 0, '初期値は0');

  const first = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: 'p-1', now, perfect: true });
  assert.equal(first.result.perfect, true);
  assert.equal(first.result.perfectCount, 1);
  assert.equal(first.result.coins, 7, '報酬は6ペアの表のまま（+7）');
  assert.equal(first.ledger.games.perfectCount, 1);
  assert.equal(first.ledger.balance, 7, 'パーフェクトで追加コインは付かない');
  assert.equal(first.ledger.games.lastResult.perfect, true);

  // ミスありのプレイは増えない
  const second = applyGameResult(first.ledger, { gameId: 'memory', score: 6, playId: 'p-2', now, perfect: false });
  assert.equal(second.result.perfect, false);
  assert.equal(second.result.perfectCount, 1, 'ミスありでは増えない');
  assert.equal(second.ledger.games.perfectCount, 1);

  // 時間切れ（6ペア未満）は perfect:true を渡しても成立しない
  const third = applyGameResult(second.ledger, { gameId: 'memory', score: 4, playId: 'p-3', now, perfect: true });
  assert.equal(third.result.perfect, false, '全ペアでないのにパーフェクトになった');
  assert.equal(third.ledger.games.perfectCount, 1);

  // 2回目のパーフェクトで2
  const fourth = applyGameResult(third.ledger, { gameId: 'memory', score: 6, playId: 'p-4', now, perfect: true });
  assert.equal(fourth.result.perfectCount, 2);
  assert.equal(fourth.ledger.games.perfectCount, 2);
  assert.equal(fourth.ledger.balance, 7 + 7 + 3 + 7, 'パーフェクトで余分なコインが付いている');

  // 読み直し（正規化）でも回数は残る・セーブ往復でも消えない
  const reloaded = normalizeLedger(JSON.parse(JSON.stringify(fourth.ledger)), now);
  assert.equal(reloaded.games.perfectCount, 2, '読み直しで回数が消えた');
});

test('v32: perfectCount の無い古い台帳・壊れた値でも落ちない', () => {
  const now = at();
  const old = { balance: 5, history: [], daily: { date: dayKey(now), care: 0, game: 0 }, games: { playCount: 1, bestByGame: {}, playIds: [], lastPlayedAt: now } };
  assert.equal(normalizeLedger(old, now).games.perfectCount, 0, '古い台帳は0で補う');
  const broken = { balance: 0, history: [], daily: { date: dayKey(now), care: 0, game: 0 }, games: { perfectCount: 'x' } };
  assert.equal(normalizeLedger(broken, now).games.perfectCount, 0, '壊れた値は0');
  const negative = { balance: 0, history: [], daily: { date: dayKey(now), care: 0, game: 0 }, games: { perfectCount: -3 } };
  assert.equal(normalizeLedger(negative, now).games.perfectCount, 0, '負の値は0');
});

test('v28: 二重付与なし（同じ playId を何度渡しても増えない）', () => {
  const now = at();
  const first = applyGameResult(createLedger(now), { gameId: 'memory', score: 6, playId: 'same', now });
  const second = applyGameResult(first.ledger, { gameId: 'memory', score: 6, playId: 'same', now });
  const third = applyGameResult(second.ledger, { gameId: 'memory', score: 6, playId: 'same', now });
  assert.equal(second.duplicate, true);
  assert.equal(third.duplicate, true);
  assert.equal(third.ledger.balance, 7, '残高が増えている');
  assert.equal(third.ledger.daily.game, 7, '当日の獲得数が増えている');
  assert.equal(third.ledger.games.playCount, 1, 'プレイ回数が増えている');
  assert.equal(third.result.playId, 'same', '結果画面の再表示用に lastResult を返す');
  assert.equal(playAlreadyGranted(third.ledger, 'same'), true);
  assert.equal(playAlreadyGranted(third.ledger, 'other'), false);
  // 空・不正な playId はガードしない（付与は従来どおり）
  assert.equal(playAlreadyGranted(third.ledger, ''), false);
  assert.equal(playAlreadyGranted({}, 'same'), false);
});

test('v27: playId の控えは直近20件まで（古いものは消える）', () => {
  let ledger = createLedger(at());
  for (let index = 0; index < 25; index += 1) {
    ledger = applyGameResult(ledger, { gameId: 'memory', score: 0, playId: `p-${index}`, now: at() }).ledger;
  }
  assert.equal(ledger.games.playIds.length, 20);
  assert.equal(ledger.games.playIds[0], 'p-24');
  assert.equal(ledger.games.playIds.includes('p-0'), false);
});

test('v27: 日付が変わると当日の獲得数は0に戻る（累計は残る）', () => {
  const day1 = at(29, 20);
  const day2 = at(30, 9);
  let ledger = createLedger(day1);
  for (let index = 0; index < 5; index += 1) {
    ledger = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: `d1-${index}`, now: day1 }).ledger;
  }
  assert.equal(ledger.daily.game, 30);
  assert.equal(gameCoinsRemaining(ledger, day1), 0);

  // 翌日は満額から（normalize した瞬間にリセットされる）
  assert.equal(gameCoinsRemaining(ledger, day2), 30);
  const out = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: 'd2-0', now: day2 });
  assert.equal(out.result.coins, 7);
  assert.equal(out.result.capped, false);
  assert.equal(out.ledger.daily.game, 7);
  assert.equal(out.ledger.daily.date, dayKey(day2));
  assert.equal(out.ledger.games.playCount, 6, '累計のプレイ回数は日付で消えない');
  assert.equal(out.ledger.games.playIds.includes('d1-0'), true, '前日の playId も残る（控えの範囲内）');
});

test('v27: 重複アイテムの +10/+30 は日次上限の外（上限でも入る）', () => {
  const now = at();
  let ledger = createLedger(now);
  for (let index = 0; index < 5; index += 1) {
    ledger = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: `box-${index}`, now }).ledger;
  }
  assert.equal(ledger.balance, 30);
  assert.equal(ledger.daily.game, 30);

  const rareItem = LOTTERY_ITEMS.find((item) => item.price === 100);
  const index = LOTTERY_ITEMS.indexOf(rareItem);
  const lottery = drawLottery({ rng: seq((index + 0.5) / LOTTERY_ITEMS.length), inventory: [rareItem.id], lotteryChance: 1 });
  const out = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: 'box-rare', now, lottery });
  assert.equal(out.result.coins, 0, 'ゲーム報酬は上限で0');
  assert.equal(out.result.capped, true);
  assert.equal(out.result.lottery.coins, 30, '重複変換は別枠');
  assert.equal(out.ledger.balance, 60, '30 + 30');
  assert.equal(out.ledger.daily.game, 30, '当日のゲーム獲得数は増えない（上限の外）');
  assert.equal(gameCoinsRemaining(out.ledger, now), 0, '翌日ぶんの枠も減らさない');
});

test('v27: 当選して未所持なら結果に item を残す（コインは増えない）', () => {
  const now = at();
  const item = LOTTERY_ITEMS[0];
  const lottery = drawLottery({ rng: seq(0), inventory: [], lotteryChance: 1 });
  const out = applyGameResult(createLedger(now), { gameId: 'memory', score: 5, playId: 'new-item', now, lottery });
  assert.equal(out.result.lottery.itemId, item.id);
  assert.equal(out.result.lottery.owned, false);
  assert.equal(out.result.lottery.coins, 0);
  assert.equal(out.ledger.balance, 5, '5ペア=5まい（スコアぶんだけ）');
});

test('v27: おせわコイン（1日20）とゲームの30は別々に数える', () => {
  const now = at();
  let ledger = createLedger(now);
  for (let index = 0; index < 20; index += 1) ledger = addCareCoin(ledger, now).ledger;
  assert.equal(ledger.balance, 20);
  assert.equal(ledger.daily.care, 20);
  const out = applyGameResult(ledger, { gameId: 'memory', score: 6, playId: 'care-1', now });
  assert.equal(out.result.coins, 7);
  assert.equal(out.ledger.daily.care, 20, 'おせわの数は変えない');
  assert.equal(out.ledger.daily.game, 7);
  // 孵化・成長のコインはゲームの上限に数えない
  const hatched = addCoins(out.ledger, 30, 'hatch', now, 'ふか');
  assert.equal(hatched.daily.game, 7);
  assert.equal(gameCoinsRemaining(hatched, now), 23);
});

/* ------------------------------------------------------------ 台帳の互換（既存データ） */

test('v27: ゲーム項目の無い古い台帳でも読める（残高・おせわはそのまま）', () => {
  const now = at();
  const old = { balance: 42, history: [{ at: now - 1000, delta: 30, reason: 'hatch', label: 'ふか' }], daily: { date: dayKey(now), care: 3 } };
  const normalized = normalizeLedger(old, now);
  assert.equal(normalized.balance, 42);
  assert.equal(normalized.daily.care, 3);
  assert.equal(normalized.daily.game, 0, 'ゲームは0から');
  assert.deepEqual(normalized.games, { playCount: 0, bestByGame: {}, lastPlayedAt: null, playIds: [], lastResult: null, perfectCount: 0 });
  assert.equal(gameCoinsRemaining(old, now), 30);
  assert.equal(addCareCoin(old, now).ledger.daily.game, 0, 'おせわでゲームの項目が消えない');
});

test('v27: 壊れた games でも落ちない（型をそろえる）', () => {
  const now = at();
  const broken = { balance: 5, history: [], daily: { date: dayKey(now), care: 0, game: 0 }, games: { playCount: 'x', bestByGame: null, playIds: [1, '', 'ok'], lastPlayedAt: 'y' } };
  const normalized = normalizeLedger(broken, now);
  assert.equal(normalized.games.playCount, 0);
  assert.deepEqual(normalized.games.bestByGame, {});
  assert.deepEqual(normalized.games.playIds, ['ok']);
  assert.equal(normalized.games.lastPlayedAt, null);
});

/* ------------------------------------------------------------ 山札（所持ペット優先） */

test('v32: 山札は12枚・6種・各種2枚・キーは一意', () => {
  const deck = buildMemoryDeck({ ownedSpecies: [], rng: Math.random });
  assert.equal(deck.length, GAME_CONFIG.memory.cards);
  const keys = new Set(deck.map((card) => card.key));
  assert.equal(keys.size, deck.length, 'キーが重複している');
  const counts = new Map();
  for (const card of deck) counts.set(card.speciesId, (counts.get(card.speciesId) ?? 0) + 1);
  assert.equal(counts.size, 6, '種が6つでない');
  for (const [speciesId, count] of counts) assert.equal(count, 2, `${speciesId} が2枚でない`);
  for (const card of deck) assert.ok(SPECIES.some((species) => species.id === card.speciesId), `知らない種 ${card.speciesId}`);
});

test('v32: 所持ペットが6種以上なら所持種だけで作る', () => {
  const owned = SPECIES.slice(0, 9).map((species) => species.id);
  const deck = buildMemoryDeck({ ownedSpecies: owned, rng: Math.random });
  const speciesInDeck = new Set(deck.map((card) => card.speciesId));
  assert.equal(speciesInDeck.size, 6);
  for (const speciesId of speciesInDeck) {
    assert.ok(owned.includes(speciesId), `所持していない種 ${speciesId} が入っている`);
  }
  // 先頭の6種（出現順）が優先される
  assert.deepEqual([...speciesInDeck].sort(), owned.slice(0, 6).sort());
});

test('v32: 所持ペットが足りない分だけ未発見種から足す', () => {
  const owned = ['mochi', 'poko'];
  const deck = buildMemoryDeck({ ownedSpecies: owned, rng: Math.random });
  const speciesInDeck = new Set(deck.map((card) => card.speciesId));
  assert.equal(speciesInDeck.size, 6);
  for (const speciesId of owned) assert.ok(speciesInDeck.has(speciesId), `所持種 ${speciesId} が入っていない`);
  const unowned = [...speciesInDeck].filter((id) => !owned.includes(id));
  assert.equal(unowned.length, 4, '未発見種の数');
  for (const speciesId of unowned) assert.ok(SPECIES.some((species) => species.id === speciesId), '未発見種が正しくない');
});

test('v28: 同じ種のペットを2匹持っていても種は1つだけ数える', () => {
  const deck = buildMemoryDeck({ ownedSpecies: ['mochi', 'mochi', 'poko', 'poko'], rng: Math.random });
  const speciesInDeck = new Set(deck.map((card) => card.speciesId));
  assert.equal(speciesInDeck.size, 6, '種が重複して数が減っている');
  assert.deepEqual(ownedSpeciesOf([{ speciesId: 'mochi' }, { speciesId: 'mochi' }, { speciesId: 'poko' }]), ['mochi', 'poko']);
  assert.deepEqual(ownedSpeciesOf([]), []);
  assert.deepEqual(ownedSpeciesOf([{ speciesId: null }, { speciesId: 'mochi' }]), ['mochi']);
});

test('v32: 知らない種・空の指定でも12枚そろう（落ちない）', () => {
  const deck = buildMemoryDeck({ ownedSpecies: ['nope', '', 'mochi'], rng: Math.random });
  assert.equal(deck.length, 12);
  assert.equal(new Set(deck.map((card) => card.speciesId)).size, 6);
  assert.ok(deck.some((card) => card.speciesId === 'mochi'), '正しい種が落ちている');
  const empty = buildMemoryDeck({});
  assert.equal(empty.length, 12);
});

test('v27: 山札は rng で決まる（同じ種でも並びは毎回同じにならない）', () => {
  const fixed = () => 0;
  const reversed = () => 0.999999;
  const a = buildMemoryDeck({ ownedSpecies: [], rng: fixed }).map((card) => card.key);
  const b = buildMemoryDeck({ ownedSpecies: [], rng: reversed }).map((card) => card.key);
  assert.notDeepEqual(a, b, 'rng を変えても並びが同じ');
  const again = buildMemoryDeck({ ownedSpecies: [], rng: fixed }).map((card) => card.key);
  assert.deepEqual(a, again, '同じ rng なら同じ並び（再現できる）');
});

test('v27: 一致判定は「同じ種の別カード」だけ', () => {
  const a = { key: 'mochi#1', speciesId: 'mochi' };
  const b = { key: 'mochi#2', speciesId: 'mochi' };
  const c = { key: 'poko#1', speciesId: 'poko' };
  assert.equal(memoryCardsMatch(a, b), true);
  assert.equal(memoryCardsMatch(b, a), true);
  assert.equal(memoryCardsMatch(a, a), false, '同じカードは一致しない');
  assert.equal(memoryCardsMatch(a, c), false);
  assert.equal(memoryCardsMatch(a, null), false);
  assert.equal(memoryCardsMatch(null, null), false);
});

/* ------------------------------------------------------------ ゲーム一覧 */

test('v96: 一覧は8つ・8つとも遊べる（めんせきパズルが追加）', () => {
  assert.equal(GAMES.length, 8);
  assert.deepEqual(GAMES.map((game) => game.id), ['memory', 'catch', 'search', 'rhythm', 'jump', 'merge', 'double', 'puzzle']);
  assert.deepEqual(
    GAMES.map((game) => game.id),
    GAMES.filter((game) => game.ready).map((game) => game.id),
    '遊べないゲームが残っている',
  );
  assert.equal(GAMES.find((game) => game.id === 'catch').duration, '30びょう');
  assert.equal(GAMES.find((game) => game.id === 'jump').duration, '40びょう');
  assert.equal(GAMES.find((game) => game.id === 'search').duration, '40びょう');
  assert.equal(GAMES.find((game) => game.id === 'rhythm').duration, '40びょう');
  for (const game of GAMES) {
    assert.ok(game.name.length > 0, `${game.id} の名前が無い`);
    assert.ok(game.blurb.length > 0, `${game.id} の説明が無い`);
    assert.ok(
      /びょう$/.test(game.duration) || game.duration === 'あふれるまで' || game.duration === 'じかんは ない',
      `${game.id} の所要時間の書き方が違う: ${game.duration}`,
    );
    assert.ok(!/[A-Z]/.test(game.name), `${game.id} の名前が英字`);
  }
});

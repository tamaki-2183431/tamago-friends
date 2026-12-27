import test from 'node:test';
import assert from 'node:assert/strict';

import { SHOP_ITEMS, findShopItem } from '../data/shop.js';
import { shopShortfall } from '../js/ui/shop.js';

/* ------------------------------------------------------------ v26: 押す前の不足表示（純関数） */

/** 残高30の子どもが おちゃだい（40）を見たとき（受入1の文言そのまま） */
test('v26: 残高30・価格40 は「あと 10まい」と aria-label を返す', () => {
  const short = shopShortfall(findShopItem('ochadai'), { balance: 30 });
  assert.deepEqual(short, {
    shortfall: 10,
    text: 'あと 10まい',
    ariaLabel: 'かう（あと 10まい たりない）',
  });
});

test('v26: 残高が価格と同じ・多いときは出さない', () => {
  assert.equal(shopShortfall(findShopItem('ochadai'), { balance: 40 }), null);
  assert.equal(shopShortfall(findShopItem('ochadai'), { balance: 100 }), null);
  assert.equal(shopShortfall(findShopItem('tsukue'), { balance: 10_000 }), null);
});

test('v26: 残高0なら価格ぶんがそのまま不足になる', () => {
  assert.equal(shopShortfall(findShopItem('ochadai'), { balance: 0 }).shortfall, 40);
  assert.equal(shopShortfall(findShopItem('tsukue'), { balance: 0 }).text, 'あと 60まい');
});

test('v26: 所持済み・配置済みは「かう」ではないので出さない（残高0でも）', () => {
  assert.equal(shopShortfall(findShopItem('ochadai'), { owned: true, balance: 0 }), null);
  assert.equal(shopShortfall(findShopItem('ochadai'), { placed: true, balance: 0 }), null);
  assert.equal(shopShortfall(findShopItem('ochadai'), { owned: true, placed: true, balance: 0 }), null);
});

test('v26: ぼうし・かべとゆかは仕様どおり出さない（残高0でも）', () => {
  for (const id of ['hat-cap', 'hat-flower-crown', 'hat-star-cap']) {
    const item = findShopItem(id);
    assert.equal(item.category, 'hat', `${id} のカテゴリ`);
    assert.equal(shopShortfall(item, { balance: 0 }), null, `${id} に不足が出ている`);
  }
  for (const id of ['hoshizora', 'mizutama', 'kinoyuka']) {
    const item = findShopItem(id);
    assert.equal(item.surface !== undefined, true, `${id} はかべとゆか`);
    assert.equal(shopShortfall(item, { balance: 0 }), null, `${id} に不足が出ている`);
  }
});

test('v26: むりょう（price 0）・価格を持たない所持品は出さない', () => {
  assert.equal(shopShortfall(findShopItem('bed-1'), { balance: 0 }), null);
  assert.equal(shopShortfall(findShopItem('gohanbachi'), { balance: 0 }), null);
  assert.equal(shopShortfall(findShopItem('ball'), { balance: 0 }), null);
});

test('v26: カタログ全体で「未所持の家具は 残高<価格 のときだけ出る」', () => {
  const shown = [];
  for (const item of SHOP_ITEMS) {
    const excluded = item.surface || item.category === 'hat' || !(typeof item.price === 'number' && item.price > 0);
    // 残高0: 除外対象は出ない／それ以外は価格ぶんの不足が出る
    assert.equal(shopShortfall(item, { balance: 0 }) === null, Boolean(excluded), `${item.id}（残高0）`);
    if (excluded) continue;
    assert.equal(shopShortfall(item, { balance: item.price }), null, `${item.id} は足りているのに出た`);
    const short = shopShortfall(item, { balance: item.price - 10 });
    assert.equal(short.shortfall, 10, `${item.id} の不足額`);
    assert.equal(short.text, 'あと 10まい', `${item.id} の本文`);
    assert.equal(short.ariaLabel, 'かう（あと 10まい たりない）', `${item.id} の aria-label`);
    shown.push(item.id);
  }
  assert.ok(shown.length > 0, '対象の商品が1つも無い');
});

test('v26: 商品が無い・数値でない残高でも落ちない', () => {
  assert.equal(shopShortfall(null, { balance: 10 }), null);
  assert.equal(shopShortfall(undefined), null);
  const short = shopShortfall(findShopItem('ochadai'), { balance: Number.NaN });
  assert.equal(short.shortfall, 40);
  assert.equal(shopShortfall(findShopItem('ochadai'), { balance: -20 }).shortfall, 40);
});

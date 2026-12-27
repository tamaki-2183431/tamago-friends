import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KINDS,
  buildSplits,
  canonicalJSON,
  encodeBody,
  expectedSigner,
  generateParentKeys,
  joinEnvelope,
  missingSplitIndexes,
  parseEnvelope,
  randomToken,
  signHmacEnvelope,
  signParentEnvelope,
  verifyEnvelope,
} from '../js/qr/payload.js';

const base = {
  v: 1,
  kind: KINDS.SCORES,
  fid: 'abc123',
  cid: 'c_1',
  iss: 'parent',
  iat: 1700000000000,
  items: [{ eventId: 's_1', points: 80, testName: 'さんすう', date: '2026-10-25' }],
};

test('canonicalJSON はキー順を固定する', () => {
  assert.equal(canonicalJSON({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }), '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}');
});

test('QR 文字列の往復（日本語を含む）', async () => {
  const keys = await generateParentKeys();
  const payload = { ...base, childName: 'みお', items: [{ ...base.items[0], testName: 'かんじ テスト' }] };
  const text = await signParentEnvelope(keys.privateKeyJwk, payload);
  assert.ok(text.startsWith('TG1.'));

  const parsed = parseEnvelope(text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.payload.childName, 'みお');
  assert.equal(parsed.payload.items[0].testName, 'かんじ テスト');

  const verified = await verifyEnvelope(text, { publicKeyJwk: keys.publicKeyJwk });
  assert.equal(verified.ok, true);
  assert.equal(verified.signer, 'parent');
  assert.equal(verified.payload.items[0].points, 80);
});

test('改ざんされた本文は署名検証で落ちる', async () => {
  const keys = await generateParentKeys();
  const text = await signParentEnvelope(keys.privateKeyJwk, base);
  const [magic, body, signature] = text.split('.');

  const decoded = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  decoded.items[0].points = 99999;
  const tamperedBody = Buffer.from(JSON.stringify(decoded)).toString('base64url');
  const tampered = `${magic}.${tamperedBody}.${signature}`;

  const result = await verifyEnvelope(tampered, { publicKeyJwk: keys.publicKeyJwk });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'signature');
});

test('別の家族の公開鍵では検証できない', async () => {
  const mine = await generateParentKeys();
  const other = await generateParentKeys();
  const text = await signParentEnvelope(other.privateKeyJwk, base);
  const result = await verifyEnvelope(text, { publicKeyJwk: mine.publicKeyJwk });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'signature');
});

test('署名なしの点数QRは拒否する', async () => {
  const text = joinEnvelope(encodeBody(base), '');
  const result = await verifyEnvelope(text, {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsigned');
});

test('かぞくQR（ペアリング）は署名なしで読めるが、他の種類は署名必須', async () => {
  const pair = joinEnvelope(encodeBody({ v: 1, kind: KINDS.PAIR, fid: 'f', cid: 'c', publicKeyJwk: {}, secretB64url: 'x' }), '');
  const parsed = await verifyEnvelope(pair, {});
  assert.equal(parsed.ok, true);
  assert.equal(parsed.signer, 'none');
  assert.equal(expectedSigner(KINDS.PAIR), 'none');
  assert.equal(expectedSigner(KINDS.SCORES), 'parent');
  assert.equal(expectedSigner(KINDS.REWARD_REQUEST), 'child');
});

test('ごほうび申請は家族キーの HMAC で検証する', async () => {
  const secret = randomToken(32);
  const payload = {
    v: 1,
    kind: KINDS.REWARD_REQUEST,
    fid: 'f1',
    cid: 'c1',
    iss: 'child',
    iat: Date.now(),
    requestId: 'req_1',
    title: 'アイス',
  };
  const text = await signHmacEnvelope(secret, payload);

  const ok = await verifyEnvelope(text, { secretB64url: secret });
  assert.equal(ok.ok, true);
  assert.equal(ok.payload.requestId, 'req_1');

  const otherSecret = randomToken(32);
  const fail = await verifyEnvelope(text, { secretB64url: otherSecret });
  assert.equal(fail.ok, false);
  assert.equal(fail.reason, 'signature');
});

test('未ペアリング（鍵なし）では検証できない', async () => {
  const keys = await generateParentKeys();
  const text = await signParentEnvelope(keys.privateKeyJwk, base);
  const result = await verifyEnvelope(text, {});
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'nokey');
});

test('壊れた文字列はやさしいエラーになる', () => {
  assert.equal(parseEnvelope('').ok, false);
  assert.equal(parseEnvelope('hello').reason, 'format');
  assert.equal(parseEnvelope('TG1.####.sig').reason, 'decode');
  assert.equal(parseEnvelope(joinEnvelope(encodeBody({ v: 2 }), '')).reason, 'version');
});

test('複数件の分割生成（4件ずつ・枚数と番号）', () => {
  const items = Array.from({ length: 9 }, (_, index) => ({
    eventId: `s_${index}`,
    points: 10,
    testName: `テスト${index}`,
    date: '2026-10-25',
  }));
  const splits = buildSplits({ ...base, items: [] }, items, { maxItems: 4, maxBytes: 100000 });
  assert.equal(splits.length, 3);
  assert.deepEqual(splits.map((split) => split.items.length), [4, 4, 1]);
  assert.deepEqual(splits.map((split) => split.idx), [1, 2, 3]);
  assert.deepEqual(splits.map((split) => split.tot), [3, 3, 3]);
  const flat = splits.flatMap((split) => split.items.map((item) => item.eventId));
  assert.deepEqual(flat, items.map((item) => item.eventId));
});

test('分割はサイズ上限でも切れる', () => {
  const items = Array.from({ length: 12 }, (_, index) => ({
    eventId: `evt_${index}_xxxxxxxxxxxxxxxx`,
    points: 10,
    testName: 'とても長いテスト名をつけてサイズを増やす',
    date: '2026-10-25',
  }));
  const splits = buildSplits({ ...base, items: [] }, items, { maxItems: 100, maxBytes: 600 });
  assert.ok(splits.length > 1);
  for (const split of splits) {
    assert.ok(encodeBody(split).length <= 900, '分割後の本文が大きすぎる');
  }
  assert.equal(splits.flatMap((split) => split.items).length, items.length);
  assert.deepEqual(missingSplitIndexes({ tot: 3 }, [1, 3]), [2]);
});

test('分割されたQRは1枚ずつ独立して検証できる', async () => {
  const keys = await generateParentKeys();
  const items = Array.from({ length: 5 }, (_, index) => ({ eventId: `e${index}`, points: 100, testName: 't', date: '2026-10-25' }));
  const splits = buildSplits({ ...base, items: [] }, items, { maxItems: 2, maxBytes: 100000 });
  assert.deepEqual(splits.map((split) => split.items.length), [2, 2, 1]);
  for (const split of splits) {
    const text = await signParentEnvelope(keys.privateKeyJwk, split);
    const verified = await verifyEnvelope(text, { publicKeyJwk: keys.publicKeyJwk });
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.payload.items.map((item) => item.eventId), split.items.map((item) => item.eventId));
  }
});

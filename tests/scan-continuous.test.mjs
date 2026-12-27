import test from 'node:test';
import assert from 'node:assert/strict';

import { isCameraActive, startCameraScan, stopCameraScan } from '../js/qr/scan.js';

/**
 * v45: スキャナの連続読み取り（カメラを止めずに次のQRへ）。
 *
 * ブラウザのカメラは E2E で再現できないので、**最小の DOM / getUserMedia / jsQR を差し替えて**
 * フレームを1枚ずつ手で進め、`onText` が何回呼ばれたか・カメラが生きているかを直接確かめる。
 * ここが壊れると「1枚読んだだけでカメラが止まる（＝リカバリーQRを流し読みできない）」に戻る。
 */

let currentText = null;
const frames = [];

globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }),
    }),
  }),
};
// Node には読み取り専用の navigator があるので差し替える（getter のみ＝代入できない）
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } },
});
globalThis.jsQR = () => (currentText == null ? null : { data: currentText });
globalThis.requestAnimationFrame = (callback) => {
  frames.push(callback);
  return frames.length;
};
globalThis.cancelAnimationFrame = () => {};

const video = () => ({ readyState: 2, videoWidth: 2, videoHeight: 2, srcObject: null, play: async () => {} });

/** 1フレーム進める（tick は同期。onText の async 処理は次のフレームより先に済ませる） */
async function step(times = 1) {
  for (let index = 0; index < times; index += 1) {
    const callback = frames.shift();
    if (!callback) return;
    callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function reset() {
  stopCameraScan();
  frames.length = 0;
  currentText = null;
}

test('連続読み取り: 同じQRを写し続けても1回だけ通知し、カメラは止まらない', async () => {
  reset();
  const seen = [];
  await startCameraScan(video(), (text) => seen.push(text), { continuous: true });
  currentText = 'TG1.A';
  await step(1);
  await step(12);
  assert.deepEqual(seen, ['TG1.A'], `同じQRで複数回通知された: ${JSON.stringify(seen)}`);
  assert.equal(isCameraActive(), true, '1枚読んだだけでカメラが止まった');
});

test('連続読み取り: つぎのQRはそのまま読める（閉じ直さない）', async () => {
  reset();
  const seen = [];
  await startCameraScan(video(), (text) => seen.push(text), { continuous: true });
  currentText = 'TG1.A';
  await step(3);
  currentText = 'TG1.B';
  await step(3);
  assert.deepEqual(seen, ['TG1.A', 'TG1.B'], `2枚目が読めていない: ${JSON.stringify(seen)}`);
  assert.equal(isCameraActive(), true, '2枚目でカメラが止まった');
});

test('連続読み取り: 画面からQRが外れたら同じQRをもう一度読める（二重加算はストア側で防ぐ）', async () => {
  reset();
  const seen = [];
  await startCameraScan(video(), (text) => seen.push(text), { continuous: true });
  currentText = 'TG1.A';
  await step(2);
  currentText = null;
  await step(10); // blankFrames(8) を超えて外す
  currentText = 'TG1.A';
  await step(2);
  assert.deepEqual(seen, ['TG1.A', 'TG1.A'], `外して戻したのに読めない: ${JSON.stringify(seen)}`);
});

test('通常モード（continuous なし）は今までどおり1枚で止まる', async () => {
  reset();
  const seen = [];
  await startCameraScan(video(), (text) => seen.push(text));
  currentText = 'TG1.A';
  await step(1);
  assert.deepEqual(seen, ['TG1.A'], `通知が1回でない: ${JSON.stringify(seen)}`);
  assert.equal(isCameraActive(), false, '通常モードでカメラが止まっていない');
  assert.equal(frames.length, 0, '通常モードで次のフレームが予約されている');
});

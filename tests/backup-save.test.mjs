import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SAVE_COPY_ACTION,
  SAVE_COPY_CLOSE,
  SAVE_COPY_DESCRIPTION,
  SAVE_COPY_HINT,
  SAVE_COPY_SELECTED_TOAST,
  SAVE_COPY_SUCCESS_TOAST,
  SAVE_COPY_TITLE,
  SAVE_DOWNLOAD_FAILED_TOAST,
  SAVE_DOWNLOAD_TOAST,
  SAVE_SHARE_CANCEL_TOAST,
  SAVE_SHARE_FAILED_TOAST,
  SAVE_SHARE_SUCCESS_TOAST,
  SAVE_TIERS,
  isShareCancel,
  planSaveModes,
} from '../js/game/backup-save.js';

/**
 * v31: 実機 PWA でバックアップが保存されない問題（保存手段の3段構え）。
 * ここは純粋な部分（順番・キャンセル判定・文言）だけを固定する。
 */

test('v31: 保存手段の順番は 共有 → ダウンロード → コピー', () => {
  assert.deepEqual(SAVE_TIERS, ['share', 'download', 'copy']);
  // 共有が使える端末は共有から
  assert.deepEqual(planSaveModes({ canShare: true }), ['share', 'download', 'copy']);
  // canShare が偽なら共有は飛ばす（従来のダウンロードから）
  assert.deepEqual(planSaveModes({ canShare: false }), ['download', 'copy']);
  // 共有が例外で落ちたあとは ダウンロード → コピー
  assert.deepEqual(planSaveModes({ canShare: true, shareFailed: true }), ['download', 'copy']);
  // 「コピー」ボタンはコピーだけ（ユーザーが明示的に選んだ）
  assert.deepEqual(planSaveModes({ canShare: true, copyOnly: true }), ['copy']);
});

test('v31: 共有のキャンセルは失敗と区別する（キャンセルはダウンロードへ落とさない）', () => {
  const abort = new Error('Share canceled');
  abort.name = 'AbortError';
  assert.equal(isShareCancel(abort), true);
  assert.equal(isShareCancel({ name: 'AbortError' }), true);
  assert.equal(isShareCancel(new Error('NotAllowedError')), false);
  assert.equal(isShareCancel(null), false);
  assert.equal(isShareCancel(undefined), false);
  // 例外でも AbortError 以外は「共有できなかった」＝ダウンロードへ
  const notAllowed = new Error('Permission denied');
  notAllowed.name = 'NotAllowedError';
  assert.equal(isShareCancel(notAllowed), false);
});

test('v31: どの経路も結果が分かるトースト文言を持つ（失敗を握りつぶさない）', () => {
  assert.match(SAVE_SHARE_SUCCESS_TOAST, /共有しました/);
  assert.match(SAVE_SHARE_CANCEL_TOAST, /キャンセル/);
  assert.match(SAVE_SHARE_CANCEL_TOAST, /保存していません/);
  assert.match(SAVE_SHARE_FAILED_TOAST, /共有できませんでした/);
  assert.match(SAVE_DOWNLOAD_TOAST, /ダウンロード/);
  assert.match(SAVE_DOWNLOAD_TOAST, /かくにん/);
  assert.match(SAVE_DOWNLOAD_FAILED_TOAST, /ダウンロードできませんでした/);
  assert.match(SAVE_COPY_SUCCESS_TOAST, /コピーしました/);
  assert.match(SAVE_COPY_SELECTED_TOAST, /全選択/);
});

test('v31: コピー用シートは JSON 全文とメモアプリへの案内を出す', () => {
  assert.match(SAVE_COPY_TITLE, /コピー/);
  assert.equal(SAVE_COPY_ACTION, 'コピー');
  assert.ok(SAVE_COPY_CLOSE);
  assert.match(SAVE_COPY_DESCRIPTION, /メモアプリ/);
  assert.match(SAVE_COPY_HINT, /メモアプリに はりつけて 保存できます/);
});

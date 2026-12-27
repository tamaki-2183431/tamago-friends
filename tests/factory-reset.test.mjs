import test from 'node:test';
import assert from 'node:assert/strict';

import { STORES, PARENT_STORES, CHILD_STORES } from '../js/db.js';
import {
  FACTORY_RESET_CHILD_NOTICE,
  FACTORY_RESET_CONFIRM_TEXT,
  FACTORY_RESET_ERASED,
  FACTORY_RESET_LABEL,
  FACTORY_RESET_STORES,
  FACTORY_RESET_TITLE,
  PIN_EMPTY_MESSAGE,
  PIN_FORMAT_MESSAGE,
  CONFIRM_REQUIRED_MESSAGE,
  isBackupFileName,
  SAVED_LABEL,
  SAVED_REQUIRED_MESSAGE,
  SAVE_STEP_COPY,
  SAVE_STEP_SHARE,
  validateFactoryResetInput,
} from '../js/game/factory-reset.js';
import { backupFileName } from '../js/store/parent.js';

/**
 * v29: 親側の家族データ初期化（純粋な部分）。
 * 消す対象・入力の検証・文言・バックアップのファイル名を固定する。
 */

test('v29: 初期化で消すのは家族のストア全部（自動退避も含む）で、子端末のストアは含まない', () => {
  assert.deepEqual([...FACTORY_RESET_STORES].sort(), [...PARENT_STORES].sort());
  for (const store of FACTORY_RESET_STORES) {
    assert.ok(Object.values(STORES).includes(store), `未知のストア: ${store}`);
    assert.ok(!CHILD_STORES.includes(store), `子端末のストアが消去対象に入っている: ${store}`);
  }
  // 仕様で名指しされた9種がすべて入っている（P_SNAPSHOTS を含む）
  for (const name of ['P_META', 'P_CHILDREN', 'P_SCORES', 'P_AUDIT', 'P_REWARDS', 'P_REQUESTS', 'P_OUTBOX', 'P_MEMOS', 'P_SNAPSHOTS']) {
    assert.ok(FACTORY_RESET_STORES.includes(STORES[name]), `${name} が消去対象に無い`);
  }
});

test('v29/v31: 入力の検証は 空PIN → 形式 → 確認チェック → 保存できた の順に1件だけ返す', () => {
  assert.deepEqual(validateFactoryResetInput({ pin: '', confirmed: true }), { ok: false, message: PIN_EMPTY_MESSAGE });
  assert.equal(validateFactoryResetInput({ pin: '12', confirmed: true }).message, PIN_FORMAT_MESSAGE);
  assert.equal(validateFactoryResetInput({ pin: 'abcd', confirmed: true }).message, PIN_FORMAT_MESSAGE);
  assert.equal(validateFactoryResetInput({ pin: '12345', confirmed: true }).message, PIN_FORMAT_MESSAGE);
  assert.equal(validateFactoryResetInput({ pin: '1234', confirmed: false }).message, CONFIRM_REQUIRED_MESSAGE);
  // v31: 保存できた（または「バックアップなしで つづける」）まで初期化できない
  assert.equal(validateFactoryResetInput({ pin: '1234', confirmed: true }).message, SAVED_REQUIRED_MESSAGE);
  assert.deepEqual(validateFactoryResetInput({ pin: '1234', confirmed: true, saved: true }), {
    ok: true, message: '', noBackup: false, saved: true,
  });
  // PIN の照合（不一致）は store 側の仕事なので、ここでは 4桁＋確認＋保存で通る
  assert.deepEqual(validateFactoryResetInput({ pin: '1234', confirmed: true, noBackup: true }), {
    ok: true, message: '', noBackup: true, saved: false,
  });
  assert.equal(validateFactoryResetInput({ pin: '1234', confirmed: true, noBackup: true }).noBackup, true);
  // 文言は「保存できていないのに消さない」ことが分かる
  assert.match(SAVED_REQUIRED_MESSAGE, /保存できた/);
  assert.match(SAVED_REQUIRED_MESSAGE, /バックアップなしで つづける/);
});

test('v29: 画面の文言（危険な操作・初期状態に もどす・もとへ もどせません・こどもの端末の案内）', () => {
  assert.equal(FACTORY_RESET_TITLE, '危険な操作');
  assert.match(FACTORY_RESET_LABEL, /家族データを初期化/);
  assert.match(FACTORY_RESET_LABEL, /アプリを いれた 直後の 状態に もどす/);
  assert.equal(FACTORY_RESET_CONFIRM_TEXT, 'この操作は もとへ もどせません');
  assert.equal(FACTORY_RESET_CHILD_NOTICE, 'こどもの端末は かぞくQRで つなぎ直してね');
  assert.ok(FACTORY_RESET_ERASED.some((label) => label.includes('PIN')));
  assert.ok(FACTORY_RESET_ERASED.some((label) => label.includes('メモ')));
});

test('v29: 自動バックアップのファイル名は既存 exportBackup と同じ tamago-friends-backup-...json', () => {
  const name = backupFileName();
  assert.match(name, /^tamago-friends-backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.json$/);
  assert.ok(isBackupFileName(name), `ファイル名が形式に合わない: ${name}`);
  assert.equal(isBackupFileName('backup.json'), false);
  assert.equal(isBackupFileName('tamago-friends-backup.json'), false);
});

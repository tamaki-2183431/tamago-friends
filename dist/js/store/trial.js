/**
 * お試しモード（v67）の入口・出口。
 *
 * - 保存は本番DB（`tamago-friends`）とは**別の** `tamago-friends-trial` に入る
 *   （app.js が起動直後に `setDbName` で切り替える。本番データには一切触れない）
 * - フラグは localStorage の `tamagoTrial = 1`
 * - 入るときは毎回サンプルを作り直す（毎回リセット。シードは起動後 child.js が `seedTrialData` で行う）
 * - 出るときはフラグを外して再起動。試用DBは置いておいてよい（次に入るとき必ずリセットする）
 */

const TRIAL_FLAG = 'tamagoTrial';

/** お試しモードか（localStorage が使えない環境では常に false） */
export function isTrialMode() {
  try {
    return localStorage.getItem(TRIAL_FLAG) === '1';
  } catch {
    return false;
  }
}

/** お試しを始める（フラグを付けて再起動。シードは起動後の child.js が行う） */
export function enterTrial() {
  try {
    localStorage.setItem(TRIAL_FLAG, '1');
  } catch {
    /* プライベートモードなど。それでも再起動して試す */
  }
  location.reload();
}

/** お試しを終える（フラグを外して再起動＝初期画面に戻る） */
export function exitTrial() {
  try {
    localStorage.removeItem(TRIAL_FLAG);
  } catch {
    /* 同上 */
  }
  location.reload();
}

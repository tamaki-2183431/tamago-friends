/** アプリ起動（画面の振り分けと Service Worker 登録） */
import { setDbName } from './db.js';
import { initChildScreen } from './ui/child.js';
import { initParentScreen } from './ui/parent.js';

/** v67: お試しモード（初期画面の「おためし」から入る・本番DBとは別の保存先を見る）。
 *  本番データには一切触れないので、ここで保存先を切り替えてから起動する。 */
if (typeof localStorage !== 'undefined' && localStorage.getItem('tamagoTrial') === '1') {
  setDbName('tamago-friends-trial');
}

const page = document.body.dataset.page;
const boot = page === 'parent' ? initParentScreen : initChildScreen;

/** スプラッシュ（js/ui/splash.js）へ「本体の初期化が終わった」ことを伝える。失敗時も伝えて抜ける */
function signalAppReady() {
  window.__tamagoAppReady = true;
  window.dispatchEvent(new Event('tamago:app-ready'));
}

boot().then(signalAppReady).catch((error) => {
  console.error(error);
  document.body.insertAdjacentHTML(
    'beforeend',
    `<p style="padding:16px;color:#c93a4b">起動に失敗しました: ${String(error?.message ?? error)}</p>`
  );
  signalAppReady();
});

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

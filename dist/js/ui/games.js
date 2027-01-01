/**
 * ミニゲーム（Phase 3-3）。
 *
 * - 部屋の下の帯「あそぶ」から開く一覧シート（5枚のカード）
 * - **パスA**: ペット神経衰弱。**パスB（v34）**: ごはんキャッチ・ジャンプチャレンジ
 * - 遊び終わると 成績 → コイン（1日30枚まで・5ゲーム共通）→ 抽選 → 結果画面
 * - 夜間（22:00〜06:59）は入口が無効。**プレイ中に22時を跨いだら結果画面まで遊ばせ**、
 *   次のプレイ（もういちど）から不可にする（判定は既存の isNightRest）
 *
 * 数値（枚数・秒数・戻す時間・報酬表・難易度の段）は data/games.js の GAME_CONFIG だけを見る。
 * 報酬・上限・抽選の計算は js/game/games.js、アーケードの判定は js/game/arcade.js の純関数。
 * 結果画面は js/ui/game-result.js（3ゲーム共通）。ここは画面と入力だけ。
 *
 * v28: 30秒・8枚（4ペア・4×2）／SE（めくる・一致・不一致・残り5秒・終了）／
 * めくる弾み・一致の光と💛・不一致の揺れ・連続一致の文字・残り5秒の赤字／
 * 結果画面は「＋Nまい」を主役にカウントアップ＋コインの舞、抽選当選は結果の上に別格で出す。
 *
 * v32: 30秒・**12枚（6ペア・4×3）**に戻す（報酬 1/3/5/7）。加えて
 * **パーフェクト（ミス0で6ペア）**の特別演出＝金/虹の帯・紙吹雪・カードが一斉に光る・専用SE `perfect`。
 *
 * v34: **ごはんキャッチ（30秒）**と**ジャンプチャレンジ（40秒）**を追加。
 * - キャッチ: 上から食べものが落ちる。タップで取る。時間経過で落下速度と出現量が上がる（3段）
 * - ジャンプ: 自動で横に進み、タップでジャンプ。ぶつかっても **終了せず -1**（0.8秒の無敵）で続行
 * - どちらも 1プレイ=1 playId で `finishGame` を通す（二重付与なし・30上限は5ゲーム共通）
 *
 * v36:
 * - **3ゲーム共通の「よーい…スタート！」**（`js/ui/countdown.js` の `runCountdown()`）。
 *   1.5秒の演出中は操作を受け付けず、残り時間も減らさない（タイマーは演出後に開始）
 * - ごはんキャッチ: 石ころを取ったら **buzzer＋横揺れ＋赤フラッシュ＋「−1」＋破片**
 * - ジャンプ: 空中時間が速さに連動（横クリア約110px・高さ66px）／カラスは52〜62pxの帯
 *
 * v37:
 * - **結果画面・プレイ中の✕は「ゲームだけ」閉じる**（一覧シートは開いたまま・スクロール位置もそのまま）。
 *   戻ったときに一覧の**コイン残高と「きょう あと Nまい」**を今の台帳で描き直す（`listSummaryText()`）。
 *   プレイ中の✕は時間切れと同じ扱い＝`finishGame` を呼ばない（付与も抽選もなし）。
 * - **「おわる」だけがゲームと一覧の両方を閉じて部屋へ戻る**（`onQuitAll`）。
 */

import * as childStore from '../store/child.js';
import { GAME_CONFIG, GAMES } from '../../data/games.js';
import { findShopItem } from '../../data/shop.js';
import { buildMemoryDeck, isPerfectClear, memoryCardsMatch, ownedSpeciesOf } from '../game/games.js';
import {
  catchScore,
  createCatchRun,
  createJumpRun,
  jumpRunScore,
  stepCatch,
  stepJump,
  tapCatch,
  triggerJump,
} from '../game/arcade.js';
import {
  buildSearchPets,
  createSearchRun,
  currentSearchTarget,
  searchLocked,
  searchPetCount,
  searchScore,
  stepSearch,
  tapSearch,
} from '../game/search.js';
import {
  createRhythmRun,
  rhythmScore,
  stepRhythm,
  tapRhythm,
} from '../game/rhythm.js';
import { NIGHT_GAME_TEXT, isNightRest } from '../game/night.js';
import { CROW_ART_GAP_ROWS, FOOD_LABELS, drawCrow, drawFood, drawObstacle } from './food-art.js';
import { paintFurniture } from './furniture-art.js';
import { createMergeRun, dropMergeItem, stepMergeRun, useMergePet, sweepTargets , scaledMergeConfig } from '../game/merge.js';
import { createDoubleRun, answerDouble, timeoutDouble, doubleScore, formatKanjiNumber, formatGameCount, milestoneFor, DOUBLE_MILESTONES, DOUBLE_WORLDS, worldIndexForLevel, WORLD_IMAGES } from '../game/double.js';
import { drawPet } from './pet-sprite.js';
import { SPECIES, findSpecies } from '../../data/pets.js';

/**
 * つみつみのペット（data/games.js の pets[].id = species id）を
 * アプリに実際にいるペット種の絵（pet-sprite.js）に対応づける。
 */
function mergeSpecies(petId) {
  return findSpecies(String(petId || '')) ?? SPECIES[0] ?? null;
}

/** お助け種別ごとの表示・演出（イベント種別 'erase' は pets[].help の 'pop' に対応） */
const MERGE_HELP = {
  sweep: { se: 'stir', label: 'いちばん おおい たまごを まとめて あわせる', name: 'まとめて あわせる' }, /** v73 */
  grow: { label: 'おおきくする', text: 'ちいさい たまごを 1段 おおきくするよ', fx: 'おおきくなった！', se: 'mergeGrow' },
  pop: { label: 'けす', text: 'ちいさい たまごを 2こ けしちゃうよ', fx: 'けしたよ！', se: 'mergeErase' },
  stir: { label: 'かき混ぜる', text: 'たまごを かき混ぜて ならべかえるよ', fx: 'かき混ぜたよ！', se: 'mergeLift' },
};

const mergeSpriteCache = new Map();

function mergeSpriteCanvas(petId) {
  if (mergeSpriteCache.has(petId)) return mergeSpriteCache.get(petId);
  const species = mergeSpecies(petId);
  let canvas = null;
  if (species) {
    canvas = document.createElement('canvas');
    drawPet(canvas, species, { expression: 'happy', size: 72 });
  }
  mergeSpriteCache.set(petId, canvas);
  return canvas;
}
import { arcadeFinale, renderGameResult } from './game-result.js';
import { openPuzzleGame } from './puzzle.js';
import { runCountdown } from './countdown.js';
import { clear, el, formatNumber, guarded, mount, openSheet, toast } from './dom.js';
import { lockGameZoom } from './game-zoom.js';
import { playSe } from './sound.js';

/** プレイIDの連番（同じミリ秒に始めても衝突させない） */
let playSerial = 0;

function newPlayId(gameId) {
  playSerial += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `${gameId}-${Date.now().toString(36)}-${playSerial.toString(36)}-${random}`;
}

function speciesOf(speciesId) {
  return SPECIES.find((species) => species.id === speciesId) ?? SPECIES[0];
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false;

/**
 * v40: ゲームのシートを開く（全ゲーム共通）。開いている間だけ画面の拡大を止め、
 * 閉じたら必ず解除する（`js/ui/game-zoom.js`）。今後のゲームもこの関数を使う。
 */
function openGameSheet(options) {
  let releaseZoom = null;
  const sheet = openSheet({
    ...options,
    onClose: () => {
      try {
        options.onClose?.();
      } finally {
        releaseZoom?.();
      }
    },
  });
  releaseZoom = lockGameZoom(sheet.root);
  return sheet;
}

/** パーフェクトでカードが一斉に光る時間（結果画面を出す前にひと呼吸おく） */
const PERFECT_GLOW_MS = 560;

/**
 * 一覧シートの見出し（コイン残高・「きょう あと Nまい」）の文言。
 * **初回の描画も、結果画面から戻ったときの描き直しも同じ1か所**（v37）。
 * 上限（きょう 30まい）に届いたら既存の文言「きょうは ここまで（ゲームは あそべるよ）」。
 */
function listSummaryText(coins) {
  const remaining = Math.max(0, Number(coins?.gameRemaining) || 0);
  return {
    balance: `🪙 ${formatNumber(coins?.balance ?? 0)}まい`,
    rest: remaining > 0
      ? `きょう あと ${formatNumber(remaining)}まい もらえるよ`
      : 'きょうは ここまで（ゲームは あそべるよ）',
  };
}

/* ------------------------------------------------------------ 一覧シート */

/**
 * ゲーム一覧を開く。
 * @param {{onChanged?: (room:object)=>void, rng?: () => number, lotteryChance?: number}} options
 *   rng は抽選・山札・アーケードの乱数（省略時は Math.random）。テストで固定するための入口。
 *   lotteryChance も**テスト用の入口**（省略時は data/games.js の LOTTERY_CHANCE）。
 */
export async function openGamesSheet({ onChanged = null, rng = Math.random, lotteryChance } = {}) {
  const coins = await childStore.getCoins();
  let listSheet = null;
  const initial = listSummaryText(coins);
  const balanceNode = el('p', { class: 'game-list__balance', id: 'gameBalance', text: initial.balance });
  const restNode = el('p', { class: 'game-list__rest', id: 'gameRest', text: initial.rest });

  /**
   * 一覧の見出しを**いまの台帳**で描き直す（v37: 結果画面の✕で一覧に戻ったとき）。
   * 残高と「きょう あと Nまい」を再計算し、上限なら既存の文言へ切り替える。
   * 一覧そのもの（カード・スクロール位置）は作り直さない＝同じノードの文字だけ差し替える。
   */
  async function refreshListSummary() {
    if (!balanceNode.isConnected) return;
    let latest = null;
    try {
      latest = await childStore.getCoins();
    } catch (error) {
      console.error(error);
      return;
    }
    // 待っている間に一覧が閉じられていたら何もしない
    if (!balanceNode.isConnected || !restNode.isConnected) return;
    const text = listSummaryText(latest);
    balanceNode.textContent = text.balance;
    restNode.textContent = text.rest;
  }

  const start = (gameId) => {
    // 入口と同じ判定（夜は始めない）。プレイ中に22時を跨いだ場合は結果まで遊べる
    if (isNightRest(Date.now())) {
      toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2600 });
      return;
    }
    const shared = {
      rng,
      lotteryChance,
      onChanged: (room) => {
        if (room) onChanged?.(room);
      },
      // ✕（結果画面・プレイ中とも）: **ゲームだけ**閉じて一覧に戻る（v37）。
      // 一覧は開いたまま・スクロール位置もそのまま・見出しだけ今の台帳で描き直す
      onClose: () => {
        void refreshListSummary();
      },
      // 「おわる」: 従来どおりゲームと一覧の両方を閉じて部屋へ戻る（v37）
      onQuitAll: () => {
        listSheet?.close();
      },
    };
    if (gameId === 'memory') void openMemoryGame(shared);
    else if (gameId === 'catch') void openCatchGame(shared);
    else if (gameId === 'jump') void openJumpGame(shared);
    else if (gameId === 'search') void openSearchGame(shared);
    else if (gameId === 'rhythm') void openRhythmGame(shared);
    else if (gameId === 'merge') void openMergeGame(shared);
    else if (gameId === 'double') void openDoubleGame(shared);
    else if (gameId === 'puzzle') void openPuzzleGame(shared);
  };

  const readyCount = GAMES.filter((game) => game.ready === true).length;
  const cards = GAMES.map((game) => {
    const ready = game.ready === true;
    return el('article', { class: `game-card${ready ? '' : ' game-card--soon'}`, dataset: { game: game.id } }, [
      el('div', { class: 'game-card__head' }, [
        el('p', { class: 'game-card__name', text: game.name }),
        el('span', { class: 'game-card__time', text: `⏱ ${game.duration}` }),
      ]),
      el('p', { class: 'game-card__blurb', text: game.blurb }),
      el('div', { class: 'game-card__foot' }, [
        el('span', {
          class: `game-card__state${ready ? ' game-card__state--ready' : ''}`,
          dataset: { state: ready ? 'ready' : 'soon' },
          text: ready ? 'あそべる' : 'これから',
        }),
        ready
          ? el('button', {
            class: 'btn btn--primary btn--small game-card__action',
            type: 'button',
            id: `gameStart-${game.id}`,
            text: 'あそぶ',
            'aria-label': `${game.name}を あそぶ`,
            onclick: guarded(() => start(game.id)),
          })
          : el('button', {
            class: 'btn btn--ghost btn--small game-card__action',
            type: 'button',
            id: `gameStart-${game.id}`,
            text: 'これから',
            disabled: true,
          }),
      ]),
    ]);
  });

  listSheet = openSheet({
    title: 'あそぶ',
    description: 'ミニゲームで あそぶと コインが もらえるよ（1日 30まいまで）。',
    content: el('div', { class: 'game-list' }, [
      el('div', { class: 'game-list__head' }, [balanceNode, restNode]),
      ...cards,
      el('p', {
        class: 'game-list__note muted small',
        text: readyCount === GAMES.length
          ? `${readyCount}つの ゲームで あそべるよ。`
          : `${readyCount}つの ゲームで あそべるよ。ほかは これから ふえるよ。`,
      }),
    ]),
  });
  return listSheet;
}

/* ------------------------------------------------------------ ペット神経衰弱 */

/**
 * 神経衰弱を開く（1プレイ・もういちど で同じシート内をやり直す）。
 * @param {{onChanged?: (room:object|null)=>void, onClose?: () => void, onQuitAll?: () => void, rng?: () => number, lotteryChance?: number}} options
 *   onClose は ✕（ゲームだけ閉じる）・onQuitAll は「おわる」（一覧も閉じる）。v37
 */
export async function openMemoryGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.memory;
  const pairs = config.pairs;
  const pets = await childStore.listPets();
  const ownedSpecies = ownedSpeciesOf(pets);

  const view = el('div', { class: 'memory' });
  let timer = null;
  /** いま出ている「よーい…スタート！」（やり直し・閉じるで片付ける） */
  let countdown = null;
  const sheet = openGameSheet({
    title: 'ペット しんけいすいじゃく',
    description: `おなじ ペットの カードを 2まい めくって そろえよう（${config.seconds}びょう）。`,
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  /** 1プレイぶんの状態（もういちど で作り直す） */
  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const deck = buildMemoryDeck({ ownedSpecies, rng, pairs });
    const playId = newPlayId('memory');
    /** 終了時刻（カウントダウンが終わってから決める＝演出中に残り時間を減らさない・v36） */
    let endsAt = null;
    /** カウントダウン中はカードをめくれない（v36） */
    let started = false;
    const matched = new Set();
    /** 後片付けするタイマー（終了・やり直しで止める） */
    const timeouts = new Set();
    let open = [];
    let lock = false;
    let ended = false;
    playing = true;
    let found = 0;
    /** 連続一致の数（不一致で0に戻る。スコアはペア数のまま） */
    let combo = 0;
    /** このプレイの不一致（ミス）回数。0のまま全ペアなら パーフェクト（v32） */
    let misses = 0;
    /** 最後に tick を鳴らした残り秒（毎秒1回にする） */
    let lastTickSecond = null;

    const later = (fn, ms) => {
      const id = window.setTimeout(() => {
        timeouts.delete(id);
        if (!ended) fn();
      }, ms);
      timeouts.add(id);
      return id;
    };

    const timeLabel = el('p', { class: 'memory__stat', id: 'memoryTime', text: `のこり ${config.seconds}びょう` });
    const foundLabel = el('p', { class: 'memory__stat memory__stat--score', id: 'memoryFound', text: `0 / ${pairs}ペア` });
    const help = el('p', { class: 'memory__help muted small', id: 'memoryHelp', text: 'おなじ ペットの カードを 2まい えらんでね' });
    const board = el('div', {
      class: 'memory__board',
      id: 'memoryBoard',
      role: 'group',
      'aria-label': 'カード',
      style: { gridTemplateColumns: `repeat(${config.cols}, minmax(0, 1fr))` },
    });
    const comboLabel = el('p', { class: 'memory__combo', id: 'memoryCombo', 'aria-live': 'polite' });
    const stage = el('div', { class: 'memory__stage' }, [board, comboLabel]);

    /** カード1枚（おもて＝既存の24×24 のペット絵。新規アートは作らない） */
    function cardNode(card, index) {
      const canvas = el('canvas', { class: 'memory-card__face' });
      drawPet(canvas, speciesOf(card.speciesId), { size: 60, stage: 'child', expression: 'normal' });
      return el('button', {
        class: 'memory-card',
        type: 'button',
        dataset: { key: card.key, species: card.speciesId, index: String(index), label: `カード ${index + 1}` },
        'aria-label': `カード ${index + 1}`,
        'aria-pressed': 'false',
        onclick: guarded(() => flip(card)),
      }, [
        el('span', { class: 'memory-card__back', 'aria-hidden': 'true' }, [
          el('span', { class: 'memory-card__mark', text: '🥚' }),
        ]),
        el('span', { class: 'memory-card__front' }, [canvas]),
      ]);
    }

    const nodes = deck.map((card, index) => cardNode(card, index));
    for (const node of nodes) board.append(node);
    mount(view, el('div', { class: 'memory__bar' }, [timeLabel, foundLabel]), stage, help);

    const nodeOf = (key) => nodes.find((node) => node.dataset.key === key) ?? null;

    function showOpen() {
      for (const node of nodes) {
        const key = node.dataset.key;
        const faceUp = open.includes(key) || matched.has(key);
        node.classList.toggle('memory-card--open', faceUp);
        node.classList.toggle('memory-card--matched', matched.has(key));
        node.setAttribute('aria-pressed', faceUp ? 'true' : 'false');
        const suffix = matched.has(key) ? '（そろった）' : faceUp ? '（おもて）' : '';
        node.setAttribute('aria-label', `${node.dataset.label}${suffix}`);
      }
    }

    /**
     * 22:00（ねる じかん）になったら **その場で打ち切って結果画面**にする（PM 判断 2026-10-29）。
     * - 残り時間は待たない（22:00 の時点で終了）。獲得済みのペアの報酬はそのまま付与する
     * - 判定は既存の `isNightRest` だけを使う（新しい時刻判定は作らない）
     */
    function nightReached() {
      return !ended && isNightRest(Date.now());
    }

    function tick() {
      if (ended || !started || endsAt === null) return;
      if (nightReached()) {
        void finish();
        return;
      }
      const left = Math.max(0, endsAt - Date.now());
      const secondsLeft = Math.ceil(left / 1000);
      timeLabel.textContent = `のこり ${secondsLeft}びょう`;
      // 残り5秒は赤字＋毎秒1回のクリック音（4,3,2,1 と1回ずつ）
      const urgent = left > 0 && secondsLeft <= 5;
      timeLabel.classList.toggle('memory__stat--urgent', urgent);
      if (urgent && secondsLeft !== lastTickSecond) {
        lastTickSecond = secondsLeft;
        playSe('tick');
      }
      if (left <= 0) void finish();
    }

    /** 一致したカードに💛を2〜3個ふわっと出す */
    function showHearts(keys) {
      const count = found % 2 === 0 ? 2 : 3;
      for (const key of keys) {
        const node = nodeOf(key);
        if (!node) continue;
        for (let index = 0; index < count; index += 1) {
          const heart = el('span', {
            class: 'memory-card__heart',
            'aria-hidden': 'true',
            text: '💛',
            style: { left: `${28 + index * 20}%`, animationDelay: `${index * 90}ms` },
          });
          node.append(heart);
          later(() => heart.remove(), 1000);
        }
      }
    }

    /** 連続一致（2連続以上）の小さな文字 */
    function showCombo(value) {
      comboLabel.textContent = `${value}れんぞく！`;
      comboLabel.classList.remove('memory__combo--in');
      // クラスを付け直してアニメを最初から再生する
      void comboLabel.offsetWidth;
      comboLabel.classList.add('memory__combo--in');
      later(() => {
        comboLabel.classList.remove('memory__combo--in');
        comboLabel.textContent = '';
      }, 1200);
    }

    function bump(node) {
      if (!node) return;
      node.classList.add('memory-card--bump');
      later(() => node.classList.remove('memory-card--bump'), 300);
    }

    function shake(keys) {
      for (const key of keys) {
        const node = nodeOf(key);
        if (!node) continue;
        node.classList.add('memory-card--miss');
        later(() => node.classList.remove('memory-card--miss'), 420);
      }
    }

    function flip(card) {
      if (ended || lock || !started) return;
      // 22:00 を跨いだ直後（次の tick まで）のタップも、その場で結果へ
      if (nightReached()) {
        void finish();
        return;
      }
      const key = card.key;
      if (matched.has(key) || open.includes(key)) return;
      open.push(key);
      showOpen();
      playSe('tap');
      bump(nodeOf(key));
      if (Date.now() >= endsAt) {
        void finish();
        return;
      }
      if (open.length < 2) return;

      const [first, second] = open.map((row) => deck.find((entry) => entry.key === row));
      if (memoryCardsMatch(first, second)) {
        matched.add(first.key);
        matched.add(second.key);
        found += 1;
        combo += 1;
        open = [];
        foundLabel.textContent = `${found} / ${pairs}ペア`;
        showOpen();
        // ペア数に応じて音程が上がる（1→4ペアで 523→1047Hz）
        playSe('match', found - 1);
        showHearts([first.key, second.key]);
        if (combo >= 2) showCombo(combo);
        if (found >= pairs) void finish();
        return;
      }
      // 不一致は config.flipBackMs（1.2秒）だけ見せてから戻す
      lock = true;
      combo = 0;
      misses += 1;
      help.textContent = 'ちがう ペットだったね';
      playSe('miss');
      shake(open);
      window.setTimeout(() => {
        if (ended) return;
        open = [];
        lock = false;
        help.textContent = 'おなじ ペットの カードを 2まい えらんでね';
        showOpen();
      }, config.flipBackMs);
    }

    /** 終了 → 付与（1プレイ1回）→ 抽選の結果を表示 */
    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      if (timer !== null) window.clearInterval(timer);
      timer = null;
      lock = true;
      for (const id of timeouts) window.clearTimeout(id);
      timeouts.clear();
      const score = found;
      // パーフェクト＝ミス0で全ペア（時間切れ・未コンプリートは対象外）。判定は純関数1か所
      const perfect = isPerfectClear('memory', { score, misses });
      // カードが一斉に光る（結果を出す前にひと呼吸。reduced-motion では動かさない）
      if (perfect) {
        view.classList.add('memory--perfect');
        for (const node of nodes) node.classList.add('memory-card--perfect');
      }
      const result = await childStore.finishGame({ gameId: 'memory', score, playId, rng, lotteryChance, perfect });
      onChanged?.(result?.room ?? null);
      if (perfect && !reducedMotion()) {
        await new Promise((resolve) => { window.setTimeout(resolve, PERFECT_GLOW_MS); });
        // 光っている間にシートを閉じられたら、結果は出さない
        if (!view.isConnected) return;
      }
      renderResult(result, score);
    }

    /** 結果画面（＋Nまいが主役・抽選は上に別格・もういちど／おわる） */
    function renderResult(result, score) {
      renderGameResult(view, {
        prefix: 'memory',
        score,
        scoreText: `${score}ペア`,
        result,
        onAgain: guarded(() => {
          // 22時を跨いでいても結果画面までは遊べる。**次のプレイから**不可
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        // おわる: ゲームと一覧の 両方 を閉じて部屋へ（✕ は一覧を残す・v37）
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
        // パーフェクトは専用SE。当選の fanfare と重ならないよう、当選があるときだけ遅らせる
        finale: ({ score: value, granted, perfect, prizeFanfare }) => {
          if (perfect) {
            if (!prizeFanfare) {
              playSe('perfect');
              return;
            }
            window.setTimeout(() => {
              if (view.isConnected) playSe('perfect');
            }, 900);
            return;
          }
          if (prizeFanfare) return;
          if (value >= 4) playSe('fanfare');
          else if (value >= 2) playSe('stage');
          else if (granted === 0) playSe('coin');
        },
      });
    }

    showOpen();
    // 0.8秒「よーい…」→ 0.7秒「スタート！」。この間はカードをめくれず、残り時間も減らない（v36）
    countdown = runCountdown(view, {
      onStart: () => {
        if (ended) return;
        started = true;
        endsAt = Date.now() + config.seconds * 1000;
        tick();
        timer = window.setInterval(tick, 200);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ アーケード共通 */

/** 残り時間の表示（毎フレーム同じ文字なら書き換えない） */
function setTimeLabel(node, run, now) {
  const left = Math.max(0, Math.ceil((run.endsAt - now) / 1000));
  const text = `のこり ${left}びょう`;
  if (node.textContent !== text) node.textContent = text;
}

/** 秒数→「のこり Nびょう」の初期表示 */
const timeText = (seconds) => `のこり ${seconds}びょう`;

/* ------------------------------------------------------------ ごはんキャッチ */

/**
 * ごはんキャッチを開く（1プレイ・もういちど で同じシート内をやり直す）。
 * 上から落ちてくる食べものをタップで取る。取れなければ床に落ちて消える。
 * スコア＝取った数。時間経過で落下速度と出現量が上がる（GAME_CONFIG.catch）。
 */
export async function openCatchGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.catch;
  const view = el('div', { class: 'arcade arcade--catch' });
  let timer = null;
  /** いま出ている「よーい…スタート！」（やり直し・閉じるで片付ける） */
  let countdown = null;

  const sheet = openGameSheet({
    title: 'ごはん キャッチ',
    description: `おちてくる たべものを タップして あつめよう（${config.seconds}びょう）。`,
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      stop();
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  function stop() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  }

  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    stop();
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('catch');
    let ended = false;
    playing = true;
    /** カウントダウン中は操作を受け付けない（タイマーもまだ動かない） */
    let locked = true;
    /** 1プレイぶんの状態（カウントダウンが終わってから作る＝残り時間を減らさない） */
    let run = null;
    const timeLabel = el('p', { class: 'arcade__stat', id: 'catchTime', text: timeText(config.seconds) });
    const scoreLabel = el('p', { class: 'arcade__stat arcade__stat--score', id: 'catchNow', text: '0こ' });
    const help = el('p', { class: 'arcade__help muted small', id: 'catchHelp', text: 'おちてくる たべものを タップしてね（いしころは さわらないでね）' });
    const field = el('div', {
      class: 'arcade__field arcade__field--catch',
      id: 'catchField',
      role: 'group',
      'aria-label': 'おちてくる たべもの',
    });
    mount(view, el('div', { class: 'arcade__bar' }, [timeLabel, scoreLabel]), field, help);

    const rect = field.getBoundingClientRect();

    /** 画面の食べもの（id → button） */
    const nodes = new Map();
    /** 逃した音は控えめに（連続で鳴らしすぎない） */
    let lastMissSe = 0;

    function addItem(item) {
      if (!item) return;
      const canvas = el('canvas', { class: 'catch-item__art' });
      drawFood(canvas, item.foodId, { size: config.itemPx - 6 });
      const node = el('button', {
        class: `catch-item${item.rock ? ' catch-item--rock' : ''}`,
        type: 'button',
        dataset: { id: item.id, food: item.foodId, rock: item.rock ? 'true' : 'false' },
        'aria-label': FOOD_LABELS[item.foodId] ?? 'たべもの',
        style: {
          width: `${config.itemPx}px`,
          height: `${config.itemPx}px`,
          transform: `translate3d(${item.x}px, ${item.y}px, 0)`,
        },
        // ボタン自体を押しても、フィールドのタップでも同じ結果にする（v35）
        onclick: guarded(() => take(item.id)),
      }, [canvas]);
      field.append(node);
      nodes.set(item.id, node);
    }

    /**
     * **石ころを取ったときの演出（v36）**。取った瞬間に
     * 赤いフラッシュ（0.25秒・不透明度0.18）＋「−1」（石の位置・0.7秒）＋
     * フィールド全体の横揺れ（振幅6px・0.3秒）＋石が砕けて小片が飛ぶ（0.3秒）。
     * reduced-motion では **揺れと小片を出さず**、フラッシュと「−1」だけ残す。
     * 数値は data/games.js の GAME_CONFIG.catch.penalty の1か所。
     */
    function showRockPenalty(item) {
      const penalty = config.penalty ?? {};
      const cx = item.x + item.w / 2;
      const cy = item.y + item.h / 2;

      // 赤いフラッシュ（reduced-motion でも出す）
      const flash = el('span', { class: 'arcade__flash', 'aria-hidden': 'true' });
      flash.style.setProperty('--flash-ms', `${penalty.flashMs}ms`);
      flash.style.setProperty('--flash-opacity', String(penalty.flashOpacity));
      field.append(flash);
      window.setTimeout(() => flash.remove(), penalty.flashMs);

      // 石の位置に「−1」（0.7秒で消える）
      const minus = el('span', { class: 'catch-minus', 'aria-hidden': 'true', text: '−1' });
      minus.style.left = `${cx}px`;
      minus.style.top = `${cy}px`;
      minus.style.setProperty('--minus-ms', `${penalty.minusMs}ms`);
      field.append(minus);
      window.setTimeout(() => minus.remove(), penalty.minusMs);

      if (reducedMotion()) return; // 揺れ・小片は動かさない（フラッシュと −1 だけ）

      // フィールド全体を横に揺らす（振幅6px・0.3秒）
      field.classList.remove('arcade--shake');
      void field.offsetWidth; // 連続で石を取ってもアニメを最初から再生する
      field.style.setProperty('--shake-px', `${penalty.shakePx}px`);
      field.style.setProperty('--shake-ms', `${penalty.shakeMs}ms`);
      field.classList.add('arcade--shake');
      window.setTimeout(() => field.classList.remove('arcade--shake'), penalty.shakeMs);

      // 石が砕けて小片が飛ぶ（0.3秒）
      const count = Math.max(1, Math.round(Number(penalty.shards) || 6));
      for (let index = 0; index < count; index += 1) {
        const angle = (Math.PI * 2 * index) / count + 0.4;
        const shard = el('span', { class: 'catch-shard', 'aria-hidden': 'true' });
        shard.style.left = `${cx}px`;
        shard.style.top = `${cy}px`;
        shard.style.setProperty('--dx', `${Math.round(Math.cos(angle) * 26)}px`);
        shard.style.setProperty('--dy', `${Math.round(Math.sin(angle) * 26)}px`);
        shard.style.setProperty('--shard-ms', `${penalty.shardMs}ms`);
        field.append(shard);
        window.setTimeout(() => shard.remove(), penalty.shardMs);
      }
    }

    /**
     * 取る（食べもの=+1・石ころ=−1）。
     * 石ころは **buzzer の低い2音＋画面の横揺れ＋赤フラッシュ＋「−1」＋破片**（v36）。
     * 石ころはコインの対象外（スコアだけ減る）。
     */
    function take(itemId) {
      if (ended || locked || !run) return;
      // 位置は消える前に控える（「−1」と破片を石の位置に出すため）
      const item = run.items.find((entry) => entry.id === itemId) ?? null;
      const result = tapCatch(run, itemId, Date.now());
      if (!result.ok) return;
      const node = nodes.get(itemId);
      nodes.delete(itemId);
      if (node) {
        // 位置は transform のまま・scale/rotate だけで弾む／揺れる
        node.classList.add(result.kind === 'rock' ? 'catch-item--bonk' : 'catch-item--caught');
        window.setTimeout(() => node.remove(), 320);
      }
      scoreLabel.textContent = `${catchScore(run)}こ`;
      if (result.kind === 'rock') {
        playSe('buzzer');
        if (item) showRockPenalty(item);
      } else {
        playSe('coin');
      }
      if (isNightRest(Date.now())) void finish();
    }

    /**
     * フィールドのタップ位置から **一番近いもの** を取る（v35）。
     * 判定は見た目から上下左右 `tapPaddingPx`（14px）広く、56px なら実効84px。
     * 近くに何も無ければ何もしない（空振りの音も出さない）。カウントダウン中は無反応。
     */
    field.addEventListener('click', (event) => {
      if (ended || locked || !run) return;
      // ボタンの onclick で処理済み（同じものを二重に取らない）
      if (event.target instanceof Element && event.target.closest('.catch-item')) return;
      const box = field.getBoundingClientRect();
      const px = event.clientX - box.left;
      const py = event.clientY - box.top;
      if (px < 0 || py < 0 || px > box.width || py > box.height) return;
      const pad = Number(config.tapPaddingPx) || 0;
      let best = null;
      let bestDistance = Number.POSITIVE_INFINITY;
      for (const item of run.items) {
        if (px < item.x - pad || px > item.x + item.w + pad) continue;
        if (py < item.y - pad || py > item.y + item.h + pad) continue;
        const dx = px - (item.x + item.w / 2);
        const dy = py - (item.y + item.h / 2);
        const distance = dx * dx + dy * dy;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = item;
        }
      }
      if (best) take(best.id);
    });

    function tick() {
      if (ended) return;
      const now = Date.now();
      const events = stepCatch(run, now);
      for (const event of events) {
        if (event.type === 'spawned') addItem(run.items.find((item) => item.id === event.id));
        else if (event.type === 'missed') {
          const node = nodes.get(event.id);
          if (node) {
            node.remove();
            nodes.delete(event.id);
          }
          if (now - lastMissSe > 260) {
            playSe('miss');
            lastMissSe = now;
          }
        } else if (event.type === 'end') {
          void finish();
          return;
        }
      }
      // 位置は状態をそのまま写す（落下・横位置）
      for (const item of run.items) {
        const node = nodes.get(item.id);
        if (node) node.style.transform = `translate3d(${item.x}px, ${item.y}px, 0)`;
      }
      setTimeLabel(timeLabel, run, now);
      if (isNightRest(now)) void finish();
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      stop();
      countdown?.cancel();
      countdown = null;
      const score = catchScore(run);
      const result = await childStore.finishGame({ gameId: 'catch', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'catch',
        score,
        scoreText: `${score}こ`,
        result,
        finale: arcadeFinale,
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        // おわる: ゲームと一覧の 両方 を閉じて部屋へ（✕ は一覧を残す・v37）
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    // 0.8秒「よーい…」→ 0.7秒「スタート！」。この間は操作も残り時間も動かさない（v36）
    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        run = createCatchRun({
          config,
          width: Math.round(rect.width) || 300,
          height: Math.round(rect.height) || 300,
          rng,
          now: Date.now(),
        });
        tick();
        timer = window.setInterval(tick, 33);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ ジャンプチャレンジ */

/**
 * ジャンプチャレンジを開く（1プレイ・もういちど で同じシート内をやり直す）。
 * 自動で横に進み、タップでジャンプして障害物を避ける。ぶつかっても **終了せず -1**
 * （0.8秒の無敵）で続行し、残り時間は減り続ける。
 * スコア＝避けた数 − ぶつかった数（0未満は0）。走るのは選択中のペット（いなければ先頭）。
 */
export async function openJumpGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.jump;
  // 走るペット＝いま選んでいる子（いなければ先頭の子）。既存のドット絵をそのまま使う
  const dashboard = await childStore.getPetDashboard().catch(() => null);
  const pet = dashboard?.selected ?? dashboard?.pets?.[0] ?? null;
  const species = speciesOf(pet?.speciesId);
  const petStage = pet?.stage ?? 'child';

  const view = el('div', { class: 'arcade arcade--jump' });
  let timer = null;
  /** いま出ている「よーい…スタート！」（やり直し・閉じるで片付ける） */
  let countdown = null;

  const sheet = openGameSheet({
    title: 'ジャンプ チャレンジ',
    description: `タップで ジャンプして じゃまなものを よけよう（${config.seconds}びょう）。`,
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      stop();
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  function stop() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  }

  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    stop();
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('jump');
    let ended = false;
    playing = true;
    /** カウントダウン中はジャンプを受け付けない（タイマーもまだ動かない） */
    let locked = true;
    /** 1プレイぶんの状態（カウントダウンが終わってから作る＝残り時間を減らさない） */
    let run = null;
    let lastPassSe = 0;
    const timeLabel = el('p', { class: 'arcade__stat', id: 'jumpTime', text: timeText(config.seconds) });
    const scoreLabel = el('p', { class: 'arcade__stat arcade__stat--score', id: 'jumpNow', text: '0' });
    const help = el('p', { class: 'arcade__help muted small', id: 'jumpHelp', text: 'いわは ジャンプで とぼう／とりは はしって やりすごそう' });
    const playerCanvas = el('canvas', { class: 'jump-player__art' });
    drawPet(playerCanvas, species, { size: config.playerPx - 6, stage: petStage, expression: 'normal' });
    const player = el('div', { class: 'jump-player', id: 'jumpPlayer', dataset: { species: species.id } }, [playerCanvas]);
    const ground = el('div', { class: 'jump-ground', 'aria-hidden': 'true' });
    const field = el('div', {
      class: 'arcade__field arcade__field--jump',
      id: 'jumpField',
      role: 'button',
      tabindex: '0',
      'aria-label': 'ジャンプ（タップで ジャンプ）',
    }, [ground, player]);
    mount(view, el('div', { class: 'arcade__bar' }, [timeLabel, scoreLabel]), field, help);

    // 地面の高さ・ペット/障害物の大きさはデータ（GAME_CONFIG.jump）から CSS へ渡す
    field.style.setProperty('--ground', `${config.groundPx}px`);
    player.style.width = `${config.playerPx}px`;
    player.style.height = `${config.playerPx}px`;
    const rect = field.getBoundingClientRect();

    /** 画面の障害物（id → div） */
    const nodes = new Map();
    /** 画面のカラス（id → div） */
    const crowNodes = new Map();

    function addObstacle(obstacle) {
      if (!obstacle || nodes.has(obstacle.id)) return null;
      const canvas = el('canvas', { class: 'jump-obstacle__art' });
      drawObstacle(canvas, obstacle.kind, { size: config.obstaclePx - 4 });
      const node = el('div', {
        class: 'jump-obstacle',
        dataset: { id: obstacle.id, kind: obstacle.kind },
        style: {
          width: `${config.obstaclePx}px`,
          height: `${config.obstaclePx}px`,
          transform: `translate3d(${obstacle.x}px, 0, 0)`,
        },
      }, [canvas]);
      field.insertBefore(node, player);
      nodes.set(obstacle.id, node);
      return node;
    }

    function addCrow(crow) {
      if (!crow || crowNodes.has(crow.id)) return null;
      const crowPx = Number(config.crowPx) || 30;
      const canvas = el('canvas', { class: 'jump-crow__art' });
      drawCrow(canvas, { size: crowPx });
      const node = el('div', {
        class: 'jump-crow',
        dataset: { id: crow.id },
        'aria-hidden': 'true',
        style: {
          width: `${crowPx}px`,
          height: `${crowPx}px`,
          // 地面（groundPx）から数えた帯の下端に**絵の胴体の下端**を合わせる（v36）。
          // 絵は下に CROW_ART_GAP_ROWS ドット空くので、その分だけ下げる
          bottom: `${Number(((Number(config.groundPx) || 38)
            + (Number(config.crowMinPx) || 52)
            - (CROW_ART_GAP_ROWS / 24) * crowPx).toFixed(2))}px`,
          transform: `translate3d(${crow.x}px, 0, 0)`,
        },
      }, [canvas]);
      field.insertBefore(node, player);
      crowNodes.set(crow.id, node);
      return node;
    }

    function doJump() {
      if (ended || locked || !run) return;
      if (isNightRest(Date.now())) {
        void finish();
        return;
      }
      if (triggerJump(run, Date.now())) playSe('jump');
    }

    field.addEventListener('pointerdown', (event) => {
      event.preventDefault();
      doJump();
    });
    field.addEventListener('keydown', (event) => {
      if (event.key !== ' ' && event.key !== 'Enter') return;
      event.preventDefault();
      doJump();
    });

    function tick() {
      if (ended) return;
      const now = Date.now();
      const events = stepJump(run, now);
      for (const event of events) {
        if (event.type === 'hit') {
          // ぶつかった直後は 0.8秒の無敵（画面は赤くならず、ペットが点滅する）
          field.classList.add('arcade--hit');
          field.dataset.invincible = 'true';
          window.setTimeout(() => field.classList.remove('arcade--hit'), 260);
          playSe('miss');
          scoreLabel.textContent = String(jumpRunScore(run));
        } else if (event.type === 'pass') {
          // 通過ごとの小気味よい音。10個ごとは stage に替える
          if (event.count % 10 === 0) playSe('stage');
          else if (now - lastPassSe > 60) playSe('pass');
          lastPassSe = now;
          scoreLabel.textContent = String(jumpRunScore(run));
        } else if (event.type === 'end') {
          void finish();
          return;
        }
      }
      // 無敵の表示（点滅）は時間で消す
      const invincible = now < run.invincibleUntil;
      if (field.dataset.invincible === 'true' && !invincible) delete field.dataset.invincible;
      field.classList.toggle('arcade--invincible', invincible);
      // 状態の目印（スコアの内訳が見えるように。読み上げには使わない）
      field.dataset.hits = String(run.hits);
      field.dataset.crowHits = String(run.crowHits);
      field.dataset.dodged = String(run.dodged);
      field.dataset.speed = String(Math.round(run.scroll));
      // 経過ms（デバッグとテストの手がかり。読み上げには使わない）
      field.dataset.elapsed = String(Math.round(now - run.startedAt));
      player.style.transform = `translate3d(0, ${-run.player.y}px, 0)`;
      for (const obstacle of run.obstacles) {
        const node = nodes.get(obstacle.id) ?? addObstacle(obstacle);
        if (node) node.style.transform = `translate3d(${obstacle.x}px, 0, 0)`;
      }
      // カラス（空）
      for (const crow of run.crows) {
        const node = crowNodes.get(crow.id) ?? addCrow(crow);
        if (node) node.style.transform = `translate3d(${crow.x}px, 0, 0)`;
      }
      // 消えた障害物・カラスの片付け
      for (const [id, node] of [...nodes]) {
        if (run.obstacles.some((obstacle) => obstacle.id === id)) continue;
        node.remove();
        nodes.delete(id);
      }
      for (const [id, node] of [...crowNodes]) {
        if (run.crows.some((crow) => crow.id === id)) continue;
        node.remove();
        crowNodes.delete(id);
      }
      // 地面はスクロールし続ける（reduced-motion では止める＝ゲームは進む）
      if (!reducedMotion()) ground.style.backgroundPositionX = `${-Math.round(run.scroll)}px`;
      setTimeLabel(timeLabel, run, now);
      if (isNightRest(now)) void finish();
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      stop();
      countdown?.cancel();
      countdown = null;
      const score = jumpRunScore(run);
      const result = await childStore.finishGame({ gameId: 'jump', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'jump',
        score,
        scoreText: `${score}`,
        result,
        finale: arcadeFinale,
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        // おわる: ゲームと一覧の 両方 を閉じて部屋へ（✕ は一覧を残す・v37）
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    // 0.8秒「よーい…」→ 0.7秒「スタート！」。この間は操作も残り時間も動かさない（v36）
    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        run = createJumpRun({
          config,
          width: Math.round(rect.width) || 300,
          height: Math.round(rect.height) || 300,
          rng,
          now: Date.now(),
        });
        player.style.left = `${run.player.x}px`;
        tick();
        timer = window.setInterval(tick, 33);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ ペットをさがせ！（v38） */

/**
 * 小さめのゲーム（さがせ＝最大3／リズム＝段階）の終了音。
 * しきい値はゲームごとに渡す（`arcadeFinale` は10・5が基準で、この2つには合わない）。
 */
function finaleFor({ fanfareAt, stageAt }) {
  return ({ score, granted, prizeFanfare }) => {
    if (prizeFanfare) return;
    if (score >= fanfareAt) playSe('fanfare');
    else if (score >= stageAt) playSe('stage');
    else if (granted === 0) playSe('coin');
  };
}

/**
 * 部屋風のフィールドに 5〜8匹 が歩く。家具の後ろを通ると半透明になり、
 * 上に出す「さがしている こ」をタップで見つける（3匹で達成）。
 * ちがう子をタップすると 0.8秒 操作できない（GAME_CONFIG.search.penaltyMs）。
 *
 * 絵は既存の 24×24 のペットと家具（`drawPet` / `paintFurniture`）。新規アートは無い。
 */
export async function openSearchGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.search;
  // 所持している子を優先して出す（足りない分は未出演の種から）
  const owned = await childStore.listPets();
  const view = el('div', { class: 'search' });
  let timer = null;
  let countdown = null;
  /** play ごとの後片付け（ちがうよ・みつけた の表示タイマー） */
  let playTimers = new Set();

  const stop = () => {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    for (const id of playTimers) window.clearTimeout(id);
    playTimers.clear();
  };

  const later = (fn, ms) => {
    const id = window.setTimeout(() => {
      playTimers.delete(id);
      fn();
    }, ms);
    playTimers.add(id);
    return id;
  };

  const sheet = openGameSheet({
    title: 'ペットを さがせ！',
    description: `さがしている こを ${config.targetCount}びき みつけよう。`,
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      stop();
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    stop();
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('search');
    let ended = false;
    playing = true;
    /** カウントダウン中は操作を受け付けない（タイマーもまだ動かない） */
    let locked = true;
    /** 1プレイぶんの状態（カウントダウンが終わってから作る＝残り時間を減らさない） */
    let run = null;
    const timeLabel = el('p', { class: 'arcade__stat', id: 'searchTime', text: timeText(config.seconds) });
    const foundLabel = el('p', { class: 'arcade__stat arcade__stat--score', id: 'searchFound', text: `0 / ${config.targetCount}ひき` });
    const message = el('p', {
      class: 'search__message',
      id: 'searchMessage',
      role: 'status',
      'aria-live': 'polite',
    });
    const targetFace = el('canvas', { class: 'search__target-art' });
    const targetName = el('p', { class: 'search__target-name', id: 'searchTargetName' });
    const targetNode = el('div', { class: 'search__target', id: 'searchTarget' }, [
      el('p', { class: 'search__target-lead', text: 'さがしている こ' }),
      targetFace,
      targetName,
    ]);
    const help = el('p', {
      class: 'arcade__help muted small',
      id: 'searchHelp',
      text: 'さがしている この かおと なまえを おぼえて、タップしてね',
    });
    const field = el('div', {
      class: 'search__field',
      id: 'searchField',
      role: 'group',
      'aria-label': 'ペットを さがす ばしょ',
    }, [
      el('div', { class: 'search__wall', 'aria-hidden': 'true' }),
      el('div', { class: 'search__floor', 'aria-hidden': 'true' }),
      el('div', { class: 'search__rugs', 'aria-hidden': 'true' }),
      el('div', { class: 'search__furniture', 'aria-hidden': 'true' }),
    ]);
    mount(view, el('div', { class: 'arcade__bar' }, [timeLabel, foundLabel]), targetNode, message, field, help);

    const furnitureLayer = field.querySelector('.search__furniture');
    const rugLayer = field.querySelector('.search__rugs');
    const width = Math.round(field.clientWidth) || 300;
    const height = Math.round(field.clientHeight) || 300;

    // じゅうたん（飾り・隠さない・ペットの下）
    const rugItem = findShopItem('hajimari-rug');
    if (rugItem) {
      const rugCanvas = el('canvas', { class: 'search-furniture__art' });
      paintFurniture(rugCanvas, rugItem, { maxWidth: 88, maxHeight: 44 });
      rugLayer.append(el('div', {
        class: 'search-furniture',
        style: {
          left: `${Math.round(width / 2 - 44)}px`,
          bottom: '16px',
          width: '88px',
          height: '44px',
        },
      }, [rugCanvas]));
    }

    /**
     * 家具の配置（既存の絵・px の矩形）。家具はタップを透かす（後ろの子を押せる）。
     * 隠れる家具は左右に2つだけにして、フィールドの半分は「見えている」状態を残す。
     */
    const furniture = [];
    const specs = [
      { item: findShopItem('bed-1'), w: 99, h: 66, left: -6 },
      { item: findShopItem('tansu'), w: 66, h: 66, left: Math.max(0, width - 72) },
      { item: findShopItem('oekaki'), w: 44, h: 44, left: Math.max(0, width - 58), top: 12, hide: false },
    ];
    for (const spec of specs) {
      if (!spec.item) continue;
      const canvas = el('canvas', { class: 'search-furniture__art' });
      paintFurniture(canvas, spec.item, { maxWidth: spec.w, maxHeight: spec.h });
      const node = el('div', {
        class: 'search-furniture',
        style: {
          left: `${spec.left}px`,
          top: spec.top === undefined ? 'auto' : `${spec.top}px`,
          bottom: spec.top === undefined ? '14px' : 'auto',
          width: `${spec.w}px`,
          height: `${spec.h}px`,
        },
      }, [canvas]);
      furnitureLayer.append(node);
      furniture.push({
        left: spec.left,
        right: spec.left + spec.w,
        top: spec.top === undefined ? height - 14 - spec.h : spec.top,
        bottom: spec.top === undefined ? height - 14 : spec.top + spec.h,
        hide: spec.hide !== false,
      });
    }

    const petNodes = new Map();

    /** さがしている子の顔と名前を出す（見つけたら次の子へ） */
    function renderTarget() {
      const target = currentSearchTarget(run);
      if (!target) return;
      targetNode.dataset.id = target.id;
      targetNode.dataset.species = target.speciesId;
      targetName.textContent = target.name;
      drawPet(targetFace, speciesOf(target.speciesId), { size: 48, stage: target.stage, expression: 'normal' });
      // ドット絵は48pxで描いて、枠（44px）に収める
      targetFace.style.width = '44px';
      targetFace.style.height = '44px';
    }

    /** 一時的な文字（ちがうよ・みつけた！）。tone で色を変える */
    function showMessage(text, tone, ms) {
      message.textContent = text;
      message.dataset.tone = tone;
      message.classList.remove('search__message--in');
      void message.offsetWidth;
      message.classList.add('search__message--in');
      later(() => {
        message.textContent = '';
        message.classList.remove('search__message--in');
      }, ms);
    }

    /** ペットのタップ（指定の子＝発見／ちがう子＝0.8秒ロック） */
    function tap(petId) {
      if (ended || locked || !run) return;
      const now = Date.now();
      if (searchLocked(run, now)) return;
      const result = tapSearch(run, petId, now);
      if (!result.ok) return;

      if (!result.hit) {
        playSe('miss');
        field.classList.add('search--penalty');
        showMessage('ちがうよ', 'wrong', config.penaltyMs);
        later(() => field.classList.remove('search--penalty'), config.penaltyMs);
        return;
      }

      playSe('match', Math.min(5, result.found - 1));
      const node = petNodes.get(petId);
      if (node) {
        node.classList.add('search-pet--found');
        later(() => node.classList.remove('search-pet--found'), 520);
      }
      foundLabel.textContent = `${result.found} / ${config.targetCount}ひき`;
      if (result.ended) {
        void finish();
        return;
      }
      showMessage('みつけた！', 'ok', 700);
      renderTarget();
    }

    function tick() {
      if (ended || !run) return;
      const now = Date.now();
      const events = stepSearch(run, now);
      for (const pet of run.pets) {
        const node = petNodes.get(pet.id);
        if (!node) continue;
        node.style.transform = `translate3d(${pet.x}px, ${pet.y}px, 0)`;
        node.dataset.hidden = pet.hidden ? 'true' : 'false';
        node.dataset.facing = pet.dir < 0 ? 'left' : 'right';
        node.style.opacity = pet.hidden ? String(config.hiddenOpacity) : '1';
      }
      setTimeLabel(timeLabel, run, now);
      for (const event of events) {
        if (event.type === 'end') {
          void finish();
          return;
        }
      }
      // 22:00 を跨いだら、その時点までの発見数で結果にする（既存ゲームと同じ）
      if (isNightRest(now)) void finish();
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      stop();
      countdown?.cancel();
      countdown = null;
      const score = searchScore(run);
      const result = await childStore.finishGame({ gameId: 'search', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'search',
        score,
        scoreText: `${score}ひき`,
        result,
        finale: finaleFor({ fanfareAt: config.targetCount, stageAt: 2 }),
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        // おわる: ゲームと一覧の 両方 を閉じて部屋へ（✕ は一覧を残す・v37）
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    // 0.8秒「よーい…」→ 0.7秒「スタート！」。この間は操作も残り時間も動かさない（v36）
    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        const count = searchPetCount(config, rng);
        const pets = buildSearchPets({ owned, count, rng });
        run = createSearchRun({ config, width, height, pets, furniture, rng, now: Date.now() });
        for (const pet of run.pets) {
          const canvas = el('canvas', { class: 'search-pet__art' });
          drawPet(canvas, speciesOf(pet.speciesId), {
            size: config.petPx,
            stage: pet.stage,
            expression: 'normal',
          });
          const node = el('button', {
            class: 'search-pet',
            type: 'button',
            dataset: { id: pet.id, species: pet.speciesId },
            'aria-label': 'ペット',
            style: {
              width: `${config.petPx}px`,
              height: `${config.petPx}px`,
              transform: `translate3d(${pet.x}px, ${pet.y}px, 0)`,
            },
            onclick: guarded(() => tap(pet.id)),
          }, [canvas]);
          field.append(node);
          petNodes.set(pet.id, node);
        }
        renderTarget();
        tick();
        timer = window.setInterval(tick, 33);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ リズムあそび（v38） */

/**
 * 4つのランプ（ド・ミ・ソ・ド）が光る順番を再生し、同じ順でタップする。
 * 1段目は2音・成功のたびに1音ずつ長くなる（最大10音）。1音でも間違えたら終了。
 * スコア＝クリアした段階数。音は `tone()` の音階（SEオフならランプの点滅で追える）。
 */
export async function openRhythmGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.rhythm;
  const view = el('div', { class: 'rhythm' });
  let timer = null;
  let countdown = null;
  let playTimers = new Set();

  const stop = () => {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    for (const id of playTimers) window.clearTimeout(id);
    playTimers.clear();
  };

  const later = (fn, ms) => {
    const id = window.setTimeout(() => {
      playTimers.delete(id);
      fn();
    }, ms);
    playTimers.add(id);
    return id;
  };

  const sheet = openGameSheet({
    title: 'リズム あそび',
    description: 'ひかる じゅんばんを おぼえて、おなじように おそう。',
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      stop();
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    stop();
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('rhythm');
    let ended = false;
    playing = true;
    /** カウントダウン中はタップを受け付けない（タイマーもまだ動かない） */
    let locked = true;
    let run = null;
    const timeLabel = el('p', { class: 'arcade__stat', id: 'rhythmTime', text: timeText(config.seconds) });
    const stageLabel = el('p', { class: 'arcade__stat arcade__stat--score', id: 'rhythmStage', text: '0だん' });
    const progressLabel = el('p', { class: 'rhythm__progress', id: 'rhythmProgress', text: `${config.startLength}おん` });
    const help = el('p', {
      class: 'arcade__help muted small',
      id: 'rhythmHelp',
      text: 'ひかる じゅんばんを おぼえてね',
    });
    const padNodes = config.padLabels.map((label, index) => el('button', {
      class: `rhythm-pad rhythm-pad--${index}`,
      type: 'button',
      dataset: { pad: String(index), label },
      'aria-label': `${label} の ランプ`,
      onclick: guarded(() => tapPad(index)),
    }, [el('span', { class: 'rhythm-pad__label', text: label })]));
    const field = el('div', {
      class: 'rhythm__field',
      id: 'rhythmField',
      role: 'group',
      'aria-label': 'リズムの ランプ',
    }, padNodes);
    mount(view, el('div', { class: 'arcade__bar' }, [timeLabel, stageLabel]), field, el('div', { class: 'rhythm__foot' }, [progressLabel, help]));

    /** ランプごとの「消す」タイマー（同じランプが続けて光っても取り違えない） */
    const litTimers = new Map();

    /** 光らせる（点滅は CSS。reduced-motion では動かさず長めに残す） */
    function light(pad) {
      const node = padNodes[pad];
      if (!node) return;
      const pending = litTimers.get(pad);
      if (pending) {
        window.clearTimeout(pending);
        litTimers.delete(pad);
      }
      node.classList.add('rhythm-pad--lit');
    }

    /** 消す。reduced-motion では「間」のぶんだけ長く残す（点滅を長めに） */
    function unlight(pad) {
      const node = padNodes[pad];
      if (!node) return;
      if (!reducedMotion()) {
        node.classList.remove('rhythm-pad--lit');
        return;
      }
      const pending = litTimers.get(pad);
      if (pending) window.clearTimeout(pending);
      litTimers.set(pad, later(() => {
        litTimers.delete(pad);
        node.classList.remove('rhythm-pad--lit');
      }, config.gapMs));
    }

    function showMessage(text, tone, ms) {
      help.textContent = text;
      help.dataset.tone = tone;
      help.classList.remove('rhythm__help--in');
      void help.offsetWidth;
      help.classList.add('rhythm__help--in');
      later(() => {
        help.dataset.tone = '';
        help.classList.remove('rhythm__help--in');
      }, ms);
    }

    /** ランプのタップ（正解なら次の音へ・まちがえたら終了） */
    function tapPad(pad) {
      if (ended || locked || !run) return;
      const now = Date.now();
      if (isNightRest(now)) {
        void finish();
        return;
      }
      // 押した音はすぐ鳴らす（SEオフなら無音）
      playSe('note', config.notes[pad]);
      const result = tapRhythm(run, pad, now);
      if (!result.ok) return;
      field.dataset.stage = String(run.stage);
      field.dataset.input = String(run.inputIndex);
      if (!result.correct) {
        playSe('miss');
        showMessage('ちがうよ…', 'wrong', 1200);
        void finish();
        return;
      }
      const node = padNodes[pad];
      if (node) {
        node.classList.add('rhythm-pad--hit');
        setTimeout(() => node.classList.remove('rhythm-pad--hit'), 220);
      }
      if (!result.cleared) return;
      stageLabel.textContent = `${run.stage}だん`;
      // 次の段階の再生がすぐ始まる（目印も戻す）
      field.dataset.phase = 'play';
      field.dataset.stage = String(run.stage);
      field.dataset.length = String(run.sequence.length);
      playSe('stage');
      if (result.ended) {
        void finish();
        return;
      }
      showMessage('できた！', 'ok', 800);
    }

    function tick() {
      if (ended || !run) return;
      const now = Date.now();
      const events = stepRhythm(run, now);
      for (const event of events) {
        if (event.type === 'lit') {
          light(event.pad);
          playSe('note', config.notes[event.pad]);
          field.dataset.phase = 'play';
          help.textContent = 'きいてね…';
          help.dataset.tone = '';
        } else if (event.type === 'off') {
          unlight(event.pad);
        } else if (event.type === 'input') {
          field.dataset.phase = 'input';
          help.textContent = 'おなじ じゅんばんで おしてね';
          progressLabel.textContent = `${run.length}おん`;
          field.dataset.length = String(run.length);
        } else if (event.type === 'end') {
          void finish();
          return;
        }
      }
      field.dataset.stage = String(run.stage);
      field.dataset.length = String(run.sequence.length);
      field.dataset.input = String(run.inputIndex);
      setTimeLabel(timeLabel, run, now);
      // 22:00 を跨いだら、その時点の段階で結果にする（既存ゲームと同じ）
      if (isNightRest(now)) void finish();
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      stop();
      countdown?.cancel();
      countdown = null;
      const score = rhythmScore(run);
      const result = await childStore.finishGame({ gameId: 'rhythm', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'rhythm',
        score,
        scoreText: `${score}だん`,
        result,
        finale: finaleFor({ fanfareAt: 6, stageAt: 2 }),
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        // おわる: ゲームと一覧の 両方 を閉じて部屋へ（✕ は一覧を残す・v37）
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    // 0.8秒「よーい…」→ 0.7秒「スタート！」。この間は操作も残り時間も動かさない（v36）
    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        run = createRhythmRun({ config, rng, now: Date.now() });
        stageLabel.textContent = '0だん';
        tick();
        timer = window.setInterval(tick, 33);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ たまごつみつみ */

/**
 * たまごつみつみ（v56・スイカゲーム型）を開く。**あふれるまで挑戦型**（時間制限なし）。
 * - タップした場所に落とす／**画面のどこをドラッグしても左右に照準が動く**（指を離すと落下）
 * - 物理・合成・あふれ判定は js/game/merge.js（純ロジック）。効果音は sound.js（BGMなし・SEのみ）
 * - あふれの注意はラインの色。おわったら これまでどおり 成績 → コイン → 結果画面
 */
export async function openMergeGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.merge;
  /** v89: スケール済みの設定（盤面の高さから卵の大きさを決める。ランがないときは規定値） */
  let mergeConfig = config;
  const view = el('div', { class: 'arcade arcade--merge' });
  let timer = null;
  let countdown = null;

  /** v89: ×で閉じたときもランのスコアを確定させる（play() 内で差し替える） */
  let commitActiveRun = () => {};

  const sheet = openGameSheet({
    title: 'たまごつみつみ',
    description: '',
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      commitActiveRun();
      stop();
      countdown?.cancel();
      countdown = null;
      onClose?.();
    },
  });

  function stop() {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
  }

  /** プレイが進行中か（✕・外側・Escで閉じるときの確認に使う・v68） */
  let playing = false;

  function play() {
    stop();
    countdown?.cancel();
    countdown = null;
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('merge');
    let ended = false;
    playing = true;
    // v89: ×や外側タップで閉じたときも、そのときのスコアを正式な結果として確定する
    //（finishGame は playId の二重確定を弾くので、ゲームオーバー後に閉じても二重にならない）
    commitActiveRun = () => {
      if (ended || !run || !(run.score > 0)) return;
      ended = true;
      playing = false;
      stop();
      countdown?.cancel();
      countdown = null;
      const score = run.score;
      void childStore.finishGame({ gameId: 'merge', score, playId, rng, lotteryChance })
        .then((result) => {
          onChanged?.(result?.room ?? null);
        })
        .catch(() => {});
    };
    /** カウントダウン中は操作を受け付けない */
    let locked = true;
    let run = null;
    let last = 0;
    let width = 300;
    let height = 420;
    let ctx = null;
    /** ドラッグ中の照準（x）。タップならその位置・ドラッグなら指に追随する */
    let aim = null;

    /** v66: 自己ベスト（保存データから取得・プレイ中もスコアと併記する） */
    let bestScore = 0;
    let bestBeaten = false;
    void childStore.getCoins().then((snap) => {
      bestScore = Math.max(0, Math.round(Number(snap?.games?.bestByGame?.merge) || 0));
      if (!run) scoreLabel.textContent = `0てん ／ さいこう ${bestScore}てん`;
    }).catch(() => {});

    const scoreLabel = el('p', { class: 'arcade__stat arcade__stat--score', id: 'mergeNow', text: '0てん ／ さいこう 0てん' });
    const howtoPanel = el('div', { class: 'arcade__merge-howto', hidden: true }, [
      el('p', { class: 'arcade__merge-howto-title', text: 'あそびかた' }),
      el('ul', { class: 'arcade__merge-howto-list' }, [
        el('li', { text: 'タップした ばしょに たまごが おちるよ' }),
        el('li', { text: 'おなじ たまごを あわせて おおきくしよう' }),
        el('li', { text: 'おおきい たまごを あわせると ペットが うまれる！' }),
        el('li', { text: 'ピカピカの キンキラたまごを つくってみよう！' }),
        el('li', { text: 'たまごが あふれラインを こえたら おわりだよ' }),
        el('li', { text: 'ペットを タップすると たまごのところに おりてきて おてつだい！' }),
        el('li', { text: 'うまれる ペットは そのたび ちがうよ（おおきくする子・かき混ぜる子・まとめて あわせる子が いるよ）' }),
      ]),
      el('button', { class: 'arcade__merge-howto-close', text: 'とじる', type: 'button' }),
    ]);
    howtoPanel.querySelector('.arcade__merge-howto-close')?.addEventListener('click', () => {
      howtoPanel.hidden = true;
    });
    const howtoBtn = el('button', { class: 'arcade__merge-howto-btn', text: '？', type: 'button', 'aria-label': 'あそびかた' });
    howtoBtn.addEventListener('click', () => {
      howtoPanel.hidden = !howtoPanel.hidden;
    });
    const canvas = el('canvas', { class: 'arcade__merge-canvas', id: 'mergeCanvas', role: 'img', 'aria-label': 'たまごつみつみ' });
    const petTray = el('div', { class: 'arcade__merge-pets', 'aria-label': 'うまれたペット' });
    const field = el('div', {
      class: 'arcade__field arcade__field--merge',
      id: 'mergeField',
      role: 'group',
      'aria-label': 'たまごつみつみ',
    }, [canvas, petTray, howtoPanel]);
    /** フィールド内のオーバーレイ（ペット・あそびかた）は卵落としに使わせない */
    for (const overlay of [petTray, howtoPanel]) {
      for (const type of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) {
        overlay.addEventListener(type, (event) => event.stopPropagation());
      }
    }
    mount(view, el('div', { class: 'arcade__bar' }, [scoreLabel, howtoBtn]), field);

    function setupCanvas() {
      /** v113: canvas が作れない端末でもゲームを続けられるように */
      if (!ctx || !sctx) return;
      const rect = field.getBoundingClientRect();
      width = Math.max(120, Math.round(rect.width) || 300);
      height = Math.max(240, Math.round(rect.height) || 420);
      mergeConfig = scaledMergeConfig(config, height); /** v89: 高さに合わせて卵の大きさを変える */
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }

    /** もよう（レベルごと・決め打ちの位置で常に同じ見た目） */
    const QUILT_SPOTS = [[0.45, -0.55, 0.13], [-0.4, -0.15, 0.16], [0.3, 0.15, 0.1], [-0.5, 0.45, 0.12], [0.05, 0.6, 0.09], [-0.15, -0.7, 0.08], [0.6, 0.4, 0.09]];
    const STAR_SPOTS = [[-0.4, -0.35], [0.35, -0.5], [-0.1, 0.2], [0.45, 0.35], [-0.5, 0.4]];
    const HEART_SPOTS = [[-0.35, -0.4], [0.35, -0.1], [-0.2, 0.45], [0.4, 0.55]];
    const SPARK_SPOTS = [[-0.45, -0.4, 0.2], [0.4, -0.35, 0.15], [-0.2, 0.25, 0.18], [0.35, 0.45, 0.22], [0, -0.05, 0.12]];
    /** v65: キンキラたまご（最大段）の模様用。星をぎっしり＋くるくる回る光 */
    const KIRA_SPOTS = [[-0.45, -0.4, 0.22], [0.4, -0.35, 0.16], [-0.2, 0.25, 0.2], [0.35, 0.45, 0.24], [0, -0.05, 0.14], [-0.55, 0.15, 0.13], [0.55, -0.12, 0.13], [0.15, -0.62, 0.15], [-0.32, 0.6, 0.15], [0.5, 0.62, 0.12]];
    const KIRA_LEVEL = config.chain.length - 1;

    function drawSpark(g, x, y, size) {
      g.beginPath();
      g.moveTo(x, y - size);
      g.quadraticCurveTo(x, y, x + size, y);
      g.quadraticCurveTo(x, y, x, y + size);
      g.quadraticCurveTo(x, y, x - size, y);
      g.quadraticCurveTo(x, y, x, y - size);
      g.fill();
    }

    function drawHeart(g, x, y, size) {
      g.beginPath();
      g.arc(x - size * 0.35, y - size * 0.2, size * 0.4, Math.PI, 0);
      g.arc(x + size * 0.35, y - size * 0.2, size * 0.4, Math.PI, 0);
      g.lineTo(x, y + size * 0.55);
      g.closePath();
      g.fill();
    }

    function drawPattern(g, level, r) {
      if (level >= KIRA_LEVEL) { /** v65: キンキラ模様（星ぎっしり＋くるくる光） */
        g.fillStyle = 'rgba(255,255,255,0.92)';
        for (const [sx, sy, ss] of KIRA_SPOTS) drawSpark(g, sx * r, sy * r, ss * r);
        g.save();
        g.rotate((Date.now() / 900) % (Math.PI * 2));
        g.strokeStyle = 'rgba(255,255,255,0.4)';
        g.lineWidth = Math.max(2, r * 0.07);
        g.beginPath();
        g.moveTo(0, -r * 0.9);
        g.lineTo(0, r * 0.9);
        g.moveTo(-r * 0.9, 0);
        g.lineTo(r * 0.9, 0);
        g.stroke();
        g.restore();
        return;
      }
      const kind = ((level % 8) + 8) % 8; /** 8種の模様を周期利用 */
      if (kind === 0) return; /** 無地 */
      g.fillStyle = 'rgba(255,255,255,0.75)';
      g.strokeStyle = 'rgba(255,255,255,0.65)';
      if (kind === 1) { /** 水玉 */
        for (let row = 0; row < 4; row += 1) {
          const y = -r * 0.75 + row * r * 0.5;
          for (let col = 0; col < 4; col += 1) {
            const x = -r + col * r * 0.66 + (row % 2 ? r * 0.33 : 0);
            g.beginPath();
            g.arc(x, y, r * 0.1, 0, Math.PI * 2);
            g.fill();
          }
        }
        return;
      }
      if (kind === 2) { /** しましま */
        g.fillStyle = 'rgba(255,255,255,0.5)';
        for (let row = 0; row < 5; row += 1) {
          g.fillRect(-r * 1.2, -r + row * r * 0.42, r * 2.4, r * 0.16);
        }
        return;
      }
      if (kind === 3) { /** うずらもよう */
        g.fillStyle = 'rgba(96, 64, 44, 0.5)';
        for (const [sx, sy, sr] of QUILT_SPOTS) {
          g.beginPath();
          g.ellipse(sx * r, sy * r, sr * r, sr * r * 0.8, 0.4, 0, Math.PI * 2);
          g.fill();
        }
        return;
      }
      if (kind === 4) { /** ギザギザ波 */
        g.lineWidth = Math.max(2, r * 0.09);
        for (const y of [-r * 0.35, r * 0.15, r * 0.6]) {
          g.beginPath();
          g.moveTo(-r * 1.2, y);
          for (let x = -r * 1.2; x <= r * 1.2; x += r * 0.25) {
            g.lineTo(x, y + ((Math.round(x / (r * 0.25)) % 2) ? r * 0.12 : -r * 0.12));
          }
          g.stroke();
        }
        return;
      }
      if (kind === 5) { /** ほし */
        for (const [sx, sy] of STAR_SPOTS) drawSpark(g, sx * r, sy * r, r * 0.18);
        return;
      }
      if (kind === 6) { /** ハート */
        for (const [sx, sy] of HEART_SPOTS) drawHeart(g, sx * r, sy * r, r * 0.22);
        return;
      }
      for (const [sx, sy, ss] of SPARK_SPOTS) drawSpark(g, sx * r, sy * r, ss * r); /** きらきら */
    }

    /** 顔（レベルごとにちがう表情） */
    function drawFace(g, level, r) {
      const eye = Math.max(2, r * 0.13);
      const dx = r * 0.3;
      const dy = -r * 0.08;
      const dark = '#4a352b';
      if (level >= KIRA_LEVEL) { /** v65: キンキラ顔（きらきら目＋にっこり） */
        g.fillStyle = dark;
        g.beginPath();
        g.arc(-dx, dy, eye * 1.2, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(dx, dy, eye * 1.2, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.95)';
        drawSpark(g, -dx, dy, eye);
        drawSpark(g, dx, dy, eye);
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.arc(0, r * 0.14, r * 0.22, 0.15 * Math.PI, 0.85 * Math.PI);
        g.stroke();
        return;
      }
      const kind = ((level % 8) + 8) % 8;
      if (kind === 1) { /** にこにこ（閉じた目） */
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.arc(-dx, dy + eye * 0.4, eye, Math.PI * 1.1, Math.PI * 1.9);
        g.stroke();
        g.beginPath();
        g.arc(dx, dy + eye * 0.4, eye, Math.PI * 1.1, Math.PI * 1.9);
        g.stroke();
      } else if (kind === 2) { /** おどろき（大きい目・丸い口） */
        g.fillStyle = dark;
        g.beginPath();
        g.arc(-dx, dy, eye * 1.35, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(dx, dy, eye * 1.35, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.beginPath();
        g.arc(-dx + eye * 0.4, dy - eye * 0.4, eye * 0.4, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(dx + eye * 0.4, dy - eye * 0.4, eye * 0.4, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = dark;
        g.beginPath();
        g.arc(0, r * 0.22, r * 0.1, 0, Math.PI * 2);
        g.fill();
        return;
      } else if (kind === 3) { /** ねむい（とろ〜ん） */
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.moveTo(-dx - eye, dy);
        g.lineTo(-dx + eye * 0.6, dy + eye * 0.4);
        g.moveTo(dx + eye, dy);
        g.lineTo(dx - eye * 0.6, dy + eye * 0.4);
        g.stroke();
        g.fillStyle = dark;
        g.beginPath();
        g.arc(0, r * 0.26, r * 0.07, 0, Math.PI * 2);
        g.fill();
        return;
      } else if (kind === 4) { /** ウィンク */
        g.fillStyle = dark;
        g.beginPath();
        g.arc(-dx, dy, eye, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.arc(dx, dy + eye * 0.4, eye, Math.PI * 1.1, Math.PI * 1.9);
        g.stroke();
        g.fillStyle = 'rgba(255,255,255,0.85)';
        g.beginPath();
        g.arc(-dx + eye * 0.3, dy - eye * 0.3, eye * 0.35, 0, Math.PI * 2);
        g.fill();
      } else if (kind === 5) { /** にゃこ口（ω） */
        g.fillStyle = dark;
        g.beginPath();
        g.arc(-dx, dy, eye, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(dx, dy, eye, 0, Math.PI * 2);
        g.fill();
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.arc(-r * 0.1, r * 0.16, r * 0.09, Math.PI * 0.1, Math.PI * 0.9);
        g.stroke();
        g.beginPath();
        g.arc(r * 0.1, r * 0.16, r * 0.09, Math.PI * 0.1, Math.PI * 0.9);
        g.stroke();
        return;
      } else if (kind === 6) { /** わらい（＞＜目） */
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.07);
        g.beginPath();
        g.moveTo(-dx - eye, dy - eye);
        g.lineTo(-dx + eye * 0.7, dy);
        g.lineTo(-dx - eye, dy + eye);
        g.moveTo(dx + eye, dy - eye);
        g.lineTo(dx - eye * 0.7, dy);
        g.lineTo(dx + eye, dy + eye);
        g.stroke();
        g.beginPath();
        g.arc(0, r * 0.12, r * 0.22, 0.1 * Math.PI, 0.9 * Math.PI);
        g.stroke();
        return;
      } else if (kind === 7) { /** きらきら目 */
        g.fillStyle = dark;
        g.beginPath();
        g.arc(-dx, dy, eye * 1.15, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(dx, dy, eye * 1.15, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = 'rgba(255,255,255,0.95)';
        drawSpark(g, -dx, dy, eye * 0.9);
        drawSpark(g, dx, dy, eye * 0.9);
        g.strokeStyle = dark;
        g.lineWidth = Math.max(1.5, r * 0.06);
        g.beginPath();
        g.arc(0, r * 0.14, r * 0.2, 0.15 * Math.PI, 0.85 * Math.PI);
        g.stroke();
        return;
      }
      /** kind 0: ふつう＋共通口（kind 1・4 もここを使う） */
      g.fillStyle = dark;
      g.beginPath();
      g.arc(-dx, dy, eye, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.arc(dx, dy, eye, 0, Math.PI * 2);
      g.fill();
      g.fillStyle = 'rgba(255,255,255,0.85)';
      g.beginPath();
      g.arc(-dx + eye * 0.3, dy - eye * 0.3, eye * 0.35, 0, Math.PI * 2);
      g.fill();
      g.beginPath();
      g.arc(dx + eye * 0.3, dy - eye * 0.3, eye * 0.35, 0, Math.PI * 2);
      g.fill();
      g.strokeStyle = dark;
      g.lineWidth = Math.max(1.2, r * 0.05);
      g.beginPath();
      g.arc(0, r * 0.14, r * 0.18, 0.2 * Math.PI, 0.8 * Math.PI);
      g.stroke();
    }

    /** ペットのミニ絵（ひよこ・ペンギン・うさぎ） */
    function drawPetSprite(g, petId, s) {
      g.save();
      g.lineWidth = Math.max(1.2, s * 0.06);
      g.strokeStyle = 'rgba(90, 60, 40, 0.4)';
      if (petId === 'pop') { /** ペンギン */
        g.fillStyle = '#455a64';
        g.beginPath();
        g.ellipse(0, s * 0.05, s * 0.72, s * 0.85, 0, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.ellipse(0, s * 0.18, s * 0.45, s * 0.58, 0, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#455a64';
        g.beginPath();
        g.arc(-s * 0.26, -s * 0.28, s * 0.09, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(s * 0.26, -s * 0.28, s * 0.09, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#fb8c00';
        g.beginPath();
        g.moveTo(-s * 0.12, -s * 0.1);
        g.lineTo(s * 0.12, -s * 0.1);
        g.lineTo(0, s * 0.12);
        g.closePath();
        g.fill();
      } else if (petId === 'lift') { /** うさぎ */
        g.fillStyle = '#fce4ec';
        g.beginPath();
        g.ellipse(-s * 0.28, -s * 0.55, s * 0.18, s * 0.42, -0.15, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.beginPath();
        g.ellipse(s * 0.28, -s * 0.55, s * 0.18, s * 0.42, 0.15, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = '#ffffff';
        g.beginPath();
        g.arc(0, s * 0.15, s * 0.62, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = '#fce4ec';
        g.beginPath();
        g.ellipse(-s * 0.28, -s * 0.55, s * 0.09, s * 0.28, -0.15, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.ellipse(s * 0.28, -s * 0.55, s * 0.09, s * 0.28, 0.15, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#4a352b';
        g.beginPath();
        g.arc(-s * 0.22, s * 0.02, s * 0.08, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(s * 0.22, s * 0.02, s * 0.08, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#f48fb1';
        g.beginPath();
        g.arc(0, s * 0.22, s * 0.07, 0, Math.PI * 2);
        g.fill();
      } else { /** grow: ひよこ */
        g.fillStyle = '#ffd54f';
        g.beginPath();
        g.arc(0, s * 0.05, s * 0.75, 0, Math.PI * 2);
        g.fill();
        g.stroke();
        g.fillStyle = '#4a352b';
        g.beginPath();
        g.arc(-s * 0.25, -s * 0.12, s * 0.08, 0, Math.PI * 2);
        g.fill();
        g.beginPath();
        g.arc(s * 0.25, -s * 0.12, s * 0.08, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = '#fb8c00';
        g.beginPath();
        g.moveTo(-s * 0.12, s * 0.05);
        g.lineTo(s * 0.12, s * 0.05);
        g.lineTo(0, s * 0.24);
        g.closePath();
        g.fill();
        g.strokeStyle = '#fb8c00';
        g.beginPath();
        g.arc(-s * 0.55, s * 0.25, s * 0.18, Math.PI * 0.2, Math.PI * 1.1);
        g.stroke();
      }
      g.restore();
    }

    /** 卵型（上がすこし細い）の輪郭 */
    function eggPath(g, r) {
      g.beginPath();
      g.moveTo(0, -r * 1.06);
      g.bezierCurveTo(r * 0.66, -r * 1.04, r * 0.98, -r * 0.2, r * 0.98, r * 0.18);
      g.bezierCurveTo(r * 0.98, r * 0.68, r * 0.56, r * 1.02, 0, r * 1.02);
      g.bezierCurveTo(-r * 0.56, r * 1.02, -r * 0.98, r * 0.68, -r * 0.98, r * 0.18);
      g.bezierCurveTo(-r * 0.98, -r * 0.2, -r * 0.66, -r * 1.04, 0, -r * 1.06);
      g.closePath();
    }

    function drawItem(g, item) {
      const chain = config.chain[item.level];
      const r = item.r;
      g.save();
      g.translate(item.x, item.y);
      g.rotate(item.angle || 0);
      const kira = item.level >= KIRA_LEVEL; /** v65: キンキラたまごは金色に光る */
      if (kira) {
        g.shadowColor = 'rgba(255, 190, 40, 0.8)';
        g.shadowBlur = Math.max(10, r * 0.45);
        const grad = g.createRadialGradient(-r * 0.3, -r * 0.35, r * 0.15, 0, 0, r * 1.2);
        grad.addColorStop(0, '#fff8cf');
        grad.addColorStop(0.5, '#ffd968');
        grad.addColorStop(1, '#efab2f');
        g.fillStyle = grad;
      } else {
        g.fillStyle = chain.color;
      }
      eggPath(g, r);
      g.fill();
      g.shadowBlur = 0;
      g.save();
      eggPath(g, r);
      g.clip();
      drawPattern(g, item.level, r);
      g.restore();
      g.strokeStyle = kira ? 'rgba(196, 128, 16, 0.7)' : 'rgba(122, 84, 60, 0.35)';
      g.lineWidth = Math.max(1.5, r * 0.05);
      eggPath(g, r);
      g.stroke();
      g.fillStyle = 'rgba(255,255,255,0.6)';
      g.beginPath();
      g.ellipse(-r * 0.34, -r * 0.48, r * 0.14, r * 0.26, -0.6, 0, Math.PI * 2);
      g.fill();
      drawFace(g, item.level, r);
      g.restore();
    }

    function draw() {
      if (!ctx || !run) return;
      /** v78: setupCanvasと同じDPRスケールで毎フレーム変換行列を張り直す。v77のsetTransform(1,…)は
       *  setupCanvasが設定した拡大率を消してしまい、高解像度端末で描画が左上1/4に縮む不具合を起こしていた */
      const dprFix = window.devicePixelRatio || 1;
      ctx.setTransform(dprFix, 0, 0, dprFix, 0, 0);
      ctx.clearRect(0, 0, width, height);
      if (novaFx && novaFx.boom && Date.now() - novaFx.t0 < 1900) {
        /** v77: 爆発の衝撃で画面を大きく揺らす（爆発直後が最大→0.48秒で収まる） */
        const sh = Math.max(0, 1 - (Date.now() - novaFx.t0 - 1400) / 480);
        if (sh > 0) ctx.translate((Math.random() - 0.5) * 12 * sh, (Math.random() - 0.5) * 12 * sh);
      }
      if (run && !run.over) {
        /** つぎに落ちるたまごのふち（卵本体は一番うえに描くので線にふたされない） */
        ctx.save();
        ctx.fillStyle = 'rgba(255, 250, 240, 0.85)';
        ctx.beginPath();
        ctx.arc(26, 46, 27, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = 'rgba(90, 60, 40, 0.8)';
        ctx.font = 'bold 12px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText('つぎ', 26, 16);
        ctx.restore();
      }
      const warn = run.warnSince !== null;
      ctx.save();
      ctx.setLineDash([8, 6]);
      ctx.strokeStyle = warn ? 'rgba(255,90,90,0.9)' : 'rgba(120,90,130,0.35)';
      ctx.lineWidth = warn ? 3 : 2;
      ctx.beginPath();
      ctx.moveTo(0, mergeConfig.overflowY);
      ctx.lineTo(width, mergeConfig.overflowY);
      ctx.stroke();
      ctx.restore();
      if (aim && !run.over) {
        const level = run.nextLevel;
        const r = config.chain[level].radius;
        ctx.save();
        ctx.setLineDash([4, 6]);
        ctx.strokeStyle = 'rgba(120,90,130,0.22)';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(aim.x, mergeConfig.overflowY);
        ctx.lineTo(aim.x, height);
        ctx.stroke();
        ctx.restore();
        ctx.save();
        ctx.globalAlpha = 0.8;
        drawItem(ctx, { level, r, x: aim.x, y: r + 2 });
        ctx.restore();
      }
      for (const item of run.items) drawItem(ctx, item);
      if (novaFx) {
        /** v77: 超新星演出の描画（暗転→星屑の渦→魔法陣→チャージ→閃光・光の柱・衝撃波・星屑爆散→全消しバナー） */
        const age = Date.now() - novaFx.t0;
        const maxR = Math.max(width, height);
        const cx = novaFx.x;
        const cy = novaFx.y;
        if (age < 1400) {
          const t = Math.min(1, age / 1400);
          /** 舞台を静かに沈めて中心へ目を集める */
          ctx.save();
          ctx.fillStyle = `rgba(8, 6, 26, ${0.55 * Math.min(1, age / 600)})`;
          ctx.fillRect(0, 0, width, height);
          ctx.restore();
          /** 星屑が渦を描きながら中心へ吸い込まれる */
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          for (const d of novaFx.dust) {
            const dt2 = Math.max(0, (t - d.delay) / (1 - d.delay));
            if (dt2 <= 0) continue;
            const e = 1 - Math.pow(1 - dt2, 2);
            const rad = maxR * d.rad0 * (1 - e) + 18;
            const ang = d.ang + d.spin * dt2 * 2.2;
            const x = cx + Math.cos(ang) * rad;
            const y = cy + Math.sin(ang) * rad * 0.92;
            const col = d.hue < 0.45 ? '255, 224, 130' : d.hue < 0.8 ? '255, 255, 255' : '178, 150, 255';
            ctx.fillStyle = `rgba(${col}, ${0.85 * (1 - dt2 * 0.55)})`;
            ctx.beginPath();
            ctx.arc(x, y, d.size * (1 + dt2), 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
          /** 魔法陣（逆回転する二重リング） */
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const ra = 0.35 + 0.65 * t;
          for (const ring of [
            { r: maxR * 0.26, dash: [10, 14], w: 2, col: 'rgba(255, 214, 110, 0.8)', sp: 0.9 },
            { r: maxR * 0.19, dash: [4, 10], w: 1.5, col: 'rgba(178, 150, 255, 0.75)', sp: -1.4 },
          ]) {
            ctx.save();
            ctx.translate(cx, cy);
            ctx.rotate((age / 1000) * ring.sp);
            ctx.globalAlpha = ra * (0.55 + 0.45 * Math.sin(age / 130));
            ctx.setLineDash(ring.dash);
            ctx.lineWidth = ring.w;
            ctx.strokeStyle = ring.col;
            ctx.beginPath();
            ctx.arc(0, 0, ring.r, 0, Math.PI * 2);
            ctx.stroke();
            ctx.restore();
          }
          ctx.restore();
          /** 中心の輝きがチャージアップしていく */
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          const chg = 0.35 + 0.65 * Math.pow(t, 2.2);
          const glowR = maxR * (0.12 + 0.1 * t);
          const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, glowR);
          g.addColorStop(0, `rgba(255, 250, 230, ${0.85 * chg})`);
          g.addColorStop(0.4, `rgba(255, 214, 110, ${0.55 * chg})`);
          g.addColorStop(1, 'rgba(255, 214, 110, 0)');
          ctx.fillStyle = g;
          ctx.beginPath();
          ctx.arc(cx, cy, glowR, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
          /** 金ピカ卵が寄り添って合体していく */
          const r = run.chain[run.chain.length - 1].radius;
          const dx = r * (1 - t) * 0.9;
          const pul = 1 + 0.06 * Math.sin(age / 55);
          for (const side of [-1, 1]) {
            ctx.save();
            ctx.translate(cx + side * dx, cy);
            drawItem(ctx, { level: run.chain.length - 1, r: r * pul, x: 0, y: 0 });
            ctx.restore();
          }
          ctx.save();
          ctx.globalAlpha = 0.45 * t;
          ctx.fillStyle = 'rgba(255, 214, 110, 0.7)';
          ctx.beginPath();
          ctx.arc(cx, cy, r * (1.15 + t * 0.9), 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        } else {
          const bage = age - 1400;
          const bt = Math.min(1, bage / 900);
          const st2 = Math.min(1, bage / 1600);
          const se = 1 - Math.pow(1 - st2, 2);
          /** 爆散する星屑と光の柱（ブームの瞬間に生成） */
          if (!novaFx.sparks) {
            novaFx.sparks = makeNovaDust(72).map((d) => ({ ang: d.ang, sp: 0.35 + Math.random() * 0.75, size: 1.5 + Math.random() * 3, hue: d.hue, wob: Math.random() * Math.PI * 2 }));
            novaFx.rays = Array.from({ length: 12 }, () => ({ ang: Math.random() * Math.PI * 2, len: 0.5 + Math.random() * 0.6, rot: (Math.random() < 0.5 ? -1 : 1) * (0.2 + Math.random() * 0.4) }));
          }
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          /** 残光: 中心のコアがふくらんで消える */
          const coreR = maxR * 0.3 * (0.3 + bt);
          const g2 = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
          g2.addColorStop(0, `rgba(255, 252, 240, ${0.9 * (1 - st2)})`);
          g2.addColorStop(0.35, `rgba(255, 214, 110, ${0.6 * (1 - st2)})`);
          g2.addColorStop(1, 'rgba(255, 214, 110, 0)');
          ctx.fillStyle = g2;
          ctx.beginPath();
          ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
          ctx.fill();
          /** 光の柱（放射状にゆっくり回りながら消える） */
          if (bage < 850) {
            const ra2 = 1 - bage / 850;
            for (const ray of novaFx.rays) {
              const ang = ray.ang + ray.rot * (bage / 1000);
              const len = maxR * ray.len * Math.min(1, bage / 260);
              ctx.save();
              ctx.translate(cx, cy);
              ctx.rotate(ang);
              const grd = ctx.createLinearGradient(0, 0, len, 0);
              grd.addColorStop(0, `rgba(255, 240, 200, ${0.5 * ra2})`);
              grd.addColorStop(1, 'rgba(255, 240, 200, 0)');
              ctx.fillStyle = grd;
              ctx.beginPath();
              ctx.moveTo(0, -3);
              ctx.lineTo(len, -1.2);
              ctx.lineTo(len, 1.2);
              ctx.lineTo(0, 3);
              ctx.closePath();
              ctx.fill();
              ctx.restore();
            }
          }
          /** 衝撃波リング（白→金→紫→水色の4重・イーズ付き） */
          const rings = [
            { delay: 0, col: '255, 255, 255', w: 3 + 10 * (1 - bt), sp: 1.25 },
            { delay: 0.06, col: '255, 214, 110', w: 2 + 7 * (1 - bt), sp: 1.05 },
            { delay: 0.14, col: '178, 150, 255', w: 1.5 + 5 * (1 - bt), sp: 0.85 },
            { delay: 0.24, col: '140, 220, 255', w: 1 + 3 * (1 - bt), sp: 0.6 },
          ];
          for (const ring of rings) {
            const rt = bt - ring.delay;
            if (rt <= 0) continue;
            const re = 1 - Math.pow(1 - rt, 1.6);
            ctx.globalAlpha = Math.max(0, 0.9 * (1 - rt));
            ctx.lineWidth = ring.w;
            ctx.strokeStyle = `rgba(${ring.col}, 0.95)`;
            ctx.beginPath();
            ctx.arc(cx, cy, re * maxR * 1.15, 0, Math.PI * 2);
            ctx.stroke();
          }
          /** 星屑の飛散（ゆらぎをまといながら放物線気味に飛ぶ） */
          for (const sp of novaFx.sparks) {
            const fade = Math.max(0, 1 - st2 * 1.15);
            if (fade <= 0) continue;
            const wob = Math.sin(sp.wob + bage / 220) * 0.14;
            const ang = sp.ang + wob;
            const dist = se * maxR * 0.9 * sp.sp + 14;
            const x = cx + Math.cos(ang) * dist;
            const y = cy + Math.sin(ang) * dist * 0.92 - se * se * 60;
            const col = sp.hue < 0.4 ? '255, 224, 130' : sp.hue < 0.72 ? '255, 255, 255' : sp.hue < 0.88 ? '178, 150, 255' : '140, 220, 255';
            ctx.fillStyle = `rgba(${col}, ${0.9 * fade})`;
            ctx.beginPath();
            ctx.arc(x, y, Math.max(0.5, sp.size * (1 - st2 * 0.5)), 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();
          /** v80: ボーナス得点のカウントアップ表示（卵が弾けるたびに数字がぷるんと跳ねながら増える） */
          if (novaFx.shown > 0) {
            let cfade = Math.min(1, bage / 300);
            if (novaFx.zen) {
              const left = novaFx.zenAt + 2000 - Date.now();
              if (left < 400) cfade = Math.max(0, left / 400);
            }
            const ct = Date.now() - (novaFx.shownTick ?? novaFx.t0);
            const csc = 1 + 0.16 * Math.max(0, 1 - ct / 170);
            ctx.save();
            ctx.globalAlpha = cfade;
            ctx.translate(width / 2, height * 0.54);
            ctx.scale(csc, csc);
            ctx.textAlign = 'center';
            ctx.shadowColor = 'rgba(255, 190, 80, 0.95)';
            ctx.shadowBlur = 18;
            ctx.fillStyle = 'rgba(255, 244, 200, 0.95)';
            ctx.font = 'bold 17px sans-serif';
            ctx.fillText('ボーナス', 0, -34);
            const cgrad = ctx.createLinearGradient(0, -26, 0, 20);
            cgrad.addColorStop(0, 'rgba(255, 250, 220, 1)');
            cgrad.addColorStop(1, 'rgba(255, 170, 40, 1)');
            ctx.fillStyle = cgrad;
            ctx.font = 'bold 46px sans-serif';
            ctx.strokeStyle = 'rgba(120, 60, 10, 0.9)';
            ctx.lineWidth = 5;
            ctx.strokeText(`+${novaFx.shown}`, 0, 12);
            ctx.fillText(`+${novaFx.shown}`, 0, 12);
            ctx.restore();
          }
        }
        if (novaFx.zen && Date.now() - novaFx.zenAt < 2000) {
          const zt = Date.now() - novaFx.zenAt;
          const a = zt < 1600 ? 1 : Math.max(0, (2000 - zt) / 400);
          const sc = zt < 220 ? 0.5 + 0.5 * (zt / 220) : 1;
          ctx.save();
          ctx.globalAlpha = a;
          ctx.translate(width / 2, height * 0.4);
          ctx.scale(sc, sc);
          ctx.shadowColor = 'rgba(255, 190, 80, 0.9)';
          ctx.shadowBlur = 22;
          ctx.textAlign = 'center';
          const grad = ctx.createLinearGradient(0, -24, 0, 8);
          grad.addColorStop(0, 'rgba(255, 244, 200, 1)');
          grad.addColorStop(1, 'rgba(255, 160, 40, 1)');
          ctx.fillStyle = grad;
          ctx.font = 'bold 40px sans-serif';
          ctx.strokeStyle = 'rgba(120, 60, 10, 0.9)';
          ctx.lineWidth = 4;
          ctx.strokeText('全消し！', 0, 0);
          ctx.fillText('全消し！', 0, 0);
          ctx.shadowBlur = 0;
          /** v80: ボーナス得点は中央のカウントアップ表示に一本化 */
          ctx.restore();
        }
      }
      if (hatchFx) {
        /** v69: 誕生演出（卵から飛び出す→跳ねてハート→トレイへジャンプして追加） */
        const FLY_START = 1300;
        const FLY_END = 1850;
        const age = Date.now() - hatchFx.t0;
        if (age > FLY_END + 60) {
          hatchFx = null;
        } else {
          const y0 = Math.max(mergeConfig.overflowY - 26, hatchFx.y - 30);
          let px = Math.min(width - 30, Math.max(30, hatchFx.x));
          let py = y0;
          let s2 = 60;
          if (age < 450) {
            /** v65: 出た直後にふわっと浮き上がる */
            const t = Math.min(1, age / 450);
            py = hatchFx.y - 30 * t;
            s2 = 60 * (0.4 + 0.6 * t);
          } else if (age < FLY_START) {
            /** v69: その場でうれしそうに跳ねる */
            py = y0 - 26 * Math.abs(Math.sin((age - 450) / 150));
          } else {
            /** v69: 放物線を描いて上のメニュー（ペットトレイ）へジャンプ */
            const t = Math.min(1, (age - FLY_START) / (FLY_END - FLY_START));
            const e = t * t * (3 - 2 * t);
            const cx2 = (px + hatchFx.tx) / 2;
            const cy2 = Math.min(y0, hatchFx.ty) - 90;
            px = (1 - e) * (1 - e) * px + 2 * (1 - e) * e * cx2 + e * e * hatchFx.tx;
            py = (1 - e) * (1 - e) * y0 + 2 * (1 - e) * e * cy2 + e * e * hatchFx.ty;
            s2 = 60 * (1 - 0.45 * e);
          }
          ctx.save();
          ctx.globalAlpha = age > FLY_END - 120 ? Math.max(0, (FLY_END + 60 - age) / 180) : 1;
          ctx.translate(px, py);
          const sprite = mergeSpriteCanvas(hatchFx.pet.id);
          if (sprite) {
            ctx.drawImage(sprite, -s2 / 2, -s2 / 2, s2, s2);
          } else {
            drawPetSprite(ctx, hatchFx.pet.id, s2 / 2);
          }
          if (age < FLY_START) {
            /** v65: ペットのまわりをくるくるまわるキラ星 */
            ctx.fillStyle = 'rgba(255, 214, 110, 0.95)';
            for (let si = 0; si < 5; si += 1) {
              const ang = age / 260 + (si / 5) * Math.PI * 2;
              drawSpark(ctx, Math.cos(ang) * s2 * 0.75, Math.sin(ang) * s2 * 0.75, 6);
            }
            ctx.fillStyle = 'rgba(90,60,40,0.95)';
            ctx.font = 'bold 16px sans-serif';
            ctx.textAlign = 'center';
            ctx.fillText('うまれたよ！', 0, -s2 - 10);
          }
          ctx.restore();
        }
      }
      for (const orb of absorbFx) {
        /** v73: 白い光がペットに吸い込まれるアニメ（光る→飛んでいく） */
        const age = Date.now() - orb.t0;
        if (age < 0) continue;
        const t = Math.min(1, age / 700);
        if (t >= 1) continue;
        ctx.save();
        if (t < 0.35) {
          const g = t / 0.35;
          ctx.globalAlpha = 0.85;
          ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
          ctx.beginPath();
          ctx.arc(orb.x, orb.y, orb.r * (1 + 0.25 * g), 0, Math.PI * 2);
          ctx.fill();
        } else {
          const ft = (t - 0.35) / 0.65;
          const e = ft * ft;
          const x = orb.x + (orb.tx - orb.x) * e;
          const y = orb.y + (orb.ty - orb.y) * e;
          ctx.globalAlpha = 0.9 * (1 - ft * 0.6);
          ctx.fillStyle = 'rgba(255, 255, 255, 0.85)';
          ctx.beginPath();
          ctx.arc(x, y, orb.r * (1 - 0.8 * ft), 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      if (petAct) {
        let py = petAct.y;
        if (petAct.phase === 'cheer') {
          py -= Math.abs(Math.sin((Date.now() - petAct.t0) * 0.012)) * 9;
        }
        const sprite = mergeSpriteCanvas(petAct.pet.id);
        ctx.save();
        if (petAct.phase === 'fall') {
          ctx.globalAlpha = 0.45 + 0.55 * Math.min(1, (Date.now() - petAct.t0) / 650);
        }
        if (sprite) {
          ctx.drawImage(sprite, petAct.x - 26, py - 26, 52, 52);
        } else {
          drawPetSprite(ctx, petAct.pet.id, 26);
        }
        ctx.restore();
      }
      for (const heart of heartsFx) {
        const age = Date.now() - heart.t0;
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - age / 900);
        ctx.fillStyle = 'rgba(255, 120, 150, 0.85)';
        drawHeart(ctx, heart.x, heart.y - age * 0.05, 11);
        ctx.restore();
      }
      for (const fx of fxs) {
        const age = Date.now() - fx.t0;
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - age / 1100);
        ctx.strokeStyle = 'rgba(255, 140, 150, 0.9)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 12 + age * 0.12, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(255, 200, 90, 0.8)';
        ctx.beginPath();
        ctx.arc(fx.x, fx.y, 4 + age * 0.06, 0, Math.PI * 2);
        ctx.stroke();
        ctx.fillStyle = 'rgba(255, 200, 90, 0.9)';
        drawSpark(ctx, fx.x, fx.y, Math.max(3, 16 * (1 - age / 1100)));
        if (fx.text) {
          ctx.fillStyle = 'rgba(90, 60, 40, 0.95)';
          ctx.font = 'bold 15px sans-serif';
          ctx.textAlign = 'center';
          ctx.fillText(fx.text, Math.min(width - 70, Math.max(70, fx.x)), Math.max(70, fx.y - 46 - age * 0.02));
        }
        ctx.restore();
      }
      if (run && !run.over) {
        /** つぎに落ちるたまご（あふれ線などより前=全面に見えるよう最後に描く） */
        const nl = run.nextLevel;
        const nr = config.chain[nl].radius;
        const k = Math.min(46 / (nr * 2.3), 46 / (nr * 2.3));
        ctx.save();
        ctx.globalAlpha = 0.98;
        ctx.translate(26, 48);
        ctx.scale(k, k);
        drawItem(ctx, { level: nl, r: nr, x: 0, y: 0 });
        ctx.restore();
      }
      /** v65: 金色の紙吹雪バースト（ペット誕生・キンキラ誕生） */
      for (let bi = bursts.length - 1; bi >= 0; bi -= 1) {
        const burst = bursts[bi];
        const age = Date.now() - burst.t0;
        if (age > 1300) {
          bursts.splice(bi, 1);
          continue;
        }
        ctx.save();
        ctx.globalAlpha = Math.max(0, 1 - age / 1300);
        ctx.strokeStyle = 'rgba(255, 200, 60, 0.9)';
        ctx.lineWidth = 4;
        ctx.beginPath();
        ctx.arc(burst.x, burst.y, 10 + age * 0.22, 0, Math.PI * 2);
        ctx.stroke();
        for (let pi = 0; pi < 12; pi += 1) {
          const ang = (pi / 12) * Math.PI * 2 + bi * 0.7;
          const dist = age * 0.13;
          ctx.fillStyle = pi % 3 === 0 ? 'rgba(255,255,255,0.95)' : pi % 3 === 1 ? 'rgba(255, 214, 110, 0.95)' : 'rgba(255, 150, 170, 0.9)';
          drawSpark(ctx, burst.x + Math.cos(ang) * dist, burst.y + Math.sin(ang) * dist - age * 0.02, Math.max(2, 7 * (1 - age / 1300)));
        }
        ctx.restore();
      }
      if (flash) {
        const age = Date.now() - flash.t0;
        if (age > 450) {
          flash = null;
        } else {
          ctx.save();
          ctx.globalAlpha = 0.35 * (1 - age / 450);
          ctx.fillStyle = '#ffe9a8';
          ctx.fillRect(0, 0, width, height);
          ctx.restore();
        }
      }
    }

    function aimFromEvent(event) {
      const rect = canvas.getBoundingClientRect();
      return Math.min(width - 1, Math.max(0, event.clientX - rect.left));
    }

    field.addEventListener('pointerdown', (event) => {
      if (locked || !run || run.over) return;
      event.preventDefault();
      aim = { x: aimFromEvent(event) };
      try {
        field.setPointerCapture?.(event.pointerId);
      } catch {
        /* すでに離れている */
      }
    });
    field.addEventListener('pointermove', (event) => {
      if (!aim || locked || !run || run.over) return;
      aim.x = aimFromEvent(event);
    });
    field.addEventListener('pointerup', (event) => {
      if (!aim || locked || !run || run.over) {
        aim = null;
        return;
      }
      const x = aimFromEvent(event);
      aim = null;
      if (dropMergeItem(run, x, Date.now())) playSe('mergeDrop');
    });
    field.addEventListener('pointercancel', () => {
      aim = null;
    });
    /** v63: 長押しでiOSの文字選択メニュー（コピー・調べる等）を出さない */
    field.addEventListener('contextmenu', (event) => event.preventDefault());
    field.addEventListener('selectstart', (event) => event.preventDefault());
    /** v64: 押した瞬間の拡大鏡・選択ハイライトを消す（プレイ面のみ・ボタン類は影響なし） */
    canvas.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false });

    let hatchFx = null;
    let novaFx = null; /** v72: 超新星演出（キンキラ卵同士の合体消滅） */
    let absorbFx = []; /** v73: ペット吸収の光アニメ */

    /** v72: ペット誕生の孵化演出を開始（通常合体・超新星のあとの両方から呼ぶ） */
    function launchHatch(pet, x, y) {
      let tx = width / 2;
      let ty = 26;
      try {
        const rect = canvas.getBoundingClientRect();
        const trayRect = petTray.getBoundingClientRect();
        const scale = width / Math.max(1, rect.width);
        tx = Math.min(width - 30, Math.max(30, (trayRect.left + trayRect.width / 2 - rect.left) * scale));
        ty = Math.max(26, Math.min(height - 40, (trayRect.top + trayRect.height / 2 - rect.top) * scale));
      } catch { /* jsdom等では canvas の実寸が出ないので中央上端に飛ぶ */ }
      hatchFx = { x, y, pet, t0: Date.now(), tx, ty, added: false };
      playSe('hatch');
      bursts.push({ x, y, t0: Date.now() }); /** v65: 誕生の紙吹雪 */
      flash = { t0: Date.now() }; /** v65: 画面フラッシュ */
    }
    /** v77: 超新星の星屑（集結・爆散の両方で使う生成器） */
    function makeNovaDust(count) {
      const arr = [];
      for (let i = 0; i < count; i += 1) {
        arr.push({
          ang: Math.random() * Math.PI * 2,
          rad0: 0.55 + Math.random() * 0.55,
          spin: (Math.random() < 0.5 ? -1 : 1) * (0.6 + Math.random() * 1.4),
          size: 1.5 + Math.random() * 2.5,
          hue: Math.random(),
          delay: Math.random() * 0.35,
        });
      }
      return arr;
    }
    let petAct = null;
    let flash = null; /** v65: ペット誕生・キンキラ誕生の画面フラッシュ */
    const heartsFx = [];
    const fxs = [];
    const bursts = []; /** v65: 金色の紙吹雪バースト */

    /** お助けのターゲット（merge.js の useMergePet と同じ選び方で狙いを決める）。引数はお助け種別 */
    function pickPetTarget(help) {
      const alive = run ? run.items.filter((item) => !item.vanished) : [];
      if (!alive.length) return null;
      if (help === 'grow') {
        let target = null;
        for (const item of alive) {
          if (item.level >= config.chain.length - 1) continue;
          if (!target || item.level < target.level || (item.level === target.level && item.y > target.y)) target = item;
        }
        return target;
      }
      if (help === 'pop') {
        const sorted = [...alive].sort((a, b) => (a.level - b.level) || (b.y - a.y));
        return sorted[0] ?? null;
      }
      if (help === 'sweep') {
        /** v75: sweepは merge.js の sweepTargets と同じ選び方で狙いを決める（v74までタップが無反応だった不具合を修正） */
        const pick = sweepTargets(run);
        return pick && pick.items.length >= 2 ? pick.items[0] : null;
      }
      return null;
    }

    function addPetButton(pet) {
      const icon = el('canvas', { width: '96', height: '96' });
      const iconSprite = mergeSpriteCanvas(pet.id);
      if (iconSprite) {
        icon.getContext('2d').drawImage(iconSprite, 8, 8, 80, 80);
      } else {
        drawPetSprite(icon.getContext('2d'), pet.id, 40);
      }
      const helpMeta = MERGE_HELP[pet.help] ?? null;
      const petName = mergeSpecies(pet.id)?.name ?? 'ペット';
      const button = el('button', {
        class: 'arcade__merge-pet',
        'aria-label': `ペットの${petName}：${helpMeta?.text ?? 'おてつだい'}`,
        title: `${petName}：${helpMeta?.text ?? 'おてつだい'}`,
      }, [icon]);
      button.addEventListener('click', guarded(() => {
        if (!run || run.over || petAct) return;
        const target = pickPetTarget(pet.help);
        if (pet.help !== 'stir' && !target) return;
        button.remove();
        petAct = {
          pet,
          phase: 'fall',
          t0: Date.now(),
          x: target ? target.x : width / 2,
          y: -40,
          ty: target ? Math.min(height - 30, target.y) : height - 46,
        };
        /** v81: お助け開始から演出が終わるまでの約4.5秒だけゲームオーバーを止める（延命しすぎを防ぐ調整） */
        run.overIgnoreUntil = Math.max(run.overIgnoreUntil ?? 0, Date.now() + 4500);
        playSe('mergeDrop');
      }));
      button.classList.add('arcade__merge-pet--new'); /** v69: トレイ到着のポップ表示 */
      petTray.appendChild(button);
      return button;
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      stop();
      const score = run.score;
      /** v66: このプレイ開始時の自己ベストを結果確定の前に取る（更新判定に使う） */
      const bestBefore = await childStore.getCoins()
        .then((snap) => Math.max(0, Math.round(Number(snap?.games?.bestByGame?.merge) || 0)))
        .catch(() => 0);
      const isNewBest = score > bestBefore;
      const result = await childStore.finishGame({ gameId: 'merge', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'merge',
        score,
        scoreText: `${score}てん`,
        result,
        best: Math.max(bestBefore, score),
        isNewBest,
        bigScore: true,
        finale: isNewBest
          ? ({ prizeFanfare }) => { if (!prizeFanfare) playSe('fanfare'); }
          : finaleFor({ fanfareAt: 60, stageAt: 150 }),
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    function tick() {
      if (!run) return;
      if (run.over) {
        draw();
        void finish();
        return;
      }
      const now = Date.now();
      let dt = Math.min(64, (now - last) || 16);
      last = now;
      if (novaFx && !novaFx.boom) dt *= 0.22; /** v72: 合体の瞬間はスローモーション */
      stepMergeRun(run, dt, now);
      const events = run.events.splice(0);
      const hasNova = events.some((e) => e.type === 'nova');
      /** v76: novaをループの前に先に処理する。v72では同じフレームのbigmerge処理時にnovaFxがまだnullのまま
       *  novaFx.pet を代入して例外が起き、超新星演出の開始処理が丸ごとスキップされていた */
      const novaEvent = events.find((e) => e.type === 'nova');
      if (novaEvent) {
        novaFx = { t0: Date.now(), x: novaEvent.x, y: novaEvent.y, pet: null, boom: false, zen: false, gained: 0, shown: 0, dust: makeNovaDust(46), sparks: null, rays: null };
        locked = true;
        run.warnSince = null;
        playSe('mergeBig');
      }
      for (const event of events) {
        if (event.type === 'merge') playSe('mergePop', event.level);
        else if (event.type === 'kira') { /** v65: キンキラたまご誕生の大演出 */
          playSe('mergeBig');
          bursts.push({ x: event.x, y: event.y, t0: Date.now() });
          fxs.push({ x: event.x, y: event.y, t0: Date.now(), text: 'キンキラたまご！' });
          flash = { t0: Date.now() };
        }
        else if (event.type === 'bigmerge') {
          playSe('mergeBig');
          if (event.pet) {
            if (novaFx) {
              /** v72/v76: 超新星演出のあとでペットをうませるため、いまは取っておく */
              novaFx.pet = event.pet;
            } else {
              launchHatch(event.pet, event.x, event.y);
            }
          }
        }
        else if (event.type === 'nova') {
          /** v76: novaはループ前で先に処理済み */
        }
        else if (event.type === 'over') playSe('mergeOver');
      }
      if (novaFx) {
        /** v72: 超新星の進行（集結→爆発→全消し→ペット誕生） */
        const age = Date.now() - novaFx.t0;
        if (!novaFx.boom && age >= 1400) {
          novaFx.boom = true;
          flash = { t0: Date.now() };
          bursts.push({ x: novaFx.x, y: novaFx.y, t0: Date.now() });
          playSe('hatch');
          const alive = run.items.filter((item) => !item.vanished);
          alive.sort((a, b) => Math.hypot(a.x - novaFx.x, a.y - novaFx.y) - Math.hypot(b.x - novaFx.x, b.y - novaFx.y));
          alive.forEach((item, i) => { item.popAt = novaFx.t0 + 1450 + i * 45; });
        }
        if (novaFx.boom) {
          for (const item of run.items) {
            if (item.vanished || !item.popAt || Date.now() < item.popAt) continue;
            item.vanished = true;
            run.score += run.chain[item.level].score;
            novaFx.gained += run.chain[item.level].score;
            bursts.push({ x: item.x, y: item.y, t0: Date.now() });
            playSe('mergePop', item.level);
          }
          if (!novaFx.zen && run.items.every((item) => item.vanished)) {
            novaFx.zen = true;
            novaFx.zenAt = Date.now();
            run.score += 300; /** v72: 全消しボーナス */
            novaFx.gained += 300;
            playSe('stage');
          }
          const nextShown = Math.min(novaFx.gained, novaFx.shown + Math.max(1, Math.ceil((novaFx.gained - novaFx.shown) * 0.14)));
          if (nextShown !== novaFx.shown) {
            /** v80: 数字が動いた瞬間を覚えて、カウントアップのぷるぷる演出に使う */
            novaFx.shown = nextShown;
            novaFx.shownTick = Date.now();
          }
        }
        const zenDone = novaFx.zen && Date.now() - novaFx.zenAt >= 2300;
        if (zenDone || age >= 9000) {
          if (novaFx.pet) launchHatch(novaFx.pet, novaFx.x, novaFx.y - 20);
          locked = false;
          novaFx = null;
        }
      }
      if (hatchFx) {
        /** v69: 跳ねている間はハートをふわふわ出す。飛びきったらトレイに追加 */
        const age3 = Date.now() - hatchFx.t0;
        if (!hatchFx.added && age3 >= 1850) {
          hatchFx.added = true;
          addPetButton(hatchFx.pet);
          playSe('care');
        }
        if (age3 > 500 && age3 < 1300 && (!hatchFx.lastHeart || Date.now() - hatchFx.lastHeart > 170)) {
          hatchFx.lastHeart = Date.now();
          heartsFx.push({ x: hatchFx.x + (Math.random() - 0.5) * 40, y: hatchFx.y - 46, t0: Date.now() });
        }
      }
      if (petAct) {
        const now2 = Date.now();
        if (petAct.phase === 'fall') {
          const t = Math.min(1, (now2 - petAct.t0) / 650);
          petAct.y = -40 + (petAct.ty + 40) * t * t;
          if (t >= 1) {
            petAct.phase = 'cheer';
            petAct.t0 = now2;
            playSe('care');
          }
        } else if (petAct.phase === 'cheer') {
          if (!petAct.lastHeart || now2 - petAct.lastHeart > 170) {
            petAct.lastHeart = now2;
            heartsFx.push({ x: petAct.x + (Math.random() - 0.5) * 30, y: petAct.y - 20, t0: now2 });
          }
          if (now2 - petAct.t0 > 1500) petAct.phase = 'apply';
        } else if (petAct.phase === 'apply') {
          const marks = [];
          if (petAct.pet.help === 'grow') {
            const target = pickPetTarget('grow');
            if (target) marks.push({ x: target.x, y: target.y });
          } else if (petAct.pet.help === 'pop') {
            const sorted = [...run.items.filter((item) => !item.vanished)].sort((a, b) => (a.level - b.level) || (b.y - a.y));
            for (const target of sorted.slice(0, 2)) marks.push({ x: target.x, y: target.y });
          } else if (petAct.pet.help === 'stir') {
            for (const target of run.items.filter((item) => !item.vanished).slice(0, 3)) {
              marks.push({ x: target.x, y: target.y });
            }
          }
          const kinds = useMergePet(run, petAct.pet.help, now2);
          if (kinds.length) {
            for (const kind of kinds) {
              const meta = MERGE_HELP[kind === 'erase' ? 'pop' : kind];
              if (meta) playSe(meta.se);
            }
            const kind = kinds[0];
            const label = kind === 'grow' ? 'おおきくなった！' : kind === 'erase' ? 'けしたよ！' : kind === 'sweep' ? 'いっきに あわせたよ！' : 'かき混ぜたよ！';
            if (kind === 'sweep') {
              /** v73: 消えた卵の位置から白い光がペットに吸い込まれる */
              const sweep = run.lastSweep;
              if (sweep) {
                sweep.absorbed.forEach((spot, i) => {
                  absorbFx.push({ x: spot.x, y: spot.y, r: spot.r, t0: now2 + 220 + i * 26, tx: petAct.x, ty: petAct.y });
                });
              }
              fxs.push({ x: petAct.x, y: petAct.y - 30, t0: now2, text: label });
            } else if (kind === 'grow' || kind === 'erase') {
              for (const mark of marks) fxs.push({ x: mark.x, y: mark.y, t0: now2, text: '' });
              if (marks.length) fxs.push({ x: marks[0].x, y: marks[0].y - 30, t0: now2, text: label });
            } else {
              fxs.push({ x: petAct.x, y: petAct.y - 30, t0: now2, text: label });
            }
          }
          petAct = null;
        }
      }
      while (fxs.length && Date.now() - fxs[0].t0 > 1100) fxs.shift();
      while (absorbFx.length && Date.now() - absorbFx[0].t0 > 750) absorbFx.shift();
      while (heartsFx.length && Date.now() - heartsFx[0].t0 > 900) heartsFx.shift();
      if (!bestBeaten && bestScore > 0 && run.score > bestScore) { /** v66: プレイ中に自己ベストを超えたら画面内でお知らせ */
        bestBeaten = true;
        fxs.push({ x: width / 2, y: height * 0.35, t0: Date.now(), text: 'さいこう記録！' });
        flash = { t0: Date.now() };
        playSe('stage');
      }
      scoreLabel.textContent = `${run.score}てん ／ さいこう ${Math.max(bestScore, run.score)}てん`;
      field.dataset.score = String(run.score);
      field.dataset.items = String(run.items.length);
      field.dataset.over = run.over ? 'true' : 'false';
      draw();
      if (run.over) void finish();
    }

    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        setupCanvas();
        run = createMergeRun({ config: mergeConfig, width, height, rng, now: Date.now() });
        last = Date.now();
        timer = window.setInterval(tick, 33);
      },
    });
  }

  play();
  return sheet;
}

/* ------------------------------------------------------------ ばいばいクイズ */

/**
 * ばいばいクイズ（v91・2のべき乗クイズ）。1+1、2+2、4+4…と問いがどんどん ばいになる。
 * - 3択で正解すると、その瞬間に 画面のペットがぜんぶ 2ばい に分裂する（種はランダム）
 * - 1問あたり questionMs の制限時間。まちがえ・時間切りで ハートを1つなくす（hearts 個でおわり）
 * - 問題・得点は js/game/double.js（純ロジック）。効果音は sound.js（音源ファイル0・SEのみ）
  * - ペットは全びき描く（v92）: fullSizePets までは 1匹ずつはっきり・それ以上は こんで
  *   小さく。焼いたペットは静的レイヤー1回の drawImage で見せる（maxRenderPets は安全弁）
 * - ✕で中断しても その時点のスコアを正式に確定する（v89のつみつみと同じ二重確定ガード付き）
 */

export async function openDoubleGame({ onChanged = null, onClose = null, onQuitAll = null, rng = Math.random, lotteryChance } = {}) {
  const config = GAME_CONFIG.double;
  const view = el('div', { class: 'double' });
  let timer = null;
  let countdown = null;
  let playTimers = new Set();
  let rafId = 0;
  let playing = false;
  let commitActiveRun = () => {};

  const stop = () => {
    if (timer !== null) window.clearInterval(timer);
    timer = null;
    for (const id of playTimers) window.clearTimeout(id);
    playTimers.clear();
  };

  const later = (fn, ms) => {
    const id = window.setTimeout(() => {
      playTimers.delete(id);
      fn();
    }, ms);
    playTimers.add(id);
    return id;
  };

  const sheet = openGameSheet({
    title: 'ばいばい クイズ',
    description: 'こたえを えらんで ペットを どんどん ふやそう。',
    content: view,
    confirmClose: () => playing,
    onClose: () => {
      commitActiveRun();
      stop();
      countdown?.cancel();
      countdown = null;
      cancelAnimationFrame(rafId);
      onClose?.();
    },
  });

  /* v117: 世界変化（1兆=おうごん / 1京=てんくう / 1垓=オーロラ / 1極=うちゅう / 1不可思議=いじげん / 1無量大数=そうせ）。
     背景画像は シート（モーダル内部全体）に敷く。openSheet は同期的に DOM を組むので ここで取れる。
     2枚の層でクロスフェードし、切替の瞬間だけ 世界ごとの演出レイヤーが ぱっと 上に出る（操作は妨げない） */
  const worldPanel = view.closest('.sheet');
  const worldBack = el('div', { class: 'double__world-bg', 'aria-hidden': 'true' });
  const worldFront = el('div', { class: 'double__world-bg', 'aria-hidden': 'true' });
  const worldScrim = el('div', { class: 'double__world-scrim', 'aria-hidden': 'true' });
  const worldFx = el('div', { class: 'double__world-fx', 'aria-hidden': 'true' });
  let worldFrontNode = worldFront;
  let worldBackNode = worldBack;
  if (worldPanel) worldPanel.prepend(worldBack, worldFront, worldScrim, worldFx);

  /** v113: 端末固有のエラーでシートが空のまま固まらないようにする。エラーは保護者に見える形で通知 */
  function play() {
    try {
      playInner();
    } catch (error) {
      console.error(error);
      toast(`ばいばいクイズでエラー: ${error?.message ?? error}`, { duration: 15000 });
      help.textContent = 'エラーが でたよ。もういちど あそぶをおしてください';
    }
  }

  function playInner() {
    stop();
    countdown?.cancel();
    countdown = null;
    cancelAnimationFrame(rafId);
    clear(view);
    view.classList.remove('game-result');

    const playId = newPlayId('double');
    let ended = false;
    playing = true;
    let locked = true;
    let run = null;
    let questionActive = false;
    /** v117: いま いる世界（-1 は どの世界にも届いていない＝現行背景のまま） */
    let worldIndex = -1;

    commitActiveRun = () => {
      if (ended || !run || !(run.score > 0)) return;
      void childStore.finishGame({ gameId: 'double', score: doubleScore(run), playId, rng, lotteryChance })
        .then((result) => onChanged?.(result?.room ?? null));
    };

    const petLabel = el('p', { class: 'arcade__stat', id: 'doublePets', text: '1びき' });
    const heartLabel = el('p', { class: 'double__hearts', id: 'doubleHearts', text: '' });
    const countLabel = el('p', { class: 'double__count', id: 'doubleCount', text: '' });
    const burst = el('p', { class: 'double__burst', text: '' });
    /** v103: 桁到達・しんきろく演出（ゲームは止めない） */
    const milestonePop = el('p', { class: 'double__milestone', text: '' });
    let claimedMilestones = [];
    let bestBaseline = 0;
    let recordChecked = false;
    let recordShown = false;

    function showMilestonePop(text, seName, big = false) {
      milestonePop.textContent = text;
      milestonePop.classList.toggle('is-big', Boolean(big));
      milestonePop.classList.remove('is-pop');
      void milestonePop.offsetWidth;
      milestonePop.classList.add('is-pop');
      if (seName) playSe(seName);
    }
    /** v117: ゲーム開始時は 現行背景に戻す（前のプレイの世界を引きずらない） */
    function resetWorld() {
      worldIndex = -1;
      if (!worldPanel) return;
      worldPanel.classList.remove('sheet--world');
      delete worldPanel.dataset.world;
      for (const node of [worldBack, worldFront]) {
        node.classList.remove('is-show');
        node.style.backgroundImage = '';
      }
      worldFrontNode = worldFront;
      worldBackNode = worldBack;
      worldFx.className = 'double__world-fx';
    }

    /** v117: 新しい世界へ入れかえる。2枚の背景をクロスフェード＋世界ごとの切替演出（ゲームは止めない） */
    function enterWorld(index) {
      const world = DOUBLE_WORLDS[index];
      if (!world || !worldPanel) return;
      worldPanel.classList.add('sheet--world');
      worldPanel.dataset.world = world.id;
      /* v120: 画像はJSに内蔵したデータURI（配信環境で画像ファイルが届かない問題の根本対策） */
      /* v124: 新しい画像は 隠れている層（worldBackNode）へ表示 → 見えている層（worldFrontNode）をフェードアウト。
         v122の「古い層の解放」は 変数入れ替えの直後の状態で判定するため 常に真になり、
         古い層ではなく **新しく見せた層** を約1.6秒後に消す逆バグだった（世界背景がすぐ消える不具合の根因）。
         修正: 入れ替え前に解放対象（いま見えていた層）を確定させておき、クロスフェード後にその層の画像だけ消す */
      const incoming = worldBackNode;
      const outgoing = worldFrontNode;
      const worldImage = WORLD_IMAGES[world.imageKey];
      if (worldImage) incoming.style.backgroundImage = `url("${worldImage}")`;
      incoming.classList.add('is-show');
      outgoing.classList.remove('is-show');
      worldFrontNode = incoming;
      worldBackNode = outgoing;
      /* v124: クロスフェード（1100ms）完了後に 本物の古い層の画像だけ解放（端末が重くならないように） */
      later(() => {
        if (!ended && worldBackNode === outgoing) outgoing.style.backgroundImage = '';
      }, 1600);
      if (!rm) {
        worldFx.className = 'double__world-fx';
        void worldFx.offsetWidth;
        worldFx.classList.add(`is-${world.id}`);
        /* 桁到達ポップ（「1兆びき たんじょう！」）の山を ひと呼吸 おいてから 世界のなまえを出す */
        later(() => {
          if (ended) return;
          worldPop.textContent = `せかいが ${world.name}に！`;
          worldPop.classList.remove('is-pop');
          void worldPop.offsetWidth;
          worldPop.classList.add('is-pop');
        }, 950);
      }
    }

    /** v114: v109で mount() に渡すだけ の宣言が抜けていた（ばいばいクイズが起動即落ちする根本原因）。 */
    const questionLabel = el('p', { class: 'double__question', id: 'doubleQuestion', text: '' });
    const canvas = el('canvas', { class: 'double__canvas' });
    const field = el('div', { class: 'double__field', id: 'doubleField' }, [canvas, countLabel, burst, milestonePop]);
    const timerBar = el('span', { class: 'double__timer-bar' });
    const timerWrap = el('div', { class: 'double__timer' }, [timerBar]);
    const choiceWrap = el('div', { class: 'double__choices', id: 'doubleChoices' });
    const help = el('p', { class: 'arcade__help muted small', id: 'doubleHelp', text: '' });
    /** v117: 「せかいが かわった！」のポップ（桁到達ポップとは別の要素。かけあわない） */
    const worldPop = el('p', { class: 'double__world-pop', text: '' });

    mount(view,
      el('div', { class: 'arcade__bar' }, [petLabel, heartLabel]),
      field,
      timerWrap,
      /** v109: 式はタイマーとボタンの間に大きく表示（ペットのラベルと重ならない） */
      questionLabel,
      choiceWrap,
      help,
      worldPop,
    );

    /* --- 画面（キャンバス）: ペットのふんいき・分裂・おいわい --- */

    const ctx = canvas.getContext('2d');
    const staticLayer = document.createElement('canvas');
    const sctx = staticLayer.getContext('2d');
    let baked = 0;
    const spriteCache = new Map();
    const pets = [];
    const parts = [];
    let width = 0;
    let height = 0;
    let splitting = false;
    const rm = reducedMotion();

    function spriteFor(species) {
      const cached = spriteCache.get(species.id);
      if (cached) return cached;
      const node = document.createElement('canvas');
      node.width = 144;
      node.height = 144;
      drawPet(node, species, { expression: 'happy', size: 72 });
      spriteCache.set(species.id, node);
      return node;
    }

    function setupCanvas() {
      const rect = field.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      width = Math.max(200, Math.round(rect.width));
      height = Math.max(160, Math.round(rect.height));
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      staticLayer.width = canvas.width;
      staticLayer.height = canvas.height;
      sctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      baked = 0;
    }

    /** しずかになったペットを静的レイヤーに焼く（毎フレームの drawImage を減らす・v92） */
    function bakeMore(target) {
      for (let index = baked; index < target && index < pets.length; index += 1) {
        const pet = pets[index];
        sctx.drawImage(pet.sprite, pet.tx - pet.size / 2, pet.ty - pet.size, pet.size, pet.size);
      }
      baked = Math.max(baked, Math.min(target, pets.length));
    }

    function homePosition() {
      const margin = config.petPx;
      return {
        x: margin + rng() * Math.max(1, width - margin * 2),
        y: margin + rng() * Math.max(1, height - margin * 2),
      };
    }

    function pickSpecies() {
      return SPECIES[Math.floor(rng() * SPECIES.length)] ?? SPECIES[0];
    }

    function addPet({ from = null, at = null, grow = false, size = null } = {}) {
      if (pets.length >= config.maxRenderPets) return;
      const home = at ?? homePosition();
      const count = pets.length + 1;
      const crowd = count <= config.fullSizePets
        ? 1
        : Math.max(config.petMinPx / config.petPx, Math.sqrt(config.fullSizePets / count));
      pets.push({
        sprite: spriteFor(pickSpecies()),
        x: from ? from.x : home.x,
        y: from ? from.y : home.y,
        tx: home.x,
        ty: home.y,
        size: size ?? config.petPx * crowd,
        phase: rng() * Math.PI * 2,
        speed: 0.7 + rng() * 0.9,
        born: grow && !rm ? performance.now() : 0,
        hopAt: 0,
      });
    }

    function addRing(x, y) {
      parts.push({ type: 'ring', x, y, t: 0, life: 0.4 });
    }

    function addConfetti(count) {
      const colors = ['#ff85a8', '#8fd0f4', '#ffd76e', '#a4e06e', '#b7a4ec'];
      const max = Math.min(count, 40);
      for (let index = 0; index < max; index += 1) {
        const angle = rng() * Math.PI * 2;
        const speed = 60 + rng() * 160;
        parts.push({
          type: 'dot',
          x: width / 2,
          y: height / 2,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed - 80,
          t: 0,
          life: 0.7 + rng() * 0.4,
          color: colors[index % colors.length],
        });
      }
    }

    /** v116: おいわいの画面フラッシュ（1万びき以降・全体を金色にぱっと照らす） */
    function addFlash() {
      parts.push({ type: 'flash', t: 0, life: 0.55 });
    }

    function updateHearts() {
      const hearts = run ? run.hearts : config.hearts;
      heartLabel.textContent = '❤️'.repeat(Math.max(0, hearts)) + '🤍'.repeat(Math.max(0, config.hearts - hearts));
    }

    function showBurst(text) {
      burst.textContent = text;
      if (rm) return;
      burst.classList.remove('is-pop');
      void burst.offsetWidth;
      burst.classList.add('is-pop');
    }

    /**
     * 正解演出: いるペットがぜんぶ ばい に分裂する（カンストなしの無限モード）。
     * - fullSizePets までは 1匹ずつぽんぽん（ランダムな場所へ・全員がぴょんと跳ねる）
     * - それ超は「だんかいモード」（v93）: 画面をまんべんなく埋めるます目をわり出して、
     *   全員を**同じ大きさ**で ならべ直す。中央に固まって余白が出ない・大きさ違いの
     *   重なり（下に大きいのが見える）もなくなる
     * - 音は ぽんぽん（最初の32ステップ・どんどん上がる）＋大群のふえかた（doubleSwarm）。
     *   おいわいは 4レベルごと
     */
    function splitAll() {
      const parents = pets.map((pet) => ({ x: pet.x, y: pet.y }));
      const budget = Math.max(0, config.maxRenderPets - pets.length);
      const spawnCount = Math.min(parents.length, budget);
      splitting = true;
      const nowMs = performance.now();
      const baseCount = pets.length;
      /** v116: 1万びき（2の14じょう）以降は 演出をグレードアップ */
      const big = run.level >= 14;
      const gridMode = baseCount + spawnCount > config.fullSizePets;
      let cells = null;
      let cellSize = config.petPx;
      if (gridMode) {
        /* だんかいモード: 全体の数から 画面を埋めるます目を作る（同じ大きさ・xyは軽くゆらす） */
        const total = baseCount + spawnCount;
        const cols = Math.max(1, Math.ceil(Math.sqrt((total * width) / Math.max(1, height))));
        const rows = Math.max(1, Math.ceil(total / cols));
        const cellW = width / cols;
        const cellH = height / rows;
        cellSize = Math.max(config.petMinPx, Math.min(config.petPx, Math.floor(Math.min(cellW, cellH) * 0.94)));
        cells = [];
        for (let row = 0; row < rows; row += 1) {
          for (let col = 0; col < cols; col += 1) {
            cells.push({
              x: Math.min(width - 3, Math.max(3, (col + 0.5) * cellW + (rng() - 0.5) * cellW * 0.5)),
              y: Math.min(height - 3, Math.max(cellSize + 2, (row + 0.5) * cellH + (rng() - 0.5) * cellH * 0.5)),
            });
          }
        }
        for (let i = cells.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rng() * (i + 1));
          const tmp = cells[i];
          cells[i] = cells[j];
          cells[j] = tmp;
        }
        /* いる子を ます目へ（同じ大きさ・すぐ焼く。あたらしい子は あとで grow しながら出る） */
        for (let index = 0; index < baseCount; index += 1) {
          const cell = cells[index];
          const pet = pets[index];
          pet.size = cellSize;
          pet.x = cell.x;
          pet.y = cell.y;
          pet.tx = cell.x;
          pet.ty = cell.y;
        }
        sctx.clearRect(0, 0, width, height);
        baked = 0;
        bakeMore(baseCount);
        /** v116: 中央から なみのように ぴょんぴょん ねじる（距離で発火をずらす） */
        if (big && !rm) {
          for (const pet of pets) {
            pet.hopAt = nowMs + Math.hypot(pet.x - width / 2, pet.y - height / 2) * 1.1;
          }
        }
      } else {
        for (const pet of pets) pet.hopAt = nowMs;
      }
      const steps = Math.max(1, Math.min(spawnCount, 96));
      const per = Math.ceil(spawnCount / steps);
      const stagger = Math.min(config.splitStaggerMs, Math.max(12, Math.round(1100 / steps)));
      for (let step = 0; step < steps; step += 1) {
        later(() => {
          if (ended) return;
          for (let k = 0; k < per; k += 1) {
            const i = step * per + k;
            if (i >= spawnCount) break;
            if (cells) {
              const cell = cells[baseCount + i];
              if (!cell) break;
              addPet({ at: { x: cell.x, y: cell.y }, grow: true, size: cellSize });
            } else {
              const src = parents[i % parents.length];
              addPet({ from: { x: src.x + (rng() - 0.5) * 24, y: src.y - 8 }, grow: true });
            }
          }
          if (step < 24 || (big && step < 48)) {
            const at = cells
              ? cells[(baseCount + step * per) % cells.length]
              : parents[step % parents.length];
            addRing(at.x, at.y);
          }
          if (step < 32) playSe('doublePop', step);
          if (step === 32 && spawnCount > 32) playSe('doubleSwarm');
        }, Math.round(step * stagger));
      }
      showBurst('ばい！');
      /** v116: 1万びき以降は ぱっと照らす＋おいわいを3波に */
      if (big && !rm) {
        addFlash();
        addConfetti(48);
        later(() => { if (!ended) { addConfetti(36); addFlash(); } }, Math.round(config.splitMs * 0.45));
        later(() => { if (!ended) addConfetti(36); }, Math.round(config.splitMs * 0.8));
      }
      if (run.level > 0 && run.level % 4 === 0) {
        playSe('mergeBig');
        if (!rm) addConfetti(36);
      }
      later(() => {
        if (pets.length > config.fullSizePets) bakeMore(Math.max(0, pets.length - 96));
        splitting = false;
      }, config.splitMs);
    }

    let lastTs = 0;
    function frame(ts) {
      rafId = requestAnimationFrame(frame);
      const dt = lastTs ? Math.min(0.033, (ts - lastTs) / 1000) : 0.016;
      lastTs = ts;
      const sec = ts / 1000;
      for (const pet of pets) {
        pet.x += (pet.tx - pet.x) * Math.min(1, dt * 2.2);
        pet.y += (pet.ty - pet.y) * Math.min(1, dt * 2.2);
      }
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        const part = parts[index];
        part.t += dt;
        if (part.type === 'dot') {
          part.vy += 320 * dt;
          part.x += part.vx * dt;
          part.y += part.vy * dt;
        }
        if (part.t >= part.life) parts.splice(index, 1);
      }
      if (questionActive && run && !ended && Date.now() > run.deadline) onTimeout();
      if (questionActive && run) {
        const remain = Math.max(0, (run.deadline - Date.now()) / config.questionMs);
        timerBar.style.transform = `scaleX(${remain.toFixed(4)})`;
        timerWrap.dataset.urgent = remain < 0.35 ? '1' : '0';
      }
      ctx.clearRect(0, 0, width, height);
      if (pets.length - baked > 160) bakeMore(pets.length - 96);
      if (baked > 0) {
        /* 焼いたペットは 1回の drawImage で見せる（静止画＋ふっと息づき・v92） */
        const breathe = 1 + Math.sin(sec * 2.2) * 0.006;
        const bw = width * breathe;
        const bh = height * breathe;
        ctx.drawImage(staticLayer, (width - bw) / 2, height - bh, bw, bh);
      }
      for (let index = baked; index < pets.length; index += 1) {
        const pet = pets[index];
        const bob = Math.sin(sec * pet.speed * 2.2 + pet.phase) * 2.5;
        let scale = 1;
        if (pet.born) {
          const growT = Math.min(1, (ts - pet.born) / 350);
          scale = 0.2 + 0.8 * (1 - Math.pow(1 - growT, 3)) + 0.25 * Math.sin(Math.min(1, growT) * Math.PI);
          if (growT >= 1) pet.born = 0;
        }
        let hop = 0;
        if (pet.hopAt) {
          const hopT = (ts - pet.hopAt) / 380;
          if (hopT >= 1) pet.hopAt = 0;
          else if (hopT >= 0) hop = 14 * Math.sin(hopT * Math.PI);
        }
        const drawSize = pet.size * scale;
        ctx.drawImage(pet.sprite, pet.x - drawSize / 2, pet.y - drawSize + bob - hop, drawSize, drawSize);
      }
      for (const part of parts) {
        const alpha = Math.max(0, 1 - part.t / part.life);
        if (part.type === 'flash') {
          const peak = Math.sin(Math.min(1, part.t / part.life) * Math.PI);
          ctx.fillStyle = `rgba(255, 224, 130, ${(peak * 0.28).toFixed(3)})`;
          ctx.fillRect(0, 0, width, height);
        } else if (part.type === 'ring') {
          ctx.beginPath();
          ctx.strokeStyle = `rgba(124, 92, 240, ${(alpha * 0.6).toFixed(3)})`;
          ctx.lineWidth = 3;
          ctx.arc(part.x, part.y, 8 + (part.t / part.life) * 26, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.fillStyle = part.color;
          ctx.globalAlpha = alpha;
          ctx.arc(part.x, part.y, 4, 0, Math.PI * 2);
          ctx.fill();
          ctx.globalAlpha = 1;
        }
      }
    }

    /* --- 問題と こたえ --- */

    let choiceNodes = [];

    function renderQuestion() {
      const question = run.question;
      /** v108: 式を「◯ ×2 =？」に簡略化して読みやすく */
      const questionText = `${formatGameCount(question.a)} ×2 = ？`;
      questionLabel.textContent = questionText;
      questionLabel.classList.toggle('is-long', questionText.length >= 14);
      run.deadline = Date.now() + config.questionMs;
      questionActive = true;
      timerBar.style.transform = 'scaleX(1)';
      timerWrap.dataset.urgent = '0';
      clear(choiceWrap);
      choiceNodes = question.choices.map((value) => {
        const label = formatGameCount(value);
        const node = el('button', {
          class: 'double-choice',
          type: 'button',
          text: label,
          onclick: guarded(() => choose(value)),
        });
        if (label.length >= 8) node.classList.add('is-long');
        return node;
      });
      for (const node of choiceNodes) choiceWrap.append(node);
      help.textContent = 'こたえを えらんでね';
      help.dataset.tone = '';
    }

    function disableChoices() {
      for (const node of choiceNodes) node.disabled = true;
    }

    /** 出していた問い（= shown）に対して、正解のボタンを緑・まちがえたボタンを赤くする */
    function markAnswer(shown, value, correct) {
      choiceNodes.forEach((node, index) => {
        if (shown.choices[index] === shown.answer) node.classList.add('is-right');
        else if (!correct && shown.choices[index] === value) node.classList.add('is-wrong');
      });
    }

    function afterAnswer(ms) {
      later(() => {
        if (ended) return;
        if (run.ended) void finish();
        else renderQuestion();
      }, ms);
    }

    function choose(value) {
      if (ended || locked || !run || !questionActive) return;
      if (isNightRest(Date.now())) {
        void finish();
        return;
      }
      const shown = run.question;
      const result = answerDouble(run, value);
      questionActive = false;
      disableChoices();
      markAnswer(shown, value, result.correct);
      if (result.correct) {
        playSe('doubleOk');
        splitAll();
        const pets = 2 ** run.level;
        const scoreNow = doubleScore(run);
        petLabel.textContent = `${formatGameCount(pets)}びき`;
        countLabel.textContent = `2の${run.level}じょう`;
        help.textContent = 'せいかい！ ぺっとが ふえたよ';
        help.dataset.tone = 'ok';
        /** v103: 桁到達演出（100/1000/1万/1億/1兆/1京・ゲームは止めない） */
        const milestone = milestoneFor(pets, claimedMilestones);
        if (milestone) {
          for (const item of DOUBLE_MILESTONES) {
            if (item.value <= milestone.value && !claimedMilestones.includes(item.value)) claimedMilestones.push(item.value);
          }
          showMilestonePop(`${milestone.label ?? formatKanjiNumber(milestone.value)}びき たんじょう！`, milestone.se, milestone.value >= 10000);
          /** v116: 1万びき以降の桁到達は おいわいを大きく */
          if (milestone.value >= 10000 && !rm) {
            addConfetti(60);
            addFlash();
          }
        }
        /** v117: 世界変化（1兆・1京・1垓・1極・1不可思議・1無量大数で モーダルの世界が入れかわる） */
        /* v122: 世界変化の描画で例外が起きても あそびを止めない（実機で固まる報告のため） */
        try {
          const reached = worldIndexForLevel(run.level);
          if (reached > worldIndex) {
            worldIndex = reached;
            enterWorld(reached);
          }
        } catch (worldError) {
          console.error(worldError);
        }
        /** v103: プレイ中のしんきろく演出 */
        if (recordChecked && !recordShown && bestBaseline > 0 && scoreNow > bestBaseline) {
          recordShown = true;
          showMilestonePop('しんきろく！', 'newRecord');
        }
      } else {
        playSe('doubleMiss');
        updateHearts();
        help.textContent = `こたえは ${formatNumber(shown.answer)} だよ`;
        help.dataset.tone = 'wrong';
      }
      afterAnswer(result.ended ? config.splitMs + 400 : (result.correct ? config.splitMs + 250 : 1200));
    }

    function onTimeout() {
      if (ended || !run || !questionActive) return;
      if (isNightRest(Date.now())) {
        void finish();
        return;
      }
      const shown = run.question;
      const result = timeoutDouble(run);
      questionActive = false;
      disableChoices();
      markAnswer(shown, null, false);
      playSe('doubleMiss');
      updateHearts();
      help.textContent = `じかんぎれ… こたえは ${formatNumber(shown.answer)} だよ`;
      help.dataset.tone = 'wrong';
      afterAnswer(1200);
    }

    async function finish() {
      if (ended) return;
      ended = true;
      playing = false;
      questionActive = false;
      stop();
      countdown?.cancel();
      countdown = null;
      cancelAnimationFrame(rafId);
      const score = run ? doubleScore(run) : 0;
      const level = run ? run.level : 0;
      /** v93: このプレイ開始時の自己ベスト（結果画面の「さいこう」に使う・つみつみと同じ） */
      const bestBefore = await childStore.getCoins()
        .then((snap) => Math.max(0, Math.round(Number(snap?.games?.bestByGame?.double) || 0)))
        .catch(() => 0);
      const isNewBest = score > bestBefore;
      const result = await childStore.finishGame({ gameId: 'double', score, playId, rng, lotteryChance });
      onChanged?.(result?.room ?? null);
      if (!view.isConnected) return;
      renderGameResult(view, {
        prefix: 'double',
        score,
        /** v100: スコアは漢字単位の1行だけ（数字だけの表記は重複なので出さない） */
        scoreText: `${formatKanjiNumber(score)}ひき`,
        unit: 'ひき',
        bestKanji: true,
        infoText: level > 0
          ? `${level}もん せいかいで 2の${level}じょうひき になったよ`
          : '0もん せいかい',
        result,
        best: Math.max(bestBefore, score),
        isNewBest,
        finale: isNewBest
          ? ({ prizeFanfare }) => { if (!prizeFanfare) playSe('fanfare'); }
          : finaleFor({ fanfareAt: 6, stageAt: 2 }),
        onAgain: guarded(() => {
          if (isNightRest(Date.now())) {
            toast(NIGHT_GAME_TEXT, { tone: 'info', duration: 2800 });
            return;
          }
          play();
        }),
        onQuit: () => {
          sheet.close();
          onQuitAll?.();
        },
      });
    }

    // フィールドをはかって、最初の1匹を ぽとっと 落としてくる
    /** v117: ゲーム開始時は 現行背景に戻す */
    resetWorld();
    setupCanvas();
    addPet({ from: { x: width / 2, y: -20 }, at: { x: width / 2, y: height * 0.62 }, grow: true });
    updateHearts();
    countLabel.textContent = '1びき';
    rafId = requestAnimationFrame(frame);

    // よーい…スタート！ のあとで 最初の問題（演出中は操作もタイマーも止まる）
    countdown = runCountdown(view, {
      onStart: () => {
        locked = false;
        if (ended) return;
        run = createDoubleRun({ config, rng, now: Date.now() });
        petLabel.textContent = '1びき';
        /** v103: 演出のリセット＋しんきろく判定用ベストの取得 */
        claimedMilestones = [];
        recordShown = false;
        recordChecked = false;
        bestBaseline = 0;
        childStore.getCoins()
          .then((snap) => {
            bestBaseline = Math.max(0, Math.round(Number(snap?.games?.bestByGame?.double) || 0));
            recordChecked = true;
          })
          .catch(() => { recordChecked = false; });
        renderQuestion();
      },
    });
  }

  play();
  return sheet;
}

/**
 * 面積パズル（v96）の**画面**。ロジックは js/game/puzzle.js（純粋・乱数なし）。
 *
 * - 盤面: 6×5 の 30こまに 12ピース。好きなピースから タップして挑戦
 * - 正解したピースだけ ペットの絵が あらわれる（未入手ペットは シルエットから）
 * - 問題: 計算式の選択肢は すべて正しい。数値を じぶんで入力して こたえあわせ
 * - 不正解は ヒントが1段階 ひらくだけ（ペナルティなし・最大3段階・こたえは出さない）
 * - 平行四辺形は みぎの さんがっけいを ドラッグで動かして ちょうほうけいに変形してから計算
 * - 進行は c_room.puzzle に自動保存（閉じても続きから）
 * - 12ピースそろうと が かんせい → 絵画アイテムを付与して 壁に じどうで かざる
 */
import { findSpecies } from '../../data/pets.js';
import { PIECES, BOARD_COLS, BOARD_ROWS, LEVEL2_AT } from '../../data/puzzle.js';
import * as childStore from '../store/child.js';
import { clear, el, openSheet, toast } from './dom.js';
import { lockGameZoom } from './game-zoom.js';
import { playSe } from './sound.js';
import { drawPet } from './pet-sprite.js';
import { freeSpotFor } from '../game/furniture.js';
import {
  buildQuestion,
  completePainting,
  createPuzzleState,
  levelForPaintingCount,
  markTutorialDone,
  markWrong,
  nextSpeciesId,
  parallelogram,
  puzzleOrder,
  questionArea,
  setMethod,
  setTransformDone,
  solvePiece,
} from '../game/puzzle.js';

/** 式と辺の色対応（図形の辺・式の数字を同じ色にする） */
const TERM_COLORS = ['#d95a5a', '#4a86d8', '#3f9e63'];
const PIECE_FILL = ['#9fd8f7', '#f8bcd0', '#c2e5a8', '#ffdd96', '#cdb8f2', '#a8e2dc', '#f4c7a2', '#d8e8a8', '#b8caf4', '#f0bcd8', '#a8dcf4', '#e8d6a8'];
const BOARD_BG = '#f7eeda';
const CELL = 48;
const UNIT = 'cm²';

/** SVG は createElementNS でしか正しく作れない（el は HTML 要素なのでここで包む） */
function svgEl(tag, attrs = {}, children = []) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

/** セル集合（[x,y]・上原点）の外周を1周する ポリゴンの点列。ピースの輪郭・図形のふちに使う */
function cellOutline(cells, cellPx, offsetX = 0, offsetY = 0) {
  const set = new Set(cells.map(([x, y]) => `${x},${y}`));
  const edges = new Map();
  const addEdge = (from, to) => edges.set(from.join(','), { from, to });
  for (const [x, y] of cells) {
    if (!set.has(`${x},${y - 1}`)) addEdge([x, y], [x + 1, y]);
    if (!set.has(`${x + 1},${y}`)) addEdge([x + 1, y], [x + 1, y + 1]);
    if (!set.has(`${x},${y + 1}`)) addEdge([x + 1, y + 1], [x, y + 1]);
    if (!set.has(`${x - 1},${y}`)) addEdge([x, y + 1], [x, y]);
  }
  const first = edges.values().next().value;
  const points = [first.from];
  let current = first;
  for (let guard = 0; guard < edges.size + 2; guard += 1) {
    points.push(current.to);
    const next = edges.get(current.to.join(','));
    if (!next) break;
    if (next.to.join(',') === first.from.join(',')) break;
    current = next;
  }
  return points.map(([x, y]) => `${offsetX + x * cellPx},${offsetY + y * cellPx}`).join(' ');
}

/** 問題の図形の セル集合（図形のふち描き用） */
function shapeCells(q) {
  const s = q.shape;
  const cells = [];
  for (let x = 0; x < s.w; x += 1) {
    for (let y = 0; y < s.h; y += 1) {
      if (q.kind === 'L' && x >= s.w - s.cutW && y >= s.h - s.cutH) continue;
      if (q.kind === 'mu') {
        const inTop = y < s.cutH && (x < s.cutW || x >= s.w - s.cutW);
        const inBottom = y >= s.h - s.cutH && (x < s.cutW || x >= s.w - s.cutW);
        const cutSide = s.cut === 'top' ? inTop : inBottom;
        if (cutSide) continue;
      }
      cells.push([x, y]);
    }
  }
  return cells;
}

export async function openPuzzleGame(shared) {
  let releaseZoom = null;
  const view = el('div', { class: 'puzzle' });
  const sheet = openSheet({
    title: 'めんせき パズル',
    description: 'めんせきを といて ペットの がを かんせいさせよう',
    content: view,
    confirmClose: () => false,
    onClose: () => {
      try {
        shared.onClose?.();
      } finally {
        releaseZoom?.();
      }
    },
  });
  releaseZoom = lockGameZoom(sheet.root);

  let state = null;
  let order = [];
  let paintingIndex = 0;
  let ownedSet = new Set();

  try {
    const [room, pets, ui] = await Promise.all([
      childStore.getRoom(),
      childStore.listPets().catch(() => []),
      childStore.getUiState().catch(() => null),
    ]);
    state = room?.puzzle && room.puzzle.v === 1 ? room.puzzle : createPuzzleState();
    const selectedId = ui?.selectedPetId ?? ui?.selected ?? null;
    ownedSet = new Set((pets ?? []).map((p) => p.speciesId ?? p.species).filter(Boolean));
    order = puzzleOrder({ selectedId, ownedIds: [...ownedSet] });
    if (!state.current || !findSpecies(state.current.speciesId)) {
      const next = nextSpeciesId(state, order);
      if (!next) {
        renderAllDone();
        return;
      }
      state = { ...state, current: { speciesId: next, solved: [], wrong: {}, hints: {}, methods: {}, transforms: {} } };
      await save();
    }
    paintingIndex = Math.max(0, order.indexOf(state.current.speciesId));
    renderBoard();
  } catch (error) {
    console.error(error);
    toast('パズルを あけられませんでした', { tone: 'error' });
    sheet.close();
    return;
  }

  async function save() {
    try {
      const next = await childStore.saveRoom({ puzzle: state });
      shared.onChanged?.(next);
    } catch (error) {
      console.error(error);
    }
  }

  /* ------------------------------------------------------------ 盤面 */

  function renderBoard() {
    clear(view);
    const cur = state.current;
    const species = findSpecies(cur.speciesId);
    const level = levelForPaintingCount(state.paintings.length);
    const sprite = document.createElement('canvas');
    drawPet(sprite, species, { size: BOARD_ROWS * CELL });
    // 未入手ペットは シルエット（正解するほど 姿が あらわれる）
    let silhouette = null;
    if (!ownedSet.has(species.id)) {
      silhouette = document.createElement('canvas');
      silhouette.width = sprite.width;
      silhouette.height = sprite.height;
      const sctx = silhouette.getContext('2d');
      sctx.drawImage(sprite, 0, 0);
      sctx.globalCompositeOperation = 'source-atop';
      sctx.fillStyle = 'rgba(96, 84, 70, 0.45)';
      sctx.fillRect(0, 0, silhouette.width, silhouette.height);
    }
    const ox = Math.round((BOARD_COLS * CELL - sprite.width) / 2);
    const oy = Math.round((BOARD_ROWS * CELL - sprite.height) / 2);

    view.append(
      el('p', { class: 'puzzle__title', text: `${species.name} の が` }),
      el('p', { class: 'puzzle__progress', text: `${cur.solved.length} / ${PIECES.length} ピース かんせい` }),
      level >= 2
        ? el('p', { class: 'puzzle__level', text: 'レベル2！ みどりの ピースは へいこう4へんけいだよ' })
        : el('p', { class: 'puzzle__level', text: 'すきな ピースを えらんで ね' }),
    );

    const board = el('div', { class: 'puzzle__board' });
    for (const piece of PIECES) {
      const solved = cur.solved.includes(piece.id);
      const xs = piece.cells.map((c) => c[0]);
      const ys = piece.cells.map((c) => c[1]);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const w = (Math.max(...xs) - minX + 1) * CELL;
      const h = (Math.max(...ys) - minY + 1) * CELL;
      const node = el(solved ? 'div' : 'button', {
        class: 'puzzle__piece',
        ...(solved ? {} : { type: 'button', onclick: () => { playSe('tap'); openQuestion(piece.id); } }),
        'aria-label': solved ? `ピース${piece.id + 1} せいかいずみ` : `ピース${piece.id + 1} に もんだいで ちょうせん`,
        style: { left: `${minX * CELL}px`, top: `${minY * CELL}px`, width: `${w}px`, height: `${h}px` },
      });
      const cv = document.createElement('canvas');
      cv.width = w;
      cv.height = h;
      cv.style.width = `${w}px`;
      cv.style.height = `${h}px`;
      const cctx = cv.getContext('2d');
      cctx.imageSmoothingEnabled = false;
      cctx.save();
      cctx.beginPath();
      for (const [cx, cy] of piece.cells) cctx.rect((cx - minX) * CELL, (cy - minY) * CELL, CELL, CELL);
      cctx.clip();
      const sx = minX * CELL - ox;
      const sy = minY * CELL - oy;
      if (solved) cctx.drawImage(sprite, sx, sy, w, h, 0, 0, w, h);
      else if (silhouette) cctx.drawImage(silhouette, sx, sy, w, h, 0, 0, w, h);
      else {
        cctx.fillStyle = BOARD_BG;
        cctx.fillRect(0, 0, w, h);
      }
      cctx.restore();

      if (!solved) {
        const svg = svgEl('svg', { viewBox: `0 0 ${w} ${h}`, class: 'puzzle__piece-svg' }, [
          svgEl('polygon', { points: cellOutline(piece.cells, CELL), fill: PIECE_FILL[piece.id % PIECE_FILL.length], stroke: '#8a7a5e', 'stroke-width': 2, 'stroke-dasharray': '5 4' }),
          svgEl('text', { x: w / 2, y: h / 2 + 6, 'text-anchor': 'middle', class: 'puzzle__piece-text', text: '？' }),
        ]);
        node.append(cv, svg);
      } else {
        node.append(cv);
      }
      board.append(node);
    }
    view.append(board);
  }

  /* ------------------------------------------------------------ 問題フロー */

  function openQuestion(pieceIndex) {
    const level = levelForPaintingCount(state.paintings.length);
    const q = buildQuestion(paintingIndex, pieceIndex, level);
    if (q.kind === 'tr' && !state.current.transforms[pieceIndex]) {
      renderTransform(pieceIndex, q);
      return;
    }
    renderCalc(pieceIndex, q);
  }

  /** 平行四辺形 → ちょうほうけい の変形あそび（ドラッグで みぎの さんがっけいを うごかす） */
  function renderTransform(pieceIndex, q) {
    clear(view);
    const geo = parallelogram(q.transform);
    const M = 1.5;
    const W = geo.base + geo.shift + M * 2;
    const H = geo.height + M * 2;
    const msg = el('p', { class: 'puzzle__message', 'aria-live': 'polite' });
    const showTutorial = !state.tutorialDone;

    const body = svgEl('polygon', {
      points: geo.vertices.map(([x, y]) => `${x + M},${H - M - y}`).join(' '),
      fill: '#dcecf7', stroke: '#4a86d8', 'stroke-width': 0.12,
    });
    const cut = svgEl('line', {
      x1: geo.cutLine[0][0] + M, y1: H - M - geo.cutLine[0][1],
      x2: geo.cutLine[1][0] + M, y2: H - M - geo.cutLine[1][1],
      stroke: '#6b5a3e', 'stroke-width': 0.1, 'stroke-dasharray': '0.35 0.25',
    });
    const target = svgEl('polygon', {
      points: geo.target.map(([x, y]) => `${x + M},${H - M - y}`).join(' '),
      fill: 'rgba(217, 90, 90, 0.2)', stroke: '#d95a5a', 'stroke-width': 0.1, 'stroke-dasharray': '0.35 0.25',
    });
    const tri = svgEl('polygon', {
      points: geo.triangle.map(([x, y]) => `${x + M},${H - M - y}`).join(' '),
      fill: '#f2a0a0', stroke: '#d95a5a', 'stroke-width': 0.12, style: 'cursor: grab; touch-action: none;',
    });
    const arrow = svgEl('path', {
      d: `M ${M + geo.shift * 0.75} ${H - M - geo.height * 0.5} L ${M + geo.base * 0.9} ${H - M - geo.height * 0.5}`,
      stroke: '#d95a5a', 'stroke-width': 0.12, 'marker-end': 'url(#puzzle-arrow)',
    });
    const defs = svgEl('defs', {}, [
      svgEl('marker', { id: 'puzzle-arrow', viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: 'auto' }, [
        svgEl('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: '#d95a5a' }),
      ]),
    ]);
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'puzzle__transform-svg' }, [defs, body, target, arrow, cut, tri]);
    const drag = { active: false, startX: 0, startY: 0, dx: 0, dy: 0 };

    function applyDrag() {
      tri.setAttribute('transform', `translate(${drag.dx}, ${drag.dy})`);
    }
    tri.addEventListener('pointerdown', (event) => {
      drag.active = true;
      drag.startX = event.clientX;
      drag.startY = event.clientY;
      tri.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    tri.addEventListener('pointermove', (event) => {
      if (!drag.active) return;
      const rect = svg.getBoundingClientRect();
      const scale = W / rect.width;
      drag.dx = ((event.clientX - drag.startX) * scale);
      drag.dy = -((event.clientY - drag.startY) * scale) * -1;
      applyDrag();
      event.preventDefault();
    });
    tri.addEventListener('pointerup', () => {
      if (!drag.active) return;
      drag.active = false;
      if (isSnap(drag.dx, drag.dy)) {
        drag.dx = geo.targetOffset[0];
        drag.dy = 0;
        applyDrag();
        playSe('stage');
        state = setTransformDone(state, pieceIndex, true);
        if (showTutorial) state = markTutorialDone(state);
        void save();
        msg.textContent = 'ちょうほうけいに なったね！ がたは かわったけれど、ひろさは おなじだよ。';
        doneBox.replaceChildren(
          el('p', { class: 'puzzle__dims', text: `よこ ${geo.base}${UNIT_()} ・ たて ${geo.height}${UNIT_()} に なったよ` }),
          el('button', { class: 'btn btn--primary', type: 'button', text: 'つぎへ（けいさん）', onclick: () => renderCalc(pieceIndex, q) }),
        );
      } else {
        drag.dx = 0;
        drag.dy = 0;
        applyDrag();
        msg.textContent = 'みぎの すきまに あわせてみよう！';
      }
    });
    function isSnap(dx, dy) {
      // ドラッグ量は すでに viewBox 単位（cm）に換算されている
      return Math.abs(dx - geo.targetOffset[0]) <= 0.9 && Math.abs(dy) <= 0.9;
    }

    const doneBox = el('div', { class: 'puzzle__transform-done' });
    view.append(
      el('p', { class: 'puzzle__question-label', text: 'へいこう4へんけいを ちょうほうけいに へんけいしよう' }),
      ...(showTutorial ? [el('p', { class: 'puzzle__hint', text: 'あかい さんがっけいを みぎへ すべらして、はしりの すきまに うめよう！' })] : []),
      svg,
      msg,
      doneBox,
      el('div', { class: 'puzzle__actions' }, [
        el('button', {
          class: 'btn btn--small', type: 'button', text: 'へんけいを やりなおす',
          onclick: () => {
            state = setTransformDone(state, pieceIndex, false);
            void save();
            renderTransform(pieceIndex, q);
          },
        }),
        el('button', { class: 'btn btn--small', type: 'button', text: 'ぱずるへ もどる', onclick: renderBoard }),
      ]),
    );
  }

  /** 計算画面（図 → 式 → じぶんで けいさん → こたえあわせ → ヒント） */
  function renderCalc(pieceIndex, q) {
    clear(view);
    const cur = state.current;
    const area = questionArea(q);
    let method = q.methods.find((m) => m.id === cur.methods[pieceIndex]) ?? q.methods[0];
    const msg = el('p', { class: 'puzzle__message', 'aria-live': 'polite' });
    const figureBox = el('div', { class: 'puzzle__figure' });
    const methodBox = el('div', { class: 'puzzle__methods' });
    const exprBox = el('p', { class: 'puzzle__expr' });
    const hintBox = el('div', { class: 'puzzle__hints' });
    const input = el('input', {
      class: 'puzzle__input', type: 'text', inputmode: 'numeric', pattern: '[0-9]*',
      autocomplete: 'off', 'aria-label': 'こたえの かずを いれる',
    });

    function drawFigure() {
      figureBox.replaceChildren(figureSvg(q, method));
    }
    function drawExpr() {
      const kids = [];
      method.terms.forEach((term, index) => {
        const color = TERM_COLORS[term.color % TERM_COLORS.length];
        const inner = [
          span(String(term.x), color),
          span(' × ', '#6b5a3e'),
          span(String(term.y), color),
        ];
        if (method.paren) kids.push(span('（', '#6b5a3e'), ...inner, span('）', '#6b5a3e'));
        else kids.push(...inner);
        if (index < method.terms.length - 1) kids.push(span(` ${method.combine} `, '#6b5a3e'));
      });
      kids.push(span(` ＝ ？${UNIT}`, '#6b5a3e'));
      exprBox.replaceChildren(...kids);
    }
    function span(text, color) {
      return el('span', { text, style: { color, 'font-weight': '700' } });
    }
    function drawMethods() {
      methodBox.replaceChildren(...(q.methods.length > 1
        ? q.methods.map((m) => el('button', {
          class: `btn btn--small${m.id === method.id ? ' btn--primary' : ''}`,
          type: 'button', text: m.label,
          onclick: () => {
            method = m;
            state = setMethod(state, pieceIndex, m.id);
            void save();
            drawFigure();
            drawExpr();
            drawHints();
          },
        }))
        : []));
    }
    function drawHints() {
      const stage = state.current.hints?.[pieceIndex] ?? 0;
      const kids = q.methods.length > 1 ? [el('p', { class: 'puzzle__hint-label', text: `こんな みちも あるよ: ${method.label}` })] : [];
      for (let s = 1; s <= stage; s += 1) kids.push(el('p', { class: 'puzzle__hint', text: `ヒント${s}: ${method.hints[s - 1]}` }));
      if (stage === 0 && q.methods.length > 1) kids.push(el('p', { class: 'puzzle__hint-label', text: 'まちがえても だいじょうぶ。ヒントが ひらくよ' }));
      hintBox.replaceChildren(...kids);
    }
    function check() {
      const raw = input.value.trim();
      const value = Number(raw);
      if (raw === '' || !Number.isFinite(value)) {
        msg.textContent = 'こたえの かずを いれてね';
        return;
      }
      if (Math.round(value) === area) {
        playSe('fanfare');
        state = solvePiece(state, pieceIndex);
        void save().then(() => {
          if (state.current.solved.length === PIECES.length) void finishPainting();
          else renderBoard();
        });
        return;
      }
      playSe('miss');
      state = markWrong(state, pieceIndex);
      void save();
      msg.textContent = 'おしい！ヒントを みながら、もういちど かんがえてみよう！';
      drawHints();
    }

    drawFigure();
    drawExpr();
    drawMethods();
    drawHints();
    view.append(
      el('p', { class: 'puzzle__question-label', text: q.kind === 'tr' ? 'ちょうほうけいの めんせきは いくつ？' : 'この ずけいの めんせきは いくつ？' }),
      figureBox,
      methodBox,
      exprBox,
      el('div', { class: 'puzzle__answer-row' }, [
        input,
        el('span', { class: 'puzzle__unit', text: UNIT }),
        el('button', { class: 'btn btn--primary', type: 'button', text: 'こたえあわせ', onclick: check }),
      ]),
      msg,
      hintBox,
      el('div', { class: 'puzzle__actions' }, [
        ...(q.kind === 'tr'
          ? [el('button', {
            class: 'btn btn--small', type: 'button', text: 'へんけいを やりなおす',
            onclick: () => {
              state = setTransformDone(state, pieceIndex, false);
              void save();
              renderTransform(pieceIndex, q);
            },
          })]
          : []),
        el('button', { class: 'btn btn--small', type: 'button', text: 'ぱずるへ もどる', onclick: renderBoard }),
      ]),
    );
  }

  /** 問題の図（SVG）。method.rects にそって へんを色分けし、式の 数字と いろを あわせる */
  function figureSvg(q, method) {
    const S = 30;
    const M = 0.7;
    const isTr = q.kind === 'tr';
    const w = isTr ? q.transform.base : q.shape.w;
    const h = isTr ? q.transform.height : q.shape.h;
    const svg = svgEl('svg', { viewBox: `0 0 ${(w + M * 2) * S} ${(h + M * 2) * S}`, class: 'puzzle__figure-svg' });
    const X = (x) => (x + M) * S;
    const Y = (y) => (y + M) * S;

    for (const r of method.dashed ?? []) {
      svg.append(svgEl('rect', {
        x: X(r.x), y: Y(r.y), width: r.w * S, height: r.h * S,
        fill: '#00000012', stroke: '#8a7a5e', 'stroke-width': 2, 'stroke-dasharray': '6 5',
      }));
      svg.append(edgeLabels(r, '#8a7a5e'));
    }
    for (const r of method.rects ?? []) {
      const color = TERM_COLORS[r.color % TERM_COLORS.length];
      svg.append(svgEl('rect', {
        x: X(r.x), y: Y(r.y), width: r.w * S, height: r.h * S,
        fill: color, 'fill-opacity': 0.14, stroke: color, 'stroke-width': 3,
      }));
      svg.append(edgeLabels(r, color));
    }
    if (q.kind === 'L' || q.kind === 'mu') {
      svg.append(svgEl('polygon', {
        points: cellOutline(shapeCells(q), S, M * S, M * S),
        fill: 'none', stroke: '#6b5a3e', 'stroke-width': 3, 'stroke-linejoin': 'round',
      }));
    } else {
      svg.append(svgEl('rect', {
        x: X(0), y: Y(0), width: w * S, height: h * S,
        fill: 'none', stroke: '#6b5a3e', 'stroke-width': 3,
      }));
    }
    function edgeLabels(r, color) {
      const g = svgEl('g', { 'font-size': 15, 'font-weight': '700', fill: color, 'text-anchor': 'middle' });
      g.append(svgEl('text', { x: X(r.x + r.w / 2), y: Y(r.y + r.h) - 5, text: String(r.w) }));
      const left = svgEl('text', { x: X(r.x) + 9, y: Y(r.y + r.h / 2) + 5, text: String(r.h) });
      g.append(left);
      return g;
    }
    return svg;
  }

  /* ------------------------------------------------------------ 完成 */

  async function finishPainting() {
    const speciesId = state.current.speciesId;
    const res = completePainting(state, speciesId);
    if (!res.granted) {
      renderComplete(speciesId, '');
      return;
    }
    state = res.state;
    let coinText = '';
    try {
      const itemId = `puzzle-${speciesId}`;
      const roomNow = await childStore.getRoom();
      const patch = { puzzle: state };
      if (!roomNow.inventory.includes(itemId)) {
        patch.inventory = [...roomNow.inventory, itemId];
        if (!roomNow.furniture.some((f) => f.itemId === itemId)) {
          const spot = freeSpotFor(roomNow.furniture, itemId, { cols: (roomNow.screens ?? 1) * 12, rows: 8 });
          if (spot) patch.furniture = [...roomNow.furniture, { itemId, col: spot.col, row: spot.row, layer: 'wall' }];
        }
      }
      const nextRoom = await childStore.saveRoom(patch);
      shared.onChanged?.(nextRoom);
      const result = await childStore.finishGame({
        gameId: 'puzzle',
        score: state.paintings.length,
        playId: `puzzle-complete-${itemId}`,
        rng: shared.rng ?? Math.random,
        lotteryChance: 0,
      });
      const coins = Number(result?.result?.coins) || 0;
      if (coins > 0) coinText = `コイン ＋${coins}まい もらったよ`;
    } catch (error) {
      console.error(error);
    }
    renderComplete(speciesId, coinText);
  }

  function renderComplete(speciesId, coinText) {
    clear(view);
    const species = findSpecies(speciesId);
    playSe('fanfare');
    const frame = el('div', { class: 'puzzle__complete-frame' });
    const cv = document.createElement('canvas');
    drawPet(cv, species, { size: 180, expression: 'happy' });
    frame.append(cv);
    const levelUp = state.paintings.length === LEVEL2_AT;
    const next = nextSpeciesId(state, order);
    const actions = [];
    if (next) {
      actions.push(el('button', {
        class: 'btn btn--primary', type: 'button', text: 'つぎの パズルへ',
        onclick: () => {
          state = { ...state, current: { speciesId: next, solved: [], wrong: {}, hints: {}, methods: {}, transforms: {} } };
          paintingIndex = Math.max(0, order.indexOf(next));
          void save().then(renderBoard);
        },
      }));
    }
    actions.push(el('button', { class: 'btn btn--ghost', type: 'button', text: 'おわる', onclick: () => sheet.close() }));
    view.append(
      el('p', { class: 'puzzle__complete-title', text: 'が かんせい！' }),
      frame,
      el('p', { class: 'puzzle__complete-note', text: `${species.name} の がが できたよ。へやの かべに かざれるよ（もちものにも はいってるよ）` }),
      coinText ? el('p', { class: 'puzzle__progress', text: coinText }) : null,
      levelUp ? el('p', { class: 'puzzle__levelup', text: 'あたらしい ずけいが とうじょう！ みどりの ピースは うごかして ちょうほうけいを つくろう！' }) : null,
      el('div', { class: 'puzzle__actions' }, actions),
    );
  }

  function renderAllDone() {
    clear(view);
    view.append(
      el('p', { class: 'puzzle__complete-title', text: 'ぜんぶの がが かんせい！' }),
      el('p', { class: 'puzzle__complete-note', text: 'ペットの がを あつめてくれて ありがとう！' }),
      el('div', { class: 'puzzle__actions' }, [
        el('button', { class: 'btn btn--primary', type: 'button', text: 'おわる', onclick: () => sheet.close() }),
      ]),
    );
  }
}

/** 単位の小書き（変形あそびの表示用） */
function UNIT_() {
  return 'cm';
}

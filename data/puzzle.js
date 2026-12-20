/**
 * 面積パズル（v96）の**データだけ**。ロジックは js/game/puzzle.js・画面は js/ui/puzzle.js。
 *
 * - 盤面は 6×5 の 30こま。12ピースのピースが**重なりもすき間もなく**敷き詰める
 * - ピースごとの問題の種類（かくほ・ちょくけいけい・L・U/T・へいこう4へんけい）は
 *   レベルごとの PLAN で固定し、**数字のくらいは 絵画の順番ときめた 画面で決める**
 *   （保存して再開しても同じ問題になる = 乱数を使わない）
 * - PAINTING_ITEMS は ペット20種ぶんの「がかけ」。部屋の壁（layer 'wall'）に飾れる。
 *   描き方は item.painting（speciesId）を各描画モジュールが解釈する（ドット絵データは作らない）
 */

import { SPECIES } from './pets.js';

export const BOARD_COLS = 6;
export const BOARD_ROWS = 5;

/** レベル2（平行四辺形）が解放される、ちがう絵画の完成枚数 */
export const LEVEL2_AT = 3;

/**
 * ピースの形（セル単位）。12ピースで 6×5=30こまを敷き詰める。
 * - 0: 2×2 の正方形ピース / 1-4: たて2こま / 5-8: Lがた3こま / 9-11: よこ2こま
 */
export const PIECES = Object.freeze([
  Object.freeze({ id: 0, cells: Object.freeze([[0, 0], [1, 0], [0, 1], [1, 1]]) }),
  Object.freeze({ id: 1, cells: Object.freeze([[2, 0], [2, 1]]) }),
  Object.freeze({ id: 2, cells: Object.freeze([[3, 0], [3, 1]]) }),
  Object.freeze({ id: 3, cells: Object.freeze([[4, 0], [4, 1]]) }),
  Object.freeze({ id: 4, cells: Object.freeze([[5, 0], [5, 1]]) }),
  Object.freeze({ id: 5, cells: Object.freeze([[0, 2], [0, 3], [1, 3]]) }),
  Object.freeze({ id: 6, cells: Object.freeze([[1, 2], [2, 2], [2, 3]]) }),
  Object.freeze({ id: 7, cells: Object.freeze([[3, 2], [4, 2], [3, 3]]) }),
  Object.freeze({ id: 8, cells: Object.freeze([[5, 2], [5, 3], [4, 3]]) }),
  Object.freeze({ id: 9, cells: Object.freeze([[0, 4], [1, 4]]) }),
  Object.freeze({ id: 10, cells: Object.freeze([[2, 4], [3, 4]]) }),
  Object.freeze({ id: 11, cells: Object.freeze([[4, 4], [5, 4]]) }),
]);

/**
 * ピースごとの問題の種類。sq=正方形 / re=長方形 / L=Lがた / mu=U,Tがた / tr=平行四辺形。
 * レベル1（絵画1〜3枚目）は 正方形3・長方形4・L3・複合2。
 * レベル2（4枚目以降）は 正方形2・長方形3・L3・複合2・平行四辺形2。
 */
export const LEVEL1_PLAN = Object.freeze(['sq', 'sq', 'sq', 're', 're', 're', 're', 'L', 'L', 'L', 'mu', 'mu']);
export const LEVEL2_PLAN = Object.freeze(['sq', 'sq', 're', 're', 're', 'L', 'L', 'L', 'mu', 'mu', 'tr', 'tr']);

/** 数字のプール（絵画の順番×ピースで決める・辺はすべて整数） */
export const SQUARE_SIDES = [4, 5, 6, 7, 8, 9, 3];
export const RECT_POOL = [[3, 4], [5, 2], [4, 6], [7, 3], [6, 5], [8, 4], [9, 3], [5, 6]];
/** Lがた: [よこ, たて, みぎしたに けす よこ, けす たて] */
export const L_POOL = [[6, 6, 3, 2], [5, 4, 2, 1], [6, 4, 2, 2], [7, 5, 3, 2], [8, 6, 4, 3], [5, 5, 2, 3]];
/** U・Tがた: [よこ, たて, けす よこ, けす たて, けす ばしょ] */
export const MULTI_POOL = [[7, 5, 2, 2, 'top'], [9, 6, 2, 2, 'top'], [8, 6, 3, 2, 'top'], [10, 7, 2, 3, 'bottom'], [8, 5, 2, 2, 'bottom'], [9, 5, 3, 2, 'top']];
/** 平行四辺形: [ていへん, たかさ, ずらし（ていへんより ちいさい）] */
export const TRANSFORM_POOL = [[8, 4, 3], [6, 4, 2], [10, 5, 4], [7, 5, 2], [9, 4, 3], [6, 3, 2]];

/** 絵画の順番とピースから、そのピースの数字をきめる（乱数なし・保存しても変わらない） */
export function pick(pool, paintingIndex, pieceIndex) {
  return pool[(paintingIndex * 5 + pieceIndex * 3) % pool.length];
}

/** 掛け算を「くり返しの たしざん」で考えるヒント（こたえは出さない） */
export function repeatedAdditionHint(x, y) {
  const big = Math.max(x, y);
  const small = Math.min(x, y);
  const runs = Array.from({ length: small }, () => String(big));
  return `${runs.join(' ＋ ')} は いくつに なるかな？`;
}

/**
 * ペットぶんの絵画アイテム（がかけ）をつくる。
 * - 商品ではない（price を持たない = ショップに並ばない・買えない）
 * - 壁掛け（layer 'wall'）・2×2。中身は item.painting.speciesId のペットの絵
 */
export function paintingItemFor(speciesId, speciesName) {
  return {
    id: `puzzle-${speciesId}`,
    name: `${speciesName} の が`,
    category: 'decor',
    layer: 'wall',
    kind: 'painting',
    w: 2,
    h: 2,
    painting: { speciesId },
  };
}

/** ペット20種ぶんの絵画アイテム（data/shop.js がカタログに合成する） */
export const PAINTING_ITEMS = Object.freeze(SPECIES.map((species) => Object.freeze(paintingItemFor(species.id, species.name))));

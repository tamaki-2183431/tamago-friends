/**
 * たまごつみつみ（v56・スイカゲーム型）＝**純ロジック**。
 * DOM / Audio / IndexedDB に依存しない（乱数・時刻・寸法は引数）。
 * 描画と効果音は js/ui 側（js/ui/games.js の openMergeGame / js/ui/merge-sfx.js）。
 *
 * ルール（**あふれるまで挑戦型**・時間制限なし）:
 * - タップ／ドラッグで狙った場所から「たまご」を落とす（座標は呼び出し側が渡す）
 * - 同じ大きさ同士が触れると合成してひと回り大きくなり、スコアが入る
 * - 最大段の1つ下（v65: レベル9）同士の合体で「キンキラたまご」（金色の最大卵）がうまれる
 * - 最大段（キンキラたまご）同士が合体すると消えてボーナス（連鎖の先まで遊べる）
 * - 積み上げ（一度どこかに触れたものだけ）があふれラインを warnMs 越え続けたらおわり
 *   （v64: 個数制限は廃止。config.dropsLimit を渡せば上限制に戻せる・既定は無制限）
 * - 同じ大きさの合体は config.petBirthLevel（既定 = 最大段）以上でもペットがうまれる。
 *   最大段より下のときはペット誕生＋ひと回り大きい卵が同時にできる（v62）
 */

/** 落とせる大きさの上限（chain の先頭からこの段数まで）を rng で決める */
/** v89: 盤面の高さ基準（この高さの端末では卵の大きさが従来どおり） */
export const MERGE_REF_HEIGHT = 560;

/**
 * v89: 盤面の高さに合わせて卵の半径とあふれラインを拡大縮小する。
 * 高い盤面ほど卵も大きくなるので「積める個数」が端末共通になる（レイアウトは変えない）。
 * 基準高さのときは元の config をそのまま返す。極端な高さは 0.85〜1.5 倍にクランプ。
 */
export function scaledMergeConfig(config, height) {
  const k = Math.max(0.85, Math.min(1.5, (Number(height) || MERGE_REF_HEIGHT) / MERGE_REF_HEIGHT));
  if (k === 1) return config;
  const round2 = (value) => Math.round(value * 100) / 100;
  return {
    ...config,
    chain: config.chain.map((entry) => ({ ...entry, radius: round2(entry.radius * k) })),
    overflowY: round2(config.overflowY * k),
  };
}

function pickDropLevel(config, rng) {
  const max = Math.max(0, Math.min(config.dropMaxLevel, config.chain.length - 1));
  return Math.min(max, Math.max(0, Math.floor(Number(rng()) * (max + 1))));
}

/**
 * 1プレイぶんの状態をつくる。
 * @param {{config: object, width: number, height: number, rng?: () => number, now?: number}} options
 */
export function createMergeRun({ config, width, height, rng = Math.random, now = 0 }) {
  return {
    config,
    width: Math.max(1, Number(width) || 1),
    height: Math.max(1, Number(height) || 1),
    chain: config.chain,
    items: [],
    nextId: 1,
    score: 0,
    merges: 0,
    biggest: 0,
    over: false,
    overAt: 0,
    warnSince: null,
    overIgnoreUntil: null,
    dropAllowedAt: now,
    nextLevel: pickDropLevel(config, rng),
    dropsLimit: config.dropsLimit ?? null,
    dropsLeft: config.dropsLimit ?? null,
    events: [],
    rng,
  };
}

/**
 * 狙った場所（x）に落とす。クールダウン中・おわり後は何もしない（null）。
 * @returns {object|null} 落ちたアイテム
 */
export function dropMergeItem(run, x, now) {
  if (run.over || now < run.dropAllowedAt) return null;
  if (run.dropsLeft != null && run.dropsLeft <= 0) return null;
  const level = run.nextLevel;
  const radius = run.chain[level].radius;
  const item = {
    id: run.nextId++,
    level,
    r: radius,
    x: Math.min(run.width - radius, Math.max(radius, Number(x) || 0)),
    y: radius + 2,
    vx: 0,
    vy: 0,
    angle: (run.rng() - 0.5) * Math.PI * 2,
    spin: (run.rng() < 0.5 ? -1 : 1) * (0.15 + run.rng() * 0.3),
    settled: false,
    vanished: false,
  };
  run.items.push(item);
  run.dropAllowedAt = now + run.config.dropGapMs;
  if (run.dropsLeft != null) run.dropsLeft -= 1;
  run.nextLevel = pickDropLevel(run.config, run.rng);
  run.events.push({ type: 'drop', level, dropsLeft: run.dropsLeft });
  return item;
}

/** 同じ大きさのペアを合成する（最大同士は消えてボーナス） */
function mergePair(run, a, b, now) {
  a.vanished = true;
  b.vanished = true;
  const cx = (a.x + b.x) / 2;
  const cy = (a.y + b.y) / 2;
  run.merges += 1;
  const petLevel = run.config.petBirthLevel ?? run.chain.length - 1;
  if (a.level >= petLevel) {
    run.score += run.chain[a.level].score;
    const pets = run.config.pets || [];
    const pet = pets.length ? pets[Math.min(pets.length - 1, Math.floor(run.rng() * pets.length))] : null;
    run.events.push({ type: 'bigmerge', x: cx, y: cy, level: a.level, pet });
    if (a.level >= run.chain.length - 1) {
      /** v72: 最大段（キンキラ卵）同士の合体消滅＝超新星イベント（演出は UI 側） */
      run.events.push({ type: 'nova', x: cx, y: cy, level: a.level });
      return;
    }
    /** 最大の1つ下（v62: レベル8同士）でもペットがうまれ、最大卵はそのままできる */
    const level = a.level + 1;
    run.items.push({
      id: run.nextId++,
      level,
      r: run.chain[level].radius,
      x: cx,
      y: cy,
      vx: (a.vx + b.vx) * 0.5,
      vy: Math.min((a.vy + b.vy) * 0.5, -40),
      angle: (a.angle + b.angle) / 2,
      spin: (run.rng() < 0.5 ? -1 : 1) * (0.15 + run.rng() * 0.3),
      settled: false,
      vanished: false,
    });
    run.score += run.chain[level].score;
    run.biggest = Math.max(run.biggest, level);
    run.events.push({ type: 'merge', x: cx, y: cy, level });
    /** v65: キンキラたまご（最大段）がうまれた瞬間は専用の大演出を出す */
    if (level === run.chain.length - 1) run.events.push({ type: 'kira', x: cx, y: cy, level });
    return;
  }
  const level = a.level + 1;
  run.items.push({
    id: run.nextId++,
    level,
    r: run.chain[level].radius,
    x: cx,
    y: cy,
    vx: (a.vx + b.vx) * 0.5,
    vy: Math.min((a.vy + b.vy) * 0.5, -40),
    angle: (a.angle + b.angle) / 2,
    spin: (run.rng() < 0.5 ? -1 : 1) * (0.15 + run.rng() * 0.3),
    settled: false,
    vanished: false,
  });
  run.score += run.chain[level].score;
  run.biggest = Math.max(run.biggest, level);
  run.events.push({ type: 'merge', x: cx, y: cy, level });
}

/**
 * 1フレームぶん進める（dt はミリ秒・now はタイムスタンプ）。
 * 物理は固定小ステップで安定化。演出イベントは run.events に積む（呼び出し側で取り除く）。
 */
export function stepMergeRun(run, dtMs, now) {
  if (run.over) return;
  const dt = Math.min(0.05, Math.max(0, Number(dtMs) || 0) / 1000);
  const gravity = run.config.gravity;
  const bounce = run.config.bounce;
  const substeps = 3;
  const h = dt / substeps;
  for (let s = 0; s < substeps; s += 1) {
    for (const item of run.items) {
      item.vy += gravity * h;
      item.x += item.vx * h;
      item.y += item.vy * h;
      // 転がり: ゆっくり自転＋横移動に合わせた回転（じわじわ回る）
      item.angle += ((item.spin || 0) + (item.vx / item.r) * 0.9) * h;
      const r = item.r;
      if (item.x < r) { item.x = r; item.vx = Math.abs(item.vx) * bounce; }
      if (item.x > run.width - r) { item.x = run.width - r; item.vx = -Math.abs(item.vx) * bounce; }
      if (item.y > run.height - r) {
        item.y = run.height - r;
        item.vy = -Math.abs(item.vy) * bounce;
        item.vx *= 0.8; /** v64: 床の滑りを減らして山を作りやすく（旧 0.92） */
        item.settled = true;
      }
      if (item.y < r) { item.y = r; item.vy = Math.abs(item.vy) * 0.2; }
    }
    for (let pass = 0; pass < 2; pass += 1) {
      for (let i = 0; i < run.items.length; i += 1) {
        for (let j = i + 1; j < run.items.length; j += 1) {
          const a = run.items[i];
          const b = run.items[j];
          if (a.vanished || b.vanished) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy) || 0.0001;
          const min = a.r + b.r;
          if (dist >= min) continue;
          if (a.level === b.level) {
            mergePair(run, a, b, now);
            continue;
          }
          const nx = dx / dist;
          const ny = dy / dist;
          const push = (min - dist) / 2;
          a.x -= nx * push;
          a.y -= ny * push;
          b.x += nx * push;
          b.y += ny * push;
          a.settled = true;
          b.settled = true;
          const rel = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
          if (rel < 0) {
            a.vx += nx * rel * bounce;
            a.vy += ny * rel * bounce;
            b.vx -= nx * rel * bounce;
            b.vy -= ny * rel * bounce;
          }
        }
      }
    }
    run.items = run.items.filter((item) => !item.vanished);
  }

  // あふれ判定（一度でも何かに触れたものだけ。落としている最中はカウントしない）
  const line = run.config.overflowY;
  /** v73: sweep演出の猶予中はあふれ判定を止める（演出によるゲームオーバー防止） */
  const ignore = run.overIgnoreUntil != null && now < run.overIgnoreUntil;
  const above = run.items.some((item) => item.settled && item.y - item.r < line);
  if (above) {
    if (ignore) {
      /** v81: 猶予中は倒れないが、あふれ警告のカウントは続けて表示する（お助け連打で死亡を消せないように） */
      run.warnSince = run.warnSince ?? now;
    } else {
      if (run.graceWasActive) run.warnSince = now; /** v81: 猶予明け直後は警告を新たに表示（きつくしすぎない） */
      run.warnSince = run.warnSince ?? now;
      if (now - run.warnSince >= run.config.warnMs) {
        run.over = true;
        run.overAt = now;
        run.events.push({ type: 'over' });
      }
    }
  } else {
    run.warnSince = null;
  }
  run.graceWasActive = ignore;
}

/**
 * ペットお助け（最大同士の合体でうまれたペットを1回使う）。使えたら種類を返す。
 * 引数はお助け種別（data/games.js の pets[].help。ペットの species id ではない）:
 * - grow: いちばん下の小さい卵を1段成長させる
 * - pop:  小さい卵を2こ消す
 * - stir: 卵をかき混ぜて位置を入れ替える（同じ卵がくっついて連鎖するかも）
 * @returns {string[]} 使えたお助けの種類（使えなければ空配列）
 */
/**
 * v73: お助け「sweep」の対象選び — フィールドで一番多い柄（最大段を除く）。
 * 同数のときは小さい卵を優先。対象が2個未満のときは items が空になる。
 */
export function sweepTargets(run) {
  const alive = run.items.filter((item) => !item.vanished);
  const counts = new Map();
  for (const item of alive) {
    if (item.level >= run.chain.length - 1) continue;
    counts.set(item.level, (counts.get(item.level) ?? 0) + 1);
  }
  let best = null;
  for (const [level, count] of counts) {
    if (!best || count > best.count || (count === best.count && level < best.level)) best = { level, count };
  }
  return { level: best?.level ?? null, items: best ? alive.filter((item) => item.level === best.level) : [] };
}

export function useMergePet(run, petId, now = 0) {
  if (run.over) return [];
  const alive = run.items.filter((item) => !item.vanished);
  if (!alive.length) return [];
  if (petId === 'sweep') {
    /** v73: 一番多い柄を一括マージ — 白く光ってペットに吸収され、マージ後の卵が上から降ってくる */
    const pick = sweepTargets(run);
    if (pick.items.length < 2) return [];
    const level = pick.level;
    const newLevel = level + 1;
    const absorbed = pick.items.map((item) => ({ x: item.x, y: item.y, r: item.r }));
    for (const item of pick.items) item.vanished = true;
    const pairs = Math.floor(pick.items.length / 2);
    if (pairs > 0) {
      run.score += pairs * run.chain[newLevel].score;
      run.merges += pairs;
      run.biggest = Math.max(run.biggest, newLevel);
      for (let i = 0; i < pairs; i += 1) {
        const r2 = run.chain[newLevel].radius;
        const x = Math.min(run.width - r2, Math.max(r2, (((i + 0.5) / pairs) * run.width) + (run.rng() - 0.5) * 24));
        run.items.push({
          id: run.nextId++,
          level: newLevel,
          r: r2,
          x,
          y: r2 + 2 - Math.min(10, i * 2),
          vx: (run.rng() - 0.5) * 20,
          vy: 80,
          angle: (run.rng() - 0.5) * Math.PI * 2,
          spin: (run.rng() < 0.5 ? -1 : 1) * (0.15 + run.rng() * 0.3),
          settled: false,
          vanished: false,
        });
      }
      run.events.push({ type: 'sweep', level: newLevel, count: pick.items.length, spawned: pairs });
    }
    /** v73: 演出であふれゲームオーバーにならないよう、あふれ判定を止めて猶予を与える */
    run.warnSince = null;
    run.overIgnoreUntil = Math.max(run.overIgnoreUntil ?? 0, now + 4000);
    run.lastSweep = { absorbed, count: pick.items.length, level: newLevel, spawned: pairs };
    return ['sweep'];
  }
  if (petId === 'grow') {
    let target = null;
    for (const item of alive) {
      if (item.level >= run.chain.length - 1) continue;
      if (!target || item.level < target.level || (item.level === target.level && item.y > target.y)) target = item;
    }
    if (!target) return [];
    target.level += 1;
    target.r = run.chain[target.level].radius;
    target.settled = false;
    target.vy = Math.min(target.vy, -140);
    run.events.push({ type: 'grow', x: target.x, y: target.y, level: target.level });
    return ['grow'];
  }
  if (petId === 'pop') {
    const sorted = [...alive].sort((a, b) => (a.level - b.level) || (b.y - a.y));
    for (const item of sorted.slice(0, 2)) item.vanished = true;
    run.events.push({ type: 'erase', count: Math.min(2, sorted.length) });
    return ['erase'];
  }
  if (petId === 'stir') {
    /** かき混ぜる: 卵の置かれていた場所をシャッフルして入れ替える */
    const spots = alive.map((item) => ({ x: item.x, y: item.y }));
    for (let i = spots.length - 1; i > 0; i -= 1) {
      const j = Math.floor(run.rng() * (i + 1));
      const tmp = spots[i];
      spots[i] = spots[j];
      spots[j] = tmp;
    }
    for (let k = 0; k < alive.length; k += 1) {
      const item = alive[k];
      const spot = spots[k];
      item.x = Math.min(run.width - item.r, Math.max(item.r, spot.x));
      item.y = Math.min(run.height - item.r, Math.max(item.r + 2, spot.y));
      item.vx = (run.rng() - 0.5) * 70;
      item.vy = -30;
      item.spin = (run.rng() < 0.5 ? -1 : 1) * (0.3 + run.rng() * 0.5);
      item.settled = false;
    }
    run.warnSince = null;
    run.events.push({ type: 'stir', count: alive.length });
    return ['stir'];
  }
  return [];
}

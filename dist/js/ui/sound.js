/**
 * 音（BGM・効果音）を WebAudio で合成する。音源ファイルは使わない（外部通信なし）。
 * ブラウザの自動再生制限があるため、最初のタップで AudioContext を用意する。
 */

let context = null;
let masterGain = null;
let bgmTimer = null;
let bgmStep = 0;
const state = { bgm: true, se: true };

/** resume() を試行した回数（suspended が続いたら Context を作り直す判定に使う） */
let resumeTries = 0;

function resumeContext() {
  if (!context || context.state !== 'suspended') {
    resumeTries = 0;
    return;
  }
  context.resume().then(() => {
    resumeTries = 0;
  }).catch(() => {});
  resumeTries += 1;
  // iOSなど: ユーザー操作の外で作った AudioContext は resume() しても無音のままになることがある。
  // ユーザーがまさに画面を触っている瞬間（userActivation が有効）なら、Context を作り直す。
  // 新しく作った Context はその場で running になるので、次の音からは鳴る。
  if (resumeTries >= 2 && Boolean(navigator.userActivation?.isActive)) {
    try {
      context.close().catch(() => {});
    } catch {
      /* すでに閉じている */
    }
    context = null;
    masterGain = null;
  }
}

function ensureContext() {
  if (!context) {
    const AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext;
    if (!AudioContextClass) return null;
    context = new AudioContextClass();
    masterGain = context.createGain();
    masterGain.gain.value = 0.5;
    masterGain.connect(context.destination);
  }
  resumeContext();
  return context;
}

/** 設定を反映する（読み込み直後にも呼ぶ） */
export function configure({ bgm, se }) {
  if (typeof bgm === 'boolean') state.bgm = bgm;
  if (typeof se === 'boolean') state.se = se;
  if (!state.bgm) stopBgm();
}

export function isBgmOn() {
  return state.bgm;
}

export function isSeOn() {
  return state.se;
}

function tone({ frequency, duration = 0.16, type = 'triangle', gain = 0.08, delay = 0, slideTo = null }) {
  const audio = ensureContext();
  if (!audio) return;
  const now = audio.currentTime + delay;
  const oscillator = audio.createOscillator();
  const envelope = audio.createGain();
  oscillator.type = type;
  oscillator.frequency.setValueAtTime(frequency, now);
  if (slideTo) oscillator.frequency.exponentialRampToValueAtTime(slideTo, now + duration);
  envelope.gain.setValueAtTime(0.0001, now);
  envelope.gain.exponentialRampToValueAtTime(gain, now + 0.02);
  envelope.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  oscillator.connect(envelope);
  envelope.connect(masterGain);
  oscillator.start(now);
  oscillator.stop(now + duration + 0.02);
}

/** 一致の音程（ペア数に応じて上げる。1→6ペアで 523→587→659→784→880→1047Hz） */
const MATCH_NOTES = [523.25, 587.33, 659.25, 783.99, 880, 1046.5];

let mergeDropPitch = 0;

const SE = {
  tap: () => tone({ frequency: 660, duration: 0.08, type: 'square', gain: 0.05 }),
  /** そろった（2音の和音）。index は0始まり＝何ペア目か */
  match: (index = 0) => {
    const frequency = MATCH_NOTES[Math.min(MATCH_NOTES.length - 1, Math.max(0, Math.round(Number(index) || 0)))];
    // 基音＋完全5度で「そろった」感じを出す（6ペアまで上がる）
    tone({ frequency, duration: 0.16, type: 'triangle', gain: 0.075 });
    tone({ frequency: frequency * 1.5, duration: 0.18, type: 'triangle', gain: 0.05, delay: 0.015 });
  },
  /** ちがった（短い下降2音・error より控えめ） */
  miss: () => {
    tone({ frequency: 392, duration: 0.09, type: 'triangle', gain: 0.04 });
    tone({ frequency: 311, duration: 0.12, type: 'triangle', gain: 0.035, delay: 0.08 });
  },
  /**
   * パーフェクト（ミス0で全ペア・v32）。fanfare とは別の音にする:
   * キラキラ上がる5音 → 高い和音を伸ばす＋しずく2つ（2093 / 2637Hz）。
   */
  perfect: () => {
    [523.25, 659.25, 783.99, 1046.5, 1318.51].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.08, delay: index * 0.075 });
    });
    [1046.5, 1318.51, 1567.98].forEach((frequency, index) => {
      tone({ frequency, duration: 0.9, type: 'triangle', gain: 0.05, delay: 0.42 + index * 0.02 });
    });
    tone({ frequency: 2093, duration: 0.5, type: 'sine', gain: 0.045, delay: 0.46 });
    tone({ frequency: 2637, duration: 0.4, type: 'sine', gain: 0.03, delay: 0.6 });
  },
  /** のこり5秒のクリック（毎秒1回） */
  tick: () => tone({ frequency: 1245, duration: 0.045, type: 'square', gain: 0.032 }),
  /** ジャンプ（v34・上に跳ねる短い2音） */
  jump: () => {
    tone({ frequency: 523.25, duration: 0.07, type: 'square', gain: 0.04, slideTo: 784 });
    tone({ frequency: 1046.5, duration: 0.05, type: 'triangle', gain: 0.03, delay: 0.06 });
  },
  /** 障害物を1つよけた（v34・小気味よいポン） */
  pass: () => tone({ frequency: 987.77, duration: 0.045, type: 'triangle', gain: 0.03 }),
  /**
   * 石ころを取った（v36・低い2音の「ブブー」・約0.35秒）。
   * miss より低くて太い音にして「まちがえた」が伝わるようにする（SEオフなら鳴らない）。
   */
  buzzer: () => {
    tone({ frequency: 165, duration: 0.17, type: 'sawtooth', gain: 0.055 });
    tone({ frequency: 123.47, duration: 0.18, type: 'sawtooth', gain: 0.055, delay: 0.17 });
  },
  /** カウントダウンの合図（v36・「スタート！」の明るい2音） */
  start: () => {
    tone({ frequency: 783.99, duration: 0.09, type: 'square', gain: 0.05 });
    tone({ frequency: 1046.5, duration: 0.16, type: 'triangle', gain: 0.06, delay: 0.09 });
  },
  /**
   * リズムあそびの音階（v38・ドミソド）。周波数は `GAME_CONFIG.rhythm.notes` が持ち、
   * ここは鳴らすだけ（SEオフなら `playSe` が何もしない＝無音でもランプで追える）。
   */
  note: (frequency = 523.25) => {
    const value = Number(frequency);
    if (!Number.isFinite(value) || value <= 0) return;
    tone({ frequency: value, duration: 0.3, type: 'triangle', gain: 0.075 });
    tone({ frequency: value * 2, duration: 0.16, type: 'sine', gain: 0.03, delay: 0.01 });
  },
  care: () => {
    tone({ frequency: 523, duration: 0.1, gain: 0.07 });
    tone({ frequency: 784, duration: 0.12, gain: 0.06, delay: 0.07 });
  },
  coin: () => {
    tone({ frequency: 988, duration: 0.07, type: 'square', gain: 0.05 });
    tone({ frequency: 1319, duration: 0.09, type: 'square', gain: 0.045, delay: 0.06 });
  },
  hatch: () => {
    tone({ frequency: 392, duration: 0.12, gain: 0.07 });
    tone({ frequency: 523, duration: 0.12, gain: 0.07, delay: 0.1 });
    tone({ frequency: 784, duration: 0.2, gain: 0.07, delay: 0.2 });
  },
  fanfare: () => {
    // ファンファーレ風: 上昇アルペジオ → 明るい和音を伸ばす
    [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.18, type: 'triangle', gain: 0.085, delay: index * 0.11 });
    });
    [523.25, 659.25, 783.99].forEach((frequency) => {
      tone({ frequency, duration: 0.85, type: 'triangle', gain: 0.045, delay: 0.5 });
    });
    tone({ frequency: 1567.98, duration: 0.55, type: 'sine', gain: 0.05, delay: 0.52 });
    tone({ frequency: 1046.5, duration: 0.95, type: 'triangle', gain: 0.055, delay: 0.6 });
  },
  stage: () => {
    [523, 659, 784, 1047].forEach((frequency, index) => {
      tone({ frequency, duration: 0.16, gain: 0.07, delay: index * 0.09 });
    });
  },
  error: () => tone({ frequency: 220, duration: 0.18, type: 'sawtooth', gain: 0.05, slideTo: 160 }),
  /** たまごつみつみ（v56）: 落とす（ぷすっ・毎回少し高さを変える） */
  mergeDrop: () => {
    mergeDropPitch = (mergeDropPitch + 1) % 3;
    const base = [300, 340, 270][mergeDropPitch];
    tone({ frequency: base, duration: 0.13, type: 'triangle', gain: 0.16, slideTo: base * 0.4 });
    tone({ frequency: 90, duration: 0.08, gain: 0.12, slideTo: 60 });
  },
  /** たまごつみつみ（v56）: 合成（大きくなるほど高く・きらきら。level は合成後の段） */
  mergePop: (level = 0) => {
    const semitones = [0, 2, 4, 7, 9, 12, 14, 16][Math.min(7, Math.max(0, Math.round(Number(level) || 0)))];
    const frequency = 392 * Math.pow(2, semitones / 12);
    tone({ frequency: frequency * 0.7, duration: 0.12, type: 'triangle', gain: 0.22, slideTo: frequency });
    tone({ frequency: frequency * 2, duration: 0.09, gain: 0.12, delay: 0.05 });
    if (level >= 5) tone({ frequency: frequency * 3, duration: 0.1, gain: 0.08, delay: 0.09 });
  },
  /** たまごつみつみ（v56）: 最大同士の大合体（きらきらアルペジオ） */
  mergeBig: () => {
    [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.16, type: 'triangle', gain: 0.2, delay: index * 0.07 });
    });
    tone({ frequency: 180, duration: 0.3, gain: 0.14, slideTo: 60, delay: 0.28 });
  },
  /** たまごつみつみ（v58）: ペットお助け 成長（ぷるんと上がる） */
  mergeGrow: () => {
    tone({ frequency: 392, duration: 0.12, type: 'triangle', gain: 0.14, slideTo: 659 });
  },
  /** たまごつみつみ（v58）: ペットお助け 消す（ぷちぷち） */
  mergeErase: () => {
    tone({ frequency: 520, duration: 0.07, type: 'square', gain: 0.1 });
    tone({ frequency: 660, duration: 0.07, type: 'square', gain: 0.09, delay: 0.08 });
  },
  /** たまごつみつみ（v58）: ペットお助け 浮かせる（ふわっ） */
  mergeLift: () => {
    tone({ frequency: 260, duration: 0.35, type: 'sine', gain: 0.1, slideTo: 640 });
  },
  /** ばいばいクイズ（v92）: 分裂のひとぽん（index に合わせて 2オクターブまで どんどん上がる） */
  doublePop: (index = 0) => {
    const step = Math.min(24, Math.max(0, Math.round(Number(index) || 0)));
    const frequency = 523.25 * Math.pow(2, (step % 12) / 12) * Math.pow(2, Math.floor(step / 12));
    tone({ frequency, duration: 0.09, type: 'triangle', gain: 0.16 });
    tone({ frequency: frequency * 2, duration: 0.07, gain: 0.07, delay: 0.03 });
  },
  /** ばいばいクイズ（v92）: 大群のふえかた（32匹超の分裂・グリスランドでわっと盛り上げる） */
  doubleSwarm: () => {
    const base = 392;
    for (let index = 0; index < 6; index += 1) {
      tone({ frequency: base * Math.pow(2, index / 6), duration: 0.12, type: 'triangle', gain: 0.09, delay: index * 0.05 });
    }
    tone({ frequency: base * 2, duration: 0.5, type: 'sine', gain: 0.06, slideTo: base * 4 });
  },
  /** ばいばいクイズ（v91）: 正解チャイム（ピンポンと上がる） */
  doubleOk: () => {
    tone({ frequency: 659.25, duration: 0.1, type: 'triangle', gain: 0.2 });
    tone({ frequency: 987.77, duration: 0.18, type: 'triangle', gain: 0.2, delay: 0.09 });
  },
  /** たまごつみつみ（v56）: あふれておわり（ぼよーん） */
  mergeOver: () => {
    tone({ frequency: 420, duration: 0.5, type: 'sawtooth', gain: 0.14, slideTo: 90 });
    tone({ frequency: 260, duration: 0.55, gain: 0.1, slideTo: 70, delay: 0.08 });
  },
  /**
   * ずかんの なきごえ（v42）。種ごとのパラメータは `js/game/dex.js` の `cryParams()` が持ち、
   * ここは既存の `tone()` で鳴らすだけ（音源ファイル0・precache不要・新規通信なし）。
   * SEオフは `playSe` が早期 return するので無音。パラメータが壊れていても例外を投げない。
   */
  cry: (params = {}) => {
    const wave = ['square', 'triangle', 'sawtooth', 'sine'].includes(params.wave) ? params.wave : 'triangle';
    const base = Number(params.base);
    if (!Number.isFinite(base) || base <= 0) return;
    const count = Math.max(1, Math.min(6, Math.round(Number(params.notes)) || 1));
    const gap = Math.max(60, Math.min(300, Number(params.gap) || 120));
    const slide = Number(params.slide) || 0;
    for (let index = 0; index < count; index += 1) {
      const frequency = Math.max(120, base * (1 + (index % 2 === 1 ? 0.18 : 0)) + (index === count - 1 ? slide : 0));
      tone({
        frequency,
        duration: (gap / 1000) * 0.92,
        type: wave,
        gain: 0.07,
        delay: (index * gap) / 1000,
      });
    }
  },
  /** ばいばいクイズ（v107）: 桁の単位ごとの専用メロディ（十〜無量大数の20種。まろやかな三角波・正弦波のみで、単位が上がるほど旋律が長くなる） */
  ms10: () => {
    tone({ frequency: 523.25, duration: 0.12, type: 'triangle', gain: 0.07 });
    tone({ frequency: 659.25, duration: 0.16, type: 'triangle', gain: 0.07, delay: 0.09 });
  },
  ms100: () => {
    [523.25, 659.25, 783.99].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.07, delay: index * 0.08 });
    });
  },
  ms1000: () => {
    [392, 523.25, 659.25].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.07, delay: index * 0.09 });
    });
  },
  ms1man: () => {
    [523.25, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.085 });
    });
    tone({ frequency: 261.63, duration: 0.5, type: 'sine', gain: 0.05 });
  },
  ms1oku: () => {
    [659.25, 783.99, 1046.5, 880].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.085 });
    });
    tone({ frequency: 329.63, duration: 0.55, type: 'sine', gain: 0.05, delay: 0.08 });
  },
  ms1chou: () => {
    [523.25, 587.33, 659.25, 783.99, 880].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.075, delay: index * 0.075 });
    });
  },
  ms1kei: () => {
    [440, 523.25, 659.25, 783.99, 880].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.08 });
    });
    tone({ frequency: 880, duration: 0.7, type: 'sine', gain: 0.045, delay: 0.44 });
  },
  ms1gai: () => {
    [523.25, 659.25, 783.99, 880, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.075 });
    });
    tone({ frequency: 1046.5, duration: 0.8, type: 'sine', gain: 0.04, delay: 0.46 });
  },
  ms1jo: () => {
    [523.25, 659.25, 523.25, 783.99, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.075, delay: index * 0.08 });
    });
  },
  ms1jou: () => {
    [587.33, 783.99, 880, 1046.5, 1174.66].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.075, delay: index * 0.075 });
    });
    tone({ frequency: 293.66, duration: 0.6, type: 'sine', gain: 0.045 });
  },
  ms1kou: () => {
    [659.25, 587.33, 523.25, 659.25, 783.99].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.075, delay: index * 0.08 });
    });
  },
  ms1kan: () => {
    [392, 440, 523.25, 587.33, 659.25].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.08 });
    });
  },
  ms1sei: () => {
    [523.25, 659.25, 587.33, 783.99].forEach((frequency, index) => {
      tone({ frequency, duration: 0.13, type: 'triangle', gain: 0.075, delay: index * 0.085 });
    });
    tone({ frequency: 392, duration: 0.55, type: 'sine', gain: 0.045 });
  },
  ms1sai: () => {
    [783.99, 880, 1046.5, 1174.66, 1318.51].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.07, delay: index * 0.07 });
    });
  },
  ms1goku: () => {
    tone({ frequency: 523.25, duration: 0.18, type: 'triangle', gain: 0.08 });
    tone({ frequency: 783.99, duration: 0.22, type: 'triangle', gain: 0.08, delay: 0.14 });
    tone({ frequency: 1046.5, duration: 0.9, type: 'sine', gain: 0.05, delay: 0.3 });
  },
  ms1gousha: () => {
    [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66].forEach((frequency, index) => {
      tone({ frequency, duration: 0.11, type: 'triangle', gain: 0.07, delay: index * 0.07 });
    });
  },
  ms1asougi: () => {
    [1046.5, 880, 783.99, 659.25, 783.99, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.07, delay: index * 0.08 });
    });
  },
  ms1nayuta: () => {
    [659.25, 783.99, 880, 1046.5, 1174.66, 1318.51].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.07, delay: index * 0.075 });
    });
    tone({ frequency: 329.63, duration: 0.7, type: 'sine', gain: 0.045 });
  },
  ms1fukashigi: () => {
    [440, 523.25, 659.25, 880, 1046.5].forEach((frequency, index) => {
      tone({ frequency, duration: 0.14, type: 'triangle', gain: 0.075, delay: index * 0.09 });
    });
    tone({ frequency: 1760, duration: 0.7, type: 'sine', gain: 0.035, delay: 0.5 });
  },
  ms1muryou: () => {
    [523.25, 587.33, 659.25, 783.99, 880, 1046.5, 1174.66, 1318.51].forEach((frequency, index) => {
      tone({ frequency, duration: 0.12, type: 'triangle', gain: 0.07, delay: index * 0.08 });
    });
    tone({ frequency: 261.63, duration: 1.2, type: 'sine', gain: 0.05 });
    tone({ frequency: 2093, duration: 0.9, type: 'sine', gain: 0.035, delay: 0.72 });
  },
  /** ばいばいクイズ（v103）: プレイ中のしんきろく音（キラキラ上がってポーン） */
  newRecord: () => {
    [783.99, 987.77, 1174.66, 1567.98].forEach((frequency, index) => {
      tone({ frequency, duration: 0.09, type: 'sine', gain: 0.07, delay: index * 0.06 });
    });
    tone({ frequency: 2093, duration: 0.6, type: 'triangle', gain: 0.07, delay: 0.28 });
    tone({ frequency: 2637, duration: 0.5, type: 'sine', gain: 0.04, delay: 0.34 });
  },

};

export function playSe(name, ...args) {
  if (!state.se) return;
  const fn = SE[name];
  if (!fn) return;
  try {
    fn(...args);
  } catch {
    /* 音まわりの例外であそびを止めない */
  }
}

/** BGM: ゆるいペンタトニックのループ */
const BGM_NOTES = [523.25, 587.33, 659.25, 783.99, 880, 783.99, 659.25, 587.33];

export function startBgm() {
  if (bgmTimer || !state.bgm) return;
  const audio = ensureContext();
  if (!audio) return;
  bgmStep = 0;
  bgmTimer = setInterval(() => {
    if (!state.bgm) return;
    const note = BGM_NOTES[bgmStep % BGM_NOTES.length];
    tone({ frequency: note, duration: 0.5, type: 'sine', gain: 0.028 });
    if (bgmStep % 4 === 0) tone({ frequency: note / 2, duration: 0.7, type: 'sine', gain: 0.02 });
    bgmStep += 1;
  }, 620);
}

export function stopBgm() {
  if (bgmTimer) clearInterval(bgmTimer);
  bgmTimer = null;
}

export function setBgm(enabled) {
  state.bgm = Boolean(enabled);
  if (state.bgm) startBgm();
  else stopBgm();
}

export function setSe(enabled) {
  state.se = Boolean(enabled);
}

/** 最初のユーザー操作で呼ぶ（自動再生制限の解除とBGM開始） */
export function unlockAudio() {
  ensureContext();
  if (state.bgm) startBgm();
}

/**
 * v62: 最初のタップで確実に音を出すための解錠リスナー。
 * iOSなどでは pointerdown だけでは「ユーザー操作」として認められないことがあり、
 * 卵落とし（pointerup で鳴らす）がずっと無音になる case があった。
 * click / touchend / pointerup / keydown のいずれかが来た瞬間に、
 * suspended な AudioContext を作り直して、その操作の中で解錠する。
 * 以後は背景復帰などで止まった音も、次のタップで自動で復帰する。
 */
let unlockInstalled = false;
let lastUnlockAt = 0;

function audioUnlockListener() {
  const now = Date.now();
  if (now - lastUnlockAt < 250) return;
  lastUnlockAt = now;
  try {
    if (context && context.state !== 'running') {
      try {
        context.close().catch(() => {});
      } catch {
        /* すでに閉じている */
      }
      context = null;
      masterGain = null;
    }
    ensureContext();
    if (state.bgm) startBgm();
  } catch {
    /* 解錠に失敗してもあそびを止めない */
  }
}

export function installAudioUnlock() {
  if (unlockInstalled || typeof document === 'undefined') return;
  unlockInstalled = true;
  for (const type of ['pointerup', 'touchend', 'click', 'keydown']) {
    document.addEventListener(type, audioUnlockListener, { capture: true, passive: true });
  }
}

installAudioUnlock();

import { COLOR_PRESETS } from './colorPickerModal.js';
import {
  ALL_BRIEFS,
  getBriefsForPalette,
  getBriefById,
  getPalettePreset,
} from './aiDirectorBriefs.js';

const STORAGE_KEY = 'tga_ai_director_v1';
const TRANSFER_FLAG_KEY = 'tga_ai_director_transferring';
const MAX_HISTORY = 5;
const MIN_MOVES_PER_MODE = 5;
const MAX_MOVES_PER_MODE = 8;
const SLIDER_INF_VAL = 31; // 1..30 = minutes, 31 = Infinity

const IS_MOBILE =
  typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900));

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function pickRandomBrief(excludePalette = null) {
  const pool = excludePalette
    ? ALL_BRIEFS.filter((b) => b.palette !== excludePalette)
    : ALL_BRIEFS;
  const list = pool.length > 0 ? pool : ALL_BRIEFS;
  return list[Math.floor(Math.random() * list.length)];
}

function defaultState() {
  const opening = pickRandomBrief();
  return {
    enabled: false,
    paused: false,
    completed: false,
    useLlm: !IS_MOBILE,
    durationMin: 0, // 0 = Infinity, 1..30 = minutes
    elapsedSec: 0,
    paletteName: opening.palette,
    briefId: opening.id,
    paletteMoveCount: 0,
    moveCount: 0,
    modeMoveCount: 0,
    visitedModes: [],
    targetMoves: opening.policy.targetMoves,
    history: [], // Rolling last 5 moves with measured physics & canvas outcomes
    learned: {
      modeScores: { pendulum: 0.6, drop: 0.6, spin: 0.6 },
      forceOffset: 0,
      heightOffset: 0,
      rpmOffset: 0,
      viscosityOffset: 0,
      lastAzimuth: 90,
      lastDropZone: 'center',
      recentColors: [],
    },
    pendingMove: null,
    lastMove: null,
    lastNote: 'Set duration and press Start.',
  };
}

function loadPersistedState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    const base = defaultState();
    return {
      ...base,
      ...parsed,
      learned: {
        ...base.learned,
        ...(parsed.learned || {}),
        modeScores: {
          ...base.learned.modeScores,
          ...(parsed.learned?.modeScores || {}),
        },
      },
      history: Array.isArray(parsed.history) ? parsed.history.slice(-MAX_HISTORY) : [],
    };
  } catch {
    return defaultState();
  }
}

function savePersistedState(state) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota errors
  }
}

// Reusable 64x64 offscreen sampler for <1ms live canvas coverage & spatial analysis
let _sampleCanvas = null;
let _sampleCtx = null;

export function analyzeCanvasTelemetry(sourceCanvas) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
    return {
      coveragePct: 0,
      negativeSpacePct: 100,
      centerDensity: 0,
      edgeDensity: 0,
      quadrants: { nw: 0, ne: 0, se: 0, sw: 0 },
      topHalf: 0,
      bottomHalf: 0,
    };
  }
  const S = 64;
  if (!_sampleCanvas) {
    _sampleCanvas = document.createElement('canvas');
    _sampleCanvas.width = S;
    _sampleCanvas.height = S;
    _sampleCtx = _sampleCanvas.getContext('2d', { willReadFrequently: true });
  }
  _sampleCtx.clearRect(0, 0, S, S);
  _sampleCtx.drawImage(sourceCanvas, 0, 0, S, S);
  const data = _sampleCtx.getImageData(0, 0, S, S).data;

  let painted = 0;
  let centerPainted = 0, centerTotal = 0;
  let edgePainted = 0, edgeTotal = 0;
  let nwP = 0, neP = 0, seP = 0, swP = 0;
  let topP = 0, botP = 0;
  const half = S * 0.5;
  const qTotal = half * half;

  for (let y = 0; y < S; y++) {
    const ny = (y + 0.5 - half) / half;
    for (let x = 0; x < S; x++) {
      const nx = (x + 0.5 - half) / half;
      const a = data[(y * S + x) * 4 + 3];
      const isPainted = a > 24 ? 1 : 0;
      painted += isPainted;

      const r = Math.hypot(nx, ny);
      if (r < 0.45) {
        centerTotal++;
        centerPainted += isPainted;
      } else {
        edgeTotal++;
        edgePainted += isPainted;
      }

      if (y < half) {
        topP += isPainted;
        if (x < half) nwP += isPainted;
        else neP += isPainted;
      } else {
        botP += isPainted;
        if (x < half) swP += isPainted;
        else seP += isPainted;
      }
    }
  }

  const total = S * S;
  const coveragePct = (painted / total) * 100;
  return {
    coveragePct,
    negativeSpacePct: 100 - coveragePct,
    centerDensity: centerTotal > 0 ? (centerPainted / centerTotal) * 100 : 0,
    edgeDensity: edgeTotal > 0 ? (edgePainted / edgeTotal) * 100 : 0,
    quadrants: {
      nw: (nwP / qTotal) * 100,
      ne: (neP / qTotal) * 100,
      se: (seP / qTotal) * 100,
      sw: (swP / qTotal) * 100,
    },
    topHalf: (topP / (total * 0.5)) * 100,
    bottomHalf: (botP / (total * 0.5)) * 100,
  };
}

function chooseModeAdaptive(brief, state, telemetry, currentMode) {
  // Hard rule: complete at least 5 impressions in the current mode before switching!
  const inMode = state.modeMoveCount || 0;
  if (inMode < MIN_MOVES_PER_MODE) {
    return currentMode;
  }

  // Once >= 5 impressions are complete, decide whether to transition to a new mode
  // (balanced probability from 5..7, guaranteed transition at 8+ so composition evolves across modes)
  const switchProb =
    inMode >= MAX_MOVES_PER_MODE ? 1.0 : inMode === 7 ? 0.80 : inMode === 6 ? 0.55 : 0.35;
  if (Math.random() > switchProb) {
    return currentMode;
  }

  const p = brief.policy;
  const otherModes = ['pendulum', 'drop', 'spin'].filter((m) => m !== currentMode);
  const visited = Array.isArray(state.visitedModes) ? state.visitedModes : [];
  const unvisitedOthers = otherModes.filter((m) => !visited.includes(m));

  // If only one mode hasn't been visited yet in this cycle (e.g. Spin), guarantee we visit it!
  if (unvisitedOthers.length === 1) {
    return unvisitedOthers[0];
  }

  const candidateModes = unvisitedOthers.length > 0 ? unvisitedOthers : otherModes;
  const scores = candidateModes.map((m) => {
    // Healthy floor weight for all 3 modes so Pendulum, Drop, and Spin all get real canvas time
    const base = Math.max(0.28, p.modeWeights[m] ?? 0.33);
    const learnedReward = state.learned.modeScores[m] ?? 0.6;
    const recentFails = state.history.slice(-2).filter((h) => h.mode === m && !h.worked).length;
    const failPenalty = recentFails >= 2 ? 0.55 : 1.0;
    return base * (0.55 + learnedReward * 0.7) * failPenalty;
  });

  const sum = scores.reduce((a, b) => a + b, 0);
  if (sum <= 0) return candidateModes[0];
  let r = Math.random() * sum;
  for (let i = 0; i < candidateModes.length; i++) {
    r -= scores[i];
    if (r <= 0) return candidateModes[i];
  }
  return candidateModes[0];
}

function chooseColorIdx(brief, state, paletteTins) {
  const n = Math.max(1, paletteTins.length);
  const progress = state.moveCount / Math.max(1, state.targetMoves);
  const strat = brief.policy.colorStrategy;
  const recent = state.learned.recentColors || [];

  if (strat === 'warm-to-cool') {
    return clamp(Math.floor(progress * n), 0, n - 1);
  }
  if (strat === 'dark-base-bright-top') {
    if (progress < 0.55) {
      return state.moveCount % Math.max(1, Math.floor(n * 0.5));
    }
    const start = Math.floor(n * 0.5);
    return start + (state.moveCount % Math.max(1, n - start));
  }
  if (strat === 'contrast') {
    const last = recent.length > 0 ? recent[recent.length - 1] : -1;
    const offset = Math.max(1, Math.floor(n / 2));
    return last >= 0 ? (last + offset + (state.moveCount % 2)) % n : 0;
  }

  // Avoid immediate repeats while covering full palette
  const candidates = [];
  for (let i = 0; i < n; i++) {
    if (!recent.slice(-2).includes(i)) candidates.push(i);
  }
  const pool = candidates.length > 0 ? candidates : Array.from({ length: n }, (_, i) => i);
  return pool[Math.floor(Math.random() * pool.length)];
}

function chooseDropZone(brief, state, telemetry) {
  const pl = brief.policy.placement;
  if (pl === 'center' || pl === 'rings') return 'center';
  if (pl === 'corner') return 'nw';
  if (pl === 'bottom') return state.moveCount % 2 === 0 ? 'sw' : 'se';
  if (pl === 'edges') return 'edge';
  if (pl === 'quadrants') {
    // Pick least-covered quadrant so each quadrant gets distinct colour blocking!
    const qEntries = Object.entries(telemetry.quadrants);
    qEntries.sort((a, b) => a[1] - b[1]);
    return qEntries[0][0];
  }
  return 'scatter';
}

function buildAdaptiveMove(brief, state, telemetry, paletteTins, currentMode) {
  const p = brief.policy;
  const progress = (state.moveCount % Math.max(1, state.targetMoves)) / Math.max(1, state.targetMoves);
  const mode = chooseModeAdaptive(brief, state, telemetry, currentMode);
  const colorIdx = chooseColorIdx(brief, state, paletteTins);

  // Force with online reinforcement offset
  let force = p.forceRange[0] + Math.random() * (p.forceRange[1] - p.forceRange[0]);
  if (p.sequenceHint === 'calm-then-finale' && progress >= 0.72) force = 0.94;
  force = clamp(force + state.learned.forceOffset, 0.15, 1.0);

  // Pendulum impact height (0.50m low legs .. 1.32m upper chest)
  let height = 0.85;
  if (p.heightBias === 'low') height = 0.56 + Math.random() * 0.20;
  else if (p.heightBias === 'high') height = 1.05 + Math.random() * 0.24;
  else if (p.heightBias === 'varied') height = 0.55 + Math.random() * 0.72;
  else height = 0.78 + Math.random() * 0.24;
  height = clamp(height + state.learned.heightOffset, 0.48, 1.38);

  // Pendulum azimuth
  let azimuth;
  if (p.placement === 'directional') {
    const baseAz = state.learned.lastAzimuth || 90;
    azimuth = (baseAz + (Math.random() - 0.5) * 20 + 360) % 360;
  } else {
    azimuth = Math.round(((state.learned.lastAzimuth || 0) + 75 + Math.random() * 140) % 360);
  }

  // Drop zone
  const dropZone = chooseDropZone(brief, state, telemetry);

  // Spin RPM, direction & paint viscosity (0.0 Fluid .. 0.5 Gloss .. 1.0 Thick)
  let spinRpm = p.spinRpmRange[0] + Math.random() * (p.spinRpmRange[1] - p.spinRpmRange[0]);
  if (p.sequenceHint === 'spin-high-to-low') {
    spinRpm = p.spinRpmRange[1] - progress * (p.spinRpmRange[1] - p.spinRpmRange[0]);
  }
  spinRpm = Math.round(clamp(spinRpm + state.learned.rpmOffset, 8, 60));
  const spinDir = state.moveCount % 3 === 0 ? -1 : 1;

  const txt = `${brief.title} ${brief.prompt}`.toLowerCase();
  let viscosity = 0.30 + Math.random() * 0.35;
  if (/magma|molten|thick|clay|concrete|mud|velvet|heavy|monolithic|puddle|swamp/.test(txt)) {
    viscosity = 0.68 + Math.random() * 0.28;
  } else if (/ink|water|rain|mist|airy|speckle|flicker|tendril|whip|streak|splatter|spray|fog/.test(txt)) {
    viscosity = 0.05 + Math.random() * 0.26;
  }
  viscosity = +clamp(viscosity + (state.learned.viscosityOffset || 0), 0.02, 0.98).toFixed(2);

  const lastEntry = state.history[state.history.length - 1];
  const learnCue = lastEntry
    ? lastEntry.worked
      ? `Building on move #${lastEntry.moveNum} (${lastEntry.mode} +${lastEntry.physics.coverageDelta.toFixed(1)}%).`
      : `Adapting after weak move #${lastEntry.moveNum} (${lastEntry.lesson}).`
    : `Opening "${brief.title}" with ${mode}.`;

  return {
    moveNum: state.moveCount + 1,
    mode,
    colorIdx,
    colorHex: paletteTins[colorIdx] || paletteTins[0] || '#e01e26',
    force: +force.toFixed(2),
    height: +height.toFixed(2),
    azimuth: Math.round(azimuth),
    dropZone,
    spinRpm,
    spinDir,
    viscosity,
    reason: learnCue,
    source: 'adaptive',
  };
}

function mergeLlmDecision(baseMove, llmRaw, brief, paletteTins, state, currentMode) {
  if (!llmRaw || typeof llmRaw !== 'object') return baseMove;
  const p = brief.policy;
  const validModes = ['pendulum', 'drop', 'spin'];
  let mode = validModes.includes(llmRaw.mode) ? llmRaw.mode : baseMove.mode;
  // Enforce >= 5 impressions in current mode before switching, and respect scheduled mode switches
  const inMode = state.modeMoveCount || 0;
  if (inMode < MIN_MOVES_PER_MODE) {
    mode = currentMode;
  } else if (baseMove.mode !== currentMode) {
    // Follow the Director's scheduled mode transition (ensures Pendulum, Drop & Spin all get visited)
    mode = baseMove.mode;
  } else if (inMode >= MAX_MOVES_PER_MODE && mode === currentMode) {
    mode = baseMove.mode;
  }

  const n = Math.max(1, paletteTins.length);
  const colorIdx =
    Number.isInteger(llmRaw.colorIdx) && llmRaw.colorIdx >= 0 && llmRaw.colorIdx < n
      ? llmRaw.colorIdx
      : baseMove.colorIdx;

  const force =
    typeof llmRaw.force === 'number' && Number.isFinite(llmRaw.force)
      ? +clamp(llmRaw.force, Math.max(0.15, p.forceRange[0] - 0.12), Math.min(1.0, p.forceRange[1] + 0.12)).toFixed(2)
      : baseMove.force;

  const height =
    typeof llmRaw.height === 'number' && Number.isFinite(llmRaw.height)
      ? +clamp(llmRaw.height, 0.48, 1.38).toFixed(2)
      : baseMove.height;

  const azimuth =
    typeof llmRaw.azimuth === 'number' && Number.isFinite(llmRaw.azimuth)
      ? Math.round(((llmRaw.azimuth % 360) + 360) % 360)
      : baseMove.azimuth;

  const validZones = ['center', 'nw', 'ne', 'se', 'sw', 'edge', 'scatter'];
  const dropZone = validZones.includes(llmRaw.dropZone) ? llmRaw.dropZone : baseMove.dropZone;

  const spinRpm =
    typeof llmRaw.spinRpm === 'number' && Number.isFinite(llmRaw.spinRpm)
      ? Math.round(clamp(llmRaw.spinRpm, 8, 60))
      : baseMove.spinRpm;

  const spinDir = llmRaw.spinDir === -1 || llmRaw.spinDir === 1 ? llmRaw.spinDir : baseMove.spinDir;
  const viscosity =
    typeof llmRaw.viscosity === 'number' && Number.isFinite(llmRaw.viscosity)
      ? +clamp(llmRaw.viscosity, 0.02, 0.98).toFixed(2)
      : baseMove.viscosity;
  const reason =
    typeof llmRaw.reason === 'string' && llmRaw.reason.trim().length > 4
      ? llmRaw.reason.trim().slice(0, 120)
      : baseMove.reason;

  return {
    ...baseMove,
    mode,
    colorIdx,
    colorHex: paletteTins[colorIdx] || baseMove.colorHex,
    force,
    height,
    azimuth,
    dropZone,
    spinRpm,
    spinDir,
    viscosity,
    reason,
    source: 'llm',
  };
}

function evaluateAndLearn(state, brief, move, physicsOutcome, telBefore, telAfter) {
  const impactSpeed = Number(physicsOutcome?.impactSpeed || 0);
  const launchDist = Number(physicsOutcome?.launchDist || 0);
  const covBefore = telBefore?.coveragePct || 0;
  const covAfter = telAfter?.coveragePct || 0;
  const covDelta = Math.max(0, covAfter - covBefore);
  const centerDelta = (telAfter?.centerDensity || 0) - (telBefore?.centerDensity || 0);
  const edgeDelta = (telAfter?.edgeDensity || 0) - (telBefore?.edgeDensity || 0);

  const p = brief.policy;
  const desiredDeltaPerMove = (p.targetCoverage * 100) / Math.max(4, p.targetMoves);

  // Score move effectiveness (0..100) against physics energy + brief coverage & spatial goals
  let score = 45;
  if (covDelta >= desiredDeltaPerMove * 0.45 && covDelta <= desiredDeltaPerMove * 2.4) {
    score += 28;
  } else if (covDelta > 0.35) {
    score += 12;
  } else {
    score -= 22;
  }

  if (move.mode === 'pendulum') {
    if (impactSpeed >= 3.0) score += 16;
    else if (impactSpeed < 1.2) score -= 24;
    if (launchDist >= 1.8) score += 8;
  } else if (move.mode === 'drop') {
    if (impactSpeed >= 2.2) score += 14;
  } else if (move.mode === 'spin') {
    if (edgeDelta > 0.3 || launchDist > 2.0) score += 16;
  }

  if (p.placement === 'center' && centerDelta > edgeDelta) score += 8;
  if ((p.placement === 'edges' || p.placement === 'rings') && edgeDelta > 0.2) score += 8;
  if (covAfter > p.targetCoverage * 100 + 12) score -= 18; // Overshot negative-space brief

  score = Math.round(clamp(score, 5, 100));
  const worked = score >= 55;

  // Generate concise lesson & update online reinforcement weights
  let lesson = '';
  const L = state.learned;
  L.modeScores[move.mode] = +(0.65 * (L.modeScores[move.mode] ?? 0.6) + 0.35 * (score / 100)).toFixed(3);
  L.lastAzimuth = move.azimuth;
  L.lastDropZone = move.dropZone;
  L.recentColors = [...(L.recentColors || []), move.colorIdx].slice(-4);

  if (covDelta < desiredDeltaPerMove * 0.35) {
    L.forceOffset = +clamp(L.forceOffset + 0.08, -0.25, 0.25).toFixed(3);
    if (move.mode === 'pendulum' && impactSpeed < 2.0) {
      L.heightOffset = +clamp(L.heightOffset + (0.92 - move.height) * 0.35, -0.25, 0.25).toFixed(3);
      lesson = `Glancing hit (${impactSpeed.toFixed(1)} m/s, +${covDelta.toFixed(1)}%) — boosting force & centering height`;
    } else {
      lesson = `Light mark (+${covDelta.toFixed(1)}%) — increasing force next move`;
    }
  } else if (covAfter > p.targetCoverage * 100 + 8) {
    L.forceOffset = +clamp(L.forceOffset - 0.09, -0.25, 0.25).toFixed(3);
    lesson = `Heavy coverage (${covAfter.toFixed(0)}%) — dialing force down for negative space`;
  } else if (move.mode === 'spin' && edgeDelta < 0.15) {
    L.rpmOffset = Math.round(clamp(L.rpmOffset + 5, -15, 15));
    L.viscosityOffset = +clamp((L.viscosityOffset || 0) - 0.10, -0.35, 0.35).toFixed(3);
    lesson = `Tight spin (+${covDelta.toFixed(1)}%) — raising RPM & thinning paint for wider fling`;
  } else {
    L.forceOffset = +(L.forceOffset * 0.85).toFixed(3);
    L.viscosityOffset = +((L.viscosityOffset || 0) * 0.85).toFixed(3);
    lesson = `Effective ${move.mode} (${impactSpeed.toFixed(1)} m/s, +${covDelta.toFixed(1)}%) — reinforced`;
  }

  const entry = {
    moveNum: move.moveNum,
    mode: move.mode,
    colorIdx: move.colorIdx,
    colorHex: move.colorHex,
    params: {
      force: move.force,
      height: move.height,
      azimuth: move.azimuth,
      dropZone: move.dropZone,
      spinRpm: move.spinRpm,
      spinDir: move.spinDir,
      viscosity: move.viscosity,
    },
    physics: {
      impactSpeed: +impactSpeed.toFixed(2),
      launchDist: +launchDist.toFixed(2),
      coverageBefore: +covBefore.toFixed(1),
      coverageAfter: +covAfter.toFixed(1),
      coverageDelta: +covDelta.toFixed(1),
      centerDelta: +centerDelta.toFixed(1),
      edgeDelta: +edgeDelta.toFixed(1),
    },
    score,
    worked,
    lesson,
  };

  state.history = [...state.history, entry].slice(-MAX_HISTORY);
  state.moveCount = move.moveNum;
  state.lastMove = move;
  state.lastNote = lesson;
  return entry;
}

function injectDirectorStyles() {
  if (document.getElementById('ai-director-styles')) return;
  const style = document.createElement('style');
  style.id = 'ai-director-styles';
  style.textContent = `
    #ai-director-panel {
      position: fixed;
      top: 16px;
      right: 16px;
      width: 210px;
      max-width: calc(100vw - 32px);
      z-index: 55;
      background: #ffffff;
      border: 1px solid #d4d4d8;
      border-radius: 4px;
      color: #18181b;
      font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      font-size: 11.5px;
      overflow: hidden;
    }
    #ai-director-panel.collapsed {
      width: auto;
    }
    #ai-director-panel.collapsed .aid-body {
      display: none;
    }
    .aid-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 7px 10px;
      border-bottom: 1px solid #e4e4e7;
      cursor: pointer;
      user-select: none;
    }
    #ai-director-panel.collapsed .aid-header {
      border-bottom: none;
    }
    .aid-title-wrap {
      display: flex;
      align-items: center;
      gap: 6px;
      font-weight: 700;
      letter-spacing: 0.06em;
      font-size: 10.5px;
      color: #18181b;
    }
    .aid-badge {
      font-size: 9px;
      font-weight: 600;
      padding: 1px 5px;
      border-radius: 3px;
      background: #f4f4f5;
      border: 1px solid #d4d4d8;
      color: #52525b;
    }
    .aid-badge.ready {
      background: #f0fdf4;
      border-color: #bbf7d0;
      color: #15803d;
    }
    .aid-badge.running {
      background: #fefce8;
      border-color: #fde047;
      color: #854d0e;
    }
    .aid-toggle-btn {
      width: 22px;
      height: 22px;
      border-radius: 3px;
      border: 1px solid #d4d4d8;
      background: #f4f4f5;
      color: #18181b;
      font-size: 13px;
      cursor: pointer;
      line-height: 1;
      padding: 0;
    }
    .aid-toggle-btn:hover { background: #e4e4e7; }
    .aid-body {
      padding: 8px 10px 9px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .aid-row {
      display: flex;
      gap: 5px;
      align-items: center;
    }
    .aid-select {
      flex: 1;
      min-width: 0;
      background: #f4f4f5;
      color: #18181b;
      border: 1px solid #d4d4d8;
      border-radius: 3px;
      padding: 4px 6px;
      font-size: 11px;
      outline: none;
    }
    .aid-btn {
      flex: 1;
      background: #f4f4f5;
      color: #18181b;
      border: 1px solid #d4d4d8;
      border-radius: 3px;
      padding: 5px 7px;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
    }
    .aid-btn:hover { background: #e4e4e7; }
    .aid-btn.primary {
      background: #18181b;
      border-color: #18181b;
      color: #ffffff;
    }
    .aid-btn.primary:hover { background: #27272a; }
    .aid-btn.icon-only {
      flex: 0 0 auto;
      padding: 4px 7px;
    }
    .aid-slider-box {
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .aid-slider-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 10px;
      font-weight: 600;
      color: #52525b;
    }
    .aid-slider-head strong {
      color: #18181b;
      font-variant-numeric: tabular-nums;
    }
    .aid-slider {
      width: 100%;
      accent-color: #18181b;
      cursor: pointer;
    }
    .aid-meta-line {
      font-size: 10.5px;
      font-weight: 600;
      color: #18181b;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .aid-status-line {
      font-size: 10px;
      line-height: 1.3;
      color: #71717a;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
  `;
  document.head.appendChild(style);
}

/**
 * Initializes the autonomous In-Browser AI Director across Pendulum, Drop, and Spin studios.
 */
export function initAiDirector(adapter) {
  injectDirectorStyles();
  const state = loadPersistedState();

  let worker = null;
  let llmStatus = state.useLlm ? 'idle' : 'off';
  let llmDetail = state.useLlm ? 'Adaptive AI (LLM idle)' : 'Adaptive AI';
  let reqSeq = 0;
  const pendingWorkerReqs = new Map();
  let moveInFlight = false;
  let stepOnceRequested = false;
  let destroyed = false;

  function ensureWorker() {
    if (worker || !state.useLlm) return;
    try {
      worker = new Worker(new URL('./aiDirectorWorker.js', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => {
        const msg = e.data || {};
        if (msg.type === 'status') {
          llmStatus = msg.status;
          llmDetail = msg.detail || msg.status;
          if (msg.status === 'ready' || msg.status === 'error') {
            console.log(`%c[AI Director] 🤖 ${llmDetail}`, msg.status === 'ready' ? 'color:#15803d;font-weight:bold' : 'color:#b45309');
          }
          renderHud();
        } else if (msg.type === 'decision') {
          const cb = pendingWorkerReqs.get(msg.id);
          if (cb) {
            pendingWorkerReqs.delete(msg.id);
            cb({ decision: msg.decision || null, rawText: msg.rawText || '', error: msg.error || null });
          }
        }
      };
      worker.onerror = (err) => {
        console.warn('[aiDirector] Worker error, falling back to Adaptive AI:', err);
        llmStatus = 'error';
        llmDetail = 'Adaptive AI (LLM fallback)';
        renderHud();
      };
      const baseUrl = new URL('./', window.location.href).href;
      worker.postMessage({ type: 'init', baseUrl });
    } catch (err) {
      console.warn('[aiDirector] Could not start LLM worker:', err);
      llmStatus = 'error';
      llmDetail = 'Adaptive AI';
    }
  }

  function queryLlm(payload, timeoutMs = 7000) {
    if (!worker || !state.useLlm || llmStatus !== 'ready') {
      return Promise.resolve(null);
    }
    const id = ++reqSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingWorkerReqs.delete(id);
        resolve(null);
      }, timeoutMs);
      pendingWorkerReqs.set(id, (decision) => {
        clearTimeout(timer);
        resolve(decision);
      });
      worker.postMessage({ type: 'decide', id, payload });
    });
  }

  // Build ultra-basic right-side Director HUD (Duration 1 min..∞ + Start/Pause/Reset/Save)
  let panel = document.getElementById('ai-director-panel');
  if (panel) panel.remove();
  panel = document.createElement('div');
  panel.id = 'ai-director-panel';
  if (IS_MOBILE && !state.enabled) panel.classList.add('collapsed');
  const initSliderVal = state.durationMin > 0 ? clamp(state.durationMin, 1, 30) : SLIDER_INF_VAL;
  panel.innerHTML = `
    <div class="aid-header" id="aid-header">
      <div class="aid-title-wrap">
        <span>AI DIRECTOR</span>
        <span class="aid-badge" id="aid-badge">IDLE</span>
      </div>
      <button type="button" class="aid-toggle-btn" id="aid-collapse-btn" title="Toggle Director panel">${IS_MOBILE && !state.enabled ? '+' : '−'}</button>
    </div>
    <div class="aid-body">
      <div class="aid-slider-box">
        <div class="aid-slider-head">
          <span>DURATION</span>
          <strong id="aid-dur-val">${state.durationMin > 0 ? `${state.durationMin} min` : '∞'}</strong>
        </div>
        <input id="aid-dur-slider" class="aid-slider" type="range" min="1" max="${SLIDER_INF_VAL}" step="1" value="${initSliderVal}" />
      </div>
      <div class="aid-row">
        <button type="button" class="aid-btn primary" id="aid-start-btn">Start</button>
        <button type="button" class="aid-btn" id="aid-stop-btn">Reset</button>
      </div>
      <button type="button" class="aid-btn" id="aid-save-btn">Download PNG</button>
      <div class="aid-meta-line" id="aid-meta-line"></div>
      <div class="aid-status-line" id="aid-status-line">Ready</div>
    </div>
  `;
  document.body.appendChild(panel);

  const headerEl = panel.querySelector('#aid-header');
  const collapseBtn = panel.querySelector('#aid-collapse-btn');
  const badgeEl = panel.querySelector('#aid-badge');
  const durSlider = panel.querySelector('#aid-dur-slider');
  const durValEl = panel.querySelector('#aid-dur-val');
  const startBtn = panel.querySelector('#aid-start-btn');
  const stopBtn = panel.querySelector('#aid-stop-btn');
  const saveBtn = panel.querySelector('#aid-save-btn');
  const metaLineEl = panel.querySelector('#aid-meta-line');
  const statusLineEl = panel.querySelector('#aid-status-line');

  function isTimeUp() {
    return state.durationMin > 0 && (state.elapsedSec || 0) >= state.durationMin * 60;
  }

  function maybeShiftPalette(isModeSwitch) {
    const palMoves = state.paletteMoveCount || 0;
    if (palMoves < 5) return;
    const shiftProb = isModeSwitch ? 0.42 : palMoves >= 8 ? 0.35 : 0.16;
    if (Math.random() > shiftProb) return;

    const nextBrief = pickRandomBrief(state.paletteName);
    const nextPreset = getPalettePreset(nextBrief.palette);
    state.paletteName = nextBrief.palette;
    state.briefId = nextBrief.id;
    state.paletteMoveCount = 0;
    state.learned.recentColors = [];
    // Keep existing paper colour intact while evolving paint colours!
    adapter.applyPalette?.(nextPreset.tins, null);
    state.lastNote = `Shifted palette -> ${nextBrief.palette} (${nextBrief.title})`;
    console.log(
      `%c[AI Director] 🎨 Palette Shift -> ${nextBrief.palette} · "${nextBrief.title}"`,
      'color:#7c3aed;font-weight:bold',
      { prompt: nextBrief.prompt, tins: nextPreset.tins }
    );
  }

  function renderHud() {
    const sliderVal = state.durationMin > 0 ? clamp(state.durationMin, 1, 30) : SLIDER_INF_VAL;
    if (durSlider && Number(durSlider.value) !== sliderVal) durSlider.value = String(sliderVal);
    if (durValEl) {
      if (state.durationMin > 0) {
        const rem = Math.max(0, state.durationMin * 60 - (state.elapsedSec || 0));
        durValEl.textContent = state.enabled ? `${formatTime(rem)} / ${state.durationMin}m` : `${state.durationMin} min`;
      } else {
        durValEl.textContent = state.enabled ? `${formatTime(state.elapsedSec)} / ∞` : '∞';
      }
    }

    if (state.completed) {
      badgeEl.textContent = 'DONE';
      badgeEl.className = 'aid-badge ready';
      startBtn.textContent = 'Continue';
    } else if (state.enabled && !state.paused) {
      badgeEl.textContent = moveInFlight ? 'RUNNING' : 'THINKING';
      badgeEl.className = 'aid-badge running';
      startBtn.textContent = 'Pause';
    } else if (state.enabled && state.paused) {
      badgeEl.textContent = 'PAUSED';
      badgeEl.className = 'aid-badge';
      startBtn.textContent = 'Resume';
    } else {
      badgeEl.textContent = 'IDLE';
      badgeEl.className = 'aid-badge';
      startBtn.textContent = 'Start';
    }

    const brief = getBriefById(state.briefId);
    metaLineEl.textContent = `${state.paletteName} · ${brief.title}`;

    const modeLabel = adapter.mode.toUpperCase();
    statusLineEl.textContent = state.enabled
      ? `#${state.moveCount} · ${modeLabel} (${state.modeMoveCount || 0}/5+) · ${state.lastNote || ''}`
      : state.lastNote || 'Set duration and press Start.';
  }

  // 1-second session clock persisted across studio transfers
  const clockInterval = setInterval(() => {
    if (destroyed) return;
    if (state.enabled && !state.paused && !state.completed) {
      state.elapsedSec = (state.elapsedSec || 0) + 1;
      if (isTimeUp()) {
        state.completed = true;
        state.paused = true;
        state.lastNote = `Complete (${state.moveCount} moves, ${formatTime(state.elapsedSec)}).`;
        adapter.onDirectorActiveChange?.(false);
      }
      savePersistedState(state);
      renderHud();
    }
  }, 1000);

  async function runNextMove() {
    if (destroyed || moveInFlight) return;
    if (!state.enabled && !stepOnceRequested) return;
    if (state.paused && !stepOnceRequested) return;
    if (adapter.isStudioReady && !adapter.isStudioReady()) {
      setTimeout(runNextMove, 350);
      return;
    }

    if (isTimeUp()) {
      state.completed = true;
      state.paused = true;
      state.lastNote = `Complete (${state.moveCount} moves, ${formatTime(state.elapsedSec)}).`;
      savePersistedState(state);
      adapter.onDirectorActiveChange?.(false);
      renderHud();
      return;
    }

    if (!Array.isArray(state.visitedModes)) state.visitedModes = [];
    if (!state.visitedModes.includes(adapter.mode)) {
      state.visitedModes.push(adapter.mode);
    }

    // Art Director can shift palette at will once enough impressions are laid down
    maybeShiftPalette(false);

    const brief = getBriefById(state.briefId);
    const preset = getPalettePreset(state.paletteName);
    const telBefore = analyzeCanvasTelemetry(adapter.getCanvas?.());

    moveInFlight = true;
    let move = state.pendingMove;

    if (!move || move.mode !== adapter.mode) {
      const baseMove = buildAdaptiveMove(brief, state, telBefore, preset.tins, adapter.mode);
      let llmRawText = '';
      if (state.useLlm && llmStatus === 'ready') {
        state.lastNote = 'Thinking from 5-move physics memory...';
        renderHud();
        console.log(
          `%c[AI Director] 🧠 Move #${state.moveCount + 1} Thinking (SmolLM2-135M)...`,
          'color:#2563eb;font-weight:bold',
          {
            brief: `${state.paletteName} · ${brief.title}`,
            mode: `${adapter.mode} (${state.modeMoveCount || 0}/5+)`,
            canvas: {
              cov: `${telBefore.coveragePct.toFixed(1)}%`,
              neg: `${telBefore.negativeSpacePct.toFixed(1)}%`,
              center: `${telBefore.centerDensity.toFixed(1)}%`,
              edge: `${telBefore.edgeDensity.toFixed(1)}%`,
            },
            last5Moves: state.history.map((h) => `#${h.moveNum} ${h.mode} ${h.worked ? '✓' : '↺'}${h.score} (${h.lesson})`),
          }
        );
        const llmRes = await queryLlm({
          brief,
          palette: preset.tins,
          telemetry: telBefore,
          history: state.history,
          learned: state.learned,
          moveNum: state.moveCount + 1,
          targetMoves: state.targetMoves,
        });
        llmRawText = llmRes?.rawText || '';
        move = mergeLlmDecision(baseMove, llmRes?.decision || null, brief, preset.tins, state, adapter.mode);
      } else {
        move = baseMove;
      }
      console.log(
        `%c[AI Director] ▶ Move #${move.moveNum} Decision (${move.source.toUpperCase()})`,
        'color:#0f766e;font-weight:bold',
        {
          mode: move.mode,
          color: `#${move.colorIdx} (${move.colorHex})`,
          force: move.force,
          height: move.height,
          azimuth: `${move.azimuth}°`,
          dropZone: move.dropZone,
          spinRpm: move.spinRpm,
          spinDir: move.spinDir > 0 ? 'CCW' : 'CW',
          viscosity: `${move.viscosity} (${move.viscosity < 0.28 ? 'Fluid' : move.viscosity < 0.62 ? 'Gloss' : 'Thick'})`,
          reason: move.reason,
          ...(llmRawText ? { llmRaw: llmRawText.trim() } : {}),
        }
      );
    }

    // If the Director decided to change studio modes (after >= 5 impressions in current mode)
    if (move.mode !== adapter.mode) {
      console.log(
        `%c[AI Director] 🔀 Switching Mode: ${adapter.mode.toUpperCase()} -> ${move.mode.toUpperCase()} (after ${state.modeMoveCount || 0} impressions)`,
        'color:#d97706;font-weight:bold'
      );
      maybeShiftPalette(true);
      state.modeMoveCount = 0;
      if (state.visitedModes.length >= 3) {
        state.visitedModes = [adapter.mode];
      }
      state.pendingMove = move;
      state.lastNote = `Switching to ${move.mode.toUpperCase()}...`;
      savePersistedState(state);
      renderHud();
      try {
        sessionStorage.setItem(TRANSFER_FLAG_KEY, '1');
        await adapter.saveAutosave?.();
        await adapter.transferToMode(move.mode);
      } catch (err) {
        sessionStorage.removeItem(TRANSFER_FLAG_KEY);
        console.error('[aiDirector] Transfer failed, falling back to current mode:', err);
        move.mode = adapter.mode;
        state.pendingMove = move;
        moveInFlight = false;
        setTimeout(runNextMove, 500);
      }
      return;
    }

    state.pendingMove = move;
    state.lastNote = move.reason;
    savePersistedState(state);
    renderHud();

    // Execute the move in the current studio
    const isStep = stepOnceRequested;
    stepOnceRequested = false;

    const finishMove = (physicsOutcome) => {
      if (destroyed) return;
      const telAfter = analyzeCanvasTelemetry(adapter.getCanvas?.());
      const entry = evaluateAndLearn(state, brief, move, physicsOutcome || {}, telBefore, telAfter);
      console.log(
        `%c[AI Director] 📊 Move #${entry.moveNum} ${entry.worked ? 'WORKED ✓' : 'WEAK ↺'} (${entry.score}/100) — ${entry.lesson}`,
        entry.worked ? 'color:#15803d;font-weight:bold' : 'color:#b45309;font-weight:bold',
        {
          physics: entry.physics,
          learned: { ...state.learned },
        }
      );
      state.modeMoveCount = (state.modeMoveCount || 0) + 1;
      state.paletteMoveCount = (state.paletteMoveCount || 0) + 1;
      state.pendingMove = null;
      moveInFlight = false;
      if (isStep) {
        state.paused = true;
      }
      if (isTimeUp()) {
        state.completed = true;
        state.paused = true;
        state.lastNote = `Complete (${state.moveCount} moves, ${formatTime(state.elapsedSec)}).`;
        adapter.onDirectorActiveChange?.(false);
      }
      savePersistedState(state);
      adapter.saveAutosave?.().catch?.(() => {});
      renderHud();

      if (state.enabled && !state.paused && !state.completed) {
        setTimeout(runNextMove, 900);
      }
    };

    try {
      adapter.executeMove(move, finishMove);
    } catch (err) {
      console.error('[aiDirector] executeMove error:', err);
      finishMove({ impactSpeed: 0, launchDist: 0 });
    }
  }

  // Wire HUD events
  panel.addEventListener('pointerdown', (e) => e.stopPropagation());
  panel.addEventListener('pointerup', (e) => e.stopPropagation());

  headerEl.addEventListener('click', () => {
    const collapsed = panel.classList.toggle('collapsed');
    collapseBtn.textContent = collapsed ? '+' : '−';
  });

  durSlider.addEventListener('input', () => {
    const v = parseInt(durSlider.value, 10);
    state.durationMin = v >= SLIDER_INF_VAL ? 0 : clamp(v, 1, 30);
    if (state.completed && !isTimeUp()) {
      state.completed = false;
    }
    savePersistedState(state);
    renderHud();
  });

  startBtn.addEventListener('click', () => {
    if (state.completed) {
      state.completed = false;
      if (state.durationMin > 0) {
        state.durationMin = Math.min(30, Math.ceil((state.elapsedSec || 0) / 60) + 1);
      }
      state.enabled = true;
      state.paused = false;
    } else if (!state.enabled) {
      // Art Director autonomously picks its opening palette & vision!
      const opening = pickRandomBrief();
      state.paletteName = opening.palette;
      state.briefId = opening.id;
      state.paletteMoveCount = 0;
      state.modeMoveCount = 0;
      state.visitedModes = [adapter.mode];
      state.elapsedSec = 0;
      const preset = getPalettePreset(opening.palette);
      adapter.applyPalette?.(preset.tins, preset.paper);
      state.enabled = true;
      state.paused = false;
      state.lastNote = `Chose ${opening.palette} — "${opening.title}"`;
      console.log(
        `%c[AI Director] 🎬 Session Started · ${opening.palette} · "${opening.title}"`,
        'color:#18181b;font-weight:bold',
        { prompt: opening.prompt, duration: state.durationMin > 0 ? `${state.durationMin} min` : '∞', tins: preset.tins }
      );
      if (state.useLlm) ensureWorker();
    } else {
      state.paused = !state.paused;
    }
    adapter.onDirectorActiveChange?.(state.enabled && !state.paused);
    savePersistedState(state);
    renderHud();
    if (state.enabled && !state.paused) {
      runNextMove();
    }
  });

  stopBtn.addEventListener('click', () => {
    const curDur = state.durationMin;
    const curLlm = state.useLlm;
    Object.assign(state, defaultState(), {
      durationMin: curDur,
      useLlm: curLlm,
    });
    moveInFlight = false;
    stepOnceRequested = false;
    adapter.onDirectorActiveChange?.(false);
    adapter.clearAutosave?.().catch?.(() => {});
    savePersistedState(state);
    renderHud();
  });

  saveBtn.addEventListener('click', () => {
    adapter.downloadPng?.();
  });

  const onVisChange = () => {
    if (document.visibilityState === 'hidden' && state.moveCount > 0) {
      savePersistedState(state);
      adapter.saveAutosave?.().catch?.(() => {});
    }
  };
  document.addEventListener('visibilitychange', onVisChange);

  // Distinguish seamless in-session mode transfer vs returning after closing the browser
  let isCrossModeTransfer = false;
  try {
    isCrossModeTransfer = sessionStorage.getItem(TRANSFER_FLAG_KEY) === '1';
    sessionStorage.removeItem(TRANSFER_FLAG_KEY);
  } catch {}

  if (!isCrossModeTransfer && state.enabled && !state.completed && state.moveCount > 0) {
    // Returning after closing the tab/browser: restore canvas & progress paused so user can press Resume!
    state.paused = true;
    state.pendingMove = null;
    state.lastNote = `Resumed #${state.moveCount} — press Resume or Reset.`;
    savePersistedState(state);
  }

  renderHud();

  // Auto-resume seamlessly after a cross-mode canvas transfer!
  if (isCrossModeTransfer && state.enabled && !state.paused && !state.completed) {
    // Re-apply current palette tins (without overriding paper) on new studio page
    const curPreset = getPalettePreset(state.paletteName);
    adapter.applyPalette?.(curPreset.tins, null);
    if (state.useLlm) ensureWorker();
    adapter.onDirectorActiveChange?.(true);
    setTimeout(runNextMove, 650);
  }

  return {
    isRunning: () => state.enabled && !state.paused && !state.completed,
    isActive: () => state.enabled,
    getState: () => state,
    destroy: () => {
      destroyed = true;
      clearInterval(clockInterval);
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}

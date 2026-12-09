import { COLOR_PRESETS } from './colorPickerModal.js';
import {
  ALL_BRIEFS,
  getBriefsForPalette,
  getBriefById,
  getPalettePreset,
} from './aiDirectorBriefs.js';

const STORAGE_KEY = 'tga_ai_director_v1';
const MAX_HISTORY = 5;

const IS_MOBILE =
  typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900));

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function defaultState() {
  const firstBrief = getBriefsForPalette('Primary')[0] || ALL_BRIEFS[0];
  return {
    enabled: false,
    paused: false,
    completed: false,
    useLlm: !IS_MOBILE,
    paletteName: 'Primary',
    briefId: firstBrief.id,
    moveCount: 0,
    targetMoves: firstBrief.policy.targetMoves,
    history: [], // Rolling last 5 moves with measured physics & canvas outcomes
    learned: {
      modeScores: { pendulum: 0.6, drop: 0.6, spin: 0.6 },
      forceOffset: 0,
      heightOffset: 0,
      rpmOffset: 0,
      lastAzimuth: 90,
      lastDropZone: 'center',
      recentColors: [],
    },
    pendingMove: null,
    lastMove: null,
    lastNote: 'Select a palette & brief, then press Start.',
  };
}

function loadPersistedState() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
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
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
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

function chooseModeAdaptive(brief, state, telemetry) {
  const p = brief.policy;
  const progress = state.moveCount / Math.max(1, state.targetMoves);

  // Follow explicit sequence arcs when the brief specifies a composition arc
  if (p.sequenceHint === 'drops-then-pendulum') {
    return progress < 0.45 ? 'drop' : 'pendulum';
  }
  if (p.sequenceHint === 'drops-then-spin') {
    return progress < 0.42 ? 'drop' : 'spin';
  }
  if (p.sequenceHint === 'spin-high-to-low') {
    return 'spin';
  }
  if (p.sequenceHint === 'calm-then-finale') {
    return progress >= 0.72 ? 'pendulum' : 'drop';
  }
  if (p.sequenceHint === 'alternate-drop-pendulum') {
    return state.moveCount % 2 === 0 ? 'drop' : 'pendulum';
  }
  if (p.sequenceHint === 'alternate-drop-spin') {
    return state.moveCount % 2 === 0 ? 'drop' : 'spin';
  }

  // Otherwise blend brief modeWeights with learned EMA effectiveness from 5-move history
  const modes = ['pendulum', 'drop', 'spin'];
  const scores = modes.map((m) => {
    const base = p.modeWeights[m] ?? 0.33;
    if (base <= 0.05) return 0; // Respect strict "no spinning" / "pendulum only" briefs
    const learnedReward = state.learned.modeScores[m] ?? 0.6;
    // Slight bonus for staying in current mode when weights are close to reduce unnecessary page reloads
    const inertia = state.lastMove && state.lastMove.mode === m ? 1.08 : 1.0;
    // Penalize repeating a mode that just failed twice in a row
    const recentFails = state.history.slice(-2).filter((h) => h.mode === m && !h.worked).length;
    const failPenalty = recentFails >= 2 ? 0.45 : recentFails === 1 ? 0.78 : 1.0;
    return base * (0.55 + learnedReward * 0.7) * inertia * failPenalty;
  });

  const sum = scores.reduce((a, b) => a + b, 0);
  if (sum <= 0) return 'pendulum';
  let r = Math.random() * sum;
  for (let i = 0; i < modes.length; i++) {
    r -= scores[i];
    if (r <= 0) return modes[i];
  }
  return modes[0];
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

function buildAdaptiveMove(brief, state, telemetry, paletteTins) {
  const p = brief.policy;
  const progress = state.moveCount / Math.max(1, state.targetMoves);
  const mode = chooseModeAdaptive(brief, state, telemetry);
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

  // Spin RPM & direction
  let spinRpm = p.spinRpmRange[0] + Math.random() * (p.spinRpmRange[1] - p.spinRpmRange[0]);
  if (p.sequenceHint === 'spin-high-to-low') {
    spinRpm = p.spinRpmRange[1] - progress * (p.spinRpmRange[1] - p.spinRpmRange[0]);
  }
  spinRpm = Math.round(clamp(spinRpm + state.learned.rpmOffset, 8, 64));
  const spinDir = state.moveCount % 3 === 0 ? -1 : 1;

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
    reason: learnCue,
    source: 'adaptive',
  };
}

function mergeLlmDecision(baseMove, llmRaw, brief, paletteTins) {
  if (!llmRaw || typeof llmRaw !== 'object') return baseMove;
  const p = brief.policy;
  const validModes = ['pendulum', 'drop', 'spin'];
  let mode = validModes.includes(llmRaw.mode) ? llmRaw.mode : baseMove.mode;
  // Enforce hard brief constraints (e.g. "no spinning")
  if ((p.modeWeights[mode] ?? 0) <= 0.05) {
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
      ? Math.round(clamp(llmRaw.spinRpm, 8, 64))
      : baseMove.spinRpm;

  const spinDir = llmRaw.spinDir === -1 || llmRaw.spinDir === 1 ? llmRaw.spinDir : baseMove.spinDir;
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
    lesson = `Tight spin (+${covDelta.toFixed(1)}%) — raising RPM for wider fling`;
  } else {
    L.forceOffset = +(L.forceOffset * 0.85).toFixed(3);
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
      left: 16px;
      bottom: 16px;
      width: 318px;
      max-width: calc(100vw - 32px);
      z-index: 55;
      background: rgba(18, 20, 26, 0.90);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      border-radius: 12px;
      color: #f3f4f6;
      font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      font-size: 12px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.38);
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
      gap: 8px;
      padding: 9px 12px;
      background: rgba(255, 255, 255, 0.04);
      border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      cursor: pointer;
      user-select: none;
    }
    .aid-title-wrap {
      display: flex;
      align-items: center;
      gap: 7px;
      font-weight: 700;
      letter-spacing: 0.06em;
      font-size: 11px;
    }
    .aid-badge {
      font-size: 10px;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(99, 102, 241, 0.24);
      color: #c7d2fe;
      letter-spacing: 0.02em;
    }
    .aid-badge.ready {
      background: rgba(34, 197, 94, 0.22);
      color: #86efac;
    }
    .aid-badge.running {
      background: rgba(245, 158, 11, 0.24);
      color: #fde68a;
    }
    .aid-toggle-btn {
      background: transparent;
      border: none;
      color: #d1d5db;
      font-size: 15px;
      cursor: pointer;
      line-height: 1;
      padding: 0 2px;
    }
    .aid-body {
      padding: 10px 12px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      max-height: 70vh;
      overflow-y: auto;
    }
    .aid-row {
      display: flex;
      gap: 6px;
      align-items: center;
    }
    .aid-select {
      flex: 1;
      min-width: 0;
      background: rgba(255, 255, 255, 0.08);
      color: #f9fafb;
      border: 1px solid rgba(255, 255, 255, 0.15);
      border-radius: 7px;
      padding: 5px 8px;
      font-size: 11.5px;
      outline: none;
    }
    .aid-select option {
      background: #181a20;
      color: #f9fafb;
    }
    .aid-brief-box {
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 8px;
      padding: 7px 9px;
      font-size: 11px;
      line-height: 1.4;
      color: #d1d5db;
    }
    .aid-btn {
      flex: 1;
      background: rgba(255, 255, 255, 0.1);
      color: #f9fafb;
      border: 1px solid rgba(255, 255, 255, 0.16);
      border-radius: 7px;
      padding: 6px 8px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .aid-btn:hover { background: rgba(255, 255, 255, 0.18); }
    .aid-btn.primary {
      background: #6366f1;
      border-color: #818cf8;
      color: #ffffff;
    }
    .aid-btn.primary:hover { background: #4f46e5; }
    .aid-btn.icon-only {
      flex: 0 0 auto;
      padding: 5px 8px;
    }
    .aid-llm-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 11px;
      color: #9ca3af;
    }
    .aid-llm-row label {
      display: flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
    }
    .aid-status-card {
      background: rgba(99, 102, 241, 0.12);
      border: 1px solid rgba(129, 140, 248, 0.25);
      border-radius: 8px;
      padding: 7px 9px;
      font-size: 11px;
      line-height: 1.38;
    }
    .aid-move-meta {
      display: flex;
      align-items: center;
      gap: 6px;
      margin-bottom: 3px;
      font-weight: 600;
      color: #e0e7ff;
    }
    .aid-swatch {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      border: 1px solid rgba(255,255,255,0.45);
      display: inline-block;
      flex-shrink: 0;
    }
    .aid-history-title {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      color: #9ca3af;
      display: flex;
      justify-content: space-between;
    }
    .aid-history-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .aid-hist-item {
      background: rgba(255, 255, 255, 0.04);
      border-radius: 6px;
      padding: 5px 7px;
      font-size: 10.5px;
      line-height: 1.3;
      border-left: 3px solid #6366f1;
    }
    .aid-hist-item.worked { border-left-color: #22c55e; }
    .aid-hist-item.weak { border-left-color: #f59e0b; }
    .aid-hist-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      font-weight: 600;
      color: #f3f4f6;
    }
    .aid-hist-lesson {
      color: #9ca3af;
      margin-top: 2px;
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
          renderHud();
        } else if (msg.type === 'decision') {
          const cb = pendingWorkerReqs.get(msg.id);
          if (cb) {
            pendingWorkerReqs.delete(msg.id);
            cb(msg.decision || null);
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

  // Build floating Director HUD
  let panel = document.getElementById('ai-director-panel');
  if (panel) panel.remove();
  panel = document.createElement('div');
  panel.id = 'ai-director-panel';
  if (IS_MOBILE && !state.enabled) panel.classList.add('collapsed');
  panel.innerHTML = `
    <div class="aid-header" id="aid-header">
      <div class="aid-title-wrap">
        <span>AI DIRECTOR</span>
        <span class="aid-badge" id="aid-badge">IDLE</span>
      </div>
      <button type="button" class="aid-toggle-btn" id="aid-collapse-btn" title="Toggle Director panel">${IS_MOBILE && !state.enabled ? '+' : '−'}</button>
    </div>
    <div class="aid-body">
      <div class="aid-row">
        <select class="aid-select" id="aid-palette-select" title="Colour Palette"></select>
        <button type="button" class="aid-btn icon-only" id="aid-random-btn" title="Random Palette & Brief">🎲</button>
      </div>
      <div class="aid-row">
        <select class="aid-select" id="aid-brief-select" title="Director Brief"></select>
      </div>
      <div class="aid-brief-box" id="aid-brief-text"></div>
      <div class="aid-row">
        <button type="button" class="aid-btn primary" id="aid-start-btn">Start</button>
        <button type="button" class="aid-btn" id="aid-step-btn">Step</button>
        <button type="button" class="aid-btn" id="aid-stop-btn">Reset</button>
      </div>
      <div class="aid-llm-row">
        <label><input type="checkbox" id="aid-llm-chk" /> Local LLM (SmolLM2)</label>
        <span id="aid-llm-status">Adaptive AI</span>
      </div>
      <div class="aid-status-card" id="aid-status-card">
        <div class="aid-move-meta" id="aid-move-meta">Ready</div>
        <div id="aid-note-text"></div>
      </div>
      <div class="aid-history-title">
        <span>5-MOVE PHYSICS MEMORY</span>
        <span id="aid-cov-text">0% cov</span>
      </div>
      <div class="aid-history-list" id="aid-history-list"></div>
    </div>
  `;
  document.body.appendChild(panel);

  const headerEl = panel.querySelector('#aid-header');
  const collapseBtn = panel.querySelector('#aid-collapse-btn');
  const badgeEl = panel.querySelector('#aid-badge');
  const paletteSel = panel.querySelector('#aid-palette-select');
  const briefSel = panel.querySelector('#aid-brief-select');
  const randomBtn = panel.querySelector('#aid-random-btn');
  const briefTextEl = panel.querySelector('#aid-brief-text');
  const startBtn = panel.querySelector('#aid-start-btn');
  const stepBtn = panel.querySelector('#aid-step-btn');
  const stopBtn = panel.querySelector('#aid-stop-btn');
  const llmChk = panel.querySelector('#aid-llm-chk');
  const llmStatusEl = panel.querySelector('#aid-llm-status');
  const moveMetaEl = panel.querySelector('#aid-move-meta');
  const noteTextEl = panel.querySelector('#aid-note-text');
  const covTextEl = panel.querySelector('#aid-cov-text');
  const historyListEl = panel.querySelector('#aid-history-list');

  // Populate palette dropdown
  for (const preset of COLOR_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.name;
    opt.textContent = preset.name;
    paletteSel.appendChild(opt);
  }

  function populateBriefs(paletteName, selectedId) {
    const briefs = getBriefsForPalette(paletteName);
    briefSel.innerHTML = '';
    for (const b of briefs) {
      const opt = document.createElement('option');
      opt.value = b.id;
      opt.textContent = `${b.index}. ${b.title}`;
      briefSel.appendChild(opt);
    }
    const found = briefs.find((b) => b.id === selectedId) || briefs[0];
    if (found) {
      state.briefId = found.id;
      state.targetMoves = found.policy.targetMoves;
      briefSel.value = found.id;
      briefTextEl.textContent = found.prompt;
    }
  }

  function renderHud() {
    const brief = getBriefById(state.briefId);
    paletteSel.value = state.paletteName;
    if (briefSel.value !== state.briefId) {
      populateBriefs(state.paletteName, state.briefId);
    }
    briefTextEl.textContent = brief.prompt;
    llmChk.checked = !!state.useLlm;
    llmStatusEl.textContent = llmDetail;

    if (state.completed) {
      badgeEl.textContent = 'COMPLETE';
      badgeEl.className = 'aid-badge ready';
      startBtn.textContent = 'Continue';
    } else if (state.enabled && !state.paused) {
      badgeEl.textContent = moveInFlight ? 'DIRECTING' : 'THINKING';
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

    const mv = state.pendingMove || state.lastMove;
    if (mv) {
      const detail =
        mv.mode === 'pendulum'
          ? `F:${Math.round(mv.force * 100)}% · H:${mv.height.toFixed(2)}m · ${mv.azimuth}°`
          : mv.mode === 'spin'
          ? `${mv.spinRpm} RPM ${mv.spinDir > 0 ? 'CCW' : 'CW'} · F:${Math.round(mv.force * 100)}%`
          : `Zone:${mv.dropZone.toUpperCase()} · F:${Math.round(mv.force * 100)}%`;
      moveMetaEl.innerHTML = `<span class="aid-swatch" style="background:${mv.colorHex}"></span> Move #${mv.moveNum}/${state.targetMoves} · ${mv.mode.toUpperCase()} · ${detail}`;
    } else {
      moveMetaEl.textContent = `Move ${state.moveCount}/${state.targetMoves} · ${adapter.mode.toUpperCase()}`;
    }
    noteTextEl.textContent = state.lastNote || '';

    const tel = analyzeCanvasTelemetry(adapter.getCanvas?.());
    covTextEl.textContent = `${tel.coveragePct.toFixed(0)}% cov · ${tel.negativeSpacePct.toFixed(0)}% neg`;

    if (state.history.length === 0) {
      historyListEl.innerHTML = '<div class="aid-hist-lesson">No physics moves recorded yet.</div>';
    } else {
      historyListEl.innerHTML = [...state.history]
        .reverse()
        .map(
          (h) => `
          <div class="aid-hist-item ${h.worked ? 'worked' : 'weak'}">
            <div class="aid-hist-top">
              <span><span class="aid-swatch" style="background:${h.colorHex}"></span> #${h.moveNum} ${h.mode.toUpperCase()} · ${h.physics.impactSpeed} m/s · +${h.physics.coverageDelta}%</span>
              <span>${h.worked ? '✓' : '↺'} ${h.score}</span>
            </div>
            <div class="aid-hist-lesson">${h.lesson}</div>
          </div>`
        )
        .join('');
    }
  }

  async function runNextMove() {
    if (destroyed || moveInFlight) return;
    if (!state.enabled && !stepOnceRequested) return;
    if (state.paused && !stepOnceRequested) return;
    if (adapter.isStudioReady && !adapter.isStudioReady()) {
      setTimeout(runNextMove, 350);
      return;
    }

    const brief = getBriefById(state.briefId);
    const preset = getPalettePreset(state.paletteName);
    const telBefore = analyzeCanvasTelemetry(adapter.getCanvas?.());

    // Check completion criteria (when not manually stepping)
    if (
      !stepOnceRequested &&
      state.moveCount >= 4 &&
      (state.moveCount >= state.targetMoves || telBefore.coveragePct >= brief.policy.targetCoverage * 100)
    ) {
      state.completed = true;
      state.paused = true;
      state.lastNote = `Brief "${brief.title}" complete (${state.moveCount} moves, ${telBefore.coveragePct.toFixed(0)}% coverage).`;
      savePersistedState(state);
      adapter.onDirectorActiveChange?.(false);
      renderHud();
      return;
    }

    moveInFlight = true;
    let move = state.pendingMove;

    if (!move || move.mode !== adapter.mode) {
      // Decide the next move!
      const baseMove = buildAdaptiveMove(brief, state, telBefore, preset.tins);
      if (state.useLlm && llmStatus === 'ready') {
        state.lastNote = 'SmolLM2-135M thinking from 5-move physics history...';
        renderHud();
        const llmDecision = await queryLlm({
          brief,
          palette: preset.tins,
          telemetry: telBefore,
          history: state.history,
          learned: state.learned,
          moveNum: state.moveCount + 1,
          targetMoves: state.targetMoves,
        });
        move = mergeLlmDecision(baseMove, llmDecision, brief, preset.tins);
      } else {
        move = baseMove;
      }
    }

    state.pendingMove = move;
    state.lastNote = `${move.source === 'llm' ? '[LLM] ' : ''}${move.reason}`;
    savePersistedState(state);
    renderHud();

    // If the chosen move requires another studio mode, transfer the canvas seamlessly!
    if (move.mode !== adapter.mode) {
      state.lastNote = `Transferring canvas to ${move.mode.toUpperCase()} for Move #${move.moveNum}...`;
      savePersistedState(state);
      renderHud();
      try {
        await adapter.transferToMode(move.mode);
      } catch (err) {
        console.error('[aiDirector] Transfer failed, falling back to current mode:', err);
        move.mode = adapter.mode;
        state.pendingMove = move;
        moveInFlight = false;
        setTimeout(runNextMove, 500);
      }
      return;
    }

    // Execute the move in the current studio
    const isStep = stepOnceRequested;
    stepOnceRequested = false;

    const finishMove = (physicsOutcome) => {
      if (destroyed) return;
      const telAfter = analyzeCanvasTelemetry(adapter.getCanvas?.());
      evaluateAndLearn(state, brief, move, physicsOutcome || {}, telBefore, telAfter);
      state.pendingMove = null;
      moveInFlight = false;
      if (isStep) {
        state.paused = true;
      }
      savePersistedState(state);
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

  paletteSel.addEventListener('change', () => {
    state.paletteName = paletteSel.value;
    populateBriefs(state.paletteName, null);
    const preset = getPalettePreset(state.paletteName);
    adapter.applyPalette?.(preset.tins, preset.paper);
    state.history = [];
    state.moveCount = 0;
    state.completed = false;
    state.pendingMove = null;
    state.lastMove = null;
    state.lastNote = `Loaded palette "${preset.name}".`;
    savePersistedState(state);
    renderHud();
  });

  briefSel.addEventListener('change', () => {
    const b = getBriefById(briefSel.value);
    state.briefId = b.id;
    state.targetMoves = b.policy.targetMoves;
    state.completed = false;
    state.pendingMove = null;
    state.lastNote = `Brief set to "${b.title}".`;
    savePersistedState(state);
    renderHud();
  });

  randomBtn.addEventListener('click', () => {
    const pick = ALL_BRIEFS[Math.floor(Math.random() * ALL_BRIEFS.length)];
    state.paletteName = pick.palette;
    state.briefId = pick.id;
    state.targetMoves = pick.policy.targetMoves;
    state.completed = false;
    state.pendingMove = null;
    state.history = [];
    state.moveCount = 0;
    const preset = getPalettePreset(pick.palette);
    adapter.applyPalette?.(preset.tins, preset.paper);
    populateBriefs(state.paletteName, state.briefId);
    state.lastNote = `Random brief: "${pick.title}" (${pick.palette}).`;
    savePersistedState(state);
    renderHud();
  });

  startBtn.addEventListener('click', () => {
    if (state.completed) {
      state.completed = false;
      state.targetMoves = state.moveCount + 4;
      state.enabled = true;
      state.paused = false;
    } else if (!state.enabled) {
      const preset = getPalettePreset(state.paletteName);
      adapter.applyPalette?.(preset.tins, preset.paper);
      state.enabled = true;
      state.paused = false;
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

  stepBtn.addEventListener('click', () => {
    if (!state.enabled) {
      const preset = getPalettePreset(state.paletteName);
      adapter.applyPalette?.(preset.tins, preset.paper);
      state.enabled = true;
      state.paused = true;
      if (state.useLlm) ensureWorker();
    }
    state.completed = false;
    stepOnceRequested = true;
    adapter.onDirectorActiveChange?.(true);
    savePersistedState(state);
    renderHud();
    runNextMove();
  });

  stopBtn.addEventListener('click', () => {
    const curPal = state.paletteName;
    const curBrief = state.briefId;
    const curLlm = state.useLlm;
    Object.assign(state, defaultState(), {
      paletteName: curPal,
      briefId: curBrief,
      useLlm: curLlm,
      targetMoves: getBriefById(curBrief).policy.targetMoves,
    });
    moveInFlight = false;
    stepOnceRequested = false;
    adapter.onDirectorActiveChange?.(false);
    savePersistedState(state);
    renderHud();
  });

  llmChk.addEventListener('change', () => {
    state.useLlm = llmChk.checked;
    if (state.useLlm) {
      ensureWorker();
    } else {
      llmStatus = 'off';
      llmDetail = 'Adaptive AI';
    }
    savePersistedState(state);
    renderHud();
  });

  populateBriefs(state.paletteName, state.briefId);
  renderHud();

  // Auto-resume seamlessly after a cross-mode canvas transfer!
  if (state.enabled && !state.paused && !state.completed) {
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
      if (worker) {
        worker.terminate();
        worker = null;
      }
    },
  };
}

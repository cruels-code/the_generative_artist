const CDN_TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1/dist/transformers.min.js';

async function loadTransformers() {
  if (import.meta.env.VITE_PAGES_CDN_LLM === 'true') {
    return import(/* @vite-ignore */ CDN_TRANSFORMERS_URL);
  }
  return import('@huggingface/transformers');
}

let generator = null;
let loading = false;
let activeDevice = 'wasm';

async function checkLocalModel(baseUrl) {
  try {
    const url = `${baseUrl}models/smollm2-135m/config.json`;
    const res = await fetch(url, { method: 'HEAD' });
    return res.ok;
  } catch {
    return false;
  }
}

async function initModel({ baseUrl = './' } = {}) {
  if (generator || loading) return;
  loading = true;
  self.postMessage({ type: 'status', status: 'loading', detail: 'Loading Transformers runtime...' });

  let pipeline, env;
  try {
    const mod = await loadTransformers();
    pipeline = mod.pipeline;
    env = mod.env;
  } catch (err) {
    loading = false;
    self.postMessage({
      type: 'status',
      status: 'error',
      detail: `LLM runtime unavailable (${err?.message || 'load failed'}) — using Adaptive AI`,
    });
    return;
  }

  self.postMessage({ type: 'status', status: 'loading', detail: 'Checking local model...' });

  const hasLocal = await checkLocalModel(baseUrl);
  if (hasLocal) {
    env.allowLocalModels = true;
    env.allowRemoteModels = false;
    env.localModelPath = `${baseUrl}models/`;
  } else {
    env.allowLocalModels = false;
    env.allowRemoteModels = true;
  }

  const modelId = hasLocal ? 'smollm2-135m' : 'onnx-community/SmolLM2-135M-Instruct-ONNX';
  const hasWebGpu = typeof navigator !== 'undefined' && !!navigator.gpu;
  const devicesToTry = hasWebGpu ? ['webgpu', 'wasm'] : ['wasm'];

  let lastErr = null;
  for (const dev of devicesToTry) {
    try {
      self.postMessage({
        type: 'status',
        status: 'loading',
        device: dev,
        detail: `Loading SmolLM2-135M (${dev.toUpperCase()}${hasLocal ? ', local' : ', hub'})...`,
      });
      generator = await pipeline('text-generation', modelId, {
        dtype: 'q8',
        device: dev,
        progress_callback: (p) => {
          if (p && typeof p.progress === 'number') {
            self.postMessage({
              type: 'status',
              status: 'loading',
              device: dev,
              progress: Math.round(p.progress),
              detail: `Loading LLM ${Math.round(p.progress)}% (${dev.toUpperCase()})`,
            });
          }
        },
      });
      activeDevice = dev;
      loading = false;
      self.postMessage({
        type: 'status',
        status: 'ready',
        device: activeDevice,
        detail: `SmolLM2-135M Ready (${activeDevice.toUpperCase()})`,
      });
      return;
    } catch (err) {
      lastErr = err;
    }
  }

  loading = false;
  self.postMessage({
    type: 'status',
    status: 'error',
    detail: `LLM unavailable (${lastErr?.message || 'init failed'}) — using Adaptive AI`,
  });
}

function buildPrompt(payload) {
  const { brief, palette, telemetry, history, learned, moveNum, targetMoves } = payload;
  const colorsStr = (palette || []).map((hex, i) => `${i}:${hex}`).join(' ');
  const histLines =
    history && history.length > 0
      ? history
          .map(
            (h) =>
              `#${h.moveNum} ${h.mode} col=${h.colorIdx} f=${h.params.force.toFixed(2)} spd=${h.physics.impactSpeed.toFixed(1)}m/s dCov=+${h.physics.coverageDelta.toFixed(1)}% score=${h.score} (${h.worked ? 'worked' : 'weak'}): ${h.lesson}`
          )
          .join('\n')
      : 'None yet (opening move).';

  const system =
    'You are an autonomous 3D generative art director. Reply with ONLY one compact JSON object and nothing else. ' +
    'Keys: mode ("pendulum"|"drop"|"spin"), colorIdx (0-7), force (0.15-1.0), height (0.5-1.35), azimuth (0-359), ' +
    'dropZone ("center"|"nw"|"ne"|"se"|"sw"|"edge"|"scatter"), spinRpm (8-60), spinDir (1|-1), viscosity (0.02-0.98), reason (max 14 words).';

  const user =
    `Brief: ${brief.title} — ${brief.prompt}\n` +
    `Move ${moveNum}/${targetMoves}. Colors: ${colorsStr}\n` +
    `Canvas: cov=${telemetry.coveragePct.toFixed(1)}% neg=${telemetry.negativeSpacePct.toFixed(1)}% ctr=${telemetry.centerDensity.toFixed(1)}% edge=${telemetry.edgeDensity.toFixed(1)}%\n` +
    `Learned: modeScores=${JSON.stringify(learned.modeScores)} forceOff=${learned.forceOffset.toFixed(2)}\n` +
    `Last 5 moves:\n${histLines}\n` +
    'Choose the next move JSON:';

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function extractJsonObject(text) {
  if (!text || typeof text !== 'string') return null;
  const start = text.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function runDecision(id, payload) {
  if (!generator) {
    self.postMessage({ type: 'decision', id, decision: null });
    return;
  }
  try {
    const messages = buildPrompt(payload);
    const out = await generator(messages, {
      max_new_tokens: 96,
      temperature: 0.55,
      do_sample: true,
      return_full_text: false,
    });
    const generated = out?.[0]?.generated_text;
    const rawText =
      typeof generated === 'string'
        ? generated
        : Array.isArray(generated)
        ? generated[generated.length - 1]?.content || ''
        : '';
    const parsed = extractJsonObject(rawText);
    self.postMessage({ type: 'decision', id, decision: parsed, rawText });
  } catch (err) {
    self.postMessage({ type: 'decision', id, decision: null, error: err?.message || String(err) });
  }
}

self.onmessage = (e) => {
  const msg = e.data || {};
  if (msg.type === 'init') {
    initModel(msg);
  } else if (msg.type === 'decide') {
    runDecision(msg.id, msg.payload);
  }
};

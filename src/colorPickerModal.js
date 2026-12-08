// Photoshop-style HSB Color Picker modal for choosing the 4 paint tin colors + watercolor paper color

function hsvToRgb(h, s, v) {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; b = 0; }
  else if (h < 120) { r = x; g = c; b = 0; }
  else if (h < 180) { r = 0; g = c; b = x; }
  else if (h < 240) { r = 0; g = x; b = c; }
  else if (h < 300) { r = x; g = 0; b = c; }
  else { r = c; g = 0; b = x; }
  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
  };
}

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn) h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * ((bn - rn) / d + 2);
    else h = 60 * ((rn - gn) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : d / max;
  const v = max;
  return { h, s, v };
}

function rgbToHex(r, g, b) {
  const to2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function hexToRgb(hex) {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export const COLOR_PRESETS = [
  { name: 'Primary',           tins: ['#e01e26', '#f7c600', '#16b848', '#1668eb', '#ff6b00', '#00b4d8', '#e6007a', '#7b2cbf'], paper: '#faf6ee' },
  { name: 'Vibrant Pop',       tins: ['#ff0054', '#ffbd00', '#00d9a5', '#3a86ff', '#ff5400', '#8338ec', '#06d6a0', '#ff4d94'], paper: '#ffffff' },
  { name: 'Neon Dark',         tins: ['#ff1e6e', '#ffe600', '#00e676', '#00b8ff', '#ff6d00', '#d500f9', '#00e5ff', '#76ff03'], paper: '#16171c' },
  { name: 'Vaporwave',         tins: ['#ff71ce', '#01cdfe', '#05ffa1', '#b967ff', '#fffb96', '#ff4da6', '#7afcff', '#fe6b8b'], paper: '#1a1226' },
  { name: 'Glitch RGB',        tins: ['#ff003c', '#00ff66', '#00e5ff', '#ffffff', '#ff00ff', '#ffff00', '#0044ff', '#ff5500'], paper: '#0d0d10' },
  { name: 'Acid Rave',         tins: ['#ccff00', '#ff0099', '#00ffff', '#7b00ff', '#ff5500', '#00ff66', '#ff00dd', '#ffee00'], paper: '#121316' },
  { name: 'Cyberpunk',         tins: ['#fcee09', '#ff003c', '#00f0ff', '#ff6b00', '#b800ff', '#00ff9f', '#ff2a85', '#38bdf8'], paper: '#11131a' },
  { name: 'Greyscale (Light)', tins: ['#0e0e0e', '#262626', '#404040', '#5c5c5c', '#787878', '#969696', '#b5b5b5', '#d4d4d4'], paper: '#f5f5f5' },
  { name: 'Greyscale (Dark)',  tins: ['#ffffff', '#dedede', '#bdbdbd', '#9c9c9c', '#7a7a7a', '#595959', '#3d3d3d', '#242424'], paper: '#141416' },
  { name: 'Ink & Paper',       tins: ['#0a0a0a', '#1c1c1c', '#2e2e2e', '#454545', '#5e5e5e', '#787878', '#949494', '#b3b3b3'], paper: '#f6f2e8' },
  { name: 'Red Scale',         tins: ['#3d0615', '#590d22', '#800f2f', '#a4133c', '#c9184a', '#ff4d6d', '#ff758f', '#ffb3c1'], paper: '#fff5f7' },
  { name: 'Blue Scale',        tins: ['#03045e', '#023e8a', '#0077b6', '#0096c7', '#00b4d8', '#48cae4', '#90e0ef', '#caf0f8'], paper: '#f4f9fc' },
  { name: 'Green Scale',       tins: ['#081c15', '#1b4332', '#2d6a4f', '#40916c', '#52b788', '#74c69d', '#95d5b2', '#b7e4c7'], paper: '#f4f9f5' },
  { name: 'Gold Scale',        tins: ['#3d2700', '#5c3d00', '#7f5500', '#a66f00', '#c7880a', '#e09f1f', '#f0bc42', '#fae08c'], paper: '#faf6ec' },
  { name: 'Violet Scale',      tins: ['#10002b', '#240046', '#3c096c', '#5a189a', '#7b2cbf', '#9d4edd', '#c77dff', '#e0aaff'], paper: '#f8f4fc' },
  { name: 'Pastel Studio',     tins: ['#f28482', '#f6bd60', '#84a59d', '#7ea8e8', '#f5cac3', '#cdb4db', '#bde0fe', '#a8dadc'], paper: '#fdfaf5' },
  { name: 'Earth & Clay',      tins: ['#b84a2b', '#d99b26', '#4a7c59', '#2b547e', '#8c3b2b', '#c97b36', '#6b705c', '#582f0e'], paper: '#efe7d6' },
  { name: 'Bauhaus',           tins: ['#d62828', '#f77f00', '#fcbf49', '#003049', '#1d3557', '#e63946', '#2a9d8f', '#141414'], paper: '#f4f1ea' },
  { name: 'Thermal Heat',      tins: ['#ff0000', '#ff5500', '#ff9900', '#ffee00', '#a600ff', '#5500ff', '#0044ff', '#00d9ff'], paper: '#100c1c' },
  { name: 'Sunset Coral',      tins: ['#ff4d6d', '#ff758f', '#ff8811', '#ffb703', '#ffd166', '#9b5de5', '#6a4c93', '#3a0ca3'], paper: '#fdf6ee' },
];
const PRESETS = COLOR_PRESETS;

const MAX_TINS = 8;
const EXTRA_COLOR_DEFAULTS = ['#e6007a', '#00c2d1', '#ff6b00', '#8b3dff', '#14b8a6', '#f43f5e', '#84cc16', '#3b82f6'];

export function initColorPickerModal({ initialTins, initialPaper, onChange, onConfirm }) {
  const overlay = document.getElementById('color-setup-modal');
  const svCanvas = document.getElementById('cp-sv-canvas');
  const svCtx = svCanvas.getContext('2d');
  const svCursor = document.getElementById('cp-sv-cursor');
  const hueCanvas = document.getElementById('cp-hue-canvas');
  const hueCtx = hueCanvas.getContext('2d');
  const hueCursor = document.getElementById('cp-hue-cursor');
  const previewSwatch = document.getElementById('cp-preview-swatch');
  const hexInput = document.getElementById('cp-hex');
  const rInput = document.getElementById('cp-r');
  const gInput = document.getElementById('cp-g');
  const bInput = document.getElementById('cp-b');
  const slotsListEl = document.getElementById('cp-slots-list');
  const addColorBtn = document.getElementById('cp-add-color-btn');
  const paperSlotBtn = document.getElementById('cp-paper-slot-btn');
  const presetSelect = document.getElementById('cp-preset-select');
  const startBtn = document.getElementById('cp-start-btn');
  const modePickerEl = document.getElementById('cp-mode-picker');
  const modeBtns = modePickerEl ? Array.from(modePickerEl.querySelectorAll('.cp-mode-btn')) : [];

  const state = {
    tins: [...initialTins].slice(0, MAX_TINS),
    paper: initialPaper,
    activeSlot: 0, // 0..(tins.length-1) = paint tins; 'paper' = Watercolor Paper
    mode: 'pendulum', // 'pendulum' | 'drop'
    h: 0,
    s: 0.85,
    v: 0.88,
  };

  let showModePicker = true;
  function updateModeButtons() {
    modeBtns.forEach((btn) => {
      const isAct = btn.dataset.mode === state.mode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });
    if (showModePicker && startBtn) {
      startBtn.textContent =
        state.mode === 'drop'
          ? 'Start Drop Painting'
          : state.mode === 'spin'
            ? 'Start Spin Painting'
            : 'Start Pendulum Painting';
    }
  }
  modeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const m = btn.dataset.mode === 'drop' ? 'drop' : btn.dataset.mode === 'spin' ? 'spin' : 'pendulum';
      state.mode = m;
      updateModeButtons();
    });
  });

  if (presetSelect) {
    presetSelect.innerHTML = PRESETS.map((p, idx) => `<option value="${idx}">${p.name}</option>`).join('');
    presetSelect.addEventListener('change', () => {
      const p = PRESETS[Number(presetSelect.value)];
      if (!p) return;
      state.tins = [...p.tins];
      state.paper = p.paper;
      if (state.activeSlot !== 'paper' && state.activeSlot >= state.tins.length) {
        state.activeSlot = 0;
      }
      renderSlotButtons();
      loadSlotIntoPicker(state.activeSlot);
      if (onChange) onChange({ tins: [...state.tins], paper: state.paper });
    });
  }

  function drawHueBar() {
    const w = hueCanvas.width;
    const h = hueCanvas.height;
    const grad = hueCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0 / 6, '#ff0000');
    grad.addColorStop(1 / 6, '#ffff00');
    grad.addColorStop(2 / 6, '#00ff00');
    grad.addColorStop(3 / 6, '#00ffff');
    grad.addColorStop(4 / 6, '#0000ff');
    grad.addColorStop(5 / 6, '#ff00ff');
    grad.addColorStop(1, '#ff0000');
    hueCtx.fillStyle = grad;
    hueCtx.fillRect(0, 0, w, h);
  }

  function drawSvSquare() {
    const w = svCanvas.width;
    const h = svCanvas.height;
    const pure = hsvToRgb(state.h, 1, 1);
    svCtx.fillStyle = `rgb(${pure.r}, ${pure.g}, ${pure.b})`;
    svCtx.fillRect(0, 0, w, h);

    const whiteGrad = svCtx.createLinearGradient(0, 0, w, 0);
    whiteGrad.addColorStop(0, 'rgba(255,255,255,1)');
    whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
    svCtx.fillStyle = whiteGrad;
    svCtx.fillRect(0, 0, w, h);

    const blackGrad = svCtx.createLinearGradient(0, 0, 0, h);
    blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
    blackGrad.addColorStop(1, 'rgba(0,0,0,1)');
    svCtx.fillStyle = blackGrad;
    svCtx.fillRect(0, 0, w, h);
  }

  function getActiveHex() {
    return state.activeSlot === 'paper' ? state.paper : (state.tins[state.activeSlot] || state.tins[0]);
  }

  function setActiveHex(hex) {
    if (state.activeSlot === 'paper') state.paper = hex;
    else if (state.activeSlot >= 0 && state.activeSlot < state.tins.length) state.tins[state.activeSlot] = hex;
  }

  function renderSlotButtons() {
    if (!slotsListEl) return;
    slotsListEl.innerHTML = '';
    const canRemove = state.tins.length > 1;
    state.tins.forEach((hex, idx) => {
      const row = document.createElement('div');
      row.className = 'cp-slot-row';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cp-slot-btn${state.activeSlot === idx ? ' active' : ''}`;
      btn.innerHTML = `
        <span class="cp-slot-swatch" style="background:${hex}"></span>
        <span class="cp-slot-name">Colour ${idx + 1}</span>
        <span class="cp-slot-hex">${hex.toUpperCase()}</span>
      `;
      btn.addEventListener('click', () => loadSlotIntoPicker(idx));
      row.appendChild(btn);

      if (canRemove) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'cp-slot-remove';
        rm.title = `Remove Colour ${idx + 1}`;
        rm.textContent = '×';
        rm.addEventListener('click', (e) => {
          e.stopPropagation();
          state.tins.splice(idx, 1);
          if (state.activeSlot !== 'paper') {
            if (state.activeSlot >= state.tins.length) state.activeSlot = state.tins.length - 1;
          }
          renderSlotButtons();
          loadSlotIntoPicker(state.activeSlot);
          if (onChange) onChange({ tins: [...state.tins], paper: state.paper });
        });
        row.appendChild(rm);
      }

      slotsListEl.appendChild(row);
    });

    if (addColorBtn) {
      addColorBtn.textContent = `+ Add Colour (${state.tins.length}/${MAX_TINS})`;
      addColorBtn.disabled = state.tins.length >= MAX_TINS;
      addColorBtn.style.display = state.tins.length >= MAX_TINS ? 'none' : '';
    }
    syncPaperBadge();
  }

  function syncPaperBadge() {
    if (!paperSlotBtn) return;
    paperSlotBtn.classList.toggle('active', state.activeSlot === 'paper');
    const sw = paperSlotBtn.querySelector('.cp-slot-swatch');
    const code = paperSlotBtn.querySelector('.cp-slot-hex');
    if (sw) sw.style.background = state.paper;
    if (code) code.textContent = state.paper.toUpperCase();
  }

  function syncSlotBadges() {
    if (slotsListEl) {
      const btns = slotsListEl.querySelectorAll('.cp-slot-btn');
      btns.forEach((btn, idx) => {
        const hex = state.tins[idx];
        if (!hex) return;
        btn.classList.toggle('active', idx === state.activeSlot);
        const sw = btn.querySelector('.cp-slot-swatch');
        const code = btn.querySelector('.cp-slot-hex');
        if (sw) sw.style.background = hex;
        if (code) code.textContent = hex.toUpperCase();
      });
    }
    syncPaperBadge();
  }

  function syncPickerFromHsv(notify = true) {
    drawSvSquare();
    const { r, g, b } = hsvToRgb(state.h, state.s, state.v);
    const hex = rgbToHex(r, g, b);
    setActiveHex(hex);

    svCursor.style.left = `${state.s * 100}%`;
    svCursor.style.top = `${(1 - state.v) * 100}%`;
    hueCursor.style.top = `${(state.h / 360) * 100}%`;

    previewSwatch.style.background = hex;
    if (document.activeElement !== hexInput) hexInput.value = hex.toUpperCase();
    if (document.activeElement !== rInput) rInput.value = r;
    if (document.activeElement !== gInput) gInput.value = g;
    if (document.activeElement !== bInput) bInput.value = b;

    syncSlotBadges();
    if (notify && onChange) {
      onChange({ tins: [...state.tins], paper: state.paper });
    }
  }

  function loadSlotIntoPicker(slotIdx) {
    state.activeSlot = slotIdx;
    const rgb = hexToRgb(getActiveHex()) || { r: 224, g: 30, b: 38 };
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    state.h = hsv.h;
    state.s = hsv.s;
    state.v = hsv.v;
    syncPickerFromHsv(false);
  }

  // Interactive SV drag
  let draggingSv = false;
  function updateSvFromPointer(e) {
    const rect = svCanvas.getBoundingClientRect();
    const sx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const sy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    state.s = sx;
    state.v = 1 - sy;
    syncPickerFromHsv(true);
  }
  svCanvas.addEventListener('pointerdown', (e) => {
    draggingSv = true;
    svCanvas.setPointerCapture(e.pointerId);
    updateSvFromPointer(e);
  });
  svCanvas.addEventListener('pointermove', (e) => {
    if (draggingSv) updateSvFromPointer(e);
  });
  svCanvas.addEventListener('pointerup', () => { draggingSv = false; });
  svCanvas.addEventListener('pointercancel', () => { draggingSv = false; });

  // Interactive Hue drag
  let draggingHue = false;
  function updateHueFromPointer(e) {
    const rect = hueCanvas.getBoundingClientRect();
    const hy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    state.h = hy * 359.9;
    syncPickerFromHsv(true);
  }
  hueCanvas.addEventListener('pointerdown', (e) => {
    draggingHue = true;
    hueCanvas.setPointerCapture(e.pointerId);
    updateHueFromPointer(e);
  });
  hueCanvas.addEventListener('pointermove', (e) => {
    if (draggingHue) updateHueFromPointer(e);
  });
  hueCanvas.addEventListener('pointerup', () => { draggingHue = false; });
  hueCanvas.addEventListener('pointercancel', () => { draggingHue = false; });

  // Paper slot & + Add Colour button
  if (paperSlotBtn) {
    paperSlotBtn.addEventListener('click', () => loadSlotIntoPicker('paper'));
  }
  if (addColorBtn) {
    addColorBtn.addEventListener('click', () => {
      if (state.tins.length >= MAX_TINS) return;
      const nextHex = EXTRA_COLOR_DEFAULTS[state.tins.length % EXTRA_COLOR_DEFAULTS.length];
      state.tins.push(nextHex);
      const newIdx = state.tins.length - 1;
      renderSlotButtons();
      loadSlotIntoPicker(newIdx);
      if (onChange) onChange({ tins: [...state.tins], paper: state.paper });
    });
  }
  renderSlotButtons();

  // Hex & RGB manual entry
  hexInput.addEventListener('input', () => {
    const rgb = hexToRgb(hexInput.value);
    if (!rgb) return;
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    state.h = hsv.h;
    state.s = hsv.s;
    state.v = hsv.v;
    syncPickerFromHsv(true);
  });

  const onRgbChange = () => {
    const r = Math.max(0, Math.min(255, parseInt(rInput.value, 10) || 0));
    const g = Math.max(0, Math.min(255, parseInt(gInput.value, 10) || 0));
    const b = Math.max(0, Math.min(255, parseInt(bInput.value, 10) || 0));
    const hsv = rgbToHsv(r, g, b);
    state.h = hsv.h;
    state.s = hsv.s;
    state.v = hsv.v;
    syncPickerFromHsv(true);
  };
  rInput.addEventListener('input', onRgbChange);
  gInput.addEventListener('input', onRgbChange);
  bInput.addEventListener('input', onRgbChange);

  let isOpen = false;
  function syncDockedTopOffset() {
    const controlsEl = document.getElementById('controls');
    const cardEl = overlay ? overlay.querySelector('.cp-card') : null;
    if (!controlsEl || !overlay) return;
    const rect = controlsEl.getBoundingClientRect();
    const topPx = Math.max(16, Math.round(rect.bottom + 8));
    overlay.style.paddingTop = `${topPx}px`;
    if (cardEl) {
      cardEl.style.maxHeight = `calc(100vh - ${topPx + 16}px)`;
    }
  }
  window.addEventListener('resize', () => {
    if (isOpen) syncDockedTopOffset();
  });
  const _controlsElForDock = document.getElementById('controls');
  if (_controlsElForDock && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (isOpen) syncDockedTopOffset();
    });
    ro.observe(_controlsElForDock);
  }

  function open(label = 'Start Painting', { allowModeSelect = false } = {}) {
    isOpen = true;
    showModePicker = !!allowModeSelect;
    if (modePickerEl) {
      modePickerEl.classList.toggle('hidden', !showModePicker);
    }
    if (showModePicker) {
      updateModeButtons();
    } else {
      startBtn.textContent = label;
    }
    syncDockedTopOffset();
    overlay.classList.remove('hidden');
    loadSlotIntoPicker(state.activeSlot);
  }
  function close() {
    isOpen = false;
    overlay.classList.add('hidden');
  }

  function setColors({ tins, paper }) {
    if (Array.isArray(tins) && tins.length > 0) {
      state.tins = tins.slice(0, MAX_TINS);
      if (state.activeSlot !== 'paper' && state.activeSlot >= state.tins.length) {
        state.activeSlot = 0;
      }
    }
    if (paper) state.paper = paper;
    renderSlotButtons();
    loadSlotIntoPicker(state.activeSlot);
  }

  startBtn.addEventListener('click', () => {
    close();
    if (onConfirm) onConfirm({ tins: [...state.tins], paper: state.paper, mode: state.mode });
  });

  drawHueBar();
  loadSlotIntoPicker(0);
  updateModeButtons();

  return {
    open,
    close,
    setColors,
    isOpen: () => isOpen,
    getColors: () => ({ tins: [...state.tins], paper: state.paper, mode: state.mode }),
  };
}

/**
 * AAA Game-Style Procedural Liquid Splatter & Meniscus Atlas
 *
 * Pre-generates a rich bank of high-resolution fluid alpha + raised-meniscus height masks
 * modeling real liquid-impact physics (Worthington jets, coronal rim breakup, Rayleigh-Plateau
 * ligament beading, grazing cast-off whip streaks, and micro-aerosol mist):
 *
 *  - `crown`  (8 variants, 256x256): Steep impacts (< 28 deg) — pooled wet core, smooth undulating
 *    meniscus, 12–24 hairline radiating spines terminating in round bulbous droplet tips + fine mist halo.
 *  - `oblique` (8 variants, 320x192): Angled impacts (28–55 deg) — elongated asymmetric head,
 *    forward-shooting coronal fingers & pinched-off teardrops along the leading travel vector.
 *  - `streak`  (8 variants, 384x160): Grazing / high-velocity cast-off (> 55 deg) — whipped liquid
 *    ligaments, beaded Rayleigh-Plateau trails, forked micro-tails, and razor-fine velocity spray.
 *
 * Each variant stores:
 *  - `alphaCanvas`: white RGB + physically varied alpha (for fast offscreen tinting & compositing)
 *  - `rimCanvas`:   concentrated meniscus-edge alpha (for capillary darker rim pooling)
 *  - `bumpCanvas`:  raised wet meniscus & bead heightmap for glossy 3D specular highlights
 */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function traceSmoothClosed(ctx, pts) {
  const n = pts.length;
  if (n < 3) return;
  const last = pts[n - 1];
  const first = pts[0];
  ctx.beginPath();
  ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
  for (let i = 0; i < n; i++) {
    const c = pts[i];
    const nx = pts[(i + 1) % n];
    ctx.quadraticCurveTo(c.x, c.y, (c.x + nx.x) * 0.5, (c.y + nx.y) * 0.5);
  }
  ctx.closePath();
}

/**
 * Draws a physically realistic liquid ligament / coronal finger:
 * broad smooth fillet base -> pinched hairline neck -> rounded bulbous droplet head (surface tension!).
 */
function drawLiquidSpine(ctx, x0, y0, ang, len, baseW, tipR, bend, alpha = 0.95) {
  const cosA = Math.cos(ang);
  const sinA = Math.sin(ang);
  const nx = -sinA;
  const ny = cosA;

  const ex = x0 + cosA * len + nx * bend;
  const ey = y0 + sinA * len + ny * bend;
  const mx = x0 + cosA * (len * 0.52) + nx * (bend * 0.42);
  const my = y0 + sinA * (len * 0.52) + ny * (bend * 0.42);
  const neckW = Math.max(0.45, baseW * 0.24);

  ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
  ctx.beginPath();
  ctx.moveTo(x0 - nx * baseW, y0 - ny * baseW);
  ctx.quadraticCurveTo(mx - nx * neckW, my - ny * neckW, ex - nx * (tipR * 0.55), ey - ny * (tipR * 0.55));
  ctx.lineTo(ex + nx * (tipR * 0.55), ey + ny * (tipR * 0.55));
  ctx.quadraticCurveTo(mx + nx * neckW, my + ny * neckW, x0 + nx * baseW, y0 + ny * baseW);
  ctx.closePath();
  ctx.fill();

  // Bulbous surface-tension droplet bead at the tip of the spine
  if (tipR > 0.6) {
    ctx.beginPath();
    ctx.ellipse(ex + cosA * tipR * 0.25, ey + sinA * tipR * 0.25, tipR * 1.18, tipR * 0.94, ang, 0, Math.PI * 2);
    ctx.fill();
  }
}

/**
 * Draws a tapered teardrop / elliptical liquid bead aligned along travel angle `ang`.
 */
function drawTeardrop(ctx, cx, cy, rx, ry, ang, alpha = 0.95) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(ang);
  ctx.fillStyle = `rgba(255,255,255,${alpha.toFixed(3)})`;
  ctx.beginPath();
  ctx.moveTo(rx, 0);
  ctx.bezierCurveTo(rx, ry * 0.85, -rx * 0.25, ry * 1.05, -rx * 1.15, 0);
  ctx.bezierCurveTo(-rx * 0.25, -ry * 1.05, rx, -ry * 0.85, rx, 0);
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}

/**
 * Derives a capillary meniscus-rim mask & glossy heightmap directly from a painted alpha mask
 * using fast 2D alpha-gradient edge detection (no expensive blur filters needed!).
 */
function buildRimAndBumpFromAlpha(alphaCanvas) {
  const w = alphaCanvas.width;
  const h = alphaCanvas.height;
  const aData = alphaCanvas.getContext('2d').getImageData(0, 0, w, h).data;

  const rimCanvas = document.createElement('canvas');
  rimCanvas.width = w;
  rimCanvas.height = h;
  const rimCtx = rimCanvas.getContext('2d');
  const rimImg = rimCtx.createImageData(w, h);
  const rOut = rimImg.data;

  const bumpCanvas = document.createElement('canvas');
  bumpCanvas.width = w;
  bumpCanvas.height = h;
  const bumpCtx = bumpCanvas.getContext('2d');
  const bumpImg = bumpCtx.createImageData(w, h);
  const bOut = bumpImg.data;

  for (let y = 0; y < h; y++) {
    const yU = Math.max(0, y - 2);
    const yD = Math.min(h - 1, y + 2);
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const a = aData[idx + 3];
      if (a < 8) continue;

      const xL = Math.max(0, x - 2);
      const xR = Math.min(w - 1, x + 2);
      const aMin = Math.min(
        aData[(yU * w + x) * 4 + 3],
        aData[(yD * w + x) * 4 + 3],
        aData[(y * w + xL) * 4 + 3],
        aData[(y * w + xR) * 4 + 3]
      );

      // Edge detector: strong along outer meniscus boundary (capillary pigment ring + raised surface-tension lip!)
      const edge = Math.max(0, Math.min(1, (a - aMin) / 180));
      const aNorm = a / 255;

      // Darker rim pooling channel (concentrated at outer 2-3 px meniscus)
      const rimA = Math.round(Math.min(255, edge * 215 * aNorm));
      rOut[idx] = 255;
      rOut[idx + 1] = 255;
      rOut[idx + 2] = 255;
      rOut[idx + 3] = rimA;

      // Wet specular bump height: domed interior (185) + crisp raised meniscus lip (255)
      const hVal = Math.round(Math.min(255, (0.68 + 0.32 * edge) * 255));
      bOut[idx] = hVal;
      bOut[idx + 1] = hVal;
      bOut[idx + 2] = hVal;
      bOut[idx + 3] = Math.round(a * 0.92);
    }
  }

  rimCtx.putImageData(rimImg, 0, 0);
  bumpCtx.putImageData(bumpImg, 0, 0);
  return { rimCanvas, bumpCanvas };
}

function generateCrownVariant(seed) {
  const rng = mulberry32(seed);
  const size = 256;
  const cx = size * 0.5;
  const cy = size * 0.5;
  const baseR = size * (0.17 + rng() * 0.045);

  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d');

  // 1. Smooth organic wet core puddle (32-point double-smoothed harmonic contour)
  const n = 32;
  const p1 = rng() * Math.PI * 2, p2 = rng() * Math.PI * 2, p3 = rng() * Math.PI * 2;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const wave = 1.0 + Math.sin(a * 2 + p1) * 0.09 + Math.cos(a * 3 + p2) * 0.075 + Math.sin(a * 5 + p3) * 0.05;
    const r = baseR * wave;
    pts.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r });
  }
  ctx.fillStyle = 'rgba(255,255,255,0.96)';
  traceSmoothClosed(ctx, pts);
  ctx.fill();

  // 2. Coronal Worthington-jet spines radiating out from the rim with bulbous tips + detached droplets
  const spineCount = 12 + Math.floor(rng() * 11);
  for (let i = 0; i < spineCount; i++) {
    const a = (i / spineCount) * Math.PI * 2 + (rng() - 0.5) * 0.34;
    const len = baseR * (0.35 + Math.pow(rng(), 1.35) * 1.35);
    const baseW = 2.4 + rng() * 4.4;
    const tipR = 1.4 + rng() * 3.4;
    const bend = (rng() - 0.5) * len * 0.22;
    const sx = cx + Math.cos(a) * (baseR * 0.80);
    const sy = cy + Math.sin(a) * (baseR * 0.80);
    drawLiquidSpine(ctx, sx, sy, a, len, baseW, tipR, bend, 0.94);

    // Detached satellite teardrop flying beyond the tip of longer spines (Rayleigh-Plateau breakup!)
    if (rng() < 0.72) {
      const gap = tipR * (1.8 + rng() * 4.5) + len * (0.12 + rng() * 0.45);
      const dx = sx + Math.cos(a) * (len + gap);
      const dy = sy + Math.sin(a) * (len + gap);
      const dr = 1.1 + Math.pow(rng(), 1.6) * 4.2;
      drawTeardrop(ctx, dx, dy, dr * (1.25 + rng() * 0.7), dr * 0.85, a, 0.92);
    }
  }

  // 3. Micro-aerosol halo of 45–75 fine pinpoint spray dots around the impact zone
  const mistCount = 45 + Math.floor(rng() * 32);
  for (let i = 0; i < mistCount; i++) {
    const a = rng() * Math.PI * 2;
    const dist = baseR * (1.15 + Math.pow(rng(), 0.75) * 1.95);
    const r = 0.65 + Math.pow(rng(), 2.2) * 2.4;
    const elong = 1.0 + rng() * 0.8;
    ctx.save();
    ctx.translate(cx + Math.cos(a) * dist, cy + Math.sin(a) * dist);
    ctx.rotate(a);
    ctx.fillStyle = `rgba(255,255,255,${(0.75 + rng() * 0.22).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, r * elong, r, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  const { rimCanvas, bumpCanvas } = buildRimAndBumpFromAlpha(c);
  return { alphaCanvas: c, rimCanvas, bumpCanvas, anchorX: 0.5, anchorY: 0.5 };
}

function generateObliqueVariant(seed) {
  const rng = mulberry32(seed);
  const w = 320;
  const h = 192;
  // Impact point sits near left-third; splash jets forward along +X!
  const cx = w * 0.28;
  const cy = h * 0.50;
  const rx = w * (0.11 + rng() * 0.03);
  const ry = h * (0.14 + rng() * 0.035);

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');

  // 1. Asymmetric oblique impact puddle (blunt back heel, stretched forward leading crown)
  const n = 32;
  const p1 = rng() * Math.PI * 2, p2 = rng() * Math.PI * 2;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const cosA = Math.cos(a);
    const fwdStretch = cosA > 0 ? (1.0 + cosA * 0.68) : (0.84 + (1 + cosA) * 0.16);
    const wave = 1.0 + Math.sin(a * 3 + p1) * 0.08 + Math.cos(a * 5 + p2) * 0.06;
    pts.push({
      x: cx + cosA * rx * fwdStretch * wave,
      y: cy + Math.sin(a) * ry * wave,
    });
  }
  ctx.fillStyle = 'rgba(255,255,255,0.96)';
  traceSmoothClosed(ctx, pts);
  ctx.fill();

  // 2. Forward-fanning directional liquid spines shooting along +X (angle in [-1.05, +1.05] rad)
  const jetCount = 10 + Math.floor(rng() * 8);
  for (let i = 0; i < jetCount; i++) {
    const spread = (rng() - 0.5) * 1.95;
    const fwdFactor = Math.max(0.25, Math.cos(spread));
    const len = w * (0.10 + Math.pow(rng(), 1.25) * 0.28) * fwdFactor;
    const baseW = (2.2 + rng() * 4.5) * (0.65 + 0.35 * fwdFactor);
    const tipR = 1.4 + rng() * 3.2;
    const bend = (rng() - 0.5) * len * 0.18;
    const sx = cx + Math.cos(spread) * rx * 0.95;
    const sy = cy + Math.sin(spread) * ry * 0.78;
    drawLiquidSpine(ctx, sx, sy, spread, len, baseW, tipR, bend, 0.94);

    // Chain of 1–3 pinched-off Rayleigh-Plateau beads flying ahead of the spine!
    const beads = 1 + Math.floor(rng() * 3);
    let curD = len + tipR * 1.8;
    for (let b = 0; b < beads; b++) {
      curD += 4 + rng() * (w * 0.075) * fwdFactor;
      const bx = sx + Math.cos(spread) * curD;
      const by = sy + Math.sin(spread) * curD + (rng() - 0.5) * 5;
      if (bx > w - 6 || by < 4 || by > h - 4) break;
      const br = Math.max(0.9, (3.4 - b * 0.8) * (0.55 + rng() * 0.7));
      drawTeardrop(ctx, bx, by, br * (1.5 + rng() * 0.9), br * 0.78, spread, 0.92);
    }
  }

  // 3. Fine forward-cone mist & trailing back-rim micro-specks
  const mistCount = 55 + Math.floor(rng() * 35);
  for (let i = 0; i < mistCount; i++) {
    const isFwd = rng() < 0.82;
    const a = isFwd ? (rng() - 0.5) * 1.75 : Math.PI + (rng() - 0.5) * 1.8;
    const maxD = isFwd ? w * 0.65 : w * 0.20;
    const dist = rx * 0.9 + Math.pow(rng(), 0.78) * maxD;
    const px = cx + Math.cos(a) * dist;
    const py = cy + Math.sin(a) * dist * (isFwd ? 0.68 : 0.9);
    if (px < 3 || px > w - 3 || py < 3 || py > h - 3) continue;
    const r = 0.6 + Math.pow(rng(), 2.2) * 2.2;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(a);
    ctx.fillStyle = `rgba(255,255,255,${(0.70 + rng() * 0.26).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, r * (1.3 + rng() * 1.2), r * 0.85, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  const { rimCanvas, bumpCanvas } = buildRimAndBumpFromAlpha(c);
  return { alphaCanvas: c, rimCanvas, bumpCanvas, anchorX: 0.28, anchorY: 0.5 };
}

function generateStreakVariant(seed) {
  const rng = mulberry32(seed);
  const w = 384;
  const h = 160;
  // Grazing cast-off whip streak: heavy landing head on left, long beaded ligament ribbons whipping right!
  const cx = w * 0.14;
  const cy = h * 0.50;

  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');

  // 1. Elongated grazing teardrop landing head
  const headRx = 14 + rng() * 14;
  const headRy = 5.5 + rng() * 6.5;
  drawTeardrop(ctx, cx, cy, headRx, headRy, 0, 0.96);

  // 2. Primary + secondary whipping liquid ligaments with smooth tapering & pinched beads
  const ribbonCount = 3 + Math.floor(rng() * 4);
  for (let rIdx = 0; rIdx < ribbonCount; rIdx++) {
    const spread = (rng() - 0.5) * (rIdx === 0 ? 0.14 : 0.44);
    const len = w * (rIdx === 0 ? (0.42 + rng() * 0.28) : (0.20 + rng() * 0.34));
    const baseW = rIdx === 0 ? (headRy * 0.68) : (1.6 + rng() * 3.0);
    const tipR = 1.2 + rng() * 2.6;
    const bend = (rng() - 0.5) * h * 0.14;
    const sx = cx + (rng() - 0.3) * headRx * 0.8;
    const sy = cy + (rng() - 0.5) * headRy * 1.1;
    drawLiquidSpine(ctx, sx, sy, spread, len, baseW, tipR, bend, 0.93);

    // Trailing pinched-off Rayleigh-Plateau micro-beads along the continuation trajectory
    const beadCount = 2 + Math.floor(rng() * 5);
    let d = len + 3 + rng() * 8;
    for (let b = 0; b < beadCount; b++) {
      const bx = sx + Math.cos(spread) * d;
      const by = sy + Math.sin(spread) * d + bend + (rng() - 0.5) * 4;
      if (bx > w - 5 || by < 4 || by > h - 4) break;
      const br = Math.max(0.75, (2.6 - b * 0.32) * (0.6 + rng() * 0.65));
      drawTeardrop(ctx, bx, by, br * (2.1 + rng() * 1.5), br * 0.72, spread, 0.90);
      d += 6 + rng() * 18;
    }
  }

  // 3. Razor-fine high-velocity shear mist scattered along the narrow cast-off cone
  const mistCount = 50 + Math.floor(rng() * 40);
  for (let i = 0; i < mistCount; i++) {
    const u = Math.pow(rng(), 0.85);
    const px = cx + u * (w * 0.82);
    const coneHalf = 8 + u * (h * 0.36);
    const py = cy + (rng() - 0.5) * 2 * coneHalf;
    if (px < 3 || px > w - 3 || py < 3 || py > h - 3) continue;
    const r = 0.55 + Math.pow(rng(), 2.3) * 1.9;
    const elong = 1.5 + rng() * 2.4;
    const ang = Math.atan2(py - cy, Math.max(12, px - cx));
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(ang);
    ctx.fillStyle = `rgba(255,255,255,${(0.68 + rng() * 0.28).toFixed(2)})`;
    ctx.beginPath();
    ctx.ellipse(0, 0, r * elong, r * 0.75, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  const { rimCanvas, bumpCanvas } = buildRimAndBumpFromAlpha(c);
  return { alphaCanvas: c, rimCanvas, bumpCanvas, anchorX: 0.14, anchorY: 0.5 };
}

export class SplatterAtlas {
  constructor() {
    this.crown = [];
    this.oblique = [];
    this.streak = [];

    for (let i = 0; i < 8; i++) {
      const cVar = generateCrownVariant(104729 + i * 7919);
      cVar.id = i;
      this.crown.push(cVar);
      const oVar = generateObliqueVariant(224737 + i * 6271);
      oVar.id = 8 + i;
      this.oblique.push(oVar);
      const sVar = generateStreakVariant(350377 + i * 8191);
      sVar.id = 16 + i;
      this.streak.push(sVar);
    }

    // Reusable offscreen rim scratch buffer + LRU cache of tinted stamps (up to 72 entries -> 3x-4x faster bursts!)
    this._rimTintCanvas = document.createElement('canvas');
    this._rimTintCanvas.width = 384;
    this._rimTintCanvas.height = 256;
    this._rimTintCtx = this._rimTintCanvas.getContext('2d');

    this._tintCache = new Map();
    this._tintCacheMax = 72;
  }

  /**
   * Selects the physically matching splatter variant based on impact incidence angle:
   *  - `impactRatio = vHoriz / |vVert|`
   *  - `< 0.55` -> steep `crown` splash
   *  - `0.55..1.45` -> angled `oblique` directional fan
   *  - `> 1.45` -> grazing high-velocity `streak` cast-off ribbon
   */
  pickVariant(impactRatio) {
    const bank = impactRatio < 0.55 ? this.crown : (impactRatio < 1.45 ? this.oblique : this.streak);
    return bank[Math.floor(Math.random() * bank.length)];
  }

  /**
   * Tints a splatter variant with base pigment `(coreR, coreG, coreB)` plus darker pooled
   * capillary meniscus rim `(rimR, rimG, rimB)`. Uses an LRU cache keyed by variant + colors
   * so repeated droplets from the same paint tin skip all 3 offscreen compositing passes!
   */
  prepareTintedStamp(variant, coreR, coreG, coreB, rimR, rimG, rimB, opacity = 0.94) {
    const w = variant.alphaCanvas.width;
    const h = variant.alphaCanvas.height;
    const opQ = Math.round(opacity * 20); // 5% quantized opacity (visually identical, high cache hit rate)
    const key = `${variant.id}|${coreR},${coreG},${coreB}|${rimR},${rimG},${rimB}|${opQ}`;

    const cached = this._tintCache.get(key);
    if (cached) {
      // Refresh LRU recency
      this._tintCache.delete(key);
      this._tintCache.set(key, cached);
      return cached;
    }

    let entry;
    if (this._tintCache.size >= this._tintCacheMax) {
      // Recycle the oldest canvas from the LRU cache (zero new DOM canvas allocation!)
      const oldestKey = this._tintCache.keys().next().value;
      entry = this._tintCache.get(oldestKey);
      this._tintCache.delete(oldestKey);
      if (entry.canvas.width !== w || entry.canvas.height !== h) {
        entry.canvas.width = w;
        entry.canvas.height = h;
      }
      entry.w = w;
      entry.h = h;
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      entry = { canvas, ctx: canvas.getContext('2d'), w, h };
    }

    const ctx = entry.ctx;
    const rCtx = this._rimTintCtx;

    // 1. Tint main fluid alpha silhouette with rich pigment color
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1.0;
    ctx.clearRect(0, 0, w, h);
    ctx.globalAlpha = opQ / 20;
    ctx.drawImage(variant.alphaCanvas, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.globalAlpha = 1.0;
    ctx.fillStyle = `rgb(${coreR}, ${coreG}, ${coreB})`;
    ctx.fillRect(0, 0, w, h);

    // 2. Tint capillary meniscus rim mask with darker pooled (or wet-mixed!) rim color
    rCtx.globalCompositeOperation = 'source-over';
    rCtx.globalAlpha = 1.0;
    rCtx.clearRect(0, 0, w, h);
    rCtx.drawImage(variant.rimCanvas, 0, 0);
    rCtx.globalCompositeOperation = 'source-in';
    rCtx.fillStyle = `rgb(${rimR}, ${rimG}, ${rimB})`;
    rCtx.fillRect(0, 0, w, h);

    // 3. Composite meniscus rim cleanly onto the fluid silhouette
    ctx.globalCompositeOperation = 'source-atop';
    ctx.globalAlpha = 0.62;
    ctx.drawImage(this._rimTintCanvas, 0, 0, w, h, 0, 0, w, h);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1.0;

    this._tintCache.set(key, entry);
    return entry;
  }
}

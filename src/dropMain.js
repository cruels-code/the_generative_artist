import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { HumanoidRagdoll } from './ragdoll.js';
import { buildPlaygroundArena, PAPER_SIZE } from './arena.js';
import { createWarehouseDofRenderer } from './warehouseDof.js';
import { loadPrebakedClip } from './standUpAnim.js';
import { SplatterAtlas } from './splatterAtlas.js';
import { COLOR_PRESETS } from './colorPickerModal.js';
import { initAiDirector } from './aiDirector.js';
import {
  savePaperTransfer,
  consumePaperTransfer,
  canvasToTransferData,
  blobToDrawable,
  saveCanvasAutosave,
  loadCanvasAutosave,
  clearCanvasAutosave,
} from './paperTransfer.js';

if (import.meta.hot) {
  import.meta.hot.dispose(() => window.location.reload());
}

const IS_MOBILE =
  /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900);

const MASTER_SIZE = IS_MOBILE ? 2000 : 3480;
const BUMP_SIZE = IS_MOBILE ? 512 : 1024;
const OUTER_SIZE = IS_MOBILE ? 512 : 1024;
const OUTER_SPAN = 40.0;
const OUTER_HALF = OUTER_SPAN * 0.5;
const WET_GRID_SIZE = 360;
const MAX_DROPS = 900;
const CONTACT_RT_SIZE = 160;
const CONTACT_HALF_SPAN = 1.45; // 2.9m x 2.9m orthographic capture window under each ragdoll
const CONTACT_SLICE_HEIGHT = 0.24; // 24cm floor-contact depth slice for genuine 3D body imprints

const DROP_INTERVAL = 1.0; // 1 ragdoll per second
const MAX_ACTIVE_RAGDOLLS = IS_MOBILE ? 6 : 18;
const MAX_LIFETIME_SEC = 28.0;

// Classic 8-colour artist palette (unified across Pendulum Lab, Drop Studio & Spin Studio!)
const MAX_PALETTE_COLORS = 8;
const DEFAULT_COLORS = [...COLOR_PRESETS[0].tins];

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
  return { h, s, v: max };
}

function rgbToHex(r, g, b) {
  const to2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${to2(r)}${to2(g)}${to2(b)}`;
}

function hexToRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function hexToPaletteSpec(hex, idx) {
  const rgb = hexToRgb(hex) || { r: 224, g: 32, b: 42 };
  return {
    name: `Color ${idx + 1}`,
    hex: rgbToHex(rgb.r, rgb.g, rgb.b),
    rgb: [rgb.r, rgb.g, rgb.b],
  };
}

const loaderEl = document.getElementById('loader');
const loaderBarEl = document.getElementById('loader-bar-fill');
const loaderStatusEl = document.getElementById('loader-status');
const statDroppedEl = document.getElementById('stat-dropped');
const statActiveEl = document.getElementById('stat-active');
const toastEl = document.getElementById('toast');

function setProgress(pct, msg) {
  if (loaderBarEl) loaderBarEl.style.width = `${Math.min(100, Math.max(5, pct))}%`;
  if (loaderStatusEl) loaderStatusEl.textContent = msg;
}

let toastTimer = null;
function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// Precomputed log & normalized reflectance LUTs for 4x faster subtractive pigment mixing (zero Math.pow overhead!)
const PIGMENT_LOG_LUT = new Float32Array(256);
const PIGMENT_NORM_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const n = Math.max(0.035, i / 255);
  PIGMENT_NORM_LUT[i] = n;
  PIGMENT_LOG_LUT[i] = Math.log(n);
}

/**
 * Physically inspired subtractive pigment mixer (geometric reflectance + slight opaque body)
 * accelerated via LUT so Blue + Yellow -> vibrant Green, Red + Yellow -> Orange, Red + Blue -> Violet!
 */
function mixPigments(r1, g1, b1, r2, g2, b2, t) {
  const u = t <= 0 ? 0 : t >= 1 ? 1 : t;
  const inv = 1 - u;
  const i1r = r1 < 0 ? 0 : r1 > 255 ? 255 : r1 | 0;
  const i1g = g1 < 0 ? 0 : g1 > 255 ? 255 : g1 | 0;
  const i1b = b1 < 0 ? 0 : b1 > 255 ? 255 : b1 | 0;
  const i2r = r2 < 0 ? 0 : r2 > 255 ? 255 : r2 | 0;
  const i2g = g2 < 0 ? 0 : g2 > 255 ? 255 : g2 | 0;
  const i2b = b2 < 0 ? 0 : b2 > 255 ? 255 : b2 | 0;

  const mr = Math.exp(PIGMENT_LOG_LUT[i1r] * inv + PIGMENT_LOG_LUT[i2r] * u) * 0.80 + (PIGMENT_NORM_LUT[i1r] * inv + PIGMENT_NORM_LUT[i2r] * u) * 0.20;
  const mg = Math.exp(PIGMENT_LOG_LUT[i1g] * inv + PIGMENT_LOG_LUT[i2g] * u) * 0.80 + (PIGMENT_NORM_LUT[i1g] * inv + PIGMENT_NORM_LUT[i2g] * u) * 0.20;
  const mb = Math.exp(PIGMENT_LOG_LUT[i1b] * inv + PIGMENT_LOG_LUT[i2b] * u) * 0.80 + (PIGMENT_NORM_LUT[i1b] * inv + PIGMENT_NORM_LUT[i2b] * u) * 0.20;

  return {
    r: mr >= 1 ? 255 : (mr * 255 + 0.5) | 0,
    g: mg >= 1 ? 255 : (mg * 255 + 0.5) | 0,
    b: mb >= 1 ? 255 : (mb * 255 + 0.5) | 0,
  };
}

/**
 * Generates a seamless procedural paper-tooth & skin/fabric-grain noise lookup table (256x256)
 * so every 3D body contact imprint catches on cold-press canvas fibers organically.
 */
function createPaperToothNoise(size = 256) {
  const table = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Deterministic multi-frequency hash grain
      let h1 = Math.imul(x, 374761393) + Math.imul(y, 668265263);
      h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177) >>> 0;
      const fine = ((h1 ^ (h1 >>> 16)) >>> 0) / 4294967295;

      const x2 = x >> 2;
      const y2 = y >> 2;
      let h2 = Math.imul(x2, 2246822519) + Math.imul(y2, 3266489917);
      h2 = Math.imul(h2 ^ (h2 >>> 13), 668265263) >>> 0;
      const coarse = ((h2 ^ (h2 >>> 16)) >>> 0) / 4294967295;

      // Subtle woven canvas thread rhythm
      const weave = 0.5 + 0.5 * Math.sin(x * 0.85) * Math.sin(y * 0.85);
      table[y * size + x] = fine * 0.45 + coarse * 0.35 + weave * 0.20;
    }
  }
  return { table, size };
}

/**
 * Real-time orthographic bottom-up 3D floor-contact scanner:
 * Looks straight UP (+Y) from just beneath the canvas with a 24cm depth slice so every pixel
 * captures the exact 3D skinned-mesh silhouette pressing against the floor (ribs, folds, elbows, knees, head, fingers).
 */
class BodyContactScanner {
  constructor(renderer, scene) {
    this.renderer = renderer;
    this.scene = scene;

    this.rt = new THREE.WebGLRenderTarget(CONTACT_RT_SIZE, CONTACT_RT_SIZE, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      depthBuffer: true,
    });

    this.camera = new THREE.OrthographicCamera(
      -CONTACT_HALF_SPAN,
      CONTACT_HALF_SPAN,
      CONTACT_HALF_SPAN,
      -CONTACT_HALF_SPAN,
      0.01,
      CONTACT_SLICE_HEIGHT + 0.08
    );
    this.camera.up.set(0, 0, -1);

    this.depthMat = new THREE.MeshDepthMaterial();
    this.depthMat.side = THREE.DoubleSide;

    this.pixelBuf = new Uint8Array(CONTACT_RT_SIZE * CONTACT_RT_SIZE * 4);
    this._clearColor = new THREE.Color(0x000000);
    this._prevClearColor = new THREE.Color();

    // WebGL2 Async Pixel Buffer Object (desktop only; mobile uses fast 160x160 readPixels)
    this.isWebGL2 = !!(renderer.capabilities && renderer.capabilities.isWebGL2);
    this.usePbo = !IS_MOBILE && this.isWebGL2;
    this.pbo = null;
    this.pendingJob = null;
    if (this.usePbo) {
      try {
        const gl = renderer.getContext();
        this.pbo = gl.createBuffer();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, this.pixelBuf.byteLength, gl.STREAM_READ);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      } catch (err) {
        console.warn('[drop] PBO setup failed, falling back to readRenderTargetPixels:', err);
        this.usePbo = false;
        this.pbo = null;
      }
    }
  }

  hasPending() {
    return this.pendingJob !== null;
  }

  cancelPending() {
    if (this.pendingJob && this.pendingJob.meta) {
      this.pendingJob.meta.cancelled = true;
    }
  }

  /**
   * Non-blocking check for the in-flight WebGL2 PBO readback. Returns `{ pixels, meta }`
   * as soon as the GPU fence signals (typically next frame) with ZERO CPU-GPU pipeline stall!
   */
  pollCompletedScan() {
    if (!this.pendingJob || !this.usePbo) return null;
    const gl = this.renderer.getContext();
    const job = this.pendingJob;
    if (!job.sync) {
      this.pendingJob = null;
      return null;
    }
    try {
      const status = gl.clientWaitSync(job.sync, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) {
        return null;
      }
      gl.deleteSync(job.sync);
      this.pendingJob = null;
      if (status === gl.WAIT_FAILED || job.meta.cancelled) {
        return null;
      }
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.pixelBuf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return { pixels: this.pixelBuf, meta: job.meta };
    } catch (err) {
      console.warn('[drop] PBO poll fallback:', err);
      this.pendingJob = null;
      this.usePbo = false;
      try { gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); } catch (_) {}
      return null;
    }
  }

  /**
   * Captures a `CONTACT_RT_SIZE x CONTACT_RT_SIZE` depth contact map centered at `(cx, cz)`
   * for a single ragdoll's skinned mesh. On desktop WebGL2, queues an async PBO readback and returns `null`
   * (result delivered via `pollCompletedScan()` on the next frame with zero main-thread stall).
   */
  beginScanRagdoll(ragdollModel, cx, cz, meta) {
    const renderer = this.renderer;
    const scene = this.scene;

    // Start 8cm below y=0 so slightly floor-penetrating soles/folds never get near-plane clipped
    this.camera.position.set(cx, -0.08, cz);
    this.camera.lookAt(cx, 1.0, cz);
    this.camera.updateMatrixWorld(true);

    // Temporarily isolate only this ragdoll's model in the scene
    const savedVis = [];
    for (let i = 0; i < scene.children.length; i++) {
      const child = scene.children[i];
      savedVis.push(child.visible);
      child.visible = child === ragdollModel;
    }

    const prevOverride = scene.overrideMaterial;
    const prevBg = scene.background;
    const prevFog = scene.fog;
    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevClearAlpha = renderer.getClearAlpha();
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    renderer.getClearColor(this._prevClearColor);

    scene.overrideMaterial = this.depthMat;
    scene.background = null;
    scene.fog = null;
    renderer.shadowMap.autoUpdate = false;

    let immediateResult = null;
    try {
      renderer.setRenderTarget(this.rt);
      renderer.autoClear = true;
      renderer.setClearColor(this._clearColor, 0);
      renderer.clear(true, true, false);
      renderer.render(scene, this.camera);

      if (this.usePbo && this.pbo) {
        const gl = renderer.getContext();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
        gl.readPixels(0, 0, CONTACT_RT_SIZE, CONTACT_RT_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.flush();
        if (sync) {
          this.pendingJob = { sync, meta };
        } else {
          renderer.readRenderTargetPixels(
            this.rt,
            0,
            0,
            CONTACT_RT_SIZE,
            CONTACT_RT_SIZE,
            this.pixelBuf
          );
          immediateResult = { pixels: this.pixelBuf, meta };
        }
      } else {
        renderer.readRenderTargetPixels(
          this.rt,
          0,
          0,
          CONTACT_RT_SIZE,
          CONTACT_RT_SIZE,
          this.pixelBuf
        );
        immediateResult = { pixels: this.pixelBuf, meta };
      }
    } catch (err) {
      console.warn('[drop] contact scan fallback:', err);
      this.usePbo = false;
      this.pendingJob = null;
    } finally {
      // Restore renderer & scene state cleanly
      renderer.setRenderTarget(prevTarget);
      renderer.setClearColor(this._prevClearColor, prevClearAlpha);
      renderer.autoClear = prevAutoClear;
      renderer.shadowMap.autoUpdate = prevShadowAuto;
      scene.overrideMaterial = prevOverride;
      scene.background = prevBg;
      scene.fog = prevFog;

      for (let i = 0; i < scene.children.length; i++) {
        scene.children[i].visible = savedVis[i];
      }
    }

    return immediateResult;
  }
}

/**
 * Native 3480 x 3480 generative painting canvas matching the pendulum version's fidelity:
 * - Native 3480 x 3480 transparent colorCanvas mapped 1:1 onto the 18m x 18m watercolor paper
 *   with ultra-fast WebGL2 `texSubImage2D` dirty-rect patch uploads (razor-sharp toes & fingers live in 3D!)
 * - 1024 x 1024 raised bump canvas for glossy wet-paint specular sheen
 * - 256 x 256 wet pigment mixing grid (true subtractive color mixing!)
 * - 1:1 pendulum-fidelity bare footprints & handprints + 224x224 real 3D mesh contact imprints.
 */
class FloorPaintingCanvas {
  constructor(paperTextureCanvas, renderer, scene) {
    this.paperTextureCanvas = paperTextureCanvas;
    this.renderer = renderer;
    this.scene = scene;
    this.tooth = createPaperToothNoise(256);
    this.splatterAtlas = new SplatterAtlas();

    // Native 3480 x 3480 transparent body-imprint & splatter paint layer (full-res for PNG download & transfers)
    this.colorCanvas = document.createElement('canvas');
    this.colorCanvas.width = MASTER_SIZE;
    this.colorCanvas.height = MASTER_SIZE;
    this.colorCtx = this.colorCanvas.getContext('2d');

    // Half-res 1740 x 1740 display canvases backing live WebGL textures (4x less VRAM & upload!)
    this.displaySize = MASTER_SIZE / 2;
    this.displayCanvas = document.createElement('canvas');
    this.displayCanvas.width = this.displaySize;
    this.displayCanvas.height = this.displaySize;
    this.displayCtx = this.displayCanvas.getContext('2d');

    this.printsDisplayCanvas = document.createElement('canvas');
    this.printsDisplayCanvas.width = this.displaySize;
    this.printsDisplayCanvas.height = this.displaySize;
    this.printsDisplayCtx = this.printsDisplayCanvas.getContext('2d');

    // Outer concrete studio floor spill canvas (40m x 40m underneath the paper for off-paper splatters)
    this.outerCanvas = document.createElement('canvas');
    this.outerCanvas.width = OUTER_SIZE;
    this.outerCanvas.height = OUTER_SIZE;
    this.outerCtx = this.outerCanvas.getContext('2d');
    this.outerTex = new THREE.CanvasTexture(this.outerCanvas);
    this.outerTex.colorSpace = THREE.SRGBColorSpace;
    this.outerTex.generateMipmaps = false;
    this.outerTex.minFilter = THREE.LinearFilter;
    this.outerTex.magFilter = THREE.LinearFilter;
    this._outerDirty = false;
    if (this.scene) {
      const outerMat = new THREE.MeshPhysicalMaterial({
        map: this.outerTex,
        transparent: true,
        roughness: 1.0,
        metalness: 0.0,
        clearcoat: 0.0,
        specularIntensity: 0.0,
        envMapIntensity: 0.0,
        depthWrite: false,
      });
      this.outerMesh = new THREE.Mesh(new THREE.PlaneGeometry(OUTER_SPAN, OUTER_SPAN), outerMat);
      this.outerMesh.rotation.x = -Math.PI / 2;
      this.outerMesh.position.set(0, 0.0035, 0);
      this.outerMesh.receiveShadow = true;
      this.scene.add(this.outerMesh);
    }

    // Separate native 3480 x 3480 transparent layer for bare handprints & footprints (instant toggle!)
    this.printsCanvas = document.createElement('canvas');
    this.printsCanvas.width = MASTER_SIZE;
    this.printsCanvas.height = MASTER_SIZE;
    this.printsCtx = this.printsCanvas.getContext('2d');
    this.showPrints = true;

    // Reusable patch canvases for ultra-fast WebGL texSubImage2D sub-region uploads (color AND bump!)
    this._patchCanvas = document.createElement('canvas');
    this._patchCanvas.width = 64;
    this._patchCanvas.height = 64;
    this._patchCtx = this._patchCanvas.getContext('2d');

    this._bumpPatchCanvas = document.createElement('canvas');
    this._bumpPatchCanvas.width = 64;
    this._bumpPatchCanvas.height = 64;
    this._bumpPatchCtx = this._bumpPatchCanvas.getContext('2d');

    this.bumpCanvas = document.createElement('canvas');
    this.bumpCanvas.width = BUMP_SIZE;
    this.bumpCanvas.height = BUMP_SIZE;
    this.bumpCtx = this.bumpCanvas.getContext('2d');

    this.printsBumpCanvas = document.createElement('canvas');
    this.printsBumpCanvas.width = BUMP_SIZE;
    this.printsBumpCanvas.height = BUMP_SIZE;
    this.printsBumpCtx = this.printsBumpCanvas.getContext('2d');

    // Offscreen reusable stamp buffers (zero overlap darkening!)
    this.contactStampCanvas = document.createElement('canvas');
    this.contactStampCanvas.width = CONTACT_RT_SIZE;
    this.contactStampCanvas.height = CONTACT_RT_SIZE;
    this.contactStampCtx = this.contactStampCanvas.getContext('2d');
    this.contactStampImg = this.contactStampCtx.createImageData(CONTACT_RT_SIZE, CONTACT_RT_SIZE);

    this.contactBumpCanvas = document.createElement('canvas');
    this.contactBumpCanvas.width = CONTACT_RT_SIZE;
    this.contactBumpCanvas.height = CONTACT_RT_SIZE;
    this.contactBumpCtx = this.contactBumpCanvas.getContext('2d');
    this.contactBumpImg = this.contactBumpCtx.createImageData(CONTACT_RT_SIZE, CONTACT_RT_SIZE);

    this.footStampCanvas = document.createElement('canvas');
    this.footStampCanvas.width = 160;
    this.footStampCanvas.height = 260;
    this.footStampCtx = this.footStampCanvas.getContext('2d');

    this.handStampCanvas = document.createElement('canvas');
    this.handStampCanvas.width = 220;
    this.handStampCanvas.height = 240;
    this.handStampCtx = this.handStampCanvas.getContext('2d');

    // 256x256 wet pigment mixing grid across the 18m x 18m canvas
    const cellCount = WET_GRID_SIZE * WET_GRID_SIZE;
    this.wetR = new Float32Array(cellCount);
    this.wetG = new Float32Array(cellCount);
    this.wetB = new Float32Array(cellCount);
    this.wetAmt = new Float32Array(cellCount);

    // Half-res 1740x1740 live WebGL CanvasTextures (master colorCanvas/printsCanvas stay native 3480x3480!)
    this.texture = new THREE.CanvasTexture(this.displayCanvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;

    this.bumpTexture = new THREE.CanvasTexture(this.bumpCanvas);
    this.bumpTexture.generateMipmaps = false;
    this.bumpTexture.minFilter = THREE.LinearFilter;
    this.bumpTexture.magFilter = THREE.LinearFilter;

    this.printsTexture = new THREE.CanvasTexture(this.printsDisplayCanvas);
    this.printsTexture.colorSpace = THREE.SRGBColorSpace;
    this.printsTexture.generateMipmaps = false;
    this.printsTexture.minFilter = THREE.LinearFilter;
    this.printsTexture.magFilter = THREE.LinearFilter;

    this.printsBumpTexture = new THREE.CanvasTexture(this.printsBumpCanvas);
    this.printsBumpTexture.generateMipmaps = false;
    this.printsBumpTexture.minFilter = THREE.LinearFilter;
    this.printsBumpTexture.magFilter = THREE.LinearFilter;

    this._texInitialized = false;
    this._dirtyMinX = MASTER_SIZE;
    this._dirtyMinY = MASTER_SIZE;
    this._dirtyMaxX = 0;
    this._dirtyMaxY = 0;
    this.dirty = false;

    this._printsTexInitialized = false;
    this._pDirtyMinX = MASTER_SIZE;
    this._pDirtyMinY = MASTER_SIZE;
    this._pDirtyMaxX = 0;
    this._pDirtyMaxY = 0;
    this.printsDirty = false;

    this.paperHex = '#faf6ee';

    this.clear();
  }

  setPaperColor(hex) {
    this.paperHex = hex;
  }

  _markDirty(cx, cy, padPx) {
    const minX = Math.max(0, Math.floor(cx - padPx));
    const minY = Math.max(0, Math.floor(cy - padPx));
    const maxX = Math.min(MASTER_SIZE, Math.ceil(cx + padPx));
    const maxY = Math.min(MASTER_SIZE, Math.ceil(cy + padPx));
    if (minX < this._dirtyMinX) this._dirtyMinX = minX;
    if (minY < this._dirtyMinY) this._dirtyMinY = minY;
    if (maxX > this._dirtyMaxX) this._dirtyMaxX = maxX;
    if (maxY > this._dirtyMaxY) this._dirtyMaxY = maxY;
    this.dirty = true;
  }

  _markPrintsDirty(cx, cy, padPx) {
    const minX = Math.max(0, Math.floor(cx - padPx));
    const minY = Math.max(0, Math.floor(cy - padPx));
    const maxX = Math.min(MASTER_SIZE, Math.ceil(cx + padPx));
    const maxY = Math.min(MASTER_SIZE, Math.ceil(cy + padPx));
    if (minX < this._pDirtyMinX) this._pDirtyMinX = minX;
    if (minY < this._pDirtyMinY) this._pDirtyMinY = minY;
    if (maxX > this._pDirtyMaxX) this._pDirtyMaxX = maxX;
    if (maxY > this._pDirtyMaxY) this._pDirtyMaxY = maxY;
    this.printsDirty = true;
  }

  clear() {
    this.colorCtx.clearRect(0, 0, MASTER_SIZE, MASTER_SIZE);
    this.printsCtx.clearRect(0, 0, MASTER_SIZE, MASTER_SIZE);
    this.displayCtx.clearRect(0, 0, this.displaySize, this.displaySize);
    this.printsDisplayCtx.clearRect(0, 0, this.displaySize, this.displaySize);
    this.outerCtx.clearRect(0, 0, OUTER_SIZE, OUTER_SIZE);
    this._outerDirty = true;
    this.bumpCtx.fillStyle = '#000000';
    this.bumpCtx.fillRect(0, 0, BUMP_SIZE, BUMP_SIZE);
    this.printsBumpCtx.fillStyle = '#000000';
    this.printsBumpCtx.fillRect(0, 0, BUMP_SIZE, BUMP_SIZE);

    this.wetR.fill(250);
    this.wetG.fill(246);
    this.wetB.fill(238);
    this.wetAmt.fill(0);

    this._dirtyMinX = 0;
    this._dirtyMinY = 0;
    this._dirtyMaxX = MASTER_SIZE;
    this._dirtyMaxY = MASTER_SIZE;
    this._texInitialized = false;
    this.dirty = true;

    this._pDirtyMinX = 0;
    this._pDirtyMinY = 0;
    this._pDirtyMaxX = MASTER_SIZE;
    this._pDirtyMaxY = MASTER_SIZE;
    this._printsTexInitialized = false;
    this.printsDirty = true;
  }

  /**
   * Imports a transferred 3480x3480 paint layer (+ optional 1024x1024 bump map) from Pendulum Lab
   * so Drop Studio ragdolls paint & mix directly on top of the existing sheet!
   */
  importPaperLayer(colorDrawable, bumpDrawable = null) {
    if (colorDrawable) {
      this.colorCtx.clearRect(0, 0, MASTER_SIZE, MASTER_SIZE);
      this.colorCtx.drawImage(colorDrawable, 0, 0, MASTER_SIZE, MASTER_SIZE);
      this._dirtyMinX = 0;
      this._dirtyMinY = 0;
      this._dirtyMaxX = MASTER_SIZE;
      this._dirtyMaxY = MASTER_SIZE;
      this._texInitialized = false;
      this.dirty = true;

      // Lightly seed the wet pigment grid so falling ragdolls pick up & blend with transferred Pendulum paint
      const tmp = document.createElement('canvas');
      tmp.width = WET_GRID_SIZE;
      tmp.height = WET_GRID_SIZE;
      const tCtx = tmp.getContext('2d');
      tCtx.drawImage(colorDrawable, 0, 0, WET_GRID_SIZE, WET_GRID_SIZE);
      const data = tCtx.getImageData(0, 0, WET_GRID_SIZE, WET_GRID_SIZE).data;
      for (let i = 0; i < WET_GRID_SIZE * WET_GRID_SIZE; i++) {
        const a = data[i * 4 + 3] / 255;
        if (a > 0.15) {
          this.wetR[i] = data[i * 4];
          this.wetG[i] = data[i * 4 + 1];
          this.wetB[i] = data[i * 4 + 2];
          this.wetAmt[i] = Math.min(0.45, a * 0.45);
        }
      }
    }
    if (bumpDrawable) {
      this.bumpCtx.fillStyle = '#000000';
      this.bumpCtx.fillRect(0, 0, BUMP_SIZE, BUMP_SIZE);
      this.bumpCtx.drawImage(bumpDrawable, 0, 0, BUMP_SIZE, BUMP_SIZE);
      this.bumpTexture.needsUpdate = true;
    }
  }

  /**
   * Composites all visible Drop Studio paint layers (body imprints + optional hand/footprints)
   * into lossless PNG blobs ready for transfer to Pendulum Lab.
   */
  async exportTransferBlobs() {
    const compColor = document.createElement('canvas');
    compColor.width = MASTER_SIZE;
    compColor.height = MASTER_SIZE;
    const cCtx = compColor.getContext('2d');
    cCtx.drawImage(this.colorCanvas, 0, 0);
    if (this.showPrints) {
      cCtx.drawImage(this.printsCanvas, 0, 0);
    }

    const compBump = document.createElement('canvas');
    compBump.width = BUMP_SIZE;
    compBump.height = BUMP_SIZE;
    const bCtx = compBump.getContext('2d');
    bCtx.fillStyle = '#000000';
    bCtx.fillRect(0, 0, BUMP_SIZE, BUMP_SIZE);
    bCtx.drawImage(this.bumpCanvas, 0, 0);
    if (this.showPrints) {
      bCtx.save();
      bCtx.globalCompositeOperation = 'lighten';
      bCtx.drawImage(this.printsBumpCanvas, 0, 0);
      bCtx.restore();
    }

    return {
      colorBlob: canvasToTransferData(compColor),
      bumpBlob: canvasToTransferData(compBump),
    };
  }

  worldToUV(wx, wz) {
    const u = wx / PAPER_SIZE + 0.5;
    const v = wz / PAPER_SIZE + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    return { u, v };
  }

  /**
   * Samples & subtractively mixes wet paint at world `(wx, wz)` with incoming `(r, g, b)`.
   * Updates the wet grid and returns the realistic mixed pigment `{ r, g, b, pickedUp }`.
   */
  mixAndDepositWet(wx, wz, r, g, b, depositAmt = 0.28, mixWeight = 0.58) {
    const u = wx / PAPER_SIZE + 0.5;
    const v = wz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) {
      return { r, g, b, pickedUp: false };
    }
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));
    const idx = gz * WET_GRID_SIZE + gx;

    const prevAmt = this.wetAmt[idx];
    let outR = r;
    let outG = g;
    let outB = b;
    let pickedUp = false;

    if (prevAmt > 0.03) {
      // Subtractive pigment blend between existing wet floor paint and incoming body paint!
      const existingInfluence = Math.min(0.72, prevAmt * (1.0 - mixWeight * 0.45));
      const mixed = mixPigments(r, g, b, this.wetR[idx], this.wetG[idx], this.wetB[idx], existingInfluence);
      outR = mixed.r;
      outG = mixed.g;
      outB = mixed.b;
      pickedUp = true;

      // Update wet grid with the newly mixed hue
      const gridBlend = depositAmt / Math.max(0.02, prevAmt + depositAmt);
      const nextGrid = mixPigments(this.wetR[idx], this.wetG[idx], this.wetB[idx], r, g, b, gridBlend);
      this.wetR[idx] = nextGrid.r;
      this.wetG[idx] = nextGrid.g;
      this.wetB[idx] = nextGrid.b;
      this.wetAmt[idx] = Math.min(1.0, prevAmt + depositAmt * 0.7);
    } else {
      this.wetR[idx] = r;
      this.wetG[idx] = g;
      this.wetB[idx] = b;
      this.wetAmt[idx] = Math.min(1.0, prevAmt + depositAmt);
    }

    return { r: outR, g: outG, b: outB, pickedUp };
  }

  /**
   * Samples existing wet paint under a foot/hand without necessarily overwriting it.
   */
  sampleWet(wx, wz) {
    const u = wx / PAPER_SIZE + 0.5;
    const v = wz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));

    let bestAmt = 0;
    let bestIdx = -1;
    for (let dz = -1; dz <= 1; dz++) {
      const nz = gz + dz;
      if (nz < 0 || nz >= WET_GRID_SIZE) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= WET_GRID_SIZE) continue;
        const idx = nz * WET_GRID_SIZE + nx;
        if (this.wetAmt[idx] > bestAmt) {
          bestAmt = this.wetAmt[idx];
          bestIdx = idx;
        }
      }
    }
    if (bestIdx < 0 || bestAmt < 0.04) return null;
    return {
      amt: bestAmt,
      r: this.wetR[bestIdx],
      g: this.wetG[bestIdx],
      b: this.wetB[bestIdx],
    };
  }

  /**
   * Zero-allocation floor wetness lookup (0..1) under world (wx, wz) for Euphoria 1-in-50 wet-paint slipping.
   */
  getFloorWetnessAt(wx, wz) {
    const u = wx / PAPER_SIZE + 0.5;
    const v = wz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));
    return this.wetAmt[gz * WET_GRID_SIZE + gx];
  }

  depositWetPaint(wx, wz, r, g, b, amount) {
    const u = wx / PAPER_SIZE + 0.5;
    const v = wz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return;
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));
    const idx = gz * WET_GRID_SIZE + gx;
    const prevAmt = this.wetAmt[idx];
    const newAmt = Math.min(1.0, prevAmt + amount);
    if (prevAmt < 0.02) {
      this.wetR[idx] = r;
      this.wetG[idx] = g;
      this.wetB[idx] = b;
    } else {
      const blend = amount / Math.max(0.01, prevAmt + amount);
      const mixed = mixPigments(this.wetR[idx], this.wetG[idx], this.wetB[idx], r, g, b, blend);
      this.wetR[idx] = mixed.r;
      this.wetG[idx] = mixed.g;
      this.wetB[idx] = mixed.b;
    }
    this.wetAmt[idx] = newAmt;
  }

  /**
   * Paints a wet-on-wet capillary pigment-bleed seam where a new splatter overlaps a different wet color
   * (1:1 identical to Pendulum Lab's PaintSystem._paintWetEdgeBlend).
   */
  paintWetEdgeBlend(wx, wz, blendRadiusM, r1, g1, b1, r2, g2, b2, wetStrength = 0.8) {
    const uv = this.worldToUV(wx, wz);
    if (!uv) return;
    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const radPx = Math.max(4.5, blendRadiusM * pxPerM);
    const midMix = mixPigments(r1, g1, b1, r2, g2, b2, 0.50);
    const outerMix = mixPigments(r1, g1, b1, r2, g2, b2, 0.68);
    const aPeak = THREE.MathUtils.clamp(0.42 + wetStrength * 0.34, 0.32, 0.78);

    const cCtx = this.colorCtx;
    cCtx.save();
    cCtx.translate(cx, cy);
    cCtx.rotate(Math.random() * Math.PI * 2);
    const elong = 1.0 + Math.random() * 0.48;
    const grad = cCtx.createRadialGradient(0, 0, radPx * 0.08, 0, 0, radPx * elong);
    grad.addColorStop(0.0, `rgba(${midMix.r}, ${midMix.g}, ${midMix.b}, ${aPeak.toFixed(3)})`);
    grad.addColorStop(0.52, `rgba(${outerMix.r}, ${outerMix.g}, ${outerMix.b}, ${(aPeak * 0.58).toFixed(3)})`);
    grad.addColorStop(1.0, `rgba(${outerMix.r}, ${outerMix.g}, ${outerMix.b}, 0.0)`);
    cCtx.fillStyle = grad;
    cCtx.beginPath();
    cCtx.ellipse(0, 0, radPx * elong, radPx, 0, 0, Math.PI * 2);
    cCtx.fill();
    cCtx.restore();

    this.depositWetPaint(wx, wz, midMix.r, midMix.g, midMix.b, 0.45);
    this._markDirty(cx, cy, radPx * elong + 6);
  }

  /**
   * AAA Game-Style Angle-Projected Liquid Splatter Renderer (1:1 identical to Pendulum Lab!):
   * Uses SplatterAtlas crown/oblique/streak fluid masks, darker capillary meniscus rim,
   * raised specular heightmap bump, subtractive wet-on-wet mixing, and pinpoint aerosol mist.
   */
  paintFloorSplash(wx, wz, vx, vy, vz, radius, r, g, b) {
    const uv = this.worldToUV(wx, wz);
    const vHoriz = Math.hypot(vx, vz);
    const vVert = Math.max(0.45, Math.abs(vy));
    const impactRatio = vHoriz / vVert;
    const speedFactor = THREE.MathUtils.clamp(Math.hypot(vx, vy, vz) / 5.5, 0.45, 1.85);
    const angle = vHoriz > 0.15 ? Math.atan2(vz, vx) + (Math.random() - 0.5) * 0.10 : Math.random() * Math.PI * 2;

    if (!uv) {
      // Off-paper splatters land naturally on the 40m x 40m concrete studio floor!
      if (this.outerCtx && wx > -OUTER_HALF && wx < OUTER_HALF && wz > -OUTER_HALF && wz < OUTER_HALF) {
        const ox = ((wx + OUTER_HALF) / OUTER_SPAN) * OUTER_SIZE;
        const oy = ((wz + OUTER_HALF) / OUTER_SPAN) * OUTER_SIZE;
        const oPxPerM = OUTER_SIZE / OUTER_SPAN;
        const oR = Math.max(1.2, radius * oPxPerM * (2.1 + speedFactor * 0.9));
        if (this.splatterAtlas && oR >= 3.2) {
          const variant = this.splatterAtlas.pickVariant(impactRatio);
          const dr = Math.round(r * 0.72), dg = Math.round(g * 0.72), db = Math.round(b * 0.72);
          const stamped = this.splatterAtlas.prepareTintedStamp(variant, r, g, b, dr, dg, db, 0.90);
          const scale = (oR * 5.2) / 256;
          const dw = stamped.w * scale;
          const dh = stamped.h * scale;
          this.outerCtx.save();
          this.outerCtx.translate(ox, oy);
          this.outerCtx.rotate(angle);
          if (Math.random() < 0.5) this.outerCtx.scale(1, -1);
          this.outerCtx.drawImage(stamped.canvas, 0, 0, stamped.w, stamped.h, -dw * variant.anchorX, -dh * variant.anchorY, dw, dh);
          this.outerCtx.restore();
        } else {
          const oElong = THREE.MathUtils.clamp(1.0 + impactRatio * 0.85, 1.0, 3.6);
          this.outerCtx.save();
          this.outerCtx.translate(ox, oy);
          this.outerCtx.rotate(angle);
          this.outerCtx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.88)`;
          this.outerCtx.beginPath();
          this.outerCtx.ellipse(0, 0, oR * oElong, oR, 0, 0, Math.PI * 2);
          this.outerCtx.fill();
          this.outerCtx.restore();
        }
        this._outerDirty = true;
      }
      return;
    }

    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const bScale = BUMP_SIZE / MASTER_SIZE;
    const sizeJitter = 0.76 + Math.random() * 0.52;
    const baseR = Math.max(1.6, radius * pxPerM * (2.05 + speedFactor * 0.95) * sizeJitter);
    const elongation = THREE.MathUtils.clamp(1.0 + impactRatio * (0.78 + Math.random() * 0.42), 1.0, 4.2);

    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;

    // Subtractive wet-on-wet pigment mixing where new splatter overlaps another wet color
    const existingWet = this.sampleWet(wx, wz);
    let coreR = r, coreG = g, coreB = b;
    let rimR = Math.round(r * 0.68), rimG = Math.round(g * 0.68), rimB = Math.round(b * 0.68);
    let hadWetOverlap = false;
    if (existingWet && existingWet.amt > 0.05) {
      const colorDiff = Math.hypot(existingWet.r - r, existingWet.g - g, existingWet.b - b);
      if (colorDiff > 22) {
        hadWetOverlap = true;
        const wetStrength = THREE.MathUtils.clamp(existingWet.amt, 0.2, 0.95);
        const coreMix = mixPigments(r, g, b, existingWet.r, existingWet.g, existingWet.b, wetStrength * 0.34);
        const rimMix = mixPigments(r, g, b, existingWet.r, existingWet.g, existingWet.b, wetStrength * 0.76);
        coreR = coreMix.r; coreG = coreMix.g; coreB = coreMix.b;
        rimR = Math.round(rimMix.r * 0.84); rimG = Math.round(rimMix.g * 0.84); rimB = Math.round(rimMix.b * 0.84);
      }
    }

    let dirtyPad = baseR * elongation * 2.4 + 14;

    if (this.splatterAtlas && baseR >= 4.8) {
      const variant = this.splatterAtlas.pickVariant(impactRatio);
      const stamped = this.splatterAtlas.prepareTintedStamp(
        variant,
        coreR, coreG, coreB,
        rimR, rimG, rimB,
        0.92 + Math.random() * 0.06
      );

      const flipY = Math.random() < 0.5 ? -1 : 1;
      const projX = THREE.MathUtils.clamp(1.0 + Math.max(0, impactRatio - 0.50) * 0.26, 1.0, 1.75);
      const stampScale = (baseR * 5.4) / 256;
      const dw = stamped.w * stampScale * projX;
      const dh = stamped.h * stampScale;
      const ax = -dw * variant.anchorX;
      const ay = -dh * variant.anchorY;

      cCtx.save();
      cCtx.translate(cx, cy);
      cCtx.rotate(angle);
      cCtx.scale(1, flipY);
      cCtx.drawImage(stamped.canvas, 0, 0, stamped.w, stamped.h, ax, ay, dw, dh);
      cCtx.restore();

      bCtx.save();
      bCtx.translate(cx * bScale, cy * bScale);
      bCtx.rotate(angle);
      bCtx.scale(1, flipY);
      bCtx.drawImage(variant.bumpCanvas, 0, 0, stamped.w, stamped.h, ax * bScale, ay * bScale, dw * bScale, dh * bScale);
      bCtx.restore();

      dirtyPad = Math.max(dw, dh) * 0.92 + 16;

      // Ultra-fine pinpoint aerosol mist halo
      const fineMistCount = Math.min(12, Math.floor(4 + baseR * 0.32 + impactRatio * 2.0));
      cCtx.fillStyle = `rgba(${coreR}, ${coreG}, ${coreB}, 0.84)`;
      for (let m = 0; m < fineMistCount; m++) {
        const spread = impactRatio > 0.8
          ? (Math.random() - 0.5) * (1.25 / Math.sqrt(Math.max(1, impactRatio)))
          : Math.random() * Math.PI * 2;
        const mDist = Math.max(dw, dh) * (0.28 + Math.random() * 0.65);
        const mx = cx + Math.cos(angle + spread) * mDist;
        const my = cy + Math.sin(angle + spread) * mDist;
        const mr = 0.65 + Math.pow(Math.random(), 2.1) * 1.9;
        const mElong = 1.0 + Math.min(2.6, impactRatio * (0.55 + Math.random() * 0.6));
        cCtx.save();
        cCtx.translate(mx, my);
        cCtx.rotate(angle + spread);
        cCtx.beginPath();
        cCtx.ellipse(0, 0, mr * mElong, mr * 0.82, 0, 0, Math.PI * 2);
        cCtx.fill();
        cCtx.restore();
      }
    } else {
      const rx = baseR * Math.min(2.8, elongation);
      const ry = baseR * 0.82;
      cCtx.save();
      cCtx.translate(cx, cy);
      cCtx.rotate(angle);
      cCtx.fillStyle = `rgba(${coreR}, ${coreG}, ${coreB}, ${(0.82 + Math.random() * 0.14).toFixed(2)})`;
      cCtx.beginPath();
      cCtx.moveTo(rx, 0);
      cCtx.bezierCurveTo(rx, ry * 0.85, -rx * 0.25, ry * 1.05, -rx * 1.12, 0);
      cCtx.bezierCurveTo(-rx * 0.25, -ry * 1.05, rx, -ry * 0.85, rx, 0);
      cCtx.closePath();
      cCtx.fill();
      cCtx.restore();

      bCtx.save();
      bCtx.translate(cx * bScale, cy * bScale);
      bCtx.rotate(angle);
      bCtx.fillStyle = 'rgba(215, 215, 215, 0.80)';
      bCtx.beginPath();
      bCtx.ellipse(0, 0, rx * bScale, ry * bScale, 0, 0, Math.PI * 2);
      bCtx.fill();
      bCtx.restore();
    }

    if (hadWetOverlap && existingWet) {
      const worldR = baseR / pxPerM;
      this.paintWetEdgeBlend(
        wx + (Math.random() - 0.5) * worldR * 0.6,
        wz + (Math.random() - 0.5) * worldR * 0.6,
        Math.max(0.022, worldR * 0.85),
        r, g, b,
        existingWet.r, existingWet.g, existingWet.b,
        existingWet.amt
      );
    }

    const worldR = baseR / pxPerM;
    const wetAmt = THREE.MathUtils.clamp(Math.pow(worldR / 0.048, 1.35) * 0.55, 0.045, 0.82);
    this.depositWetPaint(wx, wz, r, g, b, wetAmt);
    if (worldR > 0.042) {
      const cellM = PAPER_SIZE / WET_GRID_SIZE;
      const spreadR = Math.min(0.16, worldR * Math.min(1.6, elongation * 0.72));
      const steps = Math.min(2, Math.ceil(spreadR / cellM));
      for (let dz = -steps; dz <= steps; dz++) {
        for (let dx = -steps; dx <= steps; dx++) {
          if (dx === 0 && dz === 0) continue;
          const distM = Math.hypot(dx * cellM, dz * cellM);
          if (distM <= spreadR) {
            const falloff = 1.0 - (distM / spreadR) * 0.65;
            this.depositWetPaint(wx + dx * cellM, wz + dz * cellM, r, g, b, wetAmt * falloff * 0.75);
          }
        }
      }
    }
    this._markDirty(cx, cy, dirtyPad);
  }

  /**
   * Casts ray-projected grazing liquid splatter jets outward from a body ground impact
   * with 3D ragdoll body shadow occlusion (identical to Pendulum Lab's AAA ray-projection!).
   */
  rayProjectImpactCone(ragdoll, ox, oy, oz, dirX, dirY, dirZ, power, r, g, b, rayCountOverride = 0) {
    if (!this.splatterAtlas) return;
    const launchY = Math.max(0.18, oy);

    const occluders = [];
    if (ragdoll && ragdoll.parts) {
      const occNames = ['pelvis', 'abdomen', 'chest', 'head', 'leftThigh', 'rightThigh', 'leftShin', 'rightShin'];
      for (let i = 0; i < occNames.length; i++) {
        const part = ragdoll.parts[occNames[i]];
        if (!part || !part.body) continue;
        const pt = part.body.translation();
        occluders.push({
          x: pt.x,
          y: pt.y,
          z: pt.z,
          r2: Math.pow((part.radius || 0.12) * 1.15, 2),
        });
      }
    }

    const rayCount = rayCountOverride > 0 ? rayCountOverride : Math.floor(14 + power * 12);
    for (let i = 0; i < rayCount; i++) {
      // Radial ground-impact fan biased lightly along horizontal impact travel
      const az = Math.random() * Math.PI * 2;
      let rx = Math.cos(az) * (0.72 + Math.random() * 0.45) + dirX * 0.25;
      let ry = -0.14 - Math.random() * 0.42 + Math.min(0, dirY * 0.12);
      let rz = Math.sin(az) * (0.72 + Math.random() * 0.45) + dirZ * 0.25;
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl; ry /= rl; rz /= rl;

      const tFloor = (0.004 - launchY) / ry;
      if (tFloor <= 0.16 || tFloor > 4.6) continue;

      // Test 3D occlusion against ragdoll body parts so blocked rays leave natural shadow voids
      let occluded = false;
      for (let k = 0; k < occluders.length; k++) {
        const oc = occluders[k];
        const ex = oc.x - ox;
        const ey = oc.y - launchY;
        const ez = oc.z - oz;
        const proj = ex * rx + ey * ry + ez * rz;
        if (proj <= 0.18 || proj >= tFloor) continue;
        const dx = ex - rx * proj;
        const dy = ey - ry * proj;
        const dz = ez - rz * proj;
        if (dx * dx + dy * dy + dz * dz < oc.r2) {
          occluded = true;
          break;
        }
      }
      if (occluded) continue;

      const hitX = ox + rx * tFloor;
      const hitZ = oz + rz * tFloor;
      const distAtten = THREE.MathUtils.clamp(1.20 - tFloor * 0.19, 0.32, 1.0);
      const speed = (4.2 + Math.random() * 4.4) * distAtten * (0.75 + power * 0.35);
      const rad = (0.005 + Math.pow(Math.random(), 1.75) * 0.013) * distAtten;

      this.paintFloorSplash(
        hitX,
        hitZ,
        rx * speed,
        ry * speed,
        rz * speed,
        rad,
        r, g, b
      );
    }
  }

  /**
   * Paints a subtle halved-opacity dry-brush foot scuff mark on real slides/skids (> 6.5 cm),
   * matching Pendulum Lab's reduced scuff styling and respecting the Prints toggle.
   */
  paintFootScuff(x0, z0, x1, z1, load, r, g, b) {
    const uv0 = this.worldToUV(x0, z0);
    const uv1 = this.worldToUV(x1, z1);
    if (!uv0 || !uv1) return;
    const cx0 = uv0.u * MASTER_SIZE;
    const cy0 = uv0.v * MASTER_SIZE;
    const cx1 = uv1.u * MASTER_SIZE;
    const cy1 = uv1.v * MASTER_SIZE;
    const dx = cx1 - cx0;
    const dy = cy1 - cy0;
    const len = Math.hypot(dx, dy);
    if (len < 1.0) return;

    const mixed = this.mixAndDepositWet(x1, z1, r, g, b, Math.min(0.45, load * 0.14), 0.58);
    const smearScale = (MASTER_SIZE / PAPER_SIZE) / 36.6;
    const width = 1.9 * smearScale * (0.55 + Math.min(1.0, load) * 0.45);
    const alpha = Math.min(0.46, Math.min(1.0, load) * 0.46);
    const nx = -dy / len;
    const ny = dx / len;

    const ctx = this.printsCtx;
    ctx.save();
    ctx.lineCap = 'round';
    // 4 subtle staggered dry-brush skid streaks
    for (let s = 0; s < 4; s++) {
      const off = ((s / 3) - 0.5) * width * 0.9;
      const w = width * (0.18 + Math.random() * 0.22);
      const grad = ctx.createLinearGradient(cx0 + nx * off, cy0 + ny * off, cx1 + nx * off, cy1 + ny * off);
      grad.addColorStop(0.0, `rgba(${mixed.r}, ${mixed.g}, ${mixed.b}, ${(alpha * 0.42).toFixed(3)})`);
      grad.addColorStop(0.5, `rgba(${mixed.r}, ${mixed.g}, ${mixed.b}, ${(alpha * 0.72).toFixed(3)})`);
      grad.addColorStop(1.0, `rgba(${mixed.r}, ${mixed.g}, ${mixed.b}, 0.0)`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = w;
      ctx.beginPath();
      ctx.moveTo(cx0 + nx * off, cy0 + ny * off);
      ctx.lineTo(cx1 + nx * off, cy1 + ny * off);
      ctx.stroke();
    }
    ctx.restore();

    const bScale = BUMP_SIZE / MASTER_SIZE;
    const bCtx = this.printsBumpCtx;
    bCtx.save();
    bCtx.strokeStyle = `rgba(170, 170, 170, ${(alpha * 0.55).toFixed(3)})`;
    bCtx.lineWidth = Math.max(1.0, width * bScale * 0.7);
    bCtx.lineCap = 'round';
    bCtx.beginPath();
    bCtx.moveTo(cx0 * bScale, cy0 * bScale);
    bCtx.lineTo(cx1 * bScale, cy1 * bScale);
    bCtx.stroke();
    bCtx.restore();

    this._markPrintsDirty((cx0 + cx1) * 0.5, (cy0 + cy1) * 0.5, len * 0.6 + width + 10);
  }

  /**
   * Composites a genuine 3D scanned body floor-contact silhouette onto both master (3480x3480),
   * display (1024x1024), and bump canvases with per-pixel subtractive pigment mixing and paper tooth!
   */
  stampBodyContactScan(pixelBuf, cx, cz, bodyRgb, strength = 1.0, motionDx = 0, motionDz = 0) {
    const S = CONTACT_RT_SIZE;
    const imgData = this.contactStampImg.data;
    const bumpData = this.contactBumpImg.data;
    const toothTbl = this.tooth.table;
    const toothMask = this.tooth.size - 1;

    const br = bodyRgb[0] | 0;
    const bg = bodyRgb[1] | 0;
    const bb = bodyRgb[2] | 0;
    const bLogR = PIGMENT_LOG_LUT[br];
    const bLogG = PIGMENT_LOG_LUT[bg];
    const bLogB = PIGMENT_LOG_LUT[bb];
    const bNormR = PIGMENT_NORM_LUT[br];
    const bNormG = PIGMENT_NORM_LUT[bg];
    const bNormB = PIGMENT_NORM_LUT[bb];
    const spanWorld = CONTACT_HALF_SPAN * 2.0;

    let touchedPixels = 0;
    let minDstX = S;
    let maxDstX = 0;
    let minDstY = S;
    let maxDstY = 0;
    let pickupSumR = 0;
    let pickupSumG = 0;
    let pickupSumB = 0;
    let pickupCount = 0;

    for (let py = 0; py < S; py++) {
      // Exact coordinate mapping verified from contactCam (+Y forward, -Z up, -X right)
      const dstY = S - 1 - py;
      const wz = cz - CONTACT_HALF_SPAN + (dstY / (S - 1)) * spanWorld;
      const vNorm = wz / PAPER_SIZE + 0.5;
      const gz = Math.floor(vNorm * WET_GRID_SIZE);
      const zInBounds = gz >= 0 && gz < WET_GRID_SIZE;
      const gzRow = gz * WET_GRID_SIZE;
      const ty = Math.floor(vNorm * MASTER_SIZE * 0.5) & toothMask;
      const tyRow = ty * this.tooth.size;

      for (let px = 0; px < S; px++) {
        const srcIdx = (py * S + px) * 4;
        const rawDepth = pixelBuf[srcIdx];

        const dstX = S - 1 - px;
        const dstIdx = (dstY * S + dstX) * 4;

        if (rawDepth < 14 || !zInBounds) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        const wx = cx - CONTACT_HALF_SPAN + (dstX / (S - 1)) * spanWorld;
        const uNorm = wx / PAPER_SIZE + 0.5;
        const gx = Math.floor(uNorm * WET_GRID_SIZE);
        if (gx < 0 || gx >= WET_GRID_SIZE) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        // Convert floor proximity into organic paint-transfer pressure (rawDepth ~197 at y=0 -> full 1.0 pressure)
        const proximity = rawDepth >= 199 ? 1.0 : (rawDepth - 14) / 185.0;
        const tx = Math.floor(uNorm * MASTER_SIZE * 0.5) & toothMask;
        const grain = toothTbl[tyRow + tx];

        const toothCutoff = 0.58 * (1.0 - proximity);
        if (grain < toothCutoff) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        const pressure = proximity * Math.sqrt(proximity) * (0.68 + grain * 0.42);
        const alphaF = Math.min(0.92, pressure * strength * 0.88);
        if (alphaF < 0.03) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        // Zero-allocation LUT subtractive pigment mixing with existing wet floor paint!
        const wIdx = gzRow + gx;
        const prevAmt = this.wetAmt[wIdx];
        let outR = br;
        let outG = bg;
        let outB = bb;

        if (prevAmt > 0.03) {
          const wr = this.wetR[wIdx] | 0;
          const wg = this.wetG[wIdx] | 0;
          const wb = this.wetB[wIdx] | 0;
          // Subtle wet-edge blending while keeping the newest falling man's color dominant on top
          const mixT = Math.min(0.42, prevAmt * 0.38);
          const invT = 1.0 - mixT;

          const mr = Math.exp(bLogR * invT + PIGMENT_LOG_LUT[wr] * mixT) * 0.80 + (bNormR * invT + PIGMENT_NORM_LUT[wr] * mixT) * 0.20;
          const mg = Math.exp(bLogG * invT + PIGMENT_LOG_LUT[wg] * mixT) * 0.80 + (bNormG * invT + PIGMENT_NORM_LUT[wg] * mixT) * 0.20;
          const mb = Math.exp(bLogB * invT + PIGMENT_LOG_LUT[wb] * mixT) * 0.80 + (bNormB * invT + PIGMENT_NORM_LUT[wb] * mixT) * 0.20;
          outR = mr >= 1 ? 255 : (mr * 255 + 0.5) | 0;
          outG = mg >= 1 ? 255 : (mg * 255 + 0.5) | 0;
          outB = mb >= 1 ? 255 : (mb * 255 + 0.5) | 0;

          pickupSumR += wr;
          pickupSumG += wg;
          pickupSumB += wb;
          pickupCount++;

          const dep = alphaF * 0.24;
          const gBlend = dep / Math.max(0.02, prevAmt + dep);
          const gInv = 1.0 - gBlend;
          const nwr = Math.exp(PIGMENT_LOG_LUT[wr] * gInv + bLogR * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wr] * gInv + bNormR * gBlend) * 0.20;
          const nwg = Math.exp(PIGMENT_LOG_LUT[wg] * gInv + bLogG * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wg] * gInv + bNormG * gBlend) * 0.20;
          const nwb = Math.exp(PIGMENT_LOG_LUT[wb] * gInv + bLogB * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wb] * gInv + bNormB * gBlend) * 0.20;
          this.wetR[wIdx] = nwr >= 1 ? 255 : (nwr * 255 + 0.5) | 0;
          this.wetG[wIdx] = nwg >= 1 ? 255 : (nwg * 255 + 0.5) | 0;
          this.wetB[wIdx] = nwb >= 1 ? 255 : (nwb * 255 + 0.5) | 0;
          this.wetAmt[wIdx] = Math.min(1.0, prevAmt + dep * 0.6);
        } else {
          this.wetR[wIdx] = br;
          this.wetG[wIdx] = bg;
          this.wetB[wIdx] = bb;
          this.wetAmt[wIdx] = Math.min(1.0, prevAmt + alphaF * 0.28);
        }

        const shade = 0.90 + (1.0 - proximity) * 0.14;
        const rOut = outR * shade;
        const gOut = outG * shade;
        const bOut = outB * shade;
        imgData[dstIdx] = rOut >= 255 ? 255 : rOut | 0;
        imgData[dstIdx + 1] = gOut >= 255 ? 255 : gOut | 0;
        imgData[dstIdx + 2] = bOut >= 255 ? 255 : bOut | 0;
        imgData[dstIdx + 3] = (alphaF * 255) | 0;

        const bHeight = Math.min(245, (95 + proximity * 145) | 0);
        bumpData[dstIdx] = bHeight;
        bumpData[dstIdx + 1] = bHeight;
        bumpData[dstIdx + 2] = bHeight;
        bumpData[dstIdx + 3] = (alphaF * 185) | 0;

        if (dstX < minDstX) minDstX = dstX;
        if (dstX > maxDstX) maxDstX = dstX;
        if (dstY < minDstY) minDstY = dstY;
        if (dstY > maxDstY) maxDstY = dstY;
        touchedPixels++;
      }
    }

    if (touchedPixels < 4) return null;

    // Tight crop bounding box around only the touching silhouette -> 3x-5x smaller canvas draw & GPU upload!
    const padS = 2;
    const bx = Math.max(0, minDstX - padS);
    const by = Math.max(0, minDstY - padS);
    const bw = Math.min(S, maxDstX + padS + 1) - bx;
    const bh = Math.min(S, maxDstY + padS + 1) - by;

    this.contactStampCtx.putImageData(this.contactStampImg, 0, 0, bx, by, bw, bh);
    this.contactBumpCtx.putImageData(this.contactBumpImg, 0, 0, bx, by, bw, bh);

    const uMin = (cx - CONTACT_HALF_SPAN) / PAPER_SIZE + 0.5;
    const vMin = (cz - CONTACT_HALF_SPAN) / PAPER_SIZE + 0.5;
    const wNorm = spanWorld / PAPER_SIZE;
    const dstUNorm = uMin + (bx / S) * wNorm;
    const dstVNorm = vMin + (by / S) * wNorm;
    const dstWNorm = (bw / S) * wNorm;
    const dstHNorm = (bh / S) * wNorm;

    const drawToTarget = (ctx, size, stampCanvas, baseAlpha, op = 'source-over') => {
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.globalCompositeOperation = op;
      ctx.globalAlpha = baseAlpha;
      ctx.drawImage(
        stampCanvas,
        bx, by, bw, bh,
        dstUNorm * size,
        dstVNorm * size,
        dstWNorm * size,
        dstHNorm * size
      );
      ctx.restore();
    };

    // Stamp newest body imprint on top of colorCanvas & bumpCanvas
    drawToTarget(this.colorCtx, MASTER_SIZE, this.contactStampCanvas, 0.96, 'source-over');
    drawToTarget(this.bumpCtx, BUMP_SIZE, this.contactBumpCanvas, 0.76, 'source-over');

    // Punch the exact silhouette out of older hand/foot prints on `printsCanvas` so the newest
    // falling man's impression is ALWAYS the uppermost layer (while keeping Prints toggle intact!)
    drawToTarget(this.printsCtx, MASTER_SIZE, this.contactStampCanvas, 0.96, 'destination-out');
    drawToTarget(this.printsBumpCtx, BUMP_SIZE, this.contactBumpCanvas, 0.96, 'destination-out');

    const dirtyCenterX = (dstUNorm + dstWNorm * 0.5) * MASTER_SIZE;
    const dirtyCenterY = (dstVNorm + dstHNorm * 0.5) * MASTER_SIZE;
    const padPxX = dstWNorm * 0.5 * MASTER_SIZE + 12;
    const padPxY = dstHNorm * 0.5 * MASTER_SIZE + 12;
    const dirtyPad = Math.max(padPxX, padPxY);
    this._markDirty(dirtyCenterX, dirtyCenterY, dirtyPad);
    this._markPrintsDirty(dirtyCenterX, dirtyCenterY, dirtyPad);

    if (pickupCount > 20) {
      return {
        r: pickupSumR / pickupCount,
        g: pickupSumG / pickupCount,
        b: pickupSumB / pickupCount,
      };
    }
    return null;
  }

  /**
   * Stamps a realistic, non-uniform anatomical bare-foot footprint with natural weight-distribution
   * pressure gradients, per-step toe/scale variation, and progressive dry-canvas breakup as paint depletes!
   */
  stampFootprint(wx, wz, yaw, isLeft, load, r, g, b) {
    const uv = this.worldToUV(wx, wz);
    if (!uv) return null;

    const clampedLoad = THREE.MathUtils.clamp(load, 0.04, 1.0);
    const mixed = this.mixAndDepositWet(wx, wz, r, g, b, clampedLoad * 0.18, 0.62);
    const mirror = isLeft ? 1 : -1;

    const sc = this.footStampCanvas;
    const sctx = this.footStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 22.0;

    // Natural per-step anatomical & weight jitter so no two footprints ever look stamped identically
    const scaleJitterX = 0.93 + Math.random() * 0.14;
    const scaleJitterY = 0.94 + Math.random() * 0.13;
    const yawJitter = (Math.random() - 0.5) * 0.14;
    const toeJitter = [
      [(Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.16, 0.90 + Math.random() * 0.22],
      [(Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.18, 0.88 + Math.random() * 0.24],
      [(Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.18, 0.86 + Math.random() * 0.26],
      [(Math.random() - 0.5) * 0.12, (Math.random() - 0.5) * 0.18, 0.84 + Math.random() * 0.26],
      [(Math.random() - 0.5) * 0.14, (Math.random() - 0.5) * 0.18, 0.80 + Math.random() * 0.30],
    ];

    const traceBareFootPaths = (ctx, unit, m) => {
      // 1. Single continuous anatomical sole silhouette
      ctx.beginPath();
      ctx.moveTo(0.05 * m * unit, -3.95 * unit);
      ctx.bezierCurveTo(-1.15 * m * unit, -3.95 * unit, -1.42 * m * unit, -2.55 * unit, -1.22 * m * unit, -1.10 * unit);
      ctx.bezierCurveTo(-1.12 * m * unit, 0.10 * unit, -1.62 * m * unit, 1.25 * unit, -1.50 * m * unit, 2.15 * unit);
      ctx.bezierCurveTo(-1.35 * m * unit, 2.85 * unit, 0.45 * m * unit, 3.10 * unit, 1.35 * m * unit, 2.65 * unit);
      ctx.bezierCurveTo(1.82 * m * unit, 2.25 * unit, 1.62 * m * unit, 1.15 * unit, 0.82 * m * unit, 0.42 * unit);
      ctx.bezierCurveTo(0.28 * m * unit, -0.15 * unit, 0.38 * m * unit, -1.35 * unit, 0.92 * m * unit, -2.15 * unit);
      ctx.bezierCurveTo(1.22 * m * unit, -2.85 * unit, 0.98 * m * unit, -3.95 * unit, 0.05 * m * unit, -3.95 * unit);
      ctx.closePath();

      // 2. 5 natural angled toes with subtle per-step splay/pressure variation
      const toes = [
        [1.18, 3.65, 0.56, 0.72, -0.12],
        [0.36, 3.85, 0.35, 0.52, -0.05],
        [-0.26, 3.68, 0.31, 0.45, 0.04],
        [-0.82, 3.36, 0.27, 0.38, 0.14],
        [-1.32, 2.92, 0.24, 0.32, 0.26],
      ];
      for (let ti = 0; ti < toes.length; ti++) {
        // When paint is very low, outer toes sometimes barely touch or skip!
        if (ti >= 3 && clampedLoad < 0.32 && Math.random() < (0.35 - clampedLoad) * 1.4) continue;
        const [tx, ty, trx, tryy, trot] = toes[ti];
        const [jx, jy, js] = toeJitter[ti];
        const rx = trx * js * unit;
        const ry = tryy * js * unit;
        const px = (tx + jx) * m * unit;
        const py = (ty + jy) * unit;
        ctx.moveTo(px + rx, py);
        ctx.ellipse(px, py, rx, ry, trot * m, 0, Math.PI * 2);
      }
    };

    const dryness = 1.0 - clampedLoad;

    // Build organic, unevenly-weighted bare-foot stamp onto offscreen canvas
    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.52);
    sctx.fillStyle = `rgb(${mixed.r}, ${mixed.g}, ${mixed.b})`;
    traceBareFootPaths(sctx, u, mirror);
    sctx.fill('nonzero');

    sctx.globalCompositeOperation = 'destination-out';

    // A. Natural uneven weight transfer (randomly heel-heavy, ball-heavy, or lateral-roll!)
    const weightMode = Math.random();
    const tiltGrad =
      weightMode < 0.38
        ? sctx.createLinearGradient(0, -4.2 * u, 0, 4.2 * u) // Heel-strike heavier, forefoot lighter
        : weightMode < 0.76
          ? sctx.createLinearGradient(0, 4.2 * u, 0, -4.2 * u) // Push-off ball heavier, heel lighter
          : sctx.createLinearGradient(-1.8 * mirror * u, 0, 1.8 * mirror * u, 0); // Lateral roll
    const unevenAmt = 0.14 + dryness * 0.34 + Math.random() * 0.18;
    tiltGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.0)');
    tiltGrad.addColorStop(0.55, `rgba(0, 0, 0, ${(unevenAmt * 0.35).toFixed(2)})`);
    tiltGrad.addColorStop(1.0, `rgba(0, 0, 0, ${Math.min(0.75, unevenAmt).toFixed(2)})`);
    sctx.fillStyle = tiltGrad;
    sctx.fillRect(-sw * 0.5, -sh * 0.52, sw, sh);

    // B. Mid-foot arch & random partial-contact patches (grow larger as sole loses paint!)
    const patchCount = 3 + Math.floor(dryness * 9);
    for (let p = 0; p < patchCount; p++) {
      const px = (Math.random() - 0.5) * 3.2 * u;
      const py = (Math.random() - 0.5) * 7.4 * u;
      const pr = (0.35 + Math.random() * (0.45 + dryness * 0.85)) * u;
      const pg = sctx.createRadialGradient(px, py, 0, px, py, pr);
      const holeAlpha = Math.min(0.92, (0.18 + dryness * 0.68) * (0.55 + Math.random() * 0.55));
      pg.addColorStop(0.0, `rgba(0, 0, 0, ${holeAlpha.toFixed(2)})`);
      pg.addColorStop(0.6, `rgba(0, 0, 0, ${(holeAlpha * 0.45).toFixed(2)})`);
      pg.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
      sctx.fillStyle = pg;
      sctx.beginPath();
      sctx.ellipse(px, py, pr * (0.7 + Math.random() * 0.7), pr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }

    // C. Cold-press canvas-tooth dry grain (intensifies dramatically on subsequent fainter steps!)
    const dryCount = Math.floor(22 + dryness * 135);
    for (let k = 0; k < dryCount; k++) {
      const gx = (Math.random() - 0.5) * 3.8 * u;
      const gy = (Math.random() - 0.5) * 8.6 * u;
      const gr = (0.06 + Math.random() * (0.15 + dryness * 0.14)) * u;
      sctx.fillStyle = `rgba(0, 0, 0, ${(0.25 + Math.random() * (0.40 + dryness * 0.32)).toFixed(2)})`;
      sctx.beginPath();
      sctx.ellipse(gx, gy, gr * 1.4, gr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    // Stamp onto native 3480x3480 prints layer with clear progressive alpha fade
    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const s = pxPerM * 0.042;
    const drawScale = s / u;
    const drawW = sw * drawScale * scaleJitterX;
    const drawH = sh * drawScale * scaleJitterY;
    const finalAlpha = THREE.MathUtils.clamp(Math.pow(clampedLoad, 1.18) * 0.62, 0.04, 0.62);

    this.printsCtx.save();
    this.printsCtx.translate(cx, cy);
    this.printsCtx.rotate(-(yaw + yawJitter));
    this.printsCtx.globalCompositeOperation = 'source-over';
    this.printsCtx.globalAlpha = finalAlpha;
    this.printsCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.52, drawW, drawH);
    this.printsCtx.restore();

    // Matching bump stamp (also progressively thinner as paint runs out)
    const bScale = BUMP_SIZE / MASTER_SIZE;
    this.printsBumpCtx.save();
    this.printsBumpCtx.translate(cx * bScale, cy * bScale);
    this.printsBumpCtx.rotate(-(yaw + yawJitter));
    this.printsBumpCtx.globalAlpha = THREE.MathUtils.clamp(finalAlpha * 0.72, 0.02, 0.48);
    this.printsBumpCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.52, drawW * bScale, drawH * bScale);
    this.printsBumpCtx.restore();

    this._markPrintsDirty(cx, cy, s * 5.2 + 12);
    return mixed;
  }

  /**
   * Stamps a realistic, non-uniform anatomical bare-hand print with randomized palm/finger pressure,
   * subtle finger splay variation, and progressive dry-canvas breakup as paint depletes!
   */
  stampHandprint(wx, wz, yaw, isLeft, load, r, g, b) {
    const uv = this.worldToUV(wx, wz);
    if (!uv) return null;

    const clampedLoad = THREE.MathUtils.clamp(load, 0.05, 1.0);
    const mixed = this.mixAndDepositWet(wx, wz, r, g, b, clampedLoad * 0.16, 0.62);
    const mirror = isLeft ? 1 : -1;

    const sc = this.handStampCanvas;
    const sctx = this.handStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 26.0;

    // Natural per-press hand variation (splay, scale, slight wrist twist)
    const scaleJitterX = 0.92 + Math.random() * 0.16;
    const scaleJitterY = 0.93 + Math.random() * 0.14;
    const yawJitter = (Math.random() - 0.5) * 0.22;
    const splaySpread = (Math.random() - 0.5) * 0.18;

    const traceFinger = (ctx, x0, y0, len, radBase, radTip, ang) => {
      ctx.save();
      ctx.translate(x0, y0);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(-radBase, 0);
      ctx.quadraticCurveTo(-radBase * 0.92, len * 0.55, -radTip, len - radTip);
      ctx.arc(0, len - radTip, radTip, Math.PI, 0, true);
      ctx.quadraticCurveTo(radBase * 0.92, len * 0.55, radBase, 0);
      ctx.arc(0, 0, radBase, 0, Math.PI, true);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };

    const dryness = 1.0 - clampedLoad;

    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.56);
    sctx.fillStyle = `rgb(${mixed.r}, ${mixed.g}, ${mixed.b})`;

    // 1. Unified anatomical palm contour
    sctx.beginPath();
    sctx.moveTo(-0.25 * mirror * u, -2.55 * u);
    sctx.bezierCurveTo(-1.35 * mirror * u, -2.55 * u, -1.78 * mirror * u, -1.55 * u, -1.66 * mirror * u, -0.25 * u);
    sctx.bezierCurveTo(-1.58 * mirror * u, 0.75 * u, -1.10 * mirror * u, 1.25 * u, 0.05 * mirror * u, 1.32 * u);
    sctx.bezierCurveTo(1.05 * mirror * u, 1.35 * u, 1.56 * mirror * u, 0.88 * u, 1.54 * mirror * u, 0.15 * u);
    sctx.bezierCurveTo(1.88 * mirror * u, -0.58 * u, 1.82 * mirror * u, -1.78 * u, 0.92 * mirror * u, -2.38 * u);
    sctx.bezierCurveTo(0.48 * mirror * u, -2.62 * u, 0.05 * mirror * u, -2.55 * u, -0.25 * mirror * u, -2.55 * u);
    sctx.closePath();
    sctx.fill();

    // 2. 5 splayed fingers with slight natural splay & length pressure variation
    const fSpecs = [
      [1.50, -0.42, 2.05, 0.36, 0.30, -0.78 - splaySpread * 0.8],
      [1.00, 1.15, 2.55, 0.30, 0.24, -0.15 - splaySpread * 0.5],
      [0.16, 1.28, 2.88, 0.31, 0.25, -0.02 + (Math.random() - 0.5) * 0.08],
      [-0.66, 1.12, 2.58, 0.29, 0.23, 0.11 + splaySpread * 0.5],
      [-1.36, 0.72, 1.98, 0.26, 0.20, 0.27 + splaySpread * 0.9],
    ];
    for (let fi = 0; fi < fSpecs.length; fi++) {
      const [fx, fy, flen, rb, rt, fang] = fSpecs[fi];
      const lenJ = flen * (0.90 + Math.random() * 0.16);
      traceFinger(sctx, fx * mirror * u, fy * u, lenJ * u, rb * u, rt * u, fang * mirror);
    }

    sctx.globalCompositeOperation = 'destination-out';

    // 3. Natural cupped palm-center hollow (varies per hand press!)
    const hRad = (0.78 + Math.random() * 0.38 + dryness * 0.28) * u;
    const hollow = sctx.createRadialGradient(-0.08 * mirror * u, -0.45 * u, 0.08 * u, -0.08 * mirror * u, -0.45 * u, hRad);
    hollow.addColorStop(0.0, 'rgba(0, 0, 0, 0.90)');
    hollow.addColorStop(0.55, 'rgba(0, 0, 0, 0.48)');
    hollow.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    sctx.fillStyle = hollow;
    sctx.beginPath();
    sctx.ellipse(-0.08 * mirror * u, -0.45 * u, hRad * 0.95, hRad * 1.1, 0.15 * mirror, 0, Math.PI * 2);
    sctx.fill();

    // 4. Uneven palm/fingertip pressure tilt (sometimes heel-of-hand heavy, sometimes fingertips!)
    const angTilt = Math.random() * Math.PI * 2;
    const tx0 = Math.cos(angTilt) * 3.8 * u;
    const ty0 = Math.sin(angTilt) * 3.8 * u;
    const pTilt = sctx.createLinearGradient(tx0, ty0, -tx0, -ty0);
    const tiltAmt = 0.16 + dryness * 0.38 + Math.random() * 0.20;
    pTilt.addColorStop(0.0, 'rgba(0, 0, 0, 0.0)');
    pTilt.addColorStop(0.52, `rgba(0, 0, 0, ${(tiltAmt * 0.32).toFixed(2)})`);
    pTilt.addColorStop(1.0, `rgba(0, 0, 0, ${Math.min(0.80, tiltAmt).toFixed(2)})`);
    sctx.fillStyle = pTilt;
    sctx.fillRect(-sw * 0.5, -sh * 0.56, sw, sh);

    // 5. Partial-contact patchy dry lifts + cold-press paper-tooth speckles
    const patchCount = 3 + Math.floor(dryness * 8);
    for (let p = 0; p < patchCount; p++) {
      const px = (Math.random() - 0.5) * 5.6 * u;
      const py = (Math.random() - 0.5) * 6.4 * u;
      const pr = (0.35 + Math.random() * (0.55 + dryness * 0.75)) * u;
      const pg = sctx.createRadialGradient(px, py, 0, px, py, pr);
      const holeA = Math.min(0.90, (0.18 + dryness * 0.65) * (0.55 + Math.random() * 0.5));
      pg.addColorStop(0.0, `rgba(0, 0, 0, ${holeA.toFixed(2)})`);
      pg.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
      sctx.fillStyle = pg;
      sctx.beginPath();
      sctx.arc(px, py, pr, 0, Math.PI * 2);
      sctx.fill();
    }

    const dryCount = Math.floor(26 + dryness * 140);
    for (let k = 0; k < dryCount; k++) {
      const gx = (Math.random() - 0.5) * 6.8 * u;
      const gy = (Math.random() - 0.5) * 7.6 * u;
      const gr = (0.06 + Math.random() * (0.15 + dryness * 0.14)) * u;
      sctx.fillStyle = `rgba(0, 0, 0, ${(0.25 + Math.random() * (0.40 + dryness * 0.32)).toFixed(2)})`;
      sctx.beginPath();
      sctx.ellipse(gx, gy, gr * 1.25, gr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    // Stamp onto native 3480x3480 prints layer with progressive fade
    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const s = pxPerM * 0.031;
    const drawScale = s / u;
    const drawW = sw * drawScale * scaleJitterX;
    const drawH = sh * drawScale * scaleJitterY;
    const finalAlpha = THREE.MathUtils.clamp(Math.pow(clampedLoad, 1.18) * 0.62, 0.05, 0.62);

    this.printsCtx.save();
    this.printsCtx.translate(cx, cy);
    this.printsCtx.rotate(-(yaw + yawJitter));
    this.printsCtx.globalCompositeOperation = 'source-over';
    this.printsCtx.globalAlpha = finalAlpha;
    this.printsCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.56, drawW, drawH);
    this.printsCtx.restore();

    // Matching seamless bump stamp on prints bump layer
    const bScale = BUMP_SIZE / MASTER_SIZE;
    this.printsBumpCtx.save();
    this.printsBumpCtx.translate(cx * bScale, cy * bScale);
    this.printsBumpCtx.rotate(-(yaw + yawJitter));
    this.printsBumpCtx.globalAlpha = THREE.MathUtils.clamp(finalAlpha * 0.68, 0.02, 0.45);
    this.printsBumpCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.56, drawW * bScale, drawH * bScale);
    this.printsBumpCtx.restore();

    this._markPrintsDirty(cx, cy, s * 5.4 + 12);
    return mixed;
  }

  _uploadSingleTexSub(srcCanvas, threeTex, fullSize, patchCanvas, patchCtx, initialized, sx, sy, w, h) {
    if (w <= 0 || h <= 0) return initialized;
    if (initialized && this.renderer && w * h < fullSize * fullSize * 0.45) {
      const texProps = this.renderer.properties.get(threeTex);
      const webglTex = texProps && texProps.__webglTexture;
      if (webglTex) {
        if (patchCanvas.width !== w || patchCanvas.height !== h) {
          patchCanvas.width = w;
          patchCanvas.height = h;
        } else {
          patchCtx.clearRect(0, 0, w, h);
        }
        patchCtx.drawImage(srcCanvas, sx, sy, w, h, 0, 0, w, h);

        const gl = this.renderer.getContext();
        const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
        const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
        gl.bindTexture(gl.TEXTURE_2D, webglTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        const dstY = fullSize - (sy + h);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, sx, dstY, gl.RGBA, gl.UNSIGNED_BYTE, patchCanvas);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
        gl.bindTexture(gl.TEXTURE_2D, prevTex);
        return true;
      }
    }
    threeTex.needsUpdate = true;
    return true;
  }

  _uploadScaledColorPatch(srcCanvas, displayCanvas, displayCtx, threeTex, patchCanvas, patchCtx, initialized, sx, sy, w, h) {
    if (w <= 0 || h <= 0) return initialized;
    const dSize = this.displaySize;
    const dsx = Math.max(0, Math.floor(sx * 0.5));
    const dsy = Math.max(0, Math.floor(sy * 0.5));
    const dex = Math.min(dSize, Math.ceil((sx + w) * 0.5));
    const dey = Math.min(dSize, Math.ceil((sy + h) * 0.5));
    const dw = dex - dsx;
    const dh = dey - dsy;
    if (dw <= 0 || dh <= 0) return initialized;

    if (initialized && this.renderer && dw * dh < dSize * dSize * 0.45) {
      const texProps = this.renderer.properties.get(threeTex);
      const webglTex = texProps && texProps.__webglTexture;
      if (webglTex) {
        if (patchCanvas.width !== dw || patchCanvas.height !== dh) {
          patchCanvas.width = dw;
          patchCanvas.height = dh;
        } else {
          patchCtx.clearRect(0, 0, dw, dh);
        }
        patchCtx.drawImage(srcCanvas, dsx * 2, dsy * 2, dw * 2, dh * 2, 0, 0, dw, dh);

        const gl = this.renderer.getContext();
        const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
        const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
        gl.bindTexture(gl.TEXTURE_2D, webglTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        const dstY = dSize - (dsy + dh);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, dsx, dstY, gl.RGBA, gl.UNSIGNED_BYTE, patchCanvas);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
        gl.bindTexture(gl.TEXTURE_2D, prevTex);
        return true;
      }
    }
    displayCtx.clearRect(0, 0, dSize, dSize);
    displayCtx.drawImage(srcCanvas, 0, 0, dSize, dSize);
    threeTex.needsUpdate = true;
    return true;
  }

  _uploadCanvasPatch(srcCanvas, displayCanvas, displayCtx, threeTex, bumpSrcCanvas, bumpTex, initialized, sx, sy, w, h) {
    if (w <= 0 || h <= 0) return initialized;
    const nextInit = this._uploadScaledColorPatch(
      srcCanvas, displayCanvas, displayCtx, threeTex, this._patchCanvas, this._patchCtx, initialized, sx, sy, w, h
    );
    // Also partial-upload the 1024x1024 bump map (30x-100x less GPU bandwidth than full bump upload!)
    const bScale = BUMP_SIZE / MASTER_SIZE;
    const bsx = Math.max(0, Math.floor(sx * bScale) - 1);
    const bsy = Math.max(0, Math.floor(sy * bScale) - 1);
    const bex = Math.min(BUMP_SIZE, Math.ceil((sx + w) * bScale) + 1);
    const bey = Math.min(BUMP_SIZE, Math.ceil((sy + h) * bScale) + 1);
    this._uploadSingleTexSub(
      bumpSrcCanvas, bumpTex, BUMP_SIZE, this._bumpPatchCanvas, this._bumpPatchCtx, initialized,
      bsx, bsy, bex - bsx, bey - bsy
    );
    return nextInit;
  }

  /**
   * Ultra-fast half-res live GPU texSubImage2D upload for both color & bump on both layers!
   */
  flushTexture() {
    if (this.dirty) {
      const w = this._dirtyMaxX - this._dirtyMinX;
      const h = this._dirtyMaxY - this._dirtyMinY;
      const sx = this._dirtyMinX;
      const sy = this._dirtyMinY;
      this._dirtyMinX = MASTER_SIZE;
      this._dirtyMinY = MASTER_SIZE;
      this._dirtyMaxX = 0;
      this._dirtyMaxY = 0;
      this.dirty = false;
      this._texInitialized = this._uploadCanvasPatch(
        this.colorCanvas,
        this.displayCanvas,
        this.displayCtx,
        this.texture,
        this.bumpCanvas,
        this.bumpTexture,
        this._texInitialized,
        sx,
        sy,
        w,
        h
      );
    }

    if (this.printsDirty) {
      const w = this._pDirtyMaxX - this._pDirtyMinX;
      const h = this._pDirtyMaxY - this._pDirtyMinY;
      const sx = this._pDirtyMinX;
      const sy = this._pDirtyMinY;
      this._pDirtyMinX = MASTER_SIZE;
      this._pDirtyMinY = MASTER_SIZE;
      this._pDirtyMaxX = 0;
      this._pDirtyMaxY = 0;
      this.printsDirty = false;
      this._printsTexInitialized = this._uploadCanvasPatch(
        this.printsCanvas,
        this.printsDisplayCanvas,
        this.printsDisplayCtx,
        this.printsTexture,
        this.printsBumpCanvas,
        this.printsBumpTexture,
        this._printsTexInitialized,
        sx,
        sy,
        w,
        h
      );
    }

    if (this._outerDirty && this.outerTex) {
      this.outerTex.needsUpdate = true;
      this._outerDirty = false;
    }
  }

  /**
   * Composites the archival cold-press watercolor paper base + body imprints
   * (+ handprints & footprints if currently toggled ON) onto a 3480x3480 canvas.
   */
  renderCompositeCanvas() {
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = MASTER_SIZE;
    exportCanvas.height = MASTER_SIZE;
    const eCtx = exportCanvas.getContext('2d');

    // Archival warm cotton watercolor paper base (respects custom selected canvas color!)
    eCtx.fillStyle = this.paperHex || '#faf6ee';
    eCtx.fillRect(0, 0, MASTER_SIZE, MASTER_SIZE);
    if (this.paperTextureCanvas) {
      const pattern = eCtx.createPattern(this.paperTextureCanvas, 'repeat');
      if (pattern) {
        eCtx.save();
        eCtx.globalAlpha = 0.24;
        eCtx.globalCompositeOperation = 'multiply';
        eCtx.fillStyle = pattern;
        eCtx.fillRect(0, 0, MASTER_SIZE, MASTER_SIZE);
        eCtx.restore();
      }
    }
    // Composite native 3480x3480 body imprints + optional hand/footprints layer
    eCtx.drawImage(this.colorCanvas, 0, 0);
    if (this.showPrints) {
      eCtx.drawImage(this.printsCanvas, 0, 0);
    }
    return exportCanvas;
  }

  /**
   * Downloads the composited full 3480x3480 PNG.
   */
  downloadPNG() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `ragdoll-painting-3480x3480-${stamp}.png`;

    showToast('Exporting 3480 × 3480 PNG...');
    const exportCanvas = this.renderCompositeCanvas();

    exportCanvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`Downloaded ${filename}`);
    }, 'image/png');
  }
}

/**
 * Shared single-draw-call 3D ballistic glossy liquid droplet pool for Drop Studio
 * (1:1 physics, material, velocity teardrop stretching & SplatterAtlas impact projection with Pendulum Lab!).
 */
class DropFluidDroplets {
  constructor(scene, painting) {
    this.scene = scene;
    this.painting = painting;
    this._activeCount = 0;
    this._colorsDirty = false;
    this._vPos = new THREE.Vector3();
    this._vDir = new THREE.Vector3();
    this._vUp = new THREE.Vector3(0, 1, 0);
    this._vScale = new THREE.Vector3();
    this._qDrop = new THREE.Quaternion();
    this._m4 = new THREE.Matrix4();
    this._cTmp = new THREE.Color();

    const dropGeo = new THREE.SphereGeometry(1.0, 8, 7);
    const dropMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      roughness: 0.30,
      metalness: 0.0,
      clearcoat: 0.40,
      clearcoatRoughness: 0.26,
      envMapIntensity: 0.55,
    });

    this.dropMesh = new THREE.InstancedMesh(dropGeo, dropMat, MAX_DROPS);
    this.dropMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dropMesh.frustumCulled = false;
    this.dropMesh.count = 0;
    this.scene.add(this.dropMesh);

    this.drops = Array.from({ length: MAX_DROPS }, () => ({
      x: 0, y: -10, z: 0,
      vx: 0, vy: 0, vz: 0,
      radius: 0.014,
      r: 224, g: 30, b: 38,
      age: 0,
    }));

    this._m4.makeScale(0, 0, 0);
    for (let i = 0; i < MAX_DROPS; i++) {
      this.dropMesh.setMatrixAt(i, this._m4);
      this.dropMesh.setColorAt(i, this._cTmp.setHex(0xffffff));
    }
    this.dropMesh.instanceMatrix.needsUpdate = true;
    this.dropMesh.instanceColor.needsUpdate = true;
  }

  clear() {
    this._activeCount = 0;
    this.dropMesh.count = 0;
  }

  spawnDrop(x, y, z, vx, vy, vz, radius, r, g, b) {
    let idx;
    if (this._activeCount < MAX_DROPS) {
      idx = this._activeCount++;
    } else {
      idx = Math.floor(Math.random() * MAX_DROPS);
    }
    const d = this.drops[idx];
    d.x = x; d.y = y; d.z = z;
    d.vx = vx; d.vy = vy; d.vz = vz;
    d.radius = radius;
    d.r = r; d.g = g; d.b = b;
    d.age = 0;

    this._cTmp.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
    this.dropMesh.setColorAt(idx, this._cTmp);
    this._colorsDirty = true;
  }

  /**
   * Fires a realistic wet-paint splash (ballistic 3D droplets + ray-projected grazing impact cone
   * with 3D ragdoll body shadow occlusion) whenever a paint-drenched ragdoll slams or bounces onto the canvas!
   */
  spawnImpactSplash(ragdoll, origin, bodyVel, relSpeed, rgb, isPrimaryImpact) {
    const r = rgb[0] | 0;
    const g = rgb[1] | 0;
    const b = rgb[2] | 0;
    const severity = THREE.MathUtils.clamp((relSpeed - 1.8) / 11.0, 0.25, 1.35);
    const ox = origin.x;
    const oy = Math.max(0.08, Math.min(0.65, origin.y + 0.08));
    const oz = origin.z;
    const hvx = bodyVel ? bodyVel.x : 0;
    const hvz = bodyVel ? bodyVel.z : 0;

    // 1. Eject 3-tier glossy ballistic paint droplets (heavy globs, medium splash, fine rim-shear mist)
    const count = isPrimaryImpact
      ? Math.floor(38 + severity * 34)
      : Math.floor(12 + severity * 14);

    for (let i = 0; i < count; i++) {
      const tier = Math.random();
      let rad;
      if (tier < 0.22) {
        rad = 0.016 + Math.random() * 0.014;
      } else if (tier < 0.68) {
        rad = 0.008 + Math.random() * 0.010;
      } else {
        rad = 0.003 + Math.random() * 0.0055;
      }

      const ang = Math.random() * Math.PI * 2;
      const spreadR = 0.08 + Math.random() * (isPrimaryImpact ? 0.42 : 0.22);
      const radSpd = (1.2 + Math.pow(Math.random(), 0.78) * 4.4) * (0.65 + severity * 0.55);
      const loft = (0.75 + Math.random() * 2.6) * (0.55 + severity * 0.55);

      this.spawnDrop(
        ox + Math.cos(ang) * spreadR,
        oy + Math.random() * 0.14,
        oz + Math.sin(ang) * spreadR,
        Math.cos(ang) * radSpd + hvx * 0.42,
        loft,
        Math.sin(ang) * radSpd + hvz * 0.42,
        rad,
        r, g, b
      );
    }

    // 2. AAA Ray-Projected Grazing Impact Splatter Cone with 3D Ragdoll Body Shadow Occlusion!
    const rayCount = isPrimaryImpact ? Math.floor(14 + severity * 10) : Math.floor(5 + severity * 4);
    this.painting.rayProjectImpactCone(
      ragdoll,
      ox,
      oy + 0.18,
      oz,
      hvx * 0.35,
      -0.35,
      hvz * 0.35,
      severity,
      r, g, b,
      rayCount
    );
  }

  update(dt) {
    if (this._activeCount <= 0) {
      if (this.dropMesh.count !== 0) this.dropMesh.count = 0;
      return;
    }

    const drag = Math.exp(-0.38 * dt);
    const heavyGravity = 9.81 * 1.85;

    const removeAt = (idx) => {
      const lastIdx = --this._activeCount;
      if (idx !== lastIdx) {
        const tmp = this.drops[idx];
        this.drops[idx] = this.drops[lastIdx];
        this.drops[lastIdx] = tmp;
        this.dropMesh.getColorAt(lastIdx, this._cTmp);
        this.dropMesh.setColorAt(idx, this._cTmp);
        this._colorsDirty = true;
      }
    };

    for (let i = this._activeCount - 1; i >= 0; i--) {
      const d = this.drops[i];
      d.age += dt;
      d.vy -= heavyGravity * dt;
      d.vx *= drag;
      d.vy *= drag;
      d.vz *= drag;

      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.z += d.vz * dt;

      if (d.y <= 0.010 || d.age > 3.5) {
        if (d.y <= 0.04) {
          this.painting.paintFloorSplash(d.x, d.z, d.vx, d.vy, d.vz, d.radius, d.r, d.g, d.b);
        }
        removeAt(i);
        continue;
      }

      const spd = Math.hypot(d.vx, d.vy, d.vz);
      const stretch = THREE.MathUtils.clamp(1.0 + spd * 0.25, 1.0, 3.6);
      const widthScale = d.radius / Math.sqrt(stretch);
      if (spd > 0.05) {
        this._vDir.set(d.vx / spd, d.vy / spd, d.vz / spd);
        this._qDrop.setFromUnitVectors(this._vUp, this._vDir);
      } else {
        this._qDrop.identity();
      }
      this._vPos.set(d.x, d.y, d.z);
      this._vScale.set(widthScale, d.radius * stretch, widthScale);
      this._m4.compose(this._vPos, this._qDrop, this._vScale);
      this.dropMesh.setMatrixAt(i, this._m4);
    }

    this.dropMesh.count = this._activeCount;
    this.dropMesh.instanceMatrix.needsUpdate = true;
    if (this._colorsDirty) {
      this.dropMesh.instanceColor.needsUpdate = true;
      this._colorsDirty = false;
    }
  }
}

/**
 * Cleanly removes a HumanoidRagdoll from the Three.js scene and Rapier physics world.
 */
function disposeRagdoll(ragdoll, world, scene) {
  if (ragdoll.model && ragdoll.model.parent) {
    scene.remove(ragdoll.model);
  }
  if (ragdoll.debugGroup && ragdoll.debugGroup.parent) {
    scene.remove(ragdoll.debugGroup);
  }
  if (ragdoll.joints) {
    for (const joint of ragdoll.joints) {
      try {
        world.removeImpulseJoint(joint, false);
      } catch (_) {}
    }
  }
  if (ragdoll.parts) {
    for (const part of Object.values(ragdoll.parts)) {
      if (part.body) {
        try {
          world.removeRigidBody(part.body);
        } catch (_) {}
      }
    }
  }
}

/**
 * Completely covers the cloned FBX model in glossy wet paint of its assigned color,
 * preserving normal maps so fabric folds and facial features stay sculpted under the paint.
 * Uses per-mesh material instances so SoftBodyFleshPhysics binds identically to the Pendulum Playground.
 */
function coatModelInPaint(model, hexColor) {
  const sharedMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(hexColor),
    roughness: 0.24,
    metalness: 0.04,
    transparent: true,
    opacity: 0.0,
    depthWrite: true,
  });
  const materials = [sharedMat];
  const meshes = [];

  model.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const matNames = (Array.isArray(obj.material) ? obj.material : [obj.material])
      .map((m) => (m && m.name) || '')
      .join(' ');
    if (/EyeMoisture|Cornea|TearLine|EyeOcclusion|Eyelash/i.test(`${matNames} ${obj.name || ''}`)) {
      obj.visible = false;
      return;
    }
    meshes.push(obj);
    obj.castShadow = false;
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(() => sharedMat);
    } else {
      obj.material = sharedMat;
    }
  });
  return { materials, meshes };
}

async function init() {
  setProgress(10, 'Initializing Rapier3D physics...');
  await RAPIER.init();

  const container = document.getElementById('app');
  const dpr = Math.min(window.devicePixelRatio, IS_MOBILE ? 1.0 : 1.5);
  const renderer = new THREE.WebGLRenderer({ antialias: !IS_MOBILE, powerPreference: 'high-performance' });
  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    console.warn('[drop] WebGL context lost');
  });
  renderer.setPixelRatio(dpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  const BG_COLOR = 0x22262c;
  scene.background = new THREE.Color(BG_COLOR);
  scene.fog = new THREE.Fog(BG_COLOR, 30, 82);
  const warehouseDof = createWarehouseDofRenderer(renderer);

  const camera = new THREE.PerspectiveCamera(44, window.innerWidth / window.innerHeight, 0.1, 260);
  const ORBIT_CAM_POS = new THREE.Vector3(-5.8, 6.2, 19.2);
  const TOP_CAM_POS = new THREE.Vector3(0, 24.0, 0.01);
  const DEFAULT_TARGET = new THREE.Vector3(0, 0.0, 0);
  camera.position.copy(ORBIT_CAM_POS);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 2.0;
  controls.maxDistance = 42.0;
  controls.target.copy(DEFAULT_TARGET);
  controls.update();

  // Rapier3D Physics World — 1:1 identical settings to the Pendulum Playground (120 Hz fixed substep)
  const GRAVITY_Y = -9.81;
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
  const FIXED_DT = 1 / 120;
  world.timestep = FIXED_DT;
  world.numSolverIterations = 10;
  world.numInternalPgsIterations = 3;
  world.maxCcdSubsteps = 2;
  world.integrationParameters.normalizedAllowedLinearError = 0.001;
  const eventQueue = new RAPIER.EventQueue(true);
  const colliderToAgent = new Map();

  setProgress(18, 'Building studio arena & 3480×3480 canvas...');
  const arena = buildPlaygroundArena(RAPIER, world, scene, { renderer, camera, controls });

  // Create the native 3480x3480 transparent paint overlay (exact same material, SplatterAtlas & texSubImage2D pipeline as paintSystem.js!)
  const painting = new FloorPaintingCanvas(arena.paperTextureCanvas, renderer, scene);
  const fluidDrops = new DropFluidDroplets(scene, painting);
  const contactScanner = new BodyContactScanner(renderer, scene);

  const paintOverlayMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PAPER_SIZE, PAPER_SIZE),
    new THREE.MeshPhysicalMaterial({
      map: painting.texture,
      bumpMap: painting.bumpTexture,
      bumpScale: 0.042,
      transparent: true,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.0,
      specularIntensity: 0.0,
      envMapIntensity: 0.0,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    })
  );
  paintOverlayMesh.rotation.x = -Math.PI / 2;
  paintOverlayMesh.position.y = 0.009;
  paintOverlayMesh.receiveShadow = true;
  scene.add(paintOverlayMesh);

  // Separate toggleable 3480x3480 layer for bare handprints & footprints
  const printsOverlayMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PAPER_SIZE, PAPER_SIZE),
    new THREE.MeshPhysicalMaterial({
      map: painting.printsTexture,
      bumpMap: painting.printsBumpTexture,
      bumpScale: 0.042,
      transparent: true,
      roughness: 1.0,
      metalness: 0.0,
      clearcoat: 0.0,
      specularIntensity: 0.0,
      envMapIntensity: 0.0,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -3,
    })
  );
  printsOverlayMesh.rotation.x = -Math.PI / 2;
  printsOverlayMesh.position.y = 0.011;
  printsOverlayMesh.receiveShadow = true;
  scene.add(printsOverlayMesh);

  // Load Old Man GLB once as a template
  setProgress(26, 'Loading Old Man model...');
  const gltfLoader = new GLTFLoader();
  const templateFbx = await new Promise((resolve, reject) => {
    gltfLoader.load(
      './model/old-man/old-man.glb',
      (gltf) => resolve(gltf.scene),
      (xhr) => {
        if (xhr.total > 0) {
          const pct = 26 + (xhr.loaded / xhr.total) * 64;
          setProgress(
            pct,
            `Loading Old Man (${(xhr.loaded / 1048576).toFixed(1)} / ${(xhr.total / 1048576).toFixed(1)} MB)...`
          );
        }
      },
      (err) => reject(err)
    );
  });

  setProgress(92, 'Loading stand-up & walk animations...');
  const clipKeys = [
    'face-up',
    'face-down',
    'walking',
    'drunk-idle',
    'drunk-idle-var1',
    'drunk-idle-var2',
    'drunk-walk',
    'drunk-walk-backwards',
    'drunk-turn',
    'drunk-walking-turn',
    'backward-walking-turn',
    'drunk-run-forward',
    'drunk-run-backward',
    'drunk-running-left-turn',
    'run-backward-arc-right',
    'picking-up',
  ];
  const loadedClips = await Promise.all(
    clipKeys.map((key) => loadPrebakedClip(`./animations/${key}.json`))
  );
  const clipMap = {};
  clipKeys.forEach((key, idx) => {
    clipMap[key] = loadedClips[idx];
  });

  // Dynamic color palette + canvas color state
  let activeColorHexes = [...DEFAULT_COLORS];
  let activePaperHex = '#faf6ee';

  // Active ragdoll entries + reusable zero-allocation ragdoll object pool!
  const activeAgents = [];
  const ragdollPool = [];
  let scanRoundRobin = 0;
  let totalDropped = 0;
  let colorIndex = 0;
  let dropAccumulator = 0.65;
  let paused = false;
  let sessionStarted = false;
  let isTopView = false;

  // Reusable scratch vectors/quaternions
  const _qPart = new THREE.Quaternion();
  const _vFwd = new THREE.Vector3();
  const _vRel = new THREE.Vector3();
  const _qRand = new THREE.Quaternion();
  const _eRand = new THREE.Euler();
  const _threatPos = new THREE.Vector3();

  /**
   * Parks a finished ragdoll into `ragdollPool` (disabling its Rapier rigid bodies & hiding its mesh)
   * so future drops reuse it in <0.2ms with ZERO FBX cloning, ZERO shader compilation, and ZERO GC pauses!
   */
  function removeAgent(agent) {
    const idx = activeAgents.indexOf(agent);
    if (idx !== -1) activeAgents.splice(idx, 1);

    const rag = agent.ragdoll;
    if (rag) {
      if (rag.colliderToPart) {
        for (const h of rag.colliderToPart.keys()) {
          colliderToAgent.delete(h);
        }
      }
      if (rag.parts) {
        for (const part of Object.values(rag.parts)) {
          part.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
          part.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
          part.body.setEnabled(false);
        }
      }
      if (rag.model) rag.model.visible = false;
    }

    if (agent.paintMeshes) {
      for (let m = 0; m < agent.paintMeshes.length; m++) {
        agent.paintMeshes[m].castShadow = false;
      }
    }
    agent.shadowEnabled = false;
    ragdollPool.push(agent);
  }

  function resetAgentState(agent, colorSpec) {
    const [cr, cg, cb] = colorSpec.rgb;
    agent.colorSpec = colorSpec;
    agent.bodyRgb[0] = cr;
    agent.bodyRgb[1] = cg;
    agent.bodyRgb[2] = cb;
    agent.fadeDone = false;
    agent.fadeOutStarted = false;
    agent.fadeOutTimer = 0;
    agent.shadowEnabled = false;
    agent.age = 0;
    agent.walkingAway = false;
    agent.hasLanded = false;
    agent.postImpactTimer = 0;
    agent.armFreq = 8.0 + Math.random() * 3.2;
    agent.armPhase = Math.random() * Math.PI * 2;
    agent.legFreq = 6.8 + Math.random() * 2.8;
    agent.legPhase = Math.random() * Math.PI * 2;
    agent.scanTimer = 0;
    agent.scanCount = 0;
    agent.lastScanCenter = null;
    agent.needsImpactScan = false;
    agent.splashCooldown = 0;

    for (const fst of Object.values(agent.feet)) {
      fst.wasPlanted = false;
      fst.lastX = 999;
      fst.lastZ = 999;
      fst.cooldown = 0;
      fst.r = cr;
      fst.g = cg;
      fst.b = cb;
      fst.load = 2.15;
    }
    for (const hst of Object.values(agent.hands)) {
      hst.wasInContact = false;
      hst.lastX = 999;
      hst.lastZ = 999;
      hst.cooldown = 0;
      hst.r = cr;
      hst.g = cg;
      hst.b = cb;
      hst.load = 1.0;
    }

    for (let m = 0; m < agent.paintMaterials.length; m++) {
      const mat = agent.paintMaterials[m];
      mat.color.set(colorSpec.hex);
      mat.transparent = true;
      mat.opacity = 0.0;
      mat.needsUpdate = true;
    }
    for (let m = 0; m < agent.paintMeshes.length; m++) {
      agent.paintMeshes[m].castShadow = false;
    }
  }

  function spawnRagdoll(override = null) {
    if (activeAgents.length >= MAX_ACTIVE_RAGDOLLS) {
      const oldestFading =
        activeAgents.find((a) => a.fadeOutStarted) ||
        activeAgents.find((a) => a.walkingAway) ||
        activeAgents[0];
      if (oldestFading) removeAgent(oldestFading);
    }

    const idx =
      override && Number.isInteger(override.colorIdx)
        ? ((override.colorIdx % activeColorHexes.length) + activeColorHexes.length) % activeColorHexes.length
        : colorIndex % activeColorHexes.length;
    const colorSpec = hexToPaletteSpec(activeColorHexes[idx], idx);
    colorIndex++;
    totalDropped++;

    const margin = PAPER_SIZE * 0.42;
    const dropX = override && typeof override.dropX === 'number' ? override.dropX : (Math.random() * 2 - 1) * margin;
    const dropZ = override && typeof override.dropZ === 'number' ? override.dropZ : (Math.random() * 2 - 1) * margin;
    const dropY = override && typeof override.dropY === 'number' ? override.dropY : 11.5 + Math.random() * 4.0;
    const dropYaw = Math.random() * Math.PI * 2;
    const dropPos = new THREE.Vector3(dropX, dropY, dropZ);

    let agent = ragdollPool.pop() || null;

    if (agent) {
      // FAST PATH (<0.2ms): Reuse pooled ragdoll with zero cloning/allocation/shader compile!
      resetAgentState(agent, colorSpec);
      const ragdoll = agent.ragdoll;
      for (const part of Object.values(ragdoll.parts)) {
        part.body.setEnabled(true);
      }
      ragdoll.standUp(dropPos, dropYaw);
      ragdoll.model.visible = true;
    } else {
      // COLD PATH (runs only until pool reaches concurrency ~12-16): create once and recycle forever
      const clonedModel = SkeletonUtils.clone(templateFbx);
      const { materials: paintMaterials, meshes: paintMeshes } = coatModelInPaint(clonedModel, colorSpec.hex);
      const [cr, cg, cb] = colorSpec.rgb;

      agent = {
        ragdoll: null,
        colorSpec,
        bodyRgb: [cr, cg, cb],
        paintMaterials,
        paintMeshes,
        fadeDone: false,
        fadeOutStarted: false,
        fadeOutTimer: 0,
        shadowEnabled: false,
        age: 0,
        walkingAway: false,
        hasLanded: false,
        postImpactTimer: 0,
        armFreq: 8.0 + Math.random() * 3.2,
        armPhase: Math.random() * Math.PI * 2,
        legFreq: 6.8 + Math.random() * 2.8,
        legPhase: Math.random() * Math.PI * 2,
        scanTimer: 0,
        scanCount: 0,
        lastScanCenter: null,
        needsImpactScan: false,
        splashCooldown: 0,
        feet: {
          leftFoot: { isLeft: true, wasPlanted: false, lastX: 999, lastZ: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 2.15 },
          rightFoot: { isLeft: false, wasPlanted: false, lastX: 999, lastZ: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 2.15 },
        },
        hands: {
          leftHand: { isLeft: true, foreName: 'leftForeArm', wasInContact: false, lastX: 999, lastZ: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 1.0 },
          rightHand: { isLeft: false, foreName: 'rightForeArm', wasInContact: false, lastX: 999, lastZ: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 1.0 },
        },
      };

      const ragdoll = new HumanoidRagdoll(RAPIER, world, clonedModel, {
        gravityY: GRAVITY_Y,
        standPosition: dropPos,
        standYaw: dropYaw,
        autoStandUp: true,
        autoWalkBack: true,
        enableSoftBody: false,
        onStandUpComplete: () => {
          if (!activeAgents.includes(agent)) return;
          agent.walkingAway = true;
          agent.fadeOutTimer = 0;

          const p = ragdoll.parts.pelvis.body.translation();
          let dirX = p.x;
          let dirZ = p.z;
          const len = Math.hypot(dirX, dirZ);
          if (len < 0.25) {
            const a = Math.random() * Math.PI * 2;
            dirX = Math.cos(a);
            dirZ = Math.sin(a);
          } else {
            dirX /= len;
            dirZ /= len;
          }
          const exitDist = PAPER_SIZE * 1.45;
          const maxExitX = (arena.warehouseBounds?.halfW ?? 13.6) - 1.1;
          const maxExitZ = (arena.warehouseBounds?.halfL ?? 39.2) - 1.1;
          const exitPos = new THREE.Vector3(
            THREE.MathUtils.clamp(dirX * exitDist, -maxExitX, maxExitX),
            0,
            THREE.MathUtils.clamp(dirZ * exitDist, -maxExitZ, maxExitZ)
          );
          const exitYaw = Math.atan2(dirX, dirZ);

          ragdoll.walkToPoint(exitPos, exitYaw, {
            preferRun: true,
          });
        },
      });

      ragdoll.setStandUpClips(clipMap);
      ragdoll.setWetnessSampler((wx, wz) => painting.getFloorWetnessAt(wx, wz));
      scene.add(ragdoll.model);
      for (let m = 0; m < paintMeshes.length; m++) {
        paintMeshes[m].castShadow = false;
      }
      agent.ragdoll = ragdoll;
    }

    const ragdoll = agent.ragdoll;
    for (const h of ragdoll.colliderToPart.keys()) {
      colliderToAgent.set(h, agent);
    }

    // Immediately release into ragdoll physics with completely randomized 3D rotation
    ragdoll.goRagdoll(3.0);

    _eRand.set(
      Math.random() * Math.PI * 2,
      Math.random() * Math.PI * 2,
      Math.random() * Math.PI * 2,
      'XYZ'
    );
    _qRand.setFromEuler(_eRand);

    const pelT = ragdoll.parts.pelvis.body.translation();
    const pivot = new THREE.Vector3(pelT.x, pelT.y, pelT.z);
    const spinX = (Math.random() - 0.5) * 2.4;
    const spinY = (Math.random() - 0.5) * 2.4;
    const spinZ = (Math.random() - 0.5) * 2.4;
    const driftX = (Math.random() - 0.5) * 1.4;
    const driftZ = (Math.random() - 0.5) * 1.4;

    for (const part of Object.values(ragdoll.parts)) {
      const t = part.body.translation();
      const r = part.body.rotation();
      _vRel.set(t.x - pivot.x, t.y - pivot.y, t.z - pivot.z).applyQuaternion(_qRand).add(pivot);
      _qPart.set(r.x, r.y, r.z, r.w).premultiply(_qRand).normalize();

      part.body.setTranslation({ x: _vRel.x, y: _vRel.y, z: _vRel.z }, true);
      part.body.setRotation({ x: _qPart.x, y: _qPart.y, z: _qPart.z, w: _qPart.w }, true);
      part.body.setLinvel({ x: driftX, y: -0.8, z: driftZ }, true);
      part.body.setAngvel(
        {
          x: spinX + (Math.random() - 0.5) * 2.2,
          y: spinY + (Math.random() - 0.5) * 2.2,
          z: spinZ + (Math.random() - 0.5) * 2.2,
        },
        true
      );
      part.prevPos.copy(_vRel);
      part.prevQuat.copy(_qPart);
    }

    activeAgents.push(agent);

    if (statDroppedEl) statDroppedEl.textContent = String(totalDropped);
    if (statActiveEl) statActiveEl.textContent = String(activeAgents.length);
    return agent;
  }

  /**
   * Computes realistic 3D floor-contact body impressions (via orthographic bottom-up mesh scan),
   * anatomical bare footprints while standing & walking away, and handprints when pushing up!
   * Budgeted to at most 2 contact scans per frame to keep 60 FPS effortless.
   */
  const HAND_NAMES = ['leftHand', 'rightHand'];
  const FOOT_NAMES = ['leftFoot', 'rightFoot'];

  function applyCompletedContactScan(result) {
    if (!result || !result.meta || result.meta.cancelled) return;
    const { agent, cx, cz, dx, dz, stampStrength, rgb } = result.meta;
    const picked = painting.stampBodyContactScan(result.pixels, cx, cz, rgb, stampStrength, dx, dz);
    if (picked && agent && activeAgents.includes(agent)) {
      const mixedBody = mixPigments(
        agent.bodyRgb[0],
        agent.bodyRgb[1],
        agent.bodyRgb[2],
        picked.r,
        picked.g,
        picked.b,
        0.22
      );
      agent.bodyRgb[0] = mixedBody.r;
      agent.bodyRgb[1] = mixedBody.g;
      agent.bodyRgb[2] = mixedBody.b;
    }
  }

  function updateAllAgentsPainting(dt) {
    // 0. Harvest completed async WebGL2 PBO depth scan from previous frame (zero GPU pipeline stall!)
    const completed = contactScanner.pollCompletedScan();
    if (completed) {
      applyCompletedContactScan(completed);
    }

    // Budget to at most 1 GPU contact scan in flight with round-robin fairness -> zero GPU stalls!
    let scansThisFrame = 0;
    const MAX_SCANS_PER_FRAME = 1;
    const count = activeAgents.length;
    if (count === 0) return;

    const startOffset = scanRoundRobin % count;
    scanRoundRobin = (scanRoundRobin + 1) % count;

    for (let k = 0; k < count; k++) {
      const agent = activeAgents[(startOffset + k) % count];
      const ragdoll = agent.ragdoll;
      const state = ragdoll.state;
      agent.splashCooldown = Math.max(0, (agent.splashCooldown || 0) - dt);

      // 1. REALISTIC 3D MESH BODY IMPRINT SCAN (while tumbling/lying on floor or rolling to stand up)
      if (state === 'ragdoll' || state === 'blending') {
        const pelT = ragdoll.parts.pelvis.body.translation();
        const chT = ragdoll.parts.chest.body.translation();
        const pelV = ragdoll.parts.pelvis.body.linvel();
        const nearFloor = pelT.y < 0.78 || chT.y < 0.78;

        agent.scanTimer -= dt;
        const speed = Math.hypot(pelV.x, pelV.z);
        const wantsScan =
          nearFloor &&
          scansThisFrame < MAX_SCANS_PER_FRAME &&
          !contactScanner.hasPending() &&
          (agent.needsImpactScan || (agent.scanTimer <= 0 && (speed > 0.08 || agent.scanCount < 2)));

        if (wantsScan) {
          const cx = (pelT.x + chT.x) * 0.5;
          const cz = (pelT.z + chT.z) * 0.5;
          const dx = agent.lastScanCenter ? cx - agent.lastScanCenter.x : 0;
          const dz = agent.lastScanCenter ? cz - agent.lastScanCenter.z : 0;
          const stampStrength = agent.needsImpactScan ? 0.92 : Math.max(0.28, 0.62 - agent.scanCount * 0.04);

          // Ensure world matrices of skinned mesh & bones are fresh before contact scan
          ragdoll.model.updateMatrixWorld(true);
          const immediate = contactScanner.beginScanRagdoll(ragdoll.model, cx, cz, {
            agent,
            cx,
            cz,
            dx,
            dz,
            stampStrength,
            rgb: [agent.bodyRgb[0], agent.bodyRgb[1], agent.bodyRgb[2]],
            cancelled: false,
          });
          if (immediate) {
            applyCompletedContactScan(immediate);
          }

          agent.needsImpactScan = false;
          agent.scanCount++;
          agent.scanTimer = speed > 0.28 ? 0.065 : 0.20;
          agent.lastScanCenter = { x: cx, z: cz };
          scansThisFrame++;
        }
      }

      // 2. ANATOMICAL BARE HANDPRINTS — ONLY when the palm is almost flat against the canvas!
      for (let hi = 0; hi < 2; hi++) {
        const handName = HAND_NAMES[hi];
        const hst = agent.hands[handName];
        hst.cooldown = Math.max(0, hst.cooldown - dt);
        const part = ragdoll.parts[handName];
        const forePart = ragdoll.parts[hst.foreName];
        if (!part) continue;

        const pos = part.body.translation();
        const rot = part.body.rotation();
        const halfY = part.standHalfExtentY ?? part.radius ?? 0.026;
        const nearFloor = pos.y - halfY < 0.052;

        // Check hand orientation: local -Y is palm normal in Mixamo T-pose;
        // palmNormal.y <= -0.86 means palm is facing down within ~30 deg of flat against the canvas!
        _qPart.set(rot.x, rot.y, rot.z, rot.w);
        _vFwd.set(0, -1, 0).applyQuaternion(_qPart);
        const palmFlatDown = _vFwd.y <= -0.86;
        const inFlatContact = nearFloor && palmFlatDown;

        if (inFlatContact) {
          // Only modestly pick up color when touching a DIFFERENT wet paint pool (so own paint genuinely depletes!)
          const wet = painting.sampleWet(pos.x, pos.z);
          if (wet && wet.amt > 0.30) {
            const colorDiff = Math.abs(wet.r - hst.r) + Math.abs(wet.g - hst.g) + Math.abs(wet.b - hst.b);
            if (colorDiff > 45) {
              const m = mixPigments(hst.r, hst.g, hst.b, wet.r, wet.g, wet.b, Math.min(0.55, wet.amt * 0.6));
              hst.r = m.r;
              hst.g = m.g;
              hst.b = m.b;
              hst.load = Math.min(0.76, hst.load + 0.22);
            }
          }

          let handYaw = 0;
          let hasDir = false;
          if (forePart) {
            const fpPos = forePart.body.translation();
            const fdx = pos.x - fpPos.x;
            const fdz = pos.z - fpPos.z;
            if (fdx * fdx + fdz * fdz > 0.0009) {
              handYaw = Math.atan2(fdx, fdz);
              hasDir = true;
            }
          }
          if (!hasDir) {
            const outAxis = _vFwd.set(hst.isLeft ? 1 : -1, 0, 0).applyQuaternion(_qPart);
            handYaw = Math.atan2(outAxis.x, outAxis.z);
          }

          const handDist = Math.hypot(pos.x - hst.lastX, pos.z - hst.lastZ);
          if (hst.load > 0.07 && (!hst.wasInContact || (handDist > 0.22 && hst.cooldown <= 0))) {
            painting.stampHandprint(pos.x, pos.z, handYaw, hst.isLeft, hst.load, hst.r, hst.g, hst.b);
            // Noticeable progressive paint loss on every subsequent handprint!
            hst.load *= 0.62;
            hst.lastX = pos.x;
            hst.lastZ = pos.z;
            hst.cooldown = 0.26;
          }
        }
        hst.wasInContact = inFlatContact;
      }

      // 3. ANATOMICAL BARE FOOTPRINTS + HALVED SCUFFS (matching Pendulum Lab's +50% fading trail & puddle soaking!)
      if (state === 'walking-back' || state === 'balancing' || state === 'standing') {
        for (let fi = 0; fi < 2; fi++) {
          const footName = FOOT_NAMES[fi];
          const fst = agent.feet[footName];
          fst.cooldown = Math.max(0, fst.cooldown - dt);
          const part = ragdoll.parts[footName];
          if (!part) continue;

          const pos = part.body.translation();
          const rot = part.body.rotation();
          const halfY = part.standHalfExtentY ?? 0.04;
          const nearFloor = pos.y - halfY < 0.058;

          _qPart.set(rot.x, rot.y, rot.z, rot.w);
          _vFwd.set(0, -1, 0).applyQuaternion(_qPart);
          const soleFlatDown = _vFwd.y <= -0.76;
          const inContact = nearFloor && soleFlatDown;

          if (inContact) {
            // Deep puddle soaking (reservoir up to 2.45) & subtractive color pickup when stepping through wet paint!
            const wet = painting.sampleWet(pos.x, pos.z);
            if (wet && wet.amt > 0.24) {
              const isPuddle = wet.amt >= 0.30;
              const colorDiff = Math.abs(wet.r - fst.r) + Math.abs(wet.g - fst.g) + Math.abs(wet.b - fst.b);
              const pickup = isPuddle ? Math.min(2.45, wet.amt * 2.55) : Math.min(1.15, wet.amt * 1.25);
              if (colorDiff > 32) {
                const pickMix = mixPigments(fst.r, fst.g, fst.b, wet.r, wet.g, wet.b, Math.min(0.68, wet.amt * 0.65));
                fst.r = pickMix.r;
                fst.g = pickMix.g;
                fst.b = pickMix.b;
                fst.load = Math.min(2.45, Math.max(fst.load, pickup));
              } else if (isPuddle && fst.load < pickup * 0.85) {
                fst.load = Math.min(2.45, Math.max(fst.load, pickup));
              }
            }

            const stepDist = Math.hypot(pos.x - fst.lastX, pos.z - fst.lastZ);
            if (fst.load > 0.045 && (!fst.wasPlanted || (stepDist > 0.22 && fst.cooldown <= 0))) {
              _vFwd.set(0, 0, 1).applyQuaternion(_qPart);
              const footYaw = Math.atan2(_vFwd.x, _vFwd.z);
              painting.stampFootprint(pos.x, pos.z, footYaw, fst.isLeft, fst.load, fst.r, fst.g, fst.b);
              // Smooth exponential depletion (~9.5% per step -> +50% longer trail of ~22-28 fading footprints!)
              fst.load = Math.max(0, fst.load * 0.905 - 0.008);
              fst.lastX = pos.x;
              fst.lastZ = pos.z;
              fst.cooldown = 0.16;
            } else if (fst.wasPlanted && fst.load > 0.09 && stepDist >= 0.065 && stepDist < 0.70) {
              // Subtle foot scuff only on real slide/skid (> 6.5 cm) — reduced by half in width & opacity!
              painting.paintFootScuff(fst.lastX, fst.lastZ, pos.x, pos.z, fst.load, fst.r, fst.g, fst.b);
              fst.load = Math.max(0, fst.load * Math.exp(-stepDist * 0.14) - stepDist * 0.018);
              fst.lastX = pos.x;
              fst.lastZ = pos.z;
            }
          }
          fst.wasPlanted = inContact;
        }
      } else {
        agent.feet.leftFoot.wasPlanted = false;
        agent.feet.rightFoot.wasPlanted = false;
      }
    }
  }

  // =========================================================================
  // PHOTOSHOP-STYLE STUDIO COLOR SELECTOR (FOR EACH PAINT COLOR & THE CANVAS)
  // =========================================================================
  const hudPaletteRow = document.getElementById('hud-palette-row');
  const cpOverlay = document.getElementById('color-setup-modal');
  const cpSvCanvas = document.getElementById('cp-sv-canvas');
  const cpSvCtx = cpSvCanvas.getContext('2d');
  const cpSvCursor = document.getElementById('cp-sv-cursor');
  const cpHueCanvas = document.getElementById('cp-hue-canvas');
  const cpHueCtx = cpHueCanvas.getContext('2d');
  const cpHueCursor = document.getElementById('cp-hue-cursor');
  const cpPreviewSwatch = document.getElementById('cp-preview-swatch');
  const cpHexInput = document.getElementById('cp-hex');
  const cpRInput = document.getElementById('cp-r');
  const cpGInput = document.getElementById('cp-g');
  const cpBInput = document.getElementById('cp-b');
  const cpSlotsList = document.getElementById('cp-slots-list');
  const cpAddColorBtn = document.getElementById('cp-add-color-btn');
  const cpPaperSlotBtn = document.getElementById('cp-paper-slot-btn');
  const cpStartBtn = document.getElementById('cp-start-btn');
  const cpPresetSelect = document.getElementById('cp-preset-select');

  const cpState = {
    isOpen: false,
    activeSlot: 0, // 0..(activeColorHexes.length - 1) = paint color, -1 = canvas/paper
    h: 0,
    s: 0.85,
    v: 0.88,
  };

  function applyPaperColor(hex) {
    activePaperHex = hex;
    arena.setPaperColor(hex);
    painting.setPaperColor(hex);
  }

  function renderHudPalette() {
    if (!hudPaletteRow) return;
    hudPaletteRow.innerHTML = '';

    activeColorHexes.forEach((hex, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hud-swatch-btn';
      btn.style.background = hex;
      btn.title = `Edit Color ${idx + 1} (${hex.toUpperCase()})`;
      btn.addEventListener('click', () => openColorModal(idx, sessionStarted ? 'Done' : 'Start Painting'));
      hudPaletteRow.appendChild(btn);
    });

    const sep = document.createElement('span');
    sep.className = 'hud-swatch-sep';
    hudPaletteRow.appendChild(sep);

    const paperChip = document.createElement('button');
    paperChip.type = 'button';
    paperChip.className = 'hud-canvas-chip';
    paperChip.title = `Edit Canvas Color (${activePaperHex.toUpperCase()})`;
    paperChip.innerHTML = `<span class="hud-canvas-dot" style="background:${activePaperHex}"></span>Canvas`;
    paperChip.addEventListener('click', () => openColorModal(-1, sessionStarted ? 'Done' : 'Start Painting'));
    hudPaletteRow.appendChild(paperChip);
  }

  function drawCpHueBar() {
    const w = cpHueCanvas.width;
    const h = cpHueCanvas.height;
    const grad = cpHueCtx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0 / 6, '#ff0000');
    grad.addColorStop(1 / 6, '#ffff00');
    grad.addColorStop(2 / 6, '#00ff00');
    grad.addColorStop(3 / 6, '#00ffff');
    grad.addColorStop(4 / 6, '#0000ff');
    grad.addColorStop(5 / 6, '#ff00ff');
    grad.addColorStop(1, '#ff0000');
    cpHueCtx.fillStyle = grad;
    cpHueCtx.fillRect(0, 0, w, h);
  }

  function drawCpSvSquare() {
    const w = cpSvCanvas.width;
    const h = cpSvCanvas.height;
    const pure = hsvToRgb(cpState.h, 1, 1);
    cpSvCtx.fillStyle = `rgb(${pure.r}, ${pure.g}, ${pure.b})`;
    cpSvCtx.fillRect(0, 0, w, h);

    const whiteGrad = cpSvCtx.createLinearGradient(0, 0, w, 0);
    whiteGrad.addColorStop(0, 'rgba(255,255,255,1)');
    whiteGrad.addColorStop(1, 'rgba(255,255,255,0)');
    cpSvCtx.fillStyle = whiteGrad;
    cpSvCtx.fillRect(0, 0, w, h);

    const blackGrad = cpSvCtx.createLinearGradient(0, 0, 0, h);
    blackGrad.addColorStop(0, 'rgba(0,0,0,0)');
    blackGrad.addColorStop(1, 'rgba(0,0,0,1)');
    cpSvCtx.fillStyle = blackGrad;
    cpSvCtx.fillRect(0, 0, w, h);
  }

  function getActiveSlotHex() {
    if (cpState.activeSlot === -1) return activePaperHex;
    return activeColorHexes[cpState.activeSlot] || activeColorHexes[0] || '#e0202a';
  }

  function setActiveSlotHex(hex) {
    if (cpState.activeSlot === -1) {
      applyPaperColor(hex);
    } else if (cpState.activeSlot >= 0 && cpState.activeSlot < activeColorHexes.length) {
      activeColorHexes[cpState.activeSlot] = hex;
    }
  }

  function renderModalSlots() {
    if (!cpSlotsList) return;
    cpSlotsList.innerHTML = '';

    activeColorHexes.forEach((hex, idx) => {
      const row = document.createElement('div');
      row.className = 'cp-slot-row';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `cp-slot-btn${cpState.activeSlot === idx ? ' active' : ''}`;
      btn.innerHTML = `
        <span class="cp-slot-swatch" style="background:${hex}"></span>
        <span class="cp-slot-name">Color ${idx + 1}</span>
        <span class="cp-slot-hex">${hex.toUpperCase()}</span>
      `;
      btn.addEventListener('click', () => loadSlotIntoPicker(idx));
      row.appendChild(btn);

      if (activeColorHexes.length > 1) {
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'cp-slot-remove';
        rm.title = `Remove Color ${idx + 1}`;
        rm.textContent = '×';
        rm.addEventListener('click', (e) => {
          e.stopPropagation();
          activeColorHexes.splice(idx, 1);
          if (cpState.activeSlot >= activeColorHexes.length) {
            cpState.activeSlot = activeColorHexes.length - 1;
          }
          loadSlotIntoPicker(cpState.activeSlot);
          renderHudPalette();
        });
        row.appendChild(rm);
      }

      cpSlotsList.appendChild(row);
    });

    if (cpPaperSlotBtn) {
      cpPaperSlotBtn.classList.toggle('active', cpState.activeSlot === -1);
      const sw = cpPaperSlotBtn.querySelector('.cp-slot-swatch');
      const code = cpPaperSlotBtn.querySelector('.cp-slot-hex');
      if (sw) sw.style.background = activePaperHex;
      if (code) code.textContent = activePaperHex.toUpperCase();
    }
  }

  function syncPickerFromHsv(notify = true) {
    drawCpSvSquare();
    const { r, g, b } = hsvToRgb(cpState.h, cpState.s, cpState.v);
    const hex = rgbToHex(r, g, b);
    if (notify) setActiveSlotHex(hex);

    cpSvCursor.style.left = `${cpState.s * 100}%`;
    cpSvCursor.style.top = `${(1 - cpState.v) * 100}%`;
    cpHueCursor.style.top = `${(cpState.h / 360) * 100}%`;

    cpPreviewSwatch.style.background = hex;
    if (document.activeElement !== cpHexInput) cpHexInput.value = hex.toUpperCase();
    if (document.activeElement !== cpRInput) cpRInput.value = r;
    if (document.activeElement !== cpGInput) cpGInput.value = g;
    if (document.activeElement !== cpBInput) cpBInput.value = b;

    renderModalSlots();
    renderHudPalette();
  }

  function loadSlotIntoPicker(slotIdx) {
    cpState.activeSlot = slotIdx;
    const rgb = hexToRgb(getActiveSlotHex()) || { r: 224, g: 32, b: 42 };
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    cpState.h = hsv.h;
    cpState.s = hsv.s;
    cpState.v = hsv.v;
    syncPickerFromHsv(false);
  }

  const cpModePicker = document.getElementById('cp-mode-picker');
  const cpModeBtns = cpModePicker ? Array.from(cpModePicker.querySelectorAll('.cp-mode-btn')) : [];
  let selectedStartupMode = 'drop';
  let paperLayerCount = 1;

  function syncModeButtons() {
    cpModeBtns.forEach((btn) => {
      const isAct = btn.dataset.mode === selectedStartupMode;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });
    if (!sessionStarted && cpStartBtn) {
      cpStartBtn.textContent =
        selectedStartupMode === 'pendulum'
          ? 'Start Pendulum Painting'
          : selectedStartupMode === 'spin'
            ? 'Start Spin Painting'
            : 'Start Drop Painting';
    }
  }
  cpModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedStartupMode =
        btn.dataset.mode === 'pendulum' ? 'pendulum' : btn.dataset.mode === 'spin' ? 'spin' : 'drop';
      syncModeButtons();
    });
  });

  function syncDockedTopOffset() {
    const controlsEl = document.getElementById('controls');
    const cardEl = cpOverlay ? cpOverlay.querySelector('.cp-card') : null;
    if (!controlsEl || !cpOverlay) return;
    const rect = controlsEl.getBoundingClientRect();
    const topPx = Math.max(16, Math.round(rect.bottom + 8));
    cpOverlay.style.paddingTop = `${topPx}px`;
    if (cardEl) {
      cardEl.style.maxHeight = `calc(100vh - ${topPx + 16}px)`;
    }
  }
  window.addEventListener('resize', () => {
    if (cpState.isOpen) syncDockedTopOffset();
  });
  const _dropControlsDockEl = document.getElementById('controls');
  if (_dropControlsDockEl && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (cpState.isOpen) syncDockedTopOffset();
    });
    ro.observe(_dropControlsDockEl);
  }

  function openColorModal(slotIdx = 0, btnLabel = 'Done', { allowModeSelect = false } = {}) {
    cpState.isOpen = true;
    if (cpModePicker) {
      cpModePicker.classList.toggle('hidden', !allowModeSelect);
    }
    if (allowModeSelect) {
      syncModeButtons();
    } else if (cpStartBtn) {
      cpStartBtn.textContent = btnLabel;
    }
    syncDockedTopOffset();
    if (cpOverlay) cpOverlay.classList.remove('hidden');
    loadSlotIntoPicker(slotIdx);
  }

  async function closeColorModal() {
    if (!sessionStarted && (selectedStartupMode === 'pendulum' || selectedStartupMode === 'spin')) {
      try {
        await savePaperTransfer({
          colorBlob: null,
          bumpBlob: null,
          paperHex: activePaperHex,
          palette: activeColorHexes.slice(0, 8),
          fromMode: 'setup',
          layerCount: 1,
          hasPaint: false,
          autoStart: true,
        });
      } catch (err) {
        console.warn(`Could not persist ${selectedStartupMode} setup config:`, err);
      }
      window.location.href = selectedStartupMode === 'spin' ? './spin.html?transfer=1' : './index.html?transfer=1';
      return;
    }
    cpState.isOpen = false;
    sessionStarted = true;
    if (cpOverlay) cpOverlay.classList.add('hidden');
  }

  // Interactive SV Square drag
  let draggingSv = false;
  function updateSvFromPointer(e) {
    const rect = cpSvCanvas.getBoundingClientRect();
    cpState.s = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    cpState.v = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    syncPickerFromHsv(true);
  }
  cpSvCanvas.addEventListener('pointerdown', (e) => {
    draggingSv = true;
    cpSvCanvas.setPointerCapture(e.pointerId);
    updateSvFromPointer(e);
  });
  cpSvCanvas.addEventListener('pointermove', (e) => {
    if (draggingSv) updateSvFromPointer(e);
  });
  cpSvCanvas.addEventListener('pointerup', () => { draggingSv = false; });
  cpSvCanvas.addEventListener('pointercancel', () => { draggingSv = false; });

  // Interactive Hue Bar drag
  let draggingHue = false;
  function updateHueFromPointer(e) {
    const rect = cpHueCanvas.getBoundingClientRect();
    const hy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    cpState.h = hy * 359.9;
    syncPickerFromHsv(true);
  }
  cpHueCanvas.addEventListener('pointerdown', (e) => {
    draggingHue = true;
    cpHueCanvas.setPointerCapture(e.pointerId);
    updateHueFromPointer(e);
  });
  cpHueCanvas.addEventListener('pointermove', (e) => {
    if (draggingHue) updateHueFromPointer(e);
  });
  cpHueCanvas.addEventListener('pointerup', () => { draggingHue = false; });
  cpHueCanvas.addEventListener('pointercancel', () => { draggingHue = false; });

  // Add new paint color slot (up to 8 colours)
  if (cpAddColorBtn) {
    cpAddColorBtn.addEventListener('click', () => {
      if (activeColorHexes.length >= MAX_PALETTE_COLORS) {
        showToast(`Maximum ${MAX_PALETTE_COLORS} colours per palette`);
        return;
      }
      const randHue = Math.floor(Math.random() * 360);
      const rgb = hsvToRgb(randHue, 0.85, 0.90);
      activeColorHexes.push(rgbToHex(rgb.r, rgb.g, rgb.b));
      loadSlotIntoPicker(activeColorHexes.length - 1);
      if (cpSlotsList) cpSlotsList.scrollTop = cpSlotsList.scrollHeight;
    });
  }

  // Select Canvas slot
  if (cpPaperSlotBtn) {
    cpPaperSlotBtn.addEventListener('click', () => loadSlotIntoPicker(-1));
  }

  // Unified 20-palette 8-colour Preset Dropdown (matches Pendulum Lab & Spin Studio!)
  if (cpPresetSelect) {
    cpPresetSelect.innerHTML = COLOR_PRESETS.map((p, idx) => `<option value="${idx}">${p.name}</option>`).join('');
    cpPresetSelect.addEventListener('change', () => {
      const preset = COLOR_PRESETS[Number(cpPresetSelect.value)];
      if (!preset) return;
      activeColorHexes = [...preset.tins];
      applyPaperColor(preset.paper);
      const nextSlot = cpState.activeSlot === -1 ? -1 : Math.min(cpState.activeSlot, activeColorHexes.length - 1);
      loadSlotIntoPicker(nextSlot);
    });
  }

  // HEX & RGB manual inputs
  cpHexInput.addEventListener('input', () => {
    const rgb = hexToRgb(cpHexInput.value);
    if (!rgb) return;
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    cpState.h = hsv.h;
    cpState.s = hsv.s;
    cpState.v = hsv.v;
    syncPickerFromHsv(true);
  });

  const onRgbChange = () => {
    const r = Math.max(0, Math.min(255, parseInt(cpRInput.value, 10) || 0));
    const g = Math.max(0, Math.min(255, parseInt(cpGInput.value, 10) || 0));
    const b = Math.max(0, Math.min(255, parseInt(cpBInput.value, 10) || 0));
    const hsv = rgbToHsv(r, g, b);
    cpState.h = hsv.h;
    cpState.s = hsv.s;
    cpState.v = hsv.v;
    syncPickerFromHsv(true);
  };
  cpRInput.addEventListener('input', onRgbChange);
  cpGInput.addEventListener('input', onRgbChange);
  cpBInput.addEventListener('input', onRgbChange);

  if (cpStartBtn) {
    cpStartBtn.addEventListener('click', closeColorModal);
  }
  if (cpOverlay) {
    cpOverlay.addEventListener('click', (e) => {
      if (e.target === cpOverlay && sessionStarted) closeColorModal();
    });
  }

  drawCpHueBar();
  applyPaperColor(activePaperHex);
  renderHudPalette();

  // UI & Keyboard Controls (matching Pendulum Lab's collapsible top-right menu)
  const controlsPanel = document.getElementById('controls');
  const btnCollapse = document.getElementById('btn-collapse');
  const btnDownload = document.getElementById('btn-download');
  const btnColors = document.getElementById('btn-colors');
  const btnTransferPendulum = document.getElementById('btn-transfer-pendulum');
  const btnTransferSpin = document.getElementById('btn-transfer-spin');
  const btnPause = document.getElementById('btn-pause');
  const btnClear = document.getElementById('btn-clear');
  const chkPrints = document.getElementById('chk-prints');
  const chkTopView = document.getElementById('chk-top-view');

  if (btnCollapse && controlsPanel) {
    btnCollapse.addEventListener('click', () => {
      const collapsed = controlsPanel.classList.toggle('collapsed');
      btnCollapse.textContent = collapsed ? '+' : '−';
      btnCollapse.title = collapsed ? 'Expand panel' : 'Collapse panel';
    });
  }

  function setPrintsVisible(visible) {
    painting.showPrints = visible;
    printsOverlayMesh.visible = visible;
    if (chkPrints) chkPrints.checked = visible;
    showToast(visible ? 'Hand & foot prints shown' : 'Hand & foot prints hidden');
  }

  function togglePrints() {
    setPrintsVisible(!painting.showPrints);
  }

  function togglePause() {
    paused = !paused;
    if (btnPause) {
      btnPause.innerHTML = paused
        ? 'Resume <kbd>Space</kbd>'
        : 'Pause <kbd>Space</kbd>';
    }
    showToast(paused ? 'Drops paused' : 'Drops resumed');
  }

  const _occFocus = new THREE.Vector3(0, 1.0, 0);

  function setTopView(enabled) {
    isTopView = enabled;
    camera.fov = isTopView ? 48 : 44;
    camera.updateProjectionMatrix();
    camera.position.copy(isTopView ? TOP_CAM_POS : ORBIT_CAM_POS);
    controls.target.copy(DEFAULT_TARGET);
    controls.update();
    if (chkTopView) chkTopView.checked = isTopView;
  }

  function toggleTopView() {
    setTopView(!isTopView);
  }

  const panelWalletBtn = document.getElementById('btn-panel-wallet');
  const btnOpenMint = document.getElementById('btn-open-mint');
  let mintModalInstance = null;
  let mintModalPromise = null;
  function getMintModal() {
    if (mintModalInstance) return Promise.resolve(mintModalInstance);
    if (!mintModalPromise) {
      mintModalPromise = import('./tezosMint.js').then(({ initTezosMintModal, buildMintImageSetFromCanvas }) => {
        mintModalInstance = initTezosMintModal({
          captureFloorAssets: () => buildMintImageSetFromCanvas(painting.renderCompositeCanvas()),
          getSessionTraits: () => [
            { name: 'Mode', value: 'Drop Studio' },
            { name: 'Dropped', value: String(totalDropped) },
            { name: 'Paper Colour', value: (activePaperHex || '#FAF6EE').toUpperCase() },
            { name: 'Paint Colours', value: activeColorHexes.slice(0, 8).map((h) => h.toUpperCase()).join(', ') },
          ],
          onWalletChange: (addr, short) => {
            if (!panelWalletBtn) return;
            panelWalletBtn.textContent = addr ? `${short} · Disconnect` : 'Connect Wallet';
          },
        });
        return mintModalInstance;
      });
    }
    return mintModalPromise;
  }
  const mintModal = {
    isOpen: () => (mintModalInstance ? mintModalInstance.isOpen() : false),
    open: () => getMintModal().then((m) => m.open()),
    connectOrDisconnect: () => getMintModal().then((m) => m.connectOrDisconnect()),
  };
  const MINT_DISABLED = import.meta.env.VITE_DISABLE_MINT === 'true';
  if (MINT_DISABLED) {
    if (panelWalletBtn) panelWalletBtn.style.display = 'none';
    if (btnOpenMint) btnOpenMint.style.display = 'none';
  } else {
    if (panelWalletBtn) panelWalletBtn.addEventListener('click', () => mintModal.connectOrDisconnect());
    if (btnOpenMint) btnOpenMint.addEventListener('click', () => mintModal.open());
  }

  if (btnDownload) btnDownload.addEventListener('click', () => painting.downloadPNG());
  if (btnColors) btnColors.addEventListener('click', () => openColorModal(cpState.activeSlot, sessionStarted ? 'Done' : 'Start Drop Painting', { allowModeSelect: !sessionStarted }));
  function wireDropTransfer(btnEl, targetUrl, label) {
    if (!btnEl) return;
    btnEl.addEventListener('click', async () => {
      const wasPaused = paused;
      paused = true;
      btnEl.disabled = true;
      const origText = btnEl.textContent;
      btnEl.textContent = 'Transferring…';
      showToast(`Transferring 3480 × 3480 paper to ${label}…`);
      await new Promise((r) => requestAnimationFrame(r));
      try {
        const { colorBlob, bumpBlob } = await painting.exportTransferBlobs();
        await savePaperTransfer({
          colorBlob,
          bumpBlob,
          paperHex: activePaperHex,
          palette: activeColorHexes.slice(0, 8),
          fromMode: 'drop',
          layerCount: paperLayerCount + 1,
          hasPaint: true,
          autoStart: true,
        });
        window.location.href = targetUrl;
      } catch (err) {
        console.error(`Failed to transfer paper to ${label}:`, err);
        showToast('Transfer failed — please try again');
        paused = wasPaused;
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
    });
  }
  wireDropTransfer(btnTransferPendulum, './index.html?transfer=1', 'Pendulum Lab');
  wireDropTransfer(btnTransferSpin, './spin.html?transfer=1', 'Spin Studio');

  const aiDirector = initAiDirector({
    mode: 'drop',
    applyPalette: (tins, paperHex) => {
      activeColorHexes = [...tins];
      if (paperHex) applyPaperColor(paperHex);
      renderHudPalette();
    },
    downloadPng: () => painting.downloadPNG(),
    saveAutosave: async () => {
      const { colorBlob, bumpBlob } = await painting.exportTransferBlobs();
      await saveCanvasAutosave({
        colorBlob,
        bumpBlob,
        paperHex: activePaperHex,
        palette: activeColorHexes.slice(0, 8),
        mode: 'drop',
        layerCount: paperLayerCount,
      });
    },
    clearAutosave: async () => {
      contactScanner.cancelPending();
      painting.clear();
      await clearCanvasAutosave();
    },
    getCanvas: () => painting.colorCanvas,
    isStudioReady: () => sessionStarted && !cpState.isOpen,
    onDirectorActiveChange: (active) => {
      if (active && (!sessionStarted || cpState.isOpen)) {
        selectedStartupMode = 'drop';
        closeColorModal();
      }
    },
    executeMove: (move, onComplete) => {
      const pickZoneCoords = (zone) => {
        const m = PAPER_SIZE * 0.36;
        const jitter = () => (Math.random() - 0.5) * 2.2;
        if (zone === 'center') return [jitter(), jitter()];
        if (zone === 'nw') return [-m * 0.65 + jitter() * 0.6, -m * 0.65 + jitter() * 0.6];
        if (zone === 'ne') return [m * 0.65 + jitter() * 0.6, -m * 0.65 + jitter() * 0.6];
        if (zone === 'se') return [m * 0.65 + jitter() * 0.6, m * 0.65 + jitter() * 0.6];
        if (zone === 'sw') return [-m * 0.65 + jitter() * 0.6, m * 0.65 + jitter() * 0.6];
        if (zone === 'edge') {
          const a = Math.random() * Math.PI * 2;
          return [Math.cos(a) * m * 0.9, Math.sin(a) * m * 0.9];
        }
        return [(Math.random() * 2 - 1) * m, (Math.random() * 2 - 1) * m];
      };
      const dropY = 6.0 + move.force * 10.5;
      const [dx1, dz1] = pickZoneCoords(move.dropZone);
      const count = move.force > 0.74 ? 2 : 1;
      spawnRagdoll({ colorIdx: move.colorIdx, dropX: dx1, dropZ: dz1, dropY });
      if (count > 1) {
        setTimeout(() => {
          const [dx2, dz2] = pickZoneCoords(move.dropZone);
          spawnRagdoll({ colorIdx: move.colorIdx, dropX: dx2, dropZ: dz2, dropY });
        }, 280);
      }
      const impactSpeed = Math.sqrt(2 * 9.81 * dropY);
      setTimeout(() => {
        onComplete({ impactSpeed, launchDist: Math.hypot(dx1, dz1) });
      }, 3100);
    },
    transferToMode: async (targetMode) => {
      const targetUrl = targetMode === 'spin' ? './spin.html?transfer=1' : './index.html?transfer=1';
      paused = true;
      await new Promise((r) => requestAnimationFrame(r));
      const { colorBlob, bumpBlob } = await painting.exportTransferBlobs();
      await savePaperTransfer({
        colorBlob,
        bumpBlob,
        paperHex: activePaperHex,
        palette: activeColorHexes.slice(0, 8),
        fromMode: 'drop',
        layerCount: paperLayerCount + 1,
        hasPaint: true,
        autoStart: true,
      });
      window.location.href = targetUrl;
    },
  });
  if (btnPause) btnPause.addEventListener('click', togglePause);
  if (btnClear) {
    btnClear.addEventListener('click', () => {
      contactScanner.cancelPending();
      painting.clear();
      fluidDrops.clear();
      paperLayerCount = 1;
      showToast('Canvas cleared');
    });
  }
  if (chkPrints) {
    chkPrints.addEventListener('change', () => setPrintsVisible(chkPrints.checked));
  }
  if (chkTopView) {
    chkTopView.addEventListener('change', () => setTopView(chkTopView.checked));
  }

  window.addEventListener('keydown', (e) => {
    if (mintModal.isOpen()) return;
    if (cpState.isOpen) {
      if (e.key === 'Escape' && sessionStarted) {
        closeColorModal();
      } else if (e.key === 'Enter' && (!e.target || (e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA'))) {
        e.preventDefault();
        closeColorModal();
      }
      return;
    }
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.code === 'Space') {
      e.preventDefault();
      togglePause();
    } else if (e.key === 'p' || e.key === 'P') {
      openColorModal(cpState.activeSlot, 'Done');
    } else if (e.key === 'f' || e.key === 'F') {
      togglePrints();
    } else if (e.key === 'c' || e.key === 'C') {
      contactScanner.cancelPending();
      painting.clear();
      fluidDrops.clear();
      paperLayerCount = 1;
      showToast('Canvas cleared');
    } else if (e.key === 'v' || e.key === 'V') {
      toggleTopView();
    }
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // Check if arriving from Pendulum Lab (or blurred setup screen) with a transferred paper sheet or palette
  const urlParams = new URLSearchParams(window.location.search);
  let incomingTransfer = null;
  if (urlParams.get('transfer') === '1') {
    try {
      incomingTransfer = await consumePaperTransfer();
      window.history.replaceState({}, '', window.location.pathname);
    } catch (err) {
      console.warn('Failed to load transferred paper:', err);
    }
  }

  if (incomingTransfer) {
    if (Array.isArray(incomingTransfer.palette) && incomingTransfer.palette.length > 0) {
      activeColorHexes = [...incomingTransfer.palette];
    }
    if (incomingTransfer.paperHex) {
      applyPaperColor(incomingTransfer.paperHex);
    }
    paperLayerCount = incomingTransfer.layerCount || 2;
    renderHudPalette();

    if (incomingTransfer.hasPaint && incomingTransfer.colorBlob) {
      const [colorImg, bumpImg] = await Promise.all([
        blobToDrawable(incomingTransfer.colorBlob),
        blobToDrawable(incomingTransfer.bumpBlob),
      ]);
      painting.importPaperLayer(colorImg, bumpImg);
      painting.flushTexture();
      if (colorImg && typeof colorImg.close === 'function') colorImg.close();
      if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
      const srcName = incomingTransfer.fromMode === 'spin' ? 'Spin Studio' : 'Pendulum Lab';
      showToast(`Paper transferred from ${srcName} (Layer ${paperLayerCount})`);
    } else {
      showToast('Drop Studio ready');
    }

    setProgress(100, 'Ready!');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
  } else {
    try {
      const saved = await loadCanvasAutosave();
      if (saved && saved.colorBlob) {
        if (Array.isArray(saved.palette) && saved.palette.length > 0) {
          activeColorHexes = [...saved.palette];
        }
        if (saved.paperHex) applyPaperColor(saved.paperHex);
        paperLayerCount = saved.layerCount || 1;
        renderHudPalette();
        const [colorImg, bumpImg] = await Promise.all([
          blobToDrawable(saved.colorBlob),
          blobToDrawable(saved.bumpBlob),
        ]);
        painting.importPaperLayer(colorImg, bumpImg);
        painting.flushTexture();
        if (colorImg && typeof colorImg.close === 'function') colorImg.close();
        if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
      }
    } catch (err) {
      console.warn('Could not restore saved canvas:', err);
    }
    setProgress(100, 'Ready!');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
  }

  // Main animation loop (per-ragdoll impact slow-mo: only the impacting model slows down!)
  const IMPACT_SLOMO_DURATION = 1.90;
  const IMPACT_SLOMO_RAMPOUT = 0.70;
  let prevTime = performance.now();
  let physicsAccum = 0;

  function applyAgentTimeDilation(agent, rawDt) {
    const prevScale = agent.timeScale ?? 1.0;
    let targetScale = 1.0;
    if ((agent.sloMoTimer || 0) > 0) {
      agent.sloMoTimer = Math.max(0, agent.sloMoTimer - rawDt);
      const slomoMin = 0.25;
      if (agent.sloMoTimer < IMPACT_SLOMO_RAMPOUT) {
        const u = 1.0 - agent.sloMoTimer / IMPACT_SLOMO_RAMPOUT;
        const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
        targetScale = THREE.MathUtils.lerp(slomoMin, 1.0, s);
      } else {
        targetScale = slomoMin;
      }
    }
    const smoothRate = targetScale < prevScale ? 14.0 : 3.4;
    let newScale = prevScale + (targetScale - prevScale) * (1.0 - Math.exp(-smoothRate * rawDt));
    if (Math.abs(1.0 - newScale) < 0.002 && targetScale >= 0.999) newScale = 1.0;
    agent.timeScale = newScale;

    if (Math.abs(newScale - prevScale) > 1e-4 && agent.ragdoll && agent.ragdoll.parts) {
      const ratio = newScale / Math.max(0.05, prevScale);
      const gScale = newScale * newScale;
      const parts = Object.values(agent.ragdoll.parts);
      for (let p = 0; p < parts.length; p++) {
        const b = parts[p]?.body;
        if (!b) continue;
        b.setGravityScale(gScale, true);
        const lv = b.linvel();
        b.setLinvel({ x: lv.x * ratio, y: lv.y * ratio, z: lv.z * ratio }, true);
        const av = b.angvel();
        b.setAngvel({ x: av.x * ratio, y: av.y * ratio, z: av.z * ratio }, true);
      }
    }
  }

  function animate(now) {
    requestAnimationFrame(animate);
    const dt = Math.min(0.05, (now - prevTime) / 1000);
    prevTime = now;

    for (let i = 0; i < activeAgents.length; i++) {
      applyAgentTimeDilation(activeAgents[i], dt);
    }

    // Continuous 1-per-second ragdoll spawner (pauses while color modal is open or AI Director is directing)
    if (sessionStarted && !paused && !cpState.isOpen && !(aiDirector && aiDirector.isRunning())) {
      dropAccumulator += dt;
      if (dropAccumulator >= DROP_INTERVAL) {
        dropAccumulator -= DROP_INTERVAL;
        try {
          spawnRagdoll();
        } catch (err) {
          console.error('[drop] spawnRagdoll error:', err);
        }
      }
    }

    // Fixed-timestep Rapier3D physics (120 Hz, max 5 substeps) — 1:1 identical to Pendulum Playground!
    physicsAccum += dt;
    let steps = 0;
    while (physicsAccum >= FIXED_DT && steps < 5) {
      for (let i = 0; i < activeAgents.length; i++) {
        const agent = activeAgents[i];
        const rag = agent.ragdoll;
        rag.capturePreviousPose();

        // Pass the floor beneath his head as visual threat during free-fall so eyes & flinch match Pendulum Playground
        let threat = null;
        if (rag.state === 'ragdoll' && !agent.hasLanded) {
          const ht = rag.parts.head.body.translation();
          _threatPos.set(ht.x, 0, ht.z);
          threat = _threatPos;
        }
        // Uses HumanoidRagdoll's exact built-in biomechanical vestibular, parachute & ligament reflexes!
        rag.preStep(FIXED_DT * (agent.timeScale ?? 1.0), threat);
      }

      world.step(eventQueue);

      // Exact Pendulum Playground collision manifold handling (solver contact point, normal & relative speed)
      eventQueue.drainCollisionEvents((h1, h2, started) => {
        if (!started) return;
        const a1 = colliderToAgent.get(h1);
        const a2 = colliderToAgent.get(h2);
        if (!a1 && !a2) return;
        if (a1 && a2 && a1 === a2) return; // Ignore self-collision

        const isExternal = true;
        const hitGround = h1 === arena.groundHandle || h2 === arena.groundHandle;

        let contactPt = null;
        let contactNorm = null;
        let relSpeed = 0;
        let bodyVel1 = null;
        let bodyVel2 = null;

        const c1 = world.getCollider(h1);
        const c2 = world.getCollider(h2);
        if (c1 && c2) {
          const b1 = c1.parent();
          const b2 = c2.parent();
          const v1 = b1 ? b1.linvel() : { x: 0, y: 0, z: 0 };
          const v2 = b2 ? b2.linvel() : { x: 0, y: 0, z: 0 };
          bodyVel1 = v1;
          bodyVel2 = v2;
          const rvx = v1.x - v2.x;
          const rvy = v1.y - v2.y;
          const rvz = v1.z - v2.z;
          relSpeed = Math.hypot(rvx, rvy, rvz);

          world.contactPair(c1, c2, (manifold, flipped) => {
            if (manifold.numSolverContacts() > 0) {
              const sp = manifold.solverContactPoint(0);
              const mn = manifold.normal();
              contactPt = { x: sp.x, y: sp.y, z: sp.z };
              const sign = flipped ? -1 : 1;
              contactNorm = { x: mn.x * sign, y: mn.y * sign, z: mn.z * sign };
              const vn = Math.abs(rvx * contactNorm.x + rvy * contactNorm.y + rvz * contactNorm.z);
              relSpeed = Math.max(relSpeed, vn);
            }
          });
        }

        if (a1) {
          if (hitGround && a1.ragdoll.state === 'ragdoll' && relSpeed > 1.2) {
            const isFirst = !a1.hasLanded;
            if (isFirst) a1.needsImpactScan = true;
            a1.hasLanded = true;
            if ((isFirst && relSpeed > 2.2) || (relSpeed > 3.4 && a1.splashCooldown <= 0)) {
              const pt = contactPt || a1.ragdoll.parts.pelvis.body.translation();
              fluidDrops.spawnImpactSplash(a1.ragdoll, pt, bodyVel1, relSpeed, a1.bodyRgb, isFirst);
              a1.splashCooldown = isFirst ? 0.24 : 0.20;
              if (isFirst) a1.sloMoTimer = IMPACT_SLOMO_DURATION;
            }
          }
          a1.ragdoll.onColliderImpact(h1, contactPt, contactNorm, relSpeed, isExternal, false, false);
        }
        if (a2) {
          if (hitGround && a2.ragdoll.state === 'ragdoll' && relSpeed > 1.2) {
            const isFirst = !a2.hasLanded;
            if (isFirst) a2.needsImpactScan = true;
            a2.hasLanded = true;
            if ((isFirst && relSpeed > 2.2) || (relSpeed > 3.4 && a2.splashCooldown <= 0)) {
              const pt = contactPt || a2.ragdoll.parts.pelvis.body.translation();
              fluidDrops.spawnImpactSplash(a2.ragdoll, pt, bodyVel2, relSpeed, a2.bodyRgb, isFirst);
              a2.splashCooldown = isFirst ? 0.24 : 0.20;
              if (isFirst) a2.sloMoTimer = IMPACT_SLOMO_DURATION;
            }
          }
          a2.ragdoll.onColliderImpact(h2, contactPt, contactNorm, relSpeed, isExternal, false, false);
        }
      });

      for (let i = 0; i < activeAgents.length; i++) {
        activeAgents[i].ragdoll.postStep(FIXED_DT * (activeAgents[i].timeScale ?? 1.0));
      }
      physicsAccum -= FIXED_DT;
      steps++;
    }

    const interpAlpha = Math.min(1, Math.max(0, physicsAccum / FIXED_DT));

    // Sync visuals, smooth 0.75s fade-in, smooth 4.0s fade-out once off the canvas, and retire aged-out ragdolls
    const FADE_IN_DURATION = 0.75;
    const FADE_OUT_DURATION = 4.0;
    const canvasHalf = PAPER_SIZE * 0.5;
    for (let i = activeAgents.length - 1; i >= 0; i--) {
      const agent = activeAgents[i];
      agent.age += dt;
      agent.ragdoll.syncToVisuals(interpAlpha);

      // Start 4s fade-out as soon as he steps off the canvas while running away
      if (agent.walkingAway && !agent.fadeOutStarted && agent.paintMaterials) {
        const pelT = agent.ragdoll.parts.pelvis.body.translation();
        if (Math.abs(pelT.x) > canvasHalf || Math.abs(pelT.z) > canvasHalf) {
          agent.fadeOutStarted = true;
          agent.fadeOutTimer = 0;
          for (let m = 0; m < agent.paintMaterials.length; m++) {
            const mat = agent.paintMaterials[m];
            mat.transparent = true;
            mat.needsUpdate = true;
          }
        }
      }

      if (agent.fadeOutStarted && agent.paintMaterials) {
        agent.fadeOutTimer += dt;
        const u = Math.min(1, agent.fadeOutTimer / FADE_OUT_DURATION);
        const alpha = 1.0 - u * u * (3 - 2 * u); // smoothstep fade-out
        for (let m = 0; m < agent.paintMaterials.length; m++) {
          agent.paintMaterials[m].opacity = alpha;
        }
        if (agent.shadowEnabled && alpha < 0.30) {
          agent.shadowEnabled = false;
          for (let m = 0; m < agent.paintMeshes.length; m++) {
            agent.paintMeshes[m].castShadow = false;
          }
        }
        if (u >= 1) {
          removeAgent(agent);
          continue;
        }
      } else if (!agent.fadeDone && agent.paintMaterials) {
        const u = Math.min(1, agent.age / FADE_IN_DURATION);
        const alpha = u * u * (3 - 2 * u); // smoothstep fade-in
        if (!agent.shadowEnabled && alpha > 0.35) {
          agent.shadowEnabled = true;
          for (let m = 0; m < agent.paintMeshes.length; m++) {
            agent.paintMeshes[m].castShadow = true;
          }
        }
        if (u >= 1) {
          for (let m = 0; m < agent.paintMaterials.length; m++) {
            const mat = agent.paintMaterials[m];
            mat.opacity = 1.0;
            mat.transparent = false;
            mat.needsUpdate = true;
          }
          agent.fadeDone = true;
        } else {
          for (let m = 0; m < agent.paintMaterials.length; m++) {
            agent.paintMaterials[m].opacity = alpha;
          }
        }
      }

      if (agent.age > MAX_LIFETIME_SEC) {
        removeAgent(agent);
      }
    }

    // Step 3D ballistic glossy paint droplets & stamp SplatterAtlas impacts on landing
    fluidDrops.update(dt);

    // Scan 3D floor-contact silhouettes, stamp footprints/handprints & mix pigments
    updateAllAgentsPainting(dt);

    if (statActiveEl) statActiveEl.textContent = String(activeAgents.length);
    painting.flushTexture();
    if (arena.isGalleryFocused?.()) {
      arena.updateGalleryCamera(dt);
    } else {
      controls.update();
    }
    if (arena.updateWarehouseOcclusion) {
      const focusAgent = activeAgents.length > 0 ? activeAgents[activeAgents.length - 1] : null;
      const focusPart = focusAgent?.ragdoll?.parts?.chest || focusAgent?.ragdoll?.parts?.pelvis;
      const ft = focusPart?.body?.translation?.();
      if (ft) _occFocus.set(ft.x, ft.y, ft.z);
      else _occFocus.set(0, 1.0, 0);
      arena.updateWarehouseOcclusion(camera.position, _occFocus);
    }
    warehouseDof.render(scene, camera, arena);
  }

  requestAnimationFrame(animate);
}

init().catch((err) => {
  console.error('Failed to initialize Ragdoll Drop Painting:', err);
  if (loaderStatusEl) {
    loaderStatusEl.classList.remove('hidden');
    loaderStatusEl.textContent = `Error: ${err.message}`;
  }
});

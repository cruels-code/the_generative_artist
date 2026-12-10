import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { HumanoidRagdoll, COLLISION_BITS, makeCollisionGroups } from './ragdoll.js';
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
const DISPLAY_SIZE = MASTER_SIZE / 2; // 1000x1000 on mobile / 1740x1740 on desktop (exact TILE_GRID=10 tiles)
const BUMP_SIZE = IS_MOBILE ? 512 : 1024;
const TILE_GRID = 10; // 10x10 dirty color tiles -> exact 348x348 master -> 174x174 display tiles!
const TILE_SIZE = MASTER_SIZE / TILE_GRID; // 348
const DISPLAY_TILE_SIZE = DISPLAY_SIZE / TILE_GRID; // 174
const BUMP_TILE_GRID = 8; // 8x8 dirty bump tiles -> exact 128x128 bump tiles!
const BUMP_TILE_SIZE = BUMP_SIZE / BUMP_TILE_GRID; // 128
const WET_GRID_SIZE = 360;
const PAPER_HALF = PAPER_SIZE * 0.5;
const STAGE_TOP_Y = 0.46;        // Raised 46 cm thin rotating stage (shin/knee height above studio floor)
const STAGE_THICKNESS = 0.075;   // Sleek 7.5 cm stage deck slab (y = 0.385 .. 0.460)
const STAGE_BEZEL = 0.09;        // Crisp 9 cm dark steel edge bezel around the 18m x 18m paper
const STAGE_HALF = PAPER_HALF + STAGE_BEZEL; // 9.09 m
const MAX_DROPS = 900;
const MAX_WET_STREAMS = 180;
const CONTACT_RT_SIZE = 160;
const CONTACT_HALF_SPAN = 1.45;
const CONTACT_SLICE_HEIGHT = 0.24;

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
    hexNum: (rgb.r << 16) | (rgb.g << 8) | rgb.b,
    rgb: [rgb.r, rgb.g, rgb.b],
  };
}

const loaderEl = document.getElementById('loader');
const loaderBarEl = document.getElementById('loader-bar-fill');
const loaderStatusEl = document.getElementById('loader-status');
const statDroppedEl = document.getElementById('stat-dropped');
const statPhaseEl = document.getElementById('stat-phase');
const toastEl = document.getElementById('toast');

function setProgress(pct, msg) {
  if (loaderBarEl) loaderBarEl.style.width = `${Math.min(100, Math.max(5, pct))}%`;
  if (loaderStatusEl && msg) loaderStatusEl.textContent = msg;
}

let toastTimer = null;
function showToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
}

// Fast LUT subtractive pigment mixer (Blue+Yellow->Green, Red+Yellow->Orange, Red+Blue->Violet)
const PIGMENT_LOG_LUT = new Float32Array(256);
const PIGMENT_NORM_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const n = Math.max(0.035, i / 255);
  PIGMENT_NORM_LUT[i] = n;
  PIGMENT_LOG_LUT[i] = Math.log(n);
}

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

function createPaperToothNoise(size = 256) {
  const table = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let h1 = Math.imul(x, 374761393) + Math.imul(y, 668265263);
      h1 = Math.imul(h1 ^ (h1 >>> 13), 1274126177) >>> 0;
      const fine = ((h1 ^ (h1 >>> 16)) >>> 0) / 4294967295;
      const x2 = x >> 2;
      const y2 = y >> 2;
      let h2 = Math.imul(x2, 2246822519) + Math.imul(y2, 3266489917);
      h2 = Math.imul(h2 ^ (h2 >>> 13), 668265263) >>> 0;
      const coarse = ((h2 ^ (h2 >>> 16)) >>> 0) / 4294967295;
      const weave = 0.5 + 0.5 * Math.sin(x * 0.85) * Math.sin(y * 0.85);
      table[y * size + x] = fine * 0.45 + coarse * 0.35 + weave * 0.20;
    }
  }
  return { table, size };
}

// =========================================================================
// SHARED PAINT TIN GEOMETRY & SLOSH VISUALS (1:1 WITH PENDULUM LAB)
// =========================================================================
const TIN_RADIUS = 0.105;
const TIN_HEIGHT = 0.23;
const TIN_HANDLE_RADIUS = TIN_RADIUS * 1.18;

const TIN_HULL_VERTS = (() => {
  const segs = 16;
  const r = 0.111;
  const hh = 0.121;
  const pts = new Float32Array(segs * 2 * 3);
  let k = 0;
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const cx = Math.cos(a) * r;
    const cz = Math.sin(a) * r;
    pts[k++] = cx; pts[k++] = -hh; pts[k++] = cz;
    pts[k++] = cx; pts[k++] = hh; pts[k++] = cz;
  }
  return pts;
})();

const TIN_GEOS = (() => {
  const lugGeo = new THREE.CylinderGeometry(0.011, 0.011, 0.016, 10);
  lugGeo.rotateZ(Math.PI / 2);
  const bottomGeo = new THREE.CircleGeometry(TIN_RADIUS * 0.98, 24);
  bottomGeo.rotateX(Math.PI / 2);
  const surfGeo = new THREE.CircleGeometry(TIN_RADIUS * 0.92, 24);
  surfGeo.rotateX(-Math.PI / 2);
  return {
    body: new THREE.CylinderGeometry(TIN_RADIUS, TIN_RADIUS * 0.98, TIN_HEIGHT, 24, 1, true),
    innerWall: new THREE.CylinderGeometry(TIN_RADIUS * 0.94, TIN_RADIUS * 0.92, TIN_HEIGHT * 0.98, 24, 1, true),
    bottom: bottomGeo,
    band: new THREE.CylinderGeometry(TIN_RADIUS + 0.002, TIN_RADIUS + 0.002, TIN_HEIGHT * 0.56, 24, 1, true),
    rim: new THREE.TorusGeometry(TIN_RADIUS * 0.97, 0.009, 10, 24),
    liquidCol: new THREE.CylinderGeometry(TIN_RADIUS * 0.915, TIN_RADIUS * 0.905, 1.0, 20, 1, true),
    liquidSurf: surfGeo,
    dripShort: new THREE.CapsuleGeometry(0.008, 0.035, 4, 8),
    dripLong: new THREE.CapsuleGeometry(0.008, 0.063, 4, 8),
    lug: lugGeo,
    handle: new THREE.TorusGeometry(TIN_HANDLE_RADIUS, 0.0048, 8, 28, Math.PI),
  };
})();

function updateTinLiquidVisual(group, fillLevel, sloshX, sloshZ) {
  const ud = group?.userData;
  if (!ud || !ud.liquidSurfPivot || !ud.liquidCol) return;
  const vol = THREE.MathUtils.clamp(fillLevel, 0, 1);
  if (vol < 0.015) {
    ud.liquidSurfPivot.visible = false;
    ud.liquidCol.visible = false;
    return;
  }
  ud.liquidSurfPivot.visible = true;
  ud.liquidCol.visible = true;
  const usableH = TIN_HEIGHT * 0.86;
  const bottomY = -TIN_HEIGHT * 0.485;
  const colH = Math.max(0.008, vol * usableH);
  const surfY = bottomY + colH;
  const maxTilt = Math.min(0.46, Math.max(0.14, ((TIN_HEIGHT * 0.49 - surfY) / (TIN_RADIUS * 0.92)) + 0.24));
  ud.liquidCol.scale.set(1, colH, 1);
  ud.liquidCol.position.y = bottomY + colH * 0.5;
  ud.liquidSurfPivot.position.y = surfY;
  ud.liquidSurfPivot.rotation.set(
    THREE.MathUtils.clamp(sloshX, -maxTilt, maxTilt),
    0,
    THREE.MathUtils.clamp(sloshZ, -maxTilt, maxTilt)
  );
}

function buildPaintCanMesh(colorSpec) {
  const group = new THREE.Group();
  const radius = TIN_RADIUS;
  const height = TIN_HEIGHT;

  const tinMat = new THREE.MeshStandardMaterial({ color: 0xd0d5dc, roughness: 0.28, metalness: 0.86 });
  const innerTinMat = new THREE.MeshStandardMaterial({ color: 0x7b828b, roughness: 0.42, metalness: 0.72, side: THREE.BackSide });
  const bottomMat = new THREE.MeshStandardMaterial({ color: 0xb5bcc4, roughness: 0.35, metalness: 0.80, side: THREE.DoubleSide });
  const labelMat = new THREE.MeshStandardMaterial({ color: colorSpec.hexNum, roughness: 0.38, metalness: 0.08 });
  const fluidMat = new THREE.MeshPhysicalMaterial({
    color: colorSpec.hexNum,
    roughness: 0.26,
    metalness: 0.0,
    clearcoat: 0.48,
    clearcoatRoughness: 0.22,
    envMapIntensity: 0.65,
    side: THREE.DoubleSide,
  });

  const body = new THREE.Mesh(TIN_GEOS.body, tinMat);
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);
  group.add(new THREE.Mesh(TIN_GEOS.innerWall, innerTinMat));

  const bottom = new THREE.Mesh(TIN_GEOS.bottom, bottomMat);
  bottom.position.y = -height * 0.495;
  group.add(bottom);
  group.add(new THREE.Mesh(TIN_GEOS.band, labelMat));

  const rim = new THREE.Mesh(TIN_GEOS.rim, tinMat);
  rim.rotation.x = Math.PI / 2;
  rim.position.y = height * 0.5;
  group.add(rim);

  const liquidCol = new THREE.Mesh(TIN_GEOS.liquidCol, fluidMat);
  group.add(liquidCol);

  const liquidSurfPivot = new THREE.Group();
  liquidSurfPivot.add(new THREE.Mesh(TIN_GEOS.liquidSurf, fluidMat));
  group.add(liquidSurfPivot);

  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + 0.4;
    const isLong = (i % 2) === 1;
    const dripLen = isLong ? 0.063 : 0.035;
    const drip = new THREE.Mesh(isLong ? TIN_GEOS.dripLong : TIN_GEOS.dripShort, fluidMat);
    drip.position.set(Math.cos(a) * (radius + 0.003), height * 0.5 - dripLen * 0.55, Math.sin(a) * (radius + 0.003));
    group.add(drip);
  }

  for (const sx of [-1, 1]) {
    const lug = new THREE.Mesh(TIN_GEOS.lug, tinMat);
    lug.position.set(sx * (radius + 0.004), height * 0.40, 0);
    group.add(lug);
  }

  const handle = new THREE.Mesh(TIN_GEOS.handle, tinMat);
  handle.position.y = height * 0.40;
  handle.rotation.x = 0.04;
  group.add(handle);

  group.userData.handle = handle;
  group.userData.liquidCol = liquidCol;
  group.userData.liquidSurfPivot = liquidSurfPivot;
  group.userData.handleGripY = height * 0.40 + TIN_HANDLE_RADIUS;
  group.userData.materials = [tinMat, innerTinMat, bottomMat, labelMat, fluidMat];
  updateTinLiquidVisual(group, 1.0, 0, 0);
  return group;
}

// =========================================================================
// THIN RAISED ROTATING SQUARE STAGE + KINEMATIC RAPIER3D EDGE COLLIDER
// =========================================================================
function buildThinRotatingStage(RAPIER, world, scene, turntableGroup) {
  const deckW = STAGE_HALF * 2;
  const deckCenterY = STAGE_TOP_Y - STAGE_THICKNESS * 0.5;

  // Sleek dark architectural steel stage slab (brighter satin gunmetal edges catch rim light cleanly!)
  const edgeMat = new THREE.MeshStandardMaterial({
    color: 0x454b54,
    roughness: 0.34,
    metalness: 0.68,
  });
  const topMat = new THREE.MeshStandardMaterial({
    color: 0x24272d,
    roughness: 0.52,
    metalness: 0.35,
  });
  const bottomMat = new THREE.MeshStandardMaterial({
    color: 0x181a1f,
    roughness: 0.65,
    metalness: 0.25,
  });

  const deckGeo = new THREE.BoxGeometry(deckW, STAGE_THICKNESS, deckW);
  const deckMesh = new THREE.Mesh(deckGeo, [edgeMat, edgeMat, topMat, bottomMat, edgeMat, edgeMat]);
  deckMesh.position.y = deckCenterY;
  deckMesh.castShadow = true;
  deckMesh.receiveShadow = true;
  turntableGroup.add(deckMesh);

  // Recessed narrow central drive pedestal beneath the thin floating stage (stationary on studio floor)
  const pedH = STAGE_TOP_Y - STAGE_THICKNESS;
  const pedMat = new THREE.MeshStandardMaterial({
    color: 0x2b2f37,
    roughness: 0.44,
    metalness: 0.58,
  });
  const pedMesh = new THREE.Mesh(new THREE.CylinderGeometry(1.32, 1.52, pedH, 48), pedMat);
  pedMesh.position.y = pedH * 0.5;
  pedMesh.castShadow = true;
  pedMesh.receiveShadow = true;
  scene.add(pedMesh);

  // Real kinematic position-based Rapier3D stage slab so rotating edges physically strike & sweep anyone off-stage!
  const stageBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.kinematicPositionBased()
      .setTranslation(0, deckCenterY, 0)
      .setRotation({ x: 0, y: 0, z: 0, w: 1 })
  );
  const stageCol = world.createCollider(
    RAPIER.ColliderDesc.cuboid(STAGE_HALF, STAGE_THICKNESS * 0.5, STAGE_HALF)
      .setFriction(0.72)
      .setRestitution(0.14)
      .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
      .setCollisionGroups(makeCollisionGroups(COLLISION_BITS.world, 0xffff)),
    stageBody
  );

  // Fixed collider for the recessed central pedestal column under the stage
  const pedBody = world.createRigidBody(
    RAPIER.RigidBodyDesc.fixed().setTranslation(0, pedH * 0.5, 0)
  );
  world.createCollider(
    RAPIER.ColliderDesc.cylinder(pedH * 0.5, 1.46)
      .setFriction(0.60)
      .setRestitution(0.10)
      .setCollisionGroups(makeCollisionGroups(COLLISION_BITS.world, 0xffff)),
    pedBody
  );

  return { stageBody, stageColHandle: stageCol.handle };
}

// =========================================================================
// ASYNC WEBGL2 PBO 3D BODY FLOOR-CONTACT SCANNER (ZERO GPU STALL!)
// =========================================================================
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
        console.warn('[spin] PBO setup failed, falling back to readRenderTargetPixels:', err);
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
      if (status === gl.TIMEOUT_EXPIRED) return null;
      gl.deleteSync(job.sync);
      this.pendingJob = null;
      if (status === gl.WAIT_FAILED || job.meta.cancelled) return null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.pbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.pixelBuf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      return { pixels: this.pixelBuf, meta: job.meta };
    } catch (err) {
      console.warn('[spin] PBO poll fallback:', err);
      this.pendingJob = null;
      this.usePbo = false;
      try { gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); } catch (_) {}
      return null;
    }
  }

  beginScanRagdoll(ragdollModel, wx, wz, meta) {
    const renderer = this.renderer;
    const scene = this.scene;

    this.camera.position.set(wx, STAGE_TOP_Y - 0.08, wz);
    this.camera.lookAt(wx, STAGE_TOP_Y + 1.0, wz);
    this.camera.updateMatrixWorld(true);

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
          renderer.readRenderTargetPixels(this.rt, 0, 0, CONTACT_RT_SIZE, CONTACT_RT_SIZE, this.pixelBuf);
          immediateResult = { pixels: this.pixelBuf, meta };
        }
      } else {
        renderer.readRenderTargetPixels(this.rt, 0, 0, CONTACT_RT_SIZE, CONTACT_RT_SIZE, this.pixelBuf);
        immediateResult = { pixels: this.pixelBuf, meta };
      }
    } catch (err) {
      console.warn('[spin] contact scan fallback:', err);
      this.usePbo = false;
      this.pendingJob = null;
    } finally {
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

// =========================================================================
// ROTATING 3480x3480 SPIN PAINTING CANVAS + CENTRIFUGAL FLUID STREAMS
// =========================================================================
class SpinPaintingCanvas {
  constructor(paperTextureCanvas, renderer, scene) {
    this.paperTextureCanvas = paperTextureCanvas;
    this.renderer = renderer;
    this.scene = scene;
    this.tooth = createPaperToothNoise(256);
    this.splatterAtlas = new SplatterAtlas();

    this.colorCanvas = document.createElement('canvas');
    this.colorCanvas.width = MASTER_SIZE;
    this.colorCanvas.height = MASTER_SIZE;
    this.colorCtx = this.colorCanvas.getContext('2d');

    // Half-resolution 1740x1740 display canvas backing the live 3D WebGL texture (4x lighter VRAM & GPU uploads!)
    this.displayCanvas = document.createElement('canvas');
    this.displayCanvas.width = DISPLAY_SIZE;
    this.displayCanvas.height = DISPLAY_SIZE;
    this.displayCtx = this.displayCanvas.getContext('2d');

    this.bumpCanvas = document.createElement('canvas');
    this.bumpCanvas.width = BUMP_SIZE;
    this.bumpCanvas.height = BUMP_SIZE;
    this.bumpCtx = this.bumpCanvas.getContext('2d');

    // Offscreen reusable contact-scan stamp buffers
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

    // Pre-allocated fixed-size half-res tile scratch canvases (NEVER resized -> zero GPU backing-store churn!)
    this._tileCanvas = document.createElement('canvas');
    this._tileCanvas.width = DISPLAY_TILE_SIZE;
    this._tileCanvas.height = DISPLAY_TILE_SIZE;
    this._tileCtx = this._tileCanvas.getContext('2d');

    this._bumpTileCanvas = document.createElement('canvas');
    this._bumpTileCanvas.width = BUMP_TILE_SIZE;
    this._bumpTileCanvas.height = BUMP_TILE_SIZE;
    this._bumpTileCtx = this._bumpTileCanvas.getContext('2d');

    this._dirtyTiles = new Uint8Array(TILE_GRID * TILE_GRID);
    this._dirtyBumpTiles = new Uint8Array(BUMP_TILE_GRID * BUMP_TILE_GRID);
    this._lastFlushMs = 0;

    // 360x360 paper-local wet pigment grid (5 cm cells, rotates with paper!)
    const cellCount = WET_GRID_SIZE * WET_GRID_SIZE;
    this.wetR = new Float32Array(cellCount);
    this.wetG = new Float32Array(cellCount);
    this.wetB = new Float32Array(cellCount);
    this.wetAmt = new Float32Array(cellCount);

    // Active viscous wet fluid beads/ribbons spreading radially outward under centrifugal force!
    this.wetStreams = [];

    this.texture = new THREE.CanvasTexture(this.displayCanvas);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    this.texture.generateMipmaps = false;
    this.texture.minFilter = THREE.LinearFilter;
    this.texture.magFilter = THREE.LinearFilter;

    this.bumpTexture = new THREE.CanvasTexture(this.bumpCanvas);
    this.bumpTexture.generateMipmaps = false;
    this.bumpTexture.minFilter = THREE.LinearFilter;
    this.bumpTexture.magFilter = THREE.LinearFilter;

    this._texInitialized = false;
    this._dirtyMinX = MASTER_SIZE;
    this._dirtyMinY = MASTER_SIZE;
    this._dirtyMaxX = 0;
    this._dirtyMaxY = 0;
    this.dirty = false;
    this.paperHex = '#faf6ee';

    this._paintViscosity = 1.2e-5 * Math.pow(16, 0.38); // Real kinematic viscosity nu (m^2/s)
    this.clear();
  }

  setPaintViscosity(nu) {
    this._paintViscosity = THREE.MathUtils.clamp(nu, 5.0e-6, 1.0e-3);
  }

  setPaperColor(hex) {
    this.paperHex = hex;
  }

  worldToLocal(wx, wz, spinAngle) {
    const c = Math.cos(spinAngle);
    const s = Math.sin(spinAngle);
    return {
      lx: wx * c - wz * s,
      lz: wx * s + wz * c,
    };
  }

  localToWorld(lx, lz, spinAngle) {
    const c = Math.cos(spinAngle);
    const s = Math.sin(spinAngle);
    return {
      wx: lx * c + lz * s,
      wz: -lx * s + lz * c,
    };
  }

  localToUV(lx, lz) {
    const u = lx / PAPER_SIZE + 0.5;
    const v = lz / PAPER_SIZE + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) return null;
    return { u, v };
  }

  _markDirty(cx, cy, padPx) {
    const tx0 = Math.max(0, Math.floor((cx - padPx) / TILE_SIZE));
    const ty0 = Math.max(0, Math.floor((cy - padPx) / TILE_SIZE));
    const tx1 = Math.min(TILE_GRID - 1, Math.floor((cx + padPx) / TILE_SIZE));
    const ty1 = Math.min(TILE_GRID - 1, Math.floor((cy + padPx) / TILE_SIZE));
    for (let ty = ty0; ty <= ty1; ty++) {
      const row = ty * TILE_GRID;
      for (let tx = tx0; tx <= tx1; tx++) {
        this._dirtyTiles[row + tx] = 1;
      }
    }
    const bScale = BUMP_SIZE / MASTER_SIZE;
    const btx0 = Math.max(0, Math.floor(((cx - padPx) * bScale) / BUMP_TILE_SIZE));
    const bty0 = Math.max(0, Math.floor(((cy - padPx) * bScale) / BUMP_TILE_SIZE));
    const btx1 = Math.min(BUMP_TILE_GRID - 1, Math.floor(((cx + padPx) * bScale) / BUMP_TILE_SIZE));
    const bty1 = Math.min(BUMP_TILE_GRID - 1, Math.floor(((cy + padPx) * bScale) / BUMP_TILE_SIZE));
    for (let ty = bty0; ty <= bty1; ty++) {
      const row = ty * BUMP_TILE_GRID;
      for (let tx = btx0; tx <= btx1; tx++) {
        this._dirtyBumpTiles[row + tx] = 1;
      }
    }
    this.dirty = true;
  }

  clear() {
    this.colorCtx.clearRect(0, 0, MASTER_SIZE, MASTER_SIZE);
    this.displayCtx.clearRect(0, 0, DISPLAY_SIZE, DISPLAY_SIZE);
    this.bumpCtx.fillStyle = '#000000';
    this.bumpCtx.fillRect(0, 0, BUMP_SIZE, BUMP_SIZE);
    this.wetR.fill(250);
    this.wetG.fill(246);
    this.wetB.fill(238);
    this.wetAmt.fill(0);
    this.wetStreams.length = 0;

    this._dirtyTiles.fill(1);
    this._dirtyBumpTiles.fill(1);
    this._texInitialized = false;
    this.dirty = true;
  }

  importPaperLayer(colorDrawable, bumpDrawable = null) {
    if (colorDrawable) {
      this.colorCtx.clearRect(0, 0, MASTER_SIZE, MASTER_SIZE);
      this.colorCtx.drawImage(colorDrawable, 0, 0, MASTER_SIZE, MASTER_SIZE);
      this.displayCtx.clearRect(0, 0, DISPLAY_SIZE, DISPLAY_SIZE);
      this.displayCtx.drawImage(this.colorCanvas, 0, 0, DISPLAY_SIZE, DISPLAY_SIZE);
      this._dirtyTiles.fill(1);
      this._dirtyBumpTiles.fill(1);
      this._texInitialized = false;
      this.dirty = true;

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

  async exportTransferBlobs() {
    return {
      colorBlob: canvasToTransferData(this.colorCanvas),
      bumpBlob: canvasToTransferData(this.bumpCanvas),
    };
  }

  sampleWetLocal(lx, lz) {
    const u = lx / PAPER_SIZE + 0.5;
    const v = lz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));
    const idx = gz * WET_GRID_SIZE + gx;
    const amt = this.wetAmt[idx];
    if (amt < 0.04) return null;
    return { amt, r: this.wetR[idx], g: this.wetG[idx], b: this.wetB[idx] };
  }

  /**
   * Zero-allocation floor wetness lookup (0..1) at world (wx, wz) rotated into the spinning paper!
   */
  getFloorWetnessWorld(wx, wz, spinAngle) {
    const c = Math.cos(spinAngle);
    const s = Math.sin(spinAngle);
    const lx = wx * c - wz * s;
    const lz = wx * s + wz * c;
    const u = lx / PAPER_SIZE + 0.5;
    const v = lz / PAPER_SIZE + 0.5;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
    const gx = Math.min(WET_GRID_SIZE - 1, Math.floor(u * WET_GRID_SIZE));
    const gz = Math.min(WET_GRID_SIZE - 1, Math.floor(v * WET_GRID_SIZE));
    return this.wetAmt[gz * WET_GRID_SIZE + gx];
  }

  /**
   * Stamps an anatomical bare-foot print rotated precisely into the spinning paper's frame!
   */
  stampFootprintWorld(wx, wz, fwdX, fwdZ, isLeft, load, r, g, b, spinAngle) {
    const loc = this.worldToLocal(wx, wz, spinAngle);
    const uv = this.localToUV(loc.lx, loc.lz);
    if (!uv) return;

    const locFwd = this.worldToLocal(fwdX, fwdZ, spinAngle);
    const localYaw = Math.atan2(locFwd.lx, locFwd.lz);

    const clampedLoad = THREE.MathUtils.clamp(load, 0.05, 1.0);
    const existing = this.sampleWetLocal(loc.lx, loc.lz);
    let outR = r, outG = g, outB = b;
    if (existing && existing.amt > 0.06) {
      const m = mixPigments(r, g, b, existing.r, existing.g, existing.b, Math.min(0.45, existing.amt * 0.42));
      outR = m.r; outG = m.g; outB = m.b;
    }
    this.depositWetLocal(loc.lx, loc.lz, outR, outG, outB, clampedLoad * 0.16);

    const mirror = isLeft ? 1 : -1;
    const sc = this.footStampCanvas;
    const sctx = this.footStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 22.0;
    const dryness = 1.0 - clampedLoad;

    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.52);
    sctx.fillStyle = `rgb(${outR}, ${outG}, ${outB})`;
    sctx.beginPath();
    sctx.moveTo(0.05 * mirror * u, -3.95 * u);
    sctx.bezierCurveTo(-1.15 * mirror * u, -3.95 * u, -1.42 * mirror * u, -2.55 * u, -1.22 * mirror * u, -1.10 * u);
    sctx.bezierCurveTo(-1.12 * mirror * u, 0.10 * u, -1.62 * mirror * u, 1.25 * u, -1.50 * mirror * u, 2.15 * u);
    sctx.bezierCurveTo(-1.35 * mirror * u, 2.85 * u, 0.45 * mirror * u, 3.10 * u, 1.35 * mirror * u, 2.65 * u);
    sctx.bezierCurveTo(1.82 * mirror * u, 2.25 * u, 1.62 * mirror * u, 1.15 * u, 0.82 * mirror * u, 0.42 * u);
    sctx.bezierCurveTo(0.28 * mirror * u, -0.15 * u, 0.38 * mirror * u, -1.35 * u, 0.92 * mirror * u, -2.15 * u);
    sctx.bezierCurveTo(1.22 * mirror * u, -2.85 * u, 0.98 * mirror * u, -3.95 * u, 0.05 * mirror * u, -3.95 * u);
    sctx.closePath();
    const toes = [
      [1.18, 3.65, 0.56, 0.72, -0.12],
      [0.36, 3.85, 0.35, 0.52, -0.05],
      [-0.26, 3.68, 0.31, 0.45, 0.04],
      [-0.82, 3.36, 0.27, 0.38, 0.14],
      [-1.32, 2.92, 0.24, 0.32, 0.26],
    ];
    for (let ti = 0; ti < toes.length; ti++) {
      const [tx, ty, trx, tryy, trot] = toes[ti];
      const px = tx * mirror * u;
      const py = ty * u;
      sctx.moveTo(px + trx * u, py);
      sctx.ellipse(px, py, trx * u, tryy * u, trot * mirror, 0, Math.PI * 2);
    }
    sctx.fill('nonzero');

    // Organic canvas-tooth dry grain
    sctx.globalCompositeOperation = 'destination-out';
    const dryCount = Math.floor(20 + dryness * 110);
    for (let k = 0; k < dryCount; k++) {
      const gx = (Math.random() - 0.5) * 3.8 * u;
      const gy = (Math.random() - 0.5) * 8.6 * u;
      const gr = (0.06 + Math.random() * (0.14 + dryness * 0.14)) * u;
      sctx.fillStyle = `rgba(0, 0, 0, ${(0.22 + Math.random() * (0.38 + dryness * 0.32)).toFixed(2)})`;
      sctx.beginPath();
      sctx.ellipse(gx, gy, gr * 1.4, gr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const s = pxPerM * 0.042;
    const drawScale = s / u;
    const drawW = sw * drawScale;
    const drawH = sh * drawScale;
    const finalAlpha = THREE.MathUtils.clamp(Math.pow(clampedLoad, 1.15) * 0.68, 0.05, 0.68);

    this.colorCtx.save();
    this.colorCtx.translate(cx, cy);
    this.colorCtx.rotate(-localYaw);
    this.colorCtx.globalAlpha = finalAlpha;
    this.colorCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.52, drawW, drawH);
    this.colorCtx.restore();

    const bScale = BUMP_SIZE / MASTER_SIZE;
    this.bumpCtx.save();
    this.bumpCtx.translate(cx * bScale, cy * bScale);
    this.bumpCtx.rotate(-localYaw);
    this.bumpCtx.globalAlpha = THREE.MathUtils.clamp(finalAlpha * 0.72, 0.02, 0.48);
    this.bumpCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.52, drawW * bScale, drawH * bScale);
    this.bumpCtx.restore();

    this._markDirty(cx, cy, s * 5.2 + 12);
  }

  /**
   * Stamps an anatomical bare-hand print onto the rotating paper when pushing himself up!
   */
  stampHandprintWorld(wx, wz, fwdX, fwdZ, isLeft, load, r, g, b, spinAngle) {
    const loc = this.worldToLocal(wx, wz, spinAngle);
    const uv = this.localToUV(loc.lx, loc.lz);
    if (!uv) return;

    const locFwd = this.worldToLocal(fwdX, fwdZ, spinAngle);
    const localYaw = Math.atan2(locFwd.lx, locFwd.lz);

    const clampedLoad = THREE.MathUtils.clamp(load, 0.06, 1.0);
    const mirror = isLeft ? 1 : -1;
    const sc = this.handStampCanvas;
    const sctx = this.handStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 26.0;

    const traceFinger = (ctx, x0, y0, len, rb, rt, ang) => {
      ctx.save();
      ctx.translate(x0, y0);
      ctx.rotate(ang);
      ctx.beginPath();
      ctx.moveTo(-rb, 0);
      ctx.quadraticCurveTo(-rb * 0.92, len * 0.55, -rt, len - rt);
      ctx.arc(0, len - rt, rt, Math.PI, 0, true);
      ctx.quadraticCurveTo(rb * 0.92, len * 0.55, rb, 0);
      ctx.arc(0, 0, rb, 0, Math.PI, true);
      ctx.closePath();
      ctx.fill();
      ctx.restore();
    };

    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.56);
    sctx.fillStyle = `rgb(${r}, ${g}, ${b})`;
    sctx.beginPath();
    sctx.moveTo(-0.25 * mirror * u, -2.55 * u);
    sctx.bezierCurveTo(-1.35 * mirror * u, -2.55 * u, -1.78 * mirror * u, -1.55 * u, -1.66 * mirror * u, -0.25 * u);
    sctx.bezierCurveTo(-1.58 * mirror * u, 0.75 * u, -1.10 * mirror * u, 1.25 * u, 0.05 * mirror * u, 1.32 * u);
    sctx.bezierCurveTo(1.05 * mirror * u, 1.35 * u, 1.56 * mirror * u, 0.88 * u, 1.54 * mirror * u, 0.15 * u);
    sctx.bezierCurveTo(1.88 * mirror * u, -0.58 * u, 1.82 * mirror * u, -1.78 * u, 0.92 * mirror * u, -2.38 * u);
    sctx.bezierCurveTo(0.48 * mirror * u, -2.62 * u, 0.05 * mirror * u, -2.55 * u, -0.25 * mirror * u, -2.55 * u);
    sctx.closePath();
    sctx.fill();

    const fSpecs = [
      [1.50, -0.42, 2.05, 0.36, 0.30, -0.78],
      [1.00, 1.15, 2.55, 0.30, 0.24, -0.15],
      [0.16, 1.28, 2.88, 0.31, 0.25, -0.02],
      [-0.66, 1.12, 2.58, 0.29, 0.23, 0.11],
      [-1.36, 0.72, 1.98, 0.26, 0.20, 0.27],
    ];
    for (let fi = 0; fi < fSpecs.length; fi++) {
      const [fx, fy, flen, rb, rt, fang] = fSpecs[fi];
      traceFinger(sctx, fx * mirror * u, fy * u, flen * u, rb * u, rt * u, fang * mirror);
    }

    sctx.globalCompositeOperation = 'destination-out';
    const hollow = sctx.createRadialGradient(-0.08 * mirror * u, -0.45 * u, 0.08 * u, -0.08 * mirror * u, -0.45 * u, 0.95 * u);
    hollow.addColorStop(0.0, 'rgba(0,0,0,0.88)');
    hollow.addColorStop(0.55, 'rgba(0,0,0,0.45)');
    hollow.addColorStop(1.0, 'rgba(0,0,0,0.0)');
    sctx.fillStyle = hollow;
    sctx.beginPath();
    sctx.ellipse(-0.08 * mirror * u, -0.45 * u, 0.92 * u, 1.05 * u, 0.15 * mirror, 0, Math.PI * 2);
    sctx.fill();
    sctx.restore();

    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const s = pxPerM * 0.031;
    const drawScale = s / u;
    const drawW = sw * drawScale;
    const drawH = sh * drawScale;
    const finalAlpha = THREE.MathUtils.clamp(Math.pow(clampedLoad, 1.15) * 0.65, 0.05, 0.65);

    this.colorCtx.save();
    this.colorCtx.translate(cx, cy);
    this.colorCtx.rotate(-localYaw);
    this.colorCtx.globalAlpha = finalAlpha;
    this.colorCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.56, drawW, drawH);
    this.colorCtx.restore();

    const bScale = BUMP_SIZE / MASTER_SIZE;
    this.bumpCtx.save();
    this.bumpCtx.translate(cx * bScale, cy * bScale);
    this.bumpCtx.rotate(-localYaw);
    this.bumpCtx.globalAlpha = THREE.MathUtils.clamp(finalAlpha * 0.68, 0.02, 0.45);
    this.bumpCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.56, drawW * bScale, drawH * bScale);
    this.bumpCtx.restore();

    this._markDirty(cx, cy, s * 5.4 + 12);
  }

  depositWetLocal(lx, lz, r, g, b, amount) {
    const u = lx / PAPER_SIZE + 0.5;
    const v = lz / PAPER_SIZE + 0.5;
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
   * Seeds an inertial-frame viscous paint parcel at world `(wx, wz)` with real world velocity `(vx, vz)`
   * and real film thickness `h` (meters). Zero fictitious-force shortcuts: centrifugal & Coriolis arcs
   * emerge naturally as the inertial parcel integrates under thin-film viscous shear against the spinning paper!
   */
  spawnCentrifugalStream(wx, wz, vx, vz, spinAngle, r, g, b, vol = 0.85, baseWidthPx = 14.0, kind = null) {
    const loc0 = this.worldToLocal(wx, wz, spinAngle);
    let slx = loc0.lx;
    let slz = loc0.lz;
    if (Math.abs(slx) > PAPER_HALF || Math.abs(slz) > PAPER_HALF) return;
    if (this.wetStreams.length >= MAX_WET_STREAMS) {
      this.wetStreams.shift();
    }
    let swx = wx;
    let swz = wz;
    if (slx * slx + slz * slz < 0.006) {
      const a = Math.random() * Math.PI * 2;
      const off = 0.06 + Math.random() * 0.14;
      swx += Math.cos(a) * off;
      swz += Math.sin(a) * off;
      const locAdj = this.worldToLocal(swx, swz, spinAngle);
      slx = locAdj.lx;
      slz = locAdj.lz;
    }

    let resolvedKind = kind;
    if (!resolvedKind) {
      if (baseWidthPx >= 24) resolvedKind = 'band';
      else if (baseWidthPx <= 6.2) resolvedKind = 'filament';
      else resolvedKind = 'tendril';
    }

    const isBand = resolvedKind === 'band';
    const isFilament = resolvedKind === 'filament';

    let strands = null;
    if (isBand) {
      const nStrands = 3 + Math.floor(Math.random() * 3);
      strands = [];
      for (let k = 0; k < nStrands; k++) {
        const u = nStrands > 1 ? (k / (nStrands - 1) - 0.5) : 0;
        const edgeFactor = Math.abs(u) * 2.0;
        strands.push({
          offsetFrac: u + (Math.random() - 0.5) * 0.16,
          widthFrac: THREE.MathUtils.clamp((0.36 - edgeFactor * 0.14) * (0.7 + Math.random() * 0.65), 0.12, 0.52),
          cutoffVol: 0.04 + edgeFactor * (0.18 + Math.random() * 0.36) + Math.random() * 0.10,
          phase: Math.random() * Math.PI * 2,
          r, g, b,
          marbles: edgeFactor > 0.35 || Math.random() < 0.30,
          prevOff: 0,
          prevHalfW: 0,
        });
      }
    }

    // Real physical paint film thickness h0 (meters: 1.6mm thin filament .. 3.8mm thick band)
    const h0 = isBand
      ? (0.0029 + Math.random() * 0.0010)
      : isFilament
        ? (0.0017 + Math.random() * 0.0008)
        : (0.0022 + Math.random() * 0.0010);

    const initVol = THREE.MathUtils.clamp(vol, 0.20, 1.65);
    this.wetStreams.push({
      kind: resolvedKind,
      wx: swx,
      wz: swz,
      vx,
      vz,
      lastDrawLx: slx,
      lastDrawLz: slz,
      r,
      g,
      b,
      vol: initVol,
      initVol,
      h0,
      widthPx: baseWidthPx,
      pulsePhase: Math.random() * Math.PI * 2,
      pulseFreq: 3.5 + Math.random() * 6.5,
      canSplit: isBand || (resolvedKind === 'tendril' && Math.random() < 0.38),
      strands,
      travelDist: 0,
      age: 0,
      hasPrevFrame: false,
      prevNx: 0,
      prevNy: 0,
      prevHalfW: 0,
    });
  }

  /**
   * First-principles inertial-frame thin-film viscous fluid integrator (240 Hz substeps inside 120 Hz step):
   *  - Exact surface velocity: v_stage = (Omega * z, -Omega * x)
   *  - Exact thin-film Couette/Poiseuille viscous shear rate: gamma = (3 * nu) / h^2
   *  - Exact exponential momentum relaxation: v <- v + (v_stage - v) * (1 - exp(-gamma * dt_sub))
   *  - Real Bingham plastic yield stress `tau_y`: arrests flow physically once film thins or shear drops below yield!
   *  - Zero artificial centrifugal, Coriolis, or wobble terms: spirals & radial streaks emerge purely from inertia!
   */
  updateCentrifugalStreams(dt, spinAngle, spinOmega, fluidDrops) {
    if (this.wetStreams.length === 0 || dt <= 0) return;
    const absOmega = Math.abs(spinOmega);
    const omega2 = spinOmega * spinOmega;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const bScale = BUMP_SIZE / MASTER_SIZE;
    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;
    const pendingSplits = [];

    const nu = this._paintViscosity || 3.4e-5; // m^2/s
    const rho = 1150.0;                        // kg/m^3 typical acrylic/enamel density
    const tauYield = 0.8 + 8000.0 * nu;        // Pa (Bingham plastic yield stress)

    const subSteps = 2;
    const subDt = dt / subSteps;
    const startAngle = spinAngle - spinOmega * dt;

    cCtx.save();
    bCtx.save();

    const fillRibbonQuad = (ctx, ax0, ay0, nx0, ny0, hw0, ax1, ay1, nx1, ny1, hw1) => {
      const tdx = ax1 - ax0;
      const tdy = ay1 - ay0;
      const tLen = Math.hypot(tdx, tdy);
      if (tLen < 0.05) return;
      const ex = (tdx / tLen) * 0.35;
      const ey = (tdy / tLen) * 0.35;
      const bx0 = ax0 - ex;
      const by0 = ay0 - ey;
      ctx.beginPath();
      ctx.moveTo(bx0 + nx0 * hw0, by0 + ny0 * hw0);
      ctx.lineTo(ax1 + nx1 * hw1, ay1 + ny1 * hw1);
      ctx.lineTo(ax1 - nx1 * hw1, ay1 - ny1 * hw1);
      ctx.lineTo(bx0 - nx0 * hw0, by0 - ny0 * hw0);
      ctx.closePath();
      ctx.fill();
    };

    const drawFluidTailTip = (px, py, tx, ty, nx, ny, halfW, r, g, b, alpha, isArrested) => {
      if (halfW < 0.35) return;
      const bx0 = px - tx * 0.35;
      const by0 = py - ty * 0.35;
      const lx0 = bx0 + nx * halfW;
      const ly0 = by0 + ny * halfW;
      const rx0 = bx0 - nx * halfW;
      const ry0 = by0 - ny * halfW;

      let extent = 0;
      cCtx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(2)})`;

      if (isArrested && halfW > 2.0) {
        // Elongated capillary meniscus / teardrop bulge when Bingham yield stress arrests thicker paint
        const tipLen = halfW * (1.35 + Math.random() * 1.15);
        const sway = (Math.random() - 0.5) * halfW * 0.7;
        const bulge = 1.04 + Math.random() * 0.14;
        const tipX = px + tx * tipLen + nx * sway;
        const tipY = py + ty * tipLen + ny * sway;

        const traceMeniscus = (ctx, sc) => {
          const sx = bx0 * sc;
          const sy = by0 * sc;
          const slx = lx0 * sc;
          const sly = ly0 * sc;
          const srx = rx0 * sc;
          const sry = ry0 * sc;
          const stx = tipX * sc;
          const sty = tipY * sc;
          const sideLen = tipLen * 0.62 * sc;
          const tipCapW = halfW * 0.52 * sc;
          ctx.beginPath();
          ctx.moveTo(slx, sly);
          ctx.bezierCurveTo(
            slx + tx * sideLen * 0.55 + nx * halfW * 0.12 * bulge * sc,
            sly + ty * sideLen * 0.55 + ny * halfW * 0.12 * bulge * sc,
            stx + nx * tipCapW,
            sty + ny * tipCapW,
            stx,
            sty
          );
          ctx.bezierCurveTo(
            stx - nx * tipCapW,
            sty - ny * tipCapW,
            srx + tx * sideLen * 0.55 - nx * halfW * 0.12 * bulge * sc,
            sry + ty * sideLen * 0.55 - ny * halfW * 0.12 * bulge * sc,
            srx,
            sry
          );
          ctx.closePath();
          ctx.fill();
        };

        traceMeniscus(cCtx, 1);
        bCtx.fillStyle = `rgba(232,232,232,${(alpha * 0.78).toFixed(2)})`;
        traceMeniscus(bCtx, bScale);
        extent = tipLen;

        // 1-2 fine tapered wisps extending past the arrested meniscus
        const nWisp = 1 + (Math.random() < 0.55 ? 1 : 0);
        for (let w = 0; w < nWisp; w++) {
          const wOff = (Math.random() - 0.5) * halfW * 1.1;
          const wHw = Math.max(0.45, halfW * (0.14 + Math.random() * 0.16));
          const wLen = tipLen * (0.9 + Math.random() * 0.9);
          const wSway = (Math.random() - 0.5) * halfW * 1.2;
          const wsx = tipX - tx * (tipLen * 0.25) + nx * wOff;
          const wsy = tipY - ty * (tipLen * 0.25) + ny * wOff;
          const wex = wsx + tx * wLen + nx * wSway;
          const wey = wsy + ty * wLen + ny * wSway;
          cCtx.fillStyle = `rgba(${r},${g},${b},${(alpha * 0.85).toFixed(2)})`;
          cCtx.beginPath();
          cCtx.moveTo(wsx + nx * wHw, wsy + ny * wHw);
          cCtx.quadraticCurveTo(
            wsx + tx * wLen * 0.55 + nx * (wHw * 0.3 + wSway * 0.35),
            wsy + ty * wLen * 0.55 + ny * (wHw * 0.3 + wSway * 0.35),
            wex,
            wey
          );
          cCtx.quadraticCurveTo(
            wsx + tx * wLen * 0.55 - nx * (wHw * 0.3 - wSway * 0.35),
            wsy + ty * wLen * 0.55 - ny * (wHw * 0.3 - wSway * 0.35),
            wsx - nx * wHw,
            wsy - ny * wHw
          );
          cCtx.closePath();
          cCtx.fill();
          extent = Math.max(extent, tipLen * 0.75 + wLen);
        }
      } else {
        // Asymmetric curved needle tapering to 0 px + satellite wisps + Rayleigh-Plateau pinch-off micro-droplets
        const tailLen = Math.max(8.0, halfW * (2.6 + Math.random() * 3.2));
        const sway = (Math.random() - 0.5) * halfW * 1.4;
        const tipX = px + tx * tailLen + nx * sway;
        const tipY = py + ty * tailLen + ny * sway;
        const midPush = tailLen * (0.45 + Math.random() * 0.18);
        const lBias = halfW * (0.28 + Math.random() * 0.24);
        const rBias = halfW * (0.22 + Math.random() * 0.26);

        const traceNeedle = (ctx, sc) => {
          const sx = bx0 * sc;
          const sy = by0 * sc;
          ctx.beginPath();
          ctx.moveTo(lx0 * sc, ly0 * sc);
          ctx.quadraticCurveTo(
            sx + tx * midPush * sc + nx * (lBias + sway * 0.35) * sc,
            sy + ty * midPush * sc + ny * (lBias + sway * 0.35) * sc,
            tipX * sc,
            tipY * sc
          );
          ctx.quadraticCurveTo(
            sx + tx * midPush * sc - nx * (rBias - sway * 0.35) * sc,
            sy + ty * midPush * sc - ny * (rBias - sway * 0.35) * sc,
            rx0 * sc,
            ry0 * sc
          );
          ctx.closePath();
          ctx.fill();
        };

        traceNeedle(cCtx, 1);
        bCtx.fillStyle = `rgba(225,225,225,${(alpha * 0.72).toFixed(2)})`;
        traceNeedle(bCtx, bScale);
        extent = tailLen;

        if (halfW > 1.8) {
          const nSat = 1 + (Math.random() < 0.5 ? 1 : 0);
          for (let s = 0; s < nSat; s++) {
            const side = s === 0 ? (Math.random() < 0.5 ? 1 : -1) : -1;
            const off = side * halfW * (0.38 + Math.random() * 0.18);
            const wHw = Math.max(0.45, halfW * (0.16 + Math.random() * 0.18));
            const wLen = tailLen * (0.55 + Math.random() * 0.70);
            const wSway = side * halfW * (0.35 + Math.random() * 0.65) + sway * 0.4;
            const wx0 = bx0 + nx * off;
            const wy0 = by0 + ny * off;
            const wtx = px + tx * wLen + nx * (off * 0.4 + wSway);
            const wty = py + ty * wLen + ny * (off * 0.4 + wSway);
            cCtx.fillStyle = `rgba(${r},${g},${b},${(alpha * 0.88).toFixed(2)})`;
            cCtx.beginPath();
            cCtx.moveTo(wx0 + nx * wHw, wy0 + ny * wHw);
            cCtx.quadraticCurveTo(
              wx0 + tx * wLen * 0.5 + nx * (wHw * 0.35 + wSway * 0.45),
              wy0 + ty * wLen * 0.5 + ny * (wHw * 0.35 + wSway * 0.45),
              wtx,
              wty
            );
            cCtx.quadraticCurveTo(
              wx0 + tx * wLen * 0.5 - nx * (wHw * 0.35 - wSway * 0.45),
              wy0 + ty * wLen * 0.5 - ny * (wHw * 0.35 - wSway * 0.45),
              wx0 - nx * wHw,
              wy0 - ny * wHw
            );
            cCtx.closePath();
            cCtx.fill();
            extent = Math.max(extent, wLen);
          }
        }

        const nDrops = 1 + Math.floor(Math.random() * 3);
        let dCursor = tailLen + Math.max(2.0, halfW * 0.35);
        for (let d = 0; d < nDrops; d++) {
          dCursor += Math.max(2.2, halfW * (0.5 + Math.random() * 1.1));
          const dRad = Math.max(0.8, halfW * (0.14 + Math.random() * 0.20) * (1 - d * 0.18));
          const lat = sway + (Math.random() - 0.5) * halfW * 0.75;
          const dx = px + tx * dCursor + nx * lat;
          const dy = py + ty * dCursor + ny * lat;
          cCtx.fillStyle = `rgba(${r},${g},${b},${THREE.MathUtils.clamp(alpha * 0.92, 0.25, 0.96).toFixed(2)})`;
          cCtx.beginPath();
          cCtx.arc(dx, dy, dRad, 0, Math.PI * 2);
          cCtx.fill();
          extent = Math.max(extent, dCursor + dRad);
        }
      }

      this._markDirty(px + tx * extent * 0.4, py + ty * extent * 0.4, extent + halfW * 2 + 8);
    };

    const finishStreamTips = (st, isArrested) => {
      if (!st.hasPrevFrame) return;
      const lxPx = (st.lastDrawLx / PAPER_SIZE + 0.5) * MASTER_SIZE;
      const lyPx = (st.lastDrawLz / PAPER_SIZE + 0.5) * MASTER_SIZE;
      const nx = st.prevNx;
      const ny = st.prevNy;
      const tx = ny;
      const ty = -nx;
      if (st.kind === 'band' && st.strands) {
        for (let k = 0; k < st.strands.length; k++) {
          const sub = st.strands[k];
          if (sub.prevHalfW > 0.35) {
            drawFluidTailTip(
              lxPx + nx * sub.prevOff,
              lyPx + ny * sub.prevOff,
              tx, ty, nx, ny,
              sub.prevHalfW,
              sub.r, sub.g, sub.b,
              0.85,
              isArrested
            );
            sub.prevHalfW = 0;
          }
        }
      } else if (st.prevHalfW > 0.35) {
        drawFluidTailTip(lxPx, lyPx, tx, ty, nx, ny, st.prevHalfW, st.r, st.g, st.b, 0.88, isArrested);
        st.prevHalfW = 0;
      }
      st.hasPrevFrame = false;
    };

    for (let i = this.wetStreams.length - 1; i >= 0; i--) {
      const st = this.wetStreams[i];
      let curLx = 0;
      let curLz = 0;
      let escapedEdge = false;
      let arrested = false;

      const volFrac = Math.min(1.0, st.vol / Math.max(0.25, st.initVol));
      // Real mass conservation: film thickness thins as sqrt(remaining volume / initial volume)
      const h = Math.max(0.00055, st.h0 * Math.sqrt(Math.max(0.04, volFrac)));
      // Thin-film viscous shear relaxation rate gamma = 3*nu / h^2
      const gamma = Math.min(260.0, (3.0 * nu) / (h * h));
      const relaxAlpha = 1.0 - Math.exp(-gamma * subDt);

      for (let s = 0; s < subSteps; s++) {
        st.age += subDt;
        const curAngle = startAngle + spinOmega * subDt * (s + 1);
        const vpX = spinOmega * st.wz;
        const vpZ = -spinOmega * st.wx;

        // Check Bingham yield criterion: driving centrifugal/slip stress vs yield threshold tau_y
        const rDist = Math.hypot(st.wx, st.wz);
        const relVx = vpX - st.vx;
        const relVz = vpZ - st.vz;
        const relSpd = Math.hypot(relVx, relVz);
        const tauDrive = rho * h * Math.max(omega2 * rDist, gamma * relSpd * 0.25);

        if (tauDrive < tauYield && relSpd < 0.04) {
          arrested = true;
          break;
        }

        // Exact Newtonian viscous coupling to moving stage in inertial world coordinates:
        st.vx += relVx * relaxAlpha;
        st.vz += relVz * relaxAlpha;
        st.wx += st.vx * subDt;
        st.wz += st.vz * subDt;

        const cosA = Math.cos(curAngle);
        const sinA = Math.sin(curAngle);
        curLx = st.wx * cosA - st.wz * sinA;
        curLz = st.wx * sinA + st.wz * cosA;

        if (Math.abs(curLx) >= PAPER_HALF || Math.abs(curLz) >= PAPER_HALF) {
          escapedEdge = true;
          break;
        }
      }

      if (escapedEdge) {
        // Real momentum-preserving rim launch: 3D droplet launches with exact parcel world velocity (vx, vz)!
        if (fluidDrops && st.vol > 0.12 && (absOmega > 0.35 || Math.hypot(st.vx, st.vz) > 1.2)) {
          const wSpd = Math.hypot(st.vx, st.vz);
          const radM = THREE.MathUtils.clamp(0.0045 + st.vol * 0.009, 0.004, 0.016);
          fluidDrops.spawnDrop(
            st.wx, STAGE_TOP_Y + 0.025, st.wz,
            st.vx, 0.25 + Math.min(1.4, wSpd * 0.12), st.vz,
            radM, st.r, st.g, st.b
          );
        }
        this.wetStreams.splice(i, 1);
        continue;
      }

      if (arrested) {
        finishStreamTips(st, true);
        this.wetStreams.splice(i, 1);
        continue;
      }

      st.pulsePhase += dt * st.pulseFreq;
      const drawStepM = Math.hypot(curLx - st.lastDrawLx, curLz - st.lastDrawLz);
      if (drawStepM >= 0.024) {
        st.travelDist += drawStepM;

        // Rayleigh-Taylor / shear splitting on thick accelerating films
        const worldSpd = Math.hypot(st.vx, st.vz);
        if (
          st.canSplit &&
          st.vol > 0.45 &&
          st.travelDist > 0.36 &&
          worldSpd > 1.8 &&
          (this.wetStreams.length + pendingSplits.length) < MAX_WET_STREAMS &&
          Math.random() < 0.12
        ) {
          st.canSplit = false;
          const forkSide = Math.random() < 0.5 ? 1 : -1;
          const perpX = -st.vz / worldSpd;
          const perpZ = st.vx / worldSpd;
          const kick = (0.35 + Math.random() * 0.70) * forkSide;
          const childKind = st.kind === 'band' && Math.random() < 0.65 ? 'tendril' : 'filament';
          const childW = childKind === 'tendril'
            ? THREE.MathUtils.clamp(st.widthPx * (0.26 + Math.random() * 0.22), 6.5, 22.0)
            : (2.0 + Math.random() * 3.8);
          pendingSplits.push({
            wx: st.wx + perpX * forkSide * 0.035,
            wz: st.wz + perpZ * forkSide * 0.035,
            vx: st.vx + perpX * kick,
            vz: st.vz + perpZ * kick,
            r: st.r, g: st.g, b: st.b,
            vol: st.vol * (0.45 + Math.random() * 0.25),
            widthPx: childW,
            kind: childKind,
          });
          st.vol *= 0.80;
        }

        const existing = this.sampleWetLocal(curLx, curLz);
        const x0 = (st.lastDrawLx / PAPER_SIZE + 0.5) * MASTER_SIZE;
        const y0 = (st.lastDrawLz / PAPER_SIZE + 0.5) * MASTER_SIZE;
        const x1 = (curLx / PAPER_SIZE + 0.5) * MASTER_SIZE;
        const y1 = (curLz / PAPER_SIZE + 0.5) * MASTER_SIZE;

        const dxPx = x1 - x0;
        const dyPx = y1 - y0;
        const segLenPx = Math.hypot(dxPx, dyPx) || 1;
        const nxPx = -dyPx / segLenPx;
        const nyPx = dxPx / segLenPx;
        const flipPrev = st.hasPrevFrame && (st.prevNx * nxPx + st.prevNy * nyPx < 0);
        const pNx = st.hasPrevFrame ? (flipPrev ? -st.prevNx : st.prevNx) : nxPx;
        const pNy = st.hasPrevFrame ? (flipPrev ? -st.prevNy : st.prevNy) : nyPx;

        const beadMod = 0.78 + 0.26 * Math.sin(st.pulsePhase);
        const taper = THREE.MathUtils.clamp(Math.pow(Math.max(0, volFrac), 0.72), 0.03, 1.12);
        let maxVisualW = st.widthPx * taper;
        let drewSegment = true;

        if (st.kind === 'band' && st.strands) {
          const spanW = st.widthPx * taper * (0.88 + 0.16 * beadMod);
          maxVisualW = spanW;
          let anyBandDrawn = false;

          for (let k = 0; k < st.strands.length; k++) {
            const sub = st.strands[k];
            if (st.vol < sub.cutoffVol) {
              if (st.hasPrevFrame && sub.prevHalfW > 0.35) {
                const cutOff = flipPrev ? -sub.prevOff : sub.prevOff;
                drawFluidTailTip(
                  x0 + pNx * cutOff, y0 + pNy * cutOff,
                  pNy, -pNx, pNx, pNy,
                  sub.prevHalfW, sub.r, sub.g, sub.b,
                  0.82, false
                );
                sub.prevHalfW = 0;
              }
              continue;
            }
            anyBandDrawn = true;

            if (sub.marbles && existing && existing.amt > 0.08) {
              const diff = Math.hypot(existing.r - sub.r, existing.g - sub.g, existing.b - sub.b);
              if (diff > 24) {
                const m = mixPigments(sub.r, sub.g, sub.b, existing.r, existing.g, existing.b, Math.min(0.24, drawStepM * 1.15));
                sub.r = m.r; sub.g = m.g; sub.b = m.b;
              }
            }

            const subFade = THREE.MathUtils.clamp((st.vol - sub.cutoffVol) / 0.42, 0.0, 1.0);
            const offPx = (sub.offsetFrac + 0.08 * Math.sin(st.pulsePhase * 0.65 + sub.phase)) * spanW;
            const subW = Math.max(0.7, spanW * sub.widthFrac * (0.72 + 0.32 * Math.sin(st.pulsePhase + sub.phase)) * Math.pow(subFade, 0.8));
            const hw1 = subW * 0.5;
            const prevOff = st.hasPrevFrame ? (flipPrev ? -sub.prevOff : sub.prevOff) : offPx;
            const hw0 = (st.hasPrevFrame && sub.prevHalfW > 0) ? sub.prevHalfW : hw1 * 0.55;
            const subAlpha = THREE.MathUtils.clamp(0.58 + subFade * 0.40, 0.22, 0.98);

            const sx0 = x0 + pNx * prevOff;
            const sy0 = y0 + pNy * prevOff;
            const sx1 = x1 + nxPx * offPx;
            const sy1 = y1 + nyPx * offPx;

            cCtx.fillStyle = `rgba(${sub.r},${sub.g},${sub.b},${subAlpha.toFixed(2)})`;
            fillRibbonQuad(cCtx, sx0, sy0, pNx, pNy, hw0, sx1, sy1, nxPx, nyPx, hw1);

            bCtx.fillStyle = `rgba(242,242,242,${(subAlpha * 0.84).toFixed(2)})`;
            fillRibbonQuad(
              bCtx,
              sx0 * bScale, sy0 * bScale, pNx, pNy, Math.max(0.4, hw0 * bScale),
              sx1 * bScale, sy1 * bScale, nxPx, nyPx, Math.max(0.4, hw1 * bScale)
            );

            sub.prevOff = offPx;
            sub.prevHalfW = hw1;
          }
          if (!anyBandDrawn) {
            drewSegment = false;
            st.hasPrevFrame = false;
          }
        } else if (st.kind === 'filament') {
          if (existing && existing.amt > 0.12) {
            const diff = Math.hypot(existing.r - st.r, existing.g - st.g, existing.b - st.b);
            if (diff > 28) {
              const m = mixPigments(st.r, st.g, st.b, existing.r, existing.g, existing.b, Math.min(0.14, drawStepM * 0.75));
              st.r = m.r; st.g = m.g; st.b = m.b;
            }
          }

          const skipChance = volFrac < 0.45 ? (0.45 - volFrac) * 1.4 : 0.03;
          if (Math.random() > skipChance) {
            const wCurr = Math.max(0.65, st.widthPx * taper * beadMod);
            const hw1 = wCurr * 0.5;
            const hw0 = st.hasPrevFrame ? st.prevHalfW : hw1 * 0.55;
            const alpha = THREE.MathUtils.clamp(0.45 + volFrac * 0.52, 0.20, 0.95);
            maxVisualW = wCurr;

            cCtx.fillStyle = `rgba(${st.r},${st.g},${st.b},${alpha.toFixed(2)})`;
            fillRibbonQuad(cCtx, x0, y0, pNx, pNy, hw0, x1, y1, nxPx, nyPx, hw1);

            bCtx.fillStyle = `rgba(215,215,215,${(alpha * 0.65).toFixed(2)})`;
            fillRibbonQuad(
              bCtx,
              x0 * bScale, y0 * bScale, pNx, pNy, Math.max(0.35, hw0 * bScale),
              x1 * bScale, y1 * bScale, nxPx, nyPx, Math.max(0.35, hw1 * bScale)
            );
            st.prevHalfW = hw1;
          } else {
            if (st.hasPrevFrame && st.prevHalfW > 0.35) {
              drawFluidTailTip(x0, y0, pNy, -pNx, pNx, pNy, st.prevHalfW, st.r, st.g, st.b, 0.84, false);
              st.prevHalfW = 0;
            }
            drewSegment = false;
            st.hasPrevFrame = false;
            if (Math.random() < 0.55) {
              const dotR = Math.max(1.2, st.widthPx * taper * (0.55 + Math.random() * 0.65));
              cCtx.fillStyle = `rgba(${st.r},${st.g},${st.b},0.86)`;
              cCtx.beginPath();
              cCtx.arc(x1, y1, dotR, 0, Math.PI * 2);
              cCtx.fill();
            }
          }
        } else {
          if (existing && existing.amt > 0.10) {
            const diff = Math.hypot(existing.r - st.r, existing.g - st.g, existing.b - st.b);
            if (diff > 24) {
              const m = mixPigments(st.r, st.g, st.b, existing.r, existing.g, existing.b, Math.min(0.12, drawStepM * 0.72));
              st.r = m.r; st.g = m.g; st.b = m.b;
            }
          }

          const skipBreak = volFrac < 0.28 && Math.random() < (0.28 - volFrac) * 1.5;
          if (!skipBreak) {
            const wCurr = Math.max(0.8, st.widthPx * taper * beadMod);
            const hw1 = wCurr * 0.5;
            const hw0 = st.hasPrevFrame ? st.prevHalfW : hw1 * 0.55;
            const alpha = THREE.MathUtils.clamp(0.55 + volFrac * 0.43, 0.22, 0.98);
            maxVisualW = wCurr;

            cCtx.fillStyle = `rgba(${st.r},${st.g},${st.b},${alpha.toFixed(2)})`;
            fillRibbonQuad(cCtx, x0, y0, pNx, pNy, hw0, x1, y1, nxPx, nyPx, hw1);

            bCtx.fillStyle = `rgba(232,232,232,${(alpha * 0.78).toFixed(2)})`;
            fillRibbonQuad(
              bCtx,
              x0 * bScale, y0 * bScale, pNx, pNy, Math.max(0.4, hw0 * bScale),
              x1 * bScale, y1 * bScale, nxPx, nyPx, Math.max(0.4, hw1 * bScale)
            );
            st.prevHalfW = hw1;
          } else {
            if (st.hasPrevFrame && st.prevHalfW > 0.35) {
              drawFluidTailTip(x0, y0, pNy, -pNx, pNx, pNy, st.prevHalfW, st.r, st.g, st.b, 0.84, false);
              st.prevHalfW = 0;
            }
            drewSegment = false;
            st.hasPrevFrame = false;
          }
        }

        if (drewSegment) {
          st.prevNx = nxPx;
          st.prevNy = nyPx;
          st.hasPrevFrame = true;
        }

        this.depositWetLocal(curLx, curLz, st.r, st.g, st.b, Math.min(0.72, st.vol * 0.28));
        this._markDirty((x0 + x1) * 0.5, (y0 + y1) * 0.5, drawStepM * pxPerM * 0.6 + maxVisualW * 0.85 + 10);

        st.lastDrawLx = curLx;
        st.lastDrawLz = curLz;
        // Mass conservation: paint volume leaves parcel in proportion to deposited path length * width
        const areaFactor = (maxVisualW / 18.0);
        st.vol -= drawStepM * (0.075 + 0.045 * areaFactor);
      }

      if (st.vol <= 0.045 || st.age > 9.0) {
        finishStreamTips(st, st.age > 9.0 && st.vol > 0.12);
        this.wetStreams.splice(i, 1);
      }
    }

    cCtx.restore();
    bCtx.restore();

    for (let s = 0; s < pendingSplits.length; s++) {
      const sp = pendingSplits[s];
      this.spawnCentrifugalStream(sp.wx, sp.wz, sp.vx, sp.vz, spinAngle, sp.r, sp.g, sp.b, sp.vol, sp.widthPx, sp.kind);
    }
  }

  /**
   * Stamps a 3D orthographic body floor-contact scan rotated precisely into the spinning paper's
   * coordinate frame, AND seeds outward-spreading centrifugal streams from heavy wet contact zones!
   */
  stampBodyContactScan(pixelBuf, wxCenter, wzCenter, spinAngle, spinOmega, bodyRgb, strength = 1.0) {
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

    const cosA = Math.cos(spinAngle);
    const sinA = Math.sin(spinAngle);

    let touchedPixels = 0;
    let minDstX = S;
    let maxDstX = 0;
    let minDstY = S;
    let maxDstY = 0;
    let pickupSumR = 0, pickupSumG = 0, pickupSumB = 0, pickupCount = 0;
    const streamSeeds = [];

    for (let py = 0; py < S; py++) {
      const dstY = S - 1 - py;
      const wz = wzCenter - CONTACT_HALF_SPAN + (dstY / (S - 1)) * spanWorld;
      for (let px = 0; px < S; px++) {
        const srcIdx = (py * S + px) * 4;
        const rawDepth = pixelBuf[srcIdx];
        const dstX = S - 1 - px;
        const dstIdx = (dstY * S + dstX) * 4;

        if (rawDepth < 14) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        const wx = wxCenter - CONTACT_HALF_SPAN + (dstX / (S - 1)) * spanWorld;
        // Transform world pixel -> paper-local coordinates at exact scan angle!
        const lx = wx * cosA - wz * sinA;
        const lz = wx * sinA + wz * cosA;
        const uNorm = lx / PAPER_SIZE + 0.5;
        const vNorm = lz / PAPER_SIZE + 0.5;
        const gx = Math.floor(uNorm * WET_GRID_SIZE);
        const gz = Math.floor(vNorm * WET_GRID_SIZE);
        if (gx < 0 || gx >= WET_GRID_SIZE || gz < 0 || gz >= WET_GRID_SIZE) {
          imgData[dstIdx + 3] = 0;
          bumpData[dstIdx + 3] = 0;
          continue;
        }

        const proximity = rawDepth >= 199 ? 1.0 : (rawDepth - 14) / 185.0;
        const tx = Math.floor(uNorm * MASTER_SIZE * 0.5) & toothMask;
        const ty = Math.floor(vNorm * MASTER_SIZE * 0.5) & toothMask;
        const grain = toothTbl[ty * this.tooth.size + tx];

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

        const wIdx = gz * WET_GRID_SIZE + gx;
        const prevAmt = this.wetAmt[wIdx];
        let outR = br, outG = bg, outB = bb;

        if (prevAmt > 0.03) {
          const wr = this.wetR[wIdx] | 0;
          const wg = this.wetG[wIdx] | 0;
          const wb = this.wetB[wIdx] | 0;
          const mixT = Math.min(0.42, prevAmt * 0.38);
          const invT = 1.0 - mixT;
          const mr = Math.exp(bLogR * invT + PIGMENT_LOG_LUT[wr] * mixT) * 0.80 + (bNormR * invT + PIGMENT_NORM_LUT[wr] * mixT) * 0.20;
          const mg = Math.exp(bLogG * invT + PIGMENT_LOG_LUT[wg] * mixT) * 0.80 + (bNormG * invT + PIGMENT_NORM_LUT[wg] * mixT) * 0.20;
          const mb = Math.exp(bLogB * invT + PIGMENT_LOG_LUT[wb] * mixT) * 0.80 + (bNormB * invT + PIGMENT_NORM_LUT[wb] * mixT) * 0.20;
          outR = mr >= 1 ? 255 : (mr * 255 + 0.5) | 0;
          outG = mg >= 1 ? 255 : (mg * 255 + 0.5) | 0;
          outB = mb >= 1 ? 255 : (mb * 255 + 0.5) | 0;

          pickupSumR += wr; pickupSumG += wg; pickupSumB += wb; pickupCount++;
          const dep = alphaF * 0.26;
          const gBlend = dep / Math.max(0.02, prevAmt + dep);
          const gInv = 1.0 - gBlend;
          const nwr = Math.exp(PIGMENT_LOG_LUT[wr] * gInv + bLogR * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wr] * gInv + bNormR * gBlend) * 0.20;
          const nwg = Math.exp(PIGMENT_LOG_LUT[wg] * gInv + bLogG * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wg] * gInv + bNormG * gBlend) * 0.20;
          const nwb = Math.exp(PIGMENT_LOG_LUT[wb] * gInv + bLogB * gBlend) * 0.80 + (PIGMENT_NORM_LUT[wb] * gInv + bNormB * gBlend) * 0.20;
          this.wetR[wIdx] = nwr >= 1 ? 255 : (nwr * 255 + 0.5) | 0;
          this.wetG[wIdx] = nwg >= 1 ? 255 : (nwg * 255 + 0.5) | 0;
          this.wetB[wIdx] = nwb >= 1 ? 255 : (nwb * 255 + 0.5) | 0;
          this.wetAmt[wIdx] = Math.min(1.0, prevAmt + dep * 0.65);
        } else {
          this.wetR[wIdx] = br;
          this.wetG[wIdx] = bg;
          this.wetB[wIdx] = bb;
          this.wetAmt[wIdx] = Math.min(1.0, prevAmt + alphaF * 0.32);
        }

        // Collect high-pressure contact zones in world space to release free viscous paint parcels
        if (proximity > 0.72 && Math.random() < 0.008 && streamSeeds.length < 10) {
          streamSeeds.push({ wx, wz, r: outR, g: outG, b: outB });
        }

        const shade = 0.90 + (1.0 - proximity) * 0.14;
        imgData[dstIdx] = Math.min(255, (outR * shade) | 0);
        imgData[dstIdx + 1] = Math.min(255, (outG * shade) | 0);
        imgData[dstIdx + 2] = Math.min(255, (outB * shade) | 0);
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

    const padS = 2;
    const bx = Math.max(0, minDstX - padS);
    const by = Math.max(0, minDstY - padS);
    const bw = Math.min(S, maxDstX + padS + 1) - bx;
    const bh = Math.min(S, maxDstY + padS + 1) - by;

    this.contactStampCtx.putImageData(this.contactStampImg, 0, 0, bx, by, bw, bh);
    this.contactBumpCtx.putImageData(this.contactBumpImg, 0, 0, bx, by, bw, bh);

    // Draw rotated world-aligned stamp onto rotating paper canvas at exact local center!
    const locCenter = this.worldToLocal(wxCenter, wzCenter, spinAngle);
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const cxPaper = (locCenter.lx / PAPER_SIZE + 0.5) * MASTER_SIZE;
    const cyPaper = (locCenter.lz / PAPER_SIZE + 0.5) * MASTER_SIZE;
    const spanPx = spanWorld * pxPerM;
    const dxOff = ((bx / S) - 0.5) * spanPx;
    const dyOff = ((by / S) - 0.5) * spanPx;
    const drawW = (bw / S) * spanPx;
    const drawH = (bh / S) * spanPx;

    const drawRotated = (ctx, scale, stampCanvas, baseAlpha) => {
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.globalAlpha = baseAlpha;
      ctx.translate(cxPaper * scale, cyPaper * scale);
      ctx.rotate(spinAngle);
      ctx.drawImage(
        stampCanvas,
        bx, by, bw, bh,
        dxOff * scale, dyOff * scale, drawW * scale, drawH * scale
      );
      ctx.restore();
    };

    drawRotated(this.colorCtx, 1.0, this.contactStampCanvas, 0.96);
    drawRotated(this.bumpCtx, BUMP_SIZE / MASTER_SIZE, this.contactBumpCanvas, 0.76);

    const dirtyPad = spanPx * 0.75 + 16;
    this._markDirty(cxPaper, cyPaper, dirtyPad);

    // Release viscous paint parcels at real body-contact world positions (horizontal squeeze spread + stage drag does the rest!)
    if (Math.abs(spinOmega) > 0.15) {
      for (let i = 0; i < streamSeeds.length; i++) {
        const sd = streamSeeds[i];
        const roll = Math.random();
        const kind = roll < 0.28 ? 'band' : roll < 0.72 ? 'tendril' : 'filament';
        const wPx = kind === 'band'
          ? (26.0 + Math.random() * 44.0)
          : kind === 'tendril'
            ? (8.0 + Math.random() * 16.0)
            : (2.0 + Math.random() * 3.8);
        const vpX = spinOmega * sd.wz;
        const vpZ = -spinOmega * sd.wx;
        this.spawnCentrifugalStream(
          sd.wx, sd.wz,
          vpX * 0.35 + (Math.random() - 0.5) * 0.5,
          vpZ * 0.35 + (Math.random() - 0.5) * 0.5,
          spinAngle,
          sd.r, sd.g, sd.b,
          0.55 + Math.random() * 0.85,
          wPx,
          kind
        );
      }
    }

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
   * Stamps an AAA SplatterAtlas splash at world `(wx, wz)` with world velocity `(vx, vy, vz)`
   * onto either the ROTATING 3480x3480 paper (accounting for relative paper surface velocity!)
   * OR the STATIONARY outer concrete studio floor, and seeds centrifugal wet streams on larger splashes!
   */
  paintFloorSplashWorld(wx, wz, vx, vy, vz, radius, r, g, b, spinAngle, spinOmega, seedStream = true) {
    const loc = this.worldToLocal(wx, wz, spinAngle);
    const uv = this.localToUV(loc.lx, loc.lz);

    if (!uv) {
      // Main concrete studio floor splatters disabled in Spin Mode for clean gallery visuals & peak FPS
      return;
    }

    // Compute TRUE relative impact velocity against the moving paper surface!
    const vpX = spinOmega * wz;
    const vpZ = -spinOmega * wx;
    const relWx = vx - vpX;
    const relWz = vz - vpZ;
    // Transform relative horizontal velocity into paper-local canvas axes
    const cosA = Math.cos(spinAngle);
    const sinA = Math.sin(spinAngle);
    const vLocX = relWx * cosA - relWz * sinA;
    const vLocZ = relWx * sinA + relWz * cosA;

    const vHoriz = Math.hypot(vLocX, vLocZ);
    const vVert = Math.max(0.45, Math.abs(vy));
    const impactRatio = vHoriz / vVert;
    const speedFactor = THREE.MathUtils.clamp(Math.hypot(vLocX, vy, vLocZ) / 5.5, 0.45, 1.85);
    const angle = vHoriz > 0.15 ? Math.atan2(vLocZ, vLocX) + (Math.random() - 0.5) * 0.10 : Math.random() * Math.PI * 2;

    const cx = uv.u * MASTER_SIZE;
    const cy = uv.v * MASTER_SIZE;
    const pxPerM = MASTER_SIZE / PAPER_SIZE;
    const bScale = BUMP_SIZE / MASTER_SIZE;
    const sizeJitter = 0.76 + Math.random() * 0.52;
    const baseR = Math.max(1.6, radius * pxPerM * (2.05 + speedFactor * 0.95) * sizeJitter);
    const elongation = THREE.MathUtils.clamp(1.0 + impactRatio * (0.78 + Math.random() * 0.42), 1.0, 4.2);

    const existingWet = this.sampleWetLocal(loc.lx, loc.lz);
    let coreR = r, coreG = g, coreB = b;
    let rimR = Math.round(r * 0.68), rimG = Math.round(g * 0.68), rimB = Math.round(b * 0.68);
    if (existingWet && existingWet.amt > 0.05) {
      const colorDiff = Math.hypot(existingWet.r - r, existingWet.g - g, existingWet.b - b);
      if (colorDiff > 22) {
        const wetStrength = THREE.MathUtils.clamp(existingWet.amt, 0.2, 0.95);
        const coreMix = mixPigments(r, g, b, existingWet.r, existingWet.g, existingWet.b, wetStrength * 0.34);
        const rimMix = mixPigments(r, g, b, existingWet.r, existingWet.g, existingWet.b, wetStrength * 0.76);
        coreR = coreMix.r; coreG = coreMix.g; coreB = coreMix.b;
        rimR = Math.round(rimMix.r * 0.84); rimG = Math.round(rimMix.g * 0.84); rimB = Math.round(rimMix.b * 0.84);
      }
    }

    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;
    let dirtyPad = baseR * elongation * 2.4 + 14;

    if (this.splatterAtlas && baseR >= 4.6) {
      const variant = this.splatterAtlas.pickVariant(impactRatio);
      const stamped = this.splatterAtlas.prepareTintedStamp(
        variant, coreR, coreG, coreB, rimR, rimG, rimB, 0.92 + Math.random() * 0.06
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

      // Pinpoint aerosol mist halo
      const fineMistCount = Math.min(10, Math.floor(3 + baseR * 0.28 + impactRatio * 1.8));
      cCtx.fillStyle = `rgba(${coreR}, ${coreG}, ${coreB}, 0.84)`;
      for (let m = 0; m < fineMistCount; m++) {
        const spread = impactRatio > 0.8
          ? (Math.random() - 0.5) * (1.25 / Math.sqrt(Math.max(1, impactRatio)))
          : Math.random() * Math.PI * 2;
        const mDist = Math.max(dw, dh) * (0.28 + Math.random() * 0.65);
        const mx = cx + Math.cos(angle + spread) * mDist;
        const my = cy + Math.sin(angle + spread) * mDist;
        const mr = 0.65 + Math.pow(Math.random(), 2.1) * 1.8;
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

    const worldR = baseR / pxPerM;
    const wetAmt = THREE.MathUtils.clamp(Math.pow(worldR / 0.048, 1.35) * 0.58, 0.05, 0.88);
    this.depositWetLocal(loc.lx, loc.lz, coreR, coreG, coreB, wetAmt);
    this._markDirty(cx, cy, dirtyPad);

    // Heavy impacting droplets transfer partial horizontal momentum into free inertial surface parcels
    if (seedStream && (Math.abs(spinOmega) > 0.15 || Math.hypot(vx, vz) > 1.2) && radius >= 0.011 && Math.random() < 0.30) {
      const rRoll = Math.random();
      const kind = rRoll < 0.18 ? 'band' : rRoll < 0.62 ? 'tendril' : 'filament';
      const wPx = kind === 'band'
        ? THREE.MathUtils.clamp(baseR * 1.45, 26.0, 62.0)
        : kind === 'tendril'
          ? THREE.MathUtils.clamp(baseR * 0.85, 7.0, 22.0)
          : (1.8 + Math.random() * 3.6);
      this.spawnCentrifugalStream(
        wx,
        wz,
        vx * 0.55 + (Math.random() - 0.5) * 0.35,
        vz * 0.55 + (Math.random() - 0.5) * 0.35,
        spinAngle,
        coreR,
        coreG,
        coreB,
        THREE.MathUtils.clamp(radius * 64, 0.42, 1.45),
        wPx,
        kind
      );
    }
  }

  rayProjectImpactCone(ragdoll, ox, oy, oz, dirX, dirY, dirZ, power, r, g, b, spinAngle, spinOmega, rayCount = 18) {
    if (!this.splatterAtlas) return;
    const launchY = Math.max(STAGE_TOP_Y + 0.18, oy);
    const occluders = [];
    if (ragdoll && ragdoll.parts) {
      const occNames = ['pelvis', 'abdomen', 'chest', 'head', 'leftThigh', 'rightThigh', 'leftShin', 'rightShin'];
      for (let i = 0; i < occNames.length; i++) {
        const part = ragdoll.parts[occNames[i]];
        if (!part || !part.body) continue;
        const pt = part.body.translation();
        occluders.push({ x: pt.x, y: pt.y, z: pt.z, r2: Math.pow((part.radius || 0.12) * 1.15, 2) });
      }
    }

    for (let i = 0; i < rayCount; i++) {
      const az = Math.random() * Math.PI * 2;
      let rx = Math.cos(az) * (0.72 + Math.random() * 0.45) + dirX * 0.25;
      let ry = -0.14 - Math.random() * 0.42 + Math.min(0, dirY * 0.12);
      let rz = Math.sin(az) * (0.72 + Math.random() * 0.45) + dirZ * 0.25;
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl; ry /= rl; rz /= rl;

      const tFloor = (STAGE_TOP_Y + 0.005 - launchY) / ry;
      if (tFloor <= 0.16 || tFloor > 5.0) continue;

      let occluded = false;
      for (let k = 0; k < occluders.length; k++) {
        const oc = occluders[k];
        const ex = oc.x - ox, ey = oc.y - launchY, ez = oc.z - oz;
        const proj = ex * rx + ey * ry + ez * rz;
        if (proj <= 0.18 || proj >= tFloor) continue;
        const dx = ex - rx * proj, dy = ey - ry * proj, dz = ez - rz * proj;
        if (dx * dx + dy * dy + dz * dz < oc.r2) {
          occluded = true;
          break;
        }
      }
      if (occluded) continue;

      const hitX = ox + rx * tFloor;
      const hitZ = oz + rz * tFloor;
      const distAtten = THREE.MathUtils.clamp(1.20 - tFloor * 0.18, 0.32, 1.0);
      const speed = (4.2 + Math.random() * 4.4) * distAtten * (0.75 + power * 0.35);
      const rad = (0.005 + Math.pow(Math.random(), 1.75) * 0.013) * distAtten;

      this.paintFloorSplashWorld(hitX, hitZ, rx * speed, ry * speed, rz * speed, rad, r, g, b, spinAngle, spinOmega, true);
    }
  }

  flushTexture(nowMs = performance.now(), force = false) {
    // Throttle GPU uploads to ~13 Hz (75 ms) + half-res 1740x1740 10x10 fixed-size tile texSubImage2D (4x less VRAM & upload!)
    if (this.dirty && (force || !this._texInitialized || (nowMs - this._lastFlushMs >= 75))) {
      this._lastFlushMs = nowMs;
      this.dirty = false;

      let dirtyCount = 0;
      const totalTiles = TILE_GRID * TILE_GRID;
      for (let i = 0; i < totalTiles; i++) {
        if (this._dirtyTiles[i]) dirtyCount++;
      }

      if (dirtyCount > 0) {
        const colorProps = this.renderer ? this.renderer.properties.get(this.texture) : null;
        const bumpProps = this.renderer ? this.renderer.properties.get(this.bumpTexture) : null;
        const glColorTex = colorProps && colorProps.__webglTexture;
        const glBumpTex = bumpProps && bumpProps.__webglTexture;

        if (this._texInitialized && glColorTex && glBumpTex && dirtyCount < 65) {
          const gl = this.renderer.getContext();
          const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
          const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

          // 1. Downsample & upload ONLY dirty 348x348 master -> 174x174 display tiles (zero canvas resize!)
          gl.bindTexture(gl.TEXTURE_2D, glColorTex);
          for (let ty = 0; ty < TILE_GRID; ty++) {
            const sy = ty * TILE_SIZE;
            const dsy = ty * DISPLAY_TILE_SIZE;
            const dstY = DISPLAY_SIZE - (dsy + DISPLAY_TILE_SIZE);
            const row = ty * TILE_GRID;
            for (let tx = 0; tx < TILE_GRID; tx++) {
              if (!this._dirtyTiles[row + tx]) continue;
              const sx = tx * TILE_SIZE;
              const dsx = tx * DISPLAY_TILE_SIZE;
              this._tileCtx.clearRect(0, 0, DISPLAY_TILE_SIZE, DISPLAY_TILE_SIZE);
              this._tileCtx.drawImage(
                this.colorCanvas, sx, sy, TILE_SIZE, TILE_SIZE,
                0, 0, DISPLAY_TILE_SIZE, DISPLAY_TILE_SIZE
              );
              gl.texSubImage2D(gl.TEXTURE_2D, 0, dsx, dstY, gl.RGBA, gl.UNSIGNED_BYTE, this._tileCanvas);
            }
          }

          // 2. Upload ONLY dirty 128x128 bump tiles!
          gl.bindTexture(gl.TEXTURE_2D, glBumpTex);
          for (let ty = 0; ty < BUMP_TILE_GRID; ty++) {
            const bsy = ty * BUMP_TILE_SIZE;
            const bDstY = BUMP_SIZE - (bsy + BUMP_TILE_SIZE);
            const row = ty * BUMP_TILE_GRID;
            for (let tx = 0; tx < BUMP_TILE_GRID; tx++) {
              if (!this._dirtyBumpTiles[row + tx]) continue;
              const bsx = tx * BUMP_TILE_SIZE;
              this._bumpTileCtx.clearRect(0, 0, BUMP_TILE_SIZE, BUMP_TILE_SIZE);
              this._bumpTileCtx.drawImage(
                this.bumpCanvas, bsx, bsy, BUMP_TILE_SIZE, BUMP_TILE_SIZE,
                0, 0, BUMP_TILE_SIZE, BUMP_TILE_SIZE
              );
              gl.texSubImage2D(gl.TEXTURE_2D, 0, bsx, bDstY, gl.RGBA, gl.UNSIGNED_BYTE, this._bumpTileCanvas);
            }
          }

          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
          gl.bindTexture(gl.TEXTURE_2D, prevTex);
        } else {
          this.displayCtx.clearRect(0, 0, DISPLAY_SIZE, DISPLAY_SIZE);
          this.displayCtx.drawImage(this.colorCanvas, 0, 0, DISPLAY_SIZE, DISPLAY_SIZE);
          this.texture.needsUpdate = true;
          this.bumpTexture.needsUpdate = true;
          this._texInitialized = true;
        }
        this._dirtyTiles.fill(0);
        this._dirtyBumpTiles.fill(0);
      }
    }
  }

  renderCompositeCanvas() {
    const exportCanvas = document.createElement('canvas');
    exportCanvas.width = MASTER_SIZE;
    exportCanvas.height = MASTER_SIZE;
    const eCtx = exportCanvas.getContext('2d');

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
    eCtx.drawImage(this.colorCanvas, 0, 0);
    return exportCanvas;
  }

  downloadPNG() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const filename = `spin-painting-3480x3480-${stamp}.png`;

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

// =========================================================================
// 3D BALLISTIC GLOSSY PAINT DROPLET POOL (1:1 WITH PENDULUM & DROP)
// =========================================================================
class SpinFluidDroplets {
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

  spawnImpactBurst(ragdoll, origin, bodyVel, relSpeed, rgb, isPrimary, spinAngle, spinOmega) {
    const r = rgb[0] | 0;
    const g = rgb[1] | 0;
    const b = rgb[2] | 0;
    const severity = THREE.MathUtils.clamp((relSpeed - 1.5) / 10.0, 0.30, 1.40);
    const ox = origin.x;
    const oz = origin.z;
    const locOrigin = this.painting.worldToLocal(ox, oz, spinAngle);
    const onStageArea = Math.abs(locOrigin.lx) <= STAGE_HALF + 0.15 && Math.abs(locOrigin.lz) <= STAGE_HALF + 0.15;
    const surfY = (onStageArea && origin.y >= STAGE_TOP_Y - 0.28) || origin.y >= STAGE_TOP_Y - 0.12 ? STAGE_TOP_Y : 0.0;
    const oy = Math.max(surfY + 0.10, Math.min(surfY + 0.65, origin.y + 0.08));
    const hvx = bodyVel ? bodyVel.x : 0;
    const hvz = bodyVel ? bodyVel.z : 0;

    // Paper tangential velocity at impact spot adds authentic spin whip to the splash!
    const vpX = spinOmega * oz;
    const vpZ = -spinOmega * ox;

    const count = isPrimary ? Math.floor(65 + severity * 55) : Math.floor(18 + severity * 20);
    for (let i = 0; i < count; i++) {
      const tier = Math.random();
      let rad;
      if (tier < 0.24) rad = 0.017 + Math.random() * 0.015;
      else if (tier < 0.68) rad = 0.0085 + Math.random() * 0.010;
      else rad = 0.003 + Math.random() * 0.0055;

      const ang = Math.random() * Math.PI * 2;
      const spreadR = 0.08 + Math.random() * (isPrimary ? 0.44 : 0.22);
      const radSpd = (1.3 + Math.pow(Math.random(), 0.78) * 4.6) * (0.65 + severity * 0.55);
      const loft = (0.75 + Math.random() * 2.8) * (0.55 + severity * 0.55);

      this.spawnDrop(
        ox + Math.cos(ang) * spreadR,
        oy + Math.random() * 0.14,
        oz + Math.sin(ang) * spreadR,
        Math.cos(ang) * radSpd + hvx * 0.38 + vpX * 0.35,
        loft,
        Math.sin(ang) * radSpd + hvz * 0.38 + vpZ * 0.35,
        rad, r, g, b
      );
    }

    const rayCount = isPrimary ? Math.floor(18 + severity * 12) : Math.floor(6 + severity * 5);
    this.painting.rayProjectImpactCone(
      ragdoll, ox, oy + 0.18, oz,
      hvx * 0.35 + vpX * 0.3, -0.35, hvz * 0.35 + vpZ * 0.3,
      severity, r, g, b, spinAngle, spinOmega, rayCount
    );

    // Release clustered viscous paint parcels in inertial world space carrying impact/splash momentum!
    const lobeCount = isPrimary ? (3 + Math.floor(Math.random() * 3)) : 2;
    const lobes = [];
    for (let l = 0; l < lobeCount; l++) {
      lobes.push(Math.random() * Math.PI * 2);
    }
    const streamCount = isPrimary ? (20 + Math.floor(Math.random() * 10)) : (6 + Math.floor(Math.random() * 4));
    for (let i = 0; i < streamCount; i++) {
      const baseAng = Math.random() < 0.78
        ? lobes[Math.floor(Math.random() * lobes.length)] + (Math.random() - 0.5) * 0.95
        : Math.random() * Math.PI * 2;
      const d = (0.04 + Math.pow(Math.random(), 1.35) * (isPrimary ? 0.78 : 0.35));
      const tier = Math.random();
      let kind, wPx, vol, kickSpd;
      if (tier < (isPrimary ? 0.28 : 0.18)) {
        kind = 'band';
        wPx = 30.0 + Math.pow(Math.random(), 1.4) * 58.0;
        vol = 0.95 + Math.random() * 0.65;
        kickSpd = 0.35 + Math.random() * 0.95;
      } else if (tier < 0.68) {
        kind = 'tendril';
        wPx = 8.5 + Math.random() * 17.5;
        vol = 0.65 + Math.random() * 0.75;
        kickSpd = 0.55 + Math.random() * 1.45;
      } else {
        kind = 'filament';
        wPx = 1.8 + Math.random() * 4.0;
        vol = 0.45 + Math.random() * 0.70;
        kickSpd = 0.95 + Math.random() * 2.1;
      }
      this.painting.spawnCentrifugalStream(
        ox + Math.cos(baseAng) * d,
        oz + Math.sin(baseAng) * d,
        hvx * 0.35 + vpX * 0.25 + Math.cos(baseAng) * kickSpd,
        hvz * 0.35 + vpZ * 0.25 + Math.sin(baseAng) * kickSpd,
        spinAngle,
        r, g, b,
        vol,
        wPx,
        kind
      );
    }
  }

  update(dt, spinAngle, spinOmega) {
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
      const prevX = d.x;
      const prevY = d.y;
      const prevZ = d.z;
      d.age += dt;
      d.vy -= heavyGravity * dt;
      d.vx *= drag;
      d.vy *= drag;
      d.vz *= drag;

      d.x += d.vx * dt;
      d.y += d.vy * dt;
      d.z += d.vz * dt;

      // Swept crossing test against raised rotating stage top (STAGE_TOP_Y) so fast downward droplets never tunnel through
      if (d.vy <= 0 && prevY >= STAGE_TOP_Y - 0.04 && d.y <= STAGE_TOP_Y + 0.015) {
        const denom = prevY - d.y;
        const tHit = denom > 1e-5 ? THREE.MathUtils.clamp((prevY - STAGE_TOP_Y) / denom, 0, 1) : 1;
        const hitX = prevX + (d.x - prevX) * tHit;
        const hitZ = prevZ + (d.z - prevZ) * tHit;
        const hitAngle = spinAngle - spinOmega * dt * (1 - tHit);
        const cosH = Math.cos(hitAngle);
        const sinH = Math.sin(hitAngle);
        const hlx = hitX * cosH - hitZ * sinH;
        const hlz = hitX * sinH + hitZ * cosH;
        if (Math.abs(hlx) <= STAGE_HALF && Math.abs(hlz) <= STAGE_HALF) {
          this.painting.paintFloorSplashWorld(
            hitX, hitZ, d.vx, d.vy, d.vz, d.radius, d.r, d.g, d.b, hitAngle, spinOmega, true
          );
          removeAt(i);
          continue;
        }
      }

      if (d.y <= 0.012 || d.age > 3.5) {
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
    console.warn('[spin] WebGL context lost');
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
  const ORBIT_CAM_POS = new THREE.Vector3(-6.0, 6.4, 20.0);
  const TOP_CAM_POS = new THREE.Vector3(0, 25.5, 0.01);
  const DEFAULT_TARGET = new THREE.Vector3(0, STAGE_TOP_Y * 0.5, 0);
  camera.position.copy(ORBIT_CAM_POS);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 2.0;
  controls.maxDistance = 42.0;
  controls.target.copy(DEFAULT_TARGET);
  controls.update();

  // Rapier3D Physics World (120 Hz fixed substep — 1:1 with Pendulum & Drop)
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

  setProgress(18, 'Building raised rotating stage & 3480×3480 canvas...');
  const arena = buildPlaygroundArena(RAPIER, world, scene, { renderer, camera, controls });

  // Rotating thin raised square stage holding the 18m x 18m watercolor paper + paint overlay!
  const turntableGroup = new THREE.Group();
  scene.add(turntableGroup);
  const { stageBody, stageColHandle } = buildThinRotatingStage(RAPIER, world, scene, turntableGroup);

  // Hide flat floor paper shadow (the real 3D raised thin stage casts a crisp architectural shadow!)
  if (arena.shadowEdgeMesh) {
    arena.shadowEdgeMesh.visible = false;
  }
  if (arena.paperMesh) {
    turntableGroup.add(arena.paperMesh);
    arena.paperMesh.position.y = STAGE_TOP_Y + 0.002;
  }

  const painting = new SpinPaintingCanvas(arena.paperTextureCanvas, renderer, scene);
  const fluidDrops = new SpinFluidDroplets(scene, painting);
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
  paintOverlayMesh.position.y = STAGE_TOP_Y + 0.005;
  paintOverlayMesh.receiveShadow = true;
  turntableGroup.add(paintOverlayMesh);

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
          setProgress(pct, `Loading Old Man (${(xhr.loaded / 1048576).toFixed(1)} / ${(xhr.total / 1048576).toFixed(1)} MB)...`);
        }
      },
      (err) => reject(err)
    );
  });

  setProgress(92, 'Loading animations...');
  const clipKeys = [
    'face-up', 'face-down', 'walking',
    'drunk-idle', 'drunk-idle-var1', 'drunk-idle-var2',
    'drunk-walk', 'drunk-walk-backwards', 'drunk-turn',
    'drunk-walking-turn', 'backward-walking-turn',
    'drunk-run-forward', 'drunk-run-backward',
    'drunk-running-left-turn', 'run-backward-arc-right',
    'picking-up',
  ];
  const loadedClips = await Promise.all(clipKeys.map((key) => loadPrebakedClip(`./animations/${key}.json`)));
  const clipMap = {};
  clipKeys.forEach((key, idx) => { clipMap[key] = loadedClips[idx]; });

  // Dynamic palette, turntable state & 1-man-at-a-time drop cycle
  let activeColorHexes = [...DEFAULT_COLORS];
  let activePaperHex = '#faf6ee';
  let spinRpm = 28;
  let spinDir = 1; // +1 CCW, -1 CW
  let spinAngle = 0;
  let prevSpinAngle = 0;
  let spinOmega = 0;
  let targetSpinOmega = 0;
  let spinAlpha = 0;

  let currentDropAgent = null; // The 1 active man on/dropping onto the paper
  const activeAgents = [];     // currentDropAgent + recently cleared agents fading out off the paper
  const ragdollPool = [];
  const thrownCans = [];
  let totalDropped = 0;
  let colorIndex = 0;
  let nextDropDelay = 0.08;
  let paused = false;
  let sessionStarted = false; // Modal dismissed / ready to configure Spin Studio
  let spinRunning = false;    // User pressed GO! -> stage spins & first man drops
  let timeScale = 1.0;        // Slow-mo multiplier: 1.0, 0.5, 0.25, 0.1
  let isTopView = false;

  const _qPart = new THREE.Quaternion();
  const _qRand = new THREE.Quaternion();
  const _qSpinStep = new THREE.Quaternion();
  const _eRand = new THREE.Euler();
  const _vRel = new THREE.Vector3();
  const _vFwd = new THREE.Vector3();
  const _vUpAxis = new THREE.Vector3(0, 1, 0);
  const _vPos = new THREE.Vector3();
  const _vPalmOff = new THREE.Vector3();
  const _vDownGrip = new THREE.Vector3();
  const _vMouth = new THREE.Vector3();
  const _vRimRad = new THREE.Vector3();
  const _qTin = new THREE.Quaternion();
  const _threatPos = new THREE.Vector3();
  const _outDir = new THREE.Vector3();
  const HAND_NAMES = ['leftHand', 'rightHand'];
  const FOOT_NAMES = ['leftFoot', 'rightFoot'];

  const _surfVelOut = { vx: 0, vz: 0, omegaY: 0 };

  function getSurfaceHeightAt(wx, wz) {
    const loc = painting.worldToLocal(wx, wz, spinAngle);
    return (Math.abs(loc.lx) <= STAGE_HALF && Math.abs(loc.lz) <= STAGE_HALF) ? STAGE_TOP_Y : 0.0;
  }

  function getSurfaceVelocityAt(wx, wz) {
    if (Math.abs(spinOmega) < 0.01) return null;
    const loc = painting.worldToLocal(wx, wz, spinAngle);
    if (Math.abs(loc.lx) <= STAGE_HALF && Math.abs(loc.lz) <= STAGE_HALF) {
      // Exact instantaneous rotating-stage surface velocity: v_stage = Omega x r = (w*z, 0, -w*x)
      _surfVelOut.vx = spinOmega * wz;
      _surfVelOut.vz = -spinOmega * wx;
      _surfVelOut.omegaY = spinOmega;
      return _surfVelOut;
    }
    return null;
  }

  function startWalkOffPaper(agent) {
    if (!agent || !agent.ragdoll || !activeAgents.includes(agent)) return;
    const rag = agent.ragdoll;
    const p = rag.parts.pelvis.body.translation();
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
    agent.walkElapsed = 0;
    rag.walkToPoint(exitPos, exitYaw, { preferRun: true });
    if (agent === currentDropAgent && statPhaseEl) {
      statPhaseEl.textContent = 'WALKING OFF';
    }
  }

  function disposeCan(can) {
    if (!can) return;
    if (can.body) {
      try { world.removeRigidBody(can.body); } catch (_) {}
    }
    if (can.mesh) {
      scene.remove(can.mesh);
      const mats = can.mesh.userData?.materials;
      if (mats) for (const m of mats) m.dispose();
    }
  }

  function removeAgent(agent) {
    if (currentDropAgent === agent) currentDropAgent = null;
    const idx = activeAgents.indexOf(agent);
    if (idx !== -1) activeAgents.splice(idx, 1);

    if (agent.heldTin) {
      scene.remove(agent.heldTin.mesh);
      const mats = agent.heldTin.mesh.userData?.materials;
      if (mats) for (const m of mats) m.dispose();
      agent.heldTin = null;
    }

    const rag = agent.ragdoll;
    if (rag) {
      if (rag.colliderToPart) {
        for (const h of rag.colliderToPart.keys()) colliderToAgent.delete(h);
      }
      if (rag.partList) {
        for (let i = 0; i < rag.partList.length; i++) {
          const part = rag.partList[i];
          part.body.setLinvel({ x: 0, y: 0, z: 0 }, false);
          part.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
          part.body.setEnabled(false);
        }
      }
      if (rag.model) rag.model.visible = false;
    }
    if (agent.paintMeshes) {
      for (let m = 0; m < agent.paintMeshes.length; m++) agent.paintMeshes[m].castShadow = false;
    }
    agent.shadowEnabled = false;
    ragdollPool.push(agent);
  }

  /**
   * Releases the held paint tin into a live 5.4 kg dynamic Rapier rigid body on impact,
   * bursting a rich directional splash from its open mouth and letting it spin & pour across the paper!
   */
  function releaseAgentTin(agent, impactSpeed) {
    if (!agent || !agent.heldTin) return;
    const ht = agent.heldTin;
    agent.heldTin = null;

    const spec = ht.colorSpec;
    const mesh = ht.mesh;
    if (mesh.userData?.handle) mesh.userData.handle.rotation.x = 0.88;
    const canPos = mesh.position.clone();
    const canQuat = mesh.quaternion.clone();

    const handBody = agent.ragdoll.parts.rightHand.body;
    const hv = handBody.linvel();
    const vpX = spinOmega * canPos.z;
    const vpZ = -spinOmega * canPos.x;

    // Give the tin crisp impact bounce + turntable fling velocity
    const ang = Math.random() * Math.PI * 2;
    const kick = 1.6 + Math.random() * 2.2;
    const vx = hv.x * 0.55 + vpX * 0.45 + Math.cos(ang) * kick;
    const vy = Math.max(1.4, Math.min(3.6, Math.abs(hv.y) * 0.25 + 1.5 + Math.random() * 1.1));
    const vz = hv.z * 0.55 + vpZ * 0.45 + Math.sin(ang) * kick;

    const spinSign = Math.random() < 0.5 ? 1 : -1;
    const wx = spinSign * (4.0 + Math.random() * 4.5);
    const wy = (Math.random() - 0.5) * 5.0;
    const wz = -spinSign * (4.0 + Math.random() * 4.5);

    const releaseSurfY = getSurfaceHeightAt(canPos.x, canPos.z);
    const canBody = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(canPos.x, Math.max(releaseSurfY + 0.24, canPos.y + 0.08), canPos.z)
        .setRotation({ x: canQuat.x, y: canQuat.y, z: canQuat.z, w: canQuat.w })
        .setLinvel(vx, vy, vz)
        .setAngvel({ x: wx, y: wy, z: wz })
        .setLinearDamping(0.20)
        .setAngularDamping(0.55)
        .setAdditionalSolverIterations(4)
        .setCcdEnabled(true)
        .setCanSleep(false)
    );
    const hullDesc = RAPIER.ColliderDesc.convexHull(TIN_HULL_VERTS) || RAPIER.ColliderDesc.cylinder(0.121, 0.111);
    world.createCollider(
      hullDesc
        .setMass(5.4)
        .setFriction(0.65)
        .setRestitution(0.18)
        .setCollisionGroups(makeCollisionGroups(COLLISION_BITS.world | COLLISION_BITS.head, 0xffff)),
      canBody
    );

    if (thrownCans.length >= 6) {
      disposeCan(thrownCans.shift());
    }

    const severity = THREE.MathUtils.clamp(impactSpeed / 9.0, 0.45, 1.3);
    const remainingVol = Math.max(0.18, ht.paintVolume - (0.28 + severity * 0.10));
    updateTinLiquidVisual(mesh, remainingVol, ht.sloshX, ht.sloshZ);

    thrownCans.push({
      body: canBody,
      mesh,
      materials: mesh.userData?.materials || [],
      colorSpec: spec,
      paintVolume: remainingVol,
      sloshX: ht.sloshX,
      sloshZ: ht.sloshZ,
      sloshVelX: (Math.random() - 0.5) * 6.0,
      sloshVelZ: (Math.random() - 0.5) * 6.0,
      spillAccum: 0,
      age: 0,
      clearedPaper: false,
      fading: false,
      fadeElapsed: 0,
      fadeDuration: 1.8,
    });

    // Eject rich open-mouth paint burst from the released tin!
    _vMouth.set(0, 1, 0).applyQuaternion(canQuat).normalize();
    const mouthX = canPos.x + _vMouth.x * (TIN_HEIGHT * 0.5);
    const mouthY = Math.max(releaseSurfY + 0.16, canPos.y + _vMouth.y * (TIN_HEIGHT * 0.5));
    const mouthZ = canPos.z + _vMouth.z * (TIN_HEIGHT * 0.5);
    const [sr, sg, sb] = spec.rgb;

    const dropCount = Math.floor(95 + severity * 65);
    for (let i = 0; i < dropCount; i++) {
      const tier = Math.random();
      const rad = tier < 0.24 ? (0.017 + Math.random() * 0.016)
        : tier < 0.68 ? (0.009 + Math.random() * 0.011)
        : (0.003 + Math.random() * 0.006);
      const a = Math.random() * Math.PI * 2;
      const spdOut = (1.1 + Math.random() * 3.4) * (0.7 + severity * 0.4);
      fluidDrops.spawnDrop(
        mouthX + Math.cos(a) * 0.08,
        mouthY + Math.random() * 0.08,
        mouthZ + Math.sin(a) * 0.08,
        vx * 0.55 + _vMouth.x * 1.4 + Math.cos(a) * spdOut,
        vy * 0.35 + Math.max(0.4, _vMouth.y * 1.6) + 0.5 + Math.random() * 1.3,
        vz * 0.55 + _vMouth.z * 1.4 + Math.sin(a) * spdOut,
        rad, sr, sg, sb
      );
    }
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
    agent.hasLanded = false;
    agent.landedTime = 0;
    agent.clearedPaper = false;
    agent.scanTimer = 0;
    agent.scanCount = 0;
    agent.needsImpactScan = false;
    agent.splashCooldown = 0;
    agent.standUpCooldown = 0;
    agent.tripCooldown = 0;
    agent.edgeHitCooldown = 0;
    agent.postClearTimer = 0;
    agent.walkElapsed = 0;

    for (let fi = 0; fi < 2; fi++) {
      const fst = agent.feet[FOOT_NAMES[fi]];
      fst.wasPlanted = false;
      fst.lastLx = 999;
      fst.lastLz = 999;
      fst.cooldown = 0;
      fst.r = cr; fst.g = cg; fst.b = cb;
      fst.load = 2.15;
    }
    for (let hi = 0; hi < 2; hi++) {
      const hst = agent.hands[HAND_NAMES[hi]];
      hst.wasInContact = false;
      hst.lastLx = 999;
      hst.lastLz = 999;
      hst.cooldown = 0;
      hst.r = cr; hst.g = cg; hst.b = cb;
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

  function spawnSpinDropMan(override = null) {
    const idx =
      override && Number.isInteger(override.colorIdx)
        ? ((override.colorIdx % activeColorHexes.length) + activeColorHexes.length) % activeColorHexes.length
        : colorIndex % activeColorHexes.length;
    const colorSpec = hexToPaletteSpec(activeColorHexes[idx], idx);
    colorIndex++;
    totalDropped++;

    // Drop near the heart of the spinning turntable (r = 0.55..1.75 m off-center so he lands, gets up & tries to walk off!)
    const dropR = 0.55 + Math.random() * 1.20;
    const dropTheta = Math.random() * Math.PI * 2;
    const dropX = Math.cos(dropTheta) * dropR;
    const dropZ = Math.sin(dropTheta) * dropR;
    const dropY = override && typeof override.dropY === 'number' ? override.dropY : 7.4 + Math.random() * 2.0;
    const dropYaw = Math.random() * Math.PI * 2;
    const dropPos = new THREE.Vector3(dropX, dropY, dropZ);

    let agent = ragdollPool.pop() || null;
    if (agent) {
      resetAgentState(agent, colorSpec);
      const ragdoll = agent.ragdoll;
      for (let i = 0; i < ragdoll.partList.length; i++) {
        ragdoll.partList[i].body.setEnabled(true);
      }
      ragdoll.standUp(dropPos, dropYaw);
      ragdoll.model.visible = true;
    } else {
      const clonedModel = SkeletonUtils.clone(templateFbx);
      const { materials: paintMaterials, meshes: paintMeshes } = coatModelInPaint(clonedModel, colorSpec.hex);
      const [cr, cg, cb] = colorSpec.rgb;

      agent = {
        ragdoll: null,
        colorSpec,
        bodyRgb: [cr, cg, cb],
        paintMaterials,
        paintMeshes,
        heldTin: null,
        fadeDone: false,
        fadeOutStarted: false,
        fadeOutTimer: 0,
        shadowEnabled: false,
        age: 0,
        hasLanded: false,
        landedTime: 0,
        clearedPaper: false,
        scanTimer: 0,
        scanCount: 0,
        needsImpactScan: false,
        splashCooldown: 0,
        standUpCooldown: 0,
        tripCooldown: 0,
        edgeHitCooldown: 0,
        postClearTimer: 0,
        walkElapsed: 0,
        feet: {
          leftFoot: { isLeft: true, wasPlanted: false, lastLx: 999, lastLz: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 2.15 },
          rightFoot: { isLeft: false, wasPlanted: false, lastLx: 999, lastLz: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 2.15 },
        },
        hands: {
          leftHand: { isLeft: true, foreName: 'leftForeArm', wasInContact: false, lastLx: 999, lastLz: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 1.0 },
          rightHand: { isLeft: false, foreName: 'rightForeArm', wasInContact: false, lastLx: 999, lastLz: 999, cooldown: 0, r: cr, g: cg, b: cb, load: 1.0 },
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
          startWalkOffPaper(agent);
        },
      });
      ragdoll.setStandUpClips(clipMap);
      ragdoll.setWetnessSampler((wx, wz) => painting.getFloorWetnessWorld(wx, wz, spinAngle));
      ragdoll.setGroundHeightSampler((wx, wz) => getSurfaceHeightAt(wx, wz));
      ragdoll.setSurfaceVelocitySampler((wx, wz) => getSurfaceVelocityAt(wx, wz));
      scene.add(ragdoll.model);
      for (let m = 0; m < paintMeshes.length; m++) paintMeshes[m].castShadow = false;
      agent.ragdoll = ragdoll;
    }

    const ragdoll = agent.ragdoll;
    for (const h of ragdoll.colliderToPart.keys()) {
      colliderToAgent.set(h, agent);
    }

    // Release straight into dynamic ragdoll physics with organic midair tumble
    ragdoll.goRagdoll(3.0);

    _eRand.set(Math.random() * Math.PI * 2, Math.random() * Math.PI * 2, Math.random() * Math.PI * 2, 'XYZ');
    _qRand.setFromEuler(_eRand);
    const pelT = ragdoll.parts.pelvis.body.translation();
    const pivot = new THREE.Vector3(pelT.x, pelT.y, pelT.z);
    const spinX = (Math.random() - 0.5) * 2.2;
    const spinY = (Math.random() - 0.5) * 2.2;
    const spinZ = (Math.random() - 0.5) * 2.2;
    const driftX = (Math.random() - 0.5) * 0.9;
    const driftZ = (Math.random() - 0.5) * 0.9;

    for (let i = 0; i < ragdoll.partList.length; i++) {
      const part = ragdoll.partList[i];
      const t = part.body.translation();
      const r = part.body.rotation();
      _vRel.set(t.x - pivot.x, t.y - pivot.y, t.z - pivot.z).applyQuaternion(_qRand).add(pivot);
      _qPart.set(r.x, r.y, r.z, r.w).premultiply(_qRand).normalize();

      part.body.setTranslation({ x: _vRel.x, y: _vRel.y, z: _vRel.z }, true);
      part.body.setRotation({ x: _qPart.x, y: _qPart.y, z: _qPart.z, w: _qPart.w }, true);
      part.body.setLinvel({ x: driftX, y: -1.4, z: driftZ }, true);
      part.body.setAngvel(
        {
          x: spinX + (Math.random() - 0.5) * 1.8,
          y: spinY + (Math.random() - 0.5) * 1.8,
          z: spinZ + (Math.random() - 0.5) * 1.8,
        },
        true
      );
      part.prevPos.copy(_vRel);
      part.prevQuat.copy(_qPart);
    }

    // Equip a full open paint tin of his color in his right hand as he drops!
    const tinMesh = buildPaintCanMesh(colorSpec);
    scene.add(tinMesh);
    agent.heldTin = {
      mesh: tinMesh,
      colorSpec,
      paintVolume: 1.0,
      sloshX: 0,
      sloshZ: 0,
      dripCooldown: 0.08,
      handleGripY: tinMesh.userData.handleGripY || 0.216,
    };

    currentDropAgent = agent;
    activeAgents.push(agent);

    if (statDroppedEl) statDroppedEl.textContent = String(totalDropped);
    if (statPhaseEl) statPhaseEl.textContent = 'DROPPING';
    return agent;
  }

  /**
   * Applies realistic rotating record-player surface friction + radial centrifugal fling force
   * to a Rapier rigid body whenever it is over the spinning 18m x 18m paper!
   */
  function applyTurntablePhysicsToBody(body, halfHeight, dt) {
    if (Math.abs(spinOmega) < 0.02) return;
    const pos = body.translation();
    const loc = painting.worldToLocal(pos.x, pos.z, spinAngle);
    if (Math.abs(loc.lx) > STAGE_HALF || Math.abs(loc.lz) > STAGE_HALF) return;

    // Only apply turntable forces when touching / skimming the TOP of the raised stage (never underneath!)
    const clearance = pos.y - STAGE_TOP_Y - halfHeight;
    if (clearance > 0.22 || clearance < -0.14) return;

    const contactW = THREE.MathUtils.clamp(1.0 - clearance / 0.22, 0.15, 1.0);
    const mass = body.mass();
    if (mass <= 0.001) return;

    const lv = body.linvel();
    // Instantaneous paper surface velocity at world (pos.x, pos.z): v_paper = Omega x r = (w * z, 0, -w * x)
    const vpX = spinOmega * pos.z;
    const vpZ = -spinOmega * pos.x;

    // Real Coulomb kinetic friction / wet-paint viscous traction opposing relative slip.
    // Zero fake radial forces: world-frame inertia naturally carries sliding bodies outward when w^2 * r > mu_eff * g.
    const wet = painting.getFloorWetnessWorld(pos.x, pos.z, spinAngle);
    const muEff = THREE.MathUtils.lerp(0.62, 0.12, wet);
    const slipX = vpX - lv.x;
    const slipZ = vpZ - lv.z;
    const slipMag = Math.hypot(slipX, slipZ);
    if (slipMag > 1e-4) {
      const gain = THREE.MathUtils.lerp(5.5, 1.6, wet) * contactW;
      const dvDesired = slipMag * Math.min(1.0, gain * dt);
      const dvMax = muEff * 9.81 * contactW * dt;
      const dv = Math.min(dvDesired, dvMax);
      const scale = dv / slipMag;
      body.applyImpulse(
        {
          x: mass * slipX * scale,
          y: 0,
          z: mass * slipZ * scale,
        },
        true
      );
    }

    // Contact-patch torsional friction torque coupling body yaw toward platter angular velocity
    const av = body.angvel();
    const angSlipY = spinOmega - av.y;
    const yawCouple = THREE.MathUtils.lerp(0.032, 0.008, wet) * contactW;
    body.applyTorqueImpulse({ x: 0, y: mass * angSlipY * yawCouple * dt, z: 0 }, true);
  }

  /**
   * Couples EVERY ragdoll state cleanly to the rotating record-player turntable:
   *  - 'ragdoll' / 'balancing': full 120 Hz tangential friction + outward centrifugal force on all limbs,
   *    plus early stand-up attempt while still on the spinning paper!
   *  - 'blending' / 'getting-up': smoothly rotates his push-up anchor WITH the spinning record + gentle outward creep
   *  - 'walking-back': rotates his footing with the spinning paper + centrifugal radial slide while he frantically
   *    steers outward; high centrifugal G-load triggers Euphoria windmill balancing or flings him off his feet!
   */
  function applyTurntableBehaviorToAgent(agent, dt) {
    const rag = agent.ragdoll;
    const state = rag.state;
    agent.standUpCooldown = Math.max(0, (agent.standUpCooldown || 0) - dt);
    agent.tripCooldown = Math.max(0, (agent.tripCooldown || 0) - dt);
    agent.edgeHitCooldown = Math.max(0, (agent.edgeHitCooldown || 0) - dt);

    const pelPos = rag.parts.pelvis.body.translation();
    const loc = painting.worldToLocal(pelPos.x, pelPos.z, spinAngle);
    const onStage = Math.abs(loc.lx) <= STAGE_HALF && Math.abs(loc.lz) <= STAGE_HALF;
    const onStageTop = onStage && pelPos.y >= STAGE_TOP_Y - 0.05;

    if (!onStageTop) {
      // If he walked/slid off the 46 cm raised stage ledge, drop/stumble immediately (never block on tripCooldown!)
      if (
        !onStage &&
        (state === 'walking-back' || state === 'blending' || state === 'getting-up') &&
        pelPos.y > STAGE_TOP_Y + 0.12
      ) {
        const pelVel = rag.parts.pelvis.body.linvel();
        const chPos = rag.parts.chest.body.translation();
        const span = Math.max(0.1, Math.hypot(chPos.x - pelPos.x, chPos.y - pelPos.y, chPos.z - pelPos.z));
        const torsoUpY = (chPos.y - pelPos.y) / span;
        const horizSpd = Math.hypot(pelVel.x, pelVel.z);
        if (pelPos.y > STAGE_TOP_Y + 0.25 && (horizSpd > 1.8 || torsoUpY < 0.85)) {
          agent.standUpCooldown = 2.6;
          rag.goRagdoll(Math.min(7.5, Math.max(2.2, horizSpd)));
          if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'FLUNG OFF!';
        } else {
          agent.tripCooldown = 1.1;
          const rLen = Math.hypot(pelPos.x, pelPos.z) || 1;
          const vpX = spinOmega * pelPos.z;
          const vpZ = -spinOmega * pelPos.x;
          _outDir.set((pelPos.x / rLen) * 1.8 + vpX * 0.22, 0, (pelPos.z / rLen) * 1.8 + vpZ * 0.22).normalize();
          rag.beginBalancing('leftFoot', _outDir, 1.85);
        }
        return;
      }
      // Once he's off the raised stage onto the concrete studio floor, keep him walking away cleanly if standing!
      if (state === 'standing') startWalkOffPaper(agent);
      return;
    }

    const dTheta = spinOmega * dt;
    const cosD = Math.cos(dTheta);
    const sinD = Math.sin(dTheta);
    const omega2 = spinOmega * spinOmega;
    const absOmega = Math.abs(spinOmega);

    const pelR = Math.hypot(pelPos.x, pelPos.z);
    const aReq = Math.hypot(omega2 * pelR, Math.abs(spinAlpha) * pelR);
    const footWet = painting.getFloorWetnessWorld(pelPos.x, pelPos.z, spinAngle);
    const muFoot = THREE.MathUtils.lerp(0.72, 0.18, footWet);
    const aMax = muFoot * 9.81;

    if (state === 'ragdoll' || state === 'balancing') {
      const list = rag.partList;
      for (let p = 0; p < list.length; p++) {
        const part = list[p];
        const hh = part.standHalfExtentY ?? part.radius ?? 0.08;
        applyTurntablePhysicsToBody(part.body, hh, dt);
      }

      // Prompt him to try getting up only when traction can plausibly support standing up
      const wellInside = Math.abs(loc.lx) < PAPER_HALF - 0.9 && Math.abs(loc.lz) < PAPER_HALF - 0.9;
      if (
        state === 'ragdoll' &&
        agent.hasLanded &&
        agent.landedTime >= 1.15 &&
        agent.standUpCooldown <= 0 &&
        wellInside &&
        pelPos.y < STAGE_TOP_Y + 0.85 &&
        aReq <= aMax * 1.15
      ) {
        if (rag.beginStandUp()) {
          if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'GETTING UP';
        }
      }
      if (state === 'balancing' && agent === currentDropAgent && statPhaseEl) {
        statPhaseEl.textContent = 'SLIPPING!';
      }
      return;
    }

    if (state === 'blending' || state === 'getting-up') {
      if (aReq > aMax * 1.35) {
        agent.standUpCooldown = 2.0;
        rag.goRagdoll(Math.min(6.5, 2.0 + (aReq - aMax) * 0.25));
        if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'SLIPPING!';
        return;
      }
      if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'GETTING UP';
      if (absOmega < 0.02) return;

      // Rigidly rotate his stand-up anchor around (0, 0) WITH the spinning platter
      const ax = rag._alignX * cosD + rag._alignZ * sinD;
      const az = -rag._alignX * sinD + rag._alignZ * cosD;
      rag._alignX = ax;
      rag._alignZ = az;
      rag._alignYaw += dTheta;

      // During 'blending', rotate the snapshotted start/end pose buffers with the stage frame
      if (state === 'blending' && rag._standUpPosStart && rag._standUpPosEnd) {
        _qSpinStep.setFromAxisAngle(_vUpAxis, dTheta);
        const keys = Object.keys(rag._standUpPosStart);
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const ps = rag._standUpPosStart[k];
          const pe = rag._standUpPosEnd[k];
          const sx = ps.x * cosD + ps.z * sinD;
          const sz = -ps.x * sinD + ps.z * cosD;
          ps.x = sx; ps.z = sz;
          const ex = pe.x * cosD + pe.z * sinD;
          const ez = -pe.x * sinD + pe.z * cosD;
          pe.x = ex; pe.z = ez;
          rag._standUpQuatStart[k].premultiply(_qSpinStep);
          rag._standUpQuatEnd[k].premultiply(_qSpinStep);
        }
      }
      return;
    }

    if (state === 'standing') {
      startWalkOffPaper(agent);
      return;
    }

    if (state === 'walking-back') {
      agent.walkElapsed = (agent.walkElapsed || 0) + dt;
      if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'WALKING OFF';

      if (absOmega >= 0.02) {
        // Rigidly transform walk target coordinates with the spinning platter (no synthetic drift)
        const wxNew = rag._walkX * cosD + rag._walkZ * sinD;
        const wzNew = -rag._walkX * sinD + rag._walkZ * cosD;
        rag._walkX = wxNew;
        rag._walkZ = wzNew;
        rag._walkYaw += dTheta;
      }

      // Gently pull ghost walk anchor back toward real pelvis when lagging behind (prevents phantom towing)
      const lagDx = pelPos.x - rag._walkX;
      const lagDz = pelPos.z - rag._walkZ;
      const lagDist = Math.hypot(lagDx, lagDz);
      if (lagDist > 0.14) {
        const pull = Math.min(1, dt * 4.5);
        rag._walkX += lagDx * pull;
        rag._walkZ += lagDz * pull;
      }

      // Steer walk target outward toward the rim (clamped cleanly inside the physical warehouse walls)
      const newR = Math.hypot(rag._walkX, rag._walkZ);
      const nx = newR > 0.08 ? rag._walkX / newR : Math.cos(spinAngle);
      const nz = newR > 0.08 ? rag._walkZ / newR : Math.sin(spinAngle);
      const maxExitX = (arena.warehouseBounds?.halfW ?? 13.6) - 1.1;
      const maxExitZ = (arena.warehouseBounds?.halfL ?? 39.2) - 1.1;
      rag._navTargetPos.set(
        THREE.MathUtils.clamp(nx * PAPER_SIZE * 1.45, -maxExitX, maxExitX),
        0,
        THREE.MathUtils.clamp(nz * PAPER_SIZE * 1.45, -maxExitZ, maxExitZ)
      );
      rag._navTargetYaw = Math.atan2(nx, nz);

      // Torso uprightness & inertial lag checks (catches 45-degree waterski lean during RPM changes)
      const chPos = rag.parts.chest.body.translation();
      const torsoLen = Math.max(0.1, Math.hypot(chPos.x - pelPos.x, chPos.y - pelPos.y, chPos.z - pelPos.z));
      const torsoUpY = (chPos.y - pelPos.y) / torsoLen;

      const pelVel = rag.parts.pelvis.body.linvel();
      const vpX = spinOmega * pelPos.z;
      const vpZ = -spinOmega * pelPos.x;
      const slipVx = pelVel.x - vpX;
      const slipVz = pelVel.z - vpZ;

      if (torsoUpY < 0.78 || lagDist > 0.55 || (agent.walkElapsed > 0.25 && aReq > aMax * 1.45)) {
        // Severely leaned/lagging or traction overwhelmed -> drop to ragdoll preserving exact live momentum
        agent.standUpCooldown = 2.6;
        rag.goRagdoll(Math.min(7.5, 2.2 + Math.max(0, aReq - aMax) * 0.25));
        if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'FLUNG OFF!';
      } else if (
        agent.tripCooldown <= 0 &&
        (torsoUpY < 0.87 || lagDist > 0.32 || (agent.walkElapsed > 0.25 && aReq > aMax))
      ) {
        agent.tripCooldown = 1.2;
        agent.standUpCooldown = 2.0;
        const pelRx = pelR > 0.05 ? pelPos.x / pelR : nx;
        const pelRz = pelR > 0.05 ? pelPos.z / pelR : nz;
        const hasSlipVel = Math.hypot(slipVx, slipVz) > 0.3;
        const dirX = hasSlipVel ? slipVx + pelRx * 0.4 : vpX + pelRx * Math.sqrt(Math.max(0, aReq));
        const dirZ = hasSlipVel ? slipVz + pelRz * 0.4 : vpZ + pelRz * Math.sqrt(Math.max(0, aReq));
        if (Math.hypot(dirX, dirZ) > 0.01) {
          _outDir.set(dirX, 0, dirZ).normalize();
        } else {
          _outDir.set(pelRx, 0, pelRz).normalize();
        }
        rag.beginBalancing('pelvis', _outDir, 1.95);
        if (agent === currentDropAgent && statPhaseEl) statPhaseEl.textContent = 'SLIPPING!';
      }
    }
  }

  function applyCompletedContactScan(result) {
    if (!result || !result.meta || result.meta.cancelled) return;
    const { agent, wx, wz, scanAngle, scanOmega, stampStrength, rgb } = result.meta;
    const picked = painting.stampBodyContactScan(result.pixels, wx, wz, scanAngle, scanOmega, rgb, stampStrength);
    if (picked && agent && activeAgents.includes(agent)) {
      const mixedBody = mixPigments(agent.bodyRgb[0], agent.bodyRgb[1], agent.bodyRgb[2], picked.r, picked.g, picked.b, 0.20);
      agent.bodyRgb[0] = mixedBody.r;
      agent.bodyRgb[1] = mixedBody.g;
      agent.bodyRgb[2] = mixedBody.b;
    }
  }

  function updatePaintingAndTins(dt, interpAlpha) {
    // 0. Harvest completed async WebGL2 PBO depth scan from previous frame
    const completed = contactScanner.pollCompletedScan();
    if (completed) applyCompletedContactScan(completed);

    // 1. Update held paint tin suspended from the falling man's right hand + midair trail drips
    for (let i = 0; i < activeAgents.length; i++) {
      const agent = activeAgents[i];
      agent.splashCooldown = Math.max(0, agent.splashCooldown - dt);

      if (agent.heldTin) {
        const ht = agent.heldTin;
        const handPart = agent.ragdoll.parts.rightHand;
        agent.ragdoll._getPartInterpolatedPose(handPart, interpAlpha, _vPos, _qTin);
        _vPalmOff.set(-0.04, -0.02, 0.02).applyQuaternion(_qTin);
        const gx = _vPos.x + _vPalmOff.x;
        const gy = _vPos.y + _vPalmOff.y;
        const gz = _vPos.z + _vPalmOff.z;
        _vDownGrip.set(0, -ht.handleGripY, 0).applyQuaternion(_qTin);
        const tinX = gx + _vDownGrip.x;
        const tinZ = gz + _vDownGrip.z;
        const tinSurfY = getSurfaceHeightAt(tinX, tinZ);
        ht.mesh.position.set(tinX, Math.max(tinSurfY + 0.14, gy + _vDownGrip.y), tinZ);
        ht.mesh.quaternion.copy(_qTin);

        // Live midair drips sloshing out of the falling open paint tin!
        ht.dripCooldown -= dt;
        if (ht.dripCooldown <= 0 && ht.paintVolume > 0.25) {
          const hv = handPart.body.linvel();
          const [sr, sg, sb] = ht.colorSpec.rgb;
          fluidDrops.spawnDrop(
            ht.mesh.position.x + (Math.random() - 0.5) * 0.08,
            ht.mesh.position.y + 0.08,
            ht.mesh.position.z + (Math.random() - 0.5) * 0.08,
            hv.x * 0.8 + (Math.random() - 0.5) * 0.7,
            hv.y * 0.65 + 0.5,
            hv.z * 0.8 + (Math.random() - 0.5) * 0.7,
            0.006 + Math.random() * 0.008,
            sr, sg, sb
          );
          ht.dripCooldown = 0.045 + Math.random() * 0.04;
        }
      }

      // 2. Async 3D body floor-contact scan while tumbling/lying/pushing up on the raised stage paper!
      const state = agent.ragdoll.state;
      if (!agent.clearedPaper && (state === 'ragdoll' || state === 'blending') && agent.scanCount < 14 && !contactScanner.hasPending()) {
        const pelT = agent.ragdoll.parts.pelvis.body.translation();
        const chT = agent.ragdoll.parts.chest.body.translation();
        const nearFloor = (pelT.y >= STAGE_TOP_Y - 0.08 && pelT.y < STAGE_TOP_Y + 0.78) ||
                          (chT.y >= STAGE_TOP_Y - 0.08 && chT.y < STAGE_TOP_Y + 0.78);
        agent.scanTimer -= dt;
        if (nearFloor && (agent.needsImpactScan || agent.scanTimer <= 0)) {
          const wx = (pelT.x + chT.x) * 0.5;
          const wz = (pelT.z + chT.z) * 0.5;
          const stampStrength = agent.needsImpactScan ? 0.94 : Math.max(0.34, 0.72 - agent.scanCount * 0.03);
          agent.ragdoll.model.updateMatrixWorld(true);
          const immediate = contactScanner.beginScanRagdoll(agent.ragdoll.model, wx, wz, {
            agent,
            wx,
            wz,
            scanAngle: spinAngle,
            scanOmega: spinOmega,
            stampStrength,
            rgb: [agent.bodyRgb[0], agent.bodyRgb[1], agent.bodyRgb[2]],
            cancelled: false,
          });
          if (immediate) applyCompletedContactScan(immediate);
          agent.needsImpactScan = false;
          agent.scanCount++;
          agent.scanTimer = 0.16;
        }
      }

      // 2b. Anatomical bare HANDPRINTS on the rotating paper when pushing himself up!
      if (!agent.clearedPaper && (state === 'blending' || state === 'getting-up' || state === 'ragdoll')) {
        for (let hi = 0; hi < 2; hi++) {
          const handName = HAND_NAMES[hi];
          const hst = agent.hands[handName];
          hst.cooldown = Math.max(0, hst.cooldown - dt);
          const part = agent.ragdoll.parts[handName];
          const forePart = agent.ragdoll.parts[hst.foreName];
          if (!part) continue;
          const pos = part.body.translation();
          const rot = part.body.rotation();
          const halfY = part.standHalfExtentY ?? part.radius ?? 0.026;
          _qPart.set(rot.x, rot.y, rot.z, rot.w);
          _vFwd.set(0, -1, 0).applyQuaternion(_qPart);
          const handRelY = pos.y - STAGE_TOP_Y - halfY;
          const inFlatContact = (handRelY < 0.055 && handRelY > -0.10) && (_vFwd.y <= -0.84);
          if (inFlatContact) {
            const hLoc = painting.worldToLocal(pos.x, pos.z, spinAngle);
            const hDist = Math.hypot(hLoc.lx - hst.lastLx, hLoc.lz - hst.lastLz);
            if (hst.load > 0.08 && (!hst.wasInContact || (hDist > 0.22 && hst.cooldown <= 0))) {
              let fdx = 0, fdz = 1;
              if (forePart) {
                const fp = forePart.body.translation();
                const dx = pos.x - fp.x, dz = pos.z - fp.z;
                if (dx * dx + dz * dz > 0.0009) { fdx = dx; fdz = dz; }
              }
              painting.stampHandprintWorld(pos.x, pos.z, fdx, fdz, hst.isLeft, hst.load, hst.r, hst.g, hst.b, spinAngle);
              hst.load *= 0.68;
              hst.lastLx = hLoc.lx;
              hst.lastLz = hLoc.lz;
              hst.cooldown = 0.26;
            }
          }
          hst.wasInContact = inFlatContact;
        }
      }

      // 2c. Anatomical bare FOOTPRINTS on the rotating paper while trying to walk/balance off!
      if (!agent.clearedPaper && (state === 'walking-back' || state === 'balancing' || state === 'standing')) {
        for (let fi = 0; fi < 2; fi++) {
          const footName = FOOT_NAMES[fi];
          const fst = agent.feet[footName];
          fst.cooldown = Math.max(0, fst.cooldown - dt);
          const part = agent.ragdoll.parts[footName];
          if (!part) continue;
          const pos = part.body.translation();
          const rot = part.body.rotation();
          const halfY = part.standHalfExtentY ?? 0.04;
          _qPart.set(rot.x, rot.y, rot.z, rot.w);
          _vFwd.set(0, -1, 0).applyQuaternion(_qPart);
          const footRelY = pos.y - STAGE_TOP_Y - halfY;
          const inContact = (footRelY < 0.060 && footRelY > -0.10) && (_vFwd.y <= -0.74);
          if (inContact) {
            const fLoc = painting.worldToLocal(pos.x, pos.z, spinAngle);
            const wet = painting.sampleWetLocal(fLoc.lx, fLoc.lz);
            if (wet && wet.amt > 0.24) {
              const pickup = wet.amt >= 0.30 ? Math.min(2.45, wet.amt * 2.55) : Math.min(1.15, wet.amt * 1.25);
              if (Math.abs(wet.r - fst.r) + Math.abs(wet.g - fst.g) + Math.abs(wet.b - fst.b) > 32) {
                const pm = mixPigments(fst.r, fst.g, fst.b, wet.r, wet.g, wet.b, Math.min(0.65, wet.amt * 0.65));
                fst.r = pm.r; fst.g = pm.g; fst.b = pm.b;
              }
              fst.load = Math.min(2.45, Math.max(fst.load, pickup));
            }
            const stepDist = Math.hypot(fLoc.lx - fst.lastLx, fLoc.lz - fst.lastLz);
            if (fst.load > 0.05 && (!fst.wasPlanted || (stepDist > 0.22 && fst.cooldown <= 0))) {
              _vFwd.set(0, 0, 1).applyQuaternion(_qPart);
              painting.stampFootprintWorld(pos.x, pos.z, _vFwd.x, _vFwd.z, fst.isLeft, fst.load, fst.r, fst.g, fst.b, spinAngle);
              fst.load = Math.max(0, fst.load * 0.905 - 0.008);
              fst.lastLx = fLoc.lx;
              fst.lastLz = fLoc.lz;
              fst.cooldown = 0.16;
            }
          }
          fst.wasPlanted = inContact;
        }
      } else {
        agent.feet.leftFoot.wasPlanted = false;
        agent.feet.rightFoot.wasPlanted = false;
      }
    }

    // 3. Sync tumbling released paint tins: pour spiraling wet paint ribbons while spinning on the paper!
    for (let i = thrownCans.length - 1; i >= 0; i--) {
      const can = thrownCans[i];
      can.age += dt;
      const t = can.body.translation();
      const r = can.body.rotation();
      let cy = t.y;
      if (cy < 0.05) {
        cy = 0.125;
        can.body.setTranslation({ x: t.x, y: cy, z: t.z }, true);
      }
      can.mesh.position.set(t.x, cy, t.z);
      can.mesh.quaternion.set(r.x, r.y, r.z, r.w);

      const loc = painting.worldToLocal(t.x, t.z, spinAngle);
      const onPaper = Math.abs(loc.lx) <= PAPER_HALF && Math.abs(loc.lz) <= PAPER_HALF;

      if (can.paintVolume > 0.03) {
        _qTin.set(r.x, r.y, r.z, r.w);
        _vMouth.set(0, 1, 0).applyQuaternion(_qTin).normalize();
        const tiltSin = Math.sqrt(Math.max(0, 1.0 - _vMouth.y * _vMouth.y));
        const isTilted = _vMouth.y < 0.72;
        if (isTilted) {
          const lv = can.body.linvel();
          const av = can.body.angvel();
          const spinSpd = Math.hypot(av.x, av.y, av.z);
          const pourRate = (0.35 + tiltSin * 0.95 + Math.min(1.2, spinSpd * 0.12)) * dt;
          can.spillAccum += pourRate;
          const mouthX = t.x + _vMouth.x * (TIN_HEIGHT * 0.5);
          const mouthY = Math.max(0.06, cy + _vMouth.y * (TIN_HEIGHT * 0.5));
          const mouthZ = t.z + _vMouth.z * (TIN_HEIGHT * 0.5);
          const [sr, sg, sb] = can.colorSpec.rgb;

          while (can.spillAccum >= 0.045 && can.paintVolume > 0.02) {
            can.spillAccum -= 0.045;
            can.paintVolume = Math.max(0, can.paintVolume - 0.018);

            if (mouthY < STAGE_TOP_Y + 0.24 && mouthY >= STAGE_TOP_Y - 0.08 && onPaper) {
              // Pour directly onto the spinning raised stage paper & seed inertial world-frame paint stream!
              painting.paintFloorSplashWorld(
                mouthX, mouthZ, lv.x, -1.8, lv.z, 0.016 + Math.random() * 0.014,
                sr, sg, sb, spinAngle, spinOmega, false
              );
              const pourRoll = Math.random();
              const pourKind = pourRoll < 0.42 ? 'band' : pourRoll < 0.80 ? 'tendril' : 'filament';
              const pourW = pourKind === 'band'
                ? (28.0 + Math.random() * 44.0)
                : pourKind === 'tendril'
                  ? (9.0 + Math.random() * 16.0)
                  : (2.2 + Math.random() * 3.8);
              painting.spawnCentrifugalStream(
                mouthX + (Math.random() - 0.5) * 0.08,
                mouthZ + (Math.random() - 0.5) * 0.08,
                lv.x * 0.65 + _vMouth.x * 0.65,
                lv.z * 0.65 + _vMouth.z * 0.65,
                spinAngle,
                sr, sg, sb,
                0.95 + Math.random() * 0.65,
                pourW,
                pourKind
              );
            } else {
              // Sling ballistic 3D droplets from the tumbling mouth!
              _vRimRad.set((Math.random() - 0.5) * 1.4, 0.2 + Math.random() * 0.6, (Math.random() - 0.5) * 1.4);
              fluidDrops.spawnDrop(
                mouthX, mouthY, mouthZ,
                lv.x * 0.7 + _vMouth.x * 1.3 + _vRimRad.x,
                Math.max(0.2, lv.y * 0.4 + _vRimRad.y),
                lv.z * 0.7 + _vMouth.z * 1.3 + _vRimRad.z,
                0.008 + Math.random() * 0.012,
                sr, sg, sb
              );
            }
          }
          updateTinLiquidVisual(can.mesh, can.paintVolume, can.sloshX, can.sloshZ);
        }
      }

      if (!onPaper && !can.clearedPaper) {
        can.clearedPaper = true;
      }
      if (!can.fading && (can.clearedPaper || can.age > 5.5)) {
        can.fading = true;
        for (const m of can.materials) { m.transparent = true; m.needsUpdate = true; }
      }
      if (can.fading) {
        can.fadeElapsed += dt;
        const alpha = Math.max(0, 1.0 - can.fadeElapsed / can.fadeDuration);
        for (const m of can.materials) {
          m.opacity = alpha;
          m.depthWrite = alpha > 0.5;
        }
        if (alpha <= 0.01) {
          disposeCan(can);
          thrownCans.splice(i, 1);
        }
      }
    }
  }

  // =========================================================================
  // PHOTOSHOP-STYLE STUDIO COLOR SELECTOR & 3-MODE SWITCHER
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
  const cpModePicker = document.getElementById('cp-mode-picker');
  const cpModeBtns = cpModePicker ? Array.from(cpModePicker.querySelectorAll('.cp-mode-btn')) : [];

  let selectedStartupMode = 'spin';
  let paperLayerCount = 1;
  const cpState = { isOpen: false, activeSlot: 0, h: 0, s: 0.85, v: 0.88 };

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
      btn.addEventListener('click', () => openColorModal(idx, sessionStarted ? 'Done' : 'Start Spin Painting'));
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
    paperChip.addEventListener('click', () => openColorModal(-1, sessionStarted ? 'Done' : 'Start Spin Painting'));
    hudPaletteRow.appendChild(paperChip);
  }

  function drawCpHueBar() {
    const w = cpHueCanvas.width, h = cpHueCanvas.height;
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
    const w = cpSvCanvas.width, h = cpSvCanvas.height;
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
    if (cpState.activeSlot === -1) applyPaperColor(hex);
    else if (cpState.activeSlot >= 0 && cpState.activeSlot < activeColorHexes.length) activeColorHexes[cpState.activeSlot] = hex;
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
      btn.innerHTML = `<span class="cp-slot-swatch" style="background:${hex}"></span><span class="cp-slot-name">Color ${idx + 1}</span><span class="cp-slot-hex">${hex.toUpperCase()}</span>`;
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
          if (cpState.activeSlot >= activeColorHexes.length) cpState.activeSlot = activeColorHexes.length - 1;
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
    cpState.h = hsv.h; cpState.s = hsv.s; cpState.v = hsv.v;
    syncPickerFromHsv(false);
  }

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
          : selectedStartupMode === 'drop'
            ? 'Start Drop Painting'
            : 'Set Up Spin Studio';
    }
  }
  cpModeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      selectedStartupMode =
        btn.dataset.mode === 'pendulum' ? 'pendulum' : btn.dataset.mode === 'drop' ? 'drop' : 'spin';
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
    if (cardEl) cardEl.style.maxHeight = `calc(100vh - ${topPx + 16}px)`;
  }
  window.addEventListener('resize', () => { if (cpState.isOpen) syncDockedTopOffset(); });
  const _spinControlsEl = document.getElementById('controls');
  if (_spinControlsEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => { if (cpState.isOpen) syncDockedTopOffset(); }).observe(_spinControlsEl);
  }

  function openColorModal(slotIdx = 0, btnLabel = 'Done', { allowModeSelect = false } = {}) {
    cpState.isOpen = true;
    if (cpModePicker) cpModePicker.classList.toggle('hidden', !allowModeSelect);
    if (allowModeSelect) syncModeButtons();
    else if (cpStartBtn) cpStartBtn.textContent = btnLabel;
    syncDockedTopOffset();
    if (cpOverlay) cpOverlay.classList.remove('hidden');
    loadSlotIntoPicker(slotIdx);
  }

  async function closeColorModal() {
    if (!sessionStarted && (selectedStartupMode === 'pendulum' || selectedStartupMode === 'drop')) {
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
      window.location.href = selectedStartupMode === 'pendulum' ? './index.html?transfer=1' : './drop.html?transfer=1';
      return;
    }
    cpState.isOpen = false;
    const firstClose = !sessionStarted;
    sessionStarted = true;
    if (cpOverlay) cpOverlay.classList.add('hidden');
    if (firstClose && !spinRunning) {
      if (statPhaseEl) statPhaseEl.textContent = 'READY';
      showToast('Set RPM, Slow-Mo & Colours, then press GO!');
    }
  }

  let draggingSv = false;
  function updateSvFromPointer(e) {
    const rect = cpSvCanvas.getBoundingClientRect();
    cpState.s = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    cpState.v = 1 - Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    syncPickerFromHsv(true);
  }
  cpSvCanvas.addEventListener('pointerdown', (e) => { draggingSv = true; cpSvCanvas.setPointerCapture(e.pointerId); updateSvFromPointer(e); });
  cpSvCanvas.addEventListener('pointermove', (e) => { if (draggingSv) updateSvFromPointer(e); });
  cpSvCanvas.addEventListener('pointerup', () => { draggingSv = false; });
  cpSvCanvas.addEventListener('pointercancel', () => { draggingSv = false; });

  let draggingHue = false;
  function updateHueFromPointer(e) {
    const rect = cpHueCanvas.getBoundingClientRect();
    cpState.h = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) * 359.9;
    syncPickerFromHsv(true);
  }
  cpHueCanvas.addEventListener('pointerdown', (e) => { draggingHue = true; cpHueCanvas.setPointerCapture(e.pointerId); updateHueFromPointer(e); });
  cpHueCanvas.addEventListener('pointermove', (e) => { if (draggingHue) updateHueFromPointer(e); });
  cpHueCanvas.addEventListener('pointerup', () => { draggingHue = false; });
  cpHueCanvas.addEventListener('pointercancel', () => { draggingHue = false; });

  if (cpAddColorBtn) {
    cpAddColorBtn.addEventListener('click', () => {
      if (activeColorHexes.length >= MAX_PALETTE_COLORS) {
        showToast(`Maximum ${MAX_PALETTE_COLORS} colours per palette`);
        return;
      }
      const rgb = hsvToRgb(Math.floor(Math.random() * 360), 0.85, 0.90);
      activeColorHexes.push(rgbToHex(rgb.r, rgb.g, rgb.b));
      loadSlotIntoPicker(activeColorHexes.length - 1);
      if (cpSlotsList) cpSlotsList.scrollTop = cpSlotsList.scrollHeight;
    });
  }
  if (cpPaperSlotBtn) cpPaperSlotBtn.addEventListener('click', () => loadSlotIntoPicker(-1));
  if (cpPresetSelect) {
    cpPresetSelect.innerHTML = COLOR_PRESETS.map((p, idx) => `<option value="${idx}">${p.name}</option>`).join('');
    cpPresetSelect.addEventListener('change', () => {
      const preset = COLOR_PRESETS[Number(cpPresetSelect.value)];
      if (!preset) return;
      activeColorHexes = [...preset.tins];
      applyPaperColor(preset.paper);
      loadSlotIntoPicker(cpState.activeSlot === -1 ? -1 : Math.min(cpState.activeSlot, activeColorHexes.length - 1));
    });
  }
  cpHexInput.addEventListener('input', () => {
    const rgb = hexToRgb(cpHexInput.value);
    if (!rgb) return;
    const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
    cpState.h = hsv.h; cpState.s = hsv.s; cpState.v = hsv.v;
    syncPickerFromHsv(true);
  });
  const onRgbChange = () => {
    const hsv = rgbToHsv(
      Math.max(0, Math.min(255, parseInt(cpRInput.value, 10) || 0)),
      Math.max(0, Math.min(255, parseInt(cpGInput.value, 10) || 0)),
      Math.max(0, Math.min(255, parseInt(cpBInput.value, 10) || 0))
    );
    cpState.h = hsv.h; cpState.s = hsv.s; cpState.v = hsv.v;
    syncPickerFromHsv(true);
  };
  cpRInput.addEventListener('input', onRgbChange);
  cpGInput.addEventListener('input', onRgbChange);
  cpBInput.addEventListener('input', onRgbChange);
  if (cpStartBtn) cpStartBtn.addEventListener('click', closeColorModal);
  if (cpOverlay) cpOverlay.addEventListener('click', (e) => { if (e.target === cpOverlay && sessionStarted) closeColorModal(); });

  drawCpHueBar();
  applyPaperColor(activePaperHex);
  renderHudPalette();

  // =========================================================================
  // SPIN STUDIO CONTROLS, RPM SLIDER & PAPER TRANSFER TO PENDULUM / DROP
  // =========================================================================
  const controlsPanel = document.getElementById('controls');
  const btnCollapse = document.getElementById('btn-collapse');
  const btnDownload = document.getElementById('btn-download');
  const btnColors = document.getElementById('btn-colors');
  const btnTransferPendulum = document.getElementById('btn-transfer-pendulum');
  const btnTransferDrop = document.getElementById('btn-transfer-drop');
  const slRpm = document.getElementById('sl-rpm');
  const valRpm = document.getElementById('val-rpm');
  const btnSpinDir = document.getElementById('btn-spin-dir');
  const slViscosity = document.getElementById('sl-viscosity');
  const valViscosity = document.getElementById('val-viscosity');
  const valSlomo = document.getElementById('val-slomo');
  const speedBtns = Array.from(document.querySelectorAll('#spin-speed-group .spin-speed-btn'));
  const btnGo = document.getElementById('btn-go');
  const btnPause = document.getElementById('btn-pause');
  const btnClear = document.getElementById('btn-clear');
  const chkTopView = document.getElementById('chk-top-view');

  function updateSpinOmega(immediate = false) {
    targetSpinOmega = (paused || !spinRunning) ? 0 : spinDir * (spinRpm * Math.PI * 2) / 60;
    if (immediate || paused || !spinRunning) {
      spinOmega = targetSpinOmega;
      spinAlpha = 0;
    }
    if (valRpm) valRpm.textContent = `${spinRpm} RPM`;
    if (btnSpinDir) btnSpinDir.textContent = spinDir > 0 ? 'CCW' : 'CW';
  }
  updateSpinOmega(true);

  function updatePaintViscosityFromSlider() {
    if (!slViscosity) return;
    const u = THREE.MathUtils.clamp((Number(slViscosity.value) || 0) / 100, 0, 1);
    const nu = 1.2e-5 * Math.pow(16, u);
    painting.setPaintViscosity(nu);
    if (valViscosity) {
      valViscosity.textContent = u < 0.28 ? 'Fluid' : u < 0.62 ? 'Gloss' : 'Thick';
    }
  }
  updatePaintViscosityFromSlider();
  if (slViscosity) {
    slViscosity.addEventListener('input', updatePaintViscosityFromSlider);
  }

  function setTimeScale(scale, announce = false) {
    timeScale = THREE.MathUtils.clamp(Number(scale) || 1.0, 0.1, 1.0);
    if (valSlomo) {
      valSlomo.textContent = timeScale >= 0.99 ? '1.0×' : `${timeScale}×`;
    }
    speedBtns.forEach((b) => {
      const s = parseFloat(b.dataset.scale);
      b.classList.toggle('active', Math.abs(s - timeScale) < 0.01);
    });
    if (announce) {
      showToast(timeScale < 0.99 ? `Slow-Mo ${timeScale}×` : 'Normal Speed (1.0×)');
    }
  }
  setTimeScale(1.0, false);

  speedBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      setTimeScale(parseFloat(btn.dataset.scale), true);
    });
  });

  function startSpinSession() {
    if (spinRunning) return;
    sessionStarted = true;
    spinRunning = true;
    paused = false;
    nextDropDelay = 0.05;
    updateSpinOmega(true);
    if (btnGo) btnGo.classList.add('hidden');
    if (btnPause) {
      btnPause.classList.remove('hidden');
      btnPause.innerHTML = 'Pause <kbd>Space</kbd>';
    }
    if (statPhaseEl) statPhaseEl.textContent = 'STARTING';
    showToast(`GO! ${spinRpm} RPM ${spinDir > 0 ? 'CCW' : 'CW'}${timeScale < 0.99 ? ` · Slow-Mo ${timeScale}×` : ''}`);
  }

  if (btnGo) {
    btnGo.addEventListener('click', startSpinSession);
  }

  if (slRpm) {
    slRpm.addEventListener('input', () => {
      spinRpm = Number(slRpm.value) || 0;
      updateSpinOmega(false);
    });
  }
  if (btnSpinDir) {
    btnSpinDir.addEventListener('click', () => {
      spinDir = -spinDir;
      updateSpinOmega(false);
      showToast(spinDir > 0 ? 'Spinning Counter-Clockwise' : 'Spinning Clockwise');
    });
  }
  if (btnCollapse && controlsPanel) {
    btnCollapse.addEventListener('click', () => {
      const collapsed = controlsPanel.classList.toggle('collapsed');
      btnCollapse.textContent = collapsed ? '+' : '−';
      btnCollapse.title = collapsed ? 'Expand panel' : 'Collapse panel';
    });
  }

  function togglePause() {
    if (!spinRunning) {
      startSpinSession();
      return;
    }
    paused = !paused;
    updateSpinOmega();
    if (btnPause) btnPause.innerHTML = paused ? 'Resume <kbd>Space</kbd>' : 'Pause <kbd>Space</kbd>';
    showToast(paused ? 'Spin & drops paused' : 'Spin & drops resumed');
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

  function clearCanvasAndScene() {
    contactScanner.cancelPending();
    painting.clear();
    fluidDrops.clear();
    paperLayerCount = 1;
    showToast('Canvas cleared');
  }

  function wireSpinTransfer(btnEl, targetUrl, label) {
    if (!btnEl) return;
    btnEl.addEventListener('click', async () => {
      const wasPaused = paused;
      paused = true;
      updateSpinOmega();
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
          fromMode: 'spin',
          layerCount: paperLayerCount + 1,
          hasPaint: true,
          autoStart: true,
        });
        window.location.href = targetUrl;
      } catch (err) {
        console.error(`Failed to transfer paper to ${label}:`, err);
        showToast('Transfer failed — please try again');
        paused = wasPaused;
        updateSpinOmega();
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
    });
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
            { name: 'Mode', value: 'Spin Studio' },
            { name: 'Dropped', value: String(totalDropped) },
            { name: 'Turntable Speed', value: `${spinRpm} RPM ${spinDir > 0 ? 'CCW' : 'CW'}` },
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
  if (btnColors) btnColors.addEventListener('click', () => openColorModal(cpState.activeSlot, sessionStarted ? 'Done' : 'Start Spin Painting', { allowModeSelect: !sessionStarted }));
  wireSpinTransfer(btnTransferPendulum, './index.html?transfer=1', 'Pendulum Lab');
  wireSpinTransfer(btnTransferDrop, './drop.html?transfer=1', 'Drop Studio');

  const aiDirector = initAiDirector({
    mode: 'spin',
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
        mode: 'spin',
        layerCount: paperLayerCount,
      });
    },
    clearAutosave: async () => {
      clearCanvasAndScene();
      await clearCanvasAutosave();
    },
    getCanvas: () => painting.colorCanvas,
    isStudioReady: () => sessionStarted && !cpState.isOpen,
    onDirectorActiveChange: (active) => {
      if (active && (!sessionStarted || cpState.isOpen)) {
        selectedStartupMode = 'spin';
        closeColorModal();
      }
    },
    executeMove: (move, onComplete) => {
      spinRpm = move.spinRpm;
      spinDir = move.spinDir;
      if (valRpmEl) valRpmEl.textContent = `${spinRpm} RPM`;
      if (typeof move.viscosity === 'number' && Number.isFinite(move.viscosity)) {
        const u = THREE.MathUtils.clamp(move.viscosity, 0, 1);
        const nu = 1.2e-5 * Math.pow(16, u);
        painting.setPaintViscosity(nu);
        if (slViscosity) slViscosity.value = String(Math.round(u * 100));
        if (valViscosity) {
          valViscosity.textContent = u < 0.28 ? 'Fluid' : u < 0.62 ? 'Gloss' : 'Thick';
        }
      }
      if (!spinRunning) startSpinSession();
      else updateSpinOmega(false);

      const dropY = 5.5 + move.force * 5.5;
      const agent = spawnSpinDropMan({ colorIdx: move.colorIdx, dropY });
      const impactSpeed = Math.sqrt(2 * 9.81 * dropY);
      setTimeout(() => {
        const pel = agent?.ragdoll?.parts?.pelvis?.body?.translation?.();
        const launchDist = pel ? Math.hypot(pel.x, pel.z) : 3.0;
        onComplete({ impactSpeed, launchDist });
      }, 4500);
    },
    transferToMode: async (targetMode) => {
      const targetUrl = targetMode === 'drop' ? './drop.html?transfer=1' : './index.html?transfer=1';
      paused = true;
      updateSpinOmega();
      await new Promise((r) => requestAnimationFrame(r));
      const { colorBlob, bumpBlob } = await painting.exportTransferBlobs();
      await savePaperTransfer({
        colorBlob,
        bumpBlob,
        paperHex: activePaperHex,
        palette: activeColorHexes.slice(0, 8),
        fromMode: 'spin',
        layerCount: paperLayerCount + 1,
        hasPaint: true,
        autoStart: true,
      });
      window.location.href = targetUrl;
    },
  });
  if (btnPause) btnPause.addEventListener('click', togglePause);
  if (btnClear) btnClear.addEventListener('click', clearCanvasAndScene);
  if (chkTopView) chkTopView.addEventListener('change', () => setTopView(chkTopView.checked));

  window.addEventListener('keydown', (e) => {
    if (mintModal.isOpen()) return;
    if (cpState.isOpen) {
      if (e.key === 'Escape' && sessionStarted) closeColorModal();
      else if (e.key === 'Enter' && (!e.target || (e.target.tagName !== 'INPUT' && e.target.tagName !== 'TEXTAREA'))) {
        e.preventDefault();
        closeColorModal();
      }
      return;
    }
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.code === 'Space') { e.preventDefault(); togglePause(); }
    else if (e.key === 's' || e.key === 'S') setTimeScale(timeScale < 0.99 ? 1.0 : 0.25, true);
    else if (e.key === 'p' || e.key === 'P') openColorModal(cpState.activeSlot, 'Done');
    else if (e.key === 'c' || e.key === 'C') clearCanvasAndScene();
    else if (e.key === 'v' || e.key === 'V') setTopView(!isTopView);
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // Check for incoming lossless 3480x3480 paper transfer from Pendulum Lab, Drop Studio, or Setup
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
    if (incomingTransfer.paperHex) applyPaperColor(incomingTransfer.paperHex);
    paperLayerCount = incomingTransfer.layerCount || 2;
    renderHudPalette();

    if (incomingTransfer.hasPaint && incomingTransfer.colorBlob) {
      const [colorImg, bumpImg] = await Promise.all([
        blobToDrawable(incomingTransfer.colorBlob),
        blobToDrawable(incomingTransfer.bumpBlob),
      ]);
      painting.importPaperLayer(colorImg, bumpImg);
      painting.flushTexture(performance.now(), true);
      if (colorImg && typeof colorImg.close === 'function') colorImg.close();
      if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
      const srcName = incomingTransfer.fromMode === 'drop' ? 'Drop Studio' : 'Pendulum Lab';
      showToast(`Paper transferred from ${srcName} (Layer ${paperLayerCount}) — adjust settings & press GO!`);
    } else {
      showToast('Spin Studio ready — set RPM & press GO!');
    }
    setProgress(100, 'Ready!');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
    if (statPhaseEl) statPhaseEl.textContent = 'READY';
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
        painting.flushTexture(performance.now(), true);
        if (colorImg && typeof colorImg.close === 'function') colorImg.close();
        if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
      }
    } catch (err) {
      console.warn('Could not restore saved canvas:', err);
    }
    setProgress(100, 'Ready!');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
    if (statPhaseEl) statPhaseEl.textContent = 'READY';
  }

  // =========================================================================
  // MAIN 120 HZ PHYSICS + SPINNING TURNTABLE RENDER LOOP
  // =========================================================================
  const IMPACT_SLOMO_DURATION = 1.90;
  const IMPACT_SLOMO_RAMPOUT = 0.70;
  let impactSloMoTimer = 0;
  let currentTimeScale = 1.0;
  let prevTime = performance.now();
  let physicsAccum = 0;

  function animate(now) {
    requestAnimationFrame(animate);
    const rawDt = Math.min(0.05, (now - prevTime) / 1000);
    prevTime = now;

    // Spin the raised thin stage cleanly in lockstep with Rapier3D physics once GO! is pressed & unpaused
    const activeSpin = sessionStarted && spinRunning && !paused && !cpState.isOpen;
    let targetScale = timeScale;
    if (activeSpin && impactSloMoTimer > 0) {
      impactSloMoTimer = Math.max(0, impactSloMoTimer - rawDt);
      const slomoMin = Math.min(timeScale, 0.25);
      if (impactSloMoTimer < IMPACT_SLOMO_RAMPOUT) {
        const u = 1.0 - impactSloMoTimer / IMPACT_SLOMO_RAMPOUT;
        const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
        targetScale = THREE.MathUtils.lerp(slomoMin, timeScale, s);
      } else {
        targetScale = slomoMin;
      }
    }
    const smoothRate = targetScale < currentTimeScale ? 12.0 : 3.2;
    currentTimeScale += (targetScale - currentTimeScale) * (1.0 - Math.exp(-smoothRate * rawDt));
    const dt = activeSpin ? rawDt * currentTimeScale : 0;

    if (activeSpin && !(aiDirector && aiDirector.isRunning())) {
      // 1-man-at-a-time drop scheduler: spawn next man as soon as previous man is clear of the paper!
      if (!currentDropAgent) {
        nextDropDelay -= dt;
        if (nextDropDelay <= 0) {
          try {
            spawnSpinDropMan();
          } catch (err) {
            console.error('[spin] spawnSpinDropMan error:', err);
          }
        }
      }
    }

    // Fixed-timestep 120 Hz Rapier3D physics with rotating kinematic thin stage, edge-hit sweeps & centrifugal fling!
    if (activeSpin && dt > 0) {
      physicsAccum += dt;
      let steps = 0;
      while (physicsAccum >= FIXED_DT && steps < 5) {
        if (activeSpin) {
          const prevOmega = spinOmega;
          const maxStep = 4.2 * FIXED_DT;
          const dOmega = targetSpinOmega - spinOmega;
          if (Math.abs(dOmega) <= maxStep) spinOmega = targetSpinOmega;
          else spinOmega += Math.sign(dOmega) * maxStep;
          spinAlpha = (spinOmega - prevOmega) / FIXED_DT;

          prevSpinAngle = spinAngle;
          spinAngle += spinOmega * FIXED_DT;
          const halfA = spinAngle * 0.5;
          stageBody.setNextKinematicRotation({ x: 0, y: Math.sin(halfA), z: 0, w: Math.cos(halfA) });
        }

        for (let i = 0; i < activeAgents.length; i++) {
          const agent = activeAgents[i];
          const rag = agent.ragdoll;
          rag.capturePreviousPose();

          let threat = null;
          if (!agent.hasLanded) {
            const ht = rag.parts.head.body.translation();
            _threatPos.set(ht.x, STAGE_TOP_Y, ht.z);
            threat = _threatPos;
          }
          rag.preStep(FIXED_DT, threat);

          // Apply turntable rotation, centrifugal fling, stand-up & walk-off physics for EVERY ragdoll state!
          if (activeSpin) {
            applyTurntableBehaviorToAgent(agent, FIXED_DT);
          }
        }

        // Apply identical Coulomb turntable friction to released tumbling paint tins!
        if (activeSpin) {
          for (let c = 0; c < thrownCans.length; c++) {
            applyTurntablePhysicsToBody(thrownCans[c].body, 0.125, FIXED_DT);
          }
        }

        world.step(eventQueue);

        if (activeSpin) {
          painting.updateCentrifugalStreams(FIXED_DT, spinAngle, spinOmega, fluidDrops);
        }

        eventQueue.drainCollisionEvents((h1, h2, started) => {
          if (!started) return;
          const a1 = colliderToAgent.get(h1);
          const a2 = colliderToAgent.get(h2);
          if (!a1 && !a2) return;
          if (a1 && a2 && a1 === a2) return;

          const hitStage = h1 === stageColHandle || h2 === stageColHandle;
          const hitGround = h1 === arena.groundHandle || h2 === arena.groundHandle;
          const hitWall = arena.warehouseWallHandles && (arena.warehouseWallHandles.has(h1) || arena.warehouseWallHandles.has(h2));
          let contactPt = null;
          let contactNorm = null;
          let relSpeed = 0;
          let vBody1 = null;
          let vBody2 = null;

          const c1 = world.getCollider(h1);
          const c2 = world.getCollider(h2);
          if (c1 && c2) {
            const b1 = c1.parent();
            const b2 = c2.parent();
            const v1 = b1 ? b1.linvel() : { x: 0, y: 0, z: 0 };
            const v2 = b2 ? b2.linvel() : { x: 0, y: 0, z: 0 };
            vBody1 = v1;
            vBody2 = v2;
            const rvx = v1.x - v2.x, rvy = v1.y - v2.y, rvz = v1.z - v2.z;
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

          const handleHit = (agent, handle, bVel) => {
            const rag = agent.ragdoll;
            const partName = rag.colliderToPart.get(handle);
            const part = partName ? rag.parts[partName] : null;
            const pt = contactPt || (part ? part.body.translation() : rag.parts.pelvis.body.translation());

            if (hitStage) {
              // True tangential velocity of the spinning square stage at the exact hit point!
              const vpX = spinOmega * pt.z;
              const vpZ = -spinOmega * pt.x;
              const bv = bVel || { x: 0, y: 0, z: 0 };
              const stageRelSpeed = Math.hypot(bv.x - vpX, bv.y, bv.z - vpZ);
              const pelPos = rag.parts.pelvis.body.translation();
              const pelLoc = painting.worldToLocal(pelPos.x, pelPos.z, spinAngle);
              const pelOnStage = Math.abs(pelLoc.lx) <= STAGE_HALF && Math.abs(pelLoc.lz) <= STAGE_HALF;
              const ptLoc = painting.worldToLocal(pt.x, pt.z, spinAngle);
              const nearEdge = Math.max(Math.abs(ptLoc.lx), Math.abs(ptLoc.lz)) > STAGE_HALF - 0.16;

              // Distinguish a lateral STAGE-EDGE SWEEP HIT from landing flat on TOP of the raised stage!
              const isEdgeHit =
                (pt.y < STAGE_TOP_Y - 0.024) ||
                (!pelOnStage && pelPos.y < STAGE_TOP_Y + 0.72) ||
                (nearEdge && contactNorm && Math.abs(contactNorm.y) < 0.58 && !pelOnStage);

              if (isEdgeHit) {
                const effSpd = Math.min(18.0, Math.max(relSpeed, stageRelSpeed));
                const radLen = Math.hypot(pt.x, pt.z) || 1;
                const rx = pt.x / radLen;
                const rz = pt.z / radLen;
                const vpMag = Math.hypot(vpX, vpZ);
                let pushX = rx * 0.55 + (vpMag > 0.05 ? (vpX / vpMag) * 0.85 : 0);
                let pushZ = rz * 0.55 + (vpMag > 0.05 ? (vpZ / vpMag) * 0.85 : 0);
                const pLen = Math.hypot(pushX, pushZ) || 1;
                pushX /= pLen;
                pushZ /= pLen;

                const sweepNorm = { x: pushX, y: 0.16, z: pushZ };
                // Trigger full Euphoria stagger/windmill (glancing hit) or ragdoll knock-out (hard sweep)!
                rag.onColliderImpact(handle, contactPt, sweepNorm, effSpd, true, true, false);

                if (agent.edgeHitCooldown <= 0 && effSpd > 0.75) {
                  agent.edgeHitCooldown = 0.24;
                  agent.standUpCooldown = Math.max(agent.standUpCooldown || 0, 1.85);

                  // Physically sweep the struck limb (and legs/pelvis on hard strikes) outward & tangentially!
                  const kickSpd = Math.min(11.5, effSpd * 0.62);
                  const liftSpd = Math.min(3.4, 0.45 + effSpd * 0.16);
                  if (part && part.body) {
                    const m = part.body.mass();
                    part.body.applyImpulse(
                      { x: pushX * kickSpd * m, y: liftSpd * m, z: pushZ * kickSpd * m },
                      true
                    );
                  }
                  if (effSpd >= 2.8) {
                    const pelBody = rag.parts.pelvis.body;
                    const pm = pelBody.mass();
                    pelBody.applyImpulse(
                      { x: pushX * kickSpd * 0.42 * pm, y: liftSpd * 0.35 * pm, z: pushZ * kickSpd * 0.42 * pm },
                      true
                    );
                  }

                  if (effSpd > 2.4 && agent.splashCooldown <= 0) {
                    fluidDrops.spawnImpactBurst(rag, pt, bv, Math.min(9.0, effSpd), agent.bodyRgb, false, spinAngle, spinOmega);
                    agent.splashCooldown = 0.22;
                  }
                  if (statPhaseEl && (agent === currentDropAgent || !currentDropAgent)) {
                    statPhaseEl.textContent = 'HIT BY STAGE!';
                  }
                }
                return;
              }

              // Top-surface landing on the raised rotating stage!
              if (stageRelSpeed > 1.2 || relSpeed > 1.2) {
                const hitSpd = Math.max(relSpeed, stageRelSpeed);
                const isFirst = !agent.hasLanded;
                if (isFirst) {
                  agent.needsImpactScan = true;
                  agent.hasLanded = true;
                  agent.landedTime = 0;
                  if (statPhaseEl) statPhaseEl.textContent = 'SPINNING';
                  releaseAgentTin(agent, hitSpd);
                }
                if ((isFirst && hitSpd > 1.8) || (hitSpd > 2.2 && agent.splashCooldown <= 0)) {
                  fluidDrops.spawnImpactBurst(rag, pt, bv, hitSpd, agent.bodyRgb, isFirst, spinAngle, spinOmega);
                  agent.splashCooldown = isFirst ? 0.24 : 0.18;
                }
              }
              rag.onColliderImpact(handle, contactPt, contactNorm, relSpeed, true, false, false);
              return;
            }

            if (hitGround && relSpeed > 1.2) {
              const isFirst = !agent.hasLanded;
              if (isFirst) {
                agent.hasLanded = true;
                agent.landedTime = 0;
                releaseAgentTin(agent, relSpeed);
              }
              if ((isFirst && relSpeed > 1.8) || (relSpeed > 3.2 && agent.splashCooldown <= 0)) {
                fluidDrops.spawnImpactBurst(rag, pt, bVel, relSpeed, agent.bodyRgb, isFirst, spinAngle, spinOmega);
                agent.splashCooldown = isFirst ? 0.24 : 0.18;
                if (isFirst) impactSloMoTimer = IMPACT_SLOMO_DURATION;
              }
            }
            if (hitWall && relSpeed > 2.8 && agent.splashCooldown <= 0) {
              fluidDrops.spawnImpactBurst(rag, pt, bVel, relSpeed, agent.bodyRgb, false, spinAngle, spinOmega);
              agent.splashCooldown = 0.22;
            }
            rag.onColliderImpact(handle, contactPt, contactNorm, relSpeed, true, false, false);
          };

          if (a1) handleHit(a1, h1, vBody1);
          if (a2) handleHit(a2, h2, vBody2);
        });

        for (let i = 0; i < activeAgents.length; i++) {
          activeAgents[i].ragdoll.postStep(FIXED_DT);
        }
        physicsAccum -= FIXED_DT;
        steps++;
      }
    }

    const interpAlpha = Math.min(1, Math.max(0, physicsAccum / FIXED_DT));
    turntableGroup.rotation.y = prevSpinAngle + (spinAngle - prevSpinAngle) * interpAlpha;

    // Sync visuals, check when the 1 active man is CLEAR of the rotating stage, and fade out departed men!
    const FADE_IN_DURATION = 0.55;
    const POST_CLEAR_LINGER = 2.6; // Linger visibly on studio floor so oncoming sweeping corners can smack him!
    const FADE_OUT_DURATION = 2.6;
    for (let i = activeAgents.length - 1; i >= 0; i--) {
      const agent = activeAgents[i];
      agent.age += dt;
      if (agent.hasLanded) agent.landedTime += dt;
      agent.ragdoll.syncToVisuals(interpAlpha);

      // Check if the current man has dropped/flung CLEAR of the 18m x 18m rotating raised stage!
      if (agent === currentDropAgent && agent.hasLanded) {
        const pel = agent.ragdoll.parts.pelvis.body.translation();
        const ch = agent.ragdoll.parts.chest.body.translation();
        const pLoc = painting.worldToLocal(pel.x, pel.z, spinAngle);
        const cLoc = painting.worldToLocal(ch.x, ch.z, spinAngle);
        const pelClear = Math.abs(pLoc.lx) > STAGE_HALF + 0.35 || Math.abs(pLoc.lz) > STAGE_HALF + 0.35;
        const chClear = Math.abs(cLoc.lx) > STAGE_HALF + 0.35 || Math.abs(cLoc.lz) > STAGE_HALF + 0.35;

        // Safety timeout if stuck >20s while spinning (or >26s anytime); otherwise wait until he gets up / walks / flings clear!
        const timedOut = (Math.abs(spinOmega) > 0.25 && agent.landedTime > 20.0) || agent.landedTime > 26.0;
        if ((pelClear && chClear) || timedOut) {
          agent.clearedPaper = true;
          agent.postClearTimer = POST_CLEAR_LINGER;
          currentDropAgent = null;
          nextDropDelay = 0.22; // Drop next man right away now that stage is clear!
          if (statPhaseEl) statPhaseEl.textContent = 'CLEAR → NEXT';
        }
      }

      if (agent.clearedPaper && !agent.fadeOutStarted) {
        agent.postClearTimer = Math.max(0, (agent.postClearTimer || 0) - dt);
        if (agent.postClearTimer <= 0) {
          agent.fadeOutStarted = true;
          agent.fadeOutTimer = 0;
          for (let m = 0; m < agent.paintMaterials.length; m++) {
            agent.paintMaterials[m].transparent = true;
            agent.paintMaterials[m].needsUpdate = true;
          }
        }
      }

      if (agent.fadeOutStarted && agent.paintMaterials) {
        agent.fadeOutTimer += dt;
        const u = Math.min(1, agent.fadeOutTimer / FADE_OUT_DURATION);
        const alpha = 1.0 - u * u * (3 - 2 * u);
        for (let m = 0; m < agent.paintMaterials.length; m++) agent.paintMaterials[m].opacity = alpha;
        if (agent.shadowEnabled && alpha < 0.30) {
          agent.shadowEnabled = false;
          for (let m = 0; m < agent.paintMeshes.length; m++) agent.paintMeshes[m].castShadow = false;
        }
        if (u >= 1) {
          removeAgent(agent);
          continue;
        }
      } else if (!agent.fadeDone && agent.paintMaterials) {
        const u = Math.min(1, agent.age / FADE_IN_DURATION);
        const alpha = u * u * (3 - 2 * u);
        if (!agent.shadowEnabled && alpha > 0.35) {
          agent.shadowEnabled = true;
          for (let m = 0; m < agent.paintMeshes.length; m++) agent.paintMeshes[m].castShadow = true;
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
          for (let m = 0; m < agent.paintMaterials.length; m++) agent.paintMaterials[m].opacity = alpha;
        }
      }
    }

    if (activeSpin && dt > 0) {
      // Advance flying 3D ballistic droplets, pouring tins & body-contact scans
      fluidDrops.update(dt, spinAngle, spinOmega);
      updatePaintingAndTins(dt, interpAlpha);
    }

    painting.flushTexture(now);
    if (arena.isGalleryFocused?.()) {
      arena.updateGalleryCamera(rawDt);
    } else {
      controls.update();
    }
    if (arena.updateWarehouseOcclusion) {
      const focusAgent = currentDropAgent || (activeAgents.length > 0 ? activeAgents[activeAgents.length - 1] : null);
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
  console.error('Failed to initialize Spin Studio:', err);
  if (loaderStatusEl) {
    loaderStatusEl.classList.remove('hidden');
    loaderStatusEl.textContent = `Error: ${err.message}`;
  }
});

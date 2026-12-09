import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { COLLISION_BITS, makeCollisionGroups } from './ragdoll.js';
import { SplatterAtlas } from './splatterAtlas.js';

const MAX_DROPS = 1400;
const MAX_SURFACE_DECALS = 360;
const CANVAS_W = 3480;
const CANVAS_H = 3480;
const BUMP_W = 1024;
const BUMP_H = 1024;
const OUTER_W = 1024;
const OUTER_H = 1024;
const WET_GRID_W = 360;
const WET_GRID_H = 360;

/**
 * Traces a silky C1-smooth closed fluid curve through an array of `{ x, y }` control points
 * using midpoint quadratic Bezier segments (zero faceted polygon edges).
 */
function traceSmoothClosedSpline(ctx, pts) {
  const n = pts.length;
  if (n < 3) return;
  const last = pts[n - 1];
  const first = pts[0];
  ctx.beginPath();
  ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
  for (let i = 0; i < n; i++) {
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
  }
  ctx.closePath();
}

/**
 * Physically inspired subtractive pigment mixer (geometric reflectance + slight linear body)
 * so Blue + Yellow -> Green, Red + Yellow -> Orange, Red + Blue -> Violet instead of muddy grey!
 */
function mixPigments(r1, g1, b1, r2, g2, b2, t) {
  const u = Math.max(0, Math.min(1, t));
  const inv = 1 - u;
  const floor = 0.04;
  const c1r = Math.max(floor, r1 / 255), c1g = Math.max(floor, g1 / 255), c1b = Math.max(floor, b1 / 255);
  const c2r = Math.max(floor, r2 / 255), c2g = Math.max(floor, g2 / 255), c2b = Math.max(floor, b2 / 255);

  // 78% subtractive geometric mean + 22% linear opaque pigment body
  const mr = Math.pow(c1r, inv) * Math.pow(c2r, u) * 0.78 + (c1r * inv + c2r * u) * 0.22;
  const mg = Math.pow(c1g, inv) * Math.pow(c2g, u) * 0.78 + (c1g * inv + c2g * u) * 0.22;
  const mb = Math.pow(c1b, inv) * Math.pow(c2b, u) * 0.78 + (c1b * inv + c2b * u) * 0.22;

  return {
    r: Math.max(0, Math.min(255, Math.round(mr * 255))),
    g: Math.max(0, Math.min(255, Math.round(mg * 255))),
    b: Math.max(0, Math.min(255, Math.round(mb * 255))),
  };
}

// Native 3480x3480 canvas mapped 1:1 onto the exact 18m x 18m square watercolor paper!
const PAPER_HALF = 9.0;
const FLOOR_MIN_X = -9.0;
const FLOOR_MAX_X = 9.0;
const FLOOR_MIN_Z = -9.0;
const FLOOR_MAX_Z = 9.0;
const FLOOR_W = FLOOR_MAX_X - FLOOR_MIN_X;
const FLOOR_H = FLOOR_MAX_Z - FLOOR_MIN_Z;

// Separate outer studio floor spill canvas (40m x 40m underneath the paper for off-paper splatters)
const OUTER_MIN_X = -20.0;
const OUTER_MAX_X = 20.0;
const OUTER_MIN_Z = -20.0;
const OUTER_MAX_Z = 20.0;
const OUTER_SPAN = OUTER_MAX_X - OUTER_MIN_X;

const INV_SQRT2 = Math.SQRT1_2;
export const PAINT_COLORS = [
  // 4 corner tables (NW, NE, SE, SW — placed cleanly off the 18m x 18m paper onto the concrete floor)
  { key: 'red',     label: 'NW', dir: 'NW', hex: 0xe01e26, r: 224, g: 30,  b: 38,  tx: -9.85, tz: -9.85, yaw:  Math.PI * 0.25, standDx:  INV_SQRT2, standDz:  INV_SQRT2, faceYaw: -Math.PI * 0.75 },
  { key: 'yellow',  label: 'NE', dir: 'NE', hex: 0xf7c600, r: 247, g: 198, b: 0,   tx:  9.85, tz: -9.85, yaw: -Math.PI * 0.25, standDx: -INV_SQRT2, standDz:  INV_SQRT2, faceYaw:  Math.PI * 0.75 },
  { key: 'green',   label: 'SE', dir: 'SE', hex: 0x16b848, r: 22,  g: 184, b: 72,  tx:  9.85, tz:  9.85, yaw: -Math.PI * 0.75, standDx: -INV_SQRT2, standDz: -INV_SQRT2, faceYaw:  Math.PI * 0.25 },
  { key: 'blue',    label: 'SW', dir: 'SW', hex: 0x1668eb, r: 22,  g: 104, b: 235, tx: -9.85, tz:  9.85, yaw:  Math.PI * 0.75, standDx:  INV_SQRT2, standDz: -INV_SQRT2, faceYaw: -Math.PI * 0.25 },
  // 4 mid-edge tables (N, E, S, W — middle of each edge, cleanly off the paper onto the concrete floor)
  { key: 'orange',  label: 'N',  dir: 'N',  hex: 0xff6b00, r: 255, g: 107, b: 0,   tx:  0.0,  tz: -9.85, yaw:  0.0,            standDx:  0.0,       standDz:  1.0,       faceYaw:  Math.PI },
  { key: 'cyan',    label: 'E',  dir: 'E',  hex: 0x00b4d8, r: 0,   g: 180, b: 216, tx:  9.85, tz:  0.0,  yaw: -Math.PI * 0.5,  standDx: -1.0,       standDz:  0.0,       faceYaw:  Math.PI * 0.5 },
  { key: 'magenta', label: 'S',  dir: 'S',  hex: 0xe6007a, r: 230, g: 0,   b: 122, tx:  0.0,  tz:  9.85, yaw:  Math.PI,        standDx:  0.0,       standDz: -1.0,       faceYaw:  0.0 },
  { key: 'violet',  label: 'W',  dir: 'W',  hex: 0x7b2cbf, r: 123, g: 44,  b: 191, tx: -9.85, tz:  0.0,  yaw:  Math.PI * 0.5,  standDx:  1.0,       standDz:  0.0,       faceYaw: -Math.PI * 0.5 },
];

const SMEAR_PARTS = [
  { name: 'pelvis', widthPx: 9.0 },
  { name: 'abdomen', widthPx: 9.0 },
  { name: 'chest', widthPx: 9.5 },
  { name: 'head', widthPx: 5.5 },
  { name: 'leftThigh', widthPx: 5.8 },
  { name: 'rightThigh', widthPx: 5.8 },
  { name: 'leftShin', widthPx: 4.4 },
  { name: 'rightShin', widthPx: 4.4 },
];

const _vPos = new THREE.Vector3();
const _vDir = new THREE.Vector3();
const _vUp = new THREE.Vector3(0, 1, 0);
const _vZUnit = new THREE.Vector3(0, 0, 1);
const _vPalmOff = new THREE.Vector3();
const _vDownGrip = new THREE.Vector3();
const _vMouth = new THREE.Vector3();
const _vRimRad = new THREE.Vector3();
const _vRimPos = new THREE.Vector3();
const _vGLocal = new THREE.Vector3();
const _vZoneWorld = new THREE.Vector3();
const _vScale = new THREE.Vector3();

// 5 anatomical contact & paint zones for bare feet:
// lx: +1 = lateral/outside edge (scaled by sideSign), lz: +Z toward toes, -Z toward heel
// sx/sy/rad: stamp-local units matching traceBareFootPaths (+x*mirror = medial/big-toe, +y = toes)
const FOOT_ZONES = [
  { key: 'heel',      lx:  0.000, lz: -0.095, sx:  0.00, sy: -2.80, rad: 1.75 },
  { key: 'outerArch', lx:  0.030, lz: -0.012, sx: -0.92, sy: -0.45, rad: 1.55 },
  { key: 'innerBall', lx: -0.026, lz:  0.056, sx:  0.85, sy:  1.65, rad: 1.70 },
  { key: 'outerBall', lx:  0.032, lz:  0.048, sx: -0.88, sy:  1.45, rad: 1.65 },
  { key: 'toes',      lx:  0.000, lz:  0.108, sx:  0.10, sy:  3.45, rad: 1.95 },
];

// 5 anatomical contact & paint zones for bare hands:
// lx: +1 toward fingertips (scaled by handOut), lz: +Z toward thumb, -Z toward pinky
// sx/sy/rad: stamp-local units matching drawOpaqueHand (+x*mirror = thumb side, +y = fingertips)
const HAND_ZONES = [
  { key: 'heel',       lx: -0.032, lz:  0.000, sx:  0.00, sy: -2.05, rad: 1.75 },
  { key: 'thenar',     lx:  0.004, lz:  0.034, sx:  1.35, sy: -0.65, rad: 1.85 },
  { key: 'hypothenar', lx:  0.004, lz: -0.030, sx: -1.30, sy: -0.60, rad: 1.75 },
  { key: 'indexMid',   lx:  0.056, lz:  0.018, sx:  0.65, sy:  2.45, rad: 2.15 },
  { key: 'ringPinky',  lx:  0.050, lz: -0.022, sx: -0.95, sy:  2.05, rad: 1.95 },
];
const _qDrop = new THREE.Quaternion();
const _qTmp = new THREE.Quaternion();
const _qInvTin = new THREE.Quaternion();
const _qSwing = new THREE.Quaternion();
const _eSwing = new THREE.Euler(0, 0, 0, 'YXZ');
const _m4 = new THREE.Matrix4();
const _cTmp = new THREE.Color();

function createWoodTopTexture() {
  const w = 512, h = 256;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#c49a6c';
  ctx.fillRect(0, 0, w, h);
  for (let y = 0; y < h; y += 32) {
    ctx.fillStyle = y % 64 === 0 ? 'rgba(90, 56, 28, 0.14)' : 'rgba(255, 225, 190, 0.08)';
    ctx.fillRect(0, y, w, 30);
    ctx.fillStyle = 'rgba(60, 36, 16, 0.25)';
    ctx.fillRect(0, y + 30, w, 2);
  }
  for (let i = 0; i < 600; i++) {
    ctx.fillStyle = 'rgba(85, 52, 22, 0.10)';
    ctx.fillRect(Math.random() * w, Math.random() * h, 20 + Math.random() * 60, 1.5);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Precomputed 16-sided flat-capped cylinder prism vertices for realistic paint-tin convex-hull physics
// (flat bottom, flat top & faceted cylindrical side wall so tins rest 100% flat with zero tilt & natural rolling stop!)
const TIN_HULL_VERTS = (() => {
  const segs = 16;
  const r = 0.111;   // Slightly larger than visual 0.105m so tin sits flush on top of watercolor paper (y=0.009)
  const hh = 0.121;  // Slightly taller than visual 0.115m half-height for crisp bottom-rim contact
  const pts = new Float32Array(segs * 2 * 3);
  let k = 0;
  for (let i = 0; i < segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const cx = Math.cos(a) * r;
    const cz = Math.sin(a) * r;
    pts[k++] = cx; pts[k++] = -hh; pts[k++] = cz;
    pts[k++] = cx; pts[k++] =  hh; pts[k++] = cz;
  }
  return pts;
})();

// Shared immutable static geometries for all paint tins (zero per-grab GPU allocation or VRAM leaks!)
const TIN_RADIUS = 0.105;
const TIN_HEIGHT = 0.23;
const TIN_HANDLE_RADIUS = TIN_RADIUS * 1.18;
const TIN_GEOS = (() => {
  const lugGeo = new THREE.CylinderGeometry(0.011, 0.011, 0.016, 10);
  lugGeo.rotateZ(Math.PI / 2);
  const bottomGeo = new THREE.CircleGeometry(TIN_RADIUS * 0.98, 24);
  bottomGeo.rotateX(Math.PI / 2);
  const surfGeo = new THREE.CircleGeometry(TIN_RADIUS * 0.92, 24);
  surfGeo.rotateX(-Math.PI / 2);
  return {
    // Open-ended outer + inner metal walls so looking into the tin reveals real hollow depth & live sloshing liquid!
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

  // Max fill sits slightly below the metal lip (~86% of tin height) so waves visibly slosh inside the rim
  const usableH = TIN_HEIGHT * 0.86;
  const bottomY = -TIN_HEIGHT * 0.485;
  const colH = Math.max(0.008, vol * usableH);
  const surfY = bottomY + colH;

  // Tilt surface meniscus by real 2D slosh angles (clamped so edges stay cleanly within inner metal wall)
  const maxTilt = Math.min(0.46, Math.max(0.14, ((TIN_HEIGHT * 0.49 - surfY) / (TIN_RADIUS * 0.92)) + 0.24));
  const sx = THREE.MathUtils.clamp(sloshX, -maxTilt, maxTilt);
  const sz = THREE.MathUtils.clamp(sloshZ, -maxTilt, maxTilt);

  ud.liquidCol.scale.set(1, colH, 1);
  ud.liquidCol.position.y = bottomY + colH * 0.5;
  ud.liquidSurfPivot.position.y = surfY;
  ud.liquidSurfPivot.rotation.set(sx, 0, sz);
}

function buildPaintCanMesh(colorSpec) {
  const group = new THREE.Group();
  const radius = TIN_RADIUS;
  const height = TIN_HEIGHT;

  const tinMat = new THREE.MeshStandardMaterial({
    color: 0xd0d5dc,
    roughness: 0.28,
    metalness: 0.86,
  });
  const innerTinMat = new THREE.MeshStandardMaterial({
    color: 0x7b828b,
    roughness: 0.42,
    metalness: 0.72,
    side: THREE.BackSide,
  });
  const bottomMat = new THREE.MeshStandardMaterial({
    color: 0xb5bcc4,
    roughness: 0.35,
    metalness: 0.80,
    side: THREE.DoubleSide,
  });
  const labelMat = new THREE.MeshStandardMaterial({
    color: colorSpec.hex,
    roughness: 0.38,
    metalness: 0.08,
  });
  const fluidMat = new THREE.MeshPhysicalMaterial({
    color: colorSpec.hex,
    roughness: 0.26,
    metalness: 0.0,
    clearcoat: 0.48,
    clearcoatRoughness: 0.22,
    envMapIntensity: 0.65,
    side: THREE.DoubleSide,
  });

  // Hollow open-top metal cylinder (outer + darker inner metallic wall + solid bottom)
  const body = new THREE.Mesh(TIN_GEOS.body, tinMat);
  body.castShadow = true;
  body.receiveShadow = true;
  group.add(body);

  const innerWall = new THREE.Mesh(TIN_GEOS.innerWall, innerTinMat);
  group.add(innerWall);

  const bottom = new THREE.Mesh(TIN_GEOS.bottom, bottomMat);
  bottom.position.y = -height * 0.495;
  group.add(bottom);

  // Vivid color label band wrapping the can
  const band = new THREE.Mesh(TIN_GEOS.band, labelMat);
  group.add(band);

  // Top metal lip rim (torus)
  const rim = new THREE.Mesh(TIN_GEOS.rim, tinMat);
  rim.rotation.x = Math.PI / 2;
  rim.position.y = height * 0.5;
  group.add(rim);

  // Dynamic liquid column + sloshing glossy paint free surface inside the open tin!
  const liquidCol = new THREE.Mesh(TIN_GEOS.liquidCol, fluidMat);
  group.add(liquidCol);

  const liquidSurfPivot = new THREE.Group();
  const liquidSurf = new THREE.Mesh(TIN_GEOS.liquidSurf, fluidMat);
  liquidSurfPivot.add(liquidSurf);
  group.add(liquidSurfPivot);

  // Decorative paint drips running down the outside rim
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + 0.4;
    const isLong = (i % 2) === 1;
    const dripLen = isLong ? 0.063 : 0.035;
    const drip = new THREE.Mesh(isLong ? TIN_GEOS.dripLong : TIN_GEOS.dripShort, fluidMat);
    drip.position.set(Math.cos(a) * (radius + 0.003), height * 0.5 - dripLen * 0.55, Math.sin(a) * (radius + 0.003));
    group.add(drip);
  }

  // Two silver side mounting lugs/rivets for the upright wire carrying handle
  for (const sx of [-1, 1]) {
    const lug = new THREE.Mesh(TIN_GEOS.lug, tinMat);
    lug.position.set(sx * (radius + 0.004), height * 0.40, 0);
    group.add(lug);
  }

  // Semicircular wire bail carrying handle anchored to the two side lugs
  const handle = new THREE.Mesh(TIN_GEOS.handle, tinMat);
  handle.position.y = height * 0.40;
  handle.rotation.x = 0.58; // Rests casually tilted on the table until picked up
  group.add(handle);

  group.userData.handle = handle;
  group.userData.liquidCol = liquidCol;
  group.userData.liquidSurfPivot = liquidSurfPivot;
  group.userData.handleGripY = height * 0.40 + TIN_HANDLE_RADIUS; // Exact top apex of upright wire bail (~0.216 m)
  group.userData.materials = [tinMat, innerTinMat, bottomMat, labelMat, fluidMat];
  group.userData.colorMaterials = [labelMat, fluidMat];
  updateTinLiquidVisual(group, 1.0, 0, 0);
  return group;
}

/**
 * Interactive 4-Station Cardinal Paint Tables (North Red, South Yellow, East Green, West Blue),
 * Held/Thrown Dynamic Paint Pots, Thick Glossy Fluid Splatter (Color + Raised Bump/Clearcoat),
 * RGB-Mixing Body Smears, and Anatomical Footprints!
 */
export class PaintSystem {
  constructor(RAPIER, world, ragdoll, scene, options = {}) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.ragdoll = ragdoll;
    this.scene = scene;
    this.pendulum = options.pendulum || null;
    this.renderer = options.renderer || null;

    this.tableHeight = 0.84;
    this.tableWidth = 1.123;
    this.tableDepth = 0.751;

    this.heldPot = null; // { colorSpec, mesh }
    this.thrownCans = []; // Active flying/bouncing dynamic Rapier paint cans
    this.tablePots = []; // 4 cardinal pots: North (Red), South (Yellow), East (Green), West (Blue)
    this.tableColliderHandles = new Set(); // Static table collider handles (so bumping a table never ragdolls the man)
    this.canColliderHandles = new Set();   // Dynamic used paint tin collider handles (kickable without tripping)

    this._buildTableAndPots();
    this._buildFluidDroplets();
    this._buildDualFloorPaintOverlay();
    this._buildSurfaceSplatterDecals();
    this.splatterAtlas = new SplatterAtlas();
    this._initSmearAndFootprintState();
    this._initBodyPaintCache();

    this._activeDrops = [];
    this._activePuddles = []; // Live viscous spreading floor puddles poured from side-lying paint tins
    this._dropsColorDirty = false;
    this._carrySpillAccum = 0;
    this._canvasDirty = false;
    this._dirtyMinX = CANVAS_W;
    this._dirtyMinY = CANVAS_H;
    this._dirtyMaxX = 0;
    this._dirtyMaxY = 0;
    this._colorTexInitialized = false;
    this._bumpTexInitialized = false;
    this._patchCanvas = document.createElement('canvas');
    this._patchCtx = this._patchCanvas.getContext('2d');
    this._bumpPatchCanvas = document.createElement('canvas');
    this._bumpPatchCtx = this._bumpPatchCanvas.getContext('2d');
    this._lastUploadMs = 0;
    this._lowFpsTimer = 0;
    this._paintUsedLiters = new Map(); // Tracks exact liters spilled per color hex (1 full tin = 1.00 L)
  }

  _getSpecHex(spec) {
    if (!spec) return '#FFFFFF';
    if (spec.hexStr) return spec.hexStr.toUpperCase();
    return `#${(spec.hex ?? 0xffffff).toString(16).padStart(6, '0').toUpperCase()}`;
  }

  _recordPaintUsed(spec, liters) {
    if (!spec || !(liters > 0)) return;
    const hex = this._getSpecHex(spec);
    this._paintUsedLiters.set(hex, (this._paintUsedLiters.get(hex) || 0) + liters);
  }

  getActiveTablePots() {
    const active = this.tablePots.filter((p) => p.active);
    return active.length > 0 ? active : this.tablePots.slice(0, 1);
  }

  getPaintUsedByColor() {
    const out = [];
    const seen = new Set();
    // Always include all active table tin colors first, then any earlier custom colors used in this session
    for (const pot of this.getActiveTablePots()) {
      const hex = this._getSpecHex(pot.colorSpec);
      if (seen.has(hex)) continue;
      seen.add(hex);
      out.push({ hex, liters: this._paintUsedLiters.get(hex) || 0 });
    }
    for (const [hex, liters] of this._paintUsedLiters.entries()) {
      if (seen.has(hex)) continue;
      out.push({ hex, liters });
    }
    return out;
  }

  _markPaperDirty(cx, cy, padPx) {
    const minX = Math.max(0, Math.floor(cx - padPx));
    const minY = Math.max(0, Math.floor(cy - padPx));
    const maxX = Math.min(CANVAS_W, Math.ceil(cx + padPx));
    const maxY = Math.min(CANVAS_H, Math.ceil(cy + padPx));
    if (minX < this._dirtyMinX) this._dirtyMinX = minX;
    if (minY < this._dirtyMinY) this._dirtyMinY = minY;
    if (maxX > this._dirtyMaxX) this._dirtyMaxX = maxX;
    if (maxY > this._dirtyMaxY) this._dirtyMaxY = maxY;
    this._canvasDirty = true;
  }

  _uploadTexSubRegion(srcCanvas, threeTex, fullW, fullH, patchCanvas, patchCtx, initialized, sx, sy, w, h) {
    if (w <= 0 || h <= 0) return initialized;
    if (initialized && this.renderer && w * h < fullW * fullH * 0.45) {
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
        const dstY = fullH - (sy + h);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, sx, dstY, gl.RGBA, gl.UNSIGNED_BYTE, patchCanvas);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
        gl.bindTexture(gl.TEXTURE_2D, prevTex);
        return true;
      }
    }
    threeTex.needsUpdate = true;
    return true;
  }

  _flushDirtyPaperTexture() {
    const w = this._dirtyMaxX - this._dirtyMinX;
    const h = this._dirtyMaxY - this._dirtyMinY;
    const sx = this._dirtyMinX;
    const sy = this._dirtyMinY;
    this._dirtyMinX = CANVAS_W;
    this._dirtyMinY = CANVAS_H;
    this._dirtyMaxX = 0;
    this._dirtyMaxY = 0;
    this._canvasDirty = false;

    if (w <= 0 || h <= 0) return;

    // Downsample dirty rect to half-res 1740x1740 live GPU texture (4x less VRAM & upload; master stays 3480x3480!)
    const dwFull = this.displayW;
    const dhFull = this.displayH;
    const dsx = Math.max(0, Math.floor(sx * 0.5));
    const dsy = Math.max(0, Math.floor(sy * 0.5));
    const dex = Math.min(dwFull, Math.ceil((sx + w) * 0.5));
    const dey = Math.min(dhFull, Math.ceil((sy + h) * 0.5));
    const dw = dex - dsx;
    const dh = dey - dsy;
    if (dw > 0 && dh > 0) {
      let partialUploaded = false;
      if (this._colorTexInitialized && this.renderer && dw * dh < dwFull * dhFull * 0.45) {
        const texProps = this.renderer.properties.get(this.colorTex);
        const webglTex = texProps && texProps.__webglTexture;
        if (webglTex) {
          if (this._patchCanvas.width !== dw || this._patchCanvas.height !== dh) {
            this._patchCanvas.width = dw;
            this._patchCanvas.height = dh;
          } else {
            this._patchCtx.clearRect(0, 0, dw, dh);
          }
          this._patchCtx.drawImage(this.colorCanvas, dsx * 2, dsy * 2, dw * 2, dh * 2, 0, 0, dw, dh);

          const gl = this.renderer.getContext();
          const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
          const prevFlip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL);
          gl.bindTexture(gl.TEXTURE_2D, webglTex);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
          const dstY = dhFull - (dsy + dh);
          gl.texSubImage2D(gl.TEXTURE_2D, 0, dsx, dstY, gl.RGBA, gl.UNSIGNED_BYTE, this._patchCanvas);
          gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, prevFlip);
          gl.bindTexture(gl.TEXTURE_2D, prevTex);
          partialUploaded = true;
        }
      }
      if (!partialUploaded) {
        this.displayCtx.clearRect(0, 0, dwFull, dhFull);
        this.displayCtx.drawImage(this.colorCanvas, 0, 0, dwFull, dhFull);
        this.colorTex.needsUpdate = true;
        this._colorTexInitialized = true;
      }
    }

    const bScaleX = BUMP_W / CANVAS_W;
    const bScaleY = BUMP_H / CANVAS_H;
    const bsx = Math.max(0, Math.floor(sx * bScaleX) - 1);
    const bsy = Math.max(0, Math.floor(sy * bScaleY) - 1);
    const bex = Math.min(BUMP_W, Math.ceil((sx + w) * bScaleX) + 1);
    const bey = Math.min(BUMP_H, Math.ceil((sy + h) * bScaleY) + 1);
    this._bumpTexInitialized = this._uploadTexSubRegion(
      this.bumpCanvas, this.bumpTex, BUMP_W, BUMP_H,
      this._bumpPatchCanvas, this._bumpPatchCtx, this._bumpTexInitialized,
      bsx, bsy, bex - bsx, bey - bsy
    );
  }

  _buildTableAndPots() {
    const R = this.RAPIER;
    const th = this.tableHeight;
    const tw = this.tableWidth;
    const td = this.tableDepth;

    this.tablesGroup = new THREE.Group();
    this.scene.add(this.tablesGroup);

    const standClearance = td * 0.5 + 0.50;
    const collGroups = makeCollisionGroups(COLLISION_BITS.world, 0xffff & ~COLLISION_BITS.pendulum);
    const stations = [];

    PAINT_COLORS.forEach((spec) => {
      const station = new THREE.Group();
      station.position.set(spec.tx, 0, spec.tz);
      station.rotation.y = spec.yaw;
      this.tablesGroup.add(station);
      stations.push(station);

      // Compound Rapier3D physics collision matching old_table.glb (tabletop + apron slab & 4 individual legs)
      const halfY = spec.yaw * 0.5;
      const tableBody = this.world.createRigidBody(
        R.RigidBodyDesc.fixed()
          .setTranslation(spec.tx, 0, spec.tz)
          .setRotation({ x: 0, y: Math.sin(halfY), z: 0, w: Math.cos(halfY) })
      );

      const addTablePartCollider = (hx, hy, hz, lx, ly, lz) => {
        const col = this.world.createCollider(
          R.ColliderDesc.cuboid(hx, hy, hz)
            .setTranslation(lx, ly, lz)
            .setFriction(0.6)
            .setRestitution(0.2)
            .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS)
            .setCollisionGroups(collGroups),
          tableBody
        );
        this.tableColliderHandles.add(col.handle);
      };

      // 1. Tabletop + apron slab (exact top at Y = 0.840 m, apron bottom at Y = 0.694 m)
      addTablePartCollider(tw * 0.5, 0.073, td * 0.5, 0, th - 0.073, 0);

      // 2. Four individual corner legs (Y = 0..0.694 m so limbs/objects collide accurately & pass underneath)
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          addTablePartCollider(0.0424, 0.347, 0.0312, sx * 0.4827, 0.347, sz * 0.3207);
        }
      }

      // Paint Pot centered near the front edge of its own dedicated table (8 tables total: 4 corners + 4 mid-edges)
      const localY = th + 0.115;
      const localZ = td * 0.5 - TIN_RADIUS - 0.045;
      const potSpec = { ...spec };
      const mesh = buildPaintCanMesh(potSpec);
      mesh.position.set(0, localY, localZ);
      station.add(mesh);

      this.tablePots.push({
        colorSpec: potSpec,
        mesh,
        accentMat: null,
        active: true,
        worldPos: new THREE.Vector3(
          spec.tx + spec.standDx * localZ,
          localY,
          spec.tz + spec.standDz * localZ
        ),
        pickupStandPos: new THREE.Vector3(
          spec.tx + spec.standDx * standClearance,
          0,
          spec.tz + spec.standDz * standClearance
        ),
        pickupFaceYaw: spec.faceYaw,
        respawnTimer: 0,
        fadingIn: false,
        fadeInElapsed: 0,
        fadeInDuration: 0.90,
      });
    });

    // Load old_table.glb once and clone across all 8 stations (shared geometry & PBR textures)
    new GLTFLoader().load(
      './model/old_table.glb',
      (gltf) => {
        const root = gltf.scene;
        root.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(root);
        const size = new THREE.Vector3();
        const center = new THREE.Vector3();
        box.getSize(size);
        box.getCenter(center);

        const s = size.y > 0.001 ? th / size.y : 0.01120384;
        const template = new THREE.Group();
        root.scale.setScalar(s);
        root.position.set(-center.x * s, -box.min.y * s, -center.z * s);
        root.traverse((obj) => {
          if (obj.isMesh) {
            obj.castShadow = true;
            obj.receiveShadow = true;
          }
        });
        template.add(root);

        for (let i = 0; i < stations.length; i++) {
          stations[i].add(template.clone(true));
        }
      },
      undefined,
      (err) => {
        console.warn('[paintSystem] Could not load ./model/old_table.glb:', err);
      }
    );
  }

  _buildFluidDroplets() {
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
    this.dropMesh.count = 0; // Zero GPU vertices drawn when no droplets are airborne!
    this.scene.add(this.dropMesh);

    this.drops = Array.from({ length: MAX_DROPS }, () => ({
      x: 0, y: -10, z: 0,
      vx: 0, vy: 0, vz: 0,
      radius: 0.015,
      r: 224, g: 30, b: 38,
      age: 0,
    }));

    _m4.makeScale(0, 0, 0);
    for (let i = 0; i < MAX_DROPS; i++) {
      this.dropMesh.setMatrixAt(i, _m4);
      this.dropMesh.setColorAt(i, _cTmp.setHex(0xffffff));
    }
    this.dropMesh.instanceMatrix.needsUpdate = true;
    this.dropMesh.instanceColor.needsUpdate = true;
    this._activeDropCount = 0;
  }

  _buildDualFloorPaintOverlay() {
    // 1. Ultra-high-res 3480x3480 master color canvas (for native PNG download, mint & 3-way transfers)
    this.colorCanvas = document.createElement('canvas');
    this.colorCanvas.width = CANVAS_W;
    this.colorCanvas.height = CANVAS_H;
    this.colorCtx = this.colorCanvas.getContext('2d');
    this.colorCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    // 1b. Half-res 1740x1740 display canvas backing the live 3D WebGL texture (4x less VRAM & GPU upload!)
    this.displayW = CANVAS_W / 2;
    this.displayH = CANVAS_H / 2;
    this.displayCanvas = document.createElement('canvas');
    this.displayCanvas.width = this.displayW;
    this.displayCanvas.height = this.displayH;
    this.displayCtx = this.displayCanvas.getContext('2d');
    this.displayCtx.clearRect(0, 0, this.displayW, this.displayH);

    // 2. Clean 1024x1024 bump canvas for subtle fluid surface sheen (pre-depth clean look, light GPU footprint!)
    this.bumpCanvas = document.createElement('canvas');
    this.bumpCanvas.width = BUMP_W;
    this.bumpCanvas.height = BUMP_H;
    this.bumpCtx = this.bumpCanvas.getContext('2d');
    this.bumpCtx.fillStyle = '#000000';
    this.bumpCtx.fillRect(0, 0, BUMP_W, BUMP_H);

    this.colorTex = new THREE.CanvasTexture(this.displayCanvas);
    this.colorTex.colorSpace = THREE.SRGBColorSpace;
    this.colorTex.generateMipmaps = false;
    this.colorTex.minFilter = THREE.LinearFilter;
    this.colorTex.magFilter = THREE.LinearFilter;

    this.bumpTex = new THREE.CanvasTexture(this.bumpCanvas);
    this.bumpTex.generateMipmaps = false;
    this.bumpTex.minFilter = THREE.LinearFilter;
    this.bumpTex.magFilter = THREE.LinearFilter;

    // Clean pre-depth matte paint material (zero overhead specular reflection)
    const paintMat = new THREE.MeshPhysicalMaterial({
      map: this.colorTex,
      bumpMap: this.bumpTex,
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
    });

    this.stainMesh = new THREE.Mesh(new THREE.PlaneGeometry(FLOOR_W, FLOOR_H), paintMat);
    this.stainMesh.rotation.x = -Math.PI / 2;
    this.stainMesh.position.set(0, 0.009, 0);
    this.stainMesh.receiveShadow = true;
    this.scene.add(this.stainMesh);

    // 3. Outer studio floor canvas (40m x 40m underneath the paper so off-paper splatters still land on the floor!)
    this.outerCanvas = document.createElement('canvas');
    this.outerCanvas.width = OUTER_W;
    this.outerCanvas.height = OUTER_H;
    this.outerCtx = this.outerCanvas.getContext('2d');
    this.outerCtx.clearRect(0, 0, OUTER_W, OUTER_H);

    this.outerTex = new THREE.CanvasTexture(this.outerCanvas);
    this.outerTex.colorSpace = THREE.SRGBColorSpace;
    this.outerTex.generateMipmaps = false;
    this.outerTex.minFilter = THREE.LinearFilter;
    this.outerTex.magFilter = THREE.LinearFilter;
    this._outerDirty = false;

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

  /**
   * Builds a single-draw-call InstancedMesh of 360 glossy 3D paint splatter decals
   * that stick flush onto ANY hit surface: tables, gantry A-frame legs, cross braces,
   * overhead beam, and hazard base plates!
   */
  _buildSurfaceSplatterDecals() {
    const size = 256;
    const c = document.createElement('canvas');
    c.width = size; c.height = size;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, size, size);

    // Organic smooth-curved liquid splatter silhouette + micro-satellites
    ctx.save();
    ctx.translate(size * 0.5, size * 0.5);
    ctx.fillStyle = '#ffffff';
    const lobes = 16;
    const decalPts = [];
    for (let i = 0; i < lobes; i++) {
      const a = (i / lobes) * Math.PI * 2;
      const r = size * (0.28 + Math.cos(a * 3 + 0.4) * 0.055 + Math.sin(a * 5 + 1.1) * 0.045);
      decalPts.push({ x: Math.cos(a) * r, y: Math.sin(a) * r });
    }
    traceSmoothClosedSpline(ctx, decalPts);
    ctx.fill();

    // Small glossy satellite dots around main splat
    const sats = [
      [0.36, 0.14, 0.045], [-0.34, 0.22, 0.038], [0.18, -0.37, 0.042],
      [-0.25, -0.31, 0.032], [0.40, -0.18, 0.026], [-0.41, -0.05, 0.028],
    ];
    for (const [sx, sy, sr] of sats) {
      ctx.beginPath();
      ctx.arc(sx * size, sy * size, sr * size, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    const splatTex = new THREE.CanvasTexture(c);
    splatTex.colorSpace = THREE.SRGBColorSpace;

    const decalGeo = new THREE.PlaneGeometry(1.0, 1.0);
    const decalMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      map: splatTex,
      transparent: true,
      alphaTest: 0.12,
      roughness: 0.36,
      metalness: 0.0,
      clearcoat: 0.35,
      clearcoatRoughness: 0.32,
      envMapIntensity: 0.52,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -4,
      side: THREE.DoubleSide,
    });

    this.surfaceDecalMesh = new THREE.InstancedMesh(decalGeo, decalMat, MAX_SURFACE_DECALS);
    this.surfaceDecalMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.surfaceDecalMesh.frustumCulled = false;
    this.scene.add(this.surfaceDecalMesh);

    this._nextSurfaceDecalIdx = 0;
    this._clearSurfaceDecals();

    // Analytical 3D collision volumes for all static objects that can catch paint splatters:
    this._surfaceBoxes = [];
    this._surfaceSegments = [];

    // 1. All 8 paint tables: horizontal tabletop slab matching old_table.glb plank thickness
    const th = this.tableHeight;
    const tw = this.tableWidth;
    const td = this.tableDepth;
    const topThick = 0.036;
    for (const spec of PAINT_COLORS) {
      const cosY = Math.cos(-spec.yaw);
      const sinY = Math.sin(-spec.yaw);
      const cosInv = Math.cos(spec.yaw);
      const sinInv = Math.sin(spec.yaw);
      // Tabletop surface
      this._surfaceBoxes.push({
        cx: spec.tx,
        cz: spec.tz,
        cosY,
        sinY,
        cosInv,
        sinInv,
        minX: -tw * 0.5, maxX: tw * 0.5,
        minY: th - topThick, maxY: th,
        minZ: -td * 0.5, maxZ: td * 0.5,
        oriented: true,
        topOnly: true,
      });
    }
    this._tableBoxCount = this._surfaceBoxes.length;
  }

  _clearSurfaceDecals() {
    if (!this.surfaceDecalMesh) return;
    _m4.makeScale(0, 0, 0);
    for (let i = 0; i < MAX_SURFACE_DECALS; i++) {
      this.surfaceDecalMesh.setMatrixAt(i, _m4);
      this.surfaceDecalMesh.setColorAt(i, _cTmp.setHex(0xffffff));
    }
    this.surfaceDecalMesh.instanceMatrix.needsUpdate = true;
    this.surfaceDecalMesh.instanceColor.needsUpdate = true;
    this._nextSurfaceDecalIdx = 0;
  }

  _placeSurfaceDecal(px, py, pz, nx, ny, nz, size, r, g, b) {
    if (!this.surfaceDecalMesh) return;
    const idx = this._nextSurfaceDecalIdx;
    this._nextSurfaceDecalIdx = (this._nextSurfaceDecalIdx + 1) % MAX_SURFACE_DECALS;

    _vPos.set(px + nx * 0.005, py + ny * 0.005, pz + nz * 0.005);
    _vDir.set(nx, ny, nz).normalize();
    // PlaneGeometry faces +Z; align +Z to surface normal then spin randomly in-plane (zero allocations!)
    _qDrop.setFromUnitVectors(_vZUnit, _vDir);
    _qTmp.setFromAxisAngle(_vDir, Math.random() * Math.PI * 2);
    _qDrop.premultiply(_qTmp);
    _vScale.set(size, size * (0.82 + Math.random() * 0.36), 1.0);
    _m4.compose(_vPos, _qDrop, _vScale);

    this.surfaceDecalMesh.setMatrixAt(idx, _m4);
    _cTmp.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
    this.surfaceDecalMesh.setColorAt(idx, _cTmp);
    this.surfaceDecalMesh.instanceMatrix.needsUpdate = true;
    this.surfaceDecalMesh.instanceColor.needsUpdate = true;
  }

  _checkAndStampSurfaceHit(x, y, z, radius, r, g, b) {
    // Fast spatial early-out: skip checks when droplet is over open floor away from tables
    const nearTable = (Math.abs(x) >= 6.8 || Math.abs(z) >= 6.8) && y <= 1.05;
    if (!nearTable) return false;

    const pad = radius + 0.015;
    const decalSize = THREE.MathUtils.clamp(radius * 12.5, 0.045, 0.22);

    // Check table horizontal top/shelf slabs
    const tableEnd = this._tableBoxCount || this._surfaceBoxes.length;
    for (let i = 0; i < tableEnd; i++) {
      const box = this._surfaceBoxes[i];
      let lx = x, ly = y, lz = z;
      if (box.oriented) {
        const dx = x - box.cx;
        const dz = z - box.cz;
        lx = dx * box.cosY + dz * box.sinY;
        lz = -dx * box.sinY + dz * box.cosY;
      }

      if (box.topOnly) {
        if (
          lx < box.minX || lx > box.maxX ||
          lz < box.minZ || lz > box.maxZ ||
          ly < box.minY - pad || ly > box.maxY + pad
        ) {
          continue;
        }
        const edgeMargin = Math.min(lx - box.minX, box.maxX - lx, lz - box.minZ, box.maxZ - lz);
        const fittedSize = Math.min(decalSize, edgeMargin / 0.44);
        if (fittedSize < 0.025) continue;

        if (box.oriented) {
          const wx = box.cx + lx * box.cosInv + lz * box.sinInv;
          const wz = box.cz - lx * box.sinInv + lz * box.cosInv;
          this._placeSurfaceDecal(wx, box.maxY, wz, 0, 1, 0, fittedSize, r, g, b);
        } else {
          this._placeSurfaceDecal(lx, box.maxY, lz, 0, 1, 0, fittedSize, r, g, b);
        }
        return true;
      }

      if (
        lx >= box.minX - pad && lx <= box.maxX + pad &&
        ly >= box.minY - pad && ly <= box.maxY + pad &&
        lz >= box.minZ - pad && lz <= box.maxZ + pad
      ) {
        const dMinX = Math.abs(lx - box.minX);
        const dMaxX = Math.abs(box.maxX - lx);
        const dMaxY = Math.abs(box.maxY - ly);
        const dMinZ = Math.abs(lz - box.minZ);
        const dMaxZ = Math.abs(box.maxZ - lz);
        const m = Math.min(dMinX, dMaxX, dMaxY, dMinZ, dMaxZ);
        let hx = THREE.MathUtils.clamp(lx, box.minX, box.maxX);
        let hy = THREE.MathUtils.clamp(ly, box.minY, box.maxY);
        let hz = THREE.MathUtils.clamp(lz, box.minZ, box.maxZ);
        let nx = 0, ny = 1, nz = 0;
        if (m === dMaxY) { hy = box.maxY; nx = 0; ny = 1; nz = 0; }
        else if (m === dMinX) { hx = box.minX; nx = -1; ny = 0; nz = 0; }
        else if (m === dMaxX) { hx = box.maxX; nx = 1; ny = 0; nz = 0; }
        else if (m === dMinZ) { hz = box.minZ; nx = 0; ny = 0; nz = -1; }
        else { hz = box.maxZ; nx = 0; ny = 0; nz = 1; }

        const gantryDecalSize = Math.min(decalSize, 0.16);
        if (box.oriented) {
          const wx = box.cx + hx * box.cosInv + hz * box.sinInv;
          const wz = box.cz - hx * box.sinInv + hz * box.cosInv;
          const wnx = nx * box.cosInv + nz * box.sinInv;
          const wnz = -nx * box.sinInv + nz * box.cosInv;
          this._placeSurfaceDecal(wx, hy, wz, wnx, ny, wnz, gantryDecalSize, r, g, b);
        } else {
          this._placeSurfaceDecal(hx, hy, hz, nx, ny, nz, gantryDecalSize, r, g, b);
        }
        return true;
      }
    }

    return false;
  }

  _initSmearAndFootprintState() {
    const n = WET_GRID_W * WET_GRID_H;
    this._wetAmt = new Float32Array(n);
    this._wetR = new Float32Array(n);
    this._wetG = new Float32Array(n);
    this._wetB = new Float32Array(n);

    this._partSmear = {};
    for (const spec of SMEAR_PARTS) {
      // Persistent per-part bristle/contact channels with uneven longitudinal stagger so starts & ends are never straight!
      const bristleCount = 12;
      const bristles = Array.from({ length: bristleCount }, (_, idx) => {
        const baseLat = (idx / (bristleCount - 1) - 0.5) * 2.0; // -1..+1 across contact width
        const centerBias = 1.0 - Math.abs(baseLat);
        return {
          baseLat: baseLat + (Math.random() - 0.5) * 0.16,
          widthFrac: 0.055 + Math.pow(Math.random(), 1.45) * 0.145,
          longStagger: (centerBias * 0.18 - 0.09) + (Math.random() - 0.5) * 0.52,
          phase: Math.random() * Math.PI * 2,
          freq: 0.018 + Math.random() * 0.032,
          gapThreshold: 0.14 + Math.random() * 0.44, // Higher-threshold strands break up first into dry-brush streaks!
          alphaBias: 0.55 + Math.random() * 0.45,
          px: 0, py: 0, lastW: 2, lastA: 0, hasTip: false,
        };
      });
      this._partSmear[spec.name] = {
        load: 0,
        r: 224, g: 30, b: 38,
        lastX: 0, lastZ: 0,
        lastNx: 0, lastNy: 0,
        lastDirX: 1, lastDirY: 0,
        lastWidth: 20, lastLoad: 0,
        hasLast: false,
        hasLastNorm: false,
        needsEndCap: false,
        idleTime: 0,
        distPx: 0,
        bristles,
      };
    }

    // Separate bare-foot footprint trackers for left & right feet (with persistent staggered bristles for foot skids!)
    const makeFootBristles = () =>
      Array.from({ length: 8 }, (_, idx) => {
        const baseLat = (idx / 7 - 0.5) * 1.9;
        return {
          baseLat: baseLat + (Math.random() - 0.5) * 0.18,
          widthFrac: 0.08 + Math.random() * 0.14,
          longStagger: (1.0 - Math.abs(baseLat)) * 0.14 + (Math.random() - 0.5) * 0.48,
          phase: Math.random() * Math.PI * 2,
          freq: 0.025 + Math.random() * 0.035,
          gapThreshold: 0.18 + Math.random() * 0.40,
          alphaBias: 0.55 + Math.random() * 0.45,
          px: 0, py: 0, lastW: 2, lastA: 0, hasTip: false,
        };
      });
    const makeZoneState = (defs) =>
      defs.map((d) => ({ key: d.key, load: 0, r: 224, g: 30, b: 38 }));

    this._footPrintState = {
      leftFoot: {
        load: 0, r: 224, g: 30, b: 38, wasInContact: true, lastX: 0, lastZ: 0,
        lastNx: 0, lastNy: 0, lastDirX: 1, lastDirY: 0, lastWidth: 16, lastLoad: 0,
        hasLastNorm: false, needsEndCap: false, idleTime: 0, distPx: 0, stampCooldown: 0,
        bristles: makeFootBristles(),
        zones: makeZoneState(FOOT_ZONES),
        contacts: new Float32Array(FOOT_ZONES.length),
      },
      rightFoot: {
        load: 0, r: 224, g: 30, b: 38, wasInContact: true, lastX: 0, lastZ: 0,
        lastNx: 0, lastNy: 0, lastDirX: 1, lastDirY: 0, lastWidth: 16, lastLoad: 0,
        hasLastNorm: false, needsEndCap: false, idleTime: 0, distPx: 0, stampCooldown: 0,
        bristles: makeFootBristles(),
        zones: makeZoneState(FOOT_ZONES),
        contacts: new Float32Array(FOOT_ZONES.length),
      },
    };

    // Separate bare-hand handprint trackers for left & right hands (per-zone partial palm/finger prints + hand skids!)
    this._handPrintState = {
      leftHand: {
        load: 0, r: 224, g: 30, b: 38, wasInContact: false, lastX: 0, lastZ: 0,
        lastNx: 0, lastNy: 0, lastDirX: 1, lastDirY: 0, lastWidth: 16, lastLoad: 0,
        hasLastNorm: false, needsEndCap: false, idleTime: 0, distPx: 0, stampCooldown: 0,
        bristles: makeFootBristles(),
        zones: makeZoneState(HAND_ZONES),
        contacts: new Float32Array(HAND_ZONES.length),
      },
      rightHand: {
        load: 0, r: 224, g: 30, b: 38, wasInContact: false, lastX: 0, lastZ: 0,
        lastNx: 0, lastNy: 0, lastDirX: 1, lastDirY: 0, lastWidth: 16, lastLoad: 0,
        hasLastNorm: false, needsEndCap: false, idleTime: 0, distPx: 0, stampCooldown: 0,
        bristles: makeFootBristles(),
        zones: makeZoneState(HAND_ZONES),
        contacts: new Float32Array(HAND_ZONES.length),
      },
    };

    // Reusable offscreen stamp & partial-contact mask canvases (zero overlap darkening!)
    this._footStampCanvas = document.createElement('canvas');
    this._footStampCanvas.width = 160;
    this._footStampCanvas.height = 260;
    this._footStampCtx = this._footStampCanvas.getContext('2d');

    this._handStampCanvas = document.createElement('canvas');
    this._handStampCanvas.width = 220;
    this._handStampCanvas.height = 240;
    this._handStampCtx = this._handStampCanvas.getContext('2d');

    this._printMaskCanvas = document.createElement('canvas');
    this._printMaskCanvas.width = 220;
    this._printMaskCanvas.height = 260;
    this._printMaskCtx = this._printMaskCanvas.getContext('2d');
  }

  /**
   * Builds per-material 512x512 UV paint overlay caches for the Old Man's skinned body
   * (zero triangular vertex tinting — every splatter, drip, smear, and painted foot sole
   * is rendered at crisp pixel resolution directly onto the skin & clothing UV textures!).
   */
  _initBodyPaintCache() {
    this._skinPaintLayers = [];
    this._footSoleUvPolys = { left: [], right: [] };
    this._bodyPartUvSamples = {};
    const partNames = Object.keys(this.ragdoll.parts);
    for (const p of partNames) this._bodyPartUvSamples[p] = [];
    this._skinLastUploadMs = 0;

    const pLFoot = this.ragdoll.parts.leftFoot.restBodyPos;
    const pRFoot = this.ragdoll.parts.rightFoot.restBodyPos;
    const seenLayers = new Set();

    let minY = Infinity;
    this.ragdoll.model.traverse((obj) => {
      if (!obj.isMesh || !obj.userData.restPosArray) return;
      const rp = obj.userData.restPosArray;
      for (let i = 1; i < rp.length; i += 3) {
        if (rp[i] < minY) minY = rp[i];
      }
    });
    if (!Number.isFinite(minY)) minY = 0;

    this.ragdoll.model.traverse((obj) => {
      if (!obj.isMesh || !obj.userData.restPosArray || !obj.geometry?.attributes?.uv) return;
      const geom = obj.geometry;
      const uvAttr = geom.attributes.uv;
      const rp = obj.userData.restPosArray;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      const idxAttr = geom.index;
      const totalIndices = idxAttr ? idxAttr.count : uvAttr.count;

      const groups = (geom.groups && geom.groups.length > 0)
        ? geom.groups
        : [{ start: 0, count: totalIndices, materialIndex: 0 }];

      for (const grp of groups) {
        const mat = mats[grp.materialIndex];
        const layer = mat?.userData?.paintLayer;
        if (!layer) continue;
        if (!seenLayers.has(layer)) {
          seenLayers.add(layer);
          // 64x64 in-RAM pigment cache eliminates synchronous ctx.getImageData() GPU readback stalls!
          if (!layer.mixGrid) layer.mixGrid = new Uint8Array(64 * 64 * 4);
          this._skinPaintLayers.push(layer);
        }

        const end = Math.min(totalIndices, grp.start + grp.count);
        for (let k = grp.start; k + 2 < end; k += 3) {
          const i0 = idxAttr ? idxAttr.getX(k) : k;
          const i1 = idxAttr ? idxAttr.getX(k + 1) : k + 1;
          const i2 = idxAttr ? idxAttr.getX(k + 2) : k + 2;

          // Triangle centroid in rest-pose world meters
          const cx = (rp[i0 * 3] + rp[i1 * 3] + rp[i2 * 3]) / 3;
          const cy = (rp[i0 * 3 + 1] + rp[i1 * 3 + 1] + rp[i2 * 3 + 1]) / 3;
          const cz = (rp[i0 * 3 + 2] + rp[i1 * 3 + 2] + rp[i2 * 3 + 2]) / 3;
          const hAboveSole = cy - minY;

          // 1. Collect exact foot sole / lower foot UV triangles for smooth pixel-level foot coating!
          if (hAboveSole < 0.068) {
            const dL = Math.hypot(cx - pLFoot.x, cz - pLFoot.z);
            const dR = Math.hypot(cx - pRFoot.x, cz - pRFoot.z);
            if (dL < 0.22 || dR < 0.22) {
              const side = dL <= dR ? 'left' : 'right';
              const refFoot = side === 'left' ? pLFoot : pRFoot;
              this._footSoleUvPolys[side].push({
                layer,
                u0: uvAttr.getX(i0), v0: uvAttr.getY(i0),
                u1: uvAttr.getX(i1), v1: uvAttr.getY(i1),
                u2: uvAttr.getX(i2), v2: uvAttr.getY(i2),
                hAboveSole,
                localX: cx - refFoot.x,
                localZ: cz - refFoot.z,
              });
            }
          }

          // 2. Subsample UV points across every ragdoll body part for crisp organic splatter stamping
          if ((k % 9) === 0) {
            let bestPart = null;
            let bestD2 = Infinity;
            for (let p = 0; p < partNames.length; p++) {
              const pn = partNames[p];
              const rpPart = this.ragdoll.parts[pn].restBodyPos;
              const dx = cx - rpPart.x;
              const dy = cy - rpPart.y;
              const dz = cz - rpPart.z;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 < bestD2) {
                bestD2 = d2;
                bestPart = pn;
              }
            }
            if (bestPart && bestD2 < 0.085) {
              const u = (uvAttr.getX(i0) + uvAttr.getX(i1) + uvAttr.getX(i2)) / 3;
              const v = (uvAttr.getY(i0) + uvAttr.getY(i1) + uvAttr.getY(i2)) / 3;
              this._bodyPartUvSamples[bestPart].push({ layer, u, v });
            }
          }
        }
      }
    });
  }

  _clearBodyPaint() {
    if (!this._skinPaintLayers) return;
    for (const layer of this._skinPaintLayers) {
      layer.ctx.clearRect(0, 0, layer.canvas.width, layer.canvas.height);
      if (layer.mixGrid) layer.mixGrid.fill(0);
      layer.tex.needsUpdate = true;
      layer.dirty = false;
    }
  }

  /**
   * Stamps a crisp, organic, pixel-resolution liquid paint splatter (irregular lobed body,
   * fine micro-droplets, optional gravity run drip & subtractive mixing via lock-free RAM grid!)
   */
  _stampSkinSplatter(layer, u, v, radiusPx, r, g, b, alpha = 0.92, withDrip = false) {
    const w = layer.canvas.width;
    const h = layer.canvas.height;
    const ctx = layer.ctx;
    const u01 = ((u % 1) + 1) % 1;
    const v01 = ((v % 1) + 1) % 1;
    const cx = u01 * w;
    const cy = (1.0 - v01) * h;

    // Fast lock-free RAM subtractive pigment lookup (zero synchronous GPU->CPU getImageData stalls!)
    let mixR = r, mixG = g, mixB = b;
    const grid = layer.mixGrid;
    if (grid) {
      const gx = Math.min(63, Math.floor(u01 * 64));
      const gy = Math.min(63, Math.floor((1.0 - v01) * 64));
      const gi = (gy * 64 + gx) * 4;
      if (grid[gi + 3] > 25) {
        const mixed = mixPigments(grid[gi], grid[gi + 1], grid[gi + 2], r, g, b, 0.58);
        mixR = mixed.r; mixG = mixed.g; mixB = mixed.b;
      }
      grid[gi] = mixR;
      grid[gi + 1] = mixG;
      grid[gi + 2] = mixB;
      grid[gi + 3] = Math.min(255, grid[gi + 3] + Math.round(alpha * 220));
    }

    const dr = Math.round(mixR * 0.72), dg = Math.round(mixG * 0.72), db = Math.round(mixB * 0.72);
    const angle = Math.random() * Math.PI * 2;
    const elong = 1.0 + Math.random() * 0.95;

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);
    const lobes = 14 + Math.floor(Math.random() * 6);
    const bodyPts = [];
    const ph1 = Math.random() * Math.PI * 2;
    const ph2 = Math.random() * Math.PI * 2;
    for (let i = 0; i < lobes; i++) {
      const a = (i / lobes) * Math.PI * 2;
      const jitter = 0.86 + Math.sin(a * 2 + ph1) * 0.14 + Math.cos(a * 3 + ph2) * 0.11 + (Math.random() - 0.5) * 0.14;
      bodyPts.push({
        x: Math.cos(a) * radiusPx * elong * jitter,
        y: Math.sin(a) * radiusPx * jitter,
      });
    }
    traceSmoothClosedSpline(ctx, bodyPts);

    const grad = ctx.createRadialGradient(0, 0, radiusPx * 0.1, 0, 0, radiusPx * elong * 1.15);
    grad.addColorStop(0.0, `rgba(${mixR}, ${mixG}, ${mixB}, ${alpha.toFixed(2)})`);
    grad.addColorStop(0.78, `rgba(${mixR}, ${mixG}, ${mixB}, ${(alpha * 0.95).toFixed(2)})`);
    grad.addColorStop(0.96, `rgba(${dr}, ${dg}, ${db}, ${(alpha * 0.86).toFixed(2)})`);
    grad.addColorStop(1.0, `rgba(${dr}, ${dg}, ${db}, 0.0)`);
    ctx.fillStyle = grad;
    ctx.fill();

    // Fine realistic spray satellite micro-dots around the splatter
    const satCount = 3 + Math.floor(Math.random() * 5);
    ctx.fillStyle = `rgba(${mixR}, ${mixG}, ${mixB}, ${(alpha * 0.90).toFixed(2)})`;
    for (let s = 0; s < satCount; s++) {
      const sa = Math.random() * Math.PI * 2;
      const sd = radiusPx * (1.05 + Math.random() * 1.9);
      const sr = Math.max(0.9, radiusPx * (0.12 + Math.random() * 0.22));
      ctx.beginPath();
      ctx.ellipse(Math.cos(sa) * sd * elong, Math.sin(sa) * sd, sr * 1.25, sr, sa, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();

    // Subtle thin vertical paint run drip on larger splashes
    if (withDrip && radiusPx >= 5.5) {
      const dripLen = radiusPx * (1.8 + Math.random() * 2.6);
      const dripW = Math.max(1.2, radiusPx * 0.24);
      ctx.save();
      ctx.fillStyle = `rgba(${mixR}, ${mixG}, ${mixB}, ${(alpha * 0.85).toFixed(2)})`;
      ctx.beginPath();
      ctx.moveTo(cx - dripW * 0.7, cy);
      ctx.quadraticCurveTo(cx - dripW * 0.4, cy + dripLen * 0.65, cx, cy + dripLen);
      ctx.quadraticCurveTo(cx + dripW * 0.4, cy + dripLen * 0.65, cx + dripW * 0.7, cy);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.arc(cx, cy + dripLen, dripW * 0.68, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    layer.dirty = true;
  }

  /**
   * Stamps realistic pixel-sharp liquid paint splatters & spray droplets across the Old Man's
   * arms, hands, torso, legs, and face when a paint tin explodes on impact!
   */
  _splatterBodyOnImpact(r, g, b) {
    if (!this._bodyPartUvSamples) return;
    const anchorParts = [
      'rightHand', 'rightForeArm', 'rightForeArm', 'rightUpperArm',
      'chest', 'chest', 'abdomen', 'abdomen', 'pelvis',
      'head', 'leftForeArm', 'leftUpperArm', 'rightThigh', 'leftThigh', 'rightShin', 'leftShin',
    ];
    for (let k = 0; k < 28; k++) {
      const pn = anchorParts[Math.floor(Math.random() * anchorParts.length)];
      const samples = this._bodyPartUvSamples[pn];
      if (!samples || samples.length === 0) continue;
      const sample = samples[Math.floor(Math.random() * samples.length)];
      const isFine = Math.random() < 0.55;
      const radPx = isFine ? (2.2 + Math.random() * 4.2) : (5.5 + Math.random() * 10.5);
      this._stampSkinSplatter(sample.layer, sample.u, sample.v, radPx, r, g, b, 0.92, !isFine && Math.random() < 0.45);
    }
  }

  /**
   * Localized bare-foot sole painting: only coats UV triangles within `spotRadiusM` of the exact
   * foot-local contact zone `(zoneLocalX, zoneLocalZ)` so stepping on a small droplet only smudges
   * that toe/heel/edge instead of flooding the entire foot!
   */
  _coatFootSoleZone(isLeft, zoneLocalX, zoneLocalZ, r, g, b, strength = 0.5, spotRadiusM = 0.065) {
    const polys = this._footSoleUvPolys?.[isLeft ? 'left' : 'right'];
    if (!polys || polys.length === 0 || strength < 0.03) return;

    const r2 = spotRadiusM * spotRadiusM;
    const touchedLayers = new Set();
    for (let i = 0; i < polys.length; i++) {
      const poly = polys[i];
      const dx = poly.localX - zoneLocalX;
      const dz = poly.localZ - zoneLocalZ;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;

      // Smooth radial falloff from zone contact center
      const distFrac = Math.sqrt(d2) / spotRadiusM;
      const radial = 1.0 - distFrac * distFrac;
      let a = strength * radial;
      // Keep paint mostly on the sole bottom (0..2.4 cm), fading sharply up the sides unless soaked in a deep puddle
      const maxRimH = 0.024 + strength * 0.032;
      if (poly.hAboveSole > 0.018) {
        const f = Math.max(0, 1.0 - (poly.hAboveSole - 0.018) / Math.max(0.01, maxRimH - 0.018));
        a *= f * f * 0.65;
      }
      if (a < 0.04) continue;

      const layer = poly.layer;
      const w = layer.canvas.width;
      const h = layer.canvas.height;
      const ctx = layer.ctx;

      const wrap01 = (val) => ((val % 1) + 1) % 1;
      const x0 = wrap01(poly.u0) * w, y0 = (1.0 - wrap01(poly.v0)) * h;
      const x1 = wrap01(poly.u1) * w, y1 = (1.0 - wrap01(poly.v1)) * h;
      const x2 = wrap01(poly.u2) * w, y2 = (1.0 - wrap01(poly.v2)) * h;
      if (Math.abs(x0 - x1) > w * 0.25 || Math.abs(x1 - x2) > w * 0.25 || Math.abs(y0 - y1) > h * 0.25 || Math.abs(y1 - y2) > h * 0.25) continue;

      ctx.fillStyle = `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${Math.min(0.84, a).toFixed(2)})`;
      ctx.strokeStyle = ctx.fillStyle;
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(x0, y0);
      ctx.lineTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      touchedLayers.add(layer);
    }

    // Only splash tiny rim droplets onto the upper foot when stepping into a thick puddle (never from tiny floor drops!)
    if (strength > 0.48) {
      for (let k = 0; k < 2; k++) {
        const poly = polys[Math.floor(Math.random() * polys.length)];
        const d2 = (poly.localX - zoneLocalX) ** 2 + (poly.localZ - zoneLocalZ) ** 2;
        if (d2 <= r2 && poly.hAboveSole > 0.022) {
          this._stampSkinSplatter(poly.layer, poly.u0, poly.v0, 1.4 + Math.random() * 2.4, r, g, b, Math.min(0.82, strength), false);
        }
      }
    }

    for (const layer of touchedLayers) layer.dirty = true;
  }

  /**
   * Stamps organic streaky brush-smear smudges onto a body part's UV skin texture when sliding through wet paint!
   */
  _coatBodyPart(partName, r, g, b, strength = 0.35) {
    const samples = this._bodyPartUvSamples?.[partName];
    if (!samples || samples.length === 0) return;

    const count = 2 + Math.floor(Math.random() * 3);
    for (let k = 0; k < count; k++) {
      const sample = samples[Math.floor(Math.random() * samples.length)];
      const layer = sample.layer;
      const w = layer.canvas.width;
      const h = layer.canvas.height;
      const ctx = layer.ctx;
      const cx = (((sample.u % 1) + 1) % 1) * w;
      const cy = (1.0 - (((sample.v % 1) + 1) % 1)) * h;
      const angle = Math.random() * Math.PI * 2;
      const len = 10 + Math.random() * 18;
      const width = 2.0 + Math.random() * 4.5;

      // Multi-bristle streaky skin smudge (looks like real paint wiped across skin!)
      ctx.save();
      ctx.translate(cx, cy);
      ctx.rotate(angle);
      ctx.lineCap = 'round';
      for (let s = 0; s < 3; s++) {
        const offY = (s - 1) * width * 0.55;
        ctx.strokeStyle = `rgba(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)}, ${(strength * (0.45 + Math.random() * 0.45)).toFixed(2)})`;
        ctx.lineWidth = Math.max(1.0, width * (0.45 + Math.random() * 0.4));
        ctx.beginPath();
        ctx.moveTo(-len * 0.5, offY);
        ctx.quadraticCurveTo(0, offY + (Math.random() - 0.5) * 3.0, len * 0.5, offY);
        ctx.stroke();
      }
      ctx.restore();
      layer.dirty = true;
    }
  }

  clearPaint() {
    this.colorCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    this.displayCtx.clearRect(0, 0, this.displayW, this.displayH);
    this.bumpCtx.fillStyle = '#000000';
    this.bumpCtx.fillRect(0, 0, BUMP_W, BUMP_H);
    if (this.outerCtx) {
      this.outerCtx.clearRect(0, 0, OUTER_W, OUTER_H);
      this.outerTex.needsUpdate = true;
      this._outerDirty = false;
    }
    this._wetAmt.fill(0);
    for (const st of Object.values(this._partSmear)) {
      st.load = 0;
      st.hasLast = false;
      st.hasLastNorm = false;
      st.needsEndCap = false;
      st.idleTime = 0;
      st.distPx = 0;
    }
    for (const fp of Object.values(this._footPrintState)) {
      fp.load = 0;
      fp.hasLastNorm = false;
      fp.needsEndCap = false;
      fp.idleTime = 0;
      fp.distPx = 0;
      if (fp.zones) for (const z of fp.zones) z.load = 0;
    }
    for (const hp of Object.values(this._handPrintState)) {
      hp.load = 0;
      hp.wasInContact = false;
      hp.hasLastNorm = false;
      hp.needsEndCap = false;
      hp.idleTime = 0;
      hp.distPx = 0;
      if (hp.zones) for (const z of hp.zones) z.load = 0;
    }
    // Remove dynamic thrown cans & active spreading puddles
    while (this.thrownCans.length > 0) {
      this._disposeThrownCan(this.thrownCans.pop());
    }
    this._activePuddles.length = 0;

    // Wipe paint splatters off the Old Man's skin & feet, wrecking ball, and all table/gantry surface decals
    this._clearBodyPaint();
    this._clearSurfaceDecals();
    if (this.pendulum && this.pendulum.clearPaint) {
      this.pendulum.clearPaint();
    }

    this.colorTex.needsUpdate = true;
    this.bumpTex.needsUpdate = true;
    this._colorTexInitialized = true;
    this._bumpTexInitialized = true;
    this._canvasDirty = false;
    this._dirtyMinX = CANVAS_W;
    this._dirtyMinY = CANVAS_H;
    this._dirtyMaxX = 0;
    this._dirtyMaxY = 0;
    this._paintUsedLiters.clear();
  }

  /**
   * Imports a transferred 3480x3480 paint layer (+ optional 1024x1024 raised bump layer)
   * from Drop Studio so Pendulum painting builds directly on top of the existing sheet.
   */
  importPaperLayer(colorDrawable, bumpDrawable = null) {
    if (colorDrawable) {
      this.colorCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
      this.colorCtx.drawImage(colorDrawable, 0, 0, CANVAS_W, CANVAS_H);
      this.displayCtx.clearRect(0, 0, this.displayW, this.displayH);
      this.displayCtx.drawImage(this.colorCanvas, 0, 0, this.displayW, this.displayH);
      this.colorTex.needsUpdate = true;
      this._colorTexInitialized = true;
      this._canvasDirty = false;
      this._dirtyMinX = CANVAS_W;
      this._dirtyMinY = CANVAS_H;
      this._dirtyMaxX = 0;
      this._dirtyMaxY = 0;

      // Lightly seed the wet pigment grid where transferred paint exists so fresh splatters mix smoothly at overlaps
      const tmp = document.createElement('canvas');
      tmp.width = WET_GRID_W;
      tmp.height = WET_GRID_H;
      const tCtx = tmp.getContext('2d');
      tCtx.drawImage(colorDrawable, 0, 0, WET_GRID_W, WET_GRID_H);
      const data = tCtx.getImageData(0, 0, WET_GRID_W, WET_GRID_H).data;
      for (let i = 0; i < WET_GRID_W * WET_GRID_H; i++) {
        const a = data[i * 4 + 3] / 255;
        if (a > 0.15) {
          this._wetR[i] = data[i * 4];
          this._wetG[i] = data[i * 4 + 1];
          this._wetB[i] = data[i * 4 + 2];
          this._wetAmt[i] = Math.min(0.45, a * 0.45);
        }
      }
    }
    if (bumpDrawable) {
      this.bumpCtx.fillStyle = '#000000';
      this.bumpCtx.fillRect(0, 0, BUMP_W, BUMP_H);
      this.bumpCtx.drawImage(bumpDrawable, 0, 0, BUMP_W, BUMP_H);
      this.bumpTex.needsUpdate = true;
      this._bumpTexInitialized = true;
    }
  }

  /**
   * Dynamically updates 1 to 8 paint tins across their 8 dedicated tables (4 corners + 4 mid-edges).
   */
  setTinColors(hexList) {
    if (!Array.isArray(hexList) || hexList.length === 0) return;
    const count = Math.min(8, Math.max(1, hexList.length));
    const tmp = new THREE.Color();

    for (let idx = 0; idx < this.tablePots.length; idx++) {
      const pot = this.tablePots[idx];
      if (!pot) continue;
      const isActive = idx < count;
      pot.active = isActive;

      if (isActive && hexList[idx]) {
        const hexStr = hexList[idx];
        tmp.set(hexStr);
        const spec = pot.colorSpec;
        spec.hex = tmp.getHex();
        spec.hexStr = `#${tmp.getHexString()}`;
        spec.r = Math.round(tmp.r * 255);
        spec.g = Math.round(tmp.g * 255);
        spec.b = Math.round(tmp.b * 255);
        spec.label = spec.dir;

        if (pot.accentMat) pot.accentMat.color.copy(tmp);
        const colorMats = pot.mesh?.userData?.colorMaterials;
        if (colorMats) {
          for (const m of colorMats) m.color.copy(tmp);
        }
        if (pot.respawnTimer <= 0 && !pot.fadingIn) {
          pot.mesh.visible = true;
        }
      } else {
        pot.mesh.visible = false;
        pot.respawnTimer = 0;
        pot.fadingIn = false;
      }
    }
  }

  /**
   * Composites the user's chosen watercolor paper color + cold-press paper texture + all glossy
   * paint splatters/smears/footprints/handprints into a native 3480x3480 square canvas.
   */
  renderCompositeFloorCanvas(paperHex = '#faf6ee', paperTextureCanvas = null) {
    const out = document.createElement('canvas');
    out.width = CANVAS_W;
    out.height = CANVAS_H;
    const ctx = out.getContext('2d');

    // 1. User-selected watercolor paper base color
    ctx.fillStyle = paperHex;
    ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

    // 2. Multiply cold-press watercolor paper tooth & fibers across the sheet
    if (paperTextureCanvas) {
      ctx.save();
      ctx.globalCompositeOperation = 'multiply';
      const pat = ctx.createPattern(paperTextureCanvas, 'repeat');
      if (pat) {
        ctx.fillStyle = pat;
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
      }
      ctx.restore();
    }

    // 3. Direct 1:1 native 3480x3480 watercolor paper paint layer (zero upscaling!)
    ctx.drawImage(this.colorCanvas, 0, 0, CANVAS_W, CANVAS_H);
    return out;
  }

  /**
   * Downloads the full native 3480x3480 PNG locally.
   */
  exportFloorImage(paperHex = '#faf6ee', paperTextureCanvas = null) {
    const out = this.renderCompositeFloorCanvas(paperHex, paperTextureCanvas);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const link = document.createElement('a');
    link.download = `watercolor-paint-floor-${stamp}.png`;
    link.href = out.toDataURL('image/png');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }

  /**
   * Generates the full 3480x3480 archival PNG + a < 2 MB 1400x1400 cover image + a 350x350 thumbnail
   * for Tezos / objkt.com TZIP-21 minting!
   */
  exportMintImageSet(paperHex = '#faf6ee', paperTextureCanvas = null) {
    const fullCanvas = this.renderCompositeFloorCanvas(paperHex, paperTextureCanvas);
    const artifactPngDataUrl = fullCanvas.toDataURL('image/png');

    // Downsample cleanly to 1400x1400 cover image and guarantee byte size strictly < 2 MB!
    const coverCanvas = document.createElement('canvas');
    coverCanvas.width = 1400;
    coverCanvas.height = 1400;
    const coverCtx = coverCanvas.getContext('2d');
    coverCtx.imageSmoothingEnabled = true;
    coverCtx.imageSmoothingQuality = 'high';
    coverCtx.drawImage(fullCanvas, 0, 0, 1400, 1400);

    const MAX_COVER_BYTES = 1.95 * 1024 * 1024;
    const estimateBytes = (dataUrl) => {
      const comma = dataUrl.indexOf(',');
      return comma >= 0 ? Math.floor(((dataUrl.length - comma - 1) * 3) / 4) : dataUrl.length;
    };

    let displayWebpDataUrl = coverCanvas.toDataURL('image/webp', 0.90);
    if (!displayWebpDataUrl.startsWith('data:image/webp')) {
      displayWebpDataUrl = coverCanvas.toDataURL('image/jpeg', 0.88);
    }
    const mime = displayWebpDataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg';
    let q = 0.84;
    while (estimateBytes(displayWebpDataUrl) > MAX_COVER_BYTES && q >= 0.48) {
      displayWebpDataUrl = coverCanvas.toDataURL(mime, q);
      q -= 0.08;
    }

    // 350x350 crisp thumbnail for objkt gallery grids
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = 350;
    thumbCanvas.height = 350;
    const thumbCtx = thumbCanvas.getContext('2d');
    thumbCtx.imageSmoothingEnabled = true;
    thumbCtx.imageSmoothingQuality = 'high';
    thumbCtx.drawImage(coverCanvas, 0, 0, 350, 350);
    let thumbnailWebpDataUrl = thumbCanvas.toDataURL('image/webp', 0.84);
    if (!thumbnailWebpDataUrl.startsWith('data:image/webp')) {
      thumbnailWebpDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.84);
    }

    return {
      artifactPngDataUrl,
      displayWebpDataUrl,
      thumbnailWebpDataUrl,
      artifactBytes: estimateBytes(artifactPngDataUrl),
      coverBytes: estimateBytes(displayWebpDataUrl),
    };
  }

  pickRandomTablePot() {
    const active = this.getActiveTablePots();
    const idx = Math.floor(Math.random() * active.length);
    return active[idx];
  }

  pickTablePotByIndex(idx) {
    const active = this.getActiveTablePots();
    const safeIdx = ((Math.floor(idx || 0) % active.length) + active.length) % active.length;
    return active[safeIdx];
  }

  /**
   * Returns circular XZ obstacle descriptors for all 4 paint tables so the man steers cleanly around them.
   */
  getTableObstacles() {
    return PAINT_COLORS.map((spec) => ({
      x: spec.tx,
      z: spec.tz,
      radius: 0.86,
    }));
  }

  /**
   * Attaches the chosen paint pot cleanly into the Old Man's right hand and schedules a fresh refill on the table.
   */
  grabPot(potEntry) {
    this.dropHeldPotSilently();
    const spec = potEntry.colorSpec;

    // Temporarily hide the table pot and fade a fresh one back in 5.0s after pickup!
    potEntry.mesh.visible = false;
    potEntry.respawnTimer = 5.0;
    potEntry.fadingIn = false;
    potEntry.fadeInElapsed = 0;

    const heldMesh = buildPaintCanMesh(spec);
    // Flip wire bail handle straight upright so the Old Man carries it naturally by the handle!
    if (heldMesh.userData.handle) {
      heldMesh.userData.handle.rotation.x = 0;
    }
    this.scene.add(heldMesh);
    this.heldPot = {
      colorSpec: spec,
      mesh: heldMesh,
      handleGripY: heldMesh.userData.handleGripY || 0.216,
      swingX: 0,
      swingZ: 0,
      swingVelX: 0,
      swingVelZ: 0,
      paintVolume: 1.0,
      sloshX: 0,
      sloshZ: 0,
      sloshVelX: 0,
      sloshVelZ: 0,
      rimSpillCooldown: 0,
      smoothGripPos: new THREE.Vector3(),
      smoothHandVel: new THREE.Vector3(),
      prevHandVel: new THREE.Vector3(),
      hasSmoothGrip: false,
      hasPrevVel: false,
    };
    if (this.ragdoll.setCarryingRightHand) {
      this.ragdoll.setCarryingRightHand(true);
    }
    this._syncHeldPotTransform(0);
    return spec;
  }

  dropHeldPotSilently() {
    if (this.ragdoll.setCarryingRightHand) {
      this.ragdoll.setCarryingRightHand(false);
    }
    if (!this.heldPot) return;
    this.scene.remove(this.heldPot.mesh);
    this.heldPot = null;
  }

  getHeldColorLabel() {
    return this.heldPot ? this.heldPot.colorSpec.label : null;
  }

  _syncHeldPotTransform(dt = 0, interpAlpha = 1.0) {
    if (!this.heldPot) return;
    const hp = this.heldPot;
    const handPart = this.ragdoll.parts.rightHand;
    const chestPart = this.ragdoll.parts.chest;

    // Read render-interpolated hand & chest poses (matches skeleton 1:1 with zero 60Hz/120Hz beat jitter!)
    this.ragdoll._getPartInterpolatedPose(handPart, interpAlpha, _vPos, _qTmp);
    const hv = handPart.body.linvel();

    // Compute exact palm grip point inside his closed right fist (zero per-frame allocations!)
    _vPalmOff.set(0, -0.04, 0.015).applyQuaternion(_qTmp);
    const rawGripX = _vPos.x + _vPalmOff.x;
    const rawGripY = Math.max(hp.handleGripY + 0.12, _vPos.y + _vPalmOff.y);
    const rawGripZ = _vPos.z + _vPalmOff.z;

    const clampedDt = dt > 0.0005 ? Math.min(dt, 0.04) : 0;
    if (!hp.hasSmoothGrip || clampedDt <= 0) {
      hp.smoothGripPos.set(rawGripX, rawGripY, rawGripZ);
      hp.hasSmoothGrip = true;
    } else {
      const posAlpha = 1.0 - Math.exp(-26.0 * clampedDt);
      hp.smoothGripPos.x += (rawGripX - hp.smoothGripPos.x) * posAlpha;
      hp.smoothGripPos.y += (rawGripY - hp.smoothGripPos.y) * posAlpha;
      hp.smoothGripPos.z += (rawGripZ - hp.smoothGripPos.z) * posAlpha;
    }
    const gripX = hp.smoothGripPos.x;
    const gripY = hp.smoothGripPos.y;
    const gripZ = hp.smoothGripPos.z;

    // Real damped 2D gravity pendulum swing driven by low-pass filtered hand velocity (zero high-freq shake!)
    let ax = 0, ay = 0, az = 0;
    if (clampedDt > 0) {
      if (!hp.hasPrevVel) {
        hp.smoothHandVel.set(hv.x, hv.y, hv.z);
        hp.prevHandVel.set(hv.x, hv.y, hv.z);
        hp.hasPrevVel = true;
      } else {
        const velAlpha = 1.0 - Math.exp(-10.0 * clampedDt);
        hp.smoothHandVel.x += (hv.x - hp.smoothHandVel.x) * velAlpha;
        hp.smoothHandVel.y += (hv.y - hp.smoothHandVel.y) * velAlpha;
        hp.smoothHandVel.z += (hv.z - hp.smoothHandVel.z) * velAlpha;

        ax = THREE.MathUtils.clamp((hp.smoothHandVel.x - hp.prevHandVel.x) / clampedDt, -14, 14);
        ay = THREE.MathUtils.clamp((hp.smoothHandVel.y - hp.prevHandVel.y) / clampedDt, -14, 14);
        az = THREE.MathUtils.clamp((hp.smoothHandVel.z - hp.prevHandVel.z) / clampedDt, -14, 14);
        hp.prevHandVel.copy(hp.smoothHandVel);
      }

      const gOverL = Math.abs(this.world.gravity.y) / Math.max(0.18, hp.handleGripY);
      const damp = 8.8;
      const accZ = -ax / Math.max(0.22, hp.handleGripY) * 0.26 - gOverL * hp.swingZ - damp * hp.swingVelZ;
      const accX =  az / Math.max(0.22, hp.handleGripY) * 0.26 - gOverL * hp.swingX - damp * hp.swingVelX;
      hp.swingVelZ += accZ * clampedDt;
      hp.swingVelX += accX * clampedDt;
      hp.swingZ = THREE.MathUtils.clamp(hp.swingZ + hp.swingVelZ * clampedDt, -0.28, 0.28);
      hp.swingX = THREE.MathUtils.clamp(hp.swingX + hp.swingVelX * clampedDt, -0.28, 0.28);
    }

    // Align wire bail handle arch cleanly with his interpolated body heading
    this.ragdoll._getPartInterpolatedPose(chestPart, interpAlpha, null, _qDrop);
    _vDir.set(0, 0, 1).applyQuaternion(_qDrop);
    const bodyYaw = Math.atan2(_vDir.x, _vDir.z);

    // Combine body yaw + pendulum tilt using reusable scratch objects (zero GC!)
    _eSwing.set(hp.swingX, bodyYaw + Math.PI * 0.5, hp.swingZ, 'YXZ');
    _qSwing.setFromEuler(_eSwing);
    _vDownGrip.set(0, -hp.handleGripY, 0).applyQuaternion(_qSwing);
    hp.mesh.position.set(
      gripX + _vDownGrip.x,
      Math.max(0.165, gripY + _vDownGrip.y),
      gripZ + _vDownGrip.z
    );
    hp.mesh.quaternion.copy(_qSwing);

    // Real 2D shallow-water slosh oscillator inside the carried open paint tin!
    if (clampedDt > 0) {
      const gMag = Math.abs(this.world.gravity.y);
      _qInvTin.copy(_qSwing).invert();
      // Effective inertial gravity vector in tin's local frame (slosh tilts opposite acceleration & stays level with world gravity)
      _vGLocal.set(-ax * 0.85, -(gMag + ay * 0.35), -az * 0.85).applyQuaternion(_qInvTin);
      const downY = Math.max(2.5, -_vGLocal.y);
      const targetSloshX = THREE.MathUtils.clamp(Math.atan2(_vGLocal.z, downY) * 1.25, -0.52, 0.52);
      const targetSloshZ = THREE.MathUtils.clamp(Math.atan2(-_vGLocal.x, downY) * 1.25, -0.52, 0.52);

      // Underdamped fundamental slosh mode for a 21cm open paint can (natural freq ~11.5 rad/s, viscous latex damping)
      const kSlosh = 132.0;
      const cSlosh = 4.6;
      hp.sloshVelX += (kSlosh * (targetSloshX - hp.sloshX) - cSlosh * hp.sloshVelX) * clampedDt;
      hp.sloshVelZ += (kSlosh * (targetSloshZ - hp.sloshZ) - cSlosh * hp.sloshVelZ) * clampedDt;
      hp.sloshX = THREE.MathUtils.clamp(hp.sloshX + hp.sloshVelX * clampedDt, -0.52, 0.52);
      hp.sloshZ = THREE.MathUtils.clamp(hp.sloshZ + hp.sloshVelZ * clampedDt, -0.52, 0.52);

      updateTinLiquidVisual(hp.mesh, hp.paintVolume, hp.sloshX, hp.sloshZ);

      // Physical rim-crest overflow: if a slosh wave rises above the metal rim lip, spill droplets over that exact rim edge!
      hp.rimSpillCooldown = Math.max(0, hp.rimSpillCooldown - clampedDt);
      const sloshMag = Math.hypot(hp.sloshX, hp.sloshZ);
      const freeboard = (1.0 - hp.paintVolume * 0.86) * TIN_HEIGHT;
      const crestH = Math.sin(sloshMag) * TIN_RADIUS * 0.96;
      if (crestH > freeboard * 0.85 && hp.paintVolume > 0.12 && hp.rimSpillCooldown <= 0) {
        // High crest sits along local (+sin(sloshZ), 0, -sin(sloshX)) -> normalize on rim
        const localCrestX = -hp.sloshZ;
        const localCrestZ = hp.sloshX;
        const cl = Math.hypot(localCrestX, localCrestZ) || 1;
        _vRimRad.set((localCrestX / cl) * TIN_RADIUS, TIN_HEIGHT * 0.5, (localCrestZ / cl) * TIN_RADIUS);
        _vRimPos.copy(_vRimRad).applyQuaternion(_qSwing).add(hp.mesh.position);
        _vRimRad.set(localCrestX / cl, 0.35, localCrestZ / cl).applyQuaternion(_qSwing).normalize();

        const sp = hp.colorSpec;
        const waveSpd = Math.min(1.6, Math.hypot(hp.sloshVelX, hp.sloshVelZ) * 0.32 + 0.35);
        this._spawnDrop(
          _vRimPos.x, _vRimPos.y, _vRimPos.z,
          hv.x * 0.92 + _vRimRad.x * waveSpd,
          hv.y * 0.60 + 0.28 + _vRimRad.y * waveSpd * 0.5,
          hv.z * 0.92 + _vRimRad.z * waveSpd,
          0.003 + Math.random() * 0.004,
          sp.r, sp.g, sp.b
        );
        const prevVol = hp.paintVolume;
        hp.paintVolume = Math.max(0.08, hp.paintVolume - 0.0045);
        this._recordPaintUsed(sp, prevVol - hp.paintVolume);
        hp.rimSpillCooldown = 0.09 + Math.random() * 0.06;
      }
    }
  }

  _disposeThrownCan(can) {
    if (!can) return;
    if (can.colliderHandle !== undefined) {
      this.canColliderHandles.delete(can.colliderHandle);
    }
    if (can.body) {
      this.world.removeRigidBody(can.body);
    }
    if (can.mesh) {
      this.scene.remove(can.mesh);
      const mats = can.mesh.userData?.materials;
      if (mats) {
        for (const m of mats) m.dispose();
      }
    }
  }

  /**
   * Called the instant the Old Man is struck while carrying a paint pot:
   *  1. Launches the metal paint pot as a live tumbling Rapier3D dynamic rigid body
   *  2. Blasts 140-200 thick glossy fluid paint globules outward obeying exact 3D impact physics!
   */
  onRagdollStruck(impactSpeed, strikeDir = null) {
    if (!this.heldPot) return;

    const R = this.RAPIER;
    const spec = this.heldPot.colorSpec;
    const mesh = this.heldPot.mesh;
    const startVol = this.heldPot.paintVolume ?? 1.0;
    const startSloshX = this.heldPot.sloshX ?? 0;
    const startSloshZ = this.heldPot.sloshZ ?? 0;
    // Fold the wire bail handle down against the rim once released so it never pokes into the floor!
    if (mesh.userData?.handle) {
      mesh.userData.handle.rotation.x = 0.88;
    }
    const canPos = mesh.position.clone();
    const canQuat = mesh.quaternion.clone();
    this.heldPot = null;
    if (this.ragdoll.setCarryingRightHand) {
      this.ragdoll.setCarryingRightHand(false);
    }

    // Transfer full wrecking-ball impact momentum directly into the paint tin so it launches & tumbles like the man!
    const handVel = this.ragdoll.parts.rightHand.body.linvel();
    const chestVel = this.ragdoll.parts.chest.body.linvel();
    const ballVel = this.pendulum && this.pendulum.body ? this.pendulum.body.linvel() : null;
    const ballSpd = ballVel ? Math.hypot(ballVel.x, ballVel.y, ballVel.z) : 0;

    let vx, vy, vz;
    if (ballVel && ballSpd > 1.5) {
      // 50% heavier tin (5.4 kg): dense, grounded launch arc with lower loft & heavy thud
      const boost = 0.72 + Math.random() * 0.18;
      vx = ballVel.x * boost + (Math.random() - 0.5) * 1.4;
      vy = Math.max(1.75, ballVel.y * 0.35 + 1.85 + Math.random() * 0.95);
      vz = ballVel.z * boost + (Math.random() - 0.5) * 1.6;
    } else {
      vx = handVel.x * 0.42 + chestVel.x * 0.52;
      vy = Math.max(1.6, handVel.y * 0.40 + chestVel.y * 0.50 + 1.65);
      vz = handVel.z * 0.42 + chestVel.z * 0.52;
      if (strikeDir) {
        const kick = Math.max(3.6, Math.min(8.2, impactSpeed * 0.65));
        vx += strikeDir.x * kick;
        vy += Math.abs(strikeDir.y) * 0.8 + 0.9;
        vz += strikeDir.z * kick;
      }
    }

    // Offset slightly along launch velocity so the tin clears his hand cleanly without snagging
    const launchSpd = Math.hypot(vx, vy, vz) || 1;
    canPos.x += (vx / launchSpd) * 0.16;
    canPos.y = Math.max(0.25, canPos.y + 0.12);
    canPos.z += (vz / launchSpd) * 0.16;

    // Spawn live dynamic Rapier rigid body (5.4 kg — 50% heavier dense full metal paint tin!)
    const spinSign = Math.random() < 0.5 ? 1 : -1;
    const wx = spinSign * (4.4 + Math.random() * 3.8);
    const wy = (Math.random() - 0.5) * 3.8;
    const wz = -spinSign * (4.4 + Math.random() * 3.8);
    const canBody = this.world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(canPos.x, canPos.y, canPos.z)
        .setRotation({ x: canQuat.x, y: canQuat.y, z: canQuat.z, w: canQuat.w })
        .setLinvel(vx, vy, vz)
        .setAngvel({ x: wx, y: wy, z: wz })
        .setLinearDamping(0.28)
        .setAngularDamping(0.82)
        .setAdditionalSolverIterations(4)
        .setCcdEnabled(true)
        .setCanSleep(true)
    );
    const hullDesc = R.ColliderDesc.convexHull(TIN_HULL_VERTS) || R.ColliderDesc.cylinder(0.121, 0.111);
    const canCollider = this.world.createCollider(
      hullDesc
        .setMass(5.4)
        .setFriction(0.86)
        .setRestitution(0.12)
        .setCollisionGroups(makeCollisionGroups(COLLISION_BITS.world | COLLISION_BITS.head, 0xffff)),
      canBody
    );
    canBody.setLinvel({ x: vx, y: vy, z: vz }, true);
    canBody.setAngvel({ x: wx, y: wy, z: wz }, true);
    this.canColliderHandles.add(canCollider.handle);

    // Cap active dynamic cans to 10 (evict oldest first to keep physics snappy)
    if (this.thrownCans.length >= 10) {
      this._disposeThrownCan(this.thrownCans.shift());
    }

    // Immediate inertial impact splash drains ~36% of paint volume out of the open top; remaining ~64% sloshes & pours out during tumble/landing!
    const severity = THREE.MathUtils.clamp(impactSpeed / 9.0, 0.4, 1.25);
    const splashVolLoss = THREE.MathUtils.clamp(0.28 + severity * 0.14, 0.25, 0.45);
    const remainingVol = Math.max(0.08, startVol - splashVolLoss);
    this._recordPaintUsed(spec, startVol - remainingVol);
    updateTinLiquidVisual(mesh, remainingVol, startSloshX, startSloshZ);

    this.thrownCans.push({
      body: canBody,
      colliderHandle: canCollider.handle,
      mesh,
      materials: mesh.userData?.materials || [],
      colorSpec: spec,
      paintVolume: remainingVol,
      sloshX: startSloshX,
      sloshZ: startSloshZ,
      sloshVelX: (Math.random() - 0.5) * 6.0,
      sloshVelZ: (Math.random() - 0.5) * 6.0,
      prevLinVel: new THREE.Vector3(vx, vy, vz),
      spillAccum: 0,
      spillAmountMul: 0.28 + Math.random() * 1.25, // Randomized total spillage volume per fallen tin
      spillRateMul: 0.65 + Math.random() * 0.85,   // Randomized pour speed per fallen tin
      age: 0,
      fadeStartDelay: 2.5, // Start fading out 2.5 seconds after being hit!
      fadeDuration: 1.5,   // Smooth 1.5s fade-out before removal
      fading: false,
      fadeElapsed: 0,
    });

    // Splatter fresh wet paint directly onto the Old Man's body, arm, torso, legs & face, AND onto the wrecking ball!
    this._splatterBodyOnImpact(spec.r, spec.g, spec.b);
    // Coat his hands naturally per-zone from the exploding tin (right hand gripping bail gets soaked across palm/fingers; left gets partial splatter)
    if (this._handPrintState) {
      const applyHandSplash = (hp, baseLoads, mixWeight) => {
        if (!hp?.zones) return;
        let maxL = 0;
        for (let zi = 0; zi < hp.zones.length; zi++) {
          const z = hp.zones[zi];
          const add = baseLoads[zi] * (0.75 + Math.random() * 0.35);
          if (add < 0.05) continue;
          if (z.load < 0.05) {
            z.r = spec.r; z.g = spec.g; z.b = spec.b;
          } else {
            const m = mixPigments(z.r, z.g, z.b, spec.r, spec.g, spec.b, mixWeight);
            z.r = m.r; z.g = m.g; z.b = m.b;
          }
          z.load = Math.min(1.0, Math.max(z.load, add));
          if (z.load > maxL) maxL = z.load;
        }
        hp.load = Math.max(hp.load, maxL);
        hp.r = spec.r; hp.g = spec.g; hp.b = spec.b;
      };
      // Zones: [heel, thenar, hypothenar, indexMid, ringPinky]
      applyHandSplash(this._handPrintState.rightHand, [0.55, 0.85, 0.72, 0.92, 0.86], 0.72);
      applyHandSplash(this._handPrintState.leftHand,  [0.20, 0.35, 0.25, 0.55, 0.45], 0.55);
    }

    // Physically grounded inertial ejection from the OPEN MOUTH of the tin (not a fake 360° sphere!):
    // 1) Coherent upward/forward liquid sheet ripping out the open rim
    // 2) Inertial lag ribbon left behind as the tin accelerates violently away from the liquid
    // 3) Fine secondary rim-shear droplets breaking off the sheet edge
    _vMouth.set(0, 1, 0).applyQuaternion(canQuat).normalize();
    const mouthX = canPos.x + _vMouth.x * (TIN_HEIGHT * 0.5);
    const mouthY = Math.max(0.16, canPos.y + _vMouth.y * (TIN_HEIGHT * 0.5));
    const mouthZ = canPos.z + _vMouth.z * (TIN_HEIGHT * 0.5);

    // Build orthonormal tangent basis (t1, t2) on the open circular mouth plane
    if (Math.abs(_vMouth.y) < 0.9) _vRimRad.set(0, 1, 0).cross(_vMouth).normalize();
    else _vRimRad.set(1, 0, 0).cross(_vMouth).normalize();
    const t1x = _vRimRad.x, t1y = _vRimRad.y, t1z = _vRimRad.z;
    const t2x = _vMouth.y * t1z - _vMouth.z * t1y;
    const t2y = _vMouth.z * t1x - _vMouth.x * t1z;
    const t2z = _vMouth.x * t1y - _vMouth.y * t1x;

    // Direction the liquid lags behind relative to the suddenly accelerated tin
    const lagDx = handVel.x - vx, lagDy = handVel.y - vy, lagDz = handVel.z - vz;
    const lagLen = Math.hypot(lagDx, lagDy, lagDz) || 1;
    const lnx = lagDx / lagLen, lny = lagDy / lagLen, lnz = lagDz / lagLen;

    // Volume-proportional burst for a ~6.8 L industrial paint tin:
    // mix of heavy cohesive paint globs (22%), medium wave splashes (46%), and fine rim-shear mist (32%)
    const dropCount = Math.floor((220 + severity * 140) * Math.max(0.25, startVol));
    for (let i = 0; i < dropCount; i++) {
      const tier = Math.random();
      let rad;
      if (tier < 0.22) {
        // Heavy liquid slugs/globs ripping out of the main paint body
        rad = 0.018 + Math.random() * 0.017;
      } else if (tier < 0.68) {
        // Medium cohesive ribbon droplets
        rad = 0.009 + Math.random() * 0.011;
      } else {
        // Fine high-speed rim-shear spray
        rad = 0.003 + Math.random() * 0.006;
      }

      // Spawn directly across the open circular paint surface / lip rim!
      const ringA = Math.random() * Math.PI * 2;
      const ringR = Math.sqrt(Math.random()) * TIN_RADIUS * 0.92;
      const rx = (t1x * Math.cos(ringA) + t2x * Math.sin(ringA)) * ringR;
      const ry = (t1y * Math.cos(ringA) + t2y * Math.sin(ringA)) * ringR;
      const rz = (t1z * Math.cos(ringA) + t2z * Math.sin(ringA)) * ringR;

      const mode = Math.random();
      let dvx, dvy, dvz;
      if (mode < 0.44) {
        // Mode A: Coherent liquid wave/sheet shooting out the open mouth along tin forward/upward arc
        const sheetLift = (1.1 + Math.random() * 2.2) * (0.7 + severity * 0.35);
        const carryFrac = 0.52 + Math.random() * 0.30;
        const rimSpread = 0.45 + Math.random() * 0.95;
        dvx = vx * carryFrac + _vMouth.x * sheetLift + (rx / TIN_RADIUS) * rimSpread + (Math.random() - 0.5) * 0.55;
        dvy = vy * 0.42 + _vMouth.y * sheetLift + 0.45 + Math.random() * 0.85;
        dvz = vz * carryFrac + _vMouth.z * sheetLift + (rz / TIN_RADIUS) * rimSpread + (Math.random() - 0.5) * 0.55;
      } else if (mode < 0.78) {
        // Mode B: Inertial lag curtain — liquid left behind in midair as the heavy tin accelerates out from under it!
        const retainFrac = 0.16 + Math.random() * 0.30;
        const shearSpd = (0.65 + Math.random() * 1.9) * (0.65 + severity * 0.35);
        dvx = vx * retainFrac + handVel.x * 0.35 + (_vMouth.x * 0.75 + lnx * 0.45) * shearSpd + (Math.random() - 0.5) * 0.9;
        dvy = vy * 0.22 + (_vMouth.y * 0.75 + Math.max(0.15, lny * 0.35)) * shearSpd + 0.35 + Math.random() * 0.8;
        dvz = vz * retainFrac + handVel.z * 0.35 + (_vMouth.z * 0.75 + lnz * 0.45) * shearSpd + (Math.random() - 0.5) * 0.9;
      } else {
        // Mode C: Fine rim-edge breakup spray mist sheared off by the impact wake
        const mistSpd = (1.2 + Math.random() * 2.9) * (0.65 + severity * 0.4);
        dvx = vx * (0.35 + Math.random() * 0.35) + (rx / TIN_RADIUS) * mistSpd + (Math.random() - 0.5) * 1.2;
        dvy = vy * 0.30 + _vMouth.y * (0.8 + Math.random() * 1.4) + 0.35;
        dvz = vz * (0.35 + Math.random() * 0.35) + (rz / TIN_RADIUS) * mistSpd + (Math.random() - 0.5) * 1.2;
      }

      this._spawnDrop(
        mouthX + rx,
        Math.max(0.14, mouthY + ry),
        mouthZ + rz,
        dvx, dvy, dvz,
        rad,
        spec.r, spec.g, spec.b
      );
    }

    // AAA-style Ray-Projected High-Velocity Cast-Off Cone with Ragdoll Body Shadow Occlusion!
    // Projects fine directional whip-splatter jets out of the tin mouth onto the floor; rays blocked
    // by the man's torso/legs leave an authentic un-painted body shadow void behind him!
    this._rayProjectImpactCone(
      mouthX, mouthY, mouthZ,
      vx * 0.72 + _vMouth.x * 2.4,
      vy * 0.35 + _vMouth.y * 1.1 - 2.2,
      vz * 0.72 + _vMouth.z * 2.4,
      severity * Math.max(0.35, startVol),
      spec.r, spec.g, spec.b
    );
  }

  /**
   * Casts ray-projected grazing liquid jets from the tin burst onto the floor (`y = 0`),
   * testing 3D ray-vs-body occlusion against the ragdoll's torso/head/legs so blocked rays
   * leave a realistic paint-shadow silhouette on the canvas (like AAA blood ray projection!).
   */
  _rayProjectImpactCone(ox, oy, oz, dirX, dirY, dirZ, power, r, g, b) {
    if (!this.splatterAtlas || oy < 0.10) return;

    // Snapshot ragdoll body occluder spheres for fast ray-sphere shadow testing
    const occluders = [];
    if (this.ragdoll && this.ragdoll.parts) {
      const occNames = ['pelvis', 'abdomen', 'chest', 'head', 'leftThigh', 'rightThigh', 'leftShin', 'rightShin'];
      for (let i = 0; i < occNames.length; i++) {
        const part = this.ragdoll.parts[occNames[i]];
        if (!part || !part.body) continue;
        const pt = part.body.translation();
        occluders.push({
          x: pt.x,
          y: pt.y,
          z: pt.z,
          r2: Math.pow((part.radius || 0.12) * 1.25, 2),
        });
      }
    }

    const dLen = Math.hypot(dirX, dirY, dirZ) || 1;
    const baseDx = dirX / dLen;
    const baseDy = dirY / dLen;
    const baseDz = dirZ / dLen;

    const rayCount = Math.floor(18 + power * 14);
    for (let i = 0; i < rayCount; i++) {
      // Cone spread biased downward so rays intersect the studio floor at grazing 15°..65° incidence angles
      const spreadA = Math.random() * Math.PI * 2;
      const spreadR = Math.pow(Math.random(), 0.75) * (0.58 + power * 0.22);
      let rx = baseDx + Math.cos(spreadA) * spreadR;
      let ry = Math.min(-0.18, baseDy - 0.12 - Math.random() * 0.55);
      let rz = baseDz + Math.sin(spreadA) * spreadR;
      const rl = Math.hypot(rx, ry, rz) || 1;
      rx /= rl; ry /= rl; rz /= rl;

      // Exact ray intersection with floor plane y = 0.004
      const tFloor = (0.004 - oy) / ry;
      if (tFloor <= 0.15 || tFloor > 6.8) continue;

      // Check 3D occlusion against ragdoll body parts along [0.08 .. tFloor]
      let occluded = false;
      for (let k = 0; k < occluders.length; k++) {
        const oc = occluders[k];
        const ex = oc.x - ox;
        const ey = oc.y - oy;
        const ez = oc.z - oz;
        const proj = ex * rx + ey * ry + ez * rz;
        if (proj <= 0.08 || proj >= tFloor) continue;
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
      const distAtten = THREE.MathUtils.clamp(1.25 - tFloor * 0.14, 0.35, 1.0);
      const speed = (4.5 + Math.random() * 4.5) * distAtten;
      const rad = (0.006 + Math.pow(Math.random(), 1.7) * 0.015) * distAtten;

      this._paintFloorSplash(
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

  _spawnDrop(x, y, z, vx, vy, vz, radius, r, g, b) {
    let idx;
    if (this._activeDropCount < MAX_DROPS) {
      idx = this._activeDropCount++;
    } else {
      // Pool full: recycle oldest slot 0
      idx = 0;
    }
    const d = this.drops[idx];
    d.x = x; d.y = y; d.z = z;
    d.vx = vx; d.vy = vy; d.vz = vz;
    d.radius = radius;
    d.r = r; d.g = g; d.b = b;
    d.age = 0;

    _cTmp.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
    this.dropMesh.setColorAt(idx, _cTmp);
    this._dropsColorDirty = true;
  }

  _worldToCanvas(wx, wz) {
    const u = (wx - FLOOR_MIN_X) / FLOOR_W;
    const v = (wz - FLOOR_MIN_Z) / FLOOR_H;
    return {
      cx: u * CANVAS_W,
      cy: v * CANVAS_H,
      inBounds: u >= 0.005 && u <= 0.995 && v >= 0.005 && v <= 0.995,
    };
  }

  _depositWetPaint(wx, wz, r, g, b, amount) {
    const u = (wx - FLOOR_MIN_X) / FLOOR_W;
    const v = (wz - FLOOR_MIN_Z) / FLOOR_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return;
    const gx = Math.min(WET_GRID_W - 1, Math.floor(u * WET_GRID_W));
    const gz = Math.min(WET_GRID_H - 1, Math.floor(v * WET_GRID_H));
    const idx = gz * WET_GRID_W + gx;

    const prevAmt = this._wetAmt[idx];
    const newAmt = Math.min(1.0, prevAmt + amount);
    // Subtractive wet pigment mixing when two colors overlap!
    const blend = amount / Math.max(0.01, prevAmt + amount);
    if (prevAmt < 0.02) {
      this._wetR[idx] = r;
      this._wetG[idx] = g;
      this._wetB[idx] = b;
    } else {
      const mixed = mixPigments(this._wetR[idx], this._wetG[idx], this._wetB[idx], r, g, b, blend);
      this._wetR[idx] = mixed.r;
      this._wetG[idx] = mixed.g;
      this._wetB[idx] = mixed.b;
    }
    this._wetAmt[idx] = newAmt;
  }

  /**
   * Point-exact wet paint lookup (single 5cm cell under `(wx, wz)`, zero 3x3 neighbor bleed!)
   * so stepping near a tiny droplet never coats the whole foot or triggers false pickup.
   */
  _sampleWetPaintExact(wx, wz, consumeFrac = 0.20) {
    const u = (wx - FLOOR_MIN_X) / FLOOR_W;
    const v = (wz - FLOOR_MIN_Z) / FLOOR_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const gx = Math.min(WET_GRID_W - 1, Math.floor(u * WET_GRID_W));
    const gz = Math.min(WET_GRID_H - 1, Math.floor(v * WET_GRID_H));
    const idx = gz * WET_GRID_W + gx;
    const amt = this._wetAmt[idx];
    if (amt < 0.035) return null;
    const res = {
      amt,
      r: this._wetR[idx],
      g: this._wetG[idx],
      b: this._wetB[idx],
    };
    if (consumeFrac > 0) {
      this._wetAmt[idx] = Math.max(0, amt - amt * consumeFrac);
    }
    return res;
  }

  /**
   * Zero-allocation floor wetness lookup (0..1) under a world (wx, wz) foot position for Euphoria wet-paint slipping.
   */
  getFloorWetnessAt(wx, wz) {
    const u = (wx - FLOOR_MIN_X) / FLOOR_W;
    const v = (wz - FLOOR_MIN_Z) / FLOOR_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
    const gx = Math.min(WET_GRID_W - 1, Math.floor(u * WET_GRID_W));
    const gz = Math.min(WET_GRID_H - 1, Math.floor(v * WET_GRID_H));
    return this._wetAmt[gz * WET_GRID_W + gx];
  }

  _sampleWetPaint(wx, wz, consumeFrac = 0.12) {
    const u = (wx - FLOOR_MIN_X) / FLOOR_W;
    const v = (wz - FLOOR_MIN_Z) / FLOOR_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return null;
    const gx = Math.min(WET_GRID_W - 1, Math.floor(u * WET_GRID_W));
    const gz = Math.min(WET_GRID_H - 1, Math.floor(v * WET_GRID_H));

    let bestAmt = 0;
    let bestIdx = -1;
    for (let dz = -1; dz <= 1; dz++) {
      const nz = gz + dz;
      if (nz < 0 || nz >= WET_GRID_H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= WET_GRID_W) continue;
        const idx = nz * WET_GRID_W + nx;
        if (this._wetAmt[idx] > bestAmt) {
          bestAmt = this._wetAmt[idx];
          bestIdx = idx;
        }
      }
    }
    if (bestIdx < 0 || bestAmt < 0.04) return null;
    const res = {
      amt: bestAmt,
      r: this._wetR[bestIdx],
      g: this._wetG[bestIdx],
      b: this._wetB[bestIdx],
    };
    this._wetAmt[bestIdx] = Math.max(0, this._wetAmt[bestIdx] - bestAmt * consumeFrac);
    return res;
  }

  /**
   * Paints a realistic wet-on-wet capillary pigment-bleed & subtractive mixing seam right where
   * two different wet paint puddles/splashes overlap (e.g. Yellow + Blue -> Green edge diffusion!).
   */
  _paintWetEdgeBlend(wx, wz, blendRadiusM, r1, g1, b1, r2, g2, b2, wetStrength = 0.8) {
    const { cx, cy, inBounds } = this._worldToCanvas(wx, wz);
    if (!inBounds) return;
    const pxPerM = CANVAS_W / FLOOR_W;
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

    // Update wet grid at the overlap seam with the mixed pigment so footsteps pick up the blended colour!
    this._depositWetPaint(wx, wz, midMix.r, midMix.g, midMix.b, 0.45);
    this._markPaperDirty(cx, cy, radPx * elong + 6);
  }

  /**
   * AAA Game-Style Angle-Projected Liquid Splatter Renderer:
   *  - Selects physically matching fluid crown / oblique / grazing cast-off masks from `SplatterAtlas`
   *  - Applies exact incidence-angle floor projection, subtractive wet-on-wet pigment mixing,
   *    capillary darker meniscus edge pooling, raised specular heightmap, and fine pinpoint aerosol mist!
   */
  _paintFloorSplash(wx, wz, vx, vy, vz, radius, r, g, b) {
    const { cx, cy, inBounds } = this._worldToCanvas(wx, wz);
    const vHoriz = Math.hypot(vx, vz);
    const vVert = Math.max(0.45, Math.abs(vy));
    const impactRatio = vHoriz / vVert;
    const speedFactor = THREE.MathUtils.clamp(Math.hypot(vx, vy, vz) / 5.5, 0.45, 1.85);
    const angle = vHoriz > 0.15 ? Math.atan2(vz, vx) + (Math.random() - 0.5) * 0.10 : Math.random() * Math.PI * 2;

    if (!inBounds) {
      // Paint landing outside the 18m x 18m paper goes onto the outer concrete studio floor canvas
      if (this.outerCtx && wx > OUTER_MIN_X && wx < OUTER_MAX_X && wz > OUTER_MIN_Z && wz < OUTER_MAX_Z) {
        const ox = ((wx - OUTER_MIN_X) / OUTER_SPAN) * OUTER_W;
        const oy = ((wz - OUTER_MIN_Z) / OUTER_SPAN) * OUTER_H;
        const oPxPerM = OUTER_W / OUTER_SPAN;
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

    const pxPerM = CANVAS_W / FLOOR_W; // Native 193.3 px/m on the 3480x3480 watercolor sheet!
    const bScale = BUMP_W / CANVAS_W;
    const sizeJitter = 0.76 + Math.random() * 0.52;
    const baseR = Math.max(1.6, radius * pxPerM * (2.05 + speedFactor * 0.95) * sizeJitter);
    const elongation = THREE.MathUtils.clamp(1.0 + impactRatio * (0.78 + Math.random() * 0.42), 1.0, 4.2);

    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;

    // Subtractive wet-on-wet pigment mixing where new splatter overlaps another wet color
    const existingWet = this._sampleWetPaint(wx, wz, 0.0);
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
      // --- 1. HIGH-RES ANGLE-PROJECTED FLUID ATLAS STAMP (COLOR + MENISCUS RIM + BUMP) ---
      const variant = this.splatterAtlas.pickVariant(impactRatio);
      const stamped = this.splatterAtlas.prepareTintedStamp(
        variant,
        coreR, coreG, coreB,
        rimR, rimG, rimB,
        0.92 + Math.random() * 0.06
      );

      // True geometric oblique plane projection: grazing hits elongate smoothly along travel axis
      const flipY = Math.random() < 0.5 ? -1 : 1;
      const projX = THREE.MathUtils.clamp(1.0 + Math.max(0, impactRatio - 0.50) * 0.26, 1.0, 1.75);
      // Calibrate visual core size to match `baseR` (~5.4x baseR covers the full crown + spines + mist halo!)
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

      // Matching high-detail meniscus heightmap onto 1024x1024 glossy bump canvas!
      bCtx.save();
      bCtx.translate(cx * bScale, cy * bScale);
      bCtx.rotate(angle);
      bCtx.scale(1, flipY);
      bCtx.drawImage(variant.bumpCanvas, 0, 0, stamped.w, stamped.h, ax * bScale, ay * bScale, dw * bScale, dh * bScale);
      bCtx.restore();

      dirtyPad = Math.max(dw, dh) * 0.92 + 16;

      // --- 2. ULTRA-FINE PINPOINT AEROSOL MIST HALO (Photographic Close-Up Detail!) ---
      const fineMistCount = Math.min(14, Math.floor(4 + baseR * 0.35 + impactRatio * 2.2));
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
      // Crisp micro-droplet teardrop + 1–2 razor-fine mist specks for tiny spray droplets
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

    // Soft wet-on-wet capillary edge blend where a new splash overlaps a different wet puddle
    if (hadWetOverlap && existingWet) {
      const worldR = baseR / pxPerM;
      this._paintWetEdgeBlend(
        wx + (Math.random() - 0.5) * worldR * 0.6,
        wz + (Math.random() - 0.5) * worldR * 0.6,
        Math.max(0.022, worldR * 0.85),
        r, g, b,
        existingWet.r, existingWet.g, existingWet.b,
        existingWet.amt
      );
    }

    // Deposit wet paint strictly proportional to actual physical splash area (tiny 1cm drops stay tiny!)
    const worldR = baseR / pxPerM;
    const wetAmt = THREE.MathUtils.clamp(Math.pow(worldR / 0.048, 1.35) * 0.55, 0.045, 0.82);
    this._depositWetPaint(wx, wz, r, g, b, wetAmt);
    // Larger puddles (> 4cm radius) populate neighboring 5cm cells matching their real physical spread
    if (worldR > 0.042) {
      const cellM = FLOOR_W / WET_GRID_W;
      const spreadR = Math.min(0.16, worldR * Math.min(1.6, elongation * 0.72));
      const steps = Math.min(2, Math.ceil(spreadR / cellM));
      for (let dz = -steps; dz <= steps; dz++) {
        for (let dx = -steps; dx <= steps; dx++) {
          if (dx === 0 && dz === 0) continue;
          const distM = Math.hypot(dx * cellM, dz * cellM);
          if (distM <= spreadR) {
            const falloff = 1.0 - (distM / spreadR) * 0.65;
            this._depositWetPaint(wx + dx * cellM, wz + dz * cellM, r, g, b, wetAmt * falloff * 0.75);
          }
        }
      }
    }
    this._markPaperDirty(cx, cy, dirtyPad);
  }

  /**
   * Paints a jagged, unevenly tapered dry-brush bristle feather tip (with linear alpha fade & paper-tooth flecks)
   * at either the beginning or end of a body/foot smear so drag marks NEVER terminate in a straight edge!
   */
  _paintSmearTip(sx, sy, dirX, dirY, nx, ny, baseW, baseAlpha, tipLen, r, g, b) {
    if (tipLen < 1.5 || baseAlpha < 0.03) return;
    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;
    const bScale = BUMP_W / CANVAS_W;

    // Slight organic lateral hook/wander at the dry-brush tip
    const bend = (Math.random() - 0.5) * tipLen * 0.26;
    const ex = sx + dirX * tipLen + nx * bend;
    const ey = sy + dirY * tipLen + ny * bend;
    const mx = sx + dirX * (tipLen * 0.52) + nx * (bend * 0.35);
    const my = sy + dirY * (tipLen * 0.52) + ny * (bend * 0.35);
    const hw = baseW * 0.5;

    const grad = cCtx.createLinearGradient(sx, sy, ex, ey);
    grad.addColorStop(0.0, `rgba(${r}, ${g}, ${b}, ${baseAlpha.toFixed(3)})`);
    grad.addColorStop(0.45, `rgba(${r}, ${g}, ${b}, ${(baseAlpha * 0.58).toFixed(3)})`);
    grad.addColorStop(1.0, `rgba(${r}, ${g}, ${b}, 0.0)`);

    cCtx.fillStyle = grad;
    cCtx.beginPath();
    cCtx.moveTo(sx - nx * hw, sy - ny * hw);
    cCtx.quadraticCurveTo(mx - nx * (hw * 0.45), my - ny * (hw * 0.45), ex, ey);
    cCtx.quadraticCurveTo(mx + nx * (hw * 0.45), my + ny * (hw * 0.45), sx + nx * hw, sy + ny * hw);
    cCtx.closePath();
    cCtx.fill();

    // Subtle bump taper
    bCtx.fillStyle = `rgba(175, 175, 175, ${(baseAlpha * 0.45).toFixed(3)})`;
    bCtx.beginPath();
    bCtx.moveTo((sx - nx * hw) * bScale, (sy - ny * hw) * bScale);
    bCtx.lineTo(ex * bScale, ey * bScale);
    bCtx.lineTo((sx + nx * hw) * bScale, (sy + ny * hw) * bScale);
    bCtx.closePath();
    bCtx.fill();

    // 1-2 fine cold-press paper-tooth dry-brush flecks breaking off past the tip
    if (Math.random() < 0.72) {
      const nFlecks = 1 + (Math.random() < 0.45 ? 1 : 0);
      const ang = Math.atan2(dirY, dirX);
      for (let f = 0; f < nFlecks; f++) {
        const dFrac = 0.55 + Math.random() * 0.85;
        const fx = sx + dirX * (tipLen * dFrac) + nx * (bend * dFrac + (Math.random() - 0.5) * baseW * 0.9);
        const fy = sy + dirY * (tipLen * dFrac) + ny * (bend * dFrac + (Math.random() - 0.5) * baseW * 0.9);
        const frx = 1.2 + Math.random() * Math.max(2.0, baseW * 0.55);
        const fry = 0.6 + Math.random() * Math.max(1.0, baseW * 0.24);
        cCtx.save();
        cCtx.translate(fx, fy);
        cCtx.rotate(ang + (Math.random() - 0.5) * 0.25);
        cCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${(baseAlpha * (0.28 + Math.random() * 0.35)).toFixed(3)})`;
        cCtx.beginPath();
        cCtx.ellipse(0, 0, frx, fry, 0, 0, Math.PI * 2);
        cCtx.fill();
        cCtx.restore();
      }
    }

    this._markPaperDirty(ex, ey, tipLen + baseW + 8);
  }

  /**
   * Seals the trailing end of a finished drag mark with ragged, unevenly tapering dry-brush fibers!
   */
  _finishSmearCap(smearState) {
    if (!smearState || !smearState.needsEndCap) return;
    smearState.needsEndCap = false;
    smearState.hasLastNorm = false;
    smearState.idleTime = 0;

    const bristles = smearState.bristles;
    if (!bristles) return;
    const dirX = smearState.lastDirX;
    const dirY = smearState.lastDirY;
    const nx = smearState.lastNx;
    const ny = smearState.lastNy;
    const width = smearState.lastWidth || 20;
    const r = Math.round(smearState.r);
    const g = Math.round(smearState.g);
    const b = Math.round(smearState.b);

    this.colorCtx.save();
    this.bumpCtx.save();
    for (let s = 0; s < bristles.length; s++) {
      const br = bristles[s];
      if (!br.hasTip) continue;
      const tipLen = width * (0.20 + Math.pow(Math.random(), 1.35) * 0.62);
      // Taper soft wash halo first, then crisp dry-brush bristle core
      if (smearState.lastLoad > 0.24) {
        this._paintSmearTip(br.px, br.py, dirX, dirY, nx, ny, br.lastW * 2.1, br.lastA * 0.26, tipLen * 0.85, r, g, b);
      }
      this._paintSmearTip(br.px, br.py, dirX, dirY, nx, ny, br.lastW, br.lastA, tipLen, r, g, b);
      br.hasTip = false;
    }
    this.colorCtx.restore();
    this.bumpCtx.restore();
  }

  /**
   * Paints a continuous, organic dry-brush body/cloth smear across BOTH 3480x3480 color & 1024x1024 bump canvases!
   * Uses staggered per-bristle offsets + tapered noisy dry-brush start/end tips so drag marks have zero circular
   * stamping, zero join-overlap darkening, and zero straight ruler edges at beginnings or ends!
   */
  _paintSmear(x0, y0, x1, y1, width, load, r, g, b, smearState = null) {
    const dx = x1 - x0, dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.8) return;
    const dirX = dx / len, dirY = dy / len;
    let nx = -dirY, ny = dirX;
    const bScale = BUMP_W / CANVAS_W;

    const isStart = !smearState || !smearState.hasLastNorm;
    let n0x = nx, n0y = ny;
    let d0 = 0;
    if (smearState) {
      if (smearState.hasLastNorm) {
        if (nx * smearState.lastNx + ny * smearState.lastNy < 0) {
          nx = -nx;
          ny = -ny;
        }
        n0x = smearState.lastNx;
        n0y = smearState.lastNy;
      } else {
        // Fresh drag contact: re-jitter bristle stagger slightly so every new skid has a unique noisy contour!
        for (let s = 0; s < smearState.bristles.length; s++) {
          const br = smearState.bristles[s];
          const centerBias = 1.0 - Math.min(1.0, Math.abs(br.baseLat));
          br.longStagger = (centerBias * 0.22 - 0.11) + (Math.random() - 0.5) * 0.58;
          br.hasTip = false;
        }
      }
      d0 = smearState.distPx || 0;
      smearState.distPx = d0 + len;
      smearState.lastNx = nx;
      smearState.lastNy = ny;
      smearState.lastDirX = dirX;
      smearState.lastDirY = dirY;
      smearState.lastWidth = width;
      smearState.lastLoad = load;
      smearState.hasLastNorm = true;
      smearState.needsEndCap = true;
      smearState.idleTime = 0;
    }
    const d1 = d0 + len;
    const alpha = THREE.MathUtils.clamp(load * 0.78, 0.10, 0.84);
    const washFactor = load > 0.24 ? THREE.MathUtils.clamp((load - 0.22) * 0.34, 0.0, 0.26) : 0;

    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;
    cCtx.save();
    bCtx.save();
    cCtx.lineCap = 'butt';
    bCtx.lineCap = 'butt';

    // Persistent staggered dry-brush bristles + staggered soft wash bands (NO flat-cut wide quad!)
    const bristles = smearState?.bristles;
    if (bristles && bristles.length > 0) {
      for (let s = 0; s < bristles.length; s++) {
        const br = bristles[s];
        const tooth = 0.52 + 0.30 * Math.sin(d1 * br.freq * 2.7 + br.phase) + 0.18 * Math.cos(d1 * 0.095 + br.phase * 1.9);
        const presence = load * tooth;
        if (presence < br.gapThreshold * 0.42) {
          // If this bristle just lifted off the paper grain mid-stroke, taper its tip off cleanly!
          if (br.hasTip) {
            this._paintSmearTip(br.px, br.py, dirX, dirY, nx, ny, br.lastW, br.lastA, width * (0.14 + Math.random() * 0.26), r, g, b);
            br.hasTip = false;
          }
          continue;
        }

        const lat0 = (br.baseLat + 0.15 * Math.sin(d0 * br.freq + br.phase)) * width * 0.48;
        const lat1 = (br.baseLat + 0.15 * Math.sin(d1 * br.freq + br.phase)) * width * 0.48;
        const edgeFade = 1.0 - Math.min(0.65, Math.abs(br.baseLat) * 0.55);
        const taper = THREE.MathUtils.clamp((presence - br.gapThreshold * 0.38) / 0.45, 0.22, 1.0);
        const sw = Math.max(1.2, width * br.widthFrac * (0.55 + taper * 0.70));
        const sa = alpha * edgeFade * br.alphaBias * (0.35 + taper * 0.58);

        const stag = br.longStagger * width;
        const sx1 = x1 + nx * lat1 + dirX * stag;
        const sy1 = y1 + ny * lat1 + dirY * stag;

        let sx0, sy0;
        if (!isStart && br.hasTip) {
          sx0 = br.px;
          sy0 = br.py;
        } else {
          sx0 = x0 + n0x * lat0 + dirX * stag;
          sy0 = y0 + n0y * lat0 + dirY * stag;
          // Noisy tapered dry-brush entry tuft at the beginning of every bristle -> zero straight start edge!
          const entryLen = width * (0.18 + Math.pow(Math.random(), 1.35) * 0.56);
          if (washFactor > 0.02) {
            this._paintSmearTip(sx0, sy0, -dirX, -dirY, n0x, n0y, sw * 2.1, sa * washFactor, entryLen * 0.85, r, g, b);
          }
          this._paintSmearTip(sx0, sy0, -dirX, -dirY, n0x, n0y, sw, sa, entryLen, r, g, b);
        }

        // Staggered translucent under-wash halo per bristle (replaces the old straight-cut rectangular wash quad!)
        if (washFactor > 0.02) {
          cCtx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${(sa * washFactor).toFixed(3)})`;
          cCtx.lineWidth = sw * 2.2;
          cCtx.beginPath();
          cCtx.moveTo(sx0, sy0);
          cCtx.lineTo(sx1, sy1);
          cCtx.stroke();
        }

        // Crisp dry-brush core streak
        cCtx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${sa.toFixed(3)})`;
        cCtx.lineWidth = sw;
        cCtx.beginPath();
        cCtx.moveTo(sx0, sy0);
        cCtx.lineTo(sx1, sy1);
        cCtx.stroke();

        bCtx.strokeStyle = `rgba(185, 185, 185, ${(sa * 0.80).toFixed(3)})`;
        bCtx.lineWidth = Math.max(0.7, sw * bScale);
        bCtx.beginPath();
        bCtx.moveTo(sx0 * bScale, sy0 * bScale);
        bCtx.lineTo(sx1 * bScale, sy1 * bScale);
        bCtx.stroke();

        br.px = sx1;
        br.py = sy1;
        br.lastW = sw;
        br.lastA = sa;
        br.hasTip = true;
      }
    }

    // Occasional fine cold-press paper-tooth micro-skips along the smear edges
    if (len > 3.0 && Math.random() < 0.55) {
      const specks = 2 + Math.floor(Math.random() * 3);
      cCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${(alpha * 0.48).toFixed(3)})`;
      for (let k = 0; k < specks; k++) {
        const u = Math.random();
        const lat = (Math.random() - 0.5) * width * 1.05;
        const px = x0 + dx * u + nx * lat;
        const py = y0 + dy * u + ny * lat;
        const rx = 1.2 + Math.random() * 2.8;
        const ry = 0.7 + Math.random() * 1.4;
        cCtx.save();
        cCtx.translate(px, py);
        cCtx.rotate(Math.atan2(dy, dx));
        cCtx.beginPath();
        cCtx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
        cCtx.fill();
        cCtx.restore();
      }
    }

    cCtx.restore();
    bCtx.restore();
    const smPad = width * 1.25 + 14;
    this._markPaperDirty(x0, y0, smPad);
    this._markPaperDirty(x1, y1, smPad);
  }

  /**
   * Stamps a realistic, seamless anatomical bare-foot print (partial OR full depending on which
   * zones of his sole actually carry paint AND physically touch the watercolor paper!).
   */
  _stampFootprint(wx, wz, yaw, isLeft, zones, contacts) {
    const { cx, cy, inBounds } = this._worldToCanvas(wx, wz);
    if (!inBounds) return;

    // Aggregate per-zone effective print weights (paint load x real 3D floor contact)
    let maxWeight = 0;
    let sumWeight = 0;
    let avgR = 0, avgG = 0, avgB = 0;
    for (let i = 0; i < FOOT_ZONES.length; i++) {
      const w = zones[i].load * contacts[i];
      if (w > 0.03) {
        if (w > maxWeight) maxWeight = w;
        sumWeight += w;
        avgR += zones[i].r * w;
        avgG += zones[i].g * w;
        avgB += zones[i].b * w;
      }
    }
    if (maxWeight < 0.04 || sumWeight <= 0) return;
    avgR /= sumWeight;
    avgG /= sumWeight;
    avgB /= sumWeight;

    const pxPerM = CANVAS_W / FLOOR_W;
    const s = pxPerM * 0.042;
    const mirror = isLeft ? 1 : -1;

    const sc = this._footStampCanvas;
    const sctx = this._footStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 22.0; // Stamp-local scale unit (~180 px tall inside 160x260 offscreen canvas)

    const traceBareFootPaths = (ctx, unit, m) => {
      // 1. Single continuous anatomical sole silhouette (heel -> outer lateral edge -> forefoot ball -> medial arch -> heel)
      ctx.beginPath();
      ctx.moveTo(0.05 * m * unit, -3.95 * unit);
      ctx.bezierCurveTo(
        -1.15 * m * unit, -3.95 * unit,
        -1.42 * m * unit, -2.55 * unit,
        -1.22 * m * unit, -1.10 * unit
      );
      ctx.bezierCurveTo(
        -1.12 * m * unit,  0.10 * unit,
        -1.62 * m * unit,  1.25 * unit,
        -1.50 * m * unit,  2.15 * unit
      );
      ctx.bezierCurveTo(
        -1.35 * m * unit,  2.85 * unit,
         0.45 * m * unit,  3.10 * unit,
         1.35 * m * unit,  2.65 * unit
      );
      ctx.bezierCurveTo(
         1.82 * m * unit,  2.25 * unit,
         1.62 * m * unit,  1.15 * unit,
         0.82 * m * unit,  0.42 * unit
      );
      ctx.bezierCurveTo(
         0.28 * m * unit, -0.15 * unit,
         0.38 * m * unit, -1.35 * unit,
         0.92 * m * unit, -2.15 * unit
      );
      ctx.bezierCurveTo(
         1.22 * m * unit, -2.85 * unit,
         0.98 * m * unit, -3.95 * unit,
         0.05 * m * unit, -3.95 * unit
      );
      ctx.closePath();

      // 2. 5 separate natural angled oval toes
      const toes = [
        [ 1.18, 3.65, 0.56, 0.72, -0.12],
        [ 0.36, 3.85, 0.35, 0.52, -0.05],
        [-0.26, 3.68, 0.31, 0.45,  0.04],
        [-0.82, 3.36, 0.27, 0.38,  0.14],
        [-1.32, 2.92, 0.24, 0.32,  0.26],
      ];
      for (const [tx, ty, trx, tryy, trot] of toes) {
        ctx.moveTo((tx + trx) * m * unit, ty * unit);
        ctx.ellipse(tx * m * unit, ty * unit, trx * unit, tryy * unit, trot * m, 0, Math.PI * 2);
      }
    };

    // 1. Build opaque bare-foot silhouette with per-zone pigment variations + paper-tooth dry speckles
    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.52);
    sctx.fillStyle = `rgb(${Math.round(avgR)}, ${Math.round(avgG)}, ${Math.round(avgB)})`;
    traceBareFootPaths(sctx, u, mirror);
    sctx.fill('nonzero');

    // Tint localized zone pigments cleanly inside the foot silhouette (supports multi-color partial steps!)
    sctx.globalCompositeOperation = 'source-atop';
    for (let i = 0; i < FOOT_ZONES.length; i++) {
      const z = zones[i];
      const w = z.load * contacts[i];
      if (w < 0.04) continue;
      if (Math.hypot(z.r - avgR, z.g - avgG, z.b - avgB) > 12) {
        const def = FOOT_ZONES[i];
        const zx = def.sx * mirror * u;
        const zy = def.sy * u;
        const zr = def.rad * u * 1.15;
        const g = sctx.createRadialGradient(zx, zy, zr * 0.12, zx, zy, zr);
        g.addColorStop(0.0, `rgba(${Math.round(z.r)}, ${Math.round(z.g)}, ${Math.round(z.b)}, 0.92)`);
        g.addColorStop(1.0, `rgba(${Math.round(z.r)}, ${Math.round(z.g)}, ${Math.round(z.b)}, 0.0)`);
        sctx.fillStyle = g;
        sctx.beginPath();
        sctx.arc(zx, zy, zr, 0, Math.PI * 2);
        sctx.fill();
      }
    }

    // Subtle organic cold-press paper-grain dry speckles (stronger as paint wears thin!)
    const dryCount = Math.floor(14 + (1.0 - THREE.MathUtils.clamp(maxWeight, 0, 1)) * 48);
    sctx.globalCompositeOperation = 'destination-out';
    for (let k = 0; k < dryCount; k++) {
      const gx = (Math.random() - 0.5) * 3.4 * u;
      const gy = (Math.random() - 0.5) * 8.2 * u;
      const gr = (0.06 + Math.random() * 0.16) * u;
      sctx.fillStyle = `rgba(0, 0, 0, ${(0.22 + Math.random() * 0.42).toFixed(2)})`;
      sctx.beginPath();
      sctx.ellipse(gx, gy, gr * 1.3, gr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    // 2. Build partial contact x paint-load soft mask so ONLY zones that both carry paint & touch paper imprint!
    const mc = this._printMaskCanvas;
    const mctx = this._printMaskCtx;
    mctx.clearRect(0, 0, sw, sh);
    mctx.save();
    mctx.translate(sw * 0.5, sh * 0.52);
    for (let i = 0; i < FOOT_ZONES.length; i++) {
      const w = zones[i].load * contacts[i];
      if (w < 0.035) continue;
      const def = FOOT_ZONES[i];
      const zx = def.sx * mirror * u;
      const zy = def.sy * u;
      // Smaller wet load -> tighter partial dab; soaked zone -> full anatomical pad!
      const zr = def.rad * u * (0.52 + 0.62 * Math.min(1.0, Math.sqrt(w)));
      const peakA = THREE.MathUtils.clamp(w * 1.12, 0.10, 0.94);
      const mg = mctx.createRadialGradient(zx, zy, zr * 0.16, zx, zy, zr);
      mg.addColorStop(0.0, `rgba(255, 255, 255, ${peakA.toFixed(3)})`);
      mg.addColorStop(0.62, `rgba(255, 255, 255, ${(peakA * 0.72).toFixed(3)})`);
      mg.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
      mctx.fillStyle = mg;
      mctx.beginPath();
      mctx.arc(zx, zy, zr, 0, Math.PI * 2);
      mctx.fill();
    }
    mctx.restore();

    // Apply partial mask cleanly onto the foot silhouette (destination-in preserves zero-overlap edges!)
    sctx.save();
    sctx.globalCompositeOperation = 'destination-in';
    sctx.drawImage(mc, 0, 0, sw, sh, 0, 0, sw, sh);
    sctx.restore();

    // 3. Stamp onto 3480x3480 watercolor paper & bump map in ONE single pass!
    const drawScale = s / u;
    const drawW = sw * drawScale;
    const drawH = sh * drawScale;
    const cCtx = this.colorCtx;
    cCtx.save();
    cCtx.translate(cx, cy);
    cCtx.rotate(-yaw);
    cCtx.globalAlpha = 0.92;
    cCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.52, drawW, drawH);
    cCtx.restore();

    const bScale = BUMP_W / CANVAS_W;
    const bCtx = this.bumpCtx;
    bCtx.save();
    bCtx.translate(cx * bScale, cy * bScale);
    bCtx.rotate(-yaw);
    bCtx.globalAlpha = THREE.MathUtils.clamp(maxWeight * 0.65, 0.06, 0.72);
    bCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.52, drawW * bScale, drawH * bScale);
    bCtx.restore();

    this._markPaperDirty(cx, cy, s * 5.0 + 10);
  }

  /**
   * Stamps a realistic, seamless anatomical bare-hand print (partial OR full depending on which
   * palm/finger zones carry paint AND physically touch the watercolor paper!).
   */
  _stampHandprint(wx, wz, yaw, isLeft, zones, contacts) {
    const { cx, cy, inBounds } = this._worldToCanvas(wx, wz);
    if (!inBounds) return;

    let maxWeight = 0;
    let sumWeight = 0;
    let avgR = 0, avgG = 0, avgB = 0;
    for (let i = 0; i < HAND_ZONES.length; i++) {
      const w = zones[i].load * contacts[i];
      if (w > 0.03) {
        if (w > maxWeight) maxWeight = w;
        sumWeight += w;
        avgR += zones[i].r * w;
        avgG += zones[i].g * w;
        avgB += zones[i].b * w;
      }
    }
    if (maxWeight < 0.04 || sumWeight <= 0) return;
    avgR /= sumWeight;
    avgG /= sumWeight;
    avgB /= sumWeight;

    const pxPerM = CANVAS_W / FLOOR_W;
    const s = pxPerM * 0.031;
    const mirror = isLeft ? 1 : -1;

    const sc = this._handStampCanvas;
    const sctx = this._handStampCtx;
    const sw = sc.width;
    const sh = sc.height;
    const u = 26.0;

    const traceRoundedFinger = (ctx, x0, y0, len, radBase, radTip, ang) => {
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

    const drawOpaqueHand = (ctx, unit, m, fillStyle) => {
      ctx.fillStyle = fillStyle;
      ctx.beginPath();
      ctx.moveTo(-0.25 * m * unit, -2.55 * unit);
      ctx.bezierCurveTo(-1.35 * m * unit, -2.55 * unit, -1.78 * m * unit, -1.55 * unit, -1.66 * m * unit, -0.25 * unit);
      ctx.bezierCurveTo(-1.58 * m * unit,  0.75 * unit, -1.10 * m * unit,  1.25 * unit,  0.05 * m * unit,  1.32 * unit);
      ctx.bezierCurveTo( 1.05 * m * unit,  1.35 * unit,  1.56 * m * unit,  0.88 * unit,  1.54 * m * unit,  0.15 * unit);
      ctx.bezierCurveTo( 1.88 * m * unit, -0.58 * unit,  1.82 * m * unit, -1.78 * unit,  0.92 * m * unit, -2.38 * unit);
      ctx.bezierCurveTo( 0.48 * m * unit, -2.62 * unit,  0.05 * m * unit, -2.55 * unit, -0.25 * m * unit, -2.55 * unit);
      ctx.closePath();
      ctx.fill();

      traceRoundedFinger(ctx,  1.50 * m * unit, -0.42 * unit, 2.05 * unit, 0.36 * unit, 0.30 * unit, -0.78 * m);
      traceRoundedFinger(ctx,  1.00 * m * unit,  1.15 * unit, 2.55 * unit, 0.30 * unit, 0.24 * unit, -0.15 * m);
      traceRoundedFinger(ctx,  0.16 * m * unit,  1.28 * unit, 2.88 * unit, 0.31 * unit, 0.25 * unit, -0.02 * m);
      traceRoundedFinger(ctx, -0.66 * m * unit,  1.12 * unit, 2.58 * unit, 0.29 * unit, 0.23 * unit,  0.11 * m);
      traceRoundedFinger(ctx, -1.36 * m * unit,  0.72 * unit, 1.98 * unit, 0.26 * unit, 0.20 * unit,  0.27 * m);
    };

    // 1. Build opaque bare-hand silhouette with per-zone colors, cupped palm hollow & dry paper grain
    sctx.clearRect(0, 0, sw, sh);
    sctx.save();
    sctx.translate(sw * 0.5, sh * 0.56);
    drawOpaqueHand(sctx, u, mirror, `rgb(${Math.round(avgR)}, ${Math.round(avgG)}, ${Math.round(avgB)})`);

    sctx.globalCompositeOperation = 'source-atop';
    for (let i = 0; i < HAND_ZONES.length; i++) {
      const z = zones[i];
      const w = z.load * contacts[i];
      if (w < 0.04) continue;
      if (Math.hypot(z.r - avgR, z.g - avgG, z.b - avgB) > 12) {
        const def = HAND_ZONES[i];
        const zx = def.sx * mirror * u;
        const zy = def.sy * u;
        const zr = def.rad * u * 1.15;
        const g = sctx.createRadialGradient(zx, zy, zr * 0.12, zx, zy, zr);
        g.addColorStop(0.0, `rgba(${Math.round(z.r)}, ${Math.round(z.g)}, ${Math.round(z.b)}, 0.92)`);
        g.addColorStop(1.0, `rgba(${Math.round(z.r)}, ${Math.round(z.g)}, ${Math.round(z.b)}, 0.0)`);
        sctx.fillStyle = g;
        sctx.beginPath();
        sctx.arc(zx, zy, zr, 0, Math.PI * 2);
        sctx.fill();
      }
    }

    // Natural cupped palm-center hollow
    sctx.globalCompositeOperation = 'destination-out';
    const hollowGrad = sctx.createRadialGradient(
      -0.08 * mirror * u, -0.45 * u, 0.08 * u,
      -0.08 * mirror * u, -0.45 * u, 0.88 * u
    );
    hollowGrad.addColorStop(0.0, 'rgba(0, 0, 0, 0.82)');
    hollowGrad.addColorStop(0.55, 'rgba(0, 0, 0, 0.42)');
    hollowGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    sctx.fillStyle = hollowGrad;
    sctx.beginPath();
    sctx.ellipse(-0.08 * mirror * u, -0.45 * u, 0.85 * u, 0.98 * u, 0.15 * mirror, 0, Math.PI * 2);
    sctx.fill();

    // Subtle cold-press paper-tooth dry speckles
    const dryCount = Math.floor(18 + (1.0 - THREE.MathUtils.clamp(maxWeight, 0, 1)) * 52);
    for (let k = 0; k < dryCount; k++) {
      const gx = (Math.random() - 0.5) * 6.8 * u;
      const gy = (Math.random() - 0.5) * 7.6 * u;
      const gr = (0.06 + Math.random() * 0.15) * u;
      sctx.fillStyle = `rgba(0, 0, 0, ${(0.22 + Math.random() * 0.42).toFixed(2)})`;
      sctx.beginPath();
      sctx.ellipse(gx, gy, gr * 1.25, gr, Math.random() * Math.PI, 0, Math.PI * 2);
      sctx.fill();
    }
    sctx.restore();

    // 2. Build partial contact x paint-load mask (fingertips-only, palm-heel-only, thumb-edge-only, or full hand!)
    const mc = this._printMaskCanvas;
    const mctx = this._printMaskCtx;
    mctx.clearRect(0, 0, sw, sh);
    mctx.save();
    mctx.translate(sw * 0.5, sh * 0.56);
    for (let i = 0; i < HAND_ZONES.length; i++) {
      const w = zones[i].load * contacts[i];
      if (w < 0.035) continue;
      const def = HAND_ZONES[i];
      const zx = def.sx * mirror * u;
      const zy = def.sy * u;
      const zr = def.rad * u * (0.54 + 0.62 * Math.min(1.0, Math.sqrt(w)));
      const peakA = THREE.MathUtils.clamp(w * 1.12, 0.10, 0.94);
      const mg = mctx.createRadialGradient(zx, zy, zr * 0.16, zx, zy, zr);
      mg.addColorStop(0.0, `rgba(255, 255, 255, ${peakA.toFixed(3)})`);
      mg.addColorStop(0.62, `rgba(255, 255, 255, ${(peakA * 0.72).toFixed(3)})`);
      mg.addColorStop(1.0, 'rgba(255, 255, 255, 0.0)');
      mctx.fillStyle = mg;
      mctx.beginPath();
      mctx.arc(zx, zy, zr, 0, Math.PI * 2);
      mctx.fill();
    }
    mctx.restore();

    sctx.save();
    sctx.globalCompositeOperation = 'destination-in';
    sctx.drawImage(mc, 0, 0, sw, sh, 0, 0, sw, sh);
    sctx.restore();

    // 3. Composite onto 3480x3480 watercolor paper & bump map in ONE single pass!
    const drawScale = s / u;
    const drawW = sw * drawScale;
    const drawH = sh * drawScale;
    const cCtx = this.colorCtx;
    cCtx.save();
    cCtx.translate(cx, cy);
    cCtx.rotate(-yaw);
    cCtx.globalAlpha = 0.92;
    cCtx.drawImage(sc, -drawW * 0.5, -drawH * 0.56, drawW, drawH);
    cCtx.restore();

    const bScale = BUMP_W / CANVAS_W;
    const bCtx = this.bumpCtx;
    bCtx.save();
    bCtx.translate(cx * bScale, cy * bScale);
    bCtx.rotate(-yaw);
    bCtx.globalAlpha = THREE.MathUtils.clamp(maxWeight * 0.65, 0.05, 0.72);
    bCtx.drawImage(sc, -drawW * bScale * 0.5, -drawH * bScale * 0.56, drawW * bScale, drawH * bScale);
    bCtx.restore();

    this._markPaperDirty(cx, cy, s * 5.2 + 10);
  }

  _updateSmearingAndFootprints(simDt) {
    // 1. Torso/limb drag smearing when sliding or rolling through wet paint
    for (let i = 0; i < SMEAR_PARTS.length; i++) {
      const spec = SMEAR_PARTS[i];
      const part = this.ragdoll.parts[spec.name];
      if (!part) continue;

      const st = this._partSmear[spec.name];
      const pos = part.body.translation();
      const halfY = part.standHalfExtentY ?? part.radius;
      const inContact = (pos.y - halfY) < 0.065;

      if (!inContact) {
        if (st.needsEndCap) this._finishSmearCap(st);
        st.hasLast = false;
        st.hasLastNorm = false;
        if (st.load > 0) st.load = Math.max(0, st.load - simDt * 0.06);
        continue;
      }

      // Low consumption fraction (0.035) so spilled puddles remain wet for a long time and can be smeared repeatedly!
      const wet = this._sampleWetPaint(pos.x, pos.z, 0.035);
      if (wet) {
        const mixF = wet.amt / Math.max(0.05, st.load + wet.amt);
        if (st.load < 0.05) {
          st.r = wet.r; st.g = wet.g; st.b = wet.b;
        } else {
          const mixed = mixPigments(st.r, st.g, st.b, wet.r, wet.g, wet.b, mixF);
          st.r = mixed.r;
          st.g = mixed.g;
          st.b = mixed.b;
        }
        st.load = Math.min(1.0, Math.max(st.load, wet.amt) + wet.amt * 0.35);
        this._coatBodyPart(spec.name, wet.r, wet.g, wet.b, Math.min(0.45, wet.amt * 0.55));
      }

      if (st.hasLast && st.load > 0.05) {
        const slideDist = Math.hypot(pos.x - st.lastX, pos.z - st.lastZ);
        if (slideDist >= 0.025 && slideDist < 0.85) {
          const p0 = this._worldToCanvas(st.lastX, st.lastZ);
          const p1 = this._worldToCanvas(pos.x, pos.z);
          if (p0.inBounds && p1.inBounds) {
            const smearScale = (CANVAS_W / FLOOR_W) / 36.6;
            this._paintSmear(
              p0.cx, p0.cy, p1.cx, p1.cy,
              spec.widthPx * smearScale * (0.75 + st.load * 0.45),
              st.load,
              Math.round(st.r), Math.round(st.g), Math.round(st.b),
              st
            );
            this._depositWetPaint(pos.x, pos.z, st.r, st.g, st.b, st.load * 0.15);
            st.load = Math.max(0, st.load - slideDist * 0.42);
            if (st.load <= 0.05 && st.needsEndCap) {
              this._finishSmearCap(st);
            }
          }
          st.lastX = pos.x;
          st.lastZ = pos.z;
        } else if (slideDist >= 0.85) {
          if (st.needsEndCap) this._finishSmearCap(st);
          st.lastX = pos.x;
          st.lastZ = pos.z;
          st.hasLastNorm = false;
        } else if (st.needsEndCap) {
          // Body part came to rest on the paper -> seal trailing smear end with noisy dry-brush feather!
          st.idleTime += simDt;
          if (st.idleTime >= 0.07) {
            this._finishSmearCap(st);
          }
        }
      } else {
        if (st.needsEndCap) this._finishSmearCap(st);
        st.lastX = pos.x;
        st.lastZ = pos.z;
        st.hasLast = true;
        st.hasLastNorm = false;
      }
    }

    // 2. Partial & full bare-foot footprints + foot-slide smudges on leftFoot & rightFoot!
    for (const footName of ['leftFoot', 'rightFoot']) {
      const part = this.ragdoll.parts[footName];
      const fp = this._footPrintState[footName];
      if (!part || !fp) continue;

      fp.stampCooldown = Math.max(0, fp.stampCooldown - simDt);
      const pos = part.body.translation();
      const rot = part.body.rotation();
      const halfY = part.standHalfExtentY ?? 0.04;
      const isLeft = footName === 'leftFoot';
      const sideSign = isLeft ? 1 : -1;
      _qTmp.set(rot.x, rot.y, rot.z, rot.w);

      // Compute exact 3D floor contact weight & localized wet-paint pickup for each of the 5 sole zones
      let maxContact = 0;
      let maxPrintWeight = 0;
      let sumWeight = 0;
      let avgR = 0, avgG = 0, avgB = 0;
      let touchedPaintedZones = 0;

      for (let zi = 0; zi < FOOT_ZONES.length; zi++) {
        const def = FOOT_ZONES[zi];
        const z = fp.zones[zi];
        const lx = def.lx * sideSign;
        const lz = def.lz;
        _vZoneWorld.set(lx, -halfY, lz).applyQuaternion(_qTmp);
        const wx = pos.x + _vZoneWorld.x;
        const wy = pos.y + _vZoneWorld.y;
        const wz = pos.z + _vZoneWorld.z;

        // Zone touches canvas smoothly when within 0..5.8 cm of floor plane (catches brisk running footfalls & puddles!)
        const cWeight = THREE.MathUtils.clamp(1.0 - (wy - 0.006) / 0.058, 0, 1);
        fp.contacts[zi] = cWeight;
        if (cWeight > maxContact) maxContact = cWeight;

        if (cWeight > 0.12) {
          // Low consumption (0.035) so puddles stay wet for many footprints & smears
          const wet = this._sampleWetPaintExact(wx, wz, 0.035 * cWeight);
          if (wet) {
            // Thick puddles (wet.amt >= 0.30) deeply soak the foot (reservoir up to 2.1 for 14-18 fading prints!)
            const isPuddle = wet.amt >= 0.30;
            const effContact = isPuddle ? Math.max(0.60, cWeight) : cWeight;
            const pickup = isPuddle
              ? Math.min(2.45, wet.amt * effContact * 2.65)
              : Math.min(1.15, wet.amt * effContact * 1.25);
            if (z.load < 0.04) {
              z.r = wet.r; z.g = wet.g; z.b = wet.b;
            } else {
              const mixF = THREE.MathUtils.clamp(pickup / Math.max(0.05, z.load + pickup), 0.22, 0.78);
              const mixed = mixPigments(z.r, z.g, z.b, wet.r, wet.g, wet.b, mixF);
              z.r = mixed.r; z.g = mixed.g; z.b = mixed.b;
            }
            z.load = Math.min(2.45, Math.max(z.load, pickup));
            // Coat the localized sole zone thickly when stepping in a puddle
            const spotRadius = isPuddle ? (0.085 + wet.amt * 0.075) : (0.048 + wet.amt * 0.048);
            this._coatFootSoleZone(isLeft, lx, lz, z.r, z.g, z.b, Math.min(0.98, pickup * (isPuddle ? 1.15 : 0.92)), spotRadius);

            // Liquid puddle wicking: plunging a foot into wet paint splashes & coats neighboring sole zones too!
            if (isPuddle && pickup > 0.55) {
              for (let nzi = 0; nzi < FOOT_ZONES.length; nzi++) {
                if (nzi === zi) continue;
                const nz = fp.zones[nzi];
                const wickLoad = pickup * (0.72 + Math.random() * 0.18);
                if (nz.load < 0.05) {
                  nz.r = wet.r; nz.g = wet.g; nz.b = wet.b;
                } else {
                  const nm = mixPigments(nz.r, nz.g, nz.b, wet.r, wet.g, wet.b, 0.42);
                  nz.r = nm.r; nz.g = nm.g; nz.b = nm.b;
                }
                nz.load = Math.min(2.35, Math.max(nz.load, wickLoad));
              }
            }
          }
        }

        const pw = z.load * cWeight;
        if (pw > 0.035) {
          touchedPaintedZones++;
          if (pw > maxPrintWeight) maxPrintWeight = pw;
          sumWeight += pw;
          avgR += z.r * pw;
          avgG += z.g * pw;
          avgB += z.b * pw;
        }
      }

      const inContact = maxContact > 0.14;
      fp.load = maxPrintWeight;
      if (sumWeight > 0) {
        fp.r = avgR / sumWeight;
        fp.g = avgG / sumWeight;
        fp.b = avgB / sumWeight;
      }

      if (inContact) {
        const stepDist = Math.hypot(pos.x - fp.lastX, pos.z - fp.lastZ);
        if (maxPrintWeight > 0.045 && (!fp.wasInContact || (stepDist > 0.22 && fp.stampCooldown <= 0))) {
          if (fp.needsEndCap) this._finishSmearCap(fp);
          const fwd = _vDir.set(0, 0, 1).applyQuaternion(_qTmp);
          const footYaw = Math.atan2(fwd.x, fwd.z);
          this._stampFootprint(pos.x, pos.z, footYaw, isLeft, fp.zones, fp.contacts);
          // Smooth exponential transfer depletion (~9.5% per step) -> +50% longer trail of ~22-28 fading footprints!
          for (let zi = 0; zi < FOOT_ZONES.length; zi++) {
            const cw = fp.contacts[zi];
            if (cw > 0.12 && fp.zones[zi].load > 0) {
              fp.zones[zi].load = Math.max(0, fp.zones[zi].load * (1.0 - 0.095 * cw) - 0.008 * cw);
            }
          }
          fp.lastX = pos.x;
          fp.lastZ = pos.z;
          fp.hasLastNorm = false;
          fp.stampCooldown = 0.16;
        } else if (fp.wasInContact && maxPrintWeight > 0.09 && stepDist >= 0.065 && stepDist < 0.70) {
          // Subtle foot scuff only on real slide/skid (> 6.5 cm) — reduced by half in width & opacity!
          const p0 = this._worldToCanvas(fp.lastX, fp.lastZ);
          const p1 = this._worldToCanvas(pos.x, pos.z);
          if (p0.inBounds && p1.inBounds) {
            const smearScale = (CANVAS_W / FLOOR_W) / 36.6;
            const widthFrac = 0.45 + 0.65 * (touchedPaintedZones / FOOT_ZONES.length);
            this._paintSmear(
              p0.cx, p0.cy, p1.cx, p1.cy,
              1.9 * smearScale * widthFrac,
              Math.min(0.46, maxPrintWeight * 0.46),
              Math.round(fp.r), Math.round(fp.g), Math.round(fp.b),
              fp
            );
            this._depositWetPaint(pos.x, pos.z, fp.r, fp.g, fp.b, Math.min(0.45, maxPrintWeight * 0.14));
            for (let zi = 0; zi < FOOT_ZONES.length; zi++) {
              const cw = fp.contacts[zi];
              if (cw > 0.12 && fp.zones[zi].load > 0) {
                fp.zones[zi].load = Math.max(0, fp.zones[zi].load * Math.exp(-stepDist * 0.14 * cw) - stepDist * 0.018 * cw);
              }
            }
            if (fp.load <= 0.07 && fp.needsEndCap) {
              this._finishSmearCap(fp);
            }
          }
          fp.lastX = pos.x;
          fp.lastZ = pos.z;
        } else if (fp.needsEndCap) {
          fp.idleTime += simDt;
          if (fp.idleTime >= 0.07) {
            this._finishSmearCap(fp);
          }
        }
      } else {
        if (fp.needsEndCap) this._finishSmearCap(fp);
        fp.hasLastNorm = false;
      }
      fp.wasInContact = inContact;
    }

    // 3. Partial & full bare-hand prints + hand-slide skids on leftHand & rightHand!
    const handSpecs = [
      { handName: 'leftHand', foreName: 'leftForeArm', isLeft: true },
      { handName: 'rightHand', foreName: 'rightForeArm', isLeft: false },
    ];
    for (const hs of handSpecs) {
      const part = this.ragdoll.parts[hs.handName];
      const forePart = this.ragdoll.parts[hs.foreName];
      const hp = this._handPrintState[hs.handName];
      if (!part || !hp) continue;

      hp.stampCooldown = Math.max(0, hp.stampCooldown - simDt);
      const pos = part.body.translation();
      const rot = part.body.rotation();
      const handOut = hs.isLeft ? 1 : -1;
      _qTmp.set(rot.x, rot.y, rot.z, rot.w);

      let maxContact = 0;
      let maxPrintWeight = 0;
      let sumWeight = 0;
      let avgR = 0, avgG = 0, avgB = 0;
      let touchedPaintedZones = 0;

      for (let zi = 0; zi < HAND_ZONES.length; zi++) {
        const def = HAND_ZONES[zi];
        const z = hp.zones[zi];
        _vZoneWorld.set(def.lx * handOut, -0.018, def.lz).applyQuaternion(_qTmp);
        const wx = pos.x + _vZoneWorld.x;
        const wy = pos.y + _vZoneWorld.y;
        const wz = pos.z + _vZoneWorld.z;

        // Zone touches paper smoothly within 0..5.6 cm (captures fingertips-only, palm-heel, thumb-edge, or flat palm!)
        const cWeight = THREE.MathUtils.clamp(1.0 - (wy - 0.008) / 0.056, 0, 1);
        hp.contacts[zi] = cWeight;
        if (cWeight > maxContact) maxContact = cWeight;

        if (cWeight > 0.14) {
          const wet = this._sampleWetPaintExact(wx, wz, 0.045 * cWeight);
          if (wet) {
            const pickup = wet.amt * cWeight * 0.92;
            if (z.load < 0.04) {
              z.r = wet.r; z.g = wet.g; z.b = wet.b;
            } else {
              const mixF = THREE.MathUtils.clamp(pickup / Math.max(0.05, z.load + pickup), 0.15, 0.65);
              const mixed = mixPigments(z.r, z.g, z.b, wet.r, wet.g, wet.b, mixF);
              z.r = mixed.r; z.g = mixed.g; z.b = mixed.b;
            }
            z.load = Math.min(1.0, Math.max(z.load, pickup));
            this._coatBodyPart(hs.handName, z.r, z.g, z.b, Math.min(0.45, pickup * 0.45));
          }
        }

        const pw = z.load * cWeight;
        if (pw > 0.035) {
          touchedPaintedZones++;
          if (pw > maxPrintWeight) maxPrintWeight = pw;
          sumWeight += pw;
          avgR += z.r * pw;
          avgG += z.g * pw;
          avgB += z.b * pw;
        }
      }

      const inContact = maxContact > 0.14;
      hp.load = maxPrintWeight;
      if (sumWeight > 0) {
        hp.r = avgR / sumWeight;
        hp.g = avgG / sumWeight;
        hp.b = avgB / sumWeight;
      }

      if (inContact) {
        // Compute exact anatomical finger-pointing yaw from forearm -> hand (fallback to hand local outward X axis)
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
          const outAxis = _vDir.set(handOut, 0, 0).applyQuaternion(_qTmp);
          handYaw = Math.atan2(outAxis.x, outAxis.z);
        }

        const stepDist = Math.hypot(pos.x - hp.lastX, pos.z - hp.lastZ);
        if (maxPrintWeight > 0.055 && (!hp.wasInContact || (stepDist > 0.20 && hp.stampCooldown <= 0))) {
          if (hp.needsEndCap) this._finishSmearCap(hp);
          this._stampHandprint(pos.x, pos.z, handYaw, hs.isLeft, hp.zones, hp.contacts);
          for (let zi = 0; zi < HAND_ZONES.length; zi++) {
            const cw = hp.contacts[zi];
            if (cw > 0.14 && hp.zones[zi].load > 0) {
              hp.zones[zi].load = Math.max(0, hp.zones[zi].load - 0.16 * cw);
            }
          }
          hp.lastX = pos.x;
          hp.lastZ = pos.z;
          hp.hasLastNorm = false;
          hp.stampCooldown = 0.24;
        } else if (hp.wasInContact && maxPrintWeight > 0.07 && stepDist >= 0.045 && stepDist < 0.65) {
          // Hand sliding across paper -> organic dry-brush palm/finger skid scaled by contacting painted area!
          const p0 = this._worldToCanvas(hp.lastX, hp.lastZ);
          const p1 = this._worldToCanvas(pos.x, pos.z);
          if (p0.inBounds && p1.inBounds) {
            const smearScale = (CANVAS_W / FLOOR_W) / 36.6;
            const widthFrac = 0.35 + 0.65 * (touchedPaintedZones / HAND_ZONES.length);
            this._paintSmear(
              p0.cx, p0.cy, p1.cx, p1.cy,
              3.0 * smearScale * widthFrac,
              maxPrintWeight * 0.78,
              Math.round(hp.r), Math.round(hp.g), Math.round(hp.b),
              hp
            );
            for (let zi = 0; zi < HAND_ZONES.length; zi++) {
              const cw = hp.contacts[zi];
              if (cw > 0.14 && hp.zones[zi].load > 0) {
                hp.zones[zi].load = Math.max(0, hp.zones[zi].load - stepDist * 0.40 * cw);
              }
            }
            if (hp.load <= 0.07 && hp.needsEndCap) {
              this._finishSmearCap(hp);
            }
          }
          hp.lastX = pos.x;
          hp.lastZ = pos.z;
        } else if (hp.needsEndCap) {
          hp.idleTime += simDt;
          if (hp.idleTime >= 0.07) {
            this._finishSmearCap(hp);
          }
        }
      } else {
        if (hp.needsEndCap) this._finishSmearCap(hp);
        hp.hasLastNorm = false;
      }
      hp.wasInContact = inContact;
    }
  }

  /**
   * Feeds a live viscous spreading floor puddle anchored just ahead of a side-lying paint tin's open mouth.
   * Randomizes both the organic spillage pattern (asymmetric fingers, offshoot lobes, crooked flow bias)
   * and total spread volume so every fallen tin creates a unique, long-lasting wet pool!
   */
  _feedSidePourPuddle(can, lipX, lipZ, dirX, dirZ, volAdded, r, g, b) {
    if (volAdded <= 0) return;
    let puddle = can.pourPuddle;
    const anchorX = lipX + dirX * 0.045;
    const anchorZ = lipZ + dirZ * 0.045;

    if (!puddle || Math.hypot(anchorX - puddle.x, anchorZ - puddle.z) > 0.24) {
      const lobeCount = 28;
      const phases = [];
      const amps = [];
      // Stronger randomized multi-harmonic organic contour so no two spills ever share the same silhouette
      for (let h = 2; h <= 7; h++) {
        phases.push(Math.random() * Math.PI * 2);
        amps.push((0.08 + Math.random() * 0.10) / (h * 0.48));
      }
      // 1-3 random secondary offshoot tongues/fingers branching from the main puddle
      const fingerCount = 1 + Math.floor(Math.random() * 3);
      const fingers = [];
      for (let f = 0; f < fingerCount; f++) {
        fingers.push({
          ang: (Math.random() - 0.5) * 2.4,
          distFrac: 0.55 + Math.random() * 0.55,
          radFrac: 0.30 + Math.random() * 0.34,
          elong: 1.15 + Math.random() * 0.75,
        });
      }
      puddle = {
        x: anchorX,
        z: anchorZ,
        dirX,
        dirZ,
        angle: Math.atan2(dirZ, dirX) + (Math.random() - 0.5) * 0.45,
        fwdStretch: 0.16 + Math.random() * 0.58,
        sideSkew: (Math.random() - 0.5) * 0.36,
        spillScale: can.spillAmountMul ?? (0.4 + Math.random() * 1.1),
        r, g, b,
        vol: 0,
        rCurr: 0.016,
        rDrawn: 0.0,
        rTarget: 0.026,
        lobeCount,
        phases,
        amps,
        fingers,
        age: 0,
      };
      can.pourPuddle = puddle;
      this._activePuddles.push(puddle);
      if (this._activePuddles.length > 24) this._activePuddles.shift();
    }

    puddle.vol = Math.min(1.6, puddle.vol + volAdded * puddle.spillScale);
    // 4x smaller max puddle radius (~0.03m..0.135m) for crisp, realistically scaled paint pools
    puddle.rTarget = THREE.MathUtils.clamp(0.022 + Math.sqrt(puddle.vol) * (0.085 + puddle.spillScale * 0.028), 0.028, 0.135);
  }

  /**
   * Advances all active viscous floor puddles poured from side-lying tins, smoothly expanding their
   * randomized organic lobed contours across the watercolor paper (or outer concrete floor), bump map,
   * and saturating the entire puddle interior in the wet-paint grid so it stays wet for a long time!
   */
  _updateSpreadingPuddles(simDt) {
    if (!this._activePuddles || this._activePuddles.length === 0) return;
    const pxPerM = CANVAS_W / FLOOR_W;
    const bScale = BUMP_W / CANVAS_W;
    const cCtx = this.colorCtx;
    const bCtx = this.bumpCtx;

    for (let i = this._activePuddles.length - 1; i >= 0; i--) {
      const p = this._activePuddles[i];
      p.age += simDt;

      // Viscous spreading rate: fast initial gush, gradually slowing as the puddle thins out
      const remaining = p.rTarget - p.rCurr;
      if (remaining > 0.0008) {
        const spreadRate = 1.85 + 1.35 * Math.exp(-p.age * 0.65);
        p.rCurr += remaining * (1.0 - Math.exp(-spreadRate * simDt));
      }

      // Render whenever the advancing front has crept outward by >= 2.2 mm
      if (p.rCurr - p.rDrawn >= 0.0022) {
        p.rDrawn = p.rCurr;
        const { cx, cy, inBounds } = this._worldToCanvas(p.x, p.z);

        const tracePuddlePath = (ctx, radPx, scale = 1.0) => {
          const n = p.lobeCount;
          const pts = new Array(n);
          const shiftX = radPx * (p.fwdStretch * 0.36) * scale;
          for (let k = 0; k < n; k++) {
            const a = (k / n) * Math.PI * 2;
            let mod = 1.0;
            for (let h = 0; h < p.phases.length; h++) {
              mod += Math.sin(a * (h + 2) + p.phases[h]) * p.amps[h];
            }
            const cosA = Math.cos(a);
            const sinA = Math.sin(a);
            const fwdBias = cosA > 0 ? (1.0 + cosA * p.fwdStretch) : (0.76 + (1.0 + cosA) * 0.24);
            const sideBias = 1.0 + sinA * p.sideSkew;
            const rr = radPx * mod * fwdBias * sideBias * scale;
            pts[k] = {
              x: cosA * rr + shiftX,
              y: sinA * rr,
            };
          }
          traceSmoothClosedSpline(ctx, pts);

          // Random offshoot fingers / secondary lobes branching organically from the main spill
          if (p.fingers && p.rCurr > 0.032) {
            const growF = THREE.MathUtils.clamp((p.rCurr - 0.032) / 0.055, 0, 1);
            for (let f = 0; f < p.fingers.length; f++) {
              const fg = p.fingers[f];
              const fx = Math.cos(fg.ang) * radPx * fg.distFrac * scale + radPx * (p.fwdStretch * 0.25) * scale;
              const fy = Math.sin(fg.ang) * radPx * fg.distFrac * scale;
              const fr = radPx * fg.radFrac * growF * scale;
              if (fr > 1.2) {
                ctx.moveTo(fx + fr * fg.elong, fy);
                ctx.ellipse(fx, fy, fr * fg.elong, fr, fg.ang, 0, Math.PI * 2);
              }
            }
          }
        };

        if (inBounds) {
          const radPx = p.rCurr * pxPerM;
          let coreR = p.r, coreG = p.g, coreB = p.b;
          const existing = this._sampleWetPaintExact(p.x + p.dirX * p.rCurr * 0.6, p.z + p.dirZ * p.rCurr * 0.6, 0.0);
          if (existing && existing.amt > 0.08 && Math.hypot(existing.r - p.r, existing.g - p.g, existing.b - p.b) > 22) {
            const m = mixPigments(p.r, p.g, p.b, existing.r, existing.g, existing.b, Math.min(0.45, existing.amt * 0.35));
            coreR = m.r; coreG = m.g; coreB = m.b;
          }
          const rimR = Math.round(coreR * 0.78);
          const rimG = Math.round(coreG * 0.78);
          const rimB = Math.round(coreB * 0.78);

          // 1. Rich glossy color puddle with subtle darkened meniscus edge
          cCtx.save();
          cCtx.translate(cx, cy);
          cCtx.rotate(p.angle);
          const grad = cCtx.createRadialGradient(radPx * 0.12, 0, radPx * 0.15, radPx * 0.16, 0, radPx * (1.35 + p.fwdStretch * 0.4));
          grad.addColorStop(0.0, `rgba(${coreR}, ${coreG}, ${coreB}, 0.96)`);
          grad.addColorStop(0.76, `rgba(${coreR}, ${coreG}, ${coreB}, 0.94)`);
          grad.addColorStop(0.95, `rgba(${rimR}, ${rimG}, ${rimB}, 0.90)`);
          grad.addColorStop(1.0, `rgba(${rimR}, ${rimG}, ${rimB}, 0.0)`);
          cCtx.fillStyle = grad;
          tracePuddlePath(cCtx, radPx, 1.0);
          cCtx.fill();
          cCtx.restore();

          // 2. Raised liquid meniscus on bump canvas for specular sheen
          bCtx.save();
          bCtx.translate(cx * bScale, cy * bScale);
          bCtx.rotate(p.angle);
          const bRad = radPx * bScale;
          const bGrad = bCtx.createRadialGradient(bRad * 0.12, 0, bRad * 0.1, bRad * 0.16, 0, bRad * (1.32 + p.fwdStretch * 0.4));
          bGrad.addColorStop(0.0, 'rgba(225, 225, 225, 0.92)');
          bGrad.addColorStop(0.80, 'rgba(255, 255, 255, 0.95)');
          bGrad.addColorStop(0.96, 'rgba(110, 110, 110, 0.65)');
          bGrad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
          bCtx.fillStyle = bGrad;
          tracePuddlePath(bCtx, radPx, bScale);
          bCtx.fill();
          bCtx.restore();

          // 3. Detect overlapping wet paint of DIFFERENT colours around the advancing puddle edge
          //    and paint realistic wet-on-wet subtractive pigment bleed right along the contact seam!
          const rimProbes = 14;
          const offX = Math.cos(p.angle) * p.rCurr * (p.fwdStretch * 0.30);
          const offZ = Math.sin(p.angle) * p.rCurr * (p.fwdStretch * 0.30);
          for (let rp = 0; rp < rimProbes; rp++) {
            const a = (rp / rimProbes) * Math.PI * 2;
            const probeR = p.rCurr * (0.98 + (Math.cos(a - p.angle) > 0 ? p.fwdStretch * 0.32 : 0));
            const pxW = p.x + offX + Math.cos(a) * probeR;
            const pzW = p.z + offZ + Math.sin(a) * probeR;
            const hit = this._sampleWetPaintExact(pxW, pzW, 0.0);
            if (hit && hit.amt > 0.06 && Math.hypot(hit.r - p.r, hit.g - p.g, hit.b - p.b) > 22) {
              this._paintWetEdgeBlend(
                pxW, pzW,
                THREE.MathUtils.clamp(p.rCurr * 0.26, 0.028, 0.085),
                p.r, p.g, p.b,
                hit.r, hit.g, hit.b,
                hit.amt
              );
            }
          }

          // 4. Saturate the ENTIRE interior & rim of the puddle in the 360x360 wet-paint grid (0.95 wetness)
          //    so spilled paint remains wet for a long time and can be smeared & trod in repeatedly!
          const cellM = FLOOR_W / WET_GRID_W;
          const fillR = p.rCurr * (1.05 + p.fwdStretch * 0.25);
          const steps = Math.min(10, Math.ceil(fillR / cellM));
          for (let dz = -steps; dz <= steps; dz++) {
            for (let dx = -steps; dx <= steps; dx++) {
              const rx = dx * cellM;
              const rz = dz * cellM;
              if (rx * rx + rz * rz <= fillR * fillR) {
                this._depositWetPaint(p.x + offX + rx, p.z + offZ + rz, p.r, p.g, p.b, 0.95);
              }
            }
          }

          this._markPaperDirty(cx, cy, radPx * (1.85 + p.fwdStretch * 0.5) + 14);
        } else if (this.outerCtx && p.x > OUTER_MIN_X && p.x < OUTER_MAX_X && p.z > OUTER_MIN_Z && p.z < OUTER_MAX_Z) {
          const ox = ((p.x - OUTER_MIN_X) / OUTER_SPAN) * OUTER_W;
          const oy = ((p.z - OUTER_MIN_Z) / OUTER_SPAN) * OUTER_H;
          const oRadPx = p.rCurr * (OUTER_W / OUTER_SPAN);
          this.outerCtx.save();
          this.outerCtx.translate(ox, oy);
          this.outerCtx.rotate(p.angle);
          this.outerCtx.fillStyle = `rgba(${p.r}, ${p.g}, ${p.b}, 0.92)`;
          tracePuddlePath(this.outerCtx, oRadPx, 1.0);
          this.outerCtx.fill();
          this.outerCtx.restore();
          this._outerDirty = true;
        }
      }

      // Retire puddle animation once it has finished spreading (its wet paint stays in _wetAmt!)
      if (p.age > 8.5 || (remaining <= 0.0012 && p.age > 1.2)) {
        this._activePuddles.splice(i, 1);
      }
    }
  }

  update(simDt, nowMs, currentFps = 60, interpAlpha = 1.0) {
    if (simDt <= 0) return;

    // 1. Fade a fresh paint tin back onto the table 5.0 seconds after the last one was picked up!
    for (const pot of this.tablePots) {
      if (!pot.active) continue;
      if (!pot.mesh.visible && pot.respawnTimer > 0) {
        pot.respawnTimer -= simDt;
        if (pot.respawnTimer <= 0) {
          pot.respawnTimer = 0;
          pot.fadingIn = true;
          pot.fadeInElapsed = 0;
          pot.mesh.visible = true;
          const mats = pot.mesh.userData?.materials || [];
          for (const m of mats) {
            m.transparent = true;
            m.opacity = 0;
            m.depthWrite = false;
            m.needsUpdate = true;
          }
          pot.mesh.traverse((ch) => {
            if (ch.isMesh) ch.castShadow = false;
          });
        }
      } else if (pot.fadingIn) {
        pot.fadeInElapsed += simDt;
        const u = Math.min(1, pot.fadeInElapsed / (pot.fadeInDuration || 0.90));
        const alpha = u * u * (3 - 2 * u); // Smoothstep fade-in
        const mats = pot.mesh.userData?.materials || [];
        for (const m of mats) {
          m.opacity = alpha;
          m.depthWrite = alpha > 0.5;
        }
        if (alpha > 0.45) {
          pot.mesh.traverse((ch) => {
            if (ch.isMesh && ch.geometry === TIN_GEOS.body) ch.castShadow = true;
          });
        }
        if (u >= 1) {
          pot.fadingIn = false;
          for (const m of mats) {
            m.transparent = false;
            m.opacity = 1;
            m.depthWrite = true;
            m.needsUpdate = true;
          }
        }
      }
    }

    // 2. Keep held pot hanging naturally by its upright wire handle with live 2D liquid sloshing & rim-crest overflow!
    if (this.heldPot) {
      this._syncHeldPotTransform(simDt, interpAlpha);
    }

    // 3. Sync tumbling dynamic thrown paint cans: real sloshing, centrifugal rim slinging, side-lying pouring & settle!
    const gMag = Math.abs(this.world.gravity.y);
    const invSimDt = simDt > 0.0005 ? 1.0 / Math.max(simDt, 0.004) : 0;
    for (let i = this.thrownCans.length - 1; i >= 0; i--) {
      const can = this.thrownCans[i];
      can.age += simDt;
      const t = can.body.translation();
      const r = can.body.rotation();

      // Only rescue deep tunneling (never artificially prop up a tilted tin — let the flat-capped convex hull lay it flat!)
      let cy = t.y;
      if (cy < 0.05) {
        cy = 0.125;
        can.body.setTranslation({ x: t.x, y: cy, z: t.z }, true);
      }

      can.mesh.position.set(t.x, cy, t.z);
      can.mesh.quaternion.set(r.x, r.y, r.z, r.w);

      let lv = can.body.linvel();
      let av = can.body.angvel();

      // Strong realistic floor rolling & spin resistance once the tin touches the floor (stops spinning quickly!)
      if (cy < 0.24 && Math.abs(lv.y) < 1.2) {
        const angDecay = Math.exp(-9.5 * simDt);
        const linDecay = Math.exp(-3.6 * simDt);
        let nx = av.x * angDecay;
        let ny = av.y * angDecay;
        let nz = av.z * angDecay;
        let lvx = lv.x * linDecay;
        let lvy = lv.y;
        let lvz = lv.z * linDecay;

        const hSpd = Math.hypot(lvx, lvz);
        const wSpd = Math.hypot(nx, ny, nz);
        if (hSpd < 0.18 && wSpd < 0.65 && Math.abs(lvy) < 0.12) {
          nx = 0; ny = 0; nz = 0;
          lvx = 0; lvz = 0;
          if (!can.body.isSleeping()) {
            can.body.setAngvel({ x: 0, y: 0, z: 0 }, false);
            can.body.setLinvel({ x: 0, y: lvy, z: 0 }, false);
          }
        } else if (!can.body.isSleeping()) {
          can.body.setAngvel({ x: nx, y: ny, z: nz }, false);
          can.body.setLinvel({ x: lvx, y: lvy, z: lvz }, false);
        }
        av = { x: nx, y: ny, z: nz };
        lv = { x: lvx, y: lvy, z: lvz };
      }

      const linSpd = Math.hypot(lv.x, lv.y, lv.z);
      const spinSpd = Math.hypot(av.x, av.y, av.z);

      // Compute exact world open-mouth axis & instantaneous linear acceleration (for bounce-slosh & directional outflow!)
      _qTmp.set(r.x, r.y, r.z, r.w);
      _vMouth.set(0, 1, 0).applyQuaternion(_qTmp).normalize();
      const accX = THREE.MathUtils.clamp((lv.x - can.prevLinVel.x) * invSimDt, -45, 45);
      const accY = THREE.MathUtils.clamp((lv.y - can.prevLinVel.y) * invSimDt, -45, 45);
      const accZ = THREE.MathUtils.clamp((lv.z - can.prevLinVel.z) * invSimDt, -45, 45);
      can.prevLinVel.set(lv.x, lv.y, lv.z);

      // Update interior liquid slosh inside the thrown/landed tin!
      if (can.paintVolume > 0.015) {
        _qInvTin.copy(_qTmp).invert();
        _vGLocal.set(-accX * 0.45, -(gMag + accY * 0.45), -accZ * 0.45).applyQuaternion(_qInvTin);
        const downY = Math.max(1.8, Math.abs(_vGLocal.y));
        const tSX = THREE.MathUtils.clamp(Math.atan2(_vGLocal.z, downY), -0.48, 0.48);
        const tSZ = THREE.MathUtils.clamp(Math.atan2(-_vGLocal.x, downY), -0.48, 0.48);
        const cDt = Math.min(simDt, 0.04);
        can.sloshVelX += (115.0 * (tSX - can.sloshX) - 5.0 * can.sloshVelX) * cDt;
        can.sloshVelZ += (115.0 * (tSZ - can.sloshZ) - 5.0 * can.sloshVelZ) * cDt;
        can.sloshX = THREE.MathUtils.clamp(can.sloshX + can.sloshVelX * cDt, -0.48, 0.48);
        can.sloshZ = THREE.MathUtils.clamp(can.sloshZ + can.sloshVelZ * cDt, -0.48, 0.48);
      }

      // Compute physical outflow forces trying to push paint out of the open mouth:
      // 1) Gravity pouring out when tilted/inverted (-mouthY * g)
      // 2) Centrifugal sling from tumbling spin perpendicular to tin axis (omega_perp^2 * r_mouth)
      // 3) Bounce deceleration inertial slam (-(acc . mouth))
      const wDotM = av.x * _vMouth.x + av.y * _vMouth.y + av.z * _vMouth.z;
      const wPerpSq = Math.max(0, spinSpd * spinSpd - wDotM * wDotM);
      const centOut = wPerpSq * 0.115;
      const gravOut = -_vMouth.y * gMag;
      const bounceOut = Math.max(0, -(accX * _vMouth.x + accY * _vMouth.y + accZ * _vMouth.z)) * 0.32;
      const outDrive = gravOut + centOut + bounceOut;

      // Lowest point on the circular open rim (where gravity pulls liquid over the lip!)
      // Project world down (0, -1, 0) onto the plane perpendicular to _vMouth
      _vRimRad.set(_vMouth.x * _vMouth.y, -1.0 + _vMouth.y * _vMouth.y, _vMouth.z * _vMouth.y);
      const rimLen = _vRimRad.length();
      if (rimLen > 0.05) {
        _vRimRad.multiplyScalar(1.0 / rimLen);
      } else {
        // Nearly vertical upright/upside-down: pick random rim azimuth
        const a = Math.random() * Math.PI * 2;
        _vRimRad.set(Math.cos(a), 0, Math.sin(a));
      }

      let isActivelyPouring = false;
      const onFloorSide = cy < 0.24 && _vMouth.y < 0.36;
      // Volume equilibrium threshold when tilted on its side: a half-full tin lying sideways pours until nearly empty!
      const minRetainedVol = _vMouth.y > 0.45 ? 1.0 : Math.max(0.0, (_vMouth.y + 0.15) * 0.35);

      if (can.paintVolume > 0.015) {
        if (outDrive > 1.35 && (linSpd > 0.30 || spinSpd > 0.75 || bounceOut > 2.2)) {
          // CASE 1: Airborne tumbling centrifugal sling & bounce splash strictly out of the open mouth!
          isActivelyPouring = true;
          const rate = THREE.MathUtils.clamp(outDrive * 5.8, 22.0, 88.0) * (0.45 + can.paintVolume * 0.55);
          can.spillAccum += simDt * rate;
          while (can.spillAccum >= 1.0 && can.paintVolume > 0.015) {
            can.spillAccum -= 1.0;
            const rmx = _vMouth.x * 0.115 + _vRimRad.x * (0.04 + Math.random() * 0.055);
            const rmy = _vMouth.y * 0.115 + _vRimRad.y * (0.04 + Math.random() * 0.055);
            const rmz = _vMouth.z * 0.115 + _vRimRad.z * (0.04 + Math.random() * 0.055);
            // Tangential whip velocity = omega x r_rim
            const tangX = av.y * rmz - av.z * rmy;
            const tangY = av.z * rmx - av.x * rmz;
            const tangZ = av.x * rmy - av.y * rmx;
            const sp = can.colorSpec;
            const tier = Math.random();
            const dropRad = tier < 0.25
              ? (0.015 + Math.random() * 0.013)
              : tier < 0.65
                ? (0.008 + Math.random() * 0.008)
                : (0.0035 + Math.random() * 0.005);
            const eject = THREE.MathUtils.clamp(0.85 + Math.sqrt(Math.max(0, outDrive)) * 0.48, 0.9, 3.2);
            this._spawnDrop(
              t.x + rmx,
              Math.max(0.05, cy + rmy),
              t.z + rmz,
              lv.x * 0.88 + tangX * 1.25 + _vMouth.x * eject + _vRimRad.x * 0.35 + (Math.random() - 0.5) * 0.45,
              lv.y * 0.82 + tangY * 1.25 + _vMouth.y * eject + _vRimRad.y * 0.25 + 0.18,
              lv.z * 0.88 + tangZ * 1.25 + _vMouth.z * eject + _vRimRad.z * 0.35 + (Math.random() - 0.5) * 0.45,
              dropRad,
              sp.r, sp.g, sp.b
            );
            const prevV = can.paintVolume;
            can.paintVolume = Math.max(0, can.paintVolume - 0.0055);
            this._recordPaintUsed(sp, prevV - can.paintVolume);
          }
        } else if (onFloorSide && can.paintVolume > minRetainedVol + 0.015) {
          // CASE 2: Tin landed/resting on its side -> cohesive pour stream from lower lip + realistic spreading floor puddle!
          isActivelyPouring = true;
          const pourFactor = THREE.MathUtils.clamp(0.58 - _vMouth.y * 0.85, 0.28, 1.0);
          const lipX = t.x + _vMouth.x * 0.120 + _vRimRad.x * 0.088;
          const lipY = Math.max(0.032, cy + _vMouth.y * 0.120 + _vRimRad.y * 0.088);
          const lipZ = t.z + _vMouth.z * 0.120 + _vRimRad.z * 0.088;
          const sp = can.colorSpec;

          // Horizontal pour direction along the floor out of the open mouth
          const hLen = Math.hypot(_vMouth.x, _vMouth.z);
          const dirX = hLen > 0.05 ? _vMouth.x / hLen : 1;
          const dirZ = hLen > 0.05 ? _vMouth.z / hLen : 0;

          // Feed continuous viscous spreading floor puddle with randomized pour rate & volume
          const rateMul = can.spillRateMul ?? 1.0;
          const puddleFlow = Math.min(can.paintVolume - minRetainedVol, simDt * (0.18 + can.paintVolume * 0.34) * pourFactor * rateMul);
          if (puddleFlow > 0) {
            can.paintVolume = Math.max(0, can.paintVolume - puddleFlow);
            this._recordPaintUsed(sp, puddleFlow);
            this._feedSidePourPuddle(can, lipX, lipZ, dirX, dirZ, puddleFlow, sp.r, sp.g, sp.b);
          }

          // Cohesive 3D liquid pour stream falling from the lower rim lip into the spreading pool
          const rate = (12.0 + can.paintVolume * 12.0) * pourFactor;
          can.spillAccum += simDt * rate;
          while (can.spillAccum >= 1.0 && can.paintVolume > minRetainedVol) {
            can.spillAccum -= 1.0;
            const pourSpd = 0.16 + can.paintVolume * 0.32 + Math.random() * 0.10;
            const dropRad = 0.007 + Math.random() * 0.0045;
            this._spawnDrop(
              lipX + (Math.random() - 0.5) * 0.014,
              lipY,
              lipZ + (Math.random() - 0.5) * 0.014,
              lv.x * 0.65 + dirX * pourSpd + (Math.random() - 0.5) * 0.06,
              lv.y * 0.45 - 0.32,
              lv.z * 0.65 + dirZ * pourSpd + (Math.random() - 0.5) * 0.06,
              dropRad,
              sp.r, sp.g, sp.b
            );
          }
        }
      }

      // Sync visible paint depth & sloshing meniscus inside the open tin!
      updateTinLiquidVisual(can.mesh, can.paintVolume, can.sloshX, can.sloshZ);

      // Start fading out 2.5s after hit (allow side-lying tins up to 4.2s to finish pouring their puddle!)
      const fadeDelay = isActivelyPouring && onFloorSide ? 4.2 : (can.fadeStartDelay ?? 2.5);
      if (!can.fading && can.age >= fadeDelay) {
        can.fading = true;
        for (const m of can.materials) {
          m.transparent = true;
          m.needsUpdate = true;
        }
      }

      if (can.fading) {
        can.fadeElapsed += simDt;
        const alpha = Math.max(0, 1.0 - can.fadeElapsed / can.fadeDuration);
        for (const m of can.materials) {
          m.opacity = alpha;
          m.depthWrite = alpha > 0.5;
        }
        if (alpha < 0.4) {
          can.mesh.traverse((ch) => {
            if (ch.isMesh) ch.castShadow = false;
          });
        }
        if (alpha <= 0.001) {
          this._disposeThrownCan(can);
          this.thrownCans.splice(i, 1);
          continue;
        }
      }
    }

    // 4. Step compact active ballistic droplet pool (zero GPU vertices when idle, O(1) swap-remove!)
    const activeCountStart = this._activeDropCount;
    if (activeCountStart > 0) {
      const drag = Math.exp(-0.38 * simDt);
      const heavyGravity = Math.abs(this.world.gravity.y) * 1.85;
      const ballPos = this.pendulum && this.pendulum.body ? this.pendulum.body.translation() : null;
      const ballHitR = this.pendulum ? this.pendulum.ballRadius + 0.035 : 0;
      const ballHitR2 = ballHitR * ballHitR;
      let shaftAx = 0, shaftAy = 1, shaftAz = 0;
      let shaftMinProj = 0, shaftMaxProj = 0;
      const shaftHitR = 0.082; // Forged steel shaft radius (~0.048m) + droplet contact margin
      const shaftHitR2 = shaftHitR * shaftHitR;
      if (ballPos) {
        const sdx = this.pendulum.pivotX - ballPos.x;
        const sdy = this.pendulum.pivotY - ballPos.y;
        const sdz = this.pendulum.pivotZ - ballPos.z;
        const sLen = Math.hypot(sdx, sdy, sdz) || 1;
        shaftAx = sdx / sLen;
        shaftAy = sdy / sLen;
        shaftAz = sdz / sLen;
        shaftMinProj = this.pendulum.ballRadius * 0.85;
        shaftMaxProj = sLen;
      }

      const removeDropAt = (idx) => {
        const lastIdx = --this._activeDropCount;
        if (idx !== lastIdx) {
          // Swap-remove active droplet & its instance color cleanly in O(1)
          const tmp = this.drops[idx];
          this.drops[idx] = this.drops[lastIdx];
          this.drops[lastIdx] = tmp;
          this.dropMesh.getColorAt(lastIdx, _cTmp);
          this.dropMesh.setColorAt(idx, _cTmp);
          this._dropsColorDirty = true;
        }
      };

      for (let i = this._activeDropCount - 1; i >= 0; i--) {
        const d = this.drops[i];
        d.age += simDt;
        d.vy -= heavyGravity * simDt;
        d.vx *= drag;
        d.vy *= drag;
        d.vz *= drag;

        d.x += d.vx * simDt;
        d.y += d.vy * simDt;
        d.z += d.vz * simDt;

        // Check direct droplet splatter onto the cast-iron wrecking ball AND its forged steel arm!
        if (ballPos) {
          const bdx = d.x - ballPos.x;
          const bdy = d.y - ballPos.y;
          const bdz = d.z - ballPos.z;
          const dist2 = bdx * bdx + bdy * bdy + bdz * bdz;
          if (dist2 < ballHitR2) {
            this.pendulum.splatterPaint(d, d.r, d.g, d.b, 1, THREE.MathUtils.clamp(d.radius * 95, 0.55, 1.5));
            removeDropAt(i);
            continue;
          }
          const proj = bdx * shaftAx + bdy * shaftAy + bdz * shaftAz;
          if (proj >= shaftMinProj && proj <= shaftMaxProj) {
            const perpX = bdx - shaftAx * proj;
            const perpY = bdy - shaftAy * proj;
            const perpZ = bdz - shaftAz * proj;
            if (perpX * perpX + perpY * perpY + perpZ * perpZ < shaftHitR2) {
              this.pendulum.splatterShaftPaint(d, d.r, d.g, d.b, THREE.MathUtils.clamp(d.radius * 95, 0.60, 1.6));
              removeDropAt(i);
              continue;
            }
          }
        }

        // Check droplet splatter onto tables, gantry steel legs, cross braces, overhead beam & hazard base plates!
        if (d.y > 0.015 && this._checkAndStampSurfaceHit(d.x, d.y, d.z, d.radius, d.r, d.g, d.b)) {
          removeDropAt(i);
          continue;
        }

        if (d.y <= 0.010 || d.age > 3.5) {
          if (d.y <= 0.03) {
            this._paintFloorSplash(d.x, d.z, d.vx, d.vy, d.vz, d.radius, d.r, d.g, d.b);
          }
          removeDropAt(i);
          continue;
        }

        const spd = Math.hypot(d.vx, d.vy, d.vz);
        const stretch = THREE.MathUtils.clamp(1.0 + spd * 0.25, 1.0, 3.6);
        const widthScale = d.radius / Math.sqrt(stretch);
        if (spd > 0.05) {
          _vDir.set(d.vx / spd, d.vy / spd, d.vz / spd);
          _qDrop.setFromUnitVectors(_vUp, _vDir);
        } else {
          _qDrop.identity();
        }
        _vPos.set(d.x, d.y, d.z);
        _vScale.set(widthScale, d.radius * stretch, widthScale);
        _m4.compose(_vPos, _qDrop, _vScale);
        this.dropMesh.setMatrixAt(i, _m4);
      }

      this.dropMesh.count = this._activeDropCount;
      this.dropMesh.instanceMatrix.needsUpdate = true;
      if (this._dropsColorDirty) {
        this.dropMesh.instanceColor.needsUpdate = true;
        this._dropsColorDirty = false;
      }
    } else if (this.dropMesh.count !== 0) {
      this.dropMesh.count = 0;
    }

    // 4b. Advance viscous spreading floor puddles poured from side-lying paint tins!
    this._updateSpreadingPuddles(simDt);

    // 5. Body smearing & bare-foot footprints!
    this._updateSmearingAndFootprints(simDt);

    // 6. 30 FPS safeguard: trim oldest thrown cans & airborne drops if FPS drops <= 30
    if (currentFps <= 30.0) {
      this._lowFpsTimer += simDt;
      if (this._lowFpsTimer >= 0.45 && this.thrownCans.length > 2) {
        this._disposeThrownCan(this.thrownCans.shift());
        this._lowFpsTimer = 0;
      }
    } else {
      this._lowFpsTimer = Math.max(0, this._lowFpsTimer - simDt * 2.0);
    }

    // 7. Ultra-fast dirty-rect texSubImage2D paper upload + outer floor + skin UV textures
    const uploadMs = currentFps < 35 ? 160 : 80;
    if (this._canvasDirty && nowMs - this._lastUploadMs > uploadMs) {
      this._flushDirtyPaperTexture();
      this._lastUploadMs = nowMs;
    }
    if (this._outerDirty && nowMs - this._lastUploadMs > uploadMs) {
      this.outerTex.needsUpdate = true;
      this._outerDirty = false;
    }
    if (this._skinPaintLayers && nowMs - this._skinLastUploadMs > 65) {
      for (const layer of this._skinPaintLayers) {
        if (layer.dirty) {
          layer.tex.needsUpdate = true;
          layer.dirty = false;
        }
      }
      this._skinLastUploadMs = nowMs;
    }
  }
}

import * as THREE from 'three';

const MAX_DROPS = 240;
const CANVAS_W = 2560; // Rectangular high-res canvas matching full wall-to-wall 56m x 36m arena
const CANVAS_H = 1664;
const WET_GRID_RES = 160; // Lightweight 160x160 spatial wetness grid for O(1) body-contact smearing

// Body segments that can smear & smudge floor blood when contacting/sliding across the concrete
const SMEAR_PARTS = [
  { name: 'pelvis', widthPx: 9.5 },
  { name: 'abdomen', widthPx: 9.5 },
  { name: 'chest', widthPx: 10.5 },
  { name: 'head', widthPx: 6.2 },
  { name: 'leftThigh', widthPx: 6.2 },
  { name: 'rightThigh', widthPx: 6.2 },
  { name: 'leftShin', widthPx: 4.8 },
  { name: 'rightShin', widthPx: 4.8 },
  { name: 'leftFoot', widthPx: 4.8 },
  { name: 'rightFoot', widthPx: 4.8 },
  { name: 'leftHand', widthPx: 3.8 },
  { name: 'rightHand', widthPx: 3.8 },
];

// Full wall-to-wall arena floor stain coverage (matches arena.js perimeter curbs: x in [-24, 32], z in [-18, 18])
const STAIN_MIN_X = -24.0;
const STAIN_MAX_X = 32.0;
const STAIN_MIN_Z = -18.0;
const STAIN_MAX_Z = 18.0;
const STAIN_W = STAIN_MAX_X - STAIN_MIN_X;
const STAIN_H = STAIN_MAX_Z - STAIN_MIN_Z;

const _vPos = new THREE.Vector3();
const _vHeadPos = new THREE.Vector3();
const _qHead = new THREE.Quaternion();
const _vVel = new THREE.Vector3();
const _vAng = new THREE.Vector3();
const _vOff = new THREE.Vector3();
const _vDir = new THREE.Vector3();
const _vUp = new THREE.Vector3(0, 1, 0);
const _m4 = new THREE.Matrix4();
const _qDrop = new THREE.Quaternion();
const _vScale = new THREE.Vector3();

// Fast deterministic PRNG so re-rasterizing remaining stains after oldest-first eviction preserves exact shapes
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Realistic persistent nosebleed system:
 *  - Exact nostril emission anchored to the Old Man's live head rigid body + subtle wet nostril/lip trickle
 *  - Physics-driven ballistic droplets obeying head linear+angular velocity, gravity, air drag, and velocity stretching
 *  - High-resolution (2048x2048) persistent floor stain canvas with capillary-soaked concrete edges
 *    and impact-angle-dependent directional forensic splatter streaks & satellite droplets
 */
export class NoseBleedSystem {
  constructor(ragdoll, scene) {
    this.ragdoll = ragdoll;
    this.scene = scene;

    this._computeNostrilAnchors();
    this._buildFacialTrickle();
    this._buildDropletInstancedMesh();
    this._buildFloorStainOverlay();

    // Persistent bleed state (always gently dripping, intensifies after hits!)
    this.bleedIntensity = 1.0; // 1.0 = steady persistent nosebleed, spikes up to 3.2 after impacts
    this._dripAccum = 0;
    this._nextDropIdx = 0;

    // Active capillary-soak puddles slowly feathering into porous concrete over ~1.4s
    this._soakQueue = [];
    // Chronological FIFO history of all floor stains (persists indefinitely while FPS > 30;
    // oldest stains are evicted first automatically if FPS drops to <= 30)
    this._stainHistory = [];
    this._stainSeedCounter = 1;
    this._simTime = 0;
    this._lastAgeRedrawMs = 0;
    this._lowFpsTimer = 0;
    this._lastPruneMs = 0;
    this._canvasDirty = false;
    this._lastUploadMs = 0;

    // 128x128 spatial wetness grid (stores blood amount & last stain timestamp for instant contact lookup)
    this._wetAmount = new Float32Array(WET_GRID_RES * WET_GRID_RES);
    this._wetTime = new Float32Array(WET_GRID_RES * WET_GRID_RES);
    this._partSmearState = {};
    for (const spec of SMEAR_PARTS) {
      this._partSmearState[spec.name] = {
        load: 0,
        loadAge: 0,
        lastX: 0,
        lastZ: 0,
        hasLast: false,
      };
    }
  }

  _computeNostrilAnchors() {
    // Compute exact nostril position in head rigid-body local space from CC_Base_L_Eye / CC_Base_R_Eye
    const headPart = this.ragdoll.parts.head;
    const headBone = this.ragdoll.bones.mixamorig12Head;
    const lEye = this.ragdoll.bones['CC_Base_L_Eye'] || this.ragdoll.bones['LeftEye'];
    const rEye = this.ragdoll.bones['CC_Base_R_Eye'] || this.ragdoll.bones['RightEye'];

    const headBodyPos = headPart.currPos.clone();
    const headBodyInvQ = headPart.currQuat.clone().invert();

    if (lEye && rEye) {
      this.ragdoll.model.updateMatrixWorld(true);
      const pL = new THREE.Vector3().setFromMatrixPosition(lEye.matrixWorld);
      const pR = new THREE.Vector3().setFromMatrixPosition(rEye.matrixWorld);
      const eyeMid = pL.add(pR).multiplyScalar(0.5);

      // Convert eye midpoint to head-body local space (+X=Left, +Y=Up, +Z=Forward)
      const eyeLocal = eyeMid.sub(headBodyPos).applyQuaternion(headBodyInvQ);
      // Nostrils sit ~3.4 cm below eye bridge and ~2.2 cm forward on the nose base
      this.nostrilCenterLocal = new THREE.Vector3(eyeLocal.x, eyeLocal.y - 0.034, eyeLocal.z + 0.022);
    } else {
      const s = this.ragdoll.sizeRatio || 1.0;
      this.nostrilCenterLocal = new THREE.Vector3(0, -0.015 * s, 0.095 * s);
    }

    this.leftNostrilLocal = this.nostrilCenterLocal.clone().add(new THREE.Vector3(0.007, 0, 0));
    this.rightNostrilLocal = this.nostrilCenterLocal.clone().add(new THREE.Vector3(-0.007, 0, 0));

    // Also store nostril anchor in CC_Base_Head bone local space for attaching the wet nose-trickle mesh
    if (headBone) {
      this.ragdoll.model.updateMatrixWorld(true);
      const worldNostril = this.nostrilCenterLocal.clone().applyQuaternion(headPart.currQuat).add(headBodyPos);
      this._headBone = headBone;
      this._nostrilInHeadBone = headBone.worldToLocal(worldNostril.clone());
    }
  }

  _buildFacialTrickle() {
    if (!this._headBone || !this._nostrilInHeadBone) return;

    // Subtle damp blood trickle from nostril down the philtrum (controlled sheen, not overly reflective)
    const trickleMat = new THREE.MeshStandardMaterial({
      color: 0x580508,
      roughness: 0.36,
      metalness: 0.0,
      envMapIntensity: 0.45,
    });

    const group = new THREE.Group();
    group.position.copy(this._nostrilInHeadBone);

    // Note: CC_Base_Head is scaled by model.scale (0.01) -> build trickle in cm units (100x)!
    const invS = 1.0 / (this.ragdoll.scale || 1.0);

    // Small glistening bead at left nostril + thin wet stream running down upper lip
    const beadGeo = new THREE.SphereGeometry(0.0042 * invS, 10, 8);
    const beadL = new THREE.Mesh(beadGeo, trickleMat);
    beadL.position.set(0.006 * invS, -0.002 * invS, 0.002 * invS);
    beadL.scale.set(0.85, 1.35, 0.7);
    group.add(beadL);

    const beadR = new THREE.Mesh(beadGeo, trickleMat);
    beadR.position.set(-0.006 * invS, -0.003 * invS, 0.001 * invS);
    beadR.scale.set(0.65, 1.05, 0.65);
    group.add(beadR);

    // Thin crimson philtrum streak descending toward upper lip
    const streakGeo = new THREE.CapsuleGeometry(0.0024 * invS, 0.018 * invS, 4, 8);
    const streak = new THREE.Mesh(streakGeo, trickleMat);
    streak.position.set(0.0045 * invS, -0.014 * invS, -0.0015 * invS);
    streak.rotation.z = 0.08;
    streak.scale.set(1.0, 1.0, 0.45);
    group.add(streak);

    this._headBone.add(group);
    this.facialTrickleGroup = group;
  }

  _buildDropletInstancedMesh() {
    const dropGeo = new THREE.SphereGeometry(1.0, 7, 6);
    const dropMat = new THREE.MeshStandardMaterial({
      color: 0x640609,
      roughness: 0.28,
      metalness: 0.0,
      envMapIntensity: 0.55,
    });

    this.dropMesh = new THREE.InstancedMesh(dropGeo, dropMat, MAX_DROPS);
    this.dropMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.dropMesh.frustumCulled = false;
    this.dropMesh.castShadow = false;
    this.scene.add(this.dropMesh);

    this.drops = Array.from({ length: MAX_DROPS }, () => ({
      active: false,
      x: 0, y: -10, z: 0,
      vx: 0, vy: 0, vz: 0,
      radius: 0.008,
      age: 0,
    }));

    // Park all instances out of sight initially
    _m4.makeScale(0, 0, 0);
    for (let i = 0; i < MAX_DROPS; i++) {
      this.dropMesh.setMatrixAt(i, _m4);
    }
    this.dropMesh.instanceMatrix.needsUpdate = true;
  }

  _buildFloorStainOverlay() {
    this.stainCanvas = document.createElement('canvas');
    this.stainCanvas.width = CANVAS_W;
    this.stainCanvas.height = CANVAS_H;
    this.stainCtx = this.stainCanvas.getContext('2d');
    this.stainCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);

    this.stainTex = new THREE.CanvasTexture(this.stainCanvas);
    this.stainTex.colorSpace = THREE.SRGBColorSpace;
    this.stainTex.generateMipmaps = false; // Avoids expensive GPU mipmap pyramid regeneration on every drip upload!
    this.stainTex.minFilter = THREE.LinearFilter;
    this.stainTex.magFilter = THREE.LinearFilter;

    // Realistic concrete-absorbed blood material (matte-satin damp sheen, zero harsh mirror glare)
    const stainMat = new THREE.MeshStandardMaterial({
      map: this.stainTex,
      transparent: true,
      roughness: 0.62,
      metalness: 0.0,
      envMapIntensity: 0.28,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });

    const planeGeo = new THREE.PlaneGeometry(STAIN_W, STAIN_H);
    this.stainMesh = new THREE.Mesh(planeGeo, stainMat);
    this.stainMesh.rotation.x = -Math.PI / 2;
    this.stainMesh.position.set(
      (STAIN_MIN_X + STAIN_MAX_X) * 0.5,
      0.007,
      (STAIN_MIN_Z + STAIN_MAX_Z) * 0.5
    );
    this.stainMesh.receiveShadow = true;
    this.scene.add(this.stainMesh);
  }

  clearStains() {
    this.stainCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
    this._soakQueue.length = 0;
    this._stainHistory.length = 0;
    this._wetAmount.fill(0);
    this._wetTime.fill(0);
    for (const st of Object.values(this._partSmearState)) {
      st.load = 0;
      st.hasLast = false;
    }
    this.stainTex.needsUpdate = true;
    this._canvasDirty = false;
  }

  _depositWetGrid(wx, wz, amount) {
    const u = (wx - STAIN_MIN_X) / STAIN_W;
    const v = (wz - STAIN_MIN_Z) / STAIN_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return;
    const gx = Math.min(WET_GRID_RES - 1, Math.floor(u * WET_GRID_RES));
    const gz = Math.min(WET_GRID_RES - 1, Math.floor(v * WET_GRID_RES));
    const idx = gz * WET_GRID_RES + gx;
    this._wetAmount[idx] = Math.min(1.0, this._wetAmount[idx] + amount);
    this._wetTime[idx] = this._simTime;
  }

  _sampleAndConsumeWetGrid(wx, wz) {
    const u = (wx - STAIN_MIN_X) / STAIN_W;
    const v = (wz - STAIN_MIN_Z) / STAIN_H;
    if (u < 0 || u >= 1 || v < 0 || v >= 1) return 0;
    const gx = Math.min(WET_GRID_RES - 1, Math.floor(u * WET_GRID_RES));
    const gz = Math.min(WET_GRID_RES - 1, Math.floor(v * WET_GRID_RES));

    // Check 3x3 neighborhood so contact covers the limb's footprint
    let bestWet = 0;
    let bestIdx = -1;
    for (let dz = -1; dz <= 1; dz++) {
      const nz = gz + dz;
      if (nz < 0 || nz >= WET_GRID_RES) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= WET_GRID_RES) continue;
        const idx = nz * WET_GRID_RES + nx;
        const amt = this._wetAmount[idx];
        if (amt <= 0.02) continue;
        // Fresh blood smears readily; older dried blood (>45s) barely transfers
        const age = Math.max(0, this._simTime - this._wetTime[idx]);
        const freshness = Math.exp(-age / 32.0);
        const eff = amt * freshness;
        if (eff > bestWet) {
          bestWet = eff;
          bestIdx = idx;
        }
      }
    }
    if (bestIdx >= 0 && bestWet > 0.03) {
      // Slightly deplete floor puddle wetness as the body picks it up
      this._wetAmount[bestIdx] = Math.max(0, this._wetAmount[bestIdx] - bestWet * 0.14);
    }
    return bestWet;
  }

  _worldToCanvas(wx, wz) {
    const u = (wx - STAIN_MIN_X) / STAIN_W;
    const v = (wz - STAIN_MIN_Z) / STAIN_H;
    return {
      cx: u * CANVAS_W,
      cy: v * CANVAS_H,
      inBounds: u >= 0.005 && u <= 0.995 && v >= 0.005 && v <= 0.995,
    };
  }

  _getNostrilWorldState(side = 0) {
    const headBody = this.ragdoll.parts.head.body;
    const t = headBody.translation();
    const r = headBody.rotation();
    const lv = headBody.linvel();
    const av = headBody.angvel();

    _vHeadPos.set(t.x, t.y, t.z);
    _qHead.set(r.x, r.y, r.z, r.w);

    const localAnchor = side === 0 ? this.leftNostrilLocal : this.rightNostrilLocal;
    _vOff.copy(localAnchor).applyQuaternion(_qHead);
    _vPos.copy(_vHeadPos).add(_vOff);

    // Exact 3D point velocity at nostril: v_nose = v_head + omega x r
    _vAng.set(av.x, av.y, av.z);
    _vVel.crossVectors(_vAng, _vOff);
    _vVel.x += lv.x;
    _vVel.y += lv.y;
    _vVel.z += lv.z;

    // Nose outward forward direction (+Z in head local space)
    _vDir.set(0, -0.25, 1).normalize().applyQuaternion(_qHead);
    return { pos: _vPos, vel: _vVel, dir: _vDir };
  }

  _spawnDrop(x, y, z, vx, vy, vz, radius) {
    const d = this.drops[this._nextDropIdx];
    this._nextDropIdx = (this._nextDropIdx + 1) % MAX_DROPS;
    d.active = true;
    d.x = x; d.y = y; d.z = z;
    d.vx = vx; d.vy = vy; d.vz = vz;
    d.radius = radius;
    d.age = 0;
  }

  /**
   * Triggers a high-velocity physics-based blood splatter burst from the Old Man's nose
   * whenever the pendulum or floor slams into him!
   */
  onImpact(partName, impactSpeed, contactNorm = null) {
    if (impactSpeed < 1.8) return;
    const isHeadHit = partName === 'head';
    const isTorsoHit = partName === 'chest' || partName === 'abdomen';
    if (!isHeadHit && !isTorsoHit && impactSpeed < 4.5) return;

    // Subtle nosebleed spike after hard hits (reduced 3x for understated, true-to-scale bleeding)
    const severity = THREE.MathUtils.clamp((impactSpeed - 1.8) / 7.5, 0.25, 1.0);
    this.bleedIntensity = Math.min(1.4, Math.max(this.bleedIntensity, 1.05 + severity * 0.35));

    // 3x reduced impact nosebleed burst (1..4 realistic droplets)
    const count = Math.max(1, Math.round(((isHeadHit ? 5 : 3) + severity * (isHeadHit ? 7 : 5)) / 3));
    const { pos, vel, dir } = this._getNostrilWorldState(Math.random() < 0.5 ? 0 : 1);
    const px = pos.x, py = pos.y, pz = pos.z;
    const baseVx = vel.x, baseVy = vel.y, baseVz = vel.z;
    const fx = dir.x, fy = dir.y, fz = dir.z;

    // Spray carries the head's real launch velocity + realistic nosebleed fling
    const spraySpeed = (0.75 + severity * 2.4) * (isHeadHit ? 1.15 : 0.85);
    for (let i = 0; i < count; i++) {
      const isHeavy = Math.random() < 0.30;
      const rad = isHeavy ? (0.0026 + Math.random() * 0.0018) : (0.0015 + Math.random() * 0.0012);
      const speedMul = isHeavy ? (0.55 + Math.random() * 0.6) : (0.8 + Math.random() * 0.95);

      let sx = fx * 0.65 + (Math.random() - 0.5) * 1.35;
      let sy = fy * 0.45 + (Math.random() - 0.25) * 0.95;
      let sz = fz * 0.65 + (Math.random() - 0.5) * 1.35;
      if (contactNorm) {
        sx += contactNorm.x * 0.45;
        sy += Math.max(0, contactNorm.y) * 0.35;
        sz += contactNorm.z * 0.45;
      }
      const sLen = Math.hypot(sx, sy, sz) || 1;
      sx /= sLen; sy /= sLen; sz /= sLen;

      this._spawnDrop(
        px + (Math.random() - 0.5) * 0.018,
        Math.max(0.03, py + (Math.random() - 0.5) * 0.015),
        pz + (Math.random() - 0.5) * 0.018,
        baseVx * 0.85 + sx * spraySpeed * speedMul,
        baseVy * 0.75 + sy * spraySpeed * speedMul + (isHeavy ? 0.3 : 0.6),
        baseVz * 0.85 + sz * spraySpeed * speedMul,
        rad
      );
    }
  }

  /**
   * Renders a single stain OR body-drag smear record onto `stainCtx` using its deterministic PRNG seed,
   * darkening progressively with age (0s = fresh crimson base, older = deep oxidized dried maroon-black).
   */
  _drawStainRecord(rec, nowSimTime = this._simTime) {
    if (rec.type === 'smear') {
      this._drawSmearRecord(rec, nowSimTime);
      return;
    }

    const ctx = this.stainCtx;
    const rand = mulberry32(rec.seed);
    const { cx, cy, baseR, elongation, angle, speedFactor } = rec;

    // Oxidation factor: 0.0 = brand-new base crimson -> 1.0 = old dried dark maroon
    const ageSec = Math.max(0, nowSimTime - (rec.createdAt ?? nowSimTime));
    const dry = 1.0 - Math.exp(-ageSec / 38.0);
    const mix = (a, b) => Math.round(a + (b - a) * dry);

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(angle);

    // 1. Capillary-soaked porous concrete outer halo
    const soakR = baseR * (1.42 + rand() * 0.22);
    const soakGrad = ctx.createRadialGradient(0, 0, baseR * 0.45, 0, 0, soakR * elongation);
    soakGrad.addColorStop(0.0, `rgba(${mix(72, 26)}, ${mix(6, 3)}, ${mix(10, 4)}, 0.34)`);
    soakGrad.addColorStop(0.55, `rgba(${mix(98, 38)}, ${mix(14, 7)}, ${mix(16, 8)}, 0.19)`);
    soakGrad.addColorStop(0.85, `rgba(${mix(115, 46)}, ${mix(24, 11)}, ${mix(22, 11)}, 0.08)`);
    soakGrad.addColorStop(1.0, `rgba(${mix(115, 46)}, ${mix(24, 11)}, ${mix(22, 11)}, 0.0)`);
    ctx.fillStyle = soakGrad;
    ctx.beginPath();
    ctx.ellipse(baseR * (elongation - 1) * 0.35, 0, soakR * elongation, soakR * 1.05, 0, 0, Math.PI * 2);
    ctx.fill();

    // 2. Main organic scalloped blood drop core (fresh base crimson -> aged dark dried maroon)
    const lobes = 12 + Math.floor(rand() * 6);
    const coreGrad = ctx.createRadialGradient(-baseR * 0.15, 0, baseR * 0.1, baseR * (elongation - 1) * 0.25, 0, baseR * elongation);
    coreGrad.addColorStop(0.0, `rgba(${mix(105, 32)}, ${mix(7, 4)}, ${mix(11, 5)}, 0.88)`);
    coreGrad.addColorStop(0.68, `rgba(${mix(78, 22)}, ${mix(4, 3)}, ${mix(8, 4)}, 0.84)`);
    coreGrad.addColorStop(0.92, `rgba(${mix(48, 15)}, ${mix(3, 2)}, ${mix(6, 3)}, 0.74)`);
    coreGrad.addColorStop(1.0, `rgba(${mix(65, 20)}, ${mix(8, 3)}, ${mix(10, 4)}, 0.0)`);

    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    for (let i = 0; i <= lobes; i++) {
      const a = (i / lobes) * Math.PI * 2;
      const fwdBias = Math.cos(a) > 0 ? 1.0 + 0.16 * (elongation - 1) : 1.0;
      const jitter = (0.86 + rand() * 0.28) * fwdBias;
      const rx = Math.cos(a) * baseR * elongation * jitter + baseR * (elongation - 1) * 0.35;
      const ry = Math.sin(a) * baseR * jitter;
      if (i === 0) ctx.moveTo(rx, ry);
      else ctx.lineTo(rx, ry);
    }
    ctx.closePath();
    ctx.fill();

    // 3. Subtle directional satellite micro-droplets on angled / forceful drops
    if (elongation > 1.45 || baseR > 1.8) {
      const satCount = Math.min(5, Math.floor(1 + elongation * 0.9 + speedFactor));
      for (let s = 0; s < satCount; s++) {
        const spread = elongation > 1.5
          ? (rand() - 0.5) * (0.95 / Math.sqrt(elongation))
          : rand() * Math.PI * 2;
        const dist = baseR * elongation * (0.85 + rand() * (1.2 + elongation * 0.65));
        const sx = Math.cos(spread) * dist + baseR * (elongation - 1) * 0.35;
        const sy = Math.sin(spread) * dist;
        const satR = Math.max(0.8, baseR * (0.12 + rand() * 0.24));
        const satElong = 1.0 + (elongation - 1.0) * (0.45 + rand() * 0.65);

        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(spread);

        ctx.fillStyle = `rgba(${mix(102, 38)}, ${mix(16, 7)}, ${mix(18, 8)}, 0.22)`;
        ctx.beginPath();
        ctx.ellipse(0, 0, satR * satElong * 1.45, satR * 1.35, 0, 0, Math.PI * 2);
        ctx.fill();

        const baseSatR = 64 + Math.floor(rand() * 34);
        ctx.fillStyle = `rgba(${mix(baseSatR, Math.round(baseSatR * 0.32))}, ${mix(4, 3)}, ${mix(8, 4)}, ${0.58 + rand() * 0.30})`;
        ctx.beginPath();
        ctx.ellipse(0, 0, satR * satElong, satR, 0, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    ctx.restore();
  }

  /**
   * Renders a realistic streaky body-drag smear / smudge stroke on concrete (feathered edges + multi-strand drag streaks).
   */
  _drawSmearRecord(rec, nowSimTime = this._simTime) {
    const ctx = this.stainCtx;
    const rand = mulberry32(rec.seed);
    const { x0, y0, x1, y1, width, alpha } = rec;

    const ageSec = Math.max(0, nowSimTime - (rec.createdAt ?? nowSimTime));
    const dry = 1.0 - Math.exp(-ageSec / 38.0);
    const mix = (a, b) => Math.round(a + (b - a) * dry);

    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.5) return;
    const nx = -dy / len;
    const ny = dx / len;

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // 1. Soft translucent soaked base smudge along the drag path
    ctx.strokeStyle = `rgba(${mix(86, 30)}, ${mix(10, 5)}, ${mix(13, 6)}, ${(alpha * 0.34).toFixed(4)})`;
    ctx.lineWidth = width * 1.25;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();

    // 2. Multi-strand organic drag streaks (mimics skin/fabric/sneaker smearing wet blood across concrete grain)
    const strands = 5 + Math.floor(rand() * 4);
    for (let s = 0; s < strands; s++) {
      const tLat = (s / Math.max(1, strands - 1) - 0.5) * 2.0; // -1 .. +1 across width
      const edgeFade = 1.0 - Math.abs(tLat) * 0.55;
      const latOff = (tLat + (rand() - 0.5) * 0.28) * width * 0.48;
      const ox = nx * latOff;
      const oy = ny * latOff;
      const strandW = Math.max(0.8, width * (0.14 + rand() * 0.18));
      const strandAlpha = alpha * edgeFade * (0.28 + rand() * 0.38);

      const rBase = 72 + Math.floor(rand() * 32);
      ctx.strokeStyle = `rgba(${mix(rBase, Math.round(rBase * 0.32))}, ${mix(5, 3)}, ${mix(8, 4)}, ${strandAlpha.toFixed(4)})`;
      ctx.lineWidth = strandW;
      ctx.beginPath();
      ctx.moveTo(x0 + ox, y0 + oy);
      ctx.lineTo(x1 + ox + (rand() - 0.5) * 1.5, y1 + oy + (rand() - 0.5) * 1.5);
      ctx.stroke();
    }

    ctx.restore();
  }

  /**
   * Checks all lower/torso/limb body segments in contact with the concrete floor:
   * picks up fresh wet blood and paints realistic drag smears & smudges as the man slides, rolls, or steps!
   */
  _updateBodySmearing(simDt) {
    for (let i = 0; i < SMEAR_PARTS.length; i++) {
      const spec = SMEAR_PARTS[i];
      const part = this.ragdoll.parts[spec.name];
      if (!part) continue;

      const st = this._partSmearState[spec.name];
      const pos = part.body.translation();
      const halfY = part.standHalfExtentY ?? part.radius;
      const clearance = pos.y - halfY;
      const inContact = clearance < 0.065;

      if (!inContact) {
        st.hasLast = false;
        // Slowly dry blood carried on lifted limbs
        if (st.load > 0) st.load = Math.max(0, st.load - simDt * 0.08);
        continue;
      }

      // Check floor wetness underneath this contacting body segment
      const floorWet = this._sampleAndConsumeWetGrid(pos.x, pos.z);
      if (floorWet > 0.04) {
        st.load = Math.min(1.0, Math.max(st.load, floorWet * 0.95) + floorWet * 0.35);
      }

      if (st.hasLast && st.load > 0.04) {
        const dx = pos.x - st.lastX;
        const dz = pos.z - st.lastZ;
        const slideDist = Math.hypot(dx, dz);

        // Paint a smear stroke once the contacting part drags >= 2.2 cm across the floor
        if (slideDist >= 0.022 && slideDist < 0.85) {
          const p0 = this._worldToCanvas(st.lastX, st.lastZ);
          const p1 = this._worldToCanvas(pos.x, pos.z);
          if (p0.inBounds && p1.inBounds) {
            const smearRec = {
              type: 'smear',
              x0: p0.cx,
              y0: p0.cy,
              x1: p1.cx,
              y1: p1.cy,
              width: spec.widthPx * (0.75 + st.load * 0.50),
              alpha: THREE.MathUtils.clamp(st.load * 0.65, 0.08, 0.62),
              seed: this._stainSeedCounter++,
              createdAt: this._simTime,
            };
            this._stainHistory.push(smearRec);
            this._drawSmearRecord(smearRec, this._simTime);
            this._canvasDirty = true;

            // Deplete carried blood smoothly as it smudges off onto concrete
            st.load = Math.max(0, st.load - slideDist * 0.55);
          }
          st.lastX = pos.x;
          st.lastZ = pos.z;
        } else if (slideDist >= 0.85) {
          // Teleport/reset guard
          st.lastX = pos.x;
          st.lastZ = pos.z;
        }
      } else {
        st.lastX = pos.x;
        st.lastZ = pos.z;
        st.hasLast = true;
      }
    }
  }

  /**
   * Evicts the oldest active airborne droplets, oldest soak animations, and oldest floor stains
   * whenever frame rate drops to <= 30 FPS so simulation stays smooth while maximizing persistence.
   */
  _evictOldestForFpsBudget(nowMs) {
    // 1. Immediately trim oldest active soak rings
    if (this._soakQueue.length > 0) {
      const dropSoaks = Math.max(4, Math.ceil(this._soakQueue.length * 0.5));
      this._soakQueue.splice(0, dropSoaks);
    }

    // 2. Retire oldest airborne droplets first
    let activeIndices = [];
    for (let i = 0; i < MAX_DROPS; i++) {
      if (this.drops[i].active) activeIndices.push(i);
    }
    if (activeIndices.length > 24) {
      activeIndices.sort((a, b) => this.drops[b].age - this.drops[a].age);
      const removeCount = Math.ceil(activeIndices.length * 0.4);
      _m4.makeScale(0, 0, 0);
      for (let k = 0; k < removeCount; k++) {
        const idx = activeIndices[k];
        this.drops[idx].active = false;
        this.dropMesh.setMatrixAt(idx, _m4);
      }
      this.dropMesh.instanceMatrix.needsUpdate = true;
    }

    // 3. Evict oldest 15% of floor stains from FIFO history & redraw cleanly (throttled every 1.2s)
    if (this._stainHistory.length > 20 && nowMs - this._lastPruneMs > 1200) {
      this._lastPruneMs = nowMs;
      const evictCount = Math.max(8, Math.floor(this._stainHistory.length * 0.15));
      this._stainHistory.splice(0, evictCount);

      this.stainCtx.clearRect(0, 0, CANVAS_W, CANVAS_H);
      for (let i = 0; i < this._stainHistory.length; i++) {
        this._drawStainRecord(this._stainHistory[i]);
      }
      this._canvasDirty = true;
    }
  }

  /**
   * Paints a realistic soaked-edge concrete bloodstain + directional physics-based splatter
   * directly onto the persistent 2048x2048 floor stain canvas and records it in FIFO history.
   */
  _paintFloorSplatter(wx, wz, vx, vy, vz, dropRadius) {
    const { cx, cy, inBounds } = this._worldToCanvas(wx, wz);
    if (!inBounds) return;

    const pxPerM = CANVAS_W / STAIN_W; // ~45.7 px/m uniformly across full 56m x 36m floor
    const vHoriz = Math.hypot(vx, vz);
    const vVert = Math.max(0.35, Math.abs(vy));

    // Base stain radius scaled realistically to human nosebleed drop volume (mm -> ~1-2.5 cm splat)
    const speedFactor = THREE.MathUtils.clamp(Math.hypot(vx, vy, vz) / 5.5, 0.5, 1.8);
    const baseR = Math.max(1.1, dropRadius * pxPerM * (1.7 + speedFactor * 0.9));

    // Directional elongation ratio from shallow impact angle (classic forensic bloodstain ellipse)
    const impactRatio = vHoriz / vVert;
    const elongation = THREE.MathUtils.clamp(1.0 + impactRatio * 1.15, 1.0, 3.8);
    const angle = vHoriz > 0.15 ? Math.atan2(vz, vx) : Math.random() * Math.PI * 2;

    const rec = {
      cx,
      cy,
      baseR,
      elongation,
      angle,
      speedFactor,
      seed: this._stainSeedCounter++,
      createdAt: this._simTime,
    };
    this._stainHistory.push(rec);
    this._drawStainRecord(rec, this._simTime);
    this._depositWetGrid(wx, wz, THREE.MathUtils.clamp(baseR * 0.14, 0.12, 0.65));

    // Queue slow capillary soak expansion into concrete pores over the next ~1.2s
    if (baseR >= 1.5 && this._soakQueue.length < 48) {
      this._soakQueue.push({
        cx,
        cy,
        r: baseR * 1.1,
        maxR: baseR * (1.55 + Math.random() * 0.35),
        elongation,
        angle,
        alpha: 0.048,
      });
    }

    this._canvasDirty = true;
  }

  /**
   * Advances nosebleed emission, ballistic droplet physics, floor collisions, capillary soaking,
   * and 30 FPS adaptive oldest-first eviction.
   */
  update(simDt, nowMs, currentFps = 60) {
    if (simDt <= 0) return;
    this._simTime += simDt;

    // 30 FPS watchdog: keep all blood indefinitely while FPS > 30;
    // if FPS drops to <= 30 for > 0.35s, delete oldest splatters & droplets first!
    if (currentFps <= 30.0) {
      this._lowFpsTimer += simDt;
      if (this._lowFpsTimer >= 0.35) {
        this._evictOldestForFpsBudget(nowMs);
        this._lowFpsTimer = 0.15;
      }
    } else {
      this._lowFpsTimer = Math.max(0, this._lowFpsTimer - simDt * 2.0);
    }

    // O(1) constant-time oxidation darkening: single GPU-friendly 'source-atop' tint pass every 2.0s
    // darkens ALL existing stains smoothly without ever redrawing the stain history!
    if (
      this._stainHistory.length > 0 &&
      nowMs - this._lastAgeRedrawMs > 2000
    ) {
      const newest = this._stainHistory[this._stainHistory.length - 1];
      if (this._simTime - newest.createdAt < 160) {
        this._lastAgeRedrawMs = nowMs;
        const ctx = this.stainCtx;
        ctx.save();
        ctx.globalCompositeOperation = 'source-atop';
        ctx.fillStyle = 'rgba(22, 3, 4, 0.045)';
        ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
        ctx.restore();
        this._canvasDirty = true;
      }
    }

    // Gradually relax impact-spiked bleeding back down to steady persistent nosebleed (1.0)
    this.bleedIntensity += (1.0 - this.bleedIntensity) * (1.0 - Math.exp(-0.35 * simDt));

    // Persistent to-scale nosebleed dripping rate (~0.22 drips/s standing, ~0.36 drips/s lying — 3x reduced)
    const headPos = this.ragdoll.parts.head.body.translation();
    const lyingNearFloor = headPos.y < 0.45;
    const dripRate = (lyingNearFloor ? 0.36 : 0.22) * this.bleedIntensity;
    this._dripAccum += simDt * dripRate;

    while (this._dripAccum >= 1.0) {
      this._dripAccum -= 1.0;
      const side = Math.random() < 0.65 ? 0 : 1; // Slightly heavier from left nostril
      const { pos, vel, dir } = this._getNostrilWorldState(side);

      // Realistic 2-3 mm nosebleed droplet inheriting 3D head motion
      const rad = 0.0020 + Math.random() * 0.0014;
      const jitter = 0.10 + (this.bleedIntensity - 1.0) * 0.12;
      this._spawnDrop(
        pos.x + (Math.random() - 0.5) * 0.004,
        Math.max(0.025, pos.y),
        pos.z + (Math.random() - 0.5) * 0.004,
        vel.x * 0.92 + dir.x * 0.12 + (Math.random() - 0.5) * jitter,
        vel.y * 0.90 - 0.15 + (Math.random() - 0.5) * jitter * 0.5,
        vel.z * 0.92 + dir.z * 0.12 + (Math.random() - 0.5) * jitter,
        rad
      );
    }

    // Step ballistic blood droplets under Earth gravity + air drag + velocity-aligned stretching
    const drag = Math.exp(-0.55 * simDt);
    let anyChanged = false;

    for (let i = 0; i < MAX_DROPS; i++) {
      const d = this.drops[i];
      if (!d.active) continue;
      anyChanged = true;

      d.age += simDt;
      d.vy -= 9.81 * simDt;
      d.vx *= drag;
      d.vy *= drag;
      d.vz *= drag;

      d.x += d.vx * simDt;
      d.y += d.vy * simDt;
      d.z += d.vz * simDt;

      if (d.y <= 0.008 || d.age > 3.5) {
        if (d.y <= 0.02) {
          this._paintFloorSplatter(d.x, d.z, d.vx, d.vy, d.vz, d.radius);
        }
        d.active = false;
        _m4.makeScale(0, 0, 0);
        this.dropMesh.setMatrixAt(i, _m4);
        continue;
      }

      // Elongate airborne blood droplet along its instantaneous velocity vector (teardrop motion stretch)
      const spd = Math.hypot(d.vx, d.vy, d.vz);
      const stretch = THREE.MathUtils.clamp(1.0 + spd * 0.28, 1.0, 3.8);
      const widthScale = d.radius / Math.sqrt(stretch); // Volume-preserving stretch!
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

    if (anyChanged) {
      this.dropMesh.instanceMatrix.needsUpdate = true;
    }

    // Advance body-contact blood smearing & smudging when limbs/torso slide or step through wet stains
    this._updateBodySmearing(simDt);

    // Advance gradual capillary concrete soaking on recent puddles
    if (this._soakQueue.length > 0) {
      const ctx = this.stainCtx;
      for (let i = this._soakQueue.length - 1; i >= 0; i--) {
        const p = this._soakQueue[i];
        p.r += (p.maxR - p.r) * Math.min(1, simDt * 1.8);
        p.alpha *= Math.exp(-1.4 * simDt);

        ctx.save();
        ctx.translate(p.cx, p.cy);
        ctx.rotate(p.angle);
        ctx.strokeStyle = `rgba(92, 12, 14, ${p.alpha.toFixed(4)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.ellipse(p.r * (p.elongation - 1) * 0.25, 0, p.r * p.elongation, p.r, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();

        this._canvasDirty = true;
        if (p.alpha < 0.008 || p.maxR - p.r < 0.35) {
          this._soakQueue.splice(i, 1);
        }
      }
    }

    // Throttle GPU texture upload (110ms normal, 220ms under 35 FPS) for silky frame pacing
    const uploadIntervalMs = currentFps < 35 ? 220 : 110;
    if (this._canvasDirty && nowMs - this._lastUploadMs > uploadIntervalMs) {
      this.stainTex.needsUpdate = true;
      this._canvasDirty = false;
      this._lastUploadMs = nowMs;
    }
  }
}

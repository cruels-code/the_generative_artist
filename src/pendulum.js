import * as THREE from 'three';
import { COLLISION_BITS, makeCollisionGroups } from './ragdoll.js';

const _vUpUnit = new THREE.Vector3(0, 1, 0);
const _vToPivot = new THREE.Vector3();
const _vBaseDir = new THREE.Vector3();
const _vTmpDir = new THREE.Vector3();
const _qSnap = new THREE.Quaternion();
const _qInvBall = new THREE.Quaternion();

function createIronTextureCanvas() {
  const w = 1024;
  const h = 512;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  // Deep weathered cast-iron base
  ctx.fillStyle = '#2c3036';
  ctx.fillRect(0, 0, w, h);

  // Mottled forged metal pitting & scuffs
  for (let i = 0; i < 6000; i++) {
    const x = Math.random() * w;
    const y = Math.random() * h;
    const r = 1 + Math.random() * 5;
    const v = 32 + Math.floor(Math.random() * 34);
    ctx.fillStyle = `rgba(${v}, ${v + 2}, ${v + 5}, 0.25)`;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }

  // Subtle brushed scratches
  ctx.strokeStyle = 'rgba(180, 190, 205, 0.14)';
  ctx.lineWidth = 1.2;
  for (let i = 0; i < 240; i++) {
    const x = Math.random() * w;
    const y = Math.random() * h;
    const len = 14 + Math.random() * 60;
    const ang = (Math.random() - 0.5) * 0.5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + Math.cos(ang) * len, y + Math.sin(ang) * len);
    ctx.stroke();
  }

  // Caution stripe equatorial band
  const bandY = h * 0.45;
  const bandH = h * 0.10;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, bandY, w, bandH);
  ctx.clip();
  ctx.fillStyle = '#e0a81a';
  ctx.fillRect(0, bandY, w, bandH);
  ctx.fillStyle = '#181a1e';
  const step = 48;
  for (let x = -w; x < w * 2; x += step * 2) {
    ctx.beginPath();
    ctx.moveTo(x, bandY);
    ctx.lineTo(x + step, bandY);
    ctx.lineTo(x + step - bandH, bandY + bandH);
    ctx.lineTo(x - bandH, bandY + bandH);
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();

  // Thin dark border lines around hazard band
  ctx.fillStyle = '#141619';
  ctx.fillRect(0, bandY - 4, w, 4);
  ctx.fillRect(0, bandY + bandH, w, 4);

  return canvas;
}

/**
 * Large Heavy Industrial Wrecking-Ball Pendulum mounted directly to the warehouse roof ridge.
 * Real Rapier3D dynamic rigid body with CCD + spherical universal pivot joint.
 */
export class GiantPendulum {
  constructor(RAPIER, world, scene, options = {}) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.scene = scene;

    this.pivotX = options.pivotX ?? 0;
    this.pivotY = options.pivotY ?? 6.8;
    this.pivotZ = options.pivotZ ?? 0;

    this.impactHeight = options.impactHeight ?? 1.05; // Target chest/belly height for Old Russian Guy (~1.67m tall)
    this.mass = options.mass ?? 450;                  // Heavy cast-iron wrecking ball (kg)
    this.releaseAngleDeg = THREE.MathUtils.clamp(options.releaseAngleDeg ?? 72, 10, 90);
    this.azimuthDeg = options.azimuthDeg ?? 180;      // 1..360° compass direction the ball is winched up toward
    this.poweredMode = options.poweredMode ?? false;  // Default: natural strike inertia -> rest -> random 1-360° winch cycle!
    this.onWinchReady = options.onWinchReady || null;

    this.armLength = this.pivotY - this.impactHeight;
    this.ballRadius = this._computeBallRadius(this.mass);

    this.state = 'held'; // 'held' | 'swinging' | 'settling' | 'winching'
    this._winchStartElev = 0;
    this._winchStartAz = Math.PI;
    this._winchTargetAz = Math.PI;
    this._winchTimer = 0;
    this._winchDuration = 2.2;
    this._restTimer = 0;
    this._settleElapsed = 0;
    this.colliderHandles = new Set();

    this.prevPos = new THREE.Vector3();
    this.prevQuat = new THREE.Quaternion();
    this.currPos = new THREE.Vector3();
    this.currQuat = new THREE.Quaternion();

    this.group = new THREE.Group();
    this.scene.add(this.group);

    this._buildGantryVisualsAndPhysics();
    this._buildPendulumAssembly();
    this.cock(this.releaseAngleDeg);
  }

  _computeBallRadius(mass) {
    // 450 kg -> 0.56 m radius; scales smoothly by cube root of mass
    return THREE.MathUtils.clamp(0.56 * Math.cbrt(mass / 450), 0.34, 0.82);
  }

  _buildGantryVisualsAndPhysics() {
    const R = this.RAPIER;
    const steelMat = new THREE.MeshStandardMaterial({
      color: 0x2c323b,
      roughness: 0.44,
      metalness: 0.78,
    });
    const darkSteelMat = new THREE.MeshStandardMaterial({
      color: 0x1c2026,
      roughness: 0.52,
      metalness: 0.82,
    });

    const structureGroup = makeCollisionGroups(COLLISION_BITS.world, 0xffff & ~COLLISION_BITS.pendulum);

    // Heavy bolted ceiling anchor plate mounted directly to the warehouse roof ridge
    const anchorPlate = new THREE.Mesh(new THREE.BoxGeometry(1.10, 0.14, 1.10), darkSteelMat);
    anchorPlate.position.set(this.pivotX, this.pivotY + 0.28, this.pivotZ);
    anchorPlate.castShadow = true;
    anchorPlate.receiveShadow = true;
    this.group.add(anchorPlate);

    // Vertical gusset collar connecting ceiling anchor plate to pillow-block housing
    const collar = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.18, 0.68), steelMat);
    collar.position.set(this.pivotX, this.pivotY + 0.16, this.pivotZ);
    collar.castShadow = true;
    this.group.add(collar);

    // Heavy pillow-block pivot housing hanging from roof mount (with static Rapier collider)
    const housingGeo = new THREE.BoxGeometry(0.52, 0.42, 0.82);
    const housing = new THREE.Mesh(housingGeo, darkSteelMat);
    housing.position.set(this.pivotX, this.pivotY + 0.04, this.pivotZ);
    housing.castShadow = true;
    this.group.add(housing);

    const housingBody = this.world.createRigidBody(
      R.RigidBodyDesc.fixed().setTranslation(this.pivotX, this.pivotY + 0.04, this.pivotZ)
    );
    this.world.createCollider(
      R.ColliderDesc.cuboid(0.26, 0.21, 0.41)
        .setFriction(0.5)
        .setRestitution(0.22)
        .setCollisionGroups(structureGroup),
      housingBody
    );

    const axleGeo = new THREE.CylinderGeometry(0.11, 0.11, 1.05, 20);
    axleGeo.rotateX(Math.PI / 2);
    const axleMat = new THREE.MeshStandardMaterial({ color: 0x8b95a2, roughness: 0.25, metalness: 0.92 });
    const axle = new THREE.Mesh(axleGeo, axleMat);
    axle.position.set(this.pivotX, this.pivotY, this.pivotZ);
    axle.castShadow = true;
    this.group.add(axle);

    // Status beacon mounted on the front face of the roof pivot housing
    this._beaconMat = new THREE.MeshStandardMaterial({
      color: 0xffb300,
      emissive: 0xff9100,
      emissiveIntensity: 1.6,
      roughness: 0.2,
    });
    const beacon = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.10, 0.16, 16), this._beaconMat);
    beacon.rotation.x = Math.PI * 0.5;
    beacon.position.set(this.pivotX, this.pivotY + 0.04, this.pivotZ + 0.48);
    this.group.add(beacon);

    // Fixed Rapier anchor body at exact roof-mounted pivot
    this.pivotBody = this.world.createRigidBody(
      R.RigidBodyDesc.fixed().setTranslation(this.pivotX, this.pivotY, this.pivotZ)
    );
  }

  _buildPendulumAssembly() {
    const R = this.RAPIER;

    // Clean up previous pendulum body/joint/mesh if rebuilding for new mass or arm length
    if (this.joint) {
      this.world.removeImpulseJoint(this.joint, true);
      this.joint = null;
    }
    if (this.body) {
      this.world.removeRigidBody(this.body);
      this.body = null;
    }
    if (this.swingGroup) {
      this.group.remove(this.swingGroup);
      this.swingGroup = null;
    }
    this.colliderHandles.clear();

    this.armLength = Math.max(2.5, this.pivotY - this.impactHeight);
    this.ballRadius = this._computeBallRadius(this.mass);

    // Build dynamic rigid body centered at the heavy wrecking ball COM for crisp inertia & stability
    const startBallPos = new THREE.Vector3(this.pivotX, this.pivotY - this.armLength, this.pivotZ);

    this.body = this.world.createRigidBody(
      R.RigidBodyDesc.dynamic()
        .setTranslation(startBallPos.x, startBallPos.y, startBallPos.z)
        .setRotation({ x: 0, y: 0, z: 0, w: 1 })
        .setLinearDamping(0.015)
        .setAngularDamping(0.02)
        .setCcdEnabled(true)
        .setSoftCcdPrediction(0.02)
        .setAdditionalSolverIterations(4)
        .setCanSleep(false)
    );

    const pendGroup = makeCollisionGroups(
      COLLISION_BITS.pendulum,
      0xffff & ~COLLISION_BITS.world // Don't snag gantry; collides with all 16 ragdoll segments!
    );

    // 1. Massive cast-iron wrecking ball collider at body local origin (0, 0, 0)
    const ballCol = this.world.createCollider(
      R.ColliderDesc.ball(this.ballRadius)
        .setMass(this.mass)
        .setFriction(0.35)
        .setRestitution(0.28)
        .setCollisionGroups(pendGroup)
        .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS),
      this.body
    );
    this.colliderHandles.add(ballCol.handle);

    // 2. Forged steel shaft collider extending upward from ball top to pivot (30% thinner)
    const rodLen = Math.max(0.4, this.armLength - this.ballRadius);
    const rodCenterY = this.ballRadius + rodLen * 0.5;
    const rodCol = this.world.createCollider(
      R.ColliderDesc.cylinder(rodLen * 0.5, 0.0455)
        .setTranslation(0, rodCenterY, 0)
        .setMass(Math.max(12, this.mass * 0.05))
        .setFriction(0.35)
        .setRestitution(0.20)
        .setCollisionGroups(pendGroup)
        .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS),
      this.body
    );
    this.colliderHandles.add(rodCol.handle);

    // 3D Spherical universal pivot joint at (0, pivotY, 0) so the ball can be winched & swung from any 1..360° compass angle!
    const jd = R.JointData.spherical(
      { x: 0, y: 0, z: 0 },
      { x: 0, y: this.armLength, z: 0 }
    );
    this.joint = this.world.createImpulseJoint(jd, this.pivotBody, this.body, true);
    this.joint.setContactsEnabled(false);

    // Visual mesh group synced to `this.body` (local origin = ball center, local +Y = toward pivot)
    this.swingGroup = new THREE.Group();
    this.group.add(this.swingGroup);

    if (!this._ironTex) {
      this._baseIronCanvas = createIronTextureCanvas();
      this._ironTex = new THREE.CanvasTexture(this._baseIronCanvas);
      this._ironTex.colorSpace = THREE.SRGBColorSpace;
      this._ironTex.wrapS = THREE.RepeatWrapping;
      this._ironTex.wrapT = THREE.ClampToEdgeWrapping;
      this._ironTex.generateMipmaps = false;
      this._ironTex.minFilter = THREE.LinearFilter;
      this._ironTex.magFilter = THREE.LinearFilter;
    }

    // Dedicated transparent non-metallic glossy paint canvas for the wrecking ball
    // (keeps cast-iron metallic underneath while paint splatters look like real dielectric acrylic paint!)
    if (!this._ballPaintTex) {
      this._ballPaintCanvas = document.createElement('canvas');
      this._ballPaintCanvas.width = 1024;
      this._ballPaintCanvas.height = 512;
      this._ballPaintCtx = this._ballPaintCanvas.getContext('2d');
      this._ballPaintCtx.clearRect(0, 0, 1024, 512);

      this._ballPaintTex = new THREE.CanvasTexture(this._ballPaintCanvas);
      this._ballPaintTex.colorSpace = THREE.SRGBColorSpace;
      this._ballPaintTex.wrapS = THREE.RepeatWrapping;
      this._ballPaintTex.wrapT = THREE.ClampToEdgeWrapping;
      this._ballPaintTex.generateMipmaps = false;
      this._ballPaintTex.minFilter = THREE.LinearFilter;
      this._ballPaintTex.magFilter = THREE.LinearFilter;
      this._ballPaintDirty = false;
    }

    // Dedicated transparent non-metallic glossy paint canvas for the forged steel pendulum arm (shaft)
    if (!this._shaftPaintTex) {
      this._shaftPaintCanvas = document.createElement('canvas');
      this._shaftPaintCanvas.width = 512;
      this._shaftPaintCanvas.height = 1024;
      this._shaftPaintCtx = this._shaftPaintCanvas.getContext('2d');
      this._shaftPaintCtx.clearRect(0, 0, 512, 1024);

      this._shaftPaintTex = new THREE.CanvasTexture(this._shaftPaintCanvas);
      this._shaftPaintTex.colorSpace = THREE.SRGBColorSpace;
      this._shaftPaintTex.wrapS = THREE.RepeatWrapping;
      this._shaftPaintTex.wrapT = THREE.ClampToEdgeWrapping;
      this._shaftPaintTex.generateMipmaps = false;
      this._shaftPaintTex.minFilter = THREE.LinearFilter;
      this._shaftPaintTex.magFilter = THREE.LinearFilter;
      this._shaftPaintDirty = false;
    }

    const ironMat = new THREE.MeshPhysicalMaterial({
      map: this._ironTex,
      roughness: 0.42,
      metalness: 0.72,
      clearcoat: 0.16,
      clearcoatRoughness: 0.35,
    });
    const ballPaintMat = new THREE.MeshPhysicalMaterial({
      map: this._ballPaintTex,
      transparent: true,
      roughness: 0.30,
      metalness: 0.0,
      clearcoat: 0.44,
      clearcoatRoughness: 0.22,
      envMapIntensity: 0.50,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const shaftPaintMat = new THREE.MeshPhysicalMaterial({
      map: this._shaftPaintTex,
      transparent: true,
      roughness: 0.30,
      metalness: 0.0,
      clearcoat: 0.44,
      clearcoatRoughness: 0.22,
      envMapIntensity: 0.50,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    const chromeSteelMat = new THREE.MeshStandardMaterial({
      color: 0x7e8794,
      roughness: 0.28,
      metalness: 0.90,
    });
    const collarMat = new THREE.MeshStandardMaterial({
      color: 0x262b32,
      roughness: 0.45,
      metalness: 0.84,
    });

    // Wrecking ball sphere + non-metallic dielectric paint splatter overlay shell
    const ballMesh = new THREE.Mesh(new THREE.SphereGeometry(this.ballRadius, 40, 28), ironMat);
    ballMesh.castShadow = true;
    ballMesh.receiveShadow = true;
    this.swingGroup.add(ballMesh);

    const ballPaintMesh = new THREE.Mesh(new THREE.SphereGeometry(this.ballRadius * 1.0035, 40, 28), ballPaintMat);
    ballPaintMesh.receiveShadow = true;
    this.swingGroup.add(ballPaintMesh);

    // Top mounting collar & bolted flange on wrecking ball
    const collarH = 0.16;
    const collarMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(this.ballRadius * 0.34, this.ballRadius * 0.44, collarH, 24),
      collarMat
    );
    collarMesh.position.y = this.ballRadius * 0.94;
    collarMesh.castShadow = true;
    this.swingGroup.add(collarMesh);

    // Forged steel shaft running up to the overhead pivot + non-metallic paint splatter overlay sleeve
    this._shaftVisualLen = rodLen + 0.15;
    this._shaftCenterY = this.ballRadius + rodLen * 0.5 - 0.05;
    this._shaftBottomY = this._shaftCenterY - this._shaftVisualLen * 0.5;
    this._shaftTopY = this._shaftCenterY + this._shaftVisualLen * 0.5;

    const shaftMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0434, 0.0504, this._shaftVisualLen, 18),
      chromeSteelMat
    );
    shaftMesh.position.y = this._shaftCenterY;
    shaftMesh.castShadow = true;
    shaftMesh.receiveShadow = true;
    this.swingGroup.add(shaftMesh);

    const shaftPaintMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.0448, 0.0518, this._shaftVisualLen, 18, 1, true),
      shaftPaintMat
    );
    shaftPaintMesh.position.y = this._shaftCenterY;
    shaftPaintMesh.receiveShadow = true;
    this.swingGroup.add(shaftPaintMesh);

    // Heavy pivot yoke collar at top of rod (y = armLength)
    const yokeMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.18, 0.36, 20), collarMat);
    yokeMesh.rotation.x = Math.PI / 2;
    yokeMesh.position.y = this.armLength;
    yokeMesh.castShadow = true;
    this.swingGroup.add(yokeMesh);

    this.prevPos.copy(startBallPos);
    this.currPos.copy(startBallPos);
    this.prevQuat.identity();
    this.currQuat.identity();
  }

  _snapToAngle(elevRad, azimuthRad = THREE.MathUtils.degToRad(this.azimuthDeg)) {
    // elevRad = 0 hangs straight down; elevRad > 0 raises ball outward along compass angle `azimuthRad` (0..2PI)
    const dx = Math.cos(azimuthRad);
    const dz = Math.sin(azimuthRad);
    const sinE = Math.sin(elevRad);
    const cosE = Math.cos(elevRad);

    const bx = this.pivotX + dx * sinE * this.armLength;
    const by = this.pivotY - cosE * this.armLength;
    const bz = this.pivotZ + dz * sinE * this.armLength;

    // Align shaft local +Y directly from ball center up toward pivot (zero 120Hz allocations!)
    _vToPivot.set(-dx * sinE, cosE, -dz * sinE).normalize();
    _qSnap.setFromUnitVectors(_vUpUnit, _vToPivot);

    this.body.setTranslation({ x: bx, y: by, z: bz }, true);
    this.body.setRotation({ x: _qSnap.x, y: _qSnap.y, z: _qSnap.z, w: _qSnap.w }, true);
    this.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
    this.body.setAngvel({ x: 0, y: 0, z: 0 }, true);

    this.prevPos.set(bx, by, bz);
    this.currPos.set(bx, by, bz);
    this.prevQuat.copy(_qSnap);
    this.currQuat.copy(_qSnap);
  }

  /**
   * Pulls the wrecking ball up to `angleDeg` elevation at compass angle `azimuthDeg` (1..360°) and locks it armed.
   */
  cock(angleDeg = this.releaseAngleDeg, azimuthDeg = this.azimuthDeg) {
    this.releaseAngleDeg = THREE.MathUtils.clamp(angleDeg, 10, 90);
    this.azimuthDeg = azimuthDeg;
    this.state = 'held';
    this.body.setGravityScale(0.0, true);
    this.body.setLinearDamping(0.015);
    this.body.setAngularDamping(0.02);
    this._snapToAngle(THREE.MathUtils.degToRad(this.releaseAngleDeg), THREE.MathUtils.degToRad(this.azimuthDeg));
    if (this._beaconMat) {
      this._beaconMat.color.setHex(0xffb300);
      this._beaconMat.emissive.setHex(0xff9100);
    }
    this.syncToVisuals(1.0);
  }

  /**
   * Releases the pendulum so gravity swings the wrecking ball straight through the impact zone!
   */
  release() {
    if (this.state === 'swinging') return;
    this.state = 'swinging';
    this._restTimer = 0;
    this._settleElapsed = 0;
    this.body.setLinearDamping(0.015);
    this.body.setAngularDamping(0.02);
    this.body.setGravityScale(1.0, true);
    this.body.wakeUp();
    if (this._beaconMat) {
      this._beaconMat.color.setHex(0x22c55e);
      this._beaconMat.emissive.setHex(0x16a34a);
    }
  }

  /**
   * Called the instant the wrecking ball strikes the Old Man:
   * simulates realistic strike-inertia velocity loss (conservation of momentum against the man's mass)
   * and lets the ball naturally swing down to rest (unless Continuous Swing mode is enabled)!
   */
  onStruckRagdoll(manMass = 82) {
    if (this.state !== 'swinging') return;

    // Realistic semi-inelastic momentum transfer: heavier strikes decelerate the ball noticeably!
    const M = this.mass;
    const e = 0.30;
    const retain = THREE.MathUtils.clamp((M - e * manMass) / (M + manMass), 0.28, 0.86);
    const lv = this.body.linvel();
    const av = this.body.angvel();
    this.body.setLinvel({ x: lv.x * retain, y: lv.y * retain, z: lv.z * retain }, true);
    this.body.setAngvel({ x: av.x * retain, y: av.y * retain, z: av.z * retain }, true);

    if (!this.poweredMode) {
      this.state = 'settling';
      this._restTimer = 0;
      this._settleElapsed = 0;
      this.body.setLinearDamping(0.28);
      this.body.setAngularDamping(0.38);
      if (this._beaconMat) {
        this._beaconMat.color.setHex(0xf97316);
        this._beaconMat.emissive.setHex(0xea580c);
      }
    }
  }

  /**
   * Picks a random compass angle (1..360°) and smoothly winches the wrecking ball up to release height!
   */
  winchToRandomAngle(duration = 2.2) {
    const randDeg = Math.floor(Math.random() * 360) + 1;
    this.winchToCocked(duration, randDeg);
    return randDeg;
  }

  /**
   * Returns the horizontal yaw (rad) for the Old Man at (0,0,0) to face directly toward the armed wrecking ball.
   */
  getFacingYawForMan() {
    const azRad = THREE.MathUtils.degToRad(this.azimuthDeg);
    return Math.atan2(Math.cos(azRad), Math.sin(azRad));
  }

  /**
   * Reconfigures mass and/or impact height cleanly and re-cocks if currently held.
   */
  configure({ mass, impactHeight, releaseAngleDeg, poweredMode, deferCock = false }) {
    const needRebuild =
      (mass !== undefined && Math.abs(mass - this.mass) > 0.5) ||
      (impactHeight !== undefined && Math.abs(impactHeight - this.impactHeight) > 0.005);

    let prevElev = 0;
    let prevAz = THREE.MathUtils.degToRad(this.azimuthDeg);
    if (needRebuild && deferCock && this.body) {
      const t = this.body.translation();
      const dx = t.x - this.pivotX;
      const dy = this.pivotY - t.y;
      const dz = t.z - this.pivotZ;
      const horiz = Math.hypot(dx, dz);
      prevElev = Math.atan2(horiz, Math.max(0.01, dy));
      prevAz = horiz > 0.08 ? Math.atan2(dz, dx) : prevAz;
    }

    if (mass !== undefined) this.mass = mass;
    if (impactHeight !== undefined) this.impactHeight = impactHeight;
    if (releaseAngleDeg !== undefined) this.releaseAngleDeg = THREE.MathUtils.clamp(releaseAngleDeg, 10, 90);
    if (poweredMode !== undefined) this.poweredMode = poweredMode;

    if (needRebuild) {
      const wasHeld = this.state === 'held';
      this._buildPendulumAssembly();
      if (deferCock) {
        this._snapToAngle(prevElev, prevAz);
        this.state = 'swinging';
      } else if (wasHeld) {
        this.cock(this.releaseAngleDeg);
      } else {
        this.cock(this.releaseAngleDeg);
        this.release();
      }
    } else if (!deferCock && this.state === 'held') {
      this.cock(this.releaseAngleDeg);
    }
  }

  capturePreviousPose() {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.prevPos.set(t.x, t.y, t.z);
    this.prevQuat.set(r.x, r.y, r.z, r.w);
  }

  /**
   * Smoothly winches the wrecking ball from its current resting pose up to `releaseAngleDeg`
   * along compass direction `targetAzimuthDeg` (1..360°).
   */
  winchToCocked(duration = 2.2, targetAzimuthDeg = this.azimuthDeg) {
    if (this.state === 'winching' || this.poweredMode) return;
    const t = this.body.translation();
    const dx = t.x - this.pivotX;
    const dy = this.pivotY - t.y;
    const dz = t.z - this.pivotZ;
    const horiz = Math.hypot(dx, dz);
    this._winchStartElev = Math.atan2(horiz, Math.max(0.01, dy));
    this._winchStartAz = horiz > 0.08 ? Math.atan2(dz, dx) : THREE.MathUtils.degToRad(targetAzimuthDeg);
    this.azimuthDeg = targetAzimuthDeg;
    this._winchTargetAz = THREE.MathUtils.degToRad(targetAzimuthDeg);

    // Shortest-arc azimuth interpolation
    let dAz = this._winchTargetAz - this._winchStartAz;
    while (dAz > Math.PI) dAz -= Math.PI * 2;
    while (dAz < -Math.PI) dAz += Math.PI * 2;
    this._winchTargetAz = this._winchStartAz + dAz;

    this._winchTimer = 0;
    this._winchDuration = Math.max(0.5, duration);
    this.state = 'winching';
    this.body.setGravityScale(0.0, true);
    if (this._beaconMat) {
      this._beaconMat.color.setHex(0x38bdf8);
      this._beaconMat.emissive.setHex(0x0284c7);
    }
  }

  preStep(dt) {
    if (this.state === 'held') {
      this._snapToAngle(THREE.MathUtils.degToRad(this.releaseAngleDeg), THREE.MathUtils.degToRad(this.azimuthDeg));
      return;
    }

    if (this.state === 'winching') {
      this._winchTimer += dt;
      const u = THREE.MathUtils.clamp(this._winchTimer / this._winchDuration, 0, 1);
      const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
      const targetElev = THREE.MathUtils.degToRad(this.releaseAngleDeg);
      const curElev = THREE.MathUtils.lerp(this._winchStartElev, targetElev, s);
      const curAz = THREE.MathUtils.lerp(this._winchStartAz, this._winchTargetAz, s);
      this._snapToAngle(curElev, curAz);
      if (u >= 1.0) {
        this.cock(this.releaseAngleDeg, this.azimuthDeg);
        if (this.onWinchReady) {
          this.onWinchReady(this.azimuthDeg);
        }
      }
      return;
    }

    // Prevent axial spin (twist) around the rigid steel shaft so the ball never rotates around its own axis
    const rot = this.body.rotation();
    _qSnap.set(rot.x, rot.y, rot.z, rot.w);
    _vToPivot.set(0, 1, 0).applyQuaternion(_qSnap);
    const av = this.body.angvel();
    const axialOmega = av.x * _vToPivot.x + av.y * _vToPivot.y + av.z * _vToPivot.z;
    if (Math.abs(axialOmega) > 1e-4) {
      this.body.setAngvel(
        {
          x: av.x - axialOmega * _vToPivot.x,
          y: av.y - axialOmega * _vToPivot.y,
          z: av.z - axialOmega * _vToPivot.z,
        },
        true
      );
    }

    // Enforce hard 90° maximum swing height (never rise above horizontal pivotY)
    {
      const pos = this.body.translation();
      const vel = this.body.linvel();
      if (pos.y >= this.pivotY && vel.y > 0) {
        this.body.setLinvel({ x: vel.x * 0.65, y: 0, z: vel.z * 0.65 }, true);
      }
    }

    // Post-strike natural settling: ball loses energy naturally until coming to rest, then winches up at a random 1..360° angle!
    if (this.state === 'settling') {
      this._settleElapsed += dt;
      const t = this.body.translation();
      const horiz = Math.hypot(t.x - this.pivotX, t.z - this.pivotZ);
      const elev = Math.atan2(horiz, Math.max(0.01, this.pivotY - t.y));
      const lv = this.body.linvel();
      const spd = Math.hypot(lv.x, lv.y, lv.z);

      // Gentle pivot friction so the wrecking ball naturally swings down to a calm rest
      const damp = Math.exp(-0.42 * dt);
      this.body.setLinvel({ x: lv.x * damp, y: lv.y * damp, z: lv.z * damp }, true);

      if (elev < 0.085 && spd < 0.28) {
        this._restTimer += dt;
      } else {
        this._restTimer = Math.max(0, this._restTimer - dt * 0.5);
      }

      if (this._restTimer >= 0.60 || this._settleElapsed >= 6.8) {
        if (!this.manualWinchOnly) {
          this.winchToRandomAngle(2.2);
        }
      }
      return;
    }

    // Swinging: if poweredMode (Continuous Swing) OR waiting to hit the man on first pass, keep clean swing energy!
    const t = this.body.translation();
    const dx = t.x - this.pivotX;
    const dz = t.z - this.pivotZ;
    const horiz = Math.hypot(dx, dz);
    const ang = Math.atan2(horiz, Math.max(0.01, this.pivotY - t.y));
    const lv = this.body.linvel();
    const spd = Math.hypot(lv.x, lv.y, lv.z);
    const g = Math.abs(this.world.gravity.y);
    const targetRad = THREE.MathUtils.degToRad(this.releaseAngleDeg);
    const targetEnergy = g * this.armLength * (1 - Math.cos(targetRad));
    const currEnergy = g * this.armLength * (1 - Math.cos(ang)) + 0.5 * spd * spd;

    // Gentle energy sustain ONLY while waiting to strike (or in Continuous Swing mode) so it never stalls before hitting him
    if (ang < 0.72 && spd > 0.15) {
      const taper = Math.cos((ang / 0.72) * (Math.PI * 0.5));
      if (currEnergy < targetEnergy * 0.96) {
        const deficit = THREE.MathUtils.clamp((targetEnergy - currEnergy) / Math.max(1, targetEnergy), 0, 1);
        const boostAccel = (0.8 + 3.2 * deficit) * taper;
        const invSpd = 1 / spd;
        this.body.applyImpulse(
          {
            x: lv.x * invSpd * this.mass * boostAccel * dt,
            y: lv.y * invSpd * this.mass * boostAccel * dt,
            z: lv.z * invSpd * this.mass * boostAccel * dt,
          },
          true
        );
      }
    }
  }

  getBallPosition(out = new THREE.Vector3(), alpha = 1.0) {
    const t = this.body.translation();
    this.currPos.set(t.x, t.y, t.z);
    if (alpha >= 0.9999) {
      out.copy(this.currPos);
    } else {
      out.copy(this.prevPos).lerp(this.currPos, alpha);
    }
    return out;
  }

  getBallSpeed() {
    const v = this.body.linvel();
    return Math.hypot(v.x, v.y, v.z);
  }

  syncToVisuals(alpha = 1.0) {
    const t = this.body.translation();
    const r = this.body.rotation();
    this.currPos.set(t.x, t.y, t.z);
    this.currQuat.set(r.x, r.y, r.z, r.w);

    if (alpha >= 0.9999) {
      this.swingGroup.position.copy(this.currPos);
      this.swingGroup.quaternion.copy(this.currQuat);
    } else {
      this.swingGroup.position.copy(this.prevPos).lerp(this.currPos, alpha);
      this.swingGroup.quaternion.copy(this.prevQuat).slerp(this.currQuat, alpha);
    }

    if (this._ballPaintDirty && this._ballPaintTex) {
      this._ballPaintTex.needsUpdate = true;
      this._ballPaintDirty = false;
    }
    if (this._shaftPaintDirty && this._shaftPaintTex) {
      this._shaftPaintTex.needsUpdate = true;
      this._shaftPaintDirty = false;
    }
  }

  /**
   * Draws an organic wet-paint splatter (smooth lobed core, capillary darker rim,
   * fine radiating micro-droplets & optional gravity run) onto a 2D paint overlay canvas.
   */
  _drawOrganicPaintSpot(ctx, cx, cy, rx, ry, r, g, b, allowDrip = true) {
    const dr = Math.round(r * 0.72), dg = Math.round(g * 0.72), db = Math.round(b * 0.72);
    const lobes = 14;
    const ph1 = Math.random() * Math.PI * 2;
    const ph2 = Math.random() * Math.PI * 2;
    const pts = new Array(lobes);
    for (let i = 0; i < lobes; i++) {
      const a = (i / lobes) * Math.PI * 2;
      const mod = 0.86 + Math.sin(a * 3 + ph1) * 0.13 + Math.cos(a * 5 + ph2) * 0.08 + (Math.random() - 0.5) * 0.14;
      pts[i] = { x: Math.cos(a) * rx * mod, y: Math.sin(a) * ry * mod };
    }

    ctx.save();
    ctx.translate(cx, cy);
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.96)`;
    ctx.strokeStyle = `rgba(${dr}, ${dg}, ${db}, 0.68)`;
    ctx.lineWidth = Math.max(0.9, Math.min(2.2, Math.min(rx, ry) * 0.14));
    ctx.beginPath();
    ctx.moveTo((pts[lobes - 1].x + pts[0].x) * 0.5, (pts[lobes - 1].y + pts[0].y) * 0.5);
    for (let i = 0; i < lobes; i++) {
      const curr = pts[i];
      const next = pts[(i + 1) % lobes];
      ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5);
    }
    ctx.closePath();
    ctx.fill();
    ctx.stroke();

    // Fine satellite micro-beads around the impact splash
    const satCount = 3 + Math.floor(Math.random() * 5);
    ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.92)`;
    for (let s = 0; s < satCount; s++) {
      const sa = Math.random() * Math.PI * 2;
      const dist = 1.15 + Math.random() * 0.85;
      const sr = 0.14 + Math.random() * 0.22;
      ctx.beginPath();
      ctx.ellipse(
        Math.cos(sa) * rx * dist,
        Math.sin(sa) * ry * dist,
        Math.max(0.8, rx * sr),
        Math.max(0.8, ry * sr),
        sa,
        0,
        Math.PI * 2
      );
      ctx.fill();
    }

    // Occasional gravity drip running downward (+Y in canvas)
    if (allowDrip && ry > 5.0 && Math.random() < 0.45) {
      const dripLen = ry * (1.2 + Math.random() * 2.0);
      const dripW = Math.max(1.2, rx * 0.22);
      ctx.fillStyle = `rgba(${r}, ${g}, ${b}, 0.92)`;
      ctx.beginPath();
      ctx.moveTo(-dripW, ry * 0.6);
      ctx.quadraticCurveTo(-dripW * 0.55, ry * 0.6 + dripLen * 0.55, 0, ry * 0.6 + dripLen);
      ctx.quadraticCurveTo(dripW * 0.55, ry * 0.6 + dripLen * 0.55, dripW, ry * 0.6);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(0, ry * 0.6 + dripLen, dripW * 0.85, Math.max(1.2, ry * 0.24), 0, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * Stamps realistic non-metallic glossy paint splatters (plus drips & satellite beads) onto the
   * wrecking ball's dedicated dielectric paint shell at the exact world-space impact/droplet point!
   */
  splatterPaint(worldPoint, r, g, b, count = 1, radiusScale = 1.0) {
    if (!this._ballPaintCtx || !this.body) return;
    const t = this.body.translation();
    const rot = this.body.rotation();
    _qInvBall.set(rot.x, rot.y, rot.z, rot.w).invert();

    _vBaseDir.set(
      worldPoint.x - t.x,
      worldPoint.y - t.y,
      worldPoint.z - t.z
    );
    if (_vBaseDir.lengthSq() < 1e-5) _vBaseDir.set(1, 0, 0);
    _vBaseDir.normalize().applyQuaternion(_qInvBall);

    const w = this._ballPaintCanvas.width;
    const h = this._ballPaintCanvas.height;
    const ctx = this._ballPaintCtx;

    const stampAtDir = (dir, radPx) => {
      // Match Three.js SphereGeometry equirectangular UV mapping (flipY = true)
      const u = (Math.atan2(dir.z, -dir.x) / (Math.PI * 2) + 1.0) % 1.0;
      const v = Math.acos(THREE.MathUtils.clamp(dir.y, -1, 1)) / Math.PI;
      const cx = u * w;
      const cy = v * h;
      const sinTheta = Math.max(0.28, Math.sin(v * Math.PI));
      const rx = radPx / sinTheta;
      const ry = radPx;

      this._drawOrganicPaintSpot(ctx, cx, cy, rx, ry, r, g, b, true);
      if (cx - rx * 2.0 < 0) this._drawOrganicPaintSpot(ctx, cx + w, cy, rx, ry, r, g, b, true);
      if (cx + rx * 2.0 > w) this._drawOrganicPaintSpot(ctx, cx - w, cy, rx, ry, r, g, b, true);
    };

    for (let i = 0; i < count; i++) {
      const spread = count > 1 ? 0.58 : 0;
      _vTmpDir.copy(_vBaseDir);
      if (spread > 0) {
        _vTmpDir.x += (Math.random() - 0.5) * spread;
        _vTmpDir.y += (Math.random() - 0.5) * spread;
        _vTmpDir.z += (Math.random() - 0.5) * spread;
        _vTmpDir.normalize();
      }
      const radPx = (count > 1 ? (4.0 + Math.random() * 13.5) : (3.0 + Math.random() * 6.5)) * radiusScale;
      stampAtDir(_vTmpDir, radPx);
    }

    this._ballPaintDirty = true;
  }

  /**
   * Stamps realistic non-metallic glossy paint splatters (with true cylinder aspect-ratio correction
   * and downward runs) directly onto the pendulum's forged steel arm where a flying droplet hits it!
   */
  splatterShaftPaint(worldPoint, r, g, b, radiusScale = 1.0) {
    if (!this._shaftPaintCtx || !this.body || !this._shaftVisualLen) return;
    const t = this.body.translation();
    const rot = this.body.rotation();
    _qInvBall.set(rot.x, rot.y, rot.z, rot.w).invert();

    // Transform world hit position into pendulum local space (+Y runs up the steel arm toward pivot)
    _vTmpDir.set(
      worldPoint.x - t.x,
      worldPoint.y - t.y,
      worldPoint.z - t.z
    ).applyQuaternion(_qInvBall);

    const v = THREE.MathUtils.clamp((_vTmpDir.y - this._shaftBottomY) / this._shaftVisualLen, 0.0, 1.0);
    // Match Three.js CylinderGeometry UV: x = r*sin(theta), z = r*cos(theta)
    const theta = Math.atan2(_vTmpDir.x, _vTmpDir.z);
    const u = ((theta / (Math.PI * 2)) + 1.0) % 1.0;

    const w = this._shaftPaintCanvas.width;
    const h = this._shaftPaintCanvas.height;
    const cx = u * w;
    const cy = (1.0 - v) * h;

    // Aspect-accurate radii so splatters wrap naturally around the thin ~9.6cm diameter steel shaft
    const avgRadiusM = 0.0483;
    const pxPerMeterU = w / (2.0 * Math.PI * avgRadiusM);
    const pxPerMeterV = h / this._shaftVisualLen;
    const worldRadM = (0.011 + Math.random() * 0.018) * THREE.MathUtils.clamp(radiusScale, 0.5, 1.8);
    const rx = THREE.MathUtils.clamp(worldRadM * pxPerMeterU, 10, w * 0.32);
    const ry = THREE.MathUtils.clamp(worldRadM * pxPerMeterV * (1.15 + Math.random() * 0.45), 2.5, 22);

    const ctx = this._shaftPaintCtx;
    this._drawOrganicPaintSpot(ctx, cx, cy, rx, ry, r, g, b, true);
    if (cx - rx * 2.0 < 0) this._drawOrganicPaintSpot(ctx, cx + w, cy, rx, ry, r, g, b, true);
    if (cx + rx * 2.0 > w) this._drawOrganicPaintSpot(ctx, cx - w, cy, rx, ry, r, g, b, true);

    this._shaftPaintDirty = true;
  }

  /**
   * Wipes all paint splatters off both the cast-iron wrecking ball and the steel arm back to clean metal.
   */
  clearPaint() {
    if (this._ballPaintCtx && this._ballPaintCanvas) {
      this._ballPaintCtx.clearRect(0, 0, this._ballPaintCanvas.width, this._ballPaintCanvas.height);
      this._ballPaintDirty = true;
    }
    if (this._shaftPaintCtx && this._shaftPaintCanvas) {
      this._shaftPaintCtx.clearRect(0, 0, this._shaftPaintCanvas.width, this._shaftPaintCanvas.height);
      this._shaftPaintDirty = true;
    }
  }
}

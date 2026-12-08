import * as THREE from 'three';

const _vUp = new THREE.Vector3(0, 1, 0);
const _vX = new THREE.Vector3(1, 0, 0);
const _vY = new THREE.Vector3(0, 1, 0);
const _vZ = new THREE.Vector3(0, 0, 1);

const _qPel = new THREE.Quaternion();
const _qChest = new THREE.Quaternion();
const _qYaw = new THREE.Quaternion();
const _qLocal = new THREE.Quaternion();
const _qTarget = new THREE.Quaternion();
const _qInv = new THREE.Quaternion();
const _eTmp = new THREE.Euler(0, 0, 0, 'YXZ');

const _vTmp1 = new THREE.Vector3();
const _vTmp2 = new THREE.Vector3();
const _vFwd = new THREE.Vector3();
const _vAxis = new THREE.Vector3();

/**
 * Euphoria-style Procedural Biomechanical Balance & Impact AI Controller.
 *
 * Runs at 120 Hz directly on top of the 16-body Rapier3D ragdoll:
 *  - Whole-body mass-weighted Center of Mass (CoM) & Velocity
 *  - Instantaneous Capture Point (ICP / Extrapolated CoM): ICP = CoM + v_com / sqrt(g / h)
 *  - Dynamic multi-step Capture-Point recovery stepping (stumble-catch in any direction)
 *  - Counter-balance arm windmilling driven by live angular momentum & ICP error
 *  - Directional impact recoil, torso twist, knee-flex shock absorption & hit-zone guarding
 *  - Seamless transition back to standing on recovery, or full ragdoll collapse when balance fails
 */
export class EuphoriaBalanceAI {
  constructor(ragdoll) {
    this.ragdoll = ragdoll;

    // Live whole-body kinematics (updated every physics step)
    this.comPos = new THREE.Vector3();
    this.comVel = new THREE.Vector3();
    this.supportPos = new THREE.Vector3();
    this.icpPos = new THREE.Vector3();
    this.icpErr = new THREE.Vector3();
    this.icpErrMag = 0;
    this.trunkTilt = 0;
    this.totalMass = 56.2;

    // Active balancing / stagger state
    this.active = false;
    this.balanceTimer = 0;
    this.stableTimer = 0;
    this.urgency = 0;
    this.facingYaw = 0;

    // Dynamic Capture-Point stepping state
    this.swingSide = null; // 'left' | 'right' | null
    this.lastSwingSide = 'right';
    this.stepTimer = 0;
    this.stepDuration = 0.28;
    this.stepCount = 0;
    this.stepStartPos = new THREE.Vector3();
    this.stepTargetPos = new THREE.Vector3();
    this.stanceFootPos = new THREE.Vector3();
    this.stepCooldown = 0;

    // Arm windmilling & counter-momentum phase
    this.windmillPhase = 0;
    this.windmillAmp = 0;

    // Directional impact memory (recoil + hit-zone clutching/guarding)
    this.impactTimer = 0;
    this.impactSeverity = 0;
    this.impactHitPart = null;
    this.impactWorldDir = new THREE.Vector3(0, 0, -1);
    this.impactSideBias = 1; // +1 left hit, -1 right hit

    // Reactive pendulum dodging & ducking state
    this.dodgeLevel = 0;
    this.duckLevel = 0;
    this.dodgeSide = 1; // +1 lunge left, -1 lunge right
    this.dodgeOffset = new THREE.Vector3();
    this._prevThreatPos = new THREE.Vector3();
    this._hasPrevThreat = false;
    this._threatVel = new THREE.Vector3();
    this._dodgeCooldown = 0;

    // Pure Procedural Physics Locomotion (SIMBICON + Capture-Point Walk & Run)
    this.locoActive = false;
    this.locoYaw = 0;
    this.locoYawVel = 0;
    this.locoSpeed = 0;
    this.locoSwingSide = 'left';
    this.locoStepTimer = 0;
    this.locoStepDur = 0.36;
    this.locoStepStart = new THREE.Vector3();
    this.locoStepTarget = new THREE.Vector3();
    this.locoStancePos = new THREE.Vector3();
    this.locoElapsed = 0;
    this.locoCarryBlend = 0;
    this.locoMode = 'WALKING'; // 'WALKING' | 'RUNNING' | 'TURNING'
    this.locoStridePhase = 0;
    this.locoArrivedTimer = 0;
    this._slipCooldown = 1.5;
    this._slipFootSide = null;
    this._slipFootTimer = 0;
    this._slipWorldDir = new THREE.Vector3();

    // Pre-allocated FK target maps for smooth hip/leg/arm coordination during balancing
    this._targetPos = {};
    this._targetQuat = {};
  }

  reset() {
    this.active = false;
    this.balanceTimer = 0;
    this.stableTimer = 0;
    this.urgency = 0;
    this.swingSide = null;
    this.stepTimer = 0;
    this.stepCount = 0;
    this.stepCooldown = 0;
    this.windmillPhase = 0;
    this.windmillAmp = 0;
    this.impactTimer = 0;
    this.impactSeverity = 0;
    this.impactHitPart = null;
    this.dodgeLevel = 0;
    this.duckLevel = 0;
    this.dodgeOffset.set(0, 0, 0);
    this._hasPrevThreat = false;
    this._dodgeCooldown = 0;
    this.locoActive = false;
    this.locoYawVel = 0;
    this.locoSpeed = 0;
    this.locoElapsed = 0;
    this.locoArrivedTimer = 0;
    this._slipFootSide = null;
    this._slipFootTimer = 0;
  }

  /**
   * Computes exact mass-weighted Center of Mass, CoM velocity, foot support center,
   * and Instantaneous Capture Point (ICP) across all 16 Rapier rigid bodies.
   */
  updateKinematics() {
    const parts = this.ragdoll.parts;
    let mx = 0, my = 0, mz = 0;
    let vx = 0, vy = 0, vz = 0;
    let totalM = 0;

    for (const part of Object.values(parts)) {
      const m = part.mass;
      const t = part.body.translation();
      const v = part.body.linvel();
      mx += t.x * m;
      my += t.y * m;
      mz += t.z * m;
      vx += v.x * m;
      vy += v.y * m;
      vz += v.z * m;
      totalM += m;
    }

    if (totalM > 0.01) {
      this.totalMass = totalM;
      const invM = 1.0 / totalM;
      this.comPos.set(mx * invM, my * invM, mz * invM);
      this.comVel.set(vx * invM, vy * invM, vz * invM);
    }

    const lf = parts.leftFoot.body.translation();
    const rf = parts.rightFoot.body.translation();
    this.supportPos.set((lf.x + rf.x) * 0.5, Math.min(lf.y, rf.y), (lf.z + rf.z) * 0.5);

    // Inverted pendulum natural frequency: omega0 = sqrt(g / h_com)
    const g = Math.abs(this.ragdoll.gravityY || -9.81);
    const hCom = Math.max(0.55, this.comPos.y);
    const omega0 = Math.sqrt(g / hCom);

    // Instantaneous Capture Point (Extrapolated CoM on the floor plane)
    this.icpPos.set(
      this.comPos.x + this.comVel.x / omega0,
      0,
      this.comPos.z + this.comVel.z / omega0
    );

    this.icpErr.set(this.icpPos.x - this.supportPos.x, 0, this.icpPos.z - this.supportPos.z);
    this.icpErrMag = Math.hypot(this.icpErr.x, this.icpErr.z);

    // Live trunk tilt angle from pelvis + chest average up vector
    const pRot = parts.pelvis.body.rotation();
    const cRot = parts.chest.body.rotation();
    _qPel.set(pRot.x, pRot.y, pRot.z, pRot.w);
    _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);
    _vAxis.copy(_vUp).applyQuaternion(_qPel);
    _vTmp1.copy(_vUp).applyQuaternion(_qChest);
    _vAxis.add(_vTmp1).normalize();
    this.trunkTilt = Math.acos(THREE.MathUtils.clamp(_vAxis.y, -1, 1));
  }

  /**
   * Engages active Euphoria balance/stagger mode on impact, shove, or loss of footing.
   */
  engageBalance(partName = 'chest', contactNorm = null, impactSpeed = 1.5) {
    this.updateKinematics();

    const parts = this.ragdoll.parts;
    const cRot = parts.chest.body.rotation();
    _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_qChest);
    const liveYaw = Math.atan2(_vFwd.x, _vFwd.z);

    if (!this.active) {
      this.active = true;
      this.balanceTimer = 0;
      this.stableTimer = 0;
      this.swingSide = null;
      this.stepTimer = 0;
      this.stepCount = 0;
      this.stepCooldown = 0;
      this.facingYaw = liveYaw;
      this.windmillPhase = Math.random() * Math.PI * 2;
    }

    const sev = THREE.MathUtils.clamp((impactSpeed - 0.3) / 4.2, 0.22, 1.0);
    this.impactSeverity = Math.max(this.impactSeverity, sev);
    this.impactTimer = Math.max(this.impactTimer, 0.55 + sev * 0.45);
    this.impactHitPart = partName;

    if (partName && partName.startsWith('left')) this.impactSideBias = 1;
    else if (partName && partName.startsWith('right')) this.impactSideBias = -1;
    else this.impactSideBias = Math.random() < 0.5 ? 1 : -1;

    if (contactNorm && Math.hypot(contactNorm.x, contactNorm.z) > 0.05) {
      this.impactWorldDir.set(contactNorm.x, 0, contactNorm.z).normalize();
    } else if (Math.hypot(this.comVel.x, this.comVel.z) > 0.15) {
      this.impactWorldDir.set(this.comVel.x, 0, this.comVel.z).normalize();
    } else {
      this.impactWorldDir.set(-Math.sin(liveYaw), 0, -Math.cos(liveYaw));
    }

    // Drop joint stiffness slightly so physical impulses move his limbs authentically
    this.ragdoll._setLowJointDampingForGuidedMotion(false);
    parts.leftFoot.collider.setFriction(0.95);
    parts.rightFoot.collider.setFriction(0.95);

    // Startled face reaction
    if (this.ragdoll.eyeState) {
      this.ragdoll.eyeState.impactHoldTimer = Math.max(this.ragdoll.eyeState.impactHoldTimer, 0.40 + sev * 0.30);
      this.ragdoll.eyeState.impactStrength = Math.max(this.ragdoll.eyeState.impactStrength, Math.max(0.55, sev));
    }
  }

  /**
   * Starts a dynamic Capture-Point recovery step with the chosen swing leg.
   */
  _startRecoveryStep(side) {
    const parts = this.ragdoll.parts;
    const swingFoot = side === 'left' ? parts.leftFoot : parts.rightFoot;
    const stanceFoot = side === 'left' ? parts.rightFoot : parts.leftFoot;
    const sfT = swingFoot.body.translation();
    const stT = stanceFoot.body.translation();

    this.swingSide = side;
    this.lastSwingSide = side;
    this.stepTimer = 0;
    this.stepCount += 1;

    // Step faster when falling faster so he can catch even hard hits!
    const speedUrgency = THREE.MathUtils.clamp(Math.hypot(this.comVel.x, this.comVel.z) / 3.6, 0, 1);
    this.stepDuration = THREE.MathUtils.lerp(0.30, 0.18, speedUrgency);

    this.stepStartPos.set(sfT.x, Math.max(0.04, sfT.y), sfT.z);
    this.stanceFootPos.set(stT.x, Math.max(0.04, stT.y), stT.z);

    // Target slightly past the live Capture Point so the foot actively arrests forward/sideways fall
    const sideOffset = side === 'left' ? 0.14 : -0.14;
    const rightX = Math.cos(this.facingYaw);
    const rightZ = -Math.sin(this.facingYaw);

    let tx = this.icpPos.x + this.comVel.x * 0.11 + rightX * sideOffset;
    let tz = this.icpPos.z + this.comVel.z * 0.11 + rightZ * sideOffset;

    // Clamp max realistic human lunge/stride reach (0.72 m from stance foot)
    const rdx = tx - stT.x;
    const rdz = tz - stT.z;
    const reach = Math.hypot(rdx, rdz);
    const maxReach = 0.72;
    if (reach > maxReach) {
      const s = maxReach / reach;
      tx = stT.x + rdx * s;
      tz = stT.z + rdz * s;
    }

    // Keep inside studio bounds
    tx = THREE.MathUtils.clamp(tx, -9.4, 9.4);
    tz = THREE.MathUtils.clamp(tz, -9.4, 9.4);

    this.stepTargetPos.set(tx, 0.055, tz);

    // Low friction on lifting swing foot, high grip on planted stance foot
    swingFoot.collider.setFriction(0.25);
    stanceFoot.collider.setFriction(1.10);
  }

  /**
   * Main 120 Hz Euphoria Balance & Stagger step.
   * Returns:
   *  - 'balancing' (still actively fighting to keep balance)
   *  - 'recovered' (regained stable upright stance!)
   *  - 'collapsed' (lost balance -> hand off to full ragdoll!)
   */
  stepBalancing(dt, threatPos = null) {
    this.updateKinematics();
    this.balanceTimer += dt;
    if (this.stepCooldown > 0) this.stepCooldown = Math.max(0, this.stepCooldown - dt);
    if (this.impactTimer > 0) {
      this.impactTimer = Math.max(0, this.impactTimer - dt);
    } else {
      this.impactSeverity *= Math.exp(-5.0 * dt);
    }

    const parts = this.ragdoll.parts;
    const pelT = parts.pelvis.body.translation();
    const pelV = parts.pelvis.body.linvel();
    const chestT = parts.chest.body.translation();
    const lfT = parts.leftFoot.body.translation();
    const rfT = parts.rightFoot.body.translation();
    const comSpeedXZ = Math.hypot(this.comVel.x, this.comVel.z);
    const groundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(pelT.x, pelT.z) : 0;
    const lfGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(lfT.x, lfT.z) : 0;
    const rfGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(rfT.x, rfT.z) : 0;
    const minFootRelY = Math.min(lfT.y - lfGroundY, rfT.y - rfGroundY);
    const grounded = minFootRelY < 0.16;

    // 1. Check for genuine physical collapse (realistic human balance cone vs 200 kg wrecking ball)
    const restPelY = groundY + parts.pelvis.restBodyPos.y;
    const tooLow = pelT.y < Math.max(groundY + 0.54, restPelY - 0.28);
    const tooTilted = this.trunkTilt > 0.88; // ~50 degrees
    const tooFast = comSpeedXZ > 4.2 || Math.hypot(pelV.x, pelV.y, pelV.z) > 4.9;
    const exhaustedSteps = this.stepCount >= 5 && this.icpErrMag > 0.30 && this.balanceTimer > 1.5;

    if (!this.ragdoll.isGrabbed && (tooLow || tooTilted || tooFast || exhaustedSteps)) {
      this.active = false;
      return 'collapsed';
    }

    // 2. Smoothly turn facing yaw slightly toward momentum or threat while staggering
    if (comSpeedXZ > 0.45 && this.impactTimer < 0.25) {
      // Gently align yaw toward motion only partially so backward/sideways stumbles stay authentic!
      const cRot = parts.chest.body.rotation();
      _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);
      _vFwd.set(0, 0, 1).applyQuaternion(_qChest);
      const liveYaw = Math.atan2(_vFwd.x, _vFwd.z);
      let dy = liveYaw - this.facingYaw;
      while (dy > Math.PI) dy -= Math.PI * 2;
      while (dy < -Math.PI) dy += Math.PI * 2;
      this.facingYaw += dy * (1.0 - Math.exp(-4.5 * dt));
    }

    // Compute live urgency (0 = calm upright, 1 = desperately fighting a fall)
    const targetUrg = THREE.MathUtils.clamp(
      Math.max(
        (this.icpErrMag - 0.08) / 0.42,
        (this.trunkTilt - 0.10) / 0.65,
        (comSpeedXZ - 0.25) / 2.6,
        this.impactSeverity * (this.impactTimer > 0 ? 0.85 : 0)
      ),
      0,
      1
    );
    this.urgency += (targetUrg - this.urgency) * (1.0 - Math.exp(-10.0 * dt));

    // 3. Dynamic Capture-Point Recovery Stepping decision
    if (this.swingSide === null) {
      const needStep = grounded && this.stepCooldown <= 0 && (this.icpErrMag > 0.145 || comSpeedXZ > 0.42);
      if (needStep) {
        // Choose leg aligned with fall direction (or alternate if already stepping)
        let nextSide = this.lastSwingSide === 'left' ? 'right' : 'left';
        if (this.stepCount === 0) {
          const rightX = Math.cos(this.facingYaw);
          const rightZ = -Math.sin(this.facingYaw);
          const sideDot = this.icpErr.x * rightX + this.icpErr.z * rightZ;
          nextSide = sideDot >= 0 ? 'left' : 'right';
        }
        this._startRecoveryStep(nextSide);
      }
    } else {
      this.stepTimer += dt;
      // Continuously refine step target slightly toward live ICP during first 60% of swing!
      const u = THREE.MathUtils.clamp(this.stepTimer / this.stepDuration, 0, 1);
      if (u < 0.62) {
        const sideOffset = this.swingSide === 'left' ? 0.13 : -0.13;
        const rightX = Math.cos(this.facingYaw);
        const rightZ = -Math.sin(this.facingYaw);
        const desiredX = THREE.MathUtils.clamp(this.icpPos.x + this.comVel.x * 0.06 + rightX * sideOffset, -9.4, 9.4);
        const desiredZ = THREE.MathUtils.clamp(this.icpPos.z + this.comVel.z * 0.06 + rightZ * sideOffset, -9.4, 9.4);
        const rdx = desiredX - this.stanceFootPos.x;
        const rdz = desiredZ - this.stanceFootPos.z;
        const reach = Math.hypot(rdx, rdz);
        const clampS = reach > 0.64 ? 0.64 / reach : 1.0;
        const clampedX = this.stanceFootPos.x + rdx * clampS;
        const clampedZ = this.stanceFootPos.z + rdz * clampS;
        const blend = 1.0 - Math.exp(-12.0 * dt);
        this.stepTargetPos.x += (clampedX - this.stepTargetPos.x) * blend;
        this.stepTargetPos.z += (clampedZ - this.stepTargetPos.z) * blend;
      }

      const swingFoot = this.swingSide === 'left' ? parts.leftFoot : parts.rightFoot;
      const swingPos = swingFoot.body.translation();
      const swingGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(swingPos.x, swingPos.z) : 0;
      if (u >= 1.0 || (u > 0.68 && (swingPos.y - swingGroundY) < 0.085)) {
        // Plant foot firmly!
        swingFoot.collider.setFriction(1.05);
        this.swingSide = null;
        this.stepCooldown = 0.04;
      }
    }

    // 4. Express ICP error in character's local heading frame (+Z forward, +X left)
    const cosY = Math.cos(-this.facingYaw);
    const sinY = Math.sin(-this.facingYaw);
    const icpLocX = this.icpErr.x * cosY + this.icpErr.z * sinY;
    const icpLocZ = -this.icpErr.x * sinY + this.icpErr.z * cosY;

    // Express impact push direction in local frame
    const impLocX = this.impactWorldDir.x * cosY + this.impactWorldDir.z * sinY;
    const impLocZ = -this.impactWorldDir.x * sinY + this.impactWorldDir.z * cosY;
    const impDecay = THREE.MathUtils.clamp(this.impactTimer / 0.55, 0, 1) * this.impactSeverity;

    // 5. Trunk Counter-Lean, Hip-Strategy Crouch & Vestibular Head Stabilization
    const crouchDrop = THREE.MathUtils.clamp(0.05 + this.urgency * 0.11 + impDecay * 0.06, 0.04, 0.19);
    const targetPelY = restPelY - crouchDrop;

    // Lean slightly opposite to ICP error to pull CoM back over support, plus impact recoil!
    const counterPitch = THREE.MathUtils.clamp(-icpLocZ * 0.42 - impLocZ * 0.28 * impDecay, -0.34, 0.34);
    const counterRoll = THREE.MathUtils.clamp(icpLocX * 0.38 + impLocX * 0.24 * impDecay, -0.32, 0.32);
    const twistYaw = this.impactSideBias * 0.26 * impDecay;

    _qYaw.setFromAxisAngle(_vY, this.facingYaw);

    // Pelvis upright + counter-lean torque
    _eTmp.set(counterPitch * 0.45, twistYaw * 0.25, counterRoll * 0.45, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.pelvis, _qTarget, 115, 11.5, dt);

    // Abdomen & Chest active hip-strategy counter-torque
    _eTmp.set(counterPitch * 0.78, twistYaw * 0.55, counterRoll * 0.72, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.abdomen, _qTarget, 85, 8.5, dt);

    _eTmp.set(counterPitch * 1.05, twistYaw * 0.85, counterRoll * 0.95, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.chest, _qTarget, 110, 11.0, dt);

    // Vestibular Head Leveling (eyes stay locked toward horizon / oncoming pendulum!)
    let headYawOff = -twistYaw * 0.45;
    if (threatPos) {
      const tdx = threatPos.x - chestT.x;
      const tdz = threatPos.z - chestT.z;
      if (Math.hypot(tdx, tdz) > 0.35) {
        let dHead = Math.atan2(tdx, tdz) - this.facingYaw;
        while (dHead > Math.PI) dHead -= Math.PI * 2;
        while (dHead < -Math.PI) dHead += Math.PI * 2;
        headYawOff = THREE.MathUtils.clamp(dHead, -0.75, 0.75);
      }
    }
    _eTmp.set(0.08 + impDecay * 0.14, headYawOff, -counterRoll * 0.35, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.head, _qTarget, 22, 2.6, dt);

    // 6. Grounded Weight Support & Ankle/Hip CoM Braking (ONLY when at least one foot touches the floor!)
    if (grounded && !this.ragdoll.isGrabbed) {
      const gMag = Math.abs(this.ragdoll.gravityY || -9.81);
      // Human-scaled knee-extension spring (overpowered naturally by heavy strikes)
      const pelErrY = targetPelY - pelT.y;
      const vertSupport = THREE.MathUtils.clamp(
        this.totalMass * gMag * 0.78 + pelErrY * 480.0 - pelV.y * 78.0,
        0,
        this.totalMass * gMag * 1.45
      );
      parts.pelvis.body.applyImpulse({ x: 0, y: vertSupport * 0.62 * dt, z: 0 }, true);
      parts.chest.body.applyImpulse({ x: 0, y: vertSupport * 0.38 * dt, z: 0 }, true);

      // Horizontal stance-leg pushback toward support polygon (realistic shoe/barefoot traction)
      const brakeKp = this.swingSide ? 95.0 : 155.0;
      const brakeKd = this.swingSide ? 28.0 : 42.0;
      let bfx = -this.icpErr.x * brakeKp - this.comVel.x * brakeKd;
      let bfz = -this.icpErr.z * brakeKp - this.comVel.z * brakeKd;
      const maxHorizF = this.totalMass * 3.8;
      const bfMag = Math.hypot(bfx, bfz);
      if (bfMag > maxHorizF) {
        const s = maxHorizF / bfMag;
        bfx *= s;
        bfz *= s;
      }
      parts.pelvis.body.applyImpulse({ x: bfx * dt, y: 0, z: bfz * dt }, true);
    }

    // 7. Drive Swing Leg (toward Capture Point!) and Stance Leg (firm ground brace)
    this._driveLegBalance(dt, 'left', crouchDrop);
    this._driveLegBalance(dt, 'right', crouchDrop);

    // 8. Counter-Balance Arm Windmilling + Hit-Zone Reflex Guarding
    this.windmillPhase += dt * (8.5 + 8.0 * this.urgency);
    const tgtWmAmp = THREE.MathUtils.clamp(this.urgency * 1.15 + this.trunkTilt * 0.9, 0.15, 1.0);
    this.windmillAmp += (tgtWmAmp - this.windmillAmp) * (1.0 - Math.exp(-9.0 * dt));
    this._driveArmWindmill(dt, 'left', impDecay);
    this._driveArmWindmill(dt, 'right', impDecay);

    // 9. Check if he has cleanly recovered upright balance!
    const isCalm =
      grounded &&
      this.swingSide === null &&
      this.icpErrMag < 0.14 &&
      comSpeedXZ < 0.34 &&
      this.trunkTilt < 0.25 &&
      pelT.y > restPelY - 0.16 &&
      this.impactTimer <= 0.05 &&
      !this.ragdoll.isGrabbed;

    if (isCalm) {
      this.stableTimer += dt;
      if (this.stableTimer >= 0.38) {
        this.active = false;
        return 'recovered';
      }
    } else {
      this.stableTimer = Math.max(0, this.stableTimer - dt * 2.2);
    }

    return 'balancing';
  }

  _driveLegBalance(dt, side, crouchDrop) {
    const parts = this.ragdoll.parts;
    const thigh = parts[`${side}Thigh`];
    const shin = parts[`${side}Shin`];
    const foot = parts[`${side}Foot`];
    const isSwing = this.swingSide === side;

    _qYaw.setFromAxisAngle(_vY, this.facingYaw);

    if (isSwing) {
      const u = THREE.MathUtils.clamp(this.stepTimer / Math.max(0.08, this.stepDuration), 0, 1);
      // Quintic horizontal progress + smooth parabolic vertical foot lift
      const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
      const liftArc = Math.sin(u * Math.PI);
      const peakLift = 0.13 + 0.09 * this.urgency;

      const tgtX = THREE.MathUtils.lerp(this.stepStartPos.x, this.stepTargetPos.x, s);
      const tgtZ = THREE.MathUtils.lerp(this.stepStartPos.z, this.stepTargetPos.z, s);
      const footGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(tgtX, tgtZ) : 0;
      const tgtY = footGroundY + 0.045 + liftArc * peakLift;

      // Direct physical foot trajectory PD impulse toward Capture-Point landing spot
      const ft = foot.body.translation();
      const fv = foot.body.linvel();
      const kpF = foot.mass * 240.0;
      const kdF = foot.mass * 24.0;
      let fx = (tgtX - ft.x) * kpF - fv.x * kdF;
      let fy = (tgtY - ft.y) * kpF * 1.25 - fv.y * kdF + foot.mass * Math.abs(this.ragdoll.gravityY || -9.81);
      let fz = (tgtZ - ft.z) * kpF - fv.z * kdF;
      const maxF = foot.mass * 95.0;
      const fMag = Math.hypot(fx, fy, fz);
      if (fMag > maxF) {
        const sc = maxF / fMag;
        fx *= sc; fy *= sc; fz *= sc;
      }
      foot.body.applyImpulse({ x: fx * dt, y: fy * dt, z: fz * dt }, true);

      // Compute local direction from pelvis to step target to orient thigh & knee cleanly
      const pelT = parts.pelvis.body.translation();
      const dx = this.stepTargetPos.x - pelT.x;
      const dz = this.stepTargetPos.z - pelT.z;
      const cosY = Math.cos(-this.facingYaw);
      const sinY = Math.sin(-this.facingYaw);
      const locX = dx * cosY + dz * sinY;
      const locZ = -dx * sinY + dz * cosY;

      // AngX < 0 swings thigh forward (+Z), AngZ abducts sideways
      const hipPitch = THREE.MathUtils.clamp(-locZ * 1.15 - liftArc * 0.45, -1.15, 0.35);
      const hipRoll = THREE.MathUtils.clamp(locX * 0.85, -0.45, 0.45);
      const kneeBend = 0.15 + liftArc * (0.85 + 0.30 * this.urgency);

      _eTmp.set(hipPitch, 0, hipRoll, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(thigh, _qTarget, 44, 4.6, dt);

      _qLocal.setFromAxisAngle(_vX, kneeBend);
      _qTarget.multiply(_qLocal).normalize();
      this.ragdoll._applyUprightTorque(shin, _qTarget, 26, 2.8, dt);

      // Keep swing foot roughly level for clean landing
      _eTmp.set(-0.08 * liftArc, 0, 0, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(foot, _qTarget, 6.5, 0.9, dt);
    } else {
      // Stance leg: bent athletic knee brace + planted flat foot
      const kneeFlex = 0.16 + crouchDrop * 2.6;
      const sideSign = side === 'left' ? 1 : -1;
      const wideStanceRoll = sideSign * (0.08 + 0.08 * this.urgency);

      _eTmp.set(-kneeFlex * 0.48, 0, wideStanceRoll, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(thigh, _qTarget, 52, 5.5, dt);

      _qLocal.setFromAxisAngle(_vX, kneeFlex);
      _qTarget.multiply(_qLocal).normalize();
      this.ragdoll._applyUprightTorque(shin, _qTarget, 34, 3.8, dt);

      // Level flat foot gripping the floor
      _eTmp.set(0, 0, 0, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(foot, _qTarget, 8.5, 1.1, dt);
    }
  }

  _driveArmWindmill(dt, side, impDecay) {
    const parts = this.ragdoll.parts;
    const upper = parts[`${side}UpperArm`];
    const fore = parts[`${side}ForeArm`];
    const hand = parts[`${side}Hand`];
    const sideSign = side === 'left' ? 1 : -1;

    const cRot = parts.chest.body.rotation();
    _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);

    const amp = this.windmillAmp;
    const phase = this.windmillPhase + (side === 'left' ? 0 : Math.PI * 0.85);
    const s = Math.sin(phase);
    const c = Math.cos(phase);

    // If this arm's side was just struck, briefly guard/clutch toward the torso before flinging out!
    const struckThisSide =
      impDecay > 0.2 &&
      this.impactHitPart &&
      (this.impactHitPart.startsWith(side) || this.impactHitPart === 'chest' || this.impactHitPart === 'head');
    const guardBlend = struckThisSide ? impDecay * 0.72 : 0;

    // Outward abduction (+Z for left, -Z for right) + dynamic circular windmill sweep
    const baseDrop = this.ragdoll._standArmDrop || 1.28;
    const abduct = -sideSign * (baseDrop - (0.72 + 0.36 * s) * amp * (1.0 - guardBlend * 0.65));
    const swingFwd = (0.35 + 0.55 * c) * amp * (1.0 - guardBlend * 0.4) + guardBlend * 0.55;
    const yawSweep = sideSign * ((-0.32 + 0.42 * s) * amp - guardBlend * 0.65);

    _eTmp.set(swingFwd, yawSweep, abduct, 'YXZ');
    _qTarget.copy(_qChest).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(upper, _qTarget, 18.0, 2.2, dt);

    // Bent forearm (tighter when guarding/clutching, wider when windmilling)
    const elbowBend = THREE.MathUtils.lerp(0.32 + 0.24 * amp, 1.15, guardBlend);
    const elbowAxis = sideSign > 0 ? _vTmp1.set(0, -1, 0) : _vY;
    _qLocal.setFromAxisAngle(elbowAxis, elbowBend);
    _qTarget.multiply(_qLocal).normalize();
    this.ragdoll._applyUprightTorque(fore, _qTarget, 11.0, 1.5, dt);

    // Softly stabilized hand (explicit-Euler safe via _applyUprightTorque)
    this.ragdoll._applyUprightTorque(hand, _qTarget, 1.6, 0.35, dt);
  }

  /**
   * Predictive Reactive Dodging & Ducking AI:
   * Tracks the oncoming pendulum ball's 3D velocity vector, computes Closest Point of Approach (CPA)
   * over the next 0.62 s, and triggers an instinctive duck + lateral sidestep away from the swing plane!
   */
  updateReactiveDodge(dt, threatPos) {
    if (this._dodgeCooldown > 0) this._dodgeCooldown = Math.max(0, this._dodgeCooldown - dt);

    let tgtDodge = 0;
    let tgtDuck = 0;

    if (threatPos && dt > 1e-4) {
      if (this._hasPrevThreat) {
        const invDt = 1.0 / dt;
        const vx = (threatPos.x - this._prevThreatPos.x) * invDt;
        const vy = (threatPos.y - this._prevThreatPos.y) * invDt;
        const vz = (threatPos.z - this._prevThreatPos.z) * invDt;
        // Exponentially smooth velocity to avoid jitter
        const alpha = 1.0 - Math.exp(-24.0 * dt);
        this._threatVel.x += (vx - this._threatVel.x) * alpha;
        this._threatVel.y += (vy - this._threatVel.y) * alpha;
        this._threatVel.z += (vz - this._threatVel.z) * alpha;
      } else {
        this._threatVel.set(0, 0, 0);
        this._hasPrevThreat = true;
      }
      this._prevThreatPos.copy(threatPos);

      const parts = this.ragdoll.parts;
      const chestT = parts.chest.body.translation();
      const pelT = parts.pelvis.body.translation();

      const rx = chestT.x - threatPos.x;
      const ry = chestT.y - threatPos.y;
      const rz = chestT.z - threatPos.z;
      const dist = Math.hypot(rx, ry, rz);

      const tvx = this._threatVel.x;
      const tvy = this._threatVel.y;
      const tvz = this._threatVel.z;
      const spdSq = tvx * tvx + tvy * tvy + tvz * tvz;
      const spd = Math.sqrt(spdSq);

      if (spd > 1.15 && dist < 4.6) {
        // Time to Closest Point of Approach (CPA)
        const tCpa = THREE.MathUtils.clamp((rx * tvx + ry * tvy + rz * tvz) / spdSq, 0, 0.72);
        if (tCpa > 0.01 && tCpa < 0.64) {
          const cpaX = threatPos.x + tvx * tCpa;
          const cpaY = threatPos.y + tvy * tCpa;
          const cpaZ = threatPos.z + tvz * tCpa;
          const missDist = Math.hypot(chestT.x - cpaX, (chestT.y - cpaY) * 0.7, chestT.z - cpaZ);

          if (missDist < 1.38) {
            const urgencyTime = THREE.MathUtils.clamp((0.64 - tCpa) / 0.44, 0.15, 1.0);
            const urgencyMiss = THREE.MathUtils.clamp((1.38 - missDist) / 0.95, 0.20, 1.0);
            tgtDodge = THREE.MathUtils.clamp(urgencyTime * urgencyMiss * 1.15, 0, 1);

            // Duck sharply if ball is coming at torso/head height
            if (cpaY > pelT.y - 0.05) {
              tgtDuck = THREE.MathUtils.clamp(tgtDodge * 1.12, 0, 1);
            } else {
              tgtDuck = tgtDodge * 0.38;
            }

            // Pick lateral escape side perpendicular to horizontal swing vector (away from CPA offset)
            if (this.dodgeLevel < 0.18 && this._dodgeCooldown <= 0) {
              const hSpd = Math.hypot(tvx, tvz);
              if (hSpd > 0.25) {
                const fwdX = tvx / hSpd;
                const fwdZ = tvz / hSpd;
                // Left perpendicular to ball travel: (-fwdZ, fwdX)
                const latDot = (chestT.x - cpaX) * (-fwdZ) + (chestT.z - cpaZ) * fwdX;
                const rawSide = Math.abs(latDot) > 0.06 ? Math.sign(latDot) : (Math.random() < 0.5 ? 1 : -1);
                // Convert world escape direction into character's local left/right (+1 left, -1 right)
                const escWorldX = -fwdZ * rawSide;
                const escWorldZ = fwdX * rawSide;
                const charLeftX = Math.cos(this.ragdoll.standYaw);
                const charLeftZ = -Math.sin(this.ragdoll.standYaw);
                this.dodgeSide = (escWorldX * charLeftX + escWorldZ * charLeftZ) >= 0 ? 1 : -1;
                this._dodgeCooldown = 0.65;
              }
            }
          }
        }
      }
    } else {
      this._hasPrevThreat = false;
    }

    const dRate = tgtDodge > this.dodgeLevel ? 14.5 : 3.8;
    const uRate = tgtDuck > this.duckLevel ? 15.5 : 3.5;
    this.dodgeLevel += (tgtDodge - this.dodgeLevel) * (1.0 - Math.exp(-dRate * dt));
    this.duckLevel += (tgtDuck - this.duckLevel) * (1.0 - Math.exp(-uRate * dt));
  }

  /**
   * Superimposes live reactive ducking + lateral sidestep lunge onto the standing target pose,
   * followed by exact FK anchor alignment & floor contact clamping.
   */
  applyDodgeOverlay(pos, quat, dt) {
    const dl = this.dodgeLevel;
    const dk = this.duckLevel;
    if (dl <= 0.01 && dk <= 0.01) return;

    const rag = this.ragdoll;
    const side = this.dodgeSide; // +1 local left, -1 local right

    // 1. Lateral lunge displacement + deep ducking crouch drop
    const latShift = side * dl * 0.34;
    const crouchDrop = dk * 0.26 + dl * 0.06;

    const charLeftX = Math.cos(rag.standYaw);
    const charLeftZ = -Math.sin(rag.standYaw);
    pos.pelvis.x += charLeftX * latShift;
    pos.pelvis.z += charLeftZ * latShift;
    pos.pelvis.y -= crouchDrop;

    const mulLocal = (partName, ex, ey, ez) => {
      _eTmp.set(ex, ey, ez, 'YXZ');
      _qLocal.setFromEuler(_eTmp);
      quat[partName].multiply(_qLocal).normalize();
    };

    // 2. Lean torso away from ball & tuck forward under the swing path!
    const fwdTuck = dk * 0.42;
    const latLean = -side * dl * 0.28;
    const shoulderTurn = side * dl * 0.32;

    mulLocal('pelvis', fwdTuck * 0.35, shoulderTurn * 0.25, latLean * 0.35);
    mulLocal('abdomen', fwdTuck * 0.55, shoulderTurn * 0.45, latLean * 0.50);
    mulLocal('chest', fwdTuck * 0.65, shoulderTurn * 0.65, latLean * 0.55);
    // Tuck chin & glance up at the incoming ball
    mulLocal('head', -fwdTuck * 0.35 + dk * 0.16, -shoulderTurn * 0.55, -latLean * 0.45);

    // 3. Protective arms up guarding face/head while ducking (respecting paint-tin carry on right arm)
    const rFree = 1.0 - (rag._carryBlend || 0) * 0.72;
    const guardL = Math.max(dk * 0.95, dl * (side < 0 ? 0.95 : 0.55));
    const guardR = Math.max(dk * 0.95, dl * (side > 0 ? 0.95 : 0.55)) * rFree;

    mulLocal('leftUpperArm', -guardL * 0.35, -guardL * 0.75, guardL * 0.68);
    mulLocal('leftForeArm', 0, -guardL * 0.92, 0);

    mulLocal('rightUpperArm', -guardR * 0.35, guardR * 0.75, -guardR * 0.68);
    mulLocal('rightForeArm', 0, guardR * 0.92, 0);

    // 4. Deep athletic knee flex & widened dodge lunge stance
    const kneeFlex = crouchDrop * 3.45;
    const lSpread = 0.14 * dl + (side > 0 ? 0.20 * dl : 0.04 * dl);
    const rSpread = 0.14 * dl + (side < 0 ? 0.20 * dl : 0.04 * dl);

    mulLocal('leftThigh', -kneeFlex * 0.55, 0, lSpread);
    mulLocal('leftShin', kneeFlex, 0, 0);
    mulLocal('leftFoot', -kneeFlex * 0.45, 0, -lSpread * 0.5);

    mulLocal('rightThigh', -kneeFlex * 0.55, 0, -rSpread);
    mulLocal('rightShin', kneeFlex, 0, 0);
    mulLocal('rightFoot', -kneeFlex * 0.45, 0, rSpread * 0.5);

    // 5. Recompute exact FK across all 15 joints so every joint anchor aligns cleanly
    for (let i = 0; i < rag._fkEdges.length; i++) {
      const edge = rag._fkEdges[i];
      _vTmp1.copy(edge.a1).applyQuaternion(quat[edge.parent]);
      _vTmp2.copy(edge.a2).applyQuaternion(quat[edge.child]);
      pos[edge.child].copy(pos[edge.parent]).add(_vTmp1).sub(_vTmp2);
    }

    // 6. Keep lowest foot firmly planted on floor/stage y = groundY + 0.005 m
    const dodgeGroundY = rag._getGroundY ? rag._getGroundY(pos.pelvis.x, pos.pelvis.z) : 0;
    const lFootBottom = pos.leftFoot.y - rag.parts.leftFoot.standHalfExtentY;
    const rFootBottom = pos.rightFoot.y - rag.parts.rightFoot.standHalfExtentY;
    const lift = (dodgeGroundY + 0.005) - Math.min(lFootBottom, rFootBottom);
    const names = Object.keys(pos);
    for (let i = 0; i < names.length; i++) {
      pos[names[i]].y += lift;
    }
  }

  // =========================================================================
  // PURE PROCEDURAL PHYSICS BIPEDAL WALK & RUN (SIMBICON + CAPTURE-POINT)
  // =========================================================================

  /**
   * Initializes pure procedural physics locomotion directly from the ragdoll's
   * live physical pose (zero kinematic snapping).
   */
  startLocomotion(targetPos, targetYaw, preferRun = false) {
    this.updateKinematics();
    const parts = this.ragdoll.parts;
    const cRot = parts.chest.body.rotation();
    _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_qChest);

    this.locoActive = true;
    this.locoYaw = Math.atan2(_vFwd.x, _vFwd.z);
    this.locoYawVel = 0;
    this.locoSpeed = Math.hypot(this.comVel.x, this.comVel.z);
    this.locoElapsed = 0;
    this.locoArrivedTimer = 0;
    this.locoMode = preferRun ? 'RUNNING' : 'WALKING';

    // Pick initial swing foot (whichever foot is slightly behind relative to heading)
    const lfT = parts.leftFoot.body.translation();
    const rfT = parts.rightFoot.body.translation();
    const fwdX = Math.sin(this.locoYaw);
    const fwdZ = Math.cos(this.locoYaw);
    const lDot = (lfT.x - this.comPos.x) * fwdX + (lfT.z - this.comPos.z) * fwdZ;
    const rDot = (rfT.x - this.comPos.x) * fwdX + (rfT.z - this.comPos.z) * fwdZ;
    this.locoSwingSide = lDot <= rDot ? 'left' : 'right';
    this._initLocoStep(this.locoSwingSide, targetPos, 0, 0, preferRun);
  }

  _initLocoStep(side, steerPos, desVx, desVz, isRunning) {
    const parts = this.ragdoll.parts;
    const swingFoot = side === 'left' ? parts.leftFoot : parts.rightFoot;
    const stanceFoot = side === 'left' ? parts.rightFoot : parts.leftFoot;
    const sfT = swingFoot.body.translation();
    const stT = stanceFoot.body.translation();

    this.locoSwingSide = side;
    this.locoStepTimer = 0;

    const desSpd = Math.hypot(desVx, desVz);
    const runFrac = THREE.MathUtils.clamp((desSpd - 1.15) / 1.55, 0, 1);
    // Natural human stride cadence: ~0.48s per walk step, ~0.33s per full running stride
    this.locoStepDur = THREE.MathUtils.lerp(0.49, 0.33, runFrac);
    if (desSpd < 0.25) this.locoStepDur = 0.38; // clean in-place pivot step

    this.locoStepStart.set(sfT.x, Math.max(0.04, sfT.y), sfT.z);
    this.locoStancePos.set(stT.x, Math.max(0.04, stT.y), stT.z);

    this._updateLocoStepTarget(desVx, desVz, 0.0, isRunning);

    swingFoot.collider.setFriction(0.18);
    if (this._slipFootSide !== (side === 'left' ? 'right' : 'left') || this._slipFootTimer <= 0) {
      stanceFoot.collider.setFriction(1.12);
    }
  }

  _updateLocoStepTarget(desVx, desVz, uProgress, isRunning) {
    const parts = this.ragdoll.parts;
    const stanceFoot = this.locoSwingSide === 'left' ? parts.rightFoot : parts.leftFoot;
    const stT = stanceFoot.body.translation();
    const pelT = parts.pelvis.body.translation();
    const sideSign = this.locoSwingSide === 'left' ? 1 : -1;

    // Lateral hip spacing perpendicular to character heading (+X local = left)
    const leftX = Math.cos(this.locoYaw);
    const leftZ = -Math.sin(this.locoYaw);
    const hipLat = sideSign * (isRunning ? 0.11 : 0.13);

    const desSpd = Math.hypot(desVx, desVz);
    const runFrac = THREE.MathUtils.clamp((desSpd - 1.15) / 1.50, 0, 1);

    // Full adult human stride placement ahead of the moving pelvis:
    // Walk reaches ~0.40 m ahead of pelvis (~0.76 m foot-to-foot stride);
    // Run reaches ~0.58 m ahead of pelvis (~1.05 m foot-to-foot stride)!
    let dirX = Math.sin(this.locoYaw);
    let dirZ = Math.cos(this.locoYaw);
    if (desSpd > 0.18) {
      dirX = desVx / desSpd;
      dirZ = desVz / desSpd;
    }
    const moveScale = THREE.MathUtils.clamp(desSpd / 1.15, 0, 1);
    const strideAhead = moveScale * THREE.MathUtils.lerp(0.42, 0.62, runFrac);
    const velFeedback = 0.14;

    let tx =
      pelT.x +
      dirX * strideAhead +
      (this.comVel.x - desVx) * velFeedback +
      leftX * hipLat;
    let tz =
      pelT.z +
      dirZ * strideAhead +
      (this.comVel.z - desVz) * velFeedback +
      leftZ * hipLat;

    // Ensure full foot-to-foot stride reach (up to 0.86 m walking, 1.16 m running)
    const maxReach = THREE.MathUtils.lerp(0.86, 1.16, runFrac);
    const rdx = tx - stT.x;
    const rdz = tz - stT.z;
    const reach = Math.hypot(rdx, rdz);
    if (reach > maxReach) {
      const s = maxReach / reach;
      tx = stT.x + rdx * s;
      tz = stT.z + rdz * s;
    }

    // Keep landing foot outside any table/gantry obstacle
    const obsList = this.ragdoll._navObstacles;
    if (obsList && obsList.length > 0) {
      for (let i = 0; i < obsList.length; i++) {
        const obs = obsList[i];
        const ox = tx - obs.x;
        const oz = tz - obs.z;
        const od = Math.hypot(ox, oz);
        const minR = obs.radius + 0.08;
        if (od < minR) {
          const nx = od > 0.001 ? ox / od : 1;
          const nz = od > 0.001 ? oz / od : 0;
          tx = obs.x + nx * minR;
          tz = obs.z + nz * minR;
        }
      }
    }

    tx = THREE.MathUtils.clamp(tx, -9.6, 9.6);
    tz = THREE.MathUtils.clamp(tz, -9.6, 9.6);

    if (uProgress <= 0.001) {
      this.locoStepTarget.set(tx, 0.052, tz);
    } else {
      const blend = 1.0 - Math.exp(-14.0 * 0.00833);
      this.locoStepTarget.x += (tx - this.locoStepTarget.x) * blend;
      this.locoStepTarget.z += (tz - this.locoStepTarget.z) * blend;
    }
  }

  /**
   * Executes one 120 Hz step of Pure Procedural Physics Bipedal Locomotion (walk, run, turn,
   * banking, heavy-tin counterbalance, and wet-paint slipping!).
   * Returns: 'walking' | 'arrived' | 'slipped' | 'stumbled' | 'collapsed'
   */
  stepLocomotion(dt, targetPos, targetYaw, obstacles = [], preferRun = false, threatPos = null) {
    this.updateKinematics();
    this.locoElapsed += dt;
    if (this._slipCooldown > 0) this._slipCooldown = Math.max(0, this._slipCooldown - dt);
    if (this._slipFootTimer > 0) {
      this._slipFootTimer = Math.max(0, this._slipFootTimer - dt);
      if (this._slipFootTimer <= 0 && this._slipFootSide) {
        this.ragdoll.parts[`${this._slipFootSide}Foot`].collider.setFriction(1.0);
        this._slipFootSide = null;
      }
    }

    const parts = this.ragdoll.parts;
    const pelT = parts.pelvis.body.translation();
    const pelV = parts.pelvis.body.linvel();
    const lfT = parts.leftFoot.body.translation();
    const rfT = parts.rightFoot.body.translation();
    const locoGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(pelT.x, pelT.z) : 0;
    const lfGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(lfT.x, lfT.z) : 0;
    const rfGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(rfT.x, rfT.z) : 0;
    const restPelY = locoGroundY + parts.pelvis.restBodyPos.y;
    const minFootRelY = Math.min(lfT.y - lfGroundY, rfT.y - rfGroundY);
    const grounded = minFootRelY < 0.20;

    // 1. Check live physical stability: genuine collapse or mid-stride stumble!
    if (this.locoElapsed > 0.35 && !this.ragdoll.isGrabbed) {
      if (pelT.y < Math.max(locoGroundY + 0.50, restPelY - 0.34) || this.trunkTilt > 0.96) {
        this.locoActive = false;
        return 'collapsed';
      }
      if (this.trunkTilt > 0.62 || (grounded && this.icpErrMag > 0.72)) {
        this.locoActive = false;
        return 'stumbled';
      }
    }

    const wrapAngle = (a) => {
      let r = a;
      while (r > Math.PI) r -= Math.PI * 2;
      while (r < -Math.PI) r += Math.PI * 2;
      return r;
    };

    // 2. Obstacle-aware navigation steering from live physical pelvis position
    const toX = targetPos.x - pelT.x;
    const toZ = targetPos.z - pelT.z;
    const dist = Math.hypot(toX, toZ);

    let steerX = targetPos.x;
    let steerZ = targetPos.z;
    if (dist > 0.28 && obstacles && obstacles.length > 0) {
      const dirX = toX / dist;
      const dirZ = toZ / dist;
      let bestT = dist;
      let blockingObs = null;
      for (let i = 0; i < obstacles.length; i++) {
        const obs = obstacles[i];
        const relX = obs.x - pelT.x;
        const relZ = obs.z - pelT.z;
        const proj = relX * dirX + relZ * dirZ;
        if (proj <= -0.25 || proj >= dist) continue;
        const cp = Math.max(0, Math.min(dist, proj));
        const perpDist = Math.hypot(obs.x - (pelT.x + dirX * cp), obs.z - (pelT.z + dirZ * cp));
        if (perpDist < obs.radius + 0.22 && proj < bestT) {
          bestT = proj;
          blockingObs = obs;
        }
      }
      if (blockingObs) {
        const perpX = -dirZ;
        const perpZ = dirX;
        const detourR = blockingObs.radius + 0.50;
        const cAX = blockingObs.x + perpX * detourR;
        const cAZ = blockingObs.z + perpZ * detourR;
        const cBX = blockingObs.x - perpX * detourR;
        const cBZ = blockingObs.z - perpZ * detourR;
        const dA = Math.hypot(cAX - pelT.x, cAZ - pelT.z) + Math.hypot(cAX - targetPos.x, cAZ - targetPos.z) * 0.35;
        const dB = Math.hypot(cBX - pelT.x, cBZ - pelT.z) + Math.hypot(cBX - targetPos.x, cBZ - targetPos.z) * 0.35;
        if (dA <= dB) { steerX = cAX; steerZ = cAZ; }
        else { steerX = cBX; steerZ = cBZ; }
      }
    }

    const nearDest = dist <= 0.32;
    const desiredYaw = nearDest ? targetYaw : Math.atan2(steerX - pelT.x, steerZ - pelT.z);
    const yawErr = wrapAngle(desiredYaw - this.locoYaw);

    // Smooth spring-damped heading yaw (fluid organic turns, zero jerky snaps!)
    const maxTurnRate = nearDest ? 3.2 : (Math.abs(yawErr) > 1.0 ? 2.9 : 2.35);
    const desYawVel = THREE.MathUtils.clamp(yawErr * 3.8, -maxTurnRate, maxTurnRate);
    this.locoYawVel += (desYawVel - this.locoYawVel) * (1.0 - Math.exp(-8.5 * dt));
    this.locoYaw = wrapAngle(this.locoYaw + this.locoYawVel * dt);

    // Desired speed: brisk run when far, smooth braking walk approaching destination!
    const runCruise = preferRun ? 2.65 : 2.15;
    const walkCruise = 1.38;
    const wantRun = !nearDest && dist > (preferRun ? 1.55 : 3.2) && Math.abs(yawErr) < 0.85;
    const decel = THREE.MathUtils.smoothstep(dist, 0.14, 1.25);
    const alignSlow = THREE.MathUtils.clamp(Math.cos(yawErr * 0.85), 0.12, 1.0);
    const targetSpd = nearDest ? 0.0 : (wantRun ? runCruise : walkCruise) * decel * alignSlow;

    const spdRate = targetSpd < this.locoSpeed ? 4.2 : 3.4;
    const prevSpd = this.locoSpeed;
    this.locoSpeed += (targetSpd - this.locoSpeed) * (1.0 - Math.exp(-spdRate * dt));
    const accelFwd = THREE.MathUtils.clamp((this.locoSpeed - prevSpd) / Math.max(0.004, dt), -4.5, 4.5);

    const fwdX = Math.sin(this.locoYaw);
    const fwdZ = Math.cos(this.locoYaw);
    const desVx = nearDest ? THREE.MathUtils.clamp(toX * 2.2, -0.7, 0.7) : fwdX * this.locoSpeed;
    const desVz = nearDest ? THREE.MathUtils.clamp(toZ * 2.2, -0.7, 0.7) : fwdZ * this.locoSpeed;
    const liveHorizSpd = Math.hypot(this.comVel.x, this.comVel.z);
    const runFrac = THREE.MathUtils.clamp((Math.max(this.locoSpeed, liveHorizSpd) - 1.2) / 1.35, 0, 1);

    this.locoMode = nearDest ? 'TURNING' : (runFrac > 0.35 ? 'RUNNING' : 'WALKING');
    this.ragdoll.totalDistanceRan += liveHorizSpd * dt;

    // 3. Check clean arrival at waypoint
    const finalYawErr = Math.abs(wrapAngle(targetYaw - this.locoYaw));
    if (dist < 0.30 && finalYawErr < 0.22 && liveHorizSpd < 0.55) {
      this.locoArrivedTimer += dt;
      if (this.locoArrivedTimer >= 0.14) {
        this.locoActive = false;
        return 'arrived';
      }
    } else {
      this.locoArrivedTimer = 0;
    }

    // 4. Wet-Paint Slip Detection underneath the planted stance foot!
    const stanceSide = this.locoSwingSide === 'left' ? 'right' : 'left';
    const stanceFoot = parts[`${stanceSide}Foot`];
    const stPos = stanceFoot.body.translation();
    if (
      grounded &&
      this._slipCooldown <= 0 &&
      this.locoElapsed > 0.65 &&
      !nearDest &&
      (liveHorizSpd > 1.05 || Math.abs(this.locoYawVel) > 1.05) &&
      this.ragdoll._wetnessSampler
    ) {
      const wetness = this.ragdoll._wetnessSampler(stPos.x, stPos.z);
      // Higher speed & turning sharply on thick wet paint dramatically increases slip chance!
      if (wetness > 0.42) {
        const slipRisk = (wetness - 0.38) * (0.45 + runFrac * 0.85 + Math.abs(this.locoYawVel) * 0.35);
        if (Math.random() < slipRisk * dt * 2.4) {
          this._slipCooldown = 3.2;
          this._slipFootSide = stanceSide;
          this._slipFootTimer = 0.42;
          stanceFoot.collider.setFriction(0.08);

          // Kick the planted foot physically out from under him along his momentum / outside turn tangent!
          const vLen = Math.max(0.2, liveHorizSpd);
          const dirX = this.comVel.x / vLen;
          const dirZ = this.comVel.z / vLen;
          const sideKick = (Math.random() - 0.5) * 0.65;
          const kx = dirX - dirZ * sideKick;
          const kz = dirZ + dirX * sideKick;
          const kLen = Math.hypot(kx, kz) || 1;
          this._slipWorldDir.set(kx / kLen, 0, kz / kLen);

          const footKick = stanceFoot.mass * (3.2 + runFrac * 2.4);
          stanceFoot.body.applyImpulse(
            { x: this._slipWorldDir.x * footKick, y: stanceFoot.mass * 0.65, z: this._slipWorldDir.z * footKick },
            true
          );
          // Reactive rotational torque on pelvis so his upper body pitches back as his foot shoots forward!
          const leftX = Math.cos(this.locoYaw);
          const leftZ = -Math.sin(this.locoYaw);
          parts.pelvis.body.applyTorqueImpulse(
            { x: -leftX * 3.8, y: (stanceSide === 'left' ? 1.4 : -1.4), z: -leftZ * 3.8 },
            true
          );
          this.locoActive = false;
          return 'slipped';
        }
      }
    }

    // 5. Advance SIMBICON Swing/Stance Stride Phase
    const needToStep = !nearDest || finalYawErr > 0.16 || this.icpErrMag > 0.14;
    if (needToStep) {
      this.locoStepTimer += dt;
      const u = THREE.MathUtils.clamp(this.locoStepTimer / Math.max(0.16, this.locoStepDur), 0, 1);
      if (u < 0.65) {
        this._updateLocoStepTarget(desVx, desVz, u, runFrac > 0.35);
      }

      const swingFoot = parts[`${this.locoSwingSide}Foot`];
      const swingY = swingFoot.body.translation().y;
      if (u >= 1.0 || (u > 0.88 && swingY < 0.075)) {
        const nextSide = this.locoSwingSide === 'left' ? 'right' : 'left';
        this._initLocoStep(nextSide, { x: steerX, z: steerZ }, desVx, desVz, runFrac > 0.35);
      }
    }

    const uStep = THREE.MathUtils.clamp(this.locoStepTimer / Math.max(0.16, this.locoStepDur), 0, 1);
    const sideSign = this.locoSwingSide === 'left' ? 1 : -1;
    // Continuous stride phase (0..2PI across L+R cycle) for smooth sinusoidal upper-body counter-rotation
    this.locoStridePhase = (this.locoSwingSide === 'left' ? uStep : uStep + 1.0) * Math.PI;

    // 6. Smooth right-hand paint-tin carry blend & counterbalance weight
    const tgtCarry = this.ragdoll.isCarryingRightHand ? 1.0 : 0.0;
    this.locoCarryBlend += (tgtCarry - this.locoCarryBlend) * (1.0 - Math.exp(-5.0 * dt));

    // 7. Grounded Pelvis & Chest Weight Support + Forward Propulsion (100% live physics!)
    if (grounded && !this.ragdoll.isGrabbed) {
      const gMag = Math.abs(this.ragdoll.gravityY || -9.81);
      // Natural double-bounce gait vertical bob: dips at heel-strike/mid-loading, rises on push-off!
      const bobAmp = THREE.MathUtils.lerp(0.016, 0.044, runFrac);
      const bob = Math.sin(uStep * Math.PI) * bobAmp - (0.025 + 0.035 * runFrac);
      const targetPelY = restPelY + bob;

      const pelErrY = targetPelY - pelT.y;
      const vertSupport = THREE.MathUtils.clamp(
        this.totalMass * gMag * 0.90 + pelErrY * 590.0 - pelV.y * 86.0,
        0,
        this.totalMass * gMag * 1.72
      );
      parts.pelvis.body.applyImpulse({ x: 0, y: vertSupport * 0.62 * dt, z: 0 }, true);
      parts.chest.body.applyImpulse({ x: 0, y: vertSupport * 0.38 * dt, z: 0 }, true);

      // Horizontal ground propulsion toward desired velocity + Capture-Point centering
      const vxErr = desVx - this.comVel.x;
      const vzErr = desVz - this.comVel.z;
      const kProp = 165.0 + 45.0 * runFrac;
      let pfx = vxErr * kProp;
      let pfz = vzErr * kProp;
      const maxProp = this.totalMass * (4.4 + 1.8 * runFrac);
      const pfMag = Math.hypot(pfx, pfz);
      if (pfMag > maxProp) {
        const sc = maxProp / pfMag;
        pfx *= sc;
        pfz *= sc;
      }
      parts.pelvis.body.applyImpulse({ x: pfx * 0.72 * dt, y: 0, z: pfz * 0.72 * dt }, true);
      parts.chest.body.applyImpulse({ x: pfx * 0.28 * dt, y: 0, z: pfz * 0.28 * dt }, true);
    }

    // 8. Upper-Body Biomechanics: Pitch, Turn Banking, Counter-Twist, Heavy-Tin Counterbalance & Head Lead
    const strideSin = Math.sin(this.locoStridePhase);
    // Forward lean scales with speed + acceleration; leans slightly back when braking hard!
    const pitchLean = THREE.MathUtils.clamp(
      0.045 + runFrac * 0.165 + accelFwd * 0.032,
      -0.08,
      0.27
    );
    // Centripetal banking into turns + subtle left counterbalance lean (+Z local) when carrying heavy 5.4 kg right-hand tin!
    const turnBank = THREE.MathUtils.clamp(-this.locoSpeed * this.locoYawVel * 0.11, -0.22, 0.22);
    const carryCounterRoll = this.locoCarryBlend * 0.085;
    const trunkRoll = turnBank + carryCounterRoll;

    // Pelvic swivel vs thoracic counter-rotation (authentic human bipedal gait!)
    const pelSwivel = strideSin * (0.09 + 0.08 * runFrac);
    const chestCounterYaw = -strideSin * (0.11 + 0.10 * runFrac);

    _qYaw.setFromAxisAngle(_vY, this.locoYaw);

    _eTmp.set(pitchLean * 0.55, pelSwivel, trunkRoll * 0.45 - strideSin * 0.035, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.pelvis, _qTarget, 128, 12.5, dt);

    _eTmp.set(pitchLean * 0.80, pelSwivel * 0.35 + chestCounterYaw * 0.45, trunkRoll * 0.75, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.abdomen, _qTarget, 92, 9.2, dt);

    _eTmp.set(pitchLean * 1.05, chestCounterYaw, trunkRoll * 0.95, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.chest, _qTarget, 118, 11.8, dt);

    // Head leads turns toward waypoint — and glances nervously at the swinging pendulum when close!
    let headLeadYaw = THREE.MathUtils.clamp(yawErr * 0.55, -0.58, 0.58);
    if (threatPos) {
      const tdx = threatPos.x - pelT.x;
      const tdz = threatPos.z - pelT.z;
      const tDist = Math.hypot(tdx, tdz);
      if (tDist < 3.6 && tDist > 0.35) {
        const dThreat = wrapAngle(Math.atan2(tdx, tdz) - this.locoYaw);
        const lookW = THREE.MathUtils.clamp((3.6 - tDist) / 2.2, 0, 0.75);
        headLeadYaw = THREE.MathUtils.lerp(headLeadYaw, THREE.MathUtils.clamp(dThreat, -0.75, 0.75), lookW);
      }
    }
    _eTmp.set(0.03 + runFrac * 0.04, headLeadYaw, -trunkRoll * 0.45, 'YXZ');
    _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(parts.head, _qTarget, 24, 2.8, dt);

    // 9. Drive Physics Swing Leg & Stance Leg
    this._driveLocoLeg(dt, 'left', uStep, runFrac, needToStep);
    this._driveLocoLeg(dt, 'right', uStep, runFrac, needToStep);

    // 10. Drive Opposite Pumping Arms (with heavy right-hand paint-tin carry & left-arm counterbalance!)
    this._driveLocoArm(dt, 'left', strideSin, runFrac);
    this._driveLocoArm(dt, 'right', strideSin, runFrac);

    return 'walking';
  }

  _driveLocoLeg(dt, side, uStep, runFrac, stepping) {
    const parts = this.ragdoll.parts;
    const thigh = parts[`${side}Thigh`];
    const shin = parts[`${side}Shin`];
    const foot = parts[`${side}Foot`];
    const isSwing = stepping && this.locoSwingSide === side;

    _qYaw.setFromAxisAngle(_vY, this.locoYaw);

    if (isSwing) {
      // Smooth quintic horizontal reach + high athletic foot clearance arc so the foot sweeps cleanly forward!
      const s = uStep * uStep * uStep * (uStep * (uStep * 6.0 - 15.0) + 10.0);
      const liftArc = Math.sin(Math.pow(uStep, 0.82) * Math.PI);
      const peakLift = THREE.MathUtils.lerp(0.145, 0.26, runFrac);

      const tgtX = THREE.MathUtils.lerp(this.locoStepStart.x, this.locoStepTarget.x, s);
      const tgtZ = THREE.MathUtils.lerp(this.locoStepStart.z, this.locoStepTarget.z, s);
      const footGroundY = this.ragdoll._getGroundY ? this.ragdoll._getGroundY(tgtX, tgtZ) : 0;
      const tgtY = footGroundY + 0.045 + liftArc * peakLift;

      // Strong bounded physical foot-trajectory guidance PD impulse so stride reaches full target length
      const ft = foot.body.translation();
      const fv = foot.body.linvel();
      const kpF = foot.mass * (320.0 + 115.0 * runFrac);
      const kdF = foot.mass * 28.0;
      let fx = (tgtX - ft.x) * kpF - fv.x * kdF;
      let fy = (tgtY - ft.y) * kpF * 1.35 - fv.y * kdF + foot.mass * Math.abs(this.ragdoll.gravityY || -9.81);
      let fz = (tgtZ - ft.z) * kpF - fv.z * kdF;
      const maxF = foot.mass * (125.0 + 45.0 * runFrac);
      const fMag = Math.hypot(fx, fy, fz);
      if (fMag > maxF) {
        const sc = maxF / fMag;
        fx *= sc; fy *= sc; fz *= sc;
      }
      foot.body.applyImpulse({ x: fx * dt, y: fy * dt, z: fz * dt }, true);

      // Compute full-stride hip flexion & knee tuck -> crisp forward shin extension before heel-strike!
      const pelT = parts.pelvis.body.translation();
      const dx = this.locoStepTarget.x - pelT.x;
      const dz = this.locoStepTarget.z - pelT.z;
      const cosY = Math.cos(-this.locoYaw);
      const sinY = Math.sin(-this.locoYaw);
      const locX = dx * cosY + dz * sinY;
      const locZ = -dx * sinY + dz * cosY;

      // Sweeping forward thigh drive (-0.65 rad walk -> -1.15 rad run) + clear knee bend -> heel-strike reach
      const swingSweep = Math.sin(Math.min(1, uStep * 1.15) * Math.PI * 0.5);
      const targetHipFwd = -(0.46 + 0.42 * runFrac) * swingSweep - Math.max(0, locZ) * (0.65 + 0.35 * runFrac);
      const hipPitch = THREE.MathUtils.clamp(targetHipFwd - liftArc * (0.20 + 0.24 * runFrac), -1.42, 0.35);
      const hipRoll = THREE.MathUtils.clamp(locX * 0.48, -0.30, 0.30);
      const extendPrep = THREE.MathUtils.smoothstep(uStep, 0.62, 0.98);
      const kneeBend = THREE.MathUtils.lerp(0.18 + liftArc * (0.98 + 0.56 * runFrac), 0.08, extendPrep);

      _eTmp.set(hipPitch, 0, hipRoll, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(thigh, _qTarget, 82, 6.8, dt);

      _qLocal.setFromAxisAngle(_vX, kneeBend);
      _qTarget.multiply(_qLocal).normalize();
      this.ragdoll._applyUprightTorque(shin, _qTarget, 52, 4.4, dt);

      // Dorsiflexed foot ready for clean heel-strike
      _eTmp.set(-0.16 * liftArc - 0.14 * extendPrep, 0, 0, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(foot, _qTarget, 9.0, 1.1, dt);
    } else {
      // Stance leg: absorbs heel-strike (u < 0.35), then sweeps cleanly backward into long toe-off extension!
      const pushExt = stepping ? THREE.MathUtils.smoothstep(uStep, 0.25, 0.98) : 0;
      const loadBend = stepping ? Math.sin(Math.min(1, uStep * 1.6) * Math.PI) * (0.14 + 0.14 * runFrac) : 0.08;
      // Sweep trailing thigh back to +0.34 rad (walk) / +0.48 rad (run) for a real scissor-open stride!
      const hipPush = THREE.MathUtils.lerp(-0.18 * (1 - pushExt), 0.32 + 0.22 * runFrac, pushExt);
      const kneeFlex = 0.08 + loadBend + pushExt * (0.16 + 0.18 * runFrac);

      _eTmp.set(hipPush, 0, 0, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(thigh, _qTarget, 78, 6.8, dt);

      _qLocal.setFromAxisAngle(_vX, kneeFlex);
      _qTarget.multiply(_qLocal).normalize();
      this.ragdoll._applyUprightTorque(shin, _qTarget, 48, 4.4, dt);

      // Flat planted sole rolling smoothly onto toe-off
      _eTmp.set(pushExt * (0.20 + 0.22 * runFrac), 0, 0, 'YXZ');
      _qTarget.copy(_qYaw).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(foot, _qTarget, 10.5, 1.25, dt);
    }
  }

  _driveLocoArm(dt, side, strideSin, runFrac) {
    const parts = this.ragdoll.parts;
    const upper = parts[`${side}UpperArm`];
    const fore = parts[`${side}ForeArm`];
    const hand = parts[`${side}Hand`];
    const sideSign = side === 'left' ? 1 : -1;
    const baseDrop = this.ragdoll._standArmDrop || 1.28;

    const cRot = parts.chest.body.rotation();
    _qChest.set(cRot.x, cRot.y, cRot.z, cRot.w);

    // Right arm carrying the heavy 5.4 kg paint tin hangs down beside hip with subtle weighted bucket pendulum swing!
    if (side === 'right' && this.locoCarryBlend > 0.05) {
      const cb = this.locoCarryBlend;
      const freeSwing = strideSin * (0.34 + 0.36 * runFrac);
      const carrySwing = strideSin * 0.07 + 0.04;
      const armPitch = THREE.MathUtils.lerp(freeSwing, carrySwing, cb);
      const armAbduct = THREE.MathUtils.lerp(baseDrop - 0.14 - 0.10 * runFrac, baseDrop - 0.20, cb);
      const elbBend = THREE.MathUtils.lerp(0.32 + 0.65 * runFrac, 0.13, cb);

      _eTmp.set(armPitch, 0, armAbduct, 'YXZ');
      _qTarget.copy(_qChest).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
      this.ragdoll._applyUprightTorque(upper, _qTarget, 22.0, 2.6, dt);

      _qLocal.setFromAxisAngle(_vY, elbBend);
      _qTarget.multiply(_qLocal).normalize();
      this.ragdoll._applyUprightTorque(fore, _qTarget, 14.0, 1.8, dt);
      this.ragdoll._applyUprightTorque(hand, _qTarget, 2.0, 0.42, dt);
      return;
    }

    // Opposite natural gait swing (left arm swings forward when right leg swings forward, i.e., -strideSin)
    const swingSign = side === 'left' ? -1 : 1;
    const swingAmp = 0.32 + 0.42 * runFrac;
    const armPitch = swingSign * strideSin * swingAmp;
    // Left arm flares slightly further outward as a counterweight when carrying the heavy tin on the right!
    const counterFlare = side === 'left' ? this.locoCarryBlend * 0.28 : 0;
    const armAbduct = -sideSign * (baseDrop - 0.14 - 0.12 * runFrac - counterFlare);
    const elbBend = 0.28 + (0.24 + 0.68 * runFrac) + Math.max(0, -armPitch) * (0.28 + 0.30 * runFrac);

    _eTmp.set(armPitch, sideSign * 0.08 * runFrac, armAbduct, 'YXZ');
    _qTarget.copy(_qChest).multiply(_qLocal.setFromEuler(_eTmp)).normalize();
    this.ragdoll._applyUprightTorque(upper, _qTarget, 18.0, 2.2, dt);

    const elbowAxis = sideSign > 0 ? _vTmp1.set(0, -1, 0) : _vY;
    _qLocal.setFromAxisAngle(elbowAxis, elbBend);
    _qTarget.multiply(_qLocal).normalize();
    this.ragdoll._applyUprightTorque(fore, _qTarget, 11.5, 1.5, dt);
    this.ragdoll._applyUprightTorque(hand, _qTarget, 1.6, 0.36, dt);
  }

  // =========================================================================
  // HYBRID EUPHORIA + MOCAP GAIT OVERLAY (OPTION B)
  // Keeps full-stride organic mocap clips, enhanced with live banking,
  // acceleration pitch, heavy-tin counterbalance, head-lead & wet-paint slips!
  // =========================================================================

  /**
   * Superimposes live Euphoria biomechanics (turn banking, acceleration/braking pitch,
   * heavy 5.4 kg right-hand tin counterbalance, and head-lead / threat glance) onto the
   * mocap walk/run pose, followed by exact 15-joint FK & floor-contact clamping.
   */
  applyHybridLocomotionOverlay(pos, quat, dt, curSpeed, yawVel, walkYaw, yawErr, threatPos = null) {
    const rag = this.ragdoll;
    const absSpd = Math.abs(curSpeed || 0);
    const prevSpd = this._hybridPrevSpd ?? absSpd;
    this._hybridPrevSpd = absSpd;
    const rawAccel = dt > 1e-4 ? THREE.MathUtils.clamp((absSpd - prevSpd) / dt, -4.0, 4.0) : 0;
    this._hybridSmoothAccel = (this._hybridSmoothAccel || 0) + (rawAccel - (this._hybridSmoothAccel || 0)) * (1.0 - Math.exp(-8.0 * dt));

    const cb = rag._carryBlend || 0;
    const bankRoll = THREE.MathUtils.clamp(-curSpeed * yawVel * 0.11, -0.20, 0.20);
    const carryRoll = cb * 0.085; // Counter-lean left against the 5.4 kg paint tin in his right hand
    const totalRoll = bankRoll + carryRoll;
    const accelPitch = THREE.MathUtils.clamp(this._hybridSmoothAccel * 0.038 + Math.max(0, absSpd - 1.3) * 0.045, -0.10, 0.18);

    // Head anticipates turns and glances toward the oncoming pendulum when nearby
    let headYaw = THREE.MathUtils.clamp(yawErr * 0.42, -0.55, 0.55);
    if (threatPos) {
      const pelP = pos.pelvis;
      const tdx = threatPos.x - pelP.x;
      const tdz = threatPos.z - pelP.z;
      const tDist = Math.hypot(tdx, tdz);
      if (tDist < 3.8 && tDist > 0.35) {
        let dThreat = Math.atan2(tdx, tdz) - walkYaw;
        while (dThreat > Math.PI) dThreat -= Math.PI * 2;
        while (dThreat < -Math.PI) dThreat += Math.PI * 2;
        const w = THREE.MathUtils.clamp((3.8 - tDist) / 2.2, 0, 0.72);
        headYaw = THREE.MathUtils.lerp(headYaw, THREE.MathUtils.clamp(dThreat, -0.75, 0.75), w);
      }
    }

    if (
      Math.abs(totalRoll) < 0.004 &&
      Math.abs(accelPitch) < 0.004 &&
      Math.abs(headYaw) < 0.01 &&
      cb < 0.02
    ) {
      return;
    }

    const mulLocal = (partName, ex, ey, ez) => {
      _eTmp.set(ex, ey, ez, 'YXZ');
      _qLocal.setFromEuler(_eTmp);
      quat[partName].multiply(_qLocal).normalize();
    };

    mulLocal('pelvis', accelPitch * 0.30, 0, totalRoll * 0.35);
    mulLocal('abdomen', accelPitch * 0.55, 0, totalRoll * 0.60);
    mulLocal('chest', accelPitch * 0.75, 0, totalRoll * 0.80);
    // Vestibular head leveling + turn/threat anticipation
    mulLocal('head', -accelPitch * 0.45, headYaw, -totalRoll * 0.65);

    // Free left arm flares subtly outward as a natural counterweight when carrying the heavy tin or banking hard!
    const armCounterFlare = cb * 0.24 + Math.max(0, -bankRoll) * 0.65;
    if (armCounterFlare > 0.01) {
      mulLocal('leftUpperArm', 0, 0, armCounterFlare);
    }
    const rightBankFlare = (1.0 - cb) * Math.max(0, bankRoll) * 0.65;
    if (rightBankFlare > 0.01) {
      mulLocal('rightUpperArm', 0, 0, -rightBankFlare);
    }

    // Recompute exact 15-joint FK so all anchors stay 0.000mm aligned
    for (let i = 0; i < rag._fkEdges.length; i++) {
      const edge = rag._fkEdges[i];
      _vTmp1.copy(edge.a1).applyQuaternion(quat[edge.parent]);
      _vTmp2.copy(edge.a2).applyQuaternion(quat[edge.child]);
      pos[edge.child].copy(pos[edge.parent]).add(_vTmp1).sub(_vTmp2);
    }

    // Keep lowest foot cleanly planted at floor/stage y = groundY + 0.005 m
    const walkGroundY = rag._getGroundY ? rag._getGroundY(pos.pelvis.x, pos.pelvis.z) : 0;
    const lFootBottom = pos.leftFoot.y - rag.parts.leftFoot.standHalfExtentY;
    const rFootBottom = pos.rightFoot.y - rag.parts.rightFoot.standHalfExtentY;
    const lift = (walkGroundY + 0.005) - Math.min(lFootBottom, rFootBottom);
    const names = Object.keys(pos);
    for (let i = 0; i < names.length; i++) {
      pos[names[i]].y += lift;
    }
  }

  /**
   * Checks live floor wetness under the currently planted foot during Hybrid Mocap walk/run.
   * When stepping briskly onto thick wet paint, drops foot traction, kicks a real skid impulse,
   * and returns the slipping foot side ('left' | 'right') so ragdoll transitions into Euphoria balancing!
   */
  checkHybridWetSlip(dt, curSpeed, yawVel, walkYaw) {
    if (this._slipCooldown > 0) this._slipCooldown = Math.max(0, this._slipCooldown - dt);
    if (this._slipStepGate > 0) this._slipStepGate = Math.max(0, this._slipStepGate - dt);
    if (this._slipFootTimer > 0) {
      this._slipFootTimer = Math.max(0, this._slipFootTimer - dt);
      if (this._slipFootTimer <= 0 && this._slipFootSide) {
        this.ragdoll.parts[`${this._slipFootSide}Foot`].collider.setFriction(0.95);
        this._slipFootSide = null;
      }
    }

    const rag = this.ragdoll;
    if (!rag._wetnessSampler || this._slipCooldown > 0 || (this._slipStepGate || 0) > 0 || rag.isGrabbed) return null;

    const absSpd = Math.abs(curSpeed || 0);
    if (absSpd < 0.95 && Math.abs(yawVel || 0) < 1.05) return null;

    const lf = rag.parts.leftFoot;
    const rf = rag.parts.rightFoot;
    const lfT = lf.body.translation();
    const rfT = rf.body.translation();
    const plantedSide = lfT.y <= rfT.y ? 'left' : 'right';
    const plantedFoot = plantedSide === 'left' ? lf : rf;
    const pt = plantedSide === 'left' ? lfT : rfT;
    const footGroundY = rag._getGroundY ? rag._getGroundY(pt.x, pt.z) : 0;
    if (pt.y - footGroundY > 0.14) return null;

    const wetness = rag._wetnessSampler(pt.x, pt.z);
    if (wetness <= 0.42) return null;

    // Roll exactly once per wet-paint step (~0.42s step gate) at a true 1-in-50 (2%) slip probability!
    this._slipStepGate = 0.42;
    if (Math.random() >= 0.02) return null;

    const runFrac = THREE.MathUtils.clamp((absSpd - 1.1) / 1.4, 0, 1);

    // Trigger genuine physical wet-paint foot skid!
    this._slipCooldown = 5.0;
    this._slipFootSide = plantedSide;
    this._slipFootTimer = 0.42;
    plantedFoot.collider.setFriction(0.08);

    const fwdX = Math.sin(walkYaw);
    const fwdZ = Math.cos(walkYaw);
    const sideKick = (Math.random() - 0.5) * 0.65;
    const kx = fwdX - fwdZ * sideKick;
    const kz = fwdZ + fwdX * sideKick;
    const kLen = Math.hypot(kx, kz) || 1;
    this._slipWorldDir.set(kx / kLen, 0, kz / kLen);

    const footKick = plantedFoot.mass * (3.2 + runFrac * 2.2);
    plantedFoot.body.applyImpulse(
      { x: this._slipWorldDir.x * footKick, y: plantedFoot.mass * 0.60, z: this._slipWorldDir.z * footKick },
      true
    );
    const leftX = Math.cos(walkYaw);
    const leftZ = -Math.sin(walkYaw);
    rag.parts.pelvis.body.applyTorqueImpulse(
      { x: -leftX * 3.6, y: (plantedSide === 'left' ? 1.4 : -1.4), z: -leftZ * 3.6 },
      true
    );
    return plantedSide;
  }
}

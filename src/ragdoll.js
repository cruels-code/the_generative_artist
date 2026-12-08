import * as THREE from 'three';
import { SoftBodyFleshPhysics } from './softBody.js';
import { PART_ORDER } from './standUpAnim.js';
import { EuphoriaBalanceAI } from './euphoriaController.js';

export const COLLISION_BITS = {
  world: 1 << 0,
  pelvis: 1 << 1,
  abdomen: 1 << 2,
  chest: 1 << 3,
  head: 1 << 4,
  leftUpperArm: 1 << 5,
  leftForeArm: 1 << 6,
  leftHand: 1 << 6,
  rightUpperArm: 1 << 7,
  rightForeArm: 1 << 8,
  rightHand: 1 << 8,
  leftThigh: 1 << 9,
  leftShin: 1 << 10,
  leftFoot: 1 << 11,
  rightThigh: 1 << 12,
  rightShin: 1 << 13,
  rightFoot: 1 << 14,
  pendulum: 1 << 15,
};

const ALL_MASK = 0xffff;

export function makeCollisionGroups(membership, filter) {
  return ((membership & 0xffff) << 16) | (filter & 0xffff);
}

const EXCLUDED_PAIRS = [
  ['pelvis', 'chest'],
  ['abdomen', 'leftThigh'],
  ['abdomen', 'rightThigh'],
  ['rightHand', 'rightThigh'],
  ['rightHand', 'pelvis'],
  ['leftHand', 'leftThigh'],
  ['leftHand', 'pelvis'],
];

function buildFilterMask(partName) {
  let excluded = 0;
  for (const [a, b] of EXCLUDED_PAIRS) {
    if (a === partName) excluded |= COLLISION_BITS[b];
    if (b === partName) excluded |= COLLISION_BITS[a];
  }
  return ALL_MASK & ~excluded;
}

const _qCarryBodyYaw = new THREE.Quaternion();
const _qCarryArmDrop = new THREE.Quaternion();
const _qCarryArmSwing = new THREE.Quaternion();
const _qCarryUpper = new THREE.Quaternion();
const _qCarryElbow = new THREE.Quaternion();
const _qCarryFore = new THREE.Quaternion();

function buildCapsuleQuaternion(dir) {
  const yAxis = dir.clone().normalize();
  const up = new THREE.Vector3(0, 1, 0);
  if (yAxis.dot(up) > 0.9999) return new THREE.Quaternion();
  if (yAxis.dot(up) < -0.9999) return new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI);
  return new THREE.Quaternion().setFromUnitVectors(up, yAxis);
}

// Reusable scratch objects (zero GC in 240Hz loop)
const _sBodyPos = new THREE.Vector3();
const _sBodyQuat = new THREE.Quaternion();
const _sTargetWorldQuat = new THREE.Quaternion();
const _sParentWorldQuat = new THREE.Quaternion();
const _qBioP = new THREE.Quaternion();
const _qBioPInv = new THREE.Quaternion();
const _qBioC = new THREE.Quaternion();
const _qBioRel = new THREE.Quaternion();
const _eBioRel = new THREE.Euler(0, 0, 0, 'XYZ');
const _vBioOmega = new THREE.Vector3();
const _vBioTau = new THREE.Vector3();
const _vBioUpLocal = new THREE.Vector3();
const _vBioFallLocal = new THREE.Vector3();
const _qStumbleMod = new THREE.Quaternion();
const _eStumbleMod = new THREE.Euler(0, 0, 0, 'YXZ');
const _sInvParentMatrix = new THREE.Matrix4();
const _sHipsWorldPos = new THREE.Vector3();
const _sQA = new THREE.Quaternion();
const _sQB = new THREE.Quaternion();
const _sQHalf = new THREE.Quaternion();
const _qCurr = new THREE.Quaternion();
const _qTarget = new THREE.Quaternion();
const _qErr = new THREE.Quaternion();
const _qInvCurr = new THREE.Quaternion();
const _vAxis = new THREE.Vector3();
const _vFwd = new THREE.Vector3();
const _vUp = new THREE.Vector3(0, 1, 0);
const _vXAxis = new THREE.Vector3(1, 0, 0);
const _vYAxis = new THREE.Vector3(0, 1, 0);
const _vZAxis = new THREE.Vector3(0, 0, 1);
const _qFingerCurl = new THREE.Quaternion();
const _qFingerSplay = new THREE.Quaternion();
const _vTmp1 = new THREE.Vector3();
const _vTmp2 = new THREE.Vector3();
const _qTmp1 = new THREE.Quaternion();
const _qTmp2 = new THREE.Quaternion();

export class HumanoidRagdoll {
  constructor(RAPIER, world, fbxModel, options = {}) {
    this.RAPIER = RAPIER;
    this.world = world;
    this.model = fbxModel;
    this.gravityY = options.gravityY ?? -9.81;
    this.onRagdollActivated = options.onRagdollActivated || null;
    this.onStateChange = options.onStateChange || null;

    // Detect Z-UP CC3 FBX assets
    const rootHadNegHalfPiX = Math.abs(this.model.rotation.x + Math.PI / 2) < 0.05;
    this.model.scale.setScalar(1.0);
    this.model.position.set(0, 0, 0);
    this.model.rotation.set(0, 0, 0);
    this.model.updateMatrixWorld(true);

    const ccBoneRoot = this.model.getObjectByName('CC_Base_BoneRoot');
    const ccHeadObj = this.model.getObjectByName('CC_Base_Head');
    let headIsZUp = false;
    if (ccHeadObj) {
      const hp = new THREE.Vector3().setFromMatrixPosition(ccHeadObj.matrixWorld);
      headIsZUp = Math.abs(hp.z) > Math.abs(hp.y) * 2.0;
    }

    if (ccBoneRoot && (rootHadNegHalfPiX || headIsZUp)) {
      ccBoneRoot.quaternion.premultiply(
        new THREE.Quaternion().setFromAxisAngle(_vXAxis, -Math.PI / 2)
      );
      this.model.updateMatrixWorld(true);
    }

    // Re-parent any stray facial eyebrow bone (`Fibers93`) onto CC_Base_Head
    let cc3HeadBone = null;
    this.model.traverse((obj) => {
      if (obj.isBone && obj.name === 'CC_Base_Head' && obj.parent?.name !== 'CC_Base_Head') {
        cc3HeadBone = obj;
      }
    });
    if (cc3HeadBone) {
      this.model.updateMatrixWorld(true);
      this.model.traverse((obj) => {
        if (obj.isBone && obj.name === 'Fibers93' && obj.parent?.name === 'CC_Base_Hip') {
          cc3HeadBone.attach(obj);
        }
      });
      this.model.updateMatrixWorld(true);
    }

    // Upgrade embedded Phong/Lambert materials to PBR MeshStandardMaterial
    const convertToPbr = (mat) => {
      if (!mat) return mat;
      let target = mat;
      const matName = mat.name || '';
      const isSkin = /^Std_Skin_/i.test(matName);
      const isEyeMoisture = /EyeMoisture|Cornea|TearLine|EyeOcclusion/i.test(matName);
      const isEye = /^Eye_(Left|Right)/i.test(matName);
      const isEyelash = /Eyelash/i.test(matName);
      const isTeeth = /Teeth/i.test(matName);

      if (!mat.isMeshStandardMaterial && !mat.isMeshPhysicalMaterial) {
        target = new THREE.MeshStandardMaterial({
          name: matName,
          color: isTeeth ? new THREE.Color(0xefe8dc) : (mat.color ? mat.color.clone() : new THREE.Color(0xffffff)),
          map: mat.map || null,
          normalMap: mat.normalMap || null,
          normalScale: mat.normalScale ? mat.normalScale.clone() : new THREE.Vector2(0.85, 0.85),
          bumpMap: mat.bumpMap || null,
          bumpScale: mat.bumpScale || 0.008,
          alphaMap: mat.alphaMap || null,
          transparent: !!mat.transparent,
          opacity: mat.opacity !== undefined ? mat.opacity : 1.0,
          side: isEyelash ? THREE.DoubleSide : mat.side,
          roughness: isEyeMoisture ? 0.04 : isEye ? 0.14 : isTeeth ? 0.24 : isSkin ? 0.58 : 0.76,
          metalness: 0.02,
        });
      }

      if (isSkin) {
        target.transparent = false;
        target.alphaMap = null;
        target.depthWrite = true;
      } else if (isEyeMoisture) {
        target.transparent = true;
        target.opacity = 0.14;
        target.depthWrite = false;
        target.roughness = 0.04;
      } else if (isEyelash) {
        target.side = THREE.DoubleSide;
        target.alphaTest = 0.18;
        target.depthWrite = true;
      }
      target.needsUpdate = true;
      return target;
    };

    this.model.traverse((obj) => {
      if (obj.isMesh) {
        obj.frustumCulled = false;
        const isEyeOverlay = /Cornea|TearLine|EyeOcclusion/i.test(obj.name || '');
        obj.castShadow = !isEyeOverlay;
        obj.receiveShadow = !isEyeOverlay;
        if (obj.material) {
          obj.material = Array.isArray(obj.material)
            ? obj.material.map(convertToPbr)
            : convertToPbr(obj.material);
        }
      }
    });

    // Character Creator 3 (CC_Base_*) -> canonical Mixamo bone dictionary
    const cc3Map = {
      CC_Base_Hip: 'mixamorig12Hips',
      CC_Base_Waist: 'mixamorig12Spine',
      CC_Base_Spine01: 'mixamorig12Spine1',
      CC_Base_Spine02: 'mixamorig12Spine2',
      CC_Base_NeckTwist01: 'mixamorig12Neck',
      CC_Base_Head: 'mixamorig12Head',
    };
    const ccFNames = ['Thumb', 'Index', 'Mid', 'Ring', 'Pinky'];
    const canonFNames = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'];
    for (const [bSide, cSide] of [['L', 'Left'], ['R', 'Right']]) {
      cc3Map[`CC_Base_${bSide}_Clavicle`] = `mixamorig12${cSide}Shoulder`;
      cc3Map[`CC_Base_${bSide}_Upperarm`] = `mixamorig12${cSide}Arm`;
      cc3Map[`CC_Base_${bSide}_Forearm`] = `mixamorig12${cSide}ForeArm`;
      cc3Map[`CC_Base_${bSide}_Hand`] = `mixamorig12${cSide}Hand`;
      cc3Map[`CC_Base_${bSide}_Thigh`] = `mixamorig12${cSide}UpLeg`;
      cc3Map[`CC_Base_${bSide}_Calf`] = `mixamorig12${cSide}Leg`;
      cc3Map[`CC_Base_${bSide}_Foot`] = `mixamorig12${cSide}Foot`;
      cc3Map[`CC_Base_${bSide}_ToeBase`] = `mixamorig12${cSide}ToeBase`;
      cc3Map[`CC_Base_${bSide}_MidToe1`] = `mixamorig12${cSide}Toe_End`;
      ccFNames.forEach((ccF, idx) => {
        const fName = canonFNames[idx];
        cc3Map[`CC_Base_${bSide}_${ccF}1`] = `mixamorig12${cSide}Hand${fName}1`;
        cc3Map[`CC_Base_${bSide}_${ccF}2`] = `mixamorig12${cSide}Hand${fName}2`;
        cc3Map[`CC_Base_${bSide}_${ccF}3`] = `mixamorig12${cSide}Hand${fName}3`;
      });
    }

    this.bones = {};
    this.model.traverse((obj) => {
      if (obj.isBone && obj.parent?.name !== obj.name) {
        if (!this.bones[obj.name]) this.bones[obj.name] = obj;
        if (cc3Map[obj.name]) {
          this.bones[cc3Map[obj.name]] = obj;
        } else {
          const stripped = obj.name.replace(/^mixamorig\d*:?/, '');
          const canonical = `mixamorig12${stripped}`;
          if (!this.bones[canonical]) this.bones[canonical] = obj;
        }
      }
    });
    this.isCC3 = !!this.bones['CC_Base_Hip'];

    // Auto-detect cm -> meters scaling
    this.model.updateMatrixWorld(true);
    const rawHipsPos = this._getBoneWorldPos('mixamorig12Hips');
    this.scale = rawHipsPos.y > 10.0 ? 0.01 : 1.0;
    this.model.scale.setScalar(this.scale);
    this.model.updateMatrixWorld(true);

    this.restLocalQuats = {};
    this.restWorldQuats = {};
    this.restLocalPos = {};
    for (const [name, bone] of Object.entries(this.bones)) {
      this.restLocalQuats[name] = bone.quaternion.clone();
      this.restWorldQuats[name] = this._getBoneWorldQuat(name);
      this.restLocalPos[name] = bone.position.clone();
    }

    this.fingerBones = { left: [], right: [] };
    this._collectFingerBones();
    this.handState = {
      left: { impactTimer: 0 },
      right: { impactTimer: 0 },
    };

    this.parts = {};
    this.joints = [];
    this.namedJoints = {};
    this._fkEdges = [];
    this.colliderToPart = new Map();
    this.debugGroup = new THREE.Group();
    this.debugGroup.visible = false;

    // Lifecycle state machine: 'standing' | 'ragdoll' | 'blending' | 'getting-up' | 'walking-back'
    this.state = 'standing';
    this.isStanding = true;
    this.isGrabbed = false;
    this.autoStandUp = options.autoStandUp ?? true;
    this.autoWalkBack = options.autoWalkBack ?? true;
    this.onWalkBackStarted = options.onWalkBackStarted || null;
    this.onReturnedToImpact = options.onReturnedToImpact || null;
    this.standUpClips = {};
    this._activeClip = null;
    this._activeClipType = null; // 'face-up' | 'face-down'
    this._settleTimer = 0;
    this._ragdollTimer = 0;
    this._blendTimer = 0;
    this._blendDuration = 1.25;
    this._animTime = 0;
    this._animPlaybackRate = 1.2;
    this._alignX = 0;
    this._alignZ = 0;
    this._alignYaw = 0;

    // Walk-back-to-impact & drunk locomotion / idle tween state
    this.homeGroundPos = new THREE.Vector3(0, 0, 0);
    this.homeYaw = options.standYaw ?? 0;
    this._groundHeightSampler = null;
    this._surfaceVelocitySampler = null;
    this._navTargetPos = new THREE.Vector3(0, 0, 0);
    this._navTargetYaw = options.standYaw ?? 0;
    this._navPreferRun = false;
    this._navLabel = null;
    this._navOnArrived = null;
    this.onStandUpComplete = options.onStandUpComplete || null;
    this._walkX = 0;
    this._walkZ = 0;
    this._walkYaw = 0;
    this._walkPhase = 0;
    this._walkBlendIn = 0;
    this._walkArrived = false;
    this._walkClipKey = null;
    this._walkClipHoldTimer = 0;
    this._walkCurrentSpeed = 0;
    this._walkYawVel = 0;
    this._prevWalkClipKey = null;
    this._prevWalkPhase = 0;
    this._walkCrossfadeTimer = 0;
    this._walkCrossfadeDuration = 0.80;

    // Right-hand heavy paint-bucket carrying pose state (smoothly blended via quintic ease!)
    this.isCarryingRightHand = false;
    this._carryBlend = 0;

    // Drunk idle cycle state with live dual-clip quintic crossfading (zero snap between idles!)
    this._idleClipKey = 'drunk-idle';
    this._idleAnimTime = 0;
    this._idleClipOrder = ['drunk-idle', 'drunk-idle-var1', 'drunk-idle-var2'];
    this._idleClipIdx = 0;
    this._prevIdleClipKey = null;
    this._prevIdleAnimTime = 0;
    this._idleCrossfadeTimer = 0;
    this._idleCrossfadeDuration = 0.90;

    // Pelvis-relative quintic pose-to-pose smooth tween buffer (zero rubber-banding or snaps!)
    this._tweenActive = false;
    this._tweenTimer = 0;
    this._tweenDuration = 0.52;
    this._tweenFromPelvis = new THREE.Vector3();
    this._tweenFromPos = {};
    this._tweenFromQuat = {};

    this._standUpPosStart = {};
    this._standUpQuatStart = {};
    this._standUpPosEnd = {};
    this._standUpQuatEnd = {};
    this._standUpPosCurr = {};
    this._standUpQuatCurr = {};
    for (const name of PART_ORDER) {
      this._tweenFromPos[name] = new THREE.Vector3();
      this._tweenFromQuat[name] = new THREE.Quaternion();
      this._standUpPosStart[name] = new THREE.Vector3();
      this._standUpQuatStart[name] = new THREE.Quaternion();
      this._standUpPosEnd[name] = new THREE.Vector3();
      this._standUpQuatEnd[name] = new THREE.Quaternion();
      this._standUpPosCurr[name] = new THREE.Vector3();
      this._standUpQuatCurr[name] = new THREE.Quaternion();
    }

    this.standGroundPos = new THREE.Vector3(0, 0, 0);
    this.standYaw = 0;
    this.standQuat = new THREE.Quaternion();
    this._simTime = 0;
    this._protectLevel = 0;
    this._curlLevel = 0;
    this._guardTimer = 0;
    this._impactCurlTimer = 0;
    this._clutchTimer = 0;
    this._clutchPart = null;
    this._airPedalAmp = 0;
    this._rollCooldown = 0;
    // Active-ragdoll neuroscience & motor-control reflex state (Cacciatore 2024; Llobera & Charbonnier 2023)
    this._neuralTone = 1.0;
    this._impactCompliance = 0;
    this._parachuteLevel = 0;
    this._vestibPitch = 0;
    this._vestibYaw = 0;
    this._vestibRoll = 0;
    this._paraShLY = 0;
    this._paraShLZ = 0;
    this._paraElbL = 0.42;
    this._paraShRY = 0;
    this._paraShRZ = 0;
    this._paraElbR = 0.42;
    this._paraWristExt = 0;

    // Reactive glancing-hit stumble & pre-impact threat flinch state
    this._stumbleTimer = 0;
    this._stumbleIntensity = 0;
    this._stumbleCompliance = 0;
    this._stumbleDir = new THREE.Vector3(0, 0, 0);
    this._stumbleHitPart = null;
    this._stumblePhase = 0;
    this._stumbleCooldown = 0;
    this._stumbleSideBias = 0; // +1 left grazed, -1 right grazed
    this._flinchLevel = 0;
    this._flinchSide = 0; // +1 threat on left, -1 threat on right
    this._prevThreatDist = 99.0;

    this._peakSpeed = 0;
    this._maxDistance = 0;
    this._lastImpactSpeed = 0;
    this.totalDistanceRan = 0;
    this._wasWalkingBeforeBalance = false;
    this.usePhysicsLocomotion = false; // Option B: Hybrid Euphoria + Mocap Gait (full human strides + live physics reactivity!)
    this._wetnessSampler = null;
    this._clutchTimer = 0;
    this._clutchPart = null;
    this._airPedalPhase = 0;
    this._rollCooldown = 0;

    this._buildRig();
    this.partList = Object.values(this.parts);
    this._poseSnapFresh = false;
    this.euphoria = new EuphoriaBalanceAI(this);

    // Sync skeleton in unrotated rest pose so SoftBody computes exact symmetric flesh weights
    this._syncSkeletonBones(1.0);
    this.softBody = (options.enableSoftBody ?? true)
      ? new SoftBodyFleshPhysics(this, this.gravityY)
      : null;

    this._initEyeSystem();

    const startPos = options.standPosition || new THREE.Vector3(0, 0, 0);
    const startYaw = options.standYaw ?? 0;
    this.standUp(startPos, startYaw);
  }

  setStandUpClips(clips) {
    this.standUpClips = { ...this.standUpClips, ...clips };
    if (this.standUpClips['drunk-idle']) {
      this._idleClipKey = 'drunk-idle';
      this._idleClipOrder = ['drunk-idle', 'drunk-idle-var1', 'drunk-idle-var2'];
      this._idleClipIdx = 0;
    } else if (this.standUpClips['loco-idle']) {
      this._idleClipKey = 'loco-idle';
      this._idleClipOrder = ['loco-idle'];
      this._idleClipIdx = 0;
    }
  }

  getFkEdges() {
    return this._fkEdges;
  }

  _setState(newState) {
    if (this.state === newState) return;
    this.state = newState;
    this.isStanding = newState === 'standing';
    if (this.onStateChange) this.onStateChange(newState, this._activeClipType);
  }

  _initEyeSystem() {
    const lEye = this.bones['CC_Base_L_Eye'] || this.bones['LeftEye'] || null;
    const rEye = this.bones['CC_Base_R_Eye'] || this.bones['RightEye'] || null;
    const jawBone = this.bones['CC_Base_JawRoot'] || null;

    // Seat CC3 teeth bones 4.5mm deeper into the oral cavity (local -X = world -Z) so teeth never clip through closed lips!
    const tUpper = this.bones['CC_Base_Teeth01'];
    const tLower = this.bones['CC_Base_Teeth02'];
    if (tUpper) {
      tUpper.position.x -= 0.45;
      tUpper.scale.setScalar(0.94);
    }
    if (tLower) {
      tLower.position.x -= 0.45;
      tLower.scale.setScalar(0.94);
    }

    this.eyeState = {
      leftEyeBone: lEye,
      rightEyeBone: rEye,
      jawBone,
      leftRestQuat: lEye ? lEye.quaternion.clone() : null,
      rightRestQuat: rEye ? rEye.quaternion.clone() : null,
      jawRestQuat: jawBone ? jawBone.quaternion.clone() : null,
      faceMeshes: [],
      yaw: 0,
      pitch: 0.04,
      targetYaw: 0,
      targetPitch: 0.04,
      saccadeTimer: 0.5,
      blinkWeight: 0,
      squintWeight: 0,
      wideWeight: 0,
      browDropWeight: 0,
      browRaiseWeight: 0,
      mouthOpenWeight: 0,
      nextBlinkTimer: 1.0 + Math.random() * 1.4,
      blinkPhase: -1,
      impactHoldTimer: 0,
      impactStrength: 0,
      _qYaw: new THREE.Quaternion(),
      _qPitch: new THREE.Quaternion(),
      _qJaw: new THREE.Quaternion(),
      _tmpVec: new THREE.Vector3(),
      _tmpHeadQuat: new THREE.Quaternion(),
    };

    this.model.traverse((obj) => {
      if (obj.isMesh && obj.morphTargetDictionary && obj.morphTargetInfluences) {
        const dict = obj.morphTargetDictionary;
        if (dict.Eye_Blink_L !== undefined || dict.Eye_Blink_R !== undefined) {
          this.eyeState.faceMeshes.push({ mesh: obj, dict });
        }
      }
    });
  }

  _collectFingerBones() {
    const fingerSpecs = [
      { key: 'Thumb', curlMul: 0.38, splayDir: 1.0, phase: 0.0 },
      { key: 'Index', curlMul: 0.68, splayDir: 0.60, phase: 1.1 },
      { key: 'Middle', curlMul: 0.80, splayDir: 0.05, phase: 2.2 },
      { key: 'Ring', curlMul: 0.90, splayDir: -0.50, phase: 3.4 },
      { key: 'Pinky', curlMul: 0.98, splayDir: -0.90, phase: 4.6 },
    ];
    for (const side of ['Left', 'Right']) {
      const sideKey = side.toLowerCase();
      const sideSign = side === 'Left' ? 1 : -1;
      for (const spec of fingerSpecs) {
        for (let seg = 1; seg <= 3; seg++) {
          const boneName = `mixamorig12${side}Hand${spec.key}${seg}`;
          const bone = this.bones[boneName];
          if (!bone) continue;
          const segWeight = seg === 1 ? 1.0 : seg === 2 ? 0.68 : 0.25;
          this.fingerBones[sideKey].push({
            bone,
            restQuat: this.restLocalQuats[boneName].clone(),
            curlMul: spec.curlMul * segWeight,
            splayMul: seg === 1 ? spec.splayDir * sideSign : 0,
            phase: spec.phase + seg * 0.4,
          });
        }
      }
    }
  }

  _getBoneWorldPos(name) {
    const b = this.bones[name];
    if (!b) throw new Error(`Missing bone: ${name}`);
    return new THREE.Vector3().setFromMatrixPosition(b.matrixWorld);
  }

  _getBoneWorldQuat(name) {
    const b = this.bones[name];
    if (!b) throw new Error(`Missing bone: ${name}`);
    const q = new THREE.Quaternion();
    b.getWorldQuaternion(q);
    return q;
  }

  _buildRig() {
    const R = this.RAPIER;
    const p = (name) => this._getBoneWorldPos(name);

    const pHips = p('mixamorig12Hips');
    const pSpine = p('mixamorig12Spine');
    const pSpine2 = p('mixamorig12Spine2');
    const pHead = p('mixamorig12Head');
    const pNeck = this.bones.mixamorig12Neck
      ? p('mixamorig12Neck')
      : pSpine2.clone().lerp(pHead, 0.72);

    const torsoSpan = Math.max(0.12, pHead.distanceTo(pHips));
    const sizeRatio = THREE.MathUtils.clamp(torsoSpan / 0.62, 0.35, 1.25);
    this.sizeRatio = sizeRatio;

    const pHeadTop = this.bones.mixamorig12HeadTop_End
      ? p('mixamorig12HeadTop_End')
      : pHead.clone().add(new THREE.Vector3(0, 0.19 * sizeRatio, 0.02 * sizeRatio));

    const pLArm = p('mixamorig12LeftArm');
    const pLFore = p('mixamorig12LeftForeArm');
    const pLHand = p('mixamorig12LeftHand');
    const pLTip = this.bones.mixamorig12LeftHandMiddle3
      ? p('mixamorig12LeftHandMiddle3').clone().add(new THREE.Vector3(0.025 * sizeRatio, -0.015 * sizeRatio, 0))
      : pLHand.clone().add(new THREE.Vector3(0.10 * sizeRatio, -0.05 * sizeRatio, 0));

    const pRArm = p('mixamorig12RightArm');
    const pRFore = p('mixamorig12RightForeArm');
    const pRHand = p('mixamorig12RightHand');
    const pRTip = this.bones.mixamorig12RightHandMiddle3
      ? p('mixamorig12RightHandMiddle3').clone().add(new THREE.Vector3(-0.025 * sizeRatio, -0.015 * sizeRatio, 0))
      : pRHand.clone().add(new THREE.Vector3(-0.10 * sizeRatio, -0.05 * sizeRatio, 0));

    const pLUpLeg = p('mixamorig12LeftUpLeg');
    const pLLeg = p('mixamorig12LeftLeg');
    const pLFoot = p('mixamorig12LeftFoot');
    const pLToe = this.bones.mixamorig12LeftToe_End
      ? p('mixamorig12LeftToe_End')
      : this.bones.mixamorig12LeftToeBase
        ? p('mixamorig12LeftToeBase').clone().add(new THREE.Vector3(0, 0, 0.04 * sizeRatio))
        : pLFoot.clone().add(new THREE.Vector3(0, -0.04 * sizeRatio, 0.16 * sizeRatio));

    const pRUpLeg = p('mixamorig12RightUpLeg');
    const pRLeg = p('mixamorig12RightLeg');
    const pRFoot = p('mixamorig12RightFoot');
    const pRToe = this.bones.mixamorig12RightToe_End
      ? p('mixamorig12RightToe_End')
      : this.bones.mixamorig12RightToeBase
        ? p('mixamorig12RightToeBase').clone().add(new THREE.Vector3(0, 0, 0.04 * sizeRatio))
        : pRFoot.clone().add(new THREE.Vector3(0, -0.04 * sizeRatio, 0.16 * sizeRatio));

    // Measure actual bind-pose arm elevation for A-pose <-> T-pose retargeting & natural standing pose
    const lArmDir = pLFore.clone().sub(pLArm);
    const rArmDir = pRFore.clone().sub(pRArm);
    this.restArmElevL = Math.atan2(lArmDir.y, Math.max(0.01, lArmDir.x));
    this.restArmElevR = Math.atan2(rArmDir.y, Math.max(0.01, -rArmDir.x));
    this._standArmDrop = Math.max(0.35, 1.36 + this.restArmElevL);
    this._standElbowBend = 0.22;

    this._modelAnchors = {
      pHips: pHips.clone(),
      pLArm: pLArm.clone(),
      pLFore: pLFore.clone(),
      pLHand: pLHand.clone(),
      pRArm: pRArm.clone(),
      pRFore: pRFore.clone(),
      pRHand: pRHand.clone(),
    };

    // Anthropometric segment masses & soft-tissue damping based on de Leva (1996) / Winter (2009)
    // scaled down 35% (~56.0 kg total: ~48.5% trunk, ~7.0% head+neck, ~9.8% arms, ~34.7% legs).
    const segmentSpecs = [
      {
        name: 'pelvis',
        boneName: 'mixamorig12Hips',
        start: pHips.clone().add(new THREE.Vector3(0, -0.055 * sizeRatio, 0)),
        end: pSpine.clone().add(new THREE.Vector3(0, 0.035 * sizeRatio, 0)),
        radius: 0.125 * sizeRatio,
        box: { hx: 0.132 * sizeRatio, hy: 0.062 * sizeRatio, hz: 0.102 * sizeRatio, r: 0.028 * sizeRatio, offset: [0, 0, 0.012 * sizeRatio] },
        mass: 7.67,
        angDamp: 0.85,
      },
      {
        name: 'abdomen',
        boneName: 'mixamorig12Spine',
        start: pSpine.clone(),
        end: pSpine2.clone(),
        radius: 0.136 * sizeRatio,
        box: { hx: 0.136 * sizeRatio, hy: 0.078 * sizeRatio, hz: 0.118 * sizeRatio, r: 0.030 * sizeRatio, offset: [0, 0, 0.022 * sizeRatio] },
        mass: 8.19,
        angDamp: 0.85,
      },
      {
        name: 'chest',
        boneName: 'mixamorig12Spine2',
        start: pSpine2.clone(),
        end: pNeck.clone().add(new THREE.Vector3(0, 0.02 * sizeRatio, 0)),
        radius: 0.140 * sizeRatio,
        box: { hx: 0.152 * sizeRatio, hy: 0.095 * sizeRatio, hz: 0.108 * sizeRatio, r: 0.030 * sizeRatio, offset: [0, 0.006 * sizeRatio, 0.012 * sizeRatio] },
        mass: 11.31,
        angDamp: 0.85,
      },
      {
        name: 'head',
        boneName: 'mixamorig12Head',
        start: pHead.clone().add(new THREE.Vector3(0, -0.02 * sizeRatio, 0)),
        end: pHeadTop.clone().lerp(pHead, 0.06),
        radius: 0.094 * sizeRatio,
        offset: [0, 0, 0.018 * sizeRatio],
        mass: 3.90,
        angDamp: 1.35,
      },
      {
        name: 'leftUpperArm',
        boneName: 'mixamorig12LeftArm',
        start: pLArm.clone(),
        end: pLFore.clone(),
        radius: 0.056 * sizeRatio,
        mass: 1.50,
        angDamp: 1.95,
      },
      {
        name: 'leftForeArm',
        boneName: 'mixamorig12LeftForeArm',
        start: pLFore.clone(),
        end: pLHand.clone(),
        radius: 0.045 * sizeRatio,
        mass: 0.90,
        angDamp: 1.55,
      },
      {
        name: 'leftHand',
        boneName: 'mixamorig12LeftHand',
        start: pLHand.clone(),
        end: pLHand.clone().lerp(pLTip, 0.85),
        radius: 0.034 * sizeRatio,
        box: { hx: 0.044 * sizeRatio, hy: 0.016 * sizeRatio, hz: 0.032 * sizeRatio, r: 0.010 * sizeRatio, offset: [0, 0, 0] },
        mass: 0.34,
        angDamp: 2.45,
      },
      {
        name: 'rightUpperArm',
        boneName: 'mixamorig12RightArm',
        start: pRArm.clone(),
        end: pRFore.clone(),
        radius: 0.056 * sizeRatio,
        mass: 1.50,
        angDamp: 1.95,
      },
      {
        name: 'rightForeArm',
        boneName: 'mixamorig12RightForeArm',
        start: pRFore.clone(),
        end: pRHand.clone(),
        radius: 0.045 * sizeRatio,
        mass: 0.90,
        angDamp: 1.55,
      },
      {
        name: 'rightHand',
        boneName: 'mixamorig12RightHand',
        start: pRHand.clone(),
        end: pRHand.clone().lerp(pRTip, 0.85),
        radius: 0.034 * sizeRatio,
        box: { hx: 0.044 * sizeRatio, hy: 0.016 * sizeRatio, hz: 0.032 * sizeRatio, r: 0.010 * sizeRatio, offset: [0, 0, 0] },
        mass: 0.34,
        angDamp: 2.45,
      },
      {
        name: 'leftThigh',
        boneName: 'mixamorig12LeftUpLeg',
        start: pLUpLeg.clone(),
        end: pLLeg.clone(),
        radius: 0.084 * sizeRatio,
        mass: 6.70,
        angDamp: 1.05,
      },
      {
        name: 'leftShin',
        boneName: 'mixamorig12LeftLeg',
        start: pLLeg.clone(),
        end: pLFoot.clone(),
        radius: 0.058 * sizeRatio,
        mass: 2.40,
        angDamp: 1.20,
      },
      {
        name: 'leftFoot',
        boneName: 'mixamorig12LeftFoot',
        start: pLFoot.clone().add(new THREE.Vector3(0, -0.015 * sizeRatio, -0.02 * sizeRatio)),
        end: pLToe.clone().add(new THREE.Vector3(0, 0.01 * sizeRatio, 0.02 * sizeRatio)),
        radius: 0.044 * sizeRatio,
        box: { hx: 0.046 * sizeRatio, hy: 0.022 * sizeRatio, hz: 0.112 * sizeRatio, r: 0.010 * sizeRatio, offset: [0, -0.008 * sizeRatio, 0.012 * sizeRatio] },
        mass: 0.75,
        angDamp: 1.85,
      },
      {
        name: 'rightThigh',
        boneName: 'mixamorig12RightUpLeg',
        start: pRUpLeg.clone(),
        end: pRLeg.clone(),
        radius: 0.084 * sizeRatio,
        mass: 6.70,
        angDamp: 1.05,
      },
      {
        name: 'rightShin',
        boneName: 'mixamorig12RightLeg',
        start: pRLeg.clone(),
        end: pRFoot.clone(),
        radius: 0.058 * sizeRatio,
        mass: 2.40,
        angDamp: 1.20,
      },
      {
        name: 'rightFoot',
        boneName: 'mixamorig12RightFoot',
        start: pRFoot.clone().add(new THREE.Vector3(0, -0.015 * sizeRatio, -0.02 * sizeRatio)),
        end: pRToe.clone().add(new THREE.Vector3(0, 0.01 * sizeRatio, 0.02 * sizeRatio)),
        radius: 0.044 * sizeRatio,
        box: { hx: 0.046 * sizeRatio, hy: 0.022 * sizeRatio, hz: 0.112 * sizeRatio, r: 0.010 * sizeRatio, offset: [0, -0.008 * sizeRatio, 0.012 * sizeRatio] },
        mass: 0.75,
        angDamp: 1.85,
      },
    ];

    let minFootBottomY = Infinity;
    for (const spec of segmentSpecs) {
      if (spec.name === 'leftFoot' || spec.name === 'rightFoot') {
        const midY = (spec.start.y + spec.end.y) * 0.5;
        const bottomY = midY + spec.box.offset[1] - (spec.box.hy + spec.box.r);
        if (bottomY < minFootBottomY) minFootBottomY = bottomY;
      }
    }
    this.groundLift = -minFootBottomY + 0.003;

    const debugMat = new THREE.MeshBasicMaterial({
      color: 0x00e5ff,
      wireframe: true,
      transparent: true,
      opacity: 0.55,
    });

    for (const spec of segmentSpecs) {
      const dir = spec.end.clone().sub(spec.start);
      const length = dir.length();
      const mid = spec.start.clone().add(spec.end).multiplyScalar(0.5);
      const restBodyPos = new THREE.Vector3(mid.x, mid.y + this.groundLift, mid.z);
      const capsuleQuat = buildCapsuleQuaternion(dir);
      const halfHeight = Math.max(0.015, length * 0.5 - spec.radius * 0.42);

      const isFoot = spec.name === 'leftFoot' || spec.name === 'rightFoot';
      const rbDesc = R.RigidBodyDesc.dynamic()
        .setTranslation(restBodyPos.x, restBodyPos.y, restBodyPos.z)
        .setRotation({ x: 0, y: 0, z: 0, w: 1 })
        .setLinearDamping(0.10)
        .setAngularDamping(spec.angDamp ?? 1.25)
        .setCcdEnabled(true)
        .setSoftCcdPrediction(spec.radius * 2.5)
        .setAdditionalSolverIterations(6)
        .setCanSleep(false);

      const body = this.world.createRigidBody(rbDesc);

      const membership = COLLISION_BITS[spec.name];
      const filter = buildFilterMask(spec.name);

      let colDesc;
      const dbgWrapper = new THREE.Group();
      let standHalfExtentY = spec.radius;

      if (spec.box) {
        const b = spec.box;
        standHalfExtentY = (b.hy + b.r) - b.offset[1];
        colDesc = R.ColliderDesc.roundCuboid(b.hx, b.hy, b.hz, b.r)
          .setTranslation(b.offset[0], b.offset[1], b.offset[2]);
        const dbgGeo = new THREE.BoxGeometry((b.hx + b.r) * 2, (b.hy + b.r) * 2, (b.hz + b.r) * 2);
        const dbgMesh = new THREE.Mesh(dbgGeo, debugMat);
        dbgMesh.position.set(b.offset[0], b.offset[1], b.offset[2]);
        dbgWrapper.add(dbgMesh);
      } else {
        const off = spec.offset || [0, 0, 0];
        colDesc = R.ColliderDesc.capsule(halfHeight, spec.radius)
          .setTranslation(off[0], off[1], off[2])
          .setRotation({ x: capsuleQuat.x, y: capsuleQuat.y, z: capsuleQuat.z, w: capsuleQuat.w });
        const dbgGeo = new THREE.CapsuleGeometry(spec.radius, halfHeight * 2, 6, 10);
        const dbgMesh = new THREE.Mesh(dbgGeo, debugMat);
        dbgMesh.position.set(off[0], off[1], off[2]);
        dbgMesh.quaternion.copy(capsuleQuat);
        dbgWrapper.add(dbgMesh);
      }

      // Biological soft-tissue & clothing collision properties (~95% energy absorbed via tissue hysteresis)
      colDesc
        .setMass(spec.mass)
        .setFriction(isFoot ? 0.95 : 0.68)
        .setRestitution(0.04)
        .setRestitutionCombineRule(R.CoefficientCombineRule.Min)
        .setCollisionGroups(makeCollisionGroups(membership, filter))
        .setActiveEvents(R.ActiveEvents.COLLISION_EVENTS);

      const collider = this.world.createCollider(colDesc, body);
      this.colliderToPart.set(collider.handle, spec.name);

      const boneWorldQuat0 = this._getBoneWorldQuat(spec.boneName);
      const boneWorldPos0 = this._getBoneWorldPos(spec.boneName);
      const bodyToBoneQuat = boneWorldQuat0.clone();
      const bodyToBonePosLocal = boneWorldPos0.clone().sub(mid);

      // True principal inertia estimation (using minimum principal axis for unconditionally stable PD torque scaling,
      // preventing high-frequency explicit-Euler vibration on light distal segments like hands & feet!)
      let inertiaEst;
      if (spec.box) {
        const ax = spec.box.hx + spec.box.r;
        const ay = spec.box.hy + spec.box.r;
        const az = spec.box.hz + spec.box.r;
        const ix = (spec.mass / 3.0) * (ay * ay + az * az);
        const iy = (spec.mass / 3.0) * (ax * ax + az * az);
        const iz = (spec.mass / 3.0) * (ax * ax + ay * ay);
        inertiaEst = Math.max(0.00035, Math.min(ix, iy, iz));
      } else {
        // Capsule axial inertia (~0.45 m r^2) is the smallest principal axis; blend slightly toward transverse for limb tracking
        const iAxial = spec.mass * 0.45 * spec.radius * spec.radius;
        const iTrans = spec.mass * (0.25 * spec.radius * spec.radius + 0.33 * halfHeight * halfHeight);
        inertiaEst = Math.max(0.0008, Math.min(iTrans, iAxial * 1.35));
      }

      this.debugGroup.add(dbgWrapper);

      this.parts[spec.name] = {
        name: spec.name,
        boneName: spec.boneName,
        body,
        collider,
        radius: spec.radius,
        halfHeight,
        standHalfExtentY,
        mass: spec.mass,
        inertiaEst,
        modelMid: mid.clone(),
        restBodyPos: restBodyPos.clone(),
        prevPos: restBodyPos.clone(),
        prevQuat: new THREE.Quaternion(0, 0, 0, 1),
        currPos: restBodyPos.clone(),
        currQuat: new THREE.Quaternion(0, 0, 0, 1),
        bodyToBoneQuat,
        bodyToBonePosLocal,
        debugMesh: dbgWrapper,
      };
    }

    const toLocalAnchor = (partName, worldPointInModelSpace) => {
      const part = this.parts[partName];
      return {
        x: worldPointInModelSpace.x - part.modelMid.x,
        y: worldPointInModelSpace.y - part.modelMid.y,
        z: worldPointInModelSpace.z - part.modelMid.z,
      };
    };

    const recordFkEdge = (parentName, childName, a1, a2) => {
      this._fkEdges.push({
        parent: parentName,
        child: childName,
        a1: new THREE.Vector3(a1.x, a1.y, a1.z),
        a2: new THREE.Vector3(a2.x, a2.y, a2.z),
      });
    };

    const LOCKED_TRANSLATION = R.JointAxesMask.LinX | R.JointAxesMask.LinY | R.JointAxesMask.LinZ;
    const qIdentityRaw = R.RotationOps.intoRaw({ x: 0, y: 0, z: 0, w: 1 });

    this._bioJoints = [];

    const addAnatomical3DofJoint = (parentName, childName, anchorModelPos, limits) => {
      const a1 = toLocalAnchor(parentName, anchorModelPos);
      const a2 = toLocalAnchor(childName, anchorModelPos);
      recordFkEdge(parentName, childName, a1, a2);
      const jd = R.JointData.generic(a1, a2, { x: 1, y: 0, z: 0 }, LOCKED_TRANSLATION);
      const joint = this.world.createImpulseJoint(
        jd,
        this.parts[parentName].body,
        this.parts[childName].body,
        true
      );
      joint.setContactsEnabled(false);
      joint.rawSet.jointSetFrameX1(joint.handle, qIdentityRaw);
      joint.rawSet.jointSetFrameX2(joint.handle, qIdentityRaw);
      joint.rawSet.jointSetLimits(joint.handle, R.JointAxis.AngX, limits.x[0], limits.x[1]);
      joint.rawSet.jointSetLimits(joint.handle, R.JointAxis.AngY, limits.y[0], limits.y[1]);
      joint.rawSet.jointSetLimits(joint.handle, R.JointAxis.AngZ, limits.z[0], limits.z[1]);
      const damp = limits.damping ?? 3.0;
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngX, 0.0, damp);
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngY, 0.0, damp);
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngZ, 0.0, damp);
      this.joints.push(joint);
      this._bioJoints.push({
        type: '3dof',
        parentName,
        childName,
        x: limits.x,
        y: limits.y,
        z: limits.z,
        kLig: limits.kLig ?? 26.0,
        cLig: limits.cLig ?? 4.0,
      });
      return joint;
    };

    const addAnatomicalHingeJoint = (parentName, childName, anchorModelPos, axis, minAngle, maxAngle, damping = 2.0, kLig = 24.0, cLig = 3.5) => {
      const a1 = toLocalAnchor(parentName, anchorModelPos);
      const a2 = toLocalAnchor(childName, anchorModelPos);
      recordFkEdge(parentName, childName, a1, a2);
      const jd = R.JointData.revolute(a1, a2, axis);
      const joint = this.world.createImpulseJoint(
        jd,
        this.parts[parentName].body,
        this.parts[childName].body,
        true
      );
      joint.setContactsEnabled(false);
      joint.setLimits(minAngle, maxAngle);
      joint.configureMotorVelocity(0.0, damping);
      this.joints.push(joint);
      this._bioJoints.push({
        type: 'hinge',
        parentName,
        childName,
        axis: new THREE.Vector3(axis.x, axis.y, axis.z).normalize(),
        min: minAngle,
        max: maxAngle,
        kLig,
        cLig,
      });
      return joint;
    };

    // AAOS (American Academy of Orthopaedic Surgeons) anatomical joint ROM limits & ligament stiffnesses
    const shDownLimit = Math.max(0.95, this._standArmDrop + 0.14);
    const shUpLimit = Math.min(1.62, 1.15 - this.restArmElevL);

    // Lumbar spine: extension -22°, flexion +38°, restricted facet axial twist ±12.5°, lateral bend ±20°
    this.namedJoints.lumbar = addAnatomical3DofJoint('pelvis', 'abdomen', pSpine, {
      x: [-0.38, 0.66],
      y: [-0.22, 0.22],
      z: [-0.35, 0.35],
      damping: 9.5,
      kLig: 68.0,
      cLig: 10.5,
    });
    // Thoracic spine: ribcage-limited extension -15°, flexion +34°, primary trunk axial rotation ±32°, lateral ±20°
    this.namedJoints.thoracic = addAnatomical3DofJoint('abdomen', 'chest', pSpine2, {
      x: [-0.26, 0.60],
      y: [-0.56, 0.56],
      z: [-0.35, 0.35],
      damping: 10.5,
      kLig: 74.0,
      cLig: 11.5,
    });
    // Cervical spine (neck): extension -41°, flexion +45°, yaw ±68°, lateral tilt ±37°
    this.namedJoints.neck = addAnatomical3DofJoint('chest', 'head', pNeck.clone().lerp(pHead, 0.45), {
      x: [-0.72, 0.78],
      y: [-1.18, 1.18],
      z: [-0.64, 0.64],
      damping: 3.4,
      kLig: 9.0,
      cLig: 1.4,
    });
    // Glenohumeral shoulders: int/ext rotation [-66°,+72°], horiz. flexion 87° / extension 37°, add/abduction
    this.namedJoints.leftShoulder = addAnatomical3DofJoint('chest', 'leftUpperArm', pLArm, {
      x: [-1.15, 1.25],
      y: [-1.52, 0.65],
      z: [-shDownLimit, shUpLimit],
      damping: 6.5,
      kLig: 16.0,
      cLig: 2.2,
    });
    this.namedJoints.rightShoulder = addAnatomical3DofJoint('chest', 'rightUpperArm', pRArm, {
      x: [-1.15, 1.25],
      y: [-0.65, 1.52],
      z: [-shUpLimit, shDownLimit],
      damping: 6.5,
      kLig: 16.0,
      cLig: 2.2,
    });
    // Elbows (humeroulnar hinge): 1°..142° flexion, zero hyperextension
    this.namedJoints.leftElbow = addAnatomicalHingeJoint('leftUpperArm', 'leftForeArm', pLFore, { x: 0, y: -1, z: 0 }, 0.02, 2.48, 3.6, 5.5, 0.85);
    this.namedJoints.rightElbow = addAnatomicalHingeJoint('rightUpperArm', 'rightForeArm', pRFore, { x: 0, y: 1, z: 0 }, 0.02, 2.48, 3.6, 5.5, 0.85);
    // Wrists (radiocarpal + distal radioulnar): allow up to 82° dorsiflexion so palms press completely flat on floor during stand-up!
    this.namedJoints.leftWrist = addAnatomical3DofJoint('leftForeArm', 'leftHand', pLHand, {
      x: [-0.98, 0.98],
      y: [-0.42, 0.58],
      z: [-1.42, 1.42],
      damping: 0.55,
      kLig: 0.40,
      cLig: 0.06,
    });
    this.namedJoints.rightWrist = addAnatomical3DofJoint('rightForeArm', 'rightHand', pRHand, {
      x: [-0.98, 0.98],
      y: [-0.58, 0.42],
      z: [-1.42, 1.42],
      damping: 0.55,
      kLig: 0.40,
      cLig: 0.06,
    });
    // Hips (acetabulofemoral): flexion 119° / extension 20.5°, int 33° / ext 41° rot, adduction 18° / abduction 46°
    this.namedJoints.leftHip = addAnatomical3DofJoint('pelvis', 'leftThigh', pLUpLeg, {
      x: [-2.08, 0.36],
      y: [-0.58, 0.72],
      z: [-0.32, 0.80],
      damping: 7.0,
      kLig: 48.0,
      cLig: 6.5,
    });
    this.namedJoints.rightHip = addAnatomical3DofJoint('pelvis', 'rightThigh', pRUpLeg, {
      x: [-2.08, 0.36],
      y: [-0.72, 0.58],
      z: [-0.80, 0.32],
      damping: 7.0,
      kLig: 48.0,
      cLig: 6.5,
    });
    // Knees (tibiofemoral hinge): 0°..139° flexion, zero hyperextension
    this.namedJoints.leftKnee = addAnatomicalHingeJoint('leftThigh', 'leftShin', pLLeg, { x: 1, y: 0, z: 0 }, 0.0, 2.42, 3.4, 18.0, 2.6);
    this.namedJoints.rightKnee = addAnatomicalHingeJoint('rightThigh', 'rightShin', pRLeg, { x: 1, y: 0, z: 0 }, 0.0, 2.42, 3.4, 18.0, 2.6);
    // Ankles (talocrural + subtalar): dorsiflexion -24° / plantarflexion +47°, yaw ±14°, inversion 28° / eversion 15° (mirrored)
    this.namedJoints.leftAnkle = addAnatomical3DofJoint('leftShin', 'leftFoot', pLFoot, {
      x: [-0.42, 0.82],
      y: [-0.24, 0.24],
      z: [-0.48, 0.26],
      damping: 1.5,
      kLig: 2.2,
      cLig: 0.32,
    });
    this.namedJoints.rightAnkle = addAnatomical3DofJoint('rightShin', 'rightFoot', pRFoot, {
      x: [-0.42, 0.82],
      y: [-0.24, 0.24],
      z: [-0.26, 0.48],
      damping: 1.5,
      kLig: 2.2,
      cLig: 0.32,
    });

    qIdentityRaw.free();
  }

  /**
   * Registers circular XZ floor obstacles ({ x, z, radius }) that the Old Man steers around
   * instead of walking into or climbing over (e.g. paint tables and gantry legs).
   */
  setObstacles(obstacles) {
    this._navObstacles = Array.isArray(obstacles) ? obstacles : [];
  }

  /**
   * Registers a `(wx, wz) => wetness (0..1)` sampler from PaintSystem so Euphoria locomotion
   * can dynamically slip on thick wet paint puddles!
   */
  setWetnessSampler(fn) {
    this._wetnessSampler = typeof fn === 'function' ? fn : null;
  }

  /**
   * Optional surface height sampler `(wx, wz) => y` (in meters) for elevated platforms/stages.
   * Defaults to `0` (flat studio floor) when unset.
   */
  setGroundHeightSampler(fn) {
    this._groundHeightSampler = typeof fn === 'function' ? fn : null;
  }

  /**
   * Optional moving-platform velocity sampler `(wx, wz) => ({ vx, vz, omegaY }) | null`.
   * Lets guided stand-up & running PD controllers damp relative to a spinning/moving stage
   * instead of world-zero (prevents legs lagging/dragging behind the torso at high RPM!).
   */
  setSurfaceVelocitySampler(fn) {
    this._surfaceVelocitySampler = typeof fn === 'function' ? fn : null;
  }

  _getGroundY(wx, wz) {
    return this._groundHeightSampler ? this._groundHeightSampler(wx, wz) : 0;
  }

  _offsetPoseY(posMap, dy) {
    if (!dy) return;
    for (let i = 0; i < PART_ORDER.length; i++) {
      posMap[PART_ORDER[i]].y += dy;
    }
  }

  /**
   * Instantly places the old man upright on his feet at `groundPos` facing `yaw`
   * and records that spot as his home point of impact to walk back to.
   */
  standUp(groundPos = this.standGroundPos, yaw = this.standYaw) {
    this.standGroundPos.set(groundPos.x, groundPos.y, groundPos.z);
    this.standYaw = yaw;
    this.homeGroundPos.copy(this.standGroundPos);
    this.homeYaw = yaw;
    this.standQuat.setFromAxisAngle(_vYAxis, yaw);
    this._activeClip = null;
    this._activeClipType = null;
    this._prevIdleClipKey = null;
    this.isCarryingRightHand = false;
    this._carryBlend = 0;
    this._settleTimer = 0;
    if (this.euphoria) this.euphoria.reset();
    this._wasWalkingBeforeBalance = false;
    this._setState('standing');

    this._guardTimer = 0;
    this._impactCurlTimer = 0;
    this._clutchTimer = 0;
    this._clutchPart = null;
    this._airPedalAmp = 0;
    this._rollCooldown = 0;
    this._protectLevel = 0;
    this._curlLevel = 0;
    this._neuralTone = 1.0;
    this._impactCompliance = 0;
    this._parachuteLevel = 0;
    this._vestibPitch = 0;
    this._vestibYaw = 0;
    this._vestibRoll = 0;
    this._stumbleTimer = 0;
    this._stumbleIntensity = 0;
    this._stumbleCompliance = 0;
    this._stumbleHitPart = null;
    this._stumblePhase = 0;
    this._stumbleCooldown = 0;
    this._stumbleSideBias = 0;
    this._flinchLevel = 0;
    this._flinchSide = 0;
    this._prevThreatDist = 99.0;
    this._peakSpeed = 0;
    this._maxDistance = 0;
    this._lastImpactSpeed = 0;
    this.totalDistanceRan = 0;
    this.handState.left.impactTimer = 0;
    this.handState.right.impactTimer = 0;

    if (this.eyeState) {
      this.eyeState.impactHoldTimer = 0;
      this.eyeState.impactStrength = 0;
      this.eyeState.blinkWeight = 0;
      this.eyeState.squintWeight = 0;
      this.eyeState.wideWeight = 0;
      this.eyeState.mouthOpenWeight = 0;
    }

    const { pLArm, pLFore, pLHand, pRArm, pRFore, pRHand } = this._modelAnchors;
    const armDrop = this._standArmDrop;
    const elbowBend = this._standElbowBend;

    const qShL = new THREE.Quaternion().setFromAxisAngle(_vZAxis, -armDrop);
    const qElL = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, -1, 0), elbowBend);
    const qForeL = qShL.clone().multiply(qElL);

    const qShR = new THREE.Quaternion().setFromAxisAngle(_vZAxis, armDrop);
    const qElR = new THREE.Quaternion().setFromAxisAngle(_vYAxis, elbowBend);
    const qForeR = qShR.clone().multiply(qElR);

    const pLForeNew = pLArm.clone().add(pLFore.clone().sub(pLArm).applyQuaternion(qShL));
    const pLHandNew = pLForeNew.clone().add(pLHand.clone().sub(pLFore).applyQuaternion(qForeL));
    const pRForeNew = pRArm.clone().add(pRFore.clone().sub(pRArm).applyQuaternion(qShR));
    const pRHandNew = pRForeNew.clone().add(pRHand.clone().sub(pRFore).applyQuaternion(qForeR));

    const poseOverrides = {
      leftUpperArm: {
        pos: pLArm.clone().add(this.parts.leftUpperArm.modelMid.clone().sub(pLArm).applyQuaternion(qShL)),
        quat: qShL,
      },
      leftForeArm: {
        pos: pLForeNew.clone().add(this.parts.leftForeArm.modelMid.clone().sub(pLFore).applyQuaternion(qForeL)),
        quat: qForeL,
      },
      leftHand: {
        pos: pLHandNew.clone().add(this.parts.leftHand.modelMid.clone().sub(pLHand).applyQuaternion(qForeL)),
        quat: qForeL,
      },
      rightUpperArm: {
        pos: pRArm.clone().add(this.parts.rightUpperArm.modelMid.clone().sub(pRArm).applyQuaternion(qShR)),
        quat: qShR,
      },
      rightForeArm: {
        pos: pRForeNew.clone().add(this.parts.rightForeArm.modelMid.clone().sub(pRFore).applyQuaternion(qForeR)),
        quat: qForeR,
      },
      rightHand: {
        pos: pRHandNew.clone().add(this.parts.rightHand.modelMid.clone().sub(pRHand).applyQuaternion(qForeR)),
        quat: qForeR,
      },
    };

    const qIdent = new THREE.Quaternion();
    const worldPos = new THREE.Vector3();
    const worldQuat = new THREE.Quaternion();

    for (const part of Object.values(this.parts)) {
      const ov = poseOverrides[part.name];
      const modelPos = ov ? ov.pos : part.modelMid;
      const modelQuat = ov ? ov.quat : qIdent;

      worldPos.copy(modelPos);
      worldPos.y += this.groundLift;
      worldPos.applyQuaternion(this.standQuat);
      worldPos.x += this.standGroundPos.x;
      worldPos.y += this.standGroundPos.y;
      worldPos.z += this.standGroundPos.z;

      worldQuat.copy(this.standQuat).multiply(modelQuat).normalize();

      part.body.setTranslation({ x: worldPos.x, y: worldPos.y, z: worldPos.z }, true);
      part.body.setRotation({ x: worldQuat.x, y: worldQuat.y, z: worldQuat.z, w: worldQuat.w }, true);
      part.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
      part.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
      part.prevPos.copy(worldPos);
      part.currPos.copy(worldPos);
      part.prevQuat.copy(worldQuat);
      part.currQuat.copy(worldQuat);

      if (part.name === 'leftFoot' || part.name === 'rightFoot') {
        part.collider.setFriction(0.95);
      }
    }

    this._standPelvisTarget = this.parts.pelvis.currPos.clone();
    this._idleClipIdx = 0;
    this._idleClipKey = this.standUpClips['drunk-idle'] ? 'drunk-idle' : (this.standUpClips['loco-idle'] ? 'loco-idle' : 'drunk-idle');
    this._idleAnimTime = 0;
    this._tweenActive = false;
    this._idleDampingSet = false;
    this._applyStandingJointMotors(0);

    if (this.softBody) {
      this.softBody.reset();
    }
    this.syncToVisuals(1.0);
  }

  /**
   * Smoothly engages or releases the natural right-arm heavy paint-tin carrying pose
   * (arm hanging down beside hip with fingers curled around the upright wire bail handle).
   */
  setCarryingRightHand(carrying) {
    this.isCarryingRightHand = !!carrying;
  }

  /**
   * Snapshots the live 16-body physical pose (pelvis-relative offsets + world quaternions)
   * as the start of a silky C2 quintic pose-to-pose tween with zero positional rubber-banding!
   */
  _startPoseTween(duration = 0.55) {
    const pelT = this.parts.pelvis.body.translation();
    this._tweenFromPelvis.set(pelT.x, pelT.y, pelT.z);
    for (let i = 0; i < PART_ORDER.length; i++) {
      const name = PART_ORDER[i];
      const b = this.parts[name].body;
      const t = b.translation();
      const r = b.rotation();
      this._tweenFromPos[name].set(t.x - pelT.x, t.y - pelT.y, t.z - pelT.z);
      this._tweenFromQuat[name].set(r.x, r.y, r.z, r.w).normalize();
    }
    this._tweenActive = true;
    this._tweenTimer = 0;
    this._tweenDuration = Math.max(0.16, duration);
  }

  /**
   * Snapshots the current blended animation output pose (pelvis-relative) for seamless mid-transition pivots!
   */
  _startPoseTweenFromCurrent(duration = 0.45) {
    const pel = this._standUpPosCurr.pelvis;
    this._tweenFromPelvis.copy(pel);
    for (let i = 0; i < PART_ORDER.length; i++) {
      const name = PART_ORDER[i];
      this._tweenFromPos[name].copy(this._standUpPosCurr[name]).sub(pel);
      this._tweenFromQuat[name].copy(this._standUpQuatCurr[name]).normalize();
    }
    this._tweenActive = true;
    this._tweenTimer = 0;
    this._tweenDuration = Math.max(0.16, duration);
  }

  /**
   * Applies pelvis-relative C2 quintic smoothstep tweening onto `_standUpPosCurr` / `_standUpQuatCurr`.
   * Limbs glide smoothly into the new clip while root translation continues fluidly without rubber-banding!
   */
  _applyPoseTween(dt) {
    if (!this._tweenActive) return;
    this._tweenTimer += dt;
    const u = THREE.MathUtils.clamp(this._tweenTimer / this._tweenDuration, 0, 1);
    // Quintic C2 smoothstep: zero velocity & zero acceleration jerk at both ends!
    const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

    // Blend pelvis height smoothly while letting horizontal motion stay responsive
    const targetPel = this._standUpPosCurr.pelvis;
    const pelBlendY = THREE.MathUtils.lerp(this._tweenFromPelvis.y, targetPel.y, s);
    const pelCurX = targetPel.x;
    const pelCurZ = targetPel.z;

    for (let i = 0; i < PART_ORDER.length; i++) {
      const name = PART_ORDER[i];
      const relX = this._standUpPosCurr[name].x - targetPel.x;
      const relY = this._standUpPosCurr[name].y - targetPel.y;
      const relZ = this._standUpPosCurr[name].z - targetPel.z;

      this._standUpPosCurr[name].set(
        pelCurX + THREE.MathUtils.lerp(this._tweenFromPos[name].x, relX, s),
        pelBlendY + THREE.MathUtils.lerp(this._tweenFromPos[name].y, relY, s),
        pelCurZ + THREE.MathUtils.lerp(this._tweenFromPos[name].z, relZ, s)
      );

      _qTmp1.copy(this._standUpQuatCurr[name]);
      if (this._tweenFromQuat[name].dot(_qTmp1) < 0) {
        _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
      }
      this._standUpQuatCurr[name].copy(this._tweenFromQuat[name]).slerp(_qTmp1, s).normalize();
    }

    if (u >= 1.0) {
      this._tweenActive = false;
    }
  }

  /**
   * Smoothly blends the Old Man's right arm down by his side into a natural heavy-bucket carrying pose
   * (with exact FK joint alignment from the live chest!) whenever holding a paint tin!
   */
  _applyRightHandCarryPose(dt) {
    const target = this.isCarryingRightHand ? 1.0 : 0.0;
    const rate = target > this._carryBlend ? 3.2 : 4.2;
    if (this._carryBlend < target) this._carryBlend = Math.min(target, this._carryBlend + dt * rate);
    else if (this._carryBlend > target) this._carryBlend = Math.max(target, this._carryBlend - dt * rate);

    if (this._carryBlend <= 0.001) return;

    const u = this._carryBlend;
    const cb = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

    // Derive heading directly from the current animated chest orientation
    const chestQ = this._standUpQuatCurr.chest;
    _vFwd.set(0, 0, 1).applyQuaternion(chestQ);
    const bodyYaw = Math.atan2(_vFwd.x, _vFwd.z);

    // Subtle weighted stride swing as he walks/runs carrying the heavy paint tin
    const strideSw = this.state === 'walking-back'
      ? Math.sin(this._walkPhase * 1.0) * 0.055 * Math.min(1.0, Math.abs(this._walkCurrentSpeed) * 0.65)
      : Math.sin(this._simTime * 1.6) * 0.015;

    // Right arm hangs down naturally beside hip with ~12° outward abduction (zero per-step allocations!)
    _qCarryBodyYaw.setFromAxisAngle(_vYAxis, bodyYaw);
    _qCarryArmDrop.setFromAxisAngle(_vZAxis, this._standArmDrop - 0.19);
    _qCarryArmSwing.setFromAxisAngle(_vXAxis, strideSw + 0.05);
    _qCarryUpper.copy(_qCarryBodyYaw).multiply(_qCarryArmSwing).multiply(_qCarryArmDrop).normalize();

    // Very gentle relaxed elbow bend (0.12 rad) pulled nearly straight by the weight of the paint tin
    _qCarryElbow.setFromAxisAngle(_vYAxis, 0.12);
    _qCarryFore.copy(_qCarryUpper).multiply(_qCarryElbow).normalize();

    const slerpInto = (partName, qTgt) => {
      _qTmp1.copy(qTgt);
      if (this._standUpQuatCurr[partName].dot(_qTmp1) < 0) {
        _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
      }
      this._standUpQuatCurr[partName].slerp(_qTmp1, cb).normalize();
    };
    slerpInto('rightUpperArm', _qCarryUpper);
    slerpInto('rightForeArm', _qCarryFore);
    slerpInto('rightHand', _qCarryFore);

    // Recompute exact FK positions for the right arm chain so shoulder, elbow & wrist anchors stay 0.000mm tight!
    for (let i = 0; i < this._fkEdges.length; i++) {
      const edge = this._fkEdges[i];
      if (
        edge.child === 'rightUpperArm' ||
        edge.child === 'rightForeArm' ||
        edge.child === 'rightHand'
      ) {
        _vTmp1.copy(edge.a1).applyQuaternion(this._standUpQuatCurr[edge.parent]);
        _vTmp2.copy(edge.a2).applyQuaternion(this._standUpQuatCurr[edge.child]);
        this._standUpPosCurr[edge.child]
          .copy(this._standUpPosCurr[edge.parent])
          .add(_vTmp1)
          .sub(_vTmp2);
      }
    }
  }

  /**
   * Engages Euphoria-style live physics Capture-Point balance, dynamic recovery stepping,
   * and arm windmilling when struck, shoved, or pulled off-balance.
   */
  beginBalancing(partName = 'chest', contactNorm = null, impactSpeed = 1.5) {
    if (this.state === 'ragdoll' || this.state === 'blending' || this.state === 'getting-up') return;
    if (this.state === 'walking-back') {
      this._wasWalkingBeforeBalance = true;
    }
    this._activeClip = null;
    this._activeClipType = null;
    this._prevIdleClipKey = null;
    this._settleTimer = 0;
    this.euphoria.engageBalance(partName, contactNorm, impactSpeed);
    if (this.state !== 'balancing') {
      this._setState('balancing');
    }
  }

  /**
   * Releases standing/recovery immediately into full dynamic ragdoll physics.
   */
  goRagdoll(impactSpeed = 0) {
    if (this.state === 'ragdoll') return;
    this._activeClip = null;
    this._activeClipType = null;
    this._prevIdleClipKey = null;
    this.isCarryingRightHand = false;
    this._carryBlend = 0;
    this._settleTimer = 0;
    this._ragdollTimer = 0;
    this._stumbleTimer = 0;
    this._stumbleIntensity = 0;
    this._stumbleCompliance = 0;
    this._flinchLevel = 0;
    if (this.euphoria) this.euphoria.reset();
    this._wasWalkingBeforeBalance = false;
    // Enter ragdoll with active neural vigilance so vestibular & parachute fall reflexes fire right away
    this._neuralTone = THREE.MathUtils.clamp(1.0 - Math.max(0, impactSpeed - 7.5) * 0.08, 0.45, 1.0);
    this._impactCompliance = 0.25;
    this._parachuteLevel = 0;
    this._setState('ragdoll');
    this._lastImpactSpeed = Math.max(this._lastImpactSpeed, impactSpeed);

    this.parts.leftFoot.collider.setFriction(0.68);
    this.parts.rightFoot.collider.setFriction(0.68);

    this._relaxJointsForRagdoll();

    if (this.onRagdollActivated) {
      this.onRagdollActivated(impactSpeed);
    }
  }

  /**
   * Begins the gradual, physically-guided stand-up sequence right where the ragdoll landed:
   * 1. Detects face-up vs face-down from chest orientation
   * 2. Aligns the matching animation horizontally to his exact resting position & body heading
   * 3. Gradually draws all 16 dynamic bodies into Frame 0 ('blending'), then executes the full stand-up ('getting-up')
   */
  beginStandUp() {
    if (this.state === 'standing' || this.state === 'blending' || this.state === 'getting-up') return false;

    // Detect face-up vs face-down from live chest forward (+Z) vector
    const chestRot = this.parts.chest.body.rotation();
    _qCurr.set(chestRot.x, chestRot.y, chestRot.z, chestRot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_qCurr);
    const clipType = _vFwd.y >= 0 ? 'face-up' : 'face-down';
    const clip = this.standUpClips[clipType];
    if (!clip) return false;

    // Measure live horizontal body heading (pelvis -> head) on the floor
    const pPel = this.parts.pelvis.body.translation();
    const pHead = this.parts.head.body.translation();
    const pChest = this.parts.chest.body.translation();
    let dx = pHead.x - pPel.x;
    let dz = pHead.z - pPel.z;
    if (Math.hypot(dx, dz) < 0.08) {
      dx = pChest.x - pPel.x;
      dz = pChest.z - pPel.z;
    }
    const liveAngle = Math.atan2(dx, dz);
    const animAngle = Math.atan2(clip.startBodyDirXZ.x, clip.startBodyDirXZ.y);
    const alignYaw = liveAngle - animAngle;

    // Place animation Frame 0 pelvis directly at his current resting XZ location
    _qTmp1.setFromAxisAngle(_vYAxis, alignYaw);
    _vTmp1.copy(clip.startPelvisPos).applyQuaternion(_qTmp1);
    const alignX = pPel.x - _vTmp1.x;
    const alignZ = pPel.z - _vTmp1.z;

    this._activeClip = clip;
    this._activeClipType = clipType;
    this._alignX = alignX;
    this._alignZ = alignZ;
    this._alignYaw = alignYaw;
    this._blendTimer = 0;
    this._blendDuration = 1.25;
    this._animTime = 0;
    this._settleTimer = 0;

    // Snapshot every body part's exact resting pose on the floor as the smooth blend starting point
    for (const name of PART_ORDER) {
      const b = this.parts[name].body;
      const t = b.translation();
      const r = b.rotation();
      this._standUpPosStart[name].set(t.x, t.y, t.z);
      this._standUpQuatStart[name].set(r.x, r.y, r.z, r.w).normalize();
    }

    // Sample Frame 0 of the aligned animation clip as the smooth blend target
    clip.samplePose(0, alignX, alignZ, alignYaw, this._standUpPosEnd, this._standUpQuatEnd);
    this._offsetPoseY(this._standUpPosEnd, this._getGroundY(pPel.x, pPel.z));

    // Ensure shortest-arc slerp sign between start & Frame 0 quaternions
    for (const name of PART_ORDER) {
      if (this._standUpQuatStart[name].dot(this._standUpQuatEnd[name]) < 0) {
        const q = this._standUpQuatEnd[name];
        q.set(-q.x, -q.y, -q.z, -q.w);
      }
    }

    // Lighten passive joint motor damping so muscle PD tracking guides limbs fluidly without stiffness fights
    this._setLowJointDampingForGuidedMotion();
    this.parts.leftFoot.collider.setFriction(0.85);
    this.parts.rightFoot.collider.setFriction(0.85);

    this._setState('blending');
    return true;
  }

  _finishStandUpIntoStanding() {
    const pPel = this.parts.pelvis.body.translation();
    const chestRot = this.parts.chest.body.rotation();
    _qCurr.set(chestRot.x, chestRot.y, chestRot.z, chestRot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_qCurr);
    const finalYaw = Math.atan2(_vFwd.x, _vFwd.z);

    const standGroundY = this._getGroundY(pPel.x, pPel.z);
    this.standGroundPos.set(pPel.x, standGroundY, pPel.z);
    this.standYaw = finalYaw;
    this.standQuat.setFromAxisAngle(_vYAxis, finalYaw);
    this._standPelvisTarget = new THREE.Vector3(pPel.x, standGroundY + this.parts.pelvis.restBodyPos.y, pPel.z);

    this.parts.leftFoot.collider.setFriction(0.95);
    this.parts.rightFoot.collider.setFriction(0.95);
    this._activeClip = null;
    this._activeClipType = null;
    this._prevIdleClipKey = null;
    this.isCarryingRightHand = false;
    this._carryBlend = 0;
    this._settleTimer = 0;

    // If a custom mission callback (e.g. fetch paint pot from table!) is registered, run it now!
    if (this.autoWalkBack && this.onStandUpComplete) {
      this.onStandUpComplete();
      return;
    }

    // Otherwise walk straight back to the impact point if away from it
    const distHome = Math.hypot(pPel.x - this.homeGroundPos.x, pPel.z - this.homeGroundPos.z);
    if (this.autoWalkBack && distHome > 0.35) {
      this.beginWalkBack();
      return;
    }

    this._applyStandingJointMotors(this._simTime);
    this._setState('standing');
  }

  /**
   * Navigates the Old Man to any floor waypoint `(targetPos.x, targetPos.z)` and faces `targetYaw`,
   * firing `onArrived()` upon reaching the destination!
   */
  walkToPoint(targetPos, targetYaw, options = {}) {
    const pPel = this.parts.pelvis.body.translation();
    const chestRot = this.parts.chest.body.rotation();
    _qCurr.set(chestRot.x, chestRot.y, chestRot.z, chestRot.w);
    _vFwd.set(0, 0, 1).applyQuaternion(_qCurr);

    this._navTargetPos.set(targetPos.x, 0, targetPos.z);
    this._navTargetYaw = targetYaw;
    this._navPreferRun = !!options.preferRun;
    this._navLabel = options.label || null;
    this._navOnArrived = options.onArrived || null;

    this._walkX = pPel.x;
    this._walkZ = pPel.z;
    this._walkYaw = Math.atan2(_vFwd.x, _vFwd.z);
    this._walkPhase = 0;
    this._walkBlendIn = 0;
    this._walkArrived = false;
    this._walkClipKey = null;
    this._walkClipHoldTimer = 0;
    this._walkCurrentSpeed = 0;
    this._walkYawVel = 0;
    this._prevWalkClipKey = null;
    this._prevWalkPhase = 0;
    this._walkCrossfadeTimer = 0;
    this._walkCrossfadeDuration = 0.80;

    this._startPoseTween(0.58);
    this._setLowJointDampingForGuidedMotion(true);
    if (this.usePhysicsLocomotion && this.euphoria) {
      this.parts.leftFoot.collider.setFriction(1.0);
      this.parts.rightFoot.collider.setFriction(1.0);
      this.euphoria.startLocomotion(this._navTargetPos, this._navTargetYaw, this._navPreferRun);
    } else {
      const footFric = this._surfaceVelocitySampler ? 0.24 : 0.55;
      this.parts.leftFoot.collider.setFriction(footFric);
      this.parts.rightFoot.collider.setFriction(footFric);
    }

    this._setState('walking-back');
    if (this.onWalkBackStarted) {
      this.onWalkBackStarted();
    }
  }

  /**
   * Transitions from upright into a physically guided bipedal walk back to `homeGroundPos`.
   */
  beginWalkBack() {
    this.walkToPoint(this.homeGroundPos, this.homeYaw, {
      label: null,
      preferRun: false,
      onArrived: () => {
        if (this.onReturnedToImpact) this.onReturnedToImpact();
      },
    });
  }

  _drive3Dof(joint, axis, target, stiffness, damping) {
    if (stiffness > 0.05) {
      joint.rawSet.jointConfigureMotorPosition(joint.handle, axis, target, stiffness, damping);
    } else {
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, axis, 0.0, damping);
    }
  }

  _driveHinge(joint, target, stiffness, damping) {
    if (stiffness > 0.05) {
      joint.configureMotorPosition(target, stiffness, damping);
    } else {
      joint.configureMotorVelocity(0.0, damping);
    }
  }

  _setLowJointDampingForGuidedMotion(firmWrists = false) {
    const R = this.RAPIER;
    const j = this.namedJoints;
    const low3 = (joint, d) => {
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngX, 0.0, d);
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngY, 0.0, d);
      joint.rawSet.jointConfigureMotorVelocity(joint.handle, R.JointAxis.AngZ, 0.0, d);
    };
    const holdWrist = (joint, k, d) => {
      this._drive3Dof(joint, R.JointAxis.AngX, 0.0, k, d);
      this._drive3Dof(joint, R.JointAxis.AngY, 0.0, k, d);
      this._drive3Dof(joint, R.JointAxis.AngZ, 0.0, k, d);
    };
    low3(j.lumbar, 0.6);
    low3(j.thoracic, 0.6);
    low3(j.neck, 0.4);
    low3(j.leftShoulder, 0.4);
    low3(j.rightShoulder, 0.4);
    j.leftElbow.configureMotorVelocity(0.0, 0.35);
    j.rightElbow.configureMotorVelocity(0.0, 0.35);
    // Implicitly damped wrist stabilization prevents floppy hands during fast running swings (zero vibration!)
    const wristK = firmWrists ? 9.5 : 3.4;
    const wristD = firmWrists ? 3.2 : 1.4;
    holdWrist(j.leftWrist, wristK, wristD);
    holdWrist(j.rightWrist, wristK, wristD);
    low3(j.leftHip, 0.5);
    low3(j.rightHip, 0.5);
    j.leftKnee.configureMotorVelocity(0.0, 0.35);
    j.rightKnee.configureMotorVelocity(0.0, 0.35);
    low3(j.leftAnkle, 0.35);
    low3(j.rightAnkle, 0.35);
  }

  _applyStandingJointMotors(t) {
    const R = this.RAPIER;
    const j = this.namedJoints;
    const breath = Math.sin(t * 2.1) * 0.014;
    const headLook = Math.sin(t * 0.9) * 0.04;

    this._drive3Dof(j.lumbar, R.JointAxis.AngX, breath * 0.5, 420, 42);
    this._drive3Dof(j.lumbar, R.JointAxis.AngY, 0, 320, 35);
    this._drive3Dof(j.lumbar, R.JointAxis.AngZ, 0, 380, 38);

    this._drive3Dof(j.thoracic, R.JointAxis.AngX, breath, 440, 44);
    this._drive3Dof(j.thoracic, R.JointAxis.AngY, 0, 320, 35);
    this._drive3Dof(j.thoracic, R.JointAxis.AngZ, 0, 380, 38);

    this._drive3Dof(j.neck, R.JointAxis.AngX, 0.02 - breath * 0.5, 130, 18);
    this._drive3Dof(j.neck, R.JointAxis.AngY, headLook, 95, 14);
    this._drive3Dof(j.neck, R.JointAxis.AngZ, 0, 120, 16);

    const drop = this._standArmDrop;
    this._drive3Dof(j.leftShoulder, R.JointAxis.AngX, 0.04, 140, 22);
    this._drive3Dof(j.leftShoulder, R.JointAxis.AngY, -0.05, 140, 22);
    this._drive3Dof(j.leftShoulder, R.JointAxis.AngZ, -drop - breath * 0.35, 220, 28);

    this._drive3Dof(j.rightShoulder, R.JointAxis.AngX, 0.04, 140, 22);
    this._drive3Dof(j.rightShoulder, R.JointAxis.AngY, 0.05, 140, 22);
    this._drive3Dof(j.rightShoulder, R.JointAxis.AngZ, drop + breath * 0.35, 220, 28);

    this._driveHinge(j.leftElbow, this._standElbowBend, 85, 15);
    this._driveHinge(j.rightElbow, this._standElbowBend, 85, 15);

    for (const wrist of [j.leftWrist, j.rightWrist]) {
      this._drive3Dof(wrist, R.JointAxis.AngX, 0, 6.0, 1.4);
      this._drive3Dof(wrist, R.JointAxis.AngY, 0, 6.0, 1.4);
      this._drive3Dof(wrist, R.JointAxis.AngZ, 0, 6.0, 1.4);
    }

    this._drive3Dof(j.leftHip, R.JointAxis.AngX, -0.01, 560, 68);
    this._drive3Dof(j.leftHip, R.JointAxis.AngY, 0.03, 360, 48);
    this._drive3Dof(j.leftHip, R.JointAxis.AngZ, 0.0, 480, 58);

    this._drive3Dof(j.rightHip, R.JointAxis.AngX, -0.01, 560, 68);
    this._drive3Dof(j.rightHip, R.JointAxis.AngY, -0.03, 360, 48);
    this._drive3Dof(j.rightHip, R.JointAxis.AngZ, 0.0, 480, 58);

    this._driveHinge(j.leftKnee, 0.02, 580, 72);
    this._driveHinge(j.rightKnee, 0.02, 580, 72);

    for (const ankle of [j.leftAnkle, j.rightAnkle]) {
      this._drive3Dof(ankle, R.JointAxis.AngX, 0.0, 360, 48);
      this._drive3Dof(ankle, R.JointAxis.AngY, 0.0, 260, 36);
      this._drive3Dof(ankle, R.JointAxis.AngZ, 0.0, 360, 48);
    }
  }

  /**
   * Configures biologically grounded passive viscoelastic muscle-tendon tone across all 15 joints,
   * combined with:
   *  1. Vestibular Head Protection (world-gravity-aware chin tuck / face turn / horizon leveling)
   *  2. Parachute Arm-Reaching Ground-Brace Reflex (aims hands toward predicted floor impact)
   *  3. Variable Impedance on Ground Impact (drops Kp & raises eccentric Kd on slam to absorb shock)
   *  4. Transient involuntary impact guarding curl (`curl` in 0..1)
   */
  _relaxJointsForRagdoll(curl = 0) {
    const R = this.RAPIER;
    const j = this.namedJoints;
    const c = THREE.MathUtils.clamp(curl, 0, 1);
    const tone = THREE.MathUtils.clamp(this._neuralTone ?? 1.0, 0.15, 1.0);
    const para = THREE.MathUtils.clamp(this._parachuteLevel ?? 0, 0, 1) * tone;
    const comp = THREE.MathUtils.clamp(this._impactCompliance ?? 0, 0, 1);

    // Variable impedance (Cacciatore 2024; Llobera & Charbonnier 2023):
    // During ground slam (`comp` -> 1), stiffness yields up to -62% while eccentric damping rises up to +65%
    const kScale = 1.0 - 0.62 * comp;
    const dScale = 1.0 + 0.65 * comp;
    const armRestDrop = this._standArmDrop * 0.68;

    // Lumbar & thoracic spine: intervertebral disc + paraspinal ligament viscoelasticity
    this._drive3Dof(j.lumbar, R.JointAxis.AngX, 0.08 + 0.18 * c, (14.0 + 36.0 * c) * kScale, (9.5 + 3.5 * c) * dScale);
    this._drive3Dof(j.lumbar, R.JointAxis.AngY, 0.0, (16.0 + 18.0 * c) * kScale, (10.5 + 2.5 * c) * dScale);
    this._drive3Dof(j.lumbar, R.JointAxis.AngZ, 0.0, (16.0 + 20.0 * c) * kScale, (10.0 + 2.5 * c) * dScale);

    this._drive3Dof(j.thoracic, R.JointAxis.AngX, 0.10 + 0.20 * c, (16.0 + 40.0 * c) * kScale, (10.5 + 3.5 * c) * dScale);
    this._drive3Dof(j.thoracic, R.JointAxis.AngY, 0.0, (14.0 + 16.0 * c) * kScale, (10.0 + 2.5 * c) * dScale);
    this._drive3Dof(j.thoracic, R.JointAxis.AngZ, 0.0, (16.0 + 18.0 * c) * kScale, (10.0 + 2.5 * c) * dScale);

    // 1. Cervical neck: Vestibular Head Protection (gravity-aware chin tuck / face-protect turn / horizon roll)
    const vestibGain = tone * Math.max(c, para * 0.85, 0.35);
    const neckPitch = THREE.MathUtils.clamp(0.05 + this._vestibPitch * vestibGain + 0.22 * c, -0.58, 0.68);
    const neckYaw = THREE.MathUtils.clamp(this._vestibYaw * vestibGain, -0.78, 0.78);
    const neckRoll = THREE.MathUtils.clamp(this._vestibRoll * vestibGain, -0.48, 0.48);
    this._drive3Dof(j.neck, R.JointAxis.AngX, neckPitch, (6.0 + 24.0 * Math.max(c, para * 0.7)) * kScale, (3.8 + 2.2 * c) * dScale);
    this._drive3Dof(j.neck, R.JointAxis.AngY, neckYaw, (4.2 + 12.0 * Math.max(c, para * 0.6)) * kScale, (3.2 + 1.4 * c) * dScale);
    this._drive3Dof(j.neck, R.JointAxis.AngZ, neckRoll, (5.5 + 15.0 * Math.max(c, para * 0.7)) * kScale, (3.6 + 1.6 * c) * dScale);

    // 2. Shoulders & Elbows: Parachute / Arm-Reaching Ground Brace + Hit-Zone Clutching Writhe!
    const clutchW = THREE.MathUtils.clamp((this._clutchTimer || 0) / 0.65, 0, 1) * tone;
    const isHeadHit = this._clutchPart === 'head';
    const isTorsoHit = this._clutchPart === 'chest' || this._clutchPart === 'abdomen' || this._clutchPart === 'pelvis';
    const isLeftHit = this._clutchPart && this._clutchPart.startsWith('left');
    const isRightHit = this._clutchPart && this._clutchPart.startsWith('right');

    const baseShLY = -0.18 - 0.30 * c;
    const baseShLZ = -armRestDrop + 0.14 * c;
    const baseShRY = 0.18 + 0.30 * c;
    const baseShRZ = armRestDrop - 0.14 * c;

    let tgtShLY = THREE.MathUtils.lerp(baseShLY, this._paraShLY, para);
    let tgtShLZ = THREE.MathUtils.lerp(baseShLZ, this._paraShLZ, para);
    let tgtShRY = THREE.MathUtils.lerp(baseShRY, this._paraShRY, para);
    let tgtShRZ = THREE.MathUtils.lerp(baseShRZ, this._paraShRZ, para);

    // Hit-zone clutching: reflexively pull hands toward the struck area (head shield or torso/rib clutch)
    if (clutchW > 0.04) {
      const cw = clutchW * (1.0 - para * 0.45);
      if (isHeadHit) {
        tgtShLY = THREE.MathUtils.lerp(tgtShLY, -1.18, cw);
        tgtShLZ = THREE.MathUtils.lerp(tgtShLZ, 0.72, cw);
        tgtShRY = THREE.MathUtils.lerp(tgtShRY, 1.18, cw);
        tgtShRZ = THREE.MathUtils.lerp(tgtShRZ, -0.72, cw);
      } else if (isTorsoHit || (!isLeftHit && !isRightHit)) {
        tgtShLY = THREE.MathUtils.lerp(tgtShLY, -1.08, cw);
        tgtShLZ = THREE.MathUtils.lerp(tgtShLZ, -0.36, cw);
        tgtShRY = THREE.MathUtils.lerp(tgtShRY, 1.08, cw);
        tgtShRZ = THREE.MathUtils.lerp(tgtShRZ, 0.36, cw);
      } else if (isLeftHit) {
        tgtShRY = THREE.MathUtils.lerp(tgtShRY, 1.15, cw);
        tgtShRZ = THREE.MathUtils.lerp(tgtShRZ, 0.28, cw);
      } else if (isRightHit) {
        tgtShLY = THREE.MathUtils.lerp(tgtShLY, -1.15, cw);
        tgtShLZ = THREE.MathUtils.lerp(tgtShLZ, -0.28, cw);
      }
    }

    const shK = (6.8 + 14.0 * c + 24.0 * para + 14.0 * clutchW) * kScale;
    const shD = (7.0 + 2.2 * c + 3.2 * para + 1.8 * clutchW) * dScale;

    this._drive3Dof(j.leftShoulder, R.JointAxis.AngX, 0.08, (6.2 + 10.0 * c + 12.0 * para) * kScale, (6.8 + 2.0 * c) * dScale);
    this._drive3Dof(j.leftShoulder, R.JointAxis.AngY, tgtShLY, shK, shD);
    this._drive3Dof(j.leftShoulder, R.JointAxis.AngZ, tgtShLZ, shK * 1.05, shD);

    this._drive3Dof(j.rightShoulder, R.JointAxis.AngX, 0.08, (6.2 + 10.0 * c + 12.0 * para) * kScale, (6.8 + 2.0 * c) * dScale);
    this._drive3Dof(j.rightShoulder, R.JointAxis.AngY, tgtShRY, shK, shD);
    this._drive3Dof(j.rightShoulder, R.JointAxis.AngZ, tgtShRZ, shK * 1.05, shD);

    const baseElb = 0.42 + 0.44 * c;
    const clutchElb = isHeadHit ? 1.85 : 1.48;
    const tgtElbL = THREE.MathUtils.lerp(THREE.MathUtils.lerp(baseElb, this._paraElbL, para), clutchElb, clutchW * (1.0 - para * 0.4));
    const tgtElbR = THREE.MathUtils.lerp(THREE.MathUtils.lerp(baseElb, this._paraElbR, para), clutchElb, clutchW * (1.0 - para * 0.4));
    const elbK = (4.4 + 18.0 * c + 16.0 * para + 14.0 * clutchW) * kScale;
    const elbD = (3.6 + 1.8 * c + 2.2 * para + 1.5 * clutchW) * dScale;
    this._driveHinge(j.leftElbow, tgtElbL, elbK, elbD);
    this._driveHinge(j.rightElbow, tgtElbR, elbK, elbD);

    // Wrists: inertia-matched radiocarpal tone + dorsiflexion extension when bracing palms toward ground (zero vibration)
    const wristBrace = this._paraWristExt * para;
    const wDamp = (0.44 + 0.14 * c) * Math.min(1.25, dScale);
    this._drive3Dof(j.leftWrist, R.JointAxis.AngX, 0.0, (0.20 + 0.28 * c) * kScale, wDamp);
    this._drive3Dof(j.leftWrist, R.JointAxis.AngY, 0.04, (0.22 + 0.28 * c) * kScale, wDamp);
    this._drive3Dof(j.leftWrist, R.JointAxis.AngZ, -0.12 - 0.10 * c + 0.72 * wristBrace, (0.22 + 0.32 * Math.max(c, para)) * kScale, wDamp);

    this._drive3Dof(j.rightWrist, R.JointAxis.AngX, 0.0, (0.20 + 0.28 * c) * kScale, wDamp);
    this._drive3Dof(j.rightWrist, R.JointAxis.AngY, -0.04, (0.22 + 0.28 * c) * kScale, wDamp);
    this._drive3Dof(j.rightWrist, R.JointAxis.AngZ, 0.12 + 0.10 * c - 0.72 * wristBrace, (0.22 + 0.32 * Math.max(c, para)) * kScale, wDamp);

    // Hips & Knees: resting tone + protective tuck + Airborne Bicycle-Pedaling Self-Righting Reflex!
    const airPedal = this._airPedalAmp || 0;
    const pedalSin = Math.sin(this._airPedalPhase || 0);
    const hipFlexL = -0.18 - 0.24 * c - 0.22 * para - 0.42 * airPedal * Math.max(0, pedalSin);
    const hipFlexR = -0.18 - 0.24 * c - 0.22 * para - 0.42 * airPedal * Math.max(0, -pedalSin);
    this._drive3Dof(j.leftHip, R.JointAxis.AngX, hipFlexL, (12.5 + 24.0 * c + 12.0 * para + 14.0 * airPedal) * kScale, (7.2 + 3.0 * c) * dScale);
    this._drive3Dof(j.leftHip, R.JointAxis.AngY, 0.10, (10.0 + 12.0 * c) * kScale, (6.5 + 2.0 * c) * dScale);
    this._drive3Dof(j.leftHip, R.JointAxis.AngZ, 0.08 + 0.08 * para, (11.5 + 14.0 * c) * kScale, (6.8 + 2.2 * c) * dScale);

    this._drive3Dof(j.rightHip, R.JointAxis.AngX, hipFlexR, (12.5 + 24.0 * c + 12.0 * para + 14.0 * airPedal) * kScale, (7.2 + 3.0 * c) * dScale);
    this._drive3Dof(j.rightHip, R.JointAxis.AngY, -0.10, (10.0 + 12.0 * c) * kScale, (6.5 + 2.0 * c) * dScale);
    this._drive3Dof(j.rightHip, R.JointAxis.AngZ, -0.08 - 0.08 * para, (11.5 + 14.0 * c) * kScale, (6.8 + 2.2 * c) * dScale);

    // Knees: resting hamstring elasticity (~14° bend) + airborne bicycle pedaling & impact-cushion bend
    const kneeL = 0.24 + 0.34 * c + 0.24 * para + 0.65 * airPedal * Math.max(0, pedalSin);
    const kneeR = 0.24 + 0.34 * c + 0.24 * para + 0.65 * airPedal * Math.max(0, -pedalSin);
    this._driveHinge(j.leftKnee, kneeL, (5.2 + 15.0 * c + 10.0 * para + 10.0 * airPedal) * kScale, (3.6 + 1.8 * c) * dScale);
    this._driveHinge(j.rightKnee, kneeR, (5.2 + 15.0 * c + 10.0 * para + 10.0 * airPedal) * kScale, (3.6 + 1.8 * c) * dScale);

    // Ankles: Achilles tendon / gastrocnemius passive plantarflexion tension (~10°)
    this._drive3Dof(j.leftAnkle, R.JointAxis.AngX, 0.18, (1.4 + 2.2 * c) * kScale, (1.3 + 0.5 * c) * Math.min(1.3, dScale));
    this._drive3Dof(j.leftAnkle, R.JointAxis.AngY, 0.0, (1.2 + 1.8 * c) * kScale, (1.2 + 0.4 * c) * Math.min(1.3, dScale));
    this._drive3Dof(j.leftAnkle, R.JointAxis.AngZ, -0.04, (1.5 + 2.0 * c) * kScale, (1.3 + 0.5 * c) * Math.min(1.3, dScale));

    this._drive3Dof(j.rightAnkle, R.JointAxis.AngX, 0.18, (1.4 + 2.2 * c) * kScale, (1.3 + 0.5 * c) * Math.min(1.3, dScale));
    this._drive3Dof(j.rightAnkle, R.JointAxis.AngY, 0.0, (1.2 + 1.8 * c) * kScale, (1.2 + 0.4 * c) * Math.min(1.3, dScale));
    this._drive3Dof(j.rightAnkle, R.JointAxis.AngZ, 0.04, (1.5 + 2.0 * c) * kScale, (1.3 + 0.5 * c) * Math.min(1.3, dScale));
  }

  /**
   * Non-linear exponential end-range ligament soft-stop braking (Davy & Audu 1987)
   * PLUS velocity-triggered Spinal Ia Stretch Reflex (Llobera & Charbonnier 2023):
   * - Resists sudden high-speed joint whipping (> 3.2 rad/s) like real muscle spindles
   * - Decelerates limbs smoothly in the outer ~22% of anatomical ROM
   * - Strictly bounded by true reduced inertia `iEff` for unconditional 120Hz stability.
   */
  _applyEndRangeLigamentBraking(dt) {
    const bioJoints = this._bioJoints;
    if (!bioJoints || bioJoints.length === 0) return;

    const EXP_NORM = Math.exp(2.4) - 1.0;
    const tone = THREE.MathUtils.clamp(this._neuralTone ?? 1.0, 0.15, 1.0);
    const STRETCH_THRESH = 3.2; // rad/s spindle activation threshold

    const evalAxis = (angle, wAxis, lo, hi, kLig, cLig, cStretch) => {
      let tau = 0;
      const span = hi - lo;
      const margin = Math.min(0.28, Math.max(0.08, span * 0.22));
      const upperSoft = hi - margin;
      const lowerSoft = lo + margin;
      if (angle > upperSoft) {
        const u = Math.min((angle - upperSoft) / margin, 1.35);
        const elastic = -kLig * (Math.exp(2.4 * u) - 1.0) / EXP_NORM;
        const vInto = wAxis > 0 ? wAxis : 0;
        const damp = -cLig * (0.35 * wAxis + 0.90 * vInto) * Math.min(1.0, u);
        tau += elastic + damp;
      } else if (angle < lowerSoft) {
        const u = Math.min((lowerSoft - angle) / margin, 1.35);
        const elastic = kLig * (Math.exp(2.4 * u) - 1.0) / EXP_NORM;
        const vInto = wAxis < 0 ? -wAxis : 0;
        const damp = -cLig * (0.35 * wAxis - 0.90 * vInto) * Math.min(1.0, u);
        tau += elastic + damp;
      }

      // Spinal Ia muscle-spindle stretch reflex: resists sudden high-speed joint whipping without stiffening slow motion
      const absW = Math.abs(wAxis);
      if (absW > STRETCH_THRESH && cStretch > 0) {
        const excess = absW - STRETCH_THRESH;
        tau -= Math.sign(wAxis) * cStretch * excess;
      }
      return tau;
    };

    for (let i = 0; i < bioJoints.length; i++) {
      const bj = bioJoints[i];
      const pPart = this.parts[bj.parentName];
      const cPart = this.parts[bj.childName];
      if (!pPart || !cPart) continue;

      const pRot = pPart.body.rotation();
      const cRot = cPart.body.rotation();
      const pAng = pPart.body.angvel();
      const cAng = cPart.body.angvel();

      _qBioP.set(pRot.x, pRot.y, pRot.z, pRot.w);
      _qBioC.set(cRot.x, cRot.y, cRot.z, cRot.w);
      _qBioPInv.copy(_qBioP).invert();

      _qBioRel.copy(_qBioPInv).multiply(_qBioC);
      if (_qBioRel.w < 0) {
        _qBioRel.x = -_qBioRel.x;
        _qBioRel.y = -_qBioRel.y;
        _qBioRel.z = -_qBioRel.z;
        _qBioRel.w = -_qBioRel.w;
      }

      _vBioOmega.set(cAng.x - pAng.x, cAng.y - pAng.y, cAng.z - pAng.z).applyQuaternion(_qBioPInv);

      // Enforce strict explicit-Euler stability ceiling using true reduced inertia iEff
      const iEff = (pPart.inertiaEst * cPart.inertiaEst) / (pPart.inertiaEst + cPart.inertiaEst);
      const kSafe = Math.min(bj.kLig, (0.14 * iEff) / (dt * dt));
      const cSafe = Math.min(bj.cLig, (0.38 * iEff) / dt);
      // Spinal stretch reflex damping (skip tiny hands so wrists remain whisper-quiet)
      const isTinyDistal = bj.childName === 'leftHand' || bj.childName === 'rightHand';
      const cStretch = isTinyDistal ? 0 : Math.min(bj.cLig * 0.55 * tone, (0.24 * iEff) / dt);

      let tx = 0, ty = 0, tz = 0;
      if (bj.type === 'hinge') {
        const ax = bj.axis;
        const sinProj = _qBioRel.x * ax.x + _qBioRel.y * ax.y + _qBioRel.z * ax.z;
        const angle = 2.0 * Math.atan2(sinProj, _qBioRel.w);
        const wAxis = _vBioOmega.dot(ax);
        const tau = evalAxis(angle, wAxis, bj.min, bj.max, kSafe, cSafe, cStretch);
        if (tau === 0) continue;
        tx = ax.x * tau;
        ty = ax.y * tau;
        tz = ax.z * tau;
      } else {
        _eBioRel.setFromQuaternion(_qBioRel, 'XYZ');
        tx = evalAxis(_eBioRel.x, _vBioOmega.x, bj.x[0], bj.x[1], kSafe, cSafe, cStretch);
        ty = evalAxis(_eBioRel.y, _vBioOmega.y, bj.y[0], bj.y[1], kSafe, cSafe, cStretch);
        tz = evalAxis(_eBioRel.z, _vBioOmega.z, bj.z[0], bj.z[1], kSafe, cSafe, cStretch);
        if (tx === 0 && ty === 0 && tz === 0) continue;
      }

      // Transform internal ligament/reflex torque back to world frame & clamp impulse for unconditional 120Hz stability
      _vBioTau.set(tx, ty, tz).applyQuaternion(_qBioP);
      const impX = _vBioTau.x * dt;
      const impY = _vBioTau.y * dt;
      const impZ = _vBioTau.z * dt;
      const impMag = Math.hypot(impX, impY, impZ);
      const wRelMag = _vBioOmega.length();
      const maxImp = 0.28 * iEff * (wRelMag + 8.0);
      const scale = impMag > maxImp ? maxImp / impMag : 1.0;

      const fx = impX * scale;
      const fy = impY * scale;
      const fz = impZ * scale;
      cPart.body.applyTorqueImpulse({ x: fx, y: fy, z: fz }, true);
      pPart.body.applyTorqueImpulse({ x: -fx, y: -fy, z: -fz }, true);
    }
  }

  _applyUprightTorque(part, targetQuat, kp, kd, dt, refAngVelY = 0) {
    const body = part.body;
    const r = body.rotation();
    const av = body.angvel();
    _qCurr.set(r.x, r.y, r.z, r.w);
    _qInvCurr.copy(_qCurr).invert();

    _qErr.copy(targetQuat).multiply(_qInvCurr);
    if (_qErr.w < 0) {
      _qErr.x = -_qErr.x;
      _qErr.y = -_qErr.y;
      _qErr.z = -_qErr.z;
      _qErr.w = -_qErr.w;
    }

    const sinHalf = Math.hypot(_qErr.x, _qErr.y, _qErr.z);
    let ex = 0, ey = 0, ez = 0;
    if (sinHalf > 1e-5) {
      const angle = 2 * Math.atan2(sinHalf, _qErr.w);
      const scale = angle / sinHalf;
      ex = _qErr.x * scale;
      ey = _qErr.y * scale;
      ez = _qErr.z * scale;
    }

    // Guarantee explicit-Euler angular stability: damping impulse never overshoots or sign-flips angular velocity
    const maxKp = (0.22 * part.inertiaEst) / (dt * dt);
    const maxKd = (0.65 * part.inertiaEst) / dt;
    const kpSafe = Math.min(kp, maxKp);
    const kdSafe = Math.min(kd, maxKd);

    const tx = (kpSafe * ex - kdSafe * av.x) * dt;
    const ty = (kpSafe * ey - kdSafe * (av.y - refAngVelY)) * dt;
    const tz = (kpSafe * ez - kdSafe * av.z) * dt;
    body.applyTorqueImpulse({ x: tx, y: ty, z: tz }, true);
  }

  /**
   * Drives all 16 live dynamic Rapier bodies smoothly toward target world positions & orientations
   * using mass/inertia-scaled PD control (unconditionally stable at 240Hz, preserves floor collisions).
   */
  _driveBodiesTowardPose(posMap, quatMap, dt, omegaPos, omegaRot, gravComp = 1.0) {
    const gMag = Math.abs(this.gravityY);
    const zeta = 0.88;
    const hasMovingSurf = !!this._surfaceVelocitySampler;

    for (let i = 0; i < PART_ORDER.length; i++) {
      const name = PART_ORDER[i];
      const part = this.parts[name];
      const body = part.body;
      const t = body.translation();
      const lv = body.linvel();
      const targetP = posMap[name];
      const targetQ = quatMap[name];

      const surf = hasMovingSurf ? this._surfaceVelocitySampler(targetP.x, targetP.z) : null;
      const refVx = surf ? surf.vx : 0;
      const refVz = surf ? surf.vz : 0;
      const refOmegaY = surf ? surf.omegaY : 0;

      // Mass-scaled linear PD spring + gravity compensation (damped relative to moving surface velocity!)
      const m = part.mass;
      const isHand = name === 'leftHand' || name === 'rightHand';
      const isLeg = name === 'leftThigh' || name === 'rightThigh' || name === 'leftShin' || name === 'rightShin';
      const isPlantedHand =
        isHand &&
        (this.state === 'blending' || this.state === 'getting-up') &&
        (targetP.y - this._getGroundY(targetP.x, targetP.z)) < 0.14;
      const partZeta = isHand ? (isPlantedHand ? 1.05 : 1.15) : zeta;
      const partOmegaP = isHand ? (isPlantedHand ? omegaPos * 0.95 : omegaPos * 0.65) : omegaPos;
      const kpP = m * partOmegaP * partOmegaP;
      const kdP = m * 2.0 * partZeta * partOmegaP;
      const posWeight = isHand
        ? (isPlantedHand ? 0.92 : 0.38)
        : (name === 'pelvis' || name === 'chest' || name === 'leftFoot' || name === 'rightFoot')
          ? 1.0
          : (isLeg && surf)
            ? 0.94
            : 0.65;

      let fx = (kpP * (targetP.x - t.x) - kdP * (lv.x - refVx)) * posWeight;
      let fy = (kpP * (targetP.y - t.y) - kdP * lv.y) * posWeight + m * gMag * gravComp;
      let fz = (kpP * (targetP.z - t.z) - kdP * (lv.z - refVz)) * posWeight;

      // Clamp maximum linear acceleration to keep motion organic and prevent phantom waterskiing on moving surfaces
      const maxAccel = surf ? 65.0 : 85.0;
      const maxF = m * maxAccel;
      const fMag = Math.hypot(fx, fy, fz);
      if (fMag > maxF) {
        const s = maxF / fMag;
        fx *= s; fy *= s; fz *= s;
      }
      body.applyImpulse({ x: fx * dt, y: fy * dt, z: fz * dt }, true);

      // Inertia-scaled rotational PD torque (stability-guarded in _applyUprightTorque for crisp, vibration-free hands)
      const I = part.inertiaEst;
      const partOmegaR = isHand ? (isPlantedHand ? omegaRot * 1.15 : omegaRot * 0.85) : omegaRot;
      const kpR = I * partOmegaR * partOmegaR;
      const kdR = I * 2.0 * partZeta * partOmegaR;
      this._applyUprightTorque(part, targetQ, kpR, kdR, dt, refOmegaY);
    }
  }

  preStep(dt, threatPos = null) {
    this._simTime += dt;
    this._updateEyesAndBlink(dt, threatPos);

    if (this.state === 'standing') {
      this._updateStandingBalance(dt, threatPos);
      return;
    }

    if (this.state === 'balancing') {
      const outcome = this.euphoria.stepBalancing(dt, threatPos);
      if (outcome === 'collapsed') {
        const comSpd = Math.hypot(this.euphoria.comVel.x, this.euphoria.comVel.z);
        this.goRagdoll(Math.max(this._lastImpactSpeed, comSpd));
      } else if (outcome === 'recovered') {
        const pelT = this.parts.pelvis.body.translation();
        const recGroundY = this._getGroundY(pelT.x, pelT.z);
        this.standGroundPos.set(pelT.x, recGroundY, pelT.z);
        this.standYaw = this.euphoria.facingYaw;
        this.standQuat.setFromAxisAngle(_vYAxis, this.standYaw);
        this._standPelvisTarget = new THREE.Vector3(pelT.x, recGroundY + this.parts.pelvis.restBodyPos.y, pelT.z);
        this.parts.leftFoot.collider.setFriction(0.95);
        this.parts.rightFoot.collider.setFriction(0.95);
        this._standGraceTimer = 0.55;

        if (this._wasWalkingBeforeBalance && this._navTargetPos) {
          this._wasWalkingBeforeBalance = false;
          this._walkX = pelT.x;
          this._walkZ = pelT.z;
          this._walkYaw = this.standYaw;
          this._walkCurrentSpeed = 0;
          this._startPoseTween(0.45);
          this._setLowJointDampingForGuidedMotion(true);
          if (this.usePhysicsLocomotion && this.euphoria) {
            this.euphoria.startLocomotion(this._navTargetPos, this._navTargetYaw, this._navPreferRun);
          }
          this._setState('walking-back');
        } else {
          this._startPoseTween(0.45);
          this._idleAnimTime = 0;
          this._idleDampingSet = false;
          this._setState('standing');
        }
      }
      return;
    }

    if (this.state === 'blending') {
      this._updateBlending(dt);
      return;
    }

    if (this.state === 'getting-up') {
      this._updateGettingUp(dt);
      return;
    }

    if (this.state === 'walking-back') {
      this._updateWalkingBack(dt, threatPos);
      return;
    }

    if (this.state === 'picking-up') {
      this._updatePickingUp(dt);
      return;
    }

    // State === 'ragdoll'
    const pPos = this.parts.pelvis.body.translation();
    const pVel = this.parts.pelvis.body.linvel();
    const speed = Math.hypot(pVel.x, pVel.y, pVel.z);
    if (speed > this._peakSpeed) this._peakSpeed = speed;
    const dist = Math.hypot(pPos.x - this.standGroundPos.x, pPos.z - this.standGroundPos.z);
    if (dist > this._maxDistance) this._maxDistance = dist;

    const maxLinSpeed = 38.0;
    const maxAngSpeed = 24.0;
    for (const part of Object.values(this.parts)) {
      const body = part.body;
      const vel = body.linvel();
      const ang = body.angvel();
      const speedSq = vel.x * vel.x + vel.y * vel.y + vel.z * vel.z;
      if (speedSq > maxLinSpeed * maxLinSpeed) {
        const s = maxLinSpeed / Math.sqrt(speedSq);
        body.setLinvel({ x: vel.x * s, y: vel.y * s, z: vel.z * s }, true);
      }
      const angSq = ang.x * ang.x + ang.y * ang.y + ang.z * ang.z;
      if (angSq > maxAngSpeed * maxAngSpeed) {
        const s = maxAngSpeed / Math.sqrt(angSq);
        body.setAngvel({ x: ang.x * s, y: ang.y * s, z: ang.z * s }, true);
      }
    }

    this._updateRagdollReflexes(dt);
    this._checkSettledForStandUp(dt);
  }

  _checkSettledForStandUp(dt) {
    if (!this.autoStandUp || this.isGrabbed) {
      this._settleTimer = 0;
      this._ragdollTimer = 0;
      return;
    }
    if (!this.standUpClips['face-up'] && !this.standUpClips['face-down']) return;

    this._ragdollTimer += dt;
    const pelPos = this.parts.pelvis.body.translation();
    const relPelY = pelPos.y - this._getGroundY(pelPos.x, pelPos.z);

    // Failsafe: if he hasn't started recovering / moving toward the target 5s after being struck,
    // automatically trigger stand-up (same as clicking "Get Up Now")!
    if (this._ragdollTimer >= 5.0 && relPelY < 1.05) {
      this.beginStandUp();
      return;
    }

    if (relPelY > 0.55) {
      this._settleTimer = 0;
      return;
    }

    let maxLin = 0;
    let maxAng = 0;
    for (const partName of ['pelvis', 'chest', 'head', 'leftHand', 'rightHand', 'leftFoot', 'rightFoot']) {
      const b = this.parts[partName].body;
      const lv = b.linvel();
      const av = b.angvel();
      maxLin = Math.max(maxLin, Math.hypot(lv.x, lv.y, lv.z));
      maxAng = Math.max(maxAng, Math.hypot(av.x, av.y, av.z));
    }

    if (maxLin < 0.24 && maxAng < 0.42) {
      this._settleTimer += dt;
      if (this._settleTimer >= 0.75) {
        this.beginStandUp();
      }
    } else {
      this._settleTimer = Math.max(0, this._settleTimer - dt * 2.0);
    }
  }

  /**
   * Physics-driven flat-palm hand-plant helper for stand-up recovery ('blending' & 'getting-up'):
   *  - Rotates any hand near the floor so its palm (local -Y) presses completely flat against y = 0
   *  - Locks palm height flush to the floor with high grip friction and relaxed wrist motor
   *  - Drives realistic upward arm push-off reaction impulse into chest/pelvis while hands are planted
   */
  _applyFlatHandPlantStandUp(dt) {
    const chestPart = this.parts.chest;
    const pelPart = this.parts.pelvis;
    const chestPos = chestPart.body.translation();
    const liveChestY = chestPos.y;
    const chestGroundY = this._getGroundY(chestPos.x, chestPos.z);
    const targetChestY = this._standUpPosCurr.chest.y;
    const pushingUp = targetChestY > liveChestY + 0.025 && (liveChestY - chestGroundY) < 1.15;

    let plantedCount = 0;

    for (const side of ['left', 'right']) {
      const handName = `${side}Hand`;
      const wristKey = `${side}Wrist`;
      const handPart = this.parts[handName];
      const liveH = handPart.body.translation();
      const targetP = this._standUpPosCurr[handName];
      const targetQ = this._standUpQuatCurr[handName];

      const handGroundY = this._getGroundY(liveH.x, liveH.z);
      const minRelY = Math.min(targetP.y - handGroundY, liveH.y - handGroundY);
      // Smoothly engage flat-palm alignment whenever the hand is within 22 cm of the floor/stage
      const plantW = THREE.MathUtils.clamp((0.22 - minRelY) / 0.16, 0, 1);

      if (plantW > 0.01) {
        // Compute shortest-arc flattening quaternion so local +Y (back of hand) aligns with world +Y (palm flat down)
        _vTmp1.set(0, 1, 0).applyQuaternion(targetQ).normalize();
        if (_vTmp1.y < -0.98) {
          // Hand is nearly upside-down: flip cleanly around local finger axis (+X)
          _qTmp1.setFromAxisAngle(_vXAxis, Math.PI).premultiply(targetQ);
        } else {
          _qTmp2.setFromUnitVectors(_vTmp1, _vUp);
          _qTmp1.copy(_qTmp2).multiply(targetQ).normalize();
        }
        if (targetQ.dot(_qTmp1) < 0) {
          _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
        }
        targetQ.slerp(_qTmp1, plantW).normalize();

        // Seat palm squarely flush on the floor/stage (groundY + 0.020 m) so fingers & heel of hand plant cleanly
        targetP.y = THREE.MathUtils.lerp(targetP.y, handGroundY + 0.020, plantW * 0.92);

        // High floor grip friction + relaxed wrist motor so wrist freely dorsiflexes flat to the floor
        handPart.collider.setFriction(THREE.MathUtils.lerp(0.65, 1.25, plantW));
        const wristJoint = this.namedJoints[wristKey];
        if (wristJoint) {
          this._drive3Dof(wristJoint, this.RAPIER.JointAxis.AngX, 0, 0.15, 0.35);
          this._drive3Dof(wristJoint, this.RAPIER.JointAxis.AngY, 0, 0.15, 0.35);
          this._drive3Dof(wristJoint, this.RAPIER.JointAxis.AngZ, 0, 0.15, 0.35);
        }

        if (liveH.y - handGroundY < 0.10) {
          plantedCount++;
          // Downward palm-press stabilization so hand doesn't skid or bounce off the floor while pushing
          const hv = handPart.body.linvel();
          handPart.body.applyImpulse(
            {
              x: -hv.x * handPart.mass * 14.0 * dt,
              y: -handPart.mass * 16.0 * plantW * dt,
              z: -hv.z * handPart.mass * 14.0 * dt,
            },
            true
          );
        }
      } else {
        handPart.collider.setFriction(0.65);
      }
    }

    // Physics-driven arm push-off reaction impulse: when palms are planted on the floor, drive torso upward!
    if (plantedCount > 0 && pushingUp) {
      const pushMag = Math.min(280.0, (targetChestY - liveChestY) * 420.0) * (plantedCount * 0.55);
      chestPart.body.applyImpulse({ x: 0, y: pushMag * 0.65 * dt, z: 0 }, true);
      pelPart.body.applyImpulse({ x: 0, y: pushMag * 0.35 * dt, z: 0 }, true);
    }
  }

  _updateBlending(dt) {
    this._blendTimer += dt;
    const u = THREE.MathUtils.clamp(this._blendTimer / this._blendDuration, 0, 1);
    // Quintic C2 ease-in-out + gentle overlap into early stand-up frames during final 22% of blend
    const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

    if (u > 0.78 && this._activeClip) {
      this._animTime += dt * this._animPlaybackRate * ((u - 0.78) / 0.22);
      this._activeClip.samplePose(
        Math.min(this._animTime, this._activeClip.duration),
        this._alignX,
        this._alignZ,
        this._alignYaw,
        this._standUpPosEnd,
        this._standUpQuatEnd
      );
      this._offsetPoseY(
        this._standUpPosEnd,
        this._getGroundY(this._standUpPosEnd.pelvis.x, this._standUpPosEnd.pelvis.z)
      );
    }

    for (let i = 0; i < PART_ORDER.length; i++) {
      const name = PART_ORDER[i];
      this._standUpPosCurr[name].copy(this._standUpPosStart[name]).lerp(this._standUpPosEnd[name], s);
      _qTmp1.copy(this._standUpQuatEnd[name]);
      if (this._standUpQuatStart[name].dot(_qTmp1) < 0) {
        _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
      }
      this._standUpQuatCurr[name].copy(this._standUpQuatStart[name]).slerp(_qTmp1, s).normalize();
    }

    this._applyFlatHandPlantStandUp(dt);

    // Gradually ramp muscle engagement from gentle (6.5 rad/s) to crisp (19.5 rad/s)
    const omegaPos = THREE.MathUtils.lerp(6.5, 19.5, s);
    const omegaRot = THREE.MathUtils.lerp(8.5, 23.0, s);
    const gravComp = THREE.MathUtils.lerp(0.35, 0.98, s);
    this._driveBodiesTowardPose(this._standUpPosCurr, this._standUpQuatCurr, dt, omegaPos, omegaRot, gravComp);

    if (u >= 1.0) {
      this._setState('getting-up');
    }
  }

  _updateGettingUp(dt) {
    const clip = this._activeClip;
    if (!clip) {
      this._finishStandUpIntoStanding();
      return;
    }

    this._animTime += dt * this._animPlaybackRate;
    clip.samplePose(
      Math.min(this._animTime, clip.duration),
      this._alignX,
      this._alignZ,
      this._alignYaw,
      this._standUpPosCurr,
      this._standUpQuatCurr
    );
    this._offsetPoseY(
      this._standUpPosCurr,
      this._getGroundY(this._standUpPosCurr.pelvis.x, this._standUpPosCurr.pelvis.z)
    );

    this._applyFlatHandPlantStandUp(dt);
    this._driveBodiesTowardPose(this._standUpPosCurr, this._standUpQuatCurr, dt, 20.0, 24.0, 0.98);

    if (this._animTime >= clip.duration) {
      this._finishStandUpIntoStanding();
    }
  }

  /**
   * Plays the baked 'picking-up' animation at his current standing spot/heading, firing `onGrab`
   * at the exact frame his right hand reaches the paint tin handle on the table, then `onComplete`
   * once he lowers the tin cleanly to his side.
   */
  playPickupAnimation({ grabTime = 1.12, playbackRate = 1.18, onGrab = null, onComplete = null } = {}) {
    const clip = this.standUpClips['picking-up'];
    if (!clip) {
      if (onGrab) onGrab();
      if (onComplete) onComplete();
      return;
    }
    this._pickupTime = 0;
    this._pickupGrabTime = Math.min(grabTime, clip.duration * 0.85);
    this._pickupPlaybackRate = playbackRate;
    this._pickupGrabFired = false;
    this._pickupOnGrab = onGrab;
    this._pickupOnComplete = onComplete;
    this._carryBlend = 0; // Keep arm strictly driven by the real Mixamo pickup clip until lowered to hip
    this._setLowJointDampingForGuidedMotion();
    this._startPoseTween(0.32);
    this._setState('picking-up');
  }

  _updatePickingUp(dt) {
    const clip = this.standUpClips['picking-up'];
    if (!clip) {
      this._setState('standing');
      return;
    }

    this._pickupTime += dt * (this._pickupPlaybackRate || 1.18);
    if (!this._pickupGrabFired && this._pickupTime >= this._pickupGrabTime) {
      this._pickupGrabFired = true;
      const grabCb = this._pickupOnGrab;
      this._pickupOnGrab = null;
      if (grabCb) grabCb();
    }

    clip.samplePose(
      Math.min(this._pickupTime, clip.duration),
      this.standGroundPos.x,
      this.standGroundPos.z,
      this.standYaw,
      this._standUpPosCurr,
      this._standUpQuatCurr
    );

    this._applyPoseTween(dt);
    this._driveBodiesTowardPose(this._standUpPosCurr, this._standUpQuatCurr, dt, 21.0, 24.0, 0.98);

    if (this._pickupTime >= clip.duration) {
      this._startPoseTween(0.38);
      this._setState('standing');
      const doneCb = this._pickupOnComplete;
      this._pickupOnComplete = null;
      if (doneCb) doneCb();
    }
  }

  /**
   * Chooses the most natural Drunk Pack animation based on distance to the impact point
   * and how the Old Man is currently oriented after getting up (enhanced with Hybrid Euphoria!).
   */
  _selectDrunkLocomotionClip(dist, yawErr, arrived) {
    const has = (k) => !!this.standUpClips[k];
    const absErr = Math.abs(yawErr);

    if (arrived) {
      if (has('drunk-turn')) return 'drunk-turn';
      return has('drunk-walk') ? 'drunk-walk' : 'walking';
    }

    // 1. Facing roughly toward the destination (<= 38 deg)
    const runDist = this._navPreferRun ? 1.8 : 3.8;
    if (absErr <= 0.66) {
      if (dist > runDist && has('drunk-run-forward')) return 'drunk-run-forward';
      if (has('drunk-walk')) return 'drunk-walk';
      return 'walking';
    }

    // 2. Facing almost directly away (> 152 deg) AND very close (< 1.6 m) -> occasional brief backward stagger
    if (absErr > 2.65 && dist < 1.6 && dist > 0.45) {
      if (has('drunk-walk-backwards')) return 'drunk-walk-backwards';
    }

    // 3. Facing sideways or away -> turn around and run/walk forward!
    if (dist > 3.2 && yawErr > 0 && absErr < 1.8 && has('drunk-running-left-turn')) return 'drunk-running-left-turn';
    if (dist > 1.15 && absErr < 1.9 && has('drunk-walking-turn')) return 'drunk-walking-turn';
    if (has('drunk-turn')) return 'drunk-turn';
    return has('drunk-walk') ? 'drunk-walk' : 'walking';
  }

  _updateWalkingBack(dt, threatPos = null) {
    // Option A: Pure Procedural Physics Bipedal Walk & Run (Euphoria SIMBICON + Capture-Point + Wet-Paint Slipping!)
    if (this.usePhysicsLocomotion && this.euphoria) {
      const outcome = this.euphoria.stepLocomotion(
        dt,
        this._navTargetPos,
        this._navTargetYaw,
        this._navObstacles,
        this._navPreferRun,
        threatPos
      );
      this._carryBlend = this.euphoria.locoCarryBlend;

      if (outcome === 'collapsed') {
        const comSpd = Math.hypot(this.euphoria.comVel.x, this.euphoria.comVel.z);
        this.goRagdoll(Math.max(this._lastImpactSpeed, comSpd));
        return;
      }
      if (outcome === 'slipped') {
        const slipFootName = this.euphoria._slipFootSide === 'left' ? 'leftFoot' : 'rightFoot';
        this.beginBalancing(slipFootName, this.euphoria._slipWorldDir, 2.35);
        return;
      }
      if (outcome === 'stumbled') {
        this.beginBalancing('chest', null, Math.max(1.5, Math.hypot(this.euphoria.comVel.x, this.euphoria.comVel.z)));
        return;
      }
      if (outcome === 'arrived') {
        const pelT = this.parts.pelvis.body.translation();
        const arrGroundY = this._getGroundY(pelT.x, pelT.z);
        this.standGroundPos.set(pelT.x, arrGroundY, pelT.z);
        this.standYaw = this._navTargetYaw;
        this.standQuat.setFromAxisAngle(_vYAxis, this._navTargetYaw);
        this._standPelvisTarget = new THREE.Vector3(
          pelT.x,
          arrGroundY + this.parts.pelvis.restBodyPos.y,
          pelT.z
        );
        this.parts.leftFoot.collider.setFriction(0.95);
        this.parts.rightFoot.collider.setFriction(0.95);
        this._startPoseTween(0.45);
        this._idleAnimTime = 0;
        this._idleDampingSet = false;
        this._standGraceTimer = 0.65;
        this._setState('standing');
        const arrivedCb = this._navOnArrived;
        this._navOnArrived = null;
        if (arrivedCb) {
          arrivedCb();
        }
        return;
      }
      return;
    }

    const wrapAngle = (a) => {
      let r = a;
      while (r > Math.PI) r -= Math.PI * 2;
      while (r < -Math.PI) r += Math.PI * 2;
      return r;
    };

    const toHomeX = this._navTargetPos.x - this._walkX;
    const toHomeZ = this._navTargetPos.z - this._walkZ;
    const dist = Math.hypot(toHomeX, toHomeZ);

    this._walkBlendIn = Math.min(1.0, this._walkBlendIn + dt * 2.2);
    this._walkClipHoldTimer = Math.max(0, this._walkClipHoldTimer - dt);

    // Obstacle avoidance: smoothly detour around any paint table or gantry leg blocking the path!
    let steerTargetX = this._navTargetPos.x;
    let steerTargetZ = this._navTargetPos.z;
    if (dist > 0.25 && this._navObstacles && this._navObstacles.length > 0) {
      const dirX = toHomeX / dist;
      const dirZ = toHomeZ / dist;
      let bestT = dist;
      let blockingObs = null;

      for (let i = 0; i < this._navObstacles.length; i++) {
        const obs = this._navObstacles[i];
        const relX = obs.x - this._walkX;
        const relZ = obs.z - this._walkZ;
        const proj = relX * dirX + relZ * dirZ;
        if (proj <= -0.25 || proj >= dist) continue;

        const clampedProj = Math.max(0, Math.min(dist, proj));
        const closestX = this._walkX + dirX * clampedProj;
        const closestZ = this._walkZ + dirZ * clampedProj;
        const perpDist = Math.hypot(obs.x - closestX, obs.z - closestZ);
        const clearR = obs.radius + 0.16;

        if (perpDist < clearR && proj < bestT) {
          bestT = proj;
          blockingObs = obs;
        }
      }

      if (blockingObs) {
        // Compute left/right tangent detour points around the obstacle and pick the cleaner side
        const perpX = -dirZ;
        const perpZ = dirX;
        const detourR = blockingObs.radius + 0.42;
        const candAX = blockingObs.x + perpX * detourR;
        const candAZ = blockingObs.z + perpZ * detourR;
        const candBX = blockingObs.x - perpX * detourR;
        const candBZ = blockingObs.z - perpZ * detourR;

        // Pick side closer to current position (smooth, non-oscillating curve around the table)
        const dA = Math.hypot(candAX - this._walkX, candAZ - this._walkZ) +
                   Math.hypot(candAX - this._navTargetPos.x, candAZ - this._navTargetPos.z) * 0.35;
        const dB = Math.hypot(candBX - this._walkX, candBZ - this._walkZ) +
                   Math.hypot(candBX - this._navTargetPos.x, candBZ - this._navTargetPos.z) * 0.35;
        if (dA <= dB) {
          steerTargetX = candAX;
          steerTargetZ = candAZ;
        } else {
          steerTargetX = candBX;
          steerTargetZ = candBZ;
        }
      }
    }

    const desiredYaw = Math.atan2(steerTargetX - this._walkX, steerTargetZ - this._walkZ);
    const yawErr = wrapAngle(desiredYaw - this._walkYaw);
    const arrivedNow = this._walkArrived || dist <= 0.22;

    // Pick best drunk locomotion / turning clip with hysteresis + live phase-matched dual-clip crossfade
    const wantedKey = this._selectDrunkLocomotionClip(dist, yawErr, arrivedNow);
    if (wantedKey !== this._walkClipKey && (this._walkClipKey === null || this._walkClipHoldTimer <= 0 || arrivedNow !== this._walkArrived)) {
      const prevClip = this._walkClipKey ? this.standUpClips[this._walkClipKey] : null;
      const nextClip = this.standUpClips[wantedKey] || null;
      const isRunWalkSwitch =
        (this._walkClipKey && this._walkClipKey.includes('run') && wantedKey.includes('walk')) ||
        (this._walkClipKey && this._walkClipKey.includes('walk') && wantedKey.includes('run'));

      if (prevClip && nextClip) {
        // If interrupting an in-progress crossfade, snapshot the current smooth blended pose so there's zero pop!
        if (this._prevWalkClipKey) {
          this._startPoseTweenFromCurrent(0.42);
        }
        // Live dual-clip quintic crossfade: keep outgoing clip animating while blending smoothly into phase-matched incoming clip!
        this._prevWalkClipKey = this._walkClipKey;
        this._prevWalkPhase = this._walkPhase;
        this._walkCrossfadeTimer = 0;
        this._walkCrossfadeDuration = isRunWalkSwitch ? 0.95 : 0.68;

        const normPhase = (((this._walkPhase % prevClip.duration) + prevClip.duration) % prevClip.duration) / Math.max(0.05, prevClip.duration);
        this._walkPhase = normPhase * nextClip.duration;
      } else {
        this._prevWalkClipKey = null;
        this._walkPhase = 0;
      }

      this._walkClipKey = wantedKey;
      this._walkClipHoldTimer = 0.85;
    }

    const activeClip = this.standUpClips[this._walkClipKey] || this.standUpClips['loco-walk'] || this.standUpClips.walking || null;
    const prevClip = this._prevWalkClipKey ? this.standUpClips[this._prevWalkClipKey] : null;
    const isBackwardClip = activeClip && activeClip.signedSpeed < -0.1;
    const isInPlaceTurn =
      this._walkClipKey === 'drunk-turn' ||
      this._walkClipKey === 'loco-turn-left' ||
      this._walkClipKey === 'loco-turn-right';

    const rawClipSpeed = (activeClip && activeClip.forwardSpeed > 0.15) ? activeClip.forwardSpeed : 1.35;
    // Cap sprint ground speed at a grounded 3.55 m/s so he sprints energetically while animRate stays foot-locked
    const baseSpeed = Math.min(3.55, rawClipSpeed);
    const maxTurnRate = isInPlaceTurn ? 2.85 : (Math.abs(yawErr) > 1.1 ? 2.45 : 1.75);
    let strideScale = 0;
    let animRate = 0.6;

    if (!arrivedNow) {
      // Smooth spring-damped angular turning velocity (fluid body rotation with zero jerky pivots!)
      const steerErr = isBackwardClip
        ? wrapAngle(desiredYaw + Math.PI - this._walkYaw)
        : yawErr;
      const desiredYawVel = THREE.MathUtils.clamp(steerErr * 3.2, -maxTurnRate, maxTurnRate);
      this._walkYawVel += (desiredYawVel - this._walkYawVel) * (1.0 - Math.exp(-7.5 * dt));
      this._walkYaw = wrapAngle(this._walkYaw + this._walkYawVel * dt);

      const decelFactor = THREE.MathUtils.smoothstep(dist, 0.12, 0.75);
      let targetSignedSpeed = 0;
      if (isInPlaceTurn) {
        strideScale = THREE.MathUtils.clamp(Math.abs(steerErr) / 0.85, 0.25, 1.0);
        animRate = 0.75 + 0.45 * strideScale;
      } else {
        const alignFactor = THREE.MathUtils.clamp(Math.cos(steerErr * 0.75), 0.15, 1.0);
        const moveFactor = alignFactor * decelFactor * this._walkBlendIn;
        const signedDir = isBackwardClip ? -1 : 1;
        targetSignedSpeed = baseSpeed * moveFactor * signedDir;
        strideScale = Math.max(moveFactor, 0.35) * this._walkBlendIn;
      }

      // Smooth exponential speed ramp so run -> walk decelerates naturally with real momentum!
      const speedRate = Math.abs(targetSignedSpeed) < Math.abs(this._walkCurrentSpeed) ? 2.9 : 4.2;
      this._walkCurrentSpeed += (targetSignedSpeed - this._walkCurrentSpeed) * (1.0 - Math.exp(-speedRate * dt));

      this._walkX += Math.sin(this._walkYaw) * this._walkCurrentSpeed * dt;
      this._walkZ += Math.cos(this._walkYaw) * this._walkCurrentSpeed * dt;
      this.totalDistanceRan += Math.abs(this._walkCurrentSpeed) * dt;

      // Hard clearance guard so the walk trajectory can never enter or step onto a table
      if (this._navObstacles && this._navObstacles.length > 0) {
        for (let i = 0; i < this._navObstacles.length; i++) {
          const obs = this._navObstacles[i];
          const ox = this._walkX - obs.x;
          const oz = this._walkZ - obs.z;
          const od = Math.hypot(ox, oz);
          if (od < obs.radius) {
            const nx = od > 0.001 ? ox / od : 1;
            const nz = od > 0.001 ? oz / od : 0;
            this._walkX = obs.x + nx * obs.radius;
            this._walkZ = obs.z + nz * obs.radius;
          }
        }
      }

      if (!isInPlaceTurn) {
        animRate = THREE.MathUtils.clamp(Math.abs(this._walkCurrentSpeed) / Math.max(0.25, baseSpeed), 0.55, 1.35);
      }
      this._walkPhase += dt * animRate;
    } else {
      // Arrived at destination waypoint — decelerate cleanly and turn in place to face target yaw!
      this._walkArrived = true;
      this._walkCurrentSpeed *= Math.exp(-6.0 * dt);
      this._walkX += (this._navTargetPos.x - this._walkX) * Math.min(1, dt * 3.8);
      this._walkZ += (this._navTargetPos.z - this._walkZ) * Math.min(1, dt * 3.8);

      const homeYawErr = wrapAngle(this._navTargetYaw - this._walkYaw);
      const desiredYawVel = THREE.MathUtils.clamp(homeYawErr * 3.6, -2.4, 2.4);
      this._walkYawVel += (desiredYawVel - this._walkYawVel) * (1.0 - Math.exp(-8.0 * dt));
      this._walkYaw = wrapAngle(this._walkYaw + this._walkYawVel * dt);

      const turnRem = Math.abs(homeYawErr);
      strideScale = THREE.MathUtils.clamp(turnRem / 0.9, 0, 0.75);
      animRate = Math.max(0.35, strideScale);
      this._walkPhase += dt * animRate;

      if (turnRem < 0.08 && dist < 0.20) {
        // Seamlessly tween from walk/turn into drunk standing idle at destination!
        const arrGroundY = this._getGroundY(this._navTargetPos.x, this._navTargetPos.z);
        this.standGroundPos.set(this._navTargetPos.x, arrGroundY, this._navTargetPos.z);
        this.standYaw = this._navTargetYaw;
        this.standQuat.setFromAxisAngle(_vYAxis, this._navTargetYaw);
        this._standPelvisTarget = new THREE.Vector3(
          this._navTargetPos.x,
          arrGroundY + this.parts.pelvis.restBodyPos.y,
          this._navTargetPos.z
        );
        this.parts.leftFoot.collider.setFriction(0.95);
        this.parts.rightFoot.collider.setFriction(0.95);
        this._prevWalkClipKey = null;
        this._startPoseTween(0.50);
        this._idleAnimTime = 0;
        this._idleDampingSet = false;
        this._standGraceTimer = 0.75;
        this._setState('standing');
        const arrivedCb = this._navOnArrived;
        this._navOnArrived = null;
        if (arrivedCb) {
          arrivedCb();
        }
        return;
      }
    }

    if (activeClip) {
      activeClip.samplePose(
        this._walkPhase,
        this._walkX,
        this._walkZ,
        this._walkYaw,
        this._standUpPosCurr,
        this._standUpQuatCurr
      );

      // Live dual-clip quintic crossfade from outgoing clip -> incoming clip (zero freeze, zero snap!)
      if (prevClip) {
        this._walkCrossfadeTimer += dt;
        const prevBaseSpeed = prevClip.forwardSpeed > 0.15 ? prevClip.forwardSpeed : 1.1;
        const prevRate = THREE.MathUtils.clamp(Math.abs(this._walkCurrentSpeed) / Math.max(0.25, prevBaseSpeed), 0.45, 1.25);
        this._prevWalkPhase += dt * prevRate;

        const u = THREE.MathUtils.clamp(this._walkCrossfadeTimer / this._walkCrossfadeDuration, 0, 1);
        const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

        prevClip.samplePose(
          this._prevWalkPhase,
          this._walkX,
          this._walkZ,
          this._walkYaw,
          this._standUpPosEnd,
          this._standUpQuatEnd
        );

        for (let i = 0; i < PART_ORDER.length; i++) {
          const name = PART_ORDER[i];
          this._standUpPosCurr[name].lerpVectors(this._standUpPosEnd[name], this._standUpPosCurr[name], s);
          _qTmp1.copy(this._standUpQuatCurr[name]);
          if (this._standUpQuatEnd[name].dot(_qTmp1) < 0) {
            _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
          }
          this._standUpQuatCurr[name].copy(this._standUpQuatEnd[name]).slerp(_qTmp1, s).normalize();
        }

        if (u >= 1.0) {
          this._prevWalkClipKey = null;
        }
      }

      this._offsetPoseY(this._standUpPosCurr, this._getGroundY(this._walkX, this._walkZ));
      this._applyPoseTween(dt);
      this._applyRightHandCarryPose(dt);
    } else {
      this._computeWalkPose(this._walkX, this._walkZ, this._walkYaw, this._walkPhase, strideScale);
      this._offsetPoseY(this._standUpPosCurr, this._getGroundY(this._walkX, this._walkZ));
      this._applyPoseTween(dt);
      this._applyRightHandCarryPose(dt);
    }

    // Hybrid Euphoria Locomotion Overlay: live turn banking, acceleration pitch, heavy-tin counterbalance, head-lead & wet-paint slipping!
    if (this.euphoria) {
      this.euphoria.applyHybridLocomotionOverlay(
        this._standUpPosCurr,
        this._standUpQuatCurr,
        dt,
        this._walkCurrentSpeed,
        this._walkYawVel,
        this._walkYaw,
        yawErr,
        threatPos
      );
      const slippedSide = this.euphoria.checkHybridWetSlip(
        dt,
        this._walkCurrentSpeed,
        this._walkYawVel,
        this._walkYaw
      );
      if (slippedSide) {
        this.beginBalancing(`${slippedSide}Foot`, this.euphoria._slipWorldDir, 2.35);
        return;
      }
    }

    // If grazed while walking, visibly stumble and temporarily dip impedance so he reacts physically
    if (this._stumbleCooldown > 0) this._stumbleCooldown = Math.max(0, this._stumbleCooldown - dt);
    if (this._stumbleTimer > 0) {
      this._stumbleTimer = Math.max(0, this._stumbleTimer - dt);
      this._stumblePhase += dt * (9.5 + 4.5 * this._stumbleIntensity);
      const targetInt = THREE.MathUtils.clamp(this._stumbleTimer / 0.65, 0, 1);
      this._stumbleIntensity += (targetInt - this._stumbleIntensity) * (1.0 - Math.exp(-5.5 * dt));
      this._applyStumbleAndFlinchOverlay(dt);
    } else {
      this._stumbleIntensity *= Math.exp(-6.0 * dt);
    }
    this._stumbleCompliance *= Math.exp(-7.5 * dt);

    const wComp = this._stumbleCompliance;
    this._driveBodiesTowardPose(
      this._standUpPosCurr,
      this._standUpQuatCurr,
      dt,
      THREE.MathUtils.lerp(19.0, 11.0, wComp),
      THREE.MathUtils.lerp(22.0, 12.5, wComp),
      THREE.MathUtils.lerp(0.96, 0.76, wComp)
    );
  }

  _computeWalkPose(walkX, walkZ, walkYaw, phase, strideScale) {
    const pos = this._standUpPosCurr;
    const quat = this._standUpQuatCurr;
    const qYaw = new THREE.Quaternion().setFromAxisAngle(_vYAxis, walkYaw);
    const qLocal = new THREE.Quaternion();
    const qEuler = new THREE.Euler(0, 0, 0, 'YXZ');

    const s = Math.sin(phase);
    const c = Math.cos(phase);
    const st = strideScale;

    // 1. Pelvis: subtle double-bounce vertical bob, lateral weight shift, hip swivel & slight forward lean
    const pelYaw = s * 0.09 * st;
    const pelRoll = -s * 0.04 * st;
    const pelPitch = 0.05 * st;
    qEuler.set(pelPitch, pelYaw, pelRoll, 'YXZ');
    quat.pelvis.copy(qYaw).multiply(qLocal.setFromEuler(qEuler)).normalize();

    const latShift = c * 0.024 * st;
    const vertBob = Math.abs(s) * 0.022 * st - 0.010 * st;
    _vTmp1.set(latShift, 0, 0).applyQuaternion(qYaw);
    pos.pelvis.set(
      walkX + _vTmp1.x,
      this.parts.pelvis.restBodyPos.y + vertBob,
      walkZ + _vTmp1.z
    );

    // 2. Spine & Chest: counter-rotate yaw against pelvis + determined slight forward lean
    qEuler.set(0.06 * st, -s * 0.03 * st, s * 0.02 * st, 'YXZ');
    quat.abdomen.copy(qYaw).multiply(qLocal.setFromEuler(qEuler)).normalize();

    qEuler.set(0.07 * st, -s * 0.11 * st, s * 0.03 * st, 'YXZ');
    quat.chest.copy(qYaw).multiply(qLocal.setFromEuler(qEuler)).normalize();

    // 3. Head: calmly stabilized facing forward along walkYaw
    qEuler.set(0.03, 0, 0, 'YXZ');
    quat.head.copy(qYaw).multiply(qLocal.setFromEuler(qEuler)).normalize();

    // 4. Legs (left = phase, right = phase + PI)
    const setLeg = (sidePrefix, legPhase) => {
      const sl = Math.sin(legPhase);
      const cl = Math.cos(legPhase);
      // AngX < 0 swings thigh FORWARD (+Z); AngX > 0 extends thigh BACKWARD (-Z)
      const hipPitch = (-0.42 * sl - 0.04) * st;
      // Swing phase (cl > 0): high knee clearance bend (+X); Stance phase (cl <= 0): subtle loading bend
      const swingKnee = cl > 0 ? 0.92 * Math.pow(cl, 0.85) * st : 0.10 * Math.abs(cl) * st;
      const kneeBend = 0.04 + swingKnee;
      // Heel-strike dorsiflex (-X), toe-off plantarflex (+X), swing clearance dorsiflex (-X)
      const anklePitch =
        (sl > 0 ? -0.14 * sl : 0.26 * (-sl)) * st +
        (cl > 0 ? -0.10 * cl * st : 0);

      const thighName = `${sidePrefix}Thigh`;
      const shinName = `${sidePrefix}Shin`;
      const footName = `${sidePrefix}Foot`;

      qEuler.set(hipPitch, pelYaw * 0.4, 0, 'YXZ');
      quat[thighName].copy(qYaw).multiply(qLocal.setFromEuler(qEuler)).normalize();

      qLocal.setFromAxisAngle(_vXAxis, kneeBend);
      quat[shinName].copy(quat[thighName]).multiply(qLocal).normalize();

      // Foot aims slightly downward relative to shin via anklePitch while staying level at mid-stance
      qLocal.setFromAxisAngle(_vXAxis, anklePitch - kneeBend * 0.35);
      quat[footName].copy(quat[shinName]).multiply(qLocal).normalize();
    };
    setLeg('left', phase);
    setLeg('right', phase + Math.PI);

    // 5. Arms (natural opposite counter-swing: left arm follows right leg, right arm follows left leg)
    const setArm = (sidePrefix, armPhase, sideSign) => {
      const sa = Math.sin(armPhase);
      const armSwingX = -0.32 * sa * st;
      const elbowBend = 0.22 + (0.20 + 0.16 * Math.max(0, sa)) * st;

      const qDrop = new THREE.Quaternion().setFromAxisAngle(_vZAxis, -sideSign * this._standArmDrop);
      const qSwing = new THREE.Quaternion().setFromAxisAngle(_vXAxis, armSwingX);
      const qChestYaw = new THREE.Quaternion().setFromAxisAngle(_vYAxis, -s * 0.10 * st);

      const upperName = `${sidePrefix}UpperArm`;
      const foreName = `${sidePrefix}ForeArm`;
      const handName = `${sidePrefix}Hand`;

      quat[upperName].copy(qYaw).multiply(qChestYaw).multiply(qSwing).multiply(qDrop).normalize();

      const elbowAxis = sideSign > 0 ? new THREE.Vector3(0, -1, 0) : _vYAxis;
      qLocal.setFromAxisAngle(elbowAxis, elbowBend);
      quat[foreName].copy(quat[upperName]).multiply(qLocal).normalize();
      quat[handName].copy(quat[foreName]);
    };
    setArm('left', phase + Math.PI, 1);
    setArm('right', phase, -1);

    // 6. Exact Forward Kinematics across all 15 joints so every body aligns to 0.000mm joint anchor error
    for (let i = 0; i < this._fkEdges.length; i++) {
      const edge = this._fkEdges[i];
      _vTmp1.copy(edge.a1).applyQuaternion(quat[edge.parent]);
      _vTmp2.copy(edge.a2).applyQuaternion(quat[edge.child]);
      pos[edge.child].copy(pos[edge.parent]).add(_vTmp1).sub(_vTmp2);
    }

    // 7. Ground-contact lock: plant the lowest foot sole squarely on y = 0.005 m while swing foot lifts clean
    const lFootBottom = pos.leftFoot.y - this.parts.leftFoot.standHalfExtentY;
    const rFootBottom = pos.rightFoot.y - this.parts.rightFoot.standHalfExtentY;
    const lowestFoot = Math.min(lFootBottom, rFootBottom);
    const lift = 0.005 - lowestFoot;
    for (let i = 0; i < PART_ORDER.length; i++) {
      pos[PART_ORDER[i]].y += lift;
    }
  }

  /**
   * Triggers a live active-ragdoll stumble reaction on a glancing / survivable hit:
   * briefly lowers PD impedance so the struck limb & torso recoil physically, then engages
   * windmill arms, crouched hip-strategy balance, and catch-steps while fighting to stay upright.
   */
  _triggerStumble(partName, contactNorm, impactSpeed) {
    if (this._stumbleCooldown > 0) {
      // Allow escalation if hit harder on another part during the same stumble
      const extra = THREE.MathUtils.clamp(impactSpeed / 5.5, 0.08, 0.35);
      this._stumbleIntensity = Math.min(1.0, this._stumbleIntensity + extra * 0.45);
      return;
    }
    this._stumbleCooldown = 0.16;

    const sev = THREE.MathUtils.clamp((impactSpeed - 0.35) / 3.4, 0.25, 1.0);
    this._stumbleTimer = Math.max(this._stumbleTimer, 0.72 + sev * 0.65);
    this._stumbleIntensity = Math.min(1.0, Math.max(this._stumbleIntensity * 0.75 + sev * 0.65, sev));
    this._stumbleCompliance = Math.max(this._stumbleCompliance, 0.55 + sev * 0.40);
    this._stumbleHitPart = partName;

    if (partName.startsWith('left')) this._stumbleSideBias = 1;
    else if (partName.startsWith('right')) this._stumbleSideBias = -1;
    else this._stumbleSideBias = Math.random() < 0.5 ? 1 : -1;

    // Direction the body is being shoved horizontally
    if (contactNorm && (Math.abs(contactNorm.x) + Math.abs(contactNorm.z) > 0.05)) {
      this._stumbleDir.set(contactNorm.x, 0, contactNorm.z).normalize();
    } else {
      const pVel = this.parts.pelvis.body.linvel();
      const hLen = Math.hypot(pVel.x, pVel.z);
      if (hLen > 0.15) {
        this._stumbleDir.set(pVel.x / hLen, 0, pVel.z / hLen);
      } else {
        this._stumbleDir.set(Math.sin(this.standYaw + Math.PI), 0, Math.cos(this.standYaw + Math.PI));
      }
    }

    // Immediate startled facial expression (wide eyes + open mouth)
    if (this.eyeState) {
      this.eyeState.impactHoldTimer = Math.max(this.eyeState.impactHoldTimer, 0.35 + sev * 0.25);
      this.eyeState.impactStrength = Math.max(this.eyeState.impactStrength, Math.max(0.55, sev));
    }
  }

  /**
   * Computes anticipatory pre-impact flinch when the swinging pendulum rushes close to him.
   */
  _updateThreatFlinch(dt, threatPos) {
    let targetFlinch = 0;
    if (threatPos) {
      const cPos = this.parts.chest.body.translation();
      const dx = threatPos.x - cPos.x;
      const dy = threatPos.y - cPos.y;
      const dz = threatPos.z - cPos.z;
      const dist = Math.hypot(dx, dy, dz);
      const closingSpeed = dt > 1e-4 ? (this._prevThreatDist - dist) / dt : 0;
      this._prevThreatDist = dist;

      if (dist < 2.65 && closingSpeed > 0.45) {
        const prox = THREE.MathUtils.clamp((2.65 - dist) / 1.95, 0, 1);
        const velFactor = THREE.MathUtils.clamp((closingSpeed - 0.45) / 3.8, 0, 1);
        targetFlinch = prox * velFactor;

        // Determine whether threat approaches from his left (+X local) or right (-X local)
        const cRot = this.parts.chest.body.rotation();
        _qBioP.set(cRot.x, cRot.y, cRot.z, cRot.w).invert();
        _vBioUpLocal.set(dx, dy, dz).applyQuaternion(_qBioP);
        const side = THREE.MathUtils.clamp(_vBioUpLocal.x / Math.max(0.25, dist), -1, 1);
        this._flinchSide += (side - this._flinchSide) * (1.0 - Math.exp(-12.0 * dt));
      }
    } else {
      this._prevThreatDist = 99.0;
    }

    const rate = targetFlinch > this._flinchLevel ? 14.0 : 4.2;
    this._flinchLevel += (targetFlinch - this._flinchLevel) * (1.0 - Math.exp(-rate * dt));
  }

  /**
   * Superimposes live reactive stumble balance (hip-strategy crouch, counter-lean, windmill arms,
   * quick catch-steps, vestibular head leveling) and anticipatory pre-impact flinch onto the
   * current standing target pose, followed by exact FK anchor alignment.
   */
  _applyStumbleAndFlinchOverlay(dt) {
    const st = this._stumbleIntensity;
    const fl = this._flinchLevel;
    if (st <= 0.005 && fl <= 0.005) return;

    const pos = this._standUpPosCurr;
    const quat = this._standUpQuatCurr;

    // 1. Express stumble direction in character's local heading frame (+Z forward, +X left)
    const cosY = Math.cos(-this.standYaw);
    const sinY = Math.sin(-this.standYaw);
    const locX = this._stumbleDir.x * cosY + this._stumbleDir.z * sinY;
    const locZ = -this._stumbleDir.x * sinY + this._stumbleDir.z * cosY;

    // Crouch lower to drop Center of Mass (real hip-strategy balance + flinch dip)
    const crouchDrop = st * 0.085 + fl * 0.048;
    pos.pelvis.y -= crouchDrop;

    // Torso recoil lean + vestibular counter-balance
    const recoilPitch = (-locZ * 0.24 * st) + (fl * 0.14);
    const recoilRoll = (locX * 0.20 * st) - (this._flinchSide * fl * 0.10);
    const recoilYaw = (this._stumbleSideBias * 0.16 * st) - (this._flinchSide * fl * 0.14);

    const mulLocal = (partName, ex, ey, ez) => {
      _eStumbleMod.set(ex, ey, ez, 'YXZ');
      _qStumbleMod.setFromEuler(_eStumbleMod);
      quat[partName].multiply(_qStumbleMod).normalize();
    };

    mulLocal('pelvis', recoilPitch * 0.35, recoilYaw * 0.25, recoilRoll * 0.35);
    mulLocal('abdomen', recoilPitch * 0.55, recoilYaw * 0.45, recoilRoll * 0.55);
    mulLocal('chest', recoilPitch * 0.70, recoilYaw * 0.65, recoilRoll * 0.65);

    // Vestibular head stabilization: counters trunk tilt so eyes stay level on the horizon
    mulLocal('head', -recoilPitch * 0.55 + fl * 0.12, -recoilYaw * 0.45, -recoilRoll * 0.65);

    // Windmill balancing arms during stumble + defensive guard raise on threatened side during flinch
    const wm = Math.sin(this._stumblePhase);
    const wmCos = Math.cos(this._stumblePhase);
    const leftHitBoost = this._stumbleHitPart?.startsWith('left') ? 1.25 : 0.9;
    const rightHitBoost = this._stumbleHitPart?.startsWith('right') ? 1.25 : 0.9;

    const flinchGuardL = fl * (0.45 + 0.55 * Math.max(0, this._flinchSide));
    const flinchGuardR = fl * (0.45 + 0.55 * Math.max(0, -this._flinchSide));

    // Left arm (flares outward +Z, windmills forward/back -Y, bends elbow)
    mulLocal(
      'leftUpperArm',
      wm * 0.32 * st * leftHitBoost,
      (-0.35 + wmCos * 0.42) * st - flinchGuardL * 0.55,
      (0.58 + wm * 0.28) * st * leftHitBoost + flinchGuardL * 0.48
    );
    mulLocal('leftForeArm', 0, -(0.25 * st + flinchGuardL * 0.72), 0);

    // Right arm (mirrored; respects carry blend if holding a paint tin)
    const rFree = 1.0 - this._carryBlend * 0.7;
    mulLocal(
      'rightUpperArm',
      -wm * 0.32 * st * rightHitBoost * rFree,
      (0.35 + wmCos * 0.42) * st * rFree + flinchGuardR * 0.55 * rFree,
      -(0.58 - wm * 0.28) * st * rightHitBoost * rFree - flinchGuardR * 0.48 * rFree
    );
    mulLocal('rightForeArm', 0, (0.25 * st + flinchGuardR * 0.72) * rFree, 0);

    // Hip-strategy knee bend + rapid catch-stepping legs while staggering
    const stepOsc = Math.sin(this._stumblePhase * 1.15);
    const lStep = Math.max(0, stepOsc) * st;
    const rStep = Math.max(0, -stepOsc) * st;
    const baseKnee = crouchDrop * 3.8;

    mulLocal('leftThigh', -(baseKnee * 0.55 + lStep * 0.38), 0, 0.14 * st);
    mulLocal('leftShin', baseKnee + lStep * 0.52, 0, 0);
    mulLocal('leftFoot', -(baseKnee * 0.45 + lStep * 0.18), 0, 0);

    mulLocal('rightThigh', -(baseKnee * 0.55 + rStep * 0.38), 0, -0.14 * st);
    mulLocal('rightShin', baseKnee + rStep * 0.52, 0, 0);
    mulLocal('rightFoot', -(baseKnee * 0.45 + rStep * 0.18), 0, 0);

    // Recompute exact FK across all 15 joints so every joint anchor aligns with 0.000mm error
    for (let i = 0; i < this._fkEdges.length; i++) {
      const edge = this._fkEdges[i];
      _vTmp1.copy(edge.a1).applyQuaternion(quat[edge.parent]);
      _vTmp2.copy(edge.a2).applyQuaternion(quat[edge.child]);
      pos[edge.child].copy(pos[edge.parent]).add(_vTmp1).sub(_vTmp2);
    }

    // Re-plant lowest foot cleanly on floor/stage y = groundY + 0.005 m so crouching never sinks feet
    const footGroundY = this._getGroundY(pos.pelvis.x, pos.pelvis.z);
    const lFootBottom = pos.leftFoot.y - this.parts.leftFoot.standHalfExtentY;
    const rFootBottom = pos.rightFoot.y - this.parts.rightFoot.standHalfExtentY;
    const lift = (footGroundY + 0.005) - Math.min(lFootBottom, rFootBottom);
    for (let i = 0; i < PART_ORDER.length; i++) {
      pos[PART_ORDER[i]].y += lift;
    }
  }

  _updateStandingBalance(dt, threatPos = null) {
    if (this._standGraceTimer > 0) this._standGraceTimer = Math.max(0, this._standGraceTimer - dt);
    if (this._tableContactTimer > 0) this._tableContactTimer = Math.max(0, this._tableContactTimer - dt);
    if (this._stumbleCooldown > 0) this._stumbleCooldown = Math.max(0, this._stumbleCooldown - dt);

    const pelvis = this.parts.pelvis;
    const pPos = pelvis.body.translation();
    const pVel = pelvis.body.linvel();
    const pRot = pelvis.body.rotation();

    _qCurr.set(pRot.x, pRot.y, pRot.z, pRot.w);
    _vAxis.copy(_vUp).applyQuaternion(_qCurr);
    const tiltAngle = Math.acos(THREE.MathUtils.clamp(_vAxis.y, -1, 1));
    const pSpeed = Math.hypot(pVel.x, pVel.y, pVel.z);
    const pHorizSpeed = Math.hypot(pVel.x, pVel.z);

    // Decay stumble & compliance timers
    const isStumbling = this._stumbleTimer > 0;
    if (isStumbling) {
      this._stumbleTimer = Math.max(0, this._stumbleTimer - dt);
      this._stumblePhase += dt * (9.5 + 5.5 * this._stumbleIntensity);
      const targetInt = THREE.MathUtils.clamp(this._stumbleTimer / 0.70, 0, 1);
      this._stumbleIntensity += (targetInt - this._stumbleIntensity) * (1.0 - Math.exp(-5.0 * dt));

      // Let his stance yield physically with real horizontal stagger momentum (bounded inside studio floor)
      this.standGroundPos.x = THREE.MathUtils.clamp(this.standGroundPos.x + pVel.x * dt * 0.68, -6.5, 6.5);
      this.standGroundPos.z = THREE.MathUtils.clamp(this.standGroundPos.z + pVel.z * dt * 0.68, -6.5, 6.5);
      if (this._standPelvisTarget) {
        this._standPelvisTarget.x = this.standGroundPos.x;
        this._standPelvisTarget.z = this.standGroundPos.z;
      }
    } else {
      this._stumbleIntensity *= Math.exp(-6.0 * dt);
    }
    this._stumbleCompliance *= Math.exp(-7.5 * dt);

    // Real biomechanical stability-cone check:
    //  - Moderate shove / tilt -> engage Euphoria live Capture-Point balance & recovery stepping!
    //  - Catastrophic blow / pelvis collapse -> topple directly into full ragdoll!
    const maxTilt = isStumbling ? 0.64 : 1.05;
    const maxSpeed = isStumbling ? 4.35 : 5.4;
    const standGroundY = this._getGroundY(pPos.x, pPos.z);
    const droppedLow = isStumbling && pPos.y < standGroundY + pelvis.restBodyPos.y - 0.26;
    if (!(this._standGraceTimer > 0) && !(this._tableContactTimer > 0)) {
      if (tiltAngle > maxTilt || pSpeed > maxSpeed || pHorizSpeed > 4.6 || droppedLow) {
        this.goRagdoll(Math.max(pSpeed, this._lastImpactSpeed));
        return;
      }
      if (tiltAngle > 0.38 || pHorizSpeed > 1.55) {
        this.beginBalancing('chest', null, Math.max(1.2, pHorizSpeed));
        return;
      }
    }

    // Pre-impact anticipatory flinch + Euphoria reactive dodging & ducking away from the oncoming pendulum!
    this._updateThreatFlinch(dt, threatPos);
    if (this.euphoria) {
      this.euphoria.updateReactiveDodge(dt, threatPos);
    }

    // Actively pivot body smoothly to face the oncoming pendulum / direction of impact
    let lookAheadYaw = 0;
    if (threatPos) {
      const tdx = threatPos.x - pPos.x;
      const tdz = threatPos.z - pPos.z;
      const horizDist = Math.hypot(tdx, tdz);
      if (horizDist > 0.35) {
        const targetYaw = Math.atan2(tdx, tdz);
        let dYaw = targetYaw - this.standYaw;
        while (dYaw > Math.PI) dYaw -= Math.PI * 2;
        while (dYaw < -Math.PI) dYaw += Math.PI * 2;
        // Turn faster when the ball is close/closing in, steady natural pivot when tracking it overhead
        const maxTurnRate = horizDist < 3.2 ? 3.8 : 2.3;
        const maxStep = maxTurnRate * dt;
        const step = THREE.MathUtils.clamp(dYaw * Math.min(1.0, dt * 6.0), -maxStep, maxStep);
        this.standYaw += step;
        while (this.standYaw > Math.PI) this.standYaw -= Math.PI * 2;
        while (this.standYaw < -Math.PI) this.standYaw += Math.PI * 2;
        this.standQuat.setFromAxisAngle(_vYAxis, this.standYaw);
        lookAheadYaw = THREE.MathUtils.clamp(dYaw - step, -0.85, 0.85);
      }
    }

    // If Drunk Pack idle clips are loaded, cycle smoothly through drunk-idle / var1 / var2 with live dual-clip quintic crossfades!
    const idleClip = this.standUpClips[this._idleClipKey];
    if (idleClip) {
      if (!this._idleDampingSet) {
        this._setLowJointDampingForGuidedMotion();
        this._idleDampingSet = true;
      }
      const idleDt = dt * 0.75; // 25% slower, calmer idle sway
      this._idleAnimTime += idleDt;
      const xfadeLead = Math.min(0.90, idleClip.duration * 0.28);
      if (this._idleAnimTime >= idleClip.duration - xfadeLead && !this._prevIdleClipKey) {
        const nextIdx = (this._idleClipIdx + 1) % this._idleClipOrder.length;
        const nextKey = this._idleClipOrder[nextIdx];
        if (this.standUpClips[nextKey] && nextKey !== this._idleClipKey) {
          this._prevIdleClipKey = this._idleClipKey;
          this._prevIdleAnimTime = this._idleAnimTime;
          this._idleCrossfadeTimer = 0;
          this._idleCrossfadeDuration = xfadeLead;
          this._idleClipIdx = nextIdx;
          this._idleClipKey = nextKey;
          this._idleAnimTime = 0;
        }
      }

      const curIdle = this.standUpClips[this._idleClipKey] || idleClip;
      curIdle.samplePose(
        this._idleAnimTime,
        this.standGroundPos.x,
        this.standGroundPos.z,
        this.standYaw,
        this._standUpPosCurr,
        this._standUpQuatCurr
      );

      if (this._prevIdleClipKey && this.standUpClips[this._prevIdleClipKey]) {
        const prevIdle = this.standUpClips[this._prevIdleClipKey];
        this._idleCrossfadeTimer += idleDt;
        this._prevIdleAnimTime += idleDt;
        const u = THREE.MathUtils.clamp(this._idleCrossfadeTimer / Math.max(0.15, this._idleCrossfadeDuration), 0, 1);
        const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);

        prevIdle.samplePose(
          this._prevIdleAnimTime,
          this.standGroundPos.x,
          this.standGroundPos.z,
          this.standYaw,
          this._standUpPosEnd,
          this._standUpQuatEnd
        );

        for (let i = 0; i < PART_ORDER.length; i++) {
          const name = PART_ORDER[i];
          this._standUpPosCurr[name].lerpVectors(this._standUpPosEnd[name], this._standUpPosCurr[name], s);
          _qTmp1.copy(this._standUpQuatCurr[name]);
          if (this._standUpQuatEnd[name].dot(_qTmp1) < 0) {
            _qTmp1.set(-_qTmp1.x, -_qTmp1.y, -_qTmp1.z, -_qTmp1.w);
          }
          this._standUpQuatCurr[name].copy(this._standUpQuatEnd[name]).slerp(_qTmp1, s).normalize();
        }
        if (u >= 1.0) {
          this._prevIdleClipKey = null;
        }
      }

      this._offsetPoseY(
        this._standUpPosCurr,
        this._getGroundY(this.standGroundPos.x, this.standGroundPos.z)
      );
      this._applyPoseTween(dt);
      this._applyRightHandCarryPose(dt);
      this._applyStumbleAndFlinchOverlay(dt);
      if (this.euphoria) {
        this.euphoria.applyDodgeOverlay(this._standUpPosCurr, this._standUpQuatCurr, dt);
      }

      // Natural head-first anticipation: while pivoting toward the direction of impact, head & upper torso lead the turn
      if (Math.abs(lookAheadYaw) > 0.03) {
        _qStumbleMod.setFromAxisAngle(_vYAxis, lookAheadYaw * 0.25);
        this._standUpQuatCurr.chest.multiply(_qStumbleMod).normalize();
        _qStumbleMod.setFromAxisAngle(_vYAxis, lookAheadYaw * 0.55);
        this._standUpQuatCurr.head.multiply(_qStumbleMod).normalize();
      }

      // Variable impedance (Cacciatore 2024): dip PD stiffness briefly on hit so the body visibly recoils,
      // then surge active balance muscles back up as he catches himself!
      const comp = this._stumbleCompliance;
      const omegaPos = THREE.MathUtils.lerp(18.0, 9.2, comp);
      const omegaRot = THREE.MathUtils.lerp(21.0, 11.0, comp);
      const gravComp = THREE.MathUtils.lerp(0.98, 0.72, comp);
      this._driveBodiesTowardPose(this._standUpPosCurr, this._standUpQuatCurr, dt, omegaPos, omegaRot, gravComp);
      return;
    }

    this._applyStandingJointMotors(this._simTime);

    const sway = Math.sin(this._simTime * 1.45) * 0.006;
    _qTarget.copy(this.standQuat);

    // Inertia-scaled unconditionally stable PD upright torques
    this._applyUprightTorque(pelvis, _qTarget, 95, 7.5, dt);
    this._applyUprightTorque(this.parts.chest, _qTarget, 85, 7.5, dt);
    this._applyUprightTorque(this.parts.head, _qTarget, 16, 1.4, dt);

    const gMag = Math.abs(this.gravityY);
    for (const segName of ['pelvis', 'abdomen', 'chest', 'head', 'leftThigh', 'rightThigh']) {
      const seg = this.parts[segName];
      seg.body.applyImpulse({ x: 0, y: seg.mass * gMag * 0.80 * dt, z: 0 }, true);
    }

    const dx = pPos.x - (this._standPelvisTarget.x + sway);
    const dy = pPos.y - this._standPelvisTarget.y;
    const dz = pPos.z - this._standPelvisTarget.z;

    const fx = (-360 * dx - 72 * pVel.x) * dt;
    const fy = (-780 * dy - 115 * pVel.y) * dt;
    const fz = (-360 * dz - 72 * pVel.z) * dt;
    pelvis.body.applyImpulse({ x: fx, y: fy, z: fz }, true);
  }

  _updateRagdollReflexes(dt) {
    if (this._guardTimer > 0) this._guardTimer = Math.max(0, this._guardTimer - dt);
    if (this._impactCurlTimer > 0) this._impactCurlTimer = Math.max(0, this._impactCurlTimer - dt);
    if (this._clutchTimer > 0) this._clutchTimer = Math.max(0, this._clutchTimer - dt);
    if (this._rollCooldown > 0) this._rollCooldown = Math.max(0, this._rollCooldown - dt);
    if (this.handState.left.impactTimer > 0) this.handState.left.impactTimer = Math.max(0, this.handState.left.impactTimer - dt);
    if (this.handState.right.impactTimer > 0) this.handState.right.impactTimer = Math.max(0, this.handState.right.impactTimer - dt);

    const targetCurl = THREE.MathUtils.clamp(this._impactCurlTimer / 0.55, 0, 1);
    this._curlLevel += (targetCurl - this._curlLevel) * (1 - Math.exp(-12.0 * dt));
    const targetProtect = Math.max(THREE.MathUtils.clamp(this._guardTimer / 0.45, 0, 1), targetCurl);
    this._protectLevel += (targetProtect - this._protectLevel) * (1 - Math.exp(-10.0 * dt));

    // Decay transient eccentric impact compliance smoothly (~0.25s shock-absorption window)
    this._impactCompliance *= Math.exp(-4.6 * dt);

    // Measure live chest orientation & velocity for Vestibular & Parachute reflexes
    const chestBody = this.parts.chest.body;
    const pelPos = this.parts.pelvis.body.translation();
    const cPos = chestBody.translation();
    const cVel = chestBody.linvel();
    const cRot = chestBody.rotation();
    const cSpeed = Math.hypot(cVel.x, cVel.y, cVel.z);

    // Gradual neuromuscular relaxation once he is lying low and slowing down
    const ragGroundY = this._getGroundY(pelPos.x, pelPos.z);
    const relPelY = pelPos.y - ragGroundY;
    const relMaxY = Math.max(pelPos.y, cPos.y) - ragGroundY;
    const onFloorCalm = relPelY < 0.44 && cSpeed < 0.9;
    const toneTarget = onFloorCalm ? 0.25 : 0.90;
    this._neuralTone += (toneTarget - this._neuralTone) * (1.0 - Math.exp(-(onFloorCalm ? 1.8 : 0.6) * dt));

    // 1. Vestibular Head Protection: express world-up (0,1,0) in chest local frame
    _qBioP.set(cRot.x, cRot.y, cRot.z, cRot.w);
    _qBioPInv.copy(_qBioP).invert();
    _vBioUpLocal.set(0, 1, 0).applyQuaternion(_qBioPInv);

    // upZ > 0 -> chest facing sky (falling/lying on back): strong chin tuck to protect skull!
    // upZ < 0 -> chest facing ground (falling face-down): lift head slightly & turn sideways to protect nose/face!
    const upX = _vBioUpLocal.x;
    const upZ = _vBioUpLocal.z;
    const tgtVestibPitch = upZ >= 0 ? upZ * 0.58 : upZ * 0.36;
    const tgtVestibYaw = upZ < -0.25 ? (upX >= 0 ? 1 : -1) * (-upZ - 0.25) * 0.72 : 0;
    const tgtVestibRoll = -upX * 0.42;
    const vAlpha = 1.0 - Math.exp(-11.0 * dt);
    this._vestibPitch += (tgtVestibPitch - this._vestibPitch) * vAlpha;
    this._vestibYaw += (tgtVestibYaw - this._vestibYaw) * vAlpha;
    this._vestibRoll += (tgtVestibRoll - this._vestibRoll) * vAlpha;

    // 2. Parachute / Arm-Reaching Fall Reflex: active while airborne / falling toward floor
    const airborne = relMaxY > 0.46;
    const falling = cVel.y < -0.35 || (airborne && cSpeed > 1.7);
    const tgtPara = airborne && falling
      ? THREE.MathUtils.clamp((relMaxY - 0.42) / 0.55, 0.25, 1.0)
      : 0.0;
    const pRate = tgtPara > this._parachuteLevel ? 10.5 : 5.5;
    this._parachuteLevel += (tgtPara - this._parachuteLevel) * (1.0 - Math.exp(-pRate * dt));

    // 3. Airborne Self-Righting Bicycle-Pedaling Reflex when launched high through the air!
    const highAir = relMaxY > 0.68 && cSpeed > 2.2;
    const tgtPedal = highAir ? THREE.MathUtils.clamp((relMaxY - 0.62) / 0.55, 0.35, 1.0) : 0.0;
    this._airPedalAmp = (this._airPedalAmp || 0) + (tgtPedal - (this._airPedalAmp || 0)) * (1.0 - Math.exp(-8.5 * dt));
    if (this._airPedalAmp > 0.03) {
      this._airPedalPhase += dt * (8.5 + 4.5 * this._airPedalAmp);
    }

    if (this._parachuteLevel > 0.02) {
      // Predicted floor-impact direction in chest local space (velocity + gravity bias)
      _vBioFallLocal.set(cVel.x, cVel.y - 3.4, cVel.z).normalize().applyQuaternion(_qBioPInv);
      const fx = _vBioFallLocal.x; // +X = falling toward left side, -X = right side
      const fy = _vBioFallLocal.y; // +Y = head-first, -Y = feet-first
      const fz = _vBioFallLocal.z; // +Z = face-down forward fall, -Z = backward fall

      const fwdReach = THREE.MathUtils.clamp(fz, 0, 1);
      const backFlare = THREE.MathUtils.clamp(-fz, 0, 1);
      const leftFall = THREE.MathUtils.clamp(fx, 0, 1);
      const rightFall = THREE.MathUtils.clamp(-fx, 0, 1);
      const headFirst = THREE.MathUtils.clamp(fy, 0, 1);

      // Left arm shoots forward on face-down fall, abducts outward on left/back fall, reaches up if head-first
      const tgtShLY = THREE.MathUtils.clamp(-1.12 * fwdReach + 0.34 * backFlare - 0.28 * leftFall, -1.35, 0.48);
      const tgtShLZ = THREE.MathUtils.clamp(-0.22 + 0.55 * leftFall + 0.32 * backFlare + 0.85 * headFirst - 0.18 * rightFall, -0.85, 1.15);
      const tgtElbL = THREE.MathUtils.clamp(0.32 + 0.30 * backFlare + 0.22 * rightFall - 0.12 * fwdReach, 0.22, 0.95);

      // Right arm mirrored
      const tgtShRY = THREE.MathUtils.clamp(1.12 * fwdReach - 0.34 * backFlare + 0.28 * rightFall, -0.48, 1.35);
      const tgtShRZ = THREE.MathUtils.clamp(0.22 - 0.55 * rightFall - 0.32 * backFlare - 0.85 * headFirst + 0.18 * leftFall, -1.15, 0.85);
      const tgtElbR = THREE.MathUtils.clamp(0.32 + 0.30 * backFlare + 0.22 * leftFall - 0.12 * fwdReach, 0.22, 0.95);

      const tgtWristExt = THREE.MathUtils.clamp(fwdReach * 0.9 + Math.max(leftFall, rightFall) * 0.6 + headFirst * 0.8, 0, 1);

      const aAlpha = 1.0 - Math.exp(-9.5 * dt);
      this._paraShLY += (tgtShLY - this._paraShLY) * aAlpha;
      this._paraShLZ += (tgtShLZ - this._paraShLZ) * aAlpha;
      this._paraElbL += (tgtElbL - this._paraElbL) * aAlpha;
      this._paraShRY += (tgtShRY - this._paraShRY) * aAlpha;
      this._paraShRZ += (tgtShRZ - this._paraShRZ) * aAlpha;
      this._paraElbR += (tgtElbR - this._paraElbR) * aAlpha;
      this._paraWristExt += (tgtWristExt - this._paraWristExt) * aAlpha;
    }

    // Continuously drive passive muscle tone + vestibular/parachute reflexes + variable impact impedance
    this._relaxJointsForRagdoll(this._curlLevel);
    // Apply progressive exponential end-range ligament braking + velocity-triggered spinal stretch reflex
    this._applyEndRangeLigamentBraking(dt);
  }

  _updateEyesAndBlink(dt, threatPos) {
    const es = this.eyeState;
    if (!es || (!es.leftEyeBone && es.faceMeshes.length === 0)) return;

    let threatProx = 0;
    let trackingThreat = false;

    if (threatPos && (this.state === 'standing' || this.state === 'balancing' || this.state === 'ragdoll' || this.state === 'walking-back')) {
      const hBody = this.parts.head.body;
      const ht = hBody.translation();
      const hr = hBody.rotation();
      const dist = Math.hypot(threatPos.x - ht.x, threatPos.y - ht.y, threatPos.z - ht.z);
      if (dist < 7.0) {
        es._tmpHeadQuat.set(hr.x, hr.y, hr.z, hr.w).invert();
        es._tmpVec.set(threatPos.x - ht.x, threatPos.y - ht.y, threatPos.z - ht.z).applyQuaternion(es._tmpHeadQuat);
        if (es._tmpVec.z > 0.05) {
          es.targetYaw = THREE.MathUtils.clamp(Math.atan2(es._tmpVec.x, es._tmpVec.z), -0.48, 0.48);
          es.targetPitch = THREE.MathUtils.clamp(-Math.atan2(es._tmpVec.y, Math.hypot(es._tmpVec.x, es._tmpVec.z)), -0.36, 0.42);
          trackingThreat = true;
          threatProx = THREE.MathUtils.clamp(1.0 - (dist - 0.85) / 3.8, 0, 1);
        }
      }
    }

    if (!trackingThreat) {
      if (this.state === 'blending' || this.state === 'getting-up') {
        es.targetYaw = 0;
        es.targetPitch = 0.24; // Looks down toward hands & floor while getting up
      } else {
        es.saccadeTimer -= dt;
        if (es.saccadeTimer <= 0) {
          es.saccadeTimer = 0.5 + Math.random() * 1.1;
          es.targetYaw = (Math.random() - 0.5) * 0.45;
          es.targetPitch = (Math.random() - 0.45) * 0.20;
        }
      }
    }

    const saccadeAlpha = 1.0 - Math.exp(-22.0 * dt);
    es.yaw += (es.targetYaw - es.yaw) * saccadeAlpha;
    es.pitch += (es.targetPitch - es.pitch) * saccadeAlpha;

    let spontBlink = 0;
    if (es.blinkPhase >= 0) {
      es.blinkPhase += dt;
      if (es.blinkPhase < 0.055) spontBlink = es.blinkPhase / 0.055;
      else if (es.blinkPhase < 0.075) spontBlink = 1.0;
      else if (es.blinkPhase < 0.19) {
        const u = (es.blinkPhase - 0.075) / 0.115;
        spontBlink = 1.0 - u * u * (3.0 - 2.0 * u);
      } else {
        es.blinkPhase = -1;
        es.nextBlinkTimer = 1.2 + Math.random() * 2.2;
      }
    } else {
      es.nextBlinkTimer -= dt;
      if (es.nextBlinkTimer <= 0) es.blinkPhase = 0;
    }

    let impactBlink = 0;
    let impactSquint = 0;
    let impactBrowDrop = 0;
    if (es.impactHoldTimer > 0) {
      es.impactHoldTimer = Math.max(0, es.impactHoldTimer - dt);
      impactBlink = Math.min(1.0, 0.78 + es.impactStrength * 0.30);
      impactSquint = es.impactStrength * 0.85;
      impactBrowDrop = es.impactStrength * 0.72;
    } else if (es.impactStrength > 0.005) {
      es.impactStrength *= Math.exp(-5.0 * dt);
      impactBlink = es.impactStrength * 0.55;
      impactSquint = es.impactStrength * 0.50;
      impactBrowDrop = es.impactStrength * 0.40;
    }

    const effortSquint = (this.state === 'getting-up' || this.state === 'blending') ? 0.28 : 0.0;
    const closeFlinch = THREE.MathUtils.clamp((threatProx - 0.72) / 0.28, 0, 1);
    const startleWide = THREE.MathUtils.clamp(threatProx * 1.35, 0, 1) * (1.0 - closeFlinch) * (1.0 - impactBlink);

    const targetBlink = Math.min(1.0, Math.max(spontBlink, impactBlink, closeFlinch * 0.65));
    const targetSquint = Math.min(1.0, Math.max(impactSquint, closeFlinch * 0.70, effortSquint));
    const targetWide = startleWide * 0.72;
    const targetBrowDrop = Math.min(1.0, Math.max(impactBrowDrop, closeFlinch * 0.50, effortSquint));
    const targetBrowRaise = startleWide * 0.70;
    const targetMouthOpen = Math.max(startleWide * 0.45, impactSquint * 0.35);

    const blinkRate = targetBlink > es.blinkWeight ? 38.0 : 14.0;
    es.blinkWeight += (targetBlink - es.blinkWeight) * (1.0 - Math.exp(-blinkRate * dt));
    es.squintWeight += (targetSquint - es.squintWeight) * (1.0 - Math.exp(-18.0 * dt));
    es.wideWeight += (targetWide - es.wideWeight) * (1.0 - Math.exp(-16.0 * dt));
    es.browDropWeight += (targetBrowDrop - es.browDropWeight) * (1.0 - Math.exp(-18.0 * dt));
    es.browRaiseWeight += (targetBrowRaise - es.browRaiseWeight) * (1.0 - Math.exp(-14.0 * dt));
    es.mouthOpenWeight += (targetMouthOpen - es.mouthOpenWeight) * (1.0 - Math.exp(-16.0 * dt));
  }

  _applyEyesAndBlink() {
    const es = this.eyeState;
    if (!es) return;

    if (es.leftEyeBone && es.rightEyeBone) {
      const yawAxis = this.isCC3 ? _vZAxis : _vYAxis;
      es._qYaw.setFromAxisAngle(yawAxis, es.yaw);
      es._qPitch.setFromAxisAngle(_vXAxis, es.pitch);

      es.leftEyeBone.quaternion.copy(es.leftRestQuat).multiply(es._qYaw).multiply(es._qPitch);
      es.leftEyeBone.updateMatrixWorld(false);

      es.rightEyeBone.quaternion.copy(es.rightRestQuat).multiply(es._qYaw).multiply(es._qPitch);
      es.rightEyeBone.updateMatrixWorld(false);
    }

    // Open lower jaw bone cleanly in sync with mouth-open morphs so lower teeth & tongue follow the chin!
    if (es.jawBone && es.jawRestQuat) {
      es._qJaw.setFromAxisAngle(_vZAxis, es.mouthOpenWeight * 0.24);
      es.jawBone.quaternion.copy(es.jawRestQuat).multiply(es._qJaw);
      es.jawBone.updateMatrixWorld(false);
    }

    if (es.faceMeshes.length > 0) {
      const blink = es.blinkWeight;
      const openScale = 1.0 - blink * 0.85;
      // Keep lips naturally sealed at rest (zero baseline Mouth_Frown that pulled lips back into teeth!)
      const frown = es.browDropWeight * 0.28;
      const lookL = THREE.MathUtils.clamp(es.yaw / 0.48, 0, 1) * openScale;
      const lookR = THREE.MathUtils.clamp(-es.yaw / 0.48, 0, 1) * openScale;
      const lookD = THREE.MathUtils.clamp(es.pitch / 0.42, 0, 1) * openScale;
      const lookU = THREE.MathUtils.clamp(-es.pitch / 0.36, 0, 1) * openScale;

      for (let i = 0; i < es.faceMeshes.length; i++) {
        const { mesh, dict } = es.faceMeshes[i];
        const inf = mesh.morphTargetInfluences;
        const setM = (name, val) => {
          const idx = dict[name];
          if (idx !== undefined) inf[idx] = THREE.MathUtils.clamp(val, 0, 1);
        };

        setM('Eye_Blink_L', blink);
        setM('Eye_Blink_R', blink);
        setM('Eye_Squint_L', es.squintWeight);
        setM('Eye_Squint_R', es.squintWeight);
        setM('Eye_Wide_L', es.wideWeight * openScale);
        setM('Eye_Wide_R', es.wideWeight * openScale);
        setM('Brow_Drop_L', es.browDropWeight);
        setM('Brow_Drop_R', es.browDropWeight);
        setM('Brow_Compress_L', es.browDropWeight * 0.85);
        setM('Brow_Compress_R', es.browDropWeight * 0.85);
        setM('Brow_Raise_Inner_L', es.browRaiseWeight);
        setM('Brow_Raise_Inner_R', es.browRaiseWeight);
        setM('Brow_Raise_Outer_L', es.browRaiseWeight * 0.65);
        setM('Brow_Raise_Outer_R', es.browRaiseWeight * 0.65);
        setM('Mouth_Frown_L', frown);
        setM('Mouth_Frown_R', frown);
        setM('V_Open', es.mouthOpenWeight * 0.72);
        setM('V_Lip_Open', es.mouthOpenWeight * 0.45);
        setM('Eye_L_Look_L', lookL);
        setM('Eye_R_Look_L', lookL);
        setM('Eye_L_Look_R', lookR);
        setM('Eye_R_Look_R', lookR);
        setM('Eye_L_Look_Down', lookD);
        setM('Eye_R_Look_Down', lookD);
        setM('Eye_L_Look_Up', lookU);
        setM('Eye_R_Look_Up', lookU);
      }
    }
  }

  onColliderImpact(handle, contactPt = null, contactNorm = null, impactSpeed = 0.0, isExternalHit = true, isPendulumHit = false, isTableHit = false) {
    const partName = this.colliderToPart.get(handle);
    if (!partName) return;

    // Only knock into ragdoll from actual pendulum strikes (never from floor footsteps, tables, or rolling cans!)
    if (isTableHit) {
      this._tableContactTimer = 0.75;
    }
    if (isExternalHit && isPendulumHit) {
      const isCoreHit = partName === 'pelvis' || partName === 'abdomen' || partName === 'chest' || partName === 'head';
      if (this.state === 'standing' || this.state === 'picking-up') {
        // Realistic human resistance vs 200 kg ball: glancing/slow blows trigger Euphoria stagger-steps;
        // solid strikes knock him straight into full ragdoll!
        const baseKnockdown = isCoreHit ? 3.4 : 4.4;
        const knockdownThreshold = baseKnockdown * (1.0 - 0.35 * this._stumbleIntensity);
        if (impactSpeed >= knockdownThreshold) {
          this.goRagdoll(impactSpeed);
        } else if (impactSpeed >= 0.35) {
          this.beginBalancing(partName, contactNorm, impactSpeed);
        }
      } else if (this.state === 'balancing') {
        // Already off-balance: a moderate follow-up hit puts him straight down
        const balKnockdown = isCoreHit ? 2.2 : 3.0;
        if (impactSpeed >= balKnockdown) {
          this.goRagdoll(impactSpeed);
        } else if (impactSpeed >= 0.40) {
          this.beginBalancing(partName, contactNorm, impactSpeed);
        }
      } else if (this.state === 'walking-back') {
        const walkKnockdown = isCoreHit ? 2.8 : 3.6;
        if (impactSpeed >= walkKnockdown) {
          this.goRagdoll(impactSpeed);
        } else if (impactSpeed >= 0.45) {
          this.beginBalancing(partName, contactNorm, impactSpeed);
        }
      } else if ((this.state === 'blending' || this.state === 'getting-up') && impactSpeed > 1.2) {
        this.goRagdoll(impactSpeed);
      } else if (this.state === 'ragdoll' && impactSpeed > 1.5) {
        // Reset the 5s stand-up watchdog on a fresh pendulum strike while already down
        this._ragdollTimer = 0;
        this._neuralTone = THREE.MathUtils.clamp(this._neuralTone - impactSpeed * 0.04, 0.25, 1.0);
        this._impactCompliance = Math.max(this._impactCompliance, 0.72);
      }
    } else if (this.state === 'ragdoll' && impactSpeed > 1.6) {
      // Variable impedance on ground/obstacle slam (Cacciatore 2024; Llobera & Charbonnier 2023):
      // momentarily yield stiffness and boost eccentric damping so limbs absorb shock instead of bouncing!
      const slamSev = THREE.MathUtils.clamp((impactSpeed - 1.5) / 5.0, 0.35, 1.0);
      this._impactCompliance = Math.max(this._impactCompliance, slamSev);
      if (impactSpeed > 4.2) {
        this._neuralTone = Math.max(0.20, this._neuralTone - slamSev * 0.22);
      }
      // High-speed horizontal momentum landing roll: tuck shoulder & roll naturally with velocity instead of flat skidding!
      if (this._rollCooldown <= 0 && impactSpeed > 3.1 && (partName === 'chest' || partName === 'pelvis' || partName === 'leftUpperArm' || partName === 'rightUpperArm')) {
        const pv = this.parts.pelvis.body.linvel();
        const hSpd = Math.hypot(pv.x, pv.z);
        if (hSpd > 2.8) {
          this._rollCooldown = 0.85;
          // Roll axis perpendicular to horizontal travel direction (y x v_horiz)
          const rx = -pv.z / hSpd;
          const rz = pv.x / hSpd;
          const rollImp = Math.min(5.5, hSpd * 0.85);
          this.parts.chest.body.applyTorqueImpulse({ x: rx * rollImp, y: 0, z: rz * rollImp }, true);
          this.parts.pelvis.body.applyTorqueImpulse({ x: rx * rollImp * 0.75, y: 0, z: rz * rollImp * 0.75 }, true);
        }
      }
    }

    if (isExternalHit && impactSpeed > 1.2) {
      this._lastImpactSpeed = Math.max(this._lastImpactSpeed, impactSpeed);
      const headOrTorso = partName === 'head' || partName === 'chest' || partName === 'abdomen';
      this._guardTimer = Math.max(this._guardTimer, headOrTorso ? 0.50 : 0.28);
      if (impactSpeed >= 2.2) {
        this._impactCurlTimer = Math.max(this._impactCurlTimer, headOrTorso ? 0.55 : 0.32);
        this._clutchPart = partName;
        this._clutchTimer = Math.max(this._clutchTimer, headOrTorso ? 0.85 : 0.55);
      }
      if (this.eyeState) {
        const sev = THREE.MathUtils.clamp((impactSpeed - 1.2) / 5.0, 0.4, 1.0);
        this.eyeState.impactHoldTimer = Math.max(this.eyeState.impactHoldTimer, headOrTorso ? 0.38 : 0.22);
        this.eyeState.impactStrength = Math.max(this.eyeState.impactStrength, sev);
      }
    }

    if (partName === 'leftHand' || partName === 'leftForeArm') {
      this.handState.left.impactTimer = 0.30;
    } else if (partName === 'rightHand' || partName === 'rightForeArm') {
      this.handState.right.impactTimer = 0.30;
    }

    if (this.softBody) {
      this.softBody.onImpact(partName, contactPt, contactNorm, impactSpeed, isExternalHit, isPendulumHit);
    }
  }

  capturePreviousPose() {
    const list = this.partList;
    for (let i = 0; i < list.length; i++) {
      const part = list[i];
      const t = part.body.translation();
      const r = part.body.rotation();
      part.prevPos.set(t.x, t.y, t.z);
      part.prevQuat.set(r.x, r.y, r.z, r.w);
    }
    if (this.softBody) {
      this.softBody.capturePreviousPose();
    }
  }

  _snapshotCurrentPoses() {
    const list = this.partList;
    for (let i = 0; i < list.length; i++) {
      const part = list[i];
      const t = part.body.translation();
      const r = part.body.rotation();
      part.currPos.set(t.x, t.y, t.z);
      part.currQuat.set(r.x, r.y, r.z, r.w);
    }
  }

  postStep(dt) {
    if (this.softBody) {
      this.softBody.step(dt);
    }
  }

  _getPartInterpolatedPose(part, alpha, outPos, outQuat) {
    if (!this._poseSnapFresh) {
      const t = part.body.translation();
      const r = part.body.rotation();
      part.currPos.set(t.x, t.y, t.z);
      part.currQuat.set(r.x, r.y, r.z, r.w);
    }
    if (alpha >= 0.9999) {
      if (outPos) outPos.copy(part.currPos);
      if (outQuat) outQuat.copy(part.currQuat);
    } else {
      if (outPos) outPos.copy(part.prevPos).lerp(part.currPos, alpha);
      if (outQuat) outQuat.copy(part.prevQuat).slerp(part.currQuat, alpha);
    }
  }

  getCenterOfMass(out = new THREE.Vector3(), alpha = 1.0) {
    this._getPartInterpolatedPose(this.parts.pelvis, alpha, _sBodyPos, null);
    const px = _sBodyPos.x, py = _sBodyPos.y, pz = _sBodyPos.z;
    this._getPartInterpolatedPose(this.parts.chest, alpha, _sBodyPos, null);
    return out.set(px * 0.55 + _sBodyPos.x * 0.45, py * 0.55 + _sBodyPos.y * 0.45, pz * 0.55 + _sBodyPos.z * 0.45);
  }

  getTelemetry() {
    const pPos = this.parts.pelvis.body.translation();
    const dist = Math.hypot(pPos.x - this.homeGroundPos.x, pPos.z - this.homeGroundPos.z);
    let label = this._stumbleTimer > 0.05 ? 'STUMBLING' : (this.standUpClips['loco-idle'] ? 'STANDING' : 'DRUNK IDLE');
    if (this.state === 'standing' && this.euphoria && this.euphoria.dodgeLevel > 0.25) {
      label = this.euphoria.duckLevel > 0.35 ? 'DUCKING' : 'DODGING';
    }
    if (this.state === 'ragdoll') label = 'RAGDOLL';
    else if (this.state === 'balancing') {
      const n = this.euphoria ? this.euphoria.stepCount : 0;
      const slipping = this.euphoria && this.euphoria._slipFootTimer > 0.05;
      label = slipping ? 'SLIPPING!' : (n > 0 ? `BALANCING (${n} STEP${n === 1 ? '' : 'S'})` : 'BALANCING');
    }
    else if (this.state === 'picking-up') label = 'PICKING UP PAINT';
    else if (this.state === 'blending') label = this._activeClipType === 'face-down' ? 'ALIGNING (FACE DOWN)' : 'ALIGNING (FACE UP)';
    else if (this.state === 'getting-up') label = this._activeClipType === 'face-down' ? 'STANDING UP (DOWN)' : 'STANDING UP (UP)';
    else if (this.state === 'walking-back') {
      if (this._navLabel) {
        label = this._navLabel;
      } else if (this.usePhysicsLocomotion && this.euphoria) {
        label = this.euphoria.locoMode === 'RUNNING' ? 'EUPHORIA RUN' : (this.euphoria.locoMode === 'TURNING' ? 'TURNING' : 'EUPHORIA WALK');
      } else {
        const niceNames = {
          'loco-walk': 'WALKING',
          'loco-run': 'RUNNING',
          'loco-turn-left': 'TURNING LEFT',
          'loco-turn-right': 'TURNING RIGHT',
          'loco-strafe-walk-left': 'STRAFING LEFT',
          'loco-strafe-walk-right': 'STRAFING RIGHT',
          'loco-strafe-left': 'SIDESTEP LEFT',
          'loco-strafe-right': 'SIDESTEP RIGHT',
          'drunk-walk': 'DRUNK WALK',
          'drunk-walk-backwards': 'WALKING BACKWARDS',
          'drunk-turn': 'DRUNK TURN',
          'drunk-walking-turn': 'WALKING TURN',
          'backward-walking-turn': 'BACKWARD TURN',
          'drunk-run-forward': 'DRUNK RUN',
          'drunk-run-backward': 'RUN BACKWARDS',
          'drunk-running-left-turn': 'RUNNING TURN',
          'run-backward-arc-right': 'BACKWARD ARC',
          walking: 'WALKING BACK',
        };
        label = niceNames[this._walkClipKey] || 'WALKING BACK';
      }
    }

    return {
      state: this.state,
      label,
      clipType: this._activeClipType,
      peakSpeed: this._peakSpeed,
      impactSpeed: this._lastImpactSpeed,
      distance: Math.max(dist, this._maxDistance),
    };
  }

  syncToVisuals(alpha = 1.0) {
    // Single-pass Rapier WASM pose snapshot per frame (eliminates ~50% redundant FFI calls!)
    this._snapshotCurrentPoses();
    this._poseSnapFresh = true;

    if (this.debugGroup.visible) {
      const list = this.partList;
      for (let i = 0; i < list.length; i++) {
        const part = list[i];
        this._getPartInterpolatedPose(part, alpha, _sBodyPos, _sBodyQuat);
        part.debugMesh.position.copy(_sBodyPos);
        part.debugMesh.quaternion.copy(_sBodyQuat);
      }
    }

    this._syncSkeletonBones(alpha);

    if (this.softBody) {
      this.softBody.syncToUniforms(alpha);
    }

    this._poseSnapFresh = false;
  }

  _syncSkeletonBones(alpha = 1.0) {
    const pelvisPart = this.parts.pelvis;
    const hipsBone = this.bones[pelvisPart.boneName];
    this._getPartInterpolatedPose(pelvisPart, alpha, _sBodyPos, _sBodyQuat);

    _sHipsWorldPos.copy(pelvisPart.bodyToBonePosLocal).applyQuaternion(_sBodyQuat).add(_sBodyPos);
    _sTargetWorldQuat.copy(_sBodyQuat).multiply(pelvisPart.bodyToBoneQuat);

    this.model.updateMatrixWorld(false);
    _sInvParentMatrix.copy(hipsBone.parent.matrixWorld).invert();
    hipsBone.position.copy(_sHipsWorldPos).applyMatrix4(_sInvParentMatrix);

    hipsBone.parent.updateWorldMatrix(true, false);
    hipsBone.parent.getWorldQuaternion(_sParentWorldQuat);
    hipsBone.quaternion.copy(_sParentWorldQuat).invert().multiply(_sTargetWorldQuat);
    hipsBone.updateMatrixWorld(false);

    const syncBone = (partName) => {
      const part = this.parts[partName];
      const bone = this.bones[part.boneName];
      this._getPartInterpolatedPose(part, alpha, null, _sBodyQuat);
      _sTargetWorldQuat.copy(_sBodyQuat).multiply(part.bodyToBoneQuat);

      bone.parent.updateWorldMatrix(true, false);
      bone.parent.getWorldQuaternion(_sParentWorldQuat);
      bone.quaternion.copy(_sParentWorldQuat).invert().multiply(_sTargetWorldQuat);
      bone.updateMatrixWorld(false);
    };

    const blendIntermediateBone = (boneName, parentPartName, childPartName, t) => {
      const bone = this.bones[boneName];
      if (!bone) return;
      this._getPartInterpolatedPose(this.parts[parentPartName], alpha, null, _sQA);
      this._getPartInterpolatedPose(this.parts[childPartName], alpha, null, _sQB);
      _sQHalf.copy(_sQA).slerp(_sQB, t);
      _sTargetWorldQuat.copy(_sQHalf).multiply(this.restWorldQuats[boneName]);

      bone.parent.updateWorldMatrix(true, false);
      bone.parent.getWorldQuaternion(_sParentWorldQuat);
      bone.quaternion.copy(_sParentWorldQuat).invert().multiply(_sTargetWorldQuat);
      bone.updateMatrixWorld(false);
    };

    syncBone('abdomen');
    blendIntermediateBone('mixamorig12Spine1', 'abdomen', 'chest', 0.45);
    syncBone('chest');
    blendIntermediateBone('mixamorig12Neck', 'chest', 'head', 0.40);
    syncBone('head');
    this._applyEyesAndBlink();

    blendIntermediateBone('mixamorig12LeftShoulder', 'chest', 'leftUpperArm', 0.18);
    syncBone('leftUpperArm');
    syncBone('leftForeArm');
    syncBone('leftHand');
    this._syncFingers('left');

    blendIntermediateBone('mixamorig12RightShoulder', 'chest', 'rightUpperArm', 0.18);
    syncBone('rightUpperArm');
    syncBone('rightForeArm');
    syncBone('rightHand');
    this._syncFingers('right');

    syncBone('leftThigh');
    syncBone('leftShin');
    syncBone('leftFoot');

    syncBone('rightThigh');
    syncBone('rightShin');
    syncBone('rightFoot');

    // Single final clean hierarchy sync for all un-synced twist/leaf/toe bones (replaces 21 redundant recursive traversals!)
    hipsBone.updateMatrixWorld(true);
  }

  _syncFingers(side) {
    const fingers = this.fingerBones[side];
    const hs = this.handState[side];
    const impactClench = THREE.MathUtils.clamp(hs.impactTimer / 0.30, 0, 1);
    const isPushingGround = this.state === 'getting-up' || this.state === 'blending';
    const carryGrip = side === 'right' ? this._carryBlend : 0;
    const euUrgency = this.state === 'balancing' && this.euphoria ? this.euphoria.urgency : 0;
    const braceOpen = Math.max(this._parachuteLevel * 0.9, this._stumbleIntensity * 0.75, this._flinchLevel * 0.5, euUrgency * 0.85);
    let baseCurl = isPushingGround
      ? 0.08 // Open palms flat to brace against the floor while standing up
      : this.isStanding
        ? THREE.MathUtils.lerp(0.24, 0.06, braceOpen)
        : THREE.MathUtils.lerp(THREE.MathUtils.lerp(0.14, 0.42, this._protectLevel) + impactClench * 0.35, 0.05, this._parachuteLevel);
    if (carryGrip > 0.01) {
      // Firmly curl right-hand fingers into a closed fist around the upright paint tin wire bail handle!
      baseCurl = THREE.MathUtils.lerp(baseCurl, 0.92, carryGrip);
    }
    const splayBase = carryGrip > 0.2
      ? 0.01
      : (isPushingGround ? 0.08 : THREE.MathUtils.lerp(this.isStanding ? 0.03 : 0.055, 0.11, braceOpen));

    const curlAxis = this.isCC3 ? _vZAxis : _vXAxis;
    const splayAxis = this.isCC3 ? _vXAxis : _vZAxis;
    const curlSign = this.isCC3 ? (side === 'left' ? -1 : 1) : 1;

    for (let i = 0; i < fingers.length; i++) {
      const f = fingers[i];
      const curlAngle = Math.max(-0.02, baseCurl * f.curlMul) * curlSign;
      _qFingerCurl.setFromAxisAngle(curlAxis, curlAngle);
      f.bone.quaternion.copy(f.restQuat).multiply(_qFingerCurl);
      if (f.splayMul !== 0) {
        _qFingerSplay.setFromAxisAngle(splayAxis, splayBase * f.splayMul);
        f.bone.quaternion.multiply(_qFingerSplay);
      }
      f.bone.updateMatrixWorld(false);
    }
  }
}

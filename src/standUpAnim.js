import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';

// Kinematic hierarchy order from root pelvis outward so FK preserves exact ragdoll joint anchors
export const PART_ORDER = [
  'pelvis',
  'abdomen',
  'chest',
  'head',
  'leftUpperArm',
  'leftForeArm',
  'leftHand',
  'rightUpperArm',
  'rightForeArm',
  'rightHand',
  'leftThigh',
  'leftShin',
  'leftFoot',
  'rightThigh',
  'rightShin',
  'rightFoot',
];

const PART_TO_MIXAMO_BONE = {
  pelvis: 'Hips',
  abdomen: 'Spine',
  chest: 'Spine2',
  head: 'Head',
  leftUpperArm: 'LeftArm',
  leftForeArm: 'LeftForeArm',
  leftHand: 'LeftHand',
  rightUpperArm: 'RightArm',
  rightForeArm: 'RightForeArm',
  rightHand: 'RightHand',
  leftThigh: 'LeftUpLeg',
  leftShin: 'LeftLeg',
  leftFoot: 'LeftFoot',
  rightThigh: 'RightUpLeg',
  rightShin: 'RightLeg',
  rightFoot: 'RightFoot',
};

const _qWorld = new THREE.Quaternion();
const _qDelta = new THREE.Quaternion();
const _vPos = new THREE.Vector3();
const _vA1 = new THREE.Vector3();
const _vA2 = new THREE.Vector3();
const _vZ = new THREE.Vector3(0, 0, 1);
const _vY = new THREE.Vector3(0, 1, 0);
const _qYaw = new THREE.Quaternion();
const _sQA = new THREE.Quaternion();
const _sQB = new THREE.Quaternion();
const _sPA = new THREE.Vector3();
const _sPB = new THREE.Vector3();

function buildClipObject({
  name,
  duration,
  fps,
  frameCount,
  numParts,
  positions,
  quaternions,
  startPelvisPos,
  startBodyDirXZ,
  forwardSpeed,
  signedSpeed = 0,
  turnRate = 0,
  isLoop,
}) {
  return {
    name,
    duration,
    fps,
    frameCount,
    numParts,
    positions,
    quaternions,
    startPelvisPos,
    startBodyDirXZ,
    forwardSpeed,
    signedSpeed,
    turnRate,
    isLoop,

    /**
     * Evaluates the smooth interpolated pose of all 16 ragdoll segments at time `t` (seconds),
     * rotated by `alignYaw` around Y and translated horizontally by `(alignX, 0, alignZ)`.
     * Zero allocations per call.
     */
    samplePose(t, alignX, alignZ, alignYaw, outPosMap, outQuatMap) {
      let clamped;
      if (isLoop && duration > 0) {
        clamped = ((t % duration) + duration) % duration;
      } else {
        clamped = THREE.MathUtils.clamp(t, 0, duration);
      }
      const fFloat = (clamped / duration) * (frameCount - 1);
      const f0 = Math.min(frameCount - 1, Math.floor(fFloat));
      const f1 = isLoop ? (f0 + 1) % frameCount : Math.min(frameCount - 1, f0 + 1);
      const alpha = fFloat - f0;

      _qYaw.setFromAxisAngle(_vY, alignYaw);

      const pBase0 = f0 * numParts * 3;
      const pBase1 = f1 * numParts * 3;
      const qBase0 = f0 * numParts * 4;
      const qBase1 = f1 * numParts * 4;

      for (let pi = 0; pi < numParts; pi++) {
        const partName = PART_ORDER[pi];

        _sPA.set(positions[pBase0 + pi * 3], positions[pBase0 + pi * 3 + 1], positions[pBase0 + pi * 3 + 2]);
        _sPB.set(positions[pBase1 + pi * 3], positions[pBase1 + pi * 3 + 1], positions[pBase1 + pi * 3 + 2]);
        _sPA.lerp(_sPB, alpha);

        _sQA.set(
          quaternions[qBase0 + pi * 4],
          quaternions[qBase0 + pi * 4 + 1],
          quaternions[qBase0 + pi * 4 + 2],
          quaternions[qBase0 + pi * 4 + 3]
        );
        _sQB.set(
          quaternions[qBase1 + pi * 4],
          quaternions[qBase1 + pi * 4 + 1],
          quaternions[qBase1 + pi * 4 + 2],
          quaternions[qBase1 + pi * 4 + 3]
        );
        if (_sQA.dot(_sQB) < 0) {
          _sQB.set(-_sQB.x, -_sQB.y, -_sQB.z, -_sQB.w);
        }
        _sQA.slerp(_sQB, alpha);

        _sPA.applyQuaternion(_qYaw);
        _sPA.x += alignX;
        _sPA.z += alignZ;
        outPosMap[partName].copy(_sPA);

        outQuatMap[partName].copy(_qYaw).multiply(_sQA).normalize();
      }
    },
  };
}

/**
 * Loads a pre-baked JSON pose clip (~50-170 KB) in milliseconds with zero main-thread FBX stalls.
 */
export async function loadPrebakedClip(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  const data = await res.json();
  return buildClipObject({
    name: data.name,
    duration: data.duration,
    fps: data.fps,
    frameCount: data.frameCount,
    numParts: data.numParts,
    positions: new Float32Array(data.positions),
    quaternions: new Float32Array(data.quaternions),
    startPelvisPos: new THREE.Vector3(data.startPelvisPos[0], data.startPelvisPos[1], data.startPelvisPos[2]),
    startBodyDirXZ: new THREE.Vector2(data.startBodyDirXZ[0], data.startBodyDirXZ[1]),
    forwardSpeed: data.forwardSpeed || 0,
    signedSpeed: data.signedSpeed || 0,
    turnRate: data.turnRate || 0,
    isLoop: !!data.isLoop,
  });
}

function disposeObject3D(root) {
  root.traverse((obj) => {
    if (obj.geometry) obj.geometry.dispose();
    if (obj.material) {
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (!m) continue;
        for (const k of ['map', 'normalMap', 'bumpMap', 'alphaMap', 'roughnessMap', 'metalnessMap', 'specularMap']) {
          if (m[k] && typeof m[k].dispose === 'function') m[k].dispose();
        }
        m.dispose();
      }
    }
  });
}

/**
 * Loads a Mixamo animation FBX (face up / face down) and bakes a compact 60 Hz library of
 * anatomically retargeted 16-part ragdoll poses (exact FK on the target ragdoll's joint lengths,
 * with CC3 A-pose arm compensation and floor-contact ground clearance).
 * Immediately disposes the heavy FBX meshes/textures after baking to keep memory low.
 */
export async function loadAndBakeStandUpClip(url, ragdoll, options = {}) {
  const loader = new FBXLoader();
  const fbx = await new Promise((resolve, reject) => {
    loader.load(url, resolve, undefined, reject);
  });

  const clip = bakeStandUpClipFromFbx(fbx, ragdoll, options);
  disposeObject3D(fbx);
  return clip;
}

export function bakeStandUpClipFromFbx(fbx, ragdoll, options = {}) {
  const sampleFps = options.fps ?? 60;
  const startOffset = options.startOffset ?? 0.0;
  const endTrim = options.endTrim ?? 0.0;
  const stripRootForward = !!options.stripRootForward;
  const stripRootYaw = !!options.stripRootYaw;
  const isLoop = !!options.loop;

  // Locate the main non-empty animation clip
  const rawClip = (fbx.animations || []).find((a) => a.duration > 0.1 && a.tracks.length > 0);
  if (!rawClip) {
    throw new Error('No animation tracks found in stand-up FBX');
  }

  // Extract primary bones by canonical stripped Mixamo name
  const srcBones = {};
  fbx.traverse((obj) => {
    if (obj.isBone && obj.parent?.name !== obj.name) {
      const stripped = obj.name.replace(/^mixamorig\d*:?/, '');
      if (!srcBones[stripped]) srcBones[stripped] = obj;
    }
  });

  // Scale source FBX to meters
  fbx.position.set(0, 0, 0);
  fbx.rotation.set(0, 0, 0);
  fbx.scale.setScalar(1.0);
  fbx.updateMatrixWorld(true);
  const rawHipsY = new THREE.Vector3().setFromMatrixPosition(srcBones.Hips.matrixWorld).y;
  const srcScale = rawHipsY > 10.0 ? 0.01 : 1.0;
  fbx.scale.setScalar(srcScale);
  fbx.updateMatrixWorld(true);

  const srcRestHipsPos = new THREE.Vector3().setFromMatrixPosition(srcBones.Hips.matrixWorld);
  const targetRestPelvisY = ragdoll.parts.pelvis.restBodyPos.y;
  const heightScale = targetRestPelvisY / Math.max(0.2, srcRestHipsPos.y);

  // Measure source bind-pose arm elevation (Mixamo T-pose ~ 0 rad) vs target Old Man bind-pose arm elevation (CC3 A-pose ~ -0.514 rad)
  const srcLArmPos = new THREE.Vector3().setFromMatrixPosition(srcBones.LeftArm.matrixWorld);
  const srcLForePos = new THREE.Vector3().setFromMatrixPosition(srcBones.LeftForeArm.matrixWorld);
  const srcRArmPos = new THREE.Vector3().setFromMatrixPosition(srcBones.RightArm.matrixWorld);
  const srcRForePos = new THREE.Vector3().setFromMatrixPosition(srcBones.RightForeArm.matrixWorld);

  const srcArmElevL = Math.atan2(srcLForePos.y - srcLArmPos.y, Math.max(0.01, srcLForePos.x - srcLArmPos.x));
  const srcArmElevR = Math.atan2(srcRForePos.y - srcRArmPos.y, Math.max(0.01, srcRArmPos.x - srcRForePos.x));

  const targetArmElevL = ragdoll.restArmElevL ?? 0;
  const targetArmElevR = ragdoll.restArmElevR ?? 0;

  // Compensation quaternions convert T-pose deltas cleanly onto an A-pose rig (zero arm-in-rib offset!)
  const qCompArmL = new THREE.Quaternion().setFromAxisAngle(_vZ, srcArmElevL - targetArmElevL);
  const qCompArmR = new THREE.Quaternion().setFromAxisAngle(_vZ, -(srcArmElevR - targetArmElevR));
  const qIdent = new THREE.Quaternion();

  const partCompQuat = {};
  for (const partName of PART_ORDER) {
    if (partName === 'leftUpperArm' || partName === 'leftForeArm' || partName === 'leftHand') {
      partCompQuat[partName] = qCompArmL;
    } else if (partName === 'rightUpperArm' || partName === 'rightForeArm' || partName === 'rightHand') {
      partCompQuat[partName] = qCompArmR;
    } else {
      partCompQuat[partName] = qIdent;
    }
  }

  // Record inverse rest world quaternions of each source bone in bind pose
  const srcInvRestQuat = {};
  for (const partName of PART_ORDER) {
    const b = srcBones[PART_TO_MIXAMO_BONE[partName]];
    const q = new THREE.Quaternion();
    if (b) b.getWorldQuaternion(q);
    srcInvRestQuat[partName] = q.invert();
  }

  // Build FK parent-child anchor table directly from the target ragdoll's exact geometry
  const fkEdges = ragdoll.getFkEdges();

  // Sample animation at 60 Hz
  const mixer = new THREE.AnimationMixer(fbx);
  const action = mixer.clipAction(rawClip);
  action.play();

  const tStart = THREE.MathUtils.clamp(startOffset, 0, Math.max(0, rawClip.duration - 0.5));
  const tEnd = THREE.MathUtils.clamp(rawClip.duration - endTrim, tStart + 0.5, rawClip.duration - 0.001);
  const duration = tEnd - tStart;
  const frameCount = Math.max(2, Math.ceil(duration * sampleFps) + 1);

  // Measure root horizontal travel & yaw progression for locomotion / turn clips
  let rootStartX = 0, rootStartZ = 0, rootTravelX = 0, rootTravelZ = 0;
  let rootStartYaw = 0, rootTravelYaw = 0;
  let forwardSpeed = 0;
  let signedSpeed = 0;
  let turnRate = 0;

  if (stripRootForward || stripRootYaw) {
    mixer.setTime(tStart);
    fbx.updateMatrixWorld(true);
    const p0 = new THREE.Vector3().setFromMatrixPosition(srcBones.Hips.matrixWorld);
    const q0 = new THREE.Quaternion();
    srcBones.Hips.getWorldQuaternion(q0);
    const f0 = new THREE.Vector3(0, 0, 1).applyQuaternion(q0);
    const y0 = Math.atan2(f0.x, f0.z);

    mixer.setTime(tEnd);
    fbx.updateMatrixWorld(true);
    const p1 = new THREE.Vector3().setFromMatrixPosition(srcBones.Hips.matrixWorld);
    const q1 = new THREE.Quaternion();
    srcBones.Hips.getWorldQuaternion(q1);
    const f1 = new THREE.Vector3(0, 0, 1).applyQuaternion(q1);
    const y1 = Math.atan2(f1.x, f1.z);

    rootStartX = p0.x * heightScale;
    rootStartZ = p0.z * heightScale;
    rootTravelX = (p1.x - p0.x) * heightScale;
    rootTravelZ = (p1.z - p0.z) * heightScale;

    let dy = y1 - y0;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    rootStartYaw = y0;
    rootTravelYaw = dy;

    const totalDist = Math.hypot(rootTravelX, rootTravelZ);
    forwardSpeed = totalDist / Math.max(0.1, duration);
    // Project travel onto initial forward vector to detect forward (+) vs backward (-) locomotion
    const proj = rootTravelX * Math.sin(y0) + rootTravelZ * Math.cos(y0);
    signedSpeed = (proj >= 0 ? 1 : -1) * forwardSpeed;
    turnRate = rootTravelYaw / Math.max(0.1, duration);
  }

  const numParts = PART_ORDER.length;
  // Compact flat typed arrays: [frame][part]
  const positions = new Float32Array(frameCount * numParts * 3);
  const quaternions = new Float32Array(frameCount * numParts * 4);

  const framePos = {};
  const frameQuat = {};
  for (const p of PART_ORDER) {
    framePos[p] = new THREE.Vector3();
    frameQuat[p] = new THREE.Quaternion();
  }

  for (let fi = 0; fi < frameCount; fi++) {
    const frac = fi / (frameCount - 1);
    const t = tStart + frac * duration;
    mixer.setTime(t);
    fbx.updateMatrixWorld(true);

    // 1. Retarget all 16 anatomical segment world orientations
    const unYawRad = stripRootYaw ? -(rootStartYaw + rootTravelYaw * frac) : 0;
    const qUnYaw = stripRootYaw ? new THREE.Quaternion().setFromAxisAngle(_vY, unYawRad) : null;

    for (const partName of PART_ORDER) {
      const b = srcBones[PART_TO_MIXAMO_BONE[partName]];
      if (b) {
        b.getWorldQuaternion(_qWorld);
        _qDelta.copy(_qWorld).multiply(srcInvRestQuat[partName]).multiply(partCompQuat[partName]).normalize();
        if (qUnYaw) _qDelta.premultiply(qUnYaw).normalize();
      } else {
        _qDelta.identity();
      }
      frameQuat[partName].copy(_qDelta);
    }

    // 2. Root pelvis position scaled cleanly to Old Man's stature (strip linear root travel for looping walk/turn clips)
    _vPos.setFromMatrixPosition(srcBones.Hips.matrixWorld);
    let pelX = _vPos.x * heightScale;
    let pelY = _vPos.y * heightScale;
    let pelZ = _vPos.z * heightScale;
    if (stripRootForward) {
      pelX -= rootStartX + rootTravelX * frac;
      pelZ -= rootStartZ + rootTravelZ * frac;
    }
    if (qUnYaw) {
      _vPos.set(pelX, 0, pelZ).applyQuaternion(qUnYaw);
      pelX = _vPos.x;
      pelZ = _vPos.z;
    }
    framePos.pelvis.set(pelX, pelY, pelZ);

    // 3. Exact Forward Kinematics across all 15 child joints so limb lengths match Old Man's Rapier joints 100%
    for (const edge of fkEdges) {
      const pParent = framePos[edge.parent];
      const qParent = frameQuat[edge.parent];
      const qChild = frameQuat[edge.child];
      _vA1.copy(edge.a1).applyQuaternion(qParent);
      _vA2.copy(edge.a2).applyQuaternion(qChild);
      framePos[edge.child].copy(pParent).add(_vA1).sub(_vA2);
    }

    // 4. Floor-contact clamp: lift the entire pose just enough so lowest body segment never sinks below y = 0.005
    let minBottomY = Infinity;
    for (const partName of PART_ORDER) {
      const part = ragdoll.parts[partName];
      const halfExtentY = part.standHalfExtentY ?? part.radius;
      const bottomY = framePos[partName].y - halfExtentY;
      if (bottomY < minBottomY) minBottomY = bottomY;
    }
    if (minBottomY < 0.006) {
      const lift = 0.006 - minBottomY;
      for (const partName of PART_ORDER) {
        framePos[partName].y += lift;
      }
    }

    // Store into flat buffers
    const baseP = fi * numParts * 3;
    const baseQ = fi * numParts * 4;
    for (let pi = 0; pi < numParts; pi++) {
      const name = PART_ORDER[pi];
      const p = framePos[name];
      const q = frameQuat[name];
      positions[baseP + pi * 3 + 0] = p.x;
      positions[baseP + pi * 3 + 1] = p.y;
      positions[baseP + pi * 3 + 2] = p.z;
      quaternions[baseQ + pi * 4 + 0] = q.x;
      quaternions[baseQ + pi * 4 + 1] = q.y;
      quaternions[baseQ + pi * 4 + 2] = q.z;
      quaternions[baseQ + pi * 4 + 3] = q.w;
    }
  }

  // Precompute Frame 0 horizontal body direction (pelvis -> head) for seamless landing-yaw alignment
  const pPelvis0 = new THREE.Vector3(positions[0], positions[1], positions[2]);
  const headIdx = PART_ORDER.indexOf('head');
  const pHead0 = new THREE.Vector3(
    positions[headIdx * 3 + 0],
    positions[headIdx * 3 + 1],
    positions[headIdx * 3 + 2]
  );
  const startBodyDirXZ = new THREE.Vector2(pHead0.x - pPelvis0.x, pHead0.z - pPelvis0.z);
  if (startBodyDirXZ.lengthSq() < 1e-4) startBodyDirXZ.set(0, 1);
  else startBodyDirXZ.normalize();

  return buildClipObject({
    name: options.name || rawClip.name,
    duration,
    fps: sampleFps,
    frameCount,
    numParts,
    positions,
    quaternions,
    startPelvisPos: pPelvis0,
    startBodyDirXZ,
    forwardSpeed,
    signedSpeed,
    turnRate,
    isLoop,
  });
}

import fs from 'fs';
import path from 'path';
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { HumanoidRagdoll } from '../src/ragdoll.js';
import { bakeStandUpClipFromFbx } from '../src/standUpAnim.js';

// Minimal DOM stubs for Node FBXLoader parsing
globalThis.window = globalThis;
const mkEl = () => ({ addEventListener: () => {}, removeEventListener: () => {}, getContext: () => ({ clearRect: () => {}, fillRect: () => {} }) });
globalThis.document = { createElementNS: mkEl, createElement: mkEl };

function loadFbxSync(filePath) {
  const buf = fs.readFileSync(filePath);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new FBXLoader().parse(ab, '');
}

function roundArr(typedArr, decimals = 4) {
  const factor = Math.pow(10, decimals);
  const out = new Array(typedArr.length);
  for (let i = 0; i < typedArr.length; i++) {
    out[i] = Math.round(typedArr[i] * factor) / factor;
  }
  return out;
}

async function main() {
  await RAPIER.init();
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });

  console.log('Loading Old Russian Guy.Fbx reference rig...');
  const oldManFbx = loadFbxSync(path.resolve('public/model/old-man/Old Russian Guy.Fbx'));
  const ragdoll = new HumanoidRagdoll(RAPIER, world, oldManFbx, {
    gravityY: -9.81,
    standPosition: new THREE.Vector3(0, 0, 0),
    standYaw: -Math.PI / 2,
  });

  const outDir = path.resolve('public/animations');
  fs.mkdirSync(outDir, { recursive: true });

  const specs = [
    {
      name: 'face-up',
      src: 'public/model/face-up/face up.fbx',
      out: 'face-up.json',
      opts: { name: 'face-up', fps: 30, startOffset: 1.25, endTrim: 1.2 },
    },
    {
      name: 'face-down',
      src: 'public/model/face-down/face down.fbx',
      out: 'face-down.json',
      opts: { name: 'face-down', fps: 30, startOffset: 2.6, endTrim: 1.4 },
    },
    {
      name: 'walking',
      src: 'public/model/walking/Walking.fbx',
      out: 'walking.json',
      opts: { name: 'walking', fps: 30, stripRootForward: true, loop: true },
    },
    // Drunk Pack (12 clips)
    {
      name: 'drunk-idle',
      src: 'public/model/drunk-pack/drunk idle.fbx',
      out: 'drunk-idle.json',
      opts: { name: 'drunk-idle', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-idle-var1',
      src: 'public/model/drunk-pack/drunk idle variation.fbx',
      out: 'drunk-idle-var1.json',
      opts: { name: 'drunk-idle-var1', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-idle-var2',
      src: 'public/model/drunk-pack/drunk idle variation (2).fbx',
      out: 'drunk-idle-var2.json',
      opts: { name: 'drunk-idle-var2', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-walk',
      src: 'public/model/drunk-pack/drunk walk.fbx',
      out: 'drunk-walk.json',
      opts: { name: 'drunk-walk', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-walk-backwards',
      src: 'public/model/drunk-pack/drunk walk backwards.fbx',
      out: 'drunk-walk-backwards.json',
      opts: { name: 'drunk-walk-backwards', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-turn',
      src: 'public/model/drunk-pack/drunk turn.fbx',
      out: 'drunk-turn.json',
      opts: { name: 'drunk-turn', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'drunk-walking-turn',
      src: 'public/model/drunk-pack/drunk walking turn.fbx',
      out: 'drunk-walking-turn.json',
      opts: { name: 'drunk-walking-turn', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'backward-walking-turn',
      src: 'public/model/drunk-pack/backward walking turn.fbx',
      out: 'backward-walking-turn.json',
      opts: { name: 'backward-walking-turn', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'drunk-run-forward',
      src: 'public/model/drunk-pack/drunk run forward.fbx',
      out: 'drunk-run-forward.json',
      opts: { name: 'drunk-run-forward', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-run-backward',
      src: 'public/model/drunk-pack/drunk run backward.fbx',
      out: 'drunk-run-backward.json',
      opts: { name: 'drunk-run-backward', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'drunk-running-left-turn',
      src: 'public/model/drunk-pack/drunk running left turn.fbx',
      out: 'drunk-running-left-turn.json',
      opts: { name: 'drunk-running-left-turn', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'run-backward-arc-right',
      src: 'public/model/drunk-pack/run backward arc right.fbx',
      out: 'run-backward-arc-right.json',
      opts: { name: 'run-backward-arc-right', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'picking-up',
      src: 'public/model/picking-up/Picking Up Object.fbx',
      out: 'picking-up.json',
      opts: { name: 'picking-up', fps: 30, endTrim: 1.10, stripRootForward: true, loop: false },
    },
    // Male Locomotion Pack (clean natural base animations for Hybrid Euphoria + Mocap Gait)
    {
      name: 'loco-idle',
      src: 'public/model/male-locomotion-pack/idle.fbx',
      out: 'loco-idle.json',
      opts: { name: 'loco-idle', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-walk',
      src: 'public/model/male-locomotion-pack/walking.fbx',
      out: 'loco-walk.json',
      opts: { name: 'loco-walk', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-run',
      src: 'public/model/male-locomotion-pack/Slow Run.fbx',
      out: 'loco-run.json',
      opts: { name: 'loco-run', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-turn-left',
      src: 'public/model/male-locomotion-pack/left turn 90.fbx',
      out: 'loco-turn-left.json',
      opts: { name: 'loco-turn-left', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'loco-turn-right',
      src: 'public/model/male-locomotion-pack/right turn 90.fbx',
      out: 'loco-turn-right.json',
      opts: { name: 'loco-turn-right', fps: 30, stripRootForward: true, stripRootYaw: true, loop: true },
    },
    {
      name: 'loco-strafe-walk-left',
      src: 'public/model/male-locomotion-pack/left strafe walking.fbx',
      out: 'loco-strafe-walk-left.json',
      opts: { name: 'loco-strafe-walk-left', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-strafe-walk-right',
      src: 'public/model/male-locomotion-pack/right strafe walking.fbx',
      out: 'loco-strafe-walk-right.json',
      opts: { name: 'loco-strafe-walk-right', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-strafe-left',
      src: 'public/model/male-locomotion-pack/left strafe.fbx',
      out: 'loco-strafe-left.json',
      opts: { name: 'loco-strafe-left', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-strafe-right',
      src: 'public/model/male-locomotion-pack/right strafe.fbx',
      out: 'loco-strafe-right.json',
      opts: { name: 'loco-strafe-right', fps: 30, stripRootForward: true, loop: true },
    },
    {
      name: 'loco-jump',
      src: 'public/model/male-locomotion-pack/jump.fbx',
      out: 'loco-jump.json',
      opts: { name: 'loco-jump', fps: 30, stripRootForward: true, loop: false },
    },
  ];

  const onlyIdx = process.argv.indexOf('--only');
  const onlyName = onlyIdx >= 0 ? process.argv[onlyIdx + 1] : null;
  const prefixIdx = process.argv.indexOf('--prefix');
  const prefixName = prefixIdx >= 0 ? process.argv[prefixIdx + 1] : null;
  const toBake = onlyName
    ? specs.filter((s) => s.name === onlyName)
    : prefixName
      ? specs.filter((s) => s.name.startsWith(prefixName))
      : specs;

  for (const spec of toBake) {
    console.log(`Baking ${spec.name} from ${spec.src}...`);
    const fbx = loadFbxSync(path.resolve(spec.src));
    const baked = bakeStandUpClipFromFbx(fbx, ragdoll, spec.opts);

    const payload = {
      name: baked.name,
      duration: +baked.duration.toFixed(4),
      fps: baked.fps,
      frameCount: baked.frameCount,
      numParts: baked.numParts,
      forwardSpeed: +baked.forwardSpeed.toFixed(4),
      signedSpeed: +baked.signedSpeed.toFixed(4),
      turnRate: +baked.turnRate.toFixed(4),
      isLoop: baked.isLoop,
      startPelvisPos: [
        +baked.startPelvisPos.x.toFixed(4),
        +baked.startPelvisPos.y.toFixed(4),
        +baked.startPelvisPos.z.toFixed(4),
      ],
      startBodyDirXZ: [
        +baked.startBodyDirXZ.x.toFixed(4),
        +baked.startBodyDirXZ.y.toFixed(4),
      ],
      positions: roundArr(baked.positions, 4),
      quaternions: roundArr(baked.quaternions, 4),
    };

    const outPath = path.join(outDir, spec.out);
    fs.writeFileSync(outPath, JSON.stringify(payload));
    const kb = (fs.statSync(outPath).size / 1024).toFixed(1);
    console.log(`  -> Wrote ${spec.out} (${kb} KB, ${baked.frameCount} frames, dur=${baked.duration.toFixed(2)}s)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

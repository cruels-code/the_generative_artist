import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as THREE from 'three';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { HumanoidRagdoll } from '../src/ragdoll.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const tmpTexDir = path.join(__dirname, '.tmp-tex');

// Minimal DOM & Web API shims for Three.js loaders/exporters in Node
globalThis.window = globalThis;
globalThis.self = globalThis;
const mkEl = () => ({
  addEventListener: () => {},
  removeEventListener: () => {},
  getContext: () => ({ clearRect: () => {}, fillRect: () => {} }),
});
globalThis.document = { createElementNS: mkEl, createElement: mkEl };
globalThis.FileReader = class NodeFileReader {
  readAsArrayBuffer(blob) {
    Promise.resolve(blob.arrayBuffer()).then(
      (ab) => {
        this.result = ab;
        if (typeof this.onload === 'function') this.onload({ target: this });
        if (typeof this.onloadend === 'function') this.onloadend({ target: this });
      },
      (err) => {
        if (typeof this.onerror === 'function') this.onerror(err);
      }
    );
  }
  readAsDataURL(blob) {
    Promise.resolve(blob.arrayBuffer()).then((ab) => {
      const b64 = Buffer.from(ab).toString('base64');
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${b64}`;
      if (typeof this.onload === 'function') this.onload({ target: this });
      if (typeof this.onloadend === 'function') this.onloadend({ target: this });
    });
  }
};
globalThis.createImageBitmap = async () => ({
  width: 512,
  height: 512,
  close: () => {},
});

const USED_FACE_MORPHS = new Set([
  'Eye_Blink_L', 'Eye_Blink_R',
  'Eye_Squint_L', 'Eye_Squint_R',
  'Eye_Wide_L', 'Eye_Wide_R',
  'Brow_Drop_L', 'Brow_Drop_R',
  'Brow_Compress_L', 'Brow_Compress_R',
  'Brow_Raise_Inner_L', 'Brow_Raise_Inner_R',
  'Brow_Raise_Outer_L', 'Brow_Raise_Outer_R',
  'Mouth_Frown_L', 'Mouth_Frown_R',
  'V_Open', 'V_Lip_Open',
  'Eye_L_Look_L', 'Eye_R_Look_L',
  'Eye_L_Look_R', 'Eye_R_Look_R',
  'Eye_L_Look_Down', 'Eye_R_Look_Down',
  'Eye_L_Look_Up', 'Eye_R_Look_Up',
]);

function loadFbxSync(relPath) {
  const buf = fs.readFileSync(path.join(rootDir, relPath));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return new FBXLoader().parse(ab, '');
}

function buildCompressedTextures() {
  fs.mkdirSync(tmpTexDir, { recursive: true });
  const srcTexDir = path.join(rootDir, 'public', 'model', 'old-man', 'textures');

  const pyScript = `
import os, sys
from PIL import Image

src_dir, out_dir = sys.argv[1], sys.argv[2]

def save_jpg(src_name, out_name, size, quality=86, subsampling=0):
    img = Image.open(os.path.join(src_dir, src_name)).convert('RGB')
    img = img.resize((size, size), Image.Resampling.LANCZOS)
    img = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    img.save(os.path.join(out_dir, out_name), format='JPEG', quality=quality, optimize=True, subsampling=subsampling)

def save_png(src_name, out_name, size):
    img = Image.open(os.path.join(src_dir, src_name)).convert('RGB')
    img = img.resize((size, size), Image.Resampling.LANCZOS)
    img = img.transpose(Image.Transpose.FLIP_TOP_BOTTOM)
    img.save(os.path.join(out_dir, out_name), format='PNG', optimize=True)

# 1024x1024 skin diffuse maps
for mat in ['Head', 'Body', 'Arm', 'Leg']:
    save_jpg(f'Std_Skin_{mat}_Diffuse.png', f'Std_Skin_{mat}.jpg', 1024, quality=86, subsampling=0)

# 512x512 detail diffuse maps
for src, out in [
    ('Eye_Left_Diffuse.png', 'Eye_Left.jpg'),
    ('Eye_Right_Diffuse.png', 'Eye_Right.jpg'),
    ('Std_Nails_Diffuse.png', 'Std_Nails.jpg'),
    ('Pants_Diffuse.jpeg', 'Pants.jpg'),
    ('Trim_Diffuse.jpeg', 'Trim.jpg'),
    ('Waistband_Diffuse.jpeg', 'Waistband.jpg'),
    ('Std_Tongue_Diffuse.jpeg', 'Std_Tongue.jpg'),
    ('Std_Upper_Teeth_Diffuse.jpeg', 'Std_Upper_Teeth.jpg'),
    ('Std_Lower_Teeth_Diffuse.jpeg', 'Std_Lower_Teeth.jpg'),
]:
    save_jpg(src, out, 512, quality=85, subsampling=0)

# 512x512 Eyelash RGBA PNG (RGB + Opacity alpha combined)
rgb = Image.open(os.path.join(src_dir, 'Std_Eyelash_Diffuse.jpeg')).convert('RGB').resize((512, 512), Image.Resampling.LANCZOS)
alpha = Image.open(os.path.join(src_dir, 'Std_Eyelash_Opacity.png')).convert('L').resize((512, 512), Image.Resampling.LANCZOS)
r, g, b = rgb.split()
rgba = Image.merge('RGBA', (r, g, b, alpha)).transpose(Image.Transpose.FLIP_TOP_BOTTOM)
rgba.save(os.path.join(out_dir, 'Std_Eyelash.png'), format='PNG', optimize=True)

# 512x512 Normal maps (lossless PNG)
for src, out in [
    ('Std_Tongue_Normal.jpeg', 'Std_Tongue_Normal.png'),
    ('Std_Upper_Teeth_Normal.png', 'Std_Upper_Teeth_Normal.png'),
    ('Std_Lower_Teeth_Normal.png', 'Std_Lower_Teeth_Normal.png'),
]:
    save_png(src, out, 512)
`;

  execFileSync('python', ['-c', pyScript, srcTexDir, tmpTexDir], { stdio: 'inherit' });
}

function makeCleanPbrMaterial(srcMat) {
  const matName = (srcMat && srcMat.name) || 'DefaultMat';
  const isSkin = /^Std_Skin_/i.test(matName);
  const isEyeMoisture = /EyeMoisture|Cornea|TearLine|EyeOcclusion/i.test(matName);
  const isEye = /^Eye_(Left|Right)/i.test(matName);
  const isEyelash = /Eyelash/i.test(matName);
  const isTeeth = /Teeth/i.test(matName);

  const mat = new THREE.MeshStandardMaterial({
    name: matName,
    color: isTeeth ? new THREE.Color(0xefe8dc) : new THREE.Color(0xffffff),
    roughness: isEyeMoisture ? 0.04 : isEye ? 0.14 : isTeeth ? 0.24 : isSkin ? 0.58 : 0.76,
    metalness: 0.02,
    transparent: isEyeMoisture,
    opacity: isEyeMoisture ? 0.14 : 1.0,
    side: isEyelash ? THREE.DoubleSide : THREE.FrontSide,
    alphaTest: isEyelash ? 0.18 : 0.0,
  });
  return mat;
}

function pruneUnusedMorphs(mesh) {
  const dict = mesh.morphTargetDictionary;
  const geom = mesh.geometry;
  if (!dict || !geom.morphAttributes?.position) return;

  const oldPosAttrs = geom.morphAttributes.position;
  const oldNormAttrs = geom.morphAttributes.normal;
  const keptNames = [];
  for (const name of Object.keys(dict)) {
    if (USED_FACE_MORPHS.has(name)) {
      keptNames.push(name);
    }
  }

  if (keptNames.length === 0) {
    delete geom.morphAttributes.position;
    if (geom.morphAttributes.normal) delete geom.morphAttributes.normal;
    delete mesh.morphTargetDictionary;
    delete mesh.morphTargetInfluences;
    return;
  }

  const newPosAttrs = [];
  const newNormAttrs = [];
  const newDict = {};
  for (let i = 0; i < keptNames.length; i++) {
    const name = keptNames[i];
    const oldIdx = dict[name];
    const pAttr = oldPosAttrs[oldIdx];
    pAttr.name = name;
    newPosAttrs.push(pAttr);
    if (oldNormAttrs && oldNormAttrs[oldIdx]) {
      const nAttr = oldNormAttrs[oldIdx];
      nAttr.name = name;
      newNormAttrs.push(nAttr);
    }
    newDict[name] = i;
  }

  geom.morphAttributes.position = newPosAttrs;
  if (oldNormAttrs && newNormAttrs.length === newPosAttrs.length) {
    geom.morphAttributes.normal = newNormAttrs;
  } else {
    delete geom.morphAttributes.normal;
  }
  mesh.morphTargetDictionary = newDict;
  mesh.morphTargetInfluences = new Array(keptNames.length).fill(0);
}

function injectImagesIntoGlb(glbArrayBuffer) {
  const srcBuf = Buffer.from(glbArrayBuffer);
  const magic = srcBuf.readUInt32LE(0);
  const version = srcBuf.readUInt32LE(4);
  if (magic !== 0x46546c67 || version !== 2) {
    throw new Error('Invalid GLB header from GLTFExporter');
  }

  const jsonLen = srcBuf.readUInt32LE(12);
  const jsonStart = 20;
  const json = JSON.parse(srcBuf.toString('utf8', jsonStart, jsonStart + jsonLen).trimEnd());

  const binChunkHeaderOffset = jsonStart + jsonLen;
  const origBinLen = srcBuf.readUInt32LE(binChunkHeaderOffset);
  const origBinStart = binChunkHeaderOffset + 8;
  const origBin = srcBuf.subarray(origBinStart, origBinStart + origBinLen);

  const texFiles = [
    { file: 'Std_Skin_Head.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Skin_Body.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Skin_Arm.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Skin_Leg.jpg', mimeType: 'image/jpeg' },
    { file: 'Eye_Left.jpg', mimeType: 'image/jpeg' },
    { file: 'Eye_Right.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Nails.jpg', mimeType: 'image/jpeg' },
    { file: 'Pants.jpg', mimeType: 'image/jpeg' },
    { file: 'Trim.jpg', mimeType: 'image/jpeg' },
    { file: 'Waistband.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Tongue.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Upper_Teeth.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Lower_Teeth.jpg', mimeType: 'image/jpeg' },
    { file: 'Std_Eyelash.png', mimeType: 'image/png' },
    { file: 'Std_Tongue_Normal.png', mimeType: 'image/png' },
    { file: 'Std_Upper_Teeth_Normal.png', mimeType: 'image/png' },
    { file: 'Std_Lower_Teeth_Normal.png', mimeType: 'image/png' },
  ];

  const matBindings = {
    Std_Skin_Head: { base: 'Std_Skin_Head.jpg' },
    Std_Skin_Body: { base: 'Std_Skin_Body.jpg' },
    Std_Skin_Arm: { base: 'Std_Skin_Arm.jpg' },
    Std_Skin_Leg: { base: 'Std_Skin_Leg.jpg' },
    Eye_Left: { base: 'Eye_Left.jpg' },
    Eye_Right: { base: 'Eye_Right.jpg' },
    Std_Nails: { base: 'Std_Nails.jpg' },
    Pants: { base: 'Pants.jpg' },
    Trim: { base: 'Trim.jpg' },
    Waistband: { base: 'Waistband.jpg' },
    Std_Tongue: { base: 'Std_Tongue.jpg', normal: 'Std_Tongue_Normal.png' },
    Std_Upper_Teeth: { base: 'Std_Upper_Teeth.jpg', normal: 'Std_Upper_Teeth_Normal.png' },
    Std_Lower_Teeth: { base: 'Std_Lower_Teeth.jpg', normal: 'Std_Lower_Teeth_Normal.png' },
    Std_Eyelash: { base: 'Std_Eyelash.png' },
  };

  json.bufferViews = json.bufferViews || [];
  json.images = json.images || [];
  json.samplers = json.samplers || [];
  json.textures = json.textures || [];

  const samplerIdx = json.samplers.length;
  json.samplers.push({
    magFilter: 9729, // LinearFilter
    minFilter: 9987, // LinearMipmapLinearFilter
    wrapS: 10497,    // RepeatWrapping
    wrapT: 10497,    // RepeatWrapping
  });

  const pad4 = (n) => (n + 3) & ~3;
  const chunks = [origBin];
  let cursor = origBin.length;
  if (cursor % 4 !== 0) {
    const pad = 4 - (cursor % 4);
    chunks.push(Buffer.alloc(pad));
    cursor += pad;
  }

  const fileToTexIdx = {};
  for (const tf of texFiles) {
    const imgBuf = fs.readFileSync(path.join(tmpTexDir, tf.file));
    const bvIdx = json.bufferViews.length;
    json.bufferViews.push({
      buffer: 0,
      byteOffset: cursor,
      byteLength: imgBuf.length,
    });
    const imgIdx = json.images.length;
    json.images.push({
      bufferView: bvIdx,
      mimeType: tf.mimeType,
      name: path.parse(tf.file).name,
    });
    const texIdx = json.textures.length;
    json.textures.push({
      sampler: samplerIdx,
      source: imgIdx,
    });
    fileToTexIdx[tf.file] = texIdx;

    chunks.push(imgBuf);
    cursor += imgBuf.length;
    if (cursor % 4 !== 0) {
      const pad = 4 - (cursor % 4);
      chunks.push(Buffer.alloc(pad));
      cursor += pad;
    }
  }

  const newBin = Buffer.concat(chunks);
  if (json.buffers && json.buffers[0]) {
    json.buffers[0].byteLength = newBin.length;
  }

  for (const mat of json.materials || []) {
    const b = matBindings[mat.name];
    mat.pbrMetallicRoughness = mat.pbrMetallicRoughness || {};
    if (b?.base && fileToTexIdx[b.base] !== undefined) {
      mat.pbrMetallicRoughness.baseColorTexture = { index: fileToTexIdx[b.base] };
    }
    if (b?.normal && fileToTexIdx[b.normal] !== undefined) {
      mat.normalTexture = { index: fileToTexIdx[b.normal], scale: 0.85 };
    }
    if (mat.name === 'Std_Eyelash') {
      mat.alphaMode = 'MASK';
      mat.alphaCutoff = 0.18;
      mat.doubleSided = true;
    }
    if (/EyeMoisture/i.test(mat.name || '')) {
      mat.alphaMode = 'BLEND';
      mat.pbrMetallicRoughness.baseColorFactor = [1, 1, 1, 0.14];
    }
  }

  const jsonRaw = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadLen = pad4(jsonRaw.length);
  const jsonChunkBuf = Buffer.alloc(jsonPadLen, 0x20);
  jsonRaw.copy(jsonChunkBuf);

  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + jsonChunkBuf.length + 8 + newBin.length, 8);

  const jsonPrefix = Buffer.alloc(8);
  jsonPrefix.writeUInt32LE(jsonChunkBuf.length, 0);
  jsonPrefix.writeUInt32LE(0x4e4f534a, 4);

  const binPrefix = Buffer.alloc(8);
  binPrefix.writeUInt32LE(newBin.length, 0);
  binPrefix.writeUInt32LE(0x004e4942, 4);

  return Buffer.concat([header, jsonPrefix, jsonChunkBuf, binPrefix, newBin]);
}

async function convertOldMan() {
  console.log('[optimizeModels] Compressing character textures with Pillow...');
  buildCompressedTextures();

  console.log('[optimizeModels] Parsing Old Russian Guy.Fbx...');
  const fbx = loadFbxSync('public/model/old-man/Old Russian Guy.Fbx');

  fbx.traverse((obj) => {
    if (!obj.isMesh) return;
    pruneUnusedMorphs(obj);

    if (obj.geometry.attributes.color) {
      obj.geometry.deleteAttribute('color');
    }
    const merged = mergeVertices(obj.geometry, 1e-4);
    // Preserve morph attribute names across mergeVertices
    if (obj.geometry.morphAttributes?.position && merged.morphAttributes?.position) {
      for (let i = 0; i < obj.geometry.morphAttributes.position.length; i++) {
        if (merged.morphAttributes.position[i]) {
          merged.morphAttributes.position[i].name = obj.geometry.morphAttributes.position[i].name;
        }
      }
    }
    obj.geometry = merged;

    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(makeCleanPbrMaterial);
    } else if (obj.material) {
      obj.material = makeCleanPbrMaterial(obj.material);
    }
  });

  console.log('[optimizeModels] Ensuring all 101 skeleton bones are included in glTF skin...');
  fbx.updateMatrixWorld(true);
  const allBones = [];
  fbx.traverse((o) => {
    if (o.isBone) allBones.push(o);
  });
  const bodyMesh = fbx.getObjectByName('CC_Base_Body');
  if (bodyMesh && bodyMesh.skeleton) {
    const existing = new Set(bodyMesh.skeleton.bones);
    for (const b of allBones) {
      if (!existing.has(b)) {
        bodyMesh.skeleton.bones.push(b);
        bodyMesh.skeleton.boneInverses.push(new THREE.Matrix4().copy(b.matrixWorld).invert());
        existing.add(b);
      }
    }
  }

  console.log('[optimizeModels] Exporting base old-man GLB...');
  const exporter = new GLTFExporter();
  const glbAb = await exporter.parseAsync(fbx, { binary: true });
  const finalGlb = injectImagesIntoGlb(glbAb);

  const outPath = path.join(rootDir, 'public', 'model', 'old-man', 'old-man.glb');
  fs.writeFileSync(outPath, finalGlb);
  fs.rmSync(tmpTexDir, { recursive: true, force: true });
  return outPath;
}

async function convertWarehouse() {
  console.log('[optimizeModels] Parsing Warehouse.fbx...');
  const fbx = loadFbxSync('public/model/warehouse/Warehouse.fbx');

  fbx.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.geometry = mergeVertices(obj.geometry, 1e-5);
    const makeWhMat = (m) =>
      new THREE.MeshStandardMaterial({
        name: (m && m.name) || 'Metal',
        color: 0xffffff,
        roughness: 0.6,
        metalness: 0.3,
      });
    if (Array.isArray(obj.material)) {
      obj.material = obj.material.map(makeWhMat);
    } else if (obj.material) {
      obj.material = makeWhMat(obj.material);
    }
  });

  console.log('[optimizeModels] Exporting warehouse.glb...');
  const exporter = new GLTFExporter();
  const glbAb = await exporter.parseAsync(fbx, { binary: true });
  const outPath = path.join(rootDir, 'public', 'model', 'warehouse', 'warehouse.glb');
  fs.writeFileSync(outPath, Buffer.from(glbAb));
  return outPath;
}

async function verifyParity(oldManGlbPath, warehouseGlbPath) {
  console.log('[optimizeModels] Verifying rig, morphs, and warehouse bounds parity...');
  await RAPIER.init();
  const worldFbx = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  const worldGlb = new RAPIER.World({ x: 0, y: -9.81, z: 0 });

  const refFbx = loadFbxSync('public/model/old-man/Old Russian Guy.Fbx');
  const ragFbx = new HumanoidRagdoll(RAPIER, worldFbx, refFbx, {
    gravityY: -9.81,
    standPosition: new THREE.Vector3(0, 0, 0),
    standYaw: -Math.PI / 2,
    enableSoftBody: false,
  });

  const gltfLoader = new GLTFLoader();
  const manBuf = fs.readFileSync(oldManGlbPath);
  const manGltf = await gltfLoader.parseAsync(manBuf.buffer.slice(manBuf.byteOffset, manBuf.byteOffset + manBuf.byteLength), '');
  const ragGlb = new HumanoidRagdoll(RAPIER, worldGlb, manGltf.scene, {
    gravityY: -9.81,
    standPosition: new THREE.Vector3(0, 0, 0),
    standYaw: -Math.PI / 2,
    enableSoftBody: false,
  });

  let maxPosDiff = 0;
  let maxQuatDiff = 0;
  for (const partName of Object.keys(ragFbx.parts)) {
    const p1 = ragFbx.parts[partName];
    const p2 = ragGlb.parts[partName];
    if (!p2) throw new Error(`Missing ragdoll part in GLB: ${partName}`);
    const dPos = p1.restBodyPos.distanceTo(p2.restBodyPos);
    const q1 = ragFbx.restWorldQuats[p1.boneName];
    const q2 = ragGlb.restWorldQuats[p2.boneName];
    const dQuat = (q1 && q2) ? (1 - Math.abs(q1.dot(q2))) : 0;
    maxPosDiff = Math.max(maxPosDiff, dPos);
    maxQuatDiff = Math.max(maxQuatDiff, dQuat);
  }
  console.log(`  Ragdoll parity: maxPosDiff=${maxPosDiff.toFixed(6)}m, maxQuatErr=${maxQuatDiff.toFixed(6)}`);
  if (maxPosDiff >= 0.002 || maxQuatDiff >= 0.002) {
    throw new Error(`Ragdoll rig parity failed: posDiff=${maxPosDiff}, quatErr=${maxQuatDiff}`);
  }

  if (!ragGlb.eyeState?.faceMeshes?.length) {
    throw new Error('Missing faceMeshes / Eye_Blink_L morph target on old-man.glb');
  }
  const faceDict = ragGlb.eyeState.faceMeshes[0].dict;
  for (const name of USED_FACE_MORPHS) {
    if (faceDict[name] === undefined) {
      throw new Error(`Missing morph target on old-man.glb face mesh: ${name}`);
    }
  }
  console.log(`  Morph parity OK: all ${USED_FACE_MORPHS.size} facial morph targets verified.`);

  // Verify warehouse bounds & material names
  const whFbx = loadFbxSync('public/model/warehouse/Warehouse.fbx');
  whFbx.updateMatrixWorld(true);
  const bFbx = new THREE.Box3().setFromObject(whFbx);

  const whBuf = fs.readFileSync(warehouseGlbPath);
  const whGltf = await gltfLoader.parseAsync(whBuf.buffer.slice(whBuf.byteOffset, whBuf.byteOffset + whBuf.byteLength), '');
  whGltf.scene.updateMatrixWorld(true);
  const bGlb = new THREE.Box3().setFromObject(whGltf.scene);

  const whMinDiff = bFbx.min.distanceTo(bGlb.min);
  const whMaxDiff = bFbx.max.distanceTo(bGlb.max);
  const whMats = new Set();
  whGltf.scene.traverse((o) => {
    if (o.isMesh && o.material) {
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      ms.forEach((m) => whMats.add(m.name));
    }
  });
  console.log(`  Warehouse bounds parity: minDiff=${whMinDiff.toFixed(5)}, maxDiff=${whMaxDiff.toFixed(5)}, mats=[${[...whMats]}]`);
  if (whMinDiff >= 0.01 || whMaxDiff >= 0.01) {
    throw new Error(`Warehouse bounds parity failed: minDiff=${whMinDiff}, maxDiff=${whMaxDiff}`);
  }
  for (const req of ['Metal', 'Emissive', 'WetConcrete']) {
    if (!whMats.has(req)) throw new Error(`Missing warehouse material: ${req}`);
  }

  // Print size comparison
  const manFbxBytes = fs.statSync(path.join(rootDir, 'public/model/old-man/Old Russian Guy.Fbx')).size;
  const texDir = path.join(rootDir, 'public/model/old-man/textures');
  const texBytes = fs.readdirSync(texDir).reduce((acc, f) => acc + fs.statSync(path.join(texDir, f)).size, 0);
  const manGlbRaw = fs.statSync(oldManGlbPath).size;
  const manGlbGz = zlib.gzipSync(manBuf).length;

  const whFbxBytes = fs.statSync(path.join(rootDir, 'public/model/warehouse/Warehouse.fbx')).size;
  const whGlbRaw = fs.statSync(warehouseGlbPath).size;
  const whGlbGz = zlib.gzipSync(whBuf).length;

  const mb = (b) => `${(b / 1048576).toFixed(2)} MB`;
  console.log('\n=== Size Summary ===');
  console.log(`Old Man FBX + 4K textures: ${mb(manFbxBytes + texBytes)} (${mb(manFbxBytes)} + ${mb(texBytes)})`);
  console.log(`Old Man GLB:               ${mb(manGlbRaw)} raw | ${mb(manGlbGz)} gzipped`);
  console.log(`Warehouse FBX:             ${mb(whFbxBytes)} raw`);
  console.log(`Warehouse GLB:             ${mb(whGlbRaw)} raw | ${mb(whGlbGz)} gzipped`);
}

async function main() {
  const oldManGlb = await convertOldMan();
  const warehouseGlb = await convertWarehouse();
  await verifyParity(oldManGlb, warehouseGlb);
}

main().catch((err) => {
  console.error('[optimizeModels] FAILED:', err);
  process.exit(1);
});

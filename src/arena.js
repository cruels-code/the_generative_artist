import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RectAreaLightUniformsLib } from 'three/examples/jsm/lights/RectAreaLightUniformsLib.js';
import { COLLISION_BITS, makeCollisionGroups } from './ragdoll.js';
import { buildWarehouseGallery } from './warehouseGallery.js';

RectAreaLightUniformsLib.init();

export const PAPER_SIZE = 18.0; // Large 18m x 18m square watercolor paper sheet
const WAREHOUSE_SCALE = 0.017;  // Raw FBX (1600 x 502 x 4627) -> 27.2m wide x 8.5m apex x 78.5m long hall

function applyWarehouseOcclusionShader(mat, uniforms) {
  mat.customProgramCacheKey = () => 'warehouse-occlusion-v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uWhCamPos = uniforms.uWhCamPos;
    shader.uniforms.uWhManPos = uniforms.uWhManPos;
    shader.uniforms.uWhHalfExtents = uniforms.uWhHalfExtents;

    shader.vertexShader =
      'varying vec3 vWhWorldPos;\n' +
      shader.vertexShader.replace(
        '#include <project_vertex>',
        `#include <project_vertex>
#ifdef USE_INSTANCING
  vWhWorldPos = (modelMatrix * instanceMatrix * vec4(transformed, 1.0)).xyz;
#else
  vWhWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
#endif`
      );

    shader.fragmentShader =
      `varying vec3 vWhWorldPos;
uniform vec3 uWhCamPos;
uniform vec3 uWhManPos;
uniform vec3 uWhHalfExtents;\n` +
      shader.fragmentShader.replace(
        '#include <clipping_planes_fragment>',
        `#include <clipping_planes_fragment>
  if (vWhWorldPos.y > 0.12) {
    vec3 seg = uWhManPos - uWhCamPos;
    float segLen = max(0.01, length(seg));
    vec3 segDir = seg / segLen;
    vec3 toFrag = vWhWorldPos - uWhCamPos;
    float tProj = dot(toFrag, segDir);

    // 1. Fade walls/roof inside the sightline cone strictly between camera and the man
    float vMan = 1.0;
    if (tProj > -0.5 && tProj < segLen - 0.35) {
      float frac = clamp(tProj / segLen, 0.0, 1.0);
      float coneR = mix(6.2, 3.2, frac);
      float perp = length(toFrag - segDir * tProj);
      vMan = smoothstep(coneR * 0.42, coneR * 1.12, perp);
    }

    // 2. Smooth roof cutaway when camera orbits high or in top-down view
    float roofCamFade = smoothstep(uWhHalfExtents.y * 0.78, uWhHalfExtents.y * 1.02, uWhCamPos.y);
    float roofGeomMask = smoothstep(uWhHalfExtents.y * 0.42, uWhHalfExtents.y * 0.65, vWhWorldPos.y);
    float vRoof = 1.0 - roofCamFade * roofGeomMask;

    // 3. Near-wall cutaway when orbiting outside side/end warehouse walls
    float hx = uWhHalfExtents.x;
    float hz = uWhHalfExtents.z;
    float vWall = 1.0;
    if (uWhCamPos.x > hx * 0.85) {
      float outF = smoothstep(hx * 0.85, hx * 1.05, uWhCamPos.x);
      vWall = min(vWall, 1.0 - outF * smoothstep(hx * 0.72, hx * 0.94, vWhWorldPos.x));
    } else if (uWhCamPos.x < -hx * 0.85) {
      float outF = smoothstep(-hx * 0.85, -hx * 1.05, uWhCamPos.x);
      vWall = min(vWall, 1.0 - outF * smoothstep(-hx * 0.72, -hx * 0.94, vWhWorldPos.x));
    }
    if (uWhCamPos.z > hz * 0.88) {
      float outF = smoothstep(hz * 0.88, hz * 1.05, uWhCamPos.z);
      vWall = min(vWall, 1.0 - outF * smoothstep(hz * 0.78, hz * 0.96, vWhWorldPos.z));
    } else if (uWhCamPos.z < -hz * 0.88) {
      float outF = smoothstep(-hz * 0.88, -hz * 1.05, uWhCamPos.z);
      vWall = min(vWall, 1.0 - outF * smoothstep(-hz * 0.78, -hz * 0.96, vWhWorldPos.z));
    }

    // 4. Close lens clearance right in front of the camera
    float vNearCam = smoothstep(1.6, 4.2, length(toFrag));

    float whVis = min(min(vMan, vRoof), min(vWall, vNearCam));
    if (whVis < 0.995) {
      float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
      if (ign >= whVis) discard;
    }
  }`
      );
  };
}

function loadWarehouseEnvironment(warehouseRoot, fallbackFloorMesh, floorColor = 0xdedbd4) {
  const occlusionUniforms = {
    uWhCamPos: { value: new THREE.Vector3(0, 6.0, 18.0) },
    uWhManPos: { value: new THREE.Vector3(0, 1.0, 0) },
    uWhHalfExtents: { value: new THREE.Vector3(13.6, 8.5, 39.25) },
  };
  const texLoader = new THREE.TextureLoader();
  const loadTex = (url, isSRGB = false) => {
    const tex = texLoader.load(url);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.anisotropy = 4;
    if (isSRGB) tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  };

  const wallNormMap = loadTex('./model/warehouse/textures/Warehouse_normals.png', false);

  const gallery = buildWarehouseGallery(warehouseRoot, {
    warehouseScale: WAREHOUSE_SCALE,
    applyOcclusionShader: (mat) => applyWarehouseOcclusionShader(mat, occlusionUniforms),
  });

  const originalFloorMat = new THREE.MeshStandardMaterial({
    color: floorColor,
    roughness: 0.90,
    metalness: 0.0,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });

  const metalMat = new THREE.MeshStandardMaterial({
    color: 0x4e545d,
    normalMap: wallNormMap,
    roughness: 0.56,
    metalness: 0.52,
  });
  applyWarehouseOcclusionShader(metalMat, occlusionUniforms);

  const emissiveMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    emissive: new THREE.Color(0xfff4e0),
    emissiveIntensity: 3.4,
    roughness: 0.2,
    metalness: 0.0,
  });
  applyWarehouseOcclusionShader(emissiveMat, occlusionUniforms);

  const gltfLoader = new GLTFLoader();
  gltfLoader.load(
    './model/warehouse/warehouse.glb',
    (gltf) => {
      const fbx = gltf.scene;
      fbx.scale.setScalar(WAREHOUSE_SCALE);
      fbx.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(fbx);
      const center = new THREE.Vector3();
      const size = new THREE.Vector3();
      box.getCenter(center);
      box.getSize(size);
      occlusionUniforms.uWhHalfExtents.value.set(size.x * 0.5, box.max.y, size.z * 0.5);
      // Center horizontally around studio origin (0, 0, 0); keep WetConcrete floor at exact Y = 0
      fbx.position.set(-center.x, 0, -center.z);

      fbx.traverse((obj) => {
        if (!obj.isMesh) return;
        obj.castShadow = false;
        obj.receiveShadow = true;
        const mapMat = (srcMat) => {
          const n = srcMat && srcMat.name ? srcMat.name : '';
          if (n === 'WetConcrete') return originalFloorMat;
          if (n === 'Emissive') return emissiveMat;
          return metalMat;
        };
        if (Array.isArray(obj.material)) {
          obj.material = obj.material.map(mapMat);
        } else {
          obj.material = mapMat(obj.material);
        }
      });

      warehouseRoot.add(fbx);
      if (fallbackFloorMesh) fallbackFloorMesh.visible = false;
    },
    undefined,
    (err) => {
      console.warn('[arena] Could not load warehouse.glb:', err);
    }
  );

  const blendedFocus = new THREE.Vector3();

  return {
    updateOcclusion: (camPos, focusPos) => {
      if (camPos) occlusionUniforms.uWhCamPos.value.copy(camPos);
      if (focusPos) blendedFocus.copy(focusPos);
      else blendedFocus.set(0, 1.0, 0);
      const gf = gallery.getFocusFactor ? gallery.getFocusFactor() : 0;
      if (gf > 0.001 && gallery.getFocusTarget) {
        blendedFocus.lerp(gallery.getFocusTarget(), gf);
      }
      occlusionUniforms.uWhManPos.value.copy(blendedFocus);
    },
    attachGalleryInteraction: gallery.attachInteraction,
    updateGalleryCamera: gallery.updateCamera,
    isGalleryFocused: gallery.isFocused,
    getGalleryFocusFactor: gallery.getFocusFactor,
    exitGalleryFocus: gallery.exitFocus,
  };
}

function buildWarehouseEmissiveLighting(scene, renderer) {
  const lightsGroup = new THREE.Group();
  scene.add(lightsGroup);

  // 4 overhead ceiling-strip RectAreaLights matching the warehouse fluorescent bays
  const ceilingCoords = [
    [-4.8, 7.2, -5.5],
    [4.8, 7.2, -5.5],
    [-4.8, 7.2, 5.5],
    [4.8, 7.2, 5.5],
  ];
  for (let i = 0; i < ceilingCoords.length; i++) {
    const [lx, ly, lz] = ceilingCoords[i];
    const areaLight = new THREE.RectAreaLight(0xfff4e2, 5.5, 8.5, 1.4);
    areaLight.position.set(lx, ly, lz);
    areaLight.lookAt(lx, 0, lz);
    lightsGroup.add(areaLight);
  }

  // 2 side clerestory-window RectAreaLights illuminating across the painted floor
  for (const side of [-1, 1]) {
    const winLight = new THREE.RectAreaLight(0xdbe7f7, 1.8, 24.0, 1.0);
    winLight.position.set(side * 13.2, 4.5, 0);
    winLight.lookAt(0, 4.5, 0);
    lightsGroup.add(winLight);
  }

  // Overhead central fixture spotlight providing crisp studio shadow projection onto floor & paper
  const isMobile =
    typeof navigator !== 'undefined' &&
    (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
      (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900));
  const shadowSize = isMobile ? 1024 : 2048;
  const spotLight = new THREE.SpotLight(0xfff6e6, 110, 38, Math.PI * 0.46, 0.85, 1.45);
  spotLight.position.set(0, 7.38, 0);
  spotLight.target.position.set(0, 0, 0);
  spotLight.castShadow = true;
  spotLight.shadow.mapSize.set(shadowSize, shadowSize);
  spotLight.shadow.camera.near = 0.5;
  spotLight.shadow.camera.far = 38.0;
  spotLight.shadow.radius = 4.5;
  spotLight.shadow.bias = -0.0004;
  spotLight.shadow.normalBias = 0.025;
  lightsGroup.add(spotLight);
  lightsGroup.add(spotLight.target);

  // Subtle indirect concrete-floor sky/ground bounce
  const bounceHemi = new THREE.HemisphereLight(0xd4dde8, 0x22252b, 0.34);
  lightsGroup.add(bounceHemi);

  // Bake matching procedural dark industrial emissive warehouse environment into PMREM reflections
  if (renderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    envScene.background = new THREE.Color(0x16191f);

    const shellGeo = new THREE.BoxGeometry(28, 9, 44);
    const shellMat = new THREE.MeshStandardMaterial({
      color: 0x242830,
      roughness: 0.72,
      metalness: 0.4,
      side: THREE.BackSide,
    });
    const shellMesh = new THREE.Mesh(shellGeo, shellMat);
    shellMesh.position.y = 4.2;
    envScene.add(shellMesh);

    const stripGeo = new THREE.PlaneGeometry(8.5, 1.4);
    const stripMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(4.5, 4.1, 3.6), side: THREE.DoubleSide });
    for (let i = 0; i < ceilingCoords.length; i++) {
      const [lx, , lz] = ceilingCoords[i];
      const m = new THREE.Mesh(stripGeo, stripMat);
      m.position.set(lx, 8.4, lz);
      m.rotation.x = Math.PI / 2;
      envScene.add(m);
    }

    const winGeo = new THREE.PlaneGeometry(24.0, 1.0);
    const winMat = new THREE.MeshBasicMaterial({ color: new THREE.Color(1.9, 2.1, 2.4), side: THREE.DoubleSide });
    for (const side of [-1, 1]) {
      const m = new THREE.Mesh(winGeo, winMat);
      m.position.set(side * 13.8, 4.5, 0);
      m.rotation.y = Math.PI / 2;
      envScene.add(m);
    }

    scene.environment = pmrem.fromScene(envScene, 0.04).texture;
    scene.environmentIntensity = 0.72;

    pmrem.dispose();
    shellGeo.dispose();
    shellMat.dispose();
    stripGeo.dispose();
    stripMat.dispose();
    winGeo.dispose();
    winMat.dispose();
  }

  return lightsGroup;
}

/**
 * Open Studio Arena with a Clean Matte Floor & Large Square Paper Sheet (zero heavy PBR floor/paper textures).
 */
export function buildPlaygroundArena(RAPIER, world, scene, options = {}) {
  const group = new THREE.Group();
  scene.add(group);

  const warehouseRoot = new THREE.Group();
  scene.add(warehouseRoot);

  // Clean texture-free matte gallery floor (eliminates 12-tap stochastic concrete shader & ~64MB VRAM)
  const floorGeo = new THREE.PlaneGeometry(260, 260);
  const floorColor = options.floorStyle === 'off-white' ? 0xf3f1eb : 0xdedbd4;
  const floorMat = new THREE.MeshStandardMaterial({
    color: floorColor,
    roughness: 0.90,
    metalness: 0.0,
  });

  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.rotation.x = -Math.PI / 2;
  floorMesh.position.y = -0.04;
  floorMesh.receiveShadow = true;
  warehouseRoot.add(floorMesh);

  const {
    updateOcclusion: updateWarehouseOcclusion,
    attachGalleryInteraction,
    updateGalleryCamera,
    isGalleryFocused,
    getGalleryFocusFactor,
    exitGalleryFocus,
  } = loadWarehouseEnvironment(
    warehouseRoot,
    floorMesh,
    floorColor
  );
  if (options.camera && options.renderer) {
    attachGalleryInteraction(options.camera, options.renderer.domElement, options.controls);
  }
  const lightsGroup = buildWarehouseEmissiveLighting(scene, options.renderer);

  // Soft edge shadow underneath the paper sheet (hidden in Spin Mode where the raised 3D stage casts real shadows)
  const shadowEdgeCanvas = document.createElement('canvas');
  shadowEdgeCanvas.width = 128;
  shadowEdgeCanvas.height = 128;
  const sCtx = shadowEdgeCanvas.getContext('2d');
  sCtx.clearRect(0, 0, 128, 128);
  sCtx.shadowColor = 'rgba(40, 36, 30, 0.42)';
  sCtx.shadowBlur = 5;
  sCtx.fillStyle = 'rgba(40, 36, 30, 0.35)';
  sCtx.fillRect(5, 5, 118, 118);
  const shadowEdgeTex = new THREE.CanvasTexture(shadowEdgeCanvas);
  const shadowEdgeMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(PAPER_SIZE + 0.55, PAPER_SIZE + 0.55),
    new THREE.MeshBasicMaterial({
      map: shadowEdgeTex,
      transparent: true,
      depthWrite: false,
    })
  );
  shadowEdgeMesh.rotation.x = -Math.PI / 2;
  shadowEdgeMesh.position.y = 0.002;
  group.add(shadowEdgeMesh);

  // Clean texture-free matte square paper sheet (tintable via Studio Colour Setup, zero specular glare)
  const paperMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color('#faf6ee'),
    roughness: 1.0,
    metalness: 0.0,
    specularIntensity: 0.0,
    envMapIntensity: 0.0,
    polygonOffset: true,
    polygonOffsetFactor: -1,
  });
  const paperGeo = new THREE.PlaneGeometry(PAPER_SIZE, PAPER_SIZE);
  const paperMesh = new THREE.Mesh(paperGeo, paperMat);
  paperMesh.rotation.x = -Math.PI / 2;
  paperMesh.position.y = 0.005;
  paperMesh.receiveShadow = true;
  group.add(paperMesh);

  // Vast, thick (10m deep) Rapier ground slab (y = 0 top surface, impossible for fast tins to tunnel through!)
  const groundBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, -5.0, 0));
  const groundCol = world.createCollider(
    RAPIER.ColliderDesc.cuboid(150, 5.0, 150)
      .setFriction(0.72)
      .setRestitution(0.10)
      .setCollisionGroups(makeCollisionGroups(COLLISION_BITS.world, 0xffff & ~COLLISION_BITS.pendulum)),
    groundBody
  );

  let currentPaperHex = '#faf6ee';
  const setPaperColor = (hexStr) => {
    currentPaperHex = hexStr;
    paperMat.color.set(hexStr);
  };

  const wallHandles = new Set([groundCol.handle]);
  const warehouseWallHandles = new Set();
  const whHalfW = 800 * WAREHOUSE_SCALE;
  const whHalfL = 2307.5 * WAREHOUSE_SCALE;
  const whHeight = 500 * WAREHOUSE_SCALE;
  const wallHalfT = 0.5;
  const wallGroups = makeCollisionGroups(COLLISION_BITS.world, 0xffff & ~COLLISION_BITS.pendulum);

  const wallSpecs = [
    [-(whHalfW + wallHalfT), whHeight * 0.5, 0, wallHalfT, whHeight * 0.5, whHalfL + wallHalfT * 2],
    [whHalfW + wallHalfT, whHeight * 0.5, 0, wallHalfT, whHeight * 0.5, whHalfL + wallHalfT * 2],
    [0, whHeight * 0.5, -(whHalfL + wallHalfT), whHalfW, whHeight * 0.5, wallHalfT],
    [0, whHeight * 0.5, whHalfL + wallHalfT, whHalfW, whHeight * 0.5, wallHalfT],
  ];
  for (let i = 0; i < wallSpecs.length; i++) {
    const [wx, wy, wz, hx, hy, hz] = wallSpecs[i];
    const wb = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(wx, wy, wz));
    const wc = world.createCollider(
      RAPIER.ColliderDesc.cuboid(hx, hy, hz)
        .setFriction(0.65)
        .setRestitution(0.22)
        .setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS)
        .setCollisionGroups(wallGroups),
      wb
    );
    wallHandles.add(wc.handle);
    warehouseWallHandles.add(wc.handle);
  }

  return {
    group,
    warehouseRoot,
    lightsGroup,
    paperMesh,
    shadowEdgeMesh,
    groundHandle: groundCol.handle,
    wallHandles,
    warehouseWallHandles,
    warehouseBounds: { halfW: whHalfW, halfL: whHalfL, height: whHeight },
    paperSize: PAPER_SIZE,
    paperTextureCanvas: null,
    setPaperColor,
    getPaperColor: () => currentPaperHex,
    updateWarehouseOcclusion,
    attachGalleryInteraction,
    updateGalleryCamera,
    isGalleryFocused,
    getGalleryFocusFactor,
    exitGalleryFocus,
  };
}

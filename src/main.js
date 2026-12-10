import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import RAPIER from '@dimforge/rapier3d-compat';
import { HumanoidRagdoll } from './ragdoll.js';
import { GiantPendulum } from './pendulum.js';
import { buildPlaygroundArena } from './arena.js';
import { createWarehouseDofRenderer } from './warehouseDof.js';
import { loadPrebakedClip } from './standUpAnim.js';
import { PaintSystem } from './paintSystem.js';
import { initColorPickerModal } from './colorPickerModal.js';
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

const loaderEl = document.getElementById('loader');
const loaderBarEl = document.getElementById('loader-bar-fill');
const loaderStatusEl = document.getElementById('loader-status');

function setProgress(pct) {
  if (loaderBarEl) loaderBarEl.style.width = `${Math.min(100, Math.max(5, pct))}%`;
}

async function init() {
  setProgress(8, 'Initializing Rapier3D physics...');
  await RAPIER.init();

  const container = document.getElementById('app');
  const dpr = Math.min(window.devicePixelRatio, 1.5);
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(dpr);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  container.appendChild(renderer.domElement);

  // Industrial warehouse atmosphere & selective DOF backdrop renderer
  const scene = new THREE.Scene();
  const BG_COLOR = 0x22262c;
  scene.background = new THREE.Color(BG_COLOR);
  scene.fog = new THREE.Fog(BG_COLOR, 30, 82);
  const warehouseDof = createWarehouseDofRenderer(renderer);

  // Camera & OrbitControls (full unrestricted user orbit/pan/zoom + wide framing for full-span gantry & paper corners)
  const camera = new THREE.PerspectiveCamera(44, window.innerWidth / window.innerHeight, 0.1, 260);
  const DEFAULT_CAM_POS = new THREE.Vector3(-5.8, 6.2, 18.2);
  const DEFAULT_CAM_TARGET = new THREE.Vector3(0.4, 0.2, 0.2);
  // First-load intro camera framing the man in his drunk-idle animation while choosing colors
  const INTRO_CAM_POS = new THREE.Vector3(3.45, 1.48, 5.85);
  const INTRO_CAM_TARGET = new THREE.Vector3(2.4, 1.08, 2.8);
  camera.position.copy(INTRO_CAM_POS);

  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.075;
  controls.enablePan = true;
  controls.screenSpacePanning = false;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.minDistance = 0.6;
  controls.maxDistance = 42.0;
  controls.target.copy(INTRO_CAM_TARGET);
  controls.update();

  let introCamMode = 'focus-man'; // 'focus-man' | 'transitioning' | 'done'
  let introTransElapsed = 0;
  const INTRO_TRANS_DURATION = 2.2;
  const INTRO_BLUR_PX = 8.0;
  const introTransStartPos = INTRO_CAM_POS.clone();
  const introTransStartTarget = INTRO_CAM_TARGET.clone();
  renderer.domElement.style.filter = `blur(${INTRO_BLUR_PX}px)`;
  controls.addEventListener('start', () => {
    if (introCamMode === 'transitioning') {
      introCamMode = 'done';
      renderer.domElement.style.filter = '';
    }
  });

  // Rapier3D Physics World (120 Hz fixed substep, standard gravity = -9.81 m/s^2)
  const GRAVITY_Y = -9.81;
  const world = new RAPIER.World({ x: 0, y: GRAVITY_Y, z: 0 });
  const FIXED_DT = 1 / 120;
  world.timestep = FIXED_DT;
  world.numSolverIterations = 10;
  world.numInternalPgsIterations = 3;
  world.maxCcdSubsteps = 2;
  world.integrationParameters.normalizedAllowedLinearError = 0.001;
  const eventQueue = new RAPIER.EventQueue(true);

  // Build Off-White Studio Arena with Large Square Watercolor Paper & Giant Pendulum
  setProgress(16, 'Building studio arena & pendulum...');
  const arena = buildPlaygroundArena(RAPIER, world, scene, { renderer, camera, controls });

  const pendulum = new GiantPendulum(RAPIER, world, scene, {
    pivotX: 0,
    pivotY: arena.warehouseBounds ? arena.warehouseBounds.height - 0.35 : 8.15,
    pivotZ: 0,
    impactHeight: 0.65,
    mass: 200,
    releaseAngleDeg: 90,
    azimuthDeg: Math.floor(Math.random() * 360) + 1,
    poweredMode: false,
    onWinchReady: () => {
      // Once winched up to the new angle, briefly pause then drop & swing back and forth!
      if (!pendulum.poweredMode) {
        autoReleaseTimer = 0.45;
      }
    },
  });
  // Keep pendulum cocked during first-load color selection; releases when user clicks Start Painting!

  // Load Old Man Model (optimized old-man.glb)
  setProgress(24, 'Loading Old Man model...');
  const gltfLoader = new GLTFLoader();
  const fbx = await new Promise((resolve, reject) => {
    gltfLoader.load(
      './model/old-man/old-man.glb',
      (gltf) => resolve(gltf.scene),
      (xhr) => {
        if (xhr.total > 0) {
          const pct = 24 + (xhr.loaded / xhr.total) * 68;
          setProgress(pct, `Loading Old Man (${(xhr.loaded / 1048576).toFixed(1)} / ${(xhr.total / 1048576).toFixed(1)} MB)...`);
        }
      },
      (err) => reject(err)
    );
  });

  setProgress(95, 'Rigging ragdoll physics...');
  const STAND_POS = new THREE.Vector3(0, 0, 0);
  let standYaw = -Math.PI / 2; // Facing left (-X), looking directly at the giant oncoming pendulum!
  const START_POS = new THREE.Vector3(2.4, 0, 2.8);
  const START_YAW = 0;

  // Impact juice state (subtle camera shake + impact dust burst + smooth cinema slow-mo)
  const IMPACT_SLOMO_DURATION = 2.30; // 2x extended impact slow-mo duration (seconds)
  const IMPACT_SLOMO_RAMPOUT = 0.85;  // Smooth ramp-out window back to normal speed
  let cameraShake = 0;
  let impactSloMoTimer = 0;
  let autoImpactSloMo = true;
  let baseTimeScale = 1.0;
  let currentTimeScale = 1.0;
  let followCamera = false; // Full free user camera control by default
  let followHeightShiftPending = 0; // Smoothly lowers camera height by 20% when Follow Ragdoll is enabled
  let lastFollowLowerAmount = 0;
  let firstPersonMode = false;
  const savedCamPos = DEFAULT_CAM_POS.clone();
  const savedCamTarget = DEFAULT_CAM_TARGET.clone();
  const _fpvPos = new THREE.Vector3();
  const _fpvQuat = new THREE.Quaternion();
  const _fpvFwd = new THREE.Vector3();
  const _fpvSmoothPos = new THREE.Vector3();
  let _fpvSmoothYaw = 0;
  let _fpvInit = false;
  const _fpvEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  let autoReleaseTimer = -1; // Pendulum starts swinging immediately in continuous mode
  const lastStrikeDir = new THREE.Vector3(1, 0.25, 0);
  let paintSystem = null;
  let pendingGrabPot = null;
  let grabDelayTimer = -1;
  let directorNextPotIdx = null;
  let directorMoveTracker = null;
  let aiDirectorRef = null;

  function startFetchPaintMission() {
    if (!paintSystem || !ragdoll.autoWalkBack) return;
    pendingGrabPot = null;
    grabDelayTimer = -1;
    const pot =
      directorNextPotIdx !== null
        ? paintSystem.pickTablePotByIndex(directorNextPotIdx)
        : paintSystem.pickRandomTablePot();
    directorNextPotIdx = null;
    ragdoll.walkToPoint(pot.pickupStandPos, pot.pickupFaceYaw, {
      preferRun: true,
      label: `GETTING ${pot.colorSpec.label} (${pot.colorSpec.dir})`,
      onArrived: () => {
        if (ragdoll.state !== 'standing') return;
        ragdoll.playPickupAnimation({
          grabTime: 1.12,
          playbackRate: 1.18,
          onGrab: () => {
            if (ragdoll.state === 'picking-up') {
              paintSystem.grabPot(pot);
            }
          },
          onComplete: () => {
            if (ragdoll.state !== 'standing') return;
            const faceBallYaw = pendulum.getFacingYawForMan ? pendulum.getFacingYawForMan() : standYaw;
            ragdoll.walkToPoint(STAND_POS, faceBallYaw, {
              preferRun: true,
              label: `CARRYING ${pot.colorSpec.label} PAINT`,
              onArrived: () => {
                if (!pendulum.poweredMode && pendulum.state === 'held' && autoReleaseTimer <= 0) {
                  autoReleaseTimer = 0.45;
                }
              },
            });
          },
        });
      },
    });
  }

  // Soft volumetric impact dust puffs + subtle feathered kinetic shock ring (zero boxy square pixels!)
  const IMPACT_PUFFS = 28;
  const puffTex = (() => {
    const s = 128;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, s, s);
    // Layered soft off-center cloud lobes for organic wispy studio dust
    const blobs = [
      [0.50, 0.50, 0.46, 0.55],
      [0.42, 0.46, 0.34, 0.35],
      [0.59, 0.53, 0.32, 0.32],
      [0.48, 0.60, 0.30, 0.28],
    ];
    for (const [bx, by, br, ba] of blobs) {
      const g = ctx.createRadialGradient(bx * s, by * s, 0, bx * s, by * s, br * s);
      g.addColorStop(0.0, `rgba(248, 245, 238, ${ba})`);
      g.addColorStop(0.45, `rgba(242, 238, 230, ${(ba * 0.55).toFixed(3)})`);
      g.addColorStop(1.0, 'rgba(236, 232, 224, 0.0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, s, s);
    }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  })();

  const shockRingTex = (() => {
    const s = 128;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(s * 0.5, s * 0.5, s * 0.24, s * 0.5, s * 0.5, s * 0.5);
    g.addColorStop(0.0, 'rgba(255, 252, 246, 0.0)');
    g.addColorStop(0.55, 'rgba(255, 252, 246, 0.0)');
    g.addColorStop(0.76, 'rgba(255, 252, 246, 0.52)');
    g.addColorStop(0.88, 'rgba(255, 252, 246, 0.22)');
    g.addColorStop(1.0, 'rgba(255, 252, 246, 0.0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  })();

  const puffMat = new THREE.MeshBasicMaterial({
    map: puffTex,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
  });
  const puffMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1), puffMat, IMPACT_PUFFS);
  puffMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  puffMesh.frustumCulled = false;
  puffMesh.count = 0;
  scene.add(puffMesh);

  const shockRingMat = new THREE.MeshBasicMaterial({
    map: shockRingTex,
    transparent: true,
    opacity: 0.0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const shockRingMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), shockRingMat);
  shockRingMesh.visible = false;
  shockRingMesh.frustumCulled = false;
  scene.add(shockRingMesh);

  const puffs = Array.from({ length: IMPACT_PUFFS }, () => ({
    pos: new THREE.Vector3(),
    vel: new THREE.Vector3(),
    baseSize: 0.24,
    growRate: 0.6,
    rot: 0,
    rotVel: 0,
  }));
  let dustLife = 0;
  let shockRingLife = 0;
  let shockRingIntensity = 1.0;
  const _impNorm = new THREE.Vector3();
  const _impZ = new THREE.Vector3(0, 0, 1);
  const _impQ = new THREE.Quaternion();
  const _impSpinQ = new THREE.Quaternion();
  const _impScale = new THREE.Vector3();
  const _impMat4 = new THREE.Matrix4();

  function spawnImpactBurst(origin, normal, intensity) {
    dustLife = 1.0;
    shockRingLife = 1.0;
    shockRingIntensity = intensity;
    if (normal) {
      _impNorm.set(normal.x, normal.y, normal.z).normalize();
    } else {
      _impNorm.set(1, 0.2, 0).normalize();
    }

    // Orient feathered kinetic air-shock ring perpendicular to the impact normal
    shockRingMesh.position.set(origin.x, origin.y, origin.z);
    shockRingMesh.quaternion.setFromUnitVectors(_impZ, _impNorm);
    shockRingMesh.scale.setScalar(0.22);
    shockRingMat.opacity = 0.38 * intensity;
    shockRingMesh.visible = true;

    for (let i = 0; i < IMPACT_PUFFS; i++) {
      const p = puffs[i];
      p.pos.set(
        origin.x + (Math.random() - 0.5) * 0.24,
        origin.y + (Math.random() - 0.5) * 0.24,
        origin.z + (Math.random() - 0.5) * 0.24
      );
      // Radial spray perpendicular to strike + soft forward billowing wake
      const theta = Math.random() * Math.PI * 2;
      const radSpd = (0.9 + Math.random() * 2.4) * (0.55 + intensity * 0.65);
      p.vel.set(
        Math.cos(theta) * radSpd + _impNorm.x * (0.9 + Math.random() * 2.4) * intensity,
        (Math.random() * 1.4 + 0.25) * (0.6 + intensity * 0.5),
        Math.sin(theta) * radSpd + _impNorm.z * (0.9 + Math.random() * 2.4) * intensity
      );
      p.baseSize = 0.16 + Math.random() * 0.24;
      p.growRate = 0.45 + Math.random() * 0.65;
      p.rot = Math.random() * Math.PI * 2;
      p.rotVel = (Math.random() - 0.5) * 2.4;
    }
    puffMesh.count = IMPACT_PUFFS;
    puffMat.opacity = 0.36 * intensity;
  }

  const ragdoll = new HumanoidRagdoll(RAPIER, world, fbx, {
    gravityY: GRAVITY_Y,
    standPosition: START_POS,
    standYaw: START_YAW,
    autoStandUp: true,
    autoWalkBack: true,
    onStandUpComplete: () => {
      if (!ragdoll.autoWalkBack) return;
      // When AI Director is running, wait until it has assigned the next paint tin (directorNextPotIdx)
      // so the man never fetches a random tin only to be interrupted mid-run!
      if (aiDirectorRef?.isRunning?.() && directorNextPotIdx === null) return;
      if (!paintSystem?.heldPot) {
        startFetchPaintMission();
      }
    },
    onWalkBackStarted: () => {
      // Let the pendulum naturally come to rest on its own before winching up to a new random 1..360° angle!
    },
    onReturnedToImpact: () => {
      // If the ball is already winched & held waiting at the top, release it now!
      if (!pendulum.poweredMode && pendulum.state === 'held' && autoReleaseTimer <= 0) {
        autoReleaseTimer = 0.45;
      }
    },
    onRagdollActivated: (impactSpeed) => {
      pendingGrabPot = null;
      grabDelayTimer = -1;
      if (paintSystem) {
        paintSystem.onRagdollStruck(impactSpeed, lastStrikeDir);
      }
      if (autoImpactSloMo && impactSpeed > 2.5) {
        impactSloMoTimer = IMPACT_SLOMO_DURATION;
      }
    },
  });
  scene.add(ragdoll.model);
  scene.add(ragdoll.debugGroup);

  // Workbench stations with Red / Yellow / Green / Blue paint pots, physics splatter, glossy fluid thickness, smears & footprints
  // (NoseBleedSystem disabled)
  paintSystem = new PaintSystem(RAPIER, world, ragdoll, scene, { pendulum, renderer });
  ragdoll.setWetnessSampler((wx, wz) => paintSystem.getFloorWetnessAt(wx, wz));
  ragdoll.setObstacles(paintSystem.getTableObstacles());

  // Load all pre-baked lightweight JSON animation clips (~1.1 MB total -> loads in ~20 ms, zero main-thread freeze!)
  setProgress(97, 'Loading animations...');
  const clipKeys = [
    'face-up',
    'face-down',
    'walking',
    'drunk-idle',
    'drunk-idle-var1',
    'drunk-idle-var2',
    'drunk-walk',
    'drunk-walk-backwards',
    'drunk-turn',
    'drunk-walking-turn',
    'backward-walking-turn',
    'drunk-run-forward',
    'drunk-run-backward',
    'drunk-running-left-turn',
    'run-backward-arc-right',
    'picking-up',
  ];
  const loadedClips = await Promise.all(
    clipKeys.map((key) => loadPrebakedClip(`./animations/${key}.json`))
  );
  const clipMap = {};
  clipKeys.forEach((key, idx) => {
    clipMap[key] = loadedClips[idx];
  });
  ragdoll.setStandUpClips(clipMap);

  let sessionStarted = false;
  let paintingDurationSec = 0;
  let paperLayerCount = 1;

  function formatDurationHMS(totalSec) {
    const secs = Math.max(0, Math.floor(totalSec));
    const hrs = Math.floor(secs / 3600);
    const mins = Math.floor((secs % 3600) / 60);
    const rem = secs % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(hrs)}:${pad(mins)}:${pad(rem)}`;
  }

  function clearFloorAndSessionStats() {
    paintSystem.clearPaint();
    ragdoll.totalDistanceRan = 0;
    paintingDurationSec = 0;
    paperLayerCount = 1;
  }
  const colorModal = initColorPickerModal({
    initialTins: ['#e01e26', '#f7c600', '#16b848', '#1668eb', '#ff6b00', '#00b4d8', '#e6007a', '#7b2cbf'],
    initialPaper: '#faf6ee',
    onChange: ({ tins, paper }) => {
      paintSystem.setTinColors(tins);
      arena.setPaperColor(paper);
    },
    onConfirm: async ({ tins, paper, mode }) => {
      paintSystem.setTinColors(tins);
      arena.setPaperColor(paper);
      if (!sessionStarted && (mode === 'drop' || mode === 'spin')) {
        try {
          await savePaperTransfer({
            colorBlob: null,
            bumpBlob: null,
            paperHex: paper,
            palette: tins,
            fromMode: 'setup',
            layerCount: 1,
            hasPaint: false,
            autoStart: true,
          });
        } catch (err) {
          console.warn(`Could not persist ${mode} setup config:`, err);
        }
        window.location.href = mode === 'spin' ? './spin.html?transfer=1' : './drop.html?transfer=1';
        return;
      }
      if (!sessionStarted) {
        sessionStarted = true;
        introTransStartPos.copy(camera.position);
        introTransStartTarget.copy(controls.target);
        introTransElapsed = 0;
        introCamMode = 'transitioning';
        pendulum.release();
        startFetchPaintMission();
      }
    },
  });

  // Check if arriving from Drop Studio (or initial mode switcher) with a transferred 3480x3480 paper sheet!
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
    const nextTins = Array.isArray(incomingTransfer.palette) && incomingTransfer.palette.length > 0
      ? incomingTransfer.palette.slice(0, 8)
      : colorModal.getColors().tins;
    const nextPaper = incomingTransfer.paperHex || '#faf6ee';
    colorModal.setColors({ tins: nextTins, paper: nextPaper });
    paintSystem.setTinColors(nextTins);
    arena.setPaperColor(nextPaper);
    paperLayerCount = incomingTransfer.layerCount || 2;

    if (incomingTransfer.hasPaint && incomingTransfer.colorBlob) {
      const [colorImg, bumpImg] = await Promise.all([
        blobToDrawable(incomingTransfer.colorBlob),
        blobToDrawable(incomingTransfer.bumpBlob),
      ]);
      paintSystem.importPaperLayer(colorImg, bumpImg);
      if (colorImg && typeof colorImg.close === 'function') colorImg.close();
      if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
    }

    setProgress(100, 'Ready');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
    introCamMode = 'done';
    renderer.domElement.style.filter = '';
    camera.position.copy(DEFAULT_CAM_POS);
    controls.target.copy(DEFAULT_CAM_TARGET);
    controls.update();
    let directorWillResume = false;
    try {
      const savedDir = JSON.parse(sessionStorage.getItem('tga_ai_director_v1') || 'null');
      directorWillResume = !!(savedDir && savedDir.enabled && !savedDir.paused && !savedDir.completed);
    } catch {}
    if (!directorWillResume) {
      pendulum.release();
      startFetchPaintMission();
    }
  } else {
    try {
      const saved = await loadCanvasAutosave();
      if (saved && saved.colorBlob) {
        if (Array.isArray(saved.palette) && saved.palette.length > 0) {
          colorModal.setColors({ tins: saved.palette, paper: saved.paperHex || arena.getPaperColor() });
          paintSystem.setTinColors(saved.palette);
        }
        if (saved.paperHex) arena.setPaperColor(saved.paperHex);
        paperLayerCount = saved.layerCount || 1;
        const [colorImg, bumpImg] = await Promise.all([
          blobToDrawable(saved.colorBlob),
          blobToDrawable(saved.bumpBlob),
        ]);
        paintSystem.importPaperLayer(colorImg, bumpImg);
        if (colorImg && typeof colorImg.close === 'function') colorImg.close();
        if (bumpImg && typeof bumpImg.close === 'function') bumpImg.close();
      }
    } catch (err) {
      console.warn('Could not restore saved canvas:', err);
    }
    setProgress(100, 'Ready');
    if (loaderEl) loaderEl.classList.add('fade-out');
    sessionStarted = true;
    introCamMode = 'done';
    renderer.domElement.style.filter = '';
    camera.position.copy(DEFAULT_CAM_POS);
    controls.target.copy(DEFAULT_CAM_TARGET);
    controls.update();
    pendulum.release();
  }

  // =========================================================================
  // INTERACTIVE 3D RAGDOLL GRAB & FLING (Left-drag directly on the ragdoll)
  // =========================================================================
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  const dragPlane = new THREE.Plane();
  const dragTargetWorld = new THREE.Vector3();
  const grabState = {
    active: false,
    partName: null,
    localAnchor: new THREE.Vector3(),
  };

  // Visual tether line while grabbing a limb
  const tetherGeo = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
  const tetherMat = new THREE.LineBasicMaterial({ color: 0xfacc15, transparent: true, opacity: 0.9 });
  const tetherLine = new THREE.Line(tetherGeo, tetherMat);
  tetherLine.visible = false;
  tetherLine.frustumCulled = false;
  scene.add(tetherLine);

  function updatePointerNdc(e) {
    const rect = renderer.domElement.getBoundingClientRect();
    pointerNdc.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  function findClosestRagdollPart(ray) {
    let bestPart = null;
    let bestDist = Infinity;
    let bestPoint = new THREE.Vector3();
    const tmpP = new THREE.Vector3();
    const tmpClosest = new THREE.Vector3();

    for (const part of Object.values(ragdoll.parts)) {
      const t = part.body.translation();
      tmpP.set(t.x, t.y, t.z);
      ray.closestPointToPoint(tmpP, tmpClosest);
      const perpDist = tmpClosest.distanceTo(tmpP);
      const hitRadius = Math.max(0.18, part.radius + part.halfHeight * 0.65);
      if (perpDist <= hitRadius) {
        const camDist = tmpClosest.distanceTo(ray.origin);
        if (camDist < bestDist) {
          bestDist = camDist;
          bestPart = part;
          bestPoint.copy(tmpClosest);
        }
      }
    }
    return bestPart ? { part: bestPart, point: bestPoint } : null;
  }

  renderer.domElement.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || firstPersonMode) return;
    updatePointerNdc(e);
    raycaster.setFromCamera(pointerNdc, camera);
    const hit = findClosestRagdollPart(raycaster.ray);
    if (hit) {
      e.stopPropagation();
      controls.enabled = false;
      grabState.active = true;
      grabState.partName = hit.part.name;

      // Compute anchor in rigid-body local frame
      const t = hit.part.body.translation();
      const r = hit.part.body.rotation();
      const invQ = new THREE.Quaternion(r.x, r.y, r.z, r.w).invert();
      grabState.localAnchor.copy(hit.point).sub(new THREE.Vector3(t.x, t.y, t.z)).applyQuaternion(invQ);

      // Drag plane faces the camera through the grabbed point
      const camDir = new THREE.Vector3();
      camera.getWorldDirection(camDir);
      dragPlane.setFromNormalAndCoplanarPoint(camDir.negate(), hit.point);
      dragTargetWorld.copy(hit.point);

      ragdoll.isGrabbed = true;
      if (ragdoll.state === 'standing' || ragdoll.state === 'walking-back' || ragdoll.state === 'picking-up' || ragdoll.state === 'balancing') {
        ragdoll.beginBalancing(hit.part.name, null, 1.4);
      } else {
        ragdoll.goRagdoll(1.5);
      }
      renderer.domElement.style.cursor = 'grabbing';
    }
  }, true);

  window.addEventListener('pointermove', (e) => {
    updatePointerNdc(e);
    raycaster.setFromCamera(pointerNdc, camera);
    if (grabState.active) {
      raycaster.ray.intersectPlane(dragPlane, dragTargetWorld);
      dragTargetWorld.y = Math.max(0.15, dragTargetWorld.y);
      return;
    }
    // Hover cursor feedback
    const hit = findClosestRagdollPart(raycaster.ray);
    renderer.domElement.style.cursor = hit ? 'grab' : 'default';
  });

  const endGrab = () => {
    if (!grabState.active) return;
    grabState.active = false;
    grabState.partName = null;
    ragdoll.isGrabbed = false;
    controls.enabled = true;
    tetherLine.visible = false;
    renderer.domElement.style.cursor = 'default';
  };
  window.addEventListener('pointerup', endGrab);
  window.addEventListener('pointercancel', endGrab);
  window.addEventListener('blur', endGrab);

  // =========================================================================
  // PLAYGROUND ACTIONS & UI WIRING
  // =========================================================================
  function resetCameraToStage() {
    controls.target.copy(DEFAULT_CAM_TARGET);
    camera.position.copy(DEFAULT_CAM_POS);
    controls.update();
  }

  function standAndArm() {
    autoReleaseTimer = -1;
    impactSloMoTimer = 0;
    pendingGrabPot = null;
    grabDelayTimer = -1;
    paintSystem.dropHeldPotSilently();
    ragdoll.standUp(STAND_POS, standYaw);
    paintSystem.grabPot(paintSystem.pickRandomTablePot());
    pendulum.cock(pendulum.releaseAngleDeg);
    if (followCamera) {
      smoothCamTarget.copy(DEFAULT_CAM_TARGET);
    }
  }

  function resetAndDrop(delaySec = 0.55) {
    impactSloMoTimer = 0;
    pendingGrabPot = null;
    grabDelayTimer = -1;
    paintSystem.dropHeldPotSilently();
    ragdoll.standUp(STAND_POS, standYaw);
    paintSystem.grabPot(paintSystem.pickRandomTablePot());
    pendulum.cock(pendulum.releaseAngleDeg);
    autoReleaseTimer = delaySec;
    if (followCamera) {
      smoothCamTarget.copy(DEFAULT_CAM_TARGET);
    }
  }

  function releasePendulum() {
    autoReleaseTimer = -1;
    pendulum.release();
  }

  // UI elements
  const stateDotEl = document.getElementById('state-dot');
  const stateBadgeEl = document.getElementById('state-badge');
  const metricImpactEl = document.getElementById('metric-impact');
  const metricDistEl = document.getElementById('metric-dist');
  const metricSpeedEl = document.getElementById('metric-speed');
  const metricFpsEl = document.getElementById('metric-fps');

  const controlsEl = document.getElementById('controls');
  const btnCollapse = document.getElementById('btn-collapse');
  let controlsFadeTimer = null;

  function scheduleCollapsedFade() {
    clearTimeout(controlsFadeTimer);
    if (!controlsEl.classList.contains('collapsed')) return;
    controlsFadeTimer = setTimeout(() => {
      if (controlsEl.classList.contains('collapsed') && !controlsEl.matches(':hover')) {
        controlsEl.classList.add('faded-out');
      }
    }, 3000);
  }

  btnCollapse.addEventListener('click', () => {
    const collapsed = controlsEl.classList.toggle('collapsed');
    btnCollapse.textContent = collapsed ? '+' : '−';
    clearTimeout(controlsFadeTimer);
    controlsEl.classList.remove('faded-out');
    if (collapsed) scheduleCollapsedFade();
  });

  controlsEl.addEventListener('mouseenter', () => {
    clearTimeout(controlsFadeTimer);
    controlsEl.classList.remove('faded-out');
  });

  controlsEl.addEventListener('mouseleave', () => {
    if (controlsEl.classList.contains('collapsed')) {
      scheduleCollapsedFade();
    }
  });

  const bindClick = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('click', fn);
  };
  const bindChange = (id, fn) => {
    const el = document.getElementById(id);
    if (el) el.addEventListener('change', fn);
  };

  bindClick('btn-reset-drop', () => resetAndDrop(0.55));
  bindClick('btn-release', () => {
    if (pendulum.state === 'held') releasePendulum();
    else resetAndDrop(0.05);
  });
  bindClick('btn-stand-arm', () => standAndArm());
  bindClick('btn-get-up', () => {
    if (ragdoll.state === 'ragdoll') {
      ragdoll.beginStandUp();
    } else if (ragdoll.state === 'standing') {
      ragdoll.goRagdoll(0);
    }
  });
  function setFirstPersonMode(enabled) {
    if (firstPersonMode === enabled) return;
    firstPersonMode = enabled;
    const chkFpv = document.getElementById('chk-fpv');
    if (chkFpv) chkFpv.checked = firstPersonMode;

    if (firstPersonMode) {
      savedCamPos.copy(camera.position);
      savedCamTarget.copy(controls.target);
      controls.enabled = false;
      _fpvInit = false;
      camera.fov = 68;
      camera.near = 0.05;
      camera.updateProjectionMatrix();
    } else {
      camera.fov = 44;
      camera.near = 0.1;
      camera.updateProjectionMatrix();
      camera.position.copy(savedCamPos);
      controls.target.copy(savedCamTarget);
      controls.enabled = true;
      controls.update();
    }
  }

  bindClick('btn-clean-floor', () => {
    clearFloorAndSessionStats();
  });
  bindClick('btn-export-floor', () => {
    paintSystem.exportFloorImage(arena.getPaperColor(), arena.paperTextureCanvas);
  });

  const panelWalletBtn = document.getElementById('btn-panel-wallet');
  // Lazy-load the Tezos/Beacon/Taquito SDK only when the user opens Mint or Connect Wallet (~5 MB saved on startup!)
  let mintModalInstance = null;
  let mintModalPromise = null;
  function getMintModal() {
    if (mintModalInstance) return Promise.resolve(mintModalInstance);
    if (!mintModalPromise) {
      mintModalPromise = import('./tezosMint.js').then(({ initTezosMintModal }) => {
        mintModalInstance = initTezosMintModal({
          captureFloorAssets: () => paintSystem.exportMintImageSet(arena.getPaperColor(), arena.paperTextureCanvas),
          getSessionTraits: () => {
            const tinHexes = paintSystem.getActiveTablePots().map((p) =>
              `#${new THREE.Color(p.colorSpec.hex).getHexString().toUpperCase()}`
            );
            const paintUsage = paintSystem.getPaintUsedByColor();
            const attrs = [
              { name: 'Distance Ran', value: `${ragdoll.totalDistanceRan.toFixed(1)} m` },
              { name: 'Duration', value: formatDurationHMS(paintingDurationSec) },
              { name: 'Paper Colour', value: arena.getPaperColor().toUpperCase() },
              { name: 'Paint Colours', value: tinHexes.join(', ') },
            ];
            for (const entry of paintUsage) {
              attrs.push({
                name: `Paint Used (${entry.hex})`,
                value: `${entry.liters.toFixed(2)} L`,
              });
            }
            return attrs;
          },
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
    const wBtn = document.getElementById('btn-panel-wallet');
    const mBtn = document.getElementById('btn-open-mint');
    if (wBtn) wBtn.style.display = 'none';
    if (mBtn) mBtn.style.display = 'none';
  } else {
    bindClick('btn-panel-wallet', () => {
      mintModal.connectOrDisconnect();
    });
    bindClick('btn-open-mint', () => {
      mintModal.open();
    });
  }
  bindClick('btn-open-colors', () => {
    colorModal.open(sessionStarted ? 'Apply Colors' : 'Start Pendulum Painting', { allowModeSelect: !sessionStarted });
  });

  function wirePaperTransfer(btnEl, targetUrl, label) {
    if (!btnEl) return;
    btnEl.addEventListener('click', async () => {
      btnEl.disabled = true;
      const origText = btnEl.textContent;
      btnEl.textContent = 'Transferring…';
      try {
        await new Promise((r) => requestAnimationFrame(r));
        const colorBlob = canvasToTransferData(paintSystem.colorCanvas);
        const bumpBlob = canvasToTransferData(paintSystem.bumpCanvas);
        const curColors = colorModal.getColors();
        await savePaperTransfer({
          colorBlob,
          bumpBlob,
          paperHex: arena.getPaperColor(),
          palette: curColors.tins,
          fromMode: 'pendulum',
          layerCount: paperLayerCount + 1,
          hasPaint: true,
          autoStart: true,
        });
        window.location.href = targetUrl;
      } catch (err) {
        console.error(`Failed to transfer paper to ${label}:`, err);
        btnEl.disabled = false;
        btnEl.textContent = origText;
      }
    });
  }
  wirePaperTransfer(document.getElementById('btn-transfer-drop'), './drop.html?transfer=1', 'Drop Studio');
  wirePaperTransfer(document.getElementById('btn-transfer-spin'), './spin.html?transfer=1', 'Spin Studio');

  const aiDirector = initAiDirector({
    mode: 'pendulum',
    applyPalette: (tins, paperHex) => {
      colorModal.setColors({ tins, paper: paperHex || arena.getPaperColor() });
      paintSystem.setTinColors(tins);
      if (paperHex) arena.setPaperColor(paperHex);
    },
    downloadPng: () => {
      const btn = document.getElementById('btn-export-floor');
      if (btn) btn.click();
    },
    saveAutosave: async () => {
      const curColors = colorModal.getColors();
      await saveCanvasAutosave({
        colorBlob: canvasToTransferData(paintSystem.colorCanvas),
        bumpBlob: canvasToTransferData(paintSystem.bumpCanvas),
        paperHex: arena.getPaperColor(),
        palette: curColors.tins,
        mode: 'pendulum',
        layerCount: paperLayerCount,
      });
    },
    clearAutosave: async () => {
      paintSystem.clearPaint();
      await clearCanvasAutosave();
    },
    getCanvas: () => paintSystem.colorCanvas,
    isStudioReady: () => sessionStarted && !colorModal.isOpen(),
    onDirectorActiveChange: (active) => {
      pendulum.manualWinchOnly = !!active;
      if (active && (!sessionStarted || colorModal.isOpen())) {
        colorModal.close();
        sessionStarted = true;
        introCamMode = 'done';
        renderer.domElement.style.filter = '';
        camera.position.copy(DEFAULT_CAM_POS);
        controls.target.copy(DEFAULT_CAM_TARGET);
        controls.update();
      }
    },
    executeMove: (move, onComplete) => {
      const mass = Math.round(140 + move.force * 420);
      const releaseAngleDeg = Math.round(34 + move.force * 56);
      pendulum.configure({
        mass,
        impactHeight: move.height,
        releaseAngleDeg,
        poweredMode: false,
        deferCock: true,
      });
      autoReleaseTimer = -1;
      // Smoothly hoist the wrecking ball once to the new angle & compass azimuth, then onWinchReady releases it!
      pendulum.winchToCocked(2.2, move.azimuth);
      standYaw = pendulum.getFacingYawForMan ? pendulum.getFacingYawForMan() : standYaw;
      directorNextPotIdx = move.colorIdx;
      directorMoveTracker = {
        startTime: performance.now(),
        impacted: false,
        impactTime: 0,
        peakSpeed: 0,
        onComplete,
      };
      // Only send him to fetch paint if he's standing empty-handed — never interrupt him while already carrying paint!
      if (ragdoll.state === 'standing' && !paintSystem.heldPot) {
        startFetchPaintMission();
      }
    },
    transferToMode: async (targetMode) => {
      const targetUrl = targetMode === 'spin' ? './spin.html?transfer=1' : './drop.html?transfer=1';
      await new Promise((r) => requestAnimationFrame(r));
      const colorBlob = canvasToTransferData(paintSystem.colorCanvas);
      const bumpBlob = canvasToTransferData(paintSystem.bumpCanvas);
      const curColors = colorModal.getColors();
      await savePaperTransfer({
        colorBlob,
        bumpBlob,
        paperHex: arena.getPaperColor(),
        palette: curColors.tins,
        fromMode: 'pendulum',
        layerCount: paperLayerCount + 1,
        hasPaint: true,
        autoStart: true,
      });
      window.location.href = targetUrl;
    },
  });
  aiDirectorRef = aiDirector;

  // Time scale buttons (optional if present in DOM)
  const speedBtns = document.querySelectorAll('#speed-group button');
  function setBaseSpeed(s) {
    baseTimeScale = s;
    impactSloMoTimer = 0;
    speedBtns.forEach((b) => b.classList.toggle('active', Math.abs(parseFloat(b.dataset.speed) - s) < 0.01));
  }
  speedBtns.forEach((btn) => {
    btn.addEventListener('click', () => setBaseSpeed(parseFloat(btn.dataset.speed)));
  });

  // Pendulum sliders (optional if present in DOM)
  const slAngle = document.getElementById('sl-angle');
  const valAngle = document.getElementById('val-angle');
  if (slAngle) {
    slAngle.addEventListener('input', () => {
      const deg = parseFloat(slAngle.value);
      if (valAngle) valAngle.textContent = `${deg}°`;
      pendulum.configure({ releaseAngleDeg: deg });
    });
  }

  const slMass = document.getElementById('sl-mass');
  const valMass = document.getElementById('val-mass');
  if (slMass) {
    slMass.addEventListener('input', () => {
      const kg = parseFloat(slMass.value);
      if (valMass) valMass.textContent = `${kg} kg`;
      pendulum.configure({ mass: kg });
    });
  }

  const slHeight = document.getElementById('sl-height');
  const valHeight = document.getElementById('val-height');
  if (slHeight) {
    slHeight.addEventListener('input', () => {
      const h = parseFloat(slHeight.value);
      if (valHeight) valHeight.textContent = `${h.toFixed(2)} m`;
      pendulum.configure({ impactHeight: h });
    });
  }

  // Stance facing buttons (optional if present in DOM)
  const facingBtns = document.querySelectorAll('#facing-group button');
  facingBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      standYaw = parseFloat(btn.dataset.yaw);
      facingBtns.forEach((b) => b.classList.toggle('active', b === btn));
      if (ragdoll.isStanding) {
        ragdoll.standUp(STAND_POS, standYaw);
      } else {
        standAndArm();
      }
    });
  });

  const _occFocus = new THREE.Vector3(0, 1.0, 0);

  // Checkboxes
  bindChange('chk-auto-standup', (e) => {
    ragdoll.autoStandUp = e.target.checked;
  });
  bindChange('chk-auto-walkback', (e) => {
    ragdoll.autoWalkBack = e.target.checked;
  });
  bindChange('chk-powered', (e) => {
    pendulum.configure({ poweredMode: e.target.checked });
    if (e.target.checked && pendulum.state !== 'swinging') {
      pendulum.release();
    }
  });
  bindChange('chk-impact-slomo', (e) => {
    autoImpactSloMo = e.target.checked;
  });
  const chkFollow = document.getElementById('chk-follow');
  function setFollowCamera(enabled) {
    const next = !!enabled;
    if (next === followCamera) return;
    followCamera = next;
    if (chkFollow) chkFollow.checked = followCamera;
    if (followCamera) {
      const hAboveTarget = Math.max(0.5, camera.position.y - controls.target.y);
      lastFollowLowerAmount = hAboveTarget * 0.20;
      followHeightShiftPending -= lastFollowLowerAmount;
    } else if (lastFollowLowerAmount > 0) {
      followHeightShiftPending += lastFollowLowerAmount;
      lastFollowLowerAmount = 0;
    }
  }
  bindChange('chk-follow', (e) => {
    setFollowCamera(e.target.checked);
  });
  bindChange('chk-fpv', (e) => {
    setFirstPersonMode(e.target.checked);
  });
  bindChange('chk-colliders', (e) => {
    ragdoll.debugGroup.visible = e.target.checked;
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    if (e.repeat || colorModal.isOpen() || mintModal.isOpen()) return;
    if (e.code === 'KeyR') {
      resetAndDrop(0.45);
    } else if (e.code === 'KeyT') {
      standAndArm();
    } else if (e.code === 'Space') {
      e.preventDefault();
      setFirstPersonMode(!firstPersonMode);
    } else if (e.code === 'KeyS') {
      setBaseSpeed(baseTimeScale > 0.5 ? 0.35 : 1.0);
    } else if (e.code === 'KeyG') {
      if (ragdoll.state !== 'ragdoll') ragdoll.goRagdoll(0);
      else ragdoll.standUp(STAND_POS, standYaw);
    } else if (e.code === 'KeyU') {
      if (ragdoll.state === 'ragdoll') ragdoll.beginStandUp();
    } else if (e.code === 'KeyC') {
      clearFloorAndSessionStats();
    } else if (e.code === 'KeyF') {
      setFollowCamera(!followCamera);
    }
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // =========================================================================
  // 240Hz FIXED-TIMESTEP PHYSICS & RENDER LOOP
  // =========================================================================
  let lastTime = performance.now();
  let accumulator = 0;
  let lastUiUpdate = 0;
  let smoothFps = 60;
  const com = new THREE.Vector3();
  const ballPos = new THREE.Vector3();
  const smoothCamTarget = DEFAULT_CAM_TARGET.clone();
  const prevCamTarget = DEFAULT_CAM_TARGET.clone();
  const desiredCamTarget = DEFAULT_CAM_TARGET.clone();
  const camDelta = new THREE.Vector3();
  const grabAnchorWorld = new THREE.Vector3();
  const grabQuat = new THREE.Quaternion();

  function applyGrabSpring(dt) {
    if (!grabState.active || !grabState.partName) return;
    const part = ragdoll.parts[grabState.partName];
    if (!part) return;
    const body = part.body;
    const t = body.translation();
    const r = body.rotation();
    const lv = body.linvel();
    const av = body.angvel();

    grabQuat.set(r.x, r.y, r.z, r.w);
    const armOffset = grabState.localAnchor.clone().applyQuaternion(grabQuat);
    grabAnchorWorld.set(t.x + armOffset.x, t.y + armOffset.y, t.z + armOffset.z);

    // Point velocity = v_com + w x r
    const ptVel = new THREE.Vector3(av.x, av.y, av.z).cross(armOffset).add(new THREE.Vector3(lv.x, lv.y, lv.z));
    const err = dragTargetWorld.clone().sub(grabAnchorWorld);

    const kp = 380.0;
    const kd = 28.0;
    const force = err.multiplyScalar(kp).addScaledVector(ptVel, -kd);
    const maxForce = 2400;
    if (force.length() > maxForce) force.setLength(maxForce);

    body.applyImpulseAtPoint(
      { x: force.x * dt, y: force.y * dt, z: force.z * dt },
      { x: grabAnchorWorld.x, y: grabAnchorWorld.y, z: grabAnchorWorld.z },
      true
    );
  }

  function animate(now) {
    requestAnimationFrame(animate);

    const rawDt = Math.min((now - lastTime) / 1000, 0.05);
    lastTime = now;
    if (sessionStarted && !colorModal.isOpen() && !mintModal.isOpen()) {
      paintingDurationSec += rawDt;
    }
    if (rawDt > 0.0005) {
      const instFps = 1.0 / rawDt;
      smoothFps += (instFps - smoothFps) * (1.0 - Math.exp(-4.0 * rawDt));
    }

    // Auto-release countdown (waits if pendulum is still winching back up)
    if (autoReleaseTimer > 0 && pendulum.state === 'held') {
      autoReleaseTimer -= rawDt;
      if (autoReleaseTimer <= 0) {
        autoReleaseTimer = -1;
        pendulum.release();
      }
    }

    // Brief pickup beat at the paint table before running to the impact mark
    if (grabDelayTimer > 0 && pendingGrabPot) {
      grabDelayTimer -= rawDt * currentTimeScale;
      if (grabDelayTimer <= 0) {
        const pot = pendingGrabPot;
        pendingGrabPot = null;
        grabDelayTimer = -1;
        if (ragdoll.state === 'standing') {
          paintSystem.grabPot(pot);
          const faceBallYaw = pendulum.getFacingYawForMan ? pendulum.getFacingYawForMan() : standYaw;
          ragdoll.walkToPoint(STAND_POS, faceBallYaw, {
            preferRun: true,
            label: `CARRYING ${pot.colorSpec.label} PAINT`,
            onArrived: () => {
              if (!pendulum.poweredMode && pendulum.state === 'held' && autoReleaseTimer <= 0) {
                autoReleaseTimer = 0.45;
              }
            },
          });
        }
      }
    }

    // Smooth cinematic slow-motion envelope (2x duration + silky ease-in / ease-out transitions)
    let targetScale = baseTimeScale;
    if (impactSloMoTimer > 0) {
      impactSloMoTimer = Math.max(0, impactSloMoTimer - rawDt);
      const slomoMin = Math.min(baseTimeScale, 0.25);
      if (impactSloMoTimer < IMPACT_SLOMO_RAMPOUT) {
        // Quintic smoothstep ramp from slow-mo back to normal speed
        const u = 1.0 - impactSloMoTimer / IMPACT_SLOMO_RAMPOUT;
        const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
        targetScale = THREE.MathUtils.lerp(slomoMin, baseTimeScale, s);
      } else {
        targetScale = slomoMin;
      }
    }

    // Smooth asymmetric exponential damper for both auto-impact & manual slow-mo toggles
    const smoothRate = targetScale < currentTimeScale ? 12.0 : 3.2;
    currentTimeScale += (targetScale - currentTimeScale) * (1.0 - Math.exp(-smoothRate * rawDt));
    const activeScale = currentTimeScale;

    accumulator += rawDt * activeScale;

    let steps = 0;
    while (accumulator >= FIXED_DT && steps < 5) {
      ragdoll.capturePreviousPose();
      pendulum.capturePreviousPose();

      pendulum.preStep(FIXED_DT);
      pendulum.getBallPosition(ballPos, 1.0);
      ragdoll.preStep(FIXED_DT, sessionStarted ? ballPos : null);
      applyGrabSpring(FIXED_DT);

      world.step(eventQueue);

      eventQueue.drainCollisionEvents((h1, h2, started) => {
        if (!started) return;

        const isRag1 = ragdoll.colliderToPart.has(h1);
        const isRag2 = ragdoll.colliderToPart.has(h2);
        if (!isRag1 && !isRag2) return;

        const isPend1 = pendulum.colliderHandles.has(h1);
        const isPend2 = pendulum.colliderHandles.has(h2);
        const isPendHit = isPend1 || isPend2;
        const isWallHit = arena.warehouseWallHandles && (arena.warehouseWallHandles.has(h1) || arena.warehouseWallHandles.has(h2));
        const isExternal = !(isRag1 && isRag2);

        let contactPt = null;
        let contactNorm = null;
        let relSpeed = 0;
        let hasSolverContact = false;

        const c1 = world.getCollider(h1);
        const c2 = world.getCollider(h2);
        if (c1 && c2) {
          const b1 = c1.parent();
          const b2 = c2.parent();
          const v1 = b1 ? b1.linvel() : { x: 0, y: 0, z: 0 };
          const v2 = b2 ? b2.linvel() : { x: 0, y: 0, z: 0 };
          const rvx = v1.x - v2.x, rvy = v1.y - v2.y, rvz = v1.z - v2.z;
          relSpeed = Math.hypot(rvx, rvy, rvz);

          world.contactPair(c1, c2, (manifold, flipped) => {
            if (manifold.numSolverContacts() > 0) {
              hasSolverContact = true;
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

        // Ignore predictive broadphase/CCD pre-contact events before actual physical surface touch
        if (isPendHit && !hasSolverContact) return;

        if (isPendHit && pendulum.body) {
          const pv = pendulum.body.linvel();
          const pm = Math.hypot(pv.x, pv.y, pv.z);
          if (pm > 0.25) {
            lastStrikeDir.set(pv.x / pm, pv.y / pm, pv.z / pm);
          }
        } else if (contactNorm) {
          lastStrikeDir.set(contactNorm.x, contactNorm.y, contactNorm.z).normalize();
        }

        const isNoTripHit =
          paintSystem.tableColliderHandles.has(h1) ||
          paintSystem.tableColliderHandles.has(h2) ||
          paintSystem.canColliderHandles.has(h1) ||
          paintSystem.canColliderHandles.has(h2);

        if (isRag1) ragdoll.onColliderImpact(h1, contactPt, contactNorm, relSpeed, isExternal, isPendHit, isNoTripHit);
        if (isRag2) ragdoll.onColliderImpact(h2, contactPt, contactNorm, relSpeed, isExternal, isPendHit, isNoTripHit);

        if (isPendHit && relSpeed > 1.8) {
          pendulum.onStruckRagdoll(56.0);
        }
        if (isPendHit && directorMoveTracker && relSpeed > 1.8) {
          directorMoveTracker.peakSpeed = Math.max(directorMoveTracker.peakSpeed, relSpeed);
          if (!directorMoveTracker.impacted) {
            directorMoveTracker.impacted = true;
            directorMoveTracker.impactTime = now;
          }
        }

        if (isPendHit && relSpeed > 2.2) {
          const intensity = THREE.MathUtils.clamp((relSpeed - 2.0) / 8.0, 0.25, 1.0);
          cameraShake = Math.max(cameraShake, intensity * 0.22);
          const pt = contactPt || ragdoll.getCenterOfMass();
          spawnImpactBurst(pt, contactNorm, intensity);
        } else if (isWallHit && relSpeed > 3.0) {
          const intensity = THREE.MathUtils.clamp((relSpeed - 2.5) / 9.0, 0.20, 1.0);
          cameraShake = Math.max(cameraShake, intensity * 0.14);
          const pt = contactPt || ragdoll.getCenterOfMass();
          spawnImpactBurst(pt, contactNorm, intensity * 0.75);
        }
      });

      ragdoll.postStep(FIXED_DT);
      accumulator -= FIXED_DT;
      steps++;
    }

    const interpAlpha = THREE.MathUtils.clamp(accumulator / FIXED_DT, 0.0, 1.0);
    pendulum.syncToVisuals(interpAlpha);
    if (ragdoll.softBody) {
      pendulum.getBallPosition(ballPos, interpAlpha);
      ragdoll.softBody.setPendulumCollider(ballPos, pendulum.ballRadius);
    }
    ragdoll.syncToVisuals(interpAlpha);
    paintSystem.update(rawDt * activeScale, now, smoothFps, interpAlpha);

    if (directorMoveTracker) {
      const elapsed = (now - directorMoveTracker.startTime) * 0.001;
      const sinceHit = directorMoveTracker.impacted ? (now - directorMoveTracker.impactTime) * 0.001 : 0;
      if (
        (directorMoveTracker.impacted && sinceHit >= 2.8) ||
        (!paintSystem.heldPot && elapsed >= 28.0) ||
        elapsed >= 45.0
      ) {
        ragdoll.getCenterOfMass(com, interpAlpha);
        const launchDist = Math.hypot(com.x, com.z);
        const done = directorMoveTracker.onComplete;
        const spd = directorMoveTracker.peakSpeed;
        directorMoveTracker = null;
        done({ impactSpeed: spd, launchDist });
      }
    }

    // Update grab tether line visual
    if (grabState.active && grabState.partName) {
      const part = ragdoll.parts[grabState.partName];
      ragdoll._getPartInterpolatedPose(part, interpAlpha, com, grabQuat);
      const worldAnchor = grabState.localAnchor.clone().applyQuaternion(grabQuat).add(com);
      const posArr = tetherGeo.attributes.position.array;
      posArr[0] = worldAnchor.x; posArr[1] = worldAnchor.y; posArr[2] = worldAnchor.z;
      posArr[3] = dragTargetWorld.x; posArr[4] = dragTargetWorld.y; posArr[5] = dragTargetWorld.z;
      tetherGeo.attributes.position.needsUpdate = true;
      tetherLine.visible = true;
    }

    // Camera update: Gimbal-Stabilized Smooth First-Person View (Space) OR full user OrbitControls
    ragdoll.getCenterOfMass(com, interpAlpha);
    if (arena.isGalleryFocused?.()) {
      arena.updateGalleryCamera(rawDt);
    } else if (firstPersonMode) {
      // Use pelvis/chest heading (horizon-level, zero head wobble/roll/bobbing!)
      ragdoll._getPartInterpolatedPose(ragdoll.parts.chest, interpAlpha, _fpvPos, _fpvQuat);
      const isUpright = ragdoll.state === 'standing' || ragdoll.state === 'balancing' || ragdoll.state === 'walking-back' || ragdoll.state === 'picking-up';
      let targetYaw;
      if (ragdoll.state === 'walking-back') {
        targetYaw = ragdoll._walkYaw;
      } else {
        _fpvFwd.set(0, 0, 1).applyQuaternion(_fpvQuat);
        const horizLen = Math.hypot(_fpvFwd.x, _fpvFwd.z);
        targetYaw = horizLen > 0.15 ? Math.atan2(_fpvFwd.x, _fpvFwd.z) : _fpvSmoothYaw;
      }

      // Steady horizon eye height while upright (no stride bob), smoothly follows height during launch/stand-up
      const headT = ragdoll.parts.head.body.translation();
      const targetEyeY = isUpright ? 1.56 : Math.max(0.42, headT.y + 0.16);
      const fwdX = Math.sin(_fpvInit ? _fpvSmoothYaw : targetYaw);
      const fwdZ = Math.cos(_fpvInit ? _fpvSmoothYaw : targetYaw);
      const targetX = _fpvPos.x + fwdX * 0.24;
      const targetZ = _fpvPos.z + fwdZ * 0.24;

      if (!_fpvInit) {
        _fpvSmoothYaw = targetYaw;
        _fpvSmoothPos.set(targetX, targetEyeY, targetZ);
        _fpvInit = true;
      } else {
        // Shortest-arc damped gimbal yaw (silky smooth, zero head jitter)
        let dYaw = targetYaw - _fpvSmoothYaw;
        while (dYaw > Math.PI) dYaw -= Math.PI * 2;
        while (dYaw < -Math.PI) dYaw += Math.PI * 2;
        const yawAlpha = 1.0 - Math.exp(-3.8 * rawDt);
        _fpvSmoothYaw += dYaw * yawAlpha;

        const posAlphaXZ = 1.0 - Math.exp(-8.5 * rawDt);
        const posAlphaY = 1.0 - Math.exp(-4.5 * rawDt);
        _fpvSmoothPos.x += (targetX - _fpvSmoothPos.x) * posAlphaXZ;
        _fpvSmoothPos.y += (targetEyeY - _fpvSmoothPos.y) * posAlphaY;
        _fpvSmoothPos.z += (targetZ - _fpvSmoothPos.z) * posAlphaXZ;
      }

      camera.position.copy(_fpvSmoothPos);
      // Camera looks along -Z, while yaw = 0 faces +Z -> add PI to yaw; keep roll = 0, gentle level pitch
      _fpvEuler.set(-0.07, _fpvSmoothYaw + Math.PI, 0, 'YXZ');
      camera.quaternion.setFromEuler(_fpvEuler);
    } else if (introCamMode === 'focus-man') {
      // First-load color selection: frame the man up close in his idle animation with gentle studio drift
      const drift = Math.sin(now * 0.00045) * 0.28;
      camera.position.set(INTRO_CAM_POS.x + drift, INTRO_CAM_POS.y, INTRO_CAM_POS.z);
      controls.target.set(com.x, Math.max(0.95, com.y + 0.14), com.z);
      camera.lookAt(controls.target);
    } else if (introCamMode === 'transitioning') {
      // Smooth C2 quintic pull-back from close-up idle focus -> default overhead gallery angle, fading out intro blur!
      introTransElapsed += rawDt;
      const u = THREE.MathUtils.clamp(introTransElapsed / INTRO_TRANS_DURATION, 0, 1);
      const s = u * u * u * (u * (u * 6.0 - 15.0) + 10.0);
      camera.position.lerpVectors(introTransStartPos, DEFAULT_CAM_POS, s);
      controls.target.lerpVectors(introTransStartTarget, DEFAULT_CAM_TARGET, s);
      camera.lookAt(controls.target);
      const blurPx = (1.0 - s) * INTRO_BLUR_PX;
      renderer.domElement.style.filter = blurPx > 0.05 ? `blur(${blurPx.toFixed(2)}px)` : '';
      if (u >= 1.0) {
        introCamMode = 'done';
        renderer.domElement.style.filter = '';
        smoothCamTarget.copy(DEFAULT_CAM_TARGET);
        controls.update();
      }
    } else {
      if (Math.abs(followHeightShiftPending) > 0.002) {
        const shiftStep = followHeightShiftPending * (1.0 - Math.exp(-6.5 * rawDt));
        camera.position.y = Math.max(0.6, camera.position.y + shiftStep);
        followHeightShiftPending -= shiftStep;
      } else {
        followHeightShiftPending = 0;
      }
      if (followCamera && !grabState.active) {
        const nearOriginStanding = ragdoll.state === 'standing' && Math.hypot(com.x, com.z) < 0.8;
        if (nearOriginStanding) {
          desiredCamTarget.copy(DEFAULT_CAM_TARGET);
        } else {
          desiredCamTarget.set(com.x, Math.max(0.85, com.y + 0.30), com.z);
        }
        prevCamTarget.copy(controls.target);
        const lerpFactor = 1.0 - Math.exp(-5.0 * rawDt);
        smoothCamTarget.lerp(desiredCamTarget, lerpFactor);
        camDelta.copy(smoothCamTarget).sub(prevCamTarget);
        controls.target.copy(smoothCamTarget);
        camera.position.add(camDelta);
      }
      controls.update();
    }

    // Update soft volumetric impact dust puffs & feathered air-shock ring (billboarded to current camera!)
    const fxDt = rawDt * activeScale;
    if (shockRingLife > 0) {
      shockRingLife = Math.max(0, shockRingLife - fxDt * 4.2);
      const u = 1.0 - shockRingLife;
      const easeOut = 1.0 - (1.0 - u) * (1.0 - u) * (1.0 - u);
      shockRingMesh.scale.setScalar(0.22 + easeOut * (1.15 + shockRingIntensity * 0.65));
      shockRingMat.opacity = shockRingLife * shockRingLife * 0.36 * shockRingIntensity;
      if (shockRingLife <= 0.001) shockRingMesh.visible = false;
    }
    if (dustLife > 0) {
      dustLife = Math.max(0, dustLife - fxDt * 1.55);
      const drag = Math.exp(-3.4 * fxDt);
      const age = 1.0 - dustLife;
      for (let i = 0; i < IMPACT_PUFFS; i++) {
        const p = puffs[i];
        p.vel.y -= 1.4 * fxDt; // Light buoyant dust settles softly rather than dropping like stones
        p.vel.multiplyScalar(drag);
        p.pos.addScaledVector(p.vel, fxDt);
        if (p.pos.y < 0.06) p.pos.y = 0.06;
        p.rot += p.rotVel * fxDt;

        const sz = p.baseSize + age * p.growRate;
        _impSpinQ.setFromAxisAngle(_impZ, p.rot);
        _impQ.copy(camera.quaternion).multiply(_impSpinQ);
        _impScale.set(sz, sz, 1);
        _impMat4.compose(p.pos, _impQ, _impScale);
        puffMesh.setMatrixAt(i, _impMat4);
      }
      puffMesh.instanceMatrix.needsUpdate = true;
      // Smooth bell-shaped ease-out fade so puffs expand softly into studio air
      puffMat.opacity = dustLife * dustLife * 0.34 * shockRingIntensity;
      if (dustLife <= 0.001) puffMesh.count = 0;
    }

    if (arena.updateWarehouseOcclusion) {
      const ch = ragdoll?.parts?.chest?.body?.translation?.();
      const occFocus = ch ? _occFocus.set(ch.x, ch.y, ch.z) : _occFocus.set(0, 1.0, 0);
      arena.updateWarehouseOcclusion(camera.position, occFocus);
    }

    // Subtle decaying impact camera shake (disabled in First-Person View or Gallery Inspection for smooth gimbal feel)
    if (cameraShake > 0.001 && !firstPersonMode && !arena.isGalleryFocused?.()) {
      const sx = (Math.random() - 0.5) * cameraShake;
      const sy = (Math.random() - 0.5) * cameraShake;
      camera.position.x += sx;
      camera.position.y += sy;
      warehouseDof.render(scene, camera, arena);
      camera.position.x -= sx;
      camera.position.y -= sy;
      cameraShake *= Math.exp(-10.0 * rawDt);
    } else {
      warehouseDof.render(scene, camera, arena);
    }

    // Update lightweight HUD telemetry at ~15 Hz
    if (now - lastUiUpdate > 65) {
      lastUiUpdate = now;
      const tel = ragdoll.getTelemetry();
      const isRag = tel.state === 'ragdoll';
      const isRec = tel.state === 'blending' || tel.state === 'getting-up' || tel.state === 'walking-back';
      stateDotEl.classList.toggle('ragdoll', isRag);
      stateDotEl.classList.toggle('recovering', isRec);
      stateBadgeEl.classList.toggle('ragdoll', isRag);
      stateBadgeEl.classList.toggle('recovering', isRec);
      stateBadgeEl.textContent = tel.label;
      metricImpactEl.textContent = `${tel.impactSpeed.toFixed(1)} m/s`;
      metricDistEl.textContent = `${tel.distance.toFixed(1)} m`;
      metricSpeedEl.textContent = `${activeScale.toFixed(2)}x`;
      if (metricFpsEl) metricFpsEl.textContent = `${Math.round(smoothFps)}`;
    }
  }

  requestAnimationFrame(animate);
}

init().catch((err) => {
  console.error(err);
  if (loaderStatusEl) {
    loaderStatusEl.textContent = `Error: ${err.message}`;
    loaderStatusEl.classList.remove('hidden');
  }
});

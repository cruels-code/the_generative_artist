import * as THREE from 'three';

const GALLERY_CONTRACT = 'KT1RHHzvBHxx8osNnCEhGa4B1MUnbD9X2ZEs';
const TZKT_API = 'https://api.shadownet.tzkt.io/v1/tokens';
const IPFS_GATEWAYS = [
  'https://gateway.pinata.cloud/ipfs/',
  'https://ipfs.io/ipfs/',
  'https://dweb.link/ipfs/',
];
const IS_MOBILE =
  typeof navigator !== 'undefined' &&
  (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.maxTouchPoints > 1 && Math.min(window.innerWidth, window.innerHeight) < 900));
const ART_TEX_SIZE = IS_MOBILE ? 256 : 512; // Compact cover texture (~0.3 MB mobile / ~1.3 MB desktop VRAM per unique artwork)

function ipfsToUrls(uri) {
  if (!uri || typeof uri !== 'string') return [];
  if (uri.startsWith('ipfs://')) {
    const cidPath = uri.slice(7).replace(/^\/+/, '');
    return IPFS_GATEWAYS.map((gw) => `${gw}${cidPath}`);
  }
  return [uri];
}

async function fetchCoverBitmap(uri) {
  const urls = ipfsToUrls(uri);
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) continue;
      const blob = await res.blob();
      if (typeof createImageBitmap === 'function') {
        return await createImageBitmap(blob);
      }
      return await new Promise((resolve, reject) => {
        const objUrl = URL.createObjectURL(blob);
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          URL.revokeObjectURL(objUrl);
          resolve(img);
        };
        img.onerror = (err) => {
          URL.revokeObjectURL(objUrl);
          reject(err);
        };
        img.src = objUrl;
      });
    } catch {
      // Try next gateway
    }
  }
  return null;
}

function createCompactCoverTexture(imgSource) {
  const canvas = document.createElement('canvas');
  canvas.width = ART_TEX_SIZE;
  canvas.height = ART_TEX_SIZE;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#faf8f4';
  ctx.fillRect(0, 0, ART_TEX_SIZE, ART_TEX_SIZE);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(imgSource, 0, 0, ART_TEX_SIZE, ART_TEX_SIZE);
  if (typeof imgSource.close === 'function') {
    try { imgSource.close(); } catch { /* ignore */ }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

function ensureGalleryFocusUI() {
  if (!document.getElementById('warehouse-gallery-focus-styles')) {
    const style = document.createElement('style');
    style.id = 'warehouse-gallery-focus-styles';
    style.textContent = `
      #gallery-focus-bar {
        position: fixed;
        left: 50%;
        bottom: 28px;
        transform: translate(-50%, 14px);
        z-index: 60;
        background: rgba(250, 248, 244, 0.94);
        backdrop-filter: blur(12px);
        -webkit-backdrop-filter: blur(12px);
        border: 1px solid rgba(28, 28, 30, 0.14);
        border-radius: 999px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.22);
        padding: 8px 10px 8px 18px;
        display: flex;
        align-items: center;
        gap: 10px;
        opacity: 0;
        pointer-events: none;
        transition: opacity 260ms ease, transform 260ms ease;
        font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
      }
      #gallery-focus-bar.visible {
        opacity: 1;
        pointer-events: auto;
        transform: translate(-50%, 0);
      }
      #gallery-focus-bar .gallery-focus-title {
        font-size: 13px;
        font-weight: 600;
        color: #1c1c1e;
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        margin-right: 4px;
      }
      #gallery-focus-bar .gallery-focus-btn {
        border-radius: 999px;
        padding: 8px 16px;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        border: 1px solid rgba(28, 28, 30, 0.18);
        transition: background 140ms ease, transform 120ms ease;
      }
      #gallery-focus-bar .gallery-focus-btn:active {
        transform: scale(0.97);
      }
      #gallery-focus-bar .gallery-focus-btn-back {
        background: #ffffff;
        color: #1c1c1e;
      }
      #gallery-focus-bar .gallery-focus-btn-back:hover {
        background: #f0ede6;
      }
      #gallery-focus-bar .gallery-focus-btn-objkt {
        background: #1c1c1e;
        color: #faf8f4;
        border-color: #1c1c1e;
      }
      #gallery-focus-bar .gallery-focus-btn-objkt:hover {
        background: #323338;
      }
    `;
    document.head.appendChild(style);
  }

  let bar = document.getElementById('gallery-focus-bar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'gallery-focus-bar';
    bar.setAttribute('aria-hidden', 'true');
    bar.innerHTML = `
      <span class="gallery-focus-title"></span>
      <button type="button" class="gallery-focus-btn gallery-focus-btn-back">Back</button>
      <button type="button" class="gallery-focus-btn gallery-focus-btn-objkt">Objkt</button>
    `;
    document.body.appendChild(bar);
  }

  return {
    bar,
    titleEl: bar.querySelector('.gallery-focus-title'),
    backBtn: bar.querySelector('.gallery-focus-btn-back'),
    objktBtn: bar.querySelector('.gallery-focus-btn-objkt'),
  };
}

/**
 * Mounts architectural white gallery display boards in the center of all 22 warehouse
 * wall bays (11 left + 11 right) and populates them center-outward with live cover
 * artwork minted on Shadownet collection KT1RHHzvBHxx8osNnCEhGa4B1MUnbD9X2ZEs.
 */
export function buildWarehouseGallery(warehouseRoot, { warehouseScale, applyOcclusionShader } = {}) {
  const scale = warehouseScale || 0.017;
  const galleryGroup = new THREE.Group();
  warehouseRoot.add(galleryGroup);

  const halfW = 800 * scale;
  const wallXOffset = halfW - 0.30; // Clears the 0.245m inner steel wall rails cleanly with zero clipping
  const boardY = 2.25;              // Centered cleanly beneath clerestory windows
  const rawCenterZ = -2309.5;

  // Order the 11 bays along Z center-outward (k = 5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10)
  const bayIndices = [5, 4, 6, 3, 7, 2, 8, 1, 9, 0, 10];
  const slots = [];
  for (let b = 0; b < bayIndices.length; b++) {
    const k = bayIndices[b];
    const rawBayZ = -200 - k * 420;
    const bz = (rawBayZ - rawCenterZ) * scale;
    for (const side of [-1, 1]) {
      slots.push({
        x: side * wallXOffset,
        y: boardY,
        z: bz,
        rotY: side < 0 ? Math.PI * 0.5 : -Math.PI * 0.5,
        inwardSign: -side, // Face normal into the warehouse floor (+X on left wall, -X on right wall)
      });
    }
  }

  const boardW = 4.30;
  const boardH = 3.45;
  const boardD = 0.06;
  const frameW = 2.94;
  const frameH = 2.94;
  const frameD = 0.025;
  const artSize = 2.86;

  const boardGeo = new THREE.BoxGeometry(boardW, boardH, boardD);
  const boardMat = new THREE.MeshStandardMaterial({
    color: 0xfbfaf7,
    roughness: 0.84,
    metalness: 0.0,
  });
  if (applyOcclusionShader) applyOcclusionShader(boardMat);

  const frameGeo = new THREE.BoxGeometry(frameW, frameH, frameD);
  const frameMat = new THREE.MeshStandardMaterial({
    color: 0x22252b,
    roughness: 0.58,
    metalness: 0.25,
  });
  if (applyOcclusionShader) applyOcclusionShader(frameMat);

  const boardInst = new THREE.InstancedMesh(boardGeo, boardMat, slots.length);
  boardInst.castShadow = false;
  boardInst.receiveShadow = true;

  const frameInst = new THREE.InstancedMesh(frameGeo, frameMat, slots.length);
  frameInst.castShadow = false;
  frameInst.receiveShadow = true;

  const artGeo = new THREE.PlaneGeometry(artSize, artSize);
  const blankCanvasMat = new THREE.MeshPhysicalMaterial({
    color: 0xebe6dc,
    roughness: 1.0,
    metalness: 0.0,
    specularIntensity: 0.0,
    envMapIntensity: 0.0,
  });
  if (applyOcclusionShader) applyOcclusionShader(blankCanvasMat);
  const artMeshes = [];

  const m4 = new THREE.Matrix4();
  const qRot = new THREE.Quaternion();
  const vPos = new THREE.Vector3();
  const vScale = new THREE.Vector3(1, 1, 1);
  const yAxis = new THREE.Vector3(0, 1, 0);

  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    qRot.setFromAxisAngle(yAxis, s.rotY);

    vPos.set(s.x, s.y, s.z);
    m4.compose(vPos, qRot, vScale);
    boardInst.setMatrixAt(i, m4);

    vPos.set(s.x + s.inwardSign * (boardD * 0.5 + frameD * 0.5 - 0.002), s.y, s.z);
    m4.compose(vPos, qRot, vScale);
    frameInst.setMatrixAt(i, m4);

    const artMesh = new THREE.Mesh(artGeo, blankCanvasMat);
    artMesh.position.set(s.x + s.inwardSign * 0.054, s.y, s.z);
    artMesh.rotation.y = s.rotY;
    artMesh.visible = true;
    artMesh.receiveShadow = true;
    artMesh.userData = { objktUrl: null, title: '', inwardX: s.inwardSign };
    galleryGroup.add(artMesh);
    artMeshes.push(artMesh);
  }

  boardInst.instanceMatrix.needsUpdate = true;
  frameInst.instanceMatrix.needsUpdate = true;
  galleryGroup.add(boardInst);
  galleryGroup.add(frameInst);

  const loadedTokenMaterials = new Map(); // uri -> MeshStandardMaterial
  let loadingPromise = null;

  async function loadGalleryArtworks() {
    if (loadingPromise) return loadingPromise;
    loadingPromise = (async () => {
      try {
        const res = await fetch(`${TZKT_API}?contract=${GALLERY_CONTRACT}&limit=${slots.length}&sort.desc=tokenId`);
        if (!res.ok) return;
        const tokens = await res.json();
        if (!Array.isArray(tokens) || tokens.length === 0) return;

        const seenIds = new Set();
        const uniqueTokens = [];
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          const m = tok && tok.metadata;
          if (!m || tok.tokenId == null) continue;
          if (typeof m.displayUri !== 'string' && typeof m.thumbnailUri !== 'string') continue;
          const idKey = String(tok.tokenId);
          if (seenIds.has(idKey)) continue;
          seenIds.add(idKey);
          uniqueTokens.push(tok);
        }
        if (uniqueTokens.length === 0) return;

        // Fetch and downsample each unique cover image once (~1.3 MB VRAM each)
        const entries = new Array(uniqueTokens.length).fill(null);
        await Promise.all(
          uniqueTokens.map(async (tok, idx) => {
            const uri = tok.metadata.displayUri || tok.metadata.thumbnailUri;
            let mat = loadedTokenMaterials.get(uri) || null;
            if (!mat) {
              let bmp = await fetchCoverBitmap(uri);
              if (!bmp && tok.metadata.thumbnailUri && tok.metadata.thumbnailUri !== uri) {
                bmp = await fetchCoverBitmap(tok.metadata.thumbnailUri);
              }
              if (!bmp) return;

              const tex = createCompactCoverTexture(bmp);
              mat = new THREE.MeshPhysicalMaterial({
                color: 0xffffff,
                map: tex,
                emissiveMap: tex,
                emissive: new THREE.Color(0xffffff),
                emissiveIntensity: 0.16,
                roughness: 1.0,
                metalness: 0.0,
                specularIntensity: 0.0,
                envMapIntensity: 0.0,
              });
              if (applyOcclusionShader) applyOcclusionShader(mat);
              loadedTokenMaterials.set(uri, mat);
            }
            entries[idx] = {
              mat,
              objktUrl: `https://shadownet.objkt.com/tokens/${GALLERY_CONTRACT}/${tok.tokenId}`,
              title: tok.metadata.name || `Edition #${tok.tokenId}`,
            };
          })
        );

        const readyEntries = entries.filter(Boolean);
        // Assign each unique artwork at most once; show blank framed canvas on remaining boards
        for (let i = 0; i < artMeshes.length; i++) {
          const mesh = artMeshes[i];
          if (i < readyEntries.length) {
            const entry = readyEntries[i];
            mesh.material = entry.mat;
            mesh.userData.objktUrl = entry.objktUrl;
            mesh.userData.title = entry.title;
          } else {
            mesh.material = blankCanvasMat;
            mesh.userData.objktUrl = null;
            mesh.userData.title = '';
          }
        }
      } catch (err) {
        console.warn('[warehouseGallery] Failed to load collection artworks:', err);
      } finally {
        loadingPromise = null;
      }
    })();
    return loadingPromise;
  }

  loadGalleryArtworks();

  const onRefresh = () => {
    setTimeout(() => loadGalleryArtworks(), 3500);
  };
  window.addEventListener('gallery-refresh', onRefresh);

  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  const populatedMeshes = [];

  function isOverlayOpen() {
    const colorModal = document.getElementById('color-setup-modal');
    if (colorModal && !colorModal.classList.contains('hidden')) return true;
    const mintModal = document.getElementById('mint-modal');
    if (mintModal && !mintModal.classList.contains('hidden')) return true;
    return false;
  }

  function pickArtwork(camera, domElement, clientX, clientY) {
    if (!camera || !domElement || isOverlayOpen()) return null;
    populatedMeshes.length = 0;
    for (let i = 0; i < artMeshes.length; i++) {
      if (artMeshes[i].userData.objktUrl) populatedMeshes.push(artMeshes[i]);
    }
    if (populatedMeshes.length === 0) return null;

    const rect = domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    pointerNdc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((clientY - rect.top) / rect.height) * 2 + 1;

    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObjects(populatedMeshes, false);
    for (let i = 0; i < hits.length; i++) {
      const hit = hits[i];
      if (hit.object.userData.objktUrl && raycaster.ray.direction.x * hit.object.userData.inwardX < -0.05) {
        return hit;
      }
    }
    return null;
  }

  let activeCamera = null;
  let activeControls = null;
  let focusState = 'idle'; // 'idle' | 'focusing' | 'focused' | 'returning'
  let focusElapsed = 0;
  let focusDuration = 0.95;
  let focusBlend = 0;
  let focusBlendStart = 0;
  let activeObjktUrl = null;
  let activeMesh = null;

  const savedCamPos = new THREE.Vector3();
  const savedLook = new THREE.Vector3();
  let savedFov = 44;
  let savedControlsEnabled = true;

  const transStartPos = new THREE.Vector3();
  const transStartLook = new THREE.Vector3();
  let transStartFov = 44;
  const transEndPos = new THREE.Vector3();
  const transEndLook = new THREE.Vector3();
  let transEndFov = 44;
  const curLook = new THREE.Vector3();
  const tmpFwd = new THREE.Vector3();
  const activeFocusTarget = new THREE.Vector3();

  const ui = ensureGalleryFocusUI();
  const smooth5 = (u) => u * u * u * (u * (u * 6 - 15) + 10);

  function getCurrentLookPoint(cam, controls, outVec) {
    if (focusState !== 'idle') {
      outVec.copy(curLook);
      return outVec;
    }
    if (controls && controls.target) {
      outVec.copy(controls.target);
      return outVec;
    }
    cam.getWorldDirection(tmpFwd);
    outVec.copy(cam.position).addScaledVector(tmpFwd, 6.0);
    return outVec;
  }

  function computeHeadOnPose(mesh, cam, outPos, outLook) {
    mesh.getWorldPosition(outLook);
    const inwardX = mesh.userData.inwardX || 1;
    const targetFov = 44;
    const tanHalf = Math.tan(THREE.MathUtils.degToRad(targetFov * 0.5));
    const aspect = Math.max(0.45, cam.aspect || 1.6);
    const distV = (4.45 * 0.5) / tanHalf;
    const distH = (5.20 * 0.5) / (tanHalf * aspect);
    const dist = Math.min(11.5, Math.max(distV, distH));
    outPos.set(outLook.x + inwardX * dist, outLook.y, outLook.z);
    return targetFov;
  }

  function focusArtwork(mesh) {
    if (!activeCamera || !mesh || !mesh.userData.objktUrl) return;
    if (focusState === 'idle') {
      savedCamPos.copy(activeCamera.position);
      getCurrentLookPoint(activeCamera, activeControls, savedLook);
      savedFov = activeCamera.fov;
      savedControlsEnabled = activeControls ? activeControls.enabled : true;
    }

    transStartPos.copy(activeCamera.position);
    getCurrentLookPoint(activeCamera, activeControls, transStartLook);
    curLook.copy(transStartLook);
    transStartFov = activeCamera.fov;
    focusBlendStart = focusBlend;

    transEndFov = computeHeadOnPose(mesh, activeCamera, transEndPos, transEndLook);
    activeFocusTarget.copy(transEndLook);
    activeMesh = mesh;
    activeObjktUrl = mesh.userData.objktUrl;
    focusState = 'focusing';
    focusElapsed = 0;
    focusDuration = 0.95;

    if (activeControls) activeControls.enabled = false;

    ui.titleEl.textContent = mesh.userData.title || 'Artwork';
    ui.bar.classList.add('visible');
    ui.bar.setAttribute('aria-hidden', 'false');
  }

  function exitFocus() {
    if (!activeCamera || (focusState !== 'focusing' && focusState !== 'focused')) return;
    transStartPos.copy(activeCamera.position);
    transStartLook.copy(curLook);
    transStartFov = activeCamera.fov;
    focusBlendStart = focusBlend;

    transEndPos.copy(savedCamPos);
    transEndLook.copy(savedLook);
    transEndFov = savedFov;
    focusState = 'returning';
    focusElapsed = 0;
    focusDuration = 0.85;

    ui.bar.classList.remove('visible');
    ui.bar.setAttribute('aria-hidden', 'true');
  }

  ui.bar.addEventListener('pointerdown', (e) => e.stopPropagation());
  ui.bar.addEventListener('pointerup', (e) => e.stopPropagation());
  ui.backBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    exitFocus();
  });
  ui.objktBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (activeObjktUrl) {
      window.open(activeObjktUrl, '_blank', 'noopener,noreferrer');
    }
  });

  function updateCamera(dt) {
    if (focusState === 'idle' || !activeCamera) return false;
    const stepDt = Math.min(Math.max(dt || 0.016, 0), 0.1);

    if (focusState === 'focusing') {
      focusElapsed += stepDt;
      const u = Math.min(1, focusElapsed / focusDuration);
      const s = smooth5(u);
      activeCamera.position.lerpVectors(transStartPos, transEndPos, s);
      curLook.lerpVectors(transStartLook, transEndLook, s);
      activeCamera.lookAt(curLook);
      const nextFov = THREE.MathUtils.lerp(transStartFov, transEndFov, s);
      if (Math.abs(activeCamera.fov - nextFov) > 0.001) {
        activeCamera.fov = nextFov;
        activeCamera.updateProjectionMatrix();
      }
      focusBlend = THREE.MathUtils.lerp(focusBlendStart, 1.0, s);
      if (u >= 1) {
        focusState = 'focused';
        focusBlend = 1.0;
      }
    } else if (focusState === 'focused') {
      if (activeMesh) {
        computeHeadOnPose(activeMesh, activeCamera, transEndPos, transEndLook);
        activeCamera.position.copy(transEndPos);
        curLook.copy(transEndLook);
        activeCamera.lookAt(curLook);
      }
      focusBlend = 1.0;
    } else if (focusState === 'returning') {
      focusElapsed += stepDt;
      const u = Math.min(1, focusElapsed / focusDuration);
      const s = smooth5(u);
      activeCamera.position.lerpVectors(transStartPos, transEndPos, s);
      curLook.lerpVectors(transStartLook, transEndLook, s);
      activeCamera.lookAt(curLook);
      const nextFov = THREE.MathUtils.lerp(transStartFov, transEndFov, s);
      if (Math.abs(activeCamera.fov - nextFov) > 0.001) {
        activeCamera.fov = nextFov;
        activeCamera.updateProjectionMatrix();
      }
      focusBlend = THREE.MathUtils.lerp(focusBlendStart, 0.0, s);
      if (u >= 1) {
        focusState = 'idle';
        focusBlend = 0.0;
        activeMesh = null;
        activeObjktUrl = null;
        if (activeControls) {
          activeControls.target.copy(savedLook);
          activeControls.enabled = savedControlsEnabled;
          activeControls.update();
        }
      }
    }
    return true;
  }

  function attachInteraction(camera, domElement, controls = null) {
    if (!camera || !domElement) return () => {};
    activeCamera = camera;
    activeControls = controls || null;
    let downX = 0;
    let downY = 0;

    const onPointerMove = (e) => {
      if (e.buttons !== 0) return;
      const hit = pickArtwork(camera, domElement, e.clientX, e.clientY);
      domElement.style.cursor = hit ? 'pointer' : '';
      domElement.title = hit ? `${hit.object.userData.title} — Click to inspect` : '';
    };

    const onPointerDown = (e) => {
      if (e.button === 0) {
        downX = e.clientX;
        downY = e.clientY;
      }
    };

    const onPointerUp = (e) => {
      if (e.button !== 0) return;
      if (Math.hypot(e.clientX - downX, e.clientY - downY) >= 6) return;
      const hit = pickArtwork(camera, domElement, e.clientX, e.clientY);
      if (hit && hit.object.userData.objktUrl) {
        if (hit.object === activeMesh && (focusState === 'focusing' || focusState === 'focused')) return;
        focusArtwork(hit.object);
      }
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && !isOverlayOpen() && (focusState === 'focusing' || focusState === 'focused')) {
        e.preventDefault();
        exitFocus();
      }
    };

    domElement.addEventListener('pointermove', onPointerMove);
    domElement.addEventListener('pointerdown', onPointerDown);
    domElement.addEventListener('pointerup', onPointerUp);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      domElement.removeEventListener('pointermove', onPointerMove);
      domElement.removeEventListener('pointerdown', onPointerDown);
      domElement.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('keydown', onKeyDown);
      domElement.style.cursor = '';
      domElement.title = '';
    };
  }

  return {
    group: galleryGroup,
    refresh: loadGalleryArtworks,
    attachInteraction,
    updateCamera,
    exitFocus,
    isFocused: () => focusState !== 'idle',
    getFocusFactor: () => focusBlend,
    getFocusTarget: () => activeFocusTarget,
  };
}

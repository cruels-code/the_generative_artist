import * as THREE from 'three';

/**
 * Two-layer Selective Depth-of-Field Renderer for the Warehouse Backdrop.
 * Renders the warehouse architecture into a half-res linear HDR target, applies a
 * 13-tap separable bokeh blur (so overhead emissive strips softly bloom), blits it
 * with matching tone-mapping/colorspace, then renders the paper canvas, paint, tins,
 * pendulum, and man cleanly at full native resolution with zero blur.
 */
export function createWarehouseDofRenderer(renderer) {
  const size = new THREE.Vector2();
  renderer.getDrawingBufferSize(size);
  const initW = Math.max(256, Math.round(size.x * 0.75));
  const initH = Math.max(256, Math.round(size.y * 0.75));

  const hdrOpts = {
    type: THREE.HalfFloatType,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
  };

  const rtWh = new THREE.WebGLRenderTarget(initW, initH, {
    ...hdrOpts,
    depthBuffer: true,
  });
  const rtBlurH = new THREE.WebGLRenderTarget(initW, initH, hdrOpts);
  const rtBlurV = new THREE.WebGLRenderTarget(initW, initH, hdrOpts);

  const quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeo = new THREE.PlaneGeometry(2, 2);

  const BASE_BLUR_RADIUS = 0.55;

  const blurMat = new THREE.ShaderMaterial({
    toneMapped: false,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tInput: { value: null },
      uTexelStep: { value: new THREE.Vector2(1 / initW, 0) },
      uBlurRadius: { value: BASE_BLUR_RADIUS },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tInput;
      uniform vec2 uTexelStep;
      uniform float uBlurRadius;
      varying vec2 vUv;

      void main() {
        vec2 stepUv = uTexelStep * uBlurRadius;
        vec4 sum = vec4(0.0);
        // 13-tap smooth optical Gaussian/bokeh kernel in linear HDR
        sum += texture2D(tInput, vUv - stepUv * 6.0) * 0.022;
        sum += texture2D(tInput, vUv - stepUv * 5.0) * 0.038;
        sum += texture2D(tInput, vUv - stepUv * 4.0) * 0.058;
        sum += texture2D(tInput, vUv - stepUv * 3.0) * 0.081;
        sum += texture2D(tInput, vUv - stepUv * 2.0) * 0.103;
        sum += texture2D(tInput, vUv - stepUv * 1.0) * 0.122;
        sum += texture2D(tInput, vUv)                  * 0.152;
        sum += texture2D(tInput, vUv + stepUv * 1.0) * 0.122;
        sum += texture2D(tInput, vUv + stepUv * 2.0) * 0.103;
        sum += texture2D(tInput, vUv + stepUv * 3.0) * 0.081;
        sum += texture2D(tInput, vUv + stepUv * 4.0) * 0.058;
        sum += texture2D(tInput, vUv + stepUv * 5.0) * 0.038;
        sum += texture2D(tInput, vUv + stepUv * 6.0) * 0.022;
        gl_FragColor = sum;
      }
    `,
  });

  const blitMat = new THREE.ShaderMaterial({
    toneMapped: true,
    depthTest: false,
    depthWrite: false,
    uniforms: {
      tInput: { value: rtBlurV.texture },
    },
    vertexShader: `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: `
      uniform sampler2D tInput;
      varying vec2 vUv;
      void main() {
        gl_FragColor = texture2D(tInput, vUv);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  const quadMesh = new THREE.Mesh(quadGeo, blurMat);
  const postScene = new THREE.Scene();
  postScene.add(quadMesh);

  let curW = initW;
  let curH = initH;

  function syncTargetSize() {
    renderer.getDrawingBufferSize(size);
    const w = Math.max(256, Math.round(size.x * 0.75));
    const h = Math.max(256, Math.round(size.y * 0.75));
    if (w !== curW || h !== curH) {
      curW = w;
      curH = h;
      rtWh.setSize(w, h);
      rtBlurH.setSize(w, h);
      rtBlurV.setSize(w, h);
    }
  }

  const savedVis = [];

  function render(scene, camera, arena) {
    if (!arena || !arena.warehouseRoot) {
      renderer.render(scene, camera);
      return;
    }

    const focusFactor = arena.getGalleryFocusFactor ? arena.getGalleryFocusFactor() : 0;
    if (focusFactor >= 0.995) {
      renderer.render(scene, camera);
      return;
    }
    blurMat.uniforms.uBlurRadius.value = BASE_BLUR_RADIUS * (1.0 - focusFactor);

    syncTargetSize();

    const prevTarget = renderer.getRenderTarget();
    const prevAutoClear = renderer.autoClear;
    const prevShadowAuto = renderer.shadowMap.autoUpdate;
    const prevBg = scene.background;

    // Pass 1: Render ONLY the warehouse backdrop (+ lights) into linear HDR rtWh
    const children = scene.children;
    savedVis.length = children.length;
    for (let i = 0; i < children.length; i++) {
      const ch = children[i];
      savedVis[i] = ch.visible;
      ch.visible = ch === arena.warehouseRoot || ch === arena.lightsGroup || ch.isLight;
    }

    renderer.shadowMap.autoUpdate = false;
    renderer.autoClear = true;
    renderer.setRenderTarget(rtWh);
    renderer.render(scene, camera);

    // Restore scene children visibility
    for (let i = 0; i < children.length; i++) {
      children[i].visible = savedVis[i];
    }

    // Separable horizontal + vertical optical bokeh blur in linear HDR
    quadMesh.material = blurMat;
    blurMat.uniforms.tInput.value = rtWh.texture;
    blurMat.uniforms.uTexelStep.value.set(1 / curW, 0);
    renderer.setRenderTarget(rtBlurH);
    renderer.render(postScene, quadCam);

    blurMat.uniforms.tInput.value = rtBlurH.texture;
    blurMat.uniforms.uTexelStep.value.set(0, 1 / curH);
    renderer.setRenderTarget(rtBlurV);
    renderer.render(postScene, quadCam);

    // Pass 2: Blit blurred warehouse backdrop to screen, then render sharp studio foreground
    renderer.setRenderTarget(prevTarget);
    quadMesh.material = blitMat;
    blitMat.uniforms.tInput.value = rtBlurV.texture;
    renderer.autoClear = true;
    renderer.render(postScene, quadCam);

    renderer.clearDepth();
    const whPrevVis = arena.warehouseRoot.visible;
    arena.warehouseRoot.visible = false;
    scene.background = null;
    renderer.autoClear = false;
    renderer.shadowMap.autoUpdate = prevShadowAuto;
    renderer.render(scene, camera);

    arena.warehouseRoot.visible = whPrevVis;
    scene.background = prevBg;
    renderer.autoClear = prevAutoClear;
  }

  function dispose() {
    rtWh.dispose();
    rtBlurH.dispose();
    rtBlurV.dispose();
    quadGeo.dispose();
    blurMat.dispose();
    blitMat.dispose();
  }

  return { render, dispose };
}

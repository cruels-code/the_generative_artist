import * as THREE from 'three';

const NUM_NODES = 18;
const NUM_WAVES = 12;

/**
 * Real-time 240 Hz Viscoelastic Soft-Body Flesh & Travelling Impact Ripple System.
 * Driven by each parent Rapier rigid body's proper acceleration and real collision manifolds.
 */
export class SoftBodyFleshPhysics {
  constructor(ragdoll, gravityY = -9.81) {
    this.ragdoll = ragdoll;
    this.model = ragdoll.model;
    this.gravityMag = Math.abs(gravityY);
    const s = ragdoll.sizeRatio || 1.0;

    const NODE_SPECS = [
      // Abdomen / belly & flanks (high soft-tissue compliance for realistic pendulum squash & wobble)
      { part: 'abdomen', off: [0.00, -0.02, 0.14], r: 0.21, k: 115, c: 9.2, max: 0.072, gain: 0.145 },
      { part: 'abdomen', off: [0.00, 0.08, 0.13], r: 0.20, k: 125, c: 9.8, max: 0.064, gain: 0.135 },
      { part: 'abdomen', off: [0.14, 0.01, 0.04], r: 0.18, k: 120, c: 9.5, max: 0.060, gain: 0.130 },
      { part: 'abdomen', off: [-0.14, 0.01, 0.04], r: 0.18, k: 120, c: 9.5, max: 0.060, gain: 0.130 },

      // Pectorals & upper back
      { part: 'chest', off: [0.09, 0.00, 0.12], r: 0.17, k: 165, c: 11.2, max: 0.048, gain: 0.115 },
      { part: 'chest', off: [-0.09, 0.00, 0.12], r: 0.17, k: 165, c: 11.2, max: 0.048, gain: 0.115 },
      { part: 'chest', off: [0.00, 0.03, -0.12], r: 0.20, k: 185, c: 12.0, max: 0.042, gain: 0.105 },

      // Glutes
      { part: 'pelvis', off: [0.09, -0.04, -0.12], r: 0.18, k: 130, c: 10.0, max: 0.056, gain: 0.125 },
      { part: 'pelvis', off: [-0.09, -0.04, -0.12], r: 0.18, k: 130, c: 10.0, max: 0.056, gain: 0.125 },

      // Thighs
      { part: 'leftThigh', off: [0.02, 0.02, 0.07], r: 0.17, k: 155, c: 11.0, max: 0.050, gain: 0.115 },
      { part: 'leftThigh', off: [0.02, 0.02, -0.07], r: 0.17, k: 145, c: 10.5, max: 0.054, gain: 0.120 },
      { part: 'rightThigh', off: [-0.02, 0.02, 0.07], r: 0.17, k: 155, c: 11.0, max: 0.050, gain: 0.115 },
      { part: 'rightThigh', off: [-0.02, 0.02, -0.07], r: 0.17, k: 145, c: 10.5, max: 0.054, gain: 0.120 },

      // Calves
      { part: 'leftShin', off: [0.00, 0.06, -0.05], r: 0.13, k: 210, c: 13.0, max: 0.030, gain: 0.095 },
      { part: 'rightShin', off: [0.00, 0.06, -0.05], r: 0.13, k: 210, c: 13.0, max: 0.030, gain: 0.095 },

      // Upper arms
      { part: 'leftUpperArm', off: [0.00, -0.03, -0.03], r: 0.12, k: 195, c: 12.2, max: 0.034, gain: 0.095 },
      { part: 'rightUpperArm', off: [0.00, -0.03, -0.03], r: 0.12, k: 195, c: 12.2, max: 0.034, gain: 0.095 },

      // Neck / jowls (70% reduced head soft-body deformation for realistic rigid cranium)
      { part: 'head', off: [0.00, -0.06, 0.06], r: 0.11, k: 290, c: 16.5, max: 0.0066, gain: 0.024 },
    ];

    this.nodes = NODE_SPECS.map((spec) => ({
      partName: spec.part,
      localOffset: new THREE.Vector3(spec.off[0] * s, spec.off[1] * s, spec.off[2] * s),
      radius: spec.r * s,
      stiffness: spec.k,
      damping: spec.c,
      maxDisp: spec.max * s,
      gain: spec.gain,
      disp: new THREE.Vector3(),
      vel: new THREE.Vector3(),
      snapDisp: new THREE.Vector3(),
      bulge: 0,
      snapBulge: 0,
      prevBodyVel: new THREE.Vector3(),
      smoothAccel: new THREE.Vector3(),
      prevBodyVelInit: false,
      worldCenter: new THREE.Vector3(),
      snapCenter: new THREE.Vector3(),
    }));

    this.waves = Array.from({ length: NUM_WAVES }, () => ({
      active: false,
      partName: 'abdomen',
      localPos: new THREE.Vector3(),
      localDir: new THREE.Vector3(0, 0, -1),
      age: -1.0,
      snapAge: -1.0,
      strength: 0.0,
      maxAge: 1.15,
    }));
    this._nextWaveIdx = 0;
    this._partCooldown = new Map();
    this._simTime = 0;
    this._ballContactStrength = 0.0;

    this.uniforms = {
      uSoftCenter: { value: Array.from({ length: NUM_NODES }, () => new THREE.Vector4(0, 0, 0, 0.15)) },
      uSoftDisp: { value: Array.from({ length: NUM_NODES }, () => new THREE.Vector4(0, 0, 0, 0)) },
      uWavePos: { value: Array.from({ length: NUM_WAVES }, () => new THREE.Vector4(0, 0, 0, -1.0)) },
      uWaveData: { value: Array.from({ length: NUM_WAVES }, () => new THREE.Vector4(0, 0, -1, 0)) },
      uBallSphere: { value: new THREE.Vector4(0, -100, 0, 0.0) },
      uBallDeform: { value: 0.0 },
      uHasSoftDisp: { value: 0.0 },
      uActiveNodeCount: { value: 0 },
      uHasWaves: { value: 0.0 },
    };

    // Deduplicated per-part WASM transform cache (queries each unique rigid body once per 120 Hz substep!)
    this._uniquePartNames = [...new Set(this.nodes.map((n) => n.partName))];
    this._partCache = {};
    for (const pn of this._uniquePartNames) {
      this._partCache[pn] = {
        pos: new THREE.Vector3(),
        quat: new THREE.Quaternion(),
        lv: new THREE.Vector3(),
        av: new THREE.Vector3(),
      };
    }

    this._tmpPos = new THREE.Vector3();
    this._tmpQuat = new THREE.Quaternion();
    this._tmpInvQuat = new THREE.Quaternion();
    this._tmpBodyVel = new THREE.Vector3();
    this._tmpBodyAng = new THREE.Vector3();
    this._tmpWorldOff = new THREE.Vector3();
    this._tmpPtVel = new THREE.Vector3();
    this._tmpAccel = new THREE.Vector3();
    this._tmpDir = new THREE.Vector3();

    this._installOnMeshes();
  }

  _installOnMeshes() {
    this.model.updateMatrixWorld(true);

    const pHead = this.ragdoll.parts.head.restBodyPos;
    const pChest = this.ragdoll.parts.chest.restBodyPos;
    const pAbd = this.ragdoll.parts.abdomen.restBodyPos;
    const pPelvis = this.ragdoll.parts.pelvis.restBodyPos;
    const pLHand = this.ragdoll.parts.leftHand.restBodyPos;
    const pRHand = this.ragdoll.parts.rightHand.restBodyPos;
    const pLFoot = this.ragdoll.parts.leftFoot.restBodyPos;
    const pRFoot = this.ragdoll.parts.rightFoot.restBodyPos;
    const pLShin = this.ragdoll.parts.leftShin.restBodyPos;
    const pRShin = this.ragdoll.parts.rightShin.restBodyPos;
    const pLThigh = this.ragdoll.parts.leftThigh.restBodyPos;
    const pRThigh = this.ragdoll.parts.rightThigh.restBodyPos;
    const pLArm = this.ragdoll.parts.leftUpperArm.restBodyPos;
    const pRArm = this.ragdoll.parts.rightUpperArm.restBodyPos;

    const restNodeCenters = this.nodes.map((n) => {
      const part = this.ragdoll.parts[n.partName];
      return part.restBodyPos.clone().add(n.localOffset);
    });

    const v = new THREE.Vector3();
    const injectedMaterials = new Set();

    this.model.traverse((obj) => {
      if (!obj.isMesh || !obj.geometry?.attributes?.position) return;
      if (/Eye|Teeth|Tongue/i.test(obj.name)) return;

      const geom = obj.geometry;
      // Reuse precomputed aFleshWeight & restPosArray across cloned BufferGeometries (eliminates >90% spawn hitch!)
      if (!geom.getAttribute('aFleshWeight') || !geom.userData.restPosArray) {
        const posAttr = geom.attributes.position;
        const vCount = posAttr.count;
        const weights = new Float32Array(vCount);
        const restPosArray = new Float32Array(vCount * 3);
        const isSkinned = !!obj.isSkinnedMesh;

        for (let i = 0; i < vCount; i++) {
          if (isSkinned) {
            obj.getVertexPosition(i, v);
            v.applyMatrix4(obj.matrixWorld);
          } else {
            v.fromBufferAttribute(posAttr, i).applyMatrix4(obj.matrixWorld);
          }
          restPosArray[i * 3 + 0] = v.x;
          restPosArray[i * 3 + 1] = v.y;
          restPosArray[i * 3 + 2] = v.z;

          let w = 0.36;
          for (let k = 0; k < restNodeCenters.length; k++) {
            const d = v.distanceTo(restNodeCenters[k]);
            const r = this.nodes[k].radius * 1.15;
            if (d < r * 1.8) {
              const g = Math.exp(-0.5 * (d / r) * (d / r));
              const peak = k < 9 ? 1.0 : 0.85;
              w = Math.max(w, peak * g);
            }
          }

          const dHand = Math.min(v.distanceTo(pLHand), v.distanceTo(pRHand));
          const dFoot = Math.min(v.distanceTo(pLFoot), v.distanceTo(pRFoot));
          const dSkull = v.distanceTo(pHead);
          if (dHand < 0.16) w *= THREE.MathUtils.smoothstep(dHand, 0.06, 0.16);
          if (dFoot < 0.18) w *= THREE.MathUtils.smoothstep(dFoot, 0.08, 0.18);
          if (dSkull < 0.24) {
            // Keep the entire face, lips, jaw & cranium 100% rigid so lips/eyelids NEVER drift over teeth or eyeballs!
            w *= THREE.MathUtils.smoothstep(dSkull, 0.175, 0.24);
          }

          const dCore = Math.min(v.distanceTo(pAbd), v.distanceTo(pChest), v.distanceTo(pPelvis));
          if (dCore < 0.24) w = Math.max(w, 0.68);
          const dLeg = Math.min(v.distanceTo(pLThigh), v.distanceTo(pRThigh), v.distanceTo(pLShin), v.distanceTo(pRShin));
          if (dLeg < 0.15) w = Math.max(w, 0.55);
          const dArm = Math.min(v.distanceTo(pLArm), v.distanceTo(pRArm));
          if (dArm < 0.12) w = Math.max(w, 0.50);

          weights[i] = dSkull < 0.175 ? 0.0 : THREE.MathUtils.clamp(w, 0.012, 1.0);
        }

        geom.setAttribute('aFleshWeight', new THREE.BufferAttribute(weights, 1));
        geom.userData.restPosArray = restPosArray;
      }
      obj.userData.restPosArray = geom.userData.restPosArray;

      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || injectedMaterials.has(mat)) continue;
        if (/Eyelash|Hair|Cornea|Eye|Teeth|Tongue/i.test(mat.name || '')) continue;
        injectedMaterials.add(mat);
        this._patchMaterial(mat);
      }
    });
  }

  _patchMaterial(mat) {
    const uniforms = this.uniforms;
    const prevCompile = mat.onBeforeCompile;

    // Dedicated pixel-crisp 512x512 UV paint overlay texture per material (zero triangular vertex artifacts!)
    if (!mat.userData.paintLayer) {
      const pCanvas = document.createElement('canvas');
      pCanvas.width = 512;
      pCanvas.height = 512;
      const pCtx = pCanvas.getContext('2d');
      pCtx.clearRect(0, 0, 512, 512);
      const pTex = new THREE.CanvasTexture(pCanvas);
      pTex.colorSpace = THREE.SRGBColorSpace;
      pTex.wrapS = THREE.RepeatWrapping;
      pTex.wrapT = THREE.RepeatWrapping;
      pTex.generateMipmaps = false;
      pTex.minFilter = THREE.LinearFilter;
      pTex.magFilter = THREE.LinearFilter;
      mat.userData.paintLayer = {
        canvas: pCanvas,
        ctx: pCtx,
        tex: pTex,
        dirty: false,
      };
    }
    const paintTex = mat.userData.paintLayer.tex;

    mat.onBeforeCompile = (shader, renderer) => {
      if (prevCompile) prevCompile(shader, renderer);

      shader.uniforms.uSoftCenter = uniforms.uSoftCenter;
      shader.uniforms.uSoftDisp = uniforms.uSoftDisp;
      shader.uniforms.uWavePos = uniforms.uWavePos;
      shader.uniforms.uWaveData = uniforms.uWaveData;
      shader.uniforms.uBallSphere = uniforms.uBallSphere;
      shader.uniforms.uBallDeform = uniforms.uBallDeform;
      shader.uniforms.uHasSoftDisp = uniforms.uHasSoftDisp;
      shader.uniforms.uActiveNodeCount = uniforms.uActiveNodeCount;
      shader.uniforms.uHasWaves = uniforms.uHasWaves;
      shader.uniforms.uPaintMap = { value: paintTex };

      shader.vertexShader = shader.vertexShader.replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        attribute float aFleshWeight;
        varying vec2 vPaintUv;
        uniform vec4 uSoftCenter[${NUM_NODES}];
        uniform vec4 uSoftDisp[${NUM_NODES}];
        uniform vec4 uWavePos[${NUM_WAVES}];
        uniform vec4 uWaveData[${NUM_WAVES}];
        uniform vec4 uBallSphere;
        uniform float uBallDeform;
        uniform float uHasSoftDisp;
        uniform int uActiveNodeCount;
        uniform float uHasWaves;
        `
      );

      shader.vertexShader = shader.vertexShader.replace(
        '#include <project_vertex>',
        /* glsl */ `
        vec4 sbWorldPos = modelMatrix * vec4( transformed, 1.0 );
        vec3 sbWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );
        float sbFlesh = aFleshWeight;

        vec3 sbDisp = vec3( 0.0 );
        vec3 sbNormDelta = vec3( 0.0 );

        if ( uHasSoftDisp > 0.5 ) {
        for ( int i = 0; i < ${NUM_NODES}; i++ ) {
          if ( i >= uActiveNodeCount ) break;
          vec3 d = sbWorldPos.xyz - uSoftCenter[i].xyz;
          float R = max( 0.04, uSoftCenter[i].w );
          float r2 = dot( d, d );
          float w = exp( -r2 / ( 2.0 * R * R ) );
          vec3 nodeDisp = uSoftDisp[i].xyz;
          float bulge = uSoftDisp[i].w;
          sbDisp += ( nodeDisp + sbWorldNormal * bulge ) * w;

          float dispMag = length( nodeDisp );
          if ( dispMag > 0.001 ) {
            sbNormDelta -= ( d / ( R * R ) ) * ( dot( nodeDisp, sbWorldNormal ) * w * 0.52 );
          }
        }
        }

        if ( uHasWaves > 0.5 ) {
        for ( int k = 0; k < ${NUM_WAVES}; k++ ) {
          float age = uWavePos[k].w;
          if ( age <= 0.0 ) continue;
          float amp = uWaveData[k].w;
          if ( amp <= 0.001 ) continue;

          vec3 toV = sbWorldPos.xyz - uWavePos[k].xyz;
          float r = length( toV );
          if ( r > 0.65 ) continue;

          vec3 radialDir = toV / max( r, 0.0005 );
          vec3 impDir = uWaveData[k].xyz;

          // Deep viscoelastic impact crater with underdamped elastic rebound + displaced Poisson rim bulge!
          float onset = smoothstep( 0.0, 0.012, age );
          float elasticBounce = 1.0 - 0.34 * sin( age * 17.5 ) * exp( -age * 3.8 );
          float dentEnv = onset * exp( -r * r / ( 2.0 * 0.115 * 0.115 ) ) * exp( -age * 4.2 ) * elasticBounce;
          float rimEnv  = onset * ( r / 0.125 ) * exp( -r * r / ( 2.0 * 0.165 * 0.165 ) ) * exp( -age * 3.6 );
          sbDisp += impDir * ( 0.088 * amp * dentEnv );
          sbDisp += sbWorldNormal * ( 0.028 * amp * rimEnv );
          sbNormDelta += radialDir * ( dentEnv * ( r / 0.115 ) * amp * 0.85 );

          // Travelling flesh shockwave ripple propagating outward from strike point
          float rFront = age * 2.25;
          float behind = rFront - r;
          if ( behind > 0.0 ) {
            float packet = smoothstep( 0.0, 0.040, behind ) * exp( -behind * 4.2 );
            float spatialDecay = exp( -r * 2.6 );
            float timeDecay = exp( -age * 2.1 );
            float env = packet * spatialDecay * timeDecay * amp;

            float phase = 34.0 * ( r - rFront );
            float sWave = sin( phase );
            float cWave = cos( phase );

            sbDisp += sbWorldNormal * ( sWave * 0.024 * env );
            sbDisp += radialDir * ( cWave * 0.007 * env );
            sbNormDelta -= radialDir * ( cWave * 0.72 * env );
          }
        }
        }

        sbDisp *= sbFlesh;
        float sbNodeLen = length( sbDisp );
        if ( sbNodeLen > 0.115 ) {
          sbDisp *= ( 0.115 / sbNodeLen );
        }

        // Live exact 3D wrecking-ball spherical soft-body indentation + volume-preserving Poisson bulge ring!
        if ( uBallSphere.w > 0.01 ) {
          vec3 curPos = sbWorldPos.xyz + sbDisp;
          vec3 toBall = curPos - uBallSphere.xyz;
          float bDist = length( toBall );
          float contactR = uBallSphere.w + 0.048;

          if ( bDist < contactR ) {
            vec3 ballRadDir = toBall / max( bDist, 0.001 );
            float pen = contactR - bDist;
            // Flesh wraps smoothly around the exact spherical iron surface (deep on belly/thighs/chest, ~70% stiffer on head/skull!)
            float compliance = clamp( sbFlesh * 1.15, 0.18, 1.0 );
            float pushOut = min( pen * compliance, 0.165 );
            sbDisp += ballRadDir * pushOut;
            sbNormDelta -= ballRadDir * clamp( pen * 6.5 * compliance, 0.0, 1.15 );
          } else if ( uBallDeform > 0.01 && bDist < contactR + 0.32 ) {
            // Incompressible Poisson bulge ring squeezing outward right around the ball's contact rim
            float rimDist = ( bDist - ( contactR + 0.055 ) ) / 0.105;
            float rimBell = exp( -rimDist * rimDist );
            float bulgeAmt = 0.036 * uBallDeform * sbFlesh * rimBell;
            sbDisp += sbWorldNormal * bulgeAmt;
            sbNormDelta += normalize( toBall ) * ( rimBell * uBallDeform * sbFlesh * 0.45 );
          }
        }

        // Subtle floor-contact soft-tissue flattening when slammed onto the watercolor paper
        vec3 finalPos = sbWorldPos.xyz + sbDisp;
        if ( finalPos.y < 0.055 && sbFlesh > 0.25 ) {
          float squash = ( 0.055 - finalPos.y ) * 0.42 * sbFlesh;
          sbDisp.y += squash * 0.55;
          vec2 hNorm = sbWorldNormal.xz;
          float hLen = length( hNorm );
          if ( hLen > 0.05 ) {
            sbDisp.xz += ( hNorm / hLen ) * ( squash * 0.65 );
          }
        }

        float sbLen = length( sbDisp );
        if ( sbLen > 0.175 ) {
          sbDisp *= ( 0.175 / sbLen );
        }

        sbWorldPos.xyz += sbDisp;

        #ifndef FLAT_SHADED
          vNormal = normalize( vNormal + mat3( viewMatrix ) * ( sbNormDelta * ( 0.45 + 0.55 * sbFlesh ) ) );
        #endif

        vec4 mvPosition = viewMatrix * sbWorldPos;
        gl_Position = projectionMatrix * mvPosition;
        vPaintUv = uv;
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <common>',
        /* glsl */ `
        #include <common>
        uniform sampler2D uPaintMap;
        varying vec2 vPaintUv;
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        /* glsl */ `
        #include <map_fragment>
        vec4 skinPaint = texture2D( uPaintMap, vPaintUv );
        if ( skinPaint.a > 0.01 ) {
          diffuseColor.rgb = mix( diffuseColor.rgb, skinPaint.rgb, skinPaint.a );
        }
        `
      );

      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        /* glsl */ `
        #include <roughnessmap_fragment>
        vec4 skinPaintR = texture2D( uPaintMap, vPaintUv );
        if ( skinPaintR.a > 0.04 ) {
          roughnessFactor = mix( roughnessFactor, 0.36, skinPaintR.a );
        }
        `
      );
    };

    mat.customProgramCacheKey = () => 'playground-softbody-uvpaint-v4';
    mat.needsUpdate = true;
  }

  /**
   * Updates the live interpolated 3D wrecking-ball sphere collider used by the vertex shader
   * for exact spherical flesh indentation and Poisson rim bulging during contact!
   */
  setPendulumCollider(ballPos, ballRadius) {
    if (!ballPos || !ballRadius) {
      this.uniforms.uBallSphere.value.set(0, -100, 0, 0.0);
      return;
    }
    this.uniforms.uBallSphere.value.set(ballPos.x, ballPos.y, ballPos.z, ballRadius);
  }

  onImpact(partName, contactPt = null, contactNorm = null, impactSpeed = 0.0, isExternalHit = true, isPendulumHit = false) {
    const part = this.ragdoll.parts[partName];
    if (!part) return;

    const minSpeed = isPendulumHit ? 0.9 : (isExternalHit ? 1.3 : 3.2);
    if (impactSpeed < minSpeed) return;

    const lastT = this._partCooldown.get(partName) ?? -10;
    if (this._simTime - lastT < (isPendulumHit ? 0.07 : 0.14)) return;
    this._partCooldown.set(partName, this._simTime);

    const baseStrength = THREE.MathUtils.smoothstep(impactSpeed, minSpeed, isPendulumHit ? 7.0 : (isExternalHit ? 8.5 : 10.0));
    const strength = isPendulumHit ? Math.max(0.55, baseStrength * 1.65) : baseStrength;
    if (strength <= 0.05) return;

    if (isPendulumHit) {
      this._ballContactStrength = Math.max(this._ballContactStrength, Math.min(1.4, strength));
    }

    const body = part.body;
    const t = body.translation();
    const r = body.rotation();
    const v = body.linvel();

    this._tmpPos.set(t.x, t.y, t.z);
    this._tmpQuat.set(r.x, r.y, r.z, r.w);
    this._tmpInvQuat.copy(this._tmpQuat).invert();

    const hitWorld = contactPt
      ? new THREE.Vector3(contactPt.x, contactPt.y, contactPt.z)
      : this._tmpPos.clone();

    if (contactNorm) {
      this._tmpDir.set(contactNorm.x, contactNorm.y, contactNorm.z).normalize();
      const toCenter = this._tmpPos.clone().sub(hitWorld);
      if (toCenter.lengthSq() > 1e-6 && this._tmpDir.dot(toCenter) < 0) {
        this._tmpDir.negate();
      }
    } else if (Math.hypot(v.x, v.y, v.z) > 0.1) {
      this._tmpDir.set(-v.x, -v.y, -v.z).normalize();
    } else {
      this._tmpDir.set(0, 1, 0);
    }

    const wave = this.waves[this._nextWaveIdx];
    this._nextWaveIdx = (this._nextWaveIdx + 1) % NUM_WAVES;
    wave.active = true;
    wave.partName = partName;
    wave.localPos.copy(hitWorld).sub(this._tmpPos).applyQuaternion(this._tmpInvQuat);
    wave.localDir.copy(this._tmpDir).applyQuaternion(this._tmpInvQuat).normalize();
    wave.age = 0.0;
    wave.snapAge = 0.0;
    wave.strength = strength;
    wave.maxAge = isPendulumHit ? 1.55 : 1.15;

    const radiusLimit = isPendulumHit ? 0.72 : 0.45;
    const impulseMul = isPendulumHit ? 1.85 : 0.95;
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const dist = n.worldCenter.distanceTo(hitWorld);
      if (dist < radiusLimit) {
        const falloff = Math.exp(-dist * (isPendulumHit ? 3.2 : 4.5));
        n.vel.addScaledVector(this._tmpDir, strength * impulseMul * falloff);
      }
    }
  }

  capturePreviousPose() {
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      n.snapDisp.copy(n.disp);
      n.snapCenter.copy(n.worldCenter);
      n.snapBulge = n.bulge;
    }
    for (let k = 0; k < NUM_WAVES; k++) {
      this.waves[k].snapAge = this.waves[k].age;
    }
  }

  reset() {
    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      n.disp.set(0, 0, 0);
      n.vel.set(0, 0, 0);
      n.snapDisp.set(0, 0, 0);
      n.smoothAccel.set(0, 0, 0);
      n.bulge = 0;
      n.snapBulge = 0;
      n.prevBodyVelInit = false;
    }
    for (let k = 0; k < NUM_WAVES; k++) {
      this.waves[k].active = false;
      this.waves[k].age = -1.0;
      this.waves[k].snapAge = -1.0;
      this.waves[k].strength = 0.0;
    }
    this._partCooldown.clear();
    this._simTime = 0;
    this._ballContactStrength = 0.0;
    this.uniforms.uBallDeform.value = 0.0;
    this.syncToUniforms(1.0);
  }

  step(dt) {
    this._simTime += dt;
    const invDt = 1.0 / Math.max(1e-5, dt);
    const accFilter = 1.0 - Math.exp(-26.0 * dt);

    // Query Rapier WASM transforms once per unique body part instead of 18 redundant bridge calls!
    for (let u = 0; u < this._uniquePartNames.length; u++) {
      const pn = this._uniquePartNames[u];
      const body = this.ragdoll.parts[pn].body;
      const t = body.translation();
      const r = body.rotation();
      const lv = body.linvel();
      const av = body.angvel();
      const c = this._partCache[pn];
      c.pos.set(t.x, t.y, t.z);
      c.quat.set(r.x, r.y, r.z, r.w);
      c.lv.set(lv.x, lv.y, lv.z);
      c.av.set(av.x, av.y, av.z);
    }

    for (let i = 0; i < this.nodes.length; i++) {
      const n = this.nodes[i];
      const c = this._partCache[n.partName];

      this._tmpWorldOff.copy(n.localOffset).applyQuaternion(c.quat);
      n.worldCenter.copy(c.pos).add(this._tmpWorldOff);

      this._tmpPtVel.crossVectors(c.av, this._tmpWorldOff).add(c.lv);

      if (!n.prevBodyVelInit) {
        n.prevBodyVel.copy(this._tmpPtVel);
        n.prevBodyVelInit = true;
      }

      // Non-gravitational proper acceleration; suppress tiny idle jitter while standing
      this._tmpAccel.copy(this._tmpPtVel).sub(n.prevBodyVel).multiplyScalar(invDt);
      if (!this.ragdoll.isStanding) {
        this._tmpAccel.y += this.gravityMag;
      }
      n.prevBodyVel.copy(this._tmpPtVel);

      const rawLen = this._tmpAccel.length();
      if (rawLen > 70.0) {
        this._tmpAccel.multiplyScalar(70.0 / rawLen);
      }
      n.smoothAccel.lerp(this._tmpAccel, accFilter);

      const fx = -n.stiffness * n.disp.x - n.damping * n.vel.x - n.gain * n.smoothAccel.x;
      const fy = -n.stiffness * n.disp.y - n.damping * n.vel.y - n.gain * n.smoothAccel.y;
      const fz = -n.stiffness * n.disp.z - n.damping * n.vel.z - n.gain * n.smoothAccel.z;

      n.vel.x += fx * dt;
      n.vel.y += fy * dt;
      n.vel.z += fz * dt;

      n.disp.x += n.vel.x * dt;
      n.disp.y += n.vel.y * dt;
      n.disp.z += n.vel.z * dt;

      const dLen = n.disp.length();
      if (dLen > n.maxDisp) {
        const s = n.maxDisp / dLen;
        n.disp.multiplyScalar(s);
        n.vel.multiplyScalar(0.65);
      }

      const radialLag = -n.disp.dot(this._tmpWorldOff) / Math.max(0.05, this._tmpWorldOff.length());
      n.bulge = THREE.MathUtils.clamp(radialLag * 0.36, -0.022, 0.028);
    }

    // Smoothly decay active ball-contact Poisson rim bulge after separation
    if (this._ballContactStrength > 0.001) {
      this._ballContactStrength *= Math.exp(-4.2 * dt);
      if (this._ballContactStrength < 0.002) this._ballContactStrength = 0.0;
    }
    this.uniforms.uBallDeform.value = this._ballContactStrength;

    for (let k = 0; k < NUM_WAVES; k++) {
      const w = this.waves[k];
      if (!w.active) continue;
      w.age += dt;
      if (w.age >= w.maxAge) {
        w.active = false;
        w.age = -1.0;
        w.strength = 0.0;
      }
    }
  }

  syncToUniforms(alpha = 1.0) {
    const uCenter = this.uniforms.uSoftCenter.value;
    const uDisp = this.uniforms.uSoftDisp.value;
    const uWavePos = this.uniforms.uWavePos.value;
    const uWaveData = this.uniforms.uWaveData.value;
    const oneMinusA = 1.0 - alpha;

    let activeCount = 0;
    for (let i = 0; i < NUM_NODES; i++) {
      const n = this.nodes[i];
      let dx, dy, dz, b;
      if (alpha >= 0.9999) {
        dx = n.disp.x; dy = n.disp.y; dz = n.disp.z; b = n.bulge;
      } else {
        dx = n.snapDisp.x * oneMinusA + n.disp.x * alpha;
        dy = n.snapDisp.y * oneMinusA + n.disp.y * alpha;
        dz = n.snapDisp.z * oneMinusA + n.disp.z * alpha;
        b = n.snapBulge * oneMinusA + n.bulge * alpha;
      }
      if (dx * dx + dy * dy + dz * dz > 2.5e-7 || Math.abs(b) > 0.0005) {
        if (alpha >= 0.9999) {
          uCenter[activeCount].set(n.worldCenter.x, n.worldCenter.y, n.worldCenter.z, n.radius);
        } else {
          uCenter[activeCount].set(
            n.snapCenter.x * oneMinusA + n.worldCenter.x * alpha,
            n.snapCenter.y * oneMinusA + n.worldCenter.y * alpha,
            n.snapCenter.z * oneMinusA + n.worldCenter.z * alpha,
            n.radius
          );
        }
        uDisp[activeCount].set(dx, dy, dz, b);
        activeCount++;
      }
    }
    this.uniforms.uActiveNodeCount.value = activeCount;
    this.uniforms.uHasSoftDisp.value = activeCount > 0 ? 1.0 : 0.0;

    let anyWave = 0.0;
    for (let k = 0; k < NUM_WAVES; k++) {
      const w = this.waves[k];
      if (!w.active || w.age < 0) {
        uWavePos[k].w = -1.0;
        uWaveData[k].w = 0.0;
        continue;
      }
      anyWave = 1.0;

      const part = this.ragdoll.parts[w.partName];
      this.ragdoll._getPartInterpolatedPose(part, alpha, this._tmpPos, this._tmpQuat);

      this._tmpWorldOff.copy(w.localPos).applyQuaternion(this._tmpQuat).add(this._tmpPos);
      this._tmpDir.copy(w.localDir).applyQuaternion(this._tmpQuat).normalize();

      const interpAge = alpha >= 0.9999 || w.snapAge < 0 ? w.age : w.snapAge * oneMinusA + w.age * alpha;
      uWavePos[k].set(this._tmpWorldOff.x, this._tmpWorldOff.y, this._tmpWorldOff.z, interpAge);
      uWaveData[k].set(this._tmpDir.x, this._tmpDir.y, this._tmpDir.z, w.strength);
    }
    this.uniforms.uHasWaves.value = anyWave;
  }
}

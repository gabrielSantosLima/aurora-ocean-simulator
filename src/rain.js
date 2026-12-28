import * as THREE from 'three';

/**
 * Rain visuals driven by the shared weather model:
 *  - wind-slanted world-space rain streaks in a box that follows the camera
 *    (single instanced draw call, animated entirely in the vertex shader)
 *  - expanding rain splashes on the sea surface around the camera focus
 *  - fine deck / hardtop mist reusing the spray particle pool
 *  - windshield droplets in the Bow camera, cleared by the animated wipers
 */

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const rand = (a, b) => a + Math.random() * (b - a);

const BOX_HALF = new THREE.Vector3(22, 9.5, 22);
const SPLASH_RADIUS = 22;

/** Approximate deck height (boat local Y) at a local Z, matching the hull stations. */
function deckYAt(lz) {
  const t = clamp((lz + 6.4) / 12.8, 0, 1);
  return 1.0 + 0.1 * t + 0.46 * smoothstep(0.52, 1.0, t) + 0.018 * Math.sin(Math.PI * t) + 0.03;
}

export class RainSystem {
  constructor(scene, { spray = null, streakCount = 2800, splashCount = 200 } = {}) {
    this.scene = scene;
    this.spray = spray;
    this.rain = 0;
    this.deckAcc = 0;
    this.streakCount = streakCount;
    this.splashCount = splashCount;
    this.splashActive = splashCount;
    this._colTmp = new THREE.Color();
    this._focus = new THREE.Vector3();
    this._fwd = new THREE.Vector3();

    this._buildStreaks();
    this._buildSplashes();
    this._buildWindshield();
  }

  _rainColor(look, sunI, out, gain = 1) {
    // The sun term follows the real light intensity: at night the low-sun colour is
    // still orange in `look`, but the sun is off, so rain stays a cool moonlight grey.
    out.copy(look.ambientColor).multiplyScalar(1.2);
    this._colTmp.copy(look.sunColor).multiplyScalar(clamp(sunI || 0, 0, 9) * 0.035);
    out.add(this._colTmp);
    out.r = clamp(out.r * gain, 0.06, 0.86);
    out.g = clamp(out.g * gain, 0.07, 0.9);
    out.b = clamp(out.b * gain, 0.09, 0.95);
    return out;
  }

  // ------------------------------ Streaks ------------------------------
  _buildStreaks() {
    const count = this.streakCount;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-0.5, 0, 0, 0.5, 0, 0, -0.5, 1, 0, 0.5, 1, 0], 3)
    );
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    const seeds = new Float32Array(count * 4);
    for (let i = 0; i < count * 4; i++) seeds[i] = Math.random();
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    geo.instanceCount = count;

    const uniforms = {
      uTime: { value: 0 },
      uCam: { value: new THREE.Vector3() },
      uBox: { value: BOX_HALF.clone() },
      uAir: { value: new THREE.Vector3() },
      uColor: { value: new THREE.Color(0.55, 0.62, 0.7) },
      uIntensity: { value: 0 },
    };
    const material = new THREE.ShaderMaterial({
      name: 'RainStreaks',
      uniforms,
      vertexShader: /* glsl */ `
        uniform float uTime;
        uniform vec3 uCam;
        uniform vec3 uBox;
        uniform vec3 uAir;
        uniform float uIntensity;
        attribute vec4 aSeed;
        varying float vAlpha;
        varying float vAlong;

        void main() {
          float speed = mix(8.0, 12.5, fract(aSeed.w * 7.13));
          vec3 vel = vec3(uAir.x, -speed, uAir.z);
          // Wrap each drop inside a box centred on the camera
          vec3 seedPos = aSeed.xyz * (uBox * 2.0);
          vec3 rel = mod(seedPos + vel * uTime - uCam + uBox, uBox * 2.0) - uBox;
          vec3 head = uCam + rel;
          float len = mix(0.5, 1.25, fract(aSeed.w * 5.37)) * (0.7 + 0.5 * uIntensity) * (speed / 10.0);
          vec3 tail = head - normalize(vel) * len;

          // Build a camera-facing ribbon between head and tail in view space
          vec3 vA = (viewMatrix * vec4(head, 1.0)).xyz;
          vec3 vB = (viewMatrix * vec4(tail, 1.0)).xyz;
          vec3 p = mix(vA, vB, position.y);
          vec3 seg = normalize(vB - vA + vec3(0.0001, 0.0, 0.0));
          vec3 side = normalize(cross(seg, vec3(0.0, 0.0, 1.0)) + vec3(0.0001, 0.0, 0.0));
          float dist = max(-p.z, 0.25);
          float width = min(max(0.014, dist * 0.0016) * mix(0.75, 1.25, fract(aSeed.w * 11.0)), 0.05);
          p += side * position.x * width;
          gl_Position = projectionMatrix * vec4(p, 1.0);

          // Keep streaks out of the lens: they fade out fully inside ~1.3 m
          float edge = smoothstep(24.0, 5.0, dist) * smoothstep(1.3, 3.2, dist);
          vAlpha = uIntensity * edge * mix(0.5, 1.0, fract(aSeed.w *3.3));
          vAlong = position.y;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        varying float vAlong;
        void main() {
          float taper = smoothstep(0.0, 0.32, 1.0 - abs(vAlong * 2.0 - 1.0));
          float a = vAlpha * taper;
          if (a < 0.004) discard;
          gl_FragColor = vec4(uColor, a);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = 'RainStreaks';
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    this.scene.add(mesh);
    this.streakMesh = mesh;
    this.streakUniforms = uniforms;
  }

  // ------------------------------ Water splashes ------------------------------
  _buildSplashes() {
    const count = this.splashCount;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, -0.5, 0, 0.5, 0.5, 0, 0.5], 3)
    );
    geo.setIndex([0, 1, 2, 2, 1, 3]);
    this.splashPos = new Float32Array(count * 3);
    this.splashData = new Float32Array(count * 4); // x = t (0..1), y = radius, z = rand, w = active
    this.splashPeriod = new Float32Array(count);
    this.splashAge = new Float32Array(count);
    this.splashX = new Float32Array(count);
    this.splashZ = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      this.splashPeriod[i] = rand(0.55, 1.05);
      this.splashAge[i] = Math.random() * this.splashPeriod[i];
      this.splashX[i] = rand(-SPLASH_RADIUS, SPLASH_RADIUS);
      this.splashZ[i] = rand(-SPLASH_RADIUS, SPLASH_RADIUS);
      this.splashData[i * 4 + 1] = rand(0.24, 0.42);
      this.splashData[i * 4 + 2] = Math.random();
    }
    const posAttr = new THREE.InstancedBufferAttribute(this.splashPos, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const dataAttr = new THREE.InstancedBufferAttribute(this.splashData, 4);
    dataAttr.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aPos', posAttr);
    geo.setAttribute('aData', dataAttr);
    geo.instanceCount = count;

    const uniforms = {
      uColor: { value: new THREE.Color(0.55, 0.62, 0.7) },
      uIntensity: { value: 0 },
    };
    const material = new THREE.ShaderMaterial({
      name: 'RainSplashes',
      uniforms,
      vertexShader: /* glsl */ `
        attribute vec3 aPos;
        attribute vec4 aData; // x = t, y = radius, z = random, w = active
        varying vec2 vUv;
        varying float vT;
        varying float vOn;

        void main() {
          vUv = position.xz * 2.0;
          vT = aData.x;
          vOn = aData.w;
          float r = aData.y * (0.25 + 0.95 * aData.x);
          vec3 p = aPos + vec3(position.x * 2.0 * r, 0.0, position.z * 2.0 * r);
          gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uIntensity;
        varying vec2 vUv;
        varying float vT;
        varying float vOn;
        void main() {
          float d = length(vUv);
          float ring = smoothstep(0.68, 0.86, d) * (1.0 - smoothstep(0.88, 1.0, d));
          float core = 1.0 - smoothstep(0.0, 0.32, d);
          float fade = vOn * (1.0 - vT) * smoothstep(0.0, 0.08, vT);
          float a = (ring * 1.0 + core * 0.55 * (1.0 - smoothstep(0.0, 0.35, vT))) * fade * uIntensity;
          if (a < 0.004) discard;
          gl_FragColor = vec4(uColor, min(a, 0.9));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.NormalBlending,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = 'RainSplashes';
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    this.scene.add(mesh);
    this.splashMesh = mesh;
    this.splashUniforms = uniforms;
    this.splashPosAttr = posAttr;
    this.splashDataAttr = dataAttr;
  }

  _seedSplash(i, cx, cz) {
    const r = Math.sqrt(Math.random()) * SPLASH_RADIUS;
    const a = Math.random() * Math.PI * 2;
    this.splashX[i] = cx + Math.cos(a) * r;
    this.splashZ[i] = cz + Math.sin(a) * r;
  }

  // ------------------------------ Windshield droplets ------------------------------
  _buildWindshield() {
    const uniforms = {
      uTime: { value: 0 },
      uOpacity: { value: 0 },
      uWipe: { value: 0 },
      uAspect: { value: 1.5 },
      uColor: { value: new THREE.Color(0.62, 0.72, 0.84) },
    };
    const material = new THREE.ShaderMaterial({
      name: 'WindshieldRain',
      uniforms,
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uOpacity;
        uniform float uWipe;
        uniform float uAspect;
        uniform vec3 uColor;
        varying vec2 vUv;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 345.45));
          p += dot(p, p + 34.345);
          return fract(p.x * p.y);
        }

        // One layer of drops on the glass. Returns (body, highlight); each cell of a
        // jittered grid may hold a drop sliding down with a tapered trail.
        vec2 dropLayer(vec2 uv, float scale, float t, float seedOff) {
          vec2 g = uv * scale;
          vec2 id = floor(g);
          vec2 f = fract(g) - 0.5;
          float h = hash21(id + seedOff);
          float h2 = hash21(id + seedOff + 17.3);
          if (h > 0.5) return vec2(0.0);
          float r = mix(0.1, 0.24, h2);
          vec2 c = vec2(
            (hash21(id + 3.1 + seedOff) - 0.5) * 0.55,
            0.36 - fract(t * mix(0.06, 0.22, h2) + h * 7.0) * 1.1
          );
          vec2 d = f - c;
          // teardrop: rounded bead at the bottom, thin trail dragged above it
          float trail = smoothstep(0.0, 0.55, -d.y);
          d.x *= 1.0 + 1.6 * trail;
          d.y *= 0.78;
          float len = length(d);
          float body = 1.0 - smoothstep(r * 0.82, r, len);
          // specular glint on the upper-left shoulder of the drop
          float hi = 1.0 - smoothstep(0.0, r * 0.5, length(d - vec2(-0.3 * r, -0.32 * r)));
          return vec2(body, hi * body);
        }

        void main() {
          vec2 uv = vUv;
          vec2 p = (uv - vec2(0.5, 0.0)) * vec2(uAspect, 1.0);
          float r = length(p);
          float ang = atan(p.x, max(p.y, 0.001));
          // Wipers: clear the wedge swept by the blade (same phase as the real wipers)
          float blade = abs(ang - uWipe);
          float inside = (1.0 - smoothstep(0.34, 0.44, blade)) * (1.0 - smoothstep(0.96, 1.12, r));
          float wipe = 1.0 - inside;
          // Wet smear along the leading edge of the blade
          float edge = (1.0 - smoothstep(0.0, 0.035, abs(blade - 0.45))) * (1.0 - smoothstep(0.9, 1.08, r));

          vec2 d1 = dropLayer(uv, 26.0, uTime, 0.0);
          vec2 d2 = dropLayer(uv * vec2(1.0, 0.82) + vec2(0.37, 0.11), 38.0, uTime * 1.23, 5.0);
          float body = clamp(d1.x + d2.x * 0.85, 0.0, 1.0);
          float hi = clamp(d1.y + d2.y * 0.85, 0.0, 1.0);
          // thin mist film between the drops
          float film = 0.028 + 0.03 * hash21(floor(uv * 110.0));

          float mask = wipe * smoothstep(1.5, 0.5, r) * uOpacity;
          float a = (body * 0.2 + film) * mask + hi * 0.6 * mask + edge * 0.16 * uOpacity;
          if (a < 0.004) discard;
          vec3 col = uColor * (0.55 + 0.5 * body) + vec3(0.9, 0.95, 1.0) * hi * 0.55;
          gl_FragColor = vec4(col, clamp(a, 0.0, 0.9));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: THREE.NormalBlending,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
    mesh.name = 'WindshieldRain';
    mesh.frustumCulled = false;
    mesh.renderOrder = 20;
    mesh.visible = false;
    this.scene.add(mesh);
    this.wsMesh = mesh;
    this.wsUniforms = uniforms;
  }

  /** Adjusts the visible instance counts (used by the adaptive quality governor). */
  setDensity(streakCount, splashCount) {
    const s = Math.max(300, Math.min(this.streakCount, Math.round(streakCount)));
    const p = Math.max(32, Math.min(this.splashCount, Math.round(splashCount)));
    this.streakMesh.geometry.instanceCount = s;
    this.splashActive = p;
    this.splashMesh.geometry.instanceCount = p;
  }

  // ------------------------------ Per-frame update ------------------------------
  /**
   * @param {number} dt
   * @param {object} p { camera, cameraMode, weather, look, ocean, time, boatState, fov, aspect }
   */
  update(dt, p) {
    const { camera, cameraMode, weather, look, ocean, time, boatState: st, fov, aspect, sunI } = p;
    const rain = clamp(weather.rain, 0, 1);
    this.rain = rain;

    // Rain stops completely once it has mostly faded, so calm presets stay clear
    const raining = rain > 0.06;
    this.streakMesh.visible = raining;
    this.splashMesh.visible = rain > 0.095;
    if (!raining) {
      this.wsMesh.visible = false;
      this.deckAcc = 0;
      return;
    }

    // Rain colour follows the scene's ambient and sun light (with the sun's real intensity)
    this._rainColor(look, sunI, this.streakUniforms.uColor.value, 1.0);
    this._rainColor(look, sunI, this.splashUniforms.uColor.value, 0.95);

    // ---- Streaks ----
    const su = this.streakUniforms;
    su.uTime.value = time % 360;
    su.uCam.value.copy(camera.position);
    su.uAir.value.set(weather.airX * 0.34, 0, weather.airZ * 0.34);
    su.uIntensity.value = smoothstep(0.06, 0.55, rain) * 0.66;

    // ---- Water splashes ----
    if (this.splashMesh.visible) {
      this.splashUniforms.uIntensity.value = smoothstep(0.095, 0.55, rain) * 1.15;
      // Cluster splashes in front of the camera, around the water the viewer is looking at
      camera.getWorldDirection(this._fwd);
      const fl = Math.hypot(this._fwd.x, this._fwd.z) || 1;
      const cx = camera.position.x + (this._fwd.x / fl) * 6;
      const cz = camera.position.z + (this._fwd.z / fl) * 6;
      const count = this.splashActive;
      const pos = this.splashPos;
      const data = this.splashData;
      for (let i = 0; i < count; i++) {
        this.splashAge[i] += dt;
        if (this.splashAge[i] >= this.splashPeriod[i]) {
          this.splashAge[i] -= this.splashPeriod[i] * Math.floor(this.splashAge[i] / this.splashPeriod[i]);
          this._seedSplash(i, cx, cz);
        }
        const x = this.splashX[i];
        const z = this.splashZ[i];
        pos[i * 3] = x;
        pos[i * 3 + 1] = ocean.sampleHeight(x, z, time) + 0.05;
        pos[i * 3 + 2] = z;
        data[i * 4] = this.splashAge[i] / this.splashPeriod[i];
        data[i * 4 + 3] = 1;
      }
      this.splashPosAttr.needsUpdate = true;
      this.splashDataAttr.needsUpdate = true;
    }

    // ---- Deck / hardtop mist through the spray pool ----
    if (this.spray && st && rain > 0.3) {
      this.deckAcc += dt * (rain - 0.2) * 44;
      const c = Math.cos(st.heading);
      const s = Math.sin(st.heading);
      const bvx = st.fx * st.speed * 0.85;
      const bvz = st.fz * st.speed * 0.85;
      let guard = 0;
      while (this.deckAcc >= 1 && guard++ < 6) {
        this.deckAcc -= 1;
        const onHardtop = Math.random() < 0.55;
        const lx = onHardtop ? rand(-1.0, 1.0) : rand(-1.25, 1.25);
        const lz = onHardtop ? rand(-2.7, 1.8) : rand(-5.2, 5.2);
        const ly = (onHardtop ? 3.04 : deckYAt(lz)) + 0.02;
        const wx = st.x + lx * c + lz * s;
        const wz = st.z - lx * s + lz * c;
        this.spray.spawn(
          wx,
          st.heave + ly,
          wz,
          bvx + rand(-0.35, 0.35),
          rand(0.45, 1.25),
          bvz + rand(-0.35, 0.35),
          rand(0.045, 0.085),
          rand(0.14, 0.26),
          rand(0.24, 0.4)
        );
      }
    } else {
      this.deckAcc = 0;
    }

    // ---- Windshield droplets (Bow camera only) ----
    const helm = cameraMode === 'helm';
    const wsOn = helm && rain > 0.07;
    this.wsMesh.visible = wsOn;
    if (wsOn) {
      camera.getWorldDirection(this._fwd);
      this.wsMesh.position.copy(camera.position).addScaledVector(this._fwd, 0.32);
      this.wsMesh.quaternion.copy(camera.quaternion);
      const h = 2 * 0.32 * Math.tan(THREE.MathUtils.degToRad(fov) * 0.5);
      this.wsMesh.scale.set(h * aspect, h, 1);
      const wu = this.wsUniforms;
      wu.uTime.value = time % 600;
      wu.uOpacity.value = smoothstep(0.07, 0.5, rain);
      wu.uAspect.value = aspect;
      // Same phase as the animated wipers in boat.js (wiper * sin(time * 5.2) * 0.48)
      wu.uWipe.value = (st ? st.wiper : 0) * Math.sin(time * 5.2) * 0.48 * 1.3;
      wu.uColor.value
        .copy(look.ambientColor)
        .multiplyScalar(1.6)
        .add(this._colTmp.copy(look.sunColor).multiplyScalar(clamp(sunI || 0, 0, 9) * 0.05));
      wu.uColor.value.r = clamp(wu.uColor.value.r, 0.22, 0.86);
      wu.uColor.value.g = clamp(wu.uColor.value.g, 0.26, 0.9);
      wu.uColor.value.b = clamp(wu.uColor.value.b, 0.3, 0.96);
    }
  }
}

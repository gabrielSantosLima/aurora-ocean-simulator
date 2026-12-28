import * as THREE from 'three';

/**
 * Storm lightning: schedules strikes in heavy weather, drives a multi-pulse flash
 * envelope for the sky and scene lights, builds camera-facing bolt ribbons for
 * nearby strikes, and reports each strike to the audio system together with the
 * sound propagation delay (distance / speed of sound) and its stereo position.
 */

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const rand = (a, b) => a + Math.random() * (b - a);
const SOUND_SPEED = 343;
const CLOUD_BASE = 150;

export class LightningSystem {
  constructor(scene, { onStrike = null } = {}) {
    this.scene = scene;
    this.onStrike = onStrike;
    this.clock = 0;
    this.flash = 0;
    this.enabled = true;
    this.pulses = [];
    this.wasActive = false;
    this.nextStrike = 0;
    this.bolt = null;
    this._camera = null;
    this.lastStrike = null;
    this.debug = { strikes: 0, thundersRequested: 0, last: null };
    this._group = new THREE.Group();
    this._group.name = 'Lightning';
    scene.add(this._group);
  }

  /**
   * Triggers a strike now. Returns the strike info (also forwarded to onStrike).
   * `bearing` is an offset in radians from the camera's forward azimuth;
   * `silent` skips the audio callback (used by tests only).
   */
  strike({ distance = null, bearing = null, strength = null, camera = null, silent = false } = {}) {
    const cam = camera || this._camera;
    if (!cam) return null;
    cam.updateMatrixWorld();
    const m = cam.matrixWorld.elements;
    const cx = m[12];
    const cz = m[14];
    const fx = -m[8];
    const fz = -m[10];
    const fl = Math.hypot(fx, fz) || 1;
    const yaw = Math.atan2(fx / fl, fz / fl);

    const dist = distance !== null ? Math.max(250, distance) : Math.random() < 0.38 ? rand(550, 1500) : rand(1500, 3600);
    const ang = yaw + (bearing !== null ? bearing : rand(-0.85, 0.85));
    const dx = Math.sin(ang);
    const dz = Math.cos(ang);
    const sx = cx + dx * dist;
    const sz = cz + dz * dist;
    const power = strength !== null ? clamp(strength, 0.2, 1) : clamp(1.08 - (dist - 500) / 3300, 0.35, 1);

    // Stereo position of the strike relative to the camera's right vector
    const pan = clamp((dx * m[0] + dz * m[2]) * 0.85, -0.85, 0.85);

    // Multi-pulse flash envelope: a bright leader followed by 1-2 return strokes
    this.pulses = [];
    const count = dist < 1700 ? 3 : 2;
    let t = 0;
    for (let i = 0; i < count; i++) {
      this.pulses.push({ at: this.clock + t, amp: power * (i === 0 ? 1 : rand(0.45, 0.85)) });
      t += i === 0 ? 0.065 : rand(0.07, 0.13);
    }

    // Visible channel for strikes that are not lost in the haze at the horizon
    if (dist < 3200 && this.enabled) this._spawnBolt(sx, sz, dx, dz, dist, power);

    const info = {
      distance: dist,
      power,
      pan,
      delay: dist / SOUND_SPEED,
      near: dist < 1500,
      time: this.clock,
    };
    this.lastStrike = info;
    this.debug.strikes++;
    this.debug.last = { distance: Math.round(dist), power: +power.toFixed(2), pan: +pan.toFixed(2), delay: +info.delay.toFixed(2) };
    this.debug.thundersRequested++;
    if (!silent && this.onStrike) this.onStrike(info);
    return info;
  }

  _clearBolt() {
    if (!this.bolt) return;
    this._group.remove(this.bolt.core);
    this._group.remove(this.bolt.glow);
    this.bolt.geometry.dispose();
    this.bolt.coreMat.dispose();
    this.bolt.glowMat.dispose();
    this.bolt = null;
  }

  _spawnBolt(sx, sz, dirX, dirZ, dist, power) {
    this._clearBolt();
    const sideX = dirZ;
    const sideZ = -dirX;
    const height = CLOUD_BASE + dist * 0.035;
    const halfWidth = clamp(dist * 0.0017, 0.85, 7.5);

    // Main channel: midpoint displacement with alternating zig-zag
    const topShift = rand(-0.1, 0.1) * dist * 0.55;
    let pts = [
      [sx + sideX * topShift, height, sz + sideZ * topShift],
      [sx, 0, sz],
    ];
    for (let it = 0; it < 5; it++) {
      const next = [];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i];
        const b = pts[i + 1];
        const mid = [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5];
        const segLen = Math.abs(a[1] - b[1]);
        const sign = (i % 2 === 0 ? 1 : -1) * (Math.random() < 0.5 ? 1 : -1);
        const off = sign * rand(0.06, 0.17) * segLen * (it === 0 ? 1.35 : 1);
        mid[0] += sideX * off;
        mid[2] += sideZ * off;
        next.push(a, mid);
      }
      next.push(pts[pts.length - 1]);
      pts = next;
    }

    const positions = [];
    const edges = [];
    const norms = [];
    const widths = [];
    const fades = [];
    const indices = [];

    const addPolyline = (poly, widthMul, fadeMul, taperEnds) => {
      const base = positions.length / 3;
      const n = poly.length;
      for (let i = 0; i < n; i++) {
        const u = i / Math.max(1, n - 1); // 0 at cloud base, 1 at the sea
        const vf = 1 - u;
        const w = halfWidth * widthMul * (0.62 + 0.68 * vf);
        const endFade = taperEnds ? smoothstep(0, 0.07, u) * (1 - 0.7 * smoothstep(0.9, 1.0, u)) : 1;
        for (const e of [-1, 1]) {
          positions.push(poly[i][0], poly[i][1], poly[i][2]);
          edges.push(e);
          norms.push(sideX, 0, sideZ);
          widths.push(w);
          fades.push(fadeMul * endFade);
        }
        if (i > 0) {
          const a = base + (i - 1) * 2;
          indices.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
        }
      }
    };

    addPolyline(pts, 1.0, 1.0, true);

    // 1-2 forks branching off the upper/middle channel
    const forkCount = dist < 1400 ? 2 : 1;
    for (let f = 0; f < forkCount; f++) {
      const startIdx = Math.floor(pts.length * rand(0.22, 0.55));
      const start = pts[startIdx];
      const sideSign = Math.random() < 0.5 ? 1 : -1;
      const branch = [start];
      let bx = start[0];
      let by = start[1];
      let bz = start[2];
      const steps = 7;
      for (let i = 0; i < steps; i++) {
        by -= height * rand(0.045, 0.085);
        const lateral = sideSign * height * rand(0.02, 0.065) + rand(-1, 1) * height * 0.012;
        bx += sideX * lateral;
        bz += sideZ * lateral;
        branch.push([bx, Math.max(0, by), bz]);
      }
      addPolyline(branch, 0.48, 0.6, false);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geo.setAttribute('aEdge', new THREE.Float32BufferAttribute(edges, 1));
    geo.setAttribute('aNorm', new THREE.Float32BufferAttribute(norms, 3));
    geo.setAttribute('aWidth', new THREE.Float32BufferAttribute(widths, 1));
    geo.setAttribute('aFade', new THREE.Float32BufferAttribute(fades, 1));
    geo.setIndex(indices);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    const vertexShader = /* glsl */ `
      attribute float aEdge;
      attribute vec3 aNorm;
      attribute float aWidth;
      attribute float aFade;
      uniform float uWidthScale;
      varying float vFade;
      varying float vEdge;
      void main() {
        vec3 world = position + aNorm * (aEdge * aWidth * uWidthScale);
        gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        vFade = aFade;
        vEdge = aEdge;
      }
    `;
    const fragmentShader = /* glsl */ `
      uniform vec3 uColor;
      uniform float uOpacity;
      varying float vFade;
      varying float vEdge;
      void main() {
        float across = 1.0 - vEdge * vEdge;
        float a = uOpacity * vFade * across;
        if (a < 0.004) discard;
        gl_FragColor = vec4(uColor, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `;
    const makeMat = (widthScale, color, gain) =>
      new THREE.ShaderMaterial({
        name: widthScale > 1 ? 'LightningGlow' : 'LightningCore',
        uniforms: {
          uWidthScale: { value: widthScale },
          uColor: { value: new THREE.Color(color[0] * gain, color[1] * gain, color[2] * gain) },
          uOpacity: { value: 0 },
        },
        vertexShader,
        fragmentShader,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
      });

    const coreMat = makeMat(1.0, [0.82, 0.9, 1.0], 3.4);
    const glowMat = makeMat(3.6, [0.5, 0.62, 0.92], 0.55);
    const core = new THREE.Mesh(geo, coreMat);
    core.name = 'LightningBolt';
    core.frustumCulled = false;
    core.renderOrder = 6;
    const glow = new THREE.Mesh(geo, glowMat);
    glow.name = 'LightningGlow';
    glow.frustumCulled = false;
    glow.renderOrder = 5;
    this._group.add(glow, core);
    this.bolt = { core, glow, geometry: geo, coreMat, glowMat, born: this.clock, power };
  }

  _envelope(now) {
    let f = 0;
    for (const p of this.pulses) {
      const dt = now - p.at;
      if (dt >= 0) f += p.amp * Math.exp(-dt * 14);
    }
    return clamp(f, 0, 1);
  }

  /**
   * @param {number} dt
   * @param {{camera?:THREE.Camera, storm?:number, rain?:number}} p
   */
  update(dt, { camera = null, storm = 0, rain = 0 } = {}) {
    if (camera) this._camera = camera;
    this.clock += dt;

    // ---- Scheduler: only strikes while it is actually storming and raining ----
    const active = storm > 0.45 && rain > 0.3;
    if (active) {
      if (!this.wasActive) {
        this.wasActive = true;
        this.nextStrike = this.clock + rand(1.6, 3.2);
      } else if (this.clock >= this.nextStrike) {
        this.strike({ camera: this._camera });
        this.nextStrike = this.clock + rand(4.5, 12) * (1.0 - 0.4 * storm);
      }
    } else {
      this.wasActive = false;
      this.nextStrike = 0;
      // Drop pulses that are still decaying only if they are already dark
      if (!this.bolt) this.pulses.length = 0;
    }

    // ---- Flash envelope ----
    this.flash = this._envelope(this.clock);
    if (this.pulses.length && this.clock > this.pulses[this.pulses.length - 1].at + 0.9) this.pulses.length = 0;

    // ---- Bolt visibility ----
    if (this.bolt) {
      const age = this.clock - this.bolt.born;
      const vis = this.flash > 0.015 && age < 0.7;
      this.bolt.core.visible = vis;
      this.bolt.glow.visible = vis && this.flash > 0.03;
      if (vis) {
        this.bolt.coreMat.uniforms.uOpacity.value = Math.min(1, this.flash * 1.05);
        this.bolt.glowMat.uniforms.uOpacity.value = Math.min(1, this.flash * 0.9);
      }
      if (age > 0.85) this._clearBolt();
    }
  }
}

function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

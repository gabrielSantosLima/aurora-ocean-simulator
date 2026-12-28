import * as THREE from 'three';
import { sampleHeight } from './ocean.js';

const rand = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a));

/** Bow spray and engine mist — particles in Points with a custom shader. */
export class SpraySystem {
  constructor(scene, max = 900) {
    this.max = max;
    this.cursor = 0;
    this.accBow = 0;
    this.accStern = 0;
    // Normalised emission rates (about 1 at full bow spray / rooster tail) shared with the audio mixer.
    this.rates = { bow: 0, slam: 0, stern: 0 };

    this.positions = new Float32Array(max * 3);
    this.velocities = new Float32Array(max * 3);
    this.life = new Float32Array(max);
    this.maxLife = new Float32Array(max);
    this.size0 = new Float32Array(max);
    this.size1 = new Float32Array(max);
    this.alpha = new Float32Array(max);
    this.sizes = new Float32Array(max);

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aSize', new THREE.BufferAttribute(this.sizes, 1).setUsage(THREE.DynamicDrawUsage));
    geo.setAttribute('aAlpha', new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uScale: { value: 1000 },
        uColor: { value: new THREE.Color(0.9, 0.93, 0.96) },
      },
      vertexShader: /* glsl */ `
        uniform float uScale;
        attribute float aSize;
        attribute float aAlpha;
        varying float vAlpha;
        void main() {
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = clamp(aSize * uScale / max(-mv.z, 0.25), 0.0, 220.0);
          vAlpha = aAlpha;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          if (vAlpha < 0.003) discard;
          vec2 p = gl_PointCoord - 0.5;
          float d = length(p);
          if (d > 0.5) discard;
          float soft = smoothstep(0.5, 0.05, d);
          // irregular edges to look like droplets
          float grain = 0.82 + 0.18 * sin((p.x + p.y) * 31.0 + 1.7) * sin((p.x - p.y) * 27.0);
          gl_FragColor = vec4(uColor, soft * soft * vAlpha * grain);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
    });

    this.points = new THREE.Points(geo, this.material);
    this.points.name = 'Spray';
    this.points.frustumCulled = false;
    this.points.renderOrder = 4;
    scene.add(this.points);
  }

  setViewport(heightPx, fovDeg) {
    this.material.uniforms.uScale.value = heightPx / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg) * 0.5));
  }

  setColor(color) {
    this.material.uniforms.uColor.value.copy(color);
  }

  spawn(x, y, z, vx, vy, vz, size, grow, life) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.max;
    const i3 = i * 3;
    this.positions[i3] = x;
    this.positions[i3 + 1] = y;
    this.positions[i3 + 2] = z;
    this.velocities[i3] = vx;
    this.velocities[i3 + 1] = vy;
    this.velocities[i3 + 2] = vz;
    this.life[i] = life;
    this.maxLife[i] = life;
    this.size0[i] = size;
    this.size1[i] = grow;
  }

  emit(dt, boat, ocean, time, env) {
    const st = boat.state;
    const speed = Math.max(0, st.speed);
    const c = Math.cos(st.heading);
    const s = Math.sin(st.heading);
    const fx = st.fx;
    const fz = st.fz;
    const rx = c;
    const rz = -s;
    const windFactor = 0.65 + 0.5 * env.windNorm;
    const waves = ocean.getWaves();

    // --- Bow spray ---
    if (speed > 3.0) {
      const rate = Math.pow(speed - 2.2, 1.35) * 5.2 * windFactor;
      this.rates.bow = rate / 95;
      this.accBow += rate * dt;
      const bowZ = 5.15;
      while (this.accBow >= 1) {
        this.accBow -= 1;
        const side = Math.random() < 0.5 ? -1 : 1;
        const lx = side * rand(0.42, 0.72);
        const wx = st.x + lx * c + bowZ * s;
        const wz = st.z - lx * s + bowZ * c;
        const wh = sampleHeight(waves, wx, wz, time);
        const y = wh + rand(0.18, 0.42) + st.heave * 0.55;

        const burst = Math.random() < 0.16 ? rand(1.5, 2.4) : 1.0;
        const fwdV = speed * rand(0.3, 0.52);
        const outV = side * rand(0.9, 2.6) * burst * (0.75 + 0.4 * env.windNorm);
        const upV = rand(1.2, 2.9) * burst * (0.7 + 0.45 * Math.sqrt(speed / 8));
        this.spawn(
          wx + rand(-0.1, 0.1),
          y,
          wz + rand(-0.1, 0.1),
          fx * fwdV + rx * outV + rand(-0.5, 0.5),
          upV + st.vHeave * 0.4,
          fz * fwdV + rz * outV + rand(-0.5, 0.5),
          rand(0.2, 0.42) * burst,
          rand(0.6, 1.1) * burst,
          rand(0.55, 1.15)
        );
      }
    } else {
      this.accBow = 0;
      this.rates.bow = 0;
    }

    // --- Bow slam burst: extra spray when the hull lands into a wave ---
    this.rates.slam = st.slam > 0.22 && speed > 3.0 ? Math.min(1, (st.slam - 0.18) * 22) : 0;
    if (st.slam > 0.22 && speed > 3.0) {
      const burstRate = Math.min(1, (st.slam - 0.18) * 22) * dt;
      this.accSlam = (this.accSlam || 0) + burstRate * 16;
      while (this.accSlam >= 1) {
        this.accSlam -= 1;
        const side = Math.random() < 0.5 ? -1 : 1;
        const lx = side * rand(0.35, 0.78);
        const bz = rand(4.4, 5.5);
        const wx = st.x + lx * c + bz * s;
        const wz = st.z - lx * s + bz * c;
        const wh = sampleHeight(waves, wx, wz, time);
        const outV = side * rand(1.4, 3.6) * (0.7 + 0.5 * env.windNorm);
        this.spawn(
          wx,
          wh + rand(0.25, 0.5),
          wz,
          fx * speed * rand(0.25, 0.45) + rx * outV,
          rand(2.4, 5.2) * (0.6 + st.slam * 0.5),
          fz * speed * rand(0.25, 0.45) + rz * outV,
          rand(0.3, 0.55),
          rand(0.9, 1.5),
          rand(0.65, 1.2)
        );
      }
    } else {
      this.accSlam = 0;
    }

    // --- Engine mist / rooster tail ---
    if (st.throttle > 0.3 && speed > 1.5) {
      const rate = st.throttle * (speed / 7.5) * 24 * windFactor;
      this.rates.stern = rate / 34;
      this.accStern += rate * dt;
      const sternZ = -7.2;
      while (this.accStern >= 1) {
        this.accStern -= 1;
        const side = Math.random() < 0.5 ? -1 : 1;
        const lx = side * rand(0.85, 1.55);
        const wx = st.x + lx * c + sternZ * s;
        const wz = st.z - lx * s + sternZ * c;
        const wh = sampleHeight(waves, wx, wz, time);
        const backV = speed * rand(0.08, 0.3) + rand(0.6, 1.6);
        const upV = rand(1.0, 2.3) * (0.45 + 0.75 * st.throttle);
        this.spawn(
          wx + rand(-0.15, 0.15),
          wh + rand(0.08, 0.25),
          wz + rand(-0.15, 0.15),
          -fx * backV + rx * side * rand(0.1, 0.7) + rand(-0.35, 0.35),
          upV,
          -fz * backV + rz * side * rand(0.1, 0.7) + rand(-0.35, 0.35),
          rand(0.28, 0.5),
          rand(0.9, 1.6),
          rand(0.5, 0.95)
        );
      }
    } else {
      this.accStern = 0;
      this.rates.stern = 0;
    }
  }

  update(dt) {
    const { positions, velocities, life, maxLife, size0, size1, alpha, sizes, max } = this;
    for (let i = 0; i < max; i++) {
      if (life[i] <= 0) {
        alpha[i] = 0;
        sizes[i] = 0;
        continue;
      }
      life[i] -= dt;
      const i3 = i * 3;
      if (life[i] <= 0) {
        alpha[i] = 0;
        sizes[i] = 0;
        continue;
      }
      // gravity + air drag
      velocities[i3 + 1] -= 9.2 * dt;
      const drag = Math.exp(-0.55 * dt);
      velocities[i3] *= drag;
      velocities[i3 + 1] *= drag;
      velocities[i3 + 2] *= drag;
      positions[i3] += velocities[i3] * dt;
      positions[i3 + 1] += velocities[i3 + 1] * dt;
      positions[i3 + 2] += velocities[i3 + 2] * dt;

      const t = 1 - life[i] / maxLife[i];
      sizes[i] = size0[i] + (size1[i] - size0[i]) * Math.sqrt(t);
      // fade in quickly, fade out smoothly
      const fadeIn = Math.min(1, t / 0.08);
      const fadeOut = Math.pow(1 - t, 1.35);
      alpha[i] = fadeIn * fadeOut * 0.72;
    }
    const geo = this.points.geometry;
    geo.attributes.position.needsUpdate = true;
    geo.attributes.aSize.needsUpdate = true;
    geo.attributes.aAlpha.needsUpdate = true;
  }
}

import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';

/* ------------------------------------------------------------------ */
/*  Wave definition (Gerstner) — shared between GPU and CPU            */
/* ------------------------------------------------------------------ */

export const NUM_WAVES = 8;
export const NUM_WAKE = 30;
export const MAX_WAKE_AGE = 4.2;
export const WAKE_INTERVAL = 0.11;

const G = 9.81;
const TWO_PI = Math.PI * 2;

/**
 * Each component: direction relative to the wind, wavelength (m),
 * relative amplitude and phase offset. The sum is normalized so that `hs`
 * approximately represents the significant wave height (Hs) in meters.
 */
const WAVE_SHAPE = [
  { angle: 0.02, length: 152, amp: 0.86, phase: 0.0, lodNear: 1e7, lodFar: 1e7 },
  { angle: 0.34, length: 98, amp: 0.5, phase: 1.7, lodNear: 1e7, lodFar: 1e7 },
  { angle: -0.44, length: 64, amp: 0.32, phase: 4.1, lodNear: 520, lodFar: 1600 },
  { angle: 0.82, length: 39, amp: 0.19, phase: 2.6, lodNear: 240, lodFar: 760 },
  { angle: -0.95, length: 24, amp: 0.105, phase: 0.8, lodNear: 130, lodFar: 380 },
  { angle: 0.22, length: 15.5, amp: 0.06, phase: 3.3, lodNear: 64, lodFar: 190 },
  { angle: 1.38, length: 10.5, amp: 0.034, phase: 5.0, lodNear: 34, lodFar: 90 },
  { angle: -1.48, length: 8.2, amp: 0.021, phase: 2.2, lodNear: 22, lodFar: 56 },
];

const HS_BASE = (() => {
  let sum = 0;
  for (const w of WAVE_SHAPE) sum += w.amp * w.amp;
  return 4 * Math.sqrt(sum / 2);
})();

export function computeWaves(hs, windDir) {
  const scale = hs / HS_BASE;
  return WAVE_SHAPE.map((s) => {
    const angle = windDir + s.angle;
    const k = TWO_PI / s.length;
    return {
      dirX: Math.sin(angle),
      dirZ: Math.cos(angle),
      amplitude: s.amp * scale,
      wavelength: s.length,
      k,
      omega: Math.sqrt(G * k),
      phase: s.phase,
      lodNear: s.lodNear,
      lodFar: s.lodFar,
    };
  });
}

const _sample = { x: 0, y: 0, z: 0 };

/** Surface height at a fixed world point (resolves Gerstner horizontal displacement). */
export function sampleWave(waves, x, z, time) {
  let px = x;
  let pz = z;
  let dy = 0;
  for (let iter = 0; iter < 3; iter++) {
    let dx = 0;
    let ddz = 0;
    dy = 0;
    for (let i = 0; i < waves.length; i++) {
      const w = waves[i];
      const f = w.k * (w.dirX * px + w.dirZ * pz) - w.omega * time + w.phase;
      const c = Math.cos(f);
      const s = Math.sin(f);
      dx += w.dirX * w.amplitude * c;
      ddz += w.dirZ * w.amplitude * c;
      dy += w.amplitude * s;
    }
    px = x - dx;
    pz = z - ddz;
  }
  _sample.x = px;
  _sample.y = dy;
  _sample.z = pz;
  return _sample;
}

export function sampleHeight(waves, x, z, time) {
  return sampleWave(waves, x, z, time).y;
}

/* ------------------------------------------------------------------ */
/*  Radial geometry — dense near the boat, coarse at the horizon       */
/* ------------------------------------------------------------------ */

function createOceanGeometry(radius = 5200, rings = 280, segments = 352, power = 2.05) {
  const vertsPerRing = segments + 1;
  const vertexCount = (rings + 1) * vertsPerRing;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);

  let p = 0;
  let uv = 0;
  for (let i = 0; i <= rings; i++) {
    const t = i / rings;
    const r = radius * Math.pow(t, power);
    for (let j = 0; j <= segments; j++) {
      const a = (j / segments) * TWO_PI;
      const x = Math.cos(a) * r;
      const z = Math.sin(a) * r;
      // The plane is built in XY (as the Reflector expects) and then rotated -90° in X.
      // This way the local +Z normal becomes world +Y and the planar mirror lies at y = 0.
      positions[p++] = x;
      positions[p++] = -z;
      positions[p++] = 0;
      uvs[uv++] = x / (radius * 2);
      uvs[uv++] = z / (radius * 2);
    }
  }

  const indices = new Uint32Array(rings * segments * 6);
  let q = 0;
  for (let i = 0; i < rings; i++) {
    for (let j = 0; j < segments; j++) {
      const a = i * vertsPerRing + j;
      const b = a + vertsPerRing;
      const c = a + 1;
      const d = b + 1;
      // After the -90° rotation in X, this winding leaves the normal pointing +Y in the world
      indices[q++] = a;
      indices[q++] = c;
      indices[q++] = b;
      indices[q++] = b;
      indices[q++] = c;
      indices[q++] = d;
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), radius * 2);
  return geo;
}

/* ------------------------------------------------------------------ */
/*  Shaders                                                            */
/* ------------------------------------------------------------------ */

const oceanVertexShader = /* glsl */ `
  uniform mat4 textureMatrix;
  uniform vec4 uWaveA[${NUM_WAVES}]; // xy = direction, z = amplitude, w = wave number k
  uniform vec4 uWaveB[${NUM_WAVES}]; // x = angular frequency, y = phase, z/w = LOD start/end
  uniform float uTime;
  uniform vec2 uBoatPos;
  uniform vec2 uBoatFwd;
  uniform float uBoatSpeed;

  varying vec3 vWorldPos;
  varying vec3 vNormal;
  varying vec4 vMirror;
  varying float vFold;
  varying float vHeight;

  void main() {
    vec4 baseWorld = modelMatrix * vec4(position, 1.0);
    vec2 p = baseWorld.xz;
    float camDist = distance(p, cameraPosition.xz);

    vec3 disp = vec3(0.0);
    vec3 tangent = vec3(1.0, 0.0, 0.0);
    vec3 binormal = vec3(0.0, 0.0, 1.0);

    for (int i = 0; i < ${NUM_WAVES}; i++) {
      vec2 d = uWaveA[i].xy;
      float amp = uWaveA[i].z;
      float k = uWaveA[i].w;
      vec4 B = uWaveB[i];

      float lod = 1.0 - smoothstep(B.z, B.w, camDist);
      amp *= lod;
      float q = amp * k;

      float f = k * dot(d, p) - B.x * uTime + B.y;
      float s = sin(f);
      float c = cos(f);

      disp.x += d.x * amp * c;
      disp.y += amp * s;
      disp.z += d.y * amp * c;

      tangent += vec3(-d.x * d.x * q * s, d.x * q * c, -d.x * d.y * q * s);
      binormal += vec3(-d.x * d.y * q * s, d.y * q * c, -d.y * d.y * q * s);
    }

    // Hull-driven displacement: a raised bow wave ahead of the stem, a trough along
    // both sides and a small quarter wave behind the stern, all scaled by speed.
    if (uBoatSpeed > 0.001) {
      vec2 rel = p - uBoatPos;
      vec2 f = uBoatFwd;
      vec2 r = vec2(f.y, -f.x);
      float along = dot(rel, f);
      float lat = dot(rel, r);
      float s = uBoatSpeed;
      float bowAhead = (along - (4.5 + 0.9 * s)) / (1.25 + 0.8 * s);
      float bowLat = lat / (1.15 + 0.5 * s + 0.06 * max(along - 3.0, 0.0));
      float bowCrest = exp(-bowAhead * bowAhead - bowLat * bowLat) * (0.26 + 0.4 * s) * s;
      float sideTrough = exp(-pow((along + 0.2) / 4.6, 2.0)) * exp(-pow((abs(lat) - 2.05) / (0.6 + 0.25 * s), 2.0)) * 0.12 * s;
      float sternWave = exp(-pow((along + 5.3) / 1.5, 2.0)) * exp(-pow(lat / 2.2, 2.0)) * 0.08 * s;
      disp.y += bowCrest - sideTrough + sternWave;
    }

    vec3 n = normalize(cross(binormal, tangent));
    float jac = tangent.x * binormal.z - tangent.z * binormal.x;

    // Displacement is computed in world axes (x, y, z). The local geometry lies
    // in XY with the mesh rotated -90° in X: world (x,y,z) => local (x,-z,y).
    vec3 localDisp = vec3(disp.x, -disp.z, disp.y);
    vec4 localPos = vec4(position + localDisp, 1.0);
    vec4 world = modelMatrix * localPos;

    vWorldPos = world.xyz;
    vNormal = n;
    vMirror = textureMatrix * localPos;
    vFold = jac;
    vHeight = disp.y;

    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;

const oceanFragmentShader = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform sampler2D uNormalMap;
  uniform sampler2D uFoamMap;
  uniform sampler2D uFoamSim;

  uniform float uTime;
  uniform vec2 uSimCenter;
  uniform float uSimSize;
  uniform vec2 uBoatPos;
  uniform vec2 uBoatFwd;
  uniform float uBoatSpeed;
  uniform vec2 uWindDir;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uDeepColor;
  uniform vec3 uScatterColor;
  uniform vec3 uFoamColor;
  uniform vec3 uHorizonColor;

  uniform float uWaveHeight;
  uniform float uWind;
  uniform float uChop;
  uniform float uDistortion;
  uniform float uFoamThreshold;
  uniform float uHaze;

  uniform vec4 uWakeP[${NUM_WAKE}]; // x, z, age, strength
  uniform vec4 uWakeD[${NUM_WAKE}]; // direction (xz), speed, half-beam
  uniform vec2 uWakeCenter;
  uniform float uWakeRadius;

  varying vec3 vWorldPos;
  varying vec3 vNormal;
  varying vec4 vMirror;
  varying float vFold;
  varying float vHeight;

  mat2 rot2(float a) {
    float c = cos(a);
    float s = sin(a);
    return mat2(c, -s, s, c);
  }

  // Detailed normal at three scales, with different rotations and flow
  vec2 detailSlope(vec2 p, float dist) {
    vec2 w = uWindDir;
    vec2 wp = vec2(-w.y, w.x);
    float speed = 0.55 + uWind * 1.35;

    vec2 q0 = p * 0.042 - w * uTime * speed * 0.042 + wp * uTime * 0.0085;
    vec2 q1 = rot2(0.85) * p * 0.105 - rot2(0.45) * w * uTime * speed * 0.105 * 1.55 + wp * uTime * 0.012;
    vec2 q2 = rot2(-0.65) * p * 0.28 - rot2(-0.35) * w * uTime * speed * 0.28 * 2.1 - wp * uTime * 0.02;

    vec2 s0 = texture2D(uNormalMap, q0).xy * 2.0 - 1.0;
    vec2 s1 = texture2D(uNormalMap, q1).xy * 2.0 - 1.0;
    vec2 s2 = texture2D(uNormalMap, q2).xy * 2.0 - 1.0;

    float nearFade = 1.0 - smoothstep(160.0, 520.0, dist);
    float windMix = 0.45 + 0.55 * uWind;

    vec2 slope = s0 * 0.62 * (0.55 + 0.45 * windMix);
    slope += s1 * 0.46 * windMix;
    slope += s2 * 0.32 * nearFade * (0.4 + 0.6 * windMix);
    return slope;
  }

  float foamTexture(vec2 p) {
    vec2 w = uWindDir;
    vec2 wp = vec2(-w.y, w.x);
    vec3 a = texture2D(uFoamMap, p * 0.062 + w * uTime * 0.0075).rgb;
    vec3 b = texture2D(uFoamMap, rot2(0.95) * p * 0.148 - wp * uTime * 0.014 + w * uTime * 0.006).rgb;
    vec3 c = texture2D(uFoamMap, rot2(-0.75) * p * 0.41 + w * uTime * 0.028).rgb;
    // Elongated streaks along the wave motion direction (give the foam directionality)
    float along = dot(p, w);
    float across = dot(p, wp);
    vec3 st = texture2D(uFoamMap, vec2(across * 0.27, along * 0.055) - vec2(0.0, uTime * 0.011)).rgb;
    return a.r * 0.4 + b.g * 0.24 + c.b * 0.14 + st.g * 0.22;
  }

  // The wake is drawn as SEGMENTS between consecutive emissions (A older, B newer),
  // not as independent blobs. This way the trail faithfully follows the curve traced by the
  // boat: in a turn, both the turbulent core and the V arms remain continuous and
  // stay in place after the stern passes, without "spinning" along with the boat.
  float wakeField(vec2 p) {
    if (distance(p, uWakeCenter) >= uWakeRadius) return 0.0;
    float wake = 0.0;

    for (int i = 0; i < ${NUM_WAKE}; i++) {
      int j = i + 1;
      if (j >= ${NUM_WAKE}) j = 0;

      vec4 PA = uWakeP[i];
      vec4 PB = uWakeP[j];
      if (PA.w <= 0.002 || PB.w <= 0.002) continue;

      // The newer emission has smaller age. This also discards the pair that crosses the ring end.
      if (PB.z >= PA.z) continue;
      float gap = PA.z - PB.z;
      if (gap > 0.55) continue;

      vec4 DA = uWakeD[i];
      vec4 DB = uWakeD[j];
      vec2 ab = PB.xy - PA.xy;
      float len2 = dot(ab, ab);
      float t = len2 > 1e-5 ? clamp(dot(p - PA.xy, ab) / len2, 0.0, 1.0) : 0.0;
      vec2 closest = PA.xy + ab * t;
      vec2 rel = p - closest;
      float age = mix(PA.z, PB.z, t);
      float speed = mix(DA.z, DB.z, t);
      float halfBeam = mix(DA.w, DB.w, t);
      float strength = mix(PA.w, PB.w, t);

      vec2 fallback = DA.xy + DB.xy;
      vec2 f = len2 > 1e-5 ? ab * inversesqrt(len2) : normalize(fallback + vec2(0.0, 1e-5));
      vec2 r = vec2(f.y, -f.x);

      float armLat = halfBeam * 0.62 + age * speed * 0.35;
      float armW = 0.24 + age * 0.2;
      float cw = halfBeam * 0.58 + 0.42 + age * 0.26;
      float maxD = max(cw, armLat + armW * 3.0) + 0.2;
      float d2 = dot(rel, rel);
      if (d2 > maxD * maxD) continue;

      float dist = sqrt(d2);
      float lat = dot(rel, r);

      // Turbulent core: capsule along the segment, widening and dissipating with age
      float core = 1.0 - smoothstep(cw * 0.1, cw, dist);
      core *= exp(-age * 0.42);

      // V arms (~19.5°): two continuous bands displaced laterally along the path
      float armD = (abs(lat) - armLat) / armW;
      float arm = exp(-armD * armD);
      arm *= exp(-age * 0.56);
      arm *= clamp(speed / 6.5, 0.0, 1.0);

      // In a turn, the inner arm compresses and dissolves; only the outer arm remains strong.
      // The turn direction comes from the difference between the bow headings recorded in the two emissions of the segment.
      float turnCross = DA.x * DB.y - DA.y * DB.x;
      float turn = clamp(abs(turnCross) * 16.0, 0.0, 1.0);
      float innerMask = turnCross < 0.0 ? smoothstep(0.0, 0.04, lat) : smoothstep(0.0, 0.04, -lat);
      arm *= 1.0 - 0.8 * turn * innerMask;

      wake = max(wake, max(core, arm * 0.82) * strength);
    }
    return wake;
  }

  void main() {
    vec3 toEye = cameraPosition - vWorldPos;
    float dist = length(toEye);
    vec3 V = toEye / dist;

    vec3 Ng = normalize(vNormal);
    if (Ng.y < 0.02) Ng = normalize(vec3(Ng.x, 0.02, Ng.z));

    vec2 slope = detailSlope(vWorldPos.xz, dist) * uChop;
    vec3 N = normalize(vec3(Ng.x + slope.x, Ng.y, Ng.z + slope.y));
    if (N.y < 0.04) N = normalize(vec3(N.x, 0.04, N.z));

    float NdotV = clamp(dot(N, V), 0.0, 1.0);
    float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);

    vec3 L = normalize(uSunDir);
    float NdotL = clamp(dot(N, L), 0.0, 1.0);

    // ---- Planar reflection (sky, sun, clouds and boat) with distortion ----
    float invDist = 1.0 / max(dist, 1.0);
    vec2 viewRight = vec2(viewMatrix[0][0], viewMatrix[2][0]);
    vec2 tilt = vec2(
      slope.x * viewRight.x + slope.y * viewRight.y,
      slope.y * viewRight.x - slope.x * viewRight.y
    );
    vec2 distortion = -tilt * (0.0012 + invDist) * uDistortion * (0.35 + 0.65 * uWind);
    vec2 mirrorUV = vMirror.xy / max(vMirror.w, 0.0001);
    vec2 uv = clamp(mirrorUV + distortion, vec2(0.002), vec2(0.998));
    vec3 reflection = texture2D(tDiffuse, uv).rgb;

    // ---- Water body: depth + subsurface scattering ----
    float crest = smoothstep(-0.4, 0.95, vHeight / max(uWaveHeight * 0.72, 0.25));
    vec3 body = uDeepColor * (uAmbientColor * 0.95 + uSunColor * NdotL * 0.85);

    float towardSun = clamp(dot(V, -L), 0.0, 1.0);
    vec3 sssDir = normalize(-L + N * vec3(0.55));
    float sss = pow(clamp(dot(V, sssDir), 0.0, 1.0), 3.0) * 0.62;
    sss += pow(towardSun, 6.0) * 0.3;
    sss *= 0.35 + 0.65 * crest;
    sss *= smoothstep(-0.08, 0.1, L.y + 0.06);
    body += uScatterColor * uSunColor * sss * 1.5;

    // Soft shadow caused by wave slope (sense of volume)
    body *= mix(0.72, 1.0, smoothstep(0.35, 0.95, Ng.y));

    vec3 color = mix(body, reflection, fresnel);

    // ---- Sun specular highlight (glitter) ----
    vec3 H = normalize(V + L);
    float NdotH = clamp(dot(N, H), 0.0, 1.0);
    float sunUp = smoothstep(-0.045, 0.06, L.y);
    float tight = pow(NdotH, 1400.0) * 9.0;
    float medium = pow(NdotH, 190.0) * 0.32;
    float broad = pow(NdotH, 28.0) * 0.04;
    vec3 specular = uSunColor * (tight + medium + broad * (0.3 + 0.7 * towardSun)) * sunUp;
    color += specular * (0.55 + 0.45 * uWind);

    // ---- Foam: breaking crests + boat wake ----
    float foamNoise = foamTexture(vWorldPos.xz);

    float foldAmt = 1.0 - vFold;
    float breakDrive = foldAmt * 4.2
      + crest * (0.045 + 0.14 * uWind)
      + (foamNoise - 0.5) * 0.34;
    float breaking = smoothstep(uFoamThreshold, uFoamThreshold + 0.15, breakDrive);
    float lace = smoothstep(0.5, 0.86, foamNoise);
    float crestFoam = breaking * (0.16 + 0.78 * lace);

    // Residual foam in the troughs in rough seas
    crestFoam += (1.0 - smoothstep(0.42, 0.8, foamNoise)) * smoothstep(0.45, 0.95, uWind) * 0.07;

    float wake = wakeField(vWorldPos.xz);
    // Breaks the continuous wake blob into a lacy foam pattern with gaps
    float wakeLace = smoothstep(0.52, 0.9, foamNoise + wake * 0.035);
    float wakeFoam = clamp(wake * (0.05 + 0.88 * wakeLace), 0.0, 0.8);

    // Hull-wash foam: bow wave crest, shoulders along both sides and the stern wash
    float hullFoam = 0.0;
    if (uBoatSpeed > 0.02) {
      vec2 relB = vWorldPos.xz - uBoatPos;
      vec2 fb = uBoatFwd;
      vec2 rb = vec2(fb.y, -fb.x);
      float alongB = dot(relB, fb);
      float latB = dot(relB, rb);
      float s = uBoatSpeed;
      float bowA = exp(-pow((alongB - (4.35 + 0.9 * s)) / (1.15 + 0.65 * s), 2.0)) * exp(-pow(latB / (1.25 + 0.55 * s), 2.0));
      float shoulderA = exp(-pow((abs(latB) - (1.5 + 0.22 * s)) / 0.55, 2.0))
        * smoothstep(4.4, 2.9, alongB) * smoothstep(-5.7, -3.6, alongB);
      float sternA = exp(-pow(latB / 1.85, 2.0)) * exp(-pow((alongB + 6.2) / 1.25, 2.0));
      float drive = (bowA * 1.05 + shoulderA * 0.55) * smoothstep(0.06, 0.5, s) + sternA * s * 0.55;
      float hullLace = smoothstep(0.4, 0.8, foamNoise + drive * 0.22);
      hullFoam = clamp(drive * (0.14 + 0.78 * hullLace), 0.0, 0.82);
    }

    // Persistent world-space foam map: residue left by breaking crests that drifts
    // with the wind and slowly dissipates instead of vanishing instantly.
    vec2 simUv = (vWorldPos.xz - uSimCenter) / uSimSize + 0.5;
    float simMask = step(0.002, simUv.x) * step(simUv.x, 0.998) * step(0.002, simUv.y) * step(simUv.y, 0.998);
    float simFoam = texture2D(uFoamSim, clamp(simUv, 0.002, 0.998)).r * simMask;
    float simLace = smoothstep(0.42, 0.82, foamNoise + 0.16);
    float simResp = smoothstep(0.2, 0.72, simFoam) * (0.14 + 0.55 * simLace) * 0.8;

    float foam = clamp(max(max(crestFoam, wakeFoam), max(hullFoam, simResp)), 0.0, 0.92);
    // Softens foam with distance to avoid shimmering and wide bands at the horizon
    foam *= 1.0 - smoothstep(900.0, 3000.0, dist);
    foam *= 1.0 - 0.72 * smoothstep(150.0, 680.0, dist);

    // The scene exposure is low (~0.18) to accommodate the HDR sky of Sky;
    // the foam needs stronger, neutral self-lighting to stay white.
    float foamNdotL = max(dot(Ng, L), 0.0);
    // The neutral floor scales with daylight so foam does not glow like snow at night
    float foamDay = clamp(0.28 + 0.85 * max(uAmbientColor.g, 0.0) + 0.55 * max(uSunColor.g, 0.0), 0.3, 1.2);
    vec3 foamLight = uAmbientColor * 1.95
      + uSunColor * (0.78 + 1.55 * foamNdotL)
      + vec3(1.25, 1.45, 1.3) * foamDay;
    vec3 foamCol = uFoamColor * foamLight;
    color = mix(color, foamCol, foam);

    // ---- Very light atmospheric haze at the horizon ----
    float haze = 1.0 - exp(-dist * uHaze);
    color = mix(color, uHorizonColor, haze * (1.0 - foam * 0.75));

    gl_FragColor = vec4(color, 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/* ------------------------------------------------------------------ */
/*  Wake trail (ring of points with age)                               */
/* ------------------------------------------------------------------ */

export class WakeTrail {
  constructor() {
    this.points = [];
    for (let i = 0; i < NUM_WAKE; i++) {
      this.points.push({ x: 0, z: 0, birth: -100, fx: 0, fz: 1, speed: 0, beam: 1.6, strength: 0, active: false });
    }
    this.cursor = 0;
    this.lastEmit = -100;
  }

  clear() {
    for (const p of this.points) {
      p.active = false;
      p.strength = 0;
    }
    this.cursor = 0;
    this.lastEmit = -100;
  }

  /** Pre-fills the wake as if the boat had already been sailing in a straight line. */
  seed(x, z, fx, fz, speed, beam, now) {
    const n = this.points.length;
    for (let i = 0; i < n; i++) {
      const p = this.points[i];
      const age = MAX_WAKE_AGE * (1 - i / (n - 1)) + 0.04;
      p.x = x - fx * speed * age;
      p.z = z - fz * speed * age;
      p.birth = now - age;
      p.fx = fx;
      p.fz = fz;
      p.speed = speed;
      p.beam = beam;
      p.strength = 1;
      p.active = true;
    }
    this.cursor = 0;
    this.lastEmit = now;
  }

  canEmit(now) {
    return now - this.lastEmit >= WAKE_INTERVAL;
  }

  emit(x, z, fx, fz, speed, beam, now) {
    const p = this.points[this.cursor];
    p.x = x;
    p.z = z;
    p.birth = now;
    p.fx = fx;
    p.fz = fz;
    p.speed = speed;
    p.beam = beam;
    p.strength = 1;
    p.active = true;
    this.cursor = (this.cursor + 1) % this.points.length;
    this.lastEmit = now;
  }

  updateUniforms(wakeP, wakeD, now, centerX, centerZ, speed) {
    let radius = 8;
    for (let i = 0; i < this.points.length; i++) {
      const p = this.points[i];
      const age = now - p.birth;
      const alive = p.active && p.strength > 0.01 && age >= 0 && age <= MAX_WAKE_AGE;
      const P = wakeP[i];
      const D = wakeD[i];
      if (alive) {
        P.set(p.x, p.z, Math.max(age, 0.0001), p.strength);
        D.set(p.fx, p.fz, p.speed, p.beam);
        // The reach must cover the entire wake (which extends behind the boat),
        // not just the immediate area around the stern.
        const distToCenter = Math.hypot(p.x - centerX, p.z - centerZ);
        const reach = p.beam + age * p.speed * 0.36 + age * 0.4 + 5.5;
        radius = Math.max(radius, distToCenter + reach);
      } else {
        P.set(0, 0, 1, 0);
        D.set(0, 1, 0, 0);
      }
    }
    return radius;
  }
}

/* ------------------------------------------------------------------ */
/*  Ocean                                                              */
/* ------------------------------------------------------------------ */

export function createOcean(renderer, textures) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const rtW = Math.min(1920, Math.max(640, Math.round(size.x * 0.9)));
  const rtH = Math.min(1080, Math.max(360, Math.round(size.y * 0.9)));

  const wakeP = [];
  const wakeD = [];
  for (let i = 0; i < NUM_WAKE; i++) {
    wakeP.push(new THREE.Vector4(0, 0, 1, 0));
    wakeD.push(new THREE.Vector4(0, 1, 0, 0));
  }

  const waveA = [];
  const waveB = [];
  for (let i = 0; i < NUM_WAVES; i++) {
    waveA.push(new THREE.Vector4(0, 1, 0.1, 0.05));
    waveB.push(new THREE.Vector4(0.5, 0, 1e7, 1e7));
  }

  const uniforms = {
    color: { value: null },
    tDiffuse: { value: null },
    textureMatrix: { value: null },
    uNormalMap: { value: textures.normalMap },
    uFoamMap: { value: textures.foamMap },
    uFoamSim: { value: null },
    uSimCenter: { value: new THREE.Vector2() },
    uSimSize: { value: 220 },
    uBoatPos: { value: new THREE.Vector2() },
    uBoatFwd: { value: new THREE.Vector2(0, 1) },
    uBoatSpeed: { value: 0 },
    uTime: { value: 0 },
    uWindDir: { value: new THREE.Vector2(-0.25, -0.968) },
    uSunDir: { value: new THREE.Vector3(0, 0.2, 1) },
    uSunColor: { value: new THREE.Color(1, 0.9, 0.8) },
    uAmbientColor: { value: new THREE.Color(0.3, 0.4, 0.5) },
    uDeepColor: { value: new THREE.Color(0.008, 0.05, 0.07) },
    uScatterColor: { value: new THREE.Color(0.1, 0.42, 0.36) },
    uFoamColor: { value: new THREE.Color(0.86, 0.9, 0.93) },
    uHorizonColor: { value: new THREE.Color(0.6, 0.65, 0.7) },
    uWaveHeight: { value: 1.6 },
    uWind: { value: 0.35 },
    uChop: { value: 0.6 },
    uDistortion: { value: 7.5 },
    uFoamThreshold: { value: 0.4 },
    uHaze: { value: 0.000075 },
    uWakeP: { value: wakeP },
    uWakeD: { value: wakeD },
    uWakeCenter: { value: new THREE.Vector2() },
    uWakeRadius: { value: 40 },
    uWaveA: { value: waveA },
    uWaveB: { value: waveB },
  };

  const shader = {
    name: 'OceanShader',
    uniforms,
    vertexShader: oceanVertexShader,
    fragmentShader: oceanFragmentShader,
  };

  const geometry = createOceanGeometry();
  const ocean = new Reflector(geometry, {
    clipBias: 0.025,
    textureWidth: rtW,
    textureHeight: rtH,
    shader,
    multisample: 4,
  });

  ocean.name = 'Ocean';
  ocean.frustumCulled = false;
  ocean.matrixAutoUpdate = true;
  ocean.renderOrder = 0;
  // The Reflector assumes the plane is in XY with local normal +Z; we rotate it to the XZ plane.
  ocean.rotation.x = -Math.PI / 2;

  const material = ocean.material;
  material.uniforms.uNormalMap.value = textures.normalMap;
  material.uniforms.uFoamMap.value = textures.foamMap;

  // Note: Reflector clones the received uniforms. You must write to the arrays
  // that actually belong to the material (not the original arrays passed in the shader).
  const gpuWaveA = material.uniforms.uWaveA.value;
  const gpuWaveB = material.uniforms.uWaveB.value;
  const gpuWakeP = material.uniforms.uWakeP.value;
  const gpuWakeD = material.uniforms.uWakeD.value;

  // ------------------------------------------------------------------
  //  Persistent foam simulation (ping-pong render targets)
  //  A 220 m world-space foam map follows the boat. Previously deposited foam
  //  is advected by the wind with a slow swirl, decays over several seconds,
  //  and fresh foam is generated wherever crests are breaking.
  // ------------------------------------------------------------------
  const SIM_SIZE = 220;
  const SIM_RES = 512;
  const makeSimTarget = () =>
    new THREE.WebGLRenderTarget(SIM_RES, SIM_RES, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
  const simTargets = [makeSimTarget(), makeSimTarget()];
  let simRead = 0;
  const simCenter = new THREE.Vector2();

  const simScene = new THREE.Scene();
  const simCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const simUniforms = {
    uPrev: { value: simTargets[0].texture },
    uFoamLace: { value: textures.foamMap },
    uWaveA: { value: gpuWaveA },
    uWaveB: { value: gpuWaveB },
    uTime: { value: 0 },
    uDt: { value: 0.016 },
    uCenter: { value: new THREE.Vector2() },
    uPrevCenter: { value: new THREE.Vector2() },
    uSize: { value: SIM_SIZE },
    uWaveHeight: { value: 1.6 },
    uWind: { value: 0.3 },
    uWindDir: { value: new THREE.Vector2(-0.25, -0.968) },
    uFoamThreshold: { value: 0.4 },
    uGen: { value: 0.32 },
    uDecay: { value: 0.3 },
  };
  const simMaterial = new THREE.ShaderMaterial({
    name: 'FoamSim',
    uniforms: simUniforms,
    depthTest: false,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uPrev;
      uniform sampler2D uFoamLace;
      uniform vec4 uWaveA[${NUM_WAVES}];
      uniform vec4 uWaveB[${NUM_WAVES}];
      uniform float uTime;
      uniform float uDt;
      uniform vec2 uCenter;
      uniform vec2 uPrevCenter;
      uniform float uSize;
      uniform float uWaveHeight;
      uniform float uWind;
      uniform vec2 uWindDir;
      uniform float uFoamThreshold;
      uniform float uGen;
      uniform float uDecay;
      varying vec2 vUv;

      void main() {
        vec2 world = uCenter + (vUv - 0.5) * uSize;

        // Advect yesterday's foam with the wind plus a slow rotational swirl
        vec2 drift = uWindDir * (0.25 + 0.6 * uWind) * uDt;
        vec2 swirl = vec2(
          sin(world.y * 0.115 + uTime * 0.32),
          cos(world.x * 0.105 - uTime * 0.27)
        ) * 0.13 * uDt;
        vec2 prevWorld = world - drift - swirl;
        vec2 prevUv = (prevWorld - uPrevCenter) / uSize + 0.5;
        float prev = 0.0;
        if (prevUv.x > 0.0 && prevUv.x < 1.0 && prevUv.y > 0.0 && prevUv.y < 1.0) {
          prev = texture2D(uPrev, prevUv).r;
        }
        prev *= exp(-uDt * uDecay);

        // Evaluate breaking crests at this world position (same wave field as the ocean)
        vec2 p = world;
        vec3 tangent = vec3(1.0, 0.0, 0.0);
        vec3 binormal = vec3(0.0, 0.0, 1.0);
        float h = 0.0;
        for (int i = 0; i < ${NUM_WAVES}; i++) {
          vec2 d = uWaveA[i].xy;
          float amp = uWaveA[i].z;
          float k = uWaveA[i].w;
          vec4 B = uWaveB[i];
          float q = amp * k;
          float f = k * dot(d, p) - B.x * uTime + B.y;
          float s = sin(f);
          float c = cos(f);
          h += amp * s;
          tangent += vec3(-d.x * d.x * q * s, d.x * q * c, -d.x * d.y * q * s);
          binormal += vec3(-d.x * d.y * q * s, d.y * q * c, -d.y * d.y * q * s);
        }
        float jac = tangent.x * binormal.z - tangent.z * binormal.x;
        float crest = smoothstep(-0.4, 0.95, h / max(uWaveHeight * 0.72, 0.25));
        float noise = texture2D(uFoamLace, p * 0.062 + uWindDir * uTime * 0.0075).r * 0.62
          + texture2D(uFoamLace, p * 0.148 + vec2(0.37, 0.11)).g * 0.38;
        float drive = (1.0 - jac) * 4.2 + crest * (0.045 + 0.14 * uWind) + (noise - 0.5) * 0.34;
        float breaking = smoothstep(uFoamThreshold, uFoamThreshold + 0.15, drive);
        float add = breaking * (0.35 + 0.65 * crest) * uGen * uDt;

        float foam = clamp(prev + add, 0.0, 1.0);
        gl_FragColor = vec4(foam, foam, foam, 1.0);
      }
    `,
  });
  const simQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), simMaterial);
  simQuad.frustumCulled = false;
  simScene.add(simQuad);

  // Clear both persistent-foam targets to zero
  {
    const prevTarget = renderer.getRenderTarget();
    for (const rt of simTargets) {
      renderer.setRenderTarget(rt);
      renderer.clear(true, false, false);
    }
    renderer.setRenderTarget(prevTarget);
  }
  material.uniforms.uFoamSim.value = simTargets[0].texture;
  material.uniforms.uSimCenter.value.copy(simCenter);
  material.uniforms.uSimSize.value = SIM_SIZE;

  function updateFoamSim(rendererRef, dt, time, centerX, centerZ) {
    const prev = simTargets[simRead];
    const next = simTargets[1 - simRead];
    simUniforms.uPrev.value = prev.texture;
    simUniforms.uFoamLace.value = textures.foamMap;
    simUniforms.uTime.value = time;
    simUniforms.uDt.value = Math.min(Math.max(dt, 0.0), 0.05);
    simUniforms.uCenter.value.set(centerX, centerZ);
    simUniforms.uPrevCenter.value.copy(simCenter);
    simUniforms.uWaveHeight.value = material.uniforms.uWaveHeight.value;
    simUniforms.uWind.value = material.uniforms.uWind.value;
    simUniforms.uWindDir.value.copy(material.uniforms.uWindDir.value);
    simUniforms.uFoamThreshold.value = material.uniforms.uFoamThreshold.value;

    const prevTarget = rendererRef.getRenderTarget();
    rendererRef.setRenderTarget(next);
    rendererRef.render(simScene, simCamera);
    rendererRef.setRenderTarget(prevTarget);

    simRead = 1 - simRead;
    simCenter.set(centerX, centerZ);
    material.uniforms.uFoamSim.value = next.texture;
    material.uniforms.uSimCenter.value.copy(simCenter);
    material.uniforms.uSimSize.value = SIM_SIZE;
  }

  let waves = [];

  function setSea(hs, windDir, windSpeedKn) {
    const windDirRad = windDir;
    waves = computeWaves(hs, windDirRad);
    for (let i = 0; i < NUM_WAVES; i++) {
      const w = waves[i];
      gpuWaveA[i].set(w.dirX, w.dirZ, w.amplitude, w.k);
      gpuWaveB[i].set(w.omega, w.phase, w.lodNear, w.lodFar);
    }
    material.uniforms.uWaveHeight.value = hs;
    material.uniforms.uWindDir.value.set(Math.sin(windDirRad), Math.cos(windDirRad));
    const u = THREE.MathUtils.clamp((windSpeedKn - 5) / 30, 0, 1);
    material.uniforms.uWind.value = u;
    material.uniforms.uChop.value = 0.55 + 0.55 * u;
    material.uniforms.uFoamThreshold.value = 0.412 - 0.018 * u - 0.006 * THREE.MathUtils.clamp(hs - 1.2, 0, 2.4);
  }

  function updateWake(wake, now, centerX, centerZ, speed) {
    const radius = wake.updateUniforms(gpuWakeP, gpuWakeD, now, centerX, centerZ, speed);
    material.uniforms.uWakeCenter.value.set(centerX, centerZ);
    material.uniforms.uWakeRadius.value = radius + 2.0;
  }

  function resize(widthPx, heightPx) {
    const w = Math.min(1920, Math.max(640, Math.round(widthPx * 0.9)));
    const h = Math.min(1080, Math.max(360, Math.round(heightPx * 0.9)));
    ocean.getRenderTarget().setSize(w, h);
  }

  return {
    mesh: ocean,
    material,
    uniforms: material.uniforms,
    getWaves: () => waves,
    setSea,
    sampleHeight: (x, z, t) => sampleHeight(waves, x, z, t),
    sampleWave: (x, z, t) => sampleWave(waves, x, z, t),
    updateWake,
    updateFoamSim,
    resize,
  };
}

import * as THREE from 'three';
import { Reflector } from 'three/addons/objects/Reflector.js';

/* ------------------------------------------------------------------ */
/*  Definição das ondas (Gerstner) — compartilhada entre GPU e CPU     */
/* ------------------------------------------------------------------ */

export const NUM_WAVES = 8;
export const NUM_WAKE = 30;
export const MAX_WAKE_AGE = 4.2;
export const WAKE_INTERVAL = 0.11;

const G = 9.81;
const TWO_PI = Math.PI * 2;

/**
 * Cada componente: direção relativa ao vento, comprimento de onda (m),
 * amplitude relativa e defasagem. A soma é normalizada para que `hs`
 * represente aproximadamente a altura significativa (Hs) em metros.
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

/** Altura da superfície em um ponto fixo do mundo (resolve o deslocamento horizontal de Gerstner). */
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
/*  Geometria radial — densa perto do barco, grossa no horizonte       */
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
      // O plano é construído em XY (como o Reflector espera) e depois rotacionado -90° em X.
      // Assim o normal local +Z vira +Y no mundo e o espelho planar fica em y = 0.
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
      // Após a rotação de -90° em X, este sentido deixa a normal para +Y no mundo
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
  uniform vec4 uWaveA[${NUM_WAVES}]; // xy = direção, z = amplitude, w = número de onda k
  uniform vec4 uWaveB[${NUM_WAVES}]; // x = frequência angular, y = fase, z/w = início/fim do LOD
  uniform float uTime;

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

    vec3 n = normalize(cross(binormal, tangent));
    float jac = tangent.x * binormal.z - tangent.z * binormal.x;

    // O deslocamento é calculado em eixos do mundo (x, y, z). A geometria local está
    // em XY com o mesh rotacionado -90° em X: mundo (x,y,z) => local (x,-z,y).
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

  uniform float uTime;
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

  uniform vec4 uWakeP[${NUM_WAKE}]; // x, z, idade, força
  uniform vec4 uWakeD[${NUM_WAKE}]; // direção (xz), velocidade, meia-boca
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

  // Normal detalhada em três escalas, com rotações e fluxo diferentes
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
    // Estrias alongadas no sentido do movimento das ondas (dão direcionalidade à espuma)
    float along = dot(p, w);
    float across = dot(p, wp);
    vec3 st = texture2D(uFoamMap, vec2(across * 0.27, along * 0.055) - vec2(0.0, uTime * 0.011)).rgb;
    return a.r * 0.4 + b.g * 0.24 + c.b * 0.14 + st.g * 0.22;
  }

  // A esteira é desenhada por SEGMENTOS entre emissões consecutivas (A mais antigo, B mais novo),
  // e não como manchas independentes. Assim o rastro acompanha fielmente a curva descrita pelo
  // barco: em curva, tanto o núcleo turbulento quanto os braços em V continuam contínuos e
  // permanecem no lugar depois que a popa passa, sem "girar" junto com o barco.
  float wakeField(vec2 p) {
    if (distance(p, uWakeCenter) >= uWakeRadius) return 0.0;
    float wake = 0.0;

    for (int i = 0; i < ${NUM_WAKE}; i++) {
      int j = i + 1;
      if (j >= ${NUM_WAKE}) j = 0;

      vec4 PA = uWakeP[i];
      vec4 PB = uWakeP[j];
      if (PA.w <= 0.002 || PB.w <= 0.002) continue;

      // A emissão mais nova tem idade menor. Isso também descarta o par que cruza o fim do anel.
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

      // Núcleo turbulento: cápsula ao longo do segmento, alargando e dissipando com a idade
      float core = 1.0 - smoothstep(cw * 0.1, cw, dist);
      core *= exp(-age * 0.42);

      // Braços em V (~19,5°): duas faixas contínuas deslocadas lateralmente ao longo do caminho
      float armD = (abs(lat) - armLat) / armW;
      float arm = exp(-armD * armD);
      arm *= exp(-age * 0.56);
      arm *= clamp(speed / 6.5, 0.0, 1.0);

      // Em curva, o braço interno se comprime e se dissolve; só o braço externo permanece forte.
      // O sentido da curva vem da diferença entre as proas gravadas nas duas emissões do segmento.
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

    // ---- Reflexo planar (céu, sol, nuvens e barco) com distorção ----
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

    // ---- Corpo d'água: profundidade + espalhamento subsuperficial ----
    float crest = smoothstep(-0.4, 0.95, vHeight / max(uWaveHeight * 0.72, 0.25));
    vec3 body = uDeepColor * (uAmbientColor * 0.95 + uSunColor * NdotL * 0.85);

    float towardSun = clamp(dot(V, -L), 0.0, 1.0);
    vec3 sssDir = normalize(-L + N * vec3(0.55));
    float sss = pow(clamp(dot(V, sssDir), 0.0, 1.0), 3.0) * 0.62;
    sss += pow(towardSun, 6.0) * 0.3;
    sss *= 0.35 + 0.65 * crest;
    sss *= smoothstep(-0.08, 0.1, L.y + 0.06);
    body += uScatterColor * uSunColor * sss * 1.5;

    // Sombra suave causada pela inclinação da onda (sensação de volume)
    body *= mix(0.72, 1.0, smoothstep(0.35, 0.95, Ng.y));

    vec3 color = mix(body, reflection, fresnel);

    // ---- Brilho especular do sol (glitter) ----
    vec3 H = normalize(V + L);
    float NdotH = clamp(dot(N, H), 0.0, 1.0);
    float sunUp = smoothstep(-0.045, 0.06, L.y);
    float tight = pow(NdotH, 1400.0) * 9.0;
    float medium = pow(NdotH, 190.0) * 0.32;
    float broad = pow(NdotH, 28.0) * 0.04;
    vec3 specular = uSunColor * (tight + medium + broad * (0.3 + 0.7 * towardSun)) * sunUp;
    color += specular * (0.55 + 0.45 * uWind);

    // ---- Espuma: cristas quebrando + esteira do barco ----
    float foamNoise = foamTexture(vWorldPos.xz);

    float foldAmt = 1.0 - vFold;
    float breakDrive = foldAmt * 4.2
      + crest * (0.045 + 0.14 * uWind)
      + (foamNoise - 0.5) * 0.34;
    float breaking = smoothstep(uFoamThreshold, uFoamThreshold + 0.15, breakDrive);
    float lace = smoothstep(0.5, 0.86, foamNoise);
    float crestFoam = breaking * (0.16 + 0.78 * lace);

    // Espuma residual nos vales em mares agitados
    crestFoam += (1.0 - smoothstep(0.42, 0.8, foamNoise)) * smoothstep(0.45, 0.95, uWind) * 0.07;

    float wake = wakeField(vWorldPos.xz);
    // Quebra a mancha contínua da esteira em um rendado de espuma com falhas
    float wakeLace = smoothstep(0.52, 0.9, foamNoise + wake * 0.035);
    float wakeFoam = clamp(wake * (0.06 + 0.96 * wakeLace), 0.0, 0.86);

    float foam = clamp(max(crestFoam, wakeFoam), 0.0, 0.9);
    // Suaviza a espuma com a distância para evitar cintilação e faixas largas no horizonte
    foam *= 1.0 - smoothstep(900.0, 3000.0, dist);
    foam *= 1.0 - 0.72 * smoothstep(150.0, 680.0, dist);

    // A exposição da cena é baixa (~0,18) para acomodar o céu HDR do Sky;
    // a espuma precisa de luz própria mais forte e neutra para continuar branca.
    float foamNdotL = max(dot(Ng, L), 0.0);
    vec3 foamLight = uAmbientColor * 1.95
      + uSunColor * (0.78 + 1.55 * foamNdotL)
      + vec3(1.25, 1.45, 1.3);
    vec3 foamCol = uFoamColor * foamLight;
    color = mix(color, foamCol, foam);

    // ---- Névoa atmosférica muito leve no horizonte ----
    float haze = 1.0 - exp(-dist * uHaze);
    color = mix(color, uHorizonColor, haze * (1.0 - foam * 0.75));

    gl_FragColor = vec4(color, 1.0);

    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/* ------------------------------------------------------------------ */
/*  Rastro da esteira (anel de pontos com idade)                       */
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

  /** Pré-preenche a esteira como se o barco já viesse navegando em linha reta. */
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
        // O alcance precisa cobrir toda a esteira (que se estende para trás do barco),
        // e não apenas o entorno imediato da popa.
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
/*  Oceano                                                             */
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
  // O Reflector assume que o plano está em XY com normal local +Z; rotacionamos para o plano XZ.
  ocean.rotation.x = -Math.PI / 2;

  const material = ocean.material;
  material.uniforms.uNormalMap.value = textures.normalMap;
  material.uniforms.uFoamMap.value = textures.foamMap;

  // Atenção: o Reflector clona os uniforms recebidos. É preciso escrever nos arrays
  // que realmente pertencem ao material (e não nos arrays originais passados no shader).
  const gpuWaveA = material.uniforms.uWaveA.value;
  const gpuWaveB = material.uniforms.uWaveB.value;
  const gpuWakeP = material.uniforms.uWakeP.value;
  const gpuWakeD = material.uniforms.uWakeD.value;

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
    material.uniforms.uFoamThreshold.value = 0.407 - 0.022 * u - 0.008 * THREE.MathUtils.clamp(hs - 1.2, 0, 2.4);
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
    resize,
  };
}

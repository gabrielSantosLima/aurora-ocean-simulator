import * as THREE from 'three';

/**
 * GPU spectral ocean — Tessendorf FFT synthesis with three cascades.
 *
 * Each cascade keeps a 256 x 256 initial spectrum h0(k) generated on the CPU from
 * wind-sea JONSWAP + a swell JONSWAP lobe with directional spreading. Every frame a
 * spectrum pass evolves h(k,t) into bit-reversed order and a single separable
 * inverse FFT per cascade produces one RGBA texture:
 *   R = height, G = horizontal displacement X, B = horizontal displacement Z
 *
 * The two complex pairs needed for (height, Dx) and (Dz, spare) are packed into the
 * XY and ZW halves of the same RGBA texture: the radix-2 butterflies are linear, so
 * the same twiddle and pairing apply to both pairs simultaneously. That halves the
 * number of FFT passes compared with running two IFFTs per cascade.
 *
 * The FFT is a decimation-in-time algorithm. The spectrum pass writes the frequency
 * samples in bit-reversed order so the butterfly passes can run without a separate
 * bit-reversal step; rows are transformed first, then columns. Twiddle factors come
 * from a 256-entry cos/sin lookup texture instead of per-pixel trigonometry.
 */

export const FFT_SIZE = 256;
const FFT_LOG2 = 8;
export const FFT_CASCADES = 3;

// Patch sizes with non-commensurate ratios (approx. 3.08 and 3.0) so the tiled
// patterns of the three cascades do not line up and repeat visibly.
export const FFT_PATCH_SIZES = [415.0, 138.3, 46.1];
const CHOPPINESS = [0.95, 0.82, 0.62];
// Per-cascade display weights applied to (height, Dx, Dz) in the ocean vertex shader.
export const FFT_DISP_WEIGHTS = [1.0, 0.9, 0.55];
const G = 9.81;
const TWO_PI = Math.PI * 2;

const LN_GAMMA_WIND = Math.log(2.8);
const LN_GAMMA_SWELL = Math.log(3.6);
// Wavelength bands (metres) where each cascade partition is non-zero
const CASCADE_BANDS = [
  [35, 200],
  [7, 60],
  [0.22, 16],
];
// Signed frequency index and its square for every texel of a 256 grid
const K_SIGNED = new Float32Array(FFT_SIZE);
const K_SQUARED = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  const k = i < FFT_SIZE / 2 ? i : i - FFT_SIZE;
  K_SIGNED[i] = k;
  K_SQUARED[i] = k * k;
}

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

// Unit-variance Gaussian pairs for every active mode, keyed by wind direction.
// Which modes are active depends only on the direction (cascade bands and the
// directional lobes), not on wind speed, so changing the wind speed reuses the
// same random field instead of drawing ~125k new Gaussian pairs every time.
let gaussCache = null;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianPair(rnd) {
  let u = 0;
  let v = 0;
  while (u === 0) u = rnd();
  while (v === 0) v = rnd();
  const mag = Math.sqrt(-2 * Math.log(u));
  return [mag * Math.cos(TWO_PI * v), mag * Math.sin(TWO_PI * v)];
}

/**
 * JONSWAP shape without pow(): inv5 is omega^-5 and lnGamma is ln(gamma).
 * Identical to omega^-5 * exp(-1.25 (peak/omega)^4) * gamma^r.
 */
function jonswapFast(omega, inv5, omegaPeak, lnGamma) {
  const sigma = omega <= omegaPeak ? 0.07 : 0.09;
  const d = (omega - omegaPeak) / (sigma * omegaPeak);
  const r = Math.exp(-0.5 * d * d);
  const ratio2 = (omegaPeak * omegaPeak) / (omega * omega);
  return inv5 * Math.exp(-1.25 * ratio2 * ratio2 + r * lnGamma);
}

/**
 * Cascade partition of unity by wavelength (metres). Long swell lives in cascade 0,
 * wind sea is shared between cascades 0/1, and chop/capillary waves live in 2.
 */
function cascadeWeight(cascade, lambda) {
  if (cascade === 0) return smoothstep(35, 60, lambda) * (1 - smoothstep(150, 200, lambda));
  if (cascade === 1) return smoothstep(7, 12, lambda) * (1 - smoothstep(40, 60, lambda));
  return smoothstep(0.22, 0.5, lambda) * (1 - smoothstep(9, 16, lambda));
}

/**
 * Generates h0(k) for all cascades from wind-sea + swell spectra.
 * Variance is normalised so that E[h^2] = (Hs / 4)^2, which makes the wave-height
 * slider meaningful for the FFT ocean as well.
 *
 * Only k-modes inside a cascade's wavelength band are evaluated, and the partition
 * weights of neighbouring cascades are only consulted inside the two narrow overlap
 * bands, so most of the 65,536 modes per cascade cost one sqrt and two compares.
 */
function buildInitialSpectra(hs, windDir, windKn, swellFraction) {
  const N = FFT_SIZE;
  const targetVariance = (hs / 4) * (hs / 4);
  const U10 = Math.max(2.0, windKn * 0.514444);

  // Wind sea: JONSWAP peak wavelength, capped to live in cascade 0
  const lambdaWind = Math.min(140, Math.max(8, 0.875 * U10 * U10));
  const omegaWind = Math.sqrt((G * TWO_PI) / lambdaWind);
  const omegaWind2 = omegaWind * omegaWind;
  const spreadWind = 8.0;

  // Distant swell: long, narrow and angled relative to the local wind
  const lambdaSwell = 112.0;
  const omegaSwell = Math.sqrt((G * TWO_PI) / lambdaSwell);
  const omegaSwell2 = omegaSwell * omegaSwell;
  const spreadSwell = 22.0;
  const swellDir = windDir - 0.42;
  const swellWeight = Math.min(0.65, Math.max(0.25, swellFraction));

  const windX = Math.sin(windDir);
  const windZ = Math.cos(windDir);
  const swellX = Math.sin(swellDir);
  const swellZ = Math.cos(swellDir);

  const cascades = FFT_PATCH_SIZES.map((size) => ({
    size,
    re: new Float32Array(N * N),
    im: new Float32Array(N * N),
  }));

  const reuseGauss = gaussCache !== null && gaussCache.windDir === windDir && gaussCache.swell === swellWeight;
  if (!reuseGauss) {
    gaussCache = {
      windDir,
      swell: swellWeight,
      cascades: FFT_PATCH_SIZES.map(() => ({
        wRe: new Float32Array(N * N),
        wIm: new Float32Array(N * N),
        sRe: new Float32Array(N * N),
        sIm: new Float32Array(N * N),
      })),
    };
  }
  const rnd = reuseGauss ? null : mulberry32(0x5ea0f7);

  let varianceWind = 0;
  let varianceSwell = 0;

  for (let c = 0; c < FFT_CASCADES; c++) {
    const L = FFT_PATCH_SIZES[c];
    const dk = TWO_PI / L;
    const dk2 = dk * dk;
    const lo = CASCADE_BANDS[c][0];
    const hi = CASCADE_BANDS[c][1];
    const cas = cascades[c];
    const gauss = gaussCache.cascades[c];

    for (let iy = 0; iy < N; iy++) {
      const kzIndex = K_SIGNED[iy];
      const kzSq = K_SQUARED[iy];
      for (let ix = 0; ix < N; ix++) {
        const kk = K_SQUARED[ix] + kzSq;
        if (kk < 1e-10) continue;
        const rootKK = Math.sqrt(kk);
        // wavelength = 2*pi / k = L / sqrt(kk)
        const lambda = L / rootKK;
        if (lambda <= lo || lambda >= hi) continue;

        const wc = cascadeWeight(c, lambda);
        if (wc <= 1e-5) continue;
        let wSum = wc;
        if (lambda > 35 && lambda < 60) {
          if (c !== 0) wSum += cascadeWeight(0, lambda);
          if (c !== 1) wSum += cascadeWeight(1, lambda);
        }
        if (lambda > 7 && lambda < 16) {
          if (c !== 1) wSum += cascadeWeight(1, lambda);
          if (c !== 2) wSum += cascadeWeight(2, lambda);
        }
        const w = wc / wSum;

        const kx = K_SIGNED[ix] * dk;
        const kz = kzIndex * dk;
        const k = rootKK * dk;
        const invK = 1 / k;
        const omega = Math.sqrt(G * k);
        const invOmega = 1 / omega;
        const inv5 = invOmega * invOmega * invOmega * invOmega * invOmega;
        // jacobian = G / (2 omega) / k
        const base = (G * 0.5 * invOmega * invK) * dk2 * w;

        let dir = 0.5 * (1 + (kx * windX + kz * windZ) * invK);
        dir = dir > 0 ? dir : 0;
        const dir2 = dir * dir;
        const dir4 = dir2 * dir2;
        const sW = jonswapFast(omega, inv5, omegaWind, LN_GAMMA_WIND) * base * dir4 * dir4;

        let dirS = 0.5 * (1 + (kx * swellX + kz * swellZ) * invK);
        dirS = dirS > 0 ? dirS : 0;
        const sS = jonswapFast(omega, inv5, omegaSwell, LN_GAMMA_SWELL) * base * Math.pow(dirS, spreadSwell);

        const idx = iy * N + ix;
        cas.re[idx] = sW;
        cas.im[idx] = sS;
        varianceWind += sW;
        varianceSwell += sS;
        if (!reuseGauss) {
          // Draw in the same order as the original implementation (cascade, mode,
          // wind sea then swell) so the realisation is reproducible.
          if (sW > 0) {
            const p = gaussianPair(rnd);
            gauss.wRe[idx] = p[0];
            gauss.wIm[idx] = p[1];
          }
          if (sS > 0) {
            const p = gaussianPair(rnd);
            gauss.sRe[idx] = p[0];
            gauss.sIm[idx] = p[1];
          }
        }
      }
    }
  }

  // Convert raw shape weights into normalised Gaussian amplitudes.
  // Wind sea and swell superpose with independent random phases.
  const totalWind = varianceWind > 0 ? (targetVariance * (1 - swellWeight)) / varianceWind : 0;
  const totalSwell = varianceSwell > 0 ? (targetVariance * swellWeight) / varianceSwell : 0;

  const h0Data = [];
  let realisedVariance = 0;

  for (let c = 0; c < FFT_CASCADES; c++) {
    const cas = cascades[c];
    const gauss = gaussCache.cascades[c];
    const data = new Float32Array(N * N * 4);
    for (let i = 0; i < N * N; i++) {
      const sW = cas.re[i];
      const sS = cas.im[i];
      if (sW === 0 && sS === 0) continue;
      let re = 0;
      let im = 0;
      if (sW > 0) {
        const amp = Math.sqrt(sW * totalWind);
        re += gauss.wRe[i] * amp;
        im += gauss.wIm[i] * amp;
      }
      if (sS > 0) {
        const amp = Math.sqrt(sS * totalSwell);
        re += gauss.sRe[i] * amp;
        im += gauss.sIm[i] * amp;
      }
      realisedVariance += re * re + im * im;
      const o = i * 4;
      data[o] = re;
      data[o + 1] = im;
      data[o + 2] = 0;
      data[o + 3] = 1;
    }
    h0Data.push(data);
  }

  // Rescale the actual realisation to hit the target variance exactly
  const fix = realisedVariance > 0 ? Math.sqrt(targetVariance / realisedVariance) : 1;
  if (Math.abs(fix - 1) > 1e-4) {
    for (const data of h0Data) {
      for (let i = 0; i < data.length; i += 4) {
        data[i] *= fix;
        data[i + 1] *= fix;
      }
    }
  }

  return h0Data;
}

const fullscreenVertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const spectrumFragment = /* glsl */ `
  uniform sampler2D uH0;
  uniform float uTime;
  uniform float uSize;
  uniform float uChoppiness;
  varying vec2 vUv;

  int bitReverse8(int v) {
    int r = 0;
    for (int i = 0; i < 8; i++) {
      r = r * 2 + (v - (v / 2) * 2);
      v = v / 2;
    }
    return r;
  }

  int signedIndex(int i) {
    return i < 128 ? i : i - 256;
  }

  vec2 fetchH0(int nx, int ny) {
    return texture2D(uH0, (vec2(float(nx), float(ny)) + 0.5) / 256.0).rg;
  }

  void main() {
    // Destination pixel is in bit-reversed order; bit reversal is its own inverse,
    // so the source frequency index is simply the bit reversal of this pixel.
    int ox = int(gl_FragCoord.x);
    int oy = int(gl_FragCoord.y);
    int nx = bitReverse8(ox);
    int ny = bitReverse8(oy);

    int kxi = signedIndex(nx);
    int kyi = signedIndex(ny);
    float kx = float(kxi) * 6.283185307179586 / uSize;
    float kz = float(kyi) * 6.283185307179586 / uSize;
    float invK = inversesqrt(max(kx * kx + kz * kz, 1e-12));
    float k = 1.0 / invK;

    vec2 H = vec2(0.0);
    if (k > 1e-5) {
      float omega = sqrt(9.81 * k);
      float c = cos(omega * uTime);
      float s = sin(omega * uTime);

      vec2 hk = fetchH0(nx, ny);
      int negx = 256 - nx;
      if (negx >= 256) negx -= 256;
      int negy = 256 - ny;
      if (negy >= 256) negy -= 256;
      vec2 hneg = fetchH0(negx, negy);

      // h(k,t) = h0(k) exp(i w t) + conj(h0(-k)) exp(-i w t)
      vec2 t1 = vec2(hk.x * c - hk.y * s, hk.x * s + hk.y * c);
      vec2 t2 = vec2(hneg.x * c - hneg.y * s, -hneg.x * s - hneg.y * c);
      H = t1 + t2;
    }

    // Packed spectrum for ONE inverse FFT per cascade:
    //   xy = (H, c1 * Im H)  -> after IFFT: (height, Dx)
    //   zw = (c2 * Im H, -c2 * Re H) -> after IFFT: (Dz, spare)
    // with Dx_hat = -i (kx/k) choppiness H and Dz_hat = -i (kz/k) choppiness H.
    float scale = uChoppiness * invK; // invK = 1/k
    float c1 = scale * kx;
    float c2 = scale * kz;
    gl_FragColor = vec4(H.x, c1 * H.y, c2 * H.y, -c2 * H.x);
  }
`;

const fftStageFragment = /* glsl */ `
  uniform sampler2D uInput;
  uniform sampler2D uTwiddle;
  uniform int uHalf;
  uniform int uLen;
  uniform int uAxis; // 0 = row FFT (x), 1 = column FFT (y)
  varying vec2 vUv;

  vec2 cmul(vec2 a, vec2 b) {
    return vec2(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x);
  }

  vec4 fetchSample(int a, int o) {
    vec2 idx = uAxis == 0 ? vec2(float(a), float(o)) : vec2(float(o), float(a));
    return texture2D(uInput, (idx + 0.5) / 256.0);
  }

  void main() {
    int i = uAxis == 0 ? int(gl_FragCoord.x) : int(gl_FragCoord.y);
    int o = uAxis == 0 ? int(gl_FragCoord.y) : int(gl_FragCoord.x);

    int base = (i / uLen) * uLen;
    int inGroup = i - base;
    bool high = inGroup >= uHalf;
    int partner = high ? i - uHalf : i + uHalf;
    int k = high ? inGroup - uHalf : inGroup;

    // Inverse DFT with +i exponent. The twiddle for angle 2*pi*k/uLen lives at
    // index k * (256 / uLen) of the 256-entry cos/sin lookup texture.
    int tw = k * (256 / uLen);
    vec2 w = texture2D(uTwiddle, (vec2(float(tw), 0.0) + 0.5) / vec2(256.0, 1.0)).rg;

    vec4 own = fetchSample(i, o);
    vec4 pair = fetchSample(partner, o);
    vec4 a = high ? pair : own; // lower half: xy = pair A, zw = pair B
    vec4 b = high ? own : pair; // upper half
    vec2 wbA = cmul(w, b.xy);
    vec2 wbB = cmul(w, b.zw);
    vec2 resA = high ? a.xy - wbA : a.xy + wbA;
    vec2 resB = high ? a.zw - wbB : a.zw + wbB;
    gl_FragColor = vec4(resA, resB);
  }
`;

/**
 * Creates the GPU FFT ocean engine.
 */
export function createFFTOcean(renderer) {
  const N = FFT_SIZE;
  const quadScene = new THREE.Scene();
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const quadGeometry = new THREE.PlaneGeometry(2, 2);
  const quad = new THREE.Mesh(quadGeometry, null);
  quad.frustumCulled = false;
  quadScene.add(quad);

  const makeWorkTarget = () =>
    new THREE.WebGLRenderTarget(N, N, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

  const makeOutputTarget = () =>
    new THREE.WebGLRenderTarget(N, N, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.RepeatWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
    });

  // Twiddle lookup: cos/sin(2*pi*j/256) for j = 0..255 (4 KB, nearest filtered)
  const twiddleData = new Float32Array(256 * 4);
  for (let j = 0; j < 256; j++) {
    const a = (TWO_PI * j) / 256;
    twiddleData[j * 4] = Math.cos(a);
    twiddleData[j * 4 + 1] = Math.sin(a);
    twiddleData[j * 4 + 2] = 0;
    twiddleData[j * 4 + 3] = 1;
  }
  const twiddleTexture = new THREE.DataTexture(twiddleData, 256, 1, THREE.RGBAFormat, THREE.FloatType);
  twiddleTexture.minFilter = twiddleTexture.magFilter = THREE.NearestFilter;
  twiddleTexture.wrapS = twiddleTexture.wrapT = THREE.ClampToEdgeWrapping;
  twiddleTexture.generateMipmaps = false;
  twiddleTexture.needsUpdate = true;

  const spectrumUniforms = {
    uH0: { value: null },
    uTime: { value: 0 },
    uSize: { value: 1 },
    uChoppiness: { value: 1 },
  };
  const spectrumMaterial = new THREE.ShaderMaterial({
    name: 'FFTOceanSpectrum',
    uniforms: spectrumUniforms,
    vertexShader: fullscreenVertex,
    fragmentShader: spectrumFragment,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });

  const fftUniforms = {
    uInput: { value: null },
    uTwiddle: { value: twiddleTexture },
    uHalf: { value: 1 },
    uLen: { value: 2 },
    uAxis: { value: 0 },
  };
  const fftMaterial = new THREE.ShaderMaterial({
    name: 'FFTOceanFFTStage',
    uniforms: fftUniforms,
    vertexShader: fullscreenVertex,
    fragmentShader: fftStageFragment,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });

  // Tiny 4-pixel sampling pass: returns the displayed FFT surface (height and
  // horizontal displacement) at four world positions so the boat physics can ride
  // the same spectral surface that the ocean vertex shader renders.
  const sampleRT = new THREE.WebGLRenderTarget(4, 1, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  });
  const sampleUniforms = {
    uT0: { value: null },
    uT1: { value: null },
    uT2: { value: null },
    uSize: { value: new THREE.Vector3(FFT_PATCH_SIZES[0], FFT_PATCH_SIZES[1], FFT_PATCH_SIZES[2]) },
    uWeight: { value: new THREE.Vector3(FFT_DISP_WEIGHTS[0], FFT_DISP_WEIGHTS[1], FFT_DISP_WEIGHTS[2]) },
    uP0: { value: new THREE.Vector2() },
    uP1: { value: new THREE.Vector2() },
    uP2: { value: new THREE.Vector2() },
    uP3: { value: new THREE.Vector2() },
  };
  const sampleMaterial = new THREE.ShaderMaterial({
    name: 'FFTOceanSurfaceProbe',
    uniforms: sampleUniforms,
    vertexShader: fullscreenVertex,
    fragmentShader: /* glsl */ `
      uniform sampler2D uT0;
      uniform sampler2D uT1;
      uniform sampler2D uT2;
      uniform vec3 uSize;
      uniform vec3 uWeight;
      uniform vec2 uP0;
      uniform vec2 uP1;
      uniform vec2 uP2;
      uniform vec2 uP3;
      varying vec2 vUv;
      void main() {
        int i = int(gl_FragCoord.x);
        vec2 p = i == 0 ? uP0 : (i == 1 ? uP1 : (i == 2 ? uP2 : uP3));
        vec3 t0 = texture2D(uT0, p / uSize.x).rgb;
        vec3 t1 = texture2D(uT1, p / uSize.y).rgb;
        vec3 t2 = texture2D(uT2, p / uSize.z).rgb;
        vec3 v = t0 * uWeight.x + t1 * uWeight.y + t2 * uWeight.z;
        gl_FragColor = vec4(v, 1.0);
      }
    `,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
  const sampleReadback = new Uint16Array(16);
  const halfToFloat = (h) => {
    const sign = (h & 0x8000) >> 15;
    const exp = (h & 0x7c00) >> 10;
    const frac = h & 0x03ff;
    if (exp === 0) return (sign ? -1 : 1) * Math.pow(2, -14) * (frac / 1024);
    if (exp === 31) return frac ? NaN : (sign ? -1 : 1) * Infinity;
    return (sign ? -1 : 1) * Math.pow(2, exp - 15) * (1 + frac / 1024);
  };

  const cascades = FFT_PATCH_SIZES.map((size, index) => {
    const h0Texture = new THREE.DataTexture(new Float32Array(N * N * 4), N, N, THREE.RGBAFormat, THREE.FloatType);
    h0Texture.wrapS = h0Texture.wrapT = THREE.ClampToEdgeWrapping;
    h0Texture.minFilter = h0Texture.magFilter = THREE.NearestFilter;
    h0Texture.generateMipmaps = false;
    h0Texture.needsUpdate = true;
    return {
      index,
      size,
      choppiness: CHOPPINESS[index],
      h0Texture,
      work: [makeWorkTarget(), makeWorkTarget()],
      out: makeOutputTarget(),
    };
  });

  let currentTime = 0;
  // Initial spectra only depend on the wind shape; h0 scales linearly with Hs, so a
  // wave-height-only change rescales the cached arrays instead of rebuilding them.
  let spectrumCache = null;

  function setConditions({ hs, windDir, windKn, swell = 0.45 }) {
    const targetHs = Math.max(0.05, hs);
    const c = spectrumCache;
    if (c && c.windDir === windDir && c.windKn === windKn && c.swell === swell) {
      if (c.hs === targetHs) return;
      // h0 scales linearly with Hs: rescale the cached arrays instead of rebuilding
      const k = targetHs / c.hs;
      for (const data of c.data) {
        for (let i = 0; i < data.length; i += 4) {
          data[i] *= k;
          data[i + 1] *= k;
        }
      }
      c.hs = targetHs;
    } else {
      spectrumCache = { hs: targetHs, windDir, windKn, swell, data: buildInitialSpectra(targetHs, windDir, windKn, swell) };
    }
    for (let i = 0; i < cascades.length; i++) {
      const tex = cascades[i].h0Texture;
      tex.image.data.set(spectrumCache.data[i]);
      tex.needsUpdate = true;
    }
  }

  function renderQuad(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCamera);
  }

  function runIFFT(cas) {
    // Spectrum pre-pass in bit-reversed order into work[0]
    spectrumUniforms.uH0.value = cas.h0Texture;
    spectrumUniforms.uTime.value = currentTime;
    spectrumUniforms.uSize.value = cas.size;
    spectrumUniforms.uChoppiness.value = cas.choppiness;
    const work = cas.work;
    renderQuad(spectrumMaterial, work[0]);

    let src = 0;
    for (let axis = 0; axis < 2; axis++) {
      fftUniforms.uAxis.value = axis;
      for (let stage = 0; stage < FFT_LOG2; stage++) {
        const half = 1 << stage;
        fftUniforms.uInput.value = work[src].texture;
        fftUniforms.uHalf.value = half;
        fftUniforms.uLen.value = half * 2;
        const isLast = axis === 1 && stage === FFT_LOG2 - 1;
        const target = isLast ? cas.out : work[1 - src];
        renderQuad(fftMaterial, target);
        if (!isLast) src = 1 - src;
      }
    }
  }

  function update(time) {
    currentTime = time;
    const previousTarget = renderer.getRenderTarget();
    for (const cas of cascades) runIFFT(cas);
    renderer.setRenderTarget(previousTarget);
  }

  // Latest resolved probe results, decoded in place to avoid per-frame allocations
  const latestSurface = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  let probeInFlight = false;
  let asyncProbeAvailable = true;

  function decodeSurface(buf) {
    for (let i = 0; i < 4; i++) {
      const o = i * 4;
      const dst = latestSurface[i];
      dst[0] = halfToFloat(buf[o]);
      dst[1] = halfToFloat(buf[o + 1]);
      dst[2] = halfToFloat(buf[o + 2]);
    }
  }

  /**
   * Queues an asynchronous probe of the displayed FFT surface at four world-space
   * points. The result (height and horizontal displacement, matching the ocean
   * vertex shader's cascade weights) becomes available through `sampleSurface()`
   * roughly one frame later, without stalling the render pipeline.
   */
  function requestSurfaceProbe(points) {
    if (probeInFlight) return;
    for (let i = 0; i < 4; i++) {
      sampleUniforms['uP' + i].value.set(points[i][0], points[i][1]);
    }
    sampleUniforms.uT0.value = cascades[0].out.texture;
    sampleUniforms.uT1.value = cascades[1].out.texture;
    sampleUniforms.uT2.value = cascades[2].out.texture;
    const previousTarget = renderer.getRenderTarget();
    renderQuad(sampleMaterial, sampleRT);
    renderer.setRenderTarget(previousTarget);
    probeInFlight = true;

    if (asyncProbeAvailable) {
      // PIXEL_PACK_BUFFER copy is ordered in the GL command stream, so later
      // re-renders of sampleRT cannot affect this readback.
      renderer
        .readRenderTargetPixelsAsync(sampleRT, 0, 0, 4, 1, sampleReadback)
        .then((buf) => {
          decodeSurface(buf);
          probeInFlight = false;
        })
        .catch(() => {
          asyncProbeAvailable = false;
          probeInFlight = false;
        });
    } else {
      renderer.readRenderTargetPixels(sampleRT, 0, 0, 4, 1, sampleReadback);
      decodeSurface(sampleReadback);
      probeInFlight = false;
    }
  }

  /** Latest resolved probe results: four [height, dispX, dispZ] triples (reused array). */
  function sampleSurface() {
    return latestSurface;
  }

  return {
    size: N,
    patchSizes: FFT_PATCH_SIZES,
    cascades,
    setConditions,
    update,
    requestSurfaceProbe,
    sampleSurface,
    get textures() {
      return cascades.map((c) => c.out.texture);
    },
  };
}

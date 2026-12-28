import * as THREE from 'three';

/**
 * GPU spectral ocean — Tessendorf FFT synthesis with three cascades.
 *
 * Each cascade keeps a 256 x 256 initial spectrum h0(k) generated on the CPU from
 * wind-sea JONSWAP + a swell JONSWAP lobe with directional spreading. Every frame a
 * spectrum pass evolves h(k,t), then two separable inverse FFTs produce:
 *   A = (height, horizontal displacement X)
 *   B = (horizontal displacement Z, spare)
 *
 * The FFT is a radix-2 decimation-in-time algorithm. The spectrum pass writes the
 * frequency samples in bit-reversed order so the butterfly passes can run without a
 * separate bit-reversal step; rows are transformed first, then columns. The inverse
 * transform uses the +i exponent: h(x,t) = sum_k H(k,t) exp(i k.x).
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

const smoothstep = (a, b, x) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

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

/** JONSWAP frequency spectrum (shape only; normalised later by measured variance). */
function jonswap(omega, omegaPeak, gamma) {
  if (omega <= 1e-5) return 0;
  const sigma = omega <= omegaPeak ? 0.07 : 0.09;
  const r = Math.exp(-((omega - omegaPeak) * (omega - omegaPeak)) / (2 * sigma * sigma * omegaPeak * omegaPeak));
  const ratio = omegaPeak / omega;
  return Math.pow(omega, -5) * Math.exp(-1.25 * ratio * ratio * ratio * ratio) * Math.pow(gamma, r);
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
 */
function buildInitialSpectra(hs, windDir, windKn, swellFraction) {
  const N = FFT_SIZE;
  const targetVariance = (hs / 4) * (hs / 4);
  const U10 = Math.max(2.0, windKn * 0.514444);

  // Wind sea: Pierson-Moskowitz / JONSWAP peak wavelength, capped to live in cascade 0
  const lambdaWind = Math.min(140, Math.max(8, 0.875 * U10 * U10));
  const omegaWind = Math.sqrt((G * TWO_PI) / lambdaWind);
  const gammaWind = 2.8;
  const spreadWind = 8.0;

  // Distant swell: long, narrow and angled relative to the local wind
  const lambdaSwell = 112.0;
  const omegaSwell = Math.sqrt((G * TWO_PI) / lambdaSwell);
  const gammaSwell = 3.6;
  const spreadSwell = 22.0;
  const swellDir = windDir - 0.42;
  const swellWeight = Math.min(0.65, Math.max(0.25, swellFraction));

  const windVec = [Math.sin(windDir), Math.cos(windDir)];
  const swellVec = [Math.sin(swellDir), Math.cos(swellDir)];

  const cascades = FFT_PATCH_SIZES.map((size) => ({
    size,
    re: new Float32Array(N * N),
    im: new Float32Array(N * N),
  }));

  let varianceWind = 0;
  let varianceSwell = 0;

  for (let c = 0; c < FFT_CASCADES; c++) {
    const L = FFT_PATCH_SIZES[c];
    const dk = TWO_PI / L;
    const cas = cascades[c];
    for (let iy = 0; iy < N; iy++) {
      const kyIndex = iy < N / 2 ? iy : iy - N;
      const kz = kyIndex * dk;
      for (let ix = 0; ix < N; ix++) {
        const kxIndex = ix < N / 2 ? ix : ix - N;
        const kx = kxIndex * dk;
        const k2 = kx * kx + kz * kz;
        if (k2 < 1e-10) continue;
        const k = Math.sqrt(k2);
        const lambda = TWO_PI / k;
        // Partition of unity across cascades: the weights always sum to one, so each
        // wavelength belongs to exactly one (or a smooth blend of two) cascades.
        const w0 = cascadeWeight(0, lambda);
        const w1 = cascadeWeight(1, lambda);
        const w2 = cascadeWeight(2, lambda);
        const wSum = w0 + w1 + w2;
        if (wSum <= 1e-4) continue;
        const w = (c === 0 ? w0 : c === 1 ? w1 : w2) / wSum;
        if (w <= 1e-5) continue;
        const omega = Math.sqrt(G * k);

        // 2D wavenumber spectrum weight: S(omega) * domega/dk / k * dk^2 * partition
        const jacobian = G / (2 * omega) / k;
        const base = jacobian * dk * dk * w;
        const cosW = (kx * windVec[0] + kz * windVec[1]) / k;
        const cosS = (kx * swellVec[0] + kz * swellVec[1]) / k;
        const dirW = Math.pow(Math.max(0, 0.5 * (1 + cosW)), spreadWind);
        const dirS = Math.pow(Math.max(0, 0.5 * (1 + cosS)), spreadSwell);

        const sW = jonswap(omega, omegaWind, gammaWind) * base * dirW;
        const sS = jonswap(omega, omegaSwell, gammaSwell) * base * dirS;

        const idx = iy * N + ix;
        // Store the squared weights; random amplitudes are applied once the total
        // energy of each component is known.
        cas.re[idx] = sW;
        cas.im[idx] = sS;
        varianceWind += sW;
        varianceSwell += sS;
      }
    }
  }

  // Convert raw shape weights into normalised Gaussian amplitudes.
  // Use independent random phases per component so wind sea and swell superpose.
  const rnd = mulberry32(0x5ea0f7);
  const totalWind = varianceWind > 0 ? (targetVariance * (1 - swellWeight)) / varianceWind : 0;
  const totalSwell = varianceSwell > 0 ? (targetVariance * swellWeight) / varianceSwell : 0;

  const h0Data = [];
  let realisedVariance = 0;

  for (let c = 0; c < FFT_CASCADES; c++) {
    const cas = cascades[c];
    const data = new Float32Array(N * N * 4);
    for (let i = 0; i < N * N; i++) {
      const sW = cas.re[i];
      const sS = cas.im[i];
      let re = 0;
      let im = 0;
      if (sW > 0) {
        const [gr, gi] = gaussianPair(rnd);
        const amp = Math.sqrt(sW * totalWind);
        re += gr * amp;
        im += gi * amp;
      }
      if (sS > 0) {
        const [gr, gi] = gaussianPair(rnd);
        const amp = Math.sqrt(sS * totalSwell);
        re += gr * amp;
        im += gi * amp;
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
  uniform int uMode; // 0 => (height, Dx), 1 => (Dz, 0)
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
    float k = sqrt(kx * kx + kz * kz);

    vec2 H = vec2(0.0);
    if (k > 1e-6) {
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

    vec4 outv = vec4(0.0);
    if (uMode == 0) {
      // A = (h, Dx), Dx_hat = -i * (kx / k) * choppiness * H
      float c1 = uChoppiness * kx / max(k, 1e-6);
      outv = vec4(H.x, c1 * H.y, -c1 * H.x, 1.0);
    } else {
      // B = (Dz, 0), Dz_hat = -i * (kz / k) * choppiness * H
      float c2 = uChoppiness * kz / max(k, 1e-6);
      outv = vec4(c2 * H.y, -c2 * H.x, 0.0, 1.0);
    }
    gl_FragColor = outv;
  }
`;

const fftStageFragment = /* glsl */ `
  uniform sampler2D uInput;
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

    // Inverse DFT with +i exponent
    float angle = 6.283185307179586 * float(k) / float(uLen);
    vec2 w = vec2(cos(angle), sin(angle));

    vec4 own = fetchSample(i, o);
    vec4 pair = fetchSample(partner, o);
    vec2 a = high ? pair.xy : own.xy; // lower half
    vec2 b = high ? own.xy : pair.xy; // upper half
    vec2 wb = cmul(w, b);
    vec2 res = high ? a - wb : a + wb;
    gl_FragColor = vec4(res, 0.0, 1.0);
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

  const makeOutputTarget = () => {
    const rt = new THREE.WebGLRenderTarget(N, N, {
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
    return rt;
  };

  const spectrumUniforms = {
    uH0: { value: null },
    uTime: { value: 0 },
    uSize: { value: 1 },
    uChoppiness: { value: 1 },
    uMode: { value: 0 },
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
    uA0: { value: null },
    uA1: { value: null },
    uA2: { value: null },
    uB0: { value: null },
    uB1: { value: null },
    uB2: { value: null },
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
      uniform sampler2D uA0;
      uniform sampler2D uA1;
      uniform sampler2D uA2;
      uniform sampler2D uB0;
      uniform sampler2D uB1;
      uniform sampler2D uB2;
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
        float h = texture2D(uA0, p / uSize.x).r * uWeight.x
          + texture2D(uA1, p / uSize.y).r * uWeight.y
          + texture2D(uA2, p / uSize.z).r * uWeight.z;
        float dx = texture2D(uA0, p / uSize.x).g * uWeight.x
          + texture2D(uA1, p / uSize.y).g * uWeight.y
          + texture2D(uA2, p / uSize.z).g * uWeight.z;
        float dz = texture2D(uB0, p / uSize.x).r * uWeight.x
          + texture2D(uB1, p / uSize.y).r * uWeight.y
          + texture2D(uB2, p / uSize.z).r * uWeight.z;
        gl_FragColor = vec4(h, dx, dz, 1.0);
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
      workA: [makeWorkTarget(), makeWorkTarget()],
      workB: [makeWorkTarget(), makeWorkTarget()],
      outA: makeOutputTarget(),
      outB: makeOutputTarget(),
    };
  });

  let currentTime = 0;

  function setConditions({ hs, windDir, windKn, swell = 0.45 }) {
    const spectra = buildInitialSpectra(Math.max(0.05, hs), windDir, windKn, swell);
    for (let c = 0; c < cascades.length; c++) {
      const tex = cascades[c].h0Texture;
      tex.image.data.set(spectra[c]);
      tex.needsUpdate = true;
    }
  }

  function renderQuad(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(quadScene, quadCamera);
  }

  function runIFFT(cas, mode, outTarget) {
    // Spectrum pre-pass in bit-reversed order into work[0]
    spectrumUniforms.uH0.value = cas.h0Texture;
    spectrumUniforms.uTime.value = currentTime;
    spectrumUniforms.uSize.value = cas.size;
    spectrumUniforms.uChoppiness.value = cas.choppiness;
    spectrumUniforms.uMode.value = mode;
    const work = mode === 0 ? cas.workA : cas.workB;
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
        const target = isLast ? outTarget : work[1 - src];
        renderQuad(fftMaterial, target);
        if (!isLast) src = 1 - src;
      }
    }
  }

  function update(time) {
    currentTime = time;
    const previousTarget = renderer.getRenderTarget();
    for (const cas of cascades) {
      runIFFT(cas, 0, cas.outA);
      runIFFT(cas, 1, cas.outB);
    }
    renderer.setRenderTarget(previousTarget);
  }

  let latestSurface = [[0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let probeInFlight = false;
  let asyncProbeAvailable = true;

  function decodeSurface(buf) {
    const out = [];
    for (let i = 0; i < 4; i++) {
      const o = i * 4;
      out.push([halfToFloat(buf[o]), halfToFloat(buf[o + 1]), halfToFloat(buf[o + 2])]);
    }
    return out;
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
    for (let c = 0; c < 3; c++) {
      sampleUniforms['uA' + c].value = cascades[c].outA.texture;
      sampleUniforms['uB' + c].value = cascades[c].outB.texture;
    }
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
          latestSurface = decodeSurface(buf);
          probeInFlight = false;
        })
        .catch(() => {
          asyncProbeAvailable = false;
          probeInFlight = false;
        });
    } else {
      renderer.readRenderTargetPixels(sampleRT, 0, 0, 4, 1, sampleReadback);
      latestSurface = decodeSurface(sampleReadback);
      probeInFlight = false;
    }
  }

  /** Latest resolved probe results: four [height, dispX, dispZ] triples. */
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
    get texturesA() {
      return cascades.map((c) => c.outA.texture);
    },
    get texturesB() {
      return cascades.map((c) => c.outB.texture);
    },
  };
}

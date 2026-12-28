import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

const clamp = THREE.MathUtils.clamp;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

/** Sun direction as a function of the hour (6h = sunrise, 12h = zenith, 18h = sunset). */
function solarVector(hour, target) {
  const u = (hour - 6) / 12;
  const elev = clamp(52 * Math.sin(Math.PI * u), -12, 62) * THREE.MathUtils.DEG2RAD;
  // +azimuth puts the sun on the left side of the chase camera (which looks toward +Z).
  // The arc is kept within ~26 degrees so the sun stays in frame during golden hour and dusk.
  const az = clamp((hour - 12) / 6, -1, 1) * 0.95 * 27 * THREE.MathUtils.DEG2RAD;
  target.set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev));
  return target;
}

/**
 * Moon direction obeying the day/night cycle: the moon rises opposite the setting
 * sun at 18:00, crosses the night sky (low arc, peaking at 13 degrees at midnight)
 * and sets at 06:00. During the day it stays below the horizon.
 */
function lunarVector(hour, target) {
  const sinceSunset = (((hour - 18) % 24) + 24) % 24; // 0 at 18:00, 12 at 06:00
  const nightProgress = sinceSunset / 12; // 0..1 while the moon is up, >1 during the day
  if (nightProgress > 1) {
    target.set(0, -1, 0);
    return target;
  }
  const elev = 13 * Math.sin(Math.PI * nightProgress) * THREE.MathUtils.DEG2RAD;
  // Rises front-right, culminates dead ahead at midnight, sets front-left at dawn
  const az = (-36 + 72 * nightProgress) * THREE.MathUtils.DEG2RAD;
  target.set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev));
  return target;
}

/**
 * The Sky addon (r188) composites clouds over the sun disc, which can cover the
 * sun with a grey blotch. We open a small angular clearing around the sun so the
 * HDR disc remains visible through the clouds.
 */
function patchSkyShaders(skyMesh) {
  const mat = skyMesh.material;
  let shader = mat.fragmentShader;
  const marker = 'float alpha = ( 1.0 - exp( -densitySum * stepSigma ) ) * horizonFade;';
  if (shader.includes(marker) && !shader.includes('AURORA_SUN_GAP')) {
    shader = shader.replace(
      marker,
      `${marker}
      // AURORA_SUN_GAP: small clearing around the sun (roughly 1.3 to 2.8 degrees),
      // mostly sealed once heavy overcast takes over
      alpha *= 1.0 - 0.97 * ( 1.0 - 0.88 * clamp( uAuroraOvercast, 0.0, 1.0 ) ) * smoothstep( 0.9988, 0.99975, cosTheta );`
    );
  }

  // Heavy weather: the direct sun disc and its forward-scatter glow are
  // extinguished before the clouds are composited over the sky.
  const sunMarker = 'vec3 texColor = skyInscatter + L0 * 0.04 + sundiscColor;';
  if (shader.includes(sunMarker) && !shader.includes('AURORA_OVERCAST')) {
    shader = shader.replace(
      sunMarker,
      `// AURORA_OVERCAST: heavy weather extinguishes the direct sun disc and its glow
      float auroraOver = clamp( uAuroraOvercast, 0.0, 1.0 );
      float auroraClear = 1.0 - auroraOver;
      vec3 texColor = skyInscatter * mix( 1.0, 0.42, auroraOver ) + L0 * 0.04 * auroraClear + sundiscColor * auroraClear * auroraClear;`
    );
  }

  // Overcast also hides the direct sun from the cloud layer: without this the
  // silver lining around the sun is still bright enough to blow out the storm sky.
  const cloudMarker = 'vec3 cloudColor = ( skyAmbientTop * heightBounce + sunColor * scatter ) * dayFactor;';
  if (shader.includes(cloudMarker) && !shader.includes('AURORA_OVERCAST_CLOUD')) {
    shader = shader.replace(
      cloudMarker,
      `vec3 cloudColor = ( skyAmbientTop * heightBounce + sunColor * scatter * ( 1.0 - 0.92 * clamp( uAuroraOvercast, 0.0, 1.0 ) ) ) * dayFactor; // AURORA_OVERCAST_CLOUD`
    );
  }

  // Color grade: warmer golden horizon and deeper blue zenith, with a touch
  // of extra saturation before tone mapping.
  if (!shader.includes('uniform float uAuroraWarmth;')) {
    shader = shader.replace(
      'uniform float mieDirectionalG;',
      'uniform float mieDirectionalG;\n\t\tuniform float uAuroraWarmth;\n\t\tuniform float uAuroraStorm;\n\t\tuniform float uAuroraNight;\n\t\tuniform float uAuroraOvercast;\n\t\tuniform float uAuroraFlash;'
    );
  }
  const outMarker = 'gl_FragColor = vec4( texColor, 1.0 );';
  if (shader.includes(outMarker) && !shader.includes('AURORA_GRADE')) {
    shader = shader.replace(
      outMarker,
      `// AURORA_GRADE: more saturated and contrasty golden hour
      float auroraLum = dot( texColor, vec3( 0.2126, 0.7152, 0.0722 ) );
      texColor = mix( vec3( auroraLum ), texColor, 1.3 );
      float auroraLow = 1.0 - smoothstep( 0.015, 0.34, direction.y );
      float auroraHigh = smoothstep( 0.1, 0.62, direction.y );
      float auroraW = clamp( uAuroraWarmth, 0.0, 1.0 );
      texColor *= mix( vec3( 1.0 ), vec3( 1.2, 0.85, 0.63 ), auroraLow * auroraW );
      texColor *= mix( vec3( 1.0 ), vec3( 0.77, 0.92, 1.22 ), auroraHigh * auroraW );
      // Storm: drain the sunset warmth, then grade cooler and darker
      float auroraStormK = clamp( uAuroraStorm, 0.0, 1.0 );
      float auroraOverK = clamp( uAuroraOvercast, 0.0, 1.0 );
      float auroraLum2 = dot( texColor, vec3( 0.2126, 0.7152, 0.0722 ) );
      texColor = mix( texColor, vec3( auroraLum2 ), 0.82 * auroraOverK );
      // Soft-compress the remaining HDR glow so the storm horizon never clips to white
      float overClip = auroraLum2 / ( 1.0 + auroraLum2 * 0.6 );
      texColor *= mix( 1.0, overClip / max( auroraLum2, 0.0001 ), auroraOverK );
      texColor *= mix( vec3( 1.0 ), vec3( 0.52, 0.58, 0.69 ), auroraStormK );
      // Night: deep navy tint so the sky never turns pitch black
      texColor += vec3( 0.016, 0.03, 0.07 ) * clamp( uAuroraNight, 0.0, 1.0 );
      // Lightning: cold sheet-lightning that lights the cloud deck from inside
      float flashUp = smoothstep( -0.03, 0.22, direction.y );
      texColor += vec3( 0.62, 0.74, 1.0 ) * clamp( uAuroraFlash, 0.0, 1.3 ) * flashUp;
      gl_FragColor = vec4( texColor, 1.0 );`
    );
  }

  if (shader !== mat.fragmentShader) {
    mat.fragmentShader = shader;
    mat.needsUpdate = true;
  }
  mat.uniforms.uAuroraWarmth = { value: 0.8 };
  mat.uniforms.uAuroraStorm = { value: 0 };
  mat.uniforms.uAuroraNight = { value: 0 };
  mat.uniforms.uAuroraOvercast = { value: 0 };
  mat.uniforms.uAuroraFlash = { value: 0 };
}

/**
 * Procedural star field on the upper hemisphere, faded in only during the night.
 * The points follow the active camera so they behave as if they were at infinity.
 */
function createStars() {
  const count = 700;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const sizes = new Float32Array(count);
  const phases = new Float32Array(count);
  let seed = 20261228;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const y = 0.015 + rnd() * 0.985; // upper hemisphere only
    const a = rnd() * Math.PI * 2;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    positions[i * 3] = Math.cos(a) * r * 7600;
    positions[i * 3 + 1] = y * 7600;
    positions[i * 3 + 2] = Math.sin(a) * r * 7600;

    const brightness = 0.6 + Math.pow(rnd(), 2.0) * 0.85;
    const tint = rnd();
    // Mostly cool white stars, with a few warm ones
    const cr = (tint > 0.8 ? 1.0 : 0.82) * brightness;
    const cg = (tint > 0.8 ? 0.86 : 0.9) * brightness;
    const cb = (tint > 0.8 ? 0.7 : 1.0) * brightness;
    colors[i * 3] = cr;
    colors[i * 3 + 1] = cg;
    colors[i * 3 + 2] = cb;

    sizes[i] = 1.6 + Math.pow(rnd(), 4.0) * 3.0;
    phases[i] = rnd() * Math.PI * 2;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('aColor', new THREE.BufferAttribute(colors, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));
  geo.setAttribute('aPhase', new THREE.BufferAttribute(phases, 1));

  const uniforms = {
    uOpacity: { value: 0 },
    uTime: { value: 0 },
    uPixelRatio: { value: Math.min(window.devicePixelRatio || 1, 2) },
  };

  const material = new THREE.ShaderMaterial({
    name: 'AuroraStars',
    uniforms,
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aSize;
      attribute float aPhase;
      uniform float uTime;
      uniform float uPixelRatio;
      varying vec3 vColor;
      varying float vTwinkle;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = aSize * uPixelRatio;
        vColor = aColor;
        vTwinkle = 0.8 + 0.2 * sin(uTime * 1.6 + aPhase * 5.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      varying vec3 vColor;
      varying float vTwinkle;
      void main() {
        vec2 p = gl_PointCoord - 0.5;
        float d = length(p);
        if (d > 0.5) discard;
        float glow = smoothstep(0.5, 0.02, d);
        float a = glow * uOpacity * vTwinkle;
        if (a < 0.004) discard;
        gl_FragColor = vec4(vColor, a);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.AdditiveBlending,
    toneMapped: true,
  });

  const mesh = new THREE.Points(geo, material);
  mesh.name = 'Stars';
  mesh.frustumCulled = false;
  mesh.renderOrder = 1;
  mesh.visible = false;
  return mesh;
}

export function createEnvironment(renderer, scene) {
  const sky = new Sky();
  sky.name = 'Sky';
  sky.scale.setScalar(50000);
  sky.frustumCulled = false;
  scene.add(sky);
  patchSkyShaders(sky);

  // Dedicated copy used to capture the PMREM environment map
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.scale.setScalar(50000);
  envScene.add(envSky);
  patchSkyShaders(envSky);

  const pmrem = new THREE.PMREMGenerator(renderer);
  let envTarget = null;

  // Directional light (sun) with shadows
  const sunLight = new THREE.DirectionalLight(0xfff0dd, 3.2);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.left = -9.5;
  sunLight.shadow.camera.right = 9.5;
  sunLight.shadow.camera.top = 9.5;
  sunLight.shadow.camera.bottom = -9.5;
  sunLight.shadow.camera.near = 1;
  sunLight.shadow.camera.far = 95;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.025;
  sunLight.shadow.radius = 2.2;
  scene.add(sunLight);
  scene.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight(0xb9d5ff, 0x0a2530, 0.85);
  scene.add(hemiLight);

  // Cool moonlight fill, only active once the sun has set
  const moonLight = new THREE.DirectionalLight(0xa9c4ff, 0);
  scene.add(moonLight);
  scene.add(moonLight.target);

  // ------------------------------------------------------------------
  //  Moon: a procedural billboard at infinity (camera-locked, depth-tested)
  //  with maria, craters, a gibbous phase and a soft cool halo. Because it
  //  lives in the scene, the planar ocean reflection picks it up for free.
  // ------------------------------------------------------------------
  const moonUniforms = {
    uMoonDir: { value: new THREE.Vector3(-0.255, 0.174, 0.951).normalize() },
    uDiscExtent: { value: Math.tan(THREE.MathUtils.degToRad(1.28)) },
    uMoonColor: { value: new THREE.Color().setRGB(0.8, 0.88, 1.0) },
    uMoonIntensity: { value: 1.8 },
    uHaloStrength: { value: 0.6 },
  };

  const moonMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2, 2),
    new THREE.ShaderMaterial({
      name: 'AuroraMoon',
      uniforms: moonUniforms,
      vertexShader: /* glsl */ `
        uniform vec3 uMoonDir;
        uniform float uDiscExtent;
        varying vec2 vMoonPos;
        void main() {
          // Moon-space coordinates in [-2.6, 2.6]; the disc occupies radius <= 1
          vMoonPos = position.xy * 2.6;
          // Place the moon at infinity, always 8.5 km from the active camera
          vec3 center = cameraPosition + normalize(uMoonDir) * 8500.0;
          vec4 mv = viewMatrix * vec4(center, 1.0);
          mv.xy += vMoonPos * (8500.0 * uDiscExtent);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uMoonColor;
        uniform float uMoonIntensity;
        uniform float uHaloStrength;
        varying vec2 vMoonPos;

        float hash21(vec2 p) {
          p = fract(p * vec2(123.34, 345.45));
          p += dot(p, p + 34.345);
          return fract(p.x * p.y);
        }

        float vnoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
            mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }

        float fbm(vec2 p) {
          float amp = 0.5;
          float sum = 0.0;
          for (int i = 0; i < 4; i++) {
            sum += amp * vnoise(p);
            p = p * 2.03 + vec2(17.3, 9.1);
            amp *= 0.5;
          }
          return sum;
        }

        void main() {
          vec2 uv = vMoonPos;
          float r = length(uv);
          if (r > 2.6) discard;

          // Crisp lunar disc with a thin anti-aliased rim
          float disc = 1.0 - smoothstep(0.972, 1.0, r);
          float z = sqrt(max(1.0 - r * r, 0.0));

          // Surface: broad dark maria, fine noise and tiny crater specks
          float m1 = fbm(uv * 1.8 + vec2(3.1, 1.7));
          float m2 = fbm(uv * 1.3 + vec2(8.4, 2.3));
          float maria = smoothstep(0.46, 0.64, m2);
          float detail = fbm(uv * 6.0 + vec2(1.3, 6.1));
          float albedo = 0.8 + (m1 - 0.5) * 0.34 + (detail - 0.5) * 0.24;
          albedo = mix(albedo, albedo * 0.42, maria * 0.95);
          float speck = smoothstep(0.7, 0.9, vnoise(uv * 13.0 + 4.0));
          albedo -= speck * 0.13;
          // A few brighter ray craters add character to the disc
          float rays = smoothstep(0.62, 0.8, vnoise(uv * 4.5 + vec2(12.0, 5.0))) * 0.14;
          albedo += rays;

          // Gibbous phase: sunlight arriving from the left, toward the sun
          vec3 n = vec3(uv, z);
          vec3 lightDir = normalize(vec3(-0.5, 0.2, 0.84));
          float lit = smoothstep(-0.08, 0.18, dot(n, lightDir));
          float limb = 0.55 + 0.45 * pow(z, 0.5);
          float discShade = disc * albedo * (lit * 0.95 + 0.05) * limb;

          // Soft halo fading before the quad edge; keep it mostly outside the disc
          // so the lunar surface is not washed out by its own glow.
          float halo = exp(-max(r - 1.0, 0.0) * 4.6) * (1.0 - smoothstep(1.85, 2.58, r));
          halo *= 1.0 - disc * 0.72;

          vec3 col = uMoonColor * uMoonIntensity * (discShade + halo * uHaloStrength * 0.55);
          gl_FragColor = vec4(col, 1.0);

          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
      toneMapped: true,
    })
  );
  moonMesh.name = 'Moon';
  moonMesh.frustumCulled = false;
  moonMesh.renderOrder = 2;
  scene.add(moonMesh);

  const stars = createStars();
  scene.add(stars);

  // Auxiliary colors
  const lowSunColor = new THREE.Color('#ff8a45');
  const highSunColor = new THREE.Color('#fff4e2');
  const hemiLow = new THREE.Color('#8d7d9c');
  const hemiHigh = new THREE.Color('#b9d6ff');
  const hemiGroundLow = new THREE.Color('#122430');
  const hemiGroundHigh = new THREE.Color('#2c5560');

  const deepDay = new THREE.Color().setRGB(0.008, 0.058, 0.078);
  const deepGold = new THREE.Color().setRGB(0.011, 0.034, 0.05);
  const deepStorm = new THREE.Color().setRGB(0.012, 0.028, 0.034);
  const scatterDay = new THREE.Color().setRGB(0.045, 0.46, 0.4);
  const scatterGold = new THREE.Color().setRGB(0.16, 0.36, 0.29);
  const scatterStorm = new THREE.Color().setRGB(0.065, 0.23, 0.22);
  const horizonDay = new THREE.Color().setRGB(0.55, 0.72, 0.98);
  const horizonGold = new THREE.Color().setRGB(1.05, 0.5, 0.25);
  const horizonNight = new THREE.Color().setRGB(0.035, 0.055, 0.11);
  // Heavy weather palette: cold grey sky light, sea horizon and a neutral sun
  const stormHemi = new THREE.Color('#9db0c6');
  const stormHorizon = new THREE.Color().setRGB(0.2, 0.245, 0.31);
  const stormSun = new THREE.Color().setRGB(0.74, 0.8, 0.88);
  const mieStorm = new THREE.Color().setRGB(0.76, 0.83, 0.92);
  const flashTint = new THREE.Color().setRGB(0.42, 0.52, 0.74);
  const flashHemi = new THREE.Color().setRGB(0.62, 0.72, 0.95);

  const state = {
    hour: 17.15,
    cloud: 0.5,
    windKn: 14,
    waveHs: 1.8,
  };

  const look = {
    sunDir: new THREE.Vector3(0, 0.2, 1),
    sunColor: new THREE.Color(1, 0.8, 0.6),
    ambientColor: new THREE.Color(0.4, 0.45, 0.55),
    deepColor: new THREE.Color(),
    scatterColor: new THREE.Color(),
    foamColor: new THREE.Color(0.8, 0.85, 0.89),
    horizonColor: new THREE.Color(),
    exposure: 0.58,
    lowSun: 0,
    day: 1,
    night: 0,
    storm: 0,
    windNorm: 0.3,
    sunDisc: 1,
    flash: 0,
  };

  // Base look values used to apply transient lightning flashes on top
  const baseAmbient = new THREE.Color();
  const baseHorizon = new THREE.Color();
  const baseHemiColor = new THREE.Color();
  let baseHemiIntensity = 1;

  const moonDir = new THREE.Vector3(0, -1, 0);
  let skyTime = 0;
  let envDirty = true;
  let envLastChange = 0;

  function syncEnvSky() {
    const dst = envSky.material.uniforms;
    const src = sky.material.uniforms;
    dst.sunPosition.value.copy(src.sunPosition.value);
    dst.rayleigh.value = src.rayleigh.value;
    dst.mieCoefficient.value = src.mieCoefficient.value;
    dst.mieDirectionalG.value = src.mieDirectionalG.value;
    dst.mieColor.value.copy(src.mieColor.value);
    dst.mieAlbedo.value.copy(src.mieAlbedo.value);
    dst.cloudCoverage.value = Math.min(1, src.cloudCoverage.value + 0.04);
    dst.cloudDensity.value = src.cloudDensity.value;
    dst.cloudElevation.value = src.cloudElevation.value;
    dst.cloudScale.value = src.cloudScale.value;
    dst.cloudSpeed.value = 0;
    dst.time.value = skyTime;
    dst.sunSize.value = src.sunSize.value;
    dst.showSunDisc.value = 0;
    dst.pixelAngle.value = 0.01;
    dst.uAuroraWarmth.value = src.uAuroraWarmth.value;
    dst.uAuroraStorm.value = src.uAuroraStorm.value;
    dst.uAuroraNight.value = src.uAuroraNight.value;
    dst.uAuroraOvercast.value = src.uAuroraOvercast.value;
    dst.uAuroraFlash.value = 0; // flashes are a transient, never baked into the PMREM
  }

  function refreshEnvironment() {
    syncEnvSky();
    const target = pmrem.fromScene(envScene, 0.035, 1, 80000, { size: 256 });
    if (envTarget) envTarget.dispose();
    envTarget = target;
    scene.environment = target.texture;
  }

  function recompute() {
    const { hour, cloud, windKn, waveHs } = state;
    solarVector(hour, look.sunDir);
    lunarVector(hour, moonDir);
    const el = look.sunDir.y;

    const day = smoothstep(-0.08, 0.2, el);
    const lowSun = 1 - smoothstep(0.035, 0.4, el);
    const noon = smoothstep(0.32, 0.78, el);
    // Night factor: zero while the sun is above the horizon, full once it has set.
    const night = 1 - smoothstep(-0.085, -0.005, el);
    const deepNight = smoothstep(-0.105, -0.2, el);
    const windNorm = clamp((windKn - 5) / 30, 0, 1);
    const storm = clamp((windKn - 17) / 15, 0, 1) * 0.6 + clamp((waveHs - 2.2) / 1.4, 0, 1) * 0.4;

    look.day = day;
    look.lowSun = lowSun;
    look.night = night;
    look.storm = storm;
    look.windNorm = windNorm;

    // ---------------- Sky ----------------
    const u = sky.material.uniforms;
    u.sunPosition.value.copy(look.sunDir);
    u.rayleigh.value = lerp(2.35, 1.9, noon) + lowSun * 0.2 - storm * 0.5;
    u.mieCoefficient.value = lerp(0.0068, 0.0048, noon) + lowSun * 0.0012 + storm * 0.005;
    u.mieDirectionalG.value = 0.81;
    u.mieColor.value.setRGB(0.72, 0.84, 1.0);
    // Warm Mie albedo: aerosols scatter golden light near the horizon; grey in storms
    u.mieAlbedo.value.setRGB(1.0, 0.78, 0.5).lerp(mieStorm, storm * 0.85);
    u.cloudCoverage.value = clamp(cloud + storm * 0.08, 0, 0.96);
    u.cloudDensity.value = Math.min(1.5, 0.78 + cloud * 0.14 + storm * 0.42);
    u.cloudElevation.value = 0.37 + storm * 0.08;
    u.cloudScale.value = 0.000155;
    // Slow drift: roughly 30x slower than before (clouds used to cross the sky in seconds)
    u.cloudSpeed.value = 0.00004;
    u.sunSize.value = 1.25;
    u.showSunDisc.value = 1; // HDR sun disc from Sky (the CSS vignette no longer dims it)
    u.uAuroraWarmth.value = clamp(0.55 + lowSun * 0.32, 0, 1) * (1 - 0.85 * storm);
    u.uAuroraStorm.value = clamp(storm * 0.97, 0, 1);
    u.uAuroraNight.value = clamp(night * (1 - storm * 0.35), 0, 1);
    u.uAuroraOvercast.value = smoothstep(0.08, 0.85, storm);
    u.uAuroraFlash.value = 0;

    // ---------------- Moon (night only, following the lunar arc) ----------------
    moonUniforms.uMoonDir.value.copy(moonDir);
    moonMesh.visible = night > 0.003 && moonDir.y > 0.0;
    moonUniforms.uMoonIntensity.value = night * (2.3 + 0.5 * deepNight) * (1 - storm * 0.22);
    moonUniforms.uHaloStrength.value = 0.85 * night;

    // Stars fade in with night and are veiled by clouds and storm
    const starFade = night * (1 - storm * 0.8) * (1 - clamp(cloud, 0, 1) * 0.55);
    stars.visible = starFade > 0.008;
    stars.material.uniforms.uOpacity.value = starFade * 0.95;

    // ---------------- Lights ----------------
    // Sky's HDR atmosphere uses a low exposure (~0.17); direct lights are
    // calibrated to keep the boat well modeled within that range.
    look.sunColor.copy(lowSunColor).lerp(highSunColor, smoothstep(0.02, 0.48, el)).lerp(stormSun, storm * 0.7);
    sunLight.color.copy(look.sunColor);
    sunLight.intensity = 11.0 * smoothstep(-0.06, 0.19, el) * (1 - storm * 0.74);

    hemiLight.color.copy(hemiLow).lerp(hemiHigh, smoothstep(0.0, 0.45, el)).lerp(stormHemi, storm * 0.72);
    hemiLight.groundColor.copy(hemiGroundLow).lerp(hemiGroundHigh, day);
    hemiLight.intensity = (lerp(1.4, 2.8, day) + storm * 0.62) * (1 - storm * 0.06);
    // Moonlight fills the boat and waves with a cool tint after dark
    moonLight.intensity = night * lerp(1.5, 2.2, deepNight) * (1 - storm * 0.3);
    moonLight.color.setRGB(0.62, 0.74, 1.0);
    scene.environmentIntensity = 0.72;

    // ---------------- Ocean look ----------------
    look.deepColor.copy(deepDay).lerp(deepGold, lowSun).lerp(deepStorm, storm * 0.85);
    look.scatterColor.copy(scatterDay).lerp(scatterGold, lowSun).lerp(scatterStorm, storm * 0.8);
    look.ambientColor.copy(hemiLight.color).multiplyScalar(hemiLight.intensity * 0.42);
    look.horizonColor
      .copy(horizonNight)
      .lerp(horizonDay, day)
      .lerp(horizonGold, lowSun * smoothstep(-0.08, 0.05, el) * (1 - storm))
      .lerp(stormHorizon, storm * 0.82);

    // Exposure: slightly higher at dusk to keep the boat readable. In heavy weather the
    // low-sun compensation is suppressed so the storm does not blow out into a sunset.
    look.exposure = lerp(0.18, 0.142, smoothstep(0.05, 0.5, el)) * (1 - storm * 0.1);
    const graze = 0.085 * (1 - smoothstep(0.03, 0.13, el)) + 0.055 * (1 - smoothstep(-0.18, 0.03, el));
    look.exposure += graze * (1 - 0.92 * storm);

    // Remember the calm-weather base so lightning flashes can modulate it transiently
    baseAmbient.copy(look.ambientColor);
    baseHorizon.copy(look.horizonColor);
    baseHemiColor.copy(hemiLight.color);
    baseHemiIntensity = hemiLight.intensity;
    look.flash = 0;

    skyTime = Math.max(0, skyTime);
  }

  /**
   * Transient lightning flash (0..1). Always derived from the base look so calling
   * it every frame — including with 0 — restores the normal storm lighting exactly.
   */
  function setFlash(amount) {
    const a = clamp(amount, 0, 1);
    look.flash = a;
    sky.material.uniforms.uAuroraFlash.value = a * 0.95;
    hemiLight.intensity = baseHemiIntensity * (1 + 1.15 * a);
    hemiLight.color.copy(baseHemiColor).lerp(flashHemi, a * 0.7);
    look.ambientColor.copy(baseAmbient).multiplyScalar(1 + 1.1 * a);
    look.horizonColor.copy(baseHorizon).lerp(flashTint, a * 0.6);
  }

  function setConditions(partial) {
    let changed = false;
    for (const k of ['hour', 'cloud', 'windKn', 'waveHs']) {
      if (partial[k] !== undefined && Math.abs(partial[k] - state[k]) > 1e-5) {
        state[k] = partial[k];
        changed = true;
      }
    }
    if (changed) {
      recompute();
      envDirty = true;
      envLastChange = performance.now();
    }
  }

  /** Updates camera/boat-dependent positions and refreshes the PMREM map once input settles. */
  function update(dt, camera, focus) {
    // Sky time runs in real seconds (it used to be accelerated 4x)
    skyTime += dt;
    const u = sky.material.uniforms;
    u.time.value = skyTime;

    if (camera) {
      sky.position.copy(camera.position);
      stars.position.copy(camera.position);
      stars.material.uniforms.uTime.value = skyTime;
    }

    if (focus) {
      sunLight.position.copy(focus).addScaledVector(look.sunDir, 55);
      sunLight.target.position.copy(focus);
      sunLight.target.updateMatrixWorld();

      moonLight.position.copy(focus).addScaledVector(moonDir, 55);
      moonLight.target.position.copy(focus);
      moonLight.target.updateMatrixWorld();
    }

    if (envDirty && performance.now() - envLastChange > 140) {
      refreshEnvironment();
      envDirty = false;
    }
  }

  function refreshNow() {
    recompute();
    refreshEnvironment();
    envDirty = false;
  }

  recompute();
  refreshNow();

  return {
    sky,
    moonMesh,
    stars,
    sunLight,
    moonLight,
    hemiLight,
    state,
    look,
    setConditions,
    update,
    refreshNow,
    setFlash,
    envDirty: () => envDirty,
  };
}

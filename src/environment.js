import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

const clamp = THREE.MathUtils.clamp;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const lerp = THREE.MathUtils.lerp;

/** Direção do sol em função da hora (6h = nascer, 12h = zênite, 18h = poente). */
function solarVector(hour, target) {
  const u = (hour - 6) / 12;
  const elev = clamp(52 * Math.sin(Math.PI * u), -12, 62) * THREE.MathUtils.DEG2RAD;
  // +az leva o sol para a esquerda da câmera de perseguição (que olha para +Z).
  // O arco é contido (~26°) para o sol permanecer em cena durante o dourado/crepúsculo.
  const az = clamp((hour - 12) / 6, -1, 1) * 0.95 * 27 * THREE.MathUtils.DEG2RAD;
  target.set(Math.sin(az) * Math.cos(elev), Math.sin(elev), Math.cos(az) * Math.cos(elev));
  return target;
}

/**
 * O Sky r188 compõe as nuvens por cima do disco solar, o que pode cobrir o sol
 * com uma mancha cinza. Abrimos uma pequena "clareira" angular ao redor do sol
 * para que o disco HDR continue visível através das nuvens.
 */
function patchSkySunThroughClouds(skyMesh) {
  const mat = skyMesh.material;
  let shader = mat.fragmentShader;
  const marker = 'float alpha = ( 1.0 - exp( -densitySum * stepSigma ) ) * horizonFade;';
  if (shader.includes(marker) && !shader.includes('AURORA_SUN_GAP')) {
    shader = shader.replace(
      marker,
      `${marker}
      // AURORA_SUN_GAP: clareira ao redor do sol (aprox. 1,3 a 2,8 graus)
      alpha *= 1.0 - 0.97 * smoothstep( 0.9988, 0.99975, cosTheta );`
    );
  }

  // Graduação de cor: horizonte mais dourado e zênite mais azul-petróleo,
  // com leve saturação extra antes do tone mapping.
  if (!shader.includes('uniform float uAuroraWarmth;')) {
    shader = shader.replace(
      'uniform float mieDirectionalG;',
      'uniform float mieDirectionalG;\n\t\tuniform float uAuroraWarmth;\n\t\tuniform float uAuroraStorm;'
    );
  }
  const outMarker = 'gl_FragColor = vec4( texColor, 1.0 );';
  if (shader.includes(outMarker) && !shader.includes('AURORA_GRADE')) {
    shader = shader.replace(
      outMarker,
      `// AURORA_GRADE: golden hour mais saturado e contrastado
      float auroraLum = dot( texColor, vec3( 0.2126, 0.7152, 0.0722 ) );
      texColor = mix( vec3( auroraLum ), texColor, 1.3 );
      float auroraLow = 1.0 - smoothstep( 0.015, 0.34, direction.y );
      float auroraHigh = smoothstep( 0.1, 0.62, direction.y );
      float auroraW = clamp( uAuroraWarmth, 0.0, 1.0 );
      texColor *= mix( vec3( 1.0 ), vec3( 1.2, 0.85, 0.63 ), auroraLow * auroraW );
      texColor *= mix( vec3( 1.0 ), vec3( 0.77, 0.92, 1.22 ), auroraHigh * auroraW );
      // Tempestade: céu mais fechado, frio e com menos luminância
      texColor *= mix( vec3( 1.0 ), vec3( 0.46, 0.53, 0.64 ), clamp( uAuroraStorm, 0.0, 1.0 ) );
      gl_FragColor = vec4( texColor, 1.0 );`
    );
  }

  if (shader !== mat.fragmentShader) {
    mat.fragmentShader = shader;
    mat.needsUpdate = true;
  }
  mat.uniforms.uAuroraWarmth = { value: 0.8 };
  mat.uniforms.uAuroraStorm = { value: 0 };
}

export function createEnvironment(renderer, scene) {
  const sky = new Sky();
  sky.name = 'Sky';
  sky.scale.setScalar(50000);
  sky.frustumCulled = false;
  scene.add(sky);
  patchSkySunThroughClouds(sky);

  // Cópia dedicada para captura do environment map (PMREM)
  const envScene = new THREE.Scene();
  const envSky = new Sky();
  envSky.scale.setScalar(50000);
  envScene.add(envSky);
  patchSkySunThroughClouds(envSky);

  const pmrem = new THREE.PMREMGenerator(renderer);
  let envTarget = null;

  // Luz direcional (sol) com sombras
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

  // Cores auxiliares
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

  const state = {
    hour: 17.15,
    cloud: 0.42,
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
    storm: 0,
    windNorm: 0.3,
    sunDisc: 1,
  };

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
    const el = look.sunDir.y;

    const day = smoothstep(-0.08, 0.2, el);
    const lowSun = 1 - smoothstep(0.035, 0.4, el);
    const noon = smoothstep(0.32, 0.78, el);
    const windNorm = clamp((windKn - 5) / 30, 0, 1);
    const storm = clamp((windKn - 17) / 15, 0, 1) * 0.6 + clamp((waveHs - 2.2) / 1.4, 0, 1) * 0.4;

    look.day = day;
    look.lowSun = lowSun;
    look.storm = storm;
    look.windNorm = windNorm;

    // ---------------- Céu ----------------
    const u = sky.material.uniforms;
    u.sunPosition.value.copy(look.sunDir);
    u.rayleigh.value = lerp(2.35, 1.9, noon) + lowSun * 0.2 - storm * 0.35;
    u.mieCoefficient.value = lerp(0.0068, 0.0048, noon) + lowSun * 0.0012 + storm * 0.003;
    u.mieDirectionalG.value = 0.81;
    u.mieColor.value.setRGB(0.72, 0.84, 1.0);
    // Albedo de Mie quente: aerossóis espalham luz dourada perto do horizonte
    u.mieAlbedo.value.setRGB(1.0, 0.78, 0.5);
    u.cloudCoverage.value = clamp(Math.max(cloud, storm * 0.8), 0, 0.95);
    u.cloudDensity.value = Math.min(1.25, 0.78 + cloud * 0.14 + storm * 0.22);
    u.cloudElevation.value = 0.37 + storm * 0.1;
    u.cloudScale.value = 0.000155;
    // Deriva lenta: ~30x mais devagar que antes (antes as nuvens cruzavam o céu em segundos)
    u.cloudSpeed.value = 0.00004;
    u.sunSize.value = 1.25;
    u.showSunDisc.value = 1; // disco HDR do Sky (o overlay CSS não o apaga mais)
    u.uAuroraWarmth.value = clamp(0.55 + lowSun * 0.32 + storm * 0.05, 0, 1);
    u.uAuroraStorm.value = clamp(storm * 0.95, 0, 1);

    // ---------------- Luzes ----------------
    // A atmosfera HDR do Sky usa exposição baixa (~0,17); as luzes diretas são
    // calibradas para manter o barco bem modelado nesse intervalo.
    look.sunColor.copy(lowSunColor).lerp(highSunColor, smoothstep(0.02, 0.48, el));
    sunLight.color.copy(look.sunColor);
    sunLight.intensity = 11.0 * smoothstep(-0.06, 0.19, el) * (1 - storm * 0.5);

    hemiLight.color.copy(hemiLow).lerp(hemiHigh, smoothstep(0.0, 0.45, el));
    hemiLight.groundColor.copy(hemiGroundLow).lerp(hemiGroundHigh, day);
    hemiLight.intensity = (lerp(1.4, 2.8, day) + storm * 0.18) * (1 - storm * 0.14);
    scene.environmentIntensity = 0.72;

    // ---------------- Aparência do oceano ----------------
    look.deepColor.copy(deepDay).lerp(deepGold, lowSun).lerp(deepStorm, storm * 0.85);
    look.scatterColor.copy(scatterDay).lerp(scatterGold, lowSun).lerp(scatterStorm, storm * 0.8);
    look.ambientColor.copy(hemiLight.color).multiplyScalar(hemiLight.intensity * 0.42);
    look.horizonColor.copy(horizonNight).lerp(horizonDay, day).lerp(horizonGold, lowSun * smoothstep(-0.08, 0.05, el));

    // Exposição: um pouco mais alta no crepúsculo para manter o barco legível
    look.exposure = lerp(0.18, 0.142, smoothstep(0.05, 0.5, el)) * (1 - storm * 0.08);
    // Compensa a queda abrupta de luminância do céu com o sol rasante/abaixo do horizonte
    look.exposure += 0.085 * (1 - smoothstep(0.03, 0.13, el));
    look.exposure += 0.055 * (1 - smoothstep(-0.18, 0.03, el));

    skyTime = Math.max(0, skyTime);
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

  /** Atualiza posições dependentes da câmera/barco e regenera o PMREM quando ocioso. */
  function update(dt, camera, focus) {
    // Tempo do céu em segundos reais (antes era acelerado 4x)
    skyTime += dt;
    const u = sky.material.uniforms;
    u.time.value = skyTime;

    if (camera) sky.position.copy(camera.position);

    if (focus) {
      sunLight.position.copy(focus).addScaledVector(look.sunDir, 55);
      sunLight.target.position.copy(focus);
      sunLight.target.updateMatrixWorld();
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
    sunLight,
    hemiLight,
    state,
    look,
    setConditions,
    update,
    refreshNow,
    envDirty: () => envDirty,
  };
}

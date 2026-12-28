import '@fontsource-variable/manrope';
import '@fontsource/cormorant-garamond/600.css';
import './style.css';

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { AfterimagePass } from 'three/addons/postprocessing/AfterimagePass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import {
  createWaterTextures,
  createTeakTexture,
  createNameTexture,
  createGelcoatTextures,
  createFabricTextures,
} from './textures.js';
import { createOcean, WakeTrail } from './ocean.js';
import { createFFTOcean } from './fftOcean.js';
import { Weather } from './weather.js';
import { RainSystem } from './rain.js';
import { LightningSystem } from './lightning.js';
import { createEnvironment } from './environment.js';
import { createBoat } from './boat.js';
import { SpraySystem } from './spray.js';
import { OceanAudio } from './audio.js';

const $ = (id) => document.getElementById(id);
const clamp = THREE.MathUtils.clamp;
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

const PRESETS = {
  golden: { hour: 17.15, waves: 1.8, wind: 14, clouds: 0.5 },
  noon: { hour: 12.0, waves: 1.3, wind: 12, clouds: 0.28 },
  storm: { hour: 17.1, waves: 3.5, wind: 32, clouds: 0.88 },
  night: { hour: 21.0, waves: 1.2, wind: 9, clouds: 0.35 },
};

const PRESET_LABELS = {
  golden: 'Golden',
  noon: 'Noon',
  storm: 'Storm',
  night: 'Night',
};

const CAMERA_LABELS = {
  chase: 'Chase',
  cinema: 'Cinema',
  helm: 'Bow',
  free: 'Orbit',
};

const COMPASS_NAMES = ['North', 'Northeast', 'East', 'Southeast', 'South', 'Southwest', 'West', 'Northwest'];
const WIND_DIR = Math.PI - 0.22; // wave propagation direction (radians)

const dom = {
  loader: $('loader'),
  fatal: $('fatal'),
  fatalMessage: $('fatalMessage'),
  hour: $('hour'),
  waves: $('waves'),
  wind: $('wind'),
  clouds: $('clouds'),
  valHour: $('valHour'),
  valWaves: $('valWaves'),
  valWind: $('valWind'),
  valClouds: $('valClouds'),
  volume: $('volume'),
  valVolume: $('valVolume'),
  seaState: $('seaState'),
  throttle: $('throttle'),
  valThrottle: $('valThrottle'),
  speedValue: $('speedValue'),
  rpmValue: $('rpmValue'),
  headingValue: $('headingValue'),
  headingName: $('headingName'),
  compassDial: $('compassDial'),
  modeToast: $('modeToast'),
  immersionHint: $('immersionHint'),
  touchHint: $('touchHint'),
  btnSound: $('btnSound'),
  btnImmersion: $('btnImmersion'),
  btnFullscreen: $('btnFullscreen'),
  btnPanel: $('btnPanel'),
  panelClose: $('panelClose'),
  btnReset: $('btnReset'),
  presetButtons: Array.from(document.querySelectorAll('.preset')),
  camButtons: Array.from(document.querySelectorAll('.cam-btn')),
};

function showFatal(message) {
  dom.loader.classList.add('done');
  dom.fatalMessage.textContent = message;
  dom.fatal.hidden = false;
}

function fmtNumber(value, digits = 0) {
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

function formatHour(hour) {
  const total = Math.round(hour * 60);
  const hh = String(Math.floor(total / 60) % 24).padStart(2, '0');
  const mm = String(total % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function seaStateName(hs) {
  if (hs < 0.7) return 'Calm sea';
  if (hs < 1.35) return 'Gentle waves';
  if (hs < 2.3) return 'Moderate swell';
  if (hs < 3.0) return 'Rough sea';
  return 'High seas';
}

function fillRange(input) {
  const min = parseFloat(input.min);
  const max = parseFloat(input.max);
  const value = parseFloat(input.value);
  const pct = ((value - min) / (max - min)) * 100;
  input.style.setProperty('--p', `${pct.toFixed(2)}%`);
}

/* ------------------------------------------------------------------ */
/*  Initialization                                                     */
/* ------------------------------------------------------------------ */

async function init() {
  const canvas = $('scene');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
  } catch (err) {
    console.error(err);
    showFatal('Your browser or graphics card could not create a WebGL 2 context. Try updating your browser or enabling hardware acceleration.');
    return;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.75));
  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.58;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  // Make sure the decal font is ready before drawing the boat name canvas
  try {
    await Promise.race([
      Promise.all([
        document.fonts.load('600 160px "Cormorant Garamond"'),
        document.fonts.load('650 12px "Manrope Variable"'),
      ]),
      new Promise((resolve) => setTimeout(resolve, 1400)),
    ]);
  } catch {
    /* continue with fallback fonts */
  }

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(52, window.innerWidth / window.innerHeight, 0.12, 30000);

  // ------------------------------------------------------------------
  //  Post-processing: HDR bloom, cinematic depth of field and subtle motion blur
  //  The scene is rendered into a multisampled HalfFloat target; OutputPass applies
  //  ACES tone mapping and sRGB conversion once at the end of the chain.
  // ------------------------------------------------------------------
  const drawSize = renderer.getDrawingBufferSize(new THREE.Vector2());
  const composerTarget = new THREE.WebGLRenderTarget(drawSize.x, drawSize.y, {
    type: THREE.HalfFloatType,
    samples: 4,
  });
  const composer = new EffectComposer(renderer, composerTarget);
  composer.setPixelRatio(renderer.getPixelRatio());
  composer.setSize(window.innerWidth, window.innerHeight);

  const renderPass = new RenderPass(scene, camera);
  const bokehPass = new BokehPass(scene, camera, {
    focus: 22,
    aperture: 0.0008,
    maxblur: 0.005,
  });
  bokehPass.enabled = false;
  const afterimagePass = new AfterimagePass(0.2);
  // Bloom works in linear HDR; its threshold adapts to the time of day (high during
  // daylight so only the sun and strong glints bloom, low at night for moon and lights).
  const bloomPass = new UnrealBloomPass(new THREE.Vector2(window.innerWidth, window.innerHeight), 0.035, 0.26, 10.5);
  const outputPass = new OutputPass();
  composer.addPass(renderPass);
  composer.addPass(bokehPass);
  composer.addPass(bloomPass);
  composer.addPass(outputPass);
  // The trail pass runs after tone mapping and sRGB output: sun and moon discs fade
  // like the rest of the image instead of keeping HDR energy in their ghosts, which
  // removes the multi-exposure "ghost orb" look while keeping motion blur on the
  // boat and wake. When disabled (Orbit), OutputPass renders straight to the screen.
  composer.addPass(afterimagePass);

  let env;
  try {
    env = createEnvironment(renderer, scene);
  } catch (err) {
    console.error(err);
    showFatal('Something went wrong while building the sky and ocean lighting. Check that WebGL 2 is enabled.');
    return;
  }

  const textures = createWaterTextures(renderer, 512);
  const teak = createTeakTexture(renderer);
  const nameTexture = createNameTexture();
  const gelcoat = createGelcoatTextures(renderer, 256);
  const fabric = createFabricTextures(renderer, 256);

  const fft = createFFTOcean(renderer);
  const ocean = createOcean(renderer, textures, fft);
  scene.add(ocean.mesh);

  const wake = new WakeTrail();
  const boat = createBoat({ teak, nameTexture, gelcoat, fabric });
  scene.add(boat.group);

  const spray = new SpraySystem(scene, 900);
  const audio = new OceanAudio();
  audio.setVolume(parseFloat(dom.volume.value) / 100);

  // Shared weather model (rain, wetness, gusts) and storm effects
  const weather = new Weather(WIND_DIR);
  const rain = new RainSystem(scene, { spray });
  const lightning = new LightningSystem(scene, { onStrike: (info) => audio.thunder(info) });

  // Transient FX are invisible in the wavy planar mirror: hide them only while the
  // Reflector renders its reflection pass (restored before they draw in the main view)
  {
    const mirrorHidden = [rain.streakMesh, rain.splashMesh, rain.wsMesh, spray.points, env.stars];
    const reflectorBefore = ocean.mesh.onBeforeRender;
    ocean.mesh.onBeforeRender = function (...args) {
      const vis = mirrorHidden.map((o) => o.visible);
      for (const o of mirrorHidden) o.visible = false;
      reflectorBefore.apply(this, args);
      for (let i = 0; i < mirrorHidden.length; i++) mirrorHidden[i].visible = vis[i];
    };
  }

  const params = {
    hour: PRESETS.golden.hour,
    waves: PRESETS.golden.waves,
    wind: PRESETS.golden.wind,
    clouds: PRESETS.golden.clouds,
  };

  // ------------------------- Camera controls -------------------------
  const controls = new OrbitControls(camera, canvas);
  controls.enabled = false;
  controls.enableDamping = true;
  controls.dampingFactor = 0.07;
  controls.enablePan = false;
  controls.minDistance = 6.5;
  controls.maxDistance = 85;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.rotateSpeed = 0.55;
  controls.zoomSpeed = 0.8;

  let cameraMode = 'chase';
  let simTime = 0;
  let throttleTarget = 0.5;
  let touchSteer = 0;
  let touchDragging = false;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchStartThrottle = 0.5;
  let cinemaAngle = 1.72;
  let fpsSmooth = 60;

  const camPos = new THREE.Vector3(0, 6.3, -19.5);
  const camLook = new THREE.Vector3(0, 1.25, 7.4);
  const cinemaPos = new THREE.Vector3().copy(camPos);
  const cinemaLook = new THREE.Vector3().copy(camLook);
  const tmpV = new THREE.Vector3();
  const tmpV2 = new THREE.Vector3();
  const tmpTarget = new THREE.Vector3();
  const lastFocus = new THREE.Vector3(0, 1.75, 0);
  const sprayColor = new THREE.Color();
  const tmpColor = new THREE.Color();

  // ------------------------- State / UI -------------------------
  const keys = new Set();
  let toastTimer = 0;
  let immersive = false;
  let immersionHintTimer = 0;
  let idleTimer = 0;

  function showToast(text, duration = 1800) {
    if (immersive) return;
    dom.modeToast.textContent = text;
    dom.modeToast.classList.add('show');
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => dom.modeToast.classList.remove('show'), duration);
  }

  // ------------------------- Immersive mode -------------------------
  function showImmersionHint(duration = 2600) {
    if (!immersive) return;
    dom.immersionHint.classList.add('show');
    window.clearTimeout(immersionHintTimer);
    immersionHintTimer = window.setTimeout(() => dom.immersionHint.classList.remove('show'), duration);
  }

  function armIdleCursor() {
    document.body.classList.remove('idle');
    window.clearTimeout(idleTimer);
    if (immersive) {
      idleTimer = window.setTimeout(() => {
        if (immersive) document.body.classList.add('idle');
      }, 2400);
    }
  }

  function setImmersive(on, silent = false) {
    if (on === immersive) return;
    immersive = on;
    document.body.classList.toggle('immersive', on);
    dom.btnImmersion.setAttribute('aria-pressed', on ? 'true' : 'false');
    dom.btnImmersion.title = on ? 'Exit immersive mode (I)' : 'Immersive mode — hide all UI (I)';

    window.clearTimeout(immersionHintTimer);
    window.clearTimeout(idleTimer);

    if (on) {
      dom.immersionHint.textContent = window.matchMedia('(pointer: coarse)').matches
        ? 'Immersive mode · Tap here to exit'
        : 'Immersive mode · Press Esc or I to exit';
      showImmersionHint(3200);
      armIdleCursor();
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    } else {
      document.body.classList.remove('idle');
      dom.immersionHint.classList.remove('show');
      if (!silent) showToast('Interface restored', 1500);
    }
  }

  function toggleImmersive() {
    setImmersive(!immersive);
  }

  function setActivePreset(name) {
    for (const b of dom.presetButtons) b.classList.toggle('is-active', b.dataset.preset === name);
  }

  function syncSliderLabels() {
    dom.valHour.textContent = formatHour(params.hour);
    dom.valWaves.textContent = `${fmtNumber(params.waves, 1)} m`;
    dom.valWind.textContent = `${Math.round(params.wind)} kn`;
    dom.valClouds.textContent = `${Math.round(params.clouds * 100)}%`;
    dom.seaState.textContent = seaStateName(params.waves);
  }

  function syncOceanLook() {
    const l = env.look;
    const u = ocean.uniforms;
    u.uSunDir.value.copy(l.sunDir);
    u.uSunColor.value.copy(l.sunColor).multiplyScalar(env.sunLight.intensity * 0.16);
    u.uAmbientColor.value.copy(l.ambientColor);
    u.uDeepColor.value.copy(l.deepColor);
    u.uScatterColor.value.copy(l.scatterColor);
    u.uFoamColor.value.copy(l.foamColor);
    u.uHorizonColor.value.copy(l.horizonColor).multiplyScalar(0.72 + l.lowSun * 0.32);
    u.uHaze.value = 0.000045;
    u.uOvercast.value = THREE.MathUtils.clamp(l.storm || 0, 0, 1);

    renderer.toneMappingExposure = l.exposure;
    boat.cockpitLight.intensity = 20 + (1 - l.day) * 38;

    sprayColor.copy(l.ambientColor).multiplyScalar(1.15);
    tmpColor.copy(l.sunColor).multiplyScalar(env.sunLight.intensity * 0.23);
    sprayColor.add(tmpColor);
    spray.setColor(sprayColor);
  }

  function applyParams() {
    env.setConditions({
      hour: params.hour,
      cloud: params.clouds,
      windKn: params.wind,
      waveHs: params.waves,
    });
    ocean.setSea(params.waves, WIND_DIR, params.wind);
    boat.state.waveScale = params.waves / 1.8;
    syncOceanLook();
    syncSliderLabels();
  }

  function readInputs() {
    params.hour = parseFloat(dom.hour.value);
    params.waves = parseFloat(dom.waves.value);
    params.wind = parseFloat(dom.wind.value);
    params.clouds = parseFloat(dom.clouds.value);
  }

  function applyPreset(name) {
    const p = PRESETS[name];
    if (!p) return;
    params.hour = p.hour;
    params.waves = p.waves;
    params.wind = p.wind;
    params.clouds = p.clouds;
    dom.hour.value = String(p.hour);
    dom.waves.value = String(p.waves);
    dom.wind.value = String(p.wind);
    dom.clouds.value = String(p.clouds);
    for (const el of [dom.hour, dom.waves, dom.wind, dom.clouds]) fillRange(el);
    setActivePreset(name);
    applyParams();
    showToast(`Scene: ${PRESET_LABELS[name]}`);
  }

  function syncThrottleUI() {
    const pct = Math.round(throttleTarget * 100);
    if (Number(dom.throttle.value) !== pct) dom.throttle.value = String(pct);
    dom.valThrottle.textContent = `${pct}%`;
    fillRange(dom.throttle);
  }

  // ------------------------- Wake trail -------------------------
  function seedWake() {
    const st = boat.state;
    const sternX = st.x - 6.35 * st.fx;
    const sternZ = st.z - 6.35 * st.fz;
    wake.seed(sternX, sternZ, st.fx, st.fz, Math.max(0.01, st.speed), 1.55, simTime);
  }

  function resetBoat() {
    boat.reset(ocean, simTime, { x: 0, z: 0, heading: 0, speed: 8.2, throttle: 0.5 });
    throttleTarget = 0.5;
    touchSteer = 0;
    syncThrottleUI();
    seedWake();
    showToast('Boat repositioned');
  }

  // ------------------------- Cameras -------------------------
  function boatFocus(out) {
    const st = boat.state;
    return out.set(st.x, 1.75 + st.heave * 0.35, st.z);
  }

  function currentLookPoint(out) {
    camera.getWorldDirection(tmpV2);
    return out.copy(camera.position).addScaledVector(tmpV2, 16);
  }

  function setCameraMode(mode, silent = false) {
    if (!CAMERA_LABELS[mode] || mode === cameraMode) return;
    cameraMode = mode;
    document.body.classList.remove('mode-chase', 'mode-cinema', 'mode-helm', 'mode-free');
    document.body.classList.add(`mode-${mode}`);
    for (const b of dom.camButtons) {
      const active = b.dataset.camera === mode;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    boat.windshield.visible = true;
    controls.enabled = mode === 'free';

    if (mode === 'chase') {
      camPos.copy(camera.position);
      currentLookPoint(camLook);
    } else if (mode === 'cinema') {
      cinemaPos.copy(camera.position);
      currentLookPoint(cinemaLook);
    } else if (mode === 'free') {
      boatFocus(tmpTarget);
      controls.target.copy(tmpTarget);
      lastFocus.copy(tmpTarget);
      const offset = tmpV.copy(camera.position).sub(tmpTarget);
      if (offset.length() < 8) {
        if (offset.lengthSq() < 0.01) offset.set(0, 2.5, -9);
        offset.setLength(8);
        camera.position.copy(tmpTarget).add(offset);
      }
      controls.update();
    }
    if (!silent) showToast(`Camera: ${CAMERA_LABELS[mode]}`);
  }

  function updateCamera(dt) {
    const st = boat.state;
    const speedNorm = clamp(st.speed / boat.maxSpeed, 0, 1);
    let targetFov = 52;

    boat.group.updateMatrixWorld(true);

    if (cameraMode === 'chase') {
      targetFov = 50.5 + 4.5 * speedNorm;
      const zOff = -19.5 - 1.8 * speedNorm;
      tmpTarget.set(st.x + zOff * st.fx, 6.28 + 0.36 * speedNorm + st.heave * 0.48, st.z + zOff * st.fz);
      camPos.lerp(tmpTarget, 1 - Math.exp(-dt * 3.1));
      const ahead = 7.4 + 3.0 * speedNorm;
      tmpTarget.set(st.x + ahead * st.fx, 1.25 + st.heave * 0.24, st.z + ahead * st.fz);
      camLook.lerp(tmpTarget, 1 - Math.exp(-dt * 4.6));
      camera.position.copy(camPos);
      camera.up.set(0, 1, 0);
      camera.lookAt(camLook);
    } else if (cameraMode === 'cinema') {
      targetFov = 40;
      cinemaAngle += dt * (0.068 + 0.028 * speedNorm);
      const radius = 22.5 + 1.5 * Math.sin(cinemaAngle * 0.5 + 0.4);
      const height = 4.9 + 1.35 * Math.sin(cinemaAngle * 0.63 + 0.8) + st.heave * 0.3;
      tmpTarget.set(st.x + Math.sin(cinemaAngle) * radius, height, st.z + Math.cos(cinemaAngle) * radius);
      cinemaPos.lerp(tmpTarget, 1 - Math.exp(-dt * 2.0));
      tmpTarget.set(st.x + st.fx * 1.0, 2.15 + st.heave * 0.25, st.z + st.fz * 1.0);
      cinemaLook.lerp(tmpTarget, 1 - Math.exp(-dt * 3.6));
      camera.position.copy(cinemaPos);
      camera.up.set(0, 1, 0);
      camera.lookAt(cinemaLook);
    } else if (cameraMode === 'helm') {
      // Onboard bow camera: looks out over the sun pad and bow rail toward the sea
      targetFov = 60 + 5 * speedNorm;
      const shake = 0.007 * st.throttle * (0.35 + speedNorm);
      const jitter = Math.sin(simTime * 37.0) * shake;
      const heaveLocal = 0.22 * st.heave;
      tmpV.set(Math.sin(st.steer * 0.55) * 0.22, 2.58 + jitter + heaveLocal, 2.78).applyMatrix4(boat.group.matrixWorld);
      tmpV2
        .set(Math.sin(st.steer * 1.5) * 1.5, 1.42 + jitter * 1.6 + heaveLocal * 0.6, 22)
        .applyMatrix4(boat.group.matrixWorld);
      camera.position.copy(tmpV);
      camera.up.set(0, 1, 0).applyQuaternion(boat.group.quaternion).normalize();
      camera.lookAt(tmpV2);
      cinemaPos.copy(camera.position);
      currentLookPoint(cinemaLook);
    } else {
      targetFov = 50;
      boatFocus(tmpTarget);
      tmpV.copy(tmpTarget).sub(lastFocus);
      camera.position.add(tmpV);
      controls.target.copy(tmpTarget);
      lastFocus.copy(tmpTarget);
      controls.update();
    }

    // Never let the camera sink below the waves
    if (cameraMode !== 'helm') {
      const minY = ocean.sampleHeight(camera.position.x, camera.position.z, simTime) + 0.95;
      if (camera.position.y < minY) camera.position.y = minY;
    }

    // Smooth field of view transitions
    const newFov = camera.fov + (targetFov - camera.fov) * (1 - Math.exp(-dt * 4.2));
    if (Math.abs(newFov - camera.fov) > 0.002) {
      camera.fov = newFov;
      camera.updateProjectionMatrix();
    }
  }

  // ------------------------- UI events -------------------------
  function togglePanel(force) {
    const closed = typeof force === 'boolean' ? !force : !document.body.classList.contains('panel-closed');
    document.body.classList.toggle('panel-closed', closed);
    dom.btnPanel.setAttribute('aria-expanded', closed ? 'false' : 'true');
  }

  for (const el of [dom.hour, dom.waves, dom.wind, dom.clouds]) {
    fillRange(el);
    el.addEventListener('input', () => {
      fillRange(el);
      readInputs();
      setActivePreset(null);
      applyParams();
    });
  }

  for (const btn of dom.presetButtons) {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  }

  // Master volume is independent of the scene presets
  dom.volume.addEventListener('input', () => {
    const v = clamp(parseFloat(dom.volume.value) / 100, 0, 1);
    dom.valVolume.textContent = `${Math.round(v * 100)}%`;
    fillRange(dom.volume);
    audio.setVolume(v);
  });

  dom.throttle.addEventListener('input', () => {
    throttleTarget = clamp(parseFloat(dom.throttle.value) / 100, 0, 1);
    dom.valThrottle.textContent = `${Math.round(throttleTarget * 100)}%`;
    fillRange(dom.throttle);
  });

  for (const btn of dom.camButtons) {
    btn.addEventListener('click', () => setCameraMode(btn.dataset.camera));
  }

  dom.btnPanel.addEventListener('click', () => togglePanel());
  dom.panelClose.addEventListener('click', () => togglePanel(false));
  dom.btnReset.addEventListener('click', resetBoat);
  dom.btnImmersion.addEventListener('click', toggleImmersive);
  dom.immersionHint.addEventListener('click', () => setImmersive(false));

  dom.btnFullscreen.addEventListener('click', async () => {
    try {
      if (!document.fullscreenElement) await document.documentElement.requestFullscreen();
      else await document.exitFullscreen();
    } catch {
      showToast('Fullscreen unavailable');
    }
  });

  // Reveal the exit hint and wake the cursor while the pointer is active in immersive mode
  window.addEventListener(
    'pointermove',
    () => {
      if (!immersive) return;
      if (!dom.immersionHint.classList.contains('show')) showImmersionHint(2200);
      armIdleCursor();
    },
    { passive: true }
  );
  window.addEventListener(
    'pointerdown',
    () => {
      if (!immersive) return;
      if (!dom.immersionHint.classList.contains('show')) showImmersionHint(2600);
      armIdleCursor();
    },
    { passive: true, capture: true }
  );

  function updateSoundUI() {
    const on = audio.enabled;
    dom.btnSound.setAttribute('aria-pressed', on ? 'true' : 'false');
    dom.btnSound.title = on ? 'Disable sound (M)' : 'Enable engine and ocean sound (M)';
  }

  async function toggleSound() {
    if (audio.enabled) {
      audio.disable();
      updateSoundUI();
      showToast('Sound off');
    } else {
      await audio.enable();
      updateSoundUI();
      showToast(audio.enabled ? 'Sound on' : 'Audio unavailable in this browser');
    }
  }

  dom.btnSound.addEventListener('click', toggleSound);

  // ------------------------- Keyboard -------------------------
  const PILOT_CODES = new Set([
    'KeyW', 'KeyS', 'KeyA', 'KeyD',
    'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ]);

  window.addEventListener('keydown', (e) => {
    const tag = e.target && e.target.tagName;
    const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
    if (inInput && e.code.startsWith('Arrow')) return; // let sliders handle arrow keys
    if (e.code === 'Space' && (tag === 'BUTTON' || inInput)) return;

    if (PILOT_CODES.has(e.code)) {
      e.preventDefault();
      keys.add(e.code);
      return;
    }
    if (e.repeat) return;

    if (e.code === 'Escape' && immersive) setImmersive(false);
    else if (e.code === 'KeyI') toggleImmersive();
    else if (e.code === 'KeyM') toggleSound();
    else if (e.code === 'KeyR') resetBoat();
    else if (e.code === 'KeyH') togglePanel();
    else if (e.code === 'Digit1') setCameraMode('chase');
    else if (e.code === 'Digit2') setCameraMode('cinema');
    else if (e.code === 'Digit3') setCameraMode('helm');
    else if (e.code === 'Digit4') setCameraMode('free');
  });

  window.addEventListener('keyup', (e) => {
    keys.delete(e.code);
  });

  window.addEventListener('blur', () => {
    keys.clear();
    touchSteer = 0;
    touchDragging = false;
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      keys.clear();
      touchSteer = 0;
      touchDragging = false;
    }
  });

  // ------------------------- Canvas touch input (phones/tablets) -------------------------
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'touch' || cameraMode === 'free' || immersive) return;
    if (document.body.classList.contains('panel-closed') === false && window.innerWidth <= 900) {
      // On mobile, tapping the scene while the panel is open simply closes the panel
      togglePanel(false);
      return;
    }
    touchDragging = true;
    touchStartX = e.clientX;
    touchStartY = e.clientY;
    touchStartThrottle = throttleTarget;
    touchSteer = 0;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!touchDragging) return;
    const dx = e.clientX - touchStartX;
    const dy = e.clientY - touchStartY;
    touchSteer = clamp(-dx / 70, -1, 1);
    const next = clamp(touchStartThrottle - dy / 130, 0, 1);
    if (Math.abs(next - throttleTarget) > 0.001) {
      throttleTarget = next;
      syncThrottleUI();
    }
  });

  const endTouch = (e) => {
    if (!touchDragging) return;
    touchDragging = false;
    touchSteer = 0;
    try {
      if (e.pointerId !== undefined) canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };
  canvas.addEventListener('pointerup', endTouch);
  canvas.addEventListener('pointercancel', endTouch);

  // ------------------------- Adaptive quality governor -------------------------
  // Tier 0 is always the full-quality experience. Only a sustained drop below 50 FPS
  // (measured over 2 s with a foreground, actively rendering tab) steps the render
  // scale, reflection resolution and rain density down; after 8 s above 57 FPS the
  // governor steps back up. This keeps weaker GPUs fluid without changing the look
  // on capable hardware.
  const quality = {
    tier: 0,
    pixelRatioCaps: [1.75, 1.5, 1.25],
    reflectionScales: [0.75, 0.65, 0.55],
    rainStreaks: [2800, 1800, 1400],
    rainSplashes: [200, 150, 110],
    windowTime: 0,
    windowFrames: 0,
    goodTime: 0,
    cooldown: 3,
  };

  function setQualityTier(tier) {
    const next = clamp(Math.round(tier), 0, quality.pixelRatioCaps.length - 1);
    if (next === quality.tier) return;
    quality.tier = next;
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.pixelRatioCaps[next]));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    ocean.setReflectionScale(quality.reflectionScales[next]);
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
    rain.setDensity(quality.rainStreaks[next], quality.rainSplashes[next]);
    quality.windowTime = 0;
    quality.windowFrames = 0;
    quality.goodTime = 0;
    quality.cooldown = 4;
  }

  function updateQualityGovernor(wallDt) {
    quality.windowTime += wallDt;
    quality.windowFrames++;
    if (quality.cooldown > 0) quality.cooldown = Math.max(0, quality.cooldown - wallDt);
    if (quality.windowTime < 2) return;
    // Ignore throttled/background tabs (too few frames to judge the frame rate)
    if (quality.windowFrames < 30) {
      quality.windowTime = 0;
      quality.windowFrames = 0;
      return;
    }
    const fps = quality.windowFrames / quality.windowTime;
    quality.windowTime = 0;
    quality.windowFrames = 0;
    if (quality.cooldown > 0 || document.hidden) return;
    if (fps < 50 && quality.tier < quality.pixelRatioCaps.length - 1) {
      setQualityTier(quality.tier + 1);
    } else if (fps > 57 && quality.tier > 0) {
      quality.goodTime += 2;
      if (quality.goodTime >= 8) setQualityTier(quality.tier - 1);
    } else {
      quality.goodTime = 0;
    }
  }

  // ------------------------- Resize -------------------------
  function onResize() {
    const w = window.innerWidth;
    const h = window.innerHeight;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, quality.pixelRatioCaps[quality.tier]));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    ocean.setReflectionScale(quality.reflectionScales[quality.tier]);
    composer.setPixelRatio(renderer.getPixelRatio());
    composer.setSize(w, h);
  }
  window.addEventListener('resize', onResize);

  // ------------------------- Initial setup -------------------------
  document.body.classList.add('mode-chase');
  if (window.innerWidth <= 900) {
    document.body.classList.add('panel-closed');
    dom.btnPanel.setAttribute('aria-expanded', 'false');
  }
  for (const b of dom.camButtons) {
    const active = b.dataset.camera === 'chase';
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  updateSoundUI();

  applyParams();
  boat.reset(ocean, simTime, { x: 0, z: 0, heading: 0, speed: 8.2, throttle: 0.5 });
  throttleTarget = 0.5;
  syncThrottleUI();
  seedWake();
  ocean.mesh.position.set(0, 0, 0);
  camera.position.copy(camPos);
  camera.lookAt(camLook);
  boat.windshield.visible = true;

  // ------------------------- Main loop -------------------------
  let lastTime = performance.now() / 1000;
  let uiFrame = 0;
  let started = false;
  let flashWasActive = false;

  function frame(nowMs) {
    requestAnimationFrame(frame);
    const now = nowMs / 1000;
    let dt = now - lastTime;
    lastTime = now;
    // Real elapsed time for weather easing (rain fades in wall-clock time even when
    // a slow frame rate clamps the simulation step), capped to avoid huge jumps
    const wallDt = dt > 0 ? Math.min(dt, 0.5) : 0.016;
    if (!(dt > 0)) dt = 0.016;
    if (dt > 0.05) dt = 0.05;
    simTime += dt;
    fpsSmooth += (1 / Math.max(dt, 0.001) - fpsSmooth) * 0.05;

    // --- Helm input ---
    if (keys.has('KeyW') || keys.has('ArrowUp')) {
      throttleTarget = clamp(throttleTarget + 0.58 * dt, 0, 1);
      syncThrottleUI();
    }
    if (keys.has('KeyS') || keys.has('ArrowDown')) {
      throttleTarget = clamp(throttleTarget - 0.72 * dt, 0, 1);
      syncThrottleUI();
    }
    let steer = 0;
    if (keys.has('KeyA') || keys.has('ArrowLeft')) steer += 1;
    if (keys.has('KeyD') || keys.has('ArrowRight')) steer -= 1;
    if (touchSteer !== 0) steer = touchSteer;

    // --- FFT spectral ocean first: the hull buoyancy probes the fresh surface ---
    ocean.updateFFT(simTime);
    boat.update(dt, simTime, ocean, {
      throttle: throttleTarget,
      steer,
      wipers: env.look.storm > 0.28 || params.clouds > 0.78,
      night: env.look.night,
    });

    // --- Ocean follows the boat (dense mesh near the hull) ---
    const st = boat.state;
    ocean.mesh.position.set(st.x, 0, st.z);
    ocean.uniforms.uTime.value = simTime;

    // --- Wake ---
    if (st.speed > 1.1 && wake.canEmit(simTime)) {
      wake.emit(st.x - 6.35 * st.fx, st.z - 6.35 * st.fz, st.fx, st.fz, Math.abs(st.speed), 1.55, simTime);
    }
    ocean.updateWake(wake, simTime, st.x, st.z, Math.abs(st.speed));

    // --- FFT spectral ocean, hull-driven bow wave and persistent crest foam ---
    ocean.uniforms.uBoatPos.value.set(st.x, st.z);
    ocean.uniforms.uBoatFwd.value.set(st.fx, st.fz);
    ocean.uniforms.uBoatSpeed.value = clamp(st.speed / boat.maxSpeed, 0, 1);
    ocean.updateFoamSim(renderer, dt, simTime, st.x, st.z);

    // --- Spray ---
    spray.emit(dt, boat, ocean, simTime, { windNorm: env.look.windNorm });
    spray.update(dt);

    // --- Camera / environment ---
    updateCamera(dt);
    env.update(dt, camera, tmpTarget.set(st.x, 1.5 + st.heave * 0.4, st.z));
    spray.setViewport(renderer.domElement.height, camera.fov);

    // --- Weather: shared rain / wetness / gust model ---
    weather.update(dt, {
      storm: env.look.storm,
      clouds: params.clouds,
      windKn: params.wind,
      boatSpeed: st.speed,
      boatFx: st.fx,
      boatFz: st.fz,
      wallDt,
    });

    // --- Lightning and thunder: flash the sky and lights, queue delayed thunder ---
    camera.updateMatrixWorld();
    lightning.update(dt, { camera, storm: env.look.storm, rain: weather.rain, gust: weather.gust });
    env.setFlash(lightning.flash);
    if (lightning.flash > 0.001 || flashWasActive) syncOceanLook();
    flashWasActive = lightning.flash > 0.001;

    // --- Rain visuals (streaks, sea splashes, deck mist, Bow windshield) and wet hull ---
    rain.update(dt, {
      camera,
      cameraMode,
      weather,
      look: env.look,
      ocean,
      time: simTime,
      boatState: st,
      fov: camera.fov,
      aspect: camera.aspect,
      sunI: env.sunLight.intensity,
    });
    boat.setWetness(weather.wetness);

    // --- Audio: specialized layers synced to the live simulation state ---
    audio.update(dt, {
      camera,
      cameraMode,
      time: simTime,
      boatPos: [st.x, st.heave, st.z],
      fwd: [st.fx, st.fz],
      rpm: st.rpm,
      speedNorm: clamp(st.speed / boat.maxSpeed, 0, 1),
      throttle: throttleTarget,
      plane: st.plane,
      slam: st.slam,
      vHeave: st.vHeave,
      vRoll: st.vRoll,
      wiper: st.wiper,
      windNorm: env.look.windNorm,
      waveScale: params.waves / 1.8,
      storm: env.look.storm,
      rain: weather.rain,
      gust: weather.gust,
      night: env.look.night,
      spray: spray.rates,
    });

    // --- Post-processing parameters ---
    const camSpeedNorm = clamp(st.speed / boat.maxSpeed, 0, 1);
    const boatCenterDist = camera.position.distanceTo(tmpTarget.set(st.x, 1.6 + st.heave * 0.3, st.z));
    if (cameraMode === 'cinema') {
      bokehPass.enabled = true;
      bokehPass.uniforms.focus.value = boatCenterDist;
      bokehPass.uniforms.aperture.value = 0.0003;
      bokehPass.uniforms.maxblur.value = 0.0032;
    } else {
      bokehPass.enabled = false;
    }
    afterimagePass.damp =
      cameraMode === 'cinema' ? 0.24 : cameraMode === 'chase' ? 0.08 + 0.22 * camSpeedNorm : cameraMode === 'helm' ? 0.17 * camSpeedNorm : 0.0;
    // Skip the full-screen trail pass entirely when there is no blur to accumulate
    afterimagePass.enabled = afterimagePass.damp > 0.001;

    // Adaptive bloom: subtle sun glow by day, pronounced moon and cabin-light glow at night
    const nightNow = env.look.night;
    bloomPass.threshold = 10.5 + (1.55 - 10.5) * nightNow;
    bloomPass.strength = 0.035 + (0.17 - 0.035) * nightNow;
    bloomPass.radius = 0.26 + (0.42 - 0.26) * nightNow;

    composer.render();

    // --- Adaptive quality governor (no-op on capable hardware) ---
    updateQualityGovernor(wallDt);

    // --- HUD (every third frame) ---
    if (++uiFrame % 3 === 0) {
      dom.speedValue.textContent = fmtNumber(st.speedKn, 1);
      dom.rpmValue.textContent = fmtNumber(Math.max(0, Math.round(st.rpm / 10) * 10));
      const hDeg = ((-THREE.MathUtils.radToDeg(st.heading)) % 360 + 360) % 360;
      dom.headingValue.textContent = `${String(Math.round(hDeg) % 360).padStart(3, '0')}°`;
      dom.headingName.textContent = COMPASS_NAMES[Math.round(hDeg / 45) % 8];
      dom.compassDial.setAttribute('transform', `rotate(${(-hDeg).toFixed(2)} 50 50)`);
    }

    if (!started) {
      started = true;
      window.setTimeout(reveal, 220);
    }
  }

  function reveal() {
    dom.loader.classList.add('done');
    window.setTimeout(() => {
      if (dom.loader && dom.loader.parentNode) dom.loader.parentNode.removeChild(dom.loader);
    }, 1600);
    if (window.matchMedia('(pointer: coarse)').matches) {
      dom.touchHint.classList.add('show');
      window.setTimeout(() => dom.touchHint.classList.remove('show'), 7000);
    }
  }

  // Exposed for development debugging (does not affect the simulation)
  window.__aurora = {
    renderer,
    scene,
    camera,
    controls,
    composer,
    bloomPass,
    bokehPass,
    afterimagePass,
    ocean,
    fft,
    env,
    boat,
    wake,
    spray,
    audio,
    weather,
    rain,
    lightning,
    quality,
    setQualityTier,
    params,
    applyParams,
    setCameraMode,
    resetBoat,
    setImmersive,
  };

  requestAnimationFrame(frame);
}

init().catch((err) => {
  console.error(err);
  const loader = document.getElementById('loader');
  if (loader) loader.classList.add('done');
  const fatal = document.getElementById('fatal');
  const msg = document.getElementById('fatalMessage');
  if (fatal) fatal.hidden = false;
  if (msg) msg.textContent = `Unexpected error while starting the simulator: ${err && err.message ? err.message : err}`;
});

# Rain and Storm Implementation Plan

Status: **implemented on `feature/storm-rain`** (phases 1–4, including the optional
Bow windshield droplets). Branch cut from `main` after the FFT ocean
(`feature/sot-ocean`) and the specialized soundscape (`feature/audio-fx`) were
merged and deployed. See "Implementation notes (as built)" at the end of this file.

## Goal

Make heavy weather feel like a real storm and stay consistent across every sense
and system:

- a genuinely overcast, grey, darker storm sky (today the Storm preset still reads
  as a golden sunset with a blown-out sun path);
- rain that you can see, hear and feel on the water, the deck and the hull;
- lightning that lights the clouds and the sea, with thunder that arrives later
  according to the strike distance;
- wet surfaces that dry slowly after the rain stops;
- one shared weather model so visuals, physics, wipers and audio all react to the
  same `storm` / `rain` / `wetness` values.

The calm presets (Golden, Noon, Night) must not change.

## Current state (what already exists)

| Area | Today | File |
| --- | --- | --- |
| Storm factor | `look.storm = clamp((windKn-17)/15,0,1)*0.6 + clamp((waveHs-2.2)/1.4,0,1)*0.4` (Storm preset = 1.0) | `src/environment.js` |
| Storm sky | Sky patch uniforms `uAuroraStorm` (grade tint), `uAuroraWarmth`, `uAuroraNight`; clouds `cloudCoverage/cloudDensity/cloudElevation` | `src/environment.js` |
| Storm glare cause | the low-sun exposure boost (`look.exposure += 0.085 * ...`, `+= 0.055 * ...`) is **not** gated by storm, and the HDR sun disc/glow is only tinted, not dimmed | `src/environment.js` |
| Ocean | `uOvercast` (from `look.storm`) clamps/cools reflections and veils sun specular; storm foam threshold | `src/main.js`, `src/ocean.js` |
| Rain audio | `rainNow = clamp(smoothstep(0.25,0.8,storm) + 0.35*smoothstep(0.78,0.95,clouds),0,1)` drives two noise beds | `src/main.js`, `src/audio.js` |
| Thunder | audio-only random timer inside `OceanAudio.update` when `storm > 0.48` (no visual source) | `src/audio.js` |
| Wipers | animated when `env.look.storm > 0.28 || params.clouds > 0.78` | `src/main.js`, `src/boat.js` |
| Wet look / rain visuals / lightning | none | — |

## Shared weather model (single source of truth)

New `src/weather.js` exporting:

```js
export function computeRain(storm, clouds) {
  // same formula the audio already uses, so nothing drifts
  return clamp(smoothstep(0.25, 0.8, storm) + 0.35 * smoothstep(0.78, 0.95, clouds), 0, 1);
}
export class Weather {
  // rain (0..1), rainTarget, wetness (0..1), storm, wind vector (world xz, m/s)
  update(dt, { storm, clouds, windKn, windDirRad, boatX, boatZ, boatFx, boatFz, boatSpeed })
  // wind: windDirRad * windKn*0.514 + boat velocity (apparent wind for streaks/tilt)
}
```

- `rain` eases toward `rainTarget` (τ ≈ 0.8 s) so preset switches fade in/out.
- `wetness` follows `rainTarget` asymmetrically: wets with τ ≈ 6 s, dries with τ ≈ 38 s.
- `main.js` computes `weather.update(...)` once per frame and passes `weather.rain`
  to audio (replacing `rainNow`) and `weather.wetness` to the boat and rain FX.
- Wipers keep their trigger; optionally reuse `weather.rain > 0.15 || clouds > 0.78`.

## 1. Storm atmosphere (`src/environment.js`)

1. **Gate the low-sun exposure boost** by storm:
   `look.exposure = base * (1 - storm*0.12) + (0.085*(1-smoothstep(0.03,0.13,el)) + 0.055*(1-smoothstep(-0.18,0.03,el))) * (1 - 0.9*storm)`.
2. **Dim the sun in the Sky shader**: extend `patchSkyShaders()` with a new uniform
   `uAuroraOvercast` (equals `clamp(storm,0,1)`, or a separate value if needed):
   - scale the sun disc and the Mie forward-scatter glow by `(1 - 0.88 * uAuroraOvercast)`;
   - keep the small clearing around the sun only partially open in overcast
     (multiply the clearing factor by `1 - 0.8 * uAuroraOvercast`) so the storm sun
     is a faint diffuse patch, not a hole in the clouds;
   - darken/cool the storm grade to roughly `vec3(0.34, 0.40, 0.50)` (current
     `0.46, 0.53, 0.64` is not dark enough against the HDR sky);
   - desaturate warm horizon tint as storm rises (`uAuroraWarmth *= 1 - 0.85*storm`).
3. **Clouds**: in storm push `cloudCoverage` toward `0.95`, `cloudDensity` toward
   `1.45`, lower `cloudElevation` so the deck of cloud fills the sky; increase
   `rayleigh` slightly and `mieCoefficient` (grey diffusion).
4. **Lights / colours**: `sunLight.intensity` factor `(1 - 0.72 * storm)` (was 0.5),
   cooler `hemiLight` colour with +15 % intensity in storm, `look.horizonColor`
   blended to a cold grey in storm, `look.foamColor` slightly grey-blue.
5. **Flash hook**: new `env.setFlash(amount)` (amount 0..1, set every frame by
   `LightningSystem`, 0 when idle) that directly writes:
   - Sky uniform `uAuroraFlash` (adds `vec3(0.55, 0.66, 0.9) * uAuroraFlash` to the
     cloud/sky radiance, weighted by view elevation so the horizon is not lifted);
   - `hemiLight.intensity += flash * 2.4` and a small lift of `look.ambientColor`
     and `look.horizonColor` (values derived from the base look, never accumulated).
   `main.js` must call `syncOceanLook()` after `env.setFlash()` while `flash > 0`
   (today `syncOceanLook()` only runs inside `applyParams()`, line ~376), so the
   ocean's ambient/horizon/foam lighting brightens in the same frame and returns to
   normal right after. PMREM is **not** refreshed for flashes (no `envDirty` flag),
   keeping the 140 ms debounce untouched. Bloom thresholds stay as they are;
   verify the flash itself does not wash the frame.
6. **Ocean haze**: `syncOceanLook` raises `uHaze` in storm (rain mist on the horizon).
7. **Acceptance**: Storm/Chase at 17.1 h shows a grey, cooler sea and sky with no
   golden bloom; Golden/Noon/Night screenshots unchanged (diff-check key pixels).

## 2. Rain visuals (new `src/rain.js` → `RainSystem`)

All rain FX share `weather.rain`, `weather.wetness`, the camera pose, `env.look`
colours and `weather.wind`. One `update(dt, camera, weather, envLook, ocean, time)`.

1. **Rain streaks (world space, camera-following volume)**
   - `InstancedBufferGeometry` of a thin quad, `N = 3000` instances, 1 draw call.
     Each instance stores a seed (xyz in `[0,1)` + speed/length factor).
   - Vertex shader: `p = camPos + wrap(seed * box + fallVel * time - camPos) - box*0.5`
     in a box roughly 44 m (x) × 20 m (y) × 44 m (z); `fallVel = (wind.x*slant,
     -fallSpeed, wind.z*slant)` with `fallSpeed = 9..12 m/s`; the streak quad is
     extruded along the screen-space projection of `fallVel`, length `0.35..0.9 m`
     scaled with rain intensity, width ~1.2–2.2 cm at 1 m (constant pixel width
     clamp 1–2.5 px so distant rain does not alias).
   - Fragment: soft alpha along the streak, `alpha = uIntensity * fade(dist)` with
     fade `smoothstep(22, 4, dist) * smoothstep(0.3, 1.5, dist)` (no streaks inside
     the lens), colour `rainColor = ambientColor*0.9 + sunColor*0.25`, intensity
     ~0.32; `depthTest: true`, `depthWrite: false`, `transparent`, `blending:
     NormalBlending`, `renderOrder` after spray.
   - Tilt: horizontal speed = `wind * 0.35 + boat velocity * 0.25` so rain leans
     with apparent wind and the boat's motion; a gust LFO (±15 %) in the shader
     time term.
   - `visible = rain > 0.02`; uniform `uIntensity = rain`.
   - Works in every camera (Chase, Cinema, Orbit, Bow) because it lives in world
     space around the camera.

2. **Water splashes (rain hitting the sea)**
   - `InstancedBufferGeometry` of a small quad lying on XZ, `M = 220` instances,
     drawn only when `rain > 0.05`.
   - Each instance loops on its own period (0.55–1.05 s): random xz inside a
     26 m radius disc around the camera/boat focus, y = `ocean.sampleHeight(x,z,t)`
     (Gerstner proxy, CPU, cheap) + 0.02; ring expands from 0.04 m to 0.28 m while
     alpha fades (quick in, slow out); soft ring shader with a tiny centre dot.
     Re-seed position on each cycle; `depthWrite: false`, `depthTest: true`.
   - Colour from ambient/sun like the streaks, dimmer (0.22 alpha max).

3. **Deck and hardtop splashes**
   - Reuse the existing spray pool (`SpraySystem.spawn`) with a new low-rate emitter:
     when `rain > 0.35`, emit fine, short-lived mist points on the hardtop
     (`y ≈ 3.6`) and foredeck (`y ≈ 1.9`) positions around the boat transform;
     ~25–45 particles/s, sizes 0.05–0.12 m, life 0.25–0.4 s, tiny upward velocity.
     Reuses the current droplet shader; no new draw call.

4. **Wet boat**
   - `boat.setWetness(w)` (0..1): on gelcoat, teak deck, hardtop and rails, lower
     `roughness` by up to 30 % and `clearcoatRoughness` by up to 50 %, raise
     `clearcoat` by up to 0.15; store base values once at build time and lerp only
     when the value changes by > 0.005 to avoid per-frame material churn.
     `main.js` calls it with `weather.wetness` every frame (cheap early-out).
   - Optional (phase 2b): windshield droplet overlay in the Bow camera — a
     camera-attached transparent plane with an animated droplet shader whose alpha
     is erased inside a wipe wedge that follows the real wiper angle
     (`state.wiper * sin(time*5.2) * 0.48`). Only if time allows; the Bow camera
     already benefits from streaks and deck splashes.

## 3. Lightning and thunder, synchronised (new `src/lightning.js` → `LightningSystem`)

1. **Scheduler**: active when `storm > 0.5 && rain > 0.35`. On activation pick the
   first strike in `rand(1.5, 3.5) s`; afterwards `rand(5, 13) s`, shortened by
   storm (`* lerp(1.0, 0.6, storm)`). Stops cleanly when weather calms.
2. **Strike parameters**: distance `d` in 500–3800 m (35 % near < 1300 m → strong
   crack), bearing random 0–2π relative to world; `strength = lerp(0.45, 1, 1 - (d-500)/3300)`.
   Each strike has 2–3 sub-flashes inside 0.28 s (envelope: instant rise, double
   exponential decay; e.g. pulses at t0, t0+0.07 s, t0+0.16 s with different gains).
3. **Visuals**
   - `flash` scalar 0..1 computed each frame and pushed to `env.setFlash(flash)`:
     sky/cloud illumination, hemisphere-light pulse and a small `look.ambientColor`
     lift (so ocean specular/foam brighten with the flash through the existing
     `syncOceanLook` call). No exposure keyframes — avoids bloom blow-out.
   - **Bolt ribbon** (optional but planned): for near strikes (`d < 2200 m`), a
     camera-facing ribbon built once per strike from a 2-D jagged midpoint-
     displaced polyline in a vertical plane perpendicular to the view bearing;
     2 side branches; additive unlit material `vec3(0.8, 0.88, 1.0) * flash * 2.2`,
     `depthWrite: false`, visible only while `flash > 0.02`; from cloud base
     (`y ≈ 160–220 m` in the shader/geometry) down to the sea at distance `d`;
     a soft glow copy (wider, lower alpha) is enough since WebGL ignores
     `linewidth`. Max 2 live bolts; reuse geometry buffers.
   - The bolt is placed at its world bearing, so in Orbit/Chase it appears on the
     correct side and the ocean reflection/lighting follows.
4. **Audio sync**: on every strike `main.js` calls
   `audio.thunder({ strength, pan, delay: d / 343, near: d < 1500 })`.
   - `pan` = lateral sign of the strike bearing relative to the camera right
     vector (reuse the camera-frame math already in `audio.js`).
   - `delay` 1.5–11 s; `OceanAudio` schedules `_playThunder` at
     `ctx.currentTime + delay` (setTimeout is not used for timing; schedule with
     Web Audio clock or a pending list checked in `update`).
   - `near` controls the mid-band crack layer and how bright the first envelope
     rise is; distant strikes are only low rumble.
   - Remove the autonomous thunder timer from `OceanAudio.update` (or disable it
     when the host passes external thunder) so **every** thunder is backed by a
     flash: the single source of truth becomes `LightningSystem`.
5. **Debug / QA hooks**: `window.__aurora.weather` (rain, wetness, wind),
   `window.__aurora.lightning` with `strike({ distance, bearing, strength })` to
   force a deterministic strike, `lastStrike = { time, distance, delay, flashPeak }`,
   and `audio.debug.thunders`.

## 4. Audio additions (`src/audio.js`)

- Keep the existing rain beds (`rainGain`, `rainMidGain`); drive them from
  `weather.rain`; raise the high-pass centre with wind (`rainFilters`) so storm
  rain hisses harder in gusts; hardtop patter boosted in the Bow camera (already
  1.3×).
- Add a **storm gust howl**: narrow band-pass (≈ 330 Hz, Q ≈ 4) pink-noise layer,
  gain `storm * windNorm * (0.35 + 0.65*gustLFO)`, centre frequency following the
  wind bed; gives the storm a low moan distinct from the rigging whistle.
- `thunder(...)` scheduling as above; keep the 10-voice cap and PBO-free
  behaviour; `autoThunder` flag defaults to `false` once `lightning.js` is wired.
- Optional: a very short downward pitch "flick" on the engine LFO when a close
  lightning/roll occurs is **not** planned (no physical basis).

## 5. Main loop integration (`src/main.js`)

Order inside `frame()` after boat/wake/foam updates:

```
env.update(dt, camera, focus)                     // existing: look, PMREM
weather.update(dt, { storm: env.look.storm, clouds: params.clouds, windKn, windDir, boat })
lightning.update(dt, { storm: env.look.storm, rain: weather.rain, camera })  // → env.setFlash, audio.thunder(...)
rain.update(dt, camera, weather, env.look, ocean, simTime, boat)
spray.emit(..., { windNorm, rain: weather.rain })  // deck splash emitter
boat.setWetness(weather.wetness)
updateCamera(...) / env.update flash application
audio.update(dt, { ..., rain: weather.rain, autoThunder: false })
```

`env.setFlash(flash)` writes the sky uniform and the base-relative light/look
values directly so the same frame renders it; `main.js` then calls
`syncOceanLook()` (today only invoked from `applyParams()`) whenever `flash > 0`
or on the first frame after it drops back to 0, so the ocean's ambient, horizon
and foam lighting pulse with the lightning and settle immediately afterwards.

## 6. Presets and UI

- Keep the Storm preset values (hour 17.1, waves 3.5, wind 32, clouds 0.88); the
  changed sky grade makes it dark and grey without changing sliders. If the fixed
  storm look is too dark against the boat, raise `hemiLight` in storm instead of
  the sun.
- No new slider: rain derives from storm and clouds (already 88 % in Storm). If a
  manual "Rain" slider is wanted later, add it to the panel without touching the
  presets.
- README: document storm look, rain, lightning/thunder, wetness, new files.

## 7. Performance budget

- Rain streaks: 3000 quads = 6000 triangles, 1 draw call, no CPU per-frame loop.
- Water splashes: 220 quads, 1 draw call, ≤ 220 × 8-term Gerstner samples/frame
  on CPU only while raining (reuse `ocean.sampleHeight`).
- Lightning: ≤ 2 ribbons (one geometry per active strike, disposed after),
  additive material, no textures.
- Total extra draw calls ≤ 4; target remains **≥ 55–60 FPS** at 1780×1201 in
  Storm with rain + lightning, Chase/Cinema/Bow/Orbit.
- Fallback: if `renderer.capabilities` / frame budget is tight, reduce instances
  to 1800 streaks / 140 splashes via a single `QUALITY` constant.

## 8. Validation plan (subagents + local)

1. **Visual QA (subagent)**: Storm/Chase (grey sky, no golden wash, rain visible,
   wet boat), Storm/Bow (rain over the bow, deck splashes), Storm/Orbit side,
   Night + storm (rain/foam brightness), Golden/Noon (unchanged), one frame with a
   forced lightning strike (`lightning.strike(...)`) and one 0.4 s after it. No UI
   overlap, bloom balanced, no NaN stripes or z-fighting with the ocean.
2. **Technical/sync QA (subagent)**: `weather.rain` matches audio rain gains and
   wipers; forced strike: flash peaks then `audio.debug.thunders` increments and
   the thunder node starts at `now + d/343` (compare `lastStrike.delay` with the
   scheduled start in a debug field); thunder fires only when storm > 0.5; storm
   physics still finite; FPS and draw calls; console errors/warnings = 0; all
   presets × cameras cycle clean.
3. **Regression QA (subagent)**: English UI, day/night cycle, moon/stars, immersive
   mode, volume/sound toggle, camera modes, reset, presets, README claims.
4. Local: `npm run build`, fresh-tab screenshots before/after, performance wrap of
   `weather/lightning/rain.update`.

## 9. Phases

1. **Phase 1 — Weather core + storm look**: `src/weather.js`, environment storm
   grading/exposure/sun dimming/clouds/lights, `env.setFlash`, main wiring,
   `audio.rain` from `weather.rain`. Screenshot Storm vs Golden.
2. **Phase 2 — Rain**: `src/rain.js` streaks + water splashes + deck mist,
   `boat.setWetness`, README part 1. Visual + perf QA.
3. **Phase 3 — Lightning + thunder sync**: `src/lightning.js`, bolt ribbon,
   `audio.thunder(...)` scheduling, remove autonomous thunder timer, debug hooks.
   Sync QA.
4. **Phase 4 — Optional Bow windshield droplets**, final polish, full 3-subagent
   QA, docs, commit on `feature/storm-rain`.

## 10. Out of scope (follow-ups)

- Real fluid simulation of water running on deck or down the windshield.
- Hail, snow, waterspouts, rain ripples modifying the FFT spectrum or foam buffer.
- Volumetric lightning illumination of cloud interiors (only flat/ribbon bolt +
  sky flash is planned).
- Thunder-induced camera shake (could be added later as a tiny shake tied to
  `flash`/distance).
- A manual Rain slider (rain stays derived from the existing Storm/cloud sliders).

## Files touched (estimate)

- new: `src/weather.js`, `src/rain.js`, `src/lightning.js`
- edit: `src/environment.js` (sky patch uniform + storm look + flash), `src/main.js`
  (wiring, debug API), `src/audio.js` (thunder scheduling, gust howl, external
  rain), `src/boat.js` (wetness), `src/spray.js` (deck emitter, optional),
  `README.md`


## Implementation notes (as built)

- **Weather core (`src/weather.js`)** — `computeRain(storm, clouds)` is the single
  formula; `Weather` eases rain (τ 1.4 s in / 2.2 s out), wetness (τ 6.5 s wetting /
  38 s drying to target `0.35 + 0.65 * rain`), a three-sine gust envelope and the
  apparent airflow (`wind - 0.55 * boat velocity`) used to slant the streaks.
- **Storm look (`src/environment.js`)** — Sky patch: `uAuroraOvercast` removes the
  sun disc and Mie glow (`sundiscColor * (1-o)^2`, in-scatter ×0.5) and mostly seals
  the sun clearing; the grade block desaturates in overcast (82 %) and applies the
  cold grey tint `(0.46, 0.52, 0.63)`; clouds go to 96 % coverage / 1.31 density;
  the low-sun exposure boost is multiplied by `(1 - 0.92 * storm)`; sun/hemi light
  and horizon shift to the cold storm palette. All calm terms are mathematically
  identical to the previous code when `storm = 0`, so Golden/Noon/Night are unchanged.
- **Flash** — `env.setFlash(a)` writes `uAuroraFlash` (`a * 0.95` in the sky patch,
  added as `(0.62, 0.74, 1.0) * flash * smoothstep(-0.03, 0.22, up)`), scales the
  hemisphere light ×(1 + 1.15 a) with a cool tint, and lifts `look.ambientColor` /
  `look.horizonColor` from stored base values; `main.js` calls `syncOceanLook()`
  whenever the flash is (or just was) active. PMREM is not refreshed for flashes.
- **Rain (`src/rain.js`)** — 2,800 instanced screen-facing streak ribbons in a
  44 × 19 × 44 m camera-following box (near fade 1.3–3.2 m, width clamp), 200
  instanced sea splashes (radius 22 m around a point 6 m ahead of the camera,
  height from the Gerstner `sampleHeight` proxy), deck/hardtop mist through the
  spray pool (rates up to ≈ 35 particles/s at full rain), and a Bow-camera
  windshield plane (0.32 m from the lens) with two sliding-drop layers and a wipe
  wedge driven by the real wiper phase `wiper * sin(time * 5.2) * 0.48 * 1.3`.
- **Wet hull (`src/boat.js`)** — `setWetness(w)` lerps roughness ×(1 − 0.3 w),
  clearcoat +0.14 w, clearcoat roughness ×(1 − 0.55 w) and env intensity ×(1 + 0.18 w)
  on ten gelcoat/trim/rail/teak materials, updating only when the value changes by
  more than 0.004.
- **Lightning (`src/lightning.js`)** — scheduler gates on `storm > 0.45 && rain > 0.30`;
  strikes land 550–3600 m away within ±0.85 rad of the camera forward azimuth,
  2–3 pulses over ≈ 0.2 s, exponential decay 14/s; near strikes (< 3200 m) build a
  5-level midpoint-displaced channel with 1–2 forks as an additive ribbon pair
  (core + 3.6× glow), disposed after 0.85 s. `onStrike` forwards
  `{ strength, pan, delay: distance / 343, near: distance < 1500 }` to `audio.thunder`.
- **Audio (`src/audio.js`)** — `thunder()` queues claps against the audio clock
  (`pendingThunder`, max 8) and plays them when `d / 343` elapses; the old
  autonomous thunder timer is gone; `_playThunder` adds a brighter, longer crack
  for near strikes; rain high-pass centre follows wind + gust; a new pink-noise
  gust howl layer (≈ 330 Hz, Q 3.6, ±36 Hz LFO) is driven by `storm`,
  `windNorm` and `gust`.
- **Main loop order** — after `env.update`: `weather.update` → `lightning.update` →
  `env.setFlash` (+ `syncOceanLook` while flashing) → `rain.update` →
  `boat.setWetness` → `audio.update` (receives `weather.rain` and `weather.gust`).
  Debug handles: `window.__aurora.weather`, `.rain`, `.lightning`
  (`strike({ distance, bearing, strength })`, `flash`, `debug`).
- **Tuning after visual review** — the first storm pass kept a bright sun disc
  because a 94 % reduction of the HDR disc (760 × 80) was still far above white;
  the overcast patch now multiplies it by `(1 - o)^2`, desaturates the whole sky and
  scales the cloud layer's direct sun scatter by `(1 - 0.92 * o)` (which removed
  the remaining silver-lining blow-out). Rain streaks within 1.3 m of the lens first
  appeared as giant bars and now fade out before reaching the camera.
- **Tuning after the QA round** —
  - Storm sky: the cloud layer's direct sun scatter is scaled by `(1 - 0.92 o)`
    (this removed the remaining silver-lining blow-out), the sky in-scatter factor
    is 0.42, and the grade block soft-compresses leftover HDR glow
    (`lum / (1 + 0.6 lum)`) before the final cold tint `(0.52, 0.58, 0.69)`. Storm
    now reads as a dark grey overcast with no clipped sun glow.
  - Rain timing: build-up τ = 0.9 s, clearing τ = 0.7 s; rain visuals switch off
    below 6 % (streaks), 9.5 % (splashes) and 7 % (windshield), so a Storm → calm
    preset switch clears the visible rain in about 2 s (measured: 0.97 after 3 s of
    Storm, 0.23 / 0.048 / 0.012 at 1 / 2 / 3 s after switching to Night).
    `Weather.update` eases rain/wetness with the real (unclamped) frame time
    (`wallDt`) so the transition keeps wall-clock timing even at low frame rates.
  - Thunder timing: queued claps are scheduled on `AudioContext.currentTime`
    (real time), not on the frame-accumulated clock, so the clap still lands
    `distance / 343` s after the flash on slow frames (measured error 0.04 s at
    1000 m).
  - Night rain colour: the sun contribution now scales with `sunLight.intensity`
    (was using the warm low-sun colour even after sunset, which tinted night rain
    orange); night streaks/splashes are cool grey-blue.
  - Rain splashes are larger (radius 0.24–0.42 m) with a stronger ring alpha so they
    read in Chase and Orbit views.
  - Windshield drops were rebuilt: 26/38 cells, teardrop with a dragged trail and a
    specular glint, stronger wipe wedge with a wet smear line at the blade edge.
  - Wet hull is more visible: colour darkens by 14 %, roughness −40 %, env
    intensity +30 %, clearcoat roughness −68 % at full wetness.
  - Re-QA notes: the "three ghost moons" seen in one automated Night capture right
    after an Orbit → Chase teleport are AfterimagePass motion-blur residue from the
    scripted camera cut (it settles to one moon within ~3 s, same as before this
    feature). FPS measured cleanly with everything active: 60.6 in Storm/Chase and
    Storm/Bow, 60.6 in Golden/Chase and Golden/Cinema; `audio.update` still costs
    ~0.03–0.08 ms per frame.

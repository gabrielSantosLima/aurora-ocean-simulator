# Optimization Plan — quality-preserving performance work

Status: **implemented on `feature/optimization`** (Tier 1 items 1–6, Tier 2 items
7–10; Tier 3 left as a follow-up that needs a quiet machine to measure). Branch cut
from `feature/storm-rain` (still pending merge into `main`). See "As-built results"
at the end for the measured outcome.

Goal: cut frame time, draw calls, main-thread hitches and audio-thread noise
**without changing what the user sees or hears**. Every item below states the
measured evidence, the change, the expected gain and the risk to quality.

## Baseline measurements (the numbers this plan is built on)

Measured in `?v=optim1` (WebGL2, ANGLE / D3D11, RTX 4060 Ti, drawing buffer
1780×1201, DPR 1, 36–41 shader programs, 61–62 textures, 301 geometries):

| Metric (per frame, all passes) | Golden / Chase | Golden / Cinema | Storm / Chase |
| --- | --- | --- | --- |
| Draw calls | **908** | **1698** | 898 |
| Triangles submitted | 516 k | 1.035 M | 514 k |
| Draw calls with the boat hidden | 128 (**−780, −86 %**) | 138 (**−1560, −92 %**) | — |
| Triangles with the boat hidden | 210 k (−307 k) | 420 k (−615 k) | — |

(All counts in this document are per rendered frame. The original instrumentation
accumulated two frames with `renderer.info.autoReset = false`; those two-frame totals
were divided by two and re-checked with a single-frame measurement: Golden/Chase
536 calls over two frames = 268 per frame, FFT toggle 102 calls over two frames = 51
passes per frame.)

Other toggles measured in Golden / Chase (Δ draw calls / Δ triangles):

| Toggled off | Calls saved | Triangles saved | Note |
| --- | --- | --- | --- |
| Boat (`boat.group.visible=false`) | 780 | 307 k | 297 meshes, 293 unique geometries, 31 materials, 116 k tris; drawn in main, shadow map and reflection (and depth pass in Cinema) |
| Ocean mesh | 294 | 314 k | 197,120 tris (280 rings × 352 segments), 98,912 vertices; 9 vertex texture fetches each; rendered in main + drives the reflection pass |
| Shadow map update | 186 | 79 k | mostly boat casters |
| FFT update (`fft.update` no-op) | ~102 | ~1 k | 3 cascades × 2 IFFTs × (1 spectrum + 16 stages) = **102 fullscreen 256² passes** = 6.7 M fragments + 6.7 M `cos/sin` twiddles per frame |
| AfterimagePass | 1 | 0 | full-screen copy + blend anyway |
| UnrealBloomPass | 11 | 0 | real cost is fill rate, not calls |
| Rain (Storm: streaks + splashes) | 3 | 11.5 k | cheap in calls; keep as is |

CPU / other measurements:

- `fft.setConditions()` (called from `ocean.setSea()` on every wave/wind slider
  `input` event): **45 ms** per call on the main thread — a visible hitch while
  dragging the sliders (the loop regrids all 3 cascades × 65,536 modes and calls
  `jonswap()` twice per mode per cascade).
- `fft.update()` CPU submit: ~0.9–1.1 ms/frame; `audio.update`: 0.03–0.08 ms.
- Clean foreground FPS (earlier, same build family): 60.6 capped in
  Golden/Chase, Golden/Cinema, Storm/Chase, Storm/Bow; an uncapped window
  measured 131 FPS Golden/Chase vs 79 FPS Storm/Chase (storm + rain ≈ +5 ms GPU).
- Boat: 195 `MeshStandardMaterial` + 100 `MeshPhysicalMaterial` + 1 three-group
  hull + 1 decal; only 4 geometries are reused (max reuse 2), so instancing by
  geometry is not the win — **merging by material** is.

## Tier 1 — zero visual/audio loss, highest gain

### 1. Static batching of the yacht (biggest win)
- **What:** after `createBoat()` builds the group, merge every *static* mesh that
  shares a material into one `BufferGeometry` (bake each mesh's matrix relative to
  the boat group, normalise indexed/non-indexed and attribute sets, use
  `BufferGeometryUtils.mergeGeometries`). Keep dynamic objects separate: helm
  wheel, throttle lever, wiper pivots/blades, radar dome, propellers, flag, the
  windshield glass, emissive screens and the cockpit light. Keep the three-group
  hull as is (or merge per group).
- **Expected:** 297 meshes / 31 materials → ~31–36 merged static meshes + ~10–15
  dynamic ones. Boat draw calls ~780 → ~190 per frame (main + shadow + reflection);
  Golden/Chase ~908 → ~270, Golden/Cinema ~1700 → ~480; the shadow, reflection and
  bokeh depth passes shrink by the same factor.
  Triangles unchanged (116 k), vertex shading actually cheaper (less state churn).
- **Quality risk:** none if (a) transparent/decal/emissive ordering is kept
  (`renderOrder`, `transparent`, `depthWrite` groups merged separately), (b) shadow
  flags (`castShadow`/`receiveShadow`) are part of the merge key, (c) mirrored
  meshes keep their negative-scale matrix (normal matrix handled by `applyMatrix4`).
  Verify with Golden/Cinema/Orbit screenshots (pixel diff on static frames).
- **Effort:** medium (one helper in `boat.js`, careful merge keys).

### 2. FFT: one packed RGBA IFFT per cascade + twiddle LUT
- **What:** the butterfly is linear, so the current `A` pass (XY complex pair →
  height, Dx) and `B` pass (XY complex pair → Dz) can run in **one** RGBA texture:
  spectrum pass writes the A pair into `xy` and the B pair into `zw`; each stage
  applies the same butterfly to `xy` and `zw` independently. Output per cascade is a
  single `(h, Dx, Dz, spare)` texture; `outB` / `workB` targets disappear. Replace
  the per-pixel `w = vec2(cos(angle), sin(angle))` with a 256×1 float LUT
  (`cos/sin(2π j/256)`, index `k * 256 / uLen` — always integral).
- **Expected:** 102 → **51** FFT render passes (3 spectrum passes + 48 butterfly stages,
  plus the 1 probe render), ~203 → ~103 draw calls, fragments 6.7 M → 3.35 M, no trig
  in stages, FFT textures 18 → 12,
  FFT CPU submit ~0.9 → ~0.5 ms. In the ocean shaders: 6 FFT samplers → 3, taps per
  cascade 10 → 9 (drop the unused `bC` fetch and the unused `fftHeight`/`fftDisp`
  accumulators).
- **Quality risk:** none — identical arithmetic, same 256² and HalfFloat precision;
  verify the QA numbers (height/variance vs `Hs/4`, evolving output, wave look).
- **Effort:** medium (FFT stage shader, spectrum pass, ocean + foam-sim shader
  samplers, probe).

### 3. Ocean mesh and vertex stage right-sizing
- **What:** (a) the radial grid is 280 rings × 352 segments (197 k tris, 98.9 k
  verts); most rings sit far away where two adjacent rings are many pixels apart.
  Retune to ~112–128 rings × 256 segments (≈ 57–65 k tris) with the same power
  distribution near the camera (keep ring spacing ≤ ~0.5 m within the first 40 m
  and ≤ ~0.35 m in the 40–150 m band); (b) drop cascade 2 from the **vertex**
  displacement (height RMS 0.09 m at 46 m patches — sub-pixel beyond a few dozen
  metres); the fragment shader keeps sampling all 3 cascades for normals, foam and
  peaks.
- **Expected:** ocean triangles −65 % (main + reflection ≈ −250–400 k tris/frame),
  vertex texture fetches 0.89 M → ~0.19 M/frame, vertex shader ALU −35 %.
- **Quality risk:** low; verify swell silhouette near the boat, Orbit close-up and
  horizon line. Keep all three cascades in the fragment path.
- **Effort:** low–medium.

### 4. Remove the 45 ms spectrum-regeneration hitch
- **What:** split `buildInitialSpectra()` into a wind-shape part (peak wavelength,
  directional spreading, partitions, Gaussian field — depends on wind only) and an
  Hs scale: since `h0 ∝ Hs` after variance normalisation, a wave-height-only change
  just rescales the existing `Float32Array`s by `Hs_new / Hs_old` (~0.3 ms for
  196 k floats). When wind changes, regenerate in a **single pass**: loop the
  k-modes once, call `jonswap()` once per mode for wind and once for swell, and
  scatter into the three cascades with the unit partition weights (currently the
  whole mode loop runs 3× and calls `jonswap()` 6× per mode). Coalesce wind
  regenerations to the trailing edge of rapid slider input.
- **Expected:** Wave-height drag: 45 ms → ~0.3 ms per event; wind change: 45 ms →
  ~15 ms (and at most one per drag settle). Presets drop their startup hitch.
- **Quality risk:** none (same spectrum; the wind regeneration keeps the same
  random phases as today).
- **Effort:** low.

### 5. Ocean fragment shader cleanup and wake early-out
- **What:** remove the dead `bC` fetch/`fftHeight`/`fftDisp` accumulation (Tier 1
  item 2 already rewrites these samplers); tighten `wakeField` (keep the
  `uWakeRadius` reject, clamp the loop to the active segment window, skip pairs
  before reading `uWakeD`); drop `uWaveA/uWaveB` CPU updates in `setSea` (the
  Gerstner arrays are no longer read by shaders).
- **Expected:** small fill-rate win on ocean pixels, cleaner code.
- **Quality risk:** none.
- **Effort:** low.

### 6. Audio automation throttling
- **What:** `OceanAudio.update()` issues ~45 `setTargetAtTime` calls per frame
  (≈ 2,700 automation events/s into the audio thread). Keep engine, exhaust, prop,
  hull rush, spray, wake and slams per frame; update slow layers (swell, surf, wind,
  rigging, gust, rain, slosh, ambient filters, pan for distant beds) every 4th
  frame or when the target moved > 1 %.
- **Expected:** ~75 % fewer automation calls; zero audible difference (their time
  constants are ≥ 0.15 s, far slower than 4 frames ≈ 67 ms).
- **Quality risk:** none.
- **Effort:** low.

## Tier 2 — quality-preserving, needs visual A/B verification

### 7. Reflection pass trimming
- **What:** the planar reflection renders the whole scene (boat, sky, spray, rain,
  stars) into a 0.9× buffer with 4× MSAA. (a) Put transient FX (rain streaks, rain
  splashes, spray points, stars) on a layer excluded from the Reflector's virtual
  camera — they are invisible under wave distortion anyway; (b) test 0.75×
  resolution and/or 2× MSAA for the reflection target; the reflection is already
  distorted and blurred by the wave normals.
- **Expected:** reflection fill-rate −35–45 %, fewer pixels in the second-most
  expensive pass (sky clouds + ocean pixels in the mirror). After item 1 the boat
  no longer dominates reflection draw calls.
- **Quality risk:** low–moderate; compare Golden (sun path), Storm, Night (moon
  reflection) side by side before keeping.

### 8. Skip idle post-processing passes
- **What:** `afterimagePass.enabled = damp > 0.001` (Orbit and a stationary Chase
  skip a full-screen HalfFloat copy + blend). In Cinema, the Bokeh depth pass now
  benefits from the merged boat; optionally render its depth only for the boat +
  ocean via layers.
- **Expected:** one full-screen pass saved in Orbit; smaller depth-pass cost.
- **Quality risk:** none (damp is already 0 in Orbit).
- **Effort:** low.

### 9. Adaptive quality governor (optional, for weaker GPUs)
- **What:** a smoothed frame-time monitor that steps down only when needed:
  pixel ratio 1.75 → 1.5 → 1.25, reflection scale 0.9 → 0.75 → 0.6, rain streaks
  2800 → 1600; restore after 6 s above target. Defaults stay at full quality on
  capable GPUs.
- **Expected:** keeps 55–60 FPS on integrated GPUs/high-DPI screens without
  changing the RTX-class experience. Useful because 4K/DPR 1.75 multiplies every
  fill-rate cost by ~3.
- **Quality risk:** none at default settings; degraded tiers are opt-in by
  hardware capability.
- **Effort:** medium.

### 10. GC hygiene
- **What:** preallocate the per-frame arrays in `boat.sampleBoat()` (closure `at`,
  `raw.map`, `pts`) and `fftOcean.requestSurfaceProbe()` (result array + decode
  buffers); reuse one `camera.updateMatrixWorld()` call per frame in `main.js`.
- **Expected:** zero steady-state allocations in the hot path (fewer minor GCs).
- **Quality risk:** none. **Effort:** low.

## Tier 3 — measure first, possible fill-rate trade-offs

### 11. Sky volumetric clouds and bloom fill rate
- Sky and ocean are the two dominant per-pixel costs. Before touching them,
  measure per-pass GPU time (A/B with `gl.finish()` on a quiet machine, or
  `EXT_disjoint_timer_query_webgl2` where available): toggle `env.sky.visible`,
  bloom off, render at half resolution. If Sky dominates on mid GPUs, the
  governor (item 9) can reduce the cloud step/sample count (Sky addon uniforms)
  instead of changing the default look. Bloom: optionally render the bloom chain
  at 0.75× — check the moon/cabin glow look before keeping.
- **Quality risk:** visible only if default settings change — keep them unchanged.

### 12. Things deliberately **not** on the list
- FFT 256² / 3 cascades, HalfFloat precision, the 9-tap finite-difference Jacobian
  in the fragment path, the planar reflection itself, the FFT surface probe, the
  persistent foam ping-pong, rain streak/splash counts, or shadow map size — these
  are what gives the current look; the wins above come from removing waste, not
  from lowering the feature level.
- WebGPU rewrite — out of scope (documented in the ocean plan as a follow-up).

## Suggested execution order and expected end state

1. **Batch the yacht** (item 1) — measure calls/tris again; visual diff check.
2. **FFT packing + LUT** (item 2) + **ocean mesh/vertex trim** (item 3) +
   **fragment cleanup** (item 5) — verify FFT statistics and wave look.
3. **Spectrum hitch** (item 4) + **audio throttling** (item 6) + **GC hygiene**
   (item 10).
4. **Reflection trimming** (item 7) + **idle pass skip** (item 8) with visual A/B.
5. **Adaptive governor** (item 9) and Tier 3 measurements if time allows.

Expected after steps 1–4 (same 1780×1201 output):

- Chase draw calls ~908 → ~270–300; Cinema ~1700 → ~460–500; boat draw calls
  780 → ~190 (main + shadow + reflection combined).
- FFT passes 102 → 51, FFT textures 18 → 12.
- Ocean geometry 197 k → ~60 k tris; vertex texture fetches −80 %.
- No main-thread hitch when dragging Wave height (~0.3 ms) or Wind (~15 ms).
- Audio automation events −75 %; zero per-frame allocations in the hot path.

## How to verify "no quality lost"

- **Pixel checks:** fixed camera poses (Golden/Chase, Golden/Cinema, Storm/Chase,
  Storm/Bow, Night/Chase, Orbit close-up) captured before and after each tier;
  compare with a small pixel-diff tolerance (water/rain/particles are time-varying,
  so compare static poses with time frozen or accept small RMS deltas only where
  expected — FFT packing and boat merging should be bit-identical for the same
  frame inputs).
- **Numeric checks:** `renderer.info` (calls/triangles/geometries/textures) per
  frame with `autoReset=false`; FFT height RMS vs `Hs/4`; probe vs heave; thunder
  delay; `fft.setConditions` timing; `audio.update` timing.
- **Subagent QA:** visual (screenshots + artifacts), technical/perf (numbers,
  FPS on quiet machine), regression (UI, presets, immersive, audio).
- **FPS caveat:** the dev machine's GPU is shared with the user's browser tabs;
  measure FPS when idle, and rely on deterministic counters (calls, tris, passes)
  for the main evidence.


## As-built results (measured on the same 1780×1201 setup)

| Metric (per frame, all passes) | Before | After | Change |
| --- | --- | --- | --- |
| Golden / Chase draw calls | 908 | **268** | −70 % |
| Golden / Chase triangles | 516 k | **375 k** | −27 % |
| Golden / Cinema draw calls | 1698 | **477** | −72 % |
| Golden / Cinema triangles | 1.035 M | **757 k** | −27 % |
| Storm / Chase draw calls | 898 | **271** | −70 % |
| Storm / Chase triangles | 514 k | **378 k** | −26 % |
| Yacht meshes / boat draw calls per frame | 297 meshes / 780 calls | **75 meshes / ~192 calls** | −75 % (tris identical: 116,403) |
| Ocean mesh | 197,120 tris / 98,912 verts | **65,536 tris / 33,153 verts** | −67 % |
| Ocean vertex texture fetches | 9 per vertex (3 per cascade) | **3 per vertex** (1 per cascade) | −67 % |
| Ocean fragment FFT taps | 30 per pixel (10 per cascade) | **12 per pixel** (4 per cascade) | −60 % |
| FFT render passes per frame | 102 (2 IFFTs × 3 cascades) | **51** (1 packed IFFT × 3 cascades) | −50 % |
| FFT draw calls per frame | 102 | **51** | −50 % |
| FFT render targets | 18 (workA/B + outA/B per cascade) | **12** (work + out per cascade) | −6 RTs |
| Scene geometries / textures | 301 / 61–62 | **84 / 53–54** | −72 % / −13 % |
| `fft.setConditions()` — wave height only | 45 ms | **~1 ms** | ×45 |
| `fft.setConditions()` — wind speed | 45 ms | **~12–13 ms** | ×3.5 |
| Reflection target | 0.9× buffer, 4× MSAA | **0.75× buffer, 2× MSAA** | −44 % pixels |
| AfterimagePass | always on | **off when damp = 0** (Orbit) | −1 full-screen pass |
| Audio automation events | ~45 per frame | **~15 per frame** (slow beds every 4th) | −67 % |
| Per-frame allocations (hot path) | boat probe arrays + FFT decode arrays | **none** | — |

What was implemented:

1. **Yacht static batching (`src/boat.js`)** — `mergeStaticMeshes(group)` merges static
   meshes per material (key: material, castShadow, receiveShadow, renderOrder,
   indexed-ness and attribute layout) after baking their matrices, handling mirrored
   instances by flipping winding. `wheel`, `throttleLever`, `radarDome`, wiper pivots,
   propeller groups, the flag and the windshield are flagged `userData.noMerge`.
   297 meshes → 75 (32 materials), identical 116,403 triangles.
2. **Packed FFT + twiddle LUT (`src/fftOcean.js`)** — one RGBA IFFT per cascade:
   the spectrum pass writes the (height, Dx) complex pair into XY and the (Dz, spare)
   pair into ZW; every butterfly applies the same twiddle to both pairs. Twiddles come
   from a 256×1 float LUT instead of `cos/sin` per pixel. Output per cascade is one
   RGBA16F texture `(h, Dx, Dz, spare)`; `outA/outB/workA/workB` are gone. The probe
   and the ocean/foam-sim shaders sample one texture per cascade: vertex 9 → 3
   fetches, fragment 30 → 12 taps (the centre texel is no longer needed because
   heights come from the vertex varying).
3. **Ocean mesh (`src/ocean.js`)** — hybrid radial mapping
   `r(t) = 200·t + 5000·t⁶` with 128 rings × 256 segments (65,536 triangles): ring
   spacing ≤ ~2 m up to 65 m, ≤ ~4 m up to 100 m from the boat, coarse far field.
   Dead Gerstner GPU uniforms (`uWaveA/uWaveB`) and their per-`setSea` updates removed.
4. **Spectrum generation (`src/fftOcean.js`)** — modes outside each cascade's
   wavelength band are rejected with one `sqrt` and two compares; the partition
   weights of neighbouring cascades are only consulted in the two narrow overlap
   bands; JONSWAP is evaluated without `pow()` (multiplications + one `exp`, wind
   spreading via `x⁸`); the unit-variance Gaussian field is cached per wind direction
   (it does not depend on wind speed) so wind-speed changes skip ~125k Gaussian draws;
   wave-height-only changes rescale the cached h0 arrays linearly by `Hs_new / Hs_old`
   (spectrumCache, 0.9 ms).
5. **Fragment cleanup** — dead `fftHeight`/`fftDisp` accumulators and the unused `bC`
   fetch are gone (see item 2's tap reduction).
6. **Audio throttling (`src/audio.js`)** — ambient beds, wind, rigging, gust howl,
   rain and hull lapping refresh every 4th frame (`slow = (frame & 3) === 0`); engine,
   prop, hull rush, spray, wake and all event voices stay per-frame.
7. **Reflection trimming (`src/ocean.js`, `src/main.js`)** — reflection target is 75 %
   of the drawing buffer with 2× MSAA; rain streaks, splashes, windshield overlay,
   spray points and stars are hidden only during the Reflector's pass (wrapping
   `ocean.mesh.onBeforeRender`), so the mirror skips them without affecting the main
   view. `ocean.setReflectionScale(scale)` supports the governor.
8. **Idle pass skip (`src/main.js`)** — `afterimagePass.enabled = damp > 0.001`.
9. **Adaptive quality governor (`src/main.js`, `src/rain.js`)** — tier 0 is the full
   default; tiers 1/2 lower the pixel-ratio cap (1.75 → 1.5 → 1.25), reflection scale
   (0.75 → 0.65 → 0.55) and rain density (2800/200 → 1800/150 → 1400/110). It only
   steps down after a 2 s window below 50 FPS with at least 30 rendered frames
   (background/throttled tabs are ignored), and steps back up after 8 s above 57 FPS.
   Exposed as `window.__aurora.quality` / `setQualityTier(tier)`.
10. **GC hygiene** — `boat.sampleBoat()` uses preallocated hull/point buffers and
    `fftOcean` decodes probe results into a reused array.

Verified locally and by the QA subagents: FFT height/variance statistics match the
targets (Golden 0.42–0.48 vs 0.45, Storm 0.85–1.0 vs 0.875, Noon 0.27–0.33 vs 0.325
across time samples and realisations; Dx/Dz RMS match the pre-optimization values),
probe values finite, 0 console errors/warnings, Golden / Cinema / Storm / Night /
Orbit screenshots visually unchanged, tier switching works (reflection RT
1335×901 → 979×661 → back, rain 2800/200 → 1400/110 → back), thunder delay error
+0.08 s at 1000 m, Storm rain 0.99 after 6 s and clears in 3 s after switching to a
calm preset.

Quality fixes found during optimization QA (pre-existing issues, fixed here):

- **Sun / moon multi-exposure ghosts** — the motion-blur trail pass used to run before
  bloom on linear HDR data, so the residual of a very bright sun or moon disc
  (hundreds of HDR units × damp) still tone-mapped to pure white, producing distinct
  "ghost orbs" in Cinema and Night. The pass order is now RenderPass → BokehPass →
  UnrealBloomPass → OutputPass → AfterimagePass: the trail blends display-referred
  pixels, so bright discs fade like everything else while motion blur on the boat,
  wake and rain is kept. Damp values were trimmed slightly (Cinema 0.24, Chase
  0.08 + 0.22·speed, Bow 0.17·speed). In Orbit the pass is disabled and OutputPass
  renders straight to the screen.
- **Hull side name clipped by the hull curve** — the flat "AURORA" decal plane
  intersected the topsides toward the stern, cutting off the last letters. It is now
  a strip bent along the hull stations (`segs = 12`, 12 mm offset), so the full name
  follows the curved hull on both sides.
- Note on pass state: BokehPass and AfterimagePass flags follow the settled camera
  mode (the camera transition takes ~0.8 s), unchanged from before.

Not done yet (Tier 3): per-pass GPU timing of Sky clouds and bloom on a quiet machine,
and any fill-rate tuning that would depend on it.

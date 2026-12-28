# Optimization Plan — quality-preserving performance work

Status: **analysis + plan, not implemented yet.** Branch `feature/optimization`, cut
from `feature/storm-rain` (which is still pending merge into `main`).

Goal: cut frame time, draw calls, main-thread hitches and audio-thread noise
**without changing what the user sees or hears**. Every item below states the
measured evidence, the change, the expected gain and the risk to quality.

## Baseline measurements (the numbers this plan is built on)

Measured in `?v=optim1` (WebGL2, ANGLE / D3D11, RTX 4060 Ti, drawing buffer
1780×1201, DPR 1, 36–41 shader programs, 61–62 textures, 301 geometries):

| Metric (per frame, all passes) | Golden / Chase | Golden / Cinema | Storm / Chase |
| --- | --- | --- | --- |
| Draw calls | **1816** | **3396** | 1796 |
| Triangles submitted | 1.03 M | 2.07 M | 1.03 M |
| Draw calls with the boat hidden | 256 (**−1560, −86 %**) | 276 (**−3120, −92 %**) | — |
| Triangles with the boat hidden | 0.42 M (−0.61 M) | 0.84 M (−1.23 M) | — |

Other toggles measured in Golden / Chase (Δ draw calls / Δ triangles):

| Toggled off | Calls saved | Triangles saved | Note |
| --- | --- | --- | --- |
| Boat (`boat.group.visible=false`) | 1560 | 614 k | 297 meshes, 293 unique geometries, 31 materials, 116 k tris; drawn in main, shadow map and reflection (and depth pass in Cinema) |
| Ocean mesh | 588 | 628 k | 197,120 tris (280 rings × 352 segments), 98,912 vertices; 9 vertex texture fetches each; rendered in main + drives the reflection pass |
| Shadow map update | 373 | 158 k | mostly boat casters |
| FFT update (`fft.update` no-op) | 203 | ~2 k | 3 cascades × 2 IFFTs × (1 spectrum + 16 stages) = **102 fullscreen 256² passes** = 6.7 M fragments + 6.7 M `cos/sin` twiddles per frame |
| AfterimagePass | 2 | 0 | full-screen copy + blend anyway |
| UnrealBloomPass | 22 | 0 | real cost is fill rate, not calls |
| Rain (Storm: streaks + splashes) | 6 | 23 k | cheap in calls; keep as is |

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
  dynamic ones. Draw calls 1816 → ~500–600 in Chase, 3396 → ~800 in Cinema; shadow
  pass 373 → ~40; reflection and bokeh depth passes shrink by the same factor.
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

- Chase draw calls ~1816 → ~500–600; Cinema ~3396 → ~800–900; shadow ~373 → ~40.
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

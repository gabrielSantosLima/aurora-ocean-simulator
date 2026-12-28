# Sea-of-Thieves-style ocean — implementation plan (branch `feature/sot-ocean`)

## Goal

Move the ocean from a sum of eight hand-tuned Gerstner waves to the technique used by
Sea of Thieves (Rare, SIGGRAPH 2018): a Tessendorf FFT ocean as the physical base,
supplemented by art-directed shading tricks (peak-mask subsurface scattering, a
feedback-blurred foam buffer, area sun specular).

This work lives on its own branch and is not merged or deployed until reviewed.

## Reference techniques and how they map here

| Reference technique | In this branch |
| --- | --- |
| Tessendorf FFT ocean (`h(k,t)`) with choppiness displacement | New `src/fftOcean.js`: three cascaded 256² FFT simulations (wind-sea JONSWAP + swell), two inverse FFTs per cascade (height + horizontal displacement). |
| Horvath directional spectra | Wind-sea JONSWAP with cosine-2s directional spreading plus a separate narrow, angled swell lobe; total variance normalised to the wave-height slider (Hs). |
| Multi-scale cascades without visible repetition | Three patch sizes with non-commensurate ratios (~415 m, 138 m, 46 m); summed in the vertex and fragment shaders. |
| Choppiness peak mask and subsurface colour | Choppiness baked into FFT displacement; the ocean shader derives a crest/fold mask and mixes deep water with the scatter colour. |
| Foam buffer with feedback dispersion | The existing persistent foam target now takes its breaking source from the FFT Jacobian, diffuses through a 3×3 feedback blur, decays, and is blended with the procedural foam lace. |
| Area specular for low sun | Closest-point-on-sphere representative-point specular (Karis 2013) replaces the tight `pow()` highlight for a wide, natural low-sun path. |
| Wake, bow wave and hull wash | Kept from `main`: segment-based Kelvin wake, FFT-driven geometry, analytic bow-wave displacement and hull-wash foam remain layered on top. |

## Architecture

1. **`src/fftOcean.js`**
   - Generates initial complex spectra `h0(k)` on the CPU for three cascades:
     wind-sea JONSWAP + directional spreading, plus a swell JONSWAP lobe. Variance
     is normalised to `(Hs / 4)^2`.
   - Per frame and per cascade: a spectrum pre-pass evolves `h(k,t)` and writes two
     bit-reversed complex spectra; row/column radix-2 inverse FFT passes produce
     `A = (height, Dx)` and `B = (Dz, aux)` textures.
   - Exposes `update(time)`, `setConditions(hs, windDir, windKn, swell)`, the six
     output textures and cascade sizes.
2. **`src/ocean.js`**
   - Vertex shader: replaces the Gerstner loop with FFT displacement (weighted by
     cascade) for position and mirror coordinates.
   - Fragment shader: finite-difference FFT normals and Jacobian from the cascade
     textures, feeding the existing Fresnel/reflection/foam pipeline and the new
     area specular. Analytic detail normals remain as capillary micro-detail.
   - Foam simulation: breaking source is derived from FFT Jacobians; feedback blur
     diffuses foam each frame (dispersion) while preserving the persistent map.
   - CPU `sampleHeight` keeps the Gerstner waves as a physics proxy for buoyancy,
     tuned to the same Hs and wind direction.
3. **`src/main.js`**
   - Creates the FFT ocean, creates the water shader with its textures, calls the
     FFT update before the foam simulation and render, and exposes it for QA.
4. **`src/textures.js` / environment / boat** — unchanged unless QA requires a tweak.

## Implementation notes (as built)

- **Buoyancy instead of a Gerstner-only proxy:** after QA showed the boat hovering
  above the rendered FFT surface, `fftOcean.js` gained a 4x1 half-float probe pass
  (`requestSurfaceProbe` / `sampleSurface`) that returns the displayed surface height
  and horizontal choppy displacement at the four hull points (same cascade weights
  as the vertex shader). `boat.js` reads it via `renderer.readRenderTargetPixelsAsync`
  (PBO + fence, no pipeline stall) with one fixed-point step to invert the horizontal
  displacement; the Gerstner `sampleHeight` remains as a CPU fallback. The FFT update
  now runs before `boat.update` in the frame loop.
- **Foam calibration:** the displacement Jacobian used for the peak mask and
  breaking foam is weighted per cascade with the same `FFT_DISP_WEIGHTS` as the
  vertex displacement (`uCascadeDisp` in the ocean fragment shader and in the foam
  simulation shader), so the fold measure matches the surface actually rendered.
  The foam threshold is `0.695 - 0.058 * clamp((Hs - 1.8) / 1.7, 0, 1) - 0.02 * uWind`
  — roughly 3–4 % whitecap coverage in Golden/Night, sparse in Noon and about a
  tenth of the surface in Storm before the persistent foam buffer adds residue. The
  persistent foam buffer is cleared on every `setSea` so storm foam does not linger
  into calm presets.
- **Foam lighting:** the neutral daylight term was lowered (`0.1 + ...`, floor `0.14`)
  so foam does not read as glowing snow at night.
- **Overcast sun:** an `uOvercast` factor (environment storm look) attenuates the
  ocean sun specular, clamps and cools the reflected radiance and dims the reflection
  so the low storm sun does not bloom into a golden sunset wash. (The storm sky
  itself is environment-owned and unchanged.)
- **Cascade weights:** display weights for `(height, Dx, Dz)` are `[1.0, 0.9, 0.55]`
  (`FFT_DISP_WEIGHTS`), shared by the vertex shader, the Jacobian weights, the foam
  simulation and the height probe.
- **Visual QA follow-ups:** the apparent "ghost moons" in one automated Night capture
  were AfterimagePass motion-blur residue from the scripted camera teleport right
  after an Orbit side view; steady-state Night/Chase shows a single moon.

## Out of scope for this branch (follow-ups)

- Exact depth-buffer intersection foam with arbitrary floating objects (the hull
  wash and stern foam remain analytic/FFT blended approximations).
- Snell's window and underwater camera.
- GPU shallow-water simulation for deck splashes and waterfalls (Mei et al. 2007).
- WebGPU compute-shader FFT (this branch uses WebGL2 fragment FFTs).
- TMA finite-depth spectrum (deep-water JONSWAP is used).

## Validation

- FFT engine: finite values; inverse-FFT convention verified with a seeded test
  (or visual wave shape), spectra normalised to Hs.
- Console: zero errors/warnings on a fresh load.
- Visual QA (subagent): Golden, Cinema, Storm, Night, Orbit close-up, Immersive.
  Check wave shapes (noise-like, non-repeating), foam coverage, bow wave, sun
  reflections and night bloom balance.
- Physics/performance QA (subagent): boat buoyancy and planing still stable,
  FPS, draw calls; all presets × cameras remain finite.
- Regression QA (subagent): UI, English text, day/night cycle, immersive mode.

## Merge criteria

- All QA subagents pass with no blocker-level visual artifacts.
- FPS acceptable at the default viewport (target ≥ 50–60).
- No changes outside the FFT/post-processing scope; README updated; commits on
  `feature/sot-ocean` only, left for review before merging into `main`.

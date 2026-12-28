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

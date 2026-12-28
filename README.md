# Aurora — Boat & Ocean Simulator

**Live demo (GitHub Pages):** https://gabrielsantoslima.github.io/aurora-ocean-simulator/

A real-time ocean simulator built with **Three.js**: a procedural motor yacht, Gerstner waves, planar reflections, dynamic foam, a Kelvin wake, bow spray, a physically inspired sky with volumetric clouds, a textured moon, an immersive mode and procedural audio.

## Highlights

- **Ocean** — eight Gerstner wave components (swell, wind sea and chop) evaluated on both GPU and CPU, multi-scale procedural normal maps, HDR planar reflections, Fresnel, subsurface scattering and sun glitter. A persistent 220 m world-space foam simulation records breaking crests and lets the residue drift with the wind before slowly dissipating; hull-driven bow-wave displacement, shoulder wash and stern wash tie the water to the boat. Whitecaps, wake foam and hull foam all share the same procedural foam textures.
- **Wake** — segment-based Kelvin wake that follows the boat's actual curved path, with a turbulent core, outer V arms and inner-arm dissipation in turns.
- **Sky, sun and moon** — Three.js `Sky` addon with volumetric clouds, warm golden-hour grading and a storm look, plus a full 24-hour day/night cycle: the sun rules the day and sets around 18:00; the moon only rises after sunset, crosses the night sky on its own low arc and sets at dawn. The procedural moon billboard has maria, craters, a gibbous phase, a soft halo and cool moonlight that fills the boat and waves. Both sun and moon are reflected by the ocean. After dark, a twinkling star field fades in behind the moon and is veiled by clouds and storms.
- **Boat** — 12.8 m yacht built entirely in code: lofted hull with gelcoat, pinstripes, hull windows, vents and side name; teak decks; cabin with framed windows, curved windshield and wipers; hardtop with sunroof, roof rails, recessed LED lights, searchlight and twin horns; radar arch with radome, GPS dome and antennas; twin outboards with bronze propellers, two-tone cowls and badges; bow anchor, windlass and roller; stainless cleats, rails and boarding ladder; helm with instrument screens and throttle; cockpit table set for two; life ring, flag pole with a wind-animated ensign, underwater courtesy lights and warm cabin lighting. The hull uses PBR detail maps generated at runtime (gelcoat orange-peel normal/clearcoat maps, fabric weave on upholstery, teak grain and recessed caulking on decks and tables). The steering wheel, throttle lever, wipers (in storm/overcast weather), radar dome and propellers are animated. A planing-hull model adds speed-dependent bow-up trim, planing lift, wave-slope speed coupling and bow-slam impulses with extra spray, all layered on damped heave, pitch and roll springs.
- **Cinematic rendering** — multisampled HDR post-processing chain with adaptive bloom (subtle sun glow by day, rich glow for the moon, cabin lights and courtesy strips at night), depth of field in the Cinema camera focused on the boat, and subtle motion blur that increases with speed.
- **Immersive mode** — hides every piece of UI for clean screenshots, videos or simply enjoying the view.
- **Cameras** — Chase, Cinema (slow orbit), Bow (first-person view from the bow) and Orbit (free camera).
- **Scenes** — Golden, Noon, Storm and Night presets, plus sliders for time, wave height, wind and clouds.
- **Extras** — procedural engine/ocean/wind audio, HUD with speed, RPM, throttle and compass, responsive layout and touch controls.

## Run locally

```bash
npm install
npm run dev -- --host 0.0.0.0
```

Open `http://localhost:5173/` (or the machine's LAN address on port `5173`).

Production build:

```bash
npm run build
npm run preview
```

Deploy to GitHub Pages (pushes the contents of `dist/` to the `gh-pages` branch):

```bash
npm run deploy
```

## Controls

| Action | Keyboard | Touch |
| --- | --- | --- |
| Throttle up / down | `W` / `S` (or `↑` / `↓`) | drag up / down |
| Steer left / right | `A` / `D` (or `←` / `→`) | drag left / right |
| Cameras | `1` Chase · `2` Cinema · `3` Bow · `4` Orbit | HUD buttons |
| Immersive mode on / off | `I` (exit with `Esc` or click the hint) | eye button in the top bar; tap the hint to exit |
| Reset boat | `R` | “Reset boat” button |
| Sound on / off | `M` | “Sound” button |
| Show / hide settings | `H` | “Settings” button |

In **Orbit** camera mode, drag to orbit and use the mouse wheel to zoom.

### Immersive mode

Press `I` or the eye button in the top bar. The top bar, settings panel, HUD, vignette and toasts fade out, leaving only the ocean, the boat, the sky and the sun, moon or stars. Move the pointer to reveal a small “Press Esc or I to exit” pill; after a couple of idle seconds it fades away and the cursor hides as well.

## Settings

- **Scenes:** Golden, Noon, Storm and Night.
- **Time:** full 24-hour cycle (00:00–24:00). It moves the sun across the daytime sky and the moon across the night sky, changing atmosphere, exposure, lighting and when each body is visible: the moon is hidden during the day and only rises after sunset.
- **Wave height:** 0.3 m to 3.6 m (approximate significant wave height).
- **Wind:** changes chop, wave steepness, whitecap coverage and wake strength.
- **Clouds:** cloud coverage of the volumetric sky.

## Project structure

- `src/ocean.js` — radial ocean mesh, Gerstner waves (GPU + CPU), bow-wave displacement, water/foam/wake shaders, persistent foam simulation and the Kelvin wake trail.
- `src/environment.js` — `Sky` with clouds, 24-hour sun and moon cycle, night star field, moonlight, PMREM and colour grading.
- `src/boat.js` — procedural yacht, damped-spring buoyancy, steering and propulsion.
- `src/spray.js` — bow spray and outboard mist particles.
- `src/textures.js` — procedural textures (water normals, foam, teak, boat name).
- `src/audio.js` — synthesized engine, ocean and wind using Web Audio.
- `src/main.js` — main loop, HDR post-processing chain (bloom, depth of field, motion blur, output), cameras, HUD, immersion mode and interactions.
- `src/style.css` — glass UI, immersive-mode transitions and responsive layout.

/**
 * Shared weather model — the single source of truth for rain, surface wetness,
 * gustiness and the apparent wind vector.
 *
 * The simulation state (storm factor, cloud coverage, wind speed, boat velocity)
 * is sampled once per frame here and consumed by the rain system, lightning,
 * ocean/audio mixing, the hull wetness and the wipers, so every system reacts to
 * the same numbers.
 */

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/**
 * Rain intensity (0..1) derived from the storm factor and cloud coverage.
 * Heavy seas and a densely overcast sky both contribute; clear calm weather
 * stays at exactly zero.
 */
export function computeRain(storm, clouds) {
  return clamp(smoothstep(0.25, 0.8, storm) + 0.35 * smoothstep(0.78, 0.95, clouds), 0, 1);
}

export class Weather {
  constructor(windDirRad = Math.PI - 0.22) {
    this.windDirRad = windDirRad;
    this.time = 0;
    this.storm = 0;
    this.rain = 0;
    this.rainTarget = 0;
    this.wetness = 0;
    this.gust = 0.4;
    this.windNorm = 0;
    // True wind velocity (m/s) in world XZ, along the wave/wind direction
    this.windX = 0;
    this.windZ = 0;
    // Apparent airflow over the moving boat (m/s), used to slant the rain
    this.airX = 0;
    this.airZ = 0;
    this.airSpeed = 0;
  }

  /**
   * @param {number} dt seconds
   * @param {{storm:number, clouds:number, windKn:number, boatSpeed:number, boatFx:number, boatFz:number, wallDt?:number}} p
   */
  update(dt, p) {
    this.time += dt;
    // Easing uses real elapsed time when provided, so rain still clears in about a
    // second on slow machines where the clamped simulation dt runs in slow motion.
    const wdt = p.wallDt !== undefined ? Math.max(0, p.wallDt) : dt;
    const storm = clamp(p.storm || 0, 0, 1);
    const clouds = clamp(p.clouds || 0, 0, 1);
    const windKn = Math.max(0, p.windKn || 0);
    this.storm = storm;
    this.windNorm = clamp((windKn - 5) / 30, 0, 1);

    // Rain: appears within about a second when the weather turns and clears just as
    // quickly, so switching from Storm to a calm preset stops the rain promptly
    this.rainTarget = computeRain(storm, clouds);
    const rainTau = this.rainTarget > this.rain ? 0.9 : 0.7;
    this.rain += (this.rainTarget - this.rain) * (1 - Math.exp(-wdt / rainTau));
    if (this.rain < 0.006 && this.rainTarget === 0) this.rain = 0;

    // Wetness: saturates in a few seconds of rain and dries slowly afterwards
    const wetTarget = this.rainTarget > 0.04 ? Math.min(1, 0.32 + 0.68 * this.rainTarget) : 0;
    const wetTau = wetTarget > this.wetness ? 5.5 : 34;
    this.wetness += (wetTarget - this.wetness) * (1 - Math.exp(-wdt / wetTau));
    if (this.wetness < 0.002 && wetTarget === 0) this.wetness = 0;

    // Slow gust envelope shared by rain slant, the audio howl and lightning pacing
    const g =
      0.5 +
      0.27 * Math.sin(this.time * 0.57 + 1.1) +
      0.2 * Math.sin(this.time * 1.31 + 0.4) +
      0.08 * Math.sin(this.time * 2.9 + 2.2);
    this.gust = clamp(g, 0, 1);

    // Wind velocity along the wave/wind propagation direction
    const ws = windKn * 0.514444;
    const wx = Math.sin(this.windDirRad) * ws;
    const wz = Math.cos(this.windDirRad) * ws;
    this.windX = wx;
    this.windZ = wz;

    // Apparent airflow over the boat: true wind minus part of the boat velocity
    const bs = (p.boatSpeed || 0) * 0.55;
    this.airX = wx - (p.boatFx || 0) * bs;
    this.airZ = wz - (p.boatFz || 0) * bs;
    this.airSpeed = Math.sqrt(this.airX * this.airX + this.airZ * this.airZ);
  }
}

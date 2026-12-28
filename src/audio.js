/**
 * Procedural, simulation-driven soundscape for Aurora — no external audio files.
 *
 * Specialised layers, all synthesised with Web Audio:
 *  - twin outboard engines: firing-order saw pair + half-order sub + AM exhaust
 *    noise, soft-clipped and double-low-passed; firing frequency follows the
 *    simulated RPM, throttle and planing load
 *  - propeller ventilation once the hull is on plane
 *  - hull rush, bow-spray hiss, wake churn and water lapping, driven by the same
 *    emission rates the spray particle system actually uses and by the hull's
 *    vertical / roll motion
 *  - ambient swell, whitecap surf, gusting wind, rigging whistle and rain
 *  - discrete events: bow slams (with low thump), wiper reversals and distant
 *    thunder rolls in heavy weather
 *  - stereo panning and distance attenuation computed from the camera and boat
 *    pose, so Orbit / Chase / Cinema / Bow cameras hear the boat from where they are
 *  - synthetic open-sea ambience convolution, bus compression and master volume
 */

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const rand = (a, b) => a + Math.random() * (b - a);
const makePanner = (ctx, value = 0) => {
  const p = ctx.createStereoPanner();
  p.pan.value = value;
  return p;
};
const makeBiquad = (ctx, type, freq, q) => {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  f.Q.value = q;
  return f;
};
const smoothstep = (a, b, x) => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Seamless looping noise buffer; the loop point is equal-power crossfaded. */
function makeNoiseBuffer(ctx, seconds, color) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const fade = Math.floor(rate * 0.4);
  const raw = new Float32Array(len + fade);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let brown = 0;
  for (let i = 0; i < raw.length; i++) {
    const white = Math.random() * 2 - 1;
    if (color === 'pink') {
      b0 = 0.99886 * b0 + white * 0.0555179;
      b1 = 0.99332 * b1 + white * 0.0750759;
      b2 = 0.969 * b2 + white * 0.153852;
      b3 = 0.8665 * b3 + white * 0.3104856;
      b4 = 0.55 * b4 + white * 0.5329522;
      b5 = -0.7616 * b5 - white * 0.016898;
      raw[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11;
      b6 = white * 0.115926;
    } else if (color === 'brown') {
      brown = (brown + 0.02 * white) / 1.02;
      raw[i] = brown * 3.5;
    } else {
      raw[i] = white * 0.9;
    }
  }
  const data = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    if (i < fade) {
      const t = i / fade;
      data[i] = raw[i] * Math.sqrt(t) + raw[len + i] * Math.sqrt(1 - t);
    } else {
      data[i] = raw[i];
    }
  }
  const buf = ctx.createBuffer(1, len, rate);
  buf.copyToChannel(data, 0);
  return buf;
}

/** Short synthetic stereo impulse response: a diffuse, darkening open-sea tail. */
function makeImpulseResponse(ctx, seconds, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < len; i++) {
      const t = i / len;
      // high frequencies die faster than lows: the one-pole low-pass closes over time
      lp += (Math.random() * 2 - 1 - lp) * (0.5 - 0.4 * t);
      d[i] = lp * Math.pow(1 - t, decay) * Math.min(1, i / (rate * 0.012));
    }
  }
  return buf;
}

export class OceanAudio {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.nodes = null;
    this.volume = 0.8;
    this.clock = 0;
    this.rpm = 820;
    this.prevSlam = 0;
    this.lastSlam = -10;
    this.prevWiperK = null;
    // Thunder claps queued by the lightning system: { at, strength, pan, near }
    this.pendingThunder = [];
    this.activeEvents = 0;
    this.frame = 0;
    this.debug = { slams: 0, thunders: 0, wipers: 0 };
    this._meterBuf = null;
  }

  async enable() {
    try {
      if (!this.ctx) this._build();
      await this.ctx.resume();
      this.enabled = true;
      this.pendingThunder.length = 0;
      const now = this.ctx.currentTime;
      const g = this.nodes.master.gain;
      g.cancelScheduledValues(now);
      g.setTargetAtTime(this.volume, now, 0.3);
    } catch (err) {
      console.warn('Audio unavailable:', err);
      this.enabled = false;
    }
  }

  disable() {
    this.enabled = false;
    if (!this.ctx || !this.nodes) return;
    const now = this.ctx.currentTime;
    const g = this.nodes.master.gain;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(0.0, now, 0.16);
  }

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    if (this.enabled && this.ctx && this.nodes) {
      const now = this.ctx.currentTime;
      this.nodes.master.gain.setTargetAtTime(this.volume, now, 0.06);
    }
  }

  /** Output metering for diagnostics / QA (post-compressor, post-volume). */
  meter() {
    if (!this.ctx || !this.nodes) return { rms: 0, peak: 0, state: 'none', enabled: this.enabled };
    const an = this.nodes.analyser;
    if (!this._meterBuf || this._meterBuf.length !== an.fftSize) this._meterBuf = new Float32Array(an.fftSize);
    an.getFloatTimeDomainData(this._meterBuf);
    let sum = 0;
    let peak = 0;
    for (let i = 0; i < this._meterBuf.length; i++) {
      const v = this._meterBuf[i];
      sum += v * v;
      if (Math.abs(v) > peak) peak = Math.abs(v);
    }
    return { rms: Math.sqrt(sum / this._meterBuf.length), peak, state: this.ctx.state, enabled: this.enabled };
  }

  _build() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx({ latencyHint: 'interactive' });
    this.ctx = ctx;
    const now = ctx.currentTime;

    // ------------------------- Shared helpers -------------------------
    const gain = (v = 0) => {
      const g = ctx.createGain();
      g.gain.value = v;
      return g;
    };
    const biquad = (type, freq, q, gainDb) => {
      const f = makeBiquad(ctx, type, freq, q);
      if (gainDb !== undefined) f.gain.value = gainDb;
      return f;
    };
    const osc = (type, freq) => {
      const o = ctx.createOscillator();
      o.type = type;
      o.frequency.value = freq;
      o.start(now);
      return o;
    };
    const panner = (v = 0) => makePanner(ctx, v);
    const noise = {
      white: makeNoiseBuffer(ctx, 5, 'white'),
      pink: makeNoiseBuffer(ctx, 5, 'pink'),
      brown: makeNoiseBuffer(ctx, 5, 'brown'),
    };
    /** Looping noise source with a random start offset so layers stay decorrelated. */
    const noiseSrc = (kind) => {
      const s = ctx.createBufferSource();
      s.buffer = noise[kind];
      s.loop = true;
      s.start(now, Math.random() * (noise[kind].duration - 0.1));
      return s;
    };
    /** Sine LFO (optionally phase-offset) wired into an AudioParam. */
    const lfo = (freq, depth, param, phase = 0) => {
      const o = ctx.createOscillator();
      o.type = 'sine';
      o.frequency.value = freq;
      const g = gain(depth);
      o.connect(g).connect(param);
      o.start(now + phase);
      return o;
    };
    /** Stereo ambient bed: two decorrelated filtered noise sources, panned wide. */
    const stereoBed = (kind, type, freq, q, spread, level) => {
      const out = gain(level);
      const filters = [];
      for (const side of [-1, 1]) {
        const f = biquad(type, freq, q);
        noiseSrc(kind).connect(f).connect(panner(side * spread)).connect(out);
        filters.push(f);
      }
      return { out, filters };
    };
    // ------------------------- Mix bus / master -------------------------
    const master = gain(0.0);
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 16;
    comp.ratio.value = 3.2;
    comp.attack.value = 0.008;
    comp.release.value = 0.22;
    const mix = gain(1.6);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.6;
    mix.connect(comp).connect(master).connect(analyser).connect(ctx.destination);

    // Synthetic open-sea ambience send (one-shots and engine/whistle feed it lightly)
    const convolver = ctx.createConvolver();
    convolver.buffer = makeImpulseResponse(ctx, 2.4, 3.0);
    const verbSend = gain(1.0);
    const verbWet = gain(0.5);
    verbSend.connect(convolver).connect(verbWet).connect(comp);

    // ------------------------- Twin outboard engines -------------------------
    // Firing order of a 4-cylinder 4-stroke outboard pair (two firings per rev),
    // with the second engine slightly detuned for the slow twin beating.
    const sternPan = panner(0);
    sternPan.connect(mix);
    const engSum = gain(1.0);
    engSum.connect(sternPan);
    const engSend = gain(0.09);
    sternPan.connect(engSend).connect(verbSend);

    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) {
      const x = (i / 1023) * 2 - 1;
      curve[i] = Math.tanh(x * 2.1) / Math.tanh(2.1);
    }
    shaper.curve = curve;
    shaper.oversample = '2x';
    const engLP1 = biquad('lowpass', 220, 0.7);
    const engLP2 = biquad('lowpass', 300, 0.5);
    const engAM = gain(0.86); // lumpy firing-rate amplitude modulation
    const engPost = gain(0.05);
    const engA = osc('sawtooth', 95);
    const engB = osc('sawtooth', 95.7);
    const engSub = osc('sine', 47.5);
    engA.connect(gain(0.5)).connect(shaper);
    engB.connect(gain(0.42)).connect(shaper);
    engSub.connect(gain(0.62)).connect(shaper);
    shaper.connect(engLP1).connect(engLP2).connect(engAM).connect(engPost).connect(engSum);
    const engAmLfo = osc('sine', 95);
    const engAmDepth = gain(0.1);
    engAmLfo.connect(engAmDepth).connect(engAM.gain);

    // Exhaust pulses: band-passed noise gated at the firing rate
    const exhBP = biquad('bandpass', 230, 0.9);
    const exhAM = gain(0.5);
    const exhGain = gain(0.02);
    noiseSrc('pink').connect(exhBP).connect(exhAM).connect(exhGain).connect(engSum);
    const exhLfo = osc('sine', 95);
    const exhLfoDepth = gain(0.42);
    exhLfo.connect(exhLfoDepth).connect(exhAM.gain);

    // Propeller ventilation / cavitation once the hull is on plane
    const propBP = biquad('bandpass', 820, 1.15);
    const propAM = gain(0.66);
    const propGain = gain(0.0);
    noiseSrc('white').connect(propBP).connect(propAM).connect(propGain).connect(sternPan);
    const propLfo = osc('sine', 3.1);
    const propLfoDepth = gain(0.3);
    propLfo.connect(propLfoDepth).connect(propAM.gain);

    // ------------------------- Bow: hull rush + spray hiss -------------------------
    const bowPan = panner(0);
    bowPan.connect(mix);
    const bowSend = gain(0.12);
    bowPan.connect(bowSend).connect(verbSend);

    const hullRushBP = biquad('bandpass', 520, 0.5);
    const hullRushGain = gain(0.0);
    noiseSrc('pink').connect(hullRushBP).connect(hullRushGain).connect(bowPan);

    const sprayHP = biquad('highpass', 2600, 0.5);
    const sprayBP = biquad('bandpass', 5200, 0.45);
    const sprayAM = gain(0.82);
    const sprayGain = gain(0.0);
    noiseSrc('white').connect(sprayHP).connect(sprayBP).connect(sprayAM).connect(sprayGain).connect(bowPan);
    const sprayLfo = osc('sine', 7.7);
    const sprayLfoDepth = gain(0.16);
    sprayLfo.connect(sprayLfoDepth).connect(sprayAM.gain);

    // ------------------------- Stern wake churn -------------------------
    const wakePan = panner(0);
    wakePan.connect(mix);
    const wakeBP = biquad('bandpass', 300, 0.85);
    const wakeAM = gain(0.85);
    const wakeGain = gain(0.0);
    noiseSrc('brown').connect(wakeBP).connect(wakeAM).connect(wakeGain).connect(wakePan);
    const wakeLfo = osc('sine', 5.2);
    const wakeLfoDepth = gain(0.14);
    wakeLfo.connect(wakeLfoDepth).connect(wakeAM.gain);

    // ------------------------- Ambient sea / weather beds -------------------------
    // Swell rumble (low brown noise, breathing slowly like wave sets)
    const swellBed = stereoBed('brown', 'lowpass', 320, 0.48, 0.85, 0.05);
    const swellAM = gain(0.82);
    swellBed.out.connect(swellAM).connect(mix);
    lfo(0.083, 0.1, swellAM.gain);
    lfo(0.137, 0.08, swellAM.gain);
    const swellSend = gain(0.12);
    swellAM.connect(swellSend).connect(verbSend);

    // Whitecap surf hiss
    const surfBed = stereoBed('pink', 'bandpass', 2800, 0.35, 0.9, 0.0);
    const surfAM = gain(0.8);
    surfBed.out.connect(surfAM).connect(mix);
    lfo(0.11, 0.12, surfAM.gain);
    lfo(0.29, 0.08, surfAM.gain);

    // Wind bed, gusting slowly
    const windBed = stereoBed('pink', 'bandpass', 420, 0.62, 0.8, 0.0);
    const windAM = gain(0.72);
    windBed.out.connect(windAM).connect(mix);
    lfo(0.091, 0.16, windAM.gain);
    lfo(0.233, 0.1, windAM.gain);

    // Rigging / radar-arch whistle in the apparent wind
    const riggingOut = gain(0.0);
    riggingOut.connect(mix);
    const riggingBP = biquad('bandpass', 620, 15);
    const riggingHiBP = biquad('bandpass', 1650, 20);
    noiseSrc('white').connect(riggingBP).connect(riggingOut);
    const riggingHiGain = gain(0.5);
    noiseSrc('white').connect(riggingHiBP).connect(riggingHiGain).connect(riggingOut);
    lfo(0.9, 14, riggingBP.frequency);
    lfo(1.3, 22, riggingHiBP.frequency, 0.7);

    // Storm gust howl: low moan through the rigging and radar arch in heavy wind
    const gustOut = gain(0.0);
    gustOut.connect(mix);
    const gustBP = biquad('bandpass', 330, 3.6);
    noiseSrc('pink').connect(gustBP).connect(gustOut);
    lfo(0.41, 36, gustBP.frequency);

    // Rain: high hiss (open drops) + mid patter (hardtop and seats)
    const rainBed = stereoBed('white', 'highpass', 2500, 0.5, 0.8, 0.0);
    const rainMidBed = stereoBed('pink', 'bandpass', 1100, 0.5, 0.6, 0.0);
    rainBed.out.connect(mix);
    rainMidBed.out.connect(mix);

    // Water lapping along the hull (localized, driven by hull motion)
    const sloshPan = panner(0);
    sloshPan.connect(mix);
    const sloshBP = biquad('bandpass', 820, 0.75);
    const sloshAM = gain(0.8);
    const sloshGain = gain(0.0);
    noiseSrc('pink').connect(sloshBP).connect(sloshAM).connect(sloshGain).connect(sloshPan);
    lfo(0.7, 0.14, sloshAM.gain);
    const sloshLfo2 = osc('sine', 1.9);
    const sloshLfo2Depth = gain(0.1);
    sloshLfo2.connect(sloshLfo2Depth).connect(sloshAM.gain);

    this.nodes = {
      master, comp, mix, analyser, verbSend, convolver,
      noise,
      sternPan, engSum, engA, engB, engSub, engLP1, engLP2, engAM, engPost, engAmLfo, engAmDepth,
      exhBP, exhAM, exhGain, exhLfo,
      propBP, propAM, propGain,
      bowPan, hullRushBP, hullRushGain, sprayBP, sprayAM, sprayGain,
      wakePan, wakeBP, wakeAM, wakeGain,
      swellAM, swellFilters: swellBed.filters,
      surfAM, surfFilters: surfBed.filters,
      windAM, windFilters: windBed.filters,
      riggingOut, riggingBP, riggingHiBP, riggingHiGain,
      gustOut, gustBP,
      rainGain: rainBed.out, rainFilters: rainBed.filters,
      rainMidGain: rainMidBed.out, rainMidFilters: rainMidBed.filters,
      sloshPan, sloshBP, sloshAM, sloshGain,
    };

    // Pause synthesis while the tab is hidden, resume when it comes back.
    document.addEventListener('visibilitychange', () => {
      if (!this.ctx || !this.enabled) return;
      if (document.hidden) this.ctx.suspend();
      else this.ctx.resume();
    });
  }

  // ---------------------------------------------------------------------
  //  One-shot events
  // ---------------------------------------------------------------------

  /** Disconnects a finished one-shot voice and releases its event slot. */
  _finishOneShot(primary, cleanupNodes) {
    primary.onended = () => {
      this.activeEvents = Math.max(0, this.activeEvents - 1);
      for (const n of cleanupNodes) {
        try {
          n.disconnect();
        } catch {
          /* already disconnected */
        }
      }
    };
  }

  /** Bow slam: band-passed body splash sweeping down, brief high hiss and a low thump. */
  _playSlam(amount, pan, att) {
    if (!this.ctx || this.activeEvents >= 10) return;
    const ctx = this.ctx;
    const n = this.nodes;
    const t = ctx.currentTime;
    this.activeEvents++;
    this.debug.slams++;

    const out = ctx.createGain();
    out.gain.value = att;
    const p = makePanner(ctx, pan);
    p.connect(out);
    out.connect(n.mix);
    const send = ctx.createGain();
    send.gain.value = 0.32;
    out.connect(send);
    send.connect(n.verbSend);

    const peak = 0.15 + 0.28 * amount;

    // Splash body
    const splash = ctx.createBufferSource();
    splash.buffer = n.noise.white;
    const bp = makeBiquad(ctx, 'bandpass', 2400, 0.7);
    bp.frequency.setValueAtTime(2300, t);
    bp.frequency.exponentialRampToValueAtTime(520, t + 0.42);
    const sg = ctx.createGain();
    sg.gain.setValueAtTime(0.0001, t);
    sg.gain.linearRampToValueAtTime(peak, t + 0.014);
    sg.gain.exponentialRampToValueAtTime(0.0001, t + 0.62);
    splash.connect(bp).connect(sg).connect(p);
    splash.start(t, Math.random() * 3.5, 0.68);

    // High hiss of breaking droplets
    const hiss = ctx.createBufferSource();
    hiss.buffer = n.noise.white;
    const hp = makeBiquad(ctx, 'highpass', 3600, 0.5);
    const hg = ctx.createGain();
    hg.gain.setValueAtTime(0.0001, t);
    hg.gain.linearRampToValueAtTime(peak * 0.38, t + 0.01);
    hg.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    hiss.connect(hp).connect(hg).connect(p);
    hiss.start(t, Math.random() * 3.8, 0.3);

    // Low hull thump
    const thump = ctx.createOscillator();
    thump.type = 'sine';
    thump.frequency.setValueAtTime(98, t);
    thump.frequency.exponentialRampToValueAtTime(42, t + 0.3);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0.0001, t);
    tg.gain.linearRampToValueAtTime(0.28 * amount, t + 0.012);
    tg.gain.exponentialRampToValueAtTime(0.0001, t + 0.4);
    thump.connect(tg).connect(p);
    thump.start(t);
    thump.stop(t + 0.45);

    this._finishOneShot(splash, [p, out, send, bp, sg, hp, hg, tg]);
  }

  /** Wiper blade reversal: soft rubber swipe and a small motor clunk. */
  _playWiper(level, pan) {
    if (!this.ctx || this.activeEvents >= 10) return;
    const ctx = this.ctx;
    const n = this.nodes;
    const t = ctx.currentTime;
    this.activeEvents++;
    this.debug.wipers++;

    const out = ctx.createGain();
    out.gain.value = 1;
    const p = makePanner(ctx, pan);
    p.connect(out);
    out.connect(n.mix);

    const swipe = ctx.createBufferSource();
    swipe.buffer = n.noise.pink;
    const bp = makeBiquad(ctx, 'bandpass', 1050, 2.4);
    bp.frequency.setValueAtTime(900, t);
    bp.frequency.linearRampToValueAtTime(1250, t + 0.14);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.05 * level, t + 0.03);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.17);
    swipe.connect(bp).connect(g).connect(p);
    swipe.start(t, Math.random() * 3, 0.2);

    const clunk = ctx.createOscillator();
    clunk.type = 'sine';
    clunk.frequency.setValueAtTime(155, t);
    clunk.frequency.exponentialRampToValueAtTime(92, t + 0.07);
    const cg = ctx.createGain();
    cg.gain.setValueAtTime(0.0001, t);
    cg.gain.linearRampToValueAtTime(0.055 * level, t + 0.008);
    cg.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
    clunk.connect(cg).connect(p);
    clunk.start(t);
    clunk.stop(t + 0.14);

    this._finishOneShot(swipe, [p, out, bp, g, cg]);
  }

  /**
   * Queues a thunder clap produced by a lightning strike. `delay` is the sound
   * propagation time (distance / 343 m/s) in seconds; the clap starts once the
   * audio clock reaches it, so the rumble arrives after the flash.
   */
  thunder({ strength = 0.7, pan = 0, delay = 0, near = false } = {}) {
    if (!this.ctx || !this.nodes || !this.enabled) return;
    if (this.pendingThunder.length >= 8) this.pendingThunder.shift();
    // Schedule against the Web Audio clock (real time), not the frame clock, so the
    // clap still arrives distance / 343 s later even when the frame rate drops.
    this.pendingThunder.push({ at: this.ctx.currentTime + Math.max(0, delay), strength, pan, near });
  }

  /** Storm thunder: long low rumble with a mid-band crack for close strikes. */
  _playThunder(strength, pan, near = false) {
    if (!this.ctx || this.activeEvents >= 10) return;
    const ctx = this.ctx;
    const n = this.nodes;
    const t = ctx.currentTime;
    const dur = 2.6 + strength * 1.8 + Math.random() * 0.9;
    this.activeEvents++;
    this.debug.thunders++;

    const p = makePanner(ctx, pan);
    p.pan.setValueAtTime(pan, t);
    p.pan.linearRampToValueAtTime(clamp(pan + rand(-0.25, 0.25), -1, 1), t + dur);
    const out = ctx.createGain();
    out.gain.value = 0.9;
    p.connect(out);
    out.connect(n.mix);
    const send = ctx.createGain();
    send.gain.value = 0.5;
    out.connect(send);
    send.connect(n.verbSend);

    // Rolling rumble
    const rumble = ctx.createBufferSource();
    rumble.buffer = n.noise.brown;
    rumble.loop = true;
    const lp = makeBiquad(ctx, 'lowpass', 180, 0.6);
    lp.frequency.setValueAtTime(170 + 90 * strength, t);
    lp.frequency.exponentialRampToValueAtTime(68, t + dur);
    const g = ctx.createGain();
    const peak = 0.2 + 0.2 * strength;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(peak * 0.5, t + 0.14 + 0.12 * (1 - strength));
    g.gain.linearRampToValueAtTime(peak, t + 0.38 + 0.25 * strength);
    g.gain.exponentialRampToValueAtTime(peak * 0.32, t + dur * 0.5);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    rumble.connect(lp).connect(g).connect(p);
    rumble.start(t, Math.random() * 2);
    rumble.stop(t + dur + 0.05);

    // Closer strikes get a short mid-band crack and a brighter, faster roll
    if (near || strength > 0.72) {
      const crack = ctx.createBufferSource();
      crack.buffer = n.noise.pink;
      const cbp = makeBiquad(ctx, 'bandpass', 480, 0.6);
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0.0001, t);
      cg.gain.linearRampToValueAtTime((near ? 0.17 : 0.11) * strength, t + 0.028);
      cg.gain.exponentialRampToValueAtTime(0.0001, t + (near ? 0.75 : 0.5));
      crack.connect(cbp).connect(cg).connect(p);
      crack.start(t, Math.random() * 3, 0.6);
    }

    this._finishOneShot(rumble, [p, out, send, lp, g]);
  }

  // ---------------------------------------------------------------------
  //  Per-frame update
  // ---------------------------------------------------------------------

  /**
   * @param {number} dt seconds since the previous frame
   * @param {object} p simulation snapshot:
   *   camera, cameraMode, boatPos [x,y,z], fwd [x,z], time,
   *   rpm, speedNorm, throttle, plane, slam, vHeave, vRoll, wiper,
   *   windNorm, waveScale, storm, rain, night, spray {bow, slam, stern}
   */
  update(dt, p) {
    if (!this.ctx || !this.nodes) return;
    this.clock += dt;
    if (!this.enabled) return;
    this.frame++;
    // Slow ambient layers are refreshed every 4th frame (their time constants are
    // 0.15-0.6 s, so 66 ms of latency is inaudible); engine, spray, wake and all
    // event layers stay per-frame. This cuts AudioParam automation events by ~70 %.
    const slow = (this.frame & 3) === 0;
    const n = this.nodes;
    const t = this.ctx.currentTime;
    const set = (param, value, tc = 0.12) => param.setTargetAtTime(value, t, tc);

    const speedNorm = clamp(p.speedNorm || 0, 0, 1.2);
    const throttle = clamp(p.throttle || 0, 0, 1);
    const plane = clamp(p.plane || 0, 0, 1);
    const windNorm = clamp(p.windNorm || 0, 0, 1);
    const waveScale = clamp(p.waveScale || 0, 0, 2.4);
    const storm = clamp(p.storm || 0, 0, 1);
    const rain = clamp(p.rain || 0, 0, 1);
    const helmMode = p.cameraMode === 'helm';

    // ---- Spatialisation: where is each source relative to the camera? ----
    let cam = { px: 0, py: 5, pz: 10, rx: 1, ry: 0, rz: 0, fx: 0, fy: 0, fz: -1 };
    if (p.camera) {
      const m = p.camera.matrixWorld.elements;
      cam = { px: m[12], py: m[13], pz: m[14], rx: m[0], ry: m[1], rz: m[2], fx: -m[8], fy: -m[9], fz: -m[10] };
    }
    const locate = (wx, wy, wz, spread, behindMuffle, attRef, attK) => {
      const dx = wx - cam.px;
      const dy = wy - cam.py;
      const dz = wz - cam.pz;
      const dist = Math.max(0.5, Math.sqrt(dx * dx + dy * dy + dz * dz));
      const lateral = (dx * cam.rx + dy * cam.ry + dz * cam.rz) / dist;
      const frontal = (dx * cam.fx + dy * cam.fy + dz * cam.fz) / dist; // +1 ahead, -1 behind
      const pan = clamp(lateral * spread, -0.92, 0.92);
      const behind = behindMuffle ? smoothstep(0.05, -0.75, frontal) : 0;
      const att = (1 / (1 + Math.max(0, dist - attRef) * attK)) * (1 - 0.22 * behind);
      return { pan, behind, att };
    };
    const bp = p.boatPos || [0, 0, 0];
    const fw = p.fwd || [0, 1];
    const sternLoc = locate(bp[0] - fw[0] * 6.4, bp[1] + 0.5, bp[2] - fw[1] * 6.4, 0.75, true, 4.5, 0.055);
    const bowLoc = locate(bp[0] + fw[0] * 4.3, bp[1] + 0.5, bp[2] + fw[1] * 4.3, 0.7, false, 3.5, 0.05);
    const wakeLoc = locate(bp[0] - fw[0] * 9.5, bp[1] + 0.2, bp[2] - fw[1] * 9.5, 0.8, true, 5, 0.05);
    const hullLoc = locate(bp[0], bp[1] + 0.3, bp[2], 0.5, false, 4, 0.045);
    const helmLoc = locate(bp[0] + fw[0] * 0.6, bp[1] + 2.0, bp[2] + fw[1] * 0.6, 0.35, false, 4, 0.04);

    // ---- Engines: RPM-driven firing order, load-driven filter and gain ----
    const rpmTarget = clamp(p.rpm || 800, 600, 6200);
    this.rpm += (rpmTarget - this.rpm) * (1 - Math.exp(-dt * 7));
    const fire = (this.rpm / 60) * 2.05;
    const wobble = Math.sin(this.clock * 1.7) * 1.1 + Math.sin(this.clock * 0.63 + 1.3) * 0.8;
    const load = throttle * 0.72 + speedNorm * 0.28;
    set(n.engA.frequency, fire + wobble, 0.06);
    set(n.engB.frequency, (fire + wobble) * 1.008, 0.06);
    set(n.engSub.frequency, (fire + wobble) * 0.5, 0.08);
    set(n.engAmLfo.frequency, fire, 0.06);
    set(n.exhLfo.frequency, fire, 0.06);
    set(n.exhBP.frequency, clamp(fire * 2.4, 130, 520), 0.08);
    // Engines sitting behind the camera (bow view) sound further away and duller
    const muffle = 1 - (helmMode ? 0.5 : 0.34) * sternLoc.behind;
    const cutoff = (150 + 620 * load + 420 * plane * throttle + 260 * speedNorm) * (0.6 + 0.4 * muffle);
    set(n.engLP1.frequency, clamp(cutoff, 120, 2100), 0.09);
    set(n.engLP2.frequency, clamp(cutoff * 1.35, 140, 2600), 0.09);
    set(n.engPost.gain, (0.075 + 0.12 * throttle + 0.045 * speedNorm) * sternLoc.att, 0.1);
    set(n.engAmDepth.gain, 0.05 + 0.15 * throttle, 0.15);
    set(n.exhGain.gain, (0.024 + 0.07 * throttle + 0.03 * speedNorm) * sternLoc.att, 0.12);
    set(n.sternPan.pan, sternLoc.pan, 0.1);
    const vent = smoothstep(0.2, 0.95, plane) * (0.35 + 0.65 * throttle) * clamp(speedNorm, 0, 1);
    set(n.propBP.frequency, 560 + 520 * plane + 90 * Math.sin(this.clock * 2.3), 0.15);
    set(n.propGain.gain, vent * 0.05 * sternLoc.att, 0.15);

    // ---- Speed-driven water: hull rush, bow spray, wake churn ----
    const speedDrive = Math.pow(clamp(speedNorm, 0, 1), 1.35);
    set(n.hullRushBP.frequency, 430 + 1500 * speedNorm + 160 * Math.sin(this.clock * 0.7), 0.25);
    set(n.hullRushGain.gain, (0.012 + 0.13 * speedDrive) * bowLoc.att, 0.15);
    set(n.bowPan.pan, bowLoc.pan, 0.1);

    const sp = p.spray || {};
    const bowSpray = clamp(sp.bow || 0, 0, 1.6);
    const slamSpray = clamp(sp.slam || 0, 0, 1);
    const sternSpray = clamp(sp.stern || 0, 0, 1.6);
    set(n.sprayGain.gain, (0.042 * bowSpray + 0.04 * slamSpray + 0.015 * speedNorm * windNorm) * bowLoc.att, 0.07);

    set(n.wakeBP.frequency, 230 + 420 * speedNorm + 60 * Math.sin(this.clock * 1.1), 0.25);
    const wakeLevel = (speedDrive * (0.3 + 0.7 * throttle) * 0.085 + sternSpray * 0.022) * wakeLoc.att;
    set(n.wakeGain.gain, wakeLevel, 0.15);
    set(n.wakePan.pan, wakeLoc.pan, 0.12);

    if (slow) {
      // ---- Ambient sea and weather beds ----
      set(n.swellAM.gain, 0.052 + 0.072 * waveScale + 0.055 * storm, 0.45);
      for (const f of n.swellFilters) set(f.frequency, 240 + 200 * windNorm + 190 * waveScale + 150 * storm, 0.45);

      set(n.surfAM.gain, 0.008 + 0.028 * waveScale * (0.35 + 0.65 * windNorm) + 0.04 * storm + 0.01 * windNorm, 0.45);
      for (const f of n.surfFilters) set(f.frequency, 2300 + 900 * windNorm + 500 * waveScale, 0.5);

      const apparent = clamp(windNorm * 0.85 + speedNorm * 0.6, 0, 1.4);
      set(n.windAM.gain, (0.018 + 0.075 * windNorm + 0.02 * speedNorm + 0.03 * storm) * (helmMode ? 1.15 : 1), 0.5);
      for (const f of n.windFilters) set(f.frequency, 300 + 520 * windNorm + 130 * speedNorm + 120 * storm, 0.5);

      const whistle = smoothstep(0.3, 1.1, apparent) * (helmMode ? 1.05 : 0.6);
      set(n.riggingBP.frequency, 520 + 360 * apparent + 14 * Math.sin(this.clock * 0.9), 0.3);
      set(n.riggingHiBP.frequency, 1450 + 620 * apparent + 22 * Math.sin(this.clock * 1.3 + 1), 0.3);
      set(n.riggingOut.gain, whistle * 0.024 * (helmMode ? 1.0 : 0.8), 0.3);

      const gust = clamp(p.gust !== undefined ? p.gust : 0.5, 0, 1);
      set(n.rainGain.gain, rain * 0.05 * (helmMode ? 0.8 : 1), 0.5);
      set(n.rainMidGain.gain, rain * 0.03 * (helmMode ? 1.3 : 0.8), 0.5);
      for (const f of n.rainFilters) set(f.frequency, 2300 + 900 * windNorm + 520 * gust, 0.45);
      set(n.gustOut.gain, storm * (0.25 + 0.75 * windNorm) * (0.3 + 0.7 * gust) * 0.05, 0.35);

      // Water lapping / slapping along the hull, driven by heave and roll motion
      const vh = Math.abs(p.vHeave || 0);
      const vr = Math.abs(p.vRoll || 0);
      const slosh = clamp(0.012 + 0.034 * clamp(vh, 0, 2.4) + 0.03 * clamp(vr, 0, 1.6), 0, 0.16) * (0.6 + 0.25 * waveScale);
      set(n.sloshGain.gain, slosh * hullLoc.att, 0.12);
      set(n.sloshPan.pan, hullLoc.pan * 0.6, 0.15);
    }

    // ---- Discrete events synced to the simulation ----
    // Bow slams: trigger on a rise of the simulated slam envelope, with a refractory gap
    const slam = clamp(p.slam || 0, 0, 1.6);
    if (slam > 0.14 && slam > this.prevSlam + 0.012 && this.clock - this.lastSlam > 0.42) {
      this.lastSlam = this.clock;
      this._playSlam(clamp((slam - 0.08) / 0.55, 0.22, 1), bowLoc.pan, bowLoc.att);
    }
    this.prevSlam = slam;

    // Wiper reversals: the blade sweeps as wiper * sin(time * 5.2) * 0.48 in boat.js,
    // so it turns around whenever (time * 5.2 - PI/2) crosses a multiple of PI.
    const wiper = clamp(p.wiper || 0, 0, 1);
    if (wiper > 0.2 && p.time !== undefined) {
      const k = Math.floor((p.time * 5.2 - Math.PI / 2) / Math.PI);
      if (this.prevWiperK === null) this.prevWiperK = k;
      else if (k !== this.prevWiperK) {
        this.prevWiperK = k;
        this._playWiper(wiper * (0.35 + 0.65 * rain), helmLoc.pan * 0.6);
      }
    } else {
      this.prevWiperK = null;
    }

    // Thunder queued by lightning strikes: play when its sound delay has elapsed on
    // the audio clock. (Every clap is backed by a flash; there is no autonomous
    // thunder timer here.)
    const audioNow = this.ctx.currentTime;
    for (let i = this.pendingThunder.length - 1; i >= 0; i--) {
      const ev = this.pendingThunder[i];
      if (audioNow >= ev.at) {
        this.pendingThunder.splice(i, 1);
        this._playThunder(ev.strength, ev.pan, ev.near);
      }
    }
  }
}

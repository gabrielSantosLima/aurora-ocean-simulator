/** Som ambiente procedural (motor + mar + vento) com Web Audio — sem arquivos externos. */
export class OceanAudio {
  constructor() {
    this.ctx = null;
    this.enabled = false;
    this.nodes = null;
  }

  async enable() {
    try {
      if (!this.ctx) this._build();
      await this.ctx.resume();
      this.enabled = true;
      const now = this.ctx.currentTime;
      this.nodes.master.gain.cancelScheduledValues(now);
      this.nodes.master.gain.setTargetAtTime(0.9, now, 0.35);
    } catch (err) {
      console.warn('Áudio indisponível:', err);
      this.enabled = false;
    }
  }

  disable() {
    this.enabled = false;
    if (!this.ctx || !this.nodes) return;
    const now = this.ctx.currentTime;
    this.nodes.master.gain.cancelScheduledValues(now);
    this.nodes.master.gain.setTargetAtTime(0.0, now, 0.18);
  }

  _build() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    this.ctx = ctx;

    const master = ctx.createGain();
    master.gain.value = 0.0;
    master.connect(ctx.destination);

    // ----- Motor: dois osciladores + filtro passa-baixas -----
    const engineGain = ctx.createGain();
    engineGain.gain.value = 0.05;
    const engineFilter = ctx.createBiquadFilter();
    engineFilter.type = 'lowpass';
    engineFilter.frequency.value = 180;
    engineFilter.Q.value = 0.8;

    const osc1 = ctx.createOscillator();
    osc1.type = 'sawtooth';
    osc1.frequency.value = 52;
    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.frequency.value = 104;
    const osc3 = ctx.createOscillator();
    osc3.type = 'sine';
    osc3.frequency.value = 26;

    const g1 = ctx.createGain();
    g1.gain.value = 0.55;
    const g2 = ctx.createGain();
    g2.gain.value = 0.32;
    const g3 = ctx.createGain();
    g3.gain.value = 0.5;

    osc1.connect(g1).connect(engineFilter);
    osc2.connect(g2).connect(engineFilter);
    osc3.connect(g3).connect(engineFilter);
    engineFilter.connect(engineGain).connect(master);

    // Modulação lenta de rotação (sensação de carga nas ondas)
    const lfo = ctx.createOscillator();
    lfo.frequency.value = 0.21;
    const lfoGain = ctx.createGain();
    lfoGain.gain.value = 2.6;
    lfo.connect(lfoGain).connect(osc1.frequency);
    lfo.start();

    // ----- Ruído base (mar / vento) -----
    const len = ctx.sampleRate * 3;
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < len; i++) {
      const white = Math.random() * 2 - 1;
      last = (last + 0.02 * white) / 1.02;
      data[i] = last * 3.2 + white * 0.08;
    }

    const makeNoise = (type, freq, q, gain) => {
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const filter = ctx.createBiquadFilter();
      filter.type = type;
      filter.frequency.value = freq;
      filter.Q.value = q;
      const g = ctx.createGain();
      g.gain.value = gain;
      src.connect(filter).connect(g).connect(master);
      src.start();
      return { filter, gain: g };
    };

    const water = makeNoise('lowpass', 520, 0.6, 0.08);
    const hiss = makeNoise('bandpass', 1500, 0.45, 0.02);
    const wind = makeNoise('bandpass', 380, 0.7, 0.035);

    osc1.start();
    osc2.start();
    osc3.start();

    this.nodes = { master, engineGain, engineFilter, osc1, osc2, osc3, water, hiss, wind };
  }

  /**
   * @param {number} dt
   * @param {{speedNorm:number, throttle:number, windNorm:number, waveScale:number}} p
   */
  update(dt, p) {
    if (!this.enabled || !this.ctx || !this.nodes) return;
    const n = this.nodes;
    const t = this.ctx.currentTime;
    const base = 44 + p.throttle * 66 + p.speedNorm * 20;
    const waveBob = Math.sin(t * 1.3) * 1.6 * p.waveScale;

    n.osc1.frequency.setTargetAtTime(base + waveBob, t, 0.25);
    n.osc2.frequency.setTargetAtTime(base * 2.01 + waveBob, t, 0.25);
    n.osc3.frequency.setTargetAtTime(base * 0.5, t, 0.3);
    n.engineFilter.frequency.setTargetAtTime(150 + p.throttle * 260 + p.speedNorm * 80, t, 0.3);
    n.engineGain.gain.setTargetAtTime(0.035 + p.throttle * 0.075 + p.speedNorm * 0.025, t, 0.3);

    n.water.gain.gain.setTargetAtTime(0.055 + p.speedNorm * 0.13 + p.waveScale * 0.02, t, 0.5);
    n.water.filter.frequency.setTargetAtTime(430 + p.speedNorm * 480 + p.waveScale * 110, t, 0.5);
    n.hiss.gain.gain.setTargetAtTime(0.012 + p.speedNorm * 0.045 + p.windNorm * 0.012, t, 0.4);
    n.wind.gain.gain.setTargetAtTime(0.018 + p.windNorm * 0.065, t, 0.6);
    n.wind.filter.frequency.setTargetAtTime(320 + p.windNorm * 260, t, 0.6);
  }
}

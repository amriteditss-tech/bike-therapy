/**
 * RIDGELINE GP audio — 100% procedural Web Audio.
 *
 * The S1000RR inline-four is synthesised live from telemetry: stacked
 * sawtooths at the firing frequency and harmonics, filtered noise for intake
 * rasp, a waveshaper for exhaust growl, and scheduled pops for backfire.
 * No samples are downloaded.
 */

const CYL = 4; // inline-four: two power strokes per revolution
const ui = (ctx, dest) => (freq, t, dur, type = 'sine', vol = 0.2) => {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.linearRampToValueAtTime(vol, t + Math.min(0.012, dur * 0.3));
  gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(gain).connect(dest);
  osc.start(t);
  osc.stop(t + dur + 0.05);
};

export class AudioEngine {
  constructor(enabled = true) {
    this.enabled = enabled;
    this.ctx = null;
    this.master = null;
    this.sfxBus = null;
    this.engineBus = null;
    this.noiseBuffer = null;
    this.parts = null;
    this.rpm = 1400;
    this.throttle = 0;
    this.speed = 0;
    this.revLimiter = false;
    this._limiterPhase = 0;
    this._lastBackfire = 0;
  }

  /** Creates the context lazily (needs a user gesture on most browsers). */
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    this.ctx = ctx;

    this.master = ctx.createGain();
    this.master.gain.value = this.enabled ? 0.9 : 0;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 24;
    comp.ratio.value = 7;
    comp.attack.value = 0.004;
    comp.release.value = 0.18;
    this.master.connect(comp).connect(ctx.destination);

    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = 0.8;
    this.sfxBus.connect(this.master);

    this.noiseBuffer = this._makeNoise(2);
    this._buildEngineGraph();
  }

  _makeNoise(seconds) {
    const ctx = this.ctx;
    const buffer = ctx.createBuffer(1, ctx.sampleRate * seconds, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  _buildEngineGraph() {
    const ctx = this.ctx;
    const bus = ctx.createGain();
    bus.gain.value = 0;

    const shaper = ctx.createWaveShaper();
    const curve = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) {
      const x = (i / 511.5) - 1;
      curve[i] = Math.tanh(x * 2.4);
    }
    shaper.curve = curve;

    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 900;
    lowpass.Q.value = 0.8;

    const body = ctx.createBiquadFilter();
    body.type = 'peaking';
    body.frequency.value = 320;
    body.Q.value = 1.4;
    body.gain.value = 6;

    bus.connect(shaper).connect(lowpass).connect(body).connect(this.master);

    const oscs = [];
    const mkOsc = (detune, gainV) => {
      const osc = ctx.createOscillator();
      osc.type = 'sawtooth';
      osc.detune.value = detune;
      const g = ctx.createGain();
      g.gain.value = gainV;
      osc.connect(g).connect(bus);
      osc.start();
      oscs.push({ osc, gain: g });
      return osc;
    };
    // Firing fundamental + crank sub + upper harmonics.
    mkOsc(0, 0.5);
    mkOsc(-7, 0.35);
    const sub = ctx.createOscillator();
    sub.type = 'square';
    const subG = ctx.createGain();
    subG.gain.value = 0.22;
    sub.connect(subG).connect(bus);
    sub.start();
    const harm = ctx.createOscillator();
    harm.type = 'sawtooth';
    const harmG = ctx.createGain();
    harmG.gain.value = 0.16;
    harm.connect(harmG).connect(bus);
    harm.start();

    // Intake / exhaust rasp.
    const raspSrc = ctx.createBufferSource();
    raspSrc.buffer = this.noiseBuffer;
    raspSrc.loop = true;
    const raspFilter = ctx.createBiquadFilter();
    raspFilter.type = 'bandpass';
    raspFilter.frequency.value = 1400;
    raspFilter.Q.value = 0.7;
    const raspGain = ctx.createGain();
    raspGain.gain.value = 0;
    raspSrc.connect(raspFilter).connect(raspGain).connect(bus);
    raspSrc.start();

    // Wind.
    const windSrc = ctx.createBufferSource();
    windSrc.buffer = this.noiseBuffer;
    windSrc.loop = true;
    const windFilter = ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 700;
    windFilter.Q.value = 0.35;
    const windGain = ctx.createGain();
    windGain.gain.value = 0;
    windSrc.connect(windFilter).connect(windGain).connect(this.master);
    windSrc.start();

    this.engineBus = bus;
    this.parts = { oscs, sub, harm, raspGain, raspFilter, lowpass, windGain, windFilter };
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
    if (this.master) {
      this.master.gain.setTargetAtTime(this.enabled ? 0.9 : 0, this.ctx.currentTime, 0.05);
    }
  }

  /**
   * Feeds live telemetry into the synth. Call once per frame.
   * @param {object} tlm { rpm, throttle, speed, revLimiter, engineOn, offTrack }
   */
  updateEngine(tlm = {}) {
    if (!this.ctx || !this.parts || !this.enabled) return;
    const p = this.parts;
    const t = this.ctx.currentTime;
    const rpm = Math.max(0, tlm.rpm ?? 0);
    const throttle = Math.min(1, Math.max(0, tlm.throttle ?? 0));
    const speed = Math.max(0, tlm.speed ?? 0);
    const on = tlm.engineOn !== false;

    this.rpm = rpm;
    this.throttle = throttle;
    this.speed = speed;
    this.revLimiter = Boolean(tlm.revLimiter);

    const fire = (rpm / 60) * (CYL / 2); // firing frequency Hz
    const smooth = 0.035;
    for (const { osc } of p.oscs) osc.frequency.setTargetAtTime(Math.max(20, fire), t, smooth);
    p.sub.frequency.setTargetAtTime(Math.max(10, fire * 0.5), t, smooth);
    p.harm.frequency.setTargetAtTime(Math.max(40, fire * 2), t, smooth);

    // Rev limiter chops the output.
    let level = on ? 0.1 + 0.24 * Math.min(1, rpm / 13500) + 0.3 * throttle : 0;
    if (this.revLimiter) {
      this._limiterPhase = (this._limiterPhase + 1) % 4;
      level *= this._limiterPhase < 2 ? 1 : 0.1;
    }
    this.engineBus.gain.setTargetAtTime(level, t, 0.03);

    const cutoff = 500 + 2600 * throttle + 1600 * Math.min(1, rpm / 14000);
    p.lowpass.frequency.setTargetAtTime(cutoff, t, 0.05);
    p.raspGain.gain.setTargetAtTime(on ? 0.05 + 0.3 * throttle : 0, t, 0.06);
    p.raspFilter.frequency.setTargetAtTime(900 + 1800 * Math.min(1, rpm / 14000), t, 0.06);

    const wind = Math.min(1, speed / 80);
    p.windGain.gain.setTargetAtTime(wind * wind * 0.32, t, 0.15);
    p.windFilter.frequency.setTargetAtTime(500 + wind * 1400, t, 0.2);
  }

  /** Exhaust backfire pop with crackle. */
  backfire(strength = 1) {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + 0.01;
    const n = 2 + Math.floor(Math.random() * 3);
    for (let i = 0; i < n; i++) {
      const at = t + i * (0.03 + Math.random() * 0.05);
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.playbackRate.value = 0.7 + Math.random() * 0.6;
      const f = ctx.createBiquadFilter();
      f.type = 'bandpass';
      f.frequency.value = 420 + Math.random() * 900;
      f.Q.value = 1.1;
      const g = ctx.createGain();
      const vol = 0.34 * strength * (1 - i * 0.18);
      g.gain.setValueAtTime(0.0001, at);
      g.gain.linearRampToValueAtTime(vol, at + 0.008);
      g.gain.exponentialRampToValueAtTime(0.0001, at + 0.09);
      src.connect(f).connect(g).connect(this.master);
      src.start(at, Math.random() * 1.2);
      src.stop(at + 0.14);
    }
    ui(ctx, this.sfxBus)(70, t, 0.12, 'sine', 0.22 * strength);
  }

  /** Short UI / event sounds. */
  play(name) {
    if (!this.ctx || !this.enabled) return;
    const ctx = this.ctx;
    const t = ctx.currentTime + 0.005;
    const beep = ui(ctx, this.sfxBus);
    switch (name) {
      case 'click': beep(660, t, 0.07, 'triangle', 0.18); break;
      case 'back': beep(420, t, 0.09, 'triangle', 0.16); break;
      case 'countdown': beep(440, t, 0.18, 'square', 0.12); break;
      case 'go': beep(880, t, 0.4, 'square', 0.16); beep(1108, t + 0.02, 0.38, 'square', 0.1); break;
      case 'shift': beep(300, t, 0.05, 'square', 0.08); break;
      case 'shiftDenied': beep(180, t, 0.09, 'sawtooth', 0.09); break;
      case 'crash':
        this._noiseBurst(t, 0.5, 0.4, 'lowpass', 900);
        beep(120, t, 0.3, 'sawtooth', 0.16);
        break;
      case 'sector': beep(740, t, 0.12, 'sine', 0.14); break;
      case 'sectorBest': beep(988, t, 0.1, 'sine', 0.15); beep(1319, t + 0.1, 0.16, 'sine', 0.15); break;
      case 'lap': beep(660, t, 0.12, 'sine', 0.15); beep(880, t + 0.12, 0.18, 'sine', 0.15); break;
      case 'lapBest':
        beep(660, t, 0.1, 'sine', 0.16);
        beep(880, t + 0.1, 0.1, 'sine', 0.16);
        beep(1174, t + 0.2, 0.24, 'sine', 0.16);
        break;
      case 'finish':
        beep(523, t, 0.16, 'triangle', 0.17);
        beep(659, t + 0.16, 0.16, 'triangle', 0.17);
        beep(784, t + 0.32, 0.16, 'triangle', 0.17);
        beep(1046, t + 0.48, 0.4, 'triangle', 0.18);
        break;
      case 'newbest': beep(1318, t, 0.3, 'triangle', 0.16); break;
      case 'offtrack': this._noiseBurst(t, 0.25, 0.18, 'lowpass', 500); break;
      default: break;
    }
  }

  _noiseBurst(t, dur, vol, type = 'bandpass', freq = 800) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(vol, t + dur * 0.15);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(f).connect(g).connect(this.master);
    src.start(t, Math.random());
    src.stop(t + dur + 0.05);
  }
}

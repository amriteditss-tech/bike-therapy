/**
 * RIDGELINE audio — 100% procedural Web Audio.
 * No mp3s or downloaded samples: a mellow synth loop plus synthesized SFX.
 */
const STEP_DURATION = 60 / 104 / 4; // 16th notes at 104 BPM

const BARS = [
  { root: 110.0, fifth: 164.81, octave: 220.0, chord: [220.0, 261.63, 329.63] }, // Am
  { root: 87.31, fifth: 130.81, octave: 174.61, chord: [174.61, 220.0, 261.63] }, // F
  { root: 130.81, fifth: 196.0, octave: 261.63, chord: [261.63, 329.63, 392.0] }, // C
  { root: 98.0, fifth: 146.83, octave: 196.0, chord: [196.0, 246.94, 293.66] }, // G
];

const BASS_PATTERN = [1, 0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 1, 0];
const BASS_NOTES = ['root', 'root', 'root', 'fifth', 'root', 'octave', 'fifth', 'root'];
const ARP_ORDER = [0, 1, 2, 1, 0, 2, 1, 2];

export class AudioEngine {
  constructor(enabled = true) {
    this.enabled = enabled;
    this.ctx = null;
    this.master = null;
    this.musicBus = null;
    this.sfxBus = null;
    this.noiseBuffer = null;
    this.step = 0;
    this.nextStepTime = 0;
    this.musicDuck = 0.55;
    this.duckTarget = 0.55;
    this.started = false;
  }

  /** Must be called from a user gesture (click / key / tap). Safe to call repeatedly. */
  unlock() {
    if (this.ctx) {
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return;
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      this.ctx = new AC();
    } catch {
      return;
    }
    this.ctx.addEventListener('statechange', () => {
      if (this.ctx.state !== 'running') this.nextStepTime = 0;
    });

    const comp = this.ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.005;
    comp.release.value = 0.2;

    this.master = this.ctx.createGain();
    this.master.gain.value = this.enabled ? 0.8 : 0;
    this.master.connect(comp);
    comp.connect(this.ctx.destination);

    this.musicBus = this.ctx.createGain();
    this.musicBus.gain.value = this.musicDuck;
    this.musicBus.connect(this.master);

    this.sfxBus = this.ctx.createGain();
    this.sfxBus.gain.value = 0.9;
    this.sfxBus.connect(this.master);

    this.noiseBuffer = this._makeNoise();
    this.nextStepTime = this.ctx.currentTime + 0.12;
    this.started = true;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (this.master && this.ctx) {
      const now = this.ctx.currentTime;
      this.master.gain.cancelScheduledValues(now);
      this.master.gain.setTargetAtTime(enabled ? 0.8 : 0, now, 0.04);
    }
  }

  /** Lower the music while paused or on the results screen. 1 = full volume. */
  setDuck(level) {
    this.duckTarget = level;
  }

  _makeNoise() {
    const ctx = this.ctx;
    const buf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
    const data = buf.getChannelData(0);
    let last = 0;
    for (let i = 0; i < data.length; i++) {
      const white = Math.random() * 2 - 1;
      // Lightly smoothed noise is less harsh on phone speakers.
      last = last * 0.35 + white * 0.65;
      data[i] = last;
    }
    return buf;
  }

  /** Called every animation frame; schedules a little ahead of the audio clock. */
  update() {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;

    if (this.musicBus) {
      this.musicDuck += (this.duckTarget - this.musicDuck) * 0.05;
      this.musicBus.gain.value = this.musicDuck;
    }

    if (this.nextStepTime < now - 0.25) this.nextStepTime = now + 0.06;
    let guard = 0;
    while (this.nextStepTime < now + 0.14 && guard++ < 12) {
      const globalStep = this.step;
      this._scheduleStep(globalStep, this.nextStepTime);
      this.step = (this.step + 1) % 64;
      this.nextStepTime += STEP_DURATION;
    }
  }

  _scheduleStep(globalStep, t) {
    const barIndex = Math.floor(globalStep / 16) % 4;
    const bar = BARS[barIndex];
    const s = globalStep % 16;

    // Pad at the beginning of every bar.
    if (s === 0) {
      for (const freq of bar.chord) {
        this._pad(freq, t, STEP_DURATION * 16 * 0.98, 0.026);
      }
    }

    // Bass pulse.
    if (BASS_PATTERN[s] === 1) {
      const which = BASS_NOTES[Math.floor(s / 2) % BASS_NOTES.length];
      const freq = which === 'fifth' ? bar.fifth : which === 'octave' ? bar.octave : bar.root;
      this._bass(freq, t, STEP_DURATION * 1.5);
    }

    // Plucky arpeggio on eighth notes.
    if (s % 2 === 0) {
      const idx = ARP_ORDER[(s / 2) % ARP_ORDER.length];
      const octaveLift = s % 8 === 6 ? 2 : 1;
      this._pluck(bar.chord[idx] * octaveLift, t, 0.036);
    }

    // Soft, driving kit.
    if (s === 0 || s === 8 || (s === 11 && barIndex % 2 === 1)) this._kick(t);
    if (s === 4 || s === 12) this._snare(t);
    if (s % 2 === 0) this._hat(t, s === 14 ? 0.03 : 0.018, s === 14);
  }

  /* ----------------------------- instruments ----------------------------- */

  _pad(freq, t, dur, vol) {
    const ctx = this.ctx;
    for (const [type, detune, level] of [['sawtooth', -7, 0.55], ['triangle', 7, 0.65]]) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const filter = ctx.createBiquadFilter();
      osc.type = type;
      osc.frequency.value = freq;
      osc.detune.value = detune;
      filter.type = 'lowpass';
      filter.frequency.value = 780;
      filter.Q.value = 0.4;
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.linearRampToValueAtTime(vol * level, t + 0.55);
      gain.gain.setValueAtTime(vol * level, t + Math.max(0.6, dur - 0.6));
      gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      osc.connect(filter).connect(gain).connect(this.musicBus);
      osc.start(t);
      osc.stop(t + dur + 0.05);
    }
  }

  _bass(freq, t, dur) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(520, t);
    filter.frequency.exponentialRampToValueAtTime(180, t + dur);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.17, t + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(filter).connect(gain).connect(this.musicBus);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  }

  _pluck(freq, t, vol) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const filter = ctx.createBiquadFilter();
    osc.type = 'triangle';
    osc.frequency.value = freq;
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(2400, t);
    filter.frequency.exponentialRampToValueAtTime(700, t + 0.22);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(vol, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.28);
    osc.connect(filter).connect(gain).connect(this.musicBus);
    osc.start(t);
    osc.stop(t + 0.3);
  }

  _kick(t) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(145, t);
    osc.frequency.exponentialRampToValueAtTime(46, t + 0.13);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(0.24, t + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.23);
    osc.connect(gain).connect(this.musicBus);
    osc.start(t);
    osc.stop(t + 0.25);
  }

  _noiseBurst(t, dur, vol, filterType, freq, q = 0.7, destination = this.musicBus) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.frequency.value = freq;
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(gain).connect(destination);
    const offset = Math.random() * 0.5;
    src.start(t, offset, dur + 0.03);
  }

  _snare(t) {
    this._noiseBurst(t, 0.16, 0.085, 'bandpass', 1700, 0.8);
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(185, t);
    osc.frequency.exponentialRampToValueAtTime(120, t + 0.08);
    gain.gain.setValueAtTime(0.06, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.11);
    osc.connect(gain).connect(this.musicBus);
    osc.start(t);
    osc.stop(t + 0.13);
  }

  _hat(t, vol, open) {
    this._noiseBurst(t, open ? 0.14 : 0.035, vol, 'highpass', 7200, 0.5);
  }

  /* ------------------------------- SFX ---------------------------------- */

  _tone(type, f0, f1, t, dur, vol, destination = this.sfxBus) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.linearRampToValueAtTime(vol, t + Math.min(0.015, dur * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(destination);
    osc.start(t);
    osc.stop(t + dur + 0.03);
  }

  _sfxNoise(t, dur, vol, type, f0, f1, q = 0.7) {
    const ctx = this.ctx;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = type;
    filter.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) filter.frequency.exponentialRampToValueAtTime(f1, t + dur);
    filter.Q.value = q;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    src.connect(filter).connect(gain).connect(this.sfxBus);
    src.start(t, Math.random() * 0.4, dur + 0.03);
  }

  play(name) {
    if (!this.ctx || !this.enabled || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime + 0.005;
    switch (name) {
      case 'click':
        this._tone('triangle', 620, 880, t, 0.09, 0.07);
        break;
      case 'back':
        this._tone('triangle', 520, 360, t, 0.1, 0.06);
        break;
      case 'jump':
        this._tone('sine', 220, 520, t, 0.2, 0.11);
        this._sfxNoise(t, 0.12, 0.05, 'highpass', 900, 2200);
        break;
      case 'land':
        this._tone('sine', 115, 52, t, 0.16, 0.19);
        this._sfxNoise(t, 0.14, 0.11, 'lowpass', 1000, 250);
        break;
      case 'coin': {
        const notes = [880, 1174.66, 1567.98];
        notes.forEach((f, i) => this._tone('triangle', f, f, t + i * 0.055, 0.16, 0.085));
        break;
      }
      case 'trick': {
        const notes = [523.25, 659.25, 783.99, 1046.5];
        notes.forEach((f, i) => this._tone('triangle', f, f, t + i * 0.065, 0.24, 0.095));
        break;
      }
      case 'checkpoint': {
        const notes = [392, 523.25, 659.25, 783.99, 1046.5];
        notes.forEach((f, i) => this._tone(i === notes.length - 1 ? 'sine' : 'triangle', f, f, t + i * 0.075, 0.36, 0.085));
        this._sfxNoise(t, 0.5, 0.035, 'highpass', 3500, 7000);
        break;
      }
      case 'boostStart':
        this._sfxNoise(t, 0.42, 0.13, 'bandpass', 500, 3200, 1.2);
        this._tone('sawtooth', 150, 380, t, 0.3, 0.05);
        break;
      case 'jumpPad':
        break;
      case 'crash':
        this._sfxNoise(t, 0.5, 0.34, 'lowpass', 2400, 140);
        this._tone('sawtooth', 170, 42, t, 0.42, 0.17);
        this._tone('square', 95, 38, t + 0.05, 0.3, 0.08);
        break;
      case 'gameover': {
        const notes = [440, 349.23, 261.63, 196];
        notes.forEach((f, i) => this._tone('triangle', f, f * 0.96, t + i * 0.16, 0.38, 0.1));
        break;
      }
      case 'newbest': {
        const notes = [523.25, 659.25, 783.99, 1046.5, 1318.5];
        notes.forEach((f, i) => this._tone('triangle', f, f, t + i * 0.08, 0.42, 0.09));
        break;
      }
      default:
        break;
    }
  }
}

/**
 * Headless test harness: builds the real modules in Node by stubbing only the
 * browser bits they touch. No browser, no WebGL and no extra packages needed.
 */
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/* ----------------------------- DOM stubs ----------------------------- */

function makeGradient() {
  return { addColorStop() {} };
}

function makeContext2D() {
  const base = {
    measureText: (text) => ({ width: String(text).length * 9 }),
    createLinearGradient: makeGradient,
    createRadialGradient: makeGradient,
    createPattern: () => ({}),
    getImageData: (x, y, w, h) => ({ data: new Uint8ClampedArray(w * h * 4), width: w, height: h }),
    canvas: null,
  };
  return new Proxy(base, {
    get(target, prop) {
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

export function makeCanvas(width = 300, height = 150) {
  return {
    width,
    height,
    style: {},
    getContext: () => makeContext2D(),
    addEventListener() {},
    removeEventListener() {},
    toDataURL: () => 'data:image/png;base64,',
  };
}

export function installDomStubs() {
  if (globalThis.document?.__ridgelineStub) return;
  const listeners = new Map();
  const fakeDocument = {
    __ridgelineStub: true,
    hidden: false,
    fonts: { ready: Promise.resolve(), load: () => Promise.resolve([]) },
    createElement(tag) {
      if (tag === 'canvas') return makeCanvas();
      return {
        tagName: String(tag).toUpperCase(),
        style: {},
        dataset: {},
        children: [],
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        setAttribute() {},
        appendChild() {},
        append() {},
        addEventListener() {},
        replaceChildren() {},
        remove() {},
      };
    },
    createElementNS(_ns, tag) {
      return this.createElement(tag);
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    body: { dataset: {}, classList: { add() {}, remove() {}, toggle() {} } },
  };
  globalThis.document = fakeDocument;
  if (!globalThis.self) globalThis.self = globalThis;
  if (!globalThis.window) globalThis.window = globalThis;
}

/* ----------------------------- module loading ----------------------------- */

/**
 * Copies js/ and Three.js into a temp folder, rewrites the bare `three`
 * specifier (browsers get it from the import map) and imports the modules.
 */
export async function loadGameModules() {
  installDomStubs();
  const dir = mkdtempSync(join(tmpdir(), 'ridgeline-test-'));
  cpSync(join(ROOT, 'js'), join(dir, 'js'), { recursive: true });
  cpSync(join(ROOT, 'vendor', 'three.module.min.js'), join(dir, 'three.module.min.js'));
  const threeURL = pathToFileURL(join(dir, 'three.module.min.js')).href;
  for (const file of readdirSync(join(dir, 'js'))) {
    if (!file.endsWith('.js')) continue;
    const path = join(dir, 'js', file);
    const src = readFileSync(path, 'utf8').replace(/from 'three'/g, `from '${threeURL}'`);
    writeFileSync(path, src);
  }

  const url = (name) => pathToFileURL(join(dir, 'js', name)).href;
  const [THREE, track, moto, game, rig, input, particles] = await Promise.all([
    import(threeURL),
    import(url('track.js')),
    import(url('moto.js')),
    import(url('game.js')),
    import(url('ModelRig.js')),
    import(url('input.js')),
    import(url('particles.js')),
  ]);

  const jerezData = JSON.parse(readFileSync(join(ROOT, 'assets', 'data', 'jerez.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(ROOT, 'vehicles.json'), 'utf8'));

  return {
    dir,
    THREE,
    track,
    moto,
    game,
    rig,
    input,
    particles,
    jerezData,
    manifest,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ----------------------------- mock collaborators ----------------------------- */

/** Mirrors the real Input API the Game consumes. */
export class MockInput {
  constructor() {
    this.steer = 0;
    this.throttle = false;
    this.brake = false;
    this.clutch = false;
    this._edges = { shiftUp: false, shiftDown: false, reset: false, kill: false, camera: false };
    this._confirm = false;
    this.resets = 0;
  }

  pressShiftUp() { this._edges.shiftUp = true; }
  pressShiftDown() { this._edges.shiftDown = true; }
  pressReset() { this._edges.reset = true; }
  pressKill() { this._edges.kill = true; }
  pressCamera() { this._edges.camera = true; }
  pressConfirm() { this._confirm = true; }

  pollEdges() {}

  consumeShiftUp() { return this._consume('shiftUp'); }
  consumeShiftDown() { return this._consume('shiftDown'); }
  consumeReset() { return this._consume('reset'); }
  consumeKill() { return this._consume('kill'); }
  consumeCamera() { return this._consume('camera'); }
  consumeConfirm() {
    if (!this._confirm) return false;
    this._confirm = false;
    return true;
  }

  _consume(name) {
    if (!this._edges[name]) return false;
    this._edges[name] = false;
    return true;
  }

  resetEdges() {
    for (const k of Object.keys(this._edges)) this._edges[k] = false;
    this._confirm = false;
  }

  releaseAll() {
    this.steer = 0;
    this.throttle = false;
    this.brake = false;
    this.clutch = false;
    this.resetEdges();
    this.resets += 1;
  }

  setPlayingGuard() {}
}

export class MockAudio {
  constructor() {
    this.plays = [];
    this.backfires = [];
    this.enabled = true;
    this.unlocked = 0;
    this.engineFrames = 0;
  }

  unlock() { this.unlocked += 1; }
  play(name) { this.plays.push(name); }
  count(name) { return this.plays.filter((p) => p === name).length; }
  backfire(strength) { this.backfires.push(strength); }
  setEnabled(enabled) { this.enabled = enabled; }
  updateEngine() { this.engineFrames += 1; }
}

export class MockUI {
  constructor() {
    this.state = 'loading';
    this.howOpen = false;
    this.hud = null;
    this.hudFrames = 0;
    this.popups = [];
    this.banners = [];
    this.summary = null;
    this.best = null;
    this.banner = null;
    this.pauseStats = null;
    this.minimapContext = null;
    this.garage = null;
  }

  setState(state) { this.state = state; }

  buildGarage(garage) { this.garage = garage; }

  updateBest(best) { this.best = best; }

  setSound() {}

  resetHud() {
    this.hud = null;
    this.hudFrames = 0;
    this.popups.length = 0;
    this.banner = null;
  }

  updateHUD(data) {
    this.hud = data;
    this.hudFrames += 1;
  }

  updatePauseStats(stats) { this.pauseStats = stats; }

  showBanner(eyebrow, title, sub, tone, duration) {
    this.banner = { eyebrow, title, sub, tone, duration };
    this.banners.push(this.banner);
  }

  hideBanner() { this.banner = null; }

  popup(title, sub, tone, small) {
    this.popups.push({ title, sub, tone, small: Boolean(small) });
  }

  clearPopups() { this.popups.length = 0; }

  showSummary(summary) { this.summary = summary; }

  openHow() { this.howOpen = true; }
  closeHow() { this.howOpen = false; }
}

/**
 * Minimal world stand-in: the Game only needs the track and mode switching.
 */
export function makeMockWorld(track) {
  const calls = { garageMode: [], liveries: [], updates: 0 };
  return {
    track,
    calls,
    setGarageMode(on) { calls.garageMode.push(Boolean(on)); },
    setLivery(l) { calls.liveries.push(l?.id ?? null); },
    setQuality() {},
    update() { calls.updates += 1; },
    render() {},
    drawMinimap() {},
  };
}

/** Builds a Game wired to mocks, a fake world and the real JerezTrack. */
export function createGame(modules, { aspect = 1.6, laps = 1, countdown = 0.05 } = {}) {
  const { THREE: THREE_NS, game: gameModule, jerezData, manifest } = modules;
  const { JerezTrack } = modules.track;
  const track = new JerezTrack(jerezData);
  const camera = new THREE_NS.PerspectiveCamera(58, aspect, 0.1, 2000);
  const input = new MockInput();
  const audio = new MockAudio();
  const ui = new MockUI();
  const world = makeMockWorld(track);
  const endings = [];
  const clock = { elapsed: 0 };

  manifest.garage = manifest.garage || { setups: [] };
  const game = new gameModule.Game({
    camera,
    input,
    audio,
    ui,
    world,
    manifest,
    save: { bestLap: 100 },
    reducedMotion: false,
  });
  game.selection.laps = laps;
  game._countdownOverride = countdown;
  game.onRunEnd = (summary) => endings.push(summary);

  return {
    game,
    track,
    camera,
    input,
    audio,
    ui,
    world,
    endings,
    clock,
    /** Advance the game by n frames at 60 fps. */
    step(frames = 1, dt = 1 / 60) {
      for (let i = 0; i < frames; i++) {
        clock.elapsed += dt;
        game.update(dt, clock.elapsed);
      }
    },
  };
}

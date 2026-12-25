/**
 * Headless test harness: builds the real World / Rider / Game in Node by stubbing
 * only the browser bits they touch (2D canvas for textures and particles).
 * No browser, no WebGL and no extra packages are needed.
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

function makeCanvas(width = 300, height = 150) {
  const canvas = {
    width,
    height,
    style: {},
    getContext: () => makeContext2D(),
    addEventListener() {},
    removeEventListener() {},
    toDataURL: () => 'data:image/png;base64,',
  };
  return canvas;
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
        classList: { add() {}, remove() {}, toggle() {} },
        setAttribute() {},
        appendChild() {},
        addEventListener() {},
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
  for (const file of readdirSync(join(dir, 'js'))) {
    if (!file.endsWith('.js')) continue;
    const path = join(dir, 'js', file);
    const src = readFileSync(path, 'utf8').replace(/from 'three'/g, "from '../three.module.min.js'");
    writeFileSync(path, src);
  }

  const url = (name) => pathToFileURL(join(dir, 'js', name)).href;
  const [THREE, track, world, rider, particles, game] = await Promise.all([
    import(pathToFileURL(join(dir, 'three.module.min.js')).href),
    import(url('track.js')),
    import(url('world.js')),
    import(url('rider.js')),
    import(url('particles.js')),
    import(url('game.js')),
  ]);

  return {
    dir,
    THREE,
    track,
    game,
    world,
    rider,
    particles,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/* ----------------------------- mock collaborators ----------------------------- */

export class MockInput {
  constructor() {
    this.left = false;
    this.right = false;
    this.throttle = false;
    this.brake = false;
    this.boost = false;
    this.flip = false;
    this.touchMode = false;
    this.jumpQueued = false;
    this.confirmQueued = false;
    this.jumpsConsumed = 0;
    this.resets = 0;
  }

  pressJump() {
    this.jumpQueued = true;
  }

  consumeJump() {
    if (!this.jumpQueued) return false;
    this.jumpQueued = false;
    this.jumpsConsumed += 1;
    return true;
  }

  consumeConfirm() {
    if (!this.confirmQueued) return false;
    this.confirmQueued = false;
    return true;
  }

  /**
   * Mirrors Input#manualThrottle: normally the same as `throttle`, but a test
   * can set it to `false` to mimic a phone's auto-pedal while airborne.
   */
  get manualThrottle() {
    return this._manualThrottle ?? this.throttle;
  }

  set manualThrottle(value) {
    this._manualThrottle = value;
  }

  resetEdges() {
    this.jumpQueued = false;
    this.confirmQueued = false;
    this.resets += 1;
  }

  releaseAll() {
    this.left = this.right = this.throttle = this.brake = this.boost = this.flip = false;
    this._manualThrottle = undefined;
  }

  setPlayingGuard() {}
}

export class MockAudio {
  constructor() {
    this.plays = [];
    this.ducks = [];
    this.enabled = true;
    this.unlocked = 0;
  }

  unlock() {
    this.unlocked += 1;
  }

  play(name) {
    this.plays.push(name);
  }

  count(name) {
    return this.plays.filter((p) => p === name).length;
  }

  setEnabled(enabled) {
    this.enabled = enabled;
  }

  setDuck(level) {
    this.ducks.push(level);
  }

  update() {}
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
    this.air = false;
    this.best = null;
    this.banner = null;
  }

  setState(state) {
    this.state = state;
  }

  updateBest(best) {
    this.best = best;
  }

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

  setAir(air) {
    this.air = air;
  }

  updatePauseStats(stats) {
    this.pauseStats = stats;
  }

  showBanner(eyebrow, title, sub, tone, duration) {
    this.banner = { eyebrow, title, sub, tone, duration };
    this.banners.push(this.banner);
  }

  hideBanner() {
    this.banner = null;
  }

  popup(title, sub, tone, small) {
    this.popups.push({ title, sub, tone, small: Boolean(small) });
  }

  clearPopups() {
    this.popups.length = 0;
  }

  showSummary(summary) {
    this.summary = summary;
  }

  openHow() {
    this.howOpen = true;
  }

  closeHow() {
    this.howOpen = false;
  }
}

/**
 * Builds a complete Game wired to mock input/audio/UI and a real Three.js scene.
 */
export function createGame(modules, { aspect = 1.6 } = {}) {
  const { THREE: THREE_NS, game: gameModule } = modules;
  const scene = new THREE_NS.Scene();
  const camera = new THREE_NS.PerspectiveCamera(63, aspect, 0.1, 1500);
  const input = new MockInput();
  const audio = new MockAudio();
  const ui = new MockUI();
  const endings = [];
  const clock = { elapsed: 0 };

  const game = new gameModule.Game({ scene, camera, input, audio, ui, reducedMotion: false });
  game.onRunEnd = (summary) => endings.push(summary);

  return {
    game,
    scene,
    camera,
    input,
    audio,
    ui,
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

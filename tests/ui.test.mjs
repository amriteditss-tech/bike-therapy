import test from 'node:test';
import assert from 'node:assert/strict';
import { GameUI } from '../js/ui.js';

/* Minimal DOM so the real GameUI can be driven without a browser. */

class FakeEl {
  constructor(tag = 'div', id = '') {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.textContent = '';
    this.style = {};
    this.dataset = {};
    this.children = [];
    this.offsetWidth = 0;
    this.attrs = {};
    this.listeners = new Map();
    this._classes = new Set();
    this._className = '';
    this.classList = {
      add: (...c) => c.forEach((x) => this._classes.add(x)),
      remove: (...c) => c.forEach((x) => this._classes.delete(x)),
      toggle: (c, on) => {
        const want = on === undefined ? !this._classes.has(c) : Boolean(on);
        if (want) this._classes.add(c);
        else this._classes.delete(c);
        return want;
      },
      contains: (c) => this._classes.has(c),
    };
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  get className() {
    return this._className;
  }
  set className(value) {
    this._className = String(value);
    this._classes = new Set(this._className.split(/\s+/).filter(Boolean));
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  append(...children) {
    this.children.push(...children);
  }
  replaceChildren(...children) {
    this.children = [...children];
  }
  remove() {}
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  focus() {}
  blur() {}
  getContext() {
    return null;
  }
  querySelector() {
    return null;
  }
}

function installFakeDom() {
  const els = new Map();
  const get = (id) => {
    if (!els.has(id)) els.set(id, new FakeEl('div', id));
    return els.get(id);
  };
  const body = new FakeEl('body');
  const doc = {
    body,
    hidden: false,
    activeElement: null,
    getElementById: get,
    createElement: (tag) => new FakeEl(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  const win = {
    innerWidth: 1280,
    matchMedia: () => ({ matches: false }),
    setTimeout: (fn) => 0,
    clearTimeout() {},
  };
  const prev = { document: globalThis.document, window: globalThis.window, HTMLElement: globalThis.HTMLElement };
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.HTMLElement = FakeEl;
  return {
    els,
    restore() {
      if (prev.document === undefined) delete globalThis.document;
      else globalThis.document = prev.document;
      if (prev.window === undefined) delete globalThis.window;
      else globalThis.window = prev.window;
      globalThis.HTMLElement = prev.HTMLElement;
    },
  };
}

const HUD = {
  phase: 'racing',
  speedKmh: 182,
  gear: 4,
  rpm: 11200,
  rpmNorm: 0.77,
  throttle: 1,
  brake: 0,
  lap: 1,
  laps: 3,
  lapTime: 41.256,
  lastLap: null,
  bestLap: null,
  sector: 1,
  lastSectorTimes: [48.123, null, null],
  bestSectors: [null, null, null],
  lapProgress: 0.21,
  tcActive: false,
  absActive: false,
  revLimiter: false,
  offTrack: false,
  crashed: false,
  engineOn: true,
  stalled: false,
  countdown: 0,
  camera: 'CHASE',
};

test('updateHUD renders sectors, live sector highlight and warnings without throwing', () => {
  const dom = installFakeDom();
  try {
    const ui = new GameUI({});
    ui.updateHUD(HUD);
    assert.equal(dom.els.get('speed').textContent, '182');
    assert.equal(dom.els.get('gear').textContent, '4');
    assert.equal(dom.els.get('sector-1').textContent, '00:48.123');
    assert.equal(dom.els.get('sector-2').textContent, '--:--.---');
    assert.equal(dom.els.get('sector-2').classList.contains('is-live'), true, 'current empty sector is live');
    assert.equal(dom.els.get('sector-1').classList.contains('is-live'), false);

    // Next frame: sector 2 completes, sector 3 is now the live one.
    ui.updateHUD({
      ...HUD,
      sector: 2,
      lastSectorTimes: [48.123, 31.5, null],
      phase: 'racing',
      countdown: 0,
      gear: 5,
    });
    assert.equal(dom.els.get('sector-2').textContent, '00:31.500');
    assert.equal(dom.els.get('sector-3').classList.contains('is-live'), true);
    assert.equal(dom.els.get('gear').textContent, '5');
    assert.equal(dom.els.get('stall-chip').classList.contains('is-visible'), false);
  } finally {
    dom.restore();
  }
});

test('updateHUD shows chips, LEDs and countdown state', () => {
  const dom = installFakeDom();
  try {
    const ui = new GameUI({});
    ui.updateHUD({ ...HUD, offTrack: true, crashed: true, revLimiter: true, phase: 'grid', countdown: 2.4, speedKmh: 0 });
    assert.equal(dom.els.get('offtrack-chip').classList.contains('is-visible'), true);
    assert.equal(dom.els.get('crash-chip').classList.contains('is-visible'), true);
    assert.equal(dom.els.get('limiter-led').classList.contains('is-on'), true);
    assert.equal(dom.els.get('countdown').textContent, '3');
    ui.updateHUD({ ...HUD, phase: 'racing', countdown: 0 });
    assert.equal(dom.els.get('offtrack-chip').classList.contains('is-visible'), false);
  } finally {
    dom.restore();
  }
});

test('showSummary fills the results table and buildGarage renders choices', () => {
  const dom = installFakeDom();
  try {
    const ui = new GameUI({});
    ui.setState('over');
    ui.showSummary({
      totalTime: 321.4,
      bestLap: 150.08,
      lapTimes: [160.2, 150.08, 151.1],
      topSpeedKmh: 224,
      crashes: 0,
      bike: 'BMW S1000RR',
      livery: 'Motorsport',
      isNewBest: true,
    });
    assert.equal(dom.els.get('result-best-lap').textContent, '02:30.080');
    assert.equal(dom.els.get('result-laps').children.length, 3);
    assert.equal(dom.els.get('new-best-badge').classList.contains('is-hidden'), false);

    ui.buildGarage({
      bike: { name: 'BMW S1000RR', subtitle: '2019', liveries: [{ id: 'a', name: 'A', paint: '#111' }, { id: 'b', name: 'B', paint: '#222' }] },
      track: { name: 'Jerez', lengthM: 4427 },
      garage: { setups: [{ id: 'race', name: 'Race', description: 'x' }] },
      selection: { liveryIndex: 1, setupId: 'race', laps: 3 },
      quality: 'high',
    });
    assert.equal(dom.els.get('livery-list').children.length, 2);
    assert.equal(dom.els.get('livery-list').children[1].classList.contains('is-active'), true);
    assert.equal(dom.els.get('setup-list').children.length, 1);
    assert.equal(dom.els.get('laps-list').children.length, 3);
    assert.equal(dom.els.get('quality-list').children.length, 3);
  } finally {
    dom.restore();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { Input } from '../js/input.js';

/* ------------------------------------------------------------------ */
/* Tiny DOM fakes — just enough surface for the Input class            */
/* ------------------------------------------------------------------ */

class FakeTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  dispatch(type, event = {}) {
    let prevented = 0;
    const e = {
      type,
      repeat: false,
      target: {},
      preventDefault() {
        prevented++;
      },
      ...event,
    };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
    return { event: e, prevented };
  }
}

class FakeButton extends FakeTarget {
  constructor(action) {
    super();
    this.dataset = { action };
    this.classList = {
      classes: new Set(),
      add: (c) => this.classList.classes.add(c),
      remove: (c) => this.classList.classes.delete(c),
      toggle: (c, on) => (on ? this.classList.classes.add(c) : this.classList.classes.delete(c)),
      contains: (c) => this.classList.classes.has(c),
    };
    this.attrs = {};
    this.captured = [];
    this.setPointerCapture = (id) => this.captured.push(id);
    this.setAttribute = (k, v) => {
      this.attrs[k] = v;
    };
  }
}

function setupDom(buttons = []) {
  const win = new FakeTarget();
  const doc = new FakeTarget();
  doc.hidden = false;
  doc.querySelectorAll = (selector) => (selector === '[data-action]' ? buttons : []);
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevNavigator = globalThis.navigator;
  globalThis.window = win;
  globalThis.document = doc;
  delete globalThis.navigator;
  return {
    win,
    doc,
    restore() {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      if (prevNavigator !== undefined) globalThis.navigator = prevNavigator;
    },
  };
}

const key = (code, extra = {}) => ({ code, ...extra });

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

const ACTIONS = ['left', 'right', 'throttle', 'brake', 'clutch', 'shiftUp', 'shiftDown', 'reset', 'kill'];

test('keyboard maps the motorcycle controls', () => {
  const buttons = ACTIONS.map((a) => new FakeButton(a));
  const dom = setupDom(buttons);
  try {
    const input = new Input();
    assert.equal(input.anyHeld(), false);

    dom.win.dispatch('keydown', key('KeyA'));
    assert.equal(input.steer, -1);
    dom.win.dispatch('keydown', key('KeyD'));
    assert.equal(input.steer, 0);
    dom.win.dispatch('keyup', key('KeyA'));
    assert.equal(input.steer, 1, 'steer right');
    dom.win.dispatch('keyup', key('KeyD'));
    assert.equal(input.steer, 0);

    dom.win.dispatch('keydown', key('KeyW'));
    assert.equal(input.throttle, 1);
    dom.win.dispatch('keydown', key('ArrowUp'));
    dom.win.dispatch('keyup', key('KeyW'));
    assert.equal(input.throttle, 1, 'arrow up also opens the throttle');
    dom.win.dispatch('keyup', key('ArrowUp'));

    dom.win.dispatch('keydown', key('KeyS'));
    assert.equal(input.brake, 1);
    dom.win.dispatch('keyup', key('KeyS'));

    dom.win.dispatch('keydown', key('KeyC'));
    assert.equal(input.clutch, true);
    dom.win.dispatch('keyup', key('KeyC'));
    assert.equal(input.clutch, false);

    // Edge actions queue once per press.
    dom.win.dispatch('keydown', key('KeyE'));
    dom.win.dispatch('keydown', key('KeyE', { repeat: true }));
    assert.equal(input.consumeShiftUp(), true);
    assert.equal(input.consumeShiftUp(), false, 'no double shifts from key repeat');
    dom.win.dispatch('keydown', key('KeyQ'));
    assert.equal(input.consumeShiftDown(), true);
    dom.win.dispatch('keydown', key('KeyX'));
    assert.equal(input.consumeKill(), true);
    dom.win.dispatch('keydown', key('KeyR'));
    assert.equal(input.consumeReset(), true);
    dom.win.dispatch('keydown', key('KeyV'));
    assert.equal(input.consumeCamera(), true);
    assert.equal(input.anyHeld(), true, 'edges do not count as held');

    dom.win.dispatch('blur');
    assert.equal(input.anyHeld(), false);
    assert.equal(input.consumeShiftUp(), false);
  } finally {
    dom.restore();
  }
});

test('Escape / P pause, Enter confirms, typing is ignored', () => {
  const dom = setupDom();
  try {
    const paused = [];
    const input = new Input({ onPause: () => paused.push(1) });
    dom.win.dispatch('keydown', key('Escape'));
    dom.win.dispatch('keydown', key('Escape', { repeat: true }));
    assert.equal(paused.length, 1, 'holding Escape does not spam');
    dom.win.dispatch('keydown', key('KeyP'));
    assert.equal(paused.length, 2);

    const enter = dom.win.dispatch('keydown', key('Enter'));
    assert.equal(enter.prevented, 1);
    assert.equal(input.consumeConfirm(), true);
    // Enter on a focused button stays native.
    const native = dom.win.dispatch('keydown', key('Enter', { target: { tagName: 'BUTTON' } }));
    assert.equal(native.prevented, 0);

    const inField = dom.win.dispatch('keydown', key('KeyW', { target: { tagName: 'INPUT' } }));
    assert.equal(inField.prevented, 0);
    assert.equal(input.throttle, 0);

    input.resetEdges();
    assert.equal(input.consumeConfirm(), false);
  } finally {
    dom.restore();
  }
});

test('touch buttons: hold states, edge taps and multitouch', () => {
  const buttons = ACTIONS.map((a) => new FakeButton(a));
  const dom = setupDom(buttons);
  try {
    const input = new Input();
    const byAction = Object.fromEntries(buttons.map((b) => [b.dataset.action, b]));

    byAction.left.dispatch('pointerdown', { pointerId: 1 });
    byAction.right.dispatch('pointerdown', { pointerId: 2 });
    assert.equal(input.steer, 0, 'both sides cancel out');
    assert.equal(input.touchMode, true);
    byAction.left.dispatch('pointerup', { pointerId: 1 });
    assert.equal(input.steer, 1);
    byAction.right.dispatch('pointercancel', { pointerId: 2 });
    assert.equal(input.steer, 0);

    byAction.throttle.dispatch('pointerdown', { pointerId: 3 });
    assert.equal(input.throttle, 1);
    byAction.throttle.dispatch('pointerup', { pointerId: 3 });

    byAction.clutch.dispatch('pointerdown', { pointerId: 4 });
    assert.equal(input.clutch, true);
    byAction.clutch.dispatch('pointerup', { pointerId: 4 });
    assert.equal(input.clutch, false);

    byAction.shiftUp.dispatch('pointerdown', { pointerId: 5 });
    assert.equal(input.consumeShiftUp(), true);
    assert.equal(input.consumeShiftUp(), false);
    byAction.shiftUp.dispatch('pointerup', { pointerId: 5 });
    byAction.shiftUp.dispatch('pointerdown', { pointerId: 6 });
    assert.equal(input.consumeShiftUp(), true, 'second tap queues again');
    byAction.shiftUp.dispatch('pointerup', { pointerId: 6 });

    byAction.kill.dispatch('pointerdown', { pointerId: 7 });
    assert.equal(input.consumeKill(), true);
    byAction.kill.dispatch('pointerup', { pointerId: 7 });

    // Context menu is suppressed on touch buttons only.
    const onButton = new FakeTarget();
    onButton.closest = (sel) => (sel === '.touch-btn' ? {} : null);
    const ctx = dom.doc.dispatch('contextmenu', { target: onButton });
    assert.equal(ctx.prevented, 1);
    const offButton = dom.doc.dispatch('contextmenu', { target: { closest: () => null } });
    assert.equal(offButton.prevented, 0);

    // Losing the tab clears every held button.
    byAction.brake.dispatch('pointerdown', { pointerId: 8 });
    dom.doc.hidden = true;
    dom.doc.dispatch('visibilitychange');
    assert.equal(input.brake, 0);
    assert.equal(input.anyHeld(), false);

    byAction.brake.dispatch('pointerdown', { pointerId: 9 });
    input.releaseAll();
    assert.equal(input.brake, 0);
    assert.equal(byAction.brake.classList.contains('is-down'), false);
  } finally {
    dom.restore();
  }
});

test('steering stays keyboard-digital when no gamepad is connected', () => {
  const dom = setupDom();
  try {
    const input = new Input();
    dom.win.dispatch('keydown', key('ArrowLeft'));
    assert.equal(input.steer, -1);
    input.pollEdges();
    assert.equal(input.consumeShiftUp(), false);
  } finally {
    dom.restore();
  }
});

test('a focused button keeps keys in menus until the playing guard hands them back', () => {
  const dom = setupDom();
  try {
    const input = new Input();
    input.setPlayingGuard(() => false);
    const inMenu = dom.win.dispatch('keydown', key('KeyW', { target: { tagName: 'BUTTON' } }));
    assert.equal(inMenu.prevented, 0);
    assert.equal(input.throttle, 0);

    input.setPlayingGuard(() => true);
    const inGame = dom.win.dispatch('keydown', key('KeyW', { target: { tagName: 'BUTTON' } }));
    assert.equal(inGame.prevented, 1);
    assert.equal(input.throttle, 1);
  } finally {
    dom.restore();
  }
});

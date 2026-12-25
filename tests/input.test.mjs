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
  globalThis.window = win;
  globalThis.document = doc;
  return {
    win,
    doc,
    restore() {
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
    },
  };
}

const key = (code, extra = {}) => ({ code, ...extra });

/* ------------------------------------------------------------------ */
/* Tests                                                               */
/* ------------------------------------------------------------------ */

test('keyboard maps WASD / arrows / Shift / F / Space to the right actions', () => {
  const buttons = ['left', 'right', 'jump', 'boost', 'flip', 'brake'].map((a) => new FakeButton(a));
  const dom = setupDom(buttons);
  try {
    const input = new Input();
    assert.equal(input.anyHeld(), false);
    assert.equal(input.consumeJump(), false);
    assert.equal(input.consumeConfirm(), false);

    dom.win.dispatch('keydown', key('KeyA'));
    dom.win.dispatch('keydown', key('ArrowRight'));
    assert.equal(input.left, true);
    assert.equal(input.right, true);

    dom.win.dispatch('keydown', key('KeyW'));
    assert.equal(input.throttle, true);
    assert.equal(input.manualThrottle, true);
    assert.equal(input.touchMode, false);

    dom.win.dispatch('keydown', key('ShiftLeft'));
    assert.equal(input.boost, true);
    dom.win.dispatch('keydown', key('ShiftRight'));
    dom.win.dispatch('keyup', key('ShiftLeft'));
    assert.equal(input.boost, true, 'either Shift key holds boost');
    dom.win.dispatch('keyup', key('ShiftRight'));
    assert.equal(input.boost, false);

    dom.win.dispatch('keydown', key('KeyS'));
    assert.equal(input.brake, true);
    dom.win.dispatch('keydown', key('ArrowDown'));
    dom.win.dispatch('keyup', key('KeyS'));
    assert.equal(input.brake, true, 'down arrow also brakes');
    dom.win.dispatch('keyup', key('ArrowDown'));
    assert.equal(input.brake, false);

    dom.win.dispatch('keydown', key('KeyF'));
    assert.equal(input.flip, true);
    dom.win.dispatch('keyup', key('KeyF'));
    assert.equal(input.flip, false);

    // Jump is edge-triggered and only fires once per press.
    const down = dom.win.dispatch('keydown', key('Space'));
    assert.equal(down.prevented, 1, 'Space must not scroll the page');
    assert.equal(input.consumeJump(), true);
    assert.equal(input.consumeJump(), false);
    dom.win.dispatch('keydown', key('Space'));
    dom.win.dispatch('keydown', key('Space', { repeat: true }));
    assert.equal(input.consumeJump(), true);
    assert.equal(input.consumeJump(), false, 'key repeat does not queue extra jumps');

    // Blur releases everything.
    dom.win.dispatch('blur');
    assert.equal(input.anyHeld(), false);
    assert.equal(input.consumeJump(), false);
  } finally {
    dom.restore();
  }
});

test('Escape / P call onPause once per press; Enter queues confirm except on buttons', () => {
  const dom = setupDom();
  try {
    const paused = [];
    const input = new Input({ onPause: () => paused.push(1) });
    const esc = dom.win.dispatch('keydown', key('Escape'));
    assert.equal(esc.prevented, 1);
    assert.equal(paused.length, 1);
    dom.win.dispatch('keydown', key('Escape', { repeat: true }));
    assert.equal(paused.length, 1, 'holding Escape should not spam pause toggles');
    dom.win.dispatch('keydown', key('KeyP'));
    assert.equal(paused.length, 2);

    // Enter on the page body queues a confirm.
    const enter = dom.win.dispatch('keydown', key('Enter'));
    assert.equal(enter.prevented, 1);
    assert.equal(input.consumeConfirm(), true);
    assert.equal(input.consumeConfirm(), false);
    dom.win.dispatch('keydown', key('Enter'));
    dom.win.dispatch('keydown', key('Enter', { repeat: true }));
    assert.equal(input.consumeConfirm(), true);
    assert.equal(input.consumeConfirm(), false);

    // Enter on a focused button is left for the browser's native click.
    const native = dom.win.dispatch('keydown', key('Enter', { target: { tagName: 'BUTTON' } }));
    assert.equal(native.prevented, 0);
    assert.equal(input.consumeConfirm(), false);

    // resetEdges drops anything queued.
    dom.win.dispatch('keydown', key('Enter'));
    dom.win.dispatch('keydown', key('Space'));
    input.resetEdges();
    assert.equal(input.consumeConfirm(), false);
    assert.equal(input.consumeJump(), false);

    // Typing into a form field is ignored entirely.
    const inField = dom.win.dispatch('keydown', key('KeyD', { target: { tagName: 'INPUT' } }));
    assert.equal(inField.prevented, 0);
    assert.equal(input.right, false);
  } finally {
    dom.restore();
  }
});

test('a focused button keeps Space in menus but the playing guard hands it back to the game', () => {
  const dom = setupDom();
  try {
    const input = new Input();
    input.setPlayingGuard(() => false);

    const inMenu = dom.win.dispatch('keydown', key('Space', { target: { tagName: 'BUTTON' } }));
    assert.equal(inMenu.prevented, 0, 'Space activates the focused button natively while not playing');
    assert.equal(input.consumeJump(), false);

    input.setPlayingGuard(() => true);
    const inGame = dom.win.dispatch('keydown', key('Space', { target: { tagName: 'BUTTON' } }));
    assert.equal(inGame.prevented, 1);
    assert.equal(input.consumeJump(), true);
  } finally {
    dom.restore();
  }
});

test('touch buttons: hold, multitouch, jump taps, auto-pedal and FLIP', () => {
  const buttons = ['left', 'right', 'jump', 'boost', 'flip', 'brake'].map((a) => new FakeButton(a));
  const dom = setupDom(buttons);
  try {
    const input = new Input();
    const [left, right, jump, boost, flip, brake] = buttons;

    // Steering with two fingers at once.
    const lDown = left.dispatch('pointerdown', { pointerId: 1 });
    right.dispatch('pointerdown', { pointerId: 2 });
    assert.equal(lDown.prevented, 1);
    assert.equal(input.left, true);
    assert.equal(input.right, true);
    assert.equal(left.classList.contains('is-down'), true);
    assert.equal(left.attrs['aria-pressed'], 'true');

    left.dispatch('pointerup', { pointerId: 1 });
    assert.equal(input.left, false);
    assert.equal(input.right, true, 'releasing one finger keeps the other button held');
    assert.equal(left.classList.contains('is-down'), false);
    right.dispatch('pointercancel', { pointerId: 2 });
    assert.equal(input.right, false);
    assert.equal(right.classList.contains('is-down'), false);

    // Jump is a tap edge, not a held state.
    jump.dispatch('pointerdown', { pointerId: 3 });
    assert.equal(jump.classList.contains('is-down'), true);
    assert.equal(input.consumeJump(), true);
    assert.equal(input.consumeJump(), false);
    jump.dispatch('pointerup', { pointerId: 3 });
    assert.equal(jump.classList.contains('is-down'), false);
    jump.dispatch('pointerdown', { pointerId: 4 });
    assert.equal(input.consumeJump(), true, 'a second tap always queues another jump');
    jump.dispatch('pointerup', { pointerId: 4 });

    // Once touch is in use, the bike auto-pedals unless braking.
    assert.equal(input.touchMode, true);
    assert.equal(input.throttle, true, 'auto-pedal on touch');
    assert.equal(input.manualThrottle, false, 'but no manual throttle input is reported');
    brake.dispatch('pointerdown', { pointerId: 5 });
    assert.equal(input.brake, true);
    assert.equal(input.throttle, false, 'auto-pedal stops while braking');
    brake.dispatch('pointerup', { pointerId: 5 });
    assert.equal(input.throttle, true);

    // FLIP and BOOST are real held inputs.
    flip.dispatch('pointerdown', { pointerId: 6 });
    assert.equal(input.flip, true);
    assert.equal(input.manualThrottle, false);
    flip.dispatch('pointerup', { pointerId: 6 });
    assert.equal(input.flip, false);
    boost.dispatch('pointerdown', { pointerId: 7 });
    assert.equal(input.boost, true);
    assert.equal(boost.attrs['aria-pressed'], 'true');
    boost.dispatch('pointerup', { pointerId: 7 });
    assert.equal(input.boost, false);

    // Context menu is suppressed on touch buttons only.
    const onButton = new FakeTarget();
    onButton.closest = (sel) => (sel === '.touch-btn' ? {} : null);
    const ctx = dom.doc.dispatch('contextmenu', { target: onButton });
    assert.equal(ctx.prevented, 1);
    const offButton = dom.doc.dispatch('contextmenu', { target: { closest: () => null } });
    assert.equal(offButton.prevented, 0);

    // Losing the tab or releasing all inputs clears every held button.
    left.dispatch('pointerdown', { pointerId: 8 });
    dom.doc.hidden = true;
    dom.doc.dispatch('visibilitychange');
    assert.equal(input.anyHeld(), false);
    assert.equal(left.classList.contains('is-down'), false);
    dom.doc.hidden = false;

    left.dispatch('pointerdown', { pointerId: 9 });
    input.releaseAll();
    assert.equal(input.left, false);
    assert.equal(left.classList.contains('is-down'), false);
  } finally {
    dom.restore();
  }
});

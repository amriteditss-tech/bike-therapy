/**
 * Unified keyboard + multitouch + gamepad controls for the motorcycle.
 *
 * Touch buttons carry a `data-action` attribute:
 *   left, right, throttle, brake, clutch, shiftUp, shiftDown, reset, kill
 *
 * Edge-triggered actions (shiftUp, shiftDown, reset, kill, confirm) are queued
 * and consumed once per press by the game loop.
 */
const KEY_ACTIONS = {
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
  KeyW: 'throttle',
  ArrowUp: 'throttle',
  KeyS: 'brake',
  ArrowDown: 'brake',
  KeyC: 'clutch',
  KeyE: 'shiftUp',
  KeyQ: 'shiftDown',
  KeyR: 'reset',
  KeyX: 'kill',
  KeyV: 'camera',
};

const TOUCH_ACTIONS = [
  'left', 'right', 'throttle', 'brake', 'clutch',
  'shiftUp', 'shiftDown', 'reset', 'kill',
];

/** Held-state actions; everything else is edge-triggered. */
const HELD_ACTIONS = new Set(['left', 'right', 'throttle', 'brake', 'clutch']);

export class Input {
  constructor({ onPause, onAnyInput } = {}) {
    this.onPause = onPause;
    this.onAnyInput = onAnyInput;

    this.codes = new Set();
    this.touch = Object.fromEntries(TOUCH_ACTIONS.map((a) => [a, false]));
    this.touchMode = false;
    this.confirmQueued = false;
    this._edges = { shiftUp: false, shiftDown: false, reset: false, kill: false, camera: false };
    this._playingGuard = null;
    this._buttons = new Map();
    this._activePointers = new Map();
    this._gamepadIndex = null;
    this._gamepadPrev = {};

    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onBlur = this._clearAll.bind(this);
    this._onGamepad = (e) => {
      if (e.type === 'gamepadconnected') this._gamepadIndex = e.gamepad.index;
      else if (this._gamepadIndex === e.gamepad?.index) this._gamepadIndex = null;
    };
    this._onContextMenu = (e) => {
      if (e.target.closest?.('.touch-btn')) e.preventDefault();
    };
    this._onVisibility = () => {
      if (document.hidden) this._clearAll();
    };

    window.addEventListener('keydown', this._onKeyDown, { passive: false });
    window.addEventListener('keyup', this._onKeyUp);
    window.addEventListener('blur', this._onBlur);
    document.addEventListener('visibilitychange', this._onVisibility);
    document.addEventListener('contextmenu', this._onContextMenu);
    window.addEventListener?.('gamepadconnected', this._onGamepad);
    window.addEventListener?.('gamepaddisconnected', this._onGamepad);

    this._bindTouchButtons();
  }

  _bindTouchButtons() {
    const buttons = document.querySelectorAll('[data-action]');
    buttons.forEach((btn) => {
      const action = btn.dataset.action;
      if (!TOUCH_ACTIONS.includes(action)) return;
      if (!this._buttons.has(action)) this._buttons.set(action, []);
      this._buttons.get(action).push(btn);

      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        this.onAnyInput?.();
        btn.setPointerCapture?.(e.pointerId);
        this._activePointers.set(e.pointerId, action);
        this.touchMode = true;
        if (HELD_ACTIONS.has(action)) {
          this.touch[action] = true;
        } else {
          this._edges[action] = true;
        }
        btn.classList.add('is-down');
        btn.setAttribute('aria-pressed', 'true');
      });

      const release = (e) => {
        const held = this._activePointers.get(e.pointerId);
        if (held === undefined) return;
        this._activePointers.delete(e.pointerId);
        let stillHeld = false;
        for (const a of this._activePointers.values()) {
          if (a === held) {
            stillHeld = true;
            break;
          }
        }
        if (!stillHeld) {
          if (HELD_ACTIONS.has(held)) this.touch[held] = false;
          this._refreshButton(held);
        }
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
      btn.addEventListener('click', (e) => e.preventDefault());
    });
  }

  _refreshButton(action) {
    const list = this._buttons.get(action) ?? [];
    const stillHeld = [...this._activePointers.values()].includes(action);
    for (const btn of list) {
      btn.classList.toggle('is-down', stillHeld);
      btn.setAttribute('aria-pressed', stillHeld ? 'true' : 'false');
    }
  }

  _isTypingTarget(target) {
    if (!target) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  _handleKeyDown(e) {
    if (this._isTypingTarget(e.target)) return;
    const code = e.code;
    const isButton = e.target?.tagName === 'BUTTON';

    if (code === 'Escape' || code === 'KeyP') {
      if (!e.repeat) this.onPause?.();
      e.preventDefault();
      return;
    }

    if (code === 'Enter') {
      if (isButton) return;
      e.preventDefault();
      if (e.repeat) return;
      this.onAnyInput?.();
      this.confirmQueued = true;
      return;
    }

    const action = KEY_ACTIONS[code];
    if (!action) return;

    // Space activates a focused UI button in menus; the guard hands it back in-game.
    if (isButton && !this._playingGuard?.()) return;

    e.preventDefault();
    this.onAnyInput?.();
    if (e.repeat) return;
    this.codes.add(code);
    if (!HELD_ACTIONS.has(action)) this._edges[action] = true;
  }

  _handleKeyUp(e) {
    if (e.code in KEY_ACTIONS) this.codes.delete(e.code);
  }

  _clearAll() {
    this.codes.clear();
    this._activePointers.clear();
    for (const action of TOUCH_ACTIONS) {
      this.touch[action] = false;
      this._refreshButton(action);
    }
    for (const k of Object.keys(this._edges)) this._edges[k] = false;
    this.confirmQueued = false;
  }

  setPlayingGuard(fn) {
    this._playingGuard = fn;
  }

  _key(...codes) {
    return codes.some((c) => this.codes.has(c));
  }

  _pollGamepad() {
    if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
    const pads = navigator.getGamepads();
    const pad = this._gamepadIndex !== null ? pads[this._gamepadIndex] : pads.find(Boolean);
    return pad || null;
  }

  /** Steering axis, -1 (left) … +1 (right), gamepad analog when present. */
  get steer() {
    const pad = this._pollGamepad();
    if (pad && Math.abs(pad.axes[0] || 0) > 0.08) return Math.max(-1, Math.min(1, pad.axes[0]));
    const left = this._key('KeyA', 'ArrowLeft') || this.touch.left;
    const right = this._key('KeyD', 'ArrowRight') || this.touch.right;
    return (right ? 1 : 0) - (left ? 1 : 0);
  }

  get throttle() {
    const pad = this._pollGamepad();
    if (pad && pad.buttons[7]?.value) return pad.buttons[7].value;
    return (this._key('KeyW', 'ArrowUp') || this.touch.throttle) ? 1 : 0;
  }

  get brake() {
    const pad = this._pollGamepad();
    if (pad && pad.buttons[6]?.value) return pad.buttons[6].value;
    return (this._key('KeyS', 'ArrowDown') || this.touch.brake) ? 1 : 0;
  }

  get clutch() {
    return this._key('KeyC') || this.touch.clutch;
  }

  /** Pads gamepad edge buttons into the same queues as key presses. */
  pollEdges() {
    const pad = this._pollGamepad();
    if (!pad) return;
    const prev = this._gamepadPrev;
    const edge = (idx, name) => {
      const now = pad.buttons[idx]?.pressed ?? false;
      if (now && !prev[name]) this._edges[name] = true;
      prev[name] = now;
    };
    edge(0, 'shiftUp'); // A / cross
    edge(1, 'shiftDown'); // B / circle
    edge(2, 'reset'); // X / square
    edge(3, 'kill'); // Y / triangle
    edge(9, 'pause');
  }

  _consumeEdge(name) {
    if (!this._edges[name]) return false;
    this._edges[name] = false;
    return true;
  }

  consumeShiftUp() { return this._consumeEdge('shiftUp'); }
  consumeShiftDown() { return this._consumeEdge('shiftDown'); }
  consumeReset() { return this._consumeEdge('reset'); }
  consumeKill() { return this._consumeEdge('kill'); }
  consumeCamera() { return this._consumeEdge('camera'); }

  consumeConfirm() {
    if (!this.confirmQueued) return false;
    this.confirmQueued = false;
    return true;
  }

  resetEdges() {
    for (const k of Object.keys(this._edges)) this._edges[k] = false;
    this.confirmQueued = false;
  }

  anyHeld() {
    return this.codes.size > 0 || Object.values(this.touch).some(Boolean);
  }

  releaseAll() {
    this._clearAll();
  }
}

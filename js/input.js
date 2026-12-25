/**
 * Unified keyboard + multitouch controls.
 * Touch buttons carry a `data-action` attribute (left, right, jump, boost, flip, brake).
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
  Space: 'jump',
  ShiftLeft: 'boost',
  ShiftRight: 'boost',
  KeyF: 'flip',
};

const TOUCH_ACTIONS = ['left', 'right', 'jump', 'boost', 'flip', 'brake', 'throttle'];

export class Input {
  constructor({ onPause, onAnyInput } = {}) {
    this.onPause = onPause;
    this.onAnyInput = onAnyInput;

    this.codes = new Set();
    this.touch = Object.fromEntries(TOUCH_ACTIONS.map((a) => [a, false]));
    this.touchMode = false;
    this.jumpQueued = false;
    this.confirmQueued = false;
    this._playingGuard = null;
    this._buttons = new Map();
    this._activePointers = new Map();

    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onBlur = this._clearAll.bind(this);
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
        if (action === 'jump') {
          // A tap always counts as a fresh jump edge, even if another finger holds JUMP.
          this.jumpQueued = true;
        } else {
          this.touch[action] = true;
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
          if (held !== 'jump') this.touch[held] = false;
          this._refreshButton(held);
        }
      };
      btn.addEventListener('pointerup', release);
      btn.addEventListener('pointercancel', release);
      btn.addEventListener('lostpointercapture', release);
      // Prevent the synthetic click from stealing focus on touch devices.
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
      // A focused button activates itself natively on Enter.
      if (isButton) return;
      e.preventDefault();
      if (e.repeat) return;
      this.onAnyInput?.();
      this.confirmQueued = true;
      return;
    }

    const action = KEY_ACTIONS[code];
    if (!action) return;

    // Space activates a focused UI button in menus/pause instead of jumping.
    if (isButton && code === 'Space' && !this._playingGuard?.()) return;

    e.preventDefault();
    this.onAnyInput?.();
    if (e.repeat) return;
    this.codes.add(code);
    if (action === 'jump') this.jumpQueued = true;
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
    this.jumpQueued = false;
    this.confirmQueued = false;
  }

  /** Lets the game tell the input layer whether gameplay is currently active. */
  setPlayingGuard(fn) {
    this._playingGuard = fn;
  }

  _key(...codes) {
    return codes.some((c) => this.codes.has(c));
  }

  get left() {
    return this._key('KeyA', 'ArrowLeft') || this.touch.left;
  }

  get right() {
    return this._key('KeyD', 'ArrowRight') || this.touch.right;
  }

  get throttle() {
    // On touch devices the bike pedals itself unless the rider is braking.
    const mobileAuto = this.touchMode && !this.touch.brake;
    return this._key('KeyW', 'ArrowUp') || this.touch.throttle || mobileAuto;
  }

  /**
   * Throttle from real player input only, without the touch auto-pedal.
   * Air tricks read this so a phone rider doesn't backflip on every jump.
   */
  get manualThrottle() {
    return this._key('KeyW', 'ArrowUp') || this.touch.throttle;
  }

  get brake() {
    return this._key('KeyS', 'ArrowDown') || this.touch.brake;
  }

  get boost() {
    return this._key('ShiftLeft', 'ShiftRight') || this.touch.boost;
  }

  get flip() {
    return this._key('KeyF') || this.touch.flip;
  }

  /** Consume the jump press edge (keyboard or touch). */
  consumeJump() {
    if (!this.jumpQueued) return false;
    this.jumpQueued = false;
    return true;
  }

  /** Enter press edge, used to start / resume runs when no button is focused. */
  consumeConfirm() {
    if (!this.confirmQueued) return false;
    this.confirmQueued = false;
    return true;
  }

  resetEdges() {
    this.jumpQueued = false;
    this.confirmQueued = false;
  }

  /** True while any movement key or touch control is held. */
  anyHeld() {
    return this.codes.size > 0 || Object.values(this.touch).some(Boolean);
  }

  /** Blur any held touch buttons (used when overlays open mid-run). */
  releaseAll() {
    this._clearAll();
  }
}

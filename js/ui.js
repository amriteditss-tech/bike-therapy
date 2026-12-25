/**
 * DOM overlay controller: start screen, HUD, pause/results, popups and how-to.
 * Keeps all DOM lookups in one place so the game loop only deals with plain data.
 */
const TIMER_CIRCUMFERENCE = 2 * Math.PI * 43;
const $ = (id) => document.getElementById(id);

function padScore(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(6, '0');
}

export class GameUI {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.state = 'loading';
    this.last = {};
    this.howOpen = false;
    this._lastFocus = null;
    this._popupTimers = new Set();

    this.el = {
      loading: $('screen-loading'),
      start: $('screen-start'),
      how: $('screen-how'),
      pause: $('screen-pause'),
      over: $('screen-over'),
      hud: $('hud'),
      canvas: $('game-canvas'),
      banner: $('center-banner'),
      bannerEyebrow: $('banner-eyebrow'),
      bannerTitle: $('banner-title'),
      bannerSub: $('banner-sub'),
      popups: $('popups'),
      score: $('score'),
      distance: $('distance'),
      speed: $('speed'),
      time: $('time'),
      timerWrap: $('timer-wrap'),
      timerRing: $('timer-ring'),
      gateFill: $('gate-fill'),
      gateRemaining: $('gate-remaining'),
      boostWrap: document.querySelector('.boost-wrap'),
      boostFill: $('boost-fill'),
      boostValue: $('boost-value'),
      combo: $('combo'),
      comboLabel: $('combo-label'),
      comboMult: $('combo-mult'),
      stateChip: $('state-chip'),
      bestScoreHud: $('best-score'),
      bestScoreMenu: $('best-score-menu'),
      bestDistanceMenu: $('best-distance-menu'),
      runsMenu: $('runs-menu'),
      pauseScore: $('pause-score'),
      pauseDistance: $('pause-distance'),
      pauseGates: $('pause-gates'),
      soundBtn: $('sound-btn'),
      pauseBtn: $('pause-btn'),
      resultEyebrow: $('result-eyebrow'),
      resultTitle: $('result-title'),
      newBest: $('new-best-badge'),
      resultScore: $('result-score'),
      resultDistance: $('result-distance'),
      resultGates: $('result-gates'),
      resultTokens: $('result-tokens'),
      resultSpeed: $('result-speed'),
      resultCombo: $('result-combo'),
      resultCrashes: $('result-crashes'),
      resultTrick: $('result-trick'),
      againBtn: $('again-btn'),
      startBtn: $('start-btn'),
      resumeBtn: $('resume-btn'),
      closeHow: $('how-close'),
    };

    this._bind();
    this.setTone('');
  }

  _bind() {
    const click = (el, fn) => {
      if (!el) return;
      el.addEventListener('click', (e) => {
        e.preventDefault();
        el.blur?.();
        fn(e);
      });
    };

    click(this.el.startBtn, () => this.handlers.onStart?.());
    click($('how-btn'), () => this.openHow());
    click($('how-close'), () => this.closeHow());
    click($('how-gotit'), () => this.closeHow());
    click(this.el.resumeBtn, () => this.handlers.onResume?.());
    click($('restart-pause-btn'), () => this.handlers.onRestart?.());
    click($('quit-btn'), () => this.handlers.onQuit?.());
    click(this.el.againBtn, () => this.handlers.onAgain?.());
    click($('menu-btn'), () => this.handlers.onMenu?.());
    click(this.el.pauseBtn, () => this.handlers.onPauseToggle?.());
    click(this.el.soundBtn, () => this.handlers.onSoundToggle?.());

    // Stop Space/Enter from activating a button twice through the input layer.
    for (const btn of document.querySelectorAll('button')) {
      btn.addEventListener('keydown', (e) => {
        if (e.code === 'Space' || e.code === 'Enter') e.stopPropagation();
      });
    }

    // Clicking the dim backdrop of the how-to sheet closes it.
    this.el.how.addEventListener('pointerdown', (e) => {
      if (e.target === this.el.how) this.closeHow();
    });
  }

  /* ----------------------------- screens ----------------------------- */

  setState(state) {
    this.state = state;
    document.body.dataset.state = state;
    const show = (el, visible) => {
      if (!el) return;
      el.classList.toggle('is-hidden', !visible);
      el.setAttribute('aria-hidden', visible ? 'false' : 'true');
    };
    show(this.el.loading, state === 'loading');
    show(this.el.start, state === 'menu');
    show(this.el.pause, state === 'paused');
    show(this.el.over, state === 'over');
    if (state !== 'menu') this.closeHow(false);
    this.el.hud.setAttribute('aria-hidden', state === 'playing' || state === 'paused' ? 'false' : 'true');
    this._syncTouch();

    // Move focus for keyboard/screen-reader users without leaving hidden buttons focused.
    if (state === 'playing' || state === 'loading' || state === 'menu' || state === 'over') {
      const active = document.activeElement;
      if (state === 'playing' && active instanceof HTMLElement) active.blur();
    }
    if (state === 'paused') {
      window.setTimeout(() => this.el.resumeBtn?.focus({ preventScroll: true }), 80);
    } else if (state === 'over') {
      window.setTimeout(() => this.el.againBtn?.focus({ preventScroll: true }), 160);
    } else if (state === 'menu') {
      window.setTimeout(() => {
        if (document.body.dataset.state === 'menu') this.el.startBtn?.focus({ preventScroll: true });
      }, 260);
    }
  }

  _syncTouch() {
    const coarse = window.matchMedia?.('(pointer: coarse)')?.matches ?? false;
    const narrow = window.innerWidth <= 820;
    document.body.classList.toggle('show-touch', Boolean(coarse || narrow));
  }

  openHow() {
    if (this.state !== 'menu') return;
    this._lastFocus = document.activeElement;
    this.howOpen = true;
    this.el.how.classList.remove('is-hidden');
    this.el.how.setAttribute('aria-hidden', 'false');
    this.el.closeHow?.focus({ preventScroll: true });
  }

  closeHow(restoreFocus = true) {
    if (!this.howOpen && this.el.how.classList.contains('is-hidden')) return;
    this.howOpen = false;
    this.el.how.classList.add('is-hidden');
    this.el.how.setAttribute('aria-hidden', 'true');
    if (restoreFocus && this._lastFocus instanceof HTMLElement) {
      this._lastFocus.focus?.({ preventScroll: true });
    }
  }

  /* ----------------------------- static labels ----------------------------- */

  updateBest({ score = 0, distance = 0, runs = 0 } = {}) {
    this.el.bestScoreHud.textContent = `BEST ${padScore(score)}`;
    this.el.bestScoreMenu.textContent = padScore(score);
    this.el.bestDistanceMenu.textContent = Math.floor(distance).toLocaleString('en-US');
    this.el.runsMenu.textContent = String(Math.floor(runs));
  }

  setSound(enabled) {
    document.body.classList.toggle('sound-off', !enabled);
    this.el.soundBtn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    this.el.soundBtn.setAttribute('aria-label', enabled ? 'Mute sound' : 'Unmute sound');
    this.el.soundBtn.title = enabled ? 'Mute sound (M)' : 'Unmute sound (M)';
  }

  resetHud() {
    this.last = {};
    this.clearPopups();
    this.hideBanner();
    this.setAir(false);
    document.body.dataset.air = 'false';
  }

  /* ----------------------------- HUD ----------------------------- */

  updateHUD(d) {
    const last = this.last;

    if (d.score !== last.score) {
      last.score = d.score;
      this.el.score.textContent = padScore(d.score);
    }
    if (d.distance !== last.distance) {
      last.distance = d.distance;
      this.el.distance.textContent = String(Math.floor(d.distance));
    }
    if (d.speedKmh !== last.speedKmh) {
      last.speedKmh = d.speedKmh;
      this.el.speed.textContent = String(Math.round(d.speedKmh));
    }

    // Timer (one decimal below 10 seconds, whole seconds above).
    const time = Math.max(0, d.time);
    const timeText = time >= 10 ? String(Math.ceil(time)) : time.toFixed(1);
    if (timeText !== last.timeText) {
      last.timeText = timeText;
      this.el.time.textContent = timeText;
    }
    const frac = Math.max(0, Math.min(1, time / 20));
    const offset = String(TIMER_CIRCUMFERENCE * (1 - frac));
    if (offset !== last.timeOffset) {
      last.timeOffset = offset;
      this.el.timerRing.style.strokeDashoffset = offset;
    }
    const timerMode = time <= 8 ? 'danger' : time <= 15 ? 'warning' : 'normal';
    if (timerMode !== last.timerMode) {
      last.timerMode = timerMode;
      this.el.timerWrap.classList.toggle('is-warning', timerMode === 'warning');
      this.el.timerWrap.classList.toggle('is-danger', timerMode === 'danger');
    }

    // Gate progress.
    const gp = Math.max(0, Math.min(1, d.gateProgress));
    const gpText = (gp * 100).toFixed(1);
    if (gpText !== last.gpText) {
      last.gpText = gpText;
      this.el.gateFill.style.width = `${gpText}%`;
    }
    const remaining = Math.max(0, Math.ceil(d.gateRemaining));
    const gateText = `GATE IN ${remaining} m`;
    if (gateText !== last.gateText) {
      last.gateText = gateText;
      this.el.gateRemaining.textContent = gateText;
    }

    // Nitro.
    const boost = Math.max(0, Math.min(100, d.boost));
    const bText = String(Math.round(boost));
    if (bText !== last.boostText) {
      last.boostText = bText;
      this.el.boostFill.style.width = `${boost.toFixed(1)}%`;
      this.el.boostValue.textContent = `${bText}%`;
    }
    const boosting = Boolean(d.boosting);
    if (boosting !== last.boosting) {
      last.boosting = boosting;
      this.el.boostWrap.classList.toggle('is-boosting', boosting);
    }
    const empty = boost < 1;
    if (empty !== last.empty) {
      last.empty = empty;
      this.el.boostWrap.classList.toggle('is-empty', empty);
    }

    // Combo pill.
    const showCombo = d.combo >= 2;
    if (showCombo !== last.showCombo) {
      last.showCombo = showCombo;
      this.el.combo.classList.toggle('is-visible', showCombo);
    }
    if (d.combo !== last.combo) {
      last.combo = d.combo;
      this.el.comboLabel.textContent = `COMBO ${d.combo}`;
    }
    if (d.mult !== last.mult) {
      last.mult = d.mult;
      this.el.comboMult.textContent = `x${d.mult}`;
    }
    const hot = d.mult >= 3;
    if (hot !== last.hot) {
      last.hot = hot;
      this.el.combo.classList.toggle('is-hot', hot);
    }

    // State chip and airborne hint.
    const mode = d.mode || 'ride';
    if (mode !== last.mode) {
      last.mode = mode;
      const labels = { ride: 'ON TRAIL', air: 'AIRBORNE', boost: 'BOOSTING', crash: 'WIPEOUT' };
      this.el.stateChip.dataset.mode = mode;
      this.el.stateChip.textContent = labels[mode] ?? 'ON TRAIL';
    }
    const air = Boolean(d.air);
    if (air !== last.air) {
      last.air = air;
      this.setAir(air);
    }
  }

  setAir(air) {
    document.body.dataset.air = air ? 'true' : 'false';
  }

  updatePauseStats({ score, distance, gates }) {
    this.el.pauseScore.textContent = padScore(score);
    this.el.pauseDistance.textContent = `${Math.floor(distance)} m`;
    this.el.pauseGates.textContent = String(gates);
  }

  /* ----------------------------- transient feedback ----------------------------- */

  showBanner(eyebrow, title, sub = '', tone = 'gold', duration = 1600) {
    window.clearTimeout(this._bannerTimer);
    const b = this.el.banner;
    b.classList.remove('is-visible');
    this.el.bannerEyebrow.textContent = eyebrow;
    this.el.bannerTitle.textContent = title;
    this.el.bannerSub.textContent = sub;
    this.setTone(tone);
    // Restart the CSS entrance transition.
    void b.offsetWidth;
    b.classList.add('is-visible');
    this._bannerTimer = window.setTimeout(() => b.classList.remove('is-visible'), duration);
  }

  setTone(tone) {
    const b = this.el.banner;
    b.classList.remove('tone-gold', 'tone-danger', 'tone-teal');
    if (tone) b.classList.add(`tone-${tone}`);
  }

  hideBanner() {
    window.clearTimeout(this._bannerTimer);
    this.el.banner.classList.remove('is-visible');
  }

  popup(title, sub = '', tone = 'gold', small = false) {
    const node = document.createElement('div');
    node.className = `popup popup--${tone}${small ? ' popup--small' : ''}`;
    const strong = document.createElement('strong');
    strong.textContent = title;
    node.appendChild(strong);
    if (sub) {
      const span = document.createElement('span');
      span.textContent = sub;
      node.appendChild(span);
    }
    const container = this.el.popups;
    while (container.children.length >= 5) container.firstElementChild?.remove();
    container.appendChild(node);
    const remove = () => {
      node.remove();
      this._popupTimers.delete(timer);
    };
    const timer = window.setTimeout(remove, 1320);
    this._popupTimers.add(timer);
  }

  clearPopups() {
    for (const t of this._popupTimers) window.clearTimeout(t);
    this._popupTimers.clear();
    this.el.popups.replaceChildren();
  }

  /* ----------------------------- results ----------------------------- */

  showSummary(s) {
    this.el.resultEyebrow.textContent = 'TIME’S UP';
    this.el.resultTitle.textContent = s.isNewBest ? 'NEW RECORD!' : 'RUN COMPLETE';
    this.el.newBest.classList.toggle('is-hidden', !s.isNewBest);
    this.el.resultScore.textContent = padScore(s.score);
    this.el.resultDistance.textContent = `${Math.floor(s.distance)} m`;
    this.el.resultGates.textContent = String(s.gates);
    this.el.resultTokens.textContent = String(s.tokens);
    this.el.resultSpeed.textContent = `${Math.round(s.topSpeedKmh)} km/h`;
    this.el.resultCombo.textContent = `x${s.maxMult}`;
    this.el.resultCrashes.textContent = String(s.crashes);
    this.el.resultTrick.textContent = s.bestTrick ? `${s.bestTrick.name} · +${Math.round(s.bestTrick.points)}` : '—';
  }
}

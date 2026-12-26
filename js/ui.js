/**
 * DOM overlay controller: garage menu, race HUD, pause/results, popups, how-to.
 * Keeps all DOM lookups in one place so the game loop only deals with data.
 */
const $ = (id) => document.getElementById(id);

function fmtLap(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--.---';
  const ms = Math.round(seconds * 1000);
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export class GameUI {
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.state = 'loading';
    this.last = {};
    this.howOpen = false;
    this._lastFocus = null;
    this._popupTimers = new Set();
    this._countdownTimer = 0;

    this.el = {
      loading: $('screen-loading'),
      loadingLabel: $('loading-label'),
      loadingFill: $('loading-fill'),
      start: $('screen-start'),
      how: $('screen-how'),
      pause: $('screen-pause'),
      over: $('screen-over'),
      hud: $('hud'),
      banner: $('center-banner'),
      bannerEyebrow: $('banner-eyebrow'),
      bannerTitle: $('banner-title'),
      bannerSub: $('banner-sub'),
      popups: $('popups'),
      countdown: $('countdown'),
      // HUD
      speed: $('speed'),
      gear: $('gear'),
      rpmFill: $('rpm-fill'),
      rpmShiftLights: $('shift-lights'),
      throttleFill: $('throttle-fill'),
      brakeFill: $('brake-fill'),
      leanNeedle: $('lean-needle'),
      lapLabel: $('lap-label'),
      lapTime: $('lap-time'),
      lastLap: $('last-lap'),
      bestLapHud: $('best-lap-hud'),
      sectorTimes: [$('sector-1'), $('sector-2'), $('sector-3')],
      raceTime: $('race-time'),
      lapProgressBar: $('lap-progress-fill'),
      tcLed: $('tc-led'),
      absLed: $('abs-led'),
      limiterLed: $('limiter-led'),
      engineLed: $('engine-led'),
      offTrackChip: $('offtrack-chip'),
      crashChip: $('crash-chip'),
      stallChip: $('stall-chip'),
      cameraLabel: $('camera-label'),
      minimap: $('minimap'),
      // garage
      bikeName: $('bike-name'),
      bikeSubtitle: $('bike-subtitle'),
      liveryList: $('livery-list'),
      setupList: $('setup-list'),
      lapsList: $('laps-list'),
      qualityList: $('quality-list'),
      trackName: $('track-name'),
      // pause / results
      pauseLap: $('pause-lap'),
      pauseTime: $('pause-time'),
      pauseBest: $('pause-best'),
      resultTitle: $('result-title'),
      newBest: $('new-best-badge'),
      resultTotal: $('result-total'),
      resultBestLap: $('result-best-lap'),
      resultTopSpeed: $('result-top-speed'),
      resultCrashes: $('result-crashes'),
      resultLaps: $('result-laps'),
      resultBike: $('result-bike'),
      soundBtn: $('sound-btn'),
      pauseBtn: $('pause-btn'),
      startBtn: $('start-btn'),
      resumeBtn: $('resume-btn'),
      againBtn: $('again-btn'),
    };

    this._minimapCtx = this.el.minimap?.getContext?.('2d') || null;
    this._bind();
  }

  get minimapContext() {
    return this._minimapCtx;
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

    for (const btn of document.querySelectorAll('button')) {
      btn.addEventListener('keydown', (e) => {
        if (e.code === 'Space' || e.code === 'Enter') e.stopPropagation();
      });
    }
    this.el.how?.addEventListener('pointerdown', (e) => {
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
    this.el.hud?.setAttribute('aria-hidden', state === 'racing' || state === 'paused' || state === 'grid' ? 'false' : 'true');
    this._syncTouch();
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

  setLoadingProgress({ frac = 0, label = '' } = {}) {
    if (this.el.loadingFill) this.el.loadingFill.style.width = `${Math.round(clamp01(frac) * 100)}%`;
    if (this.el.loadingLabel && label) this.el.loadingLabel.textContent = label.toUpperCase();
  }

  openHow() {
    if (this.state !== 'menu') return;
    this._lastFocus = document.activeElement;
    this.howOpen = true;
    this.el.how.classList.remove('is-hidden');
    this.el.how.setAttribute('aria-hidden', 'false');
    this.el.how.querySelector('#how-close')?.focus?.({ preventScroll: true });
  }

  closeHow(restoreFocus = true) {
    if (!this.howOpen && this.el.how?.classList.contains('is-hidden')) return;
    this.howOpen = false;
    this.el.how?.classList.add('is-hidden');
    this.el.how?.setAttribute('aria-hidden', 'true');
    if (restoreFocus && this._lastFocus instanceof HTMLElement) {
      this._lastFocus.focus?.({ preventScroll: true });
    }
  }

  /* ----------------------------- garage ----------------------------- */

  buildGarage({ bike, track, garage, selection, quality }) {
    const b = this.el.bikeName;
    if (b && bike) {
      b.textContent = bike.name;
      this.el.bikeSubtitle.textContent = bike.subtitle || '';
      this.el.trackName.textContent = `${track.name} · ${(track.lengthM / 1000).toFixed(2)} km`;
    }
    this._buildChoiceList(this.el.liveryList, (bike?.liveries || []).map((l) => ({
      id: l.id,
      label: l.name,
      swatch: l.paint,
    })), selection.liveryIndex, (index) => this.handlers.onSelectLivery?.(index));

    this._buildChoiceList(this.el.setupList, (garage?.setups || []).map((s) => ({
      id: s.id,
      label: s.name,
      hint: s.description,
    })), (garage?.setups || []).findIndex((s) => s.id === selection.setupId), (index) => {
      this.handlers.onSelectSetup?.(garage.setups[index].id);
    });

    const lapsChoices = [
      { id: '1', label: '1 LAP' },
      { id: '3', label: '3 LAPS' },
      { id: '5', label: '5 LAPS' },
    ];
    this._buildChoiceList(this.el.lapsList, lapsChoices, lapsChoices.findIndex((l) => Number(l.id) === selection.laps), (index) => {
      this.handlers.onSelectLaps?.(Number(lapsChoices[index].id));
    });

    const qualityChoices = [
      { id: 'balanced', label: 'BALANCED' },
      { id: 'high', label: 'HIGH' },
      { id: 'ultra', label: 'ULTRA' },
    ];
    this._buildChoiceList(this.el.qualityList, qualityChoices, qualityChoices.findIndex((q) => q.id === quality), (index) => {
      this.handlers.onSelectQuality?.(qualityChoices[index].id);
    });
  }

  _buildChoiceList(container, choices, activeIndex, onPick) {
    if (!container) return;
    container.replaceChildren();
    choices.forEach((choice, i) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `choice${i === activeIndex ? ' is-active' : ''}`;
      if (choice.swatch) {
        const sw = document.createElement('i');
        sw.className = 'choice-swatch';
        sw.style.background = choice.swatch;
        btn.appendChild(sw);
      }
      const label = document.createElement('span');
      label.className = 'choice-label';
      label.textContent = choice.label;
      btn.appendChild(label);
      if (choice.hint) {
        const hint = document.createElement('small');
        hint.className = 'choice-hint';
        hint.textContent = choice.hint;
        btn.appendChild(hint);
      }
      btn.setAttribute('aria-pressed', i === activeIndex ? 'true' : 'false');
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        for (const child of container.children) {
          child.classList.remove('is-active');
          child.setAttribute('aria-pressed', 'false');
        }
        btn.classList.add('is-active');
        btn.setAttribute('aria-pressed', 'true');
        onPick(i);
      });
      container.appendChild(btn);
    });
  }

  setSound(enabled) {
    document.body.classList.toggle('sound-off', !enabled);
    this.el.soundBtn?.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    this.el.soundBtn?.setAttribute('aria-label', enabled ? 'Mute sound' : 'Unmute sound');
  }

  updateBest({ bestLap = null, races = 0, topSpeed = 0 } = {}) {
    const text = fmtLap(bestLap);
    if (this.el.bestLapHud) this.el.bestLapHud.textContent = text;
    const menuBest = $('best-lap-menu');
    if (menuBest) menuBest.textContent = text;
    const racesEl = $('races-menu');
    if (racesEl) racesEl.textContent = String(Math.floor(races));
    const speedEl = $('best-speed-menu');
    if (speedEl) speedEl.textContent = `${Math.round(topSpeed)}`;
  }

  /* ----------------------------- HUD ----------------------------- */

  resetHud() {
    this.last = {};
    this.clearPopups();
    this.hideBanner();
    this.hideCountdown();
    this._setChip(this.el.offTrackChip, false);
    this._setChip(this.el.crashChip, false);
    this._setChip(this.el.stallChip, false);
  }

  updateHUD(d) {
    const last = this.last;

    if (d.speedKmh !== last.speedKmh) {
      last.speedKmh = d.speedKmh;
      this.el.speed.textContent = String(Math.round(d.speedKmh));
    }
    if (d.gear !== last.gear) {
      last.gear = d.gear;
      this.el.gear.textContent = d.engineOn === false && d.stalled ? 'N' : String(d.gear);
    }

    // RPM bar + shift lights (flash the last pair at the limiter).
    const rpmPct = Math.round(Math.min(1, d.rpmNorm ?? 0) * 100);
    if (rpmPct !== last.rpmPct) {
      last.rpmPct = rpmPct;
      this.el.rpmFill.style.width = `${rpmPct}%`;
      this.el.rpmFill.classList.toggle('is-red', rpmPct > 91);
      const lights = this.el.rpmShiftLights?.children;
      if (lights) {
        const lit = Math.floor((rpmPct / 100) * lights.length);
        for (let i = 0; i < lights.length; i++) {
          lights[i].classList.toggle('is-on', i < lit);
          lights[i].classList.toggle('is-flash', d.revLimiter && i >= lit - 2);
        }
      }
    }

    // Input bars.
    const tPct = Math.round((d.throttle ?? 0) * 100);
    if (tPct !== last.tPct) {
      last.tPct = tPct;
      this.el.throttleFill.style.width = `${tPct}%`;
    }
    const bPct = Math.round((d.brake ?? 0) * 100);
    if (bPct !== last.bPct) {
      last.bPct = bPct;
      this.el.brakeFill.style.width = `${bPct}%`;
    }

    // Lap / timing panel.
    const lapText = `LAP ${d.lap}/${d.laps}`;
    if (lapText !== last.lapText) {
      last.lapText = lapText;
      this.el.lapLabel.textContent = lapText;
    }
    const lapTime = fmtLap(d.lapTime);
    if (lapTime !== last.lapTime) {
      last.lapTime = lapTime;
      this.el.lapTime.textContent = lapTime;
    }
    const lastLap = fmtLap(d.lastLap);
    if (lastLap !== last.lastLap) {
      last.lastLap = lastLap;
      this.el.lastLap.textContent = lastLap;
    }
    const bestLap = fmtLap(d.bestLap);
    if (bestLap !== last.bestLap) {
      last.bestLap = bestLap;
      this.el.bestLapHud.textContent = bestLap;
    }
    const pct = `${Math.round((d.lapProgress ?? 0) * 100)}%`;
    if (pct !== last.lapPct) {
      last.lapPct = pct;
      this.el.lapProgressBar.style.width = pct;
    }

    // Sector splits: live split in the current sector, filled ones behind it.
    const sectorTexts = (d.lastSectorTimes || []).map((t, i) => {
      if (t != null) return fmtLap(t);
      if ((d.bestSectors || [])[i] != null) return fmtLap(d.bestSectors[i]);
      return '--:--.---';
    });
    sectorTexts.forEach((txt, i) => {
      const el = this.el.sectorTimes[i];
      if (el && el.textContent !== txt) el.textContent = txt;
      if (el) el.classList.toggle('is-live', i === d.sector && (d.lastSectorTimes || [])[i] == null);
    });

    // Warning LEDs + chips.
    this._setLed(this.el.tcLed, d.tcActive);
    this._setLed(this.el.absLed, d.absActive);
    this._setLed(this.el.limiterLed, d.revLimiter);
    this._setLed(this.el.engineLed, d.engineOn !== false);
    this._setChip(this.el.offTrackChip, Boolean(d.offTrack));
    this._setChip(this.el.crashChip, Boolean(d.crashed));
    this._setChip(this.el.stallChip, Boolean(d.stalled));

    if (d.camera !== last.camera) {
      last.camera = d.camera;
      if (this.el.cameraLabel) this.el.cameraLabel.textContent = d.camera;
    }

    // Countdown overlay during the grid phase.
    if (d.phase === 'grid' && d.countdown > 0) {
      this.showCountdown(Math.ceil(d.countdown));
    } else if (this._countdownTimer) {
      this.hideCountdown();
    }
  }

  _setLed(el, on) {
    if (!el) return;
    const key = el.id;
    if (this.last[key] === on) return;
    this.last[key] = on;
    el.classList.toggle('is-on', Boolean(on));
  }

  _setChip(el, on) {
    if (!el) return;
    const key = el.id;
    if (this.last[key] === on) return;
    this.last[key] = on;
    el.classList.toggle('is-visible', Boolean(on));
  }

  showCountdown(n) {
    if (!this.el.countdown) return;
    const text = String(n);
    if (this.el.countdown.textContent !== text) {
      this.el.countdown.textContent = text;
      this.el.countdown.classList.remove('is-visible');
      void this.el.countdown.offsetWidth;
      this.el.countdown.classList.add('is-visible');
    }
    this._countdownTimer = 1;
  }

  hideCountdown() {
    this._countdownTimer = 0;
    this.el.countdown?.classList.remove('is-visible');
  }

  updatePauseStats({ lap, laps, lapTime, bestLap }) {
    if (this.el.pauseLap) this.el.pauseLap.textContent = `LAP ${lap}/${laps}`;
    if (this.el.pauseTime) this.el.pauseTime.textContent = fmtLap(lapTime);
    if (this.el.pauseBest) this.el.pauseBest.textContent = fmtLap(bestLap);
  }

  /* ----------------------------- transient ----------------------------- */

  showBanner(eyebrow, title, sub = '', tone = 'gold', duration = 1600) {
    window.clearTimeout(this._bannerTimer);
    const b = this.el.banner;
    b.classList.remove('is-visible');
    this.el.bannerEyebrow.textContent = eyebrow;
    this.el.bannerTitle.textContent = title;
    this.el.bannerSub.textContent = sub;
    b.classList.remove('tone-gold', 'tone-danger', 'tone-teal');
    if (tone) b.classList.add(`tone-${tone}`);
    void b.offsetWidth;
    b.classList.add('is-visible');
    this._bannerTimer = window.setTimeout(() => b.classList.remove('is-visible'), duration);
  }

  hideBanner() {
    window.clearTimeout(this._bannerTimer);
    this.el.banner?.classList.remove('is-visible');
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
    const timer = window.setTimeout(remove, 1500);
    this._popupTimers.add(timer);
  }

  clearPopups() {
    for (const t of this._popupTimers) window.clearTimeout(t);
    this._popupTimers.clear();
    this.el.popups?.replaceChildren?.();
  }

  /* ----------------------------- results ----------------------------- */

  showSummary(s) {
    this.el.resultTitle.textContent = s.isNewBest ? 'NEW BEST LAP!' : 'CHEQUERED FLAG';
    this.el.newBest.classList.toggle('is-hidden', !s.isNewBest);
    this.el.resultTotal.textContent = fmtLap(s.totalTime);
    this.el.resultBestLap.textContent = fmtLap(s.bestLap);
    this.el.resultTopSpeed.textContent = `${Math.round(s.topSpeedKmh)} km/h`;
    this.el.resultCrashes.textContent = String(s.crashes);
    this.el.resultBike.textContent = `${s.bike}${s.livery ? ` · ${s.livery}` : ''}`;

    const table = this.el.resultLaps;
    table.replaceChildren();
    const best = s.bestLap;
    (s.lapTimes || []).forEach((t, i) => {
      const row = document.createElement('div');
      row.className = 'lap-row';
      const n = document.createElement('span');
      n.textContent = `L${i + 1}`;
      const time = document.createElement('strong');
      time.textContent = fmtLap(t);
      if (best != null && Math.abs(t - best) < 1e-6) row.classList.add('is-best');
      const delta = document.createElement('small');
      if (best != null && t > best) delta.textContent = `+${(t - best).toFixed(3)}`;
      row.append(n, time, delta);
      table.appendChild(row);
    });
  }
}

function clamp01(v) {
  return Math.min(1, Math.max(0, v));
}

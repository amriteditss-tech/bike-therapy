import * as THREE from 'three';
import { MotoSim } from './moto.js';
import { JEREZ, clamp, damp, lerp } from './track.js';

/**
 * Game — state machine wiring input, physics, world, audio and UI together.
 *
 * States: loading → menu (garage) → grid (countdown) → racing ⇄ paused → over.
 * Physics runs on a fixed 120 Hz timestep decoupled from requestAnimationFrame;
 * rendering / camera / audio run once per display frame.
 */

export const STEP = 1 / 120;

const CAMERA_MODES = ['chase', 'close', 'hood'];
const CAMERA_LABELS = { chase: 'CHASE', close: 'CLOSE', hood: 'ONBOARD' };

export class Game {
  constructor({
    camera,
    input,
    audio,
    ui,
    world = null,
    manifest = null,
    save = null,
    reducedMotion = false,
  } = {}) {
    this.camera = camera;
    this.input = input;
    this.audio = audio;
    this.ui = ui;
    this.world = world;
    this.manifest = manifest;
    this.save = save || {};
    this.reducedMotion = reducedMotion;

    this.state = 'loading';
    this.sim = null;
    this.cameraMode = 0;
    this._acc = 0;
    this._elapsed = 0;
    this._topSpeed = 0;
    this._crashes = 0;
    this._camPos = new THREE.Vector3();
    this._camLook = new THREE.Vector3();
    this._camInit = false;
    this._gridOrbit = 0;
    this._events = [];
    this._offTrackTimer = 0;

    const garage = manifest?.garage || {};
    const bike = manifest?.bikes?.[0] || {};
    this.selection = {
      liveryIndex: Math.max(0, (bike.liveries || []).findIndex((l) => l.id === garage.defaultLivery)),
      setupId: garage.setups?.[0]?.id || 'race',
      laps: JEREZ.LAPS,
    };
  }

  /* ------------------------------------------------------------------ */
  /* State transitions                                                   */
  /* ------------------------------------------------------------------ */

  enterMenu() {
    this._setState('menu');
    this.world?.setGarageMode(true);
    this._camInit = false;
    this.ui?.setState?.('menu');
  }

  /** Leaves the garage and places the bike on the Jerez grid. */
  startRace() {
    const bike = this.manifest?.bikes?.[0];
    if (!bike || !this.world) return;
    const setup = (this.manifest.garage?.setups || []).find((s) => s.id === this.selection.setupId);
    const livery = bike.liveries?.[this.selection.liveryIndex] || bike.liveries?.[0] || null;
    this.world.setLivery(livery);
    this.world.setGarageMode(false);

    this.sim = new MotoSim(this.world.track, bike, {
      laps: this.selection.laps,
      countdown: this._countdownOverride ?? (this.reducedMotion ? 1.2 : JEREZ.COUNTDOWN),
      tune: { ...(setup?.tune || {}) },
    });
    this._topSpeed = 0;
    this._crashes = 0;
    this._acc = 0;
    this._gridOrbit = 0;
    this._camInit = false;
    this._offTrackTimer = 0;
    this._setState('grid');
    this.ui?.resetHud?.();
    this.ui?.setState?.('grid');
    this.ui?.showBanner?.('GET READY', 'LIGHTS OUT IN 3', `${bike.name} · JEREZ`, 'gold', 1400);
  }

  pauseRace() {
    if (this.state !== 'racing' && this.state !== 'grid') return;
    this._pausedFrom = this.state;
    this._setState('paused');
    this.input?.releaseAll?.();
    this.ui?.setState?.('paused');
    if (this.sim) this.ui?.updatePauseStats?.(this._pauseStats());
  }

  resumeRace() {
    if (this.state !== 'paused') return;
    this._setState(this._pausedFrom || 'racing');
    this._acc = 0;
    this.ui?.setState?.(this.state === 'grid' ? 'grid' : 'racing');
  }

  togglePause() {
    if (this.state === 'racing' || this.state === 'grid') this.pauseRace();
    else if (this.state === 'paused') this.resumeRace();
  }

  quitToMenu() {
    this.sim = null;
    this.enterMenu();
  }

  restartRace() {
    this.startRace();
  }

  _setState(state) {
    this.state = state;
  }

  selectLivery(index) {
    const bike = this.manifest?.bikes?.[0];
    if (!bike?.liveries?.length) return null;
    this.selection.liveryIndex = ((index % bike.liveries.length) + bike.liveries.length) % bike.liveries.length;
    const livery = bike.liveries[this.selection.liveryIndex];
    this.world?.setLivery(livery);
    return livery;
  }

  selectSetup(id) {
    this.selection.setupId = id;
    return (this.manifest?.garage?.setups || []).find((s) => s.id === id) || null;
  }

  selectCamera() {
    this.cameraMode = (this.cameraMode + 1) % CAMERA_MODES.length;
    return CAMERA_LABELS[CAMERA_MODES[this.cameraMode]];
  }

  _pauseStats() {
    const tlm = this.sim?.telemetry;
    return {
      lap: tlm?.lap ?? 1,
      laps: tlm?.laps ?? this.selection.laps,
      lapTime: tlm?.lapTime ?? 0,
      bestLap: tlm?.bestLap ?? null,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Frame update                                                       */
  /* ------------------------------------------------------------------ */

  update(dt, elapsed = 0) {
    this._elapsed = elapsed;
    const active = this.state === 'racing' || this.state === 'grid';
    this.input?.pollEdges?.();

    if (active && this.sim) {
      this._acc = Math.min(this._acc + dt, 0.22);
      let steps = 0;
      while (this._acc >= STEP && steps < 30) {
        this._physicsStep(STEP);
        this._acc -= STEP;
        steps++;
      }
      this._drainSimEvents();
    } else {
      this._acc = 0;
    }

    const tlm = this.sim?.telemetry || null;
    if (tlm) this._topSpeed = Math.max(this._topSpeed, tlm.speedKmh);

    this._updateCamera(dt, tlm);
    this.world?.update(dt, this.state === 'menu' ? null : tlm, {
      speedNorm: clamp((tlm?.speed ?? 0) / 78, 0, 1),
    });

    if (this.audio?.updateEngine && (active || this.state === 'paused')) {
      this.audio.updateEngine(
        this.state === 'paused'
          ? { rpm: 0, throttle: 0, speed: 0, engineOn: false }
          : { ...tlm },
      );
    }

    if (this.state === 'racing' || this.state === 'grid') this._pushHud(tlm);
  }

  _physicsStep(step) {
    const input = this.input;
    const engineOn = this.sim.engineOn;
    const ctl = {
      throttle: engineOn ? input.throttle : 0,
      brake: input.brake,
      steer: input.steer,
      clutch: input.clutch,
      shiftUp: input.consumeShiftUp?.() ?? false,
      shiftDown: input.consumeShiftDown?.() ?? false,
      kill: input.consumeKill?.() ?? false,
      reset: input.consumeReset?.() ?? false,
    };
    this.sim.update(step, ctl);
  }

  _drainSimEvents() {
    for (const ev of this.sim.drainEvents()) {
      switch (ev.type) {
        case 'countdown':
          this.audio?.play?.('countdown');
          this.ui?.showBanner?.('GRID', String(ev.value), '', 'teal', 900);
          break;
        case 'go':
          this.audio?.play?.('go');
          this.ui?.showBanner?.('JEREZ', 'GO!', `${this.sim.laps} LAPS · LIGHTS OUT`, 'gold', 1100);
          if (this.state === 'grid') {
            this._setState('racing');
            this.ui?.setState?.('racing');
          }
          break;
        case 'backfire':
          this.audio?.backfire?.(ev.strength ?? 1);
          break;
        case 'shift':
          this.audio?.play?.('shift');
          break;
        case 'shiftDenied':
          this.audio?.play?.('shiftDenied');
          break;
        case 'stall':
          this.audio?.play?.('shiftDenied');
          this.ui?.showBanner?.('ENGINE', 'STALLED', 'Press X to restart', 'danger', 1600);
          break;
        case 'ignition':
          if (ev.on) this.ui?.showBanner?.('IGNITION', 'ENGINE LIVE', '', 'teal', 900);
          break;
        case 'crash':
          this._crashes += 1;
          this.audio?.play?.('crash');
          this.ui?.popup?.('CRASH', ev.reason?.toUpperCase() ?? '', 'red');
          break;
        case 'respawn':
          this.ui?.popup?.('BACK ON TRACK', '', 'teal', true);
          break;
        case 'reset':
          this.ui?.popup?.('BIKE RESET', '', 'teal', true);
          break;
        case 'sector':
          this.audio?.play?.(ev.best ? 'sectorBest' : 'sector');
          this.ui?.popup?.(
            `S${ev.sector + 1} ${formatShort(ev.time)}`,
            ev.best ? 'SECTOR BEST' : '',
            ev.best ? 'gold' : 'teal',
            true,
          );
          break;
        case 'lap':
          this.audio?.play?.(ev.best ? 'lapBest' : 'lap');
          this.ui?.showBanner?.(
            `LAP ${ev.lap} COMPLETE`,
            formatLap(ev.time),
            ev.best ? 'PERSONAL BEST LAP' : `BEST ${formatLap(this.sim.bestLap)}`,
            ev.best ? 'gold' : 'teal',
            2200,
          );
          break;
        case 'finish':
          this._finish(ev);
          break;
        default:
          break;
      }
    }
  }

  _finish(ev) {
    this._setState('over');
    this.ui?.setState?.('over');
    const summary = {
      totalTime: ev.totalTime,
      bestLap: ev.bestLap,
      lapTimes: ev.lapTimes,
      topSpeedKmh: this._topSpeed,
      crashes: this._crashes,
      bike: this.manifest?.bikes?.[0]?.name || 'BMW S1000RR',
      livery: this.manifest?.bikes?.[0]?.liveries?.[this.selection.liveryIndex]?.name || '',
      isNewBest: this.save ? ev.bestLap < (this.save.bestLap ?? Infinity) : false,
    };
    this.onRunEnd?.(summary);
    this.ui?.showSummary?.(summary);
    this.audio?.play?.('finish');
  }

  _pushHud(tlm) {
    if (!this.ui?.updateHUD) return;
    const t = tlm || {};
    this.ui.updateHUD({
      phase: this.state,
      speedKmh: t.speedKmh ?? 0,
      gear: t.gear ?? 1,
      rpm: t.rpm ?? 0,
      rpmNorm: t.rpmNorm ?? 0,
      throttle: t.throttle ?? 0,
      brake: t.brake ?? 0,
      leanDeg: t.leanDeg ?? 0,
      lap: t.lap ?? 1,
      laps: t.laps ?? this.selection.laps,
      lapTime: t.lapTime ?? 0,
      lastLap: t.lastLap,
      bestLap: t.bestLap,
      sector: t.sector ?? 0,
      lastSectorTimes: t.lastSectorTimes || [null, null, null],
      bestSectors: t.bestSectors || [null, null, null],
      raceTime: t.raceTime ?? 0,
      lapProgress: this.sim ? (this.sim.lapDist % this.sim.track.length) / this.sim.track.length : 0,
      tcActive: t.tcActive ?? false,
      absActive: t.absActive ?? false,
      revLimiter: t.revLimiter ?? false,
      offTrack: t.offTrack ?? false,
      crashed: t.crashed ?? false,
      engineOn: t.engineOn ?? true,
      stalled: t.stalled ?? false,
      countdown: t.countdown ?? 0,
      camera: CAMERA_LABELS[CAMERA_MODES[this.cameraMode]],
    }, this._elapsed);
    if (this.world && this.ui.minimapContext) {
      this.world.drawMinimap(this.ui.minimapContext, tlm || null);
    }
    // off-track rumble cue
    if (tlm?.offTrack && tlm.speed > 8) {
      this._offTrackTimer += 1;
      if (this._offTrackTimer === 6) this.audio?.play?.('offtrack');
    } else {
      this._offTrackTimer = 0;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Cameras                                                            */
  /* ------------------------------------------------------------------ */

  _updateCamera(dt, tlm) {
    const cam = this.camera;
    if (!cam) return;
    const smooth = this.reducedMotion ? 0.5 : 1;

    if (this.state === 'menu') {
      // Garage turntable orbit.
      this._gridOrbit += dt * 0.12 * (this.reducedMotion ? 0.4 : 1);
      const r = 3.55;
      const x = Math.sin(this._gridOrbit) * r;
      const z = Math.cos(this._gridOrbit) * r;
      this._camPos.set(x, 1.15 + Math.sin(this._gridOrbit * 0.6) * 0.16, z);
      this._camLook.set(0, 0.62, 0);
      cam.position.copy(this._camPos);
      cam.lookAt(this._camLook);
      cam.fov = 42;
      cam.updateProjectionMatrix();
      this._camInit = true;
      return;
    }

    if (!tlm) return;

    const speed = tlm.speed ?? 0;
    const lean = tlm.lean ?? 0;
    const fx = Math.sin(tlm.heading ?? 0);
    const fz = -Math.cos(tlm.heading ?? 0);

    if (this.state === 'grid' || this.state === 'over' || this.state === 'paused') {
      // Slow cinematic orbit on the grid and over the results.
      this._gridOrbit += dt * (this.state === 'over' ? 0.1 : 0.22) * smooth;
      const r = this.state === 'over' ? 5.5 : 4.6;
      this._camPos.set(tlm.x + Math.sin(this._gridOrbit) * r, tlm.y + 1.5, tlm.z + Math.cos(this._gridOrbit) * r);
      this._camLook.set(tlm.x, tlm.y + 0.75, tlm.z);
      const lambda = this._camInit ? 6 : 60;
      cam.position.copy(this._damped(cam.position, this._camPos, lambda, dt));
      cam.lookAt(this._camLook);
      if (cam.fov !== 46) {
        cam.fov = 46;
        cam.updateProjectionMatrix();
      }
      this._camInit = true;
      return;
    }

    const mode = CAMERA_MODES[this.cameraMode];
    let back = 5.0;
    let up = 1.75;
    let lookAhead = 7;
    if (mode === 'close') {
      back = 3.1;
      up = 1.35;
      lookAhead = 6;
    } else if (mode === 'hood') {
      back = 0.12;
      up = 1.06;
      lookAhead = 14;
    }
    back += speed * 0.022;
    up += speed * 0.004;

    const side = lean * (mode === 'hood' ? 0.05 : 0.6);
    this._camPos.set(
      tlm.x - fx * back + Math.cos(tlm.heading ?? 0) * side,
      tlm.y + up,
      tlm.z - fz * back + Math.sin(tlm.heading ?? 0) * side,
    );
    this._camLook.set(tlm.x + fx * lookAhead, tlm.y + 0.9, tlm.z + fz * lookAhead);

    const lambda = (mode === 'hood' ? 30 : 7.5) * smooth;
    const pos = this._camInit ? this._damped(cam.position, this._camPos, lambda, dt) : this._camPos;
    cam.position.copy(pos);
    this._camLook.lerp(cam.userData._look || (cam.userData._look = this._camLook.clone()), 0.0);
    cam.userData._look = cam.userData._look || this._camLook.clone();
    cam.userData._look.lerp(this._camLook, 1 - Math.exp(-10 * dt));
    cam.lookAt(cam.userData._look);

    // Speed widens the FOV; lean gently rolls the horizon.
    const targetFov = mode === 'hood' ? 68 : 58 + clamp(speed / 85, 0, 1) * 16;
    if (Math.abs(cam.fov - targetFov) > 0.05) {
      cam.fov = damp(cam.fov, targetFov, 3, dt);
      cam.updateProjectionMatrix();
    }
    const roll = mode === 'hood' ? lean * 0.42 : lean * 0.14;
    cam.rotation.z = damp(cam.rotation.z, roll, 5, dt);
    this._camInit = true;
  }

  _damped(current, target, lambda, dt) {
    const k = 1 - Math.exp(-lambda * dt);
    current.x += (target.x - current.x) * k;
    current.y += (target.y - current.y) * k;
    current.z += (target.z - current.z) * k;
    return current;
  }
}

/* ------------------------------------------------------------------ */
/* Formatting helpers (shared with the HUD)                            */
/* ------------------------------------------------------------------ */

export function formatLap(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--:--.---';
  const ms = Math.round(seconds * 1000);
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
}

export function formatShort(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--.---';
  const ms = Math.round(seconds * 1000);
  return `${Math.floor(ms / 1000)}.${String(ms % 1000).padStart(3, '0')}s`;
}

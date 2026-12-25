import * as THREE from 'three';
import {
  TRACK,
  centerX,
  terrainY,
  trackYaw,
  kickerFactor,
  wrapAngle,
  clamp,
  smoothstep,
  completedRotations,
  hitsObstacle,
} from './track.js';
import { World } from './world.js';
import { Rider } from './rider.js';
import { ParticlePool } from './particles.js';

const TAU = Math.PI * 2;

/** Where the bike waits behind the start overlay, and where a timed run begins. */
export const MENU_S = 14.5;
export const RUN_START_S = 3;

/* Trick feel. Everything is tuned for keyboard-friendly arcs off the kickers. */
const SPIN_RATE = 5.9;
const FLIP_RATE = 6.7;
const LAND_SPIN_TOL = 0.66;
const LAND_FLIP_TOL = 0.74;
const AUTO_LEVEL_HEIGHT = 2.7;

/* Rewards and penalties. */
const BOOST_DRAIN = 21.5;
const TOKEN_BOOST = 7;
const CHECKPOINT_BOOST = 12;
const TOKEN_SCORE = 50;
const CHECKPOINT_SCORE = 300;
const SPIN_POINTS = 320;
const FLIP_POINTS = 650;
const MIXED_BONUS = 250;
const BIG_AIR_TIME = 1.02;
const BIG_AIR_POINTS = 120;
const TRICK_BOOST = 6;
const MULT_CAP = 5;
const CRASH_DURATION = 1.08;
const EDGE_HIT = 0.42;
const RIDER_CLEARANCE = 0.34;

/* Camera. */
const CAMERA_BASE_FOV = 63;
const CAMERA_PORTRAIT_FOV = 70;
const CAMERA_MENU_FOV = 50;
const CAMERA_BASE_DIST = 5.2;

const AUDIO_DUCK = {
  loading: 0.2,
  menu: 0.72,
  playing: 0.5,
  paused: 0.3,
  over: 0.34,
};

const damp = (current, target, lambda, dt) => current + (target - current) * (1 - Math.exp(-lambda * dt));

function freshRun() {
  return {
    score: 0,
    time: TRACK.START_TIME,
    boost: TRACK.START_BOOST,
    gates: 0,
    tokens: 0,
    combo: 0,
    mult: 1,
    maxMult: 1,
    nextCheckpoint: TRACK.CHECKPOINT_EVERY,
    topSpeed: 0,
    crashes: 0,
    bestTrick: null,
  };
}

function freshPlayer() {
  return {
    s: 0,
    u: 0,
    y: 0,
    speed: 0,
    vy: 0,
    grounded: true,
    latVel: 0,
    airTime: 0,
    airMax: 0,
    spin: 0,
    flip: 0,
    crashSpin: 0,
    crashFlip: 0,
    crashRoll: 0,
    crashSpinVel: 0,
    crashFlipVel: 0,
    crashRollVel: 0,
    crashLift: 0,
    yawVis: 0,
    pitchVis: 0,
    rollVis: 0,
  };
}

function multiplierFor(combo) {
  return clamp(1 + Math.floor(combo / 3), 1, MULT_CAP);
}

function trickName(spins, flips) {
  const parts = [];
  if (flips !== 0) {
    const count = Math.abs(flips);
    const dir = flips > 0 ? 'BACKFLIP' : 'FRONTFLIP';
    if (count === 1) parts.push(dir);
    else if (count === 2) parts.push(`DOUBLE ${dir}`);
    else if (count === 3) parts.push(`TRIPLE ${dir}`);
    else parts.push(`${count}x ${dir}`);
  }
  if (spins > 0) parts.push(`${spins * 360}`);
  return parts.join(' ') || 'STYLE';
}

function slopeAt(s, u) {
  return Math.atan((terrainY(s + 0.6, u) - terrainY(s - 0.6, u)) / 1.2);
}

/**
 * Owns the run: physics on the trail curve, tricks, scoring, camera and feedback.
 * main.js owns the renderer, menus/keyboard glue and persistence.
 */
export class Game {
  constructor({ scene, camera, input, audio, ui, reducedMotion = false }) {
    this.scene = scene;
    this.camera = camera;
    this.input = input;
    this.audio = audio;
    this.ui = ui;
    this.reducedMotion = reducedMotion;

    this.state = 'loading';
    this.onRunEnd = null;
    this.onStateChange = null;

    this.world = new World(scene);
    this.rider = new Rider();
    this.rider.root.name = 'PlayerRider';
    scene.add(this.rider.root);
    this.particles = new ParticlePool(scene, { max: 340, size: 0.21 });

    this.run = freshRun();
    this.player = freshPlayer();

    this.steerInput = 0;
    this.boosting = false;
    this.crashTimer = 0;
    this.invuln = 0;
    this.jumpCooldown = 0;

    this.shake = 0;
    this.shakeTime = 0;
    this.shakeDuration = 1;
    this.dustTimer = 0;
    this.trailTimer = 0;

    this.cameraLook = new THREE.Vector3();
    this._camInit = false;
    this._snapCamNext = false;
    this._elapsed = 0;
    this._lastFov = 0;
    this.orbitAngle = 0;

    // Park the bike on the ridge for the title screen.
    this._resetPlayerAt(MENU_S);
    this.rider.reset();
    this._applyRiderTransform();
    this._updateCamera(0, 0, true);
    this.world.setEnvironmentFocus(this.camera, this._playerPosition());
  }

  /* ------------------------------------------------------------------ */
  /* State transitions                                                   */
  /* ------------------------------------------------------------------ */

  _setState(state) {
    this.state = state;
    this.ui.setState(state);
    this.audio.setDuck(AUDIO_DUCK[state] ?? 0.55);
    this.onStateChange?.(state);
  }

  _resetPlayerAt(s) {
    const p = this.player;
    p.s = s;
    p.u = 0;
    p.y = terrainY(s, 0);
    p.speed = 0;
    p.vy = 0;
    p.grounded = true;
    p.latVel = 0;
    p.airTime = 0;
    p.airMax = 0;
    p.spin = 0;
    p.flip = 0;
    p.crashSpin = 0;
    p.crashFlip = 0;
    p.crashRoll = 0;
    p.crashSpinVel = 0;
    p.crashFlipVel = 0;
    p.crashRollVel = 0;
    p.crashLift = 0;
    p.yawVis = trackYaw(s);
    p.pitchVis = slopeAt(s, 0);
    p.rollVis = 0;
    this.steerInput = 0;
  }

  /** Returns to the title-screen diorama. Safe to call from any state. */
  enterMenu() {
    this.crashTimer = 0;
    this.invuln = 0;
    this.jumpCooldown = 0;
    this.boosting = false;
    this.shake = 0;
    this.shakeTime = 0;
    this.dustTimer = 0;
    this.trailTimer = 0;
    this.run = freshRun();
    this._elapsed = 0;
    this._resetPlayerAt(MENU_S);
    this.rider.reset();
    this._applyRiderTransform();
    this.world.reset();
    this.world.update(MENU_S, this._elapsed);
    this.particles.clear();
    this._camInit = false;
    this._snapCamNext = false;
    this.input.resetEdges();
    this._setState('menu');
    this._updateCamera(0, this._elapsed, true);
    this.world.setEnvironmentFocus(this.camera, this._playerPosition());
  }

  /** Starts a fresh timed run immediately. */
  startRun() {
    this.world.reset();
    this.particles.clear();
    this.run = freshRun();
    this.crashTimer = 0;
    this.invuln = 0.45;
    this.jumpCooldown = 0;
    this.boosting = false;
    this.shake = 0;
    this.shakeTime = 0;
    this.dustTimer = 0;
    this.trailTimer = 0;
    this.orbitAngle = 0;

    this._resetPlayerAt(RUN_START_S);
    this.player.speed = 9.5;
    this.rider.reset();
    this._applyRiderTransform();
    this.input.resetEdges();
    this.ui.resetHud();

    this._camInit = false;
    this._snapCamNext = false;
    this._setState('playing');
    this.world.update(this.player.s, this._elapsed);
    this._updateCamera(0, this._elapsed, true);
    this.world.setEnvironmentFocus(this.camera, this._playerPosition());

    this._pushHud();
    this.audio.play('boostStart');
    this.ui.showBanner('RIDGELINE', 'DROP IN', '55 seconds on the clock · gates add +13s', 'gold', 1500);
  }

  pauseRun() {
    if (this.state !== 'playing') return;
    this.boosting = false;
    this.input.resetEdges();
    this.ui.updatePauseStats({
      score: Math.floor(this.run.score),
      distance: this._distance(),
      gates: this.run.gates,
    });
    this._setState('paused');
    this.audio.play('click');
  }

  resumeRun() {
    if (this.state !== 'paused') return;
    this.input.resetEdges();
    this._snapCamNext = true;
    this._setState('playing');
    this.audio.play('click');
  }

  /** Pause / resume helper used by the on-screen pause button. */
  togglePause() {
    if (this.state === 'playing') this.pauseRun();
    else if (this.state === 'paused') this.resumeRun();
  }

  /* ------------------------------------------------------------------ */
  /* Queries used by the HUD + camera                                    */
  /* ------------------------------------------------------------------ */

  _distance() {
    return Math.max(0, this.player.s - RUN_START_S);
  }

  _playerPosition(out = {}) {
    const p = this.player;
    out.x = centerX(p.s) + p.u;
    out.y = p.y;
    out.z = -p.s;
    return out;
  }

  _applyRiderTransform() {
    const p = this.player;
    this.rider.setTransform({
      x: centerX(p.s) + p.u,
      y: p.y + p.crashLift,
      z: -p.s,
      yaw: p.yawVis,
      pitch: p.pitchVis,
      roll: p.rollVis + p.crashRoll,
      spin: p.spin + p.crashSpin,
      flip: p.flip + p.crashFlip,
    });
  }

  _pushHud() {
    const p = this.player;
    const run = this.run;
    const gateRemaining = Math.max(0, run.nextCheckpoint - p.s);
    const gateProgress = clamp(1 - gateRemaining / TRACK.CHECKPOINT_EVERY, 0, 1);
    const crashing = this.crashTimer > 0;
    // Being airborne matters more than the boost flame, so AIRBORNE wins over BOOSTING.
    const mode = crashing ? 'crash' : !p.grounded ? 'air' : this.boosting ? 'boost' : 'ride';

    this.ui.updateHUD({
      score: Math.floor(run.score),
      distance: this._distance(),
      speedKmh: p.speed * 3.6,
      time: Math.max(0, run.time),
      gateProgress,
      gateRemaining,
      boost: run.boost,
      boosting: this.boosting && !crashing,
      combo: run.combo,
      mult: run.mult,
      mode,
      air: !p.grounded && !crashing,
    });
  }

  triggerShake(amp, duration = 0.3) {
    if (this.reducedMotion) amp *= 0.25;
    if (amp >= this.shake || this.shakeTime <= 0) {
      this.shake = amp;
      this.shakeDuration = Math.max(0.05, duration);
      this.shakeTime = this.shakeDuration;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Frame update                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * Called every animation frame with real delta time and a visual clock.
   * Handles simulation, riders, particles, camera and HUD for the current state.
   */
  update(dt, elapsed) {
    this._elapsed = elapsed;
    dt = clamp(dt, 0, 0.05);
    const p = this.player;

    if (this.state === 'paused') return;

    if (this.state === 'playing') {
      const steps = Math.max(1, Math.ceil(dt / (1 / 90)));
      const h = dt / steps;
      for (let i = 0; i < steps && this.state === 'playing'; i++) this._simulate(h);

      if (this.state === 'playing') {
        this._emitTrail(dt);
        this._updateRider(dt);
        this._pushHud();
      } else {
        // The run just ended: settle the rider for the results backdrop.
        this._applyRiderTransform();
        this.rider.update(dt, { speed: 0, grounded: true, pedaling: false, steer: 0, boosting: false, crashing: false });
      }
      this.world.update(p.s, elapsed);
      this._updateCamera(dt, elapsed, false);
      this.particles.update(dt);
    } else {
      if (this.state === 'over') {
        this.rider.update(dt, { speed: 0, grounded: p.grounded, pedaling: false, steer: 0, boosting: false, crashing: false });
      } else {
        // Menu diorama: a little idle steering sway keeps the bike alive.
        this.rider.update(dt, {
          speed: 0,
          grounded: true,
          pedaling: false,
          steer: Math.sin(elapsed * 0.6) * 0.12,
          boosting: false,
          crashing: false,
        });
      }
      this._applyRiderTransform();
      this.world.update(p.s, elapsed);
      this._updateCamera(dt, elapsed, false);
      this.particles.update(dt);
    }

    this.world.setEnvironmentFocus(this.camera, this._playerPosition());
  }

  _updateRider(dt) {
    const p = this.player;
    const active = this.crashTimer <= 0;
    this._applyRiderTransform();
    this.rider.update(dt, {
      speed: p.speed,
      grounded: p.grounded,
      pedaling: active && p.grounded && Boolean(this.input.throttle),
      steer: active && p.grounded ? this.steerInput : 0,
      boosting: this.boosting && active,
      crashing: !active,
    });
  }

  /* ------------------------------------------------------------------ */
  /* Dust, sparks and boost trail                                        */
  /* ------------------------------------------------------------------ */

  _emitGroundDust(count, power = 1) {
    const p = this.player;
    const x = centerX(p.s) + p.u;
    const z = -p.s;
    const fx = Math.sin(p.yawVis);
    const fz = -Math.cos(p.yawVis);
    for (let i = 0; i < count; i++) {
      this.particles.emit({
        x: x - fx * 0.45 + (Math.random() - 0.5) * 0.5,
        y: p.y + 0.08,
        z: z - fz * 0.45 + (Math.random() - 0.5) * 0.5,
        vx: -fx * (1.4 + Math.random() * 2.4 * power) + (Math.random() - 0.5) * 3.1 * power,
        vy: (0.5 + Math.random() * 1.7) * power,
        vz: -fz * (1.4 + Math.random() * 2.4 * power) + (Math.random() - 0.5) * 3.1 * power,
        life: 0.38 + Math.random() * 0.38,
        gravity: 2.4,
        drag: 2.0,
        color: 0xb9956c,
        colorJitter: 0.2,
      });
    }
  }

  _emitTrail(dt) {
    if (this.crashTimer > 0) return;
    const p = this.player;
    const x = centerX(p.s) + p.u;
    const z = -p.s;
    const fx = Math.sin(p.yawVis);
    const fz = -Math.cos(p.yawVis);
    const rx = x - fx * 0.65;
    const rz = z - fz * 0.65;

    if (p.grounded) {
      this.dustTimer -= dt;
      const braking = Boolean(this.input.brake);
      const pedaling = Boolean(this.input.throttle);
      const interval = p.speed > 9 ? (braking ? 0.022 : pedaling ? 0.046 : 0.058) : 0;
      if (interval > 0 && this.dustTimer <= 0) {
        this.dustTimer = interval;
        const side = (Math.random() - 0.5) * 0.32;
        this.particles.emit({
          x: rx + side,
          y: p.y + 0.1,
          z: rz + side,
          vx: -fx * p.speed * 0.16 + (Math.random() - 0.5) * 2.1,
          vy: 0.8 + Math.random() * 1.5 + (braking ? 0.9 : 0),
          vz: -fz * p.speed * 0.16 + (Math.random() - 0.5) * 2.1,
          life: 0.42 + Math.random() * 0.34,
          gravity: 2.2,
          drag: 1.8,
          color: braking ? 0xc9a67c : 0xb08d64,
          colorJitter: 0.2,
        });
      }
    } else {
      this.dustTimer = 0;
    }

    if (this.boosting) {
      this.trailTimer -= dt;
      if (this.trailTimer <= 0) {
        this.trailTimer = 0.028;
        for (let i = 0; i < 2; i++) {
          this.particles.emit({
            x: rx + (Math.random() - 0.5) * 0.28,
            y: p.y + 0.32 + Math.random() * 0.42,
            z: rz + (Math.random() - 0.5) * 0.28,
            vx: -fx * 3.0 + (Math.random() - 0.5) * 1.7,
            vy: 0.7 + Math.random() * 1.4,
            vz: -fz * 3.0 + (Math.random() - 0.5) * 1.7,
            life: 0.34 + Math.random() * 0.26,
            gravity: -0.5,
            drag: 2.2,
            color: i === 0 ? 0xff8a2f : 0xffd25e,
            colorJitter: 0.15,
          });
        }
      }
    } else {
      this.trailTimer = 0;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Camera                                                              */
  /* ------------------------------------------------------------------ */

  _dampCamera(tx, ty, tz, lambda, dt) {
    const k = dt > 0 ? 1 - Math.exp(-lambda * dt) : 1;
    const cam = this.camera;
    cam.position.x += (tx - cam.position.x) * k;
    cam.position.y += (ty - cam.position.y) * k;
    cam.position.z += (tz - cam.position.z) * k;
  }

  _dampLook(x, y, z, lambda, dt) {
    const k = dt > 0 ? 1 - Math.exp(-lambda * dt) : 1;
    const look = this.cameraLook;
    look.x += (x - look.x) * k;
    look.y += (y - look.y) * k;
    look.z += (z - look.z) * k;
  }

  _updateCamera(dt, elapsed, forceSnap = false) {
    const cam = this.camera;
    const p = this.player;
    const pos = this._playerPosition();
    const snap = forceSnap || !this._camInit || this._snapCamNext;
    if (snap) this._snapCamNext = false;

    let targetFov = CAMERA_BASE_FOV;

    if (this.state === 'loading' || this.state === 'menu') {
      // Slow orbit on the sunlit side of the parked bike.
      const angle = Math.PI - 0.55 + Math.sin(elapsed * 0.11) * 0.4;
      const radius = 4.55 + Math.sin(elapsed * 0.07) * 0.35;
      const tx = pos.x + Math.sin(angle) * radius;
      const tz = pos.z + Math.cos(angle) * radius;
      const ty = pos.y + 1.55 + Math.sin(elapsed * 0.09) * 0.14;

      // On wide screens, look slightly left of the bike so it sits in the open right half.
      const fdx = pos.x - tx;
      const fdz = pos.z - tz;
      const fl = Math.hypot(fdx, fdz) || 1;
      const menuShift = clamp(((cam.aspect || 1) - 0.9) * 0.95, 0, 0.8);
      const lx = pos.x - (-fdz / fl) * menuShift;
      const lz = pos.z - (fdx / fl) * menuShift;
      const ly = pos.y + 1.0;

      if (snap) {
        cam.position.set(tx, ty, tz);
        this.cameraLook.set(lx, ly, lz);
        this._camInit = true;
      } else {
        this._dampCamera(tx, ty, tz, 3.4, dt);
        this._dampLook(lx, ly, lz, 5.0, dt);
      }
      targetFov = CAMERA_MENU_FOV;
    } else if (this.state === 'over') {
      // Keep drifting around the rider while the results card is up.
      this.orbitAngle += dt * 0.15;
      const radius = 5.6 + Math.sin(elapsed * 0.13) * 0.25;
      const tx = pos.x + Math.sin(this.orbitAngle) * radius;
      const tz = pos.z + Math.cos(this.orbitAngle) * radius;
      const ty = pos.y + 1.95 + Math.sin(elapsed * 0.1) * 0.12;

      // Frame the rider left of the results card on wide screens.
      const fdx = pos.x - tx;
      const fdz = pos.z - tz;
      const fl = Math.hypot(fdx, fdz) || 1;
      const overShift = clamp(((cam.aspect || 1) - 0.95) * 1.15, 0, 0.95);
      const lx = pos.x + (-fdz / fl) * overShift;
      const lz = pos.z + (fdx / fl) * overShift;

      this._dampCamera(tx, ty, tz, 2.4, dt);
      this._dampLook(lx, pos.y + 1.05, lz, 4.0, dt);
      targetFov = 54;
    } else {
      // Chase camera trails behind the smoothed heading.
      const yaw = p.yawVis;
      const fx = Math.sin(yaw);
      const fz = -Math.cos(yaw);
      const portrait = (cam.aspect || 1) < 0.82;
      const dist = CAMERA_BASE_DIST + (portrait ? 1.35 : 0) + clamp((p.speed - 14) * 0.05, 0, 0.9);
      const groundNow = terrainY(p.s, p.u);
      const airHeight = p.grounded ? 0 : Math.max(0, p.y - groundNow);
      const airLift = clamp(airHeight * 0.24, 0, 1.7);

      const tx = pos.x - fx * dist;
      const tz = pos.z - fz * dist;
      const floorU = clamp(p.u, -TRACK.HALF_WIDTH - 1, TRACK.HALF_WIDTH + 1);
      const floorY = terrainY(p.s - dist * Math.max(0.8, Math.cos(yaw)), floorU) + 0.85;
      const ty = Math.max(pos.y + 2.12 + airLift, floorY);

      const ahead = 2.5 + p.speed * 0.045;
      const lx = pos.x + fx * ahead;
      const lz = pos.z + fz * ahead;
      const ly = pos.y + 1.15 + airLift * 0.45;

      if (snap) {
        cam.position.set(tx, ty, tz);
        this.cameraLook.set(lx, ly, lz);
        this._camInit = true;
      } else {
        this._dampCamera(tx, ty, tz, 6.4, dt);
        this._dampLook(lx, ly, lz, 8.5, dt);
      }

      const baseFov = portrait ? CAMERA_PORTRAIT_FOV : CAMERA_BASE_FOV;
      targetFov =
        baseFov +
        clamp((p.speed - 13) / 18, 0, 1) * 9 +
        (this.boosting ? 5 : 0) +
        (p.grounded ? 0 : 1.4);
    }

    cam.lookAt(this.cameraLook);

    // Camera shake is applied after lookAt so it reads as a brief jolt.
    if (this.shakeTime > 0 && this.state === 'playing') {
      this.shakeTime = Math.max(0, this.shakeTime - dt);
      const s = this.shake * (this.shakeTime / this.shakeDuration);
      cam.position.x += (Math.random() * 2 - 1) * s;
      cam.position.y += (Math.random() * 2 - 1) * s;
      cam.rotateZ((Math.random() * 2 - 1) * s * 0.035);
    }

    const prevFov = cam.fov;
    cam.fov = snap ? targetFov : damp(cam.fov, targetFov, 3.2, dt);
    if (Math.abs(cam.fov - prevFov) > 1e-4) cam.updateProjectionMatrix();
    this._lastFov = cam.fov;
  }

  /* ------------------------------------------------------------------ */
  /* Simulation                                                          */
  /* ------------------------------------------------------------------ */

  _simulate(h) {
    const p = this.player;
    const run = this.run;
    const input = this.input;

    // The clock always ticks during play.
    run.time -= h;
    if (run.time <= 0) {
      run.time = 0;
      this._finishRun();
      return;
    }

    if (this.crashTimer > 0) {
      this._simulateCrash(h);
      return;
    }

    this.invuln = Math.max(0, this.invuln - h);
    this.jumpCooldown = Math.max(0, this.jumpCooldown - h);

    const steer = (input.right ? 1 : 0) - (input.left ? 1 : 0);
    this.steerInput = steer;
    const throttle = Boolean(input.throttle);
    // Air tricks use real input only; touch riders get auto-pedal on the dirt, not auto-backflips.
    const airThrottle = Boolean(input.manualThrottle ?? input.throttle);
    const brake = Boolean(input.brake);

    // Nitro: hold Shift / BOOST; drains the tank and is cancelled by braking.
    const wantBoost = Boolean(input.boost) && run.boost > 0.4 && !brake;
    if (wantBoost && !this.boosting) this.audio.play('boostStart');
    this.boosting = wantBoost;
    if (wantBoost) {
      run.boost = Math.max(0, run.boost - BOOST_DRAIN * h);
      if (run.boost <= 0.4) {
        run.boost = 0;
        this.boosting = false;
      }
    }

    if (p.grounded) {
      /* ----------------------------- Grounded ----------------------------- */
      let target;
      if (brake) target = TRACK.BRAKE_SPEED;
      else if (this.boosting) target = TRACK.BOOST_SPEED;
      else if (throttle) target = TRACK.PEDAL_SPEED;
      else target = TRACK.BASE_SPEED;

      if (target > p.speed) {
        const rate = this.boosting ? 14 : throttle ? 8.5 : 4.4;
        p.speed = Math.min(target, p.speed + rate * h);
      } else if (target < p.speed) {
        const rate = brake ? 22 : this.boosting ? 1.5 : 5.0;
        p.speed = Math.max(target, p.speed - rate * h);
      }

      // Carving. Grip rises with speed so fast steering feels weighty.
      const grip = 5.6 + p.speed * 0.09;
      p.latVel = damp(p.latVel, steer * grip, steer ? 10.5 : 7.5, h);

      const prevS = p.s;
      p.s += p.speed * h;
      p.u += p.latVel * h;

      // Soft trail edges: you scrub speed but never fall off the ridge.
      const limit = TRACK.HALF_WIDTH - EDGE_HIT;
      if (p.u > limit) {
        p.u = limit;
        if (p.latVel > 0) p.latVel = 0;
        this._edgeDrag(h, 1);
      } else if (p.u < -limit) {
        p.u = -limit;
        if (p.latVel < 0) p.latVel = 0;
        this._edgeDrag(h, -1);
      }

      // Hop with Space / JUMP. Hopping on a ramp gets an extra pop.
      if (input.consumeJump() && this.jumpCooldown <= 0) {
        const lat = 1 - smoothstep(TRACK.KICKER_HALF, TRACK.KICKER_HALF + TRACK.KICKER_FADE, Math.abs(p.u));
        const onRamp = kickerFactor(prevS) * lat;
        p.y = terrainY(p.s, p.u); // take off from where the wheels actually are this substep
        p.vy = TRACK.JUMP_VELOCITY + onRamp * 2.6 + p.speed * 0.04;
        this._takeOff();
        this.audio.play('jump');
        this.jumpCooldown = 0.22;
        this._emitGroundDust(5, 0.6);
        return;
      }

      // Kicker lips launch the rider automatically.
      const rel = p.s - TRACK.KICKER_FIRST;
      if (rel >= TRACK.KICKER_LEN) {
        const k = Math.floor(rel / TRACK.KICKER_PERIOD);
        const lipS = TRACK.KICKER_FIRST + k * TRACK.KICKER_PERIOD + TRACK.KICKER_LEN;
        if (prevS < lipS && p.s >= lipS) {
          const lat = 1 - smoothstep(TRACK.KICKER_HALF, TRACK.KICKER_HALF + TRACK.KICKER_FADE, Math.abs(p.u));
          if (lat > 0.22) {
            p.y = terrainY(p.s, p.u);
            p.vy = lat * (p.speed * 0.345 + 2.0) * (this.boosting ? 1.08 : 1);
            this._takeOff();
            this.audio.play('jump');
            this.triggerShake(0.05 + p.speed * 0.0018, 0.22);
            this._emitGroundDust(6, 0.7);
            return;
          }
        }
      }

      // Follow the dirt surface.
      p.y = terrainY(p.s, p.u);
      p.pitchVis = damp(p.pitchVis, slopeAt(p.s, p.u), 12, h);
      p.yawVis = trackYaw(p.s) + clamp(Math.atan2(p.latVel, Math.max(7, p.speed)), -0.6, 0.6);
      p.rollVis = damp(p.rollVis, -steer * clamp(p.speed / 24, 0.35, 1) * 0.4, 9, h);
      p.spin = 0;
      p.flip = 0;
      p.crashSpin = 0;
      p.crashFlip = 0;
      p.crashRoll = 0;
    } else {
      /* ------------------------------ Airborne ------------------------------ */
      this._simulateAir(h, steer, airThrottle, brake);
      if (this.crashTimer > 0) return;
    }

    // Rocks, logs and stumps only matter with wheels on the dirt.
    if (p.grounded && this.crashTimer <= 0 && this.invuln <= 0) {
      const obstacles = this.world.nearbyObstacles(p.s);
      for (const o of obstacles) {
        if (Math.abs(o.s - p.s) > 1.2) continue;
        if (hitsObstacle(o, p.s, p.u, RIDER_CLEARANCE)) {
          this._beginCrash(o);
          break;
        }
      }
      if (this.crashTimer > 0) return;
    }

    if (this.crashTimer <= 0) {
      this._collectTokens();
      this._passGates();
    }

    // Distance trickle keeps the score alive between pickups and tricks.
    run.score += p.speed * h * 0.8 * run.mult;
    run.topSpeed = Math.max(run.topSpeed, p.speed);

    if (run.time <= 0) {
      run.time = 0;
      this._finishRun();
    }
  }

  _edgeDrag(h, side) {
    const p = this.player;
    // Grinding the edge with the stick held outward scrubs more speed.
    const pushingOut = this.steerInput !== 0 && Math.sign(this.steerInput) === side;
    p.speed = Math.max(7, p.speed * (1 - (pushingOut ? 1.05 : 0.35) * h));
    if (Math.random() < h * 28) {
      this.particles.emit({
        x: centerX(p.s) + p.u + side * 0.24,
        y: p.y + 0.12,
        z: -p.s + (Math.random() - 0.5) * 0.4,
        vx: side * (0.8 + Math.random() * 1.4),
        vy: 0.6 + Math.random() * 1.2,
        vz: p.speed * 0.12,
        life: 0.32 + Math.random() * 0.2,
        gravity: 6,
        drag: 1.4,
        color: 0xd9b98a,
        colorJitter: 0.15,
      });
    }
  }

  _takeOff() {
    const p = this.player;
    p.grounded = false;
    p.airTime = 0;
    p.airMax = 0;
    p.spin = 0;
    p.flip = 0;
    p.latVel *= 0.35;
    this.jumpCooldown = Math.max(this.jumpCooldown, 0.18);
  }

  _simulateAir(h, steer, flipThrottle, brake) {
    const p = this.player;
    const input = this.input;

    p.s += p.speed * h;
    p.u += p.latVel * h;
    const limit = TRACK.HALF_WIDTH - 0.32;
    if (p.u > limit) {
      p.u = limit;
      if (p.latVel > 0) p.latVel = 0;
    } else if (p.u < -limit) {
      p.u = -limit;
      if (p.latVel < 0) p.latVel = 0;
    }
    p.latVel *= Math.exp(-0.55 * h);
    p.speed = Math.max(6, p.speed - p.speed * 0.025 * h);

    // Tricks: A/D spin, W or F/FLIP backflip, S (or DOWN) frontflip.
    let flipIn = 0;
    if (flipThrottle) flipIn += 1;
    if (input.flip) flipIn += 1;
    if (brake) flipIn -= 1;
    flipIn = clamp(flipIn, -1, 1);
    p.spin += steer * SPIN_RATE * h;
    p.flip += flipIn * FLIP_RATE * h;

    p.vy -= TRACK.GRAVITY * h;
    p.y += p.vy * h;
    p.airTime += h;
    p.airMax = Math.max(p.airMax, p.airTime);

    const ground = terrainY(p.s, p.u);
    const above = p.y - ground;

    // With no trick input the bike eases toward the nearest full rotation.
    // The pull gets stronger close to touchdown, which makes landings forgiving.
    if (steer === 0 && flipIn === 0) {
      const targetSpin = Math.round(p.spin / TAU) * TAU;
      const targetFlip = Math.round(p.flip / TAU) * TAU;
      if (p.vy < 0 && above < AUTO_LEVEL_HEIGHT) {
        p.spin = damp(p.spin, targetSpin, 14, h);
        p.flip = damp(p.flip, targetFlip, 14, h);
      } else {
        p.spin = damp(p.spin, targetSpin, 4.2, h);
        p.flip = damp(p.flip, targetFlip, 4.2, h);
      }
    }

    p.pitchVis = damp(p.pitchVis, Math.atan2(p.vy, Math.max(8, p.speed)) * 0.62, 6, h);
    p.yawVis = damp(p.yawVis, trackYaw(p.s) + clamp(p.latVel * 0.06, -0.25, 0.25), 6, h);
    p.rollVis = damp(p.rollVis, 0, 6, h);

    if (p.y <= ground) {
      p.y = ground;
      const impact = Math.max(0, -p.vy);
      this._land(impact);
    }
  }

  _land(impact) {
    const p = this.player;
    const run = this.run;

    const spinOff = Math.abs(wrapAngle(p.spin));
    const flipOff = Math.abs(wrapAngle(p.flip));
    const clean = spinOff <= LAND_SPIN_TOL && flipOff <= LAND_FLIP_TOL;
    const airTime = p.airTime;

    if (!clean) {
      // Keep the off-axis rotation visible while the rider tumbles.
      this._beginCrash(null);
      return;
    }

    const spins = completedRotations(p.spin);
    const flips = completedRotations(p.flip) * Math.sign(p.flip);

    p.grounded = true;
    p.airTime = 0;
    p.vy = 0;
    p.latVel *= 0.45;
    p.spin = 0;
    p.flip = 0;
    p.crashSpin = 0;
    p.crashFlip = 0;
    p.crashRoll = 0;
    p.speed *= clamp(1 - Math.max(0, impact - 6) * 0.006, 0.84, 1);
    this.jumpCooldown = 0.1;

    this.audio.play('land');
    this._emitGroundDust(Math.round(clamp(impact * 1.2, 4, 12)), clamp(impact / 11, 0.45, 1.35));
    this.triggerShake(clamp(impact * 0.012, 0.03, 0.22), 0.24);

    const pos = this._playerPosition();

    if (spins > 0 || flips !== 0) {
      const base =
        spins * SPIN_POINTS +
        Math.abs(flips) * FLIP_POINTS +
        (spins > 0 && flips !== 0 ? MIXED_BONUS : 0);
      run.combo += 1;
      run.mult = multiplierFor(run.combo);
      run.maxMult = Math.max(run.maxMult, run.mult);
      const points = Math.round(base * run.mult);
      run.score += points;

      const name = trickName(spins, flips);
      if (!run.bestTrick || points > run.bestTrick.points) run.bestTrick = { name, points };

      run.boost = Math.min(100, run.boost + TRICK_BOOST + Math.abs(flips) * 3);
      this.ui.popup(name, `+${points} · x${run.mult}`, 'gold');
      this.audio.play('trick');
      this.particles.burst(pos.x, p.y + 0.65, pos.z, 16, {
        color: flips !== 0 ? 0xffc857 : 0x9ddbd2,
        speed: 3.0,
        up: 2.6,
        life: 0.62,
        gravity: 7,
        drag: 2.1,
      });
      if (flips !== 0) this.triggerShake(0.1 + Math.min(0.08, Math.abs(flips) * 0.03), 0.28);
    } else if (airTime >= BIG_AIR_TIME) {
      run.combo += 1;
      run.mult = multiplierFor(run.combo);
      run.maxMult = Math.max(run.maxMult, run.mult);
      const points = Math.round(BIG_AIR_POINTS * run.mult);
      run.score += points;
      run.boost = Math.min(100, run.boost + 4);
      this.ui.popup(airTime >= 1.8 ? 'HUGE AIR' : 'BIG AIR', `+${points} · x${run.mult}`, 'teal');
      this.audio.play('trick');
    }
  }

  _collectTokens() {
    const p = this.player;
    const run = this.run;
    const got = this.world.collectTokens(p.s, p.u, p.y);
    if (!got.length) return;

    for (const item of got) {
      run.tokens += 1;
      run.combo += 1;
      run.mult = multiplierFor(run.combo);
      run.maxMult = Math.max(run.maxMult, run.mult);
      const gain = TOKEN_SCORE * run.mult;
      run.score += gain;
      run.boost = Math.min(100, run.boost + TOKEN_BOOST);

      this.ui.popup(`+${gain}`, 'GOLD RING', 'gold', true);
      this.audio.play('coin');
      const mp = item.mesh.position;
      this.particles.burst(mp.x, mp.y, mp.z, 14, {
        color: 0xffd166,
        speed: 3.3,
        up: 2.4,
        life: 0.52,
        gravity: 7,
        drag: 2.2,
      });
      this.triggerShake(0.018, 0.1);
    }
  }

  _passGates() {
    const p = this.player;
    const run = this.run;
    let passed = 0;
    let lastGain = 0;

    while (p.s >= run.nextCheckpoint && passed < 3) {
      const gateS = run.nextCheckpoint;
      run.nextCheckpoint += TRACK.CHECKPOINT_EVERY;
      run.gates += 1;
      passed += 1;

      run.time += TRACK.CHECKPOINT_TIME;
      run.boost = Math.min(100, run.boost + CHECKPOINT_BOOST);
      run.combo += 1;
      run.mult = multiplierFor(run.combo);
      run.maxMult = Math.max(run.maxMult, run.mult);
      lastGain = CHECKPOINT_SCORE * run.mult;
      run.score += lastGain;

      // Confetti bursts on the arch itself.
      const gx = centerX(gateS);
      const gz = -gateS;
      const gy = terrainY(gateS, 0) + 2.1;
      this.particles.burst(gx, gy, gz, 26, {
        color: 0x9ddbd2, speed: 5.5, up: 3.4, life: 0.8, gravity: 6, drag: 1.4, spread: 1.1,
      });
      this.particles.burst(gx, gy + 0.4, gz, 22, {
        color: 0xffc857, speed: 4.6, up: 3.8, life: 0.85, gravity: 7, drag: 1.4, spread: 1.1,
      });
    }

    if (passed === 0) return;
    this.audio.play('checkpoint');
    this.triggerShake(0.06, 0.2);
    this.ui.showBanner('CHECKPOINT CLEARED', '+13 SECONDS', `GATE ${run.gates} · +${lastGain} PTS`, 'teal', 1400);
  }

  _beginCrash(obstacle) {
    const p = this.player;
    const run = this.run;
    if (this.crashTimer > 0) return;

    const wasAirborne = !p.grounded;

    run.crashes += 1;
    run.time = Math.max(0, run.time - TRACK.CRASH_PENALTY);
    run.combo = 0;
    run.mult = 1;

    this.crashTimer = CRASH_DURATION;
    this.boosting = false;

    if (obstacle) {
      // Bounce back uphill and sideways off the obstacle.
      const side = Math.sign(p.u - obstacle.u) || (Math.random() < 0.5 ? -1 : 1);
      p.s = Math.max(1.2, p.s - 0.9);
      p.u = clamp(p.u + side * 0.45, -TRACK.HALF_WIDTH + 0.5, TRACK.HALF_WIDTH - 0.5);
      p.y = terrainY(p.s, p.u); // stay on the dirt after being knocked back uphill
      p.speed *= 0.3;
      p.latVel = 0;
    } else {
      p.speed *= 0.55;
      p.latVel *= 0.3;
    }

    const dir = Math.random() < 0.5 ? -1 : 1;
    p.crashSpin = 0;
    p.crashFlip = 0;
    p.crashRoll = 0;
    p.crashSpinVel = (wasAirborne ? 4.0 : 6.5) * dir;
    p.crashFlipVel = (wasAirborne ? 2.2 : 3.6) * (Math.random() < 0.3 ? -dir : dir);
    p.crashRollVel = (wasAirborne ? 2.4 : 4.2) * dir;
    p.crashLift = 0;
    if (wasAirborne) {
      p.grounded = true;
      p.vy = 0;
    }

    const pos = this._playerPosition();
    this.ui.popup('WIPEOUT', '−3 SECONDS', 'red');
    this.audio.play('crash');
    this.triggerShake(0.3, 0.45);
    this.particles.burst(pos.x, p.y + 0.7, pos.z, 20, {
      color: 0xd9b48a,
      speed: 4.0,
      up: 2.8,
      life: 0.68,
      gravity: 10,
      drag: 1.7,
    });
  }

  _simulateCrash(h) {
    const p = this.player;
    const run = this.run;

    this.crashTimer -= h;
    p.speed = damp(p.speed, 0, 4.2, h);
    p.s += p.speed * h;
    p.u = clamp(p.u, -TRACK.HALF_WIDTH + 0.4, TRACK.HALF_WIDTH - 0.4);
    p.y = terrainY(p.s, p.u);

    const progress = clamp(1 - this.crashTimer / CRASH_DURATION, 0, 1);
    p.crashLift = Math.sin(progress * Math.PI) * 0.42;

    const decay = Math.exp(-1.5 * h);
    p.crashSpin += p.crashSpinVel * h;
    p.crashFlip += p.crashFlipVel * h;
    p.crashRoll += p.crashRollVel * h;
    p.crashSpinVel *= decay;
    p.crashFlipVel *= decay;
    p.crashRollVel *= decay;

    p.yawVis = trackYaw(p.s) + Math.sin(progress * Math.PI) * 0.4;
    p.pitchVis = damp(p.pitchVis, slopeAt(p.s, p.u), 10, h);
    p.rollVis = damp(p.rollVis, 0, 10, h);
    this.steerInput = 0;

    if (this.crashTimer <= 0) {
      this.crashTimer = 0;
      if (run.time > 0) this._respawn();
    }
  }

  _respawn() {
    const p = this.player;
    const s = this.world.findRespawn(p.s);

    p.s = s;
    p.u = 0;
    p.y = terrainY(s, 0);
    p.speed = 12.5;
    p.vy = 0;
    p.grounded = true;
    p.latVel = 0;
    p.spin = 0;
    p.flip = 0;
    p.crashSpin = 0;
    p.crashFlip = 0;
    p.crashRoll = 0;
    p.crashSpinVel = 0;
    p.crashFlipVel = 0;
    p.crashRollVel = 0;
    p.crashLift = 0;
    p.yawVis = trackYaw(s);
    p.pitchVis = slopeAt(s, 0);
    p.rollVis = 0;
    p.airTime = 0;

    this.invuln = 0.6;
    this.jumpCooldown = 0.2;
    this.steerInput = 0;
    this._snapCamNext = true;
    this.ui.popup('SHAKE IT OFF', 'BACK ON THE TRAIL', 'gold', true);
  }

  _finishRun() {
    if (this.state !== 'playing') return;
    const p = this.player;
    const run = this.run;

    // Freeze in a tidy pose for the results-screen orbit.
    this.crashTimer = 0;
    this.boosting = false;
    this.invuln = 0;
    p.vy = 0;
    p.grounded = true;
    p.speed = 0;
    p.latVel = 0;
    p.spin = 0;
    p.flip = 0;
    p.crashSpin = 0;
    p.crashFlip = 0;
    p.crashRoll = 0;
    p.crashLift = 0;
    p.y = terrainY(p.s, p.u);
    p.rollVis = 0;
    p.pitchVis = slopeAt(p.s, p.u);
    p.yawVis = trackYaw(p.s);
    this.steerInput = 0;

    this.input.resetEdges();
    this.orbitAngle = -p.yawVis;
    this._applyRiderTransform();
    this._setState('over');
    this.audio.play('gameover');

    const summary = {
      score: Math.floor(run.score),
      distance: Math.floor(this._distance()),
      gates: run.gates,
      tokens: run.tokens,
      topSpeedKmh: run.topSpeed * 3.6,
      maxMult: run.maxMult,
      crashes: run.crashes,
      bestTrick: run.bestTrick,
    };
    this.onRunEnd?.(summary);
  }
}

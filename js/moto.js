/**
 * RIDGELINE GP — motorcycle vehicle simulation.
 *
 * Pure math (no Three.js / DOM) so it runs identically in the browser and in
 * Node tests. The Game drives it with a fixed 120 Hz timestep, independent of
 * requestAnimationFrame.
 *
 * Coordinates: metres, Y-up. heading h has forward (sin h, -cos h) in XZ,
 * positive = turning right, which matches JerezTrack's yaw convention.
 *
 * Longitudinal model: torque curve -> friction clutch -> 6-speed gearbox ->
 * Magic Formula tyre force -> aero drag / rolling / slope.
 * Lateral model: rider lean spring-damper -> yaw rate g·tan(lean)/v (with a
 * low-speed steering blend), grip circle limited by lean + combined braking.
 */

const G = 9.81;
const RHO = 1.225;
const TAU = Math.PI * 2;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const lerp = (a, b, t) => a + (b - a) * t;
const smoothstep = (a, b, x) => {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};
const wrapAngle = (a) => {
  const T = TAU;
  return ((((a + Math.PI) % T) + T) % T) - Math.PI;
};
const deg = (d) => (d * Math.PI) / 180;

/** Normalised torque curve [rpm, Nm] for the S1000RR inline-four. */
export const TORQUE_CURVE = [
  [0, 38],
  [1000, 44],
  [1400, 48],
  [3000, 68],
  [6000, 88],
  [8500, 104],
  [10000, 113],
  [11500, 110],
  [13000, 100],
  [14500, 82],
  [16000, 60],
];

export function engineTorqueAt(rpm, physics) {
  const peak = physics?.engine?.peakTorqueNm ?? 113;
  const r = clamp(rpm, 0, 16000);
  let t = 38;
  for (let i = 0; i < TORQUE_CURVE.length - 1; i++) {
    const [r0, t0] = TORQUE_CURVE[i];
    const [r1, t1] = TORQUE_CURVE[i + 1];
    if (r <= r1) {
      t = lerp(t0, t1, (r - r0) / (r1 - r0));
      break;
    }
  }
  return (t * peak) / 113;
}

/**
 * Pacejka Magic Formula lateral force coefficient (Fy / Fz).
 * @param {number} slipAngleRad slip angle in radians
 * @param {object} tire physics.tire block
 */
export function pacejka(slipAngleRad, tire) {
  const B = tire?.pacejkaB ?? 11.2;
  const C = tire?.pacejkaC ?? 1.55;
  const D = tire?.pacejkaD ?? 1.24;
  const E = tire?.pacejkaE ?? 0.42;
  const x = B * slipAngleRad;
  return D * Math.sin(C * Math.atan(x - E * (x - Math.atan(x))));
}

/**
 * Magic Formula force for a requested longitudinal force at a given axle load.
 * Inverts a linear cornering-stiffness estimate into slip, then evaluates the
 * saturating curve so drive/brake forces naturally cap at the tyre's peak.
 */
export function tyreForceFromRequest(request, Fz, tire) {
  if (!Number.isFinite(request) || Fz <= 0) return 0;
  const B = tire?.pacejkaB ?? 11.2;
  const C = tire?.pacejkaC ?? 1.55;
  const D = tire?.pacejkaD ?? 1.24;
  const E = tire?.pacejkaE ?? 0.42;
  const stiffness = B * C * D;
  let kappa = request / Math.max(1, Fz * stiffness);
  const peakSlip = (tire?.slipPeakDeg ?? 7.5) * (Math.PI / 180);
  const maxKappa = Math.max(0.08, peakSlip * 2.2);
  kappa = clamp(kappa, -maxKappa, maxKappa);
  const x = B * kappa;
  return D * Fz * Math.sin(C * Math.atan(x - E * (x - Math.atan(x))));
}

/** Combined primary × selected-gear × final drive ratio for a gear (1..6). */
export function totalGearRatio(gear, physics, tune = {}) {
  const e = physics.engine;
  const g = gear >= 1 ? e.gearRatios[clamp(Math.round(gear), 1, e.gearRatios.length) - 1] : 0;
  const final = e.finalDriveRatio * (1 - (tune.gearBias || 0) * 0.5);
  return g * e.primaryRatio * final;
}

export class MotoSim {
  /**
   * @param {object} track  JerezTrack instance
   * @param {object} spec   manifest bike entry (physics, dimensions, engine)
   * @param {object} [options] { laps, countdown, tune, name }
   */
  constructor(track, spec, options = {}) {
    if (!track || !spec?.physics) throw new Error('MotoSim needs a track and bike physics spec');
    this.track = track;
    this.spec = spec;
    this.physics = spec.physics;
    this.dims = spec.dimensions || {};
    this.laps = options.laps ?? 3;
    this.countdownDuration = options.countdown ?? 3.2;
    this.tune = {
      tc: this.physics.assists?.tractionControl ? 1.0 : 0,
      gearBias: 0,
      brakeBias: this.physics.brakes?.frontBias ?? 0.78,
      ...(options.tune || {}),
    };
    this.name = options.name || spec.name || 'BMW S1000RR';
    this.events = [];
    this._proj = {};
    this._frame = {};
    this.startRace();
  }

  /* ------------------------------------------------------------------ */
  /* Session lifecycle                                                   */
  /* ------------------------------------------------------------------ */

  startRace({ laps = this.laps, countdown = this.countdownDuration } = {}) {
    this.laps = Math.max(1, laps | 0);
    this.countdownDuration = countdown;
    this.countdown = countdown;
    this.phase = 'grid';
    this.completedLaps = 0;
    this.lap = 1;
    this.lapDist = 0;
    this.raceTime = 0;
    this.lapTime = 0;
    this.lastLap = null;
    this.bestLap = null;
    this.lapTimes = [];
    this.lapHistory = [];
    this.sector = 0;
    this.sectorStartTime = 0;
    this.sectorTimes = [];
    this.bestSectors = [null, null, null];
    this.lastSectorTimes = [null, null, null];

    const f = this.track.frameAt(0, this._frame);
    this.s = 0;
    this.u = 0;
    this.x = f.x;
    this.z = f.z;
    this.y = f.y;
    this.heading = f.yaw;
    this.slope = f.slope;
    this.v = 0;
    this.aLong = 0;
    this.aLat = 0;
    this.lean = 0;
    this.leanVel = 0;
    this.yawRate = 0;
    this.steer = 0;
    this.steerAngle = 0;
    this.throttle = 0;
    this.brake = 0;
    this.clutchPos = 0;
    this.clutch = 0;
    this.gear = 1;
    this.rpm = this.physics.engine.idleRpm;
    this.engineOn = true;
    this.engineTemp = 0.12;
    this.stallTimer = 0;
    this.stalled = false;
    this.shiftCut = 0;
    this.shiftTimer = 0;
    this.pendingBackfire = 0;
    this.backfireCooldown = 0;
    this.prevThrottle = 0;
    this._rawThrottle = 0;
    this.revLimiter = false;
    this.tcActive = false;
    this.absActive = false;
    this.rearSlip = 0;
    this.frontSlip = 0;
    this.forkTravel = 0.012;
    this.forkVel = 0;
    this.rearTravel = 0;
    this.rearVel = 0;
    this.discTempF = 0;
    this.discTempR = 0;
    this.wheelSpinF = 0;
    this.wheelSpinR = 0;
    this.crashed = false;
    this.crashTime = 0;
    this.crashReason = '';
    this.crashDir = 1;
    this.lowSideTimer = 0;
    this.offTrack = false;
    this.driveForce = 0;
    this.brakeForceF = 0;
    this.brakeForceR = 0;
    this.aeroDrag = 0;
    this.linkedRpm = this.physics.engine.idleRpm;
    this.totalRatio = totalGearRatio(1, this.physics, this.tune);
    this.pitch = 0;
    this._lastCountdownStep = Math.ceil(countdown);
    this.events.length = 0;
    this._emit('grid', { laps: this.laps });
    this._buildTelemetry();
    return this;
  }

  setTune(tune = {}) {
    this.tune = { ...this.tune, ...tune };
    this.totalRatio = totalGearRatio(this.gear, this.physics, this.tune);
  }

  /** Skip the grid countdown and start racing immediately (tests/quick start). */
  go() {
    if (this.phase === 'grid') {
      this.countdown = 0;
      this.phase = 'racing';
      this._emit('go');
    }
    return this;
  }

  drainEvents() {
    if (!this.events.length) return [];
    const out = this.events;
    this.events = [];
    return out;
  }

  _emit(type, data = {}) {
    this.events.push({ type, ...data });
  }

  /* ------------------------------------------------------------------ */
  /* Step                                                                */
  /* ------------------------------------------------------------------ */

  /**
   * Advance the simulation by a fixed dt (seconds).
   * @param {number} dt
   * @param {object} controls { throttle, brake, steer(-1..1), clutch, shiftUp, shiftDown, kill, reset } booleans/flags; shiftUp/Down/kill/reset are edge triggers.
   */
  update(dt, controls = {}) {
    if (!(dt > 0)) return this.tlm || this._buildTelemetry();
    const p = this.physics;
    const ctl = {
      throttle: controls.throttle ? 1 : 0,
      brake: controls.brake ? 1 : 0,
      steer: clamp(Number(controls.steer) || 0, -1, 1),
      clutch: Boolean(controls.clutch),
      shiftUp: Boolean(controls.shiftUp),
      shiftDown: Boolean(controls.shiftDown),
      kill: Boolean(controls.kill),
      reset: Boolean(controls.reset),
    };

    // Edge triggers that work in any phase.
    if (ctl.kill) this._toggleIgnition();
    if (ctl.reset && this.phase === 'racing') this._respawn({ speed: 0, emit: 'reset' });

    if (this.phase === 'grid') {
      this._updateCountdown(dt, ctl);
      this._updateGridEngine(dt, ctl);
      this._updateVisualDynamics(dt, 0, 0);
      this._buildTelemetry();
      return this.tlm;
    }

    if (this.crashed) {
      this._updateCrash(dt);
      this._buildTelemetry();
      return this.tlm;
    }

    const racing = this.phase === 'racing';
    const live = racing ? ctl : { ...ctl, throttle: 0, brake: 0.35, steer: 0 };

    // Position before moving (for lap distance).
    const prevS = this.s;
    const prevX = this.x;
    const prevZ = this.z;

    // --- rider inputs / steering / lean -------------------------------
    const steerTarget = live.steer;
    this.steer += (steerTarget - this.steer) * (1 - Math.exp(-11 * dt));
    const speed = this.v;
    const steerMax = deg(p.steeringMaxDeg ?? 24);
    const steerAngleTarget = (this.steer * steerMax) / (1 + speed * 0.14);
    this.steerAngle += (steerAngleTarget - this.steerAngle) * (1 - Math.exp(-18 * dt));
    this.throttle += (live.throttle - this.throttle) * (1 - Math.exp(-16 * dt));
    this.brake += (live.brake - this.brake) * (1 - Math.exp(-14 * dt));

    const tire = p.tire;
    const offTrack = Math.abs(this.u) > this.track.halfWidth;
    this.offTrack = offTrack;
    const surfaceGrip = offTrack ? 0.6 : 1;
    const wet = clamp(this.tune.wet ?? 0, 0, 1);
    const muPeak = Math.min(tire.frontPeakGrip, tire.rearPeakGrip) * surfaceGrip * (1 - 0.2 * wet);
    const maxLean = deg(p.maxLeanDeg ?? 50);
    const gripLeanLimit = Math.atan(muPeak * 0.92);
    const leanLimit = Math.min(maxLean, gripLeanLimit);
    const speedFactor = smoothstep(0.4, 8.5, speed);
    const leanTarget = this.steer * leanLimit * speedFactor;

    const stiffness = 68;
    const damping = 2 * Math.sqrt(stiffness) * 0.96;
    this.leanVel += ((leanTarget - this.lean) * stiffness - this.leanVel * damping) * dt;
    this.lean = clamp(this.lean + this.leanVel * dt, -maxLean * 1.06, maxLean * 1.06);

    // Low-side if the rider asks for more lateral acceleration than the tyres
    // (combined with braking / drive force) can supply.
    // Rear tyre demand uses the previous step's drive force; the Magic Formula
    // already saturates drive, so this mostly matters for gravel/off-track grip.
    const usedLong = (this.brakeForceF + this.brakeForceR + Math.abs(this.driveForce) * 0.35) / Math.max(1, muPeak * p.massKg * G);
    const combined = Math.sqrt(Math.max(0.03, 1 - (usedLong * 0.9) ** 2));
    const leanUtil = Math.abs(Math.tan(this.lean));
    this.aLat = G * (this.lean > 0 ? leanUtil : -leanUtil);
    if (speed > 8 && leanUtil > muPeak * combined * 1.12) {
      this.lowSideTimer += dt;
      if (this.lowSideTimer > 0.14) {
        this._crash('low-side');
        this._buildTelemetry();
        return this.tlm;
      }
    } else {
      this.lowSideTimer = Math.max(0, this.lowSideTimer - dt * 2);
    }

    // Yaw rate: lean-driven above jogging pace, steering geometry at low speed.
    const lowYaw = (speed * Math.tan(this.steerAngle)) / (p.wheelbaseM ?? 1.516);
    const leanYaw = speed > 1 ? (G * Math.tan(this.lean)) / speed : 0;
    const blend = smoothstep(1.6, 6.0, speed);
    this.yawRate = leanYaw * blend + lowYaw * (1 - blend);
    this.heading = wrapAngle(this.heading + this.yawRate * dt);

    // --- gearbox + engine --------------------------------------------
    if (racing) {
      if (ctl.shiftUp) this._shift(1, this.throttle);
      if (ctl.shiftDown) this._shift(-1, this.throttle);
    }
    this.shiftTimer = Math.max(0, this.shiftTimer - dt);
    this.shiftCut = Math.max(0, this.shiftCut - dt);
    if (this.pendingBackfire > 0) {
      this.pendingBackfire -= dt;
      if (this.pendingBackfire <= 0) this._emit('backfire', { strength: 1 });
    }
    this.backfireCooldown = Math.max(0, this.backfireCooldown - dt);
    // Backfire fires on a raw throttle *snap* (closed while revs are high) —
    // comparing the smoothed value would never cross in a single step.
    const rawThrottle = live.throttle;
    if (this._rawThrottle > 0.5 && rawThrottle < 0.5 && this.rpm > 7500 && this.backfireCooldown <= 0 && this.engineOn) {
      this._emit('backfire', { strength: 0.7 });
      this.backfireCooldown = 0.7;
    }
    this._rawThrottle = rawThrottle;
    this.prevThrottle = this.throttle;

    // Clutch lever: 0 = engaged, 1 = disengaged. Release is progressive.
    const clutchTarget = live.clutch ? 1 : 0;
    this.clutchPos += (clutchTarget - this.clutchPos) * (1 - Math.exp(-12 * dt));
    let clutchEngage = 1 - this.clutchPos;
    if (clutchEngage > 0 && !live.clutch && speed < 4 && racing) {
      // Automatic launch assist keeps the bike from stalling in traffic.
      const assist = 0.24 + 0.35 * speed;
      clutchEngage = Math.min(clutchEngage, assist);
    }
    this.clutch = clutchEngage;
    if (this.phase === 'finished') clutchEngage = Math.min(clutchEngage, 0.25);

    const e = p.engine;
    const rearRadius = tire.rearRadiusM ?? 0.345;
    this.totalRatio = totalGearRatio(this.gear, p, this.tune);
    const linkedRpm = (speed / rearRadius) * this.totalRatio * (60 / TAU);
    this.linkedRpm = linkedRpm;

    const redline = e.redlineRpm;
    let Tc = 0;
    if (this.engineOn) {
      const limiter = this.rpm >= redline;
      this.revLimiter = limiter;
      const cutting = limiter || this.shiftCut > 0;
      let Te = engineTorqueAt(this.rpm, p) * (cutting ? 0 : this.throttle);
      const idleTorque = cutting ? 0 : Math.min(45, Math.max(0, (e.idleRpm + 100 - this.rpm) * 0.25));
      Te += idleTorque;
      const friction = 2 + 12 * (this.rpm / redline) + (this.throttle < 0.05 ? 5 : 0);
      const engineBrake =
        cutting ? 0 : (1 - this.throttle) * e.engineBrakeNm * Math.min(1, this.rpm / (redline * 0.6));
      const clutchCap = 160 * clutchEngage;
      Tc = clamp(clutchEngage * 0.19 * (this.rpm - linkedRpm), -clutchCap, clutchCap);
      if (limiter) Tc = Math.min(Tc, 0);
      if (this.shiftCut > 0) Tc *= 0.35;
      const net = Te - friction - engineBrake - Tc;
      const dRpm = (net / e.inertiaKgM2) * (60 / TAU) * dt;
      this.rpm = clamp(this.rpm + dRpm, 0, redline + 250);

      if (this.rpm < e.idleRpm * 0.45 && racing) {
        this.stallTimer += dt;
        if (this.stallTimer > 0.35) {
          this.engineOn = false;
          this.stalled = true;
          this.stallTimer = 0;
          this._emit('stall');
        }
      } else {
        this.stallTimer = 0;
      }
    } else {
      this.rpm = Math.max(0, this.rpm - (5200 * dt));
      this.revLimiter = false;
      Tc = 0;
    }

    // --- longitudinal forces -----------------------------------------
    const m = p.massKg;
    const mG = m * G;
    const frontBias = p.frontWeightBias ?? 0.54;
    const cgH = p.cgHeightM ?? 0.54;
    const L = p.wheelbaseM ?? 1.516;
    const loadTransfer = clamp((this.aLong * m * cgH) / L, -0.32 * mG, 0.32 * mG);
    const FzFront = Math.max(0.08 * mG, mG * frontBias - loadTransfer);
    const FzRear = Math.max(0.08 * mG, mG * (1 - frontBias) + loadTransfer);

    // Requested drive at the rear wheel, saturated by the Magic Formula.
    const driveRequest = (Tc * this.totalRatio * e.drivetrainEfficiency) / rearRadius;
    let driveLimited = tyreForceFromRequest(driveRequest, FzRear, tire);
    // Traction control trims peak drive a touch (tunable) and flags intervention.
    const tcTrim = 1 - 0.03 * clamp(this.tune.tc ?? 0, 0, 2);
    const peakRear = tyreForceFromRequest(1e9, FzRear, tire); // note: inverse saturates near peak
    if (driveRequest > 0 && driveRequest > Math.abs(peakRear)) {
      this.tcActive = this.tune.tc > 0;
      if (this.tcActive) driveLimited *= tcTrim;
    } else {
      this.tcActive = false;
    }
    this.driveForce = driveLimited;
    this.rearSlip = clamp((driveRequest - Math.abs(driveLimited)) / Math.max(1, Math.abs(peakRear)), 0, 1);

    // Brakes (with combined-grip derating while leaned).
    const b = p.brakes;
    const bias = clamp(this.tune.brakeBias ?? b.frontBias, 0.5, 0.95);
    let reqF = this.brake * b.frontMaxForceN * (bias / (b.frontBias || 0.78));
    let reqR = this.brake * b.rearMaxForceN * ((1 - bias) / (1 - (b.frontBias || 0.78)));
    const absAssist = p.assists?.abs ? 0.96 : 1;
    const latDerate = clamp(Math.sqrt(Math.max(0.08, 1 - (leanUtil / Math.max(0.2, muPeak * combined + 0.2)) ** 2)), 0.35, 1);
    let bf = tyreForceFromRequest(reqF * (offTrack ? 0.62 : 1), FzFront, tire) * latDerate;
    let br = tyreForceFromRequest(reqR * (offTrack ? 0.62 : 1), FzRear, tire) * latDerate;
    const absPeakF = Math.abs(tyreForceFromRequest(1e9, FzFront, tire)) * absAssist;
    const absPeakR = Math.abs(tyreForceFromRequest(1e9, FzRear, tire)) * absAssist;
    this.absActive = false;
    if (Math.abs(bf) > absPeakF) {
      bf = Math.sign(bf) * absPeakF;
      this.absActive = true;
    }
    if (Math.abs(br) > absPeakR) {
      br = Math.sign(br) * absPeakR;
      this.absActive = this.absActive || reqR > 0;
    }
    // Brake force is always opposite motion.
    bf = Math.max(0, bf);
    br = Math.max(0, br);
    this.brakeForceF = bf;
    this.brakeForceR = br;
    this.frontSlip = clamp((reqF - bf) / Math.max(1, absPeakF), 0, 1);

    // Aero drag / rolling resistance / slope.
    const tuck = this.throttle > 0.85 && speed > 28 ? 1 : 0;
    const CdA = lerp(p.aero.dragAreaCdA, p.aero.tuckCdA ?? p.aero.dragAreaCdA, tuck);
    const drag = 0.5 * RHO * CdA * speed * speed;
    this.aeroDrag = drag;
    const roll = speed > 0.1 ? p.aero.rollingResistance * mG : 0;
    const slope = this.slope || 0;
    const gravity = -mG * slope;
    const gravelDrag = offTrack ? 0.55 * m * speed : 0;

    // Prevent brakes from pushing the bike backwards.
    const opposing = bf + br + drag + roll + gravelDrag - gravity;
    let netLong = driveLimited - opposing;
    if (speed <= 0.05 && netLong < 0) {
      netLong = 0;
      this.brakeForceF = 0;
      this.brakeForceR = 0;
    }
    let aLong = netLong / m;
    if (speed <= 0.05 && aLong < 0) aLong = 0;
    this.aLong += (aLong - this.aLong) * (1 - Math.exp(-10 * dt));
    this.v = Math.max(0, speed + aLong * dt);

    // Slope of current position for next force step.
    const curFrame = this.track.frameAt(this.s, this._frame);
    this.slope = curFrame.slope;

    // --- integrate position on the circuit ----------------------------
    const fx = Math.sin(this.heading);
    const fz = -Math.cos(this.heading);
    this.wheelSpinF += (this.v / (tire.frontRadiusM ?? 0.316)) * dt;
    this.wheelSpinR += (this.v / rearRadius) * dt;
    if (this.v < 0.02 && this.steer === 0 && !ctl.throttle) this.v = 0;
    this.x += fx * this.v * dt;
    this.z += fz * this.v * dt;

    // Project back onto the centreline (carry hints for speed + wrap safety).
    const proj = this.track.project(this.x, this.z, this.s, this._proj);
    this.s = proj.s;
    this.u = proj.u;
    this.y = proj.surfaceY;
    const moved = Math.hypot(this.x - prevX, this.z - prevZ);
    let ds = this.track.deltaS(prevS, this.s);
    if (Math.abs(ds) > moved * 2.5 + 0.25) ds = 0; // projection wrap / ambiguity guard
    this._lastDs = ds;

    // Track limits: barrier crash.
    const barrier = this.track.halfWidth + 0.75 + 3.2;
    if (Math.abs(this.u) > barrier) {
      this._crash('barrier');
      this._buildTelemetry();
      return this.tlm;
    }

    // --- suspension, thermal, timing ---------------------------------
    this._updateSuspension(dt);
    this._updateThermal(dt, speed);
    if (racing) this._updateLapTiming(ds, dt);

    this._buildTelemetry();
    return this.tlm;
  }

  /* ------------------------------------------------------------------ */
  /* Grid countdown + engine revving                                     */
  /* ------------------------------------------------------------------ */

  _updateCountdown(dt, ctl) {
    this.countdown = Math.max(0, this.countdown - dt);
    const step = Math.ceil(this.countdown);
    if (step !== this._lastCountdownStep && step > 0) {
      this._lastCountdownStep = step;
      this._emit('countdown', { value: step });
    }
    if (this.countdown <= 0) {
      this.phase = 'racing';
      this._lastCountdownStep = 0;
      this._emit('go');
    }
    // Keep engine alive during the grid.
    this.throttle += ((ctl.throttle ? 1 : 0) - this.throttle) * (1 - Math.exp(-16 * dt));
  }

  _updateGridEngine(dt, ctl) {
    const e = this.physics.engine;
    const redline = e.redlineRpm;
    if (!this.engineOn) {
      this.rpm = Math.max(0, this.rpm - 5200 * dt);
    } else {
      const limiter = this.rpm >= redline;
      this.revLimiter = limiter;
      let Te = limiter ? 0 : engineTorqueAt(this.rpm, this.physics) * this.throttle;
      Te += limiter ? 0 : Math.min(45, Math.max(0, (e.idleRpm + 100 - this.rpm) * 0.25));
      const friction = 2 + 12 * (this.rpm / redline) + (this.throttle < 0.05 ? 5 : 0);
      const dRpm = ((Te - friction) / e.inertiaKgM2) * (60 / TAU) * dt;
      this.rpm = clamp(this.rpm + dRpm, 0, redline + 250);
    }
    this.v = 0;
    this.aLong = 0;
    this.aLat = 0;
    this.driveForce = 0;
    this.brakeForceF = 0;
    this.brakeForceR = 0;
    this.clutch = 0;
    this.rearSlip = 0;
    this.linkedRpm = 0;
    this.gear = Math.max(1, this.gear);
    this.lowSideTimer = 0;
  }

  /* ------------------------------------------------------------------ */
  /* Shifting                                                            */
  /* ------------------------------------------------------------------ */

  _shift(dir, throttle = 0) {
    if (this.phase !== 'racing' || this.crashed) return false;
    if (this.shiftTimer > 0) {
      this._emit('shiftDenied', { reason: 'busy' });
      return false;
    }
    const target = this.gear + dir;
    const count = this.physics.engine.gearRatios.length;
    if (target < 1 || target > count) {
      this._emit('shiftDenied', { reason: target < 1 ? 'first' : 'top' });
      return false;
    }
    const newRatio = totalGearRatio(target, this.physics, this.tune);
    const linkedNew = (this.v / (this.physics.tire.rearRadiusM ?? 0.345)) * newRatio * (60 / TAU);
    const redline = this.physics.engine.redlineRpm;
    if (dir < 0 && linkedNew > redline + 150) {
      this._emit('shiftDenied', { reason: 'overrev' });
      return false;
    }
    const clutchIn = this.clutchPos > 0.55 || !this.engineOn;
    if (!clutchIn) {
      // Quick-shifter: ignition cut on upshift, auto-blip on downshift.
      this.shiftCut = this.physics.engine.shiftCutS;
      if (dir < 0) {
        const e = this.physics.engine;
        const t = this.physics.transmission;
        if (Math.abs(linkedNew - this.rpm) <= e.revMatchWindowRpm || t?.autoBlip !== false) {
          this.rpm = Math.max(this.rpm, linkedNew + 60);
        }
      } else if (throttle > 0.4) {
        this.pendingBackfire = this.physics.engine.shiftCutS + 0.01;
      }
    }
    this.gear = target;
    this.shiftTimer = 0.11;
    this._emit('shift', { direction: dir, gear: target, up: dir > 0, quick: !clutchIn });
    return true;
  }

  _toggleIgnition() {
    if (this.phase === 'finished') return;
    if (this.crashed) return;
    if (this.engineOn) {
      this.engineOn = false;
      this._emit('ignition', { on: false });
      return;
    }
    const e = this.physics.engine;
    this.engineOn = true;
    this.stalled = false;
    this.stallTimer = 0;
    this.rpm = Math.max(this.rpm, e.idleRpm * 0.7);
    this._emit('ignition', { on: true });
  }

  /* ------------------------------------------------------------------ */
  /* Crash / respawn                                                     */
  /* ------------------------------------------------------------------ */

  _crash(reason) {
    if (this.crashed) return;
    this.crashed = true;
    this.crashTime = 0;
    this.crashReason = reason;
    this.crashDir = this.steer !== 0 ? Math.sign(this.steer) : this.lean >= 0 ? 1 : -1;
    this.leanVel = 0;
    this.tcActive = false;
    this.absActive = false;
    this._emit('crash', { reason, speedKmh: this.v * 3.6 });
  }

  _updateCrash(dt) {
    this.crashTime += dt;
    this.v *= Math.exp(-2.6 * dt);
    if (this.v < 0.4) this.v = 0;
    this.throttle = 0;
    this.brake = 0;
    this.steer *= Math.exp(-4 * dt);
    this.steerAngle *= Math.exp(-4 * dt);
    this.aLong = -this.v * 1.2;
    this.driveForce = 0;
    this.brakeForceF = 0;
    this.brakeForceR = 0;
    this.yawRate *= Math.exp(-2 * dt);
    const targetLean = this.crashDir * deg(72);
    this.lean += (targetLean - this.lean) * (1 - Math.exp(-7 * dt));
    this.heading = wrapAngle(this.heading + this.yawRate * dt);
    const fx = Math.sin(this.heading);
    const fz = -Math.cos(this.heading);
    this.x += fx * this.v * dt;
    this.z += fz * this.v * dt;
    if (this.phase === 'racing') {
      this.raceTime += dt;
      this.lapTime += dt;
    }
    this._updateSuspension(dt);
    this.rpm += ((this.physics.engine.idleRpm * 0.9) - this.rpm) * (1 - Math.exp(-4 * dt));
    this.rearSlip = 0.4;
    if (this.crashTime > 2.1) {
      const continueRace = this.phase === 'racing';
      this._respawn({ speed: continueRace ? 10 : 0, emit: 'respawn' });
    }
  }

  _respawn({ speed = 0, emit = 'respawn' } = {}) {
    const f = this.track.frameAt(this.s, this._frame);
    this.x = f.x;
    this.z = f.z;
    this.y = f.y;
    this.u = 0;
    this.s = this.track.wrapS(this.s);
    this.heading = f.yaw;
    this.slope = f.slope;
    this.v = speed;
    this.lean = 0;
    this.leanVel = 0;
    this.yawRate = 0;
    this.steer = 0;
    this.steerAngle = 0;
    this.lowSideTimer = 0;
    this.crashed = false;
    this.crashTime = 0;
    this.crashReason = '';
    this.offTrack = false;
    this.aLong = 0;
    this.rearSlip = 0;
    this.frontSlip = 0;
    this.driveForce = 0;
    this.brakeForceF = 0;
    this.brakeForceR = 0;
    this.gear = 1;
    this.shiftCut = 0;
    this.shiftTimer = 0;
    this.clutchPos = 0;
    if (this.engineOn) {
      const linked = (speed / (this.physics.tire.rearRadiusM ?? 0.345)) * totalGearRatio(this.gear, this.physics, this.tune) * (60 / TAU);
      this.rpm = Math.max(this.physics.engine.idleRpm, linked);
    }
    this._emit(emit, { s: this.s });
  }

  /* ------------------------------------------------------------------ */
  /* Suspension + thermal                                                */
  /* ------------------------------------------------------------------ */

  _updateVisualDynamics(dt, aLong, aLat) {
    this._updateSuspension(dt);
    this._updateThermal(dt, this.v);
    this.pitch = 0;
    this.yawRate = 0;
    void aLong;
    void aLat;
  }

  _updateSuspension(dt) {
    const p = this.physics;
    const brakeLoad = clamp(this.brakeForceF / Math.max(1, p.massKg * G), 0, 1.4);
    const accelLoad = clamp(this.aLong / G, -1.4, 1.4);
    const bump = this.offTrack ? 0.012 * Math.sin(this.s * 1.7) : 0;
    const forkTarget = clamp(0.03 + brakeLoad * 0.07 + Math.max(0, -accelLoad) * 0.02 + bump, 0, p.frontTravelM ?? 0.12);
    const rearTarget = clamp(0.025 + Math.max(0, accelLoad) * 0.055 + brakeLoad * 0.02 - bump, 0, p.rearTravelM ?? 0.13);
    const fw = 2 * Math.sqrt(190) * 0.72;
    const rw = 2 * Math.sqrt(170) * 0.7;
    this.forkVel += ((forkTarget - this.forkTravel) * 190 - this.forkVel * fw) * dt;
    this.forkTravel = clamp(this.forkTravel + this.forkVel * dt, 0, (p.frontTravelM ?? 0.12) * 1.05);
    this.rearVel += ((rearTarget - this.rearTravel) * 170 - this.rearVel * rw) * dt;
    this.rearTravel = clamp(this.rearTravel + this.rearVel * dt, 0, (p.rearTravelM ?? 0.13) * 1.05);
    const slopePitch = Math.atan(this.slope || 0);
    this.pitch = slopePitch + clamp(accelLoad * 0.03 - brakeLoad * 0.035, -0.08, 0.06);
  }

  _updateThermal(dt, speed) {
    const b = this.physics.brakes;
    // Rotor heat from braking power; cools with airflow.
    this.discTempF += (this.brakeForceF * speed * b.discHeatRate * 3.2 - this.discTempF * b.discCoolRate * (0.45 + speed * 0.02)) * dt;
    this.discTempR += (this.brakeForceR * speed * b.discHeatRate * 3.2 - this.discTempR * b.discCoolRate * (0.5 + speed * 0.02)) * dt;
    this.discTempF = clamp(this.discTempF, 0, 1.35);
    this.discTempR = clamp(this.discTempR, 0, 1.35);
    const load = this.engineOn ? 0.2 + 0.65 * (this.rpm / this.physics.engine.redlineRpm) * (0.4 + 0.6 * this.throttle) : 0;
    this.engineTemp += (clamp(load, 0, 0.95) - this.engineTemp) * (1 - Math.exp(-0.35 * dt));
    this.engineTemp = clamp(this.engineTemp + (this.engineOn ? 0.0015 * dt : -0.01 * dt), 0.05, 1.15);
  }

  /* ------------------------------------------------------------------ */
  /* Lap / sector timing                                                 */
  /* ------------------------------------------------------------------ */

  _updateLapTiming(ds, dt) {
    this.raceTime += dt;
    this.lapTime += dt;
    this.lapDist += ds;
    const L = this.track.length;
    const completed = Math.max(0, Math.floor(this.lapDist / L));

    // Sector splits inside the current lap (lap-relative clock).
    const lapPos = this.lapDist - completed * L;
    const newSector = clamp(Math.floor(lapPos / (L / 3)), 0, 2);
    while (newSector > this.sector) this._closeSector();

    while (this.completedLaps < completed && this.lapTimes.length < this.laps) {
      this._closeSector(); // close the final sector of the lap
      this.completedLaps++;
      const lapT = this.lapTime;
      this.lastLap = lapT;
      this.lapTimes.push(lapT);
      this.lapHistory.push({ lap: this.completedLaps, time: lapT });
      const isBest = this.bestLap === null || lapT < this.bestLap;
      if (isBest) this.bestLap = lapT;
      this._emit('lap', { lap: this.completedLaps, time: lapT, best: isBest, sectors: this.sectorTimes.slice() });
      this.lapTime = 0;
      this.lap = Math.min(this.laps, this.completedLaps + 1);
      this.sector = 0;
      this.sectorTimes = [];
      this.sectorStartTime = 0;
      if (this.completedLaps >= this.laps) {
        this.phase = 'finished';
        this._emit('finish', {
          totalTime: this.raceTime,
          bestLap: this.bestLap,
          lapTimes: this.lapTimes.slice(),
        });
        break;
      }
    }
  }

  /** Records the split for the sector the bike just left. */
  _closeSector() {
    const sectorTime = Math.max(0, this.lapTime - this.sectorStartTime);
    this.sectorTimes.push(sectorTime);
    const idx = Math.min(2, this.sector);
    const prevBest = this.bestSectors[idx];
    const isBest = prevBest === null || sectorTime < prevBest;
    if (isBest) this.bestSectors[idx] = sectorTime;
    this.lastSectorTimes[idx] = sectorTime;
    this._emit('sector', { sector: idx, time: sectorTime, best: isBest });
    this.sectorStartTime = this.lapTime;
    this.sector++;
  }

  /* ------------------------------------------------------------------ */
  /* Telemetry                                                           */
  /* ------------------------------------------------------------------ */

  _buildTelemetry() {
    const p = this.physics;
    const rpm = this.rpm;
    const t = {
      phase: this.phase,
      countdown: this.countdown,
      x: this.x,
      y: this.y,
      z: this.z,
      s: this.s,
      u: this.u,
      heading: this.heading,
      pitch: this.pitch,
      lean: this.lean,
      leanDeg: (this.lean * 180) / Math.PI,
      steerAngle: this.steerAngle,
      steer: this.steer,
      speed: this.v,
      speedKmh: this.v * 3.6,
      gear: this.gear,
      rpm,
      rpmNorm: clamp(rpm / p.engine.redlineRpm, 0, 1.15),
      idleRpm: p.engine.idleRpm,
      redlineRpm: p.engine.redlineRpm,
      shiftUpRpm: p.engine.shiftUpRpm,
      shiftDownRpm: p.engine.shiftDownRpm,
      throttle: this.throttle,
      brake: this.brake,
      clutch: this.clutch,
      clutchPos: this.clutchPos,
      engineOn: this.engineOn,
      stalled: this.stalled,
      shifting: this.shiftTimer > 0 || this.shiftCut > 0,
      revLimiter: this.revLimiter,
      tcActive: this.tcActive,
      absActive: this.absActive,
      rearSlip: this.rearSlip,
      frontSlip: this.frontSlip,
      offTrack: this.offTrack,
      crashed: this.crashed,
      crashReason: this.crashReason,
      aLong: this.aLong,
      aLat: this.aLat,
      driveForce: this.driveForce,
      brakeForceF: this.brakeForceF,
      brakeForceR: this.brakeForceR,
      aeroDrag: this.aeroDrag,
      forkTravel: this.forkTravel,
      rearTravel: this.rearTravel,
      discTempF: this.discTempF,
      discTempR: this.discTempR,
      engineTemp: this.engineTemp,
      wheelSpinF: this.wheelSpinF,
      wheelSpinR: this.wheelSpinR,
      yawRate: this.yawRate,
      slope: this.slope,
      offTrack: this.offTrack,
      lap: this.lap,
      laps: this.laps,
      completedLaps: this.completedLaps,
      lapDist: this.lapDist,
      lapTime: this.lapTime,
      lastLap: this.lastLap,
      bestLap: this.bestLap,
      lapTimes: this.lapTimes.slice(),
      raceTime: this.raceTime,
      sector: Math.min(2, this.sector),
      sectorTimes: this.sectorTimes.slice(),
      bestSectors: this.bestSectors.slice(),
      lastSectorTimes: this.lastSectorTimes.slice(),
      totalRatio: this.totalRatio,
      linkedRpm: this.linkedRpm,
      massKg: p.massKg,
      trackLength: this.track.length,
      uNorm: this.track.halfWidth ? clamp(this.u / this.track.halfWidth, -1.5, 1.5) : clamp(this.u / 6.6, -1.5, 1.5),
      weather: this.tune.wet ? clamp(this.tune.wet, 0, 1) : 0,
    };
    this.tlm = t;
    return t;
  }

  get telemetry() {
    return this.tlm || this._buildTelemetry();
  }
}

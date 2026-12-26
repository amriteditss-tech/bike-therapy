import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JerezTrack } from '../js/track.js';
import {
  MotoSim,
  engineTorqueAt,
  pacejka,
  tyreForceFromRequest,
  totalGearRatio,
  TORQUE_CURVE,
} from '../js/moto.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const track = new JerezTrack(JSON.parse(readFileSync(join(ROOT, 'assets', 'data', 'jerez.json'), 'utf8')));
const manifest = JSON.parse(readFileSync(join(ROOT, 'vehicles.json'), 'utf8'));
const spec = manifest.bikes[0];
const P = spec.physics;

function newSim(opts = {}) {
  return new MotoSim(track, spec, {
    laps: opts.laps ?? 3,
    countdown: opts.countdown ?? 0.05,
    tune: opts.tune,
  });
}

/** Rider that shifts like a human: up near the redline, down when it bogs. */
const shifter = (sim) => ({
  throttle: true,
  shiftUp: sim.rpm > P.engine.shiftUpRpm && sim.gear < 6,
  shiftDown: sim.rpm < P.engine.shiftDownRpm && sim.gear > 1,
});

const wrap = (a) => ((((a + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
const MU = 1.15;
const G = 9.81;
const leanLimit = Math.atan(MU * 0.92);

/** Pure-pursuit bot that actually steers around the circuit. */
const bot = (sim) => {
  const v = sim.v;
  const Ld = Math.min(45, Math.max(8, v * 1.1));
  const tp = track.posAt(sim.s + Ld, -sim.u * 0.35);
  const headingErr = wrap(Math.atan2(tp.x - sim.x, -(tp.z - sim.z)) - sim.heading);
  const dist = Math.hypot(tp.x - sim.x, tp.z - sim.z);
  const kCmd = (2 * Math.sin(headingErr)) / Math.max(1e-3, dist);
  const kFeed = track.curvatureAt(sim.s + Ld * 0.6);
  let steer = v > 2 ? ((kCmd + kFeed * 0.5) * v * v) / (G * leanLimit) : headingErr * 2;
  steer = Math.max(-1, Math.min(1, steer));
  let kMax = 0;
  for (let d = 0; d <= Math.max(60, v * 2.2); d += 8) kMax = Math.max(kMax, Math.abs(track.curvatureAt(sim.s + d)));
  const targetV = Math.min(Math.sqrt((MU * G * 0.92) / Math.max(1e-4, kMax)), 86);
  return {
    steer,
    throttle: v < targetV * 0.95 ? 0.95 : 0,
    brake: v > targetV * 1.03 ? 1 : 0,
    shiftUp: sim.rpm > 13400 && sim.gear < 6,
    shiftDown: sim.rpm < 5600 && sim.gear > 1,
  };
};

const botWith = (overrides) => (sim) => ({ ...bot(sim), ...overrides });

function run(sim, seconds, ctl = {}, dt = 1 / 120) {
  const events = [];
  const steps = Math.round(seconds / dt);
  for (let i = 0; i < steps; i++) {
    const c = typeof ctl === 'function' ? ctl(sim) : ctl;
    sim.update(dt, c);
    events.push(...sim.drainEvents());
  }
  return events;
}

/* ------------------------------------------------------------------ */
/* Engine + gearbox helpers                                            */
/* ------------------------------------------------------------------ */

test('torque curve peaks near the spec rpm and tapers at the redline', () => {
  const peak = P.engine.peakTorqueRpm;
  assert.equal(engineTorqueAt(peak, P), P.engine.peakTorqueNm);
  assert.ok(engineTorqueAt(peak + 2500, P) < engineTorqueAt(peak, P));
  assert.ok(engineTorqueAt(2000, P) < engineTorqueAt(peak, P));
  assert.equal(TORQUE_CURVE[0][0], 0);
});

test('pacejka magic formula saturates at the tyre peak', () => {
  const tire = P.tire;
  const peakSlip = (tire.slipPeakDeg * Math.PI) / 180;
  const fMax = pacejka(peakSlip, tire);
  assert.ok(fMax > 1.15 && fMax < 1.3, `peak ${fMax}`);
  assert.ok(Math.abs(pacejka(peakSlip * 3, tire)) < fMax + 0.02, 'beyond peak it does not keep growing');
  assert.ok(pacejka(-peakSlip, tire) < -1.15, 'sign follows slip');
  const fz = 900;
  const sat = tyreForceFromRequest(1e9, fz, tire);
  assert.ok(Math.abs(sat) > 0.95 * fMax * fz && Math.abs(sat) <= fMax * fz + 1, `sat ${sat}`);
  assert.equal(tyreForceFromRequest(0, fz, tire), 0);
  assert.ok(tyreForceFromRequest(200, fz, tire) > 0);
});

test('gear ratios fall from 1st to 6th and the final drive compounds', () => {
  const r1 = totalGearRatio(1, P);
  const r6 = totalGearRatio(6, P);
  assert.ok(r1 > r6);
  assert.ok(r6 > 2);
  assert.equal(totalGearRatio(0, P), 0);
  assert.ok(totalGearRatio(1, P, { gearBias: 0.07 }) < r1, 'taller top-speed gearing');
});

/* ------------------------------------------------------------------ */
/* Grid phase                                                          */
/* ------------------------------------------------------------------ */

test('grid phase: countdown, revving, no movement until lights out', () => {
  const sim = newSim({ countdown: 3.2 });
  assert.equal(sim.phase, 'grid');
  let movedWhileGrid = false;
  const events = [];
  for (let i = 0; i < Math.round(3.3 * 120); i++) {
    sim.update(1 / 120, { throttle: true });
    if (sim.phase === 'grid' && sim.v > 0.001) movedWhileGrid = true;
    events.push(...sim.drainEvents());
  }
  assert.equal(movedWhileGrid, false, 'no creeping before lights out');
  assert.equal(sim.phase, 'racing');
  assert.ok(events.some((e) => e.type === 'go'));
  assert.ok(sim.rpm > P.engine.idleRpm, 'revving on the grid raises rpm');
});

test('kill switch cuts the engine and it can be restarted', () => {
  const sim = newSim();
  sim.go();
  run(sim, 0.3, { throttle: true });
  assert.ok(sim.engineOn);
  const vAtKill = sim.v;
  sim.update(1 / 120, { kill: true });
  sim.drainEvents();
  assert.equal(sim.engineOn, false);
  run(sim, 0.6, { throttle: true });
  assert.ok(sim.v <= vAtKill + 0.02, `dead engine cannot accelerate (${sim.v} vs ${vAtKill})`);
  sim.update(1 / 120, { kill: true });
  const events = sim.drainEvents();
  assert.equal(sim.engineOn, true);
  assert.ok(events.some((e) => e.type === 'ignition' && e.on === true));
});

/* ------------------------------------------------------------------ */
/* Launch + drive                                                      */
/* ------------------------------------------------------------------ */

test('full-throttle launch accelerates hard towards turn 1', () => {
  const sim = newSim();
  sim.go();
  let maxKmh = 0;
  for (let i = 0; i < Math.round(10 * 120); i++) {
    sim.update(1 / 120, bot(sim));
    maxKmh = Math.max(maxKmh, sim.telemetry.speedKmh);
  }
  // From a standstill there are only ~260 m of straight before braking.
  assert.ok(maxKmh > 130, `peak ${maxKmh.toFixed(0)} km/h`);
  assert.ok(sim.rpm < P.engine.redlineRpm + 260, 'limiter keeps rpm bounded');
});

test('rev limiter caps free-revving and flags telemetry', () => {
  const sim = newSim();
  sim.go();
  sim.rpm = P.engine.redlineRpm;
  let flagged = false;
  for (let i = 0; i < 60; i++) {
    const tlm = sim.update(1 / 120, { throttle: true, clutch: true });
    if (tlm.revLimiter) flagged = true;
  }
  assert.ok(flagged, 'limiter reported in telemetry');
  assert.ok(sim.rpm <= P.engine.redlineRpm + 260);
  assert.ok(sim.v < 1, 'clutch in = no drive');
});

test('holding the clutch stops the launch; releasing it drives', () => {
  const held = newSim();
  held.go();
  run(held, 2.5, { throttle: true, clutch: true });
  assert.ok(held.v < 3, `creeps only through the friction zone: ${held.v.toFixed(2)}`);
  assert.ok(held.rpm > 6000, `free revs: ${held.rpm.toFixed(0)}`);
  assert.ok(held.clutch < 0.3, 'telemetry shows a disengaged clutch');

  const driven = newSim();
  driven.go();
  run(driven, 2.5, { throttle: true });
  assert.ok(driven.v > 10, `launched: ${(driven.v * 3.6).toFixed(0)} km/h`);
});

test('downshifts blip, refuse over-rev and respect gear bounds', () => {
  const sim = newSim();
  sim.go();
  // Place the bike at main-straight speed in 2nd gear.
  sim.s = 60;
  sim.gear = 2;
  sim.v = 50;
  sim.rpm = P.engine.idleRpm;

  // Downshifting to 1st at 50 m/s would over-rev: refused.
  sim.update(1 / 120, { shiftDown: true });
  assert.ok(sim.drainEvents().some((e) => e.type === 'shiftDenied' && e.reason === 'overrev'));
  assert.equal(sim.gear, 2);

  // Slow enough and it goes through with an auto-blip.
  sim.v = 30;
  const linkedNew = (30 / P.tire.rearRadiusM) * totalGearRatio(1, P) * (60 / (Math.PI * 2));
  sim.update(1 / 120, { shiftDown: true });
  const events = sim.drainEvents();
  const shift = events.find((e) => e.type === 'shift');
  assert.ok(shift && !shift.up, 'downshift executed');
  assert.equal(sim.gear, 1);
  assert.ok(Math.abs(sim.rpm - linkedNew) < 150, `auto-blip matched road speed: ${sim.rpm.toFixed(0)} vs ${linkedNew.toFixed(0)}`);

  // Bounds: no gear below 1 or above 6.
  sim.gear = 1;
  sim.update(1 / 120, { shiftDown: true });
  assert.ok(sim.drainEvents().some((e) => e.type === 'shiftDenied'));
  sim.gear = 6;
  sim.v = 5;
  sim.update(1 / 120, { shiftUp: true });
  assert.ok(sim.drainEvents().some((e) => e.type === 'shiftDenied'));
  assert.equal(sim.gear, 6);
});

/* ------------------------------------------------------------------ */
/* Braking + track limits                                              */
/* ------------------------------------------------------------------ */

test('brakes pull hard upright and heat the discs', () => {
  const sim = newSim();
  sim.go();
  run(sim, 8.5, bot);
  const v0 = sim.v;
  assert.ok(v0 > 25, `entered the braking test at ${(v0 * 3.6).toFixed(0)} km/h`);
  let maxDecel = 0;
  const braking = botWith({ throttle: 0, brake: 1, shiftDown: false, shiftUp: false });
  for (let i = 0; i < Math.round(2 * 120); i++) {
    const prev = sim.v;
    sim.update(1 / 120, braking(sim));
    maxDecel = Math.max(maxDecel, (prev - sim.v) / (1 / 120));
  }
  assert.ok(maxDecel > 7.5 && maxDecel < 14, `peak decel ${maxDecel.toFixed(1)} m/s²`);
  assert.ok(sim.discTempF > 0.02, `rotor temp ${sim.discTempF}`);
  assert.ok(sim.v < v0 * 0.7, 'lost real speed');
});

test('riding wide without steering hits the barrier and respawns on the line', () => {
  const sim = newSim();
  sim.go();
  const events = run(sim, 18, shifter);
  const crash = events.find((e) => e.type === 'crash');
  assert.ok(crash, 'barrier crash happens');
  const after = run(sim, 2.6, { throttle: false });
  assert.ok(after.some((e) => e.type === 'respawn'));
  assert.equal(sim.crashed, false);
  assert.ok(Math.abs(sim.u) < 0.6, `respawned on the centreline (u=${sim.u.toFixed(2)})`);
});

test('off the asphalt the bike flags reduced grip', () => {
  const sim = newSim();
  sim.go();
  const p = track.posAt(120, track.halfWidth + 1.5, {});
  sim.s = 120;
  sim.x = p.x;
  sim.z = p.z;
  sim.u = track.halfWidth + 1.5;
  sim.v = 18;
  run(sim, 0.3, { throttle: 0.5, steer: 0 });
  assert.ok(sim.offTrack, `u = ${sim.u.toFixed(2)}`);
  assert.equal(sim.telemetry.offTrack, true);
});

test('manual reset puts the bike back on the racing line', () => {
  const sim = newSim();
  sim.go();
  sim.u = 4;
  run(sim, 0.5, { throttle: true });
  sim.update(1 / 120, { reset: true });
  const events = sim.drainEvents();
  assert.ok(events.some((e) => e.type === 'reset'));
  assert.ok(Math.abs(sim.u) < 0.01, `u after reset: ${sim.u}`);
});

/* ------------------------------------------------------------------ */
/* Lap + sector timing                                                 */
/* ------------------------------------------------------------------ */

test('sector splits fire with real times and sum to the lap', () => {
  const sim = newSim({ laps: 2 });
  sim.go();
  run(sim, 2, bot);
  sim.lapDist = track.length / 3 - 3;
  const events = run(sim, 1.5, bot);
  const s0 = events.find((e) => e.type === 'sector');
  assert.ok(s0, 'sector split fired');
  assert.ok(s0.time > 1.5, `sector time ${s0.time}`);
  sim.lapDist = track.length - 3;
  const events2 = run(sim, 2.5, bot);
  const lapEvent = events2.find((e) => e.type === 'lap');
  assert.ok(lapEvent, 'lap completed');
  assert.equal(sim.completedLaps, 1);
  assert.ok(sim.lapTimes[0] > 3, `lap time ${sim.lapTimes[0]}`);
  const sectors = [...events, ...events2].filter((e) => e.type === 'sector');
  const sum = sectors.reduce((a, e) => a + e.time, 0);
  assert.ok(Math.abs(sum - lapEvent.time) < 0.02, `sectors ${sum} vs lap ${lapEvent.time}`);
});

test('race finishes after the configured lap count', () => {
  const sim = newSim({ laps: 1 });
  sim.go();
  run(sim, 1, bot);
  sim.lapDist = track.length - 3;
  const events = run(sim, 2.5, bot);
  const finish = events.find((e) => e.type === 'finish');
  assert.ok(finish, 'finish event');
  assert.ok(finish.totalTime > 1, `total ${finish.totalTime}`);
  assert.equal(sim.phase, 'finished');
  run(sim, 1, { brake: true });
  assert.equal(sim.phase, 'finished');
});

test('a smooth rider laps Jerez flat out without crashing', () => {
  const sim = newSim({ laps: 1 });
  sim.go();
  let maxKmh = 0;
  let maxGear = 1;
  for (let i = 0; i < Math.round(220 * 120); i++) {
    sim.update(1 / 120, bot(sim));
    maxKmh = Math.max(maxKmh, sim.telemetry.speedKmh);
    maxGear = Math.max(maxGear, sim.gear);
    if (sim.phase === 'finished') break;
  }
  assert.equal(sim.phase, 'finished', 'lap completed');
  assert.ok(sim.lapTimes[0] > 90 && sim.lapTimes[0] < 220, `lap time ${sim.lapTimes[0].toFixed(1)}s`);
  assert.ok(maxKmh > 200, `top speed ${maxKmh.toFixed(0)} km/h`);
  assert.ok(maxGear >= 3, `top gear used ${maxGear}`);
});

test('throttle snap at high rpm triggers backfire pops', () => {
  const sim = newSim();
  sim.go();
  run(sim, 5.5, bot);
  assert.ok(sim.rpm > 7500, `rpm ${sim.rpm}`);
  const events = run(sim, 0.6, botWith({ throttle: 0, brake: 0 }));
  assert.ok(events.some((e) => e.type === 'backfire'), 'overrun pops scheduled');
});

/* ------------------------------------------------------------------ */
/* Telemetry contract                                                  */
/* ------------------------------------------------------------------ */

test('telemetry exposes the full cockpit data model', () => {
  const sim = newSim();
  sim.go();
  run(sim, 1, { throttle: true });
  const t = sim.telemetry;
  const keys = [
    'phase', 'x', 'y', 'z', 's', 'u', 'heading', 'lean', 'leanDeg', 'speed', 'speedKmh',
    'gear', 'rpm', 'rpmNorm', 'throttle', 'brake', 'clutch', 'engineOn', 'crashed',
    'forkTravel', 'rearTravel', 'discTempF', 'discTempR', 'engineTemp', 'wheelSpinF',
    'wheelSpinR', 'lap', 'laps', 'lapTime', 'lastLap', 'bestLap', 'sector', 'raceTime',
    'tcActive', 'absActive', 'revLimiter', 'offTrack', 'rearSlip', 'frontSlip', 'totalRatio',
  ];
  for (const k of keys) assert.ok(k in t, `telemetry missing ${k}`);
  assert.ok(t.speedKmh >= 0);
  assert.ok(t.gear >= 1 && t.gear <= 6);
  assert.equal(t.laps, 3);
});

test('wet setup reduces available lean', () => {
  const dry = newSim({ tune: { tc: 0 } });
  const wet = newSim({ tune: { tc: 0, wet: 1 } });
  dry.go();
  wet.go();
  dry.v = 30;
  wet.v = 30;
  run(dry, 0.5, { steer: 1 });
  run(wet, 0.5, { steer: 1 });
  assert.ok(Math.abs(wet.lean) <= Math.abs(dry.lean) + 1e-9, 'wet bike leans no more than dry');
  assert.ok(wet.lowSideTimer >= dry.lowSideTimer - 1e-9, 'wet bike slides at least as early');
});

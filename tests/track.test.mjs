import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  JerezTrack,
  JEREZ,
  formatLapTime,
  clamp,
  smoothstep,
  wrapAngle,
  angleDelta,
  mod,
  damp,
} from '../js/track.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const data = JSON.parse(readFileSync(join(ROOT, 'assets', 'data', 'jerez.json'), 'utf8'));
const track = new JerezTrack(data);

test('jerez centerline loads with the documented geometry', () => {
  assert.equal(track.id, 'jerez');
  assert.equal(track.count, 2214);
  // Closed loop: the measured length lands within a few metres of 4428 m.
  assert.ok(Math.abs(track.length - 4428) < 6, `length ${track.length}`);
  // Width matches the extracted road (half ~6.6 m).
  assert.ok(Math.abs(track.halfWidth - 6.6) < 0.05, `halfWidth ${track.halfWidth}`);
  // Elevation range of the scaled circuit.
  assert.ok(track.minY > 5 && track.maxY < 24, `y range ${track.minY}..${track.maxY}`);
});

test('s = 0 sits on the start/finish straight heading into turn 1', () => {
  const f = track.frameAt(0);
  assert.ok(Math.abs(f.x - data.grid[0]) < 8, 'starts near the painted grid');
  assert.ok(Math.abs(f.yaw - track.frameAt(4).yaw) < 0.05, 'straight heading at s=0');
  assert.ok(Math.abs(f.curvature) < 0.002, 'grid is on a straight');
  // Turn 1 curves to the right in the riding direction.
  assert.ok(track.curvatureAt(300) > 0.003, 'turn 1 is a right-hander');
});

test('frames are finite, continuous and wrap around the lap', () => {
  let prevYaw = track.frameAt(0).yaw;
  for (let s = 17.3; s < track.length; s += 17.3) {
    const f = track.frameAt(s);
    assert.ok(Number.isFinite(f.x) && Number.isFinite(f.y) && Number.isFinite(f.z), `finite at ${s}`);
    assert.ok(Number.isFinite(f.yaw), `yaw at ${s}`);
    // Heading can only change as fast as the local curvature allows
    // (with headroom where curvature is ramping into a corner).
    const maxDyaw = 0.3 + Math.abs(f.curvature) * 17.3 * 2.6;
    assert.ok(Math.abs(wrapAngle(f.yaw - prevYaw)) < maxDyaw, `heading continuous at ${s}`);
    prevYaw = f.yaw;
  }
  const a = track.frameAt(0);
  const b = track.frameAt(track.length - 0.01);
  assert.ok(Math.hypot(a.x - b.x, a.z - b.z) < 0.1, 'loop closes');
  assert.ok(Math.abs(wrapAngle(a.yaw - b.yaw)) < 0.08, 'heading closes');
  // frameAt wraps
  const c = track.frameAt(track.length + 5);
  const d = track.frameAt(5);
  assert.ok(Math.abs(c.x - d.x) < 1e-6 && Math.abs(c.z - d.z) < 1e-6);
});

test('projection maps world positions back onto (s, u)', () => {
  for (const s of [10, 812.5, 2214, 4000]) {
    for (const u of [-5, 0, 4.5]) {
      const p = track.posAt(s, u, {});
      const q = track.project(p.x, p.z, s + 3);
      assert.ok(Math.abs(q.s - s) < 0.4, `s at ${s},${u}: ${q.s}`);
      assert.ok(Math.abs(q.u - u) < 0.4, `u at ${s},${u}: ${q.u}`);
    }
  }
  // A far-away query still finds the closest segment without a hint.
  const f = track.frameAt(1234);
  const q = track.project(f.x + f.rx * 60, f.z + f.rz * 60);
  assert.ok(q.dist > 55, `dist ${q.dist}`);
});

test('deltaS and wrapS implement signed loop distance', () => {
  assert.ok(Math.abs(track.deltaS(0, 10) - 10) < 1e-9);
  assert.ok(Math.abs(track.deltaS(10, 0) + 10) < 1e-9);
  const half = track.length / 2;
  assert.ok(Math.abs(track.deltaS(0, track.length - 1) + 1) < 1e-9);
  assert.ok(Math.abs(track.deltaS(0, half) - half) < 1e-9);
  assert.equal(track.wrapS(track.length + 7), 7);
  assert.equal(track.wrapS(-3), track.length - 3);
});

test('curvature finds the real Jerez corner sequence', () => {
  // Sustained right after the start (Dry Sack approach), later left-handers.
  let right = 0;
  for (let s = 250; s < 400; s += 5) if (track.curvatureAt(s) > 0.004) right++;
  assert.ok(right >= 15, `right turn samples: ${right}`);
  let left = 0;
  for (let s = 1100; s < 1300; s += 5) if (track.curvatureAt(s) < -0.004) left++;
  assert.ok(left >= 8, `left turn samples: ${left}`);
  assert.ok(track.maxAbsCurvature > 0.02 && track.maxAbsCurvature < 0.06);
});

test('sectors split the lap into three timing zones', () => {
  assert.equal(track.sectorOf(0), 0);
  assert.equal(track.sectorOf(track.length / 2), 1);
  assert.equal(track.sectorOf(track.length - 1), 2);
  assert.equal(track.sectorOf(track.length + 1), 0);
});

test('surface falls away slightly towards the edges (crown)', () => {
  const centre = track.surfaceY(500, 0);
  const edge = track.surfaceY(500, 6);
  assert.ok(centre > edge);
  const p = track.posAt(500, 6, {});
  const proj = track.project(p.x, p.z, 500);
  assert.ok(Math.abs(proj.surfaceY - edge) < 1e-6);
});

test('math helpers', () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(smoothstep(0, 1, 0.5), 0.5);
  assert.ok(Math.abs(wrapAngle(Math.PI * 3) + Math.PI) < 1e-9);
  assert.ok(Math.abs(angleDelta(0.1, -0.1) + 0.2) < 1e-9);
  assert.equal(mod(-1, 4), 3);
  assert.ok(Math.abs(damp(0, 1, 1, 0) - 0) < 1e-9);
  assert.equal(formatLapTime(83.4567), '01:23.457');
  assert.equal(formatLapTime(0), '--:--.---');
  assert.equal(formatLapTime(61.5, { showMinutes: false }), '01:01.500');
  assert.equal(JEREZ.LAPS, 3);
  assert.ok(Math.abs(JEREZ.GRAVITY - 9.81) < 1e-9);
});

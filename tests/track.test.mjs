import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TRACK,
  centerX,
  baseY,
  trackYaw,
  kickerFactor,
  kickerHeight,
  terrainY,
  buildChunkLayout,
  isProtected,
  isSafeSpot,
  hitsObstacle,
  checkpointAt,
  completedRotations,
  wrapAngle,
  chunkOf,
  nextKickerStart,
} from '../js/track.js';

test('trail profile is finite, continuous and downhill overall', () => {
  for (let s = 0; s <= 2000; s += 2.5) {
    const x = centerX(s);
    const y = baseY(s);
    assert.ok(Number.isFinite(x) && Number.isFinite(y));
    assert.ok(Math.abs(trackYaw(s)) < 0.65, `sharp tangent at ${s}`);
    assert.ok(Math.abs(centerX(s + 0.05) - x) < 0.08, `centreline jump at ${s}`);
  }
  assert.ok(baseY(1000) < baseY(100) - 50, 'trail should lose altitude');
});

test('kicker rises to a lip then drops sharply for launch physics', () => {
  const s0 = TRACK.KICKER_FIRST;
  assert.equal(kickerFactor(s0 - 1), 0);
  assert.ok(kickerFactor(s0 + TRACK.KICKER_LEN * 0.5) > 0.35);
  assert.equal(kickerFactor(s0 + TRACK.KICKER_LEN + 0.1), 1);
  const lip = terrainY(s0 + TRACK.KICKER_LEN + TRACK.KICKER_TOP - 0.01, 0);
  const after = terrainY(s0 + TRACK.KICKER_LEN + TRACK.KICKER_TOP + 0.01, 0);
  assert.ok(lip - after > 2, 'kicker must have a real drop at the lip');
  assert.ok(kickerHeight(s0 + 3, 0) > kickerHeight(s0 + 3, 4.1));
  assert.ok(kickerHeight(s0 + 3, 5.4) === 0, 'ramp stays inside the track');
});

test('centreline champions kicker lateral fade', () => {
  const s = TRACK.KICKER_FIRST + TRACK.KICKER_LEN;
  const edgeKick = kickerHeight(s, TRACK.KICKER_HALF);
  const outsideKick = kickerHeight(s, TRACK.KICKER_HALF + TRACK.KICKER_FADE + 0.01);
  assert.ok(edgeKick > 2);
  assert.equal(outsideKick, 0);
});

test('terrain outside the trail blends down from the edge smoothly', () => {
  const s = 123.4;
  const edge = terrainY(s, TRACK.HALF_WIDTH);
  const justOutside = terrainY(s, TRACK.HALF_WIDTH + 0.001);
  const far = terrainY(s, 30);
  assert.ok(Math.abs(edge - justOutside) < 0.01);
  assert.ok(far < edge);
  assert.ok(Number.isFinite(terrainY(s, -46)));
});

test('chunk layouts are deterministic and infinite', () => {
  for (let i = 0; i < 30; i++) {
    const a = buildChunkLayout(i);
    const b = buildChunkLayout(i);
    assert.deepEqual(a, b);
    assert.equal(a.start, i * TRACK.CHUNK_LENGTH);
    assert.ok(a.obstacles.length >= 4, `chunk ${i} should have obstacles`);
    assert.ok(a.tokens.length >= 8, `chunk ${i} should have coins`);
    for (const o of a.obstacles) {
      assert.ok(o.s >= a.start && o.s < a.end);
      assert.ok(isProtected(o.s) === false, `obstacle protected at ${o.s}`);
      assert.ok(Math.abs(o.u) < TRACK.HALF_WIDTH);
    }
    for (const t of a.tokens) {
      assert.ok(t.s >= 0 && t.s <= a.end);
      assert.ok(Math.abs(t.u) <= 3.8);
    }
  }
});

test('checkpoint gates and kickers land in the right chunks', () => {
  const gate = buildChunkLayout(chunkOf(TRACK.CHECKPOINT_EVERY)).checkpoints[0];
  assert.equal(gate.s, TRACK.CHECKPOINT_EVERY);
  assert.equal(checkpointAt(0), TRACK.CHECKPOINT_EVERY);
  assert.equal(checkpointAt(TRACK.CHECKPOINT_EVERY), TRACK.CHECKPOINT_EVERY * 2);
  assert.equal(nextKickerStart(0), TRACK.KICKER_FIRST);
  assert.equal(nextKickerStart(TRACK.KICKER_FIRST), TRACK.KICKER_FIRST + TRACK.KICKER_PERIOD);
  assert.ok(isProtected(TRACK.KICKER_FIRST + 10));
  assert.ok(isProtected(TRACK.CHECKPOINT_EVERY));
  assert.equal(isProtected(300), false);
});

test('collision helpers handle circles, logs and safe respawns', () => {
  const rock = { shape: 'circle', s: 50, u: 1.5, radius: 0.7, depth: 0, halfWidth: 0, height: 0.9 };
  assert.ok(hitsObstacle(rock, 50.5, 1.2));
  assert.equal(hitsObstacle(rock, 52, 1.5), false);
  const log = { shape: 'box', s: 60, u: 0, radius: 0, depth: 0.6, halfWidth: 2, height: 0.7 };
  assert.ok(hitsObstacle(log, 60.2, 1.5));
  assert.equal(hitsObstacle(log, 60.2, 2.6), false);
  assert.ok(isSafeSpot(50, [rock], 0.45));
  const laneRock = { shape: 'circle', s: 50.5, u: 0.3, radius: 0.7, depth: 0, halfWidth: 0, height: 0.9 };
  assert.equal(isSafeSpot(50.5, [laneRock]), false);
});

test('trick rotation helpers', () => {
  assert.equal(completedRotations(3), 0);
  assert.equal(completedRotations(2 * Math.PI), 1);
  assert.equal(completedRotations(-4 * Math.PI), 2);
  assert.ok(Math.abs(wrapAngle(Math.PI * 3) + Math.PI) < 1e-9);
});

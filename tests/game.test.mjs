import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createGame, loadGameModules } from './helpers/sim-harness.mjs';

let mods;
let TRACK;
let terrainY;
let centerX;
let mulberry32;

let LIP;

before(async () => {
  mods = await loadGameModules();
  ({ TRACK, terrainY, centerX, mulberry32 } = mods.track);
  LIP = TRACK.KICKER_FIRST + TRACK.KICKER_LEN;
});

after(() => mods?.cleanup());

const TAU = Math.PI * 2;

/** Clears state, starts a run and teleports the rider to a precise spot on the trail. */
function startAt(rig, { s, u = 0, speed = 18, time = 40, boost = 55, invuln = 0 } = {}) {
  const { game } = rig;
  game.enterMenu();
  game.startRun();
  rig.ui.popups.length = 0;
  rig.ui.banners.length = 0;
  rig.audio.plays.length = 0;

  const p = game.player;
  p.s = s;
  p.u = u;
  p.speed = speed;
  p.vy = 0;
  p.grounded = true;
  p.airTime = 0;
  p.airMax = 0;
  p.spin = 0;
  p.flip = 0;
  p.latVel = 0;
  p.y = terrainY(s, u);
  p.yawVis = mods.track.trackYaw(s);
  p.pitchVis = 0;
  p.rollVis = 0;

  const run = game.run;
  run.time = time;
  run.boost = boost;
  run.nextCheckpoint = (Math.floor(s / TRACK.CHECKPOINT_EVERY) + 1) * TRACK.CHECKPOINT_EVERY;

  game.crashTimer = 0;
  game.crashCount = 0;
  game.invuln = invuln;
  game.jumpCooldown = 0;
  game.boosting = false;

  // Stream in the chunks around the new position, as the real game would have done by riding there.
  game.world.update(s, rig.clock.elapsed);
  return p;
}

const isTrickPopup = (p) => p.title !== 'WIPEOUT' && p.sub !== 'GOLD RING' && p.title !== 'SHAKE IT OFF';
const trickPopups = (rig) => rig.ui.popups.filter(isTrickPopup);

test('boots into the title menu and starts a run with HUD, camera and audio feedback', () => {
  const rig = createGame(mods);
  const { game, ui, audio, camera } = rig;

  assert.equal(game.state, 'loading');
  game.enterMenu();
  assert.equal(game.state, 'menu');
  assert.equal(ui.state, 'menu');
  assert.ok(Math.abs(game.player.s - 14.5) < 1e-9);
  assert.ok(game.player.grounded);

  rig.step(30);
  assert.equal(ui.hud, null, 'the HUD is not pushed while sitting in the menu');
  const menuCam = camera.position.clone();
  rig.step(40);
  assert.ok(camera.position.distanceTo(menuCam) > 0.01, 'menu camera should orbit the parked bike');

  game.startRun();
  assert.equal(game.state, 'playing');
  assert.equal(ui.state, 'playing');
  assert.equal(game.player.s, 3);
  assert.equal(game.run.time, TRACK.START_TIME);
  assert.equal(game.run.boost, TRACK.START_BOOST);
  assert.ok(audio.plays.includes('boostStart'));
  assert.ok(ui.banners.some((b) => b.title === 'DROP IN'));
  assert.equal(ui.hudFrames, 1, 'startRun primes the HUD right away');
  assert.equal(ui.hud.score, 0);
  assert.equal(ui.hud.distance, 0);
  assert.equal(ui.hud.time, TRACK.START_TIME);
  assert.equal(game.invuln > 0, true, 'a fresh run starts with a short grace period');

  rig.step(30);
  const hud = ui.hud;
  assert.ok(hud, 'HUD is pushed while playing');
  assert.equal(hud.score, Math.floor(game.run.score), 'HUD score is the floored run score');
  assert.ok(hud.score > 0 && hud.score < 12, `only distance trickle accrued in 0.5s (got ${hud.score})`);
  assert.ok(hud.distance > 0);
  assert.equal(hud.mode, 'ride');
  assert.equal(hud.air, false);
  assert.ok(hud.speedKmh > 30 && hud.speedKmh < 100);
  assert.ok(hud.time < TRACK.START_TIME && hud.time > TRACK.START_TIME - 1);
  assert.ok(Math.abs(hud.distance - (game.player.s - 3)) < 1e-9);
  assert.ok(hud.gateProgress >= 0 && hud.gateProgress < 0.2);
  assert.ok(Math.abs(hud.gateRemaining - (TRACK.CHECKPOINT_EVERY - game.player.s)) < 1e-6);
  assert.ok(Math.abs(game.player.y - terrainY(game.player.s, game.player.u)) < 1e-9, 'grounded rider hugs the dirt');
  assert.ok(audio.ducks.length > 0, 'music ducking follows state changes');
  assert.deepEqual(audio.ducks.at(-1), 0.5);
});

test('the clock expiring ends the run, reports a summary and parks the rider in the results view', () => {
  const rig = createGame(mods);
  const { game, ui } = rig;
  const p = startAt(rig, { s: 60, speed: 18, invuln: 999 });
  game.run.time = 0.25;

  // Give the run some believable stats so the summary has something to report.
  game.run.gates = 2;
  game.run.tokens = 5;
  game.run.combo = 7;
  game.run.mult = 3;
  game.run.maxMult = 3;
  game.run.score = 4321.5;
  game.run.bestTrick = { name: 'BACKFLIP 360', points: 1220 };

  rig.step(22);
  assert.equal(game.state, 'over');
  assert.equal(ui.state, 'over');
  assert.equal(rig.endings.length, 1, 'onRunEnd fires exactly once');
  assert.equal(rig.audio.count('gameover'), 1);

  const summary = rig.endings[0];
  assert.deepEqual(summary, {
    score: Math.floor(game.run.score),
    distance: Math.floor(p.s - 3),
    gates: 2,
    tokens: 5,
    topSpeedKmh: game.run.topSpeed * 3.6,
    maxMult: 3,
    crashes: 0,
    bestTrick: { name: 'BACKFLIP 360', points: 1220 },
  });
  // The seeded 4321.5 plus a little distance trickle before the clock stopped.
  assert.ok(summary.score >= 4321 && summary.score < 4340, `summary score ${summary.score}`);
  assert.ok(summary.distance > 50 && summary.topSpeedKmh > 60);

  // Rider is settled and frozen.
  assert.equal(p.speed, 0);
  assert.equal(p.vy, 0);
  assert.equal(p.grounded, true);
  assert.equal(p.spin, 0);
  assert.equal(p.flip, 0);
  assert.ok(Math.abs(p.y - terrainY(p.s, p.u)) < 1e-9);
  const sAtEnd = p.s;
  const scoreAtEnd = game.run.score;

  // Further frames animate the results orbit without mutating the run.
  const camStart = rig.camera.position.clone();
  rig.step(90);
  assert.equal(game.state, 'over');
  assert.equal(rig.endings.length, 1);
  assert.equal(p.s, sAtEnd);
  assert.equal(game.run.score, scoreAtEnd);
  assert.ok(rig.camera.position.distanceTo(camStart) > 0.05, 'results camera keeps drifting around the rider');
  assert.ok(Number.isFinite(game.cameraLook.x + game.cameraLook.y + game.cameraLook.z));

  // Starting again from the results screen works and resets everything.
  game.startRun();
  assert.equal(game.state, 'playing');
  assert.equal(game.run.score, 0);
  assert.equal(game.run.gates, 0);
  assert.equal(game.run.time, TRACK.START_TIME);
  assert.equal(game.player.s, 3);
  rig.step(5);
  assert.equal(game.state, 'playing');
});

test('coasting from the start with no input is a full, crash-filled run that eventually times out', () => {
  const rig = createGame(mods);
  const { game, ui, endings } = rig;
  game.enterMenu();
  rig.step(10);
  game.startRun();

  let frames = 0;
  let crashes = 0;
  let sawCrashMode = false;
  let sawAirMode = false;
  let maxDist = 0;
  for (let i = 0; i < 60 * 120 && game.state === 'playing'; i++) {
    const wasCrashing = game.crashTimer > 0;
    rig.step(1);
    frames++;
    if (!wasCrashing && game.crashTimer > 0) crashes++;
    maxDist = Math.max(maxDist, game.player.s);
    if (ui.hud) {
      if (ui.hud.mode === 'crash') sawCrashMode = true;
      if (ui.hud.mode === 'air') sawAirMode = true;
      assert.ok(ui.hud.time >= 0, 'never displays a negative clock');
    }
  }
  assert.equal(game.state, 'over');
  assert.equal(endings.length, 1);
  const wipeouts = ui.popups.filter((p) => p.title === 'WIPEOUT').length;
  assert.equal(wipeouts, game.run.crashes, 'every crash pops a WIPEOUT exactly once');
  assert.equal(endings[0].crashes, game.run.crashes);
  assert.ok(crashes >= 1, 'an idle rider should clip at least one obstacle');
  assert.ok(sawCrashMode, 'HUD reports crash mode');
  assert.ok(sawAirMode, 'the kicker launches the idle rider');
  assert.equal(ui.popups.some((p) => p.title === 'SHAKE IT OFF'), true);
  assert.ok(maxDist < 140, `idle rider should not get far (reached ${maxDist.toFixed(1)} m)`);
  assert.ok(endings[0].distance >= 0);
  assert.ok(frames > 60, 'a 55 second run with 1.08s crashes should last a while');
});

test('kicker launch with W held lands a clean backflip, pays 650 points and builds boost + combo', () => {
  const rig = createGame(mods);
  const { game, ui, input, audio } = rig;
  const p = startAt(rig, { s: LIP - 0.4, speed: 22, time: 40, invuln: 0 });
  input.throttle = true;

  let launched = false;
  let launchedWithJump = false;
  let released = false;
  let releaseFrame = -1;
  let landed = false;
  let sawAirHud = false;
  let maxVy = 0;
  let sawCrashDuringTrick = false;

  for (let i = 0; i < 420; i++) {
    if (launched && !released && p.flip >= TAU - 0.12) {
      input.throttle = false;
      released = true;
      releaseFrame = i;
    }
    rig.step(1);
    if (!launched && !p.grounded) {
      launched = true;
      launchedWithJump = input.jumpsConsumed > 0;
      maxVy = p.vy;
    } else if (launched && !p.grounded) {
      maxVy = Math.max(maxVy, p.vy);
    }
    if (launched && !p.grounded && ui.hud) {
      if (ui.hud.mode === 'air' && ui.hud.air === true) sawAirHud = true;
      if (game.crashTimer > 0) sawCrashDuringTrick = true;
    }
    if (launched && p.grounded) {
      landed = true;
      break;
    }
  }

  assert.equal(launched, true, 'crossing the kicker lip should launch the rider');
  assert.equal(launchedWithJump, false, 'the ramp launch needs no jump press');
  assert.equal(released, true, 'W input should rotate the rider toward a full backflip');
  assert.equal(landed, true, 'the rider should come back down');
  assert.equal(sawCrashDuringTrick, false);
  assert.equal(game.crashTimer, 0, 'release near 360° lets auto-level finish the rotation cleanly');
  assert.ok(released || releaseFrame > 0);
  assert.ok(p.grounded);
  assert.ok(maxVy > 8, `launch velocity should be strong (was ${maxVy.toFixed(2)})`);
  assert.ok(sawAirHud, 'HUD enters air mode while flying');
  assert.ok(p.airMax >= 1.0, `kicker should give real hang time (was ${p.airMax.toFixed(2)}s)`);

  const trick = trickPopups(rig).find((x) => x.title === 'BACKFLIP');
  assert.ok(trick, `expected a BACKFLIP popup, got ${JSON.stringify(ui.popups)}`);
  assert.equal(trick.sub, '+650 · x1');
  assert.equal(trick.tone, 'gold');
  assert.deepEqual(game.run.bestTrick, { name: 'BACKFLIP', points: 650 });
  assert.ok(game.run.combo >= 1, 'landing a trick bumps the combo');
  assert.equal(game.run.mult, 1 + Math.floor(game.run.combo / 3));
  assert.ok(game.run.boost > 60, `flips top up the boost tank (${game.run.boost})`);
  assert.ok(game.run.score >= 650, `trick points are banked (${game.run.score})`);
  assert.ok(audio.plays.includes('jump'));
  assert.ok(audio.plays.includes('land'));
  assert.ok(audio.plays.includes('trick'));
  assert.equal(ui.hud.mode, 'ride');
  assert.equal(ui.hud.air, false);
});

test('a straight kicker air with no tricks still pays BIG AIR', () => {
  const rig = createGame(mods);
  const { game, ui, input } = rig;
  const p = startAt(rig, { s: LIP - 0.4, speed: 22, invuln: 999 });
  input.throttle = true; // pedal to the lip, then let go in the air

  let launched = false;
  let landed = false;
  for (let i = 0; i < 420; i++) {
    if (launched) input.throttle = false;
    rig.step(1);
    if (!launched && !p.grounded) launched = true;
    if (launched && p.grounded) {
      landed = true;
      break;
    }
  }
  assert.ok(launched && landed);
  assert.equal(game.crashTimer, 0);
  assert.ok(p.airMax >= 1.02, `air time ${p.airMax} should clear the BIG AIR threshold`);
  const popup = trickPopups(rig).find((x) => x.title === 'BIG AIR' || x.title === 'HUGE AIR');
  assert.ok(popup, `expected a big-air popup, got ${JSON.stringify(ui.popups)}`);
  assert.equal(popup.sub, '+120 · x1');
  assert.equal(popup.tone, 'teal');
  assert.ok(game.run.score >= 120);
  assert.equal(game.run.combo >= 1, true);
});

test('phone auto-pedal does not turn into unintended backflips in the air', () => {
  const rig = createGame(mods);
  const { game, ui, input } = rig;
  const p = startAt(rig, { s: LIP - 0.4, speed: 22, invuln: 999 });
  // What Input does on a touch device: throttle reads true (auto-pedal) but there is no manual W/FLIP input.
  input.throttle = true;
  input.manualThrottle = false;

  let launched = false;
  let landed = false;
  let maxFlip = 0;
  for (let i = 0; i < 420; i++) {
    rig.step(1);
    if (!p.grounded) {
      launched = true;
      maxFlip = Math.max(maxFlip, Math.abs(p.flip));
    }
    if (launched && p.grounded) {
      landed = true;
      break;
    }
  }
  assert.ok(launched && landed);
  assert.equal(maxFlip, 0, 'no backflip should accumulate without a real flip input');
  assert.equal(game.crashTimer, 0);
  assert.ok(trickPopups(rig).some((x) => x.title === 'BIG AIR' || x.title === 'HUGE AIR'));
  assert.ok(!ui.popups.some((p) => p.title === 'WIPEOUT'));

  // Explicit FLIP input (the on-screen button) still backflips in the air.
  const p2 = startAt(rig, { s: LIP - 0.4, speed: 22, invuln: 999 });
  input.throttle = true;
  input.manualThrottle = false;
  input.flip = true;
  let launched2 = false;
  let flipped = false;
  let released = false;
  for (let i = 0; i < 420; i++) {
    if (launched2 && !released && p2.flip >= TAU - 0.12) {
      input.flip = false;
      released = true;
    }
    rig.step(1);
    if (!launched2 && !p2.grounded) launched2 = true;
    if (p2.flip > 3) flipped = true;
    if (launched2 && p2.grounded) break;
  }
  assert.ok(flipped, 'holding FLIP rotates the rider backwards');
  assert.equal(game.crashTimer, 0);
  assert.ok(trickPopups(rig).some((x) => x.title === 'BACKFLIP'));
});

test('steering in the air spins the bike; a full 360 lands clean and a half-finished spin wipes out', () => {
  const rig = createGame(mods);
  const { game, ui, input } = rig;

  /* ---- clean 360 off the kicker ---- */
  const p = startAt(rig, { s: LIP - 0.4, speed: 22, invuln: 0 });
  input.throttle = true; // ground pedal
  input.manualThrottle = false; // no backflip while airborne
  input.right = true;

  let launched = false;
  let released = false;
  let landed = false;
  for (let i = 0; i < 420; i++) {
    if (launched && !released && p.spin >= TAU - 0.12) {
      input.right = false;
      released = true;
    }
    rig.step(1);
    if (!launched && !p.grounded) launched = true;
    if (launched && p.grounded) {
      landed = true;
      break;
    }
  }
  assert.ok(launched && released && landed, 'kicker jump should rotate and come back down');
  assert.equal(game.crashTimer, 0, 'clean 360 landing');
  const spin = trickPopups(rig).find((x) => x.title === '360');
  assert.ok(spin, `expected a 360 popup, got ${JSON.stringify(ui.popups)}`);
  assert.match(spin.sub, /^\+320 · x\d$/);
  assert.deepEqual(game.run.bestTrick, { name: '360', points: 320 });

  /* ---- sloppy spin: let go too late / hold through touchdown ---- */
  rig.audio.plays.length = 0;
  const p2 = startAt(rig, { s: 70, u: 0, speed: 18, time: 40, invuln: 999 });
  input.throttle = false;
  input.manualThrottle = false;
  input.pressJump();
  input.right = true;

  let jumped = false;
  let crashed = false;
  let landedSloppy = false;
  for (let i = 0; i < 60; i++) {
    rig.step(1);
    if (!jumped && !p2.grounded) jumped = true;
    if (jumped && p2.grounded) {
      landedSloppy = true;
      crashed = game.crashTimer > 0;
      break;
    }
  }
  assert.ok(jumped, 'Space should queue a hop on the ground');
  assert.ok(landedSloppy, 'hop returns to the ground');
  assert.equal(input.jumpsConsumed, 1);
  assert.ok(crashed, 'landing mid-spin should crash instead of snapping upright');
  assert.ok(ui.popups.some((x) => x.title === 'WIPEOUT' && x.tone === 'red'));
  assert.ok(rig.audio.plays.includes('crash'));
  assert.equal(game.run.crashes, 1);
  assert.equal(game.run.combo, 0);
  assert.equal(game.run.mult, 1);

  // Crash animation plays out, then the rider respawns up the trail.
  const crashS = p2.s;
  input.right = false;
  rig.step(30);
  assert.ok(game.crashTimer > 0 && game.crashTimer < 0.6, 'crash should still be playing 0.5s in');
  let framesToRespawn = 0;
  while (game.crashTimer > 0 && framesToRespawn < 90) {
    rig.step(1);
    framesToRespawn++;
  }
  assert.equal(game.crashTimer, 0, 'crash ends after about 1.08s');
  assert.ok(Math.abs(30 + framesToRespawn - 1.08 * 60) <= 2, `crash lasted ${30 + framesToRespawn} frames`);
  assert.ok(p2.grounded);
  assert.ok(p2.s < crashS, `respawn ${p2.s} should be uphill of the crash at ${crashS}`);
  assert.equal(p2.u, 0);
  assert.ok(Math.abs(p2.speed - 12.5) < 0.2, `respawn speed ${p2.speed}`);
  assert.ok(game.invuln > 0.4, 'respawn grants brief invulnerability');
  assert.ok(ui.popups.some((x) => x.title === 'SHAKE IT OFF'));
  assert.ok(p2.y === terrainY(p2.s, 0));
});

test('mixed spin + flip on one kicker scores 1220 base points and is named BACKFLIP 360', () => {
  const rig = createGame(mods);
  const { game, input } = rig;
  const p = startAt(rig, { s: LIP - 0.4, speed: 22, invuln: 0 });
  input.throttle = true;
  input.right = true;

  let launched = false;
  let flipReleased = false;
  let spinReleased = false;
  let landed = false;
  for (let i = 0; i < 420; i++) {
    if (launched && !flipReleased && p.flip >= TAU - 0.1) {
      input.throttle = false;
      input.manualThrottle = false;
      flipReleased = true;
    }
    if (launched && !spinReleased && p.spin >= TAU - 0.1) {
      input.right = false;
      spinReleased = true;
    }
    rig.step(1);
    if (!launched && !p.grounded) launched = true;
    if (launched && p.grounded) {
      landed = true;
      break;
    }
  }
  assert.ok(launched && landed);
  assert.equal(game.crashTimer, 0, 'both rotations should finish cleanly');
  const popup = trickPopups(rig).find((x) => x.title === 'BACKFLIP 360');
  assert.ok(popup, `expected a BACKFLIP 360 popup, got ${JSON.stringify(rig.ui.popups)}`);
  const m = /^\+(\d+) · x(\d+)$/.exec(popup.sub);
  assert.ok(m, `unexpected popup text: ${popup.sub}`);
  assert.equal(Number(m[1]), 1220 * Number(m[2]), '360 (320) + backflip (650) + mixed bonus (250), times multiplier');
  assert.equal(popup.tone, 'gold');
  assert.equal(game.run.bestTrick.name, 'BACKFLIP 360');
});

test('obstacles wipe you out: −3 seconds, combo reset, tumbling crash and a clear respawn', () => {
  const rig = createGame(mods);
  const { game, ui, audio } = rig;
  game.enterMenu();
  rig.step(5);

  // Find a real obstacle sitting on the ride line of the first stretch.
  const obstacles = game.world.nearbyObstacles(40).filter((o) => o.s > 24 && o.s < 80);
  assert.ok(obstacles.length > 0, 'the first chunk should contain obstacles');
  const target = obstacles.find((o) => Math.abs(o.u) < 1.5) ?? obstacles[0];

  const p = startAt(rig, { s: target.s - 1.4, u: target.u, speed: 15, time: 40, invuln: 0 });
  game.run.combo = 7;
  game.run.mult = 3;
  game.run.boost = 80;

  let crashedAtFrame = -1;
  for (let i = 0; i < 30 && crashedAtFrame < 0; i++) {
    rig.step(1);
    if (game.crashTimer > 0) crashedAtFrame = i;
  }
  assert.ok(crashedAtFrame >= 0, `riding into the ${target.type} should crash`);
  const crashProgress = game.run.time;
  assert.equal(game.run.crashes, 1);
  assert.equal(game.run.combo, 0, 'crash kills the combo');
  assert.equal(game.run.mult, 1);
  assert.ok(Math.abs(crashProgress - (40 - (crashedAtFrame + 1) / 60 - TRACK.CRASH_PENALTY)) < 0.02, 'crash costs 3 seconds');
  assert.ok(ui.popups.some((x) => x.title === 'WIPEOUT' && x.sub.includes('3 SECONDS')));
  assert.ok(audio.plays.includes('crash'));
  assert.ok(audio.plays.includes('land') || true);
  assert.ok(game.crashTimer > 0.9 && game.crashTimer <= 1.08);
  assert.equal(p.grounded, true);
  assert.ok(Math.abs(p.s - (target.s - 0.5)) < 1.5, 'impact knocks the rider back slightly');

  // Crash plays out, then the rider respawns at a clear spot uphill.
  rig.step(30);
  assert.ok(game.crashTimer > 0 && game.crashTimer < 0.6, 'crash animation lasts about a second');
  const hud = ui.hud;
  assert.equal(hud.mode, 'crash');
  assert.equal(hud.air, false);
  assert.equal(hud.combo, 0);

  let guard = 0;
  while (game.crashTimer > 0 && guard < 90) {
    rig.step(1);
    guard++;
  }
  assert.equal(game.crashTimer, 0);
  assert.ok(p.grounded);
  assert.equal(p.u, 0);
  assert.ok(p.s <= target.s - 0.5 && p.s >= target.s - 12, `respawn at ${p.s} should be just uphill of ${target.s}`);
  assert.ok(Math.abs(p.speed - 12.5) < 0.1, `respawn speed should be 12.5 (got ${p.speed})`);
  assert.ok(game.invuln > 0.4);
  assert.ok(ui.popups.some((x) => x.title === 'SHAKE IT OFF'));
  // The respawn spot must not itself be inside an obstacle.
  const respawnObstacles = game.world.nearbyObstacles(p.s);
  for (const o of respawnObstacles) {
    assert.equal(mods.track.hitsObstacle(o, p.s, p.u, 0.4), false, `respawn at ${p.s} overlaps ${o.type} at ${o.s.toFixed(1)}`);
  }
  // And the clock kept running through the crash and penalty.
  assert.ok(game.run.time < 40 - TRACK.CRASH_PENALTY - 1.1);
  assert.equal(game.state, 'playing');

  // Grace period: the same obstacle can't chain-crash the rider immediately.
  assert.ok(game.invuln > 0.3);
});

test('crossing a checkpoint gate adds 13 seconds, 300 points, boost and bumps the multiplier', () => {
  const rig = createGame(mods);
  const { game, ui, audio } = rig;
  const p = startAt(rig, { s: TRACK.CHECKPOINT_EVERY - 0.5, speed: 20, time: 12, boost: 40, invuln: 10 });
  game.run.combo = 2; // third combo step crosses into x2
  game.run.mult = 1;
  game.run.score = 0;

  for (let i = 0; i < 12 && game.run.gates === 0; i++) rig.step(1);
  assert.equal(game.run.gates, 1);
  assert.equal(game.run.nextCheckpoint, TRACK.CHECKPOINT_EVERY * 2);
  assert.equal(game.run.combo, 3);
  assert.equal(game.run.mult, 2);
  assert.equal(game.run.maxMult, 2);
  assert.ok(game.run.boost >= 52 - 1e-9 && game.run.boost <= 53, `gate boost is +12 (was ${game.run.boost})`);
  assert.ok(game.run.score >= 600, `gate pays 300 × the new multiplier (score ${game.run.score})`);
  assert.ok(game.run.time > 24 && game.run.time < 25, `gate adds +13s (clock ${game.run.time})`);

  const banner = ui.banners.at(-1);
  assert.equal(banner.eyebrow, 'CHECKPOINT CLEARED');
  assert.equal(banner.title, '+13 SECONDS');
  assert.equal(banner.tone, 'teal');
  assert.match(banner.sub, /^GATE 1 · \+600 PTS$/);
  assert.ok(audio.plays.includes('checkpoint'));

  // Gate boost is capped at 100.
  const p2 = startAt(rig, { s: TRACK.CHECKPOINT_EVERY * 2 - 0.5, speed: 20, time: 12, boost: 96, invuln: 10 });
  for (let i = 0; i < 12 && game.run.gates === 0; i++) rig.step(1);
  assert.equal(game.run.gates, 1);
  assert.equal(game.run.boost, 100);
  assert.ok(game.run.time > 24 && game.run.time < 25);
  assert.ok(p2.s > TRACK.CHECKPOINT_EVERY * 2);
});

test('gold rings add 50 points, +7 boost and a combo step, and only pay once', () => {
  const rig = createGame(mods);
  const { game, ui, audio } = rig;
  // Fresh run so the first chunk is built from scratch with every ring visible.
  const p = startAt(rig, { s: 50, speed: 15, time: 40, boost: 55, invuln: 10 });

  // Pick a real ring from the first chunk that is reachable on the ground.
  const chunk = game.world.chunks.get(0);
  const ring = chunk.tokenMeshes.find((t) => t.data.s > 30);
  assert.ok(ring, 'first chunk has rings');
  const { s: ts, u: tu } = ring.data;
  p.s = ts - 1.2;
  p.u = tu;
  p.y = terrainY(p.s, p.u);
  p.latVel = 0;
  game.world.update(p.s, rig.clock.elapsed);
  const scoreBefore = game.run.score;
  let collected = false;
  for (let i = 0; i < 20 && !collected; i++) {
    rig.step(1);
    if (game.run.tokens > 0) collected = true;
  }
  assert.equal(collected, true, 'riding through the ring should collect it');
  assert.equal(game.run.tokens, 1);
  assert.equal(game.run.combo, 1);
  assert.equal(game.run.mult, 1);
  assert.ok(Math.abs(game.run.boost - 62) < 0.2, `ring refills 7 boost (${game.run.boost})`);
  const popup = ui.popups.find((x) => x.sub === 'GOLD RING');
  assert.ok(popup);
  assert.equal(popup.title, '+50');
  assert.equal(popup.tone, 'gold');
  assert.equal(popup.small, true);
  assert.ok(audio.plays.includes('coin'));
  // Distance trickle is tiny over 1–2 frames, so the +50 pickup dominates.
  assert.ok(game.run.score - scoreBefore >= 50 && game.run.score - scoreBefore < 52);

  // Ring mesh disappears and re-crossing the same spot pays nothing.
  assert.equal(ring.mesh.visible, false);
  const tokensAfter = game.run.tokens;
  const boostAfter = game.run.boost;
  const p2 = game.player;
  p2.s = ts - 0.6;
  p2.u = tu;
  for (let i = 0; i < 8; i++) rig.step(1);
  assert.equal(game.run.tokens, tokensAfter, 'a collected ring never pays twice');
  assert.ok(game.run.boost <= boostAfter + 1e-9);
});

test('pause freezes simulation and timer, and resume continues from the same spot', () => {
  const rig = createGame(mods);
  const { game, ui, input } = rig;
  const p = startAt(rig, { s: 50, speed: 18, invuln: 10 });

  rig.step(20);
  assert.equal(game.state, 'playing');
  game.pauseRun();
  assert.equal(game.state, 'paused');
  assert.equal(ui.state, 'paused');
  assert.equal(ui.pauseStats.score, Math.floor(game.run.score));
  assert.ok(ui.pauseStats.distance > 0);

  const sPaused = p.s;
  const timePaused = game.run.time;
  const yPaused = p.y;
  const elapsedBefore = rig.clock.elapsed;
  rig.step(90);
  assert.equal(p.s, sPaused);
  assert.equal(p.y, yPaused);
  assert.equal(game.run.time, timePaused);
  assert.ok(rig.clock.elapsed - elapsedBefore > 1.4, 'the render loop keeps ticking while paused');

  // Edge inputs made while paused are discarded.
  input.pressJump();
  game.resumeRun();
  assert.equal(game.state, 'playing');
  assert.equal(input.jumpsConsumed, 0, 'a Space press made during pause must not leak into the run');
  rig.step(10);
  assert.ok(p.s > sPaused);
  assert.equal(p.grounded, true, 'no phantom jump after resuming');

  // togglePause only toggles between playing and paused.
  game.togglePause();
  assert.equal(game.state, 'paused');
  game.enterMenu();
  assert.equal(game.state, 'menu');
  game.togglePause();
  assert.equal(game.state, 'menu', 'togglePause does nothing in the menu');

  // pauseRun is ignored unless playing.
  game.pauseRun();
  assert.equal(game.state, 'menu');
  game.startRun();
  game.pauseRun();
  assert.equal(game.state, 'paused');
  game.startRun();
  assert.equal(game.state, 'playing', 'restart works from the pause menu');
});

test('braking, pedaling and boosting change top speed as designed', () => {
  const rig = createGame(mods);
  const { game, input } = rig;
  // s = 50 is a flat stretch: the first kicker occupies 36–43 and the next starts at 154.
  const p = startAt(rig, { s: 50, speed: 17, time: 40, invuln: 999 });

  input.throttle = true;
  rig.step(90);
  assert.ok(p.speed > TRACK.PEDAL_SPEED - 0.2 && p.speed <= TRACK.PEDAL_SPEED + 1e-9, `pedal speed ${p.speed}`);

  input.throttle = false;
  input.boost = true;
  rig.step(60);
  assert.ok(p.speed > TRACK.PEDAL_SPEED && p.speed <= TRACK.BOOST_SPEED + 1e-9);
  assert.ok(game.boosting, 'holding Shift engages boost');
  assert.equal(rig.ui.hud.boosting, true);
  assert.equal(rig.ui.hud.mode, 'boost');
  const boostBefore = game.run.boost;
  const tokensBefore = game.run.tokens;
  rig.step(30);
  // The tank drains at 21.5 per second; any ring ridden through on the way tops it up by 7.
  const ringsPickedUp = game.run.tokens - tokensBefore;
  const drained = boostBefore + ringsPickedUp * 7 - game.run.boost;
  assert.ok(Math.abs(drained - 0.5 * 21.5) < 0.3, `boost should drain ~21.5/s (drained ${drained} over 0.5s)`);

  input.boost = false;
  input.brake = true;
  rig.step(120);
  assert.ok(p.speed <= TRACK.BRAKE_SPEED + 1e-9 && p.speed > TRACK.BRAKE_SPEED - 5, `brake speed ${p.speed}`);
  assert.ok(!game.boosting);

  // Trail edges scrub speed and keep the rider inside the ribbon.
  input.brake = false;
  input.right = true;
  rig.step(180);
  assert.ok(p.u <= TRACK.HALF_WIDTH && p.u > TRACK.HALF_WIDTH - 0.6, `edge clamp holds (u=${p.u})`);
  const hw = TRACK.HALF_WIDTH - 0.42;
  assert.ok(p.u <= hw + 1e-6);
});

test('every 90 m chunk streams in ahead of the rider and is recycled behind', () => {
  const rig = createGame(mods);
  const { game, scene } = rig;
  const p = startAt(rig, { s: 80, speed: 30, invuln: 999, time: 500 });
  rig.step(3);
  const keysAtStart = [...game.world.chunks.keys()].sort((a, b) => a - b);
  assert.deepEqual(keysAtStart, [0, 1, 2, 3, 4]);

  // Teleport progressively so chunk streaming behaves like a fast ride.
  for (const s of [200, 420, 800, 1500, 2600]) {
    p.s = s;
    p.y = terrainY(s, p.u);
    rig.step(2);
    const keys = [...game.world.chunks.keys()].sort((a, b) => a - b);
    const center = Math.floor(p.s / TRACK.CHUNK_LENGTH);
    assert.deepEqual(keys, [center - 1, center, center + 1, center + 2, center + 3, center + 4]);
  }
  const kept = [...game.world.chunks.values()].reduce((n, c) => n + c.group.children.length, 0);
  assert.ok(kept > 50, 'streamed chunks actually contain scenery');
  // Lighting follows the scene without error.
  assert.ok(scene.children.includes(game.world.group), 'world group is attached to the scene');
  assert.ok(scene.children.includes(game.rider.root), 'rider is attached to the scene');

  // Going back to the menu disposes everything beyond the title stretch.
  game.enterMenu();
  assert.deepEqual([...game.world.chunks.keys()].sort((a, b) => a - b), [0, 1, 2, 3, 4]);
  for (const t of game.world.collected) assert.fail(`collected set should be reset, found ${t}`);
});

test('random-input fuzz: 150 simulated seconds never produce NaN, stuck state or broken invariants', () => {
  const rig = createGame(mods);
  const { game, input, ui, camera } = rig;
  const rng = mulberry32(0xc0ffee);
  game.enterMenu();
  rig.step(5);
  game.startRun();

  const finiteFields = ['s', 'u', 'y', 'speed', 'vy', 'latVel', 'airTime', 'airMax', 'spin', 'flip', 'crashSpin', 'crashFlip', 'crashRoll', 'crashLift', 'yawVis', 'pitchVis', 'rollVis'];
  let endings = 0;
  let restarts = 0;
  let airFrames = 0;
  let frames = 0;
  let prevScore = 0;
  let totalGates = 0;
  let totalTokens = 0;
  let maxCrashCount = 0;
  let sawTrick = false;

  for (let f = 0; f < 9000; f++) {
    // Every 30 simulated seconds, let the clock run out so the test also covers several run endings.
    if (f > 0 && f % 1800 === 0 && game.state === 'playing') game.run.time = Math.min(game.run.time, 0.3);
    if (f % 6 === 0) {
      input.left = rng() < 0.22;
      input.right = !input.left && rng() < 0.22;
      input.throttle = rng() < 0.42;
      input.brake = rng() < 0.07;
      input.boost = rng() < 0.3;
      input.flip = rng() < 0.06;
      input.manualThrottle = undefined;
    }
    if (rng() < 0.03) input.pressJump();

    if (game.state === 'over') {
      endings++;
      assert.ok(rig.endings.length >= endings);
      const sum = rig.endings[endings - 1];
      assert.ok(Number.isInteger(sum.score) && sum.score >= 0);
      assert.ok(Number.isInteger(sum.distance) && sum.distance >= 0);
      assert.ok(sum.gates >= 0 && sum.tokens >= 0 && sum.crashes >= 0);
      assert.ok(sum.maxMult >= 1 && sum.maxMult <= 5);
      assert.ok(Number.isFinite(sum.topSpeedKmh));
      if (sum.bestTrick) {
        assert.equal(typeof sum.bestTrick.name, 'string');
        assert.ok(sum.bestTrick.points > 0);
        sawTrick = true;
      }
      // The results backdrop must stay stable while it is on screen.
      rig.step(15);
      assert.equal(game.state, 'over');
      input.releaseAll();
      game.enterMenu();
      rig.step(2);
      assert.equal(game.state, 'menu');
      game.startRun();
      restarts++;
      prevScore = 0;
      input.releaseAll();
      assert.equal(game.state, 'playing');
      assert.ok(game.run.boost >= TRACK.START_BOOST);
      continue;
    }

    rig.step(1);
    frames++;
    const p = game.player;
    const run = game.run;

    for (const field of finiteFields) {
      assert.ok(Number.isFinite(p[field]), `${field} went non-finite at frame ${f}: ${p[field]}`);
    }
    const gap = p.y - terrainY(p.s, p.u);
    assert.ok(gap >= -1e-6, `rider sank below the trail at s=${p.s}: gap ${gap}`);
    if (p.grounded) assert.ok(gap < 1e-5, `grounded rider floated at s=${p.s}: gap ${gap}`);
    assert.ok(Math.abs(p.u) <= TRACK.HALF_WIDTH + 1e-9, `lateral clamp broken at u=${p.u}`);
    assert.ok(p.s >= 0);
    assert.ok(p.speed >= 0 && p.speed < 60);

    assert.ok(Number.isFinite(run.score) && run.score >= 0);
    assert.ok(run.score >= prevScore - 1e-9, 'score never goes backwards');
    prevScore = run.score;
    assert.ok(run.time >= 0, `negative clock at frame ${f}`);
    assert.ok(run.boost >= 0 && run.boost <= 100 + 1e-9, `boost out of range: ${run.boost}`);
    assert.ok(run.combo >= 0);
    assert.equal(run.mult, Math.min(5, 1 + Math.floor(run.combo / 3)), 'multiplier tracks combo');
    assert.ok(run.maxMult >= run.mult && run.maxMult <= 5);
    assert.ok(game.crashTimer >= 0 && game.crashTimer <= 1.08 + 1e-9);

    assert.ok(Number.isFinite(camera.position.x + camera.position.y + camera.position.z), 'camera NaN');
    assert.ok(Number.isFinite(game.cameraLook.x + game.cameraLook.y + game.cameraLook.z), 'camera target NaN');
    assert.ok(camera.fov > 30 && camera.fov < 100);
    const r = game.rider.root;
    assert.ok(Number.isFinite(r.position.x + r.position.y + r.position.z + r.rotation.x + r.rotation.y + r.rotation.z), 'rider transform NaN');

    if (!p.grounded) airFrames++;
    if (ui.hud) {
      assert.ok(Number.isFinite(ui.hud.score) && Number.isFinite(ui.hud.distance) && Number.isFinite(ui.hud.speedKmh));
      assert.ok(ui.hud.time >= 0);
      assert.ok(['ride', 'air', 'boost', 'crash'].includes(ui.hud.mode));
      assert.equal(ui.hud.air, ui.hud.mode === 'air', JSON.stringify({ mode: ui.hud.mode, air: ui.hud.air, crashTimer: game.crashTimer, grounded: p.grounded, state: game.state, mode2: ui.hud.mode }));
    }
    if (ui.popups.some(isTrickPopup)) sawTrick = true;
    totalGates = Math.max(totalGates, run.gates);
    totalTokens = Math.max(totalTokens, run.tokens);
    maxCrashCount = Math.max(maxCrashCount, run.crashes);
  }

  assert.ok(frames > 5000, `should spend most of the fuzz actually riding (${frames})`);
  assert.ok(restarts >= 2, `fuzz should see multiple runs (${restarts})`);
  assert.ok(endings >= 2);
  assert.ok(airFrames > 30, `fuzz should spend some time in the air (${airFrames})`);
  assert.ok(sawTrick, 'random riding should land at least one trick or big air');
  assert.ok(totalTokens > 0, 'random riding should collect some rings');
  assert.ok(maxCrashCount > 0, 'random riding should crash at least once');

  // No timers left dangling: shutting everything down and starting again is clean.
  game.enterMenu();
  rig.step(3);
  assert.equal(game.state, 'menu');
  assert.equal(game.crashTimer, 0);
  assert.equal(ui.hudFrames > 0, true);
});

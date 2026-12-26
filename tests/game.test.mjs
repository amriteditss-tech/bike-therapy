import test from 'node:test';
import assert from 'node:assert/strict';
import { loadGameModules, createGame } from './helpers/sim-harness.mjs';

let modules;
test.before(async () => {
  modules = await loadGameModules();
});
test.after(() => modules?.cleanup());

/** Pure-pursuit rider for driving a full race through the Game loop. */
function botDriver(game, track) {
  const wrap = (a) => ((((a + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)) - Math.PI;
  const sim = game.sim;
  const v = sim.v;
  const Ld = Math.min(45, Math.max(8, v * 1.1));
  const tp = track.posAt(sim.s + Ld, -sim.u * 0.35);
  const headingErr = wrap(Math.atan2(tp.x - sim.x, -(tp.z - sim.z)) - sim.heading);
  const dist = Math.hypot(tp.x - sim.x, tp.z - sim.z);
  const kCmd = (2 * Math.sin(headingErr)) / Math.max(1e-3, dist);
  const kFeed = track.curvatureAt(sim.s + Ld * 0.6);
  let steer = v > 2 ? ((kCmd + kFeed * 0.5) * v * v) / (9.81 * Math.atan(1.15 * 0.92)) : headingErr * 2;
  return Math.max(-1, Math.min(1, steer));
}

test('game starts in the menu (garage) state', () => {
  const g = createGame(modules);
  g.game.enterMenu();
  assert.equal(g.game.state, 'menu');
  assert.equal(g.ui.state, 'menu');
  // Garage mode was requested from the world.
  assert.deepEqual(g.world.calls.garageMode.slice(-1), [true]);
});

test('buildGarage receives the manifest and the current selection', () => {
  const g = createGame(modules);
  g.game.enterMenu();
  g.ui.buildGarage({
    bike: modules.manifest.bikes[0],
    track: modules.manifest.track,
    garage: modules.manifest.garage,
    selection: g.game.selection,
    quality: 'high',
  });
  assert.equal(g.ui.garage.bike.id, 'bmw-s1000rr-2019');
  assert.ok(g.ui.garage.bike.liveries.length >= 2);
  assert.ok(g.ui.garage.garage.setups.length >= 1);
});

test('startRace places the bike on the grid with the selected setup', () => {
  const g = createGame(modules);
  g.game.enterMenu();
  g.game.selectLivery(1);
  g.game.selectSetup('wet');
  g.game.startRace();
  assert.equal(g.game.state, 'grid');
  assert.deepEqual(g.world.calls.garageMode.slice(-1), [false]);
  assert.equal(g.world.calls.liveries.slice(-1)[0], g.game.manifest.bikes[0].liveries[1].id);
  assert.equal(g.game.sim.tune.brakeBias, modules.manifest.garage.setups.find((s) => s.id === 'wet').tune.brakeBias);
  assert.equal(g.game.sim.phase, 'grid');
  assert.equal(g.game.sim.v, 0);
});

test('grid countdown flows into racing with HUD + audio cues', () => {
  const g = createGame(modules, { laps: 1, countdown: 1.1 });
  g.game.enterMenu();
  g.game.startRace();
  let sawCountdownHud = false;
  let movedWhileGrid = false;
  for (let i = 0; i < 60 * 2 && g.game.state === 'grid'; i++) {
    g.input.throttle = true;
    // If the countdown has real margin left, the phase cannot flip this frame.
    const countdownBefore = g.game.sim.countdown;
    g.game.update(1 / 60, i / 60);
    if (countdownBefore > 0.05 && g.game.sim.v > 0.001) movedWhileGrid = true;
    if (g.ui.hud && g.ui.hud.phase === 'grid' && g.ui.hud.countdown > 0) sawCountdownHud = true;
  }
  assert.equal(g.game.state, 'racing', 'lights out');
  assert.ok(sawCountdownHud, 'countdown shown in HUD');
  assert.ok(g.audio.count('countdown') >= 1, 'countdown beeps');
  assert.ok(g.audio.count('go') === 1, 'go beep');
  assert.equal(movedWhileGrid, false, 'no creeping while grid');
});

test('throttle + fixed timestep accelerate the bike through the Game loop', () => {
  const g = createGame(modules, { laps: 1 });
  g.game.enterMenu();
  g.game.startRace();
  g.step(80); // countdown 0.05s → racing
  assert.equal(g.game.state, 'racing');
  g.input.throttle = true;
  g.step(60 * 4);
  assert.ok(g.game.sim.v > 8, `speed ${(g.game.sim.v * 3.6).toFixed(0)} km/h`);
  assert.ok(g.ui.hudFrames > 0, 'HUD pushed');
  assert.ok(g.audio.engineFrames > 0, 'engine synth fed');
  assert.ok(g.game.sim.s > 20, 'bike is moving down the straight');
  assert.ok(g.world.calls.updates > 0, 'world updated');
});

test('shifting via edge inputs changes gear exactly once', () => {
  const g = createGame(modules, { laps: 1 });
  g.game.enterMenu();
  g.game.startRace();
  g.step(10);
  g.input.pressShiftUp();
  g.step(1);
  assert.equal(g.game.sim.gear, 2);
  g.step(5);
  // Second press too early for the road speed: refused.
  g.input.pressShiftUp();
  g.step(1);
  assert.equal(g.game.sim.gear, 2, 'no triple-shift into the box');
  assert.ok(g.audio.count('shift') + g.audio.count('shiftDenied') >= 2);
});

test('pause freezes the race; resume continues; quit returns to the garage', () => {
  const g = createGame(modules, { laps: 1 });
  g.game.enterMenu();
  g.game.startRace();
  g.step(80);
  g.input.throttle = true;
  g.step(60);
  const v = g.game.sim.v;
  assert.ok(v > 3);

  g.game.pauseRace();
  assert.equal(g.game.state, 'paused');
  assert.equal(g.ui.state, 'paused');
  g.step(60);
  assert.ok(Math.abs(g.game.sim.v - v) < 1e-9, 'paused sim is frozen');
  assert.ok(g.ui.pauseStats, 'pause stats shown');

  g.game.resumeRace();
  assert.equal(g.game.state, 'racing');
  g.step(30);
  assert.ok(g.game.sim.v >= v - 0.2, 'resumed without teleporting');

  g.game.quitToMenu();
  assert.equal(g.game.state, 'menu');
  assert.deepEqual(g.world.calls.garageMode.slice(-1), [true]);
  assert.equal(g.game.sim, null);
});

test('the race camera follows the bike', () => {
  const g = createGame(modules, { laps: 1 });
  g.game.enterMenu();
  g.game.startRace();
  g.step(80);
  g.input.throttle = true;
  g.step(60 * 3);
  const cam = g.camera;
  const tlm = g.game.sim.telemetry;
  const dx = cam.position.x - tlm.x;
  const dz = cam.position.z - tlm.z;
  const dist = Math.hypot(dx, dz);
  assert.ok(dist > 1 && dist < 12, `camera sits behind the bike: ${dist.toFixed(1)} m`);
  assert.ok(cam.position.y > tlm.y, 'camera above the bike');
  assert.ok(Math.abs(cam.fov - 58) < 20);

  const label = g.game.selectCamera();
  assert.equal(label, 'CLOSE');
  g.step(5);
  const label2 = g.game.selectCamera();
  assert.equal(label2, 'ONBOARD');
  g.step(5);
  assert.equal(g.game.selectCamera(), 'CHASE');
});

test('a full race driven by the bot reaches the results screen', () => {
  const g = createGame(modules, { laps: 1, countdown: 0.05 });
  g.game.enterMenu();
  g.game.startRace();
  const track = g.track;
  let maxKmh = 0;
  let steps = 0;
  while (g.game.state !== 'over' && steps < 60 * 200) {
    g.input.throttle = false;
    const steer = botDriver(g.game, track);
    const sim = g.game.sim;
    const kMax = Math.max(
      ...Array.from({ length: 8 }, (_, i) => Math.abs(track.curvatureAt(sim.s + i * Math.max(8, sim.v)))),
    );
    const targetV = Math.min(Math.sqrt((1.15 * 9.81 * 0.92) / Math.max(1e-4, kMax)), 86);
    g.input.steer = steer;
    g.input.throttle = sim.v < targetV * 0.95;
    g.input.brake = sim.v > targetV * 1.03;
    // Shift like a human, not like a button masher.
    if (sim.rpm > 13400 && sim.gear < 6) g.input.pressShiftUp();
    if (sim.rpm < 5600 && sim.gear > 1) g.input.pressShiftDown();
    g.game.update(1 / 30, steps / 30);
    maxKmh = Math.max(maxKmh, sim.telemetry.speedKmh);
    steps++;
  }
  assert.equal(g.game.state, 'over', 'race finished');
  assert.equal(g.ui.state, 'over');
  assert.ok(g.endings.length === 1, 'onRunEnd fired once');
  const summary = g.endings[0];
  assert.ok(summary.bestLap > 60 && summary.bestLap < 220, `best lap ${summary.bestLap}`);
  assert.ok(summary.topSpeedKmh > 150, `top speed ${summary.topSpeedKmh}`);
  assert.equal(summary.crashes, g.game._crashes);
  assert.ok(g.ui.summary, 'results shown');
  assert.ok(g.audio.count('finish') === 1);
  assert.ok(maxKmh > 180, `race top speed ${maxKmh.toFixed(0)}`);
});

test('livery and lap selection persist through the Game API', () => {
  const g = createGame(modules);
  g.game.enterMenu();
  const livery = g.game.selectLivery(2);
  assert.equal(livery.id, modules.manifest.bikes[0].liveries[2].id);
  assert.deepEqual(g.world.calls.liveries.slice(-1), [livery.id]);
  assert.equal(g.game.selectLivery(9).id, modules.manifest.bikes[0].liveries[0].id, 'wraps around');
  const setup = g.game.selectSetup('top');
  assert.equal(setup.id, 'top');
  g.game.selection.laps = 5;
  g.game.startRace();
  assert.equal(g.game.sim.laps, 5);
  assert.equal(g.game.sim.tune.gearBias, modules.manifest.garage.setups.find((s) => s.id === 'top').tune.gearBias);
});

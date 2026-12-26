import test from 'node:test';
import assert from 'node:assert/strict';
import { loadGameModules } from './helpers/sim-harness.mjs';

let modules;
test.before(async () => {
  modules = await loadGameModules();
});
test.after(() => modules?.cleanup());

/**
 * Builds a stand-in S1000RR with the real model's node names, pivots and
 * transforms (mesh nodes 89–92 carry wheel-centre translations, etc).
 */
function buildFakeBike(THREE) {
  const scene = new THREE.Group();
  const mat = (name) => new THREE.MeshStandardMaterial({ name });
  const mesh = (name, material, geo) => {
    const o = new THREE.Mesh(geo || new THREE.BoxGeometry(0.1, 0.1, 0.1), mat(material));
    o.name = name;
    o.userData.name = name;
    return o;
  };
  const empty = (name, pos) => {
    const o = new THREE.Group();
    o.name = name;
    o.userData.name = name;
    if (pos) o.position.set(...pos);
    return o;
  };
  const root = empty('bmws19');
  scene.add(root);
  const fwPos = [0.000335, -0.22999, -0.75969];
  const rwPos = [-0.024807, -0.19419, 0.75645];
  const wheelGeo = new THREE.CylinderGeometry(0.3, 0.3, 0.12, 16);
  for (const [name, m, pos] of [
    ['wheel_lf.child', 'rim', fwPos],
    ['wheel_lf.child.001', 'tire', fwPos],
    ['wheel_lr.child', 'rim', rwPos],
    ['wheel_lr.child.001', 'tire', rwPos],
  ]) {
    const w = mesh(name, m, wheelGeo);
    w.position.set(...pos);
    root.add(w);
  }
  root.add(
    mesh('bodyshell', 'Material.002', new THREE.BoxGeometry(0.4, 0.4, 1.4)),
    mesh('forks_u', 'Material.006'),
    mesh('forks_l', 'Material.006'),
    mesh('handlebars', 'hand'),
    mesh('bikedisc_f', 'disk'),
    mesh('bikedisc_r', 'disk'),
    mesh('misc_f.003', 'vehicle_generic_glasswindows2'),
    mesh('headlight_l', 'lights_f'),
    mesh('taillight_l', 'light_t'),
    mesh('ex_1', 'ex_1'),
    mesh('misc_e', 'vehicle_licenseplate'),
    mesh('dials', 'script_rt_dials_race'),
    empty('wheel_lf', fwPos),
    empty('wheel_lr', rwPos),
    empty('swingarm', [0, -0.1, 0.1]),
  );
  const swingMesh = mesh('swingarm', 'Material.005', new THREE.BoxGeometry(0.1, 0.1, 0.5));
  swingMesh.position.set(0, -0.1, 0.45);
  root.add(swingMesh);
  return scene;
}

test('ModelRig upgrades materials into physical PBR kinds', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const ModelRig = rigModule.ModelRig;
  const scene = buildFakeBike(THREE);
  const bikeSpec = manifest.bikes[0];
  const rig = new ModelRig(scene, bikeSpec, { maxAnisotropy: 16, quality: 'high' });

  const paint = rig.materials.byKind.paint;
  assert.ok(paint.length >= 1);
  for (const m of paint) {
    assert.ok(m.clearcoat >= 0.9, 'paint gets clearcoat');
    assert.ok(m.clearcoatRoughness <= 0.08);
  }
  const glass = rig.materials.byKind.glass[0];
  assert.equal(glass.transparent, true);
  assert.equal(glass.ior, 1.5);
  const disc = rig.materials.byKind.brakeDisc[0];
  assert.equal(disc.emissiveIntensity, 0);
  const exhaust = rig.materials.byKind.exhaust[0];
  assert.ok(exhaust.onBeforeCompile, 'heat shader attached');
  assert.equal(exhaust.customProgramCacheKey(), 'ridgeline-exhaust-heat-v2');
  const chrome = rig.materials.byName.get('hand');
  assert.ok(chrome.anisotropy > 0, 'brushed metal is anisotropic');
  assert.ok(rig.materials.headlight && rig.materials.headlight.emissiveIntensity > 1);
  assert.ok(rig.materials.taillight);
});

test('ModelRig grounds the bike and reports metre dimensions', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  assert.ok(rig.bounds.min.y >= -0.01, `grounded at ${rig.bounds.min.y}`);
  assert.ok(rig.size.z > 1.8 && rig.size.z < 2.4, `length ${rig.size.z.toFixed(2)} m`);
  assert.ok(rig.wheelCenters.front.radius > 0.25);
  assert.ok(rig.wheelCenters.rear.z > rig.wheelCenters.front.z, 'front is -Z, rear +Z');
});

test('wheels spin on pivots without wandering off their axles', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  assert.ok(rig.parts.wheels.front.length === 2, `front pivots ${rig.parts.wheels.front.length}`);
  assert.ok(rig.parts.wheels.rear.length === 2);

  const before = rig.parts.wheels.front.map((p) => p.getWorldPosition(new THREE.Vector3()).clone());
  const quatBefore = rig.parts.wheels.front[0].quaternion.clone();
  rig.root.updateMatrixWorld(true);
  for (let i = 0; i < 60; i++) rig.update(1 / 60, { speed: 40 });
  assert.ok(rig.parts.wheels.front[0].quaternion.angleTo(quatBefore) > 0.01, 'wheel spins (quaternion)');
  rig.root.updateMatrixWorld(true);
  rig.parts.wheels.front.forEach((p, i) => {
    const after = p.getWorldPosition(new THREE.Vector3());
    assert.ok(before[i].distanceTo(after) < 1e-3, `pivot ${i} stayed on its axle`);
  });
});

test('steering assembly hinges at the headstock and forks telescope', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  const steerNames = rig.parts.steeringNodes.map((n) => n.name);
  assert.ok(steerNames.includes('forks_u'), 'forks steer');
  assert.ok(steerNames.includes('handlebars'), 'bars steer');
  assert.ok(steerNames.includes('bikedisc_f'), 'front disc steers');
  assert.ok(steerNames.includes('misc_f.003'), 'windscreen steers');
  assert.ok(!steerNames.includes('bodyshell'), 'frame does not steer');

  rig.update(0.016, { speed: 10, steerAngle: 0.25 });
  assert.ok(Math.abs(rig.steerInner.rotation.y + 0.25) < 1e-6, 'steer right turns the bars');

  rig.update(0.016, { speed: 0, steerAngle: 0, forkTravel: 0.06 });
  assert.ok(Math.abs(rig.forkLower.position.y - 0.06) < 1e-6, 'forks compress');
  const lowerNames = rig.parts.forkLowerNodes.map((n) => n.name);
  assert.ok(lowerNames.includes('forks_l') && lowerNames.includes('bikedisc_f'));
  assert.ok(!lowerNames.includes('forks_u'), 'uppers stay fixed to the steering axis');
});

test('swingarm pivots around the authored empty', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  assert.deepEqual(
    rig.swingPivot.position.toArray().map((v) => +v.toFixed(2)),
    [0, -0.1, 0.1],
    'pivot sits on the swingarm empty',
  );
  rig.update(0.016, { rearTravel: 0.05, speed: 0 });
  assert.ok(rig.swingPivot.rotation.x < 0, 'squat rotates the swingarm');
});

test('brake discs glow under load and fade with the discs' + ' temperature', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  rig.update(0.016, { speed: 30, discTempF: 1.0, discTempR: 0.2 });
  const intensities = rig.materials.brakeDisc.map((m) => m.emissiveIntensity);
  assert.ok(intensities.every((v) => v > 0), 'rotors glow');
  rig.update(0.016, { speed: 0, discTempF: 0, discTempR: 0 });
  assert.ok(rig.materials.brakeDisc.every((m) => m.emissiveIntensity === 0), 'and cool down');
});

test('liveries tint the paint, exhaust heat responds to telemetry', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  const livery = manifest.bikes[0].liveries[0];
  rig.setLivery(livery);
  const paint = rig.materials.byKind.paint[0];
  assert.equal('#' + paint.color.getHexString(), livery.paint);

  for (let i = 0; i < 30; i++) rig.update(1 / 30, { speed: 0, engineTemp: 0.9, rpm: 12000, engineOn: true });
  assert.ok(rig.exhaustUniforms.uHeat.value > 0.4, `heat ${rig.exhaustUniforms.uHeat.value}`);
  assert.ok(rig.exhaustUniforms.uHeatTime.value > 0.4);
});

test('brake lever brightens the tail light and ignition dims the lights', () => {
  const { THREE, rig: rigModule, manifest } = modules;
  const rig = new rigModule.ModelRig(buildFakeBike(THREE), manifest.bikes[0]);
  rig.update(0.016, { speed: 0, brake: 1, engineOn: true });
  const braking = rig.materials.taillight.emissiveIntensity;
  rig.update(0.016, { speed: 0, brake: 0, engineOn: true });
  assert.ok(rig.materials.taillight.emissiveIntensity < braking, 'tail dims when the lever is released');
  rig.update(0.016, { speed: 0, brake: 0, engineOn: false });
  assert.ok(rig.materials.headlight.emissiveIntensity < 0.5, 'headlight dies with the engine');
});

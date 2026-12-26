import * as THREE from 'three';
import { clamp, lerp } from './track.js';

/**
 * Procedural road-race rider.
 *
 * The S1000RR model ships without a rider, so this builds one from primitives
 * with basic "IK": limbs are tubes whose endpoints (hips, shoulders, grips,
 * knees, feet) are recomputed every frame from speed, lean and braking, then
 * the tubes are stretched between them. Hands stay locked to the grips and
 * the body hangs off into corners.
 *
 * Space: the rider is a child of the bike group (ground = y 0, front = -Z).
 */

const Y_AXIS = new THREE.Vector3(0, 1, 0);

// Authored joint positions in bike space (metres), measured off the S1000RR.
const GRIP_L = [-0.3, 0.925, -0.39];
const GRIP_R = [0.3, 0.925, -0.39];
const HIP = [0, 1.02, 0.3];
const PEG_L = [-0.17, 0.45, 0.18];
const PEG_R = [0.17, 0.45, 0.18];

const leatherMat = () => new THREE.MeshPhysicalMaterial({
  color: 0x191b21,
  roughness: 0.52,
  metalness: 0.06,
  clearcoat: 0.35,
  clearcoatRoughness: 0.32,
  envMapIntensity: 0.8,
});

export class Rider {
  constructor({ accent = '#1c69d4' } = {}) {
    this.group = new THREE.Group();
    this.group.name = 'Rider';

    this.suit = leatherMat();
    this.accentMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color(accent),
      roughness: 0.42,
      metalness: 0.1,
      clearcoat: 0.8,
      clearcoatRoughness: 0.14,
      envMapIntensity: 1.0,
    });
    this.helmetMat = new THREE.MeshPhysicalMaterial({
      color: 0xe8eef2,
      roughness: 0.16,
      metalness: 0.12,
      clearcoat: 1.0,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.3,
    });
    this.visorMat = new THREE.MeshPhysicalMaterial({
      color: 0x0c1013,
      roughness: 0.08,
      metalness: 0.6,
      clearcoat: 1.0,
      clearcoatRoughness: 0.04,
      envMapIntensity: 1.6,
    });
    this._geos = [];
    this._mats = [this.suit, this.accentMat, this.helmetMat, this.visorMat];

    // Torso + head
    this.torso = this._capsule(0.14, 0.3, this.suit);
    this.chest = this._capsule(0.145, 0.16, this.accentMat);
    this.head = new THREE.Mesh(this._geo(new THREE.SphereGeometry(0.108, 20, 14)), this.helmetMat);
    this.visor = new THREE.Mesh(this._geo(new THREE.SphereGeometry(0.109, 20, 12, 0, Math.PI * 2, 0.95, 0.55)), this.visorMat);
    this.head.add(this.visor);
    for (const m of [this.torso, this.chest, this.head]) {
      m.castShadow = true;
      this.group.add(m);
    }

    // Limbs: shoulder→elbow→grip, hip→knee→foot
    this.limbs = {
      upperL: this._limb(0.045, this.suit),
      upperR: this._limb(0.045, this.suit),
      foreL: this._limb(0.038, this.suit),
      foreR: this._limb(0.038, this.suit),
      thighL: this._limb(0.06, this.suit),
      thighR: this._limb(0.06, this.suit),
      shinL: this._limb(0.042, this.suit),
      shinR: this._limb(0.042, this.suit),
    };
    for (const limb of Object.values(this.limbs)) this.group.add(limb);

    this._a = new THREE.Vector3();
    this._b = new THREE.Vector3();
    this._d = new THREE.Vector3();
  }

  _geo(g) {
    this._geos.push(g);
    return g;
  }

  _capsule(radius, length, mat) {
    return new THREE.Mesh(this._geo(new THREE.CapsuleGeometry(radius, length, 6, 12)), mat);
  }

  _limb(radius, mat) {
    const m = this._capsule(radius, 0.12, mat);
    m.castShadow = true;
    m.userData.len = radius;
    return m;
  }

  setAccent(accent) {
    if (accent) this.accentMat.color.set(accent);
  }

  /** Points a limb mesh from `a` to `b` (arrays [x,y,z]). */
  _stretch(mesh, a, b, bulge = 1) {
    this._a.set(a[0], a[1], a[2]);
    this._b.set(b[0], b[1], b[2]);
    this._d.subVectors(this._b, this._a);
    const len = this._d.length();
    if (len > 1e-5) {
      mesh.scale.set(bulge, Math.max(0.01, len / (mesh.userData.len * 2 + 0.24)), bulge);
      mesh.quaternion.setFromUnitVectors(Y_AXIS, this._d.normalize());
    }
    mesh.position.copy(this._a).addScaledVector(this._d, 0);
    mesh.position.lerpVectors(this._a, this._b, 0.5);
  }

  /**
   * @param {number} dt
   * @param {object} tlm telemetry { speed, lean, throttle, brake, crashed }
   */
  update(dt, tlm = {}) {
    const speed = tlm.speed ?? 0;
    const lean = clamp(tlm.lean ?? 0, -0.95, 0.95);
    const throttle = tlm.throttle ?? 0;
    const brake = tlm.brake ?? 0;
    const crashed = Boolean(tlm.crashed);

    // Tuck deepens with speed under power; sit up under braking.
    const tuck = crashed ? 0.15 : clamp((speed - 18) / 45, 0, 1) * (0.45 + 0.55 * throttle) * (1 - 0.5 * brake);
    const hang = crashed ? lean * 1.35 : lean * 0.85;

    // Head hang-off is worth more than hip shift at full lean.
    const hipX = hang * 0.07;
    const shX = hang * 0.16;
    const headX = hang * 0.24;

    const hip = [HIP[0] + hipX, HIP[1] - tuck * 0.05, HIP[2] - tuck * 0.02];
    const shoulder = [
      shX,
      lerp(1.24, 1.1, tuck) + brake * 0.04,
      lerp(-0.08, -0.24, tuck) - brake * 0.05,
    ];
    const head = [headX, shoulder[1] + 0.15 - tuck * 0.03, shoulder[2] - 0.09];

    // Torso: hips → shoulders.
    this._stretch(this.torso, hip, shoulder, 1.06);
    this._stretch(this.chest, [
      lerp(hip[0], shoulder[0], 0.72),
      lerp(hip[1], shoulder[1], 0.72),
      lerp(hip[2], shoulder[2], 0.72),
    ], [
      lerp(hip[0], shoulder[0], 0.34),
      lerp(hip[1], shoulder[1], 0.34),
      lerp(hip[2], shoulder[2], 0.34),
    ], 1.12);
    this.head.position.set(head[0], head[1], head[2]);
    this.head.rotation.set(0.12 + tuck * 0.35, -lean * 0.35, lean * 0.12);

    // Arms: shoulder → elbow → grips (locked).
    for (const side of [-1, 1]) {
      const grip = side < 0 ? GRIP_L : GRIP_R;
      const elbow = [
        lerp(shoulder[0] + side * 0.17, grip[0], 0.52),
        lerp(shoulder[1] - 0.02, grip[1], 0.55) + brake * 0.02,
        lerp(shoulder[2] - side * 0.02, grip[2], 0.5),
      ];
      this._stretch(side < 0 ? this.limbs.upperL : this.limbs.upperR, [
        shoulder[0] + side * 0.16, shoulder[1], shoulder[2],
      ], elbow);
      this._stretch(side < 0 ? this.limbs.foreL : this.limbs.foreR, elbow, grip);
    }

    // Legs: hip → knee → pegs. Inside knee slides out at lean.
    const kneeOut = clamp(Math.abs(lean) * 0.55, 0, 0.3) * Math.sign(lean || 1);
    for (const side of [-1, 1]) {
      const peg = side < 0 ? PEG_L : PEG_R;
      const out = (side === Math.sign(lean || 1) ? kneeOut : kneeOut * 0.3) * side;
      const knee = [
        hip[0] + side * 0.1 + out,
        lerp(hip[1], peg[1], 0.55) + 0.04 - tuck * 0.05,
        lerp(hip[2], peg[2], 0.35) - tuck * 0.08,
      ];
      this._stretch(side < 0 ? this.limbs.thighL : this.limbs.thighR, [
        hip[0] + side * 0.09, hip[1] - 0.02, hip[2] - 0.02,
      ], knee, 1.15);
      this._stretch(side < 0 ? this.limbs.shinL : this.limbs.shinR, knee, peg);
    }
  }

  dispose() {
    for (const g of this._geos) g.dispose();
    for (const m of this._mats) m.dispose();
  }
}

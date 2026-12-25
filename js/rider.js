import * as THREE from 'three';

const TAU = Math.PI * 2;
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const _dir = new THREE.Vector3();

/** Linear interpolation helper used only inside the rider animation. */
function dampValue(current, target, lambda, dt) {
  return current + (target - current) * (1 - Math.exp(-lambda * dt));
}

function material(color, extra = {}) {
  return new THREE.MeshStandardMaterial({
    color,
    roughness: 0.66,
    metalness: 0.04,
    flatShading: true,
    ...extra,
  });
}

/** A static tube between two local-space points. */
function tubeBetween(a, b, radius, mat, radialSegments = 6) {
  const start = new THREE.Vector3(...a);
  const end = new THREE.Vector3(...b);
  const delta = new THREE.Vector3().subVectors(end, start);
  const len = delta.length();
  const geo = new THREE.CylinderGeometry(radius, radius, len, radialSegments, 1);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.copy(start).addScaledVector(delta, 0.5);
  mesh.quaternion.setFromUnitVectors(Y_AXIS, delta.normalize());
  mesh.castShadow = true;
  return mesh;
}

/** Unit-height cylinder that can be stretched/aimed between two points. */
function segmentBetween(a, b, unitGeo, mat, castShadow = true) {
  const mesh = new THREE.Mesh(unitGeo, mat);
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  return mesh;
}

function aimSegment(mesh, a, b) {
  _dir.subVectors(b, a);
  const len = Math.max(0.001, _dir.length());
  mesh.position.copy(a).addScaledVector(_dir, 0.5);
  _dir.divideScalar(len);
  mesh.quaternion.setFromUnitVectors(Y_AXIS, _dir);
  mesh.scale.set(1, len, 1);
}

export class Rider {
  constructor() {
    this.root = new THREE.Group();
    this.root.name = 'Rider';
    this.root.rotation.order = 'YXZ';

    this.body = new THREE.Group();
    this.root.add(this.body);

    this.wheelSpin = 0;
    this.crankAngle = 0.6;
    this.steerVisual = 0;
    this.legLengthUpper = 0.43;
    this.legLengthLower = 0.45;
    this.bb = new THREE.Vector3(0, 0.45, 0.1);
    this.crankRadius = 0.205;

    this._buildMaterials();
    this._buildBike();
    this._buildRider();
    this._poseLegs();
    this._applyShadows();

    this.root.traverse((obj) => {
      if (obj.isMesh) {
        obj.frustumCulled = true;
      }
    });
  }

  _buildMaterials() {
    this.m = {
      frame: material(0xff642b, { roughness: 0.38, metalness: 0.25 }),
      frameDark: material(0x2a3138, { roughness: 0.58, metalness: 0.2 }),
      cream: material(0xf4e7cf, { roughness: 0.6 }),
      tire: material(0x14181b, { roughness: 0.94 }),
      rim: material(0xc2ccd3, { roughness: 0.28, metalness: 0.8 }),
      spoke: material(0xd8dfe3, { roughness: 0.35, metalness: 0.75 }),
      steel: material(0x8e9aa3, { roughness: 0.36, metalness: 0.7 }),
      saddle: material(0x2b2521, { roughness: 0.85 }),
      jacket: material(0x0d7c86, { roughness: 0.72 }),
      jacketDark: material(0x095861, { roughness: 0.76 }),
      pants: material(0x26333d, { roughness: 0.82 }),
      pantsLight: material(0x334450, { roughness: 0.82 }),
      pack: material(0xf0ae3c, { roughness: 0.8 }),
      packDark: material(0xbd7a1f, { roughness: 0.84 }),
      packStrap: material(0x353e46, { roughness: 0.85 }),
      helmet: material(0xf5e9d3, { roughness: 0.5 }),
      helmetStripe: material(0xff642b, { roughness: 0.45 }),
      skin: material(0xc98f6b, { roughness: 0.82 }),
      dark: material(0x1b2228, { roughness: 0.62 }),
      lens: material(0x16384b, { roughness: 0.16, metalness: 0.55 }),
      pad: material(0xf0a43c, { roughness: 0.8 }),
      reflector: material(0xffb238, { roughness: 0.35, emissive: 0x6b3a00, emissiveIntensity: 0.5 }),
    };
  }

  _wheel() {
    const g = new THREE.Group();
    const m = this.m;

    const tire = new THREE.Mesh(new THREE.TorusGeometry(0.33, 0.078, 7, 20).rotateY(Math.PI / 2), m.tire);
    tire.castShadow = true;
    g.add(tire);

    const rim = new THREE.Mesh(new THREE.TorusGeometry(0.263, 0.024, 6, 20).rotateY(Math.PI / 2), m.rim);
    rim.castShadow = true;
    g.add(rim);

    const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.058, 0.058, 0.17, 10).rotateZ(Math.PI / 2), m.steel);
    hub.castShadow = true;
    g.add(hub);

    // Four diameters = eight spokes in the YZ plane.
    for (let i = 0; i < 4; i++) {
      const spoke = new THREE.Mesh(new THREE.CylinderGeometry(0.009, 0.009, 0.52, 4), m.spoke);
      spoke.rotation.x = (i * Math.PI) / 4 + 0.18;
      g.add(spoke);
    }

    // Cassette / disc rotor and a bright reflector that makes wheel spin legible.
    const rotor = new THREE.Mesh(new THREE.CylinderGeometry(0.115, 0.115, 0.018, 12).rotateZ(Math.PI / 2), m.steel);
    rotor.position.x = 0.07;
    g.add(rotor);

    const reflector = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.075, 0.03), m.reflector);
    reflector.position.set(0, 0.19, 0);
    g.add(reflector);

    return g;
  }

  _buildBike() {
    const m = this.m;
    const body = this.body;
    const R = 0.408;

    const RA = [0, R, 0.64];
    const FA = [0, R, -0.68];
    const BB = [0, 0.45, 0.1];
    const ST = [0, 1.03, 0.32];
    const HTl = [0, 0.9, -0.44];
    const HTt = [0, 1.075, -0.385];

    // Main triangle.
    body.add(tubeBetween(BB, HTl, 0.047, m.frame, 7));
    body.add(tubeBetween([0, 0.985, 0.3], [0, 1.055, -0.365], 0.04, m.frame, 7));
    body.add(tubeBetween(BB, ST, 0.047, m.frame, 7));
    body.add(tubeBetween(HTl, HTt, 0.056, m.frameDark, 7));

    // Rear triangle.
    for (const sx of [-1, 1]) {
      const x = sx * 0.068;
      const xr = sx * 0.072;
      body.add(tubeBetween([x, BB[1], BB[2]], [xr, RA[1], RA[2]], 0.03, m.frame, 6));
      body.add(tubeBetween([sx * 0.05, ST[1] - 0.04, ST[2]], [xr, RA[1] + 0.02, RA[2]], 0.028, m.frame, 6));
    }

    // Seat post and saddle.
    body.add(tubeBetween(ST, [0, 1.08, 0.333], 0.028, m.frameDark, 6));
    const saddle = new THREE.Mesh(new THREE.BoxGeometry(0.23, 0.06, 0.33), m.saddle);
    saddle.position.set(0, 1.105, 0.34);
    saddle.rotation.x = -0.07;
    saddle.castShadow = true;
    body.add(saddle);
    const nose = new THREE.Mesh(new THREE.BoxGeometry(0.105, 0.055, 0.18), m.saddle);
    nose.position.set(0, 1.095, 0.235);
    nose.castShadow = true;
    body.add(nose);

    // Rear wheel.
    this.rearWheel = this._wheel();
    this.rearWheel.position.set(...RA);
    body.add(this.rearWheel);

    // Rear derailleur + cassette hint.
    const derailleur = new THREE.Mesh(new THREE.BoxGeometry(0.055, 0.14, 0.09), m.frameDark);
    derailleur.position.set(0.115, 0.33, 0.58);
    derailleur.rotation.x = 0.3;
    derailleur.castShadow = true;
    body.add(derailleur);

    // Front assembly pivots around the head tube for a subtle steering animation.
    this.steerPivot = new THREE.Group();
    this.steerPivot.position.set(0, 0.99, -0.42);
    body.add(this.steerPivot);

    const pivot = this.steerPivot.position;
    const rel = (p) => [p[0] - pivot.x, p[1] - pivot.y, p[2] - pivot.z];

    // Suspension fork: cream uppers, dark lowers.
    for (const sx of [-1, 1]) {
      const x = sx * 0.085;
      const crown = [x, 0.905, -0.435];
      const mid = [x, 0.635, -0.575];
      const axle = [x, R, -0.68];
      this.steerPivot.add(tubeBetween(rel(crown), rel(mid), 0.036, m.cream, 6));
      this.steerPivot.add(tubeBetween(rel(mid), rel(axle), 0.041, m.frameDark, 6));
    }
    const forkCrown = new THREE.Mesh(new THREE.BoxGeometry(0.27, 0.06, 0.09), m.frameDark);
    forkCrown.position.set(...rel([0, 0.905, -0.438]));
    forkCrown.castShadow = true;
    this.steerPivot.add(forkCrown);

    // Stem + handlebar + grips.
    this.steerPivot.add(tubeBetween(rel([0, 1.06, -0.39]), rel([0, 1.18, -0.46]), 0.033, m.frameDark, 6));
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.023, 0.023, 0.68, 7).rotateZ(Math.PI / 2), m.frameDark);
    bar.position.set(...rel([0, 1.19, -0.475]));
    bar.castShadow = true;
    this.steerPivot.add(bar);
    for (const sx of [-1, 1]) {
      const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.036, 0.036, 0.14, 8).rotateZ(Math.PI / 2), m.frame);
      grip.position.set(...rel([sx * 0.3, 1.19, -0.475]));
      grip.castShadow = true;
      this.steerPivot.add(grip);
    }

    // Front wheel.
    this.frontWheel = this._wheel();
    this.frontWheel.position.set(...rel(FA));
    this.steerPivot.add(this.frontWheel);

    // Front number plate, visible from the side and in the menu beauty shots.
    const plate = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.19, 0.025), m.cream);
    plate.position.set(...rel([0, 0.985, -0.565]));
    plate.rotation.x = -0.12;
    plate.castShadow = true;
    this.steerPivot.add(plate);
    const plateStripe = new THREE.Mesh(new THREE.BoxGeometry(0.252, 0.055, 0.03), m.frame);
    plateStripe.position.set(...rel([0, 1.015, -0.57]));
    plateStripe.rotation.x = -0.12;
    this.steerPivot.add(plateStripe);

    // Crank set: rotates around the bottom bracket.
    this.crank = new THREE.Group();
    this.crank.position.set(...BB);
    body.add(this.crank);

    const axle = new THREE.Mesh(new THREE.CylinderGeometry(0.042, 0.042, 0.29, 8).rotateZ(Math.PI / 2), m.steel);
    axle.castShadow = true;
    this.crank.add(axle);

    const chainring = new THREE.Mesh(new THREE.CylinderGeometry(0.145, 0.145, 0.022, 18).rotateZ(Math.PI / 2), m.steel);
    chainring.position.x = 0.085;
    chainring.castShadow = true;
    this.crank.add(chainring);
    for (let i = 0; i < 3; i++) {
      const spider = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.25, 0.022), m.frameDark);
      spider.position.x = 0.099;
      spider.rotation.x = (i * Math.PI) / 3;
      this.crank.add(spider);
    }

    // Left arm points +Y, right arm points -Y at angle zero.
    const armGeo = new THREE.BoxGeometry(0.042, 0.2, 0.052);
    const pedalGeo = new THREE.BoxGeometry(0.125, 0.032, 0.095);
    for (const sx of [-1, 1]) {
      const arm = new THREE.Mesh(armGeo, m.frameDark);
      arm.position.set(sx * 0.12, -sx * 0.1, 0);
      arm.castShadow = true;
      this.crank.add(arm);
      const pedal = new THREE.Mesh(pedalGeo, m.dark);
      pedal.position.set(sx * 0.165, -sx * this.crankRadius, 0);
      pedal.castShadow = true;
      this.crank.add(pedal);
    }

    // Small chain hint (non-animated).
    const chainTop = new THREE.Mesh(new THREE.BoxGeometry(0.02, 0.022, 0.52), m.steel);
    chainTop.position.set(0.095, 0.57, 0.37);
    chainTop.rotation.x = 0.075;
    body.add(chainTop);
  }

  _buildRider() {
    const m = this.m;
    const body = this.body;

    // Pelvis / hips.
    const pelvis = new THREE.Mesh(new THREE.CapsuleGeometry(0.125, 0.15, 3, 8), m.pants);
    pelvis.rotation.x = Math.PI / 2;
    pelvis.position.set(0, 1.19, 0.215);
    pelvis.scale.set(1.25, 1, 0.95);
    pelvis.castShadow = true;
    body.add(pelvis);

    const belt = new THREE.Mesh(new THREE.BoxGeometry(0.29, 0.055, 0.2), m.pad);
    belt.position.set(0, 1.235, 0.235);
    belt.rotation.x = -0.62;
    belt.castShadow = true;
    body.add(belt);

    // Torso group leaning forward over the bars.
    this.torso = new THREE.Group();
    this.torso.position.set(0, 1.47, 0.035);
    this.torso.rotation.x = -0.62;
    body.add(this.torso);

    const chest = new THREE.Mesh(new THREE.CapsuleGeometry(0.175, 0.34, 4, 8), m.jacket);
    chest.scale.set(1.12, 1, 0.86);
    chest.castShadow = true;
    this.torso.add(chest);

    // A cream chest stripe on both sides of the jacket.
    for (const sx of [-1, 1]) {
      const stripe = new THREE.Mesh(new THREE.BoxGeometry(0.035, 0.34, 0.08), m.cream);
      stripe.position.set(sx * 0.145, 0.02, 0.105);
      stripe.castShadow = true;
      this.torso.add(stripe);
    }

    // Backpack — the hero detail from the chase camera.
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.29, 0.36, 0.15), m.pack);
    pack.position.set(0, 0.02, 0.215);
    pack.castShadow = true;
    this.torso.add(pack);
    const packTop = new THREE.Mesh(new THREE.CylinderGeometry(0.068, 0.068, 0.27, 8).rotateZ(Math.PI / 2), m.packDark);
    packTop.position.set(0, 0.205, 0.235);
    packTop.castShadow = true;
    this.torso.add(packTop);
    const pocket = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.15, 0.055), m.packDark);
    pocket.position.set(0, -0.075, 0.308);
    pocket.castShadow = true;
    this.torso.add(pocket);
    for (const sx of [-1, 1]) {
      const strap = new THREE.Mesh(new THREE.BoxGeometry(0.038, 0.31, 0.025), m.packStrap);
      strap.position.set(sx * 0.085, 0.03, 0.325);
      this.torso.add(strap);
    }
    const zip = new THREE.Mesh(new THREE.BoxGeometry(0.013, 0.2, 0.018), m.packStrap);
    zip.position.set(0, 0.075, 0.322);
    this.torso.add(zip);

    // Neck + head + helmet.
    const neck = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.085, 0.16, 7), m.skin);
    neck.position.set(0, 1.79, -0.185);
    neck.rotation.x = -0.35;
    neck.castShadow = true;
    body.add(neck);

    this.head = new THREE.Group();
    this.head.position.set(0, 1.965, -0.225);
    body.add(this.head);

    const face = new THREE.Mesh(new THREE.IcosahedronGeometry(0.126, 1), m.skin);
    face.position.set(0, -0.055, -0.065);
    face.scale.set(0.92, 1, 1.0);
    face.castShadow = true;
    this.head.add(face);

    const helmet = new THREE.Mesh(new THREE.IcosahedronGeometry(0.182, 1), m.helmet);
    helmet.scale.set(1.02, 0.95, 1.1);
    helmet.position.set(0, 0.035, 0.012);
    helmet.castShadow = true;
    this.head.add(helmet);

    const helmetStripe = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.055, 0.36), m.helmetStripe);
    helmetStripe.position.set(0, 0.194, -0.006);
    helmetStripe.castShadow = true;
    this.head.add(helmetStripe);

    const helmetBack = new THREE.Mesh(new THREE.BoxGeometry(0.085, 0.12, 0.04), m.helmetStripe);
    helmetBack.position.set(0, 0.045, 0.205);
    helmetBack.rotation.x = 0.2;
    this.head.add(helmetBack);

    const peak = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.03, 0.14), m.helmetStripe);
    peak.position.set(0, 0.11, -0.17);
    peak.rotation.x = 0.18;
    peak.castShadow = true;
    this.head.add(peak);

    const goggles = new THREE.Mesh(new THREE.BoxGeometry(0.205, 0.072, 0.055), m.lens);
    goggles.position.set(0, -0.022, -0.186);
    goggles.castShadow = true;
    this.head.add(goggles);
    const goggleStrap = new THREE.Mesh(new THREE.TorusGeometry(0.15, 0.017, 5, 14), m.dark);
    goggleStrap.rotation.x = Math.PI / 2;
    goggleStrap.position.set(0, -0.02, 0.0);
    goggleStrap.scale.set(1.03, 1.12, 1);
    this.head.add(goggleStrap);

    // Arms: relaxed "attack" position, hands on the grips.
    for (const sx of [-1, 1]) {
      const shoulder = [sx * 0.2, 1.655, -0.12];
      const elbow = [sx * 0.315, 1.445, -0.3];
      const hand = [sx * 0.3, 1.215, -0.475];
      const shoulderPad = new THREE.Mesh(new THREE.IcosahedronGeometry(0.09, 1), m.jacket);
      shoulderPad.position.set(...shoulder);
      shoulderPad.castShadow = true;
      body.add(shoulderPad);
      body.add(tubeBetween(shoulder, elbow, 0.068, m.jacket, 7));
      const elbowPad = new THREE.Mesh(new THREE.IcosahedronGeometry(0.075, 1), m.jacketDark);
      elbowPad.position.set(...elbow);
      elbowPad.castShadow = true;
      body.add(elbowPad);
      body.add(tubeBetween(elbow, hand, 0.054, m.jacket, 7));
      const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.07, 7), m.cream);
      cuff.position.set(sx * 0.302, 1.27, -0.445);
      cuff.rotation.x = Math.PI / 2 - 0.35;
      body.add(cuff);
      const glove = new THREE.Mesh(new THREE.IcosahedronGeometry(0.075, 1), m.dark);
      glove.position.set(...hand);
      glove.scale.set(0.95, 0.9, 1.15);
      glove.castShadow = true;
      body.add(glove);
    }

    // Dynamic legs (two-bone IK toward the pedals).
    this.unitLegGeoUpper = new THREE.CylinderGeometry(0.088, 0.078, 1, 7);
    this.unitLegGeLower = new THREE.CylinderGeometry(0.07, 0.062, 1, 7);
    this.legs = [-1, 1].map((sx) => {
      const upper = segmentBetween(null, null, this.unitLegGeoUpper, m.pants);
      const lower = segmentBetween(null, null, this.unitLegGeLower, m.pantsLight);
      const kneePad = new THREE.Mesh(new THREE.IcosahedronGeometry(0.092, 1), m.pad);
      kneePad.castShadow = true;
      kneePad.scale.set(0.95, 1.05, 0.9);
      const shoe = new THREE.Mesh(new THREE.BoxGeometry(0.115, 0.082, 0.265), m.cream);
      shoe.castShadow = true;
      const sole = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.025, 0.27), m.dark);
      sole.castShadow = true;
      const hipPad = new THREE.Mesh(new THREE.IcosahedronGeometry(0.095, 1), m.pants);
      hipPad.position.set(sx * 0.13, 1.185, 0.215);
      hipPad.castShadow = true;
      body.add(upper, lower, kneePad, shoe, sole, hipPad);
      return { sx, upper, lower, kneePad, shoe, sole, hip: new THREE.Vector3(sx * 0.13, 1.185, 0.21), knee: new THREE.Vector3(), foot: new THREE.Vector3() };
    });
  }

  _poseLegs() {
    const theta = this.crankAngle;
    const BB = this.bb;
    const Lc = this.crankRadius;
    const L1 = this.legLengthUpper;
    const L2 = this.legLengthLower;

    for (const leg of this.legs) {
      const sx = leg.sx;
      // Left (sx=-1) arm points +Y at angle zero, right points -Y.
      const sign = -sx;
      const pedalY = BB.y + sign * Lc * Math.cos(theta);
      const pedalZ = BB.z + sign * Lc * Math.sin(theta);
      const foot = leg.foot.set(sx * 0.16, pedalY + 0.08, pedalZ - 0.025);
      const hip = leg.hip;

      let dy = foot.y - hip.y;
      let dz = foot.z - hip.z;
      let dist = Math.hypot(dy, dz);
      const maxReach = (L1 + L2) * 0.992;
      const minReach = Math.abs(L1 - L2) + 0.02;
      if (dist > maxReach) {
        const k = maxReach / dist;
        dy *= k;
        dz *= k;
        dist = maxReach;
        foot.set(sx * 0.16, hip.y + dy, hip.z + dz);
      } else if (dist < minReach) {
        const k = minReach / Math.max(dist, 1e-5);
        dy *= k;
        dz *= k;
        dist = minReach;
        foot.set(sx * 0.16, hip.y + dy, hip.z + dz);
      }

      const half = dist / 2;
      const bend = Math.sqrt(Math.max(0, L1 * L1 - half * half));
      // Perpendicular pointing forward (-Z) in the YZ plane.
      const perpY = -dz / dist;
      const perpZ = dy / dist;
      const knee = leg.knee.set(
        (hip.x + foot.x) / 2 + sx * 0.015,
        (hip.y + foot.y) / 2 + perpY * bend,
        (hip.z + foot.z) / 2 + perpZ * bend,
      );

      aimSegment(leg.upper, hip, knee);
      aimSegment(leg.lower, knee, foot);
      leg.kneePad.position.set(knee.x, knee.y, knee.z - 0.035);
      leg.shoe.position.set(foot.x, foot.y - 0.028, foot.z - 0.055);
      leg.shoe.rotation.x = -0.08;
      leg.sole.position.set(foot.x, foot.y - 0.072, foot.z - 0.055);
      leg.sole.rotation.x = -0.08;
    }
  }

  _applyShadows() {
    this.root.traverse((obj) => {
      if (obj.isMesh) {
        obj.castShadow = true;
        obj.receiveShadow = false;
      }
    });
  }

  reset() {
    this.wheelSpin = 0;
    this.crankAngle = 0.6;
    this.steerVisual = 0;
    this.body.position.y = 0;
    this.body.rotation.set(0, 0, 0);
    this.steerPivot.rotation.y = 0;
    this.crank.rotation.x = this.crankAngle;
    this.frontWheel.rotation.x = 0;
    this.rearWheel.rotation.x = 0;
    this._poseLegs();
  }

  /**
   * Places the whole bike in the world. Angles are in radians.
   * spin / flip are extra air-trick rotations added to heading and slope pitch.
   */
  setTransform({ x, y, z, yaw, pitch = 0, roll = 0, spin = 0, flip = 0 }) {
    this.root.position.set(x, y, z);
    this.root.rotation.set(pitch + flip, -yaw - spin, roll);
  }

  update(dt, { speed = 0, grounded = true, pedaling = false, steer = 0, boosting = false, crashing = false }) {
    this.wheelSpin += (speed / 0.408) * dt;
    this.frontWheel.rotation.x = -this.wheelSpin;
    this.rearWheel.rotation.x = -this.wheelSpin;

    if (pedaling && grounded && !crashing) {
      this.crankAngle += dt * (4.8 + speed * 0.11);
      if (this.crankAngle > TAU * 4) this.crankAngle -= TAU * 4;
    }
    this.crank.rotation.x = this.crankAngle;
    this._poseLegs();

    this.steerVisual = dampValue(this.steerVisual, crashing ? 0 : steer, 11, dt);
    this.steerPivot.rotation.y = -this.steerVisual * 0.2;

    const bobTarget = grounded && pedaling && !crashing ? Math.sin(this.crankAngle * 2) * 0.011 : 0;
    this.body.position.y = dampValue(this.body.position.y, bobTarget, 14, dt);
    this.body.rotation.z = dampValue(this.body.rotation.z, grounded && !crashing ? -this.steerVisual * 0.035 : 0, 10, dt);
    this.body.rotation.x = dampValue(this.body.rotation.x, boosting && grounded ? -0.025 : 0, 8, dt);
  }
}

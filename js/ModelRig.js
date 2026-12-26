import * as THREE from 'three';

/**
 * ModelRig — auto-rigs and re-materialises glTF motorcycle models at runtime.
 *
 * Works from the `rig` + `materials` hints that tools/ingest_models.py writes
 * into vehicles.json, and falls back to token matching / bounding boxes for
 * any model without hints.
 *
 * Rig space (this.root): origin on the ground under the bike, +Y up, front = -Z,
 * +X = rider's right. Node pivots are created in the glTF source's local space
 * so `attach()` preserves the authored transforms.
 */

const Y_AXIS = new THREE.Vector3(0, 1, 0);
const _v = new THREE.Vector3();
const _qSpin = new THREE.Quaternion();
const _q = new THREE.Quaternion();

/** Lower-case alphanumeric only: ignores dots, spaces and underscores. */
export const normalizeName = (name) => String(name || '').toLowerCase().replace(/[^a-z0-9]/g, '');

const MATERIAL_KINDS = [
  'paint', 'engine', 'carbon', 'glass', 'lights', 'rubber', 'rims',
  'brakeDisc', 'exhaust', 'brushedMetal', 'chrome', 'decal',
];

/** Fallback token table used when vehicles.json has no material hints. */
const MATERIAL_TOKENS = {
  paint: ['paint', 'bodyshell', 'fairing', 'livery'],
  engine: ['eng', 'chassis', 'engine', 'block'],
  carbon: ['carbon', 'cf'],
  glass: ['glass', 'window', 'windscreen', 'visor'],
  lights: ['lights', 'light', 'lamp', 'dash', 'dials'],
  rubber: ['tire', 'tyre', 'rubber'],
  rims: ['rim', 'wheel'],
  brakeDisc: ['disk', 'disc', 'rotor'],
  exhaust: ['exh', 'exhaust', 'ex_'],
  brushedMetal: ['hand', 'fork', 'metal', 'steel'],
  chrome: ['chrome', 'smallspec', 'mirror'],
  decal: ['license', 'plate', 'decal'],
};

/** Sensible PBR defaults for each semantic material group. */
const KIND_PBR = {
  paint: { metalness: 0.28, roughness: 0.26, clearcoat: 1.0, clearcoatRoughness: 0.05, envMapIntensity: 1.25 },
  engine: { metalness: 0.82, roughness: 0.44, clearcoat: 0.15, clearcoatRoughness: 0.5, envMapIntensity: 0.95 },
  carbon: { metalness: 0.18, roughness: 0.34, clearcoat: 0.85, clearcoatRoughness: 0.12, envMapIntensity: 1.1 },
  glass: { metalness: 0.0, roughness: 0.04, clearcoat: 1.0, clearcoatRoughness: 0.02, envMapIntensity: 1.7 },
  lights: { metalness: 0.0, roughness: 0.28, clearcoat: 0.6, clearcoatRoughness: 0.1, envMapIntensity: 1.0 },
  rubber: { metalness: 0.0, roughness: 0.88, clearcoat: 0.0, clearcoatRoughness: 0.9, envMapIntensity: 0.55 },
  rims: { metalness: 0.9, roughness: 0.28, clearcoat: 0.5, clearcoatRoughness: 0.18, envMapIntensity: 1.3 },
  brakeDisc: { metalness: 0.95, roughness: 0.32, clearcoat: 0.0, clearcoatRoughness: 0.6, envMapIntensity: 1.15 },
  exhaust: { metalness: 0.94, roughness: 0.3, clearcoat: 0.35, clearcoatRoughness: 0.2, envMapIntensity: 1.4 },
  brushedMetal: { metalness: 0.92, roughness: 0.34, clearcoat: 0.1, clearcoatRoughness: 0.4, envMapIntensity: 1.15 },
  chrome: { metalness: 1.0, roughness: 0.06, clearcoat: 0.0, clearcoatRoughness: 0.1, envMapIntensity: 1.5 },
  decal: { metalness: 0.1, roughness: 0.5, clearcoat: 0.4, clearcoatRoughness: 0.25, envMapIntensity: 0.8 },
};

const TEXTURE_SLOTS = [
  'map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap',
  'alphaMap', 'bumpMap', 'displacementMap', 'lightMap',
];

/** Copies maps and render state from a loaded glTF material onto a fresh physical one. */
function copyMaterialBase(src, dst) {
  for (const slot of TEXTURE_SLOTS) {
    if (src[slot]) dst[slot] = src[slot];
  }
  if (src.normalScale && dst.normalScale) dst.normalScale.copy(src.normalScale);
  if (src.color && dst.color) dst.color.copy(src.color);
  if (src.emissive && dst.emissive) dst.emissive.copy(src.emissive);
  dst.emissiveIntensity = src.emissiveIntensity ?? 1;
  dst.opacity = src.opacity ?? 1;
  dst.transparent = Boolean(src.transparent);
  dst.alphaTest = src.alphaTest ?? 0;
  dst.side = src.side ?? THREE.FrontSide;
  dst.depthWrite = src.depthWrite ?? true;
  dst.depthTest = src.depthTest ?? true;
  dst.vertexColors = Boolean(src.vertexColors);
  dst.flatShading = Boolean(src.flatShading);
  dst.fog = src.fog ?? true;
  if (src.map) dst.map = src.map;
  return dst;
}

function isAncestor(maybeAncestor, node) {
  let cur = node;
  while (cur) {
    if (cur === maybeAncestor) return true;
    cur = cur.parent;
  }
  return false;
}

export class ModelRig {
  /**
   * @param {THREE.Object3D} scene  loaded glTF scene
   * @param {object} spec           manifest entry ({ rig, materials, dimensions, liveries, physics })
   * @param {object} [options]      { maxAnisotropy, shadows, quality }
   */
  constructor(scene, spec = {}, options = {}) {
    this.source = scene;
    this.spec = spec;
    this.rigSpec = spec.rig || {};
    this.dimensions = spec.dimensions || {};
    this.options = { maxAnisotropy: 8, shadows: true, quality: 'high', ...options };

    this.root = new THREE.Group();
    this.root.name = `ModelRig:${spec.id || scene.name || 'model'}`;
    this.root.rotation.order = 'YXZ';
    this.inner = new THREE.Group();
    this.inner.name = 'rig-inner';
    this.root.add(this.inner);

    this.parts = {
      wheels: { front: [], rear: [] },
      wheelPivots: { front: [], rear: [] },
      steeringNodes: [],
      forkLowerNodes: [],
      swingarmNodes: [],
      discPivots: { front: [], rear: [] },
    };
    this.materials = {
      byKind: Object.fromEntries(MATERIAL_KINDS.map((k) => [k, []])),
      byName: new Map(),
      paint: [],
      exhaust: [],
      brakeDisc: [],
      headlight: null,
      taillight: null,
    };
    this.textures = new Set();
    this.exhaustUniforms = {
      uHeat: { value: 0 },
      uHeatTime: { value: 0 },
    };
    this.livery = null;
    this._state = {
      frontSpin: 0,
      rearSpin: 0,
      discSpin: 0,
      steer: 0,
      forkTravel: 0,
      rearTravel: 0,
      discHeatF: 0,
      discHeatR: 0,
      heat: 0,
      engineOn: true,
    };
    this._spinPivotByNode = new Map();

    this._upgradeMaterials();
    this._groundAndCenter();
    this._buildNodeIndex();
    this._bindRig();

    this.root.traverse((obj) => {
      if (!obj.isMesh) return;
      obj.castShadow = this.options.shadows;
      obj.receiveShadow = this.options.shadows;
      obj.frustumCulled = true;
    });
    this.root.updateMatrixWorld(true);
    this.bounds = new THREE.Box3().setFromObject(this.root);
    this.size = this.bounds.getSize(new THREE.Vector3());
  }

  /* ------------------------------------------------------------------ */
  /* Material upgrade                                                    */
  /* ------------------------------------------------------------------ */

  _kindForMaterial(name) {
    const key = normalizeName(name);
    if (!key) return null;
    const hint = this.materialsSpecIndex;
    if (hint.has(key)) return hint.get(key);
    for (const kind of MATERIAL_KINDS) {
      if ((MATERIAL_TOKENS[kind] || []).some((tok) => key.includes(normalizeName(tok)))) return kind;
    }
    return null;
  }

  _buildMaterialSpecIndex() {
    this.materialsSpecIndex = new Map();
    const groups = this.spec.materials || {};
    for (const kind of MATERIAL_KINDS) {
      for (const name of groups[kind] || []) this.materialsSpecIndex.set(normalizeName(name), kind);
    }
  }

  _upgradeMaterials() {
    this._buildMaterialSpecIndex();
    const maxAniso = Math.max(1, Math.min(16, this.options.maxAnisotropy || 8));
    const converted = new Map();
    const seenTextures = this.textures;

    const upgrade = (src) => {
      if (converted.has(src)) return converted.get(src);
      const kind = this._kindForMaterial(src.name);
      const mat = this._makeKindMaterial(src, kind);
      mat.userData.ridgelineKind = kind || 'generic';
      mat.userData.baseColor = mat.color.clone();
      if (kind === 'lights') mat.userData.baseEmissive = mat.emissiveIntensity;
      for (const slot of TEXTURE_SLOTS) {
        const tex = mat[slot];
        if (tex && !seenTextures.has(tex)) {
          seenTextures.add(tex);
          tex.anisotropy = maxAniso;
          tex.needsUpdate = true;
        }
      }
      converted.set(src, mat);
      this.materials.byName.set(src.name, mat);
      if (kind) {
        this.materials.byKind[kind].push(mat);
        mat.userData.originalName = src.name;
      }
      return mat;
    };

    this.source.traverse((obj) => {
      if (!obj.isMesh) return;
      if (Array.isArray(obj.material)) obj.material = obj.material.map(upgrade);
      else if (obj.material) obj.material = upgrade(obj.material);
    });

    this.materials.paint = this.materials.byKind.paint;
    this.materials.exhaust = this.materials.byKind.exhaust;
    this.materials.brakeDisc = this.materials.byKind.brakeDisc;
    this.materials.headlight =
      this.materials.byName.get('lights_f') ||
      this.materials.byName.get('lights_f.001') ||
      this.materials.byKind.lights.find((m) => /lights?_f/i.test(m.name || '')) ||
      null;
    this.materials.taillight =
      this.materials.byName.get('light_t') ||
      this.materials.byKind.lights.find((m) => /light_t/i.test(m.name || '')) ||
      null;
  }

  _makeKindMaterial(src, kind) {
    const mat = copyMaterialBase(src, new THREE.MeshPhysicalMaterial({ name: src.name }));
    const pbr = KIND_PBR[kind] || { metalness: 0.4, roughness: 0.6, clearcoat: 0, clearcoatRoughness: 0.5, envMapIntensity: 0.9 };
    Object.assign(mat, {
      metalness: pbr.metalness,
      roughness: pbr.roughness,
      clearcoat: pbr.clearcoat,
      clearcoatRoughness: pbr.clearcoatRoughness,
      envMapIntensity: pbr.envMapIntensity,
    });

    if (kind === 'glass') {
      // Physical windscreen: glazed, mirror-smooth, with true transmission on
      // quality tiers that can afford the transmission render pass.
      const useTransmission = this.options.quality !== 'balanced';
      mat.transparent = true;
      mat.opacity = useTransmission ? 0.5 : 0.26;
      mat.transmission = useTransmission ? 0.72 : 0;
      mat.ior = 1.5;
      mat.thickness = 0.012;
      mat.attenuationDistance = 0.6;
      mat.attenuationColor = new THREE.Color(0xbfd8e6);
      mat.depthWrite = false;
      mat.side = THREE.DoubleSide;
      mat.color.multiplyScalar(0.85);
      mat.clearcoat = 1;
      mat.clearcoatRoughness = 0.02;
      mat.envMapIntensity = 1.8;
    } else if (kind === 'lights') {
      const name = src.name || '';
      if (/lights?_f/i.test(name)) {
        mat.emissive = new THREE.Color(0xfff6e6);
        mat.emissiveMap = src.emissiveMap || src.map || null;
        mat.emissiveIntensity = 1.6;
        mat.roughness = 0.2;
        mat.clearcoat = 1;
        mat.clearcoatRoughness = 0.03;
      } else if (/light_t/i.test(name)) {
        mat.emissive = new THREE.Color(0xff2412);
        mat.emissiveMap = src.emissiveMap || src.map || null;
        mat.emissiveIntensity = 1.25;
        mat.roughness = 0.24;
        mat.clearcoat = 1;
        mat.clearcoatRoughness = 0.04;
      } else if (/dash|dials|script/i.test(name)) {
        mat.emissive = new THREE.Color(0xffffff);
        mat.emissiveMap = src.emissiveMap || src.map || null;
        mat.emissiveIntensity = 1.15;
        mat.roughness = 0.18;
      }
    } else if (kind === 'brakeDisc') {
      mat.emissive = new THREE.Color(0x000000);
      mat.emissiveIntensity = 0;
    } else if (kind === 'exhaust') {
      this._applyExhaustHeatShader(mat);
    } else if (kind === 'brushedMetal') {
      mat.anisotropy = 0.65;
      mat.anisotropyRotation = Math.PI * 0.5;
    } else if (kind === 'rubber') {
      mat.color.multiplyScalar(0.82);
      if (src.map) mat.roughness = 0.78; // keep sidewall lettering via map
    } else if (kind === 'paint') {
      // Clearcoat lacquer over the livery map; strong IBL reflections.
      mat.envMapIntensity = 1.35;
      mat.sheen = 0.25;
      mat.sheenRoughness = 0.4;
    } else if (kind === 'engine') {
      mat.roughness = 0.4;
    }
    mat.needsUpdate = true;
    return mat;
  }

  _applyExhaustHeatShader(mat) {
    const uniforms = this.exhaustUniforms;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uHeat = uniforms.uHeat;
      shader.uniforms.uHeatTime = uniforms.uHeatTime;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vHeatPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHeatPos = position;');
      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vHeatPos;\nuniform float uHeat;\nuniform float uHeatTime;',
        )
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>
          {
            float band = 0.5 + 0.5 * sin(vHeatPos.z * 12.0 + vHeatPos.y * 9.0 + vHeatPos.x * 5.0);
            float wave = 0.5 + 0.5 * sin(vHeatPos.z * 27.0 + vHeatPos.x * 4.0 + uHeatTime * 0.3);
            vec3 straw = vec3(0.86, 0.62, 0.30);
            vec3 violet = vec3(0.34, 0.30, 0.78);
            vec3 blueTemp = vec3(0.20, 0.42, 0.92);
            vec3 temper = mix(straw, mix(violet, blueTemp, smoothstep(0.45, 0.85, wave)), smoothstep(0.25, 0.8, band));
            float amount = clamp(uHeat, 0.0, 1.2);
            diffuseColor.rgb = mix(diffuseColor.rgb, temper * 0.9, amount * 0.72);
          }`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          {
            float pulse = 0.72 + 0.28 * sin(uHeatTime * 19.0 + vHeatPos.z * 16.0);
            float hot = pow(clamp(uHeat, 0.0, 1.0), 2.0);
            totalEmissiveRadiance += vec3(1.0, 0.30, 0.06) * hot * pulse * 0.9;
          }`,
        );
    };
    mat.customProgramCacheKey = () => 'ridgeline-exhaust-heat-v2';
  }

  /* ------------------------------------------------------------------ */
  /* Scale normalisation: metres, origin on the ground under the bike    */
  /* ------------------------------------------------------------------ */

  _groundAndCenter() {
    const dims = this.dimensions;
    this.source.updateMatrixWorld(true);
    const rawBox = new THREE.Box3().setFromObject(this.source);
    const rawHeight = rawBox.max.y - rawBox.min.y;
    let scale = 1;
    const expected = dims.height && dims.height > 0.4 && dims.height < 4 ? dims.height : null;
    if (expected && rawHeight > 6) scale = expected / rawHeight;
    this.scaleFactor = scale;

    const cx = (rawBox.min.x + rawBox.max.x) * 0.5;
    const cz = (rawBox.min.z + rawBox.max.z) * 0.5;
    const minY = rawBox.min.y;
    this.source.position.set(
      -cx * scale + (dims.centerX ?? 0),
      -minY * scale + (dims.centerY ?? 0),
      -cz * scale + (dims.centerZ ?? 0),
    );
    if (scale !== 1) this.source.scale.multiplyScalar(scale);
    this.inner.add(this.source);
    this.source.updateMatrixWorld(true);

    const toRig = (p, fallback) => {
      const src = p || fallback;
      return {
        x: (src.x - cx) * scale,
        y: (src.y - minY) * scale,
        z: (src.z - cz) * scale,
      };
    };
    const fw = toRig(dims.frontWheel, { x: 0, y: 0.32, z: -0.76 });
    const rw = toRig(dims.rearWheel, { x: 0, y: 0.34, z: 0.76 });
    fw.radius = (dims.frontWheel?.radius || 0.316) * scale;
    rw.radius = (dims.rearWheel?.radius || 0.352) * scale;
    this.wheelCenters = { front: fw, rear: rw };

    // Coordinates for pivots live in the glTF source's own local space.
    this.rawWheelCenters = {
      front: { ...(dims.frontWheel || { x: 0, y: 0.32, z: -0.76 }) },
      rear: { ...(dims.rearWheel || { x: 0, y: 0.34, z: 0.76 }) },
    };
    this.headstock = { ...(dims.headstock || { x: 0, y: 0.32, z: -0.46 }) };
    this.normalization = { cx, cz, minY, scale };
  }

  /* ------------------------------------------------------------------ */
  /* Node discovery                                                      */
  /* ------------------------------------------------------------------ */

  _buildNodeIndex() {
    this.nodeIndex = new Map();
    this.nodes = [];
    this.source.updateMatrixWorld(true);
    this.source.traverse((obj) => {
      this.nodes.push(obj);
      const raw = obj.userData?.name || obj.name;
      const key = normalizeName(raw);
      if (!key) return;
      if (!this.nodeIndex.has(key)) this.nodeIndex.set(key, []);
      this.nodeIndex.get(key).push(obj);
    });
  }

  _findNodes(names) {
    const out = [];
    const seen = new Set();
    const push = (obj) => {
      if (!obj || seen.has(obj)) return;
      seen.add(obj);
      out.push(obj);
    };
    for (const name of names || []) {
      const key = normalizeName(name);
      if (!key) continue;
      for (const obj of this.nodeIndex.get(key) || []) push(obj);
      // Prefix match lets sanitized exporter variants resolve as well.
      for (const [k, list] of this.nodeIndex) {
        if (k.length > key.length && k.startsWith(key)) {
          for (const obj of list) push(obj);
        }
      }
    }
    return out;
  }

  /** Returns mesh-bearing roots + all mesh descendants for a list of names. */
  _meshNodes(names) {
    const found = this._findNodes(names);
    const meshes = [];
    const seen = new Set();
    for (const obj of found) {
      if (obj.isMesh) {
        if (!seen.has(obj)) {
          seen.add(obj);
          meshes.push(obj);
        }
      } else {
        obj.traverse((child) => {
          if (child.isMesh && !seen.has(child)) {
            seen.add(child);
            meshes.push(child);
          }
        });
      }
    }
    const roots = found.filter((o) => !found.some((p) => p !== o && isAncestor(p, o)));
    return { roots, meshes };
  }

  _resolveTarget(node) {
    return this._spinPivotByNode.get(node) || node;
  }

  /** Wraps a mesh node in an identity-local pivot so it spins about its own axle. */
  _makeSpinPivot(node, label) {
    const parent = node.parent;
    if (!parent) return node;
    node.updateMatrix();
    const pivot = new THREE.Group();
    pivot.name = `rig-${label}-pivot:${node.name}`;
    pivot.position.copy(node.position);
    pivot.quaternion.copy(node.quaternion);
    pivot.scale.copy(node.scale);
    parent.add(pivot);
    parent.remove(node);
    pivot.add(node);
    node.position.set(0, 0, 0);
    node.quaternion.identity();
    node.scale.set(1, 1, 1);
    pivot.userData.baseQuat = pivot.quaternion.clone();
    this._spinPivotByNode.set(node, pivot);
    return pivot;
  }

  /** Re-reads a pivot's base orientation after it has been re-parented. */
  _refreshPivotBase(pivots) {
    for (const p of pivots) p.userData.baseQuat = p.quaternion.clone();
  }

  /* ------------------------------------------------------------------ */
  /* Rig binding                                                         */
  /* ------------------------------------------------------------------ */

  _resolveRigSpec() {
    const r = this.rigSpec || {};
    const pick = (...lists) => lists.find((l) => Array.isArray(l) && l.length) || [];
    const front = pick(r.frontWheelSpin, r.frontWheel, ['wheel_lf.child', 'wheel_lf.child.001']);
    const rear = pick(r.rearWheelSpin, r.rearWheel, ['wheel_lr.child', 'wheel_lr.child.001']);
    const steering = pick(r.steering, [
      'forks_u', 'forks_l', 'handlebars', 'hbgrip_l', 'hbgrip_r', 'misc_c', 'misc_d',
      'headlight_l', 'headlight_r', 'bmws19_wings', 'misc_f.003',
    ]);
    const forkLower = Array.from(new Set([
      ...(r.forkLower || r.forksLower || ['forks_l']),
      ...front,
      ...(r.frontDisc || ['bikedisc_f']),
    ]));
    return {
      frontWheelSpin: front,
      rearWheelSpin: rear,
      steering,
      forkLower,
      swingarm: pick(r.swingarm, ['swingarm']),
      frontDisc: pick(r.frontDisc, ['bikedisc_f']),
      rearDisc: pick(r.rearDisc, ['bikedisc_r']),
    };
  }

  _bindRig() {
    const rig = this._resolveRigSpec();

    // 1. Wrap the spinning wheels in pivots (before any re-parenting).
    for (const node of this._meshNodes(rig.frontWheelSpin).roots) {
      if (node.parent === this._spinPivotByNode.get(node)) continue;
      const pivot = this._makeSpinPivot(node, 'front-wheel');
      this.parts.wheelPivots.front.push(pivot);
      this.parts.wheels.front.push(pivot);
    }
    for (const node of this._meshNodes(rig.rearWheelSpin).roots) {
      if (node.parent === this._spinPivotByNode.get(node)) continue;
      const pivot = this._makeSpinPivot(node, 'rear-wheel');
      this.parts.wheelPivots.rear.push(pivot);
      this.parts.wheels.rear.push(pivot);
    }

    // 2. Steering hinge: tilted by the fork rake, rotates around its local Y.
    const rake = THREE.MathUtils.degToRad(this.spec.physics?.rakeDeg ?? 23.9);
    const steerOuter = new THREE.Group();
    steerOuter.name = 'rig-steer-axis';
    steerOuter.position.set(this.headstock.x, this.headstock.y, this.headstock.z);
    steerOuter.quaternion.setFromUnitVectors(Y_AXIS, _v.set(0, Math.cos(rake), Math.sin(rake)).clone());
    this.source.add(steerOuter);
    const steerInner = new THREE.Group();
    steerInner.name = 'rig-steer-pivot';
    steerOuter.add(steerInner);
    this.source.updateMatrixWorld(true);

    const steerSet = new Set([
      ...rig.steering,
      'forks_u', 'forks_l', 'handlebars', 'hbgrip_l', 'hbgrip_r',
      'headlight_l', 'headlight_r', 'dials', 'bmws19_wings',
      'misc_f.001', 'misc_f.002', 'misc_f.003', 'bikedisc_f', ...rig.frontWheelSpin,
    ]);
    const steerTargets = [];
    const steerSeen = new Set();
    for (const node of this._meshNodes([...steerSet]).roots) {
      const target = this._resolveTarget(node);
      if (steerSeen.has(target)) continue;
      if (target === steerOuter || target === steerInner || isAncestor(target, steerOuter)) continue;
      if (isAncestor(steerOuter, target)) {
        // Already on the steering assembly.
        if (!steerSeen.has(target)) {
          steerSeen.add(target);
          steerTargets.push(target);
        }
        continue;
      }
      steerSeen.add(target);
      steerInner.attach(target);
      steerTargets.push(target);
    }
    this.steerOuter = steerOuter;
    this.steerInner = steerInner;
    this.parts.steeringNodes = steerTargets;

    // 3. Fork lowers telescope along the steering axis.
    const forkLower = new THREE.Group();
    forkLower.name = 'rig-fork-lowers';
    steerInner.add(forkLower);
    this.source.updateMatrixWorld(true);
    const forkTargets = [];
    const forkSeen = new Set();
    for (const node of this._meshNodes(rig.forkLower).roots) {
      const target = this._resolveTarget(node);
      if (forkSeen.has(target)) continue;
      if (target === steerInner || target === steerOuter || target === forkLower) continue;
      if (isAncestor(target, forkLower) || isAncestor(target, steerInner)) continue;
      forkSeen.add(target);
      if (!isAncestor(steerInner, target)) {
        // Only parts that were pulled into the steering assembly belong here.
        continue;
      }
      forkLower.attach(target);
      forkTargets.push(target);
    }
    this.forkLower = forkLower;
    this.parts.forkLowerNodes = forkTargets;

    // 4. Brake disc pivots centred on the axles so the rotors spin + glow.
    for (const [label, names, parent, center, bucket] of [
      ['front-disc', rig.frontDisc, forkLower, this.rawWheelCenters.front, this.parts.discPivots.front],
      ['rear-disc', rig.rearDisc, this.source, this.rawWheelCenters.rear, this.parts.discPivots.rear],
    ]) {
      for (const node of this._meshNodes(names).roots) {
        if (!node.isMesh || !node.parent) continue;
        // The rotor mesh must be inside the steering assembly (front) or free.
        if (parent === forkLower && !isAncestor(forkLower, node)) {
          if (isAncestor(steerInner, node)) forkLower.attach(node);
          else continue;
        }
        const pivot = new THREE.Group();
        pivot.name = `rig-${label}-pivot`;
        this.source.updateMatrixWorld(true);
        parent.updateMatrixWorld(true);
        const worldPoint = this.source.localToWorld(new THREE.Vector3(center.x, center.y, center.z));
        pivot.position.copy(parent.worldToLocal(worldPoint));
        parent.add(pivot);
        pivot.updateMatrixWorld(true);
        pivot.attach(node);
        pivot.userData.baseQuat = pivot.quaternion.clone();
        bucket.push(pivot);
      }
    }

    // 5. Swingarm pivot at the authored empty (fallback: near the rear axle).
    const swingPivot = new THREE.Group();
    swingPivot.name = 'rig-swingarm-pivot';
    swingPivot.position.copy(this._swingarmPivot());
    this.source.add(swingPivot);
    this.source.updateMatrixWorld(true);
    const swingTargets = [];
    for (const node of this._meshNodes(rig.swingarm).roots) {
      if (!node.isMesh) continue;
      if (node === swingPivot || isAncestor(node, swingPivot) || isAncestor(swingPivot, node)) continue;
      if (isAncestor(swingPivot, node)) {
        swingTargets.push(node);
        continue;
      }
      swingPivot.attach(node);
      swingTargets.push(node);
    }
    this.swingPivot = swingPivot;
    this.parts.swingarmNodes = swingTargets;

    // Wheel bases changed after re-parenting; remember them for spin math.
    this.source.updateMatrixWorld(true);
    this._refreshPivotBase([...this.parts.wheels.front, ...this.parts.wheels.rear]);
  }

  _swingarmPivot() {
    const empty = this._findNodes([this.rigSpec.swingarm?.[0] || 'swingarm'])
      .find((o) => !o.isMesh || o.name === 'swingarm');
    if (empty) {
      empty.updateWorldMatrix(true, false);
      const world = new THREE.Vector3().setFromMatrixPosition(empty.matrixWorld);
      return this.source.worldToLocal(world);
    }
    const rear = this.rawWheelCenters.rear;
    return new THREE.Vector3(rear.x, rear.y + 0.08, rear.z - 0.62);
  }

  /* ------------------------------------------------------------------ */
  /* Runtime API                                                         */
  /* ------------------------------------------------------------------ */

  /** Applies a livery from vehicles.json (paint tint, accent and clearcoat). */
  setLivery(livery) {
    this.livery = livery || null;
    const tint = new THREE.Color(livery?.paint ?? livery?.tint ?? 0xffffff);
    for (const mat of this.materials.paint) {
      const base = mat.userData.baseColor || new THREE.Color(0xffffff);
      if (mat.map) mat.color.copy(base).multiply(tint);
      else mat.color.copy(tint);
      mat.clearcoat = livery?.clearcoat ?? 1.0;
      mat.clearcoatRoughness = livery?.clearcoatRoughness ?? 0.05;
      mat.needsUpdate = true;
    }
  }

  /** Static pose helper for the garage. */
  setPose({ steerAngle = 0, forkTravel = 0.012, rearTravel = 0 } = {}) {
    this.update(0.016, { speed: 0, steerAngle, forkTravel, rearTravel, engineOn: false });
  }

  /**
   * Drives every mechanical micro-animation from live physics telemetry.
   * All fields are optional; missing values keep that part still.
   */
  update(dt, tlm = {}) {
    const st = this._state;
    const d = Math.min(0.1, Math.max(0, dt || 0));

    // Wheel spin at the true angular velocity (accumulated for stability).
    const vFront = (tlm.speed || 0);
    const spinF = tlm.wheelSpinF ?? st.frontSpin + (vFront / (this.wheelCenters.front.radius || 0.316)) * d;
    const spinR = tlm.wheelSpinR ?? st.rearSpin + ((tlm.speed || 0) / (this.wheelCenters.rear.radius || 0.352)) * d;
    st.frontSpin = spinF;
    st.rearSpin = spinR;

    const qBase = _q;
    const qSpin = _qSpin;
    for (const pivot of this.parts.wheels.front) {
      qSpin.setFromAxisAngle(_v.set(1, 0, 0), -spinF);
      pivot.quaternion.copy(pivot.userData.baseQuat || qBase.identity()).multiply(qSpin);
    }
    for (const pivot of this.parts.wheels.rear) {
      qSpin.setFromAxisAngle(_v.set(1, 0, 0), -spinR);
      pivot.quaternion.copy(pivot.userData.baseQuat || qBase.identity()).multiply(qSpin);
    }

    // Brake discs spin at wheel speed (front stops when the brake bites hard).
    for (const pivot of this.parts.discPivots.front) {
      qSpin.setFromAxisAngle(_v.set(1, 0, 0), -spinF);
      pivot.quaternion.copy(pivot.userData.baseQuat || qBase.identity()).multiply(qSpin);
    }
    for (const pivot of this.parts.discPivots.rear) {
      qSpin.setFromAxisAngle(_v.set(1, 0, 0), -spinR);
      pivot.quaternion.copy(pivot.userData.baseQuat || qBase.identity()).multiply(qSpin);
    }

    // Steering (positive = right). The steering axis turns left for positive
    // Three.js Y rotation, so steering right is negative rotation.y.
    const steer = THREE.MathUtils.clamp(tlm.steerAngle ?? tlm.steer ?? 0, -0.62, 0.62);
    if (this.steerInner) this.steerInner.rotation.y = -steer;

    // Telescoping fork lowers travel up along the steering axis under load.
    const forkTravel = THREE.MathUtils.clamp(tlm.forkTravel ?? 0, 0, 0.14);
    if (this.forkLower) this.forkLower.position.y = forkTravel;

    // Rear suspension squat via swingarm rotation.
    const rearTravel = THREE.MathUtils.clamp(tlm.rearTravel ?? 0, -0.05, 0.14);
    if (this.swingPivot) this.swingPivot.rotation.x = -rearTravel * 1.6;

    // Brake disc thermal glow (0 = cold steel … 1 = cherry orange).
    const hf = THREE.MathUtils.clamp(tlm.discTempF ?? 0, 0, 1.35);
    const hr = THREE.MathUtils.clamp(tlm.discTempR ?? 0, 0, 1.35);
    if (Math.abs(hf - st.discHeatF) > 0.002 || Math.abs(hr - st.discHeatR) > 0.002) {
      st.discHeatF = hf;
      st.discHeatR = hr;
      for (const mat of this.materials.brakeDisc) {
        const name = (mat.userData.originalName || mat.name || '').toLowerCase();
        const h = /_r|rear/.test(name) ? hr : hf;
        mat.emissive.setRGB(1.0, 0.22 + 0.18 * Math.min(1, h), 0.03);
        mat.emissiveIntensity = Math.pow(Math.max(0, h - 0.1), 2.0) * 4.5;
      }
    }

    // Exhaust heat bluing / glow.
    const engineTemp = THREE.MathUtils.clamp(tlm.engineTemp ?? 0, 0, 1.2);
    const rpmLoad = THREE.MathUtils.clamp((tlm.rpm || 0) / 14500, 0, 1.1);
    const targetHeat = THREE.MathUtils.clamp(engineTemp * 0.8 + rpmLoad * 0.35, 0, 1.1);
    st.heat += (targetHeat - st.heat) * (1 - Math.exp(-2.2 * d));
    this.exhaustUniforms.uHeat.value = st.heat;
    this.exhaustUniforms.uHeatTime.value += d;

    // Lights respond to ignition state and brake lever.
    const on = tlm.engineOn === false ? 0.18 : 1;
    if (this.materials.headlight) {
      const base = this.materials.headlight.userData.baseEmissive ?? 1.6;
      this.materials.headlight.emissiveIntensity = base * on;
    }
    if (this.materials.taillight) {
      const brakeGlow = 1 + Math.min(1, (tlm.brake ?? 0) * 1.8);
      this.materials.taillight.emissiveIntensity = 1.25 * brakeGlow * on;
    }
  }

  /** Frees GPU resources held by upgraded materials. */
  dispose() {
    for (const mat of this.materials.byName.values()) mat.dispose();
    for (const tex of this.textures) tex.dispose();
  }
}

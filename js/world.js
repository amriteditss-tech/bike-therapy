import * as THREE from 'three';
import {
  TRACK,
  TERRAIN_COLUMNS,
  centerX,
  terrainY,
  baseY,
  kickerFactor,
  kickerLocalPhase,
  buildChunkLayout,
  chunkOf,
  hashSeed,
  mulberry32,
  clamp,
  smoothstep,
  hitsObstacle,
  isSafeSpot,
} from './track.js';

const TAU = Math.PI * 2;
const SIDES = [-1, 1];

function hexColor(hex) {
  return new THREE.Color(hex);
}

export class World {
  constructor(scene) {
    this.scene = scene;
    this.group = new THREE.Group();
    this.group.name = 'TrailChunks';
    scene.add(this.group);

    this.chunks = new Map();
    this.collected = new Set();
    this.time = 0;

    this._dummy = new THREE.Object3D();
    this._c = new THREE.Color();
    this._c2 = new THREE.Color();
    this._v = new THREE.Vector3();

    this._buildSharedAssets();
    this._buildEnvironment();
    this.reset();
  }

  /* ------------------------------------------------------------------ */
  /* Shared geometry + materials                                         */
  /* ------------------------------------------------------------------ */

  _buildSharedAssets() {
    this.geos = {
      trunk: new THREE.CylinderGeometry(0.15, 0.25, 1.9, 6).translate(0, 0.95, 0),
      leafLower: new THREE.ConeGeometry(1.32, 2.75, 7).translate(0, 2.45, 0),
      leafUpper: new THREE.ConeGeometry(0.92, 2.25, 7).translate(0, 3.88, 0),
      trees: [],
      logStub: new THREE.CylinderGeometry(0.07, 0.1, 0.55, 5).translate(0, 0.275, 0),
      moss: new THREE.IcosahedronGeometry(0.32, 0),
      flagBand: new THREE.CylinderGeometry(0.064, 0.064, 0.23, 6),
      banner: new THREE.PlaneGeometry((TRACK.HALF_WIDTH + 0.58) * 2 - 0.5, 1.16),
      boulder: new THREE.DodecahedronGeometry(1, 0),
      bush: new THREE.IcosahedronGeometry(1, 0),
      rocks: [
        new THREE.DodecahedronGeometry(1, 0),
        new THREE.IcosahedronGeometry(1, 1),
        new THREE.DodecahedronGeometry(1, 1),
      ],
      log: new THREE.CylinderGeometry(0.28, 0.31, 1, 10, 1).rotateZ(Math.PI / 2),
      stump: new THREE.CylinderGeometry(0.4, 0.55, 0.95, 9).translate(0, 0.475, 0),
      stumpTop: new THREE.CircleGeometry(0.385, 9).rotateX(-Math.PI / 2).translate(0, 0.956, 0),
      token: new THREE.TorusGeometry(0.38, 0.105, 8, 20),
      gatePost: new THREE.CylinderGeometry(0.115, 0.16, 5.2, 8).translate(0, 2.6, 0),
      gateCap: new THREE.IcosahedronGeometry(0.2, 1),
      flagPole: new THREE.CylinderGeometry(0.045, 0.06, 3.5, 6).translate(0, 1.75, 0),
      flag: (() => {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0.96, -0.25, 0, 0, -0.52, 0], 3));
        g.setIndex([0, 1, 2]);
        g.computeVertexNormals();
        return g;
      })(),
    };

    this.mats = {
      terrain: new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 1,
        metalness: 0,
        flatShading: true,
      }),
      trunk: new THREE.MeshStandardMaterial({ color: 0x5b3c2a, roughness: 1, flatShading: true }),
      leaves: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true }),
      boulder: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.96, flatShading: true }),
      bush: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, flatShading: true }),
      rock: [
        new THREE.MeshStandardMaterial({ color: 0x81776c, roughness: 0.95, flatShading: true }),
        new THREE.MeshStandardMaterial({ color: 0x958878, roughness: 0.95, flatShading: true }),
        new THREE.MeshStandardMaterial({ color: 0x706b67, roughness: 0.95, flatShading: true }),
      ],
      logBark: new THREE.MeshStandardMaterial({ color: 0x6d472e, roughness: 1, flatShading: true }),
      logCut: new THREE.MeshStandardMaterial({ color: 0xd6a366, roughness: 0.9, flatShading: true }),
      stump: new THREE.MeshStandardMaterial({ color: 0x62402d, roughness: 1, flatShading: true }),
      stumpTop: new THREE.MeshStandardMaterial({ color: 0xd8a76e, roughness: 0.9, flatShading: true }),
      token: new THREE.MeshStandardMaterial({
        color: 0xffcb45,
        emissive: 0xff9800,
        emissiveIntensity: 1.35,
        metalness: 0.55,
        roughness: 0.25,
      }),
      flagPole: new THREE.MeshStandardMaterial({ color: 0x4b3528, roughness: 0.9, flatShading: true }),
      flagBand: new THREE.MeshStandardMaterial({ color: 0xfff0dc, roughness: 0.8 }),
      moss: new THREE.MeshStandardMaterial({ color: 0x658043, roughness: 1, flatShading: true }),
      flag: new THREE.MeshStandardMaterial({
        color: 0xff6b2c,
        emissive: 0xff4a00,
        emissiveIntensity: 0.35,
        roughness: 0.75,
        side: THREE.DoubleSide,
        flatShading: true,
      }),
      gatePost: new THREE.MeshStandardMaterial({ color: 0x5d3523, roughness: 0.9, flatShading: true }),
      gateLantern: new THREE.MeshStandardMaterial({
        color: 0xffd070,
        emissive: 0xff9f2f,
        emissiveIntensity: 2.2,
        roughness: 0.35,
      }),
      gateBannerBase: new THREE.MeshStandardMaterial({ color: 0x0b3a3c, roughness: 0.85 }),
    };

    this.palette = {
      dirtA: hexColor('#b07e50'),
      dirtB: hexColor('#c99862'),
      dirtDark: hexColor('#7e5638'),
      dirtEdge: hexColor('#8e6746'),
      rampA: hexColor('#e2b273'),
      rampB: hexColor('#c99351'),
      shoulder: hexColor('#937a4d'),
      grassA: hexColor('#5b7a43'),
      grassB: hexColor('#8b8c4b'),
      grassDry: hexColor('#b39a57'),
      grassDark: hexColor('#35563b'),
      grassFar: hexColor('#3c5a57'),
    };

    this.bannerTextures = new Map();
  }

  /* ------------------------------------------------------------------ */
  /* Lighting, sky, mountains, clouds                                    */
  /* ------------------------------------------------------------------ */

  _buildEnvironment() {
    const scene = this.scene;
    scene.background = new THREE.Color(0x7fb4d9);
    scene.fog = new THREE.Fog(0xe9bd92, 75, 315);

    // Warm key light + cool sky fill.
    this.hemi = new THREE.HemisphereLight(0xffe8cc, 0x3b5143, 1.75);
    scene.add(this.hemi);

    this.sunDir = new THREE.Vector3(-0.48, 0.4, -0.78).normalize();
    this.sun = new THREE.DirectionalLight(0xffd8aa, 3.1);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(1024, 1024);
    this.sun.shadow.camera.left = -26;
    this.sun.shadow.camera.right = 26;
    this.sun.shadow.camera.top = 26;
    this.sun.shadow.camera.bottom = -26;
    this.sun.shadow.camera.near = 1;
    this.sun.shadow.camera.far = 160;
    this.sun.shadow.bias = -0.0008;
    this.sun.shadow.normalBias = 0.035;
    scene.add(this.sun);
    scene.add(this.sun.target);

    // A soft fill light from the opposite side keeps shadowed rider details readable.
    this.fill = new THREE.DirectionalLight(0x9fc8ff, 0.6);
    scene.add(this.fill);
    scene.add(this.fill.target);

    // Sky dome.
    this.skyUniforms = {
      topColor: { value: hexColor('#2d72b8') },
      midColor: { value: hexColor('#63a9da') },
      horizonColor: { value: hexColor('#ffd1a3') },
      groundColor: { value: hexColor('#e8b587') },
      sunColor: { value: hexColor('#fff0c4') },
      sunDir: { value: this.sunDir.clone() },
    };
    const skyMat = new THREE.ShaderMaterial({
      uniforms: this.skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: /* glsl */ `
        varying vec3 vDir;
        void main() {
          vDir = normalize(position);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        varying vec3 vDir;
        uniform vec3 topColor;
        uniform vec3 midColor;
        uniform vec3 horizonColor;
        uniform vec3 groundColor;
        uniform vec3 sunColor;
        uniform vec3 sunDir;

        void main() {
          vec3 d = normalize(vDir);
          float h = d.y;
          vec3 col = mix(horizonColor, topColor, smoothstep(-0.02, 0.72, h));
          float band = smoothstep(0.06, 0.28, h) * (1.0 - smoothstep(0.32, 0.74, h));
          col = mix(col, midColor, band * 0.55);
          float sd = max(dot(d, normalize(sunDir)), 0.0);
          float disc = smoothstep(0.9992, 0.99975, sd);
          col += sunColor * (disc * 1.8 + pow(sd, 48.0) * 0.34 + pow(sd, 7.0) * 0.12);
          col = mix(col, groundColor, smoothstep(0.02, -0.3, h) * 0.85);
          gl_FragColor = vec4(col, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `,
    });
    this.skyDome = new THREE.Mesh(new THREE.SphereGeometry(600, 32, 18), skyMat);
    this.skyDome.frustumCulled = false;
    this.skyDome.renderOrder = -20;
    this.skyDome.matrixAutoUpdate = false;
    scene.add(this.skyDome);

    // Distant low-poly mountain rings that follow the player.
    this.mountains = new THREE.Group();
    this.mountains.matrixAutoUpdate = false;
    scene.add(this.mountains);
    const rng = mulberry32(0x51a7c0de);
    const layers = [
      { dist: 175, count: 13, radius: [46, 78], height: [42, 78], color: 0x4f6881, snow: false, y: -38 },
      { dist: 285, count: 15, radius: [70, 118], height: [92, 158], color: 0x7086a2, snow: true, y: -42 },
      { dist: 395, count: 14, radius: [90, 150], height: [130, 205], color: 0x8fa1b9, snow: true, y: -45 },
    ];
    for (const layer of layers) {
      const baseMat = new THREE.MeshStandardMaterial({
        color: layer.color,
        roughness: 1,
        metalness: 0,
        flatShading: true,
        fog: false,
      });
      const snowMat = new THREE.MeshStandardMaterial({
        color: 0xf7ead9,
        roughness: 0.95,
        flatShading: true,
        fog: false,
      });
      for (let i = 0; i < layer.count; i++) {
        const angle = (i / layer.count) * TAU + (rng() - 0.5) * 0.32;
        const dist = layer.dist * (0.9 + rng() * 0.25);
        const r = layer.radius[0] + rng() * (layer.radius[1] - layer.radius[0]);
        const h = layer.height[0] + rng() * (layer.height[1] - layer.height[0]);
        const peak = new THREE.Mesh(new THREE.ConeGeometry(r, h, 6, 1), baseMat);
        peak.position.set(Math.sin(angle) * dist, layer.y + h / 2, -Math.cos(angle) * dist);
        peak.rotation.y = rng() * TAU;
        peak.scale.z = 0.62 + rng() * 0.35;
        this.mountains.add(peak);

        if (layer.snow) {
          const capH = h * (0.22 + rng() * 0.08);
          const capR = r * (capH / h);
          const cap = new THREE.Mesh(new THREE.ConeGeometry(capR, capH, 6, 1), snowMat);
          cap.position.set(peak.position.x, layer.y + h - capH / 2 + 0.5, peak.position.z);
          cap.rotation.y = peak.rotation.y;
          cap.scale.z = peak.scale.z;
          this.mountains.add(cap);
        }
      }
    }
    this.mountains.traverse((m) => {
      if (m.isMesh) m.matrixAutoUpdate = false;
    });
    // Baked matrices must be updated once after adding every child.
    this.mountains.children.forEach((m) => m.updateMatrix());

    // Puffy summer clouds.
    this.clouds = new THREE.Group();
    scene.add(this.clouds);
    const cloudGeo = new THREE.IcosahedronGeometry(1, 2);
    const cloudMat = new THREE.MeshBasicMaterial({
      color: 0xfff0dc,
      transparent: true,
      opacity: 0.82,
      depthWrite: false,
      fog: false,
    });
    const cloudCount = 9;
    const puffsPerCloud = 5;
    const cloudMesh = new THREE.InstancedMesh(cloudGeo, cloudMat, cloudCount * puffsPerCloud);
    cloudMesh.frustumCulled = false;
    cloudMesh.renderOrder = -5;
    const dummy = new THREE.Object3D();
    const crng = mulberry32(0xc10d5);
    let ci = 0;
    for (let c = 0; c < cloudCount; c++) {
      const cx = (crng() - 0.5) * 420;
      const cy = 42 + crng() * 46;
      const cz = -40 - crng() * 260;
      const baseScale = 6 + crng() * 7;
      for (let p = 0; p < puffsPerCloud; p++) {
        const off = (p - (puffsPerCloud - 1) / 2) * baseScale * 0.72;
        dummy.position.set(cx + off, cy + (crng() - 0.5) * baseScale * 0.35, cz + (crng() - 0.5) * baseScale * 0.4);
        const s = baseScale * (0.6 + crng() * 0.55) * (1 - Math.abs(p - 2) * 0.12);
        dummy.scale.set(s * 1.55, s * 0.62, s * 0.85);
        dummy.rotation.set(0, crng() * TAU, 0);
        dummy.updateMatrix();
        cloudMesh.setMatrixAt(ci++, dummy.matrix);
      }
    }
    cloudMesh.instanceMatrix.needsUpdate = true;
    this.clouds.add(cloudMesh);
  }

  /* ------------------------------------------------------------------ */
  /* Chunk lifecycle                                                     */
  /* ------------------------------------------------------------------ */

  reset() {
    for (const chunk of this.chunks.values()) this._disposeChunk(chunk);
    this.chunks.clear();
    this.collected.clear();
    this.time = 0;
    this.ensureChunks(0);
  }

  ensureChunks(playerS) {
    const center = chunkOf(Math.max(0, playerS));
    for (let i = center - TRACK.CHUNKS_BEHIND; i <= center + TRACK.CHUNKS_AHEAD; i++) {
      if (i < 0) continue;
      if (!this.chunks.has(i)) this._buildChunk(i);
    }
    for (const [index, chunk] of this.chunks) {
      if (index < center - TRACK.CHUNKS_BEHIND || index > center + TRACK.CHUNKS_AHEAD) {
        this._disposeChunk(chunk);
        this.chunks.delete(index);
      }
    }
  }

  _disposeChunk(chunk) {
    chunk.group.removeFromParent();
    chunk.terrain.geometry.dispose();
    for (const inst of chunk.instanced) inst.dispose();
    for (const mat of chunk.ownedMaterials) mat.dispose();
    chunk.group.clear();
  }

  _buildChunk(index) {
    const layout = buildChunkLayout(index);
    const chunk = {
      index,
      layout,
      group: new THREE.Group(),
      terrain: null,
      instanced: [],
      tokenMeshes: [],
      obstacleRoots: [],
      gateMeshes: [],
      ownedMaterials: [],
    };
    chunk.group.name = `chunk-${index}`;

    chunk.terrain = this._buildTerrain(layout);
    chunk.group.add(chunk.terrain);

    this._addScenery(chunk);
    this._addObstacles(chunk);
    this._addTokens(chunk);
    this._addFlags(chunk);
    this._addGates(chunk);

    this.group.add(chunk.group);
    this.chunks.set(index, chunk);
  }

  /* ------------------------------------------------------------------ */
  /* Terrain ribbon                                                      */
  /* ------------------------------------------------------------------ */

  _buildTerrain(layout) {
    const cols = TERRAIN_COLUMNS;
    const rows = TRACK.CHUNK_LENGTH + 1;
    const colCount = cols.length;
    const positions = new Float32Array(rows * colCount * 3);
    const colors = new Float32Array(rows * colCount * 3);
    const indices = [];

    for (let r = 0; r < rows; r++) {
      const s = layout.start + r;
      const cx = centerX(s);
      for (let c = 0; c < colCount; c++) {
        const u = cols[c];
        const i = r * colCount + c;
        positions[i * 3] = cx + u;
        positions[i * 3 + 1] = terrainY(s, u);
        positions[i * 3 + 2] = -s;
        this._terrainColor(s, u, this._c);
        colors[i * 3] = this._c.r;
        colors[i * 3 + 1] = this._c.g;
        colors[i * 3 + 2] = this._c.b;
      }
    }

    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < colCount - 1; c++) {
        const a = r * colCount + c;
        const b = a + 1;
        const d = a + colCount;
        const e = d + 1;
        indices.push(a, b, e, a, e, d);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setIndex(indices);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const mesh = new THREE.Mesh(geo, this.mats.terrain);
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    return mesh;
  }

  _terrainColor(s, u, out) {
    const P = this.palette;
    const au = Math.abs(u);
    const half = TRACK.HALF_WIDTH;
    const n = 0.5 + 0.5 * Math.sin(s * 1.31 + u * 1.73) * Math.sin(s * 0.47 - u * 2.11 + 1.0);
    const n2 = 0.5 + 0.5 * Math.sin(s * 0.37 + u * 0.83 + 2.1);

    if (au <= half) {
      // Sun-baked dirt trail.
      out.copy(P.dirtA).lerp(P.dirtB, 0.12 + n * 0.62);
      // Two worn wheel lines.
      const wheel = Math.exp(-Math.pow((au - 1.55) / 0.5, 2));
      out.lerp(P.dirtDark, wheel * 0.24);
      // Softer, darker trail margins.
      out.lerp(P.dirtEdge, smoothstep(half - 0.95, half, au) * 0.48);

      const kf = kickerFactor(s);
      if (kf > 0.015) {
        const lat = 1 - smoothstep(TRACK.KICKER_HALF, TRACK.KICKER_HALF + TRACK.KICKER_FADE, au);
        // Plank stripes across the wooden kicker.
        const plank = 0.5 + 0.5 * Math.sin(s * 3.1 + 0.6);
        out.lerp(P.rampA, lat * (0.3 + 0.42 * kf));
        out.lerp(P.rampB, lat * kf * plank * 0.42);
        // Dark painted edge rails.
        const rail = smoothstep(TRACK.KICKER_HALF - 0.25, TRACK.KICKER_HALF + 0.18, au) *
          (1 - smoothstep(TRACK.KICKER_HALF + TRACK.KICKER_FADE - 0.28, TRACK.KICKER_HALF + TRACK.KICKER_FADE + 0.05, au));
        out.lerp(P.dirtDark, rail * 0.62);
      }
      out.multiplyScalar(0.92 + 0.13 * n2);
      return out;
    }

    if (au <= 10) {
      // Shoulder blends from trodden earth into grass.
      this._c2.copy(P.dirtEdge).lerp(P.shoulder, smoothstep(half, 6.7, au));
      out.copy(this._c2).lerp(P.grassA, smoothstep(6.8, 10, au) * 0.86);
      out.lerp(P.grassB, n * 0.17 * smoothstep(6.8, 9, au));
      out.multiplyScalar(0.92 + 0.12 * n2);
      return out;
    }

    // Alpine meadow, dry golden patches and cooler shaded far hills.
    out.copy(P.grassA).lerp(P.grassB, n * 0.55 + 0.1);
    const dry = smoothstep(9, 24, au) * (0.45 + 0.55 * Math.sin(s * 0.105 + u * 0.29 + 0.9));
    out.lerp(P.grassDry, clamp(dry, 0, 1) * 0.55);
    const ridge = 0.5 + 0.5 * Math.sin(s * 0.23 + u * 0.06 + 0.3);
    out.lerp(P.grassDark, ridge * 0.3 + smoothstep(28, 110, au) * 0.5);
    out.lerp(P.grassFar, smoothstep(130, 330, au) * 0.72);
    out.multiplyScalar(0.9 + 0.16 * n2);
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Scenery (instanced trees, boulders, shrubs)                         */
  /* ------------------------------------------------------------------ */

  _addScenery(chunk) {
    const start = chunk.layout.start;
    const rng = mulberry32(hashSeed(chunk.index, 91));
    const dummy = this._dummy;

    /* ---- Pine trees ---- */
    const treeCount = 38;
    const trunk = new THREE.InstancedMesh(this.geos.trunk, this.mats.trunk, treeCount);
    const lower = new THREE.InstancedMesh(this.geos.leafLower, this.mats.leaves, treeCount);
    const upper = new THREE.InstancedMesh(this.geos.leafUpper, this.mats.leaves, treeCount);
    const leafPalette = [0x2f5a3c, 0x3c6b43, 0x4f7746, 0x647e45, 0x7c7f3f, 0xa57039, 0xb57d35];

    for (let i = 0; i < treeCount; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const u = side * (9.2 + Math.pow(rng(), 1.38) * 30);
      const s = start + rng() * TRACK.CHUNK_LENGTH;
      const sc = 0.72 + rng() * 0.85;
      const sx = sc * (0.86 + rng() * 0.26);
      const sy = sc * (0.9 + rng() * 0.28);
      dummy.position.set(centerX(s) + u, terrainY(s, u) - 0.08, -s);
      dummy.rotation.set((rng() - 0.5) * 0.07, rng() * TAU, (rng() - 0.5) * 0.07);
      dummy.scale.set(sx, sy, sx);
      dummy.updateMatrix();
      trunk.setMatrixAt(i, dummy.matrix);
      lower.setMatrixAt(i, dummy.matrix);
      upper.setMatrixAt(i, dummy.matrix);

      const autumnChance = rng();
      let colorIndex;
      if (autumnChance < 0.09) colorIndex = 5 + Math.floor(rng() * 2);
      else colorIndex = Math.floor(rng() * 5);
      this._c.setHex(leafPalette[colorIndex]);
      this._c.multiplyScalar(0.86 + rng() * 0.25);
      lower.setColorAt(i, this._c);
      this._c.multiplyScalar(1.1);
      upper.setColorAt(i, this._c);
    }
    for (const mesh of [trunk, lower, upper]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      chunk.group.add(mesh);
      chunk.instanced.push(mesh);
    }

    /* ---- Boulders on the hillside ---- */
    const boulderCount = 14;
    const boulders = new THREE.InstancedMesh(this.geos.boulder, this.mats.boulder, boulderCount);
    const rockPalette = [0x7f776d, 0x938878, 0x696864, 0x8d806f];
    for (let i = 0; i < boulderCount; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const u = side * (8.0 + Math.pow(rng(), 1.2) * 24);
      const s = start + rng() * TRACK.CHUNK_LENGTH;
      const sx = 0.3 + rng() * 0.85;
      const sy = sx * (0.55 + rng() * 0.35);
      const sz = sx * (0.75 + rng() * 0.35);
      dummy.position.set(centerX(s) + u, terrainY(s, u) + sy * 0.22, -s);
      dummy.rotation.set(rng() * 0.7, rng() * TAU, rng() * 0.5);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      boulders.setMatrixAt(i, dummy.matrix);
      this._c.setHex(rockPalette[Math.floor(rng() * rockPalette.length)]);
      this._c.multiplyScalar(0.88 + rng() * 0.2);
      boulders.setColorAt(i, this._c);
    }
    boulders.instanceMatrix.needsUpdate = true;
    if (boulders.instanceColor) boulders.instanceColor.needsUpdate = true;
    boulders.castShadow = true;
    boulders.receiveShadow = true;
    boulders.frustumCulled = false;
    chunk.group.add(boulders);
    chunk.instanced.push(boulders);

    /* ---- Low shrubs and golden tussocks ---- */
    const bushCount = 30;
    const bushes = new THREE.InstancedMesh(this.geos.bush, this.mats.bush, bushCount);
    const bushPalette = [0x557640, 0x6b8445, 0x8d8c49, 0xa38f4e, 0x41663f];
    for (let i = 0; i < bushCount; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const u = side * (6.9 + Math.pow(rng(), 1.25) * 30);
      const s = start + rng() * TRACK.CHUNK_LENGTH;
      const sx = 0.42 + rng() * 0.75;
      const sy = sx * (0.52 + rng() * 0.3);
      const sz = sx * (0.8 + rng() * 0.4);
      dummy.position.set(centerX(s) + u, terrainY(s, u) + sy * 0.4, -s);
      dummy.rotation.set(0, rng() * TAU, 0);
      dummy.scale.set(sx, sy, sz);
      dummy.updateMatrix();
      bushes.setMatrixAt(i, dummy.matrix);
      this._c.setHex(bushPalette[Math.floor(rng() * bushPalette.length)]);
      this._c.multiplyScalar(0.84 + rng() * 0.28);
      bushes.setColorAt(i, this._c);
    }
    bushes.instanceMatrix.needsUpdate = true;
    if (bushes.instanceColor) bushes.instanceColor.needsUpdate = true;
    bushes.receiveShadow = true;
    bushes.frustumCulled = false;
    chunk.group.add(bushes);
    chunk.instanced.push(bushes);
  }

  /* ------------------------------------------------------------------ */
  /* Obstacles                                                           */
  /* ------------------------------------------------------------------ */

  _addObstacles(chunk) {
    const rng = mulberry32(hashSeed(chunk.index, 311));
    for (const o of chunk.layout.obstacles) {
      const x = centerX(o.s) + o.u;
      const z = -o.s;
      const ground = terrainY(o.s, o.u);
      const root = new THREE.Group();
      root.position.set(x, ground, z);
      root.userData.obstacle = o;

      if (o.type === 'rock') {
        const geo = this.geos.rocks[o.variant % this.geos.rocks.length];
        const mesh = new THREE.Mesh(geo, this.mats.rock[o.variant % this.mats.rock.length]);
        mesh.scale.set(o.radius * 1.06, o.radius * 0.92, o.radius * 0.96);
        mesh.position.y = o.radius * 0.33;
        mesh.rotation.set(rng() * 0.4, rng() * TAU, rng() * 0.25);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        root.add(mesh);
      } else if (o.type === 'log') {
        const mesh = new THREE.Mesh(this.geos.log, [this.mats.logBark, this.mats.logCut, this.mats.logCut]);
        mesh.scale.set(o.halfWidth * 2, 1, 1);
        mesh.position.y = 0.27;
        mesh.rotation.y = (rng() - 0.5) * 0.08;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        root.add(mesh);

        // A little branch stub gives the silhouette more character.
        const stub = new THREE.Mesh(this.geos.logStub, this.mats.logBark);
        stub.position.set(o.halfWidth * 0.38, 0.3, 0.5);
        stub.rotation.set(0.75, 0.25, -0.25);
        stub.castShadow = true;
        root.add(stub);
      } else {
        const scale = o.radius / 0.5;
        const group = new THREE.Group();
        group.scale.set(scale, 1, scale);
        const body = new THREE.Mesh(this.geos.stump, this.mats.stump);
        const top = new THREE.Mesh(this.geos.stumpTop, this.mats.stumpTop);
        body.castShadow = true;
        body.receiveShadow = true;
        top.castShadow = true;
        group.add(body, top);
        group.rotation.y = rng() * TAU;
        root.add(group);

        // Moss tuft at the base.
        const moss = new THREE.Mesh(this.geos.moss, this.mats.moss);
        moss.scale.set(1.2, 0.45, 0.9);
        moss.position.set(0.35, 0.08, 0.24);
        root.add(moss);
      }

      chunk.group.add(root);
      chunk.obstacleRoots.push(root);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Coins                                                               */
  /* ------------------------------------------------------------------ */

  _addTokens(chunk) {
    const layout = chunk.layout;
    layout.tokens.forEach((t, i) => {
      const mesh = new THREE.Mesh(this.geos.token, this.mats.token);
      const baseY = terrainY(t.s, t.u) + 1.18;
      mesh.position.set(centerX(t.s) + t.u, baseY, -t.s);
      mesh.rotation.y = i * 0.55;
      mesh.visible = !this.collected.has(t.id);
      mesh.userData.tokenId = t.id;
      chunk.group.add(mesh);
      chunk.tokenMeshes.push({ data: t, mesh, baseY, phase: i * 0.63 + layout.index * 0.31 });
    });
  }

  /* ------------------------------------------------------------------ */
  /* Kicker flags                                                        */
  /* ------------------------------------------------------------------ */

  _addFlags(chunk) {
    for (const k of chunk.layout.kickers) {
      const s = k.s + 1.1;
      for (const side of SIDES) {
        const u = side * 4.72;
        const x = centerX(s) + u;
        const z = -s;
        const ground = terrainY(s, u);
        const pole = new THREE.Mesh(this.geos.flagPole, this.mats.flagPole);
        pole.position.set(x, ground - 0.05, z);
        pole.castShadow = true;
        const flag = new THREE.Mesh(this.geos.flag, this.mats.flag);
        flag.position.set(x, ground + 3.38, z - 0.02);
        flag.scale.x = -side;
        flag.castShadow = true;
        chunk.group.add(pole, flag);

        // A painted white marker band near the top of the pole.
        const band = new THREE.Mesh(this.geos.flagBand, this.mats.flagBand);
        band.position.set(x, ground + 3.05, z);
        chunk.group.add(band);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Gates and banners                                                   */
  /* ------------------------------------------------------------------ */

  _makeBannerTexture(kind, headline, subline) {
    const key = `${kind}-${headline}-${subline}`;
    if (this.bannerTextures.has(key)) return this.bannerTextures.get(key);

    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 152;
    const ctx = canvas.getContext('2d');

    if (kind === 'start') {
      const grad = ctx.createLinearGradient(0, 0, 1024, 0);
      grad.addColorStop(0, '#ff6a2b');
      grad.addColorStop(0.5, '#ffb43c');
      grad.addColorStop(1, '#ff6a2b');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 1024, 152);
      ctx.fillStyle = '#173d3e';
      ctx.fillRect(14, 14, 996, 124);
      ctx.strokeStyle = '#ffd57b';
      ctx.lineWidth = 4;
      ctx.strokeRect(25, 25, 974, 102);
    } else {
      ctx.fillStyle = '#0b393b';
      ctx.fillRect(0, 0, 1024, 152);
      ctx.strokeStyle = '#f6b93f';
      ctx.lineWidth = 8;
      ctx.strokeRect(10, 10, 1004, 132);
      ctx.fillStyle = '#f6b93f';
      ctx.fillRect(30, 126, 964, 6);
    }

    // Hazard chevrons on both ends.
    for (const flip of [false, true]) {
      ctx.save();
      if (flip) {
        ctx.translate(1024, 0);
        ctx.scale(-1, 1);
      }
      ctx.fillStyle = '#ffb43c';
      for (let i = 0; i < 3; i++) {
        const x = 38 + i * 34;
        ctx.beginPath();
        ctx.moveTo(x, 44);
        ctx.lineTo(x + 20, 44);
        ctx.lineTo(x + 50, 76);
        ctx.lineTo(x + 20, 108);
        ctx.lineTo(x, 108);
        ctx.lineTo(x + 30, 76);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (kind === 'start') {
      ctx.fillStyle = '#ffd57b';
      ctx.font = '400 65px Bungee, Impact, sans-serif';
      ctx.fillText(headline, 512, 64);
      ctx.fillStyle = '#b9e5dd';
      ctx.font = '700 25px Outfit, Arial, sans-serif';
      ctx.letterSpacing = '8px';
      ctx.fillText(subline, 512, 111);
    } else {
      ctx.fillStyle = '#ffe3a0';
      ctx.font = '400 61px Bungee, Impact, sans-serif';
      ctx.fillText(headline, 512, 66);
      ctx.fillStyle = '#8fd1ca';
      ctx.font = '700 25px Outfit, Arial, sans-serif';
      ctx.fillText(subline, 512, 115);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    tex.needsUpdate = true;
    this.bannerTextures.set(key, tex);
    return tex;
  }

  _buildArch(s, kind, headline, subline, chunk) {
    const root = new THREE.Group();
    root.position.set(centerX(s), baseY(s), -s);
    const postX = TRACK.HALF_WIDTH + 0.58;

    for (const side of SIDES) {
      const post = new THREE.Mesh(this.geos.gatePost, this.mats.gatePost);
      post.position.x = side * postX;
      post.castShadow = true;
      post.receiveShadow = true;
      root.add(post);

      const cap = new THREE.Mesh(this.geos.gateCap, this.mats.gateLantern);
      cap.position.set(side * postX, 5.28, 0);
      root.add(cap);

      // A diagonal brace against each post.
      const brace = new THREE.Mesh(
        new THREE.BoxGeometry(0.72, 0.1, 0.1),
        this.mats.gatePost,
      );
      brace.position.set(side * (postX - 0.3), 4.55, 0.12);
      brace.rotation.z = side * Math.PI * 0.25;
      root.add(brace);
    }

    const tex = this._makeBannerTexture(kind, headline, subline);
    const bannerMat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.8,
      metalness: 0,
      emissive: 0xffffff,
      emissiveIntensity: 0.07,
    });
    const banner = new THREE.Mesh(this.geos.banner, bannerMat);
    banner.position.set(0, 4.28, 0.14);
    root.add(banner);
    chunk.ownedMaterials.push(bannerMat);

    // Back face so the banner still reads if the camera ever swings behind it.
    const back = new THREE.Mesh(this.geos.banner, this.mats.gateBannerBase);
    back.position.set(0, 4.28, -0.05);
    back.rotation.y = Math.PI;
    root.add(back);

    chunk.group.add(root);
    return root;
  }

  _addGates(chunk) {
    const s = chunk.layout.start;
    if (s === 0) {
      chunk.gateMeshes.push(this._buildArch(7, 'start', 'RIDGELINE', 'DROP IN  •  HOLD ON', chunk));
    }
    for (const gate of chunk.layout.checkpoints) {
      const arch = this._buildArch(
        gate.s,
        'checkpoint',
        `CHECKPOINT ${String(gate.index).padStart(2, '0')}`,
        `GATE ${gate.index}  •  +${TRACK.CHECKPOINT_TIME} SEC`,
        chunk,
      );
      chunk.gateMeshes.push(arch);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Runtime queries                                                     */
  /* ------------------------------------------------------------------ */

  update(playerS, elapsed) {
    this.time = elapsed;
    this.ensureChunks(playerS);

    for (const chunk of this.chunks.values()) {
      for (const item of chunk.tokenMeshes) {
        if (!item.mesh.visible) continue;
        item.mesh.rotation.y = elapsed * 2.7 + item.phase;
        item.mesh.position.y = item.baseY + Math.sin(elapsed * 2.4 + item.phase) * 0.13;
      }
    }
  }

  setEnvironmentFocus(camera, playerPos) {
    const cam = camera;
    this.skyDome.position.copy(cam.position);
    this.skyDome.updateMatrix();
    const p = playerPos;
    this.mountains.position.set(cam.position.x, p.y - 30, cam.position.z);
    this.mountains.updateMatrix();
    this.clouds.position.set(cam.position.x, p.y, cam.position.z);

    this.sun.position.set(p.x + this.sunDir.x * 72, p.y + 62, p.z + this.sunDir.z * 72);
    this.sun.target.position.set(p.x, p.y, p.z);
    this.sun.target.updateMatrixWorld();
    this.fill.position.set(p.x + 38, p.y + 26, p.z + 42);
    this.fill.target.position.set(p.x, p.y, p.z);
    this.fill.target.updateMatrixWorld();
  }

  /** Returns newly collected token entries for this frame. */
  collectTokens(s, u, feetY) {
    const got = [];
    const center = chunkOf(s);
    for (let i = center - 1; i <= center + 1; i++) {
      const chunk = this.chunks.get(i);
      if (!chunk) continue;
      for (const item of chunk.tokenMeshes) {
        const t = item.data;
        if (this.collected.has(t.id)) continue;
        if (Math.abs(t.s - s) < 1.4 && Math.abs(t.u - u) < 1.05 && Math.abs(item.baseY - (feetY + 1.05)) < 2.35) {
          this.collected.add(t.id);
          item.mesh.visible = false;
          got.push(item);
        }
      }
    }
    return got;
  }

  nearbyObstacles(s) {
    const center = chunkOf(s);
    const list = [];
    for (let i = center - 1; i <= center + 1; i++) {
      const chunk = this.chunks.get(i);
      if (chunk) list.push(...chunk.layout.obstacles);
    }
    return list;
  }

  /** Finds a clear spot slightly uphill of s for a quick respawn. */
  findRespawn(s) {
    const obstacles = this.nearbyObstacles(s);
    const from = Math.max(1.5, s - 7.5);
    for (let d = 0; d <= 34; d += 0.75) {
      const candidate = from - d;
      if (candidate < 1.5) break;
      if (Math.abs(candidate - s) < 0.5) continue;
      if (isSafeSpot(candidate, obstacles, 0.72)) return candidate;
    }
    return from;
  }

  getCheckpointGate(s) {
    const chunk = this.chunks.get(chunkOf(s));
    return chunk?.gateMeshes ?? [];
  }
}

import * as THREE from 'three';
import { Sky } from '../vendor/addons/objects/Sky.js';
import { EffectComposer } from '../vendor/addons/postprocessing/EffectComposer.js';
import { RenderPass } from '../vendor/addons/postprocessing/RenderPass.js';
import { ShaderPass } from '../vendor/addons/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from '../vendor/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from '../vendor/addons/postprocessing/OutputPass.js';
import { SSAOPass } from '../vendor/addons/postprocessing/SSAOPass.js';
import { ModelRig } from './ModelRig.js';
import { Rider } from './rider.js';
import { ParticlePool } from './particles.js';
import { makeNoiseTexture } from './assets.js';
import { clamp } from './track.js';

/**
 * World — the photoreal Jerez environment.
 *
 * Owns: sky + sun + IBL, the scaled track model with upgraded materials, the
 * rigged bike + procedural rider, garage turntable studio, skidmarks, and the
 * post-processing composer (quality-tiered).
 */

export const QUALITY_TIERS = {
  ultra: { pixelRatioCap: 2, ssao: true, bloom: true, bloomStrength: 0.34, shadowMap: 2048, transmission: true, label: 'Ultra' },
  high: { pixelRatioCap: 1.75, ssao: false, bloom: true, bloomStrength: 0.28, shadowMap: 2048, transmission: true, label: 'High' },
  balanced: { pixelRatioCap: 1, ssao: false, bloom: false, bloomStrength: 0, shadowMap: 1024, transmission: false, label: 'Balanced' },
};

/** Chromatic aberration + speed-driven radial blur + vignette, in one pass. */
const GradeShader = {
  name: 'RIDGELINEGradeShader',
  uniforms: {
    tDiffuse: { value: null },
    uSpeed: { value: 0 },
    uVignette: { value: 0.42 },
    uAberration: { value: 0.0016 },
  },
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */`
    uniform sampler2D tDiffuse;
    uniform float uSpeed;
    uniform float uVignette;
    uniform float uAberration;
    varying vec2 vUv;
    void main() {
      vec2 c = vUv - 0.5;
      float r = length(c);
      vec2 dir = c / max(r, 1e-5);
      vec3 col = vec3(0.0);
      float total = 0.0;
      for (int i = 0; i < 6; i++) {
        float t = float(i) / 5.0;
        float w = 1.0 - t * 0.45;
        float scale = 1.0 - uSpeed * 0.16 * t;
        vec2 p = c * scale + 0.5;
        float ab = uAberration * (0.55 + uSpeed * 1.6) * (0.35 + r);
        col.r += texture2D(tDiffuse, p + dir * ab).r * w;
        col.g += texture2D(tDiffuse, p).g * w;
        col.b += texture2D(tDiffuse, p - dir * ab).b * w;
        total += w;
      }
      col /= total;
      float vig = smoothstep(0.95, 0.3, r);
      col *= mix(1.0, vig, uVignette);
      gl_FragColor = vec4(col, 1.0);
    }
  `,
};

const SUN_ELEVATION = 11; // golden hour over Andalusia
const SUN_AZIMUTH = 118;

export class World {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {THREE.PerspectiveCamera} camera
   * @param {import('./assets.js').AssetLibrary} assets
   * @param {object} [options] { quality, reducedMotion, maxAnisotropy }
   */
  constructor(renderer, scene, camera, assets, options = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.assets = assets;
    this.track = assets.track;
    this.quality = options.quality in QUALITY_TIERS ? options.quality : 'high';
    this.tier = QUALITY_TIERS[this.quality];
    this.reducedMotion = Boolean(options.reducedMotion);
    this.time = 0;
    this.garageMode = true;

    this.group = new THREE.Group();
    this.group.name = 'World';
    scene.add(this.group);

    this._v = new THREE.Vector3();
    this._q = new THREE.Quaternion();
    this._e = new THREE.Euler(0, 0, 0, 'YXZ');

    this._buildSkyAndSun();
    this._buildTrack();
    this._buildBike();
    this._buildGarage();
    this._buildSkidmarks();
    this.particles = new ParticlePool(scene, { max: 220, size: 0.24 });
    this._dustAcc = 0;
    this._smokeAcc = 0;
    this._sparkAcc = 0;
    this._buildComposer();
    this.setGarageMode(true);
  }

  /* ------------------------------------------------------------------ */
  /* Sky, sun, IBL, fog                                                  */
  /* ------------------------------------------------------------------ */

  _buildSkyAndSun() {
    const sky = new Sky();
    sky.scale.setScalar(6000);
    const u = sky.material.uniforms;
    u.turbidity.value = 3.4;
    u.rayleigh.value = 1.8;
    u.mieCoefficient.value = 0.006;
    u.mieDirectionalG.value = 0.85;
    const phi = THREE.MathUtils.degToRad(90 - SUN_ELEVATION);
    const theta = THREE.MathUtils.degToRad(SUN_AZIMUTH);
    this.sunDir = new THREE.Vector3().setFromSphericalCoords(1, phi, theta);
    u.sunPosition.value.copy(this.sunDir);
    this.sky = sky;
    this.group.add(sky);

    const sun = new THREE.DirectionalLight(0xffe6c4, 3.0);
    sun.name = 'sun';
    sun.castShadow = true;
    sun.shadow.mapSize.setScalar(this.tier.shadowMap);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 260;
    const S = 42;
    sun.shadow.camera.left = -S;
    sun.shadow.camera.right = S;
    sun.shadow.camera.top = S;
    sun.shadow.camera.bottom = -S;
    sun.shadow.bias = -0.00035;
    sun.shadow.normalBias = 0.02;
    this.group.add(sun);
    this.group.add(sun.target);
    this.sun = sun;

    const hemi = new THREE.HemisphereLight(0xcfe8ff, 0x54452f, 0.55);
    this.group.add(hemi);
    this.hemi = hemi;

    // IBL from the sky itself via PMREM.
    try {
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      pmrem.compileEquirectangularShader();
      const envRT = pmrem.fromScene(sky);
      this.scene.environment = envRT.texture;
      this.scene.environmentIntensity = 0.85;
      pmrem.dispose();
    } catch {
      /* IBL is a progressive enhancement */
    }

    this.scene.fog = new THREE.FogExp2(0xd8c7a8, 0.0016);
  }

  /* ------------------------------------------------------------------ */
  /* Track model                                                         */
  /* ------------------------------------------------------------------ */

  _buildTrack() {
    const trackGroup = new THREE.Group();
    trackGroup.name = 'JerezCircuit';
    const scale = this.assets.trackScale || 1;
    trackGroup.scale.setScalar(scale);

    const asphaltDetail = makeNoiseTexture(256);
    asphaltDetail.repeat.set(240, 240);
    asphaltDetail.anisotropy = 16;

    const maxAniso = Math.max(1, Math.min(16, this.renderer.capabilities?.getMaxAnisotropy?.() ?? 8));
    let meshes = 0;
    this.assets.trackScene.traverse((obj) => {
      if (!obj.isMesh) return;
      meshes++;
      obj.castShadow = true;
      obj.receiveShadow = true;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat) continue;
        mat.anisotropy = maxAniso;
        for (const slot of ['map', 'normalMap', 'roughnessMap', 'aoMap', 'emissiveMap']) {
          if (mat[slot]) {
            mat[slot].anisotropy = maxAniso;
            mat[slot].needsUpdate = true;
          }
        }
        const name = (mat.name || '').toLowerCase();
        if (name.includes('road') || name.includes('circuit')) {
          // Multi-scale micro grain on the racing surface.
          mat.bumpMap = asphaltDetail;
          mat.bumpScale = 0.012;
          mat.roughness = Math.max(mat.roughness ?? 0.9, 0.82);
          mat.envMapIntensity = 0.9;
          obj.castShadow = false; // the road only receives
        } else if (name.includes('cordoli') || name.includes('kerb') || name.includes('linee')) {
          mat.roughness = 0.6;
          mat.envMapIntensity = 0.7;
        } else if (name.includes('grass') || name.includes('herba') || name.includes('terra')) {
          mat.roughness = 0.95;
          mat.envMapIntensity = 0.4;
        }
        mat.needsUpdate = true;
      }
    });
    this.trackMeshes = meshes;
    trackGroup.add(this.assets.trackScene);
    this.group.add(trackGroup);
    this.trackGroup = trackGroup;
  }

  /* ------------------------------------------------------------------ */
  /* Bike + rider                                                        */
  /* ------------------------------------------------------------------ */

  _buildBike() {
    const spec = this.assets.bikeSpec;
    this.rig = new ModelRig(this.assets.bikeScene, spec, {
      maxAnisotropy: 16,
      shadows: true,
      quality: this.quality,
    });
    this.bikeGroup = new THREE.Group();
    this.bikeGroup.name = 'Bike';
    this.bikeGroup.rotation.order = 'YXZ';
    this.bikeGroup.add(this.rig.root);
    this.group.add(this.bikeGroup);

    this.rider = new Rider({ accent: spec.liveries?.[0]?.accent ?? '#1c69d4' });
    this.bikeGroup.add(this.rider.group);

    this.rig.setLivery(spec.liveries?.[0] || null);
    this.rig.setPose({ steerAngle: 0, forkTravel: 0.012, rearTravel: 0 });
  }

  setLivery(livery) {
    this.rig?.setLivery(livery);
    this.rider?.setAccent(livery?.accent);
  }

  /* ------------------------------------------------------------------ */
  /* Garage turntable studio                                             */
  /* ------------------------------------------------------------------ */

  _buildGarage() {
    const g = new THREE.Group();
    g.name = 'GarageStudio';

    const floorGeo = new THREE.CylinderGeometry(3.4, 3.55, 0.12, 72);
    const floorMat = new THREE.MeshPhysicalMaterial({
      color: 0x14161c,
      roughness: 0.24,
      metalness: 0.55,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.15,
    });
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.position.y = -0.06;
    floor.receiveShadow = true;
    g.add(floor);

    const ringGeo = new THREE.TorusGeometry(3.45, 0.03, 8, 96);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xffbf45,
      emissive: 0xffbf45,
      emissiveIntensity: 1.6,
      roughness: 0.4,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.02;
    g.add(ring);

    const backMat = new THREE.MeshStandardMaterial({
      color: 0x0a0d12,
      roughness: 0.9,
      metalness: 0.1,
      side: THREE.BackSide,
    });
    const dome = new THREE.Mesh(new THREE.SphereGeometry(14, 32, 16), backMat);
    g.add(dome);

    const key = new THREE.SpotLight(0xfff2dd, 260, 18, 0.5, 0.55, 1.4);
    key.position.set(3.4, 5.2, 2.6);
    key.castShadow = true;
    key.shadow.mapSize.setScalar(1024);
    key.shadow.bias = -0.0004;
    g.add(key);
    g.add(key.target);

    const rim = new THREE.SpotLight(0x9dd8ff, 120, 18, 0.6, 0.6, 1.2);
    rim.position.set(-4.2, 3.4, -3.0);
    g.add(rim);
    g.add(rim.target);

    const fill = new THREE.PointLight(0xffd9a0, 24, 14, 1.6);
    fill.position.set(-1.5, 2.0, 4.0);
    g.add(fill);

    g.visible = false;
    this.group.add(g);
    this.garage = g;
    this.garageLights = [key, rim, fill];
    this.turntable = 0.6;
  }

  /** Between the garage studio and the circuit. */
  setGarageMode(on) {
    this.garageMode = Boolean(on);
    this.particles?.clear();
    for (const m of this.skidPool || []) m.visible = false;
    this.garage.visible = this.garageMode;
    this.trackGroup.visible = !this.garageMode;
    this.sky.visible = !this.garageMode;
    this.sun.visible = !this.garageMode;
    this.hemi.visible = !this.garageMode;
    this.scene.fog = this.garageMode ? null : new THREE.FogExp2(0xd8c7a8, 0.0016);
    if (this.garageMode) {
      this.scene.environmentIntensity = 0.55;
      this.bikeGroup.position.set(0, 0.001, 0);
      this.bikeGroup.quaternion.identity();
      this.rig.setPose({ steerAngle: 0.0, forkTravel: 0.012, rearTravel: 0 });
      this.rider.update(0, { speed: 0, lean: 0, throttle: 0 });
    } else {
      this.scene.environmentIntensity = 0.85;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Skidmarks                                                           */
  /* ------------------------------------------------------------------ */

  _buildSkidmarks() {
    const MAX = 140;
    const geo = new THREE.PlaneGeometry(0.14, 0.5);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      color: 0x0a0a0c,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    this.skidPool = [];
    this.skidCursor = 0;
    this.skidDist = 0;
    for (let i = 0; i < MAX; i++) {
      const m = new THREE.Mesh(geo, mat.clone());
      m.visible = false;
      m.renderOrder = 1;
      this.group.add(m);
      this.skidPool.push(m);
    }
  }

  _dropSkid(x, y, z, heading, strength) {
    const m = this.skidPool[this.skidCursor];
    this.skidCursor = (this.skidCursor + 1) % this.skidPool.length;
    m.visible = true;
    m.position.set(x, y + 0.015, z);
    m.rotation.y = heading;
    m.material.opacity = clamp(0.14 + strength * 0.42, 0, 0.6);
    m.userData.fade = 22; // seconds until faded out
  }

  /* ------------------------------------------------------------------ */
  /* Post-processing                                                     */
  /* ------------------------------------------------------------------ */

  _buildComposer() {
    this.composer = null;
    this.gradePass = null;
    this.ssaoPass = null;
    this.bloomPass = null;
    if (this.reducedMotion && this.quality === 'balanced') return;
    try {
      const size = new THREE.Vector2();
      this.renderer.getSize(size);
      const composer = new EffectComposer(this.renderer);
      composer.addPass(new RenderPass(this.scene, this.camera));

      if (this.tier.ssao) {
        try {
          const ssao = new SSAOPass(this.scene, this.camera, size.x, size.y);
          ssao.kernelRadius = 0.5;
          ssao.minDistance = 0.001;
          ssao.maxDistance = 0.12;
          composer.addPass(ssao);
          this.ssaoPass = ssao;
        } catch {
          /* SSAO is optional per-tier */
        }
      }

      if (this.tier.bloom) {
        const bloom = new UnrealBloomPass(size, this.tier.bloomStrength, 0.55, 0.86);
        composer.addPass(bloom);
        this.bloomPass = bloom;
      }

      const grade = new ShaderPass(GradeShader);
      grade.uniforms.uVignette.value = this.reducedMotion ? 0.18 : 0.42;
      composer.addPass(grade);
      this.gradePass = grade;

      composer.addPass(new OutputPass());
      this.composer = composer;
    } catch {
      this.composer = null;
    }
  }

  setSize(width, height) {
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.composer?.setSize(width, height);
  }

  setPixelRatio(ratio) {
    this.renderer.setPixelRatio(ratio);
    const size = new THREE.Vector2();
    this.renderer.getSize(size);
    this.composer?.setPixelRatio?.(ratio);
    this.composer?.setSize(size.x, size.y);
  }

  /* ------------------------------------------------------------------ */
  /* Frame update                                                        */
  /* ------------------------------------------------------------------ */

  /**
   * @param {number} dt
   * @param {object|null} tlm MotoSim telemetry (null in garage mode)
   * @param {object} [extras] { speedNorm (0..1) for post FX }
   */
  update(dt, tlm, extras = {}) {
    this.time += dt;
    const speedNorm = clamp(extras.speedNorm ?? 0, 0, 1);

    if (this.garageMode || !tlm) {
      this.turntable += dt * 0.22 * (this.reducedMotion ? 0.35 : 1);
      this.bikeGroup.rotation.y = this.turntable;
      this.rig.update(dt, {
        speed: 0,
        engineOn: true,
        rpm: this.assets.bikeSpec.physics.engine.idleRpm + 140 * Math.sin(this.time * 2.1),
        engineTemp: 0.3,
        brake: 0,
      });
      this.rider.update(dt, { speed: 0, lean: 0, throttle: 0 });
      if (this.gradePass) this.gradePass.uniforms.uSpeed.value = 0;
      return;
    }

    // ---- place the bike on the circuit --------------------------------
    this.bikeGroup.position.set(tlm.x, tlm.y, tlm.z);
    const lean = tlm.lean ?? 0;
    const pitch = tlm.pitch ?? 0;
    this.bikeGroup.rotation.set(0, tlm.heading ?? 0, 0);
    this.bikeGroup.rotateZ(lean);
    this.bikeGroup.rotateX(-pitch);

    this.rig.update(dt, tlm);
    this.rider.update(dt, tlm);

    // ---- sun shadow frustum follows the bike --------------------------
    const bs = this.bikeGroup.position;
    this.sun.position.set(
      bs.x + this.sunDir.x * 120,
      bs.y + this.sunDir.y * 120,
      bs.z + this.sunDir.z * 120,
    );
    this.sun.target.position.copy(bs);
    this.sun.target.updateMatrixWorld();

    // ---- skidmarks -----------------------------------------------------
    const slip = Math.max(tlm.rearSlip ?? 0, tlm.frontSlip ?? 0);
    if (slip > 0.34 && tlm.speed > 4 && !tlm.crashed) {
      this.skidDist += tlm.speed * dt;
      if (this.skidDist > 0.42) {
        this.skidDist = 0;
        const back = 0.72;
        const fx = Math.sin(tlm.heading);
        const fz = -Math.cos(tlm.heading);
        this._dropSkid(tlm.x - fx * back, tlm.y, tlm.z - fz * back, tlm.heading, slip);
      }
    }
    for (const m of this.skidPool) {
      if (!m.visible) continue;
      m.userData.fade -= dt;
      if (m.userData.fade <= 0) m.visible = false;
      else if (m.userData.fade < 3) m.material.opacity = Math.max(0, m.material.opacity - dt * 0.18);
    }

    // ---- particles: dust, burnout smoke, crash sparks ----------------------
    if (this.particles) {
      const back = 0.72;
      const rearX = tlm.x - Math.sin(tlm.heading) * back;
      const rearZ = tlm.z + Math.cos(tlm.heading) * back;
      if (tlm.offTrack && tlm.speed > 5) {
        this._dustAcc += dt * tlm.speed;
        if (this._dustAcc > 1.1) {
          this._dustAcc = 0;
          this.particles.emit({
            x: rearX, y: tlm.y + 0.06, z: rearZ,
            vx: (Math.random() - 0.5) * 1.6, vy: 0.7 + Math.random(), vz: (Math.random() - 0.5) * 1.6,
            life: 0.9, gravity: 1.4, drag: 1.1, color: 0xb59e78, colorJitter: 0.2,
          });
        }
      }
      if (tlm.rearSlip > 0.55 && tlm.speed > 4 && tlm.throttle > 0.5) {
        this._smokeAcc += dt * (tlm.rearSlip + 0.2);
        if (this._smokeAcc > 0.09) {
          this._smokeAcc = 0;
          this.particles.emit({
            x: rearX, y: tlm.y + 0.08, z: rearZ,
            vx: (Math.random() - 0.5) * 0.8, vy: 0.9 + Math.random() * 1.2, vz: (Math.random() - 0.5) * 0.8,
            life: 1.4, gravity: -0.6, drag: 1.0, color: 0xd8d8d8, colorJitter: 0.1,
          });
        }
      }
      if (tlm.crashed && tlm.speed > 8) {
        this._sparkAcc += dt;
        if (this._sparkAcc > 0.06) {
          this._sparkAcc = 0;
          this.particles.emit({
            x: tlm.x, y: tlm.y + 0.12, z: tlm.z,
            vx: (Math.random() - 0.5) * 7, vy: 1.5 + Math.random() * 3, vz: (Math.random() - 0.5) * 7,
            life: 0.5, gravity: 12, drag: 0.4, color: 0xffb347, colorJitter: 0.35,
          });
        }
      }
      this.particles.update(dt);
    }

    // ---- post uniforms --------------------------------------------------
    if (this.gradePass) {
      const target = this.reducedMotion ? 0 : speedNorm * speedNorm;
      this.gradePass.uniforms.uSpeed.value += (target - this.gradePass.uniforms.uSpeed.value) * Math.min(1, dt * 4);
    }
  }

  /** Renders through the composer when available, else straight to the canvas. */
  render() {
    if (this.composer) this.composer.render();
    else this.renderer.render(this.scene, this.camera);
  }

  /** Precomputes the minimap path for a canvas of the given size. */
  buildMinimap(width, height, padding = 8) {
    const b = this.track.bounds;
    const spanX = b.maxX - b.minX;
    const spanZ = b.maxZ - b.minZ;
    const scale = Math.min((width - padding * 2) / spanX, (height - padding * 2) / spanZ);
    const ox = (width - spanX * scale) / 2;
    const oy = (height - spanZ * scale) / 2;
    const pts = [];
    for (let i = 0; i < this.track.count; i += 4) {
      pts.push([ox + (this.track.x[i] - b.minX) * scale, oy + (this.track.z[i] - b.minZ) * scale]);
    }
    this.minimap = { pts, scale, ox, oy, width, height };
    return this.minimap;
  }

  /** Draws track outline + bike position onto a 2D canvas context. */
  drawMinimap(ctx, tlm) {
    const mm = this.minimap;
    if (!mm) return;
    ctx.clearRect(0, 0, mm.width, mm.height);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(255, 243, 223, 0.28)';
    ctx.lineWidth = 5;
    ctx.beginPath();
    for (let i = 0; i < mm.pts.length; i++) {
      const [x, y] = mm.pts[i];
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255, 243, 223, 0.75)';
    ctx.lineWidth = 1.4;
    ctx.stroke();

    if (tlm) {
      const b = this.track.bounds;
      const px = mm.ox + (tlm.x - b.minX) * mm.scale;
      const py = mm.oy + (tlm.z - b.minZ) * mm.scale;
      ctx.fillStyle = '#ffbf45';
      ctx.beginPath();
      ctx.arc(px, py, 3.4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  dispose() {
    this.rig?.dispose();
    this.rider?.dispose?.();
  }
}

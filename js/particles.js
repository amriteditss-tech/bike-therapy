import * as THREE from 'three';

/**
 * A tiny pooled point-sprite system for dust, coin bursts, sparks and crash debris.
 * One additive Points draw call keeps it fast on phones.
 */
export class ParticlePool {
  constructor(scene, { max = 320, size = 0.2 } = {}) {
    this.max = max;
    this.cursor = 0;

    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 64;
    const ctx = canvas.getContext('2d');
    const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.35, 'rgba(255,255,255,0.85)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
    const sprite = new THREE.CanvasTexture(canvas);
    sprite.colorSpace = THREE.SRGBColorSpace;

    const positions = new Float32Array(max * 3);
    const colors = new Float32Array(max * 3);
    for (let i = 0; i < max; i++) positions[i * 3 + 1] = -9999;
    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    this.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.posAttr = this.geometry.attributes.position;
    this.colAttr = this.geometry.attributes.color;

    const mat = new THREE.PointsMaterial({
      size,
      map: sprite,
      vertexColors: true,
      transparent: true,
      opacity: 0.95,
      alphaTest: 0.015,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      sizeAttenuation: true,
    });
    this.points = new THREE.Points(this.geometry, mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = 10;
    scene.add(this.points);

    this.particles = Array.from({ length: max }, () => ({
      active: false,
      x: 0, y: 0, z: 0,
      vx: 0, vy: 0, vz: 0,
      life: 0, maxLife: 1,
      gravity: 0, drag: 0,
      r: 1, g: 1, b: 1,
    }));
    this._color = new THREE.Color();
  }

  emit({ x, y, z, vx = 0, vy = 0, vz = 0, life = 0.6, gravity = 9, drag = 1.5, color = 0xffffff, colorJitter = 0 }) {
    const p = this.particles[this.cursor];
    this.cursor = (this.cursor + 1) % this.max;
    p.active = true;
    p.x = x; p.y = y; p.z = z;
    p.vx = vx; p.vy = vy; p.vz = vz;
    p.life = life;
    p.maxLife = life;
    p.gravity = gravity;
    p.drag = drag;
    this._color.setHex(color);
    const mul = 1 + (Math.random() * 2 - 1) * colorJitter;
    p.r = this._color.r * mul;
    p.g = this._color.g * mul;
    p.b = this._color.b * mul;
    return p;
  }

  burst(x, y, z, count, opts = {}) {
    const {
      color = 0xffd166,
      speed = 3.2,
      up = 2.2,
      life = 0.65,
      gravity = 12,
      drag = 2.0,
      spread = 1,
      colorJitter = 0.15,
    } = opts;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * speed * spread;
      this.emit({
        x: x + (Math.random() - 0.5) * 0.25,
        y: y + (Math.random() - 0.5) * 0.25,
        z: z + (Math.random() - 0.5) * 0.25,
        vx: Math.cos(a) * r,
        vy: up * (0.35 + Math.random() * 0.9) + 1.5 * Math.random(),
        vz: Math.sin(a) * r,
        life: life * (0.65 + Math.random() * 0.6),
        gravity,
        drag,
        color,
        colorJitter,
      });
    }
  }

  update(dt) {
    const pos = this.posAttr.array;
    const col = this.colAttr.array;
    for (let i = 0; i < this.max; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        pos[i * 3 + 1] = -9999;
        col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = 0;
        continue;
      }
      const damp = Math.exp(-p.drag * dt);
      p.vx *= damp;
      p.vz *= damp;
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      pos[i * 3] = p.x;
      pos[i * 3 + 1] = p.y;
      pos[i * 3 + 2] = p.z;
      const t = p.life / p.maxLife;
      const fade = t * t * (3 - 2 * t);
      col[i * 3] = p.r * fade;
      col[i * 3 + 1] = p.g * fade;
      col[i * 3 + 2] = p.b * fade;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
  }

  clear() {
    const pos = this.posAttr.array;
    const col = this.colAttr.array;
    for (let i = 0; i < this.max; i++) {
      this.particles[i].active = false;
      pos[i * 3 + 1] = -9999;
      col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = 0;
    }
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
  }
}

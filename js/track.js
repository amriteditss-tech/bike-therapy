/**
 * Circuito de Jerez – Ángel Nieto centerline math.
 *
 * Pure data + math, no Three.js or DOM, so it runs in Node unit tests too.
 * Coordinates are metres, glTF Y-up. Bike forward is -Z when yaw = 0 and
 * `yaw` follows Three.js rotation.y (positive = turning right).
 *
 *   s       distance along the racing line (metres, wraps at lap length)
 *   u       lateral offset from the centerline (+ = rider's right)
 */

export const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const mod = (n, m) => ((n % m) + m) % m;

export function smoothstep(a, b, x) {
  if (a === b) return x < a ? 0 : 1;
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Wrap an angle to [-PI, PI]. */
export function wrapAngle(a) {
  return mod(a + Math.PI, Math.PI * 2) - Math.PI;
}

/** Signed shortest difference from a to b. */
export function angleDelta(a, b) {
  return wrapAngle(b - a);
}

const damp = (current, target, lambda, dt) => current + (target - current) * (1 - Math.exp(-lambda * dt));
export { damp };

/** Real-world Jerez constants used by the HUD and physics tuning. */
export const JEREZ = Object.freeze({
  LAPS: 3,
  TRACK_HALF_WIDTH: 6.6,
  KERB_WIDTH: 0.75,
  RUNOFF_WIDTH: 3.2,
  GRID_BACK: 6,
  COUNTDOWN: 3.2,
  GRAVITY: 9.81,
  RHO: 1.225,
});

export function formatLapTime(seconds, { showMinutes = true } = {}) {
  if (!Number.isFinite(seconds) || seconds <= 0) return showMinutes ? '--:--.---' : '--.---';
  const totalMs = Math.round(seconds * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  const mm = String(min).padStart(2, '0');
  return `${mm}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

/** Parses the generated ./assets/data/jerez.json centerline. */
export class JerezTrack {
  constructor(data) {
    if (!data || !Array.isArray(data.points) || data.points.length < 8) {
      throw new Error('JerezTrack: centerline needs at least 8 points');
    }
    this.id = data.id || 'jerez';
    this.name = data.name || 'Circuito de Jerez – Ángel Nieto';
    this.locality = data.locality || 'Jerez de la Frontera, Spain';
    this.points = data.points;
    this.count = data.points.length;
    this.halfWidth = (data.width || 13.2) * 0.5;
    this.modelScale = data.scale || 1;
    this.sourceLength = data.length || 4428;

    const n = this.count;
    this.x = new Float64Array(n);
    this.y = new Float64Array(n);
    this.z = new Float64Array(n);
    this.s = new Float64Array(n + 1); // cumulative actual length, s[n] = lap length
    for (let i = 0; i < n; i++) {
      const p = data.points[i];
      this.x[i] = p[0];
      this.y[i] = p[1];
      this.z[i] = p[2];
      if (i > 0) {
        this.s[i] = this.s[i - 1] + Math.hypot(this.x[i] - this.x[i - 1], this.z[i] - this.z[i - 1]);
      }
    }
    const closing = Math.hypot(this.x[0] - this.x[n - 1], this.z[0] - this.z[n - 1]);
    this.s[n] = this.s[n - 1] + closing;
    this.length = this.s[n];

    // Per-point tangent / yaw from centered differences on the closed loop.
    this.yaw = new Float64Array(n);
    this.slope = new Float64Array(n);
    this.tx = new Float64Array(n);
    this.tz = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      const dx = this.x[b] - this.x[a];
      const dz = this.z[b] - this.z[a];
      const dS = Math.hypot(dx, dz) || 1;
      this.tx[i] = dx / dS;
      this.tz[i] = dz / dS;
      this.yaw[i] = Math.atan2(dx, -dz);
      const dy = this.y[b] - this.y[a];
      this.slope[i] = dy / dS;
    }
    // Signed curvature (rad/m, positive = right-hand corner) smoothed over 7 taps.
    const rawCurv = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = (i - 1 + n) % n;
      const b = (i + 1) % n;
      const ds = (Math.hypot(this.x[i] - this.x[a], this.z[i] - this.z[a]) +
        Math.hypot(this.x[b] - this.x[i], this.z[b] - this.z[i])) * 0.5 || 1;
      rawCurv[i] = wrapAngle(this.yaw[b] - this.yaw[a]) / (2 * ds);
    }
    this.curvature = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let j = -3; j <= 3; j++) sum += rawCurv[(i + j + n) % n];
      this.curvature[i] = sum / 7;
    }
    // Largest |curvature| in each sector for difficulty hints and tests.
    this.maxAbsCurvature = 0;
    this.minY = Infinity;
    this.maxY = -Infinity;
    for (let i = 0; i < n; i++) {
      this.maxAbsCurvature = Math.max(this.maxAbsCurvature, Math.abs(this.curvature[i]));
      this.minY = Math.min(this.minY, this.y[i]);
      this.maxY = Math.max(this.maxY, this.y[i]);
    }
    this.bounds = this._computeBounds();
  }

  _computeBounds() {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < this.count; i++) {
      minX = Math.min(minX, this.x[i]);
      maxX = Math.max(maxX, this.x[i]);
      minZ = Math.min(minZ, this.z[i]);
      maxZ = Math.max(maxZ, this.z[i]);
    }
    return { minX, maxX, minZ, maxZ };
  }

  wrapS(s) {
    const L = this.length;
    if (s >= 0 && s < L) return s;
    return ((s % L) + L) % L;
  }

  /** Signed distance from `from` to `to` along the loop in (-L/2, L/2]. */
  deltaS(from, to) {
    const L = this.length;
    let d = (to - from) % L;
    if (d > L / 2) d -= L;
    if (d <= -L / 2) d += L;
    return d;
  }

  _locate(s) {
    const L = this.length;
    let dist = ((s % L) + L) % L;
    // s[i] is cumulative distance at point i. Binary search for the segment.
    let lo = 0, hi = this.count;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.s[mid] <= dist) lo = mid;
      else hi = mid;
    }
    const i = lo;
    const j = (i + 1) % this.count;
    const segLen = this.s[i + 1] - this.s[i] || 1e-9;
    return { i, j, t: clamp((dist - this.s[i]) / segLen, 0, 1) };
  }

  /** Interpolated frame on the centerline at distance s. */
  frameAt(s, out = {}) {
    const { i, j, t } = this._locate(s);
    const yaw = this.yaw[i] + wrapAngle(this.yaw[j] - this.yaw[i]) * t;
    out.x = lerp(this.x[i], this.x[j], t);
    out.y = lerp(this.y[i], this.y[j], t);
    out.z = lerp(this.z[i], this.z[j], t);
    out.yaw = yaw;
    out.tx = Math.sin(yaw);
    out.tz = -Math.cos(yaw);
    out.rx = Math.cos(yaw); // right vector in XZ
    out.rz = Math.sin(yaw);
    out.curvature = lerp(this.curvature[i], this.curvature[j], t);
    out.slope = lerp(this.slope[i], this.slope[j], t);
    out.width = this.halfWidth * 2;
    return out;
  }

  /** World position at (s, u). */
  posAt(s, u = 0, out = {}) {
    const f = this.frameAt(s, _frameScratch);
    out.x = f.x + f.rx * u;
    out.y = f.y;
    out.z = f.z + f.rz * u;
    // Subtle crown: the surface falls away slightly towards the edges.
    out.y -= 0.012 * u * u;
    out.yaw = f.yaw;
    return out;
  }

  /** Elevation of the circuit surface at (s, u). */
  surfaceY(s, u = 0) {
    const f = this.frameAt(s, _frameScratch);
    return f.y - 0.012 * u * u;
  }

  /** Signed curvature at s (positive = right-hand bend). */
  curvatureAt(s) {
    return this.frameAt(s, _frameScratch).curvature;
  }

  /**
   * Projects a world XZ position onto the centerline.
   * `hintS` restricts the search to a ±30 m window for speed; a full scan is
   * used when the hint is missing or the bike has strayed far from the track.
   */
  project(x, z, hintS = null, out = {}) {
    const n = this.count;
    let bestDistSq = Infinity;
    let bestI = 0;
    let bestT = 0;
    let bestQx = 0, bestQz = 0;

    const testSegment = (i) => {
      const j = (i + 1) % n;
      const ax = this.x[i], az = this.z[i];
      const bx = this.x[j], bz = this.z[j];
      const abx = bx - ax, abz = bz - az;
      const lenSq = abx * abx + abz * abz || 1e-9;
      let t = ((x - ax) * abx + (z - az) * abz) / lenSq;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const qx = ax + abx * t, qz = az + abz * t;
      const dx = x - qx, dz = z - qz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestI = i;
        bestT = t;
        bestQx = qx;
        bestQz = qz;
      }
    };

    if (hintS === null || hintS === undefined) {
      for (let i = 0; i < n; i++) testSegment(i);
    } else {
      const hint = this.wrapS(hintS);
      const { i: ci } = this._locate(hint);
      const WINDOW = 18; // 36 m at 2 m spacing
      for (let k = -WINDOW; k <= WINDOW; k++) testSegment((ci + k + n * 4) % n);
      if (bestDistSq > 30 * 30) {
        for (let i = 0; i < n; i++) testSegment(i);
      }
    }

    const i = bestI;
    const j = (i + 1) % n;
    const f = this.frameAt(this.s[i] + (this.s[i + 1] - this.s[i]) * bestT, _frameScratch);
    const dx = x - bestQx, dz = z - bestQz;
    out.s = this.wrapS(this.s[i] + (this.s[i + 1] - this.s[i]) * bestT);
    out.u = dx * f.rx + dz * f.rz;
    out.dist = Math.sqrt(bestDistSq);
    out.yaw = f.yaw;
    out.surfaceY = f.y - 0.012 * out.u * out.u;
    return out;
  }

  /** 0, 1 or 2 for the three timing sectors. */
  sectorOf(s) {
    const frac = this.wrapS(s) / this.length;
    return frac < 1 / 3 ? 0 : frac < 2 / 3 ? 1 : 2;
  }
}

const _frameScratch = {};

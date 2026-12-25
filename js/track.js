/**
 * Pure trail math + deterministic chunk layout.
 * No Three.js or DOM imports here, so this file is also unit-tested in Node.
 *
 * Coordinates:
 *   s = metres down the trail (-Z in world space)
 *   u = lateral metres from the trail centre (+X is to the rider's right)
 */

export const TRACK = Object.freeze({
  HALF_WIDTH: 5.4,
  CHUNK_LENGTH: 90,
  CHUNKS_AHEAD: 4,
  CHUNKS_BEHIND: 1,

  KICKER_FIRST: 36,
  KICKER_PERIOD: 118,
  KICKER_LEN: 7,
  KICKER_TOP: 0.7,
  KICKER_RISE: 2.35,
  KICKER_HALF: 2.6,
  KICKER_FADE: 1.6,

  CHECKPOINT_EVERY: 260,
  START_TIME: 55,
  CHECKPOINT_TIME: 13,
  CRASH_PENALTY: 3,
  START_BOOST: 55,
  GRAVITY: 22,
  JUMP_VELOCITY: 7.8,
  BASE_SPEED: 17.5,
  PEDAL_SPEED: 23.5,
  BOOST_SPEED: 31,
  BRAKE_SPEED: 5.5,
});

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

/** Smooth, deterministic lateral centreline of the trail. */
export function centerX(s) {
  return (
    9.2 * Math.sin(s * 0.021) +
    4.8 * Math.sin(s * 0.047 + 1.3) +
    1.35 * Math.sin(s * 0.093 + 0.4)
  );
}

/** Heading of the centreline at s (positive = turns right). */
export function trackYaw(s) {
  const e = 0.25;
  return Math.atan2(centerX(s + e) - centerX(s - e), 2 * e);
}

/** Gentle, always-downhill altitude profile. */
export function baseY(s) {
  return -s * 0.075 + 1.0 * Math.sin(s * 0.028) + 0.35 * Math.sin(s * 0.07);
}

/** 0..1 height factor of the kicker at s (before lateral shaping). */
export function kickerFactor(s) {
  if (s < TRACK.KICKER_FIRST) return 0;
  const phase = mod(s - TRACK.KICKER_FIRST, TRACK.KICKER_PERIOD);
  if (phase > TRACK.KICKER_LEN + TRACK.KICKER_TOP) return 0;
  if (phase >= TRACK.KICKER_LEN) return 1;
  const t = phase / TRACK.KICKER_LEN;
  // A slightly convex power curve keeps an upward lip at the top of the ramp.
  return Math.pow(t, 1.12);
}

export function kickerLocalPhase(s) {
  if (s < TRACK.KICKER_FIRST) return -1;
  return mod(s - TRACK.KICKER_FIRST, TRACK.KICKER_PERIOD);
}

export function kickerHeight(s, u) {
  const lon = kickerFactor(s);
  if (lon === 0) return 0;
  const lat = 1 - smoothstep(TRACK.KICKER_HALF, TRACK.KICKER_HALF + TRACK.KICKER_FADE, Math.abs(u));
  return lon * lat * TRACK.KICKER_RISE;
}

/** Height of the surface at any (s, u), on the trail or on the surrounding hillside. */
export function terrainY(s, u) {
  const au = Math.abs(u);
  const base = baseY(s);
  if (au <= TRACK.HALF_WIDTH) return base + kickerHeight(s, u);

  const side = Math.sign(u) || 1;
  const fadeIn = smoothstep(TRACK.HALF_WIDTH, 8.4, au);
  const rolling =
    (0.52 * Math.sin(s * 0.06 + side * u * 0.11) +
      0.28 * Math.sin(s * 0.14 + u * 0.23 + 0.7)) *
    fadeIn;
  const drop = 0.1 * smoothstep(TRACK.HALF_WIDTH, 6.3, au) + 0.032 * Math.max(0, au - 6.3);
  return base - drop + rolling;
}

/** Indexed grid columns for the terrain ribbon (dense around the trail, sparse far away). */
export const TERRAIN_COLUMNS = Object.freeze([
  -360, -210, -110, -46, -32, -22, -15, -10, -7.6, -6.2, -5.4, -3.6, -1.8, 0, 1.8, 3.6, 5.4, 6.2, 7.6, 10, 15, 22, 32, 46, 110, 210, 360,
]);

export function chunkOf(s) {
  return Math.floor(s / TRACK.CHUNK_LENGTH);
}

export function checkpointAt(s) {
  return (Math.floor(s / TRACK.CHECKPOINT_EVERY + 1e-9) + 1) * TRACK.CHECKPOINT_EVERY;
}

/** First kicker start that lies at or after s. */
export function nextKickerStart(s) {
  if (s < TRACK.KICKER_FIRST) return TRACK.KICKER_FIRST;
  const k = Math.floor((s - TRACK.KICKER_FIRST) / TRACK.KICKER_PERIOD) + 1;
  return TRACK.KICKER_FIRST + k * TRACK.KICKER_PERIOD;
}

/** True when a spot should stay clear of random obstacles (ramps, landings, gates, start). */
export function isProtected(s) {
  if (s < 26) return true;
  const nearestGate = Math.round(s / TRACK.CHECKPOINT_EVERY) * TRACK.CHECKPOINT_EVERY;
  if (nearestGate > 0 && Math.abs(s - nearestGate) < 6) return true;

  // Kicker approach, ramp, lip and landing zone (3 m before through 12 m after).
  if (s >= TRACK.KICKER_FIRST - 3) {
    const rel = mod(s - (TRACK.KICKER_FIRST - 3), TRACK.KICKER_PERIOD);
    if (rel <= 3 + TRACK.KICKER_LEN + TRACK.KICKER_TOP + 12) return true;
  }
  return false;
}

/** Small, fast deterministic PRNG. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(a, b = 0) {
  let h = Math.imul((a | 0) + 1, 0x9e3779b1) ^ Math.imul((b | 0) + 1, 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return h >>> 0;
}

function obstacleHits(o, s, u, clearance = 0) {
  const ds = s - o.s;
  const du = u - o.u;
  if (o.shape === 'circle') {
    const rr = o.radius + clearance;
    return ds * ds + du * du < rr * rr;
  }
  return Math.abs(ds) < o.depth / 2 + clearance && Math.abs(du) < o.halfWidth + clearance;
}

/**
 * Deterministically lay out one 90 m chunk.
 * All gameplay objects are anchored to (s, u) trail coordinates.
 */
export function buildChunkLayout(chunkIndex) {
  const start = chunkIndex * TRACK.CHUNK_LENGTH;
  const end = start + TRACK.CHUNK_LENGTH;
  const rng = mulberry32(hashSeed(chunkIndex, 17));
  const obstacles = [];
  const tokens = [];
  const kickers = [];
  const checkpoints = [];

  // Checkpoint gates that start inside this chunk.
  const firstGate = Math.ceil(start / TRACK.CHECKPOINT_EVERY) * TRACK.CHECKPOINT_EVERY;
  for (let g = firstGate; g < end; g += TRACK.CHECKPOINT_EVERY) {
    if (g > 0) checkpoints.push({ s: g, index: g / TRACK.CHECKPOINT_EVERY });
  }

  // Kicker ramps that start inside this chunk.
  const kFirst = Math.max(0, Math.ceil((start - TRACK.KICKER_FIRST) / TRACK.KICKER_PERIOD));
  for (let k = kFirst; ; k++) {
    const ks = TRACK.KICKER_FIRST + k * TRACK.KICKER_PERIOD;
    if (ks >= end) break;
    if (ks >= start) kickers.push({ s: ks, index: k });
  }

  // Obstacles: build spaced rows, scanning past protected ramp/gate zones.
  const difficulty = clamp(start / 1600, 0, 1);
  let s = Math.max(start + 4, 26) + rng() * 3;
  const lastObstacle = end - 5;
  for (;;) {
    while (s < lastObstacle && isProtected(s)) s += 1.25;
    if (s > lastObstacle) break;

    const roll = rng();
    if (roll < 0.52) {
      const radius = 0.5 + rng() * 0.42;
      obstacles.push({
        type: 'rock',
        shape: 'circle',
        s,
        u: (rng() * 2 - 1) * (TRACK.HALF_WIDTH - radius - 1.1),
        radius,
        height: radius * 1.22,
        variant: Math.floor(rng() * 3),
      });
    } else if (roll < 0.82) {
      const halfWidth = 1.15 + rng() * 0.55;
      obstacles.push({
        type: 'log',
        shape: 'box',
        s,
        u: (rng() * 2 - 1) * Math.max(0, 2.55 - halfWidth),
        halfWidth,
        depth: 0.6,
        height: 0.68,
      });
    } else {
      const radius = 0.48 + rng() * 0.2;
      obstacles.push({
        type: 'stump',
        shape: 'circle',
        s,
        u: (rng() * 2 - 1) * (TRACK.HALF_WIDTH - radius - 1.0),
        radius,
        height: 0.95,
        variant: Math.floor(rng() * 2),
      });
    }

    s += lerp(8.2, 6.6, difficulty) + rng() * lerp(3.8, 2.4, difficulty);
  }

  // Golden trail coins: a gently snaking line that dodges hazards.
  const tokenCount = 13;
  for (let i = 0; i < tokenCount; i++) {
    const ts = start + 3.5 + i * 7.0;
    if (ts < 9) continue;
    const nearGate = Math.round(ts / TRACK.CHECKPOINT_EVERY) * TRACK.CHECKPOINT_EVERY;
    if (nearGate > 0 && Math.abs(ts - nearGate) < 2.2) continue;
    let tu = 2.65 * Math.sin(ts * 0.043 + Math.sin(chunkIndex * 0.7) * 1.4);
    tu = clamp(tu, -3.8, 3.8);

    let blocked = false;
    for (const o of obstacles) {
      if (obstacleHits(o, ts, tu, 1.15)) {
        blocked = true;
        break;
      }
    }
    if (blocked) tu = -tu * 0.75;
    blocked = false;
    for (const o of obstacles) {
      if (obstacleHits(o, ts, tu, 1.0)) {
        blocked = true;
        break;
      }
    }
    if (!blocked) tokens.push({ s: ts, u: tu, id: `${chunkIndex}-${i}` });
  }

  return { index: chunkIndex, start, end, obstacles, tokens, kickers, checkpoints };
}

/** Collision test against one obstacle. clearance is the rider's footprint radius. */
export function hitsObstacle(o, s, u, clearance = 0.38) {
  return obstacleHits(o, s, u, clearance);
}

/** True if a respawn at (s, 0) is clear of every obstacle in `obstacles`. */
export function isSafeSpot(s, obstacles, clearance = 0.55) {
  const au = 0;
  for (const o of obstacles) {
    if (Math.abs(o.s - s) > 7) continue;
    if (obstacleHits(o, s, au, clearance)) return false;
  }
  const phase = kickerLocalPhase(s);
  if (phase >= 0 && phase < TRACK.KICKER_LEN + TRACK.KICKER_TOP + 1.5) return false;
  return true;
}

/** Rotations completed from an accumulated trick angle. */
export function completedRotations(angle, threshold = 4.9) {
  if (Math.abs(angle) < threshold) return 0;
  return Math.floor((Math.abs(angle) + 0.75) / (Math.PI * 2));
}

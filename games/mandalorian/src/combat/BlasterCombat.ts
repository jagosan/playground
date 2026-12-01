/**
 * Frontier Bounty: Dustport — Blaster Ballistics & Titanium Integrity (Spec 42 §3 Phase 1)
 *
 * Pure procedural combat subsystem for the Season 1 Dustport Town Shootout:
 *
 *  - Player Blaster: fires glowing crimson-orange plasma bolts (`speed = 65 m/s`,
 *    `damage = 35`, fire cooldown `0.22s`) along Hunter's forward vector.
 *    Swept-segment collision against `DustportTown` building colliders stops bolts on
 *    walls/rooftops with an impact spark, and sphere-hitbox tests damage enemies.
 *  - Micro-Missile Salvo Salvo (`[Q]` / Gamepad `LB` / Touch `[✨ BIRDS]`):
 *    `12.0s` cooldown; scans within a `32m` radius for up to `4` living enemies
 *    and launches curving silver-cyan homing micro-missiles (`speed = 28 m/s`,
 *    `damage = 85` each — instant takedown on standard troopers).
 *  - Hunter Health & Titanium Armor: `maxHealth = 100`, `titaniumShield = 50`
 *    (absorbs initial hits with a bright metallic spark deflection before health drains;
 *    regenerates after `5.0s` out of fire). If health hits `0`, a brief `3.0s`
 *    respawn returns Hunter to the Syndicate Hall / Plaza with a wave reset
 *    (kid-friendly, no harsh game-over loss).
 *
 * Strict Invariants:
 * - Pure procedural code (100% NullEngine-safe, zero DOM/canvas/GLB dependencies)
 * - TypeScript strict compliance (verbatimModuleSyntax, import type, noUncheckedIndexedAccess)
 * - Coordinate mapping follows HunterPhysics: `(x, y)` horizontal plane, `z` vertical.
 */

import type { HunterStructureCollider } from '../HunterPhysics.ts';

// ============================================================================
// CONSTANTS (Spec 42 §3 Phase 1)
// ============================================================================

/** Player blaster bolt travel speed (m/s). */
export const BLASTER_BOLT_SPEED = 65.0;

/** Damage dealt by a single player blaster bolt. */
export const BLASTER_DAMAGE = 35.0;

/** Minimum interval between blaster shots (seconds). */
export const BLASTER_FIRE_COOLDOWN_S = 0.22;

/** Micro-Missile Salvo salvo cooldown (seconds). */
export const MICRO_MISSILE_SALVO_COOLDOWN_S = 12.0;

/** Homing missile scan radius around Hunter (meters). */
export const MICRO_MISSILE_SCAN_RADIUS_M = 32.0;

/** Maximum simultaneous Micro-Missile Salvo lock-on targets. */
export const MICRO_MISSILE_SALVO_MAX_TARGETS = 4;

/** Micro-Missile micro-missile travel speed (m/s). */
export const MICRO_MISSILE_SPEED = 28.0;

/** Damage dealt by a single Micro-Missile impact. */
export const MICRO_MISSILE_DAMAGE = 85.0;

/** Hunter maximum hit-points. */
export const HUNTER_MAX_HEALTH = 100.0;

/** Titanium armor shield capacity (absorbs the first hits). */
export const TITANIUM_SHIELD_MAX = 50.0;

/** Seconds out of fire before Titanium shield begins regenerating. */
export const TITANIUM_REGEN_COOLDOWN_S = 5.0;

/** Titanium shield regeneration rate while out of fire (units/s). */
export const TITANIUM_REGEN_RATE = 20.0;

/** Duration of the kid-friendly respawn (seconds) before Hunter returns to town. */
export const RESPAWN_DURATION_S = 3.0;

/** Default respawn position — Central Plaza / Syndicate Hall doorstep. */
export const DEFAULT_RESPAWN_POSITION = { x: 0, y: 16, z: 1.2 };

// ============================================================================
// TYPES & INTERFACES
// ============================================================================

/**
 * A combat target (enemy) hitbox. `DustportEnemies` (Spec 42 Phase 2) will
 * implement this contract; BlasterCombat only needs position, radius and liveness.
 */
export interface HunterTarget {
  /** Unique enemy id. */
  id: string;
  /** World X coordinate (meters). */
  x: number;
  /** World Y coordinate (meters). */
  y: number;
  /** World Z coordinate (meters, vertical). */
  z: number;
  /** Hitbox radius for swept-sphere collision (meters). */
  hitRadius: number;
  /** True while the enemy is alive and can be targeted/damaged. */
  alive: boolean;
  /** Current hit-points (optional; damage application mutates it). */
  health?: number;
}

/** A single blaster bolt in flight. */
export interface BlasterBolt {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Damage dealt on hit. */
  damage: number;
}

/** A Micro-Missile homing micro-missile in flight. */
export interface MicroMissile {
  id: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Locked target id (null before lock resolves). */
  targetId: string | null;
}

/** A resolved impact event for rendering sparks / hitmarkers. */
export interface BoltImpact {
  kind: 'wall' | 'enemy';
  x: number;
  y: number;
  z: number;
  /** Structure id when the bolt stopped on a wall/rooftop. */
  structureId?: string | null;
  /** Target id when the bolt struck an enemy. */
  targetId?: string | null;
}

/** Result of applying damage to Hunter (Titanium absorption accounting). */
export interface DamageResult {
  /** True if Titanium absorbed any portion (bright metallic spark deflection). */
  deflected: boolean;
  /** Amount absorbed by the Titanium shield. */
  absorbed: number;
  /** Amount that leaked through to health. */
  healthDamage: number;
}

/** Live Hunter combat state (health, shield, cooldowns, respawn). */
export interface HunterCombatState {
  health: number;
  titaniumShield: number;
  /** Game time of the most recent hit (seconds) — used for shield regen. */
  lastHitTime: number;
  /** Remaining blaster fire cooldown (seconds). */
  blasterCooldownTimer: number;
  /** Remaining Micro-Missile Salvo cooldown (seconds). */
  birdsCooldownTimer: number;
  isRespawning: boolean;
  respawnTimer: number;
  /** Position Hunter returns to after a respawn. */
  respawnPosition: { x: number; y: number; z: number };
}

// ============================================================================
// PURE HELPERS
// ============================================================================

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Segment vs axis-aligned box intersection (slab method).
 * Returns the entry parameter `t ∈ [0, 1]` of the first hit, or null.
 */
export function intersectSegmentAabb(
  p0x: number,
  p0y: number,
  p0z: number,
  p1x: number,
  p1y: number,
  p1z: number,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
): number | null {
  let tmin = 0;
  let tmax = 1;

  const axes: Array<{
    o0: number;
    d: number;
    lo: number;
    hi: number;
  }> = [
    { o0: p0x, d: p1x - p0x, lo: minX, hi: maxX },
    { o0: p0y, d: p1y - p0y, lo: minY, hi: maxY },
    { o0: p0z, d: p1z - p0z, lo: minZ, hi: maxZ },
  ];

  for (let i = 0; i < axes.length; i++) {
    const a = axes[i];
    if (!a) continue;
    if (Math.abs(a.d) < 1e-9) {
      // Parallel to this slab — must already be inside.
      if (a.o0 < a.lo || a.o0 > a.hi) return null;
      continue;
    }
    let t1 = (a.lo - a.o0) / a.d;
    let t2 = (a.hi - a.o0) / a.d;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tmin = Math.max(tmin, t1);
    tmax = Math.min(tmax, t2);
    if (tmin > tmax) return null;
  }

  return tmin <= tmax ? tmin : null;
}

/**
 * Segment vs vertical cylinder intersection.
 * Returns the entry parameter `t ∈ [0, 1]` of the first hit, or null.
 */
export function intersectSegmentCylinder(
  p0x: number,
  p0y: number,
  p0z: number,
  p1x: number,
  p1y: number,
  p1z: number,
  cx: number,
  cy: number,
  radius: number,
  baseZ: number,
  topZ: number,
): number | null {
  const dx = p1x - p0x;
  const dy = p1y - p0y;
  const fx = p0x - cx;
  const fy = p0y - cy;

  // Infinite cylinder along Z: solve quadratic in t.
  const a = dx * dx + dy * dy;
  if (a < 1e-9) {
    // Vertical segment parallel to the cylinder axis.
    const inside =
      fx * fx + fy * fy <= radius * radius &&
      p0z >= baseZ &&
      p0z <= topZ;
    return inside ? 0 : null;
  }
  const b = 2 * (fx * dx + fy * dy);
  const c = fx * fx + fy * fy - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;

  const sqrtDisc = Math.sqrt(disc);
  let t = (-b - sqrtDisc) / (2 * a);
  if (t < 0 || t > 1) {
    t = (-b + sqrtDisc) / (2 * a);
    if (t < 0 || t > 1) return null;
  }

  // Clamp to the finite vertical extent.
  const zAtT = p0z + (p1z - p0z) * t;
  if (zAtT < baseZ || zAtT > topZ) {
    // Check entry/exit at the caps too (rare for horizontal bolts).
    return null;
  }
  return t;
}

/**
 * Intersect a swept segment against all town structure colliders.
 * Returns the earliest hit parameter `t ∈ [0, 1]` and that structure's id,
 * or null when the segment is clear.
 */
export function intersectSegmentStructures(
  p0x: number,
  p0y: number,
  p0z: number,
  p1x: number,
  p1y: number,
  p1z: number,
  colliders: readonly HunterStructureCollider[] | undefined,
): { t: number; structureId: string } | null {
  if (!colliders || colliders.length === 0) return null;

  let bestT = Number.POSITIVE_INFINITY;
  let bestId: string | null = null;

  for (let i = 0; i < colliders.length; i++) {
    const col = colliders[i];
    if (!col) continue;
    const baseZ = col.baseZ ?? -100;
    const topZ = col.topZ;

    let t: number | null = null;
    if (col.kind === 'aabb') {
      t = intersectSegmentAabb(
        p0x, p0y, p0z, p1x, p1y, p1z,
        col.minX, col.maxX, col.minY, col.maxY, baseZ, topZ,
      );
    } else {
      t = intersectSegmentCylinder(
        p0x, p0y, p0z, p1x, p1y, p1z,
        col.x, col.y, col.radius, baseZ, topZ,
      );
    }

    if (t !== null && t >= 0 && t <= 1 && t < bestT) {
      bestT = t;
      bestId = col.id;
    }
  }

  return bestId !== null ? { t: bestT, structureId: bestId } : null;
}

/**
 * Closest distance between a segment and a point (sphere center).
 */
export function segmentPointDistance(
  p0x: number, p0y: number, p0z: number,
  p1x: number, p1y: number, p1z: number,
  qx: number, qy: number, qz: number,
): number {
  const abx = p1x - p0x;
  const aby = p1y - p0y;
  const abz = p1z - p0z;
  const lenSq = abx * abx + aby * aby + abz * abz;

  let u: number;
  if (lenSq < 1e-9) {
    u = 0;
  } else {
    u =
      ((qx - p0x) * abx + (qy - p0y) * aby + (qz - p0z) * abz) / lenSq;
    u = clamp(u, 0, 1);
  }

  const cx = p0x + abx * u;
  const cy = p0y + aby * u;
  const cz = p0z + abz * u;
  return Math.hypot(qx - cx, qy - cy, qz - cz);
}

// ============================================================================
// HUNTER COMBAT STATE
// ============================================================================

/** Create a fresh `HunterCombatState` (full health, full Titanium shield). */
export function createInitialHunterCombatState(
  overrides: Partial<HunterCombatState> = {},
): HunterCombatState {
  return {
    health: overrides.health ?? HUNTER_MAX_HEALTH,
    titaniumShield: overrides.titaniumShield ?? TITANIUM_SHIELD_MAX,
    lastHitTime: overrides.lastHitTime ?? 0,
    blasterCooldownTimer: overrides.blasterCooldownTimer ?? 0,
    birdsCooldownTimer: overrides.birdsCooldownTimer ?? 0,
    isRespawning: overrides.isRespawning ?? false,
    respawnTimer: overrides.respawnTimer ?? 0,
    respawnPosition:
      overrides.respawnPosition ?? { ...DEFAULT_RESPAWN_POSITION },
  };
}

/**
 * Apply incoming damage to Hunter, routing it through the Titanium shield first.
 * Returns absorption accounting for spark/hitmarker feedback.
 */
export function applyDamageToHunter(
  state: HunterCombatState,
  damage: number,
  now: number,
): DamageResult {
  const absorbed = Math.min(state.titaniumShield, damage);
  state.titaniumShield -= absorbed;
  const healthDamage = damage - absorbed;
  if (healthDamage > 0) {
    state.health = Math.max(0, state.health - healthDamage);
  }
  state.lastHitTime = now;
  return {
    deflected: absorbed > 0,
    absorbed,
    healthDamage,
  };
}

/**
 * Tick Hunter combat timers (blaster & birds cooldowns) and Titanium shield regen.
 * Shield regenerates after `TITANIUM_REGEN_COOLDOWN_S` out of fire at
 * `TITANIUM_REGEN_RATE` units/s.
 */
export function updateHunterCombat(
  state: HunterCombatState,
  dt: number,
  now: number,
): HunterCombatState {
  if (!(dt > 0) || !Number.isFinite(dt)) return state;

  state.blasterCooldownTimer = Math.max(0, state.blasterCooldownTimer - dt);
  state.birdsCooldownTimer = Math.max(0, state.birdsCooldownTimer - dt);

  if (
    now - state.lastHitTime >= TITANIUM_REGEN_COOLDOWN_S &&
    state.titaniumShield < TITANIUM_SHIELD_MAX
  ) {
    state.titaniumShield = Math.min(
      TITANIUM_SHIELD_MAX,
      state.titaniumShield + TITANIUM_REGEN_RATE * dt,
    );
  }

  return state;
}

/**
 * Advance the kid-friendly respawn state machine. When health reaches `0` a
 * `RESPAWN_DURATION_S` timer starts; on expiry Hunter is restored to full
 * health/shield and the caller should reposition him at `respawnPosition`.
 */
export function updateHunterRespawn(
  state: HunterCombatState,
  dt: number,
): { respawned: boolean } {
  if (!(dt > 0) || !Number.isFinite(dt)) return { respawned: false };

  if (state.health <= 0 && !state.isRespawning) {
    state.isRespawning = true;
    state.respawnTimer = RESPAWN_DURATION_S;
  }

  if (!state.isRespawning) return { respawned: false };

  state.respawnTimer -= dt;
  if (state.respawnTimer <= 0) {
    state.health = HUNTER_MAX_HEALTH;
    state.titaniumShield = TITANIUM_SHIELD_MAX;
    state.isRespawning = false;
    state.respawnTimer = 0;
    return { respawned: true };
  }
  return { respawned: false };
}

// ============================================================================
// PLAYER BLASTER
// ============================================================================

/**
 * Fire a blaster bolt from `from` along unit direction `dir`, honoring the
 * `BLASTER_FIRE_COOLDOWN_S`. Returns the spawned bolt (or null when on cooldown).
 */
export function fireBlaster(
  state: HunterCombatState,
  from: { x: number; y: number; z: number },
  dir: { x: number; y: number; z: number },
  nextId: number,
): BlasterBolt | null {
  if (state.blasterCooldownTimer > 0) return null;

  const len = Math.hypot(dir.x, dir.y, dir.z);
  const nx = len > 1e-6 ? dir.x / len : 1;
  const ny = len > 1e-6 ? dir.y / len : 0;
  const nz = len > 1e-6 ? dir.z / len : 0;

  state.blasterCooldownTimer = BLASTER_FIRE_COOLDOWN_S;

  return {
    id: nextId,
    x: from.x,
    y: from.y,
    z: from.z,
    vx: nx * BLASTER_BOLT_SPEED,
    vy: ny * BLASTER_BOLT_SPEED,
    vz: nz * BLASTER_BOLT_SPEED,
    damage: BLASTER_DAMAGE,
  };
}

/**
 * Advance all blaster bolts one physics step. Performs swept-segment collision
 * against town structures (stops bolts on walls/rooftops with an impact spark)
 * and sphere hitbox tests against living enemies.
 *
 * Returns the surviving bolts plus any impacts emitted this frame.
 */
export function stepBlasterBolts(
  bolts: readonly BlasterBolt[],
  dt: number,
  colliders: readonly HunterStructureCollider[] | undefined,
  targets: readonly HunterTarget[],
): { bolts: BlasterBolt[]; impacts: BoltImpact[] } {
  const survivors: BlasterBolt[] = [];
  const impacts: BoltImpact[] = [];

  for (let i = 0; i < bolts.length; i++) {
    const bolt = bolts[i];
    if (!bolt) continue;

    const nx = bolt.x + bolt.vx * dt;
    const ny = bolt.y + bolt.vy * dt;
    const nz = bolt.z + bolt.vz * dt;

    // 1. Swept-segment vs structure walls.
    const wallHit = intersectSegmentStructures(
      bolt.x, bolt.y, bolt.z,
      nx, ny, nz,
      colliders,
    );

    let hitT = wallHit ? wallHit.t : 1;
    let hitEnemy: HunterTarget | null = null;

    // 2. Swept-sphere vs enemy hitboxes (take the nearest target).
    for (let j = 0; j < targets.length; j++) {
      const tgt = targets[j];
      if (!tgt || !tgt.alive) continue;
      const dist = segmentPointDistance(
        bolt.x, bolt.y, bolt.z,
        nx, ny, nz,
        tgt.x, tgt.y, tgt.z,
      );
      // Convert the hitbox radius to a fractional segment parameter.
      if (dist <= tgt.hitRadius) {
        const frac = Math.max(0, 1 - dist / Math.max(tgt.hitRadius, 1e-6));
        const candidateT = clamp(frac, 0, 1);
        if (candidateT < hitT || !hitEnemy) {
          // Prefer the closer of wall vs enemy along the segment.
          if (!wallHit || candidateT <= hitT) {
            hitT = candidateT;
            hitEnemy = tgt;
          }
        }
      }
    }

    if (hitEnemy && (!wallHit || hitT <= wallHit.t)) {
      // Enemy struck before any wall — apply damage and emit impact.
      const hx = bolt.x + (nx - bolt.x) * hitT;
      const hy = bolt.y + (ny - bolt.y) * hitT;
      const hz = bolt.z + (nz - bolt.z) * hitT;

      if (hitEnemy.health !== undefined) {
        hitEnemy.health = Math.max(0, hitEnemy.health - bolt.damage);
        if (hitEnemy.health <= 0) hitEnemy.alive = false;
      }
      impacts.push({
        kind: 'enemy',
        x: hx,
        y: hy,
        z: hz,
        targetId: hitEnemy.id,
      });
      continue; // bolt consumed
    }

    if (wallHit && wallHit.t < 1) {
      // Bolt stopped on a wall/rooftop — impact spark, no survivor.
      const ix = bolt.x + (nx - bolt.x) * wallHit.t;
      const iy = bolt.y + (ny - bolt.y) * wallHit.t;
      const iz = bolt.z + (nz - bolt.z) * wallHit.t;
      impacts.push({
        kind: 'wall',
        x: ix,
        y: iy,
        z: iz,
        structureId: wallHit.structureId,
      });
      continue;
    }

    // 3. No contact — advance the bolt.
    survivors.push({ ...bolt, x: nx, y: ny, z: nz });
  }

  return { bolts: survivors, impacts };
}

// ============================================================================
// MICRO-MISSILE SALVO
// ============================================================================

/**
 * Launch a Micro-Missile Salvo salvo. Scans living targets within
 * `MICRO_MISSILE_SCAN_RADIUS_M` and locks onto up to
 * `MICRO_MISSILE_SALVO_MAX_TARGETS` (nearest first). Honors the 12.0s cooldown.
 */
export function launchMicroMissileSalvo(
  state: HunterCombatState,
  from: { x: number; y: number; z: number },
  targets: readonly HunterTarget[],
  nextId: number,
): MicroMissile[] {
  if (state.birdsCooldownTimer > 0) return [];

  // Gather living, in-range targets sorted by distance.
  const candidates: Array<{ tgt: HunterTarget; dist: number }> = [];
  for (let i = 0; i < targets.length; i++) {
    const tgt = targets[i];
    if (!tgt || !tgt.alive) continue;
    const dist = Math.hypot(
      tgt.x - from.x,
      tgt.y - from.y,
      tgt.z - from.z,
    );
    if (dist <= MICRO_MISSILE_SCAN_RADIUS_M) {
      candidates.push({ tgt, dist });
    }
  }
  candidates.sort((a, b) => a.dist - b.dist);

  const locked = candidates.slice(0, MICRO_MISSILE_SALVO_MAX_TARGETS);
  if (locked.length === 0) return [];

  state.birdsCooldownTimer = MICRO_MISSILE_SALVO_COOLDOWN_S;

  const missiles: MicroMissile[] = [];
  for (let i = 0; i < locked.length; i++) {
    const entry = locked[i];
    if (!entry) continue;
    const tgt = entry.tgt;
    // Initial velocity straight at the target with a small curving spread.
    const dx = tgt.x - from.x;
    const dy = tgt.y - from.y;
    const dz = tgt.z - from.z;
    const len = Math.hypot(dx, dy, dz) || 1;
    const spread = (i % 2 === 0 ? -1 : 1) * (0.12 + i * 0.05);
    // Apply the lateral/vertical spread in velocity units, then re-normalize so
    // the missile's speed magnitude is exactly MICRO_MISSILE_SPEED (28 m/s).
    const rawVx = (dx / len) * MICRO_MISSILE_SPEED - spread;
    const rawVy = (dy / len) * MICRO_MISSILE_SPEED;
    const rawVz = (dz / len) * MICRO_MISSILE_SPEED + Math.abs(spread) * 0.5;
    const rawSpd = Math.hypot(rawVx, rawVy, rawVz) || 1;
    const vx = (rawVx / rawSpd) * MICRO_MISSILE_SPEED;
    const vy = (rawVy / rawSpd) * MICRO_MISSILE_SPEED;
    const vz = (rawVz / rawSpd) * MICRO_MISSILE_SPEED;
    missiles.push({
      id: nextId + i,
      x: from.x,
      y: from.y,
      z: from.z,
      vx,
      vy,
      vz,
      targetId: tgt.id,
    });
  }

  return missiles;
}

/**
 * Advance all Micro-Missile missiles one physics step with homing curvature.
 * Each missile steers toward its locked target; impacts deal
 * `MICRO_MISSILE_DAMAGE` (instant takedown on standard troopers).
 */
export function stepMicroMissileProjectiles(
  missiles: readonly MicroMissile[],
  dt: number,
  colliders: readonly HunterStructureCollider[] | undefined,
  targets: readonly HunterTarget[],
): { missiles: MicroMissile[]; impacts: BoltImpact[] } {
  const survivors: MicroMissile[] = [];
  const impacts: BoltImpact[] = [];

  // Homing steering gain (radians of turn per second).
  const steerRate = 6.0;

  for (let i = 0; i < missiles.length; i++) {
    const m = missiles[i];
    if (!m) continue;

    // Resolve the locked target.
    let lock: HunterTarget | null = null;
    for (let j = 0; j < targets.length; j++) {
      const tgt = targets[j];
      if (tgt && tgt.id === m.targetId && tgt.alive) {
        lock = tgt;
        break;
      }
    }

    // Homing: steer velocity toward the target.
    let vx = m.vx;
    let vy = m.vy;
    let vz = m.vz;
    if (lock) {
      const dx = lock.x - m.x;
      const dy = lock.y - m.y;
      const dz = lock.z - m.z;
      const len = Math.hypot(dx, dy, dz) || 1;
      const desiredX = (dx / len) * MICRO_MISSILE_SPEED;
      const desiredY = (dy / len) * MICRO_MISSILE_SPEED;
      const desiredZ = (dz / len) * MICRO_MISSILE_SPEED;
      vx += (desiredX - vx) * steerRate * dt;
      vy += (desiredY - vy) * steerRate * dt;
      vz += (desiredZ - vz) * steerRate * dt;
      // Renormalize to constant speed.
      const spd = Math.hypot(vx, vy, vz);
      if (spd > 1e-6) {
        const k = MICRO_MISSILE_SPEED / spd;
        vx *= k;
        vy *= k;
        vz *= k;
      }
    }

    const nx = m.x + vx * dt;
    const ny = m.y + vy * dt;
    const nz = m.z + vz * dt;

    // Wall collision stops the missile with an impact spark.
    const wallHit = intersectSegmentStructures(
      m.x, m.y, m.z,
      nx, ny, nz,
      colliders,
    );

    // Swept-segment hit on the locked target: check the closest distance along
    // the swept segment (so a step never tunnels past the target) in addition
    // to the endpoint distance. A target is struck before a wall only when no
    // wall hit occurred earlier along the segment.
    if (lock) {
      const targetDist = segmentPointDistance(
        m.x, m.y, m.z,
        nx, ny, nz,
        lock.x, lock.y, lock.z,
      );
      const endpointDist = Math.hypot(
        lock.x - nx,
        lock.y - ny,
        lock.z - nz,
      );
      if (
        targetDist <= lock.hitRadius + 0.15 ||
        endpointDist <= lock.hitRadius + 0.15
      ) {
        const segLen = Math.hypot(nx - m.x, ny - m.y, nz - m.z) || 1;
        const enemyT = clamp(
          Math.hypot(lock.x - m.x, lock.y - m.y, lock.z - m.z) / segLen,
          0,
          1,
        );
        if (!wallHit || enemyT <= wallHit.t) {
          if (lock.health !== undefined) {
            lock.health = Math.max(0, lock.health - MICRO_MISSILE_DAMAGE);
            if (lock.health <= 0) lock.alive = false;
          }
          impacts.push({
            kind: 'enemy',
            x: lock.x,
            y: lock.y,
            z: lock.z,
            targetId: lock.id,
          });
          continue;
        }
      }
    }

    if (wallHit && wallHit.t < 1) {
      const ix = m.x + (nx - m.x) * wallHit.t;
      const iy = m.y + (ny - m.y) * wallHit.t;
      const iz = m.z + (nz - m.z) * wallHit.t;
      impacts.push({
        kind: 'wall',
        x: ix,
        y: iy,
        z: iz,
        structureId: wallHit.structureId,
      });
      continue;
    }

    survivors.push({ ...m, x: nx, y: ny, z: nz, vx, vy, vz });
  }

  return { missiles: survivors, impacts };
}

// ============================================================================
// TEST HELPERS
// ============================================================================

/** Verify all Phase 1 combat constants match Spec 42 §3. */
export function verifyBlasterCombatConstants(): boolean {
  const table: Array<[string, number, number]> = [
    ['BLASTER_BOLT_SPEED', BLASTER_BOLT_SPEED, 65.0],
    ['BLASTER_DAMAGE', BLASTER_DAMAGE, 35.0],
    ['BLASTER_FIRE_COOLDOWN_S', BLASTER_FIRE_COOLDOWN_S, 0.22],
    ['MICRO_MISSILE_SALVO_COOLDOWN_S', MICRO_MISSILE_SALVO_COOLDOWN_S, 12.0],
    ['MICRO_MISSILE_SCAN_RADIUS_M', MICRO_MISSILE_SCAN_RADIUS_M, 32.0],
    ['MICRO_MISSILE_SALVO_MAX_TARGETS', MICRO_MISSILE_SALVO_MAX_TARGETS, 4],
    ['MICRO_MISSILE_SPEED', MICRO_MISSILE_SPEED, 28.0],
    ['MICRO_MISSILE_DAMAGE', MICRO_MISSILE_DAMAGE, 85.0],
    ['HUNTER_MAX_HEALTH', HUNTER_MAX_HEALTH, 100.0],
    ['TITANIUM_SHIELD_MAX', TITANIUM_SHIELD_MAX, 50.0],
    ['TITANIUM_REGEN_COOLDOWN_S', TITANIUM_REGEN_COOLDOWN_S, 5.0],
    ['RESPAWN_DURATION_S', RESPAWN_DURATION_S, 3.0],
  ];
  for (let i = 0; i < table.length; i++) {
    const row = table[i];
    if (!row) continue;
    if (row[1] !== row[2]) return false;
  }
  return true;
}

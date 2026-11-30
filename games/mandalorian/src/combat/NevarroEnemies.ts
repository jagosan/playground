/**
 * Mandalorian: Nevarro Frontier — Imperial & Guild Hostiles (Spec 42 §3 Phase 2)
 *
 * Procedural Babylon.js enemy archetypes and AI state machine for the
 * Season 1 Nevarro Town Shootout:
 *
 * - Procedural Babylon.js Enemy Archetypes:
 *   - `stormtrooper`: White plastoid armor, black visor/joints, E-11 blaster
 *     (`HP: 60`, `walkSpeed: 3.4 m/s`, burst fire).
 *   - `heavy_trooper`: Dark charcoal/pauldrons, repeating blaster
 *     (`HP: 130`, `walkSpeed: 2.6 m/s`, rapid suppressive fire).
 *   - `jet_trooper`: Red/white winged pack, uses vertical hover hops
 *     (`HP: 80`, engages Mando on rooftops!).
 *   - `imperial_officer`: Dark olive/black armor + cape + Death Trooper escorts
 *     (`HP: 240`, boss bar on HUD).
 *
 * - AI State Machine (`patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`):
 *   - Telegraphs shots (`0.35s` muzzle charge glow) so the player can dodge
 *     or jetpack out of the line of fire.
 *   - Respects `NevarroTown` building AABB/cylinder collision so enemies
 *     navigate streets cleanly without walking through walls.
 *
 * Strict Invariants:
 * - Pure procedural code (100% NullEngine-safe, zero DOM/canvas/GLB dependencies)
 * - TypeScript strict compliance (verbatimModuleSyntax, import type, noUncheckedIndexedAccess)
 * - Coordinate mapping follows MandoPhysics: `(x, y)` horizontal plane, `z` vertical;
 *   Babylon uses Y-up `(x, z, y)`.
 */

import type { Scene } from '@babylonjs/core/scene.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { PBRMaterial } from '@babylonjs/core/Materials/PBR/pbrMaterial.js';
import { Vector3 } from '@babylonjs/core/Maths/math.vector.js';
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';

import {
  MANDO_GRAVITY,
  resolveStructureWallCollisions,
  evaluateSurfaceSample,
  wrapRadians,
  type MandoStructureCollider,
  type SurfaceQuery,
} from '../MandoPhysics.ts';

import {
  intersectSegmentStructures,
  segmentPointDistance,
  applyDamageToMando,
  type MandoTarget,
  type MandoCombatState,
  type DamageResult,
} from './BlasterCombat.ts';

// ============================================================================
// CONSTANTS (Spec 42 §3 Phase 2)
// ============================================================================

/** Stormtrooper base hit-points (Spec 42 §3 Phase 2). */
export const STORMTROOPER_HP = 60;
/** Stormtrooper walk speed (m/s) (Spec 42 §3 Phase 2). */
export const STORMTROOPER_WALK_SPEED = 3.4;

/** Heavy Trooper base hit-points (Spec 42 §3 Phase 2). */
export const HEAVY_TROOPER_HP = 130;
/** Heavy Trooper walk speed (m/s) (Spec 42 §3 Phase 2). */
export const HEAVY_TROOPER_WALK_SPEED = 2.6;

/** Jet Trooper base hit-points (Spec 42 §3 Phase 2). */
export const JET_TROOPER_HP = 80;
/** Jet Trooper horizontal walk/hover speed (m/s). */
export const JET_TROOPER_WALK_SPEED = 4.2;
/** Jet Trooper vertical hop impulse speed (m/s) to reach rooftops. */
export const JET_TROOPER_HOP_VZ = 11.2;
/** Jet Trooper vertical hover cooldown between rooftop hops (seconds). */
export const JET_TROOPER_HOP_COOLDOWN_S = 2.4;

/** Imperial Officer boss hit-points (Spec 42 §3 Phase 2). */
export const IMPERIAL_OFFICER_HP = 240;
/** Imperial Officer walk speed (m/s). */
export const IMPERIAL_OFFICER_WALK_SPEED = 3.0;

/** Muzzle charge telegraph duration before firing (seconds) (Spec 42 §3 Phase 2). */
export const MUZZLE_TELEGRAPH_DURATION_S = 0.35;

/** Enemy blaster bolt travel speed (m/s) — readable so player can dodge/jetpack. */
export const ENEMY_BOLT_SPEED = 36.0;

/** Detection range for patrol -> alert transition (meters). */
export const ENEMY_ALERT_RANGE_M = 45.0;

/** Duration of the alert reaction pose before advancing (seconds). */
export const ENEMY_ALERT_DURATION_S = 0.45;

/** Preferred combat engagement range where enemies transition advance -> strafe_cover (meters). */
export const ENEMY_ENGAGE_RANGE_M = 20.0;

/** Default enemy horizontal collision radius against town walls (meters). */
export const ENEMY_COLLISION_RADIUS_M = 0.45;

/** Default enemy hitbox sphere radius for player blaster & Whistling Birds (meters). */
export const ENEMY_HIT_RADIUS_M = 0.65;

// ============================================================================
// TYPES & ARCHETYPE SPECS
// ============================================================================

/** The four Imperial & Guild hostile archetypes defined in Spec 42 §3 Phase 2. */
export type EnemyArchetype =
  | 'stormtrooper'
  | 'heavy_trooper'
  | 'jet_trooper'
  | 'imperial_officer';

/** The six AI state machine states defined in Spec 42 §3 Phase 2. */
export type EnemyAIState =
  | 'patrol'
  | 'alert'
  | 'advance'
  | 'strafe_cover'
  | 'fire'
  | 'defeated';

/** Fire mode pattern per archetype. */
export type EnemyFirePattern = 'burst' | 'rapid_suppressive' | 'aerial_burst' | 'command_volley';

/** Static specification for an enemy archetype. */
export interface EnemyArchetypeSpec {
  archetype: EnemyArchetype;
  displayName: string;
  maxHealth: number;
  walkSpeed: number;
  hitRadius: number;
  collisionRadius: number;
  boltDamage: number;
  boltSpeed: number;
  burstCount: number;
  burstIntervalS: number;
  fireCooldownS: number;
  engageRangeM: number;
  firePattern: EnemyFirePattern;
  canJetHop: boolean;
  hasBossBar: boolean;
  escortCount: number;
}

/** Canonical archetype parameter table (Spec 42 §3 Phase 2). */
export const ENEMY_ARCHETYPE_SPECS: Readonly<Record<EnemyArchetype, EnemyArchetypeSpec>> = {
  stormtrooper: {
    archetype: 'stormtrooper',
    displayName: 'Remnant Stormtrooper',
    maxHealth: STORMTROOPER_HP,
    walkSpeed: STORMTROOPER_WALK_SPEED,
    hitRadius: ENEMY_HIT_RADIUS_M,
    collisionRadius: ENEMY_COLLISION_RADIUS_M,
    boltDamage: 12,
    boltSpeed: ENEMY_BOLT_SPEED,
    burstCount: 3,
    burstIntervalS: 0.14,
    fireCooldownS: 1.4,
    engageRangeM: 18.0,
    firePattern: 'burst',
    canJetHop: false,
    hasBossBar: false,
    escortCount: 0,
  },
  heavy_trooper: {
    archetype: 'heavy_trooper',
    displayName: 'Imperial Heavy Trooper',
    maxHealth: HEAVY_TROOPER_HP,
    walkSpeed: HEAVY_TROOPER_WALK_SPEED,
    hitRadius: 0.75,
    collisionRadius: 0.52,
    boltDamage: 10,
    boltSpeed: 38.0,
    burstCount: 5,
    burstIntervalS: 0.09,
    fireCooldownS: 1.6,
    engageRangeM: 22.0,
    firePattern: 'rapid_suppressive',
    canJetHop: false,
    hasBossBar: false,
    escortCount: 0,
  },
  jet_trooper: {
    archetype: 'jet_trooper',
    displayName: 'Imperial Jet Trooper',
    maxHealth: JET_TROOPER_HP,
    walkSpeed: JET_TROOPER_WALK_SPEED,
    hitRadius: ENEMY_HIT_RADIUS_M,
    collisionRadius: ENEMY_COLLISION_RADIUS_M,
    boltDamage: 14,
    boltSpeed: 40.0,
    burstCount: 2,
    burstIntervalS: 0.15,
    fireCooldownS: 1.3,
    engageRangeM: 21.0,
    firePattern: 'aerial_burst',
    canJetHop: true,
    hasBossBar: false,
    escortCount: 0,
  },
  imperial_officer: {
    archetype: 'imperial_officer',
    displayName: 'Imperial Remnant Commander',
    maxHealth: IMPERIAL_OFFICER_HP,
    walkSpeed: IMPERIAL_OFFICER_WALK_SPEED,
    hitRadius: 0.72,
    collisionRadius: 0.48,
    boltDamage: 18,
    boltSpeed: 42.0,
    burstCount: 3,
    burstIntervalS: 0.12,
    fireCooldownS: 1.25,
    engageRangeM: 22.0,
    firePattern: 'command_volley',
    canJetHop: false,
    hasBossBar: true,
    escortCount: 2,
  },
};

/** Retrieve the immutable specification for an enemy archetype. */
export function getEnemyArchetypeSpec(archetype: EnemyArchetype): EnemyArchetypeSpec {
  return ENEMY_ARCHETYPE_SPECS[archetype];
}

/** An enemy blaster bolt in flight toward Mando. */
export interface EnemyBlasterBolt {
  id: number;
  shooterId: string;
  archetype: EnemyArchetype;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  damage: number;
}

/** Impact event produced when an enemy blaster bolt hits a wall or Mando. */
export interface EnemyBoltImpact {
  kind: 'wall' | 'mando';
  x: number;
  y: number;
  z: number;
  shooterId: string;
  structureId?: string | null;
  damageResult?: DamageResult;
}

/**
 * Live state for a single hostile NPC in Nevarro Town.
 * Implements `MandoTarget` so `BlasterCombat.stepBlasterBolts` and
 * `launchWhistlingBirds` can target and damage it directly.
 */
export interface NevarroEnemyState extends MandoTarget {
  id: string;
  archetype: EnemyArchetype;
  displayName: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  health: number;
  maxHealth: number;
  walkSpeed: number;
  hitRadius: number;
  collisionRadius: number;
  alive: boolean;
  /** Current AI state (`patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`). */
  aiState: EnemyAIState;
  /** Time spent in the current AI state (seconds). */
  stateTimer: number;
  /** Remaining cooldown before next fire sequence (seconds). */
  fireCooldownTimer: number;
  /** Remaining muzzle charge telegraph timer (`0.35s` countdown before shot release). */
  telegraphTimer: number;
  /** Normalized muzzle charge glow intensity in `[0, 1]` during telegraphing. */
  muzzleChargeGlow: number;
  /** True while the enemy is actively charging a 0.35s telegraphed shot. */
  isTelegraphing: boolean;
  /** Remaining shots in the current burst after telegraph completes. */
  burstShotsRemaining: number;
  /** Timer between consecutive shots within a burst (seconds). */
  burstShotTimer: number;
  /** Patrol anchor X coordinate (meters). */
  patrolOriginX: number;
  /** Patrol anchor Y coordinate (meters). */
  patrolOriginY: number;
  /** Patrol radius around origin (meters). */
  patrolRadius: number;
  /** Current patrol waypoint angle (radians). */
  patrolAngle: number;
  /** Strafe direction sign (`+1` or `-1`). */
  strafeSign: 1 | -1;
  /** Timer until next strafe direction flip (seconds). */
  strafeFlipTimer: number;
  /** True when boots are planted on ground or rooftop. */
  isGrounded: boolean;
  /** True when Jet Trooper winged pack thrusters are firing. */
  isJetHopping: boolean;
  /** Cooldown before Jet Trooper can execute another vertical hover hop (seconds). */
  jetHopCooldownTimer: number;
  /** Structure ID if standing on a rooftop/pad, or null on open ground. */
  standingOnStructureId: string | null;
  /** Accumulated walking stride phase in `[0, 2π)`. */
  stridePhase: number;
  /** True if this enemy displays a boss bar on the HUD (`imperial_officer`). */
  hasBossBar: boolean;
  /** True if this trooper is an elite Death Trooper escort for an Imperial Officer. */
  isDeathTrooperEscort: boolean;
  /** Optional parent officer ID if this unit is an escort. */
  escortLeaderId: string | null;
}

/** Options when spawning a new enemy state. */
export interface SpawnEnemyOptions {
  id: string;
  archetype: EnemyArchetype;
  x: number;
  y: number;
  z?: number;
  heading?: number;
  patrolRadius?: number;
  strafeSign?: 1 | -1;
  isDeathTrooperEscort?: boolean;
  escortLeaderId?: string | null;
  aiState?: EnemyAIState;
}

// ============================================================================
// ENEMY SPAWN & SQUAD HELPERS
// ============================================================================

/**
 * Create a fresh `NevarroEnemyState` for the given archetype and position.
 */
export function createEnemyState(options: SpawnEnemyOptions): NevarroEnemyState {
  const spec = getEnemyArchetypeSpec(options.archetype);
  const isEscort = Boolean(options.isDeathTrooperEscort);
  const displayName = isEscort ? 'Death Trooper Escort' : spec.displayName;

  return {
    id: options.id,
    archetype: options.archetype,
    displayName,
    x: options.x,
    y: options.y,
    z: options.z ?? 0,
    vx: 0,
    vy: 0,
    vz: 0,
    heading: options.heading ?? 0,
    health: spec.maxHealth,
    maxHealth: spec.maxHealth,
    walkSpeed: spec.walkSpeed,
    hitRadius: spec.hitRadius,
    collisionRadius: spec.collisionRadius,
    alive: true,
    aiState: options.aiState ?? 'patrol',
    stateTimer: 0,
    fireCooldownTimer: spec.fireCooldownS * 0.5,
    telegraphTimer: 0,
    muzzleChargeGlow: 0,
    isTelegraphing: false,
    burstShotsRemaining: 0,
    burstShotTimer: 0,
    patrolOriginX: options.x,
    patrolOriginY: options.y,
    patrolRadius: options.patrolRadius ?? 5.0,
    patrolAngle: options.heading ?? 0,
    strafeSign: options.strafeSign ?? 1,
    strafeFlipTimer: 1.8,
    isGrounded: true,
    isJetHopping: false,
    jetHopCooldownTimer: 0,
    standingOnStructureId: null,
    stridePhase: 0,
    hasBossBar: spec.hasBossBar,
    isDeathTrooperEscort: isEscort,
    escortLeaderId: options.escortLeaderId ?? null,
  };
}

/**
 * Spawn an Imperial Officer together with their Death Trooper escorts
 * (Spec 42 §3 Phase 2: `imperial_officer`: Dark olive/black armor + cape +
 * Death Trooper escorts, `HP: 240`, boss bar on HUD).
 */
export function createImperialOfficerSquad(
  officerId: string,
  x: number,
  y: number,
  z: number = 0,
  escortCount: number = 2,
): NevarroEnemyState[] {
  const officer = createEnemyState({
    id: officerId,
    archetype: 'imperial_officer',
    x,
    y,
    z,
  });

  const squad: NevarroEnemyState[] = [officer];
  for (let i = 0; i < escortCount; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const rank = Math.floor(i / 2) + 1;
    const escort = createEnemyState({
      id: `${officerId}-deathtrooper-${i + 1}`,
      archetype: 'heavy_trooper',
      x: x + side * 2.2 * rank,
      y: y - 1.5 * rank,
      z,
      strafeSign: side as 1 | -1,
      isDeathTrooperEscort: true,
      escortLeaderId: officerId,
    });
    squad.push(escort);
  }
  return squad;
}

// ============================================================================
// AI STATE MACHINE & MOVEMENT (Spec 42 §3 Phase 2)
// ============================================================================

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Compute a wall-avoidant steering vector from `(x, y, z)` toward `(targetX, targetY)`.
 * Probes straight ahead and ±45° / ±90° whiskers against `colliders` so enemies
 * cleanly navigate around Nevarro buildings instead of getting stuck against walls.
 */
export function computeStreetSteeringDirection(
  x: number,
  y: number,
  z: number,
  targetX: number,
  targetY: number,
  colliders: readonly MandoStructureCollider[] | undefined,
  probeDistance: number = 2.6,
): { dirX: number; dirY: number } {
  const dx = targetX - x;
  const dy = targetY - y;
  const dist = Math.hypot(dx, dy);
  if (dist < 1e-5) {
    return { dirX: 1, dirY: 0 };
  }

  const baseAngle = Math.atan2(dy, dx);
  if (!colliders || colliders.length === 0) {
    return { dirX: dx / dist, dirY: dy / dist };
  }

  // Whisker offset angles (radians) in priority order
  const offsets = [0, 0.55, -0.55, 1.1, -1.1, 1.65, -1.65];
  const sampleZ = z + 0.8;

  for (let i = 0; i < offsets.length; i++) {
    const off = offsets[i] ?? 0;
    const angle = baseAngle + off;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const hit = intersectSegmentStructures(
      x,
      y,
      sampleZ,
      x + ux * probeDistance,
      y + uy * probeDistance,
      sampleZ,
      colliders,
    );
    if (!hit) {
      return { dirX: ux, dirY: uy };
    }
  }

  return { dirX: dx / dist, dirY: dy / dist };
}

/**
 * Check whether an enemy has an unobstructed line of sight to Mando.
 */
export function hasLineOfSightToPlayer(
  enemy: NevarroEnemyState,
  playerPos: { x: number; y: number; z: number },
  colliders: readonly MandoStructureCollider[] | undefined,
): boolean {
  const hit = intersectSegmentStructures(
    enemy.x,
    enemy.y,
    enemy.z + 1.2,
    playerPos.x,
    playerPos.y,
    playerPos.z + 1.0,
    colliders,
  );
  return hit === null;
}

/**
 * Advance a single enemy's AI state machine, physics, rooftop jet-hopping,
 * building wall collision, and telegraphed blaster firing by `dt` seconds.
 *
 * State machine transitions:
 *   `patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`
 */
export function stepEnemyAI(
  enemy: NevarroEnemyState,
  playerPos: { x: number; y: number; z: number },
  dt: number,
  colliders: readonly MandoStructureCollider[] | undefined,
  surfaceQuery?: SurfaceQuery,
  nextBoltId: number = 1,
): { spawnedBolts: EnemyBlasterBolt[]; nextBoltId: number } {
  const spawnedBolts: EnemyBlasterBolt[] = [];
  let boltIdCounter = nextBoltId;

  if (!(dt > 0) || !Number.isFinite(dt)) {
    return { spawnedBolts, nextBoltId: boltIdCounter };
  }

  const stepDt = Math.min(dt, 0.1);
  const spec = getEnemyArchetypeSpec(enemy.archetype);

  // 0. Check defeat condition first
  if (enemy.health <= 0 || !enemy.alive) {
    enemy.health = 0;
    enemy.alive = false;
    enemy.aiState = 'defeated';
    enemy.isTelegraphing = false;
    enemy.muzzleChargeGlow = 0;
    enemy.telegraphTimer = 0;
    enemy.burstShotsRemaining = 0;
    enemy.vx = 0;
    enemy.vy = 0;
    enemy.isJetHopping = false;
    return { spawnedBolts, nextBoltId: boltIdCounter };
  }

  enemy.stateTimer += stepDt;
  enemy.fireCooldownTimer = Math.max(0, enemy.fireCooldownTimer - stepDt);
  enemy.jetHopCooldownTimer = Math.max(0, enemy.jetHopCooldownTimer - stepDt);

  const dxToPlayer = playerPos.x - enemy.x;
  const dyToPlayer = playerPos.y - enemy.y;
  const dzToPlayer = playerPos.z - enemy.z;
  const horizDistToPlayer = Math.hypot(dxToPlayer, dyToPlayer);
  const dist3dToPlayer = Math.hypot(dxToPlayer, dyToPlayer, dzToPlayer);
  const angleToPlayer = Math.atan2(dyToPlayer, dxToPlayer);

  let wishVx = 0;
  let wishVy = 0;
  let desiredHeading = enemy.heading;

  // 1. Evaluate AI State Machine transitions & movement intents
  switch (enemy.aiState) {
    case 'patrol': {
      enemy.isTelegraphing = false;
      enemy.muzzleChargeGlow = 0;
      // Orbit around patrolOrigin
      enemy.patrolAngle = wrapRadians(enemy.patrolAngle + 0.55 * stepDt);
      const wpX = enemy.patrolOriginX + Math.cos(enemy.patrolAngle) * enemy.patrolRadius;
      const wpY = enemy.patrolOriginY + Math.sin(enemy.patrolAngle) * enemy.patrolRadius;
      const steer = computeStreetSteeringDirection(
        enemy.x,
        enemy.y,
        enemy.z,
        wpX,
        wpY,
        colliders,
      );
      const patrolSpeed = enemy.walkSpeed * 0.55;
      wishVx = steer.dirX * patrolSpeed;
      wishVy = steer.dirY * patrolSpeed;
      desiredHeading = Math.atan2(steer.dirY, steer.dirX);

      if (dist3dToPlayer <= ENEMY_ALERT_RANGE_M) {
        enemy.aiState = 'alert';
        enemy.stateTimer = 0;
      }
      break;
    }

    case 'alert': {
      // Face Mando and ready weapon before advancing
      enemy.isTelegraphing = false;
      enemy.muzzleChargeGlow = 0;
      desiredHeading = angleToPlayer;
      wishVx = 0;
      wishVy = 0;

      if (enemy.stateTimer >= ENEMY_ALERT_DURATION_S) {
        enemy.aiState = 'advance';
        enemy.stateTimer = 0;
      }
      break;
    }

    case 'advance': {
      enemy.isTelegraphing = false;
      enemy.muzzleChargeGlow = 0;
      const steer = computeStreetSteeringDirection(
        enemy.x,
        enemy.y,
        enemy.z,
        playerPos.x,
        playerPos.y,
        colliders,
      );
      wishVx = steer.dirX * enemy.walkSpeed;
      wishVy = steer.dirY * enemy.walkSpeed;
      desiredHeading = angleToPlayer;

      // Jet Trooper vertical hover hop to engage Mando on rooftops!
      if (
        spec.canJetHop &&
        enemy.isGrounded &&
        enemy.jetHopCooldownTimer <= 0 &&
        (playerPos.z > enemy.z + 1.8 || horizDistToPlayer < 26.0)
      ) {
        enemy.vz = JET_TROOPER_HOP_VZ;
        enemy.isGrounded = false;
        enemy.isJetHopping = true;
        enemy.jetHopCooldownTimer = JET_TROOPER_HOP_COOLDOWN_S;
      }

      if (horizDistToPlayer <= spec.engageRangeM) {
        enemy.aiState = 'strafe_cover';
        enemy.stateTimer = 0;
        enemy.strafeFlipTimer = 1.6;
      }
      break;
    }

    case 'strafe_cover': {
      enemy.isTelegraphing = false;
      enemy.muzzleChargeGlow = 0;
      desiredHeading = angleToPlayer;

      enemy.strafeFlipTimer -= stepDt;
      if (enemy.strafeFlipTimer <= 0) {
        enemy.strafeSign = enemy.strafeSign === 1 ? -1 : 1;
        enemy.strafeFlipTimer = 1.5 + (enemy.archetype === 'jet_trooper' ? 0.4 : 0.2);
      }

      // Strafe perpendicular to Mando while maintaining engagement distance
      const perpAngle = angleToPlayer + enemy.strafeSign * (Math.PI / 2);
      let radialBias = 0;
      if (horizDistToPlayer < spec.engageRangeM * 0.55) {
        radialBias = -0.45; // back up slightly
      } else if (horizDistToPlayer > spec.engageRangeM * 0.95) {
        radialBias = 0.45; // close in slightly
      }

      const targetX =
        enemy.x +
        (Math.cos(perpAngle) * 0.85 + Math.cos(angleToPlayer) * radialBias) * 3.0;
      const targetY =
        enemy.y +
        (Math.sin(perpAngle) * 0.85 + Math.sin(angleToPlayer) * radialBias) * 3.0;

      const steer = computeStreetSteeringDirection(
        enemy.x,
        enemy.y,
        enemy.z,
        targetX,
        targetY,
        colliders,
      );
      const strafeSpeed = enemy.walkSpeed * 0.78;
      wishVx = steer.dirX * strafeSpeed;
      wishVy = steer.dirY * strafeSpeed;

      // Jet Trooper rooftop hop while strafing if Mando is elevated on a roof
      if (
        spec.canJetHop &&
        enemy.isGrounded &&
        enemy.jetHopCooldownTimer <= 0 &&
        playerPos.z > enemy.z + 1.5
      ) {
        enemy.vz = JET_TROOPER_HOP_VZ;
        enemy.isGrounded = false;
        enemy.isJetHopping = true;
        enemy.jetHopCooldownTimer = JET_TROOPER_HOP_COOLDOWN_S;
      }

      // If Mando runs far out of engagement range, chase after him
      if (horizDistToPlayer > spec.engageRangeM * 1.35) {
        enemy.aiState = 'advance';
        enemy.stateTimer = 0;
        break;
      }

      // Ready to fire? Transition to `fire` state and begin 0.35s muzzle charge telegraph
      if (enemy.fireCooldownTimer <= 0 && enemy.stateTimer >= 0.35) {
        enemy.aiState = 'fire';
        enemy.stateTimer = 0;
        enemy.isTelegraphing = true;
        enemy.telegraphTimer = MUZZLE_TELEGRAPH_DURATION_S;
        enemy.muzzleChargeGlow = 0.05;
        enemy.burstShotsRemaining = spec.burstCount;
        enemy.burstShotTimer = 0;
      }
      break;
    }

    case 'fire': {
      desiredHeading = angleToPlayer;
      // Slow tactical brace during telegraph & firing
      const perpAngle = angleToPlayer + enemy.strafeSign * (Math.PI / 2);
      wishVx = Math.cos(perpAngle) * enemy.walkSpeed * 0.25;
      wishVy = Math.sin(perpAngle) * enemy.walkSpeed * 0.25;

      if (enemy.isTelegraphing) {
        enemy.telegraphTimer -= stepDt;
        const progress = clamp(
          1.0 - enemy.telegraphTimer / MUZZLE_TELEGRAPH_DURATION_S,
          0,
          1,
        );
        enemy.muzzleChargeGlow = progress;

        if (enemy.telegraphTimer <= 0) {
          // Telegraph complete — release first blaster bolt!
          enemy.isTelegraphing = false;
          enemy.telegraphTimer = 0;
          enemy.muzzleChargeGlow = 1.0;

          const bolt = spawnEnemyBoltTowards(enemy, playerPos, boltIdCounter++);
          spawnedBolts.push(bolt);
          enemy.burstShotsRemaining = Math.max(0, enemy.burstShotsRemaining - 1);
          enemy.burstShotTimer = spec.burstIntervalS;
        }
      } else if (enemy.burstShotsRemaining > 0) {
        enemy.burstShotTimer -= stepDt;
        enemy.muzzleChargeGlow = 0.65;
        while (enemy.burstShotsRemaining > 0 && enemy.burstShotTimer <= 0) {
          const bolt = spawnEnemyBoltTowards(enemy, playerPos, boltIdCounter++);
          spawnedBolts.push(bolt);
          enemy.burstShotsRemaining--;
          enemy.burstShotTimer += spec.burstIntervalS;
        }
      } else {
        // Burst completed -> return to strafe_cover (or advance if player moved away)
        enemy.muzzleChargeGlow = 0;
        enemy.fireCooldownTimer = spec.fireCooldownS;
        enemy.aiState =
          horizDistToPlayer > spec.engageRangeM * 1.25 ? 'advance' : 'strafe_cover';
        enemy.stateTimer = 0;
      }
      break;
    }

    case 'defeated': {
      enemy.vx = 0;
      enemy.vy = 0;
      enemy.isTelegraphing = false;
      enemy.muzzleChargeGlow = 0;
      return { spawnedBolts, nextBoltId: boltIdCounter };
    }
  }

  // 2. Smoothly rotate heading toward desiredHeading
  const headingDelta = wrapRadians(desiredHeading - enemy.heading);
  const maxTurn = 9.0 * stepDt;
  if (Math.abs(headingDelta) <= maxTurn) {
    enemy.heading = desiredHeading;
  } else {
    enemy.heading = wrapRadians(enemy.heading + Math.sign(headingDelta) * maxTurn);
  }

  // 3. Integrate velocity and vertical gravity / jet-trooper hover damping
  enemy.vx = wishVx;
  enemy.vy = wishVy;

  if (!enemy.isGrounded) {
    // Jet troopers descend gently on winged pack thrusters during hover hop
    const gravityScale = spec.canJetHop && enemy.vz < 0 ? 0.45 : 1.0;
    enemy.vz -= MANDO_GRAVITY * gravityScale * stepDt;
  }

  const prevZ = enemy.z;
  let nextX = enemy.x + enemy.vx * stepDt;
  let nextY = enemy.y + enemy.vy * stepDt;
  const nextZ = enemy.z + enemy.vz * stepDt;

  // 4. Resolve NevarroTown structure AABB/cylinder wall collisions
  const wallRes = resolveStructureWallCollisions(
    nextX,
    nextY,
    Math.max(prevZ, nextZ),
    enemy.vx,
    enemy.vy,
    colliders,
    enemy.collisionRadius,
  );
  nextX = wallRes.x;
  nextY = wallRes.y;
  enemy.vx = wallRes.vx;
  enemy.vy = wallRes.vy;

  // If a wall blocked our strafe direction, flip strafe sign smoothly
  if (wallRes.collidedId !== null && enemy.aiState === 'strafe_cover') {
    enemy.strafeSign = enemy.strafeSign === 1 ? -1 : 1;
  }

  enemy.x = nextX;
  enemy.y = nextY;

  // 5. Evaluate floor / walkable rooftop landing (Jet Troopers can land on Cantina / Guild Hall roofs!)
  const effectiveSurface: SurfaceQuery | undefined =
    surfaceQuery ?? (colliders ? { colliders } : undefined);
  const surf = evaluateSurfaceSample(
    enemy.x,
    enemy.y,
    Math.max(prevZ, nextZ),
    effectiveSurface,
  );

  if (enemy.vz <= 0 && nextZ <= surf.floorZ + 0.15) {
    enemy.z = surf.floorZ;
    enemy.vz = 0;
    enemy.isGrounded = true;
    enemy.isJetHopping = false;
    enemy.standingOnStructureId = surf.structureId;
  } else {
    enemy.z = nextZ;
    enemy.isGrounded = false;
    enemy.standingOnStructureId = null;
  }

  // 6. Advance walking stride phase for limb animation
  const horizSpeed = Math.hypot(enemy.vx, enemy.vy);
  if (enemy.isGrounded && horizSpeed > 0.1) {
    enemy.stridePhase =
      (enemy.stridePhase + (horizSpeed / Math.max(enemy.walkSpeed, 0.5)) * stepDt * 2 * Math.PI) %
      (2 * Math.PI);
  }

  return { spawnedBolts, nextBoltId: boltIdCounter };
}

/**
 * Spawn a single enemy blaster bolt from `enemy`'s weapon muzzle aimed toward `targetPos`.
 */
export function spawnEnemyBoltTowards(
  enemy: NevarroEnemyState,
  targetPos: { x: number; y: number; z: number },
  boltId: number,
): EnemyBlasterBolt {
  const spec = getEnemyArchetypeSpec(enemy.archetype);
  const muzzleX = enemy.x + Math.cos(enemy.heading) * 0.55;
  const muzzleY = enemy.y + Math.sin(enemy.heading) * 0.55;
  const muzzleZ = enemy.z + 1.15;

  const aimZ = targetPos.z + 1.0;
  const dx = targetPos.x - muzzleX;
  const dy = targetPos.y - muzzleY;
  const dz = aimZ - muzzleZ;
  const len = Math.hypot(dx, dy, dz) || 1;

  return {
    id: boltId,
    shooterId: enemy.id,
    archetype: enemy.archetype,
    x: muzzleX,
    y: muzzleY,
    z: muzzleZ,
    vx: (dx / len) * spec.boltSpeed,
    vy: (dy / len) * spec.boltSpeed,
    vz: (dz / len) * spec.boltSpeed,
    damage: spec.boltDamage,
  };
}

/**
 * Step all enemy blaster bolts in flight. Checks wall collisions against
 * `NevarroTown` colliders and sphere-hitbox collision against Mando
 * (routing hits through `applyDamageToMando` so Beskar shield deflects first).
 */
export function stepEnemyBlasterBolts(
  bolts: readonly EnemyBlasterBolt[],
  dt: number,
  colliders: readonly MandoStructureCollider[] | undefined,
  mandoPos: { x: number; y: number; z: number },
  mandoCombat: MandoCombatState,
  now: number,
  mandoHitRadius: number = 0.6,
): { bolts: EnemyBlasterBolt[]; impacts: EnemyBoltImpact[] } {
  const survivors: EnemyBlasterBolt[] = [];
  const impacts: EnemyBoltImpact[] = [];

  const mandoCenterZ = mandoPos.z + 0.95;

  for (let i = 0; i < bolts.length; i++) {
    const bolt = bolts[i];
    if (!bolt) continue;

    const nx = bolt.x + bolt.vx * dt;
    const ny = bolt.y + bolt.vy * dt;
    const nz = bolt.z + bolt.vz * dt;

    const wallHit = intersectSegmentStructures(
      bolt.x,
      bolt.y,
      bolt.z,
      nx,
      ny,
      nz,
      colliders,
    );

    const distToMando = segmentPointDistance(
      bolt.x,
      bolt.y,
      bolt.z,
      nx,
      ny,
      nz,
      mandoPos.x,
      mandoPos.y,
      mandoCenterZ,
    );

    const segLen = Math.hypot(nx - bolt.x, ny - bolt.y, nz - bolt.z) || 1;
    const mandoT = clamp(
      Math.hypot(
        mandoPos.x - bolt.x,
        mandoPos.y - bolt.y,
        mandoCenterZ - bolt.z,
      ) / segLen,
      0,
      1,
    );

    if (distToMando <= mandoHitRadius && (!wallHit || mandoT <= wallHit.t)) {
      const dmgRes = applyDamageToMando(mandoCombat, bolt.damage, now);
      impacts.push({
        kind: 'mando',
        x: mandoPos.x,
        y: mandoPos.y,
        z: mandoCenterZ,
        shooterId: bolt.shooterId,
        damageResult: dmgRes,
      });
      continue;
    }

    if (wallHit && wallHit.t < 1) {
      impacts.push({
        kind: 'wall',
        x: bolt.x + (nx - bolt.x) * wallHit.t,
        y: bolt.y + (ny - bolt.y) * wallHit.t,
        z: bolt.z + (nz - bolt.z) * wallHit.t,
        shooterId: bolt.shooterId,
        structureId: wallHit.structureId,
      });
      continue;
    }

    survivors.push({ ...bolt, x: nx, y: ny, z: nz });
  }

  return { bolts: survivors, impacts };
}

// ============================================================================
// PROCEDURAL BABYLON.JS ENEMY MESHES (NullEngine-Safe)
// ============================================================================

/**
 * Procedural Babylon.js mesh rig for a Nevarro enemy archetype:
 * - `stormtrooper`: White plastoid armor, black visor/joints, E-11 blaster
 * - `heavy_trooper`: Dark charcoal/pauldrons, repeating blaster (or Death Trooper escort)
 * - `jet_trooper`: Red/white winged pack with twin thruster nozzles
 * - `imperial_officer`: Dark olive/black armor + command cape + blaster
 *
 * Includes a dedicated `muzzleGlow` sphere at the weapon tip that illuminates
 * during the `0.35s` telegraph window before firing.
 */
export class NevarroEnemyAvatar {
  public readonly id: string;
  public readonly archetype: EnemyArchetype;
  public readonly root: TransformNode;
  public readonly parts: Record<string, AbstractMesh | TransformNode>;

  private readonly _materials: (StandardMaterial | PBRMaterial)[] = [];
  private readonly _muzzleMat: StandardMaterial;

  constructor(
    scene: Scene,
    id: string,
    archetype: EnemyArchetype,
    isDeathTrooperEscort: boolean = false,
  ) {
    this.id = id;
    this.archetype = archetype;
    this.root = new TransformNode(`EnemyRoot_${id}`, scene);
    this.parts = {};

    // Primary armor material by archetype
    const primaryMat = new PBRMaterial(`EnemyPrimary_${id}`, scene);
    const secondaryMat = new StandardMaterial(`EnemySecondary_${id}`, scene);
    const visorMat = new StandardMaterial(`EnemyVisor_${id}`, scene);
    const weaponMat = new PBRMaterial(`EnemyWeapon_${id}`, scene);
    const muzzleMat = new StandardMaterial(`EnemyMuzzle_${id}`, scene);
    this._muzzleMat = muzzleMat;

    // Dark gunmetal weapon material
    weaponMat.albedoColor = new Color3(0.18, 0.2, 0.22);
    weaponMat.metallic = 0.85;
    weaponMat.roughness = 0.35;

    // Muzzle telegraph charge material (bright crimson-amber glow when charging)
    muzzleMat.diffuseColor = new Color3(1.0, 0.25, 0.1);
    muzzleMat.emissiveColor = new Color3(1.0, 0.3, 0.1);

    if (archetype === 'stormtrooper') {
      // White plastoid armor, black visor/joints
      primaryMat.albedoColor = new Color3(0.92, 0.93, 0.95);
      primaryMat.metallic = 0.15;
      primaryMat.roughness = 0.22;
      secondaryMat.diffuseColor = new Color3(0.1, 0.1, 0.12);
      visorMat.diffuseColor = new Color3(0.04, 0.05, 0.06);
    } else if (archetype === 'heavy_trooper') {
      if (isDeathTrooperEscort) {
        // Gleaming obsidian Death Trooper armor + green visor lens
        primaryMat.albedoColor = new Color3(0.08, 0.09, 0.11);
        primaryMat.metallic = 0.55;
        primaryMat.roughness = 0.2;
        secondaryMat.diffuseColor = new Color3(0.15, 0.16, 0.18);
        visorMat.diffuseColor = new Color3(0.1, 0.85, 0.35);
        visorMat.emissiveColor = new Color3(0.08, 0.65, 0.25);
      } else {
        // Dark charcoal armor with orange/charcoal pauldron accent
        primaryMat.albedoColor = new Color3(0.24, 0.26, 0.29);
        primaryMat.metallic = 0.45;
        primaryMat.roughness = 0.32;
        secondaryMat.diffuseColor = new Color3(0.78, 0.36, 0.12); // heavy pauldron color
        visorMat.diffuseColor = new Color3(0.05, 0.06, 0.08);
      }
    } else if (archetype === 'jet_trooper') {
      // Red/white winged pack & markings
      primaryMat.albedoColor = new Color3(0.92, 0.92, 0.94);
      primaryMat.metallic = 0.2;
      primaryMat.roughness = 0.24;
      secondaryMat.diffuseColor = new Color3(0.78, 0.14, 0.12); // crimson markings & wings
      visorMat.diffuseColor = new Color3(0.05, 0.05, 0.07);
    } else {
      // imperial_officer: Dark olive/black armor + cape
      primaryMat.albedoColor = new Color3(0.19, 0.23, 0.18); // dark olive
      primaryMat.metallic = 0.35;
      primaryMat.roughness = 0.38;
      secondaryMat.diffuseColor = new Color3(0.08, 0.08, 0.1); // black cap/cape
      visorMat.diffuseColor = new Color3(0.12, 0.12, 0.14);
    }

    this._materials.push(primaryMat, secondaryMat, visorMat, weaponMat, muzzleMat);

    // Torso & Pelvis
    const torso = MeshBuilder.CreateBox(
      `torso_${id}`,
      { width: 0.4, height: 0.54, depth: 0.22 },
      scene,
    );
    torso.position.set(0, 1.05, 0);
    torso.parent = this.root;
    torso.material = primaryMat;
    this.parts.torso = torso;

    const pelvis = MeshBuilder.CreateCylinder(
      `pelvis_${id}`,
      { diameter: 0.28, height: 0.18, tessellation: 12 },
      scene,
    );
    pelvis.position.set(0, 0.72, 0);
    pelvis.parent = this.root;
    pelvis.material = secondaryMat;
    this.parts.pelvis = pelvis;

    // Helmet & Visor
    const helmet = MeshBuilder.CreateCylinder(
      `helmet_${id}`,
      { diameter: 0.31, height: 0.36, tessellation: 16 },
      scene,
    );
    helmet.position.set(0, 1.52, 0);
    helmet.parent = this.root;
    helmet.material =
      archetype === 'imperial_officer' ? secondaryMat : primaryMat;
    this.parts.helmet = helmet;

    const visor = MeshBuilder.CreateBox(
      `visor_${id}`,
      { width: 0.22, height: 0.06, depth: 0.18 },
      scene,
    );
    visor.position.set(0, 1.53, 0.12);
    visor.parent = this.root;
    visor.material = visorMat;
    this.parts.visor = visor;

    // Pauldrons (Heavy Trooper, Officer, or Jet Trooper)
    if (
      archetype === 'heavy_trooper' ||
      archetype === 'imperial_officer' ||
      archetype === 'jet_trooper'
    ) {
      const pauldronL = MeshBuilder.CreateCylinder(
        `pauldronL_${id}`,
        { diameter: 0.24, height: 0.18, tessellation: 12 },
        scene,
      );
      pauldronL.position.set(-0.26, 1.26, 0);
      pauldronL.parent = this.root;
      pauldronL.material = secondaryMat;
      this.parts.pauldronLeft = pauldronL;

      const pauldronR = MeshBuilder.CreateCylinder(
        `pauldronR_${id}`,
        { diameter: 0.24, height: 0.18, tessellation: 12 },
        scene,
      );
      pauldronR.position.set(0.26, 1.26, 0);
      pauldronR.parent = this.root;
      pauldronR.material = secondaryMat;
      this.parts.pauldronRight = pauldronR;
    }

    // Archetype-specific attachments
    if (archetype === 'jet_trooper') {
      // Red/white winged jetpack
      const jetpack = MeshBuilder.CreateCylinder(
        `jetpack_${id}`,
        { diameter: 0.26, height: 0.44, tessellation: 12 },
        scene,
      );
      jetpack.position.set(0, 1.08, -0.18);
      jetpack.parent = this.root;
      jetpack.material = primaryMat;
      this.parts.jetpack = jetpack;

      const wingLeft = MeshBuilder.CreateBox(
        `wingLeft_${id}`,
        { width: 0.34, height: 0.22, depth: 0.04 },
        scene,
      );
      wingLeft.position.set(-0.26, 1.16, -0.22);
      wingLeft.rotation.z = 0.2;
      wingLeft.parent = this.root;
      wingLeft.material = secondaryMat;
      this.parts.wingLeft = wingLeft;

      const wingRight = MeshBuilder.CreateBox(
        `wingRight_${id}`,
        { width: 0.34, height: 0.22, depth: 0.04 },
        scene,
      );
      wingRight.position.set(0.26, 1.16, -0.22);
      wingRight.rotation.z = -0.2;
      wingRight.parent = this.root;
      wingRight.material = secondaryMat;
      this.parts.wingRight = wingRight;
    }

    if (archetype === 'imperial_officer') {
      // Command cape
      const cape = MeshBuilder.CreateBox(
        `cape_${id}`,
        { width: 0.42, height: 0.85, depth: 0.03 },
        scene,
      );
      cape.position.set(0, 0.85, -0.15);
      cape.parent = this.root;
      cape.material = secondaryMat;
      this.parts.cape = cape;
    }

    // Arms & Legs
    const leftArm = MeshBuilder.CreateCylinder(
      `leftArm_${id}`,
      { diameter: 0.11, height: 0.48, tessellation: 10 },
      scene,
    );
    leftArm.position.set(-0.26, 1.02, 0.08);
    leftArm.parent = this.root;
    leftArm.material = primaryMat;
    this.parts.leftArm = leftArm;

    const rightArm = MeshBuilder.CreateCylinder(
      `rightArm_${id}`,
      { diameter: 0.11, height: 0.48, tessellation: 10 },
      scene,
    );
    rightArm.position.set(0.26, 1.02, 0.14);
    rightArm.rotation.x = Math.PI / 3;
    rightArm.parent = this.root;
    rightArm.material = primaryMat;
    this.parts.rightArm = rightArm;

    const leftLeg = MeshBuilder.CreateCylinder(
      `leftLeg_${id}`,
      { diameter: 0.13, height: 0.68, tessellation: 10 },
      scene,
    );
    leftLeg.position.set(-0.12, 0.35, 0);
    leftLeg.parent = this.root;
    leftLeg.material = primaryMat;
    this.parts.leftLeg = leftLeg;

    const rightLeg = MeshBuilder.CreateCylinder(
      `rightLeg_${id}`,
      { diameter: 0.13, height: 0.68, tessellation: 10 },
      scene,
    );
    rightLeg.position.set(0.12, 0.35, 0);
    rightLeg.parent = this.root;
    rightLeg.material = primaryMat;
    this.parts.rightLeg = rightLeg;

    // Blaster weapon (E-11 blaster or heavy repeating blaster)
    const barrelLength = archetype === 'heavy_trooper' ? 0.68 : 0.44;
    const barrelDiameter = archetype === 'heavy_trooper' ? 0.09 : 0.06;
    const blaster = MeshBuilder.CreateCylinder(
      `blaster_${id}`,
      { diameter: barrelDiameter, height: barrelLength, tessellation: 10 },
      scene,
    );
    blaster.rotation.x = Math.PI / 2;
    blaster.position.set(0.24, 1.05, 0.38);
    blaster.parent = this.root;
    blaster.material = weaponMat;
    this.parts.blaster = blaster;

    // Muzzle charge telegraph glow sphere (0.35s telegraph before shot)
    const muzzleGlow = MeshBuilder.CreateSphere(
      `muzzleGlow_${id}`,
      { diameter: 0.16, segments: 10 },
      scene,
    );
    muzzleGlow.position.set(0.24, 1.05, 0.38 + barrelLength * 0.55);
    muzzleGlow.scaling.set(0, 0, 0);
    muzzleGlow.parent = this.root;
    muzzleGlow.material = muzzleMat;
    this.parts.muzzleGlow = muzzleGlow;
  }

  /**
   * Synchronize Babylon transform hierarchy with `NevarroEnemyState`.
   * Coordinate mapping: physics `(x, y, z)` -> Babylon `(x, z, y)`.
   */
  public update(state: NevarroEnemyState): void {
    this.root.position.set(state.x, state.z, state.y);
    this.root.rotation.y = state.heading;

    if (!state.alive || state.aiState === 'defeated') {
      // Collapse pose when defeated
      this.root.rotation.x = Math.PI / 2;
      if (this.parts.muzzleGlow) {
        (this.parts.muzzleGlow as AbstractMesh).scaling.set(0, 0, 0);
      }
      return;
    }

    this.root.rotation.x = 0;

    // Walking leg swing
    const swing = Math.sin(state.stridePhase) * 0.45;
    if (this.parts.leftLeg) {
      this.parts.leftLeg.rotation.x = swing;
    }
    if (this.parts.rightLeg) {
      this.parts.rightLeg.rotation.x = -swing;
    }

    // Telegraph muzzle charge glow scaling (0.35s charge up)
    if (this.parts.muzzleGlow) {
      const glowScale = state.muzzleChargeGlow > 0.01 ? 0.5 + state.muzzleChargeGlow * 1.1 : 0;
      (this.parts.muzzleGlow as AbstractMesh).scaling.set(glowScale, glowScale, glowScale);
      this._muzzleMat.emissiveColor.set(
        1.0,
        0.2 + state.muzzleChargeGlow * 0.55,
        0.1,
      );
    }
  }

  /** Cleanly dispose of all meshes and materials. */
  public dispose(): void {
    this.root.dispose();
    for (const mat of this._materials) {
      mat.dispose();
    }
  }
}

// ============================================================================
// NEVARRO ENEMY MANAGER (Wave & Roster Coordinator)
// ============================================================================

/**
 * High-level hostile manager that coordinates enemy states, optional Babylon
 * NullEngine/WebGL avatars, AI state transitions, and enemy blaster projectiles.
 */
export class NevarroEnemyManager {
  private readonly _scene: Scene | null;
  private readonly _colliders: readonly MandoStructureCollider[];
  private readonly _surfaceQuery: SurfaceQuery | undefined;
  private readonly _enemies: NevarroEnemyState[] = [];
  private readonly _avatars: Map<string, NevarroEnemyAvatar> = new Map();
  private _bolts: EnemyBlasterBolt[] = [];
  private _nextBoltId = 1;

  constructor(options: {
    scene?: Scene | null;
    colliders?: readonly MandoStructureCollider[];
    surfaceQuery?: SurfaceQuery;
  } = {}) {
    this._scene = options.scene ?? null;
    this._colliders = options.colliders ?? [];
    this._surfaceQuery =
      options.surfaceQuery ??
      (this._colliders.length > 0 ? { colliders: this._colliders } : undefined);
  }

  /** Spawn a single enemy archetype into the world (and build its procedural mesh if scene is attached). */
  public spawnEnemy(options: SpawnEnemyOptions): NevarroEnemyState {
    const state = createEnemyState(options);
    const surf = evaluateSurfaceSample(
      state.x,
      state.y,
      state.z,
      this._surfaceQuery,
    );
    if (options.z === undefined) {
      state.z = surf.floorZ;
      state.standingOnStructureId = surf.structureId;
    }

    this._enemies.push(state);
    if (this._scene) {
      const avatar = new NevarroEnemyAvatar(
        this._scene,
        state.id,
        state.archetype,
        state.isDeathTrooperEscort,
      );
      avatar.update(state);
      this._avatars.set(state.id, avatar);
    }
    return state;
  }

  /** Spawn an Imperial Officer boss along with their Death Trooper escorts. */
  public spawnOfficerWithEscorts(
    officerId: string,
    x: number,
    y: number,
    z?: number,
    escortCount: number = 2,
  ): NevarroEnemyState[] {
    const rawSquad = createImperialOfficerSquad(officerId, x, y, z ?? 0, escortCount);
    const spawned: NevarroEnemyState[] = [];
    for (const member of rawSquad) {
      const s = this.spawnEnemy({
        id: member.id,
        archetype: member.archetype,
        x: member.x,
        y: member.y,
        z: z,
        strafeSign: member.strafeSign,
        isDeathTrooperEscort: member.isDeathTrooperEscort,
        escortLeaderId: member.escortLeaderId,
      });
      spawned.push(s);
    }
    return spawned;
  }

  /** Get all enemy states (living and defeated). */
  public getEnemies(): readonly NevarroEnemyState[] {
    return this._enemies;
  }

  /** Get all living enemies (compatible with `MandoTarget[]` for `BlasterCombat`). */
  public getLivingEnemies(): NevarroEnemyState[] {
    return this._enemies.filter((e) => e.alive && e.health > 0);
  }

  /** Get the active boss (`imperial_officer`) for HUD boss bar display, or null if none alive. */
  public getActiveBoss(): NevarroEnemyState | null {
    for (let i = 0; i < this._enemies.length; i++) {
      const e = this._enemies[i];
      if (e && e.alive && e.hasBossBar) {
        return e;
      }
    }
    return null;
  }

  /** Get active enemy blaster bolts in flight. */
  public getEnemyBolts(): readonly EnemyBlasterBolt[] {
    return this._bolts;
  }

  /** Look up a procedural avatar mesh rig by enemy id. */
  public getAvatar(id: string): NevarroEnemyAvatar | undefined {
    return this._avatars.get(id);
  }

  /**
   * Advance all enemies and their blaster bolts by `dt` seconds.
   */
  public update(
    dt: number,
    playerPos: { x: number; y: number; z: number },
    mandoCombat: MandoCombatState,
    now: number,
  ): { spawnedBolts: EnemyBlasterBolt[]; impacts: EnemyBoltImpact[] } {
    const frameSpawned: EnemyBlasterBolt[] = [];

    for (let i = 0; i < this._enemies.length; i++) {
      const enemy = this._enemies[i];
      if (!enemy) continue;

      const res = stepEnemyAI(
        enemy,
        playerPos,
        dt,
        this._colliders,
        this._surfaceQuery,
        this._nextBoltId,
      );
      this._nextBoltId = res.nextBoltId;
      if (res.spawnedBolts.length > 0) {
        this._bolts.push(...res.spawnedBolts);
        frameSpawned.push(...res.spawnedBolts);
      }

      const avatar = this._avatars.get(enemy.id);
      if (avatar) {
        avatar.update(enemy);
      }
    }

    const boltStep = stepEnemyBlasterBolts(
      this._bolts,
      dt,
      this._colliders,
      playerPos,
      mandoCombat,
      now,
    );
    this._bolts = boltStep.bolts;

    return {
      spawnedBolts: frameSpawned,
      impacts: boltStep.impacts,
    };
  }

  /** Clear all enemies, bolts, and dispose avatars. */
  public clear(): void {
    this._enemies.length = 0;
    this._bolts = [];
    for (const avatar of this._avatars.values()) {
      avatar.dispose();
    }
    this._avatars.clear();
  }
}

// ============================================================================
// TEST & VERIFICATION HELPERS
// ============================================================================

/** Verify all Phase 2 enemy archetype constants match Spec 42 §3 Phase 2. */
export function verifyNevarroEnemyConstants(): boolean {
  return (
    STORMTROOPER_HP === 60 &&
    STORMTROOPER_WALK_SPEED === 3.4 &&
    HEAVY_TROOPER_HP === 130 &&
    HEAVY_TROOPER_WALK_SPEED === 2.6 &&
    JET_TROOPER_HP === 80 &&
    IMPERIAL_OFFICER_HP === 240 &&
    MUZZLE_TELEGRAPH_DURATION_S === 0.35 &&
    ENEMY_ARCHETYPE_SPECS.stormtrooper.maxHealth === 60 &&
    ENEMY_ARCHETYPE_SPECS.stormtrooper.walkSpeed === 3.4 &&
    ENEMY_ARCHETYPE_SPECS.heavy_trooper.maxHealth === 130 &&
    ENEMY_ARCHETYPE_SPECS.heavy_trooper.walkSpeed === 2.6 &&
    ENEMY_ARCHETYPE_SPECS.jet_trooper.maxHealth === 80 &&
    ENEMY_ARCHETYPE_SPECS.jet_trooper.canJetHop === true &&
    ENEMY_ARCHETYPE_SPECS.imperial_officer.maxHealth === 240 &&
    ENEMY_ARCHETYPE_SPECS.imperial_officer.hasBossBar === true
  );
}

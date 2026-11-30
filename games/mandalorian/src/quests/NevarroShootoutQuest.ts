/**
 * Mandalorian: Nevarro Frontier — Multi-Stage Shootout Quest (Spec 42 §3 Phase 3)
 *
 * Drives the Season 1 Nevarro Town Shootout as a five-stage quest state machine:
 *
 *   1. `CONTRACT_AVAILABLE` — Waypoint at the Bounty Hunters' Guild Hall
 *      `(-26, 16)`. Pressing `[E]` / Touch `[E]` (or walking into the Guild
 *      Hall trigger) accepts the contract and starts the shootout.
 *   2. `WAVE_1_PLAZA` — Defeat `5` Stormtroopers in the Central Plaza &
 *      Market Bazaar.
 *   3. `WAVE_2_CANTINA` — Defeat `4` Stormtroopers + `2` Jet-Troopers
 *      converging around The Cantina `(24, 18)`.
 *   4. `WAVE_3_LANDING_PAD` — Defeat the Imperial Officer + `2` Heavy Troopers
 *      at the Landing Pad `(58, -10)`.
 *   5. `RETURN_TO_FORGE` — Return to The Armorer's Forge `(-22, -24)` to smelt
 *      the Beskar reward (`+1,500 Credits`, `beskarRank++`, unlocks replayable
 *      Bounty Hunt).
 *
 * Drops: Defeated enemies have a 40% chance to drop a glowing green **Bacta Stim**
 * (`+25 HP`) or cyan **Jetpack Fuel Cell** (`+40 Fuel`) pickup.
 *
 * Strict Invariants:
 * - Pure procedural code (100% NullEngine-safe, zero DOM/canvas/GLB dependencies).
 * - TypeScript strict compliance (verbatimModuleSyntax, import type,
 *   noUncheckedIndexedAccess).
 * - Coordinate mapping follows MandoPhysics: `(x, y)` horizontal plane, `z` vertical.
 */

import type { Scene } from '@babylonjs/core/scene.js';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode.js';
import type { AbstractMesh } from '@babylonjs/core/Meshes/abstractMesh.js';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial.js';
import { Color3 } from '@babylonjs/core/Maths/math.color.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';

import {
  JETPACK_FUEL_MAX,
} from '../MandoPhysics.ts';
import {
  MANDO_MAX_HEALTH,
  type MandoCombatState,
} from '../combat/BlasterCombat.ts';
import type {
  EnemyArchetype,
  NevarroEnemyState,
  SpawnEnemyOptions,
} from '../combat/NevarroEnemies.ts';

// ============================================================================
// CONSTANTS (Spec 42 §3 Phase 3)
// ============================================================================

/** Guild Hall waypoint — contract acceptance trigger `(-26, 16)`. */
export const GUILD_HALL_WAYPOINT = { x: -26, y: 16 } as const;
/** Central Plaza & Market Bazaar waypoint `(0, 0)`. */
export const PLAZA_WAYPOINT = { x: 0, y: 0 } as const;
/** Cantina siege waypoint `(24, 18)`. */
export const CANTINA_WAYPOINT = { x: 24, y: 18 } as const;
/** Landing Pad showdown waypoint `(58, -10)`. */
export const LANDING_PAD_WAYPOINT = { x: 58, y: -10 } as const;
/** The Armorer's Forge reward waypoint `(-22, -24)`. */
export const FORGE_WAYPOINT = { x: -22, y: -24 } as const;

/** Guild Hall interaction / walk-in trigger radius (meters). */
export const GUILD_HALL_TRIGGER_RADIUS_M = 9.5;
/** Armorer's Forge interaction / walk-in trigger radius (meters). */
export const FORGE_TRIGGER_RADIUS_M = 6.5;

/** Number of Stormtroopers in Wave 1 (Central Plaza & Market Bazaar). */
export const WAVE_1_STORMTROOPER_COUNT = 5;
/** Number of Stormtroopers in Wave 2 (The Cantina siege). */
export const WAVE_2_STORMTROOPER_COUNT = 4;
/** Number of Jet-Troopers in Wave 2 (converging on The Cantina). */
export const WAVE_2_JET_TROOPER_COUNT = 2;
/** Number of Imperial Officers in Wave 3 (Landing Pad). */
export const WAVE_3_OFFICER_COUNT = 1;
/** Number of Heavy Troopers guarding the Landing Pad (Wave 3). */
export const WAVE_3_HEAVY_TROOPER_COUNT = 2;

/** Credits awarded for smelting the Beskar ingot at The Armorer's Forge (`+1,500 Credits`). */
export const FORGE_REWARD_CREDITS = 1500;
/** Beskar rank increment per completed shootout (`beskarRank++`). */
export const BESKAR_RANK_INCREMENT = 1;

/** Chance a defeated enemy drops a pickup (40%). */
export const PICKUP_DROP_CHANCE = 0.4;
/** Health restored by a glowing green Bacta Stim (`+25 HP`). */
export const BACTA_STIM_HEAL = 25;
/** Jetpack fuel restored by a cyan Jetpack Fuel Cell (`+40 Fuel`). */
export const JETPACK_FUEL_CELL_AMOUNT = 40;
/** Horizontal/3D radius within which Mando auto-collects a pickup (meters). */
export const PICKUP_COLLECT_RADIUS_M = 1.6;

// ============================================================================
// TYPES
// ============================================================================

/** The shootout stages defined in Spec 42 §3 Phase 3. */
export type ShootoutStage =
  | 'CONTRACT_AVAILABLE'
  | 'WAVE_1_PLAZA'
  | 'WAVE_2_CANTINA'
  | 'WAVE_3_LANDING_PAD'
  | 'RETURN_TO_FORGE'
  | 'COMPLETED';

/** Pickup kinds dropped by defeated enemies (Spec 42 §3 Phase 3). */
export type PickupKind = 'bacta_stim' | 'jetpack_fuel_cell';

/** A glowing pickup resting in the world until Mando walks near it. */
export interface ShootoutPickup {
  id: number;
  kind: PickupKind;
  x: number;
  y: number;
  z: number;
  /** True once collected (removed from active world pickups). */
  collected: boolean;
}

/** A single spawn entry within a wave composition. */
export interface ShootoutSpawnEntry {
  archetype: EnemyArchetype;
  x: number;
  y: number;
  z?: number;
  isDeathTrooperEscort?: boolean;
}

/** Events emitted by quest transitions for HUD / audio feedback. */
export type QuestEvent =
  | {
      kind: 'wave_start';
      stage: 'WAVE_1_PLAZA' | 'WAVE_2_CANTINA' | 'WAVE_3_LANDING_PAD';
      count: number;
    }
  | { kind: 'enemy_defeated'; id: string; x: number; y: number; z: number }
  | { kind: 'pickup_dropped'; pickup: ShootoutPickup }
  | { kind: 'pickup_collected'; pickupId: number; pickupKind: PickupKind }
  | { kind: 'return_to_forge'; waypoint: { x: number; y: number } }
  | {
      kind: 'reward';
      credits: number;
      totalCredits: number;
      beskarRank: number;
      bountyHuntUnlocked: boolean;
    };

/** Minimal enemy roster interface the quest drives (satisfied by `NevarroEnemyManager`). */
export interface ShootoutSpawner {
  spawnEnemy(options: SpawnEnemyOptions): NevarroEnemyState;
  getEnemies(): readonly NevarroEnemyState[];
  clear?(): void;
}

/** Live multi-stage shootout quest state. */
export interface ShootoutQuestState {
  stage: ShootoutStage;
  contractAccepted: boolean;
  /** Enemy ids currently spawned for the active wave. */
  activeWaveEnemyIds: string[];
  /** Total enemies to defeat in each wave (for HUD counters). */
  wave1Total: number;
  wave2Total: number;
  wave3Total: number;
  /** Living enemies remaining in the current wave (HUD counter). */
  currentWaveRemaining: number;
  /** Total enemies defeated across the current run. */
  enemiesDefeatedCount: number;
  /** Elapsed shootout timer in seconds while waves are active. */
  elapsedRunSeconds: number;
  /** Best completed run time in seconds (null before first completion). */
  bestRunSeconds: number | null;
  /** Credits earned across runs (`+1,500` per Forge completion). */
  credits: number;
  /** Beskar ingot rank (`beskarRank++` on each Forge reward claim). */
  beskarRank: number;
  /** True once the replayable Bounty Hunt is unlocked. */
  bountyHuntUnlocked: boolean;
  /** Number of completed shootout runs. */
  completedRuns: number;
  /** Active pickups resting in the world. */
  pickups: ShootoutPickup[];
  nextPickupId: number;
  /** Previously-alive snapshot for defeat edge detection. */
  prevAlive: Map<string, boolean>;
  /** Deterministic RNG for drop rolls (tests inject a seeded source). */
  rng: () => number;
}

/** Options when creating a quest state. */
export interface ShootoutQuestOptions {
  credits?: number;
  beskarRank?: number;
  bountyHuntUnlocked?: boolean;
  rng?: () => number;
}

// ============================================================================
// WAVE COMPOSITIONS (Spec 42 §3 Phase 3)
// ============================================================================

/** Wave 1 (`WAVE_1_PLAZA`): 5 Stormtroopers in Central Plaza & Market Bazaar. */
export const WAVE_1_SPAWNS: readonly ShootoutSpawnEntry[] = [
  { archetype: 'stormtrooper', x: -4, y: 6 },
  { archetype: 'stormtrooper', x: 5, y: -7 },
  { archetype: 'stormtrooper', x: 8, y: 21 }, // near Market Stall 2
  { archetype: 'stormtrooper', x: 14, y: -18 }, // near Market Stall 1
  { archetype: 'stormtrooper', x: -6, y: -23 }, // near Market Stall 3
];

/** Wave 2 (`WAVE_2_CANTINA`): 4 Stormtroopers + 2 Jet-Troopers converging around The Cantina `(24, 18)`. */
export const WAVE_2_SPAWNS: readonly ShootoutSpawnEntry[] = [
  { archetype: 'stormtrooper', x: 12, y: 12 },
  { archetype: 'stormtrooper', x: 36, y: 14 },
  { archetype: 'stormtrooper', x: 19, y: 30 },
  { archetype: 'stormtrooper', x: 34, y: 27 },
  { archetype: 'jet_trooper', x: 11, y: 19 },
  { archetype: 'jet_trooper', x: 37, y: 17 },
];

/** Wave 3 (`WAVE_3_LANDING_PAD`): Imperial Officer + 2 Heavy Troopers at the Landing Pad `(58, -10)`. */
export const WAVE_3_SPAWNS: readonly ShootoutSpawnEntry[] = [
  { archetype: 'imperial_officer', x: 58, y: -10, z: 1.2 },
  { archetype: 'heavy_trooper', x: 52, y: -14, z: 1.2, isDeathTrooperEscort: true },
  { archetype: 'heavy_trooper', x: 64, y: -7, z: 1.2, isDeathTrooperEscort: true },
];

// ============================================================================
// STATE FACTORY & TRIGGER HELPERS
// ============================================================================

/** Create a fresh `ShootoutQuestState` (stage `CONTRACT_AVAILABLE`). */
export function createShootoutQuestState(
  options: ShootoutQuestOptions = {},
): ShootoutQuestState {
  return {
    stage: 'CONTRACT_AVAILABLE',
    contractAccepted: false,
    activeWaveEnemyIds: [],
    wave1Total: WAVE_1_STORMTROOPER_COUNT,
    wave2Total: WAVE_2_STORMTROOPER_COUNT + WAVE_2_JET_TROOPER_COUNT,
    wave3Total: WAVE_3_OFFICER_COUNT + WAVE_3_HEAVY_TROOPER_COUNT,
    currentWaveRemaining: 0,
    enemiesDefeatedCount: 0,
    elapsedRunSeconds: 0,
    bestRunSeconds: null,
    credits: options.credits ?? 0,
    beskarRank: options.beskarRank ?? 0,
    bountyHuntUnlocked: options.bountyHuntUnlocked ?? false,
    completedRuns: 0,
    pickups: [],
    nextPickupId: 1,
    prevAlive: new Map(),
    rng: options.rng ?? Math.random,
  };
}

/** True when `pos` is within the Guild Hall contract trigger zone `(-26, 16)`. */
export function isNearGuildHallTrigger(
  pos: { x: number; y: number },
  radius: number = GUILD_HALL_TRIGGER_RADIUS_M,
): boolean {
  return Math.hypot(pos.x - GUILD_HALL_WAYPOINT.x, pos.y - GUILD_HALL_WAYPOINT.y) <= radius;
}

/** True when `pos` is within The Armorer's Forge reward trigger zone `(-22, -24)`. */
export function isNearForgeTrigger(
  pos: { x: number; y: number },
  radius: number = FORGE_TRIGGER_RADIUS_M,
): boolean {
  return Math.hypot(pos.x - FORGE_WAYPOINT.x, pos.y - FORGE_WAYPOINT.y) <= radius;
}

// ============================================================================
// SPAWN HELPERS
// ============================================================================

function spawnWaveEntries(
  quest: ShootoutQuestState,
  spawner: ShootoutSpawner,
  entries: readonly ShootoutSpawnEntry[],
): NevarroEnemyState[] {
  const spawned: NevarroEnemyState[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const state = spawner.spawnEnemy({
      id: `shootout-${quest.stage}-${i + 1}`,
      archetype: entry.archetype,
      x: entry.x,
      y: entry.y,
      z: entry.z,
      isDeathTrooperEscort: entry.isDeathTrooperEscort,
    });
    spawned.push(state);
  }
  return spawned;
}

// ============================================================================
// CONTRACT ACCEPTANCE & WAVE RESET
// ============================================================================

/**
 * Accept the Guild contract (press `[E]` / Touch `[E]`, or walk into the
 * Guild Hall trigger). Spawns Wave 1 in the Central Plaza & Market Bazaar and
 * transitions `CONTRACT_AVAILABLE -> WAVE_1_PLAZA` (or restarts if `COMPLETED`
 * with `bountyHuntUnlocked`).
 */
export function acceptShootoutContract(
  quest: ShootoutQuestState,
  spawner: ShootoutSpawner,
): QuestEvent[] {
  if (
    quest.stage !== 'CONTRACT_AVAILABLE' &&
    !(quest.stage === 'COMPLETED' && quest.bountyHuntUnlocked)
  ) {
    return [];
  }

  quest.contractAccepted = true;
  quest.stage = 'WAVE_1_PLAZA';
  quest.elapsedRunSeconds = 0;
  quest.prevAlive.clear();

  const spawned = spawnWaveEntries(quest, spawner, WAVE_1_SPAWNS);
  quest.activeWaveEnemyIds = spawned.map((s) => s.id);
  quest.wave1Total = spawned.length;
  quest.currentWaveRemaining = spawned.length;
  for (const id of quest.activeWaveEnemyIds) {
    quest.prevAlive.set(id, true);
  }

  return [{ kind: 'wave_start', stage: 'WAVE_1_PLAZA', count: spawned.length }];
}

/**
 * Reset the currently active wave after a kid-friendly Mando respawn
 * (Spec 42 §3 Phase 1: respawn back at Guild Hall / Plaza with wave reset).
 */
export function resetActiveShootoutWave(
  quest: ShootoutQuestState,
  spawner: ShootoutSpawner,
): QuestEvent[] {
  if (
    quest.stage !== 'WAVE_1_PLAZA' &&
    quest.stage !== 'WAVE_2_CANTINA' &&
    quest.stage !== 'WAVE_3_LANDING_PAD'
  ) {
    return [];
  }

  // Mark previous active wave units defeated/inactive before respawning fresh squad
  const roster = spawner.getEnemies();
  for (let i = 0; i < roster.length; i++) {
    const e = roster[i];
    if (e && quest.activeWaveEnemyIds.indexOf(e.id) >= 0) {
      e.alive = false;
      e.health = 0;
      e.aiState = 'defeated';
    }
  }

  const entries =
    quest.stage === 'WAVE_1_PLAZA'
      ? WAVE_1_SPAWNS
      : quest.stage === 'WAVE_2_CANTINA'
        ? WAVE_2_SPAWNS
        : WAVE_3_SPAWNS;

  const spawned: NevarroEnemyState[] = [];
  const resetTag = Date.now() % 100000;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const state = spawner.spawnEnemy({
      id: `shootout-${quest.stage}-r${resetTag}-${i + 1}`,
      archetype: entry.archetype,
      x: entry.x,
      y: entry.y,
      z: entry.z,
      isDeathTrooperEscort: entry.isDeathTrooperEscort,
    });
    spawned.push(state);
  }

  quest.activeWaveEnemyIds = spawned.map((s) => s.id);
  quest.currentWaveRemaining = spawned.length;
  quest.prevAlive.clear();
  for (const id of quest.activeWaveEnemyIds) {
    quest.prevAlive.set(id, true);
  }

  return [{ kind: 'wave_start', stage: quest.stage, count: spawned.length }];
}

// ============================================================================
// WAVE PROGRESSION & DROPS
// ============================================================================

/**
 * Roll a pickup drop for a defeated enemy:
 * 40% chance (`PICKUP_DROP_CHANCE = 0.4`) to drop a glowing green
 * **Bacta Stim** (`+25 HP`) or cyan **Jetpack Fuel Cell** (`+40 Fuel`).
 */
export function maybeDropPickup(
  quest: ShootoutQuestState,
  at: { x: number; y: number; z: number },
): ShootoutPickup | null {
  if (quest.rng() >= PICKUP_DROP_CHANCE) return null;
  const kind: PickupKind = quest.rng() < 0.5 ? 'bacta_stim' : 'jetpack_fuel_cell';
  const pickup: ShootoutPickup = {
    id: quest.nextPickupId++,
    kind,
    x: at.x,
    y: at.y,
    z: at.z + 0.6,
    collected: false,
  };
  quest.pickups.push(pickup);
  return pickup;
}

/**
 * Advance the active wave: detects newly-defeated enemies (emitting `enemy_defeated`
 * events and rolling 40% pickups), and transitions to the next stage once every
 * enemy in the current wave is defeated:
 *   `WAVE_1_PLAZA` -> `WAVE_2_CANTINA` -> `WAVE_3_LANDING_PAD` -> `RETURN_TO_FORGE`.
 */
export function stepShootoutQuest(
  quest: ShootoutQuestState,
  spawner: ShootoutSpawner,
  dt: number = 0,
): QuestEvent[] {
  const events: QuestEvent[] = [];
  if (quest.stage === 'CONTRACT_AVAILABLE' || quest.stage === 'COMPLETED') {
    return events;
  }

  if (
    dt > 0 &&
    Number.isFinite(dt) &&
    (quest.stage === 'WAVE_1_PLAZA' ||
      quest.stage === 'WAVE_2_CANTINA' ||
      quest.stage === 'WAVE_3_LANDING_PAD')
  ) {
    quest.elapsedRunSeconds += dt;
  }

  if (quest.stage === 'RETURN_TO_FORGE') {
    return events;
  }

  // Build current liveness of active-wave enemies.
  const aliveNow = new Map<string, boolean>();
  const posById = new Map<string, { x: number; y: number; z: number }>();
  const roster = spawner.getEnemies();
  for (let i = 0; i < roster.length; i++) {
    const e = roster[i];
    if (!e) continue;
    if (quest.activeWaveEnemyIds.indexOf(e.id) >= 0) {
      aliveNow.set(e.id, e.alive && e.health > 0);
      posById.set(e.id, { x: e.x, y: e.y, z: e.z });
    }
  }

  // Detect newly defeated enemies -> emit defeat + roll drops.
  let remainingCount = 0;
  for (let i = 0; i < quest.activeWaveEnemyIds.length; i++) {
    const id = quest.activeWaveEnemyIds[i];
    if (!id) continue;
    const wasAlive = quest.prevAlive.get(id) ?? true;
    const isAlive = aliveNow.get(id) ?? false;
    if (isAlive) {
      remainingCount++;
    }
    if (wasAlive && !isAlive) {
      const pos = posById.get(id) ?? { x: 0, y: 0, z: 0 };
      quest.enemiesDefeatedCount++;
      events.push({ kind: 'enemy_defeated', id, ...pos });
      const pickup = maybeDropPickup(quest, pos);
      if (pickup) events.push({ kind: 'pickup_dropped', pickup });
    }
    quest.prevAlive.set(id, isAlive);
  }

  quest.currentWaveRemaining = remainingCount;

  // Wave completion check: all active enemies dead.
  if (remainingCount > 0 || quest.activeWaveEnemyIds.length === 0) {
    return events;
  }

  // Advance to the next wave / stage.
  quest.activeWaveEnemyIds = [];

  if (quest.stage === 'WAVE_1_PLAZA') {
    quest.stage = 'WAVE_2_CANTINA';
    const spawned = spawnWaveEntries(quest, spawner, WAVE_2_SPAWNS);
    quest.activeWaveEnemyIds = spawned.map((s) => s.id);
    quest.wave2Total = spawned.length;
    quest.currentWaveRemaining = spawned.length;
    for (const id of quest.activeWaveEnemyIds) {
      quest.prevAlive.set(id, true);
    }
    events.push({ kind: 'wave_start', stage: 'WAVE_2_CANTINA', count: spawned.length });
  } else if (quest.stage === 'WAVE_2_CANTINA') {
    quest.stage = 'WAVE_3_LANDING_PAD';
    const spawned = spawnWaveEntries(quest, spawner, WAVE_3_SPAWNS);
    quest.activeWaveEnemyIds = spawned.map((s) => s.id);
    quest.wave3Total = spawned.length;
    quest.currentWaveRemaining = spawned.length;
    for (const id of quest.activeWaveEnemyIds) {
      quest.prevAlive.set(id, true);
    }
    events.push({ kind: 'wave_start', stage: 'WAVE_3_LANDING_PAD', count: spawned.length });
  } else if (quest.stage === 'WAVE_3_LANDING_PAD') {
    quest.stage = 'RETURN_TO_FORGE';
    quest.currentWaveRemaining = 0;
    events.push({ kind: 'return_to_forge', waypoint: { ...FORGE_WAYPOINT } });
  }

  return events;
}

// ============================================================================
// PICKUP COLLECTION
// ============================================================================

/** Result of collecting a nearby pickup this frame. */
export interface PickupCollectionResult {
  pickupId: number;
  kind: PickupKind;
  restoredAmount: number;
}

/**
 * Collect any uncollected pickups within `PICKUP_COLLECT_RADIUS_M` of Mando.
 * - Glowing green **Bacta Stim** restores `+25 HP` (clamped to `MANDO_MAX_HEALTH = 100`).
 * - Cyan **Jetpack Fuel Cell** restores `+40 Fuel` (clamped to `JETPACK_FUEL_MAX = 100`).
 */
export function collectNearbyPickups(
  quest: ShootoutQuestState,
  playerPos: { x: number; y: number; z: number },
  mandoCombat?: MandoCombatState,
  mandoPhysics?: { jetpackFuel: number },
): PickupCollectionResult[] {
  const collected: PickupCollectionResult[] = [];
  for (let i = 0; i < quest.pickups.length; i++) {
    const pickup = quest.pickups[i];
    if (!pickup || pickup.collected) continue;
    const dist = Math.hypot(
      pickup.x - playerPos.x,
      pickup.y - playerPos.y,
      pickup.z - (playerPos.z + 0.6),
    );
    const horizDist = Math.hypot(pickup.x - playerPos.x, pickup.y - playerPos.y);
    if (dist > PICKUP_COLLECT_RADIUS_M && horizDist > PICKUP_COLLECT_RADIUS_M) {
      continue;
    }

    pickup.collected = true;
    let restoredAmount = 0;
    if (pickup.kind === 'bacta_stim') {
      restoredAmount = BACTA_STIM_HEAL;
      if (mandoCombat) {
        const before = mandoCombat.health;
        mandoCombat.health = Math.min(MANDO_MAX_HEALTH, mandoCombat.health + BACTA_STIM_HEAL);
        restoredAmount = mandoCombat.health - before;
      }
    } else {
      restoredAmount = JETPACK_FUEL_CELL_AMOUNT;
      if (mandoPhysics) {
        const before = mandoPhysics.jetpackFuel;
        mandoPhysics.jetpackFuel = Math.min(
          JETPACK_FUEL_MAX,
          mandoPhysics.jetpackFuel + JETPACK_FUEL_CELL_AMOUNT,
        );
        restoredAmount = mandoPhysics.jetpackFuel - before;
      }
    }
    collected.push({
      pickupId: pickup.id,
      kind: pickup.kind,
      restoredAmount,
    });
  }
  return collected;
}

// ============================================================================
// FORGE REWARD & REPLAYABLE BOUNTY HUNT
// ============================================================================

/**
 * Claim the Beskar reward at The Armorer's Forge `(-22, -24)`:
 * `+1,500 Credits`, `beskarRank++`, and unlocks the replayable Bounty Hunt.
 */
export function claimForgeReward(quest: ShootoutQuestState): QuestEvent[] {
  if (quest.stage !== 'RETURN_TO_FORGE') return [];

  quest.credits += FORGE_REWARD_CREDITS;
  quest.beskarRank += BESKAR_RANK_INCREMENT;
  quest.bountyHuntUnlocked = true;
  quest.completedRuns += 1;
  if (
    quest.bestRunSeconds === null ||
    (quest.elapsedRunSeconds > 0 && quest.elapsedRunSeconds < quest.bestRunSeconds)
  ) {
    quest.bestRunSeconds = quest.elapsedRunSeconds;
  }

  quest.stage = 'COMPLETED';
  quest.activeWaveEnemyIds = [];
  quest.currentWaveRemaining = 0;

  return [
    {
      kind: 'reward',
      credits: FORGE_REWARD_CREDITS,
      totalCredits: quest.credits,
      beskarRank: quest.beskarRank,
      bountyHuntUnlocked: quest.bountyHuntUnlocked,
    },
  ];
}

/**
 * Reset a completed quest back to `CONTRACT_AVAILABLE` (preserving credits,
 * `beskarRank`, and `bountyHuntUnlocked`) so the player can replay the
 * Bounty Hunt whenever they return to the Guild Hall.
 */
export function prepareReplayableBountyHunt(quest: ShootoutQuestState): void {
  if (!quest.bountyHuntUnlocked) return;
  quest.stage = 'CONTRACT_AVAILABLE';
  quest.contractAccepted = false;
  quest.activeWaveEnemyIds = [];
  quest.currentWaveRemaining = 0;
  quest.prevAlive.clear();
}

// ============================================================================
// OBJECTIVE / WAYPOINT HELPERS
// ============================================================================

/** Current objective description + waypoint for HUD tracking. */
export function getShootoutObjective(
  quest: ShootoutQuestState,
): {
  stage: ShootoutStage;
  title: string;
  waypoint: { x: number; y: number };
  remainingEnemies: number;
  totalEnemies: number;
} {
  switch (quest.stage) {
    case 'CONTRACT_AVAILABLE':
      return {
        stage: quest.stage,
        title: "Bounty Hunters' Guild — Press [E] or enter Guild Hall (-26, 16) to start Shootout",
        waypoint: { ...GUILD_HALL_WAYPOINT },
        remainingEnemies: 0,
        totalEnemies: 0,
      };
    case 'WAVE_1_PLAZA':
      return {
        stage: quest.stage,
        title: `Wave 1: Defeat Stormtroopers in Central Plaza & Market Bazaar (${quest.currentWaveRemaining}/${quest.wave1Total})`,
        waypoint: { ...PLAZA_WAYPOINT },
        remainingEnemies: quest.currentWaveRemaining,
        totalEnemies: quest.wave1Total,
      };
    case 'WAVE_2_CANTINA':
      return {
        stage: quest.stage,
        title: `Wave 2: Defeat Cantina Siege Troopers & Jet-Troopers (${quest.currentWaveRemaining}/${quest.wave2Total})`,
        waypoint: { ...CANTINA_WAYPOINT },
        remainingEnemies: quest.currentWaveRemaining,
        totalEnemies: quest.wave2Total,
      };
    case 'WAVE_3_LANDING_PAD':
      return {
        stage: quest.stage,
        title: `Wave 3: Defeat Imperial Officer & Heavy Troopers at Landing Pad (${quest.currentWaveRemaining}/${quest.wave3Total})`,
        waypoint: { ...LANDING_PAD_WAYPOINT },
        remainingEnemies: quest.currentWaveRemaining,
        totalEnemies: quest.wave3Total,
      };
    case 'RETURN_TO_FORGE':
      return {
        stage: quest.stage,
        title: "Return to The Armorer's Forge (-22, -24) to smelt Beskar reward",
        waypoint: { ...FORGE_WAYPOINT },
        remainingEnemies: 0,
        totalEnemies: 0,
      };
    case 'COMPLETED':
      return {
        stage: quest.stage,
        title: "Beskar Smelted! Return to Guild Hall (-26, 16) for replayable Bounty Hunt",
        waypoint: { ...GUILD_HALL_WAYPOINT },
        remainingEnemies: 0,
        totalEnemies: 0,
      };
  }
}

// ============================================================================
// PROCEDURAL BABYLON.JS PICKUP MESHES (NullEngine-Safe)
// ============================================================================

/**
 * Procedural glowing pickup mesh for a **Bacta Stim** (glowing emerald green
 * capsule/cylinder) or **Jetpack Fuel Cell** (glowing cyan energy canister).
 * 100% NullEngine-safe.
 */
export class ShootoutPickupMesh {
  public readonly pickupId: number;
  public readonly kind: PickupKind;
  public readonly root: TransformNode;
  public readonly body: AbstractMesh;
  public readonly ring: AbstractMesh;
  private readonly _mat: StandardMaterial;
  private _phase = 0;

  constructor(scene: Scene, pickup: ShootoutPickup) {
    this.pickupId = pickup.id;
    this.kind = pickup.kind;
    this.root = new TransformNode(`PickupRoot_${pickup.id}`, scene);
    this.root.position.set(pickup.x, pickup.z, pickup.y);

    const mat = new StandardMaterial(`PickupMat_${pickup.id}`, scene);
    if (pickup.kind === 'bacta_stim') {
      // Glowing green Bacta Stim (+25 HP)
      mat.diffuseColor = new Color3(0.15, 0.95, 0.45);
      mat.emissiveColor = new Color3(0.1, 0.85, 0.35);
    } else {
      // Glowing cyan Jetpack Fuel Cell (+40 Fuel)
      mat.diffuseColor = new Color3(0.15, 0.88, 1.0);
      mat.emissiveColor = new Color3(0.1, 0.78, 0.95);
    }
    this._mat = mat;

    const body = MeshBuilder.CreateCylinder(
      `PickupBody_${pickup.id}`,
      { diameter: 0.28, height: 0.52, tessellation: 12 },
      scene,
    );
    body.parent = this.root;
    body.material = mat;
    this.body = body;

    const ring = MeshBuilder.CreateTorus(
      `PickupRing_${pickup.id}`,
      { diameter: 0.56, thickness: 0.06, tessellation: 16 },
      scene,
    );
    ring.parent = this.root;
    ring.material = mat;
    this.ring = ring;
  }

  public update(dt: number, pickup: ShootoutPickup): void {
    this._phase = (this._phase + dt * 3.2) % (Math.PI * 2);
    const bob = Math.sin(this._phase) * 0.12;
    this.root.position.set(pickup.x, pickup.z + bob, pickup.y);
    this.root.rotation.y = this._phase;
  }

  public dispose(): void {
    this.root.dispose();
    this._mat.dispose();
  }
}

// ============================================================================
// HIGH-LEVEL QUEST COORDINATOR CLASS (`NevarroShootoutQuest`)
// ============================================================================

/**
 * Stateful coordinator for the Multi-Stage Nevarro Town Shootout Quest.
 * Manages stage transitions, wave spawning via `ShootoutSpawner` (`NevarroEnemyManager`),
 * Guild Hall & Armorer's Forge proximity/interact triggers, and glowing Bacta / Fuel
 * pickup meshes under Babylon `NullEngine` or WebGL.
 */
export class NevarroShootoutQuest {
  public readonly state: ShootoutQuestState;
  private readonly _spawner: ShootoutSpawner;
  private readonly _scene: Scene | null;
  private readonly _pickupMeshes: Map<number, ShootoutPickupMesh> = new Map();

  constructor(
    spawner: ShootoutSpawner,
    options: ShootoutQuestOptions & { scene?: Scene | null } = {},
  ) {
    this._spawner = spawner;
    this._scene = options.scene ?? null;
    this.state = createShootoutQuestState(options);
  }

  /**
   * Handle an explicit `[E]` / Touch `[E]` interaction press or walk-in trigger.
   * - At Guild Hall `(-26, 16)`: starts the shootout (`CONTRACT_AVAILABLE -> WAVE_1_PLAZA`),
   *   or restarts the replayable Bounty Hunt if `COMPLETED`.
   * - At The Armorer's Forge `(-22, -24)`: smelts the Beskar reward when in `RETURN_TO_FORGE`.
   */
  public tryInteract(playerPos: { x: number; y: number; z?: number }): QuestEvent[] {
    if (
      (this.state.stage === 'CONTRACT_AVAILABLE' ||
        (this.state.stage === 'COMPLETED' && this.state.bountyHuntUnlocked)) &&
      isNearGuildHallTrigger(playerPos)
    ) {
      return acceptShootoutContract(this.state, this._spawner);
    }

    if (this.state.stage === 'RETURN_TO_FORGE' && isNearForgeTrigger(playerPos)) {
      return claimForgeReward(this.state);
    }

    return [];
  }

  /**
   * Advance the quest by `dt` seconds:
   * - Checks walk-in triggers at Guild Hall (`CONTRACT_AVAILABLE`) and Armorer's Forge (`RETURN_TO_FORGE`).
   * - Checks wave enemy defeats, spawns 40% Bacta Stim / Jetpack Fuel Cell drops, and advances waves.
   * - Auto-collects nearby pickups within `PICKUP_COLLECT_RADIUS_M` and syncs Babylon pickup meshes.
   */
  public update(
    dt: number,
    playerPos: { x: number; y: number; z: number },
    mandoCombat?: MandoCombatState,
    mandoPhysics?: { jetpackFuel: number },
    options: { interactPressed?: boolean; walkInTriggers?: boolean } = {},
  ): QuestEvent[] {
    const events: QuestEvent[] = [];
    const allowWalkIn = options.walkInTriggers ?? true;

    // 1. Check Guild Hall start trigger (either [E] press or walk-in trigger)
    if (
      this.state.stage === 'CONTRACT_AVAILABLE' &&
      (options.interactPressed || allowWalkIn) &&
      isNearGuildHallTrigger(playerPos)
    ) {
      events.push(...acceptShootoutContract(this.state, this._spawner));
    } else if (
      this.state.stage === 'COMPLETED' &&
      this.state.bountyHuntUnlocked &&
      options.interactPressed &&
      isNearGuildHallTrigger(playerPos)
    ) {
      events.push(...acceptShootoutContract(this.state, this._spawner));
    }

    // 2. Step wave state machine & drops
    const stepEvents = stepShootoutQuest(this.state, this._spawner, dt);
    for (let i = 0; i < stepEvents.length; i++) {
      const ev = stepEvents[i];
      if (!ev) continue;
      events.push(ev);
      if (ev.kind === 'pickup_dropped' && this._scene) {
        const mesh = new ShootoutPickupMesh(this._scene, ev.pickup);
        this._pickupMeshes.set(ev.pickup.id, mesh);
      }
    }

    // 3. Check Armorer's Forge reward claim (either [E] press or walk-in trigger)
    if (
      this.state.stage === 'RETURN_TO_FORGE' &&
      (options.interactPressed || allowWalkIn) &&
      isNearForgeTrigger(playerPos)
    ) {
      events.push(...claimForgeReward(this.state));
    }

    // 4. Collect nearby pickups & animate active pickup meshes
    const collected = collectNearbyPickups(
      this.state,
      playerPos,
      mandoCombat,
      mandoPhysics,
    );
    for (let i = 0; i < collected.length; i++) {
      const c = collected[i];
      if (!c) continue;
      events.push({
        kind: 'pickup_collected',
        pickupId: c.pickupId,
        pickupKind: c.kind,
      });
      const mesh = this._pickupMeshes.get(c.pickupId);
      if (mesh) {
        mesh.dispose();
        this._pickupMeshes.delete(c.pickupId);
      }
    }

    for (let i = 0; i < this.state.pickups.length; i++) {
      const p = this.state.pickups[i];
      if (!p || p.collected) continue;
      const mesh = this._pickupMeshes.get(p.id);
      if (mesh) {
        mesh.update(dt, p);
      }
    }

    return events;
  }

  /** Get current HUD objective summary and waypoint coordinates. */
  public getObjective(): ReturnType<typeof getShootoutObjective> {
    return getShootoutObjective(this.state);
  }

  /** Reset the current wave (invoked when Mando respawns at Guild Hall/Plaza). */
  public resetCurrentWave(): QuestEvent[] {
    return resetActiveShootoutWave(this.state, this._spawner);
  }

  /** Dispose all procedural pickup meshes. */
  public dispose(): void {
    for (const mesh of this._pickupMeshes.values()) {
      mesh.dispose();
    }
    this._pickupMeshes.clear();
  }
}

// ============================================================================
// TEST HELPERS
// ============================================================================

/** Verify all Phase 3 quest constants match Spec 42 §3. */
export function verifyShootoutQuestConstants(): boolean {
  return (
    GUILD_HALL_WAYPOINT.x === -26 &&
    GUILD_HALL_WAYPOINT.y === 16 &&
    CANTINA_WAYPOINT.x === 24 &&
    CANTINA_WAYPOINT.y === 18 &&
    LANDING_PAD_WAYPOINT.x === 58 &&
    LANDING_PAD_WAYPOINT.y === -10 &&
    FORGE_WAYPOINT.x === -22 &&
    FORGE_WAYPOINT.y === -24 &&
    WAVE_1_STORMTROOPER_COUNT === 5 &&
    WAVE_2_STORMTROOPER_COUNT === 4 &&
    WAVE_2_JET_TROOPER_COUNT === 2 &&
    WAVE_3_OFFICER_COUNT === 1 &&
    WAVE_3_HEAVY_TROOPER_COUNT === 2 &&
    FORGE_REWARD_CREDITS === 1500 &&
    BESKAR_RANK_INCREMENT === 1 &&
    near(PICKUP_DROP_CHANCE, 0.4) &&
    BACTA_STIM_HEAL === 25 &&
    JETPACK_FUEL_CELL_AMOUNT === 40
  );
}

function near(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

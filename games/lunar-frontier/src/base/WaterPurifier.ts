/**
 * Lunar Frontier — Spec 39 Phase 2: Water Refining & Closed-Loop Electrolysis
 * (`WaterPurifier.ts`).
 *
 * Pure, dependency-free water-purification and electrolysis state machine for
 * the home base (Spec 39 §2.2 & §3 Phase 2):
 *
 *  - **Raw ice & cryo-cell intake hopper** — accepts mined permafrost ice
 *    chunks (1.0 kg → 0.75 L water) and stolen X-Corp Cryo-Water Cells from
 *    the train heist (10.0 kg canister → 9.8 L water; 0.98 L/kg).
 *  - **Thermal sublimation & distillation coils** — melts hopper feedstock
 *    under vacuum and passes vapor through multi-stage catalytic micro-filters
 *    into the output potable water reservoir (0 … 1,000 L).
 *  - **Closed-loop electrolysis splitter** — splits 1.0 L of purified water
 *    into 0.88 kg Liquid Oxygen (`LOX_CYLINDER`) + 0.12 kg Hydrogen fuel,
 *    maintaining pressurized O₂ reserves for endless suit refills and export
 *    canister bottling.
 *  - **Suit PLSS refill interaction trigger** — standing near the water/oxygen
 *    gantry refills the astronaut's suit oxygen reserves to 100 % capacity
 *    instantly.
 *  - **Train-heist canister unload bridge** — unloads stolen
 *    `WATER_CRYO_CELL` canisters from a buggy cargo hopper, heist loot
 *    payload, or direct canister count straight into the purification hopper.
 *
 * This module never imports Babylon.js, Web Audio, DOM globals or the
 * `sqlite3` driver — it runs 100 % headless under `NullEngine` harnesses and
 * inside both client and server bundles.
 */

import type { SqliteLike, Vec3 } from './BasePowerGrid.ts';

// ---------------------------------------------------------------------------
// Physical & conversion constants (Spec 39 §2.2 & §3 Phase 2)
// ---------------------------------------------------------------------------

/** Permafrost ice distillation conversion ratio: 1.0 kg ice → 0.75 L water. */
export const ICE_TO_WATER_L_PER_KG = 0.75;

/** Unit mass of one stolen X-Corp Cryo-Water Cell canister (kg, Spec 36/39 §2.2). */
export const CRYO_WATER_CELL_MASS_KG = 10.0;

/** Purified water yielded by one 10.0 kg stolen Cryo-Water Cell (L, Spec 39 §2.2). */
export const CRYO_WATER_CELL_YIELD_L = 9.8;

/** Specific water yield per kg of cryo-cell feedstock (9.8 L / 10.0 kg = 0.98 L/kg). */
export const CRYO_CELL_TO_WATER_L_PER_KG =
  CRYO_WATER_CELL_YIELD_L / CRYO_WATER_CELL_MASS_KG;

/** Maximum potable water output reservoir capacity (L, Spec 39 §3 Phase 2: 0…1,000 L). */
export const WATER_RESERVOIR_CAPACITY_L = 1000.0;

/** Maximum raw feedstock mass the intake hopper can hold (kg). */
export const WATER_HOPPER_CAPACITY_KG = 2000.0;

/** Default distillation coil processing throughput at 100 % coil efficiency (kg/s of feedstock). */
export const DISTILLATION_MELT_RATE_KG_S = 2.0;

/** Electrical power draw of the thermal sublimation & distillation coils while refining (kW). */
export const DISTILLATION_COIL_POWER_KW = 4.5;

/** Electrical power draw of the electrolysis splitter while active (kW). */
export const ELECTROLYSIS_SPLITTER_POWER_KW = 3.5;

/** Liquid Oxygen mass produced per 1.0 L of electrolyzed water (kg/L, Spec 39 §2.2). */
export const ELECTROLYSIS_LOX_KG_PER_L = 0.88;

/** Hydrogen fuel mass produced per 1.0 L of electrolyzed water (kg/L, Spec 39 §2.2). */
export const ELECTROLYSIS_H2_KG_PER_L = 0.12;

/** Continuous electrolysis processing rate when active (L/s of purified water). */
export const ELECTROLYSIS_SPLIT_RATE_L_S = 0.5;

/** Mass of Liquid Oxygen bottled into one exportable `LOX_CYLINDER` (kg, Spec 36 §3.1). */
export const LOX_CYLINDER_CAPACITY_KG = 8.0;

/** Default suit oxygen capacity in suit life-support units (`SUIT_MAX_OXYGEN`). */
export const DEFAULT_SUIT_OXYGEN_CAPACITY = 100.0;

/**
 * Liquid Oxygen (kg) drawn from the gantry buffer per 100 suit oxygen units
 * refilled. If the LOX buffer is low, the gantry auto-electrolyzes reservoir
 * water or dispenses from its integral emergency PLSS manifold so standing near
 * the gantry always tops the suit up instantly (Spec 39 §2.2: "providing
 * endless suit oxygen refills").
 */
export const PLSS_REFILL_LOX_KG_PER_FULL_SUIT = 0.88;

/** World-frame anchor of the Touchdown Alpha Water & Oxygen Gantry (m, z↑). */
export const WATER_PURIFIER_GANTRY_ANCHOR: Readonly<Vec3> = {
  x: -16.0,
  y: 12.0,
  z: 0.0,
} as const;

/** Proximity trigger radius (m) around the water/oxygen gantry for instant PLSS refill. */
export const PLSS_REFILL_RADIUS_M = 6.0;

/** Proximity radius (m) around the water purifier hopper for unloading stolen train canisters. */
export const CANISTER_UNLOAD_RADIUS_M = 12.0;

// ---------------------------------------------------------------------------
// Pure conversion & geometry helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Pure conversion law (Spec 39 §2.2): raw permafrost ice mass (kg) → purified
 * water volume (L) at 1.0 kg → 0.75 L.
 */
export function permafrostIceToWaterLiters(iceMassKg: number): number {
  if (!Number.isFinite(iceMassKg) || iceMassKg <= 0) return 0;
  return iceMassKg * ICE_TO_WATER_L_PER_KG;
}

/**
 * Pure conversion law (Spec 39 §2.2): stolen X-Corp Cryo-Water Cell mass (kg)
 * → purified water volume (L) at 10.0 kg → 9.8 L (0.98 L/kg).
 */
export function cryoCellMassToWaterLiters(cryoMassKg: number): number {
  if (!Number.isFinite(cryoMassKg) || cryoMassKg <= 0) return 0;
  return cryoMassKg * CRYO_CELL_TO_WATER_L_PER_KG;
}

/**
 * Pure conversion law (Spec 39 §2.2): whole stolen X-Corp Cryo-Water Cell
 * canisters → purified water volume (L) at 9.8 L per 10.0 kg canister.
 */
export function cryoWaterCellsToWaterLiters(canisterCount: number): number {
  if (!Number.isFinite(canisterCount) || canisterCount <= 0) return 0;
  return canisterCount * CRYO_WATER_CELL_YIELD_L;
}

/** Result of splitting a volume of purified water via electrolysis (Spec 39 §2.2). */
export interface ElectrolysisYield {
  /** Purified water split (L). */
  waterConsumedL: number;
  /** Liquid Oxygen produced (kg): 0.88 kg per L. */
  loxProducedKg: number;
  /** Hydrogen fuel produced (kg): 0.12 kg per L. */
  hydrogenProducedKg: number;
}

/**
 * Pure stoichiometric electrolysis law (Spec 39 §2.2):
 *   1.0 L H₂O → 0.88 kg LOX + 0.12 kg H₂.
 */
export function computeElectrolysisYield(waterLiters: number): ElectrolysisYield {
  if (!Number.isFinite(waterLiters) || waterLiters <= 0) {
    return { waterConsumedL: 0, loxProducedKg: 0, hydrogenProducedKg: 0 };
  }
  return {
    waterConsumedL: waterLiters,
    loxProducedKg: waterLiters * ELECTROLYSIS_LOX_KG_PER_L,
    hydrogenProducedKg: waterLiters * ELECTROLYSIS_H2_KG_PER_L,
  };
}

/**
 * Planar (x, y) distance from a position to the water/oxygen gantry anchor (m).
 * Returns `Infinity` for non-finite inputs.
 */
export function distanceToWaterGantryM(
  position: { x: number; y: number; z?: number },
  gantryAnchor: { x: number; y: number; z?: number } = WATER_PURIFIER_GANTRY_ANCHOR,
): number {
  if (
    typeof position !== 'object' ||
    position === null ||
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    typeof gantryAnchor !== 'object' ||
    gantryAnchor === null ||
    !Number.isFinite(gantryAnchor.x) ||
    !Number.isFinite(gantryAnchor.y)
  ) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.hypot(position.x - gantryAnchor.x, position.y - gantryAnchor.y);
}

/**
 * True when `position` is within the suit PLSS refill trigger radius of the
 * water/oxygen gantry (Spec 39 §3 Phase 2).
 */
export function isWithinPlssRefillGantry(
  position: { x: number; y: number; z?: number },
  gantryAnchor: { x: number; y: number; z?: number } = WATER_PURIFIER_GANTRY_ANCHOR,
  radiusM: number = PLSS_REFILL_RADIUS_M,
): boolean {
  const safeRadius = Number.isFinite(radiusM) && radiusM > 0 ? radiusM : PLSS_REFILL_RADIUS_M;
  return distanceToWaterGantryM(position, gantryAnchor) <= safeRadius;
}

// ---------------------------------------------------------------------------
// State & telemetry interfaces
// ---------------------------------------------------------------------------

/** Mutable per-player water purifier & electrolysis state (Spec 39 §3 Phase 2). */
export interface WaterPurifierState {
  /** Raw permafrost ice mass queued in the intake hopper (kg, ≥ 0). */
  hopperIceKg: number;
  /** Stolen X-Corp Cryo-Water Cell feedstock mass queued in the hopper (kg, ≥ 0). */
  hopperCryoWaterKg: number;
  /** Cumulative stolen water canisters unloaded into the hopper. */
  unloadedCanisterCount: number;
  /** Distillation coil efficiency / throttle factor ∈ [0, 1]. */
  distillationCoilEfficiency: number;
  /** Output potable water reservoir level (L, 0 … 1,000 L). */
  waterReservoirL: number;
  /** Output water reservoir capacity ceiling (L, default 1,000 L). */
  waterReservoirCapacityL: number;
  /** Pressurized Liquid Oxygen reserve in the electrolysis manifold (kg, ≥ 0). */
  loxReserveKg: number;
  /** Pressurized Hydrogen fuel reserve from electrolysis (kg, ≥ 0). */
  hydrogenReserveKg: number;
  /** Full 8.0 kg `LOX_CYLINDER` canisters bottled and ready for export (integer ≥ 0). */
  loxCylindersBottled: number;
  /** Whether continuous background electrolysis is enabled. */
  electrolysisEnabled: boolean;
  /** Cumulative suit PLSS oxygen refills dispensed at the gantry. */
  plssRefillCount: number;
}

/** Fresh Touchdown Alpha water-purifier state. */
export function defaultWaterPurifierState(): WaterPurifierState {
  return {
    hopperIceKg: 0,
    hopperCryoWaterKg: 0,
    unloadedCanisterCount: 0,
    distillationCoilEfficiency: 1.0,
    waterReservoirL: 0,
    waterReservoirCapacityL: WATER_RESERVOIR_CAPACITY_L,
    loxReserveKg: 0,
    hydrogenReserveKg: 0,
    loxCylindersBottled: 0,
    electrolysisEnabled: true,
    plssRefillCount: 0,
  };
}

/** Runtime shape check for deserialized / row-loaded state (never throws). */
export function validateWaterPurifierShape(state: unknown): state is WaterPurifierState {
  if (typeof state !== 'object' || state === null) return false;
  const s = state as Partial<WaterPurifierState>;
  return (
    typeof s.hopperIceKg === 'number' &&
    Number.isFinite(s.hopperIceKg) &&
    s.hopperIceKg >= 0 &&
    typeof s.hopperCryoWaterKg === 'number' &&
    Number.isFinite(s.hopperCryoWaterKg) &&
    s.hopperCryoWaterKg >= 0 &&
    typeof s.unloadedCanisterCount === 'number' &&
    Number.isInteger(s.unloadedCanisterCount) &&
    s.unloadedCanisterCount >= 0 &&
    typeof s.distillationCoilEfficiency === 'number' &&
    Number.isFinite(s.distillationCoilEfficiency) &&
    s.distillationCoilEfficiency >= 0 &&
    s.distillationCoilEfficiency <= 1 &&
    typeof s.waterReservoirL === 'number' &&
    Number.isFinite(s.waterReservoirL) &&
    s.waterReservoirL >= 0 &&
    typeof s.waterReservoirCapacityL === 'number' &&
    Number.isFinite(s.waterReservoirCapacityL) &&
    s.waterReservoirCapacityL > 0 &&
    typeof s.loxReserveKg === 'number' &&
    Number.isFinite(s.loxReserveKg) &&
    s.loxReserveKg >= 0 &&
    typeof s.hydrogenReserveKg === 'number' &&
    Number.isFinite(s.hydrogenReserveKg) &&
    s.hydrogenReserveKg >= 0 &&
    typeof s.loxCylindersBottled === 'number' &&
    Number.isInteger(s.loxCylindersBottled) &&
    s.loxCylindersBottled >= 0 &&
    typeof s.electrolysisEnabled === 'boolean' &&
    typeof s.plssRefillCount === 'number' &&
    Number.isInteger(s.plssRefillCount) &&
    s.plssRefillCount >= 0
  );
}

/** Live flow snapshot produced on every tick or readback of {@link WaterPurifier}. */
export interface WaterPurifierFlow {
  /** Raw permafrost ice remaining in the hopper (kg). */
  hopperIceKg: number;
  /** Stolen Cryo-Water Cell mass remaining in the hopper (kg). */
  hopperCryoWaterKg: number;
  /** Total feedstock mass in the hopper (kg). */
  hopperTotalKg: number;
  /** Potential purified water locked in the current hopper feedstock (L). */
  hopperPotentialWaterL: number;
  /** Current purified water level in the output reservoir (L, 0…1,000). */
  waterReservoirL: number;
  /** Output reservoir capacity (L, 1,000). */
  waterReservoirCapacityL: number;
  /** Output reservoir fill percentage (0…100). */
  reservoirFillPercent: number;
  /** Water refined by the distillation coils during the step (L). */
  waterDistilledThisStepL: number;
  /** Water split by the electrolysis unit during the step (L). */
  waterElectrolyzedThisStepL: number;
  /** LOX produced during the step (kg). */
  loxProducedThisStepKg: number;
  /** Hydrogen produced during the step (kg). */
  hydrogenProducedThisStepKg: number;
  /** Current LOX buffer in the manifold (kg). */
  loxReserveKg: number;
  /** Current H₂ buffer in the manifold (kg). */
  hydrogenReserveKg: number;
  /** Bottled 8 kg LOX cylinders ready for loading/export. */
  loxCylindersBottled: number;
  /** Electrical demand of the purifier + splitter right now (kW). */
  powerDrawKw: number;
  /** True when the distillation coils are actively melting hopper feedstock. */
  isDistilling: boolean;
  /** True when the electrolysis splitter is actively producing LOX + H₂. */
  isElectrolyzing: boolean;
}

// ---------------------------------------------------------------------------
// Suit PLSS refill contracts (Spec 39 §3 Phase 2)
// ---------------------------------------------------------------------------

/**
 * Structural duck-type for `LunarEvaSuit` / `EvaSuitAvatar` or a raw state
 * holder so {@link WaterPurifier} can refill suit oxygen without importing
 * Babylon.js or `AstronautSuit.ts`.
 */
export interface PlssRefillTarget {
  getOxygen?: () => number;
  getOxygenCapacity?: () => number;
  getPosition?: () => { x: number; y: number; z?: number };
  getState?: () => {
    x?: number;
    y?: number;
    z?: number;
    oxygen?: number;
  };
  setState?: (patch: { oxygen: number }) => void;
  suit?: PlssRefillTarget;
  oxygen?: number;
  oxygenCapacity?: number;
  x?: number;
  y?: number;
  z?: number;
}

/** Result of evaluating or triggering a suit PLSS oxygen refill at the gantry. */
export interface PlssRefillResult {
  /** True when the suit was within range and oxygen was topped up (or already full). */
  inRange: boolean;
  /** True when oxygen actually increased (`oxygenAfter > oxygenBefore`). */
  refilled: boolean;
  /** Planar distance from the suit to the water/oxygen gantry (m). */
  distanceM: number;
  /** Suit oxygen level before the trigger. */
  oxygenBefore: number;
  /** Suit oxygen level after the trigger (equals `oxygenCapacity` when `inRange`). */
  oxygenAfter: number;
  /** Suit oxygen ceiling (100 base, 200 upgraded). */
  oxygenCapacity: number;
  /** Oxygen units added to the suit (`oxygenAfter - oxygenBefore`). */
  oxygenAdded: number;
  /** LOX drawn from the purifier's electrolysis buffer (kg). */
  loxConsumedKg: number;
}

// ---------------------------------------------------------------------------
// Train-heist stolen water canister unload contracts (Spec 39 §3 Phase 2)
// ---------------------------------------------------------------------------

/** Minimal structural item matching `BuggyCargoItem` from `OpenBuggy.ts`. */
export interface HopperCargoItemLike {
  id?: number;
  type: string;
  massKg?: number;
  state?: string;
}

/**
 * Structural duck-type for `OpenBuggy` or `BuggyCargoHopper` so stolen
 * `WATER_CRYO_CELL` canisters can be unloaded directly into the purifier
 * hopper without pulling Babylon.js into headless/server builds.
 */
export type BuggyWaterCargoSource =
  | {
      getHopperCargoItems: () => HopperCargoItemLike[];
      clearHopperCargo?: () => void;
      addHopperCargo?: (type: 'WATER_CRYO_CELL' | 'LOX_CYLINDER' | 'HE3_FLASK') => unknown;
    }
  | {
      getCargoItems: () => HopperCargoItemLike[];
      clearCargo?: () => void;
      addCargo?: (type: 'WATER_CRYO_CELL' | 'LOX_CYLINDER' | 'HE3_FLASK') => unknown;
    };

/** Structural subset of `HeistLootPayload` from `TrainHeistDirector.ts`. */
export interface HeistWaterPayloadLike {
  waterCryoCells?: number;
  loxCylinders?: number;
  he3Flasks?: number;
}

/** Result of unloading stolen train-heist water canisters into the hopper. */
export interface CanisterUnloadResult {
  /** Whole 10.0 kg `WATER_CRYO_CELL` canisters accepted into the hopper. */
  canistersUnloaded: number;
  /** Total cryo-water mass added to the hopper (kg: `canistersUnloaded × 10.0`). */
  massAddedKg: number;
  /** Equivalent purified water volume queued by this unload (L: `canistersUnloaded × 9.8`). */
  expectedWaterYieldL: number;
  /** Updated cryo-water mass sitting in the hopper after unload (kg). */
  hopperCryoWaterKg: number;
  /** Remaining non-water canisters left untouched on the buggy flatbed. */
  retainedNonWaterCanisters: number;
}

// ---------------------------------------------------------------------------
// Client storage persistence (versioned envelope, headless-safe)
// ---------------------------------------------------------------------------

/** Storage slot holding the client-side water-purifier save. */
export const WATER_PURIFIER_STORAGE_TAG = 'lunar_frontier_water_purifier';

/** Minimal storage contract — structural subset of the DOM `Storage` API. */
export interface WaterPurifierStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** In-memory fallback whenever `localStorage` is unavailable (NullEngine / Node). */
export class InMemoryWaterPurifierStorage implements WaterPurifierStorage {
  private readonly map = new Map<string, string>();

  getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}

/** Resolve a usable {@link WaterPurifierStorage}, falling back to in-memory in Node/CI. */
export function detectWaterPurifierStorage(): WaterPurifierStorage {
  const candidate = (globalThis as { localStorage?: WaterPurifierStorage }).localStorage;
  if (candidate !== undefined && candidate !== null) {
    try {
      const probe = `${WATER_PURIFIER_STORAGE_TAG}.__probe__`;
      candidate.setItem(probe, '1');
      candidate.removeItem(probe);
      return candidate;
    } catch {
      /* fall through to in-memory */
    }
  }
  return new InMemoryWaterPurifierStorage();
}

export interface WaterPurifierSaveEnvelope {
  version: number;
  savedAt: number;
  state: WaterPurifierState;
}

export const WATER_PURIFIER_SAVE_VERSION = 1;

/** Serialize water-purifier state into a versioned JSON envelope. */
export function serializeWaterPurifierState(state: WaterPurifierState): string {
  const envelope: WaterPurifierSaveEnvelope = {
    version: WATER_PURIFIER_SAVE_VERSION,
    savedAt: Date.now(),
    state,
  };
  return JSON.stringify(envelope);
}

/** Parse + validate a saved water-purifier envelope; returns `null` on bad input. */
export function deserializeWaterPurifierState(raw: string): WaterPurifierState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const env = parsed as Partial<WaterPurifierSaveEnvelope>;
  if (env.version !== WATER_PURIFIER_SAVE_VERSION) return null;
  if (env.state === undefined || !validateWaterPurifierShape(env.state)) return null;
  return env.state;
}

// ---------------------------------------------------------------------------
// SQLite persistence (server-authoritative, Spec 39 §3 Phase 2)
// ---------------------------------------------------------------------------

/** Idempotent `base_water_purifier` schema migration. */
export const WATER_PURIFIER_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS base_water_purifier (
    player_id TEXT PRIMARY KEY,
    hopper_ice_kg REAL NOT NULL DEFAULT 0,
    hopper_cryo_water_kg REAL NOT NULL DEFAULT 0,
    unloaded_canister_count INTEGER NOT NULL DEFAULT 0,
    distillation_coil_efficiency REAL NOT NULL DEFAULT 1,
    water_reservoir_l REAL NOT NULL DEFAULT 0,
    water_reservoir_capacity_l REAL NOT NULL DEFAULT 1000,
    lox_reserve_kg REAL NOT NULL DEFAULT 0,
    hydrogen_reserve_kg REAL NOT NULL DEFAULT 0,
    lox_cylinders_bottled INTEGER NOT NULL DEFAULT 0,
    electrolysis_enabled INTEGER NOT NULL DEFAULT 1,
    plss_refill_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_base_water_purifier_updated
    ON base_water_purifier (updated_at);
`;

interface WaterPurifierRow {
  player_id: string;
  hopper_ice_kg: number;
  hopper_cryo_water_kg: number;
  unloaded_canister_count: number;
  distillation_coil_efficiency: number;
  water_reservoir_l: number;
  water_reservoir_capacity_l: number;
  lox_reserve_kg: number;
  hydrogen_reserve_kg: number;
  lox_cylinders_bottled: number;
  electrolysis_enabled: number;
  plss_refill_count: number;
  updated_at: string | null;
}

/**
 * Server-side repository for the authoritative per-player `base_water_purifier`
 * shard. Accepts any structural {@link SqliteLike} executor (`DatabaseManager`).
 */
export class WaterPurifierRepository {
  constructor(private readonly db: SqliteLike) {}

  /** Apply the idempotent `base_water_purifier` table + index migration. */
  async migrate(): Promise<void> {
    await this.db.exec(WATER_PURIFIER_SCHEMA_SQL);
  }

  /** Upsert the player's water-purifier state; returns the persisted snapshot. */
  async saveState(playerId: string, state: WaterPurifierState): Promise<WaterPurifierState> {
    const now = new Date().toISOString();
    const cap = clamp(state.waterReservoirCapacityL, 1, Number.MAX_SAFE_INTEGER);
    await this.db.run(
      `INSERT INTO base_water_purifier
         (player_id, hopper_ice_kg, hopper_cryo_water_kg, unloaded_canister_count,
          distillation_coil_efficiency, water_reservoir_l, water_reservoir_capacity_l,
          lox_reserve_kg, hydrogen_reserve_kg, lox_cylinders_bottled,
          electrolysis_enabled, plss_refill_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id) DO UPDATE SET
         hopper_ice_kg = excluded.hopper_ice_kg,
         hopper_cryo_water_kg = excluded.hopper_cryo_water_kg,
         unloaded_canister_count = excluded.unloaded_canister_count,
         distillation_coil_efficiency = excluded.distillation_coil_efficiency,
         water_reservoir_l = excluded.water_reservoir_l,
         water_reservoir_capacity_l = excluded.water_reservoir_capacity_l,
         lox_reserve_kg = excluded.lox_reserve_kg,
         hydrogen_reserve_kg = excluded.hydrogen_reserve_kg,
         lox_cylinders_bottled = excluded.lox_cylinders_bottled,
         electrolysis_enabled = excluded.electrolysis_enabled,
         plss_refill_count = excluded.plss_refill_count,
         updated_at = excluded.updated_at`,
      [
        playerId,
        clamp(state.hopperIceKg, 0, WATER_HOPPER_CAPACITY_KG),
        clamp(state.hopperCryoWaterKg, 0, WATER_HOPPER_CAPACITY_KG),
        clamp(Math.trunc(state.unloadedCanisterCount), 0, Number.MAX_SAFE_INTEGER),
        clamp(state.distillationCoilEfficiency, 0, 1),
        clamp(state.waterReservoirL, 0, cap),
        cap,
        clamp(state.loxReserveKg, 0, Number.MAX_SAFE_INTEGER),
        clamp(state.hydrogenReserveKg, 0, Number.MAX_SAFE_INTEGER),
        clamp(Math.trunc(state.loxCylindersBottled), 0, Number.MAX_SAFE_INTEGER),
        state.electrolysisEnabled ? 1 : 0,
        clamp(Math.trunc(state.plssRefillCount), 0, Number.MAX_SAFE_INTEGER),
        now,
      ],
    );
    const persisted = await this.getState(playerId);
    if (persisted === undefined) {
      throw new Error(`WaterPurifierRepository: upsert did not persist state for "${playerId}".`);
    }
    return persisted;
  }

  /** Load the player's water-purifier state; `undefined` if no row exists yet. */
  async getState(playerId: string): Promise<WaterPurifierState | undefined> {
    const row = await this.db.get<WaterPurifierRow>(
      `SELECT player_id, hopper_ice_kg, hopper_cryo_water_kg, unloaded_canister_count,
              distillation_coil_efficiency, water_reservoir_l, water_reservoir_capacity_l,
              lox_reserve_kg, hydrogen_reserve_kg, lox_cylinders_bottled,
              electrolysis_enabled, plss_refill_count, updated_at
         FROM base_water_purifier WHERE player_id = ?`,
      [playerId],
    );
    if (row === undefined) return undefined;
    const cap = clamp(row.water_reservoir_capacity_l, 1, Number.MAX_SAFE_INTEGER);
    return {
      hopperIceKg: clamp(row.hopper_ice_kg, 0, WATER_HOPPER_CAPACITY_KG),
      hopperCryoWaterKg: clamp(row.hopper_cryo_water_kg, 0, WATER_HOPPER_CAPACITY_KG),
      unloadedCanisterCount: clamp(Math.trunc(row.unloaded_canister_count), 0, Number.MAX_SAFE_INTEGER),
      distillationCoilEfficiency: clamp(row.distillation_coil_efficiency, 0, 1),
      waterReservoirL: clamp(row.water_reservoir_l, 0, cap),
      waterReservoirCapacityL: cap,
      loxReserveKg: clamp(row.lox_reserve_kg, 0, Number.MAX_SAFE_INTEGER),
      hydrogenReserveKg: clamp(row.hydrogen_reserve_kg, 0, Number.MAX_SAFE_INTEGER),
      loxCylindersBottled: clamp(Math.trunc(row.lox_cylinders_bottled), 0, Number.MAX_SAFE_INTEGER),
      electrolysisEnabled: Boolean(row.electrolysis_enabled),
      plssRefillCount: clamp(Math.trunc(row.plss_refill_count), 0, Number.MAX_SAFE_INTEGER),
    };
  }

  /** Delete the player's water-purifier row; returns the number of rows removed. */
  async deleteState(playerId: string): Promise<number> {
    const res = await this.db.run('DELETE FROM base_water_purifier WHERE player_id = ?', [playerId]);
    return res.changes;
  }
}

// ---------------------------------------------------------------------------
// WaterPurifier engine (Spec 39 §2.2 & §3 Phase 2)
// ---------------------------------------------------------------------------

export interface WaterPurifierOptions {
  /** Storage backend; defaults to {@link detectWaterPurifierStorage}. */
  storage?: WaterPurifierStorage;
  /** Player id label (defaults to `'local'`). */
  playerId?: string;
  /** Initial state overrides merged over {@link defaultWaterPurifierState}. */
  initial?: Partial<WaterPurifierState>;
  /** World-frame anchor of the water/oxygen PLSS refill gantry (m). */
  gantryAnchor?: Vec3;
  /** Proximity radius (m) for instant suit PLSS oxygen refill (default 6 m). */
  plssRefillRadiusM?: number;
  /** Distillation melt rate at 100 % coil efficiency (kg/s, default 2.0). */
  distillationRateKgS?: number;
  /** Continuous electrolysis split rate when active (L/s, default 0.5). */
  electrolysisRateLS?: number;
  /**
   * Minimum purified water reserve (L) retained in the 1,000 L tank for
   * hydroponics before background electrolysis splits surplus into LOX + H₂.
   * Explicit `electrolyzeWater(liters)` calls bypass this floor.
   */
  electrolysisWaterFloorL?: number;
  /** Automatically bottle 8.0 kg LOX reserves into `LOX_CYLINDER` units (default false). */
  autoBottleLoxCylinders?: boolean;
  /** Persist automatically after mutations / throttled ticks (default false). */
  autosave?: boolean;
  /** Autosave interval while autosave is enabled (seconds of sim time). */
  saveEveryS?: number;
}

export interface WaterPurifierStepOptions {
  /**
   * Whether base electrical power is available this tick (default `true`).
   * When `false` (e.g. `BasePowerGrid.isBlackout()`), active thermal
   * distillation and background electrolysis pause without losing hopper or
   * reservoir contents.
   */
  powered?: boolean;
  /**
   * Optional suit target to check against the water/oxygen gantry on this tick:
   * if the suit is standing within {@link PLSS_REFILL_RADIUS_M}, its oxygen
   * reserve is refilled to full capacity immediately.
   */
  suit?: PlssRefillTarget | null;
}

/**
 * Colony water-refining and electrolysis state machine (Spec 39 §2.2 & §3 Phase 2):
 *
 *  1. Manages the raw ice & stolen cryo-water intake hopper, thermal
 *     distillation coils, and the 0…1,000 L potable water output reservoir.
 *  2. Splits purified water into 0.88 kg/L Liquid Oxygen (`LOX_CYLINDER`) and
 *     0.12 kg/L Hydrogen fuel.
 *  3. Provides an instant suit PLSS oxygen refill trigger when the astronaut
 *     stands near the water/oxygen gantry.
 *  4. Unloads stolen `WATER_CRYO_CELL` canisters from the train heist (buggy
 *     magnetic hopper or heist payload) directly into the purification hopper.
 */
export class WaterPurifier {
  private readonly storage: WaterPurifierStorage;
  private readonly autosave: boolean;
  private readonly saveEveryS: number;
  private readonly distillationRateKgS: number;
  private readonly electrolysisRateLS: number;
  private readonly electrolysisWaterFloorL: number;
  private readonly autoBottleLox: boolean;
  private gantryAnchor: Vec3;
  private plssRefillRadiusM: number;
  private sinceLastSave = 0;

  private state: WaterPurifierState;
  private lastFlow: WaterPurifierFlow;

  readonly playerId: string;

  constructor(options: WaterPurifierOptions = {}) {
    this.storage = options.storage ?? detectWaterPurifierStorage();
    this.autosave = options.autosave ?? false;
    this.saveEveryS =
      options.saveEveryS !== undefined && Number.isFinite(options.saveEveryS) && options.saveEveryS > 0
        ? options.saveEveryS
        : 15;
    this.distillationRateKgS =
      options.distillationRateKgS !== undefined &&
      Number.isFinite(options.distillationRateKgS) &&
      options.distillationRateKgS >= 0
        ? options.distillationRateKgS
        : DISTILLATION_MELT_RATE_KG_S;
    this.electrolysisRateLS =
      options.electrolysisRateLS !== undefined &&
      Number.isFinite(options.electrolysisRateLS) &&
      options.electrolysisRateLS >= 0
        ? options.electrolysisRateLS
        : ELECTROLYSIS_SPLIT_RATE_L_S;
    this.electrolysisWaterFloorL =
      options.electrolysisWaterFloorL !== undefined &&
      Number.isFinite(options.electrolysisWaterFloorL) &&
      options.electrolysisWaterFloorL >= 0
        ? options.electrolysisWaterFloorL
        : 0;
    this.autoBottleLox = options.autoBottleLoxCylinders ?? false;
    this.gantryAnchor = options.gantryAnchor
      ? { ...options.gantryAnchor }
      : { ...WATER_PURIFIER_GANTRY_ANCHOR };
    this.plssRefillRadiusM =
      options.plssRefillRadiusM !== undefined &&
      Number.isFinite(options.plssRefillRadiusM) &&
      options.plssRefillRadiusM > 0
        ? options.plssRefillRadiusM
        : PLSS_REFILL_RADIUS_M;
    this.playerId = options.playerId ?? 'local';

    this.state = this.sanitize({ ...defaultWaterPurifierState(), ...(options.initial ?? {}) });
    this.lastFlow = this.computeFlow(0, 0, 0, 0, false, false);
  }

  // -- persistence -----------------------------------------------------------

  /** Restore water-purifier state from storage. Returns `true` when restored. */
  load(): boolean {
    const raw = this.storage.getItem(WATER_PURIFIER_STORAGE_TAG);
    if (raw === null) return false;
    const restored = deserializeWaterPurifierState(raw);
    if (restored === null) return false;
    this.state = this.sanitize(restored);
    this.lastFlow = this.computeFlow(0, 0, 0, 0, false, false);
    return true;
  }

  /** Persist current water-purifier state to storage. */
  save(): void {
    this.storage.setItem(WATER_PURIFIER_STORAGE_TAG, serializeWaterPurifierState(this.getState()));
    this.sinceLastSave = 0;
  }

  /** Clear saved storage and reset to default empty state. */
  reset(): void {
    this.storage.removeItem(WATER_PURIFIER_STORAGE_TAG);
    this.state = defaultWaterPurifierState();
    this.lastFlow = this.computeFlow(0, 0, 0, 0, false, false);
  }

  // -- state getters ---------------------------------------------------------

  /** Snapshot copy of the current water-purifier state. */
  getState(): WaterPurifierState {
    return { ...this.state };
  }

  /** Current purified water volume in the output reservoir (L, 0…1,000 L). */
  getWaterReservoirL(): number {
    return this.state.waterReservoirL;
  }

  /** Output water reservoir capacity ceiling (L, 1,000 L). */
  getWaterReservoirCapacityL(): number {
    return this.state.waterReservoirCapacityL;
  }

  /** Remaining free volume in the output water reservoir (L). */
  getReservoirHeadroomL(): number {
    return Math.max(0, this.state.waterReservoirCapacityL - this.state.waterReservoirL);
  }

  /** Raw permafrost ice mass currently in the intake hopper (kg). */
  getHopperIceKg(): number {
    return this.state.hopperIceKg;
  }

  /** Stolen X-Corp Cryo-Water Cell mass currently in the intake hopper (kg). */
  getHopperCryoWaterKg(): number {
    return this.state.hopperCryoWaterKg;
  }

  /** Combined raw feedstock mass (ice + cryo-water) in the intake hopper (kg). */
  getHopperTotalMassKg(): number {
    return this.state.hopperIceKg + this.state.hopperCryoWaterKg;
  }

  /** Remaining mass capacity in the raw intake hopper (kg). */
  getHopperHeadroomKg(): number {
    return Math.max(0, WATER_HOPPER_CAPACITY_KG - this.getHopperTotalMassKg());
  }

  /** Total potential purified water (L) if all current hopper feedstock is distilled. */
  getHopperPotentialWaterL(): number {
    return (
      permafrostIceToWaterLiters(this.state.hopperIceKg) +
      cryoCellMassToWaterLiters(this.state.hopperCryoWaterKg)
    );
  }

  /** Current Liquid Oxygen reserve in the electrolysis buffer (kg). */
  getLoxReserveKg(): number {
    return this.state.loxReserveKg;
  }

  /** Current Hydrogen fuel reserve in the electrolysis buffer (kg). */
  getHydrogenReserveKg(): number {
    return this.state.hydrogenReserveKg;
  }

  /** Number of bottled 8.0 kg `LOX_CYLINDER` units ready for export. */
  getLoxCylindersBottled(): number {
    return this.state.loxCylindersBottled;
  }

  /** World-frame position of the water/oxygen PLSS refill gantry (m, z↑). */
  getGantryAnchor(): Vec3 {
    return { ...this.gantryAnchor };
  }

  /** Move the water/oxygen gantry anchor in world coordinates (m, z↑). */
  setGantryAnchor(anchor: Vec3): void {
    if (
      typeof anchor === 'object' &&
      anchor !== null &&
      Number.isFinite(anchor.x) &&
      Number.isFinite(anchor.y) &&
      Number.isFinite(anchor.z)
    ) {
      this.gantryAnchor = { x: anchor.x, y: anchor.y, z: anchor.z };
    }
  }

  /** Configured proximity radius for the suit PLSS refill trigger (m). */
  getPlssRefillRadiusM(): number {
    return this.plssRefillRadiusM;
  }

  /** Snapshot of the live flow state without advancing the simulation. */
  peekFlow(): WaterPurifierFlow {
    return { ...this.lastFlow };
  }

  // -- raw hopper intake & train heist canister unloading --------------------

  /**
   * Load mined permafrost ice chunks into the raw hopper (Spec 39 §2.2:
   * 1.0 kg ice → 0.75 L water when distilled). Clamps to
   * {@link WATER_HOPPER_CAPACITY_KG} and returns the kg actually loaded.
   */
  loadPermafrostIce(massKg: number): number {
    if (!Number.isFinite(massKg) || massKg <= 0) return 0;
    const accepted = Math.min(massKg, this.getHopperHeadroomKg());
    if (accepted <= 0) return 0;
    this.state.hopperIceKg += accepted;
    this.afterMutation();
    return accepted;
  }

  /**
   * Unload stolen X-Corp Cryo-Water Cell canisters (`WATER_CRYO_CELL`,
   * 10.0 kg → 9.8 L water each, Spec 39 §2.2 & §3 Phase 2) directly into the
   * water purification hopper.
   *
   * @param canisterCount number of stolen water canisters to unload (≥ 0)
   * @returns breakdown of unloaded canisters, mass added, and expected water yield
   */
  unloadStolenWaterCanisters(canisterCount: number): CanisterUnloadResult {
    if (!Number.isFinite(canisterCount) || canisterCount <= 0) {
      return {
        canistersUnloaded: 0,
        massAddedKg: 0,
        expectedWaterYieldL: 0,
        hopperCryoWaterKg: this.state.hopperCryoWaterKg,
        retainedNonWaterCanisters: 0,
      };
    }
    const wholeCanisters = Math.floor(canisterCount);
    const maxCanistersByHeadroom = Math.floor(
      (this.getHopperHeadroomKg() + 1e-9) / CRYO_WATER_CELL_MASS_KG,
    );
    const unloaded = Math.max(0, Math.min(wholeCanisters, maxCanistersByHeadroom));
    const massAddedKg = unloaded * CRYO_WATER_CELL_MASS_KG;
    if (unloaded > 0) {
      this.state.hopperCryoWaterKg += massAddedKg;
      this.state.unloadedCanisterCount += unloaded;
      this.afterMutation();
    }
    return {
      canistersUnloaded: unloaded,
      massAddedKg,
      expectedWaterYieldL: unloaded * CRYO_WATER_CELL_YIELD_L,
      hopperCryoWaterKg: this.state.hopperCryoWaterKg,
      retainedNonWaterCanisters: 0,
    };
  }

  /**
   * Unload stolen `WATER_CRYO_CELL` canisters directly from an `OpenBuggy`
   * (or `BuggyCargoHopper`) into the water purification hopper (Spec 39 §3
   * Phase 2: "Unload stolen water canisters from the train heist directly
   * into the water purification hopper").
   *
   * Any non-water canisters on the flatbed (`LOX_CYLINDER`, `HE3_FLASK`) and
   * any water canisters that exceed the hopper's remaining mass capacity are
   * preserved on the buggy flatbed.
   */
  unloadBuggyWaterCanisters(buggyOrHopper: BuggyWaterCargoSource | null | undefined): CanisterUnloadResult {
    if (buggyOrHopper === null || buggyOrHopper === undefined) {
      return {
        canistersUnloaded: 0,
        massAddedKg: 0,
        expectedWaterYieldL: 0,
        hopperCryoWaterKg: this.state.hopperCryoWaterKg,
        retainedNonWaterCanisters: 0,
      };
    }

    const items =
      'getHopperCargoItems' in buggyOrHopper && typeof buggyOrHopper.getHopperCargoItems === 'function'
        ? buggyOrHopper.getHopperCargoItems()
        : 'getCargoItems' in buggyOrHopper && typeof buggyOrHopper.getCargoItems === 'function'
          ? buggyOrHopper.getCargoItems()
          : [];

    let waterCanistersFound = 0;
    const nonWaterTypes: Array<'LOX_CYLINDER' | 'HE3_FLASK'> = [];
    for (const item of items) {
      if (item.type === 'WATER_CRYO_CELL') {
        waterCanistersFound += 1;
      } else if (item.type === 'LOX_CYLINDER' || item.type === 'HE3_FLASK') {
        nonWaterTypes.push(item.type);
      }
    }

    if (waterCanistersFound === 0) {
      return {
        canistersUnloaded: 0,
        massAddedKg: 0,
        expectedWaterYieldL: 0,
        hopperCryoWaterKg: this.state.hopperCryoWaterKg,
        retainedNonWaterCanisters: nonWaterTypes.length,
      };
    }

    const res = this.unloadStolenWaterCanisters(waterCanistersFound);
    const leftoverWater = waterCanistersFound - res.canistersUnloaded;

    if (res.canistersUnloaded > 0) {
      // Clear the hopper and re-latch any non-water canisters + overflow water canisters.
      if ('clearHopperCargo' in buggyOrHopper && typeof buggyOrHopper.clearHopperCargo === 'function') {
        buggyOrHopper.clearHopperCargo();
      } else if ('clearCargo' in buggyOrHopper && typeof buggyOrHopper.clearCargo === 'function') {
        buggyOrHopper.clearCargo();
      }
      const reAdd =
        'addHopperCargo' in buggyOrHopper && typeof buggyOrHopper.addHopperCargo === 'function'
          ? (t: 'WATER_CRYO_CELL' | 'LOX_CYLINDER' | 'HE3_FLASK') => buggyOrHopper.addHopperCargo!(t)
          : 'addCargo' in buggyOrHopper && typeof buggyOrHopper.addCargo === 'function'
            ? (t: 'WATER_CRYO_CELL' | 'LOX_CYLINDER' | 'HE3_FLASK') => buggyOrHopper.addCargo!(t)
            : null;
      if (reAdd !== null) {
        for (const t of nonWaterTypes) reAdd(t);
        for (let i = 0; i < leftoverWater; i += 1) reAdd('WATER_CRYO_CELL');
      }
    }

    return {
      ...res,
      retainedNonWaterCanisters: nonWaterTypes.length,
    };
  }

  /**
   * Unload stolen `waterCryoCells` from a `TrainHeistDirector` loot payload
   * object directly into the water purification hopper, decrementing the
   * payload's `waterCryoCells` count in-place by the number unloaded.
   */
  unloadHeistPayloadWaterCanisters(payload: HeistWaterPayloadLike | null | undefined): CanisterUnloadResult {
    if (payload === null || payload === undefined) {
      return {
        canistersUnloaded: 0,
        massAddedKg: 0,
        expectedWaterYieldL: 0,
        hopperCryoWaterKg: this.state.hopperCryoWaterKg,
        retainedNonWaterCanisters: 0,
      };
    }
    const rawCount =
      typeof payload.waterCryoCells === 'number' && Number.isFinite(payload.waterCryoCells)
        ? Math.max(0, Math.floor(payload.waterCryoCells))
        : 0;
    const retainedNonWater =
      (typeof payload.loxCylinders === 'number' && Number.isFinite(payload.loxCylinders)
        ? Math.max(0, Math.floor(payload.loxCylinders))
        : 0) +
      (typeof payload.he3Flasks === 'number' && Number.isFinite(payload.he3Flasks)
        ? Math.max(0, Math.floor(payload.he3Flasks))
        : 0);

    const res = this.unloadStolenWaterCanisters(rawCount);
    if (res.canistersUnloaded > 0 && typeof payload.waterCryoCells === 'number') {
      payload.waterCryoCells = Math.max(0, rawCount - res.canistersUnloaded);
    }
    return {
      ...res,
      retainedNonWaterCanisters: retainedNonWater,
    };
  }

  // -- distillation coils & water reservoir ----------------------------------

  /** Set the distillation coil efficiency / throttle ∈ [0, 1]. */
  setDistillationCoilEfficiency(efficiency: number): number {
    if (!Number.isFinite(efficiency)) return this.state.distillationCoilEfficiency;
    this.state.distillationCoilEfficiency = clamp(efficiency, 0, 1);
    this.afterMutation();
    return this.state.distillationCoilEfficiency;
  }

  /** Enable or disable continuous background electrolysis in {@link update}. */
  setElectrolysisEnabled(enabled: boolean): void {
    this.state.electrolysisEnabled = Boolean(enabled);
    this.afterMutation();
  }

  /**
   * Instantly refine up to `maxFeedstockKg` of hopper feedstock (prioritizing
   * high-purity stolen Cryo-Water Cells at 0.98 L/kg, then raw permafrost ice
   * at 0.75 L/kg) into the 0…1,000 L output water reservoir.
   *
   * Never overflows {@link WATER_RESERVOIR_CAPACITY_L}; any feedstock whose
   * water yield would exceed remaining reservoir headroom stays in the hopper.
   *
   * @returns liters of purified water added to the reservoir
   */
  distillBatch(maxFeedstockKg: number = Number.POSITIVE_INFINITY): number {
    if (!Number.isFinite(maxFeedstockKg) && maxFeedstockKg !== Number.POSITIVE_INFINITY) return 0;
    if (maxFeedstockKg <= 0) return 0;
    let remainingFeedstockBudgetKg = maxFeedstockKg;
    let headroomL = this.getReservoirHeadroomL();
    let totalWaterProducedL = 0;

    // 1. Refine high-purity stolen Cryo-Water Cell feedstock first (0.98 L/kg).
    if (this.state.hopperCryoWaterKg > 0 && headroomL > 0 && remainingFeedstockBudgetKg > 0) {
      const maxCryoByHeadroomKg = headroomL / CRYO_CELL_TO_WATER_L_PER_KG;
      const cryoConsumedKg = Math.min(
        this.state.hopperCryoWaterKg,
        remainingFeedstockBudgetKg,
        maxCryoByHeadroomKg,
      );
      if (cryoConsumedKg > 0) {
        const waterL = cryoCellMassToWaterLiters(cryoConsumedKg);
        this.state.hopperCryoWaterKg = Math.max(0, this.state.hopperCryoWaterKg - cryoConsumedKg);
        this.state.waterReservoirL = clamp(
          this.state.waterReservoirL + waterL,
          0,
          this.state.waterReservoirCapacityL,
        );
        remainingFeedstockBudgetKg -= cryoConsumedKg;
        headroomL = this.getReservoirHeadroomL();
        totalWaterProducedL += waterL;
      }
    }

    // 2. Refine mined permafrost ice chunks (0.75 L/kg).
    if (this.state.hopperIceKg > 0 && headroomL > 0 && remainingFeedstockBudgetKg > 0) {
      const maxIceByHeadroomKg = headroomL / ICE_TO_WATER_L_PER_KG;
      const iceConsumedKg = Math.min(
        this.state.hopperIceKg,
        remainingFeedstockBudgetKg,
        maxIceByHeadroomKg,
      );
      if (iceConsumedKg > 0) {
        const waterL = permafrostIceToWaterLiters(iceConsumedKg);
        this.state.hopperIceKg = Math.max(0, this.state.hopperIceKg - iceConsumedKg);
        this.state.waterReservoirL = clamp(
          this.state.waterReservoirL + waterL,
          0,
          this.state.waterReservoirCapacityL,
        );
        totalWaterProducedL += waterL;
      }
    }

    if (totalWaterProducedL > 0) this.afterMutation();
    return totalWaterProducedL;
  }

  /**
   * Draw purified water from the output reservoir (e.g., for Phase 3
   * Hydroponic Algae Bioreactors or Phase 4 export packaging).
   *
   * @param requestedL liters requested (≥ 0)
   * @returns actual liters drawn from the reservoir (0 … `waterReservoirL`)
   */
  drawPurifiedWater(requestedL: number): number {
    if (!Number.isFinite(requestedL) || requestedL <= 0) return 0;
    const drawn = Math.min(this.state.waterReservoirL, requestedL);
    if (drawn <= 0) return 0;
    this.state.waterReservoirL = clamp(
      this.state.waterReservoirL - drawn,
      0,
      this.state.waterReservoirCapacityL,
    );
    this.afterMutation();
    return drawn;
  }

  /**
   * Directly add purified water to the output reservoir (clamped to
   * `0 … waterReservoirCapacityL`). Returns the liters actually accepted.
   */
  addPurifiedWater(liters: number): number {
    if (!Number.isFinite(liters) || liters <= 0) return 0;
    const before = this.state.waterReservoirL;
    this.state.waterReservoirL = clamp(
      before + liters,
      0,
      this.state.waterReservoirCapacityL,
    );
    const added = this.state.waterReservoirL - before;
    if (added > 0) this.afterMutation();
    return added;
  }

  // -- electrolysis splitter (Spec 39 §2.2) ----------------------------------

  /**
   * Split up to `requestedWaterL` of purified water from the reservoir via the
   * electrolysis unit (Spec 39 §2.2: 1.0 L water → 0.88 kg Liquid Oxygen +
   * 0.12 kg Hydrogen fuel).
   */
  electrolyzeWater(requestedWaterL: number): ElectrolysisYield {
    if (!Number.isFinite(requestedWaterL) || requestedWaterL <= 0) {
      return { waterConsumedL: 0, loxProducedKg: 0, hydrogenProducedKg: 0 };
    }
    const consumedL = Math.min(this.state.waterReservoirL, requestedWaterL);
    if (consumedL <= 0) {
      return { waterConsumedL: 0, loxProducedKg: 0, hydrogenProducedKg: 0 };
    }
    const result = computeElectrolysisYield(consumedL);
    this.state.waterReservoirL = clamp(
      this.state.waterReservoirL - result.waterConsumedL,
      0,
      this.state.waterReservoirCapacityL,
    );
    this.state.loxReserveKg += result.loxProducedKg;
    this.state.hydrogenReserveKg += result.hydrogenProducedKg;
    if (this.autoBottleLox) {
      this.bottleAvailableLoxCylinders();
    }
    this.afterMutation();
    return result;
  }

  /**
   * Bottle accumulated Liquid Oxygen reserve into whole 8.0 kg `LOX_CYLINDER`
   * export units. Returns the number of new cylinders bottled on this call.
   */
  bottleAvailableLoxCylinders(maxCylinders: number = Number.POSITIVE_INFINITY): number {
    if (maxCylinders <= 0) return 0;
    const possible = Math.floor((this.state.loxReserveKg + 1e-9) / LOX_CYLINDER_CAPACITY_KG);
    const count = Math.max(0, Math.min(possible, Math.floor(maxCylinders)));
    if (count <= 0) return 0;
    this.state.loxReserveKg = Math.max(
      0,
      this.state.loxReserveKg - count * LOX_CYLINDER_CAPACITY_KG,
    );
    this.state.loxCylindersBottled += count;
    this.afterMutation();
    return count;
  }

  /**
   * Take up to `requestedCount` bottled `LOX_CYLINDER` units from the manifold
   * storage (for Phase 4 buggy flatbed loading). Returns the count taken.
   */
  takeBottledLoxCylinders(requestedCount: number): number {
    if (!Number.isFinite(requestedCount) || requestedCount <= 0) return 0;
    const taken = Math.min(this.state.loxCylindersBottled, Math.floor(requestedCount));
    if (taken <= 0) return 0;
    this.state.loxCylindersBottled -= taken;
    this.afterMutation();
    return taken;
  }

  // -- suit PLSS oxygen refill interaction trigger (Spec 39 §3 Phase 2) ------

  /**
   * True when `position` sits inside the water/oxygen gantry's PLSS refill
   * zone (planar distance ≤ `radiusM`, default {@link PLSS_REFILL_RADIUS_M}).
   */
  isNearGantry(
    position: { x: number; y: number; z?: number } | null | undefined,
    radiusM: number = this.plssRefillRadiusM,
  ): boolean {
    if (position === null || position === undefined) return false;
    return isWithinPlssRefillGantry(position, this.gantryAnchor, radiusM);
  }

  /**
   * Instantly refill the suit's PLSS oxygen reserve to 100 % capacity
   * (Spec 39 §2.2 & §3 Phase 2: "Add suit PLSS refill interaction trigger:
   * standing near the water/oxygen gantry refills suit oxygen reserves
   * instantly").
   *
   * If `requireProximity` is `true` (used by {@link tryPlssRefillProximity}),
   * the suit's world position must be within `radiusM` of the gantry anchor.
   */
  refillSuitPlss(
    suit: PlssRefillTarget | null | undefined,
    options: { requireProximity?: boolean; radiusM?: number } = {},
  ): PlssRefillResult {
    const resolved = WaterPurifier.resolveSuitTarget(suit);
    if (resolved === null) {
      return {
        inRange: false,
        refilled: false,
        distanceM: Number.POSITIVE_INFINITY,
        oxygenBefore: 0,
        oxygenAfter: 0,
        oxygenCapacity: DEFAULT_SUIT_OXYGEN_CAPACITY,
        oxygenAdded: 0,
        loxConsumedKg: 0,
      };
    }

    const radius =
      options.radiusM !== undefined && Number.isFinite(options.radiusM) && options.radiusM > 0
        ? options.radiusM
        : this.plssRefillRadiusM;
    const distanceM =
      resolved.position !== null
        ? distanceToWaterGantryM(resolved.position, this.gantryAnchor)
        : 0;
    const inRange = options.requireProximity === true
      ? resolved.position !== null && distanceM <= radius
      : true;

    if (!inRange) {
      return {
        inRange: false,
        refilled: false,
        distanceM,
        oxygenBefore: resolved.oxygen,
        oxygenAfter: resolved.oxygen,
        oxygenCapacity: resolved.capacity,
        oxygenAdded: 0,
        loxConsumedKg: 0,
      };
    }

    const oxygenBefore = resolved.oxygen;
    const oxygenCapacity = resolved.capacity;
    const oxygenAdded = Math.max(0, oxygenCapacity - oxygenBefore);

    // Draw LOX from the electrolysis buffer (auto-splitting reservoir water if
    // needed so the gantry never fails to refill a suit).
    let loxConsumedKg = 0;
    if (oxygenAdded > 0) {
      const loxNeededKg =
        (oxygenAdded / DEFAULT_SUIT_OXYGEN_CAPACITY) * PLSS_REFILL_LOX_KG_PER_FULL_SUIT;
      if (this.state.loxReserveKg < loxNeededKg && this.state.waterReservoirL > 0) {
        const deficitKg = loxNeededKg - this.state.loxReserveKg;
        const waterToSplitL = deficitKg / ELECTROLYSIS_LOX_KG_PER_L;
        this.electrolyzeWater(waterToSplitL);
      }
      loxConsumedKg = Math.min(this.state.loxReserveKg, loxNeededKg);
      this.state.loxReserveKg = Math.max(0, this.state.loxReserveKg - loxConsumedKg);
      resolved.applyOxygen(oxygenCapacity);
      this.state.plssRefillCount += 1;
      this.afterMutation();
    } else {
      // Ensure the target state stays pinned at full capacity.
      resolved.applyOxygen(oxygenCapacity);
    }

    return {
      inRange: true,
      refilled: oxygenAdded > 0,
      distanceM,
      oxygenBefore,
      oxygenAfter: oxygenCapacity,
      oxygenCapacity,
      oxygenAdded,
      loxConsumedKg,
    };
  }

  /**
   * Proximity-gated PLSS refill trigger: checks if `suit` is standing within
   * `radiusM` of the water/oxygen gantry and, if so, refills suit oxygen
   * reserves to full capacity instantly.
   */
  tryPlssRefillProximity(
    suit: PlssRefillTarget | null | undefined,
    radiusM: number = this.plssRefillRadiusM,
  ): PlssRefillResult {
    return this.refillSuitPlss(suit, { requireProximity: true, radiusM });
  }

  // -- per-frame update tick -------------------------------------------------

  /**
   * Advance the water purifier and electrolysis engine by `dtSeconds`:
   *
   *  1. If `options.suit` is supplied and standing within the gantry trigger
   *     radius, refill its PLSS oxygen reserve instantly.
   *  2. If powered and the hopper contains raw permafrost ice or stolen
   *     cryo-water cells (and the 1,000 L reservoir has headroom), run the
   *     thermal distillation coils at `distillationRateKgS × coilEfficiency`.
   *  3. If powered and `electrolysisEnabled` is true (and purified water in
   *     the reservoir exceeds `electrolysisWaterFloorL`), split water at
   *     `electrolysisRateLS` into 0.88 kg/L LOX and 0.12 kg/L H₂.
   */
  update(dtSeconds: number, options: WaterPurifierStepOptions = {}): WaterPurifierFlow {
    const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const powered = options.powered ?? true;

    // 1. Proximity suit PLSS refill trigger (works even on dt = 0).
    if (options.suit !== undefined && options.suit !== null) {
      this.tryPlssRefillProximity(options.suit);
    }

    let waterDistilledL = 0;
    let waterElectrolyzedL = 0;
    let loxProducedKg = 0;
    let hydrogenProducedKg = 0;
    let isDistilling = false;
    let isElectrolyzing = false;

    if (safeDt > 0 && powered) {
      // 2. Thermal sublimation & distillation coils.
      const maxMeltKg =
        this.distillationRateKgS * this.state.distillationCoilEfficiency * safeDt;
      if (maxMeltKg > 0 && this.getHopperTotalMassKg() > 0 && this.getReservoirHeadroomL() > 0) {
        waterDistilledL = this.distillBatch(maxMeltKg);
        isDistilling = waterDistilledL > 0;
      }

      // 3. Electrolysis splitter.
      if (this.state.electrolysisEnabled && this.electrolysisRateLS > 0) {
        const availableAboveFloorL = Math.max(
          0,
          this.state.waterReservoirL - this.electrolysisWaterFloorL,
        );
        const splitBudgetL = Math.min(availableAboveFloorL, this.electrolysisRateLS * safeDt);
        if (splitBudgetL > 0) {
          const split = this.electrolyzeWater(splitBudgetL);
          waterElectrolyzedL = split.waterConsumedL;
          loxProducedKg = split.loxProducedKg;
          hydrogenProducedKg = split.hydrogenProducedKg;
          isElectrolyzing = waterElectrolyzedL > 0;
        }
      }
    }

    const flow = this.computeFlow(
      waterDistilledL,
      waterElectrolyzedL,
      loxProducedKg,
      hydrogenProducedKg,
      isDistilling,
      isElectrolyzing,
    );
    this.lastFlow = flow;

    if (this.autosave && safeDt > 0) {
      this.sinceLastSave += safeDt;
      if (this.sinceLastSave >= this.saveEveryS) this.save();
    }

    return flow;
  }

  // -- internals -------------------------------------------------------------

  private computeFlow(
    waterDistilledThisStepL: number,
    waterElectrolyzedThisStepL: number,
    loxProducedThisStepKg: number,
    hydrogenProducedThisStepKg: number,
    isDistilling: boolean,
    isElectrolyzing: boolean,
  ): WaterPurifierFlow {
    const cap = this.state.waterReservoirCapacityL;
    const hopperTotalKg = this.getHopperTotalMassKg();
    let powerDrawKw = 0;
    if (isDistilling) {
      powerDrawKw += DISTILLATION_COIL_POWER_KW * this.state.distillationCoilEfficiency;
    }
    if (isElectrolyzing) {
      powerDrawKw += ELECTROLYSIS_SPLITTER_POWER_KW;
    }
    return {
      hopperIceKg: this.state.hopperIceKg,
      hopperCryoWaterKg: this.state.hopperCryoWaterKg,
      hopperTotalKg,
      hopperPotentialWaterL: this.getHopperPotentialWaterL(),
      waterReservoirL: this.state.waterReservoirL,
      waterReservoirCapacityL: cap,
      reservoirFillPercent:
        cap > 0 ? clamp((this.state.waterReservoirL / cap) * 100, 0, 100) : 0,
      waterDistilledThisStepL,
      waterElectrolyzedThisStepL,
      loxProducedThisStepKg,
      hydrogenProducedThisStepKg,
      loxReserveKg: this.state.loxReserveKg,
      hydrogenReserveKg: this.state.hydrogenReserveKg,
      loxCylindersBottled: this.state.loxCylindersBottled,
      powerDrawKw,
      isDistilling,
      isElectrolyzing,
    };
  }

  private afterMutation(): void {
    this.lastFlow = this.computeFlow(
      this.lastFlow?.waterDistilledThisStepL ?? 0,
      this.lastFlow?.waterElectrolyzedThisStepL ?? 0,
      this.lastFlow?.loxProducedThisStepKg ?? 0,
      this.lastFlow?.hydrogenProducedThisStepKg ?? 0,
      this.lastFlow?.isDistilling ?? false,
      this.lastFlow?.isElectrolyzing ?? false,
    );
    if (this.autosave) this.save();
  }

  private sanitize(state: WaterPurifierState): WaterPurifierState {
    const capacity = clamp(
      state.waterReservoirCapacityL,
      1,
      Number.MAX_SAFE_INTEGER,
    );
    const iceKg = clamp(state.hopperIceKg, 0, WATER_HOPPER_CAPACITY_KG);
    const cryoKg = clamp(
      state.hopperCryoWaterKg,
      0,
      Math.max(0, WATER_HOPPER_CAPACITY_KG - iceKg),
    );
    return {
      hopperIceKg: iceKg,
      hopperCryoWaterKg: cryoKg,
      unloadedCanisterCount: clamp(
        Math.trunc(state.unloadedCanisterCount),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      distillationCoilEfficiency: clamp(state.distillationCoilEfficiency, 0, 1),
      waterReservoirL: clamp(state.waterReservoirL, 0, capacity),
      waterReservoirCapacityL: capacity,
      loxReserveKg: clamp(state.loxReserveKg, 0, Number.MAX_SAFE_INTEGER),
      hydrogenReserveKg: clamp(state.hydrogenReserveKg, 0, Number.MAX_SAFE_INTEGER),
      loxCylindersBottled: clamp(
        Math.trunc(state.loxCylindersBottled),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
      electrolysisEnabled: Boolean(state.electrolysisEnabled),
      plssRefillCount: clamp(
        Math.trunc(state.plssRefillCount),
        0,
        Number.MAX_SAFE_INTEGER,
      ),
    };
  }

  private static resolveSuitTarget(suit: PlssRefillTarget | null | undefined): {
    oxygen: number;
    capacity: number;
    position: { x: number; y: number; z?: number } | null;
    applyOxygen: (nextOxygen: number) => void;
  } | null {
    if (suit === null || suit === undefined || typeof suit !== 'object') return null;

    // Resolve capacity (EvaSuitAvatar / LunarEvaSuit / raw object).
    let capacity = DEFAULT_SUIT_OXYGEN_CAPACITY;
    if (typeof suit.getOxygenCapacity === 'function') {
      const c = suit.getOxygenCapacity();
      if (Number.isFinite(c) && c > 0) capacity = c;
    } else if (suit.suit && typeof suit.suit.getOxygenCapacity === 'function') {
      const c = suit.suit.getOxygenCapacity();
      if (Number.isFinite(c) && c > 0) capacity = c;
    } else if (typeof suit.oxygenCapacity === 'number' && Number.isFinite(suit.oxygenCapacity) && suit.oxygenCapacity > 0) {
      capacity = suit.oxygenCapacity;
    }

    // Resolve current oxygen reading.
    let oxygen = capacity;
    const stateSnap = typeof suit.getState === 'function' ? suit.getState() : undefined;
    if (typeof suit.getOxygen === 'function') {
      const o = suit.getOxygen();
      if (Number.isFinite(o)) oxygen = clamp(o, 0, capacity);
    } else if (stateSnap && typeof stateSnap.oxygen === 'number' && Number.isFinite(stateSnap.oxygen)) {
      oxygen = clamp(stateSnap.oxygen, 0, capacity);
    } else if (typeof suit.oxygen === 'number' && Number.isFinite(suit.oxygen)) {
      oxygen = clamp(suit.oxygen, 0, capacity);
    }

    // Resolve world-frame position if available.
    let position: { x: number; y: number; z?: number } | null = null;
    if (typeof suit.getPosition === 'function') {
      const p = suit.getPosition();
      if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
        position = { x: p.x, y: p.y, ...(p.z !== undefined ? { z: p.z } : {}) };
      }
    } else if (
      stateSnap &&
      typeof stateSnap.x === 'number' &&
      typeof stateSnap.y === 'number' &&
      Number.isFinite(stateSnap.x) &&
      Number.isFinite(stateSnap.y)
    ) {
      position = {
        x: stateSnap.x,
        y: stateSnap.y,
        ...(stateSnap.z !== undefined ? { z: stateSnap.z } : {}),
      };
    } else if (
      typeof suit.x === 'number' &&
      typeof suit.y === 'number' &&
      Number.isFinite(suit.x) &&
      Number.isFinite(suit.y)
    ) {
      position = {
        x: suit.x,
        y: suit.y,
        ...(suit.z !== undefined ? { z: suit.z } : {}),
      };
    }

    const applyOxygen = (nextOxygen: number): void => {
      if (typeof suit.setState === 'function') {
        suit.setState({ oxygen: nextOxygen });
      } else if (suit.suit && typeof suit.suit.setState === 'function') {
        suit.suit.setState({ oxygen: nextOxygen });
      }
      if (typeof suit.oxygen === 'number') {
        suit.oxygen = nextOxygen;
      }
    };

    return { oxygen, capacity, position, applyOxygen };
  }
}

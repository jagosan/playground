/**
 * Lunar Frontier — Spec 39 Phase 3: Subterranean Hydroponic Vats & Growth
 * Cycling (`LifeSupportHydroponics.ts`).
 *
 * Pure, dependency-free hydroponic algae-bioreactor state machine for the
 * Tier 1 habitat (Spec 39 §2.3 & §3 Phase 3):
 *
 *  - **Growth-cycle state machine** — four illuminated cultivation columns
 *    run a deterministic 180.0 s growth cycle. While powered and fed, growth
 *    progress accumulates continuously; a starving (dry) or blackout vat
 *    pauses accumulation without losing the standing crop, and a full pantry
 *    holds the harvest at the cycle boundary.
 *  - **Water consumption** — each active column draws 0.5 L/h of purified
 *    water from the vat nutrient buffer; the buffer auto-refills from an
 *    attached {@link WaterPurifier} reservoir (closed loop, duck-typed via
 *    {@link PurifierWaterSource} so this module never imports Phase 2).
 *  - **Automated item spawning** — every completed 180.0 s cycle automatically
 *    spawns 1× `SYNTHETIC_FOOD_PACK` into the colony pantry crate
 *    ({@link ColonyPantryCrate} or any duck-typed {@link PantryCrateLike}).
 *  - **Biological carbon scrubbing** — running cultures scrub CO₂ and vent
 *    O₂, keeping the habitat air fresh (accumulated telemetry).
 *  - **Bubble-aeration shimmer law** — deterministic swirl-bubble emission
 *    rate used by the `WorldScene` glass-column ParticleSystem visuals
 *    (and asserted headlessly under `NullEngine`).
 *
 * This module never imports Babylon.js, Web Audio, DOM globals or the
 * `sqlite3` driver — it runs 100 % headless under `NullEngine` harnesses
 * and inside both client and server bundles.
 */

import type { SqliteLike, Vec3 } from './BasePowerGrid.ts';

// ---------------------------------------------------------------------------
// Physical & production constants (Spec 39 §2.3 & §3 Phase 3)
// ---------------------------------------------------------------------------

/** Cultivation columns mounted in the Tier 1 chamber (Spec 39 §2.3: 4 columns). */
export const HYDROPONIC_COLUMN_COUNT = 4;

/** Electrical load per running column (kW, Spec 39 §2.3: 2.5 kW). */
export const HYDROPONIC_POWER_KW_PER_COLUMN = 2.5;

/** Purified water drawn per column per hour (L/h, Spec 39 §2.3: 0.5 L/h). */
export const HYDROPONIC_WATER_L_PER_H_PER_COLUMN = 0.5;

/** Continuous per-column water draw converted to L/s (0.5 / 3600). */
export const HYDROPONIC_WATER_L_PER_S_PER_COLUMN =
  HYDROPONIC_WATER_L_PER_H_PER_COLUMN / 3600;

/** One full growth cycle of real-time operation (s, Spec 39 §2.3: 180.0 s). */
export const GROWTH_CYCLE_S = 180.0;

/** Item id auto-spawned into the colony pantry crate on each harvest. */
export const SYNTHETIC_FOOD_PACK = 'SYNTHETIC_FOOD_PACK';

/** Nutrient water buffer capacity inside the vat manifold (L). */
export const VAT_WATER_BUFFER_CAPACITY_L = 50.0;

/** Maximum `SYNTHETIC_FOOD_PACK` stacks the colony pantry crate can hold. */
export const COLONY_PANTRY_CAPACITY = 64;

/** CO₂ scrubbed per running column-hour (kg) — biological carbon scrubber. */
export const CO2_SCRUBBED_KG_PER_H_PER_COLUMN = 0.4;

/** O₂ vented per running column-hour (kg) — photosynthetic byproduct. */
export const O2_GENERATED_KG_PER_H_PER_COLUMN = 0.29;

/** Closed-loop auto-refill rate from the purifier reservoir into the vat (L/s). */
export const HYDROPONIC_AUTO_REFILL_RATE_L_S = 5.0;

/** Baseline swirl-bubble emission per second per column at cycle start. */
export const BUBBLE_BASE_RATE_PER_S = 26;

/** Fractional emission boost added at mid-cycle peak aeration. */
export const BUBBLE_AERATION_BOOST = 0.75;

/** World-frame anchor of the Tier 1 hydroponic vat row (m, z↑; Spec 39 §2.3: Z = −15 m). */
export const HYDROPONICS_ANCHOR: Readonly<Vec3> = {
  x: 4.0,
  y: -4.0,
  z: -15.0,
} as const;

// ---------------------------------------------------------------------------
// Pure production laws
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Total electrical load of `columns` running columns (kW; 4 × 2.5 = 10 kW). */
export function hydroponicsPowerDrawKw(columns: number = HYDROPONIC_COLUMN_COUNT): number {
  const n = clamp(Math.trunc(columns), 0, 16);
  return n * HYDROPONIC_POWER_KW_PER_COLUMN;
}

/**
 * Purified water consumed by `columns` columns over exactly one full growth
 * cycle (L). Spec §2.3: 4 columns × 0.5 L/h × 180 s ⇒ 0.1 L per cycle.
 */
export function hydroponicsWaterPerCycleL(
  columns: number = HYDROPONIC_COLUMN_COUNT,
  cycleS: number = GROWTH_CYCLE_S,
): number {
  const n = clamp(Math.trunc(columns), 0, 16);
  const t = Number.isFinite(cycleS) && cycleS > 0 ? cycleS : GROWTH_CYCLE_S;
  return n * HYDROPONIC_WATER_L_PER_S_PER_COLUMN * t;
}

/**
 * Deterministic swirl-bubble aeration shimmer law (Spec 39 §3 Phase 3):
 * emission rate rises smoothly from `BUBBLE_BASE_RATE_PER_S` at cycle start
 * to `×(1 + BUBBLE_AERATION_BOOST)` at mid-cycle and back, following
 *   r(p) = R₀ · (1 + β · ½(1 − cos(2π p / T))).
 */
export function bubbleAerationRatePerSecond(
  progressS: number,
  cycleS: number = GROWTH_CYCLE_S,
): number {
  const t = Number.isFinite(progressS) && progressS > 0 ? progressS : 0;
  const T = Number.isFinite(cycleS) && cycleS > 0 ? cycleS : GROWTH_CYCLE_S;
  const p = (t % T) / T;
  return BUBBLE_BASE_RATE_PER_S * (1 + BUBBLE_AERATION_BOOST * 0.5 * (1 - Math.cos(2 * Math.PI * p)));
}

// ---------------------------------------------------------------------------
// Colony pantry crate (Spec 39 §3 Phase 3: automated item spawning target)
// ---------------------------------------------------------------------------

/** Duck-typed storage crate a hydroponics vat can auto-spawn harvests into. */
export interface PantryCrateLike {
  /** Optional capacity ceiling; defaults to the vat's `pantryCapacity`. */
  readonly capacity?: number;
  /** Add `count` of `itemType`; returns how many were accepted (capacity-clamped). */
  addItem(itemType: string, count: number): number;
  /** Current stack count of `itemType` in the crate. */
  getCount(itemType: string): number;
  /** Remove up to `count` of `itemType`; returns how many were taken. */
  takeItem(itemType: string, count: number): number;
}

/** Physical colony pantry crate sitting beside the vats (capacity-clamped). */
export class ColonyPantryCrate implements PantryCrateLike {
  private readonly items = new Map<string, number>();
  public capacity: number;

  constructor(capacity: number = COLONY_PANTRY_CAPACITY) {
    this.capacity = clamp(Math.trunc(capacity), 1, Number.MAX_SAFE_INTEGER);
  }

  /** Total units of every item type currently stowed. */
  getTotalCount(): number {
    let total = 0;
    for (const n of this.items.values()) total += n;
    return total;
  }

  addItem(itemType: string, count: number): number {
    if (typeof itemType !== 'string' || itemType.length === 0) return 0;
    const requested = Number.isFinite(count) ? Math.trunc(count) : 0;
    if (requested <= 0) return 0;
    const headroom = Math.max(0, this.capacity - this.getTotalCount());
    const accepted = Math.min(requested, headroom);
    if (accepted <= 0) return 0;
    this.items.set(itemType, (this.items.get(itemType) ?? 0) + accepted);
    return accepted;
  }

  getCount(itemType: string): number {
    return this.items.get(itemType) ?? 0;
  }

  takeItem(itemType: string, count: number): number {
    const requested = Number.isFinite(count) ? Math.trunc(count) : 0;
    if (requested <= 0) return 0;
    const have = this.items.get(itemType) ?? 0;
    const taken = Math.min(have, requested);
    if (taken <= 0) return 0;
    if (taken >= have) this.items.delete(itemType);
    else this.items.set(itemType, have - taken);
    return taken;
  }

  /** Remove everything and reset the capacity ceiling. */
  clear(capacity: number = this.capacity): void {
    this.items.clear();
    this.capacity = clamp(Math.trunc(capacity), 1, Number.MAX_SAFE_INTEGER);
  }
}

// ---------------------------------------------------------------------------
// State & telemetry interfaces
// ---------------------------------------------------------------------------

/** Growth-cycle phases of the hydroponic vat state machine (Spec 39 §3 Phase 3). */
export type HydroponicsPhase =
  /** Unpowered (blackout / offline): everything pauses, crop survives. */
  | 'idle'
  /** Powered, watered, pantry headroom: growth accumulating. */
  | 'growing'
  /** Powered but the nutrient buffer ran dry: growth paused until resupply. */
  | 'starved'
  /** Pantry crate full: harvest held at the cycle boundary. */
  | 'pantry_full';

/** Mutable per-player hydroponic vat state (persistable, JSON-safe). */
export interface HydroponicsState {
  /** Growth progress inside the current cycle (s, 0 … {@link GROWTH_CYCLE_S}). */
  growthProgressS: number;
  /** Completed 180 s growth cycles (== food packs harvested). */
  completedCycleCount: number;
  /** Active cultivation columns (0 … 16, canonical 4). */
  activeColumnCount: number;
  /** Purified water held in the vat nutrient buffer (L, ≥ 0). */
  waterBufferL: number;
  /** Nutrient buffer capacity ceiling (L, default 50 L). */
  waterBufferCapacityL: number;
  /** `SYNTHETIC_FOOD_PACK` units currently in the colony pantry crate. */
  foodPackCount: number;
  /** Pantry crate capacity ceiling (integer ≥ 1, default 64). */
  pantryCapacity: number;
  /** Lifetime total packs spawned into the pantry (never decremented). */
  totalFoodPacksSpawned: number;
  /** Lifetime CO₂ scrubbed by the cultures (kg). */
  co2ScrubbedKg: number;
  /** Lifetime O₂ vented by the cultures (kg). */
  o2GeneratedKg: number;
}

/** Fresh, empty vat state seeded with a full nutrient buffer. */
export function defaultHydroponicsState(): HydroponicsState {
  return {
    growthProgressS: 0,
    completedCycleCount: 0,
    activeColumnCount: HYDROPONIC_COLUMN_COUNT,
    waterBufferL: VAT_WATER_BUFFER_CAPACITY_L,
    waterBufferCapacityL: VAT_WATER_BUFFER_CAPACITY_L,
    foodPackCount: 0,
    pantryCapacity: COLONY_PANTRY_CAPACITY,
    totalFoodPacksSpawned: 0,
    co2ScrubbedKg: 0,
    o2GeneratedKg: 0,
  };
}

/** Structural validator for deserialized / row-loaded hydroponics state. */
export function validateHydroponicsShape(state: unknown): state is HydroponicsState {
  if (typeof state !== 'object' || state === null) return false;
  const s = state as Record<string, unknown>;
  const nums = [
    'growthProgressS',
    'completedCycleCount',
    'activeColumnCount',
    'waterBufferL',
    'waterBufferCapacityL',
    'foodPackCount',
    'pantryCapacity',
    'totalFoodPacksSpawned',
    'co2ScrubbedKg',
    'o2GeneratedKg',
  ] as const;
  for (const key of nums) {
    if (typeof s[key] !== 'number' || !Number.isFinite(s[key])) return false;
  }
  return (
    (s.growthProgressS as number) >= 0 &&
    (s.waterBufferL as number) >= 0 &&
    (s.waterBufferCapacityL as number) > 0 &&
    (s.foodPackCount as number) >= 0 &&
    (s.pantryCapacity as number) >= 1 &&
    (s.activeColumnCount as number) >= 0
  );
}

/** Per-step flow telemetry emitted by {@link LifeSupportHydroponics.update}. */
export interface HydroponicsFlow {
  /** Growth-cycle phase after this step. */
  phase: HydroponicsPhase;
  /** Whether electrical power was available this tick. */
  powered: boolean;
  /** Growth progress inside the current cycle (s). */
  growthProgressS: number;
  /** Growth progress as a 0 … 100 percentage (HUD bars). */
  growthProgressPercent: number;
  /** Growth actually accumulated this step (s; < dt when starved mid-tick). */
  growthAccumulatedThisStepS: number;
  /** Seconds until the next food pack harvest (`Infinity` when paused). */
  secondsToNextFoodPack: number;
  /** Purified water consumed from the buffer this step (L). */
  waterConsumedThisStepL: number;
  /** Water auto-refilled from the attached purifier this step (L). */
  waterRefilledThisStepL: number;
  /** Nutrient buffer level after this step (L). */
  waterBufferL: number;
  /** Packs spawned into the pantry crate this step (0 or 1 per cycle). */
  foodPacksSpawnedThisStep: number;
  /** `SYNTHETIC_FOOD_PACK` units currently in the pantry crate. */
  foodPackCount: number;
  /** Pantry crate capacity ceiling. */
  pantryCapacity: number;
  /** Completed lifetime cycles. */
  completedCycleCount: number;
  /** CO₂ scrubbed this step (kg). */
  co2ScrubbedThisStepKg: number;
  /** O₂ vented this step (kg). */
  o2GeneratedThisStepKg: number;
  /** Lifetime CO₂ scrubbed (kg). */
  co2ScrubbedKg: number;
  /** Lifetime O₂ vented (kg). */
  o2GeneratedKg: number;
  /** Electrical load this step (kW): 10 kW while growing, else 0. */
  powerDrawKw: number;
  /** Current swirl-bubble aeration rate per column (particles/s). */
  bubbleRatePerSecond: number;
  isGrowing: boolean;
  isStarved: boolean;
}

/** Minimal duck-typed purified-water source (Phase 2 `WaterPurifier` fits). */
export interface PurifierWaterSource {
  drawPurifiedWater(requestedL: number): number;
}

export interface HydroponicsOptions {
  /** Storage backend; defaults to {@link detectHydroponicsStorage}. */
  storage?: HydroponicsStorage;
  /** Player id label (defaults to `'local'`). */
  playerId?: string;
  /** Initial state overrides merged over {@link defaultHydroponicsState}. */
  initial?: Partial<HydroponicsState>;
  /** World-frame anchor of the vat row (m, z↑; default Tier 1 −15 m). */
  anchor?: Vec3;
  /** Growth cycle length override (s; default 180.0). */
  growthCycleS?: number;
  /** External pantry crate to spawn harvests into instead of the internal one. */
  pantry?: PantryCrateLike;
  /** Attach a purifier reservoir as the closed-loop water source. */
  waterSource?: PurifierWaterSource | null;
  /** Persist automatically after mutations / throttled ticks (default false). */
  autosave?: boolean;
  /** Autosave interval while autosave is enabled (seconds of sim time). */
  saveEveryS?: number;
}

export interface HydroponicsStepOptions {
  /** Whether base electrical power is available this tick (default `true`).
   * When `false` (e.g. `BasePowerGrid.isBlackout()`), growth, water draw and
   * scrubbing all pause without losing the standing crop or buffer contents. */
  powered?: boolean;
  /** Override pantry crate target for this step (e.g. a quest crate). */
  pantry?: PantryCrateLike;
}

// ---------------------------------------------------------------------------
// Client persistence (versioned save envelope + storage tag)
// ---------------------------------------------------------------------------

/** localStorage tag holding the client-side hydroponics save (no `*_KEY` name). */
export const HYDROPONICS_STORAGE_TAG = 'lunar_frontier_hydroponics';

/** Duck-typed storage contract (mirrors `WaterPurifierStorage`). */
export interface HydroponicsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** In-memory fallback used by Node / `NullEngine` smoke harnesses. */
export class InMemoryHydroponicsStorage implements HydroponicsStorage {
  readonly data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

/** Detect a usable Web Storage backend, falling back to in-memory in Node. */
export function detectHydroponicsStorage(): HydroponicsStorage {
  try {
    const probe = '__lf_hydro_probe__';
    const ws = (globalThis as { localStorage?: HydroponicsStorage }).localStorage;
    if (ws) {
      ws.setItem(probe, '1');
      ws.removeItem(probe);
      return ws;
    }
  } catch {
    /* storage blocked (private mode / Node) — fall through */
  }
  return new InMemoryHydroponicsStorage();
}

/** Versioned save envelope for the hydroponics client shard. */
export interface HydroponicsSaveEnvelope {
  version: number;
  savedAt: number;
  state: HydroponicsState;
}

export const HYDROPONICS_SAVE_VERSION = 1;

/** Serialize hydroponics state into the versioned envelope JSON. */
export function serializeHydroponicsState(state: HydroponicsState): string {
  const envelope: HydroponicsSaveEnvelope = {
    version: HYDROPONICS_SAVE_VERSION,
    savedAt: Date.now(),
    state,
  };
  return JSON.stringify(envelope);
}

/** Parse a save envelope; returns `null` for malformed / wrong-version data. */
export function deserializeHydroponicsState(raw: string): HydroponicsState | null {
  try {
    const parsed = JSON.parse(raw) as Partial<HydroponicsSaveEnvelope>;
    if (parsed?.version !== HYDROPONICS_SAVE_VERSION) return null;
    if (!validateHydroponicsShape(parsed.state)) return null;
    return parsed.state as HydroponicsState;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Server persistence (`base_hydroponics` SQLite shard)
// ---------------------------------------------------------------------------

/** Idempotent `base_hydroponics` schema migration (Spec 39 §3 Phase 3). */
export const HYDROPONICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS base_hydroponics (
    player_id TEXT PRIMARY KEY,
    growth_progress_s REAL NOT NULL DEFAULT 0,
    completed_cycle_count INTEGER NOT NULL DEFAULT 0,
    active_column_count INTEGER NOT NULL DEFAULT 4,
    water_buffer_l REAL NOT NULL DEFAULT 50,
    water_buffer_capacity_l REAL NOT NULL DEFAULT 50,
    food_pack_count INTEGER NOT NULL DEFAULT 0,
    pantry_capacity INTEGER NOT NULL DEFAULT 64,
    total_food_packs_spawned INTEGER NOT NULL DEFAULT 0,
    co2_scrubbed_kg REAL NOT NULL DEFAULT 0,
    o2_generated_kg REAL NOT NULL DEFAULT 0,
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_base_hydroponics_updated
    ON base_hydroponics (updated_at);
`;

interface HydroponicsRow {
  player_id: string;
  growth_progress_s: number;
  completed_cycle_count: number;
  active_column_count: number;
  water_buffer_l: number;
  water_buffer_capacity_l: number;
  food_pack_count: number;
  pantry_capacity: number;
  total_food_packs_spawned: number;
  co2_scrubbed_kg: number;
  o2_generated_kg: number;
  updated_at: string | null;
}

/**
 * Server-side repository for the authoritative per-player `base_hydroponics`
 * shard. Accepts any structural {@link SqliteLike} executor (`DatabaseManager`).
 */
export class HydroponicsRepository {
  constructor(private readonly db: SqliteLike) {}

  /** Apply the idempotent `base_hydroponics` table + index migration. */
  async migrate(): Promise<void> {
    await this.db.exec(HYDROPONICS_SCHEMA_SQL);
  }

  /** Upsert the player's hydroponics state; returns the persisted snapshot. */
  async saveState(playerId: string, state: HydroponicsState): Promise<HydroponicsState> {
    const now = new Date().toISOString();
    const bufferCap = clamp(state.waterBufferCapacityL, 1, Number.MAX_SAFE_INTEGER);
    const pantryCap = clamp(Math.trunc(state.pantryCapacity), 1, Number.MAX_SAFE_INTEGER);
    await this.db.run(
      `INSERT INTO base_hydroponics
         (player_id, growth_progress_s, completed_cycle_count, active_column_count,
          water_buffer_l, water_buffer_capacity_l, food_pack_count, pantry_capacity,
          total_food_packs_spawned, co2_scrubbed_kg, o2_generated_kg, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id) DO UPDATE SET
         growth_progress_s = excluded.growth_progress_s,
         completed_cycle_count = excluded.completed_cycle_count,
         active_column_count = excluded.active_column_count,
         water_buffer_l = excluded.water_buffer_l,
         water_buffer_capacity_l = excluded.water_buffer_capacity_l,
         food_pack_count = excluded.food_pack_count,
         pantry_capacity = excluded.pantry_capacity,
         total_food_packs_spawned = excluded.total_food_packs_spawned,
         co2_scrubbed_kg = excluded.co2_scrubbed_kg,
         o2_generated_kg = excluded.o2_generated_kg,
         updated_at = excluded.updated_at`,
      [
        playerId,
        clamp(state.growthProgressS, 0, GROWTH_CYCLE_S),
        clamp(Math.trunc(state.completedCycleCount), 0, Number.MAX_SAFE_INTEGER),
        clamp(Math.trunc(state.activeColumnCount), 0, 16),
        clamp(state.waterBufferL, 0, bufferCap),
        bufferCap,
        clamp(Math.trunc(state.foodPackCount), 0, pantryCap),
        pantryCap,
        clamp(Math.trunc(state.totalFoodPacksSpawned), 0, Number.MAX_SAFE_INTEGER),
        clamp(state.co2ScrubbedKg, 0, Number.MAX_SAFE_INTEGER),
        clamp(state.o2GeneratedKg, 0, Number.MAX_SAFE_INTEGER),
        now,
      ],
    );
    const persisted = await this.getState(playerId);
    if (persisted === undefined) {
      throw new Error(`HydroponicsRepository: upsert did not persist state for "${playerId}".`);
    }
    return persisted;
  }

  /** Load the player's hydroponics state; `undefined` if no row exists yet. */
  async getState(playerId: string): Promise<HydroponicsState | undefined> {
    const row = await this.db.get<HydroponicsRow>(
      `SELECT player_id, growth_progress_s, completed_cycle_count, active_column_count,
              water_buffer_l, water_buffer_capacity_l, food_pack_count, pantry_capacity,
              total_food_packs_spawned, co2_scrubbed_kg, o2_generated_kg, updated_at
         FROM base_hydroponics WHERE player_id = ?`,
      [playerId],
    );
    if (row === undefined) return undefined;
    const bufferCap = clamp(row.water_buffer_capacity_l, 1, Number.MAX_SAFE_INTEGER);
    const pantryCap = clamp(Math.trunc(row.pantry_capacity), 1, Number.MAX_SAFE_INTEGER);
    return {
      growthProgressS: clamp(row.growth_progress_s, 0, GROWTH_CYCLE_S),
      completedCycleCount: clamp(Math.trunc(row.completed_cycle_count), 0, Number.MAX_SAFE_INTEGER),
      activeColumnCount: clamp(Math.trunc(row.active_column_count), 0, 16),
      waterBufferL: clamp(row.water_buffer_l, 0, bufferCap),
      waterBufferCapacityL: bufferCap,
      foodPackCount: clamp(Math.trunc(row.food_pack_count), 0, pantryCap),
      pantryCapacity: pantryCap,
      totalFoodPacksSpawned: clamp(Math.trunc(row.total_food_packs_spawned), 0, Number.MAX_SAFE_INTEGER),
      co2ScrubbedKg: clamp(row.co2_scrubbed_kg, 0, Number.MAX_SAFE_INTEGER),
      o2GeneratedKg: clamp(row.o2_generated_kg, 0, Number.MAX_SAFE_INTEGER),
    };
  }

  /** Delete the player's hydroponics row; returns the number of rows removed. */
  async deleteState(playerId: string): Promise<number> {
    const res = await this.db.run('DELETE FROM base_hydroponics WHERE player_id = ?', [playerId]);
    return res.changes;
  }
}

// ---------------------------------------------------------------------------
// Hydroponics engine (Spec 39 §2.3 & §3 Phase 3 growth-cycle state machine)
// ---------------------------------------------------------------------------

/**
 * Subterranean hydroponic algae-bioreactor state machine (Spec 39 §2.3 &
 * §3 Phase 3). Advance with {@link update} each frame; harvests spawn
 * automatically into the colony pantry crate every 180.0 s of fed, powered
 * operation (acceptance gate: 1 cycle ⇒ water down, `foodPackCount` +1).
 */
export class LifeSupportHydroponics {
  private readonly storage: HydroponicsStorage;
  readonly playerId: string;
  private readonly autosave: boolean;
  private readonly saveEveryS: number;
  private readonly cycleS: number;
  private anchor: Vec3;
  private externalPantry: PantryCrateLike | null;
  private waterSource: PurifierWaterSource | null;
  private readonly crate: ColonyPantryCrate;
  private state: HydroponicsState;
  private phase: HydroponicsPhase = 'idle';
  private lastFlow: HydroponicsFlow | null = null;
  private sinceLastSave = 0;

  constructor(options: HydroponicsOptions = {}) {
    this.storage = options.storage ?? detectHydroponicsStorage();
    this.playerId = typeof options.playerId === 'string' && options.playerId.length > 0
      ? options.playerId
      : 'local';
    this.autosave = options.autosave ?? false;
    this.saveEveryS = Number.isFinite(options.saveEveryS) && (options.saveEveryS as number) > 0
      ? (options.saveEveryS as number)
      : 30;
    this.cycleS = Number.isFinite(options.growthCycleS) && (options.growthCycleS as number) > 0
      ? (options.growthCycleS as number)
      : GROWTH_CYCLE_S;
    this.anchor = {
      x: options.anchor?.x ?? HYDROPONICS_ANCHOR.x,
      y: options.anchor?.y ?? HYDROPONICS_ANCHOR.y,
      z: options.anchor?.z ?? HYDROPONICS_ANCHOR.z,
    };
    this.externalPantry = options.pantry ?? null;
    this.waterSource = options.waterSource ?? null;

    const base = { ...defaultHydroponicsState(), ...(options.initial ?? {}) };
    this.state = base;
    this.crate = new ColonyPantryCrate(base.pantryCapacity);
    // Seed the pantry crate from the (possibly restored) food pack count.
    const seed = clamp(Math.trunc(this.state.foodPackCount), 0, this.crate.capacity);
    if (seed > 0) this.crate.addItem(SYNTHETIC_FOOD_PACK, seed);
    this.state.foodPackCount = this.crate.getCount(SYNTHETIC_FOOD_PACK);
    this.clampState();
  }

  // -- persistence -----------------------------------------------------------

  /** Load the client save envelope; returns true when a save was restored. */
  load(): boolean {
    const raw = this.storage.getItem(HYDROPONICS_STORAGE_TAG);
    if (raw === null) return false;
    const restored = deserializeHydroponicsState(raw);
    if (restored === null) return false;
    this.applyState(restored);
    return true;
  }

  /** Persist the current state into the versioned client envelope. */
  save(): void {
    this.storage.setItem(HYDROPONICS_STORAGE_TAG, serializeHydroponicsState(this.getState()));
    this.sinceLastSave = 0;
  }

  /** Reset to a fresh vat (empty pantry, full nutrient buffer). */
  reset(): void {
    this.applyState(defaultHydroponicsState());
  }

  // -- state accessors -------------------------------------------------------

  /** Snapshot of the current vat state (crate counts synced, clamped). */
  getState(): HydroponicsState {
    return { ...this.state, foodPackCount: this.getFoodPackCount() };
  }

  getPhase(): HydroponicsPhase {
    return this.phase;
  }

  getGrowthProgressS(): number {
    return this.state.growthProgressS;
  }

  getGrowthProgressPercent(): number {
    return clamp((this.state.growthProgressS / this.cycleS) * 100, 0, 100);
  }

  getCompletedCycleCount(): number {
    return this.state.completedCycleCount;
  }

  getWaterBufferL(): number {
    return this.state.waterBufferL;
  }

  getWaterBufferCapacityL(): number {
    return this.state.waterBufferCapacityL;
  }

  /** `SYNTHETIC_FOOD_PACK` units currently in the pantry crate target. */
  getFoodPackCount(): number {
    return this.pantry().getCount(SYNTHETIC_FOOD_PACK);
  }

  getPantryCapacity(): number {
    return this.pantry().capacity ?? this.state.pantryCapacity;
  }

  /** The internal colony pantry crate (regardless of spawn redirection). */
  getColonyPantryCrate(): ColonyPantryCrate {
    return this.crate;
  }

  getAnchor(): Vec3 {
    return { ...this.anchor };
  }

  setAnchor(anchor: Vec3): void {
    if (
      typeof anchor === 'object' &&
      anchor !== null &&
      Number.isFinite(anchor.x) &&
      Number.isFinite(anchor.y) &&
      Number.isFinite(anchor.z)
    ) {
      this.anchor = { x: anchor.x, y: anchor.y, z: anchor.z };
    }
  }

  /** Current swirl-bubble shimmer rate per column (particles/s). */
  getBubbleAerationRate(): number {
    return bubbleAerationRatePerSecond(this.state.growthProgressS, this.cycleS);
  }

  /** Attach a purified-water source (Phase 2 `WaterPurifier`), or `null`. */
  attachWaterSupply(source: PurifierWaterSource | null): void {
    this.waterSource = source ?? null;
  }

  /** Redirect harvest spawning to an external crate (`null` ⇒ internal). */
  setPantryTarget(pantry: PantryCrateLike | null): void {
    this.externalPantry = pantry ?? null;
  }

  /** Set the active column count (clamped 0 … 16; spec-canonical 4). */
  setActiveColumnCount(columns: number): number {
    this.state.activeColumnCount = clamp(Math.trunc(columns), 0, 16);
    this.afterMutation();
    return this.state.activeColumnCount;
  }

  /** Pour purified water straight into the vat nutrient buffer (L added). */
  supplyWater(liters: number): number {
    if (!Number.isFinite(liters) || liters <= 0) return 0;
    const headroom = Math.max(0, this.state.waterBufferCapacityL - this.state.waterBufferL);
    const added = Math.min(liters, headroom);
    this.state.waterBufferL += added;
    this.afterMutation();
    return added;
  }

  /** Retrieve packs of synthetic food from the pantry crate (0 … available). */
  takeFoodPacks(count: number): number {
    const taken = this.pantry().takeItem(SYNTHETIC_FOOD_PACK, count);
    this.afterMutation();
    return taken;
  }

  /** Last computed flow telemetry (recomputed live if never stepped). */
  peekFlow(): HydroponicsFlow {
    if (this.lastFlow !== null) return this.lastFlow;
    return this.computeFlow(0, 0, 0, 0, 0, 0, true);
  }

  // -- per-frame update tick -------------------------------------------------

  /**
   * Advance the hydroponic vats by `dtSeconds` (Spec 39 §2.3 & §3 Phase 3):
   *
   *  1. When powered, auto-refill the nutrient buffer from the attached
   *     purifier source at {@link HYDROPONIC_AUTO_REFILL_RATE_L_S}.
   *  2. Consume 0.5 L/h per active column from the buffer; a shortfall marks
   *     the vat `starved` and growth accrues only for the watered fraction.
   *  3. Accumulate growth, CO₂ scrubbing and O₂ venting while growing.
   *  4. Roll the 180 s cycle and auto-spawn 1× `SYNTHETIC_FOOD_PACK` into the
   *     colony pantry crate per completed cycle (held at the boundary when
   *     the pantry is full).
   *
   * Unpowered (`powered: false`) ticks pause everything without losing the
   * standing crop or the nutrient buffer.
   */
  update(dtSeconds: number, options: HydroponicsStepOptions = {}): HydroponicsFlow {
    const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const powered = options.powered ?? true;

    let refilledL = 0;
    let consumedL = 0;
    let growthS = 0;
    let spawned = 0;
    let co2Kg = 0;
    let o2Kg = 0;

    if (safeDt > 0 && powered) {
      // 1. Closed-loop auto-refill from the purifier reservoir.
      const bufferHeadroom = Math.max(0, this.state.waterBufferCapacityL - this.state.waterBufferL);
      if (this.waterSource !== null && bufferHeadroom > 0) {
        const wanted = Math.min(bufferHeadroom, HYDROPONIC_AUTO_REFILL_RATE_L_S * safeDt);
        if (wanted > 0) {
          const drawn = this.waterSource.drawPurifiedWater(wanted);
          refilledL = clamp(drawn, 0, wanted);
          this.state.waterBufferL += refilledL;
        }
      }

      // 2. Water consumption: 0.5 L/h per active column.
      const columns = this.state.activeColumnCount;
      const demandL = columns * HYDROPONIC_WATER_L_PER_S_PER_COLUMN * safeDt;
      const availableL = this.state.waterBufferL;
      consumedL = Math.min(availableL, demandL);
      this.state.waterBufferL = availableL - consumedL;
      const fedFraction = demandL > 0 ? consumedL / demandL : 1;
      const starved = fedFraction < 1;

      // Pantry-full harvest hold.
      const pantry = options.pantry ?? this.pantry();
      const pantryCap = pantry.capacity ?? this.state.pantryCapacity;
      const pantryFull = pantry.getCount(SYNTHETIC_FOOD_PACK) >= pantryCap;

      // 3. Growth accumulation for the watered fraction while pantry has headroom.
      if (fedFraction > 0 && !pantryFull) {
        growthS = safeDt * fedFraction;
        const hours = growthS / 3600;
        co2Kg = columns * CO2_SCRUBBED_KG_PER_H_PER_COLUMN * hours;
        o2Kg = columns * O2_GENERATED_KG_PER_H_PER_COLUMN * hours;
        this.state.co2ScrubbedKg += co2Kg;
        this.state.o2GeneratedKg += o2Kg;
        this.state.growthProgressS += growthS;
      } else if (fedFraction > 0 && pantryFull) {
        // Scrubbing continues (life support keeps breathing), growth holds.
        const hours = (safeDt * fedFraction) / 3600;
        co2Kg = columns * CO2_SCRUBBED_KG_PER_H_PER_COLUMN * hours;
        o2Kg = columns * O2_GENERATED_KG_PER_H_PER_COLUMN * hours;
        this.state.co2ScrubbedKg += co2Kg;
        this.state.o2GeneratedKg += o2Kg;
      }

      // 4. Cycle rollover → automatic pantry spawning.
      let harvestRejected = false;
      while (this.state.growthProgressS >= this.cycleS) {
        const accepted = pantry.addItem(SYNTHETIC_FOOD_PACK, 1);
        if (accepted <= 0) {
          // Crate full: hold the harvest at the cycle boundary.
          this.state.growthProgressS = this.cycleS - 1e-9;
          harvestRejected = true;
          break;
        }
        this.state.growthProgressS -= this.cycleS;
        this.state.completedCycleCount += 1;
        this.state.totalFoodPacksSpawned += 1;
        spawned += 1;
      }

      // Phase derivation (watered partial ticks read as starved).
      this.phase = starved
        ? 'starved'
        : pantryFull || harvestRejected
          ? 'pantry_full'
          : 'growing';
    } else if (safeDt > 0) {
      this.phase = 'idle';
    }
    // safeDt == 0 keeps the phase (pure telemetry peek).

    const flow = this.computeFlow(growthS, consumedL, refilledL, spawned, co2Kg, o2Kg, powered);
    this.lastFlow = flow;

    if (this.autosave && safeDt > 0) {
      this.sinceLastSave += safeDt;
      if (this.sinceLastSave >= this.saveEveryS) this.save();
    }

    return flow;
  }

  // -- internals -------------------------------------------------------------

  private pantry(): PantryCrateLike {
    return this.externalPantry ?? this.crate;
  }

  private clampState(): void {
    const cap = clamp(this.state.waterBufferCapacityL, 1, Number.MAX_SAFE_INTEGER);
    this.state.waterBufferCapacityL = cap;
    this.state.waterBufferL = clamp(this.state.waterBufferL, 0, cap);
    this.state.growthProgressS = clamp(this.state.growthProgressS, 0, this.cycleS);
    this.state.activeColumnCount = clamp(Math.trunc(this.state.activeColumnCount), 0, 16);
    const pantryCap = clamp(Math.trunc(this.state.pantryCapacity), 1, Number.MAX_SAFE_INTEGER);
    this.state.pantryCapacity = pantryCap;
    if (this.externalPantry === null) this.crate.capacity = pantryCap;
  }

  /** Adopt a full state snapshot (load / reset), re-seeding the pantry crate. */
  private applyState(next: HydroponicsState): void {
    this.state = { ...next };
    this.clampState();
    if (this.externalPantry === null) {
      this.crate.clear(this.state.pantryCapacity);
      const seed = clamp(Math.trunc(this.state.foodPackCount), 0, this.state.pantryCapacity);
      if (seed > 0) this.crate.addItem(SYNTHETIC_FOOD_PACK, seed);
    }
    this.phase = 'idle';
    this.lastFlow = null;
  }

  private afterMutation(): void {
    const prev = this.lastFlow;
    this.lastFlow = this.computeFlow(
      prev?.growthAccumulatedThisStepS ?? 0,
      prev?.waterConsumedThisStepL ?? 0,
      prev?.waterRefilledThisStepL ?? 0,
      prev?.foodPacksSpawnedThisStep ?? 0,
      prev?.co2ScrubbedThisStepKg ?? 0,
      prev?.o2GeneratedThisStepKg ?? 0,
      prev?.powered ?? true,
    );
  }

  private computeFlow(
    growthAccumulatedThisStepS: number,
    waterConsumedThisStepL: number,
    waterRefilledThisStepL: number,
    foodPacksSpawnedThisStep: number,
    co2ScrubbedThisStepKg: number,
    o2GeneratedThisStepKg: number,
    powered: boolean,
  ): HydroponicsFlow {
    const isGrowing = this.phase === 'growing' && powered;
    const isStarved = this.phase === 'starved' && powered;
    const paused = !isGrowing;
    return {
      phase: this.phase,
      powered,
      growthProgressS: this.state.growthProgressS,
      growthProgressPercent: this.getGrowthProgressPercent(),
      growthAccumulatedThisStepS,
      secondsToNextFoodPack: paused
        ? Number.POSITIVE_INFINITY
        : Math.max(0, this.cycleS - this.state.growthProgressS),
      waterConsumedThisStepL,
      waterRefilledThisStepL,
      waterBufferL: this.state.waterBufferL,
      foodPacksSpawnedThisStep,
      foodPackCount: this.getFoodPackCount(),
      pantryCapacity: this.getPantryCapacity(),
      completedCycleCount: this.state.completedCycleCount,
      co2ScrubbedThisStepKg,
      o2GeneratedThisStepKg,
      co2ScrubbedKg: this.state.co2ScrubbedKg,
      o2GeneratedKg: this.state.o2GeneratedKg,
      powerDrawKw: isGrowing ? hydroponicsPowerDrawKw(this.state.activeColumnCount) : 0,
      bubbleRatePerSecond: this.getBubbleAerationRate(),
      isGrowing,
      isStarved,
    };
  }
}

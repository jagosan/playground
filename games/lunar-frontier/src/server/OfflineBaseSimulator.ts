/**
 * Lunar Frontier — Spec 48 Phase 2: 24/7 Macro-Simulator & Restart Catch-Up
 * (`OfflineBaseSimulator.ts`).
 *
 * Pure, dependency-free server-side colony automation for every persistent
 * `player_base` (Spec 48 §2.2):
 *
 *  - **1 Hz macro pass** — runs on `LunarServer` independently of the 20 Hz
 *    movement tick, for every registered base *regardless* of whether the
 *    owner currently holds an active WebSocket connection.
 *  - **Lunar sun model** — a deterministic equatorial sun vector
 *    L_sun(t) over the 29.53-day synodic day drives each `solar_array`
 *    through the real {@link BasePowerGrid} tracker slew + cosine-cosine
 *    generation law (P_gen = N · P_peak · max(0, n·L) · η).
 *  - **Battery state of charge** — ΔE = (P_gen − P_load)·Δt integrated on
 *    {@link BasePowerGrid}, clamped to [0, E_cap], with the emergency
 *    blackout flag gating every powered consumer (purifier, hydroponics,
 *    smelter pause without losing standing contents).
 *  - **Production queues** — `WaterPurifier` distillation/electrolysis,
 *    `LifeSupportHydroponics` growth cycles (SYNTHETIC_FOOD_PACK) and the
 *    regolith smelter advance in bounded steps; solid outputs (food packs,
 *    smelted metal, slag, bottled LOX cylinders) are deposited into the
 *    base's `storage_hopper` inventory.
 *  - **Restart catch-up** — each pass computes Δt_downtime = t_now −
 *    last_sim_ts (per base, oldest module row wins) and fast-integrates in
 *    bounded 60 s steps capped at {@link DEFAULT_MAX_CATCHUP_S}, so even a
 *    server restart preserves continuous production (Spec 48 §2.2).
 *
 * This module never imports Babylon.js, Web Audio, DOM globals or the
 * `sqlite3` driver — it runs 100 % headless under NullEngine harnesses and
 * inside the Node server bundle. Persistence goes through the structural
 * {@link OfflineSimDatabase} (satisfied by `DatabaseManager`); every
 * database import here is `import type` only.
 *
 * State ownership — `base_modules.state_json` shapes are owned by Phase 2:
 *  - first `solar_array` (else first `battery_vault`, else first module of
 *    any kind) is the **power anchor**: versioned {@link PowerGridState}
 *    envelope (installed arrays, battery cells, SoC kWh, aggregate load).
 *  - `water_purifier`: versioned {@link WaterPurifierState} envelope.
 *  - `hydroponic_vat`: versioned {@link HydroponicsState} envelope.
 *  - `regolith_smelter`: {@link SmelterState} JSON.
 *  - `storage_hopper`: {@link StorageHopperState} JSON.
 *  - `core_shaft` / `garage_bay` / extra power modules: not simulated in
 *    Phase 2 (pass-through; only `last_sim_ts` is refreshed each pass).
 *
 * Usage:
 *   const sim = new OfflineBaseSimulator(db, { intervalSeconds: 1 });
 *   sim.start();                       // boot catch-up pass + 1 Hz loop
 *   const report = await sim.tick();   // force a pass (tests / tools)
 *   sim.stop();
 */

import {
  BasePowerGrid,
  deserializePowerGridState,
  serializePowerGridState,
  type PowerGridState,
  type Vec3,
} from '../base/BasePowerGrid.ts';
import {
  deserializeWaterPurifierState,
  serializeWaterPurifierState,
  WaterPurifier,
  type WaterPurifierState,
} from '../base/WaterPurifier.ts';
import {
  deserializeHydroponicsState,
  hydroponicsPowerDrawKw,
  LifeSupportHydroponics,
  serializeHydroponicsState,
  SYNTHETIC_FOOD_PACK,
  type HydroponicsState,
  type PantryCrateLike,
} from '../base/LifeSupportHydroponics.ts';

import type {
  BaseModuleRow,
  BaseModuleUpdate,
  PlayerBaseRow,
} from '../database';

// ---------------------------------------------------------------------------
// Timing & catch-up bounds (Spec 48 §2.2)
// ---------------------------------------------------------------------------

/** Default macro-simulation cadence: 1 Hz (Spec 48 §2.2). */
export const DEFAULT_BASE_SIM_INTERVAL_S = 1;

/**
 * Default cap on a single bounded catch-up integration (s): 7 days. A shard
 * that was down longer than this resumes production from the cap rather
 * than fast-forwarding an unbounded wall of steps.
 */
export const DEFAULT_MAX_CATCHUP_S = 7 * 24 * 3600; // 604_800 s

/** Bounded fast-integration step for catch-up passes (s, Spec 48 §2.2). */
export const DEFAULT_CATCHUP_STEP_S = 60;

/** Minimum offline gap (s) that earns an `OFFLINE_CATCHUP` activity event. */
export const CATCHUP_EVENT_MIN_S = 5;

// ---------------------------------------------------------------------------
// Deterministic lunar sun model (Spec 48 §2.2: L_sun(t))
// ---------------------------------------------------------------------------

/**
 * One lunar solar day — the synodic month, 29.530588 Earth days in seconds.
 * An equatorial base sees ~14.77 days of continuous daylight followed by
 * ~14.77 days of night per cycle.
 */
export const LUNAR_SYNODIC_DAY_S = 2_551_442.816;

/**
 * Solar elevation at local noon for the equatorial Touchdown Alpha site
 * (rad ≈ 87.5° — the sun passes near zenith at the lunar equator).
 */
export const LUNAR_SOLAR_NOON_ELEVATION_RAD = (87.5 * Math.PI) / 180;

/** Normalized phase of the lunar day at `epochMs` ∈ [0, 2π). */
function lunarDayPhase(epochMs: number): number {
  if (!Number.isFinite(epochMs)) return 0;
  const seconds = epochMs / 1000;
  const phase = ((seconds % LUNAR_SYNODIC_DAY_S) + LUNAR_SYNODIC_DAY_S) % LUNAR_SYNODIC_DAY_S;
  return (phase / LUNAR_SYNODIC_DAY_S) * 2 * Math.PI;
}

/**
 * Solar elevation angle (rad, world frame z↑) of the deterministic lunar
 * sun at `epochMs`: positive above the horizon (lunar day), negative at
 * night. Pure — no scene graph, no DOM.
 */
export function lunarSunElevationRad(epochMs: number): number {
  return LUNAR_SOLAR_NOON_ELEVATION_RAD * Math.sin(lunarDayPhase(epochMs));
}

/**
 * Unit sun direction vector L_sun(t) in the world frame (metres, z↑) —
 * the same convention {@link BasePowerGrid.update} consumes. The azimuth
 * sweeps once per synodic day while the elevation oscillates through the
 * 29.53-day day/night cycle.
 */
export function lunarSunDirectionAt(epochMs: number): Vec3 {
  const phase = lunarDayPhase(epochMs);
  const elevation = LUNAR_SOLAR_NOON_ELEVATION_RAD * Math.sin(phase);
  const cosElev = Math.cos(elevation);
  return {
    x: cosElev * Math.cos(phase),
    y: cosElev * Math.sin(phase),
    z: Math.sin(elevation),
  };
}

// ---------------------------------------------------------------------------
// Storage hopper inventory (Phase 2 owns the `state_json` shape)
// ---------------------------------------------------------------------------

/** Bulk solid inventory a base's `storage_hopper` module accumulates. */
export interface StorageHopperState {
  /** Raw mined regolith feedstock (kg, ≥ 0). */
  regolithKg: number;
  /** Permafrost ice chunks staged for the purifier (kg, ≥ 0). */
  iceKg: number;
  /** Smelting byproduct dregs (kg, ≥ 0). */
  slagKg: number;
  /** Smelted metal stock (kg, ≥ 0). */
  metalKg: number;
  /** `SYNTHETIC_FOOD_PACK` units harvested by the hydroponic vats. */
  foodPacks: number;
  /** Full 8.0 kg `LOX_CYLINDER` canisters bottled by the purifiers. */
  loxCylinders: number;
}

/** Food-pack ceiling of the hopper larder (integer units). */
export const HOPPER_FOOD_CAPACITY = 256;

/** Fresh, empty hopper. */
export function defaultStorageHopperState(): StorageHopperState {
  return { regolithKg: 0, iceKg: 0, slagKg: 0, metalKg: 0, foodPacks: 0, loxCylinders: 0 };
}

/** Runtime shape check for deserialized / row-loaded hopper state (never throws). */
export function validateStorageHopperShape(state: unknown): state is StorageHopperState {
  if (typeof state !== 'object' || state === null) return false;
  const s = state as Partial<StorageHopperState>;
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const integer = (v: unknown): v is number => finite(v) && Number.isInteger(v);
  return (
    finite(s.regolithKg) &&
    finite(s.iceKg) &&
    finite(s.slagKg) &&
    finite(s.metalKg) &&
    integer(s.foodPacks) &&
    integer(s.loxCylinders)
  );
}

// ---------------------------------------------------------------------------
// Regolith smelter (pure queue model — no Babylon dependency unlike the
// client-side CoreMiningRig; the smelter is a server-owned production queue)
// ---------------------------------------------------------------------------

/** Mutable smelter queue state persisted in `state_json`. */
export interface SmelterState {
  /** Whether the furnace is online (running); paused furnaces consume nothing. */
  running: boolean;
  /** Cumulative regolith processed (kg). */
  processedRegolithKg: number;
  /** Cumulative metal deposited (kg). */
  producedMetalKg: number;
  /** Cumulative slag deposited (kg). */
  producedSlagKg: number;
}

/** Electrical draw of one running smelter (kW). */
export const SMELTER_POWER_KW = 6.0;

/** Tier-1 feed rate: regolith intake (kg/s). */
export const SMELTER_TIER1_FEED_KG_S = 0.25;

/** Additional feed rate per smelter tier above 1 (kg/s per tier). */
export const SMELTER_EXTRA_TIER_FEED_KG_S = 0.15;

/** Metal yield per kg of smelted regolith (kg/kg). */
export const SMELTER_METAL_YIELD_PER_KG = 0.35;

/** Slag yield per kg of smelted regolith (kg/kg); the remainder is volatiles loss. */
export const SMELTER_SLAG_YIELD_PER_KG = 0.58;

/** Feed rate of a smelter at `tier` (kg/s, tier clamped ≥ 1). */
export function smelterFeedRateKgS(tier: number): number {
  const t = Number.isFinite(tier) ? Math.max(1, Math.trunc(tier)) : 1;
  return SMELTER_TIER1_FEED_KG_S + (t - 1) * SMELTER_EXTRA_TIER_FEED_KG_S;
}

/** Fresh, idle-but-online smelter queue. */
export function defaultSmelterState(): SmelterState {
  return { running: true, processedRegolithKg: 0, producedMetalKg: 0, producedSlagKg: 0 };
}

/** Runtime shape check for deserialized smelter state (never throws). */
export function validateSmelterShape(state: unknown): state is SmelterState {
  if (typeof state !== 'object' || state === null) return false;
  const s = state as Partial<SmelterState>;
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  return (
    typeof s.running === 'boolean' &&
    finite(s.processedRegolithKg) &&
    finite(s.producedMetalKg) &&
    finite(s.producedSlagKg)
  );
}

/** Deposits produced by one smelter step (kg). */
export interface SmelterStepResult {
  consumedKg: number;
  metalKg: number;
  slagKg: number;
}

/**
 * Advance one smelter queue by `dtSeconds`: consumes up to
 * `smelterFeedRateKgS(tier) · dt` of the available hopper regolith and
 * mutates `state` with the cumulative totals. Returns the deposits for the
 * caller to add into the hopper. No-ops when unpowered, paused, out of
 * feedstock, or for non-positive dt.
 */
export function stepSmelter(
  state: SmelterState,
  tier: number,
  availableRegolithKg: number,
  powered: boolean,
  dtSeconds: number,
): SmelterStepResult {
  const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
  const available = Number.isFinite(availableRegolithKg) ? Math.max(0, availableRegolithKg) : 0;
  if (!state.running || !powered || safeDt <= 0 || available <= 0) {
    return { consumedKg: 0, metalKg: 0, slagKg: 0 };
  }
  const consumed = Math.min(smelterFeedRateKgS(tier) * safeDt, available);
  const metal = consumed * SMELTER_METAL_YIELD_PER_KG;
  const slag = consumed * SMELTER_SLAG_YIELD_PER_KG;
  state.processedRegolithKg += consumed;
  state.producedMetalKg += metal;
  state.producedSlagKg += slag;
  return { consumedKg: consumed, metalKg: metal, slagKg: slag };
}

// ---------------------------------------------------------------------------
// Colony energy budget constants
// ---------------------------------------------------------------------------

/** Constant life-support / comms standby draw folded into every base bus (kW). */
export const BASE_STANDBY_LOAD_KW = 1.5;

/**
 * Potable-water floor (L) the purifiers keep for the hydroponic closed loop
 * before surplus is split into LOX + H₂ by electrolysis.
 */
export const PURIFIER_ELECTROLYSIS_WATER_FLOOR_L = 200;

/** Battery cells contributed by one `battery_vault` module of `tier`. */
export function batteryCellsForVaultTier(tier: number): number {
  return Number.isFinite(tier) ? Math.max(1, Math.trunc(tier)) : 1;
}

// ---------------------------------------------------------------------------
// Structural persistence contract (DatabaseManager satisfies this)
// ---------------------------------------------------------------------------

/**
 * Minimal database surface the macro-simulator needs. Kept structural (and
 * `import type`-only) so the simulator stays free of the `sqlite3` driver
 * and unit tests can inject an in-memory fake.
 */
export interface OfflineSimDatabase {
  listBases(): Promise<PlayerBaseRow[]>;
  listBaseModules(baseId?: string): Promise<BaseModuleRow[]>;
  updateBaseModule(moduleId: string, updates: BaseModuleUpdate): Promise<number>;
}

// ---------------------------------------------------------------------------
// Activity events ("While You Were Away" feed, Spec 48 §2.1)
// ---------------------------------------------------------------------------

/** Telemetry event types the macro-simulator emits. */
export type SimActivityEventType =
  | 'OFFLINE_CATCHUP'
  | 'BASE_BLACKOUT'
  | 'BASE_POWER_RESTORED';

/** One colony telemetry event for the `activity_logs` feed. */
export interface SimActivityEvent {
  type: SimActivityEventType;
  /** Base owner player id (activity feed is player-scoped). */
  playerId: string;
  baseId: string;
  summary: string;
  /** Structured delta payload (persisted as `delta_json`). */
  delta: Record<string, number | boolean | string>;
  /** Epoch millis. */
  ts: number;
}

// ---------------------------------------------------------------------------
// Public report types
// ---------------------------------------------------------------------------

/** Per-base snapshot produced by one simulation pass (or {@link OfflineBaseSimulator.peek}). */
export interface BaseSimReport {
  baseId: string;
  ownerId: string;
  /** Offline/wall-clock seconds integrated by this pass (clamped, ≥ 0). */
  simulatedSeconds: number;
  /** Bounded fast-integration steps executed (0 when nothing to advance). */
  stepCount: number;
  /** Photovoltaic generation at the end of the pass (kW). */
  pGenKw: number;
  /** Aggregate bus demand at the end of the pass (kW). */
  loadKw: number;
  /** Battery state of charge (kWh). */
  socKwh: number;
  /** Vault capacity E_cap = N_cells × 250 kWh. */
  capacityKwh: number;
  /** Emergency blackout: vault empty while demand exceeds generation. */
  isBlackout: boolean;
  /** Hopper inventory after the pass (copy). */
  hopper: StorageHopperState;
  /** Activity events emitted by this pass. */
  events: SimActivityEventType[];
}

/** Result of one full 1 Hz pass over every registered base. */
export interface OfflineSimTickReport {
  /** Epoch millis the pass integrated towards. */
  nowMs: number;
  /** One report per base present in the database at pass start. */
  bases: BaseSimReport[];
}

// ---------------------------------------------------------------------------
// Simulator options
// ---------------------------------------------------------------------------

/** Construction options for {@link OfflineBaseSimulator}. */
export interface OfflineBaseSimulatorOptions {
  /** Clock source (default `Date.now`). Tests inject a controlled clock. */
  clock?: { nowMs(): number };
  /** Macro-pass cadence in seconds (default 1; ≤ 0 disables the timer — manual `tick()` only). */
  intervalSeconds?: number;
  /** Cap on one bounded catch-up integration in seconds (default {@link DEFAULT_MAX_CATCHUP_S}). */
  maxCatchupSeconds?: number;
  /** Bounded fast-integration step for catch-up (default {@link DEFAULT_CATCHUP_STEP_S}). */
  catchupStepSeconds?: number;
  /**
   * Fired after a base's simulated state is persisted and the base had
   * noteworthy events (catch-up / blackout transitions). `LunarServer`
   * maps this to a durable `base_updated` fan-out.
   */
  onBaseUpdated?: (baseId: string) => void | Promise<void>;
  /** Fired (and awaited) for each activity event after persistence. */
  onActivity?: (event: SimActivityEvent) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Internal per-base instance
// ---------------------------------------------------------------------------

interface PurifierSlot {
  moduleId: string;
  purifier: WaterPurifier;
}

interface HydroponicsSlot {
  moduleId: string;
  hydro: LifeSupportHydroponics;
}

interface SmelterSlot {
  moduleId: string;
  tier: number;
  state: SmelterState;
}

/** Live in-memory simulation state for one persistent base. */
interface BaseColonyInstance {
  baseId: string;
  ownerId: string;
  /** Structural + state fingerprint of the module rows this instance was built from. */
  fingerprint: string;
  grid: BasePowerGrid | null;
  /** Module row holding the versioned {@link PowerGridState} envelope. */
  powerAnchorModuleId: string | null;
  purifiers: PurifierSlot[];
  hydroponics: HydroponicsSlot[];
  smelters: SmelterSlot[];
  hopper: StorageHopperState;
  hopperModuleId: string | null;
  /** Blackout flag at the end of the previous pass (edge-detection for events). */
  wasBlackout: boolean;
  /** Aggregate load (kW) fed to the grid at the start of the next step. */
  nextLoadKw: number;
}

/**
 * Pantry adapter bridging a hydroponic vat's automatic harvest spawning into
 * the base's `storage_hopper` food-pack stock (duck-typed `PantryCrateLike`).
 */
class HopperPantryAdapter implements PantryCrateLike {
  constructor(private readonly hopper: StorageHopperState) {}

  get capacity(): number {
    return HOPPER_FOOD_CAPACITY;
  }

  addItem(itemType: string, count: number): number {
    if (itemType !== SYNTHETIC_FOOD_PACK) return 0;
    const requested = Number.isFinite(count) ? Math.trunc(count) : 0;
    if (requested <= 0) return 0;
    const headroom = Math.max(0, this.capacity - this.hopper.foodPacks);
    const accepted = Math.min(requested, headroom);
    this.hopper.foodPacks += accepted;
    return accepted;
  }

  getCount(itemType: string): number {
    return itemType === SYNTHETIC_FOOD_PACK ? this.hopper.foodPacks : 0;
  }

  takeItem(itemType: string, count: number): number {
    if (itemType !== SYNTHETIC_FOOD_PACK) return 0;
    const requested = Number.isFinite(count) ? Math.trunc(count) : 0;
    const taken = Math.min(requested, this.hopper.foodPacks);
    this.hopper.foodPacks -= taken;
    return taken;
  }
}

// ---------------------------------------------------------------------------
// OfflineBaseSimulator
// ---------------------------------------------------------------------------

/**
 * The 24/7 macro-simulator: one 1 Hz pass per registered `player_base`
 * advancing power, water, hydroponics and smelter production with bounded
 * restart catch-up (Spec 48 §2.2 / Phase 2).
 */
export class OfflineBaseSimulator {
  private readonly db: OfflineSimDatabase;
  private readonly clock: { nowMs(): number };
  private readonly intervalSeconds: number;
  private readonly maxCatchupSeconds: number;
  private readonly catchupStepSeconds: number;
  private readonly onBaseUpdated: ((baseId: string) => void | Promise<void>) | null;
  private readonly onActivity: ((event: SimActivityEvent) => void | Promise<void>) | null;

  /** Live per-base simulation cache keyed by `base_id` (DB rows are truth). */
  private readonly instances = new Map<string, BaseColonyInstance>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  /** Serialises passes so a slow catch-up never overlaps the next 1 Hz tick. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Resolves once the boot catch-up pass (started by `start()`) completes. */
  private firstPass: Promise<void> = Promise.resolve();

  constructor(db: OfflineSimDatabase, options: OfflineBaseSimulatorOptions = {}) {
    this.db = db;
    this.clock = options.clock ?? { nowMs: () => Date.now() };
    this.intervalSeconds =
      options.intervalSeconds !== undefined && Number.isFinite(options.intervalSeconds)
        ? options.intervalSeconds
        : DEFAULT_BASE_SIM_INTERVAL_S;
    this.maxCatchupSeconds =
      options.maxCatchupSeconds !== undefined &&
      Number.isFinite(options.maxCatchupSeconds) &&
      options.maxCatchupSeconds > 0
        ? options.maxCatchupSeconds
        : DEFAULT_MAX_CATCHUP_S;
    this.catchupStepSeconds =
      options.catchupStepSeconds !== undefined &&
      Number.isFinite(options.catchupStepSeconds) &&
      options.catchupStepSeconds > 0
        ? options.catchupStepSeconds
        : DEFAULT_CATCHUP_STEP_S;
    this.onBaseUpdated = options.onBaseUpdated ?? null;
    this.onActivity = options.onActivity ?? null;
  }

  // -- lifecycle -------------------------------------------------------------

  /**
   * Starts the boot catch-up pass (asynchronously) and the 1 Hz timer.
   * Idempotent; pair with {@link stop}.
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.firstPass = this.tick()
      .then(() => undefined)
      .catch(() => undefined);
    if (this.intervalSeconds > 0) {
      this.timer = setInterval(() => {
        // Fire-and-forget: a failing pass must never kill the interval.
        void this.tick().catch(() => undefined);
      }, this.intervalSeconds * 1000);
    }
  }

  /** Stops the 1 Hz timer. In-flight passes are *not* cancelled. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
  }

  /** True while the 1 Hz timer is active. */
  isRunning(): boolean {
    return this.running;
  }

  /** Resolves once the boot catch-up pass from {@link start} has landed. */
  firstPassDone(): Promise<void> {
    return this.firstPass;
  }

  /** Resolves once every queued pass (including in-flight catch-up) has landed. */
  async idle(): Promise<void> {
    await this.chain;
  }

  /** Drops all cached per-base instances (next pass rebuilds from DB rows). */
  clearCache(): void {
    this.instances.clear();
  }

  // -- simulation passes -------------------------------------------------------

  /**
   * Runs one full macro pass over every registered base, serialised against
   * any in-flight pass. Safe to call manually (tests, tools) while the
   * 1 Hz timer is running.
   */
  tick(): Promise<OfflineSimTickReport> {
    const run = this.chain.then(async () => this.runPass());
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Non-integrating snapshot of one cached base (SoC, hopper, blackout…).
   * Returns `null` when the base has never been simulated this process.
   */
  peek(baseId: string): BaseSimReport | null {
    const instance = this.instances.get(baseId);
    if (instance === undefined) return null;
    return this.buildReport(instance, 0, 0, []);
  }

  private async runPass(): Promise<OfflineSimTickReport> {
    const nowMs = this.clock.nowMs();
    const [bases, modules] = await Promise.all([
      this.db.listBases(),
      this.db.listBaseModules(),
    ]);
    const byBase = new Map<string, BaseModuleRow[]>();
    for (const mod of modules) {
      const bucket = byBase.get(mod.base_id);
      if (bucket === undefined) byBase.set(mod.base_id, [mod]);
      else bucket.push(mod);
    }
    const reports: BaseSimReport[] = [];
    for (const base of bases) {
      reports.push(await this.simulateBase(base, byBase.get(base.base_id) ?? [], nowMs));
    }
    return { nowMs, bases: reports };
  }

  /**
   * Fingerprint of the module rows an instance was built from. Any change
   * (install, uninstall, retier, external state edit) forces a rebuild so
   * the SQLite rows remain the single source of truth.
   */
  private fingerprintOf(modules: BaseModuleRow[]): string {
    return modules
      .map((m) => `${m.module_id}|${m.kind}|${m.tier}|${m.state_json}`)
      .join(';');
  }

  /**
   * (Re)build the live instance for one base from its persisted module rows.
   * Module order is normalised by `module_id` for determinism.
   */
  private buildInstance(
    base: PlayerBaseRow,
    modules: BaseModuleRow[],
    previous: BaseColonyInstance | undefined,
  ): BaseColonyInstance {
    const ordered = [...modules].sort((a, b) =>
      a.module_id < b.module_id ? -1 : a.module_id > b.module_id ? 1 : 0,
    );

    // -- storage hopper (shared solid inventory) ------------------------------
    const hopperRow = ordered.find((m) => m.kind === 'storage_hopper');
    const hopper = this.parseHopper(hopperRow?.state_json);

    // -- purifiers (one WaterPurifier per module row) -------------------------
    const purifiers: PurifierSlot[] = [];
    for (const row of ordered) {
      if (row.kind !== 'water_purifier') continue;
      purifiers.push({
        moduleId: row.module_id,
        purifier: new WaterPurifier({
          initial: this.parsePurifierState(row.state_json) ?? undefined,
          electrolysisWaterFloorL: PURIFIER_ELECTROLYSIS_WATER_FLOOR_L,
          autoBottleLoxCylinders: true,
          autosave: false,
        }),
      });
    }

    // -- hydroponic vats (closed loop onto the first purifier's reservoir) ----
    const pantry = new HopperPantryAdapter(hopper);
    const firstPurifier = purifiers[0]?.purifier ?? null;
    const waterSource =
      firstPurifier === null
        ? null
        : {
            drawPurifiedWater: (requestedL: number): number =>
              firstPurifier.drawPurifiedWater(requestedL),
          };
    const hydroponics: HydroponicsSlot[] = [];
    for (const row of ordered) {
      if (row.kind !== 'hydroponic_vat') continue;
      hydroponics.push({
        moduleId: row.module_id,
        hydro: new LifeSupportHydroponics({
          initial: this.parseHydroponicsState(row.state_json) ?? undefined,
          pantry,
          waterSource,
          autosave: false,
        }),
      });
    }

    // -- smelters --------------------------------------------------------------
    const smelters: SmelterSlot[] = [];
    for (const row of ordered) {
      if (row.kind !== 'regolith_smelter') continue;
      smelters.push({
        moduleId: row.module_id,
        tier: row.tier,
        state: this.parseSmelterState(row.state_json),
      });
    }

    // -- power grid (arrays + battery vaults → BasePowerGrid seed) ------------
    const solarRows = ordered.filter((m) => m.kind === 'solar_array');
    const batteryRows = ordered.filter((m) => m.kind === 'battery_vault');
    const anchorRow = solarRows[0] ?? batteryRows[0] ?? ordered[0] ?? null;
    let grid: BasePowerGrid | null = null;
    if (anchorRow !== null) {
      const batteryCells = batteryRows.reduce(
        (sum, row) => sum + batteryCellsForVaultTier(row.tier),
        0,
      );
      const persisted = anchorRow === null ? null : this.parsePowerGridState(anchorRow.state_json);
      const initial: Partial<PowerGridState> = {
        ...(persisted ?? {}),
        arraysInstalled: solarRows.length,
        batteryCells,
      };
      grid = new BasePowerGrid({ initial, autosave: false });
    }

    return {
      baseId: base.base_id,
      ownerId: base.owner_id,
      fingerprint: this.fingerprintOf(ordered),
      grid,
      powerAnchorModuleId: anchorRow?.module_id ?? null,
      purifiers,
      hydroponics,
      smelters,
      hopper,
      hopperModuleId: hopperRow?.module_id ?? null,
      wasBlackout: previous?.wasBlackout ?? false,
      nextLoadKw: BASE_STANDBY_LOAD_KW,
    };
  }

  // -- state parsers (never throw; fall back to defaults) ----------------------

  private parseHopper(raw: string | undefined): StorageHopperState {
    if (raw === undefined) return defaultStorageHopperState();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (validateStorageHopperShape(parsed)) {
        return { ...defaultStorageHopperState(), ...parsed };
      }
    } catch {
      /* malformed row state → fresh hopper */
    }
    return defaultStorageHopperState();
  }

  private parsePurifierState(raw: string): WaterPurifierState | null {
    return deserializeWaterPurifierState(raw);
  }

  private parseHydroponicsState(raw: string): HydroponicsState | null {
    return deserializeHydroponicsState(raw);
  }

  private parsePowerGridState(raw: string): PowerGridState | null {
    return deserializePowerGridState(raw);
  }

  private parseSmelterState(raw: string): SmelterState {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (validateSmelterShape(parsed)) return { ...defaultSmelterState(), ...parsed };
    } catch {
      /* malformed row state → fresh smelter */
    }
    return defaultSmelterState();
  }

  // -- one base -----------------------------------------------------------------

  private async simulateBase(
    base: PlayerBaseRow,
    moduleRows: BaseModuleRow[],
    nowMs: number,
  ): Promise<BaseSimReport> {
    // 1. Cache the instance; rebuild whenever the rows changed underneath.
    let instance = this.instances.get(base.base_id);
    const previous = instance;
    if (instance === undefined || instance.fingerprint !== this.fingerprintOf(moduleRows)) {
      instance = this.buildInstance(base, moduleRows, previous);
      this.instances.set(base.base_id, instance);
    }

    // 2. Bounded downtime window: oldest module row's last_sim_ts wins so no
    //    production is silently skipped after a restart (Spec 48 §2.2).
    let oldestTs = nowMs;
    for (const row of moduleRows) {
      if (Number.isFinite(row.last_sim_ts) && row.last_sim_ts < oldestTs) {
        oldestTs = row.last_sim_ts;
      }
    }
    const rawDtS = moduleRows.length === 0 ? 0 : (nowMs - oldestTs) / 1000;
    const dtS = Math.min(Math.max(rawDtS, 0), this.maxCatchupSeconds);

    // 3. Snapshot the pre-pass deltas for the catch-up activity event.
    const socBeforeKwh = instance.grid?.getState().storedEnergyKwh ?? 0;
    const foodBefore = instance.hopper.foodPacks;
    const metalBefore = instance.hopper.metalKg;
    const slagBefore = instance.hopper.slagKg;
    const loxCylindersBefore = instance.hopper.loxCylinders;

    // 4. Bounded fast-integration loop (≤ catchupStepSeconds per step).
    const stepCount = dtS <= 0 ? 0 : Math.max(1, Math.ceil(dtS / this.catchupStepSeconds));
    const stepDt = stepCount > 0 ? dtS / stepCount : 0;
    const stepStartMs = nowMs - dtS * 1000;
    for (let i = 1; i <= stepCount; i++) {
      this.stepColony(instance, stepStartMs + i * stepDt * 1000, stepDt);
    }

    // 5. Blackout edge detection (Spec 39 §2.1 emergency flag).
    const capacityKwh = instance.grid?.getCapacityKwh() ?? 0;
    const isBlackout = instance.grid !== null && instance.grid.isBlackout();
    const events: SimActivityEvent[] = [];
    if (isBlackout && !instance.wasBlackout) {
      events.push({
        type: 'BASE_BLACKOUT',
        playerId: base.owner_id,
        baseId: base.base_id,
        summary: 'Battery vault empty — production paused until power returns.',
        delta: { socKwh: instance.grid?.getState().storedEnergyKwh ?? 0, capacityKwh },
        ts: nowMs,
      });
    } else if (!isBlackout && instance.wasBlackout) {
      events.push({
        type: 'BASE_POWER_RESTORED',
        playerId: base.owner_id,
        baseId: base.base_id,
        summary: 'Power restored — automated production resumed.',
        delta: { socKwh: instance.grid?.getState().storedEnergyKwh ?? 0, capacityKwh },
        ts: nowMs,
      });
    }
    instance.wasBlackout = isBlackout;

    if (dtS >= CATCHUP_EVENT_MIN_S) {
      events.push({
        type: 'OFFLINE_CATCHUP',
        playerId: base.owner_id,
        baseId: base.base_id,
        summary:
          `Caught up ${Math.round(dtS)} s offline: SoC ${socBeforeKwh.toFixed(1)}→` +
          `${(instance.grid?.getState().storedEnergyKwh ?? 0).toFixed(1)} kWh, ` +
          `+${Math.max(0, instance.hopper.foodPacks - foodBefore)} food, ` +
          `+${Math.max(0, instance.hopper.metalKg - metalBefore).toFixed(1)} kg metal.`,
        delta: {
          simulatedSeconds: Math.round(dtS * 1000) / 1000,
          socBeforeKwh: Math.round(socBeforeKwh * 1000) / 1000,
          socAfterKwh: Math.round((instance.grid?.getState().storedEnergyKwh ?? 0) * 1000) / 1000,
          foodPacksDelta: instance.hopper.foodPacks - foodBefore,
          metalKgDelta: Math.round((instance.hopper.metalKg - metalBefore) * 1000) / 1000,
          slagKgDelta: Math.round((instance.hopper.slagKg - slagBefore) * 1000) / 1000,
          loxCylindersDelta: instance.hopper.loxCylinders - loxCylindersBefore,
        },
        ts: nowMs,
      });
    }

    // 6. Persist: state_json for every simulated module + last_sim_ts for
    //    *all* module rows (pass-through kinds included, so the next pass's
    //    downtime window stays uniform).
    await this.persistInstance(instance, moduleRows, nowMs);

    // 7. Deliver activity events (awaited so tests observe them in order),
    //    then fan the base out for a durable `base_updated` broadcast.
    for (const event of events) {
      if (this.onActivity === null) continue;
      try {
        await this.onActivity(event);
      } catch {
        /* a failing log sink must never kill the simulation pass */
      }
    }
    if (events.length > 0 && this.onBaseUpdated !== null) {
      try {
        await this.onBaseUpdated(base.base_id);
      } catch {
        /* broadcast failures are non-fatal */
      }
    }

    return this.buildReport(instance, dtS, stepCount, events.map((e) => e.type));
  }

  /**
   * Advance one bounded step of the colony: power bus first (its blackout
   * flag gates every consumer), then purifiers, hydroponics, smelters, and
   * finally the bottled-LOX transfer into the hopper.
   */
  private stepColony(instance: BaseColonyInstance, stepTimeMs: number, stepDt: number): void {
    const { grid } = instance;

    // a) Power bus: load observed at the end of the previous step, generation
    //    from the deterministic lunar sun at this step's instant.
    if (grid !== null) {
      grid.setLoadKw(instance.nextLoadKw);
      grid.update(lunarSunDirectionAt(stepTimeMs), stepDt);
    }
    // Blackout gates every consumer. With an empty/absent vault the flag is
    // raised whenever demand exceeds generation; a battery-less base still
    // runs on direct sunlight while P_gen covers the bus.
    const blackout = grid !== null && grid.isBlackout();
    const powered = grid !== null && !blackout;

    // b) Water purifiers (distillation + electrolysis; pause unpowered).
    for (const slot of instance.purifiers) {
      slot.purifier.update(stepDt, { powered });
    }

    // c) Hydroponic vats (growth cycles; harvests spawn into the hopper).
    for (const slot of instance.hydroponics) {
      slot.hydro.update(stepDt, { powered });
    }

    // d) Regolith smelters (queue → metal + slag deposits in the hopper).
    for (const slot of instance.smelters) {
      const result = stepSmelter(
        slot.state,
        slot.tier,
        instance.hopper.regolithKg,
        powered,
        stepDt,
      );
      instance.hopper.regolithKg -= result.consumedKg;
      instance.hopper.metalKg += result.metalKg;
      instance.hopper.slagKg += result.slagKg;
    }

    // e) Bottle surplus LOX and move the cylinders into the hopper inventory.
    for (const slot of instance.purifiers) {
      slot.purifier.bottleAvailableLoxCylinders();
      // MAX_SAFE_INTEGER (not Infinity): takeBottledLoxCylinders rejects
      // non-finite request counts by contract.
      const taken = slot.purifier.takeBottledLoxCylinders(Number.MAX_SAFE_INTEGER);
      if (taken > 0) instance.hopper.loxCylinders += taken;
    }

    // f) Aggregate demand observed this step feeds the next step's bus.
    instance.nextLoadKw = this.computeDynamicLoadKw(instance, powered);
  }

  /** Standby + purifier coils + hydroponic columns + running smelters (kW). */
  private computeDynamicLoadKw(instance: BaseColonyInstance, powered: boolean): number {
    let kw = BASE_STANDBY_LOAD_KW;
    for (const slot of instance.purifiers) {
      kw += slot.purifier.peekFlow().powerDrawKw;
    }
    if (powered) {
      for (const slot of instance.hydroponics) {
        kw += hydroponicsPowerDrawKw(slot.hydro.getState().activeColumnCount);
      }
      for (const slot of instance.smelters) {
        if (slot.state.running && instance.hopper.regolithKg > 0) kw += SMELTER_POWER_KW;
      }
    }
    return kw;
  }

  /** Write simulated state back to `base_modules` (state + last_sim_ts). */
  private async persistInstance(
    instance: BaseColonyInstance,
    moduleRows: BaseModuleRow[],
    nowMs: number,
  ): Promise<void> {
    const stateWrites = new Map<string, string>();
    if (instance.grid !== null && instance.powerAnchorModuleId !== null) {
      stateWrites.set(
        instance.powerAnchorModuleId,
        serializePowerGridState(instance.grid.getState()),
      );
    }
    for (const slot of instance.purifiers) {
      stateWrites.set(slot.moduleId, serializeWaterPurifierState(slot.purifier.getState()));
    }
    for (const slot of instance.hydroponics) {
      stateWrites.set(slot.moduleId, serializeHydroponicsState(slot.hydro.getState()));
    }
    for (const slot of instance.smelters) {
      stateWrites.set(slot.moduleId, JSON.stringify(slot.state));
    }
    if (instance.hopperModuleId !== null) {
      stateWrites.set(instance.hopperModuleId, JSON.stringify(instance.hopper));
    }

    for (const row of moduleRows) {
      const stateJson = stateWrites.get(row.module_id);
      const updates: BaseModuleUpdate = { last_sim_ts: nowMs };
      if (stateJson !== undefined) updates.state_json = stateJson;
      await this.db.updateBaseModule(row.module_id, updates);
    }

    // Keep the cache fingerprint in lockstep with what we just persisted so
    // the next pass does not spuriously rebuild (and so genuine external
    // edits still trigger a rehydrate).
    const persistedRows = moduleRows.map((row) => ({
      ...row,
      state_json: stateWrites.get(row.module_id) ?? row.state_json,
      last_sim_ts: nowMs,
    }));
    instance.fingerprint = this.fingerprintOf(persistedRows);
  }

  private buildReport(
    instance: BaseColonyInstance,
    dtS: number,
    stepCount: number,
    events: SimActivityEventType[],
  ): BaseSimReport {
    const grid = instance.grid;
    const state = grid?.getState();
    const capacityKwh = grid?.getCapacityKwh() ?? 0;
    return {
      baseId: instance.baseId,
      ownerId: instance.ownerId,
      simulatedSeconds: dtS,
      stepCount,
      pGenKw: grid?.getLastFlow().pGenKw ?? 0,
      loadKw: state?.loadKw ?? 0,
      socKwh: state?.storedEnergyKwh ?? 0,
      capacityKwh,
      isBlackout: grid !== null && grid.isBlackout(),
      hopper: { ...instance.hopper },
      events,
    };
  }
}
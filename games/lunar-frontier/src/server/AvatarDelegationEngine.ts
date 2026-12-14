/**
 * Lunar Frontier — Spec 48 Phase 3: Avatar Task Delegation State Machine
 * (`AvatarDelegationEngine.ts`).
 *
 * Server-side, fully deterministic engine that executes high-level player
 * orders (Spec 48 §3) by driving the owner's `PlayerSimState` along
 * deterministic waypoints at valid traversal speeds:
 *
 *  - **MINE_REGOLITH** — locate the target (or nearest non-exhausted) vein,
 *    walk to it, mine with the suit laser at a fixed rate until the target
 *    mass is reached (or the vein runs dry / the base hopper fills), then
 *    haul the mass back to the base `storage_hopper`.
 *  - **BUILD_OUT_BASE** — walk the blueprint queue one module at a time,
 *    consuming stored slag/regolith + credits per module, installing each
 *    `base_modules` row through the world services, and broadcasting the
 *    colony update.
 *  - **HAUL_TO_TRADING_POST** — load surplus food/LOX/metal/ice from the
 *    base hopper, drive the buggy to the trading post, sell for credits,
 *    and (when `autoRepeat`) return to base for the next load.
 *  - **MAINTAIN_BASE** — perpetual deterministic patrol ring around the
 *    base; each patrol lap reports a "systems nominal" maintenance
 *    beat into the activity feed. Runs until paused or cancelled.
 *
 * The engine mutates the bound avatar object **in place** (position and
 * velocity), so `LunarServer`'s existing 20 Hz delta tick republishes the
 * delegated avatar on the shared `tick` feed exactly like manual movement —
 * online squadmates watch the delegated character drive, mine and construct
 * with no special-casing (Spec 48 §3.2 "Shared Multiplayer Visibility").
 *
 * **Seamless manual takeover:** `pausePlayerOrders()` flips every RUNNING
 * order of a player to PAUSED and zeroes its velocity *without moving the
 * avatar* — the client resumes control from the exact delegated position
 * (no teleport). `LunarServer` triggers it on `MOVE { manualOverride: true }`
 * and on the explicit `TAKE_MANUAL_CONTROL` frame.
 *
 * Purity contract (identical to {@link ../server/OfflineBaseSimulator}):
 * this module never imports Babylon.js, the DOM, canvas, GLB assets or the
 * `sqlite3` driver — it is 100 % NullEngine-safe and runs inside the Node
 * server bundle. Persistence and world mutation go through the structural
 * {@link DelegationWorldServices} (satisfied by `LunarServer` over
 * `DatabaseManager` + the authoritative vein registry); every database
 * import here is `import type` only.
 *
 * Determinism: all motion is closed-form waypoint integration at fixed
 * speeds (suit 3 m/s, buggy 12 m/s — mirroring the server's traversal
 * caps), the clock is injectable, and event delivery is FIFO through one
 * serialised chain, so two identical runs produce identical trajectories.
 *
 * Usage:
 *   const engine = new AvatarDelegationEngine(services, { onEvent });
 *   const res = await engine.issueOrder(order, avatarState);
 *   await engine.step(1 / 20);          // driven by the 20 Hz server tick
 *   engine.pausePlayerOrders(playerId); // manual takeover
 *   await engine.idle();                // tests: drain chains + events
 */

import type {
  DelegatedOrderKind,
  DelegatedOrderRow,
  DelegatedOrderStatus,
} from '../database';

// ---------------------------------------------------------------------------
// Tunables (Spec 48 §3)
// ---------------------------------------------------------------------------

/** Suit bounding speed cap (m/s) — mirrors `SUIT_MAX_SPEED` in LunarServer. */
export const DELEGATION_SUIT_MAX_SPEED_M_S = 3;
/** Buggy driving speed cap (m/s) — mirrors `BUGGY_MAX_SPEED` in LunarServer. */
export const DELEGATION_BUGGY_MAX_SPEED_M_S = 12;
/** Waypoint arrival tolerance (m): snap + phase transition inside this band. */
export const DELEGATION_ARRIVAL_EPSILON_M = 0.05;
/** Upper bound on one integration step (s) — hitches never teleport avatars. */
export const DELEGATION_MAX_STEP_DT_S = 0.25;

/** Suit-laser extraction rate for delegated mining (kg/s). */
export const DELEGATION_MINE_RATE_KG_S = 2.5;
/** Default delegated mining target when the order names none (kg). */
export const DELEGATION_DEFAULT_TARGET_KG = 100;
/** Hard cap on one delegated mining target (kg). */
export const DELEGATION_MAX_TARGET_KG = 10_000;
/** Mined kg batched into one player-ledger credit event (kg). */
export const DELEGATION_LEDGER_BATCH_KG = 5;

/** Regolith ceiling of the base hopper for delegated deposits (kg). */
export const DELEGATION_HOPPER_REGOLITH_CAPACITY_KG = 4_096;
/** Upper bound on one BUILD_OUT_BASE blueprint queue (modules). */
export const DELEGATION_MAX_BLUEPRINT_QUEUE = 16;

/** World anchor of the frontier trading post plaza (Spec 48 §3.1). */
export const TRADING_POST_POSITION: Readonly<{ x: number; y: number; z: number }> = Object.freeze({
  x: 180,
  y: -120,
  z: 0,
});
/** Fixed unload/sell duration at the trading post (s). */
export const TRADING_POST_SELL_DURATION_S = 5;
/** Credits the trading post pays per unit of loaded surplus cargo. */
export const TRADING_POST_BUYBACK_PRICES: Readonly<{
  foodPack: number;
  loxCylinder: number;
  metalPerKg: number;
  icePerKg: number;
}> = Object.freeze({
  foodPack: 12,
  loxCylinder: 45,
  metalPerKg: 3,
  icePerKg: 4,
});
/** Per-run load caps for the surplus cargo haul (units / kg). */
export const CARGO_LOAD_CAPS: Readonly<{
  foodPacks: number;
  loxCylinders: number;
  metalKg: number;
  iceKg: number;
}> = Object.freeze({
  foodPacks: 8,
  loxCylinders: 4,
  metalKg: 40,
  iceKg: 60,
});

/** MAINTAIN_BASE patrol ring radius around the base anchor (m). */
export const MAINTENANCE_PATROL_RADIUS_M = 14;
/** Number of patrol ring waypoints (square ring, cardinal directions). */
export const MAINTENANCE_PATROL_POINTS = 4;
/** Patrol seconds between "systems nominal" maintenance beats (s). */
export const MAINTENANCE_REPORT_INTERVAL_S = 120;

/**
 * Solids + credit cost of installing one blueprint module. Solids are drawn
 * from the base hopper (slag first, then regolith); unknown kinds fall back
 * to {@link DEFAULT_MODULE_BUILD_COST}.
 */
export const DELEGATION_MODULE_BUILD_COSTS: Readonly<
  Record<string, { solidsKg: number; credits: number }>
> = Object.freeze({
  solar_array: Object.freeze({ solidsKg: 40, credits: 120 }),
  battery_vault: Object.freeze({ solidsKg: 60, credits: 180 }),
  water_purifier: Object.freeze({ solidsKg: 35, credits: 100 }),
  hydroponic_vat: Object.freeze({ solidsKg: 35, credits: 100 }),
  core_shaft: Object.freeze({ solidsKg: 80, credits: 250 }),
  regolith_smelter: Object.freeze({ solidsKg: 50, credits: 150 }),
  garage_bay: Object.freeze({ solidsKg: 45, credits: 130 }),
  storage_hopper: Object.freeze({ solidsKg: 30, credits: 90 }),
});

/** Fallback build cost for blueprint kinds outside the table above. */
export const DEFAULT_MODULE_BUILD_COST: Readonly<{ solidsKg: number; credits: number }> =
  Object.freeze({ solidsKg: 40, credits: 120 });

// ---------------------------------------------------------------------------
// Domain types (Spec 48 §3.1)
// ---------------------------------------------------------------------------

/** Traversal mode a delegated avatar moves in (mirrors the server's `TravelMode`). */
export type DelegationTravelMode = 'suit' | 'buggy';

/** Resource ledger kinds a delegated order may target. */
export type DelegationResourceType = 'regolith' | 'water_ice' | 'helium3' | 'rare_earths';

/** One queued blueprint slot of a BUILD_OUT_BASE order. */
export interface DelegationBlueprint {
  kind: string;
  x: number;
  y: number;
  z: number;
}

/**
 * Declarative order primitive (Spec 48 §3.1). Persisted verbatim as
 * `delegated_orders.params_json`.
 */
export interface DelegationOrder {
  orderId: string;
  playerId: string;
  kind: DelegatedOrderKind;
  baseId: string;
  targetResource?: DelegationResourceType;
  targetAmountKg?: number;
  blueprintQueue?: DelegationBlueprint[];
  autoRepeat: boolean;
}

/** Deterministic behavior-loop phases across all four order kinds. */
export type DelegationPhase =
  // MINE_REGOLITH
  | 'TO_VEIN'
  | 'MINING'
  | 'HAUL_TO_BASE'
  // BUILD_OUT_BASE
  | 'TO_MODULE'
  | 'INSTALLING'
  // HAUL_TO_TRADING_POST
  | 'LOADING_CARGO'
  | 'TO_TRADING_POST'
  | 'SELLING'
  | 'RETURN_TO_BASE'
  // MAINTAIN_BASE
  | 'PATROLLING'
  // terminal
  | 'COMPLETE';

/** Surplus cargo loaded from the base hopper for a trading-post run. */
export interface DelegationCargo {
  foodPacks: number;
  loxCylinders: number;
  metalKg: number;
  iceKg: number;
}

/** Terminal summary of one delegated order (activity feed / receipt). */
export interface DelegationCompletionResult {
  kind: DelegatedOrderKind;
  /** Cumulative kg mined across every auto-repeat run of this order. */
  minedKg: number;
  /** Cumulative kg deposited into the base hopper. */
  depositedKg: number;
  /** Blueprint modules installed by this order. */
  installedModules: number;
  /** Credits earned selling surplus cargo. */
  soldCredits: number;
  /** Why the order stopped early, when it did not finish its queue/target. */
  reason?: string;
}

/** Wire/event-safe copy of a live engine record. */
export interface DelegationOrderSnapshot {
  order: DelegationOrder;
  status: DelegatedOrderStatus;
  phase: DelegationPhase;
  /** Completion fraction in [0, 1] (cyclic for auto-repeat / patrol orders). */
  progress: number;
  /** Cumulative kg mined across every run of this order. */
  minedKg: number;
  createdAtMs: number;
  updatedAtMs: number;
}

/** Reason `issueOrder` refused a declarative order. */
export type DelegationIssueFailure =
  | 'base_not_found'
  | 'invalid_blueprint'
  | 'empty_blueprint_queue';

export type DelegationIssueResult =
  | { ok: true; order: DelegationOrderSnapshot }
  | { ok: false; reason: DelegationIssueFailure };

// ---------------------------------------------------------------------------
// Events (engine → LunarServer: persistence, ledger, durable broadcasts)
// ---------------------------------------------------------------------------

/**
 * Every state transition the engine produces. `LunarServer` maps these onto
 * `delegated_orders` updates, durable `delegation_updated` frames, ledger
 * credits and `activity_logs` rows.
 */
export type DelegationEngineEvent =
  | { type: 'order_started'; order: DelegationOrderSnapshot; ts: number }
  | { type: 'order_phase'; order: DelegationOrderSnapshot; phase: DelegationPhase; ts: number }
  | { type: 'order_paused'; order: DelegationOrderSnapshot; ts: number }
  | { type: 'order_restarted'; order: DelegationOrderSnapshot; ts: number }
  | {
      type: 'order_completed';
      order: DelegationOrderSnapshot;
      result: DelegationCompletionResult;
      ts: number;
    }
  | { type: 'order_cancelled'; order: DelegationOrderSnapshot; reason: string; ts: number }
  /** Batched extraction credit for the player ledger (kg of one resource). */
  | { type: 'mining_ledger'; playerId: string; resourceId: DelegationResourceType; kg: number; ts: number }
  /** Trading-post sale receipt (credits landed via the world services). */
  | {
      type: 'haul_sold';
      playerId: string;
      baseId: string;
      cargo: DelegationCargo;
      creditsEarned: number;
      ts: number;
    }
  /** Noteworthy telemetry for the "While You Were Away" feed. */
  | {
      type: 'activity';
      playerId: string;
      baseId: string;
      eventType: string;
      summary: string;
      delta: Record<string, number | string>;
      ts: number;
    };

// ---------------------------------------------------------------------------
// Structural world contract (LunarServer satisfies this)
// ---------------------------------------------------------------------------

/** One authoritative resource vein as seen by the delegation engine. */
export interface DelegationVeinInfo {
  id: string;
  resource: DelegationResourceType;
  x: number;
  y: number;
  z: number;
  /** Remaining extractable mass (kg); veins with ≤ 0 are never targeted. */
  remaining: number;
}

/** Persistent base anchor the engine walks orders around. */
export interface DelegationBaseInfo {
  baseId: string;
  ownerId: string;
  name: string;
  x: number;
  y: number;
  z: number;
}

/** Result of installing one blueprint module through the world services. */
export interface DelegationInstallResult {
  ok: boolean;
  moduleId: string | null;
  reason?: string;
}

/**
 * Minimal world surface the engine drives. Kept structural (and
 * `import type`-only for the database row types) so the engine stays free
 * of the `sqlite3` driver and unit tests can inject an in-memory fake.
 * Synchronous members are in-memory registry lookups (veins); anything
 * touching SQLite is async and serialised by the engine's step chain.
 */
export interface DelegationWorldServices {
  /** Resolve one persistent base (null when the id is unknown). */
  getBase(baseId: string): Promise<DelegationBaseInfo | null>;
  /**
   * Nearest non-exhausted vein of `resource` around (x, y), skipping ids in
   * `excludeVeinIds`. Deterministic: lowest distance wins, ties break on id.
   */
  findNearestVein(
    x: number,
    y: number,
    resource: DelegationResourceType,
    excludeVeinIds: readonly string[],
  ): DelegationVeinInfo | null;
  /** Direct registry lookup of one vein (null when the id is unknown). */
  getVein(veinId: string): DelegationVeinInfo | null;
  /**
   * Deplete up to `kg` from a vein's remaining pool; returns the mass
   * actually extracted (never exceeds the pool). Synchronous — the vein
   * registry is in-memory.
   */
  extractFromVein(veinId: string, kg: number): number;
  /**
   * Deposit mined regolith into the base's `storage_hopper` (capped at
   * {@link DELEGATION_HOPPER_REGOLITH_CAPACITY_KG}); returns accepted kg.
   */
  depositRegolith(baseId: string, kg: number): Promise<number>;
  /**
   * Consume build cost for one module: hopper solids (slag first, then
   * regolith) + player credits, all-or-nothing. False when short anywhere.
   */
  consumeBuildResources(baseId: string, playerId: string, solidsKg: number, credits: number): Promise<boolean>;
  /** Install one blueprint module row for the base (colony broadcast included). */
  installBlueprintModule(baseId: string, blueprint: DelegationBlueprint): Promise<DelegationInstallResult>;
  /** Take capped surplus cargo out of the base hopper; null when empty. */
  loadSurplusCargo(baseId: string): Promise<DelegationCargo | null>;
  /** Credit (or debit, when negative) the player's wallet. */
  creditPlayer(playerId: string, credits: number): Promise<void>;
  /** Batched delegated-extraction ledger credit (resource + commodity mirror). */
  ledgerExtraction(playerId: string, resourceId: DelegationResourceType, kg: number): Promise<void>;
  /** Active (RUNNING) persisted orders for boot rehydration. */
  listActiveOrders(): Promise<DelegatedOrderRow[]>;
}

// ---------------------------------------------------------------------------
// Engine options
// ---------------------------------------------------------------------------

/** Construction options for {@link AvatarDelegationEngine}. */
export interface DelegationEngineOptions {
  /** Clock source (default `Date.now`). Tests inject a controlled clock. */
  clock?: { nowMs(): number };
  /**
   * Fired (and awaited, FIFO) for every engine event after the transition
   * lands. `LunarServer` maps events to DB updates, durable broadcasts and
   * activity logs.
   */
  onEvent?: (event: DelegationEngineEvent) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Avatar handle (structural — LunarServer's PlayerSimState satisfies this)
// ---------------------------------------------------------------------------

/**
 * Live avatar handle the engine drives in place. Mutating this object is
 * how delegated motion reaches the 20 Hz `tick` broadcast: `LunarServer`
 * snapshots the very same object every tick.
 */
export interface DelegationAvatar {
  playerId: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  mode: DelegationTravelMode;
}

/** One deterministic waypoint in world space (z↑). */
export interface DelegationWaypoint {
  x: number;
  y: number;
  z: number;
}

// ---------------------------------------------------------------------------
// Pure kinematics (exported for unit probes)
// ---------------------------------------------------------------------------

/**
 * Advance one deterministic leg: move `avatar` toward `target` at
 * `speedMetersPerSecond` (clamped to the avatar's mode cap) for
 * `dtSeconds`. Returns the remaining distance and whether the waypoint was
 * reached (snap + velocity zero on arrival). Never overshoots the target.
 */
export function stepAvatarTowardWaypoint(
  avatar: DelegationAvatar,
  target: DelegationWaypoint,
  speedMetersPerSecond: number,
  dtSeconds: number,
): { distanceRemaining: number; arrived: boolean } {
  const dx = target.x - avatar.x;
  const dy = target.y - avatar.y;
  const dz = target.z - avatar.z;
  const dist = Math.hypot(dx, dy, dz);
  const cap =
    avatar.mode === 'buggy' ? DELEGATION_BUGGY_MAX_SPEED_M_S : DELEGATION_SUIT_MAX_SPEED_M_S;
  const speed = Math.min(Math.max(0, speedMetersPerSecond), cap);

  if (dist <= DELEGATION_ARRIVAL_EPSILON_M) {
    // Already at the waypoint: snap and hold position (zero velocity).
    avatar.x = target.x;
    avatar.y = target.y;
    avatar.z = target.z;
    avatar.vx = 0;
    avatar.vy = 0;
    avatar.vz = 0;
    return { distanceRemaining: 0, arrived: true };
  }
  if (!Number.isFinite(dtSeconds) || dtSeconds <= 0) {
    return { distanceRemaining: dist, arrived: false };
  }

  const stepDist = Math.min(speed * dtSeconds, dist);
  const inv = 1 / dist;
  avatar.x += dx * inv * stepDist;
  avatar.y += dy * inv * stepDist;
  avatar.z += dz * inv * stepDist;
  // Velocity reflects the leg direction at the (capped) travel speed —
  // always ≤ the mode cap, so the 20 Hz broadcast stays traversal-valid.
  avatar.vx = dx * inv * speed;
  avatar.vy = dy * inv * speed;
  avatar.vz = dz * inv * speed;
  const remaining = dist - stepDist;
  if (remaining <= DELEGATION_ARRIVAL_EPSILON_M) {
    // Final step lands on the waypoint: snap exactly and stop (zero velocity).
    avatar.x = target.x;
    avatar.y = target.y;
    avatar.z = target.z;
    avatar.vx = 0;
    avatar.vy = 0;
    avatar.vz = 0;
    return { distanceRemaining: 0, arrived: true };
  }
  return { distanceRemaining: remaining, arrived: false };
}

/** Credits the trading post pays for one loaded cargo (rounded). */
export function computeCargoSaleCredits(cargo: DelegationCargo): number {
  return Math.round(
    cargo.foodPacks * TRADING_POST_BUYBACK_PRICES.foodPack +
      cargo.loxCylinders * TRADING_POST_BUYBACK_PRICES.loxCylinder +
      cargo.metalKg * TRADING_POST_BUYBACK_PRICES.metalPerKg +
      cargo.iceKg * TRADING_POST_BUYBACK_PRICES.icePerKg,
  );
}

/** Patrol ring waypoint `index` around a base anchor (cardinal square ring). */
export function patrolWaypointFor(
  base: Readonly<{ x: number; y: number; z: number }>,
  index: number,
  radiusM = MAINTENANCE_PATROL_RADIUS_M,
): DelegationWaypoint {
  const count = Math.max(1, Math.trunc(MAINTENANCE_PATROL_POINTS));
  const angle = ((index % count) / count) * 2 * Math.PI;
  return {
    x: base.x + Math.cos(angle) * radiusM,
    y: base.y + Math.sin(angle) * radiusM,
    z: base.z,
  };
}

const DELEGATION_ORDER_KINDS: readonly DelegatedOrderKind[] = [
  'MINE_REGOLITH',
  'BUILD_OUT_BASE',
  'HAUL_TO_TRADING_POST',
  'MAINTAIN_BASE',
];

/** Runtime shape check for a decoded `params_json` blob (never throws). */
export function validateDelegationOrderShape(value: unknown): value is DelegationOrder {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Partial<DelegationOrder>;
  if (typeof v.orderId !== 'string' || v.orderId.length === 0) return false;
  if (typeof v.playerId !== 'string' || v.playerId.length === 0) return false;
  if (typeof v.kind !== 'string' || !DELEGATION_ORDER_KINDS.includes(v.kind as DelegatedOrderKind)) {
    return false;
  }
  if (typeof v.baseId !== 'string' || v.baseId.length === 0) return false;
  if (typeof v.autoRepeat !== 'boolean') return false;
  return true;
}

// ---------------------------------------------------------------------------
// Internal live record
// ---------------------------------------------------------------------------

interface DelegationRecord {
  order: DelegationOrder;
  status: DelegatedOrderStatus;
  phase: DelegationPhase;
  progress: number;
  /** Bound avatar handle (null until bound / rehydrated offline). */
  avatar: DelegationAvatar | null;
  createdAtMs: number;
  updatedAtMs: number;

  // -- behavior-loop state ---------------------------------------------------
  /** Cumulative kg mined across every auto-repeat run. */
  minedKg: number;
  /** kg mined in the current run (hauling payload / auto-repeat reset). */
  runMinedKg: number;
  /** kg accumulated toward the next batched ledger credit. */
  ledgerAccumKg: number;
  base: DelegationBaseInfo;
  targetKg: number;
  veinId: string | null;
  veinResource: DelegationResourceType | null;
  /** Veins already worked dry this order (never re-targeted). */
  excludedVeinIds: string[];
  blueprintIndex: number;
  installedModules: number;
  soldCredits: number;
  cargo: DelegationCargo | null;
  sellTimerS: number;
  patrolIndex: number;
  patrolLaps: number;
  /** Length (m) of the leg currently being walked (progress denominator). */
  legLengthM: number;
  /** ms of the last MAINTENANCE beat (report-interval gating). */
  lastMaintenanceReportMs: number;
  /** Distance (m) from the order start to the first waypoint (progress use). */
  completedResult: DelegationCompletionResult | null;
}

/** Result of one {@link AvatarDelegationEngine.step} pass. */
export interface DelegationStepReport {
  nowMs: number;
  /** Orders in RUNNING state that were integrated this pass. */
  steppedOrders: number;
  /** Orders that reached a terminal COMPLETED state this pass. */
  completedOrderIds: string[];
}

// ---------------------------------------------------------------------------
// AvatarDelegationEngine
// ---------------------------------------------------------------------------

/**
 * The deterministic delegation state machine: one record per active order,
 * stepped by the server's 20 Hz tick, mutating bound avatars in place and
 * emitting FIFO events for persistence / broadcast / ledger effects.
 */
export class AvatarDelegationEngine {
  private readonly services: DelegationWorldServices;
  private readonly clock: { nowMs(): number };
  private readonly onEvent: ((event: DelegationEngineEvent) => void | Promise<void>) | null;

  /** Live records keyed by order id (terminal records are kept for queries). */
  private readonly records = new Map<string, DelegationRecord>();
  /** FIFO event queue drained by {@link flushEvents}. */
  private readonly pendingEvents: DelegationEngineEvent[] = [];

  /** Serialises integration passes (a slow DB hop never overlaps the next tick). */
  private stepChain: Promise<unknown> = Promise.resolve();
  /** Serialises event delivery so transitions reach the sink in order. */
  private flushChain: Promise<void> = Promise.resolve();

  constructor(services: DelegationWorldServices, options: DelegationEngineOptions = {}) {
    this.services = services;
    this.clock = options.clock ?? { nowMs: () => Date.now() };
    this.onEvent = options.onEvent ?? null;
  }

  // -- queries ----------------------------------------------------------------

  /** Snapshot of one live order (null when unknown). */
  getOrder(orderId: string): DelegationOrderSnapshot | null {
    const record = this.records.get(orderId);
    return record === undefined ? null : this.snapshotOf(record);
  }

  /** Snapshots of every order, optionally scoped to one player. */
  listOrders(playerId?: string): DelegationOrderSnapshot[] {
    const out: DelegationOrderSnapshot[] = [];
    for (const record of this.records.values()) {
      if (playerId !== undefined && record.order.playerId !== playerId) continue;
      out.push(this.snapshotOf(record));
    }
    return out;
  }

  /** True when the player has a PENDING/RUNNING/PAUSED order. */
  hasActiveOrder(playerId: string): boolean {
    for (const record of this.records.values()) {
      if (record.order.playerId !== playerId) continue;
      if (record.status === 'PENDING' || record.status === 'RUNNING' || record.status === 'PAUSED') {
        return true;
      }
    }
    return false;
  }

  /**
   * Current bound avatar view for a player (last known delegated position),
   * or null when the player has no delegation history this process.
   */
  activeAvatarFor(playerId: string): DelegationAvatar | null {
    let latest: DelegationRecord | null = null;
    for (const record of this.records.values()) {
      if (record.order.playerId !== playerId) continue;
      if (record.avatar === null) continue;
      if (record.status !== 'RUNNING' && record.status !== 'PAUSED') continue;
      if (latest === null || record.createdAtMs >= latest.createdAtMs) latest = record;
    }
    return latest?.avatar === null || latest === null ? null : { ...latest.avatar };
  }

  // -- order lifecycle ----------------------------------------------------------

  /**
   * Validates and activates one declarative order. Any PENDING/RUNNING/PAUSED
   * order the player already holds is superseded (cancelled) first — one
   * active delegation per player at a time.
   *
   * `avatar` may be null for boot rehydration of orders whose owner is
   * offline; the engine binds the avatar later via {@link adoptAvatar} and
   * skips stepping until then.
   */
  async issueOrder(
    input: DelegationOrder,
    avatar: DelegationAvatar | null,
    options: { silent?: boolean } = {},
  ): Promise<DelegationIssueResult> {
    // One active delegation per player: supersede anything still open.
    this.cancelPlayerOrders(input.playerId, 'superseded');

    const base = await this.services.getBase(input.baseId);
    if (base === null) return { ok: false, reason: 'base_not_found' };

    // Defensive clamping — the wire handler validates first; the engine
    // never trusts a raw blob.
    const kind = input.kind;
    let targetKg = DELEGATION_DEFAULT_TARGET_KG;
    if (input.targetAmountKg !== undefined && Number.isFinite(input.targetAmountKg)) {
      targetKg = Math.min(Math.max(1, input.targetAmountKg), DELEGATION_MAX_TARGET_KG);
    }
    let blueprintQueue: DelegationBlueprint[] = [];
    if (input.blueprintQueue !== undefined) {
      if (!Array.isArray(input.blueprintQueue) || input.blueprintQueue.length === 0) {
        return { ok: false, reason: 'empty_blueprint_queue' };
      }
      if (input.blueprintQueue.length > DELEGATION_MAX_BLUEPRINT_QUEUE) {
        return { ok: false, reason: 'invalid_blueprint' };
      }
      for (const slot of input.blueprintQueue) {
        if (
          typeof slot.kind !== 'string' ||
          slot.kind.length === 0 ||
          !Number.isFinite(slot.x) ||
          !Number.isFinite(slot.y) ||
          !Number.isFinite(slot.z)
        ) {
          return { ok: false, reason: 'invalid_blueprint' };
        }
      }
      blueprintQueue = input.blueprintQueue.map((slot) => ({ ...slot }));
    }

    const nowMs = this.clock.nowMs();
    const record: DelegationRecord = {
      order: {
        orderId: input.orderId,
        playerId: input.playerId,
        kind,
        baseId: input.baseId,
        ...(input.targetResource !== undefined ? { targetResource: input.targetResource } : {}),
        ...(kind === 'MINE_REGOLITH' ? { targetAmountKg: targetKg } : {}),
        ...(blueprintQueue.length > 0 ? { blueprintQueue } : {}),
        autoRepeat: input.autoRepeat,
      },
      status: 'RUNNING',
      phase: this.initialPhaseFor(kind, blueprintQueue.length),
      progress: 0,
      avatar,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
      minedKg: 0,
      runMinedKg: 0,
      ledgerAccumKg: 0,
      base,
      targetKg,
      veinId: null,
      veinResource: kind === 'MINE_REGOLITH' ? (input.targetResource ?? 'regolith') : null,
      excludedVeinIds: [],
      blueprintIndex: 0,
      installedModules: 0,
      soldCredits: 0,
      cargo: null,
      sellTimerS: 0,
      patrolIndex: 0,
      patrolLaps: 0,
      legLengthM: 0,
      lastMaintenanceReportMs: nowMs,
      completedResult: null,
    };

    // Vehicle assignment: trading-post hauls drive the buggy, everything
    // else bounds in the suit. Position is untouched (no teleport).
    if (avatar !== null) {
      avatar.mode = kind === 'HAUL_TO_TRADING_POST' ? 'buggy' : 'suit';
    }

    this.records.set(record.order.orderId, record);
    if (kind === 'MAINTAIN_BASE' && avatar !== null) {
      record.legLengthM = this.distanceToWaypoint(avatar, patrolWaypointFor(base, 0));
    }

    if (!options.silent) {
      this.enqueue({ type: 'order_started', order: this.snapshotOf(record), ts: nowMs });
    }
    await this.flushEvents();
    return { ok: true, order: this.snapshotOf(record) };
  }

  /**
   * Boot rehydration: restore persisted RUNNING orders (owner offline →
   * avatar unbound until they re-JOIN). Invalid `params_json` rows are
   * skipped. Returns the number of orders restored.
   */
  async rehydrateActiveOrders(): Promise<number> {
    let rows: DelegatedOrderRow[];
    try {
      rows = await this.services.listActiveOrders();
    } catch {
      return 0;
    }
    let restored = 0;
    for (const row of rows) {
      if (this.records.has(row.order_id)) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.params_json);
      } catch {
        continue;
      }
      if (!validateDelegationOrderShape(parsed)) continue;
      if (parsed.playerId !== row.player_id || parsed.orderId !== row.order_id) continue;
      const result = await this.issueOrder(parsed, null, { silent: true });
      if (result.ok) restored += 1;
    }
    return restored;
  }

  /**
   * Seamless manual takeover: flip every PENDING/RUNNING order of `playerId`
   * to PAUSED and zero the avatar velocity **without moving the avatar** —
   * control returns to the client from the exact delegated position.
   * Returns the paused snapshots (empty when the player had nothing active).
   */
  pausePlayerOrders(playerId: string): DelegationOrderSnapshot[] {
    const nowMs = this.clock.nowMs();
    const paused: DelegationOrderSnapshot[] = [];
    for (const record of this.records.values()) {
      if (record.order.playerId !== playerId) continue;
      if (record.status !== 'RUNNING' && record.status !== 'PENDING') continue;
      record.status = 'PAUSED';
      record.updatedAtMs = nowMs;
      if (record.avatar !== null) {
        record.avatar.vx = 0;
        record.avatar.vy = 0;
        record.avatar.vz = 0;
      }
      const snapshot = this.snapshotOf(record);
      paused.push(snapshot);
      this.enqueue({ type: 'order_paused', order: snapshot, ts: nowMs });
    }
    if (paused.length > 0) void this.flushEvents();
    return paused;
  }

  /** Cancel every open order of a player (wire: DELEGATE_CANCEL). */
  cancelPlayerOrders(playerId: string, reason: string): DelegationOrderSnapshot[] {
    const nowMs = this.clock.nowMs();
    const cancelled: DelegationOrderSnapshot[] = [];
    for (const record of this.records.values()) {
      if (record.order.playerId !== playerId) continue;
      if (
        record.status !== 'PENDING' &&
        record.status !== 'RUNNING' &&
        record.status !== 'PAUSED'
      ) {
        continue;
      }
      record.status = 'CANCELLED';
      record.phase = 'COMPLETE';
      record.updatedAtMs = nowMs;
      if (record.avatar !== null) {
        record.avatar.vx = 0;
        record.avatar.vy = 0;
        record.avatar.vz = 0;
      }
      const snapshot = this.snapshotOf(record);
      cancelled.push(snapshot);
      this.enqueue({ type: 'order_cancelled', order: snapshot, reason, ts: nowMs });
    }
    if (cancelled.length > 0) void this.flushEvents();
    return cancelled;
  }

  /**
   * Re-point a player's open orders at a fresh avatar object (re-JOIN after
   * a disconnect replaced `PlayerSimState`). Returns the number rebound.
   */
  adoptAvatar(playerId: string, avatar: DelegationAvatar): number {
    let rebound = 0;
    for (const record of this.records.values()) {
      if (record.order.playerId !== playerId) continue;
      if (
        record.status !== 'PENDING' &&
        record.status !== 'RUNNING' &&
        record.status !== 'PAUSED'
      ) {
        continue;
      }
      record.avatar = avatar;
      rebound += 1;
    }
    return rebound;
  }

  /** Drop all records (server shutdown). Events are discarded, not emitted. */
  clearAll(): void {
    this.records.clear();
    this.pendingEvents.length = 0;
  }

  // -- integration ---------------------------------------------------------------

  /**
   * Advance every RUNNING order by `dtSeconds` (clamped to
   * {@link DELEGATION_MAX_STEP_DT_S}). Serialised against any in-flight
   * pass; safe to call manually (tests, tools) while the server tick runs.
   */
  step(dtSeconds: number): Promise<DelegationStepReport> {
    const run = this.stepChain.then(async () => {
      const report = await this.runStep(dtSeconds);
      await this.flushEvents();
      return report;
    });
    this.stepChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Resolves once every queued step and event delivery has landed. */
  async idle(): Promise<void> {
    await this.stepChain;
    await this.flushChain;
  }

  private async runStep(dtSeconds: number): Promise<DelegationStepReport> {
    const nowMs = this.clock.nowMs();
    const dt = Number.isFinite(dtSeconds) ? Math.min(Math.max(dtSeconds, 0), DELEGATION_MAX_STEP_DT_S) : 0;
    const completedOrderIds: string[] = [];
    let steppedOrders = 0;
    // Snapshot the id list: handlers may complete/restart orders mid-pass.
    for (const orderId of [...this.records.keys()]) {
      const record = this.records.get(orderId);
      if (record === undefined || record.status !== 'RUNNING') continue;
      if (record.avatar === null) continue; // offline + unbound: waits for adopt
      steppedOrders += 1;
      const completed = await this.stepOrder(record, dt, nowMs);
      if (completed) completedOrderIds.push(orderId);
    }
    return { nowMs, steppedOrders, completedOrderIds };
  }

  /**
   * One deterministic step of a single order. Returns true when the order
   * reached its terminal COMPLETED state during this step.
   */
  private async stepOrder(record: DelegationRecord, dt: number, nowMs: number): Promise<boolean> {
    const avatar = record.avatar;
    if (avatar === null) return false;
    switch (record.order.kind) {
      case 'MINE_REGOLITH':
        return this.stepMineRegolith(record, avatar, dt, nowMs);
      case 'BUILD_OUT_BASE':
        return this.stepBuildOutBase(record, avatar, dt, nowMs);
      case 'HAUL_TO_TRADING_POST':
        return this.stepHaulToTradingPost(record, avatar, dt, nowMs);
      case 'MAINTAIN_BASE':
        return this.stepMaintainBase(record, avatar, dt, nowMs);
    }
  }

  // -- MINE_REGOLITH ---------------------------------------------------------------

  private async stepMineRegolith(
    record: DelegationRecord,
    avatar: DelegationAvatar,
    dt: number,
    nowMs: number,
  ): Promise<boolean> {
    // a) Walk to the target vein.
    if (record.phase === 'TO_VEIN') {
      if (record.veinId === null) {
        const vein = this.services.findNearestVein(
          avatar.x,
          avatar.y,
          record.veinResource ?? 'regolith',
          record.excludedVeinIds,
        );
        if (vein === null) {
          await this.completeOrder(
            record,
            { reason: 'no_vein' },
            'No workable vein of the target resource remains in range.',
            nowMs,
          );
          return true;
        }
        record.veinId = vein.id;
        record.veinResource = vein.resource;
      }
      const veinRow = this.veinWaypointOf(record);
      if (veinRow === null) {
        // Vein vanished from the registry: exclude it and re-target next step.
        if (record.veinId !== null) record.excludedVeinIds.push(record.veinId);
        record.veinId = null;
        return false;
      }
      const leg = stepAvatarTowardWaypoint(avatar, veinRow, DELEGATION_SUIT_MAX_SPEED_M_S, dt);
      record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
      if (leg.arrived) this.setPhase(record, 'MINING', nowMs);
      return false;
    }

    // b) Mine with the suit laser until the target mass is reached.
    if (record.phase === 'MINING') {
      avatar.vx = 0;
      avatar.vy = 0;
      avatar.vz = 0;
      if (record.veinId === null) {
        this.setPhase(record, 'TO_VEIN', nowMs);
        return false;
      }
      const remainingTarget = Math.max(0, record.targetKg - record.runMinedKg);
      if (remainingTarget <= 0) {
        await this.flushMiningLedger(record, nowMs);
        this.setPhase(record, 'HAUL_TO_BASE', nowMs);
        return false;
      }
      const requested = Math.min(DELEGATION_MINE_RATE_KG_S * dt, remainingTarget);
      const extracted = Math.max(0, this.services.extractFromVein(record.veinId, requested));
      if (extracted > 0) {
        record.runMinedKg += extracted;
        record.minedKg += extracted;
        record.ledgerAccumKg += extracted;
        record.progress = Math.min(1, record.runMinedKg / Math.max(1, record.targetKg));
        if (record.ledgerAccumKg >= DELEGATION_LEDGER_BATCH_KG) {
          await this.flushMiningLedger(record, nowMs);
        }
      }
      // Vein dry or vanished: exclude it, then either haul the current load
      // (auto-repeat re-targets a fresh vein after the deposit) or complete.
      const veinInfo = this.services.getVein(record.veinId);
      const veinDry = veinInfo === null || veinInfo.remaining <= 0;
      if (veinDry && extracted < requested - 1e-9) {
        record.excludedVeinIds.push(record.veinId);
        record.veinId = null;
        await this.flushMiningLedger(record, nowMs);
        if (record.runMinedKg > 0) {
          this.setPhase(record, 'HAUL_TO_BASE', nowMs);
        } else {
          await this.completeOrder(
            record,
            { reason: 'no_vein' },
            'Every workable vein of the target resource is exhausted.',
            nowMs,
          );
        }
        return record.status === 'COMPLETED';
      }
      return false;
    }

    // c) Haul the mined mass back to the base hopper.
    if (record.phase === 'HAUL_TO_BASE') {
      const leg = stepAvatarTowardWaypoint(
        avatar,
        { x: record.base.x, y: record.base.y, z: record.base.z },
        DELEGATION_SUIT_MAX_SPEED_M_S,
        dt,
      );
      record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
      if (!leg.arrived) return false;

      const requested = record.runMinedKg;
      const accepted =
        requested > 0 ? await this.services.depositRegolith(record.order.baseId, requested) : 0;
      if (requested > 0 && accepted < requested - 1e-9) {
        this.enqueue({
          type: 'activity',
          playerId: record.order.playerId,
          baseId: record.order.baseId,
          eventType: 'HOPPER_FULL',
          summary:
            `Storage hopper full — ${accepted.toFixed(1)} of ${requested.toFixed(1)} kg regolith accepted.`,
          delta: { acceptedKg: accepted, requestedKg: requested },
          ts: nowMs,
        });
      }
      record.runMinedKg = 0;

      if (record.order.autoRepeat) {
        // Auto-repeat: reset the run and re-target a fresh vein.
        record.veinId = null;
        record.progress = 0;
        record.updatedAtMs = nowMs;
        this.setPhase(record, 'TO_VEIN', nowMs);
        this.enqueue({ type: 'order_restarted', order: this.snapshotOf(record), ts: nowMs });
        return false;
      }
      await this.completeOrder(record, { depositedKg: accepted }, undefined, nowMs);
      return true;
    }
    return false;
  }

  // -- BUILD_OUT_BASE ---------------------------------------------------------------

  private async stepBuildOutBase(
    record: DelegationRecord,
    avatar: DelegationAvatar,
    dt: number,
    nowMs: number,
  ): Promise<boolean> {
    const queue = record.order.blueprintQueue ?? [];
    if (record.blueprintIndex >= queue.length) {
      await this.completeOrder(record, {}, undefined, nowMs);
      return true;
    }
    const slot = queue[record.blueprintIndex];
    if (slot === undefined) {
      await this.completeOrder(record, { reason: 'invalid_blueprint' }, undefined, nowMs);
      return true;
    }

    // a) Walk to the blueprint anchor.
    if (record.phase === 'TO_MODULE') {
      const leg = stepAvatarTowardWaypoint(
        avatar,
        { x: slot.x, y: slot.y, z: slot.z },
        DELEGATION_SUIT_MAX_SPEED_M_S,
        dt,
      );
      record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
      if (leg.arrived) this.setPhase(record, 'INSTALLING', nowMs);
      return false;
    }

    // b) Consume cost + install the module row.
    if (record.phase === 'INSTALLING') {
      avatar.vx = 0;
      avatar.vy = 0;
      avatar.vz = 0;
      const cost =
        DELEGATION_MODULE_BUILD_COSTS[slot.kind] ?? DEFAULT_MODULE_BUILD_COST;
      const affordable = await this.services.consumeBuildResources(
        record.order.baseId,
        record.order.playerId,
        cost.solidsKg,
        cost.credits,
      );
      if (!affordable) {
        await this.completeOrder(
          record,
          { reason: 'insufficient_resources' },
          `Build queue halted: not enough stored solids or credits for ${slot.kind} at slot ${record.blueprintIndex + 1}.`,
          nowMs,
        );
        return true;
      }
      const install = await this.services.installBlueprintModule(record.order.baseId, slot);
      if (!install.ok) {
        await this.completeOrder(
          record,
          { reason: install.reason ?? 'install_failed' },
          `Build queue halted: ${install.reason ?? 'module install failed'} for ${slot.kind}.`,
          nowMs,
        );
        return true;
      }
      record.installedModules += 1;
      record.blueprintIndex += 1;
      record.progress = record.blueprintIndex / Math.max(1, queue.length);
      record.updatedAtMs = nowMs;
      this.enqueue({
        type: 'activity',
        playerId: record.order.playerId,
        baseId: record.order.baseId,
        eventType: 'MODULE_BUILT',
        summary: `Delegated avatar installed ${slot.kind} at (${slot.x.toFixed(1)}, ${slot.y.toFixed(1)}, ${slot.z.toFixed(1)}).`,
        delta: { kind: slot.kind, moduleId: install.moduleId ?? '' },
        ts: nowMs,
      });
      if (record.blueprintIndex >= queue.length) {
        await this.completeOrder(record, {}, undefined, nowMs);
        return true;
      }
      this.setPhase(record, 'TO_MODULE', nowMs);
      return false;
    }
    return false;
  }

  // -- HAUL_TO_TRADING_POST --------------------------------------------------------------

  private async stepHaulToTradingPost(
    record: DelegationRecord,
    avatar: DelegationAvatar,
    dt: number,
    nowMs: number,
  ): Promise<boolean> {
    // a) Load capped surplus cargo from the base hopper.
    if (record.phase === 'LOADING_CARGO') {
      avatar.vx = 0;
      avatar.vy = 0;
      avatar.vz = 0;
      const cargo = await this.services.loadSurplusCargo(record.order.baseId);
      if (cargo === null) {
        await this.completeOrder(
          record,
          { reason: 'no_surplus' },
          'Trading-post run ended: the base hopper holds no surplus cargo.',
          nowMs,
        );
        return true;
      }
      record.cargo = cargo;
      record.progress = 0.1;
      record.updatedAtMs = nowMs;
      this.setPhase(record, 'TO_TRADING_POST', nowMs);
      return false;
    }

    // b) Drive to the trading post.
    if (record.phase === 'TO_TRADING_POST') {
      const leg = stepAvatarTowardWaypoint(
        avatar,
        { x: TRADING_POST_POSITION.x, y: TRADING_POST_POSITION.y, z: TRADING_POST_POSITION.z },
        DELEGATION_BUGGY_MAX_SPEED_M_S,
        dt,
      );
      record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
      record.progress = 0.5;
      if (leg.arrived) {
        record.sellTimerS = 0;
        this.setPhase(record, 'SELLING', nowMs);
      }
      return false;
    }

    // c) Fixed unload/sell interval, then credit the player.
    if (record.phase === 'SELLING') {
      avatar.vx = 0;
      avatar.vy = 0;
      avatar.vz = 0;
      record.sellTimerS += dt;
      record.progress = 0.8;
      if (record.sellTimerS < TRADING_POST_SELL_DURATION_S) return false;

      const cargo = record.cargo ?? { foodPacks: 0, loxCylinders: 0, metalKg: 0, iceKg: 0 };
      const credits = computeCargoSaleCredits(cargo);
      record.cargo = null;
      record.soldCredits += credits;
      record.updatedAtMs = nowMs;
      await this.services.creditPlayer(record.order.playerId, credits);
      this.enqueue({
        type: 'haul_sold',
        playerId: record.order.playerId,
        baseId: record.order.baseId,
        cargo,
        creditsEarned: credits,
        ts: nowMs,
      });
      if (record.order.autoRepeat) {
        this.setPhase(record, 'RETURN_TO_BASE', nowMs);
        return false;
      }
      await this.completeOrder(record, { soldCredits: credits }, undefined, nowMs);
      return true;
    }

    // d) Auto-repeat loop: return to base for the next load.
    if (record.phase === 'RETURN_TO_BASE') {
      const leg = stepAvatarTowardWaypoint(
        avatar,
        { x: record.base.x, y: record.base.y, z: record.base.z },
        DELEGATION_BUGGY_MAX_SPEED_M_S,
        dt,
      );
      record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
      record.progress = 0.9;
      if (leg.arrived) this.setPhase(record, 'LOADING_CARGO', nowMs);
      return false;
    }
    return false;
  }

  // -- MAINTAIN_BASE ---------------------------------------------------------------------

  private async stepMaintainBase(
    record: DelegationRecord,
    avatar: DelegationAvatar,
    dt: number,
    nowMs: number,
  ): Promise<boolean> {
    // Perpetual patrol ring: never completes on its own (pause/cancel only).
    record.phase = 'PATROLLING';
    const target = patrolWaypointFor(record.base, record.patrolIndex);
    const leg = stepAvatarTowardWaypoint(avatar, target, DELEGATION_SUIT_MAX_SPEED_M_S, dt);
    record.legLengthM = Math.max(leg.distanceRemaining, 1e-6);
    const legFraction = 1 - Math.min(1, leg.distanceRemaining / Math.max(record.legLengthM, 1e-6));
    const points = Math.max(1, MAINTENANCE_PATROL_POINTS);
    // Stable progress: fraction through the current lap of the ring.
    record.progress = (record.patrolIndex + legFraction) / points;

    if (leg.arrived) {
      record.patrolIndex = (record.patrolIndex + 1) % points;
      if (record.patrolIndex === 0) {
        record.patrolLaps += 1;
        record.updatedAtMs = nowMs;
      }
      record.legLengthM = this.distanceToWaypoint(avatar, patrolWaypointFor(record.base, record.patrolIndex));
    }

    // Periodic "systems nominal" beat for the activity feed.
    const sinceReportMs = nowMs - record.lastMaintenanceReportMs;
    if (sinceReportMs >= MAINTENANCE_REPORT_INTERVAL_S * 1000) {
      record.lastMaintenanceReportMs = nowMs;
      this.enqueue({
        type: 'activity',
        playerId: record.order.playerId,
        baseId: record.order.baseId,
        eventType: 'BASE_MAINTENANCE',
        summary:
          `Base patrol nominal — ${record.patrolLaps} lap(s) walked, purifier and ` +
          'hydroponic inputs balanced.',
        delta: { patrolLaps: record.patrolLaps },
        ts: nowMs,
      });
    }
    return false;
  }

  // -- internals -------------------------------------------------------------------------

  private initialPhaseFor(kind: DelegatedOrderKind, blueprintCount: number): DelegationPhase {
    switch (kind) {
      case 'MINE_REGOLITH':
        return 'TO_VEIN';
      case 'BUILD_OUT_BASE':
        return blueprintCount > 0 ? 'TO_MODULE' : 'COMPLETE';
      case 'HAUL_TO_TRADING_POST':
        return 'LOADING_CARGO';
      case 'MAINTAIN_BASE':
        return 'PATROLLING';
    }
  }

  /** Resolve the current target vein's waypoint (null when gone or dry). */
  private veinWaypointOf(record: DelegationRecord): DelegationWaypoint | null {
    if (record.veinId === null) return null;
    const vein = this.services.getVein(record.veinId);
    if (vein === null) return null;
    return { x: vein.x, y: vein.y, z: vein.z };
  }

  private setPhase(record: DelegationRecord, phase: DelegationPhase, nowMs: number): void {
    if (record.phase === phase) return;
    record.phase = phase;
    record.updatedAtMs = nowMs;
    this.enqueue({ type: 'order_phase', order: this.snapshotOf(record), phase, ts: nowMs });
  }

  /** Flush the batched ledger credit for a mining run (no-op when empty). */
  private async flushMiningLedger(record: DelegationRecord, nowMs: number): Promise<void> {
    if (record.ledgerAccumKg <= 0) return;
    const kg = record.ledgerAccumKg;
    record.ledgerAccumKg = 0;
    this.enqueue({
      type: 'mining_ledger',
      playerId: record.order.playerId,
      resourceId: record.veinResource ?? 'regolith',
      kg,
      ts: nowMs,
    });
  }

  /**
   * Terminal transition: mark COMPLETED, stamp the result, emit
   * `order_completed` + an activity-feed entry.
   */
  private async completeOrder(
    record: DelegationRecord,
    partial: Partial<DelegationCompletionResult>,
    activitySummary: string | undefined,
    nowMs: number,
  ): Promise<void> {
    const result: DelegationCompletionResult = {
      kind: record.order.kind,
      minedKg: record.minedKg,
      depositedKg: partial.depositedKg ?? 0,
      installedModules: record.installedModules,
      soldCredits: record.soldCredits,
      ...(partial.reason !== undefined ? { reason: partial.reason } : {}),
    };
    record.status = 'COMPLETED';
    record.phase = 'COMPLETE';
    record.progress = 1;
    record.updatedAtMs = nowMs;
    record.completedResult = result;
    if (record.avatar !== null) {
      record.avatar.vx = 0;
      record.avatar.vy = 0;
      record.avatar.vz = 0;
    }
    const snapshot = this.snapshotOf(record);
    this.enqueue({ type: 'order_completed', order: snapshot, result, ts: nowMs });
    this.enqueue({
      type: 'activity',
      playerId: record.order.playerId,
      baseId: record.order.baseId,
      eventType: 'ORDER_COMPLETED',
      summary:
        activitySummary ??
        this.defaultCompletionSummary(record.order.kind, result),
      delta: {
        kind: record.order.kind,
        minedKg: Math.round(result.minedKg * 1000) / 1000,
        depositedKg: Math.round(result.depositedKg * 1000) / 1000,
        installedModules: result.installedModules,
        soldCredits: result.soldCredits,
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      },
      ts: nowMs,
    });
  }

  private defaultCompletionSummary(kind: DelegatedOrderKind, result: DelegationCompletionResult): string {
    switch (kind) {
      case 'MINE_REGOLITH':
        return `Delegated mining complete — ${result.minedKg.toFixed(1)} kg mined, ${result.depositedKg.toFixed(1)} kg hauled to the base hopper.`;
      case 'BUILD_OUT_BASE':
        return `Delegated construction complete — ${result.installedModules} module(s) installed.`;
      case 'HAUL_TO_TRADING_POST':
        return `Trading-post run complete — ${result.soldCredits} credits earned.`;
      case 'MAINTAIN_BASE':
        return 'Delegated maintenance complete.';
    }
  }

  private distanceToWaypoint(
    avatar: Readonly<{ x: number; y: number; z: number }>,
    waypoint: DelegationWaypoint,
  ): number {
    return Math.hypot(waypoint.x - avatar.x, waypoint.y - avatar.y, waypoint.z - avatar.z);
  }

  private snapshotOf(record: DelegationRecord): DelegationOrderSnapshot {
    return {
      order: { ...record.order },
      status: record.status,
      phase: record.phase,
      progress: record.progress,
      minedKg: record.minedKg,
      createdAtMs: record.createdAtMs,
      updatedAtMs: record.updatedAtMs,
    };
  }

  private enqueue(event: DelegationEngineEvent): void {
    this.pendingEvents.push(event);
  }

  /** Drain the FIFO event queue through the `onEvent` sink (serialised). */
  async flushEvents(): Promise<void> {
    const run = this.flushChain.then(async () => {
      while (this.pendingEvents.length > 0) {
        const event = this.pendingEvents.shift();
        if (event === undefined) break;
        if (this.onEvent === null) continue;
        try {
          await this.onEvent(event);
        } catch {
          /* a failing sink must never kill the engine */
        }
      }
    });
    this.flushChain = run;
    return run;
  }
}

export default AvatarDelegationEngine;
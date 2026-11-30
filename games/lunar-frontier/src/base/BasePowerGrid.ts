/**
 * Lunar Frontier — Spec 39 Phase 1: Base Power Bus & Sun-Tracking Solar Arrays.
 *
 * Pure, dependency-free power-grid state machine for the home base (Spec 39 §2.1):
 *
 *  - **Dual-axis sun-tracking solar arrays** — motorized 12 m × 6 m photovoltaic
 *    trusses at the Touchdown Alpha surface datum. Every tick the array normal
 *    chases the live scene sun vector along the great circle:
 *        n(t) = slerp(n(t−1), L_sun, ω_track · Δt)
 *    and generation follows the cosine-cosine law:
 *        P_gen = N_arrays · P_peak · max(0, n · L_sun) · η_array
 *    with P_peak = 45.0 kW and η_array = 0.94 (gallium-arsenide cells).
 *  - **Subterranean battery storage vault (Tier 2)** — modular cells of
 *    250 kWh each: E_cap = N_cells × 250 kWh.
 *  - **State-of-charge integration** — dE/dt = (P_gen − P_load) / 3600 kWh per
 *    real second (configurable simulation timescale), clamped to [0, E_cap]
 *    with an emergency-blackout flag when E(t) ≤ 0 while P_load > P_gen.
 *
 * This module never imports Babylon.js, Web Audio or the `sqlite3` driver — it
 * runs headless under `NullEngine` harnesses and inside the client bundle. The
 * SQLite repository ({@link PowerGridRepository}) talks to an injected
 * structural {@link SqliteLike} executor (satisfied by `DatabaseManager`).
 *
 * Vector convention: everything here works in the *world* frame used across
 * the game — metres `(x, y lateral, z↑ elevation)` — NOT Babylon's y-up frame.
 * Callers converting from a Babylon `DirectionalLight` must flip accordingly
 * (`worldToBabylon` / `babylonToWorld` in `src/engine/CameraRig.ts`).
 *
 * Usage:
 *   const grid = new BasePowerGrid();
 *   grid.load();                                  // restore from storage
 *   const flow = grid.update(sunDir, dtSeconds);  // per-frame tick
 *   if (flow.isBlackout) haltNonEssentialSystems();
 */

// ---------------------------------------------------------------------------
// Solar array contracts (Spec 39 §2.1)
// ---------------------------------------------------------------------------

/** Panel width of one tracking truss, across the yaw axis (m). */
export const SOLAR_ARRAY_WIDTH_M = 12.0;

/** Panel length of one tracking truss, along the pitch axis (m). */
export const SOLAR_ARRAY_LENGTH_M = 6.0;

/** Panel surface area of one truss (m²): 12 × 6. */
export const SOLAR_ARRAY_AREA_M2 = SOLAR_ARRAY_WIDTH_M * SOLAR_ARRAY_LENGTH_M;

/** Nameplate DC peak output of one tracking array (kW). */
export const SOLAR_ARRAY_PEAK_KW = 45.0;

/** Array balance-of-system efficiency, gallium-arsenide cells (Spec 39 §2.1). */
export const SOLAR_ARRAY_EFFICIENCY = 0.94;

/**
 * Motorized dual-axis slew rate limit (rad/s). A real tracker moves at the
 * ~16.4 µrad/s lunar sidereal rate; the game clock compresses that to a
 * visually responsive but still smooth servo speed.
 */
export const SOLAR_TRACK_RATE_RAD_S = 0.05;

/** Alignment tolerance gate for the sun-tracking acceptance criterion (deg). */
export const TRACKING_ALIGNMENT_TOLERANCE_DEG = 2.0;

/** Arrays installed at Touchdown Alpha on a fresh colony (Spec 39 §2.1). */
export const DEFAULT_ARRAY_COUNT = 1;

/** World-frame footprint of the Touchdown Alpha solar farm datum (m). */
export const SOLAR_FARM_ANCHOR = { x: -25, y: 18 } as const;

/** Identifiers for installed tracking arrays ('array_0' .. 'array_{N-1}'). */
export function solarArrayId(index: number): string {
  return `array_${Math.trunc(index)}`;
}

/** Static definition + live aim of one installed tracking array. */
export interface SolarArrayUnit {
  /** Stable machine id, e.g. 'array_0'. */
  id: string;
  /** Display name for the base HUD card. */
  name: string;
  /** World-frame footprint centre of the pedestal (m, z↑ up). */
  anchor: { x: number; y: number };
  /** Nameplate peak output (kW). */
  peakKw: number;
  /** Array efficiency η ∈ [0, 1]. */
  efficiency: number;
  /** Panel width across yaw (m). */
  widthM: number;
  /** Panel length along pitch (m). */
  lengthM: number;
  /** Live unit panel normal (world frame, z↑). Always unit length. */
  normal: Vec3;
}

// ---------------------------------------------------------------------------
// Minimal vector math (world frame: x, y lateral, z↑ elevation)
// ---------------------------------------------------------------------------

/** Plain world-frame vector — keeps this module free of Babylon imports. */
export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

/** Numeric clamp that maps non-finite input to `min`. */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Euclidean length; 0 for non-finite components. */
export function vecLength(v: Vec3): number {
  if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) return 0;
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

/** Unit vector in the same direction; falls back to `fallback` on zero/non-finite. */
export function normalizeVec(v: Vec3, fallback: Vec3 = { x: 0, y: 0, z: 1 }): Vec3 {
  const len = vecLength(v);
  if (len < 1e-12) return { ...fallback };
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

/** Dot product of two world-frame vectors. */
export function dotVec(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

/**
 * Spherical linear interpolation between two unit vectors along the great
 * circle joining them, at fraction `t` ∈ [0, 1]:
 *
 *   slerp(a, b, t) = (sin((1−t)θ)·a + sin(tθ)·b) / sin θ,  θ = angle(a, b)
 *
 * Degenerate cases degenerate gracefully: `t ≤ 0` returns `a`, `t ≥ 1`
 * returns `b`, and anti-parallel pairs (sin θ ≈ 0) rotate through a fixed
 * perpendicular so the tracker never NaNs or stalls.
 */
export function slerpVec(a: Vec3, b: Vec3, t: number): Vec3 {
  const u = normalizeVec(a);
  const v = normalizeVec(b);
  const f = clamp(t, 0, 1);
  if (f === 0) return u;
  if (f === 1) return v;

  let d = clamp(dotVec(u, v), -1, 1);
  const sinTheta = Math.sqrt(Math.max(0, 1 - d * d));

  if (sinTheta < 1e-9) {
    if (d > 0) return v; // effectively identical
    // Anti-parallel: pick any perpendicular axis and step around it.
    const perp = normalizeVec(
      Math.abs(u.x) < 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 1, z: 0 },
    );
    // n⊥ = perp − (perp·u)u, then slerp in the half-plane u → n⊥.
    const k = dotVec(perp, u);
    const nPerp = normalizeVec({ x: perp.x - k * u.x, y: perp.y - k * u.y, z: perp.z - k * u.z });
    const half = (Math.PI / 2) * f * 2; // sweep the 180° arc at twice rate
    const c = Math.cos(half);
    const s = Math.sin(half);
    return normalizeVec({
      x: c * u.x + s * nPerp.x,
      y: c * u.y + s * nPerp.y,
      z: c * u.z + s * nPerp.z,
    });
  }

  const theta = Math.acos(d);
  const wa = Math.sin((1 - f) * theta) / sinTheta;
  const wb = Math.sin(f * theta) / sinTheta;
  return normalizeVec({
    x: wa * u.x + wb * v.x,
    y: wa * u.y + wb * v.y,
    z: wa * u.z + wb * v.z,
  });
}

/** Incidence angle θ (radians) between a unit panel normal and the sun dir. */
export function solarIncidenceAngle(normal: Vec3, sunDir: Vec3): number {
  const d = clamp(dotVec(normalizeVec(normal), normalizeVec(sunDir)), -1, 1);
  return Math.acos(d);
}

/**
 * Cosine-cosine photovoltaic generation law (Spec 39 §2.1):
 *
 *   P = P_peak · max(0, n · L_sun) · η
 *
 * Returns 0 when the sun is below the panel plane (n · L ≤ 0) or below the
 * local horizon (world z↑ ≤ 0 — the tracker chases the sun vector under the
 * horizon during the lunar night, so the raw cosine product alone would
 * keep the array "lit"; §2.1 requires the battery to carry the base instead).
 * Non-finite components are rejected as zero-yield, never as the fallback
 * zenith direction.
 */
export function solarGenerationKw(
  normal: Vec3,
  sunDir: Vec3,
  peakKw: number = SOLAR_ARRAY_PEAK_KW,
  efficiency: number = SOLAR_ARRAY_EFFICIENCY,
): number {
  if (
    !Number.isFinite(normal.x) || !Number.isFinite(normal.y) || !Number.isFinite(normal.z) ||
    !Number.isFinite(sunDir.x) || !Number.isFinite(sunDir.y) || !Number.isFinite(sunDir.z)
  ) {
    return 0;
  }
  const sun = normalizeVec(sunDir, { x: 0, y: 0, z: -1 });
  if (sun.z <= 0) return 0; // below the local horizon: no irradiance
  const cosIncidence = dotVec(normalizeVec(normal), sun);
  if (!Number.isFinite(cosIncidence) || cosIncidence <= 0) return 0;
  return peakKw * cosIncidence * clamp(efficiency, 0, 1);
}

// ---------------------------------------------------------------------------
// Dynamic grid state
// ---------------------------------------------------------------------------

/** Battery vault capacity per modular cell (kWh, Spec 39 §2.1). */
export const BATTERY_CELL_KWH = 250;

/** Depth tier at which the battery vault is installed (Spec 39 §2.1). */
export const BATTERY_VAULT_TIER = 2;

/** Default installed battery cells on a fresh Tier-2 vault handover. */
export const DEFAULT_BATTERY_CELLS = 2;

/** Energy epsilon below which the bus counts as empty (kWh). */
const EMPTY_ENERGY_EPS_KWH = 1e-9;

/** Mutable per-player power-grid state (Spec 39 §3 Phase 1). */
export interface PowerGridState {
  /** Number of installed tracking solar arrays (≥ 0). */
  arraysInstalled: number;
  /** Live unit panel normal of the primary array (world frame, z↑). */
  primaryNormal: Vec3;
  /** Installed battery cells in the Tier 2 vault (≥ 0). */
  batteryCells: number;
  /** State of charge of the vault right now (kWh, 0…E_cap). */
  storedEnergyKwh: number;
  /** Aggregate base electrical demand (kW, ≥ 0). */
  loadKw: number;
}

/** Fresh state: one Touchdown Alpha array aimed at zenith, empty vault. */
export function defaultPowerGridState(): PowerGridState {
  return {
    arraysInstalled: DEFAULT_ARRAY_COUNT,
    primaryNormal: { x: 0, y: 0, z: 1 },
    batteryCells: DEFAULT_BATTERY_CELLS,
    storedEnergyKwh: 0,
    loadKw: 0,
  };
}

/** Runtime shape check for deserialized / row-loaded state (never throws). */
export function validatePowerGridShape(state: unknown): state is PowerGridState {
  if (typeof state !== 'object' || state === null) return false;
  const s = state as Partial<PowerGridState>;
  const vecOk = (v: unknown): boolean =>
    typeof v === 'object' &&
    v !== null &&
    Number.isFinite((v as Vec3).x) &&
    Number.isFinite((v as Vec3).y) &&
    Number.isFinite((v as Vec3).z);
  return (
    typeof s.arraysInstalled === 'number' &&
    Number.isInteger(s.arraysInstalled) &&
    s.arraysInstalled >= 0 &&
    vecOk(s.primaryNormal) &&
    typeof s.batteryCells === 'number' &&
    Number.isInteger(s.batteryCells) &&
    s.batteryCells >= 0 &&
    typeof s.storedEnergyKwh === 'number' &&
    Number.isFinite(s.storedEnergyKwh) &&
    s.storedEnergyKwh >= 0 &&
    typeof s.loadKw === 'number' &&
    Number.isFinite(s.loadKw) &&
    s.loadKw >= 0
  );
}

/** Snapshot of the live power bus consumed by the HUD / probes. */
export interface PowerFlow {
  /** Total photovoltaic generation right now (kW). */
  pGenKw: number;
  /** Aggregate base demand right now (kW). */
  pLoadKw: number;
  /** Net bus balance P_gen − P_load (kW). Negative while discharging. */
  netKw: number;
  /** Vault state of charge (kWh). */
  storedEnergyKwh: number;
  /** Vault capacity E_cap = N_cells × 250 kWh. */
  capacityKwh: number;
  /** State of charge as a percentage (0…100). */
  socPercent: number;
  /** Emergency blackout: vault empty while demand exceeds generation. */
  isBlackout: boolean;
  /** Incidence angle of the primary array vs the last sun direction (rad). */
  incidenceAngleRad: number;
  /** Cosine of the primary-array incidence angle (max 0 applied). */
  incidenceCosine: number;
}

// ---------------------------------------------------------------------------
// localStorage persistence (client)
// ---------------------------------------------------------------------------

/** `localStorage` slot holding the client-side power-grid save. */
export const POWER_GRID_STORAGE_KEY = 'lunar_frontier_power_grid';

/** Minimal storage contract — structural subset of the DOM `Storage` API. */
export interface PowerGridStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Fallback whenever real `localStorage` is unavailable (headless/NullEngine). */
export class InMemoryPowerGridStorage implements PowerGridStorage {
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

/**
 * Resolve a usable {@link PowerGridStorage}: prefer the real `localStorage`
 * when it exists *and* survives a probe write (private-mode Safari throws on
 * `setItem`); otherwise return an in-memory instance so headless runs and
 * Node smoke scripts never crash.
 */
export function detectPowerGridStorage(): PowerGridStorage {
  const candidate = (globalThis as { localStorage?: PowerGridStorage }).localStorage;
  if (candidate !== undefined && candidate !== null) {
    try {
      const probeKey = `${POWER_GRID_STORAGE_KEY}.__probe__`;
      candidate.setItem(probeKey, '1');
      candidate.removeItem(probeKey);
      return candidate;
    } catch {
      /* fall through to memory */
    }
  }
  return new InMemoryPowerGridStorage();
}

/** Versioned save envelope so future phases can migrate old client saves. */
export interface PowerGridSaveEnvelope {
  version: number;
  savedAt: number;
  state: PowerGridState;
}

export const POWER_GRID_SAVE_VERSION = 1;

/** Serialize grid state into the versioned save-envelope JSON. */
export function serializePowerGridState(state: PowerGridState): string {
  const envelope: PowerGridSaveEnvelope = {
    version: POWER_GRID_SAVE_VERSION,
    savedAt: Date.now(),
    state,
  };
  return JSON.stringify(envelope);
}

/**
 * Parse + validate a save-envelope string. Returns `null` (never throws) on
 * malformed JSON, wrong version, or corrupted shape.
 */
export function deserializePowerGridState(raw: string): PowerGridState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const env = parsed as Partial<PowerGridSaveEnvelope>;
  if (env.version !== POWER_GRID_SAVE_VERSION) return null;
  if (env.state === undefined || !validatePowerGridShape(env.state)) return null;
  return env.state;
}

// ---------------------------------------------------------------------------
// SQLite persistence (server-authoritative, Spec 39 §3 Phase 1)
// ---------------------------------------------------------------------------

/** Structural subset of `DatabaseManager` (src/database.ts) — avoids importing
 *  the `sqlite3` driver into client-reachable code. */
export interface SqliteLike {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: unknown[]): Promise<{ lastID: number; changes: number }>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Idempotent `base_power_grid` schema migration (Spec 39 §3 Phase 1). */
export const POWER_GRID_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS base_power_grid (
    player_id TEXT PRIMARY KEY,
    arrays_installed INTEGER NOT NULL DEFAULT 1,
    battery_cells INTEGER NOT NULL DEFAULT 2,
    stored_energy_kwh REAL NOT NULL DEFAULT 0,
    load_kw REAL NOT NULL DEFAULT 0,
    normal_x REAL NOT NULL DEFAULT 0,
    normal_y REAL NOT NULL DEFAULT 0,
    normal_z REAL NOT NULL DEFAULT 1,
    updated_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_base_power_grid_updated
    ON base_power_grid (updated_at);
`;

interface PowerGridRow {
  player_id: string;
  arrays_installed: number;
  battery_cells: number;
  stored_energy_kwh: number;
  load_kw: number;
  normal_x: number;
  normal_y: number;
  normal_z: number;
  updated_at: string | null;
}

/**
 * Server-side repository for the authoritative per-player power-grid shard.
 * Mirrors `DatabaseManager`'s promise-wrapped style; takes any
 * {@link SqliteLike} executor so it is testable without the real driver.
 */
export class PowerGridRepository {
  constructor(private readonly db: SqliteLike) {}

  /** Apply the idempotent `base_power_grid` table + index migration. */
  async migrate(): Promise<void> {
    await this.db.exec(POWER_GRID_SCHEMA_SQL);
  }

  /** Upsert the player's grid state; returns the persisted state. */
  async saveState(playerId: string, state: PowerGridState): Promise<PowerGridState> {
    const now = new Date().toISOString();
    const n = normalizeVec(state.primaryNormal);
    await this.db.run(
      `INSERT INTO base_power_grid
         (player_id, arrays_installed, battery_cells, stored_energy_kwh, load_kw,
          normal_x, normal_y, normal_z, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(player_id) DO UPDATE SET
         arrays_installed = excluded.arrays_installed,
         battery_cells = excluded.battery_cells,
         stored_energy_kwh = excluded.stored_energy_kwh,
         load_kw = excluded.load_kw,
         normal_x = excluded.normal_x,
         normal_y = excluded.normal_y,
         normal_z = excluded.normal_z,
         updated_at = excluded.updated_at`,
      [
        playerId,
        clamp(Math.trunc(state.arraysInstalled), 0, Number.MAX_SAFE_INTEGER),
        clamp(Math.trunc(state.batteryCells), 0, Number.MAX_SAFE_INTEGER),
        clamp(state.storedEnergyKwh, 0, Number.MAX_SAFE_INTEGER),
        clamp(state.loadKw, 0, Number.MAX_SAFE_INTEGER),
        n.x,
        n.y,
        n.z,
        now,
      ],
    );
    const persisted = await this.getState(playerId);
    if (persisted === undefined) {
      throw new Error(`PowerGridRepository: upsert did not persist state for "${playerId}".`);
    }
    return persisted;
  }

  /** Load the player's grid state; `undefined` if no row exists yet. */
  async getState(playerId: string): Promise<PowerGridState | undefined> {
    const row = await this.db.get<PowerGridRow>(
      `SELECT player_id, arrays_installed, battery_cells, stored_energy_kwh, load_kw,
              normal_x, normal_y, normal_z, updated_at
         FROM base_power_grid WHERE player_id = ?`,
      [playerId],
    );
    if (row === undefined) return undefined;
    return {
      arraysInstalled: clamp(Math.trunc(row.arrays_installed), 0, Number.MAX_SAFE_INTEGER),
      primaryNormal: normalizeVec({ x: row.normal_x, y: row.normal_y, z: row.normal_z }),
      batteryCells: clamp(Math.trunc(row.battery_cells), 0, Number.MAX_SAFE_INTEGER),
      storedEnergyKwh: clamp(row.stored_energy_kwh, 0, Number.MAX_SAFE_INTEGER),
      loadKw: clamp(row.load_kw, 0, Number.MAX_SAFE_INTEGER),
    };
  }

  /** Delete the player's grid shard; returns the number of rows removed. */
  async deleteState(playerId: string): Promise<number> {
    const res = await this.db.run('DELETE FROM base_power_grid WHERE player_id = ?', [playerId]);
    return res.changes;
  }
}

// ---------------------------------------------------------------------------
// State machine facade
// ---------------------------------------------------------------------------

export interface BasePowerGridOptions {
  /** Storage backend; defaults to {@link detectPowerGridStorage}. */
  storage?: PowerGridStorage;
  /** Player id label (defaults to `'local'` for client sessions). */
  playerId?: string;
  /** Starting state overrides (merged over {@link defaultPowerGridState}). */
  initial?: Partial<PowerGridState>;
  /** Persist automatically after every update / install / reset (default false —
   *  the tick runs every frame, so autosave is throttled by {@link saveEveryS}). */
  autosave?: boolean;
  /** Autosave throttle interval while autosave is on (seconds of sim time). */
  saveEveryS?: number;
  /** Simulation timescale: simulated seconds per real second (default 1). */
  timeScale?: number;
  /** Motorized slew rate override (rad/s, default {@link SOLAR_TRACK_RATE_RAD_S}). */
  trackRateRadS?: number;
}

/**
 * Client-facing power-bus state machine: sun-tracking solar arrays,
 * cosine-law generation, battery charge/discharge integration with smooth
 * blackout transitions, and versioned localStorage persistence. Server code
 * should additionally mirror state through {@link PowerGridRepository} for
 * authority.
 */
export class BasePowerGrid {
  private readonly storage: PowerGridStorage;
  private readonly autosave: boolean;
  private readonly saveEveryS: number;
  private readonly trackRateRadS: number;
  /** Simulated seconds accumulated since the last autosave. */
  private sinceLastSave = 0;
  /** Timescale: simulated seconds per real second. */
  private timeScale: number;

  private state: PowerGridState;
  private arrays: SolarArrayUnit[] = [];

  /** Last observed sun direction (world frame unit vector, z↑). */
  private sunDir: Vec3 = { x: 0, y: 0, z: 1 };
  /** Last computed flow snapshot (also recomputed on demand). */
  private lastFlow: PowerFlow;

  readonly playerId: string;

  constructor(options: BasePowerGridOptions = {}) {
    this.storage = options.storage ?? detectPowerGridStorage();
    this.autosave = options.autosave ?? false;
    this.saveEveryS = options.saveEveryS ?? 15;
    this.timeScale =
      options.timeScale !== undefined && Number.isFinite(options.timeScale) && options.timeScale > 0
        ? options.timeScale
        : 1;
    this.trackRateRadS =
      options.trackRateRadS !== undefined && Number.isFinite(options.trackRateRadS)
        ? Math.max(0, options.trackRateRadS)
        : SOLAR_TRACK_RATE_RAD_S;
    this.playerId = options.playerId ?? 'local';

    this.state = this.sanitize({ ...defaultPowerGridState(), ...(options.initial ?? {}) });
    this.rebuildArrays();
    this.lastFlow = this.computeFlow(0, 0);
  }

  // -- persistence -----------------------------------------------------------

  /** Restore grid state from storage. Returns `true` when a valid save was
   *  found and applied, `false` (fresh state kept) otherwise. */
  load(): boolean {
    const raw = this.storage.getItem(POWER_GRID_STORAGE_KEY);
    if (raw === null) return false;
    const restored = deserializePowerGridState(raw);
    if (restored === null) return false;
    this.state = this.sanitize(restored);
    this.rebuildArrays();
    this.lastFlow = this.computeFlow(0, 0);
    return true;
  }

  /** Persist the current grid state to storage. */
  save(): void {
    this.storage.setItem(POWER_GRID_STORAGE_KEY, serializePowerGridState(this.getState()));
    this.sinceLastSave = 0;
  }

  /** Wipe the stored save and reset to the touchdown configuration. */
  reset(): void {
    this.storage.removeItem(POWER_GRID_STORAGE_KEY);
    this.state = defaultPowerGridState();
    this.rebuildArrays();
    this.lastFlow = this.computeFlow(0, 0);
  }

  // -- state reads -----------------------------------------------------------

  /** Snapshot copy of the persisted grid state. */
  getState(): PowerGridState {
    return {
      ...this.state,
      primaryNormal: { ...this.state.primaryNormal },
    };
  }

  /** Installed tracking arrays (static definition + live normal). */
  getArrays(): SolarArrayUnit[] {
    return this.arrays.map((a) => ({ ...a, anchor: { ...a.anchor }, normal: { ...a.normal } }));
  }

  /** Vault capacity E_cap = N_cells × 250 kWh. */
  getCapacityKwh(): number {
    return this.state.batteryCells * BATTERY_CELL_KWH;
  }

  /** Live power-bus snapshot without ticking the integrator. */
  peekFlow(): PowerFlow {
    const sun = this.sunDir;
    const pGen = this.totalGenerationKw(sun);
    return this.computeFlow(pGen, solarIncidenceAngle(this.state.primaryNormal, sun));
  }

  /**
   * The flow snapshot produced by the most recent {@link update} (or the
   * initial zero-flow before the first tick). Useful for HUD/HUD-adjacent
   * probes that must not re-integrate or re-slew.
   */
  getLastFlow(): PowerFlow {
    return this.lastFlow;
  }

  /** Current emergency-blackout flag (vault empty while load > generation). */
  isBlackout(): boolean {
    return this.peekFlow().isBlackout;
  }

  // -- transitions -----------------------------------------------------------

  /**
   * Commission one more dual-axis tracking array at the surface farm. The new
   * array joins with its normal parallel to the primary (sunward if a sun
   * direction has already been observed). Returns the updated array count.
   */
  addSolarArray(): number {
    this.state.arraysInstalled = clamp(
      this.state.arraysInstalled + 1,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    this.rebuildArrays();
    this.afterMutation();
    return this.state.arraysInstalled;
  }

  /** Remove the highest-indexed array (down to 0). Returns the new count. */
  removeSolarArray(): number {
    this.state.arraysInstalled = clamp(
      this.state.arraysInstalled - 1,
      0,
      Number.MAX_SAFE_INTEGER,
    );
    this.rebuildArrays();
    this.afterMutation();
    return this.state.arraysInstalled;
  }

  /** Add modular 250 kWh cells to the Tier 2 vault. Returns the new capacity. */
  addBatteryCells(cells: number): number {
    if (!Number.isFinite(cells) || cells <= 0) return this.getCapacityKwh();
    this.state.batteryCells = clamp(
      this.state.batteryCells + Math.trunc(cells),
      0,
      Number.MAX_SAFE_INTEGER,
    );
    // Sanitize keeps stored energy within the (grown) capacity.
    this.state.storedEnergyKwh = clamp(
      this.state.storedEnergyKwh,
      0,
      this.getCapacityKwh(),
    );
    this.afterMutation();
    return this.getCapacityKwh();
  }

  /** Set the aggregate base electrical demand (kW). */
  setLoadKw(kw: number): void {
    this.state.loadKw = clamp(kw, 0, Number.MAX_SAFE_INTEGER);
    this.lastFlow = this.computeFlow(this.totalGenerationKw(this.sunDir), undefined);
  }

  /** Set the simulation timescale (simulated seconds per real second). */
  setTimeScale(scale: number): void {
    if (Number.isFinite(scale) && scale > 0) this.timeScale = scale;
  }

  /** Directly set the primary array normal (debug / authoring; unitized). */
  setPrimaryNormal(normal: Vec3): void {
    this.state.primaryNormal = normalizeVec(normal);
    for (const a of this.arrays) a.normal = { ...this.state.primaryNormal };
  }

  /**
   * Advance the grid one frame (Spec 39 §2.1):
   *
   *  1. Slew every array normal toward `sunDir` at most `ω_track · Δt` along
   *     the great circle (slerp fraction = ω·Δt / π, clamped to 1).
   *  2. Evaluate P_gen = N · P_peak · max(0, n·L) · η.
   *  3. Integrate dE = (P_gen − P_load) · Δt_sim / 3600 kWh, clamped [0, E_cap].
   *  4. Raise/lower the emergency blackout flag.
   *
   * `sunDir` is a world-frame vector (z↑) pointing *from the base toward the
   * sun*; zero/NaN vectors are ignored for the slew but never corrupt state.
   */
  update(sunDir: Vec3, dtSeconds: number): PowerFlow {
    const safeDt = Number.isFinite(dtSeconds) && dtSeconds > 0 ? dtSeconds : 0;
    const simDt = safeDt * this.timeScale;

    // 1. Sun-tracking slerp (only when we have a usable sun direction).
    let sun = this.sunDir;
    if (
      typeof sunDir === 'object' &&
      sunDir !== null &&
      Number.isFinite(sunDir.x) &&
      Number.isFinite(sunDir.y) &&
      Number.isFinite(sunDir.z) &&
      vecLength(sunDir) > 1e-12
    ) {
      sun = normalizeVec(sunDir);
      this.sunDir = { ...sun };
    }

    if (safeDt > 0) {
      // Fraction of a 180° arc the servo can sweep in Δt (π rad total).
      const fraction = clamp((this.trackRateRadS * simDt) / Math.PI, 0, 1);
      for (const a of this.arrays) {
        a.normal = slerpVec(a.normal, sun, fraction);
      }
      this.state.primaryNormal = this.arrays.length > 0
        ? { ...this.arrays[0]!.normal }
        : slerpVec(this.state.primaryNormal, sun, fraction);
    }

    // 2. Generation + 3. state-of-charge integration.
    const pGen = this.totalGenerationKw(sun);
    if (safeDt > 0) {
      const netKwh = ((pGen - this.state.loadKw) * simDt) / 3600;
      this.state.storedEnergyKwh = clamp(
        this.state.storedEnergyKwh + netKwh,
        0,
        this.getCapacityKwh(),
      );
    }

    // 4. Blackout evaluation + flow snapshot.
    const flow = this.computeFlow(pGen, solarIncidenceAngle(this.state.primaryNormal, sun));
    this.lastFlow = flow;

    if (this.autosave && safeDt > 0) {
      this.sinceLastSave += simDt;
      if (this.sinceLastSave >= this.saveEveryS) this.save();
    }

    return flow;
  }

  // -- internals -------------------------------------------------------------

  /** Σ over installed arrays of P_peak · max(0, n·L) · η. */
  private totalGenerationKw(sun: Vec3): number {
    if (this.arrays.length === 0) return 0;
    let p = 0;
    for (const a of this.arrays) {
      p += solarGenerationKw(a.normal, sun, a.peakKw, a.efficiency);
    }
    return clamp(p, 0, Number.MAX_SAFE_INTEGER);
  }

  /** Build a flow snapshot from generation + incidence readings. */
  private computeFlow(pGenKw: number, incidenceAngleRad?: number): PowerFlow {
    const capacity = this.getCapacityKwh();
    const net = pGenKw - this.state.loadKw;
    const empty = this.state.storedEnergyKwh <= EMPTY_ENERGY_EPS_KWH;
    const cosRaw = dotVec(normalizeVec(this.state.primaryNormal), normalizeVec(this.sunDir));
    const cos = Number.isFinite(cosRaw) && cosRaw > 0 ? cosRaw : 0;
    return {
      pGenKw,
      pLoadKw: this.state.loadKw,
      netKw: net,
      storedEnergyKwh: this.state.storedEnergyKwh,
      capacityKwh: capacity,
      socPercent: capacity > 0 ? clamp((this.state.storedEnergyKwh / capacity) * 100, 0, 100) : 0,
      isBlackout: empty && net < 0,
      incidenceAngleRad:
        incidenceAngleRad !== undefined ? incidenceAngleRad : solarIncidenceAngle(this.state.primaryNormal, this.sunDir),
      incidenceCosine: cos,
    };
  }

  /** Keep the SolarArrayUnit roster in sync with `arraysInstalled`. */
  private rebuildArrays(): void {
    const count = clamp(Math.trunc(this.state.arraysInstalled), 0, 1024);
    const next: SolarArrayUnit[] = [];
    for (let i = 0; i < count; i += 1) {
      // Fan out footprints along +y of the farm anchor, 14 m pitch.
      const anchor = {
        x: SOLAR_FARM_ANCHOR.x,
        y: SOLAR_FARM_ANCHOR.y + i * (SOLAR_ARRAY_LENGTH_M + 8),
      };
      next.push({
        id: solarArrayId(i),
        name: `Tracking Solar Array ${String.fromCharCode(65 + (i % 26))}`,
        anchor,
        peakKw: SOLAR_ARRAY_PEAK_KW,
        efficiency: SOLAR_ARRAY_EFFICIENCY,
        widthM: SOLAR_ARRAY_WIDTH_M,
        lengthM: SOLAR_ARRAY_LENGTH_M,
        normal: { ...this.state.primaryNormal },
      });
    }
    this.arrays = next;
  }

  /** Post-mutation bookkeeping: refresh flow, respect autosave. */
  private afterMutation(): void {
    this.lastFlow = this.computeFlow(this.totalGenerationKw(this.sunDir), undefined);
    if (this.autosave) this.save();
  }

  /** Clamp every field into legal range; re-anchor SoC to capacity. */
  private sanitize(state: PowerGridState): PowerGridState {
    const batteryCells = clamp(Math.trunc(state.batteryCells), 0, Number.MAX_SAFE_INTEGER);
    const capacity = batteryCells * BATTERY_CELL_KWH;
    return {
      arraysInstalled: clamp(Math.trunc(state.arraysInstalled), 0, Number.MAX_SAFE_INTEGER),
      primaryNormal: normalizeVec(state.primaryNormal),
      batteryCells,
      storedEnergyKwh: clamp(state.storedEnergyKwh, 0, capacity),
      loadKw: clamp(state.loadKw, 0, Number.MAX_SAFE_INTEGER),
    };
  }
}

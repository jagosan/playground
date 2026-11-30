/**
 * Lunar Frontier — glassmorphic DOM telemetry HUD & commodity trade terminal
 * (Spec 13 §3, ADR-013-1, TASK-PLAY-054).
 *
 * Per ADR-013-1 the HUD is an HTML/CSS overlay (`#lunar-hud`) floating over
 * the Babylon `<canvas>` — crisp text on high-DPI screens, zero texture-draw
 * overhead, and a real keyboard/pointer-navigable market dialog. Nothing in
 * this file touches WebGL: it is pure DOM, so it renders in a browser and is
 * equally inspectable by a headless harness that injects a minimal
 * `Document`-shaped object.
 *
 * Panels (spec 13 §3, spec 14 §3.4/§3.5):
 *   • Compass        — top-centre bearing tape (0°–360° + cardinals) with
 *                      tracking pins for 🚗 rover, 🏛️ faction base, 💎 vein,
 *                      and the Spec 32 §2.6 gold ▼ POI nav chevron.
 *   • Tutorial       — top-right `MISSION ONBOARDING` checklist (5 steps).
 *   • Life support   — Oxygen % bar, EVA battery % bar, suit headlight lamp,
 *                      RCS fuel, altitude / ground-contact readouts.
 *   • Buggy dashboard— speedometer (m/s AND km/h), cargo bar (0–500 kg),
 *                      traction-battery %, headlight lamp, status chips.
 *   • Scanner        — Handheld Mineral Scanner: nearest vein id, kind,
 *                      purity, remaining units, range.
 *   • Prompts        — proximity prompts: `[E] Drive Buggy`, `[M] Mine Vein`,
 *                      `[C] Stake Claim`, `[T] Trade`.
 *   • Trade terminal — live market book (base/buy/sell/reserve/held per
 *                      commodity) + order form with instant feedback.
 *
 * All mutation flows through explicit, idempotent update methods so
 * `ClientApp` can drive every panel from entity telemetry or network frames,
 * and the smoke harness can assert on DOM text without any renderer.
 */

// Spec 26 §3.5.1: the heist overlay paints the TrainHeistDirector's
// telemetry. `import type` is erased at compile time — the HUD keeps its
// zero-RUNTIME-import contract (no Babylon/engine code lands in HUD bundles).
import type { HeistTelemetry } from '../quests/TrainHeistDirector.ts';

// ---------------------------------------------------------------------------
// Types & constants
// ---------------------------------------------------------------------------

export const HUD_ROOT_ID = 'lunar-hud';
export const HUD_TRADE_ID = 'lunar-hud-trade';
export const HUD_COMPASS_ID = 'lunar-hud-compass';
export const HUD_TUTORIAL_ID = 'lunar-hud-tutorial';

// Spec 21 §4.1: Topographic map overlay
export const HUD_MAP_ROOT_ID = 'lunar-map-overlay';
export const HUD_MAP_ID = 'lunar-topo-canvas';
export const HUD_LAP_ID = 'lunar-hud-lap';
/** Spec 18 §6.2 — narrative comms terminal (glassmorphic CRT panel). */
export const HUD_COMMS_ID = 'lunar-hud-comms';
/** Spec 18 §6.1 — 2D screen-edge clamped hint arrow element. */
export const HUD_HINT_ARROW_ID = 'lunar-hud-hint-arrow';
/**
 * Spec 19 §2.2.2 / ADR-3 — floating operational toast banner. Every gameplay
 * feedback message (mining, mount, capacity rejections) surfaces here at
 * top-centre instead of hiding inside the trade terminal's feedback line.
 */
export const HUD_TOAST_ID = 'lunar-hud-toast';
/** Auto-dismiss window for the toast banner (spec 19 §2.2.2: 3.5 s). */
export const HUD_TOAST_DISMISS_MS = 3500;

// ---------------------------------------------------------------------------
// Spec 30 §2.3 — HUD visibility mode machine
// ---------------------------------------------------------------------------

/**
 * Spec 30 §2.3.3 tri-state HUD visibility lifecycle:
 * - `standard`: full glassmorphic HUD (telemetry, comms, gauges, compass).
 * - `minimal`: stripped tactical HUD — bulky comms cards, the tutorial /
 *   quest checklist, and the lap panel are suppressed; compact life-support
 *   pills, the digital speed readout, and the center crosshair reticle stay.
 * - `hidden`: cinematic mode — the overlay renders at `opacity: 0` with
 *   `pointer-events: none`, so mouse look and mining laser fall straight
 *   through to the 3D canvas.
 */
export type HUDMode = 'standard' | 'minimal' | 'hidden';

/** Canonical cycle order: standard → minimal → hidden → standard. */
export const HUD_MODES: readonly HUDMode[] = ['standard', 'minimal', 'hidden'];

/**
 * Session persistence key (Spec 30 §2.3.4). Every access goes through the
 * guarded helpers below — Safari private mode / headless Node throw on touch.
 */
export const HUD_MODE_STORAGE_KEY = 'lunar_frontier_hud_mode';

/** Mode-switch toast (`#lunar-hud-mode-toast`, upper-right corner). */
export const HUD_MODE_TOAST_ID = 'lunar-hud-mode-toast';
/** Toast auto-fade window (Spec 30 §2.3.3: 1.5 s). */
export const HUD_MODE_TOAST_MS = 1500;

/** Exact toast copy per mode (Spec 30 §2.3.3 — verbatim contract strings). */
export const HUD_MODE_TOAST_TEXT: Readonly<Record<HUDMode, string>> = {
  standard: 'UI: STANDARD',
  minimal: 'UI: MINIMAL [Press U for Standard]',
  hidden: 'UI: CINEMATIC HIDDEN [Press U to Restore]',
};

/** Narrow an arbitrary value (e.g. a localStorage read) to a HUDMode. */
export function isHudMode(value: unknown): value is HUDMode {
  return value === 'standard' || value === 'minimal' || value === 'hidden';
}

/* --------------------------------------------------------------------------
 * Spec 33 §2.4 Phase 4 — responsive mobile breakpoint.
 *
 * Below this viewport width the compass tape collapses to 50 vw, life
 * support aggregates into the O₂ / Power / Speed pill, and the trade /
 * map modals switch to touch-scroll sheets with ≥ 44 px tap targets.
 * `hud.css` mirrors {@link HUD_MOBILE_MEDIA_QUERY} verbatim in its
 * `@media` blocks; this class is the JS-visible state hook (harness
 * assertions, prompt re-glyphing, future phases) that `setMobileCompact`
 * toggles on `#lunar-hud` and `#lunar-hud-trade`.
 * ----------------------------------------------------------------------- */

/** Viewport width (px) at/under which the compact mobile HUD layout applies. */
export const HUD_MOBILE_BREAKPOINT_PX = 960;

/** Media query string mirrored 1:1 by the Phase 4 blocks in `hud.css`. */
export const HUD_MOBILE_MEDIA_QUERY = `(max-width: ${HUD_MOBILE_BREAKPOINT_PX}px)`;

/** Class added to the HUD roots while the compact layout is active. */
export const HUD_MOBILE_COMPACT_CLASS = 'hud-mobile-compact';

/** Duck-typed `window.matchMedia()` result (headless Node has neither). */
interface MediaQueryListish {
  matches: boolean;
  addEventListener?(type: string, listener: (event: { matches: boolean }) => void): void;
  removeEventListener?(type: string, listener: (event: { matches: boolean }) => void): void;
  /** Legacy Safari/Safari-13 change binding. */
  addListener?(listener: (event: { matches: boolean }) => void): void;
  removeListener?(listener: (event: { matches: boolean }) => void): void;
}

/** Safe localStorage read — undefined on absent / throwing / bad value. */
function readStoredHudMode(): HUDMode | undefined {
  try {
    const ls = (globalThis as {
      localStorage?: { getItem?: (key: string) => string | null };
    }).localStorage;
    if (ls === undefined || typeof ls.getItem !== 'function') return undefined;
    const value = ls.getItem(HUD_MODE_STORAGE_KEY);
    return isHudMode(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Safe localStorage write — silently inert when storage is hostile. */
function writeStoredHudMode(mode: HUDMode): void {
  try {
    const ls = (globalThis as {
      localStorage?: { setItem?: (key: string, value: string) => void };
    }).localStorage;
    if (ls === undefined || typeof ls.setItem !== 'function') return;
    ls.setItem(HUD_MODE_STORAGE_KEY, mode);
  } catch {
    /* private mode / quota — persistence is best-effort, never fatal */
  }
}

/**
 * Spec 24 Phase 3 — intro flight-telemetry overlay (`#lunar-hud-intro`).
 * Hosts the descent altimeter, cabin-pressure gauge + staging beacon, and the
 * hold-to-skip radial progress ring (blueprint §3.1 / Spec 24 §2.2–§2.4).
 */
export const HUD_INTRO_ID = 'lunar-hud-intro';

/** Spec 25 §2.5 — audio mixer panel (`#lunar-hud-audio`). */
export const HUD_AUDIO_ID = 'lunar-hud-audio';

/**
 * Spec 26 §3.5.1 — "Operation Gilded Serpent" heist overlay
 * (`#lunar-hud-heist`): high-speed intercept radar, depot breach countdown
 * bar, Mag-Lock decryption circular dial, and the contraband inventory pill.
 * Hidden while the heist phase is `INACTIVE`.
 */
export const HUD_HEIST_ID = 'lunar-hud-heist';

/**
 * Depot countdown full-scale (s) — local mirror of
 * `TrainHeistDirector.DEPOT_COUNTDOWN_S` (Spec 26 §3.3.4: exactly 44.0 s);
 * the zero-runtime-import contract keeps the two files independent.
 */
export const HUD_HEIST_COUNTDOWN_FULL_S = 44.0;

/** Crimson/critical threshold (s) — mirror of `BAILOUT_WARNING_S` (§3.3.4). */
export const HUD_HEIST_CRITICAL_S = 30.0;

/** Contraband pill slots — canonical loot table 3 + 1 + 2 = 6 (§3.3.3). */
export const HUD_HEIST_LOOT_SLOTS = 6;

/** Lateral-distance radar bar full-scale (m) — a palm past the 5.5 m band. */
export const HUD_HEIST_LAT_FULL_M = 6.0;

// -- Spec 27 §3.5.1: Gauss Needle gunner fire-control overlay ------------------

/**
 * Spec 27 §3.5.1 — Mass Accelerator Fire Control Suite (`#lunar-hud-gunner`):
 * ballistic crosshair (0.1° barrel readouts), the pulsating "Ghost Target"
 * lead diamond with ±1.5° green lock snap, hemispherical sky-track radar,
 * the vertical capacitor charge gauge with optimal-velocity bracket, and the
 * amber/crimson USP intercept banner. Hidden while no export session runs.
 */
export const HUD_GUNNER_ID = 'lunar-hud-gunner';

/**
 * Spec 27 §3.5.1 item 2: lead-pip alignment tolerance (deg, inclusive band).
 * Inside ±1.5° azimuth AND ±1.5° elevation the diamond snaps to a solid
 * green (`#00e676`) lock indicator.
 */
export const HUD_GUNNER_LOCK_TOL_DEG = 1.5;

/** Charge-gauge scale ends — mirrors MassAccelerator V_MIN/V_MAX (§3.4.2). */
export const HUD_CAP_MIN_MPS = 180;
export const HUD_CAP_MAX_MPS = 420;

/** USP intercept clock full scale (s) — mirror of `USP_INTERCEPT_COUNTDOWN_S`. */
export const HUD_EXPORT_USP_FULL_S = 45.0;

// -- Spec 29 Phase 5: climbing altimeter + comms landmark banner ----------------

/**
 * Spec 29 §4.2 — climbing telemetry strip (`#lunar-hud-climb`): the vertical
 * altimeter tape a climber reads on the rungs (`ALT +42.5m [DECK 48m]`) plus
 * the vertical-speed channel (`+2.2 m/s`, or `HOLD` on the mechanical brake).
 * Painted while the suit is latched to a ladder or standing near the tower;
 * retracts cleanly (`is-hidden`) on `null`.
 */
export const HUD_CLIMB_ID = 'lunar-hud-climb';

/**
 * Spec 29 Phase 5 — comms landmark banner (`#lunar-hud-landmark`): the
 * "FRONTIER RELAY 04" arrival notification floated when the player first
 * reaches the radio tower / steps onto the observation deck.
 */
export const HUD_LANDMARK_ID = 'lunar-hud-landmark';

/** Landmark banner auto-dismiss window (ms). */
export const HUD_LANDMARK_DISMISS_MS = 4500;

/** |climbRate| at or below this reads as the mechanical hold (`HOLD`). */
export const HUD_CLIMB_HOLD_EPS = 0.05;

// -- Spec 39 Phase 5: Colony Base Overview HUD Management Card ----------------

/**
 * Spec 39 §3 Phase 5 — Base Management Card (`#lunar-hud-base-overview`),
 * toggled via `[B]` or a base terminal interaction. Displays:
 *  - Power Grid status (P_gen, P_load, Battery % with time-to-empty estimation)
 *  - Water buffer levels and daily consumption rates
 *  - Hydroponic growth progress bars (primary cycle + 4 bioreactor columns)
 */
export const HUD_BASE_OVERVIEW_ID = 'lunar-hud-base-overview';
/** Alias for {@link HUD_BASE_OVERVIEW_ID}. */
export const HUD_BASE_ID = HUD_BASE_OVERVIEW_ID;

/** Canonical Tier 1 hydroponic bioreactor column count (Spec 39 §2.3). */
export const HUD_BASE_HYDROPONIC_COLUMNS = 4;
/** Default purified water reservoir capacity (L, Spec 39 §3 Phase 2). */
export const HUD_BASE_DEFAULT_WATER_CAPACITY_L = 1000;
/** Default hydroponic vat local nutrient buffer capacity (L, Spec 39 §2.3). */
export const HUD_BASE_DEFAULT_BUFFER_CAPACITY_L = 50;
/** Default battery vault capacity for 2 modular cells (2 × 250 kWh). */
export const HUD_BASE_DEFAULT_BATTERY_CAPACITY_KWH = 500;
/** Purified water consumption per active hydroponic column (L/h, Spec 39 §2.3). */
export const HUD_BASE_WATER_L_PER_H_PER_COLUMN = 0.5;
/** Hours per standard 24-hour day for daily water consumption rate. */
export const HUD_BASE_HOURS_PER_DAY = 24;

/**
 * Spec 39 Phase 5 — Base Overview telemetry snapshot handed to
 * {@link LunarHUD.updateBaseOverview}. Declared with zero runtime imports so
 * the HUD maintains its headless contract.
 */
export interface HudBaseOverviewTelemetry {
  /** Instantaneous solar electrical generation P_gen (kW). */
  pGenKw: number;
  /** Aggregate colony electrical load P_load (kW). */
  pLoadKw: number;
  /** Battery state of charge (0..100 %). */
  batteryPercent: number;
  /** Stored energy in the Tier 2 molten-salt battery vault (kWh). */
  storedEnergyKwh?: number;
  /** Total battery capacity E_cap (kWh, default 500 kWh). */
  capacityKwh?: number;
  /**
   * Optional explicit time-to-empty estimation in hours (`null` / `Infinity`
   * when charging or balanced). When omitted, computed automatically from
   * `storedEnergyKwh` (or `batteryPercent / 100 * capacityKwh`) divided by
   * `pLoadKw - pGenKw`.
   */
  timeToEmptyHours?: number | null;
  /** Emergency blackout flag (vault empty while P_load > P_gen). */
  isBlackout?: boolean;
  /** Number of installed dual-axis sun-tracking solar arrays. */
  arraysInstalled?: number;
  /** Number of installed 250 kWh battery cells. */
  batteryCells?: number;

  /** Purified water output reservoir level (L, 0..1000). */
  waterReservoirL: number;
  /** Purified water output reservoir capacity (L, default 1000). */
  waterReservoirCapacityL?: number;
  /** Hydroponic vat local nutrient water buffer level (L, 0..50). */
  waterBufferL?: number;
  /** Hydroponic vat local nutrient water buffer capacity (L, default 50). */
  waterBufferCapacityL?: number;
  /**
   * Daily water consumption rate (L/day). When omitted, computed from
   * `activeColumnCount` (default 4) × 0.5 L/h × 24 h = 48.0 L/day.
   */
  dailyWaterConsumptionL?: number;
  /** Bottled 8 kg LOX cylinders ready for export (optional). */
  loxCylindersBottled?: number;

  /** Primary / aggregate hydroponic growth cycle progress (0..100 %). */
  hydroponicGrowthPercent: number;
  /**
   * Optional per-column growth progress bars (0..100 % for each column).
   * When omitted, active columns mirror `hydroponicGrowthPercent` and
   * inactive columns read 0 %.
   */
  columnGrowthPercents?: readonly number[];
  /** Active cultivation columns (0..4, default 4). */
  activeColumnCount?: number;
  /** Synthetic food packs currently in the colony pantry crate. */
  foodPackCount?: number;
  /** Colony pantry crate capacity (default 64). */
  pantryCapacity?: number;
  /** Operational phase label ('growing' | 'starved_water' | 'unpowered' | 'pantry_full' | 'idle'). */
  hydroponicsPhase?: string;
}

/**
 * Pure time-to-empty estimator (hours, Spec 39 Phase 5):
 *  - When net drain `P_load - P_gen > 0` and `storedEnergyKwh > 0`, returns
 *    `storedEnergyKwh / (P_load - P_gen)` hours.
 *  - When `storedEnergyKwh <= 0` while `P_load > P_gen`, returns `0`.
 *  - When `P_gen >= P_load` (battery charging or stable), returns `null`.
 */
export function computeBatteryTimeToEmptyHours(
  pGenKw: number,
  pLoadKw: number,
  storedEnergyKwh: number,
): number | null {
  const gen = Number.isFinite(pGenKw) ? Math.max(0, pGenKw) : 0;
  const load = Number.isFinite(pLoadKw) ? Math.max(0, pLoadKw) : 0;
  const energy = Number.isFinite(storedEnergyKwh) ? Math.max(0, storedEnergyKwh) : 0;
  const netDrainKw = load - gen;
  if (netDrainKw <= 1e-9) return null;
  if (energy <= 1e-9) return 0;
  return energy / netDrainKw;
}

/**
 * Format a battery time-to-empty estimate (hours) for the Base Overview Card:
 *  - `0` -> `'0.0h (EMPTY)'`
 *  - Finite `> 0` -> `'25.0h'`
 *  - `null` / `Infinity` -> `'∞ (CHARGING)'` when `netKw > 0`, else `'∞ (STABLE)'`
 */
export function formatTimeToEmpty(
  hours: number | null | undefined,
  netKw?: number,
): string {
  if (hours !== null && hours !== undefined && Number.isFinite(hours)) {
    if (hours <= 0) return '0.0h (EMPTY)';
    return `${hours.toFixed(1)}h`;
  }
  const net = typeof netKw === 'number' && Number.isFinite(netKw) ? netKw : 0;
  return net > 1e-6 ? '∞ (CHARGING)' : '∞ (STABLE)';
}

/**
 * Compute daily purified-water consumption rate (L/day, Spec 39 §2.3 / Phase 5):
 * `activeColumns * 0.5 L/h * 24 h/day` (+ any extra hourly electrolysis/process draw).
 */
export function computeDailyWaterConsumptionL(
  activeColumns: number = HUD_BASE_HYDROPONIC_COLUMNS,
  extraHourlyL = 0,
): number {
  const cols = Number.isFinite(activeColumns) ? Math.max(0, activeColumns) : 0;
  const extra = Number.isFinite(extraHourlyL) ? Math.max(0, extraHourlyL) : 0;
  return (cols * HUD_BASE_WATER_L_PER_H_PER_COLUMN + extra) * HUD_BASE_HOURS_PER_DAY;
}

/**
 * Spec 29 Phase 5 — one frame of vertical-traversal telemetry handed to
 * {@link LunarHUD.setClimbingTelemetry}. Elevations are metres above the
 * tower's ground datum (altitude ≈ 0 at the base, 48 on the deck).
 */
export interface ClimbingTelemetry {
  /** Current elevation above the tower base ground (m). */
  altitudeM: number;
  /** Observation-deck elevation above the same datum (m, e.g. 48). */
  deckElevationM: number;
  /** Signed climb rate (m/s, + up). 0 while mechanically held. */
  climbRateMps: number;
  /** True while the magnetic boot clamp owns the frame. */
  isLatched: boolean;
}

/** Signed one-decimal metre readout: `+42.5` / `-3.2` / `+0.0`. */
function signed1(value: number): string {
  const v = Number.isFinite(value) ? value : 0;
  return `${v < 0 ? '-' : '+'}${Math.abs(v).toFixed(1)}`;
}

/**
 * Altimeter-tape law (Spec 29 §4.2): `ALT +42.5m [DECK 48m]`. Non-finite
 * inputs collapse to 0; the deck number drops its `.0` tail.
 */
export function formatClimbAltitude(altitudeM: number, deckElevationM: number): string {
  const alt = Number.isFinite(altitudeM) ? altitudeM : 0;
  const deckRaw = Number.isFinite(deckElevationM) ? deckElevationM : 0;
  const deck = Math.round(deckRaw * 10) / 10;
  const deckText = Number.isInteger(deck) ? String(deck) : deck.toFixed(1);
  return `ALT ${signed1(alt)}m [DECK ${deckText}m]`;
}

/**
 * Vertical-speed law (Spec 29 §4.2): `+2.2 m/s` / `-1.5 m/s`, collapsing to
 * `HOLD` inside ±{@link HUD_CLIMB_HOLD_EPS} (the mechanical rung brake).
 */
export function formatClimbRate(climbRateMps: number): string {
  const v = Number.isFinite(climbRateMps) ? climbRateMps : 0;
  if (Math.abs(v) <= HUD_CLIMB_HOLD_EPS) return 'HOLD';
  return `${signed1(v)} m/s`;
}

/** Crimson threshold (s) on the USP banner — amber above, blinking below. */
export const HUD_EXPORT_USP_CRITICAL_S = 15.0;

/** Sky-track radar pip pool size (the schedule never overlaps more anyway). */
export const HUD_GUNNER_RADAR_SLOTS = 6;

/** Elevation (deg) at or above which a contact counts as "overhead". */
export const HUD_GUNNER_OVERHEAD_EL_DEG = 60;

/** One sky-track radar contact (hemispherical sky-chart placement). */
export interface HudRadarContact {
  id: string;
  /** Display name (e.g. `Kestrel Hauler`); falls back to the id. */
  label?: string;
  /** Canonical vessel class colours the pip (`BULK_FREIGHTER` / `SYNDICATE_RUNNER` / `USP_PATROL`). */
  transportClass?: string;
  /** Transit phase bucket for the readout glyph (◀ approaching / ▲ overhead / ▶ departing). */
  phase?: 'approaching' | 'overhead' | 'departing';
  /** Compass azimuth from the gun seat (deg, 0 = +x barrel frame, clockwise). */
  azimuthDeg: number;
  /** Elevation above the horizon (deg, 0..90). */
  elevationDeg: number;
  /** Slant range (m), when known. */
  rangeM?: number;
}

/**
 * Structural clone of the fire-control frame (Spec 27 §3.5.1) declared with
 * zero imports so the HUD keeps its headless contract — `ClientApp` fills it
 * from `MassAccelerator.getState()`, `BallisticTrajectoryEngine.calculateLead`
 * and `OrbitalTransportSystem` state every export frame.
 */
export interface HudExportGunnerTelemetry {
  /** Mirrors `ExportSessionPhase` (§3.4.1) into `data-phase`. */
  phase: string;
  /** ACTUAL articulated barrel azimuth (deg) — slew lag included. */
  azimuthDeg: number;
  /** ACTUAL articulated barrel elevation (deg). */
  elevationDeg: number;
  /** Lead pip azimuth (deg); null when no firing solution exists. */
  leadAzimuthDeg: number | null;
  /** Lead pip elevation (deg); null when no firing solution exists. */
  leadElevationDeg: number | null;
  /** True when the trajectory engine reports an exact intercept at this charge. */
  solutionAvailable: boolean;
  /** Current capacitor muzzle velocity (m/s, 180..420). */
  muzzleVelocityMps: number;
  /** Capacitor bank charge 0..1 (post-discharge reads 0). */
  capacitorChargeRatio: number;
  /** Green optimal-velocity bracket lower edge (m/s); hides when ≥ optimalMaxMps. */
  optimalMinMps: number;
  /** Green optimal-velocity bracket upper edge (m/s). */
  optimalMaxMps: number;
  /** Active target name (null when the sky is empty). */
  targetName?: string | null;
  /** Active target transport class. */
  targetClass?: string | null;
  /** Slant range to the active target (m). */
  targetRangeM?: number | null;
  /** Estimated time to intercept (s). */
  timeToTargetS?: number | null;
  /** Sky-track contacts (approaching / overhead / departing vessels). */
  contacts: HudRadarContact[];
  /** Contraband loaded in the breech (§3.4.3). */
  contraband: boolean;
  /** USP radar-siphon alert stands (§3.4.3). */
  uspAlertActive: boolean;
  /** Intercept countdown remaining (s). */
  uspCountdownRemainingS: number;
  /** Canister currently downrange (IN_FLIGHT_TRACKING). */
  canisterInFlight: boolean;
}

/**
 * Spec 25 §2.5 — structural clone of the audio engine's `AudioVolumes`
 * declared locally so the HUD keeps its zero-import contract. Field-for-field
 * compatible; an engine `AudioVolumes` assigns here and vice versa.
 */
export interface HudAudioVolumes {
  master: number;
  ambience: number;
  music: number;
  sfx: number;
}

/** Fader channels, in panel order. */
export const HUD_AUDIO_CHANNELS = ['master', 'ambience', 'music', 'sfx'] as const;
export type HudAudioChannel = (typeof HUD_AUDIO_CHANNELS)[number];

/**
 * Fader defaults — mirrored structurally by the engine's
 * `DEFAULT_AUDIO_VOLUMES` (zero-import contract keeps the two files
 * independent; ClientApp syncs the engine from the panel at boot).
 */
export const HUD_DEFAULT_AUDIO_VOLUMES: Readonly<HudAudioVolumes> = {
  master: 1.0,
  ambience: 0.7,
  music: 0.55,
  sfx: 0.9,
};

/**
 * Structural clone of `IntroDirector.IntroTelemetry` declared locally so the HUD
 * keeps its zero-import contract (the director's type is assignable to this one —
 * same field-for-field shape, no Babylon/engine coupling in HUD-only harnesses).
 */
export interface HudIntroTelemetry {
  phase: string;
  phaseElapsedSeconds: number;
  altitudeMeters: number;
  descentVelocityMps: number;
  cabinPressureKPa: number;
  audioMode: 'cabin' | 'vacuum';
  skipHoldProgress: number; // 0.0 to 1.0
}

/** Cabin atmosphere pressure at seal, kPa (Spec 24 §2.4: 101.3 kPa). */
const INTRO_CABIN_PRESSURE_KPA = 100;
/** Pressure below which the cabin audio cuts to suit acoustics (§2.4 <5 kPa). */
const INTRO_VACUUM_THRESHOLD_KPA = 6;

/** Sector split slots on the proving-grounds lap panel (S1/S2 + total). */
export const HUD_LAP_SECTOR_SLOTS = 3;

/**
 * A structural clone of Spec 17's `LapTelemetry` (from
 * `engine/ProvingGroundsScene.ts`) declared locally so the HUD keeps its
 * zero-import contract — `import type` from the engine barrel would drag
 * Babylon into HUD-only harnesses. Structurally identical; the scene type
 * is assignable to this one.
 */
export interface HudLapTelemetry {
  /** Lap in progress (1-based; 0 = post-dispose/idle). */
  currentLap: number;
  /** Elapsed time on the current lap, seconds. */
  currentLapTimeS: number;
  /** Best completed lap, seconds; null until the first valid lap. */
  bestLapTimeS: number | null;
  /** Most recent completed lap, seconds; null before the first. */
  lastLapTimeS: number | null;
  /** Completed sector splits of the current lap, seconds (in order). */
  sectorTimesS: number[];
  /** Instantaneous road speed, km/h. */
  currentSpeedKmh: number;
  /** Top speed since reset, km/h. */
  topSpeedKmh: number;
  /** Best speed-trap capture, km/h; null until captured. */
  speedTrapKmh: number | null;
  /** Last sector split minus the same sector of the previous lap (s). */
  sectorDeltaS: number | null;
}

/** Compass tape: 8 major ticks (every 45° = 360/8), window ±90° of heading. */
export const HUD_COMPASS_TAPE_TICKS = 8;
export const HUD_COMPASS_TAPE_SPAN_DEG = 45;
export const HUD_COMPASS_WINDOW_DEG = 90;

/** The five guided-onboarding steps, in canonical order (spec 14 §3.5). */
export const HUD_TUTORIAL_STEPS: readonly string[] = [
  'Move & Low-g Hop (WASD / Space)',
  'Locate Mineral Deposit (follow compass 💎)',
  'Extract Mineral Ore (Press [M])',
  'Rover Operations (Approach 🚗 & press [E])',
  'Station Exchange (Press [T] to trade)',
];

/** Fallback book when the terminal opens before the first `market_sync`. */
export const HUD_DEFAULT_COMMODITIES: readonly string[] = [
  'REGOLITH',
  'BASALT',
  'TITANIUM',
  'ILMENITE',
  'WATER_ICE',
  'HELIUM3',
];

/** Proximity prompt kinds recognised by the HUD (spec 13 §3 key sheet). */
export const HUD_PROMPT_KINDS = {
  drive: { label: 'Drive Buggy', order: 10 },
  dismount: { label: 'Exit Buggy', order: 10 },
  /** Spec 19 §2.3.3: transfer backpack haul to the parked rover's flatbed. */
  stow: { label: 'Stow Cargo to Buggy', order: 12 },
  mine: { label: 'Mine Vein', order: 20 },
  claim: { label: 'Stake Claim', order: 30 },
  trade: { label: 'Trade', order: 40 },
  /** Spec 21 §2.4: security terminal beside a locked vault bulkhead. */
  vault: { label: 'Interface Security Terminal', order: 25 },
  /** Spec 39 §3 Phase 5: base overview terminal interaction. */
  base: { label: 'Base Overview Terminal', order: 28 },
} as const;

export type HudPromptKind = keyof typeof HUD_PROMPT_KINDS;

/**
 * Spec 19 §2.1.6 / Spec 33 §2.3: which device produced the last input. The
 * prompt strip re-glyphs itself — `[E]`/`[M]`/`[T]` on keyboard,
 * `(X)`/`(RB)`/`(B)` on a live gamepad, and the tactile `[👆] TAP …`
 * badges on touch — so a driver never chases keys they cannot press.
 */
export type HudInputSource = 'keyboard' | 'gamepad' | 'touch';

/**
 * Spec 33 §2.3: tactile glyph shown in the prompt key slot in touch mode
 * instead of the `[E]` bracket or the `(X)` gamepad bubble.
 */
export const HUD_TOUCH_GLYPH = '\u{1F446}';

/**
 * Canonical gamepad glyphs per prompt kind (Spec 19 §2.1.5 action sheet).
 * Kinds without a pad binding (claim) keep their keyboard glyph in either
 * source mode.
 */
export const HUD_GAMEPAD_GLYPHS: Readonly<Partial<Record<HudPromptKind, string>>> = {
  drive: 'X',
  dismount: 'X',
  stow: 'X',
  mine: 'RB',
  trade: 'B',
  vault: 'X',
  base: 'Y',
};

export interface HudPrompt {
  /** Hotkey glyph shown in brackets, e.g. `E`. */
  key: string;
  kind?: HudPromptKind;
  /** Overrides the canonical kind label. */
  label?: string;
  /** Sort weight; defaults to the kind's canonical order. */
  order?: number;
}

export interface HudSuitTelemetry {
  oxygen: number;
  battery: number;
  rcsFuel?: number;
  headlightOn: boolean;
  altitude?: number;
  isGrounded?: boolean;
  speed?: number;
  /** False once O₂ or battery bottoms out. */
  operational?: boolean;
  /** Spec 19 §2.3.4: backpack load in kg (paints the CARGO field + bar). */
  cargoMass?: number;
  /** Backpack ceiling in kg (spec: 50). */
  cargoCapacity?: number;
  /**
   * Spec 35 §3 Phase 3: live quintic blend weight W_tuck(u) ∈ [0, 1] of the
   * fluid low-G airborne leg tuck (0 whenever grounded or no tuck latched).
   * Drives the `AERODYNAMIC TUCK` pill via {@link HUD_TUCK_PILL_MIN_W}.
   */
  tuckWeight?: number;
  /**
   * Spec 35 §3 Phase 3: explicit pill override. When absent the pill follows
   * `tuckWeight > HUD_TUCK_PILL_MIN_W`.
   */
  airborneTuck?: boolean;
}

/**
 * Spec 35 §3 Phase 3: minimum tuck blend weight W_tuck at which the
 * `AERODYNAMIC TUCK` status pill lights — mid-fold of the quintic envelope
 * (held across the u ∈ [0.30, 0.70] aerodynamic glide, off during the ramp
 * in/out and every grounded frame).
 */
export const HUD_TUCK_PILL_MIN_W = 0.5;

export interface HudBuggyTelemetry {
  /** Road speed in m/s (km/h is derived for display). */
  speed: number;
  cargoMass: number;
  /** Cargo ceiling in kg (spec: 500). */
  cargoCapacity?: number;
  /** Traction battery state of charge, 0..1. */
  batteryFraction: number;
  headlightsOn: boolean;
  mounted?: boolean;
  rolled?: boolean;
  airborne?: boolean;
}

export interface HudScannerReadout {
  found: boolean;
  veinId?: string;
  kind?: string;
  /** 0..~1.5 grade multiplier. */
  purity?: number;
  remaining?: number;
  rangeM?: number;
  message?: string;
}

export interface HudTradeConfirmation {
  commodity: string;
  amount: number;
  isBuy: boolean;
  totalCredits: number;
  newBalance?: number;
}

/** Payload handed to `onTrade` when the order form is submitted. */
export interface HudTradeRequest {
  commodity: string;
  amount: number;
  isBuy: boolean;
}

export type HudFeedbackKind = 'info' | 'success' | 'error';

/** A tracked landmark pin on the compass tape (spec 14 §3.4). */
export interface HudCompassBearing {
  /** Bearing from the local player to the landmark, degrees (0 = N, clockwise). */
  bearing: number;
  /** Slant distance in metres. */
  dist: number;
}

export interface HudCompassBaseBearing extends HudCompassBearing {
  /** Faction / base name shown beside the 🏛️ pin. */
  name: string;
}

export interface HudCompassVeinBearing extends HudCompassBearing {
  /** Vein resource kind shown beside the 💎 pin (e.g. `ilmenite`). */
  kind: string;
  /** Bearing minus heading, wrapped to (-180, 180] (TASK-PLAY-063c). */
  relBearing?: number;
  /** Guidance arrow prefixed to the readout: '◀' | '▲' | '▶' (TASK-PLAY-063c). */
  arrow?: string;
}

/** Everything `updateCompass()` can pin at once — any subset may be absent. */
export interface HudCompassTargets {
  buggy?: HudCompassBearing;
  base?: HudCompassBaseBearing;
  vein?: HudCompassVeinBearing;
  /** Spec 32 §2.6 POI navigation target — persistent gold gold-chevron pin. */
  nav?: HudCompassNavBearing;
}

/**
 * Spec 32 §2.6 — the persistent POI navigation target rendered as a gold
 * chevron `▼ [TARGET_NAME]` on the compass tape, with live distance in
 * metres and a relative-bearing guidance arrow (`◀` / `▲` / `▶`).
 */
export interface HudCompassNavBearing extends HudCompassBearing {
  /** Display name shown inside the gold chevron (e.g. `Citadel`). */
  name: string;
  /** Bearing minus heading, wrapped to (-180, 180]. */
  relBearing?: number;
  /** Guidance arrow prefixed to the readout: '◀' | '▲' | '▶'. */
  arrow?: string;
}

// -- Spec 18: comms terminal & hint arrow payloads -------------------------

/** Audio burst tone shown by the comms status pip (spec 18 §6.2). */
export type HudCommsTone = 'burst' | 'alert' | 'success' | 'static';

/**
 * Structural clone of QuestEngine's `CommsDialogue` (spec 18 §4.1) declared
 * locally so the HUD keeps its zero-import contract — importing from
 * `client/QuestEngine.ts` would couple HUD-only harnesses to the quest
 * module. Field-for-field compatible; a QuestEngine dialogue assigns here.
 */
export interface HudCommsDialogue {
  sender: string;
  callsign: string;
  transmission: string;
  audioTone?: HudCommsTone;
  /** Hide automatically this many ms after reveal (0/absent = sticky). */
  autoDismissMs?: number;
}

/**
 * Frame payload for the screen-edge clamped hint arrow (spec 18 §6.1,
 * ADR-18-2). Emitted by `HintArrowSystem.update()` every frame; `null`
 * hides the element entirely.
 */
export interface HudHintArrowData {
  visible: boolean;
  /** Screen px (CSS left/top semantics: origin top-left, y down). */
  screenX?: number;
  screenY?: number;
  /** Compass-style rotation of the arrow glyph, degrees. */
  angleDeg?: number;
  /** Slant range to the waypoint, metres. */
  distanceM?: number;
  /** Waypoint display label ("Ilmenite outcrop"). */
  label?: string;
  /** True when the target is off-screen and this is a perimeter clamp. */
  isOffScreen?: boolean;
}

/**
 * Dynamic quest overlay for `updateTutorial()` (spec 18 Phase 3): when a
 * QuestEngine-backed stage is passed, the panel re-titles itself and renders
 * that stage's objectives instead of the legacy static checklist rows.
 */
export interface HudQuestStageDisplay {
  /** Quest title shown as the panel heading context line. */
  questTitle?: string;
  /** Active stage title ("Boots on the Ground"). */
  stageTitle?: string;
  /** 1-based stage number (progress readout becomes `2 / 5`-style). */
  stageNumber?: number;
  /** Total stage count of the active quest. */
  stageTotal?: number;
  /** Objectives of the active stage (multi-objective rendering). */
  objectives?: readonly {
    id: string;
    description: string;
    completed?: boolean;
  }[];
}


/**
 * Spec 21 §2.5 — one point of interest on the holographic tactical map.
 * Declared locally (zero-import contract): structurally compatible with the
 * blueprint's `TopoMapPOI` (kind union widened with the extra hud-only
 * kinds the client feeds directly).
 */
export interface TopoMapPOI {
  id: string;
  label: string;
  kind: 'base' | 'mining_vein' | 'portal' | 'train' | 'scrap' | 'player' | 'vault';
  /** World metres (x lateral, y north). */
  x: number;
  y: number;
  /** Radians; used by the player arrowhead and train pip. */
  heading?: number;
  color?: string;
  /** Resource kind colouring for `mining_vein` pips. */
  resourceKind?: string;
}

/** Spec 21 §2.5 — a rail polyline in world metres. */
export interface TopoMapRailLine {
  id: string;
  points: { x: number; y: number }[];
}

/** Spec 21 §2.5 — full frame handed to `updateMap()` every map tick. */
export interface TopoMapState {
  visible: boolean;
  canvasWidth: number;
  canvasHeight: number;
  /** Lateral world extent covered by the canvas (metres, both axes). */
  worldSizeM: number;
  center: { x: number; y: number };
  zoom: number;
  pois: TopoMapPOI[];
  /** Optional infrastructure layers (ClientApp feeds these). */
  railLines?: TopoMapRailLine[];
  /** Live train position pip (world metres). */
  train?: { x: number; y: number } | null;
  /** Terrain sampler — the client hands `LunarWorldGenerator.elevationAt`. */
  elevationAt?: (x: number, y: number) => number;
  /** Crater rings { x, y, radius } in world metres. */
  craters?: { id: string; x: number; y: number; radius: number }[];
}

/** Minimal canvas element shape (zero-import contract). */
type MapCanvasHost = Elementish & {
  width?: number;
  height?: number;
  getContext?: (kind: string) => unknown;
};

/** Minimal CanvasRenderingContext2D shape used by the map painter. */
interface MapCanvas2D {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  font: string;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  closePath(): void;
  fill(): void;
  stroke(): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(rad: number): void;
  fillText(text: string, x: number, y: number): void;
  drawImage(img: unknown, x: number, y: number, w: number, h: number): void;
  createImageData(w: number, h: number): { data: Uint8ClampedArray; width: number; height: number };
  putImageData(img: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number): void;
}

/** Canvas size of the topographic relief raster (Spec 21 §2.5: 512×512). */
export const HUD_TOPO_CANVAS_PX = 512;
/** Elevation contour interval (metres) drawn on the relief canvas. */
export const HUD_TOPO_CONTOUR_STEP_M = 10;
/** Colour per resource kind (Spec 21 §2.5 icon legend). */
export const HUD_TOPO_RESOURCE_COLORS: Readonly<Record<string, string>> = {
  water_ice: '#38e1ff', // cyan
  helium_3: '#ff9a2e', // orange
  titanium: '#d7dde6', // silver
  rare_earth: '#b46bff', // violet
  regolith: '#9a9a9a', // grey
};

export interface LunarHUDOptions {
  /** Document to build into (injected by headless harnesses). */
  document?: Document;
  /** Mount element; defaults to `document.body`. */
  mount?: HTMLElement;
  /** Fired on order-form submit — `ClientApp` forwards to `NetworkClient.trade`. */
  onTrade?: (request: HudTradeRequest) => void;
  /** Commodity rows to pre-build while the book is still unknown. */
  commodities?: readonly string[];
  /** Number of simultaneous prompt slots. */
  promptSlots?: number;
  /**
   * Spec 24 Phase 5 §3.3 — fired when the player presses the in-HUD
   * `[🔄 Replay]` control. ClientApp wires this to `replayIntro()`, which
   * resets the IntroDirector, teleports the avatar back into the cabin spawn,
   * and restarts the arrival sequence from 'orbit'.
   */
  onReplayIntro?: () => void;
  /**
   * Spec 25 §2.5 — fired whenever a fader moves or mute flips, with the full
   * effective volume snapshot (master reads 0 while muted). `ClientApp`
   * forwards it to `LunarAudioSystem.setVolumes`.
   */
  onAudioVolumes?: (volumes: HudAudioVolumes) => void;
}

// ---------------------------------------------------------------------------
// Structural DOM surface
// ---------------------------------------------------------------------------

/**
 * The exact DOM surface this file uses, declared structurally so the module
 * imports nothing (no Babylon, no Node) and a harness can hand in a fake.
 * Browsers satisfy it directly.
 */
interface Elementish {
  id: string;
  className: string;
  textContent: string | null;
  /** Width plus free-form CSS custom props (`left`, `transform`, `opacity`). */
  style: { width: string; [key: string]: string };
  classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
  };
  children: Elementish[];
  appendChild<T>(child: T): T;
  remove(): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
}

interface Documentish {
  createElement(tag: string): Elementish;
  body?: Elementish;
  addEventListener?(type: string, listener: (event: unknown) => void): void;
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function num(value: number | undefined | null, digits = 0): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Unit prices keep micro-precision: MarketEngine spreads can be ~0.006 cr. */
function price(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  });
}

function pct(percent: number): string {
  const v = Number.isFinite(percent) ? percent : 0;
  return `${Math.round(Math.max(0, Math.min(100, v)))}%`;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function severityBar(percent: number): '' | 'is-low' | 'is-critical' {
  return percent <= 15 ? 'is-critical' : percent <= 35 ? 'is-low' : '';
}

/** Wrap any angle to [0, 360). */
function wrap360(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  return ((deg % 360) + 360) % 360;
}

/** Signed shortest signed offset of `deg` from `from`, in [-180, 180). */
function angleDelta(deg: number, from: number): number {
  return ((wrap360(deg) - wrap360(from) + 540) % 360) - 180;
}

const COMPASS_CARDINALS: readonly string[] = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/**
 * Lap-clock formatter: seconds → `MM:SS.mmm` (Spec 17 Phase 4 HUD).
 * Negative times keep a leading `−`; non-finite renders as an em dash.
 */
export function formatLapTime(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '−' : '';
  const total = Math.abs(seconds);
  const mins = Math.floor(total / 60);
  const secs = Math.floor(total % 60);
  // Round (not floor): binary fractions land just BELOW their decimal value
  // (24.9 → 24.8999…), and floor would render 00:24.899 on the HUD clock.
  const millis = Math.round((total - Math.floor(total)) * 1000) % 1000;
  return `${sign}${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

/** Signed signed-time delta formatter: `+1.234` / `−0.045` seconds. */
export function formatLapDelta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const sign = seconds < 0 ? '−' : '+';
  return `${sign}${Math.abs(seconds).toFixed(3)}`;
}

/** 8-wind cardinal label for a bearing (0° → N, 45° → NE, …). */
function cardinal(bearingDeg: number): string {
  return COMPASS_CARDINALS[Math.round(wrap360(bearingDeg) / 45) % 8];
}

// ---------------------------------------------------------------------------
// LunarHUD
// ---------------------------------------------------------------------------

export class LunarHUD {
  /** Overlay root (`#lunar-hud`). */
  readonly root: Elementish;
  /** Trade terminal root (`#lunar-hud-trade`). */
  readonly tradeRoot: Elementish;

  private readonly doc: Documentish;
  private readonly promptSlots: number;
  private readonly onTrade: ((request: HudTradeRequest) => void) | undefined;
  /** Spec 24 Phase 5 §3.3 — replay-arrival callback (optional). */
  private readonly onReplayIntro: (() => void) | undefined;
  /** Spec 25 §2.5 — audio-mixer callback (optional). */
  private readonly onAudioVolumes: ((volumes: HudAudioVolumes) => void) | undefined;
  /** Spec 25 §2.5 — live fader state (raw positions; mute overlays master=0). */
  private audioVolumes: HudAudioVolumes = { ...HUD_DEFAULT_AUDIO_VOLUMES };
  private audioMuted = false;
  /** Master position to restore on unmute. */
  private audioPreMuteMaster = HUD_DEFAULT_AUDIO_VOLUMES.master;

  /** Every interesting element, addressed by a stable logical key. */
  private readonly els = new Map<string, Elementish>();

  private promptEls: Elementish[] = [];
  /** Compass tape tick marks (fixed count, repositioned every frame). */
  private compassTicks: Elementish[] = [];
  /** Per-pin readout spans (built once; `updateCompass` only rewrites text). */
  private readonly compassPinReadouts = new Map<string, Elementish>();
  /** Tutorial checklist rows + their ✔/□ glyph cells. */
  private tutorialSteps: Elementish[] = [];
  private tutorialMarks: Elementish[] = [];
  /** Dynamic QuestEngine objective rows + marks (spec 18 Phase 3). */
  private questObjectiveRows: Elementish[] = [];
  private questObjectiveMarks: Elementish[] = [];
  private questBodyEl: Elementish | null = null;
  private marketTable: Elementish | null = null;
  /** Proving-grounds sector split cells (S1 / S2 / running remainder). */
  private lapSectorEls: Elementish[] = [];
  private lapPanelVisible = false;
  private readonly tradeRows = new Map<
    string,
    { row: Elementish; base: Elementish; buy: Elementish; sell: Elementish; reserve: Elementish; holding: Elementish }
  >();
  private readonly tradeOptions = new Set<string>();

  private tradeOpen = false;
  private hudHidden = false;
  /**
   * Spec 30 §2.3.3 — active HUD visibility mode. Boot order: constructor
   * restores `localStorage['lunar_frontier_hud_mode']` (guarded), defaulting
   * to `standard`. Mutated only through {@link setHUDMode} /
   * {@link cycleHUDMode}.
   */
  private hudMode: HUDMode = 'standard';
  /**
   * Spec 30 §2.3.3 — mode-switch toast element. Deliberately parented to the
   * mount point as a SIBLING of `#lunar-hud`, never a descendant: the root's
   * cinematic `opacity: 0` would otherwise swallow the very toast that tells
   * the player how to restore the UI.
   */
  private modeToastEl: Elementish | null = null;
  private modeToastTimer: ReturnType<typeof setTimeout> | null = null;
  private feedbackTimer: ReturnType<typeof setTimeout> | null = null;
  /** Spec 19 §2.2.2 — toast auto-dismiss timer (independent of trade line). */
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  /**
   * Spec 19 §2.1.6 — last-active input device. `setInputSource()` repaints
   * the prompt strip (and the key-sheet legend) when it flips.
   */
  private inputSource: HudInputSource = 'keyboard';
  /**
   * Spec 33 §2.4 Phase 4 — compact mobile layout state. Driven by the
   * `HUD_MOBILE_MEDIA_QUERY` listener when `window.matchMedia` exists
   * (browsers) and by {@link setMobileCompact} directly (headless
   * harnesses); toggles {@link HUD_MOBILE_COMPACT_CLASS} on both roots.
   */
  private mobileCompact = false;
  /** Live matchMedia binding (null in headless Node / after dispose). */
  private mobileMediaQuery: MediaQueryListish | null = null;
  private mobileMediaHandler: ((event: { matches: boolean }) => void) | null = null;
  /** Last prompts handed to `setPrompts` (re-rendered on source flip). */
  private lastPrompts: readonly HudPrompt[] = [];
  /** The key-sheet whisper under the prompts (source-dependent text). */
  private legendEl: Elementish | null = null;

  /** Spec 18 §6.2 — comms terminal state. */
  private commsVisible = false;
  private commsDismissTimer: ReturnType<typeof setTimeout> | null = null;
  private commsTypeTimer: ReturnType<typeof setInterval> | null = null;
  private commsFullText = '';
  private commsCharsShown = 0;
  /** Last hint-arrow payload painted (harness / integration readback). */
  private hintArrowData: HudHintArrowData | null = null;

  /** Last intro telemetry painted (Spec 24 Phase 3 harness readback). */
  private lastIntroTelemetry: HudIntroTelemetry | null = null;

  /** Spec 26 §3.5.1 — last heist telemetry painted (harness readback). */
  private lastHeistTelemetry: HeistTelemetry | null = null;

  /** Spec 27 §3.5.1 — last gunner fire-control frame painted (harness readback). */
  private lastExportGunnerTelemetry: HudExportGunnerTelemetry | null = null;
  /** Sky-track radar pip pool (`make`n once, rewritten per frame). */
  private gunnerRadarPips: Elementish[] = [];

  /** Spec 29 Phase 5 — last climbing telemetry painted (harness readback). */
  private lastClimbingTelemetry: ClimbingTelemetry | null = null;
  /** Spec 29 Phase 5 — landmark banner auto-dismiss timer. */
  private landmarkTimer: ReturnType<typeof setTimeout> | null = null;

  /** Spec 39 Phase 5 — Base Overview HUD Management Card state & telemetry. */
  private baseOverviewOpen = false;
  private lastBaseOverviewTelemetry: HudBaseOverviewTelemetry | null = null;

  /** Spec 21 §2.5 — holographic topographic map overlay state. */
  private mapVisible = false;
  /** Last map frame handed to `updateMap` (harness readback). */
  private lastMapState: TopoMapState | null = null;
  /** Contour-raster cache: re-rendered only when centre/zoom/elevation move. */
  private mapTerrainRendered = false;
  /** The 512×512 tactical canvas element. */
  private mapCanvasEl: MapCanvasHost | null = null;
  /** Scratch canvas used to sample the elevation raster. */
  private mapRasterScratch: MapCanvasHost | null = null;
  /** Raster image last blitted into the visible canvas. */
  private mapTerrainImage: unknown = null;
  private mapRasterCenter = { x: 0, y: 0 };
  private mapRasterZoom = 1;

  constructor(options: LunarHUDOptions = {}) {
    const doc = (options.document ?? (globalThis as { document?: unknown }).document) as
      | Documentish
      | undefined;
    if (doc === undefined || doc === null || typeof doc.createElement !== 'function') {
      throw new Error(
        'LunarHUD: no DOM available — pass options.document (headless) or run in a browser',
      );
    }
    this.doc = doc;
    this.promptSlots = Math.max(1, options.promptSlots ?? 5);
    this.onTrade = options.onTrade;
    this.onReplayIntro = options.onReplayIntro;
    this.onAudioVolumes = options.onAudioVolumes;

    // A fresh HUD always wins: drop any previous overlay (HMR / re-init).
    this.disposeExisting(HUD_ROOT_ID);
    this.disposeExisting(HUD_TRADE_ID);
    this.disposeExisting(HUD_MODE_TOAST_ID);

    this.root = this.make('div', HUD_ROOT_ID, 'lunar-hud', HUD_ROOT_ID);
    this.tradeRoot = this.make('div', HUD_TRADE_ID, 'lunar-hud trade-terminal is-hidden', HUD_TRADE_ID);

    const mount = (options.mount ?? doc.body ?? null) as Elementish | null;
    if (mount !== null && typeof mount.appendChild === 'function') {
      mount.appendChild(this.root);
      mount.appendChild(this.tradeRoot);
    }

    // Spec 30 §2.3.4 — restore the persisted visibility mode before any
    // widget paints, so a refresh into cinematic mode never flashes the HUD.
    const storedHudMode = readStoredHudMode();
    if (storedHudMode !== undefined) this.hudMode = storedHudMode;
    this.applyHudModeClasses();
    this.buildModeToast(mount);

    this.buildStatusStrip();
    this.buildCompass();
    this.buildIntroOverlay();
    this.buildHeistOverlay();
    this.buildGunnerOverlay();
    this.buildClimbOverlay();
    this.buildBaseOverviewPanel();
    this.buildToast();
    this.buildLifeSupport();
    this.buildBuggyPanel();
    this.buildLapPanel();
    this.buildScanner();
    this.buildPrompts();
    this.buildTutorial();
    this.buildCommsPanel();
    this.buildHintArrow();
    this.buildAudioPanel();
    this.buildMapOverlay();
    this.buildTradeTerminal(options.commodities ?? HUD_DEFAULT_COMMODITIES);

    // Spec 33 §2.4 Phase 4: bind the ≤960px responsive breakpoint (no-op in
    // headless Node, where there is no `window.matchMedia`).
    this.attachMobileBreakpoint();

    // Escape closes the terminal even if ClientApp's own listener is absent.
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', (event) => {
        if (this.disposed) return;
        const code = (event as { code?: string } | null)?.code;
        if (code === 'Escape') {
          if (this.tradeOpen) this.hideTradeDialog();
          if (this.baseOverviewOpen) this.hideBaseOverview();
        }
      });
    }
  }

  // -- lifecycle ----------------------------------------------------------------

  /** Idempotent teardown: removes both overlays, clears timers. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.feedbackTimer !== null) {
      clearTimeout(this.feedbackTimer);
      this.feedbackTimer = null;
    }
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    if (this.modeToastTimer !== null) {
      clearTimeout(this.modeToastTimer);
      this.modeToastTimer = null;
    }
    if (this.modeToastEl !== null) {
      this.modeToastEl.remove();
      this.modeToastEl = null;
    }
    if (this.landmarkTimer !== null) {
      clearTimeout(this.landmarkTimer);
      this.landmarkTimer = null;
    }
    this.detachMobileBreakpoint();
    this.clearCommsTimers();
    this.lastIntroTelemetry = null;
    this.lastHeistTelemetry = null;
    this.lastExportGunnerTelemetry = null;
    this.lastClimbingTelemetry = null;
    this.lastBaseOverviewTelemetry = null;
    this.baseOverviewOpen = false;
    this.gunnerRadarPips = [];
    this.tradeRows.clear();
    this.tradeOptions.clear();
    this.promptEls = [];
    this.compassTicks = [];
    this.compassPinReadouts.clear();
    this.tutorialSteps = [];
    this.tutorialMarks = [];
    this.questObjectiveRows = [];
    this.questObjectiveMarks = [];
    this.lapSectorEls = [];
    this.els.clear();
    this.tradeRoot.remove();
    this.root.remove();
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** Hide / show the telemetry overlay wholesale. */
  setHidden(hidden: boolean): void {
    this.hudHidden = hidden;
    this.setClass(HUD_ROOT_ID, 'is-hidden', hidden);
  }

  isHidden(): boolean {
    return this.hudHidden;
  }

  // -- Spec 30 §2.3 — HUD visibility mode machine ------------------------------

  /**
   * Active HUD visibility mode. Pointer-lock immune: every mutation below is
   * a pure DOM class toggle inside the overlay — this file never calls
   * `document.exitPointerLock()`, never blurs, never touches focus, so the
   * browser keeps the mouse locked through a mode switch.
   */
  getHUDMode(): HUDMode {
    return this.hudMode;
  }

  /**
   * Apply a visibility mode (Spec 30 §2.3.3): toggles `.hud-mode-minimal` /
   * `.hud-mode-hidden` on the root `#lunar-hud`, persists the choice to
   * `localStorage['lunar_frontier_hud_mode']` (guarded), and floats the
   * 1.5 s upper-right status toast. Unknown values fall back to `standard`.
   */
  setHUDMode(mode: HUDMode): void {
    if (this.disposed) return;
    this.hudMode = isHudMode(mode) ? mode : 'standard';
    this.applyHudModeClasses();
    writeStoredHudMode(this.hudMode);
    this.showModeToast(HUD_MODE_TOAST_TEXT[this.hudMode]);
  }

  /**
   * Cycle standard → minimal → hidden → standard (Spec 30 §2.3.2 keyboard
   * `[U]`/`[H]`, gamepad double-tap R3 / long-press View all land here).
   * Returns the mode the HUD is now in.
   */
  cycleHUDMode(): HUDMode {
    const index = HUD_MODES.indexOf(this.hudMode);
    const next = HUD_MODES[(index + 1) % HUD_MODES.length];
    this.setHUDMode(next);
    return this.hudMode;
  }

  /** True while the stripped tactical layout is active. */
  isMinimal(): boolean {
    return this.hudMode === 'minimal';
  }

  /** True while cinematic hidden mode suppresses the whole overlay. */
  isCinematicHidden(): boolean {
    return this.hudMode === 'hidden';
  }

  /** Sync root class state with `this.hudMode` (idempotent). */
  private applyHudModeClasses(): void {
    this.setClassEl(this.root, 'hud-mode-minimal', this.hudMode === 'minimal');
    this.setClassEl(this.root, 'hud-mode-hidden', this.hudMode === 'hidden');
  }

  /**
   * Float the mode-switch toast (upper-right, auto-fades after
   * {@link HUD_MODE_TOAST_MS}). Mirrors its text into `data-mode-toast` for
   * headless assertions (fake DOMs have no CSS cadence). Re-calling
   * re-arms the timer on the same element.
   */
  private showModeToast(message: string): void {
    const toast = this.modeToastEl;
    if (toast === null) return;
    toast.textContent = message;
    toast.setAttribute('data-mode-toast', message);
    this.setClassEl(toast, 'is-hidden', false);
    if (this.modeToastTimer !== null) clearTimeout(this.modeToastTimer);
    this.modeToastTimer = setTimeout(() => {
      this.modeToastTimer = null;
      if (!this.disposed && this.modeToastEl !== null) {
        this.setClassEl(this.modeToastEl, 'is-hidden', true);
      }
    }, HUD_MODE_TOAST_MS);
    const handle = this.modeToastTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  }

  /**
   * Spec 19 §2.2.2 / ADR-3 — float the operational toast banner at top
   * centre (glassmorphic pill). This is the VISIBLE gameplay feedback
   * channel: mining results, mount/dismount, capacity rejections. Distinct
   * from {@link showFeedback}, which paints the trade terminal's own line
   * (only legible with the modal open). Re-arms the 3.5 s auto-dismiss on
   * every message; `kind` paints the pill (`toast-success` / `toast-error`).
   */
  showToast(message: string, kind: HudFeedbackKind = 'info'): void {
    if (this.disposed) return;
    const toast = this.els.get('toast');
    if (toast === undefined) return;
    toast.textContent = message;
    // Mirror into an attribute: headless DOMs without CSS cadence (and
    // screen readers) read the finished toast immediately.
    toast.setAttribute('data-toast', message);
    toast.setAttribute('data-toast-kind', kind);
    this.setClassEl(toast, 'toast-success', kind === 'success');
    this.setClassEl(toast, 'toast-error', kind === 'error');
    this.setClassEl(toast, 'is-hidden', message.length === 0);
    if (this.toastTimer !== null) clearTimeout(this.toastTimer);
    if (message.length > 0) {
      this.toastTimer = setTimeout(() => {
        this.toastTimer = null;
        if (!this.disposed) this.clearToast();
      }, HUD_TOAST_DISMISS_MS);
      const handle = this.toastTimer as unknown as { unref?: () => void };
      if (typeof handle.unref === 'function') handle.unref();
    }
  }

  /** Retract the toast banner (cancels its auto-dismiss timer). */
  clearToast(): void {
    if (this.disposed) return;
    if (this.toastTimer !== null) {
      clearTimeout(this.toastTimer);
      this.toastTimer = null;
    }
    const toast = this.els.get('toast');
    if (toast === undefined) return;
    toast.textContent = '';
    toast.setAttribute('data-toast', '');
    this.setClassEl(toast, 'is-hidden', true);
    this.setClassEl(toast, 'toast-success', false);
    this.setClassEl(toast, 'toast-error', false);
  }

  /** Current toast text ('' when retracted) — harness readback. */
  toastText(): string {
    return this.textOf('toast');
  }

  /** Live lookup of a logical element key (test / integration affordance). */
  getElement(key: string): Elementish | undefined {
    return this.els.get(key);
  }

  /** Text content of a logical element ('' when absent). */
  textOf(key: string): string {
    return this.els.get(key)?.textContent ?? '';
  }

  hasClass(key: string, className: string): boolean {
    return this.els.get(key)?.classList.contains(className) ?? false;
  }

  // -- life support ---------------------------------------------------------------

  /** Paint the EVA life-support panel (O₂, battery, lamp, RCS, altitude). */
  updateSuitTelemetry(t: HudSuitTelemetry): void {
    if (this.disposed) return;
    const oxygen = clamp(t.oxygen, 0, 100);
    const battery = clamp(t.battery, 0, 100);

    this.setText('oxygen-value', pct(oxygen));
    this.setBar('oxygen-bar', oxygen, severityBar(oxygen));
    this.setText('battery-value', pct(battery));
    this.setBar('battery-bar', battery, severityBar(battery));
    if (t.rcsFuel !== undefined) this.setText('rcs-value', pct(clamp(t.rcsFuel, 0, 100)));
    if (t.speed !== undefined) this.setText('suit-speed-value', `${num(t.speed, 1)} m/s`);
    if (t.altitude !== undefined) this.setText('altitude-value', `${num(t.altitude, 1)} m`);
    // Spec 19 §2.3.4: backpack cargo — `CARGO: XX / 50 kg` + fill bar, using
    // the same `is-full` treatment as the buggy flatbed meter (the on-foot
    // mirror of the dash readout).
    if (t.cargoMass !== undefined) {
      const suitCapacity = t.cargoCapacity ?? 50;
      const haul = clamp(t.cargoMass, 0, suitCapacity);
      this.setText('suit-cargo-value', `${num(haul, 0)} / ${num(suitCapacity, 0)} kg`);
      this.setBar(
        'suit-cargo-bar',
        (haul / suitCapacity) * 100,
        haul >= suitCapacity ? 'is-full' : '',
      );
    }
    if (t.isGrounded !== undefined) {
      this.setText('contact-value', t.isGrounded ? 'CONTACT' : 'AIRBORNE');
    }
    // Spec 35 §3 Phase 3: `AERODYNAMIC TUCK` pill while the fluid leg-tuck
    // envelope holds past mid-fold (W_tuck > HUD_TUCK_PILL_MIN_W). Callers
    // report W_tuck = 0 on grounded frames (the physics latch self-clears at
    // touchdown), so the pill drops with the envelope; an explicit
    // `airborneTuck` override wins for harnesses.
    const tuckActive = t.airborneTuck ?? (t.tuckWeight ?? 0) > HUD_TUCK_PILL_MIN_W;
    this.setChip('tuck-chip', tuckActive);
    this.setLamp('suit-lamp', t.headlightOn);

    if (t.operational === false) {
      this.setText('life-support-state', 'LIFE SUPPORT FAILURE');
      this.setClass('life-support-state', 'is-hidden', false);
      this.setClass(HUD_ROOT_ID, 'life-critical', true);
    } else if (this.hasClass('life-support-state', 'is-hidden') === false) {
      this.setClass('life-support-state', 'is-hidden', true);
      this.setClass(HUD_ROOT_ID, 'life-critical', false);
    }
  }

  /** Direct headlight override (also driven from telemetry). */
  setSuitHeadlight(on: boolean): void {
    if (this.disposed) return;
    this.setLamp('suit-lamp', on);
  }

  /** Show or hide the buggy dashboard (shown while mounted). */
  setBuggyPanelVisible(visible: boolean): void {
    if (this.disposed) return;
    this.setClass('buggy-panel', 'is-hidden', !visible);
  }

  // -- buggy dashboard --------------------------------------------------------------

  /** Paint the cockpit dash: speed (m/s + km/h), cargo bar, battery, lamps. */
  updateBuggyTelemetry(t: HudBuggyTelemetry): void {
    if (this.disposed) return;
    const capacity = t.cargoCapacity ?? 500;
    const speed = Number.isFinite(t.speed) ? Math.abs(t.speed) : 0;

    this.setText('speed-ms', `${num(speed, 1)} m/s`);
    this.setText('speed-kmh', `${num(speed * 3.6, 1)} km/h`);

    const cargo = clamp(t.cargoMass, 0, capacity);
    this.setText('cargo-value', `${num(cargo, 0)} / ${num(capacity, 0)} kg`);
    this.setBar('cargo-bar', (cargo / capacity) * 100, cargo >= capacity ? 'is-full' : '');

    const battery = clamp(t.batteryFraction * 100, 0, 100);
    this.setText('buggy-battery-value', pct(battery));
    this.setBar('buggy-battery-bar', battery, severityBar(battery));
    this.setLamp('buggy-lamp', t.headlightsOn);

    this.setChip('mounted-chip', t.mounted === true);
    this.setChip('rolled-chip', t.rolled === true);
    this.setChip('airborne-chip', t.airborne === true);
  }

  // -- proving grounds lap timing (Spec 17 Phase 4) --------------------------------

  /** Show or hide the proving-grounds lap-timing panel (track mode only). */
  setLapPanelVisible(visible: boolean): void {
    if (this.disposed) return;
    this.lapPanelVisible = visible;
    this.setClass('lap-panel', 'is-hidden', !visible);
  }

  isLapPanelVisible(): boolean {
    return this.lapPanelVisible && !this.disposed;
  }

  /**
   * Paint the proving-grounds lap-timing overlay (Spec 17 §3.3): lap counter,
   * current lap clock (MM:SS.mmm), best lap, per-sector splits with delta
   * against the previous lap, speed-trap and top-speed readouts.
   */
  updateLapTelemetry(t: HudLapTelemetry): void {
    if (this.disposed) return;

    this.setText('lap-count-value', t.currentLap > 0 ? `LAP ${t.currentLap}` : '—');
    this.setText('lap-current-value', formatLapTime(t.currentLapTimeS));
    this.setText('lap-best-value', formatLapTime(t.bestLapTimeS));
    this.setText('lap-last-value', formatLapTime(t.lastLapTimeS));

    // Sector splits: slot 0 = S1, slot 1 = S2, slot 2 = the running remainder
    // of the lap once both gates are behind the driver (S3 completes on the
    // finish crossing, which also clears the slots).
    const splits = Array.isArray(t.sectorTimesS) ? t.sectorTimesS : [];
    for (let i = 0; i < this.lapSectorEls.length; i++) {
      const el = this.lapSectorEls[i];
      if (i < 2) {
        el.textContent = i < splits.length ? formatLapTime(splits[i]) : '—';
      } else {
        let done = 0;
        for (const v of splits) done += Number.isFinite(v) ? v : 0;
        el.textContent =
          splits.length >= 2 ? formatLapTime(Math.max(0, t.currentLapTimeS - done)) : '—';
      }
    }

    const delta = t.sectorDeltaS;
    const deltaEl = this.els.get('lap-delta-value');
    if (deltaEl !== undefined) {
      deltaEl.textContent = formatLapDelta(delta);
      this.setClassEl(deltaEl, 'is-faster', delta !== null && delta < 0);
      this.setClassEl(deltaEl, 'is-slower', delta !== null && delta !== 0 && delta >= 0);
    }

    this.setText(
      'speed-trap-value',
      t.speedTrapKmh === null || t.speedTrapKmh === undefined
        ? '—'
        : `${num(t.speedTrapKmh, 1)} km/h`,
    );
    this.setText('top-speed-value', `${num(t.topSpeedKmh, 1)} km/h`);
    this.setLamp('speed-trap-lamp', t.speedTrapKmh !== null && t.speedTrapKmh !== undefined);
  }

  // -- mineral scanner -----------------------------------------------------------------

  /** Paint the Handheld Mineral Scanner readout. */
  setScanner(readout: HudScannerReadout): void {
    if (this.disposed) return;
    if (readout.found) {
      this.setText(
        'scanner-line-1',
        `${readout.veinId ?? 'UNKNOWN'} · ${String(readout.kind ?? '').toUpperCase()}`,
      );
      this.setText(
        'scanner-line-2',
        `purity ${num((readout.purity ?? 1) * 100, 0)}% · ${num(readout.remaining, 0)} u left`,
      );
      this.setText(
        'scanner-line-3',
        readout.rangeM !== undefined ? `range ${num(readout.rangeM, 1)} m` : 'on target',
      );
      this.setClass('scanner-panel', 'scanner-hot', true);
    } else {
      this.setText('scanner-line-1', readout.message ?? 'NO SIGNATURES');
      this.setText('scanner-line-2', '');
      this.setText('scanner-line-3', '');
      this.setClass('scanner-panel', 'scanner-hot', false);
    }
  }

  // -- proximity prompts ------------------------------------------------------------------

  /**
   * Replace the prompt strip. Prompts sort by `order` (falling back to the
   * canonical kind order) and cap at `promptSlots`; spare slots hide.
   * Glyphs render per the active input source (Spec 19 §2.1.6): keyboard
   * shows `[E]`-style brackets, gamepad shows the console-style `(X)`/`(RB)`
   * binding for that prompt kind (falling back to brackets for kinds with
   * no pad binding, e.g. claim).
   */
  setPrompts(prompts: readonly HudPrompt[]): void {
    if (this.disposed) return;
    this.lastPrompts = prompts;
    const sorted = [...prompts].sort((a, b) => this.orderOf(a) - this.orderOf(b));
    for (let i = 0; i < this.promptEls.length; i++) {
      const slot = this.promptEls[i];
      const prompt = sorted[i];
      if (prompt === undefined) {
        this.setClassEl(slot, 'is-hidden', true);
        continue;
      }
      const kind = (prompt.kind ?? 'trade') as HudPromptKind;
      const label = prompt.label ?? HUD_PROMPT_KINDS[kind]?.label ?? 'Interact';
      // Spec 19 §2.1.6 / Spec 33 §2.3 — glyph choice by source: gamepad
      // swaps in the console binding when the kind has one; touch replaces
      // the key bracket with the tactile `[👆] TAP …` badge (there is no key
      // to hunt for — the action lives under the thumb on the cluster).
      // Keyboard and kinds without a pad binding (claim) keep brackets.
      const touchMode = this.inputSource === 'touch';
      const padGlyph =
        !touchMode && this.inputSource === 'gamepad'
          ? HUD_GAMEPAD_GLYPHS[kind]
          : undefined;
      slot.textContent = '';
      const key = this.make('span', undefined, 'hud-key');
      key.textContent = touchMode
        ? `[${HUD_TOUCH_GLYPH}]`
        : padGlyph !== undefined
          ? `(${padGlyph})`
          : `[${prompt.key}]`;
      const text = this.make('span', undefined, 'hud-prompt-label');
      text.textContent = touchMode ? `TAP ${label}` : label;
      slot.appendChild(key);
      slot.appendChild(text);
      slot.setAttribute('data-kind', prompt.kind ?? 'custom');
      this.setClassEl(slot, 'is-touch', touchMode);
      this.setClassEl(slot, 'is-hidden', false);
    }
  }

  /** Clear every prompt slot. */
  clearPrompts(): void {
    this.setPrompts([]);
  }

  /**
   * Spec 19 §2.1.6 — declare which device produced the last input. Flipping
   * the source repaints the live prompt strip and swaps the key-sheet
   * legend to the pad sheet. Idempotent for repeats of the same source.
   */
  setInputSource(source: HudInputSource): void {
    if (this.disposed) return;
    if (this.inputSource === source) return;
    this.inputSource = source;
    this.setPrompts(this.lastPrompts);
    this.paintLegend();
  }

  /** Currently-active input source for the prompt glyphs. */
  getInputSource(): HudInputSource {
    return this.inputSource;
  }

  /**
   * Spec 33 §2.4 Phase 4 — drive the compact mobile layout. Toggles
   * `HUD_MOBILE_COMPACT_CLASS` on `#lunar-hud` and `#lunar-hud-trade`
   * (the `hud.css` ≤960px `@media` blocks carry the actual styling; this
   * class is the observable state hook for harnesses and JS affordances).
   * Idempotent for repeats of the same value.
   */
  setMobileCompact(active: boolean): void {
    if (this.disposed) return;
    if (this.mobileCompact === active) return;
    this.mobileCompact = active;
    const roots = [this.root, this.tradeRoot];
    for (const el of roots) {
      if (active) el.classList.add(HUD_MOBILE_COMPACT_CLASS);
      else el.classList.remove(HUD_MOBILE_COMPACT_CLASS);
    }
  }

  /** Whether the compact mobile HUD layout is currently flagged. */
  isMobileCompact(): boolean {
    return this.mobileCompact;
  }

  /**
   * Bind `HUD_MOBILE_MEDIA_QUERY` to `setMobileCompact` via
   * `window.matchMedia` (modern listeners first, legacy `addListener`
   * fallback for older Safari). Silently inert headless: no `window`
   * or no `matchMedia` leaves the flag at its default (false).
   */
  private attachMobileBreakpoint(): void {
    const win = (globalThis as {
      window?: { matchMedia?: (query: string) => MediaQueryListish };
    }).window;
    if (win === undefined || typeof win.matchMedia !== 'function') return;
    let mql: MediaQueryListish;
    try {
      mql = win.matchMedia(HUD_MOBILE_MEDIA_QUERY);
    } catch {
      return;
    }
    this.mobileMediaQuery = mql;
    const handler = (event: { matches: boolean }): void => {
      this.setMobileCompact(event !== null && typeof event === 'object' ? event.matches : mql.matches);
    };
    this.mobileMediaHandler = handler;
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handler);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handler);
    }
    // Paint the initial state so a phone refresh never flashes the desktop HUD.
    this.setMobileCompact(mql.matches);
  }

  /** Detach the matchMedia binding (called from `dispose`). Idempotent. */
  private detachMobileBreakpoint(): void {
    const mql = this.mobileMediaQuery;
    const handler = this.mobileMediaHandler;
    if (mql !== null && handler !== null) {
      try {
        if (typeof mql.removeEventListener === 'function') {
          mql.removeEventListener('change', handler);
        } else if (typeof mql.removeListener === 'function') {
          mql.removeListener(handler);
        }
      } catch {
        /* headless mock or already-detached media list — teardown is best-effort */
      }
    }
    this.mobileMediaQuery = null;
    this.mobileMediaHandler = null;
  }

  /**
   * Spec 24 Phase 5 §3.3 — programmatic replay trigger (what the HUD's
   * `[🔄 Replay]` button fires; harnesses call it directly instead of
   * synthesising a click). Returns false when no callback is wired.
   */
  triggerReplayIntro(): boolean {
    if (this.disposed) return false;
    if (typeof this.onReplayIntro !== 'function') return false;
    this.onReplayIntro();
    return true;
  }

  private paintLegend(): void {
    if (this.legendEl === null) return;
    // Spec 30 §2.3.1 — [Esc] is modal dismissal ONLY (close dialog / map).
    // The UI-mode cycle moved to [U]/[H] (pad: 2× R3) so hiding the HUD can
    // never release the browser pointer lock.
    // Spec 33 §2.3 — touch mode swaps to the thumb-deck legend: the action
    // cluster and virtual sticks ARE the controls, no key sheet applies.
    if (this.inputSource === 'touch') {
      this.legendEl.textContent =
        '\u{1F446} drag LEFT to steer · swipe RIGHT to look · TAP action buttons ' +
        '(⤒ jump · ⟳ airborne tuck · smart ACTION) · 🗺 map · 👁 UI cycle';
      return;
    }
    this.legendEl.textContent =
      this.inputSource === 'gamepad'
        ? '(L-Stick) move · (A) hop / handbrake · (LB) sprint · (X) buggy · (Y) lamps · ' +
          '(R3) camera · (2×R3) UI · (RB) mine · (C) claim · (B) trade · (D-Up) comms · ' +
          '(LT) brake / reverse · aloft: (B/LB) airborne tuck'
        : '[WASD] move · [Space] hop · [Shift] sprint · [Ctrl]/[C] airborne tuck · ' +
          '[E] buggy · [F] lamps · [V] camera · [M] mine · [C] claim · [T] trade · ' +
          '[U]/[H] UI · [Esc] close';
  }

  private orderOf(prompt: HudPrompt): number {
    if (prompt.order !== undefined) return prompt.order;
    return HUD_PROMPT_KINDS[(prompt.kind ?? 'trade') as HudPromptKind]?.order ?? 50;
  }

  /** Cancel both comms timers (typewriter + auto-dismiss). Idempotent. */
  private clearCommsTimers(): void {
    this.clearCommsTypeTimer();
    if (this.commsDismissTimer !== null) {
      clearTimeout(this.commsDismissTimer);
      this.commsDismissTimer = null;
    }
  }

  private clearCommsTypeTimer(): void {
    if (this.commsTypeTimer !== null) {
      clearInterval(this.commsTypeTimer);
      this.commsTypeTimer = null;
    }
  }

  // -- compass (spec 14 §3.4) --------------------------------------------------------

  /**
   * Paint the top-centre bearing tape: the current heading readout
   * (`123° NE`), eight sliding tape ticks (N/NE/E/… every 45°, each at
   * `(bearing − heading + 180) / 360` of the tape width so the heading you
   * face sits dead centre), and the landmark tracking pins 🚗 / 🏛️ / 💎
   * with bearing + distance. Absent targets hide their pin; targets outside
   * the ±90° window clamp to the tape edge and gain an `is-edge` class so
   * CSS can dim them behind the frame gradient.
   */
  updateCompass(
    headingDeg: number,
    targets: HudCompassTargets = {},
  ): void {
    if (this.disposed) return;
    const heading = wrap360(headingDeg);

    this.setText('compass-value', `${Math.round(heading)}° ${cardinal(heading)}`);
    this.setText('compass-heading', `${Math.round(heading)}°`);

    // Tape ticks slide so the faced bearing is always centred.
    for (const tick of this.compassTicks) {
      const tickDeg = Number(tick.getAttribute('data-deg') ?? 0);
      const delta = angleDelta(tickDeg, heading);
      const inside = Math.abs(delta) <= HUD_COMPASS_WINDOW_DEG;
      const leftPct = ((delta / HUD_COMPASS_WINDOW_DEG) * 0.5 + 0.5) * 100;
      tick.style['left'] = `${leftPct.toFixed(2)}%`;
      tick.style['opacity'] = inside ? '1' : '0';
    }

    this.setCompassPin('compass-pin-buggy', heading, targets.buggy);
    this.setCompassPin('compass-pin-base', heading, targets.base, targets.base?.name);
    this.setCompassPin('compass-pin-vein', heading, targets.vein, targets.vein?.kind);
    // Spec 32 §2.6: gold POI nav chevron — hidden whenever targets.nav is
    // null/undefined, persistent (never auto-expires) while armed.
    this.setCompassPin('compass-pin-nav', heading, targets.nav ?? undefined, targets.nav?.name);
  }

  private setCompassPin(
    key: string,
    heading: number,
    target: HudCompassBearing | undefined,
    name?: string,
  ): void {
    const pin = this.els.get(key);
    if (pin === undefined) return;
    if (target === undefined || !Number.isFinite(target.bearing)) {
      this.setClassEl(pin, 'is-hidden', true);
      return;
    }
    const delta = angleDelta(target.bearing, heading);
    const clamped = clamp(delta, -HUD_COMPASS_WINDOW_DEG, HUD_COMPASS_WINDOW_DEG);
    const leftPct = ((clamped / HUD_COMPASS_WINDOW_DEG) * 0.5 + 0.5) * 100;
    pin.style['left'] = `${leftPct.toFixed(2)}%`;
    const isNav = key === 'compass-pin-nav';
    const label =
      name !== undefined && name.length > 0
        ? isNav
          ? String(name)
          : String(name).toUpperCase()
        : '';
    const readout = this.compassPinReadouts.get(key);
    if (readout !== undefined) {
      const arrow = (target as HudCompassVeinBearing).arrow;
      const arrowPrefix = arrow !== undefined && arrow.length > 0 ? `${arrow} ` : '';
      readout.textContent = isNav
        ? // Spec 32 §2.6 gold chevron: `◀ Citadel [2410m]` — live metres.
          `${arrowPrefix}${label} [${Math.round(target.dist)}m]`
        : `${arrowPrefix}${label.length > 0 ? `${label} ` : ''}${Math.round(wrap360(target.bearing))}° · ${num(target.dist, 0)} m`;
    }
    pin.setAttribute('data-arrow', (target as HudCompassVeinBearing).arrow ?? '');
    this.setClassEl(pin, 'is-hidden', false);
    this.setClassEl(pin, 'is-edge', Math.abs(delta) > HUD_COMPASS_WINDOW_DEG);
  }

  // -- onboarding tutorial (spec 14 §3.5) ---------------------------------------------

  /**
   * Paint the top-right `MISSION ONBOARDING` checklist. `stepIndex` is the
   * first *incomplete* step (0-based); every step before it renders done,
   * the step itself renders active/pulsing, later steps render pending.
   * `completed` is the authoritative per-step flag array from ClientApp's
   * state machine (it wins over `stepIndex` when the two disagree). Passing
   * `stepIndex >= 5` or an all-true `completed` marks the whole run done and
   * adds `tutorial-complete` to the widget.
   */
  updateTutorial(stepIndex: number, completed: boolean[]): void {
    if (this.disposed) return;
    for (let i = 0; i < this.tutorialSteps.length; i++) {
      const row = this.tutorialSteps[i];
      const mark = this.tutorialMarks[i];
      const done = completed[i] === true || i < stepIndex;
      const active = !done && i === stepIndex;
      mark.textContent = done ? '✔' : '□';
      this.setClassEl(row, 'is-done', done);
      this.setClassEl(row, 'is-active', active);
      this.setClassEl(row, 'is-pending', !done && !active);
    }
    const allDone = stepIndex >= this.tutorialSteps.length ||
      this.tutorialSteps.every((_row, i) => completed[i] === true);
    this.setClass('tutorial-panel', 'tutorial-complete', allDone);
    this.setText('tutorial-progress', allDone ? 'COMPLETE' : `${stepIndex + 1} / ${this.tutorialSteps.length}`);
  }

  /** Hide / show the whole onboarding widget (e.g. after completion + delay). */
  setTutorialVisible(visible: boolean): void {
    if (this.disposed) return;
    this.setClass('tutorial-panel', 'is-hidden', !visible);
  }

  /**
   * Quest-aware tutorial paint (Spec 18 Phase 3). The legacy
   * `updateTutorial(stepIndex, completed)` call shape keeps working; passing
   * the optional third argument overlays the active QuestEngine stage: the
   * panel heading gains the quest title, a stage-title line renders below the
   * progress readout, and the body re-renders as the stage's (possibly
   * multiple) objectives instead of the static 5-step checklist. Omitting
   * `quest` (or passing one with no objectives) restores the legacy rows.
   */
  setQuestStage(
    stepIndex: number,
    completed: boolean[],
    quest?: HudQuestStageDisplay,
  ): void {
    if (this.disposed) return;
    const objectives = quest?.objectives ?? [];
    if (objectives.length === 0) {
      // Legacy mode: hide the dynamic body, repaint the static checklist.
      if (this.questBodyEl !== null) this.setClassEl(this.questBodyEl, 'is-hidden', true);
      this.setClassEl(this.els.get('tutorial-stage-title') ?? this.root, 'is-hidden', true);
      for (const row of this.tutorialSteps) this.setClassEl(row, 'is-hidden', false);
      this.setClass('tutorial-panel', 'quest-mode', false);
      this.updateTutorial(stepIndex, completed);
      return;
    }

    // Dynamic quest mode: the static 5-step checklist yields to the live
    // objective rows so the panel never renders two competing lists.
    for (const row of this.tutorialSteps) this.setClassEl(row, 'is-hidden', true);
    this.setClass('tutorial-panel', 'quest-mode', true);
    if (this.questBodyEl !== null) this.setClassEl(this.questBodyEl, 'is-hidden', false);
    const questTitle = quest?.questTitle;
    this.setText(
      'tutorial-heading',
      questTitle !== undefined && questTitle.length > 0
        ? `MISSION · ${questTitle.toUpperCase()}`
        : 'MISSION ONBOARDING',
    );
    const stageTitleEl = this.els.get('tutorial-stage-title');
    if (stageTitleEl !== undefined) {
      stageTitleEl.textContent = quest?.stageTitle ?? '';
      this.setClassEl(stageTitleEl, 'is-hidden', (quest?.stageTitle ?? '').length === 0);
    }
    if (quest?.stageNumber !== undefined && quest?.stageTotal !== undefined) {
      this.setText(
        'tutorial-progress',
        `${quest.stageNumber} / ${quest.stageTotal}`,
      );
    }

    // Objective rows: reuse pooled rows, rebuild labels, stamp done/active.
    for (let i = 0; i < objectives.length; i++) {
      let row = this.questObjectiveRows[i];
      if (row === undefined) {
        row = this.make(
          'div',
          undefined,
          'tutorial-step tutorial-objective is-pending',
          `quest-objective-row-${i}`,
        );
        const mark = this.make('span', undefined, 'tutorial-mark', `quest-objective-mark-${i}`);
        mark.textContent = '□';
        const label = this.make('span', undefined, 'tutorial-label');
        row.appendChild(mark);
        row.appendChild(label);
        this.questObjectiveRows[i] = row;
        this.questObjectiveMarks[i] = mark;
        this.questBodyEl?.appendChild(row);
      }
      const objective = objectives[i];
      row.setAttribute('data-objective-id', objective.id);
      const labelEl = row.children[1];
      if (labelEl !== undefined) labelEl.textContent = objective.description;
      const done = objective.completed === true;
      const active = !done && i === 0;
      this.questObjectiveMarks[i].textContent = done ? '✔' : '□';
      this.setClassEl(row, 'is-done', done);
      this.setClassEl(row, 'is-active', active);
      this.setClassEl(row, 'is-pending', !done && !active);
    }
    for (let i = objectives.length; i < this.questObjectiveRows.length; i++) {
      this.setClassEl(this.questObjectiveRows[i], 'is-hidden', true);
    }
  }

  // -- narrative comms terminal (spec 18 §6.2) ---------------------------------

  /**
   * Reveal a corporate burst transmission in the comms terminal: header
   * (dispatcher callsign + sender + faction insignia pip), typewriter body
   * (full text always mirrored into `data-full` for headless assertions),
   * and a tone pip (`burst`/`alert`/`success`/`static`). Schedules
   * {@link hideComms} after `autoDismissMs` when provided.
   */
  showComms(dialogue: HudCommsDialogue): void {
    if (this.disposed) return;
    this.clearCommsTimers();

    this.setText('comms-sender', String(dialogue.callsign ?? 'UNKNOWN'));
    this.setText('comms-origin', String(dialogue.sender ?? ''));
    const tone: HudCommsTone = dialogue.audioTone ?? 'static';
    this.setText('comms-tone', tone.toUpperCase());
    for (const candidate of ['burst', 'alert', 'success', 'static'] as const) {
      this.setClass('comms-tone-pulse', `tone-${candidate}`, candidate === tone);
    }

    // Typewriter reveal. The DOM text animates; `data-full` is authoritative
    // immediately so smoke harnesses (and screen readers) see the finished
    // transmission without waiting on interval scheduling.
    this.commsFullText = String(dialogue.transmission ?? '');
    this.commsCharsShown = 0;
    const body = this.els.get('comms-body');
    if (body !== undefined) {
      body.setAttribute('data-full', this.commsFullText);
      body.setAttribute('data-tone', tone);
      body.textContent = '';
    }
    const step = Math.max(1, Math.ceil(this.commsFullText.length / 48));
    this.commsTypeTimer = setInterval(() => {
      if (this.disposed) return;
      this.commsCharsShown = Math.min(this.commsCharsShown + step, this.commsFullText.length);
      this.setText('comms-text', this.commsFullText.slice(0, this.commsCharsShown));
      if (this.commsCharsShown >= this.commsFullText.length) {
        this.clearCommsTypeTimer();
      }
    }, 28);
    const typeHandle = this.commsTypeTimer as unknown as { unref?: () => void };
    if (typeof typeHandle.unref === 'function') typeHandle.unref();

    this.setClass('comms-panel', 'is-hidden', false);
    this.commsVisible = true;

    const dismissMs = dialogue.autoDismissMs;
    if (dismissMs !== undefined && Number.isFinite(dismissMs) && dismissMs > 0) {
      this.commsDismissTimer = setTimeout(() => {
        this.commsDismissTimer = null;
        if (!this.disposed) this.hideComms();
      }, dismissMs);
      const handle = this.commsDismissTimer as unknown as { unref?: () => void };
      if (typeof handle.unref === 'function') handle.unref();
    }
  }

  /** Dismiss the comms terminal (cancels typewriter + auto-dismiss timers). */
  hideComms(): void {
    if (this.disposed) return;
    this.clearCommsTimers();
    this.commsVisible = false;
    this.setClass('comms-panel', 'is-hidden', true);
  }

  /** True while a transmission is on screen. */
  isCommsVisible(): boolean {
    return this.commsVisible && !this.disposed;
  }

  // -- 2D screen-edge hint arrow (spec 18 §6.1, ADR-18-2) -----------------------

  /**
   * Paint the perimeter hint arrow from a `HintArrowSystem` frame payload.
   * `null` / `{visible:false}` hides the widget. When off-screen the element
   * snaps to the clamped border coordinates and its glyph rotates to
   * `angleDeg`; when in-view it trails the 3D chevron showing only the
   * distance chip.
   */
  updateHintArrow(data: HudHintArrowData | null): void {
    if (this.disposed) return;
    this.hintArrowData = data;
    const arrow = this.els.get('hint-arrow');
    if (arrow === undefined) return;

    if (data === null || data.visible !== true) {
      this.setClassEl(arrow, 'is-hidden', true);
      return;
    }

    const x = Number.isFinite(data.screenX) ? (data.screenX as number) : 0;
    const y = Number.isFinite(data.screenY) ? (data.screenY as number) : 0;
    const angle = Number.isFinite(data.angleDeg) ? (data.angleDeg as number) : 0;
    arrow.style['left'] = `${x.toFixed(1)}px`;
    arrow.style['top'] = `${y.toFixed(1)}px`;

    const glyph = this.els.get('hint-arrow-glyph');
    if (glyph !== undefined) {
      glyph.style['transform'] = `rotate(${angle.toFixed(1)}deg)`;
    }
    this.setText(
      'hint-arrow-distance',
      data.distanceM !== undefined && Number.isFinite(data.distanceM)
        ? `${Math.round(data.distanceM)}m`
        : '',
    );
    this.setText('hint-arrow-label', data.label ?? '');

    this.setClassEl(arrow, 'is-offscreen', data.isOffScreen === true);
    this.setClassEl(arrow, 'is-inview', data.isOffScreen !== true);
    this.setClassEl(arrow, 'is-hidden', false);
  }

  /** Last payload handed to {@link updateHintArrow} (harness readback). */
  getHintArrowData(): HudHintArrowData | null {
    return this.hintArrowData;
  }

  // -- audio mixer (Spec 25 §2.5) -------------------------------------------------

  /**
   * Effective volume snapshot for the audio engine: the raw fader positions
   * with `master` forced to 0 while muted.
   */
  getAudioVolumes(): HudAudioVolumes {
    return { ...this.audioVolumes, master: this.audioMuted ? 0 : this.audioVolumes.master };
  }

  /** True while the mute latch is engaged. */
  isAudioMuted(): boolean {
    return this.audioMuted && !this.disposed;
  }

  /**
   * Flip the mute button: muting stores the master fader position, unmuting
   * restores it. Always fires `onAudioVolumes` with the effective snapshot.
   */
  toggleAudioMute(): boolean {
    if (this.disposed) return this.audioMuted;
    if (this.audioMuted) {
      this.audioMuted = false;
      this.audioVolumes.master = this.audioPreMuteMaster;
    } else {
      this.audioPreMuteMaster = this.audioVolumes.master;
      this.audioMuted = true;
    }
    this.paintAudioPanel();
    this.emitAudioVolumes();
    return this.audioMuted;
  }

  /**
   * Move one fader (0..1; also the DOM `input` handler's entry point — the
   * harness can call it directly like `submitOrder`). Grabbing any fader
   * while muted implicitly un-mutes. Fires `onAudioVolumes` with the new
   * effective snapshot and returns it.
   */
  setAudioSlider(channel: HudAudioChannel, value: number): HudAudioVolumes | null {
    if (this.disposed) return null;
    const v = Number.isFinite(value) ? clamp(value, 0, 1) : 0;
    this.audioVolumes[channel] = v;
    if (this.audioMuted) {
      // Direct fader intent outranks the mute latch.
      this.audioMuted = false;
    }
    this.audioPreMuteMaster = this.audioVolumes.master;
    this.paintAudioPanel();
    this.emitAudioVolumes();
    return this.getAudioVolumes();
  }

  /**
   * External sync (no callback echo): paint an authoritative volume snapshot
   * into the panel without re-triggering `onAudioVolumes`.
   */
  setAudioVolumes(volumes: Partial<HudAudioVolumes>): void {
    if (this.disposed) return;
    for (const channel of HUD_AUDIO_CHANNELS) {
      const v = volumes[channel];
      if (v !== undefined && Number.isFinite(v)) {
        this.audioVolumes[channel] = clamp(v, 0, 1);
      }
    }
    this.audioPreMuteMaster = this.audioVolumes.master;
    this.paintAudioPanel();
  }

  private emitAudioVolumes(): void {
    if (typeof this.onAudioVolumes === 'function') {
      this.onAudioVolumes(this.getAudioVolumes());
    }
  }

  /** Repaint the mute button, the four faders, and the percent readouts. */
  private paintAudioPanel(): void {
    if (this.disposed) return;
    const mute = this.els.get('audio-mute');
    if (mute !== undefined) {
      mute.textContent = this.audioMuted ? '🔇 MUTED' : '🔊 LIVE';
      mute.setAttribute('data-muted', this.audioMuted ? '1' : '0');
      this.setClassEl(mute, 'is-muted', this.audioMuted);
    }
    const effective = this.getAudioVolumes();
    for (const channel of HUD_AUDIO_CHANNELS) {
      const slider = this.els.get(`audio-slider-${channel}`);
      if (slider !== undefined) {
        (slider as unknown as { value?: string }).value = String(this.audioVolumes[channel]);
        slider.setAttribute('data-value', String(this.audioVolumes[channel]));
      }
      this.setText(`audio-${channel}-value`, pct(effective[channel] * 100));
    }
  }

  // -- status strip --------------------------------------------------------------------------

  /** Connection strip: `setConnection('open', 42)`. */
  setConnection(state: string, pingMs?: number | null): void {
    if (this.disposed) return;
    const ping = pingMs === undefined || pingMs === null ? '' : ` · ${num(pingMs, 0)} ms`;
    this.setText('net-value', `${String(state).toUpperCase()}${ping}`);
  }

  setCredits(credits: number): void {
    if (this.disposed) return;
    this.setText('credits-value', num(credits, 0));
    this.setText('trade-balance', num(credits, 0));
  }

  setUsername(username: string, faction?: string): void {
    if (this.disposed) return;
    this.setText('identity-value', faction && faction.length > 0 ? `${username} · ${faction}` : username);
  }

  setStatusMessage(message: string): void {
    if (this.disposed) return;
    this.setText('status-value', message);
  }

  // -- trade terminal ---------------------------------------------------------------------------

  /**
   * Repaint the book from the shapes `NetworkClient` normalises out of
   * `market_sync` (`prices` = station ask, `sellPrices` = station bid).
   */
  updateMarketPrices(
    prices: Record<string, number>,
    options: {
      sellPrices?: Record<string, number>;
      basePrices?: Record<string, number>;
      reserves?: Record<string, number>;
      holdings?: Record<string, number>;
      timestamp?: number;
    } = {},
  ): void {
    if (this.disposed) return;
    const symbols = new Set<string>([
      ...this.tradeRows.keys(),
      ...Object.keys(prices),
      ...Object.keys(options.sellPrices ?? {}),
      ...Object.keys(options.basePrices ?? {}),
      ...Object.keys(options.reserves ?? {}),
    ]);

    for (const symbol of symbols) {
      const row = this.ensureTradeRow(symbol);
      row.buy.textContent = price(prices[symbol]);
      row.sell.textContent = price(options.sellPrices?.[symbol]);
      row.base.textContent = price(options.basePrices?.[symbol]);
      row.reserve.textContent = num(options.reserves?.[symbol], 0);
      const held = options.holdings?.[symbol] ?? 0;
      row.holding.textContent = num(held, 0);
      this.setClassEl(row.row, 'has-holding', held > 0);
    }

    const ts = options.timestamp;
    if (ts !== undefined && Number.isFinite(ts) && ts > 0) {
      const clock = new Date(ts).toLocaleTimeString('en-US', { hour12: false });
      this.setText('trade-synced', `synced ${clock}`);
    }
  }

  /** Pre-select the order-form commodity (e.g. what the scanner just found). */
  selectTradeCommodity(symbol: string): void {
    if (this.disposed) return;
    this.ensureTradeRow(symbol);
    const select = this.els.get('trade-commodity');
    if (select !== undefined) (select as unknown as { value: string }).value = symbol;
  }

  showTradeDialog(): void {
    if (this.disposed) return;
    this.tradeOpen = true;
    this.setClass(HUD_TRADE_ID, 'is-hidden', false);
  }

  hideTradeDialog(): void {
    if (this.disposed) return;
    this.tradeOpen = false;
    this.setClass(HUD_TRADE_ID, 'is-hidden', true);
  }

  toggleTradeDialog(): boolean {
    if (this.tradeOpen) this.hideTradeDialog();
    else this.showTradeDialog();
    return this.tradeOpen;
  }

  isTradeDialogOpen(): boolean {
    return this.tradeOpen;
  }

  /**
   * Instant feedback line in the terminal — `success` for a server
   * `trade_confirmed`, `error` for a rejection. Auto-clears after 6 s.
   */
  showFeedback(message: string, kind: HudFeedbackKind = 'info'): void {
    if (this.disposed) return;
    this.setText('trade-feedback', message);
    this.setClass('trade-feedback', 'feedback-success', kind === 'success');
    this.setClass('trade-feedback', 'feedback-error', kind === 'error');
    if (this.feedbackTimer !== null) clearTimeout(this.feedbackTimer);
    this.feedbackTimer = setTimeout(() => {
      this.feedbackTimer = null;
      if (!this.disposed) this.setText('trade-feedback', '');
    }, 6000);
    const handle = this.feedbackTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  }

  /** Feed one server `trade_confirmed` into the terminal (feedback + balance). */
  showTradeConfirmation(confirm: HudTradeConfirmation): void {
    if (this.disposed) return;
    const verb = confirm.isBuy ? 'BOUGHT' : 'SOLD';
    const balance =
      confirm.newBalance === undefined ? '' : ` · balance ${num(confirm.newBalance, 0)} cr`;
    this.showFeedback(
      `${verb} ${num(confirm.amount, 0)} ${confirm.commodity} — ${num(confirm.totalCredits, 2)} cr${balance}`,
      'success',
    );
    if (confirm.newBalance !== undefined) this.setCredits(confirm.newBalance);
  }

  /** Reflect authoritative inventory into the terminal holdings column. */
  updateInventory(inventory: Record<string, number>): void {
    if (this.disposed) return;
    for (const [symbol, amount] of Object.entries(inventory)) {
      const row = this.ensureTradeRow(symbol);
      row.holding.textContent = num(amount, 0);
      this.setClassEl(row.row, 'has-holding', amount > 0);
    }
  }

  /**
   * Programmatic order entry (used by the harness and by any future hotkey
   * flow) — validates exactly like the buttons, then fires `onTrade`.
   */
  submitOrder(isBuy: boolean, commodity?: string, amount?: number): HudTradeRequest | null {
    if (this.disposed) return null;
    const select = this.els.get('trade-commodity') as unknown as { value?: string } | undefined;
    const amountInput = this.els.get('trade-amount') as unknown as { value?: string } | undefined;
    const symbol = String(commodity ?? select?.value ?? '').trim();
    const raw = amount !== undefined ? amount : Number(amountInput?.value);
    const quantity = Number.isFinite(raw) ? Math.floor(raw as number) : NaN;

    if (symbol.length === 0) {
      this.showFeedback('pick a commodity first', 'error');
      return null;
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      this.showFeedback('amount must be a whole number greater than 0', 'error');
      return null;
    }
    const request: HudTradeRequest = { commodity: symbol, amount: quantity, isBuy };
    this.onTrade?.(request);
    return request;
  }

  // -- build stages -----------------------------------------------------------------------------

  private buildStatusStrip(): void {
    const strip = this.make('div', 'lunar-hud-status', 'hud-strip');
    this.root.appendChild(strip);
    strip.appendChild(this.labeledField('identity', 'PROSPECTOR', '—'));
    strip.appendChild(this.labeledField('credits', 'CREDITS', '0'));
    strip.appendChild(this.labeledField('net', 'LINK', 'OFFLINE'));
    strip.appendChild(this.labeledField('status', 'STATUS', 'booting'));
    // Spec 21 §2.5 — clickable [MAP] toggle in the status bar (the on-foot /
    // in-vehicle keyboard binding is [M]; the pad uses View/Back or D-Down).
    const mapButton = this.make(
      'button',
      'lunar-hud-map-button',
      'hud-map-button',
      'map-button',
    );
    mapButton.textContent = '[MAP]';
    mapButton.setAttribute('type', 'button');
    mapButton.setAttribute('aria-label', 'Toggle tactical topographic map');
    if (typeof mapButton.addEventListener === 'function') {
      mapButton.addEventListener('click', () => this.toggleMap());
    }
    strip.appendChild(mapButton);

    // Spec 24 Phase 5 §3.3 — [🔄 Replay] restarts the arrival cinematic.
    const replayButton = this.make(
      'button',
      'lunar-hud-intro-replay',
      'hud-map-button intro-replay-button',
      'intro-replay',
    );
    replayButton.textContent = '[🔄 Replay]';
    replayButton.setAttribute('type', 'button');
    replayButton.setAttribute('aria-label', 'Replay the arrival sequence');
    if (typeof replayButton.addEventListener === 'function') {
      replayButton.addEventListener('click', () => this.onReplayIntro?.());
    }
    strip.appendChild(replayButton);

    // Spec 39 §3 Phase 5 — clickable [BASE] toggle in the status bar (paired
    // with the [B] keyboard hotkey and base terminal interactions).
    const baseButton = this.make(
      'button',
      'lunar-hud-base-button',
      'hud-map-button base-overview-button',
      'base-button',
    );
    baseButton.textContent = '[BASE]';
    baseButton.setAttribute('type', 'button');
    baseButton.setAttribute('aria-label', 'Toggle base management overview card');
    if (typeof baseButton.addEventListener === 'function') {
      baseButton.addEventListener('click', () => this.toggleBaseOverview());
    }
    strip.appendChild(baseButton);
  }

  /**
   * Top-centre bearing tape (spec 14 §3.4): heading readout, a sliding tick
   * strip (one tick per 45° of bearing, cardinal-labelled), and three
   * landmark pins repositioned by `updateCompass()`.
   */
  private buildCompass(): void {
    const band = this.make('div', HUD_COMPASS_ID, 'hud-compass', 'compass-panel');
    this.root.appendChild(band);

    const heading = this.make('div', 'lunar-hud-compass-heading', 'compass-heading-value', 'compass-heading');
    heading.textContent = '0°';
    band.appendChild(heading);
    const readout = this.make('div', 'lunar-hud-compass-value', 'compass-readout', 'compass-value');
    readout.textContent = '0° N';
    band.appendChild(readout);

    const tape = this.make('div', 'lunar-hud-compass-tape', 'compass-tape', 'compass-tape');
    this.compassTicks = [];
    for (let i = 0; i < HUD_COMPASS_TAPE_TICKS; i++) {
      const deg = i * HUD_COMPASS_TAPE_SPAN_DEG;
      const tick = this.make('div', `hud-compass-tick-${deg}`, 'compass-tick');
      tick.setAttribute('data-deg', String(deg));
      const mark = this.make('span', undefined, 'compass-tick-mark');
      mark.textContent = '|';
      const label = this.make('span', undefined, 'compass-tick-label');
      label.textContent = COMPASS_CARDINALS[i % COMPASS_CARDINALS.length];
      tick.appendChild(mark);
      tick.appendChild(label);
      tape.appendChild(tick);
      this.compassTicks.push(tick);
    }
    band.appendChild(tape);

    // Centre caret over the tape — the "you are facing here" hairline.
    const caret = this.make('div', 'lunar-hud-compass-caret', 'compass-caret');
    caret.textContent = '▼';
    band.appendChild(caret);

    for (const [key, icon] of [
      ['compass-pin-buggy', '🚗'],
      ['compass-pin-base', '🏛️'],
      ['compass-pin-vein', '💎'],
    ] as const) {
      const pin = this.make('div', `lunar-hud-${key}`, 'compass-pin is-hidden', key);
      pin.setAttribute('data-target', key.replace('compass-pin-', ''));
      const glyphEl = this.make('span', undefined, 'compass-pin-icon');
      glyphEl.textContent = icon;
      const readoutEl = this.make('span', undefined, 'compass-pin-readout');
      readoutEl.textContent = '';
      pin.appendChild(glyphEl);
      pin.appendChild(readoutEl);
      this.compassPinReadouts.set(key, readoutEl);
      band.appendChild(pin);
    }

    // Spec 32 §2.6 — persistent gold POI nav chevron `▼ [TARGET_NAME]`
    // with live distance; armed/cleared via ClientApp.setNavTarget().
    const navPin = this.make(
      'div',
      'lunar-hud-compass-pin-nav',
      'compass-pin compass-pin-nav is-hidden',
      'compass-pin-nav',
    );
    navPin.setAttribute('data-target', 'nav');
    const navGlyph = this.make('span', undefined, 'compass-pin-icon');
    navGlyph.textContent = '▼';
    const navReadout = this.make('span', undefined, 'compass-pin-readout');
    navReadout.textContent = '';
    navPin.appendChild(navGlyph);
    navPin.appendChild(navReadout);
    this.compassPinReadouts.set('compass-pin-nav', navReadout);
    band.appendChild(navPin);
  }

  /**
   * Spec 24 Phase 3 — intro flight-telemetry overlay (`#lunar-hud-intro`):
   * glassmorphic descent panel hosting the altimeter (ALTITUDE / DESCENT RATE /
   * TRAJECTORY), the cabin-pressure gauge with its staging-beacon lamp, and the
   * hold-to-skip radial progress ring. Hidden until `updateIntroTelemetry()`
   * paints a live frame; retracted on `null` / idle / completed.
   */
  private buildIntroOverlay(): void {
    const panel = this.make(
      'section',
      HUD_INTRO_ID,
      'hud-panel intro-overlay is-hidden',
      'intro-panel',
    );
    this.root.appendChild(panel);

    // -- altimeter ------------------------------------------------------------
    panel.appendChild(this.heading('DESCENT TELEMETRY'));
    panel.appendChild(this.labeledField('intro-altitude', 'ALTITUDE', '— m'));
    panel.appendChild(
      this.labeledField('intro-descent', 'DESCENT RATE', '— m/s'),
    );
    panel.appendChild(
      this.labeledField('intro-trajectory', 'TRAJECTORY', 'POLAR_SECTOR_07_LOCKED'),
    );

    // -- cabin-pressure gauge --------------------------------------------------
    const pressureWrap = this.make(
      'div',
      undefined,
      'hud-field intro-pressure-row',
      'intro-pressure-row',
    );
    const lab = this.make('span', undefined, 'hud-field-label');
    lab.textContent = 'CABIN PRESSURE';
    const val = this.make(
      'span',
      'hud-intro-pressure-value',
      'hud-field-value',
      'intro-pressure-value',
    );
    val.textContent = `${num(INTRO_CABIN_PRESSURE_KPA, 1)} kPa`;
    pressureWrap.appendChild(lab);
    pressureWrap.appendChild(val);
    panel.appendChild(pressureWrap);

    const gauge = this.make('div', undefined, 'hud-bar intro-pressure-gauge');
    const fill = this.make(
      'div',
      'lunar-hud-intro-pressure-fill',
      'hud-bar-fill',
      'intro-pressure-fill',
    );
    fill.style.width = '100%';
    gauge.appendChild(fill);
    panel.appendChild(gauge);

    // Staging-beacon lamp: amber when the cabin is venting to vacuum (§2.4).
    const beacon = this.make(
      'div',
      'lunar-hud-intro-beacon',
      'hud-lamp intro-beacon',
      'intro-beacon',
    );
    beacon.appendChild(this.make('span', undefined, 'hud-lamp-dot'));
    const beaconText = this.make('span', undefined, 'hud-lamp-label');
    beaconText.textContent = 'STAGING';
    beacon.appendChild(beaconText);
    panel.appendChild(beacon);

    // -- hold-to-skip prompt + radial progress ring (§3.2) --------------------
    const skip = this.make(
      'div',
      undefined,
      'intro-skip',
      'intro-skip',
    );
    const ring = this.make('span', undefined, 'intro-skip-ring', 'intro-skip-ring');
    const ringFill = this.make('span', undefined, 'intro-skip-fill', 'intro-skip-fill');
    ring.appendChild(ringFill);
    skip.appendChild(ring);
    const label = this.make(
      'span',
      undefined,
      'intro-skip-label',
      'intro-skip-label',
    );
    label.textContent = 'Hold [Space / Ⓑ] to Skip';
    skip.appendChild(label);
    panel.appendChild(skip);
  }

  /**
   * Paint the intro flight-telemetry overlay (Spec 24 Phase 3). Creates/updates
   * DOM in place; `null` (or idle/completed) retracts the panel. Also mirrors
   * the last frame for harness readback (`getIntroTelemetry()`).
   */
  updateIntroTelemetry(telemetry: HudIntroTelemetry | null): void {
    if (this.disposed) return;
    this.lastIntroTelemetry = telemetry;

    const panel = this.els.get('intro-panel');
    if (panel === undefined) return;
    if (
      telemetry === null ||
      telemetry.phase === 'idle' ||
      telemetry.phase === 'completed'
    ) {
      this.setClass('intro-panel', 'is-hidden', true);
      this.setSkipProgress(0);
      return;
    }

    this.setClass('intro-panel', 'is-hidden', false);

    // Altimeter readouts (Spec 24 §2.2).
    const alt = Number.isFinite(telemetry.altitudeMeters)
      ? telemetry.altitudeMeters
      : NaN;
    const vel = Number.isFinite(telemetry.descentVelocityMps)
      ? telemetry.descentVelocityMps
      : NaN;
    this.setText('intro-altitude-value', `${num(alt, 0)} m`);
    this.setText('intro-descent-value', `${num(vel, 1)} m/s`);

    // Cabin pressure gauge + staging beacon (§2.4).
    const pressure = Number.isFinite(telemetry.cabinPressureKPa)
      ? telemetry.cabinPressureKPa
      : 0;
    this.setText('intro-pressure-value', `${num(pressure, 1)} kPa`);
    const fillPct =
      (clamp(pressure, 0, INTRO_CABIN_PRESSURE_KPA) / INTRO_CABIN_PRESSURE_KPA) *
      100;
    const fill = this.els.get('intro-pressure-fill');
    if (fill !== undefined) {
      fill.style.width = `${fillPct.toFixed(1)}%`;
    }
    const isVacuum =
      telemetry.audioMode === 'vacuum' ||
      pressure < INTRO_VACUUM_THRESHOLD_KPA;
    this.setClass('intro-beacon', 'is-on', isVacuum);

    // Hold-to-skip radial progress (§3.2).
    this.setSkipProgress(telemetry.skipHoldProgress);
  }

  /** Last intro telemetry painted (null when retracted) — harness readback. */
  getIntroTelemetry(): HudIntroTelemetry | null {
    return this.lastIntroTelemetry;
  }

  /** Paint the hold-to-skip ring fill from [0,1] progress (§3.2). */
  private setSkipProgress(progress: number): void {
    const p = clamp(Number.isFinite(progress) ? (progress as number) : 0, 0, 1);
    const skip = this.els.get('intro-skip');
    if (skip !== undefined) {
      skip.setAttribute('data-progress', String(p));
      skip.style['--skip-progress'] = `${p.toFixed(3)}`;
    }
    const fill = this.els.get('intro-skip-fill');
    if (fill !== undefined) {
      fill.style.width = `${(p * 100).toFixed(1)}%`;
    }
  }

  // -- Spec 26 §3.5.1: heist telemetry overlay ------------------------------------

  /**
   * "Operation Gilded Serpent" overlay (`#lunar-hud-heist`, Spec 26 §3.5.1).
   * Four widgets, each independently visible while the phase machine is live:
   *
   *   1. High-Speed Intercept Radar — Δv readout (m/s AND km/h), lateral
   *      distance bar, and a pulsing targeting reticle that locks green
   *      (`VELOCITY MATCHED // READY TO BOARD`) while `canBoard` holds.
   *   2. Depot Breach Countdown Bar — segmented amber bar draining from the
   *      canonical T-44.0 s; flips crimson (`.is-critical`) below 30.0 s.
   *   3. Mag-Lock Decryption Circular Dial — holographic 3-ring alignment
   *      dial painting `hackProgressFraction` during ON_BOARD_CRACKING.
   *   4. Contraband Inventory Pill — six glowing gold slots + secured count.
   *
   * Every value mirrors into a `data-*` attribute on the panel (headless
   * DOMs have no CSS cadence), and every element lives in the stable
   * `els` key map, so a tsx fake-DOM harness asserts exactly like a browser.
   */
  private buildHeistOverlay(): void {
    const panel = this.make(
      'section',
      HUD_HEIST_ID,
      'hud-panel heist-overlay is-hidden',
      'heist-panel',
    );
    this.root.appendChild(panel);
    panel.setAttribute('data-phase', 'INACTIVE');

    // -- 1. high-speed intercept radar ---------------------------------------------
    const radar = this.make('div', 'lunar-hud-heist-radar', 'heist-radar is-hidden', 'heist-radar');
    const dv = this.make('div', 'hud-heist-dv-value', 'heist-radar-readout', 'heist-dv-value');
    dv.textContent = 'Δv: — m/s (— km/h)';
    const lat = this.make('div', 'hud-heist-lat-value', 'heist-radar-readout', 'heist-lat-value');
    lat.textContent = 'LAT: — m';
    radar.appendChild(dv);
    radar.appendChild(lat);
    const latTrack = this.make('div', 'lunar-hud-heist-lat-bar', 'hud-bar heist-lat-bar', 'heist-lat-track');
    const latFill = this.make('div', 'lunar-hud-heist-lat-fill', 'hud-bar-fill', 'heist-lat-fill');
    latFill.style.width = '0%';
    latTrack.appendChild(latFill);
    radar.appendChild(latTrack);
    const reticle = this.make('div', 'lunar-hud-heist-reticle', 'heist-reticle', 'heist-reticle');
    reticle.appendChild(this.make('span', undefined, 'heist-reticle-ring'));
    reticle.appendChild(this.make('span', undefined, 'heist-reticle-cross'));
    radar.appendChild(reticle);
    const lock = this.make('div', 'hud-heist-lock-status', 'heist-lock-status', 'heist-lock-status');
    lock.textContent = 'SCANNING — NO VELOCITY LOCK';
    radar.appendChild(lock);
    panel.appendChild(radar);

    // -- 2. depot breach countdown bar ----------------------------------------------
    const countdown = this.make(
      'div',
      'lunar-hud-heist-countdown',
      'heist-countdown is-hidden',
      'heist-countdown',
    );
    const cdValue = this.make(
      'span',
      'hud-heist-countdown-value',
      'heist-countdown-value',
      'heist-countdown-value',
    );
    cdValue.textContent = `T-${HUD_HEIST_COUNTDOWN_FULL_S.toFixed(1)}s`;
    countdown.appendChild(cdValue);
    const cdTrack = this.make(
      'div',
      'lunar-hud-heist-countdown-bar',
      'hud-bar heist-countdown-bar',
      'heist-countdown-track',
    );
    const cdFill = this.make('div', 'lunar-hud-heist-countdown-fill', 'hud-bar-fill', 'heist-countdown-fill');
    cdFill.style.width = '100%';
    cdTrack.appendChild(cdFill);
    countdown.appendChild(cdTrack);
    const cdLabel = this.make('span', undefined, 'heist-countdown-caption');
    cdLabel.textContent = 'DEPOT BREACH // BAIL OUT NOW';
    countdown.appendChild(cdLabel);
    panel.appendChild(countdown);

    // -- 3. Mag-Lock decryption circular dial ----------------------------------------
    const dial = this.make('div', 'lunar-hud-heist-dial', 'heist-decrypt-dial is-hidden', 'heist-dial');
    const rings = this.make('div', undefined, 'heist-dial-rings');
    for (let i = 1; i <= 3; i++) {
      rings.appendChild(
        this.make('span', `lunar-hud-heist-ring-${i}`, 'heist-dial-ring', `heist-ring-${i}`),
      );
    }
    dial.appendChild(rings);
    const dialValue = this.make('div', 'hud-heist-dial-value', 'heist-dial-value', 'heist-dial-value');
    dialValue.textContent = '0%';
    dial.appendChild(dialValue);
    const dialCaption = this.make('span', undefined, 'heist-dial-caption');
    dialCaption.textContent = 'MAG-LOCK DECRYPTION';
    dial.appendChild(dialCaption);
    panel.appendChild(dial);

    // -- 4. contraband inventory pill --------------------------------------------------
    const loot = this.make('div', 'lunar-hud-heist-loot', 'heist-loot-pill is-hidden', 'heist-loot');
    loot.setAttribute('data-loot-count', '0');
    const slots = this.make('div', undefined, 'heist-loot-slots');
    for (let i = 0; i < HUD_HEIST_LOOT_SLOTS; i++) {
      slots.appendChild(
        this.make('span', `lunar-hud-heist-loot-slot-${i}`, 'heist-loot-slot', `heist-loot-slot-${i}`),
      );
    }
    loot.appendChild(slots);
    const lootCount = this.make('span', 'hud-heist-loot-count', 'heist-loot-count', 'heist-loot-count');
    lootCount.textContent = '×0';
    loot.appendChild(lootCount);
    const lootCaption = this.make('span', undefined, 'heist-loot-caption');
    lootCaption.textContent = 'CONTRABAND SECURED';
    loot.appendChild(lootCaption);
    panel.appendChild(loot);

    // -- 5. Spec 36 Phase 2: predictive throw aim / target lead reticle ---------
    const cargo = this.make('div', 'lunar-hud-heist-cargo', 'heist-cargo-pill is-hidden', 'heist-cargo');
    cargo.setAttribute('data-will-catch', 'false');
    cargo.setAttribute('data-gap-s', '');
    cargo.setAttribute('data-miss-m', '');
    cargo.setAttribute('data-azimuth', '');
    const cargoLabel = this.make('span', 'hud-heist-cargo-label', 'heist-cargo-label', 'heist-cargo-label');
    cargoLabel.textContent = 'CARGO';
    cargo.appendChild(cargoLabel);
    const cargoValue = this.make('span', 'hud-heist-cargo-value', 'heist-cargo-value', 'heist-cargo-value');
    cargoValue.textContent = 'GAP --.-s // MISS --.-m';
    cargo.appendChild(cargoValue);
    const cargoStatus = this.make('span', 'hud-heist-cargo-status', 'heist-cargo-status', 'heist-cargo-status');
    cargoStatus.textContent = 'SOLVING VACUUM SOLUTION';
    cargo.appendChild(cargoStatus);
    const cargoCaught = this.make('span', 'hud-heist-cargo-caught', 'heist-cargo-caught', 'heist-cargo-caught');
    cargoCaught.textContent = '×0';
    cargo.appendChild(cargoCaught);
    panel.appendChild(cargo);
  }

  /**
   * Paint the heist overlay from a director telemetry frame (Spec 26 §3.5.1).
   * `null` or phase `INACTIVE` retracts the whole overlay; otherwise each
   * widget lights per the phase machine — radar during the intercept /
   * boarding window, countdown once the alarm has armed the depot clock,
   * dial during ON_BOARD_CRACKING, pill while secured cargo rides with the
   * player. Non-finite telemetry fields degrade to zeros, never NaN text.
   */
  updateHeistTelemetry(telemetry: HeistTelemetry | null): void {
    if (this.disposed) return;
    this.lastHeistTelemetry = telemetry;

    const panel = this.els.get('heist-panel');
    if (panel === undefined) return;
    if (telemetry === null || telemetry.phase === 'INACTIVE') {
      panel.setAttribute('data-phase', 'INACTIVE');
      this.setClass('heist-panel', 'is-hidden', true);
      return;
    }

    const finite = (v: number | undefined): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : 0;
    const phase = telemetry.phase;
    panel.setAttribute('data-phase', phase);
    this.setClass('heist-panel', 'is-hidden', false);

    // -- 1. intercept radar: Δv (m/s + km/h), lateral bar, boarding reticle ----
    const radarActive = phase === 'INTERCEPTING' || phase === 'BOARDING_WINDOW';
    this.setClass('heist-radar', 'is-hidden', !radarActive);
    if (radarActive) {
      const dv = Math.max(0, finite(telemetry.relativeSpeedMps));
      this.setText('heist-dv-value', `Δv: ${num(dv, 1)} m/s (${num(dv * 3.6, 1)} km/h)`);
      const lat = Math.max(0, finite(telemetry.lateralDistanceM));
      this.setText('heist-lat-value', `LAT: ${num(lat, 1)} m`);
      const latFill = this.els.get('heist-lat-fill');
      if (latFill !== undefined) {
        latFill.style.width = pct((lat / HUD_HEIST_LAT_FULL_M) * 100);
        latFill.setAttribute('data-lat-m', lat.toFixed(2));
      }
      const locked = telemetry.canBoard === true;
      this.setClass('heist-reticle', 'is-locked', locked);
      this.setText(
        'heist-lock-status',
        locked ? 'VELOCITY MATCHED // READY TO BOARD' : 'SCANNING — NO VELOCITY LOCK',
      );
    }

    // -- 2. depot breach countdown ----------------------------------------------
    const cdS = clamp(finite(telemetry.countdownRemainingS), 0, HUD_HEIST_COUNTDOWN_FULL_S);
    const cdActive = cdS > 0 || phase === 'DEPOT_COUNTDOWN' || phase === 'LOOT_SECURED';
    this.setClass('heist-countdown', 'is-hidden', !cdActive);
    if (cdActive) {
      this.setText('heist-countdown-value', `T-${cdS.toFixed(1)}s`);
      const cdFill = this.els.get('heist-countdown-fill');
      if (cdFill !== undefined) {
        cdFill.style.width = pct((cdS / HUD_HEIST_COUNTDOWN_FULL_S) * 100);
      }
      this.setClass('heist-countdown', 'is-critical', cdS < HUD_HEIST_CRITICAL_S);
      panel.setAttribute('data-countdown-s', cdS.toFixed(1));
    } else {
      this.setClass('heist-countdown', 'is-critical', false);
    }

    // -- 3. Mag-Lock decryption dial ----------------------------------------------
    const dialActive = phase === 'ON_BOARD_CRACKING';
    this.setClass('heist-dial', 'is-hidden', !dialActive);
    if (dialActive) {
      const p = clamp(finite(telemetry.hackProgressFraction), 0, 1);
      this.setText('heist-dial-value', `${Math.round(p * 100)}%`);
      // Ring i aligns at the i-th third of the 6.0 s bypass (epsilon keeps
      // 1/3-repeating fractions aligned on the frame they land).
      for (let i = 1; i <= 3; i++) {
        this.setClass(`heist-ring-${i}`, 'is-aligned', p >= i / 3 - 1e-9);
      }
      panel.setAttribute('data-hack', p.toFixed(3));
    }

    // -- 4. contraband inventory pill ----------------------------------------------
    const stolen = Math.max(0, Math.round(finite(telemetry.stolenCargoCount)));
    this.setClass('heist-loot', 'is-hidden', stolen <= 0);
    const pill = this.els.get('heist-loot');
    if (pill !== undefined) pill.setAttribute('data-loot-count', String(stolen));
    this.setText('heist-loot-count', `×${stolen}`);
    for (let i = 0; i < HUD_HEIST_LOOT_SLOTS; i++) {
      this.setClass(`heist-loot-slot-${i}`, 'is-secured', i < stolen);
    }

    // -- 5. Spec 36 Phase 2: predictive throw aim / target lead reticle -----------
    // While a canister rides in the hands the pill solves the vacuum
    // trajectory toward the tracking buggy: the moving-frame gap-cross time,
    // the miss distance past the bed centre, and the MAG-LOCK green once the
    // magnetic hopper envelope would take the throw. Everything mirrors into
    // data-* attributes so headless DOMs can assert without CSS.
    const cargoAim = telemetry.cargoAim ?? null;
    const caughtCount = Math.max(0, Math.round(finite(telemetry.cargoCaughtCount)));
    this.setText('heist-cargo-caught', `×${caughtCount}`);
    this.setClass('heist-cargo', 'is-hidden', cargoAim === null);
    if (cargoAim !== null) {
      const willCatch = cargoAim.willCatch === true;
      this.setText('heist-cargo-label', String(cargoAim.label ?? 'CARGO').toUpperCase());
      this.setText(
        'heist-cargo-value',
        `GAP ${num(cargoAim.gapCrossTimeS, 2)}s // MISS ${num(cargoAim.missDistanceM, 1)}m`,
      );
      this.setText(
        'heist-cargo-status',
        willCatch ? 'MAG-LOCK LOCKED // THROW NOW' : 'ADJUST BEARING — NO HOPPER LOCK',
      );
      this.setClass('heist-cargo', 'is-locked', willCatch);
      const cargoEl = this.els.get('heist-cargo');
      if (cargoEl !== undefined) {
        cargoEl.setAttribute('data-will-catch', willCatch ? 'true' : 'false');
        cargoEl.setAttribute('data-gap-s', num(cargoAim.gapCrossTimeS, 3));
        cargoEl.setAttribute('data-miss-m', num(cargoAim.missDistanceM, 3));
        cargoEl.setAttribute('data-azimuth', num(cargoAim.aimAzimuthDeg, 2));
      }
    } else {
      this.setClass('heist-cargo', 'is-locked', false);
    }
  }

  /** Last heist telemetry painted (null when retracted) — harness readback. */
  getHeistTelemetry(): HeistTelemetry | null {
    return this.lastHeistTelemetry;
  }

  // -- Spec 29 Phase 5: climbing altimeter & comms landmark banner --------------

  /**
   * Paint (or retract) the climbing telemetry strip (`#lunar-hud-climb`).
   * The altimeter reads `ALT +42.5m [DECK 48m]`; the vertical-speed channel
   * shows `+2.2 m/s` / `-1.5 m/s`, collapsing to `HOLD` on the mechanical
   * rung brake (|rate| ≤ {@link HUD_CLIMB_HOLD_EPS}); the latch chip marks
   * `LATCHED` while the magnetic boots own the frame. `null` hides the
   * whole strip behind `is-hidden`. Every value mirrors into `data-*`
   * attributes so headless DOMs can assert without CSS. Idempotent per
   * frame — safe to call from `ClientApp`'s climbing pump every tick.
   */
  setClimbingTelemetry(telemetry: ClimbingTelemetry | null): void {
    if (this.disposed) return;
    this.lastClimbingTelemetry = telemetry;

    const panel = this.els.get('climb-panel');
    if (panel === undefined) return;

    if (telemetry === null) {
      this.setClass('climb-panel', 'is-hidden', true);
      this.setClass('climb-vs-value', 'is-hold', false);
      this.setClass('climb-latch', 'is-latched', false);
      panel.setAttribute('data-alt', '');
      panel.setAttribute('data-deck', '');
      panel.setAttribute('data-vs', '');
      panel.setAttribute('data-latched', '');
      return;
    }

    const alt = Number.isFinite(telemetry.altitudeM) ? telemetry.altitudeM : 0;
    const deck = Number.isFinite(telemetry.deckElevationM) ? telemetry.deckElevationM : 0;
    const rate = Number.isFinite(telemetry.climbRateMps) ? telemetry.climbRateMps : 0;
    const latched = telemetry.isLatched === true;

    this.setClass('climb-panel', 'is-hidden', false);
    this.setText('climb-alt-value', formatClimbAltitude(alt, deck));
    const hold = Math.abs(rate) <= HUD_CLIMB_HOLD_EPS;
    this.setText('climb-vs-value', formatClimbRate(rate));
    this.setClass('climb-vs-value', 'is-hold', hold);
    this.setText('climb-latch', latched ? 'LATCHED' : 'FREE');
    this.setClass('climb-latch', 'is-latched', latched);
    // Near-summit glow band: within 2 m of the deck line.
    this.setClass('climb-panel', 'is-near-deck', Math.abs(alt - deck) <= 2.0);

    panel.setAttribute('data-alt', alt.toFixed(1));
    panel.setAttribute('data-deck', deck.toFixed(1));
    panel.setAttribute('data-vs', rate.toFixed(1));
    panel.setAttribute('data-latched', latched ? '1' : '0');
  }

  /** Last climbing telemetry painted (null when retracted) — harness readback. */
  getClimbingTelemetry(): ClimbingTelemetry | null {
    return this.lastClimbingTelemetry;
  }

  /**
   * Float the comms landmark banner (`#lunar-hud-landmark`) — Spec 29
   * "FRONTIER RELAY 04" recognition on arrival at the tower or its
   * observation deck. Re-arming a fresh name replaces the visible banner
   * and restarts the auto-dismiss window.
   */
  showLandmarkArrival(name: string): void {
    if (this.disposed) return;
    const banner = this.els.get('landmark-banner');
    if (banner === undefined) return;
    const title = name.trim().length > 0 ? name.trim().toUpperCase() : 'LANDMARK';
    this.setText('landmark-title', title);
    banner.setAttribute('data-landmark', title);
    this.setClass('landmark-banner', 'is-hidden', false);
    if (this.landmarkTimer !== null) clearTimeout(this.landmarkTimer);
    this.landmarkTimer = setTimeout(() => {
      this.landmarkTimer = null;
      if (!this.disposed) this.clearLandmarkArrival();
    }, HUD_LANDMARK_DISMISS_MS);
    const handle = this.landmarkTimer as unknown as { unref?: () => void };
    if (typeof handle.unref === 'function') handle.unref();
  }

  /** Retract the landmark banner (cancels its auto-dismiss timer). */
  clearLandmarkArrival(): void {
    if (this.landmarkTimer !== null) {
      clearTimeout(this.landmarkTimer);
      this.landmarkTimer = null;
    }
    if (this.disposed) return;
    const banner = this.els.get('landmark-banner');
    if (banner === undefined) return;
    this.setText('landmark-title', '');
    banner.setAttribute('data-landmark', '');
    this.setClass('landmark-banner', 'is-hidden', true);
  }

  /** Current landmark banner text ('' when retracted) — harness readback. */
  landmarkText(): string {
    if (this.disposed) return '';
    return this.textOf('landmark-title');
  }

  // -- Spec 39 Phase 5: Colony Base Overview HUD Management Card --------------

  /** Reveal the Base Management Card (`#lunar-hud-base-overview`). */
  showBaseOverview(): void {
    if (this.disposed) return;
    this.baseOverviewOpen = true;
    this.setClass('base-overview-panel', 'is-hidden', false);
    this.els.get('base-overview-panel')?.setAttribute('data-open', '1');
  }

  /** Hide the Base Management Card (`#lunar-hud-base-overview`). */
  hideBaseOverview(): void {
    if (this.disposed) return;
    this.baseOverviewOpen = false;
    this.setClass('base-overview-panel', 'is-hidden', true);
    this.els.get('base-overview-panel')?.setAttribute('data-open', '0');
  }

  /** Toggle the Base Management Card via `[B]` or base terminal; returns new state. */
  toggleBaseOverview(): boolean {
    if (this.disposed) return false;
    if (this.baseOverviewOpen) this.hideBaseOverview();
    else this.showBaseOverview();
    return this.baseOverviewOpen;
  }

  /** Explicitly set the Base Management Card visibility. */
  setBaseOverviewVisible(visible: boolean): void {
    if (visible) this.showBaseOverview();
    else this.hideBaseOverview();
  }

  /** True while the Base Management Card is visible on screen. */
  isBaseOverviewVisible(): boolean {
    return this.baseOverviewOpen && !this.disposed;
  }

  /** Alias for {@link isBaseOverviewVisible} (matches `isTradeDialogOpen`). */
  isBaseOverviewOpen(): boolean {
    return this.isBaseOverviewVisible();
  }

  /**
   * Open the Base Management Card via a physical base terminal interaction
   * (Spec 39 §3 Phase 5). Returns `true` when the card is now open.
   */
  openBaseTerminal(): boolean {
    if (this.disposed) return false;
    this.showBaseOverview();
    return this.baseOverviewOpen;
  }

  /**
   * Route a keyboard event code to the Base Management Card (`[B]` toggles,
   * `[Escape]` dismisses when open). Returns `true` when consumed.
   */
  handleBaseOverviewKey(code: string, phase: 'down' | 'up' = 'down'): boolean {
    if (this.disposed || phase !== 'down') return false;
    if (code === 'KeyB' || code === 'b' || code === 'B') {
      this.toggleBaseOverview();
      return true;
    }
    if (code === 'Escape' && this.baseOverviewOpen) {
      this.hideBaseOverview();
      return true;
    }
    return false;
  }

  /**
   * Paint the Base Management Card (`#lunar-hud-base-overview`, Spec 39 §3 Phase 5):
   *  1. Power Grid status: P_gen (kW), P_load (kW), Net power bus, Battery SOC %,
   *     and time-to-empty estimation (`computeBatteryTimeToEmptyHours`).
   *  2. Water buffer levels (purified water reservoir L + hydroponic vat buffer L)
   *     and daily consumption rate (`L/day`).
   *  3. Hydroponic growth progress bars (primary algae cycle bar + 4 individual
   *     bioreactor column bars + pantry ration count).
   *
   * Passing `null` clears telemetry and retracts the card. Every value mirrors
   * into `data-*` attributes on `#lunar-hud-base-overview` for headless assertions.
   */
  updateBaseOverview(telemetry: HudBaseOverviewTelemetry | null): void {
    if (this.disposed) return;
    this.lastBaseOverviewTelemetry = telemetry;

    const panel = this.els.get('base-overview-panel');
    if (panel === undefined) return;

    if (telemetry === null) {
      this.hideBaseOverview();
      panel.setAttribute('data-p-gen', '');
      panel.setAttribute('data-p-load', '');
      panel.setAttribute('data-net-kw', '');
      panel.setAttribute('data-battery-pct', '');
      panel.setAttribute('data-tte-hours', '');
      panel.setAttribute('data-blackout', '0');
      panel.setAttribute('data-water-reservoir-l', '');
      panel.setAttribute('data-water-buffer-l', '');
      panel.setAttribute('data-water-daily-l', '');
      panel.setAttribute('data-hydro-growth-pct', '');
      panel.setAttribute('data-food-packs', '');
      return;
    }

    const fin = (v: number | undefined | null, fallback = 0): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : fallback;

    // -- 1. Power Grid Status (P_gen, P_load, Battery % + Time-to-Empty) ------
    const pGen = Math.max(0, fin(telemetry.pGenKw, 0));
    const pLoad = Math.max(0, fin(telemetry.pLoadKw, 0));
    const netKw = pGen - pLoad;
    const batteryPct = clamp(fin(telemetry.batteryPercent, 0), 0, 100);
    const capacityKwh = Math.max(
      0,
      fin(telemetry.capacityKwh, HUD_BASE_DEFAULT_BATTERY_CAPACITY_KWH),
    );
    const storedEnergyKwh =
      telemetry.storedEnergyKwh !== undefined && Number.isFinite(telemetry.storedEnergyKwh)
        ? Math.max(0, telemetry.storedEnergyKwh)
        : (batteryPct / 100) * capacityKwh;

    const tteHours =
      telemetry.timeToEmptyHours !== undefined
        ? telemetry.timeToEmptyHours
        : computeBatteryTimeToEmptyHours(pGen, pLoad, storedEnergyKwh);

    const isBlackout =
      telemetry.isBlackout === true || (batteryPct <= 0.001 && pLoad > pGen + 1e-6);

    this.setText('base-p-gen-value', `${num(pGen, 1)} kW`);
    this.setText('base-p-load-value', `${num(pLoad, 1)} kW`);
    const netSign = netKw >= 0 ? '+' : '−';
    this.setText('base-net-power-value', `${netSign}${num(Math.abs(netKw), 1)} kW`);
    this.setText('base-battery-value', pct(batteryPct));
    this.setBar('base-battery-bar', batteryPct, severityBar(batteryPct));

    const tteText = isBlackout ? '0.0h (BLACKOUT)' : formatTimeToEmpty(tteHours, netKw);
    this.setText('base-tte-value', tteText);

    const gridStatusText = isBlackout
      ? 'EMERGENCY BLACKOUT'
      : netKw > 1e-3
        ? 'GRID CHARGING'
        : netKw < -1e-3
          ? 'BATTERY DISCHARGING'
          : 'GRID BALANCED';
    this.setText('base-grid-status', gridStatusText);
    this.setClass('base-grid-status', 'is-blackout', isBlackout);
    this.setClass('base-grid-status', 'is-critical', isBlackout);
    this.setClass('base-overview-panel', 'is-blackout', isBlackout);

    // -- 2. Water Buffer Levels & Daily Consumption Rates ---------------------
    const resCapL = Math.max(
      1,
      fin(telemetry.waterReservoirCapacityL, HUD_BASE_DEFAULT_WATER_CAPACITY_L),
    );
    const resL = clamp(fin(telemetry.waterReservoirL, 0), 0, resCapL);
    const resPct = (resL / resCapL) * 100;
    this.setText('base-water-reservoir-value', `${num(resL, 1)} / ${num(resCapL, 0)} L`);
    this.setBar('base-water-reservoir-bar', resPct, severityBar(resPct));

    const bufCapL = Math.max(
      1,
      fin(telemetry.waterBufferCapacityL, HUD_BASE_DEFAULT_BUFFER_CAPACITY_L),
    );
    const bufL =
      telemetry.waterBufferL !== undefined && Number.isFinite(telemetry.waterBufferL)
        ? clamp(telemetry.waterBufferL, 0, bufCapL)
        : clamp(resL, 0, bufCapL);
    const bufPct = (bufL / bufCapL) * 100;
    this.setText('base-water-buffer-value', `${num(bufL, 1)} / ${num(bufCapL, 0)} L`);
    this.setBar('base-water-buffer-bar', bufPct, severityBar(bufPct));

    const activeCols = clamp(
      Math.round(fin(telemetry.activeColumnCount, HUD_BASE_HYDROPONIC_COLUMNS)),
      0,
      HUD_BASE_HYDROPONIC_COLUMNS,
    );
    const dailyWaterL =
      telemetry.dailyWaterConsumptionL !== undefined &&
      Number.isFinite(telemetry.dailyWaterConsumptionL)
        ? Math.max(0, telemetry.dailyWaterConsumptionL)
        : computeDailyWaterConsumptionL(activeCols);
    this.setText('base-water-consumption-value', `${num(dailyWaterL, 1)} L/day`);

    // -- 3. Hydroponic Growth Progress Bars & Pantry Rations ------------------
    const growthPct = clamp(fin(telemetry.hydroponicGrowthPercent, 0), 0, 100);
    this.setText('base-hydro-growth-value', pct(growthPct));
    this.setBar(
      'base-hydro-growth-bar',
      growthPct,
      growthPct >= 100 ? 'is-full' : '',
    );

    const colPercents = telemetry.columnGrowthPercents;
    for (let i = 0; i < HUD_BASE_HYDROPONIC_COLUMNS; i++) {
      const colRaw =
        colPercents !== undefined && i < colPercents.length
          ? colPercents[i]
          : i < activeCols
            ? growthPct
            : 0;
      const colPct = clamp(fin(colRaw, 0), 0, 100);
      this.setText(`base-hydro-col-${i}-value`, pct(colPct));
      this.setBar(
        `base-hydro-col-${i}-bar`,
        colPct,
        colPct >= 100 ? 'is-full' : '',
      );
      const colFill = this.els.get(`base-hydro-col-${i}-bar-fill`);
      colFill?.setAttribute('data-growth-pct', colPct.toFixed(1));
    }

    const foodPacks = Math.max(0, Math.round(fin(telemetry.foodPackCount, 0)));
    const pantryCap = Math.max(1, Math.round(fin(telemetry.pantryCapacity, 64)));
    this.setText('base-food-packs-value', `${num(foodPacks, 0)} / ${num(pantryCap, 0)} packs`);

    const phase = String(telemetry.hydroponicsPhase ?? (isBlackout ? 'unpowered' : 'growing'));
    const statusLabel =
      phase === 'starved_water'
        ? 'STARVED (NO WATER)'
        : phase === 'unpowered'
          ? 'UNPOWERED (BLACKOUT)'
          : phase === 'pantry_full'
            ? 'PANTRY FULL'
            : phase === 'idle'
              ? 'BIOREACTORS IDLE'
              : 'CULTIVATING SPIRULINA';
    this.setText('base-hydro-status', statusLabel);

    // -- Mirror authoritative telemetry into data-* attributes ----------------
    panel.setAttribute('data-p-gen', pGen.toFixed(1));
    panel.setAttribute('data-p-load', pLoad.toFixed(1));
    panel.setAttribute('data-net-kw', netKw.toFixed(1));
    panel.setAttribute('data-battery-pct', Math.round(batteryPct).toString());
    panel.setAttribute(
      'data-tte-hours',
      isBlackout
        ? '0.0'
        : tteHours !== null && tteHours !== undefined && Number.isFinite(tteHours)
          ? tteHours.toFixed(1)
          : 'INF',
    );
    panel.setAttribute('data-blackout', isBlackout ? '1' : '0');
    panel.setAttribute('data-water-reservoir-l', resL.toFixed(1));
    panel.setAttribute('data-water-buffer-l', bufL.toFixed(1));
    panel.setAttribute('data-water-daily-l', dailyWaterL.toFixed(1));
    panel.setAttribute('data-hydro-growth-pct', Math.round(growthPct).toString());
    panel.setAttribute('data-food-packs', String(foodPacks));
  }

  /** Alias for {@link updateBaseOverview}. */
  updateBaseOverviewTelemetry(telemetry: HudBaseOverviewTelemetry | null): void {
    this.updateBaseOverview(telemetry);
  }

  /** Last Base Overview telemetry snapshot handed to {@link updateBaseOverview}. */
  getBaseOverviewTelemetry(): HudBaseOverviewTelemetry | null {
    return this.lastBaseOverviewTelemetry;
  }

  // -- Spec 27 §3.5.1: Gauss Needle gunner fire-control overlay ------------------

  /**
   * Mass Accelerator Fire Control Suite (`#lunar-hud-gunner`, Spec 27 §3.5.1).
   * Five widgets, painted every export frame from the fire-control frame:
   *
   *   1. Ballistic Crosshair — dual-ring vector sight with 0.1° barrel
   *      azimuth/elevation readouts (`AZ 214.0° / EL 62.5°`).
   *   2. Dynamic Lead Reticle ("Ghost Target") — pulsating diamond at the
   *      firing solution; inside ±{@link HUD_GUNNER_LOCK_TOL_DEG} on BOTH
   *      axes the diamond snaps to a solid green (`#00e676`) `.is-locked`.
   *   3. Orbital Sky-Track Radar — hemispherical compass with a pip per
   *      scene-resident vessel (approaching ◀ / overhead ▲ / departing ▶).
   *   4. Capacitor Charge Bar — vertical segmented gauge over the canonical
   *      180..420 m/s bank range with the green optimal-velocity bracket.
   *   5. USP Heat Banner — amber while contraband rides the breech, crimson
   *      blink under {@link HUD_EXPORT_USP_CRITICAL_S} to the intercept.
   *
   * `null` (or an inactive frame) retracts the whole suite. Every value
   * mirrors into `data-*` attributes so headless DOMs assert without CSS.
   */
  renderExportGunnerOverlay(telemetry: HudExportGunnerTelemetry | null): void {
    if (this.disposed) return;
    this.lastExportGunnerTelemetry = telemetry;

    const panel = this.els.get('gunner-panel');
    if (panel === undefined) return;
    if (telemetry === null) {
      this.hideGunnerWidgets();
      return;
    }

    const fin = (v: number | null | undefined): number =>
      typeof v === 'number' && Number.isFinite(v) ? v : 0;
    const phase = String(telemetry.phase ?? 'INACTIVE');
    panel.setAttribute('data-phase', phase);
    this.setClass('gunner-panel', 'is-hidden', false);

    // -- 1. ballistic crosshair (0.1° readouts, Spec §3.5.1 item 1) ---------
    const az = wrap360(fin(telemetry.azimuthDeg));
    const el = clamp(fin(telemetry.elevationDeg), -90, 90);
    this.setText('gunner-az-value', `AZ ${az.toFixed(1)}°`);
    this.setText('gunner-el-value', `EL ${el.toFixed(1)}°`);
    panel.setAttribute('data-az', az.toFixed(1));
    panel.setAttribute('data-el', el.toFixed(1));
    const crosshair = this.els.get('gunner-crosshair');
    if (crosshair !== undefined) {
      // The reticle slides with the barrel: azimuth across the tape, elevation
      // up the sight column (both normalized to the visible window).
      crosshair.style['left'] = `${((az / 360) * 100).toFixed(2)}%`;
      crosshair.style['top'] = `${(((90 - el) / 90) * 50).toFixed(2)}%`;
    }

    // -- 2. dynamic lead reticle ("Ghost Target", ±1.5° lock snap) ----------
    const leadAz = telemetry.leadAzimuthDeg;
    const leadEl = telemetry.leadElevationDeg;
    const hasLead =
      telemetry.solutionAvailable === true &&
      typeof leadAz === 'number' &&
      Number.isFinite(leadAz) &&
      typeof leadEl === 'number' &&
      Number.isFinite(leadEl);
    this.setClass('gunner-lead', 'is-hidden', !hasLead);
    // Inclusive ±1.5° band on BOTH axes (epsilon keeps exact-boundary frames
    // locked — TrainHeistDirector inclusive-band rule).
    const locked =
      hasLead &&
      Math.abs(angleDelta(leadAz as number, az)) <= HUD_GUNNER_LOCK_TOL_DEG + 1e-9 &&
      Math.abs((leadEl as number) - el) <= HUD_GUNNER_LOCK_TOL_DEG + 1e-9;
    this.setClass('gunner-lead', 'is-locked', locked);
    if (hasLead) {
      this.setText(
        'gunner-lead-value',
        `LEAD ${(leadAz as number).toFixed(1)}° / ${(leadEl as number).toFixed(1)}°`,
      );
      panel.setAttribute('data-lead-az', (leadAz as number).toFixed(1));
      panel.setAttribute('data-lead-el', (leadEl as number).toFixed(1));
      panel.setAttribute(
        'data-lock-az-delta',
        angleDelta(leadAz as number, az).toFixed(2),
      );
      panel.setAttribute('data-lock-el-delta', ((leadEl as number) - el).toFixed(2));
    } else {
      panel.setAttribute('data-lead-az', '');
      panel.setAttribute('data-lead-el', '');
    }
    panel.setAttribute('data-lock', locked ? '1' : '0');
    this.setText(
      'gunner-lock-status',
      locked
        ? 'LEAD LOCK // ON TARGET'
        : hasLead
          ? 'SLEW TO LEAD PIP'
          : 'NO FIRING SOLUTION',
    );

    // Target strip (name · class · range · time-to-target).
    const targetName = String(telemetry.targetName ?? '').trim();
    if (targetName.length > 0) {
      const parts = [targetName.toUpperCase()];
      if (typeof telemetry.targetClass === 'string' && telemetry.targetClass.length > 0) {
        parts.push(telemetry.targetClass.replace(/_/g, ' '));
      }
      if (typeof telemetry.targetRangeM === 'number' && Number.isFinite(telemetry.targetRangeM)) {
        parts.push(`${num(telemetry.targetRangeM, 0)} m`);
      }
      if (typeof telemetry.timeToTargetS === 'number' && Number.isFinite(telemetry.timeToTargetS)) {
        parts.push(`T+${telemetry.timeToTargetS.toFixed(1)}s`);
      }
      this.setText('gunner-target-value', parts.join(' · '));
    } else {
      this.setText('gunner-target-value', 'SKY EMPTY — NO ACTIVE FREIGHTER');
    }

    // -- 3. orbital sky-track radar ------------------------------------------
    const contacts = Array.isArray(telemetry.contacts) ? telemetry.contacts : [];
    for (let i = 0; i < this.gunnerRadarPips.length; i++) {
      const pip = this.gunnerRadarPips[i];
      const contact = contacts[i];
      if (contact === undefined || contact === null) {
        this.setClassEl(pip, 'is-hidden', true);
        continue;
      }
      const cAz = wrap360(fin(contact.azimuthDeg));
      const cEl = clamp(fin(contact.elevationDeg), 0, 90);
      // Hemisphere projection: azimuth around the rim, elevation inward
      // (horizon at the rim, zenith dead centre).
      const radiusPct = ((90 - cEl) / 90) * 50;
      const rad = cAz * (Math.PI / 180);
      pip.style['left'] = `${(50 + radiusPct * Math.sin(rad)).toFixed(2)}%`;
      pip.style['top'] = `${(50 - radiusPct * Math.cos(rad)).toFixed(2)}%`;
      const glyph = contact.phase === 'approaching' ? '◀' : contact.phase === 'departing' ? '▶' : '▲';
      const label = String(contact.label ?? contact.id ?? 'CONTACT').toUpperCase();
      const range = typeof contact.rangeM === 'number' && Number.isFinite(contact.rangeM)
        ? ` · ${num(contact.rangeM, 0)} m`
        : '';
      pip.textContent = `${glyph} ${label}${range}`;
      pip.setAttribute('data-contact-id', String(contact.id ?? ''));
      pip.setAttribute('data-contact-class', String(contact.transportClass ?? ''));
      pip.setAttribute('data-contact-phase', String(contact.phase ?? 'overhead'));
      pip.setAttribute('data-contact-az', cAz.toFixed(1));
      pip.setAttribute('data-contact-el', cEl.toFixed(1));
      this.setClassEl(pip, `contact-${String(contact.transportClass ?? 'unknown').toLowerCase()}`, true);
      this.setClassEl(pip, 'is-hidden', false);
    }
    this.setText(
      'gunner-radar-readout',
      contacts.length === 0
        ? 'SKY-TRACK: clear'
        : `SKY-TRACK: ${contacts.length} contact${contacts.length === 1 ? '' : 's'}`,
    );

    // -- 4. capacitor charge bar (vertical, 180..420 m/s + bracket) ----------
    const v = clamp(fin(telemetry.muzzleVelocityMps), HUD_CAP_MIN_MPS, HUD_CAP_MAX_MPS);
    const span = HUD_CAP_MAX_MPS - HUD_CAP_MIN_MPS;
    const fillPct = ((v - HUD_CAP_MIN_MPS) / span) * 100;
    const fill = this.els.get('gunner-cap-fill');
    if (fill !== undefined) {
      fill.style['height'] = `${fillPct.toFixed(1)}%`;
      fill.setAttribute('data-mps', v.toFixed(2));
    }
    this.setText('gunner-velocity-value', `${num(v, 1)} m/s`);
    this.setText('gunner-charge-value', pct(clamp(fin(telemetry.capacitorChargeRatio), 0, 1) * 100));
    panel.setAttribute('data-velocity-mps', v.toFixed(2));
    panel.setAttribute('data-charge-ratio', clamp(fin(telemetry.capacitorChargeRatio), 0, 1).toFixed(3));

    const optMin = clamp(fin(telemetry.optimalMinMps), 0, HUD_CAP_MAX_MPS);
    const optMax = clamp(fin(telemetry.optimalMaxMps), 0, HUD_CAP_MAX_MPS);
    const bracketActive = optMax > optMin && optMax > HUD_CAP_MIN_MPS;
    this.setClass('gunner-cap-bracket', 'is-hidden', !bracketActive);
    if (bracketActive) {
      const bLo = Math.max(optMin, HUD_CAP_MIN_MPS);
      const bracket = this.els.get('gunner-cap-bracket');
      if (bracket !== undefined) {
        // Vertical gauge: 420 m/s at the top, 180 at the bottom.
        const topPct = ((HUD_CAP_MAX_MPS - Math.min(optMax, HUD_CAP_MAX_MPS)) / span) * 100;
        const heightPct = ((Math.min(optMax, HUD_CAP_MAX_MPS) - bLo) / span) * 100;
        bracket.style['top'] = `${topPct.toFixed(1)}%`;
        bracket.style['height'] = `${Math.max(0, heightPct).toFixed(1)}%`;
        bracket.setAttribute('data-optimal-min', bLo.toFixed(0));
        bracket.setAttribute('data-optimal-max', Math.min(optMax, HUD_CAP_MAX_MPS).toFixed(0));
      }
    }
    this.setClass(
      'gunner-cap-fill',
      'is-optimal',
      bracketActive && v >= optMin - 1e-9 && v <= optMax + 1e-9,
    );

    // -- 5. USP heat / detection banner --------------------------------------
    const countdown = clamp(fin(telemetry.uspCountdownRemainingS), 0, HUD_EXPORT_USP_FULL_S);
    const bannerVisible = telemetry.uspAlertActive === true || telemetry.contraband === true;
    this.setClass('gunner-usp', 'is-hidden', !bannerVisible);
    if (bannerVisible) {
      const critical = telemetry.uspAlertActive === true && countdown < HUD_EXPORT_USP_CRITICAL_S;
      this.setClass('gunner-usp', 'is-critical', critical);
      this.setClass('gunner-usp', 'is-hot', !critical);
      this.setText(
        'gunner-usp-value',
        telemetry.uspAlertActive === true
          ? `USP INTERCEPT T-${countdown.toFixed(1)}s`
          : 'CARGO HOT — SIPHON ARMED ON CHARGE',
      );
      panel.setAttribute('data-usp-countdown-s', countdown.toFixed(1));
    } else {
      this.setClass('gunner-usp', 'is-critical', false);
      this.setClass('gunner-usp', 'is-hot', false);
      panel.setAttribute('data-usp-countdown-s', '');
    }

    // In-flight chip (canister downrange).
    this.setChip('gunner-inflight-chip', telemetry.canisterInFlight === true);
  }

  /** Retract the whole fire-control suite (session closed / console left). */
  hideExportGunnerOverlay(): void {
    if (this.disposed) return;
    this.lastExportGunnerTelemetry = null;
    this.hideGunnerWidgets();
  }

  /** Private retraction shared by `render(null)` and the public hide. */
  private hideGunnerWidgets(): void {
    this.setClass('gunner-panel', 'is-hidden', true);
    this.setClass('gunner-lead', 'is-hidden', true);
    this.setClass('gunner-lead', 'is-locked', false);
    this.setClass('gunner-usp', 'is-hidden', true);
    this.setClass('gunner-usp', 'is-critical', false);
    this.setClass('gunner-usp', 'is-hot', false);
    this.setClass('gunner-cap-bracket', 'is-hidden', true);
    this.setClass('gunner-cap-fill', 'is-optimal', false);
    for (const pip of this.gunnerRadarPips) this.setClassEl(pip, 'is-hidden', true);
  }

  /** Last gunner frame painted (null when retracted) — harness readback. */
  getExportGunnerTelemetry(): HudExportGunnerTelemetry | null {
    return this.lastExportGunnerTelemetry;
  }

  /**
   * Fire Control Suite chrome (Spec 27 §3.5.1): the crosshair column, the
   * lead-diamond widget, the hemispherical sky-track radar, the vertical
   * capacitor gauge (bracket + segmented fill), and the USP banner. Hidden
   * until `renderExportGunnerOverlay()` paints a live frame.
   */
  private buildGunnerOverlay(): void {
    const panel = this.make(
      'section',
      HUD_GUNNER_ID,
      'hud-panel gunner-overlay is-hidden',
      'gunner-panel',
    );
    this.root.appendChild(panel);
    panel.setAttribute('data-phase', 'INACTIVE');
    panel.setAttribute('data-lock', '0');

    // -- USP heat banner (top of the suite so it never hides behind chrome) --
    const usp = this.make('div', 'lunar-hud-gunner-usp', 'gunner-usp-banner is-hidden', 'gunner-usp');
    const uspValue = this.make(
      'span',
      'hud-gunner-usp-value',
      'gunner-usp-value',
      'gunner-usp-value',
    );
    uspValue.textContent = '';
    usp.appendChild(uspValue);
    const uspCaption = this.make('span', undefined, 'gunner-usp-caption');
    uspCaption.textContent = 'UNITED SPACE POLICE // RADAR SIPHON DETECTED';
    usp.appendChild(uspCaption);
    panel.appendChild(usp);

    panel.appendChild(this.heading('GAUSS NEEDLE FIRE CONTROL'));

    // Target strip.
    panel.appendChild(this.labeledField('gunner-target', 'TARGET', 'SKY EMPTY — NO ACTIVE FREIGHTER'));

    // -- ballistic crosshair + lead diamond ----------------------------------
    const sight = this.make('div', 'lunar-hud-gunner-sight', 'gunner-sight', 'gunner-sight');
    const crosshair = this.make('div', 'lunar-hud-gunner-crosshair', 'gunner-crosshair', 'gunner-crosshair');
    crosshair.appendChild(this.make('span', undefined, 'gunner-crosshair-ring-outer'));
    crosshair.appendChild(this.make('span', undefined, 'gunner-crosshair-ring-inner'));
    crosshair.appendChild(this.make('span', undefined, 'gunner-crosshair-cross'));
    sight.appendChild(crosshair);
    const lead = this.make('div', 'lunar-hud-gunner-lead', 'gunner-lead is-hidden', 'gunner-lead');
    lead.appendChild(this.make('span', undefined, 'gunner-lead-diamond'));
    sight.appendChild(lead);
    panel.appendChild(sight);

    const readoutRow = this.make('div', 'lunar-hud-gunner-readout', 'gunner-readout-row', 'gunner-readout-row');
    const azValue = this.make('span', 'hud-gunner-az-value', 'gunner-angle-value', 'gunner-az-value');
    azValue.textContent = 'AZ 0.0°';
    const elValue = this.make('span', 'hud-gunner-el-value', 'gunner-angle-value', 'gunner-el-value');
    elValue.textContent = 'EL 0.0°';
    readoutRow.appendChild(azValue);
    readoutRow.appendChild(elValue);
    panel.appendChild(readoutRow);

    const leadValue = this.make('div', 'hud-gunner-lead-value', 'gunner-lead-value', 'gunner-lead-value');
    leadValue.textContent = '';
    panel.appendChild(leadValue);
    const lockStatus = this.make('div', 'hud-gunner-lock-status', 'gunner-lock-status', 'gunner-lock-status');
    lockStatus.textContent = 'NO FIRING SOLUTION';
    panel.appendChild(lockStatus);

    // -- orbital sky-track radar ----------------------------------------------
    const radar = this.make('div', 'lunar-hud-gunner-radar', 'gunner-radar-dome', 'gunner-radar');
    radar.appendChild(this.make('div', undefined, 'gunner-radar-ring gunner-radar-ring-outer'));
    radar.appendChild(this.make('div', undefined, 'gunner-radar-ring gunner-radar-ring-mid'));
    radar.appendChild(this.make('div', undefined, 'gunner-radar-ring gunner-radar-ring-inner'));
    radar.appendChild(this.make('div', undefined, 'gunner-radar-cross-h'));
    radar.appendChild(this.make('div', undefined, 'gunner-radar-cross-v'));
    this.gunnerRadarPips = [];
    for (let i = 0; i < HUD_GUNNER_RADAR_SLOTS; i++) {
      const pip = this.make(
        'span',
        `lunar-hud-gunner-pip-${i}`,
        'gunner-radar-pip is-hidden',
        `gunner-radar-pip-${i}`,
      );
      pip.textContent = '';
      radar.appendChild(pip);
      this.gunnerRadarPips.push(pip);
    }
    panel.appendChild(radar);
    const radarReadout = this.make('div', 'hud-gunner-radar-readout', 'gunner-radar-readout', 'gunner-radar-readout');
    radarReadout.textContent = 'SKY-TRACK: clear';
    panel.appendChild(radarReadout);

    // -- capacitor charge gauge (vertical) ------------------------------------
    const capWrap = this.make('div', 'lunar-hud-gunner-capacitor', 'gunner-capacitor', 'gunner-capacitor');
    const capTrack = this.make('div', 'lunar-hud-gunner-cap-track', 'gunner-cap-track', 'gunner-cap-track');
    const bracket = this.make('div', 'lunar-hud-gunner-cap-bracket', 'gunner-cap-bracket is-hidden', 'gunner-cap-bracket');
    capTrack.appendChild(bracket);
    const fill = this.make('div', 'lunar-hud-gunner-cap-fill', 'gunner-cap-fill', 'gunner-cap-fill');
    fill.style['height'] = '0%';
    capTrack.appendChild(fill);
    capWrap.appendChild(capTrack);
    const capLabel = this.make('span', undefined, 'gunner-cap-label');
    capLabel.textContent = `${HUD_CAP_MIN_MPS}–${HUD_CAP_MAX_MPS} m/s`;
    capWrap.appendChild(capLabel);
    panel.appendChild(capWrap);

    const capReadoutRow = this.make('div', undefined, 'gunner-readout-row');
    const velocityValue = this.make(
      'span',
      'hud-gunner-velocity-value',
      'gunner-angle-value',
      'gunner-velocity-value',
    );
    velocityValue.textContent = `${num(HUD_CAP_MIN_MPS, 1)} m/s`;
    const chargeValue = this.make(
      'span',
      'hud-gunner-charge-value',
      'gunner-angle-value',
      'gunner-charge-value',
    );
    chargeValue.textContent = '0%';
    capReadoutRow.appendChild(velocityValue);
    capReadoutRow.appendChild(chargeValue);
    panel.appendChild(capReadoutRow);

    // In-flight chip.
    const chips = this.make('div', undefined, 'hud-chips');
    const inflight = this.make('span', 'hud-gunner-inflight-chip', 'hud-chip is-hidden', 'gunner-inflight-chip');
    inflight.textContent = 'CANISTER IN FLIGHT';
    chips.appendChild(inflight);
    panel.appendChild(chips);
  }

  /**
   * Spec 29 Phase 5 — climbing telemetry strip + comms landmark banner.
   *
   * `#lunar-hud-climb`: a compact vertical altimeter floating right of the
   * life-support stack while the player is on/near the radio-tower ladder —
   * altimeter tape (`ALT +42.5m [DECK 48m]`), vertical speed (`+2.2 m/s` /
   * `HOLD`), and a magnetic-boot latch chip. Both widgets hide behind
   * `is-hidden` until telemetry / a landmark arrival paints them.
   */
  private buildClimbOverlay(): void {
    const panel = this.make(
      'section',
      HUD_CLIMB_ID,
      'hud-panel climb-altimeter is-hidden',
      'climb-panel',
    );
    panel.setAttribute('data-alt', '');
    panel.setAttribute('data-deck', '');
    panel.setAttribute('data-vs', '');
    panel.setAttribute('data-latched', '');
    panel.appendChild(this.heading('CLIMB TELEMETRY'));

    const alt = this.make('div', 'hud-climb-alt-value', 'climb-alt-value', 'climb-alt-value');
    alt.textContent = 'ALT +0.0m [DECK 48m]';
    panel.appendChild(alt);

    const vs = this.make('div', 'hud-climb-vs-value', 'climb-vs-value is-hold', 'climb-vs-value');
    vs.textContent = 'HOLD';
    panel.appendChild(vs);

    const latch = this.make('div', 'hud-climb-latch', 'climb-latch', 'climb-latch');
    latch.textContent = 'FREE';
    panel.appendChild(latch);

    this.root.appendChild(panel);

    // -- comms landmark banner (Spec 29 Phase 5 arrival recognition) ------------
    const banner = this.make('div', HUD_LANDMARK_ID, 'lunar-hud-landmark is-hidden', 'landmark-banner');
    banner.setAttribute('data-landmark', '');
    const title = this.make('div', 'hud-landmark-title', 'landmark-title', 'landmark-title');
    title.textContent = '';
    banner.appendChild(title);
    const sub = this.make('div', undefined, 'landmark-sub');
    sub.textContent = 'X-CORP TRANSMISSION RELAY 04';
    banner.appendChild(sub);
    this.root.appendChild(banner);
  }

  /**
   * Spec 39 §3 Phase 5 — Base Overview HUD Management Card
   * (`#lunar-hud-base-overview`), toggled via `[B]`, the status-strip `[BASE]`
   * button, or a base terminal interaction.
   */
  private buildBaseOverviewPanel(): void {
    const panel = this.make(
      'section',
      HUD_BASE_OVERVIEW_ID,
      'hud-panel base-overview-panel is-hidden',
      'base-overview-panel',
    );
    panel.setAttribute('data-open', '0');
    panel.setAttribute('data-p-gen', '0.0');
    panel.setAttribute('data-p-load', '0.0');
    panel.setAttribute('data-net-kw', '0.0');
    panel.setAttribute('data-battery-pct', '100');
    panel.setAttribute('data-tte-hours', 'INF');
    panel.setAttribute('data-blackout', '0');
    panel.setAttribute('data-water-reservoir-l', '0.0');
    panel.setAttribute('data-water-buffer-l', '50.0');
    panel.setAttribute('data-water-daily-l', '48.0');
    panel.setAttribute('data-hydro-growth-pct', '0');
    panel.setAttribute('data-food-packs', '0');

    const headRow = this.make('div', 'lunar-hud-base-head', 'base-overview-head');
    const heading = this.heading('COLONY BASE OVERVIEW [B]');
    headRow.appendChild(heading);
    const closeBtn = this.make(
      'button',
      'lunar-hud-base-close',
      'trade-close base-overview-close',
      'base-close',
    );
    closeBtn.textContent = '✕';
    closeBtn.setAttribute('type', 'button');
    closeBtn.setAttribute('aria-label', 'Close base overview card');
    if (typeof closeBtn.addEventListener === 'function') {
      closeBtn.addEventListener('click', () => this.hideBaseOverview());
    }
    headRow.appendChild(closeBtn);
    panel.appendChild(headRow);

    // -- 1. Power Grid section ------------------------------------------------
    const powerSection = this.make(
      'div',
      'lunar-hud-base-power-section',
      'base-overview-section',
      'base-power-section',
    );
    powerSection.appendChild(this.heading('POWER GRID & MOLTEN-SALT STORAGE'));
    powerSection.appendChild(this.labeledField('base-p-gen', 'P_GEN (SOLAR)', '0.0 kW'));
    powerSection.appendChild(this.labeledField('base-p-load', 'P_LOAD (DEMAND)', '0.0 kW'));
    powerSection.appendChild(this.labeledField('base-net-power', 'NET BUS', '+0.0 kW'));
    powerSection.appendChild(this.labeledField('base-battery', 'BATTERY SOC', '100%'));
    powerSection.appendChild(this.bar('base-battery-bar'));
    powerSection.appendChild(this.labeledField('base-tte', 'TIME TO EMPTY', '∞ (STABLE)'));
    const gridStatus = this.make(
      'div',
      'hud-base-grid-status',
      'hud-chip base-grid-status',
      'base-grid-status',
    );
    gridStatus.textContent = 'GRID BALANCED';
    powerSection.appendChild(gridStatus);
    panel.appendChild(powerSection);

    // -- 2. Water Refining & Buffer section -----------------------------------
    const waterSection = this.make(
      'div',
      'lunar-hud-base-water-section',
      'base-overview-section',
      'base-water-section',
    );
    waterSection.appendChild(this.heading('WATER REFINING & BUFFERS'));
    waterSection.appendChild(
      this.labeledField('base-water-reservoir', 'WATER RESERVOIR', '0.0 / 1,000 L'),
    );
    waterSection.appendChild(this.bar('base-water-reservoir-bar'));
    waterSection.appendChild(
      this.labeledField('base-water-buffer', 'VAT WATER BUFFER', '50.0 / 50 L'),
    );
    waterSection.appendChild(this.bar('base-water-buffer-bar'));
    waterSection.appendChild(
      this.labeledField('base-water-consumption', 'DAILY CONSUMPTION', '48.0 L/day'),
    );
    panel.appendChild(waterSection);

    // -- 3. Hydroponic Bioreactors section ------------------------------------
    const hydroSection = this.make(
      'div',
      'lunar-hud-base-hydro-section',
      'base-overview-section',
      'base-hydro-section',
    );
    hydroSection.appendChild(this.heading('HYDROPONIC ALGAE BIOREACTORS'));
    hydroSection.appendChild(this.labeledField('base-hydro-growth', 'ALGAE CYCLE', '0%'));
    const cycleBar = this.bar('base-hydro-growth-bar');
    const cycleFill = this.els.get('base-hydro-growth-bar-fill');
    if (cycleFill !== undefined) cycleFill.style.width = '0.0%';
    hydroSection.appendChild(cycleBar);

    const colsGrid = this.make(
      'div',
      'lunar-hud-base-hydro-columns',
      'base-hydro-columns',
      'base-hydro-columns',
    );
    for (let i = 0; i < HUD_BASE_HYDROPONIC_COLUMNS; i++) {
      const colWrap = this.make(
        'div',
        `lunar-hud-base-hydro-col-wrap-${i}`,
        'base-hydro-col-row',
      );
      colWrap.appendChild(this.labeledField(`base-hydro-col-${i}`, `VAT COL ${i + 1}`, '0%'));
      const colBar = this.bar(`base-hydro-col-${i}-bar`);
      const colFill = this.els.get(`base-hydro-col-${i}-bar-fill`);
      if (colFill !== undefined) {
        colFill.style.width = '0.0%';
        colFill.setAttribute('data-growth-pct', '0.0');
      }
      colWrap.appendChild(colBar);
      colsGrid.appendChild(colWrap);
    }
    hydroSection.appendChild(colsGrid);

    hydroSection.appendChild(
      this.labeledField('base-food-packs', 'PANTRY RATIONS', '0 / 64 packs'),
    );
    const hydroStatus = this.make(
      'div',
      'hud-base-hydro-status',
      'hud-chip base-hydro-status',
      'base-hydro-status',
    );
    hydroStatus.textContent = 'CULTIVATING SPIRULINA';
    hydroSection.appendChild(hydroStatus);
    panel.appendChild(hydroSection);

    this.root.appendChild(panel);
  }

  /**
   * Floating operational toast (Spec 19 §2.2.2 / ADR-3): top-centre
   * glassmorphic pill, hidden until `showToast()`. Text mirrors into the
   * `data-toast` attribute for headless assertions (fake DOMs have no CSS
   * cadence).
   */
  private buildToast(): void {
    const toast = this.make('div', HUD_TOAST_ID, 'hud-toast is-hidden', 'toast');
    toast.setAttribute('data-toast', '');
    this.root.appendChild(toast);
  }

  /**
   * Spec 30 §2.3.3 — mode-switch toast host. Parented to the mount point as
   * a SIBLING of `#lunar-hud`: cinematic hidden mode zeroes the root's
   * opacity, and a child of the root would fade with it — the "Press U to
   * Restore" hint is exactly the message that must survive suppression.
   * `mount` may be null (headless documents without a body): the element is
   * still built so `setHUDMode()` keeps its mirror, it just never paints.
   */
  private buildModeToast(mount: Elementish | null): void {
    const toast = this.make('div', HUD_MODE_TOAST_ID, 'hud-mode-toast is-hidden', 'mode-toast');
    toast.setAttribute('data-mode-toast', '');
    this.modeToastEl = toast;
    if (mount !== null && typeof mount.appendChild === 'function') {
      mount.appendChild(toast);
    }
  }

  private buildLifeSupport(): void {
    const panel = this.make('section', 'lunar-hud-life', 'hud-panel life-support', 'life-panel');
    this.root.appendChild(panel);
    panel.appendChild(this.heading('LIFE SUPPORT'));

    const alarm = this.make('div', 'lunar-hud-life-state', 'hud-alarm is-hidden', 'life-support-state');
    alarm.textContent = '';
    panel.appendChild(alarm);

    panel.appendChild(this.labeledField('oxygen', 'O₂', '100%'));
    panel.appendChild(this.bar('oxygen-bar'));
    panel.appendChild(this.labeledField('battery', 'SUIT BAT', '100%'));
    panel.appendChild(this.bar('battery-bar'));
    panel.appendChild(this.labeledField('rcs', 'RCS', '100%'));
    // Spec 19 §2.3.4: backpack haul readout — `CARGO: XX / 50 kg` + fill bar,
    // the on-foot mirror of the buggy dash's 500 kg flatbed meter.
    panel.appendChild(this.labeledField('suit-cargo', 'CARGO', '0 / 50 kg'));
    panel.appendChild(this.bar('suit-cargo-bar'));
    panel.appendChild(this.labeledField('suit-speed', 'EVA SPD', '0.0 m/s'));
    panel.appendChild(this.lamp('hud-suit-lamp', 'SUIT LAMP', 'suit-lamp'));
    panel.appendChild(this.labeledField('altitude', 'ALT', '—'));
    panel.appendChild(this.labeledField('contact', 'GND', '—'));

    // Spec 35 §3 Phase 3: aerodynamic-tuck status pill — lit while the fluid
    // low-G leg-tuck envelope holds past mid-fold (W_tuck > 0.5), cleared on
    // release and every grounded frame.
    const suitChips = this.make('div', 'lunar-hud-suit-chips', 'hud-chips');
    const tuckChip = this.make('span', 'hud-chip-tuck', 'hud-chip is-hidden', 'tuck-chip');
    tuckChip.textContent = 'AERODYNAMIC TUCK';
    suitChips.appendChild(tuckChip);
    panel.appendChild(suitChips);
  }

  private buildBuggyPanel(): void {
    const panel = this.make(
      'section',
      'lunar-hud-buggy',
      'hud-panel buggy-dash is-hidden',
      'buggy-panel',
    );
    this.root.appendChild(panel);
    panel.appendChild(this.heading('BUGGY DASH'));

    const speedRow = this.make('div', 'lunar-hud-speed', 'hud-speed-row');
    const ms = this.make('span', 'hud-speed-ms', 'hud-speed-big', 'speed-ms');
    ms.textContent = '0.0 m/s';
    const kmh = this.make('span', 'hud-speed-kmh', 'hud-speed-small', 'speed-kmh');
    kmh.textContent = '0.0 km/h';
    speedRow.appendChild(ms);
    speedRow.appendChild(kmh);
    panel.appendChild(speedRow);

    panel.appendChild(this.labeledField('cargo', 'CARGO', '0 / 500 kg'));
    panel.appendChild(this.bar('cargo-bar'));
    panel.appendChild(this.labeledField('buggy-battery', 'TRAC BAT', '100%'));
    panel.appendChild(this.bar('buggy-battery-bar'));
    panel.appendChild(this.lamp('hud-buggy-lamp', 'BUGGY LAMPS', 'buggy-lamp'));

    const chips = this.make('div', 'lunar-hud-chips', 'hud-chips');
    for (const [chipKey, label] of [
      ['mounted-chip', 'MOUNTED'],
      ['rolled-chip', 'ROLLED'],
      ['airborne-chip', 'AIRBORNE'],
    ] as const) {
      const chip = this.make('span', `hud-${chipKey}`, 'hud-chip is-hidden', chipKey);
      chip.textContent = label;
      chips.appendChild(chip);
    }
    panel.appendChild(chips);
  }

  /**
   * Proving-grounds lap-timing overlay (Spec 17 Phase 4): lap counter, big
   * current-lap clock (MM:SS.mmm), best/last lap, S1/S2 splits with running
   * remainder, sector delta, and the speed-trap / top-speed readouts.
   * Hidden until `setLapPanelVisible(true)` (track mode only).
   */
  private buildLapPanel(): void {
    const panel = this.make(
      'section',
      HUD_LAP_ID,
      'hud-panel lap-timing is-hidden',
      'lap-panel',
    );
    this.root.appendChild(panel);
    panel.appendChild(this.heading('PROVING GROUNDS'));

    panel.appendChild(this.labeledField('lap-count', 'LAP', '—'));

    const clock = this.make('div', 'lunar-hud-lap-current', 'hud-speed-row', 'lap-current-row');
    const big = this.make('span', 'hud-lap-current-value', 'hud-speed-big', 'lap-current-value');
    big.textContent = '00:00.000';
    clock.appendChild(big);
    panel.appendChild(clock);

    panel.appendChild(this.labeledField('lap-best', 'BEST LAP', '—'));
    panel.appendChild(this.labeledField('lap-last', 'LAST LAP', '—'));

    // Sector split row: S1, S2, running S3 remainder.
    const sectors = this.make('div', 'lunar-hud-lap-sectors', 'hud-lap-sectors', 'lap-sectors');
    this.lapSectorEls = [];
    const slotLabels = ['S1', 'S2', 'S3'].slice(0, HUD_LAP_SECTOR_SLOTS);
    for (const label of slotLabels) {
      const cell = this.make('span', `hud-lap-split-${label.toLowerCase()}`, 'hud-lap-split', `lap-split-${label.toLowerCase()}`);
      cell.textContent = '—';
      const wrap = this.make('span', undefined, 'hud-lap-split-cell');
      const cap = this.make('span', undefined, 'hud-lap-split-label');
      cap.textContent = label;
      wrap.appendChild(cap);
      wrap.appendChild(cell);
      sectors.appendChild(wrap);
      this.lapSectorEls.push(cell);
    }
    panel.appendChild(sectors);

    panel.appendChild(this.labeledField('lap-delta', 'SECTOR Δ', '—'));
    panel.appendChild(this.labeledField('speed-trap', 'SPEED TRAP', '—'));
    panel.appendChild(this.labeledField('top-speed', 'TOP SPEED', '0.0 km/h'));
    panel.appendChild(this.lamp('hud-speed-trap-lamp', 'TRAP ARMED', 'speed-trap-lamp'));
  }

  private buildScanner(): void {
    const panel = this.make('section', 'lunar-hud-scanner', 'hud-panel scanner-panel', 'scanner-panel');
    this.root.appendChild(panel);
    panel.appendChild(this.heading('MINERAL SCANNER'));
    for (const lineKey of ['scanner-line-1', 'scanner-line-2', 'scanner-line-3'] as const) {
      const line = this.make('div', `hud-${lineKey}`, 'hud-scanner-line', lineKey);
      line.textContent = lineKey === 'scanner-line-1' ? 'NO SIGNATURES' : '';
      panel.appendChild(line);
    }
  }

  private buildPrompts(): void {
    const strip = this.make('div', 'lunar-hud-prompts', 'hud-prompts', 'prompt-strip');
    this.root.appendChild(strip);
    this.promptEls = [];
    for (let i = 0; i < this.promptSlots; i++) {
      const slot = this.make('div', i === 0 ? 'lunar-hud-prompt' : undefined, 'hud-prompt is-hidden');
      strip.appendChild(slot);
      this.promptEls.push(slot);
    }
    // The full key sheet always sits under the prompts as a whisper
    // (re-painted by `setInputSource` when the gamepad takes over).
    const legend = this.make('div', 'lunar-hud-legend', 'hud-legend', 'key-legend');
    this.legendEl = legend;
    this.paintLegend();
    strip.appendChild(legend);
  }

  /**
   * Top-right `MISSION ONBOARDING` checklist (spec 14 §3.5): five rows driven
   * by `updateTutorial()`, each rendered as a ✔/□ glyph + step text.
   */
  private buildTutorial(): void {
    const panel = this.make('section', HUD_TUTORIAL_ID, 'hud-panel tutorial-panel', 'tutorial-panel');
    this.root.appendChild(panel);
    // Heading carries a logical key: `setQuestStage` re-titles it with the
    // active quest name while the legacy flow leaves "MISSION ONBOARDING".
    const head = this.make('div', undefined, 'hud-heading', 'tutorial-heading');
    head.textContent = 'MISSION ONBOARDING';
    panel.appendChild(head);

    const progress = this.make('div', 'lunar-hud-tutorial-progress', 'tutorial-progress', 'tutorial-progress');
    progress.textContent = `1 / ${HUD_TUTORIAL_STEPS.length}`;
    panel.appendChild(progress);

    // Dynamic stage-title line (spec 18 Phase 3) — hidden until a quest paints it.
    const stageTitle = this.make(
      'div',
      'lunar-hud-tutorial-stage',
      'tutorial-stage-title is-hidden',
      'tutorial-stage-title',
    );
    stageTitle.textContent = '';
    panel.appendChild(stageTitle);

    this.tutorialSteps = [];
    this.tutorialMarks = [];
    for (let i = 0; i < HUD_TUTORIAL_STEPS.length; i++) {
      const row = this.make('div', `lunar-hud-tutorial-step-${i + 1}`, 'tutorial-step is-pending', `tutorial-step-${i}`);
      row.setAttribute('data-step', String(i));
      const mark = this.make('span', undefined, 'tutorial-mark', `tutorial-mark-${i}`);
      mark.textContent = '□';
      const label = this.make('span', undefined, 'tutorial-label');
      label.textContent = HUD_TUTORIAL_STEPS[i];
      row.appendChild(mark);
      row.appendChild(label);
      panel.appendChild(row);
      this.tutorialSteps.push(row);
      this.tutorialMarks.push(mark);
    }

    // QuestEngine objective body (multi-objective stages). Rows are pooled
    // lazily by `setQuestStage`; the container hides with the legacy rows.
    this.questObjectiveRows = [];
    this.questObjectiveMarks = [];
    this.questBodyEl = this.make(
      'div',
      'lunar-hud-tutorial-quest',
      'tutorial-quest-body is-hidden',
      'tutorial-quest-body',
    );
    panel.appendChild(this.questBodyEl);
  }

  /**
   * Narrative comms terminal (Spec 18 §6.2): glassmorphic CRT panel docked
   * left-centre with scanline overlay, dispatcher header (callsign + sender
   * insignia pip), tone pip (`burst`/`alert`/`success`/`static`), and the
   * typewriter transmission body. Hidden until `showComms()`.
   */
  private buildCommsPanel(): void {
    const panel = this.make(
      'section',
      HUD_COMMS_ID,
      'hud-panel comms-terminal is-hidden',
      'comms-panel',
    );
    this.root.appendChild(panel);

    // CRT scanline veil (decorative, pointer-events: none via CSS).
    panel.appendChild(this.make('div', 'lunar-hud-comms-scanlines', 'comms-scanlines'));

    const head = this.make('div', 'lunar-hud-comms-head', 'comms-head');
    const insignia = this.make('span', 'lunar-hud-comms-insignia', 'comms-insignia', 'comms-insignia');
    insignia.textContent = '◈';
    head.appendChild(insignia);
    const sender = this.make('span', 'lunar-hud-comms-sender', 'comms-sender', 'comms-sender');
    sender.textContent = '——';
    head.appendChild(sender);
    const toneWrap = this.make('span', 'lunar-hud-comms-tone', 'comms-tone-wrap');
    const pip = this.make('span', 'lunar-hud-comms-tone-pip', 'comms-tone-pip', 'comms-tone-pulse');
    toneWrap.appendChild(pip);
    const tone = this.make('span', 'lunar-hud-comms-tone-label', 'comms-tone-label', 'comms-tone');
    tone.textContent = 'STANDBY';
    toneWrap.appendChild(tone);
    head.appendChild(toneWrap);
    panel.appendChild(head);

    // Sender org line ("Caelus Extraction Corp — Corporate Dispatch").
    const origin = this.make('div', 'lunar-hud-comms-origin', 'comms-origin', 'comms-origin');
    origin.textContent = '';
    panel.appendChild(origin);

    const body = this.make('div', 'lunar-hud-comms-body', 'comms-body', 'comms-body');
    body.textContent = '';
    const text = this.make('span', 'lunar-hud-comms-text', 'comms-text', 'comms-text');
    text.textContent = '';
    body.appendChild(text);
    const caret = this.make('span', 'lunar-hud-comms-caret', 'comms-cursor');
    caret.textContent = '▌';
    body.appendChild(caret);
    panel.appendChild(body);
  }

  /**
   * 2D screen-edge clamped hint arrow (Spec 18 §6.1, ADR-18-2): a rotated
   * glyph + distance chip + label that `updateHintArrow()` positions either
   * over the in-view chevron or clamped to the viewport perimeter.
   */
  private buildHintArrow(): void {
    const arrow = this.make(
      'div',
      HUD_HINT_ARROW_ID,
      'hint-arrow is-hidden',
      'hint-arrow',
    );
    this.root.appendChild(arrow);
    const glyph = this.make('span', 'lunar-hud-hint-arrow-glyph', 'hint-arrow-glyph', 'hint-arrow-glyph');
    glyph.textContent = '➤';
    arrow.appendChild(glyph);
    const distance = this.make('span', 'lunar-hud-hint-arrow-distance', 'hint-arrow-distance', 'hint-arrow-distance');
    distance.textContent = '';
    arrow.appendChild(distance);
    const label = this.make('span', 'lunar-hud-hint-arrow-label', 'hint-arrow-label', 'hint-arrow-label');
    label.textContent = '';
    arrow.appendChild(label);
  }

  /**
   * Audio mixer panel (Spec 25 §2.5): glassmorphic card docked under the
   * life-support column with four faders (Master / Ambience / Music / SFX)
   * and a mute button. Every change routes the effective volume snapshot to
   * `onAudioVolumes` (ClientApp → `LunarAudioSystem.setVolumes`). The panel
   * is interactive DOM (pointer-events re-enabled via CSS); headless harness
   * fakes satisfy the same `input` surface and may drive `setAudioSlider`
   * directly.
   */
  private buildAudioPanel(): void {
    const panel = this.make('section', HUD_AUDIO_ID, 'hud-panel audio-mixer', 'audio-panel');
    this.root.appendChild(panel);
    panel.appendChild(this.heading('AUDIO'));

    for (const channel of HUD_AUDIO_CHANNELS) {
      const row = this.make('div', `lunar-hud-audio-${channel}`, 'audio-level-row');
      const label = this.make('span', undefined, 'audio-level-label');
      label.textContent = channel.toUpperCase();
      const slider = this.make(
        'input',
        `lunar-hud-audio-slider-${channel}`,
        'audio-slider',
        `audio-slider-${channel}`,
      );
      Object.assign(slider as unknown as Record<string, unknown>, {
        type: 'range',
        min: '0',
        max: '1',
        step: '0.01',
        value: String(this.audioVolumes[channel]),
        'aria-label': `${channel} volume`,
      });
      if (typeof slider.addEventListener === 'function') {
        const read = () => {
          const raw = Number((slider as unknown as { value?: string }).value);
          this.setAudioSlider(channel, Number.isFinite(raw) ? raw : 0);
        };
        slider.addEventListener('input', read);
        slider.addEventListener('change', read);
      }
      const readout = this.make(
        'span',
        `hud-audio-${channel}-value`,
        'audio-level-value',
        `audio-${channel}-value`,
      );
      readout.textContent = pct(this.audioVolumes[channel] * 100);
      row.appendChild(label);
      row.appendChild(slider);
      row.appendChild(readout);
      panel.appendChild(row);
    }

    const mute = this.make('button', 'lunar-hud-audio-mute', 'audio-mute-button', 'audio-mute');
    mute.setAttribute('type', 'button');
    mute.setAttribute('aria-label', 'Mute all audio');
    if (typeof mute.addEventListener === 'function') {
      mute.addEventListener('click', () => this.toggleAudioMute());
    }
    panel.appendChild(mute);

    this.paintAudioPanel();
  }

  private buildTradeTerminal(commodities: readonly string[]): void {
    const head = this.make('div', undefined, 'trade-head');
    const title = this.make('h2', undefined, 'trade-title');
    title.textContent = 'STATION EXCHANGE';
    head.appendChild(title);
    head.appendChild(this.labeledField('trade-balance', 'BALANCE', '0'));
    const synced = this.make('span', 'hud-trade-synced', 'trade-synced', 'trade-synced');
    synced.textContent = 'awaiting market_sync';
    head.appendChild(synced);
    const close = this.make('button', 'lunar-hud-trade-close', 'trade-close', 'trade-close');
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Close trade terminal');
    close.addEventListener?.('click', () => this.hideTradeDialog());
    head.appendChild(close);
    this.tradeRoot.appendChild(head);

    // The order form (esp. its commodity <select>) is built BEFORE the book
    // rows: `ensureTradeRow` mirrors every symbol into that select, so the
    // select must already exist when the pre-booked rows are generated.
    const form = this.make('div', undefined, 'trade-form');
    const commoditySelect = this.make('select', 'lunar-hud-trade-commodity', 'trade-input', 'trade-commodity');
    commoditySelect.setAttribute('aria-label', 'Commodity');
    form.appendChild(commoditySelect);

    const amountInput = this.make('input', 'lunar-hud-trade-amount', 'trade-input', 'trade-amount');
    Object.assign(amountInput as unknown as Record<string, unknown>, {
      type: 'number',
      min: '1',
      step: '1',
      value: '10',
      'aria-label': 'Amount (kg)',
    });
    form.appendChild(amountInput);

    const buy = this.make('button', 'lunar-hud-trade-buy', 'trade-button trade-button-buy', 'trade-buy');
    buy.textContent = 'BUY';
    buy.addEventListener?.('click', () => this.submitOrder(true));
    form.appendChild(buy);

    const sell = this.make('button', 'lunar-hud-trade-sell', 'trade-button trade-button-sell', 'trade-sell');
    sell.textContent = 'SELL';
    sell.addEventListener?.('click', () => this.submitOrder(false));
    form.appendChild(sell);

    this.tradeRoot.appendChild(form);

    const feedback = this.make('div', 'lunar-hud-trade-feedback', 'trade-feedback', 'trade-feedback');
    feedback.textContent = '';
    this.tradeRoot.appendChild(feedback);

    const table = this.make('div', 'lunar-hud-market', 'trade-book', 'trade-book');
    const header = this.make('div', undefined, 'trade-row trade-row-head');
    for (const label of ['COMMODITY', 'BASE', 'BUY', 'SELL', 'RESERVE', 'HELD']) {
      const cell = this.make('span', undefined, 'trade-cell');
      cell.textContent = label;
      header.appendChild(cell);
    }
    table.appendChild(header);
    this.tradeRoot.appendChild(table);
    this.marketTable = table;
    for (const symbol of commodities) this.ensureTradeRow(symbol);
  }

  private appendTradeOption(select: Elementish | undefined, symbol: string): void {
    if (select === undefined || select === null) return;
    if (this.tradeOptions.has(symbol)) return;
    const option = this.make('option', `hud-trade-option-${symbol}`, undefined, `trade-option-${symbol}`);
    option.textContent = symbol;
    Object.assign(option as unknown as Record<string, unknown>, { value: symbol });
    select.appendChild(option);
    this.tradeOptions.add(symbol);
  }

  private ensureTradeRow(symbol: string) {
    const existing = this.tradeRows.get(symbol);
    if (existing !== undefined) return existing;

    const row = this.make('div', `hud-trade-row-${symbol}`, 'trade-row');
    row.setAttribute('data-commodity', symbol);
    const cells: Elementish[] = [];

    const name = this.make('span', undefined, 'trade-cell trade-cell-symbol');
    name.textContent = symbol;
    cells.push(name);
    for (const cellKey of ['base', 'buy', 'sell', 'reserve', 'holding'] as const) {
      const cell = this.make('span', `hud-trade-${cellKey}-${symbol}`, 'trade-cell');
      cell.textContent = '—';
      this.els.set(`${symbol.toLowerCase()}-${cellKey}`, cell);
      cells.push(cell);
    }
    for (const cell of cells) row.appendChild(cell);
    if (this.marketTable !== null) this.marketTable.appendChild(row);

    const entry = {
      row,
      base: cells[1],
      buy: cells[2],
      sell: cells[3],
      reserve: cells[4],
      holding: cells[5],
    };
    this.tradeRows.set(symbol, entry);
    this.appendTradeOption(this.els.get('trade-commodity'), symbol);
    return entry;
  }

  // -- element helpers ---------------------------------------------------------------

  // --------------------------------------------------------------- map
  /**
   * Spec 21 §2.5 — build the fullscreen glassmorphic tactical map overlay.
   * The 512×512 canvas hosts the shaded-relief/contour raster plus the icon
   * layer; a DOM legend sits under it. Hidden until `toggleMap()`/`showMap()`.
   */
  private buildMapOverlay(): void {
    const overlay = this.make(
      'div',
      'lunar-map-overlay',
      'lunar-map-overlay is-hidden',
      'map-overlay',
    );
    const frame = this.make('div', undefined, 'hud-map-frame', 'map-frame');
    const title = this.make('div', undefined, 'hud-map-title', 'map-title');
    title.textContent = 'Lunar Surface — Tactical Topo';
    frame.appendChild(title);

    const canvasEl = this.doc.createElement('canvas') as Elementish & {
      width?: number;
      height?: number;
      getContext?: (kind: string) => unknown;
    };
    canvasEl.setAttribute('class', 'hud-map-canvas');
    canvasEl.setAttribute('id', 'lunar-map-canvas');
    canvasEl.width = HUD_TOPO_CANVAS_PX;
    canvasEl.height = HUD_TOPO_CANVAS_PX;
    this.mapCanvasEl = canvasEl;
    frame.appendChild(canvasEl as Elementish);

    const legend = this.make('div', undefined, 'hud-map-legend', 'map-legend');
    legend.textContent =
      '■ BASE  ○ SHAFT  ▲ YOU  ● vein: ' +
      'ice/he3/ti/ree/regolith  ─ rail  ▮ train';
    frame.appendChild(legend);

    const controlsRow = this.make('div', undefined, 'hud-map-controls', 'map-controls');
    const closeButton = this.make(
      'button',
      'lunar-map-close',
      'hud-map-close',
      'map-close-button',
    );
    closeButton.textContent = '[CLOSE MAP]';
    closeButton.setAttribute('type', 'button');
    if (typeof closeButton.addEventListener === 'function') {
      closeButton.addEventListener('click', () => this.hideMap());
    }
    controlsRow.appendChild(closeButton);
    const hint = this.make('div', undefined, 'hud-map-hint', 'map-hint');
    hint.textContent = '[M] / View / D-Pad ▼ — close map';
    controlsRow.appendChild(hint);
    frame.appendChild(controlsRow);

    overlay.appendChild(frame);
    this.root.appendChild(overlay);
  }

  /** Spec 21 §2.5 — flip the map visibility; returns the new visible flag. */
  toggleMap(): boolean {
    if (this.mapVisible) {
      this.hideMap();
    } else {
      this.showMap();
    }
    return this.mapVisible;
  }

  /** Spec 21 §2.5 — show the map overlay (repaints the last frame if any). */
  showMap(): void {
    this.mapVisible = true;
    this.setClass('map-overlay', 'is-hidden', false);
    if (this.lastMapState) this.renderMap(this.lastMapState);
  }

  /** Spec 21 §2.5 — hide the map overlay. */
  hideMap(): void {
    this.mapVisible = false;
    this.setClass('map-overlay', 'is-hidden', true);
  }

  /** Spec 21 §2.5 — current visibility of the overlay. */
  isMapVisible(): boolean {
    return this.mapVisible;
  }

  /**
   * Spec 21 §2.5 — paint one tactical frame. The heavy 512×512 elevation
   * raster (contours + shaded relief from `elevationAt`) is cached and only
   * re-sampled when the centre/zoom move past a threshold; POIs, rails, the
   * train pip and the player arrowhead repaint every call. Safe on the
   * headless harness: with no 2D context available it records state only.
   */
  updateMap(data: TopoMapState): void {
    this.lastMapState = data;
    if (this.mapVisible) this.renderMap(data);
  }

  /** Last frame handed to `updateMap` (harness readback). */
  getMapState(): TopoMapState | null {
    return this.lastMapState;
  }

  /** True once the elevation raster has been sampled at least once. */
  isMapTerrainRendered(): boolean {
    return this.mapTerrainRendered;
  }

  /** Resolve the 2D context of the map canvas (null on headless harness). */
  private mapContext2D(): MapCanvas2D | null {
    const el = this.mapCanvasEl;
    if (!el || typeof el.getContext !== 'function') return null;
    const ctx = el.getContext('2d') as MapCanvas2D | null;
    return ctx && typeof ctx.fillRect === 'function' ? ctx : null;
  }

  /** Re-sample elevation when centre/zoom drifted beyond this (world m). */
  private static readonly MAP_RASTER_DRIFT_M = 6;

  private renderMap(data: TopoMapState): void {
    const ctx = this.mapContext2D();
    const el = this.mapCanvasEl;
    if (!ctx || !el) return;
    const px = typeof el.width === 'number' && el.width > 0 ? el.width : HUD_TOPO_CANVAS_PX;
    const half = px / 2;
    const scale = (px * data.zoom) / data.worldSizeM; // world m → canvas px
    const toCanvas = (wx: number, wy: number): [number, number] => [
      half + (wx - data.center.x) * scale,
      half - (wy - data.center.y) * scale,
    ];

    // ---- background + cached terrain raster ------------------------------
    ctx.clearRect(0, 0, px, px);
    ctx.fillStyle = '#04121a';
    ctx.fillRect(0, 0, px, px);

    const drift =
      Math.hypot(
        data.center.x - this.mapRasterCenter.x,
        data.center.y - this.mapRasterCenter.y,
      ) + Math.abs(data.zoom - this.mapRasterZoom) * 200;
    if (!this.mapTerrainRendered || drift > LunarHUD.MAP_RASTER_DRIFT_M) {
      this.rasterizeTerrain(data, px);
      this.mapRasterCenter = { x: data.center.x, y: data.center.y };
      this.mapRasterZoom = data.zoom;
    }
    if (this.mapTerrainImage) {
      try {
        ctx.drawImage(this.mapTerrainImage as never, 0, 0, px, px);
      } catch {
        /* harness without Image support — vector layers still draw */
      }
    }

    // ---- crater relief rings ---------------------------------------------
    ctx.strokeStyle = 'rgba(96, 220, 255, 0.55)';
    ctx.lineWidth = 1;
    for (const crater of data.craters ?? []) {
      const [cx, cy] = toCanvas(crater.x, crater.y);
      for (const ring of [1, 0.72, 0.45]) {
        ctx.beginPath();
        ctx.arc(cx, cy, Math.max(1, crater.radius * scale * ring), 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    // ---- rail polylines ----------------------------------------------------
    ctx.strokeStyle = 'rgba(255, 196, 88, 0.8)';
    ctx.lineWidth = 1.6;
    for (const line of data.railLines ?? []) {
      if (line.points.length < 2) continue;
      ctx.beginPath();
      const [x0, y0] = toCanvas(line.points[0]!.x, line.points[0]!.y);
      ctx.moveTo(x0, y0);
      for (let k = 1; k < line.points.length; k++) {
        const [xk, yk] = toCanvas(line.points[k]!.x, line.points[k]!.y);
        ctx.lineTo(xk, yk);
      }
      ctx.stroke();
    }

    // ---- POIs ---------------------------------------------------------------
    for (const poi of data.pois) {
      const [x, y] = toCanvas(poi.x, poi.y);
      if (x < -24 || y < -24 || x > px + 24 || y > px + 24) continue;
      const color =
        poi.color ??
        (poi.resourceKind
          ? HUD_TOPO_RESOURCE_COLORS[poi.resourceKind] ?? '#9a9a9a'
          : '#38e1ff');
      switch (poi.kind) {
        case 'base': {
          ctx.fillStyle = color;
          ctx.fillRect(x - 5, y - 5, 10, 10);
          ctx.strokeStyle = '#0affc0';
          ctx.lineWidth = 1;
          ctx.strokeRect(x - 7, y - 7, 14, 7);
          break;
        }
        case 'portal': {
          ctx.strokeStyle = '#ffd23f';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(x, y, 5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(x, y, 1.6, 0, Math.PI * 2);
          ctx.fillStyle = '#ffd23f';
          ctx.fill();
          break;
        }
        case 'vault': {
          ctx.strokeStyle = '#ff4d5e';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(x, y, 4.5, 0, Math.PI * 2);
          ctx.stroke();
          ctx.fillStyle = '#ff4d5e';
          ctx.fillRect(x - 1.5, y - 8, 3, 4);
          break;
        }
        case 'mining_vein': {
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          break;
        }
        case 'train': {
          ctx.fillStyle = '#ffb347';
          ctx.fillRect(x - 3, y - 2, 6, 4);
          break;
        }
        case 'scrap': {
          ctx.fillStyle = 'rgba(200,200,200,0.8)';
          ctx.fillRect(x - 1.5, y - 1.5, 3, 3);
          break;
        }
        default:
          break;
      }
    }

    // ---- live train pip ------------------------------------------------------
    if (data.train) {
      const [tx, ty] = toCanvas(data.train.x, data.train.y);
      ctx.fillStyle = '#ff8c1a';
      ctx.strokeStyle = '#fff2d6';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(tx, ty, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // ---- player arrowhead (yaw) ----------------------------------------------
    const pl = data.pois.find((p) => p.kind === 'player');
    if (pl) {
      const [pxp, pyp] = toCanvas(pl.x, pl.y);
      // world heading (rad, +y north) → canvas rotation (canvas y-down)
      const rot = (pl.heading ?? 0) - Math.PI / 2;
      ctx.save();
      ctx.translate(pxp, pyp);
      ctx.rotate(rot + Math.PI); // arrow glyph drawn pointing +x ⇒ align it
      ctx.fillStyle = '#0affc0';
      ctx.strokeStyle = '#04121a';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(9, 0);
      ctx.lineTo(-6, 6);
      ctx.lineTo(-3, 0);
      ctx.lineTo(-6, -6);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }

    // ---- reticle + frame ------------------------------------------------------
    ctx.strokeStyle = 'rgba(56, 225, 255, 0.35)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(half, half, half - 2, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = '#38e1ff';
    ctx.font = '12px monospace';
    ctx.fillText('N', half - 4, 14);
    ctx.fillText(
      `${Math.round(data.worldSizeM / Math.max(data.zoom, 0.001))} m across`,
      10,
      px - 10,
    );
  }

  /**
   * Sample `elevationAt` on a coarse grid and paint shaded relief + contour
   * lines into the offscreen raster cache. Cheap 128×128 sampling keeps the
   * per-frame cost negligible; the raster is upscaled via drawImage.
   */
  private rasterizeTerrain(data: TopoMapState, outPx: number): void {
    const SAMPLES = 128;
    if (typeof data.elevationAt !== 'function') {
      this.mapTerrainRendered = true;
      this.mapTerrainImage = null;
      return;
    }
    if (!this.mapRasterScratch) {
      const c = this.doc.createElement('canvas') as Elementish & {
        width?: number;
        height?: number;
        getContext?: (kind: string) => unknown;
      };
      c.width = SAMPLES;
      c.height = SAMPLES;
      this.mapRasterScratch = c;
    }
    const scratch = this.mapRasterScratch;
    const sctx = (scratch.getContext as (k: string) => MapCanvas2D | null)?.call(
      scratch,
      '2d',
    );
    if (!sctx || typeof sctx.createImageData !== 'function') {
      this.mapTerrainRendered = true;
      return;
    }
    const span = data.worldSizeM / Math.max(data.zoom, 0.001);
    const x0 = data.center.x - span / 2;
    const y1 = data.center.y + span / 2;
    const step = span / (SAMPLES - 1);

    // elevations first (reused for gradient shading)
    const elev = new Float32Array(SAMPLES * SAMPLES);
    for (let j = 0; j < SAMPLES; j++) {
      for (let i = 0; i < SAMPLES; i++) {
        elev[j * SAMPLES + i] = data.elevationAt(x0 + i * step, y1 - j * step);
      }
    }
    const img = sctx.createImageData(SAMPLES, SAMPLES);
    const d = img.data as Uint8ClampedArray;
    for (let j = 0; j < SAMPLES; j++) {
      for (let i = 0; i < SAMPLES; i++) {
        const e = elev[j * SAMPLES + i]!;
        const eR = elev[j * SAMPLES + Math.min(i + 1, SAMPLES - 1)]!;
        const eD = elev[Math.min(j + 1, SAMPLES - 1) * SAMPLES + i]!;
        // shaded relief: light from north-west
        const shade = Math.max(-1, Math.min(1, ((eR - e) + (eD - e)) * 0.09));
        const base = 14 + Math.max(0, Math.min(48, e * 0.5));
        const lum = Math.max(0, Math.min(90, base + shade * 46));
        // contour lines where the 10 m band index changes
        const band = Math.floor(e / HUD_TOPO_CONTOUR_STEP_M);
        const bandR = Math.floor(eR / HUD_TOPO_CONTOUR_STEP_M);
        const bandD = Math.floor(eD / HUD_TOPO_CONTOUR_STEP_M);
        const isContour = band !== bandR || band !== bandD;
        const idx = (j * SAMPLES + i) * 4;
        if (isContour) {
          d[idx] = 64;
          d[idx + 1] = 200;
          d[idx + 2] = 235;
          d[idx + 3] = 235;
        } else {
          d[idx] = 4 + lum * 0.25;
          d[idx + 1] = 18 + lum * 0.7;
          d[idx + 2] = 26 + lum;
          d[idx + 3] = 215;
        }
      }
    }
    sctx.putImageData(img, 0, 0);
    this.mapTerrainImage = scratch;
    this.mapTerrainRendered = true;
    void outPx;
  }

  /**
   * Create an element. `id` becomes the DOM id (styled by hud.css); `key` is
   * the stable logical handle used by every update method — keeping the two
   * namespaces separate means CSS can be restyled without touching logic.
   */
  private make(tag: string, id?: string, className?: string, key?: string): Elementish {
    const el = this.doc.createElement(tag) as Elementish;
    if (id !== undefined) {
      el.setAttribute('id', id);
    }
    if (className !== undefined) {
      for (const part of className.split(' ')) {
        if (part.length > 0) el.classList.add(part);
      }
    }
    if (key !== undefined) this.els.set(key, el);
    return el;
  }

  private heading(text: string): Elementish {
    const h = this.make('div', undefined, 'hud-heading');
    h.textContent = text;
    return h;
  }

  private labeledField(key: string, label: string, value: string): Elementish {
    const wrap = this.make('div', `lunar-hud-${key}`, 'hud-field');
    const lab = this.make('span', undefined, 'hud-field-label');
    lab.textContent = label;
    const val = this.make('span', `hud-${key}-value`, 'hud-field-value', `${key}-value`);
    val.textContent = value;
    wrap.appendChild(lab);
    wrap.appendChild(val);
    return wrap;
  }

  private bar(key: string): Elementish {
    const track = this.make('div', `lunar-hud-${key}`, 'hud-bar', `${key}-track`);
    const fill = this.make('div', `lunar-hud-${key}-fill`, 'hud-bar-fill', `${key}-fill`);
    fill.style.width = '100%';
    track.appendChild(fill);
    return track;
  }

  private lamp(id: string, caption: string, key: string): Elementish {
    const lamp = this.make('div', id, 'hud-lamp', key);
    lamp.appendChild(this.make('span', undefined, 'hud-lamp-dot'));
    const text = this.make('span', undefined, 'hud-lamp-label');
    text.textContent = caption;
    lamp.appendChild(text);
    return lamp;
  }

  private setText(key: string, text: string): void {
    const el = this.els.get(key);
    if (el !== undefined) el.textContent = text;
  }

  private setBar(key: string, percent: number, extra: '' | 'is-low' | 'is-critical' | 'is-full'): void {
    const fill = this.els.get(`${key}-fill`);
    if (fill === undefined) return;
    fill.style.width = `${clamp(percent, 0, 100).toFixed(1)}%`;
    this.setClassEl(fill, 'is-low', extra === 'is-low');
    this.setClassEl(fill, 'is-critical', extra === 'is-critical');
    this.setClassEl(fill, 'is-full', extra === 'is-full');
  }

  private setLamp(key: string, on: boolean): void {
    const lamp = this.els.get(key);
    if (lamp === undefined) return;
    this.setClassEl(lamp, 'is-on', on);
  }

  private setChip(key: string, active: boolean): void {
    const chip = this.els.get(key);
    if (chip === undefined) return;
    this.setClassEl(chip, 'is-hidden', !active);
  }

  private setClass(key: string, className: string, on: boolean): void {
    const el = this.els.get(key);
    if (el !== undefined) this.setClassEl(el, className, on);
  }

  private setClassEl(el: Elementish, className: string, on: boolean): void {
    if (on) el.classList.add(className);
    else el.classList.remove(className);
  }

  /** Remove a pre-existing element with this id (idempotent re-init). */
  private disposeExisting(id: string): void {
    const doc = this.doc as unknown as { getElementById?: (id: string) => Elementish | null };
    if (typeof doc.getElementById !== 'function') return;
    const stale = doc.getElementById(id);
    if (stale !== null && stale !== undefined && typeof stale.remove === 'function') {
      stale.remove();
    }
  }
}

export default LunarHUD;

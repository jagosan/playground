/**
 * Tactile haptics for Frontier Bounty: Dustport (Spec 44 §2.4 / TASK-PLAY-091b).
 *
 * Thin, 100% duck-typed wrapper over the Vibration API (`navigator.vibrate`):
 * - Node / NullEngine smoke suites: `navigator.vibrate` is absent → every
 *   method is a silent no-op returning `false` (zero DOM/canvas dependencies).
 * - iOS Safari: ships without `navigator.vibrate` → same silent no-op.
 * - Android Chrome: real tactile feedback for blaster shots, missile salvos,
 *   jetpack ignition, UI taps, and hit impacts.
 *
 * The enabled flag persists in `localStorage` under `FH_HAPTICS`
 * (`'1'` enabled / `'0'` disabled; defaults to ENABLED when unset). Storage
 * access is fully guarded — private-browsing throws fall back to enabled.
 *
 * Hit impacts are throttled to at most one pulse per
 * {@link HAPTICS_HIT_THROTTLE_MS} (200 ms) on an injectable monotonic clock
 * so sustained-auto-fire never turns the phone into a buzzer.
 *
 * TypeScript strict compliance: verbatimModuleSyntax, import type,
 * noUncheckedIndexedAccess-safe (no array indexing).
 */

// ============================================================================
// PATTERNS + CONSTANTS (Spec 44 §2.4)
// ============================================================================

/** localStorage tag persisting the enabled flag ('1' on, '0' off). */
export const HAPTICS_STORAGE_TAG = 'FH_HAPTICS';

/** Light tick for UI taps: [🎥 VIEW], [👁️ UI], [⚡ RUN], [🤝 USE]. */
export const HAPTICS_UI_TAP_MS = 15;

/** Blaster shot tick (WB-15 report). */
export const HAPTICS_BLASTER_FIRE_MS = 18;

/** Micro-missile salvo cadence (Viber8 pulse train). */
export const HAPTICS_BIRDS_SALVO_MS: readonly number[] = [15, 25, 15, 25, 30];

/** Jetpack ignition rumble on the rising edge (nozzles spooling). */
export const HAPTICS_JETPACK_IGNITE_MS: readonly number[] = [15, 30, 20];

/** Heavy thump for a landed hit / taken damage. */
export const HAPTICS_HIT_IMPACT_MS = 40;

/** Minimum spacing (ms) between successive {@link HAPTICS_HIT_IMPACT_MS}. */
export const HAPTICS_HIT_THROTTLE_MS = 200;

// ============================================================================
// INJECTABLE SCOPE (headless tests + exotic hosts)
// ============================================================================

/** Minimal duck-typed vibration sink. */
export interface VibrateSinkLike {
  vibrate?: ((pattern: number | number[]) => boolean) | null;
}

/** Minimal duck-typed localStorage. */
export interface HapticsStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Environment overrides for {@link HunterHaptics}. Anything omitted falls
 * back to the global `navigator` / `localStorage` (feature-guarded), which
 * keeps production call sites (`new HunterHaptics()`) zero-config while smoke
 * suites inject a recording mock navigator + fake clock.
 */
export interface HunterHapticsScope {
  /** Vibration sink; `null` forces the no-vibrator path. */
  navigator?: VibrateSinkLike | null;
  /** Persistence storage; `null` disables persistence reads/writes. */
  storage?: HapticsStorageLike | null;
  /** Monotonic clock in ms for the hit-impact throttle (default Date.now). */
  now?: () => number;
}

// ============================================================================
// HAPTICS ENGINE
// ============================================================================

/**
 * Tactile feedback dispatcher. Stateless except for the persisted enabled
 * flag and the hit-impact throttle window; safe to construct eagerly at
 * app boot in both browser and headless environments.
 */
export class HunterHaptics {
  private readonly sink: VibrateSinkLike | null;
  private readonly storage: HapticsStorageLike | null;
  private readonly clock: () => number;
  private _enabled: boolean;
  private _lastHitAtMs: number | null = null;
  private _pulseCount = 0;

  constructor(scope: HunterHapticsScope = {}) {
    this.sink =
      scope.navigator !== undefined
        ? scope.navigator
        : typeof navigator !== 'undefined'
          ? (navigator as unknown as VibrateSinkLike)
          : null;
    this.storage =
      scope.storage !== undefined
        ? scope.storage
        : typeof localStorage !== 'undefined'
          ? (localStorage as unknown as HapticsStorageLike)
          : null;
    this.clock = scope.now ?? (() => Date.now());
    this._enabled = readPersistedEnabled(this.storage);
  }

  /** True while haptic pulses are dispatched (defaults to enabled). */
  public get enabled(): boolean {
    return this._enabled;
  }

  /** Number of vibration pulses actually dispatched since construction. */
  public get pulseCount(): number {
    return this._pulseCount;
  }

  /**
   * Enable/disable haptics and persist the choice to `FH_HAPTICS`
   * (`'1'`/`'0'`). Persistence failures (private mode) are swallowed.
   */
  public setEnabled(on: boolean): void {
    this._enabled = on;
    try {
      this.storage?.setItem(HAPTICS_STORAGE_TAG, on ? '1' : '0');
    } catch {
      // Storage unavailable / quota / private browsing — keep in-memory flag.
    }
  }

  /** Light 15 ms UI tap tick ([🎥 VIEW] / [👁️ UI] / [⚡ RUN] / [🤝 USE]). */
  public uiTap(): boolean {
    return this.pulse(HAPTICS_UI_TAP_MS);
  }

  /** 18 ms blaster report on every fired bolt. */
  public blasterFire(): boolean {
    return this.pulse(HAPTICS_BLASTER_FIRE_MS);
  }

  /** [15, 25, 15, 25, 30] ms pulse train on a missile salvo launch. */
  public birdsSalvo(): boolean {
    return this.pulse([...HAPTICS_BIRDS_SALVO_MS]);
  }

  /** [15, 30, 20] ms ignition rumble on the jetpack rising edge. */
  public jetpackIgnite(): boolean {
    return this.pulse([...HAPTICS_JETPACK_IGNITE_MS]);
  }

  /**
   * 40 ms heavy thump for a landed hit / taken damage, throttled to one
   * pulse per {@link HAPTICS_HIT_THROTTLE_MS}. Returns whether this call
   * actually pulsed.
   */
  public hitImpact(): boolean {
    const now = this.clock();
    if (
      Number.isFinite(now) &&
      this._lastHitAtMs !== null &&
      now - this._lastHitAtMs < HAPTICS_HIT_THROTTLE_MS
    ) {
      return false;
    }
    const fired = this.pulse(HAPTICS_HIT_IMPACT_MS);
    if (fired && Number.isFinite(now)) this._lastHitAtMs = now;
    return fired;
  }

  // --------------------------------------------------------------------------

  /** Dispatch one pattern; silent `false` when disabled or no vibrator. */
  private pulse(pattern: number | number[]): boolean {
    if (!this._enabled) return false;
    const vibrate = this.sink?.vibrate;
    if (typeof vibrate !== 'function') return false;
    try {
      vibrate.call(this.sink, pattern);
      this._pulseCount += 1;
      return true;
    } catch {
      // Vibration API threw (e.g. user-gesture policy) — never crash gameplay.
      return false;
    }
  }
}

/** Read the persisted enabled flag; any non-`'0'` value (incl. null) is ON. */
function readPersistedEnabled(storage: HapticsStorageLike | null): boolean {
  if (storage === null) return true;
  try {
    return storage.getItem(HAPTICS_STORAGE_TAG) !== '0';
  } catch {
    return true;
  }
}

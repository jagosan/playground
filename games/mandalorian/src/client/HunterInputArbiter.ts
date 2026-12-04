/**
 * HunterInputArbiter — unified keyboard / gamepad / mobile-touch intent arbiter
 * (Spec 41 §3 Phase 3 / TASK-PLAY-088c).
 *
 * Single source of truth for "what does the player want this frame". Three
 * input surfaces feed {@link HunterInputArbiter.arbitrate}:
 *
 *   Keyboard   — W/A/S/D + arrows (camera-relative forward/strafe), Shift
 *                sprint, Space jetpack (digital, edge-free hold state).
 *   Gamepad    — Left stick move (0.15 radial deadzone), right stick camera
 *                orbit, A(0)/LT(6) jetpack, B(1)/L3(10) sprint, Y(3) cycle
 *                camera preset (rising edge).
 *   Touch      — Left virtual thumbstick + right look zone + [🚀 JET] hold /
 *                [🎥 VIEW] buttons (state injected by `HunterTouchControls`).
 *
 * Tri-state active-source arbitration follows the "passive afterglow" rule:
 * `'touch'` is claimed strictly on active finger contact — inertial stick
 * return or hold decay never re-steals the source from keyboard/gamepad.
 * Priority when several surfaces are live in the same frame:
 * gamepad > touch (active contact) > keyboard.
 *
 * NullEngine-safe: pure procedural TypeScript — zero DOM/canvas/GLB or
 * Babylon imports; `navigator` is never touched here (the caller injects a
 * {@link GamepadSourceLike}, so headless smoke suites can fabricate pads).
 *
 * TypeScript strict compliance: verbatimModuleSyntax / import type /
 * noUncheckedIndexedAccess-safe indexed access.
 */

// ============================================================================
// GAMEPAD STRUCTURAL SOURCES (canonical definitions; re-exported by the app)
// ============================================================================

/** Minimal structural shape of a `Gamepad.buttons[i]` entry. */
export interface GamepadButtonSource {
  pressed?: boolean;
  value?: number;
}

/**
 * Minimal structural shape of a `Gamepad` (injectable for headless tests).
 * `axes` follows the standard HTML5 mapping: 0=LX, 1=LY, 2=RX, 3=RY.
 */
export interface GamepadSourceLike {
  buttons: ReadonlyArray<GamepadButtonSource | null>;
  axes?: ReadonlyArray<number>;
}

/** Edge-triggered gamepad action frame (fire/birds/interact are edges;
 *  jetpack/sprint are hold states; view is a rising edge). */
export interface GamepadEdges {
  fire: boolean;
  birds: boolean;
  interact: boolean;
  /** Hold: A(0) or LT(6) — Z-6-class jetpack ignition. */
  jetpack?: boolean;
  /** Hold: B(1) or L3(10) — sprint modifier. */
  sprint?: boolean;
  /** Rising edge: Y(3) — cycle chase-camera preset. */
  view?: boolean;
}

/** Analog trigger press threshold (triggers report 0..1 in `value`). */
export const GAMEPAD_TRIGGER_THRESHOLD = 0.72;

// ----------------------------------------------------------------------------
// Spec 41 Phase 3 gamepad mapping (standard HTML5 layout)
// ----------------------------------------------------------------------------

/** Standard mapping: buttons[0] == face-south (A on Xbox) → jetpack hold. */
export const GAMEPAD_BUTTON_JETPACK = 0;
/** Standard mapping: buttons[1] == face-east (B on Xbox) → sprint hold. */
export const GAMEPAD_BUTTON_SPRINT = 1;
/** Standard mapping: buttons[6] == left trigger (LT) → jetpack hold. */
export const GAMEPAD_BUTTON_LT = 6;
/** Standard mapping: buttons[10] == left stick click (L3) → sprint hold. */
export const GAMEPAD_BUTTON_CLICK_L3 = 10;
/** Standard mapping: buttons[3] == face-north (Y on Xbox) → cycle view. */
export const GAMEPAD_BUTTON_CYCLE_VIEW = 3;

/** Standard mapping: axes[0] == left stick X. */
export const GAMEPAD_AXIS_LEFT_X = 0;
/** Standard mapping: axes[1] == left stick Y. */
export const GAMEPAD_AXIS_LEFT_Y = 1;
/** Standard mapping: axes[2] == right stick X. */
export const GAMEPAD_AXIS_RIGHT_X = 2;
/** Standard mapping: axes[3] == right stick Y. */
export const GAMEPAD_AXIS_RIGHT_Y = 3;

// ============================================================================
// TUNING CONSTANTS
// ============================================================================

/** Radial deadzone on the gamepad left stick (Spec 41 §3 Phase 3). */
export const GAMEPAD_MOVE_DEADZONE = 0.15;
/** Radial deadzone on the gamepad right (camera orbit) stick. */
export const GAMEPAD_LOOK_DEADZONE = 0.15;
/** Radial deadzone on the left virtual touch thumbstick. */
export const TOUCH_MOVE_DEADZONE = 0.12;
/**
 * Right-stick orbit rate expressed in "virtual mouse pixels per second" at
 * full tilt: multiplied by `CAMERA_LOOK_SENSITIVITY` upstream, 500 px/s
 * ≈ 2.1 rad/s orbit — comparable to a comfortable mouse drag.
 */
export const GAMEPAD_LOOK_PX_PER_SECOND = 500;
/**
 * Folded look-rate bound (rad/s) applied to the combined `lookYawRate` /
 * `lookPitchRate` in {@link HunterInputArbiter.arbitrate}. Slightly above
 * the Spec 44 right-stick max yaw (2.4 rad/s) so a single surface is never
 * truncated, while still bounding pathological sums from stacked surfaces.
 */
export const MAX_LOOK_RATE_RAD_S = 3.2;

/** Clamp an angular look rate to ±{@link MAX_LOOK_RATE_RAD_S}, NaN → 0. */
export function clampLookRate(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(MAX_LOOK_RATE_RAD_S, Math.max(-MAX_LOOK_RATE_RAD_S, v));
}

// ============================================================================
// PURE HELPERS (headless-testable)
// ============================================================================

/** Clamp to [-1, 1] with NaN → 0. */
export function clampUnit(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(-1, v));
}

/**
 * Radial deadzone with linear rescale: vectors shorter than `deadzone`
 * collapse to exactly zero; longer vectors are remapped so the component
 * magnitude starts at 0 just past the ring and reaches 1 at full tilt.
 */
export function applyRadialDeadzone(
  x: number,
  y: number,
  deadzone: number,
): { x: number; y: number } {
  const dx = Number.isFinite(x) ? x : 0;
  const dy = Number.isFinite(y) ? y : 0;
  const dz = Math.min(Math.max(deadzone, 0), 0.999);
  const mag = Math.hypot(dx, dy);
  if (mag <= dz) return { x: 0, y: 0 };
  const scale = (mag - dz) / (1 - dz) / mag;
  return { x: clampUnit(dx * scale), y: clampUnit(dy * scale) };
}

/**
 * True when the gamepad button at `index` is pressed, or an analog trigger
 * reads at/above `threshold`. Index-out-of-range and null slots read false.
 */
export function gamepadButtonPressed(
  source: GamepadSourceLike,
  index: number,
  threshold: number = GAMEPAD_TRIGGER_THRESHOLD,
): boolean {
  const btn = source.buttons[index];
  if (!btn) return false;
  return btn.pressed === true || (btn.value ?? 0) >= threshold;
}

/** Read one axis with NaN guard, or 0 when absent. */
export function readAxis(source: GamepadSourceLike, index: number): number {
  const a = source.axes?.[index];
  return typeof a === 'number' && Number.isFinite(a) ? a : 0;
}

// ============================================================================
// INTENTS
// ============================================================================

/** One input surface's contribution for a single frame. */
export interface MovementIntent {
  /** Camera-relative forward intent in [-1, 1] (+1 = stick up / W). */
  forward: number;
  /** Camera-relative strafe intent in [-1, 1] (+1 = right / D). */
  strafe: number;
  /** Sprint modifier held. */
  sprint: boolean;
  /** Jetpack ignition held (hold to climb/hover). */
  jetpack: boolean;
  /** Camera-orbit delta this frame in virtual mouse pixels (x). */
  lookDX: number;
  /** Camera-orbit delta this frame in virtual mouse pixels (y). */
  lookDY: number;
  /**
   * Spec 44 §2.1: right virtual-stick yaw rate in rad/s (+ = orbit like
   * dragging right on screen). Continuous hold state, not an edge.
   */
  lookYawRate: number;
  /** Spec 44 §2.1: right virtual-stick pitch rate in rad/s (+ = look up). */
  lookPitchRate: number;
  /** Rising edge this frame: cycle the chase-camera preset. */
  viewPressed: boolean;
}

/** A zeroed frame contribution. */
export function emptyMovementIntent(): MovementIntent {
  return {
    forward: 0,
    strafe: 0,
    sprint: false,
    jetpack: false,
    lookDX: 0,
    lookDY: 0,
    lookYawRate: 0,
    lookPitchRate: 0,
    viewPressed: false,
  };
}

/** The fully-arbitrated frame consumed by the app + physics step. */
export interface UnifiedInputFrame {
  forward: number;
  strafe: number;
  sprint: boolean;
  jetpack: boolean;
  /** Look delta to apply this frame (virtual pixels; gamepad + mouse). */
  lookDX: number;
  lookDY: number;
  /**
   * Spec 44 §2.1: look angular velocity to integrate over dt this frame
   * (rad/s; from the touch floating right stick). Folded + rate-clamped.
   */
  lookYawRate: number;
  lookPitchRate: number;
  /** Cycle the camera preset this frame (any surface edge). */
  viewPressed: boolean;
  /** Surface currently driving the avatar. */
  activeSource: InputSource;
}

/** The three input surfaces arbitrated by {@link HunterInputArbiter}. */
export type InputSource = 'keyboard' | 'gamepad' | 'touch';

/** True when an intent would do anything this frame. */
export function intentActive(intent: MovementIntent): boolean {
  return (
    intent.forward !== 0 ||
    intent.strafe !== 0 ||
    intent.lookDX !== 0 ||
    intent.lookDY !== 0 ||
    intent.lookYawRate !== 0 ||
    intent.lookPitchRate !== 0 ||
    intent.sprint ||
    intent.jetpack ||
    intent.viewPressed
  );
}

// ============================================================================
// GAMEPAD MOVEMENT READER (stateful only for Y-view rising edge)
// ============================================================================

/**
 * Converts a {@link GamepadSourceLike} into a {@link MovementIntent}:
 * left stick → camera-relative forward/strafe through the 0.15 radial
 * deadzone (stick-up = forward), right stick → look pixel deltas at
 * `GAMEPAD_LOOK_PX_PER_SECOND` × dt, A/LT → jetpack hold, B/L3 → sprint
 * hold, Y → rising-edge view cycle.
 */
export class GamepadMovementReader {
  private _viewPrev = false;

  /** Reset edge memory (e.g. when the active pad changes). */
  public reset(): void {
    this._viewPrev = false;
  }

  public read(source: GamepadSourceLike | null, dt: number): MovementIntent {
    const intent = emptyMovementIntent();
    if (!source) {
      this._viewPrev = false;
      return intent;
    }

    const step = Number.isFinite(dt) && dt > 0 ? dt : 0;

    // Left stick: screen-style (x right, y down) → camera-relative
    // (forward = stick-up = -y, strafe = stick-right = +x).
    const lx = readAxis(source, GAMEPAD_AXIS_LEFT_X);
    const ly = readAxis(source, GAMEPAD_AXIS_LEFT_Y);
    const move = applyRadialDeadzone(lx, ly, GAMEPAD_MOVE_DEADZONE);
    intent.forward = -move.y;
    intent.strafe = move.x;

    // Right stick: virtual mouse-pixel orbit deltas.
    const rx = readAxis(source, GAMEPAD_AXIS_RIGHT_X);
    const ry = readAxis(source, GAMEPAD_AXIS_RIGHT_Y);
    const look = applyRadialDeadzone(rx, ry, GAMEPAD_LOOK_DEADZONE);
    intent.lookDX = look.x * GAMEPAD_LOOK_PX_PER_SECOND * step;
    intent.lookDY = look.y * GAMEPAD_LOOK_PX_PER_SECOND * step;

    // Hold modifiers + jetpack.
    intent.jetpack =
      gamepadButtonPressed(source, GAMEPAD_BUTTON_JETPACK) ||
      gamepadButtonPressed(source, GAMEPAD_BUTTON_LT);
    intent.sprint =
      gamepadButtonPressed(source, GAMEPAD_BUTTON_SPRINT) ||
      gamepadButtonPressed(source, GAMEPAD_BUTTON_CLICK_L3);

    // Y: rising-edge camera preset cycle.
    const viewDown = gamepadButtonPressed(source, GAMEPAD_BUTTON_CYCLE_VIEW);
    intent.viewPressed = viewDown && !this._viewPrev;
    this._viewPrev = viewDown;

    return intent;
  }
}

// ============================================================================
// ARBITER
// ============================================================================

/**
 * Unified input arbiter. Combines a keyboard intent, a live gamepad source,
 * and an injected touch intent into one {@link UnifiedInputFrame} per tick
 * and tracks the tri-state active input source.
 *
 * Combination rules:
 * - Movement axes: sum of all surfaces, clamped to [-1, 1] (analog blend —
 *   a player can run with the left stick while the keyboard sits idle).
 * - Sprint / jetpack: logical OR across surfaces.
 * - Look deltas: summed (mouse deltas are applied by the app directly).
 * - View: OR of rising edges this frame.
 * - `activeSource`: gamepad > touch (active contact only) > keyboard;
 *   with no activity the previous claim persists (no flicker).
 */
export class HunterInputArbiter {
  /** Stateful gamepad axis/edge reader (exposed for tests). */
  public readonly gamepad = new GamepadMovementReader();

  private _activeSource: InputSource = 'keyboard';

  /** The surface currently driving the avatar. */
  public get activeSource(): InputSource {
    return this._activeSource;
  }

  /** Force the claimed source (tests / mode switches). */
  public setActiveSource(source: InputSource): void {
    this._activeSource = source;
  }

  /**
   * Arbitrate one frame.
   *
   * @param keyboard This frame's keyboard intent (from live key-down state).
   * @param gamepad  Live gamepad source, or null when no pad is connected.
   * @param touch    Touch intent injected by `HunterTouchControls` state.
   * @param contact  True while at least one finger is down on the touch
   *                 overlay (active contact — afterglow must pass false).
   * @param dt       Frame delta in seconds (drives right-stick orbit rate).
   */
  public arbitrate(
    keyboard: MovementIntent,
    gamepad: GamepadSourceLike | null,
    touch: MovementIntent,
    contact: boolean,
    dt: number,
  ): UnifiedInputFrame {
    const gp = this.gamepad.read(gamepad, dt);

    const frame: UnifiedInputFrame = {
      forward: clampUnit(keyboard.forward + gp.forward + touch.forward),
      strafe: clampUnit(keyboard.strafe + gp.strafe + touch.strafe),
      sprint: keyboard.sprint || gp.sprint || touch.sprint,
      jetpack: keyboard.jetpack || gp.jetpack || touch.jetpack,
      lookDX: gp.lookDX + touch.lookDX,
      lookDY: gp.lookDY + touch.lookDY,
      lookYawRate: clampLookRate(gp.lookYawRate + touch.lookYawRate),
      lookPitchRate: clampLookRate(gp.lookPitchRate + touch.lookPitchRate),
      viewPressed: keyboard.viewPressed || gp.viewPressed || touch.viewPressed,
      activeSource: this._activeSource,
    };

    // Tri-state source claim. Touch only claims on active finger contact so
    // inertial stick return never re-steals the source from a gamepad.
    if (intentActive(gp)) {
      this._activeSource = 'gamepad';
    } else if (contact || intentActive(touch)) {
      this._activeSource = 'touch';
    } else if (intentActive(keyboard)) {
      this._activeSource = 'keyboard';
    }
    // else: keep the previous claim (quiet frames must not flicker).
    frame.activeSource = this._activeSource;

    return frame;
  }
}

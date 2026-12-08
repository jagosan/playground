/**
 * HunterTouchControls — mobile virtual dual-stick + action overlay
 * (Spec 41 §3 Phase 3 / TASK-PLAY-088c, upgraded by Spec 44 §2.1–2.2 /
 * TASK-PLAY-091a: differential drag look → floating dynamic right virtual
 * stick with the continuous angular-velocity law + complete action cluster).
 *
 * Layout (full-viewport overlay, `touch-action: none` everywhere):
 *
 *   ┌────────────────────────────┬────────────────────────────┐
 *   │  LEFT MOVE STICK 50%       │   RIGHT LOOK STICK 50%     │
 *   │  (floating base at         │   (floating base at        │
 *   │   contact point)           │    contact; buttons claim  │
 *   │                            │    first — see below)      │
 *   ├────────────────────────────┼────────────────────────────┤
 *   │  (move stick contact)      │ [🔥][✨] [🤝][⚡] [🚀][🎥][👁️] │
 *   └────────────────────────────┴────────────────────────────┘
 *
 * Behaviour contract (Spec 44 §2.1):
 * - Auto-activates on touch devices ({@link isTouchDevice}) or via the
 *   `?touch=1` query flag ({@link touchModeRequested}).
 * - Left half: floating virtual thumbstick → camera-relative forward/strafe
 *   through the shared touch radial deadzone.
 * - Right half: floating dynamic LOOK stick anchored at the contact point.
 *   Deflection beyond `LOOK_DEADZONE_PX` maps through the Continuous Angular
 *   Velocity Law (`lookVelocityFromOffset`) to yaw/pitch rates capped at
 *   2.4 / 1.8 rad/s. Rates zero INSTANTLY on release (no coast); the nub
 *   visual springs back to center via a damped spring (k=260, c=20) that is
 *   pure afterglow — it never re-claims the `'touch'` input source.
 * - Action discs (🔥 FIRE, ✨ BIRDS, ⚡ RUN, 🤝 USE, 🚀 JET, 🎥 VIEW, 👁️ UI —
 *   Spec 45 §2.1: stacked icon + label spans, no `[` `]` brackets) claim
 *   pointer contact BEFORE look-stick routing (with `buttonClaimSlopPx`
 *   slop), so a thumb landing on any button never also orbits the camera.
 * - Active-contact semantics: `onContactChange(true)` fires only while a
 *   finger is down — stick return animations are passive afterglow and must
 *   not keep claiming the `'touch'` input source.
 *
 * NullEngine-safe: every DOM touch is feature-guarded; constructed with a
 * null/absent container the class is pure state — smoke suites drive it via
 * the `pointerDown/pointerMove/pointerUp` + `pressActionButton`/
 * `releaseActionButton` (+ legacy `pressJetButton`/`pressViewButton`) API.
 *
 * TypeScript strict compliance (verbatimModuleSyntax / import type /
 * noUncheckedIndexedAccess-safe indexed access).
 */

import {
  applyRadialDeadzone,
  TOUCH_MOVE_DEADZONE,
} from './HunterInputArbiter.ts';

// ============================================================================
// PURE HELPERS (headless-testable)
// ============================================================================

/** Max move-thumbstick throw radius in CSS pixels (Spec 41 Phase 3). */
export const STICK_MAX_RADIUS_PX = 64;

/** Default pointer-claim slop margin for action buttons (pixels). */
export const BUTTON_CLAIM_SLOP_PX = 6;

/** Right look-stick inner deadzone radius (Spec 44 §2.1): px ≤ 8 → zero. */
export const LOOK_DEADZONE_PX = 8;

/** Right look-stick outer radial clamp radius (Spec 44 §2.1). */
export const LOOK_MAX_RADIUS_PX = 54;

/** Right look-stick max yaw rate at full throw (rad/s, Spec 44 §2.1). */
export const LOOK_MAX_YAW_RATE_RAD_S = 2.4;

/** Right look-stick max pitch rate at full throw (rad/s, Spec 44 §2.1). */
export const LOOK_MAX_PITCH_RATE_RAD_S = 1.8;

/** Look-nub return spring stiffness (Spec 44 §2.1 damped spring k). */
export const NUB_SPRING_K = 260;

/** Look-nub return spring damping (Spec 44 §2.1 damped spring c). */
export const NUB_SPRING_C = 20;

/** Axis-aligned rectangle in viewport coordinates. */
export interface TouchButtonRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Viewport-space stick vector (camera-relative movement axes). */
export interface StickVector {
  forward: number;
  strafe: number;
}

/** Right look-stick angular velocity output (rad/s). */
export interface LookVelocity {
  /** Camera yaw rate (+1 = orbit like dragging right on screen). */
  yaw: number;
  /** Camera pitch rate (+1 = look up, matching drag-up semantics). */
  pitch: number;
}

/**
 * Convert a thumb offset from the stick origin into a normalized,
 * deadzoned camera-relative movement vector. Screen y grows downward, so
 * dragging the stick UP (dy < 0) means forward (+1 forward).
 */
export function stickVectorFromOffset(
  dxPx: number,
  dyPx: number,
  maxRadiusPx: number = STICK_MAX_RADIUS_PX,
): StickVector {
  const r = maxRadiusPx > 0 ? maxRadiusPx : STICK_MAX_RADIUS_PX;
  const dx = Number.isFinite(dxPx) ? dxPx : 0;
  const dy = Number.isFinite(dyPx) ? dyPx : 0;
  // Clamp throw to the stick circle first (radial clamp, no square corners).
  const dist = Math.hypot(dx, dy);
  const clampedX = dist > r ? (dx / dist) * r : dx;
  const clampedY = dist > r ? (dy / dist) * r : dy;
  const dz = applyRadialDeadzone(clampedX / r, clampedY / r, TOUCH_MOVE_DEADZONE);
  return { forward: -dz.y, strafe: dz.x };
}

/**
 * Continuous Angular Velocity Law for the floating right look stick
 * (Spec 44 §2.1). For deflection d = (dx, dy) and r = ‖d‖:
 *
 *   r ≤ R_dead                       → ω = (0, 0)
 *   r_norm = clamp((min(r,R_max) − R_dead) / (R_max − R_dead), 0, 1)
 *   ω_yaw   =  (dx / r) · r_norm · Ω_max,yaw      (Ω_max,yaw   = 2.4 rad/s)
 *   ω_pitch = −(dy / r) · r_norm · Ω_max,pitch    (Ω_max,pitch = 1.8 rad/s)
 *
 * Screen y grows downward, so the negation makes pushing the stick UP look
 * UP (positive pitch), matching mouse drag-up semantics in `HunterApp`.
 * Continuous in r across the clamp boundary (r_norm saturates at 1).
 */
export function lookVelocityFromOffset(
  dxPx: number,
  dyPx: number,
  deadzonePx: number = LOOK_DEADZONE_PX,
  maxRadiusPx: number = LOOK_MAX_RADIUS_PX,
  maxYawRadS: number = LOOK_MAX_YAW_RATE_RAD_S,
  maxPitchRadS: number = LOOK_MAX_PITCH_RATE_RAD_S,
): LookVelocity {
  const dx = Number.isFinite(dxPx) ? dxPx : 0;
  const dy = Number.isFinite(dyPx) ? dyPx : 0;
  const rDead = Math.max(0, Number.isFinite(deadzonePx) ? deadzonePx : LOOK_DEADZONE_PX);
  const rMax = Math.max(rDead + 1e-9, Number.isFinite(maxRadiusPx) ? maxRadiusPx : LOOK_MAX_RADIUS_PX);
  const r = Math.hypot(dx, dy);
  if (r <= rDead || r === 0) return { yaw: 0, pitch: 0 };
  const rNorm = Math.min(1, Math.max(0, (Math.min(r, rMax) - rDead) / (rMax - rDead)));
  const ux = dx / r;
  const uy = dy / r;
  return {
    yaw: ux * rNorm * maxYawRadS,
    pitch: -uy * rNorm * maxPitchRadS,
  };
}

/** One damped-spring integration result (position + velocity). */
export interface SpringState {
  pos: number;
  vel: number;
}

/**
 * Semi-implicit Euler damped-spring step toward `target`
 * (Spec 44 §2.1 nub return: k = 260, c = 20, ζ = c / (2√k) ≈ 0.62 →
 * underdamped single settle). Pure + NaN-safe; snaps to the target once
 * both |target − pos| and |vel| fall under 1e-4 so animations terminate.
 */
export function dampedSpringStep(
  pos: number,
  vel: number,
  target: number,
  k: number = NUB_SPRING_K,
  c: number = NUB_SPRING_C,
  dt: number = 1 / 60,
): SpringState {
  const p = Number.isFinite(pos) ? pos : target;
  const v = Number.isFinite(vel) ? vel : 0;
  if (!(dt > 0) || !Number.isFinite(dt)) return { pos: p, vel: v };
  const accel = k * (target - p) - c * v;
  let nextVel = v + accel * dt;
  let nextPos = p + nextVel * dt;
  if (Math.abs(target - nextPos) < 1e-4 && Math.abs(nextVel) < 1e-4) {
    nextPos = target;
    nextVel = 0;
  }
  return { pos: nextPos, vel: nextVel };
}

/**
 * Hit-test a point against action-button rectangles with a slop margin.
 * Rectangles are evaluated in priority order (first match wins), which is
 * how the overlay enforces "buttons claim before look-zone routing".
 */
export function hitTestActionButtons(
  x: number,
  y: number,
  rects: ReadonlyArray<[string, TouchButtonRect]>,
  slopPx: number = BUTTON_CLAIM_SLOP_PX,
): string | null {
  for (const [name, rect] of rects) {
    if (
      x >= rect.x - slopPx &&
      x <= rect.x + rect.width + slopPx &&
      y >= rect.y - slopPx &&
      y <= rect.y + rect.height + slopPx
    ) {
      return name;
    }
  }
  return null;
}

/** True on devices exposing touch capability (pointer or touch events). */
export function isTouchDevice(scope: {
  navigator?: { maxTouchPoints?: number };
  window?: { ontouchstart?: unknown };
} = globalThis as {
  navigator?: { maxTouchPoints?: number };
  window?: { ontouchstart?: unknown };
}): boolean {
  if (scope.navigator && typeof scope.navigator.maxTouchPoints === 'number') {
    if (scope.navigator.maxTouchPoints > 0) return true;
  }
  return scope.window !== undefined && 'ontouchstart' in scope.window;
}

/** True when a URL search string carries the `?touch=1` force flag. */
export function touchModeRequested(search?: string): boolean {
  if (typeof search !== 'string') return false;
  return /(?:^|[?&])touch=1(?:&|$)/.test(search);
}

// ============================================================================
// CALLBACKS / OPTIONS
// ============================================================================

/** The complete Spec 44 §2.2 touch action cluster button identities. */
export const TOUCH_ACTION_NAMES = [
  'fire',
  'birds',
  'jet',
  'sprint',
  'interact',
  'view',
  'ui',
] as const;

export type TouchActionName = (typeof TOUCH_ACTION_NAMES)[number];

/**
 * Spec 45 §2.1 DOM content contract for one circular glassmorphic action
 * disc: a stacked icon span + short UPPERCASE label span (no `[` `]` square
 * brackets in any visible text). Pure data — safe under NullEngine.
 */
export interface TouchActionButtonSpec {
  name: TouchActionName;
  /** Button element id inside `#frontier-touch-controls`. */
  id: string;
  /** Emoji glyph rendered in `.frontier-touch-action-icon`. */
  icon: string;
  /** UPPERCASE text rendered in `.frontier-touch-action-label`. */
  label: string;
  /** Accessibility label for the whole disc. */
  ariaLabel: string;
}

/**
 * Spec 45 §2.1 action-disc table (drives `buildDom`, hit-test rects and the
 * smoke suites from one single source of truth).
 */
export const TOUCH_ACTION_BUTTON_SPECS: ReadonlyArray<TouchActionButtonSpec> = [
  { name: 'fire', id: 'btn-touch-fire', icon: '\u{1F525}', label: 'FIRE', ariaLabel: 'Fire blaster' },
  { name: 'birds', id: 'btn-touch-birds', icon: '\u2728', label: 'BIRDS', ariaLabel: 'Launch micro-missile salvo' },
  { name: 'sprint', id: 'btn-touch-sprint', icon: '\u26A1', label: 'RUN', ariaLabel: 'Toggle sprint' },
  { name: 'interact', id: 'btn-touch-interact', icon: '\u{1F91D}', label: 'USE', ariaLabel: 'Interact / quest' },
  { name: 'jet', id: 'btn-touch-jet', icon: '\u{1F680}', label: 'JET', ariaLabel: 'Hold to ignite jetpack' },
  { name: 'view', id: 'btn-touch-view', icon: '\u{1F3A5}', label: 'VIEW', ariaLabel: 'Cycle camera view preset' },
  { name: 'ui', id: 'btn-touch-ui', icon: '\u{1F440}', label: 'UI', ariaLabel: 'Toggle HUD visibility' },
];

export interface HunterTouchControlsCallbacks {
  /** Left thumbstick state changed (camera-relative axes, deadzoned). */
  onMove?: (forward: number, strafe: number) => void;
  /** Right look-stick angular velocity changed (rad/s) — zero on release. */
  onLookVelocity?: (yawRadPerS: number, pitchRadPerS: number) => void;
  /** [🚀 JET] hold state changed. */
  onJetpackHold?: (held: boolean) => void;
  /** [🎥 VIEW] tapped (tap edge, not hold). */
  onViewPress?: () => void;
  /** [🔥 FIRE] pressed (immediate edge; hold tracked via `fireHeld`). */
  onFirePress?: () => void;
  /** [✨ BIRDS] tapped (missile salvo edge). */
  onBirdsPress?: () => void;
  /** [⚡ RUN] tapped — sprint latch toggled to the new state. */
  onSprintToggle?: (latched: boolean) => void;
  /** [🤝 USE] tapped (quest interact edge). */
  onInteractPress?: () => void;
  /** [👁️ UI] tapped (HUD visibility toggle edge; app owns visibility). */
  onUiToggle?: () => void;
  /** True while at least one finger is down on the overlay. */
  onContactChange?: (active: boolean) => void;
}

export interface HunterTouchControlsOptions {
  /** Overlay mount container. Null/absent → headless state-only mode. */
  container?: HTMLElement | null;
  /** Move thumbstick throw radius (CSS px). */
  stickMaxRadiusPx?: number;
  /** Action-button claim slop (CSS px). */
  buttonClaimSlopPx?: number;
  /** Right look-stick inner deadzone radius (CSS px). */
  lookDeadzonePx?: number;
  /** Right look-stick outer radial clamp radius (CSS px). */
  lookMaxRadiusPx?: number;
  /** Multiplier applied to the right-stick angular rates (sensitivity). */
  lookSensitivity?: number;
}

// ============================================================================
// CONTROLS
// ============================================================================

type ZoneMode = 'move' | 'look';

/** What a pointer-down was claimed by: a zone or a named action button. */
export type PointerClaim = ZoneMode | TouchActionName;

interface ActivePointer {
  id: number;
  mode: ZoneMode;
  originX: number;
  originY: number;
  lastX: number;
  lastY: number;
}

/**
 * Mobile overlay driving the Spec 44 §2.1–2.2 dual-stick + action cluster.
 * Works in two modes: DOM (container provided + browser globals present) and
 * pure headless state (drive `pointerDown/pointerMove/pointerUp`,
 * `pressActionButton`, etc.).
 */
export class HunterTouchControls {
  public readonly stickMaxRadiusPx: number;
  public readonly buttonClaimSlopPx: number;
  public readonly lookDeadzonePx: number;
  public readonly lookMaxRadiusPx: number;
  public readonly lookSensitivity: number;

  private readonly callbacks: HunterTouchControlsCallbacks;
  private readonly container: HTMLElement | null;
  private overlay: HTMLElement | null = null;
  private stickBase: HTMLElement | null = null;
  private stickKnob: HTMLElement | null = null;
  private lookBase: HTMLElement | null = null;
  private lookNub: HTMLElement | null = null;
  private readonly actionBtns = new Map<TouchActionName, HTMLElement>();
  private detachDom: (() => void) | null = null;
  private nubRafHandle: number | null = null;

  private readonly pointers = new Map<number, ActivePointer>();
  private _move: StickVector = { forward: 0, strafe: 0 };
  private _lookVelocity: LookVelocity = { yaw: 0, pitch: 0 };
  private _jetHeld = false;
  private _fireHeld = false;
  private _sprintLatched = false;
  private _contact = false;
  private _disposed = false;

  constructor(
    options: HunterTouchControlsOptions = {},
    callbacks: HunterTouchControlsCallbacks = {},
  ) {
    this.stickMaxRadiusPx =
      options.stickMaxRadiusPx !== undefined && options.stickMaxRadiusPx > 0
        ? options.stickMaxRadiusPx
        : STICK_MAX_RADIUS_PX;
    this.buttonClaimSlopPx =
      options.buttonClaimSlopPx !== undefined
        ? options.buttonClaimSlopPx
        : BUTTON_CLAIM_SLOP_PX;
    this.lookDeadzonePx =
      options.lookDeadzonePx !== undefined && Number.isFinite(options.lookDeadzonePx)
        ? Math.max(0, options.lookDeadzonePx)
        : LOOK_DEADZONE_PX;
    this.lookMaxRadiusPx =
      options.lookMaxRadiusPx !== undefined && options.lookMaxRadiusPx > this.lookDeadzonePx
        ? options.lookMaxRadiusPx
        : LOOK_MAX_RADIUS_PX;
    this.lookSensitivity =
      options.lookSensitivity !== undefined && Number.isFinite(options.lookSensitivity)
        ? options.lookSensitivity
        : 1;
    this.callbacks = callbacks;
    this.container =
      options.container !== undefined && options.container !== null
        ? options.container
        : typeof document !== 'undefined'
          ? document.body
          : null;

    if (this.container !== null && typeof document !== 'undefined') {
      this.buildDom();
    }
  }

  // --------------------------------------------------------------------------
  // STATE GETTERS
  // --------------------------------------------------------------------------

  /** Current left-stick camera-relative movement vector (deadzoned). */
  public get move(): StickVector {
    return this._move;
  }

  /** Current right look-stick angular velocity (rad/s; zero when released). */
  public get lookVelocity(): LookVelocity {
    return this._lookVelocity;
  }

  /** True while [🚀 JET] is held down. */
  public get jetpackHeld(): boolean {
    return this._jetHeld;
  }

  /** True while [🔥 FIRE] is held down (tap also fires immediately). */
  public get fireHeld(): boolean {
    return this._fireHeld;
  }

  /** True while the [⚡ RUN] sprint latch is engaged (tap-to-toggle). */
  public get sprintLatched(): boolean {
    return this._sprintLatched;
  }

  /** True while at least one finger is in contact with the overlay. */
  public get hasContact(): boolean {
    return this._contact;
  }

  /** Number of fingers currently tracked in the stick zones. */
  public get activePointerCount(): number {
    return this.pointers.size;
  }

  // --------------------------------------------------------------------------
  // PROGRAMMATIC API (headless tests + programmatic driving)
  // --------------------------------------------------------------------------

  /**
   * Route a pointer-down at viewport (x, y). When `buttonRects` are given,
   * action buttons claim contact FIRST (within `buttonClaimSlopPx` slop):
   * a hit dispatches the button's press behavior (fire edge, jet hold,
   * sprint toggle, …) and never falls through to the look stick. Otherwise
   * the point routes by screen half: left → move stick, right → floating
   * look stick. Returns the claimed zone or button name.
   */
  public pointerDown(
    id: number,
    x: number,
    y: number,
    buttonRects?: ReadonlyArray<[string, TouchButtonRect]>,
    viewportWidth?: number,
  ): PointerClaim | null {
    if (this._disposed) return null;

    if (buttonRects && buttonRects.length > 0) {
      const hit = hitTestActionButtons(x, y, buttonRects, this.buttonClaimSlopPx);
      if (hit !== null && isTouchActionName(hit)) {
        this.pressActionButton(hit);
        return hit;
      }
    }

    if (this.pointers.has(id)) return null;

    const width =
      viewportWidth !== undefined && viewportWidth > 0
        ? viewportWidth
        : typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
          ? window.innerWidth
          : 2 * x; // fallback: contact lands exactly on the half split
    const mode: ZoneMode = x < width / 2 ? 'move' : 'look';
    this.pointers.set(id, { id, mode, originX: x, originY: y, lastX: x, lastY: y });
    this.setContact(true);

    if (mode === 'move') {
      this.applyStickFromOrigin(id);
      this.positionStickVisual(x, y);
    } else {
      // Floating look stick: origin anchored at contact, velocity starts 0
      // (deflection is zero at the anchor point).
      this.applyLookFromOrigin(id);
      this.positionLookVisual(x, y);
      this.stopNubSpring();
    }
    return mode;
  }

  /**
   * Feed a pointer-move; the move stick recomputes, the look stick
   * re-evaluates the angular velocity law from the anchor origin.
   */
  public pointerMove(id: number, x: number, y: number): void {
    if (this._disposed) return;
    const p = this.pointers.get(id);
    if (!p) return;
    if (p.mode === 'move') {
      p.lastX = x;
      p.lastY = y;
      this.applyStickFromOrigin(id);
      this.positionKnobVisual(p);
    } else {
      p.lastX = x;
      p.lastY = y;
      this.applyLookFromOrigin(id);
      this.positionLookKnobVisual(p);
    }
  }

  /**
   * Release a pointer: move stick returns to center, look-stick rates zero
   * INSTANTLY (no residual coast), contact count decays. The nub visual
   * springs back passively (never re-claims 'touch').
   */
  public pointerUp(id: number): void {
    if (this._disposed) return;
    const p = this.pointers.get(id);
    if (!p) return;
    this.pointers.delete(id);
    if (p.mode === 'move') {
      this.applyStickFromOrigin(id); // recompute from remaining move pointers
      this.positionStickVisual(null, null);
    } else {
      this.applyLookFromOrigin(id); // recompute from remaining look fingers
      if (this.nubDeflected(p)) this.startNubSpring(p);
      this.positionLookVisual(null, null);
    }
    if (this.pointers.size === 0) this.setContact(false);
  }

  /**
   * Dispatch an action-button press by name (headless + DOM listeners share
   * this entry point). Fire emits an immediate edge and raises the hold;
   * sprint toggles the latch; jet raises the hold; taps emit single edges.
   */
  public pressActionButton(name: TouchActionName): void {
    if (this._disposed) return;
    switch (name) {
      case 'fire':
        this.callbacks.onFirePress?.();
        if (!this._fireHeld) this._fireHeld = true;
        this.setContact(true);
        this.markButtonActive('fire', true);
        break;
      case 'birds':
        this.callbacks.onBirdsPress?.();
        break;
      case 'jet':
        this.pressJetButton();
        break;
      case 'sprint': {
        const next = !this._sprintLatched;
        this._sprintLatched = next;
        this.callbacks.onSprintToggle?.(next);
        this.markButtonActive('sprint', next);
        break;
      }
      case 'interact':
        this.callbacks.onInteractPress?.();
        break;
      case 'view':
        this.pressViewButton();
        break;
      case 'ui':
        this.callbacks.onUiToggle?.();
        break;
    }
  }

  /** Release an action-button hold (fire/jet). Tap buttons are no-ops. */
  public releaseActionButton(name: TouchActionName): void {
    if (this._disposed) return;
    switch (name) {
      case 'fire':
        if (!this._fireHeld) return;
        this._fireHeld = false;
        this.markButtonActive('fire', false);
        if (this.pointers.size === 0) this.setContact(false);
        break;
      case 'jet':
        this.releaseJetButton();
        break;
      default:
        break;
    }
  }

  /** Start holding [🚀 JET] (edge to the app: jetpack ignition). */
  public pressJetButton(): void {
    if (this._disposed || this._jetHeld) return;
    this._jetHeld = true;
    this.setContact(true);
    this.callbacks.onJetpackHold?.(true);
    this.markButtonActive('jet', true);
  }

  /** Release [🚀 JET]. */
  public releaseJetButton(): void {
    if (this._disposed || !this._jetHeld) return;
    this._jetHeld = false;
    this.callbacks.onJetpackHold?.(false);
    this.markButtonActive('jet', false);
    if (this.pointers.size === 0) this.setContact(false);
  }

  /** Tap [🎥 VIEW] — emits one view-cycle edge. */
  public pressViewButton(): void {
    if (this._disposed) return;
    this.callbacks.onViewPress?.();
  }

  // --------------------------------------------------------------------------
  // DISPOSE
  // --------------------------------------------------------------------------

  public dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.stopNubSpring();
    if (this._jetHeld) {
      this._jetHeld = false;
      this.callbacks.onJetpackHold?.(false);
    }
    this._fireHeld = false;
    this._sprintLatched = false;
    this._lookVelocity = { yaw: 0, pitch: 0 };
    if (this.pointers.size > 0) {
      this.pointers.clear();
      this.setContact(false);
    }
    if (this.detachDom) {
      this.detachDom();
      this.detachDom = null;
    }
    if (this.overlay && this.overlay.parentNode) {
      this.overlay.parentNode.removeChild(this.overlay);
    }
    this.overlay = null;
    this.stickBase = null;
    this.stickKnob = null;
    this.lookBase = null;
    this.lookNub = null;
    this.actionBtns.clear();
  }

  // --------------------------------------------------------------------------
  // INTERNALS
  // --------------------------------------------------------------------------

  private setContact(active: boolean): void {
    const next =
      active || this.pointers.size > 0 || this._jetHeld || this._fireHeld;
    if (next === this._contact) return;
    this._contact = next;
    this.callbacks.onContactChange?.(next);
  }

  /** Recompute the move vector from any surviving 'move' pointers. */
  private applyStickFromOrigin(_id: number): void {
    let forward = 0;
    let strafe = 0;
    for (const p of this.pointers.values()) {
      if (p.mode !== 'move') continue;
      const v = stickVectorFromOffset(
        p.lastX - p.originX,
        p.lastY - p.originY,
        this.stickMaxRadiusPx,
      );
      forward = v.forward;
      strafe = v.strafe;
    }
    if (forward === this._move.forward && strafe === this._move.strafe) return;
    this._move = { forward, strafe };
    this.callbacks.onMove?.(forward, strafe);
  }

  /**
   * Recompute the right look-stick angular velocity from any surviving
   * 'look' pointers via the Continuous Angular Velocity Law. With no look
   * fingers the rates zero INSTANTLY and the zero edge is emitted.
   */
  private applyLookFromOrigin(_id: number): void {
    let yaw = 0;
    let pitch = 0;
    for (const p of this.pointers.values()) {
      if (p.mode !== 'look') continue;
      const v = lookVelocityFromOffset(
        p.lastX - p.originX,
        p.lastY - p.originY,
        this.lookDeadzonePx,
        this.lookMaxRadiusPx,
      );
      yaw = v.yaw;
      pitch = v.pitch;
    }
    yaw *= this.lookSensitivity;
    pitch *= this.lookSensitivity;
    if (yaw === this._lookVelocity.yaw && pitch === this._lookVelocity.pitch) return;
    this._lookVelocity = { yaw, pitch };
    this.callbacks.onLookVelocity?.(yaw, pitch);
  }

  private markButtonActive(name: TouchActionName, active: boolean): void {
    const btn = this.actionBtns.get(name);
    if (!btn || typeof btn.classList === 'undefined') return;
    if (active) btn.classList.add('is-active');
    else btn.classList.remove('is-active');
  }

  private nubDeflected(p: ActivePointer): boolean {
    return Math.hypot(p.lastX - p.originX, p.lastY - p.originY) > 0.5;
  }

  // -- DOM construction / wiring ---------------------------------------------

  private buildDom(): void {
    if (typeof document === 'undefined' || this.container === null) return;

    const overlay = document.createElement('div');
    overlay.id = 'frontier-touch-controls';
    overlay.className = 'frontier-touch-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.touchAction = 'none';

    const stickBase = document.createElement('div');
    stickBase.className = 'frontier-touch-stick-base';
    const stickKnob = document.createElement('div');
    stickKnob.className = 'frontier-touch-stick-knob';
    stickBase.appendChild(stickKnob);

    const lookBase = document.createElement('div');
    lookBase.className = 'frontier-touch-look-base';
    const lookNub = document.createElement('div');
    lookNub.className = 'frontier-touch-look-nub';
    lookBase.appendChild(lookNub);

    // Spec 45 §2.1: each disc mounts stacked <span class="frontier-touch-action-icon">
    // + <span class="frontier-touch-action-label"> children — no `[` `]` brackets.
    overlay.appendChild(stickBase);
    overlay.appendChild(lookBase);
    for (const spec of TOUCH_ACTION_BUTTON_SPECS) {
      const btn = document.createElement('button');
      btn.id = spec.id;
      btn.className = `frontier-touch-action-btn frontier-touch-${spec.name}-btn`;
      const icon = document.createElement('span');
      icon.className = 'frontier-touch-action-icon';
      icon.textContent = spec.icon;
      const label = document.createElement('span');
      label.className = 'frontier-touch-action-label';
      label.textContent = spec.label;
      btn.appendChild(icon);
      btn.appendChild(label);
      btn.setAttribute('aria-label', spec.ariaLabel);
      overlay.appendChild(btn);
      this.actionBtns.set(spec.name, btn);
    }
    this.container.appendChild(overlay);

    this.overlay = overlay;
    this.stickBase = stickBase;
    this.stickKnob = stickKnob;
    this.lookBase = lookBase;
    this.lookNub = lookNub;

    // --- button listeners (claim first via stopPropagation + rects) ---------
    // Pointerdown dispatches the press immediately (no click latency); hold
    // buttons (fire/jet) also listen for pointerup/cancel to release.
    const cleanups: Array<() => void> = [];
    for (const spec of TOUCH_ACTION_BUTTON_SPECS) {
      const name = spec.name;
      const btn = this.actionBtns.get(name);
      if (!btn) continue;
      const down = (e: Event): void => {
        e.preventDefault();
        e.stopPropagation();
        this.pressActionButton(name);
      };
      const up = (e: Event): void => {
        e.preventDefault();
        e.stopPropagation();
        this.releaseActionButton(name);
      };
      btn.addEventListener('pointerdown', down, { passive: false });
      btn.addEventListener('pointerup', up, { passive: false });
      btn.addEventListener('pointercancel', up, { passive: false });
      cleanups.push(() => {
        btn.removeEventListener('pointerdown', down);
        btn.removeEventListener('pointerup', up);
        btn.removeEventListener('pointercancel', up);
      });
    }

    // --- overlay routing (buttons above already stopPropagation; rects() ----
    // --- re-checks every action button with slop before stick routing) -----
    const rects = (): Array<[string, TouchButtonRect]> => {
      const out: Array<[string, TouchButtonRect]> = [];
      for (const spec of TOUCH_ACTION_BUTTON_SPECS) {
        const r = rectOf(this.actionBtns.get(spec.name) ?? null);
        if (r) out.push([spec.name, r]);
      }
      return out;
    };
    const onDown = (e: PointerEvent): void => {
      e.preventDefault();
      this.pointerDown(e.pointerId, e.clientX, e.clientY, rects());
      try {
        this.overlay?.setPointerCapture?.(e.pointerId);
      } catch {
        // Synthetic or cancelled pointer IDs may throw InvalidStateError.
      }
    };
    const onMoveEv = (e: PointerEvent): void => {
      e.preventDefault();
      this.pointerMove(e.pointerId, e.clientX, e.clientY);
    };
    const onUp = (e: PointerEvent): void => {
      e.preventDefault();
      this.pointerUp(e.pointerId);
      try {
        this.overlay?.releasePointerCapture?.(e.pointerId);
      } catch {
        // Ignore if pointer was never captured.
      }
    };
    overlay.addEventListener('pointerdown', onDown, { passive: false });
    overlay.addEventListener('pointermove', onMoveEv, { passive: false });
    overlay.addEventListener('pointerup', onUp, { passive: false });
    overlay.addEventListener('pointercancel', onUp, { passive: false });

    this.detachDom = () => {
      for (const fn of cleanups) fn();
      overlay.removeEventListener('pointerdown', onDown);
      overlay.removeEventListener('pointermove', onMoveEv);
      overlay.removeEventListener('pointerup', onUp);
      overlay.removeEventListener('pointercancel', onUp);
    };
  }

  private positionStickVisual(x: number | null, y: number | null): void {
    if (!this.stickBase) return;
    if (x === null || y === null) {
      this.stickBase.classList.remove('is-active');
      this.positionKnobVisual(null);
      return;
    }
    this.stickBase.style.left = `${x - this.stickMaxRadiusPx}px`;
    this.stickBase.style.top = `${y - this.stickMaxRadiusPx}px`;
    this.stickBase.classList.add('is-active');
  }

  private positionKnobVisual(p: ActivePointer | null): void {
    const knob = this.stickKnob;
    if (!knob) return;
    if (!p) {
      knob.style.transform = 'translate(0px, 0px)';
      return;
    }
    let dx = p.lastX - p.originX;
    let dy = p.lastY - p.originY;
    const dist = Math.hypot(dx, dy);
    if (dist > this.stickMaxRadiusPx && dist > 0) {
      const k = this.stickMaxRadiusPx / dist;
      dx *= k;
      dy *= k;
    }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  private positionLookVisual(x: number | null, y: number | null): void {
    if (!this.lookBase) return;
    if (x === null || y === null) {
      this.lookBase.classList.remove('is-active');
      return;
    }
    this.lookBase.style.left = `${x - this.lookMaxRadiusPx}px`;
    this.lookBase.style.top = `${y - this.lookMaxRadiusPx}px`;
    this.lookBase.classList.add('is-active');
  }

  private positionLookKnobVisual(p: ActivePointer | null): void {
    const nub = this.lookNub;
    if (!nub) return;
    if (!p) {
      nub.style.transform = 'translate(0px, 0px)';
      return;
    }
    let dx = p.lastX - p.originX;
    let dy = p.lastY - p.originY;
    const dist = Math.hypot(dx, dy);
    if (dist > this.lookMaxRadiusPx && dist > 0) {
      const k = this.lookMaxRadiusPx / dist;
      dx *= k;
      dy *= k;
    }
    nub.style.transform = `translate(${dx}px, ${dy}px)`;
  }

  // -- damped-spring nub return (visual only, passive afterglow) -------------

  /**
   * Animate the look nub back to its base center with the Spec 44 damped
   * spring (k=260, c=20) after release. Runs only while the pointer zones
   * report no contact — the spring never re-claims 'touch' (it is purely
   * visual; input state was already zeroed on pointerUp).
   */
  private startNubSpring(released: ActivePointer): void {
    this.stopNubSpring();
    if (typeof requestAnimationFrame !== 'function' || !this.lookNub) return;
    let dx = released.lastX - released.originX;
    let dy = released.lastY - released.originY;
    const dist = Math.hypot(dx, dy);
    if (dist > this.lookMaxRadiusPx && dist > 0) {
      const k = this.lookMaxRadiusPx / dist;
      dx *= k;
      dy *= k;
    }
    let spring: SpringStateX = { x: dx, y: dy, vx: 0, vy: 0 };
    let last: number | null = null;
    const tick = (tMs: number): void => {
      if (this._disposed || !this.lookNub) return;
      const dt = last === null ? 1 / 60 : Math.min(0.05, (tMs - last) / 1000);
      last = tMs;
      const sx = dampedSpringStep(spring.x, spring.vx, 0, NUB_SPRING_K, NUB_SPRING_C, dt);
      const sy = dampedSpringStep(spring.y, spring.vy, 0, NUB_SPRING_K, NUB_SPRING_C, dt);
      spring = { x: sx.pos, y: sy.pos, vx: sx.vel, vy: sy.vel };
      this.lookNub.style.transform =
        `translate(${spring.x.toFixed(2)}px, ${spring.y.toFixed(2)}px)`;
      const settled = spring.x === 0 && spring.y === 0 && spring.vx === 0 && spring.vy === 0;
      if (settled) {
        this.nubRafHandle = null;
        return;
      }
      this.nubRafHandle = requestAnimationFrame(tick);
    };
    this.nubRafHandle = requestAnimationFrame(tick);
  }

  private stopNubSpring(): void {
    if (this.nubRafHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.nubRafHandle);
    }
    this.nubRafHandle = null;
  }
}

/** Local 2D spring carrier for the nub return animation. */
interface SpringStateX {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/** True when a hit-test hit names a known action button. */
function isTouchActionName(name: string): name is TouchActionName {
  return (TOUCH_ACTION_NAMES as readonly string[]).includes(name);
}

/** Viewport bounding rect of an element, or null when headless/undisposed. */
function rectOf(el: HTMLElement | null): TouchButtonRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (!Number.isFinite(r.width) || r.width === 0) return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

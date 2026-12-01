/**
 * HunterTouchControls — mobile virtual dual-stick + action overlay
 * (Spec 41 §3 Phase 3 / TASK-PLAY-088c — the generic-skin module for the
 * spec's `MandoTouchControls.ts` deliverable, per the Spec 43 IP hygiene
 * rename convention).
 *
 * Layout (full-viewport overlay, `touch-action: none` everywhere):
 *
 *   ┌────────────────────────────┬────────────────────────────┐
 *   │  LEFT LOOK/MOVE ZONE 50%   │   RIGHT LOOK ZONE 50%      │
 *   │  (floating thumbstick:     │   (drag to orbit camera;   │
 *   │   base appears at contact) │    buttons claim first)    │
 *   ├────────────────────────────┼────────────────────────────┤
 *   │  (move stick contact)      │  [🎥 VIEW]   [🚀 JET-hold]  │
 *   └────────────────────────────┴────────────────────────────┘
 *
 * Behaviour contract:
 * - Auto-activates on touch devices ({@link isTouchDevice}) or via the
 *   `?touch=1` query flag ({@link touchModeRequested}).
 * - Left half: floating virtual thumbstick → camera-relative forward/strafe
 *   through the shared touch radial deadzone.
 * - Right half: look zone — drag deltas stream to `onLookDelta` in virtual
 *   mouse pixels (same units as mouse drag-look).
 * - Action buttons ([🚀 JET] hold, [🎥 VIEW] tap) claim pointer contact
 *   BEFORE look-zone routing (with `buttonClaimSlopPx` slop), so a thumb
 *   landing on JET never also twitches the camera.
 * - Active-contact semantics: `onContactChange(true)` fires only while a
 *   finger is down — stick return-to-center animation is passive afterglow
 *   and must not keep claiming the `'touch'` input source.
 *
 * NullEngine-safe: every DOM touch is feature-guarded; constructed with a
 * null/absent container the class is pure state — smoke suites drive it via
 * the `zonePointerDown/Move/Up` + `pressJetButton()` programmatic API.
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

/** Max thumbstick throw radius in CSS pixels (Spec 41 Phase 3 overlay). */
export const STICK_MAX_RADIUS_PX = 64;

/** Default pointer-claim slop margin for action buttons (pixels). */
export const BUTTON_CLAIM_SLOP_PX = 6;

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

export interface HunterTouchControlsCallbacks {
  /** Left thumbstick state changed (camera-relative axes, deadzoned). */
  onMove?: (forward: number, strafe: number) => void;
  /** Right look-zone drag delta in virtual mouse pixels. */
  onLookDelta?: (dxPx: number, dyPx: number) => void;
  /** [🚀 JET] hold state changed. */
  onJetpackHold?: (held: boolean) => void;
  /** [🎥 VIEW] tapped (tap edge, not hold). */
  onViewPress?: () => void;
  /** True while at least one finger is down on the overlay. */
  onContactChange?: (active: boolean) => void;
}

export interface HunterTouchControlsOptions {
  /** Overlay mount container. Null/absent → headless state-only mode. */
  container?: HTMLElement | null;
  /** Thumbstick throw radius (CSS px). */
  stickMaxRadiusPx?: number;
  /** Action-button claim slop (CSS px). */
  buttonClaimSlopPx?: number;
  /** Multiplier applied to raw look-zone pixel deltas (sensitivity). */
  lookSensitivity?: number;
}

// ============================================================================
// CONTROLS
// ============================================================================

type ZoneMode = 'move' | 'look';

interface ActivePointer {
  id: number;
  mode: ZoneMode;
  originX: number;
  originY: number;
  lastX: number;
  lastY: number;
}

/**
 * Mobile overlay driving the Spec 41 Phase 3 touch requirements. Works in
 * two modes: DOM (container provided + browser globals present) and pure
 * headless state (drive `zonePointerDown/Move/Up`, `pressJetButton`, etc.).
 */
export class HunterTouchControls {
  public readonly stickMaxRadiusPx: number;
  public readonly buttonClaimSlopPx: number;
  public readonly lookSensitivity: number;

  private readonly callbacks: HunterTouchControlsCallbacks;
  private readonly container: HTMLElement | null;
  private overlay: HTMLElement | null = null;
  private stickBase: HTMLElement | null = null;
  private stickKnob: HTMLElement | null = null;
  private jetBtn: HTMLElement | null = null;
  private viewBtn: HTMLElement | null = null;
  private detachDom: (() => void) | null = null;

  private readonly pointers = new Map<number, ActivePointer>();
  private _move: StickVector = { forward: 0, strafe: 0 };
  private _jetHeld = false;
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

  /** True while [🚀 JET] is held down. */
  public get jetpackHeld(): boolean {
    return this._jetHeld;
  }

  /** True while at least one finger is in contact with the overlay. */
  public get hasContact(): boolean {
    return this._contact;
  }

  /** Number of fingers currently tracked. */
  public get activePointerCount(): number {
    return this.pointers.size;
  }

  // --------------------------------------------------------------------------
  // PROGRAMMATIC API (headless tests + programmatic driving)
  // --------------------------------------------------------------------------

  /**
   * Route a pointer-down at viewport (x, y). When `buttonRects` are given,
   * action buttons claim contact first (within `buttonClaimSlopPx` slop):
   * a hit on the jet button starts the jetpack hold, a hit on the view
   * button emits `onViewPress`, and neither falls through to the look zone.
   * Otherwise the point routes by screen half: left → move stick, right →
   * look zone. Returns the claimed mode (or 'jet'/'view'/null).
   */
  public pointerDown(
    id: number,
    x: number,
    y: number,
    buttonRects?: ReadonlyArray<[string, TouchButtonRect]>,
    viewportWidth?: number,
  ): 'move' | 'look' | 'jet' | 'view' | null {
    if (this._disposed) return null;

    if (buttonRects && buttonRects.length > 0) {
      const hit = hitTestActionButtons(x, y, buttonRects, this.buttonClaimSlopPx);
      if (hit === 'jet') {
        this.pressJetButton();
        return 'jet';
      }
      if (hit === 'view') {
        this.pressViewButton();
        return 'view';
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
    }
    return mode;
  }

  /** Feed a pointer-move; move stick recomputes, look zone streams deltas. */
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
      const dx = (x - p.lastX) * this.lookSensitivity;
      const dy = (y - p.lastY) * this.lookSensitivity;
      p.lastX = x;
      p.lastY = y;
      if ((dx !== 0 || dy !== 0) && this.callbacks.onLookDelta) {
        this.callbacks.onLookDelta(dx, dy);
      }
    }
  }

  /** Release a pointer: stick returns to center, contact count decays. */
  public pointerUp(id: number): void {
    if (this._disposed) return;
    const p = this.pointers.get(id);
    if (!p) return;
    this.pointers.delete(id);
    if (p.mode === 'move') {
      this.applyStickFromOrigin(id); // recompute from remaining move pointers
      this.positionStickVisual(null, null);
    }
    if (this.pointers.size === 0) this.setContact(false);
  }

  /** Start holding [🚀 JET] (edge to the app: jetpack ignition). */
  public pressJetButton(): void {
    if (this._disposed || this._jetHeld) return;
    this._jetHeld = true;
    this.setContact(true);
    this.callbacks.onJetpackHold?.(true);
  }

  /** Release [🚀 JET]. */
  public releaseJetButton(): void {
    if (this._disposed || !this._jetHeld) return;
    this._jetHeld = false;
    this.callbacks.onJetpackHold?.(false);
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
    if (this._jetHeld) {
      this._jetHeld = false;
      this.callbacks.onJetpackHold?.(false);
    }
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
    this.jetBtn = null;
    this.viewBtn = null;
  }

  // --------------------------------------------------------------------------
  // INTERNALS
  // --------------------------------------------------------------------------

  private setContact(active: boolean): void {
    const next = active || this.pointers.size > 0 || this._jetHeld;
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

  // -- DOM construction / wiring ---------------------------------------------

  private buildDom(): void {
    if (typeof document === 'undefined' || this.container === null) return;

    const overlay = document.createElement('div');
    overlay.id = 'frontier-touch-controls';
    overlay.className = 'frontier-touch-overlay';
    overlay.setAttribute('aria-hidden', 'true');

    const stickBase = document.createElement('div');
    stickBase.className = 'frontier-touch-stick-base';
    const stickKnob = document.createElement('div');
    stickBase.appendChild(stickKnob);

    const jetBtn = document.createElement('button');
    jetBtn.className = 'frontier-touch-action-btn frontier-touch-jet-btn';
    jetBtn.textContent = '[🚀 JET]';
    jetBtn.setAttribute('aria-label', 'Hold to ignite jetpack');

    const viewBtn = document.createElement('button');
    viewBtn.className = 'frontier-touch-action-btn frontier-touch-view-btn';
    viewBtn.textContent = '[🎥 VIEW]';
    viewBtn.setAttribute('aria-label', 'Cycle camera view preset');

    overlay.appendChild(stickBase);
    overlay.appendChild(jetBtn);
    overlay.appendChild(viewBtn);
    this.container.appendChild(overlay);

    this.overlay = overlay;
    this.stickBase = stickBase;
    this.stickKnob = stickKnob;
    this.jetBtn = jetBtn;
    this.viewBtn = viewBtn;

    // --- button listeners (claim first via stopPropagation + rects) ---------
    const jetDown = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      this.pressJetButton();
    };
    const jetUp = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      this.releaseJetButton();
    };
    const viewTap = (e: Event): void => {
      e.preventDefault();
      e.stopPropagation();
      this.pressViewButton();
    };
    jetBtn.addEventListener('pointerdown', jetDown);
    jetBtn.addEventListener('pointerup', jetUp);
    jetBtn.addEventListener('pointercancel', jetUp);
    viewBtn.addEventListener('pointerdown', viewTap);

    // --- overlay routing -----------------------------------------------------
    const rects = (): Array<[string, TouchButtonRect]> => {
      const out: Array<[string, TouchButtonRect]> = [];
      const jb = rectOf(this.jetBtn);
      if (jb) out.push(['jet', jb]);
      const vb = rectOf(this.viewBtn);
      if (vb) out.push(['view', vb]);
      return out;
    };
    const onDown = (e: PointerEvent): void => {
      // Buttons above already stopPropagation; rects() re-checks with slop.
      this.pointerDown(e.pointerId, e.clientX, e.clientY, rects());
      this.overlay?.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e: PointerEvent): void => {
      this.pointerMove(e.pointerId, e.clientX, e.clientY);
    };
    const onUp = (e: PointerEvent): void => {
      this.pointerUp(e.pointerId);
      this.overlay?.releasePointerCapture?.(e.pointerId);
    };
    overlay.addEventListener('pointerdown', onDown);
    overlay.addEventListener('pointermove', onMove);
    overlay.addEventListener('pointerup', onUp);
    overlay.addEventListener('pointercancel', onUp);

    this.detachDom = () => {
      jetBtn.removeEventListener('pointerdown', jetDown);
      jetBtn.removeEventListener('pointerup', jetUp);
      jetBtn.removeEventListener('pointercancel', jetUp);
      viewBtn.removeEventListener('pointerdown', viewTap);
      overlay.removeEventListener('pointerdown', onDown);
      overlay.removeEventListener('pointermove', onMove);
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
}

/** Viewport bounding rect of an element, or null when headless/undisposed. */
function rectOf(el: HTMLElement | null): TouchButtonRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (!Number.isFinite(r.width) || r.width === 0) return null;
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

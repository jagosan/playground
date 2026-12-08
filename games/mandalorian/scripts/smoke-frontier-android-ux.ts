/**
 * Spec 44 Phase 4 smoke verification suite & build gate (TASK-PLAY-091d).
 *
 * Headless, 100% NullEngine-safe + synthetic DOM end-to-end verification of
 * Frontier Hunter (Dustport) Android Mobile UX, Virtual Dual-Sticks &
 * Fullscreen PWA (`specs/44-mandalorian-android-mobile-ux-and-pwa.md`):
 *
 *   1. Right virtual stick continuous angular velocity law (`lookVelocityFromOffset`),
 *      inner deadzone (`<= 8px`), outer radial clamp (`54px`), max rates
 *      (`2.4 rad/s` yaw, `1.8 rad/s` pitch), damped spring nub return
 *      (`k = 260, c = 20`), and immediate zeroing on release (`pointerUp`)
 *      with zero residual camera drift in `HunterApp`.
 *   2. Button-first claim isolation (`[🔥 FIRE]`, `[✨ BIRDS]`, `[🚀 JET]`,
 *      `[⚡ RUN]`, `[🤝 USE]`, `[🎥 VIEW]`, `[👁️ UI]`) with 6px slop margin
 *      never leaking touches into the right look stick (both headless rect list
 *      and synthetic DOM overlay with `getBoundingClientRect` + `touch-action: none`).
 *   3. Passive afterglow invariant: `hasContact` returns `false` immediately
 *      on `pointerUp`, and visual nub return spring never re-claims `'touch'`
 *      in `HunterInputArbiter` (allowing keyboard/gamepad preemption).
 *   4. `HunterHaptics` safe no-op in Node + exact pattern verification with
 *      mock `navigator.vibrate` (`uiTap` 15, `blasterFire` 18, `birdsSalvo`
 *      [15,25,15,25,30], `jetpackIgnite` [15,30,20] rising-edge only,
 *      `hitImpact` 40 with 200ms throttle, `FH_HAPTICS` storage toggle), plus
 *      DPR clamping (`<= 1.5`), safe-area HUD CSS, and first-tap Audio +
 *      Fullscreen unlock pill (`#frontier-audio-unlock`).
 *   5. PWA manifest (`display: "fullscreen"`), `sw.js` (`fh-pwa-v1`), and
 *      PNG icon files exist and validate, plus `vite build` emits them into
 *      `dist/` and all tracked files pass strict IP hygiene.
 *
 * Spec 45 Phase 3 (TASK-PLAY-092c) build-gate extension:
 *   6. Circular glassmorphic action discs (`specs/45-...-touch-visual-polish.md`):
 *      all 7 buttons render `.frontier-touch-action-icon` +
 *      `.frontier-touch-action-label` spans with bracket-free FIRE/BIRDS/
 *      JET/RUN/USE/VIEW/UI text, `hunter-hud.css` enforces
 *      `border-radius: 50%` on `.frontier-touch-action-btn`, the compact
 *      `@media` collapses `.hunter-landmarks ul`, and the top-right utility
 *      row coordinates (`#btn-touch-ui` / `#btn-touch-view`) never overlap.
 *
 * Run:
 *   npx tsx scripts/smoke-frontier-android-ux.ts   (from games/mandalorian)
 *   npx tsx games/mandalorian/scripts/smoke-frontier-android-ux.ts (from root)
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  HunterApp,
  MOBILE_DPR_CAP,
  hardwareScalingLevel,
} from '../src/client/HunterApp.ts';
import {
  HunterInputArbiter,
  emptyMovementIntent,
} from '../src/client/HunterInputArbiter.ts';
import type { MovementIntent } from '../src/client/HunterInputArbiter.ts';
import {
  HunterTouchControls,
  lookVelocityFromOffset,
  dampedSpringStep,
  hitTestActionButtons,
  TOUCH_ACTION_BUTTON_SPECS,
  BUTTON_CLAIM_SLOP_PX,
  LOOK_DEADZONE_PX,
  LOOK_MAX_RADIUS_PX,
  LOOK_MAX_YAW_RATE_RAD_S,
  LOOK_MAX_PITCH_RATE_RAD_S,
  NUB_SPRING_K,
  NUB_SPRING_C,
  TOUCH_ACTION_NAMES,
} from '../src/client/HunterTouchControls.ts';
import type {
  TouchActionName,
  TouchButtonRect,
} from '../src/client/HunterTouchControls.ts';
import {
  HunterHaptics,
  HAPTICS_STORAGE_TAG,
  HAPTICS_UI_TAP_MS,
  HAPTICS_BLASTER_FIRE_MS,
  HAPTICS_BIRDS_SALVO_MS,
  HAPTICS_JETPACK_IGNITE_MS,
  HAPTICS_HIT_IMPACT_MS,
  HAPTICS_HIT_THROTTLE_MS,
} from '../src/audio/HunterHaptics.ts';
import { SPRINT_SPEED, WALK_SPEED } from '../src/HunterPhysics.ts';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let checks = 0;
let failures = 0;

function check(cond: boolean, label: string): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`  ✘ FAIL: ${label}`);
  } else {
    console.log(`  ✔ ${label}`);
  }
}

function approx(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function readPkgText(rel: string): string {
  return readFileSync(path.join(PACKAGE_ROOT, rel), 'utf8');
}

function normPattern(p: number | number[]): string {
  return Array.isArray(p) ? p.join(',') : String(p);
}

// ===========================================================================
// 1. RIGHT VIRTUAL STICK CONTINUOUS ANGULAR VELOCITY LAW, DEADZONE, CLAMP &
//    IMMEDIATE ZEROING ON RELEASE (Spec 44 §2.1 & Phase 4 Gate 1)
// ===========================================================================
section('1. Right Virtual Stick Continuous Angular Velocity Law, Deadzone (<=8px), Clamp (54px) & Release Zeroing');
{
  check(LOOK_DEADZONE_PX === 8, '1.1 LOOK_DEADZONE_PX === 8');
  check(LOOK_MAX_RADIUS_PX === 54, '1.2 LOOK_MAX_RADIUS_PX === 54');
  check(LOOK_MAX_YAW_RATE_RAD_S === 2.4, '1.3 LOOK_MAX_YAW_RATE_RAD_S === 2.4 rad/s');
  check(LOOK_MAX_PITCH_RATE_RAD_S === 1.8, '1.4 LOOK_MAX_PITCH_RATE_RAD_S === 1.8 rad/s');
  check(NUB_SPRING_K === 260 && NUB_SPRING_C === 20, '1.5 Damped spring constants k=260, c=20');

  // Deadzone (r <= 8px) -> strictly zero angular velocity
  const v0 = lookVelocityFromOffset(0, 0);
  const vIn1 = lookVelocityFromOffset(4, -5); // hypot = 6.403 <= 8
  const vEdge = lookVelocityFromOffset(8, 0); // exactly 8px
  const vDiagEdge = lookVelocityFromOffset(4.8, -6.4); // 3-4-5 triangle: hypot(4.8, -6.4) === 8.0
  check(
    v0.yaw === 0 && v0.pitch === 0 &&
      vIn1.yaw === 0 && vIn1.pitch === 0 &&
      vEdge.yaw === 0 && vEdge.pitch === 0 &&
      vDiagEdge.yaw === 0 && vDiagEdge.pitch === 0,
    '1.6 Deflections inside or on the 8px deadzone ring evaluate to (0, 0)',
  );

  // Continuity just beyond deadzone boundary
  const vEps = lookVelocityFromOffset(8 + 1e-6, 0);
  check(
    vEps.yaw > 0 && vEps.yaw < 1e-4 && vEps.pitch === 0,
    '1.7 Angular velocity law is continuous across the 8px deadzone boundary',
  );

  // Midpoint deflection: r = 31px -> r_norm = (31 - 8)/(54 - 8) = 23/46 = 0.5
  const vMidRight = lookVelocityFromOffset(31, 0);
  const vMidUp = lookVelocityFromOffset(0, -31); // screen-up dy < 0 -> positive pitch
  const vMidDown = lookVelocityFromOffset(0, 31);
  check(
    approx(vMidRight.yaw, 1.2, 1e-9) && approx(vMidRight.pitch, 0, 1e-9),
    `1.8 Half throw right (31px) yields yaw = +1.2 rad/s (got ${vMidRight.yaw})`,
  );
  check(
    approx(vMidUp.pitch, 0.9, 1e-9) && approx(vMidDown.pitch, -0.9, 1e-9),
    `1.9 Half throw up/down (+/-31px) yields pitch = +/-0.9 rad/s`,
  );

  // Outer radial clamp at 54px and beyond
  const vMaxRight = lookVelocityFromOffset(54, 0);
  const vOverRight = lookVelocityFromOffset(250, 0);
  check(
    approx(vMaxRight.yaw, 2.4, 1e-9) && approx(vOverRight.yaw, 2.4, 1e-9),
    '1.10 Outer radial clamp (54px and 250px) saturates yaw at 2.4 rad/s',
  );

  const vMaxUp = lookVelocityFromOffset(0, -54);
  const vOverUp = lookVelocityFromOffset(0, -300);
  check(
    approx(vMaxUp.pitch, 1.8, 1e-9) && approx(vOverUp.pitch, 1.8, 1e-9),
    '1.11 Outer radial clamp (54px and 300px) saturates pitch at +1.8 rad/s',
  );

  // Diagonal throw beyond 54px preserves direction vector u_hat = (dx/r, dy/r)
  const dxDiag = 120;
  const dyDiag = -90; // r = 150 > 54 -> r_norm = 1
  const rDiag = Math.hypot(dxDiag, dyDiag);
  const vDiag = lookVelocityFromOffset(dxDiag, dyDiag);
  check(
    approx(vDiag.yaw, (dxDiag / rDiag) * 2.4, 1e-9) &&
      approx(vDiag.pitch, -(dyDiag / rDiag) * 1.8, 1e-9),
    '1.12 Diagonal over-throw clamps r_norm=1 while preserving unit direction u_hat',
  );

  // Interactive right-stick pointer lifecycle & immediate zeroing on release
  const emittedVel: Array<{ yaw: number; pitch: number }> = [];
  const controls = new HunterTouchControls(
    { container: null },
    {
      onLookVelocity: (yaw, pitch) => {
        emittedVel.push({ yaw, pitch });
      },
    },
  );

  const claim = controls.pointerDown(1, 600, 300, undefined, 800);
  check(claim === 'look', '1.13 Right-half pointerDown claims look stick');
  check(
    controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
    '1.14 Initial anchor contact has zero look velocity',
  );

  controls.pointerMove(1, 606, 296); // hypot(6, -4) = 7.21 <= 8
  check(
    controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
    '1.15 Sub-deadzone pointerMove maintains zero look velocity',
  );

  controls.pointerMove(1, 654, 300); // +54px right -> 2.4 rad/s yaw
  check(
    approx(controls.lookVelocity.yaw, 2.4, 1e-9) &&
      approx(controls.lookVelocity.pitch, 0, 1e-9),
    '1.16 Full 54px right deflection reaches 2.4 rad/s yaw',
  );

  controls.pointerUp(1);
  const lastEmitted = emittedVel[emittedVel.length - 1];
  check(
    controls.lookVelocity.yaw === 0 &&
      controls.lookVelocity.pitch === 0 &&
      lastEmitted !== undefined &&
      lastEmitted.yaw === 0 &&
      lastEmitted.pitch === 0,
    '1.17 pointerUp immediately zeroes lookVelocity and emits (0, 0) callback',
  );
  controls.dispose();

  // Live NullEngine HunterApp camera integration: continuous orbit while held,
  // zero drift after release
  const engine = new NullEngine();
  const app = new HunterApp(engine, null);
  const appTouch = app.enableTouchControls(null);
  const yaw0 = app.cameraYaw;
  const pitch0 = app.cameraPitch;

  appTouch.pointerDown(2, 600, 300, undefined, 800);
  appTouch.pointerMove(2, 654, 246); // +54px right, -54px up
  for (let i = 0; i < 30; i++) {
    app.update(1 / 60);
  }
  const yawHeld = app.cameraYaw;
  const pitchHeld = app.cameraPitch;
  check(
    yawHeld < yaw0 - 0.5 && pitchHeld > pitch0 + 0.3,
    `1.18 Right stick continuously orbits HunterApp camera while held (Δyaw=${(yawHeld - yaw0).toFixed(3)}, Δpitch=${(pitchHeld - pitch0).toFixed(3)})`,
  );

  appTouch.pointerUp(2);
  for (let i = 0; i < 30; i++) {
    app.update(1 / 60);
  }
  check(
    approx(app.cameraYaw, yawHeld, 1e-12) && approx(app.cameraPitch, pitchHeld, 1e-12),
    '1.19 Camera yaw and pitch stop immediately on pointerUp with zero residual coast',
  );
  app.dispose();
}

// ===========================================================================
// 2. BUTTON-FIRST CLAIM ISOLATION FOR ALL 7 ACTION/UTILITY BUTTONS
//    (Spec 44 §2.2 & Phase 4 Gate 2)
// ===========================================================================
section('2. Button-First Claim Isolation ([🔥 FIRE], [✨ BIRDS], [🚀 JET], [⚡ RUN], [🤝 USE], [🎥 VIEW], [👁️ UI])');
{
  check(
    TOUCH_ACTION_NAMES.join(',') === 'fire,birds,jet,sprint,interact,view,ui',
    '2.1 TOUCH_ACTION_NAMES enumerates all 7 combat, traversal, and HUD actions',
  );
  check(BUTTON_CLAIM_SLOP_PX === 6, '2.2 BUTTON_CLAIM_SLOP_PX === 6px slop margin');

  // All 7 buttons positioned on the right half of an 800x450 landscape viewport
  const clusterRects: ReadonlyArray<[TouchActionName, TouchButtonRect]> = [
    ['fire', { x: 520, y: 320, width: 56, height: 56 }],
    ['birds', { x: 588, y: 320, width: 56, height: 56 }],
    ['jet', { x: 656, y: 320, width: 56, height: 56 }],
    ['sprint', { x: 724, y: 320, width: 56, height: 56 }],
    ['interact', { x: 588, y: 252, width: 56, height: 56 }],
    ['view', { x: 656, y: 252, width: 56, height: 56 }],
    ['ui', { x: 724, y: 252, width: 56, height: 56 }],
  ];

  let lookVelocityCount = 0;
  const counts: Record<TouchActionName, number> = {
    fire: 0,
    birds: 0,
    jet: 0,
    sprint: 0,
    interact: 0,
    view: 0,
    ui: 0,
  };

  const controls = new HunterTouchControls(
    { container: null },
    {
      onLookVelocity: () => {
        lookVelocityCount += 1;
      },
      onFirePress: () => {
        counts.fire += 1;
      },
      onBirdsPress: () => {
        counts.birds += 1;
      },
      onJetpackHold: (held) => {
        if (held) counts.jet += 1;
      },
      onSprintToggle: () => {
        counts.sprint += 1;
      },
      onInteractPress: () => {
        counts.interact += 1;
      },
      onViewPress: () => {
        counts.view += 1;
      },
      onUiToggle: () => {
        counts.ui += 1;
      },
    },
  );

  // Test center hit AND +5px slop-edge hit for every button, plus subsequent
  // drag across the right half of the screen: must NEVER leak into look stick.
  let ptrId = 100;
  for (const [name, rect] of clusterRects) {
    const cx = rect.x + rect.width / 2;
    const cy = rect.y + rect.height / 2;
    ptrId += 1;
    const claimCenter = controls.pointerDown(ptrId, cx, cy, clusterRects, 800);
    // Drag pointer wildly across right look zone while held
    controls.pointerMove(ptrId, cx + 80, cy - 70);
    controls.pointerUp(ptrId);
    controls.releaseActionButton(name);

    // Also test slop edge (rect.x - 5 is within the 6px slop band)
    const slopX = rect.x - (BUTTON_CLAIM_SLOP_PX - 1);
    const slopY = rect.y + rect.height / 2;
    const slopHit = hitTestActionButtons(slopX, slopY, clusterRects, BUTTON_CLAIM_SLOP_PX);

    check(
      claimCenter === name &&
        slopHit === name &&
        counts[name] === 1 &&
        lookVelocityCount === 0 &&
        controls.lookVelocity.yaw === 0 &&
        controls.lookVelocity.pitch === 0,
      `2.3 [${name.toUpperCase()}] claims pointer (center + 6px slop), triggers action, and leaks 0 look velocity on drag`,
    );
  }

  check(
    controls.activePointerCount === 0 && lookVelocityCount === 0,
    '2.4 Zero look-stick pointers or velocity events leaked across all 7 button interactions',
  );
  controls.dispose();

  // Full HunterApp integration for all 7 touch buttons
  const engine = new NullEngine();
  const app = new HunterApp(engine, null);
  const tc = app.enableTouchControls(null);

  // 1) [🔥 FIRE]
  const bolts0 = app.bolts.length;
  tc.pressActionButton('fire');
  tc.releaseActionButton('fire');
  app.update(1 / 60);
  check(app.bolts.length === bolts0 + 1, '2.5 [🔥 FIRE] touch button fires blaster bolt in HunterApp');

  // 2) [✨ BIRDS]
  let birdsCalled = 0;
  const origBirds = app.launchBirds.bind(app);
  app.launchBirds = () => {
    birdsCalled += 1;
    return origBirds();
  };
  tc.pressActionButton('birds');
  app.update(1 / 60);
  check(birdsCalled === 1, '2.6 [✨ BIRDS] touch button triggers micro-missile salvo in HunterApp');

  // 3) [🚀 JET]
  const z0 = app.hunter.z;
  tc.pressActionButton('jet');
  for (let i = 0; i < 30; i++) app.update(1 / 60);
  check(
    app.hunter.isJetpacking && app.hunter.z > z0,
    '2.7 [🚀 JET] touch button hold ignites jetpack and climbs in HunterApp',
  );
  tc.releaseActionButton('jet');
  app.update(1 / 60);
  check(!app.hunter.isJetpacking, '2.8 [🚀 JET] release cuts jetpack thrust');

  // 4) [⚡ RUN] sprint toggle
  const appSprint = new HunterApp(engine, null);
  const tcSprint = appSprint.enableTouchControls(null);
  appSprint.cameraYaw = 0;
  tcSprint.pointerDown(201, 120, 300, undefined, 800);
  tcSprint.pointerMove(201, 120, 236); // full forward left stick
  tcSprint.pressActionButton('sprint'); // latch ON
  for (let i = 0; i < 90; i++) appSprint.update(1 / 60);
  const vSprint = Math.hypot(appSprint.hunter.vx, appSprint.hunter.vy);
  check(
    tcSprint.sprintLatched && Math.abs(vSprint - SPRINT_SPEED) < 0.05,
    `2.9 [⚡ RUN] touch toggle latches sprint to ${SPRINT_SPEED} m/s (got ${vSprint.toFixed(2)})`,
  );
  tcSprint.pressActionButton('sprint'); // toggle OFF
  for (let i = 0; i < 60; i++) appSprint.update(1 / 60);
  const vWalk = Math.hypot(appSprint.hunter.vx, appSprint.hunter.vy);
  check(
    !tcSprint.sprintLatched && Math.abs(vWalk - WALK_SPEED) < 0.2,
    `2.10 [⚡ RUN] second tap unlatches sprint back to walk speed ${WALK_SPEED} m/s`,
  );
  appSprint.dispose();

  // 5) [🤝 USE] interact
  let interactCalled = 0;
  const origInteract = app.interact.bind(app);
  app.interact = () => {
    interactCalled += 1;
    return origInteract();
  };
  tc.pressActionButton('interact');
  app.update(1 / 60);
  check(interactCalled === 1, '2.11 [🤝 USE] touch button dispatches app.interact()');

  // 6) [🎥 VIEW] camera preset cycle
  const preset0 = app.cameraPreset;
  tc.pressActionButton('view');
  app.update(1 / 60);
  check(app.cameraPreset !== preset0, '2.12 [🎥 VIEW] touch button cycles camera preset');

  // 7) [👁️ UI] HUD visibility toggle (keeps touch controls active)
  let toggleHudCount = 0;
  const origToggleHud = app.toggleHud.bind(app);
  app.toggleHud = () => {
    toggleHudCount += 1;
    origToggleHud();
  };
  tc.pressActionButton('ui');
  app.update(1 / 60);
  check(
    toggleHudCount === 1 && app.touchControls === tc,
    '2.13 [👁️ UI] touch button toggles HUD visibility while keeping touch controls mounted',
  );
  app.dispose();
}

// ===========================================================================
// 3. PASSIVE AFTERGLOW INVARIANT & SYNTHETIC DOM OVERLAY VERIFICATION
//    (Spec 44 §2.1 & Phase 4 Gate 3)
// ===========================================================================
section('3. Passive Afterglow Invariant: hasContact === false Immediately on pointerUp & Spring Never Re-Claims Touch');
{
  // Synthetic DOM harness with requestAnimationFrame queue to drive the visual
  // damped-spring nub return after pointerUp and prove hasContact stays false.
  interface SynthEl {
    id: string;
    tagName: string;
    className: string;
    textContent: string;
    style: Record<string, string>;
    attributes: Map<string, string>;
    parentNode: SynthEl | null;
    children: SynthEl[];
    classList: {
      add: (c: string) => void;
      remove: (c: string) => void;
      contains: (c: string) => boolean;
    };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    appendChild: (c: SynthEl) => SynthEl;
    removeChild: (c: SynthEl) => SynthEl;
    addEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
    removeEventListener: (t: string, fn: (e: unknown) => void) => void;
    getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
    listenerOptions: Map<string, unknown[]>;
  }

  const buttonRectMap: Record<string, { left: number; top: number; width: number; height: number }> = {
    'btn-touch-fire': { left: 520, top: 320, width: 56, height: 56 },
    'btn-touch-birds': { left: 588, top: 320, width: 56, height: 56 },
    'btn-touch-jet': { left: 656, top: 320, width: 56, height: 56 },
    'btn-touch-sprint': { left: 724, top: 320, width: 56, height: 56 },
    'btn-touch-interact': { left: 588, top: 252, width: 56, height: 56 },
    'btn-touch-view': { left: 656, top: 252, width: 56, height: 56 },
    'btn-touch-ui': { left: 724, top: 252, width: 56, height: 56 },
  };

  function createSynthEl(tag = 'div'): SynthEl {
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    const listenerOptions = new Map<string, unknown[]>();
    const el: SynthEl = {
      id: '',
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      style: {},
      attributes: attrs,
      parentNode: null,
      children: [],
      listenerOptions,
      classList: {
        add: (c: string) => void classes.add(c),
        remove: (c: string) => void classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      setAttribute: (k: string, v: string) => void attrs.set(k, v),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      appendChild: (c: SynthEl) => {
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      removeChild: (c: SynthEl) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener: (t: string, _fn: (e: unknown) => void, opts?: unknown) => {
        const list = listenerOptions.get(t) ?? [];
        list.push(opts);
        listenerOptions.set(t, list);
      },
      removeEventListener: () => undefined,
      getBoundingClientRect: () =>
        buttonRectMap[el.id] ?? { left: 0, top: 0, width: 800, height: 450 },
    };
    return el;
  }

  const prevDoc = (globalThis as { document?: unknown }).document;
  const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
  const prevCaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

  const rafQueue = new Map<number, (tMs: number) => void>();
  let nextRafId = 1;
  Object.defineProperty(globalThis, 'requestAnimationFrame', {
    value: (cb: (tMs: number) => void): number => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, 'cancelAnimationFrame', {
    value: (id: number): void => {
      rafQueue.delete(id);
    },
    configurable: true,
  });

  const synthBody = createSynthEl('body');
  const synthDoc = {
    body: synthBody,
    documentElement: createSynthEl('html'),
    createElement: (tag: string) => createSynthEl(tag),
  };
  Object.defineProperty(globalThis, 'document', {
    value: synthDoc,
    configurable: true,
  });

  try {
    const contactTransitions: boolean[] = [];
    const controls = new HunterTouchControls(
      { container: synthBody as unknown as HTMLElement },
      {
        onContactChange: (active) => {
          contactTransitions.push(active);
        },
      },
    );

    const overlay = synthBody.children.find((c) => c.id === 'frontier-touch-controls');
    check(overlay !== undefined, '3.1 Synthetic DOM mounts #frontier-touch-controls overlay');
    check(
      overlay?.style.touchAction === 'none',
      '3.2 Overlay sets touch-action: none to prevent browser pinch-zoom/scroll',
    );
    const downOpts = overlay?.listenerOptions.get('pointerdown') ?? [];
    check(
      downOpts.some(
        (o) => typeof o === 'object' && o !== null && (o as { passive?: boolean }).passive === false,
      ),
      '3.3 Overlay registers pointer listeners with { passive: false }',
    );

    // Verify all 7 DOM buttons were created with expected IDs
    const expectedIds = [
      'btn-touch-fire',
      'btn-touch-birds',
      'btn-touch-sprint',
      'btn-touch-interact',
      'btn-touch-jet',
      'btn-touch-view',
      'btn-touch-ui',
    ];
    const mountedIds = (overlay?.children ?? []).map((c) => c.id).filter((id) => id.length > 0);
    check(
      expectedIds.every((id) => mountedIds.includes(id)),
      `3.4 Overlay mounts all 7 action button DOM nodes (${mountedIds.join(', ')})`,
    );

    // Engage right look stick, deflect to 54px, then release
    const arbiter = new HunterInputArbiter();
    const kbIdle: MovementIntent = emptyMovementIntent();
    const kbMove: MovementIntent = { ...emptyMovementIntent(), forward: 1 };

    controls.pointerDown(10, 620, 200, undefined, 800);
    controls.pointerMove(10, 674, 146); // deflected 54px right, 54px up
    check(controls.hasContact === true, '3.5 hasContact is true while finger is physically down');

    const touchActiveFrame = arbiter.arbitrate(
      kbIdle,
      null,
      { ...emptyMovementIntent(), forward: 0 },
      controls.hasContact,
      1 / 60,
    );
    check(
      touchActiveFrame.activeSource === 'touch',
      '3.6 HunterInputArbiter claims "touch" while hasContact is true',
    );

    // Release finger: hasContact MUST drop to false immediately, while the
    // damped-spring nub animation is scheduled on requestAnimationFrame.
    controls.pointerUp(10);
    check(
      controls.hasContact === false,
      '3.7 hasContact returns false IMMEDIATELY on pointerUp (zero afterglow)',
    );
    check(
      controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
      '3.8 lookVelocity is (0, 0) immediately on pointerUp',
    );
    check(
      rafQueue.size === 1,
      '3.9 Visual nub return damped spring is active in background after release',
    );

    // Step the spring animation across frames while checking arbiter source:
    // even while the nub is visibly springing back to center, hasContact remains
    // false and keyboard/gamepad immediately preempts 'touch'.
    let clockMs = 0;
    let springFrames = 0;
    let contactEverTrueDuringSpring = false;
    while (rafQueue.size > 0 && springFrames < 240) {
      const entries = [...rafQueue.entries()];
      rafQueue.clear();
      clockMs += 1000 / 60;
      for (const [, cb] of entries) {
        cb(clockMs);
      }
      if (controls.hasContact) contactEverTrueDuringSpring = true;
      springFrames += 1;
    }

    check(
      !contactEverTrueDuringSpring &&
        contactTransitions.join(',') === 'true,false',
      '3.10 Damped-spring nub return never re-raises hasContact during its entire trajectory',
    );
    check(
      springFrames > 5 && springFrames < 240 && rafQueue.size === 0,
      `3.11 Visual nub damped spring converges and settles cleanly to (0, 0) in ${springFrames} frames`,
    );

    const postReleaseArb = arbiter.arbitrate(
      kbMove,
      null,
      emptyMovementIntent(),
      controls.hasContact,
      1 / 60,
    );
    check(
      postReleaseArb.activeSource === 'keyboard',
      '3.12 Keyboard/gamepad immediately reclaims arbiter source after pointerUp without afterglow lock',
    );

    // Pure dampedSpringStep sanity
    const sStep = dampedSpringStep(54, 0, 0, NUB_SPRING_K, NUB_SPRING_C, 1 / 60);
    check(
      sStep.pos < 54 && sStep.vel < 0,
      '3.13 dampedSpringStep accelerates deflected nub back toward origin',
    );

    controls.dispose();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
    if (prevRaf === undefined) {
      delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    } else {
      Object.defineProperty(globalThis, 'requestAnimationFrame', { value: prevRaf, configurable: true });
    }
    if (prevCaf === undefined) {
      delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
    } else {
      Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: prevCaf, configurable: true });
    }
  }
}

// ===========================================================================
// 4. HUNTERHAPTICS SAFE NO-OP IN NODE + MOCK VIBRATE PATTERN VERIFICATION,
//    DPR CLAMPING & SAFE-AREA HUD / AUDIO UNLOCK (Spec 44 §2.3–2.4 & Gate 4)
// ===========================================================================
section('4. HunterHaptics Safe No-Op in Node + Pattern Verification, DPR Clamp (<=1.5) & Safe-Area HUD');
{
  // 4A. Safe no-op in headless Node (no navigator.vibrate)
  const nodeHaptics = new HunterHaptics({ navigator: null, storage: null });
  check(
    nodeHaptics.enabled === true &&
      nodeHaptics.uiTap() === false &&
      nodeHaptics.blasterFire() === false &&
      nodeHaptics.birdsSalvo() === false &&
      nodeHaptics.jetpackIgnite() === false &&
      nodeHaptics.hitImpact() === false &&
      nodeHaptics.pulseCount === 0,
    '4.1 HunterHaptics is a 100% safe no-op when navigator.vibrate is absent (Node / iOS Safari)',
  );

  // 4B. Pattern verification with mock navigator.vibrate + fake clock + storage
  const pulses: string[] = [];
  let nowMs = 5000;
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string): string | null => store.get(k) ?? null,
    setItem: (k: string, v: string): void => void store.set(k, v),
  };
  const mockNav = {
    vibrate: (pattern: number | number[]): boolean => {
      pulses.push(normPattern(pattern));
      return true;
    },
  };

  const haptics = new HunterHaptics({
    navigator: mockNav,
    storage: mockStorage,
    now: () => nowMs,
  });

  check(
    HAPTICS_UI_TAP_MS === 15 &&
      HAPTICS_BLASTER_FIRE_MS === 18 &&
      HAPTICS_BIRDS_SALVO_MS.join(',') === '15,25,15,25,30' &&
      HAPTICS_JETPACK_IGNITE_MS.join(',') === '15,30,20' &&
      HAPTICS_HIT_IMPACT_MS === 40 &&
      HAPTICS_HIT_THROTTLE_MS === 200 &&
      HAPTICS_STORAGE_TAG === 'FH_HAPTICS',
    '4.2 Haptic pattern constants match Spec 44 §2.4 table',
  );

  check(haptics.uiTap() === true && pulses[pulses.length - 1] === '15', '4.3 uiTap() vibrates 15 ms');
  check(
    haptics.blasterFire() === true && pulses[pulses.length - 1] === '18',
    '4.4 blasterFire() vibrates 18 ms',
  );
  check(
    haptics.birdsSalvo() === true && pulses[pulses.length - 1] === '15,25,15,25,30',
    '4.5 birdsSalvo() vibrates [15, 25, 15, 25, 30] ms',
  );
  check(
    haptics.jetpackIgnite() === true && pulses[pulses.length - 1] === '15,30,20',
    '4.6 jetpackIgnite() vibrates [15, 30, 20] ms',
  );

  // Hit impact 200ms throttle verification
  check(
    haptics.hitImpact() === true && pulses[pulses.length - 1] === '40',
    '4.7 First hitImpact() vibrates 40 ms',
  );
  nowMs += 150;
  check(
    haptics.hitImpact() === false,
    '4.8 Second hitImpact() within 200 ms window is throttled',
  );
  nowMs += 60; // total +210ms >= 200ms
  check(
    haptics.hitImpact() === true && pulses[pulses.length - 1] === '40',
    '4.9 hitImpact() fires again once >= 200 ms have elapsed',
  );

  // Persistence toggle in localStorage['FH_HAPTICS']
  haptics.setEnabled(false);
  const countBeforeDisabled = pulses.length;
  check(
    !haptics.enabled &&
      store.get('FH_HAPTICS') === '0' &&
      !haptics.blasterFire() &&
      pulses.length === countBeforeDisabled,
    '4.10 setEnabled(false) persists FH_HAPTICS="0" and suppresses all vibrations',
  );
  haptics.setEnabled(true);
  check(
    haptics.enabled && store.get('FH_HAPTICS') === '1' && haptics.uiTap(),
    '4.11 setEnabled(true) persists FH_HAPTICS="1" and restores vibrations',
  );

  // 4C. DPR clamping (<= 1.5 on mobile/touch) & safe-area CSS verification
  check(
    MOBILE_DPR_CAP === 1.5 &&
      approx(hardwareScalingLevel(3.0, true), 1 / 1.5, 1e-12) &&
      approx(hardwareScalingLevel(2.75, true), 1 / 1.5, 1e-12) &&
      approx(hardwareScalingLevel(1.25, true), 1 / 1.25, 1e-12) &&
      hardwareScalingLevel(3.0, false) === 1,
    '4.12 DPR is clamped to <= 1.5 on mobile/touch devices (hardwareScalingLevel = 1 / min(dpr, 1.5))',
  );

  const hudCss = readPkgText('src/ui/hunter-hud.css');
  check(
    hudCss.includes('env(safe-area-inset-top') &&
      hudCss.includes('env(safe-area-inset-right') &&
      hudCss.includes('env(safe-area-inset-bottom') &&
      hudCss.includes('env(safe-area-inset-left') &&
      hudCss.includes('@media (max-height: 520px), (pointer: coarse)') &&
      hudCss.includes('#frontier-audio-unlock') &&
      hudCss.includes('.hunter-portrait-hint'),
    '4.13 hunter-hud.css includes safe-area insets, compact landscape @media, portrait hint, and audio unlock pill',
  );
}

// ===========================================================================
// 5. PWA MANIFEST, SERVICE WORKER, ICONS, VITE BUILD DIST/ GATE & IP HYGIENE
//    (Spec 44 §2.5 & Phase 4 Gate 5)
// ===========================================================================
section('5. Fullscreen PWA Manifest, Service Worker (fh-pwa-v1), Icons, Vite Build dist/ & IP Hygiene');
await (async () => {
  // 5A. Source manifest validation
  const mfRaw = readPkgText('public/manifest.webmanifest');
  const mf = JSON.parse(mfRaw) as {
    name: string;
    short_name: string;
    id: string;
    start_url: string;
    scope: string;
    display: string;
    display_override: string[];
    orientation: string;
    theme_color: string;
    background_color: string;
    icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
  };

  check(
    mf.name === 'Frontier Bounty: Dustport' &&
      mf.short_name === 'Dustport' &&
      mf.id === 'frontier-dustport' &&
      mf.start_url === './?pwa=1' &&
      mf.scope === './' &&
      mf.display === 'fullscreen' &&
      Array.isArray(mf.display_override) &&
      mf.display_override.join(',') === 'fullscreen,standalone' &&
      mf.orientation === 'landscape' &&
      mf.theme_color === '#0f172a' &&
      mf.background_color === '#000000' &&
      mf.icons.length === 2,
    '5.1 public/manifest.webmanifest validates display="fullscreen", landscape, start_url="./?pwa=1", and icons',
  );

  // 5B. PNG icons binary header + dimensions check
  const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const iconSpecs = [
    { rel: 'public/icons/icon-192.png', w: 192, h: 192 },
    { rel: 'public/icons/icon-512.png', w: 512, h: 512 },
    { rel: 'public/icons/apple-touch-icon.png', w: 180, h: 180 },
  ];
  for (const spec of iconSpecs) {
    const abs = path.join(PACKAGE_ROOT, spec.rel);
    const buf = readFileSync(abs);
    const magicOk = buf.subarray(0, 8).equals(PNG_MAGIC);
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    check(
      magicOk && w === spec.w && h === spec.h,
      `5.2 ${spec.rel} is a valid ${w}x${h} RGBA PNG (${buf.length} bytes)`,
    );
  }

  // 5C. Service Worker syntax & VM lifecycle check
  const swSrc = readPkgText('public/sw.js');
  const script = new vm.Script(swSrc, { filename: 'sw.js' });
  const swListeners = new Map<string, (ev: unknown) => void>();
  const precached: string[] = [];
  let skipWaitingCalled = false;
  let clientsClaimCalled = false;

  script.runInNewContext({
    self: {
      location: { origin: 'https://chunkito.tailnet.ts.net:5175' },
      addEventListener: (type: string, fn: (ev: unknown) => void) => void swListeners.set(type, fn),
      skipWaiting: async () => {
        skipWaitingCalled = true;
      },
      clients: {
        claim: async () => {
          clientsClaimCalled = true;
        },
      },
    },
    caches: {
      open: async () => ({
        add: async (u: string) => void precached.push(u),
        put: async () => undefined,
      }),
      keys: async () => ['fh-pwa-v1'],
      delete: async () => true,
      match: async () => undefined,
    },
    URL,
    Promise,
  });

  let installWork: Promise<unknown> = Promise.resolve();
  swListeners.get('install')?.({
    waitUntil: (p: Promise<unknown>) => {
      installWork = p;
    },
  });
  await installWork;

  let activateWork: Promise<unknown> = Promise.resolve();
  swListeners.get('activate')?.({
    waitUntil: (p: Promise<unknown>) => {
      activateWork = p;
    },
  });
  await activateWork;

  check(
    swSrc.includes("const CACHE_NAME = 'fh-pwa-v1'") &&
      precached.includes('./manifest.webmanifest') &&
      precached.includes('./icons/icon-192.png') &&
      precached.includes('./icons/icon-512.png') &&
      skipWaitingCalled &&
      clientsClaimCalled &&
      swListeners.has('fetch'),
    '5.3 public/sw.js (fh-pwa-v1) pre-caches shell assets on install, claims clients on activate, and handles fetch',
  );

  // 5D. Vite production build & dist/ artifact emission verification
  const distFiles = [
    'dist/index.html',
    'dist/manifest.webmanifest',
    'dist/sw.js',
    'dist/icons/icon-192.png',
    'dist/icons/icon-512.png',
    'dist/icons/apple-touch-icon.png',
  ];
  if (!distFiles.every((rel) => existsSync(path.join(PACKAGE_ROOT, rel)))) {
    execSync('npx vite build', { cwd: PACKAGE_ROOT, stdio: 'pipe' });
  }
  for (const rel of distFiles) {
    check(
      existsSync(path.join(PACKAGE_ROOT, rel)),
      `5.4 Vite build emits ${rel} into production bundle`,
    );
  }

  const distManifest = JSON.parse(readPkgText('dist/manifest.webmanifest')) as { display: string };
  check(
    distManifest.display === 'fullscreen',
    '5.5 Emitted dist/manifest.webmanifest retains display: "fullscreen"',
  );

  // 5E. Strict IP Hygiene check across Spec 44 files
  const forbiddenIp = /\b(mandalorian|din\s+djarin|beskar|nevarro|grogu|star\s+wars|lucasfilm)\b/i;
  const auditedFiles = [
    'public/manifest.webmanifest',
    'public/sw.js',
    'src/client/index.html',
    'src/client/main.ts',
    'src/client/HunterTouchControls.ts',
    'src/client/HunterInputArbiter.ts',
    'src/audio/HunterHaptics.ts',
    'src/ui/hunter-hud.css',
  ];
  for (const rel of auditedFiles) {
    const content = readPkgText(rel);
    check(
      !forbiddenIp.test(content),
      `5.6 IP hygiene clean: ${rel} contains zero trademarked IP terms`,
    );
  }
})();

// ===========================================================================
// 6. SPEC 45 PHASE 3 BUILD GATE: BRACKET-FREE ICON/LABEL DISC DOM,
//    GLASSMORPHIC DISC CSS, LANDMARKS LIST COLLAPSE & NON-OVERLAPPING
//    TOP-RIGHT UTILITY COORDINATES
//    (specs/45-mandalorian-mobile-hud-and-touch-visual-polish.md §2.1–2.2)
// ===========================================================================
section('6. Spec 45 Gate: Icon/Label Disc DOM (zero brackets), border-radius: 50% CSS, landmarks collapse, utility non-overlap');
await (async () => {
  // 6A. Pure single-source-of-truth spec table (NullEngine-safe data).
  const expectedDiscLabels = ['FIRE', 'BIRDS', 'JET', 'RUN', 'USE', 'VIEW', 'UI'];
  check(
    TOUCH_ACTION_BUTTON_SPECS.length === 7,
    '6.1 TOUCH_ACTION_BUTTON_SPECS enumerates exactly 7 action discs',
  );
  const discLabels = TOUCH_ACTION_BUTTON_SPECS.map((s) => s.label);
  check(
    expectedDiscLabels.every((l) => discLabels.includes(l)) &&
      discLabels.every((l) => expectedDiscLabels.includes(l)),
    `6.2 Disc labels are exactly FIRE/BIRDS/JET/RUN/USE/VIEW/UI (got ${discLabels.join(',')})`,
  );
  check(
    TOUCH_ACTION_BUTTON_SPECS.every(
      (s) =>
        !s.label.includes('[') && !s.label.includes(']') &&
        !s.icon.includes('[') && !s.icon.includes(']') &&
        !s.ariaLabel.includes('[') && !s.ariaLabel.includes(']'),
    ),
    '6.3 Zero [ ] square brackets across all disc icons, labels, and aria-labels',
  );
  const discIds = TOUCH_ACTION_BUTTON_SPECS.map((s) => s.id);
  check(
    new Set(discIds).size === 7 && discIds.every((id) => id.startsWith('btn-touch-')),
    '6.4 All 7 disc element ids are unique btn-touch-* ids',
  );

  // 6B. Synthetic DOM render (no real browser/canvas): every mounted button
  // carries exactly one .frontier-touch-action-icon span + one
  // .frontier-touch-action-label span with the spec glyph/label text and no
  // bracketed visible text anywhere on the disc.
  interface MiniEl {
    id: string;
    tagName: string;
    className: string;
    textContent: string;
    style: Record<string, string>;
    parentNode: MiniEl | null;
    children: MiniEl[];
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    appendChild: (c: MiniEl) => MiniEl;
    removeChild: (c: MiniEl) => MiniEl;
    addEventListener: (t: string, fn: (e: unknown) => void, opts?: unknown) => void;
    removeEventListener: (t: string, fn: (e: unknown) => void) => void;
  }
  function createMiniEl(tag = 'div'): MiniEl {
    const attrs = new Map<string, string>();
    const el: MiniEl = {
      id: '',
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      style: {},
      parentNode: null,
      children: [],
      setAttribute: (k: string, v: string) => void attrs.set(k, v),
      getAttribute: (k: string) => attrs.get(k) ?? null,
      appendChild: (c: MiniEl) => {
        c.parentNode = el;
        el.children.push(c);
        return c;
      },
      removeChild: (c: MiniEl) => {
        const idx = el.children.indexOf(c);
        if (idx >= 0) el.children.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    return el;
  }

  const prevDoc = (globalThis as { document?: unknown }).document;
  const synthBody = createMiniEl('body');
  Object.defineProperty(globalThis, 'document', {
    value: {
      body: synthBody,
      documentElement: createMiniEl('html'),
      createElement: (tag: string) => createMiniEl(tag),
    },
    configurable: true,
  });

  try {
    const discControls = new HunterTouchControls(
      { container: synthBody as unknown as HTMLElement },
      {},
    );
    const discOverlay = synthBody.children.find((c) => c.id === 'frontier-touch-controls');
    check(
      discOverlay !== undefined,
      '6.5 Spec 45 buildDom mounts #frontier-touch-controls overlay under synthetic DOM',
    );

    let allDiscsClean = discOverlay !== undefined;
    for (const spec of TOUCH_ACTION_BUTTON_SPECS) {
      const btn = discOverlay?.children.find((c) => c.id === spec.id);
      const iconSpan = btn?.children.find((c) => c.className === 'frontier-touch-action-icon');
      const labelSpan = btn?.children.find((c) => c.className === 'frontier-touch-action-label');
      const visibleText = btn !== undefined
        ? btn.textContent + btn.children.map((c) => c.textContent).join('')
        : '[missing]';
      const ok =
        btn !== undefined &&
        btn.tagName === 'BUTTON' &&
        btn.className.includes('frontier-touch-action-btn') &&
        iconSpan !== undefined &&
        iconSpan.tagName === 'SPAN' &&
        iconSpan.textContent === spec.icon &&
        labelSpan !== undefined &&
        labelSpan.tagName === 'SPAN' &&
        labelSpan.textContent === spec.label &&
        btn.getAttribute('aria-label') === spec.ariaLabel &&
        !visibleText.includes('[') &&
        !visibleText.includes(']');
      if (!ok) {
        allDiscsClean = false;
        console.error(`      (disc ${spec.id}: btn=${btn !== undefined} icon=${iconSpan?.textContent ?? 'none'} label=${labelSpan?.textContent ?? 'none'})`);
      }
    }
    check(
      allDiscsClean,
      '6.6 All 7 discs render <span.frontier-touch-action-icon> + <span.frontier-touch-action-label> with correct glyph/label and zero [ ] brackets',
    );
    discControls.dispose();
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as { document?: unknown }).document;
    } else {
      Object.defineProperty(globalThis, 'document', { value: prevDoc, configurable: true });
    }
  }

  // 6C. hunter-hud.css structural gate: brace-matched rule extraction.
  const hudCssText = readPkgText('src/ui/hunter-hud.css');

  function cssRuleBlock(css: string, selector: string): string | null {
    const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(^|[\\s,>~+])${esc}\\s*\\{`, 'm');
    const m = re.exec(css);
    if (!m) return null;
    const openIdx = m.index + m[0].length - 1; // index of '{'
    let depth = 0;
    for (let i = openIdx; i < css.length; i += 1) {
      const ch = css[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return css.slice(openIdx + 1, i);
      }
    }
    return null;
  }

  const discRule = cssRuleBlock(hudCssText, '.frontier-touch-action-btn');
  check(
    discRule !== null &&
      /border-radius:\s*50%\s*;/.test(discRule ?? '') &&
      discRule!.includes('padding: 0') &&
      discRule!.includes('flex-direction: column') &&
      discRule!.includes('backdrop-filter: blur(6px)'),
    '6.7 .frontier-touch-action-btn enforces border-radius: 50%, padding: 0, flex column & backdrop-filter: blur(6px)',
  );

  const mediaBlock = cssRuleBlock(
    hudCssText,
    '@media (max-height: 520px), (pointer: coarse)',
  );
  const landmarksUlRule = mediaBlock !== null
    ? cssRuleBlock(mediaBlock, '.hunter-landmarks ul')
    : null;
  check(
    mediaBlock !== null && landmarksUlRule !== null && /display:\s*none\s*;/.test(landmarksUlRule),
    '6.8 Compact @media (max-height: 520px), (pointer: coarse) collapses .hunter-landmarks ul with display: none',
  );

  // 6C-iii. Top-right utility row coordinates: UI and VIEW share the same
  // top line and their right-edge bands [right, right + width] must not
  // overlap (base px of the max(...) fallback chain, safe-area-inset = 0).
  const uiRule = cssRuleBlock(hudCssText, '#btn-touch-ui');
  const viewRule = cssRuleBlock(hudCssText, '#btn-touch-view');
  check(
    uiRule !== null && viewRule !== null,
    '6.9 Top-right utility id rules #btn-touch-ui and #btn-touch-view exist',
  );

  const numIn = (re: RegExp, text: string | null): number =>
    text === null ? NaN : Number(re.exec(text)?.[1] ?? NaN);
  const uiWidth = numIn(/width:\s*([\d.]+)px/, uiRule);
  const viewWidth = numIn(/width:\s*([\d.]+)px/, viewRule);
  const uiRight = numIn(/right:\s*max\(\s*([\d.]+)px/, uiRule);
  const viewRight = numIn(/right:\s*max\(\s*([\d.]+)px/, viewRule);
  const uiTop = (/top:\s*max\(\s*([\d.]+)px/.exec(uiRule ?? '')?.[1] ?? 'NaN');
  const viewTop = (/top:\s*max\(\s*([\d.]+)px/.exec(viewRule ?? '')?.[1] ?? 'NaN');

  const uiBandEnd = uiRight + uiWidth; // distance band from right edge
  const viewBandEnd = viewRight + viewWidth;
  // For disjoint bands exactly one term is positive (the gap); for
  // overlapping bands both are negative.
  const gapPx = Math.max(viewRight - uiBandEnd, uiRight - viewBandEnd);
  const bandsOverlap = gapPx < 0;

  check(
    Number.isFinite(uiWidth) &&
      Number.isFinite(viewWidth) &&
      uiWidth <= 48 &&
      viewWidth <= 48,
    `6.10 Utility discs stay compact 48px-class (UI ${uiWidth}px, VIEW ${viewWidth}px)`,
  );
  check(
    !bandsOverlap && gapPx >= 6,
    `6.11 Top-right utility bands UI [${uiRight}..${uiBandEnd}] and VIEW [${viewRight}..${viewBandEnd}] px from right edge do NOT overlap (gap ${gapPx}px)`,
  );
  check(
    uiTop === viewTop && Number(uiTop) >= 70,
    `6.12 UI and VIEW share one utility row at top base ${uiTop}px (below compact bounty header, zero overlap with jetpack bar)`,
  );

  // 6D. Spec 45 §2.1.3 thumb-arc disc geometry (grounded against the spec table).
  const arcSpecs: Array<[string, number]> = [
    ['#btn-touch-fire', 72],
    ['#btn-touch-jet', 60],
    ['#btn-touch-birds', 58],
    ['#btn-touch-interact', 54],
  ];
  const arcOk = arcSpecs.every(([id, size]) => {
    const rule = cssRuleBlock(hudCssText, id);
    const w = numIn(/width:\s*([\d.]+)px/, rule);
    const h = numIn(/height:\s*([\d.]+)px/, rule);
    if (w !== size || h !== size) {
      console.error(`      (${id}: got ${w}x${h}, expected ${size}x${size})`);
      return false;
    }
    return true;
  });
  check(
    arcOk,
    '6.13 Combat thumb-arc discs match Spec 45 geometry: FIRE 72, JET 60, BIRDS 58, USE 54 (square, circular via border-radius: 50%)',
  );
})();

// ===========================================================================
// SUMMARY
// ===========================================================================
if (failures > 0) {
  console.error(`\n❌ FAIL: ${failures}/${checks} checks failed in smoke-frontier-android-ux.ts`);
  process.exit(1);
}
console.log(`\n✅ PASS: All ${checks}/${checks} checks passed in smoke-frontier-android-ux.ts (Spec 44 Phase 4 + Spec 45 Phase 3 gate).`);

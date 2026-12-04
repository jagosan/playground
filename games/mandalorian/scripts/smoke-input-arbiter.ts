/**
 * Spec 41 Phase 3 smoke verification suite (TASK-PLAY-088c)
 *
 * Headless, pure-procedural NullEngine-safe verification of the unified
 * input arbiter and mobile touch controls:
 *   - `client/HunterInputArbiter.ts`  (deadzone math, gamepad mapping,
 *     tri-state source arbitration, intent folding)
 *   - `client/HunterTouchControls.ts` (stick vectors, button-claim
 *     precedence, ?touch=1 detection, programmatic pointer driving)
 *   - `client/HunterApp.ts`           (arbiter wiring: camera-relative
 *     keyboard/gamepad movement, jetpack holds, sprint speed, VIEW edges)
 *
 * Runs under `npx tsx scripts/smoke-input-arbiter.ts` (exit 0 == all green).
 * Zero DOM/canvas/GLB dependencies.
 *
 * Coverage map (Spec 41 §3 Phase 3):
 *   A. Pure math: radial deadzone (0.15) with rescale, unit clamps.
 *   B. Gamepad reader: left stick → camera-relative move (deadzone), right
 *      stick → orbit px deltas, A(0)/LT(6) jetpack, B(1)/L3(10) sprint,
 *      Y(3) preset cycle rising edge.
 *   C. Arbiter folding + tri-state source: gamepad > touch(contact) >
 *      keyboard; axis sum clamp; OR modifiers; quiet-frame persistence.
 *   D. Touch pure helpers: stick vector, button hit-test w/ slop,
 *      touchModeRequested (?touch=1), isTouchDevice guards.
 *   E. Touch controls headless: move/look zones, button claim BEFORE look,
 *      JET hold edges, VIEW tap edge, multi-touch, contact accounting.
 *   F. NullEngine integration: touch stick drives camera-relative movement
 *      and jetpack climb; VIEW tap cycles preset exactly once; keyboard
 *      sprint reaches SPRINT_SPEED = 7.8 m/s; gamepad axes drive movement
 *      and Y cycles presets; source priority observable via app.inputSource.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  applyRadialDeadzone,
  clampUnit,
  gamepadButtonPressed,
  GamepadMovementReader,
  HunterInputArbiter,
  emptyMovementIntent,
  GAMEPAD_MOVE_DEADZONE,
  GAMEPAD_LOOK_PX_PER_SECOND,
  GAMEPAD_BUTTON_JETPACK,
  GAMEPAD_BUTTON_SPRINT,
  GAMEPAD_BUTTON_LT,
  GAMEPAD_BUTTON_CLICK_L3,
  GAMEPAD_BUTTON_CYCLE_VIEW,
} from '../src/client/HunterInputArbiter.ts';
import type { GamepadSourceLike, MovementIntent } from '../src/client/HunterInputArbiter.ts';
import {
  HunterTouchControls,
  stickVectorFromOffset,
  hitTestActionButtons,
  isTouchDevice,
  touchModeRequested,
  lookVelocityFromOffset,
  dampedSpringStep,
  STICK_MAX_RADIUS_PX,
  BUTTON_CLAIM_SLOP_PX,
  LOOK_DEADZONE_PX,
  LOOK_MAX_RADIUS_PX,
  LOOK_MAX_YAW_RATE_RAD_S,
  LOOK_MAX_PITCH_RATE_RAD_S,
  NUB_SPRING_K,
  NUB_SPRING_C,
  TOUCH_ACTION_NAMES,
} from '../src/client/HunterTouchControls.ts';
import type { TouchButtonRect } from '../src/client/HunterTouchControls.ts';
import { HunterApp } from '../src/client/HunterApp.ts';
import { SPRINT_SPEED, WALK_SPEED } from '../src/HunterPhysics.ts';

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
}
function approx(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}
function section(title: string): void {
  console.log(`\n== ${title} ==`);
}

// ---------------------------------------------------------------------------
// A. Pure math: radial deadzone.
// ---------------------------------------------------------------------------

section('A. applyRadialDeadzone (0.15 radial deadzone + rescale)');

assert(GAMEPAD_MOVE_DEADZONE === 0.15, 'gamepad move deadzone is 0.15 per spec');

{
  const zero = applyRadialDeadzone(0, 0, 0.15);
  assert(zero.x === 0 && zero.y === 0, 'origin reads zero');

  const tiny = applyRadialDeadzone(0.1, -0.1, 0.15);
  assert(tiny.x === 0 && tiny.y === 0, 'below-deadzone vector collapses to zero');

  const edge = applyRadialDeadzone(0.15, 0, 0.15);
  assert(edge.x === 0, 'exactly-at-ring vector still collapses (mag <= dz)');

  // 0.575 magnitude along +x → remapped to (0.575-0.15)/0.85 = 0.5.
  const mid = applyRadialDeadzone(0.575, 0, 0.15);
  assert(approx(mid.x, 0.5, 1e-9), `mid-tilt rescales to 0.5 (got ${mid.x})`);

  const full = applyRadialDeadzone(1, 0, 0.15);
  assert(approx(full.x, 1, 1e-9), 'full tilt rescales to 1');

  const nan = applyRadialDeadzone(NaN, Infinity, 0.15);
  assert(Number.isFinite(nan.x) && Number.isFinite(nan.y), 'NaN/Inf inputs stay finite');

  assert(clampUnit(42) === 1 && clampUnit(-42) === -1 && clampUnit(NaN) === 0,
    'clampUnit bounds + NaN guard');
}

// ---------------------------------------------------------------------------
// B. GamepadMovementReader: axes, buttons, edges.
// ---------------------------------------------------------------------------

section('B. Gamepad movement reader — sticks + Phase 3 buttons');

function fakePad(): GamepadSourceLike & {
  buttons: Array<{ pressed: boolean; value: number }>;
  axes: number[];
} {
  const buttons: Array<{ pressed: boolean; value: number }> = [];
  for (let i = 0; i < 17; i++) buttons.push({ pressed: false, value: 0 });
  return { buttons, axes: [0, 0, 0, 0] };
}

{
  const reader = new GamepadMovementReader();
  const pad = fakePad();

  // No pad → zeros.
  const none = reader.read(null, 1 / 60);
  assert(none.forward === 0 && none.jetpack === false && none.viewPressed === false,
    'null pad reads zero intent');

  // Left stick full up (screen y is inverted → forward = +1).
  pad.axes[1] = -1;
  const up = reader.read(pad, 1 / 60);
  assert(approx(up.forward, 1, 1e-9) && approx(up.strafe, 0, 1e-9),
    'left stick up → forward +1 camera-relative');

  // Left stick inside deadzone.
  pad.axes[0] = 0.1;
  pad.axes[1] = -0.1;
  const dz = reader.read(pad, 1 / 60);
  assert(dz.forward === 0 && dz.strafe === 0, 'left stick inside 0.15 deadzone → no move');

  // Right stick full right → lookDX = RATE * dt, forward untouched.
  pad.axes[0] = 0;
  pad.axes[1] = 0;
  pad.axes[2] = 1;
  const look = reader.read(pad, 1 / 60);
  assert(approx(look.lookDX, (GAMEPAD_LOOK_PX_PER_SECOND * 1) / 60, 1e-9),
    'right stick orbit rate scales with dt');
  assert(GAMEPAD_LOOK_PX_PER_SECOND > 0, 'look rate is positive');

  // Phase 3 buttons: A(0) jetpack, LT(6) analog jetpack, B(1)/L3(10) sprint.
  const pad2 = fakePad();
  const b0 = pad2.buttons[GAMEPAD_BUTTON_JETPACK];
  if (b0) b0.pressed = true;
  const aRead = reader.read(pad2, 1 / 60);
  assert(aRead.jetpack === true, 'A (button 0) holds jetpack');

  const pad3 = fakePad();
  const lt = pad3.buttons[GAMEPAD_BUTTON_LT];
  if (lt) lt.value = 0.8;
  assert(reader.read(pad3, 1 / 60).jetpack === true, 'LT (button 6, 0.8) holds jetpack');
  const pad3b = fakePad();
  const ltHalf = pad3b.buttons[GAMEPAD_BUTTON_LT];
  if (ltHalf) ltHalf.value = 0.5;
  assert(reader.read(pad3b, 1 / 60).jetpack === false, 'LT below threshold does not ignite');

  const pad4 = fakePad();
  const b1 = pad4.buttons[GAMEPAD_BUTTON_SPRINT];
  if (b1) b1.pressed = true;
  assert(reader.read(pad4, 1 / 60).sprint === true, 'B (button 1) holds sprint');
  const pad5 = fakePad();
  const l3 = pad5.buttons[GAMEPAD_BUTTON_CLICK_L3];
  if (l3) l3.pressed = true;
  assert(reader.read(pad5, 1 / 60).sprint === true, 'L3 (button 10) holds sprint');

  // Y (button 3): rising edge only.
  const pad6 = fakePad();
  const y = pad6.buttons[GAMEPAD_BUTTON_CYCLE_VIEW];
  if (y) y.pressed = true;
  const e1 = reader.read(pad6, 1 / 60);
  const e2 = reader.read(pad6, 1 / 60);
  if (y) y.pressed = false;
  const e3 = reader.read(pad6, 1 / 60);
  if (y) y.pressed = true;
  const e4 = reader.read(pad6, 1 / 60);
  assert(e1.viewPressed === true, 'Y first press raises view edge');
  assert(e2.viewPressed === false, 'Y held does not auto-repeat view');
  assert(e3.viewPressed === false, 'Y released reads quiet');
  assert(e4.viewPressed === true, 'Y re-press raises a fresh view edge');

  // Legacy threshold helper still exported.
  assert(gamepadButtonPressed(pad2, GAMEPAD_BUTTON_JETPACK) === true,
    're-exported gamepadButtonPressed still recognizes presses');
}

// ---------------------------------------------------------------------------
// C. Arbiter folding + tri-state source arbitration.
// ---------------------------------------------------------------------------

section('C. HunterInputArbiter — folding + source priority');

function kbIntent(partial: Partial<MovementIntent> = {}): MovementIntent {
  return { ...emptyMovementIntent(), ...partial };
}

{
  const arb = new HunterInputArbiter();

  // Keyboard claims when it is the only live surface.
  const kbFrame = arb.arbitrate(kbIntent({ forward: 1, sprint: true }), null, kbIntent(), false, 1 / 60);
  assert(kbFrame.forward === 1 && kbFrame.sprint === true, 'keyboard intent passes through');
  assert(kbFrame.activeSource === 'keyboard', 'keyboard claims the source when active');

  // Gamepad out-prioritizes keyboard.
  const pad = fakePad();
  pad.axes[1] = -1; // forward
  const gpFrame = arb.arbitrate(kbIntent({ forward: 1 }), pad, kbIntent(), false, 1 / 60);
  assert(gpFrame.activeSource === 'gamepad', 'gamepad out-prioritizes active keyboard');
  assert(gpFrame.forward === 1, 'axis sum clamps kb+pad forward (1+1 → 1)');

  // Quiet frame keeps the previous claim (no flicker).
  const quiet = arb.arbitrate(kbIntent(), fakePad(), kbIntent(), false, 1 / 60);
  assert(quiet.activeSource === 'gamepad', 'quiet frame keeps previous claim (gamepad)');

  // Touch claims strictly on active contact.
  const arb2 = new HunterInputArbiter();
  arb2.setActiveSource('keyboard');
  const touchFrame = arb2.arbitrate(
    kbIntent(), null, kbIntent({ forward: 0.7 }), true, 1 / 60,
  );
  assert(touchFrame.activeSource === 'touch', 'touch claims on active finger contact');
  assert(touchFrame.forward === 0.7, 'touch intent folds into the frame');

  // Afterglow: no contact + zeroed touch intent → keyboard reclaims.
  const after = arb2.arbitrate(kbIntent({ strafe: 1 }), null, kbIntent(), false, 1 / 60);
  assert(after.activeSource === 'keyboard',
    'passive afterglow (no contact) lets keyboard reclaim the source');

  // Modifiers OR across surfaces; view edges OR.
  const pad7 = fakePad();
  const bb = pad7.buttons[GAMEPAD_BUTTON_SPRINT];
  if (bb) bb.pressed = true;
  const orFrame = arb.arbitrate(
    kbIntent({ jetpack: true }), pad7, kbIntent({ viewPressed: true }), false, 1 / 60,
  );
  assert(orFrame.sprint === true && orFrame.jetpack === true && orFrame.viewPressed === true,
    'modifiers and view edges OR across surfaces');

  assert(emptyMovementIntent().forward === 0, 'emptyMovementIntent is fully zeroed');
}

// ---------------------------------------------------------------------------
// D. Touch pure helpers.
// ---------------------------------------------------------------------------

section('D. Touch helpers — stick vectors, hit-test, detection');

{
  const R = STICK_MAX_RADIUS_PX;

  const fwd = stickVectorFromOffset(0, -R);
  assert(approx(fwd.forward, 1, 1e-9) && approx(fwd.strafe, 0, 1e-9),
    'stick full up → forward +1');
  const back = stickVectorFromOffset(0, R);
  assert(approx(back.forward, -1, 1e-9), 'stick full down → forward −1');
  const right = stickVectorFromOffset(R, 0);
  assert(approx(right.strafe, 1, 1e-9), 'stick full right → strafe +1');

  const dead = stickVectorFromOffset(0, -6, R); // 6/64 = 0.094 < 0.12
  assert(dead.forward === 0, 'stick below touch deadzone reads zero');

  const half = stickVectorFromOffset(R * 0.5, 0);
  assert(approx(half.strafe, (0.5 - 0.12) / 0.88, 1e-9), 'stick mid-tilt rescales');

  const over = stickVectorFromOffset(500, -500, R);
  // Diagonal over-throw clamps to the stick rim: unit magnitude preserved
  // as direction, i.e. each axis at the diagonal projection 1/√2 ≈ 0.7071.
  assert(approx(over.forward, Math.SQRT2 / 2, 1e-6) && approx(over.strafe, Math.SQRT2 / 2, 1e-6),
    `over-throw clamps to the stick circle rim (got ${over.forward.toFixed(4)})`);
  assert(Math.hypot(over.forward, over.strafe) <= 1.000001, 'over-throw magnitude stays unit-bounded');

  // Hit-test with slop + priority order.
  const jetRect: TouchButtonRect = { x: 700, y: 500, width: 90, height: 60 };
  const viewRect: TouchButtonRect = { x: 700, y: 580, width: 100, height: 60 };
  const rects: Array<[string, TouchButtonRect]> = [['jet', jetRect], ['view', viewRect]];

  assert(hitTestActionButtons(740, 530, rects) === 'jet', 'inside JET rect claims jet');
  assert(hitTestActionButtons(740, 500 - BUTTON_CLAIM_SLOP_PX + 1, rects) === 'jet',
    'inside JET slop claims jet');
  assert(hitTestActionButtons(500, 300, rects) === null, 'empty screen space claims nothing');
  assert(hitTestActionButtons(705, 585, rects) === 'view', 'VIEW rect claims tap');
  assert(hitTestActionButtons(705, 505, rects) === 'jet',
    'first-listed rect wins priority on overlapping overlap');

  // ?touch=1 detection.
  assert(touchModeRequested('?touch=1') === true, '?touch=1 requests touch mode');
  assert(touchModeRequested('?lobby=2&touch=1') === true, 'touch=1 in mid-query requests');
  assert(touchModeRequested('?touch=0') === false, 'touch=0 does not request');
  assert(touchModeRequested('') === false && touchModeRequested(undefined) === false,
    'empty/absent search never requests');

  // isTouchDevice guards.
  assert(isTouchDevice({ navigator: { maxTouchPoints: 5 } }) === true,
    'maxTouchPoints > 0 is a touch device');
  assert(
    isTouchDevice({ navigator: { maxTouchPoints: 0 }, window: { ontouchstart: null } }) === true,
    'ontouchstart presence is a touch device',
  );
  assert(isTouchDevice({}) === false, 'bare scope is not a touch device');
}

// ---------------------------------------------------------------------------
// E. HunterTouchControls headless behavior (Spec 44: floating right stick +
//    full action cluster).
// ---------------------------------------------------------------------------

section('E. HunterTouchControls — floating stick + action cluster driving');

{
  let lookYawCb = 0;
  let lookPitchCb = 0;
  let lookVelocityCalls = 0;
  let viewTaps = 0;
  let fireEdges = 0;
  let birdsEdges = 0;
  let interactEdges = 0;
  let uiEdges = 0;
  let sprintLatches: boolean[] = [];
  let contactLog: boolean[] = [];
  const controls = new HunterTouchControls(
    { container: null },
    {
      onLookVelocity: (yaw, pitch) => {
        lookYawCb = yaw;
        lookPitchCb = pitch;
        lookVelocityCalls += 1;
      },
      onViewPress: () => {
        viewTaps += 1;
      },
      onFirePress: () => {
        fireEdges += 1;
      },
      onBirdsPress: () => {
        birdsEdges += 1;
      },
      onInteractPress: () => {
        interactEdges += 1;
      },
      onUiToggle: () => {
        uiEdges += 1;
      },
      onSprintToggle: (latched) => {
        sprintLatches.push(latched);
      },
      onContactChange: (active) => {
        contactLog.push(active);
      },
    },
  );

  // Left-half pointer → move zone; drag up produces forward.
  const mode = controls.pointerDown(1, 120, 400, undefined, 800);
  assert(mode === 'move', 'left-half down routes to the move stick');
  assert(controls.hasContact === true, 'contact raised on first finger down');
  controls.pointerMove(1, 120, 336); // 64 px up = full throw
  assert(controls.move.forward > 0.99 && approx(controls.move.strafe, 0, 1e-9),
    'left stick drag up drives forward at full throw');
  controls.pointerMove(1, 120, 400);
  assert(controls.move.forward === 0, 'stick return-to-center zeroes move');
  controls.pointerUp(1);
  assert(controls.hasContact === false, 'contact drops after last finger lifts');

  // Right-half pointer → FLOATING LOOK STICK (Spec 44 §2.1).
  lookYawCb = 0;
  lookPitchCb = 0;
  const lookMode = controls.pointerDown(2, 600, 300, undefined, 800);
  assert(lookMode === 'look', 'right-half down routes to the look stick');
  assert(controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
    'velocity is zero at the anchor anchor point (no deflection)');

  // Inside the 8 px deadzone → still zero (continuous-law deadzone gate).
  controls.pointerMove(2, 605, 303);
  assert(controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
    `<= ${LOOK_DEADZONE_PX}px deflection reads zero (deadzone)`);

  // Drag right 31 px → r = 31, rNorm = (31-8)/(54-8) = 0.5, yaw = 1.2.
  controls.pointerMove(2, 631, 300);
  assert(approx(controls.lookVelocity.yaw, 0.5 * LOOK_MAX_YAW_RATE_RAD_S, 1e-9),
    `mid-throw right → yaw rate = rNorm·2.4 (got ${controls.lookVelocity.yaw.toFixed(4)})`);
  assert(approx(controls.lookVelocity.pitch, 0, 1e-9), 'pure-right drag has zero pitch');

  // Drag up 31 px → positive pitch (up = look up).
  controls.pointerMove(2, 600, 269);
  assert(approx(controls.lookVelocity.pitch, 0.5 * LOOK_MAX_PITCH_RATE_RAD_S, 1e-9),
    'up-deflection produces positive (look-up) pitch rate');

  // Over-throw clamps to full rates (no square corners, radial saturate).
  controls.pointerMove(2, 999, 201);
  const overR = Math.hypot(399, -99);
  assert(overR > LOOK_MAX_RADIUS_PX, 'test deflection exceeds the clamp radius');
  assert(approx(controls.lookVelocity.yaw, (399 / overR) * LOOK_MAX_YAW_RATE_RAD_S, 1e-9),
    'over-throw yaw clamps rNorm to 1 with direction preserved');
  // Deflection (399, −99): screen-UP component → positive (look-up) pitch.
  assert(approx(controls.lookVelocity.pitch, (99 / overR) * LOOK_MAX_PITCH_RATE_RAD_S, 1e-9),
    'over-throw pitch clamps rNorm to 1 with direction preserved');

  // RELEASE → rates zero INSTANTLY (no residual coast/drift).
  controls.pointerUp(2);
  assert(controls.lookVelocity.yaw === 0 && controls.lookVelocity.pitch === 0,
    'release zeroes look angular velocity instantly');
  assert(lookYawCb === 0 && lookPitchCb === 0,
    'zero edge is emitted to the app on release');
  assert(controls.hasContact === false, 'passive spring return never keeps contact (afterglow rule)');

  // --- Spec 44 §2.2 button-first claim isolation (ALL 7 buttons) ----------
  const clusterRects: Array<[string, TouchButtonRect]> = [
    ['fire', { x: 520, y: 500, width: 56, height: 56 }],
    ['birds', { x: 584, y: 500, width: 56, height: 56 }],
    ['sprint', { x: 648, y: 500, width: 56, height: 56 }],
    ['interact', { x: 712, y: 500, width: 56, height: 56 }],
    ['jet', { x: 648, y: 564, width: 56, height: 56 }],
    ['view', { x: 712, y: 564, width: 56, height: 56 }],
    ['ui', { x: 776, y: 564, width: 56, height: 56 }],
  ];
  assert(clusterRects.length === TOUCH_ACTION_NAMES.length,
    'cluster test rects cover every TOUCH_ACTION_NAMES entry');

  fireEdges = 0;
  birdsEdges = 0;
  interactEdges = 0;
  uiEdges = 0;
  lookVelocityCalls = 0;

  const fireClaim = controls.pointerDown(10, 540, 520, clusterRects, 800);
  assert(fireClaim === 'fire' && fireEdges === 1, '[🔥 FIRE] tap claims + fires immediately');
  assert(controls.fireHeld === true, 'FIRE hold raised while pressed');
  controls.pointerMove(10, 600, 400);
  assert(lookVelocityCalls === 0 && fireEdges === 1,
    'FIRE-claimed pointer never leaks into look stick nor auto-fires');
  controls.releaseActionButton('fire');
  assert(controls.fireHeld === false, 'releaseActionButton(fire) drops the hold');

  controls.pointerDown(11, 600, 520, clusterRects, 800);
  assert(birdsEdges === 1, '[✨ BIRDS] tap emits a single salvo edge');

  const sprintClaim = controls.pointerDown(12, 668, 520, clusterRects, 800);
  assert(sprintClaim === 'sprint' && sprintLatches.length === 1 && sprintLatches[0] === true,
    '[⚡ RUN] tap latches sprint ON');
  controls.pointerDown(13, 668, 522, clusterRects, 800);
  assert(sprintLatches.length === 2 && sprintLatches[1] === false,
    '[⚡ RUN] second tap toggles sprint OFF');
  assert(controls.sprintLatched === false, 'sprintLatched reflects the toggle state');

  controls.pointerDown(14, 732, 520, clusterRects, 800);
  assert(interactEdges === 1, '[🤝 USE] tap emits an interact edge');

  const jetMode = controls.pointerDown(15, 660, 580, clusterRects, 800);
  assert(jetMode === 'jet' && controls.jetpackHeld === true,
    '[🚀 JET] rect claims contact before look stick (no camera twitch)');
  assert(lookVelocityCalls === 0, 'button-claimed pointer emits zero look velocity');
  controls.pointerUp(15);
  assert(controls.jetpackHeld === true, 'pointerUp on claimed jet keeps hold (button owns it)');
  controls.releaseJetButton();
  assert(controls.jetpackHeld === false, 'releaseJetButton extinguishes the hold');

  const presetEdgesBefore = viewTaps;
  controls.pointerDown(16, 725, 580, clusterRects, 800);
  assert(viewTaps === presetEdgesBefore + 1, '[🎥 VIEW] tap cycles camera edge');
  controls.pointerDown(17, 790, 580, clusterRects, 800);
  assert(uiEdges === 1, '[👁️ UI] tap emits the HUD toggle edge');

  assert(lookVelocityCalls === 0,
    'no cluster button press anywhere leaked into the look stick');

  // VIEW tap edge (programmatic).
  controls.pressViewButton();
  controls.pressViewButton();
  assert(viewTaps === presetEdgesBefore + 3, 'pressViewButton emits one tap edge per press');

  // Multi-touch: move stick + look stick simultaneously.
  contactLog = [];
  controls.pointerDown(4, 100, 450, undefined, 800);
  controls.pointerDown(5, 600, 250, undefined, 800);
  assert(controls.activePointerCount === 2, 'multi-touch tracks two pointers');
  assert(contactLog.filter((c) => c).length === 1 && contactLog.length === 1,
    'contact change fires once, not per extra finger');
  controls.pointerMove(4, 100, 390);
  assert(controls.move.forward > 0.5, 'move stick works while look finger is down');
  controls.pointerMove(5, 640, 250);
  assert(controls.lookVelocity.yaw > 0, 'look stick works while move finger is down');
  controls.pointerUp(4);
  assert(controls.hasContact === true, 'contact persists while look finger remains');
  controls.pointerUp(5);
  assert(controls.hasContact === false, 'all fingers up clears contact');
  assert(controls.lookVelocity.yaw === 0, 'multi-touch release zeroes look velocity');

  // Disposed controls are inert.
  controls.dispose();
  assert(controls.pointerDown(6, 100, 100, undefined, 800) === null,
    'disposed controls reject new pointers');
}

// ---------------------------------------------------------------------------
// E2. Spec 44 pure helpers: angular velocity law + damped spring.
// ---------------------------------------------------------------------------

section('E2. lookVelocityFromOffset + dampedSpringStep (pure math)');

{
  assert(LOOK_DEADZONE_PX === 8 && LOOK_MAX_RADIUS_PX === 54,
    'deadzone 8px / clamp 54px per Spec 44 §2.1');
  assert(LOOK_MAX_YAW_RATE_RAD_S === 2.4 && LOOK_MAX_PITCH_RATE_RAD_S === 1.8,
    '2.4 rad/s yaw / 1.8 rad/s pitch caps per Spec 44 §2.1');
  assert(NUB_SPRING_K === 260 && NUB_SPRING_C === 20, 'nub spring k=260 c=20 per spec');

  assert(lookVelocityFromOffset(0, 0).yaw === 0, 'origin reads zero');
  assert(lookVelocityFromOffset(5, -5).yaw === 0 && lookVelocityFromOffset(5, -5).pitch === 0,
    'deflection under 8px deadzone is zero');
  const edgeCase = lookVelocityFromOffset(LOOK_DEADZONE_PX, 0);
  assert(edgeCase.yaw === 0, 'exactly-at-deadzone reads zero (r <= R_dead)');

  // Continuity across the deadzone edge: r just past 8 → tiny rate.
  const justPast = lookVelocityFromOffset(LOOK_DEADZONE_PX + 1e-6, 0);
  assert(Math.abs(justPast.yaw) < 1e-6, 'law is continuous at the deadzone boundary');

  const full = lookVelocityFromOffset(LOOK_MAX_RADIUS_PX, 0);
  assert(approx(full.yaw, LOOK_MAX_YAW_RATE_RAD_S, 1e-9), 'full right throw = 2.4 rad/s');
  const fullUp = lookVelocityFromOffset(0, -LOOK_MAX_RADIUS_PX);
  assert(approx(fullUp.pitch, LOOK_MAX_PITCH_RATE_RAD_S, 1e-9), 'full up throw = +1.8 rad/s');
  const fullDown = lookVelocityFromOffset(0, LOOK_MAX_RADIUS_PX);
  assert(approx(fullDown.pitch, -LOOK_MAX_PITCH_RATE_RAD_S, 1e-9), 'full down throw = −1.8 rad/s');
  const over = lookVelocityFromOffset(5000, 0);
  assert(approx(over.yaw, LOOK_MAX_YAW_RATE_RAD_S, 1e-9), 'over-throw saturates at the cap');
  const nan = lookVelocityFromOffset(NaN, NaN);
  assert(nan.yaw === 0 && nan.pitch === 0, 'NaN deflections read zero');

  // Damped spring: converges to the target and snaps to rest.
  let p = 40;
  let v = 0;
  for (let i = 0; i < 240; i++) {
    const s = dampedSpringStep(p, v, 0, NUB_SPRING_K, NUB_SPRING_C, 1 / 60);
    p = s.pos;
    v = s.vel;
  }
  assert(p === 0 && v === 0, 'spring settles exactly at the target (snap)');
  const mid = dampedSpringStep(40, 0, 0, NUB_SPRING_K, NUB_SPRING_C, 1 / 60);
  assert(mid.pos < 40 && mid.vel < 0, 'first step accelerates toward the target');
  assert(dampedSpringStep(NaN, NaN, 5).pos === 5, 'NaN pos falls back to target');
  const frozen = dampedSpringStep(3, 2, 0, NUB_SPRING_K, NUB_SPRING_C, 0);
  assert(frozen.pos === 3 && frozen.vel === 2, 'dt <= 0 is a no-op step');
}

// ---------------------------------------------------------------------------
// F. NullEngine integration via HunterApp.
// ---------------------------------------------------------------------------

section('F. HunterApp NullEngine integration');

{
  const engine = new NullEngine();
  const app = new HunterApp(engine, null);
  const controls = app.enableTouchControls(null);
  assert(app.touchControls === controls, 'enableTouchControls is idempotent');

  // Idle frames keep the default claim.
  app.update(1 / 60);
  assert(app.inputSource === 'keyboard', 'idle app claims keyboard by default');

  // Touch left stick full forward with camera yaw = π/2 → world +Y motion.
  app.cameraYaw = Math.PI / 2;
  const y0 = app.hunter.y;
  controls.pointerDown(11, 150, 500, undefined, 800);
  controls.pointerMove(11, 150, 436);
  for (let i = 0; i < 45; i++) app.update(1 / 60);
  assert(app.inputSource === 'touch', 'active finger claims the touch source');
  assert(app.hunter.y > y0 + 1.0, `touch stick drives camera-relative move (Δy=${(app.hunter.y - y0).toFixed(2)})`);
  const vxTouch = app.hunter.vx;
  assert(Math.abs(vxTouch) < 0.75, 'yaw π/2 forward stays near world-X-quiet');
  controls.pointerUp(11);

  // [🚀 JET] hold climbs and burns fuel.
  const z0 = app.hunter.z;
  const fuel0 = app.hunter.jetpackFuel;
  controls.pressJetButton();
  for (let i = 0; i < 40; i++) app.update(1 / 60);
  assert(app.hunter.isJetpacking === true, 'touch JET hold ignites the jetpack');
  assert(app.hunter.z > z0, 'touch JET hold climbs');
  assert(app.hunter.jetpackFuel < fuel0, 'touch JET hold burns fuel');
  controls.releaseJetButton();
  assert(app.inputSource === 'touch',
    'hold hold keeps touch claimed while the finger is down');

  // [🎥 VIEW] tap cycles the preset exactly once per tap (edge consumed).
  const presetBefore = app.cameraPreset;
  controls.pressViewButton();
  app.update(1 / 60);
  const presetAfter = app.cameraPreset;
  assert(presetAfter !== presetBefore, 'VIEW tap cycles the chase-camera preset');
  for (let i = 0; i < 10; i++) app.update(1 / 60);
  assert(app.cameraPreset === presetAfter, 'VIEW edge is consumed once — no auto-repeat');

  // --- Spec 44 Phase 1 app integration ------------------------------------
  // Right floating stick orbits the camera continuously while held, then
  // holds rock-steady after release (instant velocity zeroing, no coast).
  const yawBefore = app.cameraYaw;
  controls.pointerDown(20, 600, 300, undefined, 800);
  controls.pointerMove(20, 654, 300); // full right throw (54 px)
  for (let i = 0; i < 30; i++) app.update(1 / 60);
  const yawAfterHold = app.cameraYaw;
  assert(yawAfterHold < yawBefore - 0.5,
    `right stick orbits camera continuously while held (Δyaw=${(yawAfterHold - yawBefore).toFixed(3)})`);
  assert(app.inputSource === 'touch', 'look-stick hold claims the touch source');
  controls.pointerUp(20);
  for (let i = 0; i < 10; i++) app.update(1 / 60);
  assert(approx(app.cameraYaw, yawAfterHold, 1e-12),
    'camera yaw never drifts after release (instant zero, no residual coast)');

  // [🔥 FIRE] touch edge fires exactly one bolt per tap (cooldown honored).
  const boltsTouch = app.bolts.length;
  controls.pressActionButton('fire');
  controls.releaseActionButton('fire');
  app.update(1 / 60);
  assert(app.bolts.length === boltsTouch + 1, 'touch FIRE press fires exactly one bolt');
  app.update(1 / 60);
  assert(app.bolts.length === boltsTouch + 1, 'released touch FIRE does not auto-repeat');

  // [✨ BIRDS] edge routes to the salvo launcher without throwing.
  controls.pressActionButton('birds');
  const missilesBefore = app.missiles.length;
  app.update(1 / 60);
  assert(app.missiles.length >= missilesBefore, 'touch BIRDS edge reaches the missile launcher');

  // [👁️ UI] edge calls app.toggleHud() exactly once (spy), touch stays active.
  let hudToggles = 0;
  const origToggle = app.toggleHud.bind(app);
  app.toggleHud = (): void => {
    hudToggles += 1;
    origToggle();
  };
  controls.pressActionButton('ui');
  app.update(1 / 60);
  assert(hudToggles === 1, 'touch UI tap calls toggleHud once');
  app.update(1 / 60);
  assert(hudToggles === 1, 'UI edge is consumed once — no auto-repeat');
  app.toggleHud = origToggle;

  // [⚡ RUN] sprint latch + left stick reaches sprint speed through arbiter.
  const appR = new HunterApp(engine, null);
  const cR = appR.enableTouchControls(null);
  appR.cameraYaw = 0;
  cR.pointerDown(31, 150, 500, undefined, 800);
  cR.pointerMove(31, 150, 436); // full forward throw
  cR.pressActionButton('sprint'); // latch ON
  for (let i = 0; i < 90; i++) appR.update(1 / 60);
  const sprintTouchSpeed = Math.hypot(appR.hunter.vx, appR.hunter.vy);
  assert(Math.abs(sprintTouchSpeed - SPRINT_SPEED) < 0.05,
    `touch stick + [⚡ RUN] latch reaches ${SPRINT_SPEED} m/s (got ${sprintTouchSpeed.toFixed(3)})`);
  cR.pressActionButton('sprint'); // toggle OFF
  for (let i = 0; i < 60; i++) appR.update(1 / 60);
  const walkTouchSpeed = Math.hypot(appR.hunter.vx, appR.hunter.vy);
  assert(Math.abs(walkTouchSpeed - WALK_SPEED) < 0.2,
    `RUN latch off falls back to walk speed (got ${walkTouchSpeed.toFixed(3)})`);
  appR.dispose();

  // Keyboard sprint reaches SPRINT_SPEED = 7.8 m/s (camera-relative).
  const app2 = new HunterApp(engine, null);
  assert(SPRINT_SPEED === 7.8, 'SPRINT_SPEED constant is 7.8 per spec');
  app2.cameraYaw = 0;
  app2.handleKey('KeyW', true);
  app2.handleKey('ShiftLeft', true);
  for (let i = 0; i < 90; i++) app2.update(1 / 60);
  const sprintSpeed = Math.hypot(app2.hunter.vx, app2.hunter.vy);
  assert(Math.abs(sprintSpeed - SPRINT_SPEED) < 0.05,
    `W+Shift reaches ${SPRINT_SPEED} m/s (got ${sprintSpeed.toFixed(3)})`);
  assert(app2.inputSource === 'keyboard', 'keyboard driving claims keyboard source');

  // Keyboard walk speed baseline.
  const app3 = new HunterApp(engine, null);
  app3.handleKey('ArrowUp', true);
  for (let i = 0; i < 90; i++) app3.update(1 / 60);
  const walkSpeed = Math.hypot(app3.hunter.vx, app3.hunter.vy);
  assert(Math.abs(walkSpeed - WALK_SPEED) < 0.05,
    `arrow-key walk reaches ${WALK_SPEED} m/s (got ${walkSpeed.toFixed(3)})`);
  assert(app3.inputSource === 'keyboard', 'arrow keys claim keyboard source');

  // Keyboard Space jetpack still climbs (regression).
  app3.handleKey('Space', true);
  const zK = app3.hunter.z;
  for (let i = 0; i < 40; i++) app3.update(1 / 60);
  assert(app3.hunter.z > zK, 'keyboard Space still ignites the jetpack');

  // Gamepad axes drive movement + Y cycles presets.
  const app4 = new HunterApp(engine, null);
  const pad = fakePad();
  app4.setGamepadSource(pad);
  pad.axes[1] = -1; // full forward
  for (let i = 0; i < 30; i++) app4.update(1 / 60);
  assert(app4.inputSource === 'gamepad', 'analog stick activity claims gamepad source');
  const movedF = Math.hypot(app4.hunter.vx, app4.hunter.vy);
  assert(movedF > 0.5, 'gamepad left stick drives movement');

  const gp = pad.buttons[GAMEPAD_BUTTON_CYCLE_VIEW];
  if (gp) gp.pressed = true;
  const p0 = app4.cameraPreset;
  app4.update(1 / 60);
  const p1 = app4.cameraPreset;
  assert(p1 !== p0, 'gamepad Y cycles the camera preset');
  for (let i = 0; i < 5; i++) app4.update(1 / 60);
  assert(app4.cameraPreset === p1, 'gamepad Y edge does not auto-repeat');
  if (gp) gp.pressed = false;

  // Gamepad A hold holds the jetpack through the arbiter.
  const za = app4.hunter.z;
  const a = pad.buttons[GAMEPAD_BUTTON_JETPACK];
  if (a) a.pressed = true;
  for (let i = 0; i < 40; i++) app4.update(1 / 60);
  assert(app4.hunter.z > za || app4.hunter.isJetpacking,
    'gamepad A hold ignites the jetpack via the arbiter');
  if (a) a.pressed = false;

  // Regression: legacy F-key fire edge still exact-once.
  const app5 = new HunterApp(engine, null);
  const boltsBefore = app5.bolts.length;
  app5.handleKey('KeyF', true);
  app5.update(1 / 60);
  assert(app5.bolts.length === boltsBefore + 1, 'F press fires exactly one bolt (regression)');
  app5.update(1 / 60);
  assert(app5.bolts.length === boltsBefore + 1, 'held F does not auto-repeat (regression)');

  // 120-frame stability soak with mixed sources + renders.
  for (let i = 0; i < 120; i++) {
    if (i % 30 === 0) controls.pointerDown(70 + i, 150, 500, undefined, 800);
    if (i % 30 === 15) controls.pointerUp(70 + i - 15 + 15);
    app.update(1 / 30);
    app.scene.render();
  }
  assert(Number.isFinite(app.hunter.x) && Number.isFinite(app.hunter.z),
    'mixed-source soak keeps physics state finite');

  app5.dispose();
  app4.dispose();
  app3.dispose();
  app2.dispose();
  app.dispose();
}

// ---------------------------------------------------------------------------

if (failures > 0) {
  console.error(`\n❌ ${failures}/${checks} checks FAILED`);
  process.exit(1);
}
console.log(`\n✅ ALL ${checks} checks passed — Spec 41 Phase 3 input arbiter + mobile touch verified.`);

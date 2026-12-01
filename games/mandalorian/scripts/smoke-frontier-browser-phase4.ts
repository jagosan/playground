/**
 * Spec 41 Phase 4 smoke verification suite (TASK-PLAY-088d)
 *
 * Headless, pure-procedural NullEngine-safe verification of the Dustport
 * browser client integration surface:
 *   1. Playground 3D Lobby integration contract (root package.json scripts,
 *      `src/entities/Equipment.ts` station, `src/ui/FrontierBountyOverlay.ts`,
 *      `src/main.ts` 'frontier-bounty' wiring) — filesystem contract checks.
 *   2. `client/HunterApp.ts` simulation tick (dt clamp) under NullEngine.
 *   3. Chase camera presets ([V] cycling, base-pitch reset, pitch clamps).
 *   4. Unified input state transitions: keyboard → gamepad → touch, jetpack
 *      ignition via touch hold, source-claim persistence (no flicker),
 *      gamepad rising-edge suppression.
 *   5. 5/5 landmark discovery (chime once each, X/5 banner, HUD mirror).
 *   6. NullEngine render stability (60 frames).
 *
 * Runs under `npx tsx scripts/smoke-frontier-browser-phase4.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  HunterApp,
  CAMERA_PRESETS,
  CAMERA_PRESET_ORDER,
  CAMERA_PITCH_MAX_RAD,
  CAMERA_PITCH_MIN_RAD,
  MAX_FRAME_DT_S,
  GAMEPAD_BUTTON_FIRE,
} from '../src/client/HunterApp.ts';
import type { GamepadSourceLike } from '../src/client/HunterInputArbiter.ts';
import type { HunterTouchControls } from '../src/client/HunterTouchControls.ts';
import { DUSTPORT_LANDMARKS } from '../src/world/DustportWorldScene.ts';

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
}

function readRepo(rel: string): string {
  const here = fileURLToPath(new URL('.', import.meta.url));
  return readFileSync(resolve(here, '..', '..', '..', rel), 'utf8');
}

// ---------------------------------------------------------------------------
// A. Playground 3D lobby integration contract (Spec 41 §3 Phase 4).
// ---------------------------------------------------------------------------
const rootPkg = JSON.parse(readRepo('package.json')) as {
  scripts?: Record<string, string | undefined>;
};
assert(
  rootPkg.scripts?.['mando:client'] === 'cd games/mandalorian && npm run client',
  'root package.json mando:client script',
);
assert(
  rootPkg.scripts?.['mando:build'] === 'cd games/mandalorian && npm run build',
  'root package.json mando:build script',
);

const equipmentSrc = readRepo('src/entities/Equipment.ts');
assert(
  equipmentSrc.includes("id: 'eq_frontier_bounty'"),
  "Equipment.ts registers 'eq_frontier_bounty' station",
);
assert(
  equipmentSrc.includes("minigameId: 'frontier-bounty'"),
  "Equipment.ts station maps to minigameId 'frontier-bounty'",
);
assert(
  equipmentSrc.includes('Frontier Bounty: Dustport'),
  'Equipment.ts station display name present',
);

const overlaySrc = readRepo('src/ui/FrontierBountyOverlay.ts');
assert(
  overlaySrc.includes('export class FrontierBountyOverlay'),
  'FrontierBountyOverlay class exported',
);
assert(overlaySrc.includes('5175'), 'overlay targets port 5175');
assert(overlaySrc.includes('iframe'), 'overlay renders an iframe');
assert(
  overlaySrc.includes("event.key === 'Escape'"),
  'overlay closes on [Esc]',
);
assert(
  overlaySrc.includes("emit('TRANSITION_TO_LOBBY'"),
  'overlay emits TRANSITION_TO_LOBBY',
);
assert(overlaySrc.includes('destroy()') || overlaySrc.includes('destroy(): void'), 'overlay exposes destroy()');

const mainSrc = readRepo('src/main.ts');
assert(
  mainSrc.includes("from './ui/FrontierBountyOverlay'"),
  "main.ts imports FrontierBountyOverlay",
);
assert(
  mainSrc.includes("minigameId === 'frontier-bounty'"),
  "main.ts wires 'frontier-bounty' transition branch",
);
assert(
  mainSrc.includes('frontierOverlay.destroy()'),
  'main.ts destroys overlay on lobby return',
);

const gamePkg = JSON.parse(readRepo('games/mandalorian/package.json')) as {
  scripts?: Record<string, string | undefined>;
};
assert(
  (gamePkg.scripts?.build ?? '').includes('vite build'),
  'game build script produces a real vite bundle',
);
assert(
  (gamePkg.scripts?.client ?? '').includes('5175'),
  'game client script serves :5175',
);

// ---------------------------------------------------------------------------
// B. NullEngine boot + simulation tick.
// ---------------------------------------------------------------------------
const engine = new NullEngine();
const app = new HunterApp(engine, null);

assert(app.hud.isHeadless() === true, 'HUD headless with null canvas');
assert(app.inputSource === 'keyboard', 'boots claiming keyboard source');

const t0 = app.gameTime;
app.update(Number.NaN);
app.update(-7);
assert(app.gameTime === t0, 'NaN/negative dt ignored');
app.update(2); // 2 s frame → hard clamp
assert(
  Math.abs(app.gameTime - (t0 + MAX_FRAME_DT_S)) < 1e-12,
  'dt hard-clamped to MAX_FRAME_DT_S (0.05)',
);

// ---------------------------------------------------------------------------
// C. Camera presets: [V] cycling, base-pitch reset, pitch clamps.
// ---------------------------------------------------------------------------
assert(CAMERA_PRESET_ORDER.join(',') === 'chase,wide,close', 'preset order');
app.handleKey('KeyV', true);
app.handleKey('KeyV', false);
assert(app.cameraPreset === 'wide', 'KeyV → wide');
assert(app.cameraPitch === CAMERA_PRESETS.wide.pitchRad, 'pitch resets to wide base');
app.handleKey('KeyV', true);
app.handleKey('KeyV', false);
assert(app.cameraPreset === 'close', 'second KeyV → close');
app.handleKey('KeyV', true);
app.handleKey('KeyV', false);
assert(app.cameraPreset === 'chase', 'third KeyV wraps → chase');

app.applyLookDelta(0, -100000);
assert(app.cameraPitch === CAMERA_PITCH_MAX_RAD, 'look clamp high 1.1 rad');
app.applyLookDelta(0, 100000);
assert(app.cameraPitch === CAMERA_PITCH_MIN_RAD, 'look clamp low -0.6 rad');
app.applyLookDelta(Number.NaN, Number.POSITIVE_INFINITY);
assert(
  app.cameraPitch >= CAMERA_PITCH_MIN_RAD && app.cameraPitch <= CAMERA_PITCH_MAX_RAD,
  'non-finite look deltas rejected safely',
);
app.cameraPreset = 'chase';
app.cameraPitch = CAMERA_PRESETS.chase.pitchRad;

// ---------------------------------------------------------------------------
// D. Unified input state transitions: keyboard → gamepad → touch.
// ---------------------------------------------------------------------------
// D1. Keyboard drives movement, claims 'keyboard'.
app.hunter.x = 0;
app.hunter.y = 0;
app.hunter.heading = 0;
app.handleKey('KeyW', true);
for (let i = 0; i < 30; i++) app.update(1 / 60);
assert(app.inputSource === 'keyboard', "keyboard intent claims 'keyboard'");
assert(Math.hypot(app.hunter.x, app.hunter.y) > 0.05, 'keyboard W moves the hunter');
app.handleKey('KeyW', false);

// D2. Gamepad left stick steals the claim and drives movement.
const padAxes = [0, -1, 0, 0]; // left stick full forward
const mkButton = (down: boolean): { pressed: boolean; value: number } => ({
  pressed: down,
  value: down ? 1 : 0,
});
const padButtons: Array<{ pressed: boolean; value: number } | null> = [];
for (let i = 0; i < 11; i++) padButtons.push(mkButton(false));
const fakePad: GamepadSourceLike = { buttons: padButtons, axes: padAxes };

app.setGamepadSource(fakePad);
const gpPosBefore = { x: app.hunter.x, y: app.hunter.y };
for (let i = 0; i < 30; i++) app.update(1 / 60);
assert(app.inputSource === 'gamepad', 'gamepad stick claims source over keyboard');
assert(
  Math.hypot(app.hunter.x - gpPosBefore.x, app.hunter.y - gpPosBefore.y) > 0.05,
  'gamepad stick moves the hunter',
);

// D3. Gamepad RT rising edge fires exactly once; held holds don't re-edge.
const rtIdx = GAMEPAD_BUTTON_FIRE;
const rtBtn = padButtons[rtIdx];
if (rtBtn) rtBtn.pressed = true;
const boltBase = app.nextBoltId;
app.update(1 / 60);
if (rtBtn) rtBtn.value = 1;
app.update(1 / 60); // still held — no second edge
app.update(1 / 60);
assert(app.nextBoltId === boltBase + 1, 'held RT produces exactly one fire edge');
if (rtBtn) {
  rtBtn.pressed = false;
  rtBtn.value = 0;
}
app.setGamepadSource(null);

// D4. Touch overlay claims 'touch'; [JET] hold ignites the rocket pack.
const controls: HunterTouchControls = app.enableTouchControls(null);
const mode = controls.pointerDown(1, 50, 100, undefined, 800); // left half → move stick
assert(mode === 'move', 'left-half pointerDown claims move stick');
controls.pointerMove(1, 50, -200); // push stick forward past deadzone
for (let i = 0; i < 30; i++) app.update(1 / 60);
assert(app.inputSource === 'touch', 'touch contact claims source over gamepad');
assert(controls.hasContact === true, 'overlay reports active finger contact');

const zBeforeJet = app.hunter.z;
controls.pressJetButton();
for (let i = 0; i < 30; i++) app.update(1 / 60);
assert(app.hunter.isJetpacking === true, '[JET] hold ignites rocket pack');
assert(app.hunter.z >= zBeforeJet, 'rocket pack climbs (z never decreases while thrusting)');
controls.releaseJetButton();
controls.pointerUp(1);
assert(controls.hasContact === false, 'contact released after pointerUp + JET release');

// D5. Quiet frames keep the last claim (no flicker back to keyboard).
for (let i = 0; i < 30; i++) app.update(1 / 60);
assert(app.inputSource === 'touch', 'quiet frames persist last source claim');

// ---------------------------------------------------------------------------
// E. 5/5 landmark discovery.
// ---------------------------------------------------------------------------
app.visitedLandmarks.clear();
const chimeBase = app.audio.getPlayCount('discovery_chime');
for (const lm of DUSTPORT_LANDMARKS) {
  app.hunter.x = lm.x;
  app.hunter.y = lm.y;
  let guard = 0;
  while (app.tickLandmarkDiscovery() !== null && guard < 10) guard += 1;
}
assert(
  app.discoveredCount === 5,
  `all 5 landmarks discovered (got ${app.discoveredCount})`,
);
assert(
  DUSTPORT_LANDMARKS.length === 5,
  'landmark registry has exactly 5 entries',
);
assert(
  app.audio.getPlayCount('discovery_chime') - chimeBase === 5,
  'exactly one discovery chime per landmark',
);
app.update(1 / 60);
const hudData = app.hud.getLastData();
assert(
  hudData !== null && hudData.visitedLandmarks.size === 5,
  'HUD mirrors 5/5 visited set',
);
assert(
  hudData !== null && hudData.landmarks.length === 5,
  'HUD receives full 5-entry landmark checklist',
);
const banner = app.discoveryBannerText ?? '';
assert(banner.startsWith('DISCOVERED:'), `banner shows DISCOVERED: (…) (got '${banner}')`);
assert(banner.includes('5/5'), 'final banner carries 5/5 counter');

// ---------------------------------------------------------------------------
// F. NullEngine render stability.
// ---------------------------------------------------------------------------
for (let i = 0; i < 60; i++) {
  app.update(1 / 60);
  engine.beginFrame();
  app.scene.render();
  engine.endFrame();
}
assert(true, '60 rendered frames without exception');

engine.dispose();

if (failures > 0) {
  console.error(`\n${failures} Spec 41 Phase 4 smoke assertion(s) FAILED`);
  process.exit(1);
}
console.log(
  '✅ Spec 41 Phase 4 (TASK-PLAY-088d) smoke: all assertions green — ' +
    'lobby integration contract (station + overlay + :5175 wiring), NullEngine ' +
    'tick, camera presets, keyboard→gamepad→touch transitions, [JET] ignition, ' +
    'source-claim persistence, 5/5 landmark discovery.',
);

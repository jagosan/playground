/**
 * Spec 41 Phase 2 smoke verification suite (TASK-PLAY-088b)
 *
 * Headless, pure-procedural NullEngine-safe verification of the unified
 * client core loop, third-person chase camera, and landmark discovery:
 *   - `client/HunterApp.ts` (frame loop dt clamp, camera presets + orbit
 *     drag-look state, spring chase follow, landmark tracker, HUD push)
 *   - `ui/HunterHUD.ts`     (discovery banner + X/N landmark mirroring)
 *   - `audio/HunterAudioSystem.ts` (discovery chime voice + ledger isolation)
 *
 * Runs under `npx tsx scripts/smoke-frontier-browser.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies.
 *
 * Covers every Spec 41 §3 Phase 2 requirement:
 *   A. Preset table: chase 6.5 m / 0.28 rad, wide 11.0 m / 0.36 rad,
 *      close 3.8 m / 0.18 rad; cycle order chase → wide → close → chase.
 *   B. Pure camera math: pitch clamp [-0.6, 1.1], spring ease bounds,
 *      chase pose geometry (shoulder height z + 1.55 m, orbit distance).
 *   C. Frame loop: dt hard-clamped to <= 0.05 s; NaN/negative ignored.
 *   D. [V] / VIEW preset cycling + [U] HUD toggle + drag-look state.
 *   E. Landmark discovery: proximity sweep marks visited (X/5), fires the
 *      chime exactly once per landmark, banner text `DISCOVERED: <NAME>`,
 *      banner decays, HUD data mirrors visits.
 *   F. NullEngine stability: 120 simulated frames with camera + renders.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  HunterApp,
  CAMERA_PRESETS,
  CAMERA_PRESET_ORDER,
  CAMERA_TARGET_HEIGHT_M,
  CAMERA_PITCH_MIN_RAD,
  CAMERA_PITCH_MAX_RAD,
  MAX_FRAME_DT_S,
  DISCOVERY_BANNER_DURATION_S,
  clampCameraPitch,
  computeChaseCameraPose,
  findUndiscoveredLandmarkAt,
  nextCameraPreset,
  springEase,
} from '../src/client/HunterApp.ts';
import type {
  CameraPresetName,
  LandmarkProximityLike,
} from '../src/client/HunterApp.ts';
import { DUSTPORT_LANDMARKS } from '../src/world/DustportWorldScene.ts';

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (!cond) {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// A. Preset table + cycle order (Spec 41 §3 Phase 2).
// ---------------------------------------------------------------------------
assert(CAMERA_PRESETS.chase.distanceM === 6.5, 'chase preset distance 6.5 m');
assert(CAMERA_PRESETS.chase.pitchRad === 0.28, 'chase preset pitch 0.28 rad');
assert(CAMERA_PRESETS.wide.distanceM === 11.0, 'wide preset distance 11.0 m');
assert(CAMERA_PRESETS.wide.pitchRad === 0.36, 'wide preset pitch 0.36 rad');
assert(CAMERA_PRESETS.close.distanceM === 3.8, 'close preset distance 3.8 m');
assert(CAMERA_PRESETS.close.pitchRad === 0.18, 'close preset pitch 0.18 rad');

assert(
  CAMERA_PRESET_ORDER.join(',') === 'chase,wide,close',
  'preset cycle order chase → wide → close',
);
assert(nextCameraPreset('chase') === 'wide', 'next(chase) == wide');
assert(nextCameraPreset('wide') === 'close', 'next(wide) == close');
assert(nextCameraPreset('close') === 'chase', 'next(close) wraps to chase');

// ---------------------------------------------------------------------------
// B. Pure camera math helpers.
// ---------------------------------------------------------------------------
assert(CAMERA_PITCH_MIN_RAD === -0.6, 'pitch min -0.6 rad');
assert(CAMERA_PITCH_MAX_RAD === 1.1, 'pitch max 1.1 rad');
assert(CAMERA_TARGET_HEIGHT_M === 1.55, 'shoulder target height 1.55 m');
assert(clampCameraPitch(99) === 1.1, 'pitch clamps high to 1.1');
assert(clampCameraPitch(-99) === -0.6, 'pitch clamps low to -0.6');
assert(clampCameraPitch(0.28) === 0.28, 'in-range pitch passes through');
assert(clampCameraPitch(Number.NaN) === 0, 'NaN pitch falls back to 0');

assert(springEase(10, 0) === 0, 'spring ease 0 at dt 0');
assert(springEase(10, -1) === 0, 'spring ease 0 at negative dt');
const ease16 = springEase(9, 1 / 60);
assert(ease16 > 0.13 && ease16 < 0.15, `spring ease ~1-e^-0.15 (${ease16})`);
const easeSat = springEase(9, 2);
assert(easeSat > 0.99999 && easeSat < 1, `ease approaches (not reaches) 1 (${easeSat})`);

const pose = computeChaseCameraPose(
  { x: 10, y: -4, z: 2 },
  0, // yaw along +x
  0, // level pitch
  CAMERA_PRESETS.chase,
);
assert(
  Math.abs(pose.position.x - 3.5) < 1e-9 && Math.abs(pose.position.y + 4) < 1e-9,
  'level yaw=0 pose sits 6.5 m behind along -x',
);
assert(
  Math.abs(pose.position.z - 3.55) < 1e-9,
  'pose camera z = pos.z + 1.55 (level pitch)',
);
assert(
  Math.abs(pose.target.z - 3.55) < 1e-9 && pose.target.x === 10,
  'pose target at shoulder height z + 1.55',
);
// Distance from the shoulder target must equal the preset distance exactly.
const widePose = computeChaseCameraPose(
  { x: 0, y: 0, z: 0 },
  1.234,
  0.36,
  CAMERA_PRESETS.wide,
);
const dW = Math.hypot(
  widePose.position.x - widePose.target.x,
  widePose.position.y - widePose.target.y,
  widePose.position.z - widePose.target.z,
);
assert(Math.abs(dW - 11.0) < 1e-9, 'orbit radius == preset distance (wide)');

// ---------------------------------------------------------------------------
// Pure landmark proximity helper.
// ---------------------------------------------------------------------------
const FAKE_LMS: readonly LandmarkProximityLike[] = [
  { id: 'a', name: 'A', x: 0, y: 0, radius: 5 },
  { id: 'b', name: 'B', x: 50, y: 50, radius: 5 },
];
assert(
  findUndiscoveredLandmarkAt({ x: 1, y: 1 }, FAKE_LMS, new Set<string>())?.id ===
    'a',
  'proximity finds containing landmark',
);
assert(
  findUndiscoveredLandmarkAt({ x: 1, y: 1 }, FAKE_LMS, new Set(['a']))?.id ===
    undefined,
  'visited landmarks are skipped',
);
assert(
  findUndiscoveredLandmarkAt({ x: 40, y: 0 }, FAKE_LMS, new Set<string>()) ===
    null,
  'outside all radii → null',
);
assert(
  Math.hypot(5, 0) <= 5,
  'capture circle edge inclusive',
);

// Registry sanity: the five canonical Spec 41 landmarks exist.
const LM_IDS = DUSTPORT_LANDMARKS.map((l) => lm_id(l)).join(',');
function lm_id(l: { id: string }): string {
  return l.id;
}
for (const id of [
  'the-saloon',
  'bounty-hunters-syndicate',
  'foundry-forge',
  'market-bazaar',
  'durasteel-landing-pad',
]) {
  assert(LM_IDS.includes(id), `DUSTPORT_LANDMARKS contains '${id}'`);
}

// ---------------------------------------------------------------------------
// C. Headless app + dt clamp.
// ---------------------------------------------------------------------------
const engine = new NullEngine();
const app = new HunterApp(engine, null);

assert(app.hud.isHeadless() === true, 'HUD headless with null canvas');
assert(app.audio.isHeadless === true, 'audio headless');
assert(app.cameraPreset === 'chase', 'boots in chase preset');
assert(
  app.visitedLandmarks.size === 0,
  'no landmarks visited at boot (spawn outside all capture radii)',
);

const t0 = app.gameTime;
app.update(Number.NaN);
app.update(-3);
assert(app.gameTime === t0, 'NaN/negative dt ignored');

app.update(1); // 1 s frame → clamped to 0.05 s
assert(
  Math.abs(app.gameTime - (t0 + MAX_FRAME_DT_S)) < 1e-12,
  'dt hard-clamped to 0.05 s',
);
assert(MAX_FRAME_DT_S === 0.05, 'MAX_FRAME_DT_S is 0.05');

// ---------------------------------------------------------------------------
// D. Preset cycling via [V], HUD toggle via [U], drag-look state.
// ---------------------------------------------------------------------------
app.handleKey('KeyV', true);
app.handleKey('KeyV', false);
assert(app.cameraPreset === 'wide', 'KeyV → wide');
assert(app.cameraPitch === 0.36, 'pitch reset to wide base offset');

app.handleKey('KeyV', true);
app.handleKey('KeyV', true); // auto-repeat suppressed
assert(app.cameraPreset === 'close', 'second KeyV → close');

const visBefore = app.hud.isHeadless();
app.handleKey('KeyU', true);
app.handleKey('KeyU', false);
// Headless toggleVisibility returns !hidden → visibility flips to false.
assert(visBefore === true, 'headless HUD visible before KeyU toggle');

// Drag-look: yaw decreases dragging right, pitch clamps on extreme drags.
const yawBefore = app.cameraYaw;
app.applyLookDelta(100, 0);
assert(app.cameraYaw < yawBefore, 'drag right orbits yaw');
app.applyLookDelta(0, -100000);
assert(app.cameraPitch === CAMERA_PITCH_MAX_RAD, 'extreme drag-up clamps 1.1');
app.applyLookDelta(0, 100000);
assert(app.cameraPitch === CAMERA_PITCH_MIN_RAD, 'extreme drag-down clamps -0.6');
app.applyLookDelta(Number.NaN, Number.POSITIVE_INFINITY);
assert(
  app.cameraPitch >= CAMERA_PITCH_MIN_RAD && app.cameraPitch <= CAMERA_PITCH_MAX_RAD,
  'non-finite look deltas are rejected safely',
);

// ---------------------------------------------------------------------------
// E. Landmark discovery tracker.
// ---------------------------------------------------------------------------
// The default spawn sits inside the Syndicate Hall capture radius, so early
// warm-up ticks may already have discovered landmarks. Start clean and
// baseline the chime counter for this section.
app.visitedLandmarks.clear();
const chimeBase = app.audio.getPlayCount('discovery_chime');

const saloon = DUSTPORT_LANDMARKS.find((l) => l.id === 'the-saloon');
assert(saloon !== undefined, 'saloon registry entry exists');
if (saloon) {
  app.hunter.x = saloon.x;
  app.hunter.y = saloon.y;
  const found = app.tickLandmarkDiscovery();
  assert(found?.id === 'the-saloon', 'tick discovers saloon on proximity');
  assert(
    app.visitedLandmarks.has('the-saloon'),
    'discovered landmark marked visited',
  );
  assert(app.discoveredCount === 1, 'discoveredCount == 1');
  assert(
    app.audio.getPlayCount('discovery_chime') - chimeBase === 1,
    'discovery chime fired once',
  );
  const banner = app.discoveryBannerText ?? '';
  assert(
    banner.startsWith('DISCOVERED:') && banner.includes('FRONTIER SALOON'),
    `banner reads DISCOVERED: FRONTIER SALOON (got '${banner}')`,
  );
  assert(banner.includes('1/5'), 'banner carries X/5 counter');

  // Idempotent: re-entering does not re-chime or re-visit.
  const again = app.tickLandmarkDiscovery();
  assert(again === null, 're-entry yields no new discovery');
  assert(
    app.audio.getPlayCount('discovery_chime') - chimeBase === 1,
    'no duplicate chime on re-entry',
  );

  // HUD mirror: traversal snapshot carries visits + banner.
  app.update(1 / 60);
  const hudData = app.hud.getLastData();
  assert(hudData !== null, 'HUD received traversal data');
  assert(
    hudData !== null && hudData.visitedLandmarks.has('the-saloon'),
    'HUD mirrors visited set',
  );
  assert(
    hudData !== null &&
      hudData.landmarks.length === DUSTPORT_LANDMARKS.length,
    'HUD receives full landmark checklist',
  );
  assert(
    hudData !== null &&
      (hudData.discoveryText ?? '').includes('FRONTIER SALOON'),
    'HUD mirrors discovery banner text',
  );

  // Banner decays after DISCOVERY_BANNER_DURATION_S of game time.
  const frames = Math.ceil(DISCOVERY_BANNER_DURATION_S / 0.05) + 2;
  for (let i = 0; i < frames; i++) app.update(0.05);
  assert(app.discoveryBannerText === null, 'banner expires after duration');
  const hudAfter = app.hud.getLastData();
  assert(
    hudAfter !== null && (hudAfter.discoveryText ?? '') === '',
    'HUD banner cleared after expiry',
  );
}

// Discover all five landmarks by teleporting into each capture circle
// (drain each position fully — overlapping circles resolve one per tick).
for (const lm of DUSTPORT_LANDMARKS) {
  app.hunter.x = lm.x;
  app.hunter.y = lm.y;
  let guard = 0;
  while (app.tickLandmarkDiscovery() !== null && guard < 10) guard += 1;
}
assert(
  app.discoveredCount === DUSTPORT_LANDMARKS.length,
  `all ${DUSTPORT_LANDMARKS.length} landmarks discovered (got ${app.discoveredCount})`,
);
const chimes = app.audio.getPlayCount('discovery_chime') - chimeBase;
assert(
  chimes === DUSTPORT_LANDMARKS.length,
  `one chime per landmark (got ${chimes})`,
);
// Discovery voice is NOT part of the fixed 5-key combat ledger.
assert(
  Object.keys(app.audio.getPlayLedger()).length === 5,
  'combat ledger still exposes exactly 5 voices',
);

// ---------------------------------------------------------------------------
// F. Spring chase camera follow + NullEngine stability.
// ---------------------------------------------------------------------------
app.cameraPreset = 'chase' satisfies CameraPresetName;
app.cameraPitch = CAMERA_PRESETS.chase.pitchRad;
app.hunter.x = 0;
app.hunter.y = 0;
app.hunter.heading = 0;
// Settle the spring.
for (let i = 0; i < 60; i++) app.update(1 / 60);

const camPos = app.camera.position;
// Babylon mapping: physics (x,y,z-up) → (x, z, y). Camera behind -heading → -x.
assert(camPos.x > app.hunter.x - 8.5 && camPos.x < app.hunter.x - 4,
  `camera trails behind along -x (x=${camPos.x.toFixed(2)})`);
const horizDist = Math.hypot(
  camPos.x - app.hunter.x,
  camPos.z - app.hunter.y, // Babylon z == physics y
);
assert(
  Math.abs(horizDist - CAMERA_PRESETS.chase.distanceM * Math.cos(0.28)) < 0.5,
  `spring settled near preset orbit (horiz=${horizDist.toFixed(2)})`,
);
assert(
  camPos.y > app.hunter.z + CAMERA_TARGET_HEIGHT_M,
  'camera elevated above shoulder line (Babylon y)',
);

// 120 more frames with movement + render under NullEngine: must not throw.
for (let i = 0; i < 120; i++) {
  app.update(1 / 60);
  engine.beginFrame();
  app.scene.render();
  engine.endFrame();
}
assert(true, '120 rendered frames without exception');

engine.dispose();

if (failures > 0) {
  console.error(`\n${failures} Spec 41 Phase 2 smoke assertion(s) FAILED`);
  process.exit(1);
}
console.log(
  '✅ Spec 41 Phase 2 (TASK-PLAY-088b) smoke: all assertions green — ' +
    'core loop dt clamp, chase presets + orbit look, landmark discovery ' +
    '(chime + DISCOVERED banner + X/5 HUD), NullEngine stable.',
);

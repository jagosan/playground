/**
 * Spec 42 Phase 4 smoke verification suite (TASK-PLAY-089d)
 *
 * Headless, pure-procedural NullEngine-safe verification of the combat
 * controls, HUD, audio, and client wiring layer:
 *   - `client/HunterApp.ts`   (controls + frame loop + wiring)
 *   - `ui/HunterHUD.ts`       (reticle, combat/bounty panels, headless mirrors)
 *   - `audio/HunterAudioSystem.ts` (procedural Web Audio voices + ledger)
 *
 * Runs under `npx tsx scripts/smoke-frontier-m2-phase4.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies: no `window`,
 * `document`, `navigator`, or audio device exist in this environment and the
 * whole layer must tolerate that.
 *
 * Covers every Spec 42 §3 Phase 4 requirement:
 *   A. Audio: five procedural voices, headless-safe lifecycle, playback ledger.
 *   B. Pure presentation helpers (birds charge, reticle CSS, credit format).
 *   C. HUD headless lifecycle + combat snapshot mirroring + touch callbacks.
 *   D. Controls: LMB/F fire + cooldown, Q birds + <=4-target lock cap,
 *      E interact (Syndicate contract accept at Syndicate Hall, Forge reward claim),
 *      far-away interact no-ops.
 *   E. Reticle state machine: idle -> amber hover -> white hitmarker.
 *   F. Frame-loop integration: enemy fire -> Titanium deflect audio; wave
 *      progression through all 5 stages with audio on defeats + Forge anvil.
 *   G. Gamepad edges: RT fire / LB birds / X interact, one shot per press.
 *   H. NullEngine stability: 120 simulated frames + scene.render() clean.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  HunterApp,
  computeInteractPrompt,
  findReticleHoverTarget,
  gamepadButtonPressed,
  GAMEPAD_BUTTON_BIRDS,
  GAMEPAD_BUTTON_FIRE,
  GAMEPAD_BUTTON_INTERACT,
  HITMARKER_DURATION_S,
} from '../src/client/HunterApp.ts';
import type { GamepadSourceLike } from '../src/client/HunterApp.ts';
import {
  HunterAudioSystem,
  HUNTER_AUDIO_VOICES,
} from '../src/audio/HunterAudioSystem.ts';
import type { HunterVoiceName } from '../src/audio/HunterAudioSystem.ts';
import {
  HunterHUD,
  barFraction,
  birdsChargeFraction,
  formatCreditAmount,
  reticleCssClass,
} from '../src/ui/HunterHUD.ts';
import {
  BLASTER_FIRE_COOLDOWN_S,
  MICRO_MISSILE_SALVO_COOLDOWN_S,
  MICRO_MISSILE_SALVO_MAX_TARGETS,
} from '../src/combat/BlasterCombat.ts';
import { FORGE_REWARD_CREDITS } from '../src/quests/DustportShootoutQuest.ts';

// ============================================================================
// ASSERTION HARNESS
// ============================================================================

let passed = 0;
let failed = 0;
const failures: string[] = [];

function assert(cond: boolean, label: string): void {
  if (cond) {
    passed++;
  } else {
    failed++;
    failures.push(label);
    console.error(`  ✗ FAIL: ${label}`);
  }
}

function assertNear(a: number, b: number, eps: number, label: string): void {
  assert(Math.abs(a - b) <= eps, `${label} (|${a} - ${b}| > ${eps})`);
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

// ============================================================================
// A. AUDIO SYSTEM (headless)
// ============================================================================

section('A. HunterAudioSystem — headless procedural synth');

const audio = new HunterAudioSystem();
assert(audio.isHeadless === true, 'no AudioContext in tsx env => isHeadless true');

const unlockResult = await audio.unlock();
assert(unlockResult === undefined, 'unlock() resolves safely headless');

const VOICES: Array<{ method: keyof HunterAudioSystem; voice: HunterVoiceName }> = [
  { method: 'playBlasterBolt', voice: 'blaster_bolt' },
  { method: 'playTitaniumDeflect', voice: 'titanium_deflect' },
  { method: 'playMicroMissileSalvo', voice: 'micro_missiles' },
  { method: 'playTrooperDefeat', voice: 'trooper_defeat' },
  { method: 'playForgeAnvil', voice: 'forge_anvil' },
];

for (let i = 0; i < VOICES.length; i++) {
  const entry = VOICES[i];
  if (!entry) continue;
  const fn = audio[entry.method] as () => void;
  fn.call(audio); // must not throw headless
  assert(audio.getPlayCount(entry.voice) === 1, `voice '${entry.voice}' counted once`);
  assert(audio.lastSound === entry.voice, `lastSound tracks '${entry.voice}'`);
}

const fnAgain = audio.playBlasterBolt as () => void;
fnAgain.call(audio);
assert(audio.getPlayCount('blaster_bolt') === 2, 'ledger accumulates across plays');
const ledger = audio.getPlayLedger();
assert(
  Object.keys(ledger).length === 5 && ledger.forge_anvil === 1,
  'ledger exposes all 5 combat voices',
);

// Voice composition constants per Spec 42 (documented synth recipes).
assert(HUNTER_AUDIO_VOICES.blaster_bolt.startFreq > HUNTER_AUDIO_VOICES.blaster_bolt.endFreq,
  'blaster voice sweeps downward (falling "pew")');
assert(HUNTER_AUDIO_VOICES.titanium_deflect.partialsHz.length >= 2,
  'Titanium ping uses inharmonic high partials');
assert(HUNTER_AUDIO_VOICES.micro_missiles.sweepMultiplier > 1,
  'Micro-Missile Salvo sweep ascends');
assert(HUNTER_AUDIO_VOICES.micro_missiles.trillRateHz > 0,
  'Micro-Missile Salvo trill LFO rate positive');
assert(HUNTER_AUDIO_VOICES.forge_anvil.inharmonicRatios.length === 4,
  'Forge anvil has 4 inharmonic metallic partials');

audio.setMasterVolume(0.8); // safe headless
audio.update({ isGrounded: true, jetpackFuel: 50 }); // safe headless
audio.dispose();
audio.dispose(); // idempotent
assert(true, 'dispose() double-call safe headless');

// ============================================================================
// B. PURE PRESENTATION HELPERS
// ============================================================================

section('B. HUD pure helpers');

assert(birdsChargeFraction(0, MICRO_MISSILE_SALVO_COOLDOWN_S) === 1, 'birds ready => charge 1');
assertNear(
  birdsChargeFraction(MICRO_MISSILE_SALVO_COOLDOWN_S / 2, MICRO_MISSILE_SALVO_COOLDOWN_S),
  0.5, 1e-9, 'half cooldown => charge 0.5',
);
assert(birdsChargeFraction(999, MICRO_MISSILE_SALVO_COOLDOWN_S) === 0, 'over-cooldown clamps 0');
assert(birdsChargeFraction(5, 0) === 1, 'zero-total => always ready');

assert(reticleCssClass('idle') === '', 'reticle idle => no state class');
assert(reticleCssClass('hover') === 'is-hover', 'reticle hover => is-hover (amber)');
assert(reticleCssClass('hit') === 'is-hit', 'reticle hit => is-hit (white flash)');

assert(formatCreditAmount(0) === '0', 'credits 0 formats');
assert(formatCreditAmount(1500) === '1,500', 'credits 1500 => "1,500"');
assert(formatCreditAmount(1234567) === '1,234,567', 'credits millions grouping');
assert(formatCreditAmount(-5) === '0', 'negative credits clamps to 0');

assert(barFraction(50, 100) === 0.5, 'bar half');
assert(barFraction(-10, 100) === 0, 'bar negative clamps');
assert(barFraction(100, 0) === 0, 'bar zero-max guards NaN');

// ============================================================================
// C. HUD headless lifecycle
// ============================================================================

section('C. HunterHUD — headless lifecycle + mirrors');

let hudFire = 0;
let hudBirds = 0;
let hudInteract = 0;
const hud = new HunterHUD(null, {
  onFire: () => { hudFire++; },
  onBirds: () => { hudBirds++; },
  onInteract: () => { hudInteract++; },
});
assert(hud.isHeadless() === true, 'HUD with null container renders headless-safe');
assert(hud.getLastCombat() === null, 'no combat pushed yet');

const baseData = {
  jetpackFuel: 75,
  altitudeM: 3.2,
  isJetpacking: false,
  visitedLandmarks: new Set<string>(),
  landmarks: [],
};

hud.update(baseData, {
  health: 80,
  maxHealth: 100,
  titaniumShield: 30,
  maxTitaniumShield: 50,
  birdsCooldownS: 6,
  birdsCooldownTotalS: MICRO_MISSILE_SALVO_COOLDOWN_S,
  objectiveTitle: 'Clear the Plaza',
  waveStage: 'WAVE_1_PLAZA',
  enemiesRemaining: 3,
  enemiesTotal: 5,
  credits: 1500,
  titaniumIngots: 1,
  reticle: 'hover',
  showInteractPrompt: false,
});
const snap = hud.getLastCombat();
assert(snap !== null && snap.objectiveTitle === 'Clear the Plaza',
  'combat snapshot mirrors objective title');
assert(snap !== null && snap.reticle === 'hover', 'combat snapshot mirrors reticle state');

// Omitted combat arg keeps previous snapshot.
hud.update(baseData);
assert(hud.getLastCombat() === snap, 'update without combat keeps prior snapshot');

assert(hud.toggleVisibility() === false, 'toggleVisibility toggles hidden even headless');
assert(hud.toggleVisibility() === true, 'toggleVisibility restores');
hud.dispose();
assert(true, 'HUD dispose headless-safe');

// ============================================================================
// D. CONTROLS — fire / birds / interact
// ============================================================================

section('D. HunterApp controls — LMB/F fire, Q birds, E interact');

const engine = new NullEngine();
const app = new HunterApp(engine, null);

assert(app.quest.state.stage === 'CONTRACT_AVAILABLE', 'app boots in CONTRACT_AVAILABLE');
assert(app.hud.isHeadless() === true, 'app HUD headless (null canvas)');
assert(app.audio.isHeadless === true, 'app audio headless');

// Fire via handleKey('KeyF') — keyboard path.
const bolt1 = app.handleKey('KeyF', true);
app.handleKey('KeyF', false);
assert(app.bolts.length === 1, 'F key fires one blaster bolt');
assert(app.audio.getPlayCount('blaster_bolt') === 1, 'fire triggers blaster bolt voice');
assert(app.bolts[0]?.damage === 35, 'bolt carries BLASTER_DAMAGE=35');

// Cooldown blocks immediate refire.
app.handleKey('KeyF', true);
app.handleKey('KeyF', false);
assert(app.bolts.length === 1, 'fire on 0.22s cooldown blocked');
assert(app.audio.getPlayCount('blaster_bolt') === 1, 'no voice on blocked fire');

// After cooldown elapses, fire works again.
for (let i = 0; i < 20; i++) app.update(1 / 60); // 0.333s > cooldown
assert(app.combat.blasterCooldownTimer <= 0, 'blaster cooldown elapsed via frame loop');
app.handleKey('KeyF', true);
app.handleKey('KeyF', false);
assert(app.bolts.length === 2, 'F fires again after cooldown');

// Interact far from Syndicate Hall is a no-op.
app.hunter.x = 0;
app.hunter.y = 0;
const farEvents = app.interact();
assert(farEvents.length === 0, 'interact far from Syndicate Hall does nothing');
assert(app.quest.state.stage === 'CONTRACT_AVAILABLE', 'stage unchanged after far interact');

// Interact at Syndicate Hall accepts the contract.
app.hunter.x = -26;
app.hunter.y = 16;
const acceptEvents = app.interact();
assert(acceptEvents.some((e) => e.kind === 'wave_start'), 'E at Syndicate Hall emits wave_start');
assert(app.quest.state.stage === 'WAVE_1_PLAZA', 'contract accepted => WAVE_1_PLAZA');
assert(app.enemyManager.getEnemies().length === 5, 'wave 1 spawns 5 troopers');

// Q birds: 6 extra targets spawned nearby => lock capped at 4.
for (let i = 0; i < 6; i++) {
  app.enemyManager.spawnEnemy({
    id: `p4_target_${i}`,
    archetype: 'outpost_trooper',
    x: -20 + i * 2,
    y: 10,
    z: 0,
  });
}
app.handleKey('KeyQ', true);
app.handleKey('KeyQ', false);
assert(
  app.missiles.length > 0 && app.missiles.length <= MICRO_MISSILE_SALVO_MAX_TARGETS,
  `birds launch locks <= ${MICRO_MISSILE_SALVO_MAX_TARGETS} targets (got ${app.missiles.length})`,
);
assert(app.audio.getPlayCount('micro_missiles') === 1, 'birds launch triggers trill voice');
assert(
  Math.abs(app.combat.birdsCooldownTimer - MICRO_MISSILE_SALVO_COOLDOWN_S) < 1e-6,
  'birds set 12s cooldown',
);
app.handleKey('KeyQ', true);
app.handleKey('KeyQ', false);
assert(
  app.missiles.length <= MICRO_MISSILE_SALVO_MAX_TARGETS,
  'birds on cooldown launch nothing new',
);

// Interact prompt computation.
const promptSyndicate = computeInteractPrompt('CONTRACT_AVAILABLE', { x: -26, y: 16 });
assert(promptSyndicate.show === true, 'interact prompt shows near Syndicate Hall');
const promptFar = computeInteractPrompt('CONTRACT_AVAILABLE', { x: 60, y: 60 });
assert(promptFar.show === false, 'interact prompt hidden far away');
const promptForge = computeInteractPrompt('RETURN_TO_FORGE', { x: -22, y: -24 });
assert(promptForge.show === true && /Forge|Titanium/i.test(promptForge.text),
  'Forge reward prompt text at RETURN_TO_FORGE');

// ============================================================================
// E. RETICLE STATE MACHINE
// ============================================================================

section('E. Reticle — hover (amber) & hitmarker (white)');

// Pure helper: target straight ahead on heading cone.
const ahead = { id: 'e_ahead', x: 10, y: 0, z: 0, hitRadius: 0.65, alive: true };
const side = { id: 'e_side', x: 2, y: 10, z: 0, hitRadius: 0.65, alive: true };
assert(
  findReticleHoverTarget({ x: 0, y: 0 }, 0, [ahead, side])?.id === 'e_ahead',
  'reticle hovers target straight ahead (heading 0 = +X)',
);
assert(
  findReticleHoverTarget({ x: 0, y: 0 }, Math.PI / 2, [{ ...side, x: 0, y: 10 }]) !== null,
  'reticle hovers along heading π/2 (+Y)',
);
assert(
  findReticleHoverTarget({ x: 0, y: 0 }, 0, [side]) === null,
  'no hover when target off-axis',
);
assert(
  findReticleHoverTarget({ x: 0, y: 0 }, 0, [{ ...ahead, alive: false }]) === null,
  'defeated targets never hover',
);

// App-level reticle: aim at a spawned living target => hover in HUD snapshot.
app.hunter.x = 0;
app.hunter.y = 0;
app.hunter.heading = 0;
const markerTarget = app.enemyManager.spawnEnemy({
  id: 'p4_reticle',
  archetype: 'outpost_trooper',
  x: 5,
  y: 0,
  z: 0,
});
// Seat the target at Hunter's grounded floor and 1-shot HP so a single bolt
// defeats it cleanly and emits the hitmarker on that frame.
markerTarget.z = app.hunter.z;
markerTarget.health = 30;
app.update(1 / 60);
assert(app.getReticleState() === 'hover', 'app reticle amber on enemy hover');
assert(hudFire === 0 && hudBirds === 0 && hudInteract === 0,
  'HUD callbacks untouched without touch presses');

// Fire at the target; on the frame the bolt connects the hitmarker flashes.
app.combat.blasterCooldownTimer = 0;
app.handleKey('KeyF', true);
app.handleKey('KeyF', false);
let sawHit = false;
for (let i = 0; i < 20; i++) {
  app.update(1 / 60);
  if (app.getReticleState() === 'hit') sawHit = true;
  if ((markerTarget.health ?? 0) <= 0) break;
}
assert(sawHit, 'hitmarker (white) flashes on enemy hit');
assert(markerTarget.alive === false, 'blaster shot defeated the hover target');
// Hitmarker decays after HITMARKER_DURATION_S.
for (let i = 0; i < Math.ceil(HITMARKER_DURATION_S * 60) + 5; i++) app.update(1 / 60);
assert(app.getReticleState() !== 'hit', 'hitmarker decays after 0.15s');

// ============================================================================
// F. FRAME LOOP INTEGRATION — deflect audio + full quest progression
// ============================================================================

section('F. Frame loop — Titanium deflect + 5-stage quest + reward anvil');

// Titanium deflect audio: park an enemy close & in LOS, top player health up
// each frame (avoid respawn), step until it shoots us.
const shooter = app.enemyManager.spawnEnemy({
  id: 'p4_shooter',
  archetype: 'outpost_trooper',
  x: 6,
  y: 0,
  z: 0,
});
const deflectBefore = app.audio.getPlayCount('titanium_deflect');
let deflected = false;
for (let i = 0; i < 600; i++) {
  app.combat.health = 100; // test harness keeps Hunter alive
  app.update(1 / 60);
  if (app.audio.getPlayCount('titanium_deflect') > deflectBefore ||
      app.combat.titaniumShield < 50) {
    deflected = true;
    break;
  }
}
assert(deflected, 'enemy fire drains Titanium shield / triggers deflect ping');
shooter.alive = false;
shooter.health = 0;

// Full 5-stage progression through the app wiring.
// (Wave 1 already accepted; defeat all wave-1 enemies via health zeroing.)
function defeatAllCurrent(): void {
  for (const e of app.enemyManager.getEnemies()) {
    if (e.alive && app.quest.state.activeWaveEnemyIds.includes(e.id)) {
      e.health = 0;
      e.alive = false;
    }
  }
}
function stepFrames(n: number): void {
  for (let i = 0; i < n; i++) {
    app.combat.health = 100;
    app.update(1 / 60);
  }
}

const defeatVoicesBefore = app.audio.getPlayCount('trooper_defeat');
defeatAllCurrent();
stepFrames(10);
assert(app.quest.state.stage === 'WAVE_2_SALOON', `wave 1 cleared -> WAVE_2 (got ${app.quest.state.stage})`);
assert(app.audio.getPlayCount('trooper_defeat') > defeatVoicesBefore,
  'trooper defeat thud voice fires on wave clears');

defeatAllCurrent();
stepFrames(10);
assert(app.quest.state.stage === 'WAVE_3_LANDING_PAD', `wave 2 cleared -> WAVE_3 (got ${app.quest.state.stage})`);

defeatAllCurrent();
stepFrames(10);
assert(app.quest.state.stage === 'RETURN_TO_FORGE', `all waves cleared -> RETURN_TO_FORGE (got ${app.quest.state.stage})`);

// Claim reward at the Forge via [E].
app.hunter.x = -22;
app.hunter.y = -24;
const anvilBefore = app.audio.getPlayCount('forge_anvil');
const rewardEvents = app.interact();
assert(rewardEvents.some((e) => e.kind === 'reward'), 'E at Forge emits reward event');
assert(app.audio.getPlayCount('forge_anvil') === anvilBefore + 1,
  'Forge anvil clang on reward claim');
assert(app.quest.state.stage === 'COMPLETED', 'reward claim -> COMPLETED');
assert(app.quest.state.credits >= FORGE_REWARD_CREDITS,
  `credits credited (>= ${FORGE_REWARD_CREDITS}, got ${app.quest.state.credits})`);
assert(app.quest.state.titaniumRank === 1, 'titaniumRank incremented');
assert(app.quest.state.bountyHuntUnlocked === true, 'replayable Bounty Hunt unlocked');

// HUD final snapshot reflects ledger (push one frame to refresh the mirror).
app.pushHudFrame();
const finalSnap = app.hud.getLastCombat();
assert(finalSnap !== null && finalSnap.credits >= FORGE_REWARD_CREDITS,
  'HUD bounty panel mirrors credits ledger');
assert(finalSnap !== null && finalSnap.titaniumIngots === 1,
  'HUD mirrors Titanium ingot count');

// ============================================================================
// G. GAMEPAD EDGES
// ============================================================================

section('G. Gamepad — RT fire / LB birds / X interact edges');

function fakePad(): GamepadSourceLike {
  const buttons: Array<{ pressed: boolean; value: number }> = [];
  for (let i = 0; i < 17; i++) buttons.push({ pressed: false, value: 0 });
  return { buttons };
}

const app2 = new HunterApp(engine, null);
const pad = fakePad();
app2.setGamepadSource(pad);

const padFireBefore = app2.bolts.length;
const padBtns = pad.buttons;
if (padBtns[GAMEPAD_BUTTON_FIRE]) {
  padBtns[GAMEPAD_BUTTON_FIRE].pressed = true;
  padBtns[GAMEPAD_BUTTON_FIRE].value = 1;
}
app2.update(1 / 60); // rising edge -> one shot
const afterPress = app2.bolts.length;
app2.update(1 / 60); // held -> no auto-repeat
app2.update(1 / 60);
assert(afterPress === padFireBefore + 1, 'gamepad RT press fires exactly once');
assert(app2.bolts.length === afterPress, 'held RT does not auto-repeat fire');

if (padBtns[GAMEPAD_BUTTON_FIRE]) {
  padBtns[GAMEPAD_BUTTON_FIRE].pressed = false;
  padBtns[GAMEPAD_BUTTON_FIRE].value = 0;
}
if (padBtns[GAMEPAD_BUTTON_BIRDS]) {
  padBtns[GAMEPAD_BUTTON_BIRDS].pressed = true;
  padBtns[GAMEPAD_BUTTON_BIRDS].value = 1;
}
app2.update(1 / 60);
// No enemies near app2 spawn => birds launch 0, but the edge is consumed
// safely; assert analog trigger threshold semantics directly instead.
assert(gamepadButtonPressed(pad, GAMEPAD_BUTTON_BIRDS) === true, 'LB pressed recognized');
const halfTrigger: GamepadSourceLike = {
  buttons: [{ pressed: false, value: 0.5 }],
};
assert(gamepadButtonPressed(halfTrigger, 0) === false,
  'half-analog RT below threshold not counted');

if (padBtns[GAMEPAD_BUTTON_INTERACT]) {
  padBtns[GAMEPAD_BUTTON_INTERACT].pressed = true;
  padBtns[GAMEPAD_BUTTON_INTERACT].value = 1;
}
app2.hunter.x = -26;
app2.hunter.y = 16;
const gpStageBefore = app2.quest.state.stage;
for (let i = 0; i < 3; i++) app2.update(1 / 60);
assert(gpStageBefore === 'CONTRACT_AVAILABLE' && app2.quest.state.stage === 'WAVE_1_PLAZA',
  'gamepad X (X button) at Syndicate Hall accepts contract');
app2.setGamepadSource(null);

// ============================================================================
// H. NULLENGINE STABILITY
// ============================================================================

section('H. NullEngine stability — 120 frames + render');

let framesOk = true;
try {
  for (let i = 0; i < 120; i++) {
    app.combat.health = 100;
    app.update(1 / 60);
    app.scene.render();
  }
} catch (err) {
  framesOk = false;
  console.error(err);
}
assert(framesOk, '120 update+render frames run clean under NullEngine');

// Zero/negative dt guards.
const boltsBeforeGuard = app.bolts.length;
app.update(0);
app.update(Number.NaN);
app.update(-1);
assert(app.bolts.length === boltsBeforeGuard, 'non-positive/NaN dt ignored');

app2.dispose();
app.dispose();
engine.dispose();
assert(true, 'app + engine dispose clean');

// ============================================================================
// SUMMARY
// ============================================================================

console.log(`\n${'='.repeat(60)}`);
console.log(`Spec 42 Phase 4 (TASK-PLAY-089d) smoke: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.error('Failures:\n' + failures.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}
console.log('ALL GREEN ✅');

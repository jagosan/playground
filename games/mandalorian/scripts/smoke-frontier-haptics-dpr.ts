/**
 * Spec 44 Phase 2 smoke verification suite (TASK-PLAY-091b).
 *
 * Headless, NullEngine-safe verification of the tactile-haptics + mobile-UX
 * phase:
 *   1. `HunterHaptics` pure engine: pattern table (uiTap 15 / blasterFire 18
 *      / birdsSalvo [15,25,15,25,30] / jetpackIgnite [15,30,20] / hitImpact
 *      40), 200 ms hit-impact throttle, `FH_HAPTICS` persistence, and safe
 *      no-op behavior when `navigator.vibrate` is absent or throws.
 *   2. DPR clamp law: `hardwareScalingLevel(dpr, mobile)` = 1/min(dpr, 1.5)
 *      on mobile, 1 on desktop; applied to the live engine.
 *   3. `HunterApp` wiring: blaster fire, jetpack rising-edge-only ignition,
 *      enemy-hit thump + shared throttle, UI taps (VIEW/UI/USE/RUN latch).
 *   4. `hunter-hud.css` contract: safe-area insets, look-stick styles, full
 *      action cluster, portrait hint, audio-unlock pill, compact @media.
 *   5. Audio+Fullscreen unlock pill + portrait hint on a synthetic DOM.
 *
 * Run: npx tsx scripts/smoke-frontier-haptics-dpr.ts   (exit 0 == all green)
 */

import { readFileSync } from 'node:fs';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  HunterApp,
  MOBILE_DPR_CAP,
  hardwareScalingLevel,
} from '../src/client/HunterApp.ts';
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

let failures = 0;
let checks = 0;
function assert(cond: boolean, msg: string): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  }
}

type RecordedPattern = string;
function norm(p: number | number[]): string {
  return Array.isArray(p) ? p.join(',') : String(p);
}

// ===========================================================================
// A. HunterHaptics pure engine (mock navigator + fake clock + fake storage).
// ===========================================================================
{
  const pulses: RecordedPattern[] = [];
  let fakeNow = 1000;
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string): string | null => store.get(k) ?? null,
    setItem: (k: string, v: string): void => void store.set(k, v),
  };
  const nav = { vibrate: (p: number | number[]): boolean => { pulses.push(norm(p)); return true; } };
  const h = new HunterHaptics({ navigator: nav, storage, now: () => fakeNow });

  assert(h.enabled === true, 'A1 haptics default-enabled when FH_HAPTICS unset');
  assert(HAPTICS_UI_TAP_MS === 15, 'A2 uiTap constant 15 ms');
  assert(HAPTICS_BLASTER_FIRE_MS === 18, 'A3 blasterFire constant 18 ms');
  assert(HAPTICS_BIRDS_SALVO_MS.join(',') === '15,25,15,25,30', 'A4 birds pattern [15,25,15,25,30]');
  assert(HAPTICS_JETPACK_IGNITE_MS.join(',') === '15,30,20', 'A5 jetpack pattern [15,30,20]');
  assert(HAPTICS_HIT_IMPACT_MS === 40, 'A6 hitImpact constant 40 ms');
  assert(HAPTICS_HIT_THROTTLE_MS === 200, 'A7 hit throttle constant 200 ms');

  assert(h.uiTap() === true, 'A8 uiTap dispatches');
  assert(pulses[pulses.length - 1] === '15', 'A9 uiTap pulse = [15]');
  h.blasterFire();
  assert(pulses[pulses.length - 1] === '18', 'A10 blasterFire pulse = [18]');
  h.birdsSalvo();
  assert(pulses[pulses.length - 1] === '15,25,15,25,30', 'A11 birdsSalvo pulse train');
  h.jetpackIgnite();
  assert(pulses[pulses.length - 1] === '15,30,20', 'A12 jetpackIgnite pulse train');

  assert(h.hitImpact() === true, 'A13 first hitImpact fires');
  assert(pulses[pulses.length - 1] === '40', 'A14 hitImpact pulse = [40]');
  assert(h.hitImpact() === false, 'A15 immediate second hitImpact throttled');
  assert(h.hitImpact() === false, 'A16 third hitImpact still throttled');
  assert(pulses.filter((p) => p === '40').length === 1, 'A17 only one thump in throttle window');
  fakeNow += 199;
  assert(h.hitImpact() === false, 'A18 199 ms later still throttled');
  fakeNow += 2;
  assert(h.hitImpact() === true, 'A19 201 ms later fires again');

  // Persistence round-trip.
  h.setEnabled(false);
  assert(h.enabled === false, 'A20 setEnabled(false) disables');
  assert(store.get(HAPTICS_STORAGE_TAG) === '0', 'A21 disabled persists FH_HAPTICS=0');
  const before = pulses.length;
  assert(h.uiTap() === false && h.blasterFire() === false, 'A22 disabled pulses are no-ops');
  assert(pulses.length === before, 'A23 disabled emits zero vibrations');
  const h2 = new HunterHaptics({ navigator: nav, storage, now: () => fakeNow });
  assert(h2.enabled === false, 'A24 fresh instance reads FH_HAPTICS=0 → disabled');
  h2.setEnabled(true);
  assert(store.get(HAPTICS_STORAGE_TAG) === '1', 'A25 setEnabled(true) persists FH_HAPTICS=1');

  // No-vibrator hosts (Node/NullEngine, iOS Safari).
  const hNull = new HunterHaptics({ navigator: null, storage: null });
  assert(
    hNull.uiTap() === false &&
      hNull.blasterFire() === false &&
      hNull.birdsSalvo() === false &&
      hNull.jetpackIgnite() === false &&
      hNull.hitImpact() === false,
    'A26 null navigator → every method a silent false',
  );
  const hThrow = new HunterHaptics({
    navigator: { vibrate: (): boolean => { throw new Error('gesture policy'); } },
    storage: null,
  });
  assert(hThrow.uiTap() === false && hThrow.hitImpact() === false, 'A27 throwing vibrate caught');

  // Storage throwing at construction falls back to enabled.
  const hBadStore = new HunterHaptics({
    navigator: null,
    storage: {
      getItem: (): string => { throw new Error('SecurityError'); },
      setItem: (): void => undefined,
    },
  });
  assert(hBadStore.enabled === true, 'A28 throwing storage falls back to enabled');

  // FH_HAPTICS storage tag spelling (not *_KEY, not renamed).
  assert(HAPTICS_STORAGE_TAG === 'FH_HAPTICS', 'A29 storage tag is FH_HAPTICS');
}

// ===========================================================================
// B. DPR clamp law (pure).
// ===========================================================================
{
  assert(MOBILE_DPR_CAP === 1.5, 'B1 MOBILE_DPR_CAP = 1.5');
  assert(Math.abs(hardwareScalingLevel(3, true) - 1 / 1.5) < 1e-12, 'B2 3x mobile → 1/1.5');
  assert(Math.abs(hardwareScalingLevel(2, true) - 1 / 1.5) < 1e-12, 'B3 2x mobile → clamped 1/1.5');
  assert(Math.abs(hardwareScalingLevel(1.25, true) - 0.8) < 1e-12, 'B4 1.25x mobile → 0.8 (unclamped)');
  assert(hardwareScalingLevel(1, true) === 1, 'B5 1x mobile → level 1');
  assert(hardwareScalingLevel(3, false) === 1, 'B6 desktop → level 1 (adaptToDeviceRatio)');
  assert(hardwareScalingLevel(0, true) === 1, 'B7 zero DPR mobile → fallback 1');
  assert(hardwareScalingLevel(Number.NaN, true) === 1, 'B8 NaN DPR mobile → fallback 1');
  assert(hardwareScalingLevel(-2, true) === 1, 'B9 negative DPR mobile → fallback 1');
}

// ===========================================================================
// C. HunterApp integration (NullEngine, canvas null, mock navigator swap).
// ===========================================================================
{
  const engine = new NullEngine({
    renderWidth: 1600,
    renderHeight: 900,
    textureSize: 512,
    deterministicLockstep: false,
    lockstepMaxSteps: 4,
  });
  const app = new HunterApp(engine, null);

  // Default haptics on Node (navigator exists but has no vibrate) = no-op.
  assert(app.haptics.enabled === true, 'C1 app default haptics enabled');
  const bolt0 = app.fire();
  assert(bolt0 !== null, 'C2 first blaster shot spawns a bolt');
  assert(app.haptics.pulseCount === 0, 'C3 Node (no vibrate) → zero pulses dispatched');

  // Swap in the recording haptics.
  const pulses: RecordedPattern[] = [];
  let fakeNow = 1000;
  const nav = {
    vibrate: (p: number | number[]): boolean => { pulses.push(norm(p)); return true; },
    maxTouchPoints: 5,
  };
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });
  app.haptics = new HunterHaptics({ navigator: nav, storage: null, now: () => fakeNow });

  // Fire → 18 ms report. (The first shot in C2 may still hold the 0.22 s
  // blaster cooldown, so step frames until a shot actually spawns.)
  let fired = app.fire();
  for (let i = 0; fired === null && i < 10; i++) {
    app.update(0.05);
    fired = app.fire();
  }
  assert(fired !== null, 'C4a blaster fires once cooldown clears');
  assert(pulses[pulses.length - 1] === '18', 'C4 fire() → haptic [18]');

  // Jetpack: rising edge only.
  const controls = app.enableTouchControls();
  controls.pressJetButton();
  app.update(1 / 60);
  assert(app.hunter.isJetpacking === true, 'C5 jetpack ignites while held');
  const igniteCount = pulses.filter((p) => p === '15,30,20').length;
  assert(igniteCount === 1, 'C6 ignition haptic [15,30,20] exactly once on rising edge');
  app.update(1 / 60);
  app.update(1 / 60);
  assert(
    pulses.filter((p) => p === '15,30,20').length === igniteCount,
    'C7 sustained hold does not re-ignite haptically',
  );
  controls.releaseJetButton();
  app.update(1 / 60);
  assert(app.hunter.isJetpacking === false, 'C8 jetpack cuts on release');

  // Enemy-hit thump + shared 200 ms throttle (fixed fake clock).
  const hx = app.hunter.x;
  const hy = app.hunter.y;
  const enemy = app.enemyManager.spawnEnemy({
    id: 'haptic-probe',
    archetype: 'outpost_trooper',
    x: hx + 1.2,
    y: hy,
    z: app.hunter.z,
    aiState: 'patrol',
  });
  assert(enemy.alive === true, 'C9 haptic-probe enemy spawned alive');
  const thumpsBefore = pulses.filter((p) => p === '40').length;
  app.bolts.push({
    id: 900001,
    x: hx + 0.6,
    y: hy,
    z: app.hunter.z + 0.2,
    vx: 65,
    vy: 0,
    vz: 0,
    damage: 1,
  });
  app.update(1 / 60);
  assert(
    pulses.filter((p) => p === '40').length === thumpsBefore + 1,
    'C10 enemy hit → single 40 ms thump',
  );
  app.bolts.push({
    id: 900002,
    x: hx + 0.6,
    y: hy,
    z: app.hunter.z + 0.2,
    vx: 65,
    vy: 0,
    vz: 0,
    damage: 1,
  });
  app.update(1 / 60);
  assert(
    pulses.filter((p) => p === '40').length === thumpsBefore + 1,
    'C11 second hit inside 200 ms window throttled',
  );
  fakeNow += 250;
  app.bolts.push({
    id: 900003,
    x: hx + 0.6,
    y: hy,
    z: app.hunter.z + 0.2,
    vx: 65,
    vy: 0,
    vz: 0,
    damage: 1,
  });
  app.update(1 / 60);
  assert(
    pulses.filter((p) => p === '40').length === thumpsBefore + 2,
    'C12 thump resumes after throttle window',
  );

  // UI taps: VIEW cycle, UI toggle, USE, RUN latch latch each tick 15 ms.
  const tapsBefore = pulses.filter((p) => p === '15').length;
  app.cycleCameraPreset();
  assert(pulses.filter((p) => p === '15').length === tapsBefore + 1, 'C13 cycleCameraPreset → [15] tick');
  app.toggleHud();
  assert(pulses.filter((p) => p === '15').length === tapsBefore + 2, 'C14 toggleHud → [15] tick');
  app.interact();
  assert(pulses.filter((p) => p === '15').length === tapsBefore + 3, 'C15 interact (USE) → [15] tick');
  controls.pressActionButton('sprint');
  assert(
    controls.sprintLatched === true && pulses.filter((p) => p === '15').length === tapsBefore + 4,
    'C16 RUN latch → [15] tick',
  );

  // [👁️ UI] touch edge flows through update() → toggleHud → tick.
  const tapsPreUi = pulses.filter((p) => p === '15').length;
  controls.pressActionButton('ui');
  app.update(1 / 60);
  assert(pulses.filter((p) => p === '15').length === tapsPreUi + 1, 'C17 touch [UI] edge → [15] via update');

  // DPR applied to the live engine. NullEngine.updateContext() resets the
  // scaling level back to 1 headlessly, so the contract is asserted as a
  // call spy on `setHardwareScalingLevel` + the pure return value.
  const scalingCalls: number[] = [];
  const origSetScaling = engine.setHardwareScalingLevel.bind(engine);
  engine.setHardwareScalingLevel = (lvl: number): void => {
    scalingCalls.push(lvl);
    origSetScaling(lvl);
  };
  const lvl = app.applyDprClamp(3, true);
  assert(Math.abs(lvl - 1 / 1.5) < 1e-12, 'C18 applyDprClamp(3, mobile) returns 1/1.5');
  assert(
    scalingCalls.length >= 1 &&
      Math.abs((scalingCalls[scalingCalls.length - 1] ?? Number.NaN) - 1 / 1.5) < 1e-12,
    'C19 engine.setHardwareScalingLevel received the clamped 1/1.5 level',
  );
  const lvlDesktop = app.applyDprClamp(2, false);
  assert(lvlDesktop === 1 && scalingCalls[scalingCalls.length - 1] === 1, 'C20 applyDprClamp(desktop) → level 1');

  app.dispose();
}

// ===========================================================================
// D. hunter-hud.css contract (Spec 44 Phase 2 selectors; D10–D15 upgraded
//    to the Spec 45 §2.1.3 id-based disc layout — placement moved from
//    class rules to #btn-touch-* rules, sizes explicit per disc).
// ===========================================================================
{
  const css = readFileSync(new URL('../src/ui/hunter-hud.css', import.meta.url), 'utf8');
  const required: Array<[string, string]> = [
    ['env(safe-area-inset-top', 'D1 safe-area-inset-top present'],
    ['env(safe-area-inset-right', 'D2 safe-area-inset-right present'],
    ['env(safe-area-inset-bottom', 'D3 safe-area-inset-bottom present'],
    ['env(safe-area-inset-left', 'D4 safe-area-inset-left present'],
    ['.frontier-touch-look-base', 'D5 look-stick base styles present'],
    ['.frontier-touch-look-nub', 'D6 look-stick nub styles present'],
    ['#frontier-audio-unlock', 'D7 audio-unlock pill styles present'],
    ['.hunter-portrait-hint', 'D8 portrait hint styles present'],
    ['@media (max-height: 520px), (pointer: coarse)', 'D9 compact landscape @media present'],
    ['#btn-touch-fire', 'D10 FIRE disc placement present (Spec 45 id layout)'],
    ['#btn-touch-birds', 'D11 BIRDS disc placement present (Spec 45 id layout)'],
    ['#btn-touch-sprint', 'D12 RUN disc placement present (Spec 45 id layout)'],
    ['#btn-touch-interact', 'D13 USE disc placement present (Spec 45 id layout)'],
    ['#btn-touch-ui', 'D14 UI disc placement present (Spec 45 id layout)'],
    ['width: 72px', 'D15 primary FIRE disc sized 72px (Spec 45 §2.1.3)'],
    ['.hunter-portrait-hint.is-visible', 'D16 portrait hint is-visible state present'],
    ['#frontier-audio-unlock.is-hidden', 'D17 audio pill is-hidden state present'],
  ];
  for (const [needle, msg] of required) {
    assert(css.includes(needle), msg);
  }
  // Safe-area composition uses max(baseline, env(...)) per §2.3.2.
  assert(/max\(\s*\d+px\s*,\s*calc\(env\(safe-area-inset-/.test(css), 'D18 max(baseline, env(+slack)) composition');
}

// ===========================================================================
// E. Audio+Fullscreen pill + portrait hint on a synthetic DOM.
// ===========================================================================
{
  interface FakeEl {
    id: string;
    className: string;
    textContent: string;
    style: Record<string, string>;
    parentNode: FakeEl | null;
    children: FakeEl[];
    classList: { add: (c: string) => void; remove: (c: string) => void; contains: (c: string) => boolean };
    setAttribute: (k: string, v: string) => void;
    appendChild: (c: FakeEl) => FakeEl;
    removeChild: (c: FakeEl) => FakeEl;
    addEventListener: (t: string, fn: (e: unknown) => void) => void;
    removeEventListener: (t: string, fn: (e: unknown) => void) => void;
    dispatch: (t: string, e?: unknown) => void;
    requestFullscreen?: () => { catch: (fn: () => void) => void };
  }
  function fakeEl(): FakeEl {
    const classes = new Set<string>();
    const listeners = new Map<string, Array<(e: unknown) => void>>();
    const el: FakeEl = {
      id: '',
      className: '',
      textContent: '',
      style: {},
      parentNode: null,
      children: [],
      classList: {
        add: (c: string) => void classes.add(c),
        remove: (c: string) => void classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      setAttribute: () => undefined,
      appendChild: (c: FakeEl) => { c.parentNode = el; el.children.push(c); return c; },
      removeChild: (c: FakeEl) => {
        const i = el.children.indexOf(c);
        if (i >= 0) el.children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener: (t: string, fn: (e: unknown) => void) => {
        const arr = listeners.get(t) ?? [];
        arr.push(fn);
        listeners.set(t, arr);
      },
      removeEventListener: (t: string, fn: (e: unknown) => void) => {
        const arr = listeners.get(t) ?? [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      dispatch: (t: string, e?: unknown) => {
        for (const fn of [...(listeners.get(t) ?? [])]) fn(e ?? { preventDefault: () => undefined, stopPropagation: () => undefined });
      },
    };
    return el;
  }

  let fullscreenRequests = 0;
  const body = fakeEl();
  const docEl = fakeEl();
  docEl.requestFullscreen = () => {
    fullscreenRequests += 1;
    return { catch: () => undefined };
  };
  const fakeDocument = {
    body,
    documentElement: docEl,
    fullscreenElement: null,
    createElement: () => fakeEl(),
  };
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true });

  const pulses: RecordedPattern[] = [];
  const nav = { vibrate: (p: number | number[]): boolean => { pulses.push(norm(p)); return true; }, maxTouchPoints: 5 };
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true });

  const engine = new NullEngine({
    renderWidth: 800,
    renderHeight: 450,
    textureSize: 256,
    deterministicLockstep: false,
    lockstepMaxSteps: 4,
  });
  const app = new HunterApp(engine, null);
  app.haptics = new HunterHaptics({ navigator: nav, storage: null, now: () => Date.now() });

  // Audio + Fullscreen unlock pill.
  const pill = app.mountAudioUnlockPill() as unknown as FakeEl | null;
  assert(pill !== null, 'E1 mountAudioUnlockPill returns an element');
  assert(pill !== null && pill.id === 'frontier-audio-unlock', 'E2 pill id is #frontier-audio-unlock');
  assert(pill !== null && body.children.includes(pill), 'E3 pill appended to document.body');
  assert(pill !== null && pill.textContent.includes('Tap to Enable Audio'), 'E4 pill shows tap affordance');
  assert(app.mountAudioUnlockPill() === pill, 'E5 mounting is idempotent');
  pill?.dispatch('pointerdown');
  assert(fullscreenRequests === 1, 'E6 first tap calls requestFullscreen once');
  assert(pill !== null && pill.classList.contains('is-hidden'), 'E7 pill hides after tap');
  assert(pulses.includes('15'), 'E8 unlock tap pulses a 15 ms UI tick');
  // Second tap (already hidden) must not throw; fullscreen stays ≤ 1 request
  // while documentElement is already the fullscreenElement.
  (fakeDocument as { fullscreenElement: unknown }).fullscreenElement = docEl;
  pill?.dispatch('pointerdown');
  assert(fullscreenRequests === 1, 'E9 no duplicate fullscreen request when already fullscreen');

  // Portrait hint.
  const hint = app.mountPortraitHint() as unknown as FakeEl | null;
  assert(hint !== null, 'E10 mountPortraitHint returns an element on touch devices');
  assert(app.updatePortraitHint(800, 400) === true, 'E11 portrait state on 800>400');
  assert(hint !== null && hint.classList.contains('is-visible'), 'E12 hint visible in portrait');
  assert(app.updatePortraitHint(400, 800) === false, 'E13 landscape state on 400x800');
  assert(hint !== null && !hint.classList.contains('is-visible'), 'E14 hint hidden in landscape');

  // Dispose cleans the synthetic DOM nodes it mounted.
  app.dispose();
  assert(
    !body.children.includes(pill as FakeEl) && !body.children.includes(hint as FakeEl),
    'E15 dispose removes pill + portrait hint from the DOM',
  );
}

// ===========================================================================
// F. main.ts DPR contract.
// ===========================================================================
{
  const mainSrc = readFileSync(new URL('../src/client/main.ts', import.meta.url), 'utf8');
  assert(mainSrc.includes('applyDprClamp'), 'F1 main.ts applies the DPR clamp at boot');
  const appSrc = readFileSync(new URL('../src/client/HunterApp.ts', import.meta.url), 'utf8');
  assert(appSrc.includes('this.applyDprClamp();'), 'F2 resize/constructor re-apply the clamp');
}

console.log(
  failures === 0
    ? `PASS: smoke-frontier-haptics-dpr — ${checks} checks, 0 failures`
    : `FAIL: smoke-frontier-haptics-dpr — ${checks} checks, ${failures} failures`,
);
process.exit(failures === 0 ? 0 : 1);
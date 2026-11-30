/**
 * Spec 39 Phase 5 probe — Base Overview HUD Panel & Audio Ambience
 * (`LunarHUD.ts`, `LunarAudioSystem.ts`, `ClientApp.ts`).
 *
 * Headless NullEngine verification exercising:
 *  1. `LunarHUD` Base Management Card (`#lunar-hud-base-overview`):
 *     - Toggling via `[B]` (`handleBaseOverviewKey('KeyB')` / `toggleBaseOverview`),
 *       status-strip `[BASE]` button, base terminal (`openBaseTerminal()`), and
 *       `[Escape]` / close button dismissal.
 *     - Power Grid status readouts: P_gen (kW), P_load (kW), Net power bus,
 *       Battery SOC % bar, time-to-empty estimation (`computeBatteryTimeToEmptyHours`,
 *       `formatTimeToEmpty`), charging/discharging/blackout state transitions.
 *     - Water buffer levels (purified water reservoir L + hydroponic vat buffer L)
 *       and daily water consumption rates (`computeDailyWaterConsumptionL`, 48.0 L/day
 *       for 4 columns × 0.5 L/h × 24 h).
 *     - Hydroponic growth progress bars (primary algae cycle bar + 4 individual
 *       bioreactor column bars + pantry ration count).
 *  2. `LunarAudioSystem` Procedural Web Audio Ambience:
 *     - Tier 1 gentle hydro-pump hum (72 Hz fundamental + 144 Hz harmonic) and
 *       bubbling water filtration (680 Hz Q=4.5 bandpass + 3.2 Hz LFO + discrete
 *       `playHydroFiltrationBubble` percolation droplets).
 *     - Tier 2 high-voltage inverter whine (60 Hz fundamental / 120 Hz harmonic)
 *       near battery vaults (`Z = -45 m`).
 *     - Surface solar servo motor rotation clicks (`playSolarServoClick`,
 *       `updateSolarServoAlignment`) when tracking arrays adjust alignment.
 *     - Spatial base ambience coordinator (`updateBaseAmbience`) across surface
 *       (`Z = 0 m`), Tier 1 (`Z = -15 m`), and Tier 2 (`Z = -45 m`).
 *  3. Full `ClientApp` + `WorldScene` integration under Babylon.js `NullEngine`:
 *     - Live `BasePowerGrid`, `WaterPurifier`, and `LifeSupportHydroponics`
 *       state reflected into `#lunar-hud-base-overview` when toggled via `[B]`
 *       or `openBaseTerminal()`.
 *
 * Run: `npx tsx scripts/probe-spec39-phase5.ts`  (exit code 0 == all green)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import {
  HYDRO_BUBBLE_FILTER_HZ,
  HYDRO_BUBBLE_FILTER_Q,
  HYDRO_BUBBLE_LFO_HZ,
  HYDRO_PUMP_HARMONIC_HZ,
  HYDRO_PUMP_HUM_HZ,
  HYDRO_TIER1_ELEVATION_M,
  INVERTER_FUNDAMENTAL_HZ,
  INVERTER_HARMONIC_HZ,
  INVERTER_VAULT_ELEVATION_M,
  LunarAudioSystem,
  SOLAR_SERVO_CLICK_HZ,
  SOLAR_SERVO_MIN_STEP_RAD,
  SOLAR_SERVO_WHIRR_HZ,
} from '../src/audio/LunarAudioSystem.ts';
import {
  BasePowerGrid,
  InMemoryPowerGridStorage,
} from '../src/base/BasePowerGrid.ts';
import {
  GROWTH_CYCLE_S,
  InMemoryHydroponicsStorage,
  LifeSupportHydroponics,
} from '../src/base/LifeSupportHydroponics.ts';
import {
  InMemoryWaterPurifierStorage,
  WaterPurifier,
} from '../src/base/WaterPurifier.ts';
import { ClientApp } from '../src/client/ClientApp.ts';
import {
  HUD_BASE_HYDROPONIC_COLUMNS,
  HUD_BASE_ID,
  HUD_BASE_OVERVIEW_ID,
  LunarHUD,
  computeBatteryTimeToEmptyHours,
  computeDailyWaterConsumptionL,
  formatTimeToEmpty,
} from '../src/ui/LunarHUD.ts';

let failures = 0;
let checks = 0;

function check(label: string, pass: boolean, detail?: string): void {
  checks += 1;
  if (pass) {
    console.log(`  [PASS] ${label}`);
  } else {
    failures += 1;
    console.error(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function near(a: number, b: number, eps = 1e-6): boolean {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;
}

// ---------------------------------------------------------------------------
// Minimal headless Fake DOM matching LunarHUD's structural Documentish contract
// ---------------------------------------------------------------------------

interface FakeElement {
  id: string;
  className: string;
  textContent: string | null;
  style: Record<string, string>;
  classList: {
    add(name: string): void;
    remove(name: string): void;
    contains(name: string): boolean;
  };
  children: FakeElement[];
  parent: FakeElement | null;
  attributes: Map<string, string>;
  listeners: Map<string, Array<(event: unknown) => void>>;
  appendChild<T>(child: T): T;
  remove(): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  dispatchEvent(type: string, event?: unknown): void;
}

function makeFakeElement(_tag: string, registry: Map<string, FakeElement>): FakeElement {
  const attributes = new Map<string, string>();
  const children: FakeElement[] = [];
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const el: FakeElement = {
    id: '',
    className: '',
    textContent: null,
    style: { width: '' },
    classList: {
      add(name) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        set.add(name);
        el.className = [...set].join(' ');
      },
      remove(name) {
        const set = new Set(el.className.split(/\s+/).filter(Boolean));
        set.delete(name);
        el.className = [...set].join(' ');
      },
      contains(name) {
        return el.className.split(/\s+/).includes(name);
      },
    },
    children,
    parent: null,
    attributes,
    listeners,
    appendChild(child) {
      (child as FakeElement).parent = el;
      children.push(child as FakeElement);
      return child;
    },
    remove() {
      if (el.parent !== null) {
        const idx = el.parent.children.indexOf(el);
        if (idx >= 0) el.parent.children.splice(idx, 1);
      }
      registry.delete(el.id);
    },
    getAttribute(name) {
      return attributes.get(name) ?? null;
    },
    setAttribute(name, value) {
      attributes.set(name, value);
      if (name === 'id') {
        el.id = value;
        registry.set(value, el);
      }
    },
    addEventListener(type, listener) {
      const arr = listeners.get(type) ?? [];
      arr.push(listener);
      listeners.set(type, arr);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event);
    },
  };
  return el;
}

function makeFakeDocument() {
  const registry = new Map<string, FakeElement>();
  const docListeners = new Map<string, Array<(event: unknown) => void>>();
  const body = makeFakeElement('body', registry);
  return {
    body,
    registry,
    createElement: (tag: string) => makeFakeElement(tag, registry),
    getElementById: (id: string) => registry.get(id) ?? null,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      const arr = docListeners.get(type) ?? [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    dispatchKeydown: (code: string) => {
      for (const fn of docListeners.get('keydown') ?? []) fn({ code });
    },
  };
}

type FakeDoc = ReturnType<typeof makeFakeDocument>;

function textOf(doc: FakeDoc, id: string): string {
  return doc.getElementById(id)?.textContent ?? '';
}

function hasClass(doc: FakeDoc, id: string, cls: string): boolean {
  return doc.getElementById(id)?.classList.contains(cls) ?? false;
}

function attrOf(doc: FakeDoc, id: string, attr: string): string {
  return doc.getElementById(id)?.getAttribute(attr) ?? '';
}

async function main(): Promise<void> {
  console.log('=== Spec 39 Phase 5: Base Overview HUD Panel & Audio Ambience Probe ===\n');

  // -------------------------------------------------------------------------
  // 1. Pure Time-to-Empty & Daily Water Consumption Laws
  // -------------------------------------------------------------------------
  console.log('-- 1. Pure Time-to-Empty & Daily Water Consumption Laws --');
  check(
    'HUD_BASE_OVERVIEW_ID and HUD_BASE_ID match #lunar-hud-base-overview',
    HUD_BASE_OVERVIEW_ID === 'lunar-hud-base-overview' && HUD_BASE_ID === HUD_BASE_OVERVIEW_ID,
  );
  check(
    'computeBatteryTimeToEmptyHours returns null when charging (P_gen >= P_load)',
    computeBatteryTimeToEmptyHours(42.3, 12.5, 400) === null &&
      computeBatteryTimeToEmptyHours(10.0, 10.0, 250) === null,
  );
  check(
    'computeBatteryTimeToEmptyHours computes exact hours when discharging (400 kWh / 16 kW = 25.0 h)',
    near(computeBatteryTimeToEmptyHours(4.0, 20.0, 400) ?? -1, 25.0),
  );
  check(
    'computeBatteryTimeToEmptyHours returns 0 when stored energy is 0 under net drain',
    computeBatteryTimeToEmptyHours(0, 10, 0) === 0,
  );
  check(
    'formatTimeToEmpty renders discharging, empty, charging, and stable states cleanly',
    formatTimeToEmpty(25.0, -16) === '25.0h' &&
      formatTimeToEmpty(0, -10) === '0.0h (EMPTY)' &&
      formatTimeToEmpty(null, 20) === '∞ (CHARGING)' &&
      formatTimeToEmpty(null, 0) === '∞ (STABLE)',
  );
  check(
    'computeDailyWaterConsumptionL: 4 columns × 0.5 L/h × 24 h = 48.0 L/day',
    near(computeDailyWaterConsumptionL(4), 48.0) &&
      near(computeDailyWaterConsumptionL(2), 24.0),
  );

  // -------------------------------------------------------------------------
  // 2. LunarHUD Base Overview Management Card DOM & Interaction
  // -------------------------------------------------------------------------
  console.log('\n-- 2. LunarHUD Base Overview Card DOM, Toggles & Telemetry --');
  const doc = makeFakeDocument();
  const hud = new LunarHUD({ document: doc as never });

  check(
    'Base Overview card #lunar-hud-base-overview built and starts hidden',
    doc.getElementById(HUD_BASE_OVERVIEW_ID) !== null &&
      hasClass(doc, HUD_BASE_OVERVIEW_ID, 'is-hidden') &&
      !hud.isBaseOverviewVisible(),
  );
  check(
    'Status strip contains [BASE] toggle button (#lunar-hud-base-button)',
    textOf(doc, 'lunar-hud-base-button') === '[BASE]',
  );

  // Toggle via [B] key handler
  const handledB = hud.handleBaseOverviewKey('KeyB', 'down');
  check(
    'handleBaseOverviewKey("KeyB", "down") opens the Base Overview card',
    handledB &&
      hud.isBaseOverviewVisible() &&
      !hasClass(doc, HUD_BASE_OVERVIEW_ID, 'is-hidden') &&
      attrOf(doc, HUD_BASE_OVERVIEW_ID, 'data-open') === '1',
  );

  // Toggle closed via [B]
  hud.handleBaseOverviewKey('KeyB', 'down');
  check(
    'second [B] press closes the Base Overview card',
    !hud.isBaseOverviewVisible() &&
      hasClass(doc, HUD_BASE_OVERVIEW_ID, 'is-hidden') &&
      attrOf(doc, HUD_BASE_OVERVIEW_ID, 'data-open') === '0',
  );

  // Open via base terminal interaction
  check(
    'openBaseTerminal() opens the Base Overview card',
    hud.openBaseTerminal() && hud.isBaseOverviewOpen(),
  );

  // Dismiss via document Escape keydown
  doc.dispatchKeydown('Escape');
  check(
    'Escape keydown dismisses the open Base Overview card',
    !hud.isBaseOverviewVisible(),
  );

  // Status-strip [BASE] button click & close button click
  doc.getElementById('lunar-hud-base-button')?.dispatchEvent('click');
  check('Clicking [BASE] status-strip button opens the card', hud.isBaseOverviewVisible());
  doc.getElementById('lunar-hud-base-close')?.dispatchEvent('click');
  check('Clicking ✕ close button closes the card', !hud.isBaseOverviewVisible());

  // Paint charging daytime telemetry
  hud.showBaseOverview();
  hud.updateBaseOverview({
    pGenKw: 84.6,
    pLoadKw: 14.6,
    batteryPercent: 80,
    storedEnergyKwh: 400,
    capacityKwh: 500,
    isBlackout: false,
    waterReservoirL: 640.5,
    waterReservoirCapacityL: 1000,
    waterBufferL: 42.5,
    waterBufferCapacityL: 50,
    activeColumnCount: 4,
    hydroponicGrowthPercent: 65,
    columnGrowthPercents: [65, 50, 80, 100],
    foodPackCount: 12,
    pantryCapacity: 64,
    hydroponicsPhase: 'growing',
  });

  check(
    'Power Grid charging readout displays P_gen, P_load, Net Bus, Battery %, and ∞ (CHARGING)',
    textOf(doc, 'hud-base-p-gen-value') === '84.6 kW' &&
      textOf(doc, 'hud-base-p-load-value') === '14.6 kW' &&
      textOf(doc, 'hud-base-net-power-value') === '+70.0 kW' &&
      textOf(doc, 'hud-base-battery-value') === '80%' &&
      textOf(doc, 'hud-base-tte-value') === '∞ (CHARGING)' &&
      textOf(doc, 'hud-base-grid-status') === 'GRID CHARGING',
    `${textOf(doc, 'hud-base-p-gen-value')} / ${textOf(doc, 'hud-base-tte-value')}`,
  );
  check(
    'Water reservoir, vat buffer, and daily consumption (48.0 L/day) painted accurately',
    textOf(doc, 'hud-base-water-reservoir-value') === '640.5 / 1,000 L' &&
      textOf(doc, 'hud-base-water-buffer-value') === '42.5 / 50 L' &&
      textOf(doc, 'hud-base-water-consumption-value') === '48.0 L/day',
    textOf(doc, 'hud-base-water-consumption-value'),
  );
  check(
    'Hydroponic growth progress bars (primary cycle + 4 bioreactor columns) and pantry count painted',
    textOf(doc, 'hud-base-hydro-growth-value') === '65%' &&
      doc.getElementById('lunar-hud-base-hydro-growth-bar-fill')?.style.width === '65.0%' &&
      textOf(doc, 'hud-base-hydro-col-0-value') === '65%' &&
      textOf(doc, 'hud-base-hydro-col-1-value') === '50%' &&
      textOf(doc, 'hud-base-hydro-col-2-value') === '80%' &&
      textOf(doc, 'hud-base-hydro-col-3-value') === '100%' &&
      doc.getElementById('lunar-hud-base-hydro-col-3-bar-fill')?.style.width === '100.0%' &&
      hasClass(doc, 'lunar-hud-base-hydro-col-3-bar-fill', 'is-full') &&
      textOf(doc, 'hud-base-food-packs-value') === '12 / 64 packs',
  );

  // Paint lunar-night discharging telemetry (time-to-empty estimation)
  hud.updateBaseOverview({
    pGenKw: 0,
    pLoadKw: 12.5,
    batteryPercent: 50,
    storedEnergyKwh: 250,
    capacityKwh: 500,
    waterReservoirL: 300,
    hydroponicGrowthPercent: 40,
  });
  check(
    'Lunar-night discharge estimates 20.0h time-to-empty (250 kWh / 12.5 kW)',
    textOf(doc, 'hud-base-tte-value') === '20.0h' &&
      textOf(doc, 'hud-base-net-power-value') === '−12.5 kW' &&
      textOf(doc, 'hud-base-grid-status') === 'BATTERY DISCHARGING' &&
      attrOf(doc, HUD_BASE_OVERVIEW_ID, 'data-tte-hours') === '20.0',
    textOf(doc, 'hud-base-tte-value'),
  );

  // Paint emergency blackout telemetry
  hud.updateBaseOverview({
    pGenKw: 0,
    pLoadKw: 10.0,
    batteryPercent: 0,
    storedEnergyKwh: 0,
    capacityKwh: 500,
    isBlackout: true,
    waterReservoirL: 100,
    hydroponicGrowthPercent: 40,
    hydroponicsPhase: 'unpowered',
  });
  check(
    'Emergency blackout flags .is-blackout and 0.0h (BLACKOUT)',
    hasClass(doc, HUD_BASE_OVERVIEW_ID, 'is-blackout') &&
      textOf(doc, 'hud-base-tte-value') === '0.0h (BLACKOUT)' &&
      textOf(doc, 'hud-base-grid-status') === 'EMERGENCY BLACKOUT' &&
      textOf(doc, 'hud-base-hydro-status') === 'UNPOWERED (BLACKOUT)' &&
      attrOf(doc, HUD_BASE_OVERVIEW_ID, 'data-blackout') === '1',
  );

  hud.dispose();

  // -------------------------------------------------------------------------
  // 3. LunarAudioSystem Procedural Web Audio Ambience
  // -------------------------------------------------------------------------
  console.log('\n-- 3. LunarAudioSystem Procedural Web Audio Ambience --');
  const audio = new LunarAudioSystem();

  // Pre-init safety
  audio.setHydroPumpAmbience(0.6, 1.2);
  audio.setInverterWhine(0.8, 0.7);
  audio.playSolarServoClick(0.03);
  audio.playHydroFiltrationBubble(0.8);
  check(
    'Pre-init calls remember continuous levels and do not throw',
    near(audio.getHydroPumpLevel(), 0.6) &&
      near(audio.getInverterWhineLevel(), 0.8) &&
      audio.getSolarServoClickCount() === 0 &&
      audio.getHydroBubbleCount() === 0,
  );

  await audio.init();
  check('Audio system initialized in headless mock mode', audio.isInitialized() && audio.isHeadless());

  // 3a. Tier 1 Gentle Hydro-Pump Hum & Bubbling Water Filtration
  check(
    'Canonical Tier 1 hydro-pump & filtration constants (72/144 Hz hum, 680 Hz Q=4.5 filter, 3.2 Hz LFO)',
    HYDRO_PUMP_HUM_HZ === 72 &&
      HYDRO_PUMP_HARMONIC_HZ === 144 &&
      HYDRO_BUBBLE_FILTER_HZ === 680 &&
      HYDRO_BUBBLE_FILTER_Q === 4.5 &&
      HYDRO_BUBBLE_LFO_HZ === 3.2,
  );
  audio.setHydroPumpAmbience(0.85, 1.4);
  audio.playHydroFiltrationBubble(0.9);
  audio.playHydroFiltrationBubble(0.75);
  check(
    'Tier 1 hydro-pump hum active at 72 Hz with 2 discrete filtration bubble pulses recorded',
    audio.isHydroPumpActive() &&
      near(audio.getHydroPumpLevel(), 0.85) &&
      audio.getHydroPumpFrequencyHz() === 72 &&
      audio.getHydroBubbleFilterFrequencyHz() > HYDRO_BUBBLE_FILTER_HZ &&
      audio.getHydroBubbleCount() === 2 &&
      audio.getLastHydroBubbleAt() > Number.NEGATIVE_INFINITY,
  );

  // 3b. Tier 2 High-Voltage Inverter Whine (60 Hz / 120 Hz) near Battery Vaults
  const invFreqs = audio.getInverterFrequenciesHz();
  check(
    'Tier 2 battery-vault inverter whine locked to 60 Hz fundamental & 120 Hz harmonic',
    INVERTER_FUNDAMENTAL_HZ === 60 &&
      INVERTER_HARMONIC_HZ === 120 &&
      invFreqs.fundamentalHz === 60 &&
      invFreqs.harmonicHz === 120 &&
      audio.isInverterWhineActive(),
  );
  audio.setInverterWhine(false);
  check('setInverterWhine(false) gates inverter whine to 0', !audio.isInverterWhineActive() && audio.getInverterWhineLevel() === 0);

  // 3c. Surface Solar Servo Motor Rotation Clicks
  check(
    'Canonical solar servo constants (1450 Hz pawl click, 310 Hz actuator whirr, 0.002 rad min step)',
    SOLAR_SERVO_CLICK_HZ === 1450 &&
      SOLAR_SERVO_WHIRR_HZ === 310 &&
      SOLAR_SERVO_MIN_STEP_RAD === 0.002,
  );
  const subStepFired = audio.updateSolarServoAlignment(0.0005);
  check(
    'updateSolarServoAlignment ignores sub-threshold alignment jitter (< 0.002 rad)',
    !subStepFired && audio.getSolarServoClickCount() === 0,
  );
  const slewFired1 = audio.updateSolarServoAlignment(0.025);
  const slewFired2 = audio.updateSolarServoAlignment(-0.015);
  check(
    'updateSolarServoAlignment fires solar servo rotation clicks when arrays adjust alignment',
    slewFired1 &&
      slewFired2 &&
      audio.getSolarServoClickCount() === 2 &&
      audio.getLastSolarServoClickAt() > Number.NEGATIVE_INFINITY,
  );

  // 3d. Spatial Elevation Ambience Coordinator (Surface -> Tier 1 -> Tier 2)
  audio.updateBaseAmbience({
    playerElevationM: HYDRO_TIER1_ELEVATION_M, // -15 m (Tier 1 Hydroponics)
    radialDistanceM: 0,
    solarSlewDeltaRad: 0.01,
  });
  check(
    'At Tier 1 (Z = -15 m): hydro-pump hum peaks (1.0) while Tier 2 inverter whine is silent (0.0)',
    near(audio.getHydroPumpLevel(), 1.0) &&
      near(audio.getInverterWhineLevel(), 0.0) &&
      audio.getSolarServoClickCount() === 3,
  );

  audio.updateBaseAmbience({
    playerElevationM: INVERTER_VAULT_ELEVATION_M, // -45 m (Tier 2 Battery Vault)
    radialDistanceM: 0,
    solarSlewDeltaRad: 0,
  });
  check(
    'At Tier 2 (Z = -45 m): 60/120 Hz inverter whine peaks (1.0) while Tier 1 hydro-pump attenuates to 0',
    near(audio.getInverterWhineLevel(), 1.0) &&
      near(audio.getHydroPumpLevel(), 0.0) &&
      audio.getSolarServoClickCount() === 3,
  );

  audio.dispose();
  check(
    'Post-dispose audio state zeroes cleanly',
    !audio.isHydroPumpActive() &&
      !audio.isInverterWhineActive() &&
      audio.getSolarServoClickCount() === 0,
  );

  // -------------------------------------------------------------------------
  // 4. ClientApp + WorldScene Live Integration under NullEngine
  // -------------------------------------------------------------------------
  console.log('\n-- 4. ClientApp + WorldScene Integration (NullEngine) --');
  const appDoc = makeFakeDocument();
  (globalThis as { document?: unknown }).document = appDoc;

  const app = new ClientApp({
    seed: 'spec39-phase5-base-hud',
    username: 'commander',
    faction: 'ARTEMIS',
    silent: true,
    autoConnect: false,
  });
  await app.init(new NullEngine({ renderWidth: 320, renderHeight: 240 } as never));

  // Build Spec 39 Phase 1–3 subsystems in WorldScene
  const grid = new BasePowerGrid({
    storage: new InMemoryPowerGridStorage(),
    initial: {
      arraysInstalled: 2,
      batteryCells: 2,
      storedEnergyKwh: 375,
      loadKw: 15.0,
    },
  });
  app.world.buildSolarFarm({ grid });

  const purifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { waterReservoirL: 520 },
  });
  app.world.buildWaterPurifier({ purifier });

  const hydro = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 44 },
  });
  hydro.update(GROWTH_CYCLE_S * 1.5, { powered: true }); // 1 pack harvested + 50 % into cycle 2
  app.world.buildHydroponicVats({ hydroponics: hydro });

  // Press [B] in ClientApp to open and populate Base Overview Card
  const keyConsumed = app.handleKeyInput('KeyB', 'down');
  app.handleKeyInput('KeyB', 'up');
  check(
    'ClientApp [B] hotkey opens Base Overview HUD card and populates live colony telemetry',
    keyConsumed &&
      app.isBaseOverviewVisible() &&
      textOf(appDoc, 'hud-base-battery-value') === '75%' &&
      textOf(appDoc, 'hud-base-water-reservoir-value') === '520.0 / 1,000 L' &&
      textOf(appDoc, 'hud-base-hydro-growth-value') === '50%' &&
      textOf(appDoc, 'hud-base-food-packs-value') === '1 / 64 packs',
    `bat=${textOf(appDoc, 'hud-base-battery-value')} water=${textOf(appDoc, 'hud-base-water-reservoir-value')} hydro=${textOf(appDoc, 'hud-base-hydro-growth-value')}`,
  );

  // Press [B] again to close, then reopen via openBaseTerminal()
  app.handleKeyInput('KeyB', 'down');
  app.handleKeyInput('KeyB', 'up');
  check('Second [B] press in ClientApp closes Base Overview HUD card', !app.isBaseOverviewVisible());
  check('ClientApp.openBaseTerminal() reopens the Base Overview card', app.openBaseTerminal() && app.isBaseOverviewVisible());

  app.dispose();
  delete (globalThis as { document?: unknown }).document;

  console.log(`\n${checks - failures}/${checks} assertions passed.`);
  if (failures > 0) {
    console.error(`${failures} FAILURES`);
    process.exitCode = 1;
  }
}

void main().catch((err: unknown) => {
  console.error('PROBE CRASH:', err);
  process.exitCode = 1;
});

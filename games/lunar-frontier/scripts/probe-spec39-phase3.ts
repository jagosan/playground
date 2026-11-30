/**
 * Spec 39 Phase 3 probe — Subterranean Hydroponic Vats & Growth Cycling
 * (`LifeSupportHydroponics.ts`).
 *
 * Headless NullEngine verification exercising {@link LifeSupportHydroponics}
 * and its `WorldScene` & `DatabaseManager` integration:
 *  1. Pure production laws: 4 columns × 2.5 kW load, 0.5 L/h water draw per
 *     column, 180.0 s growth cycle, deterministic swirl-bubble aeration law.
 *  2. Growth-cycle state machine (Food Production Gate): 1 full 180 s cycle
 *     consumes the specified water and increments `foodPackCount` by 1, with
 *     automated `SYNTHETIC_FOOD_PACK` spawning into the colony pantry crate.
 *  3. Starvation (dry buffer), resupply recovery, and blackout pause.
 *  4. Colony pantry crate capacity clamp, pantry-full harvest hold, external
 *     duck-typed pantry targets, and food-pack retrieval.
 *  5. Biological CO₂ scrubbing / O₂ venting accumulation + column scaling.
 *  6. Client persistence (versioned envelope + storage) and server SQLite
 *     persistence (`base_hydroponics` shard via `DatabaseManager`).
 *  7. `WorldScene.buildHydroponicVats` / `updateHydroponics` under `NullEngine`
 *     — glass columns, magenta/cyan glow lights, bubble fallback nodes,
 *     closed-loop purifier feed, and per-frame world tick.
 *
 * Run: `npx tsx scripts/probe-spec39-phase3.ts`  (exit code 0 == all green)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BUBBLE_AERATION_BOOST,
  BUBBLE_BASE_RATE_PER_S,
  COLONY_PANTRY_CAPACITY,
  CO2_SCRUBBED_KG_PER_H_PER_COLUMN,
  GROWTH_CYCLE_S,
  HYDROPONICS_ANCHOR,
  HYDROPONICS_SAVE_VERSION,
  HYDROPONICS_STORAGE_TAG,
  HYDROPONIC_COLUMN_COUNT,
  HYDROPONIC_POWER_KW_PER_COLUMN,
  HYDROPONIC_WATER_L_PER_H_PER_COLUMN,
  InMemoryHydroponicsStorage,
  LifeSupportHydroponics,
  O2_GENERATED_KG_PER_H_PER_COLUMN,
  SYNTHETIC_FOOD_PACK,
  VAT_WATER_BUFFER_CAPACITY_L,
  bubbleAerationRatePerSecond,
  defaultHydroponicsState,
  deserializeHydroponicsState,
  detectHydroponicsStorage,
  hydroponicsPowerDrawKw,
  hydroponicsWaterPerCycleL,
  serializeHydroponicsState,
  validateHydroponicsShape,
} from '../src/base/LifeSupportHydroponics.ts';
import DatabaseManager from '../src/database.ts';
import { WorldScene } from '../src/engine/WorldScene.ts';

let failures = 0;
let checks = 0;
function check(label: string, cond: boolean): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL  ${label}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

const near = (a: number, b: number, eps = 1e-9): boolean =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;

async function main(): Promise<void> {
  console.log('--- 1. Pure production laws (Spec 39 §2.3) ---');
  check('HYDROPONIC_COLUMN_COUNT == 4', HYDROPONIC_COLUMN_COUNT === 4);
  check('2.5 kW electrical load per column', HYDROPONIC_POWER_KW_PER_COLUMN === 2.5);
  check('0.5 L/h purified water draw per column', HYDROPONIC_WATER_L_PER_H_PER_COLUMN === 0.5);
  check('GROWTH_CYCLE_S == 180.0', GROWTH_CYCLE_S === 180.0);
  check('SYNTHETIC_FOOD_PACK item id', SYNTHETIC_FOOD_PACK === 'SYNTHETIC_FOOD_PACK');
  check('10 kW total load for 4 columns', near(hydroponicsPowerDrawKw(4), 10.0));
  check('0 kW load for 0 columns', hydroponicsPowerDrawKw(0) === 0);
  check('power law clamps columns to 0..16', hydroponicsPowerDrawKw(99) === 40 && hydroponicsPowerDrawKw(-2) === 0);
  check('one full cycle consumes 0.1 L water (4 × 0.5 L/h × 180 s)', near(hydroponicsWaterPerCycleL(4), 0.1));
  check('one cycle with 2 columns consumes 0.05 L', near(hydroponicsWaterPerCycleL(2), 0.05));
  check('cycle water law rejects NaN columns', near(hydroponicsWaterPerCycleL(NaN), 0));

  const rateStart = bubbleAerationRatePerSecond(0);
  const rateMid = bubbleAerationRatePerSecond(GROWTH_CYCLE_S / 2);
  const rateEnd = bubbleAerationRatePerSecond(GROWTH_CYCLE_S - 1e-7);
  check('bubble law starts at base rate 26/s', near(rateStart, BUBBLE_BASE_RATE_PER_S, 1e-6));
  check('bubble law peaks at base × (1 + 0.75) mid-cycle', near(rateMid, BUBBLE_BASE_RATE_PER_S * (1 + BUBBLE_AERATION_BOOST), 1e-6));
  check('bubble law is periodic across the cycle boundary', near(rateEnd, rateStart, 1e-4));
  check('bubble law rises monotonically over the first quarter cycle',
    bubbleAerationRatePerSecond(0) < bubbleAerationRatePerSecond(45)
    && bubbleAerationRatePerSecond(45) < bubbleAerationRatePerSecond(90));
  check('bubble law rejects negative progress gracefully', near(bubbleAerationRatePerSecond(-5), rateStart));

  console.log('--- 2. Growth-cycle state machine: Food Production Gate ---');
  const vat = new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage() });
  check('fresh vat starts idle with a full 50 L nutrient buffer',
    vat.getPhase() === 'idle' && near(vat.getWaterBufferL(), VAT_WATER_BUFFER_CAPACITY_L));
  check('fresh pantry crate is empty', vat.getFoodPackCount() === 0 && vat.getPantryCapacity() === COLONY_PANTRY_CAPACITY);

  // Food Production Gate (Spec 39 §4.3): 1 full 180 s cycle.
  const cycle1 = vat.update(GROWTH_CYCLE_S);
  check('180 s cycle spawns exactly 1 food pack this step', cycle1.foodPacksSpawnedThisStep === 1);
  check('foodPackCount incremented by 1 after 1 cycle', vat.getFoodPackCount() === 1 && cycle1.foodPackCount === 1);
  check('cycle consumed the specified 0.1 L of water', near(cycle1.waterConsumedThisStepL, 0.1));
  check('water buffer drained to 49.9 L', near(vat.getWaterBufferL(), 49.9));
  check('completedCycleCount == 1 and progress rolled to 0', vat.getCompletedCycleCount() === 1 && near(vat.getGrowthProgressS(), 0));
  check('phase growing with 10 kW load reported', cycle1.phase === 'growing' && cycle1.isGrowing && near(cycle1.powerDrawKw, 10.0));
  check('180 s growth accumulated and wrapped to 0 % at harvest',
    near(cycle1.growthAccumulatedThisStepS, GROWTH_CYCLE_S) && near(cycle1.growthProgressPercent, 0));
  check('secondsToNextFoodPack reset to 180 s', near(cycle1.secondsToNextFoodPack, 180));
  check('swirl-bubble rate reported while growing', cycle1.bubbleRatePerSecond > 0);

  // Multi-cycle dt rolls the state machine repeatedly.
  const cycle23 = vat.update(360);
  check('360 s update completes 2 more cycles (+2 packs)', cycle23.foodPacksSpawnedThisStep === 2 && vat.getFoodPackCount() === 3);
  check('completedCycleCount == 3', vat.getCompletedCycleCount() === 3);
  const partial = vat.update(90);
  check('90 s partial tick grows to 50 % without harvest',
    near(vat.getGrowthProgressPercent(), 50) && partial.foodPacksSpawnedThisStep === 0 && vat.getFoodPackCount() === 3);
  check('zero-dt tick is a pure telemetry peek',
    near(vat.update(0).growthProgressPercent, 50) && vat.getCompletedCycleCount() === 3);

  console.log('--- 3. Starvation, resupply recovery & blackout pause ---');
  const dry = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 0.01 },
  });
  const starveFlow = dry.update(GROWTH_CYCLE_S);
  check('dry vat enters starved phase mid-cycle', starveFlow.phase === 'starved' && starveFlow.isStarved);
  check('starved growth accrues only for the watered fraction (18 s)',
    near(starveFlow.growthAccumulatedThisStepS, 18.0, 1e-6));
  check('starved cycle harvests nothing', starveFlow.foodPacksSpawnedThisStep === 0 && dry.getFoodPackCount() === 0);
  check('buffer fully drained', near(dry.getWaterBufferL(), 0));
  const poured = dry.supplyWater(5.0);
  check('supplyWater(5) refills 5 L (capped at buffer capacity)', near(poured, 5.0) && near(dry.getWaterBufferL(), 5.0));
  const recoverFlow = dry.update(1);
  check('resupply recovers vat back to growing', recoverFlow.phase === 'growing' && recoverFlow.isGrowing);

  const growBefore = dry.getGrowthProgressS();
  const blackout = dry.update(60, { powered: false });
  check('blackout tick pauses growth, water draw & load',
    blackout.phase === 'idle'
    && blackout.waterConsumedThisStepL === 0
    && blackout.powerDrawKw === 0
    && near(dry.getGrowthProgressS(), growBefore));
  check('blackout reports infinite time-to-harvest', blackout.secondsToNextFoodPack === Number.POSITIVE_INFINITY);
  check('buffer contents survive blackout', near(dry.getWaterBufferL(), 5.0 - 4 * (0.5 / 3600) * 1, 1e-9));
  check('growth resumes after power restored', dry.update(1, { powered: true }).phase === 'growing');

  console.log('--- 4. Colony pantry crate: capacity, holds & retrieval ---');
  check('internal crate mirrors foodPackCount after harvests',
    vat.getColonyPantryCrate().getCount(SYNTHETIC_FOOD_PACK) === vat.getFoodPackCount());
  const taken = vat.takeFoodPacks(2);
  check('takeFoodPacks(2) retrieves 2 packs, 1 left', taken === 2 && vat.getFoodPackCount() === 1);
  check('takeFoodPacks over-draw returns only what exists', vat.takeFoodPacks(10) === 1 && vat.getFoodPackCount() === 0);

  const fullVat = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { foodPackCount: COLONY_PANTRY_CAPACITY },
  });
  check('full pantry state seeded into crate', fullVat.getFoodPackCount() === COLONY_PANTRY_CAPACITY);
  const holdFlow = fullVat.update(GROWTH_CYCLE_S);
  check('pantry-full vat holds harvest (phase pantry_full, 0 spawned)',
    holdFlow.phase === 'pantry_full' && holdFlow.foodPacksSpawnedThisStep === 0 && holdFlow.foodPackCount === COLONY_PANTRY_CAPACITY);
  fullVat.takeFoodPacks(4);
  const resumedVat = fullVat.update(GROWTH_CYCLE_S);
  check('after clearing pantry headroom, cycles harvest again',
    resumedVat.foodPacksSpawnedThisStep === 1 && fullVat.getFoodPackCount() === COLONY_PANTRY_CAPACITY - 3);

  // External duck-typed pantry target.
  const external = {
    capacity: 10,
    items: new Map<string, number>(),
    addItem(type: string, count: number): number {
      let total = 0;
      for (const n of this.items.values()) total += n;
      const accepted = Math.min(count, this.capacity - total);
      if (accepted > 0) this.items.set(type, (this.items.get(type) ?? 0) + accepted);
      return accepted;
    },
    getCount(type: string): number {
      return this.items.get(type) ?? 0;
    },
    takeItem(type: string, count: number): number {
      const have = this.items.get(type) ?? 0;
      const takeN = Math.min(have, count);
      this.items.set(type, have - takeN);
      return takeN;
    },
  };
  const extVat = new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage(), pantry: external });
  const extFlow = extVat.update(GROWTH_CYCLE_S);
  check('external pantry crate receives the auto-spawned pack',
    external.getCount(SYNTHETIC_FOOD_PACK) === 1 && extFlow.foodPackCount === 1);
  check('extVat takeFoodPacks reads through to external crate',
    extVat.takeFoodPacks(1) === 1 && external.getCount(SYNTHETIC_FOOD_PACK) === 0);
  for (let i = 0; i < 12; i += 1) external.addItem('ROCK_SAMPLE', 1);
  extVat.update(GROWTH_CYCLE_S);
  check('external crate full ⇒ harvest held at boundary',
    external.getCount(SYNTHETIC_FOOD_PACK) === 0
    && extVat.getPhase() === 'pantry_full'
    && external.getCount('ROCK_SAMPLE') === 10);

  console.log('--- 5. CO₂ scrubbing / O₂ venting & column scaling ---');
  const scrubVat = new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage() });
  const s1 = scrubVat.update(3600); // 1 h at 4 columns
  check('4 columns scrub 4 × 0.4 kg CO₂ per hour', near(s1.co2ScrubbedThisStepKg, 4 * CO2_SCRUBBED_KG_PER_H_PER_COLUMN));
  check('4 columns vent 4 × 0.29 kg O₂ per hour', near(s1.o2GeneratedThisStepKg, 4 * O2_GENERATED_KG_PER_H_PER_COLUMN));
  check('lifetime CO₂/O₂ telemetry accumulates', near(scrubVat.getState().co2ScrubbedKg, 1.6) && near(scrubVat.getState().o2GeneratedKg, 1.16));
  const twoCol = new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage(), initial: { activeColumnCount: 2 } });
  const s2 = twoCol.update(GROWTH_CYCLE_S);
  check('2-column vat consumes 0.05 L per cycle and draws 5 kW',
    near(s2.waterConsumedThisStepL, 0.05) && near(s2.powerDrawKw, 5.0));
  check('setActiveColumnCount clamps to 0..16',
    twoCol.setActiveColumnCount(99) === 16 && twoCol.setActiveColumnCount(-4) === 0);

  console.log('--- 6. Persistence: client envelope + server SQLite shard ---');
  const mem = new InMemoryHydroponicsStorage();
  const saver = new LifeSupportHydroponics({ storage: mem });
  saver.update(GROWTH_CYCLE_S * 2 + 45); // 2 cycles + 45 s progress, 2 packs
  saver.takeFoodPacks(1);
  saver.save();
  check('save writes HYDROPONICS_STORAGE_TAG', mem.getItem(HYDROPONICS_STORAGE_TAG) !== null);

  const loader = new LifeSupportHydroponics({ storage: mem });
  check('load() restores saved vat state', loader.load());
  check('restored completedCycleCount == 2', loader.getCompletedCycleCount() === 2);
  check('restored growthProgressS == 45', near(loader.getGrowthProgressS(), 45));
  check('restored pantry crate holds 1 food pack', loader.getFoodPackCount() === 1);
  check('malformed JSON rejected', deserializeHydroponicsState('{bad') === null);
  check('wrong version rejected',
    deserializeHydroponicsState(JSON.stringify({ version: 99, savedAt: 0, state: defaultHydroponicsState() })) === null);
  const env = JSON.parse(serializeHydroponicsState(defaultHydroponicsState())) as { version: number };
  check('envelope carries HYDROPONICS_SAVE_VERSION', env.version === HYDROPONICS_SAVE_VERSION);
  check('validateHydroponicsShape accepts defaults', validateHydroponicsShape(defaultHydroponicsState()));
  check('validateHydroponicsShape rejects negative water buffer',
    !validateHydroponicsShape({ ...defaultHydroponicsState(), waterBufferL: -1 }));
  check('validateHydroponicsShape rejects NaN progress',
    !validateHydroponicsShape({ ...defaultHydroponicsState(), growthProgressS: NaN }));
  check('detectHydroponicsStorage falls back to InMemory in Node',
    detectHydroponicsStorage() instanceof InMemoryHydroponicsStorage);
  check('anchor sits on Tier 1 floor Z = −15 m',
    HYDROPONICS_ANCHOR.z === -15.0 && Number.isFinite(HYDROPONICS_ANCHOR.x) && Number.isFinite(HYDROPONICS_ANCHOR.y));

  // Server SQLite persistence via DatabaseManager.
  const dir = await mkdtemp(join(tmpdir(), 'spec39-hydro-'));
  const dbPath = join(dir, 'test-lunarfrontier.db');
  try {
    const dbm = new DatabaseManager(dbPath);
    await dbm.initialize();
    const tbl = await dbm.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'base_hydroponics'",
    );
    check('base_hydroponics table created by initialize()', tbl !== undefined);
    const repo = dbm.getHydroponicsRepository();
    const savedRow = await repo.saveState('player-1', saver.getState());
    check('SQLite saveState persists cycles & pantry', savedRow.completedCycleCount === 2 && savedRow.foodPackCount === 1);
    const loadedRow = await repo.getState('player-1');
    check('SQLite getState round-trip matches',
      loadedRow !== undefined && near(loadedRow.growthProgressS, 45) && near(loadedRow.co2ScrubbedKg, saver.getState().co2ScrubbedKg));
    const deleted = await repo.deleteState('player-1');
    check('SQLite deleteState removes row', deleted === 1 && (await repo.getState('player-1')) === undefined);
    await dbm.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log('--- 7. WorldScene hydroponic vats under NullEngine ---');
  const world = new WorldScene({
    seed: 'spec39-phase3',
    terrainSize: 256,
    terrainResolution: 33,
  });
  const engine = new NullEngine({
    renderWidth: 320,
    renderHeight: 240,
    textureSize: 256,
    deterministicLockstep: false,
    lockstepMaxSteps: 4,
  });
  world.init(engine);
  check('getHydroponics() null before build', world.getHydroponics() === null);

  const vats = world.buildHydroponicVats();
  check('buildHydroponicVats creates state machine + ≥ 28 meshes',
    world.getHydroponics() !== null && vats.meshes.length >= 28);
  check('vat row seated on canonical Tier 1 anchor (z = −15 m)',
    vats.worldPosition.z === HYDROPONICS_ANCHOR.z && vats.worldPosition.x === HYDROPONICS_ANCHOR.x);

  const glassMat = vats.materials.find((m) => m.name === 'hydroponics-glass-mat');
  check('transparent glass column shader present (alpha < 0.5)',
    glassMat !== undefined && glassMat.alpha < 0.5);
  check('4 glass culture columns built',
    vats.meshes.filter((m) => m.name.includes('vat-glass-')).length === 4);
  check('4 emerald algae culture cores built',
    vats.meshes.filter((m) => m.name.includes('vat-algae-')).length === 4);
  check('colony pantry crate mesh present', vats.pantryCrate.name === 'hydroponics-colony-pantry-crate');

  const magentaLights = vats.lights.filter((l) => vats.lights.length > 0 && l.name.includes('magenta'));
  const cyanLights = vats.lights.filter((l) => l.name.includes('cyan'));
  check('2 magenta + 2 cyan growth-glow point lights', magentaLights.length === 2 && cyanLights.length === 2);
  check('magenta light diffuse is magenta (R,B high, G low)',
    magentaLights.every((l) => l.diffuse.r > 0.5 && l.diffuse.b > 0.5 && l.diffuse.g < 0.4));
  check('cyan light diffuse is cyan (G,B high, R low)',
    cyanLights.every((l) => l.diffuse.g > 0.5 && l.diffuse.b > 0.5 && l.diffuse.r < 0.4));
  check('NullEngine skips GPU particle systems entirely', vats.particleSystems.length === 0);
  check('NullEngine tracks 4 bubble fallback nodes', vats.bubbleFallbacks.length === 4);

  const wFlow = world.updateHydroponics(GROWTH_CYCLE_S);
  check('WorldScene.updateHydroponics runs a full cycle & auto-spawns into pantry crate',
    wFlow !== null && wFlow.foodPacksSpawnedThisStep === 1 && world.getHydroponics()!.getFoodPackCount() === 1);
  check('glow light intensity modulated while growing',
    vats.lights.every((l) => l.intensity > 0.5));

  // Per-frame world tick advances the growth cycle (NullEngine-safe loop).
  const progressBefore = world.getHydroponics()!.getGrowthProgressS();
  world.update(1000, { x: 0, y: 0, z: 0 });
  check('world.update(dt) ticks the hydroponic growth cycle ~1 s',
    near(world.getHydroponics()!.getGrowthProgressS(), progressBefore + 1, 1e-6));

  // Explicit unpowered tick via WorldScene pauses the vats.
  const wBlackout = world.updateHydroponics(30, { powered: false });
  check('powered:false WorldScene tick idles the vats',
    wBlackout !== null && wBlackout.phase === 'idle' && wBlackout.powerDrawKw === 0);

  // Closed loop: feed the vats from the Phase 2 purifier reservoir.
  const gantry = world.buildWaterPurifier();
  gantry.purifier.addPurifiedWater(30);
  const reservoirBefore = gantry.purifier.getWaterReservoirL();
  const loopVat = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 0 },
  });
  world.buildHydroponicVats({ hydroponics: loopVat });
  const loopFlow = world.updateHydroponics(2);
  check('closed-loop auto-refill draws purified water from purifier reservoir',
    loopFlow !== null
    && loopFlow.waterRefilledThisStepL > 0
    && gantry.purifier.getWaterReservoirL() < reservoirBefore
    && near(loopVat.getWaterBufferL(), 10 - 4 * (0.5 / 3600) * 2, 1e-6));

  // Idempotency: repeat build returns the live assembly without duplicating.
  const meshCountBefore = vats.meshes.length;
  const rebuilt = world.buildHydroponicVats();
  check('buildHydroponicVats is idempotent (same root, no duplicate meshes)',
    rebuilt.root === vats.root && vats.meshes.length === meshCountBefore);

  world.dispose();
  check('hydroponics state machine disposed with WorldScene', world.getHydroponics() === null);
  check('hydroponic vat assembly disposed with WorldScene', world.getHydroponicVats() === null);
  engine.dispose();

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

/**
 * Spec 39 Phase 2 probe — Water Refining & Electrolysis Engine (`WaterPurifier.ts`).
 *
 * Headless NullEngine verification exercising {@link WaterPurifier} and its
 * `WorldScene`, `OpenBuggy`, `EvaSuitAvatar` & `DatabaseManager` integration:
 *  1. Pure conversion laws: permafrost ice (1.0 kg → 0.75 L), stolen X-Corp
 *     Cryo-Water Cells (10.0 kg → 9.8 L; 0.98 L/kg), electrolysis stoichiometry
 *     (1.0 L → 0.88 kg LOX + 0.12 kg H₂).
 *  2. Intake hopper management, distillation coils, and the 0…1,000 L output
 *     water reservoir ceiling clamp.
 *  3. Train-heist stolen water canister unloading directly into the water
 *     purification hopper (`unloadStolenWaterCanisters`, `unloadBuggyWaterCanisters`
 *     with a real `OpenBuggy` under `NullEngine`, and `unloadHeistPayloadWaterCanisters`).
 *  4. Electrolysis splitter, LOX cylinder bottling (8.0 kg/cylinder), and
 *     power-grid blackout pause integration.
 *  5. Suit PLSS refill interaction trigger: standing near the water/oxygen
 *     gantry refills suit oxygen reserves (`EvaSuitAvatar` & `LunarEvaSuit`)
 *     instantly (both 100 base and 200 upgraded capacity).
 *  6. Client persistence (versioned save envelope + storage) and server SQLite
 *     persistence (`base_water_purifier` shard via `DatabaseManager`).
 *  7. `WorldScene.buildWaterPurifier` / `updateWaterPurifier` under `NullEngine`.
 *
 * Run: `npx tsx scripts/probe-spec39-phase2.ts`  (exit code 0 == all green)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CRYO_CELL_TO_WATER_L_PER_KG,
  CRYO_WATER_CELL_MASS_KG,
  CRYO_WATER_CELL_YIELD_L,
  DISTILLATION_COIL_POWER_KW,
  ELECTROLYSIS_H2_KG_PER_L,
  ELECTROLYSIS_LOX_KG_PER_L,
  ELECTROLYSIS_SPLITTER_POWER_KW,
  ICE_TO_WATER_L_PER_KG,
  InMemoryWaterPurifierStorage,
  LOX_CYLINDER_CAPACITY_KG,
  PLSS_REFILL_RADIUS_M,
  WATER_HOPPER_CAPACITY_KG,
  WATER_PURIFIER_GANTRY_ANCHOR,
  WATER_PURIFIER_SAVE_VERSION,
  WATER_PURIFIER_STORAGE_TAG,
  WATER_RESERVOIR_CAPACITY_L,
  WaterPurifier,
  computeElectrolysisYield,
  cryoCellMassToWaterLiters,
  cryoWaterCellsToWaterLiters,
  defaultWaterPurifierState,
  deserializeWaterPurifierState,
  detectWaterPurifierStorage,
  distanceToWaterGantryM,
  isWithinPlssRefillGantry,
  permafrostIceToWaterLiters,
  serializeWaterPurifierState,
  validateWaterPurifierShape,
} from '../src/base/WaterPurifier.ts';
import { EvaSuitAvatar } from '../src/entities/AstronautSuit.ts';
import { OpenBuggy } from '../src/entities/OpenBuggy.ts';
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
  console.log('--- 1. Pure conversion & stoichiometric laws (Spec 39 §2.2) ---');
  check('ICE_TO_WATER_L_PER_KG == 0.75', ICE_TO_WATER_L_PER_KG === 0.75);
  check('CRYO_WATER_CELL_MASS_KG == 10.0', CRYO_WATER_CELL_MASS_KG === 10.0);
  check('CRYO_WATER_CELL_YIELD_L == 9.8', CRYO_WATER_CELL_YIELD_L === 9.8);
  check('CRYO_CELL_TO_WATER_L_PER_KG == 0.98', near(CRYO_CELL_TO_WATER_L_PER_KG, 0.98));
  check('WATER_RESERVOIR_CAPACITY_L == 1000', WATER_RESERVOIR_CAPACITY_L === 1000.0);
  check('ELECTROLYSIS_LOX_KG_PER_L == 0.88', ELECTROLYSIS_LOX_KG_PER_L === 0.88);
  check('ELECTROLYSIS_H2_KG_PER_L == 0.12', ELECTROLYSIS_H2_KG_PER_L === 0.12);
  check(
    'Electrolysis mass conservation 0.88 + 0.12 == 1.00 kg/L',
    near(ELECTROLYSIS_LOX_KG_PER_L + ELECTROLYSIS_H2_KG_PER_L, 1.0),
  );

  check('1.0 kg permafrost ice → 0.75 L water', near(permafrostIceToWaterLiters(1.0), 0.75));
  check('100 kg permafrost ice → 75 L water', near(permafrostIceToWaterLiters(100), 75.0));
  check('negative/NaN ice → 0 L', permafrostIceToWaterLiters(-5) === 0 && permafrostIceToWaterLiters(NaN) === 0);
  check('10.0 kg cryo-cell mass → 9.8 L water', near(cryoCellMassToWaterLiters(10.0), 9.8));
  check('3 stolen cryo-water canisters → 29.4 L water', near(cryoWaterCellsToWaterLiters(3), 29.4));

  const split10 = computeElectrolysisYield(10.0);
  check('10 L electrolysis → 8.8 kg LOX', near(split10.loxProducedKg, 8.8));
  check('10 L electrolysis → 1.2 kg H2', near(split10.hydrogenProducedKg, 1.2));
  check('0/negative electrolysis → 0 yield', computeElectrolysisYield(-1).loxProducedKg === 0);

  console.log('--- 2. Hopper intake, distillation coils & 0…1,000 L reservoir ---');
  const purifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { electrolysisEnabled: false },
  });
  check('initial reservoir is 0 L', purifier.getWaterReservoirL() === 0);
  check('reservoir capacity is 1,000 L', purifier.getWaterReservoirCapacityL() === 1000);
  const loadedIce = purifier.loadPermafrostIce(200); // 200 kg → 150 L
  check('loadPermafrostIce accepts 200 kg', loadedIce === 200 && purifier.getHopperIceKg() === 200);
  check('hopper potential water == 150 L', near(purifier.getHopperPotentialWaterL(), 150));

  // Step distillation for 50 s at 2.0 kg/s = 100 kg ice melted → 75 L water.
  const flow1 = purifier.update(50, { powered: true });
  check('50 s distillation melts 100 kg ice → 75 L water', near(flow1.waterDistilledThisStepL, 75));
  check('100 kg ice remains in hopper', near(purifier.getHopperIceKg(), 100));
  check('reservoir now holds 75 L (7.5 %)', near(purifier.getWaterReservoirL(), 75) && near(flow1.reservoirFillPercent, 7.5));
  check('distilling flag & coil power draw active', flow1.isDistilling && near(flow1.powerDrawKw, DISTILLATION_COIL_POWER_KW));

  // Unpowered (blackout) tick does not melt feedstock.
  const flowBlackout = purifier.update(50, { powered: false });
  check('unpowered tick pauses distillation', flowBlackout.waterDistilledThisStepL === 0 && !flowBlackout.isDistilling);
  check('hopper & reservoir unchanged during blackout', near(purifier.getHopperIceKg(), 100) && near(purifier.getWaterReservoirL(), 75));

  // Distill remaining 100 kg ice via batch call → +75 L (total 150 L).
  const batchL = purifier.distillBatch();
  check('distillBatch refines remaining 100 kg → 75 L', near(batchL, 75));
  check('hopper ice now 0 kg, reservoir 150 L', near(purifier.getHopperIceKg(), 0) && near(purifier.getWaterReservoirL(), 150));

  // Reservoir ceiling clamp at 1,000 L: load 1,500 kg ice (1,125 L potential), distill all.
  purifier.loadPermafrostIce(1500);
  const toCapL = purifier.distillBatch();
  check('distillBatch stops strictly at 1,000 L reservoir cap (+850 L)', near(toCapL, 850));
  check('reservoir clamped at 1,000 L', near(purifier.getWaterReservoirL(), 1000));
  check(
    'unmelted surplus ice preserved in hopper (~366.67 kg)',
    near(purifier.getHopperIceKg(), 1500 - 850 / 0.75, 1e-6),
  );
  // Draw water for hydroponics / export.
  const drawn = purifier.drawPurifiedWater(250);
  check('drawPurifiedWater draws 250 L → 750 L left', near(drawn, 250) && near(purifier.getWaterReservoirL(), 750));

  console.log('--- 3. Train-heist stolen water canister unloading into hopper ---');
  const heistPurifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { electrolysisEnabled: false },
  });
  const directUnload = heistPurifier.unloadStolenWaterCanisters(4);
  check('unloadStolenWaterCanisters(4) unloads 4 canisters', directUnload.canistersUnloaded === 4);
  check('4 canisters add 40.0 kg cryo-water to hopper', near(directUnload.massAddedKg, 40.0));
  check('4 canisters queue 39.2 L expected water yield', near(directUnload.expectedWaterYieldL, 39.2));
  check('state records unloadedCanisterCount == 4', heistPurifier.getState().unloadedCanisterCount === 4);

  const refinedFromCanisters = heistPurifier.distillBatch();
  check('distilling 4 stolen canisters yields exactly 39.2 L purified water', near(refinedFromCanisters, 39.2));
  check('hopper cryo-water emptied after distillation', near(heistPurifier.getHopperCryoWaterKg(), 0));

  // Unload directly from an OpenBuggy flatbed cargo hopper under NullEngine.
  const buggy = new OpenBuggy().init();
  buggy.addHopperCargo('WATER_CRYO_CELL');
  buggy.addHopperCargo('LOX_CYLINDER');
  buggy.addHopperCargo('WATER_CRYO_CELL');
  buggy.addHopperCargo('HE3_FLASK');
  buggy.addHopperCargo('WATER_CRYO_CELL');
  check('buggy starts with 5 heist canisters (3 water, 1 LOX, 1 He-3)', buggy.getHopperCargoItems().length === 5);

  const buggyUnload = heistPurifier.unloadBuggyWaterCanisters(buggy);
  check('unloadBuggyWaterCanisters extracts 3 WATER_CRYO_CELL canisters', buggyUnload.canistersUnloaded === 3);
  check('unloadBuggyWaterCanisters adds 30.0 kg (29.4 L yield) to hopper', near(buggyUnload.massAddedKg, 30.0) && near(buggyUnload.expectedWaterYieldL, 29.4));
  check('non-water canisters (LOX + He-3) retained on buggy flatbed', buggyUnload.retainedNonWaterCanisters === 2 && buggy.getHopperCargoItems().length === 2);
  check(
    'remaining buggy items are strictly LOX_CYLINDER and HE3_FLASK',
    buggy.getHopperCargoItems().every((item) => item.type !== 'WATER_CRYO_CELL'),
  );
  buggy.dispose();

  // Unload from a heist loot payload structure.
  const payload = { waterCryoCells: 2, loxCylinders: 1, he3Flasks: 3 };
  const payloadUnload = heistPurifier.unloadHeistPayloadWaterCanisters(payload);
  check('unloadHeistPayloadWaterCanisters unloads 2 canisters', payloadUnload.canistersUnloaded === 2);
  check('payload waterCryoCells decremented to 0 in-place', payload.waterCryoCells === 0);
  check('hopper now holds 50 kg cryo-water (3 + 2 canisters)', near(heistPurifier.getHopperCryoWaterKg(), 50.0));

  console.log('--- 4. Closed-loop electrolysis splitter & LOX bottling ---');
  const electroPurifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    autoBottleLoxCylinders: true,
    initial: { waterReservoirL: 100.0, electrolysisEnabled: true },
  });
  // Explicitly split 10.0 L water → 8.8 kg LOX (1 × 8.0 kg LOX_CYLINDER bottled + 0.8 kg reserve) + 1.2 kg H2.
  const yield10 = electroPurifier.electrolyzeWater(10.0);
  check('electrolyzeWater(10) consumes 10 L from reservoir (90 L left)', near(yield10.waterConsumedL, 10) && near(electroPurifier.getWaterReservoirL(), 90));
  check('auto-bottles 1 × 8.0 kg LOX_CYLINDER with 0.8 kg LOX remaining', electroPurifier.getLoxCylindersBottled() === 1 && near(electroPurifier.getLoxReserveKg(), 0.8));
  check('accumulates 1.2 kg H2 fuel reserve', near(electroPurifier.getHydrogenReserveKg(), 1.2));
  const takenCyl = electroPurifier.takeBottledLoxCylinders(1);
  check('takeBottledLoxCylinders(1) retrieves 1 export cylinder', takenCyl === 1 && electroPurifier.getLoxCylindersBottled() === 0);

  // Continuous electrolysis during update(dt).
  const eFlow = electroPurifier.update(20, { powered: true }); // 20 s × 0.5 L/s = 10 L split
  check('20 s update splits 10 L water continuously', near(eFlow.waterElectrolyzedThisStepL, 10.0));
  check('electrolysis flag & splitter power draw reported', eFlow.isElectrolyzing && near(eFlow.powerDrawKw, ELECTROLYSIS_SPLITTER_POWER_KW));

  console.log('--- 5. Suit PLSS oxygen refill interaction trigger ---');
  const gantryPos = { x: WATER_PURIFIER_GANTRY_ANCHOR.x, y: WATER_PURIFIER_GANTRY_ANCHOR.y, z: 0 };
  check(
    'isWithinPlssRefillGantry true at 3 m from gantry',
    isWithinPlssRefillGantry({ x: gantryPos.x + 3, y: gantryPos.y }),
  );
  check(
    'isWithinPlssRefillGantry false at 15 m from gantry',
    !isWithinPlssRefillGantry({ x: gantryPos.x + 15, y: gantryPos.y }),
  );
  check('distanceToWaterGantryM NaN-safe', !Number.isFinite(distanceToWaterGantryM({ x: NaN, y: 0 })));

  // Real EvaSuitAvatar under NullEngine.
  const avatar = new EvaSuitAvatar({
    initial: { x: gantryPos.x + 25, y: gantryPos.y, z: 0, oxygen: 22.5, isGrounded: true },
  }).init();
  check('avatar starts at 22.5 O2 outside gantry radius', near(avatar.getOxygen(), 22.5));

  const outOfRange = electroPurifier.tryPlssRefillProximity(avatar);
  check('tryPlssRefillProximity rejects suit 25 m away', !outOfRange.inRange && !outOfRange.refilled && near(avatar.getOxygen(), 22.5));

  // Walk suit inside the 6 m water/oxygen gantry envelope.
  avatar.setState({ x: gantryPos.x + 2.0, y: gantryPos.y - 1.5 });
  const inRangeRefill = electroPurifier.tryPlssRefillProximity(avatar);
  check('standing near gantry triggers instant PLSS refill', inRangeRefill.inRange && inRangeRefill.refilled);
  check('suit oxygen restored to 100 % instantly', near(avatar.getOxygen(), 100.0) && near(inRangeRefill.oxygenAdded, 77.5));
  check('plssRefillCount incremented', electroPurifier.getState().plssRefillCount === 1);

  // Upgraded Prospector Suit (200 O2 capacity) also refills to 200 instantly via update({ suit }).
  avatar.upgradeProspectorSuit();
  avatar.setState({ oxygen: 45.0 });
  check('upgraded suit capacity is 200, depleted to 45', avatar.getOxygenCapacity() === 200 && near(avatar.getOxygen(), 45));
  electroPurifier.update(1, { powered: true, suit: avatar });
  check('update() proximity trigger refills upgraded suit to 200 O2 instantly', near(avatar.getOxygen(), 200));
  avatar.dispose();

  console.log('--- 6. Persistence: client envelope + server SQLite shard ---');
  const mem = new InMemoryWaterPurifierStorage();
  const pSave = new WaterPurifier({ storage: mem });
  pSave.loadPermafrostIce(120);
  pSave.unloadStolenWaterCanisters(3);
  pSave.addPurifiedWater(420);
  pSave.electrolyzeWater(20);
  pSave.bottleAvailableLoxCylinders();
  pSave.save();
  check('save writes WATER_PURIFIER_STORAGE_TAG', mem.getItem(WATER_PURIFIER_STORAGE_TAG) !== null);

  const pLoad = new WaterPurifier({ storage: mem });
  check('load() restores saved purifier state', pLoad.load());
  check('restored hopperIceKg == 120', near(pLoad.getHopperIceKg(), 120));
  check('restored hopperCryoWaterKg == 30', near(pLoad.getHopperCryoWaterKg(), 30));
  check('restored waterReservoirL == 400', near(pLoad.getWaterReservoirL(), 400));
  check('restored loxCylindersBottled == 2', pLoad.getLoxCylindersBottled() === 2);
  check('malformed JSON returns null', deserializeWaterPurifierState('{bad') === null);
  check(
    'wrong version rejected',
    deserializeWaterPurifierState(JSON.stringify({ version: 99, savedAt: 0, state: defaultWaterPurifierState() })) === null,
  );
  const env = JSON.parse(serializeWaterPurifierState(defaultWaterPurifierState())) as { version: number };
  check('envelope carries WATER_PURIFIER_SAVE_VERSION', env.version === WATER_PURIFIER_SAVE_VERSION);
  check('validateWaterPurifierShape accepts defaults', validateWaterPurifierShape(defaultWaterPurifierState()));
  check(
    'validateWaterPurifierShape rejects negative reservoir',
    !validateWaterPurifierShape({ ...defaultWaterPurifierState(), waterReservoirL: -1 }),
  );
  check(
    'detectWaterPurifierStorage falls back to InMemory in Node',
    detectWaterPurifierStorage() instanceof InMemoryWaterPurifierStorage,
  );
  check('LOX_CYLINDER_CAPACITY_KG == 8.0 & PLSS_REFILL_RADIUS_M == 6.0', LOX_CYLINDER_CAPACITY_KG === 8.0 && PLSS_REFILL_RADIUS_M === 6.0);
  check('WATER_HOPPER_CAPACITY_KG == 2000', WATER_HOPPER_CAPACITY_KG === 2000);

  // Server SQLite persistence via DatabaseManager.
  const dir = await mkdtemp(join(tmpdir(), 'spec39-wp-'));
  const dbPath = join(dir, 'test-lunarfrontier.db');
  try {
    const dbm = new DatabaseManager(dbPath);
    await dbm.initialize();
    const tbl = await dbm.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'base_water_purifier'",
    );
    check('base_water_purifier table created by initialize()', tbl !== undefined);
    const repo = dbm.getWaterPurifierRepository();
    const savedRow = await repo.saveState('player-1', pLoad.getState());
    check('SQLite saveState persists reservoir & canisters', near(savedRow.waterReservoirL, 400) && savedRow.unloadedCanisterCount === 3);
    const loadedRow = await repo.getState('player-1');
    check('SQLite getState round-trip matches', loadedRow !== undefined && near(loadedRow.hopperCryoWaterKg, 30) && loadedRow.loxCylindersBottled === 2);
    const deleted = await repo.deleteState('player-1');
    check('SQLite deleteState removes row', deleted === 1 && (await repo.getState('player-1')) === undefined);
    await dbm.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log('--- 7. WorldScene water purifier gantry under NullEngine ---');
  const world = new WorldScene({
    seed: 'spec39-phase2',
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
  check('getWaterPurifier() null before build', world.getWaterPurifier() === null);
  const gantry = world.buildWaterPurifier();
  check('buildWaterPurifier creates purifier + ≥ 7 gantry meshes', world.getWaterPurifier() !== null && gantry.meshes.length >= 7);
  const groundAtGantry = world.getGroundHeightAt(WATER_PURIFIER_GANTRY_ANCHOR.x, WATER_PURIFIER_GANTRY_ANCHOR.y);
  check('gantry seated on sampled terrain (never buried)', near(gantry.worldPosition.z, groundAtGantry, 1e-9));

  gantry.purifier.unloadStolenWaterCanisters(2); // 20 kg → 19.6 L
  const wSuit = new EvaSuitAvatar({
    initial: {
      x: gantry.worldPosition.x + 1.5,
      y: gantry.worldPosition.y,
      z: gantry.worldPosition.z,
      oxygen: 15,
      isGrounded: true,
    },
  }).init(world.getScene());
  const wFlow = world.updateWaterPurifier(10, wSuit);
  check('WorldScene.updateWaterPurifier distills water & refills nearby suit O2 to 100', wFlow !== null && wFlow.waterReservoirL > 0 && near(wSuit.getOxygen(), 100));
  wSuit.dispose();
  world.dispose();
  check('water purifier disposed with WorldScene', world.getWaterPurifier() === null);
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

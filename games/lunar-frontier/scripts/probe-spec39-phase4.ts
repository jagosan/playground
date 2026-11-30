/**
 * Spec 39 Phase 4 probe — Buggy Freight Integration & Commodity Trading
 * (`OpenBuggy.ts`, `MarketEngine.ts`).
 *
 * Headless NullEngine verification exercising:
 *  1. Base storage silo adapters: `freightSiloFromPantryCrate` (Phase 3
 *     `SYNTHETIC_FOOD_PACK` → `FOOD_RATION`) and `freightSiloFromWaterPurifier`
 *     (Phase 2 reservoir 10 L/canister → `WATER_CANISTER`, bottled LOX →
 *     `OXYGEN_CYLINDER`).
 *  2. Loading-dock interaction prompt `[F] Transfer Surplus Commodities to
 *     Buggy Bed` and dock-radius / bed-full / empty-silo gating.
 *  3. `BuggyFreightBed` auto-packing: round-robin crate packing, Tier-1 (6) vs
 *     Tier-2 Extended Freight Flatbed (10) capacity, physics cargo loader
 *     mass integration (`M_total = M_chassis + Σ M_freight`), sceneless
 *     booking + `rebuildMeshes()` under `NullEngine`, and clean teardown.
 *  4. `ColonyCommodityMarket` supply/demand pricing: base prices (450 cr
 *     water, 350 cr food, 400 cr O₂), outpost demand multipliers at
 *     `FRONTIER_TRADING_POST` and `MARE_MASS_ACCELERATOR`, local saturation
 *     absorption pushing prices down along the curve, and floor/ceiling bands.
 *  5. Grand macro-loop closure: Phase 2 purifier + Phase 3 hydroponics produce
 *     surplus → `[F]` packs the buggy flatbed → buggy hauls to the trading
 *     post and mass accelerator → revenue settles!
 *
 * Run: `npx tsx scripts/probe-spec39-phase4.ts`  (exit code 0 == all green)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  InMemoryHydroponicsStorage,
  LifeSupportHydroponics,
  GROWTH_CYCLE_S,
} from '../src/base/LifeSupportHydroponics.ts';
import {
  InMemoryWaterPurifierStorage,
  WaterPurifier,
} from '../src/base/WaterPurifier.ts';
import {
  COLONY_BASE_PRICES,
  COLONY_COMMODITIES,
  COLONY_LOCATION_DEMAND,
  COLONY_MARKET_LOCATIONS,
  ColonyCommodityMarket,
} from '../src/economy/MarketEngine.ts';
import {
  BUGGY_FREIGHT_CAPACITY,
  BUGGY_FREIGHT_EXTENDED_CAPACITY,
  BuggyFreightBed,
  COLONY_FREIGHT_SPEC,
  COLONY_FREIGHT_TYPES,
  FREIGHT_DOCK_RADIUS_M,
  FREIGHT_TRANSFER_PROMPT,
  HOPPER_EXTENDED_CAPACITY,
  OpenBuggy,
  WATER_CANISTER_VOLUME_L,
  buggyFreightCapacityFor,
  freightSiloFromPantryCrate,
  freightSiloFromWaterPurifier,
  type ColonyStorageSiloLike,
} from '../src/entities/OpenBuggy.ts';
import { BUGGY_CHASSIS_MASS, BUGGY_MAX_CARGO } from '../src/physics/TraversalPhysics.ts';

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
  return Math.abs(a - b) <= eps;
}

async function main(): Promise<void> {
  console.log('=== Spec 39 Phase 4: Buggy Freight & Commodity Trading Probe ===\n');

  // -------------------------------------------------------------------------
  // 1. Constants, prompt contract & silo adapters
  // -------------------------------------------------------------------------
  console.log('-- 1. Prompt contract & base storage silo adapters --');
  check(
    'verbatim [F] interaction prompt matches spec',
    FREIGHT_TRANSFER_PROMPT === '[F] Transfer Surplus Commodities to Buggy Bed',
  );
  check(
    'canonical freight types order food -> water -> oxygen',
    COLONY_FREIGHT_TYPES[0] === 'FOOD_RATION' &&
      COLONY_FREIGHT_TYPES[1] === 'WATER_CANISTER' &&
      COLONY_FREIGHT_TYPES[2] === 'OXYGEN_CYLINDER',
  );
  check(
    'Spec 39 base prices: water 450 cr, food 350 cr, O2 400 cr',
    COLONY_BASE_PRICES.WATER_CANISTER === 450 &&
      COLONY_BASE_PRICES.FOOD_RATION === 350 &&
      COLONY_BASE_PRICES.OXYGEN_CYLINDER === 400,
  );
  check(
    'buggyFreightCapacityFor scales 6 -> 10 with Tier-2 Extended Flatbed',
    buggyFreightCapacityFor(6) === BUGGY_FREIGHT_CAPACITY &&
      buggyFreightCapacityFor(HOPPER_EXTENDED_CAPACITY) === BUGGY_FREIGHT_EXTENDED_CAPACITY,
  );

  const purifier = new WaterPurifier({ storage: new InMemoryWaterPurifierStorage() });
  purifier.addPurifiedWater(35); // 3 full 10 L flasks + 5 L remainder
  purifier.electrolyzeWater(25); // yields 22 kg LOX -> bottles 2 x 8 kg cylinders (6 kg left)
  const bottled = purifier.bottleAvailableLoxCylinders();
  check('purifier bottles 2 LOX cylinders from 22 kg LOX reserve', bottled === 2);

  const hydro = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 20 },
  });
  hydro.update(GROWTH_CYCLE_S * 3, { powered: true });
  check('hydroponics spawns 3 food packs into colony pantry crate', hydro.getFoodPackCount() === 3);

  const waterSilo = freightSiloFromWaterPurifier(purifier);
  const foodSilo = freightSiloFromPantryCrate(hydro.getColonyPantryCrate());
  // Remember purifier after electrolysis: 35 - 25 = 10 L -> 1 canister; let's top up to 25 L (2 canisters).
  purifier.addPurifiedWater(15);
  check(
    'water silo reports 2 whole 10 L water canisters (ignores 5 L partial)',
    waterSilo.getCommodityCount('WATER_CANISTER') === 2 &&
      WATER_CANISTER_VOLUME_L === 10,
  );
  check(
    'water silo reports 2 bottled oxygen cylinders',
    waterSilo.getCommodityCount('OXYGEN_CYLINDER') === 2,
  );
  check(
    'pantry silo reports 3 food ration packs',
    foodSilo.getCommodityCount('FOOD_RATION') === 3,
  );

  // -------------------------------------------------------------------------
  // 2. BuggyFreightBed packing, dock prompt gating & physics mass coupling
  // -------------------------------------------------------------------------
  console.log('\n-- 2. BuggyFreightBed auto-packing & physics mass coupling --');
  const buggy = new OpenBuggy();
  const dock = { x: -16, y: 12, z: 0 };

  check(
    'prompt shown when inside dock radius with silo surplus',
    buggy.getFreightPrompt({
      position: { x: -12, y: 12, z: 0 },
      dockAnchor: dock,
      silos: [foodSilo, waterSilo],
    }) === FREIGHT_TRANSFER_PROMPT,
  );
  check(
    'prompt hidden when outside dock radius',
    buggy.getFreightPrompt({
      position: { x: -16 + FREIGHT_DOCK_RADIUS_M + 1, y: 12, z: 0 },
      dockAnchor: dock,
      silos: [foodSilo, waterSilo],
    }) === null,
  );

  const xfer = buggy.transferFreightSurplus([foodSilo, waterSilo]);
  check('transferSurplus packs 6 crates onto stock 6-slot bed', xfer !== null && xfer.totalUnits === 6 && xfer.bedFull);
  check(
    'round-robin packing distributes 2 food, 2 water, 2 oxygen crates',
    xfer !== null &&
      xfer.packed.FOOD_RATION === 2 &&
      xfer.packed.WATER_CANISTER === 2 &&
      xfer.packed.OXYGEN_CYLINDER === 2,
  );
  const expectedMass =
    2 * COLONY_FREIGHT_SPEC.FOOD_RATION.unitMassKg +
    2 * COLONY_FREIGHT_SPEC.WATER_CANISTER.unitMassKg +
    2 * COLONY_FREIGHT_SPEC.OXYGEN_CYLINDER.unitMassKg;
  check(
    'physics cargo loader reflects packed crate mass (40 kg -> gross chassis + 40)',
    near(buggy.getFreightMassKg(), expectedMass) &&
      near(buggy.getCargoMass(), expectedMass) &&
      near(buggy.physics.totalMass, BUGGY_CHASSIS_MASS + expectedMass),
  );
  check(
    'silos drained by exact packed counts (1 food left, 5 L water left, 0 O2 left)',
    foodSilo.getCommodityCount('FOOD_RATION') === 1 &&
      near(purifier.getWaterReservoirL(), 5) &&
      purifier.getLoxCylindersBottled() === 0,
  );
  check(
    'prompt hidden when freight bed is full',
    buggy.getFreightPrompt({ position: dock, dockAnchor: dock, silos: [foodSilo, waterSilo] }) === null,
  );

  // Sceneless -> NullEngine mesh catch-up & disposal
  const engine = new NullEngine();
  const scene = new Scene(engine);
  buggy.init(scene);
  const freightMeshes = scene.meshes.filter((m) => m.name.includes('-freight-'));
  check('init(scene) builds 6 procedural freight crate meshes under NullEngine', freightMeshes.length === 6);

  // Tier-2 Extended Freight Flatbed raises rack capacity to 10
  const bed = buggy.getFreightBed()!;
  bed.setCapacity(BUGGY_FREIGHT_EXTENDED_CAPACITY);
  const topUp = buggy.transferFreightSurplus([foodSilo]);
  check(
    'Tier-2 capacity (10) accepts remaining 1 food ration crate (7 slots used)',
    topUp !== null && topUp.totalUnits === 1 && topUp.slotsUsed === 7 && !topUp.bedFull,
  );

  // Physics BUGGY_MAX_CARGO ceiling stops packing
  buggy.setCargoMass(BUGGY_MAX_CARGO - 1); // only 1 kg headroom left (< 2 kg food pack)
  purifier.addPurifiedWater(20);
  const capped = buggy.transferFreightSurplus([waterSilo]);
  check(
    'BUGGY_MAX_CARGO ceiling halts transfer with cargoLimitReached=true',
    capped !== null && capped.totalUnits === 0 && capped.cargoLimitReached,
  );

  // Unload restores physics mass and returns settlement manifest
  purifier.drawPurifiedWater(20); // drain the 20 L added for the cargo-ceiling check
  buggy.setCargoMass(buggy.getFreightMassKg());
  const manifest = buggy.unloadFreight();
  check(
    'unloadFreight returns packed manifest (3 food, 2 water, 2 O2) and zeroes bed mass',
    manifest.FOOD_RATION === 3 &&
      manifest.WATER_CANISTER === 2 &&
      manifest.OXYGEN_CYLINDER === 2 &&
      buggy.getFreightMassKg() === 0 &&
      near(buggy.getCargoMass(), 0),
  );
  check(
    'prompt hidden when all silos are empty',
    buggy.getFreightPrompt({ position: dock, dockAnchor: dock, silos: [foodSilo, waterSilo] }) === null,
  );

  // Misbehaving silo resilience
  const brokenSilo: ColonyStorageSiloLike = {
    getCommodityCount: () => {
      throw new Error('sensor fault');
    },
    takeCommodities: () => {
      throw new Error('actuator fault');
    },
  };
  const safeRes = buggy.transferFreightSurplus(brokenSilo);
  check('transferSurplus tolerates throwing silo without propagating', safeRes !== null && safeRes.totalUnits === 0);

  buggy.dispose();
  scene.dispose();
  engine.dispose();

  // -------------------------------------------------------------------------
  // 3. ColonyCommodityMarket supply/demand & outpost arbitrage
  // -------------------------------------------------------------------------
  console.log('\n-- 3. ColonyCommodityMarket pricing, demand & saturation --');
  const market = new ColonyCommodityMarket({ now: () => 1_700_000_000_000 });

  check(
    'catalog exposes 3 commodities and 2 outposts',
    COLONY_COMMODITIES.length === 3 && COLONY_MARKET_LOCATIONS.length === 2,
  );
  check(
    'alias normalization resolves food/water/O2 and outpost shorthands',
    ColonyCommodityMarket.normalizeCommodity('synthetic_food_pack') === 'FOOD_RATION' &&
      ColonyCommodityMarket.normalizeCommodity('water_flask') === 'WATER_CANISTER' &&
      ColonyCommodityMarket.normalizeCommodity('lox_cylinder') === 'OXYGEN_CYLINDER' &&
      ColonyCommodityMarket.normalizeLocation('trading_post') === 'FRONTIER_TRADING_POST' &&
      ColonyCommodityMarket.normalizeLocation('mass_accelerator') === 'MARE_MASS_ACCELERATOR',
  );

  // Demand spread: Trading Post favors food (1.1x vs 0.85x); Mass Accelerator favors water (1.15x) & O2 (1.2x)
  const tpFood = market.priceFor('FRONTIER_TRADING_POST', 'FOOD_RATION');
  const maFood = market.priceFor('MARE_MASS_ACCELERATOR', 'FOOD_RATION');
  const tpWater = market.priceFor('FRONTIER_TRADING_POST', 'WATER_CANISTER');
  const maWater = market.priceFor('MARE_MASS_ACCELERATOR', 'WATER_CANISTER');
  const tpO2 = market.priceFor('FRONTIER_TRADING_POST', 'OXYGEN_CYLINDER');
  const maO2 = market.priceFor('MARE_MASS_ACCELERATOR', 'OXYGEN_CYLINDER');

  check(
    'Frontier Trading Post bids higher for FOOD_RATION than Mare Mass Accelerator',
    tpFood > maFood &&
      COLONY_LOCATION_DEMAND.FRONTIER_TRADING_POST.FOOD_RATION >
        COLONY_LOCATION_DEMAND.MARE_MASS_ACCELERATOR.FOOD_RATION,
  );
  check(
    'Mare Mass Accelerator bids higher for WATER_CANISTER and OXYGEN_CYLINDER than Trading Post',
    maWater > tpWater && maO2 > tpO2,
  );

  // Selling freight depresses local price at the target outpost while leaving the other outpost untouched
  const sale = market.sellFreight('MARE_MASS_ACCELERATOR', manifest);
  check(
    'sellFreight settles 3 lines (3 food, 2 water, 2 O2) for > 2,700 credits',
    sale.lines.length === 3 && sale.totalCredits > 2700,
  );
  const maWaterAfter = market.priceFor('MARE_MASS_ACCELERATOR', 'WATER_CANISTER');
  const tpWaterAfter = market.priceFor('FRONTIER_TRADING_POST', 'WATER_CANISTER');
  check(
    'local supply absorption depresses Mare Mass Accelerator water price while Trading Post price stays unchanged',
    maWaterAfter < maWater && near(tpWaterAfter, tpWater, 1e-9),
  );

  // Flooding an outpost clamps at the 50% demand-adjusted floor
  market.depositLocalSupply('FRONTIER_TRADING_POST', 'WATER_CANISTER', 10_000);
  const floorExpected =
    COLONY_BASE_PRICES.WATER_CANISTER *
    COLONY_LOCATION_DEMAND.FRONTIER_TRADING_POST.WATER_CANISTER *
    0.5;
  check(
    'heavy supply flood clamps price at 50% demand-adjusted floor',
    near(market.priceFor('FRONTIER_TRADING_POST', 'WATER_CANISTER'), floorExpected, 1e-6),
  );

  const snap = market.getSnapshot();
  check(
    'getSnapshot returns prices, supplies, basePrices, demand and deterministic timestamp',
    snap.timestamp === 1_700_000_000_000 &&
      snap.basePrices.WATER_CANISTER === 450 &&
      snap.prices.MARE_MASS_ACCELERATOR !== undefined &&
      snap.supplies.MARE_MASS_ACCELERATOR.WATER_CANISTER === 122 &&
      BuggyFreightBed.nearDock({ x: 0, y: 0 }, { x: 3, y: 4 }, 5),
  );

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

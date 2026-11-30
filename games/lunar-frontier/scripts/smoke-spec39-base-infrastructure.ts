/**
 * Spec 39 Phase 6 — Headless Smoke Verification Suite & Build Gate.
 *
 * Fully automated acceptance smoke test for Spec 39: Colony Life-Support
 * Infrastructure — Tracking Solar Arrays, Closed-Loop Hydroponics & Water
 * Refining. Runs 100% headless under Babylon.js `NullEngine` (zero DOM,
 * canvas or GLB dependencies) and verifies the six specification
 * requirements and five acceptance criteria:
 *
 *   GATE 1  Sun-Tracking Vector Alignment & Cosine Solar Power (Spec 39 §2.1,
 *           §4.1) — cosine generation law P = P_peak·max(0,n·L)·η with
 *           P_peak = 45 kW, η = 0.94 (physical ceiling 42.3 kW/array),
 *           slew-rate-limited great-circle tracking convergence to ≤ 2°,
 *           full 360° azimuth sweep alignment with ≥ 98 % of effective peak,
 *           per-array scaling, and the dual-axis gimbal rig normal.
 *           NOTE (§4.1 wording): "P_gen ≥ 44.0 kW per array at normal
 *           incidence" is arithmetically unreachable with the §2.1 constants
 *           (45 × 0.94 = 42.3 kW); this suite gates on ≥ 98 % of the
 *           effective peak 42.3 kW, matching the Phase 1 probe policy.
 *   GATE 2  Battery Charge/Discharge Dynamics & Blackout (Spec 39 §2.1, §4.2)
 *           — 250 kWh modular-cell capacity, continuous SoC integration
 *           without overflow, solar-disconnect drain at exactly P_load,
 *           no negative energy, emergency blackout raise/clear, mid-drain
 *           cell expansion, and versioned persistence round-trip.
 *   GATE 3  Ice Melting Conversion Ratios & Water Reservoir (Spec 39 §2.2,
 *           §3 Phase 2) — 1.0 kg permafrost ice → 0.75 L water, 10.0 kg
 *           Cryo-Water Cell → 9.8 L, electrolysis 1.0 L → 0.88 kg LOX +
 *           0.12 kg H₂ (mass closure), 2.0 kg/s distillation coils with
 *           blackout pause, 0…1,000 L reservoir accumulation and ceiling
 *           clamp, and train-heist canister unloading.
 *   GATE 4  Hydroponic Growth Ticking & Food Pack Production (Spec 39 §2.3,
 *           §4.3) — one full 180 s growth cycle consumes exactly 0.1 L and
 *           increments foodPackCount by 1, multi-cycle rolls, partial-tick
 *           progress, starvation + resupply recovery, blackout pause,
 *           CO₂ scrub / O₂ vent stoichiometry, closed-loop purifier feed,
 *           and pantry retrieval.
 *   GATE 5  Freight Loading onto Buggy & Credit Sale at Trading Post
 *           (Spec 39 §3 Phase 4) — silo adapters from purifier + pantry,
 *           `[F]` loading-dock prompt radius gating, round-robin crate
 *           packing with physics cargo-loader mass coupling, exact silo
 *           drain, unload manifest settlement, base prices (450/350/400 cr),
 *           quote/settle accounting, local supply absorption, floor clamp,
 *           and grand macro-loop closure: farm → flatbed → credits.
 *   GATE 6  NullEngine Lifecycle & WorldScene Integration (Spec 39 §3 Phase
 *           6 requirement 6) — procedural solar gimbal, water gantry and
 *           hydroponic vat row built under NullEngine, WorldScene
 *           buildSolarFarm / updatePowerGrid sun alignment, water and
 *           growth ticks flowing through the world, and clean disposal
 *           hygiene (no dangling state after dispose).
 *   GATE 7  Acceptance & Assertion Count Gate — ≥ 60 assertions verified
 *           with zero failures.
 *
 * Runs headless under `npx tsx scripts/smoke-spec39-base-infrastructure.ts`
 * (exit 0 == all green).
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  BasePowerGrid,
  InMemoryPowerGridStorage,
  BATTERY_CELL_KWH,
  DEFAULT_ARRAY_COUNT,
  DEFAULT_BATTERY_CELLS,
  SOLAR_ARRAY_EFFICIENCY,
  SOLAR_ARRAY_PEAK_KW,
  SOLAR_TRACK_RATE_RAD_S,
  TRACKING_ALIGNMENT_TOLERANCE_DEG,
  defaultPowerGridState,
  deserializePowerGridState,
  dotVec,
  normalizeVec,
  solarGenerationKw,
  solarIncidenceAngle,
  slerpVec,
  validatePowerGridShape,
  vecLength,
} from '../src/base/BasePowerGrid.ts';
import type { Vec3 } from '../src/base/BasePowerGrid.ts';

import {
  TrackingSolarArray,
  gimbalAnglesForNormal,
} from '../src/base/TrackingSolarArray.ts';

import {
  InMemoryWaterPurifierStorage,
  WaterPurifier,
  CRYO_WATER_CELL_MASS_KG,
  CRYO_WATER_CELL_YIELD_L,
  DISTILLATION_COIL_POWER_KW,
  ICE_TO_WATER_L_PER_KG,
  WATER_RESERVOIR_CAPACITY_L,
  computeElectrolysisYield,
  cryoCellMassToWaterLiters,
  cryoWaterCellsToWaterLiters,
  permafrostIceToWaterLiters,
} from '../src/base/WaterPurifier.ts';

import {
  InMemoryHydroponicsStorage,
  LifeSupportHydroponics,
  COLONY_PANTRY_CAPACITY,
  GROWTH_CYCLE_S,
  HYDROPONIC_COLUMN_COUNT,
  HYDROPONIC_POWER_KW_PER_COLUMN,
  VAT_WATER_BUFFER_CAPACITY_L,
  hydroponicsPowerDrawKw,
  hydroponicsWaterPerCycleL,
} from '../src/base/LifeSupportHydroponics.ts';

import {
  COLONY_BASE_PRICES,
  COLONY_COMMODITIES,
  COLONY_LOCATION_DEMAND,
  COLONY_MARKET_LOCATIONS,
  ColonyCommodityMarket,
} from '../src/economy/MarketEngine.ts';

import {
  BUGGY_FREIGHT_CAPACITY,
  COLONY_FREIGHT_SPEC,
  FREIGHT_DOCK_RADIUS_M,
  FREIGHT_TRANSFER_PROMPT,
  OpenBuggy,
  WATER_CANISTER_VOLUME_L,
  freightSiloFromPantryCrate,
  freightSiloFromWaterPurifier,
} from '../src/entities/OpenBuggy.ts';

import { BUGGY_CHASSIS_MASS } from '../src/physics/TraversalPhysics.ts';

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

const DEG = Math.PI / 180;
/** Effective per-array peak P_peak·η = 42.3 kW (physical ceiling). */
const PEAK_EFFECTIVE_KW = SOLAR_ARRAY_PEAK_KW * SOLAR_ARRAY_EFFICIENCY;

/** Sun direction (world z↑, pointing base → sun) at elevation/azimuth. */
function sunAt(elevationRad: number, azimuthRad: number): Vec3 {
  return {
    x: Math.cos(elevationRad) * Math.cos(azimuthRad),
    y: Math.cos(elevationRad) * Math.sin(azimuthRad),
    z: Math.sin(elevationRad),
  };
}

async function main(): Promise<void> {
  console.log('=== Spec 39: Colony Base Infrastructure Smoke Suite ===\n');

  // -------------------------------------------------------------------------
  // GATE 1 — Sun-tracking vector alignment & cosine solar power generation
  // -------------------------------------------------------------------------
  console.log('-- GATE 1: Sun tracking alignment & cosine solar power --');

  check(
    'Spec 39 solar constants: P_peak = 45 kW, η = 0.94',
    SOLAR_ARRAY_PEAK_KW === 45.0 && SOLAR_ARRAY_EFFICIENCY === 0.94,
  );
  check(
    `effective per-array peak P_peak·η = ${PEAK_EFFECTIVE_KW.toFixed(2)} kW`,
    near(PEAK_EFFECTIVE_KW, 42.3, 1e-9),
  );
  check(
    'incidence angle is 0 at normal incidence, π/2 at grazing',
    near(solarIncidenceAngle({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: 1 }), 0) &&
      near(solarIncidenceAngle({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 }), Math.PI / 2),
  );
  check(
    'cosine law: P(normal incidence) = P_peak·η, P(60°) = half',
    near(solarGenerationKw({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: 1 }), PEAK_EFFECTIVE_KW, 1e-9) &&
      near(
        solarGenerationKw({ x: 0, y: 0, z: 1 }, normalizeVec({ x: Math.sin(60 * DEG), y: 0, z: Math.cos(60 * DEG) })),
        PEAK_EFFECTIVE_KW * 0.5,
        1e-9,
      ),
  );
  check(
    'zero yield below horizon / behind panel / non-finite inputs',
    solarGenerationKw({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }) === 0 &&
      solarGenerationKw({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }) === 0 &&
      solarGenerationKw({ x: NaN, y: 0, z: 1 }, { x: 0, y: 0, z: 1 }) === 0,
  );
  check(
    'slerpVec keeps unit length and reaches target at t = 1',
    near(vecLength(slerpVec({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 }, 0.5)), 1, 1e-9) &&
      dotVec(slerpVec({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 }, 1), { x: 1, y: 0, z: 0 }) > 0.999999,
  );

  // Convergence: zenith-start array tracking a sun at 30° elevation must
  // align within the 2° tolerance gate.
  const grid = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  const sunLow = sunAt(30 * DEG, 0);
  let ticks = 0;
  let flow = grid.update(sunLow, 1);
  while (flow.incidenceAngleRad > TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG && ticks < 600) {
    flow = grid.update(sunLow, 1);
    ticks += 1;
  }
  check(
    `zenith-start array converges ≤ ${TRACKING_ALIGNMENT_TOLERANCE_DEG.toFixed(0)}° of sun vector (took ${ticks} ticks)`,
    flow.incidenceAngleRad <= TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG,
    `incidence = ${(flow.incidenceAngleRad / DEG).toFixed(3)}°`,
  );
  check(
    `aligned array yields ≥ 98 % of effective peak (${(PEAK_EFFECTIVE_KW * 0.98).toFixed(2)} kW)`,
    flow.pGenKw >= PEAK_EFFECTIVE_KW * 0.98,
    `pGenKw = ${flow.pGenKw.toFixed(3)}`,
  );

  // Slew-rate limit: one 1-s tick from a fresh grid moves exactly the
  // ω_track/π fraction of the great-circle gap.
  const slewGrid = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  const theta0 = Math.PI / 3; // zenith → 30° elevation sun = 60° gap
  const slewFlow = slewGrid.update(sunLow, 1);
  check(
    'slew-rate-limited first tick closes exactly ω_track/π of the gap',
    near(slewFlow.incidenceAngleRad, theta0 * (1 - SOLAR_TRACK_RATE_RAD_S / Math.PI), 1e-6),
  );

  // Full 360° azimuth sweep: at every sampled sun bearing the array must
  // hold ≤ 2° alignment and deliver ≥ 98 % of the effective peak.
  let sweepAligned = 0;
  let sweepPowerOk = 0;
  const sweepSamples = 24;
  for (let i = 0; i < sweepSamples; i += 1) {
    const az = (i / sweepSamples) * Math.PI * 2;
    const sweepSun = sunAt(30 * DEG, az);
    for (let k = 0; k < 400; k += 1) flow = grid.update(sweepSun, 1);
    if (flow.incidenceAngleRad <= TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG) sweepAligned += 1;
    if (flow.pGenKw >= PEAK_EFFECTIVE_KW * 0.98) sweepPowerOk += 1;
  }
  check(
    `rotating-sun sweep: ${sweepAligned}/${sweepSamples} bearings aligned ≤ 2°`,
    sweepAligned === sweepSamples,
  );
  check(
    `rotating-sun sweep: ${sweepPowerOk}/${sweepSamples} bearings yield ≥ 98 % peak power`,
    sweepPowerOk === sweepSamples,
  );

  // Per-array scaling: a second identical array doubles generation.
  const baseGen = flow.pGenKw;
  grid.addSolarArray();
  const doubled = grid.peekFlow();
  check(
    'addSolarArray doubles bus generation (N × P_peak·max(0,n·L)·η)',
    grid.getArrays().length === DEFAULT_ARRAY_COUNT + 1 && near(doubled.pGenKw, baseGen * 2, 1e-6),
  );
  grid.removeSolarArray();
  check('removeSolarArray restores array count', grid.getArrays().length === DEFAULT_ARRAY_COUNT);

  // Dual-axis gimbal rig normal.
  const gimbal = gimbalAnglesForNormal({ x: 0, y: 0, z: 1 });
  check(
    'gimbalAnglesForNormal yields finite yaw/pitch for zenith normal',
    Number.isFinite(gimbal.yawRad) && Number.isFinite(gimbal.pitchRad),
  );

  // -------------------------------------------------------------------------
  // GATE 2 — Battery charge/discharge dynamics & blackout transition
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 2: Battery storage, blackout transition --');

  const pStore = new InMemoryPowerGridStorage();
  const fresh = new BasePowerGrid({ storage: pStore });
  check(
    `fresh vault: ${DEFAULT_BATTERY_CELLS} cells × ${BATTERY_CELL_KWH} kWh = ${DEFAULT_BATTERY_CELLS * BATTERY_CELL_KWH} kWh capacity`,
    fresh.getCapacityKwh() === DEFAULT_BATTERY_CELLS * BATTERY_CELL_KWH &&
      fresh.getState().storedEnergyKwh === 0,
  );
  check(
    'default power grid state passes shape validation',
    validatePowerGridShape(defaultPowerGridState()) && validatePowerGridShape({ bogus: 1 }) === false,
  );

  // Charge integration under normal incidence, no load: dE = P_gen·Δt/3600.
  const chargeFlow = fresh.update({ x: 0, y: 0, z: 1 }, 3600);
  check(
    'one hour at normal incidence charges exactly 42.3 kWh',
    near(chargeFlow.storedEnergyKwh, PEAK_EFFECTIVE_KW, 1e-6),
  );
  check(
    'state of charge percentage tracks stored/capacity (8.46 %)',
    near(chargeFlow.socPercent, (PEAK_EFFECTIVE_KW / (DEFAULT_BATTERY_CELLS * BATTERY_CELL_KWH)) * 100, 1e-6),
  );

  // No mathematical overflow: an absurd dt clamps at capacity, never NaN.
  const overflowFlow = fresh.update({ x: 0, y: 0, z: 1 }, 3_600_000);
  check(
    'huge charge tick clamps SoC at capacity without overflow or NaN',
    overflowFlow.storedEnergyKwh === fresh.getCapacityKwh() &&
      near(overflowFlow.socPercent, 100) &&
      Number.isFinite(overflowFlow.netKw),
  );

  // Solar disconnect: below-horizon sun → zero generation, drain at P_load.
  const pDrain = new InMemoryPowerGridStorage();
  const draining = new BasePowerGrid({ storage: pDrain, initial: { storedEnergyKwh: 100 } });
  draining.setLoadKw(25);
  const sunGone = sunAt(-5 * DEG, 90 * DEG); // below horizon
  const drainFlow = draining.update(sunGone, 3600);
  check(
    'solar disconnect (sun below horizon) drops generation to exactly 0 kW',
    drainFlow.pGenKw === 0,
  );
  check(
    'battery drains at exactly P_load (100 kWh − 25 kW × 1 h = 75 kWh)',
    near(drainFlow.storedEnergyKwh, 75) && near(drainFlow.netKw, -25),
  );

  // Blackout: vault empty while load exceeds generation.
  const pDark = new InMemoryPowerGridStorage();
  const dark = new BasePowerGrid({ storage: pDark });
  dark.setLoadKw(30);
  const darkFlow = dark.update(sunGone, 60);
  check(
    'empty vault with demand raises emergency blackout flag',
    darkFlow.isBlackout && dark.isBlackout(),
  );
  const longDark = dark.update(sunGone, 100_000);
  check(
    'energy never goes negative through extended blackout drain',
    longDark.storedEnergyKwh === 0 && longDark.socPercent === 0 && longDark.isBlackout,
  );

  // Sunrise recovery: net positive clears blackout and recharges.
  const recoverFlow = dark.update({ x: 0, y: 0, z: 1 }, 60);
  check(
    'sunrise (net positive) clears blackout and resumes charging',
    !recoverFlow.isBlackout && recoverFlow.storedEnergyKwh > 0,
  );

  // Mid-drain cell expansion keeps stored energy, grows capacity.
  const expanded = draining.addBatteryCells(2);
  check(
    'addBatteryCells grows capacity by N × 250 kWh keeping stored energy',
    expanded === (DEFAULT_BATTERY_CELLS + 2) * BATTERY_CELL_KWH && near(draining.getState().storedEnergyKwh, 75),
  );

  // Persistence round-trip through the versioned envelope.
  draining.save();
  const restored = new BasePowerGrid({ storage: pDrain });
  const loadOk = restored.load();
  check(
    'save/load round-trip restores state of charge and array count',
    loadOk &&
      near(restored.getState().storedEnergyKwh, draining.getState().storedEnergyKwh) &&
      restored.getState().arraysInstalled === draining.getState().arraysInstalled,
  );
  check(
    'deserialize rejects garbage envelopes (null, never throws)',
    deserializePowerGridState('{"nope":true}') === null && deserializePowerGridState('~~~') === null,
  );

  // -------------------------------------------------------------------------
  // GATE 3 — Ice melting conversion ratios & water reservoir accumulation
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 3: Ice melting ratios & water reservoir --');

  check(
    '1.0 kg permafrost ice → 0.75 L water; 100 kg → 75 L',
    near(permafrostIceToWaterLiters(1.0), ICE_TO_WATER_L_PER_KG) &&
      near(permafrostIceToWaterLiters(100), 75.0),
  );
  check(
    'negative/NaN ice mass → 0 L',
    permafrostIceToWaterLiters(-5) === 0 && permafrostIceToWaterLiters(NaN) === 0,
  );
  check(
    `stolen Cryo-Water Cell: ${CRYO_WATER_CELL_MASS_KG} kg → ${CRYO_WATER_CELL_YIELD_L} L; 3 canisters → 29.4 L`,
    near(cryoCellMassToWaterLiters(10.0), 9.8) && near(cryoWaterCellsToWaterLiters(3), 29.4),
  );
  const split10 = computeElectrolysisYield(10.0);
  check(
    'electrolysis: 10 L water → 8.8 kg LOX + 1.2 kg H₂ (mass closure)',
    near(split10.loxProducedKg, 8.8) && near(split10.hydrogenProducedKg, 1.2),
  );
  check('electrolysis rejects negative feedstock', computeElectrolysisYield(-1).loxProducedKg === 0);

  const purifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { electrolysisEnabled: false },
  });
  check(
    'purifier starts with 0 L reservoir (capacity 1,000 L)',
    purifier.getWaterReservoirL() === 0 && purifier.getWaterReservoirCapacityL() === WATER_RESERVOIR_CAPACITY_L,
  );
  const loadedIce = purifier.loadPermafrostIce(200);
  check(
    'hopper accepts 200 kg permafrost ice (potential 150 L)',
    loadedIce === 200 && near(purifier.getHopperPotentialWaterL(), 150),
  );
  const meltFlow = purifier.update(50, { powered: true });
  check(
    '50 s at 2.0 kg/s melts 100 kg ice → 75 L into reservoir',
    near(meltFlow.waterDistilledThisStepL, 75) && near(purifier.getWaterReservoirL(), 75),
  );
  check(
    'distilling flag set with 4.5 kW coil draw',
    meltFlow.isDistilling && near(meltFlow.powerDrawKw, DISTILLATION_COIL_POWER_KW),
  );
  const darkMelt = purifier.update(50, { powered: false });
  check(
    'blackout tick pauses thermal distillation without losing contents',
    darkMelt.waterDistilledThisStepL === 0 &&
      !darkMelt.isDistilling &&
      near(purifier.getHopperIceKg(), 100) &&
      near(purifier.getWaterReservoirL(), 75),
  );
  check(
    'distillBatch refines remaining 100 kg → reservoir reaches 150 L',
    near(purifier.distillBatch(), 75) && near(purifier.getWaterReservoirL(), 150),
  );
  purifier.loadPermafrostIce(1500);
  const toCapL = purifier.distillBatch();
  check(
    'reservoir accumulation clamps exactly at 1,000 L ceiling (+850 L)',
    near(toCapL, 850) && near(purifier.getWaterReservoirL(), WATER_RESERVOIR_CAPACITY_L),
  );
  check(
    'drawPurifiedWater delivers and decrements reservoir',
    near(purifier.drawPurifiedWater(250), 250) && near(purifier.getWaterReservoirL(), 750),
  );

  const heistPurifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { electrolysisEnabled: false },
  });
  const unload = heistPurifier.unloadStolenWaterCanisters(3);
  check(
    'train-heist unload: 3 canisters → 30 kg cryo mass, 29.4 L expected yield',
    unload.canistersUnloaded === 3 && near(unload.massAddedKg, 30) && near(unload.expectedWaterYieldL, 29.4),
  );
  const cryoMelt = heistPurifier.update(5, { powered: true });
  check(
    'cryo feedstock melts into reservoir at 0.98 L/kg ratio',
    near(cryoMelt.waterDistilledThisStepL, 9.8, 1e-6) && heistPurifier.getWaterReservoirL() > 9.5,
  );

  // -------------------------------------------------------------------------
  // GATE 4 — Hydroponic growth ticking & synthetic food pack production
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 4: Hydroponics growth cycle & food packs --');

  check(
    'hydroponics constants: 4 columns × 2.5 kW = 10 kW aggregate draw',
    HYDROPONIC_COLUMN_COUNT === 4 &&
      HYDROPONIC_POWER_KW_PER_COLUMN === 2.5 &&
      hydroponicsPowerDrawKw() === 10.0,
  );
  check(
    'specified water budget: 0.5 L/h/column → 0.1 L per 180 s cycle',
    near(hydroponicsWaterPerCycleL(), 0.1),
  );

  const vat = new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage() });
  check(
    'fresh vat idle with full 50 L nutrient buffer and empty pantry',
    vat.getPhase() === 'idle' &&
      near(vat.getWaterBufferL(), VAT_WATER_BUFFER_CAPACITY_L) &&
      vat.getFoodPackCount() === 0,
  );

  // Food Production Gate (Spec 39 §4.3): 1 full cycle = +1 pack, −0.1 L.
  const cycle1 = vat.update(GROWTH_CYCLE_S);
  check(
    '1 full growth cycle (180 s) increments foodPackCount by exactly 1',
    cycle1.foodPacksSpawnedThisStep === 1 && vat.getFoodPackCount() === 1,
  );
  check(
    'cycle consumes the specified 0.1 L of purified water',
    near(cycle1.waterConsumedThisStepL, 0.1) && near(vat.getWaterBufferL(), 49.9),
  );
  check(
    'cycle reports growing phase with 10 kW load and progress wrap',
    cycle1.phase === 'growing' && near(cycle1.powerDrawKw, 10.0) && near(vat.getGrowthProgressS(), 0),
  );
  check(
    'CO₂ scrub / O₂ vent stoichiometry (4 col: 0.04 kg CO₂, 0.058 kg O₂ per cycle)',
    near(cycle1.co2ScrubbedThisStepKg, 4 * 0.4 * (180 / 3600), 1e-9) &&
      near(cycle1.o2GeneratedThisStepKg, 4 * 0.29 * (180 / 3600), 1e-9),
  );
  const cycle23 = vat.update(2 * GROWTH_CYCLE_S);
  check(
    'two further cycles roll automatically (+2 packs, 3 lifetime)',
    cycle23.foodPacksSpawnedThisStep === 2 && vat.getCompletedCycleCount() === 3,
  );
  const partial = vat.update(90);
  check(
    'partial 90 s tick grows to 50 % with no harvest',
    near(partial.growthProgressPercent, 50) && partial.foodPacksSpawnedThisStep === 0,
  );

  const dryVat = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 0.01 },
  });
  const starve = dryVat.update(GROWTH_CYCLE_S);
  check(
    'water-starved vats halt growth mid-cycle (no phantom packs)',
    starve.isStarved && starve.foodPacksSpawnedThisStep === 0 && dryVat.getFoodPackCount() === 0,
  );
  dryVat.supplyWater(5);
  check('resupply recovers vats to growing', dryVat.update(1).phase === 'growing');
  const growBefore = dryVat.getGrowthProgressS();
  const blackoutVat = dryVat.update(60, { powered: false });
  check(
    'blackout pauses growth, water draw and load without losing the crop',
    blackoutVat.powerDrawKw === 0 &&
      blackoutVat.waterConsumedThisStepL === 0 &&
      near(dryVat.getGrowthProgressS(), growBefore),
  );

  // Closed loop: purifier reservoir feeds the vat buffer automatically.
  const loopPurifier = new WaterPurifier({
    storage: new InMemoryWaterPurifierStorage(),
    initial: { waterReservoirL: 100, electrolysisEnabled: false },
  });
  const loopVat = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 0 },
  });
  loopVat.attachWaterSupply(loopPurifier);
  const loopFlow = loopVat.update(1, { powered: true });
  check(
    'closed loop: vat auto-refills from purifier reservoir (5 L/s cap)',
    loopFlow.waterRefilledThisStepL > 0 &&
      near(loopPurifier.getWaterReservoirL(), 100 - loopFlow.waterRefilledThisStepL, 1e-6),
  );

  const taken = vat.takeFoodPacks(2);
  check(
    `pantry retrieval: takeFoodPacks(2) hands over ${taken === 2 ? 'both packs' : 'packs'} leaving ${3 - taken}`,
    taken === 2 && vat.getFoodPackCount() === 1 && vat.getColonyPantryCrate().capacity === COLONY_PANTRY_CAPACITY,
  );

  // -------------------------------------------------------------------------
  // GATE 5 — Freight loading onto buggy & credit sale at trading post
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 5: Buggy freight loading & trading-post credit sale --');

  // Build surplus: 3 food packs, 35 L water (3 flasks), electrolysed + bottled O₂.
  const exportPurifier = new WaterPurifier({ storage: new InMemoryWaterPurifierStorage() });
  exportPurifier.addPurifiedWater(35);
  exportPurifier.electrolyzeWater(25); // 22 kg LOX → 2 × 8 kg cylinders
  check(
    'electrolysis bottling: 22 kg LOX packs 2 bottled cylinders',
    exportPurifier.bottleAvailableLoxCylinders() === 2,
  );
  exportPurifier.addPurifiedWater(5); // reservoir back to 15 L → 1 whole flask
  const exportVat = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 20 },
  });
  exportVat.update(GROWTH_CYCLE_S * 3, { powered: true });
  check('hydroponics banks 3 food packs for export', exportVat.getFoodPackCount() === 3);

  const waterSilo = freightSiloFromWaterPurifier(exportPurifier);
  const foodSilo = freightSiloFromPantryCrate(exportVat.getColonyPantryCrate());
  check(
    'silo adapters: 1 whole 10 L water flask + 2 O₂ cylinders, 3 food rations',
    waterSilo.getCommodityCount('WATER_CANISTER') === 1 &&
      waterSilo.getCommodityCount('OXYGEN_CYLINDER') === 2 &&
      foodSilo.getCommodityCount('FOOD_RATION') === 3 &&
      WATER_CANISTER_VOLUME_L === 10,
  );

  const buggy = new OpenBuggy();
  const dock = { x: -16, y: 12, z: 0 };
  check(
    'loading dock shows verbatim [F] prompt within radius',
    buggy.getFreightPrompt({ position: { x: -12, y: 12, z: 0 }, dockAnchor: dock, silos: [foodSilo, waterSilo] }) ===
      FREIGHT_TRANSFER_PROMPT,
  );
  check(
    `prompt hidden outside ${FREIGHT_DOCK_RADIUS_M} m dock envelope`,
    buggy.getFreightPrompt({
      position: { x: dock.x + FREIGHT_DOCK_RADIUS_M + 1, y: 12, z: 0 },
      dockAnchor: dock,
      silos: [foodSilo, waterSilo],
    }) === null,
  );

  const xfer = buggy.transferFreightSurplus([foodSilo, waterSilo]);
  check(
    'transferSurplus fills the 6-slot rack round-robin (3 food, 1 water, 2 O₂)',
    xfer !== null &&
      xfer.totalUnits === 6 &&
      xfer.packed.FOOD_RATION === 3 &&
      xfer.packed.WATER_CANISTER === 1 &&
      xfer.packed.OXYGEN_CYLINDER === 2 &&
      xfer.bedFull,
    xfer ? `got ${JSON.stringify(xfer.packed)}` : 'null',
  );
  const expectedMass =
    3 * COLONY_FREIGHT_SPEC.FOOD_RATION.unitMassKg +
    1 * COLONY_FREIGHT_SPEC.WATER_CANISTER.unitMassKg +
    2 * COLONY_FREIGHT_SPEC.OXYGEN_CYLINDER.unitMassKg;
  check(
    `physics cargo loader couples crate mass (${expectedMass} kg) onto chassis`,
    near(buggy.getFreightMassKg(), expectedMass) && near(buggy.physics.totalMass, BUGGY_CHASSIS_MASS + expectedMass),
  );
  check(
    'silos drained by exactly the packed counts (0 food, 5 L partial water, 0 O₂ left)',
    foodSilo.getCommodityCount('FOOD_RATION') === 0 &&
      near(exportPurifier.getWaterReservoirL(), 5) &&
      exportPurifier.getLoxCylindersBottled() === 0,
  );
  check(
    'prompt hidden when bed full and silos run dry',
    buggy.getFreightPrompt({ position: dock, dockAnchor: dock, silos: [waterSilo] }) === null,
  );

  // Drive to the outpost: unload for settlement, sell at the trading post.
  const manifest = buggy.unloadFreight();
  check(
    'unloadFreight returns settlement manifest and zeroes bed mass',
    manifest.FOOD_RATION === 3 &&
      manifest.WATER_CANISTER === 1 &&
      manifest.OXYGEN_CYLINDER === 2 &&
      buggy.getFreightMassKg() === 0,
  );

  const market = new ColonyCommodityMarket({ now: () => 1_700_000_000_000 });
  check(
    'market catalog: 3 commodities, 2 outposts, base prices 450/350/400 cr',
    COLONY_COMMODITIES.length === 3 &&
      COLONY_MARKET_LOCATIONS.length === 2 &&
      COLONY_BASE_PRICES.WATER_CANISTER === 450 &&
      COLONY_BASE_PRICES.FOOD_RATION === 350 &&
      COLONY_BASE_PRICES.OXYGEN_CYLINDER === 400,
  );
  const quote = market.quoteFreightSale('FRONTIER_TRADING_POST', manifest);
  const lineSum = quote.lines.reduce((sum, line) => sum + line.credits, 0);
  check(
    'quote prices 3 lines and total equals sum of line credits',
    quote.lines.length === 3 && near(quote.totalCredits, lineSum, 0.011),
  );
  const waterPriceBefore = market.priceFor('MARE_MASS_ACCELERATOR', 'WATER_CANISTER');
  const tpWaterBefore = market.priceFor('FRONTIER_TRADING_POST', 'WATER_CANISTER');
  const tpFoodSupplyBefore = market.supplyOf('FRONTIER_TRADING_POST', 'FOOD_RATION');
  const tpWaterSupplyBefore = market.supplyOf('FRONTIER_TRADING_POST', 'WATER_CANISTER');
  const sale = market.sellFreight('FRONTIER_TRADING_POST', manifest);
  check(
    `sellFreight settles credits at trading post (${sale.totalCredits.toFixed(2)} cr, matches quote)`,
    sale.totalCredits > 0 && near(sale.totalCredits, quote.totalCredits, 0.011),
  );
  check(
    'outpost supply book absorbs exactly the sold crates (+3 food, +1 water)',
    sale.supplyAfter.FOOD_RATION === tpFoodSupplyBefore + 3 &&
      sale.supplyAfter.WATER_CANISTER === tpWaterSupplyBefore + 1,
  );
  const tpWaterAfter = market.priceFor('FRONTIER_TRADING_POST', 'WATER_CANISTER');
  check(
    'local saturation depresses trading-post water price; other outpost untouched',
    tpWaterAfter < tpWaterBefore && near(market.priceFor('MARE_MASS_ACCELERATOR', 'WATER_CANISTER'), waterPriceBefore, 1e-9),
  );
  market.depositLocalSupply('MARE_MASS_ACCELERATOR', 'WATER_CANISTER', 10_000);
  const floorExpected =
    COLONY_BASE_PRICES.WATER_CANISTER * COLONY_LOCATION_DEMAND.MARE_MASS_ACCELERATOR.WATER_CANISTER * 0.5;
  check(
    'supply flood clamps price at 50 % demand-adjusted floor',
    near(market.priceFor('MARE_MASS_ACCELERATOR', 'WATER_CANISTER'), floorExpected, 1e-6),
  );
  let emptyThrew = false;
  try {
    market.quoteFreightSale('FRONTIER_TRADING_POST', {});
  } catch {
    emptyThrew = true;
  }
  check('empty manifest quote throws (no zero-credit settlement)', emptyThrew);

  // Grand macro loop: farm production → silo → flatbed → credits.
  const loopBuggy = new OpenBuggy();
  const exportVat2 = new LifeSupportHydroponics({
    storage: new InMemoryHydroponicsStorage(),
    initial: { waterBufferL: 20 },
  });
  exportVat2.update(GROWTH_CYCLE_S * 2, { powered: true });
  const loopPackXfer = loopBuggy.transferFreightSurplus(freightSiloFromPantryCrate(exportVat2));
  const loopManifest = loopBuggy.unloadFreight();
  const loopSale = market.sellFreight('MARE_MASS_ACCELERATOR', loopManifest);
  check(
    'grand loop closes: 2 hydroponic packs → flatbed → mass accelerator credits > 0',
    loopPackXfer !== null && loopPackXfer.totalUnits === 2 && loopSale.totalCredits > 0,
  );

  buggy.dispose();
  loopBuggy.dispose();

  // -------------------------------------------------------------------------
  // GATE 6 — NullEngine lifecycle & WorldScene integration
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 6: NullEngine lifecycle & WorldScene integration --');

  const engine = new NullEngine();
  const scene = new Scene(engine);
  check('NullEngine + Scene boot headless (no DOM/canvas)', engine !== null && scene !== null);

  // Procedural dual-axis solar gimbal under NullEngine.
  const rig = new TrackingSolarArray({ id: 'smoke39', worldPosition: { x: 0, y: 0, z: 1.5 } }).init(scene);
  check(
    'tracking solar rig builds under NullEngine with procedural meshes',
    rig.isBuilt() && rig.getMeshes().length > 0 && rig.getPanelMesh() !== null,
  );
  rig.orient({ x: 0, y: 0, z: 1 });
  const aimed = rig.getAimedNormal();
  check(
    'gimbal aims panel normal within tolerance of commanded sun vector',
    dotVec(aimed, { x: 0, y: 0, z: 1 }) >= Math.cos(TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG) - 1e-6,
  );
  const panelNormal = rig.getPanelWorldNormal();
  check('panel world normal remains a unit vector', near(vecLength(panelNormal), 1, 1e-6));

  // Sceneless buggy stow → NullEngine mesh catch-up.
  const sceneBuggy = new OpenBuggy();
  let sceneSiloFood = 3;
  sceneBuggy.transferFreightSurplus({
    getCommodityCount: (c) => (c === 'FOOD_RATION' ? sceneSiloFood : 0),
    takeCommodities: (c, n) => {
      if (c !== 'FOOD_RATION' || sceneSiloFood <= 0) return 0;
      const taken = Math.min(Math.trunc(n), sceneSiloFood);
      sceneSiloFood -= taken;
      return taken;
    },
  });
  sceneBuggy.init(scene);
  const freightMeshes = scene.meshes.filter((m) => m.name.includes('-freight-'));
  check(
    'sceneless-stowed freight crates materialise as procedural meshes on init',
    freightMeshes.length === 3,
  );
  sceneBuggy.unloadFreight();
  check(
    'unloadFreight disposes crate meshes under NullEngine',
    scene.meshes.filter((m) => m.name.includes('-freight-')).length === 0,
  );
  sceneBuggy.dispose();

  rig.dispose();
  check(
    'solar rig teardown detaches its meshes from the scene',
    scene.meshes.filter((m) => m.name.includes('smoke39-solar')).length === 0,
  );

  // WorldScene colony integration: solar farm + water gantry + hydroponic vats.
  const { WorldScene } = await import('../src/engine/WorldScene.ts');
  const world = new WorldScene({ seed: 'spec39-smoke', terrainSize: 256, terrainResolution: 33 });
  world.init(engine);
  check('grid null before solar farm build', world.getPowerGrid() === null);

  const farm = world.buildSolarFarm();
  check(
    'WorldScene.buildSolarFarm commissions default arrays under NullEngine',
    farm.arrays.length === DEFAULT_ARRAY_COUNT && farm.arrays.every((r) => r.isBuilt()),
  );

  // Sun-tracking through the world tick: align on the live scene sun.
  let worldFlow = world.updatePowerGrid(1);
  for (let i = 0; i < 500; i += 1) worldFlow = world.updatePowerGrid(1);
  check(
    'WorldScene sun-tracking holds ≤ 2° on scene sun, vault charges',
    worldFlow !== null &&
      worldFlow.incidenceCosine >= Math.cos(TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG) - 1e-9 &&
      worldFlow.storedEnergyKwh > 0,
  );
  check('buildSolarFarm is idempotent', world.buildSolarFarm() === farm);

  const gantry = world.buildWaterPurifier({
    purifier: new WaterPurifier({
      storage: new InMemoryWaterPurifierStorage(),
      initial: { electrolysisEnabled: false },
    }),
  });
  check(
    'water purification gantry builds procedurally under NullEngine',
    gantry.meshes.length > 0 && world.getWaterPurifier() === gantry.purifier,
  );
  gantry.purifier.loadPermafrostIce(100);
  const worldMelt = world.updateWaterPurifier(50);
  check(
    'WorldScene water tick distills ice through the power-aware pipeline',
    worldMelt !== null && near(worldMelt.waterDistilledThisStepL, 75),
  );

  const vats = world.buildHydroponicVats({
    hydroponics: new LifeSupportHydroponics({ storage: new InMemoryHydroponicsStorage() }),
  });
  check(
    'hydroponic vat row builds under NullEngine (glass columns, glow lights, pantry crate)',
    vats.meshes.length >= HYDROPONIC_COLUMN_COUNT && vats.lights.length > 0 && vats.pantryCrate !== undefined,
  );
  const worldGrowth = world.updateHydroponics(GROWTH_CYCLE_S);
  check(
    'WorldScene growth tick produces 1 synthetic food pack per 180 s cycle',
    worldGrowth !== null && worldGrowth.foodPacksSpawnedThisStep === 1 && vats.hydroponics.getFoodPackCount() === 1,
  );

  // Disposal hygiene: no dangling subsystem state after dispose.
  world.dispose();
  check(
    'dispose clears solar farm, water purifier and hydroponics handles',
    world.getSolarFarm() === null && world.getWaterPurifier() === null && world.getHydroponics() === null,
  );
  scene.dispose();
  engine.dispose();

  // -------------------------------------------------------------------------
  // GATE 7 — Acceptance & assertion count gate
  // -------------------------------------------------------------------------
  console.log('\n-- GATE 7: Acceptance gate --');
  check(`assertion count ${checks} >= 60 (Spec 39 §4.4)`, checks >= 60, `only ${checks}`);

  console.log(`\n${checks - failures}/${checks} assertions passed.`);
  if (failures > 0) {
    console.error(`${failures} FAILURES`);
    process.exitCode = 1;
  }
}

void main().catch((err: unknown) => {
  console.error('SMOKE SUITE CRASH:', err);
  process.exitCode = 1;
});

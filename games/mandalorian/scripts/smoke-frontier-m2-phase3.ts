/**
 * Spec 42 Phase 3 smoke verification suite (TASK-PLAY-089c)
 *
 * Headless, pure-procedural NullEngine-safe verification of
 * `quests/DustportShootoutQuest.ts` — Multi-Stage Shootout Quest.
 *
 * Runs under `npx tsx scripts/smoke-frontier-m2-phase3.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies.
 *
 * Covers every Spec 42 §3 Phase 3 requirement:
 *
 *   A. Constants & Waypoints:
 *      - `SYNDICATE_HALL_WAYPOINT` = `(-26, 16)`
 *      - `SALOON_WAYPOINT` = `(24, 18)`
 *      - `LANDING_PAD_WAYPOINT` = `(58, -10)`
 *      - `FORGE_WAYPOINT` = `(-22, -24)`
 *      - Wave counts (Wave 1: 5 Outpost Troopers; Wave 2: 4 Outpost Troopers + 2 Jet-Troopers;
 *        Wave 3: 1 Commander + 2 Heavy Troopers)
 *      - Reward constants (`+1,500 Credits`, `titaniumRank++`, `bountyHuntUnlocked`)
 *      - Drops (`40%` chance, Med-Gel Stim `+25 HP`, Jetpack Fuel Cell `+40 Fuel`)
 *   B. 5-Stage Progression (`CONTRACT_AVAILABLE` -> `WAVE_1_PLAZA` -> `WAVE_2_SALOON`
 *      -> `WAVE_3_LANDING_PAD` -> `RETURN_TO_FORGE` -> `COMPLETED` + replayable Bounty Hunt)
 *   C. Drops & Pickups (40% roll, glowing green Med-Gel Stim +25 HP, cyan Jetpack Fuel Cell +40 Fuel,
 *      NullEngine procedural pickup mesh creation & disposal)
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  SYNDICATE_HALL_WAYPOINT,
  SALOON_WAYPOINT,
  LANDING_PAD_WAYPOINT,
  FORGE_WAYPOINT,
  WAVE_1_OUTPOST_TROOPER_COUNT,
  WAVE_2_OUTPOST_TROOPER_COUNT,
  WAVE_2_JET_TROOPER_COUNT,
  WAVE_3_OFFICER_COUNT,
  WAVE_3_HEAVY_TROOPER_COUNT,
  FORGE_REWARD_CREDITS,
  TITANIUM_RANK_INCREMENT,
  PICKUP_DROP_CHANCE,
  MED_GEL_STIM_HEAL,
  JETPACK_FUEL_CELL_AMOUNT,
  createShootoutQuestState,
  acceptShootoutContract,
  stepShootoutQuest,
  claimForgeReward,
  collectNearbyPickups,
  getShootoutObjective,
  isNearSyndicateHallTrigger,
  isNearForgeTrigger,
  DustportShootoutQuest,
  verifyShootoutQuestConstants,
} from '../src/quests/DustportShootoutQuest.ts';

import {
  DustportEnemyManager,
} from '../src/combat/DustportEnemies.ts';

import {
  createInitialHunterCombatState,
} from '../src/combat/BlasterCombat.ts';

import {
  createInitialHunterState,
} from '../src/HunterPhysics.ts';

import {
  createDustportTown,
  getTownColliders,
} from '../src/DustportTown.ts';

// ---------------------------------------------------------------------------
// Check bookkeeping
// ---------------------------------------------------------------------------

let passed = 0;
const failures: string[] = [];

function check(label: string, ok: boolean, detail = ''): void {
  if (ok) {
    passed++;
    console.log(`  ✔ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✘ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

const near = (a: number, b: number, eps = 1e-5): boolean =>
  Math.abs(a - b) <= eps;

// ===========================================================================
// A. CONSTANTS & WAYPOINTS — Spec 42 §3 Phase 3
// ===========================================================================

section('A1. Quest Waypoints, Wave Compositions & Drop Constants');
{
  check('verifyShootoutQuestConstants() green', verifyShootoutQuestConstants());
  check(
    'SYNDICATE_HALL_WAYPOINT = (-26, 16)',
    SYNDICATE_HALL_WAYPOINT.x === -26 && SYNDICATE_HALL_WAYPOINT.y === 16,
  );
  check(
    'SALOON_WAYPOINT = (24, 18)',
    SALOON_WAYPOINT.x === 24 && SALOON_WAYPOINT.y === 18,
  );
  check(
    'LANDING_PAD_WAYPOINT = (58, -10)',
    LANDING_PAD_WAYPOINT.x === 58 && LANDING_PAD_WAYPOINT.y === -10,
  );
  check(
    'FORGE_WAYPOINT = (-22, -24)',
    FORGE_WAYPOINT.x === -22 && FORGE_WAYPOINT.y === -24,
  );
  check('WAVE_1_OUTPOST_TROOPER_COUNT = 5', WAVE_1_OUTPOST_TROOPER_COUNT === 5);
  check('WAVE_2_OUTPOST_TROOPER_COUNT = 4', WAVE_2_OUTPOST_TROOPER_COUNT === 4);
  check('WAVE_2_JET_TROOPER_COUNT = 2', WAVE_2_JET_TROOPER_COUNT === 2);
  check('WAVE_3_OFFICER_COUNT = 1', WAVE_3_OFFICER_COUNT === 1);
  check('WAVE_3_HEAVY_TROOPER_COUNT = 2', WAVE_3_HEAVY_TROOPER_COUNT === 2);
  check('FORGE_REWARD_CREDITS = 1500', FORGE_REWARD_CREDITS === 1500);
  check('TITANIUM_RANK_INCREMENT = 1', TITANIUM_RANK_INCREMENT === 1);
  check('PICKUP_DROP_CHANCE = 0.40 (40%)', near(PICKUP_DROP_CHANCE, 0.4));
  check('MED_GEL_STIM_HEAL = +25 HP', MED_GEL_STIM_HEAL === 25);
  check('JETPACK_FUEL_CELL_AMOUNT = +40 Fuel', JETPACK_FUEL_CELL_AMOUNT === 40);
}

// ===========================================================================
// B. 5-STAGE QUEST STATE MACHINE PROGRESSION
// ===========================================================================

section('B1. Stage 1 (CONTRACT_AVAILABLE) -> Stage 2 (WAVE_1_PLAZA)');
{
  const town = createDustportTown();
  const colliders = getTownColliders(town);
  const manager = new DustportEnemyManager({ colliders });
  const quest = createShootoutQuestState({ rng: () => 0.99 }); // disable random drops in pure stage test

  check('Initial stage is CONTRACT_AVAILABLE', quest.stage === 'CONTRACT_AVAILABLE');
  const obj0 = getShootoutObjective(quest);
  check(
    'Stage 1 waypoint points to Syndicate Hall (-26, 16)',
    obj0.waypoint.x === -26 && obj0.waypoint.y === 16,
  );
  check(
    'Syndicate Hall trigger detects Hunter at (-26, 16)',
    isNearSyndicateHallTrigger({ x: -26, y: 16 }) && !isNearSyndicateHallTrigger({ x: 20, y: 20 }),
  );

  // Accept contract -> transitions to WAVE_1_PLAZA and spawns 5 Outpost Troopers
  const ev1 = acceptShootoutContract(quest, manager);
  check('Transitioned to WAVE_1_PLAZA', quest.stage === 'WAVE_1_PLAZA');
  check(
    'Emitted wave_start event for WAVE_1_PLAZA with count 5',
    ev1.length === 1 &&
      ev1[0]?.kind === 'wave_start' &&
      ev1[0].stage === 'WAVE_1_PLAZA' &&
      ev1[0].count === 5,
  );

  const wave1Living = manager.getLivingEnemies();
  check('5 living enemies spawned in Wave 1', wave1Living.length === 5);
  check(
    'All 5 Wave 1 enemies are outpost_troopers',
    wave1Living.every((e) => e.archetype === 'outpost_trooper'),
  );

  // Defeat 3 of the 5 Outpost Troopers -> remains in WAVE_1_PLAZA with 2 remaining
  for (let i = 0; i < 3; i++) {
    const enemy = wave1Living[i];
    if (enemy) {
      enemy.health = 0;
      enemy.alive = false;
    }
  }
  stepShootoutQuest(quest, manager, 0.5);
  check('Stays in WAVE_1_PLAZA while 2 troopers remain alive', quest.stage === 'WAVE_1_PLAZA');
  check('currentWaveRemaining = 2', quest.currentWaveRemaining === 2);

  // Defeat final 2 Outpost Troopers -> automatically transitions to WAVE_2_SALOON!
  for (let i = 3; i < 5; i++) {
    const enemy = wave1Living[i];
    if (enemy) {
      enemy.health = 0;
      enemy.alive = false;
    }
  }
  const ev2 = stepShootoutQuest(quest, manager, 0.5);

  section('B2. Stage 3 (WAVE_2_SALOON: 4 Outpost Troopers + 2 Jet-Troopers)');
  check('Transitioned to WAVE_2_SALOON', quest.stage === 'WAVE_2_SALOON');
  check(
    'Emitted wave_start event for WAVE_2_SALOON with count 6',
    ev2.some(
      (e) => e.kind === 'wave_start' && e.stage === 'WAVE_2_SALOON' && e.count === 6,
    ),
  );

  const wave2Living = manager.getLivingEnemies();
  const w2Storm = wave2Living.filter((e) => e.archetype === 'outpost_trooper');
  const w2Jet = wave2Living.filter((e) => e.archetype === 'jet_trooper');
  check('Wave 2 has 6 living enemies total', wave2Living.length === 6);
  check('Wave 2 has 4 Outpost Troopers', w2Storm.length === 4);
  check('Wave 2 has 2 Jet-Troopers', w2Jet.length === 2);
  check(
    'Wave 2 objective waypoint is Frontier Saloon (24, 18)',
    getShootoutObjective(quest).waypoint.x === 24 &&
      getShootoutObjective(quest).waypoint.y === 18,
  );

  // Defeat all 6 Wave 2 enemies -> transitions to WAVE_3_LANDING_PAD!
  for (const enemy of wave2Living) {
    enemy.health = 0;
    enemy.alive = false;
  }
  const ev3 = stepShootoutQuest(quest, manager, 0.5);

  section('B3. Stage 4 (WAVE_3_LANDING_PAD: Commander + 2 Heavy Troopers)');
  check('Transitioned to WAVE_3_LANDING_PAD', quest.stage === 'WAVE_3_LANDING_PAD');
  check(
    'Emitted wave_start event for WAVE_3_LANDING_PAD with count 3',
    ev3.some(
      (e) =>
        e.kind === 'wave_start' &&
        e.stage === 'WAVE_3_LANDING_PAD' &&
        e.count === 3,
    ),
  );

  const wave3Living = manager.getLivingEnemies();
  const w3Officer = wave3Living.filter((e) => e.archetype === 'commander');
  const w3Heavy = wave3Living.filter((e) => e.archetype === 'heavy_trooper');
  check('Wave 3 has 3 living enemies total', wave3Living.length === 3);
  check('Wave 3 has 1 Commander (boss)', w3Officer.length === 1 && w3Officer[0]?.hasBossBar === true);
  check('Wave 3 has 2 Heavy Troopers', w3Heavy.length === 2);
  check(
    'Wave 3 objective waypoint is Landing Pad (58, -10)',
    getShootoutObjective(quest).waypoint.x === 58 &&
      getShootoutObjective(quest).waypoint.y === -10,
  );

  // Defeat Wave 3 boss & heavy troopers -> transitions to RETURN_TO_FORGE!
  for (const enemy of wave3Living) {
    enemy.health = 0;
    enemy.alive = false;
  }
  const ev4 = stepShootoutQuest(quest, manager, 0.5);

  section('B4. Stage 5 (RETURN_TO_FORGE) & Titanium Reward Claim');
  check('Transitioned to RETURN_TO_FORGE', quest.stage === 'RETURN_TO_FORGE');
  check(
    'Emitted return_to_forge event at (-22, -24)',
    ev4.some(
      (e) =>
        e.kind === 'return_to_forge' &&
        e.waypoint.x === -22 &&
        e.waypoint.y === -24,
    ),
  );
  check(
    'Stage 5 objective waypoint is The Foundry\'s Forge (-22, -24)',
    getShootoutObjective(quest).waypoint.x === -22 &&
      getShootoutObjective(quest).waypoint.y === -24,
  );
  check(
    'Forge trigger detects Hunter at (-22, -24)',
    isNearForgeTrigger({ x: -22, y: -24 }) && !isNearForgeTrigger({ x: 0, y: 0 }),
  );

  // Claim Forge reward -> +1,500 Credits, titaniumRank++, unlocks replayable Bounty Hunt
  const rewardEvents = claimForgeReward(quest);
  check('Transitioned to COMPLETED after claiming Forge reward', quest.stage === 'COMPLETED');
  check('Awarded +1,500 Credits', quest.credits === 1500);
  check('Incremented titaniumRank to 1', quest.titaniumRank === 1);
  check('Unlocked replayable Bounty Hunt', quest.bountyHuntUnlocked === true);
  check(
    'Emitted reward event with credits=1500, titaniumRank=1',
    rewardEvents.length === 1 &&
      rewardEvents[0]?.kind === 'reward' &&
      rewardEvents[0].credits === 1500 &&
      rewardEvents[0].titaniumRank === 1,
  );
}

// ===========================================================================
// C. DROPS, PICKUPS & NULLENGINE COORDINATOR (`DustportShootoutQuest`)
// ===========================================================================

section('C1. 40% Drop Roll, Med-Gel Stim (+25 HP) & Jetpack Fuel Cell (+40 Fuel) under NullEngine');
{
  const engine = new NullEngine({ renderWidth: 64, renderHeight: 64 } as never);
  const scene = new Scene(engine);
  const manager = new DustportEnemyManager({ scene });

  // Sequence of deterministic RNG values:
  // Enemy 1 defeat: roll 0.15 (< 0.40 -> drop!), kind roll 0.20 (< 0.50 -> med_gel_stim)
  // Enemy 2 defeat: roll 0.25 (< 0.40 -> drop!), kind roll 0.80 (>= 0.50 -> jetpack_fuel_cell)
  // Enemy 3 defeat: roll 0.75 (>= 0.40 -> no drop)
  const rngQueue = [0.15, 0.20, 0.25, 0.80, 0.75, 0.90, 0.90];
  let rngIdx = 0;
  const deterministicRng = (): number => {
    const val = rngQueue[rngIdx % rngQueue.length] ?? 0.9;
    rngIdx++;
    return val;
  };

  const shootout = new DustportShootoutQuest(manager, {
    scene,
    rng: deterministicRng,
  });

  // 1. Walk into Syndicate Hall (-26, 16) -> auto-starts WAVE_1_PLAZA
  const startEv = shootout.update(0.1, { x: -26, y: 16, z: 0 });
  check(
    'Walking into Syndicate Hall (-26, 16) starts WAVE_1_PLAZA',
    shootout.state.stage === 'WAVE_1_PLAZA' &&
      startEv.some((e) => e.kind === 'wave_start'),
  );

  // 2. Defeat first 3 Wave 1 enemies and step quest
  const living = manager.getLivingEnemies();
  const e1 = living[0]!;
  const e2 = living[1]!;
  const e3 = living[2]!;
  e1.health = 0;
  e1.alive = false;
  e2.health = 0;
  e2.alive = false;
  e3.health = 0;
  e3.alive = false;

  // Step with Hunter far from drops so they don't immediately auto-collect
  const dropEvents = shootout.update(0.1, { x: -40, y: 40, z: 0 });
  const dropped = dropEvents.filter((e) => e.kind === 'pickup_dropped');
  check('2 of 3 defeated enemies dropped pickups per 40% RNG roll', dropped.length === 2);
  check('First pickup is glowing green med_gel_stim', shootout.state.pickups[0]?.kind === 'med_gel_stim');
  check('Second pickup is cyan jetpack_fuel_cell', shootout.state.pickups[1]?.kind === 'jetpack_fuel_cell');

  // 3. Move Hunter over Pickup 1 (Med-Gel Stim) with 60 HP -> restores +25 HP to 85 HP
  const hunterCombat = createInitialHunterCombatState({ health: 60 });
  const hunterPhys = createInitialHunterState({ jetpackFuel: 45 });
  const p1 = shootout.state.pickups[0]!;
  const collectEv1 = shootout.update(
    0.1,
    { x: p1.x, y: p1.y, z: 0 },
    hunterCombat,
    hunterPhys,
  );
  check(
    'Collecting Med-Gel Stim restores +25 HP (60 -> 85)',
    near(hunterCombat.health, 85) &&
      p1.collected &&
      collectEv1.some((e) => e.kind === 'pickup_collected' && e.pickupKind === 'med_gel_stim'),
  );

  // 4. Move Hunter over Pickup 2 (Jetpack Fuel Cell) with 45 Fuel -> restores +40 Fuel to 85 Fuel
  const p2 = shootout.state.pickups[1]!;
  const collectEv2 = shootout.update(
    0.1,
    { x: p2.x, y: p2.y, z: 0 },
    hunterCombat,
    hunterPhys,
  );
  check(
    'Collecting Jetpack Fuel Cell restores +40 Fuel (45 -> 85)',
    near(hunterPhys.jetpackFuel, 85) &&
      p2.collected &&
      collectEv2.some((e) => e.kind === 'pickup_collected' && e.pickupKind === 'jetpack_fuel_cell'),
  );

  // 5. Complete remaining waves and claim Forge reward via walk-in at (-22, -24), then test replayable Bounty Hunt
  for (const e of manager.getLivingEnemies()) {
    e.health = 0;
    e.alive = false;
  }
  shootout.update(0.1, { x: 0, y: 0, z: 0 }); // -> WAVE_2_SALOON
  for (const e of manager.getLivingEnemies()) {
    e.health = 0;
    e.alive = false;
  }
  shootout.update(0.1, { x: 24, y: 18, z: 0 }); // -> WAVE_3_LANDING_PAD
  for (const e of manager.getLivingEnemies()) {
    e.health = 0;
    e.alive = false;
  }
  shootout.update(0.1, { x: 58, y: -10, z: 1.2 }); // -> RETURN_TO_FORGE
  check('Reached RETURN_TO_FORGE', shootout.state.stage === 'RETURN_TO_FORGE');

  // Walk into Alloy Foundry (-22, -24)
  shootout.update(0.1, { x: -22, y: -24, z: 0 });
  check(
    'Walking into Foundry\'s Forge claims +1500 Credits & titaniumRank=1',
    shootout.state.stage === 'COMPLETED' &&
      shootout.state.credits === 1500 &&
      shootout.state.titaniumRank === 1 &&
      shootout.state.bountyHuntUnlocked,
  );

  // Replayable Bounty Hunt: press [E] / tryInteract at Syndicate Hall (-26, 16) starts a new shootout!
  const replayEv = shootout.tryInteract({ x: -26, y: 16 });
  check(
    'Replayable Bounty Hunt restarts WAVE_1_PLAZA at Syndicate Hall while preserving credits & titaniumRank',
    shootout.state.stage === 'WAVE_1_PLAZA' &&
      shootout.state.credits === 1500 &&
      shootout.state.titaniumRank === 1 &&
      replayEv.some((e) => e.kind === 'wave_start'),
  );

  shootout.dispose();
  manager.clear();
  scene.dispose();
  engine.dispose();
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${'='.repeat(58)}`);
if (failures.length > 0) {
  console.error(`💥 smoke-frontier-m2-phase3: ${failures.length} FAILURE(S):`);
  for (const f of failures) console.error(`   - ${f}`);
  process.exit(1);
}
console.log(`🎉 smoke-frontier-m2-phase3: ALL ${passed} CHECKS GREEN`);

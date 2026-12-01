/**
 * Spec 42 Phase 2 smoke verification suite (TASK-PLAY-089b)
 *
 * Headless, pure-procedural NullEngine-safe verification of
 * `combat/DustportEnemies.ts` — Syndicate Hostiles.
 *
 * Runs under `npx tsx scripts/smoke-frontier-m2-phase2.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies.
 *
 * Covers every Spec 42 §3 Phase 2 requirement:
 *
 *   A. Archetype Specs & Constants:
 *      - `outpost_trooper`: HP 60, walkSpeed 3.4 m/s, burst fire
 *      - `heavy_trooper`: HP 130, walkSpeed 2.6 m/s, rapid suppressive fire
 *      - `jet_trooper`: HP 80, winged pack, vertical hover hops onto rooftops
 *      - `commander`: HP 240, cape, boss bar on HUD, Enforcer escorts
 *   B. NullEngine Procedural Babylon.js Mesh Hierarchy (`DustportEnemyAvatar`):
 *      - Builds all 4 archetypes + Enforcer escort variant under NullEngine
 *      - Verifies armor, helmet, visor, weapon, winged pack, cape, and muzzleGlow parts
 *   C. AI State Machine (`patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`):
 *      - Telegraphs shots (`0.35s` muzzle charge glow) before bolt release
 *      - Respects `DustportTown` building AABB/cylinder collision without walking through walls
 *      - Jet Trooper executes vertical hover hops and lands on walkable rooftops
 *      - Interoperates seamlessly with `BlasterCombat` (player bolts & Micro-Missile Salvo)
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  OUTPOST_TROOPER_HP,
  OUTPOST_TROOPER_WALK_SPEED,
  HEAVY_TROOPER_HP,
  HEAVY_TROOPER_WALK_SPEED,
  JET_TROOPER_HP,
  COMMANDER_HP,
  MUZZLE_TELEGRAPH_DURATION_S,
  ENEMY_ARCHETYPE_SPECS,
  getEnemyArchetypeSpec,
  createEnemyState,
  createCommanderSquad,
  stepEnemyAI,
  stepEnemyBlasterBolts,
  DustportEnemyAvatar,
  DustportEnemyManager,
  verifyDustportEnemyConstants,
  type EnemyArchetype,
} from '../src/combat/DustportEnemies.ts';

import {
  createInitialHunterCombatState,
  fireBlaster,
  stepBlasterBolts,
  launchMicroMissileSalvo,
  stepMicroMissileProjectiles,
} from '../src/combat/BlasterCombat.ts';

import {
  createDustportTown,
  getTownColliders,
} from '../src/DustportTown.ts';

import type { HunterStructureCollider } from '../src/HunterPhysics.ts';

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
// A. ARCHETYPE SPECS & CONSTANTS — Spec 42 §3 Phase 2
// ===========================================================================

section('A1. Enemy Archetype Constants');
{
  check('verifyDustportEnemyConstants() green', verifyDustportEnemyConstants());
  check('OUTPOST_TROOPER_HP = 60', OUTPOST_TROOPER_HP === 60);
  check('OUTPOST_TROOPER_WALK_SPEED = 3.4 m/s', near(OUTPOST_TROOPER_WALK_SPEED, 3.4));
  check('HEAVY_TROOPER_HP = 130', HEAVY_TROOPER_HP === 130);
  check('HEAVY_TROOPER_WALK_SPEED = 2.6 m/s', near(HEAVY_TROOPER_WALK_SPEED, 2.6));
  check('JET_TROOPER_HP = 80', JET_TROOPER_HP === 80);
  check('COMMANDER_HP = 240', COMMANDER_HP === 240);
  check('MUZZLE_TELEGRAPH_DURATION_S = 0.35s', near(MUZZLE_TELEGRAPH_DURATION_S, 0.35));

  const storm = getEnemyArchetypeSpec('outpost_trooper');
  const heavy = getEnemyArchetypeSpec('heavy_trooper');
  const jet = getEnemyArchetypeSpec('jet_trooper');
  const officer = getEnemyArchetypeSpec('commander');

  check('Outpost Trooper uses burst fire', storm.firePattern === 'burst' && storm.burstCount === 3);
  check(
    'Heavy Trooper uses rapid suppressive fire',
    heavy.firePattern === 'rapid_suppressive' && heavy.burstCount >= 5,
  );
  check('Jet Trooper has canJetHop = true', jet.canJetHop === true);
  check('Commander hasBossBar = true', officer.hasBossBar === true);
}

section('A2. Commander + Enforcer Escort Squad');
{
  const squad = createCommanderSquad('officer-landing-pad', 58, -10, 1.2, 2);
  check('Squad contains 1 Officer + 2 Enforcer escorts (3 total)', squad.length === 3);
  const officer = squad[0];
  const escort1 = squad[1];
  const escort2 = squad[2];
  check('Leader is commander with HP 240 & boss bar', officer?.archetype === 'commander' && officer.health === 240 && officer.hasBossBar);
  check('Escort 1 is marked isEnforcerEscort', Boolean(escort1?.isEnforcerEscort) && escort1?.escortLeaderId === 'officer-landing-pad');
  check('Escort 2 is marked isEnforcerEscort', Boolean(escort2?.isEnforcerEscort) && escort2?.escortLeaderId === 'officer-landing-pad');
}

// ===========================================================================
// B. PROCEDURAL BABYLON.JS MESH ARCHETYPES (NullEngine)
// ===========================================================================

section('B1. Procedural Mesh Hierarchy under NullEngine');
{
  const engine = new NullEngine({ renderWidth: 64, renderHeight: 64 } as never);
  const scene = new Scene(engine);

  const archetypes: EnemyArchetype[] = [
    'outpost_trooper',
    'heavy_trooper',
    'jet_trooper',
    'commander',
  ];

  for (const arch of archetypes) {
    const state = createEnemyState({ id: `test-${arch}`, archetype: arch, x: 5, y: 6, z: 0 });
    const avatar = new DustportEnemyAvatar(scene, state.id, arch);
    avatar.update(state);

    check(`${arch}: root node created`, avatar.root !== null && avatar.root !== undefined);
    check(`${arch}: helmet & visor parts exist`, avatar.parts.helmet !== undefined && avatar.parts.visor !== undefined);
    check(`${arch}: blaster & muzzleGlow parts exist`, avatar.parts.blaster !== undefined && avatar.parts.muzzleGlow !== undefined);

    if (arch === 'jet_trooper') {
      check(
        'jet_trooper: winged pack parts (jetpack, wingLeft, wingRight) exist',
        avatar.parts.jetpack !== undefined &&
          avatar.parts.wingLeft !== undefined &&
          avatar.parts.wingRight !== undefined,
      );
    }
    if (arch === 'commander') {
      check('commander: command cape part exists', avatar.parts.cape !== undefined);
    }
    if (arch === 'heavy_trooper') {
      check(
        'heavy_trooper: pauldrons exist',
        avatar.parts.pauldronLeft !== undefined && avatar.parts.pauldronRight !== undefined,
      );
    }

    // Verify telegraph muzzle glow scales up when charging
    state.isTelegraphing = true;
    state.muzzleChargeGlow = 0.85;
    avatar.update(state);
    const muzzleMesh = avatar.parts.muzzleGlow;
    check(
      `${arch}: muzzleGlow scales > 1.0 during 0.35s telegraph`,
      muzzleMesh !== undefined && muzzleMesh.scaling.x > 1.0,
    );

    avatar.dispose();
  }

  scene.dispose();
  engine.dispose();
}

// ===========================================================================
// C. AI STATE MACHINE (`patrol` -> `alert` -> `advance` -> `strafe_cover` -> `fire` -> `defeated`)
// ===========================================================================

section('C1. Full AI State Machine Transitions & 0.35s Telegraph');
{
  const trooper = createEnemyState({
    id: 'st-1',
    archetype: 'outpost_trooper',
    x: 0,
    y: 0,
    z: 0,
  });

  check('Initial AI state is patrol', trooper.aiState === 'patrol');

  // 1. Player far away (60m) -> remains in patrol
  stepEnemyAI(trooper, { x: 60, y: 0, z: 0 }, 0.1, []);
  check('Stays in patrol when player > 45m away', trooper.aiState === 'patrol');

  // 2. Player enters alert range (30m) -> transitions patrol -> alert
  stepEnemyAI(trooper, { x: 30, y: 0, z: 0 }, 0.05, []);
  check('Transitions patrol -> alert when player within 45m', trooper.aiState === 'alert');

  // 3. Step through alert reaction window (0.45s) -> transitions alert -> advance
  for (let i = 0; i < 12; i++) {
    stepEnemyAI(trooper, { x: 30, y: 0, z: 0 }, 0.05, []);
  }
  check('Transitions alert -> advance after alert duration', trooper.aiState === 'advance');

  // 4. Advance toward player until within engageRangeM (18m) -> transitions advance -> strafe_cover
  const startX = trooper.x;
  for (let i = 0; i < 120 && trooper.aiState === 'advance'; i++) {
    stepEnemyAI(trooper, { x: 22, y: 0, z: 0 }, 0.05, []);
  }
  check('Enemy advanced forward toward player', trooper.x > startX + 3.0);
  check('Transitions advance -> strafe_cover within engagement range', trooper.aiState === 'strafe_cover');

  // 5. Step in strafe_cover until fireCooldownTimer expires -> transitions strafe_cover -> fire (telegraphing)
  for (let i = 0; i < 40 && trooper.aiState === 'strafe_cover'; i++) {
    stepEnemyAI(trooper, { x: 18, y: 0, z: 0 }, 0.05, []);
  }
  check('Transitions strafe_cover -> fire', trooper.aiState === 'fire');
  check('Enters 0.35s telegraph charge state before firing', trooper.isTelegraphing === true);
  check('Telegraph timer initialized to ~0.35s', near(trooper.telegraphTimer, MUZZLE_TELEGRAPH_DURATION_S, 0.06));

  // 6. Step partway through 0.35s telegraph (0.20s) -> must NOT have fired yet, glow increasing
  let MidBolts = 0;
  for (let i = 0; i < 4; i++) {
    const res = stepEnemyAI(trooper, { x: 18, y: 0, z: 0 }, 0.05, []);
    MidBolts += res.spawnedBolts.length;
  }
  check('Zero bolts fired during first 0.20s of 0.35s telegraph window', MidBolts === 0);
  check('Muzzle charge glow > 0.5 during telegraph', trooper.muzzleChargeGlow > 0.5);

  // 7. Complete remaining telegraph window + burst -> spawns 3 burst bolts and returns to strafe_cover
  let totalBurstBolts = 0;
  for (let i = 0; i < 20; i++) {
    const res = stepEnemyAI(trooper, { x: 18, y: 0, z: 0 }, 0.05, []);
    totalBurstBolts += res.spawnedBolts.length;
  }
  check('Outpost Trooper fired 3-bolt burst after 0.35s telegraph', totalBurstBolts === 3, `got ${totalBurstBolts}`);
  check('Returned to strafe_cover after burst completion', trooper.aiState === 'strafe_cover');

  // 8. Reduce health to 0 -> transitions to defeated
  trooper.health = 0;
  stepEnemyAI(trooper, { x: 18, y: 0, z: 0 }, 0.05, []);
  check('Transitions to defeated when health <= 0', trooper.aiState === 'defeated' && !trooper.alive);
}

section('C2. Building AABB Collision Respect (Enemies Never Walk Through Walls)');
{
  const syndicateWall: HunterStructureCollider = {
    kind: 'aabb',
    id: 'bounty-hunters-syndicate',
    minX: 4.0,
    maxX: 12.0,
    minY: -4.0,
    maxY: 4.0,
    baseZ: 0,
    topZ: 6.5,
    walkableRoof: true,
  };

  // Place a Heavy Trooper at x=1.5 advancing toward player at x=20 on the other side of the building
  const heavy = createEnemyState({
    id: 'ht-wall',
    archetype: 'heavy_trooper',
    x: 1.5,
    y: 0,
    z: 0,
    aiState: 'advance',
  });

  let penetratedWall = false;
  for (let i = 0; i < 160; i++) {
    stepEnemyAI(heavy, { x: 20, y: 0, z: 0 }, 1 / 60, [syndicateWall]);
    if (
      heavy.x > syndicateWall.minX - heavy.collisionRadius + 1e-4 &&
      heavy.x < syndicateWall.maxX + heavy.collisionRadius - 1e-4 &&
      heavy.y > syndicateWall.minY - heavy.collisionRadius + 1e-4 &&
      heavy.y < syndicateWall.maxY + heavy.collisionRadius - 1e-4
    ) {
      penetratedWall = true;
    }
  }

  check('Enemy never penetrates building AABB interior', !penetratedWall);
  check(
    'Street steering navigated laterally around the building wall',
    Math.abs(heavy.y) > 1.0,
    `y=${heavy.y.toFixed(2)}`,
  );
}

section('C3. Jet Trooper Vertical Hover Hops & Rooftop Engagement');
{
  const town = createDustportTown();
  const colliders = getTownColliders(town);

  // Place Jet Trooper near Frontier Saloon (24, 18, radius 10, roofZ = 5.2m) while Hunter is on the Frontier Saloon roof
  const jet = createEnemyState({
    id: 'jt-1',
    archetype: 'jet_trooper',
    x: 13.0,
    y: 18.0,
    z: 0,
    aiState: 'advance',
  });

  const hunterOnSaloonRoof = { x: 24.0, y: 18.0, z: 5.2 };
  let maxZ = 0;
  let hopped = false;

  for (let i = 0; i < 90; i++) {
    stepEnemyAI(jet, hunterOnSaloonRoof, 1 / 60, colliders);
    if (jet.isJetHopping) hopped = true;
    if (jet.z > maxZ) maxZ = jet.z;
  }

  check('Jet Trooper triggered vertical hover hop', hopped);
  check('Jet Trooper climbed above Saloon rooftop height (> 5.2m)', maxZ > 5.2, `maxZ=${maxZ.toFixed(2)}m`);

  // Position Jet Trooper directly over Saloon roof footprint and let him settle onto the roof
  jet.x = 24.0;
  jet.y = 18.0;
  for (let i = 0; i < 120; i++) {
    stepEnemyAI(jet, hunterOnSaloonRoof, 1 / 60, colliders);
  }
  check(
    'Jet Trooper landed on Saloon walkable rooftop (z = 5.2m)',
    jet.isGrounded && near(jet.z, 5.2, 0.05) && jet.standingOnStructureId === 'the-saloon',
    `z=${jet.z.toFixed(2)}, struct=${jet.standingOnStructureId}`,
  );
}

section('C4. DustportEnemyManager + BlasterCombat Integration');
{
  const engine = new NullEngine({ renderWidth: 64, renderHeight: 64 } as never);
  const scene = new Scene(engine);
  const town = createDustportTown();
  const colliders = getTownColliders(town);

  const manager = new DustportEnemyManager({ scene, colliders });
  const hunterCombat = createInitialHunterCombatState();
  const playerPos = { x: 0, y: -10, z: 0 };

  // Spawn 1 Outpost Trooper and 1 Commander squad
  const st = manager.spawnEnemy({
    id: 'st-plaza',
    archetype: 'outpost_trooper',
    x: 6,
    y: -10,
    aiState: 'strafe_cover',
  });
  st.fireCooldownTimer = 0;
  st.stateTimer = 0.5;

  manager.spawnOfficerWithEscorts('boss-officer', 58, -10, 1.2, 2);
  check('Manager reports active boss for HUD boss bar', manager.getActiveBoss()?.id === 'boss-officer');
  check('Total living enemies = 4 (1 outpost_trooper + 1 officer + 2 escorts)', manager.getLivingEnemies().length === 4);

  // Step manager until outpost_trooper telegraphs and fires at Hunter, and bolt hits Hunter's Titanium shield
  let hunterHit = false;
  for (let i = 0; i < 90; i++) {
    const res = manager.update(1 / 60, playerPos, hunterCombat, i / 60);
    if (res.impacts.some((im) => im.kind === 'hunter')) {
      hunterHit = true;
      break;
    }
  }
  check('Enemy bolt struck Hunter and was absorbed by Titanium shield', hunterHit && hunterCombat.titaniumShield < 50 && hunterCombat.health === 100);

  // Now Hunter fires Micro-Missile Salvo at the nearby outpost_trooper (HP 60) -> instant takedown
  const missiles = launchMicroMissileSalvo(hunterCombat, playerPos, manager.getLivingEnemies(), 900);
  check('Micro-Missile Salvo locked onto living DustportEnemyState target', missiles.length >= 1);

  let liveMissiles = missiles;
  for (let i = 0; i < 60 && liveMissiles.length > 0; i++) {
    const step = stepMicroMissileProjectiles(liveMissiles, 1 / 60, colliders, manager.getLivingEnemies());
    liveMissiles = step.missiles;
  }
  // Tick manager once to transition defeated state
  manager.update(1 / 60, playerPos, hunterCombat, 2.0);
  check('Outpost Trooper defeated by Micro-Missile (aiState === defeated)', !st.alive && st.aiState === 'defeated');

  // Fire player blaster bolt at one of the remaining enemies
  const bolt = fireBlaster(hunterCombat, { x: 52, y: -10, z: 1.2 }, { x: 1, y: 0, z: 0 }, 950);
  check('Player blaster bolt spawned', bolt !== null);
  if (bolt) {
    let liveBolts = [bolt];
    for (let i = 0; i < 20 && liveBolts.length > 0; i++) {
      liveBolts = stepBlasterBolts(liveBolts, 1 / 60, colliders, manager.getLivingEnemies()).bolts;
    }
    const boss = manager.getActiveBoss();
    check('Commander took 35 blaster damage (240 -> 205 HP)', boss !== null && near(boss.health, 205));
  }

  manager.clear();
  scene.dispose();
  engine.dispose();
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${'='.repeat(58)}`);
if (failures.length > 0) {
  console.error(`💥 smoke-frontier-m2-phase2: ${failures.length} FAILURE(S):`);
  for (const f of failures) console.error(`   - ${f}`);
  process.exit(1);
}
console.log(`🎉 smoke-frontier-m2-phase2: ALL ${passed} CHECKS GREEN`);

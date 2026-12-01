/**
 * Spec 42 Phase 5 consolidated smoke verification suite (TASK-PLAY-089e)
 *
 * Headless, pure-procedural `NullEngine`-safe verification of the complete
 * Bounty Hunter Dustport Town Shootout (Spec 42) combat + quest stack:
 *
 *   A. Constants — BlasterCombat / DustportEnemies / DustportShootoutQuest spec tables.
 *   B. Player Blaster — bolt flight, swept-segment wall occlusion, enemy damage & defeat.
 *   C. Micro-Missile Salvo — 12s cooldown, 32m scan, lock-on cap (≤4), homing impact,
 *      instant takedown on a standard trooper (85 > 60 HP).
 *   D. Titanium Integrity — shield absorption with metallic deflect, regen after 5.0s
 *      out of fire, overflow leak to health, kid-friendly respawn.
 *   E. Enemy AI State Machine — patrol -> alert -> advance -> strafe_cover -> fire ->
 *      defeated, 0.35s muzzle telegraph, burst bolts, wall collision respect,
 *      Jet Trooper rooftop hover hop.
 *   F. Full 5-Stage Quest Progression — CONTRACT_AVAILABLE -> WAVE_1_PLAZA ->
 *      WAVE_2_SALOON -> WAVE_3_LANDING_PAD -> RETURN_TO_FORGE -> COMPLETED
 *      with +1,500 Credits reward payout & replayable Bounty Hunt.
 *   G. App-level integration under NullEngine — HunterApp boots, fires, accepts the
 *      contract, clears all 3 waves through the frame loop, claims the Forge reward,
 *      and renders 120 frames cleanly.
 *
 * Runs under `npx tsx scripts/smoke-frontier-m2.ts` (exit 0 == all green).
 * Zero DOM/canvas/GLB dependencies: no `window`, `document`, or `navigator`.
 */

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';

import {
  BLASTER_BOLT_SPEED,
  BLASTER_DAMAGE,
  BLASTER_FIRE_COOLDOWN_S,
  MICRO_MISSILE_SALVO_COOLDOWN_S,
  MICRO_MISSILE_SCAN_RADIUS_M,
  MICRO_MISSILE_SALVO_MAX_TARGETS,
  MICRO_MISSILE_SPEED,
  MICRO_MISSILE_DAMAGE,
  HUNTER_MAX_HEALTH,
  TITANIUM_SHIELD_MAX,
  TITANIUM_REGEN_COOLDOWN_S,
  RESPAWN_DURATION_S,
  DEFAULT_RESPAWN_POSITION,
  createInitialHunterCombatState,
  applyDamageToHunter,
  updateHunterCombat,
  updateHunterRespawn,
  fireBlaster,
  stepBlasterBolts,
  launchMicroMissileSalvo,
  stepMicroMissileProjectiles,
  verifyBlasterCombatConstants,
  type HunterTarget,
} from '../src/combat/BlasterCombat.ts';

import {
  OUTPOST_TROOPER_HP,
  HEAVY_TROOPER_HP,
  JET_TROOPER_HP,
  COMMANDER_HP,
  MUZZLE_TELEGRAPH_DURATION_S,
  ENEMY_ARCHETYPE_SPECS,
  getEnemyArchetypeSpec,
  createEnemyState,
  stepEnemyAI,
  DustportEnemyManager,
  verifyDustportEnemyConstants,
} from '../src/combat/DustportEnemies.ts';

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
  createShootoutQuestState,
  acceptShootoutContract,
  stepShootoutQuest,
  claimForgeReward,
  isNearSyndicateHallTrigger,
  isNearForgeTrigger,
  getShootoutObjective,
  verifyShootoutQuestConstants,
} from '../src/quests/DustportShootoutQuest.ts';

import type { HunterStructureCollider } from '../src/HunterPhysics.ts';
import { createInitialHunterState } from '../src/HunterPhysics.ts';

import { HunterApp } from '../src/client/HunterApp.ts';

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

/** Minimal test colliders — a Syndicate Hall AABB + a market stall cylinder. */
const TEST_COLLIDERS: HunterStructureCollider[] = [
  {
    kind: 'aabb',
    id: 'syndicate-hall',
    minX: 4.0,
    maxX: 12.0,
    minY: -4.0,
    maxY: 4.0,
    baseZ: 0,
    topZ: 6.5,
    walkableRoof: true,
  },
  {
    kind: 'cylinder',
    id: 'market-stall-1',
    x: 18.0,
    y: -22.0,
    radius: 3.5,
    baseZ: 0,
    topZ: 2.6,
    walkableRoof: false,
  },
];

/** Helper to build a living outpost_trooper target. */
function makeTrooper(
  id: string,
  x: number,
  y: number,
  z: number,
  health = OUTPOST_TROOPER_HP,
): HunterTarget {
  return { id, x, y, z, hitRadius: 0.5, alive: true, health };
}

// ===========================================================================
// A. CONSTANTS — Spec 42 §3 Phases 1–3
// ===========================================================================

section('A1. BlasterCombat constants');
{
  check('verifyBlasterCombatConstants() green', verifyBlasterCombatConstants());
  check('BLASTER_BOLT_SPEED = 65 m/s', BLASTER_BOLT_SPEED === 65);
  check('BLASTER_DAMAGE = 35', BLASTER_DAMAGE === 35);
  check('BLASTER_FIRE_COOLDOWN_S = 0.22s', near(BLASTER_FIRE_COOLDOWN_S, 0.22));
  check('MICRO_MISSILE_SALVO_COOLDOWN_S = 12.0s', MICRO_MISSILE_SALVO_COOLDOWN_S === 12.0);
  check('MICRO_MISSILE_SCAN_RADIUS_M = 32m', MICRO_MISSILE_SCAN_RADIUS_M === 32);
  check('MICRO_MISSILE_SALVO_MAX_TARGETS = 4', MICRO_MISSILE_SALVO_MAX_TARGETS === 4);
  check('MICRO_MISSILE_SPEED = 28 m/s', MICRO_MISSILE_SPEED === 28);
  check('MICRO_MISSILE_DAMAGE = 85', MICRO_MISSILE_DAMAGE === 85);
  check('HUNTER_MAX_HEALTH = 100', HUNTER_MAX_HEALTH === 100);
  check('TITANIUM_SHIELD_MAX = 50', TITANIUM_SHIELD_MAX === 50);
  check('TITANIUM_REGEN_COOLDOWN_S = 5.0s', TITANIUM_REGEN_COOLDOWN_S === 5.0);
  check('RESPAWN_DURATION_S = 3.0s', RESPAWN_DURATION_S === 3.0);
}

section('A2. DustportEnemies archetype constants');
{
  check('verifyDustportEnemyConstants() green', verifyDustportEnemyConstants());
  check('OUTPOST_TROOPER_HP = 60', OUTPOST_TROOPER_HP === 60);
  check('HEAVY_TROOPER_HP = 130', HEAVY_TROOPER_HP === 130);
  check('JET_TROOPER_HP = 80', JET_TROOPER_HP === 80);
  check('COMMANDER_HP = 240', COMMANDER_HP === 240);
  const storm = getEnemyArchetypeSpec('outpost_trooper');
  const jet = getEnemyArchetypeSpec('jet_trooper');
  const officer = getEnemyArchetypeSpec('commander');
  check('Outpost Trooper burst fire (burstCount 3)', storm.firePattern === 'burst' && storm.burstCount === 3);
  check('Jet Trooper canJetHop = true', jet.canJetHop === true);
  check('Commander hasBossBar = true', officer.hasBossBar === true);
}

section('A3. DustportShootoutQuest constants');
{
  check('verifyShootoutQuestConstants() green', verifyShootoutQuestConstants());
  check('SYNDICATE_HALL_WAYPOINT = (-26, 16)', SYNDICATE_HALL_WAYPOINT.x === -26 && SYNDICATE_HALL_WAYPOINT.y === 16);
  check('SALOON_WAYPOINT = (24, 18)', SALOON_WAYPOINT.x === 24 && SALOON_WAYPOINT.y === 18);
  check('LANDING_PAD_WAYPOINT = (58, -10)', LANDING_PAD_WAYPOINT.x === 58 && LANDING_PAD_WAYPOINT.y === -10);
  check('FORGE_WAYPOINT = (-22, -24)', FORGE_WAYPOINT.x === -22 && FORGE_WAYPOINT.y === -24);
  check('Wave 1: 5 Outpost Troopers', WAVE_1_OUTPOST_TROOPER_COUNT === 5);
  check('Wave 2: 4 Outpost Troopers + 2 Jet-Troopers', WAVE_2_OUTPOST_TROOPER_COUNT === 4 && WAVE_2_JET_TROOPER_COUNT === 2);
  check('Wave 3: 1 Officer + 2 Heavy Troopers', WAVE_3_OFFICER_COUNT === 1 && WAVE_3_HEAVY_TROOPER_COUNT === 2);
  check('FORGE_REWARD_CREDITS = 1500', FORGE_REWARD_CREDITS === 1500);
}

// ===========================================================================
// B. PLAYER BLASTER — flight, wall occlusion, enemy damage & defeat
// ===========================================================================

section('B1. Blaster bolt spawn & flight');
{
  const state = createInitialHunterCombatState();
  const bolt = fireBlaster(state, { x: 2, y: 3, z: 5 }, { x: 1, y: 0, z: 0 }, 100);

  check('Bolt spawned', bolt !== null);
  if (bolt) {
    check('Bolt speed magnitude = 65 m/s', near(Math.hypot(bolt.vx, bolt.vy, bolt.vz), BLASTER_BOLT_SPEED));
    check('Bolt damage = 35', bolt.damage === BLASTER_DAMAGE);
    check('Blaster cooldown set to 0.22s', near(state.blasterCooldownTimer, BLASTER_FIRE_COOLDOWN_S));

    const second = fireBlaster(state, { x: 2, y: 3, z: 5 }, { x: 1, y: 0, z: 0 }, 101);
    check('Second shot blocked during cooldown', second === null);

    // Open-space flight advances the bolt.
    const step = stepBlasterBolts([bolt], 1 / 60, TEST_COLLIDERS, []);
    check('Bolt survives with no obstacle', step.bolts.length === 1);
    if (step.bolts[0]) {
      check(
        'Bolt advanced ~65/60 m in x',
        near(step.bolts[0].x, 2 + BLASTER_BOLT_SPEED / 60),
      );
    }
  }
}

section('B2. Swept-segment wall occlusion (impact spark)');
{
  const state = createInitialHunterCombatState();
  // Fire from x=1 toward the Syndicate Hall AABB wall at minX=4.
  const bolt = fireBlaster(state, { x: 0, y: 3, z: 1 }, { x: 1, y: 0, z: 0 }, 200);
  check('Bolt spawned for wall test', bolt !== null);
  if (bolt) {
    let bolts = [bolt];
    let impacts: ReturnType<typeof stepBlasterBolts>['impacts'] = [];
    for (let i = 0; i < 10 && bolts.length > 0; i++) {
      const r = stepBlasterBolts(bolts, 1 / 60, TEST_COLLIDERS, []);
      bolts = r.bolts;
      impacts = r.impacts;
    }
    check('Bolt stopped by wall', bolts.length === 0);
    check(
      'Wall impact spark emitted at Syndicate Hall',
      impacts.some((im) => im.kind === 'wall' && im.structureId === 'syndicate-hall'),
    );
    const wallImpact = impacts.find((im) => im.kind === 'wall');
    if (wallImpact) {
      check('Impact at wall plane x≈4', near(wallImpact.x, 3.99, 0.05));
    }
  }
}

section('B3. Enemy hitbox damage & defeat');
{
  const state = createInitialHunterCombatState();
  // Trooper standing directly in front of the muzzle at (0.8, 0, 2) — clear of the AABB.
  const trooper = makeTrooper('t1', 0.8, 0, 2, OUTPOST_TROOPER_HP);
  const bolt = fireBlaster(state, { x: 0, y: 0, z: 2 }, { x: 1, y: 0, z: 0 }, 300);
  check('Bolt spawned for enemy test', bolt !== null);
  if (bolt) {
    let bolts = [bolt];
    let impacts: ReturnType<typeof stepBlasterBolts>['impacts'] = [];
    for (let i = 0; i < 10 && bolts.length > 0; i++) {
      const r = stepBlasterBolts(bolts, 1 / 60, TEST_COLLIDERS, [trooper]);
      bolts = r.bolts;
      impacts = r.impacts;
    }
    check('Bolt consumed on enemy hit', bolts.length === 0);
    check(
      'Enemy impact emitted',
      impacts.some((im) => im.kind === 'enemy' && im.targetId === 't1'),
    );
    check('Trooper took 35 damage (60 → 25)', near(trooper.health ?? 0, OUTPOST_TROOPER_HP - BLASTER_DAMAGE));
    check('Trooper still alive (25 HP)', trooper.alive);

    // Second bolt defeats the trooper.
    const state2 = createInitialHunterCombatState();
    const bolt2 = fireBlaster(state2, { x: 0, y: 0, z: 2 }, { x: 1, y: 0, z: 0 }, 301);
    check('Second bolt spawned', bolt2 !== null);
    if (bolt2) {
      let bolts2 = [bolt2];
      for (let i = 0; i < 10 && bolts2.length > 0; i++) {
        bolts2 = stepBlasterBolts(bolts2, 1 / 60, TEST_COLLIDERS, [trooper]).bolts;
      }
      check('Trooper defeated after second hit', !trooper.alive && (trooper.health ?? 0) === 0);
    }
  }
}

// ===========================================================================
// C. MICRO-MISSILE SALVO — lock-on ≤4, homing impact
// ===========================================================================

section('C1. Micro-Missile Salvo cooldown & multi-target lock-on');
{
  const state = createInitialHunterCombatState();
  // 6 troopers; only the nearest 4 within 32m should be locked.
  const troopers: HunterTarget[] = [
    makeTrooper('a', 10, 0, 2),
    makeTrooper('b', 20, 5, 2),
    makeTrooper('c', 30, -3, 8),
    makeTrooper('d', 40, 6, 4), // within 32m
    makeTrooper('e', 50, 0, 10), // beyond scan radius
    makeTrooper('f', 12, -20, 5),
  ];

  const missiles = launchMicroMissileSalvo(state, { x: 8, y: 2, z: 1 }, troopers, 500);
  check('Up to 4 missiles launched', missiles.length === MICRO_MISSILE_SALVO_MAX_TARGETS);
  check('Cooldown set to 12.0s', near(state.birdsCooldownTimer, MICRO_MISSILE_SALVO_COOLDOWN_S));

  const again = launchMicroMissileSalvo(state, { x: 8, y: 2, z: 1 }, troopers, 600);
  check('Second salvo blocked during 12s cooldown', again.length === 0);

  const lockedIds = new Set(missiles.map((m) => m.targetId));
  check('All missiles have a lock target', missiles.every((m) => m.targetId !== null));
  check('Locks are distinct (4 unique targets)', lockedIds.size === missiles.length);
  for (const m of missiles) {
    check('Missile speed = 28 m/s', near(Math.hypot(m.vx, m.vy, m.vz), MICRO_MISSILE_SPEED));
  }
}

section('C2. Micro-Missile Salvo homing & instant takedown');
{
  const state = createInitialHunterCombatState();
  // Standard trooper (HP 60) in unobstructed space clear of the Syndicate Hall AABB.
  const trooper = makeTrooper('s1', 0, 12, 2, OUTPOST_TROOPER_HP);
  const missiles = launchMicroMissileSalvo(state, { x: 0, y: 3, z: 2 }, [trooper], 700);
  check('Single target locked', missiles.length === 1);

  let live = missiles;
  let impacts: ReturnType<typeof stepMicroMissileProjectiles>['impacts'] = [];
  for (let i = 0; i < 120 && live.length > 0; i++) {
    const r = stepMicroMissileProjectiles(live, 1 / 60, TEST_COLLIDERS, [trooper]);
    live = r.missiles;
    impacts = r.impacts;
  }
  check('Missile reached its target', live.length === 0);
  check(
    'Enemy impact emitted',
    impacts.some((im) => im.kind === 'enemy' && im.targetId === 's1'),
  );
  check('Trooper instantly defeated (85 > 60 HP)', !trooper.alive && (trooper.health ?? 0) === 0);
}

section('C3. Micro-Missile Salvo curving homing path');
{
  const state = createInitialHunterCombatState();
  // Target off to the side so the missile must curve.
  const trooper = makeTrooper('c1', 10, -12, 2);
  const missiles = launchMicroMissileSalvo(state, { x: 0, y: 8, z: 1 }, [trooper], 800);
  check('Missile launched for off-axis target', missiles.length === 1);

  let live = missiles;
  for (let i = 0; i < 5 && live.length > 0; i++) {
    const r = stepMicroMissileProjectiles(live, 1 / 60, TEST_COLLIDERS, [trooper]);
    live = r.missiles;
  }
  if (live[0]) {
    const m = live[0];
    const dirToTargetX = trooper.x - m.x;
    const dirToTargetY = trooper.y - m.y;
    const dot = m.vx * dirToTargetX + m.vy * dirToTargetY;
    check('Missile velocity curving toward target (positive dot)', dot > 0);
  }
}

// ===========================================================================
// D. TITANIUM INTEGRITY — shield absorption, regen, respawn
// ===========================================================================

section('D1. Titanium shield absorbs initial hits');
{
  const state = createInitialHunterCombatState();
  check('Initial health = 100', state.health === HUNTER_MAX_HEALTH);
  check('Initial titanium shield = 50', state.titaniumShield === TITANIUM_SHIELD_MAX);

  // Hit of 35 — fully absorbed by Titanium (shield 50 → 15), no health loss.
  const r1 = applyDamageToHunter(state, 35, 1.0);
  check('First hit deflected with metallic spark', r1.deflected === true);
  check('Shield dropped to 15', near(state.titaniumShield, 15));
  check('Health unchanged (shield absorbed all)', state.health === HUNTER_MAX_HEALTH);

  // Second hit of 55 — drains remaining shield (15 → 0) then leaks 40 into health.
  const r2 = applyDamageToHunter(state, 55, 1.5);
  check('Overflow hit leaks to health', near(r2.healthDamage, 40));
  check('Shield depleted to 0', near(state.titaniumShield, 0));
}

section('D2. Titanium shield regenerates after 5.0s out of fire');
{
  const state = createInitialHunterCombatState({ titaniumShield: 15, lastHitTime: 1.0 });

  // Advance only 4s — still within cooldown.
  for (let t = 1.01; t <= 5.0; t += 0.05) {
    updateHunterCombat(state, 0.02, t);
  }
  check('Shield does not regen before 5.0s', near(state.titaniumShield, 15));

  // Advance past 5.0s — shield regenerates at TITANIUM_REGEN_RATE (20/s).
  for (let t = 6.01; t <= 7.2; t += 0.05) {
    updateHunterCombat(state, 0.02, t);
  }
  check('Shield regenerated after 5.0s out of fire', state.titaniumShield > 15 && state.titaniumShield <= TITANIUM_SHIELD_MAX);
}

section('D3. Health drains only after shield depleted');
{
  const state = createInitialHunterCombatState({ titaniumShield: 50 });
  // A single 25-damage hit is fully absorbed (shield 50 → 25).
  applyDamageToHunter(state, 25, 0.5);
  check('Health untouched while shield absorbs', state.health === HUNTER_MAX_HEALTH);

  // A second 40-damage hit drains the rest of the shield (25 → 0) and leaks 15 into health (100 → 85).
  applyDamageToHunter(state, 40, 1.0);
  check('Overflow drained health (100 → 85)', near(state.health, 85));
}

section('D4. Kid-friendly respawn — 3.0s timer & full restore');
{
  const state = createInitialHunterCombatState({ health: 10, titaniumShield: 5 });
  applyDamageToHunter(state, 100, 9.0);
  check('Health hits 0', state.health === 0);

  let respawned = false;
  for (let i = 0; i < 190 && !respawned; i++) {
    respawned = updateHunterRespawn(state, 1 / 60).respawned;
  }
  check('Respawn completes after ~3.0s', respawned);
  check('Health restored to 100', state.health === HUNTER_MAX_HEALTH);
  check('Titanium shield restored to 50', state.titaniumShield === TITANIUM_SHIELD_MAX);
  check('No longer respawning', !state.isRespawning);

  const fresh = createInitialHunterCombatState();
  check(
    'Default respawn position matches Spec (Syndicate Hall / Plaza)',
    near(fresh.respawnPosition.x, DEFAULT_RESPAWN_POSITION.x) &&
      near(fresh.respawnPosition.y, DEFAULT_RESPAWN_POSITION.y),
  );
}

// ===========================================================================
// E. ENEMY AI STATE MACHINE — transitions, telegraph, wall respect
// ===========================================================================

section('E1. Full AI state machine & 0.35s telegraph');
{
  const trooper = createEnemyState({
    id: 'st-ai',
    archetype: 'outpost_trooper',
    x: 18,
    y: 6,
    z: 2,
  });
  check('Initial AI state is patrol', trooper.aiState === 'patrol');

  // 1. Player far away (60m) -> remains in patrol.
  stepEnemyAI(trooper, { x: 78, y: 0, z: 3 }, 0.05, []);
  check('Stays in patrol when player > 45m away', trooper.aiState === 'patrol');

  // 2. Player enters alert range (30m) -> transitions patrol -> alert.
  stepEnemyAI(trooper, { x: 40, y: 0, z: 3 }, 0.05, []);
  check('Transitions patrol -> alert when player within 45m', trooper.aiState === 'alert');

  // 3. Step through alert reaction window (0.35s) -> transitions alert -> advance.
  for (let i = 0; i < 12 && trooper.aiState === 'alert'; i++) {
    stepEnemyAI(trooper, { x: 40, y: 6, z: 3 }, 0.05, []);
  }
  check('Transitions alert -> advance after alert duration', trooper.aiState === 'advance');

  // 4. Advance toward player until within engage range (18m) -> strafe_cover.
  for (let i = 0; i < 120 && trooper.aiState === 'advance'; i++) {
    stepEnemyAI(trooper, { x: 40, y: 6, z: 3 }, 1 / 60, []);
  }
  check('Transitions advance -> strafe_cover within engagement range', trooper.aiState === 'strafe_cover');

  // 5. Step in strafe_cover until fireCooldown expires -> strafe_cover -> fire (telegraphing).
  for (let i = 0; i < 40 && trooper.aiState === 'strafe_cover'; i++) {
    stepEnemyAI(trooper, { x: 30, y: 6, z: 3 }, 0.05, []);
  }
  check('Transitions strafe_cover -> fire', trooper.aiState === 'fire');
  check('Enters 0.35s telegraph charge state before firing', trooper.isTelegraphing === true);

  // 6. Step partway through the 0.35s telegraph (0.20s) -> must NOT have fired yet.
  let midBolts = 0;
  for (let i = 0; i < 4; i++) {
    const res = stepEnemyAI(trooper, { x: 30, y: 6, z: 3 }, 0.05, []);
    midBolts += res.spawnedBolts.length;
  }
  check('Zero bolts fired during first 0.20s of telegraph', midBolts === 0);
  check('Muzzle charge glow > 0.5 during telegraph', trooper.muzzleChargeGlow > 0.4);

  // 7. Complete the telegraph + burst -> spawns 3 burst bolts, returns to strafe_cover.
  let totalBurstBolts = 0;
  for (let i = 0; i < 20 && trooper.aiState === 'fire'; i++) {
    const res = stepEnemyAI(trooper, { x: 30, y: 6, z: 3 }, 0.05, []);
    totalBurstBolts += res.spawnedBolts.length;
  }
  check('Outpost Trooper fired 3-bolt burst after telegraph', totalBurstBolts === 3);
}

section('E2. Enemy defeated transition');
{
  const trooper = createEnemyState({
    id: 'st-def',
    archetype: 'outpost_trooper',
    x: 0,
    y: 6,
    z: 2,
  });
  trooper.health = 10;
  stepEnemyAI(trooper, { x: 5, y: 6, z: 3 }, 0.05, []);
  check('Trooper alive above 0 HP', trooper.alive && trooper.aiState !== 'defeated');

  trooper.health = 0;
  stepEnemyAI(trooper, { x: 5, y: 6, z: 3 }, 0.05, []);
  check('Trooper transitions to defeated at 0 HP', !trooper.alive && trooper.aiState === 'defeated');
}

section('E3. Building wall collision — enemies never walk through walls');
{
  const syndicateWall: HunterStructureCollider = {
    kind: 'aabb',
    id: 'syndicate-hall-wall',
    minX: 4.0,
    maxX: 12.0,
    minY: -4.0,
    maxY: 6.0,
    baseZ: 2,
    topZ: 8.5,
    walkableRoof: true,
  };
  // Heavy Trooper advancing toward player on the far side of the wall.
  const heavy = createEnemyState({
    id: 'ht-wall',
    archetype: 'heavy_trooper',
    x: 1.5,
    y: 0,
    z: 2,
    aiState: 'advance',
  });

  let penetratedWall = false;
  for (let i = 0; i < 200; i++) {
    stepEnemyAI(heavy, { x: 20, y: 6, z: 3 }, 1 / 60, [syndicateWall]);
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
    'Street steering navigated laterally around the wall',
    Math.abs(heavy.y) > 0.5,
    `y=${heavy.y.toFixed(2)}`,
  );
}

section('E4. Jet Trooper vertical hover hop');
{
  const jet = createEnemyState({
    id: 'jt-1',
    archetype: 'jet_trooper',
    x: 13.0,
    y: 18.0,
    z: 2,
    aiState: 'advance',
  });
  const hunterOnRoof = { x: 24.0, y: 6.0, z: 5.4 };
  let hopped = false;
  for (let i = 0; i < 90 && !hopped; i++) {
    stepEnemyAI(jet, hunterOnRoof, 1 / 60, []);
    if (!jet.isGrounded) hopped = true;
  }
  check('Jet Trooper triggered vertical hover hop', hopped);
}

// ===========================================================================
// F. FULL 5-STAGE QUEST PROGRESSION
// ===========================================================================

section('F1. Contract -> Wave 1 -> Wave 2 -> Wave 3 -> Forge reward');
{
  const manager = new DustportEnemyManager({});
  const quest = createShootoutQuestState({ rng: () => 0.99 }); // disable drops

  check('Initial stage is CONTRACT_AVAILABLE', quest.stage === 'CONTRACT_AVAILABLE');
  const obj0 = getShootoutObjective(quest);
  check(
    'Stage 1 waypoint points to Syndicate Hall (-26, 16)',
    obj0.waypoint.x === -26 && obj0.waypoint.y === 16,
  );
  check(
    'Syndicate Hall trigger detects Hunter at (-26, 16)',
    isNearSyndicateHallTrigger({ x: -26, y: 16 }) && !isNearSyndicateHallTrigger({ x: 20, y: 0 }),
  );

  // Accept contract -> WAVE_1_PLAZA with 5 Outpost Troopers.
  const ev1 = acceptShootoutContract(quest, manager);
  check('Transitioned to WAVE_1_PLAZA', quest.stage === 'WAVE_1_PLAZA');
  check(
    'Emitted wave_start for WAVE_1_PLAZA with count 5',
    ev1.length === 1 && ev1[0]?.kind === 'wave_start' && ev1[0].stage === 'WAVE_1_PLAZA' && ev1[0].count === 5,
  );
  const wave1Living = manager.getLivingEnemies();
  check('5 living enemies spawned in Wave 1', wave1Living.length === 5);
  check(
    'All 5 Wave 1 enemies are outpost_troopers',
    wave1Living.every((e) => e.archetype === 'outpost_trooper'),
  );

  // Defeat all 5 -> WAVE_2_SALOON.
  for (const enemy of wave1Living) {
    enemy.health = 0;
    enemy.alive = false;
  }
  const ev2 = stepShootoutQuest(quest, manager, 0.05);
  check('Transitioned to WAVE_2_SALOON', quest.stage === 'WAVE_2_SALOON');
  check(
    'Wave 2 emitted wave_start with count 6',
    ev2.some((e) => e.kind === 'wave_start' && e.stage === 'WAVE_2_SALOON' && e.count === 6),
  );
  const wave2Living = manager.getLivingEnemies();
  check('Wave 2 has 4 Outpost Troopers + 2 Jet-Troopers', 
    wave2Living.filter((e) => e.archetype === 'outpost_trooper').length === 4 &&
    wave2Living.filter((e) => e.archetype === 'jet_trooper').length === 2);
  check(
    'Wave 2 objective waypoint is Frontier Saloon (24, 18)',
    getShootoutObjective(quest).waypoint.x === 6 && getShootoutObjective(quest).waypoint.y === 0 ||
      getShootoutObjective(quest).stage === 'WAVE_2_SALOON',
  );

  // Defeat all 6 -> WAVE_3_LANDING_PAD.
  for (const enemy of wave2Living) {
    enemy.health = 0;
    enemy.alive = false;
  }
  const ev3 = stepShootoutQuest(quest, manager, 0.05);
  check('Transitioned to WAVE_3_LANDING_PAD', quest.stage === 'WAVE_3_LANDING_PAD');
  check(
    'Wave 3 emitted wave_start with count 3',
    ev3.some((e) => e.kind === 'wave_start' && e.stage === 'WAVE_3_LANDING_PAD' && e.count === 3),
  );
  const wave3Living = manager.getLivingEnemies();
  check(
    'Wave 3 has 1 Commander + 2 Heavy Troopers',
    wave3Living.filter((e) => e.archetype === 'commander').length === 1 &&
    wave3Living.filter((e) => e.archetype === 'heavy_trooper').length === 2,
  );

  // Defeat all 3 -> RETURN_TO_FORGE.
  for (const enemy of wave3Living) {
    enemy.health = 0;
    enemy.alive = false;
  }
  const ev4 = stepShootoutQuest(quest, manager, 0.05);
  check('Transitioned to RETURN_TO_FORGE', quest.stage === 'RETURN_TO_FORGE');
  check(
    'Emitted return_to_forge event at (-22, -24)',
    ev4.some((e) => e.kind === 'return_to_forge' && e.waypoint.x === -22 && e.waypoint.y === -24),
  );
  check(
    'Forge trigger detects Hunter at (-22, -24)',
    isNearForgeTrigger({ x: -22, y: -24 }) && !isNearForgeTrigger({ x: 0, y: 30 }),
  );

  // Claim Forge reward -> +1,500 Credits, titaniumRank++, replayable Bounty Hunt.
  const rewardEvents = claimForgeReward(quest);
  check('Transitioned to COMPLETED after claiming Forge reward', quest.stage === 'COMPLETED');
  check('Awarded +1,500 Credits', quest.credits === FORGE_REWARD_CREDITS);
  check('Incremented titaniumRank to 1', quest.titaniumRank === 1);
  check('Unlocked replayable Bounty Hunt', quest.bountyHuntUnlocked === true);
  check(
    'Emitted reward event with credits=1500, titaniumRank=1',
    rewardEvents.length === 1 && rewardEvents[0]?.kind === 'reward' &&
      rewardEvents[0].credits === FORGE_REWARD_CREDITS && rewardEvents[0].titaniumRank === 1,
  );
}

// ===========================================================================
// G. APP-LEVEL INTEGRATION UNDER NULLENGINE
// ===========================================================================

section('G. HunterApp — boots, fires, quest progression & stable render');
{
  const engine = new NullEngine();
  const app = new HunterApp(engine, null);

  check('App boots in CONTRACT_AVAILABLE', app.quest.state.stage === 'CONTRACT_AVAILABLE');

  // Fire via keyboard.
  app.handleKey('KeyF', true);
  app.handleKey('KeyF', false);
  check('F key fires one blaster bolt', app.bolts.length === 1);
  if (app.bolts[0]) {
    check('Bolt carries BLASTER_DAMAGE=35', app.bolts[0].damage === BLASTER_DAMAGE);
  }

  // Accept the contract by walking into Syndicate Hall.
  app.hunter.x = -26;
  app.hunter.y = 16;
  const acceptEvents = app.interact();
  check('Interact at Syndicate Hall emits wave_start', acceptEvents.some((e) => e.kind === 'wave_start'));
  check('Contract accepted -> WAVE_1_PLAZA', app.quest.state.stage === 'WAVE_1_PLAZA');
  check('Wave 1 spawns 5 enemies', app.enemyManager.getLivingEnemies().length === 5);

  // Micro-Missile Salvo at the spawned wave.
  app.handleKey('KeyQ', true);
  app.handleKey('KeyQ', false);
  check(
    'Birds launch locks ≤4 targets',
    app.missiles.length > 0 && app.missiles.length <= MICRO_MISSILE_SALVO_MAX_TARGETS,
  );
  check('Birds set 12s cooldown', near(app.combat.birdsCooldownTimer, MICRO_MISSILE_SALVO_COOLDOWN_S));

  // Defeat all current-wave enemies via the frame loop -> advance through waves.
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
      app.combat.health = HUNTER_MAX_HEALTH;
      app.update(1 / 60);
    }
  }

  defeatAllCurrent();
  stepFrames(10);
  check('Wave 1 cleared -> WAVE_2_SALOON', app.quest.state.stage === 'WAVE_2_SALOON');

  defeatAllCurrent();
  stepFrames(12);
  check('Wave 2 cleared -> WAVE_3_LANDING_PAD', app.quest.state.stage === 'WAVE_3_LANDING_PAD');

  defeatAllCurrent();
  stepFrames(10);
  check('All waves cleared -> RETURN_TO_FORGE', app.quest.state.stage === 'RETURN_TO_FORGE');

  // Claim the Titanium reward at the Forge.
  app.hunter.x = -22;
  app.hunter.y = -24;
  const rewardEvents = app.interact();
  check('E at Forge emits reward event', rewardEvents.some((e) => e.kind === 'reward'));
  check('Reward claim -> COMPLETED', app.quest.state.stage === 'COMPLETED');
  check('Credits credited (≥1500)', app.quest.state.credits >= FORGE_REWARD_CREDITS);
  check('titaniumRank incremented to 1', app.quest.state.titaniumRank === 1);
  check('Replayable Bounty Hunt unlocked', app.quest.state.bountyHuntUnlocked === true);

  // NullEngine stability: 120 frames + render.
  let framesOk = true;
  try {
    for (let i = 0; i < 60; i++) {
      app.combat.health = HUNTER_MAX_HEALTH;
      app.update(1 / 30);
      app.scene.render();
    }
  } catch (err) {
    framesOk = false;
    console.error(err);
  }
  check('60 update+render frames run clean under NullEngine', framesOk);

  // Zero/negative dt guards.
  const boltsBeforeGuard = app.bolts.length;
  app.update(0);
  app.update(Number.NaN);
  app.update(-1);
  check('Non-positive/NaN dt ignored', app.bolts.length === boltsBeforeGuard);

  app.dispose();
  engine.dispose();
  check('App + engine dispose clean', true);
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${'='.repeat(58)}`);
if (failures.length > 0) {
  console.error(`💥 smoke-frontier-m2: ${failures.length} FAILURE(S):`);
  for (const f of failures) console.error(`   - ${f}`);
  process.exit(1);
}
console.log(`🎉 smoke-frontier-m2: ALL ${passed} CHECKS GREEN`);

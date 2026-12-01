/**
 * Spec 42 Phase 1 smoke verification suite (TASK-PLAY-089a)
 *
 * Headless, pure-procedural NullEngine-safe verification of
 * `combat/BlasterCombat.ts` — Blaster Ballistics & Titanium Integrity.
 *
 * Runs under `npx tsx scripts/smoke-frontier-m2-phase1.ts`
 * (exit 0 == all green). Zero DOM/canvas/GLB dependencies.
 *
 * Covers every Spec 42 §3 Phase 1 requirement:
 *
 *   A. Constants — bolt speed 65 m/s, damage 35, fire cooldown 0.22s,
 *      Micro-Missile Salvo 12.0s cooldown / 32m scan / ≤4 targets / 28 m/s /
 *      85 damage, maxHealth 100, titaniumShield 50, regen 5.0s, respawn 3.0s.
 *   B. Player Blaster — bolt spawn along Hunter forward vector, flight speed,
 *      swept-segment wall collision (impact spark), enemy hitbox damage & defeat.
 *   C. Micro-Missile Salvo — cooldown enforcement, scan radius, lock-on cap of 4,
 *      homing curvature, instant takedown on a standard trooper (HP 60).
 *   D. Titanium Integrity — shield absorbs initial hits with metallic spark
 *      deflection before health drains; regen after 5.0s out of fire.
 *   E. Kid-friendly respawn — 3.0s timer, full restore at Syndicate Hall / Plaza.
 */

import assert from 'node:assert';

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
  fireBlaster,
  stepBlasterBolts,
  launchMicroMissileSalvo,
  stepMicroMissileProjectiles,
  applyDamageToHunter,
  updateHunterCombat,
  updateHunterRespawn,
  verifyBlasterCombatConstants,
  type HunterTarget,
  type BlasterBolt,
} from '../src/combat/BlasterCombat.ts';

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

const near = (a: number, b: number, eps = 1e-6): boolean =>
  Math.abs(a - b) <= eps;

// ---------------------------------------------------------------------------
// Test colliders — a small wall AABB + a cylinder stall (mirrors DustportTown).
// ---------------------------------------------------------------------------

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
  health = 60,
): HunterTarget {
  return { id, x, y, z, hitRadius: 0.5, alive: true, health };
}

// ===========================================================================
// A. CONSTANTS — Spec 42 §3 Phase 1
// ===========================================================================

section('A1. Combat Constants');
{
  check('verifyBlasterCombatConstants() green', verifyBlasterCombatConstants());
  check('BLASTER_BOLT_SPEED = 65 m/s', BLASTER_BOLT_SPEED === 65);
  check('BLASTER_DAMAGE = 35', BLASTER_DAMAGE === 35);
  check('BLASTER_FIRE_COOLDOWN_S = 0.22s', BLASTER_FIRE_COOLDOWN_S === 0.22);
  check('MICRO_MISSILE_SALVO_COOLDOWN_S = 12.0s', MICRO_MISSILE_SALVO_COOLDOWN_S === 12.0);
  check(
    'MICRO_MISSILE_SCAN_RADIUS_M = 32m',
    MICRO_MISSILE_SCAN_RADIUS_M === 32,
  );
  check(
    'MICRO_MISSILE_SALVO_MAX_TARGETS = 4',
    MICRO_MISSILE_SALVO_MAX_TARGETS === 4,
  );
  check('MICRO_MISSILE_SPEED = 28 m/s', MICRO_MISSILE_SPEED === 28);
  check('MICRO_MISSILE_DAMAGE = 85', MICRO_MISSILE_DAMAGE === 85);
  check('HUNTER_MAX_HEALTH = 100', HUNTER_MAX_HEALTH === 100);
  check('TITANIUM_SHIELD_MAX = 50', TITANIUM_SHIELD_MAX === 50);
  check('TITANIUM_REGEN_COOLDOWN_S = 5.0s', TITANIUM_REGEN_COOLDOWN_S === 5.0);
  check('RESPAWN_DURATION_S = 3.0s', RESPAWN_DURATION_S === 3.0);
}

// ===========================================================================
// B. PLAYER BLASTER — bolt flight, wall collision, enemy damage
// ===========================================================================

section('B1. Blaster Bolt Spawn & Flight');
{
  const state = createInitialHunterCombatState();
  // Fire along +X (heading 0 → forward vector).
  const bolt = fireBlaster(state, { x: 2, y: 3, z: 5 }, { x: 1, y: 0, z: 0 }, 100);

  check('Bolt spawned', bolt !== null);
  if (bolt) {
    check('Bolt speed magnitude = 65 m/s', near(Math.hypot(bolt.vx, bolt.vy, bolt.vz), BLASTER_BOLT_SPEED));
    check('Bolt damage = 35', bolt.damage === BLASTER_DAMAGE);
    check('Bolt starts at origin', near(bolt.x, 2) && near(bolt.y, 3) && near(bolt.z, 5));
    check('Blaster cooldown set to 0.22s', near(state.blasterCooldownTimer, BLASTER_FIRE_COOLDOWN_S));

    // Fire again immediately — must be blocked by cooldown.
    const second = fireBlaster(state, { x: 2, y: 3, z: 5 }, { x: 1, y: 0, z: 0 }, 101);
    check('Second shot blocked during cooldown', second === null);

    // Advance flight one step in open space.
    const { bolts } = stepBlasterBolts([bolt], 1 / 60, TEST_COLLIDERS, []);
    check('Bolt survives with no obstacle', bolts.length === 1);
    if (bolts[0]) {
      check(
        'Bolt advanced ~65/60 m in x',
        near(bolts[0].x, 2 + BLASTER_BOLT_SPEED / 60),
      );
    }
  }
}

section('B2. Swept-Segment Wall Collision (Impact Spark)');
{
  const state = createInitialHunterCombatState();
  // Fire from x=1 toward the Syndicate Hall AABB wall at minX=4.
  const bolt = fireBlaster(state, { x: 0, y: 3, z: 1 }, { x: 1, y: 0, z: 0 }, 200);
  assert(bolt !== null, 'Bolt must spawn');

  // Step repeatedly until it hits the wall at x=4.
  let bolts = [bolt];
  let impacts: ReturnType<typeof stepBlasterBolts>['impacts'] = [];
  for (let i = 0; i < 10 && bolts.length > 0; i++) {
    const r = stepBlasterBolts(bolts, 1 / 60, TEST_COLLIDERS, []);
    bolts = r.bolts;
    impacts = r.impacts;
  }

  check('Bolt stopped by wall', bolts.length === 0);
  check(
    'Wall impact spark emitted',
    impacts.some((im) => im.kind === 'wall' && im.structureId === 'syndicate-hall'),
  );
  const wallImpact = impacts.find((im) => im.kind === 'wall');
  if (wallImpact) {
    check(
      'Impact at wall plane x≈4',
      near(wallImpact.x, 3.99, 0.05),
      `got ${wallImpact.x.toFixed(3)}`,
    );
  }
}

section('B3. Enemy Hitbox Damage & Defeat');
{
  const state = createInitialHunterCombatState();
  // Trooper standing directly in front of the Syndicate Hall wall (minX = 4) at
  // (0.8, 0, 2) — within a single 1/60 blaster step (65/60 ≈ 1.083 m) of the
  // muzzle at (0, 0, 2), and clear of the AABB interior.
  const trooper = makeTrooper('t1', 0.8, 0, 2, 60);
  const bolt = fireBlaster(state, { x: 0, y: 0, z: 2 }, { x: 1, y: 0, z: 0 }, 300);
  assert(bolt !== null, 'Bolt must spawn');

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
  // Damage applied: 60 - 35 = 25.
  check('Trooper took 35 damage', near(trooper.health ?? 0, 25), `got ${trooper.health}`);
  check('Trooper still alive (25 HP)', trooper.alive);

  // Second bolt defeats the trooper.
  const state2 = createInitialHunterCombatState();
  const bolt2 = fireBlaster(state2, { x: 0, y: 0, z: 2 }, { x: 1, y: 0, z: 0 }, 301);
  assert(bolt2 !== null, 'Bolt 2 must spawn');
  let bolts2 = [bolt2];
  for (let i = 0; i < 10 && bolts2.length > 0; i++) {
    bolts2 = stepBlasterBolts(bolts2, 1 / 60, TEST_COLLIDERS, [trooper]).bolts;
  }
  check('Trooper defeated after second hit', !trooper.alive && (trooper.health ?? 0) === 0);
}

// ===========================================================================
// C. MICRO-MISSILE SALVO — lock-on, homing, instant takedown
// ===========================================================================

section('C1. Micro-Missile Salvo Cooldown & Lock-On');
{
  const state = createInitialHunterCombatState();
  // Place 6 troopers within 32m; only the nearest 4 should be locked.
  const troopers: HunterTarget[] = [
    makeTrooper('a', 10, 0, 2),
    makeTrooper('b', 20, 5, 2),
    makeTrooper('c', 30, -3, 8),
    makeTrooper('d', 40, 6, 4), // within 32m
    makeTrooper('e', 50, 0, 10), // beyond 48? dist ≈ 51 — out of range
    makeTrooper('f', 12, -20, 5),
  ];

  const missiles = launchMicroMissileSalvo(state, { x: 8, y: 2, z: 1 }, troopers, 500);

  check('Up to 4 missiles launched', missiles.length === 4, `got ${missiles.length}`);
  check('Cooldown set to 12.0s', near(state.birdsCooldownTimer, MICRO_MISSILE_SALVO_COOLDOWN_S));

  // Immediate second salvo blocked by cooldown.
  const again = launchMicroMissileSalvo(state, { x: 8, y: 2, z: 1 }, troopers, 600);
  check('Second salvo blocked during 12s cooldown', again.length === 0);

  // Verify locks point at distinct living targets.
  const lockedIds = new Set(missiles.map((m) => m.targetId));
  check('All missiles have a lock target', missiles.every((m) => m.targetId !== null));
  check('Locks are distinct', lockedIds.size === missiles.length);

  // Speed magnitude ≈ 28 m/s.
  for (const m of missiles) {
    check('Missile speed = 28 m/s', near(Math.hypot(m.vx, m.vy, m.vz), MICRO_MISSILE_SPEED));
  }
}

section('C2. Micro-Missile Salvo Homing & Instant Takedown');
{
  const state = createInitialHunterCombatState();
  // Standard trooper (HP 60) in unobstructed space at (0, 12, 2) — clear of
  // the Syndicate Hall AABB (x∈[4,12], y∈[-4,4]) so the missile path never clips it.
  const trooper = makeTrooper('s1', 0, 12, 2, 60);
  const missiles = launchMicroMissileSalvo(state, { x: 0, y: 0, z: 2 }, [trooper], 700);
  check('Single target locked', missiles.length === 1);

  // Step the missile toward the trooper (homing).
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
  // 85 damage vs 60 HP → instant takedown.
  check('Trooper instantly defeated (85 dmg > 60 HP)', !trooper.alive && (trooper.health ?? 0) === 0);
}

section('C3. Micro-Missile Salvo Curving Homing Path');
{
  const state = createInitialHunterCombatState();
  // Place a target off to the side so the missile must curve.
  const trooper = makeTrooper('c1', 10, -12, 2);
  const missiles = launchMicroMissileSalvo(state, { x: 0, y: 8, z: 1 }, [trooper], 800);
  check('Missile launched for off-axis target', missiles.length === 1);

  // After a few steps the velocity should have rotated toward the target (homing).
  let live = missiles;
  for (let i = 0; i < 5 && live.length > 0; i++) {
    const r = stepMicroMissileProjectiles(live, 1 / 60, TEST_COLLIDERS, [trooper]);
    live = r.missiles;
  }
  if (live[0]) {
    const m = live[0];
    const dirToTargetX = trooper.x - m.x;
    const dirToTargetY = trooper.y - m.y;
    const dot =
      m.vx * dirToTargetX + m.vy * dirToTargetY;
    check(
      'Missile velocity curving toward target (positive dot)',
      dot > 0,
    );
  }
}

// ===========================================================================
// D. TITANIUM INTEGRITY — shield absorption, deflection, health, regen
// ===========================================================================

section('D1. Titanium Shield Absorbs Initial Hits');
{
  const state = createInitialHunterCombatState();
  check('Initial health = 100', state.health === HUNTER_MAX_HEALTH);
  check('Initial titanium shield = 50', state.titaniumShield === TITANIUM_SHIELD_MAX);

  // Hit of 35 — fully absorbed by Titanium (shield 50 → 15), no health loss.
  const r1 = applyDamageToHunter(state, 35, 1.0);
  check('First hit deflected with metallic spark', r1.deflected === true);
  check('Shield dropped to 15', near(state.titaniumShield, 15), `got ${state.titaniumShield}`);
  check('Health unchanged (shield absorbed all)', state.health === HUNTER_MAX_HEALTH);

  // Second hit of 15 drains the remaining shield (15 → 0).
  const r2 = applyDamageToHunter(state, 15, 1.5);
  check('Second hit still deflected', r2.deflected === true);
  check('Shield depleted to 0', near(state.titaniumShield, 0));
  check('Health still unchanged after second hit', state.health === HUNTER_MAX_HEALTH);

  // Now a hit of 40 leaks directly into health (100 → 60).
  const r3 = applyDamageToHunter(state, 40, 2.0);
  check('Overflow hit leaks to health', near(r3.healthDamage, 40));
  check('Health drained below max', near(state.health, 60));
}

section('D2. Titanium Shield Regenerates After 5.0s Out of Fire');
{
  const state = createInitialHunterCombatState({ titaniumShield: 10, lastHitTime: 1.0 });

  // Advance only 4s — still within cooldown.
  for (let t = 1.01; t <= 5.0; t += 0.05) {
    updateHunterCombat(state, 0.02, t);
  }
  check('Shield does not regen before 5.0s', state.titaniumShield === 10);

  // Advance past 5.0s — shield regenerates at TITANIUM_REGEN_RATE.
  for (let t = 5.01; t <= 7.2; t += 0.05) {
    updateHunterCombat(state, 0.02, t);
  }
  check('Shield regenerated after 5.0s out of fire', state.titaniumShield > 10);
}

section('D3. Health Drains Only After Shield Depleted');
{
  const state = createInitialHunterCombatState({ titaniumShield: 50 });
  // A single 35-damage hit is fully absorbed — health untouched (shield 50 → 15).
  applyDamageToHunter(state, 35, 0.0);
  check('Health only drains after shield depleted', state.health === HUNTER_MAX_HEALTH);
  check('Shield dropped to 15', near(state.titaniumShield, 15), `got ${state.titaniumShield}`);

  // Second 35-damage hit: 15 absorbed by the remaining shield, 20 drains health.
  applyDamageToHunter(state, 35, 1.0);
  check('Health drained by overflow (100 → 80)', near(state.health, 80), `got ${state.health}`);
  check('Shield fully depleted', near(state.titaniumShield, 0), `got ${state.titaniumShield}`);
}

// ===========================================================================
// E. KID-FRIENDLY RESPAWN — 3.0s timer at Syndicate Hall / Plaza
// ===========================================================================

section('E1. Respawn Timer & Full Restore');
{
  const state = createInitialHunterCombatState({ health: 10, titaniumShield: 5 });

  // Simulate a fatal hit → health reaches 0.
  applyDamageToHunter(state, 100, 9.0);
  check('Health hits 0', state.health === 0);

  let respawned = false;
  // Step through the respawn window (3.0s).
  for (let i = 0; i < 190 && !respawned; i++) {
    respawned = updateHunterRespawn(state, 1 / 60).respawned;
  }
  check('Respawn completes after ~3.0s', respawned);
  check('Health restored to 100', state.health === HUNTER_MAX_HEALTH);
  check('Titanium shield restored to 50', state.titaniumShield === TITANIUM_SHIELD_MAX);
  check('No longer respawning', !state.isRespawning);
}

section('E2. Respawn Position at Syndicate Hall / Plaza');
{
  const state = createInitialHunterCombatState();
  check(
    'Default respawn position matches Spec (Syndicate Hall / Plaza)',
    near(state.respawnPosition.x, DEFAULT_RESPAWN_POSITION.x) &&
      near(state.respawnPosition.y, DEFAULT_RESPAWN_POSITION.y),
    `got ${JSON.stringify(state.respawnPosition)}`,
  );
}

// ===========================================================================
// SUMMARY
// ===========================================================================

console.log(`\n${'='.repeat(58)}`);
if (failures.length > 0) {
  console.error(`💥 smoke-frontier-m2-phase1: ${failures.length} FAILURE(S):`);
  for (const f of failures) console.error(`   - ${f}`);
  process.exit(1);
}
console.log(`🎉 smoke-frontier-m2-phase1: ALL ${passed} CHECKS GREEN`);

/**
 * Spec 48 Phase 3 probe — Avatar Task Delegation State Machine.
 *
 * Pure Node (NullEngine-safe: no DOM/canvas/GLB/Babylon/sqlite in the engine
 * itself): drives `AvatarDelegationEngine` against (A) an in-memory fake
 * `DelegationWorldServices` with a controlled clock and (B) a real
 * `LunarServer` on a temp SQLite DB with real `ws` clients, verifying the
 * Spec 48 §3 contract:
 *
 *   1. Module hygiene — the engine imports nothing at runtime (the database
 *      contract is `import type` only): no Babylon/three/sqlite/DOM deps.
 *   2. Pure kinematics — waypoint integration never overshoots, snaps on
 *      arrival, respects the suit/buggy speed caps, and replays
 *      bit-identically (determinism).
 *   3. MINE_REGOLITH — TO_VEIN → MINING (2.5 kg/s suit laser, 5 kg ledger
 *      batches) → HAUL_TO_BASE → hopper deposit → COMPLETED; vein depletion
 *      is authoritative.
 *   4. Mining auto-repeat + dry veins — an exhausted vein is excluded and a
 *      fresh one re-targeted; a full hopper raises HOPPER_FULL; a world with
 *      no workable vein completes with `no_vein`.
 *   5. BUILD_OUT_BASE — walks the blueprint queue, consumes hopper solids
 *      (slag first) + credits all-or-nothing, installs module rows, halts on
 *      `insufficient_resources`.
 *   6. HAUL_TO_TRADING_POST — buggy assignment, capped cargo load, drive at
 *      ≤ 12 m/s, fixed 5 s sell window, exact buyback credits, auto-repeat
 *      return leg.
 *   7. MAINTAIN_BASE — perpetual patrol ring (radius 14 m, never self-
 *      completes) with periodic BASE_MAINTENANCE activity beats.
 *   8. Seamless takeover + lifecycle — pause freezes position/velocity
 *      without teleporting, `adoptAvatar` rebinds after a re-JOIN, new orders
 *      supersede, cancel terminates, boot rehydration restores RUNNING rows
 *      (avatar-unbound until the owner re-JOINs) and skips malformed rows.
 *   9. Real `LunarServer` wiring — DELEGATE persists + activates the order,
 *      the 20 Hz tick republishes delegated motion on the shared feed (a
 *      second client sees it), `MOVE { manualOverride: true }` and
 *      `TAKE_MANUAL_CONTROL` pause cleanly, DELEGATE_CANCEL terminates,
 *      completion lands in `delegated_orders` + `activity_logs` + the hopper
 *      + vein depletion, and a server restart rehydrates RUNNING orders.
 *
 * Run from `games/lunar-frontier`: npx tsx scripts/probe-spec48-phase3.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

import DatabaseManager from '../src/database';
import type { DelegatedOrderRow } from '../src/database';
import LunarServer, { DEFAULT_PORT, type VeinState } from '../src/server/LunarServer';
import { defaultStorageHopperState } from '../src/server/OfflineBaseSimulator';
import {
  AvatarDelegationEngine,
  CARGO_LOAD_CAPS,
  DELEGATION_ARRIVAL_EPSILON_M,
  DELEGATION_BUGGY_MAX_SPEED_M_S,
  DELEGATION_HOPPER_REGOLITH_CAPACITY_KG,
  DELEGATION_LEDGER_BATCH_KG,
  DELEGATION_MINE_RATE_KG_S,
  DELEGATION_SUIT_MAX_SPEED_M_S,
  MAINTENANCE_PATROL_RADIUS_M,
  TRADING_POST_POSITION,
  TRADING_POST_SELL_DURATION_S,
  computeCargoSaleCredits,
  patrolWaypointFor,
  stepAvatarTowardWaypoint,
  validateDelegationOrderShape,
  type DelegationAvatar,
  type DelegationBaseInfo,
  type DelegationBlueprint,
  type DelegationCargo,
  type DelegationEngineEvent,
  type DelegationInstallResult,
  type DelegationOrder,
  type DelegationOrderSnapshot,
  type DelegationVeinInfo,
  type DelegationWorldServices,
} from '../src/server/AvatarDelegationEngine';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const HERE = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: string): void {
  if (ok) {
    passed++;
    console.log(`  PASS  ${name}`);
  } else {
    failed++;
    console.log(`  FAIL  ${name}${detail !== undefined ? ` — ${detail}` : ''}`);
  }
}
function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const close = (a: number, b: number, tol = 1e-6): boolean => Math.abs(a - b) <= tol;

type Frame = Record<string, unknown>;
function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

// ---------------------------------------------------------------------------
// Part A — pure engine against an in-memory fake world + controlled clock
// ---------------------------------------------------------------------------

interface FakeWorld {
  bases: Map<string, DelegationBaseInfo>;
  veins: Map<string, DelegationVeinInfo>;
  hopper: { regolithKg: number; slagKg: number; cargo: DelegationCargo | null };
  credits: number;
  installed: Array<{ baseId: string; blueprint: DelegationBlueprint }>;
  ledger: Array<{ playerId: string; resourceId: string; kg: number }>;
  credited: Array<{ playerId: string; credits: number }>;
  deposits: Array<{ baseId: string; kg: number }>;
  /** When true, `installBlueprintModule` refuses (tests the halt path). */
  failInstall: boolean;
}

function makeFakeWorld(): FakeWorld {
  return {
    bases: new Map(),
    veins: new Map(),
    hopper: {
      regolithKg: 0,
      slagKg: 0,
      cargo: { foodPacks: 0, loxCylinders: 0, metalKg: 0, iceKg: 0 },
    },
    credits: 0,
    installed: [],
    ledger: [],
    credited: [],
    deposits: [],
    failInstall: false,
  };
}

function makeFakeServices(world: FakeWorld): DelegationWorldServices {
  return {
    getBase: async (baseId) => world.bases.get(baseId) ?? null,
    findNearestVein: (x, y, resource, excludeVeinIds) => {
      let best: DelegationVeinInfo | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const vein of world.veins.values()) {
        if (vein.resource !== resource) continue;
        if (vein.remaining <= 0) continue;
        if (excludeVeinIds.includes(vein.id)) continue;
        const dist = Math.hypot(vein.x - x, vein.y - y);
        if (dist < bestDist || (dist === bestDist && best !== null && vein.id < best.id)) {
          bestDist = dist;
          best = vein;
        }
      }
      return best;
    },
    getVein: (veinId) => world.veins.get(veinId) ?? null,
    extractFromVein: (veinId, kg) => {
      const vein = world.veins.get(veinId);
      if (vein === undefined) return 0;
      const amount = Math.min(Math.max(0, kg), vein.remaining);
      vein.remaining = Math.max(0, vein.remaining - amount);
      return amount;
    },
    depositRegolith: async (baseId, kg) => {
      const headroom = Math.max(0, DELEGATION_HOPPER_REGOLITH_CAPACITY_KG - world.hopper.regolithKg);
      const accepted = Math.min(Math.max(0, kg), headroom);
      world.hopper.regolithKg += accepted;
      world.deposits.push({ baseId, kg: accepted });
      return accepted;
    },
    consumeBuildResources: async (_baseId, playerId, solidsKg, credits) => {
      if (world.credits + 1e-9 < credits) return false;
      if (world.hopper.slagKg + world.hopper.regolithKg + 1e-9 < solidsKg) return false;
      world.credits -= credits;
      let remaining = solidsKg;
      const fromSlag = Math.min(remaining, world.hopper.slagKg);
      world.hopper.slagKg -= fromSlag;
      remaining -= fromSlag;
      world.hopper.regolithKg -= Math.min(remaining, world.hopper.regolithKg);
      void playerId;
      return true;
    },
    installBlueprintModule: async (baseId, blueprint): Promise<DelegationInstallResult> => {
      if (world.failInstall) return { ok: false, moduleId: null, reason: 'install_failed' };
      world.installed.push({ baseId, blueprint });
      return { ok: true, moduleId: `mod-${world.installed.length}` };
    },
    loadSurplusCargo: async (baseId) => {
      const cargo = world.hopper.cargo;
      if (cargo === null) return null;
      const loaded: DelegationCargo = {
        foodPacks: Math.min(cargo.foodPacks, CARGO_LOAD_CAPS.foodPacks),
        loxCylinders: Math.min(cargo.loxCylinders, CARGO_LOAD_CAPS.loxCylinders),
        metalKg: Math.min(cargo.metalKg, CARGO_LOAD_CAPS.metalKg),
        iceKg: Math.min(cargo.iceKg, CARGO_LOAD_CAPS.iceKg),
      };
      if (loaded.foodPacks + loaded.loxCylinders + loaded.metalKg + loaded.iceKg <= 0) return null;
      cargo.foodPacks -= loaded.foodPacks;
      cargo.loxCylinders -= loaded.loxCylinders;
      cargo.metalKg -= loaded.metalKg;
      cargo.iceKg -= loaded.iceKg;
      void baseId;
      return loaded;
    },
    creditPlayer: async (playerId, credits) => {
      world.credits += credits;
      world.credited.push({ playerId, credits });
    },
    ledgerExtraction: async (playerId, resourceId, kg) => {
      world.ledger.push({ playerId, resourceId, kg });
    },
    listActiveOrders: async () => [],
  };
}

function mkAvatar(playerId: string, x = 0, y = 0, z = 0): DelegationAvatar {
  return { playerId, x, y, z, vx: 0, vy: 0, vz: 0, mode: 'suit' };
}

function mkOrder(overrides: Partial<DelegationOrder> = {}): DelegationOrder {
  return {
    orderId: 'order-1',
    playerId: 'player-a',
    kind: 'MINE_REGOLITH',
    baseId: 'base-a',
    autoRepeat: false,
    ...overrides,
  };
}

interface EngineHarness {
  engine: AvatarDelegationEngine;
  events: DelegationEngineEvent[];
  world: FakeWorld;
  clock: { nowMs: number };
  now: number;
}

function makeHarness(): EngineHarness {
  const world = makeFakeWorld();
  const clock = { nowMs: 1_000_000 };
  const events: DelegationEngineEvent[] = [];
  const engine = new AvatarDelegationEngine(makeFakeServices(world), {
    clock: { nowMs: () => clock.nowMs },
    onEvent: (event) => {
      events.push(event);
    },
  });
  return { engine, events, world, clock, now: clock.nowMs };
}

/** Step until `pred` holds (or `maxTicks` exhaust); returns whether it held. */
async function advanceUntil(
  harness: EngineHarness,
  pred: (snapshot: DelegationOrderSnapshot) => boolean,
  orderId: string,
  maxTicks: number,
  dt = 1 / 20,
): Promise<boolean> {
  for (let i = 0; i < maxTicks; i++) {
    await harness.engine.step(dt);
    harness.clock.nowMs += dt * 1000;
    const snapshot = harness.engine.getOrder(orderId);
    if (snapshot !== null && pred(snapshot)) return true;
  }
  return false;
}

function eventsOfType<K extends DelegationEngineEvent['type']>(
  events: DelegationEngineEvent[],
  type: K,
): Array<Extract<DelegationEngineEvent, { type: K }>> {
  return events.filter((e): e is Extract<DelegationEngineEvent, { type: K }> => e.type === type);
}

async function partA(): Promise<void> {
  // -------------------------------------------------------------------------
  section('1. module hygiene (NullEngine-safe, no runtime deps)');
  // -------------------------------------------------------------------------
  {
    const engineSrc = fs.readFileSync(path.join(HERE, '..', 'src', 'server', 'AvatarDelegationEngine.ts'), 'utf8');
    check(
      'no Babylon / three / sqlite / ws runtime imports',
      !/from\s+'(@babylonjs|three|sqlite3|ws|fastify|express)/.test(engineSrc),
    );
    check('no require() calls', !/require\s*\(/.test(engineSrc));
    check('no DOM/canvas globals', !/\b(document|window|HTMLCanvasElement|OffscreenCanvas)\b/.test(engineSrc));
    // Every import statement must be type-only.
    const runtimeImports = engineSrc.match(/import\s+(?!type)[^;]*?from\s+'[^']+';/gs) ?? [];
    check('all import statements are `import type`', runtimeImports.length === 0, runtimeImports.join(' | '));
    check('shape validator exported', typeof validateDelegationOrderShape === 'function');
  }

  // -------------------------------------------------------------------------
  section('2. pure kinematics (deterministic waypoint integration)');
  // -------------------------------------------------------------------------
  {
    const avatar = mkAvatar('k');
    const leg = stepAvatarTowardWaypoint(avatar, { x: 10, y: 0, z: 0 }, DELEGATION_SUIT_MAX_SPEED_M_S, 0.5);
    check('straight-line leg advances at the requested speed', close(avatar.x, 1.5), String(avatar.x));
    check('velocity reflects the leg direction', close(avatar.vx, DELEGATION_SUIT_MAX_SPEED_M_S) && avatar.vy === 0);
    check('non-arrival reports remaining distance', close(leg.distanceRemaining, 8.5) && !leg.arrived);

    const snap = mkAvatar('k');
    const arrived = stepAvatarTowardWaypoint(snap, { x: 1, y: 0, z: 0 }, DELEGATION_SUIT_MAX_SPEED_M_S, 100);
    check('never overshoots the waypoint', snap.x === 1 && arrived.arrived, String(snap.x));
    check('arrival snaps + zeroes velocity', snap.vx === 0 && snap.vy === 0 && snap.vz === 0);

    const atTarget = mkAvatar('k', 5, 0, 0);
    const already = stepAvatarTowardWaypoint(
      atTarget,
      { x: 5 + DELEGATION_ARRIVAL_EPSILON_M / 2, y: 0, z: 0 },
      DELEGATION_SUIT_MAX_SPEED_M_S,
      0.05,
    );
    check('arrival epsilon band snaps immediately', already.arrived && atTarget.x === 5 + DELEGATION_ARRIVAL_EPSILON_M / 2);

    const buggy = mkAvatar('k');
    buggy.mode = 'buggy';
    stepAvatarTowardWaypoint(buggy, { x: 100, y: 0, z: 0 }, 50, 1);
    check(
      'buggy leg clamps to the buggy speed cap',
      close(Math.hypot(buggy.vx, buggy.vy, buggy.vz), DELEGATION_BUGGY_MAX_SPEED_M_S),
      String(Math.hypot(buggy.vx, buggy.vy, buggy.vz)),
    );
    const suiter = mkAvatar('k');
    stepAvatarTowardWaypoint(suiter, { x: 100, y: 0, z: 0 }, 50, 1);
    check(
      'suit leg clamps to the suit speed cap',
      close(Math.hypot(suiter.vx, suiter.vy, suiter.vz), DELEGATION_SUIT_MAX_SPEED_M_S),
    );

    const idle = mkAvatar('k', 2, 3, 1);
    const noDt = stepAvatarTowardWaypoint(idle, { x: 9, y: 3, z: 1 }, DELEGATION_SUIT_MAX_SPEED_M_S, 0);
    check('zero dt makes no progress', idle.x === 2 && !noDt.arrived);

    // Determinism: identical inputs replay bit-identically.
    const runA = mkAvatar('d');
    const runB = mkAvatar('d');
    for (let i = 0; i < 250; i++) {
      stepAvatarTowardWaypoint(runA, { x: 30, y: -12, z: 0 }, DELEGATION_SUIT_MAX_SPEED_M_S, 1 / 20);
      stepAvatarTowardWaypoint(runB, { x: 30, y: -12, z: 0 }, DELEGATION_SUIT_MAX_SPEED_M_S, 1 / 20);
    }
    check(
      'repeated runs replay bit-identically',
      Object.is(runA.x, runB.x) && Object.is(runA.y, runB.y) && Object.is(runA.z, runB.z) && Object.is(runA.vx, runB.vx),
    );
  }

  // -------------------------------------------------------------------------
  section('3. MINE_REGOLITH full loop (TO_VEIN → MINING → HAUL_TO_BASE)');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    h.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h.world.veins.set('vein-r1', { id: 'vein-r1', resource: 'regolith', x: 30, y: 0, z: 0, remaining: 500 });
    const avatar = mkAvatar('player-a');

    const issued = await h.engine.issueOrder(mkOrder({ targetAmountKg: 20 }), avatar);
    check('issueOrder activates the order', issued.ok && issued.order.status === 'RUNNING');
    check('initial phase is TO_VEIN', issued.ok && issued.order.phase === 'TO_VEIN');
    check('mining orders bound in the suit', avatar.mode === 'suit');
    check('order_started event fired', eventsOfType(h.events, 'order_started').length === 1);

    const reachedVein = await advanceUntil(
      h,
      (s) => s.phase === 'MINING',
      'order-1',
      400,
    );
    check('avatar walks to the vein and switches to MINING', reachedVein);
    check('avatar stands on the vein', close(avatar.x, 30, 0.06) && close(avatar.y, 0, 0.06), `(${avatar.x}, ${avatar.y})`);

    // One tick of mining extracts exactly rate × dt.
    const minedBeforeTick = h.engine.getOrder('order-1')?.minedKg ?? -1;
    await h.engine.step(1 / 20);
    const minedAfterTick = h.engine.getOrder('order-1')?.minedKg ?? -2;
    check(
      'suit laser extracts at the tuned rate per tick',
      close(minedAfterTick - minedBeforeTick, DELEGATION_MINE_RATE_KG_S / 20, 1e-9),
      String(minedAfterTick - minedBeforeTick),
    );
    h.clock.nowMs += 50;

    // 20 kg at 2.5 kg/s = 8 s = 160 ticks + 1 transition tick.
    const reachedHaul = await advanceUntil(h, (s) => s.phase === 'HAUL_TO_BASE', 'order-1', 200);
    check('mining reaches the target mass then hauls', reachedHaul);
    const snapshot = h.engine.getOrder('order-1');
    check('mined exactly the target mass', snapshot !== null && close(snapshot.minedKg, 20), String(snapshot?.minedKg));
    check('vein pool depleted by the mined mass', close(h.world.veins.get('vein-r1')?.remaining ?? -1, 480));

    const ledgerEvents = eventsOfType(h.events, 'mining_ledger');
    check(
      `ledger batches at ${DELEGATION_LEDGER_BATCH_KG} kg (4 × 5 kg)`,
      ledgerEvents.length === 4 && ledgerEvents.every((e) => close(e.kg, DELEGATION_LEDGER_BATCH_KG)),
      ledgerEvents.map((e) => e.kg).join(','),
    );
    check(
      'ledger events carry the resource + player',
      ledgerEvents.every((e) => e.playerId === 'player-a' && e.resourceId === 'regolith'),
    );

    const completed = await advanceUntil(h, (s) => s.status === 'COMPLETED', 'order-1', 400);
    check('haul leg deposits and completes the order', completed);
    const final = h.engine.getOrder('order-1');
    check('hopper received the mined mass', close(h.world.hopper.regolithKg, 20), String(h.world.hopper.regolithKg));
    check(
      'completion result records the deposit',
      final !== null && final.progress === 1,
      String(final?.progress),
    );
    const completedEvents = eventsOfType(h.events, 'order_completed');
    check('order_completed event fired once', completedEvents.length === 1);
    check(
      'completion result carries depositedKg',
      completedEvents[0] !== undefined && close(completedEvents[0].result.depositedKg, 20),
    );
    const activity = eventsOfType(h.events, 'activity');
    check(
      'ORDER_COMPLETED activity feeds the offline briefing',
      activity.some((e) => e.eventType === 'ORDER_COMPLETED' && e.baseId === 'base-a'),
    );
    check('avatar velocity zeroed at completion', avatar.vx === 0 && avatar.vy === 0 && avatar.vz === 0);
  }

  // -------------------------------------------------------------------------
  section('4. mining auto-repeat, dry-vein exclusion, hopper full, no_vein');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    h.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    // Near vein runs dry (10 kg); the far vein (25 m) is the re-target.
    h.world.veins.set('vein-dry', { id: 'vein-dry', resource: 'regolith', x: 20, y: 0, z: 0, remaining: 10 });
    h.world.veins.set('vein-b', { id: 'vein-b', resource: 'regolith', x: 45, y: 0, z: 0, remaining: 500 });
    const avatar = mkAvatar('player-a');

    const issued = await h.engine.issueOrder(
      mkOrder({ targetAmountKg: 100, autoRepeat: true }),
      avatar,
    );
    check('auto-repeat order issued', issued.ok);

    // Mine the 10 kg dry vein → haul → restart on a fresh vein.
    const hauled = await advanceUntil(h, (s) => s.phase === 'HAUL_TO_BASE', 'order-1', 1_000);
    check('dry vein triggers an early haul', hauled);
    check(
      'only the dry vein mass was mined before the switch',
      (h.engine.getOrder('order-1')?.minedKg ?? -1) <= 10 + 1e-9,
      String(h.engine.getOrder('order-1')?.minedKg),
    );
    const restarted = await advanceUntil(
      h,
      (s) => s.phase === 'TO_VEIN' && eventsOfType(h.events, 'order_restarted').length > 0,
      'order-1',
      1_000,
    );
    check('auto-repeat deposits then re-targets a fresh vein', restarted);
    check('dry vein excluded from re-targeting', h.world.veins.get('vein-dry')?.remaining === 0);

    // Mine ~10 kg from vein-b, then fill the hopper to force HOPPER_FULL.
    h.world.hopper.regolithKg = DELEGATION_HOPPER_REGOLITH_CAPACITY_KG - 4;
    const minedAgain = await advanceUntil(h, (s) => s.phase === 'HAUL_TO_BASE', 'order-1', 2_000);
    check('re-targeted vein mined again', minedAgain);
    const hopped = await advanceUntil(
      h,
      () => eventsOfType(h.events, 'activity').some((e) => e.eventType === 'HOPPER_FULL'),
      'order-1',
      1_000,
    );
    check('full hopper raises a HOPPER_FULL activity event', hopped);
    check(
      'hopper clamps at its capacity',
      close(h.world.hopper.regolithKg, DELEGATION_HOPPER_REGOLITH_CAPACITY_KG, 1e-6),
      String(h.world.hopper.regolithKg),
    );
    h.engine.cancelPlayerOrders('player-a', 'probe_done');

    // No workable vein anywhere → immediate no_vein completion.
    const h2 = makeHarness();
    h2.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h2.world.veins.set('vein-gone', { id: 'vein-gone', resource: 'regolith', x: 5, y: 0, z: 0, remaining: 0 });
    const issued2 = await h2.engine.issueOrder(mkOrder({ orderId: 'order-2' }), mkAvatar('player-a'));
    check('order issued over an exhausted world', issued2.ok);
    const noVein = await advanceUntil(h2, (s) => s.status === 'COMPLETED', 'order-2', 10);
    check('no workable vein completes with no_vein', noVein);
    const noVeinEvents = eventsOfType(h2.events, 'order_completed');
    check(
      'no_vein reason recorded',
      noVeinEvents[0] !== undefined && noVeinEvents[0].result.reason === 'no_vein',
      String(noVeinEvents[0]?.result.reason),
    );
  }

  // -------------------------------------------------------------------------
  section('5. BUILD_OUT_BASE (blueprint queue, costs, halt paths)');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    h.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h.world.hopper.slagKg = 100;
    h.world.hopper.regolithKg = 200;
    h.world.credits = 1_000;
    const avatar = mkAvatar('player-a');

    const issued = await h.engine.issueOrder(
      mkOrder({
        kind: 'BUILD_OUT_BASE',
        blueprintQueue: [
          { kind: 'solar_array', x: 10, y: 0, z: 0 },
          { kind: 'battery_vault', x: 20, y: 0, z: 0 },
        ],
      }),
      avatar,
    );
    check('build order issued', issued.ok && issued.order.phase === 'TO_MODULE');

    const built = await advanceUntil(h, (s) => s.status === 'COMPLETED', 'order-1', 1_000);
    check('both blueprint modules installed', built && (h.engine.getOrder('order-1')?.progress ?? 0) === 1);
    check('service received both installs', h.world.installed.length === 2);
    check(
      'first module consumed solar_array cost (40 solids, 120 credits)',
      close(h.world.credits, 1_000 - 120 - 180),
      String(h.world.credits),
    );
    check('slag drawn first, regolith untouched', close(h.world.hopper.slagKg, 0) && close(h.world.hopper.regolithKg, 200));
    const builtActivity = eventsOfType(h.events, 'activity').filter((e) => e.eventType === 'MODULE_BUILT');
    check('MODULE_BUILT activity per module', builtActivity.length === 2);

    // Insufficient credits → halt with a reason.
    const h2 = makeHarness();
    h2.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h2.world.hopper.slagKg = 500;
    h2.world.credits = 50;
    await h2.engine.issueOrder(
      mkOrder({ orderId: 'order-2', kind: 'BUILD_OUT_BASE', blueprintQueue: [{ kind: 'solar_array', x: 5, y: 0, z: 0 }] }),
      mkAvatar('player-a'),
    );
    const halted = await advanceUntil(h2, (s) => s.status === 'COMPLETED', 'order-2', 400);
    const haltEvents = eventsOfType(h2.events, 'order_completed');
    check(
      'insufficient credits halts the queue with insufficient_resources',
      halted && haltEvents[0] !== undefined && haltEvents[0].result.reason === 'insufficient_resources',
      String(haltEvents[0]?.result.reason),
    );

    // Install failure → halt carrying the service reason.
    const h3 = makeHarness();
    h3.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h3.world.hopper.slagKg = 500;
    h3.world.credits = 5_000;
    h3.world.failInstall = true;
    await h3.engine.issueOrder(
      mkOrder({ orderId: 'order-3', kind: 'BUILD_OUT_BASE', blueprintQueue: [{ kind: 'solar_array', x: 5, y: 0, z: 0 }] }),
      mkAvatar('player-a'),
    );
    const haltedInstall = await advanceUntil(h3, (s) => s.status === 'COMPLETED', 'order-3', 400);
    const installEvents = eventsOfType(h3.events, 'order_completed');
    check(
      'install failure halts the queue carrying the reason',
      haltedInstall && installEvents[0] !== undefined && installEvents[0].result.reason === 'install_failed',
      String(installEvents[0]?.result.reason),
    );
  }

  // -------------------------------------------------------------------------
  section('6. HAUL_TO_TRADING_POST (buggy drive, sell window, buyback)');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    h.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h.world.hopper.cargo = { foodPacks: 6, loxCylinders: 3, metalKg: 50, iceKg: 70 };
    const avatar = mkAvatar('player-a');

    const issued = await h.engine.issueOrder(mkOrder({ kind: 'HAUL_TO_TRADING_POST' }), avatar);
    check('haul order issues in buggy mode', issued.ok && avatar.mode === 'buggy');
    check('initial phase loads cargo', issued.ok && issued.order.phase === 'LOADING_CARGO');

    const selling = await advanceUntil(h, (s) => s.phase === 'SELLING', 'order-1', 2_000);
    check('buggy drives to the trading post', selling);
    check(
      'avatar parks at the trading post anchor',
      close(avatar.x, TRADING_POST_POSITION.x, 0.06) && close(avatar.y, TRADING_POST_POSITION.y, 0.06),
      `(${avatar.x}, ${avatar.y})`,
    );
    check(
      'cargo load respects per-run caps',
      h.world.installed.length === 0 &&
        close(h.world.hopper.cargo.foodPacks, 6 - Math.min(6, CARGO_LOAD_CAPS.foodPacks)) &&
        close(h.world.hopper.cargo.metalKg, 50 - CARGO_LOAD_CAPS.metalKg),
      JSON.stringify(h.world.hopper.cargo),
    );

    // The sell window must last exactly the tuned unload duration.
    let sellTicks = 0;
    let sold = false;
    while (sellTicks < 400) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
      sellTicks += 1;
      const mid = h.engine.getOrder('order-1');
      if (mid !== null && mid.status === 'COMPLETED') {
        sold = true;
        break;
      }
    }
    check('sell window completes the run', sold);
    const sellSeconds = sellTicks / 20;
    check(
      `unload window lasts the tuned ${TRADING_POST_SELL_DURATION_S} s`,
      sellSeconds >= TRADING_POST_SELL_DURATION_S - 0.05 && sellSeconds <= TRADING_POST_SELL_DURATION_S + 0.1,
      String(sellSeconds),
    );
    // Buyback price applies to the *loaded* cargo (available ∩ caps).
    const expectedCredits = computeCargoSaleCredits({
      foodPacks: Math.min(6, CARGO_LOAD_CAPS.foodPacks),
      loxCylinders: Math.min(3, CARGO_LOAD_CAPS.loxCylinders),
      metalKg: Math.min(50, CARGO_LOAD_CAPS.metalKg),
      iceKg: Math.min(70, CARGO_LOAD_CAPS.iceKg),
    });
    check(
      `buyback credits exact (${expectedCredits})`,
      h.world.credited.length === 1 && h.world.credited[0]?.credits === expectedCredits,
      JSON.stringify(h.world.credited),
    );
    const soldEvents = eventsOfType(h.events, 'haul_sold');
    check('haul_sold receipt event fired', soldEvents.length === 1 && soldEvents[0]?.creditsEarned === expectedCredits);

    // Auto-repeat: return to base, reload, then stop. Seed enough cargo for
    // two capped loads (8 food each) so the second load still succeeds.
    const h2 = makeHarness();
    h2.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h2.world.hopper.cargo = { foodPacks: 20, loxCylinders: 0, metalKg: 0, iceKg: 0 };
    await h2.engine.issueOrder(
      mkOrder({ orderId: 'order-2', kind: 'HAUL_TO_TRADING_POST', autoRepeat: true }),
      mkAvatar('player-a'),
    );
    // First load takes 8 (12 left); after the sale + return leg the second
    // load takes 8 more, leaving exactly 4 in the hopper.
    const returned = await advanceUntil(
      h2,
      () => (h2.world.hopper.cargo?.foodPacks ?? -1) === 20 - 2 * CARGO_LOAD_CAPS.foodPacks,
      'order-2',
      3_000,
    );
    check('auto-repeat haul returns to base and reloads', returned);
    check(
      'second cargo load drew from the remaining hopper stock',
      close(h2.world.hopper.cargo?.foodPacks ?? -1, 4),
      String(h2.world.hopper.cargo?.foodPacks),
    );
    h2.engine.cancelPlayerOrders('player-a', 'probe_done');

    // Empty hopper → no_surplus completion.
    const h3 = makeHarness();
    h3.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h3.world.hopper.cargo = { foodPacks: 0, loxCylinders: 0, metalKg: 0, iceKg: 0 };
    await h3.engine.issueOrder(
      mkOrder({ orderId: 'order-3', kind: 'HAUL_TO_TRADING_POST' }),
      mkAvatar('player-a'),
    );
    const noSurplus = await advanceUntil(h3, (s) => s.status === 'COMPLETED', 'order-3', 10);
    const surplusEvents = eventsOfType(h3.events, 'order_completed');
    check(
      'empty hopper completes with no_surplus',
      noSurplus && surplusEvents[0] !== undefined && surplusEvents[0].result.reason === 'no_surplus',
      String(surplusEvents[0]?.result.reason),
    );
  }

  // -------------------------------------------------------------------------
  section('7. MAINTAIN_BASE (perpetual patrol ring + maintenance beats)');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    const base = { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 10, y: -5, z: 0 };
    h.world.bases.set('base-a', base);
    const avatar = mkAvatar('player-a', base.x, base.y, base.z);

    const issued = await h.engine.issueOrder(mkOrder({ kind: 'MAINTAIN_BASE' }), avatar);
    check('maintenance order issues into PATROLLING', issued.ok && issued.order.phase === 'PATROLLING');

    const wp0 = patrolWaypointFor(base, 0);
    const reached = await advanceUntil(
      h,
      () => Math.hypot(avatar.x - wp0.x, avatar.y - wp0.y) <= DELEGATION_ARRIVAL_EPSILON_M + 1e-6,
      'order-1',
      400,
    );
    check('avatar walks the first patrol ring waypoint', reached, `(${avatar.x}, ${avatar.y})`);
    check('patrol radius matches the tuning constant', close(MAINTENANCE_PATROL_RADIUS_M, 14));

    // 100 s of patrol: stays on the ring, never self-completes.
    let onRing = true;
    for (let i = 0; i < 2_000; i++) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
      const dist = Math.hypot(avatar.x - base.x, avatar.y - base.y);
      if (dist > MAINTENANCE_PATROL_RADIUS_M + 0.06) onRing = false;
    }
    const patrolSnapshot = h.engine.getOrder('order-1');
    check('patrol stays within the ring radius', onRing);
    check('patrol order never self-completes', patrolSnapshot !== null && patrolSnapshot.status === 'RUNNING');
    check(
      'patrol progress stays within [0, 1)',
      patrolSnapshot !== null && patrolSnapshot.progress >= 0 && patrolSnapshot.progress < 1,
      String(patrolSnapshot?.progress),
    );

    // Cross the 120 s report interval → BASE_MAINTENANCE beat.
    h.clock.nowMs += 130_000;
    await h.engine.step(1 / 20);
    const beats = eventsOfType(h.events, 'activity').filter((e) => e.eventType === 'BASE_MAINTENANCE');
    check('periodic BASE_MAINTENANCE beat emitted', beats.length >= 1);
    check(
      'beat delta records completed laps',
      beats[0] !== undefined && typeof beats[0].delta['patrolLaps'] === 'number' && (beats[0].delta['patrolLaps'] as number) >= 1,
      JSON.stringify(beats[0]?.delta),
    );
  }

  // -------------------------------------------------------------------------
  section('8. seamless takeover, supersede, cancel, rehydration');
  // -------------------------------------------------------------------------
  {
    const h = makeHarness();
    h.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    h.world.veins.set('vein-r1', { id: 'vein-r1', resource: 'regolith', x: 30, y: 0, z: 0, remaining: 500 });
    const avatar = mkAvatar('player-a');
    await h.engine.issueOrder(mkOrder(), avatar);
    for (let i = 0; i < 20; i++) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
    }
    const movedX = avatar.x;
    check('avatar is moving under delegation', movedX > 0.5, String(movedX));

    // Pause: position preserved, velocity zeroed, no further motion.
    const paused = h.engine.pausePlayerOrders('player-a');
    check('pausePlayerOrders pauses the open order', paused.length === 1 && paused[0]?.status === 'PAUSED');
    check('pause does not teleport the avatar', close(avatar.x, movedX), String(avatar.x));
    check('pause zeroes velocity', avatar.vx === 0 && avatar.vy === 0 && avatar.vz === 0);
    for (let i = 0; i < 40; i++) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
    }
    check('PAUSED orders do not step', close(avatar.x, movedX), String(avatar.x));
    check('order_paused event fired', eventsOfType(h.events, 'order_paused').length === 1);

    // adoptAvatar rebinds a fresh PlayerSimState (re-JOIN continuity): a
    // RUNNING delegation keeps driving the *new* avatar object from its
    // exact delegated position.
    const resumeOrder = await h.engine.issueOrder(mkOrder({ orderId: 'order-resume', targetAmountKg: 50 }), avatar);
    check('resume-test order issued', resumeOrder.ok);
    for (let i = 0; i < 10; i++) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
    }
    const preRebindX = avatar.x;
    check('order is moving before the rebind', preRebindX > 0.5, String(preRebindX));
    const fresh = mkAvatar('player-a', avatar.x, avatar.y, avatar.z);
    const rebound = h.engine.adoptAvatar('player-a', fresh);
    check('adoptAvatar rebinds the open order', rebound === 1);
    for (let i = 0; i < 20; i++) {
      await h.engine.step(1 / 20);
      h.clock.nowMs += 50;
    }
    check(
      'RUNNING delegation resumes on the rebound avatar (no teleport)',
      fresh.x > preRebindX + 0.5 && close(avatar.x, preRebindX),
      `fresh=${fresh.x} stale=${avatar.x} pre=${preRebindX}`,
    );

    // Supersede: a new order cancels the previous one.
    const cancelledBefore = eventsOfType(h.events, 'order_cancelled').length;
    const superseded = await h.engine.issueOrder(mkOrder({ orderId: 'order-2', targetAmountKg: 5 }), avatar);
    check('replacement order issues', superseded.ok);
    const cancelledEvents = eventsOfType(h.events, 'order_cancelled');
    const latestCancel = cancelledEvents[cancelledEvents.length - 1];
    check(
      'previous order superseded (CANCELLED)',
      cancelledEvents.length === cancelledBefore + 1 && latestCancel?.reason === 'superseded',
      `count=${cancelledEvents.length} reason=${String(latestCancel?.reason)}`,
    );
    check('only one open order remains', h.engine.listOrders('player-a').filter((o) => o.status === 'RUNNING').length === 1);

    // Cancel terminates everything.
    const cancelled = h.engine.cancelPlayerOrders('player-a', 'probe_cancel');
    check('cancelPlayerOrders cancels the open order', cancelled.length === 1 && cancelled[0]?.status === 'CANCELLED');
    check('no active orders after cancel', !h.engine.hasActiveOrder('player-a'));

    // Boot rehydration: valid rows restore avatar-unbound; malformed skip.
    const h2 = makeHarness();
    h2.world.bases.set('base-a', { baseId: 'base-a', ownerId: 'player-a', name: 'Probe', x: 0, y: 0, z: 0 });
    const validOrder = mkOrder({ orderId: 'order-live', playerId: 'player-a' });
    const rows: DelegatedOrderRow[] = [
      {
        order_id: 'order-live',
        player_id: 'player-a',
        unit_id: '',
        kind: 'MINE_REGOLITH',
        params_json: JSON.stringify(validOrder),
        status: 'RUNNING',
        progress: 0.2,
        created_at: 1,
        updated_at: 2,
      },
      {
        order_id: 'order-bad-json',
        player_id: 'player-a',
        unit_id: '',
        kind: 'MINE_REGOLITH',
        params_json: '{not json',
        status: 'RUNNING',
        progress: 0,
        created_at: 1,
        updated_at: 2,
      },
      {
        order_id: 'order-mismatch',
        player_id: 'player-a',
        unit_id: '',
        kind: 'MINE_REGOLITH',
        params_json: JSON.stringify(mkOrder({ orderId: 'other-id', playerId: 'player-a' })),
        status: 'RUNNING',
        progress: 0,
        created_at: 1,
        updated_at: 2,
      },
    ];
    const services2 = makeFakeServices(h2.world);
    (services2 as { listActiveOrders(): Promise<DelegatedOrderRow[]> }).listActiveOrders = async () => rows;
    const engine2 = new AvatarDelegationEngine(services2, { clock: { nowMs: () => h2.clock.nowMs } });
    const restored = await engine2.rehydrateActiveOrders();
    check('rehydration restores only the valid RUNNING row', restored === 1, String(restored));
    const rehydrated = engine2.getOrder('order-live');
    check('rehydrated order is RUNNING', rehydrated !== null && rehydrated.status === 'RUNNING');
    check('rehydrated order waits avatar-unbound', engine2.activeAvatarFor('player-a') === null);
    const bindAvatar = mkAvatar('player-a');
    engine2.adoptAvatar('player-a', bindAvatar);
    check('owner re-JOIN binds the rehydrated order', engine2.activeAvatarFor('player-a') !== null);

    // Shape validator rejects malformed blobs.
    check('validator accepts a well-formed order', validateDelegationOrderShape(validOrder));
    check('validator rejects a missing autoRepeat', !validateDelegationOrderShape({ ...validOrder, autoRepeat: undefined }));
    check('validator rejects an unknown kind', !validateDelegationOrderShape({ ...validOrder, kind: 'FLY_TO_MOON' }));
  }
}

// ---------------------------------------------------------------------------
// Part B — real LunarServer wiring over ws
// ---------------------------------------------------------------------------

const PLAYER_ID = 'player-48p3';
const PLAYER_USERNAME = 'alice48p3';
const BASE_ID = 'base-48p3';
const VEIN_ID = 'vein-regolith-900';

function mkProbeVein(): VeinState {
  return {
    id: VEIN_ID,
    resource: 'regolith',
    x: 25,
    y: 0,
    z: 0,
    capacity: 500,
    remaining: 500,
    regenPerSecond: 0,
  };
}

function openSocket(ws: WebSocket): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ws.readyState === WebSocket.OPEN) {
      resolve();
      return;
    }
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

class FrameSink {
  readonly frames: Frame[] = [];
  constructor(ws: WebSocket) {
    ws.on('message', (raw: Buffer) => {
      try {
        this.frames.push(JSON.parse(String(raw)) as Frame);
      } catch {
        /* non-JSON frames are not expected */
      }
    });
  }

  async waitFor(
    type: string,
    timeoutMs = 15_000,
    pred?: (frame: Frame) => boolean,
    fromIndex = 0,
  ): Promise<Frame | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = this.frames
        .slice(fromIndex)
        .find((f) => f['type'] === type && (pred === undefined || pred(f)));
      if (hit !== undefined) return hit;
      await sleep(20);
    }
    return null;
  }

  /**
   * Newest known position for `playerId`, accumulating individual fields
   * across tick DELTA frames (the 20 Hz tick only carries changed fields,
   * so a single frame may hold only `x` while `y`/`z` stay constant).
   */
  positionFor(playerId: string): { x: number; y: number; z: number } | null {
    let pos: { x: number; y: number; z: number } | null = null;
    for (const f of this.frames) {
      if (f['type'] !== 'tick') continue;
      const players = f['players'];
      if (!Array.isArray(players)) continue;
      for (const entry of players) {
        const rec = asRec(entry);
        if (rec === null || rec['id'] !== playerId) continue;
        const axes = ['x', 'y', 'z'] as const;
        if (axes.every((a) => typeof rec[a] === 'number')) {
          pos = { x: rec['x'] as number, y: rec['y'] as number, z: rec['z'] as number };
        } else if (pos !== null) {
          for (const a of axes) {
            if (typeof rec[a] === 'number') pos[a] = rec[a] as number;
          }
        }
      }
    }
    return pos;
  }

  /** True when any tick delta for `playerId` moved the avatar since `fromIndex`. */
  movedSince(playerId: string, fromIndex: number, maxSpeed: number): boolean {
    for (let i = fromIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f === undefined || f['type'] !== 'tick') continue;
      const players = f['players'];
      if (!Array.isArray(players)) continue;
      for (const entry of players) {
        const rec = asRec(entry);
        if (rec === null || rec['id'] !== playerId) continue;
        if (typeof rec['x'] === 'number' || typeof rec['y'] === 'number' || typeof rec['z'] === 'number') {
          const speed = Math.hypot(
            typeof rec['vx'] === 'number' ? (rec['vx'] as number) : 0,
            typeof rec['vy'] === 'number' ? (rec['vy'] as number) : 0,
            typeof rec['vz'] === 'number' ? (rec['vz'] as number) : 0,
          );
          if (speed > maxSpeed + 1e-6) return false; // traversal-invalid delta
          return true;
        }
      }
    }
    return false;
  }
}

/** The wire envelope: `{ type, payload: {...} }` (see `onSocketMessage`). */
function sendFrame(ws: WebSocket, type: string, payload: Record<string, unknown> = {}): void {
  ws.send(JSON.stringify({ type, payload }));
}

async function partB(): Promise<void> {
  const DB_PATH = './.probe-spec48-p3.db';
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  // Seed player + base + hopper before the server boots (JOIN logs in by
  // username; the base ownership check then passes without racey writes).
  const seedDb = new DatabaseManager(DB_PATH);
  await seedDb.initialize();
  await seedDb.createPlayer({
    id: PLAYER_ID,
    username: PLAYER_USERNAME,
    faction: 'esa',
    credits: 2_000,
    role: 'surveyor',
  });
  await seedDb.createPlayer({
    id: 'player-other-48p3',
    username: 'bob48p3',
    faction: 'esa',
    credits: 0,
    role: 'surveyor',
  });
  await seedDb.createBase({
    base_id: BASE_ID,
    owner_id: PLAYER_ID,
    name: 'Probe Colony',
    x: 0,
    y: 0,
    z: 0,
    created_at: Date.now(),
  });
  await seedDb.createBase({
    base_id: 'base-other-48p3',
    owner_id: 'player-other-48p3',
    name: 'Other Colony',
    x: 50,
    y: 50,
    z: 0,
  });
  await seedDb.createBaseModule({
    module_id: 'mod-hopper-48p3',
    base_id: BASE_ID,
    kind: 'storage_hopper',
    tier: 1,
    x: 0,
    y: 0,
    z: 0,
    state_json: JSON.stringify({
      ...defaultStorageHopperState(),
      regolithKg: 300,
      foodPacks: 3,
      loxCylinders: 1,
      metalKg: 5,
      iceKg: 10,
    }),
    last_sim_ts: Date.now(),
  });
  await seedDb.close();

  const port = DEFAULT_PORT + 750; // reserved for the Spec 48 Phase 3 probe
  const server = new LunarServer({
    port,
    dbPath: DB_PATH,
    marketSyncIntervalSeconds: 0,
    baseSimIntervalSeconds: 0, // keep the hopper untouched by the 1 Hz sim
    veins: [mkProbeVein()],
  });
  await server.start();

  const readDb = new DatabaseManager(DB_PATH);
  await readDb.initialize();

  const wsA = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await openSocket(wsA);
  const sinkA = new FrameSink(wsA);
  sendFrame(wsA, 'JOIN', { username: PLAYER_USERNAME, faction: 'esa', role: 'surveyor' });
  let wsB: WebSocket | null = null;
  let wsC: WebSocket | null = null;

  try {
    // -- 9. welcome payload carries delegation state -------------------------
    section('9. welcome: delegations + offlineSummary + injected vein');
    const welcome = await sinkA.waitFor('welcome', 8_000);
    check('welcome received', welcome !== null);
    const welcomePlayer = asRec(welcome?.['player']);
    check('logged in as the seeded player', welcomePlayer?.['id'] === PLAYER_ID);
    check(
      'welcome.delegations empty for a fresh player',
      Array.isArray(welcome?.['delegations']) && (welcome?.['delegations'] as unknown[]).length === 0,
    );
    const summary = asRec(welcome?.['offlineSummary']);
    const totals = asRec(summary?.['totals']);
    check(
      'welcome.offlineSummary carries briefing totals',
      summary !== null &&
        totals !== null &&
        typeof totals['regolithMinedKg'] === 'number' &&
        typeof totals['modulesBuilt'] === 'number' &&
        typeof totals['creditsEarned'] === 'number',
    );
    const welcomeVeins = Array.isArray(welcome?.['veins']) ? (welcome['veins'] as unknown[]) : [];
    const injectedVein = welcomeVeins.map(asRec).find((v) => v !== null && v['id'] === VEIN_ID);
    check('injected vein registry served in welcome', injectedVein !== undefined);

    // -- 10. DELEGATE validation ---------------------------------------------
    section('10. DELEGATE frame validation');
    sendFrame(wsA, 'DELEGATE', { kind: 'MINE_REGOLITH', base_id: 'no-such-base' });
    const errUnknown = await sinkA.waitFor('error', 5_000, (f) => f['code'] === 'unknown_base');
    check('unknown base_id rejected', errUnknown !== null);
    sendFrame(wsA, 'DELEGATE', { kind: 'MINE_REGOLITH', base_id: 'base-other-48p3' });
    const errOwner = await sinkA.waitFor('error', 5_000, (f) => f['code'] === 'not_base_owner');
    check("someone else's base rejected", errOwner !== null);
    sendFrame(wsA, 'DELEGATE', { kind: 'FLY_TO_MOON', base_id: BASE_ID });
    const errKind = await sinkA.waitFor('error', 5_000, (f) => f['code'] === 'bad_delegation');
    check('unknown order kind rejected', errKind !== null);

    // -- 11. delegated motion on the shared 20 Hz feed ------------------------
    section('11. DELEGATE MINE_REGOLITH drives the avatar on the shared feed');
    const markBeforeDelegate = sinkA.frames.length;
    sendFrame(wsA, 'DELEGATE', {
      kind: 'MINE_REGOLITH',
      base_id: BASE_ID,
      target_amount_kg: 25,
    });
    const issuedFrame = await sinkA.waitFor('delegation_issued', 8_000);
    check('delegation_issued ack received', issuedFrame !== null);
    const issuedDelegation = asRec(issuedFrame?.['delegation']);
    const orderId = typeof issuedDelegation?.['order_id'] === 'string' ? issuedDelegation['order_id'] : '';
    check('ack carries the order id', orderId.length > 0);
    check('ack row starts RUNNING', issuedDelegation?.['status'] === 'RUNNING');

    // The avatar must start moving without any MOVE frame.
    await sleep(1_500);
    check(
      'delegated avatar moves on the 20 Hz tick without client input',
      sinkA.movedSince(PLAYER_ID, markBeforeDelegate, DELEGATION_SUIT_MAX_SPEED_M_S),
    );
    const posAfterStart = sinkA.positionFor(PLAYER_ID);
    check('delegated position visible in tick deltas', posAfterStart !== null && posAfterStart.x > 0.5, JSON.stringify(posAfterStart));

    // A second client sees the delegated avatar (shared multiplayer visibility).
    wsB = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await openSocket(wsB);
    const sinkB = new FrameSink(wsB);
    sendFrame(wsB, 'JOIN', { username: 'carol48p3', faction: 'esa', role: 'observer' });
    await sinkB.waitFor('welcome', 8_000);
    const markB = sinkB.frames.length;
    await sleep(1_500);
    let observerSeesDelegated = false;
    for (let i = markB; i < sinkB.frames.length; i++) {
      const f = sinkB.frames[i];
      if (f === undefined || f['type'] !== 'tick') continue;
      const players = f['players'];
      if (!Array.isArray(players)) continue;
      if (players.some((p) => asRec(p)?.['id'] === PLAYER_ID)) observerSeesDelegated = true;
    }
    check('second client receives the delegated avatar in tick deltas', observerSeesDelegated);

    // -- 12. completion: hopper, vein, orders, activity -----------------------
    section('12. mining completion lands in DB, hopper, vein + activity feed');
    const completedFrame = await sinkA.waitFor(
      'delegation_updated',
      120_000,
      (f) => {
        const d = asRec(f['delegation']);
        return d !== null && d['order_id'] === orderId && d['status'] === 'COMPLETED';
      },
    );
    check('delegation_updated COMPLETED broadcast received', completedFrame !== null);

    const orders = await readDb.listDelegatedOrders(PLAYER_ID);
    const orderRow = orders.find((o) => o.order_id === orderId);
    check('delegated_orders row persisted', orderRow !== undefined);
    check('row finished COMPLETED', orderRow?.status === 'COMPLETED', String(orderRow?.status));
    check('row progress reached 1', orderRow !== undefined && close(orderRow.progress, 1, 1e-6), String(orderRow?.progress));

    const modules = await readDb.listBaseModules(BASE_ID);
    const hopperRow = modules.find((m) => m.kind === 'storage_hopper');
    let hopperRegolith = -1;
    if (hopperRow !== undefined) {
      try {
        const parsed = JSON.parse(hopperRow.state_json) as { regolithKg?: number };
        hopperRegolith = typeof parsed.regolithKg === 'number' ? parsed.regolithKg : -1;
      } catch {
        /* corrupt state → assertion below fails */
      }
    }
    check(
      'hopper regolith grew by the mined 25 kg (300 → 325)',
      close(hopperRegolith, 325, 0.5),
      String(hopperRegolith),
    );

    // Vein depletion: re-JOIN as a fresh observer and read the registry.
    wsC = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await openSocket(wsC);
    const sinkC = new FrameSink(wsC);
    sendFrame(wsC, 'JOIN', { username: 'dave48p3', faction: 'esa', role: 'observer' });
    const welcomeC = await sinkC.waitFor('welcome', 8_000);
    const veinsC = Array.isArray(welcomeC?.['veins']) ? (welcomeC['veins'] as unknown[]) : [];
    const veinRow = veinsC.map(asRec).find((v) => v !== null && v['id'] === VEIN_ID);
    check(
      'vein pool depleted by the delegated mining (500 → 475)',
      veinRow !== null &&
        veinRow !== undefined &&
        typeof veinRow['remaining'] === 'number' &&
        close(veinRow['remaining'], 475, 0.5),
      String(veinRow?.['remaining']),
    );

    const feed = await readDb.listActivityLogs({ playerId: PLAYER_ID });
    const completedActivity = feed.find((f) => f.event_type === 'ORDER_COMPLETED');
    check('ORDER_COMPLETED row in activity_logs', completedActivity !== undefined);
    if (completedActivity !== undefined) {
      let delta: Record<string, unknown> = {};
      try {
        delta = JSON.parse(completedActivity.delta_json) as Record<string, unknown>;
      } catch {
        /* malformed delta → assertion below fails */
      }
      check('activity delta records 25 kg mined', close(delta['minedKg'] as number, 25, 0.01), String(delta['minedKg']));
      check('activity delta records the 25 kg deposit', close(delta['depositedKg'] as number, 25, 0.01), String(delta['depositedKg']));
    }

    // -- 13. seamless manual takeover -----------------------------------------
    section('13. MOVE manualOverride + TAKE_MANUAL_CONTROL pause cleanly');
    sendFrame(wsA, 'DELEGATE', { kind: 'MAINTAIN_BASE', base_id: BASE_ID });
    const patrolIssued = await sinkA.waitFor('delegation_issued', 8_000);
    check('MAINTAIN_BASE order issued for the takeover test', patrolIssued !== null);
    await sleep(1_500);
    const patrolPos = sinkA.positionFor(PLAYER_ID);
    check('patrol avatar is moving', patrolPos !== null);
    if (patrolPos !== null) {
      const markFreeze = sinkA.frames.length;
      sendFrame(wsA, 'MOVE', {
        x: patrolPos.x,
        y: patrolPos.y,
        z: patrolPos.z,
        manualOverride: true,
      });
      const pausedFrame = await sinkA.waitFor('delegation_paused', 5_000);
      check('delegation_paused ack on manualOverride MOVE', pausedFrame !== null);
      const pausedIds = Array.isArray(pausedFrame?.['paused_order_ids'])
        ? (pausedFrame?.['paused_order_ids'] as unknown[])
        : [];
      check('ack lists the paused order ids', pausedIds.length === 1);

      // Position must hold: no delegated motion after the takeover.
      await sleep(1_200);
      let drifted = false;
      for (let i = markFreeze; i < sinkA.frames.length; i++) {
        const f = sinkA.frames[i];
        if (f === undefined || f['type'] !== 'tick') continue;
        const players = f['players'];
        if (!Array.isArray(players)) continue;
        for (const entry of players) {
          const rec = asRec(entry);
          if (rec === null || rec['id'] !== PLAYER_ID) continue;
          // Delta frames carry only changed fields: every axis present in
          // any frame after the takeover must still hold the takeover pos.
          for (const axis of ['x', 'y', 'z'] as const) {
            const value = rec[axis];
            if (typeof value === 'number' && !close(value, patrolPos[axis], 1e-6)) {
              drifted = true;
            }
          }
        }
      }
      check('avatar does not drift after the takeover (no teleport fight)', !drifted);
    }
    const pausedRow = (await readDb.listDelegatedOrders(PLAYER_ID)).find(
      (o) => o.status === 'PAUSED',
    );
    check('delegated_orders row persisted PAUSED', pausedRow !== undefined);

    // Explicit [Take Manual Control] frame on a fresh delegation.
    const markTakeover = sinkA.frames.length;
    sendFrame(wsA, 'DELEGATE_CANCEL');
    await sinkA.waitFor('delegation_cancelled', 5_000, undefined, markTakeover);
    const markFreshMaintain = sinkA.frames.length;
    sendFrame(wsA, 'DELEGATE', { kind: 'MAINTAIN_BASE', base_id: BASE_ID });
    await sinkA.waitFor('delegation_issued', 8_000, undefined, markFreshMaintain);
    await sleep(800);
    sendFrame(wsA, 'TAKE_MANUAL_CONTROL');
    const manualAck = await sinkA.waitFor('delegation_paused', 5_000, undefined, markFreshMaintain);
    check('TAKE_MANUAL_CONTROL pauses the delegation', manualAck !== null);

    // -- 14. cancel + restart rehydration --------------------------------------
    section('14. DELEGATE_CANCEL + restart rehydration of RUNNING orders');
    const markCancel14 = sinkA.frames.length;
    sendFrame(wsA, 'DELEGATE_CANCEL');
    const cancelledFrame = await sinkA.waitFor('delegation_cancelled', 5_000, undefined, markCancel14);
    check('delegation_cancelled ack received', cancelledFrame !== null);
    await sleep(300);
    const afterCancel = await readDb.listDelegatedOrders(PLAYER_ID);
    check(
      'all open rows CANCELLED after the cancel frame',
      afterCancel.every((o) => o.status !== 'RUNNING' && o.status !== 'PENDING' && o.status !== 'PAUSED'),
      afterCancel.map((o) => o.status).join(','),
    );

    // Issue a long-running order, then restart the shard underneath it.
    const markLongOrder = sinkA.frames.length;
    sendFrame(wsA, 'DELEGATE', {
      kind: 'MINE_REGOLITH',
      base_id: BASE_ID,
      target_amount_kg: 5_000,
      auto_repeat: true,
    });
    const longIssued = await sinkA.waitFor('delegation_issued', 8_000, undefined, markLongOrder);
    const longDelegation = asRec(longIssued?.['delegation']);
    const longOrderId =
      longDelegation !== null && typeof longDelegation['order_id'] === 'string'
        ? longDelegation['order_id']
        : '';
    check('long-running order issued before the restart', longIssued !== null);
    await sleep(600); // let the RUNNING status persist

    wsA.close();
    wsB.close();
    wsC.close();
    await sleep(300);
    await readDb.close();
    await server.stop();

    const server2 = new LunarServer({
      port: port + 1,
      dbPath: DB_PATH,
      marketSyncIntervalSeconds: 0,
      baseSimIntervalSeconds: 0,
      veins: [mkProbeVein()],
    });
    await server2.start();
    const rehydratedOrders = server2.delegation.listOrders(PLAYER_ID);
    const rehydrated = rehydratedOrders.find((o) => o.order.orderId === longOrderId);
    check(
      'restart rehydrates the persisted RUNNING order',
      rehydrated !== undefined && rehydrated.status === 'RUNNING',
      `orders: ${rehydratedOrders.map((o) => `${o.order.orderId}:${o.status}`).join(',') || '(none)'}`,
    );
    check('rehydrated order waits avatar-unbound', server2.delegation.activeAvatarFor(PLAYER_ID) === null);

    const wsD = new WebSocket(`ws://127.0.0.1:${port + 1}/ws`);
    await openSocket(wsD);
    const sinkD = new FrameSink(wsD);
    sendFrame(wsD, 'JOIN', { username: PLAYER_USERNAME, faction: 'esa', role: 'surveyor' });
    const welcomeD = await sinkD.waitFor('welcome', 8_000);
    const delegationsD = Array.isArray(welcomeD?.['delegations']) ? (welcomeD['delegations'] as unknown[]) : [];
    check(
      'welcome.delegations carries the rehydrated order after re-JOIN',
      delegationsD.some((d) => asRec(d)?.['order_id'] === longOrderId),
      JSON.stringify(delegationsD.map((d) => asRec(d)?.['order_id'])),
    );
    check(
      'owner re-JOIN binds the rehydrated avatar (no teleport loop)',
      server2.delegation.activeAvatarFor(PLAYER_ID) !== null,
    );
    wsD.close();
    await server2.stop();
  } finally {
    for (const ws of [wsA, wsB, wsC]) {
      if (ws === null) continue;
      try {
        ws.close();
      } catch {
        /* already gone */
      }
    }
    try {
      await server.stop();
    } catch {
      /* may already be stopped in section 14 */
    }
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  await partA();
  await partB();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Spec 48 Phase 3 probe: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.log('RESULT: FAIL');
    process.exit(1);
  }
  console.log('RESULT: PASS');
}

void (async () => {
  try {
    await main();
  } catch (err) {
    console.error('probe crashed:', err);
    process.exit(1);
  }
})();
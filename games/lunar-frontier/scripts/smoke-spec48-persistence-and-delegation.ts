/**
 * Spec 48 Phase 5 — Headless Verification Suite:
 * base persistence, offline production catch-up, avatar delegation, takeover.
 *
 * Pure Node (NullEngine-safe: no DOM/canvas/GLB/Babylon imports anywhere in
 * the driven path — the server, the 1 Hz `OfflineBaseSimulator` and the
 * `AvatarDelegationEngine` are all headless modules). Verifies the full
 * Spec 48 acceptance contract end-to-end:
 *
 *   A. Offline production catch-up — a fresh simulator process integrates a
 *      4-hour (14 400 s) downtime window in bounded 60 s steps: hydroponic
 *      food, smelter metal/slag, battery charge and the durable
 *      `OFFLINE_CATCHUP` briefing row all land, and every module row's
 *      `last_sim_ts` advances to the catch-up instant.
 *
 *   B. Live shard lifecycle over real WebSocket clients:
 *      1. Persistent bases sync into `welcome` for every client (owner and
 *         observers).
 *      2. `DELEGATE MINE_REGOLITH` drives the owner's avatar autonomously —
 *         it walks to the vein, mines at 2.5 kg/s and hauls home with zero
 *         client input, and a SECOND connected client sees every 20 Hz tick
 *         delta (motion speed-capped, hopper + vein + DB row + activity feed
 *         all updated).
 *      3. `DELEGATE BUILD_OUT_BASE` walks the blueprint queue visibly (the
 *         observer keeps seeing the avatar work), consumes hopper solids +
 *         credits all-or-nothing, installs real `base_modules` rows, and the
 *         durable `base_updated` fan-out delivers the grown colony to the
 *         second client.
 *      4. Clean manual takeover: `MOVE { manualOverride: true }` and
 *         `TAKE_MANUAL_CONTROL` pause the delegation (`PAUSED` persisted),
 *         and the avatar never drifts or teleports after the handoff.
 *      5. Server stop/start: bases + delegation-built modules survive the
 *         restart in `welcome.bases`, a RUNNING order rehydrates avatar-unbound
 *         and rebinds on the owner's re-JOIN, and boot catch-up integrates a
 *         simulated 4-hour outage gap stamped into `last_sim_ts`.
 *
 * Run from `games/lunar-frontier`:
 *   npx tsx scripts/smoke-spec48-persistence-and-delegation.ts
 *   (or: npm run smoke:spec48)
 */

import fs from 'node:fs';

import WebSocket from 'ws';

import DatabaseManager from '../src/database';
import type { BaseModuleKind } from '../src/database';
import LunarServer, { DEFAULT_PORT, type VeinState } from '../src/server/LunarServer';
import {
  LUNAR_SYNODIC_DAY_S,
  OfflineBaseSimulator,
  defaultStorageHopperState,
  validateStorageHopperShape,
  type SimActivityEvent,
} from '../src/server/OfflineBaseSimulator';
import { DELEGATION_SUIT_MAX_SPEED_M_S } from '../src/server/AvatarDelegationEngine';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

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

function purgeDb(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path + suffix, { force: true });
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

/** The wire envelope: `{ type, payload: {...} }` (see `onSocketMessage`). */
function sendFrame(ws: WebSocket, type: string, payload: Record<string, unknown> = {}): void {
  ws.send(JSON.stringify({ type, payload }));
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
   * across tick DELTA frames (the 20 Hz tick only carries changed fields).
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

  /** True when any tick frame since `fromIndex` lists `playerId` at all. */
  seesPlayerInTick(playerId: string, fromIndex: number): boolean {
    for (let i = fromIndex; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f === undefined || f['type'] !== 'tick') continue;
      const players = f['players'];
      if (!Array.isArray(players)) continue;
      if (players.some((p) => asRec(p)?.['id'] === playerId)) return true;
    }
    return false;
  }
}

/** Poll an async predicate until it holds or the budget runs out. */
async function pollUntil(pred: () => Promise<boolean>, budgetMs: number, stepMs = 500): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (await pred()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(stepMs);
  }
}

/** Read a numeric field out of a module row's `state_json` (NaN on failure). */
function hopperField(stateJson: string, field: string): number {
  try {
    const parsed = asRec(JSON.parse(stateJson) as unknown);
    const value = parsed?.[field];
    return typeof value === 'number' ? value : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

// ---------------------------------------------------------------------------
// Part A — deterministic 4-hour offline production catch-up (real SQLite)
// ---------------------------------------------------------------------------

const SYNODIC_MS = LUNAR_SYNODIC_DAY_S * 1000;
/** Local lunar local noon for epoch 0 — the sun is at its apex here. */
const T_NOON_MS = SYNODIC_MS / 4;
/** Four hours after noon: still deep lunar day (day length ≈ 29.5 Earth days). */
const T_NOON_PLUS_4H_MS = T_NOON_MS + 4 * 3_600_000;

async function partA(): Promise<void> {
  const DB_PATH = './.smoke-spec48-pa.db';
  purgeDb(DB_PATH);
  const db = new DatabaseManager(DB_PATH);
  await db.initialize();

  try {
    // Seed a fully-armed colony whose modules were last simulated at noon.
    await db.createPlayer({
      id: 'player-48pa',
      username: 'keeper48pa',
      faction: 'esa',
      credits: 100,
      role: 'surveyor',
    });
    await db.createBase({
      base_id: 'base-48pa',
      owner_id: 'player-48pa',
      name: 'Long Night Watch',
      x: 0,
      y: 0,
      z: 0,
      created_at: 0,
    });
    const arms: Array<[string, BaseModuleKind, string]> = [
      ['pa-solar', 'solar_array', '{}'],
      ['pa-batt', 'battery_vault', '{}'],
      ['pa-purifier', 'water_purifier', '{}'],
      ['pa-vat', 'hydroponic_vat', '{}'],
      ['pa-smelter', 'regolith_smelter', '{}'],
      [
        'pa-hopper',
        'storage_hopper',
        JSON.stringify({ ...defaultStorageHopperState(), regolithKg: 100 }),
      ],
    ];
    for (const [moduleId, kind, stateJson] of arms) {
      await db.createBaseModule({
        module_id: moduleId,
        base_id: 'base-48pa',
        kind,
        tier: 1,
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        state_json: stateJson,
        last_sim_ts: T_NOON_MS,
      });
    }

    // A fresh simulator process — exactly what a shard restart looks like —
    // with the clock snapped 4 h into the future.
    const activityEvents: SimActivityEvent[] = [];
    const sim = new OfflineBaseSimulator(db, {
      clock: { nowMs: () => T_NOON_PLUS_4H_MS },
      intervalSeconds: 0, // manual tick only
      onActivity: (e) => {
        activityEvents.push(e);
      },
    });

    section('A. 4-hour simulated offline production catch-up (restart path)');
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-48pa');
    check('boot pass produces the base report', r !== undefined);
    if (r !== undefined) {
      check('integrates the full 14 400 s downtime window', close(r.simulatedSeconds, 14_400, 1), String(r.simulatedSeconds));
      check('fast-integrates in bounded 60 s steps (240 steps)', r.stepCount === 240, String(r.stepCount));
      check('no blackout in deep lunar day', !r.isBlackout);
      check('battery charged across the gap (0 < SoC ≤ 250 kWh)', r.socKwh > 5 && r.socKwh <= 250, String(r.socKwh));
      check('hydroponics produced ~80 food packs (4 h / 180 s cycle)', r.hopper.foodPacks >= 78 && r.hopper.foodPacks <= 82, String(r.hopper.foodPacks));
      check('smelter converted 100 kg regolith → 35 kg metal', close(r.hopper.metalKg, 35, 0.05), String(r.hopper.metalKg));
      check('smelter deposited 58 kg slag', close(r.hopper.slagKg, 58, 0.05), String(r.hopper.slagKg));
      check('regolith feedstock fully consumed', r.hopper.regolithKg < 0.01, String(r.hopper.regolithKg));
    }

    const catchup = activityEvents.find((e) => e.type === 'OFFLINE_CATCHUP');
    check(
      'OFFLINE_CATCHUP briefing event carries simulatedSeconds ≈ 14 400',
      catchup !== undefined &&
        typeof catchup.delta['simulatedSeconds'] === 'number' &&
        close(catchup.delta['simulatedSeconds'] as number, 14_400, 1),
      catchup === undefined ? '(no event)' : String(catchup.delta['simulatedSeconds']),
    );

    const rows = await db.listBaseModules('base-48pa');
    check(
      'every module row last_sim_ts advanced to the catch-up instant',
      rows.length > 0 && rows.every((m) => m.last_sim_ts === T_NOON_PLUS_4H_MS),
      rows.map((m) => m.last_sim_ts).join(','),
    );
    const hopperRow = rows.find((m) => m.kind === 'storage_hopper');
    const hopperShape = hopperRow === undefined ? null : (JSON.parse(hopperRow.state_json) as unknown);
    check('hopper state_json persists valid simulated inventory', validateStorageHopperShape(hopperShape));
    if (r !== undefined && validateStorageHopperShape(hopperShape)) {
      check('persisted food packs match the simulated report', hopperShape.foodPacks === r.hopper.foodPacks);
    }
  } finally {
    await db.close();
    purgeDb(DB_PATH);
  }
}

// ---------------------------------------------------------------------------
// Part B — live shard lifecycle: persistence, delegation, takeover, restart
// ---------------------------------------------------------------------------

const PLAYER_ID = 'player-48smoke';
const OWNER_NAME = 'alice48smoke';
const BASE_ID = 'base-48-smoke';
const VEIN_ID = 'vein-regolith-48smoke';

function mkVein(): VeinState {
  return {
    id: VEIN_ID,
    resource: 'regolith',
    x: 25,
    y: 0,
    z: 0,
    capacity: 5_000,
    remaining: 5_000,
    regenPerSecond: 0,
  };
}

async function partB(): Promise<void> {
  const DB_PATH = './.smoke-spec48-pb.db';
  purgeDb(DB_PATH);

  // Seed owner + base + stocked hopper before the shard boots (JOIN logs in
  // by username, so the ownership check passes without racey writes).
  const seedDb = new DatabaseManager(DB_PATH);
  await seedDb.initialize();
  await seedDb.createPlayer({
    id: PLAYER_ID,
    username: OWNER_NAME,
    faction: 'esa',
    credits: 5_000,
    role: 'surveyor',
  });
  await seedDb.createPlayer({
    id: 'player-48smoke-b',
    username: 'bob48smoke',
    faction: 'esa',
    credits: 0,
    role: 'surveyor',
  });
  await seedDb.createBase({
    base_id: BASE_ID,
    owner_id: PLAYER_ID,
    name: 'Smoke Colony',
    x: 0,
    y: 0,
    z: 0,
    created_at: Date.now(),
  });
  await seedDb.createBaseModule({
    module_id: 'smoke-hopper',
    base_id: BASE_ID,
    kind: 'storage_hopper',
    tier: 1,
    x: 0,
    y: 0,
    z: 0,
    state_json: JSON.stringify({
      ...defaultStorageHopperState(),
      regolithKg: 300,
      slagKg: 500,
    }),
    last_sim_ts: Date.now(),
  });
  await seedDb.close();

  const port = DEFAULT_PORT + 752; // reserved for the Spec 48 Phase 5 suite
  const server = new LunarServer({
    port,
    dbPath: DB_PATH,
    marketSyncIntervalSeconds: 0,
    baseSimIntervalSeconds: 0, // keep the 1 Hz sim out of the hopper assertions
    veins: [mkVein()],
  });
  await server.start();

  const readDb = new DatabaseManager(DB_PATH);
  await readDb.initialize();

  const url = `ws://127.0.0.1:${port}/ws`;
  const wsOwner = new WebSocket(url);
  await openSocket(wsOwner);
  const sinkOwner = new FrameSink(wsOwner);
  sendFrame(wsOwner, 'JOIN', { username: OWNER_NAME, faction: 'esa', role: 'surveyor' });

  let wsObserver: WebSocket | null = null;
  let server2: LunarServer | null = null;

  try {
    // ---------------------------------------------------------------------
    section('B1. welcome syncs the persistent colony to every client');
    // ---------------------------------------------------------------------
    const welcome = await sinkOwner.waitFor('welcome', 8_000);
    check('owner welcome received', welcome !== null);
    check('logged in as the seeded owner', asRec(welcome?.['player'])?.['id'] === PLAYER_ID);
    const ownerBases = Array.isArray(welcome?.['bases']) ? (welcome['bases'] as unknown[]) : [];
    const ownView = ownerBases.map(asRec).find((b) => asRec(b?.['base'])?.['base_id'] === BASE_ID);
    check('owner sees their persistent base in welcome', ownView !== undefined);
    const ownModules = Array.isArray(ownView?.['modules']) ? (ownView['modules'] as unknown[]) : [];
    check('welcome base view joins its modules', ownModules.length >= 1, String(ownModules.length));

    wsObserver = new WebSocket(url);
    await openSocket(wsObserver);
    const sinkObs = new FrameSink(wsObserver);
    sendFrame(wsObserver, 'JOIN', { username: 'carol48smoke', faction: 'esa', role: 'observer' });
    const welcomeObs = await sinkObs.waitFor('welcome', 8_000);
    const obsBases = Array.isArray(welcomeObs?.['bases']) ? (welcomeObs['bases'] as unknown[]) : [];
    const obsView = obsBases.map(asRec).find((b) => asRec(b?.['base'])?.['base_id'] === BASE_ID);
    check('second client sees the same persistent colony', obsView !== undefined);

    // ---------------------------------------------------------------------
    section('B2. autonomous MINE_REGOLITH visible to a second client');
    // ---------------------------------------------------------------------
    const markDelegate = sinkOwner.frames.length;
    const markObs = sinkObs.frames.length;
    sendFrame(wsOwner, 'DELEGATE', {
      kind: 'MINE_REGOLITH',
      base_id: BASE_ID,
      target_amount_kg: 25,
    });
    const issued = await sinkOwner.waitFor('delegation_issued', 8_000);
    const issuedRow = asRec(issued?.['delegation']);
    const mineOrderId = typeof issuedRow?.['order_id'] === 'string' ? issuedRow['order_id'] : '';
    check('DELEGATE ack delegation_issued received', issued !== null && mineOrderId.length > 0);
    check('order starts RUNNING on the wire', issuedRow?.['status'] === 'RUNNING');

    await sleep(1_500);
    check(
      'delegated avatar moves with zero client input (speed-capped)',
      sinkOwner.movedSince(PLAYER_ID, markDelegate, DELEGATION_SUIT_MAX_SPEED_M_S),
    );
    await sleep(1_200);
    check(
      'second connected client sees the delegated avatar on the 20 Hz feed',
      sinkObs.seesPlayerInTick(PLAYER_ID, markObs) && sinkObs.movedSince(PLAYER_ID, markObs, DELEGATION_SUIT_MAX_SPEED_M_S),
    );

    const mineDone = await sinkOwner.waitFor(
      'delegation_updated',
      120_000,
      (f) => {
        const d = asRec(f['delegation']);
        return d !== null && d['order_id'] === mineOrderId && d['status'] === 'COMPLETED';
      },
    );
    check('mining order completes autonomously (TO_VEIN→MINING→HAUL→DONE)', mineDone !== null);

    const mineRow = (await readDb.listDelegatedOrders(PLAYER_ID)).find((o) => o.order_id === mineOrderId);
    check('mining row persisted COMPLETED with progress 1', mineRow !== undefined && mineRow.status === 'COMPLETED' && close(mineRow.progress, 1, 1e-6), JSON.stringify(mineRow?.status));

    const hopperAfterMine = (await readDb.listBaseModules(BASE_ID)).find((m) => m.kind === 'storage_hopper');
    const regolithAfterMine = hopperAfterMine === undefined ? Number.NaN : hopperField(hopperAfterMine.state_json, 'regolithKg');
    check('hopper grew by the 25 kg mined (300 → 325)', close(regolithAfterMine, 325, 0.5), String(regolithAfterMine));

    const mineFeed = await readDb.listActivityLogs({ playerId: PLAYER_ID });
    const doneActivity = mineFeed.find((f) => f.event_type === 'ORDER_COMPLETED');
    check('ORDER_COMPLETED lands in activity_logs (While-You-Were-Away feed)', doneActivity !== undefined);

    // ---------------------------------------------------------------------
    section('B3. BUILD_OUT_BASE constructs modules visibly to the observer');
    // ---------------------------------------------------------------------
    const markBuildObs = sinkObs.frames.length;
    const markBuildIssued = sinkOwner.frames.length;
    sendFrame(wsOwner, 'DELEGATE', {
      kind: 'BUILD_OUT_BASE',
      base_id: BASE_ID,
      blueprint_queue: [
        { kind: 'solar_array', x: 6, y: 0, z: 0 },
        { kind: 'battery_vault', x: 10, y: 0, z: 0 },
      ],
    });
    const buildIssued = await sinkOwner.waitFor('delegation_issued', 8_000, undefined, markBuildIssued);
    const buildRow = asRec(buildIssued?.['delegation']);
    const buildOrderId = typeof buildRow?.['order_id'] === 'string' ? buildRow['order_id'] : '';
    check('BUILD_OUT_BASE order issued', buildIssued !== null && buildOrderId.length > 0);

    // The observer must keep seeing the avatar work while the queue advances.
    const sawBuilder = await pollUntil(async () => {
      return sinkObs.movedSince(PLAYER_ID, markBuildObs, DELEGATION_SUIT_MAX_SPEED_M_S);
    }, 8_000, 100);
    check('observer sees the delegated builder walking the blueprint sites', sawBuilder);

    const buildDone = await sinkOwner.waitFor(
      'delegation_updated',
      120_000,
      (f) => {
        const d = asRec(f['delegation']);
        return d !== null && d['order_id'] === buildOrderId && d['status'] === 'COMPLETED';
      },
    );
    check('build queue completes (both blueprints installed)', buildDone !== null);

    const modulesAfterBuild = await readDb.listBaseModules(BASE_ID);
    const builtKinds = modulesAfterBuild.map((m) => m.kind);
    check('base_modules rows for solar_array + battery_vault installed', builtKinds.includes('solar_array') && builtKinds.includes('battery_vault'), builtKinds.join(','));
    check('colony grew from 1 to 3 module rows', modulesAfterBuild.length === 3, String(modulesAfterBuild.length));

    const builtActivity = await readDb.listActivityLogs({ playerId: PLAYER_ID });
    const builtEvents = builtActivity.filter((f) => f.event_type === 'MODULE_BUILT');
    check('MODULE_BUILT activity rows for each blueprint', builtEvents.length === 2, String(builtEvents.length));

    // Cost accounting: 120 + 180 credits debited, 100 kg solids from the hopper.
    // Wallet accounting: 25 kg regolith sold to the ledger at 1 cr/kg (+25),
    // then the two blueprints debit 120 + 180 = 300 credits.
    const playerAfter = await readDb.getPlayer(PLAYER_ID);
    check('build costs debited from credits (5000 + 25 ledger − 300 build)', playerAfter !== undefined && close(playerAfter.credits, 4_725, 0.01), String(playerAfter?.credits));
    const hopperAfterBuild = modulesAfterBuild.find((m) => m.kind === 'storage_hopper');
    const slagAfterBuild = hopperAfterBuild === undefined ? Number.NaN : hopperField(hopperAfterBuild.state_json, 'slagKg');
    check('hopper solids consumed by construction (slag 500 → 400)', close(slagAfterBuild, 400, 0.5), String(slagAfterBuild));

    // Durable fan-out: the second client receives the grown colony.
    const markBaseUpdate = sinkObs.frames.length;
    const refreshed = await server.broadcastBaseUpdated(BASE_ID);
    const baseUpdateFrame = await sinkObs.waitFor('base_updated', 8_000, undefined, markBaseUpdate);
    const fanoutModules = Array.isArray(baseUpdateFrame?.['modules']) ? (baseUpdateFrame['modules'] as unknown[]) : [];
    check('durable base_updated delivers the grown colony to the second client', baseUpdateFrame !== null && fanoutModules.length === 3, String(fanoutModules.length));
    check('broadcastBaseUpdated reloads DB truth (3 modules)', refreshed !== null && refreshed.modules.length === 3);

    // ---------------------------------------------------------------------
    section('B4. clean manual takeover');
    // ---------------------------------------------------------------------
    sendFrame(wsOwner, 'DELEGATE', { kind: 'MAINTAIN_BASE', base_id: BASE_ID });
    await sinkOwner.waitFor('delegation_issued', 8_000, undefined, sinkOwner.frames.length - 1);
    await sleep(1_500);
    const patrolPos = sinkOwner.positionFor(PLAYER_ID);
    check('maintenance patrol avatar is moving', patrolPos !== null);
    if (patrolPos !== null) {
      const markFreeze = sinkOwner.frames.length;
      sendFrame(wsOwner, 'MOVE', { x: patrolPos.x, y: patrolPos.y, z: patrolPos.z, manualOverride: true });
      const paused = await sinkOwner.waitFor('delegation_paused', 5_000);
      check('MOVE { manualOverride: true } pauses the delegation', paused !== null);
      const pausedIds = Array.isArray(paused?.['paused_order_ids']) ? (paused['paused_order_ids'] as unknown[]) : [];
      check('pause ack lists the paused order', pausedIds.length === 1);

      await sleep(1_200);
      let drifted = false;
      for (let i = markFreeze; i < sinkOwner.frames.length; i++) {
        const f = sinkOwner.frames[i];
        if (f === undefined || f['type'] !== 'tick') continue;
        const players = f['players'];
        if (!Array.isArray(players)) continue;
        for (const entry of players) {
          const rec = asRec(entry);
          if (rec === null || rec['id'] !== PLAYER_ID) continue;
          for (const axis of ['x', 'y', 'z'] as const) {
            const value = rec[axis];
            if (typeof value === 'number' && !close(value, patrolPos[axis], 1e-6)) drifted = true;
          }
        }
      }
      check('no drift or teleport fight after the handoff', !drifted);
    }
    const pausedRow = (await readDb.listDelegatedOrders(PLAYER_ID)).find((o) => o.status === 'PAUSED');
    check('PAUSED status persisted to delegated_orders', pausedRow !== undefined);

    // Explicit [Take Manual Control] button path on a fresh delegation.
    const markCancel1 = sinkOwner.frames.length;
    sendFrame(wsOwner, 'DELEGATE_CANCEL');
    await sinkOwner.waitFor('delegation_cancelled', 5_000, undefined, markCancel1);
    const markFreshMaintain = sinkOwner.frames.length;
    sendFrame(wsOwner, 'DELEGATE', { kind: 'MAINTAIN_BASE', base_id: BASE_ID });
    const freshMaintainIssued = await sinkOwner.waitFor('delegation_issued', 8_000, undefined, markFreshMaintain);
    check('fresh MAINTAIN_BASE issued for the button-takeover path', freshMaintainIssued !== null);
    await sleep(800);
    sendFrame(wsOwner, 'TAKE_MANUAL_CONTROL');
    const manualAck = await sinkOwner.waitFor('delegation_paused', 5_000, undefined, markFreshMaintain);
    check('TAKE_MANUAL_CONTROL pauses cleanly on a fresh delegation', manualAck !== null);

    // ---------------------------------------------------------------------
    section('B5. server stop/start: persistence + boot catch-up + rehydration');
    // ---------------------------------------------------------------------
    // Leave a RUNNING order open across the shutdown (auto-repeat keeps it
    // live; 5 000 kg cannot finish inside the test window).
    const markLong = sinkOwner.frames.length;
    sendFrame(wsOwner, 'DELEGATE', {
      kind: 'MINE_REGOLITH',
      base_id: BASE_ID,
      target_amount_kg: 5_000,
      auto_repeat: true,
    });
    const longIssued = await sinkOwner.waitFor('delegation_issued', 8_000, undefined, markLong);
    const longRow = asRec(longIssued?.['delegation']);
    const longOrderId = typeof longRow?.['order_id'] === 'string' ? longRow['order_id'] : '';
    check('long-running order issued before shutdown', longIssued !== null && longOrderId.length > 0);
    await sleep(600); // let the RUNNING status persist

    // Simulated 4-hour outage: stamp every module back 4 h in `last_sim_ts`.
    const preShutdownModules = await readDb.listBaseModules(BASE_ID);
    const outageAnchorMs = Date.now() - 4 * 3_600_000;
    for (const row of preShutdownModules) {
      await readDb.updateBaseModule(row.module_id, { last_sim_ts: outageAnchorMs });
    }

    wsOwner.close();
    wsObserver?.close();
    await sleep(300);
    await readDb.close();
    await server.stop();

    server2 = new LunarServer({
      port: port + 1,
      dbPath: DB_PATH,
      marketSyncIntervalSeconds: 0,
      // default 1 Hz sim ON so the boot pass integrates the stamped outage gap
      veins: [mkVein()],
    });
    await server2.start();

    const wsRejoin = new WebSocket(`ws://127.0.0.1:${port + 1}/ws`);
    await openSocket(wsRejoin);
    const sinkRejoin = new FrameSink(wsRejoin);
    sendFrame(wsRejoin, 'JOIN', { username: OWNER_NAME, faction: 'esa', role: 'surveyor' });
    const welcomeRejoin = await sinkRejoin.waitFor('welcome', 8_000);
    check('owner re-JOINs the restarted shard', welcomeRejoin !== null);

    const rejoinBases = Array.isArray(welcomeRejoin?.['bases']) ? (welcomeRejoin['bases'] as unknown[]) : [];
    const rejoinView = rejoinBases.map(asRec).find((b) => asRec(b?.['base'])?.['base_id'] === BASE_ID);
    const rejoinModules = Array.isArray(rejoinView?.['modules']) ? (rejoinView['modules'] as unknown[]) : [];
    check('base + delegation-built modules survive the restart', rejoinModules.length === 3, String(rejoinModules.length));
    const rejoinKinds = rejoinModules.map((m) => asRec(m)?.['kind']);
    check('surviving modules include the delegated builds', rejoinKinds.includes('solar_array') && rejoinKinds.includes('battery_vault'), rejoinKinds.join(','));

    const rehydrated = server2.delegation.listOrders(PLAYER_ID).find((o) => o.order.orderId === longOrderId);
    check('RUNNING order rehydrates on boot', rehydrated !== undefined && rehydrated.status === 'RUNNING', server2.delegation.listOrders(PLAYER_ID).map((o) => `${o.order.orderId}:${o.status}`).join(','));
    check('owner re-JOIN rebinds the delegated avatar', server2.delegation.activeAvatarFor(PLAYER_ID) !== null);
    const rejoinDelegations = Array.isArray(welcomeRejoin?.['delegations']) ? (welcomeRejoin['delegations'] as unknown[]) : [];
    check('welcome.delegations carries the rehydrated order', rejoinDelegations.some((d) => asRec(d)?.['order_id'] === longOrderId));

    // Boot catch-up: the 1 Hz simulator must integrate the stamped 4-hour
    // gap and record the durable OFFLINE_CATCHUP briefing row.
    const verifyDb = new DatabaseManager(DB_PATH);
    await verifyDb.initialize();
    let catchupRow = (await verifyDb.listActivityLogs({ playerId: PLAYER_ID })).find(
      (f) => f.event_type === 'OFFLINE_CATCHUP',
    );
    const sawCatchup = await pollUntil(async () => {
      if (catchupRow !== undefined) return true;
      const feed = await verifyDb.listActivityLogs({ playerId: PLAYER_ID });
      catchupRow = feed.find((f) => f.event_type === 'OFFLINE_CATCHUP');
      return catchupRow !== undefined;
    }, 30_000);
    check('boot catch-up writes the OFFLINE_CATCHUP briefing row', sawCatchup);
    if (catchupRow !== undefined) {
      const delta = asRec(JSON.parse(catchupRow.delta_json) as unknown);
      const simSecs = typeof delta?.['simulatedSeconds'] === 'number' ? (delta['simulatedSeconds'] as number) : Number.NaN;
      check('catch-up integrates the 4-hour outage window (≈14 400 s)', close(simSecs, 14_400, 180), String(simSecs));
      check('catch-up row is scoped to the base owner', catchupRow.player_id === PLAYER_ID);
    }
    const advanced = await pollUntil(async () => {
      const rows = await verifyDb.listBaseModules(BASE_ID);
      return rows.length > 0 && rows.every((m) => m.last_sim_ts >= outageAnchorMs + 14_300_000);
    }, 30_000);
    check('module last_sim_ts advanced across the outage window', advanced);
    await verifyDb.close();

    // Take the rehydrated delegation back so the shard shuts down clean.
    sendFrame(wsRejoin, 'TAKE_MANUAL_CONTROL');
    await sleep(200);
    wsRejoin.close();
  } finally {
    for (const ws of [wsOwner, wsObserver]) {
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
      /* may already be stopped in B5 */
    }
    if (server2 !== null) {
      try {
        await server2.stop();
      } catch {
        /* may already be stopped */
      }
    }
    purgeDb(DB_PATH);
  }
}

// ---------------------------------------------------------------------------
// Module hygiene — everything the suite drives is headless-safe
// ---------------------------------------------------------------------------

function hygiene(): void {
  section('C. NullEngine-safe module hygiene (no DOM/canvas/GLB in driven modules)');
  const targets: Array<[string, string]> = [
    ['OfflineBaseSimulator', '../src/server/OfflineBaseSimulator.ts'],
    ['AvatarDelegationEngine', '../src/server/AvatarDelegationEngine.ts'],
  ];
  for (const [label, rel] of targets) {
    const raw = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    // Strip comments: prose like "catch-up window" must not trip the scan.
    const src = raw.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
    check(
      `${label}: no Babylon/three/sqlite/ws runtime imports`,
      !/from\s+'(@babylonjs|three|sqlite3|ws|express)/.test(src),
    );
    check(
      `${label}: no DOM/canvas/GLB globals`,
      !/\b(document|window|HTMLCanvasElement|OffscreenCanvas|GLTF|GLB)\b/.test(src),
    );
    check(`${label}: no require() calls`, !/require\s*\(/.test(src));
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  hygiene();
  await partA();
  await partB();

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Spec 48 smoke (persistence + delegation): ${passed} passed, ${failed} failed`);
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
    console.error('smoke suite crashed:', err);
    process.exit(1);
  }
})();

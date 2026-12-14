/**
 * Spec 48 Phase 1 probe — Base & Module Persistence Schema.
 *
 * Pure Node (NullEngine-free, no DOM/canvas/GLB): boots a real `LunarServer`
 * against a temp SQLite DB and verifies the Spec 48 Phase 1 contract:
 *   1. Schema: `player_bases`, `base_modules`, `delegated_orders` and
 *      `activity_logs` exist with exactly the spec'd column sets + indexes.
 *   2. CRUD round-trips for every table (defaults, updates, cascade deletes,
 *      generic query registration, deletePlayer teardown).
 *   3. `welcome` syncs every existing base (modules joined) to a joining
 *      client — colonies built while the owner was offline are visible.
 *   4. `broadcastBaseUpdated` fans out a durable `base_updated` frame
 *      (monotonic seq) and refuses ghost ids.
 *   5. Persistence across a full server restart: a fresh shard process still
 *      syncs the colony in `welcome.bases`.
 *
 * Run: npx tsx scripts/probe-spec48-phase1.ts
 */

import fs from 'node:fs';

import WebSocket from 'ws';

import DatabaseManager from '../src/database';
import LunarServer, { DEFAULT_PORT } from '../src/server/LunarServer';
import type { PersistedBaseView } from '../src/server/LunarServer';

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

const SPEC_COLUMNS: Record<string, string[]> = {
  player_bases: ['base_id', 'owner_id', 'name', 'x', 'y', 'z', 'claim_id', 'heraldry_json', 'created_at'],
  base_modules: ['module_id', 'base_id', 'kind', 'tier', 'x', 'y', 'z', 'yaw', 'state_json', 'last_sim_ts'],
  delegated_orders: ['order_id', 'player_id', 'unit_id', 'kind', 'params_json', 'status', 'progress', 'created_at', 'updated_at'],
  activity_logs: ['id', 'player_id', 'base_id', 'event_type', 'summary', 'delta_json', 'ts'],
};

const MODULE_KINDS = [
  'solar_array',
  'battery_vault',
  'water_purifier',
  'hydroponic_vat',
  'core_shaft',
  'regolith_smelter',
  'garage_bay',
  'storage_hopper',
] as const;

/** Minimal ws client that records frames and waits for a given type. */
class ProbeClient {
  readonly ws: WebSocket;
  readonly frames: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<{
    type: string;
    resolve: (frame: Record<string, unknown>) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (raw: WebSocket.RawData) => {
      let frame: unknown;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (typeof frame !== 'object' || frame === null) return;
      const record = frame as Record<string, unknown>;
      this.frames.push(record);
      for (let i = this.waiters.length - 1; i >= 0; i--) {
        const waiter = this.waiters[i];
        if (waiter !== undefined && waiter.type === record['type']) {
          clearTimeout(waiter.timer);
          this.waiters.splice(i, 1);
          waiter.resolve(record);
        }
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws.on('open', () => resolve());
      this.ws.on('error', reject);
    });
  }

  send(msg: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Resolves with the next frame of `type`, or rejects after `timeoutMs`. */
  waitFor(type: string, timeoutMs = 5_000): Promise<Record<string, unknown>> {
    const existing = this.frames.find((f) => f['type'] === type);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        type,
        resolve,
        timer: setTimeout(() => {
          reject(new Error(`timed out waiting for "${type}"`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
  }
}

async function joinClient(url: string, username: string): Promise<{ client: ProbeClient; welcome: Record<string, unknown> }> {
  const client = new ProbeClient(url);
  await client.open();
  const welcomePromise = client.waitFor('welcome');
  client.send({ type: 'JOIN', payload: { username } });
  const welcome = await welcomePromise;
  return { client, welcome };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const DB_PATH = './.probe-spec48-p1.db';
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  const port = DEFAULT_PORT + 748; // 3748 — reserved for the Spec 48 Phase 1 probe

  // -------------------------------------------------------------------------
  section('1. schema: tables, columns, indexes');
  // -------------------------------------------------------------------------
  {
    const db = new DatabaseManager(DB_PATH);
    await db.initialize();

    const tables = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    );
    const tableNames = new Set(tables.map((t) => t.name));
    for (const table of Object.keys(SPEC_COLUMNS)) {
      check(`table ${table} exists`, tableNames.has(table));
    }

    for (const [table, expected] of Object.entries(SPEC_COLUMNS)) {
      const info = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
      const actual = info.map((r) => r.name).sort();
      check(
        `${table} columns match spec`,
        JSON.stringify(actual) === JSON.stringify([...expected].sort()),
        `got [${actual.join(', ')}]`,
      );
    }

    const indexes = await db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'",
    );
    const indexNames = new Set(indexes.map((i) => i.name));
    for (const idx of [
      'idx_bases_owner',
      'idx_base_modules_base',
      'idx_delegated_orders_player',
      'idx_delegated_orders_status',
      'idx_activity_logs_player',
      'idx_activity_logs_base',
    ]) {
      check(`index ${idx} exists`, indexNames.has(idx));
    }

    // -----------------------------------------------------------------------
    section('2. CRUD: bases, modules, orders, activity');
    // -----------------------------------------------------------------------

    // -- bases --
    const base = await db.createBase({
      base_id: 'base-alpha',
      owner_id: 'player-1',
      name: 'Tranquility Base',
      x: 12.5,
      y: -3.25,
      z: 0,
      claim_id: 'claim-9',
      heraldry_json: JSON.stringify({ banner: 'ESA' }),
      created_at: 1_000,
    });
    check('createBase returns the stored row', base.base_id === 'base-alpha' && base.claim_id === 'claim-9');
    const fetched = await db.getBase('base-alpha');
    check('getBase round-trip', fetched !== undefined && fetched.name === 'Tranquility Base' && fetched.x === 12.5);
    check('defaults: claim/heraldry null when omitted', (await db.createBase({
      base_id: 'base-bare', owner_id: 'player-2', name: 'Bare', x: 0, y: 0, z: 0, created_at: 500,
    })).claim_id === null);

    const renamed = await db.updateBase('base-alpha', { name: 'Armstrong Outpost', z: 2 });
    const afterUpdate = await db.getBase('base-alpha');
    check(
      'updateBase writes named columns',
      renamed === 1 && afterUpdate?.name === 'Armstrong Outpost' && afterUpdate?.z === 2,
    );

    const byOwner = await db.listBasesByOwner('player-1');
    check('listBasesByOwner scopes to owner', byOwner.length === 1 && byOwner[0]?.base_id === 'base-alpha');
    const allBases = await db.listBases();
    check(
      'listBases ordered oldest-first',
      allBases.length === 2 && allBases[0]?.base_id === 'base-bare',
    );

    // Generic query registration (COLUMNS whitelist).
    const generic = await db.query('player_bases', { owner_id: 'player-2' });
    check('generic query() sees player_bases', generic.length === 1 && generic[0]?.['base_id'] === 'base-bare');

    // -- modules --
    for (const [i, kind] of MODULE_KINDS.entries()) {
      await db.createBaseModule({
        module_id: `mod-${String(i).padStart(2, '0')}`,
        base_id: 'base-alpha',
        kind,
        tier: 1 + (i % 3),
        x: i * 4,
        y: 0,
        z: 0,
        yaw: i * 0.5,
        state_json: JSON.stringify({ seeded: true }),
        last_sim_ts: 1_500 + i,
      });
    }
    const modules = await db.listBaseModules('base-alpha');
    check('all 8 spec kinds persisted', modules.length === 8);
    check(
      'module kinds match spec union',
      JSON.stringify(modules.map((m) => m.kind)) === JSON.stringify([...MODULE_KINDS]),
    );
    check(
      'module defaults (yaw/state/last_sim_ts supplied verbatim)',
      modules[0]?.yaw === 0 && modules[1]?.state_json === '{"seeded":true}' && modules[1]?.last_sim_ts === 1_501,
    );
    const modUpdated = await db.updateBaseModule('mod-00', { state_json: '{"soc":0.8}', last_sim_ts: 9_999 });
    const modAfter = await db.getBaseModule('mod-00');
    check('updateBaseModule writes state', modUpdated === 1 && modAfter?.state_json === '{"soc":0.8}' && modAfter?.last_sim_ts === 9_999);

    // deleteBase cascades modules.
    await db.createBaseModule({
      module_id: 'mod-doomed', base_id: 'base-bare', kind: 'garage_bay', tier: 1, x: 0, y: 0, z: 0,
    });
    const deletedBase = await db.deleteBase('base-bare');
    const orphanModules = await db.listBaseModules('base-bare');
    check('deleteBase cascades its modules', deletedBase === 1 && orphanModules.length === 0);

    // -- delegated orders --
    const order = await db.createDelegatedOrder({
      order_id: 'order-1',
      player_id: 'player-1',
      kind: 'MINE_REGOLITH',
      params_json: JSON.stringify({ targetResource: 'regolith', targetAmountKg: 500 }),
    });
    check(
      'order defaults: PENDING / progress 0 / unit avatar',
      order.status === 'PENDING' && order.progress === 0 && order.unit_id === '' && order.params_json.length > 2,
    );
    const orderUpdated = await db.updateDelegatedOrder('order-1', { status: 'RUNNING', progress: 0.42, updated_at: 7_777 });
    const orderAfter = await db.getDelegatedOrder('order-1');
    check(
      'updateDelegatedOrder advances status/progress',
      orderUpdated === 1 && orderAfter?.status === 'RUNNING' && orderAfter?.progress === 0.42 && orderAfter?.updated_at === 7_777,
    );
    await db.createDelegatedOrder({ order_id: 'order-2', player_id: 'player-1', kind: 'BUILD_OUT_BASE', status: 'PAUSED' });
    const running = await db.listDelegatedOrders('player-1', 'RUNNING');
    check('listDelegatedOrders filters by status', running.length === 1 && running[0]?.order_id === 'order-1');
    const allOrders = await db.listDelegatedOrders('player-1');
    check('listDelegatedOrders unscoped returns all', allOrders.length === 2);

    // -- activity log --
    const log1 = await db.appendActivityLog({
      player_id: 'player-1', base_id: 'base-alpha', event_type: 'SOLAR_CHARGE', summary: 'Banks charged', ts: 100,
    });
    const log2 = await db.appendActivityLog({
      player_id: 'player-1', base_id: 'base-alpha', event_type: 'HYDROPONICS_HARVEST', summary: '3 food packs', ts: 200,
    });
    check('appendActivityLog assigns AUTOINCREMENT ids', log1.id > 0 && log2.id > log1.id);
    const feed = await db.listActivityLogs({ playerId: 'player-1' });
    check('activity feed newest-first', feed.length === 2 && feed[0]?.event_type === 'HYDROPONICS_HARVEST');
    const baseFeed = await db.listActivityLogs({ baseId: 'base-alpha' }, 1);
    check('activity feed scopes by base + limit', baseFeed.length === 1 && baseFeed[0]?.base_id === 'base-alpha');

    // -- deletePlayer teardown --
    await db.createPlayer({ id: 'player-3', username: 'leaver', faction: 'ESA', credits: 100, role: 'surveyor' });
    await db.createBase({ base_id: 'base-gamma', owner_id: 'player-3', name: 'Gamma', x: 0, y: 0, z: 0 });
    await db.createBaseModule({ module_id: 'mod-gamma', base_id: 'base-gamma', kind: 'core_shaft', tier: 1, x: 0, y: 0, z: 0 });
    await db.createDelegatedOrder({ order_id: 'order-3', player_id: 'player-3', kind: 'MAINTAIN_BASE' });
    await db.appendActivityLog({ player_id: 'player-3', base_id: 'base-gamma', event_type: 'DIG', summary: 'dug' });
    await db.deletePlayer('player-3');
    check(
      'deletePlayer cascades bases/modules/orders/activity',
      (await db.getBase('base-gamma')) === undefined &&
        (await db.getBaseModule('mod-gamma')) === undefined &&
        (await db.getDelegatedOrder('order-3')) === undefined &&
        (await db.listActivityLogs({ playerId: 'player-3' })).length === 0,
    );

    await db.close();
  }

  // -------------------------------------------------------------------------
  section('3. server: welcome sync + durable base_updated');
  // -------------------------------------------------------------------------
  {
    const url = `ws://127.0.0.1:${port}/ws`;
    const server = new LunarServer({ port, dbPath: DB_PATH, marketSyncIntervalSeconds: 0 });
    await server.start();

    // Seed a colony directly in the DB (as if built in a previous session),
    // then JOIN and confirm the welcome frame syncs it.
    const seeder = new DatabaseManager(DB_PATH);
    await seeder.initialize();
    await seeder.createBase({
      base_id: 'base-omega',
      owner_id: 'offline-player',
      name: 'Shackleton Station',
      x: 40,
      y: 40,
      z: 0,
      created_at: 42,
    });
    await seeder.createBaseModule({
      module_id: 'mod-omega-1', base_id: 'base-omega', kind: 'solar_array', tier: 2, x: 42, y: 40, z: 0,
    });
    await seeder.createBaseModule({
      module_id: 'mod-omega-2', base_id: 'base-omega', kind: 'storage_hopper', tier: 1, x: 44, y: 40, z: 0,
    });

    const { client, welcome } = await joinClient(url, 'probe-joiner');
    const bases = welcome['bases'] as PersistedBaseView[] | undefined;
    check('welcome carries bases array', Array.isArray(bases));
    const omega = bases?.find((v) => v.base.base_id === 'base-omega');
    check(
      'welcome syncs the offline colony with modules joined',
      omega !== undefined && omega.modules.length === 2 && omega.base.name === 'Shackleton Station',
    );

    // Durable base_updated fan-out.
    const seqBefore = server.durableSeq;
    const updatedPromise = client.waitFor('base_updated');
    const view = await server.broadcastBaseUpdated('base-omega');
    const frame = await updatedPromise;
    check('broadcastBaseUpdated returns the reloaded view', view !== null && view.modules.length === 2);
    check(
      'base_updated is durable (monotonic seq) with base + modules',
      typeof frame['seq'] === 'number' &&
        (frame['seq'] as number) > seqBefore &&
        (frame['base'] as { base_id: string }).base_id === 'base-omega' &&
        (frame['modules'] as unknown[]).length === 2,
    );

    // Ghost id: null result, no frame.
    const ghost = await server.broadcastBaseUpdated('base-does-not-exist');
    await sleep(150);
    check(
      'ghost base id broadcasts nothing',
      ghost === null && !client.frames.some((f) => f['type'] === 'base_updated' && (f['base'] as { base_id?: string })?.base_id === 'base-does-not-exist'),
    );

    client.close();
    await server.stop();

    // -----------------------------------------------------------------------
    section('4. persistence across a full server restart');
    // -----------------------------------------------------------------------
    const server2 = new LunarServer({ port, dbPath: DB_PATH, marketSyncIntervalSeconds: 0 });
    await server2.start();
    const { client: client2, welcome: welcome2 } = await joinClient(url, 'probe-joiner-2');
    const bases2 = welcome2['bases'] as PersistedBaseView[] | undefined;
    const omega2 = bases2?.find((v) => v.base.base_id === 'base-omega');
    check(
      'fresh shard process still syncs the persisted colony',
      omega2 !== undefined && omega2.modules.length === 2,
    );
    const serverViews = await server2.listBaseViews();
    check('listBaseViews() reads the DB truth', serverViews.some((v) => v.base.base_id === 'base-omega'));
    client2.close();
    await server2.stop();
    await seeder.close();
  }

  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Spec 48 Phase 1 probe: ${passed} passed, ${failed} failed`);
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
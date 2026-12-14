/**
 * Spec 48 Phase 2 probe — 24/7 Macro-Simulator & Restart Catch-Up.
 *
 * Pure Node (NullEngine-safe: no DOM/canvas/GLB/Babylon): drives
 * `OfflineBaseSimulator` against (A) an in-memory fake `OfflineSimDatabase`
 * with a controlled clock and (B) a real `LunarServer` on a temp SQLite DB,
 * verifying the Spec 48 §2.2 contract:
 *
 *   1. Module hygiene — the simulator imports nothing but the pure
 *      `src/base/*` state machines and a type-only database contract.
 *   2. Deterministic lunar sun model — equatorial L_sun(t) over the 29.53-day
 *      synodic day (day/night half-cycles, unit direction vector).
 *   3. Pure production helpers — smelter feed/yield laws + hopper validation.
 *   4. One 1 Hz daytime pass (1 h window) — solar generation charges the
 *      battery SoC, hydroponics harvest food packs into the hopper, the
 *      smelter converts regolith → metal + slag, the purifier distills ice
 *      and bottles surplus LOX, and every module row persists state +
 *      `last_sim_ts`.
 *   5. Lunar-night blackout — a battery-less base blackouts (emergency flag),
 *      gating every consumer (no food, no metal, purifier paused) while the
 *      standing contents are preserved.
 *   6. Restart catch-up — a *fresh* simulator process integrating a 4 h gap
 *      in bounded 60 s steps (240 steps) preserves continuous production and
 *      logs an `OFFLINE_CATCHUP` activity event.
 *   7. Bounded catch-up cap — `maxCatchupSeconds` clamps an unbounded gap.
 *   8. Live row rebuild — an externally installed module changes the next
 *      pass's simulation without a restart (SQLite rows are the truth).
 *   9. Real `LunarServer` wiring — the 1 Hz timer boots with the server,
 *      the boot catch-up lands in `activity_logs`, `last_sim_ts` advances
 *      every pass, and `stop()` halts the simulator.
 *
 * Run from `games/lunar-frontier`: npx tsx scripts/probe-spec48-phase2.ts
 */

import fs from 'node:fs';

import DatabaseManager from '../src/database';
import type { BaseModuleKind, BaseModuleRow, BaseModuleUpdate, PlayerBaseRow } from '../src/database';
import LunarServer, { DEFAULT_PORT } from '../src/server/LunarServer';
import {
  LUNAR_SOLAR_NOON_ELEVATION_RAD,
  LUNAR_SYNODIC_DAY_S,
  OfflineBaseSimulator,
  defaultSmelterState,
  defaultStorageHopperState,
  lunarSunDirectionAt,
  lunarSunElevationRad,
  smelterFeedRateKgS,
  stepSmelter,
  validateStorageHopperShape,
  type OfflineSimDatabase,
  type SimActivityEvent,
} from '../src/server/OfflineBaseSimulator';
import { deserializePowerGridState } from '../src/base/BasePowerGrid';
import {
  defaultWaterPurifierState,
  deserializeWaterPurifierState,
  serializeWaterPurifierState,
} from '../src/base/WaterPurifier';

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
const close = (v: number, eps: number): boolean => Math.abs(v) <= eps;

/** One synodic lunar day in epoch millis (29.530588 Earth days). */
const SYNODIC_MS = LUNAR_SYNODIC_DAY_S * 1000;
/** Local-noon epoch (quarter synodic day): sun at maximum elevation. */
const T_NOON_MS = SYNODIC_MS / 4;
/** Deep-night epoch (three-quarter synodic day): sun far below the horizon. */
const T_NIGHT_MS = (3 * SYNODIC_MS) / 4;

// ---------------------------------------------------------------------------
// In-memory fake of the structural OfflineSimDatabase contract
// ---------------------------------------------------------------------------

class FakeSimDb implements OfflineSimDatabase {
  readonly bases: PlayerBaseRow[] = [];
  readonly modules: BaseModuleRow[] = [];

  async listBases(): Promise<PlayerBaseRow[]> {
    return this.bases.map((b) => ({ ...b }));
  }

  async listBaseModules(baseId?: string): Promise<BaseModuleRow[]> {
    return this.modules
      .filter((m) => baseId === undefined || m.base_id === baseId)
      .map((m) => ({ ...m }));
  }

  async updateBaseModule(moduleId: string, updates: BaseModuleUpdate): Promise<number> {
    const row = this.modules.find((m) => m.module_id === moduleId);
    if (row === undefined) return 0;
    Object.assign(row, updates);
    return 1;
  }
}

interface SeedOptions {
  baseId: string;
  ownerId?: string;
  /** `last_sim_ts` stamped on every module row (the downtime anchor). */
  lastSimTs: number;
  /** Include a Tier-1 battery vault (250 kWh). Default true. */
  withBattery?: boolean;
  /** Regolith feedstock seeded into the storage hopper (kg). */
  regolithKg?: number;
  /** Permafrost ice seeded into the purifier intake hopper (kg). */
  iceKg?: number;
}

/** Seed one fully-armed colony: solar, battery, purifier, vat, smelter, hopper. */
function seedColony(db: FakeSimDb, opts: SeedOptions): void {
  db.bases.push({
    base_id: opts.baseId,
    owner_id: opts.ownerId ?? 'player-1',
    name: `${opts.baseId} colony`,
    x: 0,
    y: 0,
    z: 0,
    claim_id: null,
    heraldry_json: null,
    created_at: 0,
  });
  const withBattery = opts.withBattery ?? true;
  const kinds: Array<[string, BaseModuleKind, number, string]> = [
    ['mod-solar', 'solar_array', 1, '{}'],
  ];
  if (withBattery) kinds.push(['mod-batt', 'battery_vault', 1, '{}']);
  kinds.push(
    [
      'mod-purifier',
      'water_purifier',
      1,
      serializeWaterPurifierState({
        ...defaultWaterPurifierState(),
        hopperIceKg: opts.iceKg ?? 0,
      }),
    ],
    // '{}' fails envelope validation → the vat boots on its fresh defaults
    // (4 columns, full 50 L nutrient buffer).
    ['mod-vat', 'hydroponic_vat', 1, '{}'],
    ['mod-smelter', 'regolith_smelter', 1, '{}'],
    [
      'mod-hopper',
      'storage_hopper',
      1,
      JSON.stringify({ ...defaultStorageHopperState(), regolithKg: opts.regolithKg ?? 0 }),
    ],
  );
  kinds.forEach(([moduleId, kind, tier, stateJson], i) => {
    db.modules.push({
      module_id: moduleId,
      base_id: opts.baseId,
      kind,
      tier,
      x: i * 4,
      y: 0,
      z: 0,
      yaw: 0,
      state_json: stateJson,
      last_sim_ts: opts.lastSimTs,
    });
  });
}

/** Read one module row back out of the fake DB (never undefined in probes). */
function rowOf(db: FakeSimDb, moduleId: string): BaseModuleRow {
  const row = db.modules.find((m) => m.module_id === moduleId);
  if (row === undefined) throw new Error(`missing module row ${moduleId}`);
  return row;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const DB_PATH = './.probe-spec48-p2.db';
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  // -------------------------------------------------------------------------
  section('1. module hygiene: NullEngine-safe, server-only imports');
  // -------------------------------------------------------------------------
  {
    const src = fs.readFileSync('src/server/OfflineBaseSimulator.ts', 'utf8');
    check('no Babylon.js imports', !src.includes('@babylonjs'));
    check(
      'no native sqlite driver imports',
      !/from ['"](sqlite3|better-sqlite3|node:sqlite)['"]/.test(src),
    );
    check(
      'no DOM/canvas globals referenced',
      !/\b(document|window)\s*[.[]/.test(src) && !src.includes('localStorage'),
    );
    const importSources = [...src.matchAll(/from ['"]([^'"]+)['"]/g)].map((m) => m[1]);
    check(
      'imports resolve to pure base modules + database contract only',
      importSources.length > 0 &&
        importSources.every(
          (s) => s.startsWith('../base/') || s === '../database' || s === '../database.ts',
        ),
      importSources.join(', '),
    );
    check(
      'database contract is import type only',
      /import type \{[^}]+\} from ['"]\.\.\/database(\.ts)?['"]/.test(src),
    );
  }

  // -------------------------------------------------------------------------
  section('2. deterministic lunar sun model (L_sun(t))');
  // -------------------------------------------------------------------------
  {
    check(
      'elevation is horizon-anchored at epoch 0',
      close(lunarSunElevationRad(0), 1e-9),
      String(lunarSunElevationRad(0)),
    );
    check(
      'elevation peaks at quarter synodic day (local noon)',
      close(lunarSunElevationRad(T_NOON_MS) - LUNAR_SOLAR_NOON_ELEVATION_RAD, 1e-9),
    );
    check(
      'elevation is negative at three quarters (lunar night)',
      lunarSunElevationRad(T_NIGHT_MS) < 0,
      String(lunarSunElevationRad(T_NIGHT_MS)),
    );
    check(
      'elevation is periodic over one synodic day',
      close(lunarSunElevationRad(SYNODIC_MS) - lunarSunElevationRad(0), 1e-9),
    );
    let dirOk = true;
    for (const t of [0, SYNODIC_MS / 8, T_NOON_MS, SYNODIC_MS / 2, T_NIGHT_MS, SYNODIC_MS]) {
      const d = lunarSunDirectionAt(t);
      const len = Math.hypot(d.x, d.y, d.z);
      if (!close(len - 1, 1e-12)) dirOk = false;
      // z component must share the sign of the elevation (z↑ world frame).
      if (d.z * lunarSunElevationRad(t) < -1e-15) dirOk = false;
    }
    check('sun direction is a unit vector consistent with elevation', dirOk);
  }

  // -------------------------------------------------------------------------
  section('3. pure production helpers (smelter + hopper)');
  // -------------------------------------------------------------------------
  {
    check('smelter tier-1 feed rate is 0.25 kg/s', smelterFeedRateKgS(1) === 0.25);
    check(
      'smelter tier-3 feed rate is 0.55 kg/s',
      close(smelterFeedRateKgS(3) - 0.55, 1e-12),
    );
    check(
      'smelter feed rate clamps degenerate tiers to 1',
      smelterFeedRateKgS(0) === 0.25 && smelterFeedRateKgS(Number.NaN) === 0.25,
    );

    const idle = defaultSmelterState();
    check(
      'smelter no-ops without feedstock',
      stepSmelter(idle, 1, 0, true, 60).consumedKg === 0 && idle.processedRegolithKg === 0,
    );
    check('smelter no-ops unpowered', stepSmelter(idle, 1, 10, false, 60).consumedKg === 0);
    const paused = defaultSmelterState();
    paused.running = false;
    check('smelter no-ops paused', stepSmelter(paused, 1, 10, true, 60).consumedKg === 0);

    const fed = defaultSmelterState();
    const res = stepSmelter(fed, 1, 100, true, 60);
    check(
      'smelter consumes min(feed·dt, available) = 15 kg',
      close(res.consumedKg - 15, 1e-9),
      String(res.consumedKg),
    );
    check(
      'smelter yields 35% metal + 58% slag',
      close(res.metalKg - 5.25, 1e-9) && close(res.slagKg - 8.7, 1e-9),
    );

    check(
      'hopper validator accepts defaults',
      validateStorageHopperShape(defaultStorageHopperState()),
    );
    check(
      'hopper validator rejects negative mass',
      !validateStorageHopperShape({ ...defaultStorageHopperState(), regolithKg: -1 }),
    );
    check(
      'hopper validator rejects fractional counts',
      !validateStorageHopperShape({ ...defaultStorageHopperState(), foodPacks: 1.5 }),
    );
    check(
      'hopper validator rejects garbage',
      !validateStorageHopperShape(null) &&
        !validateStorageHopperShape('x') &&
        !validateStorageHopperShape({}),
    );
  }

  // -------------------------------------------------------------------------
  section('4. one daytime 1 Hz pass (1 h window, full colony)');
  // -------------------------------------------------------------------------
  const dayDb = new FakeSimDb();
  const dayEvents: SimActivityEvent[] = [];
  {
    seedColony(dayDb, {
      baseId: 'base-day',
      lastSimTs: T_NOON_MS - 3_600_000,
      regolithKg: 100,
      iceKg: 500,
    });
    const sim = new OfflineBaseSimulator(dayDb, {
      clock: { nowMs: () => T_NOON_MS },
      intervalSeconds: 0, // manual tick only
      onActivity: (e) => {
        dayEvents.push(e);
      },
    });
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-day');
    check('pass produces exactly one base report', r !== undefined);
    if (r !== undefined) {
      check(
        'integrates the full 3600 s downtime window',
        close(r.simulatedSeconds - 3600, 1),
        String(r.simulatedSeconds),
      );
      check('uses bounded 60 s catch-up steps (60 steps)', r.stepCount === 60, String(r.stepCount));
      check('capacity is 1 vault cell = 250 kWh', r.capacityKwh === 250, String(r.capacityKwh));
      check('no blackout in lunar day', !r.isBlackout);
      check(
        'solar generation charges the battery (0 < SoC ≤ E_cap)',
        r.socKwh > 5 && r.socKwh <= 250,
        String(r.socKwh),
      );
      check('generation is live at pass end', r.pGenKw > 0, String(r.pGenKw));
      check(
        'hydroponics harvest ~20 food packs (3600 s / 180 s cycle)',
        r.hopper.foodPacks >= 18 && r.hopper.foodPacks <= 22,
        String(r.hopper.foodPacks),
      );
      check(
        'smelter converts 100 kg regolith → 35 kg metal',
        close(r.hopper.metalKg - 35, 0.05),
        String(r.hopper.metalKg),
      );
      check(
        'smelter deposits 58 kg slag',
        close(r.hopper.slagKg - 58, 0.05),
        String(r.hopper.slagKg),
      );
      check('hopper regolith feedstock is consumed', r.hopper.regolithKg < 0.01);
      check(
        'surplus LOX is bottled into cylinders',
        r.hopper.loxCylinders >= 8 && r.hopper.loxCylinders <= 20,
        String(r.hopper.loxCylinders),
      );
      check(
        'OFFLINE_CATCHUP activity event emitted',
        dayEvents.some((e) => e.type === 'OFFLINE_CATCHUP'),
      );
      check('peek() snapshots the cached base', sim.peek('base-day')?.socKwh === r.socKwh);
    }

    // -- persistence: every row stamped, simulated state written back --------
    const rows = await dayDb.listBaseModules('base-day');
    check(
      'every module row last_sim_ts advanced to the pass instant',
      rows.length > 0 && rows.every((m) => m.last_sim_ts === T_NOON_MS),
    );
    const hopperState: unknown = JSON.parse(rowOf(dayDb, 'mod-hopper').state_json);
    check(
      'hopper state_json round-trips the simulated inventory',
      validateStorageHopperShape(hopperState) &&
        hopperState !== null &&
        (hopperState as { foodPacks: number }).foodPacks === (r?.hopper.foodPacks ?? -1),
    );
    check(
      'power anchor state_json is a valid versioned grid envelope',
      deserializePowerGridState(rowOf(dayDb, 'mod-solar').state_json) !== null,
    );
    const purifierPersisted = deserializeWaterPurifierState(rowOf(dayDb, 'mod-purifier').state_json);
    check(
      'purifier reservoir settles at the electrolysis floor (200 L)',
      purifierPersisted !== null && close(purifierPersisted.waterReservoirL - 200, 2),
      purifierPersisted === null ? 'null envelope' : String(purifierPersisted.waterReservoirL),
    );
    check(
      'purifier consumed its 500 kg ice feedstock',
      purifierPersisted !== null && purifierPersisted.hopperIceKg < 1e-6,
    );
  }

  // -------------------------------------------------------------------------
  section('5. lunar-night blackout gates every consumer (battery-less base)');
  // -------------------------------------------------------------------------
  {
    const nightDb = new FakeSimDb();
    const nightEvents: SimActivityEvent[] = [];
    seedColony(nightDb, {
      baseId: 'base-night',
      lastSimTs: T_NIGHT_MS - 600_000,
      withBattery: false,
      regolithKg: 50,
      iceKg: 100,
    });
    const sim = new OfflineBaseSimulator(nightDb, {
      clock: { nowMs: () => T_NIGHT_MS },
      intervalSeconds: 0,
      onActivity: (e) => {
        nightEvents.push(e);
      },
    });
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-night');
    check('pass produces the night base report', r !== undefined);
    if (r !== undefined) {
      check('battery-less base has zero capacity', r.capacityKwh === 0);
      check('emergency blackout flag raised at night', r.isBlackout);
      check('BASE_BLACKOUT event emitted', nightEvents.some((e) => e.type === 'BASE_BLACKOUT'));
      check('hydroponics paused: no food packs', r.hopper.foodPacks === 0);
      check('smelter paused: no metal produced', r.hopper.metalKg === 0);
      check('smelter paused: regolith feedstock preserved', r.hopper.regolithKg === 50);
      check(
        'purifier paused: ice feedstock preserved',
        (deserializeWaterPurifierState(rowOf(nightDb, 'mod-purifier').state_json)?.hopperIceKg ??
          -1) === 100,
      );
      check('uses bounded 60 s steps (10 steps)', r.stepCount === 10, String(r.stepCount));
    }
  }

  // -------------------------------------------------------------------------
  section('6. restart catch-up: fresh process integrates a 4 h gap');
  // -------------------------------------------------------------------------
  let daySocAfterRestart = 0;
  {
    // Same DB as section 4 (state persisted at T_NOON_MS), but a *fresh*
    // simulator instance — exactly what a server restart looks like.
    const restartEvents: SimActivityEvent[] = [];
    const sim = new OfflineBaseSimulator(dayDb, {
      clock: { nowMs: () => T_NOON_MS + 4 * 3_600_000 },
      intervalSeconds: 0,
      onActivity: (e) => {
        restartEvents.push(e);
      },
    });
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-day');
    check('restart pass produces the base report', r !== undefined);
    if (r !== undefined) {
      daySocAfterRestart = r.socKwh;
      check(
        'integrates the full 14400 s downtime',
        close(r.simulatedSeconds - 14_400, 1),
        String(r.simulatedSeconds),
      );
      check('fast-integrates in bounded 60 s steps (240 steps)', r.stepCount === 240, String(r.stepCount));
      const catchup = restartEvents.find((e) => e.type === 'OFFLINE_CATCHUP');
      check(
        'OFFLINE_CATCHUP event carries the simulated-seconds delta',
        catchup !== undefined &&
          typeof catchup.delta['simulatedSeconds'] === 'number' &&
          close((catchup.delta['simulatedSeconds'] as number) - 14_400, 1),
      );
      check(
        'hydroponics continued producing across the gap (20 + 80 packs)',
        r.hopper.foodPacks >= 95 && r.hopper.foodPacks <= 105,
        String(r.hopper.foodPacks),
      );
      check(
        'battery kept charging through the catch-up window',
        r.socKwh > 20 && r.socKwh <= 250,
        String(r.socKwh),
      );
      check('still daytime 4 h after local noon: no blackout', !r.isBlackout);
    }
  }

  // -------------------------------------------------------------------------
  section('7. bounded catch-up cap (maxCatchupSeconds)');
  // -------------------------------------------------------------------------
  {
    const capDb = new FakeSimDb();
    seedColony(capDb, {
      baseId: 'base-cap',
      // 2-day outage — far beyond the 600 s cap.
      lastSimTs: T_NOON_MS - 2 * 24 * 3_600_000,
      regolithKg: 10,
    });
    const sim = new OfflineBaseSimulator(capDb, {
      clock: { nowMs: () => T_NOON_MS },
      intervalSeconds: 0,
      maxCatchupSeconds: 600,
    });
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-cap');
    check('cap pass produces the base report', r !== undefined);
    if (r !== undefined) {
      check('downtime clamps to the 600 s cap', close(r.simulatedSeconds, 600), String(r.simulatedSeconds));
      check('cap integrates in 10 bounded steps', r.stepCount === 10, String(r.stepCount));
    }
  }

  // -------------------------------------------------------------------------
  section('8. live row rebuild: externally installed module joins next pass');
  // -------------------------------------------------------------------------
  {
    // Install a second battery vault directly into the DB (as the delegation
    // engine or a second client would), without restarting the simulator.
    dayDb.modules.push({
      module_id: 'mod-batt2',
      base_id: 'base-day',
      kind: 'battery_vault',
      tier: 1,
      x: 100,
      y: 0,
      z: 0,
      yaw: 0,
      state_json: '{}',
      last_sim_ts: T_NOON_MS + 4 * 3_600_000,
    });
    const sim = new OfflineBaseSimulator(dayDb, {
      clock: { nowMs: () => T_NOON_MS + 4 * 3_600_000 },
      intervalSeconds: 0,
    });
    const report = await sim.tick();
    const r = report.bases.find((b) => b.baseId === 'base-day');
    check(
      'new vault raises capacity to 500 kWh on the next pass',
      r !== undefined && r.capacityKwh === 500,
      r === undefined ? 'no report' : String(r.capacityKwh),
    );
    check('catch-up SoC survived the rebuild', r !== undefined && r.socKwh > 20, String(r?.socKwh));
    check(
      'daySocAfterRestart recorded for continuity check',
      daySocAfterRestart > 20,
      String(daySocAfterRestart),
    );
  }

  // -------------------------------------------------------------------------
  section('9. real LunarServer: 1 Hz timer + activity_logs persistence');
  // -------------------------------------------------------------------------
  {
    const seedDb = new DatabaseManager(DB_PATH);
    await seedDb.initialize();
    const bootNow = Date.now();
    await seedDb.createBase({
      base_id: 'base-live',
      owner_id: 'player-live',
      name: 'Live Colony',
      x: 0,
      y: 0,
      z: 0,
      created_at: bootNow,
    });
    const liveModules: Array<[string, BaseModuleKind, string]> = [
      ['live-solar', 'solar_array', '{}'],
      ['live-batt', 'battery_vault', '{}'],
      [
        'live-purifier',
        'water_purifier',
        serializeWaterPurifierState({ ...defaultWaterPurifierState(), hopperIceKg: 200 }),
      ],
      ['live-vat', 'hydroponic_vat', '{}'],
      ['live-smelter', 'regolith_smelter', '{}'],
      [
        'live-hopper',
        'storage_hopper',
        JSON.stringify({ ...defaultStorageHopperState(), regolithKg: 50 }),
      ],
    ];
    for (const [moduleId, kind, stateJson] of liveModules) {
      await seedDb.createBaseModule({
        module_id: moduleId,
        base_id: 'base-live',
        kind,
        tier: 1,
        x: 0,
        y: 0,
        z: 0,
        state_json: stateJson,
        last_sim_ts: bootNow - 3_600_000,
      });
    }
    await seedDb.close();

    const port = DEFAULT_PORT + 749; // reserved for the Spec 48 Phase 2 probe
    const server = new LunarServer({
      port,
      dbPath: DB_PATH,
      marketSyncIntervalSeconds: 0,
    });
    await server.start();
    check('server.start() boots the 1 Hz macro-simulator', server.baseSim.isRunning());

    // Let at least two 1 Hz passes land (boot catch-up + timer ticks).
    await sleep(2_600);

    const liveDb = new DatabaseManager(DB_PATH);
    await liveDb.initialize();
    const feed = await liveDb.listActivityLogs({ baseId: 'base-live' });
    const catchupRow = feed.find((f) => f.event_type === 'OFFLINE_CATCHUP');
    check(
      'boot catch-up persisted an OFFLINE_CATCHUP row in activity_logs',
      catchupRow !== undefined,
      `feed types: ${feed.map((f) => f.event_type).join(', ') || '(none)'}`,
    );
    if (catchupRow !== undefined) {
      let delta: Record<string, unknown> = {};
      try {
        delta = JSON.parse(catchupRow.delta_json) as Record<string, unknown>;
      } catch {
        /* malformed delta → assertion below fails */
      }
      check(
        'activity delta records ≥ 3500 simulated seconds',
        typeof delta['simulatedSeconds'] === 'number' && (delta['simulatedSeconds'] as number) >= 3500,
        String(delta['simulatedSeconds']),
      );
      check('activity row is player-scoped to the base owner', catchupRow.player_id === 'player-live');
    }
    const liveModules2 = await liveDb.listBaseModules('base-live');
    check(
      '1 Hz passes advance last_sim_ts on every module row',
      liveModules2.length === 6 &&
        liveModules2.every((m) => m.last_sim_ts >= bootNow - 1_000),
      liveModules2.map((m) => m.last_sim_ts).join(','),
    );
    check(
      'server.baseSim.peek() exposes the live base snapshot',
      server.baseSim.peek('base-live') !== null,
    );

    await server.stop();
    check('server.stop() halts the macro-simulator', !server.baseSim.isRunning());
    await liveDb.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Spec 48 Phase 2 probe: ${passed} passed, ${failed} failed`);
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
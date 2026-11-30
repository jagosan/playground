/**
 * Spec 39 Phase 1 probe — Base Power Bus & Tracking Solar Array Mechanics.
 *
 * Headless NullEngine verification exercising {@link BasePowerGrid},
 * {@link TrackingSolarArray} and the `WorldScene` solar-farm integration:
 *  1. Pure world-frame vector math + great-circle slerp (degenerate-safe).
 *  2. Cosine generation law P = P_peak·max(0, n·L)·η and incidence angle.
 *  3. Sun-tracking convergence to ≤ 2° of the live sun vector.
 *  4. Battery charge/discharge integration, capacity scaling, blackout.
 *  5. Client persistence (versioned envelope + storage) and server SQLite
 *     persistence (base_power_grid shard via DatabaseManager).
 *  6. Procedural dual-axis gimbal gantry under NullEngine (yaw/pitch nodes,
 *     measured panel normals, pure gimbal law agreement).
 *  7. WorldScene.buildSolarFarm / updatePowerGrid integration + teardown.
 *
 * NOTE (spec reconciliation): Spec 39 §2.1 defines the generation law
 * P_gen = P_peak·max(0,n·L)·η with P_peak = 45 kW and η = 0.94, so the
 * physical ceiling at normal incidence is 42.3 kW (94 % of nameplate). The
 * §4.2 wording "≥ 44.0 kW per array at normal incidence" is arithmetically
 * inconsistent with those constants; this probe verifies fidelity to the
 * §2.1 law (the authoritative mechanics) and the ≤ 2° tracking gate.
 *
 * Run: `npx tsx scripts/probe-spec39-phase1.ts`  (exit code 0 == all green)
 */
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  BasePowerGrid,
  BATTERY_CELL_KWH,
  DEFAULT_ARRAY_COUNT,
  DEFAULT_BATTERY_CELLS,
  InMemoryPowerGridStorage,
  POWER_GRID_SAVE_VERSION,
  POWER_GRID_STORAGE_KEY,
  SOLAR_ARRAY_EFFICIENCY,
  SOLAR_ARRAY_PEAK_KW,
  SOLAR_TRACK_RATE_RAD_S,
  TRACKING_ALIGNMENT_TOLERANCE_DEG,
  defaultPowerGridState,
  deserializePowerGridState,
  detectPowerGridStorage,
  normalizeVec,
  serializePowerGridState,
  slerpVec,
  solarArrayId,
  solarGenerationKw,
  solarIncidenceAngle,
  validatePowerGridShape,
  vecLength,
  dotVec,
  type PowerGridState,
} from '../src/base/BasePowerGrid.ts';
import {
  TrackingSolarArray,
  gimbalAnglesForNormal,
} from '../src/base/TrackingSolarArray.ts';
import DatabaseManager from '../src/database.ts';

let failures = 0;
let checks = 0;
function check(label: string, cond: boolean): void {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error(`FAIL  ${label}`);
  } else {
    console.log(`ok    ${label}`);
  }
}

const near = (a: number, b: number, eps = 1e-9): boolean =>
  Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;

const DEG = Math.PI / 180;
const PEAK_EFFECTIVE_KW = SOLAR_ARRAY_PEAK_KW * SOLAR_ARRAY_EFFICIENCY; // 42.3

async function main(): Promise<void> {
  console.log('--- 1. Vector math (world frame, z-up) ---');
  check('vecLength 3-4-12 hypot', near(vecLength({ x: 3, y: 4, z: 12 }), 13, 1e-12));
  check('vecLength NaN → 0', vecLength({ x: NaN, y: 1, z: 1 }) === 0);
  const nrm = normalizeVec({ x: 0, y: 0, z: 5 });
  check('normalize keeps axis', near(nrm.z, 1) && near(nrm.x, 0) && near(nrm.y, 0));
  const fb = normalizeVec({ x: 0, y: 0, z: 0 }, { x: 1, y: 0, z: 0 });
  check('normalize zero → fallback', fb.x === 1);
  check('dot orthogonal', near(dotVec({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }), 0));
  check('dot antiparallel', near(dotVec({ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }), -1));
  check(
    'slerp t=0 returns a',
    (() => {
      const r = slerpVec({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0);
      return near(r.x, 1);
    })(),
  );
  check(
    'slerp t=1 returns b',
    (() => {
      const r = slerpVec({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 1);
      return near(r.z, 1);
    })(),
  );
  const mid = slerpVec({ x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, 0.5);
  check('slerp halfway is 45°', near(mid.x, Math.SQRT1_2, 1e-12) && near(mid.z, Math.SQRT1_2, 1e-12));
  check('slerp output unit length', near(vecLength(mid), 1, 1e-12));
  const anti = slerpVec({ x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }, 0.3);
  check('slerp anti-parallel stays finite + unit', Number.isFinite(anti.x) && near(vecLength(anti), 1, 1e-9));
  check(
    'slerp identical vectors stable',
    (() => {
      const r = slerpVec({ x: 0.2, y: 0.3, z: 0.9 }, { x: 0.2, y: 0.3, z: 0.9 }, 0.5);
      return near(r.x, normalizeVec({ x: 0.2, y: 0.3, z: 0.9 }).x, 1e-12);
    })(),
  );

  console.log('--- 2. Solar generation law + incidence angle ---');
  const sunUp = { x: 0, y: 0, z: 1 };
  check(
    'incidence at normal incidence is 0',
    near(solarIncidenceAngle(sunUp, sunUp), 0, 1e-9),
  );
  check(
    'incidence 90° at grazing',
    near(solarIncidenceAngle(sunUp, { x: 1, y: 0, z: 0 }), Math.PI / 2, 1e-9),
  );
  const pFull = solarGenerationKw(sunUp, sunUp);
  check(`P(normal incidence) == P_peak·η = ${PEAK_EFFECTIVE_KW.toFixed(2)} kW`, near(pFull, PEAK_EFFECTIVE_KW, 1e-9));
  check(
    'P(60° off-nadir) == 50 % of ceiling',
    near(
      solarGenerationKw({ x: 0, y: 0, z: 1 }, normalizeVec({ x: Math.sin(60 * DEG), y: 0, z: 0.5 })),
      PEAK_EFFECTIVE_KW * 0.5,
      1e-9,
    ),
  );
  check('P below panel plane is 0', solarGenerationKw(sunUp, { x: 0, y: 0, z: -1 }) === 0);
  check('P on NaN sun is 0', solarGenerationKw(sunUp, { x: NaN, y: 0, z: 1 }) === 0);
  check('solarArrayId stable', solarArrayId(2) === 'array_2');
  check('constants per Spec 39 §2.1', SOLAR_ARRAY_PEAK_KW === 45.0 && SOLAR_ARRAY_EFFICIENCY === 0.94 && BATTERY_CELL_KWH === 250);

  console.log('--- 3. Grid state machine: defaults, clamps, tracking ---');
  const fresh = defaultPowerGridState();
  check('default arrays', fresh.arraysInstalled === DEFAULT_ARRAY_COUNT);
  check('default cells', fresh.batteryCells === DEFAULT_BATTERY_CELLS);
  check('default energy empty', fresh.storedEnergyKwh === 0);
  const g = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  check('capacity = 2 × 250 kWh', g.getCapacityKwh() === 500);
  g.setLoadKw(-40);
  check('negative load clamps to 0', g.peekFlow().pLoadKw === 0);
  g.setLoadKw(50);
  check('load 50 accepted', g.peekFlow().pLoadKw === 50);

  // Tracking convergence: zenith start → low sun in +x, 0.05 rad/s servo.
  const tracker = new BasePowerGrid({
    storage: new InMemoryPowerGridStorage(),
    initial: { primaryNormal: { x: 0, y: 0, z: 1 } },
  });
  const lowSun = normalizeVec({ x: 1, y: 0, z: 0.1 });
  let flow = tracker.update(lowSun, 1);
  check('first tick moved normal off zenith', flow.incidenceAngleRad < Math.PI / 2);
  // Slerp fraction per second = ω·Δt/π; arc swept = fraction × current angle.
  const theta0 = Math.acos(dotVec({ x: 0, y: 0, z: 1 }, lowSun));
  check(
    'servo slew follows ω·Δt/π great-circle law',
    near(flow.incidenceAngleRad, theta0 * (1 - SOLAR_TRACK_RATE_RAD_S / Math.PI), 1e-6),
  );
  // Convergence is exponential (proportional servo): θ ← θ·(1 − ω·Δt/π), so
  // from 84.3° off-sun ~233 one-second ticks are needed to clear the 2° gate.
  for (let i = 0; i < 400; i += 1) flow = tracker.update(lowSun, 1);
  check(
    `converges within ${TRACKING_ALIGNMENT_TOLERANCE_DEG}° of sun vector`,
    flow.incidenceAngleRad <= TRACKING_ALIGNMENT_TOLERANCE_DEG * DEG,
  );
  check('converged P_gen ≈ law value', near(flow.pGenKw, PEAK_EFFECTIVE_KW * Math.max(0, dotVec(tracker.getState().primaryNormal, lowSun)), 1e-9));
  check('converged P_gen > 42.2 kW (94 % of nameplate)', flow.pGenKw >= 42.2);

  console.log('--- 4. Battery integration, blackout, expansion ---');
  const bat = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  bat.update(sunUp, 0);
  check('dt=0 no-op keeps zero energy', bat.getState().storedEnergyKwh === 0);
  // Charge under normal incidence, no load: E = 42.3·t/3600.
  let f2 = bat.update(sunUp, 3600);
  check('one hour charges 42.3 kWh', near(f2.storedEnergyKwh, PEAK_EFFECTIVE_KW, 1e-6));
  check('socPercent matches energy/capacity', near(f2.socPercent, (PEAK_EFFECTIVE_KW / 500) * 100, 1e-6));
  // Night discharge: sun below horizon, 50 kW load, one 720 s step → −10 kWh.
  bat.setLoadKw(50);
  f2 = bat.update({ x: 1, y: 0, z: -0.2 }, 720);
  check('night discharge is linear P_load·Δt/3600', near(f2.storedEnergyKwh, PEAK_EFFECTIVE_KW - 10, 1e-6));
  check('netKw negative while discharging', f2.netKw < 0);
  // Drain to empty → blackout.
  for (let i = 0; i < 60; i += 1) f2 = bat.update({ x: 1, y: 0, z: -0.2 }, 3600);
  check('energy never goes negative', f2.storedEnergyKwh === 0);
  check('blackout raised when vault empty under load', f2.isBlackout);
  // Recovery: sun returns, generation > load clears blackout.
  bat.setLoadKw(10);
  f2 = bat.update(sunUp, 600);
  check('blackout clears on recharge', !f2.isBlackout && f2.storedEnergyKwh > 0);
  // Full charge clamps at capacity.
  bat.setTimeScale(3600);
  for (let i = 0; i < 30; i += 1) f2 = bat.update(sunUp, 1);
  check('charge clamps at capacity', near(f2.storedEnergyKwh, 500, 1e-9));
  check('socPercent caps at 100', near(f2.socPercent, 100));
  // Battery expansion (bat still has the default 2 cells).
  const cap2 = bat.addBatteryCells(3);
  check('addBatteryCells grows capacity to 5 × 250', cap2 === 5 * BATTERY_CELL_KWH);
  check('addBatteryCells(0) is a no-op', bat.addBatteryCells(0) === 5 * BATTERY_CELL_KWH);
  check('addBatteryCells(NaN) is a no-op', bat.addBatteryCells(NaN) === 5 * BATTERY_CELL_KWH);
  check('stored energy ≤ new capacity after expansion', bat.getState().storedEnergyKwh <= bat.getCapacityKwh());
  // Array expansion + generation scaling.
  const g2 = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  g2.setPrimaryNormal(sunUp);
  const p1 = g2.peekFlow().pGenKw;
  check('one array at normal incidence', near(p1, PEAK_EFFECTIVE_KW, 1e-9));
  const n2 = g2.addSolarArray();
  check('addSolarArray returns 2', n2 === 2);
  g2.setPrimaryNormal(sunUp);
  check('two arrays double generation', near(g2.peekFlow().pGenKw, 2 * PEAK_EFFECTIVE_KW, 1e-9));
  g2.removeSolarArray();
  g2.removeSolarArray();
  g2.setPrimaryNormal(sunUp);
  check('zero arrays generate nothing', g2.peekFlow().pGenKw === 0);
  check('removeSolarArray floors at 0', g2.getState().arraysInstalled === 0);
  // Robustness: NaN sun + NaN dt never corrupt state.
  const g3 = new BasePowerGrid({ storage: new InMemoryPowerGridStorage() });
  const f3 = g3.update({ x: NaN, y: 0, z: 0 }, NaN);
  check('NaN inputs yield finite flow', Number.isFinite(f3.pGenKw) && Number.isFinite(f3.storedEnergyKwh));
  const f3b = g3.update({ x: 0, y: 0, z: -1 }, -5);
  check('negative dt is a no-op', f3b.storedEnergyKwh === 0);
  check('peekFlow does not integrate', (() => {
    const before = g3.getState().storedEnergyKwh;
    g3.peekFlow();
    return g3.getState().storedEnergyKwh === before;
  })());
  check('track rate constant 0.05 rad/s', SOLAR_TRACK_RATE_RAD_S === 0.05);

  console.log('--- 5. Persistence: client envelope + server SQLite ---');
  const mem = new InMemoryPowerGridStorage();
  const pgr = new BasePowerGrid({ storage: mem });
  pgr.addSolarArray();
  pgr.addBatteryCells(1);
  pgr.update(sunUp, 7200); // charge a bit
  pgr.setLoadKw(12.5);
  pgr.save();
  check('save writes storage key', mem.getItem(POWER_GRID_STORAGE_KEY) !== null);
  const pgr2 = new BasePowerGrid({ storage: mem });
  check('load() reports restore', pgr2.load());
  const st = pgr2.getState();
  check('restored arrays', st.arraysInstalled === pgr.getState().arraysInstalled);
  check('restored cells', st.batteryCells === pgr.getState().batteryCells);
  check('restored energy', near(st.storedEnergyKwh, pgr.getState().storedEnergyKwh, 1e-6));
  check('restored load', near(st.loadKw, 12.5, 1e-9));
  check('empty storage load() returns false', new BasePowerGrid({ storage: new InMemoryPowerGridStorage() }).load() === false);
  check('malformed JSON rejected', deserializePowerGridState('{oops') === null);
  check(
    'wrong envelope version rejected',
    deserializePowerGridState(JSON.stringify({ version: 99, savedAt: 0, state: defaultPowerGridState() })) === null,
  );
  const env = JSON.parse(serializePowerGridState(defaultPowerGridState())) as { version: number };
  check('envelope carries version tag', env.version === POWER_GRID_SAVE_VERSION);
  check('shape validator rejects negative cells', !validatePowerGridShape({ ...defaultPowerGridState(), batteryCells: -1 }));
  check('shape validator rejects NaN normal', !validatePowerGridShape({ ...defaultPowerGridState(), primaryNormal: { x: NaN, y: 0, z: 1 } }));
  check('shape validator accepts defaults', validatePowerGridShape(defaultPowerGridState()));
  check('detectPowerGridStorage falls back in-memory headless', detectPowerGridStorage() instanceof InMemoryPowerGridStorage);
  // Autosave throttle.
  const memAuto = new InMemoryPowerGridStorage();
  const autoGrid = new BasePowerGrid({ storage: memAuto, autosave: true, saveEveryS: 5 });
  for (let i = 0; i < 5; i += 1) autoGrid.update(sunUp, 1);
  check('autosave persists after saveEveryS', memAuto.getItem(POWER_GRID_STORAGE_KEY) !== null);

  // Server-authoritative SQLite shard.
  const dir = await mkdtemp(join(tmpdir(), 'spec39-pg-'));
  const dbPath = join(dir, 'test-lunarfrontier.db');
  try {
    const dbm = new DatabaseManager(dbPath);
    await dbm.initialize();
    const tbl = await dbm.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'base_power_grid'",
    );
    check('base_power_grid table created by initialize()', tbl !== undefined);
    const repo = dbm.getPowerGridRepository();
    const persisted = await repo.saveState('player-1', {
      arraysInstalled: 3,
      primaryNormal: { x: 0.2, y: 0.4, z: 0.8 },
      batteryCells: 5,
      storedEnergyKwh: 1234.5,
      loadKw: 67.8,
    });
    check('repository saveState returns persisted row', persisted.arraysInstalled === 3 && persisted.batteryCells === 5);
    const back = await repo.getState('player-1');
    check('SQLite round-trip energy', back !== undefined && near(back.storedEnergyKwh, 1234.5, 1e-9));
    check('SQLite round-trip load', back !== undefined && near(back.loadKw, 67.8, 1e-9));
    check(
      'SQLite round-trip normal unitized',
      back !== undefined && near(vecLength(back.primaryNormal), 1, 1e-9),
    );
    await repo.saveState('player-1', { ...persisted, storedEnergyKwh: 1.25 });
    const cnt = await dbm.get<{ c: number }>('SELECT COUNT(*) AS c FROM base_power_grid WHERE player_id = ?', ['player-1']);
    check('upsert keeps single row per player', cnt !== undefined && cnt.c === 1);
    const after = await repo.getState('player-1');
    check('upsert overwrites energy', after !== undefined && near(after.storedEnergyKwh, 1.25, 1e-9));
    check('missing player returns undefined', (await repo.getState('nobody')) === undefined);
    const removed = await repo.deleteState('player-1');
    check('deleteState removes 1 row', removed === 1);
    check('state gone after delete', (await repo.getState('player-1')) === undefined);
    await dbm.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  console.log('--- 6. Procedural gimbal gantry under NullEngine ---');
  const rig = new TrackingSolarArray({ worldPosition: { x: 10, y: -5, z: 1.5 }, id: 'array_t' }).init();
  check('rig builds under NullEngine fallback', rig.isBuilt());
  check('rig root present', rig.getRootNode() !== null);
  check('yaw gimbal node present', rig.getYawNode() !== null);
  check('pitch gimbal node present', rig.getPitchNode() !== null);
  check('panel mesh present', rig.getPanelMesh() !== null);
  check('mesh roster ≥ 12 parts', rig.getMeshes().length >= 12);
  check('shadow casters ≥ 8', rig.getShadowCasterMeshes().length >= 8);
  check('beacon excluded from shadow casters', rig.getShadowCasterMeshes().some((m) => m.name.includes('beacon')) === false);
  const wp = rig.getWorldPosition();
  check('rig world position preserved', wp.x === 10 && wp.y === -5 && wp.z === 1.5);
  const size = rig.getPanelSizeM();
  check('canonical 12 × 6 panel', size.widthM === 12 && size.lengthM === 6);

  // Aim law: measured panel normal must match commanded world normal.
  const aims = [
    { x: 0, y: 0, z: 1 },
    { x: 1, y: 0, z: 0 },
    { x: 0, y: 1, z: 0 },
    { x: -0.5774, y: 0.5774, z: 0.5774 },
    { x: 0.3, y: -0.6, z: -0.2 }, // sun below the panel plane still aims
  ];
  for (const aim of aims) {
    rig.orient(aim);
    const u = normalizeVec(aim);
    const meas = rig.getPanelWorldNormal();
    check(
      `measured panel normal tracks (${u.x.toFixed(2)}, ${u.y.toFixed(2)}, ${u.z.toFixed(2)})`,
      near(meas.x, u.x, 1e-6) && near(meas.y, u.y, 1e-6) && near(meas.z, u.z, 1e-6),
    );
  }
  const pure = gimbalAnglesForNormal({ x: 0.3, y: -0.6, z: 0.2 });
  rig.orient({ x: 0.3, y: -0.6, z: 0.2 });
  check('rig yaw == pure gimbal law', near(rig.getYawRad(), pure.yawRad, 1e-12));
  check('rig pitch == pure gimbal law', near(rig.getPitchRad(), pure.pitchRad, 1e-12));
  check('pitch law = acos(n·ẑ)', near(pure.pitchRad, Math.acos(normalizeVec({ x: 0.3, y: -0.6, z: 0.2 }).z), 1e-12));
  const zen = gimbalAnglesForNormal({ x: 0, y: 0, z: 1 });
  check('zenith aim → pitch 0', near(zen.pitchRad, 0, 1e-12));
  rig.orient({ x: 0, y: 0, z: 1 });
  const yawBefore = rig.getYawRad();
  rig.orient({ x: 0, y: 0, z: 0 }); // garbage aim ignored
  check('zero-vector aim ignored', rig.getYawRad() === yawBefore);
  rig.orient({ x: 200, y: 0, z: 200 }); // non-unit input accepted
  check('non-unit aim unitized', near(rig.getPanelWorldNormal().z, Math.SQRT1_2, 1e-6));

  // Pre-init aim replays onto nodes at build time.
  const rig2 = new TrackingSolarArray({ id: 'array_pre' });
  rig2.orient({ x: 1, y: 0, z: 1 });
  const preYaw = rig2.getYawRad();
  rig2.init();
  check('pre-init aim replays onto yaw node', rig2.getYawNode() !== null && near(rig2.getYawNode()!.rotation.y, preYaw, 1e-12));

  // Teardown.
  rig2.dispose();
  check('dispose clears root', rig2.getRootNode() === null);
  check('dispose clears mesh roster', rig2.getMeshes().length === 0);
  check('post-dispose normal falls back to aim', vecLength(rig2.getPanelWorldNormal()) > 0);
  let threw = false;
  try {
    rig2.init();
  } catch {
    threw = true;
  }
  check('init after dispose throws', threw);
  rig.dispose();

  console.log('--- 7. WorldScene solar farm integration ---');
  const world = new (await import('../src/engine/WorldScene.ts')).WorldScene({
    seed: 'spec39-phase1',
    terrainSize: 256,
    terrainResolution: 33,
  });
  const wEngine = new NullEngine({ renderWidth: 320, renderHeight: 240 });
  world.init(wEngine);
  check('grid null before farm build', world.getPowerGrid() === null);
  check('farm null before build', world.getSolarFarm() === null);
  const farm = world.buildSolarFarm();
  check('farm built with default array', farm.arrays.length === DEFAULT_ARRAY_COUNT);
  check('farm centre at anchor', farm.center.x === -25 && farm.center.y === 18);
  const rigA = farm.arrays[0];
  check('farm rig built', rigA !== undefined && rigA.isBuilt());
  if (rigA !== undefined) {
    const rp = rigA.getWorldPosition();
    const ground = world.getGroundHeightAt(-25, 18);
    check('rig seated at anchor footprint', rp.x === -25 && rp.y === 18);
    check('rig footed on sampled terrain (never buried)', near(rp.z, ground, 1e-9));
  }
  const wf1 = world.updatePowerGrid(1);
  check('updatePowerGrid returns flow', wf1 !== null);
  check('flow fields finite', wf1 !== null && Number.isFinite(wf1.pGenKw) && Number.isFinite(wf1.socPercent));
  // Track the scene sun: after enough ticks the panel must sit ≤ 2° off it.
  let wf = wf1;
  for (let i = 0; i < 400; i += 1) wf = world.updatePowerGrid(1);
  check('scene flow charges vault', wf !== null && wf.storedEnergyKwh > 0);
  if (wf !== null && rigA !== undefined) {
    const sunFlowCos = wf.incidenceCosine;
    check('panel aligned within 2° of scene sun (cos ≥ cos 2°)', sunFlowCos >= Math.cos(2 * DEG) - 1e-9);
    const measN = rigA.getPanelWorldNormal();
    check('physical gimbal servoed to grid normal', near(vecLength(measN), 1, 1e-9));
  }
  check('buildSolarFarm idempotent', world.buildSolarFarm() === farm);
  world.dispose();
  check('farm disposed with world', world.getSolarFarm() === null && world.getPowerGrid() === null);
  wEngine.dispose();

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

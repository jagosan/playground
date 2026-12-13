/**
 * Spec 47 Phase 3 smoke — Spatial Interest Management & Metrics.
 *
 * Pure Node (NullEngine-safe: no DOM/canvas/Babylon imports anywhere in the
 * dependency graph of `src/server/*`): exercises the Phase 3 contract —
 *   1. `InterestManager` unit semantics: 500 m uniform grid, exact-radius
 *      culling of adjacent-cell peers, cell rehash on crossing, boundary
 *      inclusivity, unregistered viewer sees nobody, stats bookkeeping.
 *   2. `ServerMetrics` Prometheus text exposition 0.0.4: counters, gauges,
 *      cumulative histogram buckets, +Inf, sum/count.
 *   3. Live `GET /metrics` (200 + text/plain; version=0.0.4) and
 *      `GET /ready` (200 + status ready with DB + tick loop healthy).
 *   4. AOI-filtered 20 Hz fan-out over real WebSockets: two far-apart
 *      clients (5 km) never receive each other's deltas; moving within
 *      500 m makes deltas flow both ways; culling counters rise.
 *   5. Feature flag OFF: fan-out stays full-mesh regardless of distance.
 *
 * Run: npx tsx scripts/smoke-spec47-phase3.ts
 */

import fs from 'node:fs';

import WebSocket from 'ws';

import LunarServer, {
  DEFAULT_PORT,
  METRIC_NAMES,
} from '../src/server/LunarServer';
import {
  DEFAULT_INTEREST_RADIUS_M,
  InterestManager,
  ServerMetrics,
} from '../src/server/InterestManager';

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

interface TickFrame {
  type: string;
  players: Array<Record<string, unknown>>;
}

/** Minimal raw-WS frontier client: JOIN at (x, y), then keep MOVE-ing. */
async function connectClient(
  url: string,
  username: string,
  x: number,
  y: number,
): Promise<{
  ws: WebSocket;
  playerId: string;
  ticks: TickFrame[];
  moveTo: (nx: number, ny: number) => void;
}> {
  const ws = new WebSocket(url);
  const ticks: TickFrame[] = [];
  let resolveWelcome: (playerId: string) => void;
  const welcome = new Promise<string>((resolve) => {
    resolveWelcome = resolve;
  });
  ws.on('message', (raw: WebSocket.RawData) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg['type'] === 'welcome') {
      const player = msg['player'] as { id?: string } | undefined;
      resolveWelcome(player?.id ?? '');
    } else if (msg['type'] === 'tick') {
      ticks.push(msg as unknown as TickFrame);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.send(JSON.stringify({ type: 'JOIN', payload: { username } }));
  const playerId = await welcome;

  const moveTo = (nx: number, ny: number): void => {
    ws.send(JSON.stringify({ type: 'MOVE', payload: { x: nx, y: ny, z: 0 } }));
  };
  moveTo(x, y);
  return { ws, playerId, ticks, moveTo };
}

function idsInTicks(ticks: TickFrame[]): Set<string> {
  const ids = new Set<string>();
  for (const frame of ticks) {
    for (const delta of frame.players) {
      const id = delta['id'];
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}

async function metricText(base: string): Promise<string> {
  const res = await fetch(`${base}/metrics`);
  return res.text();
}

function metricValue(text: string, name: string): number | null {
  const match = new RegExp(`^${name} ([0-9.eE+-]+)$`, 'm').exec(text);
  return match?.[1] !== undefined ? Number(match[1]) : null;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main(): Promise<void> {
  // -- 1. InterestManager unit semantics ------------------------------------
  section('InterestManager — 500 m grid AOI (pure)');
  const grid = new InterestManager(); // default 500 m
  check('default radius is 500 m', grid.radiusM === DEFAULT_INTEREST_RADIUS_M && grid.radiusM === 500);
  check('cell edge equals radius', grid.cellSizeM === 500);

  grid.upsert('near', 300, 0); // 300 m away  → visible
  grid.upsert('far', 600, 0); // 600 m away  → culled
  grid.upsert('rim', 400, 400); // 565.7 m diagonal in an adjacent cell → culled
  grid.upsert('edge', 500, 0); // exactly 500 m → visible (inclusive)
  const seen = new Set(grid.visibleTo('origin0'));
  check('unregistered viewer sees nobody', seen.size === 0);

  grid.upsert('origin0', 0, 0);
  const visible = new Set(grid.visibleTo('origin0'));
  check('300 m peer visible', visible.has('near'));
  check('600 m peer culled', !visible.has('far'));
  check('adjacent-cell peer outside radius culled (400,400)', !visible.has('rim'));
  check('boundary peer at exactly 500 m visible', visible.has('edge'));
  check('viewer never sees itself', !visible.has('origin0'));

  grid.move('far', 100, 100); // cross into the viewer's cell
  check('rehash after crossing: 600 m peer now visible', grid.visibleTo('origin0').includes('far'));
  check('entities tracked', grid.size === 5);
  check('non-empty cells allocated', grid.cellCount >= 2);
  check('positionOf returns live position', JSON.stringify(grid.positionOf('far')) === JSON.stringify({ x: 100, y: 100 }));
  check('remove removes entity', grid.remove('far') === true && grid.size === 4);
  check('remove of unknown id returns false', grid.remove('ghost') === false);

  const stats = grid.stats();
  check('stats bookkeeping counts queries', stats.queries >= 2);
  check('stats bookkeeping counts culled peers', stats.culledPeers >= 1);
  let threw = false;
  try {
    new InterestManager(0);
  } catch {
    threw = true;
  }
  check('non-positive radius rejected', threw);

  // -- 2. ServerMetrics Prometheus exposition --------------------------------
  section('ServerMetrics — Prometheus text format 0.0.4 (pure)');
  const m = new ServerMetrics();
  m.incCounter('smoke_bytes_total', 'bytes', 120);
  m.incCounter('smoke_bytes_total', 'bytes', 30);
  m.setGauge('smoke_players', 'players', 4);
  for (const v of [1, 4, 4, 20, 80]) m.observe('smoke_dur_ms', 'ms', [1, 5, 10, 25, 100], v);
  const out = m.render();
  check('counter accumulates', /^smoke_bytes_total 150$/m.test(out));
  check('gauge emitted', /^smoke_players 4$/m.test(out));
  check('HELP/TYPE lines present', /^# TYPE smoke_dur_ms histogram$/m.test(out) && /^# HELP smoke_bytes_total bytes$/m.test(out));
  check('cumulative bucket le="5" == 3', /^smoke_dur_ms_bucket\{le="5"\} 3$/m.test(out));
  check('cumulative bucket le="25" == 4', /^smoke_dur_ms_bucket\{le="25"\} 4$/m.test(out));
  check('+Inf bucket == count', /^smoke_dur_ms_bucket\{le="\+Inf"\} 5$/m.test(out));
  check('sum emitted (109)', /^smoke_dur_ms_sum 109$/m.test(out));
  let kindThrew = false;
  try {
    m.setGauge('smoke_bytes_total', 'bytes', 1);
  } catch {
    kindThrew = true;
  }
  check('metric kind collision rejected', kindThrew);

  // -- 3–4. Live server: metrics, ready, AOI fan-out --------------------------
  section('LunarServer — /metrics, /ready, AOI-filtered tick fan-out');
  const DB_PATH = './.smoke-spec47-p3.db';
  const DB_PATH_OFF = './.smoke-spec47-p3-off.db';
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(DB_PATH + suffix, { force: true });
    fs.rmSync(DB_PATH_OFF + suffix, { force: true });
  }

  const port = DEFAULT_PORT + 752; // 3752 — avoid the Phase 2 smoke (3742)
  const server = new LunarServer({
    port,
    dbPath: DB_PATH,
    interestManagement: true,
    marketSyncIntervalSeconds: 0,
  });
  const address = await server.start();
  const base = address.replace(/\/$/, '');
  const wsUrl = `ws://127.0.0.1:${port}/ws`;
  check('server started', base.startsWith('http://'));
  // Let the 20 Hz loop land at least a few ticks before the first scrape
  // (tick histogram/counter register on the first completed tick).
  await sleep(150);

  const readyRes = await fetch(`${base}/ready`);
  const readyBody = (await readyRes.json()) as { status?: string; reasons?: string[] };
  check('GET /ready → 200', readyRes.status === 200, `got ${readyRes.status} ${JSON.stringify(readyBody)}`);
  check('/ready reports status=ready', readyBody.status === 'ready');

  const mRes = await fetch(`${base}/metrics`);
  const mText0 = await mRes.text();
  check(
    'GET /metrics content-type is text/plain; version=0.0.4',
    (mRes.headers.get('content-type') ?? '').includes('version=0.0.4'),
    mRes.headers.get('content-type') ?? '(none)',
  );
  check('metrics expose connected players gauge', mText0.includes(METRIC_NAMES.playersConnected));
  check('metrics expose tick duration histogram', mText0.includes(`${METRIC_NAMES.tickDurationMs}_count`));
  check('metrics expose DB latency histogram', mText0.includes(`${METRIC_NAMES.dbQuerySeconds}_count`));
  check('metrics expose interest-management gauges', mText0.includes(METRIC_NAMES.interestEnabled));
  check('interest flag gauge is ON', metricValue(mText0, METRIC_NAMES.interestEnabled) === 1);
  check('tick loop is counting', (metricValue(mText0, METRIC_NAMES.ticksTotal) ?? 0) >= 1);

  // Two clients 5 km apart must not see each other's deltas.
  const a = await connectClient(wsUrl, 'aoi_alpha', 0, 0);
  const b = await connectClient(wsUrl, 'aoi_bravo', 5_000, 0);
  check('two clients joined', a.playerId !== '' && b.playerId !== '' && a.playerId !== b.playerId);

  // Let JOINs settle and both clients teleport apart, THEN start
  // collecting — the post-JOIN full-snapshot tick at (0,0) is shared.
  await sleep(200);
  a.ticks.length = 0;
  b.ticks.length = 0;

  // Keep both moving so every tick carries deltas for both.
  const pump = setInterval(() => {
    const jitter = Math.random() * 4;
    a.moveTo(jitter, jitter);
    b.moveTo(5_000 + jitter, jitter);
  }, 40);
  await sleep(600);
  clearInterval(pump);

  const aSeen = idsInTicks(a.ticks);
  const bSeen = idsInTicks(b.ticks);
  check('far viewer A receives own deltas', aSeen.has(a.playerId));
  check('far viewer A does NOT receive B (5 km, culled)', !aSeen.has(b.playerId));
  check('far viewer B receives own deltas', bSeen.has(b.playerId));
  check('far viewer B does NOT receive A (5 km, culled)', !bSeen.has(a.playerId));

  const mText1 = await metricText(base);
  check('metrics expose ws byte counters after traffic', mText1.includes(METRIC_NAMES.wsBytesSent) && mText1.includes(METRIC_NAMES.wsBytesReceived));
  check('ws byte counters carry non-zero volume', (metricValue(mText1, METRIC_NAMES.wsBytesSent) ?? 0) > 0 && (metricValue(mText1, METRIC_NAMES.wsBytesReceived) ?? 0) > 0);
  check('culling counter rose while separated', (metricValue(mText1, METRIC_NAMES.interestPeersCulled) ?? 0) > 0);
  check('AOI entities gauge shows both players', metricValue(mText1, METRIC_NAMES.interestEntities) === 2);

  // Move B inside A's 500 m AOI — deltas must flow both ways.
  b.moveTo(200, 0);
  await sleep(150);
  const pump2 = setInterval(() => {
    const jitter = Math.random() * 4;
    a.moveTo(jitter, 0);
    b.moveTo(200 + jitter, 0);
  }, 40);
  a.ticks.length = 0;
  b.ticks.length = 0;
  await sleep(600);
  clearInterval(pump2);

  const aSeen2 = idsInTicks(a.ticks);
  const bSeen2 = idsInTicks(b.ticks);
  check('after closing in, A sees B', aSeen2.has(b.playerId));
  check('after closing in, B sees A', bSeen2.has(a.playerId));
  const mText2 = await metricText(base);
  check('visible-peer counter rose after convergence', (metricValue(mText2, METRIC_NAMES.interestPeersVisible) ?? 0) > 0);

  a.ws.close();
  b.ws.close();
  await sleep(200);
  const mText3 = await metricText(base);
  check('AOI entities gauge drops on disconnect', metricValue(mText3, METRIC_NAMES.interestEntities) === 0);

  await server.stop();
  check('server stopped cleanly', true);

  // -- 5. Feature flag OFF: full-mesh fan-out regardless of distance ----------
  section('Feature flag OFF — full-mesh fan-out (Tier 1 baseline)');
  const portOff = DEFAULT_PORT + 753; // 3753
  const off = new LunarServer({
    port: portOff,
    dbPath: DB_PATH_OFF,
    marketSyncIntervalSeconds: 0,
  });
  await off.start();
  const wsUrlOff = `ws://127.0.0.1:${portOff}/ws`;

  const c = await connectClient(wsUrlOff, 'mesh_carl', 0, 0);
  const d = await connectClient(wsUrlOff, 'mesh_dana', 5_000, 0);
  const pump3 = setInterval(() => {
    const jitter = Math.random() * 4;
    c.moveTo(jitter, jitter);
    d.moveTo(5_000 + jitter, jitter);
  }, 40);
  await sleep(600);
  clearInterval(pump3);

  const cSeen = idsInTicks(c.ticks);
  check('flag OFF: 5 km peer deltas still delivered (no culling)', cSeen.has(d.playerId) && cSeen.has(c.playerId));
  const mTextOff = await metricText(`http://127.0.0.1:${portOff}`);
  check('flag OFF: interest gauge reads 0', metricValue(mTextOff, METRIC_NAMES.interestEnabled) === 0);
  check('flag OFF: culling counter stays 0 (unregistered counts as 0)', (metricValue(mTextOff, METRIC_NAMES.interestPeersCulled) ?? 0) === 0);

  c.ws.close();
  d.ws.close();
  await off.stop();
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(DB_PATH + suffix, { force: true });
    fs.rmSync(DB_PATH_OFF + suffix, { force: true });
  }

  // -- Result -----------------------------------------------------------------
  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed}/${passed + failed} checks passed`);
  if (failed > 0) process.exit(1);
}

void main().catch((err: unknown) => {
  console.error('Smoke run crashed:', err);
  process.exit(1);
});

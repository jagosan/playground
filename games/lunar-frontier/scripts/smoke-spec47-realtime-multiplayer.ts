/**
 * Spec 47 Phase 5 — Multi-Client Headless Verification Suite (TASK-PLAY-094e).
 *
 * End-to-end integration run of the real stack: one `LunarServer` (Fastify +
 * `ws` + temp SQLite) driven by FOUR headless `NetworkClient` instances over
 * real WebSockets, with `NullEngine` `WorldScene` instances rendering the
 * replicated peer rigs (pure procedural geometry — zero DOM/canvas/GLB).
 *
 * Verifies the SPEC-PLAY-047 §3 acceptance contract:
 *   1. 4-player join mesh: everyone welcomes with token + vein registry and
 *      sees all three squadmates replicated.
 *   2. State propagation < 100 ms: every MOVE → peer `world_delta` sample
 *      (12 sender/peer permutations) lands under the 100 ms budget.
 *   3. Vein depletion consistency: one miner exhausts the authoritative pool,
 *      ALL three peers replicate `remaining = 0`, client views match server
 *      truth, and a second miner is refused with `vein_depleted`.
 *   4. Waypoint pings: `PING_WAYPOINT` fans out to every squadmate with the
 *      server-minted id + monotonic durable seq; views populate everywhere.
 *   5. Disconnect / resume: a simulated drop evicts the peer, offline durable
 *      events queue, and auto-RESUME restores position verbatim + replays.
 *   6. NullEngine replication: per-client `WorldScene`s drive `RemotePeerRig`
 *      puppets from `getRenderPosition()` — exact Babylon placement under the
 *      Z-up mapping (x, z, −y), velocity-driven animation and suit↔buggy mode
 *      switching all run headless with zero exceptions, then clean teardown.
 *   7. `/metrics` + `/ready`: gauge reflects the live 4-CCU count, tick
 *      histogram counts, WS byte counters grow with traffic, ready healthy.
 *
 * Run: npx tsx scripts/smoke-spec47-realtime-multiplayer.ts
 */

import assert from 'node:assert';
import fs from 'node:fs';

import WebSocket from 'ws';

import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';

import LunarServer, {
  DEFAULT_PORT,
  DEFAULT_VEIN_COUNT,
  METRIC_NAMES,
  VEIN_CAPACITY,
} from '../src/server/LunarServer';
import NetworkClient, {
  type SocketFactory,
  type SocketLike,
} from '../src/network/NetworkClient';
import { WorldScene } from '../src/engine/WorldScene.ts';
import type { RemotePeerFrame, RemotePeerRig } from '../src/entities/RemotePeerRig.ts';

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

function frame(over: Partial<RemotePeerFrame> & { x: number; y: number; z: number }): RemotePeerFrame {
  return { vx: 0, vy: 0, vz: 0, mode: 'suit', ...over };
}

/** `ws`-backed socket factory that also records the newest raw socket. */
function trackedFactory(): { factory: SocketFactory; current: () => WebSocket | null } {
  let last: WebSocket | null = null;
  const factory: SocketFactory = (url: string): SocketLike => {
    const ws = new WebSocket(url);
    last = ws;
    return ws as unknown as SocketLike;
  };
  return { factory, current: () => last };
}

/** Parse a Prometheus text-exposition gauge/counter value by exact name. */
function metricValue(text: string, name: string): number | null {
  const m = new RegExp(`^${name} ([0-9eE+\\-.eE-]+)$`, 'm').exec(text);
  return m?.[1] !== undefined ? Number.parseFloat(m[1]) : null;
}

interface SquadMember {
  client: NetworkClient;
  username: string;
  playerId: string;
  tracked: { current: () => WebSocket | null };
}

/** The other three members around a given member. */
function peersOf(squad: readonly SquadMember[], self: SquadMember): SquadMember[] {
  return squad.filter((m) => m.playerId !== self.playerId);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const DB_PATH = './.smoke-spec47-mp.db';
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  const port = DEFAULT_PORT + 945; // 3945 — avoid clashing with a live 3000
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/ws`;

  section('0. Boot LunarServer (temp DB, interest mgmt default-off)');
  const server = new LunarServer({ port, dbPath: DB_PATH, resumeGraceMs: 15_000 });
  await server.start();
  console.log(`  server up on ${port}`);

  // c2 is the disconnect/resume victim: long reconnect backoff so the test
  // controls resume timing; every client gets a tracked raw socket.
  const tracked = Array.from({ length: 4 }, () => trackedFactory());
  const clients: NetworkClient[] = [
    new NetworkClient({ url: wsUrl, socketFactory: tracked[0]?.factory, heartbeatIntervalMs: 0 }),
    new NetworkClient({ url: wsUrl, socketFactory: tracked[1]?.factory, heartbeatIntervalMs: 0 }),
    new NetworkClient({
      url: wsUrl,
      socketFactory: tracked[2]?.factory,
      heartbeatIntervalMs: 0,
      reconnectBaseMs: 20_000,
    }),
    new NetworkClient({ url: wsUrl, socketFactory: tracked[3]?.factory, heartbeatIntervalMs: 0 }),
  ];
  const c0 = clients[0];
  const c1 = clients[1];
  const c2 = clients[2];
  const c3 = clients[3];
  assert.ok(c0 !== undefined && c1 !== undefined && c2 !== undefined && c3 !== undefined);
  const usernames = ['squad-alpha', 'squad-bravo', 'squad-charlie', 'squad-delta'];

  // Per-client NullEngine worlds (section 6), populated after the join mesh.
  const engine = new NullEngine({
    renderWidth: 256,
    renderHeight: 144,
    textureSize: 512,
    deterministicLockstep: false,
    lockstepMaxSteps: 1,
  });
  const worlds: WorldScene[] = [];

  try {
    // -------------------------------------------------------------------------
    section('1. Four-client join mesh');
    // -------------------------------------------------------------------------
    for (const c of clients) await c.connect();
    clients.forEach((c, i) => c.join(usernames[i] ?? `squad-${String(i)}`, 'esa', 'surveyor'));
    const welcomes = await Promise.all(
      clients.map((c) => c.waitFor('welcome', { timeoutMs: 8_000 })),
    );
    check('all four welcomes received', welcomes.length === 4);
    check(
      'every welcome carries a session token',
      welcomes.every((w) => typeof w.sessionToken === 'string' && (w.sessionToken as string).length > 20),
    );
    check(
      'every welcome carries the authoritative vein registry',
      welcomes.every((w) => w.veins.length === DEFAULT_VEIN_COUNT),
      `got ${String(welcomes[0]?.veins.length)}`,
    );
    const squad: SquadMember[] = clients.map((client, i) => ({
      client,
      username: welcomes[i]?.player.username ?? usernames[i] ?? '',
      playerId: welcomes[i]?.player.id ?? '',
      tracked: tracked[i] ?? { current: () => null },
    }));
    check('four distinct player ids', new Set(squad.map((m) => m.playerId)).size === 4);

    // Cluster the squad near base camp so AOI (when enabled later) is a no-op.
    const home: Array<{ x: number; y: number }> = [
      { x: 10, y: 10 },
      { x: -10, y: 10 },
      { x: 10, y: -10 },
      { x: -10, y: -10 },
    ];
    squad.forEach((m, i) => m.client.sendMove({ x: home[i]?.x ?? 0, y: home[i]?.y ?? 0, z: 0 }));
    await c0.waitFor('world_delta', { timeoutMs: 8_000 });
    let meshOk = true;
    for (const m of squad) {
      const others = peersOf(squad, m);
      for (const o of others) {
        if (m.client.getRemote(o.playerId) === undefined) meshOk = false;
      }
    }
    check('every client replicates all three squadmates', meshOk);
    check('each client tracks remoteCount === 3', clients.every((c) => c.remoteCount === 3));

    // -------------------------------------------------------------------------
    section('2. State propagation < 100 ms (MOVE → peer world_delta)');
    // -------------------------------------------------------------------------
    // Each sample: timestamp the send, race independent per-peer waits so the
    // measurement never includes the cost of awaiting the previous peer.
    let samples = 0;
    let maxLatencyMs = 0;
    let overBudget = 0;
    for (let round = 0; round < 4; round++) {
      const sender = squad[round];
      assert.ok(sender !== undefined);
      const target = { x: 60 + round * 40.5, y: -25 + round * 13.25, z: 3.5 };
      const t0 = Date.now();
      sender.client.sendMove(target);
      const latencies = await Promise.all(
        peersOf(squad, sender).map(async (peer) => {
          await peer.client.waitFor(
            'world_delta',
            {
              filter: (e) => e.players[sender.playerId]?.x === target.x,
              timeoutMs: 4_000,
            },
          );
          return Date.now() - t0;
        }),
      );
      for (const ms of latencies) {
        samples++;
        maxLatencyMs = Math.max(maxLatencyMs, ms);
        if (ms >= 100) overBudget++;
      }
    }
    check('12 propagation samples measured', samples === 12, `got ${String(samples)}`);
    check(
      'all state propagation under 100 ms',
      overBudget === 0,
      `${String(overBudget)} over budget, max=${String(maxLatencyMs)} ms`,
    );
    console.log(`  INFO  max observed propagation latency: ${String(maxLatencyMs)} ms`);

    // -------------------------------------------------------------------------
    section('3. Vein depletion consistency (authoritative pool)');
    // -------------------------------------------------------------------------
    const w0 = welcomes[0];
    assert.ok(w0 !== undefined);
    const vein = w0.veins.find((v) => v.resource === 'regolith') ?? w0.veins[0];
    assert.ok(vein !== undefined, 'seeded registry must include at least one vein');
    const vid = vein.id;
    const capacity = VEIN_CAPACITY[vein.resource];

    const miner = squad[0];
    assert.ok(miner !== undefined);
    miner.client.sendMove({ x: vein.x, y: vein.y, z: 0 });
    await sleep(120);

    const hauls = Math.ceil(capacity / 1_000);
    let lastRemaining = vein.remaining;
    for (let i = 0; i < hauls; i++) {
      miner.client.mine(vid, 1_000);
      const res = await miner.client.waitFor('mine_result', {
        filter: (m) => (m as { vein?: { id?: string } }).vein?.id === vid,
        timeoutMs: 4_000,
      });
      const v = (res as { vein?: { remaining?: number } }).vein;
      assert.ok(v !== undefined && v.remaining !== undefined);
      lastRemaining = v.remaining;
    }
    check(`miner exhausts the ${String(capacity)}-kg pool`, lastRemaining === 0, `remaining=${String(lastRemaining)}`);

    // All three peers must replicate the depleted state concurrently.
    const peerDepletions = await Promise.all(
      peersOf(squad, miner).map((peer) =>
        peer.client
          .waitFor('vein_updated', {
            filter: (e) => e.vein.id === vid && e.vein.remaining === 0,
            timeoutMs: 5_000,
          })
          .then((e) => e !== undefined)
          .catch(() => false),
      ),
    );
    check('all three peers replicate remaining = 0', peerDepletions.every((ok) => ok));
    check(
      'client vein views match server truth everywhere',
      clients.every((c) => c.getVein(vid)?.remaining === 0),
    );

    // A second miner must be refused on the exhausted node.
    const miner2 = squad[1];
    assert.ok(miner2 !== undefined);
    miner2.client.sendMove({ x: vein.x, y: vein.y, z: 0 });
    await sleep(120);
    miner2.client.mine(vid, 10);
    const refused = await miner2.client.waitFor('error', {
      filter: (e) => e.code === 'vein_depleted',
      timeoutMs: 4_000,
    });
    check('second miner refused (vein_depleted)', refused !== undefined);

    // -------------------------------------------------------------------------
    section('4. Waypoint pings across the squad');
    // -------------------------------------------------------------------------
    const pinger = squad[1];
    assert.ok(pinger !== undefined);
    pinger.client.pingWaypoint(144.5, -77.25, 6, { label: 'SQUAD-RIDGE', ttlSeconds: 300 });
    const pingWaits = await Promise.all(
      clients.map((c) =>
        c.waitFor('waypoint_pinged', {
          filter: (e) => e.waypoint.label === 'SQUAD-RIDGE',
          timeoutMs: 5_000,
        }),
      ),
    );
    const firstPing = pingWaits[0];
    assert.ok(firstPing !== undefined);
    check('ping reaches every client (incl. sender)', pingWaits.every((e) => e !== undefined));
    check(
      'all copies share the server-minted id + seq',
      pingWaits.every((e) => e.waypoint.id === firstPing.waypoint.id && e.seq === firstPing.seq),
    );
    check('ping owned by pinger', firstPing.waypoint.playerId === pinger.playerId);
    check('expiry in the future', firstPing.waypoint.expiresAt > Date.now());
    check(
      'every client view lists the waypoint',
      clients.every((c) => c.waypointsView().some((w) => w.id === firstPing.waypoint.id)),
    );

    // -------------------------------------------------------------------------
    section('5. Disconnect → auto RESUME (token + verbatim position + replay)');
    // -------------------------------------------------------------------------
    const victim = squad[2];
    assert.ok(victim !== undefined);
    victim.client.sendMove({ x: 321, y: 12, z: 0 });
    await c0.waitFor('world_delta', {
      filter: (e) => e.players[victim.playerId]?.x === 321,
      timeoutMs: 4_000,
    });
    check('squad sees victim parked at x=321 before drop', true);

    const victimSocket = victim.tracked.current();
    if (victimSocket === null) throw new Error('victim socket never opened');
    victimSocket.close(4001, 'simulated drop');
    await victim.client.waitFor('disconnected', { filter: (e) => e.intentional === false, timeoutMs: 4_000 });
    check('unintentional drop detected', true);
    const leftEvent = await c0.waitFor('player_left', {
      filter: (m) => m.player_id === victim.playerId,
      timeoutMs: 4_000,
    });
    check('peers told victim left', leftEvent !== undefined);

    // Durable event minted while the victim is offline → queued for replay.
    const survivor = squad[1];
    assert.ok(survivor !== undefined);
    survivor.client.pingWaypoint(-88, 40, 0, { label: 'OFFLINE-CACHE' });
    await c0.waitFor('waypoint_pinged', {
      filter: (e) => e.waypoint.label === 'OFFLINE-CACHE',
      timeoutMs: 4_000,
    });

    await victim.client.connect(); // cancels backoff; auto-RESUMEs with token
    const resumed = await victim.client.waitFor('resumed', { timeoutMs: 8_000 });
    check('resumed frame names the same player', resumed.playerId === victim.playerId);
    check('position restored verbatim (x=321)', resumed.state.x === 321, `x=${String(resumed.state.x)}`);
    check('missed durable events replayed', resumed.replayed >= 1, `replayed=${String(resumed.replayed)}`);
    const cachedPing = await victim.client.waitFor('waypoint_pinged', {
      filter: (e) => e.waypoint.label === 'OFFLINE-CACHE',
      timeoutMs: 4_000,
    });
    check('offline waypoint replayed on resume', cachedPing !== undefined);
    const rejoined = await c0.waitFor('player_joined', {
      filter: (m) => m.player_id === victim.playerId,
      timeoutMs: 4_000,
    });
    check('peers told victim rejoined', rejoined !== undefined);

    victim.client.chat('back on the air');
    const chatBack = await c0.waitFor('chat_message', {
      filter: (e) => e.text === 'back on the air',
      timeoutMs: 4_000,
    });
    check('post-resume chat flows', chatBack !== undefined);

    // -------------------------------------------------------------------------
    section('6. NullEngine WorldScene replication (4 scenes, procedural rigs)');
    // -------------------------------------------------------------------------
    for (let i = 0; i < 4; i++) {
      const w = new WorldScene({ seed: `spec47-mp-${String(i)}`, terrainSize: 512, terrainResolution: 33 });
      w.init(engine);
      worlds.push(w);
    }
    check('four NullEngine WorldScenes initialized', worlds.length === 4);

    // Each scene renders the three OTHER squad members from its client.
    const rigsByClient = new Map<string, RemotePeerRig[]>();
    worlds.forEach((w, i) => {
      const self = squad[i];
      assert.ok(self !== undefined);
      const rigs: RemotePeerRig[] = [];
      for (const peer of peersOf(squad, self)) {
        const rig = w.spawnRemotePeerRig({ id: peer.playerId, mode: 'suit', callsign: peer.username });
        assert.ok(rig !== null);
        rigs.push(rig);
      }
      rigsByClient.set(self.playerId, rigs);
    });
    check(
      '12 peer rigs spawned across the four scenes',
      worlds.reduce((n, w) => n + w.getRemotePeerRigs().length, 0) === 12,
    );

    // Drive a moving target and let interpolation settle to the snapshot.
    const mover = squad[3];
    assert.ok(mover !== undefined);
    const moverTarget = { x: 500, y: -250, z: 12 };
    mover.client.sendMove(moverTarget);
    await c0.waitFor('world_delta', {
      filter: (e) => e.players[mover.playerId]?.x === moverTarget.x,
      timeoutMs: 4_000,
    });
    await sleep(140); // past the interpolation gate → render == authoritative
    for (const c of clients) c.update();

    const remote = c0.getRemote(mover.playerId);
    assert.ok(remote !== undefined);
    const renderPos = c0.getRenderPosition(mover.playerId);
    assert.ok(renderPos !== null);
    check(
      'render position settled to authoritative target',
      Math.hypot(renderPos.x - moverTarget.x, renderPos.y - moverTarget.y, renderPos.z - moverTarget.z) < 1e-6,
      JSON.stringify(renderPos),
    );

    // Pump every rig in every scene from its client's replicated state.
    let pumpError: unknown = null;
    try {
      for (let f = 0; f < 30; f++) {
        for (let i = 0; i < clients.length; i++) {
          const client = clients[i];
          assert.ok(client !== undefined);
          client.update();
          const rigs = rigsByClient.get(squad[i]?.playerId ?? '');
          for (const rig of rigs ?? []) {
            const p = client.getRenderPosition(rig.id) ?? { x: 0, y: 0, z: 0 };
            const rp = client.getRemote(rig.id);
            rig.update(
              1 / 60,
              frame({ x: p.x, y: p.y, z: p.z, vx: rp?.vx ?? 0, vy: rp?.vy ?? 0, vz: rp?.vz ?? 0, mode: rp?.mode ?? 'suit' }),
            );
          }
        }
      }
    } catch (err) {
      pumpError = err;
    }
    check('30 headless animation frames pumped with zero exceptions', pumpError === null,
      pumpError === null ? undefined : String(pumpError));

    // The mover's puppet in scene 0 must sit at Babylon (x, z, −y) exactly.
    const moverRig0 = worlds[0]?.getRemotePeerRig(mover.playerId);
    const moverRoot = moverRig0?.entity?.getRootNode() ?? null;
    check(
      'mover puppet placed with Z-up mapping (x, z, −y)',
      moverRoot !== null &&
        Math.abs(moverRoot.position.x - moverTarget.x) < 1e-6 &&
        Math.abs(moverRoot.position.y - moverTarget.z) < 1e-6 &&
        Math.abs(moverRoot.position.z - -moverTarget.y) < 1e-6,
      moverRoot === null ? 'no root' : `${moverRoot.position.x},${moverRoot.position.y},${moverRoot.position.z}`,
    );
    const moverAnim = moverRig0?.getAnimationState();
    check('rig exposes replicated animation state', moverAnim !== undefined && moverAnim !== null);

    // Suit → buggy mode switch replicates and rebuilds the puppet in place.
    mover.client.sendMove({ ...moverTarget, mode: 'buggy', vx: 8, vy: 0, vz: 0 });
    await c0.waitFor('world_delta', {
      filter: (e) => e.players[mover.playerId]?.mode === 'buggy',
      timeoutMs: 4_000,
    });
    const moverRemote = c0.getRemote(mover.playerId);
    check('mode replicated as buggy', moverRemote?.mode === 'buggy');
    if (moverRig0 !== undefined && moverRemote !== undefined) {
      moverRig0.update(1 / 60, frame({ x: moverTarget.x, y: moverTarget.y, z: moverTarget.z, vx: 8, vy: 0, vz: 0, mode: 'buggy' }));
      check('puppet rebuilt as buggy rig', moverRig0.kind === 'buggy');
      for (let f = 0; f < 10; f++) {
        moverRig0.update(1 / 60, frame({ x: moverTarget.x, y: moverTarget.y, z: moverTarget.z, vx: 8, vy: 0, vz: 0, mode: 'buggy' }));
      }
      check('buggy wheel-spin animation runs headless', moverRig0.getAnimationState().speedMps > 1);
    }

    // Evicted peers drop out of client views and their rigs get removed.
    const victimId = victim.playerId;
    await sleep(140);
    for (const c of clients) c.update();
    const removed = worlds[0]?.removeRemotePeerRig(victimId) === true;
    check('rig removal after eviction is clean', removed);

    // -------------------------------------------------------------------------
    section('7. /metrics + /ready observability');
    // -------------------------------------------------------------------------
    const readyRes = await fetch(`${base}/ready`);
    const readyBody = (await readyRes.json()) as { status?: string };
    check('GET /ready → 200 ready', readyRes.status === 200 && readyBody.status === 'ready');

    const mRes0 = await fetch(`${base}/metrics`);
    check('GET /metrics → 200', mRes0.status === 200);
    const ct = mRes0.headers.get('content-type') ?? '';
    check('metrics content-type is Prometheus 0.0.4', ct.includes('text/plain') && ct.includes('0.0.4'), ct);
    const m0 = await mRes0.text();

    const players0 = metricValue(m0, METRIC_NAMES.playersConnected);
    check('/metrics gauge shows 4 connected players', players0 === 4, `got ${String(players0)}`);
    const ticks0 = metricValue(m0, METRIC_NAMES.ticksTotal);
    check('tick counter advancing', ticks0 !== null && ticks0 > 0, `ticks=${String(ticks0)}`);
    const tickCountMatch = new RegExp(`^${METRIC_NAMES.tickDurationMs}_count ([0-9.]+)$`, 'm').exec(m0);
    check('tick duration histogram has samples', tickCountMatch !== null && Number(tickCountMatch[1]) > 0);
    const sent0 = metricValue(m0, METRIC_NAMES.wsBytesSent) ?? 0;
    const recv0 = metricValue(m0, METRIC_NAMES.wsBytesReceived) ?? 0;
    check('WS byte counters positive under traffic', sent0 > 0 && recv0 > 0, `sent=${String(sent0)}, recv=${String(recv0)}`);
    const interestGauge = metricValue(m0, METRIC_NAMES.interestEnabled);
    check('interest-management flag exported (off by default)', interestGauge === 0);

    // Generate fresh traffic and confirm the byte counters grow.
    c0.chat('metrics growth probe');
    for (let i = 0; i < 20; i++) {
      c1.sendMove({ x: 5 + i, y: 5, z: 0 });
      await sleep(30);
    }
    const m1 = await (await fetch(`${base}/metrics`)).text();
    const sent1 = metricValue(m1, METRIC_NAMES.wsBytesSent) ?? 0;
    const recv1 = metricValue(m1, METRIC_NAMES.wsBytesReceived) ?? 0;
    check('ws_bytes_sent grows with traffic', sent1 > sent0, `${String(sent0)} → ${String(sent1)}`);
    check('ws_bytes_received grows with traffic', recv1 > recv0, `${String(recv0)} → ${String(recv1)}`);

    console.log(`\n=== summary ===\n  ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    for (const c of clients) {
      try {
        c.destroy();
      } catch { /* ignore */ }
    }
    for (const w of worlds) {
      try {
        w.dispose();
      } catch { /* ignore */ }
    }
    try {
      engine.dispose();
    } catch { /* ignore */ }
    for (const t of tracked) {
      try {
        const s = t.current();
        if (s !== null && s.readyState === WebSocket.OPEN) s.close(1000);
      } catch { /* ignore */ }
    }
    try {
      await server.stop();
    } catch { /* ignore */ }
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  }
}

void main().catch((err: unknown) => {
  console.error('SMOKE ABORTED:', (err as Error).stack ?? String(err));
  process.exit(1);
});

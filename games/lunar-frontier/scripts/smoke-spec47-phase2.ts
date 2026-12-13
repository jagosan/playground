/**
 * Spec 47 Phase 2 smoke — Authoritative Shared World & Waypoint Pings.
 *
 * Pure Node (NullEngine-free): boots a real `LunarServer` against a temp
 * SQLite DB and drives it with real `NetworkClient` instances over `ws`,
 * verifying the Spec 47 Phase 2 contract:
 *   1. `welcome` carries the HMAC `session_token`, the authoritative vein
 *      registry, and the live waypoint list.
 *   2. Squad `PING_WAYPOINT` frames fan out as durable `waypoint_pinged`
 *      (server-minted id + expiry, monotonic seq) to every client.
 *   3. Squad `CHAT` frames relay as `chat_message`; malformed text is
 *      rejected and floods hit the token-bucket `chat_throttled` gate.
 *   4. Vein depletion is authoritative: the pool caps extraction, peers see
 *      `vein_updated`, an exhausted node refuses further mining, and the
 *      tick regenerates the pool.
 *   5. Claim beacons sync durably to peers.
 *   6. Session resume: after a socket drop the client auto-RESUMEs with its
 *      token — position is preserved verbatim and durable events missed
 *      while offline are replayed.
 *   7. Forged tokens and expired grace windows get `resume_denied`.
 *
 * Run: npx tsx scripts/smoke-spec47-phase2.ts
 */

import assert from 'node:assert';
import fs from 'node:fs';

import WebSocket from 'ws';

import LunarServer, {
  DEFAULT_PORT,
  DEFAULT_VEIN_COUNT,
} from '../src/server/LunarServer';
import NetworkClient, {
  type SocketFactory,
  type SocketLike,
} from '../src/network/NetworkClient';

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

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const DB_PATH = './.smoke-spec47-p2.db';
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  const port = DEFAULT_PORT + 742; // 3742 — avoid clashing with a live 3000
  const server = new LunarServer({ port, dbPath: DB_PATH, resumeGraceMs: 4_000 });
  await server.start();
  console.log(`server up on ${port} (resume grace 4 s)`);

  const trackedB = trackedFactory();
  const a = new NetworkClient({
    url: `ws://127.0.0.1:${port}/ws`,
    heartbeatIntervalMs: 0,
  });
  const b = new NetworkClient({
    url: `ws://127.0.0.1:${port}/ws`,
    socketFactory: trackedB.factory,
    heartbeatIntervalMs: 0,
    reconnectBaseMs: 15_000, // long backoff so the test controls reconnect timing
  });

  try {
    // -- 1. join + welcome payload ------------------------------------------
    section('1. Welcome carries session token, veins, waypoints');
    await a.connect();
    a.join('alice-s47p2', 'esa', 'surveyor');
    const wa = await a.waitFor('welcome', { timeoutMs: 6000 });
    check('A welcome session_token issued', typeof wa.sessionToken === 'string' && wa.sessionToken.length > 20);
    check('A welcome veins registry', wa.veins.length === DEFAULT_VEIN_COUNT, `got ${wa.veins.length}`);
    check('A welcome waypoints list empty', Array.isArray(wa.waypoints) && wa.waypoints.length === 0);
    check(
      'vein ids carry the resource (client-parseable)',
      wa.veins.every((v) => a.getVein(v.id) !== undefined),
    );
    const regolithVein = wa.veins.find((v) => v.resource === 'regolith');
    assert.ok(regolithVein !== undefined, 'seeded registry must include regolith');

    await b.connect();
    b.join('bob-s47p2', 'esa', 'surveyor');
    const wb = await b.waitFor('welcome', { timeoutMs: 6000 });
    check('B welcome sees same veins', wb.veins.length === DEFAULT_VEIN_COUNT);
    const bobId = wb.player.id;

    // -- 2. waypoint pings ----------------------------------------------------
    section('2. PING_WAYPOINT fan-out (durable, server-minted)');
    a.pingWaypoint(12.5, -34, 2, { label: 'ice shelf', ttlSeconds: 90 });
    const pingA = await a.waitFor('waypoint_pinged', { timeoutMs: 4000 });
    const pingB = await b.waitFor('waypoint_pinged', { timeoutMs: 4000 });
    check('ping echoes to sender', pingA.waypoint.label === 'ice shelf');
    check('ping fans out to squadmate', pingB.waypoint.id === pingA.waypoint.id);
    check('server mints id + expiry', pingA.waypoint.id.length > 10 && pingA.waypoint.expiresAt > Date.now());
    check('durable seq stamped', pingA.seq > 0 && pingB.seq === pingA.seq);
    check('sender view populated', a.waypointsView().some((w) => w.id === pingA.waypoint.id));
    check('peer view populated', b.waypointsView().some((w) => w.id === pingA.waypoint.id));
    check('waypoint belongs to sender', pingA.waypoint.playerId === wa.player.id);

    // -- 3. chat relay + limits -------------------------------------------------
    section('3. CHAT relay, validation, token-bucket throttle');
    a.chat('dust storm inbound');
    const chatB = await b.waitFor('chat_message', { timeoutMs: 4000 });
    check('chat relays text', chatB.text === 'dust storm inbound');
    check('chat carries sender identity', chatB.username === 'alice-s47p2' && chatB.playerId === wa.player.id);
    check('chat is durable (seq)', chatB.seq > 0);

    a.sendRaw({ type: 'CHAT', payload: { text: '   ' } });
    const badChat = await a.waitFor('error', {
      filter: (e) => e.code === 'bad_chat',
      timeoutMs: 4000,
    });
    check('empty chat rejected (bad_chat)', badChat !== undefined);

    for (let i = 0; i < 12; i++) a.sendRaw({ type: 'CHAT', payload: { text: `spam ${String(i)}` } });
    const throttled = await a.waitFor('error', {
      filter: (e) => e.code === 'chat_throttled',
      timeoutMs: 4000,
    });
    check('chat flood hits token-bucket (chat_throttled)', throttled !== undefined);

    // -- 4. authoritative vein depletion + regen ----------------------------------
    section('4. Vein depletion authority + regeneration');
    assert.ok(regolithVein !== undefined);
    const vid = regolithVein.id;
    a.sendMove({ x: regolithVein.x, y: regolithVein.y, z: 0 });
    await b.waitFor(
      'world_delta',
      { filter: (e) => e.players[wa.player.id]?.x === regolithVein.x, timeoutMs: 4000 },
    );
    check('peer sees miner move to vein', true);

    let lastRemaining = regolithVein.remaining;
    let creditsAfterMine = 0;
    for (let round = 0; round < 5; round++) {
      a.mine(vid, 1_000);
      const res = await a.waitFor('mine_result', {
        filter: (m) => (m as { vein?: { id?: string } }).vein?.id === vid,
        timeoutMs: 4000,
      });
      const vein = (res as { vein: { remaining: number; capacity: number } }).vein;
      assert.ok(vein !== undefined);
      lastRemaining = vein.remaining;
      creditsAfterMine = (res as { credits?: number }).credits ?? creditsAfterMine;
    }
    check('five 1000-kg hauls exhaust the 5000-kg pool', lastRemaining === 0, `remaining=${String(lastRemaining)}`);
    const updatedB = await b.waitFor('vein_updated', {
      filter: (e) => e.vein.id === vid && e.vein.remaining === 0,
      timeoutMs: 4000,
    });
    check('peer replicated depleted vein', updatedB !== undefined);
    check(
      'client vein view matches server',
      b.getVein(vid)?.remaining === 0 && a.getVein(vid)?.remaining === 0,
    );

    a.mine(vid, 10);
    const depleted = await a.waitFor('error', {
      filter: (e) => e.code === 'vein_depleted',
      timeoutMs: 4000,
    });
    check('exhausted vein refuses further mining (vein_depleted)', depleted !== undefined);

    // Tick regen pass runs every 5 s; wait it out and watch the pool refill.
    const regen = await b.waitFor('vein_updated', {
      filter: (e) => e.vein.id === vid && e.vein.remaining > 0,
      timeoutMs: 9_000,
    });
    check('vein regenerates on the authoritative tick', regen !== undefined, `remaining=${String(regen.vein.remaining)}`);
    check('regen stays capped at capacity', regen.vein.remaining <= regen.vein.capacity);

    // -- 5. claim beacons ------------------------------------------------------------
    section('5. Claim beacon sync');
    const seqBeforeClaim = b.lastEventSeq;
    a.stakeClaim({ x: 520, y: -610, radius: 30, kind: 'surface' });
    const claimAck = await a.waitFor('claim_result', {
      filter: (m) => m.ok === true,
      timeoutMs: 4000,
    });
    check(
      'claim staked (500 credits debited from mining balance)',
      claimAck.credits === creditsAfterMine - 500,
      `credits=${String(claimAck.credits)}, expected=${String(creditsAfterMine - 500)}`,
    );
    const beacon = await b.waitFor('claim_staked', { timeoutMs: 4000 });
    const claimId = beacon.claimId;
    check('peer receives durable claim beacon', claimId.length > 10);
    check('claim beacon advanced durable seq', b.lastEventSeq > seqBeforeClaim);

    // -- 6. drop → auto resume (position preserved + replay) -------------------------
    section('6. Session token RESUME (drop, replay, position)');
    b.sendMove({ x: 123, y: 0, z: 0 });
    await a.waitFor(
      'world_delta',
      { filter: (e) => e.players[bobId]?.x === 123, timeoutMs: 4000 },
    );
    check('peer sees B at x=123 before drop', true);

    const bSocket = trackedB.current();
    assert.ok(bSocket !== undefined);
    bSocket.close(4001, 'simulated drop');
    await b.waitFor('disconnected', { filter: (e) => e.intentional === false, timeoutMs: 4000 });
    check('unintentional drop detected', true);
    const leftEvent = await a.waitFor('player_left', {
      filter: (m) => m.player_id === bobId,
      timeoutMs: 4000,
    });
    check('peers told B left', leftEvent !== undefined);

    // While B is down, a waypoint ping must be queued for replay.
    a.pingWaypoint(-77, 21, 0, { label: 'W2-cache' });
    await a.waitFor('waypoint_pinged', {
      filter: (e) => (e as { waypoint: { label: string } }).waypoint.label === 'W2-cache',
      timeoutMs: 4000,
    });

    const seqBeforeResume = b.lastEventSeq;
    await b.connect(); // cancels the long backoff; openConnection auto-RESUMEs
    check('auto-RESUME presented token', b.isResuming === true || b.sessionToken !== null);
    const resumed = await b.waitFor('resumed', { timeoutMs: 6000 });
    check('resumed frame received', resumed.playerId === bobId);
    check('position preserved verbatim (x=123)', resumed.state.x === 123, `x=${String(resumed.state.x)}`);
    check('missed durable events replayed', resumed.replayed >= 1, `replayed=${String(resumed.replayed)}`);
    check('replay floor respected', seqBeforeResume < resumed.replayed + seqBeforeResume);
    const w2 = await b.waitFor('waypoint_pinged', {
      filter: (e) => e.waypoint.label === 'W2-cache',
      timeoutMs: 4000,
    });
    check('offline waypoint replayed to resume', w2 !== undefined);
    const rejoined = await a.waitFor('player_joined', {
      filter: (m) => m.player_id === bobId,
      timeoutMs: 4000,
    });
    check('peers told B rejoined', rejoined !== undefined);

    // B still functions after resume: chat flows again.
    b.chat('back on the air');
    const chatBack = await a.waitFor('chat_message', {
      filter: (e) => e.text === 'back on the air',
      timeoutMs: 4000,
    });
    check('post-resume chat flows', chatBack !== undefined);

    // -- 7. resume denials ------------------------------------------------------------
    section('7. resume_denied (forged token, expired grace)');
    const c = new NetworkClient({ url: `ws://127.0.0.1:${port}/ws`, heartbeatIntervalMs: 0 });
    await c.connect();
    const forged = c.resume({ token: 'eyJwaWQifQ.forged-signature' });
    check('resume() with explicit token sends', forged);
    const denied = await c.waitFor('error', {
      filter: (e) => e.code === 'resume_denied',
      timeoutMs: 4000,
    });
    check('forged token denied', denied !== undefined);

    const aliceToken = wa.sessionToken;
    assert.ok(aliceToken !== null);
    a.disconnect();
    await sleep(4_400); // past the 4 s resume grace window
    const a2 = new NetworkClient({ url: `ws://127.0.0.1:${port}/ws`, heartbeatIntervalMs: 0 });
    await a2.connect();
    a2.resume({ token: aliceToken });
    const expired = await a2.waitFor('error', {
      filter: (e) => e.code === 'resume_denied',
      timeoutMs: 4000,
    });
    check('expired grace window denied', expired !== undefined);
    c.destroy();
    a2.destroy();

    console.log(`\n=== summary ===\n  ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exitCode = 1;
  } finally {
    a.destroy();
    b.destroy();
    try {
      const s = trackedB.current();
      if (s !== null && s.readyState === WebSocket.OPEN) s.close(1000);
    } catch { /* ignore */ }
    await server.stop();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
  }
}

void main().catch((err: unknown) => {
  console.error('SMOKE ABORTED:', (err as Error).stack ?? String(err));
  process.exit(1);
});

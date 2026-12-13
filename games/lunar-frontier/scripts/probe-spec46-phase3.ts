/**
 * Spec 46 Phase 3 Headless Verification Probe (TASK-PLAY-093c).
 *
 * Verifies server persistence & WebSocket replication of avatar heraldry:
 *   - database.ts        — `player_heraldry` SQLite table, upsert/get/list,
 *                          deletePlayer cascade
 *   - LunarServer.ts     — JOIN auto-assignment (collision-avoiding, seeded
 *                          overflow), `welcome` replication, `SET_HERALDRY`
 *                          validation + persistence + `heraldry_updated`
 *                          broadcast, `world_delta` (tick) heraldry deltas,
 *                          session-resume hydration
 *   - NetworkClient.ts   — `setHeraldry` outbound frame, `heraldry_updated`
 *                          inbound event, welcome/tick/player_joined heraldry
 *                          parsing, `localHeraldry` accessor
 *
 * 100% headless — no DOM, canvas, GLB, or NullEngine dependencies (the
 * server tier runs over real loopback WebSockets; the client tier over
 * injected fake sockets).
 */
import fs from 'node:fs';

import WebSocket from 'ws';

import DatabaseManager, { type PlayerHeraldryRow } from '../src/database';
import LunarServer, { DEFAULT_PORT } from '../src/server/LunarServer';
import NetworkClient, {
  type HeraldryUpdatedEvent,
  type WelcomeEvent,
  type WorldDeltaEvent,
} from '../src/network/NetworkClient';
import {
  HERALDRY_PALETTES,
  assignDistinctPalette,
  type PlayerHeraldry,
} from '../src/cosmetics/HeraldryCatalog';

const PORT = DEFAULT_PORT + 736; // 3736 — reserved for this probe
const DB_PATH = './.smoke-spec46-phase3.db';
const STANDALONE_DB_PATH = './.smoke-spec46-phase3-standalone.db';

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail?: string): void {
  if (condition) {
    passed += 1;
    console.log(`  [PASS] ${label}`);
  } else {
    failed += 1;
    console.error(`  [FAIL] ${label}${detail !== undefined ? ` — ${detail}` : ''}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rmDbFiles(base: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    fs.rmSync(base + suffix, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Raw-WebSocket frame recorder (mirrors smoke-lunarserver.ts conventions)
// ---------------------------------------------------------------------------

interface FrameRecorder {
  inbox: Array<Record<string, any>>;
  waitFor: (
    predicate: (m: Record<string, any>) => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<Record<string, any>>;
}

function record(ws: WebSocket): FrameRecorder {
  const inbox: Array<Record<string, any>> = [];
  let waiter: (() => void) | null = null;
  ws.on('message', (raw: WebSocket.RawData) => {
    try {
      const msg = JSON.parse(raw.toString()) as Record<string, any>;
      msg.__seen = false;
      inbox.push(msg);
      if (waiter !== null) waiter();
    } catch {
      /* ignore non-JSON test frames */
    }
  });
  const waitFor = async (
    predicate: (m: Record<string, any>) => boolean,
    label: string,
    timeoutMs = 5000,
  ): Promise<Record<string, any>> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = inbox.find((m) => !m.__seen && predicate(m));
      if (hit !== undefined) {
        hit.__seen = true;
        return hit;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `timed out waiting for: ${label} — inbox: ` +
            JSON.stringify(inbox.map((m) => ({ type: m.type, code: m.code }))),
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          waiter = null;
          resolve();
        }, remaining);
        waiter = () => {
          clearTimeout(timer);
          waiter = null;
          resolve();
        };
      });
    }
  };
  return { inbox, waitFor };
}

async function openWs(port: number): Promise<{ ws: WebSocket; rec: FrameRecorder }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const rec = record(ws); // listener attached before 'open'
  await new Promise<void>((resolve, reject) => {
    ws.on('open', () => resolve());
    ws.on('error', (err) => reject(err));
  });
  await rec.waitFor((m) => m.type === 'hello', 'hello');
  return { ws, rec };
}

async function joinPlayer(
  ws: WebSocket,
  rec: FrameRecorder,
  username: string,
): Promise<Record<string, any>> {
  ws.send(JSON.stringify({ type: 'JOIN', payload: { username } }));
  return rec.waitFor((m) => m.type === 'welcome', `welcome (${username})`);
}

// ---------------------------------------------------------------------------
// Fake socket for the isomorphic NetworkClient tier (no server involved)
// ---------------------------------------------------------------------------

interface FakeSocket {
  readyState: number;
  sent: string[];
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: (() => void) | null;
  onmessage: ((data: unknown) => void) | null;
  onerror: ((err: unknown) => void) | null;
  onclose: ((info: { code: number; reason: string }) => void) | null;
}

function makeFakeSocket(): FakeSocket {
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    send(data: string): void {
      socket.sent.push(data);
    },
    close(): void {
      socket.readyState = 3;
      socket.onclose?.({ code: 1000, reason: 'test teardown' });
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
  };
  return socket;
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('=== Spec 46 Phase 3 Probe: Server Persistence & WebSocket Replication ===');

  rmDbFiles(DB_PATH);
  rmDbFiles(STANDALONE_DB_PATH);

  // =========================================================================
  // [1] database.ts — player_heraldry persistence contract
  // =========================================================================
  console.log('\n[1] DatabaseManager player_heraldry persistence');
  {
    const db = new DatabaseManager(STANDALONE_DB_PATH);
    await db.initialize();

    await db.createPlayer({
      id: 'p-herald',
      username: 'herald1',
      faction: 'unaffiliated',
      credits: 0,
      role: 'surveyor',
    });

    const customBlob = JSON.stringify({ callsignTag: 'TST', customPrimaryHex: '#FF00AA' });
    const written: PlayerHeraldryRow = await db.setPlayerHeraldry({
      player_id: 'p-herald',
      palette_id: 'teal_mare',
      logo_id: 'crest_nova_star',
      custom_json: customBlob,
      updated_at: 1_700_000_000_000,
    });
    check(
      'setPlayerHeraldry returns the stored row verbatim',
      written.player_id === 'p-herald' &&
        written.palette_id === 'teal_mare' &&
        written.logo_id === 'crest_nova_star' &&
        written.custom_json === customBlob &&
        written.updated_at === 1_700_000_000_000,
      JSON.stringify(written),
    );

    const readBack = await db.getPlayerHeraldry('p-herald');
    check(
      'getPlayerHeraldry roundtrips palette/logo/custom_json',
      readBack !== undefined &&
        readBack.palette_id === 'teal_mare' &&
        readBack.logo_id === 'crest_nova_star' &&
        readBack.custom_json === customBlob,
    );
    check(
      'getPlayerHeraldry returns undefined for an unknown player',
      (await db.getPlayerHeraldry('nobody')) === undefined,
    );

    // Upsert overwrites in place (single row per player_id primary key).
    await db.setPlayerHeraldry({
      player_id: 'p-herald',
      palette_id: 'rust_syndicate',
      logo_id: 'crest_iron_shield',
      custom_json: null,
      updated_at: 1_700_000_009_000,
    });
    const overwritten = await db.getPlayerHeraldry('p-herald');
    const allRows = await db.listPlayerHeraldries();
    check(
      'setPlayerHeraldry upserts by player_id (no duplicate rows)',
      overwritten !== undefined &&
        overwritten.palette_id === 'rust_syndicate' &&
        overwritten.logo_id === 'crest_iron_shield' &&
        overwritten.custom_json === null &&
        allRows.filter((r) => r.player_id === 'p-herald').length === 1,
    );

    // deletePlayer must cascade into player_heraldry.
    await db.deletePlayer('p-herald');
    check(
      'deletePlayer cascades into player_heraldry',
      (await db.getPlayerHeraldry('p-herald')) === undefined,
    );

    await db.close();
    rmDbFiles(STANDALONE_DB_PATH);
  }

  // =========================================================================
  // Live server tier — sections [2]..[5]
  // =========================================================================
  const server = new LunarServer({ port: PORT, dbPath: DB_PATH });
  const sockets: WebSocket[] = [];
  await server.start();

  // A second read-only manager inspects rows while the server holds its write
  // handle (WAL mode allows concurrent readers on the same file).
  const reader = new DatabaseManager(DB_PATH);
  await reader.initialize();

  try {
    // -- [2] JOIN auto-assignment & welcome replication ----------------------
    console.log('\n[2] LunarServer JOIN auto-assignment & welcome replication');
    const a = await openWs(PORT);
    sockets.push(a.ws);
    const b = await openWs(PORT);
    sockets.push(b.ws);

    const welcomeA = await joinPlayer(a.ws, a.rec, 'alice');
    const heraldryA = welcomeA.heraldry as PlayerHeraldry;
    check(
      'welcome carries the local player heraldry',
      welcomeA.type === 'welcome' &&
        heraldryA !== undefined &&
        typeof heraldryA.paletteId === 'string' &&
        typeof heraldryA.logoId === 'string' &&
        typeof heraldryA.callsignTag === 'string',
      JSON.stringify(welcomeA.heraldry),
    );
    check(
      'fresh shard drops the first player into the first catalog palette',
      heraldryA.paletteId === HERALDRY_PALETTES[0]?.id,
      `got ${heraldryA.paletteId}`,
    );
    check(
      'auto-assigned callsign stencils the username (alice → ALIC)',
      heraldryA.callsignTag === 'ALIC',
      `got ${heraldryA.callsignTag}`,
    );
    check(
      'welcome.state also replicates heraldry (delta-shape parity)',
      (welcomeA.state as Record<string, unknown>)['heraldry'] !== undefined,
    );

    const welcomeB = await joinPlayer(b.ws, b.rec, 'bob');
    const heraldryB = welcomeB.heraldry as PlayerHeraldry;
    check(
      'second JOIN gets a distinct collision-avoiding palette',
      heraldryB.paletteId === HERALDRY_PALETTES[1]?.id &&
        heraldryB.paletteId !== heraldryA.paletteId,
      `alice=${heraldryA.paletteId} bob=${heraldryB.paletteId}`,
    );

    const autoRows = await reader.listPlayerHeraldries();
    check(
      'auto-assignment persists immediately (2 rows after 2 JOINs)',
      autoRows.length === 2 &&
        autoRows.some((r) => r.palette_id === heraldryA.paletteId) &&
        autoRows.some((r) => r.palette_id === heraldryB.paletteId),
      JSON.stringify(autoRows.map((r) => r.palette_id)),
    );

    // -- [3] SET_HERALDRY: validate, persist, broadcast ----------------------
    console.log('\n[3] SET_HERALDRY validation, persistence & heraldry_updated broadcast');
    const aliceId = String(welcomeA.player.id);
    const updated: PlayerHeraldry = {
      paletteId: 'cobalt_orbit',
      logoId: 'crest_iron_shield',
      callsignTag: 'ALC',
      customPrimaryHex: '#00FFCC',
    };

    a.ws.send(JSON.stringify({ type: 'SET_HERALDRY', payload: { heraldry: updated } }));

    const peerUpdate = await b.rec.waitFor(
      (m) => m.type === 'heraldry_updated' && m.player_id === aliceId,
      'peer heraldry_updated',
    );
    check(
      'peer receives heraldry_updated with the new palette/logo',
      peerUpdate.heraldry?.paletteId === 'cobalt_orbit' &&
        peerUpdate.heraldry?.logoId === 'crest_iron_shield' &&
        peerUpdate.heraldry?.callsignTag === 'ALC',
      JSON.stringify(peerUpdate.heraldry),
    );

    const selfUpdate = await a.rec.waitFor(
      (m) => m.type === 'heraldry_updated' && m.player_id === aliceId,
      'self heraldry_updated',
    );
    check(
      'author also receives the heraldry_updated fan-out',
      selfUpdate.heraldry?.paletteId === 'cobalt_orbit',
    );

    const savedRow = await reader.getPlayerHeraldry(aliceId);
    const savedCustom =
      savedRow !== undefined && savedRow.custom_json !== null
        ? (JSON.parse(savedRow.custom_json) as Record<string, unknown>)
        : {};
    check(
      'SET_HERALDRY persists palette/logo/custom_json to SQLite',
      savedRow !== undefined &&
        savedRow.palette_id === 'cobalt_orbit' &&
        savedRow.logo_id === 'crest_iron_shield' &&
        savedCustom['callsignTag'] === 'ALC' &&
        savedCustom['customPrimaryHex'] === '#00FFCC',
      JSON.stringify(savedRow),
    );

    // Malformed payloads must be rejected with bad_heraldry and never persist.
    a.ws.send(
      JSON.stringify({
        type: 'SET_HERALDRY',
        payload: {
          heraldry: { paletteId: 'chartreuse', logoId: 'crest_iron_shield', callsignTag: 'ALC' },
        },
      }),
    );
    const badPalette = await a.rec.waitFor((m) => m.type === 'error', 'bad_heraldry (palette)');
    check(
      'unknown paletteId rejected with bad_heraldry',
      badPalette.code === 'bad_heraldry',
      JSON.stringify(badPalette),
    );

    a.ws.send(
      JSON.stringify({
        type: 'SET_HERALDRY',
        payload: {
          heraldry: { paletteId: 'cobalt_orbit', logoId: 'crest_does_not_exist', callsignTag: 'ALC' },
        },
      }),
    );
    const badLogo = await a.rec.waitFor((m) => m.type === 'error', 'bad_heraldry (logo)');
    check(
      'unknown logoId rejected with bad_heraldry',
      badLogo.code === 'bad_heraldry',
      JSON.stringify(badLogo),
    );

    const rowAfterRejections = await reader.getPlayerHeraldry(aliceId);
    check(
      'rejected payloads never reach the database',
      rowAfterRejections?.palette_id === 'cobalt_orbit',
      JSON.stringify(rowAfterRejections),
    );

    // SET_HERALDRY before JOIN is refused.
    const c = await openWs(PORT);
    sockets.push(c.ws);
    c.ws.send(
      JSON.stringify({
        type: 'SET_HERALDRY',
        payload: { heraldry: { paletteId: 'teal_mare', logoId: 'crest_nova_star', callsignTag: 'ZZ' } },
      }),
    );
    const notJoined = await c.rec.waitFor((m) => m.type === 'error', 'not_joined');
    check('SET_HERALDRY before JOIN rejected with not_joined', notJoined.code === 'not_joined');
    c.ws.close();

    // -- [4] world_delta (tick) heraldry replication --------------------------
    console.log('\n[4] world_delta (20 Hz tick) heraldry replication');
    // Wait for the first tick carrying alice's entry. Any such tick sets the
    // server's lastSent baseline to the full current snapshot, so the NEXT
    // tick after a heraldry-only mutation must be a reference-diffed
    // heraldry delta without position noise. (We cannot assume a baseline
    // tick already fired: the whole probe can complete inside one 50ms tick
    // interval because better-sqlite3 is synchronous.)
    await b.rec.waitFor(
      (m) =>
        m.type === 'tick' &&
        Array.isArray(m.players) &&
        m.players.some((p: Record<string, any>) => p.id === aliceId),
      'baseline tick carrying an alice entry',
    );

    // Mutate heraldry only — no MOVE frames — so the delta tick must carry
    // exactly the changed field.
    const reskin: PlayerHeraldry = {
      paletteId: 'emerald_hydro',
      logoId: 'crest_maglev_rail',
      callsignTag: 'EMB',
    };
    a.ws.send(JSON.stringify({ type: 'SET_HERALDRY', payload: { heraldry: reskin } }));
    const tickWithHeraldry = await b.rec.waitFor(
      (m) =>
        m.type === 'tick' &&
        Array.isArray(m.players) &&
        m.players.some(
          (p: Record<string, any>) =>
            p.id === aliceId && p.heraldry?.paletteId === 'emerald_hydro',
        ),
      'tick carrying heraldry delta',
    );
    const deltaEntry = (tickWithHeraldry.players as Array<Record<string, any>>).find(
      (p) => p.id === aliceId,
    );
    check(
      'world_delta carries the changed heraldry for late consumers',
      deltaEntry?.heraldry?.logoId === 'crest_maglev_rail' &&
        deltaEntry?.heraldry?.callsignTag === 'EMB',
      JSON.stringify(deltaEntry),
    );
    check(
      'heraldry delta is reference-diffed (no position noise in the same frame)',
      deltaEntry !== undefined && deltaEntry['x'] === undefined && deltaEntry['vx'] === undefined,
      JSON.stringify(deltaEntry),
    );

    // -- [5] session resume: persisted heraldry survives re-JOIN --------------
    console.log('\n[5] Session resume — persisted heraldry survives re-JOIN');
    a.ws.close();
    await sleep(150); // let the server process player_left
    const a2 = await openWs(PORT);
    sockets.push(a2.ws);
    const welcomeA2 = await joinPlayer(a2.ws, a2.rec, 'alice');
    const resumed = welcomeA2.heraldry as PlayerHeraldry;
    check(
      're-JOIN hydrates the persisted heraldry (no re-assignment)',
      resumed.paletteId === 'emerald_hydro' &&
        resumed.logoId === 'crest_maglev_rail' &&
        resumed.callsignTag === 'EMB',
      JSON.stringify(resumed),
    );
    a2.ws.close();

    // -- [6] NetworkClient isomorphic dispatch (fake sockets) -----------------
    console.log('\n[6] NetworkClient heraldry dispatch (injected fake sockets)');
    const changed: PlayerHeraldry = {
      paletteId: 'violet_nebula',
      logoId: 'crest_orbital_ring',
      callsignTag: 'ALC',
    };
    const fakeSockets: FakeSocket[] = [];
    const net = new NetworkClient({
      url: 'ws://fake.local/ws',
      autoReconnect: false,
      heartbeatIntervalMs: 0,
      socketFactory: () => {
        const s = makeFakeSocket();
        fakeSockets.push(s);
        setTimeout(() => s.onopen?.(), 0);
        return s;
      },
    });

    // Holder object: closure assignments defeat control-flow narrowing on
    // plain `let` bindings, so events live in a mutable record instead.
    const events: {
      welcome: WelcomeEvent | null;
      heraldryUpdated: HeraldryUpdatedEvent | null;
      worldDelta: WorldDeltaEvent | null;
    } = { welcome: null, heraldryUpdated: null, worldDelta: null };
    net.on('welcome', (ev) => {
      events.welcome = ev;
    });
    net.on('heraldry_updated', (ev) => {
      events.heraldryUpdated = ev;
    });
    net.on('world_delta', (ev) => {
      events.worldDelta = ev;
    });

    await net.connect();
    check('fake-socket client reaches open state', net.state === 'open');

    // Outbound frame shape.
    net.setHeraldry(updated);
    const outbound = JSON.parse(fakeSockets[0]?.sent[0] ?? '{}') as Record<string, any>;
    check(
      'setHeraldry emits { type: SET_HERALDRY, payload: { heraldry } }',
      outbound.type === 'SET_HERALDRY' && outbound.payload?.heraldry?.paletteId === 'cobalt_orbit',
      JSON.stringify(outbound),
    );
    let threw = false;
    try {
      net.setHeraldry(null as unknown as PlayerHeraldry);
    } catch {
      threw = true;
    }
    check('setHeraldry rejects a non-object payload', threw);

    // Welcome hydration.
    net.handleFrame(
      JSON.stringify({
        type: 'welcome',
        player: { id: 'me-1', username: 'alice', faction: 'unaffiliated', role: 'surveyor', credits: 1000 },
        state: {},
        heraldry: updated,
        resources: {},
        inventory: {},
        world: { claims: [], infrastructure: [], rail_tracks: [] },
        own_claims: [],
        market: null,
        uptime: 1,
      }),
    );
    check(
      'welcome event exposes heraldry & localHeraldry accessor',
      events.welcome !== null &&
        events.welcome.heraldry?.paletteId === 'cobalt_orbit' &&
        net.localHeraldry?.paletteId === 'cobalt_orbit',
      JSON.stringify(events.welcome?.heraldry),
    );

    // Self heraldry_updated.
    net.handleFrame(
      JSON.stringify({
        type: 'heraldry_updated',
        player_id: 'me-1',
        heraldry: changed,
      }),
    );
    check(
      'heraldry_updated for self updates localHeraldry + dispatches typed event',
      events.heraldryUpdated !== null &&
        events.heraldryUpdated.playerId === 'me-1' &&
        events.heraldryUpdated.heraldry.paletteId === 'violet_nebula' &&
        net.localHeraldry?.logoId === 'crest_orbital_ring',
    );

    // Peer heraldry via player_joined, then live update.
    net.handleFrame(
      JSON.stringify({
        type: 'player_joined',
        player_id: 'peer-9',
        state: { username: 'bob', x: 1, y: 2, z: 0, heraldry: heraldryB },
      }),
    );
    check(
      'player_joined state seeds the remote heraldry',
      net.getRemote('peer-9')?.heraldry?.paletteId === heraldryB.paletteId,
    );
    net.handleFrame(
      JSON.stringify({
        type: 'heraldry_updated',
        player_id: 'peer-9',
        heraldry: changed,
      }),
    );
    check(
      'heraldry_updated for a tracked peer re-skins the remote entry',
      net.getRemote('peer-9')?.heraldry?.paletteId === 'violet_nebula',
    );

    // world_delta (tick wire name) heraldry parsing.
    net.handleFrame(
      JSON.stringify({
        type: 'tick',
        t: Date.now(),
        players: [{ id: 'peer-8', username: 'carol', x: 0, y: 0, z: 0, heraldry: updated }],
      }),
    );
    check(
      'world_delta parses heraldry into the delta event + remote tracker',
      events.worldDelta !== null &&
        events.worldDelta.players['peer-8']?.heraldry?.logoId === 'crest_iron_shield' &&
        net.getRemote('peer-8')?.heraldry?.callsignTag === 'ALC',
    );

    // Malformed frames degrade gracefully (never throw).
    let malformedThrew = false;
    try {
      net.handleFrame(
        JSON.stringify({ type: 'heraldry_updated', player_id: 'peer-9', heraldry: 'nope' }),
      );
      net.handleFrame(
        JSON.stringify({ type: 'tick', t: 1, players: [{ id: 'peer-7', heraldry: 42 }] }),
      );
    } catch {
      malformedThrew = true;
    }
    check(
      'malformed heraldry payloads degrade to catalog defaults without throwing',
      !malformedThrew &&
        events.heraldryUpdated !== null &&
        events.heraldryUpdated.heraldry.paletteId === HERALDRY_PALETTES[0]?.id &&
        net.getRemote('peer-9')?.heraldry?.paletteId === HERALDRY_PALETTES[0]?.id &&
        net.getRemote('peer-7')?.heraldry === undefined,
      JSON.stringify({
        lastEvent: events.heraldryUpdated,
        peer9: net.getRemote('peer-9')?.heraldry,
      }),
    );
    net.destroy();

    // -- [7] Overflow determinism (>16 active palettes) -----------------------
    console.log('\n[7] Palette overflow determinism (catalog contract)');
    const allPalettes = HERALDRY_PALETTES.map((p) => p.id);
    const seeded1 = assignDistinctPalette(allPalettes, 'player-x');
    const seeded2 = assignDistinctPalette(allPalettes, 'player-x');
    const unseeded = assignDistinctPalette(allPalettes);
    check(
      'seeded overflow assignment is deterministic across calls',
      seeded1 === seeded2 && allPalettes.includes(seeded1),
      `${seeded1} vs ${seeded2}`,
    );
    check('unseeded overflow assignment stays within the catalog', allPalettes.includes(unseeded));
  } finally {
    for (const ws of sockets) {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
    await reader.close().catch(() => undefined);
    await server.stop();
    rmDbFiles(DB_PATH);
  }

  console.log(`\n=== Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

void main().catch((err: unknown) => {
  console.error('probe-spec46-phase3 crashed:', err);
  process.exit(1);
});
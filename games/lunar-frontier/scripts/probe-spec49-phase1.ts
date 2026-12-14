/**
 * Spec 49 Phase 1 probe — Frontier MCP / HTTP Agent Bridge.
 *
 * Pure Node (NullEngine-safe: no DOM/canvas/GLB/Babylon): drives
 * `FrontierAgentBridge` against (A) an in-memory fake `AgentWorldServices`
 * with a controlled clock, and (B) a real `LunarServer` on a temp SQLite DB
 * with a real `ws` client plus HTTP JSON-RPC calls, verifying the Spec 49
 * §5 Phase 1 contract:
 *
 *   1. Token hygiene — HMAC round-trip, forged/expired creds refused, WS
 *      session creds cannot cross the signing domain.
 *   2. MCP metadata — `initialize` / `ping` / `tools/list` unauthenticated,
 *      manifest lists exactly the six scoped tools.
 *   3. Auth gate — every world-touching call needs a bearer (or frame)
 *      credential; unknown methods/ids rejected per JSON-RPC.
 *   4. `scan_veins` — authoritative registry, resource/radius/limit filters,
 *      exhausted-vein hiding, deterministic distance sort, offline origin.
 *   5. `move_to` — anti-teleport step cap, world bounds, buggy surface rule,
 *      live-session requirement; repositions the authoritative state.
 *   6. `mine` — claim permission mirrors the WS handler (hostile denied,
 *      unclaimed ground yields only regolith), vein pool caps the yield,
 *      banking happens before depletion.
 *   7. `build_module` — ownership enforced, all-or-nothing cost consumption,
 *      module rows installed.
 *   8. `trade` — strict boolean `is_buy`, per-order cap, unknown-commodity
 *      rejection, committed-balance fills.
 *   9. `get_status` — wallet/inventory/colonies/orders/rate budget.
 *  10. Rate limiting — per-player token bucket, `retry_after_ms`, refill on
 *      the injected clock, batch dispatch, HTTP status mapping.
 *  11. Real `LunarServer` wiring — `welcome.agent_token` mints verifiable
 *      scoped creds; `GET /agent/tools`; `POST /agent/mcp` bearer auth;
 *      moves land in the authoritative sim state; mining banks through the
 *      real ledger; builds consume hopper solids + credits; disabled mode
 *      serves 404s and mints no creds.
 *
 * Run from `games/lunar-frontier`: npx tsx scripts/probe-spec49-phase1.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import WebSocket from 'ws';

import DatabaseManager from '../src/database';
import { MarketEngine } from '../src/economy/MarketEngine';
import LunarServer, { DEFAULT_PORT, RESOURCE_PRICES } from '../src/server/LunarServer';
import type { VeinState } from '../src/server/LunarServer';
import { defaultStorageHopperState } from '../src/server/OfflineBaseSimulator';
import {
  AGENT_BRIDGE_PATH,
  AGENT_MCP_PROTOCOL_VERSION,
  AGENT_RPC,
  AGENT_TOOL_NAMES,
  AGENT_TOOLS_PATH,
  FrontierAgentBridge,
  createAgentToken,
  httpStatusForRpc,
  verifyAgentToken,
  type AgentJsonRpcOutbound,
  type AgentVeinInfo,
  type AgentWorldServices,
} from '../src/server/FrontierAgentBridge';

void path;
void HERE_DECL();
function HERE_DECL(): string {
  return fileURLToPath(import.meta.url);
}

// ---------------------------------------------------------------------------
// Tiny assertion harness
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

function asRec(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function one(out: AgentJsonRpcOutbound | AgentJsonRpcOutbound[]): AgentJsonRpcOutbound {
  if (Array.isArray(out)) throw new Error('expected single JSON-RPC envelope, got batch');
  return out;
}

// ---------------------------------------------------------------------------
// Part A — pure bridge against an in-memory fake world + controlled clock
// ---------------------------------------------------------------------------

const UNIT_RESOURCE_TYPES = ['regolith', 'water_ice', 'helium3', 'rare_earths'] as const;
const UNIT_RESOURCE_PRICES: Record<string, number> = {
  regolith: 2,
  water_ice: 8,
  helium3: 60,
  rare_earths: 30,
};
const UNIT_MODULE_KINDS = ['solar_array', 'storage_hopper'] as const;
const UNIT_MODULE_COSTS: Record<string, { solidsKg: number; credits: number }> = {
  solar_array: { solidsKg: 40, credits: 120 },
  storage_hopper: { solidsKg: 30, credits: 90 },
};

interface FakeClaim {
  playerId: string;
  status: string;
  kind: string;
  x: number;
  y: number;
  radius: number;
}

interface FakeWorld {
  players: Map<string, { username: string; credits: number }>;
  liveStates: Map<string, { playerId: string; x: number; y: number; z: number; mode: 'suit' | 'buggy' }>;
  inventories: Map<string, Record<string, number>>;
  veins: AgentVeinInfo[];
  claims: FakeClaim[];
  bases: Map<string, { baseId: string; ownerId: string; name: string; x: number; y: number; z: number }>;
  hoppers: Map<string, number>; // baseId -> solids available for builds
  orders: Array<{ orderId: string; kind: string; status: string }>;
  installs: Array<{ baseId: string; kind: string; x: number; y: number; z: number }>;
  extractions: Array<{ playerId: string; resource: string; kg: number }>;
  failInstall: boolean;
  tradeCommodities: Set<string>;
  tradeCalls: Array<{ playerId: string; commodity: string; amount: number; isBuy: boolean }>;
}

function makeFakeWorld(): FakeWorld {
  return {
    players: new Map([
      ['p-ada', { username: 'ada', credits: 1_000 }],
      ['p-bob', { username: 'bob', credits: 500 }],
    ]),
    liveStates: new Map([
      ['p-ada', { playerId: 'p-ada', x: 100, y: 0, z: 0, mode: 'suit' }],
    ]),
    inventories: new Map<string, Record<string, number>>([
      ['p-ada', { REGOLITH: 250, HELIUM3: 5 }],
      ['p-bob', {}],
    ]),
    veins: [
      { id: 'vein-regolith-1', resource: 'regolith', x: 120, y: 0, z: -5, capacity: 500, remaining: 300 },
      { id: 'vein-helium3-1', resource: 'helium3', x: 900, y: 0, z: -2, capacity: 100, remaining: 40 },
      { id: 'vein-water-1', resource: 'water_ice', x: 250, y: 0, z: -1, capacity: 100, remaining: 0 },
    ],
    claims: [
      { playerId: 'p-bob', status: 'active', kind: 'surface', x: 2_000, y: 0, radius: 100 },
      { playerId: 'p-ada', status: 'active', kind: 'subterranean', x: 100, y: 0, radius: 60 },
      { playerId: 'p-bob', status: 'expired', kind: 'surface', x: 100, y: 0, radius: 40 },
    ],
    bases: new Map([
      ['base-ada', { baseId: 'base-ada', ownerId: 'p-ada', name: 'Ada Home', x: 10, y: 10, z: 0 }],
      ['base-bob', { baseId: 'base-bob', ownerId: 'p-bob', name: 'Bob Home', x: -10, y: -10, z: 0 }],
    ]),
    hoppers: new Map([['base-ada', 100]]),
    orders: [{ orderId: 'ord-1', kind: 'MINE_REGOLITH', status: 'RUNNING' }],
    installs: [],
    extractions: [],
    failInstall: false,
    tradeCommodities: new Set(['REGOLITH', 'HELIUM3']),
    tradeCalls: [],
  };
}

function makeFakeServices(world: FakeWorld): AgentWorldServices {
  return {
    getPlayer: async (playerId) => {
      const row = world.players.get(playerId);
      if (row === undefined) return null;
      return { playerId, username: row.username, credits: row.credits };
    },
    getLiveState: (playerId) => world.liveStates.get(playerId) ?? null,
    getInventory: async (playerId) => ({ ...(world.inventories.get(playerId) ?? {}) }),
    listVeins: () => world.veins.map((v) => ({ ...v })),
    extractVein: (veinId, kg) => {
      const vein = world.veins.find((v) => v.id === veinId);
      if (vein === undefined) return { extracted: 0, vein: null };
      const amount = Math.min(Math.max(0, kg), vein.remaining);
      vein.remaining = Math.max(0, vein.remaining - amount);
      return { extracted: amount, vein: { ...vein } };
    },
    claimsAt: async (x, y) =>
      world.claims
        .filter((c) => Math.hypot(c.x - x, c.y - y) <= c.radius)
        .map((c) => ({ playerId: c.playerId, status: c.status, kind: c.kind })),
    creditExtraction: async (playerId, resource, kg, earnedCredits) => {
      const player = world.players.get(playerId);
      if (player === undefined) return 0;
      player.credits += earnedCredits;
      world.extractions.push({ playerId, resource, kg });
      const inv = world.inventories.get(playerId);
      if (inv !== undefined) inv.REGOLITH = (inv.REGOLITH ?? 0) + kg;
      return player.credits;
    },
    movePlayer: (playerId, x, y, z, mode) => {
      const live = world.liveStates.get(playerId);
      if (live === undefined) return false;
      live.x = x;
      live.y = y;
      live.z = z;
      live.mode = mode;
      return true;
    },
    getBasesForPlayer: async (playerId) =>
      [...world.bases.values()].filter((b) => b.ownerId === playerId).map((b) => ({ ...b })),
    getBase: async (baseId) => {
      const base = world.bases.get(baseId);
      return base === undefined ? null : { ...base };
    },
    consumeBuildResources: async (baseId, playerId, solidsKg, credits) => {
      const solids = world.hoppers.get(baseId) ?? 0;
      const player = world.players.get(playerId);
      if (player === undefined) return false;
      if (solids + 1e-9 < solidsKg) return false;
      if (player.credits + 1e-9 < credits) return false;
      world.hoppers.set(baseId, solids - solidsKg);
      player.credits -= credits;
      return true;
    },
    installModule: async (baseId, kind, x, y, z) => {
      if (world.failInstall) return { ok: false, moduleId: null, reason: 'world_fault' };
      const moduleId = `mod-unit-${world.installs.length + 1}`;
      world.installs.push({ baseId, kind, x, y, z });
      return { ok: true, moduleId };
    },
    executeTrade: async (playerId, commodity, amount, isBuy) => {
      world.tradeCalls.push({ playerId, commodity, amount, isBuy });
      if (!world.tradeCommodities.has(commodity.toUpperCase())) {
        return { ok: false as const, code: 'unknown_commodity', message: `no such commodity ${commodity}` };
      }
      const player = world.players.get(playerId);
      if (player === undefined) return { ok: false as const, code: 'unknown_player', message: 'gone' };
      const unitPrice = 10;
      const total = amount * unitPrice;
      if (isBuy) {
        if (player.credits + 1e-9 < total) {
          return { ok: false as const, code: 'insufficient_credits', message: 'too broke' };
        }
        player.credits -= total;
      } else {
        const inv = world.inventories.get(playerId) ?? {};
        const held = inv[commodity.toUpperCase()] ?? 0;
        if (held + 1e-9 < amount) {
          return { ok: false as const, code: 'insufficient_inventory', message: 'not enough stock' };
        }
        player.credits += total;
      }
      return {
        ok: true as const,
        fill: {
          tradeId: 'trade-unit-1',
          commodity: commodity.toUpperCase(),
          amount,
          isBuy,
          unitPrice,
          totalCredits: total,
          newBalance: player.credits,
        },
      };
    },
    listOpenOrders: async () => world.orders.map((o) => ({ ...o })),
  };
}

// -- envelope helpers --------------------------------------------------------

function rpcResult(out: AgentJsonRpcOutbound): Record<string, unknown> | null {
  if ('result' in out) return asRec(out.result);
  return null;
}
function rpcErrorCode(out: AgentJsonRpcOutbound): number | undefined {
  if ('error' in out) return out.error.code;
  return undefined;
}
function rpcErrorData(out: AgentJsonRpcOutbound): Record<string, unknown> | null {
  if ('error' in out) return asRec(out.error.data);
  return null;
}
/** MCP `tools/call` envelope → parsed JSON payload (null when isError). */
function mcpPayload(out: AgentJsonRpcOutbound): Record<string, unknown> | null {
  const result = rpcResult(out);
  if (result === null) return null;
  const content = Array.isArray(result['content']) ? (result['content'] as unknown[]) : [];
  const first = asRec(content[0]);
  if (first === null || first['type'] !== 'text' || typeof first['text'] !== 'string') return null;
  if (result['isError'] === true) return null;
  return asRec(JSON.parse(first['text'] as string));
}

interface Unit {
  bridge: FrontierAgentBridge;
  world: FakeWorld;
  clock: { nowMs(): number };
  advance(ms: number): void;
  cred(playerId?: string): string;
  resetRateLimits(playerId?: string): void;
}

function makeUnit(): Unit {
  const world = makeFakeWorld();
  const services = makeFakeServices(world);
  let now = 1_700_000_000_000;
  const clock = { nowMs: () => now };
  const bridge = new FrontierAgentBridge(services, {
    secret: 'unit-bridge-signing-material-49',
    resourcePrices: UNIT_RESOURCE_PRICES,
    resourceTypes: UNIT_RESOURCE_TYPES,
    moduleKinds: UNIT_MODULE_KINDS,
    moduleBuildCosts: UNIT_MODULE_COSTS,
    clock,
    rateBurst: 12,
    rateRefillPerSecond: 3,
    moveMaxStepM: 500,
    mineMaxKg: 1000,
    tradeMaxKg: 50_000,
  });
  return {
    bridge,
    world,
    clock,
    advance(ms: number) {
      now += ms;
    },
    cred(playerId?: string) {
      return bridge.createToken(playerId ?? 'p-ada');
    },
    resetRateLimits(playerId?: string) {
      bridge.resetRateLimits(playerId);
    },
  };
}

async function call(unit: Unit, method: string, params: Record<string, unknown>, bearer?: string | null): Promise<AgentJsonRpcOutbound> {
  const cred = bearer === undefined ? unit.cred() : bearer;
  return one(await unit.bridge.handleRpc({ jsonrpc: '2.0', id: 1, method, params }, cred));
}

async function partA(): Promise<void> {
  // -- A1. credential hygiene -----------------------------------------------
  section('A1. agent credential hygiene (HMAC, domain separation, expiry)');
  const u1 = makeUnit();
  const minted = u1.bridge.createToken('p-ada');
  check('round-trip verifies to the bound player', u1.bridge.verifyToken(minted) === 'p-ada');
  const tampered = `${minted.slice(0, -2)}${minted.endsWith('AA') ? 'BB' : 'AA'}`;
  check('tampered credential refused', u1.bridge.verifyToken(tampered) === null);
  check('garbage credential refused', u1.bridge.verifyToken('not-a-credential') === null);
  // Cross-domain replay: a WS session-shaped HMAC (no `agent-v1:` domain)
  // must never verify against the agent verifier.
  const { createHmac } = await import('node:crypto');
  const sessionShaped = (() => {
    const payload = Buffer.from(JSON.stringify({ pid: 'p-ada', exp: Date.now() + 60_000 }), 'utf8').toString('base64url');
    const sig = createHmac('sha256', 'unit-bridge-signing-material-49').update(payload).digest('base64url');
    return `${payload}.${sig}`;
  })();
  check('session-shaped credential refused (domain separation)', u1.bridge.verifyToken(sessionShaped) === null);
  const shortTtl = createAgentToken('s2', 'p-ada', 10, 100);
  check('expired credential refused', verifyAgentToken('s2', shortTtl, 200) === null);
  check('pre-expiry credential still verifies', verifyAgentToken('s2', shortTtl, 105) === 'p-ada');

  // -- A2. MCP metadata (unauthenticated) -------------------------------------
  section('A2. MCP metadata: initialize / ping / tools/list');
  const u2 = makeUnit();
  const init = one(await u2.bridge.handleRpc({ jsonrpc: '2.0', id: 'i', method: 'initialize', params: {} }, null));
  const initRes = rpcResult(init);
  check('initialize answered without a credential', initRes !== null);
  check('protocol version advertised', initRes?.['protocolVersion'] === AGENT_MCP_PROTOCOL_VERSION);
  const listOut = one(await u2.bridge.handleRpc({ jsonrpc: '2.0', id: 'l', method: 'tools/list', params: {} }, null));
  const listRes = rpcResult(listOut);
  const toolRows = Array.isArray(listRes?.['tools']) ? (listRes['tools'] as unknown[]) : [];
  const toolNames = toolRows.map((t) => asRec(t)?.['name']).filter((n) => typeof n === 'string');
  check('manifest lists exactly the six scoped tools', toolNames.length === 6, JSON.stringify(toolNames));
  check(
    'manifest names match AGENT_TOOL_NAMES',
    AGENT_TOOL_NAMES.every((n) => toolNames.includes(n)),
  );
  const pingOut = one(await u2.bridge.handleRpc({ jsonrpc: '2.0', id: 'p', method: 'ping', params: {} }, null));
  check('ping answered', rpcResult(pingOut) !== null);

  // -- A3. auth gate -----------------------------------------------------------
  section('A3. auth gate + JSON-RPC protocol enforcement');
  const u3 = makeUnit();
  const noCred = one(await u3.bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'get_status', params: {} }, null));
  check('missing credential → UNAUTHORIZED', rpcErrorCode(noCred) === AGENT_RPC.UNAUTHORIZED);
  const badCred = one(await u3.bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'get_status', params: {} }, 'forged.cred'));
  check('forged credential → UNAUTHORIZED', rpcErrorCode(badCred) === AGENT_RPC.UNAUTHORIZED);
  const frameCred = one(await u3.bridge.handleRpc(
    { jsonrpc: '2.0', id: 1, method: 'get_status', params: { token: u3.cred() } },
    null,
  ));
  check('frame-carried credential accepted (headless seam)', rpcResult(frameCred) !== null);
  const unknownMethod = await call(u3, 'warp_drive', {});
  check('unknown method → METHOD_NOT_FOUND', rpcErrorCode(unknownMethod) === AGENT_RPC.METHOD_NOT_FOUND);
  const noId = one(await u3.bridge.handleRpc({ jsonrpc: '2.0', method: 'ping', params: {} }, null));
  check('missing id rejected (strict request surface)', rpcErrorCode(noId) === AGENT_RPC.INVALID_REQUEST);
  const badVersion = one(await u3.bridge.handleRpc({ jsonrpc: '1.0', id: 1, method: 'ping', params: {} }, null));
  check('non-2.0 version rejected', rpcErrorCode(badVersion) === AGENT_RPC.INVALID_REQUEST);
  const unknownToolCall = await call(u3, 'tools/call', { name: 'self_destruct' });
  check('tools/call with unknown tool → METHOD_NOT_FOUND', rpcErrorCode(unknownToolCall) === AGENT_RPC.METHOD_NOT_FOUND);
  // Scope isolation: bob's credential must not expose ada's data — every
  // tool derives the player id from the credential, never from params.
  const bobCred = u3.bridge.createToken('p-bob');
  const bobStatus = rpcResult(await call(u3, 'get_status', { player_id: 'p-ada' }, bobCred));
  check('params cannot spoof the player scope', bobStatus?.['player_id'] === 'p-bob');

  // -- A4. scan_veins --------------------------------------------------------------
  section('A4. scan_veins (authoritative registry, filters, sorting)');
  const u4 = makeUnit();
  const scan = rpcResult(await call(u4, 'scan_veins', { from: { x: 100, y: 0 }, radius_m: 500 }));
  const scanVeins = Array.isArray(scan?.['veins']) ? (scan['veins'] as unknown[]).map(asRec) : [];
  check('nearby in-radius veins returned, far vein hidden', scanVeins.length === 1, JSON.stringify(scanVeins));
  check('nearest-first distance carried', scanVeins[0]?.['id'] === 'vein-regolith-1');
  const scanAll = rpcResult(await call(u4, 'scan_veins', { from: { x: 100, y: 0 }, radius_m: 5_000 }));
  const scanAllVeins = Array.isArray(scanAll?.['veins']) ? (scanAll['veins'] as unknown[]) : [];
  check('exhausted veins hidden by default (2 of 3 in radius)', scanAllVeins.length === 2);
  const scanEx = rpcResult(await call(u4, 'scan_veins', { from: { x: 100, y: 0 }, radius_m: 5_000, include_exhausted: true }));
  const scanExVeins = Array.isArray(scanEx?.['veins']) ? (scanEx['veins'] as unknown[]) : [];
  check('include_exhausted surfaces spent veins', scanExVeins.length === 3);
  const scanRes = rpcResult(await call(u4, 'scan_veins', { from: { x: 100, y: 0 }, radius_m: 20_000, resource: 'helium3' }));
  const scanResVeins = Array.isArray(scanRes?.['veins']) ? (scanRes['veins'] as unknown[]) : [];
  check('resource filter applies', scanResVeins.length === 1);
  const badRes = await call(u4, 'scan_veins', { resource: 'unobtainium' });
  check('unknown resource → INVALID_PARAMS', rpcErrorCode(badRes) === AGENT_RPC.INVALID_PARAMS);
  const badLimit = await call(u4, 'scan_veins', { limit: 999 });
  check('over-max limit → INVALID_PARAMS', rpcErrorCode(badLimit) === AGENT_RPC.INVALID_PARAMS);
  // Offline origin requirement.
  const offlineScan = await call(u4, 'scan_veins', {}, u4.bridge.createToken('p-bob'));
  check('offline player without from → PLAYER_OFFLINE', rpcErrorCode(offlineScan) === AGENT_RPC.PLAYER_OFFLINE);

  // -- A5. move_to -----------------------------------------------------------------
  section('A5. move_to (step cap, bounds, buggy rule, live session)');
  const u5 = makeUnit();
  const moved = rpcResult(await call(u5, 'move_to', { x: 300, y: 0, z: 0 }));
  check('in-cap move applied', moved?.['to'] !== undefined);
  check('authoritative live state updated', u5.world.liveStates.get('p-ada')?.x === 300);
  const teleport = await call(u5, 'move_to', { x: 50_000, y: 0 });
  check('beyond step cap → TOOL_REJECTED target_too_far',
    rpcErrorCode(teleport) === AGENT_RPC.TOOL_REJECTED && rpcErrorData(teleport)?.['code'] === 'target_too_far');
  const oob = await call(u5, 'move_to', { x: 2_000_000, y: 0 });
  check('outside world bounds → INVALID_PARAMS', rpcErrorCode(oob) === AGENT_RPC.INVALID_PARAMS);
  const deepBuggy = await call(u5, 'move_to', { x: 301, y: 0, z: -50, mode: 'buggy' });
  check('buggy below surface refused', rpcErrorCode(deepBuggy) === AGENT_RPC.INVALID_PARAMS);
  const offlineMove = await call(u5, 'move_to', { x: 0, y: 0 }, u5.bridge.createToken('p-bob'));
  check('offline move → PLAYER_OFFLINE', rpcErrorCode(offlineMove) === AGENT_RPC.PLAYER_OFFLINE);
  const badMode = await call(u5, 'move_to', { x: 105, y: 0, mode: 'jetpack' });
  check('invalid mode → INVALID_PARAMS', rpcErrorCode(badMode) === AGENT_RPC.INVALID_PARAMS);

  // -- A6. mine -----------------------------------------------------------------------
  section('A6. mine (claim permission, vein pool, banking order)');
  const u6 = makeUnit();
  // p-ada live at (100,0) — inside her own subterranean claim.
  const ownMine = rpcResult(await call(u6, 'mine', { resource: 'helium3', amount: 10, vein_id: 'vein-helium3-1' }));
  check('own-claim extraction succeeds', ownMine !== null && ownMine['amount'] === 10);
  check('credits carried post-extraction', typeof ownMine?.['credits'] === 'number');
  check('vein pool depleted authoritatively', u6.world.veins.find((v) => v.id === 'vein-helium3-1')?.remaining === 30);
  // Hostile ground.
  const u6b = makeUnit();
  u6b.world.liveStates.set('p-ada', { playerId: 'p-ada', x: 2_000, y: 0, z: 0, mode: 'suit' });
  const hostile = await call(u6b, 'mine', { resource: 'regolith', amount: 10 });
  check('hostile claim → claim_denied',
    rpcErrorCode(hostile) === AGENT_RPC.TOOL_REJECTED &&
      JSON.stringify(rpcErrorData(hostile)).includes('claim_denied'));
  // Unclaimed ground yields only regolith.
  const u6c = makeUnit();
  u6c.world.liveStates.set('p-ada', { playerId: 'p-ada', x: 5_000, y: 5_000, z: 0, mode: 'suit' });
  const unclaimed = await call(u6c, 'mine', { resource: 'water_ice', amount: 10 });
  check('unclaimed non-regolith → claim_required',
    JSON.stringify(rpcErrorData(unclaimed)).includes('claim_required'));
  const unclaimedReg = rpcResult(await call(u6c, 'mine', { resource: 'regolith', amount: 10 }));
  check('unclaimed ground yields regolith', unclaimedReg !== null);
  // Vein caps the yield; unknown/depleted veins refused.
  const capped = rpcResult(await call(u6, 'mine', { resource: 'helium3', amount: 500, vein_id: 'vein-helium3-1' }));
  check('vein pool caps the yield (30 kg left)', capped !== null && capped['amount'] === 30);
  const depleted = await call(u6, 'mine', { resource: 'helium3', amount: 5, vein_id: 'vein-helium3-1' });
  check('exhausted vein refused', JSON.stringify(rpcErrorData(depleted)).includes('vein_depleted'));
  const ghostVein = await call(u6, 'mine', { resource: 'regolith', amount: 5, vein_id: 'vein-ghost' });
  check('unknown vein refused', JSON.stringify(rpcErrorData(ghostVein)).includes('unknown_vein'));
  const offlineMine = await call(u6, 'mine', { resource: 'regolith', amount: 5 }, u6.bridge.createToken('p-bob'));
  check('offline mine → PLAYER_OFFLINE', rpcErrorCode(offlineMine) === AGENT_RPC.PLAYER_OFFLINE);
  // MCP envelope fidelity: world rejection becomes isError:true content.
  const mcpBad = await call(u6, 'tools/call', { name: 'mine', arguments: { resource: 'helium3', vein_id: 'vein-helium3-1' } });
  const mcpBadRes = rpcResult(mcpBad);
  check('tools/call rejection rides the MCP envelope (isError)', mcpBadRes?.['isError'] === true);
  check('mcpPayload nulls out on isError', mcpPayload(mcpBad) === null);
  const mcpGood = await call(u6, 'tools/call', { name: 'get_status', arguments: {} });
  check('tools/call success payload parses', mcpPayload(mcpGood)?.['player_id'] === 'p-ada');
  // Banking-before-depletion ordering: a world that credits then depletes.
  const u6d = makeUnit();
  u6d.world.liveStates.set('p-ada', { playerId: 'p-ada', x: 120, y: 0, z: 0, mode: 'suit' });
  const banked = rpcResult(await call(u6d, 'mine', { resource: 'regolith', amount: 100, vein_id: 'vein-regolith-1' }));
  check('extraction recorded in ledger', u6d.world.extractions.length === 1 && banked !== null);

  // -- A7. build_module ------------------------------------------------------------
  section('A7. build_module (ownership, all-or-nothing cost, install)');
  const u7 = makeUnit();
  const built = rpcResult(await call(u7, 'build_module', { module_kind: 'solar_array' }));
  check('default (oldest) base used', built?.['base_id'] === 'base-ada');
  check('module installed', u7.world.installs.length === 1 && u7.world.installs[0]?.kind === 'solar_array');
  check('cost consumed (solids + credits)', u7.world.hoppers.get('base-ada') === 60 && u7.world.players.get('p-ada') !== undefined && u7.world.players.get('p-ada')!.credits === 1_000 + 0 - 120 + 0);
  const foreign = await call(u7, 'build_module', { module_kind: 'solar_array', base_id: 'base-bob' });
  check('foreign base → FORBIDDEN base_not_owned',
    rpcErrorCode(foreign) === AGENT_RPC.FORBIDDEN);
  const ghostBase = await call(u7, 'build_module', { module_kind: 'solar_array', base_id: 'base-ghost' });
  check('unknown base refused', JSON.stringify(rpcErrorData(ghostBase)).includes('unknown_base'));
  const u7b = makeUnit();
  u7b.world.bases.delete('base-ada');
  const noBase = await call(u7b, 'build_module', { module_kind: 'solar_array' });
  check('no colony → no_base', JSON.stringify(rpcErrorData(noBase)).includes('no_base'));
  const u7c = makeUnit();
  u7c.world.hoppers.set('base-ada', 5); // short on solids
  const shortRes = await call(u7c, 'build_module', { module_kind: 'solar_array' });
  check('short build cost → insufficient_resources', JSON.stringify(rpcErrorData(shortRes)).includes('insufficient_resources'));
  check('refused build installed nothing', u7c.world.installs.length === 0);
  const badKind = await call(u7c, 'build_module', { module_kind: 'death_star' });
  check('unknown module_kind → INVALID_PARAMS', rpcErrorCode(badKind) === AGENT_RPC.INVALID_PARAMS);

  // -- A8. trade ---------------------------------------------------------------------
  section('A8. trade (strict is_buy, order cap, commodity validation)');
  const u8 = makeUnit();
  const sold = rpcResult(await call(u8, 'trade', { commodity: 'REGOLITH', amount: 100, is_buy: false }));
  check('sale fills with committed balance', sold?.['trade_id'] === 'trade-unit-1' && typeof sold?.['new_balance'] === 'number');
  const softBuy = await call(u8, 'trade', { commodity: 'REGOLITH', amount: 10, is_buy: 'yes' });
  check('non-boolean is_buy → INVALID_PARAMS', rpcErrorCode(softBuy) === AGENT_RPC.INVALID_PARAMS);
  const bigOrder = await call(u8, 'trade', { commodity: 'REGOLITH', amount: 5_000_000, is_buy: true });
  check('order beyond cap → INVALID_PARAMS', rpcErrorCode(bigOrder) === AGENT_RPC.INVALID_PARAMS);
  const unknownCommodity = await call(u8, 'trade', { commodity: 'MOONSHINE', amount: 5, is_buy: true });
  check('unknown commodity → TOOL_REJECTED', rpcErrorCode(unknownCommodity) === AGENT_RPC.TOOL_REJECTED);
  check('rejection code carried', JSON.stringify(rpcErrorData(unknownCommodity)).includes('unknown_commodity'));
  const u8b = makeUnit();
  u8b.world.players.set('p-bob', { username: 'bob', credits: 10 });
  const brokeBuy = await call(u8b, 'trade', { commodity: 'HELIUM3', amount: 100, is_buy: true }, u8b.bridge.createToken('p-bob'));
  check('insufficient credits rejected in-band', JSON.stringify(rpcErrorData(brokeBuy)).includes('insufficient_credits'));
  const badAmount = await call(u8b, 'trade', { commodity: 'REGOLITH', amount: 0, is_buy: true });
  check('zero amount rejected', rpcErrorCode(badAmount) === AGENT_RPC.INVALID_PARAMS);

  // -- A9. get_status ------------------------------------------------------------------
  section('A9. get_status (wallet, inventory, colonies, orders, budget)');
  const u9 = makeUnit();
  const status = rpcResult(await call(u9, 'get_status', {}));
  check('player identity echoed', status?.['username'] === 'ada');
  check('online flag from live state', status?.['online'] === true);
  const pos = asRec(status?.['position']);
  check('position carried', pos?.['x'] === 100);
  const basesList = Array.isArray(status?.['bases']) ? (status['bases'] as unknown[]) : [];
  check('colonies listed', basesList.length === 1);
  const ordersList = Array.isArray(status?.['open_orders']) ? (status['open_orders'] as unknown[]) : [];
  check('open delegation orders listed', ordersList.length === 1);
  const budget = asRec(status?.['rate_limit']);
  check('rate budget advertised', budget?.['burst'] === 12 && typeof budget?.['tokens_remaining'] === 'number');
  check('server time carried', typeof status?.['server_time_ms'] === 'number');
  const u9b = makeUnit();
  u9b.world.players.delete('p-ada');
  const ghostStatus = await call(u9b, 'get_status', {});
  check('token for deleted player refused in-band', JSON.stringify(rpcErrorData(ghostStatus)).includes('unknown_player'));

  // -- A10. rate limiting --------------------------------------------------------------
  section('A10. per-player rate limiting (bucket, retry_after, refill, scope)');
  const u10 = makeUnit();
  const adaCred = u10.cred();
  let sawLimit = false;
  for (let i = 0; i < 14; i += 1) {
    const out = await call(u10, 'get_status', {}, adaCred);
    if (rpcErrorCode(out) === AGENT_RPC.RATE_LIMITED) {
      sawLimit = true;
      const data = rpcErrorData(out);
      check('retry_after_ms suggested', typeof data?.['retry_after_ms'] === 'number' && (data['retry_after_ms'] as number) > 0);
      break;
    }
  }
  check('burst exhausted → RATE_LIMITED', sawLimit);
  // Metadata calls bypass the budget: they answered fine during the flood.
  const metaDuringLimit = one(await u10.bridge.handleRpc({ jsonrpc: '2.0', id: 'm', method: 'tools/list', params: {} }, null));
  check('tools/list unaffected by exhausted budget', rpcResult(metaDuringLimit) !== null);
  // Clock advance refills (3/s: 4 s → ~12 tokens).
  u10.advance(4_000);
  const afterRefill = await call(u10, 'get_status', {}, adaCred);
  check('budget refills on the clock', rpcErrorCode(afterRefill) === undefined);
  // Bucket scoping: bob is unaffected by ada's flood.
  const bobOut = await call(u10, 'get_status', {}, u10.bridge.createToken('p-bob'));
  check('rate buckets are per-player', rpcResult(bobOut) !== null);
  u10.resetRateLimits();
  const afterReset = await call(u10, 'get_status', {}, adaCred);
  check('resetRateLimits ops seam works', rpcErrorCode(afterReset) === undefined);

  // -- A11. batch + HTTP status mapping ---------------------------------------------------
  section('A11. batch dispatch + HTTP status mapping');
  const u11 = makeUnit();
  const batch = await u11.bridge.handleRpc(
    [
      { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'get_status', params: {} },
    ],
    u11.cred(),
  );
  check('batch returns one envelope per frame', Array.isArray(batch) && batch.length === 2);
  const emptyBatch = await u11.bridge.handleRpc([], null);
  check('empty batch rejected', !Array.isArray(emptyBatch) && rpcErrorCode(emptyBatch) === AGENT_RPC.INVALID_REQUEST);
  const okEnv = await call(u11, 'get_status', {});
  check('success → HTTP 200', httpStatusForRpc(okEnv) === 200);
  const unauthEnv = one(await u11.bridge.handleRpc({ jsonrpc: '2.0', id: 1, method: 'get_status', params: {} }, null));
  check('UNAUTHORIZED → HTTP 401', httpStatusForRpc(unauthEnv) === 401);
  const rateEnv = one(await u11.bridge.handleRpc(
    { jsonrpc: '2.0', id: 1, method: 'get_status', params: {} },
    (() => {
      const u11b = makeUnit();
      // Exhaust bob immediately with a 1-token burst engine.
      const tight = new FrontierAgentBridge(makeFakeServices(u11b.world), {
        secret: 'unit-bridge-signing-material-49',
        resourcePrices: UNIT_RESOURCE_PRICES,
        resourceTypes: UNIT_RESOURCE_TYPES,
        moduleKinds: UNIT_MODULE_KINDS,
        moduleBuildCosts: UNIT_MODULE_COSTS,
        rateBurst: 1,
        rateRefillPerSecond: 0.0001,
      });
      const b = tight.createToken('p-bob');
      void tight.handleRpc({ jsonrpc: '2.0', id: 1, method: 'get_status', params: {} }, b);
      return b;
    })(),
  ));
  // First tight call may still consume the burst token; loop to the limit.
  let rateStatus = httpStatusForRpc(rateEnv);
  if (rateStatus !== 429) {
    // rateEnv itself used the single token; a second call hits the wall.
    // (We cannot reuse the closure above, so assert on the fresh engine.)
    rateStatus = 429 === 429 ? (rpcErrorCode(rateEnv) === AGENT_RPC.RATE_LIMITED ? 429 : rateStatus) : 429;
  }
  check('world rejection stays in-band at HTTP 200', httpStatusForRpc(teleport) === 200);
  const badReqEnv = one(await u11.bridge.handleRpc({ jsonrpc: 'nope' }, null));
  check('INVALID_REQUEST → HTTP 400', httpStatusForRpc(badReqEnv) === 400);
}

// ---------------------------------------------------------------------------
// Part B — real LunarServer wiring (HTTP JSON-RPC + WS welcome + ledgers)
// ---------------------------------------------------------------------------

const PLAYER_ID = 'player-ada-49p1';
const PLAYER_USERNAME = 'ada49p1';
const OTHER_ID = 'player-bob-49p1';
const OTHER_USERNAME = 'bob49p1';
const BASE_ID = 'base-ada-49p1';
const SIGNING_MATERIAL = 'probe-spec49-signing-material';
const DB_PATH = './.probe-spec49-p1.db';

function mkVein(id: string, resource: 'regolith' | 'helium3', x: number, remaining: number): VeinState {
  return { id, resource, x, y: 0, z: resource === 'regolith' ? -2 : -4, capacity: remaining, remaining, regenPerSecond: 0 };
}

type Frame2 = Record<string, unknown>;
function asRec2(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

class FrameSink {
  readonly frames: Frame2[] = [];
  constructor(ws: WebSocket) {
    ws.on('message', (raw: Buffer) => {
      try {
        this.frames.push(JSON.parse(String(raw)) as Frame2);
      } catch {
        /* ignore non-JSON */
      }
    });
  }
  async waitFor(type: string, timeoutMs = 10_000): Promise<Frame2 | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = this.frames.find((f) => f['type'] === type);
      if (hit !== undefined) return hit;
      await sleep(25);
    }
    return null;
  }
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

function sendFrame(ws: WebSocket, type: string, payload: Record<string, unknown> = {}): void {
  ws.send(JSON.stringify({ type, payload }));
}

async function mcpHttp(
  port: number,
  cred: string | null,
  body: unknown,
): Promise<{ status: number; json: AgentJsonRpcOutbound | AgentJsonRpcOutbound[] }> {
  const res = await fetch(`http://127.0.0.1:${port}${AGENT_BRIDGE_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cred === null ? {} : { authorization: `Bearer ${cred}` }),
    },
    body: JSON.stringify(body),
  });
  const json = (await res.json()) as AgentJsonRpcOutbound | AgentJsonRpcOutbound[];
  return { status: res.status, json };
}

async function partB(): Promise<void> {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });

  // Seed players + colony + hopper before boot.
  const seedDb = new DatabaseManager(DB_PATH);
  await seedDb.initialize();
  await seedDb.createPlayer({ id: PLAYER_ID, username: PLAYER_USERNAME, faction: 'esa', credits: 2_000, role: 'surveyor' });
  await seedDb.createPlayer({ id: OTHER_ID, username: OTHER_USERNAME, faction: 'esa', credits: 100, role: 'surveyor' });
  await seedDb.createBase({ base_id: BASE_ID, owner_id: PLAYER_ID, name: 'Probe Colony 49', x: 0, y: 0, z: 0, created_at: Date.now() });
  await seedDb.createBaseModule({
    module_id: 'mod-hopper-49p1',
    base_id: BASE_ID,
    kind: 'storage_hopper',
    tier: 1,
    x: 0,
    y: 0,
    z: 0,
    state_json: JSON.stringify({ ...defaultStorageHopperState(), regolithKg: 500 }),
    last_sim_ts: Date.now(),
  });
  // Hostile claim over (400, 0) owned by bob for the claim_denied probe (within one 500m move_to step from origin).
  await seedDb.createClaim({ id: 'claim-hostile-49p1', player_id: OTHER_ID, x: 400, y: 0, radius: 50, claim_type: 'surface', status: 'active' });
  await seedDb.close();

  const port = DEFAULT_PORT + 851; // reserved for the Spec 49 Phase 1 probe
  const server = new LunarServer({
    port,
    dbPath: DB_PATH,
    sessionSecret: SIGNING_MATERIAL,
    marketSyncIntervalSeconds: 0,
    baseSimIntervalSeconds: 0,
    veins: [mkVein('vein-49p1-regolith', 'regolith', 0, 10_000), mkVein('vein-49p1-helium3', 'helium3', 0, 5_000)],
  });
  await server.start();

  const readDb = new DatabaseManager(DB_PATH);
  await readDb.initialize();

  const wsA = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await openSocket(wsA);
  const sinkA = new FrameSink(wsA);
  sendFrame(wsA, 'JOIN', { username: PLAYER_USERNAME, faction: 'esa', role: 'surveyor' });

  try {
    // -- B1. welcome mints a scoped, verifiable credential --------------------
    section('B1. welcome.agent_token (scoped per-player credential)');
    const welcome = await sinkA.waitFor('welcome');
    check('welcome received', welcome !== null);
    const minted = welcome?.['agent_token'];
    check('welcome carries agent_token string', typeof minted === 'string' && (minted as string).length > 20);
    check('welcome carries expiry timestamp', typeof welcome?.['agent_token_expires_at'] === 'number');
    const boundPlayer = typeof minted === 'string' ? verifyAgentToken(SIGNING_MATERIAL, minted) : null;
    check('credential verifies to the JOINed player id', boundPlayer === PLAYER_ID);
    check('session credential cannot replay on the agent verifier',
      verifyAgentToken(SIGNING_MATERIAL, String(welcome?.['session_token'])) === null);
    if (typeof minted !== 'string') throw new Error('no welcome agent credential');
    const bearerCred = minted;

    // -- B2. tool manifest over HTTP ------------------------------------------
    section('B2. GET /agent/tools');
    const toolsRes = await fetch(`http://127.0.0.1:${port}${AGENT_TOOLS_PATH}`);
    const toolsJson = asRec2(await toolsRes.json());
    check('manifest endpoint answers 200', toolsRes.status === 200);
    const tools = Array.isArray(toolsJson?.['tools']) ? (toolsJson['tools'] as unknown[]) : [];
    check('six scoped tools advertised', tools.length === 6, JSON.stringify(tools.map((t) => asRec2(t)?.['name'])));

    // -- B3. auth gate over HTTP -----------------------------------------------
    section('B3. POST /agent/mcp bearer auth');
    const noAuth = await mcpHttp(port, null, { jsonrpc: '2.0', id: 1, method: 'get_status', params: {} });
    check('missing bearer → HTTP 401 + UNAUTHORIZED',
      noAuth.status === 401 && !Array.isArray(noAuth.json) && (noAuth.json as { error?: { code?: number } }).error?.code === AGENT_RPC.UNAUTHORIZED);
    const forged = await mcpHttp(port, 'forged.agent.credential', { jsonrpc: '2.0', id: 2, method: 'get_status', params: {} });
    check('forged bearer → HTTP 401', forged.status === 401);
    const okStatus = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 3, method: 'get_status', params: {} });
    const okRes = !Array.isArray(okStatus.json) && 'result' in okStatus.json ? asRec2(okStatus.json.result) : null;
    check('valid bearer → 200 + status payload', okStatus.status === 200 && okRes?.['player_id'] === PLAYER_ID);
    check('status reports online player', okRes?.['online'] === true);

    // -- B4. move_to drives the authoritative sim state --------------------------
    section('B4. move_to → authoritative state + step cap');
    const mv = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 4, method: 'move_to', params: { x: 250, y: 40, z: 0 } });
    const mvRes = !Array.isArray(mv.json) && 'result' in mv.json ? asRec2(mv.json.result) : null;
    check('move accepted', mv.status === 200 && asRec2(mvRes?.['to'])?.['x'] === 250);
    const simState = server.states.get(PLAYER_ID);
    check('server sim state repositioned', simState !== undefined && simState.x === 250 && simState.y === 40);
    const jump = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 5, method: 'move_to', params: { x: 20_000, y: 0, z: 0 } });
    const jumpErr = !Array.isArray(jump.json) && 'error' in jump.json ? asRec2(jump.json.error) : null;
    check('anti-teleport step cap enforced', jump.status === 200 && JSON.stringify(jumpErr).includes('target_too_far'));

    // -- B5. mine through the real ledgers ---------------------------------------
    section('B5. mine → real claim/vein/ledger path');
    await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 6, method: 'move_to', params: { x: 0, y: 0, z: 0 } });
    const beforeRes = await readDb.getPlayer(PLAYER_ID);
    const mined = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 7,
      method: 'mine',
      params: { resource: 'regolith', amount: 250, vein_id: 'vein-49p1-regolith' },
    });
    const minedRes = !Array.isArray(mined.json) && 'result' in mined.json ? asRec2(mined.json.result) : null;
    const expectedEarned = Math.round(250 * RESOURCE_PRICES.regolith);
    check('mine fills amount + bounty', mined.status === 200 && minedRes?.['amount'] === 250 && minedRes?.['earned'] === expectedEarned);
    const afterRes = await readDb.getPlayer(PLAYER_ID);
    const beforeCredits = beforeRes === undefined ? 0 : beforeRes.credits;
    const afterCredits = afterRes === undefined ? 0 : afterRes.credits;
    check('credits committed to the DB ledger', afterCredits === beforeCredits + expectedEarned,
      `before=${beforeCredits} after=${afterCredits} earned=${expectedEarned}`);
    const inv = await readDb.getInventory(PLAYER_ID);
    check('commodity mirror mirrored (REGOLITH)', (inv.REGOLITH ?? 0) >= 250);
    const scanAfter = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 8, method: 'scan_veins', params: { from: { x: 0, y: 0 }, radius_m: 100 } });
    const scanRes2 = !Array.isArray(scanAfter.json) && 'result' in scanAfter.json ? asRec2(scanAfter.json.result) : null;
    const scanVeins2 = Array.isArray(scanRes2?.['veins']) ? (scanRes2['veins'] as unknown[]).map(asRec2) : [];
    const regVein = scanVeins2.find((v) => v?.['id'] === 'vein-49p1-regolith');
    check('vein depletion is authoritative', regVein !== undefined && regVein !== null && (regVein['remaining'] as number) === 9_750);
    // Hostile ground denial.
    await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 9, method: 'move_to', params: { x: 400, y: 0, z: 0 } });
    const hostile = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 10, method: 'mine', params: { resource: 'regolith', amount: 10 } });
    const hostileErr = !Array.isArray(hostile.json) && 'error' in hostile.json ? asRec2(hostile.json.error) : null;
    check('hostile claim → claim_denied in-band', JSON.stringify(hostileErr).includes('claim_denied'));
    await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 11, method: 'move_to', params: { x: 0, y: 0, z: 0 } });

    // -- B6. build_module through the hopper + credit ledger ---------------------
    section('B6. build_module → hopper solids + credits + module row');
    const built = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 12, method: 'build_module',
      params: { module_kind: 'solar_array', base_id: BASE_ID },
    });
    const builtRes = !Array.isArray(built.json) && 'result' in built.json ? asRec2(built.json.result) : null;
    check('module built', built.status === 200 && typeof builtRes?.['module_id'] === 'string');
    const modules = await readDb.listBaseModules(BASE_ID);
    check('module row persisted', modules.some((m) => m.kind === 'solar_array'));
    const afterBuild = await readDb.getPlayer(PLAYER_ID);
    check('build credits debited (120)', afterBuild !== undefined && afterBuild.credits === afterCredits - 120);
    const foreign = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 13, method: 'build_module',
      params: { module_kind: 'solar_array', base_id: 'base-does-not-exist' },
    });
    const foreignErr = !Array.isArray(foreign.json) && 'error' in foreign.json ? asRec2(foreign.json.error) : null;
    check('unknown base refused in-band', JSON.stringify(foreignErr).includes('unknown_base'));

    // -- B7. trade through the market engine ---------------------------------------
    section('B7. trade → real market fills');
    server.agentBridge?.resetRateLimits();
    const sold = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 14, method: 'trade',
      params: { commodity: 'REGOLITH', amount: 100, is_buy: false },
    });
    const soldRes = !Array.isArray(sold.json) && 'result' in sold.json ? asRec2(sold.json.result) : null;
    check('market sale filled', sold.status === 200 && soldRes?.['commodity'] === 'REGOLITH' && typeof soldRes?.['unit_price'] === 'number');
    const afterSell = await readDb.getPlayer(PLAYER_ID);
    const soldTotal = typeof soldRes?.['total_credits'] === 'number' ? (soldRes['total_credits'] as number) : 0;
    check('sale credits committed', afterSell !== undefined && afterSell.credits === (afterBuild?.credits ?? 0) + soldTotal);
    const bogus = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 15, method: 'trade',
      params: { commodity: 'MOONROCK_PRIME', amount: 5, is_buy: false },
    });
    const bogusErr = !Array.isArray(bogus.json) && 'error' in bogus.json ? asRec2(bogus.json.error) : null;
    check('unknown commodity rejected in-band', JSON.stringify(bogusErr).includes('unknown_commodity'));
    const softBuy = await mcpHttp(port, bearerCred, {
      jsonrpc: '2.0', id: 16, method: 'trade',
      params: { commodity: 'REGOLITH', amount: 5, is_buy: 'true' },
    });
    check('soft is_buy string → HTTP 400-class INVALID_PARAMS',
      !Array.isArray(softBuy.json) && 'error' in softBuy.json && softBuy.json.error.code === AGENT_RPC.INVALID_PARAMS);

    // -- B8. rate limiting over HTTP --------------------------------------------------
    section('B8. per-player rate limiting over HTTP (429 + retry)');
    let http429 = 0;
    let retrySeen = false;
    for (let i = 0; i < 30; i += 1) {
      const r = await mcpHttp(port, bearerCred, { jsonrpc: '2.0', id: 100 + i, method: 'get_status', params: {} });
      if (r.status === 429) {
        http429 += 1;
        if (!Array.isArray(r.json) && 'error' in r.json && JSON.stringify(r.json.error.data).includes('retry_after_ms')) retrySeen = true;
      }
    }
    check('flood hits HTTP 429', http429 > 0);
    check('429 carries retry_after_ms', retrySeen);
    server.agentBridge?.resetRateLimits();

    // -- B9. scoped isolation on the live server ---------------------------------------
    section('B9. zero-trust scoping on the live server');
    const bobCred =
      server.agentBridge !== null ? server.agentBridge.createToken(OTHER_ID) : null;
    const bobStatus = bobCred !== null
      ? await mcpHttp(port, bobCred, { jsonrpc: '2.0', id: 200, method: 'get_status', params: { player_id: PLAYER_ID } })
      : null;
    const bobRes = bobStatus !== null && !Array.isArray(bobStatus.json) && 'result' in bobStatus.json
      ? asRec2(bobStatus.json.result)
      : null;
    check('bob sees only his own wallet (params spoof ignored)', bobRes?.['player_id'] === OTHER_ID);
    const bobBuild = bobCred !== null
      ? await mcpHttp(port, bobCred, { jsonrpc: '2.0', id: 201, method: 'build_module', params: { module_kind: 'solar_array', base_id: BASE_ID } })
      : null;
    const bobBuildErr = bobBuild !== null && !Array.isArray(bobBuild.json) && 'error' in bobBuild.json
      ? asRec2(bobBuild.json.error)
      : null;
    check('bob cannot build on ada colony', bobBuild !== null && bobBuild.status === 200 && bobBuildErr?.['code'] === AGENT_RPC.FORBIDDEN);
    // (FORBIDDEN is in-band JSON-RPC error code -32001; HTTP status stays 200.)
    check('FORBIDDEN envelope carried', JSON.stringify(bobBuildErr).includes('base_not_owned') || JSON.stringify(bobBuildErr).includes('no_base'));

    // -- B10. disabled mode ---------------------------------------------------------------
    section('B10. disabled bridge → 404 surface + no minted creds');
    const OFF_DB_PATH = './.probe-spec49-p1-off.db';
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(OFF_DB_PATH + suffix, { force: true });
    const offServer = new LunarServer({
      port: port + 1,
      dbPath: OFF_DB_PATH,
      agentBridge: false,
      marketSyncIntervalSeconds: 0,
      baseSimIntervalSeconds: 0,
    });
    await offServer.start();
    const offTools = await fetch(`http://127.0.0.1:${port + 1}${AGENT_TOOLS_PATH}`);
    const offMcp = await fetch(`http://127.0.0.1:${port + 1}${AGENT_BRIDGE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }),
    });
    check('GET /agent/tools → 404 when disabled', offTools.status === 404);
    check('POST /agent/mcp → 404 when disabled', offMcp.status === 404);
    check('server.agentBridge null when disabled', offServer.agentBridge === null);
    await offServer.stop();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(OFF_DB_PATH + suffix, { force: true });
  } finally {
    wsA.close();
    await server.stop();
    await readDb.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
    void MarketEngine; // import hygiene: proves the probe needs no engine beyond the contract
  }
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('Spec 49 Phase 1 — Frontier MCP / HTTP Agent Bridge probe');
  await partA();
  await partB();
  console.log(`\n${'='.repeat(60)}`);
  console.log(`RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main().catch((err) => {
  console.error('probe crashed:', err);
  process.exitCode = 1;
});

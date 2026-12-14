/**
 * Lunar Frontier — Spec 49 Phase 1: Frontier MCP / HTTP Agent Bridge.
 *
 * A scoped, rate-limited JSON-RPC 2.0 / MCP tool surface that lets
 * player-deployed agents (AX `Task` sandboxes, Agent Substrate runtimes,
 * or direct HTTP clients) drive one authoritative player's lunar session:
 *
 *   scan_veins    — list nearby resource veins (distance-sorted, filterable)
 *   move_to       — reposition the avatar within an anti-teleport step cap
 *   mine          — extract resources through the authoritative claim/vein
 *                   ledger (mirrors the WS `MINE` contract)
 *   build_module  — install a colony blueprint module (hopper solids +
 *                   credits consumed all-or-nothing, `base_updated` fanned)
 *   trade         — buy/sell a commodity through the MarketEngine book
 *   get_status    — wallet, inventory, colonies, open orders, rate budget
 *
 * Wire surface
 * ------------
 * Two equivalent entry points share one dispatch core (`handleRpc`):
 *
 *   1. MCP methods  — `initialize`, `tools/list`, `ping`, and `tools/call`
 *      (`params: { name, arguments }`). `tools/call` answers with the MCP
 *      content envelope (`{ content: [{ type, text }], isError }`); world
 *      rejections surface as `isError: true` results, protocol problems as
 *      JSON-RPC errors.
 *   2. Direct JSON-RPC — the tool name itself as `method` (e.g.
 *      `{ "jsonrpc": "2.0", "id": 1, "method": "mine", "params": {...} }`),
 *      answered with the raw tool result.
 *
 * Authentication is per player/agent token: an HMAC-SHA256 credential bound
 * to exactly one player id and domain-separated from the WS session-resume
 * tokens (payload `kind: 'agent'`, signature over `agent-v1:<payload>`), so
 * neither token type can be replayed as the other. Tokens are presented via
 * the `Authorization: Bearer <token>` HTTP header or `params.token` /
 * `params.access_token` / `params.agent_token` on the RPC frame. `LunarServer`
 * issues them in the WS `welcome` frame; `initialize` / `tools/list` /
 * `ping` are unauthenticated metadata and never touch the world.
 *
 * Zero-trust scoping
 * ------------------
 * A token unlocks *only* its bound player: every tool validates against
 * that player's authoritative state (position, claims, wallet, colonies),
 * and cross-player actions are refused (`claim_denied`, `base_not_owned`).
 * The bridge holds no credentials of its own — all world effects route
 * through the structural {@link AgentWorldServices} surface implemented by
 * `LunarServer`, which remains the sole authority on physics and economy.
 * Agents cannot cheat speeds or teleport: `move_to` is capped at
 * {@link AGENT_MOVE_MAX_STEP_M} per call and bounds-checked like the WS
 * `MOVE` frame.
 *
 * Rate limiting
 * -------------
 * One token bucket per player (default: burst {@link AGENT_RATE_BURST},
 * refill {@link AGENT_RATE_REFILL_PER_SECOND} per second). Exhausted
 * buckets answer with JSON-RPC error {@link AGENT_RPC.RATE_LIMITED} and a
 * `retry_after_ms` hint (HTTP 429 on the Fastify route).
 *
 * Purity
 * ------
 * The module is NullEngine-safe: no DOM, canvas, Babylon, three, GLB or
 * sqlite dependencies — the only runtime import is `node:crypto` for the
 * HMAC token helpers. `AgentWorldServices` is structural (mirroring
 * `DelegationWorldServices`), so headless tests inject an in-memory fake
 * and drive the entire tool contract without a database or a server.
 *
 * Offline players
 * ---------------
 * Position-dependent tools (`scan_veins` without an explicit `from`,
 * `move_to`, `mine`) require a live session state and answer
 * {@link AGENT_RPC.PLAYER_OFFLINE} otherwise. Wallet/economy tools
 * (`trade`, `build_module`, `get_status`) read through the database and
 * work while the owner is away — the seam Spec 49 Phase 2 (AX
 * suspend/resume) extends into fully offline task execution.
 *
 * Usage:
 *   const bridge = new FrontierAgentBridge(services, {
 *     secret, resourcePrices: RESOURCE_PRICES, resourceTypes: RESOURCE_TYPES,
 *     moduleKinds: BASE_MODULE_KINDS, moduleBuildCosts: DELEGATION_MODULE_BUILD_COSTS,
 *   });
 *   const reply = await bridge.handleRpc(frame, bearer);
 */

import { createHmac, timingSafeEqual } from 'node:crypto';

// ---------------------------------------------------------------------------
// Wire constants
// ---------------------------------------------------------------------------

/** Fastify route the bridge mounts on (POST, JSON-RPC 2.0 frames). */
export const AGENT_BRIDGE_PATH = '/agent/mcp';
/** Fastify route exposing the read-only tool manifest (GET). */
export const AGENT_TOOLS_PATH = '/agent/tools';

/** MCP protocol version advertised by `initialize`. */
export const AGENT_MCP_PROTOCOL_VERSION = '2025-06-18';
/** `serverInfo.name` advertised by `initialize`. */
export const AGENT_MCP_SERVER_NAME = 'lunar-frontier-agent-bridge';
/** `serverInfo.version` advertised by `initialize`. */
export const AGENT_MCP_SERVER_VERSION = '1.0.0';

/** The six scoped tools this bridge exposes (Spec 49 §5 Phase 1). */
export const AGENT_TOOL_NAMES = [
  'scan_veins',
  'move_to',
  'mine',
  'build_module',
  'trade',
  'get_status',
] as const;

/** One callable agent tool. */
export type AgentToolName = (typeof AGENT_TOOL_NAMES)[number];

/** JSON-RPC 2.0 error codes (standard block + agent-bridge app block). */
export const AGENT_RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  /** Missing, malformed, forged or expired agent token. */
  UNAUTHORIZED: -32000,
  /** Authenticated but out of scope for this token's player. */
  FORBIDDEN: -32001,
  /** Position-dependent tool without a live session state. */
  PLAYER_OFFLINE: -32002,
  /** World-state rejection (claim_denied, vein_depleted, ...). */
  TOOL_REJECTED: -32010,
  /** Rate budget exhausted; `data.retry_after_ms` carries the wait. */
  RATE_LIMITED: -32029,
} as const;

// ---------------------------------------------------------------------------
// Tunables (all injectable through {@link FrontierAgentBridgeOptions})
// ---------------------------------------------------------------------------

/** Default agent-token lifetime: 24 h (AX tasks may outlive WS sessions). */
export const AGENT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
/** Token-bucket burst size (calls allowed back-to-back). */
export const AGENT_RATE_BURST = 12;
/** Token-bucket refill rate (tokens per second). */
export const AGENT_RATE_REFILL_PER_SECOND = 3;
/** Anti-teleport cap: max horizontal distance one `move_to` may cover (m). */
export const AGENT_MOVE_MAX_STEP_M = 500;
/** Per-call `mine` amount cap (kg), mirroring the WS `MAX_MINE_AMOUNT`. */
export const AGENT_MINE_MAX_KG = 1000;
/** Per-call `trade` amount cap (kg), mirroring `MAX_TRADE_AMOUNT`. */
export const AGENT_TRADE_MAX_KG = 50_000;
/** Default `scan_veins` search radius when unset (m). */
export const AGENT_SCAN_DEFAULT_RADIUS_M = 2000;
/** Hard cap on a `scan_veins` search radius (m). */
export const AGENT_SCAN_MAX_RADIUS_M = 20_000;
/** Default / max rows returned by one `scan_veins` call. */
export const AGENT_SCAN_DEFAULT_LIMIT = 20;
export const AGENT_SCAN_MAX_LIMIT = 100;
/** Absolute position bounds, mirroring the server's `MAX_POSITION`. */
export const AGENT_MAX_POSITION_M = 1_000_000;
/** Default `mine` amount when the agent omits it (kg). */
export const AGENT_MINE_DEFAULT_KG = 100;
/** Fallback module build cost when the kind has no priced entry. */
export const AGENT_DEFAULT_MODULE_BUILD_COST: Readonly<{
  solidsKg: number;
  credits: number;
}> = Object.freeze({ solidsKg: 40, credits: 120 });

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 frame types
// ---------------------------------------------------------------------------

/** Inbound JSON-RPC 2.0 request (single or batch element). */
export interface AgentJsonRpcRequest {
  jsonrpc: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

/** Outbound JSON-RPC 2.0 success envelope. */
export interface AgentJsonRpcSuccess {
  jsonrpc: '2.0';
  id: string | number | null;
  result: unknown;
}

/** Outbound JSON-RPC 2.0 error envelope. */
export interface AgentJsonRpcError {
  jsonrpc: '2.0';
  id: string | number | null;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/** Any outbound JSON-RPC envelope. */
export type AgentJsonRpcOutbound = AgentJsonRpcSuccess | AgentJsonRpcError;

/** One MCP tool descriptor as advertised by `tools/list`. */
export interface AgentToolDescriptor {
  name: AgentToolName;
  description: string;
  /** JSON Schema (draft-07 subset) of the `arguments` object. */
  inputSchema: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Structural world-service contracts (LunarServer implements these)
// ---------------------------------------------------------------------------

/** One authoritative resource vein snapshot. */
export interface AgentVeinInfo {
  id: string;
  resource: string;
  x: number;
  y: number;
  z: number;
  capacity: number;
  remaining: number;
}

/** One claim overlapping a position. */
export interface AgentClaimInfo {
  playerId: string;
  status: string;
  kind: string;
}

/** One persistent player colony. */
export interface AgentBaseInfo {
  baseId: string;
  ownerId: string;
  name: string;
  x: number;
  y: number;
  z: number;
}

/** Database-backed player identity (works while offline). */
export interface AgentPlayerInfo {
  playerId: string;
  username: string;
  credits: number;
}

/** Live in-memory session state (only present while connected). */
export interface AgentLiveState {
  playerId: string;
  x: number;
  y: number;
  z: number;
  mode: 'suit' | 'buggy';
}

/** Committed market fill returned by `executeTrade`. */
export interface AgentTradeFill {
  tradeId: string;
  commodity: string;
  amount: number;
  isBuy: boolean;
  unitPrice: number;
  totalCredits: number;
  newBalance: number;
}

/** One open delegation order summary. */
export interface AgentOrderInfo {
  orderId: string;
  kind: string;
  status: string;
}

/** Result of one module install attempt. */
export interface AgentInstallResult {
  ok: boolean;
  moduleId: string | null;
  reason?: string;
}

/**
 * Minimal authoritative world surface the bridge drives — structural, like
 * {@link DelegationWorldServices}, so headless tests inject an in-memory
 * fake with zero sqlite/Babylon dependencies. Synchronous members are
 * in-memory registry lookups; anything touching SQLite is async.
 */
export interface AgentWorldServices {
  /** Database identity for the token's player (null when the row is gone). */
  getPlayer(playerId: string): Promise<AgentPlayerInfo | null>;
  /** Live session state (null while the player is offline). */
  getLiveState(playerId: string): AgentLiveState | null;
  /** Tradable wallet snapshot (commodity -> kg). */
  getInventory(playerId: string): Promise<Record<string, number>>;
  /** Full authoritative vein registry snapshot. */
  listVeins(): AgentVeinInfo[];
  /**
   * Deplete up to `kg` from a vein and return the mass actually extracted
   * plus the post-depletion snapshot (null when the id is unknown). The
   * implementation owns the durable `vein_updated` fan-out.
   */
  extractVein(veinId: string, kg: number): {
    extracted: number;
    vein: AgentVeinInfo | null;
  };
  /** Active/expired claims overlapping (x, y). */
  claimsAt(x: number, y: number): Promise<AgentClaimInfo[]>;
  /**
   * Bank one extraction (resource ledger + commodity mirror + bounty) and
   * resolve with the player's committed credit balance.
   */
  creditExtraction(
    playerId: string,
    resource: string,
    kg: number,
    earnedCredits: number,
  ): Promise<number>;
  /**
   * Apply an authoritative reposition for a live session (bounds already
   * validated by the bridge). False when no live state exists.
   */
  movePlayer(playerId: string, x: number, y: number, z: number, mode: 'suit' | 'buggy'): boolean;
  /** Every colony owned by the player (oldest first). */
  getBasesForPlayer(playerId: string): Promise<AgentBaseInfo[]>;
  /** One colony by id (null when unknown). */
  getBase(baseId: string): Promise<AgentBaseInfo | null>;
  /**
   * Consume one module's build cost — hopper solids (slag first) + wallet
   * credits, all-or-nothing. False when short anywhere.
   */
  consumeBuildResources(
    baseId: string,
    playerId: string,
    solidsKg: number,
    credits: number,
  ): Promise<boolean>;
  /** Install one colony module row (durable `base_updated` included). */
  installModule(
    baseId: string,
    kind: string,
    x: number,
    y: number,
    z: number,
  ): Promise<AgentInstallResult>;
  /**
   * Commit one market order. World rejections (insufficient credits or
   * inventory, unknown commodity, ...) come back as `{ ok: false }` with a
   * stable `code` — the bridge never inspects thrown market errors.
   */
  executeTrade(
    playerId: string,
    commodity: string,
    amount: number,
    isBuy: boolean,
  ): Promise<
    { ok: true; fill: AgentTradeFill } | { ok: false; code: string; message: string }
  >;
  /** The player's open delegation orders (PENDING/RUNNING/PAUSED). */
  listOpenOrders(playerId: string): Promise<AgentOrderInfo[]>;
}

// ---------------------------------------------------------------------------
// Bridge options
// ---------------------------------------------------------------------------

/** Construction options for {@link FrontierAgentBridge}. */
export interface FrontierAgentBridgeOptions {
  /** HMAC secret for agent tokens (domain-separated from session tokens). */
  secret: string;
  /** Credit bounty per kg, keyed by resource id (drives `mine` payouts). */
  resourcePrices: Readonly<Record<string, number>>;
  /** Valid resource ids (validates `scan_veins` / `mine` arguments). */
  resourceTypes: readonly string[];
  /** Valid colony module kinds (validates `build_module`). */
  moduleKinds: readonly string[];
  /** Priced build costs per module kind. */
  moduleBuildCosts: Readonly<Record<string, { solidsKg: number; credits: number }>>;
  /** Cost fallback for kinds missing from `moduleBuildCosts`. */
  defaultModuleBuildCost?: { solidsKg: number; credits: number };
  /** Clock source (default `Date.now`). Tests inject a controlled clock. */
  clock?: { nowMs(): number };
  /** Agent-token lifetime in ms (default {@link AGENT_TOKEN_TTL_MS}). */
  tokenTtlMs?: number;
  /** Rate-bucket burst size (default {@link AGENT_RATE_BURST}). */
  rateBurst?: number;
  /** Rate-bucket refill per second (default {@link AGENT_RATE_REFILL_PER_SECOND}). */
  rateRefillPerSecond?: number;
  /** `move_to` horizontal step cap in metres (default {@link AGENT_MOVE_MAX_STEP_M}). */
  moveMaxStepM?: number;
  /** `mine` amount cap in kg (default {@link AGENT_MINE_MAX_KG}). */
  mineMaxKg?: number;
  /** `trade` amount cap in kg (default {@link AGENT_TRADE_MAX_KG}). */
  tradeMaxKg?: number;
}

// ---------------------------------------------------------------------------
// Internal failure carriers
// ---------------------------------------------------------------------------

/** Argument-shape rejection → JSON-RPC INVALID_PARAMS. */
class AgentParamFailure extends Error {
  readonly field: string | null;
  constructor(message: string, field: string | null = null) {
    super(message);
    this.name = 'AgentParamFailure';
    this.field = field;
  }
}

/**
 * World-state rejection (claim_denied, vein_depleted, insufficient_resources,
 * player_offline, ...) → JSON-RPC error with a stable `data.code`.
 */
class AgentToolFailure extends Error {
  readonly reason: string;
  readonly rpcCode: number;
  readonly data: unknown;
  constructor(reason: string, message: string, rpcCode: number = AGENT_RPC.TOOL_REJECTED, data?: unknown) {
    super(message);
    this.name = 'AgentToolFailure';
    this.reason = reason;
    this.rpcCode = rpcCode;
    this.data = data ?? { code: reason };
  }
}

// ---------------------------------------------------------------------------
// Small validation helpers (pure, exported for probes)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function optionalFinite(
  record: Record<string, unknown>,
  field: string,
): number | undefined {
  const raw = record[field];
  if (raw === undefined) return undefined;
  const n = finiteNumber(raw);
  if (n === undefined) {
    throw new AgentParamFailure(`${field} must be a finite number`, field);
  }
  return n;
}

function requiredFinite(record: Record<string, unknown>, field: string): number {
  const n = optionalFinite(record, field);
  if (n === undefined) {
    throw new AgentParamFailure(`${field} is required and must be a finite number`, field);
  }
  return n;
}

function requireOneOf(
  record: Record<string, unknown>,
  field: string,
  allowed: readonly string[],
): string {
  const raw = record[field];
  if (typeof raw !== 'string' || !allowed.includes(raw)) {
    throw new AgentParamFailure(
      `${field} must be one of: ${allowed.join(', ')} (got ${String(raw)})`,
      field,
    );
  }
  return raw;
}

function requireBoolean(record: Record<string, unknown>, field: string): boolean {
  const raw = record[field];
  if (typeof raw !== 'boolean') {
    throw new AgentParamFailure(`${field} must be a boolean`, field);
  }
  return raw;
}

function optionalBoolean(record: Record<string, unknown>, field: string): boolean | undefined {
  const raw = record[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') {
    throw new AgentParamFailure(`${field} must be a boolean`, field);
  }
  return raw;
}

function optionalIntInRange(
  record: Record<string, unknown>,
  field: string,
  lo: number,
  hi: number,
  fallback: number,
): number {
  const raw = record[field];
  if (raw === undefined) return fallback;
  const n = finiteNumber(raw);
  if (n === undefined || !Number.isInteger(n) || n < lo || n > hi) {
    throw new AgentParamFailure(`${field} must be an integer ${lo}-${hi}`, field);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Agent tokens (HMAC-SHA256, domain-separated from WS session tokens)
// ---------------------------------------------------------------------------

/** Signing-domain prefix — session tokens never carry it, so they cannot
 *  be replayed against this verifier even with a shared secret. */
const AGENT_TOKEN_DOMAIN = 'agent-v1';

interface AgentTokenPayload {
  pid: string;
  kind: 'agent';
  exp: number;
}

/**
 * Mints one player-scoped agent token: `base64url(payload).base64url(sig)`
 * with the HMAC computed over `agent-v1:<payload>`.
 */
export function createAgentToken(
  secret: string,
  playerId: string,
  ttlMs: number = AGENT_TOKEN_TTL_MS,
  nowMs: number = Date.now(),
): string {
  const payloadObj: AgentTokenPayload = {
    pid: playerId,
    kind: 'agent',
    exp: nowMs + ttlMs,
  };
  const payload = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret)
    .update(`${AGENT_TOKEN_DOMAIN}:${payload}`)
    .digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Verifies signature (constant-time), domain and expiry. Returns the bound
 * player id, or `null` for any malformed/forged/expired/session-shaped
 * token — never throws.
 */
export function verifyAgentToken(
  secret: string,
  token: string,
  nowMs: number = Date.now(),
): string | null {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const provided = Buffer.from(token.slice(dot + 1), 'utf8');
  const expected = Buffer.from(
    createHmac('sha256', secret)
      .update(`${AGENT_TOKEN_DOMAIN}:${payload}`)
      .digest('base64url'),
    'utf8',
  );
  if (provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(decoded)) return null;
  if (decoded['kind'] !== 'agent') return null;
  if (typeof decoded['pid'] !== 'string' || decoded['pid'].length === 0) return null;
  const exp = decoded['exp'];
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp < nowMs) return null;
  return decoded['pid'];
}

// ---------------------------------------------------------------------------
// HTTP adapter helpers (pure — LunarServer wires them into Fastify)
// ---------------------------------------------------------------------------

/** Pulls a bearer credential out of raw HTTP headers (case-insensitive). */
export function extractBearerToken(
  headers: Record<string, string | string[] | undefined>,
): string | null {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') continue;
    const raw = Array.isArray(value) ? value[0] : value;
    if (typeof raw !== 'string') continue;
    const match = /^bearer\s+(.+)$/i.exec(raw.trim());
    const token = match?.[1]?.trim();
    if (token !== undefined && token.length > 0) return token;
  }
  return null;
}

/**
 * Maps one outbound JSON-RPC envelope to its HTTP status: 401 for
 * UNAUTHORIZED, 429 for RATE_LIMITED, 400 for INVALID_REQUEST, 200 for
 * everything else (JSON-RPC semantics keep world rejections in-band).
 */
export function httpStatusForRpc(outbound: AgentJsonRpcOutbound): number {
  if ('result' in outbound) return 200;
  switch (outbound.error.code) {
    case AGENT_RPC.UNAUTHORIZED:
      return 401;
    case AGENT_RPC.RATE_LIMITED:
      return 429;
    case AGENT_RPC.INVALID_REQUEST:
    case AGENT_RPC.PARSE_ERROR:
      return 400;
    default:
      return 200;
  }
}

// ---------------------------------------------------------------------------
// Rate limiting (per-player token bucket)
// ---------------------------------------------------------------------------

interface RateBucket {
  tokens: number;
  lastRefillMs: number;
}

// ---------------------------------------------------------------------------
// The bridge
// ---------------------------------------------------------------------------

/**
 * Scoped, rate-limited JSON-RPC/MCP agent bridge. Stateless apart from the
 * rate buckets and the injected clock — safe to construct before the server
 * starts and to drive headlessly with fake services.
 */
export class FrontierAgentBridge {
  private readonly services: AgentWorldServices;
  private readonly options: FrontierAgentBridgeOptions;
  private readonly clock: { nowMs(): number };
  private readonly tokenTtlMs: number;
  private readonly rateBurst: number;
  private readonly rateRefillPerSecond: number;
  private readonly moveMaxStepM: number;
  private readonly mineMaxKg: number;
  private readonly tradeMaxKg: number;
  private readonly buckets = new Map<string, RateBucket>();

  constructor(services: AgentWorldServices, options: FrontierAgentBridgeOptions) {
    this.services = services;
    this.options = options;
    this.clock = options.clock ?? { nowMs: () => Date.now() };
    this.tokenTtlMs =
      options.tokenTtlMs !== undefined && options.tokenTtlMs > 0
        ? options.tokenTtlMs
        : AGENT_TOKEN_TTL_MS;
    this.rateBurst =
      options.rateBurst !== undefined && options.rateBurst > 0
        ? options.rateBurst
        : AGENT_RATE_BURST;
    this.rateRefillPerSecond =
      options.rateRefillPerSecond !== undefined && options.rateRefillPerSecond > 0
        ? options.rateRefillPerSecond
        : AGENT_RATE_REFILL_PER_SECOND;
    this.moveMaxStepM =
      options.moveMaxStepM !== undefined && options.moveMaxStepM > 0
        ? options.moveMaxStepM
        : AGENT_MOVE_MAX_STEP_M;
    this.mineMaxKg =
      options.mineMaxKg !== undefined && options.mineMaxKg > 0
        ? options.mineMaxKg
        : AGENT_MINE_MAX_KG;
    this.tradeMaxKg =
      options.tradeMaxKg !== undefined && options.tradeMaxKg > 0
        ? options.tradeMaxKg
        : AGENT_TRADE_MAX_KG;
  }

  // -- token helpers ----------------------------------------------------------

  /** Mints a player-scoped agent token (see {@link createAgentToken}). */
  createToken(playerId: string, ttlMs?: number): string {
    return createAgentToken(
      this.options.secret,
      playerId,
      ttlMs ?? this.tokenTtlMs,
      this.clock.nowMs(),
    );
  }

  /** Verifies an agent token; returns the bound player id or null. */
  verifyToken(token: string): string | null {
    return verifyAgentToken(this.options.secret, token, this.clock.nowMs());
  }

  /** Token expiry timestamp (ms) a freshly created token would carry. */
  tokenExpiryMs(ttlMs?: number): number {
    return this.clock.nowMs() + (ttlMs ?? this.tokenTtlMs);
  }

  // -- manifest ---------------------------------------------------------------

  /** The `tools/list` manifest: all six tools with JSON Schema arguments. */
  toolManifest(): AgentToolDescriptor[] {
    const resources = [...this.options.resourceTypes];
    const kinds = [...this.options.moduleKinds];
    return [
      {
        name: 'scan_veins',
        description:
          'List authoritative resource veins around a position, sorted by distance. ' +
          'Filters by resource and search radius; exhausted veins are omitted unless ' +
          'include_exhausted is set. Read-only.',
        inputSchema: {
          type: 'object',
          properties: {
            resource: { type: 'string', enum: resources },
            radius_m: { type: 'number', minimum: 1, maximum: AGENT_SCAN_MAX_RADIUS_M },
            limit: { type: 'integer', minimum: 1, maximum: AGENT_SCAN_MAX_LIMIT },
            from: {
              type: 'object',
              properties: { x: { type: 'number' }, y: { type: 'number' } },
              required: ['x', 'y'],
            },
            include_exhausted: { type: 'boolean' },
          },
          required: [],
        },
      },
      {
        name: 'move_to',
        description:
          'Reposition the player avatar to an absolute lunar coordinate. Refused ' +
          'beyond the anti-teleport step cap or outside world bounds; buggies ' +
          'require z >= 0.',
        inputSchema: {
          type: 'object',
          properties: {
            x: { type: 'number' },
            y: { type: 'number' },
            z: { type: 'number' },
            mode: { type: 'string', enum: ['suit', 'buggy'] },
          },
          required: ['x', 'y'],
        },
      },
      {
        name: 'mine',
        description:
          'Extract resources through the authoritative claim/vein ledger. Unclaimed ' +
          'ground yields only regolith; hostile claims are refused; a named vein ' +
          'caps the yield at its remaining pool.',
        inputSchema: {
          type: 'object',
          properties: {
            resource: { type: 'string', enum: resources },
            amount: { type: 'number', minimum: 1, maximum: this.mineMaxKg },
            vein_id: { type: 'string' },
          },
          required: ['resource'],
        },
      },
      {
        name: 'build_module',
        description:
          'Install one colony module on one of the player\'s bases. Consumes the ' +
          'priced build cost (hopper solids first, then credits) all-or-nothing and ' +
          'fans out a durable base_updated frame.',
        inputSchema: {
          type: 'object',
          properties: {
            module_kind: { type: 'string', enum: kinds },
            base_id: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number' },
            z: { type: 'number' },
          },
          required: ['module_kind'],
        },
      },
      {
        name: 'trade',
        description:
          'Buy or sell one commodity through the authoritative market book. ' +
          'is_buy must be an explicit boolean; amount is capped per order.',
        inputSchema: {
          type: 'object',
          properties: {
            commodity: { type: 'string' },
            amount: { type: 'number', exclusiveMinimum: 0, maximum: this.tradeMaxKg },
            is_buy: { type: 'boolean' },
          },
          required: ['commodity', 'amount', 'is_buy'],
        },
      },
      {
        name: 'get_status',
        description:
          'Read the player\'s wallet, inventory, colonies, open delegation orders ' +
          'and remaining rate budget. Works while the player is offline.',
        inputSchema: { type: 'object', properties: {}, required: [] },
      },
    ];
  }

  // -- dispatch core ----------------------------------------------------------

  /**
   * Handles one JSON-RPC 2.0 frame (or a batch) and resolves with the
   * success/error envelope(s). `bearer` is the credential from the
   * `Authorization` header (may be null); frames may additionally carry
   * `params.token` / `params.access_token` / `params.agent_token`.
   */
  async handleRpc(
    raw: unknown,
    bearer?: string | null,
  ): Promise<AgentJsonRpcOutbound | AgentJsonRpcOutbound[]> {
    if (Array.isArray(raw)) {
      if (raw.length === 0) {
        return errorEnvelope(null, AGENT_RPC.INVALID_REQUEST, 'empty batch');
      }
      const out: AgentJsonRpcOutbound[] = [];
      for (const item of raw) {
        out.push(await this.handleOne(item, bearer));
      }
      return out;
    }
    return this.handleOne(raw, bearer);
  }

  private async handleOne(
    raw: unknown,
    bearer: string | null | undefined,
  ): Promise<AgentJsonRpcOutbound> {
    if (!isRecord(raw) || raw['jsonrpc'] !== '2.0') {
      return errorEnvelope(null, AGENT_RPC.INVALID_REQUEST, 'expected a JSON-RPC 2.0 request object');
    }
    const id = normalizeId(raw['id']);
    const method = raw['method'];
    if (typeof method !== 'string' || method.length === 0) {
      return errorEnvelope(id, AGENT_RPC.INVALID_REQUEST, 'method must be a non-empty string');
    }
    if (raw['id'] === undefined) {
      // Strict surface: every frame must be a request (an id is required),
      // so notifications cannot silently vanish from probes and clients.
      return errorEnvelope(null, AGENT_RPC.INVALID_REQUEST, 'request id is required');
    }

    const params = isRecord(raw['params']) ? raw['params'] : {};

    // -- unauthenticated MCP metadata -------------------------------------
    if (method === 'initialize') {
      return successEnvelope(id, {
        protocolVersion: AGENT_MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: {
          name: AGENT_MCP_SERVER_NAME,
          version: AGENT_MCP_SERVER_VERSION,
        },
      });
    }
    if (method === 'tools/list') {
      return successEnvelope(id, { tools: this.toolManifest() });
    }
    if (method === 'ping') {
      return successEnvelope(id, {});
    }

    // -- authenticated tool surface ----------------------------------------
    const isToolsCall = method === 'tools/call';
    const directTool = (AGENT_TOOL_NAMES as readonly string[]).includes(method)
      ? (method as AgentToolName)
      : null;
    if (!isToolsCall && directTool === null) {
      return errorEnvelope(id, AGENT_RPC.METHOD_NOT_FOUND, `unknown method '${method}'`);
    }

    let toolName: AgentToolName;
    let args: Record<string, unknown>;
    if (isToolsCall) {
      const name = params['name'];
      if (typeof name !== 'string' || !(AGENT_TOOL_NAMES as readonly string[]).includes(name)) {
        return errorEnvelope(
          id,
          AGENT_RPC.METHOD_NOT_FOUND,
          `unknown tool '${String(name)}'`,
        );
      }
      toolName = name as AgentToolName;
      const rawArgs = params['arguments'];
      if (rawArgs !== undefined && !isRecord(rawArgs)) {
        return errorEnvelope(id, AGENT_RPC.INVALID_PARAMS, 'arguments must be an object');
      }
      args = isRecord(rawArgs) ? rawArgs : {};
    } else {
      toolName = directTool as AgentToolName;
      args = params;
    }

    // Auth: header bearer wins; frame-carried tokens are the headless seam.
    const frameToken =
      typeof params['token'] === 'string'
        ? (params['token'] as string)
        : typeof params['access_token'] === 'string'
          ? (params['access_token'] as string)
          : typeof params['agent_token'] === 'string'
            ? (params['agent_token'] as string)
            : null;
    const presented = bearer ?? frameToken;
    if (presented === null) {
      return errorEnvelope(id, AGENT_RPC.UNAUTHORIZED, 'missing agent token', {
        hint: 'present Authorization: Bearer <agent_token> or params.token',
      });
    }
    const playerId = this.verifyToken(presented);
    if (playerId === null) {
      return errorEnvelope(id, AGENT_RPC.UNAUTHORIZED, 'invalid or expired agent token');
    }

    // Rate budget: one token per world-touching call, per player.
    const budget = this.tryConsume(playerId);
    if (!budget.ok) {
      return errorEnvelope(id, AGENT_RPC.RATE_LIMITED, 'agent rate limit exhausted', {
        retry_after_ms: budget.retryAfterMs,
      });
    }

    try {
      const result = await this.invokeTool(playerId, toolName, args);
      if (isToolsCall) {
        // MCP content envelope: world data rides as JSON text.
        return successEnvelope(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      }
      return successEnvelope(id, result);
    } catch (err) {
      return this.toErrorEnvelope(id, isToolsCall, err);
    }
  }

  /**
   * Renders an internal failure as an envelope. Under `tools/call` a world
   * rejection becomes an MCP `isError: true` result (protocol fidelity);
   * everywhere else it stays a JSON-RPC error.
   */
  private toErrorEnvelope(
    id: string | number | null,
    isToolsCall: boolean,
    err: unknown,
  ): AgentJsonRpcOutbound {
    if (err instanceof AgentToolFailure && isToolsCall) {
      return successEnvelope(id, {
        content: [{ type: 'text', text: `${err.reason}: ${err.message}` }],
        isError: true,
      });
    }
    if (err instanceof AgentParamFailure) {
      return errorEnvelope(id, AGENT_RPC.INVALID_PARAMS, err.message, {
        ...(err.field !== null ? { field: err.field } : {}),
      });
    }
    if (err instanceof AgentToolFailure) {
      return errorEnvelope(id, err.rpcCode, err.message, err.data);
    }
    return errorEnvelope(
      id,
      AGENT_RPC.INTERNAL_ERROR,
      `agent bridge internal error: ${(err as Error)?.message ?? String(err)}`,
    );
  }

  // -- rate limiting ----------------------------------------------------------

  private tryConsume(playerId: string): { ok: true } | { ok: false; retryAfterMs: number } {
    const now = this.clock.nowMs();
    let bucket = this.buckets.get(playerId);
    if (bucket === undefined) {
      bucket = { tokens: this.rateBurst, lastRefillMs: now };
      this.buckets.set(playerId, bucket);
    }
    this.refillBucket(bucket, now);
    if (bucket.tokens < 1) {
      const retryAfterMs = Math.max(
        1,
        Math.ceil(((1 - bucket.tokens) / this.rateRefillPerSecond) * 1000),
      );
      return { ok: false, retryAfterMs };
    }
    bucket.tokens -= 1;
    return { ok: true };
  }

  private refillBucket(bucket: RateBucket, nowMs: number): void {
    const elapsedS = Math.max(0, nowMs - bucket.lastRefillMs) / 1000;
    if (elapsedS <= 0) return;
    bucket.tokens = Math.min(this.rateBurst, bucket.tokens + elapsedS * this.rateRefillPerSecond);
    bucket.lastRefillMs = nowMs;
  }

  /** Current rate budget for one player (diagnostics / `get_status`). */
  rateLimitState(playerId: string): {
    tokensRemaining: number;
    burst: number;
    refillPerSecond: number;
  } {
    const now = this.clock.nowMs();
    const bucket = this.buckets.get(playerId);
    if (bucket === undefined) {
      return { tokensRemaining: this.rateBurst, burst: this.rateBurst, refillPerSecond: this.rateRefillPerSecond };
    }
    this.refillBucket(bucket, now);
    return {
      tokensRemaining: Math.floor(bucket.tokens),
      burst: this.rateBurst,
      refillPerSecond: this.rateRefillPerSecond,
    };
  }

  /** Drops rate buckets (all, or one player) — test/ops seam. */
  resetRateLimits(playerId?: string): void {
    if (playerId === undefined) this.buckets.clear();
    else this.buckets.delete(playerId);
  }

  // -- tool dispatch -----------------------------------------------------------

  private async invokeTool(
    playerId: string,
    tool: AgentToolName,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    switch (tool) {
      case 'scan_veins':
        return this.toolScanVeins(playerId, args);
      case 'move_to':
        return this.toolMoveTo(playerId, args);
      case 'mine':
        return this.toolMine(playerId, args);
      case 'build_module':
        return this.toolBuildModule(playerId, args);
      case 'trade':
        return this.toolTrade(playerId, args);
      case 'get_status':
        return this.toolGetStatus(playerId);
      default: {
        // Exhaustiveness guard: AGENT_TOOL_NAMES is the single source.
        const exhaustive: never = tool;
        throw new AgentToolFailure('unknown_tool', `unknown tool ${String(exhaustive)}`);
      }
    }
  }

  // -- scan_veins ----------------------------------------------------------------

  private async toolScanVeins(
    playerId: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const resourceRaw = args['resource'];
    let resource: string | null = null;
    if (resourceRaw !== undefined) {
      if (typeof resourceRaw !== 'string' || !this.options.resourceTypes.includes(resourceRaw)) {
        throw new AgentParamFailure(
          `resource must be one of: ${this.options.resourceTypes.join(', ')}`,
          'resource',
        );
      }
      resource = resourceRaw;
    }
    const radiusRaw = optionalFinite(args, 'radius_m');
    const radiusM =
      radiusRaw ?? AGENT_SCAN_DEFAULT_RADIUS_M;
    if (radiusM < 1 || radiusM > AGENT_SCAN_MAX_RADIUS_M) {
      throw new AgentParamFailure(
        `radius_m must be 1-${AGENT_SCAN_MAX_RADIUS_M}`,
        'radius_m',
      );
    }
    const limit = optionalIntInRange(args, 'limit', 1, AGENT_SCAN_MAX_LIMIT, AGENT_SCAN_DEFAULT_LIMIT);
    const includeExhausted = optionalBoolean(args, 'include_exhausted') ?? false;

    // Origin: explicit `from` wins; otherwise the live position.
    let originX: number;
    let originY: number;
    const from = args['from'];
    if (from !== undefined) {
      if (!isRecord(from)) {
        throw new AgentParamFailure('from must be an object { x, y }', 'from');
      }
      originX = requiredFinite(from, 'x');
      originY = requiredFinite(from, 'y');
    } else {
      const live = this.services.getLiveState(playerId);
      if (live === null) {
        throw new AgentToolFailure(
          'player_offline',
          'player has no live session; pass an explicit from { x, y }',
          AGENT_RPC.PLAYER_OFFLINE,
        );
      }
      originX = live.x;
      originY = live.y;
    }

    const rows: Array<AgentVeinInfo & { distance_m: number }> = [];
    for (const vein of this.services.listVeins()) {
      if (resource !== null && vein.resource !== resource) continue;
      if (!includeExhausted && vein.remaining <= 0) continue;
      const distance = Math.hypot(vein.x - originX, vein.y - originY);
      if (distance > radiusM) continue;
      rows.push({ ...vein, distance_m: Math.round(distance * 100) / 100 });
    }
    // Deterministic: nearest first, ties break on vein id.
    rows.sort((a, b) => a.distance_m - b.distance_m || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    return {
      origin: { x: originX, y: originY },
      radius_m: radiusM,
      count: Math.min(rows.length, limit),
      veins: rows.slice(0, limit),
    };
  }

  // -- move_to ---------------------------------------------------------------------

  private async toolMoveTo(playerId: string, args: Record<string, unknown>): Promise<unknown> {
    const x = requiredFinite(args, 'x');
    const y = requiredFinite(args, 'y');
    const live = this.services.getLiveState(playerId);
    if (live === null) {
      throw new AgentToolFailure(
        'player_offline',
        'player has no live session to reposition',
        AGENT_RPC.PLAYER_OFFLINE,
      );
    }
    const z = optionalFinite(args, 'z') ?? live.z;
    const modeRaw = args['mode'];
    let mode: 'suit' | 'buggy' = live.mode;
    if (modeRaw !== undefined) {
      if (modeRaw !== 'suit' && modeRaw !== 'buggy') {
        throw new AgentParamFailure("mode must be 'suit' or 'buggy'", 'mode');
      }
      mode = modeRaw;
    }

    for (const [axis, value] of [
      ['x', x],
      ['y', y],
      ['z', z],
    ] as const) {
      if (Math.abs(value) > AGENT_MAX_POSITION_M) {
        throw new AgentParamFailure(
          `position out of bounds (|${axis}| <= ${AGENT_MAX_POSITION_M})`,
          axis,
        );
      }
    }
    if (mode === 'buggy' && z < 0) {
      throw new AgentParamFailure(
        'a buggy cannot operate below the surface (z >= 0)',
        'z',
      );
    }

    const stepM = Math.hypot(x - live.x, y - live.y);
    if (stepM > this.moveMaxStepM) {
      throw new AgentToolFailure(
        'target_too_far',
        `move_to exceeds the ${this.moveMaxStepM} m per-call step cap (requested ${Math.round(stepM * 100) / 100} m)`,
        AGENT_RPC.TOOL_REJECTED,
        { code: 'target_too_far', max_step_m: this.moveMaxStepM, distance_m: stepM },
      );
    }

    const applied = this.services.movePlayer(playerId, x, y, z, mode);
    if (!applied) {
      throw new AgentToolFailure(
        'player_offline',
        'player session vanished mid-call',
        AGENT_RPC.PLAYER_OFFLINE,
      );
    }
    return {
      from: { x: live.x, y: live.y, z: live.z },
      to: { x, y, z },
      distance_m: Math.round(stepM * 100) / 100,
      mode,
    };
  }

  // -- mine ----------------------------------------------------------------------------

  private async toolMine(playerId: string, args: Record<string, unknown>): Promise<unknown> {
    const resource = requireOneOf(args, 'resource', this.options.resourceTypes);
    const amountRaw = optionalFinite(args, 'amount');
    const amount = amountRaw ?? AGENT_MINE_DEFAULT_KG;
    if (!(amount >= 1) || amount > this.mineMaxKg) {
      throw new AgentParamFailure(
        `amount must be 1-${this.mineMaxKg} kg`,
        'amount',
      );
    }
    const veinIdRaw = args['vein_id'];
    let veinId: string | null = null;
    if (veinIdRaw !== undefined) {
      if (typeof veinIdRaw !== 'string' || veinIdRaw.length === 0) {
        throw new AgentParamFailure('vein_id must be a non-empty string', 'vein_id');
      }
      veinId = veinIdRaw;
    }

    const live = this.services.getLiveState(playerId);
    if (live === null) {
      throw new AgentToolFailure(
        'player_offline',
        'mining requires the player\'s live position for claim validation',
        AGENT_RPC.PLAYER_OFFLINE,
      );
    }

    // Vein resolution mirrors the WS MINE contract exactly.
    let vein: AgentVeinInfo | null = null;
    if (veinId !== null) {
      const found = this.services.listVeins().find((v) => v.id === veinId) ?? null;
      if (found === null) {
        throw new AgentToolFailure('unknown_vein', `vein ${veinId} does not exist`);
      }
      if (found.resource !== resource) {
        throw new AgentToolFailure(
          'vein_mismatch',
          `vein ${found.id} yields ${found.resource}, not ${resource}`,
        );
      }
      if (found.remaining <= 0) {
        throw new AgentToolFailure('vein_depleted', `vein ${found.id} is exhausted`);
      }
      vein = found;
    }
    const yieldAmount = vein !== null ? Math.min(amount, vein.remaining) : amount;

    // Claim permission at the player's position (mirrors handleMine).
    const claims = await this.services.claimsAt(live.x, live.y);
    const active = claims.filter((c) => c.status === 'active');
    if (active.some((c) => c.playerId !== playerId)) {
      throw new AgentToolFailure(
        'claim_denied',
        'this ground belongs to another player claim',
      );
    }
    const mineOwn = active.some((c) => c.playerId === playerId);
    if (!mineOwn && resource !== 'regolith') {
      throw new AgentToolFailure(
        'claim_required',
        'unclaimed ground yields only regolith',
      );
    }

    const price = this.options.resourcePrices[resource];
    if (price === undefined) {
      throw new AgentToolFailure(
        'no_price_table',
        `bridge has no credit price for resource '${resource}'`,
        AGENT_RPC.INTERNAL_ERROR,
      );
    }
    const earned = Math.round(yieldAmount * price);

    // Bank first (ledger + mirror + bounty), then deplete the vein — the
    // same ordering the WS MINE handler uses, so a crash can never pay
    // credits without banking ore.
    const credits = await this.services.creditExtraction(playerId, resource, yieldAmount, earned);
    let updatedVein: AgentVeinInfo | null = null;
    if (vein !== null) {
      const result = this.services.extractVein(vein.id, yieldAmount);
      updatedVein = result.vein;
    }

    return {
      resource,
      amount: yieldAmount,
      earned,
      credits,
      vein: updatedVein,
    };
  }

  // -- build_module ---------------------------------------------------------------------

  private async toolBuildModule(
    playerId: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const kind = requireOneOf(args, 'module_kind', this.options.moduleKinds);

    // Resolve the target colony: explicit base_id (ownership-checked) or
    // the player's oldest base.
    let base: AgentBaseInfo | null;
    const baseIdRaw = args['base_id'];
    if (baseIdRaw !== undefined) {
      if (typeof baseIdRaw !== 'string' || baseIdRaw.length === 0) {
        throw new AgentParamFailure('base_id must be a non-empty string', 'base_id');
      }
      base = await this.services.getBase(baseIdRaw);
      if (base === null) {
        throw new AgentToolFailure('unknown_base', `base ${baseIdRaw} does not exist`);
      }
      if (base.ownerId !== playerId) {
        throw new AgentToolFailure(
          'base_not_owned',
          `base ${base.baseId} belongs to another player`,
          AGENT_RPC.FORBIDDEN,
          { code: 'base_not_owned', base_id: base.baseId },
        );
      }
    } else {
      const bases = await this.services.getBasesForPlayer(playerId);
      base = bases.length > 0 ? (bases[0] ?? null) : null;
      if (base === null) {
        throw new AgentToolFailure(
          'no_base',
          'player owns no colony; build one or pass base_id',
        );
      }
    }

    const x = optionalFinite(args, 'x') ?? base.x;
    const y = optionalFinite(args, 'y') ?? base.y;
    const z = optionalFinite(args, 'z') ?? base.z;
    for (const [axis, value] of [
      ['x', x],
      ['y', y],
      ['z', z],
    ] as const) {
      if (Math.abs(value) > AGENT_MAX_POSITION_M) {
        throw new AgentParamFailure(
          `position out of bounds (|${axis}| <= ${AGENT_MAX_POSITION_M})`,
          axis,
        );
      }
    }

    const cost =
      this.options.moduleBuildCosts[kind] ??
      this.options.defaultModuleBuildCost ??
      AGENT_DEFAULT_MODULE_BUILD_COST;

    const consumed = await this.services.consumeBuildResources(
      base.baseId,
      playerId,
      cost.solidsKg,
      cost.credits,
    );
    if (!consumed) {
      throw new AgentToolFailure(
        'insufficient_resources',
        `building ${kind} needs ${cost.solidsKg} kg hopper solids and ${cost.credits} credits`,
        AGENT_RPC.TOOL_REJECTED,
        { code: 'insufficient_resources', required: cost, base_id: base.baseId },
      );
    }

    const installed = await this.services.installModule(base.baseId, kind, x, y, z);
    if (!installed.ok) {
      throw new AgentToolFailure(
        'install_failed',
        `could not install ${kind}: ${installed.reason ?? 'unknown reason'}`,
        AGENT_RPC.TOOL_REJECTED,
        { code: 'install_failed', reason: installed.reason ?? null },
      );
    }

    return {
      module_id: installed.moduleId,
      kind,
      base_id: base.baseId,
      cost,
      position: { x, y, z },
    };
  }

  // -- trade ----------------------------------------------------------------------------

  private async toolTrade(playerId: string, args: Record<string, unknown>): Promise<unknown> {
    const commodityRaw = args['commodity'];
    if (typeof commodityRaw !== 'string' || commodityRaw.length === 0) {
      throw new AgentParamFailure('commodity must be a non-empty string', 'commodity');
    }
    // `is_buy` must be a real boolean — defaulting it would silently turn a
    // malformed frame into an unintended sale (same rule as the WS handler).
    const isBuy = requireBoolean(args, 'is_buy');
    const amount = requiredFinite(args, 'amount');
    if (!(amount > 0)) {
      throw new AgentParamFailure('amount must be a finite number greater than 0', 'amount');
    }
    if (amount > this.tradeMaxKg) {
      throw new AgentParamFailure(
        `order size ${amount} exceeds the per-order cap of ${this.tradeMaxKg} kg`,
        'amount',
      );
    }

    const outcome = await this.services.executeTrade(playerId, commodityRaw, amount, isBuy);
    if (!outcome.ok) {
      throw new AgentToolFailure(
        outcome.code,
        outcome.message,
        AGENT_RPC.TOOL_REJECTED,
        { code: outcome.code, commodity: commodityRaw, amount, is_buy: isBuy },
      );
    }
    const fill = outcome.fill;
    return {
      trade_id: fill.tradeId,
      commodity: fill.commodity,
      amount: fill.amount,
      is_buy: fill.isBuy,
      unit_price: fill.unitPrice,
      total_credits: fill.totalCredits,
      new_balance: fill.newBalance,
    };
  }

  // -- get_status --------------------------------------------------------------------------

  private async toolGetStatus(playerId: string): Promise<unknown> {
    const player = await this.services.getPlayer(playerId);
    if (player === null) {
      throw new AgentToolFailure('unknown_player', `no player row for token subject '${playerId}'`);
    }
    const live = this.services.getLiveState(playerId);
    const [inventory, bases, orders] = await Promise.all([
      this.services.getInventory(playerId),
      this.services.getBasesForPlayer(playerId),
      this.services.listOpenOrders(playerId),
    ]);
    const budget = this.rateLimitState(playerId);
    return {
      player_id: player.playerId,
      username: player.username,
      online: live !== null,
      position: live === null ? null : { x: live.x, y: live.y, z: live.z },
      mode: live?.mode ?? null,
      credits: player.credits,
      inventory,
      bases: bases.map((b) => ({
        base_id: b.baseId,
        name: b.name,
        position: { x: b.x, y: b.y, z: b.z },
      })),
      open_orders: orders,
      rate_limit: {
        tokens_remaining: budget.tokensRemaining,
        burst: budget.burst,
        refill_per_second: budget.refillPerSecond,
      },
      server_time_ms: this.clock.nowMs(),
    };
  }
}

// ---------------------------------------------------------------------------
// Envelope helpers
// ---------------------------------------------------------------------------

function normalizeId(id: unknown): string | number | null {
  if (typeof id === 'string' || typeof id === 'number') return id;
  return null;
}

function successEnvelope(
  id: string | number | null,
  result: unknown,
): AgentJsonRpcSuccess {
  return { jsonrpc: '2.0', id, result };
}

function errorEnvelope(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): AgentJsonRpcError {
  const envelope: AgentJsonRpcError = { jsonrpc: '2.0', id, error: { code, message } };
  if (data !== undefined) envelope.error.data = data;
  return envelope;
}

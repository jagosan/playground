/**
 * Lunar Frontier — authoritative multiplayer server.
 *
 * Fastify HTTP surface (/health, /api/world) plus a WebSocket layer on /ws,
 * attached to Fastify's underlying Node HTTP server through the raw `upgrade`
 * event. Inbound protocol (JSON frames `{ type, payload? }`):
 *
 *   JOIN  — register/login a player; replies `welcome` with the world
 *           snapshot (claims + infrastructure) and the player's own state
 *   MOVE  — update position / velocity / traversal mode ('suit' | 'buggy')
 *   MINE  — extract resources with claim-permission validation
 *   CLAIM — stake a surface or subterranean claim for credits
 *   SET_HERALDRY — validate, persist and replicate the player's avatar
 *           heraldry (Spec 46 Phase 3); peers re-skin via `heraldry_updated`
 *   PING_WAYPOINT — drop a squad 3D waypoint; fans out `waypoint_pinged`
 *           with an authoritative id + expiry (Spec 47 Phase 2)
 *   CHAT  — short squad text message; rate-limited and fanned out as
 *           `chat_message` (Spec 47 Phase 2)
 *   RESUME — re-attach a disconnected session with the HMAC session token
 *           issued in `welcome`, replaying durable world events the client
 *           missed (`vein_updated`, `claim_staked`, `rail_placed`,
 *           `waypoint_pinged`, `waypoint_expired`, `chat_message`) and
 *           preserving the player's authoritative position (Spec 47 Phase 2)
 *   DELEGATE — queue an avatar task-delegation order (Spec 48 Phase 3);
 *           the engine drives the avatar on the shared 20 Hz feed
 *   DELEGATE_CANCEL — cancel the player's open delegation order
 *   TAKE_MANUAL_CONTROL — pause delegation, resume manual control in place
 *   PING  — connectivity probe (answered with PONG)
 *
 * Spec 47 Phase 2 also makes the shared world authoritative: a seeded
 * registry of resource veins whose depletion/regeneration is server-owned
 * (two clients can never double-mine an exhausted node), broadcast as
 * `vein_updated` with monotonic `seq` stamps.
 *
 * Spec 47 Phase 3 adds observability and spatial interest management:
 * Prometheus `/metrics` (connected players, tick p50/p95/p99, WS bytes/s,
 * DB latency), a `/ready` readiness probe (DB + tick-loop health), and an
 * optional (`interestManagement` / `LUNAR_INTEREST_MANAGEMENT`) 500 m
 * grid-cell AOI filter that culls the 20 Hz delta fan-out to neighbours —
 * the Tier 2 expansion path from the spec.
 *
 * Spec 48 Phase 1 makes colonies persistent: every player base and its
 * installed modules live in the authoritative SQLite registry
 * (`player_bases` / `base_modules`, alongside `delegated_orders` and
 * `activity_logs`). Joining clients receive the full colony snapshot in
 * `welcome.bases`, and mutations fan out as durable `base_updated` frames
 * so every connected client re-syncs the base in real time.
 *
 * Spec 48 Phase 2 keeps those colonies alive 24/7: an `OfflineBaseSimulator`
 * macro-pass runs at 1 Hz (separate from the 20 Hz movement tick) for every
 * registered base — lunar-sun-driven solar generation, battery SoC
 * integration, water/hydroponics/smelter production with bounded 60 s-step
 * restart catch-up — persisting state into `base_modules.state_json` and
 * logging "While You Were Away" events into `activity_logs`.
 *
 * Spec 48 Phase 3 adds avatar task delegation: an `AvatarDelegationEngine`
 * state machine executes `MINE_REGOLITH` / `BUILD_OUT_BASE` /
 * `HAUL_TO_TRADING_POST` / `MAINTAIN_BASE` orders (DELEGATE frame, persisted
 * in `delegated_orders`) by driving the owner's `PlayerSimState` along
 * deterministic waypoints at valid traversal speeds, so the existing 20 Hz
 * delta tick republishes the delegated avatar on the shared feed. A
 * `MOVE { manualOverride: true }` or `TAKE_MANUAL_CONTROL` frame pauses the
 * delegation cleanly (PAUSED) and hands control back without teleporting;
 * `welcome` carries the player's open `delegations` and an `offlineSummary`
 * built from `activity_logs`.
 *
 * Spec 49 Phase 1 adds the Frontier MCP / HTTP Agent Bridge
 * (`FrontierAgentBridge`): a scoped, rate-limited JSON-RPC 2.0/MCP tool
 * surface (`scan_veins`, `move_to`, `mine`, `build_module`, `trade`,
 * `get_status`) mounted at `POST /agent/mcp` (+ `GET /agent/tools`),
 * authenticated per player/agent token. The `welcome` frame now carries an
 * `agent_token` (HMAC, domain-separated from the WS session token, 24 h
 * TTL) that AX `Task` sandboxes present as a bearer credential; every tool
 * routes back through this server's authoritative claim/vein/economy
 * ledgers, so agents can neither cheat physics nor cross player scope.
 *
 * A 20 Hz tick broadcasts per-player *delta* state — only the fields that
 * changed since the previous tick — to every connected client. Players,
 * claims, and resource ledgers persist through DatabaseManager ('../database').
 *
 * Usage:
 *   const server = new LunarServer();
 *   await server.start();   // -> "http://0.0.0.0:3000"
 *   await server.stop();
 */

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import Fastify, { type FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { WebSocketServer } from 'ws';

import DatabaseManager, {
  TradeError,
  type ActivityLogRow,
  type BaseModuleKind,
  type BaseModuleRow,
  type ClaimRow,
  type PlayerBaseRow,
  type PlayerHeraldryRow,
  type PlayerRow,
  type RailTrackRow,
  type ResourceRow,
} from '../database';
import {
  MarketEngine,
  MAX_TRADE_AMOUNT,
} from '../economy/MarketEngine';
import {
  createDefaultHeraldry,
  validatePlayerHeraldry,
  type PlayerHeraldry,
} from '../cosmetics/HeraldryCatalog';
import {
  DEFAULT_INTEREST_RADIUS_M,
  InterestManager,
  METRICS_CONTENT_TYPE,
  ServerMetrics,
} from './InterestManager';
import {
  DEFAULT_BASE_SIM_INTERVAL_S,
  OfflineBaseSimulator,
  defaultStorageHopperState,
  validateStorageHopperShape,
  type SimActivityEvent,
  type StorageHopperState,
} from './OfflineBaseSimulator';
import {
  AvatarDelegationEngine,
  CARGO_LOAD_CAPS,
  DEFAULT_MODULE_BUILD_COST,
  DELEGATION_HOPPER_REGOLITH_CAPACITY_KG,
  DELEGATION_MAX_TARGET_KG,
  DELEGATION_MODULE_BUILD_COSTS,
  type DelegationBlueprint,
  type DelegationCargo,
  type DelegationEngineEvent,
  type DelegationInstallResult,
  type DelegationOrder,
  type DelegationOrderSnapshot,
  type DelegationWorldServices,
} from './AvatarDelegationEngine';
import {
  AGENT_BRIDGE_PATH,
  AGENT_MCP_PROTOCOL_VERSION,
  AGENT_MCP_SERVER_NAME,
  AGENT_MCP_SERVER_VERSION,
  AGENT_RPC,
  AGENT_TOOLS_PATH,
  FrontierAgentBridge,
  extractBearerToken,
  httpStatusForRpc,
  type AgentJsonRpcOutbound,
  type AgentWorldServices,
} from './FrontierAgentBridge';

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

export type TravelMode = 'suit' | 'buggy';
export type ClaimKind = 'surface' | 'subterranean';
/** One of the resource-ledger columns: regolith | water_ice | helium3 | rare_earths. */
export type ResourceType = keyof Omit<ResourceRow, 'player_id'>;

/** Authoritative live simulation state for one player. */
export interface PlayerSimState {
  playerId: string;
  username: string;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  mode: TravelMode;
  credits: number;
  /**
   * Spec 46 Phase 3: authoritative suit/buggy/flag heraldry. Replicated in
   * `welcome`, the `player_joined` fan-out, and the 20 Hz delta tick (the
   * object reference changes only when `SET_HERALDRY` lands, so unchanged
   * heraldry stays delta-suppressed).
   */
  heraldry: PlayerHeraldry;
}

/**
 * Spec 47 Phase 2: one authoritative resource vein. The server owns the
 * registry (seeded deterministically so every shard run yields the same
 * world, or injected verbatim by tests); `remaining` only ever changes on
 * the server and every mutation is fanned out as a durable `vein_updated`
 * frame, so two clients can never double-mine an exhausted node.
 */
export interface VeinState {
  /** Wire-stable id shaped `vein-<resource>-<n>` (NetworkClient parses it). */
  id: string;
  resource: ResourceType;
  x: number;
  y: number;
  z: number;
  capacity: number;
  remaining: number;
  /** Units restored per second while below capacity. */
  regenPerSecond: number;
}

/** Spec 47 Phase 2: a server-authoritative squad waypoint (`waypoint_pinged`). */
export interface ServerWaypoint {
  id: string;
  player_id: string;
  x: number;
  y: number;
  z: number;
  label: string;
  /** Server wall-clock ms. */
  created_at: number;
  /** Server wall-clock ms after which the waypoint is pruned. */
  expires_at: number;
}

/**
 * Spec 48 Phase 1: one persistent player base joined with its installed
 * modules — the unit the `welcome.bases` snapshot and `base_updated`
 * frames carry, so a client can render a whole colony in one frame.
 */
export interface PersistedBaseView {
  base: PlayerBaseRow;
  modules: BaseModuleRow[];
}

export interface LunarServerOptions {
  /** TCP port (default: PORT env var, else 3000). */
  port?: number;
  /** Bind address (default: HOST env var, else '0.0.0.0'). */
  host?: string;
  /** WebSocket endpoint path (default '/ws'). */
  wsPath?: string;
  /** SQLite path when no DatabaseManager is injected (default './lunarfrontier.db'). */
  dbPath?: string;
  /** Inject a prepared DatabaseManager (tests / shared pools). Takes over its lifecycle. */
  database?: DatabaseManager;
  /** Inject a prepared MarketEngine (tests / shared books). Initialized against the DB on start. */
  market?: MarketEngine;
  /** Seconds between periodic `market_sync` broadcasts (default MARKET_SYNC_INTERVAL_SECONDS; 0 disables). */
  marketSyncIntervalSeconds?: number;
  /** Enable Fastify's pino logger (default: false). */
  logger?: boolean;
  /**
   * Spec 47 Phase 2: secret for the HMAC-SHA256 session resume tokens.
   * Defaults to `LUNAR_SESSION_SECRET` env, else a random per-boot secret
   * (tokens then die with the process — acceptable for short-lived shards).
   */
  sessionSecret?: string;
  /** Spec 47 Phase 2: how long a disconnected session stays resumable (ms, default 120 000; 0 disables). */
  resumeGraceMs?: number;
  /** Spec 47 Phase 2: override the seeded vein registry (tests / authored worlds). */
  veins?: VeinState[];
  /** Spec 47 Phase 2: seed for the generated vein registry. */
  veinSeed?: number;
  /**
   * Spec 47 Phase 3 (Tier 2 feature flag): route the 20 Hz `tick` delta
   * fan-out through the 500 m grid-cell AOI filter so distant peers are
   * culled per viewer. Positions are *always* tracked on the interest grid
   * (cheap) so the flag can flip at the Tier-2 threshold without a restart.
   * Default: `LUNAR_INTEREST_MANAGEMENT` env (`1`/`true`), else `false`.
   */
  interestManagement?: boolean;
  /** Spec 47 Phase 3: AOI radius in metres (default 500). */
  interestRadiusM?: number;
  /**
   * Spec 48 Phase 2: seconds between 24/7 offline base macro-simulation
   * passes (default 1 Hz; 0 disables the timer — `baseSim.tick()` stays
   * manually drivable for tests).
   */
  baseSimIntervalSeconds?: number;
  /** Spec 48 Phase 2: cap on one bounded restart catch-up per base (s; default 7 days). */
  baseSimMaxCatchupSeconds?: number;
  /**
   * Spec 49 Phase 1: the Frontier MCP / HTTP Agent Bridge. `true` (or an
   * object without `enabled: false`) mounts the scoped JSON-RPC tool surface
   * at `POST /agent/mcp` + `GET /agent/tools`; the default is enabled unless
   * `LUNAR_AGENT_BRIDGE` is `0`/`false`/`off`. Pass tuning knobs (token TTL,
   * rate budget, step/mine/trade caps) through the object form.
   */
  agentBridge?: boolean | AgentBridgeTuning;
}

/** Spec 49 Phase 1: tunables for the agent bridge (all optional). */
export interface AgentBridgeTuning {
  /** Explicit disable (default: enabled). */
  enabled?: boolean;
  /** Agent-token lifetime in ms (default 24 h). */
  tokenTtlMs?: number;
  /** Per-player rate-bucket burst size. */
  rateBurst?: number;
  /** Per-player rate-bucket refill (tokens/s). */
  rateRefillPerSecond?: number;
  /** `move_to` horizontal step cap in metres (anti-teleport). */
  moveMaxStepM?: number;
  /** `mine` per-call amount cap in kg. */
  mineMaxKg?: number;
  /** `trade` per-order amount cap in kg. */
  tradeMaxKg?: number;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

export const DEFAULT_PORT = 3000;
export const DEFAULT_WS_PATH = '/ws';
export const TICK_RATE_HZ = 20;

export const STARTING_CREDITS = 1000;
/** Credit cost of staking a claim of each kind. */
export const CLAIM_COSTS: Record<ClaimKind, number> = {
  surface: 500,
  subterranean: 1250,
};
/** Credits paid per unit of resource extracted. */
export const RESOURCE_PRICES: Record<ResourceType, number> = {
  regolith: 1,
  water_ice: 4,
  helium3: 50,
  rare_earths: 25,
};

export const MAX_POSITION = 1_000_000;
export const SUIT_MAX_SPEED = 3;
export const BUGGY_MAX_SPEED = 12;
export const MAX_MINE_AMOUNT = 1000;
export const MIN_CLAIM_RADIUS = 1;
export const MAX_CLAIM_RADIUS = 500;

/** A player-laid rail segment must be at least this long (metres). */
export const MIN_RAIL_SEGMENT_M = 1;
/** …and no longer than this (metres). */
export const MAX_RAIL_SEGMENT_M = 100;
/** Narrow-gauge track the frontier standardises on for player-laid rail. */
export const PLAYER_RAIL_GAUGE_M = 0.75;
/** How often (seconds) a full `market_sync` goes out to every client. 0 = off. */
export const MARKET_SYNC_INTERVAL_SECONDS = 15;

const RESOURCE_TYPES: readonly ResourceType[] = [
  'regolith',
  'water_ice',
  'helium3',
  'rare_earths',
];

/** Every module kind a delegated BUILD_OUT_BASE blueprint may install. */
const BASE_MODULE_KINDS: readonly BaseModuleKind[] = [
  'solar_array',
  'battery_vault',
  'water_purifier',
  'hydroponic_vat',
  'core_shaft',
  'regolith_smelter',
  'garage_bay',
  'storage_hopper',
];

// -- Spec 47 Phase 2 tunables ---------------------------------------------------

/** In-situ capacity of one vein per resource (kg). */
export const VEIN_CAPACITY: Record<ResourceType, number> = {
  regolith: 5_000,
  water_ice: 2_000,
  helium3: 500,
  rare_earths: 1_000,
};
/** Units a vein restores per second while exhausted. */
export const VEIN_REGEN_PER_SECOND: Record<ResourceType, number> = {
  regolith: 8,
  water_ice: 4,
  helium3: 1,
  rare_earths: 2,
};
export const DEFAULT_VEIN_COUNT = 12;
export const DEFAULT_VEIN_SEED = 0x1c0ffe;
/** Seconds between vein regeneration passes (driven off the 20 Hz tick). */
export const VEIN_REGEN_INTERVAL_SECONDS = 5;

export const DEFAULT_WAYPOINT_TTL_S = 120;
export const MIN_WAYPOINT_TTL_S = 5;
export const MAX_WAYPOINT_TTL_S = 3_600;
export const MAX_WAYPOINT_LABEL = 64;

export const MAX_CHAT_LENGTH = 240;
/** Token-bucket chat limiter: burst size and refill (tokens/second). */
export const CHAT_BURST_TOKENS = 5;
export const CHAT_REFILL_TOKENS_PER_SECOND = 1;

/** How long a disconnected player stays resumable via RESUME (ms). */
export const DEFAULT_RESUME_GRACE_MS = 120_000;
/** Session resume token lifetime (ms). */
export const SESSION_TOKEN_TTL_MS = 30 * 60_000;
/** Bounded ring of durable frames kept for `RESUME { last_seq }` replay. */
export const REPLAY_LOG_LIMIT = 256;

// -- Spec 47 Phase 3 tunables ----------------------------------------------------

/** `/ready` fails if the tick loop has not completed a tick in this long (ms). */
export const READY_TICK_STALE_MS = 2_000;
/** Histogram upper bounds (ms) for tick duration — p95 gate sits at 25 ms. */
export const TICK_DURATION_BUCKETS_MS: readonly number[] = [1, 5, 5, 10, 25, 50, 100, 100, 250, 1000];
/** Histogram upper bounds (seconds) for DB query latency. */
export const DB_LATENCY_BUCKETS_S: readonly number[] = [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 1];

/** Metric names exported on `/metrics` (Spec 47 §3.3 observability). */
export const METRIC_NAMES = {
  playersConnected: 'lunar_players_connected',
  uptimeSeconds: 'lunar_uptime_seconds',
  ticksTotal: 'lunar_ticks_total',
  tickDurationMs: 'lunar_tick_duration_ms',
  wsBytesSent: 'lunar_ws_bytes_sent_total',
  wsBytesReceived: 'lunar_ws_bytes_received_total',
  dbQuerySeconds: 'lunar_db_query_duration_seconds',
  interestEnabled: 'lunar_interest_enabled',
  interestEntities: 'lunar_interest_entities',
  interestCells: 'lunar_interest_cells',
  interestQueries: 'lunar_interest_queries_total',
  interestPeersVisible: 'lunar_interest_peers_visible_total',
  interestPeersCulled: 'lunar_interest_peers_culled_total',
} as const;

/**
 * Byte size of a raw `ws` frame payload (Buffer, fragment array, or
 * ArrayBuffer). Defensive: never throws on unexpected shapes.
 */
function inboundByteLength(raw: WebSocket.RawData): number {
  if (Buffer.isBuffer(raw)) return raw.length;
  if (Array.isArray(raw)) return raw.reduce((total, part) => total + part.length, 0);
  if (raw instanceof ArrayBuffer) return raw.byteLength;
  return Buffer.byteLength(String(raw));
}

// ---------------------------------------------------------------------------
// Spec 47 Phase 2 — session tokens (HMAC-SHA256, stateless)
// ---------------------------------------------------------------------------

/**
 * Issues `{b64url(payload)}.{b64url(hmac)}` where the payload is
 * `{ pid, exp }`. Stateless by design: the shard keeps no token table, only
 * the shared secret, so tokens verify on any process that holds it.
 */
export function createSessionToken(secret: string, playerId: string, ttlMs = SESSION_TOKEN_TTL_MS): string {
  const payload = Buffer.from(
    JSON.stringify({ pid: playerId, exp: Date.now() + ttlMs }),
    'utf8',
  ).toString('base64url');
  const sig = createHmac('sha256', secret).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/**
 * Verifies signature (constant-time) and expiry. Returns the bound player id,
 * or `null` for any malformed/forged/expired token — never throws.
 */
export function verifySessionToken(secret: string, token: string): string | null {
  if (typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0 || dot === token.length - 1) return null;
  const payload = token.slice(0, dot);
  const provided = Buffer.from(token.slice(dot + 1), 'utf8');
  const expected = Buffer.from(
    createHmac('sha256', secret).update(payload).digest('base64url'),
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
  if (typeof decoded['pid'] !== 'string') return null;
  const exp = decoded['exp'];
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp < Date.now()) return null;
  return decoded['pid'];
}

// ---------------------------------------------------------------------------
// Spec 47 Phase 2 — deterministic vein registry
// ---------------------------------------------------------------------------

/** Classic mulberry32 PRNG — deterministic across platforms. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2d7d7f) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Generates a reproducible vein field on a golden-angle spiral. Ids follow
 * `vein-<resource>-<n>` so the client can derive the resource from the id.
 */
export function generateVeins(seed: number = DEFAULT_VEIN_SEED, count: number = DEFAULT_VEIN_COUNT): VeinState[] {
  const rnd = mulberry32(seed);
  const goldenAngle = 2.399963229728653;
  const veins: VeinState[] = [];
  for (let i = 0; i < count; i++) {
    const resource: ResourceType = RESOURCE_TYPES[i % RESOURCE_TYPES.length] ?? 'regolith';
    const angle = i * goldenAngle + rnd() * 0.4;
    const radius = 60 + i * 28 + rnd() * 20;
    const capacity = VEIN_CAPACITY[resource];
    veins.push({
      id: `vein-${resource}-${String(i).padStart(3, '0')}`,
      resource,
      x: Math.round(Math.cos(angle) * radius * 100) / 100,
      y: Math.round(Math.sin(angle) * radius * 100) / 100,
      z: 0,
      capacity,
      remaining: capacity,
      regenPerSecond: VEIN_REGEN_PER_SECOND[resource],
    });
  }
  return veins;
}

/** Strips control characters from a wire-supplied waypoint label. */
function sanitizeWaypointLabel(value: unknown): string {
  if (typeof value !== 'string') return 'Waypoint';
  const cleaned = value.replace(/[\u0000-\u001f]/g, '').trim();
  if (cleaned.length === 0) return 'Waypoint';
  return cleaned.slice(0, MAX_WAYPOINT_LABEL);
}

/**
 * Spec 48 §3.2: aggregate the "While You Were Away" briefing from the
 * player's most recent `activity_logs` rows — totals for the resources the
 * colony produced while the owner was away, plus a bounded recent-event
 * feed for the login modal (Phase 4 renders it).
 */
function buildOfflineSummary(rows: ActivityLogRow[]): {
  totals: { regolithMinedKg: number; modulesBuilt: number; creditsEarned: number };
  recent: Array<{ eventType: string; summary: string; ts: number }>;
} {
  let regolithMinedKg = 0;
  let modulesBuilt = 0;
  let creditsEarned = 0;
  for (const row of rows) {
    let delta: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.delta_json);
      if (isRecord(parsed)) delta = parsed;
    } catch {
      /* malformed delta → counted by event type only */
    }
    if (row.event_type === 'ORDER_COMPLETED') {
      const mined = delta['minedKg'];
      if (typeof mined === 'number' && Number.isFinite(mined)) regolithMinedKg += mined;
    } else if (row.event_type === 'MODULE_BUILT') {
      modulesBuilt += 1;
    } else if (row.event_type === 'HAUL_SOLD') {
      const credits = delta['credits'];
      if (typeof credits === 'number' && Number.isFinite(credits)) creditsEarned += credits;
    }
  }
  return {
    totals: {
      regolithMinedKg: Math.round(regolithMinedKg * 1000) / 1000,
      modulesBuilt,
      creditsEarned: Math.round(creditsEarned),
    },
    recent: rows.slice(0, 20).map((row) => ({
      eventType: row.event_type,
      summary: row.summary,
      ts: row.ts,
    })),
  };
}


// ---------------------------------------------------------------------------
// Wire-protocol helpers — client input is `unknown` until proven otherwise
// ---------------------------------------------------------------------------

/** Any JSON object frame the server puts on the wire. */
type Outbound = Record<string, unknown> & { type: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Finite number or `undefined` — never NaN/Infinity from the wire. */
function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(lo, value), hi);
}

function asTravelMode(value: unknown): TravelMode | undefined {
  return value === 'suit' || value === 'buggy' ? value : undefined;
}

function asClaimKind(value: unknown): ClaimKind | undefined {
  return value === 'surface' || value === 'subterranean' ? value : undefined;
}

function asResourceType(value: unknown): ResourceType | undefined {
  return RESOURCE_TYPES.includes(value as ResourceType)
    ? (value as ResourceType)
    : undefined;
}

/**
 * A wire-space `[x, y, z]` triple: a 3-element array of finite numbers, or
 * `undefined`. Rejects holes, strings, NaN, Infinity and wrong lengths — a
 * malformed rail endpoint must never reach the database.
 */
function asVec3(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length !== 3) return undefined;
  const out: number[] = [];
  for (const part of value) {
    if (typeof part !== 'number' || !Number.isFinite(part)) return undefined;
    if (Math.abs(part) > MAX_POSITION) return undefined;
    out.push(part);
  }
  return [out[0], out[1], out[2]];
}

/** Map a `TradeError.code` onto the wire-level error code clients switch on. */
/**
 * Spec 49 Phase 1: resolves the `agentBridge` option (boolean | tuning
 * object | absent) into a tuning object, or `null` when the bridge is
 * disabled. Absent option falls back to the `LUNAR_AGENT_BRIDGE` env flag
 * (`0`/`false`/`off` disables; anything else leaves it enabled).
 */
function normalizeAgentBridgeTuning(
  option: LunarServerOptions['agentBridge'],
): AgentBridgeTuning | null {
  if (option === false) return null;
  if (option === true) return {};
  if (option !== undefined && typeof option === 'object') {
    return option.enabled === false ? null : option;
  }
  const env = process.env.LUNAR_AGENT_BRIDGE?.trim().toLowerCase();
  if (env === '0' || env === 'false' || env === 'off') return null;
  return {};
}

function tradeErrorCode(err: unknown): string {
  if (err instanceof TradeError) {
    switch (err.code) {
      case 'insufficient_credits':
        return 'insufficient_credits';
      case 'insufficient_inventory':
        return 'insufficient_inventory';
      case 'bad_amount':
        return 'bad_amount';
      case 'unknown_commodity':
        return 'unknown_commodity';
      case 'unknown_player':
        return 'unknown_player';
      case 'reserve_changed':
        // The pool moved mid-fill and bounded retries were exhausted: the
        // client should refresh quotes and retry, not treat it as fatal.
        return 'market_busy';
      default:
        return 'trade_failed';
    }
  }
  return 'trade_failed';
}

// ---------------------------------------------------------------------------
// Heraldry persistence mapping (Spec 46 Phase 3)
// ---------------------------------------------------------------------------

/** Serialises the custom heraldry parts (callsign + hex overrides) to `custom_json`. */
function serializeHeraldryCustom(heraldry: PlayerHeraldry): string {
  const custom: Record<string, string> = { callsignTag: heraldry.callsignTag };
  if (heraldry.customPrimaryHex !== undefined) {
    custom['customPrimaryHex'] = heraldry.customPrimaryHex;
  }
  if (heraldry.customSecondaryHex !== undefined) {
    custom['customSecondaryHex'] = heraldry.customSecondaryHex;
  }
  if (heraldry.customVisorHex !== undefined) {
    custom['customVisorHex'] = heraldry.customVisorHex;
  }
  return JSON.stringify(custom);
}

/**
 * Hydrates a persisted `player_heraldry` row back into a valid
 * `PlayerHeraldry`. A corrupt or partial `custom_json` blob can never wedge a
 * JOIN: catalog validation sanitises whatever survives down to safe defaults.
 */
function hydrateHeraldryRow(row: PlayerHeraldryRow): PlayerHeraldry {
  const candidate: Record<string, unknown> = {
    paletteId: row.palette_id,
    logoId: row.logo_id,
  };
  if (typeof row.custom_json === 'string' && row.custom_json.length > 0) {
    try {
      const parsed: unknown = JSON.parse(row.custom_json);
      if (isRecord(parsed)) Object.assign(candidate, parsed);
    } catch {
      /* corrupt blob → sanitized fallback via validation below */
    }
  }
  return validatePlayerHeraldry(candidate).normalized;
}

// ---------------------------------------------------------------------------
// LunarServer
// ---------------------------------------------------------------------------

/** A disconnected session kept alive for token resume (Spec 47 Phase 2). */
interface ResumeTicket {
  playerId: string;
  /** Frozen authoritative state — restored verbatim on a successful RESUME. */
  state: PlayerSimState;
  /** `eventSeq` at disconnect; replay floor when the client sends no `last_seq`. */
  seqAtDisconnect: number;
  /** Wall-clock ms after which the ticket (and the session) expires. */
  expiresAt: number;
}

/** Token-bucket chat limiter state (Spec 47 Phase 2). */
interface ChatTokenBucket {
  tokens: number;
  lastRefillMs: number;
}

export class LunarServer {
  /** The Fastify application (routes registered at construction). */
  public readonly app: FastifyInstance;

  /** Live WebSocket clients keyed by player id. */
  public readonly clients = new Map<string, WebSocket>();

  /** Authoritative sim state keyed by player id. */
  public readonly states = new Map<string, PlayerSimState>();

  private readonly db: DatabaseManager;
  private readonly ownsDatabase: boolean;
  private readonly market: MarketEngine;
  private readonly marketSyncSeconds: number;
  private marketSyncTimer: ReturnType<typeof setInterval> | null = null;
  private readonly port: number;
  private readonly host: string;
  private readonly wsPath: string;

  /** Which player each socket is acting as (bound by JOIN). */
  private readonly playerBySocket = new Map<WebSocket, string>();
  /** Field values last broadcast per player, for delta computation. */
  private readonly lastSent = new Map<string, Record<string, unknown>>();

  // -- Spec 47 Phase 2 state ---------------------------------------------------

  /** Authoritative vein registry (id → live state). */
  private readonly veins = new Map<string, VeinState>();
  /** Live squad waypoints (id → record); pruned on expiry by the tick. */
  private readonly waypoints = new Map<string, ServerWaypoint>();
  /** Disconnected sessions still inside the resume grace window. */
  private readonly resumeTickets = new Map<string, ResumeTicket>();
  /** Per-player chat token buckets. */
  private readonly chatBuckets = new Map<string, ChatTokenBucket>();
  /** Monotonic counter stamped onto every durable broadcast frame. */
  private eventSeq = 0;
  /** Bounded ring of durable frames for `RESUME { last_seq }` replay. */
  private readonly replayLog: Array<{ seq: number; frame: Outbound }> = [];
  private tickCount = 0;
  private readonly sessionSecretString: string;
  private readonly resumeGraceMs: number;

  // -- Spec 47 Phase 3 state -----------------------------------------------------

  /** Whether AOI-filtered tick fan-out is active (Tier 2 feature flag). */
  private readonly interestEnabled: boolean;
  /**
   * 500 m grid AOI registry. Positions are tracked unconditionally (JOIN /
   * MOVE / RESUME / disconnect hooks) so the flag gates only the *routing*.
   */
  public readonly interest: InterestManager;
  /** Prometheus registry backing `/metrics`. */
  public readonly metrics = new ServerMetrics();
  /**
   * Spec 48 Phase 2: the 24/7 macro-simulator running every persistent base
   * (power / water / hydroponics / smelter) at 1 Hz with bounded restart
   * catch-up, independent of the 20 Hz movement tick.
   */
  public readonly baseSim: OfflineBaseSimulator;
  /**
   * Spec 48 Phase 3: the avatar task-delegation state machine. Drives
   * delegated `PlayerSimState` objects in place at valid traversal speeds so
   * the 20 Hz delta tick republishes autonomous avatars on the shared feed;
   * order transitions persist to `delegated_orders` and fan out as durable
   * `delegation_updated` frames.
   */
  public readonly delegation: AvatarDelegationEngine;
  /**
   * Spec 49 Phase 1: the Frontier MCP / HTTP Agent Bridge — a scoped,
   * rate-limited JSON-RPC 2.0 tool surface (`scan_veins`, `move_to`, `mine`,
   * `build_module`, `trade`, `get_status`) mounted at `POST /agent/mcp` +
   * `GET /agent/tools` and authenticated per player/agent token. `null` when
   * the bridge is disabled (`agentBridge: false` or `LUNAR_AGENT_BRIDGE=0`).
   */
  public readonly agentBridge: FrontierAgentBridge | null;
  /** Wall-clock ms of the most recent completed tick (0 before first tick). */
  private lastTickAt = 0;
  /** Wall-clock ms of the most recent delegation integration step. */
  private lastDelegationStepMs = 0;

  private wss: WebSocketServer | null = null;
  private upgradeHandler:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Serialises async message handling: the DatabaseManager runs every
   * transaction on one shared sqlite handle (BEGIN/COMMIT), so two
   * concurrently-handled frames would collide with
   * "cannot start a transaction within a transaction".
   */
  private inboundChain: Promise<void> = Promise.resolve();

  private startedAt = 0;
  private running = false;

  constructor(options: LunarServerOptions = {}) {
    const envPort = Number(process.env.PORT);
    this.port =
      options.port ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : DEFAULT_PORT);
    this.host = options.host ?? process.env.HOST ?? '0.0.0.0';
    this.wsPath = options.wsPath ?? DEFAULT_WS_PATH;
    // An injected manager is left in whatever state its owner expects; we
    // only open/close the database when we created it.
    this.ownsDatabase = options.database === undefined;
    this.db =
      options.database ??
      new DatabaseManager(options.dbPath ?? './lunarfrontier.db');

    // Same ownership rule for the market engine: an injected one is neither
    // initialized nor disposed by us beyond `initialize` (which is idempotent).
    this.market = options.market ?? new MarketEngine();
    this.marketSyncSeconds =
      options.marketSyncIntervalSeconds ?? MARKET_SYNC_INTERVAL_SECONDS;

    // Spec 47 Phase 2: shared-world + session-resume wiring.
    this.sessionSecretString =
      options.sessionSecret ?? process.env.LUNAR_SESSION_SECRET ?? randomBytes(32).toString('hex');
    this.resumeGraceMs = options.resumeGraceMs ?? DEFAULT_RESUME_GRACE_MS;
    for (const vein of options.veins ?? generateVeins(options.veinSeed ?? DEFAULT_VEIN_SEED)) {
      this.veins.set(vein.id, vein);
    }

    // Spec 47 Phase 3: interest management flag + AOI grid.
    const envInterest = process.env.LUNAR_INTEREST_MANAGEMENT?.trim().toLowerCase();
    this.interestEnabled =
      options.interestManagement ??
      (envInterest === '1' || envInterest === 'true' || envInterest === 'on');
    this.interest = new InterestManager(options.interestRadiusM ?? DEFAULT_INTEREST_RADIUS_M);

    // Spec 48 Phase 2: 24/7 offline base macro-simulator. Simulated state is
    // persisted straight into `base_modules.state_json`; noteworthy events
    // land in `activity_logs` and fan out as durable `base_updated` frames.
    this.baseSim = new OfflineBaseSimulator(this.db, {
      intervalSeconds: options.baseSimIntervalSeconds ?? DEFAULT_BASE_SIM_INTERVAL_S,
      maxCatchupSeconds: options.baseSimMaxCatchupSeconds,
      onBaseUpdated: (baseId) => {
        void this.broadcastBaseUpdated(baseId).catch(() => undefined);
      },
      onActivity: (event) => this.persistSimActivity(event),
    });

    // Spec 48 Phase 3: avatar task-delegation state machine. World effects
    // (vein depletion, hopper I/O, module installs, ledger credits) route
    // through the structural services below; transitions land in
    // `delegated_orders` + durable `delegation_updated` frames via
    // `handleDelegationEvent`.
    this.delegation = new AvatarDelegationEngine(this.buildDelegationServices(), {
      onEvent: (event) => this.handleDelegationEvent(event),
    });

    // Spec 49 Phase 1: Frontier MCP / HTTP Agent Bridge. Token signing
    // reuses the shard session secret but the bridge verifier is
    // domain-separated (`agent-v1:`), so WS session tokens can never be
    // replayed against the agent surface — and vice versa. Every tool
    // routes through the structural services below, i.e. the same
    // authoritative claim/vein/economy ledgers the WS handlers use.
    const agentTuning = normalizeAgentBridgeTuning(options.agentBridge);
    this.agentBridge =
      agentTuning === null
        ? null
        : new FrontierAgentBridge(this.buildAgentServices(), {
            secret: process.env.LUNAR_AGENT_SECRET ?? this.sessionSecretString,
            resourcePrices: RESOURCE_PRICES,
            resourceTypes: RESOURCE_TYPES,
            moduleKinds: BASE_MODULE_KINDS,
            moduleBuildCosts: DELEGATION_MODULE_BUILD_COSTS,
            defaultModuleBuildCost: DEFAULT_MODULE_BUILD_COST,
            ...(agentTuning.tokenTtlMs !== undefined
              ? { tokenTtlMs: agentTuning.tokenTtlMs }
              : {}),
            ...(agentTuning.rateBurst !== undefined
              ? { rateBurst: agentTuning.rateBurst }
              : {}),
            ...(agentTuning.rateRefillPerSecond !== undefined
              ? { rateRefillPerSecond: agentTuning.rateRefillPerSecond }
              : {}),
            ...(agentTuning.moveMaxStepM !== undefined
              ? { moveMaxStepM: agentTuning.moveMaxStepM }
              : {}),
            ...(agentTuning.mineMaxKg !== undefined
              ? { mineMaxKg: agentTuning.mineMaxKg }
              : {}),
            ...(agentTuning.tradeMaxKg !== undefined
              ? { tradeMaxKg: agentTuning.tradeMaxKg }
              : {}),
          });

    this.app = Fastify({ logger: options.logger ?? false });
    this.registerRoutes();
  }

  // -- lifecycle ---------------------------------------------------------------

  /**
   * Opens the database, boots HTTP + WebSocket servers, and starts the
   * 20 Hz delta tick. Resolves with the listening address.
   */
  async start(): Promise<string> {
    if (this.running) {
      throw new Error('LunarServer: already started');
    }
    this.running = true;

    try {
      if (this.ownsDatabase) await this.db.initialize();
      // Seed/refresh liquidity pools before any client can TRADE. Idempotent,
      // so an injected-but-uninitialized engine and a fresh one both work.
      await this.market.initialize(this.db);
      await this.app.ready();
      this.attachWebSocketServer();

      const address = await this.app.listen({ port: this.port, host: this.host });
      this.startedAt = Date.now();
      this.startTick();
      this.startMarketSync();
      // Spec 48 Phase 2: boot the 24/7 macro-simulator (its first pass runs
      // the bounded restart catch-up against `last_sim_ts` stamps).
      this.baseSim.start();
      // Spec 48 Phase 3: rehydrate persisted RUNNING delegation orders so
      // autonomous work survives a shard restart. Owners who are offline
      // stay avatar-unbound until their next JOIN binds them via `adoptAvatar`.
      await this.delegation.rehydrateActiveOrders();
      this.lastDelegationStepMs = 0;
      return address;
    } catch (err) {
      // Never leave a half-open server behind.
      this.running = false;
      await this.app.close().catch(() => undefined);
      if (this.ownsDatabase) await this.db.close().catch(() => undefined);
      throw err;
    }
  }

  /**
   * Stops the tick, disconnects clients, closes WS/HTTP/DB.
   * Idempotent — safe when never started or already stopped.
   */
  async stop(): Promise<void> {
    // Spec 48 Phase 2: halt the 1 Hz macro-sim and let any in-flight pass
    // finish persisting before the database closes underneath it.
    this.baseSim.stop();
    await this.baseSim.idle();
    // Spec 48 Phase 3: drop the delegation engine's live records. Persisted
    // order rows keep their last status; a restart rehydrates RUNNING ones.
    this.delegation.clearAll();
    this.lastDelegationStepMs = 0;
    if (this.tickTimer !== null) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.marketSyncTimer !== null) {
      clearInterval(this.marketSyncTimer);
      this.marketSyncTimer = null;
    }
    this.running = false;

    for (const ws of this.clients.values()) {
      try {
        ws.close(1001, 'server shutting down');
      } catch {
        /* socket may already be gone */
      }
    }
    this.clients.clear();
    this.playerBySocket.clear();
    this.states.clear();
    this.lastSent.clear();
    this.resumeTickets.clear();
    this.waypoints.clear();
    this.chatBuckets.clear();
    this.interest.clear();
    this.replayLog.length = 0;
    this.eventSeq = 0;

    const wss = this.wss;
    this.wss = null;
    if (wss !== null) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.upgradeHandler !== null) {
      this.app.server.removeListener('upgrade', this.upgradeHandler);
      this.upgradeHandler = null;
    }

    await this.app.close().catch(() => undefined);

    if (this.ownsDatabase) {
      await this.db.close().catch(() => undefined);
    }
    // A market engine we own is deliberately NOT disposed here: stop() then
    // start() on the same instance must keep working, and the engine's only
    // state is a DB reference plus a reserve mirror that `initialize()`
    // re-reads from disk anyway.
    this.startedAt = 0;
    this.lastTickAt = 0;
  }

  /** Seconds since start() (0 when stopped). */
  uptimeSeconds(): number {
    if (this.startedAt === 0) return 0;
    return Math.floor((Date.now() - this.startedAt) / 1000);
  }

  // -- HTTP routes -------------------------------------------------------------

  private registerRoutes(): void {
    this.app.get('/health', async () => ({
      status: 'ok',
      players: this.clients.size,
      uptime: this.uptimeSeconds(),
    }));

    // Spec 47 Phase 3: Kubernetes ReadinessProbe target. Verifies the DB is
    // reachable AND the 20 Hz tick loop is alive (running, timer attached,
    // last tick fresh) before traffic is routed to this pod.
    this.app.get('/ready', async (_request, reply) => {
      const reasons: string[] = [];
      if (!this.running) reasons.push('server_not_running');
      if (this.tickTimer === null) reasons.push('tick_loop_stopped');
      else if (this.lastTickAt !== 0 && Date.now() - this.lastTickAt > READY_TICK_STALE_MS) {
        reasons.push('tick_loop_stale');
      }
      try {
        await this.timedDb(() => this.db.listClaims());
      } catch {
        reasons.push('database_unreachable');
      }
      this.refreshMetricsGauges();
      if (reasons.length > 0) {
        return reply.code(503).send({ status: 'not_ready', reasons });
      }
      return {
        status: 'ready',
        players: this.clients.size,
        uptime: this.uptimeSeconds(),
        tick_ms: this.lastTickAt === 0 ? null : Date.now() - this.lastTickAt,
      };
    });

    // Spec 47 Phase 3: Prometheus text exposition (0.0.4). Gauges are
    // refreshed on every scrape; counters/histograms accumulate in-process.
    this.app.get('/metrics', async (_request, reply) => {
      this.refreshMetricsGauges();
      reply.header('content-type', METRICS_CONTENT_TYPE);
      return this.metrics.render();
    });

    this.app.get('/api/world', async () => {
      return this.timedDb(async () => {
        const [claims, infrastructure, rail_tracks] = await Promise.all([
          this.db.listClaims(),
          this.db.listInfrastructure(),
          this.db.listRailTracks('active'),
        ]);
        return { claims, infrastructure, rail_tracks };
      });
    });

    /** Read-only market terminal feed (prices, reserves, base references). */
    this.app.get('/api/market', async () =>
      this.timedDb(async () => this.market.getMarketSnapshot()),
    );

    // Spec 49 Phase 1: mount the Frontier MCP / HTTP Agent Bridge surface.
    if (this.agentBridge !== null) this.registerAgentRoutes();
  }

  /**
   * Spec 49 Phase 1: mounts the agent bridge HTTP surface —
   * `GET  /agent/tools` (public tool manifest) and
   * `POST /agent/mcp` (JSON-RPC 2.0 dispatch; one frame or a batch).
   * Auth is per player/agent token: `Authorization: Bearer <agent_token>`
   * (the token minted in `welcome`), with `params.token` accepted as the
   * headless-test seam. HTTP status mirrors the JSON-RPC failure class
   * (401 unauthorized, 429 rate-limited, 400 malformed); world rejections
   * stay in-band at 200 per JSON-RPC semantics.
   */
  private registerAgentRoutes(): void {
    const bridge = this.agentBridge;
    if (bridge === null) return;

    this.app.get(AGENT_TOOLS_PATH, async () => ({
      server: AGENT_MCP_SERVER_NAME,
      version: AGENT_MCP_SERVER_VERSION,
      protocol_version: AGENT_MCP_PROTOCOL_VERSION,
      tools: bridge.toolManifest(),
    }));

    this.app.post(AGENT_BRIDGE_PATH, async (request, reply) => {
      const bearer = extractBearerToken(request.headers);
      if (request.body === undefined || request.body === null) {
        const rejected: AgentJsonRpcOutbound = {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: AGENT_RPC.INVALID_REQUEST,
            message: 'request body must be a JSON-RPC 2.0 object (or batch)',
          },
        };
        return reply.code(httpStatusForRpc(rejected)).send(rejected);
      }
      const outbound = await bridge.handleRpc(request.body, bearer);
      const envelopes = Array.isArray(outbound) ? outbound : [outbound];
      let status = 200;
      for (const envelope of envelopes) {
        const code = httpStatusForRpc(envelope);
        if (code !== 200) {
          status = code;
          break;
        }
      }
      return reply.code(status).send(outbound);
    });
  }

  // -- WebSocket plumbing --------------------------------------------------------

  private attachWebSocketServer(): void {
    const wss = new WebSocketServer({ noServer: true });
    wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      this.onClientConnection(ws, req);
    });

    // Route only `wsPath` upgrades through the WS server; destroy anything
    // else so unrelated upgrade requests cannot wedge the HTTP server.
    const upgradeHandler = (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
    ): void => {
      let pathname = '/';
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        socket.destroy();
        return;
      }
      if (pathname !== this.wsPath) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (client: WebSocket) => {
        wss.emit('connection', client, req);
      });
    };

    this.app.server.on('upgrade', upgradeHandler);
    this.wss = wss;
    this.upgradeHandler = upgradeHandler;
  }

  private onClientConnection(ws: WebSocket, req: IncomingMessage): void {
    ws.on('error', () => {
      /* per-socket errors are non-fatal; cleanup happens on close */
    });
    ws.on('message', (raw: WebSocket.RawData) => {
      // One handler at a time per server — see `inboundChain`.
      this.inboundChain = this.inboundChain
        .then(() => this.onSocketMessage(ws, raw))
        .catch(() => undefined);
    });
    ws.on('close', () => {
      this.onClientDisconnect(ws);
    });

    this.send(ws, {
      type: 'hello',
      path: this.wsPath,
      remote: req.socket.remoteAddress ?? null,
      server_time: Date.now(),
    });
  }

  private onClientDisconnect(ws: WebSocket): void {
    const playerId = this.playerBySocket.get(ws);
    if (playerId === undefined) return;
    this.playerBySocket.delete(ws);

    // Only evict if the map still points at *this* socket — a re-JOIN from
    // the same account replaces the socket, and the stale close event must
    // not delete the fresh binding.
    if (this.clients.get(playerId) === ws) {
      this.clients.delete(playerId);
      const state = this.states.get(playerId);
      this.states.delete(playerId);
      this.lastSent.delete(playerId);
      // Spec 47 Phase 2: freeze the authoritative state into a resume ticket
      // so a token RESUME restores position verbatim instead of respawning
      // the player at origin.
      if (state !== undefined && this.resumeGraceMs > 0) {
        this.resumeTickets.set(playerId, {
          playerId,
          state,
          seqAtDisconnect: this.eventSeq,
          expiresAt: Date.now() + this.resumeGraceMs,
        });
      }
      this.chatBuckets.delete(playerId);
      // Spec 47 Phase 3: evict the player from the AOI grid.
      this.interest.remove(playerId);
      this.broadcast({ type: 'player_left', player_id: playerId });
    }
  }

  // -- inbound dispatch ----------------------------------------------------------

  private async onSocketMessage(ws: WebSocket, raw: WebSocket.RawData): Promise<void> {
    // Spec 47 Phase 3: inbound WS bandwidth counter (bytes/sec = rate()).
    this.metrics.incCounter(
      METRIC_NAMES.wsBytesReceived,
      'Total WebSocket payload bytes received by the shard.',
      inboundByteLength(raw),
    );
    let msg: unknown;
    try {
      msg = JSON.parse(raw.toString());
    } catch (err) {
      this.sendError(ws, 'bad_json', (err as Error).message);
      return;
    }
    if (!isRecord(msg)) {
      this.sendError(ws, 'bad_json', 'frame must be a JSON object');
      return;
    }

    const kind = typeof msg.type === 'string' ? msg.type.toUpperCase() : '';
    const payload = isRecord(msg.payload) ? msg.payload : {};

    try {
      switch (kind) {
        case 'JOIN':
          await this.handleJoin(ws, payload);
          break;
        case 'MOVE':
          this.handleMove(ws, payload);
          break;
        case 'MINE':
          await this.handleMine(ws, payload);
          break;
        case 'CLAIM':
          await this.handleClaim(ws, payload);
          break;
        case 'SET_HERALDRY':
          await this.handleSetHeraldry(ws, payload);
          break;
        case 'TRADE':
          await this.handleTrade(ws, payload);
          break;
        case 'LAY_RAIL':
          await this.handleLayRail(ws, payload);
          break;
        case 'MARKET_QUERY':
          // Client-initiated re-sync (market terminal "refresh" button).
          await this.broadcastMarketSync();
          break;
        case 'PING_WAYPOINT':
          this.handlePingWaypoint(ws, payload);
          break;
        case 'CHAT':
          this.handleChat(ws, payload);
          break;
        case 'RESUME':
          this.handleResume(ws, payload);
          break;
        case 'DELEGATE':
          await this.handleDelegate(ws, payload);
          break;
        case 'DELEGATE_CANCEL':
          this.handleDelegateCancel(ws);
          break;
        case 'TAKE_MANUAL_CONTROL':
          this.handleTakeManualControl(ws);
          break;
        case 'PING':
          this.send(ws, { type: 'PONG', t: Date.now() });
          break;
        default:
          this.sendError(ws, 'unknown_type', `unsupported message type: "${kind}"`);
      }
    } catch (err) {
      this.sendError(ws, 'handler_failed', (err as Error).message);
    }
  }

  /** Resolves the bound player id, replying `not_joined` when absent. */
  private requirePlayerId(ws: WebSocket): string | null {
    const playerId = this.playerBySocket.get(ws);
    if (playerId === undefined) {
      this.sendError(ws, 'not_joined', 'send JOIN before acting');
      return null;
    }
    return playerId;
  }

  // -- JOIN ------------------------------------------------------------------------

  private async handleJoin(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const username =
      typeof payload.username === 'string' ? payload.username.trim() : '';
    if (username.length < 1 || username.length > 32) {
      this.sendError(ws, 'bad_username', 'username must be 1-32 characters');
      return;
    }
    const faction = typeof payload.faction === 'string' ? payload.faction : 'unaffiliated';
    const role = typeof payload.role === 'string' ? payload.role : 'surveyor';

    // Register-or-login by username. New accounts start at zero credits,
    // topped up to STARTING_CREDITS once the row exists.
    let player: PlayerRow;
    const existing = await this.db.getPlayerByUsername(username);
    if (existing !== undefined) {
      player = existing;
    } else {
      const candidate: PlayerRow = {
        id: randomUUID(),
        username,
        faction,
        credits: 0,
        role,
        created_at: new Date().toISOString(),
      };
      try {
        player = await this.db.createPlayer(candidate);
        await this.db.adjustCredits(player.id, STARTING_CREDITS);
        player = { ...player, credits: STARTING_CREDITS };
      } catch (err) {
        // Lost the unique-username race to a concurrent JOIN — read back.
        const raced = await this.db.getPlayerByUsername(username);
        if (raced === undefined) {
          this.sendError(ws, 'join_failed', `could not register player: ${(err as Error).message}`);
          return;
        }
        player = raced;
      }
    }

    // A re-JOIN on the same account replaces the previous socket.
    const previous = this.clients.get(player.id);
    if (previous !== undefined && previous !== ws) {
      try {
        previous.close(4009, 'session replaced');
      } catch {
        /* already closed */
      }
    }

    this.clients.set(player.id, ws);
    this.playerBySocket.set(ws, player.id);
    // A fresh JOIN is an explicit reset — drop any pending resume ticket.
    this.resumeTickets.delete(player.id);

    // Spec 46 Phase 3: heraldry identity. A persisted row wins (suit identity
    // survives sessions); a first-time player gets an Among-Us-style drop-in
    // palette that avoids collisions with the palettes active on this shard
    // (deterministic hash fallback past 16 peers). The auto-assignment is
    // persisted immediately so the identity sticks across re-JOINs.
    const savedHeraldry = await this.db.getPlayerHeraldry(player.id);
    let heraldry: PlayerHeraldry;
    if (savedHeraldry !== undefined) {
      heraldry = hydrateHeraldryRow(savedHeraldry);
    } else {
      const activePalettes: string[] = [];
      for (const peer of this.states.values()) {
        if (peer.playerId !== player.id) activePalettes.push(peer.heraldry.paletteId);
      }
      heraldry = createDefaultHeraldry(activePalettes, player.id, player.username);
      await this.db
        .setPlayerHeraldry({
          player_id: player.id,
          palette_id: heraldry.paletteId,
          logo_id: heraldry.logoId,
          custom_json: serializeHeraldryCustom(heraldry),
        })
        .catch(() => undefined); // a cosmetic row must never wedge the JOIN
    }

    const state: PlayerSimState = {
      playerId: player.id,
      username: player.username,
      x: 0,
      y: 0,
      z: 0,
      vx: 0,
      vy: 0,
      vz: 0,
      mode: 'suit',
      credits: player.credits,
      heraldry,
    };
    this.states.set(player.id, state);
    this.lastSent.delete(player.id); // force a full snapshot on the first tick
    // Spec 48 Phase 3: seamless delegation continuity. When the engine still
    // holds this player's delegated avatar (a disconnect does not destroy
    // it), seed the fresh state with its exact position/velocity/mode so a
    // re-JOIN never teleports — then re-point the engine at the new object
    // (this also binds orders rehydrated while the owner was offline).
    const delegatedAvatar = this.delegation.activeAvatarFor(player.id);
    if (delegatedAvatar !== null) {
      state.x = delegatedAvatar.x;
      state.y = delegatedAvatar.y;
      state.z = delegatedAvatar.z;
      state.vx = delegatedAvatar.vx;
      state.vy = delegatedAvatar.vy;
      state.vz = delegatedAvatar.vz;
      state.mode = delegatedAvatar.mode;
    }
    this.delegation.adoptAvatar(player.id, state);
    // Spec 47 Phase 3: register on the AOI grid (tracking is unconditional;
    // the Tier 2 flag gates only whether tick fan-out consults it).
    this.interest.upsert(player.id, state.x, state.y);

    const [claims, infrastructure, resources, inventory, rail_tracks, bases, openDelegations, recentActivity] =
      await Promise.all([
        this.db.listClaims(),
        this.db.listInfrastructure(),
        this.db.getResources(player.id),
        this.db.getInventory(player.id),
        this.db.listRailTracks('active'),
        // Spec 48 Phase 1: every persistent colony on the shard, modules joined.
        this.listBaseViews(),
        // Spec 48 Phase 3: the player's open delegation orders (console state).
        this.db.listDelegatedOrders(player.id),
        // Spec 48 §3.2: "While You Were Away" briefing source.
        this.db.listActivityLogs({ playerId: player.id }, 50),
      ]);
    const ownClaims = claims.filter((c) => c.player_id === player.id);

    // Spec 47 Phase 2: stateless HMAC session token — the client keeps it in
    // memory (or localStorage) and presents it via RESUME to re-attach after
    // a socket drop without losing its position.
    const sessionToken = createSessionToken(this.sessionSecretString, player.id);

    // Spec 49 Phase 1: mint the scoped per-player agent credential (when
    // the Frontier bridge is mounted) for the welcome frame below.
    const bridgeCred = this.agentBridge;
    const mintedCred = bridgeCred === null ? '' : bridgeCred.createToken(player.id);
    const mintedCredExpiry = bridgeCred === null ? 0 : bridgeCred.tokenExpiryMs();

    this.send(ws, {
      type: 'welcome',
      player: {
        id: player.id,
        username: player.username,
        faction: player.faction,
        role: player.role,
        credits: player.credits,
      },
      state: { ...state },
      // Spec 46 Phase 3: the client skins its own suit/buggy from this.
      heraldry,
      // Spec 47 Phase 2: session resume credential + authoritative world.
      session_token: sessionToken,
      // Spec 49 Phase 1: scoped per-player agent credential minted by the
      // Frontier bridge — AX Task sandboxes present it as
      // `Authorization: Bearer <agent_token>` against `POST /agent/mcp`.
      // Absent when the bridge is disabled.
      ...(bridgeCred !== null
        ? {
            agent_token: mintedCred,
            agent_token_expires_at: mintedCredExpiry,
          }
        : {}),
      veins: this.veinList(),
      waypoints: this.activeWaypoints(),
      resources:
        resources ?? {
          player_id: player.id,
          regolith: 0,
          water_ice: 0,
          helium3: 0,
          rare_earths: 0,
        },
      // Tradable wallet (Phase 8a) — separate from the in-situ `resources`
      // ledger because commodities like BASALT/ILMENITE have no legacy column.
      inventory,
      world: { claims, infrastructure, rail_tracks },
      // Spec 48 Phase 1: every persistent colony on the shard (bases + their
      // installed modules), so a joining client renders colonies built while
      // its owner was offline.
      bases,
      // Spec 48 Phase 3: open delegation orders + offline briefing summary.
      delegations: openDelegations.filter(
        (order) =>
          order.status === 'PENDING' || order.status === 'RUNNING' || order.status === 'PAUSED',
      ),
      offlineSummary: buildOfflineSummary(recentActivity),
      own_claims: ownClaims,
      // Spec 13 §3.2: a joining client's market terminal opens pre-populated.
      market: this.market.getMarketSnapshot(),
      uptime: this.uptimeSeconds(),
    });

    this.broadcast(
      { type: 'player_joined', player_id: player.id, state: { ...state } },
      player.id,
    );
  }

  // -- MOVE --------------------------------------------------------------------------

  private handleMove(ws: WebSocket, payload: Record<string, unknown>): void {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const x = num(payload.x);
    const y = num(payload.y);
    const z = num(payload.z);
    if (x === undefined || y === undefined || z === undefined) {
      this.sendError(ws, 'bad_move', 'x, y and z must be finite numbers');
      return;
    }
    if (
      Math.abs(x) > MAX_POSITION ||
      Math.abs(y) > MAX_POSITION ||
      Math.abs(z) > MAX_POSITION
    ) {
      this.sendError(ws, 'bad_move', `position out of bounds (|axis| <= ${MAX_POSITION})`);
      return;
    }

    // Spec 48 Phase 3: seamless manual takeover. A MOVE carrying
    // `manualOverride: true` (or `take_manual: true`) pauses the player's
    // active delegation *before* the client position is applied, so the
    // engine never fights the takeover and control returns from the exact
    // delegated position (no teleport).
    if (payload.manualOverride === true || payload.take_manual === true) {
      this.pauseDelegationForTakeover(ws, playerId);
    }

    // Mode is sticky: omitting payload.mode keeps the current one. Buggies
    // are unpressurised — they cannot operate below the surface line.
    const mode = payload.mode === undefined ? state.mode : asTravelMode(payload.mode);
    if (mode === undefined) {
      this.sendError(ws, 'bad_mode', "mode must be 'suit' or 'buggy'");
      return;
    }
    if (mode === 'buggy' && z < 0) {
      this.sendError(ws, 'bad_mode', 'a buggy cannot operate below the surface (z >= 0)');
      return;
    }

    const maxSpeed = mode === 'buggy' ? BUGGY_MAX_SPEED : SUIT_MAX_SPEED;
    state.x = x;
    state.y = y;
    state.z = z;
    state.vx = clamp(num(payload.vx) ?? 0, -maxSpeed, maxSpeed);
    state.vy = clamp(num(payload.vy) ?? 0, -maxSpeed, maxSpeed);
    state.vz = clamp(num(payload.vz) ?? 0, -maxSpeed, maxSpeed);
    state.mode = mode;
    // Spec 47 Phase 3: keep the AOI grid fresh — cheap when the player
    // stays inside their current cell (no rehash).
    this.interest.move(playerId, x, y);
    // Position changes propagate to peers through the 20 Hz delta tick.
  }

  // -- MINE ----------------------------------------------------------------------------

  private async handleMine(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const resource = asResourceType(payload.resource);
    if (resource === undefined) {
      this.sendError(
        ws,
        'bad_resource',
        `resource must be one of: ${RESOURCE_TYPES.join(', ')}`,
      );
      return;
    }
    const amount = clamp(num(payload.amount) ?? 1, 1, MAX_MINE_AMOUNT);

    // Spec 47 Phase 2: authoritative vein depletion. When the frame names a
    // registered vein, its `remaining` pool caps the extraction and an
    // exhausted node refuses further mining for everyone.
    const veinId = typeof payload.vein_id === 'string' ? payload.vein_id : '';
    const vein = veinId.length > 0 ? this.veins.get(veinId) : undefined;
    if (vein !== undefined) {
      if (vein.resource !== resource) {
        this.sendError(
          ws,
          'vein_mismatch',
          `vein ${vein.id} yields ${vein.resource}, not ${resource}`,
        );
        return;
      }
      if (vein.remaining <= 0) {
        this.sendError(ws, 'vein_depleted', `vein ${vein.id} is exhausted`);
        return;
      }
    }
    const yieldAmount = vein !== undefined ? Math.min(amount, vein.remaining) : amount;

    // Claim permission at the player's current position:
    //  - another player's active claim blocks extraction outright
    //  - unclaimed ground yields only raw regolith
    //  - inside your own active claim any resource may be extracted
    const claimsHere = await this.db.claimsContaining(state.x, state.y);
    const activeHere = claimsHere.filter((c) => c.status === 'active');
    const hostile = activeHere.filter((c) => c.player_id !== playerId);
    if (hostile.length > 0) {
      this.sendError(ws, 'claim_denied', 'this ground belongs to another player claim');
      return;
    }
    const mineOwn = activeHere.some((c) => c.player_id === playerId);
    if (!mineOwn && resource !== 'regolith') {
      this.sendError(ws, 'claim_required', 'unclaimed ground yields only regolith');
      return;
    }

    const earned = Math.round(yieldAmount * RESOURCE_PRICES[resource]);
    // One atomic unit of work: physical stock, its tradable mirror, and the
    // extraction bounty all land or none do. (Two separate calls here used to
    // leave a window where credits paid without the ore being banked.)
    const commodity = MarketEngine.commodityForLegacyResource(resource);
    const updated = await this.db.creditExtraction(
      playerId,
      { [resource]: yieldAmount },
      earned,
      commodity === undefined ? {} : { [commodity]: yieldAmount },
    );
    const player = await this.db.getPlayer(playerId);
    if (player !== undefined) state.credits = player.credits;

    // Spec 47 Phase 2: bank the depletion and tell the shard — durable so a
    // resuming peer replays it and never re-mines the same kilotons.
    if (vein !== undefined) {
      vein.remaining = Math.max(0, vein.remaining - yieldAmount);
      this.broadcastDurable({ type: 'vein_updated', vein: { ...vein } });
    }

    this.send(ws, {
      type: 'mine_result',
      resource,
      amount: yieldAmount,
      earned,
      resources: updated,
      inventory: await this.db.getInventory(playerId),
      credits: state.credits,
      ...(vein !== undefined ? { vein: { ...vein } } : {}),
    });
  }

  // -- CLAIM ----------------------------------------------------------------------------

  private async handleClaim(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const kind = asClaimKind(payload.claim_type);
    if (kind === undefined) {
      this.sendError(ws, 'bad_claim', "claim_type must be 'surface' or 'subterranean'");
      return;
    }
    const x = num(payload.x);
    const y = num(payload.y);
    const radius = num(payload.radius);
    if (
      x === undefined ||
      y === undefined ||
      radius === undefined ||
      radius < MIN_CLAIM_RADIUS ||
      radius > MAX_CLAIM_RADIUS
    ) {
      this.sendError(
        ws,
        'bad_claim',
        `x and y are required; radius must be ${MIN_CLAIM_RADIUS}-${MAX_CLAIM_RADIUS}`,
      );
      return;
    }

    const cost = CLAIM_COSTS[kind];
    if (state.credits < cost) {
      this.sendError(
        ws,
        'insufficient_credits',
        `a ${kind} claim costs ${cost} credits (balance ${state.credits})`,
      );
      return;
    }

    // Refuse to stack a duplicate claim over ground anyone already holds.
    const allClaims = await this.db.listClaims();
    const overlap = allClaims.some((c) => {
      if (c.status !== 'active') return false;
      const dx = c.x - x;
      const dy = c.y - y;
      return Math.sqrt(dx * dx + dy * dy) < c.radius + radius;
    });
    if (overlap) {
      this.sendError(ws, 'claim_overlap', 'this area overlaps an existing claim');
      return;
    }

    const claim: ClaimRow = {
      id: randomUUID(),
      player_id: playerId,
      x,
      y,
      radius,
      claim_type: kind,
      status: 'active',
    };

    // Atomic debit (adjustCredits refuses overdrafts and returns the new
    // balance) — a refused debit never inserts the claim, and an insert
    // failure refunds cleanly so credits never leak.
    const debited = await this.db.adjustCredits(playerId, -cost);
    if (debited === null) {
      this.sendError(
        ws,
        'insufficient_credits',
        `a ${kind} claim costs ${cost} credits and your balance is too low`,
      );
      return;
    }
    try {
      await this.db.createClaim(claim);
    } catch (err) {
      await this.db.adjustCredits(playerId, cost).catch(() => undefined);
      this.sendError(ws, 'claim_failed', (err as Error).message);
      return;
    }

    state.credits = debited;
    this.send(ws, { type: 'claim_result', ok: true, claim, credits: debited });
    // Spec 47 Phase 2: the claim beacon is durable — late joiners get it from
    // `welcome.world.claims`, dropping peers replay it via `claim_staked`.
    this.broadcastDurable({ type: 'claim_staked', claim }, playerId);
  }

  // -- SET_HERALDRY -------------------------------------------------------------

  /**
   * Spec 46 Phase 3: live heraldry update.
   *
   * Accepts `{ heraldry: PlayerHeraldry }` or the heraldry fields inline. The
   * payload is validated against `HeraldryCatalog` (unknown palette/logo ids
   * and malformed hex/callsign values are rejected with `bad_heraldry`),
   * persisted to `player_heraldry`, and broadcast as `heraldry_updated` so
   * every connected client re-skins the player's suit, buggy and flags live
   * without reconnecting. The next 20 Hz delta tick also carries the new
   * heraldry object for late consumers and rejoining peers.
   */
  private async handleSetHeraldry(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const candidate = isRecord(payload.heraldry) ? payload.heraldry : payload;
    const validation = validatePlayerHeraldry(candidate);
    if (!validation.valid) {
      this.sendError(ws, 'bad_heraldry', validation.errors.join('; '));
      return;
    }
    const heraldry = validation.normalized;

    try {
      await this.db.setPlayerHeraldry({
        player_id: playerId,
        palette_id: heraldry.paletteId,
        logo_id: heraldry.logoId,
        custom_json: serializeHeraldryCustom(heraldry),
      });
    } catch (err) {
      this.sendError(ws, 'heraldry_failed', (err as Error).message);
      return;
    }

    // A fresh object reference makes the delta tick emit exactly one
    // `heraldry` change for this player, then suppress it again.
    state.heraldry = heraldry;
    this.broadcast({ type: 'heraldry_updated', player_id: playerId, heraldry });
  }

  // -- TRADE ------------------------------------------------------------------------

  /**
   * Station market order (spec 13 §3.1 / §4).
   *
   * `{ commodity, amount, is_buy }` — a marketable-against-the-station fill at
   * the curve's integrated price, not at the quoted spot. Validation happens
   * twice on purpose: cheaply here (so a dumb frame gets a precise error code)
   * and again inside `MarketEngine`/`recordTrade`, which are the only places
   * holding the atomic lock on credits + inventory + reserve.
   *
   * On success: a `trade_confirmed` receipt to the trader, plus a
   * `market_sync` broadcast so every open terminal reprices immediately.
   */
  private async handleTrade(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const commodity = MarketEngine.normalizeCommodity(payload.commodity);
    if (commodity === undefined) {
      this.sendError(
        ws,
        'unknown_commodity',
        `commodity must name a tradable resource (${String(payload.commodity)})`,
      );
      return;
    }

    // `is_buy` must be a real boolean — defaulting it would silently turn a
    // malformed frame into an unintended sale of the player's stock.
    if (typeof payload.is_buy !== 'boolean') {
      this.sendError(ws, 'bad_trade', 'is_buy must be a boolean');
      return;
    }
    const isBuy = payload.is_buy;

    const amount = num(payload.amount);
    if (amount === undefined || amount <= 0) {
      this.sendError(ws, 'bad_amount', 'amount must be a finite number greater than 0');
      return;
    }
    if (amount > MAX_TRADE_AMOUNT) {
      this.sendError(
        ws,
        'bad_amount',
        `order size ${amount} exceeds the per-order cap of ${MAX_TRADE_AMOUNT} kg`,
      );
      return;
    }

    // Cheap pre-checks so the common rejections get specific, actionable codes
    // without touching the trade path at all.
    if (isBuy) {
      const quote = this.market.quoteOrder(commodity, amount, true);
      if (state.credits < quote.totalCredits) {
        this.sendError(
          ws,
          'insufficient_credits',
          `buying ${amount} ${commodity} costs ${quote.totalCredits} credits (balance ${state.credits})`,
        );
        return;
      }
    } else {
      const inventory = await this.db.getInventory(playerId);
      const held = inventory[commodity] ?? 0;
      if (held < amount) {
        this.sendError(
          ws,
          'insufficient_inventory',
          `selling ${amount} ${commodity} but inventory holds ${held}`,
        );
        return;
      }
    }

    let fill;
    try {
      fill = await this.market.executeTrade(playerId, commodity, amount, isBuy, this.db);
    } catch (err) {
      this.sendError(ws, tradeErrorCode(err), (err as Error).message);
      return;
    }

    // Trust the DB's committed balance — it is the authority, and a concurrent
    // CLAIM/MINE may have moved it while this trade was in flight.
    const committed = await this.db.getPlayer(playerId);
    if (committed !== undefined) state.credits = committed.credits;
    const inventory = await this.db.getInventory(playerId);

    this.send(ws, {
      type: 'trade_confirmed',
      trade_id: fill.tradeId,
      commodity: fill.commodity,
      amount: fill.amount,
      is_buy: isBuy,
      unit_price: fill.unitPrice,
      total_credits: fill.totalCredits,
      new_balance: fill.newBalance,
      credits: fill.newBalance, // legacy alias — the tick also carries `credits`
      inventory,
      quote: {
        spot: fill.quote.spotPrice,
        average: fill.quote.averagePrice,
        last_unit: fill.quote.lastUnitPrice,
        price_impact: fill.quote.priceImpact,
        reserve_before: fill.quote.reserveBefore,
        reserve_after: fill.quote.reserveAfter,
      },
    });

    await this.broadcastMarketSync();
  }

  // -- LAY_RAIL ---------------------------------------------------------------------

  /**
   * Lay a rail segment between two world points (spec 13 §3.1).
   *
   * `{ p0: [x,y,z], p1: [x,y,z] }` — endpoints are validated as finite
   * 3-tuples and the segment length must fall inside
   * `[MIN_RAIL_SEGMENT_M, MAX_RAIL_SEGMENT_M]`. Free to build in Phase 8a
   * (economy hook lands in 8b); the row persists in `rail_tracks` and every
   * peer is told via `rail_placed`.
   *
   * Rail laid below the surface line (z < 0) is legal — that is how a tunnel
   * descent gets tracked — but it must not straddle the surface, since a
   * segment half in vacuum and half in regolith has no consistent gauge bed.
   */
  private async handleLayRail(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;

    const p0 = asVec3(payload.p0);
    const p1 = asVec3(payload.p1);
    if (p0 === undefined || p1 === undefined) {
      this.sendError(ws, 'bad_rail', 'p0 and p1 must each be [x, y, z] finite numbers');
      return;
    }

    const length = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
    if (!Number.isFinite(length) || length < MIN_RAIL_SEGMENT_M) {
      this.sendError(
        ws,
        'bad_rail',
        `rail segment must be at least ${MIN_RAIL_SEGMENT_M} m (got ${length.toFixed(3)} m)`,
      );
      return;
    }
    if (length > MAX_RAIL_SEGMENT_M) {
      this.sendError(
        ws,
        'bad_rail',
        `rail segment must be at most ${MAX_RAIL_SEGMENT_M} m (got ${length.toFixed(3)} m)`,
      );
      return;
    }

    // No surface-straddling segments: both endpoints on the same side of z = 0.
    if ((p0[2] < 0) !== (p1[2] < 0)) {
      this.sendError(
        ws,
        'bad_rail',
        'a rail segment may not cross the surface line — lay two segments with a shaft collar',
      );
      return;
    }

    const track: RailTrackRow = {
      id: randomUUID(),
      built_by: playerId,
      x0: p0[0], y0: p0[1], z0: p0[2],
      x1: p1[0], y1: p1[1], z1: p1[2],
      length,
      gauge: PLAYER_RAIL_GAUGE_M,
      status: 'active',
      built_at: new Date().toISOString(),
    };

    try {
      await this.db.addRailTrack(track);
    } catch (err) {
      this.sendError(ws, 'rail_failed', (err as Error).message);
      return;
    }

    this.send(ws, {
      type: 'rail_laid',
      ok: true,
      rail_id: track.id,
      p0,
      p1,
      length,
      gauge: track.gauge,
      built_by: playerId,
    });
    // Spec 47 Phase 2: durable — resuming peers replay missed rail.
    this.broadcastDurable({
      type: 'rail_placed',
      rail_id: track.id,
      p0,
      p1,
      length,
      gauge: track.gauge,
      built_by: playerId,
    });
  }

  // -- PING_WAYPOINT (Spec 47 Phase 2) ----------------------------------------------

  /**
   * Drop a squad 3D waypoint. The server mints the authoritative id and
   * expiry (clients must never agree on timestamps on their own) and fans
   * `{ waypoint }` out to every connected client — including the sender —
   * as a durable `waypoint_pinged` frame. Waypoints are pruned by the tick
   * once `expires_at` passes, broadcasting `waypoint_expired`.
   */
  private handlePingWaypoint(ws: WebSocket, payload: Record<string, unknown>): void {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const x = num(payload.x);
    const y = num(payload.y);
    const z = num(payload.z);
    if (
      x === undefined ||
      y === undefined ||
      z === undefined ||
      Math.abs(x) > MAX_POSITION ||
      Math.abs(y) > MAX_POSITION ||
      Math.abs(z) > MAX_POSITION
    ) {
      this.sendError(ws, 'bad_waypoint', `x, y and z must be finite (|axis| <= ${MAX_POSITION})`);
      return;
    }
    const ttl = clamp(num(payload.ttl_seconds) ?? DEFAULT_WAYPOINT_TTL_S, MIN_WAYPOINT_TTL_S, MAX_WAYPOINT_TTL_S);

    const now = Date.now();
    const waypoint: ServerWaypoint = {
      id: randomUUID(),
      player_id: playerId,
      x,
      y,
      z,
      label: sanitizeWaypointLabel(payload.label),
      created_at: now,
      expires_at: now + Math.round(ttl * 1000),
    };
    this.waypoints.set(waypoint.id, waypoint);
    this.broadcastDurable({ type: 'waypoint_pinged', waypoint: { ...waypoint } });
  }

  // -- CHAT (Spec 47 Phase 2) ---------------------------------------------------------

  /**
   * Squad text message. Trimmed, length-capped, and rate-limited with a per
   * player token bucket ({@link CHAT_BURST_TOKENS} burst,
   * {@link CHAT_REFILL_TOKENS_PER_SECOND}/s refill). Durable so a resuming
   * squadmate replays the conversation it missed.
   */
  private handleChat(ws: WebSocket, payload: Record<string, unknown>): void {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const text = typeof payload.text === 'string' ? payload.text.replace(/[\u0000-\u001f]/g, '').trim() : '';
    if (text.length === 0) {
      this.sendError(ws, 'bad_chat', 'text must be a non-empty string');
      return;
    }
    if (text.length > MAX_CHAT_LENGTH) {
      this.sendError(ws, 'bad_chat', `text must be at most ${MAX_CHAT_LENGTH} characters`);
      return;
    }
    if (!this.takeChatToken(playerId)) {
      this.sendError(ws, 'chat_throttled', 'you are transmitting too fast — hold on');
      return;
    }
    this.broadcastDurable({
      type: 'chat_message',
      player_id: playerId,
      username: state.username,
      text,
      t: Date.now(),
    });
  }

  /** Token-bucket gate for CHAT. True = transmit allowed, false = throttled. */
  private takeChatToken(playerId: string): boolean {
    const now = Date.now();
    let bucket = this.chatBuckets.get(playerId);
    if (bucket === undefined) {
      bucket = { tokens: CHAT_BURST_TOKENS, lastRefillMs: now };
      this.chatBuckets.set(playerId, bucket);
    }
    const elapsedS = (now - bucket.lastRefillMs) / 1000;
    if (elapsedS > 0) {
      bucket.tokens = Math.min(CHAT_BURST_TOKENS, bucket.tokens + elapsedS * CHAT_REFILL_TOKENS_PER_SECOND);
      bucket.lastRefillMs = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  // -- RESUME (Spec 47 Phase 2) ---------------------------------------------------------

  /**
   * Re-attach a dropped session without resetting the player.
   *
   * `{ token, last_seq? }` — `token` is the HMAC session credential issued in
   * `welcome`; `last_seq` (optional) is the highest durable `seq` the client
   * has applied. On success the frozen authoritative sim state is restored
   * (position and all), the socket is bound to the player, durable frames
   * newer than `last_seq` are replayed from the bounded ring, and peers get
   * the usual `player_joined`. Any invalid, forged, expired or already-used
   * token gets `resume_denied` — the client falls back to a fresh JOIN.
   */
  private handleResume(ws: WebSocket, payload: Record<string, unknown>): void {
    const token = typeof payload.token === 'string' ? payload.token : '';
    const playerId = verifySessionToken(this.sessionSecretString, token);
    if (playerId === null) {
      this.sendError(ws, 'resume_denied', 'invalid or expired session token');
      return;
    }
    if (this.clients.has(playerId)) {
      this.sendError(ws, 'resume_denied', 'player is already connected');
      return;
    }
    const ticket = this.resumeTickets.get(playerId);
    if (ticket === undefined || ticket.expiresAt < Date.now()) {
      this.resumeTickets.delete(playerId);
      this.sendError(ws, 'resume_denied', 'no resumable session for this token');
      return;
    }
    // Single-use: consume the ticket before doing anything else.
    this.resumeTickets.delete(playerId);

    this.clients.set(playerId, ws);
    this.playerBySocket.set(ws, playerId);
    this.states.set(playerId, ticket.state);
    this.lastSent.delete(playerId); // force a full delta snapshot
    // Spec 47 Phase 3: re-register the resumed player on the AOI grid.
    this.interest.upsert(playerId, ticket.state.x, ticket.state.y);

    const clientSeq = num(payload.last_seq);
    const replayFloor = clientSeq !== undefined ? clientSeq : ticket.seqAtDisconnect;
    const replay = this.replayLog.filter((entry) => entry.seq > replayFloor);

    this.send(ws, {
      type: 'resumed',
      player_id: playerId,
      state: { ...ticket.state },
      replayed: replay.length,
      last_seq: this.eventSeq,
    });
    for (const entry of replay) this.send(ws, entry.frame);

    this.broadcast(
      { type: 'player_joined', player_id: playerId, state: { ...ticket.state } },
      playerId,
    );
  }

  // -- DELEGATE / delegation-engine wiring (Spec 48 Phase 3) --------------------------

  /**
   * Spec 48 Phase 3: structural world services the delegation engine drives
   * — the authoritative vein registry, persistent base rows, hopper I/O and
   * the player ledger. Everything SQLite-backed is async; the engine
   * serialises its passes against them.
   */
  private buildDelegationServices(): DelegationWorldServices {
    return {
      getBase: async (baseId) => {
        const row = await this.timedDb(() => this.db.getBase(baseId));
        if (row === undefined) return null;
        return {
          baseId: row.base_id,
          ownerId: row.owner_id,
          name: row.name,
          x: row.x,
          y: row.y,
          z: row.z,
        };
      },
      findNearestVein: (x, y, resource, excludeVeinIds) => {
        let best: {
          id: string;
          resource: ResourceType;
          x: number;
          y: number;
          z: number;
          remaining: number;
        } | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        for (const vein of this.veins.values()) {
          if (vein.resource !== resource) continue;
          if (vein.remaining <= 0) continue;
          if (excludeVeinIds.includes(vein.id)) continue;
          const dist = Math.hypot(vein.x - x, vein.y - y);
          // Deterministic: lowest distance wins, ties break on vein id.
          if (dist < bestDist || (dist === bestDist && best !== null && vein.id < best.id)) {
            bestDist = dist;
            best = {
              id: vein.id,
              resource: vein.resource,
              x: vein.x,
              y: vein.y,
              z: vein.z,
              remaining: vein.remaining,
            };
          }
        }
        return best;
      },
      getVein: (veinId) => {
        const vein = this.veins.get(veinId);
        if (vein === undefined) return null;
        return {
          id: vein.id,
          resource: vein.resource,
          x: vein.x,
          y: vein.y,
          z: vein.z,
          remaining: vein.remaining,
        };
      },
      extractFromVein: (veinId, kg) => {
        const vein = this.veins.get(veinId);
        if (vein === undefined) return 0;
        const requested = Number.isFinite(kg) ? Math.max(0, kg) : 0;
        const amount = Math.min(requested, vein.remaining);
        vein.remaining = Math.max(0, vein.remaining - amount);
        return amount;
      },
      depositRegolith: (baseId, kg) => this.depositDelegatedRegolith(baseId, kg),
      consumeBuildResources: (baseId, playerId, solidsKg, credits) =>
        this.consumeDelegatedBuildResources(baseId, playerId, solidsKg, credits),
      installBlueprintModule: (baseId, blueprint) =>
        this.installDelegatedBlueprint(baseId, blueprint),
      loadSurplusCargo: (baseId) => this.loadDelegatedSurplusCargo(baseId),
      creditPlayer: (playerId, credits) => this.creditDelegatedPlayer(playerId, credits),
      ledgerExtraction: (playerId, resourceId, kg) =>
        this.ledgerDelegatedExtraction(playerId, resourceId, kg),
      listActiveOrders: () => this.db.listDelegatedOrders(undefined, 'RUNNING'),
    };
  }

  /**
   * Spec 49 Phase 1: structural authoritative world services the Frontier
   * agent bridge drives. Every mutation routes through the same
   * claim/vein/ledger/economy paths the WS handlers use (`creditExtraction`
   * is atomic, claims are re-resolved server-side, market fills commit
   * through `MarketEngine`), so an external AX Task sandbox can neither
   * cheat physics nor cross player scope. Synchronous members are in-memory
   * registry lookups; SQLite-backed ones are async — headless probes can
   * inject an in-memory fake against the same contract.
   */
  private buildAgentServices(): AgentWorldServices {
    return {
      getPlayer: async (playerId) => {
        const row = await this.timedDb(() => this.db.getPlayer(playerId));
        if (row === undefined) return null;
        return { playerId: row.id, username: row.username, credits: row.credits };
      },
      getLiveState: (playerId) => {
        const state = this.states.get(playerId);
        if (state === undefined) return null;
        return {
          playerId: state.playerId,
          x: state.x,
          y: state.y,
          z: state.z,
          mode: state.mode,
        };
      },
      getInventory: async (playerId) => this.timedDb(() => this.db.getInventory(playerId)),
      listVeins: () =>
        [...this.veins.values()].map((v) => ({
          id: v.id,
          resource: v.resource,
          x: v.x,
          y: v.y,
          z: v.z,
          capacity: v.capacity,
          remaining: v.remaining,
        })),
      extractVein: (veinId, kg) => {
        const vein = this.veins.get(veinId);
        if (vein === undefined) return { extracted: 0, vein: null };
        const requested = Number.isFinite(kg) ? Math.max(0, kg) : 0;
        const amount = Math.min(requested, vein.remaining);
        vein.remaining = Math.max(0, vein.remaining - amount);
        // Same durable fan-out as the WS MINE path.
        this.broadcastDurable({ type: 'vein_updated', vein: { ...vein } });
        return {
          extracted: amount,
          vein: {
            id: vein.id,
            resource: vein.resource,
            x: vein.x,
            y: vein.y,
            z: vein.z,
            capacity: vein.capacity,
            remaining: vein.remaining,
          },
        };
      },
      claimsAt: async (x, y) => {
        const rows = await this.timedDb(() => this.db.claimsContaining(x, y));
        return rows.map((c) => ({
          playerId: c.player_id,
          status: c.status,
          kind: c.claim_type,
        }));
      },
      creditExtraction: async (playerId, resource, kg, earnedCredits) => {
        // One atomic unit of work (identical to handleMine): physical
        // stock, its tradable mirror, and the bounty all land or none do.
        const commodity = MarketEngine.commodityForLegacyResource(resource);
        await this.timedDb(() =>
          this.db.creditExtraction(
            playerId,
            { [resource as ResourceType]: kg },
            earnedCredits,
            commodity === undefined ? {} : { [commodity]: kg },
          ),
        );
        const committedRow = await this.db.getPlayer(playerId);
        const committed = committedRow === undefined ? 0 : committedRow.credits;
        const state = this.states.get(playerId);
        if (state !== undefined) state.credits = committed;
        return committed;
      },
      movePlayer: (playerId, x, y, z, mode) => {
        const state = this.states.get(playerId);
        if (state === undefined) return false;
        // Agent moves land with zero velocity (the 20 Hz delta tick
        // republishes the new position on the shared feed; peers see the
        // avatar move — no teleport beyond the bridge's step cap).
        state.x = x;
        state.y = y;
        state.z = z;
        state.vx = 0;
        state.vy = 0;
        state.vz = 0;
        state.mode = mode;
        this.interest.move(playerId, x, y);
        return true;
      },
      getBasesForPlayer: async (playerId) => {
        const rows = await this.timedDb(() => this.db.listBasesByOwner(playerId));
        return rows.map((b) => ({
          baseId: b.base_id,
          ownerId: b.owner_id,
          name: b.name,
          x: b.x,
          y: b.y,
          z: b.z,
        }));
      },
      getBase: async (baseId) => {
        const row = await this.timedDb(() => this.db.getBase(baseId));
        if (row === undefined) return null;
        return {
          baseId: row.base_id,
          ownerId: row.owner_id,
          name: row.name,
          x: row.x,
          y: row.y,
          z: row.z,
        };
      },
      consumeBuildResources: (baseId, playerId, solidsKg, credits) =>
        this.consumeDelegatedBuildResources(baseId, playerId, solidsKg, credits),
      installModule: async (baseId, kind, x, y, z) => {
        if (!BASE_MODULE_KINDS.includes(kind as BaseModuleKind)) {
          return { ok: false, moduleId: null, reason: 'invalid_module_kind' };
        }
        const moduleId = `mod-${randomUUID()}`;
        try {
          await this.db.createBaseModule({
            module_id: moduleId,
            base_id: baseId,
            kind: kind as BaseModuleKind,
            tier: 1,
            x,
            y,
            z,
            yaw: 0,
            state_json: '{}',
            last_sim_ts: Date.now(),
          });
        } catch (err) {
          return { ok: false, moduleId: null, reason: (err as Error).message };
        }
        // Colony shape changed: durable `base_updated` re-sync (same as the
        // delegated blueprint installer).
        await this.broadcastBaseUpdated(baseId);
        return { ok: true, moduleId };
      },
      executeTrade: async (playerId, commodity, amount, isBuy) => {
        const normalized = MarketEngine.normalizeCommodity(commodity);
        if (normalized === undefined) {
          return {
            ok: false,
            code: 'unknown_commodity',
            message: `commodity must name a tradable resource (${commodity})`,
          };
        }
        try {
          const fill = await this.market.executeTrade(
            playerId,
            normalized,
            amount,
            isBuy,
            this.db,
          );
          // Trust the DB's committed balance as the post-trade truth.
          const committedRow = await this.db.getPlayer(playerId);
          const state = this.states.get(playerId);
          if (committedRow !== undefined && state !== undefined) {
            state.credits = committedRow.credits;
          }
          return {
            ok: true,
            fill: {
              tradeId: fill.tradeId,
              commodity: fill.commodity,
              amount: fill.amount,
              isBuy,
              unitPrice: fill.unitPrice,
              totalCredits: fill.totalCredits,
              newBalance: fill.newBalance,
            },
          };
        } catch (err) {
          return { ok: false, code: tradeErrorCode(err), message: (err as Error).message };
        }
      },
      listOpenOrders: async (playerId) => {
        const rows = await this.timedDb(() => this.db.listDelegatedOrders(playerId));
        return rows
          .filter(
            (o) =>
              o.status === 'PENDING' || o.status === 'RUNNING' || o.status === 'PAUSED',
          )
          .map((o) => ({ orderId: o.order_id, kind: o.kind, status: o.status }));
      },
    };
  }

  /** Read one base's storage hopper (fresh defaults when absent/corrupt). */
  private async readDelegatedHopper(
    baseId: string,
  ): Promise<{ row: BaseModuleRow; hopper: StorageHopperState } | null> {
    const modules = await this.db.listBaseModules(baseId);
    const row = modules.find((m) => m.kind === 'storage_hopper');
    if (row === undefined) return null;
    let hopper = defaultStorageHopperState();
    try {
      const parsed: unknown = JSON.parse(row.state_json);
      if (validateStorageHopperShape(parsed)) hopper = { ...hopper, ...parsed };
    } catch {
      /* corrupt row state → fresh defaults */
    }
    return { row, hopper };
  }

  /** Deposit delegated mining mass into the base hopper (capacity-capped). */
  private async depositDelegatedRegolith(baseId: string, kg: number): Promise<number> {
    const view = await this.readDelegatedHopper(baseId);
    if (view === null) return 0;
    const requested = Number.isFinite(kg) ? Math.max(0, kg) : 0;
    const headroom = Math.max(0, DELEGATION_HOPPER_REGOLITH_CAPACITY_KG - view.hopper.regolithKg);
    const accepted = Math.min(requested, headroom);
    if (accepted <= 0) return 0;
    view.hopper.regolithKg += accepted;
    await this.db.updateBaseModule(view.row.module_id, { state_json: JSON.stringify(view.hopper) });
    return accepted;
  }

  /** All-or-nothing build cost: hopper solids (slag first) + wallet credits. */
  private async consumeDelegatedBuildResources(
    baseId: string,
    playerId: string,
    solidsKg: number,
    credits: number,
  ): Promise<boolean> {
    const view = await this.readDelegatedHopper(baseId);
    if (view === null) return false;
    const available = view.hopper.slagKg + view.hopper.regolithKg;
    if (available + 1e-9 < solidsKg) return false;
    if (credits > 0) {
      const debited = await this.db.adjustCredits(playerId, -credits);
      if (debited === null) return false;
      const state = this.states.get(playerId);
      if (state !== undefined) state.credits = debited;
    }
    let remaining = solidsKg;
    const fromSlag = Math.min(remaining, view.hopper.slagKg);
    view.hopper.slagKg -= fromSlag;
    remaining -= fromSlag;
    const fromRegolith = Math.min(remaining, view.hopper.regolithKg);
    view.hopper.regolithKg -= fromRegolith;
    await this.db.updateBaseModule(view.row.module_id, { state_json: JSON.stringify(view.hopper) });
    return true;
  }

  /** Install one delegated blueprint module + durable colony re-sync. */
  private async installDelegatedBlueprint(
    baseId: string,
    blueprint: DelegationBlueprint,
  ): Promise<DelegationInstallResult> {
    if (!BASE_MODULE_KINDS.includes(blueprint.kind as BaseModuleKind)) {
      return { ok: false, moduleId: null, reason: 'invalid_module_kind' };
    }
    const moduleId = `mod-${randomUUID()}`;
    try {
      await this.db.createBaseModule({
        module_id: moduleId,
        base_id: baseId,
        kind: blueprint.kind as BaseModuleKind,
        tier: 1,
        x: blueprint.x,
        y: blueprint.y,
        z: blueprint.z,
        yaw: 0,
        state_json: '{}',
        last_sim_ts: Date.now(),
      });
    } catch (err) {
      return { ok: false, moduleId: null, reason: (err as Error).message };
    }
    // The colony changed shape: fan out a durable `base_updated` so every
    // connected client re-syncs the base in real time.
    await this.broadcastBaseUpdated(baseId);
    return { ok: true, moduleId };
  }

  /** Take capped surplus cargo out of the hopper for a trading-post run. */
  private async loadDelegatedSurplusCargo(baseId: string): Promise<DelegationCargo | null> {
    const view = await this.readDelegatedHopper(baseId);
    if (view === null) return null;
    const cargo: DelegationCargo = {
      foodPacks: Math.min(view.hopper.foodPacks, CARGO_LOAD_CAPS.foodPacks),
      loxCylinders: Math.min(view.hopper.loxCylinders, CARGO_LOAD_CAPS.loxCylinders),
      metalKg: Math.min(view.hopper.metalKg, CARGO_LOAD_CAPS.metalKg),
      iceKg: Math.min(view.hopper.iceKg, CARGO_LOAD_CAPS.iceKg),
    };
    if (cargo.foodPacks + cargo.loxCylinders + cargo.metalKg + cargo.iceKg <= 0) return null;
    view.hopper.foodPacks -= cargo.foodPacks;
    view.hopper.loxCylinders -= cargo.loxCylinders;
    view.hopper.metalKg -= cargo.metalKg;
    view.hopper.iceKg -= cargo.iceKg;
    await this.db.updateBaseModule(view.row.module_id, { state_json: JSON.stringify(view.hopper) });
    return cargo;
  }

  /** Credit a delegated sale into the wallet (syncs a connected state). */
  private async creditDelegatedPlayer(playerId: string, credits: number): Promise<void> {
    if (!Number.isFinite(credits) || credits === 0) return;
    const updated = await this.db.adjustCredits(playerId, Math.round(credits));
    if (updated === null) return;
    const state = this.states.get(playerId);
    if (state !== undefined) state.credits = updated;
  }

  /** Batched delegated-extraction ledger credit (resource + commodity mirror). */
  private async ledgerDelegatedExtraction(
    playerId: string,
    resourceId: ResourceType,
    kg: number,
  ): Promise<void> {
    if (!(kg > 0)) return;
    const earned = Math.round(kg * RESOURCE_PRICES[resourceId]);
    const commodity = MarketEngine.commodityForLegacyResource(resourceId);
    await this.db.creditExtraction(
      playerId,
      { [resourceId]: kg },
      earned,
      commodity === undefined ? {} : { [commodity]: kg },
    );
    const player = await this.db.getPlayer(playerId);
    if (player === undefined) return;
    const state = this.states.get(playerId);
    if (state !== undefined) state.credits = player.credits;
  }

  /**
   * Spec 48 Phase 3: map one delegation engine event onto persistence,
   * durable broadcast and the activity feed. Order transitions update the
   * `delegated_orders` row and fan out a durable `delegation_updated` frame;
   * ledger/sale events move credits; activity events land in `activity_logs`
   * (the "While You Were Away" source).
   */
  private async handleDelegationEvent(event: DelegationEngineEvent): Promise<void> {
    switch (event.type) {
      case 'order_started':
      case 'order_phase':
      case 'order_paused':
      case 'order_restarted':
      case 'order_completed':
      case 'order_cancelled': {
        await this.timedDb(() =>
          this.db.updateDelegatedOrder(event.order.order.orderId, {
            status: event.order.status,
            progress: event.order.progress,
            updated_at: event.ts,
          }),
        );
        this.broadcastDurable({
          type: 'delegation_updated',
          delegation: this.delegationRowView(event.order),
        });
        break;
      }
      case 'mining_ledger':
        await this.ledgerDelegatedExtraction(event.playerId, event.resourceId, event.kg);
        break;
      case 'haul_sold':
        await this.creditDelegatedPlayer(event.playerId, event.creditsEarned);
        await this.timedDb(() =>
          this.db.appendActivityLog({
            player_id: event.playerId,
            base_id: event.baseId,
            event_type: 'HAUL_SOLD',
            summary:
              `Trading-post sale — ${event.cargo.foodPacks} food, ${event.cargo.loxCylinders} LOX, ` +
              `${event.cargo.metalKg.toFixed(1)} kg metal, ${event.cargo.iceKg.toFixed(1)} kg ice ` +
              `for ${event.creditsEarned} credits.`,
            delta_json: JSON.stringify({
              credits: event.creditsEarned,
              foodPacks: event.cargo.foodPacks,
              loxCylinders: event.cargo.loxCylinders,
              metalKg: event.cargo.metalKg,
              iceKg: event.cargo.iceKg,
            }),
            ts: event.ts,
          }),
        );
        break;
      case 'activity':
        await this.timedDb(() =>
          this.db.appendActivityLog({
            player_id: event.playerId,
            base_id: event.baseId,
            event_type: event.eventType,
            summary: event.summary,
            delta_json: JSON.stringify(event.delta),
            ts: event.ts,
          }),
        );
        break;
    }
  }

  /** Spec 48 §2.1: engine snapshot → `delegated_orders` row view for the wire. */
  private delegationRowView(snapshot: DelegationOrderSnapshot): Record<string, unknown> {
    return {
      order_id: snapshot.order.orderId,
      player_id: snapshot.order.playerId,
      unit_id: '',
      kind: snapshot.order.kind,
      params_json: JSON.stringify(snapshot.order),
      status: snapshot.status,
      phase: snapshot.phase,
      progress: snapshot.progress,
      mined_kg: snapshot.minedKg,
      created_at: snapshot.createdAtMs,
      updated_at: snapshot.updatedAtMs,
    };
  }

  /**
   * Spec 48 Phase 3: issue a delegation order.
   * `{ kind, base_id, target_resource?, target_amount_kg?, blueprint_queue?,
   * auto_repeat? }` — the player must own the referenced base. The order
   * persists as a `delegated_orders` row (PENDING → RUNNING on activation)
   * and the engine starts driving the avatar on the next tick.
   */
  private async handleDelegate(ws: WebSocket, payload: Record<string, unknown>): Promise<void> {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const state = this.states.get(playerId);
    if (state === undefined) return;

    const kind =
      payload.kind === 'MINE_REGOLITH' ||
      payload.kind === 'BUILD_OUT_BASE' ||
      payload.kind === 'HAUL_TO_TRADING_POST' ||
      payload.kind === 'MAINTAIN_BASE'
        ? payload.kind
        : undefined;
    if (kind === undefined) {
      this.sendError(
        ws,
        'bad_delegation',
        'kind must be MINE_REGOLITH, BUILD_OUT_BASE, HAUL_TO_TRADING_POST or MAINTAIN_BASE',
      );
      return;
    }
    const baseId = typeof payload.base_id === 'string' ? payload.base_id.trim() : '';
    if (baseId.length === 0) {
      this.sendError(ws, 'bad_delegation', 'base_id is required');
      return;
    }
    const baseRow = await this.db.getBase(baseId);
    if (baseRow === undefined) {
      this.sendError(ws, 'unknown_base', `no persistent base with id "${baseId}"`);
      return;
    }
    if (baseRow.owner_id !== playerId) {
      this.sendError(ws, 'not_base_owner', 'you can only delegate orders at your own base');
      return;
    }

    let targetResource: ResourceType | undefined;
    if (payload.target_resource !== undefined) {
      targetResource = asResourceType(payload.target_resource);
      if (targetResource === undefined) {
        this.sendError(
          ws,
          'bad_resource',
          `unknown target_resource: ${String(payload.target_resource)}`,
        );
        return;
      }
    }
    let targetAmountKg: number | undefined;
    if (payload.target_amount_kg !== undefined) {
      const amount = num(payload.target_amount_kg);
      if (amount === undefined || amount <= 0) {
        this.sendError(ws, 'bad_amount', 'target_amount_kg must be a finite number greater than 0');
        return;
      }
      targetAmountKg = Math.min(amount, DELEGATION_MAX_TARGET_KG);
    }

    let blueprintQueue: DelegationBlueprint[] | undefined;
    if (payload.blueprint_queue !== undefined) {
      if (!Array.isArray(payload.blueprint_queue) || payload.blueprint_queue.length === 0) {
        this.sendError(ws, 'bad_blueprint', 'blueprint_queue must be a non-empty array');
        return;
      }
      if (payload.blueprint_queue.length > 16) {
        this.sendError(ws, 'bad_blueprint', 'blueprint_queue exceeds the 16-module cap');
        return;
      }
      blueprintQueue = [];
      for (const entry of payload.blueprint_queue as unknown[]) {
        if (!isRecord(entry)) {
          this.sendError(ws, 'bad_blueprint', 'each blueprint entry must be an object');
          return;
        }
        const slotKind = typeof entry['kind'] === 'string' ? entry['kind'] : '';
        const slot = asVec3([entry['x'], entry['y'], entry['z']]);
        if (slotKind.length === 0 || slot === undefined) {
          this.sendError(ws, 'bad_blueprint', 'blueprint entries need kind + finite [x, y, z]');
          return;
        }
        blueprintQueue.push({ kind: slotKind, x: slot[0], y: slot[1], z: slot[2] });
      }
    }

    const autoRepeat = payload.auto_repeat === true;
    const orderId = randomUUID();
    const order: DelegationOrder = {
      orderId,
      playerId,
      kind,
      baseId,
      ...(targetResource !== undefined ? { targetResource } : {}),
      ...(targetAmountKg !== undefined ? { targetAmountKg } : {}),
      ...(blueprintQueue !== undefined ? { blueprintQueue } : {}),
      autoRepeat,
    };

    // Persist first (PENDING) so the engine's activation events have a row
    // to update; a rejected order lands CANCELLED instead of vanishing.
    const row = await this.db.createDelegatedOrder({
      order_id: orderId,
      player_id: playerId,
      unit_id: '',
      kind,
      params_json: JSON.stringify(order),
      status: 'PENDING',
      progress: 0,
    });

    const result = await this.delegation.issueOrder(order, state);
    if (!result.ok) {
      await this.db
        .updateDelegatedOrder(row.order_id, { status: 'CANCELLED', updated_at: Date.now() })
        .catch(() => undefined);
      this.sendError(ws, 'delegation_rejected', `order refused: ${result.reason}`);
      return;
    }
    this.send(ws, { type: 'delegation_issued', delegation: this.delegationRowView(result.order) });
  }

  /** Spec 48 Phase 3: cancel the player's open delegation order(s). */
  private handleDelegateCancel(ws: WebSocket): void {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    const cancelled = this.delegation.cancelPlayerOrders(playerId, 'player_cancelled');
    if (cancelled.length === 0) {
      this.sendError(ws, 'no_active_delegation', 'no open delegation order to cancel');
      return;
    }
    this.send(ws, {
      type: 'delegation_cancelled',
      player_id: playerId,
      cancelled_order_ids: cancelled.map((order) => order.order.orderId),
    });
  }

  /** Spec 48 §3.2: explicit [Take Manual Control] trigger. */
  private handleTakeManualControl(ws: WebSocket): void {
    const playerId = this.requirePlayerId(ws);
    if (playerId === null) return;
    if (!this.pauseDelegationForTakeover(ws, playerId)) {
      this.sendError(ws, 'no_active_delegation', 'no active delegation to take over');
    }
  }

  /**
   * Spec 48 Phase 3: pause the player's delegation for a manual takeover and
   * ack. Returns false when the player had nothing open (callers decide
   * whether that is an error — a plain MOVE with `manualOverride` is not).
   */
  private pauseDelegationForTakeover(ws: WebSocket, playerId: string): boolean {
    const paused = this.delegation.pausePlayerOrders(playerId);
    if (paused.length === 0) return false;
    this.send(ws, {
      type: 'delegation_paused',
      player_id: playerId,
      paused_order_ids: paused.map((order) => order.order.orderId),
    });
    return true;
  }

  /**
   * Spec 48 Phase 3: one bounded integration step of the delegation engine,
   * driven off the 20 Hz tick. The dt is wall-clock bounded so a hitched
   * tick never fast-forwards avatars; delegated motion reaches peers through
   * the delta broadcast below (the engine mutates `PlayerSimState` in place).
   */
  private delegationStepPass(): void {
    const now = Date.now();
    if (this.lastDelegationStepMs === 0) this.lastDelegationStepMs = now;
    const dtS = Math.min(Math.max((now - this.lastDelegationStepMs) / 1000, 0), 0.5);
    this.lastDelegationStepMs = now;
    void this.delegation.step(dtS).catch(() => undefined);
  }

  // -- shared-world views ------------------------------------------------------------

  /**
   * Tick pass: restore {@link VEIN_REGEN_PER_SECOND} units per vein for the
   * elapsed regen interval and broadcast a durable `vein_updated` for every
   * vein whose pool actually moved.
   */
  private regenerateVeinsPass(): void {
    const deltaS = VEIN_REGEN_INTERVAL_SECONDS;
    for (const vein of this.veins.values()) {
      if (vein.remaining >= vein.capacity) continue;
      const before = vein.remaining;
      vein.remaining = Math.min(vein.capacity, vein.remaining + vein.regenPerSecond * deltaS);
      if (vein.remaining !== before) {
        this.broadcastDurable({ type: 'vein_updated', vein: { ...vein } });
      }
    }
  }

  /** Tick pass: prune expired squad waypoints and tell the shard. */
  private expireWaypointsPass(): void {
    if (this.waypoints.size === 0) return;
    const now = Date.now();
    for (const [id, wp] of this.waypoints) {
      if (wp.expires_at > now) continue;
      this.waypoints.delete(id);
      this.broadcastDurable({ type: 'waypoint_expired', waypoint_id: id });
    }
  }

  /** Tick pass: drop resume tickets whose grace window has elapsed. */
  private expireResumeTicketsPass(): void {
    if (this.resumeTickets.size === 0) return;
    const now = Date.now();
    for (const [playerId, ticket] of this.resumeTickets) {
      if (ticket.expiresAt <= now) this.resumeTickets.delete(playerId);
    }
  }

  /** Snapshot of the authoritative vein registry (welcome frames, tests). */
  veinList(): VeinState[] {
    return [...this.veins.values()].map((v) => ({ ...v }));
  }

  /**
   * Spec 48 Phase 1: authoritative snapshot of every persistent player base
   * with its installed modules joined, oldest base first. The SQLite tables
   * are the source of truth (no in-memory mirror), so the snapshot is always
   * current — welcome frames, `base_updated` reloads and tests read through
   * here.
   */
  async listBaseViews(): Promise<PersistedBaseView[]> {
    return this.timedDb(async () => {
      const [bases, modules] = await Promise.all([
        this.db.listBases(),
        this.db.listBaseModules(),
      ]);
      const byBase = new Map<string, BaseModuleRow[]>();
      for (const mod of modules) {
        const bucket = byBase.get(mod.base_id);
        if (bucket === undefined) byBase.set(mod.base_id, [mod]);
        else bucket.push(mod);
      }
      return bases.map((base) => ({ base, modules: byBase.get(base.base_id) ?? [] }));
    });
  }

  /**
   * Spec 48 Phase 1: reload one base (with its modules) from the database
   * and fan out a durable `base_updated` frame so every connected client
   * re-syncs the colony in real time. Returns the reloaded view, or `null`
   * when the base no longer exists (nothing is broadcast for a ghost id).
   */
  async broadcastBaseUpdated(baseId: string): Promise<PersistedBaseView | null> {
    const view = await this.timedDb(async () => {
      const base = await this.db.getBase(baseId);
      if (base === undefined) return null;
      const modules = await this.db.listBaseModules(baseId);
      return { base, modules };
    });
    if (view === null) return null;
    this.broadcastDurable({ type: 'base_updated', base: view.base, modules: view.modules });
    return view;
  }

  /**
   * Spec 48 Phase 2: persist one macro-simulator telemetry event into the
   * `activity_logs` "While You Were Away" feed (Spec 48 §2.1).
   */
  private async persistSimActivity(event: SimActivityEvent): Promise<void> {
    await this.timedDb(() =>
      this.db.appendActivityLog({
        player_id: event.playerId,
        base_id: event.baseId,
        event_type: event.type,
        summary: event.summary,
        delta_json: JSON.stringify(event.delta),
        ts: event.ts,
      }),
    );
  }

  /** Live waypoints whose expiry has not passed yet. */
  activeWaypoints(now = Date.now()): ServerWaypoint[] {
    const out: ServerWaypoint[] = [];
    for (const wp of this.waypoints.values()) {
      if (wp.expires_at > now) out.push({ ...wp });
    }
    return out;
  }

  /** Monotonic durable-event sequence counter. */
  get durableSeq(): number {
    return this.eventSeq;
  }

  // -- market sync ---------------------------------------------------------------------------

  /** Periodic `market_sync` broadcast so idle terminals stay current. */
  private startMarketSync(): void {
    if (this.marketSyncTimer !== null || !(this.marketSyncSeconds > 0)) return;
    const intervalMs = this.marketSyncSeconds * 1000;
    this.marketSyncTimer = setInterval(() => {
      // Fire-and-forget: a failed sync must never kill the interval or the process.
      void this.broadcastMarketSync().catch(() => undefined);
    }, intervalMs);
  }

  /**
   * Pushes the current book to every connected client. `prices` carries the
   * station's ask and `sellPrices` its bid; `reserves` is the raw pool depth so
   * a terminal can render curve headroom.
   */
  async broadcastMarketSync(): Promise<void> {
    await this.timedDb(async () => {
      await this.market.syncReserves();
    });
    const snapshot = this.market.getMarketSnapshot();
    this.broadcast({
      type: 'market_sync',
      timestamp: snapshot.timestamp,
      prices: snapshot.prices,
      sell_prices: snapshot.sellPrices,
      base_prices: snapshot.basePrices,
      reserves: snapshot.reserves,
    });
  }

  // -- 20 Hz delta tick ---------------------------------------------------------------------

  private startTick(): void {
    this.tickTimer = setInterval(() => {
      // Spec 47 Phase 3: every tick is timed (p50/p95/p99 on /metrics); a
      // sustained p95 > 25 ms is the Tier 2 expansion trigger.
      const startedAtMs = performance.now();
      try {
        this.tick();
      } catch {
        /* a failing tick must never kill the process */
      } finally {
        this.lastTickAt = Date.now();
        this.metrics.observe(
          METRIC_NAMES.tickDurationMs,
          'Duration of one authoritative server tick in milliseconds.',
          TICK_DURATION_BUCKETS_MS,
          performance.now() - startedAtMs,
        );
        this.metrics.incCounter(METRIC_NAMES.ticksTotal, 'Authoritative ticks executed since boot.');
      }
    }, 1000 / TICK_RATE_HZ);
  }

  /**
   * Broadcasts only the fields that changed since the previous tick
   * (`{ id, ...changedFields }`), keeping 20 Hz traffic cheap.
   */
  private tick(): void {
    this.tickCount += 1;

    // Spec 48 Phase 3: delegated avatars integrate every tick — the delta
    // broadcast below republishes their motion exactly like manual movement.
    // Stepping runs even with zero clients connected (offline autonomy).
    this.delegationStepPass();

    // Spec 47 Phase 2: shared-world maintenance runs on cheap cadences even
    // with no clients connected (vein state is authoritative regardless).
    const regenEvery = Math.max(1, Math.round(VEIN_REGEN_INTERVAL_SECONDS * TICK_RATE_HZ));
    if (this.tickCount % regenEvery === 0) this.regenerateVeinsPass();
    if (this.tickCount % TICK_RATE_HZ === 0) {
      this.expireWaypointsPass();
      this.expireResumeTicketsPass();
    }

    if (this.clients.size === 0) return;

    const deltas: Array<Record<string, unknown>> = [];
    for (const [playerId, state] of this.states) {
      const current = this.snapshotFields(state);
      const previous = this.lastSent.get(playerId) ?? {};
      const changed: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(current)) {
        if (!Object.is(previous[key], value)) changed[key] = value;
      }
      if (Object.keys(changed).length > 0) {
        deltas.push({ id: playerId, ...changed });
        this.lastSent.set(playerId, current);
      }
    }

    if (deltas.length === 0) return;
    const frame: Outbound = { type: 'tick', t: Date.now(), players: deltas };

    // Spec 47 Phase 3: with interest management on (Tier 2), each viewer
    // receives only the deltas of peers inside its 500 m AOI (plus its own),
    // turning the O(N²) broadcast fan-out into O(N·neighbours).
    if (this.interestEnabled) {
      this.broadcastTickFiltered(frame, deltas);
      return;
    }
    this.broadcast(frame);
  }

  private snapshotFields(state: PlayerSimState): Record<string, unknown> {
    return {
      username: state.username,
      x: state.x,
      y: state.y,
      z: state.z,
      vx: state.vx,
      vy: state.vy,
      vz: state.vz,
      mode: state.mode,
      credits: state.credits,
      // Reference-compared in the delta loop: only a `SET_HERALDRY` (which
      // swaps the object) makes this field appear in a tick frame.
      heraldry: state.heraldry,
    };
  }

  // -- send helpers ----------------------------------------------------------------------------

  /**
   * Spec 47 Phase 2: broadcast a *durable* world event — stamped with the
   * monotonic `seq` counter and retained in the bounded replay ring so a
   * resuming client can request everything it missed (`RESUME { last_seq }`).
   * Tick deltas, market syncs and acks stay non-durable.
   */
  private broadcastDurable(message: Outbound, exceptPlayerId?: string): Outbound {
    this.eventSeq += 1;
    const stamped: Outbound = { ...message, seq: this.eventSeq };
    this.replayLog.push({ seq: this.eventSeq, frame: stamped });
    if (this.replayLog.length > REPLAY_LOG_LIMIT) this.replayLog.shift();
    this.broadcast(stamped, exceptPlayerId);
    return stamped;
  }

  /** Sends one JSON frame to a single client (no-op unless OPEN). */
  send(ws: WebSocket, message: Outbound): void {
    if (ws.readyState === WebSocket.OPEN) {
      const data = JSON.stringify(message);
      this.metrics.incCounter(
        METRIC_NAMES.wsBytesSent,
        'Total WebSocket payload bytes sent by the shard.',
        Buffer.byteLength(data),
      );
      ws.send(data);
    }
  }

  private sendError(ws: WebSocket, code: string, message: string): void {
    this.send(ws, { type: 'error', code, message });
  }

  /** Sends a JSON frame to every connected client (optionally skipping one). */
  broadcast(message: Outbound, exceptPlayerId?: string): void {
    if (this.clients.size === 0) return;
    const data = JSON.stringify(message);
    const bytes = Buffer.byteLength(data);
    let sentTo = 0;
    for (const [playerId, ws] of this.clients) {
      if (playerId === exceptPlayerId) continue;
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
        sentTo += 1;
      }
    }
    if (sentTo > 0) {
      this.metrics.incCounter(
        METRIC_NAMES.wsBytesSent,
        'Total WebSocket payload bytes sent by the shard.',
        bytes * sentTo,
      );
    }
  }

  // -- Spec 47 Phase 3 helpers -------------------------------------------------------

  /**
   * AOI-filtered 20 Hz tick fan-out: every viewer receives only the deltas
   * of peers inside its interest radius (its own delta always included).
   * Viewers whose filtered frame would be empty are skipped entirely.
   */
  private broadcastTickFiltered(frame: Outbound, deltas: Array<Record<string, unknown>>): void {
    for (const [playerId, ws] of this.clients) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const visible = this.interest.visibleSetTo(playerId);
      visible.add(playerId); // a client always sees itself
      let peerHits = 0;
      const filtered = deltas.filter((delta) => {
        const id = delta['id'];
        if (typeof id === 'string' && visible.has(id)) {
          if (id !== playerId) peerHits += 1;
          return true;
        }
        return false;
      });
      this.metrics.incCounter(
        METRIC_NAMES.interestPeersVisible,
        'Peer deltas delivered across viewers (interest-managed fan-out).',
        peerHits,
      );
      this.metrics.incCounter(
        METRIC_NAMES.interestPeersCulled,
        'Peer deltas culled per viewer by AOI filtering.',
        Math.max(0, deltas.length - filtered.length),
      );
      if (filtered.length === 0) continue;
      this.send(ws, filtered.length === deltas.length ? frame : { ...frame, players: filtered });
    }
  }

  /** Runs one DB-backed operation, observing its latency in seconds. */
  private async timedDb<T>(fn: () => Promise<T>): Promise<T> {
    const startedAtMs = performance.now();
    try {
      return await fn();
    } finally {
      this.metrics.observe(
        METRIC_NAMES.dbQuerySeconds,
        'Latency of shard DB query groups in seconds.',
        DB_LATENCY_BUCKETS_S,
        (performance.now() - startedAtMs) / 1000,
      );
    }
  }

  /** Pushes point-in-time gauges before a `/metrics` scrape or `/ready` probe. */
  private refreshMetricsGauges(): void {
    this.metrics.setGauge(
      METRIC_NAMES.playersConnected,
      'WebSocket clients currently connected to this shard.',
      this.clients.size,
    );
    this.metrics.setGauge(
      METRIC_NAMES.uptimeSeconds,
      'Seconds since this shard started (0 when stopped).',
      this.uptimeSeconds(),
    );
    const stats = this.interest.stats();
    this.metrics.setGauge(
      METRIC_NAMES.interestEnabled,
      '1 when 500 m grid AOI culling of the 20 Hz tick fan-out is active (Tier 2).',
      this.interestEnabled ? 1 : 0,
    );
    this.metrics.setGauge(
      METRIC_NAMES.interestEntities,
      'Player entities currently registered on the interest grid.',
      stats.entities,
    );
    this.metrics.setGauge(
      METRIC_NAMES.interestCells,
      'Non-empty 500 m interest grid cells currently allocated.',
      stats.cells,
    );
    this.metrics.setGauge(
      METRIC_NAMES.interestQueries,
      'AOI visibility queries served since boot.',
      stats.queries,
    );
  }
}

export default LunarServer;

/**
 * Lunar Frontier — Spec 47 Phase 3: spatial interest management & metrics.
 *
 * Two dependency-free, NullEngine-safe pieces shared by `LunarServer`:
 *
 *  1. {@link InterestManager} — an O(1)-per-move uniform grid (cell size =
 *     AOI radius, default 500 m) that answers "which peers are within my
 *     area of interest?" in O(neighbours) instead of the O(N) full-mesh
 *     scan. Because the cell edge equals the AOI radius, every point within
 *     `radiusM` of a viewer provably lands in the 3×3 ring of cells around
 *     it, so the ring scan plus an exact horizontal-distance check is both
 *     cheap and precise (peers in adjacent cells *outside* the radius are
 *     culled). Addressing uses the lateral plane (x, y); lunar Z-up altitude
 *     intentionally does not cull — a scout on a crater rim still "sees" a
 *     miner in the crater floor.
 *
 *  2. {@link ServerMetrics} — a minimal Prometheus text-format (0.0.4)
 *     registry: counters, gauges, and fixed-bucket histograms (p50/p95/p99
 *     are derived client-side via `histogram_quantile`). The Tier-2
 *     expansion triggers from the spec (>16 CCU, p95 tick > 25 ms,
 *     >50 KB/s/client) are all computable from these series.
 *
 * No DOM, canvas, WebGL, or Babylon.js imports: both classes run headless
 * under Node (verified by `scripts/smoke-spec47-phase3.ts`).
 */

// ---------------------------------------------------------------------------
// Spatial interest management
// ---------------------------------------------------------------------------

/** Spec 47 §2.2 Tier 2: AOI radius for the grid grid-cell culling. */
export const DEFAULT_INTEREST_RADIUS_M = 500;

/** One entity tracked on the interest grid (a connected player). */
export interface InterestEntity {
  playerId: string;
  /** World x (metres). */
  x: number;
  /** World y (metres). */
  y: number;
  /** Grid column of `floor(x / cellSizeM)`. */
  cellX: number;
  /** Grid row of `floor(y / cellSizeM)`. */
  cellY: number;
}

/** Cumulative AOI bookkeeping exposed to `/metrics`. */
export interface InterestStats {
  /** Entities currently registered on the grid. */
  entities: number;
  /** Non-empty grid cells currently allocated. */
  cells: number;
  /** Total `visibleTo()` queries served since boot/reset. */
  queries: number;
  /** Peer-hits returned visible across all queries. */
  visiblePeers: number;
  /** Peer-hits scanned in the ring but culled by exact distance. */
  culledPeers: number;
}

/**
 * Uniform-grid AOI registry. Entities are keyed by player id; positions are
 * refreshed every tick (or MOVE) with {@link upsert}, which only rehashes
 * when the entity crosses a cell boundary.
 */
export class InterestManager {
  /** Culling radius in metres. */
  readonly radiusM: number;
  /** Grid cell edge in metres (deliberately equal to `radiusM`). */
  readonly cellSizeM: number;

  private readonly entities = new Map<string, InterestEntity>();
  private readonly cells = new Map<string, Set<string>>();
  private queryCount = 0;
  private visiblePeerCount = 0;
  private culledPeerCount = 0;

  constructor(radiusM: number = DEFAULT_INTEREST_RADIUS_M) {
    if (!Number.isFinite(radiusM) || radiusM <= 0) {
      throw new RangeError(`InterestManager: radiusM must be a finite positive number, got ${radiusM}`);
    }
    this.radiusM = radiusM;
    this.cellSizeM = radiusM;
  }

  // -- registry --------------------------------------------------------------

  /** Insert or refresh an entity. Cheap on intra-cell moves. */
  upsert(playerId: string, x: number, y: number): void {
    const cellX = Math.floor(x / this.cellSizeM);
    const cellY = Math.floor(y / this.cellSizeM);
    const existing = this.entities.get(playerId);
    if (existing !== undefined) {
      if (existing.cellX === cellX && existing.cellY === cellY) {
        // Stayed in the same cell — refresh the point, no rehash needed.
        existing.x = x;
        existing.y = y;
        return;
      }
      this.detachCell(existing);
    }
    const entity: InterestEntity = { playerId, x, y, cellX, cellY };
    this.entities.set(playerId, entity);
    this.attachCell(entity);
  }

  /** Alias for {@link upsert} reading better at movement hot paths. */
  move(playerId: string, x: number, y: number): void {
    this.upsert(playerId, x, y);
  }

  /** Removes an entity; returns whether it existed. */
  remove(playerId: string): boolean {
    const entity = this.entities.get(playerId);
    if (entity === undefined) return false;
    this.detachCell(entity);
    this.entities.delete(playerId);
    return true;
  }

  has(playerId: string): boolean {
    return this.entities.get(playerId) !== undefined;
  }

  /** Live position of an entity, or `undefined` when unregistered. */
  positionOf(playerId: string): { x: number; y: number } | undefined {
    const entity = this.entities.get(playerId);
    if (entity === undefined) return undefined;
    return { x: entity.x, y: entity.y };
  }

  /** Entities registered on the grid. */
  get size(): number {
    return this.entities.size;
  }

  /** Non-empty cells currently allocated (grows/shrinks with occupancy). */
  get cellCount(): number {
    return this.cells.size;
  }

  /** Drops every entity (keeps cumulative stats). */
  clear(): void {
    this.entities.clear();
    this.cells.clear();
  }

  // -- queries ---------------------------------------------------------------

  /**
   * Ids of every *other* entity within `radiusM` (horizontal Euclidean
   * distance) of the viewer. The viewer must itself be registered; an
   * unregistered viewer sees nobody (returns `[]`).
   */
  visibleTo(playerId: string): string[] {
    this.queryCount += 1;
    const viewer = this.entities.get(playerId);
    if (viewer === undefined) return [];

    const out: string[] = [];
    const radiusSq = this.radiusM * this.radiusM;
    let scanned = 0;
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = this.cells.get(this.cellKey(viewer.cellX + dx, viewer.cellY + dy));
        if (bucket === undefined) continue;
        for (const id of bucket) {
          if (id === playerId) continue;
          const peer = this.entities.get(id);
          if (peer === undefined) continue;
          scanned += 1;
          const ox = peer.x - viewer.x;
          const oy = peer.y - viewer.y;
          if (ox * ox + oy * oy <= radiusSq) out.push(id);
        }
      }
    }
    this.visiblePeerCount += out.length;
    this.culledPeerCount += Math.max(0, scanned - out.length);
    return out;
  }

  /** {@link visibleTo} as a Set for O(1) membership tests during fan-out. */
  visibleSetTo(playerId: string): Set<string> {
    return new Set(this.visibleTo(playerId));
  }

  /** Snapshot of the AOI bookkeeping (metrics gauges/counters). */
  stats(): InterestStats {
    return {
      entities: this.entities.size,
      cells: this.cells.size,
      queries: this.queryCount,
      visiblePeers: this.visiblePeerCount,
      culledPeers: this.culledPeerCount,
    };
  }

  /** Resets the cumulative query/visible/culled counters (tests). */
  resetInterestStats(): void {
    this.queryCount = 0;
    this.visiblePeerCount = 0;
    this.culledPeerCount = 0;
  }

  // -- grid internals ----------------------------------------------------------

  private cellKey(cellX: number, cellY: number): string {
    return `${cellX},${cellY}`;
  }

  private attachCell(entity: InterestEntity): void {
    const key = this.cellKey(entity.cellX, entity.cellY);
    let bucket = this.cells.get(key);
    if (bucket === undefined) {
      bucket = new Set<string>();
      this.cells.set(key, bucket);
    }
    bucket.add(entity.playerId);
  }

  private detachCell(entity: InterestEntity): void {
    const key = this.cellKey(entity.cellX, entity.cellY);
    const bucket = this.cells.get(key);
    if (bucket === undefined) return;
    bucket.delete(entity.playerId);
    if (bucket.size === 0) this.cells.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Prometheus metrics (text exposition format 0.0.4)
// ---------------------------------------------------------------------------

/** Content type for the `/metrics` exposition. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

type MetricKind = 'counter' | 'gauge' | 'histogram';

interface HistogramSeries {
  /** Upper bounds, ascending. Cumulative counts derived at render time. */
  buckets: number[];
  /** Per-bucket hit counts (bucket i counted when value <= buckets[i]). */
  hits: number[];
  sum: number;
  count: number;
}

interface MetricSeries {
  kind: MetricKind;
  help: string;
  /** Current value for counters/gauges. */
  value: number;
  histogram?: HistogramSeries;
}

/** Renders a Prometheus-safe number (integers plain, floats to 6 digits). */
function fmt(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toPrecision(6)));
}

/**
 * Minimal Prometheus registry: lazily-registered counters, gauges and
 * fixed-bucket histograms, rendered in text format 0.0.4. Intentionally
 * dependency-free (no `prom-client`) — the shard exports a handful of
 * series and the spec's Tier-2 thresholds only need quantiles
 * (`histogram_quantile` over `_bucket`) and rates (`rate()` over counters).
 */
export class ServerMetrics {
  private readonly series = new Map<string, MetricSeries>();

  /** Adds `value` (>= 0) to a monotonic counter. */
  incCounter(name: string, help: string, value = 1): void {
    const s = this.register(name, 'counter', help);
    s.value += Math.max(0, value);
  }

  /** Sets a gauge to an absolute value. */
  setGauge(name: string, help: string, value: number): void {
    const s = this.register(name, 'gauge', help);
    s.value = value;
  }

  /** Records one histogram observation against fixed upper bounds. */
  observe(name: string, help: string, buckets: readonly number[], value: number): void {
    let s = this.register(name, 'histogram', help);
    if (s.histogram === undefined) {
      const hist: HistogramSeries = {
        buckets: [...buckets].sort((a, b) => a - b),
        hits: new Array<number>(buckets.length).fill(0),
        sum: 0,
        count: 0,
      };
      s.histogram = hist;
      s = this.series.get(name) ?? s;
    }
    const hist = s.histogram;
    if (hist === undefined) return;
    hist.count += 1;
    hist.sum += value;
    // Store into the FIRST bucket whose bound covers the value; cumulative
    // counts are derived at render time (Prometheus `_bucket` semantics).
    for (let i = 0; i < hist.buckets.length; i += 1) {
      const bound = hist.buckets[i];
      if (bound !== undefined && value <= bound) {
        hist.hits[i] = (hist.hits[i] ?? 0) + 1;
        break;
      }
    }
  }

  /** Current counter/gauge value (0 when unregistered). Test/testability aid. */
  valueOf(name: string): number {
    return this.series.get(name)?.value ?? 0;
  }

  /** Registered metric names (tests). */
  metricNames(): string[] {
    return [...this.series.keys()];
  }

  /** Full Prometheus text exposition (0.0.4). */
  render(): string {
    const lines: string[] = [];
    for (const [name, s] of this.series) {
      lines.push(`# HELP ${name} ${s.help}`);
      lines.push(`# TYPE ${name} ${s.kind}`);
      const hist = s.histogram;
      if (hist !== undefined) {
        let cumulative = 0;
        for (const [i, bound] of hist.buckets.entries()) {
          cumulative += hist.hits[i] ?? 0;
          lines.push(`${name}_bucket{le="${fmt(bound)}"} ${cumulative}`);
        }
        lines.push(`${name}_bucket{le="+Inf"} ${hist.count}`);
        lines.push(`${name}_sum ${fmt(hist.sum)}`);
        lines.push(`${name}_count ${hist.count}`);
      } else {
        lines.push(`${name} ${fmt(s.value)}`);
      }
    }
    return `${lines.join('\n')}\n`;
  }

  private register(name: string, kind: MetricKind, help: string): MetricSeries {
    let s = this.series.get(name);
    if (s === undefined) {
      s = { kind, help, value: 0 };
      this.series.set(name, s);
      return s;
    }
    if (s.kind !== kind) {
      throw new Error(`ServerMetrics: metric "${name}" already registered as ${s.kind}, not ${kind}`);
    }
    return s;
  }
}

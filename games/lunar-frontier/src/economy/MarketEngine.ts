/**
 * Lunar Frontier — Phase 8a station market engine (spec 13 §4).
 *
 * A constant-product-ish bonding curve over per-commodity liquidity pools,
 * server-authoritative and SQLite-backed. Six commodities trade with the
 * station ("STATION_EXCHANGE") as the virtual counterparty:
 *
 *   REGOLITH 5 · BASALT 15 · TITANIUM 45 · ILMENITE 75 · WATER_ICE 120 · HELIUM3 500
 *
 * Spot price (spec 13 §4):
 *
 *   P(c) = P0(c) * clamp(1 + 0.5 * (R_base - R_cur) / R_base, 0.2, 5.0)
 *
 * Buying draws down the station reserve, pushing R_cur down and the spot price
 * UP; selling supplies the station, pushing R_cur up and the price DOWN. The
 * clamp keeps price within [20%, 500%] of base no matter how far a pool is
 * drained or flooded.
 *
 * Slippage / execution model — the important subtlety: a market order is NOT
 * filled at the pre-trade spot price. Each unit fills at the curve's marginal
 * price *for that unit*, so the fill cost is the integral of the curve across
 * the order. It uses the taker convention: the first traded unit sees the pool
 * already moved by one, so unit n of a buy sees reserve (R - 1 - n) and unit n
 * of a sell sees (R + 1 + n). Two reasons:
 *
 *   1. every order crosses a real spread — including a 1 kg order, which under
 *      a pre-trade convention would buy and sell at an identical price; and
 *   2. `getMarketSnapshot().prices[c]` is exactly what a 1 kg buy costs, so the
 *      quoted book can never disagree with the fill it produces.
 *
 * Buying therefore always costs MORE than `amount * spot`, and selling always
 * pays LESS. Quoting via `getPrice` is indicative; `quoteOrder` is what fills.
 *
 * Note on precision: unit prices keep 6 decimals, totals keep 2. On a 5-credit
 * commodity with a deep pool the whole spread is ~0.006 cr/kg, so rounding unit
 * prices to cents would collapse bid and ask onto the same number.
 *
 * The integral is computed in closed form (arithmetic series) while the order
 * stays inside the price band, so a 1 kg order and a 100 000 kg order cost the
 * same CPU:
 *
 *   sum_{n=0}^{N-1} (R - n) = N*R - N(N-1)/2        (buy: price rises)
 *   sum_{n=0}^{N-1} (R + n) = N*R + N(N-1)/2        (sell: price falls)
 *
 * Atomicity: `executeTrade` re-reads the pool, prices against that exact
 * reserve, and commits through `DatabaseManager.recordTrade`, which compare-
 * and-swaps the pool row. A concurrent trade that moved the pool first makes
 * this one throw `reserve_changed` rather than fill at a stale price; the
 * caller reprices and retries (bounded, `retryLimit`).
 *
 * Usage:
 *   const market = new MarketEngine();
 *   await market.initialize(db);                 // seeds pools, idempotent
 *   await market.quoteOrder('HELIUM3', 10, true) // -> { totalCredits, ... }
 *   await market.executeTrade('p1', 'HELIUM3', 10, true, db)
 *   market.getMarketSnapshot()                   // -> { prices, reserves }
 */

import {
  DatabaseManager,
  STATION_ID,
  TradeError,
  type MarketReserveRow,
  type MarketTradeResult,
  type ResourceUpdate,
} from '../database';

// ---------------------------------------------------------------------------
// Commodity catalogue
// ---------------------------------------------------------------------------

/** Every commodity the station quotes. */
export type Commodity =
  | 'REGOLITH'
  | 'BASALT'
  | 'TITANIUM'
  | 'ILMENITE'
  | 'WATER_ICE'
  | 'HELIUM3';

export const COMMODITIES: readonly Commodity[] = [
  'REGOLITH',
  'BASALT',
  'TITANIUM',
  'ILMENITE',
  'WATER_ICE',
  'HELIUM3',
];

/** Spec 13 §4 base prices P0, credits per kg. */
export const BASE_PRICES: Record<Commodity, number> = {
  REGOLITH: 5,
  BASALT: 15,
  TITANIUM: 45,
  ILMENITE: 75,
  WATER_ICE: 120,
  HELIUM3: 500,
};

/**
 * Starting liquidity pool per commodity (kg). Chosen roughly inversely to
 * scarcity — the station stockpiles cheap bulk fill and holds little He-3 —
 * so a fresh server opens every commodity exactly at its base price.
 */
export const BASELINE_RESERVES: Record<Commodity, number> = {
  REGOLITH: 100_000,
  BASALT: 40_000,
  TITANIUM: 12_000,
  ILMENITE: 8_000,
  WATER_ICE: 5_000,
  HELIUM3: 1_000,
};

/** Price floor / ceiling as multiples of base (spec 13 §4: 20% .. 500%). */
export const PRICE_FLOOR_MULTIPLIER = 0.2;
export const PRICE_CEILING_MULTIPLIER = 5.0;

/** Curve slope coefficient: 0.5 per spec (max +/-50% swing per full pool). */
export const PRICE_ELASTICITY = 0.5;

/** Hard cap on units per market order — keeps a fat-finger order from moving
 *  the whole curve and bounds per-frame DB work. */
export const MAX_TRADE_AMOUNT = 50_000;

/** Bounded repricing retries when the pool moves under a trade. */
export const TRADE_RETRY_LIMIT = 4;

/**
 * Which legacy `resources` column mirrors a commodity, when one exists.
 * BASALT / TITANIUM / ILMENITE have no legacy column and live only in the
 * Phase 8a `inventory` ledger.
 */
export const LEGACY_RESOURCE_COLUMNS: Partial<Record<Commodity, keyof ResourceUpdate>> = {
  REGOLITH: 'regolith',
  WATER_ICE: 'water_ice',
  HELIUM3: 'helium3',
};

// ---------------------------------------------------------------------------
// Spec 36 §3 Phase 5: fenced-volatile cargo → liquidity mapping
// ---------------------------------------------------------------------------

/**
 * Moon-volatile container ids — mirrors `HeistMoonCargoType` in
 * `quests/TrainHeistDirector.ts` by value. The market keeps zero shared
 * imports with the heist director (and, in turn, the browser bundle never
 * pulls this file's sqlite3-backed persistence layer through the mapping).
 */
export type FencedVolatileCargoType = 'WATER_CRYO_CELL' | 'LOX_CYLINDER' | 'HE3_FLASK';

export interface FencedVolatileMapping {
  cargoType: FencedVolatileCargoType;
  /** Pool the vessel's mass melts into on intake, or null when unlisted. */
  commodity: Commodity | null;
  /** Full-container mass (kg) deposited per unit (Spec 36 §3.1 table). */
  kgPerUnit: number;
}

/**
 * Where each fenced volatile's physical mass goes at the trading post.
 * Water cryo-cells melt into WATER_ICE, He-3 flasks bank into HELIUM3.
 * LOX cylinders are still fenced for credit value (950 cr) but the six-line
 * station board carries no OXYGEN commodity, so their mass never enters a
 * price-bearing pool — value-only intake, documented rather than fudged.
 */
export const FENCED_VOLATILE_MAPPINGS: readonly FencedVolatileMapping[] = [
  { cargoType: 'WATER_CRYO_CELL', commodity: 'WATER_ICE', kgPerUnit: 10 },
  { cargoType: 'LOX_CYLINDER', commodity: null, kgPerUnit: 8 },
  { cargoType: 'HE3_FLASK', commodity: 'HELIUM3', kgPerUnit: 4 },
];

/** Counts of each fenced container type (NaN/negative reads 0). */
export interface FencedCargoCounts {
  waterCryoCells?: number;
  loxCylinders?: number;
  he3Flasks?: number;
}

/**
 * Pool deposits (kg per commodity) generated by a set of fenced-cargo
 * counts. Pure — no DB, no instance state — so it is safe to call from
 * either side of the network boundary (the client mirror in `ClientApp`
 * keeps the same arithmetic in local literals).
 */
export function fencedVolatilePoolDeposits(
  counts: FencedCargoCounts,
): Partial<Record<Commodity, number>> {
  const countOf = (value: number | undefined): number =>
    Number.isFinite(value) && (value as number) > 0 ? (value as number) : 0;
  const perType: Record<FencedVolatileCargoType, number> = {
    WATER_CRYO_CELL: countOf(counts.waterCryoCells),
    LOX_CYLINDER: countOf(counts.loxCylinders),
    HE3_FLASK: countOf(counts.he3Flasks),
  };
  const deposits: Partial<Record<Commodity, number>> = {};
  for (const mapping of FENCED_VOLATILE_MAPPINGS) {
    if (mapping.commodity === null) continue;
    const kg = perType[mapping.cargoType] * mapping.kgPerUnit;
    if (kg > 0) deposits[mapping.commodity] = (deposits[mapping.commodity] ?? 0) + kg;
  }
  return deposits;
}

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface PriceQuote {
  commodity: Commodity;
  isBuy: boolean;
  /** Units the order would move. */
  amount: number;
  /** Indicative spot price for a marginal unit at the current reserve. */
  spotPrice: number;
  /** Average unit price across the whole order (total / amount). */
  averagePrice: number;
  /** First unit's marginal price. */
  firstUnitPrice: number;
  /** Last unit's marginal price (worst price the order touches). */
  lastUnitPrice: number;
  /** Credits to pay (buy) or receive (sell), rounded to 2dp. */
  totalCredits: number;
  reserveBefore: number;
  reserveAfter: number;
  /** Fractional slippage vs. filling everything at spot (0 when amount ~ 0). */
  priceImpact: number;
}

export interface MarketSnapshot {
  /** Indicative buy price per commodity (what the station asks). */
  prices: Record<string, number>;
  /** Live reserve per commodity. */
  reserves: Record<string, number>;
  /** Base price per commodity, so clients can render a P0 reference line. */
  basePrices: Record<string, number>;
  /** Live sell price per commodity (what the station bids). */
  sellPrices: Record<string, number>;
  timestamp: number;
}

export interface MarketEngineOptions {
  /** Override base prices (tests / reskins). */
  basePrices?: Partial<Record<Commodity, number>>;
  /** Override baseline reserves used when seeding pools. */
  baselineReserves?: Partial<Record<Commodity, number>>;
  /** Override the price band. */
  floorMultiplier?: number;
  ceilingMultiplier?: number;
  /** Curve elasticity (spec default 0.5). */
  elasticity?: number;
  /** Bounded repricing retries per executeTrade. */
  retryLimit?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Trade-id factory. */
  idFactory?: () => string;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Unit prices keep 6 decimals while money keeps 2.
 *
 * This is not cosmetic. On a 5-credit commodity with a deep pool the entire
 * buy/sell spread is ~0.006 credits per kg, so a 2-decimal unit price rounds
 * BOTH sides to the same number and the terminal renders a market with no
 * spread at all. The totals (the money that actually moves) stay in cents.
 */
function roundPrice(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

// ---------------------------------------------------------------------------
// MarketEngine
// ---------------------------------------------------------------------------

export class MarketEngine {
  /** Live reserve per commodity (mirror of `market_reserves`, refreshed by sync). */
  private reserves = new Map<Commodity, number>();
  private baseline = new Map<Commodity, number>();

  private readonly basePrice = new Map<Commodity, number>();
  private readonly floorMult: number;
  private readonly ceilingMult: number;
  private readonly elasticity: number;
  private readonly retryLimit: number;
  private readonly now: () => number;
  private readonly makeId: () => string;

  /** The manager `executeTrade` commits against (may be per-call instead). */
  private db: DatabaseManager | null = null;
  private initialized = false;
  private disposed = false;

  /** Monotonic counter so retries never reuse a trade id. */
  private tradeSeq = 0;

  constructor(options: MarketEngineOptions = {}) {
    for (const commodity of COMMODITIES) {
      const price = options.basePrices?.[commodity] ?? BASE_PRICES[commodity];
      if (!(price > 0)) throw new Error(`MarketEngine: base price for ${commodity} must be > 0`);
      this.basePrice.set(commodity, price);
      const base = options.baselineReserves?.[commodity] ?? BASELINE_RESERVES[commodity];
      if (!(base > 0)) throw new Error(`MarketEngine: baseline reserve for ${commodity} must be > 0`);
      this.baseline.set(commodity, base);
      this.reserves.set(commodity, base);
    }
    this.floorMult = options.floorMultiplier ?? PRICE_FLOOR_MULTIPLIER;
    this.ceilingMult = options.ceilingMultiplier ?? PRICE_CEILING_MULTIPLIER;
    if (!(this.ceilingMult > this.floorMult)) {
      throw new Error('MarketEngine: ceiling multiplier must exceed floor multiplier');
    }
    this.elasticity = options.elasticity ?? PRICE_ELASTICITY;
    this.retryLimit = options.retryLimit ?? TRADE_RETRY_LIMIT;
    this.now = options.now ?? (() => Date.now());
    this.makeId = options.idFactory ?? (() => `tx-${this.now().toString(36)}-${(++this.tradeSeq).toString(36)}`);
  }

  // -- lifecycle ---------------------------------------------------------------

  /**
   * Attaches the persistence layer and idempotently seeds the liquidity pools,
   * then loads live reserves and backfills pre-market ore into `inventory`.
   * Safe to call again to reload state from disk.
   */
  async initialize(db: DatabaseManager): Promise<this> {
    this.assertAlive();
    this.db = db;
    await db.seedMarketReserves(
      COMMODITIES.map((commodity) => ({ commodity, baseline: this.baseline.get(commodity) as number })),
    );
    await db.backfillInventoryFromResources(LEGACY_RESOURCE_COLUMNS);
    await this.syncReserves();
    this.initialized = true;
    return this;
  }

  /** Reload live reserves from the database (multi-server / out-of-band writes). */
  async syncReserves(): Promise<void> {
    this.assertAlive();
    if (this.db === null) return;
    const rows: MarketReserveRow[] = await this.db.listMarketReserves();
    for (const row of rows) {
      const commodity = row.commodity as Commodity;
      if (!COMMODITIES.includes(commodity)) continue;
      this.reserves.set(commodity, row.reserve);
      // Trust the persisted baseline once persisted (allows tuned live servers).
      this.baseline.set(commodity, row.baseline_reserve);
    }
  }

  /** Releases the DB reference. Idempotent; engine refuses work afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.db = null;
    this.initialized = false;
    this.reserves.clear();
  }

  isInitialized(): boolean {
    return this.initialized && !this.disposed;
  }

  // -- catalogue ---------------------------------------------------------------

  /** Base price P0 for a commodity. Throws for unknown ids. */
  basePriceOf(commodity: Commodity): number {
    const price = this.basePrice.get(commodity);
    if (price === undefined) throw new Error(`MarketEngine: unknown commodity "${commodity}"`);
    return price;
  }

  /** Live reserve for a commodity (falls back to baseline if unseeded). */
  reserveOf(commodity: Commodity): number {
    if (!COMMODITIES.includes(commodity)) throw new Error(`MarketEngine: unknown commodity "${commodity}"`);
    return this.reserves.get(commodity) ?? (this.baseline.get(commodity) as number);
  }

  /** Baseline reserve (the curve denominator) for a commodity. */
  baselineOf(commodity: Commodity): number {
    if (!COMMODITIES.includes(commodity)) throw new Error(`MarketEngine: unknown commodity "${commodity}"`);
    return this.baseline.get(commodity) as number;
  }

  /** Case/alias-tolerant commodity resolution; `undefined` for non-commodities. */
  static normalizeCommodity(value: unknown): Commodity | undefined {
    if (typeof value !== 'string') return undefined;
    const upper = value.trim().toUpperCase();
    // Accept the world generator's spellings alongside the market's.
    const aliases: Record<string, Commodity> = {
      HELIUM_3: 'HELIUM3',
      HE3: 'HELIUM3',
      ICE: 'WATER_ICE',
      WATER: 'WATER_ICE',
      TITANIUM_ORE: 'TITANIUM',
    };
    const candidate = aliases[upper] ?? upper;
    return COMMODITIES.includes(candidate as Commodity) ? (candidate as Commodity) : undefined;
  }

  /**
   * Reverse of {@link LEGACY_RESOURCE_COLUMNS}: which tradable commodity (if
   * any) a legacy `resources` column feeds, so MINE can credit both ledgers.
   */
  static commodityForLegacyResource(column: string): Commodity | undefined {
    for (const [commodity, legacy] of Object.entries(LEGACY_RESOURCE_COLUMNS)) {
      if (legacy === column) return commodity as Commodity;
    }
    return undefined;
  }

  // -- pricing -----------------------------------------------------------------

  /**
   * Spec 13 §4 spot price at a given reserve — the price of a *marginal* unit.
   * `reserve` defaults to the live pool.
   */
  spotPrice(commodity: Commodity, reserve: number = this.reserveOf(commodity)): number {
    const base = this.basePriceOf(commodity);
    const baselineReserve = this.baselineOf(commodity);
    const raw = 1 + this.elasticity * ((baselineReserve - reserve) / baselineReserve);
    return base * Math.min(this.ceilingMult, Math.max(this.floorMult, raw));
  }

  /**
   * Indicative price for `amount` units. When `amount` is supplied the average
   * marginal fill is returned (that is the honest per-unit cost of the order);
   * otherwise the plain spot price.
   *
   * Buy quotes come in ABOVE sell quotes for the same size — that spread is
   * the curve doing its job, not a fee.
   */
  getPrice(commodity: Commodity, isBuy: boolean, amount = 1): number {
    this.assertAlive();
    const resolved = MarketEngine.normalizeCommodity(commodity) ?? commodity;
    if (amount <= 0) return this.spotPrice(resolved);
    return this.quoteOrder(resolved, amount, isBuy).averagePrice;
  }

  /**
   * Full execution quote. Uses the closed-form marginal series so the total is
   * exactly what `executeTrade` will commit for the same reserve.
   */
  quoteOrder(commodity: Commodity, amount: number, isBuy: boolean): PriceQuote {
    this.assertAlive();
    const resolved = MarketEngine.normalizeCommodity(commodity) ?? commodity;
    if (!(amount > 0)) throw new TradeError('bad_amount', `amount must be > 0 (got ${amount})`);
    if (!Number.isFinite(amount)) throw new TradeError('bad_amount', 'amount must be finite');

    const reserveBefore = this.reserveOf(resolved);
    const reserveAfter = isBuy ? reserveBefore - amount : reserveBefore + amount;

    // Execution convention: the taker pays the price *after* its own first
    // unit moves the pool — a buy's unit n trades at (R - 1 - n), a sell's at
    // (R + 1 + n). Two consequences, both intended:
    //
    //   1. every order size (down to 1 kg) crosses a real bid/ask spread, and
    //   2. `getMarketSnapshot().prices[c]` is exactly what a 1 kg buy costs, so
    //      the terminal can never quote a price the fill then disagrees with.
    //
    // Filling at the pre-trade reserve instead would quote buys and sells
    // identically at amount=1 and desynchronise the book from the tape.
    const firstTradeReserve = isBuy ? reserveBefore - 1 : reserveBefore + 1;
    const credits = this.curveIntegral(resolved, firstTradeReserve, amount, isBuy);

    const firstUnitPrice = this.spotPrice(resolved, firstTradeReserve);
    const lastUnitPrice = this.spotPrice(
      resolved,
      isBuy ? firstTradeReserve - (amount - 1) : firstTradeReserve + (amount - 1),
    );
    const spotTotal = firstUnitPrice * amount;

    return {
      commodity: resolved,
      isBuy,
      amount,
      spotPrice: roundPrice(firstUnitPrice),
      averagePrice: roundPrice(credits / amount),
      firstUnitPrice: roundPrice(firstUnitPrice),
      lastUnitPrice: roundPrice(lastUnitPrice),
      totalCredits: round2(credits),
      reserveBefore,
      reserveAfter,
      // Slippage vs. filling the whole order at today's spot — 0 for a 1 kg
      // order, positive for both buys and sells as impact bites.
      priceImpact: spotTotal > 0 ? (credits - spotTotal) / spotTotal : 0,
    };
  }

  /**
   * Sum of the clamped curve across `amount` units, in credits: the exact cost
   * of walking the order one unit at a time, where unit n trades at reserve
   * (R - n) for a buy and (R + n) for a sell.
   *
   * Because the curve is affine in reserve, unit price is LINEAR in n, so an
   * order that stays inside the [floor, ceiling] band is an arithmetic
   * progression and sums in closed form — the path every realistic order takes.
   *
   * Once a band binds, the progression kinks. Rather than solving the kink
   * analytically (easy to get off by one), the clamped path walks units
   * directly: exact by construction, and cheap enough because binding requires
   * draining/flooding ~80% of a pool, which the per-order cap makes rare.
   */
  private curveIntegral(
    commodity: Commodity,
    reserveStart: number,
    amount: number,
    isBuy: boolean,
  ): number {
    const base = this.basePriceOf(commodity);
    const baselineReserve = this.baselineOf(commodity);
    const e = this.elasticity;
    const floor = base * this.floorMult;
    const ceiling = base * this.ceilingMult;

    // Unit n's price, unclamped: affine in n (slope sign fixed by side).
    const slope = (isBuy ? e : -e) * (base / baselineReserve);
    const intercept = base * (1 + e * ((baselineReserve - reserveStart) / baselineReserve));
    const priceAt = (n: number): number => intercept + slope * n;

    const p0 = priceAt(0);
    const pLast = priceAt(amount - 1);

    // In-band fast path: arithmetic progression over n = 0 .. amount-1.
    if (p0 >= floor && p0 <= ceiling && pLast >= floor && pLast <= ceiling) {
      return ((p0 + pLast) / 2) * amount;
    }

    // Band binds somewhere: sum each unit at its clamped price.
    let total = 0;
    for (let n = 0; n < amount; n++) {
      const p = priceAt(n);
      total += p < floor ? floor : p > ceiling ? ceiling : p;
    }
    return total;
  }

  // -- execution ---------------------------------------------------------------

  /**
   * Executes a market order against the station and commits it atomically.
   *
   * Returns the fill receipt; throws `TradeError` with a machine-readable
   * `code` on rejection (`insufficient_credits`, `insufficient_inventory`,
   * `bad_amount`, `unknown_commodity`, `unknown_player`). `reserve_changed`
   * retried up to `retryLimit` times before propagating.
   */
  async executeTrade(
    playerId: string,
    commodity: Commodity,
    amount: number,
    isBuy: boolean,
    db: DatabaseManager = this.db as DatabaseManager,
  ): Promise<MarketTradeResult & { quote: PriceQuote }> {
    this.assertAlive();
    if (db === null || db === undefined) {
      throw new Error('MarketEngine.executeTrade: no DatabaseManager available — call initialize(db) first');
    }
    if (typeof playerId !== 'string' || playerId.length === 0) {
      throw new TradeError('unknown_player', 'playerId is required');
    }
    const resolved = MarketEngine.normalizeCommodity(commodity) ?? commodity;
    if (!COMMODITIES.includes(resolved)) {
      throw new TradeError('unknown_commodity', `not a tradable commodity: "${String(commodity)}"`);
    }
    if (!(amount > 0) || !Number.isFinite(amount)) {
      throw new TradeError('bad_amount', `amount must be a finite number > 0 (got ${String(amount)})`);
    }
    if (amount > MAX_TRADE_AMOUNT) {
      throw new TradeError(
        'bad_amount',
        `order size ${amount} exceeds the per-order cap of ${MAX_TRADE_AMOUNT} kg`,
      );
    }

    let attempts = 0;
    for (;;) {
      attempts++;
      // Always price against the freshest pool we can see.
      await this.syncReserves();
      const quote = this.quoteOrder(resolved, amount, isBuy);

      if (isBuy) {
        const player = await db.getPlayer(playerId);
        if (!player) throw new TradeError('unknown_player', `player "${playerId}" not found`);
        if ((player.credits ?? 0) < quote.totalCredits) {
          throw new TradeError(
            'insufficient_credits',
            `order costs ${quote.totalCredits} credits, balance is ${player.credits}`,
          );
        }
      } else {
        const inventory = await db.getInventory(playerId);
        const held = inventory[resolved] ?? 0;
        if (held < amount) {
          throw new TradeError(
            'insufficient_inventory',
            `selling ${amount} ${resolved} but only ${held} in inventory`,
          );
        }
      }

      try {
        const result = await db.recordTrade({
          tradeId: this.makeId(),
          playerId,
          commodity: resolved,
          amount,
          isBuy,
          totalCredits: quote.totalCredits,
          unitPrice: quote.averagePrice,
          expectedReserve: quote.reserveBefore,
          newReserve: quote.reserveAfter,
          legacyColumn: LEGACY_RESOURCE_COLUMNS[resolved],
        });
        // Commit landed — update the in-memory pool so the next quote is right.
        this.reserves.set(resolved, result.reserveAfter);
        return { ...result, quote };
      } catch (err) {
        if (err instanceof TradeError && err.code === 'reserve_changed' && attempts <= this.retryLimit) {
          continue; // someone repriced the pool; loop re-reads and re-prices
        }
        throw err;
      }
    }
  }

  // -- Spec 36 §3 Phase 5: fenced-volatile liquidity deposits -----------------

  /**
   * Spec 36 §3 Phase 5: absorb physical supply into the pool without a
   * player-side trade — the Frontier Trading Post's intake of fenced moon
   * volatiles (also usable for salvage / event floods). The reserve rises
   * and the spot price falls exactly like any other supply onto the curve.
   * In-memory only: the `market_reserves` row reconciles through the normal
   * `recordTrade` compare-and-swap path (or the next `syncReserves` reload),
   * so this stays safe to call on the live pool without a DB attached.
   *
   * @returns the commodity's reserve after the deposit.
   */
  depositExternalSupply(commodity: Commodity, amountKg: number): number {
    this.assertAlive();
    const resolved = MarketEngine.normalizeCommodity(commodity) ?? commodity;
    if (!COMMODITIES.includes(resolved)) {
      throw new TradeError('unknown_commodity', `not a tradable commodity: "${String(commodity)}"`);
    }
    if (!(amountKg > 0) || !Number.isFinite(amountKg)) {
      throw new TradeError(
        'bad_amount',
        `deposit must be a finite number > 0 kg (got ${String(amountKg)})`,
      );
    }
    const reserve =
      (this.reserves.get(resolved) ?? (this.baseline.get(resolved) as number)) + amountKg;
    this.reserves.set(resolved, reserve);
    return reserve;
  }

  /**
   * Spec 36 §3 Phase 5: fence a moon-volatile payload into the liquidity
   * pools — water cryo-cells melt into WATER_ICE, He-3 flasks bank into
   * HELIUM3; LOX cylinders are fenced for value only (see
   * {@link FENCED_VOLATILE_MAPPINGS} for why). The client-side mirror of
   * this deposit lives in `ClientApp.settleCargoAtTradingPost`.
   *
   * @returns the touched commodities' reserves after depositing.
   */
  depositFencedCargo(counts: FencedCargoCounts): Partial<Record<Commodity, number>> {
    const deposits = fencedVolatilePoolDeposits(counts);
    const reserves: Partial<Record<Commodity, number>> = {};
    for (const [commodity, kg] of Object.entries(deposits) as [Commodity, number][]) {
      reserves[commodity] = this.depositExternalSupply(commodity, kg);
    }
    return reserves;
  }

  // -- reporting ---------------------------------------------------------------

  /**
   * Broadcast-ready snapshot: buy prices, sell prices, reserves and base
   * references. Cheap enough to send on JOIN and every market tick.
   */
  getMarketSnapshot(): MarketSnapshot {
    this.assertAlive();
    const prices: Record<string, number> = {};
    const sellPrices: Record<string, number> = {};
    const reserves: Record<string, number> = {};
    const basePrices: Record<string, number> = {};
    for (const commodity of COMMODITIES) {
      const reserve = this.reserveOf(commodity);
      // A marginal buy consumes one unit; a marginal sell supplies one.
      // Unit prices keep 6dp so thin spreads survive the round-trip.
      prices[commodity] = roundPrice(this.spotPrice(commodity, reserve - 1));
      sellPrices[commodity] = roundPrice(this.spotPrice(commodity, reserve + 1));
      reserves[commodity] = reserve;
      basePrices[commodity] = this.basePriceOf(commodity);
    }
    return { prices, reserves, basePrices, sellPrices, timestamp: this.now() };
  }

  /** Station identity used as the virtual counterparty on every fill. */
  get stationId(): string {
    return STATION_ID;
  }

  private assertAlive(): void {
    if (this.disposed) throw new Error('MarketEngine: engine disposed');
  }
}

// ---------------------------------------------------------------------------
// Spec 39 §3 Phase 4: Colony Commodity Exchange — export surplus hauling
// ---------------------------------------------------------------------------

/**
 * Colony export commodities packed onto the buggy flatbed at the home base:
 * food rations from the Phase 3 hydroponic pantry, water canisters from the
 * Phase 2 purifier reservoir, and oxygen cylinders from the electrolysis
 * bottler. Mirrored BY VALUE in `entities/OpenBuggy.ts`
 * (`ColonyFreightCommodity`) so the browser bundle never pulls this module's
 * sqlite3-backed persistence layer through the freight path.
 */
export type ColonyCommodity = 'FOOD_RATION' | 'WATER_CANISTER' | 'OXYGEN_CYLINDER';

/** Canonical settlement order for freight quote lines. */
export const COLONY_COMMODITIES: readonly ColonyCommodity[] = [
  'FOOD_RATION',
  'WATER_CANISTER',
  'OXYGEN_CYLINDER',
];

/**
 * Base per-unit price P0 in credits (Spec 39 §3 Phase 4): water sells for
 * 450 credits/canister, food for 350 credits/pack; oxygen cylinders sit at
 * the 400-credit midpoint between the two consumable lines.
 */
export const COLONY_BASE_PRICES: Record<ColonyCommodity, number> = {
  FOOD_RATION: 350,
  WATER_CANISTER: 450,
  OXYGEN_CYLINDER: 400,
};

/** Outposts that buy colony export freight (Spec 39 §3 Phase 4). */
export type ColonyMarketLocation = 'FRONTIER_TRADING_POST' | 'MARE_MASS_ACCELERATOR';

export const COLONY_MARKET_LOCATIONS: readonly ColonyMarketLocation[] = [
  'FRONTIER_TRADING_POST',
  'MARE_MASS_ACCELERATOR',
];

/**
 * Local demand pressure D(loc, c) — the multiplier that makes the same crate
 * worth different credits at different outposts. The trading post's general
 * stores compete for the ration line and discount industrial gas; the remote
 * mass-accelerator construction crews bid water and oxygen up and have little
 * use for pre-packaged food.
 */
export const COLONY_LOCATION_DEMAND: Record<
  ColonyMarketLocation,
  Record<ColonyCommodity, number>
> = {
  FRONTIER_TRADING_POST: { FOOD_RATION: 1.1, WATER_CANISTER: 0.95, OXYGEN_CYLINDER: 0.9 },
  MARE_MASS_ACCELERATOR: { FOOD_RATION: 0.85, WATER_CANISTER: 1.15, OXYGEN_CYLINDER: 1.2 },
};

/**
 * Baseline local saturation B (units on hand) per commodity. Pools OPEN at
 * saturation so a fresh server quotes exactly P0·D, and every crate the
 * player floods in pushes the local price down along the demand curve.
 */
export const COLONY_BASELINE_SATURATION: Record<ColonyCommodity, number> = {
  FOOD_RATION: 120,
  WATER_CANISTER: 120,
  OXYGEN_CYLINDER: 120,
};

/** Colony-line elasticity: 40 % price move per full saturation swing. */
export const COLONY_PRICE_ELASTICITY = 0.4;
/** Colony price band: [50 %, 200 %] of demand-adjusted base. */
export const COLONY_PRICE_FLOOR_MULTIPLIER = 0.5;
export const COLONY_PRICE_CEILING_MULTIPLIER = 2.0;

/** Freight manifest: unit counts per commodity (absent key == 0 units). */
export type ColonyFreightManifest = Partial<Record<ColonyCommodity, number>>;

/** One priced line of a freight quote (6 dp unit price, 2 dp credits). */
export interface ColonyFreightQuoteLine {
  commodity: ColonyCommodity;
  units: number;
  unitPrice: number;
  credits: number;
}

export interface ColonyFreightQuote {
  location: ColonyMarketLocation;
  /** Canonical {@link COLONY_COMMODITIES}-ordered, zero-unit lines dropped. */
  lines: ColonyFreightQuoteLine[];
  totalCredits: number;
}

/** Executed sale: quote + the manifest actually settled + new supplies. */
export interface ColonyFreightSale extends ColonyFreightQuote {
  manifest: ColonyFreightManifest;
  supplyAfter: Record<string, number>;
}

export interface ColonyMarketSnapshot {
  /** Live sell price per location per commodity. */
  prices: Record<string, Record<string, number>>;
  /** Live local supply (units) per location per commodity. */
  supplies: Record<string, Record<string, number>>;
  basePrices: Record<string, number>;
  demand: Record<string, Record<string, number>>;
  timestamp: number;
}

export interface ColonyCommodityMarketOptions {
  basePrices?: Partial<Record<ColonyCommodity, number>>;
  demand?: Partial<Record<ColonyMarketLocation, Partial<Record<ColonyCommodity, number>>>>;
  baselineSaturation?: Partial<Record<ColonyCommodity, number>>;
  elasticity?: number;
  floorMultiplier?: number;
  ceilingMultiplier?: number;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

/**
 * Spec 39 §3 Phase 4: the colony export exchange. A pure, pure-procedural,
 * NullEngine-safe supply/demand book over the three colony consumable lines —
 * no SQLite, no DOM, no shared state with the Spec 13 station bonding curve.
 *
 * Local sell price at outpost `L` for commodity `c`:
 *
 *   P(L, c) = P0(c) · D(L, c) · clamp(1 + E·(B(c) − S(L, c)) / B(c), 0.5, 2.0)
 *
 * where `S(L, c)` is how many units that outpost has already absorbed. Every
 * settled crate raises `S`, so a water glut at the accelerator eventually
 * crashes the local canister price toward the 50 % floor while the trading
 * post still pays — the arbitrage that drives the macro loop (revenue funds
 * solar arrays, deeper core mining and apex buggy gear).
 *
 * Usage:
 *   const colony = new ColonyCommodityMarket();
 *   colony.sellFreight('FRONTIER_TRADING_POST', { WATER_CANISTER: 3, FOOD_RATION: 2 });
 */
export class ColonyCommodityMarket {
  /** Keyed `location|commodity` → units absorbed by that outpost. */
  private readonly supply = new Map<string, number>();

  private readonly basePrice = new Map<ColonyCommodity, number>();
  private readonly saturation = new Map<ColonyCommodity, number>();
  private readonly demand = new Map<ColonyMarketLocation, Map<ColonyCommodity, number>>();
  private readonly elasticity: number;
  private readonly floorMult: number;
  private readonly ceilingMult: number;
  private readonly now: () => number;

  constructor(options: ColonyCommodityMarketOptions = {}) {
    for (const commodity of COLONY_COMMODITIES) {
      const price = options.basePrices?.[commodity] ?? COLONY_BASE_PRICES[commodity];
      if (!(price > 0) || !Number.isFinite(price)) {
        throw new Error(`ColonyCommodityMarket: base price for ${commodity} must be > 0`);
      }
      this.basePrice.set(commodity, price);
      const sat = options.baselineSaturation?.[commodity] ?? COLONY_BASELINE_SATURATION[commodity];
      if (!(sat > 0) || !Number.isFinite(sat)) {
        throw new Error(`ColonyCommodityMarket: baseline saturation for ${commodity} must be > 0`);
      }
      this.saturation.set(commodity, sat);
    }
    for (const location of COLONY_MARKET_LOCATIONS) {
      const perCommodity = new Map<ColonyCommodity, number>();
      for (const commodity of COLONY_COMMODITIES) {
        const d = options.demand?.[location]?.[commodity] ?? COLONY_LOCATION_DEMAND[location][commodity];
        if (!(d > 0) || !Number.isFinite(d)) {
          throw new Error(`ColonyCommodityMarket: demand for ${location}/${commodity} must be > 0`);
        }
        perCommodity.set(commodity, d);
      }
      this.demand.set(location, perCommodity);
    }
    this.elasticity = options.elasticity ?? COLONY_PRICE_ELASTICITY;
    this.floorMult = options.floorMultiplier ?? COLONY_PRICE_FLOOR_MULTIPLIER;
    this.ceilingMult = options.ceilingMultiplier ?? COLONY_PRICE_CEILING_MULTIPLIER;
    if (!(this.ceilingMult > this.floorMult)) {
      throw new Error('ColonyCommodityMarket: ceiling multiplier must exceed floor multiplier');
    }
    this.now = options.now ?? (() => Date.now());
  }

  // -- resolution ------------------------------------------------------------

  /** Case/alias-tolerant colony commodity resolution. */
  static normalizeCommodity(value: unknown): ColonyCommodity | undefined {
    if (typeof value !== 'string') return undefined;
    const upper = value.trim().toUpperCase();
    const aliases: Record<string, ColonyCommodity> = {
      FOOD: 'FOOD_RATION',
      FOOD_PACK: 'FOOD_RATION',
      SYNTHETIC_FOOD_PACK: 'FOOD_RATION',
      WATER: 'WATER_CANISTER',
      WATER_FLASK: 'WATER_CANISTER',
      WATER_CAN: 'WATER_CANISTER',
      O2: 'OXYGEN_CYLINDER',
      OXYGEN: 'OXYGEN_CYLINDER',
      LOX_CYLINDER: 'OXYGEN_CYLINDER',
    };
    const candidate = aliases[upper] ?? upper;
    return COLONY_COMMODITIES.includes(candidate as ColonyCommodity)
      ? (candidate as ColonyCommodity)
      : undefined;
  }

  /** Case/alias-tolerant outpost resolution. */
  static normalizeLocation(value: unknown): ColonyMarketLocation | undefined {
    if (typeof value !== 'string') return undefined;
    const upper = value.trim().toUpperCase();
    const aliases: Record<string, ColonyMarketLocation> = {
      TRADING_POST: 'FRONTIER_TRADING_POST',
      POST: 'FRONTIER_TRADING_POST',
      MASS_ACCELERATOR: 'MARE_MASS_ACCELERATOR',
      ACCELERATOR: 'MARE_MASS_ACCELERATOR',
      MARE_ACCELERATOR: 'MARE_MASS_ACCELERATOR',
    };
    const candidate = aliases[upper] ?? upper;
    return COLONY_MARKET_LOCATIONS.includes(candidate as ColonyMarketLocation)
      ? (candidate as ColonyMarketLocation)
      : undefined;
  }

  // -- supply book -----------------------------------------------------------

  private key(location: ColonyMarketLocation, commodity: ColonyCommodity): string {
    return `${location}|${commodity}`;
  }

  /** Units the outpost has absorbed (opens at baseline saturation B). */
  supplyOf(location: ColonyMarketLocation, commodity: ColonyCommodity): number {
    this.assertKnown(location, commodity);
    return this.supply.get(this.key(location, commodity)) ?? (this.saturation.get(commodity) as number);
  }

  /** Flood the outpost with non-player supply (events, NPC caravans). */
  depositLocalSupply(
    location: ColonyMarketLocation,
    commodity: ColonyCommodity,
    units: number,
  ): number {
    this.assertKnown(location, commodity);
    if (!(units > 0) || !Number.isFinite(units)) {
      throw new TradeError('bad_amount', `deposit must be a finite number > 0 (got ${String(units)})`);
    }
    const next = this.supplyOf(location, commodity) + units;
    this.supply.set(this.key(location, commodity), next);
    return next;
  }

  // -- pricing ---------------------------------------------------------------

  /** Base price P0 for a colony commodity. */
  basePriceOf(commodity: ColonyCommodity): number {
    const price = this.basePrice.get(commodity);
    if (price === undefined) {
      throw new TradeError('unknown_commodity', `not a colony commodity: "${String(commodity)}"`);
    }
    return price;
  }

  /** Demand multiplier D for an outpost/commodity pair. */
  demandOf(location: ColonyMarketLocation, commodity: ColonyCommodity): number {
    this.assertKnown(location, commodity);
    return (this.demand.get(location) as Map<ColonyCommodity, number>).get(commodity) as number;
  }

  /**
   * Live local sell price P(L, c) — the credit rate the outpost pays per unit
   * at the MARGINAL crate (taker convention, one unit already absorbed by the
   * incoming crate itself, mirroring the station curve's execution model).
   */
  priceFor(location: ColonyMarketLocation, commodity: ColonyCommodity): number {
    this.assertKnown(location, commodity);
    const supply = this.supplyOf(location, commodity) + 1;
    const base = this.basePriceOf(commodity) * this.demandOf(location, commodity);
    const b = this.saturation.get(commodity) as number;
    const raw = 1 + this.elasticity * ((b - supply) / b);
    return base * Math.min(this.ceilingMult, Math.max(this.floorMult, raw));
  }

  // -- quotes & settlement -----------------------------------------------------

  /**
   * Priced quote for a freight manifest at an outpost without settling it.
   * Zero/invalid unit entries are dropped; a manifest with nothing sellable
   * throws `bad_amount`. Lines come back in canonical commodity order.
   */
  quoteFreightSale(location: ColonyMarketLocation, manifest: ColonyFreightManifest): ColonyFreightQuote {
    const resolved = this.resolveLocation(location);
    if (manifest === null || typeof manifest !== 'object') {
      throw new TradeError('bad_amount', 'freight manifest must be an object');
    }
    const lines: ColonyFreightQuoteLine[] = [];
    let totalCredits = 0;
    for (const commodity of COLONY_COMMODITIES) {
      const raw = manifest[commodity];
      const units = Number.isFinite(raw) ? Math.trunc(raw as number) : 0;
      if (units <= 0) continue;
      const unitPrice = roundPrice(this.priceFor(resolved, commodity));
      const credits = round2(unitPrice * units);
      lines.push({ commodity, units, unitPrice, credits });
      totalCredits += credits;
    }
    if (lines.length === 0) {
      throw new TradeError('bad_amount', 'freight manifest holds no sellable units');
    }
    return { location: resolved, lines, totalCredits: round2(totalCredits) };
  }

  /**
   * Settle a buggy-flatbed freight manifest at an outpost: every crate is
   * bought at the marginal local price, the outpost's supply book absorbs the
   * units (so the NEXT crate is worth less), and the receipt reports the new
   * supplies for HUD/HUD-toast consumption.
   */
  sellFreight(location: ColonyMarketLocation, manifest: ColonyFreightManifest): ColonyFreightSale {
    const quote = this.quoteFreightSale(location, manifest);
    const settled: ColonyFreightManifest = {};
    for (const line of quote.lines) {
      settled[line.commodity] = (settled[line.commodity] ?? 0) + line.units;
    }
    for (const [commodity, units] of Object.entries(settled) as [ColonyCommodity, number][]) {
      this.depositLocalSupply(quote.location, commodity, units);
    }
    const supplyAfter: Record<string, number> = {};
    for (const commodity of COLONY_COMMODITIES) {
      supplyAfter[commodity] = this.supplyOf(quote.location, commodity);
    }
    return { ...quote, manifest: settled, supplyAfter };
  }

  // -- reporting ---------------------------------------------------------------

  /** Broadcast-ready snapshot of both outposts' books. */
  getSnapshot(): ColonyMarketSnapshot {
    const prices: Record<string, Record<string, number>> = {};
    const supplies: Record<string, Record<string, number>> = {};
    const basePrices: Record<string, number> = {};
    const demand: Record<string, Record<string, number>> = {};
    for (const location of COLONY_MARKET_LOCATIONS) {
      prices[location] = {};
      supplies[location] = {};
      demand[location] = {};
      for (const commodity of COLONY_COMMODITIES) {
        prices[location][commodity] = roundPrice(this.priceFor(location, commodity));
        supplies[location][commodity] = this.supplyOf(location, commodity);
        demand[location][commodity] = this.demandOf(location, commodity);
      }
    }
    for (const commodity of COLONY_COMMODITIES) {
      basePrices[commodity] = this.basePriceOf(commodity);
    }
    return { prices, supplies, basePrices, demand, timestamp: this.now() };
  }

  // -- internals ---------------------------------------------------------------

  private resolveLocation(location: ColonyMarketLocation): ColonyMarketLocation {
    const resolved = ColonyCommodityMarket.normalizeLocation(location) ?? location;
    if (!COLONY_MARKET_LOCATIONS.includes(resolved)) {
      throw new TradeError('unknown_location', `not a colony market outpost: "${String(location)}"`);
    }
    return resolved;
  }

  private assertKnown(
    location: ColonyMarketLocation,
    commodity: ColonyCommodity,
  ): void {
    const resolvedLoc = ColonyCommodityMarket.normalizeLocation(location);
    if (resolvedLoc === undefined || !COLONY_MARKET_LOCATIONS.includes(resolvedLoc)) {
      throw new TradeError('unknown_location', `not a colony market outpost: "${String(location)}"`);
    }
    const resolvedCommodity = ColonyCommodityMarket.normalizeCommodity(commodity);
    if (resolvedCommodity === undefined || !COLONY_COMMODITIES.includes(resolvedCommodity)) {
      throw new TradeError('unknown_commodity', `not a colony commodity: "${String(commodity)}"`);
    }
  }
}

export default MarketEngine;

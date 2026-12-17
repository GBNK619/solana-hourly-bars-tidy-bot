// solana-hourly-bars-tidy-bot
//
// Hourly-bar momentum rotation for Solana symbols:
//   * rank symbols by 0.6 * 24-bar return + 0.4 * 12-bar return,
//   * hold the top 2 only when the market passes a no-trade gate
//     (best score > 0.02 and at least half the universe not
//     in a 24-bar downtrend); otherwise hold cash,
//   * protect every position with a 6% trailing stop from its peak
//     close (peak * 0.94) and a 6% hard stop versus cost
//     (value < cost * 94 / 100),
//   * rebalance every 24 batches; buys that depend on sell proceeds are
//     queued for the next batch, when that cash has actually landed.
//
// Fully deterministic: ranking ties break alphabetically and there is no
// randomness or wall-clock input anywhere.

import {
  runBars,
  type BarsState,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const CONFIG = {
  rebalanceEvery: 24,
  minHistory: 25,
  maxTargets: 2,
  minScore: 0.02,
  breadthFloor: -0.02,
  trailingStopRatio: 0.94,
  hardStopPercent: 94n, // sell when value < 94% of cost
  maxImpactBps: 100n,
  maxSlippageBps: 300,
  cashUsePercent: 98n, // leave headroom for fees and slippage
  historyCap: 240,
  pendingRetryLimit: 1, // extra batch to retry queued buys once
} as const;

/* ------------------------------------------------------------------ */
/* Conversion guards                                                   */
/* ------------------------------------------------------------------ */

/** u64 price string -> finite positive number (ratios only), else null. */
function parseClose(raw: string): number | null {
  try {
    const n = Number(BigInt(raw));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** Unknown config value -> bigint, never throws. */
function asBigInt(value: unknown, fallback: bigint): bigint {
  try {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isFinite(value)) {
      return BigInt(Math.trunc(value));
    }
    if (typeof value === 'string' && value.trim().length > 0) {
      return BigInt(value.trim());
    }
  } catch {
    /* use fallback */
  }
  return fallback;
}

/** Unknown config value -> positive integer, never throws. */
function asPositiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/* ------------------------------------------------------------------ */
/* Bot                                                                 */
/* ------------------------------------------------------------------ */

interface Ranked {
  symbol: string;
  score: number;
  ret24: number;
}

class MomentumBot {
  private readonly closes = new Map<string, number[]>();
  private readonly peakClose = new Map<string, number>();
  private queuedBuys: string[] = [];
  private queuedRetries = 0;
  private liveBatches = 0;

  onBatch(
    state: BarsState,
    batch: { bars: readonly { symbol: string; c: string }[] },
  ): OrderInput[] {
    if (!batch || !Array.isArray(batch.bars)) return [];
    this.ingest(batch.bars);
    if (state.warmingUp) return []; // warmup orders are rejected

    this.liveBatches += 1;
    this.prunePeaks(state);

    const stops = this.stopOrders(state);
    if (stops.length > 0) {
      const stopped = new Set(stops.map((order) => order.symbol));
      this.queuedBuys = this.queuedBuys.filter((s) => !stopped.has(s));
      return stops;
    }

    const queued = this.runQueuedBuys(state);
    if (queued !== null) return queued;

    if (this.liveBatches % CONFIG.rebalanceEvery !== 0) return [];
    return this.rebalance(state);
  }

  /* ------------------------------ data ------------------------------ */

  private ingest(bars: readonly { symbol: string; c: string }[]): void {
    for (const bar of bars) {
      const close = parseClose(bar.c);
      if (close === null || typeof bar.symbol !== 'string') continue;
      const series = this.closes.get(bar.symbol) ?? [];
      series.push(close);
      if (series.length > CONFIG.historyCap) {
        series.splice(0, series.length - CONFIG.historyCap);
      }
      this.closes.set(bar.symbol, series);
    }
  }

  private latestClose(symbol: string): number | null {
    const series = this.closes.get(symbol);
    const last = series?.[series.length - 1];
    return last !== undefined && Number.isFinite(last) && last > 0
      ? last
      : null;
  }

  /** Drop peak trackers for symbols we no longer hold. */
  private prunePeaks(state: BarsState): void {
    for (const symbol of this.peakClose.keys()) {
      if (!state.positions.has(symbol)) this.peakClose.delete(symbol);
    }
  }

  /* ------------------------------ caps ------------------------------ */

  private orderCap(state: BarsState): number {
    return asPositiveInt(state.hello?.caps?.max_orders_per_bar, 10);
  }

  private positionCap(state: BarsState): number {
    return asPositiveInt(
      state.hello?.caps?.max_open_positions,
      CONFIG.maxTargets,
    );
  }

  private minNotional(state: BarsState): bigint {
    return asBigInt(state.hello?.fees?.min_notional_quote_units, 0n);
  }

  /* ----------------------------- orders ----------------------------- */

  private sellAll(state: BarsState, symbol: string): OrderInput | null {
    const position = state.positions.get(symbol);
    if (!position || position.qty <= 0n) return null;
    return {
      side: 'sell',
      symbol,
      qty: position.qty,
      max_slippage_bps: CONFIG.maxSlippageBps,
    };
  }

  /**
   * Even-split buy plan for ranked symbols we do not already hold.
   * The split denominator is the number of buys we can actually place
   * (order cap and position cap applied first), and each leg is then
   * clipped by weight room, the minimum notional, and the impact cap.
   */
  private planBuys(
    state: BarsState,
    rankedSymbols: readonly string[],
    ordersAlreadyPlanned: number,
  ): OrderInput[] {
    const wanted = rankedSymbols.filter((s) => !state.positions.has(s));
    const slots = Math.min(
      wanted.length,
      this.orderCap(state) - ordersAlreadyPlanned,
      this.positionCap(state) - state.positions.size,
    );
    if (slots <= 0) return [];

    const usable = (state.cash * CONFIG.cashUsePercent) / 100n;
    if (usable <= 0n) return [];
    const leg = usable / BigInt(slots);
    const floor = this.minNotional(state);

    const orders: OrderInput[] = [];
    for (const symbol of wanted) {
      if (orders.length >= slots) break;

      let amount = leg;
      try {
        amount = minBigInt(amount, state.weightRoom(symbol));
      } catch {
        continue;
      }
      if (amount <= 0n || amount < floor) continue;

      try {
        const impact = state.impactBps(symbol, amount);
        if (impact !== null && impact > CONFIG.maxImpactBps) continue;
      } catch {
        continue;
      }

      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: amount,
        max_slippage_bps: CONFIG.maxSlippageBps,
      });
      const close = this.latestClose(symbol);
      if (close !== null) this.peakClose.set(symbol, close);
    }
    return orders;
  }

  /* ------------------------------ stops ----------------------------- */

  private stopOrders(state: BarsState): OrderInput[] {
    const cap = this.orderCap(state);
    const orders: OrderInput[] = [];

    for (const [symbol, position] of state.positions) {
      const close = this.latestClose(symbol);
      if (close !== null) {
        const peak = this.peakClose.get(symbol);
        if (peak === undefined || close > peak) {
          this.peakClose.set(symbol, close);
        }
      }

      const peak = this.peakClose.get(symbol);
      const trailingHit =
        close !== null &&
        peak !== undefined &&
        close < peak * CONFIG.trailingStopRatio;

      let hardHit = false;
      if (position.cost > 0n) {
        try {
          // value < 90% of cost, compared without bigint division.
          hardHit =
            state.value(symbol, position.qty) * 100n <
            position.cost * CONFIG.hardStopPercent;
        } catch {
          hardHit = false;
        }
      }

      if (!trailingHit && !hardHit) continue;
      if (orders.length >= cap) continue; // retried next batch, peak kept

      const sell = this.sellAll(state, symbol);
      if (sell) {
        orders.push(sell);
        this.peakClose.delete(symbol);
      }
    }
    return orders;
  }

  /* --------------------------- queued buys -------------------------- */

  /**
   * Buys queued behind last batch's sells. Returns null when there is
   * nothing queued (so the normal cadence can run), otherwise the buy
   * orders for this batch — possibly empty while a single retry is
   * pending because proceeds have not landed yet.
   */
  private runQueuedBuys(state: BarsState): OrderInput[] | null {
    if (this.queuedBuys.length === 0) return null;

    const wanted = this.queuedBuys.filter((s) => !state.positions.has(s));
    const buys = this.planBuys(state, wanted, 0);

    if (buys.length > 0) {
      this.queuedBuys = [];
      this.queuedRetries = 0;
      return buys;
    }

    // Nothing placed. If cash is simply not there yet, allow one retry
    // next batch; otherwise (impact/min-notional/caps) drop the queue
    // instead of forcing stale trades later.
    const cashShort = state.cash < this.minNotional(state);
    if (cashShort && this.queuedRetries < CONFIG.pendingRetryLimit) {
      this.queuedRetries += 1;
      return [];
    }
    this.queuedBuys = [];
    this.queuedRetries = 0;
    return null;
  }

  /* ---------------------------- rebalance --------------------------- */

  private rank(): Ranked[] {
    const ranked: Ranked[] = [];
    for (const [symbol, series] of this.closes) {
      if (series.length < CONFIG.minHistory) continue;
      const last = series[series.length - 1];
      const ago24 = series[series.length - 25];
      const ago12 = series[series.length - 13];
      if (!(last > 0) || !(ago24 > 0) || !(ago12 > 0)) continue;

      const ret24 = last / ago24 - 1;
      const ret12 = last / ago12 - 1;
      const score = 0.6 * ret24 + 0.4 * ret12;
      if (!Number.isFinite(score) || !Number.isFinite(ret24)) continue;
      ranked.push({ symbol, score, ret24 });
    }
    ranked.sort((a, b) =>
      a.score === b.score
        ? a.symbol.localeCompare(b.symbol)
        : b.score - a.score,
    );
    return ranked;
  }

  private rebalance(state: BarsState): OrderInput[] {
    const ranked = this.rank();
    if (ranked.length === 0) return [];

    // No-trade gate: weak best score, or fewer than half the scored
    // symbols above the breadth floor, means target = cash.
    const healthy = ranked.filter(
      (entry) => entry.ret24 > CONFIG.breadthFloor,
    ).length;
    const gateOpen =
      ranked[0].score > CONFIG.minScore && healthy * 2 >= ranked.length;

    const target = gateOpen
      ? ranked
          .filter((entry) => entry.score > CONFIG.minScore)
          .slice(0, Math.min(CONFIG.maxTargets, this.positionCap(state)))
          .map((entry) => entry.symbol)
      : [];
    const targetSet = new Set(target);

    const cap = this.orderCap(state);
    const sells: OrderInput[] = [];
    for (const symbol of state.positions.keys()) {
      if (targetSet.has(symbol) || sells.length >= cap) continue;
      const sell = this.sellAll(state, symbol);
      if (sell) {
        sells.push(sell);
        this.peakClose.delete(symbol);
      }
    }

    const toBuy = target.filter((s) => !state.positions.has(s));
    if (sells.length > 0) {
      // Proceeds land next batch and cannot fund buys in this reply.
      this.queuedBuys = toBuy;
      this.queuedRetries = 0;
      return sells;
    }
    return this.planBuys(state, toBuy, 0);
  }
}

const bot = new MomentumBot();

runBars({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
});

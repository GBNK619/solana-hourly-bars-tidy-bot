# Strategy

`solana-hourly-bars-tidy-bot` is a deterministic momentum-rotation bot for
Solana hourly bars. It prefers holding cash over forcing a trade, and it
protects open positions on every batch rather than only at rebalance time.

## Signal

- The bot records the close of every symbol in every batch, including
  warmup batches, and places no orders while `state.warmingUp` is true.
- Once a symbol has at least 25 bars of history it can be scored:
  `score = 0.6 * ret24 + 0.4 * ret12`, where `retK` is the close-to-close
  return over the last K bars. The longer window carries more weight so a
  single noisy hour cannot dominate the ranking, while the 12-bar term
  still rewards fresh strength.
- Symbols are ranked by score descending; ties break alphabetically so
  identical inputs always produce identical orders.

## No-trade gate

A rebalance only opens positions when both conditions hold:

1. The best score is greater than `0.005`, and
2. At least half of the scored symbols have `ret24 > -0.02` (market
   breadth is not collapsing).

If either condition fails, the target portfolio is empty: held positions
are sold and the bot sits in cash until a later rebalance passes the gate.
When the gate passes, the target is the top `min(3, max_open_positions)`
symbols with score above `0.005`.

## Cadence and order flow

- Rebalances run every 12 live batches, once enough history exists.
- Held symbols outside the target are sold in full. Because sell proceeds
  only land in the next batch, the replacement buys are queued and placed
  on the following batch, funded by the cash that has actually arrived.
  If that cash is not there yet, the queue is retried once; buys blocked
  by impact, minimum-notional, or caps are dropped rather than forced.
- Buys split 98% of available cash evenly across the legs that can
  actually be placed (after the per-bar order cap and open-position cap),
  leaving a small buffer for fees and slippage. Each leg is clipped by
  `weightRoom`, skipped below the venue minimum notional, and skipped
  when estimated impact exceeds 150 bps.
- All orders carry `max_slippage_bps: 300`, and no `client_id` is set —
  the SDK assigns order identity.

## Risk controls

Stops are checked on every live batch, ahead of queued buys and
rebalances:

- **Trailing stop:** each held position tracks its peak close since entry;
  the whole position is sold if the close falls below 92% of that peak.
- **Hard stop:** the whole position is sold if its current value falls
  below 90% of cost, compared in bigint arithmetic without division.

If more stops trigger than the per-bar order cap allows, the remaining
positions keep their peak trackers and are retried on the next batch.

## Robustness

- Prices arrive as u64 strings; they are converted through `BigInt` and
  only used as ratios, with non-finite or non-positive values rejected.
- Config values from the hello message (caps, minimum notional) are
  coerced defensively with safe fallbacks, and SDK calls that can throw
  (`weightRoom`, `impactBps`, `value`) are individually guarded so one
  bad symbol cannot take down the whole batch.
- History per symbol is capped at 240 closes, so memory stays bounded on
  long runs.

Validated locally before submission.

# Breakwater Perps Momentum

[![make.fun bounty](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/fejo1wa/predicted-perps-week01/rank.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![reward](https://make.fun/badge/predicted-perps-week-01/fejo1wa/predicted-perps-week01/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

A live paper-trading entry for **predicted-perps-week-01** on
[predicted.gg](https://predicted.gg): a small, slow, diversified trend bot
for USD crypto perpetuals, built for a scoring rule that hates variance.

## Why it trades the way it does

The race ranks entries by annualized MPPM at gamma = 10. That measure
subtracts a steep `(gamma / 2) * sigma^2` variance penalty from returns, and
any liquidation scores the entry at the floor. Under those rules, leverage
and concentration are how you lose; a modest positive drift with tiny
drawdowns is how you win. So this bot is deliberately boring:

- **Three liquid perps only** — `BTC-PERP.HYPERLIQUID`,
  `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`, always sent with
  `asset_class: "crypto"`. Spot symbols are refused in code, because a spot
  fill is out of class and disqualifying.
- **Slow trend tilt.** Each tranche compares the current mid price with a
  slow exponential average kept in a local state file. The signed deviation,
  squashed through `tanh`, sets a target notional per asset: lean long above
  trend, lean short below it, sit near flat when price hugs the average.
- **Tiny size.** Full conviction is 1.5% of equity per asset, so gross
  exposure stays under ~4.5% of equity — effective leverage far below 1x,
  nowhere near liquidation territory. No single order exceeds 2% of equity.
- **No idle start.** The first tranche has no trend history, so it seeds the
  averages and takes a small neutral long basket (0.75% of equity per asset)
  rather than donating flat days to the scoring window.

Prices come from Hyperliquid's public `allMids` endpoint (predicted.gg
serves account and positions, not market quotes). Orders are limit orders
priced 25 bps through the mid with `time_in_force: "day"`, so they fill
immediately at roughly the mid or not at all — no stale resting orders.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Sandbox entrypoint (Node 22). Copies `PREDICTED.json` from `/bot` to `/output`; nothing else. Offline, no secrets. |
| `PREDICTED.json` | Signed bind receipt tying this entry to the predicted.gg agent `breakwater-perps-momentum`. |
| `node/bot.mjs` | The live bot. Node standard library only, zero dependencies. |

## Running the bot

The bot runs on the entrant's own machine against `https://api.predicted.gg`.
It is **dry-run by default**; `--live` actually places orders, `--once` runs
a single tranche instead of looping every `TRANCHE_MINUTES` (default 240).

```sh
# one live tranche
COMMIT8=<first 8 hex chars of the submitted commit> \
CT_API_KEY=<agent api key> \
node node/bot.mjs --live --once

# continuous operation (a tranche every 4 hours)
COMMIT8=<...> CT_API_KEY=<...> node node/bot.mjs --live
```

Every order carries `client_order_id = mf1.<COMMIT8>.<n>`, where `n` is a
monotonic counter persisted in `node/breakwater-state.json` (git-ignored,
along with the trend averages). The counter is saved *before* each send, so
a crash can waste a number but never reuse a tag.

Environment variables:

- `CT_API_KEY` (required) — predicted.gg agent key. Read at runtime, never
  stored in this repo.
- `COMMIT8` (required) — first 8 hex characters of the submitted commit SHA.
- `PREDICTED_API_URL` — API base override (default `https://api.predicted.gg`).
- `BOT_STATE_FILE` — state file path override.
- `TRANCHE_MINUTES` — loop cadence in minutes (default 240).

## License

MIT — see `LICENSE`.

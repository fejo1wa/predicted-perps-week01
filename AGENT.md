# AGENT.md

Breakwater Perps Momentum — entry for predicted-perps-week-01.

- `main.ts` is the only sandbox entrypoint. It copies `PREDICTED.json` to
  `/output/PREDICTED.json` and does nothing else: no network, no secrets.
- `node/bot.mjs` is the live bot (Node 22, standard library only). It trades
  only `<BASE>-PERP.HYPERLIQUID` symbols with `asset_class: "crypto"` on
  predicted.gg; spot orders would be out of class.
- Run it with `COMMIT8` (first 8 hex of the submitted commit) and
  `CT_API_KEY` in the environment. Dry-run is the default; `--live` places
  orders, `--once` runs a single tranche. Every order is tagged
  `mf1.<COMMIT8>.<n>` with a persisted monotonic counter.
- Sizing is intentionally tiny (≤2% of equity per order) because MPPM at
  gamma = 10 punishes variance and floors liquidations.

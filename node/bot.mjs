#!/usr/bin/env node
// Breakwater Perps Momentum — live paper-trading bot for predicted.gg.
//
// Why this shape: the race is scored by MPPM at gamma = 10, which punishes
// variance hard ((gamma/2) * sigma^2) and floors any liquidation at -100.
// So this bot trades like a breakwater, not a speedboat: three liquid USD
// perpetuals, a slow trend tilt, notionals so small that effective leverage
// stays far below 1x, and no order larger than 2% of equity.
//
// Strategy, per tranche:
//   1. Read mids for BTC / ETH / SOL from Hyperliquid's public info endpoint
//      (predicted.gg serves account and positions, but no market prices).
//   2. Keep a slow exponential average of each mid in the state file. The
//      signed distance of price from that average, squashed through tanh,
//      is the conviction for that asset: above trend -> long tilt, below
//      trend -> short tilt, near trend -> nearly flat.
//   3. Target notional per asset = conviction * 1.5% of equity. Rebalance
//      toward the target with one crossing limit order per asset, capped at
//      2% of equity, skipping dust adjustments under $40.
//   4. On the very first tranche there is no trend history yet, so the bot
//      seeds the averages and takes a small neutral long basket (0.75% of
//      equity per asset) instead of sitting out the opening days flat.
//
// Safety rails:
//   - Only symbols matching <BASE>-PERP.HYPERLIQUID are ever sent, always
//     with asset_class "crypto". Spot symbols are refused locally.
//   - Dry-run is the default. Orders are only placed with --live.
//   - Every order carries client_order_id mf1.<COMMIT8>.<n>, where COMMIT8
//     comes from the environment and n is a monotonic counter persisted in
//     the state file (incremented before each send, so a crash can waste a
//     number but never reuse one).
//   - The API key is read from CT_API_KEY at runtime and never written to
//     disk or logged.
//
// Usage:
//   COMMIT8=<8 hex> CT_API_KEY=... node node/bot.mjs            # dry run, loop
//   COMMIT8=<8 hex> CT_API_KEY=... node node/bot.mjs --live --once
//
// Optional env: PREDICTED_API_URL (default https://api.predicted.gg),
// BOT_STATE_FILE (default ./breakwater-state.json next to this file),
// TRANCHE_MINUTES (loop cadence, default 240).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API_BASE = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const API_KEY = process.env.CT_API_KEY || "";
const COMMIT8 = (process.env.COMMIT8 || "").toLowerCase();
const LIVE = process.argv.includes("--live");
const ONCE = process.argv.includes("--once");
const TRANCHE_MINUTES = Number(process.env.TRANCHE_MINUTES || 240);

const ASSETS = ["BTC", "ETH", "SOL"];
const MAX_ORDER_FRACTION = 0.02; // hard cap: 2% of equity per order
const TARGET_FRACTION = 0.015; // full-conviction target: 1.5% of equity per asset
const SEED_FRACTION = 0.0075; // first-tranche neutral basket leg
const MIN_TRADE_USD = 40; // skip dust rebalances
const EMA_ALPHA = 0.08; // slow average: roughly a 12-tranche memory
const CROSS_BPS = 25; // limit price crosses the mid by 25 bps so it fills

const here = dirname(fileURLToPath(import.meta.url));
const STATE_PATH = process.env.BOT_STATE_FILE || join(here, "breakwater-state.json");

// ---------------------------------------------------------------- state ---

function loadState() {
  if (existsSync(STATE_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
      return { counter: 0, ema: {}, tranches: 0, ...parsed };
    } catch {
      console.error(`warning: unreadable state file ${STATE_PATH}, starting fresh`);
    }
  }
  return { counter: 0, ema: {}, tranches: 0 };
}

function saveState(state) {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n");
}

// ------------------------------------------------------------ predicted ---

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep body null; error path prints raw text */
  }
  if (!res.ok) {
    throw new Error(`${options.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  }
  return body;
}

function firstNumber(obj, keys) {
  for (const key of keys) {
    const value = Number(obj?.[key]);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return null;
}

async function fetchEquity() {
  const account = await api("/v1/account");
  const root = account?.account ?? account;
  const equity = firstNumber(root, ["equity", "account_value", "equity_usd", "balance", "cash"]);
  if (equity === null) {
    console.error("warning: could not read equity from /v1/account, assuming 100000");
    return 100000;
  }
  return equity;
}

// Current signed notional per perp symbol, from /v1/positions. The response
// shape is read defensively: array or {positions: [...]}, qty signed or
// paired with a side field.
async function fetchPositionNotionals(mids) {
  const notionals = {};
  let payload;
  try {
    payload = await api("/v1/positions");
  } catch (err) {
    console.error(`warning: positions unavailable (${err.message}); assuming flat`);
    return notionals;
  }
  const rows = Array.isArray(payload) ? payload : payload?.positions ?? [];
  for (const row of rows) {
    const symbol = row.symbol ?? row.instrument ?? "";
    if (!/-PERP\.HYPERLIQUID$/.test(symbol)) continue;
    const base = symbol.split("-")[0];
    let qty = Number(row.qty ?? row.quantity ?? row.size ?? 0);
    if (!Number.isFinite(qty) || qty === 0) continue;
    const side = String(row.side ?? "").toLowerCase();
    if (qty > 0 && (side === "short" || side === "sell")) qty = -qty;
    const mark = Number(row.mark_price ?? row.entry_price ?? mids[base] ?? 0);
    if (mark > 0) notionals[base] = (notionals[base] ?? 0) + qty * mark;
  }
  return notionals;
}

// Per-symbol quantity rules, if the instruments list is reachable. Failure
// is non-fatal: conservative defaults below still produce valid quantities
// for BTC/ETH/SOL at these notionals.
async function fetchInstrumentRules() {
  const rules = {};
  try {
    const payload = await api("/v1/instruments?asset_class=crypto");
    const rows = Array.isArray(payload) ? payload : payload?.instruments ?? [];
    for (const row of rows) {
      const symbol = row.symbol ?? row.name ?? "";
      if (!/-PERP\.HYPERLIQUID$/.test(symbol)) continue;
      rules[symbol] = {
        minQty: Number(row.min_qty ?? row.min_quantity ?? 0) || 0,
        increment: Number(row.qty_increment ?? row.quantity_increment ?? row.step_size ?? 0) || 0,
      };
    }
  } catch (err) {
    console.error(`warning: instruments list unavailable (${err.message}); using defaults`);
  }
  return rules;
}

// ---------------------------------------------------------------- prices ---

async function fetchMids() {
  const res = await fetch("https://api.hyperliquid.xyz/info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "allMids" }),
  });
  if (!res.ok) throw new Error(`hyperliquid allMids -> ${res.status}`);
  const all = await res.json();
  const mids = {};
  for (const base of ASSETS) {
    const mid = Number(all[base]);
    if (!Number.isFinite(mid) || mid <= 0) throw new Error(`no mid price for ${base}`);
    mids[base] = mid;
  }
  return mids;
}

// ---------------------------------------------------------------- orders ---

const QTY_DECIMALS = { BTC: 5, ETH: 4, SOL: 2 }; // venue increments, verified live
function roundQty(rawQty, rule, base) {
  let qty = Math.abs(rawQty);
  if (rule?.increment > 0) {
    qty = Math.floor(qty / rule.increment) * rule.increment;
  }
  const dec = QTY_DECIMALS[base] ?? 5;
  qty = Math.floor(qty * 10 ** dec) / 10 ** dec;
  qty = Number(qty.toFixed(dec));
  if (rule?.minQty > 0 && qty < rule.minQty) return 0;
  return qty;
}

async function placeOrder(state, { symbol, side, qty, limitPrice }) {
  if (!/^[A-Z0-9]+-PERP\.HYPERLIQUID$/.test(symbol)) {
    throw new Error(`refusing non-perp symbol ${symbol}`);
  }
  // Only a live send consumes a counter number; a dry run merely previews
  // the tag the next live order would carry.
  const nextCounter = state.counter + 1;
  const clientOrderId = `mf1.${COMMIT8}.${nextCounter}`;
  if (LIVE) {
    state.counter = nextCounter;
    saveState(state); // persist before sending: a crash wastes, never reuses
  }

  const order = {
    symbol,
    asset_class: "crypto",
    side,
    type: "limit",
    qty: String(qty),
    limit_price: limitPrice.toFixed(2),
    time_in_force: "day", // venue accepts only day/gtc; limit is 25bps through mid
    client_order_id: clientOrderId,
  };

  if (!LIVE) {
    console.log(`[dry-run] would place ${JSON.stringify(order)}`);
    return null;
  }
  const result = await api("/v1/orders", { method: "POST", body: JSON.stringify(order) });
  console.log(`placed ${clientOrderId}: ${side} ${qty} ${symbol} @ ${order.limit_price} -> ${JSON.stringify(result).slice(0, 200)}`);
  return result;
}

// ---------------------------------------------------------------- tranche ---

async function runTranche(state) {
  const [mids, equity, rules] = await Promise.all([fetchMids(), fetchEquity(), fetchInstrumentRules()]);
  const current = await fetchPositionNotionals(mids);
  const firstTranche = state.tranches === 0;

  console.log(
    `tranche ${state.tranches + 1} (${LIVE ? "LIVE" : "dry-run"}) equity=${equity.toFixed(2)} ` +
      ASSETS.map((b) => `${b}=${mids[b]}`).join(" "),
  );

  for (const base of ASSETS) {
    const symbol = `${base}-PERP.HYPERLIQUID`;
    const mid = mids[base];

    let targetUsd;
    if (firstTranche || !state.ema[base]) {
      targetUsd = SEED_FRACTION * equity;
    } else {
      const deviation = (mid - state.ema[base]) / state.ema[base];
      // tanh squashes a 1% deviation to ~0.76 conviction, 0.25% to ~0.24:
      // the bot leans with the trend but rarely goes to full size.
      const conviction = Math.tanh(deviation / 0.01);
      targetUsd = conviction * TARGET_FRACTION * equity;
    }

    const heldUsd = current[base] ?? 0;
    let deltaUsd = targetUsd - heldUsd;
    const cap = MAX_ORDER_FRACTION * equity;
    deltaUsd = Math.max(-cap, Math.min(cap, deltaUsd));

    console.log(
      `  ${symbol}: held=$${heldUsd.toFixed(2)} target=$${targetUsd.toFixed(2)} delta=$${deltaUsd.toFixed(2)}`,
    );
    if (Math.abs(deltaUsd) < MIN_TRADE_USD) continue;

    const side = deltaUsd > 0 ? "buy" : "sell";
    const qty = roundQty(deltaUsd / mid, rules[symbol], base);
    if (qty <= 0) {
      console.log(`  ${symbol}: quantity rounds below minimum, skipping`);
      continue;
    }
    const rawLimit = mid * (side === "buy" ? 1 + CROSS_BPS / 10000 : 1 - CROSS_BPS / 10000);
    // Venue price tick is 5 significant figures (BTC tick 1 at ~49821,
    // verified live). Round through the mid: buys up, sells down.
    const tick = 10 ** (Math.floor(Math.log10(rawLimit)) - 4);
    const limitPrice = (side === "buy" ? Math.ceil(rawLimit / tick) : Math.floor(rawLimit / tick)) * tick;
    await placeOrder(state, { symbol, side, qty, limitPrice });
  }

  for (const base of ASSETS) {
    state.ema[base] = state.ema[base]
      ? state.ema[base] + EMA_ALPHA * (mids[base] - state.ema[base])
      : mids[base];
  }
  state.tranches += 1;
  state.lastTrancheAt = new Date().toISOString();
  saveState(state);
}

// ------------------------------------------------------------------- main ---

async function main() {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error("COMMIT8 env var must be the first 8 hex chars of the submitted commit");
    process.exit(2);
  }
  if (!API_KEY) {
    console.error("CT_API_KEY env var is required (never hard-code it)");
    process.exit(2);
  }

  const state = loadState();
  await runTranche(state);
  if (ONCE) return;

  console.log(`looping every ${TRANCHE_MINUTES} minutes; Ctrl-C to stop`);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, TRANCHE_MINUTES * 60_000));
    try {
      await runTranche(state);
    } catch (err) {
      console.error(`tranche failed, will retry next cycle: ${err.message}`);
    }
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

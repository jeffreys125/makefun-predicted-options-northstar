// Northstar Options Calm — paper-only bear put spread bot for predicted.gg.
//
// Strategy: each run, rank a small watchlist of US underlyings by 20-day
// price momentum (Stooq daily closes, free public data, no key). The
// underlying with the most negative momentum gets at most two defined-risk
// bear put verticals: buy a near-the-money put, sell a further out-of-the-money
// put of the same expiry. Both legs are sent as separate single-leg limit
// orders, tagged mf1.<commit8>.<n>, so a rejected short wing is visible
// instead of hidden inside a combo.
//
// Paper only. No deposits, no real money, no wallet actions. The API key is
// read from CT_API_KEY at runtime and never printed or logged.

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, resolve } from "node:path";

const API_BASE = process.env.PREDICTED_API_BASE ?? "https://api.predicted.gg";
const COMMIT8 = process.env.RACE_COMMIT8 ?? "";
const DRY_RUN = process.env.DRY_RUN === "1";
const STATE_PATH = process.env.STATE_PATH ?? resolve(process.cwd(), "state.json");
const WATCHLIST = ["NVDA", "IWM", "MSFT", "AAPL", "SPY", "QQQ"];
const MAX_SPREADS_PER_SYMBOL = 2;
const MAX_DEBIT_PER_SHARE = 2.0; // dollars per share of underlying
const FAR_LEG_GAP_PCT = 0.07; // far put strike ~7% below the near put strike
const MIN_DAYS_TO_EXPIRY = 2;
const MOMENTUM_LOOKBACK = 20;

function fail(message) {
  console.error(`[bot] fatal: ${message}`);
  process.exit(1);
}

function apiKey() {
  const key = process.env.CT_API_KEY ?? "";
  if (!key && !DRY_RUN) fail("CT_API_KEY is not set");
  return key;
}

async function api(path, { method = "GET", body = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  const key = apiKey();
  if (key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const detail = data?.error ?? data?.reason ?? data?.message ?? text;
    throw new Error(`HTTP ${res.status} ${method} ${path}: ${detail}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// Local state: order counter, spreads already opened, cached daily closes.
// ---------------------------------------------------------------------------
function loadState() {
  if (!existsSync(STATE_PATH)) {
    return { nextOrder: 1, spreads: [], closes: {}, lastRun: null };
  }
  const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8"));
  return {
    nextOrder: Number(parsed.nextOrder) || 1,
    spreads: Array.isArray(parsed.spreads) ? parsed.spreads : [],
    closes: parsed.closes && typeof parsed.closes === "object" ? parsed.closes : {},
    lastRun: parsed.lastRun ?? null,
  };
}

function saveState(state) {
  const dir = dirname(STATE_PATH);
  if (dir) mkdirSync(dir, { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  // Atomic publish: readers never see a half-written state file.
  renameSync(tmp, STATE_PATH);
}

// ---------------------------------------------------------------------------
// Market data: 20-day momentum from Stooq daily closes (public, keyless).
// ---------------------------------------------------------------------------
const UA = { "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36" };

async function fetchClosesStooq(symbol) {
  const url = `https://stooq.com/q/d/l/?s=${symbol.toLowerCase()}.us&i=d`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Stooq HTTP ${res.status} for ${symbol}`);
  const lines = (await res.text()).trim().split("\n").slice(1);
  const closes = [];
  for (const line of lines) {
    const parts = line.split(",");
    const close = Number(parts[4]);
    if (Number.isFinite(close)) closes.push(close);
  }
  return closes;
}

async function fetchClosesYahoo(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=1mo&interval=1d`;
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Yahoo HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const closes = doc?.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
  return closes.filter((c) => Number.isFinite(c));
}

async function fetchCloses(symbol, cached) {
  // Yahoo first: Stooq rejects Node's TLS fingerprint with 403 even with a
  // browser User-Agent, so it stays only as a fallback.
  let closes = [];
  try {
    closes = await fetchClosesYahoo(symbol);
  } catch (err) {
    console.error(`[bot] Yahoo failed for ${symbol}: ${err.message}; trying Stooq`);
    try {
      closes = await fetchClosesStooq(symbol);
    } catch (err2) {
      console.error(`[bot] Stooq failed for ${symbol}: ${err2.message}`);
    }
  }
  if (closes.length >= MOMENTUM_LOOKBACK + 1) {
    return closes.slice(-(MOMENTUM_LOOKBACK + 1));
  }
  if (Array.isArray(cached) && cached.length >= MOMENTUM_LOOKBACK + 1) {
    console.log(`[bot] ${symbol}: using ${cached.length} cached closes`);
    return cached.slice(-(MOMENTUM_LOOKBACK + 1));
  }
  throw new Error(`${symbol}: only ${closes.length} closes, need ${MOMENTUM_LOOKBACK + 1}`);
}

function momentum(closes) {
  const now = closes[closes.length - 1];
  const then = closes[0];
  return now / then - 1;
}

// ---------------------------------------------------------------------------
// Option chain: pick the nearest expiry and the two put strikes we need.
// ---------------------------------------------------------------------------
function normalizeInstrument(raw) {
  const symbol = raw.symbol ?? raw.occ_symbol ?? raw.name;
  const strike = Number(raw.strike ?? raw.strike_price);
  const expiryRaw = raw.expiration ?? raw.expiry ?? raw.expiration_date;
  const kindRaw = String(raw.option_type ?? raw.right ?? raw.kind ?? "").toLowerCase();
  const bid = Number(raw.bid);
  const ask = Number(raw.ask);
  if (!symbol || !Number.isFinite(strike) || !expiryRaw) return null;
  const expiry = new Date(expiryRaw);
  if (Number.isNaN(expiry.getTime())) return null;
  const daysToExpiry = Math.max(
    0,
    Math.round((expiry.getTime() - Date.now()) / 86_400_000),
  );
  const kind = kindRaw.startsWith("p") ? "put" : kindRaw.startsWith("c") ? "call" : null;
  if (!kind) return null;
  return { symbol, strike, expiry: expiryRaw, daysToExpiry, kind, bid, ask };
}

function pickLegs(instruments, underlyingPrice) {
  const puts = instruments
    .map((inst) => normalizeInstrument(inst))
    .filter(Boolean)
    .filter((leg) => leg.kind === "put" && leg.daysToExpiry >= MIN_DAYS_TO_EXPIRY)
    .sort((a, b) => a.daysToExpiry - b.daysToExpiry || a.strike - b.strike);
  if (puts.length === 0) return null;

  const expiry = puts[0].expiry;
  const sameExpiry = puts.filter((leg) => leg.expiry === expiry);
  const near = sameExpiry.reduce((best, leg) => {
    const dist = Math.abs(leg.strike - underlyingPrice);
    return !best || dist < Math.abs(best.strike - underlyingPrice) ? leg : best;
  }, null);
  if (!near) return null;
  const farTarget = near.strike * (1 - FAR_LEG_GAP_PCT);
  const far = sameExpiry
    .filter((leg) => leg.strike < near.strike)
    .reduce((best, leg) => {
      const dist = Math.abs(leg.strike - farTarget);
      return !best || dist < Math.abs(best.strike - farTarget) ? leg : best;
    }, null);
  if (!far) return null;
  return { near, far, expiry };
}

function spreadTooWide(leg) {
  if (!Number.isFinite(leg.bid) || !Number.isFinite(leg.ask) || leg.ask <= 0) return true;
  const mid = (leg.bid + leg.ask) / 2;
  if (mid <= 0) return true;
  // The venue refuses a spread over 10% of mid; stay well inside it.
  return (leg.ask - leg.bid) / mid > 0.08;
}

// ---------------------------------------------------------------------------
// Orders: one tag per order, counter persisted in state.
// ---------------------------------------------------------------------------
function nextTag(state) {
  const tag = `mf1.${COMMIT8}.${state.nextOrder}`;
  state.nextOrder += 1;
  return tag;
}

async function placeOrder(state, { symbol, side, qty, limitPrice, note }) {
  const tag = nextTag(state);
  const payload = {
    symbol,
    asset_class: "option",
    side,
    qty: String(qty),
    type: "limit",
    limit_price: String(limitPrice),
    time_in_force: "day",
    client_order_id: tag,
  };
  if (DRY_RUN) {
    console.log(`[dry-run] would place ${side} ${qty}x ${symbol} @ ${limitPrice} tag=${tag} (${note})`);
    return { dryRun: true, client_order_id: tag };
  }
  const placed = await api("/v1/orders", { method: "POST", body: payload });
  console.log(`[bot] placed ${side} ${qty}x ${symbol} @ ${limitPrice} tag=${tag} id=${placed?.order?.id ?? placed?.id ?? "?"}`);
  return placed;
}

function inRegularSession(now = new Date()) {
  const day = now.getUTCDay();
  if (day === 0 || day === 6) return false;
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  // NYSE regular session 9:30-16:00 ET = 14:30-21:00 UTC (EST, winter).
  return minutes >= 14 * 60 + 30 && minutes < 21 * 60;
}

// ---------------------------------------------------------------------------
// Main run.
// ---------------------------------------------------------------------------
async function main() {
  if (!COMMIT8) fail("RACE_COMMIT8 is not set");
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) fail(`RACE_COMMIT8 must be 8 hex chars, got ${COMMIT8}`);
  apiKey();

  const state = loadState();
  const account = DRY_RUN ? { equity: "100000" } : await api("/v1/account");
  const equity = Number(account?.equity ?? account?.account?.equity ?? 100000);
  console.log(`[bot] equity=${equity} dryRun=${DRY_RUN} commit8=${COMMIT8}`);

  // Rank the watchlist by 20-day momentum, most negative first.
  const ranked = [];
  for (const symbol of WATCHLIST) {
    try {
      const closes = await fetchCloses(symbol, state.closes[symbol]);
      state.closes[symbol] = closes;
      const mom = momentum(closes);
      ranked.push({ symbol, momentum: mom, price: closes[closes.length - 1] });
      console.log(`[bot] ${symbol} 20d momentum ${(mom * 100).toFixed(2)}% last=${closes[closes.length - 1]}`);
    } catch (err) {
      console.error(`[bot] momentum unavailable for ${symbol}: ${err.message}`);
    }
  }
  ranked.sort((a, b) => a.momentum - b.momentum);
  if (ranked.length === 0) fail("no momentum data for any symbol");

  if (!DRY_RUN && !inRegularSession()) {
    console.log("[bot] outside NYSE regular session; no orders placed");
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  const target = ranked[0];
  if (target.momentum >= 0) {
    console.log(`[bot] weakest momentum is ${target.symbol} at ${(target.momentum * 100).toFixed(2)}% (not negative); no new spreads`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  const opened = state.spreads.filter(
    (s) => s.underlying === target.symbol && s.status !== "closed",
  ).length;
  const room = MAX_SPREADS_PER_SYMBOL - opened;
  if (room <= 0) {
    console.log(`[bot] ${target.symbol} already has ${opened} open spreads (max ${MAX_SPREADS_PER_SYMBOL}); nothing to add`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  if (DRY_RUN) {
    // Exercise the leg picker on a synthetic chain so a dry run also
    // proves the spread-selection logic, not just the momentum ranking.
    const expiry = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    const fakeChain = [96, 98, 100, 102, 104].map((strike) => ({
      symbol: `${target.symbol}270109P${String(strike * 1000).padStart(8, "0")}`,
      strike,
      expiration: expiry,
      option_type: "put",
      bid: 1.2,
      ask: 1.3,
    }));
    const testLegs = pickLegs(fakeChain, 101);
    if (!testLegs || testLegs.near.strike !== 100 || testLegs.far.strike >= 100) {
      fail("synthetic leg pick failed: expected near=100, far<100");
    }
    console.log(`[dry-run] leg picker ok: near=${testLegs.near.symbol} far=${testLegs.far.symbol}`);
    console.log(`[dry-run] would fetch option chain for ${target.symbol} and open ${room} bear put spread(s)`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  const chain = await api(`/v1/instruments?underlying=${target.symbol}&asset_class=option`);
  const instruments = Array.isArray(chain) ? chain : chain?.instruments ?? [];
  const legs = pickLegs(instruments, target.price);
  if (!legs) {
    console.log(`[bot] no usable put pair for ${target.symbol} at price ${target.price}`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }
  if (spreadTooWide(legs.near) || spreadTooWide(legs.far)) {
    console.log(`[bot] quotes too wide for ${target.symbol} ${legs.expiry}; skipping`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  const debit = legs.near.ask - legs.far.bid;
  if (debit > MAX_DEBIT_PER_SHARE) {
    console.log(`[bot] spread debit $${debit.toFixed(2)} exceeds cap $${MAX_DEBIT_PER_SHARE}; skipping`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }

  // Long leg first (buy the near put), then the short wing (sell the far put).
  // If the short wing is refused, the naked long leg is reported loudly and
  // recorded so a later run can unwind it instead of silently doubling down.
  const spread = {
    underlying: target.symbol,
    expiry: legs.expiry,
    near: legs.near.symbol,
    far: legs.far.symbol,
    debit,
    status: "open",
    openedAt: new Date().toISOString(),
  };
  try {
    await placeOrder(state, {
      symbol: legs.near.symbol,
      side: "buy",
      qty: 1,
      limitPrice: legs.near.ask.toFixed(2),
      note: "bear put spread long leg",
    });
    spread.longTag = `mf1.${COMMIT8}.${state.nextOrder - 1}`;
  } catch (err) {
    console.error(`[bot] long leg refused for ${target.symbol}: ${err.message}`);
    state.lastRun = new Date().toISOString();
    saveState(state);
    return;
  }
  try {
    await placeOrder(state, {
      symbol: legs.far.symbol,
      side: "sell",
      qty: 1,
      limitPrice: legs.far.bid.toFixed(2),
      note: "bear put spread short leg",
    });
    spread.shortTag = `mf1.${COMMIT8}.${state.nextOrder - 1}`;
  } catch (err) {
    spread.status = "naked-long";
    state.spreads.push(spread);
    state.lastRun = new Date().toISOString();
    saveState(state);
    console.error(
      `[bot] WARNING naked long leg: short wing refused for ${target.symbol} ${legs.far.symbol}: ${err.message}. ` +
        `Long leg ${spread.longTag} is open without its hedge; unwind it manually or on the next run.`,
    );
    return;
  }
  state.spreads.push(spread);
  state.lastRun = new Date().toISOString();
  saveState(state);
  console.log(`[bot] opened bear put spread ${target.symbol} ${legs.near.symbol} / ${legs.far.symbol} debit $${debit.toFixed(2)}`);
}

main().catch((err) => fail(err.message));

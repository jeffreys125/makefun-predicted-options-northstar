// Northstar Options Calm — live paper bot for predicted-options-all-week-01.
//
// Strategy (tuned for MPPM gamma=10, which heavily penalises variance):
//   * Defined-risk vertical debit spreads only — never naked short options,
//     never a lottery ticket. Max loss per spread is the debit paid, known
//     before entry; the short wing also cancels much of the long leg's theta.
//   * Direction from blended 5/20-day momentum of the underlying (Yahoo daily
//     closes, free, no key): rising names get bull call spreads, falling
//     names get bear put spreads. Trade the three strongest absolute signals
//     among liquid US listed option underlyings (SPY, QQQ, IWM, NVDA, GLD,
//     TLT, AAPL, MSFT) so at least one US listed option fill puts the window
//     on the NYSE trading-day grid.
//   * Small sizing: estimated total debit budget <= 4% of equity, <= 1.5% per
//     name, at most 2 spreads per name, added one tranche per run (a simple
//     time-spread entry). The other ~96% of equity stays in cash, so daily
//     variance is tiny against the gamma=10 penalty.
//   * Exits: momentum sign flip, spread mark below 40% of debit paid
//     (stop-loss), or flattening in the final session (FLATTEN=1, or after
//     2027-01-04T19:00Z) so nothing is left to assignment/expiry risk.
//   * Leg order matters: opening buys the long leg before selling the wing;
//     closing buys back the short leg before selling the long leg, so the
//     account is never naked short even if a leg is refused.
//   * Every order is tagged client_order_id "mf1.<commit8>.<n>".
//
// Env: CT_API_KEY (required), RACE_COMMIT8 (required, 8 hex of submitted
// commit), DRY_RUN=1 prints orders without sending, FLATTEN=1 closes all.
// State (order counter + open spreads) lives outside the repo in
// ~/.predicted/options-state.json; positions are re-read from the API each
// run and used to reconcile that state.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const FLATTEN_AT = Date.parse('2027-01-04T19:00:00Z');
const FLATTEN = process.env.FLATTEN === '1' || Date.now() >= FLATTEN_AT;
if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 required (8 hex chars)');

const EXPIRY = '270115'; // 15 Jan 2027 monthly, after the race ends 4 Jan
const UNIVERSE = ['SPY', 'QQQ', 'IWM', 'NVDA', 'GLD', 'TLT', 'AAPL', 'MSFT'];
const MAX_NAMES = 3;
const MAX_SPREADS_PER_NAME = 2;
const DEBIT_BUDGET_FRAC = 0.04; // of equity, all names combined
const DEBIT_PER_NAME_FRAC = 0.015;
const STOP_FRAC = 0.4; // close if mark < 40% of debit paid
// Rough ATM implied vols, only used to estimate debit for sizing/logging.
const IV = { SPY: 0.16, QQQ: 0.2, IWM: 0.22, NVDA: 0.42, GLD: 0.18, TLT: 0.13, AAPL: 0.26, MSFT: 0.24 };

const statePath = resolve(homedir(), '.predicted', 'options-state.json');
let state = { n: 0, spreads: [] };
try { state = { ...state, ...JSON.parse(readFileSync(statePath, 'utf8')) }; } catch { /* fresh */ }
function saveState() {
  if (DRY) return; // a dry run must not consume order numbers or fake spreads
  mkdirSync(resolve(homedir(), '.predicted'), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2), { mode: 0o600 });
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** Yahoo daily closes plus the live price; throws if history is too short. */
async function closes(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?range=3mo&interval=1d`;
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 northstar-options-calm/1.0' } });
  if (!res.ok) throw new Error(`yahoo ${symbol}: HTTP ${res.status}`);
  const result = (await res.json()).chart?.result?.[0];
  const out = (result?.indicators?.quote?.[0]?.close || []).filter((x) => Number.isFinite(x) && x > 0);
  const live = result?.meta?.regularMarketPrice;
  if (Number.isFinite(live) && live > 0) out.push(live);
  if (out.length < 25) throw new Error(`yahoo ${symbol}: only ${out.length} closes`);
  return out;
}

/** Strike grid: $1 for TLT, $5 for the rest of the universe. */
function grid(symbol) { return symbol === 'TLT' ? 1 : 5; }
function roundStrike(symbol, price) {
  const g = grid(symbol);
  return Math.max(g, Math.round(price / g) * g);
}
/** OCC symbol, e.g. SPY270115C00735000. */
function occ(symbol, kind, strike) {
  const k = String(Math.round(strike * 1000)).padStart(8, '0');
  return `${symbol}${EXPIRY}${kind}${k}`;
}

/** Normal CDF approximation for the debit estimate. */
function ncdf(x) {
  return 0.5 * (1 + Math.tanh(0.7978845608 * x * (1 + 0.044715 * x * x)));
}
/** Black-Scholes price (no rates/dividends) — sizing estimate only. */
function bsPrice(spot, strike, years, vol, kind) {
  const d1 = (Math.log(spot / strike) + 0.5 * vol * vol * years) / (vol * Math.sqrt(years));
  const d2 = d1 - vol * Math.sqrt(years);
  return kind === 'C'
    ? spot * ncdf(d1) - strike * ncdf(d2)
    : strike * ncdf(-d2) - spot * ncdf(-d1);
}

/**
 * Plan one vertical debit spread for a name: long the at-the-money leg,
 * short a wing about 3.5% away in the profit direction.
 */
function planSpread(symbol, spot, direction) {
  const kind = direction > 0 ? 'C' : 'P';
  const longStrike = roundStrike(symbol, spot);
  const width = Math.max(grid(symbol), roundStrike(symbol, spot * 0.035));
  const shortStrike = direction > 0 ? longStrike + width : longStrike - width;
  const years = Math.max(1, (Date.parse('2027-01-15T21:00:00Z') - Date.now()) / 86400000) / 365;
  const vol = IV[symbol] || 0.25;
  const debit = Math.max(
    0.05,
    bsPrice(spot, longStrike, years, vol, kind) - bsPrice(spot, shortStrike, years, vol, kind),
  );
  return {
    symbol,
    direction,
    long: occ(symbol, kind, longStrike),
    short: occ(symbol, kind, shortStrike),
    estDebitUsd: debit * 100, // one contract covers 100 shares
  };
}

async function placeOrder(side, symbol, qty = 1) {
  state.n += 1;
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.n}`,
    symbol,
    asset_class: 'option',
    side,
    type: 'market',
    qty: String(qty),
    time_in_force: 'day',
  };
  if (DRY) {
    console.log('DRY', JSON.stringify(body));
    return { dry: true };
  }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  console.log('order', body.client_order_id, side, qty, symbol, '->',
    accepted.order?.status || accepted.receipt?.order_id || 'accepted');
  saveState();
  return accepted;
}

/** Close one spread: buy back the short wing first, then sell the long leg. */
async function closeSpread(spread, why) {
  console.log(`closing ${spread.symbol} spread (${why}): ${spread.long} / ${spread.short}`);
  await placeOrder('buy', spread.short);
  await placeOrder('sell', spread.long);
  state.spreads = state.spreads.filter((s) => s !== spread);
  saveState();
}

async function main() {
  const account = await api('/v1/account');
  const equity = Number(account.equity ?? account.cash ?? 0);
  const posList = await api('/v1/positions');
  const held = new Map();
  for (const p of posList.items || []) {
    held.set(p.symbol, {
      qty: Number(p.qty ?? 0),
      mark: p.mark_price != null ? Number(p.mark_price) : null,
    });
  }
  console.log(`equity=$${equity.toFixed(2)} cash=$${account.cash} ` +
    `positions=${JSON.stringify([...held].map(([s, v]) => [s, v.qty]))} flatten=${FLATTEN}`);

  // Reconcile saved spreads against live positions: drop spreads whose long
  // leg is gone, so a manual close or assignment cannot wedge the bot.
  state.spreads = state.spreads.filter((s) => (held.get(s.long)?.qty || 0) > 0);

  const scored = [];
  for (const sym of UNIVERSE) {
    try {
      const c = await closes(sym);
      const last = c[c.length - 1];
      const mom20 = last / c[c.length - 21] - 1;
      const mom5 = last / c[c.length - 6] - 1;
      scored.push({ sym, last, score: 0.7 * mom20 + 0.3 * mom5 });
      console.log(`${sym} last=${last} mom20=${(mom20 * 100).toFixed(2)}% mom5=${(mom5 * 100).toFixed(2)}%`);
    } catch (err) {
      console.error(`signal ${sym}: ${err.message}`);
    }
  }
  const bySymbol = new Map(scored.map((s) => [s.sym, s]));
  const picks = [...scored]
    .filter((s) => Math.abs(s.score) > 0.002)
    .sort((a, b) => Math.abs(b.score) - Math.abs(a.score))
    .slice(0, MAX_NAMES);
  console.log('picks:', picks.map((p) => `${p.sym}${p.score > 0 ? '+' : '-'}`).join(',') || '(none)');

  // Exits first: flatten, sign flip, or stop-loss on the spread mark.
  for (const spread of [...state.spreads]) {
    const signal = bySymbol.get(spread.symbol);
    const longMark = held.get(spread.long)?.mark;
    const shortMark = held.get(spread.short)?.mark;
    const markUsd = longMark != null && shortMark != null ? (longMark - shortMark) * 100 : null;
    if (FLATTEN) await closeSpread(spread, 'flatten');
    else if (signal && Math.sign(signal.score) !== spread.direction) {
      await closeSpread(spread, 'momentum flip');
    } else if (markUsd != null && spread.estDebitUsd > 0 && markUsd < STOP_FRAC * spread.estDebitUsd) {
      await closeSpread(spread, `stop mark $${markUsd.toFixed(0)} < ${STOP_FRAC} x debit`);
    }
  }
  if (FLATTEN) { console.log('flattened; done'); return; }

  // Entries: one new tranche per picked name per run, inside debit budgets.
  let debitUsed = state.spreads.reduce((sum, s) => sum + (s.estDebitUsd || 0), 0);
  for (const pick of picks) {
    const mine = state.spreads.filter((s) => s.symbol === pick.sym);
    if (mine.length >= MAX_SPREADS_PER_NAME) continue;
    if (mine.length && mine[0].direction !== Math.sign(pick.score)) continue;
    const plan = planSpread(pick.sym, pick.last, Math.sign(pick.score));
    const nameDebit = mine.reduce((sum, s) => sum + (s.estDebitUsd || 0), 0);
    if (nameDebit + plan.estDebitUsd > equity * DEBIT_PER_NAME_FRAC) {
      console.log(`skip ${pick.sym}: per-name debit budget`);
      continue;
    }
    if (debitUsed + plan.estDebitUsd > equity * DEBIT_BUDGET_FRAC) {
      console.log(`skip ${pick.sym}: total debit budget`);
      continue;
    }
    console.log(`opening ${pick.sym} ${plan.direction > 0 ? 'bull call' : 'bear put'} spread ` +
      `${plan.long} / ${plan.short} est debit $${plan.estDebitUsd.toFixed(0)}`);
    await placeOrder('buy', plan.long);
    try {
      await placeOrder('sell', plan.short);
    } catch (err) {
      // Wing refused: unwind the long leg rather than hold a naked long
      // option the strategy never sized for.
      console.error(`wing refused for ${pick.sym}: ${err.message}; unwinding long leg`);
      await placeOrder('sell', plan.long);
      continue;
    }
    state.spreads.push({ ...plan, openedAt: new Date().toISOString() });
    debitUsed += plan.estDebitUsd;
    saveState();
  }
  console.log(`open spreads=${state.spreads.length} est debit used=$${debitUsed.toFixed(0)}`);
}

main().catch((err) => { console.error(err.message); process.exit(1); });

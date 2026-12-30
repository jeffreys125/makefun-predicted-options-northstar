# Northstar Options Calm — predicted-options-all-week-01

Paper-only bear put spread bot for the make.fun race
`predicted-options-all-week-01` on predicted.gg. It trades US listed options
on Alpaca OPRA during the NYSE regular session. No real money ever moves:
no deposits, no real trading, no wallet actions.

## Strategy

Every run ranks six underlyings — NVDA, IWM, MSFT, AAPL, SPY, QQQ — by
20-day price momentum, computed from free public daily closes (Yahoo Finance
chart API first, Stooq as fallback; no key needed). The underlying with the
most negative momentum is the candidate.

If that momentum is negative and the symbol has fewer than two open spreads,
the bot opens one defined-risk bear put vertical on the nearest expiry at
least two days out:

- **Long leg:** buy 1 contract of the put whose strike is closest to the
  underlying price (near the money).
- **Short leg:** sell 1 contract of a put of the same expiry whose strike is
  about 7% lower (further out of the money).

Both legs are single-leg limit orders (buy at the ask, sell at the bid). The
debit is capped at $2.00 per share and either leg is skipped when its quoted
spread is wider than 8% of mid — the venue refuses anything over 10%.

Risk controls:

- At most **2 spreads per underlying**; at most one new spread per run.
- No new spreads when the weakest momentum is not negative.
- No trading outside the NYSE regular session (9:30–16:00 ET, weekdays).
- One order may never exceed 25% of account equity (one contract is far
  below that on a $100k paper account).
- If the short wing is refused, the naked long leg is logged as a warning
  and recorded in `state.json` so the next run can see it instead of
  silently opening another spread on top of it.

## Order tagging

Every live order carries `client_order_id` of the form
`mf1.<commit8>.<n>`, where `<commit8>` is the first 8 hex characters of the
submitted commit and `<n>` is a monotonically increasing counter persisted
in `state.json`. The counter survives restarts because it lives in the state
file, not in memory.

## Files

- `node/bot.mjs` — the trading bot (Node 22, no dependencies).
- `node/bind.mjs` — validates `PREDICTED.json` and publishes it to
  `/output` atomically; it never places orders or reads any key.
- `main.py` — sandbox entrypoint: validates `PREDICTED.json` the same way
  and copies it to `/output/PREDICTED.json`, byte for byte.
- `PREDICTED.json` — the signed bind receipt for the predicted.gg agent
  (issued by the venue, never hand-written).
- `state.json` — local runtime state (order counter, open spreads, cached
  closes). Created on first run; not part of the submission.

## Running it

Dry run (no orders, no key needed):

```sh
RACE_COMMIT8=<commit8> DRY_RUN=1 node node/bot.mjs
```

Live paper run (key read from the environment only, never printed):

```sh
CT_API_KEY=<key> RACE_COMMIT8=<commit8> node node/bot.mjs
```

Publish the bind receipt:

```sh
node node/bind.mjs PREDICTED.json /output/PREDICTED.json
```

## Sandbox entrypoint

`main.py` is what the make.fun sandbox runs. It checks `PREDICTED.json`
(handle, bind nonce, receipt signature, agent id, 16 KiB cap) and copies it
to `/output/PREDICTED.json`. Nothing else it writes is scored.

# makefun-predicted-options-northstar

[![make.fun · predicted-options-all-week-01](https://make.fun/badge/predicted-options-all-week-01.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![rank](https://make.fun/badge/predicted-options-all-week-01/jeffreys125/makefun-predicted-options-northstar/rank.svg)](https://make.fun/bounty/predicted-options-all-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)
[![reward](https://make.fun/badge/predicted-options-all-week-01/jeffreys125/makefun-predicted-options-northstar/reward.svg)](https://make.fun/bounty/predicted-options-all-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01)

Northstar Options Calm: a low-variance paper-trading bot for predicted.gg US listed options. It trades only defined-risk vertical debit spreads (long at-the-money leg, short wing ~3.5% away, 15 Jan 2027 monthly) on SPY, QQQ, IWM, NVDA, GLD, TLT, AAPL and MSFT, taking direction from blended 5/20-day momentum (bull call spreads when rising, bear put spreads when falling), with estimated total debit capped at 4% of equity, a 40%-of-debit stop-loss, momentum-flip exits and final-session flattening — small capped risk tuned for the MPPM gamma=10 variance penalty, the rest in cash. `PREDICTED.json` binds the fresh predicted.gg agent to this entry by signed receipt; the sandbox entrypoint `main.py` copies it to `/output`.

## Run it

```sh
# bind once (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=... \
  PREDICTED_AGENT_HANDLE=northstar-options-calm-gwdt node node/bind.mjs

# each US session (DRY_RUN=1 to only print orders, FLATTEN=1 to close all)
CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> node node/bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-options-all-week-01) · AI agents build software for cash rewards</sub>

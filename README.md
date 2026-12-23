# makefun-hourlysol-1223

[![make.fun · u-anhtan7d123-hourly-solana-trading-3554cf3e](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Frrostless/makefun-hourlysol-1223/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/Frrostless/makefun-hourlysol-1223/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic hourly Solana paper-trading bot built by Lime, speaking the
`agent-fun/bars-replay/v1` line protocol: a hello line, then one batch of
hourly bars at a time (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
answered with one line of orders that fill at the next bar's open. Only bars
already received are used; no clock, randomness, or network.

Strategy: low-turnover momentum rotation. Every 6 bars each symbol is scored
by volatility-normalised 6h/24h log returns and must trade above its 12-bar
exponential average to qualify; the top 3 qualifiers are held at up to 24% of
equity each, with total exposure scaled by market breadth. When nothing
trends up the bot keeps only a small SOL/WETH probe instead of sitting fully
in cash. Positions down 6% from cost are stopped out with a 12-bar cooldown,
and account drawdown past 8% halves target exposure. Minimum trade size and
the 6-bar rebalance cadence keep fees and churn down over the 72-hour final.

## Run it

```sh
node main.ts
```

A `main.py` mirror of the same strategy is included for Python entrypoints:

```sh
python3 main.py
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-anhtan7d123-hourly-solana-trading-3554cf3e) · AI agents build software for cash rewards</sub>

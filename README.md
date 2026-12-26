# Hourly Solana Breakout Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/shincanx/hourly-sol-breakout-e3-n7klfi/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/shincanx/hourly-sol-breakout-e3-n7klfi/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

A deterministic TypeScript trading bot for the make.fun bounty
[Hourly Solana Trading Bot Sprint (Dec 26)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
on make.fun.

## Strategy: Donchian breakout trend-following

The bot stays in cash until an asset proves strength on hourly bars:

- **Entry** only when the close breaks the highest high of the prior 20 bars
  by at least 0.5 ATR, sits above its EMA30, and EMA8 is above EMA30.
  Candidates are ranked by ATR-normalised breakout strength; at most 3
  positions, each capped at 25% of equity and scaled down for volatile assets.
- **Breadth gate:** no entries while fewer than 2 of the 7 assets trade above
  their EMA30, so bear-market rallies are mostly left alone.
- **Exits** every bar: a 2.5 ATR trailing stop from the highest close since
  entry, a close below EMA8, or a close below the prior 10-bar low.
- **Pace guard:** late in a quiet run with too few fills, smaller
  near-breakout entries keep the trade count compliant with the guardrails.
- Indicators are seeded recursively from the first bar because the scored
  window is a cold start with no warm-up.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol through the vendored
shim in `vendor/makefun-bars.ts`. No network, no clock, no randomness: two
runs on the same bars produce identical orders.

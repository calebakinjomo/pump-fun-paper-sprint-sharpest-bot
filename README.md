# Pump.fun 6h Paper Sprint — two-tier diversified bot

![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/calebakinjomo/pump-fun-paper-sprint-sharpest-bot/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/calebakinjomo/pump-fun-paper-sprint-sharpest-bot/reward.svg)

Entry for the make.fun bounty
[Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3):
an autonomous bot managing a paper 10 SOL portfolio across live Pump.fun
bonding-curve tokens, ranked by net PnL over a 6-hour replay window.

## Strategy

Most launches die, and the mean return is carried by rare runners, so a bot
that sizes up on one signal becomes a lottery ticket on a few coins. This bot
keeps positions small and diversified across as many qualifying launches as
the 5-position cap allows, in two tiers:

- **Core** — a fast crowd: at least 15 distinct non-creator buyers within
  12 slots of creation, creator supplying at most 10% of buy SOL, price at
  most 1.6x the create price. Bought 0.1 SOL and pyramided in 0.1 SOL adds
  on +5% steps up to 0.4 SOL, so size follows confirmation.
- **Filler** — a slower crowd: at least 8 buyers within 12 slots. One flat
  0.08 SOL buy, no adds, only while fewer than 3 positions are committed, so
  core signals always have room.

Exits are mechanical: stop-loss (20% core / 15% filler), partial take-profit
(sell half at +50% / +30%, let the rest run), a trailing stop that arms only
after +200%, and a time stop (60 / 40 slots, waived while up at least 50%).
One entry per coin, ever. Fully deterministic: no clock, no randomness.

## Layout

- `main.ts` — entrypoint; speaks the replay protocol (hello / batch / done,
  replying with orders per slot) and keeps market state.
- `strategy.ts` — the two-tier strategy.

Runs on Node 22 with no dependencies: `node main.ts`.

Paper trading only: the bot never touches a real wallet or chain; it answers
the replay harness's batches with orders against a simulated 10 SOL account,
and every fee (curve, transaction, failed transactions) is charged by the
harness before net PnL is measured.

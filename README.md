[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/eager-otter-56/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/eager-otter-56/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

# Graduation Runway

A deterministic paper-trading bot for the pump.fun 6-hour replay.

The main trades buy bonding curves that already hold a solid amount of real
SOL — near graduation, where there is proven demand, but before the move is
exhausted. A curve only qualifies when it has some age and trading history,
recent SOL flow is buy-dominated with several distinct buyers, and short- and
long-window momentum (log-price differences) say the price is neither rolling
over nor already vertical. Stake size respects the harness per-order cap and
shrinks as equity draws down from its peak; in a deep drawdown no new trades
open at all.

Exits are mechanical: a large take-profit, a stop-loss, a trailing stop that
arms after a decent run, a hard maximum hold, an earlier cut for trades that
go flat, and an exit when a coin stops trading altogether. Each mint is
bought at most once.

Tiny filler trades in younger, strongly trending curves run alongside the
main trades purely to keep the distinct-coin round-trip pace on target when
core setups are scarce. They are capped at two at a time and use much tighter
take-profit, stop-loss, and holding limits.

The bot reads no clock, environment, or randomness: identical input batches
always produce identical orders.

# Native replay & execution
Observe the signal on received bid and ask quotes. Use the native account balance after fills and fees to evaluate returns.

## Replay and compare

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --output receipt.json
```

Signal observation is the default. Use `--execute` for historical account replay. Matching uses the displayed sides and quantities available at order arrival under the configured latency and fee models.

To rerun or compare, retain original UUIDs and use new IDs for writes:

```sh
NEW=$(alphazonai id --format text)
alphazonai studies rerun --id "$NEW" --from-replay "$REPLAY" \
  --token-file "$TOKEN_FILE"
alphazonai studies compare --baseline "$BASELINE" --id "$CANDIDATE" \
  --format text
```

Comparison reads existing completed receipts on the same target, date interval and execution mode, rejects known mismatched environments, and reports `environmentKnown`, `sameConfig` and comparison metrics. Use `--from-replay` with explicit replay arguments when changing the experiment; `--retrospective` is required for a date before the saved research cutoff.

Pass `--factors "$BASE,$CANDIDATE" --paired-observation` to `studies replay` for two independent selections on one clock. Omit ranking weights and execution. Inspect `factor.pairedObservation` for joint, one-sided and empty selections, missing quotes and candidate minus baseline in bp on fully priced pairs. For account questions run separate `--execute` replays. Compare shared loss days in `risk` and actual fills grouped by submission and fill time in `fillOverlap`.

For complete equity fill ledgers, `fillOverlap.equityBuys` reports cumulative buy turnover and the subset filled on both sides for the same instrument and submission time. Turnover counts reused cash each time. See `sessions.maxFillExposure` for peak exposure. Paired observations mark secured puts from bid to ask. Vertical credit spreads compare selections only. Assess their cash result on actual fills for both legs.

## Cash execution mechanics

The native default marketable IOC buys against available offers, exits against bids, and respects whole-unit constraints, cash, reservations, fees, recorded displayed depth and configured latency. Overlapping selected decisions are sized with remaining settled cash; pending buy reservations are unavailable. A sale may not make its cash available for another purchase until settlement according to the configured release rule (`after` default, `open` if broker funds are released before the session).

Optional execution fields are profile-specific: `retry_ns` (normally 60 seconds), `release`, `close_slots_ns`, `exit_on_deselection`, `post_only_entry`, and sizing controls. `close_slots_ns` supplies disjoint pairs of nanosecond offsets from session close; quote-driven reduce-only IOC liquidation may use each window and must arrive before close. Unresolved close invalidates a session.

For a controlled passive comparison set `post_only_entry: true` with `exit_on_deselection` and `close_slots_ns` on a compatible equity quote profile. It uses a resting post-only GTD bid and reserves cash until terminal status; sales remain reduce-only IOC. This is a historical inference, not an estimate of actual queue position. Report missed entries and adverse moves against an identical IOC simulation; do not treat every touch as a guaranteed passive fill. [Detailed cash execution contract](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/historical-cash-slots.md).

## Fees and venue types (v{{VERSION}})

| Native model | Purpose / constraints |
|---|---|
| `FixedFeeModel` (Nautilus) | Supported fixed USD commission, once per order configuration |
| `nautilus_ext.fees:PerShareBaseFeeModel` | USD equities; `rate`, `minimum`, `cap_fraction` decimal strings; accrues a single order minimum/cap across partial fills |
| `nautilus_ext.fees:AlpacaRetailNmsFeeModel` | Versioned historical Alpaca retail NMS rule; includes modeled regulatory fees, not every possible broker/route expense |
| `nautilus_ext.fees:AlpacaRetailOptionsFeeModel` | Versioned US option per-contract regulatory/clearing fees; check date and contract assumptions |
| `nautilus_ext.fees:WeatherTakerFeeModel` | pUSD native BinaryOption, historical Polymarket V2 weather taker schedule (rate 0.01, exponent 1), no post-only entry/option structure |

Match each model with the corresponding `config_path` class in `quant/nautilus_ext/fees.py`, data type, quote currency, historical dated fee schedule, and native venue. Do not double-charge regulatory fees by combining the built-in applicable Alpaca model with the separate `daily_equity_assessments` option. For a generic per-share model with zero base rate/minimum, a dated `daily_equity_assessments` mapping can describe actual sale-notional and share assessment rates by session, aggregated per USD account and rounded by component. Missing required dates fail rather than silently assume zero. Validate broker fees as of the dates in your own replay.

The release also includes optional `execution.option_structure` values `straddle` (long call and put), `vertical_credit`, `secured_put` on compatible native option quotes and profiles. A historical simulation of leg execution and collateral is not an atomic real spread order or proof of real venue liquidity. Inspect leg pairing, multiplier, expiry/settlement, residual exposure, collateral and actual cash rather than inferring leverage from premium alone. [Native implementation](https://github.com/zhengui666/AlphaZonai/tree/v{{VERSION}}/quant/nautilus_ext).

## How to read a receipt

| Field | Meaning |
|---|---|
| `metrics.study.coverage` | Scheduled, quoted/assigned and observed counts; check denominator |
| `metrics.study.factor` | Decisions, selected names, insufficient counts and selection ties |
| `metrics.study.rank.askToBid` | Quote-mark ask-to-bid diagnostic, not actual fill cash |
| `metrics.study.execution` | Native order/position counters, modeled execution and remaining positions |
| `metrics.study.costs` | Native fill-based economic attribution; read reconciliation status |
| `metrics.study.sessions` | Daily cash observations, net P&L, return, drawdown, Sharpe, idle/invalid sessions when available |

Start with data coverage and mode. Then identify actual filled orders, complete liquidation, costs and cash reconciliation. Compare `costs.bySelection.fullyPriced.paidMarkUsd` with before-fees and net cash on the same funded selections; incomplete planned marks do not erase later real simulated liquidation cash. `costs.missingMarkExamples` helps identify stale/missing planned reference exits. Spread and commission already affect net cash; diagnostic cost attributions do not get subtracted again.

For a valid flat historical account, sessions include idle dates. Invalid sessions can suppress aggregate statistics. Sharpe is computed from its actual sampled daily account cash observations, not a string of independently reset studies. Use a compatible native benchmark and examine the worst blocks, tail losses, concentration, and real quote coverage; no backtest is a guaranteed future return.

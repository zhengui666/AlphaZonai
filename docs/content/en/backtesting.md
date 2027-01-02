# Native backtesting and execution

Replay saved factors against recorded market events. Signal observation measures price-side marks and coverage; account mode executes the same decisions in NautilusTrader.

## Start or repeat a replay

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --output receipt.json
```

Add `--execute` to use an eligible historical account. Repeat an experiment with:

```sh
NEW=$(alphazonai id --format text)
alphazonai studies rerun --id "$NEW" --from-replay "$REPLAY" --token-file "$TOKEN_FILE"
alphazonai studies compare --baseline "$BASELINE" --id "$CANDIDATE" --format text
```

Compares completed runs on matching target, dates, mode and known engine/environment. Inspect `sameConfig`, `environmentKnown` and actual `receipt.nautilus`. Upgrading the service leaves earlier receipts on their original engine version. Label examined dates using `--retrospective`.

## Paired observation

For two unweighted factors use `--factors "$BASE,$CANDIDATE" --paired-observation`, baseline first, without `--execute`. Inspect `factor.pairedObservation` for both/one-sided/empty decisions, missing quotes and bp deltas on fully priced pairs. For separate account runs, `risk` reports common loss dates and `fillOverlap` groups fills by instrument and submission/fill time. `fillOverlap.equityBuys` is cumulative matched turnover; `sessions.maxFillExposure` tracks peak exposure. Turnover can exceed initial capital as cash is reused. Secured puts use bid-to-ask marks; vertical credit selections use account legs for cash evaluation.

## Native account

Marketable IOC entries buy at available asks and exits sell at bids, under configured latency and displayed liquidity. Model order arrival independently of decision time. Whole-unit quantity, fees and pending reservations constrain purchases. Cash account sale proceeds release by dated settlement (`release:after` default, `open` where supported). Compatible USD equity margin profiles use native free balance and leverage; check `accountType`, `leverage` and `peakBuyingPowerUsd`. Margin availability depends on native account type and configuration.

Execution fields include `retry_ns`, `release`, `close_slots_ns`, `exit_on_deselection`, `post_only_entry` and optional sizing settings. Close windows are disjoint nanosecond offsets from session close, ordered chronologically. Each window can submit a reduce-only IOC up to the remaining position and bid depth; orders must arrive before close. Unresolved positions invalidate the session.

For passive comparison choose `post_only_entry:true` with `exit_on_deselection` and close windows. A resting GTD bid expires at its freshness deadline or the start of liquidation. Pending cash remains reserved through terminal state. Sales stay reduce-only IOC. Assess missed entries and adverse moves; L1 cannot establish actual queue position.

## Costs and contracts

| Native fee model | Application |
|---|---|
| `FixedFeeModel` | Native fixed USD commission |
| `nautilus_ext.fees:PerShareBaseFeeModel` | Decimal rate, minimum and cap fraction; accrues across partial fills |
| `AlpacaRetailNmsFeeModel` | Versioned dated US retail equity regulatory fees |
| `AlpacaRetailOptionsFeeModel` | US options per-contract fees |
| `WeatherTakerFeeModel` | pUSD native BinaryOption weather taker schedule, rate 0.01, exponent 1 |

The last three extension classes live in `nautilus_ext.fees`. Use the matching configuration class from [fees.py](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/nautilus_ext/fees.py). For separate assessments, `execution.daily_equity_assessments` maps each date to decimal `sale_notional_rate` and `share_rate`. Missing dates fail; components round upward per session. Avoid double charging with the built-in applicable Alpaca model.

Compatible option profiles may use `execution.option_structure`: long `straddle`, `vertical_credit` or `secured_put`. Review individual legs, multiplier, collateral, expiry and liquidation. Weather taker mode lacks post-only and option structures. Full details: [native cash slots](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/historical-cash-slots.md).

## Read the receipt

Under `metrics.study`:

| Field | Inspect |
|---|---|
| `coverage` | Scheduled, quoted, assigned and observed counts |
| `factor` | Decisions, selected names, ties, insufficient coverage |
| `rank.askToBid`, `rank.bidToAsk` | Executable-side quote marks; paired/selected counts |
| `execution` | Orders, fills, remaining positions and account type |
| `costs` | Fill-based economic attribution and reconciliation |
| `sessions` | Daily observations, net cash, idle/invalid sessions, return, Sharpe, drawdown and benchmark |

Read coverage first, then filled positions and flat-account validity. Compare `costs.bySelection.fullyPriced.paidMarkUsd` with pre-fee/net cash; investigate `missingMarkExamples`. Net cash incorporates spread and fees already. Sessions include idle days; invalid accounts may omit aggregate metrics. Actual sampled daily cash drives Sharpe. Compare benchmark excess return on the same calendar.

Long runs maintain one engine/account and preserve complete order histories without cloning the entire cache. The receipt limit is 256 MiB; see [operations](/operations/) if exceeded.

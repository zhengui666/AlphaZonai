# Portfolio research

Combine compatible factor ranks on one decision clock. Historical account runs share one native account, cash and fee model.

## Automatic search

Save `search.json`:

```json
{
  "objective":"Maximize native net P&L on validation",
  "constraints":["Use the same dated universe and fee assumptions","Require reconciled cash"],
  "branches":4,
  "additionalGroups":[[1,3],[2,4]],
  "rankWeights":[2,1,1,1]
}
```

Choose 2–8 branches (default 4). Optional groups contain distinct one-based branch indices, at least two per group. Weights are positive integers 1–10000 in branch order; duplicate groups are deduplicated. Weighting aggregates signed midranks. Account sizing uses the resulting selections and native cash. Keep the weights and candidate groups fixed before validation.

```sh
PORTFOLIO=$(alphazonai id --format text)
alphazonai studies research --id "$PORTFOLIO" --brief-file brief.md \
  --config-file factor-config.json --search-file search.json --target "$TARGET" \
  --start 2026-01-02 --end 2026-06-01 --query "cross sectional liquidity" \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$PORTFOLIO"
```

The web research form enters portfolio mode when the objective is filled. A compatible account target is required for portfolio cash evidence.

## Window design

Default split uses the first 60% of scheduled sessions for development, next 20% for validation, last 20% for holdout. Override with `validationStart` and `holdoutStart` from admitted UTC dates. Every development round and each later window needs a scheduled session.

Each branch develops independently using shared initial literature. Validation includes full combination, singles, leave-one-out for three or more factors, and extra groups. Two-factor omissions coincide with singles. The chosen candidate enters holdout. If validation fails, the search can finish without a selection.

Optional `holdoutControls`: `members`, `leaveOneOut`, `equalWeight`. Run only after selection, on the same holdout dates. Duplicate controls reuse their existing result. `holdoutComparisons` gives selection-minus-control deltas; `holdoutBasis` tracks the inputs used for the choice.

Optional stability settings:

```json
{"stability":{"minActiveDaysPerBlock":2,"minPositiveBlocks":2,"beatSinglesBy":"netExBestDay","holdoutProfit":"positiveExBestDay"}}
```

Validation and holdout each divide into three blocks of scheduled sessions; cash carries across blocks. With stability enabled, default minimum active dates is 1 and positive blocks 0. `beatSinglesBy` accepts `netPnl`, `worstBlockNet`, `netExBestDay`; must beat all compatible singles strictly. `holdoutProfit` accepts `positiveNet` or `positiveExBestDay`. Incomplete evidence fails the relevant criterion.

## Manual combination

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR_A,$FACTOR_B" \
  --rank-weights 2,1 --target "$TARGET" --start 2026-06-01 --end 2026-07-01 \
  --execute --token-file "$TOKEN_FILE"
```

Use matching factor configurations. Default weights are equal. Ranking uses the common intersection of scored names. Check constituent coverage and correlation on identical clocks.

## Portfolio library

The Portfolios page groups all replays of two or more factors by exact member IDs and corresponding integer weights, irrespective of input order. Paired observation runs stay in Backtests. Search by signal title, ID, target or research ID. Each run links to its backtest and source research; rows show period, target, role (manual, validation, holdout selection or control), execution status, net USD P&L, benchmark excess return, annualized Sharpe and drawdown when the native account is valid.

The raw library is `GET /api/portfolio-library`. View `branchIds`, `validationIds`, `holdoutReplay`, `holdoutControlIds`, `skippedGroups`, `validationIssues`, `diagnosis`, and `verdict` on the root study.

## Reuse

Automatic replays can reuse matching receipts when `immutable_catalog_sha256` identifies a complete operator-verified immutable manifest. Change the digest whenever any input changes. Manual replays always execute. Optional `window_cache` uses a dedicated private directory for immutable window views; clean old views only after active work has stopped.

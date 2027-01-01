# Portfolio research
A portfolio is a combination of factor scores evaluated with one native decision stream and, when requested, one historical account. It is not the sum of charts from separately reset strategies.

## Define the search

Choose a common target, time window, actor configuration and execution setting. The search declares an objective, optional constraints and independent branches. Save `search.json`:

```json
{
  "objective": "Maximize native net return on the validation interval",
  "constraints": ["Use the same dated universe and fee model", "Require reconciled cash"],
  "branches": 4,
  "additionalGroups": [[1,3],[2,4]],
  "rankWeights": [2,1,1,1]
}
```

Branch count is 2–8, default 4. Additional combination groups use distinct one-based branch numbers with at least two members. Positive integer weights are 1–10000 and in branch order. They change signed midrank aggregation, not available-cash sizing. Duplicate groups run once. Keep the optional groups and weights frozen before looking at validation.

```sh
PORTFOLIO=$(alphazonai id --format text)
alphazonai studies research --id "$PORTFOLIO" \
  --brief-file brief.md --config-file factor-config.json \
  --search-file search.json --target "$TARGET" \
  --start 2026-01-02 --end 2026-06-01 \
  --query "cross sectional intraday liquidity" --execute \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$PORTFOLIO" --format text
```

Use `--execute` only for a compatible cash quote target; observation-only targets use the single workflow. A study with a cash objective requires actual native cash evidence. The Web research form also enables portfolio mode when the objective is filled in.

## Development, validation, holdout

The default chronological split reserves the last two windows for validation and holdout at 60% and 80% of scheduled sessions. Choose explicit `validationStart` and `holdoutStart` from the admitted UTC dates if needed. Every development round and each remaining window needs at least one session. Use enough independent sessions to support your mechanism, not the bare minimum.

```text
| Development: independent branch rounds | Validation: controls | Holdout: one final selection |
|         branch A, B, C, D             | full, singles, omissions, groups                 |
```

Initial literature is shared, but each branch gets its own development history and retained definition. Validation runs full portfolio, each single factor, leave-one-out controls for three or more factors, then additional eligible groups. With two factors the single-factor controls already are both omissions. The selected portfolio is evaluated once on the holdout. A failed validation may select no portfolio; a holdout never feeds back into that development study.

For incremental claims, add the relevant subset of `"holdoutControls":["members","leaveOneOut","equalWeight"]` to `search.json`. The default runs only the selection. Compare each member, each omission and equal ranking weights on the same dates. Two-member omissions reuse the standalone runs. An equal ranking needs no second copy. Inspect `holdoutControlIds` and `holdoutComparisons`. Deltas are selection minus control. Missing controls leave the corresponding claim unresolved.

Specify the selection criteria for validation separately from the questions for holdout. The requested `holdoutControls` only run after selection. The root’s `basisSummary` covers launch inputs. Its `holdoutBasis` also includes the development and validation results used for selection.

## Optional stability checks

Only add constraints that are useful to the experiment. Example:

```json
{
  "stability": {
    "minActiveDaysPerBlock": 2,
    "minPositiveBlocks": 2,
    "beatSinglesBy": "netExBestDay",
    "holdoutProfit": "positiveExBestDay"
  }
}
```

Validation and holdout are each divided into three chronological blocks of scheduled sessions. `minActiveDaysPerBlock` defaults to 1 and `minPositiveBlocks` to 0 when the stability object exists. `beatSinglesBy` can be `netPnl`, `worstBlockNet`, or `netExBestDay` and requires the combination to strictly beat every compatible single control. `holdoutProfit` may require `positiveNet` or `positiveExBestDay`. Cash and settlement carry across blocks. Missing, invalid or insufficient evidence does not become a pass.

## Inspect the evidence

Read `branchIds`, `validationIds`, `selectedReplay`, `holdoutReplay`, `diagnosis` and `verdict` from the root, plus `skippedGroups` and `validationIssues` where present. Assess correlation on common scored instruments at identical clocks. High correlation is a warning, not a rule to negate or remove an otherwise useful factor without evidence. Rank observations and actual account net performance are two different outcomes.

For manual combination of saved compatible factors on matching configurations:

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR_A,$FACTOR_B" \
  --rank-weights 2,1 --target "$TARGET" \
  --start 2026-06-01 --end 2026-07-01 \
  --execute --token-file "$TOKEN_FILE"
```

Default weighting is equal. Missing coverage excludes a name from the common component intersection. Never join independent account balances to claim this combined result. Inspect the actual selections, cash and costs in the portfolio receipt.

## Replay reuse and performance

Portfolio replay uses a read-only view through the exclusive end. Daily streams without an engine catalog can load just the declared partitions for those dates. History catalogs retain earlier inputs for warm-up. Set `immutable_catalog_sha256` only for immutable catalogs with an operator-verified manifest covering every input; it permits identical automatic tasks to reuse native receipts. Manual replay still runs. Change the digest on any input change. Optionally set `window_cache` to a dedicated owner-only local directory with that immutable digest; complete views can hard-link inputs, and old views must be cleared only when jobs are stopped. Do not set a digest on a mutable live catalog.

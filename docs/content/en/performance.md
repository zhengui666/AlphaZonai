# Performance review

Import snapshots of an existing NautilusTrader paper or live account. Review native balances, fills, positions, realized P&L, fees and strategy scope without launching or controlling the trading node.

## Capture

Use `quant/performance.py` and its native builder on the node/engine thread:

```python
from quant.performance import performance_report

report = performance_report(
    node,
    mode="paper",
    account_id="YOUR_ACCOUNT_ID",
    strategy_id="YOUR_STRATEGY_ID",
)
```

See the [source module](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/performance.py) for the publishing helper and arguments. It optionally captures on attachment and at 00:05 Asia/Shanghai and retries pending captures independently for up to one week. Keep the existing node lifecycle unchanged. The mode reflects the source account.

## Import

```sh
alphazonai performance import --report-file report.json --token-file "$TOKEN_FILE"
alphazonai performance list --format text
alphazonai performance show --id "$REPORT_ID"
```

Reports contain UUID `id` and `sessionId`, `mode`, `accountId`, `strategyId`, `asOf`, optional `coverageStart`, parameters, currencies, balances, fills and positions. Preserve native IDs and units. Per-currency records include realized P&L, fees, closed count and chronological curve, plus win rate and profit factor when available. Monetary fields use decimal strings where specified. Maximum report size is 32 MiB. Identical repeats of a report ID are idempotent; changed contents conflict. Respect currency/account scope when comparing.

## Analyze

```sh
REVIEW=$(alphazonai id --format text)
alphazonai performance review --id "$REPORT_ID" --review "$REVIEW" \
  --kind fees --token-file "$TOKEN_FILE"
alphazonai performance review-wait --review "$REVIEW" --format text
```

`fees` reads native totals without a model; optional `--date` selects a Shanghai trading day. `question` and `full` use the reviewer model; use `--objective`, `--language`, and `--with` for up to seven other distinct reports (eight total). An absent total is displayed as unavailable. In Settings → Review configure the time, language and objective and enable the daily review; disabled initially. Read scheduling and review history through `performance review-list` and `performance review-show`. The Performance screen displays imported accounts separately from historical backtests.

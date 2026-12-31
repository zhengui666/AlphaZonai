# Performance & review
Import and review read-only snapshots from a separate running NautilusTrader paper or live node. This workflow does not launch that node, create orders, or treat historical studies as live profit.

## Snapshot integration

The release supplies `quant/performance.py`, built on `quant/nautilus_ext/performance.py`. Call the native snapshot function from the existing strategy runtime, on the node/engine thread. A snapshot identifies one account and strategy, capture session, currency-level performance, fills, positions and balances. The optional publishing coroutine captures on attachment and at 00:05 Asia/Shanghai, sending through the packaged CLI; pending captures retry independently for up to a week. Keep your existing node lifecycle unchanged.

A minimal integration outline (your project owns `node`, account ID and strategy ID):

```python
from quant.performance import performance_report

report = performance_report(
    node,
    mode="paper",
    account_id="YOUR_ACCOUNT_ID",
    strategy_id="YOUR_STRATEGY_ID",
)
# Save the returned JSON or use the supplied publishing helper in your node.
```

Use the exact function arguments from the released [snapshot module](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/performance.py) and [native builder](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/nautilus_ext/performance.py). Pass `mode="live"` only when the source is an actual live node. Do not merge different account/strategy reports into a single equity curve.

## Import and read

```sh
alphazonai performance import --report-file report.json --token-file "$TOKEN_FILE"
alphazonai performance list --format text
alphazonai performance show --id "$REPORT_ID"
```

A report's `id` and `sessionId` are UUIDs; `mode` is `paper` or `live`; `accountId`, `strategyId`, `asOf`, optional `coverageStart`, and `parameters` identify scope. `currencies` carries per-currency realized P&L, fees, closed count, optional win rate/profit factor and chronological P&L curve. `balances`, `fills` and `positions` retain units and identifiers. Monetary values are decimal strings where prescribed. Reports are capped at 32 MiB by the server. A repeated identical ID is idempotent; changed content under an existing ID is a conflict. Use source-native captures instead of constructing synthetic account data to fill missing fields.

## Review an imported account

```sh
REVIEW=$(alphazonai id --format text)
alphazonai performance review --id "$REPORT_ID" --review "$REVIEW" \
  --kind fees --token-file "$TOKEN_FILE"
alphazonai performance review-wait --review "$REVIEW" --format text
```

`--kind fees` reads native fee totals without a model. `--kind question` is a focused review and `--kind full` is a broader analysis; choose actual report IDs and objective. Up to eight distinct reports can be reviewed together without pretending different currencies or accounts are a single account. See CLI schema for exact `--with` and `--date` semantics. A missing native total is unavailable, not zero.

In Settings → Review, configure schedule time, language and objective if you want a daily review. By default it is disabled. It consumes saved performance input, not historical generated strategies. Connect the reviewer model when AI review is desired. Inspect `performance review-list` for next schedule status, then `performance review-show` for actual findings.

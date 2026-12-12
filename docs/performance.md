# Performance and trade review

Open the dashboard's performance view, choose paper or live and select a
snapshot by strategy, account and time. You can inspect the recorded fees,
ask a question or request a full review. A snapshot’s history contains only
reviews that cite that snapshot.

## Daily review

In **Settings → Performance review settings**, choose whether to run daily
reviews and when to start them. Scheduling is off by default. The suggested
time is 08:00 in Shanghai. At the
selected time AlphaZonai reviews the previous Shanghai calendar day, from local
midnight up to the next midnight. Paper and live trading each get their
own review. Each active environment sends a summary and selected fills,
positions and parameters to the default model for two requests. The provider
may charge for both. A day without observable activity
only updates the schedule status. Closing the dashboard leaves the schedule
running.

Select a default in **Settings → Model settings** and set a strategy token
in **NautilusTrader settings**. Install the matching CLI on the Nautilus node
and give its publisher a private file containing that token. Register the
publisher on the existing node loop for each account and strategy.

```python
from quant.performance import publish_daily_performance

publisher = node.get_event_loop().create_task(
    publish_daily_performance(
        node, mode="paper", account_id="SIM-001", strategy_id="Trend-001",
        token_file="/etc/alphazonai/strategy.token",
    )
)
```

The CLI defaults to `http://127.0.0.1:8787`. Pass `url="https://your-service.example"` to the
publisher for a remote instance. Retain the task handle and call
`publisher.cancel()` when the host stops. The publisher captures once on
attachment and then at 00:05 Beijing time. Its snapshots cover the native
cache from the previous local midnight to capture time. It uploads via the
CLI on a worker thread. It retries the same in-memory snapshot for up to
seven days while the node process stays up. A delay never prevents the next
scheduled capture. A timeout triggers a lookup by snapshot ID, and throttling
respects the server’s retry delay. Rejected snapshots and token problems are
logged with the snapshot ID. Check the source or credentials before sending
a new capture. To supply actual strategy settings with each
capture, pass `parameters=lambda: {"entry_threshold": strategy.config.entry_threshold}`
when the strategy defines that parameter.

The daily review counts fills by execution time and realized P&L by position
close time, retaining the currency of each amount. It deduplicates native
records from overlapping snapshots. A position carried through midnight can
inform the risk discussion even on a day with no fills. Its current quantity
or later close P&L cannot establish its marked value at that midnight.

The dashboard shows the review date, outcome and next scheduled time.
Missing data and missing model credentials have separate statuses. AlphaZonai checks
on report imports, model changes and at most 30 minutes after a missing
input. It retains the inputs of a
review once submitted. After a service restart, the persisted scheduler
processes missed dates for which reports and model settings are available.
Use `alphazonai performance review-list` to look up reviews and schedule status.

## On-demand review

Choose up to eight snapshots, then select the type of review.

| Choice | Requests to the model | What you get |
| --- | ---: | --- |
| Show fees | 0 | Exact decimal totals by mode, account, strategy and currency. Optionally select a Shanghai calendar day. |
| Ask a question | 1 | A direct answer with references to the records. |
| Full review | 2 | Findings followed by recommendations where supported. AlphaZonai saves the first response before asking for the second. |

The CLI accepts `--kind fees`, `--kind question` (the default) or
`--kind full` with `alphazonai performance review`. For fees you may add
`--date YYYY-MM-DD`. Omit the date to include all recorded fills.
A manual comparison includes both endpoints of the common window. A daily
report runs from Shanghai midnight up to, and excluding, the following midnight.
An open position alone cannot establish a snapshot’s coverage. Without a
coverage start, only recorded executions and closes establish an observed range.
When ranges do not overlap, read each report separately.

The combined fee rows in `context.feeTotals` count matching instrument,
order ID, trade ID and execution timestamp once within each account, mode and
strategy. Missing, invalid and conflicting amounts stay out of the totals and
have separate counts. Rebates retain their sign. Original reports remain
available through the source IDs.

Questions and full reviews use the default model. They inherit the language
and objective in **Performance review settings** unless overridden.
The review uses the connection, model, reasoning level and service tier recorded at
submission. The provider receives a compact selection of the reports plus
the optional question. AlphaZonai persists progress so reopening the page can recover
the diagnosis and decisions. The local browser and authorized CLI can request
a review. Research, order submission and configuration changes require their
own workflows.

## Capture an existing session

Use `quant/performance.py` from this release on the host that owns the
NautilusTrader 1.231.0 node. With the repository on that host's Python path,
call the following in the host process while its cache is available, for
example after stopping the node and before disposal. Supply the account and
strategy IDs reported by Nautilus. Set `mode` to `paper` for a simulated
execution account or `live` for its funded counterpart.

```python
import json
from pathlib import Path
from quant.performance import performance_report

report = performance_report(
    node, mode="paper", account_id="SIM-001", strategy_id="Trend-001",
)
Path(f"{report['id']}.json").write_text(json.dumps(report), encoding="utf-8")
```

To include current parameter values, pass the optional `parameters` dictionary
with the specific settings under review, for example
`parameters={"entry_threshold": strategy.config.entry_threshold}` for a
strategy that defines that field. The host selects the values to share.

Import the resulting file with the same strategy token. Use `--url` for a
remote instance. Each report can be up to 32 MiB. Exchange credentials stay
on the trading host.

```sh
alphazonai performance import --report-file report.json --token-file /etc/alphazonai/strategy.token
```

A snapshot covers the history visible in the native cache at capture. A cache
restored across restarts can include earlier trades. A pruned cache can omit
them. The session ID identifies the exporting node instance. Later snapshots
of the same instance can overlap. Earlier and later snapshots can be reviewed
side by side. Adding their cumulative P&L or trade counts would double-count
the shared history.

## Reading a snapshot

| Measure | Interpretation |
| --- | --- |
| Closed-position P&L | Sum of native realized P&L on fully closed positions, grouped by settlement currency. Partial exits on positions that remain open are visible in position detail. |
| Maximum drawdown amount | Largest drop from a preceding peak in the cumulative closed-position curve, starting at zero. Open-position mark-to-market swings are outside this measure. |
| Win rate | Profitable closed positions divided by closed positions with a recorded outcome, including breakevens. Read alongside the sample count. |
| Profit factor | Sum of positive closed outcomes divided by the absolute sum of negative ones. Shown only when there is a loss to divide by. |
| Fill commissions | Native fill fees grouped by the currency actually charged. Fees in the settlement currency are already reflected in native realized P&L. |
| Account balances | Latest total, free and locked amounts for the whole selected account, which can be shared by several strategies. |

The curve steps when positions close. Individual fills retain the native
trade and order IDs, including separate fills of one order. Monetary amounts
retain decimal precision in the report. Comparing paper and live outcomes
requires matching the strategy, instrument universe, capital and observation
period. Portfolio percentage returns and Sharpe require cash flows and a
marked equity series.

## Storage

The exporter reads Nautilus's own account, order and position records. AlphaZonai
Durable stores each snapshot and its list entry together in the existing
SQLite store. `POST /api/performance` imports a report. Repeating the same
file returns the existing ID. `GET /api/performance` lists summaries and
`GET /api/performance/:id` reads a snapshot. These reads share the existing
dashboard's visibility. Anyone with dashboard access can read the imported
account balances and trade history.

Upstream references cover the [native report fields](https://github.com/nautechsystems/nautilus_trader/blob/v1.231.0/nautilus_trader/analysis/reporter.py)
and [Nautilus position accounting](https://github.com/nautechsystems/nautilus_trader/blob/v1.231.0/nautilus_trader/model/position.pyx).

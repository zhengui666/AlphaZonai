# Design

The host embeds Pi Durable with its supported Node SQLite store. A typed Pi
document carries run summaries and outcomes; the work itself is represented as
a Pi task tree. There is no separate task DB, queue, agent loop, or model gateway.
The Lead uses one Pi conversation per run. At the beginning of each generation
it assigns a brief to each research lens. Parallel candidate tasks each use
their own Miner and Reviewer conversations. The Miner keeps its drafting and
repair history. The Reviewer sees the brief, the revisions and its own prior
judgments. Pi persists the conversation IDs and deduplicates submissions on
retry. The Lead receives a sample of measured outcomes and reviewer notes,
then uses this session memory to plan the next generation.

A run owns a generation, which submits all planned candidate tasks together,
including injections. Each candidate records its progress in Pi as it finishes.
The minute preset accepts an explicit `parallel` limit. In that case the
generation fills each open slot as soon as a candidate finishes. Once it has
submitted the full plan, the generation waits for all results and selects in plan order.
Runs saved with an earlier concurrency setting keep that setting on resume.
Mining pauses at the next generation boundary. Walk-forward validation pauses
between score calls. Stop aborts the task tree.
On reconnect the browser reads the latest run snapshot from Pi.

Local factor evaluations across runs share the CPU and memory available to the
server process. Each evaluation reserves a CPU slot and an estimated working
set for the Python runtimes and input snapshots. When a worker exits, queued
scores can start immediately. Candidates can keep drafting and reviewing while
other candidates are scoring.

The run report shows each active candidate's stage and elapsed wall time.
Candidate timings separate the wait to start from model generation,
review and repair, and factor scoring (including the wait for local resources).
A stage interrupted by a restart includes the time until it resumes. A
strategy backtest reports Nautilus replay time from the engine's start and
finish timestamps.

The domain interface supplies the artifact contract, data preparation, metric
keys and scoring. Its test implementation uses a non-financial candidate and
the same task tree. NautilusTrader owns ingestion, catalog layout and query
validation. Each research run passes its data class and selectors to the
configured `ParquetDataCatalog` and records the query in the run report.
The default query requests `nautilus_trader.model.data:Bar` with no bar-type
or instrument restriction. For other classes, the scope of `identifiers`
follows NautilusTrader's query API. The exclusive end of the requested
research interval maps to the preceding nanosecond in the catalog's inclusive
time range. For a custom data class, use the fully qualified name registered
in the configured Nautilus Python runtime. Registration and decoding belong
to that runtime.

The evaluator snapshots returned features for the isolated factor worker,
using `ts_init` as the time each observation became available. The report
includes the observed columns, counts of rows and distinct timestamps, and
the number of rows with a forward-return label. Native labels use the bar close,
trade price, quote midpoint, or a numeric field selected by `targetField`.
For a custom series, `instrumentField` selects the source field that identifies
the instrument. Native fields that collide with the evaluator index names
`ts` and `instrument` keep their values under a `native.` prefix.

Each candidate revision declares how it predicts returns. The optional run
input `evaluationMode` fixes the mode for every candidate. A `time_series`
factor sees every native observation, including repetitions. Its return label
uses the same series' latest observation by the prediction horizon in minutes
and requires data through that horizon. The evaluator scores each instrument's
history separately, including each bar type separately within an instrument.
A run fixed to this mode reads only its requested event stream.

A `cross_sectional` factor compares instruments on a UTC clock. At each
decision it receives the latest native features available for each instrument
and the bid, ask, midpoint and receipt time from its latest received Nautilus
`QuoteTick` as `quote_bid`, `quote_ask`, `quote_mid` and `quote_ts`.
Decisions default to 60 seconds apart. When quotes share a receipt timestamp,
the last source record wins. Both its exchange and receipt timestamps must be within the maximum
quote age, which defaults to one interval. The factor can process every raw
event in an optional `event_signal(events)` function. Its
aligned Series supplies the `event_signal` column in the decision frame.
Returns use fresh quote midpoints at the decision and horizon, with at least
one new quote between them. When the native selection is trades or bars,
the evaluator reads quotes for the selected instruments from the same catalog.
Run coverage records the native labels, quote count, decision rows and
decision rows with returns. Runs created before decision clocks use their
recorded exact-timestamp scoring contract.

A revision can declare its native input requirements. For example,
`"inputs": {"fields": ["price", "size"], "minHistory": 20, "windowSeconds": 60, "maxAgeSeconds": 0.5}`
requires both fields on the current observation and 20 valid observations
from the same series in the preceding 60 seconds, including the current one.
The age limit applies to receipt and exchange time when exchange time is
available. At a cross-sectional decision the evaluator counts native events
as of the decision. It can end the candidate before executing its code when
even perfect output on these inputs would exceed the missing-data limit.

A factor with an explicit no-signal condition can return a DataFrame with
the input index and two columns, numeric `factor` and boolean `abstain`.
A true flag requires a missing factor value. A Series remains valid and
leaves missing values unmarked. The report counts input-unavailable rows,
intentional abstentions on eligible input, unexpected missing outputs on
eligible input, and usable factor/return pairs. All three sources of missing
scores count toward the same 30% limit. Statistical support is checked on
the remaining pairs. The selection and generation report keep unscored
candidates separate from below-threshold scored examples.

The worker keeps the event, decision and label files while the run is active or
paused so retries use the same observations. It removes them when the
run ends. Pi retains the research report, including the native query, coverage
and factor evidence. NautilusTrader retains the source data. The report
preserves Nautilus query errors and distinguishes an empty result from a
successful read with no usable return labels.

The Python process that loads the Catalog and labels never imports model
output. Only the candidate worker executes generated code, using Bubblewrap
with a clean environment, dedicated process/network namespaces, read-only
feature snapshots and a temporary directory. It does not receive labels, the live
catalog, or keys. The pinned runtime is NautilusTrader 1.231.0. Data and
execution belong to Nautilus throughout; the candidate export is a research
handoff, not a Nautilus strategy ready to trade without integration.

## Walk-forward factor validation

By default the first half of the requested time interval supplies the data for
discovery, including every Miner repair and all Lead feedback. The remaining
half is divided into three successive test windows. The `walkForwardFolds`
input changes this count. Zero assigns the full interval to discovery. Tasks
created before this option retain their original evaluation and conversations.

Every discovery elite contributes its final revision to the shortlist. At each
test origin, the evaluator ranks those revisions on the expanding interval
from the research start to that origin. The first origin reuses the discovery
scores. Ranking uses the existing metric order and breaks ties by candidate
ID. The evaluator tests the selected revision once on the following window.
Its factor function can use past observations for rolling calculations. Both
the decision time and the maturity of its return label must fall inside the
scored interval. Time windows are half-open with integer nanosecond boundaries.

The report records the training scores, selected revision ID and test outcome
for each fold. An empty shortlist or incomplete training metrics leave the
fold without a selection. Partial test metrics and evaluation failures remain
visible. The report gives the equal-weight mean of the fully scored test
windows alongside their count. This measures the shortlist selection process,
which can choose different factors at successive origins. The validation
design follows the [rolling forecasting origin](https://otexts.com/fpp3/tscv.html).

## HTTP

| Method and path | Payload / result |
|---|---|
| GET `/api/models` | Pi provider catalog and supported reasoning levels |
| GET `/api/settings` | Current settings and credential connection status for the local dashboard and CLI |
| GET `/api/settings/model/usage` | Requires settings access. Returns Pi Durable's cumulative model usage for the active state directory, keyed by `provider/model` in `models`. |
| POST `/api/settings/:section` | Apply a model action or update fields in the `nautilus`, `review` or `data` section |
| POST `/api/runs` | `id` (UUID request key), `preset` (minute or paper), `model`, `thinking`, `start`, exclusive `end`, `horizon` in minutes and `seed`. Optional `data` carries the catalog query, e.g. `{"data_cls":"nautilus_trader.model.data:TradeTick","identifiers":["ETHUSDT.BINANCE"]}`. Optional `evaluationMode` selects `time_series` or `cross_sectional` for the whole run. `targetField` selects the time-series return field. `decisionIntervalSeconds` and `maxQuoteAgeSeconds` accept positive integers for cross-sectional evaluation. The minute preset accepts `generations`, `plateauWindow` and an optional `parallel` limit. Both presets default to the full generation. |
| GET `/api/runs` | Run summaries |
| GET `/api/runs/:id` | Current snapshot with already settled generations |
| GET `/api/runs/:id/events` | Snapshot stream; reconnect reads latest state |
| POST `/api/runs/:id/actions` | `{"action":"pause"}`, resume, or stop |
| GET `/api/runs/:id/export` | Schema v2 with discovery elites, reachable parent revisions, operator Skills and completed walk-forward fold results |

## Developer checks

Node 24 and Python 3.12 are required. Install npm dependencies and
`quant/requirements.txt`, then run `npm test`. Tests exercise Pi SQLite
persistence, selection and time alignment with test observations, never model
billing or market returns. Use the actual browser and Linux sandbox for release
acceptance. A protocol test is not a live model validation.

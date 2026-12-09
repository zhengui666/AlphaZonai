# Design

The host embeds Pi Durable with its supported Node SQLite store. A typed Pi
document carries run summaries and outcomes; the work itself is represented as
a Pi task tree. There is no separate task DB, queue, agent loop, or model gateway.
The Lead uses one Pi conversation per run. At the beginning of each generation
it assigns a direction to each research lens. In each candidate task, Research
turns that direction into a hypothesis, formula and rationale. Coder receives
the complete brief in its own conversation and implements it. The Reviewer
reads the revision and the Lead's brief. Implementation findings go to Coder.
Objections to the hypothesis or formula go to Research for a revised brief.
The workflow takes the hypothesis, formula and rationale only from Research;
it takes executable code and input declarations only from Coder. The Lead
uses measured outcomes and reviewer notes to plan the next generation.

Model settings can override the model, reasoning effort and speed for each of
the four roles. Roles without an override inherit the run's model settings.
Pi records the resolved choices at admission and deduplicates submissions on
retry. Runs created before role profiles retain their original conversations
and model settings when resumed.

Before requesting a review, the Nautilus research driver checks Python
syntax, the factor entry point, known lookahead patterns and declared native
inputs locally. The candidate Reviewer returns two verdicts in a single
response. Code quality covers the implementation against the data contract; logic covers the evidence, hypothesis, formula and prediction. Both must pass before scoring. When both fail, Research revises the
design first; Coder receives the approved brief and any still-applicable
implementation finding. A repair goes through the checks again.

Code repair cannot loosen the candidate's existing history, window or freshness
requirements. If the declaration itself is wrong, Reviewer can supply its
exact replacement, including removing a field that the formula does not use.
When preflight rejects a declaration for insufficient coverage, Reviewer sees
the evaluator's finding and can correct the declaration without a coding call.
Code, runtime and logic repairs share one durable budget per candidate, even
across crossover and mutation; a repair with no effective change stops.

A data unit is a fact about the selected catalog, not an implementation choice.
The run can supply verified units with `--field-units` (API: `fieldUnits`);
these facts are not sent as Nautilus query arguments. A reviewer can report
an undocumented unit needed by a candidate. That candidate is not scored or
sent to Coder to guess, and other candidates can continue.

A candidate selected as a new parent or elite also needs both verdicts
from a fresh reviewer session. The report retains the measured scores and the
promotion verdict even when promotion fails.

A run owns a generation, which submits all planned candidate tasks together,
including injections. Each candidate records its progress in Pi as it finishes.
The minute preset accepts an explicit `parallel` limit. In that case the
generation fills each open slot as soon as a candidate finishes. Once it has
submitted the full plan, the generation waits for all results and selects in plan order.
Runs saved with an earlier concurrency setting keep it on resume unless an
operator sets a new cap with `alphazonai runs parallel --id ID --parallel 8`,
or restores normal scheduling with `alphazonai runs parallel --id ID`.
Normal scheduling admits all planned candidates; ready score batches still
respect the worker memory budget and batch size.
An increase refills slots when the active candidate or promotion review next
finishes. A decrease does not cancel in-flight work. The override is durable;
it applies to the existing run, including ready score batches, without
changing the original request or bypassing score-resource limits.
Mining pauses at the next generation boundary. Stop aborts the task tree.
On reconnect the browser reads the latest run snapshot from Pi.

Local factor evaluations across runs share the CPU and memory available to the
server process. Each evaluation reserves a CPU slot and an estimated working
set for the Python runtimes and input snapshots. When a worker exits, queued
scores can start immediately. Candidates can keep drafting and reviewing while
other candidates are scoring.

The run report measures generation wall time from the start of the generation
through settlement, including Lead planning, parallel candidate work, promotion
review and feedback. Lead planning has its own timer. Each candidate reports
queue wait, drafting, local checks, review, repair and local factor scoring.
Local scoring includes the wait for evaluator resources. A stage interrupted
by a restart includes the time until it resumes. Saved runs keep the timing
fields they recorded, including the older combined review and repair total.

Open **Provider attempts** to inspect each model request: outcome, duration, and time to the first observable response event when available. The retry columns separate Pi Durable's scheduled backoff from the gap between transport attempts inside a provider adapter; a blank value means that measurement was unavailable. Concurrent attempts can overlap, so summed failed durations can exceed generation wall time. Provider queueing is unmeasured. Strategy backtests report Nautilus
replay time from the engine's start and finish timestamps.

The [fixed development workload](candidate-latency.md) compares candidate and
generation wall time, model calls and review outcomes on the same inputs.

For ChatGPT Codex research, candidates using the same model and fixed prompt
prefix share a cache key within each role. Miners, candidate Reviewers and
promotion Reviewers have separate keys. Pi keeps each conversation's history,
transport session and response continuation independent. [Prompt-cache study](prompt-cache-study.md)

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

For bars, quotes, trades, individual book deltas, depth snapshots and mark
prices, research consumes the native Rust catalog session one batch at a time.
Explicit file selections and classes with other decoding or aggregation rules
use the catalog's regular query. The evaluator orders all selected observations
in each research window before computing labels and scoring factors, so history
and forward returns can span batches within that window.

The evaluator snapshots the selected native features,
using `ts_init` as the time each observation became available. The report
includes the observed columns, counts of rows and distinct timestamps, and
the number of rows with a forward-return label. Native labels use the bar close,
trade price, quote midpoint, or a numeric field selected by `targetField`.
For a custom series, `instrumentField` selects the source field that identifies
the instrument. Native fields that collide with the evaluator index names
`ts` and `instrument` keep their values under a `native.` prefix.
For external data, each publication or revision needs its actual receipt
timestamp in the catalog so earlier decisions retain the version known then.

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
as of the decision. Preflight can reject a declaration when the available
inputs cannot support a score. Scoring reuses its eligibility mask.

A factor with an explicit no-signal condition can return a DataFrame with
the input index and two columns, numeric `factor` and boolean `abstain`.
A true flag requires a missing factor value. A Series remains valid and
leaves missing values unmarked. The report counts input-unavailable rows,
intentional abstentions on eligible input, unexpected missing outputs on
eligible input, and usable factor/return pairs. The missing-output limit
applies to eligible rows on which the factor was expected to emit a value.
A sparse signal can qualify when its active labeled observations span enough
instruments for its mode and enough independent time blocks.

The worker keeps the event, decision and label files while the run is active or
paused so retries use the same observations. It removes them when the
run ends. Pi retains the research report, including the native query, coverage
and factor evidence. NautilusTrader retains the source data. The report
preserves Nautilus query errors and distinguishes an empty result from a
successful read with no usable return labels.

### Prospective shadow cohorts

An enrolled run uses its normal RSI discovery loop, supplemented by compatible
pinned library parents. Candidate and promotion review concurrency is capped
at two. At the terminal discovery shortlist, one Pi transaction records the
exact factor and strategy revisions, the source assumptions, and the owned
capture task. Deduplication compares oriented actions and due exits on matched
discovery rows. Both confirmation paths use the same discovery eligibility
cutoff. A cohort uses its incumbent's evaluation mode. Proposals on a
different clock are recorded as incomparable and excluded. The historical
holdout remains part of the research run.

The prospective window starts on the decision grid after the lock and at or
after the research and ancestral evidence ends. The reader starts up to one
capture interval before the first decision and uses the run's research start
as the earliest possible warm-up receipt, narrowed by the locked selector.
Warm-up rows enter factor history when observed by the reader. Each decision
uses a shared input mask and then computes cross-sectional ranks or native
per-instrument, per-bar-stream signals. Time-series decisions retain each bar
stream on the common grid. Cross-sectional shadow requires a single bar
stream per instrument. A native boolean field requested
through `data.membershipField` must establish membership as of the decision.
An absent field or unknown membership excludes those rows.

Pi keeps the lifecycle and summaries. The shared SQLite observation slice and
JSONL decision ledger live under
`<stateDir>/<runId>/shadow/<evidenceId>/`. Each capture publishes its slot,
observed time and rows atomically. After a restart, a published slot retains
its original observation time and row ordinals. A missed slot ends with
`incomplete_evidence`. This reader checks the selected range in batches at
each slot, so the selected warm-up and active range must fit the cadence.
The ledger references native rows and quotes by catalog-relative fragment,
file version, and zero-based physical Parquet row. Capture assigns row
positions before filtering. Newly published fragments can enter the cohort,
and a changed or missing observed fragment fails the measurement. Shadow
supports Arrow `filter_expr` for row predicates. Event, receipt and
observation timestamps are integer nanosecond strings.
Entries and exits use observed two-sided books after their respective times.
The ledger measures gross quote moves and paired deltas in basis points.
See the [CLI workflow](../cli/WORKFLOWS.md#compare-challengers-in-shadow) for
enrollment and paging.

### Writing a causal factor

The Lead, Research, Coder and reviewer use the same
[causal operator reference](../skills/cogalpha/causal-operators.md). It
documents the evaluator's supported expressions, row-count windows,
decision scopes, and worked examples. Existing definitions that depend on
arbitrary Python must be rewritten in those operators.

The scorer joins aligned numerical output to forward labels by observation
position. Use NaN for unknown output and mark only intentional warm-up or an
observed exclusion as abstention. The boolean flag must be present on every
row and cannot be true on a row with a finite value. Infinity is not accepted.

```python
def factor(df):
    previous = lag(df.close, 1)
    known_prices = isfinite(df.close) & isfinite(previous) & (previous != 0)
    change = df.close.where(known_prices) / previous.where(known_prices) - 1
    active = change.abs() > 0.005
    warmup = cumsum(1) < 2
    known = isfinite(change)
    return pd.DataFrame({"factor": change.where(known & active & ~warmup),
                         "abstain": warmup | (known & ~active)})
```

The source compiler runs in a Bubblewrap namespace containing the submitted
source and Python runtime. The trusted numerical worker reads only columns
referenced by the compiled plan and writes row-aligned float64 values and
optional boolean abstentions. Its deadline is 30 seconds plus one second
for every 50,000 input rows, rounding up and counting both native events and
decision rows. Cancellation stops the worker. Capacity failures and timeouts
end the evaluation without spending a model repair attempt.
The 90-day Hyperliquid measurements include independent window preparation,
population scores and the effect of reusing factors across generations.
[Scoring measurements](scoring-performance.md)

## Factor libraries and comparisons

At kickoff, the Lead uses a Pi Durable public-search tool to look for
evidence in arXiv, Crossref or GitHub repositories. It writes the full
provider-native query and sees the results before assigning research briefs.
The same Lead can run a different query or change sources when evidence is
missing. The transport does not build search terms from the research brief.
The run records each query, provider, source links and provider errors.
An empty successful search is not a provider error.
Routine candidate evaluation reuses the findings. arXiv requests are rate
limited and repeated queries are cached. If a provider fails, the report
records the failure and research continues with the available sources.

The report cites the latest arXiv version found and its first submission date.
When the preprint identifies its journal DOI, or its title and authors match
a journal record unambiguously, the report groups the two citations under one
item. A reproducible formula
with compatible inputs can enter the matched comparisons.

To add a specific public library for a bar catalog, apply the following data
settings with `alphazonai settings set --section data --file sources.json`.

```json
{
  "factorSources": {
    "public": ["https://raw.githubusercontent.com/zhengui666/AlphaZonai/main/examples/bar-factors.json"]
  }
}
```

Use `local` for JSON files readable by the service. Mount local libraries
read-only when using Docker. A public URL can point to a pinned commit.
Each list accepts up to 16 manifests of at most 1 MiB each. Each manifest
contains a `factors` array. Supply
a name, original formula, complete Python implementation, scoring mode and
native input requirements. Include an ID, version and optional source citation.
The report keeps the source manifest or run, revision, original formula and
code hash. It groups matching definitions with the same input and clock
contract while retaining their individual sources. Citations alone appear as
research leads. Mark an interpretation of a published formula with
`"adapted": true`. [Example manifest](../examples/bar-factors.json)

The **Factor benchmarks** report lists initial and follow-up queries, their
sources and the reason for each follow-up. Each discovery records its
citation, relevance and any reported mechanism, required inputs, original
market and horizon. Compatible definitions enter the Factor Library and the
matched comparisons. The report identifies adaptations and groups
inspiration-only leads separately from executable baselines and skipped sources.

Automatic discovery fills up to four benchmark slots. Explicitly requested
compatible library revisions are retained even when they exceed that limit.
The report labels a pinned translation evaluated in a run-specific scoring
mode as an adaptation. New native research reserves the last quarter of its
effective query interval for confirmation before reading the discovery data.
Each window constructs its own forward labels. Discovery chooses the factor
direction from the sign of raw Rank IC. The run records the qualifying
terminal-generation revisions and directions before it prepares confirmation.
Earlier generations supply discovery parents. An empty shortlist requires
no confirmation read. A run that uses its full interval for
exploration cannot independently confirm a revision on those dates.

Standalone scoring caches the aligned values, abstentions and input eligibility
inside each window. Repeated generations and comparisons can reuse them.
On time-series snapshots, ready candidates share a projected read of the
native features and forward labels. The evaluator visits each complete
instrument in receipt order. Causal plans receive only native columns, and
each plan has its own history, input mask and output. The scorer restores
physical row order for cached signals. Worker admission uses the largest
instrument and available memory. Cross-sectional decisions and legacy runs
continue to use the standalone evaluator.
The paired comparison recomputes
scores for the candidate and reference on the same labeled observations and
viable scoring groups. For a derivative, the unchanged parent and two controls
(current price and one-step return) share the comparison. `delta` is the
candidate's common-support score minus that reference's common-support score.
An improvement requires an oriented Rank IC gain above 0.000001 over each
reference in both windows, sufficient coverage, and a distinct signal ranking.
Use `benchmarkComparisons: "all"` for additional comparisons. The reports
retain raw scores and scores in the discovery direction. Both intervals must
support the chosen direction and an independent reviewer assesses promotion.
When the operator selects parent revisions for an exploratory generation,
its discovery scores can qualify offspring for further mutation or crossover.
The separate improvement verdict records whether the held-out comparison
supports the change.
These are factor statistics. A strategy comparison also needs matching
NautilusTrader execution, fills and cost assumptions in a separate backtest.

On upgrade, an active run with a discovery snapshot keeps that snapshot.
Resuming a saved walk-forward checkpoint finishes the run. Its report and
export retain the folds that were already recorded.
A separate strategy build can backtest a strategy on a later
interval. [Strategy delivery](strategy-delivery.md)

## HTTP

| Method and path | Payload / result |
|---|---|
| GET `/api/models` | Available Pi models with supported reasoning levels and speeds |
| GET `/api/settings` | Current settings and credential connection status for the local dashboard and CLI |
| GET `/api/settings/model/usage` | Requires settings access. Returns Pi Durable's cumulative model usage for the active state directory, keyed by `provider/model` in `models`. |
| POST `/api/settings/:section` | Apply a model action or update fields in the `nautilus`, `review` or `data` section |
| POST `/api/runs` | `id` (UUID request key), `preset` (minute or paper), `model`, `thinking`, `start`, exclusive `end`, `horizon` in minutes and `seed`. Optional `data` carries the catalog query, e.g. `{"data_cls":"nautilus_trader.model.data:TradeTick","identifiers":["ETHUSDT.BINANCE"]}`. Optional `evaluationMode` selects `time_series` or `cross_sectional` for the whole run. `targetField` selects the time-series return field. `decisionIntervalSeconds` and `maxQuoteAgeSeconds` accept positive integers for cross-sectional evaluation. The minute preset accepts `generations`, `plateauWindow` and an optional `parallel` limit. Both presets default to the full generation. |
| GET `/api/runs` | Run summaries |
| GET `/api/runs/:id` | Current snapshot with already settled generations |
| GET `/api/runs/:id/events` | Snapshot stream; reconnect reads latest state |
| POST `/api/runs/:id/actions` | `{"action":"pause"}`, resume, or stop |
| GET `/api/runs/:id/export` | Schema v3 with discovery elites, scores, all settled revisions, external library ancestors, source decisions, and per-generation benchmark evidence |

## Developer checks

Node 24 and Python 3.12 are required. Install npm dependencies and
`quant/requirements.txt`, then run `npm test`. Tests exercise Pi SQLite
persistence, selection and time alignment with test observations, never model
billing or market returns. Use the actual browser and Linux sandbox for release
acceptance. A protocol test is not a live model validation.
### Research design and review

New research records the accepted field list, clock, mode and evaluation
method on each factor revision. Research receives unavailable field or mode
feedback before the Coder runs. Current time-series IC tests a predictive
association; an assigned benchmark comparison uses common observations, not
arbitrarily matched control cohorts. An unavailable test is a design limit,
not a malformed code response.

Keep the initial Lead brief for audit. Candidate and promotion review use
the accepted revision rather than enforcing a superseded Lead brief. Logic
feedback goes to Research, while isolated implementation feedback and concrete
counterexamples go to the Coder without changing the approved design.
Runs admitted before this contract keep their original prompts and checkpoints.

### Agent reference lookup

Lead and Research can query public sources and the local factor library independently.
Local search matches saved names, formulas, inputs and identifiers, returns validation
status, and opens the saved hypothesis and lineage by exact ID. It does not expose
previous outcome scores to the agent or automatically adopt a factor. Coder and
Reviewer do not receive either search tool.

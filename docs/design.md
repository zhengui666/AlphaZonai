# Research measurement contract

The question determines the unit of analysis. Pick one of the three tasks
before reading data. The [README](../README.md) covers commands and access.
[Method mapping](method-mapping.md) explains which choices come from the
paper and which belong to this implementation.

| Task | What stays fixed | What the result answers |
| --- | --- | --- |
| Conditional event statistics | Price field, adjacent-observation drop threshold, horizon and cooldown policy | Among triggers with a mature return, how many prices rose? |
| Evaluate a saved revision | Revision, input declaration, scoring mode and any recorded direction | How does this exact definition perform on the specified observations? |
| Explore hypotheses | Data scope, evaluation rules, candidate and model budgets | Which proposals qualify on discovery and survive a later check? |

The first two tasks use the catalog and the evaluator directly. They make
no model requests, perform no literature search and create no descendants.
Each measures the requested window once. Only exploration uses research
roles and reserves a confirmation interval. All three tasks produce
observational evidence. None initiates strategy execution.

## Data and clocks

NautilusTrader reads a structured catalog query. The default class is
`nautilus_trader.model.data:Bar`. Pass exact native identifiers to select bar
streams. A custom class must be registered in the configured Python runtime.
`instrumentField` can identify a custom series. `fieldUnits` records known
units separately from the catalog query.

Research uses UTC intervals `[start, end)`. The catalog's inclusive upper
bound is the preceding nanosecond. Additional native time selectors narrow
the interval. The report records both requested and effective bounds.
A window with zero observations, one without mature labels and one without
enough variation have different diagnoses.

Observations are ordered by `ts_init`, then instrument, preserving source
order within a tie. The index column `ts` is the receipt clock used for
replay. `ts_event` is the stored event clock. Neither field establishes
how the upstream publisher timestamped its data. Revised observations need
their actual publication or receipt time to support a historical claim.
Equal receipt times remain separate observations and physical positions
associate outputs with labels.

### Time series

A native stream consists of one instrument and, for bars, one bar type.
The default price is the appropriate close, trade price, quote midpoint
or native price-update value. `targetField` selects a numeric source.
For observation time `t` and horizon `h` minutes, use the last receipt
`s` in that stream satisfying `t < s <= t + h`. Require observations
through `t + h` in the same window. The simple return is
`price(s) / price(t) - 1`. A zero base, invalid price, missing later
receipt or incomplete follow-up leaves the label missing.

`maxLabelAgeSeconds` bounds the gap `t + h - s`. Omission leaves the gap
unbounded. Zero requires an exact endpoint. At seconds 0, 1 and 3600,
prices of 100, 101 and 90 give a five-minute as-of return of +1% at
second 0. Its endpoint is 299 seconds old. A 30-second limit drops that
label. The later price of 90 never substitutes for the endpoint.

### Cross-sectional decisions

One native feature stream per instrument supplies the latest receipt by
each UTC decision. With mixed bar frequencies for an instrument, specify
the desired stream in `data.identifiers`. A fixed panel request reports
the conflict. In automatic mode the time-series analysis can still use
all streams separately.

The decision interval defaults to 60 seconds. A decision requires a valid
received quote, with positive bid and ask at least as high as bid. Both
receipt age and event age must be nonnegative and within
`maxQuoteAgeSeconds`, which defaults to one interval. Last arrival wins
a tie. When the feature class is different, the evaluator reads
`QuoteTick` for the selected instruments from the same catalog.

The price for both endpoints is `quote_mid`, computed from bid and ask.
The horizon endpoint must fall inside the window and have a fresh quote
received strictly after the decision. A close up 2% and a midpoint down
1% therefore give a panel label of −1%. Native time-series label
tolerance and feature freshness have separate meanings.

### Observed support and provenance

`labelStats[mode]` records clock, price field, horizon, endpoint tolerance,
valid label count and its fraction of all rows on that clock. The median,
95th percentile and maximum gap summarize available later endpoint receipts,
including ones rejected for age. The label table keeps the actual
`targetTs` for this audit. A factor never sees a forward price, return
or endpoint timestamp.

`snapshotId` identifies ordered logical feature, decision and label values.
A change of directory or Parquet row group size leaves it unchanged.
A price correction or a different order of distinct same-time arrivals
changes it. Query digest, class, Nautilus version, evaluator version,
time zone and ordering convention accompany the field and unit inventory.
A separate comparison receipt binds the files to a phase, window, modes,
horizon, quote and label clocks and optional fixed lag. The bridge checks
the receipt before and after comparing definitions.

SQLite retains measurements and scope. Temporary data and score caches
can be released at completion. A digest can verify a later read when the
catalog is still available. Recovering original data requires a retained
source version. Different digests alone say nothing about time overlap.

## Conditional event statistics

Use the immediately preceding observation from the same stream, including
earlier receipts tied on time. Both prices must be finite and the previous
price must be positive. A missing price breaks adjacency. A threshold
`d = 0.02` means `current / previous < 0.98`. Exactly 98 after 100 does
not qualify. This tests a drop **between observations**. A five-minute
lookback for the drop would be a different question.

The isolated evaluator produces a trigger flag or an unknown value using
only current and past observations. The scorer joins future labels afterward.
The result repeats the executed condition so it can be checked against
the request. `eligibleRows` counts valid adjacent pairs.

- With cooldown off, count each trigger. `overlapping` counts accepted
  starts strictly before the preceding accepted window ends in that stream.
- With cooldown on, keep the first trigger, then suppress later triggers in
  the same stream until its horizon. A start exactly at the horizon is
  eligible again. `suppressed` counts the excluded triggers.
- `hits` is the accepted trigger count H. `matured` is the number N with
  valid returns, and `missing = H - N`. `up` counts strictly positive
  returns, `flat` counts zero returns. `upRate = up / N` and `meanReturn`
  is the arithmetic mean over those same N returns. Both are null at N = 0.

For five accepted, mature events each returning −3%, the result is 0/5
up and a mean of −3%. No IC threshold applies. Overlapping outcomes can
share price history. A frequency alone establishes neither statistical
independence nor a causal effect.

## Writing a causal factor

Use the [causal operator reference](../skills/cogalpha/causal-operators.md).
The evaluator supplies a field catalog per mode. `native` lists exposed
feature names. `aliases` maps them to physical native columns. Reserved
index names are `ts` and `instrument`. The panel adds `quote_bid`,
`quote_ask`, `quote_mid`, `quote_bid_size`, `quote_ask_size`, availability
time `quote_ts` and source time `quote_event_ts` from the same quote.
Native histories can supply `event_signal(events)` or multiple named
`event_signal_<name>(events)` functions. Read each output by function name
on the decision row and return one final signal. A native `quote_mid` is accessed as
`df["native.quote_mid"]` on the panel when that alias is free.
The event expression sees native observations before decision alignment.
`cs_rank` applies only to eligible instruments at the current decision.

Bubblewrap isolates compilation of submitted source. Preflight reports
actual field references, native requirements, event fields and operators.
An unavailable column, a missing event function or a rank on an incompatible
clock can be diagnosed before a review. The trusted worker evaluates
compiled operators on projected columns and emits position-aligned float64
values with optional boolean abstentions. Saved definitions and model
responses supply source, never executable plans.

### Inputs, abstention and missing values

`inputs.fields` declares physical native requirements. Numeric fields must
be finite and other required fields present. `minHistory` counts valid
observations in the stream including the current one. `windowSeconds`
bounds elapsed time from the oldest required receipt to scoring.
`maxAgeSeconds` bounds observation age at receipt and at scoring, using
`ts_event` where available and receipt time otherwise. These requirements
control eligibility. A lag of 20 still counts rows, including rows with
missing values. It does not search backward for 20 valid observations.

The panel forms its ranking universe from observable input eligibility.
A future label's availability never decides who participates. History
for a native factor follows the complete received stream. A panel factor
uses that instrument's eligible decision rows.

A factor may return a Series or a pair of columns. A true `abstain` flag
requires a missing value and an observed exclusion or a deterministic
warm-up. An unknown prerequisite alone leaves the missing value unflagged.
The flag must be boolean with no missing entries. Infinite output fails.

```python
def factor(df):
    previous = lag(df.close, 1)
    known = isfinite(df.close) & isfinite(previous) & (previous != 0)
    change = df.close.where(known) / previous.where(known) - 1
    warmup = cumsum(1) < 2
    quiet = known & (abs(change) <= 0.005)
    return pd.DataFrame({"factor": change.where(~warmup & ~quiet),
                         "abstain": warmup | quiet})
```

Count rows in this order.

1. `scoringRows` have an instrument and a forward return. Check support
   on this population first. Four labeled observations in one series
   remain insufficient even if every required field exists.
2. Subtract `inputUnavailable` to get `eligibleRows`. Only a loss of
   otherwise adequate support at this step is an input-coverage issue.
3. Subtract intentional abstentions to get expected outputs. Subtract
   `outputMissing` to get finite pairs. The unexpected missing rate divides
   by expected outputs. The default limit is 30%, with equality allowed.
   A zero denominator supplies no signal evidence.
4. Report actual scoring groups, usable samples and independent support.
   A constant signal cannot produce a correlation. Sparse active signals
   may score when the remaining observations meet the same group rules.

## Predictive statistics

Each group needs at least five paired observations and variation in both
signal and return. IC is Pearson correlation. Rank IC is Pearson correlation
of average ranks, including ties. Two distinct signal values suffice.
A signal with two values in each contributing group enters a binary pool.
More levels place it in a continuous pool.

With at least 16 pairs, mutual information uses joint rank bins. Set
`B = min(8, floor(sqrt(n)))` and assign rank r to
`floor((r - 1) * B / n)`. Sum `p(x,y) log(p(x,y)/(p(x)p(y)))` over
occupied cells, subtract `(occupiedX - 1)(occupiedY - 1)/(2n)` and floor
at zero. ICIR and Rank ICIR divide the corresponding mean by sample
standard deviation across valid windows. Fewer than two windows or a
standard deviation at most `1e-12` gives null. IR and MI are descriptive.

**Time series.** Measure each native stream over all its pairs. Divide
its chronological pairs into up to five blocks, starting with
`min(5, floor(n / 5))`. Keep tied receipt times together. Measure IR on
valid blocks. Greedily retain non-overlapping valid blocks, with the next
start at least one horizon beyond the preceding block's last observation.
A stream contributes to selection when at least two such blocks survive.
Average streams within an instrument, then instruments with equal weight.
For each metric only defined values enter the mean.

**Panel.** Each decision contributes one paired value per instrument.
Measure each valid decision separately, then average decisions equally.
Reporting IC requires five valid decisions, reporting MI requires five
with MI. Selection requires five valid decisions spaced by at least the
horizon. The independent subset determines the direction vote. Descriptive
metrics still use all valid decisions.

**Direction.** A block votes +1 if both correlations are positive, −1 if
both are negative, and zero otherwise. A strict majority determines the
vote at each level. Time series aggregate blocks, then supported streams
within an instrument, then instruments. Panels vote across the spaced
decisions. `independentBlocks` in time series is the maximum for one
stream. Read `supportedSeries`, `supportedInstruments`, `supportedSamples`
and `instrumentSupport` to see what actually contributed.

**Which score to read.** The evaluator returns descriptive `scores` and,
where support permits, `selectionScores`. The latter uses only supported
streams in time series. For example, a +1 stream on A with two independent
blocks and two −0.2 streams on B and C with one block each yield a
descriptive mean of +0.2 and a selection mean of +1. The evidence supports
a statement about A alone. A broader claim needs a separate coverage rule.

The report preserves the original sign in `rawScores` and
`rawSelectionScores`. Research declares `expectedDirection` before coding.
Positive and negative predictions keep their sign even if the observed
association points the other way. Only a two-sided exploratory design
takes its sign from discovery Rank IC, preferring supported observations.
A negative direction reverses the sign of correlations
and IR. MI is unchanged. Confirmation keeps the recorded direction.
Evaluating an unchanged revision without a recorded sign reports raw
values only. A later window and an overlapping window are identified
separately from changes to the measurement scope.

## Factor libraries and comparisons

A library entry records the definition, inputs, mode, source and direct
lineage. Search results and citations can inspire a hypothesis. A matched
baseline needs an executable definition on the requested clock.
[Example manifest](../examples/bar-factors.json) shows the structure.
Automatic reuse requires an eligible revision. Explicitly selected public
imports may enter as drafts after checks. A prior research source ending
after confirmation starts, or with unknown end, cannot provide independent
parent evidence. The report distinguishes adaptations from unchanged sources.

Every predictive candidate, including a seed with no parent, is compared
with the current price, the one-observation return,
any requested fixed trailing return (2 to 256 observations) and direct
parents. A mutation of an already scored crossover also competes with
the intermediate formula at its original direction. The return controls mark exactly their first n rows per stream
or instrument's decision history as warm-up and restart in each window.
A later missing price receives no warm-up exemption. Controls record their
source, version and SHA-256 definition digest.

Recompute every score on the intersection of labeled rows, input eligibility,
active outputs and finite pairs. All scoreable members of the required
family use the same intersection. Additional references requested by
`benchmarkComparisons: "all"` are measured pairwise. A missing required
comparison leaves the claim unconfirmed. A missing optional comparison
cannot remove observations from the required family.
Each pair carries one shared `coverage` object. Both sides retain their
own raw and oriented scores. Bar and trade panels also compare with the
latest native price relative to the midpoint and displayed size imbalance
when available. Each diagnostic uses its own intersection. A known effect
can pass confirmation without showing any gain over these diagnostics.

The paired score uses only groups with common support. `delta` subtracts
the reference from the candidate in their recorded directions. Identical
or exactly reversed ranks on all common scoring groups indicate a recycled
signal. An improvement requires distinct ranks, adequate common coverage,
support for the candidate direction and a Rank IC gain strictly above
`0.000001` over each required reference in both windows. A comparison
without frozen directions can report raw measurements but cannot establish
a directional gain.

The UTC-day error estimate uses the same weights and ranks as the
paired Rank IC. For native streams partition the normalized rank dot
product by day, subtract each day's row fraction times the stream
correlation, then average streams within instruments and instruments
equally. For panels center each decision at the pooled mean and divide
by the total decision count. Sum the signed candidate-minus-reference
residuals within each day. For D days with daily residuals r, the error estimate is
`sqrt(D/(D−1) × sum(r²))`. It treats the observed ranks as given. Serial dependence
can make it optimistic. A flag records labels extending past the next
observed day's first origin.

For timing sensitivity, shift the entire return interval forward by one
decision interval or the median positive native spacing across streams.
Use only exact timestamps in the same stream. Native ties use the final
observation. Duplicate panel labels at one instrument and decision use
their mean. Recompute the ordinary and delayed correlations on the same rows
and varying groups. The reviewer sees the change in both candidate and
reference. This check cannot estimate fills or execution costs.

An explicit quote clock on a time-series factor run or remeasurement
requests a midpoint comparison when the target is close or trade price.
Only exact common endpoints enter the paired comparison. Signals retain
their native history, label clock and original scores. Without a quote
clock a time-series-only request skips the additional quote scan.
Exported elites and strategy inputs carry `holdoutChecks` with gains,
comparison status and the available price and timing diagnostics.

## Discovery, confirmation and stopping

Exploration starts with a split at three quarters of the effective query
interval, measured in elapsed nanoseconds. Each window builds features,
history and labels independently. The evaluator reports supported modes,
known insufficiency and measured counts. Unknown coverage calls for a
full check. If every allowed mode lacks support, exploration stops before
requesting any model work. Discovery never expands into the held-out
quarter to compensate for a short sample.

| Owner | Decision |
| --- | --- |
| Lead | Assign a distinct question to each branch ID, including siblings that share a role. Use prior discovery results to guide the next round. |
| Research | State a testable hypothesis, direction, single-output formula, required fields and clock. Revise the hypothesis when the logic fails. |
| Coder | Implement the accepted hypothesis, declare the inputs and explain proposed changes to sample selection. |
| Reviewer | Return separate judgments on implementation and logic. Identify erroneous requirements, missing units or a counterexample. |
| Evaluator and selection code | Measure support, score, rank, freeze revision IDs and signs, and check independent results. |

For open searches Lead and Research see signed price and return controls
measured on discovery only. These adaptive proposals share the discovery
sample. The proposal process starts with one simple mechanism and varies
the transformation across branches. An enabled public search starts with
the literature. Selected excerpts and input requirements reach the
Research branch. Code and review retain only citations. Known publication and revision dates must precede
confirmation, including when reading cached material. For dates specified
only to year, month or day, that UTC period must have ended. Missing source
dates and knowledge learned during model training remain limitations.

Both review judgments must pass. A declaration correction can go straight
to preflight. A change of code or input requirements is reviewed on the
new revision. A required unknown unit ends that candidate. Each candidate
has two shared repair opportunities across redesign and implementation.
An unchanged repair stops. Within a generation, the first branch to claim
a design in SQLite proceeds to Coder. A duplicate can use one remaining repair
to propose a different calculation. A repeated design records its owner.
Promotion uses a fresh reviewer session. A rejection marks the revision
failed. An interrupted or unavailable review leaves it evaluated and
unconfirmed. Both retain the original measurements.

`maxCandidates` bounds issued candidates. `maxModelCalls` counts distinct
Codex requests including format corrections. Reattachment and provider
transport retries reuse their initial reservation. A generation can also
end on missing support, exhausted budget or the planned terminal round.
A configured plateau schedules a final round. A pause takes effect at a
generation boundary and each pause has its own resume signal.

Selection first removes failures and candidates missing support or the
required direction. Oriented IC must be positive. Oriented Rank IC must
meet the preset floor with a matching direction vote. Apply required
discovery comparisons in every generation, including when choosing parents.
Keep failures out of positive feedback. Separate pools by mode and signal
kind. Retain one representative per distinct rank pattern including sign reversal.

Within each pool, let K count all scored final and intermediate crossover
directions through the current generation across the run. Count exploratory
signs twice. For each required reference, subtract the UTC-day error
estimate times `sqrt(2 log K)` from the paired signed Rank IC gain.
Order by the smallest such margin across required references. Fewer than
two measured days or horizons of a day or more leave the daily adjustment
unavailable. Order those cases by the smallest pooled gain after adjusted
cases. Break ties using oriented Rank IC, IC and stable ID. Drivers without
paired measurements use that tie order directly.

The final round pools distinct eligible discoveries from all generations.
Each still needs its original comparisons, including direct parents with
their recorded signs. The pooled order uses only the required controls
shared across generations with the run-wide K. The final selection stores
these margins as `controlGains`. The candidate retains the margin across
all its required references. A parent and its descendant can both reach
confirmation. They keep separate reference sets and share the same
confirmation window. Each revision stays in its original generation.
When open exploration has no compatible second parent, crossover slots
test independent mechanisms. Explicit questions and requested parents
retain their original scope.

This ordering rewards consistent gains when searching many possibilities.
It estimates neither a probability of false discovery nor a simultaneous
confidence interval. It omits unscored implementations, earlier runs and
manual experiments. A singleton can still have a negative adjusted margin.
The signed floors and two-window comparison requirements remain unchanged.

| Preset | Parent Rank IC floor | Elite Rank IC floor | Parent capacity |
| --- | ---: | ---: | ---: |
| minute | 0.002 | 0.004 | 12 |
| paper | 0.005 | 0.010 | 32 |

Divide capacity evenly across nonempty pools with any remainder in sorted
pool order. Parent and elite cutoffs use the 65th and 80th percentiles,
respectively, on the discovery ordering. The per-metric bands remain
descriptive for groups ranked by paired gain. A singleton still faces the
absolute tests and required comparisons. At a tie, use the sorted order and cap places at the
smaller of pool capacity and the rounded-up upper-tail count.

Save the terminal shortlist, cutoffs and directions before opening
confirmation. Empty shortlists require no confirmation read. Confirmation
can only remove entries. Prior examinations of overlapping confirmation
windows are recorded as exposure. Repeated attempts on the same dates can
bias later choices even when revisions have different names or digests.

## Evaluator resources and verification

Standalone scoring and time-series batches reuse masks by snapshot, mode,
runtime and canonical input requirements. The final output cache also
includes source, horizon and missing-output limit. Reordering declared
fields or changing only the missing limit leaves the input mask reusable.

The Node scheduler reserves CPU and estimated memory. Ready time-series
definitions can share a projected read in batches of up to 24. Python
processes one complete instrument at a time, restores physical output
order and can lower the worker count. A known zero memory budget blocks
admission. Unknown memory permits at most one worker. Temporary pressure
uses cancellable waits. A complete history exceeding a known hard limit
fails with `EVALUATOR_RESOURCE`. The standalone deadline is 30 seconds
plus one second per 50,000 input rows rounded up, including decisions.
Resource failures do not justify a model repair.

These thresholds are implementation choices. Synthetic tests check
arithmetic, clock boundaries, support classification, duplicate handling,
control warm-up and cancellation. They cannot establish that five pairs,
two independent blocks, fixed pool quotas, a 30% missing rate, the 75/25
split, the stated floors or either event overlap policy work well on a
given market. Compare them on separate development data using coverage,
direction stability, selection turnover and uncertainty under clustered
events. Reserve fresh dates for the final test.

For performance changes compare like-for-like inputs, peak memory,
throughput, tail latency, model requests per useful revision, token and
cache use, persisted bytes and response sizes. [Prior scoring measurements](scoring-performance.md)
and the [prompt-cache study](prompt-cache-study.md) describe specific
workloads. They provide no current deployment guarantee.

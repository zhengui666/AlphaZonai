# AlphaZonai 0.11 performance checks

## Historical option signal replay

Run `python tests/bench_options.py` in the Python 3.12 environment from quant/requirements.txt. Set QUANT_ROOT to the absolute quant directory from 6862ae3 for comparison with the original code. Each workload uses one warmup and five measured BacktestEngine runs. Times are median process CPU seconds in engine.run, excluding catalog preparation and engine construction. The synthetic contracts cover both calls and puts and a snapshot spread signal. The workload shortens the session as the chain grows.

| Contracts | Quotes | 6862ae3 | 0.11 | Speedup |
|---:|---:|---:|---:|---:|
| 100 | 12,100 | 0.200 | 0.151 | 1.32× |
| 1,000 | 61,000 | 1.636 | 0.749 | 2.19× |
| 10,000 | 70,000 | 16.751 | 2.187 | 7.66× |

The SHA-256 digest of each full RankIC report matched across versions. The biggest improvement came from avoiding per-instrument subscriptions for pure snapshot factors. Results vary with machine load. These times exclude order matching, model inference and catalog isolation costs.

## SQLite projection

Run `node tests/bench-study-index.mjs`. With 10,000 in-memory rows carrying 8 KiB source strings, the local 50-row query and JSON decode p95 went from 0.771 to 0.248 ms across 101 samples. Measure HTTP and UI latency separately.

## Research and prompt reuse

Run `node --test tests/studies.test.ts tests/bench-prompt-cache.test.ts tests/prompt-cache-metrics.test.ts`. The deterministic three-branch fixture uses one shared reading, seven validation replays and one holdout. The fixture checks dispatch accounting, isolation and evidence flow with scripted responses.

For a configured instance, compare identical role profiles and assignments on fresh development and held-out runs with `node tests/bench-harness.mjs STATE_DIR development` and the corresponding holdout command. For each portfolio task run `node tests/bench-prompt-cache.mjs DATABASE STUDY_ID [PRICE_FILE]`. Price files map connection/model to input, cached and output USD rates per million tokens. Estimates require complete pricing and usage. Compare weighted cached fraction, request hit rate, uncached input, output and latency for first and later turns separately. Include retries and missing usage. Report cost per passing frozen portfolio and time to first pass across matched tasks. No generated model answers are cached across independent hypotheses.

No production chain or configured AlphaZonai model profiles were available for this run. Live cache hit rates, model costs, market performance and end-to-end research speed remain unmeasured.

## Multi-leg execution against v0.11.0

Run `python -W ignore tests/bench_option_execution.py /path/to/v0.11.0` and
`python -W ignore tests/bench_option_execution.py` from the same environment.
Use baseline, candidate, candidate, baseline order. Each process warms once and
collects nine process CPU samples per workload. Compare the printed hashes
before timing. Each row below had the same hash in all four runs. Each candidate
batch median was lower than both baseline batch medians.

| Workload | Baseline median ms | Candidate median ms | Speedup |
|---|---:|---:|---:|
| 10,000 secured put reserve estimates | 79.18 | 33.29 | 2.38× |
| 10,000 option fill commissions across four days | 68.85 | 31.01 | 2.22× |
| Vertical credit | 157.10 | 122.61 | 1.28× |
| Long straddle | 181.29 | 154.97 | 1.17× |
| Cash-secured put | 94.40 | 81.75 | 1.15× |

The final three rows run the native engine with 10,000 quotes per leg,
one opening and closing cycle, 10 ms latency, IOC fills, regulatory fees,
session accounting and reconciliation. They include engine construction and
disposal. The hashes cover order submission time, instrument and fill quantity,
net and component P&L, session reports and peak collateral. The fee workload
compares every commission. These controlled workloads stress quote traffic
while holding inventory. They do not imply the same gain on sparse snapshots.

## SPY portfolio study

The benchmark reads the public [IBKR snapshot archive](https://github.com/GimmeDatKnowledge/options-data/tree/5041b92b4c97ec93de38a9803f8dd99781554238).
Use a new local data directory. The converter checks both SHA-256 digests.
No market data or model weights are included in the repository.

```sh
for n in 1 2; do
  curl -fLO "https://raw.githubusercontent.com/GimmeDatKnowledge/options-data/5041b92b4c97ec93de38a9803f8dd99781554238/options_spy_historical$n.csv"
  mv "options_spy_historical$n.csv" "historical$n.csv"
done
python tests/bench_spy.py . state/spy
```

Use Python 3.12 with NautilusTrader 1.231.0, Node 24 and bubblewrap.
To exercise configured Codex roles and their full Skills with the historical
receiver, run `node tests/bench-spy.mjs state/spy/profile.json STATE_DIR`.
This uses one fixed literature note and real isolated backtests. The in-memory
study runs independently of the production database. This mode may incur
provider charges. Check the provider's billing export for actual charges.

For the offline experiment use llama.cpp b13095 with [Qwen3.5 0.8B Q4_K_M](https://github.com/Hamylka/qwen3.5-0.8b-gguf/releases/tag/b13095-q4_k_m)
(SHA-256 ef95cf5a0df018d12068b29f8696e770812e233c7a02382e2ca1d10097d448c4).
Start a dedicated loopback service and run the following commands in separate
shells. The server uses a single slot with its own context window. No call or
token quota is imposed by the benchmark.

```sh
llama-server -m model.gguf -c 16384 -np 1 -t 4 --port 18764 --reasoning off --jinja
SPY_CACHE=off node tests/bench-spy.mjs state/spy/profile.json > state/off.json
SPY_CACHE=on node tests/bench-spy.mjs state/spy/profile.json > state/on.json
```

The local adapter uses the production study workflow, agent contracts, SQLite
call log and receiver. It translates tasks to compact, role-specific prompts,
using constrained JSON instead of free-form code generation. An initial
free-text diagnostic trial stopped all three branches after 55 seconds.
A subsequent diagnostic failed to finish and was interrupted. The final
experiment uses structured diagnostics and retains every single with fills,
no invalid sessions and reconciled costs. A model chooses signed terms from
seven features across three families. A fixed Signal template applies the
choices to same-strike pairs. Each pair gets one score on both legs.
The model selects among eligible combinations, with an independent receipt
check for the strongest validation net and positive holdout net. The small
model still made unsupported statements about the paper. Its explanations
should not be used as evidence.

### Interpretation of the historical experiment

The two files yielded 56,728 regular-session quotes for 1,118 same-day
contracts across ten observed dates. The IBKR time column supplies event and
receipt time. Snapshots omit intervening trades, quotes and queues. Invalid
or absent sides were excluded. Membership uses contracts observed at some
point during that session. Signals see only fresh pairs, but this roster
is not a point-in-time listing archive. This benchmark uses the repository's
2026 Alpaca fee schedule as a common stress assumption on 2025 IBKR quotes.
There are no actual broker orders or historical broker fee claims.

Each replay starts with USD 100,000. The first six sessions form development.
March 27–28 form validation. March 28 lacks morning quotes, leaving only one
active validation day. April 8–9 are held out. Three signed factors were
selected, each favoring the higher value. D denotes minimum ask depth,
P denotes total ask premium and R denotes spread divided by premium.
Positive holdout net after fees was chosen for this experiment only.

| Validation | Net USD | Fills |
|---|---:|---:|
| D + P + R | -1,116.72 | 12 |
| D | -1,253.36 | 14 |
| P | -258.25 | 13 |
| R | -1,313.51 | 12 |
| D + P | -0.57 | 29 |
| P + R | -1,329.23 | 17 |
| D + R | -1,384.87 | 20 |

The frozen D + P pair lost USD 1,611.52 over 24 fills including USD 3.52
in fees. Both sessions reconciled with no invalid days. The model correctly
reported failure. Independent retrospective controls on those dates returned
USD -1,991.16 (D), -2,420.95 (P) and +1,635.09 (R). They were run after the
verdict and were never shown to selection. Using these dates to improve the
strategy would consume them as development data. No profitable edge is established.

For the independent check, use the local benchmark JSON and the same profile.
Append one quoted title such as `"higher depth"` to replay a control.

```sh
PYTHONPATH=quant OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 python tests/bench_spy.py replay state/spy/profile.json state/on.json
```

Three isolated runs per revision gave median wall times of 4.437 s on
v0.11.0 and 4.323 s after optimization. All six session, execution and P&L
digests matched. The ranges overlap. The sparse two-day workload includes
process startup, sandboxing, catalog windowing and reading. A stable speedup
for the entire sparse-data job was not demonstrated.

### Measured model and cache usage

| Local llama.cpp condition | Study wall seconds | Hits | Cached input | Cached share |
|---|---:|---:|---:|---:|
| Cache off | 80.83 | 0/13 | 0 | 0% |
| Cache on, fresh process | 71.47 | 12/13 | 1,932 | 39.37% |
| Cache on, warm process | 61.37 | 13/13 | 3,587 | 73.10% |

The warm run followed the cache-off trial in the same process. Restart
llama-server before the fresh run. All three used 4,907 input and 750 output
tokens, 13 completed requests, 3 development replays, 7 validation replays
and 1 frozen replay. No token counts were inferred from text. Cache hits
mean a positive cached input count reported by llama.cpp. The local model
uses the API transport interface with no paid API requests. External model
charges were USD 0. Machine charges and electricity are unknown. The timer
includes inference, queueing, profile inspection and replay, excluding data
conversion, model loading and offline retrospective checks. One trial per
condition demonstrates reuse and does not establish a production latency
distribution. No OpenAI provider cache or billing data was available.

## 0.12 experiment on sparse historical options

### Data and replay protocol

The new [SPY archive](https://github.com/ishmael07/spy0dte-bots/tree/8c76c1c2a757f96a5db63f04a24f09c473d3a5e3/alpaca/runtime/data/live)
contains Alpaca indicative snapshots and some delayed trade closes recorded as
equal bids and asks. Download only historical quote JSON, never bot code or
orders. The loader verifies an aggregate SHA-256 over filenames and bytes.
Use a dedicated path outside the account state and sandbox runtime.

```sh
rev=8c76c1c2a757f96a5db63f04a24f09c473d3a5e3
repo=ishmael07/spy0dte-bots
mkdir -p state/quotes
gh api "repos/$repo/git/trees/$rev?recursive=1" --jq '.tree[].path' |
  grep '^alpaca/runtime/data/live/quotes_2026-.*\.json$' |
  while read -r path; do
    curl -fsSL "https://raw.githubusercontent.com/$repo/$rev/$path" -o "state/quotes/${path##*/}"
  done
python tests/bench_spy.py state/quotes state/spy26 --indicative
```

After excluding October 8 (only the last 47 minutes), missing sides, locks,
crossed markets and out-of-hours rows, 402,892 quotes remain. The clock uses
New York hours including the November DST transition and both early closes.
The source labels a snapshot by the preceding minute. The loader advances
that label by two minutes as a conservative availability assumption. There
are no exact exchange timestamps or displayed sizes. Each L1 side has
one assumed contract. Selection ties can admit more than one pair. Do not
interpret this as evidence of executable prices, capacity or actual returns.

The development period covers 32 sessions from October 9 through November 23.
Validation covers 11 sessions from November 24 through December 9. The final
11 sessions from December 10 through December 24 are held out. Each account
starts independently. Each third within a window shares the same continuous
cash path. No refitting occurs between thirds.

The pilot used the earlier half-hour schedule. Both models abstained because
two controls had unresolved positions during development. On November 20 the
722 strike stopped quoting before the next decision. The revised experiment
uses one entry decision 30 minutes after opening, maximum ask imbalance of
35% of combined ask and exit checks every ten minutes. The predeclared
independent comparison ranks lower relative spread, lower skew and lower
premium equally. Neither pilot saw holdout feedback.

### Reproduction

Use the same local single-slot server settings for each model, starting
a new process per study. The larger [Qwen3.5 4B Q4_K_M](https://github.com/runawrs/qwen35-4b-gguf/releases/tag/v1)
GGUF digest is 00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4.
Use the 0.8B artifact above for the smaller run. No call or token budget
is configured. Prewarm date windows to compare inference on the same
catalog preparation basis. Use a fresh in-memory study database each run.

```sh
PYTHONPATH=quant python - <<'PY'
import json
from pathlib import Path
from datetime import datetime, timezone
from nautilus_ext.catalog_window import replay_catalog
profile = json.loads(Path('state/spy26/profile.json').read_text())
for date in ('2026-11-24','2026-12-10','2026-12-25'):
    end = datetime.fromisoformat(date).replace(tzinfo=timezone.utc)
    replay_catalog(Path(profile['catalog']), None, end, profile)
PY
llama-server -m q4.gguf -np 1 -t 4 --port 18764 --reasoning off --jinja
# In a separate shell
SPY_EXTENDED=1 SPY_MODEL=Qwen3.5-4B node tests/bench-spy.mjs state/spy26/profile.json > state/four.json
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json blind
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json state/four.json --max-net
PYTHONPATH=quant python tests/bench_spy.py replay state/spy26/profile.json state/four.json --max-worst
```

The local adapter uses restricted JSON choices, the real study scheduler and
isolated native execution. It permits four features (combined spread, relative
spread, widest leg spread and total premium) plus skew. The model selects
signed terms from three families. The maximum-net and maximum-worst-third
rules use validation receipts only. Their replays are independent audits
after the model verdict. Do not tune on any of the final dates.

To use production Codex roles, supply a configured state directory instead
of the local adapter. The benchmark verifies the requested ID in the live
catalog on every configured connection and leaves saved roles unchanged.
A missing ID fails the run without silently substituting another model.

```sh
for id in astra6.3 sol6.2; do
  SPY_EXTENDED=1 SPY_CODEX_MODEL="$id" node tests/bench-spy.mjs state/spy26/profile.json "$STATE_DIR" > "state/$id.json"
done
```

### 0.12 measurements

Fresh isolated worker, same sparse IBKR SPY 8–9 April 2025 replay, measured
from receiver invocation through report, excluding benchmark module import
and catalog preparation. The 12 execution, session and P&L digests matched.
Wall times cover the combined changes, including direct instrument lookup.

| Mode | Runs | Median seconds |
| --- | ---: | ---: |
| 8d9b1f3 | 3 | 3.208 |
| Overlapped loading, cache disabled | 3 | 2.326 |
| First materialization | 1 | 3.072 |
| Reusing immutable window | 5 | 2.210 |

The expanded indicative SPY sample contained 402,892 quotes over 54 sessions
(32 development, 11 validation, 11 final). An earlier pilot stopped in
development for both models when a leg lost quotes on November 20. The
revised entry and exit protocol was frozen before evaluating final dates.
The target was maximum worst-third validation net with activity in each
third. Final acceptance required two positive thirds and positive net
excluding the best day. Dollar figures include modeled fees.

| Qwen3.5 | Seconds | Cached / input | Output | Validation worst third | Final net | Ex best day | Fills | Fees |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 4B | 233.56 | 2688 / 7132 | 600 | -134.89 | -43.18 | -131.99 | 48 | 2.18 |
| 0.8B | 101.39 | 2688 / 7520 | 701 | -173.07 | -95.36 | -184.17 | 52 | 2.36 |

Each run used 13 calls (12 with prefix reuse) and 11 replays, excluding
model load and shared prewarming. External inference charges were zero.
Local compute cost was unmetered. These are single runs with restricted
choices. Neither requested hosted model was available for measurement.
Neither local model selected its highest eligible worst third. Both failed
the final criterion despite the smaller model reporting a pass.

Independent validation-only selection by total net yielded -27.01 on final
dates for both candidate sets. Selection by worst third yielded -27.01
and -69.20 respectively. The preselected equal-weight low relative spread,
low skew and low premium control made 54.99 but lost 112.82 excluding its
best day. No tested policy cleared the robustness requirement. A subsequent
audit of stored receipts with beatSinglesBy=worstBlockNet rejected all
seven combinations per run. The optional holdoutProfit=positiveExBestDay
check rejected both model picks. These additional checks were exercised
on saved receipts separately from inference. The final dates are now
consumed and should be replaced for future out-of-sample claims.

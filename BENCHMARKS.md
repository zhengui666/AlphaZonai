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

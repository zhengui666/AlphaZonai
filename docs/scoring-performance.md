# Historical scoring measurements and the current synthetic fixture

The results below describe earlier releases. They have not been repeated on
the current runtime. The [current measurement rules](design.md) add endpoint
timestamps, independent-support scores, rank fingerprints, explicit control
warm-up and checks for memory availability. Preparation now hashes logical
snapshot contents. These changes affect both work performed and the
interpretation of results. The recorded latencies, memory peaks and ratios
apply only to the stated releases and machines.

The four-event reversal factor completed discovery scoring on 13,545,593 native
observations in 46.5 seconds. The v0.3.8 evaluator reached its 120-second
deadline on the same discovery snapshot. With that deadline extended for the
comparison, v0.3.8 produced the same five raw metrics on the same 13,532,841
factor/return pairs.

## Native workload

The Nautilus Hyperliquid catalog supplied bars for 99 instruments from
2026-01-01 00:00 to 2026-04-01 00:00 UTC, with an exclusive end. The query
selected `nautilus_trader.model.data:Bar` across the catalog. Time-series
returns used the close at a 20-minute horizon. Discovery ended at
2026-03-09 12:00 UTC. Confirmation began there with its own history and labels.
Both periods used the original definition, `inputs={}` and `nanLimit=0.3`.

```python
def factor(df):
    return -df['close'].groupby(level='instrument', sort=False).pct_change(periods=4, fill_method=None)
```

| Measurement | Discovery | Confirmation |
| --- | ---: | ---: |
| Native observations | 13,545,593 | 4,154,923 |
| Rows with forward labels | 13,533,234 | 4,148,324 |
| Scored factor/return pairs | 13,532,841 | 4,147,934 |
| Native preparation | 226.54 s | 70.18 s |
| Peak memory during preparation | 7.14 GiB | 3.00 GiB |
| Factor execution | 3.89 s | 1.49 s |
| Population statistics | 23.36 s | 5.57 s |
| End-to-end cold scoring | 46.48 s | 12.23 s |
| Peak memory during scoring | 5.70 GiB | 1.80 GiB |

The two native reads cover all 17,700,516 observations. The discovery
computation includes 495 chronological IR windows and gives each instrument
equal weight. All discovery receipt times, instrument and bar identifiers,
closes and forward labels matched the v0.3.8 preparation in physical row order,
including missing labels. Discovery selected direction +1 for the reversal as written.
The same direction produced raw IC 0.0435513083 and Rank IC 0.0553165313 on
confirmation.

| Raw discovery metric | v0.3.8 with extended deadline and v0.4.0 |
| --- | ---: |
| IC | 0.019845817980529493 |
| Rank IC | 0.027156901176070593 |
| ICIR | 0.8584413765019806 |
| Rank ICIR | 1.7924182780283493 |
| MI, nats | 0.01369525547760743 |

The released v0.3.8 scorer spent 144.2 seconds end to end before reporting
`FACTOR_RUNTIME`. The separately timed v0.3.8 comparison with a 300-second
deadline took 195.1 seconds, including 137.7 seconds inside the evaluator.
Its peak memory was 8.10 GiB.

## Two-generation comparison

A fixed Pi Durable research run used 12,690 native bars from six instruments,
two candidate definitions repeated in the next generation, one parent and
two controls. Fixed model responses kept proposals identical across versions.

| Same two-generation workload | v0.3.8 | v0.4.0 |
| --- | ---: | ---: |
| Native catalog queries | 3 | 1 |
| Factor executions | 19 | 5 |
| Input-eligibility calculations | 23 | 4 |
| Candidates sent to confirmation | 2 | 0 |
| Wall time | 27.33 s | 12.72 s |
| Peak memory | 482 MiB | 349 MiB |

The five executions cover the two definitions, their parent and the two
controls once on discovery. Including the evaluator availability check at
each preparation brings the execution counts to 22 and 6 respectively. The
two standalone raw score vectors and five retained common-support comparisons
matched across versions. Their common samples contained 8,916 or 8,922 rows.

Shortlisting changed the work performed. One candidate reproduced its parent.
The other lacked consistent direction across the common discovery time blocks.
The v0.4.0 run recorded an empty shortlist and skipped the confirmation read.
The wall-time comparison includes both this change and reuse of earlier work.

Timings use an isolated release container with the same pinned Python
dependencies, a read-only catalog and one OpenBLAS/OMP thread. End-to-end
scoring uses the production `quant/bridge.py score` entry point, starts
without aligned-output or eligibility caches, and includes process startup,
input, scoring and writes. The factor and statistics timers measure the
executor call and the final calculation on aligned outputs. Peak memory is
Linux cgroup v2 `memory.peak` for each container, including its subprocesses
and charged file cache.

## Ready time-series factors

`tests/bench-score-batch.py` times distinct cold factors at widths 1, 4, 8
and 24. The first factor is the original four-event reversal. Each group of
four tests explicit instrument reversal, trailing relative high-low range,
volume deviation from its trailing mean and trailing close-return volatility.
The six lookbacks are 4, 8, 16, 24, 32 and 48 observations. Each width uses
the same prefix on both evaluators and keeps the original 20-minute labels.
Each trial links the two source Parquets into a new temporary directory,
starts the production bridge and includes process startup, decoding, scoring
and cache publication in wall time.

The release comparison uses **13,545,593 synthetic observations** across 99
instruments, with 13,543,613 valid forward labels. A fixed seed generates
one discovery snapshot for both evaluators. Each trial runs in a fresh
Linux cgroup on the same four-CPU GitHub runner, with a 12 GiB memory limit.
The v0.4.2 memory reservation admits two standalone scorers. The batch
evaluator admits up to four simultaneous kernels. The kernel's `memory.peak`
includes subprocesses and charged file cache. [Benchmark run and raw measurements](https://github.com/zhengui666/AlphaZonai/actions/runs/46570853739)

| Ready | Feature passes, standalone / batch | Seconds, standalone / batch | Factors/s, standalone / batch | Peak cgroup GiB, standalone / batch |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 1 / 1 | 11.00 / 17.14 | 0.091 / 0.058 | 2.63 / 1.37 |
| 4 | 4 / 1 | 25.90 / 24.99 | 0.154 / 0.160 | 6.47 / 2.55 |
| 8 | 8 / 1 | 50.14 / 40.05 | 0.160 / 0.200 | 6.86 / 2.98 |
| 24 | 24 / 1 | 148.98 / 97.71 | 0.161 / 0.246 | 8.94 / 5.06 |

The batch reader made one label pass at every width. At 24 ready factors,
all 120 metric values matched v0.4.2 exactly. Throughput rose 52.5% and
peak memory fell 43.4%. With both evaluators limited to two workers, the
batch still finished all 24 in 130.85 seconds at a 5.06 GiB peak. For a
single factor, the batch took 6.14 seconds longer and saved 1.26 GiB.
The runner had swap enabled. Every trial recorded zero swap-in and swap-out
pages in the cgroup's `memory.stat` counters.

A separate full-size trial cancelled the range factor after its first
instrument output and submitted an unsupported expression alongside it.
The evaluator reported `CANDIDATE_INTERRUPTED` and `UNSUPPORTED_FACTOR`
for those two candidates. The other three returned their original standalone
metrics. The trial took 23.38 seconds and used one feature and label pass.

An independent four-CPU Cloud run with a shared 16 GiB cgroup measured
152.97 seconds standalone and 75.72 seconds batched at width 24. Limiting
both to two workers gave a batch time of 131.13 seconds. The table above
uses the dedicated cgroups for per-trial peak memory.

## Checking the current evaluator

The harness uses the current checkout for both paths. It exercises synthetic
factor scoring only. It reads no catalog, creates no research run, calls no
model and places no orders. Each invocation starts with a private empty cache.
Use a new directory for each fixture. A small correctness check fits in
4,096 rows and eight instruments.

```sh
python tests/bench-score-batch.py make-fixture /tmp/check-discovery --rows 4096 --instruments 8
python tests/bench-score-batch.py run /tmp/check-discovery --method standalone --ready 4 --workers 2 --expect-rows 4096
python tests/bench-score-batch.py run /tmp/check-discovery --method batch --ready 4 --workers 2 --expect-rows 4096
python tests/bench-score-batch.py run /tmp/check-discovery --method isolation --ready 4 --workers 2 --expect-rows 4096
```

Compare `scores`, `selectionScores` and `coverage` by factor ID. The first
two runs should agree on these values. Isolation deliberately interrupts
one candidate and rejects another. It should preserve the remaining scores.
Check `workers` and memory diagnostics alongside the requested worker limit.
The actual number admitted can fall under pressure. Small fixtures are
useful for correctness checks only.

For a separate scale study, this command generates the historical number of
rows and instruments with the current label format.

```sh
python tests/bench-score-batch.py make-fixture /tmp/scale-discovery --rows 13545593 --instruments 99
```

Use the same fixture for both methods. A prepared directory must contain
`features.parquet` and `labels.parquet` with `close`, `high`, `low` and
`volume` among the native fields and 20-minute close labels.

```sh
python tests/bench-score-batch.py run /tmp/scale-discovery --method standalone --ready 24 --workers 2 --expect-rows 13545593
python tests/bench-score-batch.py run /tmp/scale-discovery --method batch --ready 24 --workers 4 --expect-rows 13545593
python tests/bench-score-batch.py run /tmp/scale-discovery --method isolation --ready 4 --workers 4 --expect-rows 13545593
```

The JSON records the scoring results, process-family proportional resident
memory (PSS), cgroup memory, swap-page counters and their source. On a machine
with delegated Linux cgroup v2 controllers, run each invocation in a fresh
cgroup to obtain its own `memory.peak`. Each successful cold standalone
process opens its own projected feature table. The batch counters count the
original Parquet traversals at the reader.

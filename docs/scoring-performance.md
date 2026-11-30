# Factor scoring on the 90-day research window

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
The new run recorded an empty shortlist and skipped the confirmation read.
The wall-time comparison includes both this change and reuse of earlier work.

Timings use an isolated release container with the same pinned Python
dependencies, a read-only catalog and one OpenBLAS/OMP thread. End-to-end
scoring uses the production `quant/bridge.py score` entry point, starts
without aligned-output or eligibility caches, and includes process startup,
input, scoring and writes. The factor and statistics timers measure the
executor call and the final calculation on aligned outputs. Peak memory is
Linux cgroup v2 `memory.peak` for each container, including its subprocesses
and charged file cache.

# Ordered native L2 history

An isolated historical profile can set `"ordered_history": true` for native `OrderBookDelta` and `TradeTick` input on an L2 venue. Use one singular `instrument_id` per book selector with Nautilus 1.231 and `run.chunk_size` from 1 to 65536. This path is for observation only: do not enable execution, quote synthesis, separate engine-managed catalogs, or day-streamed queries.

Place `history-order.jsonl` at the catalog root (up to 256 MiB total; up to 4 MiB per receipt group). The receiver streams one receipt group at a time without retaining the whole index. Each line is `[ts_init_ns, events]` for a receipt timestamp with **more than one** native row, including a single snapshot whose rows have the same receipt time:

```json
[1740000000000000000,[[20,"book","A.VENUE"],[21,"trade","A.VENUE","trade-id"],[25,"book","B.VENUE","0fd7ada633311efc244d1524a02efedde76d7966ac2b9db89acecc1a2c850f5e"]]]
```

Lines increase by receipt time; each event list increases by the original recorder sequence. For a book batch, the recorded sequence is the native delta sequence. Add the ordered SHA-256 digest for every multirow book batch: hash the UTF-8 JSON array of native `OrderBookDelta.to_dict` values with sorted object keys, compact separators and the original row order. Create this index at the trusted recorder/normalization boundary, not by hashing replay output. Single-row book events take no digest. For a trade, supply the original sequence from the same recording clock and its native trade ID. Sequence provenance must be authoritative for the selected files; do not infer it from event type, filename order, or exchange timestamps. Leave single-row timestamps out of the index. Extra equal-receipt work is capped at 65536 native rows per timestamp. Missing, duplicate, mismatched or unused in-window provenance fails the replay. No native timestamps change.

# Derive QuoteTick data from observed Nautilus books

Use this data-preparation utility when AlphaZonai's cross-sectional scorer
needs native `QuoteTick` observations but the available Nautilus catalog
contains historical `OrderBookDelta` snapshots.

The importer must provide an observed-snapshot record. By default the
converter reads `observed-import.json` at the root of the input catalog.
Use `--import-record FILE` to supply the record separately. An example
record for one file follows.

```json
{
  "kind": "observed_l2",
  "snapshotSource": "venue archive, batch 2026-07-01",
  "observedFromNs": "1782864000000000000",
  "observedThroughNs": "1782950399999999999",
  "importedAtNs": "1782950400000000000",
  "files": {
    "data/order_book_deltas/INSTRUMENT/VENUE-FILE.parquet": "<SHA-256 of imported bytes>"
  }
}
```

Times are UTC nanoseconds. The observation bounds include both endpoints.
Supply the original archive reference, observation interval, import time and
the SHA-256 of each selected Parquet file, keyed by its relative catalog path.
The operator must trust the importer. These hashes detect changes to files
after import. Directory names carry no evidence of how the data was acquired.
Missing or inconsistent records yield `provenance: unknown` and exit code 2.
The output catalog stores the record digest in `quote-import.sha256` to
avoid reusing windows from another import.

```sh
python quant/observed_quotes.py \
  --observed-catalog /path/to/observed-nautilus-catalog \
  --output-catalog /path/to/derived-quote-catalog \
  --instrument 0G-USD-PERP.HYPERLIQUID \
  --instrument AIXBT-USD-PERP.HYPERLIQUID \
  --start 2026-07-01T00:00:00Z \
  --end-exclusive 2026-10-01T00:00:00Z
```

- Select a source with known observed provenance. Do not include synthetic
  order books, estimates, or top-of-book approximations derived from trades.
  Nautilus snapshot flags alone cannot distinguish synthetic from observed
  inputs.
- Only a complete snapshot (`F_SNAPSHOT` from `CLEAR` through `F_LAST`) can
  emit a quote. One-sided, crossed, partial, and non-snapshot inputs do not
  produce quotes. Bid, ask, quantities, event time, and receipt time come
  from that snapshot. Gaps remain gaps.
- The tool reads one instrument and time block at a time using the Nautilus
  catalog backend. With the same range and block size, it skips existing
  output blocks. A partially overlapping block is rejected rather than
  overwritten. Run one writer per output catalog.
- The only market data written is the derived `QuoteTick` layer. Stage it beside the
  selected native feature data before starting a new cross-sectional run.
  Do not alter a prepared run's catalog or snapshot. Inspect actual
  cross-sectional label coverage after applying the decision and quote
  freshness settings; date coverage alone does not establish enough
  contemporaneous instruments.

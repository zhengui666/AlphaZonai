# Historical data & targets
A target is a named local NautilusTrader replay profile. You control the source catalogs, instrument identity, session calendar, provenance, fees and order arrival assumptions. A target summary only describes configuration; actual coverage must be measured from the replay.

## Pick the appropriate input mode

| Data streams | Research mode | What they establish |
|---|---|---|
| Original `QuoteTick`, explicit instrument selectors | Quote ranks; compatible native cash replay | Recorded bid, ask and size at a timestamp; not an entire order queue |
| `QuoteTick` with external `Bar` selectors | Quote ranks/compatible cash replay | Bars provide observations when bar execution is disabled; quotes drive matching |
| `TradeTick` only | Trade observation | Prices of reported trades, not a contemporaneous executable spread |
| Explicit `OrderBookDelta` and `TradeTick` with ordered provenance | Ordered L2 observation | Native event order as recorded; no cash execution in this mode |
| Minute-derived observations on native L1 | Samples for signal, raw venue quotes for matching | One per minute causal view; not a synthetic executable venue tape |

An empty/missing quote, crossed market or insufficient depth is not equivalent to an executable price. Do not use trades or midpoint bars as if they were actual bid-ask executions. Store native instrument objects, contract sizes, precision, units and identifiers alongside observations. Raw vendor timestamps require known event/availability semantics.

## Example receiver profile

Save an absolute profile path such as `/catalog/profiles/example.json`. The following is a **schema example**, not a ready-made market data set. `AAA.XSIM` and `BBB.XSIM`, dates, and prices must be replaced by actual native instruments and the dated catalog you own. The times below describe a UTC release and a four-minute demonstration session. A real historical target should use the actual trading calendar, open/close and settlement.

```json
{
  "allow": ["backtest"],
  "catalog": "/catalog/example",
  "stream_by_day": true,
  "session_schedule": [{
    "date": "2024-01-02",
    "settlement_date": "2024-01-04",
    "at_ns": "1704205799000000000",
    "open_ns": "1704205800000000000",
    "close_ns": "1704206040000000000"
  }],
  "run": {
    "chunk_size": 10000,
    "venues": [{
      "name": "XSIM", "account_type": "CASH", "oms_type": "NETTING",
      "starting_balances": ["6000 USD"],
      "liquidity_consumption": true,
      "fee_model": {
        "fee_model_path": "nautilus_ext.fees:PerShareBaseFeeModel",
        "config": {"rate":"0", "minimum":"0", "cap_fraction":"1"}
      },
      "latency_model": {
        "latency_model_path": "nautilus_trader.execution:StaticLatencyModel",
        "config": {"base_latency_nanos": 10000000}
      }
    }],
    "data": [{
      "data_cls": "nautilus_trader.model:QuoteTick",
      "instrument_ids": ["AAA.XSIM", "BBB.XSIM"],
      "start_time": 1704205800000000000,
      "end_time": 1704206040000000000
    }]
  }
}
```

The zero-base example fee is illustrative, not a complete real-world commission and regulatory schedule. Use the dated broker's actual terms. A one-session profile is useful for a standalone replay, but three development rounds require at least three scheduled sessions, and a portfolio also needs nonempty validation/holdout.

Register the profile in the [Nautilus settings](/configuration/), then `alphazonai strategies targets --target example-l1`. Make sure the returned `dates`, `inputs`, `nameCount`, revision, fee and latency match expectations. The selector bounds and identifiers need to span the intended decision clocks; a calendar by itself cannot supply missing quotes.

## Time, calendar and point-in-time inputs

`session_schedule` rows contain `date`, `settlement_date`, `at_ns`, `open_ns`, `close_ns`. The nanosecond schedule clocks are strings to avoid loss of precision through JavaScript numbers. The research interval is UTC and end-exclusive; the local market session date can differ from the UTC release date. The receiver sends dated membership on `alphazonai.session`. It derives names from explicit compatible selectors; keep roster inputs tied to actual eligibility at that session.

Optional causal features:

```json
"signal_inputs": {
  "available_ns": "1704205798000000000",
  "payload": {"source": "documented prior release", "values": {}}
}
```

The availability timestamp cannot exceed the session release. Establish the actual publication time and payload units independently. A benchmark may specify `instrument_id` and fractional `threshold`. After the account replay, Nautilus `RateOfChange` measures each day's benchmark return outside the signal inputs. Do not send realized regimes or outcomes to the factor.

Replay selectors read 1.x and 2.x files. For earlier bars, set `run.engine.catalogs` to `[{}]` on a 2.x catalog. The receiver mounts the target's catalog read-only. End `request_bars` strictly before the replay starts and check coverage in `on_historical_bars`. Native history requests cannot read 1.x catalogs directly.

## Large input and ordered history

Use `stream_by_day: true` with a positive `run.chunk_size` to load UTC days separately while preserving one engine and account for the complete replay. Equal receipt-time events are processed before same-time decision timers, including across chunk boundaries. For native L1 liquidity consumption, optional `opening_snapshot: true` seeds the first current quote per instrument/session rather than refreshing liquidity at every update.

For an ordered L2 observation profile, use `ordered_history: true`, one singular `instrument_id` per book selector, `chunk_size` from 1 to 65536, and a trusted `history-order.jsonl` at catalog root. It records each multirow receipt timestamp and original recorder sequence. Multirow book batches require a canonical digest of ordered native delta dictionaries; trades carry their original trade ID. The receiver fails missing or mismatched provenance and requires every UTC day in the window. Do not infer order from filenames or event type. [Exact ordered history format](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/ordered-history.md).

To sample per-minute signals on original L1, use `"sampled_quotes":{"execution_max_age_ns":1000000000}`. The factor must inherit `SampledQuoteFactor`. Samples require a unique latest receipt strictly before each boundary; missing/conflicting samples are omitted. Matching still uses actual venue ticks, with independent age constraints including modeled arrival. Do not substitute minute snapshots for the original venue tape.

## SIP archive conversion utilities

The release ships native ingestion utilities for already acquired historical files. It does not include the vendor data or entitle its use.

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2025-01 --end-month 2025-03 \
  --manifest monthly-admitted --workers 4
```

This expects `universe-inputs/alpaca-calendar.json`, dated manifest jobs and the existing `sip-YYYY/YYYY-MM/SYMBOL/trades` blocks with receipts. Month bounds are inclusive. Review `sip-trade-bars/YYYY-MM.json` for omitted, empty and covered dates. Trades become observed minute LAST bars without gap filling. `--trade-updates reported` is the default; `original` omits replacement trades marked corrected; `revised` excludes canceled/incorrect originals and uses hindsight. Do not use revised data as decision-time history. `--audit-trade-updates` produces metadata only.

For corresponding quote folders, use `--quote-snapshots` for last update strictly before an observed minute boundary or `--quote-ticks` for full-resolution native QuoteTicks, each in a **separate** new catalog. Snapshots preserve event time but use minute-boundary availability; they cannot prove intervening depth. Full quotes keep missing sides at zero size and crossed quotes rather than concealing observed transitions. The importer uses raw lots through October 2025 and shares from November 3, 2025 for the supported Alpaca SIP archive; consult dated reference data instead of assuming a lot is 100 shares. `quant/equity_quotes.py --lot-sizes` applies a reviewed date/ID conversion; `--one-share-per-lot` is a sensitivity only.

Other utilities:

- `quant/sip_daily_bars.py`: reads annual raw SIP blocks with source receipts (end date exclusive in NY). Daily LAST release is following New York midnight, not available at the prior session's close.
- `quant/sip_identity.py`: separates reused tickers on documented replacement dates; new IDs must be used in dated selectors. It does not infer corporate history or adjust prices.
- `quant/sip_capitalization.py`: point-in-time capitalization screens using documented shares, availability and preceding close. Rows with unresolved or incompatible share basis remain unresolved.

Run `python quant/<script>.py --help` for exact flags. Read output receipts before registering a new target. Reuse a manifest only if inputs are unchanged; write revised/alternative data to a distinct catalog. See [release skill for detailed importer contracts](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/SKILL.md).

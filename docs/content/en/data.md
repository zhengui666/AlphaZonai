# Historical data and target profiles

A target references a local receiver profile. The operator supplies native instruments, recorded events, dated session schedules, quote units, settlement, fee and latency assumptions.

## Input modes

| Selector | Available analysis |
|---|---|
| `QuoteTick` | Quote-side ranking; compatible native accounts |
| Quotes and external `Bar` | Bars as observations with bar matching disabled |
| `TradeTick` alone | Trade-price observation |
| `OrderBookDelta` + trades, ordered provenance | Ordered L2 observation |
| `sampled_quotes` on raw L1 | Causal minute signals; original venue quotes for matching |

Each instrument requires native precision, currency, units and identifier. Use point-in-time metadata and the calendar applicable on that date. Report missing, crossed, stale or insufficient quotes explicitly.

## Profile example

Save at `/catalog/profiles/equity.json` and register it in Settings. Replace the illustrative instrument IDs, dates and venue with your own catalog. This one-session example uses a technical zero base fee; supply your actual dated fee schedule.

```json
{
  "allow":["backtest"],
  "catalog":"/catalog/equity",
  "stream_by_day":true,
  "session_schedule":[{
    "date":"2024-01-02",
    "settlement_date":"2024-01-04",
    "at_ns":"1704205799000000000",
    "open_ns":"1704205800000000000",
    "close_ns":"1704206040000000000"
  }],
  "run":{
    "chunk_size":10000,
    "venues":[{
      "name":"XSIM","account_type":"CASH","oms_type":"NETTING",
      "starting_balances":["6000 USD"],
      "liquidity_consumption":true,
      "fee_model":{
        "fee_model_path":"nautilus_ext.fees:PerShareBaseFeeModel",
        "config":{"rate":"0","minimum":"0","cap_fraction":"1"}
      },
      "latency_model":{
        "latency_model_path":"nautilus_trader.execution:StaticLatencyModel",
        "config":{"base_latency_nanos":10000000}
      }
    }],
    "data":[{
      "data_cls":"nautilus_trader.model:QuoteTick",
      "instrument_ids":["AAA.XSIM","BBB.XSIM"],
      "start_time":1704205800000000000,
      "end_time":1704206040000000000
    }]
  }
}
```

```sh
alphazonai strategies targets --target equity-l1 --format text
```

Check the returned dates, selectors, name count, revision, engine version and account capabilities. Allow a scheduled session per development round, plus validation and holdout for portfolio research.

## Point-in-time information

Schedule timestamps use integer nanosecond strings. `at_ns` releases dated membership through `alphazonai.session`; the session date may differ from the UTC date. An optional `signal_inputs` object contains `available_ns` and `payload`. The availability must precede or equal the release. A separate benchmark can contain `instrument_id` and fractional `threshold`; its realized daily returns are computed after replay.

For history warmup, use native 2.x history catalogs via `run.engine.catalogs:[{}]`. End `request_bars` before replay starts and verify the callback's coverage. Older 1.x files are supported by replay selectors.

## Streaming and ordered events

Day streaming with positive `chunk_size` preserves one engine and account across UTC days. Requested calendars and overlapping historical ranges are reused; selectors read overlapping input once. Equal receipt timestamps are processed together before same-time decisions. For opening liquidity use `opening_snapshot:true` only on compatible L1 profiles.

Ordered L2 requires `ordered_history:true`, one singular `instrument_id` per book selector, `chunk_size` 1–65536 and trusted `history-order.jsonl` at the catalog root. Receipt groups retain original recorder order, canonical book digests and trade IDs. This mode is observation-only; turn off day streaming, engine catalogs and execution. [Exact format](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/ordered-history.md).

Sampled quotes use `"sampled_quotes":{"execution_max_age_ns":1000000000}` and `SampledQuoteFactor`. Select the unique latest receipt strictly before each minute boundary; conflicts and missing samples are omitted. Order arrival uses the raw venue stream.

## SIP conversion

The repository supplies these utilities for existing archives:

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2025-01 --end-month 2025-03 --manifest monthly-admitted --workers 4
```

Month bounds are inclusive; input includes `universe-inputs/alpaca-calendar.json`, dated manifest jobs, existing `sip-YYYY/YYYY-MM/SYMBOL/trades` blocks and receipts. Read monthly output audit files for omitted and empty dates. The default `--trade-updates reported` preserves reported minute bars; `original` omits replacement trades; `revised` is hindsight and belongs in separate research. `--audit-trade-updates` audits metadata.

Use separate output catalogs for `--quote-snapshots` and `--quote-ticks`. The former selects the last receipt strictly before an observed minute boundary; the latter retains full quote transitions. For the supported SIP archive consult dated lot/share conversions, including the 2025-11-03 change. `equity_quotes.py --lot-sizes` accepts reviewed units by date and ID.

Other importers: `sip_daily_bars.py` (annual blocks, next NY midnight availability), `sip_identity.py` (dated ticker reuse), `sip_capitalization.py` (dated shares and previous close). Consult `--help` and the [source skill](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/SKILL.md) for full receipts and options. Register only audited, immutable catalogs.

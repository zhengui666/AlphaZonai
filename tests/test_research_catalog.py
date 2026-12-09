import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyarrow.parquet as pq
from nautilus_trader.core.data import Data
from nautilus_trader.model.custom import customdataclass
from nautilus_trader.model.data import Bar, BarType, OrderBookDelta, QuoteTick, TradeTick
from nautilus_trader.model.enums import AggressorSide
from nautilus_trader.model.events import AccountState
from nautilus_trader.model.identifiers import InstrumentId, TradeId
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.persistence.catalog.parquet import DataBackendSession
from nautilus_trader.test_kit.stubs.data import TestDataStubs
from nautilus_trader.test_kit.stubs.events import TestEventStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from bridge import catalog_interval, feature_frame, prepare, return_labels, sandbox_available, score, score_frame, window_description
from shadow import ShadowError, build_panel, capture, decision_ledger, evaluate_shadow, load_observations, observed_book


MINUTE = 60_000_000_000
START = pd.Timestamp("2026-01-01T12:30:00Z")
ASSET = "BTC.SIM"
MID = f"{ASSET}-5-MINUTE-MID-INTERNAL"
LAST = f"{ASSET}-5-MINUTE-LAST-EXTERNAL"
SHADOW_MEMBER = {"evaluationMode": "time_series", "strategyId": "reference", "evidenceId": "result"}


@customdataclass
class ResearchObservation(Data):
    instrument_id: InstrumentId
    reference: float
    venue_note: str


@customdataclass
class ResearchHeadline(Data):
    headline: str


@customdataclass
class AuctionReading(Data):
    series_id: str
    amount: float


def bar(series, minute, value):
    ts = START.value + minute * MINUTE
    price = Price.from_str(str(value))
    return Bar(BarType.from_str(series), price, price, price, price, Quantity.from_int(2), ts - 1, ts)


def tick(instrument, minute, value, trade_id):
    ts = START.value + minute * MINUTE
    return TradeTick(InstrumentId.from_str(instrument), Price.from_str(str(value)), Quantity.from_int(2),
                     AggressorSide.BUYER, TradeId(trade_id), ts - 1, ts)


def quote(instrument, second, bid, ask, event_second=None):
    size = Quantity.from_int(3)
    event = second if event_second is None else event_second
    return QuoteTick(InstrumentId.from_str(instrument), Price.from_str(bid), Price.from_str(ask), size, size,
                     START.value + event * 1_000_000_000, START.value + second * 1_000_000_000)


def three_row_batches():
    backend_session = ParquetDataCatalog.backend_session

    def small_session(catalog, *args, **kwargs):
        return backend_session(catalog, *args, **kwargs, session=DataBackendSession(chunk_size=3))

    return patch.object(ParquetDataCatalog, "backend_session", small_session)


class ResearchCatalog(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.uri = (Path(temp.name) / "catalog").as_uri()
        self.catalog = ParquetDataCatalog.from_uri(self.uri)
        self.output = Path(temp.name) / "snapshot"

    def prepare(self, data, horizon, end_minute, **kwargs):
        end = START + pd.Timedelta(minutes=end_minute)
        return prepare(self.uri, START.isoformat(), end.isoformat(), horizon, data, self.output, **kwargs)

    def snapshot(self):
        features = pd.read_parquet(self.output / "features.parquet")
        labels = pd.read_parquet(self.output / "labels.parquet")
        pd.testing.assert_frame_equal(features[["ts", "instrument"]], labels[["ts", "instrument"]])
        return features.assign(target=labels.target)

    def test_planned_window_matches_inclusive_native_end_before_the_catalog_is_read(self):
        self.catalog.write_data([bar(MID, i, 100 + i) for i in range(5)])
        query = {"start": str(START.value + MINUTE), "end": str(START.value + 3 * MINUTE)}
        span = window_description(*catalog_interval(START, START + pd.Timedelta(minutes=5), query))
        self.assertEqual(span["queryWindow"], {"startNs": query["start"], "endExclusiveNs": str(int(query["end"]) + 1)})
        result = self.prepare(query, 1, 5, evaluation_mode="time_series")
        self.assertEqual({name: result[name] for name in span}, span)

    def test_shadow_captures_native_rows_once_and_keeps_actual_availability(self):
        sec = 1_000_000_000
        start = START.value + 60 * sec
        late = "ETH.SIM"
        self.catalog.write_data([bar(LAST, 0, 100)])
        self.catalog.write_data([quote(ASSET, 58, "99", "101"), quote(ASSET, 58, "100", "102")])
        config = {"catalog": self.uri, "data": {"data_cls": "Bar"}, "warmupStartNs": str(START.value),
                  "startNs": str(start), "endExclusiveNs": str(start + 120 * sec),
                  "decisionIntervalSeconds": 30, "maxQuoteAgeSeconds": 30, "members": [SHADOW_MEMBER]}

        def at(second):
            return {**config, "captureAtNs": str(START.value + second * sec),
                    "captureBeforeNs": str(START.value + (second + 10) * sec)}

        first = capture(self.output, at(59), now_ns=lambda: START.value + 59 * sec)
        self.catalog.write_data([bar(LAST.replace(ASSET, late), 0, 101)])
        self.catalog.write_data([quote(late, 68, "98", "100"), quote(late, 78, "98", "100", 80),
                                 quote(late, 87, "99", "101")])
        self.catalog.write_data([quote(ASSET, 89, "102", "104")])
        later = capture(self.output, at(89), now_ns=lambda: START.value + 89 * sec)
        self.assertEqual(capture(self.output, at(59), now_ns=lambda: START.value + 150 * sec), first)
        self.assertEqual((first["rows"], later["rows"]), (3, 5))
        native, ticks, exclusions, captures = load_observations(self.output)
        self.assertEqual(exclusions["invalidQuoteClock"], 1)
        self.assertEqual([t["bid"] for t in ticks[:2]], ["99", "100"])
        self.assertEqual(len({t["__shadow_ordinal"] for t in ticks}), 5)
        quotes, _ = observed_book(ticks, 30 * sec)
        panel = build_panel(native, quotes, config, exclusions)
        self.assertEqual(panel.loc[panel.ts == start, "instrument"].tolist(), [ASSET])
        self.assertEqual(panel.loc[panel.ts == start + 30 * sec, "instrument"].tolist(), [ASSET, late])
        self.assertEqual(panel.loc[panel.ts == start, "quote_bid"].tolist(), [100.])
        self.assertEqual(len(panel), 3)
        self.assertTrue(build_panel(native, quotes, {**config, "data": {"membershipField": "pointInTimeMember"}},
                                    exclusions).empty)
        self.assertEqual(exclusions["membershipFieldUnavailable"], 3)
        self.assertEqual(len(captures), 2)

    def test_shadow_uses_physical_ordinals_and_rejects_replaced_fragments(self):
        ns = START.value
        self.catalog.write_data([bar(LAST, i, 100 + i) for i in range(-1, 4)])
        self.catalog.write_data([quote(ASSET, i, "99", "101") for i in (-1, 58, 118)])
        data = {"data_cls": "Bar", "filter_expr": f'field("ts_event") > {ns}'}
        cfg = {"catalog": self.uri, "data": data, "warmupStartNs": str(ns),
               "startNs": str(ns + MINUTE), "endExclusiveNs": str(ns + 4 * MINUTE),
               "decisionIntervalSeconds": 60, "maxQuoteAgeSeconds": 60, "members": [SHADOW_MEMBER]}

        def at(minute):
            return {**cfg, "captureAtNs": str(ns + minute * MINUTE),
                    "captureBeforeNs": str(ns + (minute + 1) * MINUTE)}

        for minute in (1, 2):
            self.assertEqual(capture(self.output, at(minute), now_ns=lambda: ns + minute * MINUTE)["rows"], 2)
        features, quotes, _, _ = load_observations(self.output)
        self.assertEqual(features["__shadow_source_ordinal"].tolist(), [2, 3])
        self.assertEqual([row["__shadow_source_ordinal"] for row in quotes], [1, 2])
        root = Path(self.catalog.path)
        for row in [*features.to_dict("records"), *quotes]:
            physical = pq.read_table(root / row["__shadow_source"])
            self.assertEqual(physical["ts_init"][row["__shadow_source_ordinal"]].as_py(), row["ts_init"])
        self.assertEqual(features["__shadow_source_version"].nunique(), 1)
        sql = {**at(1), "data": {"where": f"ts_init > {ns}"}}
        with self.assertRaisesRegex(ShadowError, "filter_expr"):
            capture(self.output / "sql", sql, now_ns=lambda: ns + MINUTE)
        discovery = self.output / "discovery"
        prepare(self.uri, ns, ns + 3 * MINUTE, 1, data, discovery, evaluation_mode="time_series", shadow=True)
        self.assertEqual(pd.read_parquet(discovery / "features.parquet").close.tolist(), [101., 102.])

        path = root / features["__shadow_source"].iloc[0]
        original = pq.read_table(path)
        replacement = path.with_suffix(".tmp")
        pq.write_table(original.take([0, *range(original.num_rows)]), replacement)
        replacement.replace(path)
        self.assertEqual(pq.read_table(path)["ts_init"][2].as_py(), ns)
        with self.assertRaisesRegex(ShadowError, "fragment changed"):
            capture(self.output, at(3), now_ns=lambda: ns + 3 * MINUTE)
        with self.assertRaisesRegex(ShadowError, "fragment changed"):
            evaluate_shadow(self.output, cfg)
        self.assertFalse((self.output / "decisions.jsonl").exists())

    def test_shadow_preserves_bar_streams_on_the_shared_grid(self):
        sec = 1_000_000_000
        start = START.value + 60 * sec
        self.catalog.write_data([bar(MID, 0, 100), bar(LAST, 0, 200), bar(MID, 1, 110)])
        self.catalog.write_data([quote(ASSET, 59, "99", "101")])
        cfg = {"catalog": self.uri, "warmupStartNs": str(START.value), "startNs": str(start),
               "endExclusiveNs": str(start + 30 * sec), "captureAtNs": str(start),
               "captureBeforeNs": str(start + 30 * sec), "decisionIntervalSeconds": 30,
               "maxQuoteAgeSeconds": 30, "members": [SHADOW_MEMBER, {**SHADOW_MEMBER, "strategyId": "challenger"}]}
        capture(self.output, cfg, now_ns=lambda: start)
        native, ticks, counts, _ = load_observations(self.output)
        quotes, books = observed_book(ticks, 30 * sec)
        panel = build_panel(native, quotes, cfg, counts)
        self.assertEqual(dict(zip(panel.bar_type, native.iloc[panel.source_row].close)), {MID: 110., LAST: 200.})
        ledger = list(decision_ledger(native, panel, books, [["flat"] * 2] * 2,
                                      cfg["members"], 30 * sec, int(cfg["endExclusiveNs"])))
        self.assertEqual({row["barType"] for row in ledger}, {MID, LAST})
        self.assertEqual(len({row["decisionId"] for row in ledger}), 2)
        self.assertEqual({row["decisionNs"] for row in ledger}, {str(start)})
        self.assertEqual(len({row["asOfQuote"]["row"] for row in ledger}), 1)
        self.assertEqual(len({row["source"]["sourceId"] for row in ledger}), 2)
        cross = {**SHADOW_MEMBER, "evaluationMode": "cross_sectional"}
        with self.assertRaisesRegex(ShadowError, "single bar stream"):
            build_panel(native, quotes, {**cfg, "members": [cross]}, counts)
        with self.assertRaisesRegex(ShadowError, "matching evaluation mode"):
            build_panel(native, quotes, {**cfg, "members": [SHADOW_MEMBER, cross]}, counts)

    def test_shadow_excluded_source_windows_and_empty_catalog_are_reported(self):
        start = START.value + MINUTE
        cfg = {"catalog": self.uri, "data": {"data_cls": "Bar", "end": str(start - 1)},
               "warmupStartNs": str(START.value), "startNs": str(start),
               "endExclusiveNs": str(start + MINUTE), "maxQuoteAgeSeconds": 30,
               "decisionIntervalSeconds": 30, "members": [SHADOW_MEMBER], "captureAtNs": str(start),
               "captureBeforeNs": str(start + MINUTE)}
        self.assertEqual(capture(self.output, cfg, now_ns=lambda: start)["rows"], 0)
        result = evaluate_shadow(self.output, cfg)
        self.assertEqual(result["status"], "no_eligible_data")
        self.assertEqual(result["exclusions"]["sourceTimeSelectorExcludesInterval"], 1)
        self.assertEqual((self.output / "decisions.jsonl").read_text(), "")

        self.catalog.write_data([bar(LAST, 0, 100)])
        files = self.catalog.get_file_list_from_data_cls(Bar)
        self.catalog.write_data([bar(LAST, 1, 101)])
        selected = {**cfg, "data": {"data_cls": "Bar", "files": files}}
        directory = self.output / "files"
        self.assertEqual(capture(directory, selected, now_ns=lambda: start)["rows"], 1)
        self.assertEqual(evaluate_shadow(directory, selected)["exclusions"]["sourceFilesHaveNoFutureRows"], 1)

    def split_bar_snapshots(self):
        start = pd.Timestamp("2026-01-31T23:51Z").value
        bars = []
        for asset_index, asset in enumerate(("ETH.SIM", ASSET)):
            stream = BarType.from_str(f"{asset}-1-MINUTE-LAST-EXTERNAL")
            for minute in range(-1, 49):
                ts = start + minute * MINUTE
                base = 100 * (1 + asset_index) + minute + (minute % 7) ** 2
                # Four distinguishable bars share a key, spanning a three-row batch.
                for change in ((0, 8, -2, 11) if minute in (6, 30) else (0,)):
                    price = base + change
                    ohlc = [Price.from_str(f"{price + delta}.125") for delta in (1, 3, -2, 0)]
                    bars.append(Bar(stream, *ohlc, Quantity.from_str(f"{minute + 2}.50"), ts - 1, ts))
        self.catalog.write_data(bars)

        for first_minute in (0, 24):
            lo, stop = start + first_minute * MINUTE, start + (first_minute + 24) * MINUTE
            eager, streamed = (self.output / str(first_minute) / name for name in ("eager", "streamed"))
            eager.mkdir(parents=True)
            records = self.catalog.query(Bar, start=lo, end=stop - 1)
            features = feature_frame(records, None)
            features.to_parquet(eager / "features.parquet", index=False)
            return_labels(features, 5, "close", True).to_parquet(eager / "labels.parquet", index=False)

            window = {"startNs": str(lo), "endExclusiveNs": str(stop)}
            with three_row_batches(), patch.object(
                ParquetDataCatalog, "query", side_effect=AssertionError("Bar query materialized all records")
            ):
                coverage = prepare(self.uri, start, start + 48 * MINUTE, 5, {}, streamed,
                                   evaluation_mode="time_series", benchmark_window=window)
            self.assertEqual(coverage["queryWindow"], window)
            yield lo, stop, eager, streamed

    def test_native_batches_match_eager_features_order_and_forward_labels_on_each_split(self):
        for lo, stop, eager, streamed in self.split_bar_snapshots():
            with self.subTest(start=lo):
                for name in ("features.parquet", "labels.parquet"):
                    pd.testing.assert_frame_equal(pd.read_parquet(streamed / name), pd.read_parquet(eager / name),
                                                  check_exact=True)
                features = pd.read_parquet(streamed / "features.parquet")
                labels = pd.read_parquet(streamed / "labels.parquet")
                self.assertEqual((len(features), features.ts.min(), features.ts.max()), (54, lo, stop - MINUTE))
                self.assertEqual(features.ts_event.min(), lo - 1)
                keys = ["ts", "instrument", "bar_type"]
                pd.testing.assert_frame_equal(features[keys], labels[keys], check_exact=True)
                # The first horizon ending at the tied timestamp uses its last close.
                for _, group in features.groupby("instrument"):
                    tied = group[group.ts == lo + 6 * MINUTE]
                    self.assertEqual(tied.close.nunique(), 4)
                    origin = group[group.ts == lo + MINUTE].iloc[0]
                    self.assertEqual(labels.target[origin.name], tied.close.iloc[-1] / origin.close - 1)
                self.assertEqual(labels.target.count(), 44)
                self.assertTrue(labels.loc[labels.ts >= stop - 5 * MINUTE, "target"].isna().all())

    @unittest.skipUnless(sandbox_available(), "the local Bubblewrap factor worker is unavailable")
    def test_native_batches_keep_rolling_factor_outputs_scores_and_coverage_on_each_split(self):
        source = ("def factor(df):\n"
                  "    return df.close.groupby(level='instrument').transform(lambda s: s.rolling(5).mean())")
        inputs = {"fields": ["close"], "minHistory": 5}
        for lo, _, eager, streamed in self.split_bar_snapshots():
            with self.subTest(start=lo):
                expected, eager_rows = score_frame(eager, source, 0.3, "time_series", inputs)
                actual, streamed_rows = score_frame(streamed, source, 0.3, "time_series", inputs)
                self.assertIn("scores", expected, expected)
                self.assertEqual(actual, expected)
                self.assertEqual(actual["coverage"]["scoredRows"], 36)
                pd.testing.assert_frame_equal(streamed_rows, eager_rows, check_exact=True)

    def test_unsigned_native_sequences_keep_their_precision_across_batches(self):
        sequences = [1, 2, 3, 2**63 + 1]
        self.catalog.write_data([TestDataStubs.order_book_delta(sequence=sequence, ts_event=ts, ts_init=ts)
                                 for ts, sequence in enumerate(sequences, START.value)])
        expected = feature_frame(self.catalog.query(OrderBookDelta), None).sequence
        with three_row_batches():
            self.prepare({"data_cls": "OrderBookDelta"}, 1, 1, evaluation_mode="time_series")
        sequence = pd.read_parquet(self.output / "features.parquet", columns=["sequence"]).sequence
        self.assertEqual(sequence.tolist(), sequences)
        pd.testing.assert_series_equal(sequence, expected, check_exact=True)

    def test_query_passes_identifiers_and_predicate_to_nautilus_and_excludes_end(self):
        bars = [bar(series, minute, value) for series in (MID, LAST)
                for minute, value in [(0, 100), (5, 105), (10, 110)]]
        self.catalog.write_data(bars)
        selectors = {"identifiers": [MID], "where": f"ts_init > {START.value}"}
        native = self.catalog.query(Bar, start=START.value, end=START.value + 10 * MINUTE - 1, **selectors)
        self.assertEqual(len(native), 1)
        coverage = self.prepare({"data_cls": "nautilus_trader.model.data:Bar", **selectors}, 5, 10)
        result = self.snapshot()
        self.assertEqual(coverage["rows"], len(native))
        self.assertEqual(result.ts.tolist(), [native[0].ts_init])
        self.assertEqual(result.close.tolist(), [float(native[0].close)])
        self.assertTrue(result.target.isna().all())

    def test_explicit_bar_files_preserve_the_native_arrow_filter(self):
        self.catalog.write_data([bar(MID, i, 100 + i) for i in range(-1, 4)])
        files = self.catalog.get_file_list_from_data_cls(Bar)
        data = {"data_cls": "Bar", "files": files, "filter_expr": f'field("ts_event") >= {START.value}'}
        with patch.object(ParquetDataCatalog, "backend_session", side_effect=AssertionError("expected file query")):
            self.prepare(data, 1, 3, evaluation_mode="time_series")
        self.assertEqual(self.snapshot().close.tolist(), [101.0, 102.0])

    def test_default_read_keeps_overlapping_bar_types_and_labels_the_same_series(self):
        self.catalog.write_data([bar(MID, 0, 100), bar(MID, 5, 110), bar(LAST, 0, 200), bar(LAST, 5, 160)])
        coverage = self.prepare(None, 5, 10)
        result = self.snapshot()
        self.assertEqual((coverage["rows"], coverage["instruments"], coverage["observedTimestamps"]), (4, 1, 2))
        self.assertEqual(coverage["instrumentExamples"], [ASSET])
        self.assertIn("bar_type", coverage["columns"])
        first = result[result.ts == START.value].set_index("bar_type")
        self.assertAlmostEqual(first.loc[MID, "target"], 0.10)
        self.assertAlmostEqual(first.loc[LAST, "target"], -0.20)
        self.assertTrue(result[result.ts == START.value + 5 * MINUTE].target.isna().all())
        self.assertEqual(pd.read_parquet(self.output / "labels.parquet").bar_type.tolist(), result.bar_type.tolist())

    def test_legacy_bar_spec_resumes_its_original_selection_schema_and_labels(self):
        external = f"{ASSET}-1-MINUTE-LAST-EXTERNAL"
        internal = f"{ASSET}-1-MINUTE-LAST-INTERNAL"
        self.catalog.write_data([bar(external, minute, 100 + minute) for minute in (0, 1, 2, 4, 5)]
                                + [bar(internal, 3, 1000), bar(MID, 0, 2000)])
        coverage = self.prepare("1-MINUTE-LAST", 2, 6, decision_interval_seconds=None)
        result = self.snapshot()
        self.assertEqual(list(result), ["ts", "instrument", "open", "high", "low", "close", "volume", "target"])
        self.assertEqual(result.close.tolist(), [100, 101, 102, 104, 105])
        self.assertAlmostEqual(result.target.iloc[0], 0.02)
        self.assertTrue(result.target.iloc[1:].isna().all())
        self.assertNotIn("decisionLabelRows", coverage)
        self.assertFalse((self.output / "decisions.parquet").exists())

    def test_trade_tick_query_preserves_native_fields_and_simultaneous_trades(self):
        self.catalog.write_data([tick(ASSET, 0, 100, "a"), tick(ASSET, 0, 125, "b"),
                                 tick(ASSET, 1, 150, "c"), tick(ASSET, 2, 160, "d"),
                                 tick("ETH.SIM", 0, 300, "e")])
        self.catalog.write_data([quote(ASSET, 0, "99", "101"), quote(ASSET, 60, "109", "111"),
                                 quote("ETH.SIM", 0, "299", "301"), quote("ETH.SIM", 60, "329", "331")])
        data = {"data_cls": "nautilus_trader.model.data:TradeTick"}
        native = self.prepare(data, 1, 2, evaluation_mode="time_series")
        self.assertEqual((native["rows"], native["labelRows"]), (4, 2))
        self.assertEqual({p.name for p in self.output.iterdir()}, {"features.parquet", "labels.parquet"})
        coverage = self.prepare({**data, "identifiers": [ASSET]}, 1, 2)
        result = self.snapshot().set_index("trade_id")
        self.assertEqual(coverage["rows"], 3)
        self.assertEqual(set(result.index), {"a", "b", "c"})
        self.assertEqual(result.loc["a", "ts"], result.loc["b", "ts"])
        self.assertEqual(result.loc["a", "price"], 100)
        self.assertEqual(result.loc["c", "size"], 2)
        self.assertAlmostEqual(result.loc["a", "target"], 0.5)
        self.assertAlmostEqual(result.loc["b", "target"], 0.2)
        self.assertTrue(np.isnan(result.loc["c", "target"]))
        self.assertEqual((coverage["quoteRows"], coverage["decisionLabelRows"]), (0, 0))
        ranked = score(self.output, "def factor(df):\n    return df.price", 0.3, "cross_sectional")
        self.assertEqual(ranked["failure"], "INSUFFICIENT_CROSS_SECTIONS")
        self.assertEqual(ranked["coverage"]["quoteRows"], 0)

    def test_irregular_stream_uses_the_last_update_by_the_horizon_and_requires_followup(self):
        self.catalog.write_data([tick(ASSET, 0, 100, "first"), tick(ASSET, 4, 110, "before"),
                                 tick(ASSET, 6, 130, "after")])
        self.prepare({"data_cls": "nautilus_trader.model.data:TradeTick"}, 5, 10)
        result = self.snapshot().set_index("trade_id")
        self.assertAlmostEqual(result.loc["first", "target"], 0.1)
        self.assertTrue(result.loc[["before", "after"], "target"].isna().all())

    def test_full_interval_discovery_includes_later_trades_and_only_mature_labels(self):
        instruments = [ASSET, "ETH.SIM"]
        trades, quotes = [], []
        for minute in range(9):
            for asset in instruments:
                price = 100 + minute
                trades.append(tick(asset, minute, price, f"{asset}-{minute}"))
                quotes.append(quote(asset, minute * 60, str(price - 1), str(price + 1)))
        self.catalog.write_data(trades)
        self.catalog.write_data(quotes)

        coverage = self.prepare({"data_cls":"TradeTick"}, 2, 8)
        self.assertEqual(coverage["endExclusiveNs"], str(START.value + 8 * MINUTE))
        self.assertIn("nanoseconds (UTC)", coverage["fieldUnits"]["ts_event"])
        self.assertIn("receipt provenance is dataset-specific", coverage["fieldUnits"]["ts_init"])
        self.assertEqual(coverage["preflightFacts"]["supportedModes"], ["time_series"])
        self.assertTrue({"price", "size"} <= set(coverage["preflightFacts"]["completeFields"]))
        self.assertEqual((coverage["rows"], coverage["quoteRows"], coverage["decisionRows"]), (16, 16, 16))
        self.assertEqual((coverage["labelRows"], coverage["decisionLabelRows"]), (12, 12))
        self.assertNotIn("walkForward", coverage)
        self.assertEqual({p.name for p in self.output.iterdir()},
                         {"features.parquet", "labels.parquet", "decisions.parquet", "decision_labels.parquet"})
        decision_labels = pd.read_parquet(self.output / "decision_labels.parquet")
        for labeled in (self.snapshot(), decision_labels):
            series = labeled[labeled.instrument == ASSET]
            self.assertEqual(series.ts.tolist(), [START.value + m * MINUTE for m in range(8)])
            np.testing.assert_allclose(series.target.iloc[:6], [2 / (100 + m) for m in range(6)])
            self.assertTrue(series.target.iloc[6:].isna().all())

    def test_catalog_time_selector_keeps_holdout_after_requested_research_end(self):
        self.catalog.write_data([tick(ASSET, m, 100 + m, str(m)) for m in range(5)])
        coverage = self.prepare({"data_cls":"TradeTick", "end":str(START.value + 2 * MINUTE)}, 1, 8)
        self.assertEqual(self.snapshot().ts.tolist(), [START.value + m * MINUTE for m in range(3)])
        self.assertEqual(coverage["endExclusiveNs"], str(START.value + 8 * MINUTE))

    def test_native_field_aliases_preserve_index_and_decision_fields(self):
        class Reading(dict):
            ts_init = START.value
            to_dict = dict.copy

        first = Reading(ts=2, instrument="asset", quote_bid=3)
        second = Reading({**first, "native.ts":9, "native.instrument":"other", "native.quote_bid":8})
        def frame(record, source):
            return feature_frame([record], source).iloc[0]
        for record in (first, second):
            row = frame(record, "instrument")
            self.assertEqual((row.ts, row["native.ts"], row.instrument, row.quote_bid), (START.value, 2, "asset", 3))
        self.assertIsNone(frame(first, "native.instrument").instrument)
        row = frame(second, "native.instrument")
        self.assertEqual((row["native.native.ts"], row.instrument, row["native.native.quote_bid"]), (9, "other", 8))

    def test_quote_labels_use_the_observed_bid_and_ask(self):
        self.catalog.write_data([quote(ASSET, 0, "99", "101"), quote(ASSET, 60, "106", "114")])
        coverage = self.prepare({"data_cls": "nautilus_trader.model.data:QuoteTick"}, 1, 2)
        self.assertEqual((coverage["quoteRows"], coverage["decisionLabelRows"]), (2, 1))
        result = self.snapshot()
        self.assertEqual(result.bid_price.tolist(), [99, 106])
        self.assertEqual(result.ask_price.tolist(), [101, 114])
        self.assertAlmostEqual(result.target.iloc[0], 0.10)

    def test_cross_section_uses_selected_instruments_received_quotes_and_keeps_raw_events(self):
        self.catalog.write_data([
            ResearchObservation(instrument_id=InstrumentId.from_str(instrument), reference=value, venue_note="at_open",
                                ts_event=START.value, ts_init=START.value)
            for instrument, value in [(ASSET, 700.0), (ASSET, 900.0), ("ETH.SIM", 20.0)]
        ])
        self.catalog.write_data([
            quote(ASSET, -4, "99", "101"), quote("ETH.SIM", -3, "299", "301", event_second=-20),
            quote("OTHER.SIM", 0, "10", "12"), quote(ASSET, 1, "499", "501", event_second=-1),
            quote(ASSET, 59, "109", "111"), quote("ETH.SIM", 59, "329", "331"), quote(ASSET, 61, "199", "201"),
        ])
        coverage = self.prepare({"data_cls":ResearchObservation.fully_qualified_name()}, 1, 2,
                                max_quote_age_seconds=10)
        self.assertEqual((coverage["rows"], coverage["quoteRows"], coverage["labelRows"]), (3, 6, 0))
        self.assertGreater(coverage["decisionLabelRows"], 0)
        raw = self.snapshot()
        self.assertCountEqual(raw.reference, [700, 900, 20])
        decisions = pd.read_parquet(self.output / "decisions.parquet")
        first = decisions[decisions.ts == START.value]
        self.assertEqual(first.instrument.tolist(), [ASSET])
        row = first.iloc[0]
        self.assertEqual((row.quote_bid, row.quote_ask, row.quote_mid, row.quote_ts),
                         (99, 101, 100, START.value - 4_000_000_000))
        self.assertEqual(row.source_row, raw.index[raw.instrument == ASSET][-1])
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertAlmostEqual(labels.loc[labels.ts == START.value, "target"].item(), 0.10)

    def test_catalog_registered_custom_data_can_supply_its_own_target_field(self):
        observations = [
            ResearchObservation(instrument_id=InstrumentId.from_str(ASSET), reference=reference,
                                venue_note="published", ts_event=ts - 1, ts_init=ts)
            for ts, reference in [(START.value, -80.0), (START.value + MINUTE, -84.0),
                                  (START.value + 2 * MINUTE, 0.0), (START.value + 3 * MINUTE, 1.0)]
        ]
        observations.append(ResearchObservation(instrument_id=InstrumentId.from_str(ASSET), reference=500.0,
                                                venue_note="draft", ts_event=START.value + 3 * MINUTE,
                                                ts_init=START.value + 3 * MINUTE))
        self.catalog.write_data(observations)
        data = {"data_cls": ResearchObservation.fully_qualified_name(), "identifiers": [ASSET],
                "files": self.catalog.get_file_list_from_data_cls(ResearchObservation),
                "filter_expr": 'field("venue_note") == "published"'}
        coverage = self.prepare(data, 1, 4, target_field="reference")
        result = self.snapshot()
        self.assertEqual(coverage["rows"], 4)
        self.assertEqual(result.venue_note.tolist(), ["published"] * 4)
        self.assertEqual(result.reference.tolist(), [-80.0, -84.0, 0.0, 1.0])
        self.assertAlmostEqual(result.target.iloc[0], 0.05)
        self.assertAlmostEqual(result.target.iloc[1], -1.0)
        self.assertTrue(result.target.iloc[2:].isna().all())

    def test_custom_series_field_groups_returns_without_rewriting_catalog_data(self):
        readings = []
        for minute, amounts in enumerate([(40.0, 10.0), (44.0, 8.0), (55.0, 12.0)]):
            ts = START.value + minute * MINUTE
            for series, amount in zip(("A", "B"), amounts, strict=True):
                readings.append(AuctionReading(ts_event=ts, ts_init=ts, series_id=series, amount=amount))
        self.catalog.write_data(readings)
        coverage = self.prepare({"data_cls": AuctionReading.fully_qualified_name()}, 1, 3,
                                target_field="amount", instrument_field="series_id")
        result = self.snapshot()
        self.assertEqual((coverage["rows"], coverage["instruments"], coverage["labelRows"]), (6, 2, 4))
        self.assertEqual(result.instrument.tolist(), result.series_id.tolist())
        for series, expected in [("A", [0.10, 0.25]), ("B", [-0.20, 0.50])]:
            targets = result[result.series_id == series].target
            np.testing.assert_allclose(targets.iloc[:2], expected)
            self.assertTrue(np.isnan(targets.iloc[2]))

    def test_unpriced_noninstrument_events_remain_available_to_factors(self):
        self.catalog.write_data([ResearchHeadline(ts_event=START.value, ts_init=START.value, headline="reported")])
        coverage = self.prepare({"data_cls": ResearchHeadline.fully_qualified_name()}, 5, 10)
        result = self.snapshot()
        self.assertEqual(result.headline.tolist(), ["reported"])
        self.assertTrue(result.instrument.isna().all())
        self.assertTrue(result.target.isna().all())
        self.assertEqual(coverage["labelRows"], 0)

    def test_empty_native_result_has_zero_coverage(self):
        self.catalog.write_data([bar(MID, 0, 100)])
        coverage = self.prepare({"data_cls": "nautilus_trader.model.data:Bar", "identifiers": [LAST]}, 5, 10)
        self.assertEqual((coverage["rows"], coverage["instruments"], coverage["observedTimestamps"]), (0, 0, 0))
        self.assertIsNone(coverage["from"])
        self.assertIsNone(coverage["through"])
        self.assertTrue(self.snapshot().empty)

    def test_invalid_native_predicate_reaches_the_caller(self):
        self.catalog.write_data([bar(MID, 0, 100)])
        selector = {"where": "unknown_catalog_field = 1"}
        with self.assertRaisesRegex(RuntimeError, "unknown_catalog_field") as native:
            self.catalog.query(Bar, **selector)
        with self.assertRaises(type(native.exception)) as observed:
            self.prepare({"data_cls": "nautilus_trader.model.data:Bar", **selector}, 5, 10)
        self.assertEqual(str(observed.exception), str(native.exception))

    def test_factor_reader_preserves_empty_and_mixed_native_account_metadata(self):
        states = []
        for offset, info in enumerate([{}, {"tag": ["ok", 7]}]):
            event = AccountState.to_dict(TestEventStubs.cash_account_state())
            ts = START.value + offset * MINUTE
            states.append(AccountState.from_dict({**event, "info": info, "ts_event": ts, "ts_init": ts}))
        self.catalog.write_data(states)
        coverage = self.prepare({"data_cls": "nautilus_trader.model.events.account:AccountState"}, 1, 2)
        self.assertEqual(coverage["rows"], 2)
        from factor import read_columns
        decoded = read_columns(self.output / "features.parquet", {"info"})
        self.assertEqual(decoded["info"].tolist(), [{}, {"tag": ["ok", 7]}])

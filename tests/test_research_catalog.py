import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import numpy as np
import pandas as pd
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
from bridge import catalog_interval, decision_quotes, feature_frame, research_features, prepare, return_labels, sandbox_available, score, score_frame, window_description


MINUTE = 60_000_000_000
START = pd.Timestamp("2026-01-01T12:30:00Z")
ASSET = "BTC.SIM"
MID = f"{ASSET}-5-MINUTE-MID-INTERNAL"
LAST = f"{ASSET}-5-MINUTE-LAST-EXTERNAL"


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

    def test_future_bar_return_excludes_the_gap_without_exposing_future_prices(self):
        ts = START.value + 5 * MINUTE
        prices = [Price.from_str(p) for p in ("120", "121", "110", "114")]
        self.catalog.write_data([bar(LAST, 0, 100),
                                 Bar(BarType.from_str(LAST), *prices, Quantity.from_int(5), ts, ts),
                                 bar(LAST, 15, 80)])
        target = "bar.open_to_close"
        stats = self.prepare({"data_cls": "Bar"}, 5, 16, evaluation_mode="time_series",
                             target_field=target, max_label_age_seconds=0)
        self.assertEqual(stats["targetField"], target)
        self.assertEqual(stats["labelRows"], 1)
        data = self.snapshot()
        self.assertNotIn(target, data)
        self.assertNotIn("gapTarget", data)
        self.assertNotIn("closeToCloseTarget", data)
        labels = pd.read_parquet(self.output / "labels.parquet")
        self.assertAlmostEqual(labels.gapTarget.iloc[0], .20)
        self.assertAlmostEqual(labels.closeToCloseTarget.iloc[0], .14)
        self.assertTrue(labels[["gapTarget", "closeToCloseTarget"]].iloc[1:].isna().all().all())
        self.assertEqual(data.open.iloc[0], 100)
        self.assertAlmostEqual(data.target.iloc[0], -.05)
        self.assertTrue(data.target.iloc[1:].isna().all())
        self.assertAlmostEqual(return_labels(data, 5, "close", True).target.iloc[0], .14)
        with self.assertRaisesRegex(ValueError, "requires Nautilus Bar"):
            return_labels(data, 5, target, False)

    def test_release_clock_keeps_weekends_without_skipping_missing_bars(self):
        day = 1440
        monday = 3 * day + 60
        times = [0, monday, monday + day, monday + 2 * day, monday + 3 * day]
        clock = [str(START.value + n * MINUTE) for n in times]
        self.catalog.write_data([bar(LAST, n, v) for n, v in
                                 [(0, 100), (day, 123), (monday, 102), (monday + 2 * day, 103)]])
        self.catalog.write_data([bar(MID, monday + day, 140)])
        options = dict(evaluation_mode="time_series", target_field="bar.open_to_close",
                       max_label_age_seconds=0, label_clock_ns=clock)
        result = self.prepare({}, 4 * day, times[-1], **options)
        stats = result["labelStats"]["time_series"]
        self.assertEqual((stats["clock"], stats["validRows"], stats["maxGapSeconds"]), ("next_release", 1, 0.))
        labels = pd.read_parquet(self.output / "labels.parquet")
        self.assertEqual(labels.attrs["labelClock"], "next_release")
        self.assertEqual(labels.targetTs.iloc[0], int(clock[1]))
        self.assertAlmostEqual(labels.gapTarget.iloc[0], .02)
        self.assertAlmostEqual(labels.target.iloc[0], 0)
        self.assertTrue((labels.targetTs.iloc[1:] == pd.NaT.value).all())
        self.assertTrue(labels.target.iloc[1:].isna().all())
        self.assertNotIn("labelClock", self.snapshot())
        self.assertEqual(self.prepare({}, 3 * day, times[-1], **options)["labelRows"], 0)
        bounded = self.prepare({}, 4 * day, monday, **options)
        self.assertEqual(bounded["labelRows"], 0)
        start = {"startNs": clock[1], "endExclusiveNs": clock[-1]}
        warm = self.prepare({}, 4 * day, times[-1], warmup_seconds=4 * 86400,
                            benchmark_window=start, **options)
        self.assertEqual((warm["warmupRows"], warm["labelRows"]), (2, 0))
        for invalid in ([], clock[:1], [0, 1], ["0", "0"], ["2", "1"], ["01", "2"], ["0", str(2**63)]):
            with self.assertRaisesRegex(ValueError, "labelClockNs"):
                return_labels(labels, day, "close", True, 0, label_clock_ns=invalid)
        with self.assertRaisesRegex(ValueError, "exact Bar"):
            return_labels(labels, day, "close", True, label_clock_ns=clock)
        with self.assertRaisesRegex(ValueError, "time-series"):
            self.prepare({}, day, times[-1], evaluation_mode="cross_sectional", label_clock_ns=clock)

    def test_bar_panel_uses_exact_releases_without_quotes_or_future_membership(self):
        day = 1440
        clock = [str(START.value + j * day * MINUTE) for j in (0, 3, 4, 5)]
        second = LAST.replace(ASSET, "ETH.SIM")
        self.catalog.write_data([bar(LAST, j * day, 100 + j) for j in (0, 1, 3, 4, 5)])
        self.catalog.write_data([bar(second, j * day, 200 + j) for j in (0, 3, 5)])
        options = dict(evaluation_mode="cross_sectional", target_field="bar.open_to_close",
                       max_label_age_seconds=0, label_clock_ns=clock, warmup_seconds=4 * 86400,
                       benchmark_window={"startNs": clock[1], "endExclusiveNs": str(int(clock[-1]) + 1)})
        with patch("bridge.decision_quotes", side_effect=AssertionError):
            result = self.prepare({}, 4 * day, 6 * day, **options)
        self.assertEqual((result["rows"], result["warmupRows"]), (8, 3))
        self.assertEqual(result["decisionInputRows"], 7)
        self.assertEqual((result["decisionRows"], result["decisionLabelRows"]), (5, 2))
        stats = result["labelStats"]["cross_sectional"]
        self.assertEqual((stats["clock"], stats["targetField"], stats["maxAgeSeconds"], stats["rows"]),
                         ("next_release", "bar.open_to_close", 0, 5))
        self.assertEqual(result["fieldCatalog"]["cross_sectional"]["derived"], ["event_signal"])
        panel = pd.read_parquet(self.output / "decisions.parquet")
        self.assertEqual(list(panel), ["ts", "instrument", "source_row"])
        self.assertEqual(panel.source_row.tolist(), [0, 1, 3, 4, 5, 6, 7])
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertEqual(labels.warmup.sum(), 2)
        self.assertEqual(labels.target.notna().tolist(), [False, False, True, False, True, False, False])
        for extra in ({"decision_interval_seconds": 60}, {"max_quote_age_seconds": 5}, {"target_field": "high"}):
            with self.assertRaisesRegex(ValueError, "quote clock"):
                self.prepare({}, 4 * day, 6 * day, **(options | extra))
        options["target_field"] = "close"
        self.assertEqual(self.prepare({}, 4 * day, 6 * day, **options)["decisionLabelRows"], 2)
        self.catalog.write_data([bar(MID, 3 * day, 10)])
        with self.assertRaisesRegex(ValueError, "single bar stream"):
            self.prepare({}, 4 * day, 6 * day, **options)

    def test_decisions_use_the_released_roster_and_only_the_previous_bar(self):
        day = 1440
        clock = [str(START.value + j * day * MINUTE) for j in (0, 3, 4, 5)]
        times = [str(START.value + j * day * MINUTE - MINUTE) for j in (3, 4, 5, 6)]
        self.catalog.write_data([bar(LAST, j * day, 100 + j) for j in (0, 3, 4, 5)])
        roster = {"instruments": {ASSET: [[times[0], times[1], 7.5], [times[2], times[3]]]},
                  "decisionClockNs": times}
        options = dict(evaluation_mode="cross_sectional", target_field="close", max_label_age_seconds=0,
                       label_clock_ns=clock, warmup_seconds=4 * 86400, decision_roster=roster,
                       benchmark_window={"startNs": times[0], "endExclusiveNs": clock[-1]})
        result = self.prepare({}, 4 * day, 6 * day, **options)
        self.assertEqual((result["warmupRows"], result["decisionRows"], result["decisionLabelRows"]), (1, 2, 1))
        panel = pd.read_parquet(self.output / "decisions.parquet")
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertEqual(panel.ts.tolist(), [int(times[0]), int(times[2])])
        self.assertEqual(panel.roster_value[0], 7.5)
        self.assertTrue(np.isnan(panel.roster_value[1]))
        self.assertIn("roster_value", result["fieldCatalog"]["cross_sectional"]["derived"])
        self.assertNotIn("roster_value", self.snapshot())
        self.assertNotIn("roster_value", labels)
        self.assertEqual(panel.source_row.tolist(), [0, 2])
        self.assertEqual(labels.ts.tolist(), panel.ts.tolist())
        self.assertFalse(labels.warmup.any())
        self.assertAlmostEqual(labels.target[0], .03)
        self.assertTrue(np.isnan(labels.target[1]))
        roster["decisionClockNs"] = [clock[1], *times[1:]]
        with self.assertRaisesRegex(ValueError, "decisionClockNs"):
            self.prepare({}, 4 * day, 6 * day, **options)

    def test_scheduled_quotes_are_private_and_respect_the_scoring_window(self):
        clock = [str(START.value + i * MINUTE) for i in (0, 3, 6)]
        times = [str(int(t) + MINUTE) for t in clock]
        self.catalog.write_data([bar(LAST, j, 100 + j) for j in (0, 3, 6)])
        self.catalog.write_data([quote(ASSET, j, str(99 + j), str(101 + j)) for j in (70, 80, 90, 125, 250, 260, 270)])
        windows = [[str(START.value + j * 10**9) for j in pair] for pair in [(70, 90), (250, 270)]]
        roster = {"instruments": {ASSET: [[times[0], times[-1]]]}, "decisionClockNs": times,
                  "quoteAudit": {"maxAgeSeconds": 3, "windowsNs": windows}}
        options = dict(evaluation_mode="cross_sectional", target_field="bar.open_to_close", max_label_age_seconds=0,
                       label_clock_ns=clock, decision_roster=roster,
                       benchmark_window={"startNs": clock[0], "endExclusiveNs": windows[1][1]})
        coverage = self.prepare({}, 3, 7, **options)
        self.assertEqual(coverage["quoteRows"], 5)
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertEqual(labels.entryAsk.tolist(), [171, 351])
        self.assertEqual(labels.exitBid[0], 189)
        self.assertTrue(np.isnan(labels.exitBid[1]))
        self.assertNotIn("laterEntryAsk", labels)
        roster["quoteAudit"]["entryDelaySeconds"] = 10
        self.prepare({}, 3, 7, **options)
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertEqual(labels.laterEntryAsk.tolist(), [181, 361])
        self.assertEqual(labels.laterExitValid.tolist(), [True, False])
        for filename in ("features", "decisions"):
            cols = pd.read_parquet(self.output / (filename + ".parquet")).columns
            self.assertFalse({"entryBid", "entryAsk", "exitBid", "exitAsk",
                              "laterEntryBid", "laterEntryAsk", "laterExitValid"}.intersection(cols))
        for delay in (0, True, 1.5, None, 20):
            roster["quoteAudit"]["entryDelaySeconds"] = delay
            with self.assertRaisesRegex(ValueError, "entry"):
                self.prepare({}, 3, 7, **options)
        del roster["quoteAudit"]["entryDelaySeconds"]
        windows[0][1] = clock[1]
        with self.assertRaisesRegex(ValueError, "precede the next release"):
            self.prepare({}, 3, 7, **options)

    def test_scheduled_quote_minutes_include_boundaries_across_midnight(self):
        from bridge import _audit_minutes
        midnight = START.ceil("D").value
        at = (midnight - START.value) // 1_000_000_000
        ticks = [quote(ASSET, at + s, "99", "101") for s in (-61, -60, 0, 119, 120, 180, 300)]
        self.catalog.write_data(ticks)
        windows = {START.value: (midnight, midnight + 5 * MINUTE)}
        minute_filter = _audit_minutes(windows, 60, 120)
        selection = self.catalog.query(data_cls=QuoteTick, identifiers=[ASSET], where=minute_filter)
        self.assertEqual([t.ts_init for t in selection], [ticks[i].ts_init for i in (1, 2, 3, 4, 6)])
        self.assertIsNone(_audit_minutes(windows, 86400, None))

    def test_planned_window_matches_inclusive_native_end_before_the_catalog_is_read(self):
        self.catalog.write_data([bar(MID, i, 100 + i) for i in range(5)])
        query = {"start": str(START.value + MINUTE), "end": str(START.value + 3 * MINUTE)}
        span = window_description(*catalog_interval(START, START + pd.Timedelta(minutes=5), query))
        self.assertEqual(span["queryWindow"], {"startNs": query["start"], "endExclusiveNs": str(int(query["end"]) + 1)})
        result = self.prepare(query, 1, 5, evaluation_mode="time_series")
        self.assertEqual({name: result[name] for name in span}, span)

    @unittest.skipUnless(sandbox_available(), "the local Bubblewrap factor worker is unavailable")
    def test_history_supplies_rolling_inputs_but_never_labels_ranks_or_leader_dates(self):
        from benchmark import compare_snapshot
        from batch_score import score_batch

        for i in range(5):
            stream = BarType.from_str(f"N{i}.SIM-1-MINUTE-LAST-EXTERNAL")
            rows = []
            for j in range(40):
                ts = START.value + j * MINUTE
                close = 100 + 10 * i + j
                prices = [Price.from_str(str(v)) for v in (close - 1, close, close - 2, close)]
                rows.append(Bar(stream, *prices, Quantity.from_int(1), ts, ts))
            self.catalog.write_data(rows)
        lo, hi = START.value + 10 * MINUTE, START.value + 34 * MINUTE
        window = {"startNs": str(lo), "endExclusiveNs": str(hi)}
        query = {"data_cls": "Bar", "start": str(lo - 6 * MINUTE)}
        kwargs = dict(evaluation_mode="time_series", target_field="bar.open_to_close",
                      max_label_age_seconds=0, benchmark_window=window)
        cold = self.prepare(query, 1, 40, **kwargs)
        warm = self.prepare(query, 1, 40, warmup_seconds=600, **kwargs)
        self.assertEqual((warm["warmupRows"], warm["inputStartNs"]), (30, query["start"]))
        self.assertEqual(warm["queryWindow"], window)
        for name in ("from", "through", "observedTimestamps", "labelRows"):
            self.assertEqual(cold[name], warm[name])
        self.assertEqual(warm["labelStats"]["time_series"], {**cold["labelStats"]["time_series"], "rows": 120})
        self.assertNotIn("warmup", self.snapshot())
        labels = pd.read_parquet(self.output / "labels.parquet")
        history = labels.loc[labels.warmup]
        self.assertEqual(len(history), 30)
        self.assertTrue(history[["target", "gapTarget", "closeToCloseTarget"]].isna().all().all())
        self.assertTrue((history.targetTs == pd.NaT.value).all())
        config = dict(evaluationMode="time_series", benchmarkPhase="confirmation", nanLimit=.3,
                      horizon=1, warmupSeconds=600, targetField="bar.open_to_close", maxLabelAgeSeconds=0,
                      factors=[dict(kind="candidate", id="c", direction=1, inputs={"fields": ["close"], "minHistory": 5},
                                    code="def factor(df): return rolling_mean(df.close, 5)")])
        report = compare_snapshot(self.output, config, score_frame, score_batch)
        self.assertEqual((report["scope"]["observations"], report["scope"]["firstTsNs"]), (120, str(lo)))
        result = next(x for x in report["standalone"] if x["id"] == "c")
        self.assertEqual(result["coverage"]["scoredRows"], 115)
        self.assertEqual((result["topLongBar"]["decisions"], result["topLongBar"]["measured"]), (24, 23))
        self.assertEqual(report, compare_snapshot(self.output, config, score_frame))

        # A long ceiling must not turn disjoint release pairs into overlapping labels.
        clock = [str(START.value + i * MINUTE) for i in range(40)]
        self.prepare(query, 40, 40, warmup_seconds=600, label_clock_ns=clock, **kwargs)
        config.update(horizon=40, labelClockNs=clock)
        scheduled = compare_snapshot(self.output, config, score_frame, score_batch)
        self.assertEqual(scheduled["scope"]["labelClockNs"], clock)
        candidate = next(x for x in scheduled["standalone"] if x["id"] == "c")
        for key in ("scores", "coverage", "topLongBar"):
            self.assertEqual(candidate[key], result[key])
        self.assertEqual(scheduled, compare_snapshot(self.output, config, score_frame))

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
                  "    return rolling_mean(df.close, 5)")
        inputs = {"fields": ["close"], "minHistory": 5}
        for lo, _, eager, streamed in self.split_bar_snapshots():
            with self.subTest(start=lo):
                expected, eager_rows = score_frame(eager, source, 0.3, "time_series", inputs)
                actual, streamed_rows = score_frame(streamed, source, 0.3, "time_series", inputs)
                self.assertIn("scores", expected, expected)
                self.assertEqual(actual, expected)
                self.assertEqual(actual["coverage"]["scoredRows"], 36)
                pd.testing.assert_frame_equal(streamed_rows, eager_rows, check_exact=True)

    def test_native_fast_columns_match_generic_records(self):
        for kind, rows in [(Bar, [bar(MID, 1, 12.625), bar(LAST, 1, 11), bar(MID, 1, 12)]),
                           (QuoteTick, [quote(ASSET, 4, "1.125", "1.250"), quote("ETH.SIM", 4, "3", "4")])]:
            expected = feature_frame(rows, None)
            actual = research_features([rows[:1], rows[1:]], None, START.value, START.value + MINUTE, kind)
            pd.testing.assert_frame_equal(actual, expected, check_exact=True)

    def test_fixed_point_fields_round_only_after_scaling(self):
        ts = START.value
        tick = QuoteTick(InstrumentId.from_str(ASSET), Price.from_str("59031.25"), Price.from_str("59032.00"),
                         Quantity.from_str("59031.000"), Quantity.from_str("59031.125"), ts, ts)
        self.catalog.write_data([tick])
        bars = research_features([[bar(MID, 1, "59031.25")]], None, ts, ts + MINUTE, Bar)
        self.assertEqual(bars.close.item(), 59031.25)
        for frame in (feature_frame([tick], None), research_features([[tick]], None, ts, ts, QuoteTick),
                      decision_quotes(self.catalog, bars, Bar, ts, ts + MINUTE)):
            self.assertEqual(frame.bid_price.item(), 59031.25)
            self.assertEqual(frame.bid_size.item(), 59031)
            self.assertEqual(frame.ask_size.item(), 59031.125)
            self.assertEqual(frame.spread.item(), 0.75)

    def test_quote_windows_preserve_distinct_partition_metadata(self):
        import pyarrow.parquet as pq
        from strategy_entry_selection import endpoint

        ts = START.value
        for second, price in [(0, "1"), (60, "2")]:
            self.catalog.write_data([quote(ASSET, second, price, "3")])
        paths = sorted(self.catalog.get_file_list_from_data_cls(QuoteTick))
        for path, unit in zip(paths, (b"round_lots", b"shares"), strict=True):
            table = pq.read_table(path)
            meta = {**table.schema.metadata, b"sip_source_size_unit": unit, b"sip_output_size_unit": b"shares"}
            pq.write_table(table.replace_schema_metadata(meta), path)
        bars = feature_frame([bar(MID, 1, 1)], None)
        for end, bids in [(ts, [1]), (ts + MINUTE, [1, 2])]:
            panel = decision_quotes(self.catalog, bars, Bar, ts, end)
            self.assertEqual(panel.bid_price.tolist(), bids)
            self.assertEqual(endpoint(self.catalog, ASSET, ts, end, MINUTE, False), (bids[-1], None))

    def test_quote_width_ties_survive_price_conversion(self):
        for asset, bid, ask in [(ASSET, "1.00", "1.01"), ("ETH.SIM", "101.00", "101.01")]:
            self.catalog.write_data([quote(asset, t, bid, ask) for t in (0, 60)])
        coverage = self.prepare({"data_cls": "nautilus_trader.model.data:QuoteTick"}, 1, 2,
                                field_units={"bid_price": "USD", "ask_price": "USD"})
        self.assertEqual(coverage["fieldUnits"]["quote_spread"], "USD")
        native = self.snapshot()
        self.assertGreater((native.ask_price - native.bid_price).nunique(), 1)
        self.assertEqual(native.spread.tolist(), [0.01] * 4)
        panel = pd.read_parquet(self.output / "decisions.parquet")
        self.assertEqual(panel.quote_spread.tolist(), [0.01] * 4)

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

    def test_panel_requires_an_explicit_single_bar_stream(self):
        external = f"{ASSET}-1-MINUTE-LAST-EXTERNAL"
        internal = f"{ASSET}-1-MINUTE-LAST-INTERNAL"
        self.catalog.write_data([bar(external, minute, 100 + minute) for minute in (0, 1, 2, 4, 5)]
                                + [bar(internal, 3, 1000), bar(MID, 0, 2000)])
        with self.assertRaisesRegex(ValueError, "identifiers"):
            self.prepare("1-MINUTE-LAST", 2, 6)
        with self.assertRaisesRegex(ValueError, "identifiers"):
            self.prepare({}, 2, 6, evaluation_mode="cross_sectional")
        coverage = self.prepare({}, 2, 6)
        self.assertIn(external, coverage["preflightFacts"]["modes"]["cross_sectional"]["detail"])
        self.assertIn("time_series", coverage["fieldCatalog"])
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
        self.assertEqual((coverage["quoteRows"], coverage["decisionLabelRows"]), (2, 1))
        # Only the last trade received at the decision is the synchronized starting observation.
        native_labels = pd.read_parquet(self.output / "labels.parquet")
        np.testing.assert_allclose(native_labels.midpointTarget, [np.nan, .1, np.nan], equal_nan=True)
        ranked = score(self.output, "def factor(df):\n    return df.price", 0.3, "cross_sectional")
        self.assertEqual(ranked["failure"], "INSUFFICIENT_CROSS_SECTIONS")
        self.assertEqual(ranked["coverage"]["quoteRows"], 2)

    def test_quote_target_changes_the_label_and_keeps_decision_inputs_and_clock(self):
        self.catalog.write_data([quote(ASSET, 0, "98", "102"), quote(ASSET, 60, "99", "103"),
                                 quote(ASSET, 120, "101", "105", event_second=111)])
        data = {"data_cls": "QuoteTick"}
        options = dict(evaluation_mode="cross_sectional", decision_interval_seconds=60, max_quote_age_seconds=3)
        base = self.prepare(data, 1, 3, **options)
        inputs = pd.read_parquet(self.output / "decisions.parquet")
        old = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertEqual(base["labelStats"]["cross_sectional"]["targetField"], "quote_mid")
        target = "quote.ask_to_bid"
        marked = self.prepare(data, 1, 3, target_field=target, **options)
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertNotEqual(base["snapshotId"], marked["snapshotId"])
        self.assertEqual(marked["targetField"], target)
        self.assertEqual(marked["labelStats"]["cross_sectional"]["targetField"], target)
        self.assertEqual(marked["decisionLabelRows"], 1)
        self.assertAlmostEqual(labels.target.iloc[0], 99 / 102 - 1)
        self.assertAlmostEqual(labels.midpointTarget.iloc[0], .01)
        self.assertTrue(np.isnan(labels.target.iloc[1]))
        pd.testing.assert_series_equal(labels.midpointTarget, old.target, check_names=False)
        pd.testing.assert_series_equal(labels.target, old.askToBidTarget, check_names=False)
        pd.testing.assert_series_equal(labels.targetTs, old.targetTs)
        pd.testing.assert_frame_equal(inputs, pd.read_parquet(self.output / "decisions.parquet"))
        self.assertFalse({"target", "midpointTarget", "askToBidTarget"}.intersection(inputs))
        for invalid in ({}, {"evaluation_mode": "time_series"}, {**options, "max_label_age_seconds": 1}):
            with self.assertRaisesRegex(ValueError, "quote.ask_to_bid"):
                self.prepare(data, 1, 3, target_field=target, **invalid)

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
        native = pd.read_parquet(self.output / "labels.parquet")
        np.testing.assert_allclose(native.midpointTarget, native.target, equal_nan=True)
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
        second = Reading({**first, "native.ts":9, "native.instrument":"other", "native.quote_bid":8, "native.roster_value":5})
        def frame(record, source):
            return feature_frame([record], source).iloc[0]
        for record in (first, second):
            row = frame(record, "instrument")
            self.assertEqual((row.ts, row["native.ts"], row.instrument, row.quote_bid), (START.value, 2, "asset", 3))
        self.assertIsNone(frame(first, "native.instrument").instrument)
        row = frame(second, "native.instrument")
        self.assertEqual((row["native.native.ts"], row.instrument, row["native.native.quote_bid"]), (9, "other", 8))
        self.assertEqual(row["native.roster_value"], 5)

    def test_quote_labels_use_the_observed_bid_and_ask(self):
        self.catalog.write_data([quote(ASSET, 0, "99", "101"), quote(ASSET, 60, "106", "114")])
        data = {"data_cls": "nautilus_trader.model.data:QuoteTick"}
        coverage = self.prepare(data, 1, 2, field_units={"bid_price": "USD", "ask_price": "USD"})
        self.assertEqual(coverage["fieldUnits"]["mid"], "USD")
        self.assertEqual((coverage["quoteRows"], coverage["decisionLabelRows"]), (2, 1))
        result = self.snapshot()
        self.assertEqual(result.bid_price.tolist(), [99, 106])
        self.assertEqual(result.ask_price.tolist(), [101, 114])
        self.assertAlmostEqual(result.target.iloc[0], 0.10)
        mixed = self.prepare(data, 1, 2, field_units={"bid_price": "USD", "ask_price": "cents"})
        self.assertNotIn("mid", mixed["fieldUnits"])

    def test_bar_warmup_does_not_extend_the_quote_clock(self):
        day, second = 1440, 1_000_000_000
        stream = f"{ASSET}-1-MINUTE-LAST-EXTERNAL"
        self.catalog.write_data([bar(stream, m, 100 + i) for i, m in enumerate((-2 * day, -day, 0, 30))])
        self.catalog.write_data([quote(ASSET, -2, "90", "92"), quote(ASSET, -1, "99", "101"),
                                 quote(ASSET, 1, "100", "102"), quote(ASSET, 2, "101", "103", event_second=0),
                                 quote(ASSET, 1800, "109", "111"), quote(ASSET, 1801, "119", "121")])
        start = START.value
        end = start + 30 * MINUTE + second
        query = {"data_cls": "Bar", "start": str(start - day * MINUTE)}
        window = {"startNs": str(start), "endExclusiveNs": str(end)}
        with patch("bridge.decision_quotes", wraps=decision_quotes) as read:
            result = self.prepare(query, 30, 31, evaluation_mode="cross_sectional", benchmark_window=window,
                                  decision_interval_seconds=1, max_quote_age_seconds=1, warmup_seconds=2 * 86400)
        self.assertEqual(read.call_args.args[-2:], (start - second, end - 1))
        self.assertEqual((result["warmupRows"], result["inputStartNs"], result["queryWindow"]), (1, query["start"], window))
        self.assertEqual((result["quoteRows"], result["decisionRows"], result["decisionLabelRows"]), (4, 3, 1))
        panel = pd.read_parquet(self.output / "decisions.parquet")
        self.assertEqual(panel.ts.tolist(), [start, start + second, start + 30 * MINUTE])
        self.assertEqual(panel.source_row.tolist(), [1, 1, 2])
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertAlmostEqual(labels.target.iloc[0], 0.10)
        self.assertTrue(labels.target.iloc[1:].isna().all())

    def test_cross_section_uses_selected_instruments_received_quotes_and_keeps_raw_events(self):
        self.catalog.write_data([
            ResearchObservation(instrument_id=InstrumentId.from_str(instrument), reference=value, venue_note="at_open",
                                ts_event=START.value, ts_init=START.value)
            for instrument, value in [(ASSET, 700.0), (ASSET, 900.0), ("ETH.SIM", 20.0)]
        ])
        self.catalog.write_data([
            quote(ASSET, -4, "99", "101", event_second=-7), quote("ETH.SIM", -3, "299", "301", event_second=-20),
            quote("OTHER.SIM", 0, "10", "12"), quote(ASSET, 1, "499", "501", event_second=-1),
            quote(ASSET, 59, "109", "111", event_second=52), quote("ETH.SIM", 59, "329", "331"), quote(ASSET, 61, "199", "201"),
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
        self.assertEqual((row.quote_bid_size, row.quote_ask_size, row.quote_event_ts),
                         (3, 3, START.value - 7_000_000_000))
        self.assertEqual(row.quote_spread, 2)
        self.assertEqual(row.source_row, raw.index[raw.instrument == ASSET][-1])
        labels = pd.read_parquet(self.output / "decision_labels.parquet")
        self.assertAlmostEqual(labels.loc[labels.ts == START.value, "target"].item(), 0.10)
        stats = coverage["labelStats"]["cross_sectional"]
        self.assertEqual((stats["p95GapSeconds"], stats["p95QuoteEventAgeSeconds"],
                          stats["p95TargetQuoteEventAgeSeconds"], stats["p95SourceAgeSeconds"]), (1, 7, 8, 0))
        self.assertEqual(labels.attrs["ageStats"]["p95TargetQuoteEventAgeSeconds"], 8)

    def test_quote_roster_updates_at_the_exact_decision_even_for_an_earlier_quote(self):
        self.catalog.write_data([quote(ASSET, j, "99", "101") for j in [0, 59, 119]])
        t = START.value
        ranges = [[str(t), str(t + MINUTE), 2.5],
                  [str(t + MINUTE), str(t + MINUTE + 1), -1.5]]
        result = self.prepare({"data_cls": "QuoteTick"}, 1, 3, evaluation_mode="cross_sectional",
                              decision_roster={"instruments": {ASSET: ranges}}, max_quote_age_seconds=2)
        panel = pd.read_parquet(self.output / "decisions.parquet")
        self.assertEqual(panel.ts.tolist(), [t, t + MINUTE])
        self.assertEqual(panel.roster_value.tolist(), [2.5, -1.5])
        self.assertIn("roster_value", result["fieldCatalog"]["cross_sectional"]["derived"])
        self.assertEqual(result["decisionLabelRows"], 2)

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

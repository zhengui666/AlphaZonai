"""Small synthetic snapshots for the evaluator. No market session or model is needed."""
from hashlib import sha256
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from batch_score import request_problem
from batch_workers import worker_limit, Workers
from benchmark import controls, common_scores, compare_snapshot, delayed_target, market_control
from bridge import event_statistics, label_stats, return_labels, sandbox_available, score_frame, snapshot_digest
from factor_plan import field_catalog, inspect_source
from preflight import block_eligibility, preflight, snapshot_facts
from score import evaluate, decision_frames
from score_cache import cache_path

SECOND = 1_000_000_000
MINUTE = 60 * SECOND
SERIES = "time_series"
PANEL = "cross_sectional"


class LabelAndSupportTests(unittest.TestCase):
    def test_bar_returns_follow_native_positions_after_filtering(self):
        frame = pd.DataFrame({"ts": [0, 0, MINUTE], "instrument": ["A", "B", "A"],
                              "open": [8, 90, 10], "close": [8, 91, 11]}, index=[9, 3, 1])
        labels = return_labels(frame, 1, "bar.open_to_close", True, 0, label_clock_ns=["0", str(MINUTE)])
        self.assertTrue(labels.index.equals(frame.index))
        self.assertEqual(labels.targetTs.loc[9], MINUTE)
        np.testing.assert_allclose(labels.loc[9, ["target", "gapTarget", "closeToCloseTarget"]].astype(float),
                                   [.1, .25, .375])
        self.assertTrue(labels.target.iloc[1:].isna().all())

    def test_endpoint_tolerance_is_distinct_from_signal_freshness(self):
        frame = pd.DataFrame({"ts": np.array([0, 1, 3600]) * SECOND, "instrument": "A", "price": [100, 101, 90]})
        labels = return_labels(frame, 5, "price", False)
        self.assertAlmostEqual(labels.target[0], .01)
        stale = return_labels(frame, 5, "price", False, 30)
        self.assertTrue(stale.target.isna().all())
        self.assertEqual(stale.targetTs[0], SECOND)
        stats = label_stats(stale, SERIES, "price", 5, 30)
        self.assertEqual((stats["maxGapSeconds"], stats["validRows"], stats["maxAgeSeconds"]), (299, 0, 30))
        self.assertEqual(return_labels(frame, 5, "price", False, 299).target.count(), 1)

    def test_zero_source_age_requires_exact_event_and_decision_clocks(self):
        request = {"code": "def factor(df): return df.close", "evaluationMode": SERIES, "nanLimit": .3}
        exact = {"maxAgeSeconds": 0}
        self.assertIsNone(request_problem(dict(request, inputs=exact)))
        for inputs in ({"windowSeconds": 0}, {"maxAgeSeconds": -1}, {"maxAgeSeconds": False}):
            self.assertEqual(request_problem(dict(request, inputs=inputs))["failure"], "FACTOR_INPUT")
        native = pd.DataFrame({"instrument": "A", "ts": [10, 11, 12], "ts_event": [10, 10, 12]})
        decisions = pd.DataFrame({"ts": [10, 11, 13]})
        self.assertEqual(block_eligibility(native, decisions, exact).tolist(), [True, False, False])
        self.assertTrue(block_eligibility(native, decisions, {}).all())

    def test_panel_midpoint_and_ambiguous_streams(self):
        frame = pd.DataFrame({"ts": [0, MINUTE], "instrument": "A", "bar_type": "1m", "close": [100, 102]})
        quotes = frame[["ts", "instrument"]].assign(ts_event=frame.ts, bid_price=[99, 98], ask_price=[101, 100])
        decisions, labels = decision_frames(frame.assign(ts=frame.ts - 3 * SECOND), quotes, 0, 2 * MINUTE, 1, 60, 15)
        self.assertAlmostEqual(labels.target[0], -.01)
        stats = label_stats(labels, PANEL, "close", 1, 15)
        self.assertEqual((stats["targetField"], stats["p95QuoteEventAgeSeconds"], stats["p95SourceAgeSeconds"]),
                         ("quote_mid", 0, 3))
        _, empty = decision_frames(frame, quotes, 0, MINUTE, 1, 60, 15)
        self.assertIsNone(label_stats(empty, PANEL, "close", 1, 15)["p95SourceAgeSeconds"])
        self.assertNotIn("targetTs", decisions)
        mixed = pd.concat([frame, frame.assign(bar_type="1h")])
        for order in [mixed, mixed.iloc[::-1]]:
            with self.assertRaisesRegex(ValueError, "1h, 1m"):
                decision_frames(order, quotes, 0, 2 * MINUTE, 1, 60, 15)

    def test_panel_skips_incomplete_or_crossed_quotes_and_keeps_locked_quotes(self):
        frame = pd.DataFrame({"ts": np.arange(4) * MINUTE, "instrument": "A", "close": 100})
        quotes = frame.assign(ts_event=frame.ts, bid_price=[np.nan, 99, 101, 100], ask_price=[101, np.nan, 100, 100])
        decisions, _ = decision_frames(frame, quotes, 0, 4 * MINUTE, 1, 60, 15)
        self.assertEqual(decisions[["ts", "quote_bid", "quote_ask", "quote_mid"]].values.tolist(),
                         [[3 * MINUTE, 100, 100, 100]])

    def test_roster_limits_quote_entries_without_removing_exit_prices_or_history(self):
        frame = pd.DataFrame({"ts": np.arange(4) * MINUTE, "instrument": "A"})
        quotes = frame.assign(ts_event=frame.ts, bid_price=[99, 101, 98, 97], ask_price=[101, 103, 100, 99])
        roster = {"A": [["0", str(MINUTE)], [str(3 * MINUTE), str(4 * MINUTE)]]}
        panel, labels = decision_frames(frame, quotes, 0, 4 * MINUTE, 1, 60, 15, roster)
        self.assertEqual(panel.source_row.tolist(), [0, 3])
        self.assertEqual(labels.ts.tolist(), [0, 3 * MINUTE])
        self.assertAlmostEqual(labels.target[0], .02)
        self.assertEqual(labels.askToBidTarget[0], 0)
        self.assertTrue(np.isnan(labels.target[1]))
        self.assertTrue(decision_frames(frame, quotes, 0, 4 * MINUTE, 1, 60, 15, {})[0].empty)

    def test_withdrawals_and_inverted_clocks_cannot_price_either_end(self):
        frame = pd.DataFrame({"ts": np.arange(5) * MINUTE, "instrument": "A"})
        quotes = frame.assign(ts_event=frame.ts, bid_price=99, ask_price=101,
                              bid_size=[1, 0, 1, 1, 1], ask_size=[1, 1, 0, 1, 1])
        quotes.loc[3, "ts"] -= SECOND
        panel, labels = decision_frames(frame, quotes, 0, 5 * MINUTE, 1, 60, 60)
        self.assertEqual(panel.ts.tolist(), [0, 4 * MINUTE])
        self.assertTrue(labels[["target", "askToBidTarget"]].isna().all().all())

    def test_measured_empty_modes_cannot_be_repaired_by_changing_inputs(self):
        labels = pd.DataFrame({"ts": range(4), "instrument": "A", "target": range(4), "inputEligible": True})
        facts = snapshot_facts(labels, [(SERIES, labels), (PANEL, labels)])
        self.assertEqual(facts["supportedModes"], [])
        self.assertEqual(facts["modes"][SERIES]["longestSeries"], 4)
        self.assertEqual(facts["modes"][PANEL]["validDecisions"], 0)
        for inputs in [{}, {"fields": ["price"]}]:
            self.assertEqual(evaluate(labels, evaluation_mode=SERIES, inputs=inputs)["failure"], "INSUFFICIENT_TIME_SERIES")

    def test_binary_signal_and_inverse_ranks(self):
        frame = pd.DataFrame([(t, i, float(i), float(i >= 2)) for t in range(10) for i in range(5)],
                             columns=["ts", "instrument", "target", "factor"])
        result = evaluate(frame, evaluation_mode=PANEL)
        self.assertGreater(result["scores"]["rank_ic"], .8)
        self.assertEqual(result["coverage"]["signalKind"], "binary")
        inverse = evaluate(frame.assign(factor=3 - frame.factor * 2), evaluation_mode=PANEL)
        self.assertEqual(inverse["coverage"]["rankDigest"], result["coverage"]["rankDigest"])
        different = evaluate(frame.assign(factor=frame.target), evaluation_mode=PANEL)
        self.assertNotEqual(different["coverage"]["rankDigest"], result["coverage"]["rankDigest"])
        constant = evaluate(frame.assign(factor=1), evaluation_mode=PANEL)
        self.assertIn("constant", constant["detail"])

    def test_only_streams_with_independent_evidence_drive_selection_and_pairs(self):
        a = pd.DataFrame({"ts": range(10), "instrument": "A", "target": range(10), "factor": range(10)})
        b = pd.DataFrame({"ts": range(5), "instrument": "B", "target": range(1, 6), "factor": [5, 2, 1, 4, 3]})
        frame = pd.concat([a, b, b.assign(instrument="C")], ignore_index=True)
        result = evaluate(frame, evaluation_mode=SERIES)
        self.assertAlmostEqual(result["scores"]["rank_ic"], .2)
        self.assertEqual(result["selectionScores"], evaluate(a, evaluation_mode=SERIES)["scores"])
        self.assertNotIn("selectionScores", evaluate(b, evaluation_mode=SERIES))
        coverage = result["coverage"]
        self.assertEqual((coverage["instruments"], coverage["supportedInstruments"], coverage["supportedSeries"]), (3, 1, 1))
        self.assertEqual(coverage["instrumentSupport"]["B"]["supportedSeries"], 0)
        coverage, scores, copied, _ = common_scores(frame.drop(columns="factor"),
            {"first": frame.factor.to_numpy(), "second": frame.target.to_numpy()}, SERIES, len(frame))
        self.assertEqual(coverage["scoredRows"], 10)
        self.assertTrue(copied["second"])
        self.assertAlmostEqual(scores["first"]["rank_ic"], 1)

    def test_logical_digest_and_canonical_input_cache(self):
        frame = pd.DataFrame({"ts": [0, 0, MINUTE], "instrument": "A", "price": [12., 14., 15.]})
        digest = snapshot_digest([("features", frame)])
        with TemporaryDirectory() as td:
            where = Path(td)
            for size in [1, 3]:
                frame.to_parquet(where / "features.parquet", row_group_size=size, index=False)
                stored = pd.read_parquet(where / "features.parquet")
                self.assertEqual(snapshot_digest([("features", stored)]), digest)
            self.assertNotEqual(snapshot_digest([("features", frame.iloc[[1, 0, 2]])]), digest)
            self.assertNotEqual(snapshot_digest([("features", frame.assign(price=[12., 14., 16.]))]), digest)
            self.assertEqual(cache_path(where, "inputs", SERIES, {"fields": ["price", "ts", "ts"]}),
                             cache_path(where, "inputs", SERIES, {"fields": ["ts", "price"]}))


@unittest.skipUnless(sandbox_available(), "the isolated compiler is unavailable")
class IsolatedEvaluationTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name)

    def test_preflight_rejects_mode_and_missing_fields_before_execution(self):
        fields = field_catalog(["ts", "instrument", "quote_mid", "price", "event_signal_raw"], PANEL)
        source = ("def event_signal(events): return lag(events.price, 1)\n"
                  "def factor(df): return cs_rank(df['native.quote_mid'] - df.quote_mid + df.event_signal)")
        result = preflight(self.path, source, .3, PANEL, catalog=fields)
        self.assertEqual(result["plan"]["nativeFields"], ["price", "quote_mid"])
        self.assertEqual(result["plan"]["eventFields"], ["price"])
        self.assertIn("lag", result["plan"]["operators"])
        aggregates = "def factor(df): return cs_sum(df.price) + cs_count(df.price) + cs_mean(df.price)"
        result = preflight(self.path, aggregates, .3, PANEL, catalog=fields)
        self.assertEqual(result["plan"]["operators"], ["add", "cs_count", "cs_mean", "cs_sum"])
        named = ("def event_signal_price(e): return lag(e.price, 1)\n"
                 "def event_signal_size(e): return e.event_signal_raw\n"
                 "def factor(df): return cs_rank(df.event_signal_price) * df.event_signal_size")
        plan = preflight(self.path, named, .3, PANEL, catalog=fields)["plan"]
        self.assertEqual(plan["nativeFields"], ["event_signal_raw", "price"])
        self.assertEqual(plan["eventFields"], plan["nativeFields"])
        for mode, code, detail in [
                (SERIES, named, "cross-sectional"),
                (PANEL, named.replace("df.event_signal_price", "df.event_signal_x"), "define event_signal_x"),
                (PANEL, named.replace("event_signal_size", "event_signal_raw"), "Rename event_signal_raw"),
                (PANEL, named.replace("lag(e.price, 1)", "cs_rank(e.price)"), "event_signal_price line 1"),
                (PANEL, named.replace("lag(e.price, 1)", "cs_sum(e.price)"), "event_signal_price line 1"),
                (SERIES, aggregates, "requires a cross-sectional decision"),
                (PANEL, named.replace("e.event_signal_raw", "e.quote_ts"), "event_signal_size line 2"),
                (SERIES, "def factor(df): return cs_rank(df.price)", "line 1"),
                (PANEL, "def factor(df): return df.event_signal", "define event_signal"),
                (PANEL, "def factor(df): return df.targetTs", "unavailable field"),
                (PANEL, source.replace("events.price", "events.quote_ts"), "event_signal line 1")]:
            with self.subTest(code=code):
                issue = preflight(self.path, code, .3, mode, catalog=fields)
                self.assertIn(detail, issue["detail"])

    def events(self, times, prices, cooldown=False):
        frame = pd.DataFrame({"ts": np.array(times) * MINUTE, "instrument": "A", "price": prices})
        frame.to_parquet(self.path / "features.parquet", index=False)
        return_labels(frame, 5, "price", False).to_parquet(self.path / "labels.parquet", index=False)
        return event_statistics(self.path, {"targetField": "price", "dropThreshold": .02, "horizon": 5, "cooldown": cooldown})

    def test_event_rate_counts_hits_and_maturities_separately(self):
        times = [t + shift for t in range(0, 50, 10) for shift in (0, 1, 3, 6)]
        prices = [105., 100., np.nan, 97.] * 5
        report = self.events(times, prices)
        self.assertEqual((report["hits"], report["matured"], report["up"], report["upRate"]), (5, 5, 0, 0))
        self.assertAlmostEqual(report["meanReturn"], -.03)
        times, prices = [0, 1, 1, 2, 6, 7], [100., 98., 90., 80., 90., 85.]
        overlapping = self.events(times, prices)
        self.assertEqual((overlapping["eligibleRows"], overlapping["hits"], overlapping["overlapping"]), (5, 3, 1))
        self.assertEqual((overlapping["flat"], overlapping["up"], overlapping["missing"]), (1, 1, 1))
        cooldown = self.events(times, prices, True)
        self.assertEqual((cooldown["hits"], cooldown["suppressed"], cooldown["overlapping"]), (2, 1, 0))
        empty = self.events([0, 1, 2], [100., 98., 90.])
        self.assertEqual((empty["hits"], empty["matured"], empty["upRate"], empty["meanReturn"]), (1, 0, None, None))

    def test_control_warmup_is_per_stream_and_does_not_hide_missing_prices(self):
        control = controls(SERIES, "price", 40)[-1]
        self.assertEqual(control["version"], "2")
        self.assertEqual(sha256(control["code"].encode()).hexdigest(), control["definitionDigest"])
        for start in [0, 100]:
            frame = pd.DataFrame([(t, asset, stream, 100. + t) for t in range(start, start + 100)
                                  for asset, stream in [("A", "1m"), ("A", "1h"), ("B", "1m")]],
                                 columns=["ts", "instrument", "bar_type", "price"])
            frame.loc[3, "price"] = np.nan
            frame.to_parquet(self.path / "features.parquet", index=False)
            frame[["ts", "instrument", "bar_type"]].assign(target=frame.ts).to_parquet(self.path / "labels.parquet", index=False)
            result, output = score_frame(self.path, control["code"], .3, SERIES, control["inputs"])
            self.assertTrue(output.abstain[:120].all())
            self.assertFalse(output.abstain[120:].any())
            self.assertEqual(result["coverage"]["outputMissing"], 1)

    def test_panel_control_warms_up_on_each_instruments_own_decisions(self):
        frame = pd.DataFrame([(t, asset) for t in range(12) for asset in "ABCDEF" if t > 2 or asset != "F"],
                             columns=["ts", "instrument"])
        frame.to_parquet(self.path / "features.parquet", index=False)
        frame.assign(quote_mid=100. + frame.index, source_row=frame.index).to_parquet(
            self.path / "decisions.parquet", index=False)
        frame.assign(target=frame.index).to_parquet(self.path / "decision_labels.parquet", index=False)
        control = controls(PANEL, None, 2)[-1]
        result, output = score_frame(self.path, control["code"], .3, PANEL)
        np.testing.assert_equal(output.abstain.to_numpy(), (frame.groupby("instrument").cumcount() < 2).to_numpy())
        self.assertEqual(result["coverage"]["abstained"], 12)
        self.assertEqual(result["coverage"]["outputMissing"], 0)

    def test_scheduled_bar_panel_keeps_native_controls_and_unpriced_leaders(self):
        catalog = field_catalog(["close", "open"], PANEL, quote_panel=False)
        no_quote = inspect_source("def factor(df): return df.quote_mid", PANEL, catalog)
        self.assertEqual(no_quote["failure"], "FACTOR_INPUT")
        clock = [str(day * 1440 * MINUTE) for day in (0, 1, 2, 5, 6, 7, 8, 9)]
        frame = pd.DataFrame([(int(t), asset, 100., 100. + step * i)
                              for step, t in enumerate(clock, 1) for i, asset in enumerate("ABCDEF", 1)],
                             columns=["ts", "instrument", "open", "close"])
        frame.to_parquet(self.path / "features.parquet", index=False)
        frame[["ts", "instrument"]].assign(source_row=frame.index).to_parquet(self.path / "decisions.parquet", index=False)
        config = {"evaluationMode": PANEL, "dataClass": "Bar", "targetField": "bar.open_to_close",
                  "labelClockNs": clock, "horizon": 3 * 1440, "maxLabelAgeSeconds": 0, "nanLimit": .3,
                  "factors": [{"id": "c", "kind": "candidate", "code": "def factor(df): return cs_rank(df.close)"}]}
        labels = return_labels(frame, config["horizon"], config["targetField"], True, 0, warmup_rows=6, label_clock_ns=clock)
        labels["warmup"] = frame.ts == 0
        labels.to_parquet(self.path / "decision_labels.parquet", index=False)
        self.assertIsNone(delayed_target(labels, config))
        report = compare_snapshot(self.path, config, score_frame)
        self.assertEqual(report["scope"]["targetField"], "bar.open_to_close")
        self.assertEqual([row["id"] for row in report["standalone"]],
                         ["control:price-level", "control:one-step-return", "control:bar-return", "c"])
        for row in report["standalone"]:
            self.assertEqual(row["coverage"]["independentBlocks"], 6)
            self.assertEqual((row["topLongBar"]["decisions"], row["topLongBar"]["measured"]), (7, 6))

        config["targetField"] = "close"
        labels = return_labels(frame, config["horizon"], "close", True, 0, warmup_rows=6, label_clock_ns=clock)
        labels["warmup"] = frame.ts == 0
        labels.to_parquet(self.path / "decision_labels.parquet", index=False)
        report = compare_snapshot(self.path, config, score_frame)
        top = next(row["topLongBar"] for row in report["standalone"] if row["id"] == "c")
        self.assertEqual(set(top), {"decisions", "measured", "meanCloseToClose", "positiveLeaders", "matchedUniverse",
                                    "byDate", "tiedDecisions", "firstSinglePositive", "firstUnique"})
        self.assertEqual(top["firstUnique"]["byDate"]["field"], "meanCloseToClose")
        self.assertEqual(top["byDate"]["field"], "meanCloseToClose")
        self.assertEqual((top["decisions"], top["measured"]), (7, 6))
        self.assertAlmostEqual(top["meanCloseToClose"], labels.loc[labels.instrument == "F", "target"].mean())
        self.assertEqual(top["positiveLeaders"], dict(decisions=7, measured=6, meanCloseToClose=top["meanCloseToClose"]))
        self.assertEqual(top["matchedUniverse"]["top"], {"meanCloseToClose": top["meanCloseToClose"]})
        pair = next(r["pairedLeaders"] for r in report["comparisons"] if r["referenceId"] == "control:price-level")
        self.assertEqual((pair["decisions"], pair["measured"]), (7, 6))
        self.assertEqual(pair["difference"], {"meanCloseToClose": 0.})

    def test_market_diagnostic_has_separate_support_and_never_learns_from_a_retest(self):
        data = "nautilus_trader.model.data:QuoteTick"
        self.assertIsNone(market_control(PANEL, data, {"bid_size": "lots", "ask_size": "shares"}))
        self.assertIsNone(market_control(SERIES, "Bar", {}, "volume"))
        self.assertEqual(market_control(SERIES, "Bar", {}, "close")["inputs"]["fields"], ["open", "close"])
        frame = pd.DataFrame({"ts": np.repeat(np.arange(20) * 60_000_000_000, 8), "instrument": list("ABCDEFGH") * 20})
        x = frame.index % 8
        frame.assign(bid_size=x, ask_size=(8-x).where(x != 0, 0)).to_parquet(self.path / "features.parquet", index=False)
        frame.assign(source_row=frame.index, quote_mid=100. + frame.index).to_parquet(self.path / "decisions.parquet", index=False)
        frame.assign(target=x).to_parquet(self.path / "decision_labels.parquet", index=False)
        config = {"evaluationMode": PANEL, "nanLimit": .3, "factors": [
            {"id": "c", "kind": "candidate", "code": "def factor(df): return df.bid_size"}]}
        base = compare_snapshot(self.path, config, score_frame)
        result = compare_snapshot(self.path, {**config, "dataClass": data}, score_frame)
        *required, diagnostic = result["comparisons"]
        self.assertEqual(required, base["comparisons"])
        self.assertTrue(diagnostic["diagnostic"])
        self.assertEqual(diagnostic["status"], "recycled")
        self.assertEqual(diagnostic["coverage"]["scoredRows"], 140)
        self.assertEqual(diagnostic["stability"]["meanGain"], 0)
        signs = {row["id"]: row["direction"] for row in base["standalone"]}
        retest = compare_snapshot(self.path, {**config, "dataClass": data, "benchmarkPhase": "evaluation",
                                               "directions": signs}, score_frame)
        self.assertEqual(retest["comparisons"], required)
        frame.assign(close=100. + frame.index + x).to_parquet(self.path / "features.parquet", index=False)
        frame.assign(source_row=frame.index, quote_mid=100. + frame.index, quote_bid_size=x,
                     quote_ask_size=8-x).to_parquet(self.path / "decisions.parquet", index=False)
        combined = compare_snapshot(self.path, {**config, "dataClass": "Bar", "factors": [
            {"id": "c", "kind": "candidate", "code": "def factor(df): return df.quote_bid_size"}]}, score_frame)
        gap, depth = combined["comparisons"][-2:]
        self.assertEqual(gap["referenceId"], "control:price-mid-gap")
        self.assertEqual(depth["referenceId"], "control:displayed-imbalance")
        self.assertEqual(depth["status"], "recycled")
        self.assertEqual(depth["coverage"]["factorIds"], ["c", "control:displayed-imbalance"])

    def test_evaluation_cannot_learn_a_direction(self):
        frame = pd.DataFrame({"ts": range(30), "instrument": "A", "price": np.arange(30.) + 1})
        frame.to_parquet(self.path / "features.parquet", index=False)
        frame[["ts", "instrument"]].assign(target=-frame.ts).to_parquet(self.path / "labels.parquet", index=False)
        config = {"evaluationMode": SERIES, "nanLimit": .3, "targetField": "price",
                  "factors": [{"kind": "candidate", "id": "candidate", "code": "def factor(df): return df.price"}]}
        for phase in ("confirmation", "evaluation"):
            result = compare_snapshot(self.path, {**config, "benchmarkPhase": phase}, score_frame)
            for row in result["standalone"]:
                self.assertNotIn("direction", row)
                self.assertNotIn("scores", row)
                if phase == "confirmation":
                    self.assertEqual(row["failure"], "MISSING_DISCOVERY_DIRECTION")
                else:
                    self.assertIn("rawSelectionScores", row)
            self.assertEqual({pair["status"] for pair in result["comparisons"]}, {"unavailable"})


class AdmissionTests(unittest.TestCase):
    def test_zero_unknown_and_hard_limit_and_cancel(self):
        candidate = SimpleNamespace(ids=["a"], steps=[], failure=None)
        pool = Workers(None, 2, None, None, None, None)
        with patch("batch_workers.memory_budget", return_value=(None, None)):
            self.assertEqual(worker_limit(2, [candidate], [1]), 1)
        with patch("batch_workers.memory_budget", return_value=(0, None)):
            self.assertEqual(worker_limit(2, [candidate], [1]), 0)
            with patch("batch_workers.time.sleep") as delay:
                with self.assertRaises(KeyboardInterrupt):
                    pool.run([candidate], [1], [], 0, Mock(side_effect=[None, KeyboardInterrupt]), {})
                delay.assert_called_once()
        with patch("batch_workers.memory_budget", return_value=(0, 1024)):
            pool.run([candidate], [1], [], 0, lambda: None, {})
            self.assertEqual(candidate.failure["failure"], "EVALUATOR_RESOURCE")
            self.assertIn("1024", candidate.failure["detail"])
        self.assertEqual(pool.pool, {})

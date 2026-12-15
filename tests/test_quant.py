from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"quant"))
from bridge import _wall_seconds, return_labels, sandbox_available, score
from causal import compile_factor, FactorSyntax
from factor import evaluate_entry, execute_plan, FactorOutput
from preflight import preflight, snapshot_facts
from score import decision_frames, evaluate

HAS_FACTOR_SANDBOX = sandbox_available()

class Metrics(unittest.TestCase):
    def test_single_stream_history_matches_grouped_results_and_respects_null_and_mixed_keys(self):
        frame = pd.DataFrame({"instrument": "A", "bar_type": "fast", "ts": [2, 1, 2, 3, 4],
                              "close": [11., 9., 12., 10., 14.]})
        plan = compile_factor("def factor(df): return lag(df.close, 1) + rolling_mean(df.close, 2) + pct_change(df.close, 1)")

        def evaluate(data):
            return evaluate_entry(plan["factor"], data, False, "factor")[0]

        expected = evaluate(frame)
        mixed = pd.concat([frame, frame.assign(bar_type="slow")], ignore_index=True)
        np.testing.assert_array_equal(evaluate(mixed), np.tile(expected, 2))
        self.assertTrue(np.isnan(evaluate(frame.assign(bar_type=None))).all())

    def test_percentile_arithmetic_keeps_ties_across_operators_on_shared_cohorts(self):
        frame = pd.DataFrame({"ts": [1] * 5, "left": range(5), "right": range(4, -1, -1)})

        def run(expression):
            plan = compile_factor(f"""def factor(df):
    a = cs_rank(df.left, pct=True) - 0.5
    b = cs_rank(df.right, pct=True)
    s = a + (b - 0.5)
    return {expression}
""")
            return evaluate_entry(plan["factor"], frame, True, "factor")[0]

        result = run("s.where(df.left > 0)")
        self.assertTrue(np.isnan(result[0]))
        self.assertEqual(len(set(result[1:])), 1)
        np.testing.assert_allclose(result[1:], 0.2)
        np.testing.assert_array_equal(run("cs_rank(s * s)"), np.full(5, 3.))
        np.testing.assert_array_equal(run("(a + .5 + b) / 2 > .6"), np.zeros(5))
        np.testing.assert_array_equal(run("cs_rank(-2 * a - 2 * b)"), np.full(5, 3.))
        frame["distinct"] = 1. + np.arange(5) * np.spacing(1.)
        np.testing.assert_array_equal(run("cs_rank(s + df.distinct)"), np.arange(1., 6.))
        extreme = frame.right.rank(pct=True) * 1e308 + 1e308
        np.testing.assert_array_equal(run("(b * 1e308 + 1e308) - (b * 1e308 + 1e308)"), extreme - extreme)
        frame.loc[0, "right"] = np.nan
        unequal = (frame.left.rank(pct=True) - .5) + (frame.right.rank(pct=True) - .5)
        np.testing.assert_array_equal(run("s"), unequal)
        # A different membership mask tomorrow must not change today's ties.
        frame = pd.concat([frame.assign(right=range(4, -1, -1)), frame.assign(ts=2)], ignore_index=True)
        np.testing.assert_array_equal(run("s")[:5], np.full(5, .2))
        frame = pd.concat([pd.DataFrame({"ts": n, "left": range(n), "right": reversed(range(n))})
                           for n in (7, 18, 51)], ignore_index=True)
        np.testing.assert_array_equal(run("cs_rank(.1 * (a - .3) + .1 * b)"), (frame.ts + 1) / 2)

    def test_matched_statistics_rescale_extreme_values_and_share_target_ranks(self):
        from score import _group_statistics
        frame = pd.DataFrame({"a": np.tile([1., 2., 3., 3.], 6), "target": np.arange(24.)})
        frame["b"] = -frame.a * 1e250
        data = frame[["a", "b", "target"]].to_numpy(copy=True)
        (a, b), _ = _group_statistics(data)
        self.assertAlmostEqual(a[0], frame.a.corr(frame.target))
        self.assertAlmostEqual(a[1], frame.a.rank().corr(frame.target.rank()))
        np.testing.assert_allclose(a, [-b[0], -b[1], b[2]])
        data[:, 1] = 0
        self.assertIsNone(_group_statistics(data)[0])

    def test_correlation_is_invariant_to_large_offsets_and_extreme_column_scales(self):
        from score import _group_statistics
        x = np.arange(10_000) % 5
        data = pd.DataFrame({"level": 1e18 + np.spacing(1e18) * x, "target": x})
        for scale in (1., 1e-160, 1e250):
            stats, _ = _group_statistics(np.column_stack((data.level, -x * scale, data.target)))
            np.testing.assert_allclose(np.array(stats)[:, :2], [[1., 1.], [-1., -1.]], atol=1e-14, rtol=0)

    def test_factor_scoring(self):
        rnd=np.random.default_rng(31)
        out=[]
        for t in range(12):
            for i in range(40):
                out.append((t,i,float(i),float(i)+rnd.normal(0,1+t)))
        sample=pd.DataFrame(out,columns=["ts","instrument","factor","target"])
        r=evaluate(sample, evaluation_mode="cross_sectional")
        self.assertGreater(r["scores"]["ic"],0.8)
        self.assertGreater(r["scores"]["rank_ic"],0.8)
        self.assertGreater(r["scores"]["mi"],0)
        self.assertEqual(r["coverage"]["periods"],12)
        small = evaluate(sample[sample.instrument < 5], evaluation_mode="cross_sectional")
        self.assertEqual(small["coverage"]["periods"], 12)
        self.assertTrue(np.isfinite(small["scores"]["rank_ic"]))
        self.assertIsNone(small["scores"]["mi"])
        sample.loc[sample.index[:200],"factor"]=None
        missing = evaluate(sample, evaluation_mode="cross_sectional")
        self.assertEqual(missing["failure"],"MISSING_VALUES")
        self.assertIn("200 missing values in 480 rows", missing["detail"])
        self.assertIn("30.00%", missing["detail"])
        sample.loc[sample.index[:100], "target"] = None
        for mode in ("time_series", "cross_sectional"):
            with self.subTest(mode=mode):
                missing = evaluate(sample, max_nan=0.2, evaluation_mode=mode)
                self.assertEqual(missing["failure"], "MISSING_VALUES")
                self.assertIn("100 missing values in 380 rows", missing["detail"])
                self.assertIn("20.00%", missing["detail"])

    def test_future_label_cannot_bridge_a_gap_or_cross_instrument(self):
        m=60_000_000_000
        frame=pd.DataFrame([(0,"A",100),(0,"B",100),(m,"B",101),(2*m,"A",102),(2*m,"B",103)],columns=["ts","instrument","close"])
        got=return_labels(frame, 1, "close", True).target
        self.assertTrue(np.isnan(got[0]))
        self.assertAlmostEqual(got[1],0.01)

    def test_output_denominator_excludes_rows_without_a_label(self):
        frame = pd.DataFrame({"ts":[1,2,3,4], "instrument":["A","A",None,"A"],
                              "target":[1.,None,3.,4.], "factor":[1.,2.,3.,None]})
        coverage = evaluate(frame, evaluation_mode="cross_sectional")["coverage"]
        self.assertEqual((coverage["scoringRows"], coverage["missing"], coverage["scoredRows"]), (2, 0.5, 1))

    def test_sparse_factor_scores_all_active_labels_and_counts_missing_outputs_separately(self):
        i = np.arange(400)
        rng = np.random.default_rng(17)
        frame = pd.DataFrame({"ts":i, "instrument":"A", "target":rng.normal(size=len(i)),
                              "inputEligible":i % 5 == 0, "abstain":i % 10 != 0})
        frame.attrs["horizonNs"] = 7
        active = frame.inputEligible & ~frame.abstain
        frame["factor"] = (frame.target + rng.normal(size=len(i))).where(active & (i >= 20))
        result = evaluate(frame, evaluation_mode="time_series")
        reference = evaluate(frame[frame.factor.notna()], evaluation_mode="time_series")
        self.assertEqual(result["scores"], reference["scores"])
        counts = {"scoringRows":400, "eligibleRows":80, "abstained":40, "abstentionRate":0.5,
                  "outputMissing":2, "outputMissingRate":0.05, "scoredRows":38, "samples":38}
        self.assertEqual({key:result["coverage"][key] for key in counts}, counts)
        self.assertTrue(result["coverage"]["sufficientSupport"])
        failure = evaluate(frame, max_nan=0.04, evaluation_mode="time_series")
        self.assertEqual(failure["failure"], "MISSING_VALUES")
        self.assertEqual(failure["coverage"]["outputMissingRate"], 0.05)

    def test_overlapping_forward_returns_do_not_count_as_independent_active_support(self):
        i = np.arange(200)
        temporal = pd.DataFrame({"ts":i, "instrument":"A", "factor":i.astype(float), "target":-i})
        temporal["abstain"] = i >= 25
        temporal.loc[temporal.abstain, "factor"] = np.nan
        panel = pd.DataFrame([(t, a, float(a), -a) for t in range(6) for a in range(8)],
                             columns=["ts", "instrument", "factor", "target"])
        for sample, mode, enough in [(temporal, "time_series", 2), (panel, "cross_sectional", 5)]:
            with self.subTest(mode=mode):
                sample.attrs["horizonNs"] = 30
                burst = evaluate(sample, evaluation_mode=mode)
                self.assertAlmostEqual(burst["scores"]["rank_ic"], -1)
                self.assertEqual(burst["coverage"]["independentBlocks"], 1)
                self.assertFalse(burst["coverage"]["sufficientSupport"])
                spaced = evaluate(sample.assign(ts=sample.ts * 30), evaluation_mode=mode)
                self.assertGreaterEqual(spaced["coverage"]["independentBlocks"], enough)
                self.assertTrue(spaced["coverage"]["sufficientSupport"])
                self.assertEqual(spaced["coverage"]["supportedDirection"], -1)

    def test_positive_mean_cannot_outvote_most_independent_blocks_or_instruments(self):
        x = np.arange(10, dtype=float)
        weak_inverse = np.roll(x, 3)
        signal = np.concatenate([x, x, weak_inverse, weak_inverse, weak_inverse])
        panel = pd.DataFrame({"ts":np.repeat(np.arange(5), 10), "instrument":np.tile(x, 5),
                              "factor":signal, "target":np.tile(x, 5)})
        series = panel.assign(ts=np.arange(50), instrument="A")
        assets = pd.concat([series.assign(instrument=k, factor=np.tile(values, 5))
                            for k, values in [("A", x), ("B", weak_inverse), ("C", weak_inverse)]])
        for sample, mode in [(panel, "cross_sectional"), (series, "time_series"), (assets, "time_series")]:
            with self.subTest(mode=mode, rows=len(sample)):
                result = evaluate(sample, evaluation_mode=mode)
                self.assertGreater(result["scores"]["rank_ic"], 0)
                self.assertTrue(result["coverage"]["sufficientSupport"])
                self.assertEqual(result["coverage"]["supportedDirection"], -1)

    def test_possible_outputs_must_still_have_enough_pairs_in_each_scoring_group(self):
        frame = pd.DataFrame([(t,i,float(i+t)) for t in range(5) for i in range(5)],
                             columns=["ts","instrument","target"])
        unavailable = frame.ts == frame.instrument
        missing = unavailable | (frame.ts == (frame.instrument + 1) % 5)
        for mode in ("time_series", "cross_sectional"):
            with self.subTest(mode=mode):
                estimate = evaluate(frame.assign(inputEligible=~unavailable), evaluation_mode=mode, inputs={"minHistory":2})
                self.assertEqual(estimate["failure"], "INSUFFICIENT_INPUT_COVERAGE")
                self.assertEqual(estimate["coverage"]["eligibleRows"], 20)
                result = evaluate(frame.assign(factor=frame.target.mask(missing), abstain=unavailable), evaluation_mode=mode)
                self.assertEqual(result["failure"], "INSUFFICIENT_SIGNAL_COVERAGE")
                self.assertEqual(result["coverage"]["abstained"], 5)
                self.assertEqual(result["coverage"]["outputMissing"], 5)
                for flags, expected in [(False, "MISSING_VALUES"), (unavailable, "INSUFFICIENT_SIGNAL_COVERAGE")]:
                    too_few = evaluate(frame.assign(factor=frame.target.mask(unavailable), abstain=flags), evaluation_mode=mode)
                    self.assertEqual(too_few["failure"], expected)
                    self.assertEqual(too_few["coverage"]["missing"], 0.2)
                self.assertIn("scores", evaluate(frame.assign(factor=frame.target), evaluation_mode=mode))
                constant = evaluate(frame.assign(factor=1.0), evaluation_mode=mode)
                self.assertNotEqual(constant["failure"], "MISSING_VALUES")

    def test_degenerate_sections_are_not_scores(self):
        frame=pd.DataFrame({"ts":[0]*5,"instrument":list("ABCDE"),"factor":[1]*5,"target":[1,2,3,4,5]})
        self.assertEqual(evaluate(frame, evaluation_mode="cross_sectional")["failure"],"INSUFFICIENT_CROSS_SECTIONS")

    def test_simultaneous_observations_do_not_inflate_cross_section_support(self):
        frame=pd.DataFrame([(ts,"BTC",float(i),float(i)) for ts in range(8) for i in range(24)],
                           columns=["ts","instrument","factor","target"])
        result=evaluate(frame, evaluation_mode="cross_sectional")
        self.assertEqual(result["failure"],"INSUFFICIENT_CROSS_SECTIONS")
        self.assertEqual(result["coverage"]["periods"],0)
        self.assertEqual(result["coverage"]["miPeriods"],0)

    def test_metrics_give_each_instrument_one_paired_vote_per_timestamp(self):
        frame=pd.DataFrame([(ts,i,float(i),float(i)/10) for ts in range(6) for i in range(20)],
                           columns=["ts","instrument","factor","target"])
        extra=pd.DataFrame([(ts,3,40.0,-1.0) for ts in range(6)],columns=frame.columns)
        repeated=pd.concat([frame,extra],ignore_index=True)
        expected=frame.copy()
        expected.loc[frame.instrument==3,["factor","target"]]=[21.5,-0.35]
        repeated, expected = (evaluate(f, evaluation_mode="cross_sectional") for f in (repeated, expected))
        self.assertEqual(repeated["scores"], expected["scores"])
        self.assertEqual(repeated["coverage"]["samples"], expected["coverage"]["samples"])
        self.assertEqual(repeated["coverage"]["scoringRows"], 126)

    def test_time_series_scores_each_instrument_on_its_own_events(self):
        rng = np.random.default_rng(31)
        rows = []
        for offset, (asset, size, direction) in enumerate([("A", 73, 1), ("B", 27, -1)]):
            for i in range(size):
                x = rng.normal()
                rows.append((2 * i + offset, asset, x, direction * x + rng.normal(scale=0.6)))
        frame = pd.DataFrame(rows, columns=["ts", "instrument", "factor", "target"])

        def temporal(rows):
            return evaluate(rows, evaluation_mode="time_series")

        a, b = [temporal(group)["scores"] for _, group in frame.groupby("instrument")]
        self.assertGreater(a["rank_ic"], 0.5)
        self.assertLess(b["rank_ic"], -0.5)
        pooled = temporal(frame)
        self.assertEqual(pooled["coverage"]["samples"], 100)
        for metric in a:
            self.assertAlmostEqual(pooled["scores"][metric], (a[metric] + b[metric]) / 2)
        short = temporal(frame.head(8))["scores"]
        self.assertTrue(np.isfinite(short["rank_ic"]))
        for metric in ("mi", "icir", "rank_icir"):
            self.assertIsNone(short[metric])
        self.assertEqual(temporal(frame.head(4))["failure"], "INSUFFICIENT_TIME_SERIES")
        simultaneous = temporal(frame.head(20).assign(ts=0))
        self.assertEqual(simultaneous["coverage"]["samples"], 20)
        self.assertEqual(simultaneous["coverage"]["irWindows"], 1)
        self.assertIsNone(simultaneous["scores"]["icir"])

    def test_decision_uses_received_quotes_at_both_ends_of_its_horizon(self):
        s = 1_000_000_000
        t = 1_800_000_000 * s
        events = pd.DataFrame([(t-s, "B"), (t-s, "C"), (t-s, "D"), (t, "A"), (t, "A"), (t+1, "A")],
                              columns=["ts", "instrument"])
        horizon = 60 * s
        ticks = [("A", -2*s, -2*s, 80), ("A", -2*s, -2*s, 100),
                 ("A", horizon - s//2, horizon - s//2, 120), ("A", horizon+1, horizon-1, 999),
                 ("B", -5*s, -5*s, 200), ("B", 1, -1, 999), ("B", 54*s, 54*s, 100),
                 ("C", -s, -6*s, 90), ("D", -6*s, -6*s, 90)]
        quotes = pd.DataFrame([(t + received, asset, t + exchange, mid - 1, mid + 1)
                               for asset, received, exchange, mid in ticks],
                              columns=["ts", "instrument", "ts_event", "bid_price", "ask_price"])
        quotes["bid_size"] = quotes.index
        quotes["ask_size"] = quotes.index + 10
        panel, labels = decision_frames(events, quotes, t, t + 61*s, 1, 60, 5)
        current = panel[panel.ts == t].set_index("instrument")
        self.assertEqual(current.index.tolist(), ["A", "B"])
        self.assertEqual(current.quote_mid.tolist(), [100, 200])
        self.assertEqual(current.quote_bid_size.tolist(), [1, 4])
        self.assertEqual(current.quote_ask_size.tolist(), [11, 14])
        self.assertEqual(current.loc["A", "source_row"], 4)
        self.assertNotIn("target", panel)
        self.assertNotIn("askToBidTarget", panel)
        self.assertNotIn("targetLocked", panel)
        self.assertNotIn("exitBid", panel)
        self.assertNotIn("exitAsk", panel)
        self.assertEqual(labels.loc[labels.ts.eq(t) & labels.instrument.eq("A"), ["exitBid", "exitAsk"]].values.tolist(),
                         [[119, 121]])
        quoted = labels[labels.ts == t].set_index("instrument").askToBidTarget
        self.assertAlmostEqual(quoted["A"], 119 / 101 - 1)
        self.assertTrue(np.isnan(quoted["B"]))
        returns = labels[labels.ts == t].set_index("instrument").target
        self.assertAlmostEqual(returns["A"], 0.2)
        self.assertTrue(np.isnan(returns["B"]))

class CandidateRunner(unittest.TestCase):
    def test_abstention_contract_and_causality(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            features = pd.DataFrame({"ts": [1, 1, 2, 3], "instrument": ["A"] * 4, "price": [1., 2., 3., 4.]})
            native = path / "features.parquet"
            features.to_parquet(native, index=False)
            for value, flag, error in [
                ("df.price.where(df.price > 2)", "df.price == 1", None),
                ("df.price.astype(object).where(df.price > 2, pd.NA)", "df.price == 1", None),
                ("df.price", "df.price == 1", "ABSTAIN_VALUE"),
                ("df.price", "0", "ABSTAIN_TYPE"),
                ("df.price", "(df.price > 0).astype('boolean').mask(df.price == 1)", "ABSTAIN_TYPE"),
            ]:
                with self.subTest(flag=flag, error=error):
                    plan = compile_factor(f"import pandas as pd\ndef factor(df):\n    return df.assign(factor={value}, abstain={flag})[['factor', 'abstain']]")
                    if error:
                        with self.assertRaisesRegex(FactorOutput, "factor: " + error):
                            execute_plan(plan, native)
                    else:
                        values, flags = execute_plan(plan, native)
                        np.testing.assert_equal(values, [np.nan, np.nan, 3., 4.])
                        np.testing.assert_equal(flags, [True, False, False, False])

            decisions = features[["ts", "instrument"]].assign(source_row=range(len(features)))
            decisions.to_parquet(path / "decisions.parquet", index=False)
            plan = compile_factor("def event_signal(df):\n    return df.assign(factor=df.price, abstain=False)[['factor', 'abstain']]\n"
                                  "def factor(df):\n    return df.event_signal")
            with self.assertRaisesRegex(FactorOutput, "event_signal: OUTPUT_ALIGNMENT_TYPE"):
                execute_plan(plan, native, path / "decisions.parquet")

    def test_no_native_labels_ends_the_candidate_before_repair(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            labels = pd.DataFrame({"ts":[0,1], "instrument":["A","A"], "target":[np.nan,np.nan]})
            labels.to_parquet(path / "labels.parquet", index=False)
            result = score(path, "def factor(df): return df.absent", 0.3, "time_series")
            self.assertEqual(result["failure"], "INSUFFICIENT_TIME_SERIES")
            self.assertIn("forward return", result["detail"])
            self.assertEqual(result["coverage"]["scoringRows"], 0)

    def test_declared_history_and_freshness_are_checked_on_the_decision_clock(self):
        t, s = 1_800_000_000_000_000_000, 1_000_000_000
        events = [(0,"A",0), (0,"B",0), (1,"A",0), (1,"B",1),
                  (2,"A",2), (2,"A",2), (2,"B",2.25), (3,"A",3)]
        native = pd.DataFrame([(t+int(ts*s), asset, t+int(event*s), 1) for ts, asset, event in events],
                              columns=["ts","instrument","ts_event","price"])
        decisions = [(0.5,"A",0), (1.5,"A",2), (1.5,"B",3), (2,"A",5),
                     (2,"B",6), (2.8,"A",5), (3.25,"A",7), (3.5,"A",7)]
        panel = pd.DataFrame([(t+int(ts*s), asset, row) for ts, asset, row in decisions],
                             columns=["ts","instrument","source_row"])
        with tempfile.TemporaryDirectory() as tmp, patch("bridge._run_factor", side_effect=AssertionError("infeasible")):
            path = Path(tmp)
            native.to_parquet(path / "features.parquet", index=False)
            panel.to_parquet(path / "decisions.parquet", index=False)
            panel.drop(columns="source_row").assign(target=1.).to_parquet(path / "decision_labels.parquet", index=False)
            for inputs, feasible in [({"fields":["price"], "minHistory":2, "windowSeconds":1.25, "maxAgeSeconds":0.75}, 2),
                                     ({"fields":["absent"]}, 0)]:
                with self.subTest(inputs=inputs):
                    source = "def factor(df): return df.price"
                    result = score(path, source, 0.3, "cross_sectional", inputs)
                    self.assertEqual(preflight(path, source, 0.3, "cross_sectional", inputs), result)
                    self.assertEqual(preflight(path, "def factor(", 0.3, "cross_sectional", inputs), result)
                    self.assertEqual(result["failure"], "INSUFFICIENT_CROSS_SECTIONS")
                    self.assertEqual(result["coverage"], {"decisionRows":8, "decisionLabelRows":8, "scoringRows":8,
                        "periods":0, "miPeriods":0, "samples":0,
                        "eligibleRows":feasible, "inputUnavailable":8-feasible, "abstained":None,
                        "outputMissing":None, "scoredRows":0, "missing":None})

    @unittest.skipUnless(HAS_FACTOR_SANDBOX, "the local Bubblewrap factor worker is unavailable")
    def test_input_absence_abstention_and_missing_output_share_the_original_denominator(self):
        index = np.arange(21)
        native = pd.DataFrame({"ts":index, "instrument":"A", "bar_type":index % 2, "value":index.astype(float),
                               "required":np.where(index == 6, np.nan, 1.), "quiet":np.isin(index, [0,2,3]),
                               "broken":np.isin(index, [4,20])})
        labels = native[["ts","instrument","bar_type"]].assign(target=np.where(index == 20, np.nan, index))
        source = """def factor(df):
    import pandas as pd
    return pd.DataFrame({"factor":df.value.mask(df.quiet | df.broken), "abstain":df.quiet})
"""
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            native.to_parquet(path / "features.parquet", index=False)
            labels.to_parquet(path / "labels.parquet", index=False)
            inputs = {"fields":["required"], "minHistory":2}
            self.assertIn("plan", preflight(path, source, 0.24, "time_series", inputs))
            facts = snapshot_facts(native, [("time_series", labels)])
            self.assertNotIn("required", facts["completeFields"])
            self.assertIn("plan", preflight(path, source, 0.03, "time_series", {"fields":["required"]}, facts))
            requirements = {"fields":["value"], "minHistory":20}
            expected = score(path, source, 0.03, "time_series", requirements)
            self.assertEqual(expected["failure"], "INSUFFICIENT_INPUT_COVERAGE")
            self.assertEqual(preflight(path, source, 0.03, "time_series", requirements, facts), expected)
            for limit, failure in [(0.30, None), (0.067, None), (0.06, "MISSING_VALUES")]:
                with self.subTest(limit=limit):
                    result = score(path, source, limit, "time_series", inputs)
                    self.assertEqual(result.get("failure"), failure, result)
                    self.assertEqual(result["coverage"]["factorRuntime"], "causal-v8")
                    self.assertEqual("scores" in result, failure is None)
                    counts = {"scoringRows":20, "eligibleRows":17, "inputUnavailable":3, "abstained":2,
                              "outputMissing":1, "scoredRows":14, "missing":0.3}
                    self.assertEqual({k:result["coverage"][k] for k in counts}, counts)
                    if failure is None:
                        self.assertEqual(result["coverage"]["samples"], 14)

    def test_static_code_failures_identify_the_required_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            for source, code, cause in [
                ("def factor(df)\n    pass", "FACTOR_INPUT", "line 1"),
                ("return 1\ndef factor(df): pass", "FACTOR_INPUT", "outside function"),
                ("def signal(df): pass", "FACTOR_ENTRY", "factor(df)"),
                ("def factor(df):\n    return df.close.shift(-1)", "LOOKAHEAD", "negative lag"),
            ]:
                with self.subTest(code=code):
                    failure = preflight(Path(tmp), source, 0.3, "time_series")
                    self.assertEqual(failure["failure"], code)
                    self.assertIn(cause, failure["detail"])

    def test_clean_preflight_never_executes_source_or_requires_scoring_dependencies(self):
        worker = Path(__file__).resolve().parents[1] / "quant" / "preflight.py"
        code = "def factor(df): return df.price"
        with tempfile.TemporaryDirectory() as tmp:
            for declaration in [{}, {"inputs":{"fields":["price"]}, "preflightFacts":{
                    "supportedModes":["time_series"], "completeFields":["price","size"]}}]:
                result = subprocess.run([sys.executable, "-IS", worker, tmp], text=True, capture_output=True,
                                        input=json.dumps({"code":code, "evaluationMode":"time_series", "nanLimit":0.3, **declaration}))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout)["plan"]["nativeFields"], ["price"])

    def test_workload_wall_time_only_scales_below_one_cpu(self):
        for config, seconds in [("max 100000", 37), ("200000 100000", 37), ("61000 100000", 61)]:
            with self.subTest(config=config), patch.object(Path, "read_text", return_value=config):
                self.assertEqual(_wall_seconds(37), seconds)
        with patch.object(Path, "read_text", side_effect=FileNotFoundError):
            self.assertEqual(_wall_seconds(37), 37)

    def test_workload_timeout_is_an_evaluator_failure(self):
        timeout = subprocess.TimeoutExpired("trusted factor", 31)
        with tempfile.TemporaryDirectory() as tmp, patch("bridge._run_factor", side_effect=timeout):
            data = Path(tmp)
            frame = pd.DataFrame({"ts":range(5), "instrument":"A", "price":range(5)})
            frame.to_parquet(data / "features.parquet")
            frame.rename(columns={"price":"target"}).to_parquet(data / "labels.parquet")
            result = score(data, "def factor(df): return df.price", 0.3, "time_series")
            self.assertEqual(result["failure"], "EVALUATOR_TIMEOUT")
            self.assertIn(f"{_wall_seconds(31)}-second", result["detail"])

    @unittest.skipUnless(HAS_FACTOR_SANDBOX, "the local Bubblewrap factor worker is unavailable")
    def test_isolated_runtime_reports_source_errors_without_raw_feature_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            frame = pd.DataFrame({"ts":range(5), "instrument":"A", "close":np.arange(5.),
                                  "field":"private feature value"})
            frame.to_parquet(path / "features.parquet", index=False)
            frame[["ts","instrument"]].assign(target=frame.close).to_parquet(path / "labels.parquet", index=False)
            for body, code, cause in [
                ("return df.absent", "FACTOR_RUNTIME", "KeyError at factor line 2"),
                ("return df.close.reset_index(drop=True)", "OUTPUT_ALIGNMENT", "MultiIndex"),
                ("return df.close * df.close.mean()", "LOOKAHEAD", "Whole-window"),
                ("print('extra output')\n    return df.close", "UNSUPPORTED_FACTOR", "Arbitrary Python"),
                ("import os\n    return df.close", "UNSUPPORTED_FACTOR", "Arbitrary Python"),
            ]:
                with self.subTest(body=body):
                    result = score(path, "def factor(df):\n    " + body, 0.3, "time_series")
                    self.assertEqual(result["failure"], code)
                    self.assertIn(cause, result["detail"])
                    self.assertNotIn("private feature value", result["detail"])
            (path / "features.parquet").write_bytes(b"damaged snapshot")
            with self.assertRaisesRegex(RuntimeError, "QUANT_WORKER_FAILED"):
                score(path, "def factor(df): return df.close", 0.3, "time_series")

    def test_future_data_is_unavailable_to_source_and_cannot_change_prior_events(self):
        for expression in ["df.close.shift(-1)", "df.close.rolling(5, center=True).mean()", "df.close.mean()",
                           "df.close.iloc[-1]", "open('/work/features.parquet').read()", "pd.read_parquet('/held-out')",
                           "df[df.ts > 1]", "df.close.rank()", "pd.DataFrame({'factor': df.close, 'abstain': False, **extras})"]:
            with self.subTest(expression=expression), self.assertRaises(FactorSyntax):
                compile_factor("def factor(df): return " + expression)
        with tempfile.TemporaryDirectory() as tmp:
            data = Path(tmp) / "features.parquet"
            frame = pd.DataFrame({"ts": [3, 4, 4, 8, 12], "ts_event": [2, 4, 1, 7, 3],
                                  "instrument": ["A"] * 5, "close": [2., 4., 5., 3., 100.]})
            plan = compile_factor("def factor(df): return rolling_mean(df.close, 2)")
            for n, future in ((4, 3.), (5, 300.)):
                changed = frame.iloc[:n].copy()
                changed.loc[changed.ts > 4, "close"] = future
                changed.to_parquet(data, row_group_size=2, index=False)
                values, _ = execute_plan(plan, data)
                np.testing.assert_equal(values[:3], [np.nan, 3., 4.5])
            base = 1_800_000_000_000_000_000
            frame.assign(ts_init=base + frame.ts).to_parquet(data, index=False)
            values, _ = execute_plan(compile_factor(f"def factor(df): return df.ts_init - {base}"), data)
            np.testing.assert_equal(values, frame.ts)


    def test_shared_operator_reference_examples_compile_and_run(self):
        guide = (Path(__file__).resolve().parents[1] / "skills/cogalpha/causal-operators.md").read_text()
        time_series, cross_sectional = [block.split("\n```", 1)[0] for block in guide.split("```python\n")[1:]]
        frame = pd.DataFrame({"ts": [1, 1, 1, 4, 7, 8],
                              "instrument": ["A", "A", "B", "A", "A", "A"],
                              "bar_type": ["fast", "slow", "fast", "fast", "fast", "fast"],
                              "price": [1., 10., 2., np.e, 0., np.e**2]})
        with tempfile.TemporaryDirectory() as tmp:
            features, decisions = Path(tmp) / "features.parquet", Path(tmp) / "decisions.parquet"
            frame.to_parquet(features, index=False)
            values, flags = execute_plan(compile_factor(time_series), features)
            self.assertIsNone(flags)
            np.testing.assert_allclose(values, [np.nan, np.nan, np.nan, .5, np.nan, .5], atol=1e-14)
            pd.DataFrame({"ts": [1, 1, 7, 7], "instrument": ["A", "B", "A", "B"],
                          "source_row": [0, 2, 4, 2]}).to_parquet(decisions, index=False)
            values, _ = execute_plan(compile_factor(cross_sectional), features, decisions)
            np.testing.assert_allclose(values, [1., .5, 1., .5])
            for expr, expected in [
                    ("cs_sum(df.price)", [3, 3, 2, 2]),
                    ("cs_mean(df.price)", [1.5, 1.5, 1, 1]),
                    ("cs_sum(df.price > 0)", [2, 2, 1, 1]),
                    ("cs_count(df.price.where(df.price > 0))", [2, 2, 1, 1]),
                    ("cs_sum(df.price.where(df.price == 1))", [1, 1, np.nan, np.nan]),
                    ("cs_count(df.price.where(df.price == 1))", [1, 1, 0, 0])]:
                with self.subTest(expr=expr):
                    plan = compile_factor("def factor(df): return " + expr)
                    values, _ = execute_plan(plan, features, decisions)
                    np.testing.assert_equal(values, expected)
            plan = compile_factor("def factor(df): return cs_mean(df.price)")
            values, _ = execute_plan(plan, features, decisions, np.array([True, False, True, True]))
            np.testing.assert_equal(values, [1, np.nan, 1, 1])
            with self.assertRaisesRegex(FactorOutput, "CROSS_SECTION_ONLY"):
                execute_plan(compile_factor("def factor(df): return cs_rank(df.price)"), features)
            with np.errstate(divide="ignore"), self.assertRaisesRegex(FactorOutput, "NON_FINITE"):
                execute_plan(compile_factor("def factor(df): return log(df.price)"), features)
            values, _ = execute_plan(compile_factor("def factor(df): return rolling_std(df.price, 2)"), features)
            self.assertAlmostEqual(values[3], (np.e - 1.) / np.sqrt(2))
        for expr in ('rolling_mean(df.price, "60s")', "rolling_mean(df.price, df.price)",
                     "rolling_mean(df.price, 0)", "rolling_mean(df.price, 3, 4)",
                     "cs_sum(df.price, pct=True)", "df.price.cs_mean()", "cs_count(df.price, 2)",
                     "df.price.rolling(3).quantile(.5)", "df.price.ewm(span=3).mean()"):
            with self.subTest(expr=expr), self.assertRaises(FactorSyntax):
                compile_factor("def factor(df): return " + expr)

    def test_prompt_sparse_factor_example_distinguishes_unknown_from_observed_exclusion(self):
        prompt = (Path(__file__).resolve().parents[1] / "src" / "driver.ts").read_text()
        example = prompt.split("const sparseFactorExample=`", 1)[1].split("`;", 1)[0]
        plan = compile_factor(example)
        # Missing first close on A, infinity on a later row, a known exclusion
        # despite missing price, and separate receipt counters for mixed streams.
        frame = pd.DataFrame({
            "ts": [1, 1, 1, 2, 2, 3, 4, 5, 6, 7],
            "instrument": ["A", "A", "B", "A", "B", "A", "A", "A", "A", "A"],
            "bar_type": ["fast", "slow", "fast", "fast", "fast", "fast", "fast", "fast", "fast", "fast"],
            "close": [np.nan, 30., 10., 2., 11., np.nan, np.inf, 3., 4., 5.],
            "volume": [1., 1., 1., 1., 1., 0., 1., 1., np.nan, 1.],
        })
        with tempfile.TemporaryDirectory() as tmp:
            features = Path(tmp) / "features.parquet"
            frame.to_parquet(features, row_group_size=2, index=False)
            values, flags = execute_plan(plan, features)
        np.testing.assert_equal(values, [np.nan, np.nan, np.nan, np.nan, 1.,
                                         np.nan, np.nan, np.nan, np.nan, 1.])
        np.testing.assert_equal(flags, [True, True, True, False, False,
                                        True, False, False, False, False])


    def test_factor_cannot_merge_native_frequencies_into_one_history(self):
        with self.assertRaisesRegex(FactorSyntax, "instrument and bar type"):
            compile_factor("def factor(df): return df.close.groupby(level='instrument').shift(1)")

    def test_local_minute_uses_the_active_clock_across_daylight_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            events, panel = Path(tmp) / "events.parquet", Path(tmp) / "decisions.parquet"
            times = [pd.Timestamp(t, tz="UTC").value for t in ("2025-03-07 20:00", "2025-03-10 19:00")]
            frame = pd.DataFrame({"ts": times, "instrument": "A"})
            frame.assign(ts=frame.ts - 1).to_parquet(events, index=False)
            frame.assign(source_row=[0, 1]).to_parquet(panel, index=False)
            plan = compile_factor('def factor(df): return local_minute("America/New_York")')
            np.testing.assert_equal(execute_plan(plan, events)[0], [899, 899])
            np.testing.assert_equal(execute_plan(plan, events, panel)[0], [900, 900])
        for zone in ('"Unknown/Zone"', 'df.instrument', '2'):
            with self.assertRaises(FactorSyntax):
                compile_factor(f"def factor(df): return local_minute({zone})")

    def test_elapsed_lag_uses_exact_endpoints_across_missing_rows_and_ties(self):
        start = 1_800_000_000_000_000_001
        frame = pd.DataFrame({"ts": start + np.array([0, 0, 0, 2, 3, 3]) * 1_000_000_000,
                              "instrument": list("ABAABA"), "price": [1., 4., 2., 8., 3., 5.]})
        frame["ts_event"] = frame.ts - 1
        def apply(expression, data=frame, panel=True):
            plan = compile_factor("def factor(df): return " + expression)
            return evaluate_entry(plan["factor"], data, panel, "factor")[0]
        expected = [np.nan] * 4 + [4., 2.]
        np.testing.assert_equal(apply("lag_seconds(df.price, 3)"), expected)
        np.testing.assert_equal(apply("df.ts - lag_seconds(df.ts_event, 3)"), [np.nan]*4 + [3_000_000_001.]*2)
        bars = frame.assign(bar_type=["x", "y", "x", "x", "x", "x"])
        np.testing.assert_equal(apply("lag_seconds(df.price, 3)", bars, False), [np.nan]*5 + [2.])
        self.assertTrue(np.isnan(apply("lag_seconds(df.price, 4)")).all())
        for arg in ("0", "-2", "1.5", "df.ts", "True"):
            with self.assertRaises(FactorSyntax):
                apply(f"lag_seconds(df.price, {arg})")

    def test_nanosecond_lags_survive_warmup_and_panel_alignment(self):
        base = 1_800_000_000_000_000_000
        frame = pd.DataFrame({"ts": [base, base + 1, base + 3], "instrument": ["A", "B", "A"]})
        with tempfile.TemporaryDirectory() as tmp:
            events, panel = Path(tmp) / "events.parquet", Path(tmp) / "decisions.parquet"
            frame.assign(ts_event=frame.ts).to_parquet(events, index=False)
            frame.assign(source_row=[0, 1, 2]).to_parquet(panel, index=False)
            plan = compile_factor("def factor(df): return df.ts - lag(df.ts_event, 1)")
            np.testing.assert_equal(execute_plan(plan, events)[0], [np.nan, np.nan, 3.])
            plan = compile_factor("def event_signal_prev(e): return lag(e.ts_event, 1)\n"
                                  "def factor(df): return df.ts - df.event_signal_prev")
            np.testing.assert_equal(execute_plan(plan, events, panel)[0], [np.nan, np.nan, 3.])
            plan = compile_factor("def factor(df):\n"
                                  "    prev = lag(df.ts, 1)\n"
                                  "    return where(isfinite(prev), df.ts - prev, -1)")
            np.testing.assert_equal(execute_plan(plan, events, panel)[0], [-1., -1., 3.])

    def test_cross_rank_uses_all_native_events_and_checks_both_stages(self):
        s = 1_000_000_000
        frame = pd.DataFrame([((10 * period + offset) * s, asset, amount) for period in range(4)
                              for offset, asset, amount in [(1, "A", 3.0), (2, "B", 4.0), (5, "A", 3.0)]],
                             columns=["ts", "instrument", "amount"])
        quotes = frame.assign(ts_event=frame.ts, bid_price=99.0, ask_price=101.0)
        panel, _ = decision_frames(frame, quotes, 0, 41*s, 1, 10, 10)
        cumulate = "cumsum(df.amount)"
        rank = "cs_rank(df.event_signal)"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            frame.to_parquet(path / "events.parquet", index=False)
            panel.to_parquet(path / "decisions.parquet", index=False)
            plan = compile_factor(f"def event_signal(df): return {cumulate}\ndef factor(df): return {rank}")
            features, decisions = path / "events.parquet", path / "decisions.parquet"
            values, _ = execute_plan(plan, features, decisions)
            np.testing.assert_equal(values, [2., 1.] * 4)
            eligible = panel.instrument.eq("A").to_numpy()
            values, _ = execute_plan(plan, features, decisions, eligible)
            np.testing.assert_equal(values[eligible], np.ones(4))
            self.assertTrue(np.isnan(values[~eligible]).all())
            source = ("def event_signal_sum(e): return cumsum(e.amount)\n"
                      "def event_signal_mean(e): return rolling_mean(e.amount, 2, 1)\n"
                      "def factor(df): return cs_rank(df.event_signal_sum) * df.event_signal_mean")
            plan = compile_factor(source)
            np.testing.assert_equal(execute_plan(plan, features, decisions)[0], [6., 4.] * 4)
            np.testing.assert_equal(execute_plan(plan, features, decisions, eligible)[0], [3., np.nan] * 4)
            frame.assign(event_signal_sum=8.).to_parquet(features, index=False)
            with self.assertRaisesRegex(FactorOutput, "event_signal_sum: EVENT_FIELD_CONFLICT"):
                execute_plan(plan, features, decisions)
            native = compile_factor("def factor(df): return df.event_signal_sum")
            np.testing.assert_equal(execute_plan(native, features, decisions)[0], np.full(8, 8.))
            for expression in ("def event_signal(df): return df.amount.shift(-1)\ndef factor(df): return df.event_signal",
                               source.replace("cumsum(e.amount)", "lag(e.amount, -1)"),
                               "def factor(df): return lag(df.amount, -1)"):
                with self.assertRaisesRegex(FactorSyntax, "negative lag"):
                    compile_factor(expression)

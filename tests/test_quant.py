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
from bridge import make_labels, sandbox_available, score
from preflight import preflight, snapshot_facts
from score import decision_frames, evaluate

HAS_FACTOR_SANDBOX = sandbox_available()

class Metrics(unittest.TestCase):
    def test_factor_scoring(self):
        rnd=np.random.default_rng(31)
        out=[]
        for t in range(12):
            for i in range(40):
                out.append((t,i,float(i),float(i)+rnd.normal(0,1+t)))
        sample=pd.DataFrame(out,columns=["ts","instrument","factor","target"])
        r=evaluate(sample)
        self.assertGreater(r["scores"]["ic"],0.8)
        self.assertGreater(r["scores"]["rank_ic"],0.8)
        self.assertGreater(r["scores"]["mi"],0)
        self.assertEqual(r["coverage"]["periods"],12)
        small = evaluate(sample[sample.instrument < 5], evaluation_mode="cross_sectional")
        self.assertEqual(small["coverage"]["periods"], 12)
        self.assertTrue(np.isfinite(small["scores"]["rank_ic"]))
        self.assertIsNone(small["scores"]["mi"])
        sample.loc[sample.index[:200],"factor"]=None
        missing = evaluate(sample)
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
        got=make_labels(frame,2).target
        self.assertTrue(np.isnan(got[0]))
        self.assertAlmostEqual(got[1],0.03)

    def test_legacy_output_denominator_includes_rows_without_a_label(self):
        frame = pd.DataFrame({"ts":[1,2,3,4], "instrument":["A","A",None,"A"],
                              "target":[1.,None,3.,4.], "factor":[1.,2.,3.,None]})
        coverage = evaluate(frame)["coverage"]
        self.assertEqual((coverage["scoringRows"], coverage["missing"], coverage["scoredRows"]), (4, 0.25, 1))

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
        self.assertEqual(evaluate(frame)["failure"],"INSUFFICIENT_CROSS_SECTIONS")

    def test_simultaneous_observations_do_not_inflate_cross_section_support(self):
        frame=pd.DataFrame([(ts,"BTC",float(i),float(i)) for ts in range(8) for i in range(24)],
                           columns=["ts","instrument","factor","target"])
        result=evaluate(frame)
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
        repeated, expected = evaluate(repeated), evaluate(expected)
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
        panel, labels = decision_frames(events, quotes, t, t + 61*s, 1, 60, 5)
        current = panel[panel.ts == t].set_index("instrument")
        self.assertEqual(current.index.tolist(), ["A", "B"])
        self.assertEqual(current.quote_mid.tolist(), [100, 200])
        self.assertEqual(current.loc["A", "source_row"], 4)
        self.assertNotIn("target", panel)
        returns = labels[labels.ts == t].set_index("instrument").target
        self.assertAlmostEqual(returns["A"], 0.2)
        self.assertTrue(np.isnan(returns["B"]))

class CandidateRunner(unittest.TestCase):
    def test_abstention_contract_and_causality(self):
        worker = Path(__file__).resolve().parents[1] / "quant" / "factor.py"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            features = pd.DataFrame({"ts": [1, 1, 2, 3], "instrument": ["A"] * 4, "price": [1., 2., 3., 4.]})
            features.to_parquet(path / "features.parquet", index=False)
            source = path / "source.py"
            command = [sys.executable, worker, source, path / "features.parquet"]
            for value, flag, error in [
                ("df.price.where(df.price > 2)", "df.price == 1", None),
                ("df.price.astype(object).where(df.price > 2, pd.NA)", "df.price == 1", None),
                ("df.price", "df.price == 1", "ABSTAIN_VALUE"),
                ("df.price", "0", "ABSTAIN_TYPE"),
                ("df.price", "(df.price > 0).astype('boolean').mask(df.price == 1)", "ABSTAIN_TYPE"),
                ("float('nan')", "df.price.iloc[-1] == 4", "LOOKAHEAD_PREFIX"),
                ("float('nan')", "df.price.max() % 1 != 0", "LOOKAHEAD_PERTURBATION"),
            ]:
                with self.subTest(flag=flag, error=error):
                    source.write_text(f"import pandas as pd\ndef factor(df):\n    return df.assign(factor={value}, abstain={flag})[['factor', 'abstain']]")
                    result = subprocess.run(command, capture_output=True, text=True)
                    if error:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("factor: " + error, result.stderr)
                    else:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(json.loads(result.stdout), {"values": [None, None, 3., 4.],
                                                                    "abstain": [True, False, False, False]})

            decisions = features[["ts", "instrument"]].assign(source_row=range(len(features)))
            decisions.to_parquet(path / "decisions.parquet", index=False)
            source.write_text("def event_signal(df):\n    return df.assign(factor=df.price, abstain=False)[['factor', 'abstain']]\n"
                              "def factor(df):\n    return df.event_signal")
            result = subprocess.run([*command, path / "decisions.parquet"], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("event_signal: OUTPUT_ALIGNMENT_TYPE", result.stderr)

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
                    self.assertEqual(result["failure"], "INSUFFICIENT_INPUT_COVERAGE")
                    self.assertIn(f"{feasible} of 8", result["detail"])
                    self.assertIn(str(inputs), result["detail"])
                    self.assertEqual(result["coverage"], {"decisionRows":8, "decisionLabelRows":8, "scoringRows":8,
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
            self.assertEqual(preflight(path, source, 0.24, "time_series", inputs), {})
            facts = snapshot_facts(native, [("time_series", labels)])
            self.assertNotIn("required", facts["completeFields"])
            for requirements in [{"fields":["required"]}, {"fields":["value"], "minHistory":20}]:
                expected = score(path, source, 0.03, "time_series", requirements)
                self.assertEqual(expected["failure"], "INSUFFICIENT_INPUT_COVERAGE")
                self.assertEqual(preflight(path, source, 0.03, "time_series", requirements, facts), expected)
            for limit, failure in [(0.30, None), (0.26, "MISSING_VALUES"), (0.24, "INSUFFICIENT_SIGNAL_COVERAGE")]:
                with self.subTest(limit=limit):
                    result = score(path, source, limit, "time_series", inputs)
                    self.assertEqual(result.get("failure"), failure, result)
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
                ("def factor(df):\n    return df.close.shift(-1)", "LOOKAHEAD", "Line 2: shift()"),
            ]:
                with self.subTest(code=code):
                    failure = score(Path(tmp), source, 0.3)
                    self.assertEqual(preflight(Path(tmp), source, 0.3), failure)
                    self.assertEqual(failure["failure"], code)
                    self.assertIn(cause, failure["detail"])

    def test_clean_preflight_never_executes_source_or_requires_scoring_dependencies(self):
        worker = Path(__file__).resolve().parents[1] / "quant" / "preflight.py"
        code = "raise RuntimeError('draft was executed')\ndef factor(df): return df.price"
        with tempfile.TemporaryDirectory() as tmp:
            for declaration in [{}, {"inputs":{"fields":["price"]}, "preflightFacts":{
                    "supportedModes":["time_series"], "completeFields":["price","size"]}}]:
                result = subprocess.run([sys.executable, "-IS", worker, tmp], text=True, capture_output=True,
                                        input=json.dumps({"code":code, "evaluationMode":"time_series", "nanLimit":0.3, **declaration}))
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(json.loads(result.stdout), {})

    def test_timeout_is_returned_to_the_factor_author(self):
        timeout = subprocess.TimeoutExpired("bwrap", 120, stderr=b"ALPHA_FACTOR_READY\n")
        with tempfile.TemporaryDirectory() as tmp, patch("bridge._run_factor", side_effect=timeout):
            result = score(Path(tmp), "def factor(df): pass", 0.3)
            self.assertEqual(result["failure"], "FACTOR_RUNTIME")
            self.assertIn("120-second limit", result["detail"])

    @unittest.skipUnless(HAS_FACTOR_SANDBOX, "the local Bubblewrap factor worker is unavailable")
    def test_isolated_runtime_returns_repair_evidence_without_raw_feature_values(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            frame = pd.DataFrame({"ts":[1, 2, 3], "instrument":["A"] * 3, "close":[2., 3., 4.],
                                  "field":["private feature value"] * 3})
            frame.to_parquet(path / "features.parquet", index=False)
            for body, code, cause in [
                ("return df[df.field.iloc[0]]", "FACTOR_RUNTIME", "KeyError at factor line 2"),
                ("return df.close.reset_index(drop=True)", "OUTPUT_ALIGNMENT", "MultiIndex"),
                ("return df.close * df.close.mean()", "LOOKAHEAD", "later observations are removed"),
                ("print('extra output')\n    return df.close", "FACTOR_RUNTIME", "without printing"),
                ("import os, sys\n    print('bwrap: candidate log', file=sys.stderr, flush=True)\n    os._exit(1)",
                 "FACTOR_RUNTIME", "exited with status 1"),
            ]:
                with self.subTest(body=body):
                    result = score(path, "def factor(df):\n    " + body, 0.3)
                    self.assertEqual(result["failure"], code)
                    self.assertIn(cause, result["detail"])
                    self.assertNotIn("private feature value", result["detail"])
            (path / "features.parquet").write_bytes(b"damaged snapshot")
            with self.assertRaisesRegex(RuntimeError, "QUANT_WORKER_FAILED"):
                score(path, "def factor(df): return df.close", 0.3)

    def test_trusted_causal_and_noncausal_source(self):
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)
            frame=pd.DataFrame([(t,a,float(20+t),"venue") for t in range(8) for a in ("A","B")],
                               columns=["ts","instrument","close","source"])
            frame["ts_event"]=frame.ts.astype("uint64")
            frame.to_parquet(path/"bars.parquet",index=False)
            caller=[sys.executable,str(Path(__file__).resolve().parents[1]/"quant"/"factor.py"),
                    str(path/"candidate.py"),str(path/"bars.parquet")]
            (path/"candidate.py").write_text("def factor(df):\n    return df.close / 2\n")
            result=subprocess.run(caller,capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stderr)
            (path/"candidate.py").write_text("def factor(df):\n    return df.groupby(level='instrument').close.shift(-1)\n")
            result=subprocess.run(caller,capture_output=True,text=True)
            self.assertNotEqual(result.returncode,0)
            self.assertIn("LOOKAHEAD",result.stderr)

    def test_cross_rank_uses_all_native_events_and_checks_both_stages(self):
        s = 1_000_000_000
        frame = pd.DataFrame([((10 * period + offset) * s, asset, amount) for period in range(4)
                              for offset, asset, amount in [(1, "A", 3.0), (2, "B", 4.0), (5, "A", 3.0)]],
                             columns=["ts", "instrument", "amount"])
        quotes = frame.assign(ts_event=frame.ts, bid_price=99.0, ask_price=101.0)
        panel, _ = decision_frames(frame, quotes, 0, 41*s, 1, 10, 10)
        cumulate = "df.groupby(level='instrument').amount.cumsum()"
        rank = "df.groupby(level='ts').event_signal.rank()"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            frame.to_parquet(path / "events.parquet", index=False)
            panel.to_parquet(path / "decisions.parquet", index=False)
            script = path / "candidate.py"
            worker = Path(__file__).resolve().parents[1] / "quant" / "factor.py"
            command = [sys.executable, worker, script, path / "events.parquet", path / "decisions.parquet"]
            for signal, factor, valid in [(cumulate, rank, True), ("df.amount.shift(-1)", rank, False),
                                          (cumulate, "df.groupby(level='instrument').event_signal.shift(-1)", False)]:
                with self.subTest(signal=signal, factor=factor):
                    script.write_text(f"def event_signal(df):\n    return {signal}\ndef factor(df):\n    return {factor}\n")
                    result = subprocess.run(command, text=True, capture_output=True)
                    if valid:
                        self.assertEqual(result.returncode, 0, result.stderr)
                        self.assertEqual(json.loads(result.stdout), [2.0, 1.0] * 4)
                    else:
                        self.assertNotEqual(result.returncode, 0)
                        self.assertIn("LOOKAHEAD", result.stderr)

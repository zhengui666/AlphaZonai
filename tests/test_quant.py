from pathlib import Path
import json
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"quant"))
from bridge import make_labels
from score import decision_frames, evaluate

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
        self.assertEqual(evaluate(sample)["failure"],"MISSING_VALUES")

    def test_future_label_cannot_bridge_a_gap_or_cross_instrument(self):
        m=60_000_000_000
        frame=pd.DataFrame([(0,"A",100),(0,"B",100),(m,"B",101),(2*m,"A",102),(2*m,"B",103)],columns=["ts","instrument","close"])
        got=make_labels(frame,2).target
        self.assertTrue(np.isnan(got[0]))
        self.assertAlmostEqual(got[1],0.03)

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
        self.assertEqual(evaluate(repeated),evaluate(expected))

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

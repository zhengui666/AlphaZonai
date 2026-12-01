from pathlib import Path
import sys
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from score import TimeSeriesScore, evaluate


class CompleteInstrumentScores(unittest.TestCase):
    def test_streams_keep_their_own_windows_and_equal_instrument_weight(self):
        rng = np.random.default_rng(48)
        instruments = np.tile(["A", "B", "A", "C", "C", "C"], 90)
        n = len(instruments)
        frame = pd.DataFrame({
            "ts": np.cumsum(rng.choice([0, 1, 4, 9], n)), "instrument": instruments,
            "bar_type": np.tile(["m", "m", "h", "h", "h", "m"], 90),
            "target": rng.normal(size=n), "factor": rng.choice([1., 5., 9.], n),
            "inputEligible": rng.random(n) > 0.1, "abstain": rng.random(n) < 0.15,
        })
        frame.loc[frame.abstain, "factor"] = np.nan
        frame.loc[frame.index % 21 == 0, "factor"] = np.nan
        frame.loc[frame.index % 23 == 0, "target"] = np.nan
        frame.attrs["horizonNs"] = 9
        score = TimeSeriesScore()
        for _, block in frame.groupby("instrument", sort=False):
            score.update(block)
        expected = evaluate(frame, evaluation_mode="time_series")
        self.assertEqual(score.finish(), expected)
        self.assertEqual(expected["coverage"]["series"], 5)
        self.assertIsNotNone(expected["scores"]["mi"])

    def test_support_failures_use_the_complete_snapshot_counts(self):
        base = pd.DataFrame({"ts": np.tile(np.arange(24), 3), "instrument": np.repeat(["A", "B", "C"], 24)})
        base["target"] = base.ts.astype(float)
        base["factor"] = -base.target
        inputs = {"fields": ["price"]}
        cases = [
            (base.assign(inputEligible=base.ts < 4), "INSUFFICIENT_INPUT_COVERAGE"),
            (base.assign(target=0.0), "INSUFFICIENT_INPUT_COVERAGE"),
            (base.assign(abstain=base.ts >= 3, factor=base.factor.where(base.ts < 3)), "INSUFFICIENT_SIGNAL_COVERAGE"),
            (base.assign(factor=base.factor.where(base.ts < 4)), "MISSING_VALUES"),
            (base.assign(factor=1.0), "INSUFFICIENT_TIME_SERIES"),
        ]
        for frame, reason in cases:
            with self.subTest(reason=reason):
                original = evaluate(frame.drop(columns="factor"), evaluation_mode="time_series", inputs=inputs)
                if "failure" not in original:
                    original = evaluate(frame, evaluation_mode="time_series", inputs=inputs)
                self.assertEqual(original["failure"], reason)
                preflight = TimeSeriesScore(inputs=inputs)
                candidate = TimeSeriesScore(inputs=inputs)
                for _, block in frame.groupby("instrument", sort=False):
                    preflight.update_inputs(block)
                    candidate.update(block, track_inputs=False)
                result = preflight.input_failure() or candidate.finish(known_input_ok=True)
                self.assertEqual(result, original)

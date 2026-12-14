from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from rank_stats import decision_terms
from score import grouped_scores


class DecisionRanks(unittest.TestCase):
    @patch("score.BATCH_ROWS", 22)
    def test_interleaved_decisions_keep_ties_and_skip_ineligible_groups(self):
        frame = pd.DataFrame([(t, i, i % 2, i % (t + 1), i // 3)
                              for i in range(20) for t in (4, 1, 0, 5, 3, 2, 6) if i < 20 - t],
                             columns=["ts", "instrument", "a", "b", "target"])
        frame = frame[(frame.ts != 3) | (frame.instrument < 4)]
        seen = []

        def check(batch, ranks):
            expected = batch.groupby("ts")[["a", "b", "target"]].rank()
            np.testing.assert_array_equal(ranks, expected.to_numpy())
            _, rho, (_, terms) = decision_terms(batch, ranks)
            for i, (ts, group) in enumerate(expected.groupby(batch.ts)):
                seen.append(ts)
                corr = group.corr()
                np.testing.assert_allclose(terms[i], corr.target.iloc[:2], atol=1e-14)
                self.assertAlmostEqual(rho[i, 0], corr.a.b)

        result = grouped_scores(frame, {}, "cross_sectional", ["a", "b"], on_group=check)
        self.assertEqual(seen, [1, 2, 4, 5, 6])
        self.assertEqual(result["coverage"]["constantDecisions"], 1)
        self.assertEqual(result["coverage"]["miPeriods"], 3)
        single = grouped_scores(frame, {}, "cross_sectional", ["a"])
        self.assertEqual(single["coverage"]["signalKind"], "binary")
        self.assertEqual(single["coverage"]["periods"], 6)

    def test_unequal_widths_and_extreme_values_keep_scores_independent_of_batch_size(self):
        rng = np.random.default_rng(923)
        sizes = [32, 5, 32, 64, 16, 64, 20, 32, 16, 7]
        frame = pd.DataFrame({"ts": np.repeat(np.arange(len(sizes)), sizes),
                              "instrument": np.concatenate([np.arange(n) for n in sizes]),
                              "a": rng.normal(size=sum(sizes)), "b": rng.integers(4, size=sum(sizes)),
                              "target": rng.normal(size=sum(sizes))})
        frame.loc[frame.ts == 2, "a"] *= 1e-300
        frame.loc[frame.ts == 7, "a"] *= 1e300
        frame.attrs["horizonNs"] = 2
        together = grouped_scores(frame, {}, "cross_sectional", ["a", "b"])
        with patch("score.BATCH_ROWS", 1):
            separate = grouped_scores(frame, {}, "cross_sectional", ["a", "b"])
        self.assertEqual(together, separate)
        self.assertEqual(together["coverage"]["miPeriods"], 8)
        self.assertEqual(together["coverage"]["independentBlocks"], 5)
        frame.attrs["labelClock"] = "next_release"
        scheduled = grouped_scores(frame, {}, "cross_sectional", ["a", "b"])
        self.assertEqual(scheduled["coverage"]["independentBlocks"], len(sizes))

from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from rank_stats import daily_rank_terms
from score import grouped_scores


class DecisionRanks(unittest.TestCase):
    @patch("score.BATCH_ROWS", 22)
    def test_interleaved_decisions_keep_ties_and_skip_ineligible_groups(self):
        frame = pd.DataFrame([(t, i, i % 2, i % (t + 1), i // 3)
                              for i in range(20) for t in (4, 1, 0, 5, 3, 2, 6) if i < 20 - t],
                             columns=["ts", "instrument", "a", "b", "target"])
        frame = frame[(frame.ts != 3) | (frame.instrument < 4)]
        seen = []

        def check(group, ranks):
            seen.append(group.ts.iat[0])
            expected = group[["a", "b", "target"]].rank()
            np.testing.assert_array_equal(ranks, expected.to_numpy())
            _, terms = daily_rank_terms(group, ranks, True)
            np.testing.assert_allclose(terms[0], expected.corr().target.iloc[:2], atol=1e-14)

        result = grouped_scores(frame, {}, "cross_sectional", ["a", "b"], on_group=check)
        self.assertEqual(seen, [1, 2, 4, 5, 6])
        self.assertEqual(result["coverage"]["constantDecisions"], 1)
        self.assertEqual(result["coverage"]["miPeriods"], 3)
        single = grouped_scores(frame, {}, "cross_sectional", ["a"])
        self.assertEqual(single["coverage"]["signalKind"], "binary")
        self.assertEqual(single["coverage"]["periods"], 6)

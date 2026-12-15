from pathlib import Path
import sys
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from rank_stats import decision_terms
from score import grouped_scores, scheduled_quote_marks


class ScheduledQuoteMarks(unittest.TestCase):
    def test_later_entry_needs_new_quotes_without_changing_the_original_exit(self):
        s = 1_000_000_000
        decisions = pd.DataFrame({"instrument": list("ABCD"), "ts": 0})
        quotes = pd.DataFrame([
            *((name, s, 10, 11) for name in "ABCD"),
            ("A", 2*s, 12, 13), ("B", 2*s, 14, 15), ("C", 2*s, 16, 16),
            *((name, 3*s, 18, 19) for name in "ACD"),
        ], columns=["instrument", "ts", "bid_price", "ask_price"])
        quotes["ts_event"] = quotes.ts
        args = decisions, quotes, {0: (s, 3*s)}, 1, 4*s
        original = scheduled_quote_marks(*args)
        marks = scheduled_quote_marks(*args, entry_delay_seconds=1)
        pd.testing.assert_frame_equal(marks[original.columns], original)
        np.testing.assert_equal(marks[["laterEntryBid", "laterEntryAsk"]].to_numpy(),
                                [[12, 13], [14, 15], [np.nan, np.nan], [np.nan, np.nan]])
        self.assertEqual(marks.exitBid[1], 14)
        self.assertEqual(marks.laterExitValid.tolist(), [True, False, True, True])

    def test_receipt_order_and_missing_legs_keep_the_decision_index(self):
        t = 1_800_000_000_000_000_017
        s = 1_000_000_000
        entry, close = t + 2*s, t + 3*s
        decisions = pd.DataFrame({"instrument": ["B", "A", "X", "C", "A", "A"],
                                  "ts": [t, t, t, t, t + 1, t + 2]}, index=[7, 3, 8, 1, 3, 9])
        quotes = pd.DataFrame([
            ("A", close + 1, close, 90, 91), ("A", close, close, 12, 13),
            ("A", entry, entry, 8, 9), ("A", entry, entry - s, 10, 11),
            ("B", entry + 1, entry, 20, 21), ("C", entry, entry, 30, 31),
        ], columns=["instrument", "ts", "ts_event", "bid_price", "ask_price"])
        windows = {t: (entry, close), t + 2: (entry, close + 1)}
        marks = scheduled_quote_marks(decisions, quotes, windows, 1, close + 1)
        missing = [np.nan, np.nan]
        expected = pd.DataFrame([[*missing, 20, 21], [10, 11, 12, 13], missing * 2,
                                 [30, 31, *missing], missing * 2, [10, 11, *missing]],
                                columns=["entryBid", "entryAsk", "exitBid", "exitAsk"],
                                index=decisions.index, dtype=float)
        pd.testing.assert_frame_equal(marks, expected)
        self.assertTrue(scheduled_quote_marks(decisions, quotes.iloc[:0], windows, 1, close + 1).isna().all().all())

    def test_bad_last_book_does_not_restore_an_earlier_quote(self):
        s = 1_000_000_000
        decisions = pd.DataFrame({"instrument": ["A"], "ts": [0]})
        base = dict(instrument="A", bid_price=10, ask_price=11, bid_size=2, ask_size=1)
        for bad in (dict(ask_price=10), dict(ask_price=9), dict(bid_price=0), dict(ask_price=np.nan),
                    dict(bid_size=0), dict(ask_size=np.inf), dict(ts_event=s - 1), dict(ts_event=2*s)):
            with self.subTest(bad=bad):
                latest = dict(base, ts=2*s - 1, ts_event=2*s - 1)
                quotes = pd.DataFrame([dict(base, ts=s, ts_event=s), {**latest, **bad},
                                       dict(base, ts=3*s, ts_event=3*s)])
                marks = scheduled_quote_marks(decisions, quotes, {0: (2*s, 3*s)}, 1, 4*s)
                np.testing.assert_equal(marks.to_numpy(), [[np.nan, np.nan, 10, 11]])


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

from pathlib import Path
import sys
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from diagnose import DAY, MINUTE, clocks, controls, diagnose, family_test, near_duplicates, shifted
from rank_stats import BATCH_ROWS, groups, typical_step_ns


class Diagnostics(unittest.TestCase):
    def test_release_reversal_uses_each_instruments_own_previous_close(self):
        labels = pd.DataFrame({"ts": [0, 0, DAY, DAY], "instrument": list("ABAB"),
                               "target": [0., 0., np.nan, np.nan], "targetTs": [DAY, DAY, 0, 0]})
        labels.attrs.update(labelClock="next_release", horizonNs=4 * DAY)
        source = labels.assign(close=[10., 40., 9., 44.])
        self.assertNotIn("shortHorizon", clocks(labels, source, labels, 1, None))
        np.testing.assert_allclose(controls(labels, source, labels, True, 1)["reversalRows"],
                                   [np.nan, np.nan, .1, -.1])

    def test_rank_batches_keep_interleaved_groups_and_ties_intact(self):
        i = np.arange(BATCH_ROWS + 11)
        keys = pd.Series(np.array(["B", "A", "D", "C"])[i % 4])
        x = (i // 4) % 29
        frame = pd.DataFrame({"x": x, "y": np.where(keys.isin(["A", "C"]), x, -x)})
        frame.loc[3, "x"] = np.nan
        ranks = groups(frame, keys, {"r": ("x", "y")})
        self.assertEqual(ranks.r.to_dict(), {"A": 1., "B": -1., "C": 1., "D": -1.})

    def test_exact_delay_and_clock_by_native_stream(self):
        labels = pd.DataFrame({"ts": np.array([0, 0, 1, 1, 1, 3]) * MINUTE, "instrument": "A",
                               "bar_type": list("ababbc"), "target": range(6)})
        labels["targetTs"] = labels.ts + MINUTE
        labels.attrs["horizonNs"] = MINUTE
        self.assertEqual(typical_step_ns(labels), MINUTE)
        delayed = shifted(labels, labels.target, 1)
        np.testing.assert_allclose(delayed, [2, 4, np.nan, np.nan, np.nan, np.nan])
        report = clocks(labels, labels, labels, 1, {"startNs": 0, "endExclusiveNs": 4 * MINUTE})
        self.assertEqual(report["outsideWindow"], 1)
        self.assertEqual(report["lagAvailable"], 3)
        self.assertEqual(report["lagBeyondHorizon"], 0)

    def test_paired_scores_reject_undersized_or_constant_common_groups(self):
        labels = pd.DataFrame({"ts": np.repeat(np.arange(4) * DAY, 5),
                               "instrument": list("ABCDE") * 4, "target": np.tile(np.arange(5.), 4)})
        signal = labels.target
        baseline = -signal.copy()
        baseline.iloc[0] = np.nan
        baseline.iloc[5:10] = 2.
        stats, daily = diagnose(signal, labels, True, -signal, {"b": baseline})
        self.assertEqual(len(daily), 4)
        self.assertEqual(stats["pairedGroups"], 2)
        self.assertEqual(stats["paired"]["delayed"], -1)
        self.assertEqual(stats["dailyDeltas"]["b"]["ci95"], [2, 2])
        self.assertEqual(stats["dailyDeltas"]["bDelayed"]["leaveOneDayOut"], [-2, -2])
        self.assertIsNone(stats["withoutLargestAsset"])
        duplicate, = near_duplicates({"a": signal, "b": -signal, "c": signal.iloc[:5]}, labels, True)
        self.assertEqual(duplicate["rho"], -1)

    def test_family_uses_shared_signs_and_omits_short_series(self):
        series = pd.Series([1.] * 10)
        family = family_test(pd.DataFrame({"a": series, "b": -series, "short": series.iloc[:8]}))
        self.assertEqual(family["5"]["draws"], 4)
        a = family["5"]["candidates"]["a"]
        self.assertEqual(a["pMax"], .5)
        self.assertEqual(a["p"], a["pMax"])
        self.assertNotIn("short", family["1"]["candidates"])

    def test_excluded_dates_do_not_move_sign_blocks(self):
        daily = pd.DataFrame({"a": [1., 0., -1., -1., 1., 1., 1., 1., 1., 1.]})
        sparse = pd.Series({-1: 1., 2: -1.}, name="short")
        self.assertEqual(family_test(daily), family_test(pd.concat([daily, sparse], axis=1)))

    def test_time_series_equal_instrument_weights_and_empty_pair(self):
        labels = pd.DataFrame({"ts": np.tile(np.arange(5) * MINUTE, 3),
                               "instrument": list("A" * 10 + "B" * 5),
                               "bar_type": list("a" * 5 + "b" * 5 + "c" * 5),
                               "target": np.tile(np.arange(5.), 3)})
        signal = labels.target.where(labels.instrument == "A", -labels.target)
        stats, daily = diagnose(signal, labels, False, labels.target * np.nan, {"b": signal})
        self.assertEqual(stats["rankIC"], 0)
        self.assertEqual(stats["pairedGroups"], 0)
        self.assertEqual(daily.iloc[0], 0)

from unittest import TestCase

from quant.nautilus_ext.comparison import compare


class ComparisonTest(TestCase):
    def test_coverage_can_disprove_but_not_prove_sample_alignment(self):
        rank = dict(midpoint=dict(rankIC=0.1, rankDecisions=2))
        sample = dict(utcDays=1, firstAtNs="1", lastAtNs="2", firstHorizonNs="1", pricedPairs=6)
        a = dict(rank=rank, icSamples=dict(midpoint=sample))
        self.assertEqual(compare(a, a)["midpointSample"]["status"], "unknown")
        self.assertEqual(compare(a, dict(rank=rank))["midpointSample"]["status"], "unknown")
        b = dict(rank=rank, icSamples=dict(midpoint=dict(sample, lastAtNs="3", pricedPairs=5)))
        self.assertEqual(compare(a, b)["midpointSample"],
                         dict(status="different", differences=["lastAtNs", "pricedPairs"]))

    def test_paired_days_include_idle_and_do_not_bridge_missing_observations(self):
        a = {"rank": {"askToBid": {"rankIC": None}}, "costs": {"status": "no_fills"},
             "sessions": dict(openingBalance="6000", invalidSessions=[], daily=[
                 {"date": "2025-01-02", "return": 0}, {"date": "2025-01-10", "return": 0}])}
        b = {"rank": {"askToBid": {"rankIC": 0.3}}, "costs": {"pnl": {"net": "-6.00"}},
             "sessions": dict(openingBalance="6000.00", invalidSessions=[], daily=[
                 {"date": "2025-01-02", "return": 0}, {"date": "2025-01-10", "return": -0.001}])}
        a["factor"] = {"picks": {"1": "A", "2": None, "3": None}}
        b["factor"] = {"picks": {"1": "A", "2": "B", "3": None}}
        result = compare(a, b)
        self.assertEqual((result["samePicks"], result["commonDecisions"]), (1, 2))
        self.assertEqual(result["meanDeltaBp"], -5)
        self.assertEqual(result["netDelta"], "-6.00")
        self.assertEqual(result["maxGapDays"], 8)
        self.assertEqual(result["extremeDay"]["deltaBp"], -10)
        self.assertIsNone(result["rankICDelta"])
        a["sessions"]["daily"].insert(1, {"date": "2025-01-03", "return": None})
        gap = compare(a, b)
        self.assertEqual(gap["excludedDays"], 2)
        self.assertIsNone(gap["netDelta"])

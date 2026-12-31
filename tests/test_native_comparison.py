from unittest import TestCase

from quant.nautilus_ext.comparison import compare


class ComparisonTest(TestCase):
    def test_coverage_can_disprove_but_not_prove_sample_alignment(self):
        rank = dict(askToBid=dict(rankIC=0.1, rankDecisions=2), midpoint=dict(rankIC=0.2, rankDecisions=2))
        sample = dict(utcDays=1, firstAtNs="1", lastAtNs="2", firstHorizonNs="1", pricedPairs=6)
        a = dict(rank=rank, icSamples=dict(askToBid=sample))
        self.assertEqual(compare(a, a)["askToBidSample"]["status"], "unknown")
        self.assertNotIn("midpointICDelta", compare(a, a))
        self.assertNotIn("midpointSample", compare(a, a))
        self.assertEqual(compare(a, dict(rank=rank))["askToBidSample"]["status"], "unknown")
        b = dict(rank=rank, icSamples=dict(askToBid=dict(sample, lastAtNs="3", pricedPairs=5)))
        self.assertEqual(compare(a, b)["askToBidSample"],
                         dict(status="different", differences=["lastAtNs", "pricedPairs"]))

    def test_short_and_quote_side_comparison(self):
        sessions = dict(openingBalance="6000", invalidSessions=[], daily=[{"date": "2025-01-02", "return": 0}])
        a = dict(rank=dict(bidToAsk=dict(rankIC=0.1, rankDecisions=1)), sessions=sessions,
                 costs=dict(pnl=dict(quoteSidePnl="1", midpoint="99")))
        b = dict(rank=dict(bidToAsk=dict(rankIC=0.3, rankDecisions=1)), sessions=sessions,
                 costs=dict(pnl=dict(quoteSidePnl="3", midpoint="100")))
        result = compare(a, b)
        self.assertAlmostEqual(result["bidToAskICDelta"], 0.2)
        self.assertEqual(result["bidToAskSample"]["status"], "unknown")
        self.assertEqual(result["quoteSidePnlDelta"], "2")
        self.assertNotIn("midpointDelta", result)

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


class ControlTest(TestCase):
    def test_control_mask_uses_exact_rounded_money_and_aligned_dates(self):
        from quant.nautilus_ext.comparison import control_mask
        def row(amount, count=1):
            return dict(count=count, status="reconciled", sessions=dict(
                invalidSessions=0, fills=6, netPnl=amount, stability=dict(
                    blocks=[dict(first=i, last=i) for i in ("a", "b", "c")],
                    worstBlockNet="-1", netExBestDay="0")))
        reports = [row("9007199254740992.10"), row("-4"), row("9007199254740992.10", 2),
                   row("9007199254740992.11", 2)]
        self.assertEqual(control_mask("netPnl", reports), [False, False, False, True])
        self.assertFalse(any(control_mask("worstBlockNet", reports)))
        self.assertFalse(any(control_mask("netPnl", reports[1:])))
        reports[1]["sessions"]["stability"]["blocks"][0]["first"] = "another day"
        self.assertFalse(any(control_mask("netPnl", reports)))
        reports[1] = {"count":1}
        self.assertFalse(any(control_mask("netPnl", reports)))

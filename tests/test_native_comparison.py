from unittest import TestCase

from quant.nautilus_ext.comparison import compare


class ComparisonTest(TestCase):
    def test_picks_separate_missing_clocks_from_no_action(self):
        a = dict(rank={}, factor=dict(picks={"1": "A", "2": None, "3": "B", "4": ["A", "B"], "5": None}))
        b = dict(rank={}, factor=dict(picks={"1": "A", "2": "A", "3": None, "4": "A", "5": None, "6": "D"}))
        c = compare(a, b)
        self.assertEqual(c["pickCoverage"], dict(both=2, baselineOnly=1, candidateOnly=1, neither=1,
                                                missingBaseline=1, missingCandidate=0, baselineTies=1, candidateTies=0))
        self.assertEqual((c["commonDecisions"], c["samePicks"]), (4, 1))
        self.assertIsNone(compare(a, dict(rank={})).get("pickCoverage"))

    def test_losses_and_worst_returns_are_paired_drawdowns_are_native(self):
        def account(returns, drawdown):
            daily = [{"date": f"2025-01-0{i}", "return": r} for i, r in enumerate(returns, 1)]
            return dict(rank={}, sessions=dict(openingBalance="6000", invalidSessions=[], daily=daily,
                                               maxDrawdown=drawdown))
        a = account([-.02, -.01, 0, .04], -.0298)
        b = account([.01, -.03, 0, -.01], -.0397)
        risk = compare(a, b)["risk"]
        self.assertEqual(risk, dict(pairedDays=4, baselineLossDays=2, candidateLossDays=2, bothLossDays=1,
                                    lossOverlap=.5, baselineMaxDrawdown=-.0298, candidateMaxDrawdown=-.0397,
                                    baselineWorst=dict(date="2025-01-01", baselineBp=-200, candidateBp=100),
                                    candidateWorst=dict(date="2025-01-02", baselineBp=-100, candidateBp=-300)))
        b["sessions"]["invalidSessions"] = [{"date": "2025-01-02"}]
        risk = compare(a, b)["risk"]
        self.assertEqual((risk["pairedDays"], risk["bothLossDays"], risk["lossOverlap"]), (2, 0, 0))
        self.assertIsNone(risk["candidateMaxDrawdown"])
        self.assertIsNone(risk["baselineMaxDrawdown"])

    def test_split_fills_and_timestamps_are_distinct_from_identical_trades(self):
        def account(rows, series="equityFillTimes"):
            return dict(rank={}, sessions=dict(openingBalance="1000", invalidSessions=[], daily=[]),
                        costs=dict(fills=len(rows), **{series: rows}))
        r = dict(instrument="S", side="BUY", submitNs="9007199254740992", fillNs="9007199254740994",
                 quantity="1", price="3.21", commission="0.01")
        for series in ("equityFillTimes", "optionFillTimes", "binaryFillTimes"):
            a = account([r, dict(r, fillNs="9007199254740995", quantity="2")], series)
            b = account([dict(r, quantity="3"), dict(r, side="SELL"), dict(r, instrument="T")], series)
            fills = compare(a, b)["fillOverlap"]
            self.assertFalse(fills["identical"])
            self.assertEqual(fills["bySubmission"], dict(baselineGroups=1, candidateGroups=3,
                                                       bothGroups=1, sameQuantity=1))
            self.assertEqual(fills["byFill"], dict(baselineGroups=2, candidateGroups=3,
                                                  bothGroups=1, sameQuantity=0))
            if series == "equityFillTimes":
                self.assertEqual(fills["equityBuys"], dict(sharedGroups=1,
                    baseline=dict(groups=1, totalUsd="9.63", sharedUsd="9.63"),
                    candidate=dict(groups=2, totalUsd="12.84", sharedUsd="9.63")))
            else:
                self.assertIsNone(fills["equityBuys"])
        a = account([r])
        self.assertTrue(compare(a, account([dict(r, price="3.210")]))["fillOverlap"]["identical"])
        self.assertFalse(compare(a, account([dict(r, commission="0.02")]))["fillOverlap"]["identical"])
        unknown = compare(a, account([dict(r, submitNs=None)]))["fillOverlap"]
        self.assertIsNone(unknown["identical"])
        self.assertIsNone(unknown["bySubmission"])
        self.assertEqual(unknown["byFill"]["sameQuantity"], 1)
        partial = account([r])
        partial["costs"]["fills"] = 2
        self.assertIsNone(compare(a, partial)["fillOverlap"])
        idle = account([])
        self.assertEqual(compare(a, idle)["fillOverlap"]["byFill"]["candidateGroups"], 0)
        self.assertIsNone(compare(idle, idle)["fillOverlap"]["identical"])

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
        b["costs"]["cashReconciled"] = False
        self.assertIsNone(compare(a, b)["quoteSidePnlDelta"])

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
        self.assertIsNone(result["risk"]["lossOverlap"])
        self.assertIsNone(result["fillOverlap"])
        self.assertEqual(result["netDelta"], "-6.00")
        self.assertEqual(result["maxGapDays"], 8)
        self.assertEqual(result["extremeDay"]["deltaBp"], -10)
        self.assertIsNone(result["rankICDelta"])
        truncated = dict(a, sessions=dict(a["sessions"], sessions=3))
        self.assertIsNone(compare(truncated, b)["netDelta"])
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

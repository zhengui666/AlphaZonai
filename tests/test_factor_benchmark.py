from pathlib import Path
import json
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from benchmark import common_scores, compare_snapshot, delayed_target, paired_leaders, stability_metrics, top_long_marks
from bridge import prepare, sandbox_available, score_frame
from rank_stats import DAY, MINUTE
from score import decision_frames, evaluate


class CommonSupport(unittest.TestCase):
    def test_first_unique_quote_keeps_tightest_negative_score_and_sparse_days(self):
        labels = pd.DataFrame({"ts": [1, 1, 3, 3, 2, 2, DAY, 2*DAY, 2*DAY],
                               "instrument": list("ABABABXAB"), "target": .01,
                               "askToBidTarget": [.3, .4, .7, .6, .1, np.nan, -.02, .05, .03]})
        scores = pd.DataFrame({"factor": [-1, -1, -2, -1, -2, -1, -3, -1, -1]})
        summary, selected, *_ = top_long_marks(labels, scores, 1)
        self.assertTrue(selected.empty)
        self.assertEqual(summary["firstSinglePositive"]["decisions"], 0)
        ticket = summary["firstUnique"]
        self.assertEqual((ticket["decisions"], ticket["measured"], ticket["belowRankMinimum"]), (2, 1, 2))
        self.assertEqual(ticket["meanAskToBid"], -.02)
        self.assertEqual(ticket["byDate"]["dates"], 2)
        self.assertNotIn("instrumentsByTs", ticket)
        traced = top_long_marks(labels, scores, 1, trace=True)[0]["firstUnique"]
        self.assertEqual(traced.pop("instrumentsByTs"), {"2": "B", str(DAY): "X"})
        self.assertEqual(traced.pop("firstTiesByTs"), {"1": 2, str(2 * DAY): 2})
        self.assertEqual(traced, ticket)

    def test_fixed_choices_keep_nanoseconds_and_first_tie_per_date(self):
        t = 18_000 * DAY + 1
        labels = pd.DataFrame({"ts": [t+2]*3 + [t]*3 + [t+1]*3, "instrument": list("ABC")*3,
                               "target": np.nan, "askToBidTarget": np.nan})
        signals = pd.DataFrame({"factor": [1, 1, 1, 1, 1, 0, 1, 2, 3]})
        ticket = top_long_marks(labels, signals, 1, trace=True)[0]["firstUnique"]
        self.assertEqual(ticket["firstTiesByTs"], {str(t): 2})
        self.assertEqual(ticket["instrumentsByTs"], {str(t+1): "C"})
        empty = top_long_marks(labels, signals.assign(abstain=True), 1, trace=True)[0]["firstUnique"]
        self.assertEqual((empty["firstTiesByTs"], empty["instrumentsByTs"]), ({}, {}))

    def test_first_single_positive_leader_precedes_exit_availability(self):
        labels = pd.DataFrame({"ts": np.repeat([1, 3, 2, DAY, DAY+1, 2*DAY], 5),
                               "instrument": list("ABCDE") * 6, "target": .05,
                               "askToBidTarget": np.repeat([.04, .12, np.nan, .08, -.02, .11], 5)})
        signals = pd.DataFrame({"factor": [-1, -1, 0, 1, 2] + [-1, 0, 1, 2, 3] * 2
                                + [0, 1, 2, 3, 4] + [-1, 0, 1, 2, 3] + [1, 2, 3, 4, 5]})
        result, _, *_ = top_long_marks(labels, signals, -1)
        self.assertEqual(result["tiedDecisions"], 1)
        self.assertEqual(result["firstSinglePositive"], dict(decisions=2, measured=1,
                                                             meanMidpoint=.05, meanAskToBid=-.02))

    def test_leader_dates_use_crossed_marks_and_keep_missing_clock_days_in_the_count(self):
        labels = pd.DataFrame({"ts": np.repeat([1, 2, DAY, 2*DAY, 3*DAY, 3*DAY+1], 5),
                               "instrument": list("ABCDE") * 6, "target": .01,
                               "askToBidTarget": np.repeat([-.01, -.03, 0., .05, .20, np.nan], 5)})
        signals = pd.DataFrame({"factor": [1, 1, 0, -1, -2] * 6})
        summary, _, *_ = top_long_marks(labels, signals, 1)
        dates = summary["byDate"]
        gains = summary["midpointGains"]
        self.assertEqual([gains[k] for k in ("count", "positive", "flat", "negative")], [5, 2, 1, 2])
        self.assertAlmostEqual(gains["meanAskToBid"], .042)
        self.assertEqual(summary["firstUnique"]["midpointGains"]["count"], 0)
        self.assertEqual((dates["field"], dates["dates"], dates["complete"]), ("meanAskToBid", 4, 3))
        self.assertEqual((dates["positive"], dates["flat"], dates["median"]), (1, 1, 0.))
        self.assertAlmostEqual(dates["mean"], .01)
        self.assertAlmostEqual(dates["meanWithoutBest"], -.01)
        self.assertEqual((dates["minimum"], dates["maximum"]), (-.02, .05))
        one, _, *_ = top_long_marks(labels.iloc[:5], signals.iloc[:5], 1)
        self.assertNotIn("meanWithoutBest", one["byDate"])

    def test_top_long_selects_before_label_availability_and_keeps_ties(self):
        labels = pd.DataFrame({"ts": np.repeat([1, 2, 3, 4], 6), "instrument": list("ABCDEF") * 4,
                               "target": [0., .02, .04, .03, .01, .06] * 4})
        labels["askToBidTarget"] = labels.target - .05
        labels["entryCost"] = [.01, .01, .03, .01, .01, .01] * 4
        labels.loc[[7, 8], "entryCost"] = .04
        signals = pd.DataFrame({"factor": [-4., -3., -3., -2., -1., 0.] * 4,
                                "abstain": [True, False, False, False, False, False] * 4})
        labels.loc[7, "askToBidTarget"] = np.nan
        signals.loc[13, "abstain"] = True
        signals.loc[18:, "factor"] = 2.
        result, selected, *_ = top_long_marks(labels, signals, -1)
        self.assertEqual((result["decisions"], result["measured"]), (2, 1))
        self.assertAlmostEqual(result["meanMidpoint"], .03)
        self.assertAlmostEqual(result["meanAskToBid"], -.02)
        costs = result["onEntryAsk"]
        self.assertAlmostEqual(costs["meanEntryCostAll"], .03)
        self.assertAlmostEqual(costs["meanEntryCost"], .02)
        self.assertAlmostEqual(costs["meanMidpointMove"], (.02 * .99 + .04 * .97) / 2)
        self.assertAlmostEqual(costs["meanExitCost"], .0293)
        pair = result["topVsNext"]
        self.assertEqual((pair["decisions"], pair["measured"], pair["referenceMeasured"]), (2, 1, 2))
        self.assertAlmostEqual(pair["reference"]["meanMidpoint"], .03)
        self.assertAlmostEqual(pair["difference"]["meanEntryCostAll"], .02)
        matched = result["matchedUniverse"]
        self.assertEqual(matched["measured"], 1)
        self.assertAlmostEqual(matched["top"]["meanMidpoint"], .03)
        self.assertAlmostEqual(matched["bottom"]["meanMidpoint"], .06)
        self.assertAlmostEqual(matched["equalWeight"]["meanMidpoint"], .032)
        self.assertAlmostEqual(matched["topExcess"]["meanAskToBid"], -.002)
        labels.loc[5, "target"] = np.nan
        result, _, *_ = top_long_marks(labels, signals, -1)
        self.assertEqual(result["measured"], 1)
        self.assertEqual(result["matchedUniverse"], {"measured": 0})
        self.assertEqual(result["topVsNext"]["measured"], 1)
        self.assertIsNone(top_long_marks(labels, signals.assign(inputEligible=False), 1)[0]["meanAskToBid"])
        labels.loc[1, "target"] = np.nan
        self.assertEqual(top_long_marks(labels, signals, -1)[0]["onEntryAsk"], {"meanEntryCostAll": .03})
        pair = paired_leaders(selected, selected.loc[[2]])
        self.assertEqual((pair["decisions"], pair["measured"]), (1, 0))
        self.assertIsNone(pair["difference"]["meanAskToBid"])
        self.assertEqual(pair["candidateOnly"]["decisions"], 1)
        self.assertNotIn("referenceOnly", pair)

    def test_adjacent_quote_tiers_weight_clocks_equally_and_keep_unpriced_ties(self):
        labels = pd.DataFrame({"ts": np.repeat([1, 2, 3, 4], 6), "instrument": list("ABCDEF") * 4,
                               "target": [.08, .04, .04, .02, .2, -.2] * 4,
                               "askToBidTarget": [.01, .01, .02, .02, .1, -.3] * 4,
                               "entryCost": [.06, .02, .01, .03, .04, .07] * 4})
        signals = pd.DataFrame({"factor": [3, 3, 2, 2, 1, 0] + [3, 2, 2, 1, 0, -1] * 2 + [3, 3, 2, 1, 0, -1]})
        labels.loc[14, "target"] = np.nan  # Next tier on clock 3.
        labels.loc[19, "askToBidTarget"] = np.nan  # Top tier on clock 4.
        result, selected, *_ = top_long_marks(labels, signals, 1)
        pair = result["topVsNext"]
        self.assertEqual((len(selected), result["measured"], pair["referenceMeasured"]), (4, 3, 3))
        self.assertEqual((pair["decisions"], pair["measured"]), (4, 2))
        self.assertAlmostEqual(pair["candidate"]["meanMidpoint"], .07)
        self.assertAlmostEqual(pair["reference"]["meanMidpoint"], .035)
        self.assertAlmostEqual(pair["difference"]["meanMidpoint"], .035)
        self.assertAlmostEqual(pair["difference"]["meanAskToBid"], -.0075)
        self.assertAlmostEqual(pair["candidate"]["meanEntryCostAll"], .05)
        self.assertAlmostEqual(pair["reference"]["meanEntryCostAll"], .015)
        self.assertAlmostEqual(pair["difference"]["meanEntryCostAll"], .035)
        labels["target"] = np.nan
        pair = top_long_marks(labels.drop(columns="entryCost"), signals, 1)[0]["topVsNext"]
        self.assertEqual((pair["decisions"], pair["measured"], pair["referenceMeasured"]), (4, 0, 0))
        self.assertIsNone(pair["difference"]["meanMidpoint"])
        self.assertNotIn("meanEntryCostAll", pair["candidate"])

    def test_unlocked_price_sides_for_first_unique_selection(self):
        exits = [(10, 10.6), (10.1, 10.2), (10.1, 10.4), (10.2, 10.3), (10.4, 10.5),
                 (10.2, 10.2), (np.nan, np.nan), (10.05, 10.15)]
        labels = pd.DataFrame({"ts": np.arange(len(exits)) * DAY, "instrument": "A",
                               "entryBid": 10., "entryAsk": 10.2})
        labels[["exitBid", "exitAsk"]] = exits
        labels["target"] = (labels.exitBid + labels.exitAsk) / 20.2 - 1
        labels["askToBidTarget"] = labels.exitBid / 10.2 - 1
        signals = pd.DataFrame({"factor": np.ones(len(exits))})
        summary = top_long_marks(labels, signals, 1, trace=True)[0]["firstUnique"]["sideMoves"]
        self.assertEqual([summary[k] for k in ("decisions", "measured", "locked", "missing", "midpointGains")],
                         [8, 6, 1, 1, 5])
        self.assertEqual([summary[k] for k in ("bidNotUp", "offerNotUp", "bothUpShort", "flat", "positive")],
                         [1, 1, 1, 1, 1])
        self.assertEqual(summary["bidNotUpLossShare"], 1/3)
        self.assertEqual(summary["nextTier"]["absent"], 8)
        self.assertIsNone(summary["nextTier"]["other"]["bidNotUpLossShare"])

    def test_later_entry_uses_original_tied_names_and_the_same_exit(self):
        start = 30_000_000 * MINUTE
        quotes = pd.DataFrame({"ts": np.repeat([start, start + 1, start + MINUTE + 1], 5),
                               "instrument": list("ABCDE") * 3,
                               "bid_price": [8, 100, 5, 5, 5, 14, 100, 5, 5, 5, 18, 110, 5, 5, 5],
                               "ask_price": [12, 100, 5, 5, 5, 18, 100, 5, 5, 5, 22, 110, 5, 5, 5]})
        quotes["ts_event"] = quotes.ts

        def measure(ticks, horizon=2, first=3, target="quote_mid"):
            panel, labels = decision_frames(ticks, ticks, start, start + 3 * MINUTE, horizon, 60, 60)
            if target == "quote.ask_to_bid":
                labels = labels.assign(midpointTarget=labels.target, target=labels.askToBidTarget)

            def score(path, code, *args, **kwargs):
                if code != "leaders":
                    return {"failure": "FACTOR_INPUT"}, None
                # No new signals at the later entry. Both original leaders must still be priced.
                values = panel.instrument.map(dict(zip("ABCDE", [first, 3, 2, 1, 0]))).where(panel.ts == start)
                return {"scores": {"rank_ic": 1.}}, pd.DataFrame({"factor": values})

            with TemporaryDirectory() as tmp:
                path = Path(tmp)
                labels.to_parquet(path / "decision_labels.parquet", index=False)
                panel.to_parquet(path / "decisions.parquet", index=False)
                result = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": .3,
                    "benchmarkPhase": "evaluation", "targetField": target, "horizon": horizon, "decisionIntervalSeconds": 60, "factors": [
                        {"kind": "candidate", "id": "c", "direction": 1, "code": "leaders"}]}, score)
            self.assertEqual(result["scope"]["scoringRows"], labels.target.count())
            self.assertEqual(result["scope"]["targetField"], target)
            return next(item["topLongQuote"] for item in result["standalone"] if item["id"] == "c")

        original = measure(quotes)
        self.assertEqual(measure(quotes, target="quote.ask_to_bid"), original)
        pair = original["sameExitLaterEntry"]
        self.assertEqual((pair["delaySeconds"], pair["decisions"], pair["measured"]), (60, 1, 1))
        self.assertAlmostEqual(pair["candidate"]["meanMidpoint"], .55)
        self.assertAlmostEqual(pair["candidate"]["meanAskToBid"], .30)
        self.assertAlmostEqual(pair["reference"]["meanMidpoint"], .175)
        self.assertAlmostEqual(pair["reference"]["meanAskToBid"], .05)
        self.assertAlmostEqual(pair["difference"]["meanMidpoint"], .375)
        self.assertAlmostEqual(pair["difference"]["meanAskToBid"], .25)
        self.assertEqual(measure(quotes)["firstUnique"]["decisions"], 0)
        self.assertNotIn("sameExitLaterEntry", measure(quotes, 1))

        def single(ticks, first=4):
            return measure(ticks, first=first)["firstSinglePositive"]["sameExitLaterEntry"]

        self.assertEqual(single(quotes, 3)["decisions"], 0)
        only = single(quotes)
        ticket = measure(quotes, first=4)["firstUnique"]
        moves = ticket["sideMoves"]
        self.assertEqual((moves["positive"], moves["nextTier"]["other"]["locked"]), (1, 1))
        self.assertEqual(moves["nextTier"]["pairedFirst"]["measured"], 0)
        self.assertEqual((moves["later"]["pairedFirst"]["positive"], moves["later"]["pairedOther"]["flat"]), (1, 1))
        self.assertEqual(measure(quotes.drop(index=5), first=4)["firstUnique"]["sideMoves"]["later"]["other"]["missing"], 1)
        self.assertEqual(ticket["belowRankMinimum"], 0)
        self.assertEqual(measure(quotes, first=4, target="quote.ask_to_bid")["firstUnique"], ticket)
        entry = ticket["onEntryAsk"]
        self.assertAlmostEqual(entry["meanEntryCostAll"], 2/12)
        self.assertAlmostEqual(entry["meanMidpointMove"], 10/12)
        self.assertAlmostEqual(entry["meanExitCost"], 2/12)
        self.assertEqual(ticket["sameExitLaterEntry"], only)
        self.assertEqual((only["decisions"], only["entries"], only["measured"]), (1, 1, 1))
        self.assertAlmostEqual(only["meanAskChange"], .5)
        self.assertAlmostEqual(only["meanMidpointDrift"], .5)
        self.assertAlmostEqual(only["meanHalfSpreadChange"], 0)
        self.assertAlmostEqual(only["meanLaterOnInitialAsk"], 0)
        self.assertEqual((single(quotes, 2)["lockedEntries"], single(quotes, 2)["lockedExits"]), (1, 1))
        missing = single(quotes.drop(index=5))
        self.assertEqual((missing["entries"], missing["measured"]), (0, 0))
        date = str(pd.Timestamp(start, unit="ns").date())
        self.assertEqual(missing["unpricedByDate"], {date: "entry"})
        self.assertAlmostEqual(missing["withoutLaterEntry"]["meanAskToBid"], .5)
        no_exit = single(quotes.drop(index=10))
        self.assertEqual((no_exit["entries"], no_exit["measured"]), (1, 0))
        costs = measure(quotes.drop(index=10), first=4)["firstUnique"]["onEntryAsk"]
        self.assertAlmostEqual(costs["meanEntryCostAll"], 2/12)
        self.assertIsNone(costs["meanExitCost"])
        self.assertAlmostEqual(no_exit["meanAskChange"], .5)
        self.assertNotIn("pairedAskChange", no_exit)
        self.assertEqual(no_exit["unpricedByDate"], {date: "exit"})
        self.assertEqual(single(quotes.drop(index=[5, 10]))["unpricedByDate"], {date: "both"})

        stale = quotes.copy()
        stale.loc[6, "ts_event"] = start - 1  # No fresh book at the next exact decision.
        reused = quotes.copy()
        reused.loc[11, ["ts", "ts_event"]] = start + MINUTE  # Exit receipt equals the later entry.
        for unavailable in (quotes.drop(index=6), stale, reused):
            result = measure(unavailable)
            self.assertEqual(result["measured"], 1)
            pair = result["sameExitLaterEntry"]
            self.assertEqual((pair["decisions"], pair["measured"]), (1, 0))
            self.assertIsNone(pair["difference"]["meanAskToBid"])

    def test_bar_leaders_preserve_unpriced_ties_and_use_the_same_days_for_comparisons(self):
        labels = pd.DataFrame({"ts": np.repeat([1, 2, 3], 5), "instrument": list("ABCDE") * 3,
                               "target": [.01, .03, .02, .05, -.02] * 3, "gapTarget": .08,
                               "closeToCloseTarget": [.0908, .1124, .1016, .134, .0584] * 3})
        labels.loc[6, "target"] = np.nan
        signals = pd.DataFrame({"factor": [1, 1, 0, -1, -2] * 2 + [0, 0, -1, -2, -3]})
        summary, a, *_ = top_long_marks(labels, signals, 1)
        self.assertNotIn("topVsNext", summary)
        self.assertEqual((summary["decisions"], summary["measured"]), (3, 2))
        self.assertAlmostEqual(summary["meanOpenToClose"], .02)
        self.assertEqual(summary["byDate"], {"field": "meanOpenToClose", "dates": 1, "complete": 0})
        self.assertAlmostEqual(summary["meanGap"], .08)
        self.assertAlmostEqual(summary["meanCloseToClose"], .1016)
        self.assertEqual(summary["firstUnique"]["decisions"], 0)
        thin = top_long_marks(labels, signals.assign(inputEligible=labels.instrument.isin(["C", "D"])), 1)[0]
        self.assertEqual(thin["firstUnique"]["belowRankMinimum"], 1)
        self.assertAlmostEqual(thin["firstUnique"]["byDate"]["mean"], .02)
        self.assertEqual(summary["positiveLeaders"]["decisions"], 2)
        self.assertEqual(summary["positiveLeaders"]["measured"], 1)
        self.assertEqual(summary["matchedUniverse"]["measured"], 2)
        _, b, *_ = top_long_marks(labels, signals.assign(inputEligible=labels.ts < 3), -1)
        pair = paired_leaders(a, b)
        self.assertEqual((pair["decisions"], pair["measured"]), (2, 1))
        self.assertAlmostEqual(pair["difference"]["meanOpenToClose"], .04)
        self.assertAlmostEqual(pair["candidateOnly"]["meanOpenToClose"], .02)
        disjoint = paired_leaders(a.loc[[2]], b.loc[[1]])
        self.assertEqual(disjoint["decisions"], 0)
        self.assertEqual(disjoint["candidateOnly"]["measured"], 0)
        self.assertIsNone(disjoint["candidateOnly"]["meanGap"])
        self.assertAlmostEqual(disjoint["referenceOnly"]["meanOpenToClose"], -.02)

    def test_quote_audit_preserves_selected_bar_names_and_separate_missing_outcomes(self):
        labels = pd.DataFrame({"ts": np.repeat(np.arange(4) * 1440 * MINUTE, 2), "instrument": ["A", "B"] * 4,
                               "target": [.1, .2, .3, .4, .5, .6, np.nan, .7], "gapTarget": .01,
                               "closeToCloseTarget": .02, "entryBid": 99., "entryAsk": 101.,
                               "exitBid": [100., 200.] * 4, "exitAsk": [102., 202.] * 4})
        labels.loc[2, ["entryBid", "entryAsk"]] = np.nan
        labels.loc[4, ["exitBid", "exitAsk"]] = np.nan
        signals = pd.DataFrame({"factor": [-1, -2] * 4})
        top = top_long_marks(labels, signals, 1)[0]["firstUnique"]
        audit = top["quoteAudit"]
        self.assertEqual((top["measured"], audit["decisions"], audit["entries"], audit["measured"]), (3, 4, 3, 2))
        self.assertEqual(audit["matched"]["measured"], 1)
        self.assertEqual(audit["midpointGains"]["negative"], 2)
        self.assertAlmostEqual(audit["matched"]["meanBar"], .1)
        self.assertAlmostEqual(audit["meanMidpoint"], .01)
        self.assertAlmostEqual(audit["meanAskToBid"], -1/101)
        self.assertAlmostEqual(audit["meanMidpointMove"] - audit["meanEntryCost"] - audit["meanExitCost"], -1/101)
        self.assertEqual(audit["byDate"]["complete"], 2)
        self.assertAlmostEqual(audit["meanEntryCostAll"], 1/101)
        # Keep a later entry if the opening mark was absent, and keep entry changes if the exit is absent.
        shifted = labels.assign(laterEntryBid=101., laterEntryAsk=102., laterExitValid=True)
        shifted.loc[6, "laterExitValid"] = False
        future = top_long_marks(shifted, signals, 1, audit_delay=300)[0]["firstUnique"]["quoteAudit"]
        pair = future["sameExitLaterEntry"]
        self.assertEqual((pair["entries"], pair["pairedEntries"], pair["measured"]), (4, 3, 1))
        self.assertAlmostEqual(pair["meanHalfSpreadChange"], -.5/101)
        self.assertAlmostEqual(pair["meanMidpointDrift"], 1.5/101)
        self.assertAlmostEqual(pair["meanAskChange"], 1/101)
        self.assertAlmostEqual(pair["candidate"]["meanAskToBid"], -1/101)
        self.assertAlmostEqual(pair["reference"]["meanAskToBid"], -2/102)
        labels["entryAsk"] = np.nan
        self.assertIsNone(top_long_marks(labels, signals, 1)[0]["firstUnique"]["quoteAudit"]["meanAskToBid"])

    def test_sparse_fixed_selector_reports_raw_ticket_without_a_direction(self):
        labels = pd.DataFrame({"ts": [1] * 5, "instrument": list("ABCDE"),
                               "target": [.04, .02, .01, .03, 0], "askToBidTarget": [-.01, 0, 0, 0, 0]})

        def score(path, code, *args, **kwargs):
            if code not in ("thin", "unsigned"):
                return {"failure": "FACTOR_INPUT"}, None
            result = ({"failure": "INSUFFICIENT_SIGNAL_COVERAGE"} if code == "thin"
                      else {"scores": {"rank_ic": .1}})
            return result, pd.DataFrame({"factor": [-1, -2, -3, -4, -5],
                                         "abstain": [False, False] + [code == "thin"] * 3})

        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            labels.to_parquet(path / "decision_labels.parquet", index=False)
            labels.assign(quote_ask=1., quote_mid=1.).to_parquet(path / "decisions.parquet", index=False)
            result = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": .3,
                "benchmarkPhase": "evaluation", "benchmarkComparisons": "all", "factors": [
                    {"kind": "candidate", "id": "c", "code": "thin"},
                    {"kind": "baseline", "id": "r", "code": "unsigned"}]}, score)
            labels.drop(columns="askToBidTarget").assign(gapTarget=.1, closeToCloseTarget=.2,
                entryBid=99., entryAsk=101., exitBid=100., exitAsk=102.).to_parquet(
                path / "decision_labels.parquet", index=False)
            bars = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": .3,
                "benchmarkPhase": "evaluation", "labelClockNs": ["1"], "benchmarkComparisons": "all", "factors": [
                    {"kind": "candidate", "id": "c", "code": "thin"},
                    {"kind": "baseline", "id": "r", "code": "unsigned"}]}, score)
        pair = next(p for p in bars["comparisons"] if p["referenceId"] == "r")
        self.assertEqual(pair["status"], "unavailable")
        self.assertNotIn("pairedLeaders", pair)
        first = pair["pairedFirstUnique"]
        self.assertEqual((first["measured"], first["candidate"]["meanOpenToClose"]), (1, .04))
        self.assertEqual(first["difference"]["meanOpenToClose"], 0)
        self.assertIsNone(first["candidateDirection"])
        self.assertIsNone(first["referenceDirection"])
        self.assertEqual(pair["pairedQuoteAudit"]["measured"], 1)
        self.assertEqual(pair["pairedQuoteAudit"]["difference"]["meanEntryCost"], 0)
        mark = next(r["rawTopLongBar"] for r in bars["standalone"] if r["id"] == "c")
        self.assertEqual(mark["firstUnique"]["meanOpenToClose"], .04)
        self.assertEqual(mark["firstUnique"]["instrumentsByTs"], {"1": "A"})
        rows = {r["id"]: r for r in result["standalone"]}
        self.assertEqual(rows["c"]["failure"], "INSUFFICIENT_SIGNAL_COVERAGE")
        for key in ("c", "r"):
            self.assertNotIn("direction", rows[key])
            self.assertNotIn("topLongQuote", rows[key])
            ticket = rows[key]["rawTopLongQuote"]["firstUnique"]
            self.assertEqual(ticket["instrumentsByTs"], {"1": "A"})
            self.assertEqual(ticket["firstTiesByTs"], {})
            self.assertEqual(ticket["belowRankMinimum"], int(key == "c"))
            self.assertEqual(ticket["meanAskToBid"], -.01)
        self.assertFalse(any("pairedLeaders" in p for p in result["comparisons"]))
        paired = next(p["pairedQuoteAudit"] for p in result["comparisons"] if p["referenceId"] == "r")
        self.assertEqual((paired["decisions"], paired["measured"]), (1, 1))
        self.assertEqual(paired["candidate"]["meanAskToBid"], -.01)
        self.assertEqual(paired["difference"]["meanAskToBid"], 0)

    def test_disjoint_leader_pools_keep_both_directions_without_a_rank_comparison(self):
        labels = pd.DataFrame({"ts": np.repeat(np.arange(5), 10), "instrument": list("ABCDEFGHIJ") * 5,
                               "target": np.tile(np.arange(10) / 100, 5), "askToBidTarget": 0.})

        def score(path, code, *args, **kwargs):
            if code not in ("first", "last"):
                return {"failure": "FACTOR_INPUT"}, None
            support = (labels.instrument <= "E") == (code == "first")
            scores = {"rank_ic": 1.}
            return {"scores": scores, "selectionScores": scores}, pd.DataFrame(
                {"factor": labels.target.where(support), "abstain": ~support})

        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            labels.to_parquet(path / "decision_labels.parquet", index=False)
            labels.assign(quote_ask=1., quote_mid=1.).to_parquet(path / "decisions.parquet", index=False)
            result = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": .3,
                "benchmarkComparisons": "all", "factors": [
                    {"kind": "candidate", "id": "c", "direction": 1, "code": "first", "componentBranchIds": ["r"]},
                    {"kind": "candidate", "id": "r", "direction": -1, "code": "last"}]}, score)
        pair = next(p for p in result["comparisons"] if p["referenceId"] == "r")
        self.assertEqual((pair["status"], pair["coverage"]["pairedRows"]), ("unavailable", 0))
        self.assertEqual(pair["pairedLeaders"]["measured"], 5)
        self.assertEqual((pair["candidate"], pair["reference"]), ({"direction": 1}, {"direction": -1}))

    def stability(self, frame, mode, signs, delay):
        result = {}

        def collect(rows, columns, scores, errors):
            result.update(stability_metrics(rows, columns, signs, mode == "cross_sectional", delay, scores, errors))

        labels = frame.drop(columns=["signal", "reference"])
        signals = {"c": frame.signal.to_numpy(), "r": frame.reference.to_numpy()}
        common_scores(labels, signals, mode, len(labels), on_common=collect)
        return result

    def test_daily_clusters_keep_decision_weights_and_directions_on_exact_delays(self):
        step = MINUTE // 2
        x = np.tile(np.arange(5.), 5)
        frame = pd.DataFrame({"ts": np.repeat([0, step, 4 * step, 9 * step, DAY], 5), "instrument": x,
                              "target": x * np.repeat([1, -1, 1, -1, 1], 5)})
        frame["signal"] = -frame.target
        frame["reference"] = frame.target.where(frame.ts == DAY, -frame.target)
        frame["askToBidTarget"] = -frame.target
        delay = delayed_target(frame, {"evaluationMode": "cross_sectional", "decisionIntervalSeconds": 30})
        matched = self.stability(frame, "cross_sectional", {"c": -1, "r": 1}, delay)
        item = matched["r"]
        self.assertEqual(item["days"], 2)
        # Four decisions gain two each, one gains zero. The centered day totals are +/−0.32.
        self.assertAlmostEqual(item["meanGain"], 1.6)
        self.assertAlmostEqual(item["standardError"], .64)
        self.assertEqual(item["askToBid"]["groups"], 5)
        self.assertAlmostEqual(item["askToBid"]["candidate"], -1.)
        self.assertAlmostEqual(item["askToBid"]["currentCandidate"], 1.)
        self.assertEqual(item["delayed"], {"minutes": .5, "groups": 1, "currentCandidate": 1.,
                                            "currentReference": -1., "candidate": -1., "reference": 1.})
        crossed = frame.assign(midpointTarget=frame.target, target=frame.askToBidTarget)
        delay = delayed_target(crossed, {"evaluationMode": "cross_sectional", "decisionIntervalSeconds": 30})
        item = self.stability(crossed, "cross_sectional", {"c": -1, "r": 1}, delay)["r"]
        self.assertAlmostEqual(item["meanGain"], -1.6)
        self.assertNotIn("askToBid", item)
        self.assertAlmostEqual(item["midpoint"]["currentCandidate"], -1.)
        self.assertAlmostEqual(item["midpoint"]["candidate"], 1.)
        self.assertAlmostEqual(item["delayed"]["candidate"], 1.)
        frame.loc[frame.ts == 9 * step, "ts"] = DAY - step
        frame["targetTs"] = frame.ts + MINUTE
        matched = self.stability(frame, "cross_sectional", {"c": -1, "r": 1}, None)
        self.assertTrue(matched["r"]["overlappingDays"])
        self.assertNotIn("delayed", matched["r"])

    def test_native_stability_weights_instruments_after_streams_and_preserves_subsecond_step(self):
        t = np.tile(np.arange(20), 3)
        frame = pd.DataFrame({"ts": t * 250_000_000, "instrument": np.repeat(list("AAB"), 20),
                              "bar_type": np.repeat(list("xyz"), 20), "target": t, "reference": t})
        frame["signal"] = frame.target.where(frame.instrument == "A", -frame.target)
        delay = delayed_target(frame, {"evaluationMode": "time_series"})
        frame["midpointTarget"] = (-frame.target).where(frame.bar_type != "y")
        self.assertFalse(self.stability(frame, "time_series", {"c": 1}, delay))
        item = self.stability(frame, "time_series", {"c": 1, "r": -1}, delay)["r"]
        self.assertAlmostEqual(item["meanGain"], 1.)
        self.assertNotIn("standardError", item)
        self.assertEqual(item["midpoint"], {"groups": 2, "currentCandidate": 0., "currentReference": -1.,
                                             "candidate": 0., "reference": 1.})
        self.assertEqual(item["delayed"], {"minutes": 1 / 240, "groups": 3, "currentCandidate": 0.,
                                           "currentReference": -1., "candidate": 0., "reference": -1.})

    def test_daily_native_uncertainty_keeps_full_stream_ranks_and_short_days(self):
        t = np.arange(30)
        day = np.repeat([0, 1, 2], [20, 8, 2])
        signal = np.r_[t[:20][::-1], t[20:28][::-1], t[28:][::-1]]
        frame = pd.DataFrame({"ts": t * MINUTE + day * DAY, "instrument": "A", "target": t,
                              "signal": signal, "reference": t})
        item = self.stability(frame, "time_series", {"c": 1, "r": 1}, None)["r"]
        # Within-day reranking would lose the last day and report a gap of -2.
        gain = np.corrcoef(signal, t)[0, 1] - 1
        terms = (signal - t) * (t - t.mean()) / np.sum((t - t.mean()) ** 2)
        errors = np.bincount(day, weights=terms - gain / len(t))
        self.assertEqual(item["days"], 3)
        self.assertAlmostEqual(item["meanGain"], gain)
        self.assertAlmostEqual(item["standardError"], np.sqrt(1.5 * errors.dot(errors)))

    def test_reserved_and_duplicate_factor_ids_cannot_shadow_builtin_controls(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            pd.DataFrame(columns=["ts", "instrument", "target"]).to_parquet(
                path / "decision_labels.parquet", index=False)
            for ids in (["control:trailing-return:3"], ["child", "child"]):
                config = {"evaluationMode": "cross_sectional", "nanLimit": 0.3,
                          "fixedReturnControlLag": 3, "factors": [
                              {"id": i, "kind": "candidate"} for i in ids]}
                with self.assertRaisesRegex(ValueError, "Duplicate or reserved"):
                    compare_snapshot(path, config, score_frame)

    def test_partition_uses_independent_snapshots_and_horizon_labels(self):
        from nautilus_trader.persistence.catalog import ParquetDataCatalog
        from test_research_catalog import bar, LAST, MINUTE, START

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            uri = (root / "catalog").as_uri()
            catalog = ParquetDataCatalog.from_uri(uri)
            catalog.write_data([bar(LAST, i, 100 + i) for i in range(6)])
            snapshots = []
            for a, b in [(0, 3), (3, 6)]:
                window = {"startNs": str(START.value + a * MINUTE), "endExclusiveNs": str(START.value + b * MINUTE)}
                out = root / str(a)
                scope = prepare(uri, START.isoformat(), (START + pd.Timedelta(minutes=6)).isoformat(), 1, {}, out,
                                evaluation_mode="time_series", benchmark_window=window)
                self.assertEqual(scope["queryWindow"], window)
                self.assertEqual(scope["rows"], 3)
                labels = pd.read_parquet(out / "labels.parquet")
                self.assertTrue(np.isnan(labels.target.iloc[-1]))
                self.assertEqual(labels.target.count(), 2)
                snapshots.append(scope["snapshotId"])
            self.assertNotEqual(*snapshots)

    def test_duplicate_native_keys_and_constant_series_share_one_effective_sample(self):
        rows = [(i // 2, asset, "bar", float(i)) for i in range(30) for asset in ["A", "B"]]
        labels = pd.DataFrame(rows, columns=["ts", "instrument", "bar_type", "target"])
        # A is negatively predicted by both signals. Only the candidate has a
        # variable output on B. Its standalone score would include that series.
        parent = np.where(labels.instrument == "A", -labels.target, 1.0)
        candidate = np.where(labels.instrument == "A", 2 * parent + 10, labels.target)
        coverage, scores, copied, failure = common_scores(
            labels, {"derivative": candidate, "parent": parent}, "time_series", len(rows))
        self.assertIsNone(failure)
        self.assertEqual((coverage["pairedRows"], coverage["scoredRows"], coverage["instruments"]), (60, 30, 1))
        self.assertTrue(copied["parent"])
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], -1)
        self.assertEqual(coverage["similarity"]["parent"]["overlap"], .5)
        self.assertFalse(coverage["similarity"]["parent"]["highSimilarity"])
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], scores["parent"]["rank_ic"])

    def test_matched_cross_sections_exclude_constant_decisions_and_detect_sign_recycling(self):
        labels = pd.DataFrame([(t, i, float(i)) for t in range(6) for i in range(8)],
                              columns=["ts", "instrument", "target"])
        parent = labels.target.to_numpy()
        candidate = np.where(labels.ts == 5, 1.0, 10 - parent ** 3)
        coverage, scores, copied, failure = common_scores(
            labels, {"derivative": candidate, "parent": parent}, "cross_sectional", len(labels))
        self.assertIsNone(failure)
        self.assertEqual(coverage["periods"], 5)
        self.assertEqual(coverage["scoredRows"], 40)
        self.assertTrue(copied["parent"])
        self.assertAlmostEqual(coverage["similarity"]["parent"]["rankCorrelation"], -1)
        self.assertAlmostEqual(coverage["similarity"]["parent"]["overlap"], 5 / 6)
        self.assertTrue(coverage["similarity"]["parent"]["highSimilarity"])
        self.assertAlmostEqual(scores["parent"]["rank_ic"], 1)
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], -1)

    def test_duplicate_panel_rows_keep_the_same_asset_vote_in_delayed_comparisons(self):
        rows = pd.DataFrame([(t * MINUTE, i, float(i), float(i), float(-i))
                             for t in range(7) for i in range(6)],
                            columns=["ts", "instrument", "target", "signal", "reference"])
        rows.loc[rows.ts == 0, "signal"] = 1.
        rows["midpointTarget"] = -rows.target
        rows["askToBidTarget"] = rows.target
        repeated = pd.concat([rows, rows[rows.instrument == 2]], ignore_index=True)
        repeated.index += 100
        repeated.loc[repeated.instrument == 2, "signal"] += [1.] * 7 + [-1.] * 7
        repeated.loc[repeated.instrument == 2, "target"] += [4.] * 7 + [-4.] * 7

        def measure(frame):
            delay = delayed_target(frame, {"evaluationMode": "cross_sectional"})
            return self.stability(frame, "cross_sectional", {"c": 1, "r": -1}, delay)

        self.assertEqual(measure(repeated), measure(rows))
        self.assertEqual(measure(repeated.iloc[::-1]), measure(rows))

    def test_panel_overlap_counts_distinct_votes_even_outside_paired_rows(self):
        labels = pd.DataFrame([(t, i, float(i)) for t in range(6) for i in range(8)],
                              columns=["ts", "instrument", "target"])
        repeated = pd.concat([labels, labels])
        x = repeated.target.to_numpy()
        for available in (np.ones(len(x), dtype=bool), np.arange(len(x)) >= len(labels)):
            coverage, _, _, _ = common_scores(repeated, {"c": x, "r": -x}, "cross_sectional",
                                               len(x), eligibility={"c": available})
            self.assertEqual(coverage["scoredRows"], len(labels))
            self.assertEqual(coverage["similarity"]["r"]["overlap"], 1.)
            self.assertTrue(coverage["similarity"]["r"]["highSimilarity"])

    def test_ir_uses_the_same_chronological_blocks_and_instruments(self):
        rng = np.random.default_rng(12)
        labels = pd.DataFrame({"ts": np.tile(np.arange(50), 2), "instrument": np.repeat(["A", "B"], 50),
                               "target": rng.normal(size=100)})
        parent = rng.normal(size=100)
        candidate = rng.normal(size=100)
        candidate[:10] = 1.0
        coverage, scores, _, failure = common_scores(labels, {"c": candidate, "p": parent}, "time_series", 100)
        self.assertIsNone(failure)
        self.assertEqual(coverage["irWindows"], 9)
        # The first series loses one block for both sides. The whole series
        # still contributes to IC and Rank IC; the other instrument is intact.
        parent_ir = []
        for block in range(1, 10):
            a = block * 10
            parent_ir.append(float(labels.target.iloc[a:a + 10].corr(pd.Series(parent[a:a + 10], index=range(a, a+10)))))
        expected = np.mean([np.mean(chunk) / np.std(chunk, ddof=1) for chunk in (parent_ir[:4], parent_ir[4:])])
        self.assertAlmostEqual(scores["p"]["icir"], expected)
        self.assertAlmostEqual(scores["p"]["rank_ic"], evaluate(
            labels.assign(factor=parent), evaluation_mode="time_series")["scores"]["rank_ic"])

    def test_empty_decision_panel_returns_a_coverage_failure(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            pd.DataFrame(columns=["ts", "instrument", "target"]).to_parquet(path / "decision_labels.parquet", index=False)
            result = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": 0.3,
                                            "factors": [{"kind": "candidate", "id": "c", "code": "def factor(df): pass"}]},
                                      score_frame)
        self.assertEqual(result["scope"]["scoringRows"], 0)
        self.assertEqual({row["failure"] for row in result["standalone"]}, {"INSUFFICIENT_CROSS_SECTIONS"})
        self.assertEqual({p["status"] for p in result["comparisons"]}, {"unavailable"})

    @unittest.skipUnless(sandbox_available(), "the local Bubblewrap factor worker is unavailable")
    def test_real_worker_separates_standalone_from_incremental_scores_and_skips_bad_references(self):
        rng = np.random.default_rng(17)
        n = 100
        raw = rng.normal(size=n)
        target = raw.copy()
        target[:15] *= -1
        minute = 60_000_000_000
        feature = pd.DataFrame({"ts": np.arange(n) * minute, "instrument": "A", "close": 100 + rng.normal(size=n),
                                "raw": raw, "edge": target + 0.05 * rng.normal(size=n),
                                "quiet": np.arange(n) < 15})
        definitions = [
            {"id": "parent", "kind": "baseline", "code": "def factor(df): return df.raw", "inputs": {"fields": ["raw"]}},
            {"id": "missing", "kind": "baseline", "code": "def factor(df): return df.absent", "inputs": {"fields": ["absent"]}},
            {"id": "malformed", "kind": "baseline", "code": None},
            {"id": "partial", "kind": "baseline", "code": f"def factor(df): return df.raw.mask(df.index.get_level_values('ts') < {20 * minute})"},
            {"id": "copy", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return (2 * df.raw).mask(df.quiet)"},
            {"id": "reverse", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return -df.raw"},
            {"id": "derived", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return df.edge",
             "componentBranchIds": ["copy", "narrow", "unreviewed", "absent"]},
            {"id": "narrow", "kind": "candidate", "parentId": "partial",
             "code": f"def factor(df): return df.edge.mask(df.index.get_level_values('ts') >= {80 * minute})"},
            {"id": "unreviewed", "kind": "candidate", "parentId": "parent",
             "unavailable": "Failed independent review.", "failure": "REVIEW_REJECTED", "coverage": {"scoredRows": 0}},
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            feature.to_parquet(path / "features.parquet", index=False)
            feature[["ts", "instrument"]].assign(target=target).to_parquet(path / "labels.parquet", index=False)
            result = compare_snapshot(path, {"factors": definitions, "benchmarkComparisons": "all", "evaluationMode": "time_series", "horizon": 1,
                                              "targetField": "close", "nanLimit": 0.3}, score_frame)
            directions = {"control:price-level": 1, "control:one-step-return": -1, "control:trailing-return:7": -1}
            again = compare_snapshot(path, {"factors": [definitions[0], {"id": "c", "kind": "candidate", "direction": 1,
                                      "code": "def factor(df): return df.edge"}], "evaluationMode": "time_series",
                                      "horizon": 1, "targetField": "close", "nanLimit": .3, "benchmarkPhase": "evaluation",
                                      "benchmarkComparisons": "all", "directions": {**directions, "parent": 1}}, score_frame)
            baseline, *rest = again["comparisons"]
            self.assertEqual(baseline["coverage"]["factorIds"], ["c", "parent"])
            self.assertEqual(baseline["stability"]["delayed"]["groups"], 1)
            self.assertEqual({r["referenceId"]: r["reference"]["direction"] for r in rest}, directions)
            self.assertTrue(all("delta" in r for r in again["comparisons"]))
        json.dumps(result, allow_nan=False)
        rows = {row["id"]: row for row in result["standalone"]}
        self.assertEqual(rows["parent"]["coverage"]["scoredRows"], 100)
        self.assertEqual(rows["copy"]["coverage"]["scoredRows"], 85)
        self.assertGreater(rows["copy"]["scores"]["rank_ic"], rows["parent"]["scores"]["rank_ic"])
        self.assertEqual(rows["missing"]["failure"], "INSUFFICIENT_INPUT_COVERAGE")
        self.assertEqual(rows["malformed"]["failure"], "FACTOR_INPUT")
        self.assertEqual(rows["unreviewed"]["failure"], "REVIEW_REJECTED")
        self.assertEqual(rows["unreviewed"]["coverage"]["scoredRows"], 0)
        self.assertEqual(result["scope"]["instrumentIds"], ["A"])
        pairs = {(p["candidateId"], p["referenceId"]): p for p in result["comparisons"]}
        copy = pairs["copy", "parent"]
        self.assertEqual(copy["status"], "recycled")
        self.assertEqual(copy["delta"]["rank_ic"], 0)
        self.assertEqual(copy["coverage"]["scoredRows"], 85)
        self.assertEqual(pairs["reverse", "parent"]["status"], "recycled")
        self.assertEqual(pairs["derived", "missing"]["status"], "unavailable")
        self.assertEqual(len(rows), len(result["standalone"]))
        self.assertEqual([r["id"] for r in result["standalone"] if r["kind"] == "candidate"],
                         [r["id"] for r in definitions if r["kind"] == "candidate"])
        self.assertNotIn(("copy", "derived"), pairs)
        self.assertEqual(pairs["derived", "copy"]["coverage"]["scoredRows"], 85)
        self.assertEqual(pairs["derived", "narrow"]["coverage"]["scoredRows"], 80)
        self.assertEqual(pairs["derived", "parent"]["coverage"]["scoredRows"], 99)
        self.assertEqual(pairs["derived", "copy"]["referenceKind"], "component")
        self.assertTrue(pairs["derived", "copy"]["diagnostic"])
        self.assertIn("stability", pairs["derived", "copy"])
        self.assertEqual(pairs["derived", "unreviewed"]["status"], "unavailable")
        self.assertIn("not measured", pairs["derived", "absent"]["reason"])
        self.assertNotIn("stability", pairs["derived", "partial"])
        self.assertEqual(pairs["unreviewed", "parent"]["status"], "unavailable")
        self.assertEqual(pairs["narrow", "partial"]["coverage"]["scoredRows"], 60)
        self.assertEqual(pairs["narrow", "partial"]["status"], "unavailable")
        family = ["parent", "control:price-level", "control:one-step-return"]
        for reference in family:
            pair = pairs["derived", reference]
            self.assertEqual(pair["coverage"]["factorIds"], ["derived", *family])
            self.assertEqual(pair["coverage"]["scoredRows"], 99)
            self.assertEqual(pair["coverage"], pairs["derived", "parent"]["coverage"])
            self.assertAlmostEqual(pair["stability"]["meanGain"], pair["delta"]["rank_ic"])
            self.assertEqual(pair["stability"]["delayed"]["groups"], 1)
            self.assertEqual(pair["status"], "better", pair)


if __name__ == "__main__":
    unittest.main()

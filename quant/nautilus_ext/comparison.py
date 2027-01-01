"""Compare native receipts without executing factor code or reconstructing balances."""
from collections import Counter
from datetime import date
from decimal import Decimal
from itertools import pairwise
import json
from statistics import fmean
import sys


def _returns(sessions):
    invalid = {s["date"] for s in sessions["invalidSessions"]}
    previous = None
    result = {}
    for row in sessions.get("daily", []):
        day = row["date"]
        unavailable = day in invalid or (previous is not None and previous in invalid)
        result[day] = previous, None if unavailable else row.get("return")
        previous = day
    return result


def _pnl(study):
    costs = study.get("costs") or {}
    if costs.get("cashReconciled") is False:
        return {}
    if costs.get("status") == "no_fills":
        return dict(net="0", spreadCost="0", commission="0", quoteSidePnl="0")
    return costs.get("pnl") or {}


def _picks(report, left, right):
    if not isinstance(left, dict) or not isinstance(right, dict):
        return
    shared = left.keys() & right.keys()
    actions = Counter((bool(left[t]), bool(right[t])) for t in shared)
    report["pickCoverage"] = dict(
        both=actions[True, True], baselineOnly=actions[True, False], candidateOnly=actions[False, True],
        neither=actions[False, False], missingBaseline=len(right) - len(shared),
        missingCandidate=len(left) - len(shared),
        baselineTies=sum(isinstance(left[t], list) and len(left[t]) > 1 for t in shared),
        candidateTies=sum(isinstance(right[t], list) and len(right[t]) > 1 for t in shared))
    active = len(shared) - actions[False, False]
    if active:
        report["commonDecisions"] = active
        report["samePicks"] = sum(bool(left[t]) and left[t] == right[t] for t in shared)


def _fills(costs):
    # Older receipts may have only a few examples. An empty ledger is known only for zero fills.
    if not costs:
        return None
    rows = [r for key in ("equityFillTimes", "optionFillTimes", "binaryFillTimes")
            for r in costs.get(key) or ()]
    count = costs.get("fills", 0 if costs.get("status") == "no_fills" else None)
    return rows if len(rows) == count else None


def _group_overlap(left, right, clock):
    # Orders have no shared ID. Combine fills at a common clock, including partial fills.
    groups = []
    for rows in (left, right):
        totals = Counter()
        for r in rows:
            if any(r.get(k) is None for k in ("instrument", "side", clock, "quantity")):
                return None
            totals[r["instrument"], r["side"], r[clock]] += Decimal(r["quantity"])
        groups.append(totals)
    a, b = groups
    common = a.keys() & b.keys()
    return dict(baselineGroups=len(a), candidateGroups=len(b), bothGroups=len(common),
                sameQuantity=sum(a[k] == b[k] for k in common))


def _trade(r):
    return (r["instrument"], r["side"], r["submitNs"], r["fillNs"],
            Decimal(r["quantity"]), Decimal(r["price"]), Decimal(r["commission"]))


def _equity_buys(base, candidate):
    # Price times filled shares measures turnover, not cash held or capital at risk.
    groups = []
    for study in (base, candidate):
        costs = study["costs"]
        if costs.get("optionFillTimes") or costs.get("binaryFillTimes"):
            return None
        buys = Counter()
        for r in costs.get("equityFillTimes") or ():
            if r["side"] == "BUY":
                if r.get("price") is None:
                    return None
                buys[r["instrument"], r["submitNs"]] += Decimal(r["quantity"]) * Decimal(r["price"])
        groups.append(buys)
    a, b = groups
    if not (a or b):
        return None
    common = a.keys() & b.keys()

    def amounts(values):
        return dict(groups=len(values), totalUsd=str(sum(values.values())),
                    sharedUsd=str(sum(values[k] for k in common)))

    return dict(sharedGroups=len(common), baseline=amounts(a), candidate=amounts(b))


def _fill_overlap(base, candidate):
    a, b = (_fills(s.get("costs")) for s in (base, candidate))
    if a is None or b is None:
        return None
    submitted = _group_overlap(a, b, "submitNs")
    filled = _group_overlap(a, b, "fillNs")
    identical = None
    if (submitted and filled and (a or b)
            and all(r.get("price") is not None and r.get("commission") is not None for rows in (a, b) for r in rows)):
        identical = len(a) == len(b) and all(_trade(x) == _trade(y) for x, y in zip(a, b))
    return dict(identical=identical, bySubmission=submitted, byFill=filled,
                equityBuys=_equity_buys(base, candidate) if submitted else None)


def _risk(daily, left, right, a, b, complete):
    days = [r["date"] for r in daily]

    def worst(series):
        day = min(days, key=lambda d: series[d][1])
        return dict(date=day, baselineBp=left[day][1] * 10_000, candidateBp=right[day][1] * 10_000)

    losses = Counter((left[d][1] < 0, right[d][1] < 0) for d in days)
    both = losses[True, True]
    baseline = both + losses[True, False]
    return dict(pairedDays=len(days), baselineLossDays=baseline, candidateLossDays=both + losses[False, True],
                bothLossDays=both, lossOverlap=both / baseline if baseline else None,
                baselineWorst=worst(left), candidateWorst=worst(right),
                baselineMaxDrawdown=a.get("maxDrawdown") if complete else None,
                candidateMaxDrawdown=b.get("maxDrawdown") if complete else None)


def _sample(base, candidate, mark):
    x, y = (s["rank"].get(mark, {}).get("rankDecisions") for s in (base, candidate))
    a, b = (s.get("icSamples", {}).get(mark) for s in (base, candidate))
    differences = []
    if x is not None and y is not None and x != y:
        differences.append("clockCount")
    if a and b:
        for key in ("utcDays", "firstAtNs", "lastAtNs", "firstHorizonNs", "pricedPairs"):
            if a[key] != b[key]:
                differences.append(key)
    return dict(status="different" if differences else "unknown", differences=differences)


def compare(base, candidate):
    a, b = base.get("sessions"), candidate.get("sessions")
    report = dict(mode="account" if a else "signal", meanDeltaBp=None, maxGapDays=None,
                  daily=[], excludedDays=0, extremeDay=None, netDelta=None, commissionDelta=None,
                  quoteSidePnlDelta=None, spreadCostDelta=None)
    _picks(report, base.get("factor", {}).get("picks"), candidate.get("factor", {}).get("picks"))
    x, y = base["rank"], candidate["rank"]
    for key in ("scored", "priced", "selectedMeasured"):
        report[key + "Delta"] = y[key] - x[key] if key in x and key in y else None
    for key, mark in (("rankICDelta", "askToBid"), ("bidToAskICDelta", "bidToAsk")):
        left, right = (rank.get(mark, {}).get("rankIC") for rank in (x, y))
        report[key] = None if left is None or right is None else right - left
        report[mark + "Sample"] = _sample(base, candidate, mark)
    if a is None and b is None:
        return report
    if (not a or not b or a.get("currency") != b.get("currency")
            or Decimal(a["openingBalance"]) != Decimal(b["openingBalance"])):
        raise ValueError("Different accounts")

    left, right = _returns(a), _returns(b)
    daily = report["daily"]
    for day in sorted(left.keys() & right.keys()):
        (p, before), (q, after) = left[day], right[day]
        # A return spanning a missing day has a different starting close.
        if p == q and before is not None and after is not None:
            daily.append(dict(date=day, deltaBp=(after - before) * 10_000))
    report["excludedDays"] = len(left.keys() | right.keys()) - len(daily)
    complete = not report["excludedDays"] and all(
        not s["invalidSessions"] and s.get("sessions", len(daily)) == len(daily) for s in (a, b))
    report["fillOverlap"] = _fill_overlap(base, candidate)
    if daily:
        report["risk"] = _risk(daily, left, right, a, b, complete)
        report["meanDeltaBp"] = fmean(d["deltaBp"] for d in daily)
        report["extremeDay"] = max(daily, key=lambda d: abs(d["deltaBp"]))
        dates = (date.fromisoformat(d["date"]) for d in daily)
        report["maxGapDays"] = max(((v - u).days for u, v in pairwise(dates)), default=None)

    if daily and complete:
        first, last = _pnl(base), _pnl(candidate)
        for key in ("net", "spreadCost", "commission", "quoteSidePnl"):
            if key in first and key in last:
                report[key + "Delta"] = str(Decimal(last[key]) - Decimal(first[key]))
    return report


def control_mask(metric, rows):
    """Strictly outperform every standalone control on identical validation dates."""
    if metric not in ("netPnl", "worstBlockNet", "netExBestDay"):
        raise ValueError("Unsupported control metric")

    def read(row):
        sessions = row.get("sessions") or {}
        evidence = sessions.get("stability") or {}
        dates = tuple((b["first"], b["last"]) for b in evidence.get("blocks", []))
        if (len(dates) != 3 or sessions.get("invalidSessions") != 0 or not sessions.get("fills")
                or row.get("status") != "reconciled" or row.get("ineligible")):
            return None
        amount = (sessions if metric == "netPnl" else evidence).get(metric)
        if not isinstance(amount, str):
            return None
        value = Decimal(amount)
        return (dates, value) if value.is_finite() else None

    values = [read(row) for row in rows]
    controls = [value for row, value in zip(rows, values) if row["count"] == 1]
    return [bool(row["count"] > 1 and candidate and len(controls) >= 2 and
                 all(c and c[0] == candidate[0] and candidate[1] > c[1] for c in controls))
            for row, candidate in zip(rows, values)]


if __name__ == "__main__":
    try:
        operation = control_mask if sys.argv[1:] == ["--controls"] else compare
        print(json.dumps(operation(*json.load(sys.stdin)), allow_nan=False))
    except (KeyError, ValueError, ArithmeticError, TypeError):
        sys.exit(2)

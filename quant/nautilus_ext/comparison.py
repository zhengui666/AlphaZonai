"""Compare native receipts without executing factor code or reconstructing balances."""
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
        result[day] = previous, None if day in invalid else row.get("return")
        previous = day
    return result


def _pnl(study):
    costs = study.get("costs", {})
    if costs.get("status") == "no_fills":
        return dict(net="0", spreadCost="0", commission="0", quoteSidePnl="0")
    return costs.get("pnl") or {}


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
    left_picks, right_picks = (s.get("factor", {}).get("picks", {}) for s in (base, candidate))
    active = [t for t in left_picks.keys() & right_picks.keys() if left_picks[t] or right_picks[t]]
    if active:
        report["commonDecisions"] = len(active)
        report["samePicks"] = sum(left_picks[t] == right_picks[t] for t in active)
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
    if daily:
        report["meanDeltaBp"] = fmean(d["deltaBp"] for d in daily)
        report["extremeDay"] = max(daily, key=lambda d: abs(d["deltaBp"]))
        dates = (date.fromisoformat(d["date"]) for d in daily)
        report["maxGapDays"] = max(((v - u).days for u, v in pairwise(dates)), default=None)

    if daily and not report["excludedDays"] and not a["invalidSessions"] and not b["invalidSessions"]:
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

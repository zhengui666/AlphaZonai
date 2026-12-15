"""Post-replay settled-funding diagnostic; no broker claims or order control."""
from bisect import bisect_right
from collections import defaultdict
from decimal import Decimal
from datetime import date, datetime, timezone
from hashlib import sha256
import json
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from session_policy import clock, ns

FILL_LIMIT = 8192
HEX = re.compile(r"[0-9a-f]{64}")


def validate(policy, expected, start, end):
    if (not isinstance(policy, dict) or
            set(policy) != {"version", "calendarAsOfNs", "calendarZone", "calendarEvidenceSha256", "openingEvidenceSha256",
                            "availabilityEvidenceSha256",
                            "openingSettledCash", "sessions"} or
            type(policy["version"]) is not int or policy["version"] != 1 or
            any(not isinstance(policy[k], str) or not HEX.fullmatch(policy[k])
                for k in ("calendarEvidenceSha256", "openingEvidenceSha256", "availabilityEvidenceSha256")) or
            not isinstance(policy["calendarZone"], str) or not 1 <= len(policy["calendarZone"]) <= 64 or
            not isinstance(policy["openingSettledCash"], str) or
            not re.fullmatch(r"(?:0|[1-9][0-9]{0,15})(?:\.[0-9]{1,8})?", policy["openingSettledCash"]) or
            not isinstance(policy["sessions"], list) or not 1 <= len(policy["sessions"]) <= 256 or
            clock(policy["calendarAsOfNs"]) > start):
        raise ValueError("Invalid as-of settlement audit policy")
    try:
        zone = ZoneInfo(policy["calendarZone"])
    except (ValueError, ZoneInfoNotFoundError) as exc:
        raise ValueError("Invalid settlement audit calendar zone") from exc

    def day(t):
        return datetime.fromtimestamp(t // 10**9, timezone.utc).astimezone(zone).date()

    rows, previous, previous_day = [], start, None
    for item in policy["sessions"]:
        if not isinstance(item, list) or len(item) != 4:
            raise ValueError("Invalid settlement audit session")
        open_ns, close_ns, earliest = map(clock, item[:3])
        release = None if item[3] is None else clock(item[3])
        if not previous <= open_ns < close_ns <= end or earliest < close_ns or release is not None and release < earliest:
            raise ValueError("Invalid settlement audit session or availability")
        local_day = day(open_ns)
        if day(close_ns - 1) != local_day or day(earliest) <= local_day or (
                previous_day is not None and local_day <= previous_day):
            raise ValueError("Settlement audit requires distinct trading dates and no same-date credit")
        rows.append((open_ns, close_ns, earliest, release))
        previous_day = local_day
        previous = close_ns
    digest = sha256(json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    if digest != expected:
        raise ValueError("Settlement audit policy digest mismatch")
    return rows, digest


def reconcile(evidence, opening, fills):
    """Classify same-clock buy groups against lower/upper settled-cash balances."""
    policy, rows, digest = evidence
    if Decimal(policy["openingSettledCash"]) != opening:
        raise ValueError("Settlement audit opening cash is not proven settled in this scope")
    starts = [r[0] for r in rows]
    buys, known, possible = defaultdict(Decimal), defaultdict(Decimal), defaultdict(Decimal)
    for t, buy, notional, fee in fills:
        i = bisect_right(starts, t) - 1
        if i < 0 or t >= rows[i][1] or notional <= 0 or fee < 0 or not buy and fee > notional:
            raise ValueError("Settlement audit fill outside supported evidence")
        if buy:
            buys[t] += notional + fee
        else:
            _, _, earliest, release = rows[i]
            pending = notional - fee
            if release is not None:
                known[release] += pending
            possible[release if release is not None else earliest] += pending
    lower, upper = opening, opening
    kiter, piter = iter(sorted(known.items())), iter(sorted(possible.items()))
    k, p = next(kiter, None), next(piter, None)
    covered = insufficient = unresolved = 0
    for t, debit in sorted(buys.items()):
        while k and k[0] < t:
            lower += k[1]
            k = next(kiter, None)
        while p and p[0] <= t:
            upper += p[1]
            p = next(piter, None)
        if lower >= debit:
            covered += 1
        elif upper < debit:
            insufficient += 1
        else:
            unresolved += 1
        # Original fills remain charged even when evidence does not permit funding.
        lower -= debit
        upper -= debit
    status = ("insufficient" if insufficient else "unresolved" if unresolved else
              "covered" if covered else "no_purchases")
    return {"version": 1, "scope": "simulated_settled_cash_diagnostic", "status": status,
            "policySha256": digest, "buyGroups": len(buys), "coveredGroups": covered,
            "insufficientGroups": insufficient, "unresolvedGroups": unresolved}


def execution_days(samples):
    """Hold executed quantities fixed as each daily mark moves from midpoint to cash."""
    gains = dict(count=0, positiveAtQuotes=0, positiveAtFill=0, positiveBeforeFees=0, positiveNet=0, flatNet=0,
                 negativeNet=0, lostAtQuotes=0, lostAtFill=0, lostAtRounding=0, lostAtFees=0)
    result = dict(idle=0, unpriced=0, measured=0, otherNetWins=0, midpointGains=gains)
    for row in samples:
        if not row["fills"]:
            result["idle"] += 1
            continue
        if "execution" not in row:
            result["unpriced"] += 1
            continue
        result["measured"] += 1
        legs = row["execution"]
        mid = Decimal(legs["midpoint"])
        net = Decimal(row["saleCredit"]) - Decimal(row["buyDebit"])
        if mid <= 0:
            result["otherNetWins"] += net > 0
            continue
        crossed = mid - Decimal(legs["spreadCost"])
        gross = net + Decimal(legs["commission"])
        filled = gross + Decimal(legs.get("roundingCost", "0"))
        gains["count"] += 1
        gains["positiveAtQuotes"] += crossed > 0
        gains["positiveAtFill"] += filled > 0
        gains["positiveBeforeFees"] += gross > 0
        gains["positiveNet" if net > 0 else "flatNet" if net == 0 else "negativeNet"] += 1
        if net <= 0:
            # A favorable fill can restore a crossed loss before commissions.
            if gross > 0:
                gains["lostAtFees"] += 1
            elif filled > 0:
                gains["lostAtRounding"] += 1
            else:
                gains["lostAtFill" if crossed > 0 else "lostAtQuotes"] += 1
    return result


def daily_funding(metrics, sessions, calendar_zone, *, after_settlement=False, breadth_catalog=None, breadth_band=0.2):
    """Review a flat daily receipt with settled opening cash and a specified sale credit convention."""
    cash = metrics["cashAudit"]
    samples = cash.get("daily", {}).get("samples")
    if (cash["status"] != "reconciled" or not samples or len(samples) + 1 != cash["checkpoints"]
            or Decimal(samples[-1]["closingCash"]) != Decimal(cash["closingCash"])):
        raise ValueError("Expected a reconciled daily cash receipt")
    if any(not {"fills", "buyDebit", "saleCredit"} <= sample.keys() for sample in samples):
        raise ValueError("Daily funding requires per-session fills, buyDebit and saleCredit")
    zone = ZoneInfo(calendar_zone)
    start, end = (ns(datetime.fromisoformat(metrics[k])) for k in ("first", "endExclusive"))
    settled = Decimal(cash["openingCash"])
    pending = defaultdict(Decimal)
    shortfalls, untimed, outside = {}, [], []
    dated = []
    i = 0
    for session in sessions:
        day = session["date"]
        opened, closed = (ns(datetime.fromisoformat(day + "T" + session[k]).replace(tzinfo=zone))
                          for k in ("open", "close"))
        if opened >= end or closed <= start:
            continue
        if i >= len(samples) or not opened <= clock(samples[i]["atNs"]) <= closed:
            raise ValueError(f"Daily receipt does not match calendar at {day}")
        row = samples[i]
        if breadth_catalog is not None:
            dated.append((session, row))
        i += 1
        if row["fills"]:
            if "fillTimeNs" in row:
                first, last = map(clock, row["fillTimeNs"])
                if not opened <= first <= last < closed or last > clock(row["atNs"]):
                    outside.append(day)
            else:
                untimed.append(day)
        today, due = map(date.fromisoformat, (day, session["settlement_date"]))
        if due <= today:
            raise ValueError(f"Expected a later settlement date for {day}")
        # Settlement days can fall between two market sessions.
        for release in list(pending):
            if release < today or (release == today and not after_settlement):
                settled += pending.pop(release)
        debit, credit = Decimal(row["buyDebit"]), Decimal(row["saleCredit"])
        if debit < 0 or credit < 0:
            raise ValueError("Expected nonnegative daily purchases and sale proceeds")
        if debit and debit > settled:
            shortfalls[day] = str(debit - settled)
        settled -= debit
        pending[due] += credit
        if settled + sum(pending.values()) != Decimal(row["closingCash"]):
            raise ValueError(f"Daily cash does not reconcile at {day}")
    if i != len(samples):
        raise ValueError("Incomplete trading calendar for daily receipt")
    timing = "first_open_after_settlement_date" if after_settlement else "before_settlement_date_open"
    result = {"sessions": i, "currency": cash["currency"], "release": timing,
              "executionDays": execution_days(samples),
              "closingSettledCash": str(settled), "unsettledSales": str(sum(pending.values())),
              "shortfalls": shortfalls, "untimedSessions": untimed, "outsideSessions": outside}
    if breadth_catalog is not None:
        from strategy_statistics import daily_breadth
        result["breadth"] = daily_breadth(dated, breadth_catalog, zone, breadth_band)
    return result


if __name__ == "__main__":
    import argparse
    from pathlib import Path

    parser = argparse.ArgumentParser(description=daily_funding.__doc__)
    parser.add_argument("--receipt", required=True, type=Path)
    parser.add_argument("--sessions", required=True, type=Path)
    parser.add_argument("--timezone", required=True)
    parser.add_argument("--after-settlement", action="store_true",
                        help="Wait until the first trading open strictly after the settlement date")
    parser.add_argument("--breadth-catalog", help="Daily LAST catalog with next-midnight releases. Supply instruments per session.")
    parser.add_argument("--breadth-band", type=float, default=0.2, help="Symmetric neutral band for net advance share")
    args = parser.parse_args()
    catalog = None
    if args.breadth_catalog:
        from nautilus_trader.persistence.catalog import ParquetDataCatalog
        catalog = ParquetDataCatalog.from_uri(args.breadth_catalog)
    print(json.dumps(daily_funding(json.loads(args.receipt.read_bytes())["metrics"],
                                   json.loads(args.sessions.read_bytes()), args.timezone,
                                   after_settlement=args.after_settlement, breadth_catalog=catalog,
                                   breadth_band=args.breadth_band)))

"""Post-replay settled-funding diagnostic; no broker claims or order control."""
from bisect import bisect_right
from collections import defaultdict
from decimal import Decimal
from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from session_policy import clock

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

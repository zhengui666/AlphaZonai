"""Validate and bind a backtest-only operator session specification."""
from bisect import bisect_right
from datetime import datetime, timezone
from hashlib import sha256
import json
import re

MAX_SESSIONS = 4096


def ns(dt):
    delta = dt - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return (delta.days * 86400 + delta.seconds) * 10**9 + delta.microseconds * 1000


def clock(text):
    if not isinstance(text, str) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", text):
        raise ValueError("Invalid session policy nanosecond clock")
    return int(text)


def validate_policy(policy, start, end):
    required = {"version", "calendar", "coverageSha256", "maxCloseQuoteAgeNs", "windows"}
    if (not isinstance(policy, dict) or
            set(policy) not in (required, required | {"noTrading"}) or
            type(policy["version"]) is not int or policy["version"] != 1 or
            not isinstance(policy["calendar"], str) or
            not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}", policy["calendar"]) or
            not isinstance(policy["coverageSha256"], str) or
            not re.fullmatch(r"[0-9a-f]{64}", policy["coverageSha256"]) or
            not isinstance(policy["windows"], list) or not 1 <= len(policy["windows"]) <= MAX_SESSIONS):
        raise ValueError("Invalid session policy")
    age = clock(policy["maxCloseQuoteAgeNs"])
    if not 0 < age <= 60_000_000_000:
        raise ValueError("Invalid session policy close quote age")
    sessions = []
    previous = start
    for row in policy["windows"]:
        if not isinstance(row, list) or len(row) != 2:
            raise ValueError("Invalid session policy window")
        opened, closed = map(clock, row)
        if not start <= opened < closed <= end or not previous <= opened or age >= closed - opened:
            raise ValueError("Invalid session policy window geometry")
        previous = closed
        sessions.append((opened, closed))
    if "noTrading" in policy:
        prohibition = policy["noTrading"]
        if (not isinstance(prohibition, dict) or set(prohibition) != {"evidenceSha256", "windows"} or
                not isinstance(prohibition["evidenceSha256"], str) or
                not re.fullmatch(r"[0-9a-f]{64}", prohibition["evidenceSha256"]) or
                not isinstance(prohibition["windows"], list) or not 1 <= len(prohibition["windows"]) <= MAX_SESSIONS):
            raise ValueError("Invalid no-trading policy")
        opens = [opened for opened, _ in sessions]
        previous = start
        for row in prohibition["windows"]:
            if not isinstance(row, list) or len(row) != 2:
                raise ValueError("Invalid no-trading window")
            trigger, earliest_end = map(clock, row)
            i = bisect_right(opens, trigger) - 1
            if i < 0 or not previous <= trigger < earliest_end <= sessions[i][1]:
                raise ValueError("Invalid no-trading window geometry")
            previous = earliest_end
    return sha256(json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

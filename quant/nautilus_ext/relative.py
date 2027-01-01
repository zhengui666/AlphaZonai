"""Reporting only. Compare a native account path with a venue's external reference."""
import csv
import json
from bisect import bisect_left
from datetime import date
from math import isfinite, prod
from pathlib import Path

from nautilus_trader.indicators import RateOfChange, RateOfChangeMode


def performance_benchmark(sessions, rule, observations):
    """Match daily returns. Never compare a partial reference with the full account."""
    dates = sorted(observations)
    rows = sessions["daily"]
    roc = RateOfChange(1, mode=RateOfChangeMode.Fraction)
    matched = []
    for row in rows:
        day = row["date"]
        i = bisect_left(dates, day)
        previous = dates[i - 1] if i else None
        change = None
        if previous and (date.fromisoformat(day) - date.fromisoformat(previous)).days <= 7:
            if rule["kind"] == "annual_percent":
                # Previous dated yield, ACT/365 simple accrual per UTC session.
                change = observations[previous] / 36500
            elif rule["kind"] == "close" and day in observations and observations[previous] > 0:
                roc.reset()
                roc.update_raw(observations[previous])
                roc.update_raw(observations[day])
                change = roc.value
        row["referenceReturn"] = change
        row["excessReturn"] = None
        if change is not None and row.get("return") is not None:
            row["excessReturn"] = row["return"] - change
            matched.append(change)
    total = excess = None
    if rows and len(matched) == len(rows) and not sessions.get("invalidSessions") and sessions.get("totalReturn") is not None:
        total = prod(1 + r for r in matched) - 1
        excess = sessions["totalReturn"] - total
    sessions["performanceBenchmark"] = dict(name=rule["name"], kind=rule["kind"], matched=len(matched),
                                            sessions=len(rows), totalReturn=total, excessReturn=excess)


def compare_account(sessions, venue, directory=Path("/catalog/benchmarks")):
    config = directory / "venues.json"
    if not sessions or not sessions.get("daily") or not config.is_file():
        return
    rule = json.loads(config.read_text()).get(venue)
    if not rule:
        return
    observations = {}
    source = directory / rule["file"]
    if source.is_file():
        with source.open() as stream:
            for row in csv.DictReader(stream):
                if row["value"] and isfinite(value := float(row["value"])):
                    observations[row["date"]] = value
    performance_benchmark(sessions, rule, observations)

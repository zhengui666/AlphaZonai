"""Check dated share observations against the preceding released daily SIP closes."""
import argparse
from collections import Counter, defaultdict
import csv
from datetime import date, datetime
from decimal import Decimal
import gzip
import json
from pathlib import Path

from nautilus_trader.model.data import Bar
from nautilus_trader.persistence.catalog import ParquetDataCatalog

from sip_trade_bars import NY


def records(path):
    with (gzip.open if path.suffix == ".gz" else open)(path, "rt", newline="") as stream:
        return list(csv.DictReader(stream))


def released_closes(catalog, requested):
    closes = defaultdict(dict)
    stamps = set().union(*requested.values())
    if stamps:
        kinds = sorted(f"{name}-1-DAY-LAST-EXTERNAL" for name in requested)
        for bar in catalog.query(Bar, identifiers=kinds, start=min(stamps), end=max(stamps)):
            t, name = bar.ts_init, str(bar.bar_type.instrument_id)
            if t not in requested.get(name, ()):
                continue
            if t in closes[name]:
                raise ValueError(f"Duplicate daily Bar for {name} at {t}")
            if bar.volume > 0 and bar.close > 0:
                closes[name][t] = bar.close.as_decimal()
    return closes


def assess(row, prior, history, prices, lower, upper, max_age, basis="", price_basis=""):
    if row["status"] != "ready":
        return "unresolved"
    if row["instrument_id"] != row["prior_instrument_id"]:
        return "issue_change"
    if not prior or (row["prior_date"], int(row["prior_release_ns"])) != prior:
        return "calendar_mismatch"
    day, stamp = prior
    cutoff = int(row["formation_ns"])
    if not 0 < int(row["available_ns"]) < cutoff or stamp >= cutoff:
        return "unavailable"
    age = (date.fromisoformat(day) - date.fromisoformat(row["as_of"])).days
    shares = Decimal(row["shares"])
    if age < 0 or not shares.is_finite() or shares <= 0:
        return "invalid_shares"
    if age > max_age:
        return "stale_shares"
    if basis and (row["as_of"] < basis or day < basis):
        return "share_basis_change"
    if day < price_basis:
        return "price_basis_change"
    row["observed_sessions"] = len(prices)
    if stamp not in prices:
        return "missing_close"
    cap = prices[stamp] * shares
    row.update(prior_close=prices[stamp], market_cap=cap)
    if len(prices) < history:
        return "incomplete_history"
    return "in_range" if lower <= cap <= upper else "outside_range"


def classify(catalog, sessions, requests, lower, upper, history, max_age, changes=()):
    if not 0 < lower <= upper or history < 1 or max_age < 0:
        raise ValueError("Expected positive capitalization bounds, session count and nonnegative share age")
    calendar = [(r["source_date"], int(r["recorded_ts_init_ns"])) for r in sessions]
    if any(day >= next_day or t >= next_t for (day, t), (next_day, next_t) in zip(calendar, calendar[1:])):
        raise ValueError("Expected ordered sessions and daily releases")
    positions = {day: i for i, (day, _) in enumerate(calendar)}
    effective = defaultdict(list)
    for change in changes:
        start = date.fromisoformat(change["effective_date"]).isoformat()
        available = int(change["available_ns"])
        if available <= 0:
            raise ValueError("Expected a public timestamp for each share basis change")
        kind = change.get("basis_kind") or "shares"
        if kind not in ("shares", "price"):
            raise ValueError("Expected basis_kind shares or price")
        effective[change["instrument_id"]].append((start, available, kind))
    groups = defaultdict(list)
    for row in requests:
        groups[int(row["formation_ns"])].append(row)
    months = defaultdict(list)
    for stamp, group in sorted(groups.items()):
        day = datetime.fromtimestamp(stamp // 10**9, NY).date().isoformat()
        i = positions.get(day, 0)
        prior = calendar[i-1] if i else None
        stamps = {t: d for d, t in calendar[max(0, i-history):i] if t < stamp}
        months[day[:7]].append((day, prior, stamps, group))
    # Share the catalog read, never the lookback window.
    for batch in months.values():
        requested = defaultdict(set)
        for _, _, stamps, group in batch:
            for row in group:
                if row["status"] == "ready":
                    requested[row["instrument_id"]].update(stamps)
        closes = released_closes(catalog, requested)
        for day, prior, stamps, group in batch:
            for request in group:
                row = request.copy()
                key = row["instrument_id"]
                stream = closes[key]
                # A spin-off can change the raw price basis without changing parent share units.
                known = [(d, kind) for d, t, kind in effective.get(key, ())
                         if d <= day and t < int(row["formation_ns"])]
                basis = max((d for d, _ in known), default="")
                shares = max((d for d, kind in known if kind == "shares"), default="")
                if basis:
                    row["basis_from"] = basis
                prices = {t: stream[t] for t, d in stamps.items() if t in stream and d >= basis}
                row["eligibility"] = assess(row, prior, history, prices, lower, upper, max_age, shares, basis)
                yield row


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("catalog", "sessions", "requests", "output"):
        parser.add_argument("--" + field, type=Path, required=True)
    parser.add_argument("--min-cap", type=Decimal, required=True)
    parser.add_argument("--max-cap", type=Decimal, required=True)
    parser.add_argument("--history-sessions", type=int, default=1)
    parser.add_argument("--max-share-age-days", type=int, required=True)
    parser.add_argument("--share-basis-changes", type=Path, help="CSV with instrument_id,effective_date,available_ns and optional basis_kind (shares or price)")
    args = parser.parse_args()
    requests = records(args.requests)
    rows = classify(ParquetDataCatalog(str(args.catalog.resolve())), records(args.sessions), requests,
                    args.min_cap, args.max_cap, args.history_sessions, args.max_share_age_days,
                    records(args.share_basis_changes) if args.share_basis_changes else ())
    fields = [*requests[0], "eligibility", "observed_sessions", "prior_close", "market_cap"]
    if args.share_basis_changes:
        fields.append("basis_from")
    counts = Counter()
    with args.output.open("x", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields)
        writer.writeheader()
        for row in rows:
            writer.writerow(row)
            counts[row["eligibility"]] += 1
    print(json.dumps(counts, sort_keys=True))

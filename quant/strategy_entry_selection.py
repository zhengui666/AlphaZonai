"""Compare filled and missed buy IOC shares at a common pre-fee quote horizon."""
from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal
import json

from session_policy import clock, ns

SECOND = 10**9


def day(t):
    return datetime.fromtimestamp(t // SECOND, timezone.utc).date().isoformat()


def quote_key(quote):
    if quote is not None:
        return (clock(quote["eventNs"]), clock(quote["receiptNs"]),
                *(Decimal(quote[k]) for k in ("bid", "ask", "bidSize", "askSize")))


def fresh(quote, t, age, strict):
    event, receipt, bid, ask, bids, asks = quote
    return (t - age <= event <= receipt <= t - int(strict)
            and 0 < bid <= ask and bids > 0 and asks > 0)


def exclude(arm, reason, row):
    qty, filled = Decimal(row["quantity"]), Decimal(row["filled"])
    kind = "full" if filled == qty else "partial" if filled else "empty"
    group = arm["excluded"].setdefault(reason, {}).setdefault(kind, dict(
        tickets=0, requested=Decimal(0), knownAskNotional=Decimal(0), missingAsk=0))
    group["tickets"] += 1
    group["requested"] += qty
    if row["quote"] and Decimal(row["quote"]["ask"]) > 0:
        group["knownAskNotional"] += qty * Decimal(row["quote"]["ask"])
    else:
        group["missingAsk"] += 1


def index(metrics, dates):
    audit = metrics["cashAudit"]
    for sample in audit.get("daily", {}).get("samples", []):
        dates.add(day(clock(sample["atNs"])))
    rows = audit["execution"]["buyIocs"]
    arm = dict(tickets=len(rows), submitted=0, excluded={})
    groups = defaultdict(list)
    for row in rows:
        submitted = row["submittedNs"]
        arm["submitted"] += submitted is not None
        if row["status"] in ("DENIED", "REJECTED"):
            exclude(arm, row["status"].lower(), row)
        elif not row["terminal"]:
            exclude(arm, "unresolved", row)
        elif submitted is None or row["limit"] is None:
            exclude(arm, "missingSubmission" if submitted is None else "missingLimit", row)
        else:
            t = clock(submitted)
            dates.add(day(t))
            groups[row["instrument"], clock(row["createdNs"]), t].append(row)
    return arm, groups


def order_groups(left, right):
    for key in sorted(left.keys() | right.keys()):
        x, y = left[key], right[key]
        if max(len(x), len(y)) <= 1:
            yield key, x, y
            continue
        # Same-clock orders can still have distinct, uniquely matchable terms.
        terms = defaultdict(lambda: ([], []))
        for i, rows in enumerate((x, y)):
            for row in rows:
                terms[Decimal(row["quantity"]), Decimal(row["limit"]), quote_key(row["quote"])][i].append(row)
        for x, y in terms.values():
            yield key, x, y


def endpoint(catalog, instrument, start, stop, age, strict):
    from nautilus_trader.model.data import QuoteTick
    from bridge import catalog_batches

    tick = None
    for batch in catalog_batches(catalog, QuoteTick, identifiers=[instrument],
                                 start=max(start, stop - age), end=stop - int(strict)):
        if batch:
            tick = batch[-1]
    if tick is None:
        return None, "missingEndpoint"
    # A stale or invalid final update cannot be replaced by an earlier valid one.
    quote = (tick.ts_event, tick.ts_init, tick.bid_price.as_decimal(), tick.ask_price.as_decimal(),
             tick.bid_size.as_decimal(), tick.ask_size.as_decimal())
    return (quote[2], None) if fresh(quote, stop, age, strict) else (None, "invalidEndpoint")


def compare(first, second, catalog, horizon_seconds, max_age_seconds, strict_before=False):
    if horizon_seconds <= 0 or max_age_seconds < 0:
        raise ValueError("Expected positive horizon and nonnegative quote age")
    start = max(ns(datetime.fromisoformat(m["first"])) for m in (first, second))
    end = min(ns(datetime.fromisoformat(m["endExclusive"])) for m in (first, second))
    age = max_age_seconds * SECOND
    dates = set()
    a, left = index(first, dates)
    b, right = index(second, dates)
    priced, unpriced = [], defaultdict(int)
    shares = dict(both=Decimal(0), firstOnly=Decimal(0), secondOnly=Decimal(0), neither=Decimal(0))
    for key, x, y in order_groups(left, right):
        if len(x) != 1 or len(y) != 1:
            reason = "ambiguous" if max(len(x), len(y)) > 1 else "oneSided"
            for arm, rows in ((a, x), (b, y)):
                for row in rows:
                    exclude(arm, reason, row)
            continue
        u, v = x[0], y[0]
        instrument, _, t = key
        stop = t + horizon_seconds * SECOND
        q, entry = Decimal(u["quantity"]), quote_key(u["quote"])
        if q != Decimal(v["quantity"]):
            reason = "differentQuantity"
        elif Decimal(u["limit"]) != Decimal(v["limit"]):
            reason = "differentLimit"
        elif entry is None or v["quote"] is None:
            reason = "missingEntry"
        elif entry != quote_key(v["quote"]):
            reason = "differentQuote"
        elif not start <= t < stop < end:
            reason = "outsideReceipt"
        elif not fresh(entry, t, age, strict_before):
            reason = "invalidEntry"
        else:
            bid, reason = endpoint(catalog, instrument, start, stop, age, strict_before)
            if bid is not None:
                f, g = Decimal(u["filled"]), Decimal(v["filled"])
                shares["both"] += min(f, g)
                shares["firstOnly"] += max(0, f - g)
                shares["secondOnly"] += max(0, g - f)
                shares["neither"] += q - max(f, g)
                priced.append((day(t), q, entry[3], bid - entry[3], (f, g)))
                continue
        if reason not in ("differentQuantity", "differentLimit", "differentQuote"):
            unpriced[reason] += 1
        exclude(a, reason, u)
        exclude(b, reason, v)

    total = sum((q * ask for _, q, ask, _, _ in priced), Decimal(0))
    daily = {date: dict(date=date, priced=0) for date in sorted(dates)}
    for date, *_ in priced:
        daily[date]["priced"] += 1
    for i, (name, arm) in enumerate((("first", a), ("second", b))):
        # Both the proportional fill benchmark and contribution denominator span the full window.
        p = sum(fills[i] * ask for _, _, ask, _, fills in priced) / total if total else None
        contributions = defaultdict(Decimal)
        for date, q, _, move, fills in priced:
            contributions[date] += (fills[i] - p * q) * move
        arm["filledNotionalFraction"] = float(p) if total else None
        arm["selection"] = float(sum(contributions.values()) / total) if total else None
        for date, row in daily.items():
            row[name] = float(contributions[date] / total) if total else None
    status = ("no_priced_pairs" if not total else "measured" if shares["firstOnly"] or shares["secondOnly"]
              else "no_discordant_shares")
    return dict(status=status, horizonSeconds=horizon_seconds, maxAgeSeconds=max_age_seconds,
                strictBefore=strict_before, first=a, second=b, priced=len(priced), unpriced=dict(unpriced),
                requestedNotional=total, shares=shares, dailyUtc=list(daily.values()),
                firstMinusSecond=a["selection"] - b["selection"] if status == "measured" else None)


if __name__ == "__main__":
    import argparse
    from pathlib import Path
    from nautilus_trader.persistence.catalog import ParquetDataCatalog

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--first", required=True, type=Path)
    parser.add_argument("--second", required=True, type=Path)
    parser.add_argument("--catalog", required=True, type=Path)
    parser.add_argument("--horizon-seconds", required=True, type=int)
    parser.add_argument("--max-age-seconds", required=True, type=int)
    parser.add_argument("--strict-before", action="store_true")
    args = parser.parse_args()
    print(json.dumps(compare(json.loads(args.first.read_bytes())["metrics"],
                             json.loads(args.second.read_bytes())["metrics"],
                             ParquetDataCatalog(str(args.catalog.resolve())), args.horizon_seconds,
                             args.max_age_seconds, args.strict_before), default=str))

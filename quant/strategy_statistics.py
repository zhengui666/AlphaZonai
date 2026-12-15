"""Account-scoped measurements from a completed native replay."""
from collections import defaultdict
from datetime import datetime, timedelta
from decimal import Decimal
from itertools import groupby
from math import isfinite
from statistics import fmean, median, stdev

from nautilus_trader.model.identifiers import Venue
from nautilus_trader.model.instruments import Equity


def daily_breadth(dated, catalog, zone, band):
    """Group native account returns by realized session breadth, including idle days."""
    from nautilus_trader.model.data import Bar
    from session_policy import ns

    if not 0 <= band < 1:
        raise ValueError("Expected a breadth band from 0 to less than 1")
    days = []
    for _, month in groupby(dated, lambda pair: pair[0]["date"][:7]):
        # The daily importer publishes the completed session at the following local midnight.
        releases = {}
        for session, sample in month:
            stamp = datetime.fromisoformat(session["date"]).replace(tzinfo=zone) + timedelta(days=1)
            releases[ns(stamp)] = (session["date"], set(session["instruments"]), sample)
        names = {f"{name}-1-DAY-LAST-EXTERNAL" for _, ids, _ in releases.values() for name in ids}
        moves = defaultdict(dict)
        bars = catalog.query(Bar, identifiers=sorted(names), start=min(releases), end=max(releases)) if names else ()
        for bar in bars:
            t, name = bar.ts_init, str(bar.bar_type.instrument_id)
            if t not in releases or name not in releases[t][1]:
                continue
            if name in moves[t]:
                raise ValueError(f"Duplicate daily Bar for {name} at {t}")
            moves[t][name] = (bar.close > bar.open) - (bar.close < bar.open)
        for t, (day, ids, sample) in releases.items():
            changes = list(moves[t].values())
            value = fmean(changes) if changes else None
            group = ("unclassified" if value is None else "advancing" if value > band else
                     "declining" if value < -band else "mixed")
            days.append(dict(date=day, requested=len(ids), observed=len(changes), advances=changes.count(1),
                             declines=changes.count(-1), breadth=value, group=group, fills=sample["fills"],
                             netReturn=sample["netReturn"]))
            if "execution" in sample:
                days[-1]["execution"] = sample["execution"]

    def summarize(rows):
        values = [r["netReturn"] for r in rows]
        trades = [r for r in rows if r["fills"]]
        result = dict(sessions=len(rows), idle=len(rows) - len(trades), flat=values.count(0),
                      wins=sum(x > 0 for x in values), losses=sum(x < 0 for x in values),
                      mean=fmean(values), median=median(values), sampleStdDev=stdev(values) if len(values) > 1 else None,
                      minimum=min(values), maximum=max(values))
        if trades and all("execution" in r for r in trades):
            # Currency amounts, including both legs. Idle sessions still contribute to daily returns.
            result["execution"] = {k: format(sum(Decimal(r["execution"][k]) for r in trades), "f")
                                   for k in trades[0]["execution"]}
        return result

    groups = {g: summarize([r for r in days if r["group"] == g]) for g in sorted({r["group"] for r in days})}
    return dict(band=band, all=summarize(days), groups=groups, days=days)


def _mark(cache, position, end_ns):
    instrument = cache.instrument(position.instrument_id)
    quantity = position.signed_decimal_qty()
    row = {"instrument": str(position.instrument_id), "quantity": str(quantity) if quantity else None}
    if not quantity:
        return {**row, "reason": "missing_quantity"}
    if not isinstance(instrument, Equity) or instrument.quote_currency != position.settlement_currency:
        return {**row, "reason": "unsupported_valuation"}
    tick = cache.quote_tick(position.instrument_id)
    if (tick is None or not 0 <= tick.ts_event <= tick.ts_init <= end_ns
            or not 0 < tick.bid_price <= tick.ask_price):
        return {**row, "reason": "missing_quote"}
    price = tick.bid_price if quantity > 0 else tick.ask_price
    return {**row, "value": str(quantity * price.as_decimal()), "atNs": str(tick.ts_event),
            "price": str(price), "side": "bid" if quantity > 0 else "ask"}


def _currency(cache, code, opening, closing, positions, end_ns):
    realized, returns, inventory = Decimal(0), [], []
    for p in positions:
        if p.realized_pnl is None or p.realized_pnl.currency != code:
            realized = None
        elif realized is not None:
            realized += p.realized_pnl.as_decimal()  # Includes native commission adjustments.
        if not p.ts_closed:
            inventory.append(_mark(cache, p, end_ns))
        elif p.realized_return is not None and isfinite(p.realized_return):
            returns.append(p.realized_return)
    return {"currency": str(code),
            "openingBalance": str(opening) if opening is not None else None,
            "closingBalance": str(closing) if closing is not None else None,
            "balanceChange": str(closing - opening) if opening is not None and closing is not None else None,
            "realizedPnl": str(realized) if realized is not None else None,
            "openPositions": len(inventory), "inventory": inventory,
            "returns": {"source": "position.realized_return", "frequency": "closed_position",
                        "samples": len(returns), "mean": fmean(returns) if returns else None, "annualization": None}}


def statistics(cache, venues, enabled, end_ns):
    # A replay has no verified funding ledger or common FX marks. Never derive equity from cash.
    result = {"version": 1, "engine": "NautilusTrader/1.231.0", "status": "not_computed",
              "accounts": [], "equityReturn": None, "aggregate": None}
    if not enabled:
        return result
    mapped = defaultdict(list)
    for venue in venues:
        account = cache.account_for_venue(Venue(venue.name))
        if account is not None:
            mapped[account.id].append(venue.name)

    positions, seen = defaultdict(list), set()
    # NETTING snapshots append a UUID to the position ID on close/reopen.
    for snapshot, rows in ((False, cache.positions()), (True, cache.position_snapshots())):
        for p in rows:
            if snapshot and not p.ts_closed:
                continue
            key = (p.account_id, str(p.id)[:-37] if snapshot else str(p.id), p.ts_opened, p.opening_order_id)
            if key in seen:
                continue
            seen.add(key)
            positions[p.account_id].append(p)
    for account in sorted(cache.accounts(), key=lambda a: str(a.id)):
        opening = {k: v.as_decimal() for k, v in account.starting_balances().items()}
        closing = {k: v.as_decimal() for k, v in account.balances_total().items()}
        groups = defaultdict(list)
        for p in sorted(positions[account.id], key=lambda p: (p.ts_opened, str(p.id))):
            groups[p.settlement_currency].append(p)
        currencies = [_currency(cache, c, opening.get(c), closing.get(c), groups[c], end_ns)
                      for c in sorted(opening.keys() | closing.keys() | groups.keys(), key=str)]
        result["accounts"].append({"account": str(account.id), "venues": sorted(mapped[account.id]),
                                   "currencies": currencies})
    result["status"] = "computed" if result["accounts"] else "unavailable"
    return result

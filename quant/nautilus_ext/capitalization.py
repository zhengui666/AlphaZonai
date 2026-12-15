"""Capitalization from released daily LAST Bars and as-of share disclosures."""
from collections import defaultdict
from datetime import date, datetime
from decimal import Decimal
from zoneinfo import ZoneInfo

from nautilus_trader.backtest.config import BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.common.actor import Actor
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.data import Bar

NY = ZoneInfo("America/New_York")


class _Releases(Actor):
    """Deliver catalog Bars to the native data engine without requiring a trading venue."""

    def __init__(self, catalog, formations):
        super().__init__()
        self.formations = formations
        requested = defaultdict(set)
        for _, _, stamps, group in formations.values():
            for row in group:
                if row["status"] == "ready":
                    requested[row["instrument_id"]].update(stamps)
        self.bars = defaultdict(list)
        stamps = set().union(*requested.values())
        if stamps:
            kinds = sorted(f"{name}-1-DAY-LAST-EXTERNAL" for name in requested)
            for bar in catalog.query(Bar, identifiers=kinds, start=min(stamps), end=max(stamps)):
                if bar.ts_init in requested[str(bar.bar_type.instrument_id)]:
                    self.bars[bar.ts_init].append(bar)

    def on_start(self):
        for t in self.formations.keys() | self.bars.keys():
            self.clock.set_time_alert_ns(str(t), t, self._publish, allow_past=False)

    def _publish(self, event):
        t = event.ts_event
        # Form first so a coincident release cannot enter the decision.
        if t in self.formations:
            self.msgbus.publish("capitalization.formation", self.formations[t])
        for bar in self.bars.pop(t, ()):
            self.msgbus.send("DataEngine.process", bar)


class Capitalization(Actor):
    """Classify each request at formation using only bars and disclosures available earlier."""

    def __init__(self, lower, upper, history, max_age, effective):
        super().__init__()
        self.lower, self.upper = lower, upper
        self.history, self.max_age = history, max_age
        self.effective = effective
        self.closes = defaultdict(dict)
        self.results = []

    def on_start(self):
        self.msgbus.subscribe("data.bars.*-1-DAY-LAST-EXTERNAL", self.handle_bar)
        self.msgbus.subscribe("capitalization.formation", self._form)

    def on_stop(self):
        self.msgbus.unsubscribe("data.bars.*-1-DAY-LAST-EXTERNAL", self.handle_bar)
        self.msgbus.unsubscribe("capitalization.formation", self._form)

    def on_bar(self, bar):
        t, name = bar.ts_init, str(bar.bar_type.instrument_id)
        if t in self.closes[name]:
            raise ValueError(f"Duplicate daily Bar for {name} at {t}")
        if bar.ts_event <= t and bar.volume > 0 and bar.close > 0:
            self.closes[name][t] = bar.close.as_decimal()

    def _form(self, formation):
        day, prior, stamps, group = formation
        now = self.clock.timestamp_ns()
        for request in group:
            row = request.copy()
            key = row["instrument_id"]
            stream = self.closes[key]
            # A spin-off can change the raw price basis without changing parent share units.
            known = [(d, kind) for d, t, kind in self.effective.get(key, ()) if d <= day and t < now]
            basis = max((d for d, _ in known), default="")
            shares = max((d for d, kind in known if kind == "shares"), default="")
            if basis:
                row["basis_from"] = basis
            prices = {t: stream[t] for t, d in stamps.items() if t in stream and d >= basis}
            row["eligibility"] = self._assess(row, prior, prices, shares, basis)
            self.results.append(row)

    def _assess(self, row, prior, prices, basis, price_basis):
        if row["status"] != "ready":
            return "unresolved"
        if row["instrument_id"] != row["prior_instrument_id"]:
            return "issue_change"
        if not prior or (row["prior_date"], int(row["prior_release_ns"])) != prior:
            return "calendar_mismatch"
        day, stamp = prior
        cutoff = self.clock.timestamp_ns()
        if not 0 < int(row["available_ns"]) < cutoff or stamp >= cutoff:
            return "unavailable"
        age = (date.fromisoformat(day) - date.fromisoformat(row["as_of"])).days
        shares = Decimal(row["shares"])
        if age < 0 or not shares.is_finite() or shares <= 0:
            return "invalid_shares"
        if age > self.max_age:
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
        if len(prices) < self.history:
            return "incomplete_history"
        return "in_range" if self.lower <= cap <= self.upper else "outside_range"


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
    months = defaultdict(dict)
    for stamp, group in sorted(groups.items()):
        day = datetime.fromtimestamp(stamp // 10**9, NY).date().isoformat()
        i = positions.get(day, 0)
        prior = calendar[i-1] if i else None
        stamps = {t: d for d, t in calendar[max(0, i-history):i] if t < stamp}
        months[day[:7]][stamp] = day, prior, stamps, group

    # One catalog query per month, including its full lookback.
    for batch in months.values():
        releases = _Releases(catalog, batch)
        actor = Capitalization(lower, upper, history, max_age, effective)
        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
        try:
            engine.add_actor(releases)
            engine.add_actor(actor)
            engine.run(start=min(batch.keys() | releases.bars.keys()) - 1, end=max(batch))
        finally:
            engine.dispose()
        yield from actor.results

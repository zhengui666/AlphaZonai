"""Opt-in ledger audit for quote-driven, netting equity backtests. Never gates orders."""
from bisect import bisect_left, bisect_right
from collections import defaultdict
from decimal import Decimal
from nautilus_trader.common.actor import Actor
from nautilus_trader.model.enums import OrderSide
from strategy_fills import order_fills, AuditFailure
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.instruments import Equity
from session_policy import clock, validate_policy


def audited_instruments(run, windows):
    # Narrow scope: closing auctions and other native streams are not ordinary quote replay.
    venues = run.venues
    if len(venues) != 1 or venues[0].oms_type != "NETTING":
        raise ValueError("Session audit requires one netting venue")
    bounds = defaultdict(list)
    # Native selector bounds are inclusive. Session closes are exclusive.
    cuts = [close - 1 for _, close in windows]
    active = [frozenset()] * len(cuts)
    for data in run.data:
        if data.data_cls != "nautilus_trader.model.data:QuoteTick":
            raise ValueError("Session audit requires ordinary QuoteTick input")
        ids = ({data.instrument_id} if data.instrument_id else
               {InstrumentId.from_str(value) for value in data.instrument_ids or ()})
        if not ids:
            raise ValueError("Session audit requires explicit instrument IDs")
        first, last = data.start_time_nanos, data.end_time_nanos
        for instrument in ids:
            bounds[instrument].append((first, last))
        for i in range(bisect_left(cuts, first), bisect_right(cuts, last)):
            active[i] = active[i] | ids if active[i] else ids
    if not bounds or any(str(i.venue) != venues[0].name for i in bounds):
        raise ValueError("Session audit requires instruments on its configured venue")
    return bounds, active


class SessionAudit(Actor):
    def __init__(self, policy, start, end, run):
        super().__init__()
        self.digest = validate_policy(policy, start, end)
        self.policy = policy
        self.windows = [tuple(map(clock, row)) for row in policy["windows"]]
        self.instruments, self.active = audited_instruments(run, self.windows)
        self.opens = [a for a, _ in self.windows]
        self.prohibitions = [tuple(map(clock, row)) for row in policy.get("noTrading", {}).get("windows", ())]
        self.prohibition_starts = [a for a, _ in self.prohibitions]
        self.prohibition_ends = [b for _, b in self.prohibitions]
        self.age = clock(policy["maxCloseQuoteAgeNs"])
        self.quotes = [defaultdict(lambda: -1) for _ in self.windows]

    def on_start(self):
        for instrument in self.instruments:
            if not isinstance(self.cache.instrument(instrument), Equity):
                raise ValueError("Session audit requires loaded Equity instruments")
            self.subscribe_quote_ticks(instrument)

    def locate(self, t):
        i = bisect_right(self.opens, t) - 1
        if i >= 0 and t < self.windows[i][1]:
            return i
        return None

    def prohibited(self, t):
        i = bisect_right(self.prohibition_starts, t) - 1
        return i >= 0 and t < self.prohibition_ends[i]

    def on_quote_tick(self, tick):
        t = tick.ts_init
        i = self.locate(t)
        event = tick.ts_event
        if (i is not None and self.windows[i][1] - self.age <= event <= t and
                not self.prohibited(event) and not self.prohibited(t) and
                0 < tick.bid_price <= tick.ask_price and tick.bid_size > 0 and tick.ask_size > 0):
            self.quotes[i][tick.instrument_id] = max(event, self.quotes[i][tick.instrument_id])

    def reconcile(self, cache):
        balances = [defaultdict(Decimal) for _ in self.windows]
        fill_count = 0
        for _, _, fills in order_fills(cache.orders()):
            fill_count += len(fills)
            for e in fills:
                if e.instrument_id not in self.instruments or e.position_id is None:
                    raise ValueError("Session audit ambiguous fill ledger")
                t = self.locate(e.ts_event)
                # The processing/receipt boundary is independently bounded as well.
                if t is None or t != self.locate(e.ts_init):
                    raise AuditFailure("STRATEGY_SESSION_OUTSIDE", "Session audit found a fill outside a regular session")
                bounds = self.instruments[e.instrument_id]
                if any(not any(a <= stamp <= b for a, b in bounds) for stamp in (e.ts_event, e.ts_init)):
                    raise AuditFailure("STRATEGY_SESSION_OUTSIDE", "Session audit found a fill outside its quote selectors")
                if self.prohibited(e.ts_event) or self.prohibited(e.ts_init):
                    raise AuditFailure("STRATEGY_SESSION_BLOCKED", "Session audit found a fill in a known no-trading window")
                qty = e.last_qty.as_decimal()
                if e.order_side not in (OrderSide.BUY, OrderSide.SELL):
                    raise ValueError("Session audit ambiguous fill ledger")
                balances[t][e.account_id, e.instrument_id, e.position_id] += qty if e.order_side == OrderSide.BUY else -qty
        for (_, close), balance, observed, active in zip(self.windows, balances, self.quotes, self.active):
            if any(balance.values()):
                raise AuditFailure("STRATEGY_SESSION_OPEN", "Session audit found non-flat inventory at close")
            # Earlier quotes cannot witness coverage after a known prohibition.
            last = bisect_right(self.prohibition_ends, close) - 1
            proof_floor = max(close - self.age, self.prohibition_ends[last]) if last >= 0 else close - self.age
            if not active or any(observed.get(i, -1) < proof_floor for i in active):
                raise AuditFailure("STRATEGY_SESSION_QUOTES", "Session audit lacks near-close quote evidence")
        if cache.positions_open():
            raise ValueError("Session audit found non-flat ending inventory")
        return {"version": 1, "status": "reconciled", "policySha256": self.digest,
                "coverageSha256": self.policy["coverageSha256"], "calendar": self.policy["calendar"],
                "sessions": len(self.windows), "fills": fill_count}

"""Opt-in ledger audit for quote-driven, netting equity backtests. Never gates orders."""
from bisect import bisect_right
from collections import defaultdict
from decimal import Decimal
from nautilus_trader.common.actor import Actor
from nautilus_trader.model.enums import OrderSide
from nautilus_trader.model.events import OrderFilled
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.instruments import Equity
from session_policy import clock, validate_policy


def audited_instruments(run):
    # Narrow scope: closing auctions and other native streams are not ordinary quote replay.
    venues = run["venues"]
    if len(venues) != 1 or venues[0].get("oms_type") != "NETTING":
        raise ValueError("Session audit requires one netting venue")
    names = set()
    for data in run["data"]:
        if data.get("data_cls") != "nautilus_trader.model.data:QuoteTick":
            raise ValueError("Session audit requires ordinary QuoteTick input")
        ids = data.get("instrument_ids") or ([data["instrument_id"]] if data.get("instrument_id") else [])
        if not isinstance(ids, list) or not ids:
            raise ValueError("Session audit requires explicit instrument IDs")
        names.update(InstrumentId.from_str(value) for value in ids)
    if not names or any(str(i.venue) != venues[0]["name"] for i in names):
        raise ValueError("Session audit requires instruments on its configured venue")
    return names


class SessionAudit(Actor):
    def __init__(self, policy, start, end, instruments):
        super().__init__()
        self.digest = validate_policy(policy, start, end)
        self.policy = policy
        self.instruments = instruments
        self.windows = [tuple(map(clock, row)) for row in policy["windows"]]
        self.opens = [a for a, _ in self.windows]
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

    def on_quote_tick(self, tick):
        t = tick.ts_init
        i = self.locate(t)
        event = tick.ts_event
        if (i is not None and event <= t and self.locate(event) == i and
                tick.bid_price > 0 and tick.ask_price > tick.bid_price):
            self.quotes[i][tick.instrument_id] = max(event, self.quotes[i][tick.instrument_id])

    def reconcile(self, cache):
        balances = [defaultdict(Decimal) for _ in self.windows]
        seen, trades = set(), set()
        for order in cache.orders():
            executed = Decimal(0)
            for e in order.events:
                if not isinstance(e, OrderFilled):
                    continue
                trade = (e.account_id, e.instrument_id, e.trade_id)
                if (e.instrument_id not in self.instruments or e.position_id is None or
                        e.id in seen or trade in trades):
                    raise ValueError("Session audit ambiguous fill ledger")
                seen.add(e.id)
                trades.add(trade)
                t = self.locate(e.ts_event)
                # The processing/receipt boundary is independently bounded as well.
                if t is None or t != self.locate(e.ts_init):
                    raise ValueError("Session audit found a fill outside a regular session")
                qty = e.last_qty.as_decimal()
                if qty <= 0 or e.order_side not in (OrderSide.BUY, OrderSide.SELL):
                    raise ValueError("Session audit ambiguous fill ledger")
                balances[t][e.account_id, e.instrument_id, e.position_id] += qty if e.order_side == OrderSide.BUY else -qty
                executed += qty
            if executed != order.filled_qty.as_decimal():
                raise ValueError("Session audit fill quantity does not reconcile")
        for (_, close), balance, observed in zip(self.windows, balances, self.quotes):
            if any(balance.values()):
                raise ValueError("Session audit found non-flat inventory at close")
            if any(observed.get(i, -1) < close - self.age for i in self.instruments):
                raise ValueError("Session audit lacks near-close quote evidence")
        if cache.positions_open():
            raise ValueError("Session audit found non-flat ending inventory")
        return {"version": 1, "status": "reconciled", "policySha256": self.digest,
                "coverageSha256": self.policy["coverageSha256"], "calendar": self.policy["calendar"],
                "sessions": len(self.windows), "fills": len(seen)}

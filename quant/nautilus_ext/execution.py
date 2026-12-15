"""Execute one dated selection at a time on a single native USD cash account."""
from collections import defaultdict
from decimal import Decimal, ROUND_DOWN

from nautilus_trader.accounting.accounts.cash import CashAccount
from nautilus_trader.model.currencies import USD
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.events import OrderDenied, OrderRejected
from nautilus_trader.model.instruments import Equity
from nautilus_trader.trading.strategy import Strategy

from .factor import fresh_quote


class CashExecution(Strategy):
    """Whole-share IOC orders with the venue's USD commission."""

    def __init__(self, *, fee_usd="1", allocation_divisor=3, max_age_ns=60_000_000_000,
                 retry_ns=60_000_000_000, release="after", order_latency_ns=10_000_000, fee_rule=None):
        super().__init__()
        self._fee = Decimal(str(fee_usd))
        self._fee_rule = fee_rule
        if (any(type(n) is not int for n in (allocation_divisor, max_age_ns, retry_ns, order_latency_ns))
                or not self._fee.is_finite() or self._fee < 0 or allocation_divisor < 1
                or max_age_ns < 0 or retry_ns <= 0 or order_latency_ns < 0
                or release not in ("after", "open")):
            raise ValueError("Invalid cash execution settings")
        self._divisor = allocation_divisor
        self._age = max_age_ns
        self._retry = retry_ns
        self._latency = order_latency_ns
        self._release = release
        self._members = set()
        self._open = self._close = 0
        self._unsettled = defaultdict(Decimal)
        self._pending = {}
        self._used_through = {}
        self._counts = dict.fromkeys((
            "decisions", "selected", "outsideWindow", "overlapping", "ineligible", "fundingLimited",
            "unfunded", "invalidEntryQuote", "invalidExitQuote", "entryQuoteAlreadyUsed", "exitQuoteAlreadyUsed",
            "entryDepthLimited", "exitDepthLimited",
            "buyOrders", "buyRejected", "buyMissed", "buyPartial", "sellOrders", "sellRejected",
            "sellMissed", "sellPartial", "exitRetries"), 0)

    def on_start(self):
        accounts = self.cache.accounts()
        if len(accounts) != 1 or not isinstance(accounts[0], CashAccount) or set(accounts[0].balances()) != {USD}:
            raise ValueError("CashExecution needs one native USD cash account")
        self._account = accounts[0]
        self.msgbus.subscribe("alphazonai.session", self._session)
        self.msgbus.subscribe("factor.decision", self._decision)

    def on_stop(self):
        self.msgbus.unsubscribe("alphazonai.session", self._session)
        self.msgbus.unsubscribe("factor.decision", self._decision)

    def _session(self, row):
        self._day, self._due = row["date"], row["settlement_date"]
        self._open, self._close = int(row["open_ns"]), int(row["close_ns"])
        self._members = set(row["instrument_ids"])
        self.clock.set_time_alert_ns("settle", self._open, self._settle, allow_past=False)

    def _settle(self, event):
        for due in tuple(self._unsettled):
            if due < self._day or (due == self._day and self._release == "open"):
                del self._unsettled[due]

    def _fresh(self, quote, now, selling=False):
        return (fresh_quote(quote, now, self._age, open_ns=self._open, allow_locked=selling)
                and now + self._latency - quote.ts_event <= self._age)

    def _decision(self, decision):
        ids = tuple(dict.fromkeys(decision.selected))
        self._counts["decisions"] += 1
        self._counts["selected"] += len(ids)
        if not ids:
            return
        now = self.clock.timestamp_ns()
        if (now != decision.at_ns or now < self._open or now + self._latency >= decision.exit_ns
                or decision.exit_ns + self._latency >= self._close):
            self._counts["outsideWindow"] += len(ids)
            return
        if self._pending or self.cache.positions_open(strategy_id=self.id):
            self._counts["overlapping"] += len(ids)
            return
        if now == self._open:
            self._settle(None)  # An open decision may fire before the open alert.
        balance = self._account.balance(USD)
        total = balance.total.as_decimal()
        settled = min(balance.free.as_decimal(), total - sum(self._unsettled.values()))
        target = total / self._divisor
        if settled < target:
            self._counts["fundingLimited"] += 1
        # Reserve equal slices up front. No other decision enters until all orders and positions clear.
        ticket = (min(settled, target) / len(ids)).quantize(Decimal("0.01"), ROUND_DOWN)
        self._decision_ns = now
        for iid in ids:
            instrument = self.cache.instrument(iid)
            if str(iid) not in self._members or not isinstance(instrument, Equity) or instrument.quote_currency != USD:
                self._counts["ineligible"] += 1
                continue
            quote = decision.quotes.get(iid)
            if not self._fresh(quote, now) or quote.instrument_id != iid or quote != self.cache.quote_tick(iid):
                self._counts["invalidEntryQuote"] += 1
                continue
            price = quote.ask_price.as_decimal()
            if self._fee_rule:
                def notional_for(qty):
                    return instrument.notional_value(instrument.make_qty(qty), quote.ask_price).as_decimal()
                affordable = self._fee_rule.affordable(ticket, price, notional_for)
            else:
                affordable = int((ticket - self._fee) // price)
            if affordable < 1:
                self._counts["unfunded"] += 1
                continue
            self._ioc(instrument, affordable, quote)
        if self._pending or self.cache.positions_open(strategy_id=self.id):
            self._exit_timer = f"liquidate-{now}"
            self.clock.set_time_alert_ns(self._exit_timer, decision.exit_ns, self._liquidate, allow_past=False)

    def _ioc(self, instrument, requested, quote, position=None):
        buy = position is None
        side = OrderSide.BUY if buy else OrderSide.SELL
        key = instrument.id, side
        used = self._used_through.get(key, -1)
        if quote.ts_init <= used:
            self._counts["entryQuoteAlreadyUsed" if buy else "exitQuoteAlreadyUsed"] += 1
            return
        price, depth = (quote.ask_price, quote.ask_size) if buy else (quote.bid_price, quote.bid_size)
        qty = min(requested, int(depth))
        if qty < requested:
            self._counts["entryDepthLimited" if buy else "exitDepthLimited"] += 1
        if not qty:
            return
        if not buy and used > self._decision_ns:
            self._counts["exitRetries"] += 1
        self._used_through[key] = quote.ts_init
        order = self.order_factory.limit(
            instrument.id, side, instrument.make_qty(qty), price,
            time_in_force=TimeInForce.IOC, reduce_only=not buy)
        reserved = 0
        if buy:
            notional = instrument.notional_value(order.quantity, price).as_decimal()
            reserved = notional + (self._fee_rule.charge(qty, notional) if self._fee_rule else self._fee)
        self._pending[order.client_order_id] = (order, reserved)
        self._counts["buyOrders" if buy else "sellOrders"] += 1
        self.submit_order(order, position_id=None if buy else position.id)

    def _liquidate(self, event):
        now = self.clock.timestamp_ns()
        last = self._close - self._latency - 1
        # A previous batch's final retry may already be queued at this decision clock.
        if event.name != self._exit_timer or now > last:
            return
        positions = self.cache.positions_open(strategy_id=self.id)
        for position in sorted(positions, key=lambda p: str(p.instrument_id)):
            iid = position.instrument_id
            if not position.is_long or any(order.instrument_id == iid for order, _ in self._pending.values()):
                continue
            quote = self.cache.quote_tick(iid)
            if not self._fresh(quote, now, selling=True) or quote.ts_init <= self._decision_ns:
                self._counts["invalidExitQuote"] += 1
                continue
            self._ioc(self.cache.instrument(iid), int(position.quantity), quote, position)
        if now < last and (positions or self._pending):
            self.clock.set_time_alert_ns(event.name, min(now + self._retry, last),
                                         self._liquidate, allow_past=False)

    def on_order_filled(self, event):
        # A fill may consume a newer quote received while the order was in flight.
        self._used_through[event.instrument_id, event.order_side] = event.ts_event
        if event.order_side == OrderSide.SELL:
            instrument = self.cache.instrument(event.instrument_id)
            credit = instrument.notional_value(event.last_qty, event.last_px).as_decimal()
            net = credit - event.commission.as_decimal()
            if net > 0:
                self._unsettled[self._due] += net

    def on_order_event(self, event):
        pending = self._pending.get(event.client_order_id)
        if not pending or not pending[0].is_closed:
            return
        order, _ = self._pending.pop(event.client_order_id)
        side = "buy" if order.side == OrderSide.BUY else "sell"
        if isinstance(event, (OrderDenied, OrderRejected)):
            self._counts[side + "Rejected"] += 1
        elif order.filled_qty == 0:
            self._counts[side + "Missed"] += 1
        elif order.filled_qty < order.quantity:
            self._counts[side + "Partial"] += 1

    def report(self):
        return {**self._counts, "release": self._release,
                **({"feeSchedule": self._fee_rule.report()} if self._fee_rule else {"feeUsd": str(self._fee)}),
                "allocationDivisor": self._divisor, "retryNs": str(self._retry),
                "orderLatencyNs": str(self._latency), "maxAgeNs": str(self._age),
                "unsettledUsd": str(sum(self._unsettled.values())),
                "pendingOrders": len(self._pending),
                "reservedUsd": str(sum(reserved for _, reserved in self._pending.values())),
                "openPositions": len(self.cache.positions_open(strategy_id=self.id))}

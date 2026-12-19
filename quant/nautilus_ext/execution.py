"""Execute one dated selection at a time on a single native USD cash account."""
from collections import defaultdict
from decimal import Decimal, InvalidOperation, ROUND_DOWN

from nautilus_trader.accounting.accounts.cash import CashAccount
from nautilus_trader.model.currencies import USD
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.events import OrderDenied, OrderRejected
from nautilus_trader.model.instruments import Equity
from nautilus_trader.trading.strategy import Strategy

from .factor import fresh_quote, quote_key


class CashExecution(Strategy):
    """Whole-share IOC orders with the venue's USD commission."""

    def __init__(self, *, fee_usd="1", allocation_divisor=3, max_age_ns=60_000_000_000,
                 retry_ns=60_000_000_000, release="after", order_latency_ns=10_000_000, fee_rule=None,
                 ticket_cap_usd=None, close_slots_ns=None, assessments=None,
                 max_entry_spread_bp=None, min_entry_depth_usd=None):
        super().__init__()
        self._fee = Decimal(str(fee_usd))
        self._fee_rule = fee_rule
        self._assessments = assessments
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
        self._ticket_cap = None if ticket_cap_usd is None else Decimal(str(ticket_cap_usd))
        if self._ticket_cap is not None and (not self._ticket_cap.is_finite() or self._ticket_cap <= 0):
            raise ValueError("Fixed ticket cap must be positive and finite")
        try:
            self._max_entry_spread = None if max_entry_spread_bp is None else Decimal(str(max_entry_spread_bp))
            self._min_entry_depth = None if min_entry_depth_usd is None else Decimal(str(min_entry_depth_usd))
        except InvalidOperation as exc:
            raise ValueError("Entry quote limits must be finite nonnegative numbers") from exc
        if any(x is not None and (not x.is_finite() or x < 0)
               for x in (self._max_entry_spread, self._min_entry_depth)):
            raise ValueError("Entry quote limits must be finite nonnegative numbers")
        self._slots = ()
        if close_slots_ns is not None:
            if (not isinstance(close_slots_ns, list) or not 1 <= len(close_slots_ns) <= 2
                    or self._ticket_cap is None):
                raise ValueError("Close slots require a fixed ticket cap and one or two windows")
            prior = None
            for pair in close_slots_ns:
                if not isinstance(pair, list) or len(pair) != 2 or any(type(x) is not int for x in pair):
                    raise ValueError("Expected two whole nanosecond offsets per close slot")
                start, end = pair
                if not start > end >= max(1, self._latency) or (prior is not None and start > prior):
                    raise ValueError("Close slots must be sorted, disjoint and allow arrival before close")
                prior = end
            self._slots = tuple(tuple(pair) for pair in close_slots_ns)
        self._watched = None
        self._entry_seen = False
        self._used_slots = set()
        self._slot_attempts = [0] * len(self._slots)
        self._terminal_invalid = None
        self._members = set()
        self._open = self._close = 0
        self._unsettled = defaultdict(Decimal)
        self._pending = {}
        self._used_through = {}
        self._counts = dict.fromkeys((
            "decisions", "selected", "outsideWindow", "overlapping", "ineligible", "fundingLimited",
            "unfunded", "invalidEntryQuote", "invalidExitQuote", "entryQuoteAlreadyUsed", "exitQuoteAlreadyUsed",
            "entryDepthLimited", "exitDepthLimited", "entrySpreadSkipped", "entryDepthSkipped",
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
        self._unwatch()

    def _session(self, row):
        self._day, self._due = row["date"], row["settlement_date"]
        if self._assessments:
            self._assessments.begin(self._day)
        self._open, self._close = int(row["open_ns"]), int(row["close_ns"])
        self._members = set(row["instrument_ids"])
        if self._slots:
            self._unwatch()
            self._entry_seen = False
            self._used_slots.clear()
            self.clock.set_time_alert_ns("cash-close-" + self._day, self._close, self._check_close, allow_past=False)
        self.clock.set_time_alert_ns("settle", self._open, self._settle, allow_past=False)

    def _unwatch(self):
        if self._watched is not None:
            self.unsubscribe_quote_ticks(self._watched)
            self._watched = None

    def _check_close(self, event):
        if self._pending or self.cache.positions_open(strategy_id=self.id):
            # TradingSessions retains the actual unresolved account and records invalidity.
            self._terminal_invalid = self._terminal_invalid or self._day
        self._unwatch()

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
        outside = now != decision.at_ns or now < self._open
        if self._slots:
            if self._terminal_invalid is not None or self._entry_seen or len(ids) != 1:
                self._counts["ineligible"] += len(ids)
                return
            outside |= self._close - self._slots[0][0] <= now + self._latency
        else:
            outside |= (now + self._latency >= decision.exit_ns
                        or decision.exit_ns + self._latency >= self._close)
        if outside:
            self._counts["outsideWindow"] += len(ids)
            return
        if self._pending or self.cache.positions_open(strategy_id=self.id):
            self._counts["overlapping"] += len(ids)
            return
        if now == self._open:
            self._settle(None)  # An open decision may fire before the open alert.
        balance = self._account.balance(USD)
        assessment_total = self._assessments.total if self._assessments else 0
        total = balance.total.as_decimal() - assessment_total
        settled = min(balance.free.as_decimal() - assessment_total, total - sum(self._unsettled.values()))
        target = total / self._divisor if self._ticket_cap is None else self._ticket_cap
        if self._slots:
            self._entry_seen = True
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
            quote = decision.pricing_quotes.get(iid)
            if (not self._fresh(quote, now) or quote.instrument_id != iid or quote_key(quote) != quote_key(self.cache.quote_tick(iid))):
                self._counts["invalidEntryQuote"] += 1
                continue
            price = quote.ask_price.as_decimal()
            if self._max_entry_spread is not None or self._min_entry_depth is not None:
                bid = quote.bid_price.as_decimal()
                if (self._max_entry_spread is not None
                        and 20_000 * (price - bid) > self._max_entry_spread * (price + bid)):
                    self._counts["entrySpreadSkipped"] += 1
                    continue
                if self._min_entry_depth is not None and min(
                        bid * quote.bid_size.as_decimal(), price * quote.ask_size.as_decimal()
                ) < self._min_entry_depth:
                    self._counts["entryDepthSkipped"] += 1
                    continue
            if self._assessments:
                low, high = 0, max(0, int(ticket // price))
                while low < high:
                    mid = (low + high + 1) // 2
                    notional = instrument.notional_value(instrument.make_qty(mid), quote.ask_price).as_decimal()
                    if self._buy_cost(mid, notional) <= ticket:
                        low = mid
                    else:
                        high = mid - 1
                affordable = low
            elif self._fee_rule:
                def notional_for(qty):
                    return instrument.notional_value(instrument.make_qty(qty), quote.ask_price).as_decimal()
                affordable = self._fee_rule.affordable(ticket, price, notional_for)
            else:
                affordable = int((ticket - self._fee) // price)
            if affordable < 1:
                self._counts["unfunded"] += 1
                continue
            self._ioc(instrument, affordable, quote)
            if self._slots and (self._pending or self.cache.positions_open(strategy_id=self.id)):
                self._watched = iid
                self.subscribe_quote_ticks(iid)
        if not self._slots and (self._pending or self.cache.positions_open(strategy_id=self.id)):
            self._exit_timer = f"liquidate-{now}"
            self.clock.set_time_alert_ns(self._exit_timer, decision.exit_ns, self._liquidate, allow_past=False)

    def _buy_cost(self, shares, notional):
        base = self._fee_rule.charge(shares, notional) if self._fee_rule else self._fee
        assessment = self._assessments.purchase_bound(shares) if self._assessments else 0
        return notional + base + assessment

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
            reserved = self._buy_cost(qty, notional)
        self._pending[order.client_order_id] = (order, reserved)
        self._counts["buyOrders" if buy else "sellOrders"] += 1
        self.submit_order(order, position_id=None if buy else position.id)

    def on_quote_tick(self, quote):
        if self._watched != quote.instrument_id or self._terminal_invalid is not None:
            return
        now = self.clock.timestamp_ns()
        if (quote.ts_init != now or quote.ts_init <= self._decision_ns
                or now + self._latency >= self._close or not self._fresh(quote, now, selling=True)):
            return
        slot = next((i for i, (start, end) in enumerate(self._slots)
                     if self._close - start <= now < self._close - end), None)
        if slot is None or slot in self._used_slots or self._pending:
            return
        positions = self.cache.positions_open(strategy_id=self.id)
        if len(positions) != 1 or not positions[0].is_long or positions[0].instrument_id != self._watched:
            return
        position = positions[0]
        quantity = int(position.quantity)
        if (int(quote.bid_size) < quantity or
                quote.ts_init <= self._used_through.get((self._watched, OrderSide.SELL), -1)):
            return
        self._used_slots.add(slot)
        self._slot_attempts[slot] += 1
        self._ioc(self.cache.instrument(self._watched), quantity, quote, position)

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
        instrument = self.cache.instrument(event.instrument_id)
        assessment = self._assessments.fill(event, instrument) if self._assessments else 0
        if event.order_side == OrderSide.SELL:
            credit = instrument.notional_value(event.last_qty, event.last_px).as_decimal()
            net = credit - event.commission.as_decimal() - assessment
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
                **({"dailyEquityAssessmentsUsd": str(self._assessments.total)} if self._assessments else {}),
                **({"maxEntrySpreadBp": str(self._max_entry_spread)} if self._max_entry_spread is not None else {}),
                **({"minEntryDepthUsd": str(self._min_entry_depth)} if self._min_entry_depth is not None else {}),
                "allocationDivisor": self._divisor, "retryNs": str(self._retry),
                **({"ticketCapUsd": str(self._ticket_cap)} if self._ticket_cap is not None else {}),
                **({"closeSlotsNs": [[str(n) for n in slot] for slot in self._slots],
                    "closeSlotAttempts": self._slot_attempts, "terminalInvalidSession": self._terminal_invalid}
                   if self._slots else {}),
                "orderLatencyNs": str(self._latency), "maxAgeNs": str(self._age),
                "unsettledUsd": str(sum(self._unsettled.values())),
                "pendingOrders": len(self._pending),
                "reservedUsd": str(sum(reserved for _, reserved in self._pending.values())),
                "openPositions": len(self.cache.positions_open(strategy_id=self.id))}

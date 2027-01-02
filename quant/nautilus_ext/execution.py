"""Execute dated selections on a single native cash or margin account."""
from collections import defaultdict
from decimal import Decimal, InvalidOperation

from nautilus_trader.model import (BinaryOption, CashAccount, ClientOrderId, Equity, MarginAccount, OptionContract,
                                   OrderDenied, OrderRejected, OrderSide, TimeInForce)
from nautilus_trader.trading import Strategy

from .actor import Callbacks, callback
from .factor import fresh_quote, quote_key
from .fees import USD, AlpacaRetailOptionsRule, notional


class CashExecution(Callbacks, Strategy):
    """Whole-unit IOC exits and optional resting bid entries with the venue's commission."""

    def __new__(cls, **settings):
        return super().__new__(cls)

    def __init__(self, *, venue=None, fee_usd="1", allocation_divisor=None, max_age_ns=60_000_000_000,
                 retry_ns=60_000_000_000, release="after", order_latency_ns=10_000_000, fee_rule=None,
                 close_slots_ns=None, assessments=None, exit_on_deselection=False,
                 entry_cash_fraction="1", max_entry_spread_bp=None, max_entry_side_spread_bp=None,
                 min_entry_depth_usd=None, post_only_entry=False, cancel_latency_ns=None,
                 two_sided_entry_depth=False, reuse_unsettled_proceeds=False, minimum_quantity=1):
        super().__init__()
        self._venue = venue
        self._fee = Decimal(str(fee_usd))
        self._fee_rule = fee_rule
        self._assessments = assessments
        if (any(type(n) is not int for n in (max_age_ns, retry_ns, order_latency_ns, minimum_quantity))
                or minimum_quantity < 1
                or not self._fee.is_finite() or self._fee < 0
                or max_age_ns < 0 or retry_ns <= 0 or order_latency_ns < 0
                or type(reuse_unsettled_proceeds) is not bool
                or release not in ("after", "open")):
            raise ValueError("Invalid cash execution settings")
        self._entry_fraction = Decimal(str(entry_cash_fraction))
        if not self._entry_fraction.is_finite() or not 0 < self._entry_fraction <= 1:
            raise ValueError("entry_cash_fraction must be in (0, 1]")
        self._age = max_age_ns
        self._retry = retry_ns
        self._latency = order_latency_ns
        self._release = release
        self._reuse_proceeds = reuse_unsettled_proceeds
        self._minimum_quantity = minimum_quantity
        self._side_spread = max_entry_side_spread_bp is not None
        if self._side_spread:
            if max_entry_spread_bp is not None:
                raise ValueError("Choose one entry spread convention")
            max_entry_spread_bp = max_entry_side_spread_bp
        try:
            self._max_entry_spread = None if max_entry_spread_bp is None else Decimal(str(max_entry_spread_bp))
            self._min_entry_depth = None if min_entry_depth_usd is None else Decimal(str(min_entry_depth_usd))
        except InvalidOperation as exc:
            raise ValueError("Entry quote limits must be finite nonnegative numbers") from exc
        if any(x is not None and (not x.is_finite() or x < 0)
               for x in (self._max_entry_spread, self._min_entry_depth)):
            raise ValueError("Entry quote limits must be finite nonnegative numbers")
        self._slots = ()
        self._first_slot = 0
        if close_slots_ns is not None:
            if not isinstance(close_slots_ns, list) or not close_slots_ns:
                raise ValueError("Expected close windows")
            prior = None
            for pair in close_slots_ns:
                if not isinstance(pair, list) or len(pair) != 2 or any(type(x) is not int for x in pair):
                    raise ValueError("Expected two whole nanosecond offsets per close slot")
                start, end = pair
                if not start > end >= max(1, self._latency) or (prior is not None and start > prior):
                    raise ValueError("Close slots must be sorted, disjoint and allow arrival before close")
                prior = end
            self._slots = tuple(tuple(pair) for pair in close_slots_ns)
        if exit_on_deselection and not self._slots:
            raise ValueError("Signal exits require intraday close windows")
        if post_only_entry and not exit_on_deselection:
            raise ValueError("Resting bids require intraday signal exits")
        self._post_bid = post_only_entry
        self._two_sided_entry_depth = two_sided_entry_depth
        self._cancel_delay = self._latency if cancel_latency_ns is None else cancel_latency_ns
        self._signal_exits = exit_on_deselection
        self._watched = {}
        self._batches = {}
        self._used_slots = set()
        self._slot_attempts = [0] * len(self._slots)
        self._terminal_invalid = None
        self._members = set()
        self._open = self._close = 0
        self._unsettled = defaultdict(Decimal)
        self._pending = {}
        self._used_through = {}
        self._counts = dict.fromkeys((
            "decisions", "selected", "outsideWindow", "ineligible", "fundingLimited",
            "unfunded", "zeroWeight", "weightBelowUnit", "invalidEntryQuote", "invalidExitQuote", "entryQuoteAlreadyUsed", "exitQuoteAlreadyUsed",
            "entryDepthLimited", "exitDepthLimited", "entrySpreadSkipped", "entryDepthSkipped",
            "buyOrders", "buyRejected", "buyMissed", "buyPartial", "sellOrders", "sellRejected",
            "sellMissed", "sellPartial", "exitRetries"), 0)

    def on_start(self):
        account = self.cache.account_for_venue(self._venue)
        if not isinstance(account, (CashAccount, MarginAccount)):
            raise ValueError("CashExecution needs one native cash or margin account")
        currencies = tuple(account.balances())
        if len(currencies) != 1:
            raise ValueError("CashExecution needs one account currency")
        self._currency, = currencies
        self._binary = self._currency.code == "pUSD" and isinstance(account, CashAccount)
        if self._binary and (self._post_bid or self._assessments):
            raise ValueError("Binary option execution requires IOC entries and native venue fees")
        if not self._binary and self._currency != USD:
            raise ValueError("CashExecution needs USD or a native pUSD cash account")
        if self._binary:
            self._reuse_proceeds = True
        self._account_id = account.id
        self._margin = isinstance(account, MarginAccount)
        self._leverage = account.default_leverage if self._margin else Decimal(1)
        self._peak_budget = Decimal(0)
        self.subscribe_topic("alphazonai.session", self._session)
        self.subscribe_topic("factor.decision", self._decision)

    def on_stop(self):
        self.unsubscribe_topic("alphazonai.session", self._session)
        self.unsubscribe_topic("factor.decision", self._decision)
        self._unwatch()

    def _session(self, row):
        self._day, self._due = row["date"], row["settlement_date"]
        if self._assessments:
            self._assessments.begin(self._day)
        self._open, self._close = int(row["open_ns"]), int(row["close_ns"])
        self._members = set(row["instrument_ids"])
        if self._slots:
            self._first_slot = self._close - self._slots[0][0]
            self._unwatch()
            self._used_slots.clear()
            self.clock.set_time_alert_ns("cash-close-" + self._day, self._close, self._check_close, allow_past=False)
        if not self._binary:
            self.clock.set_time_alert_ns("settle", self._open, self._settle, allow_past=False)

    def _unwatch(self):
        for iid in self._watched:
            self.unsubscribe_quotes(iid)
        self._watched.clear()

    @callback
    def _check_close(self, event):
        if self._pending or self.cache.positions_open_count(strategy_id=self.strategy_id):
            # TradingSessions retains the actual unresolved account and records invalidity.
            self._terminal_invalid = self._terminal_invalid or self._day
        self._unwatch()

    @callback
    def _settle(self, event):
        for due in tuple(self._unsettled):
            if due < self._day or (due == self._day and self._release == "open"):
                del self._unsettled[due]

    def _fresh(self, quote, now, selling=False):
        return (fresh_quote(quote, now, self._age, open_ns=self._open, allow_locked=selling)
                and now + self._latency - quote.ts_event <= self._age)

    def _cash_state(self):
        if not self._binary and self.clock.timestamp_ns() == self._open:
            self._settle(None)  # An open decision may fire before the open alert.
        # The Rust cache returns a snapshot, so read current cash at the decision.
        account = self.cache.account(self._account_id)
        balance = account.balance(self._currency)
        assessment_total = self._assessments.total if self._assessments else 0
        total = balance.total.as_decimal() - assessment_total
        reserved = sum(cost for _, cost in self._pending.values())
        if self._margin:
            # Native free balance already deducts initial and maintenance margin.
            # Reserve submitted orders only to the extent not already locked.
            initial = account.total_initial_margin(USD).as_decimal()
            available = (balance.free.as_decimal() - assessment_total) * self._leverage
            available -= max(0, reserved - initial * self._leverage)
            self._peak_budget = max(self._peak_budget, available)
            return total * self._leverage, available
        # Unlevered margin proxy: keep the settlement ledger, but allow proceeds to fund new orders.
        blocked = 0 if self._reuse_proceeds else sum(self._unsettled.values())
        available = min(balance.free.as_decimal() - assessment_total, total - blocked - reserved)
        return total, available

    def _entry_budget(self, settled):
        return max(Decimal(0), settled * self._entry_fraction)

    def entry_cash_available_usd(self):
        return self._entry_budget(self._cash_state()[1])

    def entry_buy_cost_usd(self, quote, quantity):
        """Cash required for a long entry at the current execution price."""
        instrument = self.cache.instrument(quote.instrument_id)
        price, _ = self._entry_book(quote)
        return self._buy_cost(instrument, quantity, notional(instrument, instrument.make_qty(quantity), price))

    def _spread_exceeded(self, ask, bid, *, at_bid):
        if self._max_entry_spread is None:
            return False
        if self._side_spread:
            return 10_000 * (ask - bid) > self._max_entry_spread * (bid if at_bid else ask)
        # Preserve the threshold units of legacy max_entry_spread_bp profiles.
        return 20_000 * (ask - bid) > self._max_entry_spread * (ask + bid)

    def _decision(self, decision, *, selling=False):
        ids = dict.fromkeys(decision.selected)
        self._counts["decisions"] += 1
        self._counts["selected"] += len(ids)
        now = self.clock.timestamp_ns()
        resting = set()
        if self._post_bid and now == decision.at_ns:
            for order, _ in tuple(self._pending.values()):
                if not order.is_post_only:
                    continue
                if order.instrument_id not in ids:
                    self._cancel_bid(order)
                resting.add(order.instrument_id)
        if (self._signal_exits and self._terminal_invalid is None and now == decision.at_ns
                and self._open <= now < self._close - self._slots[0][0]):
            held = set()
            for position in self.cache.positions_open(strategy_id=self.strategy_id):
                iid = position.instrument_id
                held.add(iid)
                # An excluded quote (e.g. a locked book) conveys no deselection signal.
                if iid not in decision.quotes:
                    continue
                if iid in ids or self._selling(iid) or not position.is_long:
                    continue
                quote = self.cache.quote(iid)
                at = self._watched[iid]
                if self._fresh(quote, now, selling=True) and quote.ts_init > at:
                    quantity = position.quantity.as_decimal() if self._binary else int(position.quantity)
                    self._send_limit(self.cache.instrument(iid), quantity, quote, position, at)
            ids = tuple(iid for iid in ids if iid not in held and iid not in resting)
        if not ids:
            return
        outside = now != decision.at_ns or now < self._open
        if self._slots:
            if self._terminal_invalid is not None:
                self._counts["ineligible"] += len(ids)
                return
            outside |= self._close - self._slots[0][0] <= now + self._latency
        else:
            outside |= (now + self._latency >= decision.exit_ns
                        or decision.exit_ns + self._latency >= self._close)
        if outside:
            self._counts["outsideWindow"] += len(ids)
            return
        total, settled = self._cash_state()
        if settled < total:
            self._counts["fundingLimited"] += 1
        candidates = []
        allowed = (Equity,) if self._margin else (Equity, OptionContract)
        if self._binary:
            allowed = (BinaryOption,)
        for iid in ids:
            instrument = self.cache.instrument(iid)
            if (str(iid) not in self._members or not isinstance(instrument, allowed)
                    or instrument.quote_currency != self._currency):
                self._counts["ineligible"] += 1
                continue
            quote = decision.pricing_quotes.get(iid)
            if (not self._fresh(quote, now) or quote.instrument_id != iid or quote_key(quote) != quote_key(self.cache.quote(iid))):
                self._counts["invalidEntryQuote"] += 1
                continue
            price = quote.ask_price.as_decimal()
            if self._max_entry_spread is not None or self._min_entry_depth is not None:
                bid = quote.bid_price.as_decimal()
                if self._spread_exceeded(price, bid, at_bid=selling or self._post_bid):
                    self._counts["entrySpreadSkipped"] += 1
                    continue
                if self._min_entry_depth is not None and min(
                        bid * quote.bid_size.as_decimal(), price * quote.ask_size.as_decimal()
                ) * (1 if self._binary else instrument.multiplier.as_decimal()) < self._min_entry_depth:
                    self._counts["entryDepthSkipped"] += 1
                    continue
            if self._post_bid and self._expiry(quote) <= now + self._latency + self._cancel_delay + 1:
                self._counts["invalidEntryQuote"] += 1
                continue
            if quote.ts_init <= self._used_through.get((iid, OrderSide.BUY), -1):
                self._counts["entryQuoteAlreadyUsed"] += 1
                continue
            candidates.append((instrument, quote))
        if not candidates:
            return
        budget = self._entry_budget(settled)
        quantities = self._allocate(candidates, budget, decision.entry_weights)
        self._counts["unfunded"] += quantities.count(0)
        if not any(quantities):
            return
        if not self._slots:
            self._batches[now] = defaultdict(Decimal if self._binary else int)
        for (instrument, quote), qty in zip(candidates, quantities):
            if not qty:
                continue
            tags = None
            if decision.entry_weights is not None:
                tags = [f"entryWeight:{decision.entry_weights.get(instrument.id, 0)}", f"entryBudgetUsd:{budget}"]
            self._send_limit(instrument, qty, quote, tags=tags)
            if self._slots:
                if instrument.id not in self._watched:
                    self.subscribe_quotes(instrument.id)
                self._watched[instrument.id] = now
        if not self._slots:
            self.clock.set_time_alert_ns(f"liquidate-{now}", decision.exit_ns, self._liquidate, allow_past=False)

    def _sizing_skip(self, weight, available, unit_cost, legs=1):
        if weight == 0:
            self._counts["zeroWeight"] += legs
        elif available * weight < unit_cost <= available:
            self._counts["weightBelowUnit"] += legs
        else:
            return False
        return True

    def _allocate(self, candidates, cash, weights=None):
        # Start equal, then reuse unspent cash in rank order before submitting orders.
        quantities = [0] * len(candidates)
        costs = [Decimal(0)] * len(candidates)
        initial = cash
        share = cash / len(candidates)
        bid_limited = set() if self._two_sided_entry_depth else None
        for equal in ((True, False) if weights is None else (True,)):
            for i, (instrument, quote) in enumerate(candidates):
                budget = share if equal else cash + costs[i]
                if weights is not None:
                    budget = min(cash, initial * weights.get(instrument.id, 0))
                limit, size = self._entry_book(quote)
                price = limit.as_decimal() * (1 if self._binary else instrument.multiplier.as_decimal())
                low, high = quantities[i], max(0, int(budget // price))
                while low < high:
                    mid = (low + high + 1) // 2
                    if self._buy_cost(instrument, mid, mid * price) <= budget:
                        low = mid
                    else:
                        high = mid - 1
                if low < self._minimum_quantity and weights is not None and self._sizing_skip(
                        weights.get(instrument.id, 0), initial,
                        self._buy_cost(instrument, self._minimum_quantity, self._minimum_quantity * price)):
                    quantities[i] = None  # Intentional sizing skips are not funding failures.
                    continue
                depth = int(size)
                if bid_limited is not None and min(low, depth) > int(quote.bid_size):
                    # Size against visible liquidity only. Exits still use the actual later bid.
                    depth = int(quote.bid_size)
                    bid_limited.add(i)
                if equal and low > depth:
                    self._counts["entryDepthLimited"] += 1
                qty = min(low, depth)
                if qty >= self._minimum_quantity and qty > quantities[i]:
                    cost = self._buy_cost(instrument, qty, qty * price)
                    cash -= cost - costs[i]
                    quantities[i], costs[i] = qty, cost
        if bid_limited:
            self._counts.setdefault("entryBidDepthLimited", 0)
            self._counts["entryBidDepthLimited"] += len(bid_limited)
        return quantities

    def _buy_cost(self, instrument, quantity, notional):
        if isinstance(self._fee_rule, AlpacaRetailOptionsRule):
            base = self._fee_rule.charge(quantity, notional, instrument.multiplier.as_decimal())
        else:
            base = self._fee_rule.charge(quantity, notional) if self._fee_rule else self._fee
        assessment = self._assessments.purchase_bound(quantity) if self._assessments else 0
        return notional + (base + assessment) * self._leverage

    def _expiry(self, quote):
        # End the bid before liquidation and while the submission reference is fresh.
        return min(self._close - self._slots[0][0], quote.ts_event + self._age) // 1000 * 1000

    def _entry_book(self, quote):
        if self._post_bid:
            return quote.bid_price, quote.bid_size
        return quote.ask_price, quote.ask_size

    def _send_limit(self, instrument, requested, quote, position=None, at=None, tags=None):
        buy = position is None
        side = OrderSide.BUY if buy else OrderSide.SELL
        key = instrument.id, side
        used = self._used_through.get(key, -1)
        if quote.ts_init <= used:
            self._counts["entryQuoteAlreadyUsed" if buy else "exitQuoteAlreadyUsed"] += 1
            return
        price, depth = self._entry_book(quote) if buy else (quote.bid_price, quote.bid_size)
        qty = min(requested, depth.as_decimal() if self._binary else int(depth))
        if qty < requested:
            self._counts["entryDepthLimited" if buy else "exitDepthLimited"] += 1
        if qty < self._minimum_quantity:
            return
        if not buy and used > at:
            self._counts["exitRetries"] += 1
        self._used_through[key] = quote.ts_init
        passive = buy and self._post_bid
        expiry = self._expiry(quote) if passive else None
        order = self.order_factory.limit(
            instrument.id, side, instrument.make_qty(qty), price,
            time_in_force=TimeInForce.GTD if passive else TimeInForce.IOC,
            expire_time=expiry, post_only=passive, reduce_only=not buy,
            tags=tags if buy or self._slots else [f"decision:{at}"])
        reserved = 0
        if buy:
            reserved = self._buy_cost(instrument, qty, notional(instrument, order.quantity, price))
        self._pending[order.client_order_id] = (order, reserved)
        self._counts["buyOrders" if buy else "sellOrders"] += 1
        self.submit_order(order, position_id=None if buy else position.id)

        if passive:
            # A sparse L1 feed may match the next tick before checking native GTD expiry.
            at_ns = order.expire_time_ns - self._cancel_delay - 1
            # A per-alert callback keeps its captured order alive after expiry in rc12.
            self.clock.set_time_alert_ns(str(order.client_order_id), at_ns, allow_past=False)

    def on_time_event(self, event):
        if pending := self._pending.get(ClientOrderId(event.name)):
            self._cancel_bid(pending[0])

    def _cancel_bid(self, order):
        latest = self.cache.order(order.client_order_id)
        if latest.is_open and not latest.is_pending_cancel:
            self.cancel_order(order.client_order_id)

    def on_quote(self, quote):
        if quote.ts_init < self._first_slot:
            return
        iid = quote.instrument_id
        at = self._watched.get(iid)
        if at is None or self._terminal_invalid is not None:
            return
        now = self.clock.timestamp_ns()
        if (quote.ts_init != now or quote.ts_init <= at
                or now + self._latency >= self._close or not self._fresh(quote, now, selling=True)):
            return
        slot = next((i for i, (start, end) in enumerate(self._slots)
                     if self._close - start <= now < self._close - end), None)
        if slot is None or (iid, slot) in self._used_slots or self._selling(iid):
            return
        positions = self.cache.positions_open(strategy_id=self.strategy_id, instrument_id=iid)
        if not positions or not positions[0].is_long or quote.ts_init <= self._used_through.get((iid, OrderSide.SELL), -1):
            return
        self._used_slots.add((iid, slot))
        self._slot_attempts[slot] += 1
        position = positions[0]
        quantity = position.quantity.as_decimal() if self._binary else int(position.quantity)
        self._send_limit(self.cache.instrument(iid), quantity, quote, position, at)

    def _selling(self, iid):
        return any(o.instrument_id == iid and o.side == OrderSide.SELL for o, _ in self._pending.values())

    @callback
    def _liquidate(self, event):
        now = self.clock.timestamp_ns()
        last = self._close - self._latency - 1
        at = int(event.name.split("-")[-1])
        batch = self._batches[at]
        for position in self.cache.positions_open(strategy_id=self.strategy_id):
            iid = position.instrument_id
            qty = batch.get(iid)
            if not qty or not position.is_long or self._selling(iid):
                continue
            quote = self.cache.quote(iid)
            if not self._fresh(quote, now, selling=True) or quote.ts_init <= at:
                self._counts["invalidExitQuote"] += 1
                continue
            self._send_limit(self.cache.instrument(iid), qty, quote, position, at)
        if now < last and any(batch.values()):
            self.clock.set_time_alert_ns(event.name, min(now + self._retry, last),
                                         self._liquidate, allow_past=False)
        else:
            del self._batches[at]

    def on_order_filled(self, event):
        if not self._slots:
            order = self.cache.order(event.client_order_id)
            buy = event.order_side == OrderSide.BUY
            at = order.ts_init if buy else int(order.tags[0].split(":")[1])
            if at in self._batches:
                qty = event.last_qty.as_decimal() if self._binary else int(event.last_qty)
                self._batches[at][event.instrument_id] += qty * (1 if buy else -1)
        self._used_through[event.instrument_id, event.order_side] = event.ts_event
        instrument = self.cache.instrument(event.instrument_id)
        assessment = self._assessments.fill(event, instrument) if self._assessments else 0
        if not self._binary and not self._margin and event.order_side == OrderSide.SELL:
            credit = notional(instrument, event.last_qty, event.last_px)
            net = credit - event.commission.as_decimal() - assessment
            if net > 0:
                self._unsettled[self._due] += net

    def on_order_event(self, event):
        self.publish_message("alphazonai.order", event)
        key = event.client_order_id
        if key not in self._pending or not self.cache.is_order_closed(key):
            return
        order = self.cache.order(key)
        # A queued acceptance can already see a filled cache snapshot.
        if order.last_event.event_id == event.event_id:
            self._order_closed(order, event)

    def _order_closed(self, order, event):
        del self._pending[event.client_order_id]
        side = "buy" if order.side == OrderSide.BUY else "sell"
        if isinstance(event, (OrderDenied, OrderRejected)):
            self._counts[side + "Rejected"] += 1
        elif order.filled_qty == 0:
            self._counts[side + "Missed"] += 1
        elif order.filled_qty < order.quantity:
            self._counts[side + "Partial"] += 1

    def report(self):
        return {**self._counts, "release": self._release,
                **({"accountType": "MARGIN", "leverage": str(self._leverage),
                    "peakBuyingPowerUsd": str(self._peak_budget)} if self._margin else {}),
                **({"reuseUnsettledProceeds": True} if self._reuse_proceeds else {}),
                **({"entryCashFraction": str(self._entry_fraction)} if self._entry_fraction != 1 else {}),
                **({"twoSidedEntryDepth": True} if self._two_sided_entry_depth else {}),
                **({"postOnlyEntry": True} if self._post_bid else {}),
                **({"feeSchedule": self._fee_rule.report()} if self._fee_rule else {"feeUsd": str(self._fee)}),
                **({"dailyEquityAssessmentsUsd": str(self._assessments.total)} if self._assessments else {}),
                **({"maxEntrySideSpreadBp" if self._side_spread else "maxEntrySpreadBp": str(self._max_entry_spread)}
                   if self._max_entry_spread is not None else {}),
                **({"minEntryDepthUsd": str(self._min_entry_depth)} if self._min_entry_depth is not None else {}),
                "retryNs": str(self._retry),
                **({"closeSlotsNs": [[str(n) for n in slot] for slot in self._slots],
                    "closeSlotAttempts": self._slot_attempts, "terminalInvalidSession": self._terminal_invalid}
                   if self._slots else {}),
                "orderLatencyNs": str(self._latency), "maxAgeNs": str(self._age),
                "unsettledUsd": str(sum(self._unsettled.values())),
                "pendingOrders": len(self._pending),
                "reservedUsd": str(sum(reserved for _, reserved in self._pending.values())),
                "openPositions": self.cache.positions_open_count(strategy_id=self.strategy_id)}

"""Attribute native fills to the book visible at order submission."""
from collections import Counter, defaultdict
from dataclasses import dataclass, field
from decimal import Decimal

from nautilus_trader.accounting.accounts.cash import CashAccount
from nautilus_trader.accounting.accounts.margin import MarginAccount
from nautilus_trader.common.actor import Actor
from nautilus_trader.model.currencies import USD
from nautilus_trader.model.enums import OrderSide
from nautilus_trader.model.events import OrderFilled, OrderSubmitted
from nautilus_trader.model.instruments import BinaryOption, Equity, OptionContract

from .factor import fresh_quote


def _book(q):
    if q is not None:
        return dict(eventNs=str(q.ts_event), receiptNs=str(q.ts_init), bid=str(q.bid_price), ask=str(q.ask_price))


@dataclass
class Basket:
    totals: Counter = field(default_factory=Counter)
    opened: Counter = field(default_factory=Counter)
    group: str = "unmatched"
    missing: dict | None = None


class ExecutionCosts(Actor):
    """Positive costs reduce P&L. Only fully attributed flat accounts report a decomposition."""

    def __init__(self, max_age_ns, assessments=None, *, short_put=False, vertical_credit=False):
        super().__init__()
        if type(max_age_ns) is not int or max_age_ns < 0:
            raise ValueError("Expected nonnegative integer max_age_ns")
        self.max_age_ns = max_age_ns
        self._assessments = assessments
        self._short_put = short_put
        self._vertical_credit = vertical_credit

    def on_start(self):
        accounts = self.cache.accounts()
        if len(accounts) != 1 or not isinstance(accounts[0], (CashAccount, MarginAccount)):
            raise ValueError("ExecutionCosts requires one historical account")
        balances = accounts[0].balances()
        if len(balances) != 1:
            raise ValueError("ExecutionCosts requires one account currency")
        self._currency = next(iter(balances))
        if self._currency != USD and (self._currency.code.lower() != "pusd" or not isinstance(accounts[0], CashAccount)):
            raise ValueError("Expected a USD account or a pUSD cash account")
        if self.cache.positions_open():
            raise ValueError("ExecutionCosts requires a flat opening account")
        self._account = accounts[0]
        if self._currency != USD:
            self._assessments = None
        self._money_unit = Decimal(1).scaleb(-self._currency.precision)
        self._opening = self._account.balance(self._currency).total.as_decimal()
        self._pending = {}
        self._counts = dict.fromkeys(("submissions", "unfilledOrders", "partialOrders", "fills",
                                      "matchedFills", "expiredFills", "missingSubmissionFills"), 0)
        self._quotes = {k: dict.fromkeys(("fresh", "missing", "stale", "invalid"), 0)
                        for k in ("submissionQuotes", "fillQuotes")}
        self._totals = dict.fromkeys(("quoteSidePnl", "spreadCost", "fillVsQuoteCost", "roundingCost", "commission"),
                                    Decimal(0))
        self._effect = Decimal(0)
        self._groups = {k: Counter() for k in ("fullyPriced", "missingMarks", "unmatched")}
        self._baskets = defaultdict(Basket)
        self._lots = defaultdict(dict)
        self._examples = []
        self._fill_times = defaultdict(list)
        self._missing_examples = []
        self.msgbus.subscribe("events.order.*", self._order)

    def on_stop(self):
        self.msgbus.unsubscribe("events.order.*", self._order)

    def selected_marks(self, at_ns, marks):
        """Match only funded names, but require the whole original selection for a paid mark."""
        basket = self._baskets.get(at_ns)
        if not basket:
            return
        marks = dict(marks)  # Materialize exact prices only for decisions that actually filled.
        if not basket.opened.keys() <= marks.keys():
            return
        if None in marks.values():
            basket.group = "missingMarks"
            if len(self._missing_examples) < 4:
                missing = [i for i, mark in marks.items() if mark is None]
                basket.missing = dict(decisionNs=str(at_ns), plannedExitNs=str(self.clock.timestamp_ns()),
                                     missing=[dict(instrument=str(i), **{"sold" if self._short_put else "bought": str(basket.opened[i])},
                                                   latestQuote=_book(self.cache.quote_tick(i))) for i in missing[:4]])
                self._missing_examples.append(basket.missing)
        else:
            basket.group = "fullyPriced"
            basket.totals["paidMarkUsd" if self._currency == USD else "paidMark"] = sum(
                qty * marks[i] * (self.cache.instrument(i).multiplier.as_decimal() if self._currency == USD else 1)
                for i, qty in basket.opened.items()
            )

    def _summary(self, g):
        entries = "legEntries" if self._vertical_credit else "sales" if self._short_put else "purchases"
        mark = "paidMarkUsd" if self._currency == USD else "paidMark"
        return dict(decisions=g["decisions"], fills=g["fills"], **{entries: g["entries"]},
                    shares=str(g["shares"]), beforeFees=str(g["beforeFees"]),
                    **({"contracts": str(g["contracts"])} if "contracts" in g else {}),
                    commission=str(g["commission"]), net=str(g["beforeFees"] - g["commission"]),
                    **{mark: str(g[mark]) if mark in g else None})

    def _by_selection(self):
        for basket in self._baskets.values():
            if basket.missing:
                basket.missing["basket"] = self._summary(basket.totals)
            self._groups[basket.group].update(basket.totals)
        self._baskets.clear()
        if sum(g["beforeFees"] - g["commission"] for g in self._groups.values()) != self._effect:
            raise ValueError("Selection groups do not reconcile to fill cash")
        return {key: self._summary(g) for key, g in self._groups.items()}

    def _quote(self, event, selling, group):
        q = self.cache.quote_tick(event.instrument_id)
        now = event.ts_event
        if q is None:
            status = "missing"
        elif fresh_quote(q, now, self.max_age_ns, allow_locked=(self.cache.order(event.client_order_id).is_reduce_only
                                                               if self._vertical_credit else selling != self._short_put)):
            status = "fresh"
        elif q.ts_event <= q.ts_init <= now and now - q.ts_event > self.max_age_ns:
            status = "stale"
        else:
            status = "invalid"
        self._quotes[group][status] += 1
        return q, status

    def _order(self, event):
        key = event.client_order_id
        if isinstance(event, OrderSubmitted):
            self._counts["submissions"] += 1
            selling = self.cache.order(key).side == OrderSide.SELL
            self._pending[key] = event.ts_event, *self._quote(event, selling, "submissionQuotes")
            return
        if isinstance(event, OrderFilled):
            self._fill(event, *self._pending.get(key, (None, None, "unknown")))
        if key in self._pending:
            order = self.cache.order(key)
            if order.is_closed:
                submitted, reference, status = self._pending.pop(key)
                if order.filled_qty < order.quantity:
                    price = getattr(order, "price", None)
                    self._fill_times["incompleteOrders"].append(dict(
                        orderId=str(key), instrument=str(order.instrument_id), side=order.side.name,
                        quantity=str(order.quantity), filledQuantity=str(order.filled_qty),
                        limitPrice=str(price) if price is not None else None, status=order.status.name,
                        submitNs=str(submitted), closedNs=str(event.ts_event),
                        submissionStatus=status, submissionQuote=_book(reference),
                        closingQuote=_book(self.cache.quote_tick(order.instrument_id))))
                self._counts["unfilledOrders"] += order.filled_qty == 0
                self._counts["partialOrders"] += 0 < order.filled_qty < order.quantity

    def _fill(self, event, submitted, reference, status):
        instrument = self.cache.instrument(event.instrument_id)
        instruments = (Equity, OptionContract) if self._currency == USD else (BinaryOption,)
        if (event.account_id != self._account.id or not isinstance(instrument, instruments)
                or event.currency != self._currency or event.commission.currency != self._currency):
            raise ValueError("Unexpected fill instrument, currency or account")
        tags = self.cache.order(event.client_order_id).tags or ()
        sell = event.order_side == OrderSide.SELL
        current, quality = self._quote(event, sell, "fillQuotes")
        now = event.ts_event
        expired = status == "fresh" and now - reference.ts_event > self.max_age_ns
        matched = status == quality == "fresh" and submitted <= now and not expired
        self._counts["fills"] += 1
        self._counts["matchedFills"] += matched
        self._counts["expiredFills"] += expired
        self._counts["missingSubmissionFills"] += submitted is None
        qty = event.last_qty.as_decimal()
        price = event.last_px.as_decimal()
        fee = event.commission.as_decimal()
        if self._assessments:
            fee += self._assessments.fill(event, instrument)
        amount = instrument.notional_value(event.last_qty, event.last_px).as_decimal()
        cash_effect = amount if sell else -amount
        self._effect += cash_effect - fee
        self._totals["commission"] += fee
        iid = event.instrument_id
        lots = self._lots[iid]
        entry = sell == self._short_put
        if self._vertical_credit:
            entry = not self.cache.order(event.client_order_id).is_reduce_only
        if entry:
            basket = self._baskets[submitted]
            lots[submitted] = lots.get(submitted, 0) + qty
            basket.opened[iid] += qty
            group = basket.totals
            group["decisions"] = 1
            group["entries"] = len(basket.opened)
            group["contracts" if isinstance(instrument, (BinaryOption, OptionContract)) else "shares"] += qty
            group["fills"] += 1
            group["beforeFees"] += cash_effect
            group["commission"] += fee
        else:
            # Timed exits identify a decision. A combined close consumes lots FIFO.
            decision = next((int(t[9:]) for t in tags if t.startswith("decision:")), None)
            remaining, close_cash, charges = qty, cash_effect, fee
            while remaining:
                at = decision if decision is not None else next(iter(lots), None)
                if at not in lots:
                    group = self._groups["unmatched"]
                    group["fills"] += 1
                    group["beforeFees"] += close_cash
                    group["commission"] += charges
                    break
                basket = self._baskets[at]
                part = min(remaining, lots[at])
                cash = close_cash if part == remaining else (close_cash * part / remaining).quantize(self._money_unit)
                cost = charges if part == remaining else (charges * part / remaining).quantize(self._money_unit)
                basket.totals["fills"] += 1
                basket.totals["beforeFees"] += cash
                basket.totals["commission"] += cost
                if basket.missing:
                    close = "lastPurchase" if self._short_put else "lastSale"
                    basket.missing[close] = dict(instrument=str(iid), fillNs=str(now), price=str(price),
                                                 quantity=str(part), submissionQuote=_book(reference))
                remaining -= part
                close_cash -= cash
                charges -= cost
                lots[at] -= part
                if not lots[at]:
                    del lots[at]
        series = "optionFillTimes" if isinstance(instrument, OptionContract) else "equityFillTimes"
        if isinstance(instrument, BinaryOption):
            series = "binaryFillTimes"
        self._fill_times[series].append(dict(
            instrument=str(event.instrument_id), side=event.order_side.name,
            quantity=str(qty), price=str(price), commission=str(fee),
            submissionQuote=_book(reference), submitNs=str(submitted) if submitted is not None else None,
            fillNs=str(now)))
        for tag in tags:
            key, _, value = tag.partition(":")
            if key in ("entryWeight", "entryBudgetUsd", "entryDecisionNs"):
                self._fill_times[series][-1][key] = value
        if len(self._examples) < 4:
            self._examples.append(dict(instrument=str(event.instrument_id), orderId=str(event.client_order_id),
                                       side=event.order_side.name, quantity=str(qty), price=str(price),
                                       commission=str(fee), submitNs=str(submitted) if submitted is not None else None,
                                       fillNs=str(now), submissionQuote=_book(reference), fillQuote=_book(current),
                                       submissionStatus=status, fillStatus=quality, expired=expired, matched=matched))
        if matched:
            bid, ask = reference.bid_price.as_decimal(), reference.ask_price.as_decimal()
            units = qty if isinstance(instrument, BinaryOption) else qty * instrument.multiplier.as_decimal()
            signed = -units if sell else units
            # A resting post-only fill earns its own side of the submission spread.
            passive = self.cache.order(event.client_order_id).is_post_only
            side = bid if sell != passive else ask
            self._totals["quoteSidePnl"] -= signed * side
            # Signed half-width is descriptive only. Executable sides already include the spread.
            self._totals["spreadCost"] += (-units if passive else units) * (ask - bid) / 2
            self._totals["fillVsQuoteCost"] += signed * (price - side)
            self._totals["roundingCost"] += (amount - units * price) * (-1 if sell else 1)

    def report(self):
        closing = self._account.balance(self._currency).total.as_decimal()
        if self._assessments:
            closing -= self._assessments.total
        reconciled = closing - self._opening == self._effect
        positions = len(self.cache.positions_open())
        pnl = None
        if not reconciled:
            status = "cash_mismatch"
        elif positions or self._pending:
            status = "open_positions" if positions else "open_orders"
        elif self._counts["matchedFills"] != self._counts["fills"]:
            status = "unmatched"
        elif not self._counts["fills"]:
            status = "no_fills"
        else:
            t = self._totals
            gross = t["quoteSidePnl"] - t["fillVsQuoteCost"] - t["roundingCost"]
            if gross - t["commission"] != self._effect:
                raise ValueError("Execution attribution does not reconcile to fill cash")
            status = "reconciled"
            pnl = {k: format(v, "f") for k, v in dict(t, beforeFees=gross, net=self._effect).items()}
        return dict(currency=self._currency.code, status=status, **self._counts, **self._quotes,
                    pendingOrders=len(self._pending), openPositions=positions,
                    bySelection=self._by_selection() if reconciled and not positions and not self._pending else None,
                    missingMarkExamples=self._missing_examples,
                    openingBalance=str(self._opening), closingBalance=str(closing),
                    cashEffect=str(self._effect), commission=str(self._totals["commission"]),
                    **({"dailyEquityAssessmentsUsd": str(self._assessments.total),
                        "baseCommissionUsd": str(self._totals["commission"] - self._assessments.total)}
                       if self._assessments else {}),
                    **self._fill_times,
                    cashReconciled=reconciled, pnl=pnl, examples=self._examples)

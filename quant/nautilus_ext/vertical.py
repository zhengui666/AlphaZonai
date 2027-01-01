"""Leg into and out of one intraday vertical using native IOC orders."""
from decimal import Decimal

from nautilus_trader.model.currencies import USD
from nautilus_trader.model.enums import OptionKind, OrderSide, TimeInForce
from nautilus_trader.model.instruments import OptionContract

from .execution import CashExecution
from .factor import quote_key
from .fees import AlpacaRetailOptionsRule, DailyEquityAssessment, affordable_contracts


class VerticalCreditExecution(CashExecution):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        if not self._signal_exits or self._post_bid or self._assessments is not None:
            raise ValueError("Credit verticals require IOC orders, intraday exits and option fees")
        self._legs = ()
        self._phase = None
        self._width = self._peak_collateral = Decimal(0)
        self._counts.update(pairSubmissions=0, pairedContractsRequested=0, imbalancedPairs=0,
                            incompleteSelections=0, nonCreditSelections=0)

    def entry_cash_available_usd(self):
        if self._legs and (self._pending or self.cache.positions_open(strategy_id=self.id)):
            return Decimal(0)
        return super().entry_cash_available_usd()

    def _decision(self, decision):
        ids = tuple(dict.fromkeys(decision.selected))
        self._counts["decisions"] += 1
        self._counts["selected"] += len(ids)
        now = self.clock.timestamp_ns()
        if now != decision.at_ns or not self._open <= now < self._entry_end:
            self._counts["outsideWindow"] += len(ids)
            return
        if self._terminal_invalid is not None:
            return
        if self._legs and not self._pending and not self.cache.positions_open(strategy_id=self.id):
            self._reset_pair()
        if self._legs:
            if (all(leg.id in decision.quotes for leg in self._legs)
                    and {leg.id for leg in self._legs} != set(ids)):
                self._phase = "unwind"
            self._advance(now)
            return
        if len(ids) != 2:
            self._counts["incompleteSelections"] += bool(ids)
            return
        legs = [self.cache.instrument(iid) for iid in ids]
        if any(str(iid) not in self._members or not isinstance(leg, OptionContract)
               or leg.quote_currency != USD or leg.multiplier.as_decimal() != 100
               or leg.expiration_ns < self._close for iid, leg in zip(ids, legs)):
            self._counts["ineligible"] += 2
            return
        a, b = legs
        if (a.underlying != b.underlying or a.expiration_ns != b.expiration_ns
                or a.option_kind != b.option_kind or a.strike_price == b.strike_price):
            self._counts["ineligible"] += 2
            return
        hedge, short = sorted(legs, key=lambda leg: leg.strike_price,
                              reverse=a.option_kind == OptionKind.CALL)
        hedge_quote = self._entry_quote(hedge, decision, now)
        short_quote = self._entry_quote(short, decision, now, selling=True)
        if hedge_quote is None or short_quote is None:
            return
        if hedge_quote.ts_init <= self._used_through.get((hedge.id, OrderSide.BUY), -1):
            self._counts["entryQuoteAlreadyUsed"] += 1
            return
        cash = self.entry_cash_available_usd()
        available = cash
        if decision.entry_weights is not None:
            weight = sum(decision.entry_weights.get(i, 0) for i in ids)
            cash *= weight
        debit = hedge_quote.ask_price.as_decimal() * 100
        credit = short_quote.bid_price.as_decimal() * 100
        width = abs(a.strike_price.as_decimal() - b.strike_price.as_decimal()) * 100
        qty = min(int(hedge_quote.ask_size), int(short_quote.bid_size),
                  max(0, int(cash // (width + debit))))
        def required(qty):
            buy = self._buy_cost(hedge, qty, qty * debit)
            sell_fee = self._sale_fee(short, qty, qty * credit)
            close_fees = self._sale_fee(hedge, qty, qty * debit) + (
                self._buy_cost(short, qty, qty * (credit + width)) - qty * (credit + width))
            return buy + qty * width + sell_fee + close_fees, buy, sell_fee

        if qty:
            cost, buy, sell_fee = required(qty)
            if cost > cash:
                qty = affordable_contracts(qty - 1, cash, lambda n: required(n)[0])
                if qty:
                    _, buy, sell_fee = required(qty)
        if not qty:
            if decision.entry_weights is not None and self._sizing_skip(weight, available, required(1)[0], 2):
                return
            self._counts["unfunded"] += 2
            return
        if credit - debit >= width or qty * credit <= buy + sell_fee:
            self._counts["nonCreditSelections"] += 1
            return
        self._entry_at = now
        self._weights = decision.entry_weights
        self._legs = hedge, short
        self._phase = "hedge"
        self._width = width
        self._peak_collateral = max(self._peak_collateral, width * qty)
        self._counts["pairSubmissions"] += 1
        self._counts["pairedContractsRequested"] += qty
        for leg in self._legs:
            self._watched[leg.id] = now
            self.subscribe_quote_ticks(leg.id)
        self._send_leg(hedge, OrderSide.BUY, qty, hedge_quote)

    @property
    def _entry_end(self):
        return self._close - self._slots[0][0] - self._latency

    def _entry_quote(self, leg, decision, now, *, selling=False):
        quote = decision.pricing_quotes.get(leg.id)
        if (not self._fresh(quote, now) or quote.instrument_id != leg.id
                or quote_key(quote) != quote_key(self.cache.quote_tick(leg.id))):
            self._counts["invalidEntryQuote"] += 1
            return None
        ask, bid = quote.ask_price.as_decimal(), quote.bid_price.as_decimal()
        if self._spread_exceeded(ask, bid, at_bid=selling):
            self._counts["entrySpreadSkipped"] += 1
            return None
        if self._min_entry_depth is not None and min(
                bid * quote.bid_size.as_decimal(), ask * quote.ask_size.as_decimal()) * 100 < self._min_entry_depth:
            self._counts["entryDepthSkipped"] += 1
            return None
        return quote

    def _sale_fee(self, leg, qty, proceeds):
        fee = self._buy_cost(leg, qty, proceeds) - proceeds
        if isinstance(self._fee_rule, AlpacaRetailOptionsRule):
            fee += DailyEquityAssessment.cents(proceeds * self._fee_rule.sec)
        return fee

    def _position(self, leg):
        positions = self.cache.positions_open(strategy_id=self.id, instrument_id=leg.id)
        return positions[0] if positions else None

    def _send_leg(self, leg, side, requested, quote, position=None):
        entry = position is None
        key = leg.id, side
        if quote.ts_init <= self._used_through.get(key, -1):
            self._counts["entryQuoteAlreadyUsed" if entry else "exitQuoteAlreadyUsed"] += 1
            return False
        buy = side == OrderSide.BUY
        price, depth = (quote.ask_price, quote.ask_size) if buy else (quote.bid_price, quote.bid_size)
        qty = min(requested, int(depth))
        if qty < requested:
            self._counts["entryDepthLimited" if entry else "exitDepthLimited"] += 1
        if not qty:
            return False
        self._used_through[key] = quote.ts_init
        tags = None
        if entry:
            tags = [f"entryDecisionNs:{self._entry_at}"]
            if self._weights is not None:
                tags.append(f"entryWeight:{self._weights.get(leg.id, 0)}")
        order = self.order_factory.limit(leg.id, side, leg.make_qty(qty), price,
                                         time_in_force=TimeInForce.IOC, reduce_only=not entry, tags=tags)
        self._pending[order.client_order_id] = order, 0
        self._counts["buyOrders" if buy else "sellOrders"] += 1
        self.submit_order(order, position_id=None if entry else position.id)
        return True

    def on_quote_tick(self, quote):
        # No action while both legs are held outside the liquidation windows.
        if self._phase == "held" and quote.ts_init < self._first_slot:
            return
        now = self.clock.timestamp_ns()
        if quote.ts_init == now and quote.instrument_id in self._watched:
            self._advance(now)

    def _reset_pair(self):
        self._legs = ()
        self._phase = None
        self._unwatch()

    def _advance(self, now):
        if (not self._legs or self._pending or self._terminal_invalid is not None
                or now + self._latency >= self._close):
            return
        hedge, short = self._legs
        long_position, short_position = self._position(hedge), self._position(short)
        if not long_position and not short_position:
            self._reset_pair()
            return
        slot = next((i for i, (start, end) in enumerate(self._slots)
                     if self._close - start <= now < self._close - end), None)
        if slot is not None or (self._phase == "short" and now >= self._entry_end):
            self._phase = "unwind"
        if self._phase == "short":
            quote = self.cache.quote_tick(short.id)
            if not self._fresh(quote, now):
                self._phase = "unwind"
                return
            # The short leg can see a different book after the hedge fills.
            if self._side_spread and self._spread_exceeded(quote.ask_price.as_decimal(), quote.bid_price.as_decimal(), at_bid=True):
                self._counts["entrySpreadSkipped"] += 1
            else:
                qty = min(int(long_position.quantity), int(quote.bid_size))
                proceeds = qty * quote.bid_price.as_decimal() * 100
                debit = qty * Decimal(str(long_position.avg_px_open)) * 100
                if (self._buy_cost(hedge, qty, debit) + self._sale_fee(short, qty, proceeds) < proceeds < debit + qty * self._width
                        and self._send_leg(short, OrderSide.SELL, qty, quote)):
                    return
                self._counts["nonCreditSelections"] += 1
            self._phase = "unwind"
        if self._phase == "unwind":
            leg, side, position = ((short, OrderSide.BUY, short_position) if short_position
                                   else (hedge, OrderSide.SELL, long_position))
            quote = self.cache.quote_tick(leg.id)
            if self._fresh(quote, now, selling=side == OrderSide.SELL) and quote.ts_init > self._watched[leg.id]:
                if self._send_leg(leg, side, int(position.quantity), quote, position) and slot is not None:
                    self._slot_attempts[slot] += 1

    def on_order_event(self, event):
        pending = self._pending.get(event.client_order_id)
        super().on_order_event(event)
        if pending is None or event.client_order_id in self._pending or self._phase == "unwind":
            return
        order, _ = pending
        if self._phase == "hedge" and order.filled_qty:
            self._phase = "short"
        elif self._phase == "short":
            hedge = self._position(self._legs[0])
            if hedge is not None and order.filled_qty == hedge.quantity:
                self._phase = "held"
            else:
                self._counts["imbalancedPairs"] += 1
                self._phase = "unwind"

    def report(self):
        short = self._position(self._legs[1]) if self._legs else None
        return {**super().report(), "optionStructure": "vertical_credit", "direction": "vertical_credit",
                "atomicFills": False, "reservedUsd": str(self._width * int(short.quantity) if short else 0),
                "peakCollateralUsd": str(self._peak_collateral)}

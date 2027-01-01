"""Sell fully collateralized puts and buy them back during native historical replay."""
from dataclasses import replace
from decimal import Decimal

from nautilus_trader.model.enums import OptionKind, OrderSide, TimeInForce
from nautilus_trader.model.instruments import OptionContract

from .execution import CashExecution
from .fees import AlpacaRetailOptionsRule, DailyEquityAssessment, affordable_contracts


class CashSecuredPutExecution(CashExecution):
    def __init__(self, *, exit_on_deselection=False, post_only_entry=False, **settings):
        if not exit_on_deselection or post_only_entry or settings.get("assessments") is not None:
            raise ValueError("Cash-secured puts require IOC entries, intraday signal exits and option fees")
        super().__init__(exit_on_deselection=exit_on_deselection, **settings)
        self._peak_collateral = Decimal(0)
        self._held = {}
        self._held_total = Decimal(0)
        self._dirty = set()

    def _decision(self, decision):
        ids = []
        now = self.clock.timestamp_ns()
        held = {p.instrument_id: p for p in self.cache.positions_open(strategy_id=self.id)}
        pending = {o.instrument_id for o, _ in self._pending.values()}
        if (self._signal_exits and self._terminal_invalid is None and now == decision.at_ns
                and self._open <= now < self._close - self._slots[0][0]):
            for iid, position in held.items():
                if iid in decision.selected or iid not in decision.quotes or iid in pending:
                    continue
                quote = self.cache.quote_tick(iid)
                at = self._watched[iid]
                if self._fresh(quote, now, selling=True) and quote.ts_init > at:
                    self._send_limit(self.cache.instrument(iid), int(position.quantity), quote, position, at)
        for iid in dict.fromkeys(decision.selected):
            instrument = self.cache.instrument(iid)
            if (not isinstance(instrument, OptionContract) or instrument.option_kind != OptionKind.PUT
                    or instrument.multiplier.as_decimal() != 100 or instrument.expiration_ns < self._close):
                self._counts["ineligible"] += 1
                self._counts["selected"] += 1
            elif iid not in held and iid not in pending:
                ids.append(iid)
        super()._decision(replace(decision, selected=tuple(ids)), selling=True)

    def _collateral(self, instrument, quantity, premium):
        strike = instrument.strike_price.as_decimal() * 100 * quantity
        cover = self._buy_cost(instrument, quantity, strike)
        if self._fee_rule is None:
            return cover + self._fee
        proceeds = instrument.notional_value(instrument.make_qty(quantity), premium).as_decimal()
        if isinstance(self._fee_rule, AlpacaRetailOptionsRule):
            # Same per-contract components on both legs. SEC applies only to the sale.
            sale_fee = cover - strike + DailyEquityAssessment.cents(proceeds * self._fee_rule.sec)
        else:
            sale_fee = self._buy_cost(instrument, quantity, proceeds) - proceeds
        return cover + sale_fee

    def entry_put_collateral_usd(self, quote, quantity):
        """Reserve strike and fees for a cash-secured sale at the bid."""
        return self._collateral(self.cache.instrument(quote.instrument_id), quantity, quote.bid_price)

    def _held_collateral(self):
        # A fill can change both the remaining size and average opening price.
        for iid in self._dirty:
            instrument = self.cache.instrument(iid)
            positions = self.cache.positions_open(strategy_id=self.id, instrument_id=iid)
            if positions:
                self._held[iid] = sum(self._collateral(instrument, int(p.quantity),
                                      instrument.make_price(p.avg_px_open)) for p in positions)
            else:
                self._held.pop(iid, None)
        if self._dirty:
            self._dirty.clear()
            self._held_total = sum(self._held.values(), Decimal(0))
        return self._held_total

    def _entry_budget(self, settled):
        return max(Decimal(0), super()._entry_budget(settled) - self._held_collateral())

    def _allocate(self, candidates, cash, weights=None):
        initial = cash
        quantities = []
        for instrument, quote in candidates:
            if quote.ts_init <= self._used_through.get((instrument.id, OrderSide.SELL), -1):
                self._counts["entryQuoteAlreadyUsed"] += 1
                quantities.append(None)
                continue
            strike = instrument.strike_price.as_decimal() * 100
            budget = cash if weights is None else min(cash, initial * weights.get(instrument.id, 0))
            qty = min(int(quote.bid_size), max(0, int(budget // strike)))
            reserve = self._collateral(instrument, qty, quote.bid_price) if qty else 0
            if reserve > budget:
                qty = affordable_contracts(qty - 1, budget, lambda n: self._collateral(instrument, n, quote.bid_price))
                if qty:
                    reserve = self._collateral(instrument, qty, quote.bid_price)
            if qty:
                cash -= reserve
            elif weights is not None and self._sizing_skip(
                    weights.get(instrument.id, 0), initial, self.entry_put_collateral_usd(quote, 1)):
                qty = None
            quantities.append(qty)
        return quantities

    def _send_limit(self, instrument, requested, quote, position=None, at=None, tags=None):
        entry = position is None
        side = OrderSide.SELL if entry else OrderSide.BUY
        key = instrument.id, side
        used = self._used_through.get(key, -1)
        if quote.ts_init <= used:
            self._counts["entryQuoteAlreadyUsed" if entry else "exitQuoteAlreadyUsed"] += 1
            return
        price, depth = (quote.bid_price, quote.bid_size) if entry else (quote.ask_price, quote.ask_size)
        qty = min(requested, int(depth))
        if qty < requested:
            self._counts["entryDepthLimited" if entry else "exitDepthLimited"] += 1
        if not qty:
            return
        if not entry and used > at:
            self._counts["exitRetries"] += 1
        self._used_through[key] = quote.ts_init
        order = self.order_factory.limit(instrument.id, side, instrument.make_qty(qty), price,
                                         time_in_force=TimeInForce.IOC, reduce_only=not entry, tags=tags)
        reserved = self._collateral(instrument, qty, price) if entry else 0
        self._pending[order.client_order_id] = order, reserved
        self._peak_collateral = max(self._peak_collateral, self._reserved_collateral())
        self._counts["sellOrders" if entry else "buyOrders"] += 1
        self.submit_order(order, position_id=None if entry else position.id)

    def _reserved_collateral(self):
        return self._held_collateral() + sum(reserved for _, reserved in self._pending.values())

    def on_quote_tick(self, quote):
        if quote.ts_init < self._first_slot:
            return
        iid = quote.instrument_id
        at = self._watched.get(iid)
        now = self.clock.timestamp_ns()
        if (at is None or self._terminal_invalid is not None or quote.ts_init != now or now <= at
                or now + self._latency >= self._close or not self._fresh(quote, now, selling=True)
                or any(o.instrument_id == iid for o, _ in self._pending.values())):
            return
        for slot, (start, end) in enumerate(self._slots):
            if (self._close - start <= now < self._close - end and (iid, slot) not in self._used_slots
                    and quote.ts_init > self._used_through.get((iid, OrderSide.BUY), -1)):
                positions = self.cache.positions_open(strategy_id=self.id, instrument_id=iid)
                if positions:
                    self._used_slots.add((iid, slot))
                    self._slot_attempts[slot] += 1
                    self._send_limit(self.cache.instrument(iid), int(positions[0].quantity), quote, positions[0], at)
                return

    def on_order_filled(self, event):
        self._dirty.add(event.instrument_id)
        entry = event.order_side == OrderSide.SELL
        self._used_through[event.instrument_id, event.order_side] = event.ts_event
        if entry:
            instrument = self.cache.instrument(event.instrument_id)
            premium = instrument.notional_value(event.last_qty, event.last_px).as_decimal()
            self._unsettled[self._due] += max(0, premium - event.commission.as_decimal())
            order, _ = self._pending[event.client_order_id]
            remaining = int(order.leaves_qty)
            self._pending[event.client_order_id] = (
                order, self._collateral(instrument, remaining, order.price) if remaining else 0,
            )

    def report(self):
        return {**super().report(), "direction": "short_put",
                "reservedUsd": str(self._reserved_collateral()),
                "peakCollateralUsd": str(self._peak_collateral)}

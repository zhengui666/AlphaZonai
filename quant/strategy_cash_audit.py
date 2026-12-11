"""Opt-in audit of native fill cash, scoped to one simulated equity cash account."""
from collections import defaultdict
from decimal import Decimal

from nautilus_trader.accounting.accounts.cash import CashAccount
from nautilus_trader.common.actor import Actor
from nautilus_trader.model.enums import OrderSide
from nautilus_trader.model.events import OrderFilled
from nautilus_trader.model.instruments import Equity


class CashAudit(Actor):
    def __init__(self, checkpoints, start_ns, end_ns):
        super().__init__()
        if (not isinstance(checkpoints, list) or not 2 <= len(checkpoints) <= 256
                or any(not isinstance(x, str) or not x.isascii() or not x.isdecimal()
                       or len(x) > 20 for x in checkpoints)):
            raise ValueError("Cash audit requires 2–256 UTC nanosecond checkpoints")
        self.checkpoints = list(map(int, checkpoints))
        if (self.checkpoints != sorted(set(self.checkpoints))
                or self.checkpoints[0] < start_ns or self.checkpoints[-1] > end_ns):
            raise ValueError("Cash audit checkpoints must be unique, ordered and inside the replay window")
        self.samples = {}

    def on_start(self):
        for t in self.checkpoints:
            self.clock.set_time_alert_ns(str(t), t, self.sample, allow_past=False)

    def sample(self, event):
        accounts = self.cache.accounts()
        if len(accounts) != 1 or not isinstance(accounts[0], CashAccount):
            raise ValueError("Cash audit requires one simulated cash account")
        account = accounts[0]
        balances = account.balances()
        if len(balances) != 1:
            raise ValueError("Cash audit requires one cash currency")
        ccy = next(iter(balances))
        b = account.balance(ccy)
        self.samples[event.ts_event] = (account.id, ccy, b.total.as_decimal(),
                                        b.free.as_decimal(), b.locked.as_decimal())

    def reconcile(self, cache, settlement=None):
        if set(self.samples) != set(self.checkpoints):
            raise ValueError("Cash audit missing checkpoint")
        account, currency, opening, _, _ = self.samples[self.checkpoints[0]]
        deltas = defaultdict(Decimal)
        fees = Decimal(0)
        event_ids, trade_ids = set(), set()
        fill_count = 0
        settled_fills = []
        if settlement is not None:
            from strategy_settlement_audit import FILL_LIMIT, reconcile
        for order in cache.orders():
            executed = Decimal(0)
            for e in order.events:
                if not isinstance(e, OrderFilled):
                    continue
                instrument = cache.instrument(e.instrument_id)
                if (e.account_id != account or e.currency != currency or e.commission.currency != currency
                        or not isinstance(instrument, Equity) or instrument.quote_currency != currency):
                    raise ValueError("Cash audit encountered a fill outside its scope")
                trade = (e.instrument_id, e.trade_id)
                if e.id in event_ids or trade in trade_ids:
                    raise ValueError("Cash audit duplicate fill")
                event_ids.add(e.id)
                trade_ids.add(trade)
                t = e.ts_event
                if t in self.samples:
                    raise ValueError("Cash audit fill coincides with checkpoint")
                if not self.checkpoints[0] < t < self.checkpoints[-1]:
                    raise ValueError("Cash audit fill outside checkpoints")
                qty = e.last_qty.as_decimal()
                signed_value = qty * e.last_px.as_decimal() * (1 if e.order_side == OrderSide.SELL else -1)
                commission = e.commission.as_decimal()
                if settlement is not None:
                    if len(settled_fills) >= FILL_LIMIT or e.order_side not in (OrderSide.BUY, OrderSide.SELL):
                        raise ValueError("Settlement audit fill limit or unsupported side")
                    settled_fills.append((t, e.order_side == OrderSide.BUY,
                                          qty * e.last_px.as_decimal(), commission))
                deltas[t] += signed_value - commission
                fees += commission
                fill_count += 1
                executed += qty
            if executed != order.filled_qty.as_decimal():
                raise ValueError("Cash audit fill quantity does not reconcile")
        amounts = iter(sorted(deltas.items()))
        pending = next(amounts, None)
        value = opening
        for t in self.checkpoints:
            while pending and pending[0] < t:
                value += pending[1]
                pending = next(amounts, None)
            aid, ccy, total, free, locked = self.samples[t]
            if aid != account or ccy != currency or value != total or total != free + locked:
                raise ValueError("Cash audit snapshot does not reconcile")
        if settlement is not None:
            self.settlement_receipt = reconcile(settlement, opening, settled_fills)
        return {"version": 1, "status": "reconciled", "scope": "simulated_equity_cash",
                "currency": str(currency), "checkpoints": len(self.checkpoints), "fills": fill_count,
                "openingCash": str(opening), "closingCash": str(value), "chargedCommission": str(fees)}

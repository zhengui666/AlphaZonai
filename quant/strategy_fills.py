"""Read native order events once per audit, without changing the cache."""
from decimal import Decimal

from nautilus_trader.model.events import OrderFilled, OrderSubmitted


class AuditFailure(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def order_fills(orders):
    """Event IDs are global. Trade IDs are local to an account and instrument."""
    events, trades = set(), set()
    for order in orders:
        executed, fills, submissions = Decimal(0), [], []
        for event in order.events:
            if isinstance(event, OrderSubmitted):
                submissions.append(event.ts_event)
            if not isinstance(event, OrderFilled):
                continue
            if (event.account_id is None or
                    (event.client_order_id, event.instrument_id, event.account_id, event.order_side) !=
                    (order.client_order_id, order.instrument_id, order.account_id, order.side)):
                raise ValueError("foreign fill")
            trade = event.account_id, event.instrument_id, event.trade_id
            if event.id in events or trade in trades:
                raise ValueError("duplicate fill identity")
            events.add(event.id)
            trades.add(trade)
            qty = event.last_qty.as_decimal()
            if qty <= 0:
                raise ValueError("invalid fill quantity")
            executed += qty
            fills.append(event)
        if executed != order.filled_qty.as_decimal():
            raise ValueError("fill quantity does not reconcile")
        yield order, submissions, fills

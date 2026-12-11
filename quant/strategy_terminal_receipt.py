"""Bounded same-run native order/fill and terminal position evidence."""
import json
from decimal import Decimal

from nautilus_trader.model.events import OrderFilled, OrderSubmitted

ORDER_LIMIT, FILL_LIMIT, EVENT_LIMIT, POSITION_LIMIT = 256, 512, 4096, 256
BYTE_LIMIT = 512 * 1024


def require(ok, reason):
    if not ok:
        raise ValueError("Invalid terminal receipt: " + reason)


def identifier(value, *, optional=False):
    if optional and value is None:
        return None
    require(value is not None, "missing identity")
    text = str(value)
    require(0 < len(text) <= 128 and text.isascii() and text.isprintable(), "unsupported identity")
    return text


def number(value, *, nonnegative=False, positive=False):
    require(value.is_finite() and (not nonnegative or value >= 0) and (not positive or value > 0),
            "invalid numeric value")
    text = format(value, "f")
    require(len(text) <= 64, "numeric precision limit")
    return text


def ns(value):
    require(type(value) is int and 0 <= value < 2**64, "invalid native timestamp")
    return str(value)


def capture(cache, iterations):
    require(type(iterations) is int and iterations > 0, "replay processed no input")
    orders, positions = cache.orders(), cache.positions_open()
    require(len(orders) <= ORDER_LIMIT and len(positions) <= POSITION_LIMIT, "order/position limit")
    rows, inventory, seen_orders, seen_events, seen_trades, seen_positions = [], [], set(), set(), set(), set()
    fills = events = 0
    for order in sorted(orders, key=lambda o: str(o.client_order_id)):
        oid = identifier(order.client_order_id)
        require(oid not in seen_orders, "duplicate order identity")
        seen_orders.add(oid)
        iid, account = identifier(order.instrument_id), identifier(order.account_id, optional=True)
        events += order.event_count
        require(events <= EVENT_LIMIT, "event limit")
        executed, native_fills, submitted = Decimal(0), [], None
        for event in order.events:
            if isinstance(event, OrderSubmitted):
                require(submitted is None, "duplicate order submission")
                submitted = ns(event.ts_event)
            if not isinstance(event, OrderFilled):
                continue
            require((event.client_order_id, event.instrument_id, event.account_id, event.order_side) ==
                    (order.client_order_id, order.instrument_id, order.account_id, order.side), "foreign fill")
            eid, tid = identifier(event.id), identifier(event.trade_id)
            trade = account, iid, tid
            require(account is not None and eid not in seen_events and trade not in seen_trades, "duplicate fill identity")
            seen_events.add(eid)
            seen_trades.add(trade)
            fills += 1
            require(fills <= FILL_LIMIT, "fill limit")
            q = event.last_qty.as_decimal()
            native_fills.append({"eventId": eid, "tradeId": tid, "atNs": ns(event.ts_event),
                                 "quantity": number(q, positive=True),
                                 "price": number(event.last_px.as_decimal(), positive=True),
                                 "commission": number(event.commission.as_decimal()),
                                 "commissionCurrency": identifier(event.commission.currency)})
            executed += q
        qty, limit = order.filled_qty.as_decimal(), order.quantity.as_decimal()
        require(executed == qty and qty <= limit, "fills do not reconcile to order quantity")
        rows.append({"orderId": oid, "instrumentId": iid, "accountId": account, "side": order.side.name,
                     "status": order.status.name, "terminal": bool(order.is_closed),
                     "createdNs": ns(order.ts_init), "submittedNs": submitted, "lastNs": ns(order.ts_last),
                     "quantity": number(limit, positive=True), "filledQuantity": number(qty, nonnegative=True),
                     "fills": native_fills})
    for position in sorted(positions, key=lambda p: str(p.id)):
        pid = identifier(position.id)
        require(pid not in seen_positions, "duplicate open position identity")
        seen_positions.add(pid)
        inventory.append({"positionId": pid, "instrumentId": identifier(position.instrument_id),
                          "accountId": identifier(position.account_id), "side": position.side.name,
                          "quantity": number(position.quantity.as_decimal(), positive=True)})
    receipt = {"version": 1, "orders": rows, "openPositions": inventory,
               "flat": not inventory, "allOrdersTerminal": all(x["terminal"] for x in rows)}
    require(len(json.dumps(receipt, separators=(",", ":")).encode()) <= BYTE_LIMIT, "byte limit")
    return receipt

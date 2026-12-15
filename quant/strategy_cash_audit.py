"""Opt-in audit of native fill cash, scoped to one simulated equity cash account."""
from bisect import bisect_right
from decimal import Decimal
from math import sqrt
from statistics import fmean, stdev

from nautilus_trader.accounting.accounts.cash import CashAccount
from nautilus_trader.common.actor import Actor
from nautilus_trader.model.enums import OrderSide, OrderType, TimeInForce
from nautilus_trader.model.events import OrderFilled, OrderSubmitted
from strategy_fills import order_fills, AuditFailure
from nautilus_trader.model.instruments import Equity


def ioc_ticket(order, submissions, tick):
    quote = None
    if tick is not None:
        quote = {"eventNs": str(tick.ts_event), "receiptNs": str(tick.ts_init),
                 "bid": str(tick.bid_price.as_decimal()), "ask": str(tick.ask_price.as_decimal()),
                 "bidSize": str(tick.bid_size.as_decimal()), "askSize": str(tick.ask_size.as_decimal())}
    return {"instrument": str(order.instrument_id), "orderId": str(order.client_order_id),
            "createdNs": str(order.ts_init), "submittedNs": str(submissions[0]) if len(submissions) == 1 else None,
            "status": order.status.name, "terminal": bool(order.is_closed),
            "quantity": str(order.quantity.as_decimal()), "filled": str(order.filled_qty.as_decimal()),
            "limit": str(order.price.as_decimal()), "quote": quote}


class CashAudit(Actor):
    def __init__(self, checkpoints, start_ns, end_ns, daily_closes=False, quote_age_seconds=None,
                 buy_iocs=False, sell_iocs=False):
        super().__init__()
        # Only the profile can designate the checkpoints after opening as daily closes.
        self.report_daily = daily_closes is True
        limit = 1 + 4096 if self.report_daily else 256
        if (not isinstance(checkpoints, list) or not 2 <= len(checkpoints) <= limit
                or any(not isinstance(x, str) or not x.isascii() or not x.isdecimal()
                       or len(x) > 20 for x in checkpoints)):
            raise ValueError(f"Cash audit requires 2–{limit} UTC nanosecond checkpoints")
        self.checkpoints = list(map(int, checkpoints))
        if (self.checkpoints != sorted(set(self.checkpoints))
                or self.checkpoints[0] < start_ns or self.checkpoints[-1] > end_ns):
            raise ValueError("Cash audit checkpoints must be unique, ordered and inside the replay window")
        if self.report_daily and len({t // 86_400_000_000_000 for t in self.checkpoints[1:]}) != len(checkpoints) - 1:
            raise ValueError("Expected one cash close per UTC day")
        self.samples = {}
        self.first_open = None
        if quote_age_seconds is not None and (type(quote_age_seconds) is not int or quote_age_seconds <= 0):
            raise ValueError("Expected a positive whole-second quote age")
        self.quote_age = quote_age_seconds
        self.submitted = {}
        self.ticket_keys = {}
        if buy_iocs:
            self.ticket_keys[OrderSide.BUY] = "buyIocs"
        if sell_iocs:
            self.ticket_keys[OrderSide.SELL] = "sellIocs"
        self.ticket_quotes = {}
        self.fresh_fills = set()

    def on_start(self):
        if self.quote_age:
            self.msgbus.subscribe(topic="events.order.*", handler=self.capture_quote)
        for t in self.checkpoints:
            self.clock.set_time_alert_ns(str(t), t, self.sample, allow_past=False)

    def on_stop(self):
        if self.quote_age:
            self.msgbus.unsubscribe(topic="events.order.*", handler=self.capture_quote)

    def capture_quote(self, event):
        if not isinstance(event, (OrderSubmitted, OrderFilled)):
            return
        quote = self.cache.quote_tick(event.instrument_id)
        now = event.ts_event
        # Retain the book actually seen, including stale observations and tickets with no fills.
        if self.ticket_keys and isinstance(event, OrderSubmitted):
            self.ticket_quotes[event.client_order_id] = quote
        if (quote is not None and now - self.quote_age * 1_000_000_000 <= quote.ts_event <= quote.ts_init <= now
                and 0 < quote.bid_price <= quote.ask_price and quote.bid_size > 0 and quote.ask_size > 0):
            if isinstance(event, OrderSubmitted):
                self.submitted[event.client_order_id] = (now, quote)
            else:
                self.fresh_fills.add(event.id)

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
        if self.report_daily and (positions := self.cache.positions_open()):
            position = positions[0]
            self.first_open = {"atNs": str(event.ts_event), "instrument": str(position.instrument_id),
                               "side": position.side.name, "quantity": str(position.quantity.as_decimal())}
            self.report_daily = False
        self.samples[event.ts_event] = (account.id, ccy, b.total.as_decimal(),
                                        b.free.as_decimal(), b.locked.as_decimal())

    def reconcile(self, cache, settlement=None):
        if set(self.samples) != set(self.checkpoints):
            raise ValueError("Cash audit missing checkpoint")
        account, currency, opening, _, _ = self.samples[self.checkpoints[0]]
        purchases = dict.fromkeys(self.checkpoints, Decimal(0))
        sales = purchases.copy()
        counts = dict.fromkeys(self.checkpoints, 0)
        first, last = {}, {}
        fees = Decimal(0)
        fill_count = 0
        settled_fills = []
        if settlement is not None:
            from strategy_settlement_audit import FILL_LIMIT, reconcile
        matched = fresh = expired = 0
        attribution = {}
        sides = {side: {"spreadCost": Decimal(0), "fillVsQuoteCost": Decimal(0)} for side in ("buy", "sell")}
        tickets = {side: [] for side in self.ticket_keys}
        for order, submissions, fills in order_fills(cache.orders()):
            if (order.side in tickets and order.order_type == OrderType.LIMIT
                    and order.time_in_force == TimeInForce.IOC):
                tickets[order.side].append(ioc_ticket(order, submissions, self.ticket_quotes.get(order.client_order_id)))
            mark = self.submitted.get(order.client_order_id) if self.quote_age else None
            for e in fills:
                instrument = cache.instrument(e.instrument_id)
                if (e.account_id != account or e.currency != currency or e.commission.currency != currency
                        or not isinstance(instrument, Equity) or instrument.quote_currency != currency):
                    raise ValueError("Cash audit encountered a fill outside its scope")
                t = e.ts_event
                if t in self.samples:
                    raise AuditFailure("STRATEGY_CASH_CHECKPOINT", "Cash audit fill coincides with checkpoint")
                if not self.checkpoints[0] < t < self.checkpoints[-1]:
                    raise ValueError("Cash audit fill outside checkpoints")
                # CashAccount rounds each fill's notional to the quote currency.
                notional = instrument.notional_value(e.last_qty, e.last_px).as_decimal()
                commission = e.commission.as_decimal()
                close = self.checkpoints[bisect_right(self.checkpoints, t)]
                fresh += e.id in self.fresh_fills
                if mark and submissions == [mark[0]] and mark[0] <= t:
                    # The original quote may have expired even if the cache has a new one.
                    expired += t - mark[1].ts_event > self.quote_age * 1_000_000_000
                    # Reprice the same filled shares at the submission quote, including partial exits.
                    bid, ask = mark[1].bid_price.as_decimal(), mark[1].ask_price.as_decimal()
                    buy = e.order_side == OrderSide.BUY
                    signed = e.last_qty.as_decimal() * (1 if buy else -1)
                    spread = abs(signed) * (ask - bid) / 2
                    execution = signed * (e.last_px.as_decimal() - (ask if buy else bid))
                    side = sides["buy" if buy else "sell"]
                    side["spreadCost"] += spread
                    side["fillVsQuoteCost"] += execution
                    if close not in attribution:
                        attribution[close] = dict.fromkeys(
                            ("midpoint", "spreadCost", "fillVsQuoteCost", "roundingCost", "commission"), Decimal(0))
                    day = attribution[close]
                    day["midpoint"] -= signed * (bid + ask) / 2
                    day["spreadCost"] += spread
                    day["fillVsQuoteCost"] += execution
                    day["roundingCost"] += (notional if buy else -notional) - signed * e.last_px.as_decimal()
                    day["commission"] += commission
                    matched += 1
                if settlement is not None:
                    if len(settled_fills) >= FILL_LIMIT or e.order_side not in (OrderSide.BUY, OrderSide.SELL):
                        raise ValueError("Settlement audit fill limit or unsupported side")
                    settled_fills.append((t, e.order_side == OrderSide.BUY, notional, commission))
                if self.report_daily:
                    # Fill events are grouped by order, not sorted across orders.
                    first[close] = min(t, first.get(close, t))
                    last[close] = max(t, last.get(close, t))
                if e.order_side == OrderSide.SELL:
                    sales[close] += notional - commission
                else:
                    purchases[close] += notional + commission
                counts[close] += 1
                fees += commission
                fill_count += 1
        value = opening
        daily = []
        for t in self.checkpoints:
            previous = value
            value += sales[t] - purchases[t]
            aid, ccy, total, free, locked = self.samples[t]
            if aid != account or ccy != currency or value != total or total != free + locked:
                raise ValueError("Cash audit snapshot does not reconcile")
            if self.report_daily and t != self.checkpoints[0] and previous > 0:
                daily.append({"atNs": str(t), "closingCash": str(value),
                              "fills": counts[t], "buyDebit": str(purchases[t]), "saleCredit": str(sales[t]),
                              "netReturn": float((value - previous) / previous)})
                if counts[t]:
                    daily[-1]["fillTimeNs"] = [str(first[t]), str(last[t])]
                    if matched == fill_count:
                        daily[-1]["execution"] = {k: format(v, "f") for k, v in attribution[t].items()}
        if settlement is not None:
            self.settlement_receipt = reconcile(settlement, opening, settled_fills)
        report = {"version": 1, "status": "reconciled", "scope": "simulated_equity_cash",
                  "currency": str(currency), "checkpoints": len(self.checkpoints), "fills": fill_count,
                  "openingCash": str(opening), "closingCash": str(value), "chargedCommission": str(fees)}
        if self.first_open:
            report["firstOpenPosition"] = self.first_open
        elif len(daily) == len(self.checkpoints) - 1:
            returns = [row["netReturn"] for row in daily]
            mean = fmean(returns)
            deviation = stdev(returns) if len(returns) > 1 else None
            report["daily"] = {"samples": daily, "mean": mean, "sampleStdDev": deviation,
                               "periodsPerYear": 252, "riskFreeRate": 0,
                               "annualizedSharpe": mean * sqrt(252) / deviation if deviation else None}
        if self.quote_age:
            attr = report["execution"] = {"maxQuoteAgeSeconds": self.quote_age, "matchedFills": matched,
                                          "freshAtFill": fresh, "expiredSubmissionQuotes": expired}
            for side, key in self.ticket_keys.items():
                attr[key] = sorted(tickets[side], key=lambda r: (int(r["createdNs"]), r["orderId"]))
            if matched == fill_count and matched and "daily" in report:
                net = value - opening
                gross = net + fees
                attr["bySide"] = {name: {k: format(v, "f") for k, v in costs.items()}
                                  for name, costs in sides.items()}
                spread = sum(side["spreadCost"] for side in sides.values())
                execution = sum(side["fillVsQuoteCost"] for side in sides.values())
                midpoint = sum(day["midpoint"] for day in attribution.values())
                rounding = sum(day["roundingCost"] for day in attribution.values())
                attr["pnl"] = {k: format(v, "f") for k, v in {
                    "midpoint": midpoint, "spreadCost": spread, "fillVsQuoteCost": execution,
                    "roundingCost": rounding,
                    "beforeFees": gross, "net": net}.items()}
        return report

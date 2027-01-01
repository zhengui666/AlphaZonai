"""Native close-to-close returns for a day-flat account."""
from collections import defaultdict
from datetime import date
from decimal import Decimal
from math import isfinite

from nautilus_trader.analysis import MaxDrawdown, ReturnsAverage, ReturnsVolatility, SharpeRatio
from nautilus_trader.indicators import RateOfChange, RateOfChangeMode
from nautilus_trader.model import (BinaryOption, CashAccount, Equity, MarginAccount, OptionContract,
                                  OptionKind, OrderFilled, OrderSide, PositionSide)

from .actor import Actor, callback
from .fees import USD, notional


def stability(daily, opening):
    """Contiguous chronological subperiods of one frozen, day-flat cash path."""
    if len(daily) < 3:
        return None
    changes, prior = [], opening
    for row in daily:
        closing = Decimal(row["balance"])
        changes.append(closing - prior)
        prior = closing
    blocks = []
    for i in range(3):
        a, b = i * len(daily) // 3, (i + 1) * len(daily) // 3
        blocks.append(dict(first=daily[a]["date"], last=daily[b-1]["date"],
                           activeDays=sum(r["fills"] > 0 for r in daily[a:b]),
                           netPnl=str(sum(changes[a:b]))))
    net = sum(changes)
    residual = net - max(changes)
    return dict(blocks=blocks, positiveNet=net > 0, positiveExBestDay=residual > 0, worstBlockNet=str(min(Decimal(b["netPnl"]) for b in blocks)),
                netExBestDay=str(residual),
                positiveBlocks=sum(Decimal(b["netPnl"]) > 0 for b in blocks))


def _statistics(returns):
    def value(statistic):
        result = statistic.calculate_from_returns(returns)
        return result if isfinite(result) else None

    # One observation per supplied session. Period 1 keeps volatility in daily units.
    deviation = value(ReturnsVolatility(period=1)) if len(returns) > 1 else None
    return dict(mean=value(ReturnsAverage()) if returns else None, stdDev=deviation,
                annualizedSharpe=value(SharpeRatio(period=252)) if deviation else None)


def _monthly(daily, opening):
    months = {}
    previous = opening
    for row in daily:
        month = row["date"][:7]
        closing = Decimal(row["balance"])
        group = months.setdefault(month, dict(month=month, sessions=0, zeroTradeDays=0, opening=previous, closing=closing))
        group["sessions"] += 1
        group["zeroTradeDays"] += row["fills"] == 0
        group["closing"] = previous = closing
    return [dict(month=m["month"], sessions=m["sessions"], zeroTradeDays=m["zeroTradeDays"],
                 netPnl=str(m["closing"] - m["opening"]), returnPct=float(m["closing"] / m["opening"] - 1))
            for m in months.values()]


def opening_account(cache, venue):
    account = cache.account_for_venue(venue)
    if not isinstance(account, (CashAccount, MarginAccount)):
        raise ValueError("Expected one historical account")
    balances = account.balances()
    if len(balances) != 1:
        raise ValueError("Expected one account currency")
    currency, = balances
    if currency != USD and (currency.code.lower() != "pusd" or not isinstance(account, CashAccount)):
        raise ValueError("Expected a USD account or a pUSD cash account")
    opening = balances[currency].total.as_decimal()
    if opening <= 0 or cache.positions_open_count():
        raise ValueError("Expected positive starting cash and no inventory")
    return account.id, currency, opening, isinstance(account, MarginAccount)


def fill_instrument(cache, event, account_id, currency):
    instrument = cache.instrument(event.instrument_id)
    instruments = (Equity, OptionContract) if currency == USD else (BinaryOption,)
    if (event.account_id != account_id or not isinstance(instrument, instruments)
            or event.currency != currency or event.commission.currency != currency):
        raise ValueError("Unexpected fill instrument, currency or account")
    return instrument


class TradingSessions(Actor):
    """Observe session messages, native fills and cash without changing order flow."""

    def __init__(self, assessments=None, *, venue, portfolio, short_put=False, vertical_credit=False):
        super().__init__()
        self._venue = venue
        self._portfolio = portfolio
        self._assessments = assessments
        self._short_put = short_put
        self._vertical_credit = vertical_credit

    def on_start(self):
        self._rows = []
        self._hedges = defaultdict(lambda: defaultdict(int))
        self._errors = defaultdict(set)
        self._outside = 0
        self._peak = Decimal(0)
        self._account_id, self._currency, self._opening, self._margin = opening_account(self.cache, self._venue)
        self._ledger = self._opening
        if self._currency != USD:
            self._assessments = None
        self.subscribe_topic("alphazonai.session", self._session)
        self.subscribe_topic("alphazonai.order", self._order)

    def on_stop(self):
        self.unsubscribe_topic("alphazonai.session", self._session)
        self.unsubscribe_topic("alphazonai.order", self._order)
        if not self._rows:
            self._invalid("no_sessions")
        elif self._rows[-1]["balance"] is None:
            self._invalid("missing_close")

    def _invalid(self, reason):
        self._errors[self._rows[-1]["date"] if self._rows else None].add(reason)

    def _session(self, message):
        day = date.fromisoformat(message["date"]).isoformat()
        start, end = int(message["open_ns"]), int(message["close_ns"])
        if (not self.clock.timestamp_ns() <= start < end or
                self._rows and (day <= self._rows[-1]["date"] or self._rows[-1]["balance"] is None)):
            raise ValueError("Expected one ordered pre-open message per session")
        if self._assessments:
            self._assessments.begin(day)
        self._open_ns, self._close_ns = start, end
        row = {"date": day, "balance": None, "return": None, "fills": 0}
        self._rows.append(row)
        self.clock.set_time_alert_ns(f"cash-{day}", end, self._close, allow_past=False)

    def _order(self, event):
        if not isinstance(event, OrderFilled):
            return
        if (not self._rows or not self._open_ns <= event.ts_event <= event.ts_init < self._close_ns
                or self._rows[-1]["balance"] is not None):
            self._outside += 1
            self._invalid("outside_session")
        else:
            self._rows[-1]["fills"] += 1

        instrument = fill_instrument(self.cache, event, self._account_id, self._currency)
        amount = notional(instrument, event.last_qty, event.last_px)
        self._ledger += (amount if event.order_side == OrderSide.SELL else -amount) - event.commission.as_decimal()
        if self._assessments:
            self._ledger -= self._assessments.fill(event, instrument)
        if not self._margin and self._ledger < 0:
            self._invalid("negative_cash")
        positions = self.cache.positions_open_count()
        if self._vertical_credit:
            chain = (instrument.underlying, instrument.expiration_ns, instrument.option_kind, instrument.multiplier)
            legs = self._hedges[chain]
            strike = instrument.strike_price.as_decimal()
            legs[strike] += int(event.last_qty) * (1 if event.order_side == OrderSide.BUY else -1)
            # Lower puts and higher calls must already cover each short fill.
            cover = 0
            for k in sorted(legs, reverse=instrument.option_kind == OptionKind.CALL):
                cover += legs[k]
                if cover < 0:
                    self._invalid("uncovered_short_leg")
        elif not self._short_put and self.cache.positions_open_count(side=PositionSide.SHORT):
            self._invalid("short_position")
        if positions and self._peak is not None:
            # Exposure at fills only. A missing market price cannot establish zero exposure.
            marks = self._portfolio.net_exposures(account_id=self._account_id)
            self._peak = max(self._peak, abs(marks[self._currency].as_decimal())) if marks and self._currency in marks else None

    @callback
    def _close(self, event):
        balance = self.cache.account(self._account_id).balance(self._currency)
        cash = balance.total.as_decimal()
        locked = balance.locked.as_decimal()
        if cash != balance.free.as_decimal() + locked:
            self._invalid("cash_mismatch")
        if self._assessments:
            cash -= self._assessments.total
        if cash != self._ledger:
            self._invalid("cash_mismatch")
        if locked:
            self._invalid("locked_cash_at_close")
        if self.cache.orders_open_count():
            self._invalid("open_orders_at_close")
        if self.cache.orders_inflight_count():
            self._invalid("inflight_orders_at_close")
        if self.cache.positions_open_count():
            self._invalid("open_at_close")
        if cash <= 0:
            self._invalid("nonpositive_balance")
        self._rows[-1].update(balance=str(cash), close_ns=event.ts_event)

    def report(self, observations=None):
        """Use actual closing timestamps, including idle sessions and early closes."""
        samples, groups, daily = {}, defaultdict(dict), []
        roc = RateOfChange(1, mode=RateOfChangeMode.Fraction)
        roc.update_raw(float(self._opening))
        for saved in self._rows:
            row = saved.copy()
            if observations is not None:
                row.update(observations[row["date"]])
            stamp = row.pop("close_ns", None)
            if stamp is None or row["date"] in self._errors:
                roc.reset()
            else:
                roc.update_raw(float(row["balance"]))
                if roc.initialized:
                    row["return"] = samples[stamp] = roc.value
                    if "regime" in row:
                        groups[row["regime"]][stamp] = roc.value
            daily.append(row)
        errors = [dict(date=day, reasons=sorted(reasons)) for day, reasons in self._errors.items()]
        summary = _statistics({} if errors else samples)
        if daily and not errors:
            peak = self._opening
            for row in daily:
                closing = Decimal(row["balance"])
                peak = max(peak, closing)
                row.update(cumulativeReturn=float(closing / self._opening - 1),
                           drawdown=float(closing / peak - 1))
            summary.update(netPnl=str(closing - self._opening), totalReturn=daily[-1]["cumulativeReturn"],
                           maxDrawdown=MaxDrawdown().calculate_from_returns(samples) if samples else None)
            if len(daily) >= 3:
                summary["stability"] = stability(daily, self._opening)
            summary["monthly"] = _monthly(daily, self._opening)
        if groups and not errors:
            summary["regimes"] = {k: dict(sessions=len(v), **_statistics(v)) for k, v in groups.items()}
        return dict(currency=self._currency.code, sessions=len(daily), openingBalance=str(self._opening),
                    latestBalance=daily[-1]["balance"] if daily else None,
                    fills=sum(r["fills"] for r in daily) + self._outside, outsideFills=self._outside,
                    zeroTradeDays=sum(r["fills"] == 0 for r in daily),
                    invalidZeroTradeDays=sum(r["fills"] == 0 and r["date"] in self._errors for r in daily),
                    invalidSessions=errors,
                    maxFillExposure=str(self._peak) if self._peak is not None else None,
                    daily=daily, **summary)

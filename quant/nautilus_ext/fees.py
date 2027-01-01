"""Equity, option and prediction market fees for historical replay."""
from dataclasses import dataclass
from functools import lru_cache
from datetime import datetime, timezone, timedelta
from decimal import Decimal, InvalidOperation, ROUND_CEILING, ROUND_HALF_UP
from zoneinfo import ZoneInfo

from nautilus_trader.execution import FeeModel
from nautilus_trader.model import BinaryOption, Currency, Equity, Money, OptionContract, OrderSide

from .actor import callback


USD = Currency.from_str("USD")


def notional(instrument, quantity, price):
    """Keep the native fill's sub-cent value until the fee component rounds it."""
    return quantity.as_decimal() * price.as_decimal() * instrument.multiplier.as_decimal()


def affordable_contracts(limit, budget, required):
    """Largest whole quantity for a nondecreasing fee-inclusive cash bound."""
    if not limit or required(limit) <= budget:
        return limit
    low, high = 0, limit - 1
    while low < high:
        mid = (low + high + 1) // 2
        if required(mid) <= budget:
            low = mid
        else:
            high = mid - 1
    return low


class PurchaseFeeRule:
    def affordable(self, budget, price, notional_for=None):
        low, high = 0, max(0, int(budget // price))
        while low < high:
            mid = (low + high + 1) // 2
            notional = notional_for(mid) if notional_for else price * mid
            if notional + self.charge(mid, notional) <= budget:
                low = mid
            else:
                high = mid - 1
        return low


@dataclass(frozen=True, slots=True)
class PerShareRule(PurchaseFeeRule):
    rate: Decimal
    minimum: Decimal
    cap_fraction: Decimal

    @classmethod
    def from_fields(cls, fields):
        rule = cls(*(Decimal(fields[k]) for k in ("rate", "minimum", "cap_fraction")))
        if (not all(x.is_finite() for x in (rule.rate, rule.minimum, rule.cap_fraction))
                or min(rule.rate, rule.minimum) < 0 or not 0 < rule.cap_fraction <= 1):
            raise ValueError("Invalid per-share fee schedule")
        return rule

    def charge(self, shares, notional):
        if shares == 0:
            return Decimal(0)
        value = min(self.cap_fraction * notional, max(self.minimum, self.rate * shares))
        return value.quantize(Decimal("0.01"), ROUND_HALF_UP)

    def report(self):
        return {"kind": "per_share_base", "rate": str(self.rate), "minimum": str(self.minimum),
                "capFraction": str(self.cap_fraction)}


class WeatherTakerRule(PurchaseFeeRule):
    """Polymarket weather CLOB v2, exponent 1, 1% fee schedule."""

    def charge(self, shares, notional):
        if not shares:
            return Decimal(0)
        fee = Decimal("0.01") * notional * (1 - notional / shares)
        return fee.quantize(Decimal("0.00001"), ROUND_HALF_UP)

    def report(self):
        return {"kind": "polymarket_weather_taker", "rate": "0.01", "exponent": 1}


class WeatherTakerFeeModel(FeeModel):
    def __init__(self):
        self.rule = WeatherTakerRule()

    @callback
    def get_commission(self, order, fill_qty, fill_px, instrument):
        if not isinstance(instrument, BinaryOption) or instrument.quote_currency.code != "pUSD":
            raise ValueError("Weather taker fees require a pUSD binary option")
        qty = fill_qty.as_decimal()
        return Money(self.rule.charge(qty, qty * fill_px.as_decimal()), instrument.quote_currency)


class PerShareBaseFeeModel(FeeModel):
    def __init__(self, *, rate, minimum, cap_fraction):
        self.rule = PerShareRule.from_fields(dict(rate=rate, minimum=minimum, cap_fraction=cap_fraction))
        self._partial = {}

    @callback
    def get_commission(self, order, fill_qty, fill_px, instrument):
        if not isinstance(instrument, Equity) or instrument.quote_currency != USD:
            raise ValueError("The per-share fee model requires a USD equity")
        key = order.client_order_id
        shares, gross, charged = self._partial.get(key, (0, Decimal(0), Decimal(0)))
        shares += int(fill_qty)
        gross += notional(instrument, fill_qty, fill_px)
        total = self.rule.charge(shares, gross)
        if shares < int(order.quantity):
            self._partial[key] = shares, gross, total
        else:
            self._partial.pop(key, None)
        return Money(total-charged, USD)


_CENT = Decimal("0.01")


class DailyEquityAssessment:
    """Dated wallet/day ceiling by component; distinct from venue base commissions."""

    def __init__(self, rates):
        from datetime import date

        if not isinstance(rates, dict) or not rates:
            raise ValueError("Expected dated regulatory fee schedules")
        self.rates = {}
        for day, row in rates.items():
            keys = ("sale_notional_rate", "share_rate")
            if (not isinstance(day, str) or date.fromisoformat(day).isoformat() != day
                    or not isinstance(row, dict) or set(row) != set(keys)
                    or any(not isinstance(row[k], str) for k in keys)):
                raise ValueError("Expected an ISO date and both regulatory fee rates as decimal strings")
            try:
                values = tuple(Decimal(row[k]) for k in keys)
            except InvalidOperation as exc:
                raise ValueError("Invalid regulatory fee rate") from exc
            if any(not x.is_finite() or not 0 <= x < 1 for x in values):
                raise ValueError("Regulatory fee rates must be in [0, 1)")
            self.rates[day] = values
        self.day = None
        self.total = Decimal(0)
        self._fill_deltas = {}

    @staticmethod
    def cents(value):
        return value.quantize(_CENT, ROUND_CEILING)

    def begin(self, day):
        if self.day == day:
            return
        if self.day is not None and day < self.day:
            raise ValueError("Regulatory fee dates must advance")
        self.active = self.rates[day]
        self.day = day
        self.sale = self.shares = Decimal(0)
        self._fill_deltas.clear()

    def purchase_bound(self, shares):
        # Independently reserve each IOC's worst-case incremental amount.
        return self.cents(self.active[1] * shares)

    def fill(self, event, instrument):
        # The strategy and both account observers consume the same fill event.
        if event.event_id in self._fill_deltas:
            return self._fill_deltas[event.event_id]
        sale, shares = self.sale, self.shares
        if event.order_side == OrderSide.SELL:
            self.sale += notional(instrument, event.last_qty, event.last_px) * self.active[0]
        self.shares += event.last_qty.as_decimal() * self.active[1]
        delta = self.cents(self.sale) - self.cents(sale) + self.cents(self.shares) - self.cents(shares)
        self.total += delta
        self._fill_deltas[event.event_id] = delta
        return delta


class AlpacaRetailNmsRule(PurchaseFeeRule):
    sec = Decimal("0.0000206")
    cat = Decimal("0.000003")

    def charge(self, shares, notional):
        # An IOC can increase the account's rounded daily CAT total by at most this.
        return DailyEquityAssessment.cents(self.cat * shares)

    def report(self):
        return dict(kind="alpaca_retail_nms", scheduleDate="2026-12-11",
                    commission="0", secSellNotionalRate=str(self.sec), tafPerShare="0",
                    catPerShare=str(self.cat), aggregation="account_day_ceiling_per_component")


class AlpacaRetailNmsFeeModel(FeeModel):
    _ny = ZoneInfo("America/New_York")

    def __init__(self):
        self.rule = AlpacaRetailNmsRule()
        self._day = None

    @callback
    def get_commission(self, order, fill_qty, fill_px, instrument):
        if not isinstance(instrument, Equity) or instrument.quote_currency != USD:
            raise ValueError("Alpaca retail NMS fees require a USD equity")
        # Native replay uses same-session IOC orders; the fee hook receives no fill timestamp.
        day = datetime.fromtimestamp(order.ts_last // 10**9, timezone.utc).astimezone(self._ny).date()
        if day != self._day:
            self._day = day
            self._sec = self._cat = Decimal(0)
        round_cents = DailyEquityAssessment.cents
        prior = round_cents(self._sec) + round_cents(self._cat)
        shares = fill_qty.as_decimal()
        if order.side == OrderSide.SELL:
            self._sec += shares * fill_px.as_decimal() * self.rule.sec
        self._cat += shares * self.rule.cat
        return Money(round_cents(self._sec) + round_cents(self._cat) - prior, USD)


@lru_cache(maxsize=4096)
def _option_charge(quantity, multiplier, orf, occ, cat):
    cents = DailyEquityAssessment.cents
    return cents(quantity * orf) + cents(quantity * occ) + cents(quantity * (cat * multiplier))


class AlpacaRetailOptionsRule:
    sec = Decimal("0.0000206")
    cat = Decimal("0.000003")
    orf = Decimal("0.015")
    occ = Decimal("0.025")

    def charge(self, quantity, notional, multiplier):
        return _option_charge(quantity, multiplier, self.orf, self.occ, self.cat)

    def report(self):
        return dict(kind="alpaca_retail_options", scheduleDate="2026-12-11",
                    secSellNotionalRate=str(self.sec), catPerEquivalentShare=str(self.cat),
                    orfPerContract=str(self.orf), occPerContract=str(self.occ),
                    aggregation="account_day_ceiling_per_component")


class AlpacaRetailOptionsFeeModel(FeeModel):
    _ny = ZoneInfo("America/New_York")

    def __init__(self):
        self.rule = AlpacaRetailOptionsRule()
        self._start = self._end = 0

    @callback
    def get_commission(self, order, fill_qty, fill_px, instrument):
        if not isinstance(instrument, OptionContract) or instrument.quote_currency != USD:
            raise ValueError("Alpaca retail option fees require a USD option")
        ts = order.ts_last
        if not self._start <= ts < self._end:
            # NY midnight to NY midnight may span 23 or 25 hours.
            local = datetime.fromtimestamp(ts // 10**9, self._ny)
            midnight = local.replace(hour=0, minute=0, second=0, fold=0)
            self._start = int(midnight.timestamp()) * 10**9
            self._end = int((midnight + timedelta(days=1)).timestamp()) * 10**9
            self._sec = self._cat = self._orf = self._occ = self._billed = Decimal(0)
        cents = DailyEquityAssessment.cents
        prior = self._billed
        quantity = fill_qty.as_decimal()
        if order.side == OrderSide.SELL:
            self._sec += notional(instrument, fill_qty, fill_px) * self.rule.sec
        self._cat += quantity * instrument.multiplier.as_decimal() * self.rule.cat
        self._orf += quantity * self.rule.orf
        self._occ += quantity * self.rule.occ
        total = self._billed = cents(self._sec) + cents(self._cat) + cents(self._orf) + cents(self._occ)
        return Money(total - prior, USD)

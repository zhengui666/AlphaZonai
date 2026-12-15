"""Explicit USD-equity per-share base commissions for historical replay."""
from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP

from nautilus_trader.backtest.config import FeeModelConfig
from nautilus_trader.backtest.models.fee import FeeModel
from nautilus_trader.model.currencies import USD
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import Money


@dataclass(frozen=True, slots=True)
class PerShareRule:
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

    def report(self):
        return {"kind": "per_share_base", "rate": str(self.rate), "minimum": str(self.minimum),
                "capFraction": str(self.cap_fraction)}


class PerShareBaseFeeConfig(FeeModelConfig, frozen=True):
    rate: str
    minimum: str
    cap_fraction: str


class PerShareBaseFeeModel(FeeModel):
    def __init__(self, config):
        self.rule = PerShareRule.from_fields({"rate": config.rate, "minimum": config.minimum,
                                             "cap_fraction": config.cap_fraction})
        self._partial = {}

    def get_commission(self, order, fill_qty, fill_px, instrument):
        if not isinstance(instrument, Equity) or instrument.quote_currency != USD:
            raise ValueError("The per-share fee model requires a USD equity")
        key = order.client_order_id
        shares, notional, charged = self._partial.get(key, (0, Decimal(0), Decimal(0)))
        shares += int(fill_qty)
        notional += instrument.notional_value(fill_qty, fill_px).as_decimal()
        total = self.rule.charge(shares, notional)
        if shares < int(order.quantity):
            self._partial[key] = shares, notional, total
        else:
            self._partial.pop(key, None)
        return Money(total-charged, USD)

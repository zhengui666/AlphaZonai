"""Register a set of native signals and their observers on one BacktestEngine."""
from importlib import import_module

from nautilus_trader.model.currencies import USD
from nautilus_trader.model.objects import Money

from .execution import CashExecution
from .factor import Factor
from .rank import RankIC, ranks
from .sessions import TradingSessions


class EqualRanks(Factor):
    """Combine coincident, signed signals on their common investable names."""

    def __init__(self, count, **config):
        super().__init__(**config)
        self.count = count
        self.pending = []

    def on_start(self):
        self.msgbus.subscribe("factor.component.*", self.collect)

    def on_stop(self):
        self.msgbus.unsubscribe("factor.component.*", self.collect)

    def collect(self, decision):
        if self.pending and self.pending[0].at_ns != decision.at_ns:
            raise ValueError("Components have different decision clocks")
        self.pending.append(decision)
        if len(self.pending) == self.count:
            common = set.intersection(*(set(d.scores) for d in self.pending))
            ids = [i for i in decision.quotes if i in common]
            columns = [ranks(d.scores[i] for i in ids) for d in self.pending]
            scores = {i: sum(row) / self.count for i, row in zip(ids, zip(*columns))}
            self.pending.clear()
            self.emit(decision.at_ns, decision.quotes, scores)


def register(engine, study, venues, latency):
    config = study["config"]
    age = config["max_age_ns"]
    modules = study["modules"]
    for module in modules:
        cls = import_module(module).Signal
        if not issubclass(cls, Factor):
            raise TypeError("Expected a native signal actor")
        signal = cls(component_id=module, **config)
        if len(modules) > 1:
            signal.topic = f"factor.component.{module}"
        engine.add_actor(signal)
    if len(modules) > 1:
        signal = EqualRanks(len(modules), **config)
        engine.add_actor(signal)
    observer = RankIC(age)
    engine.add_actor(observer)
    reporters = dict(factor=signal, rank=observer)
    if study["execute"]:
        from .costs import ExecutionCosts

        venue, = venues
        fee = venue.fee_model
        if (venue.allow_cash_borrowing or not fee or not fee.fee_model_path.endswith(":FixedFeeModel")
                or not fee.config.get("charge_commission_once", True)):
            raise ValueError("Expected a cash venue with a fixed fee per order")
        amount = Money.from_str(fee.config["commission"])
        if amount.currency != USD or venue.latency_model and venue.name not in latency:
            raise ValueError("Expected USD fees and a fixed native latency")
        delay = latency[venue.name].insert_latency_nanos if venue.name in latency else 0
        strategy = CashExecution(max_age_ns=age, fee_usd=amount.as_decimal(), order_latency_ns=delay,
                                 **study.get("execution", {}))
        sessions, costs = TradingSessions(), ExecutionCosts(age)
        engine.add_actor(sessions)
        engine.add_actor(costs)
        engine.add_strategy(strategy)
        reporters.update(sessions=sessions, execution=strategy, costs=costs)
    return reporters

"""Register a set of native signals and their observers on one BacktestEngine."""
from decimal import Decimal
from fractions import Fraction
from importlib import import_module
from itertools import combinations
from statistics import StatisticsError, correlation

from nautilus_trader.common.actor import Actor
from nautilus_trader.model.currencies import USD
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.objects import Money

from .execution import CashExecution
from .factor import Factor, quote_key
from .rank import RankIC, _double_ranks
from .sampled_quotes import SampledQuoteFactor
from .sessions import TradingSessions


class EqualRanks(Factor):
    """Combine coincident, signed signals on their common investable names."""

    def __init__(self, count, **config):
        super().__init__(**config)
        self.count = count
        self.pending = []
        self._pairs = {}
        self._common = 0

    def on_start(self):
        self.msgbus.subscribe("factor.component.*", self.collect)

    def on_stop(self):
        self.msgbus.unsubscribe("factor.component.*", self.collect)

    def entry_weights(self, selected, quotes, scores):
        sized = [d.entry_weights for d in self.pending if d.entry_weights is not None]
        if not sized:
            return None
        return {i: sum(w.get(i, Decimal(0)) for w in sized) / len(sized) for i in selected}

    def collect(self, decision):
        if self.pending:
            first = self.pending[0]
            if first.at_ns != decision.at_ns:
                raise ValueError("Components have different decision clocks")
            a, b = first.venue_quotes, decision.venue_quotes
            if (a is None) != (b is None) or (a is not None and (
                    a.keys() != b.keys() or any(quote_key(q) != quote_key(b[i]) for i, q in a.items()))):
                raise ValueError("Components have different execution quote inputs")
        self.pending.append(decision)
        if len(self.pending) == self.count:
            self.pending.sort(key=lambda d: d.component)
            common = set.intersection(*(set(d.scores) for d in self.pending))
            ids = [i for i in decision.quotes if i in common]
            columns = [_double_ranks(d.scores[i] for i in ids) for d in self.pending]
            self._common += len(ids)
            # Measure redundancy on the exact universe used to construct the ensemble.
            if len(ids) > 1 and self.count <= 8:
                for a, b in combinations(range(self.count), 2):
                    try:
                        rho = correlation(columns[a], columns[b])
                    except StatisticsError:
                        continue
                    pair = self._pairs.setdefault((a, b), [0.0, 0])
                    pair[0] += rho
                    pair[1] += 1
            weights = [d.rank_weight for d in self.pending]
            divisor = 2 * sum(weights)
            scores = {i: Fraction(sum(x * w for x, w in zip(row, weights)), divisor)
                      for i, row in zip(ids, zip(*columns))}
            self.emit(decision.at_ns, decision.quotes, scores, venue_quotes=decision.venue_quotes)
            self.pending.clear()


    def report(self):
        return {**super().report(), "commonScores": self._common,
                "rankCorrelations": [dict(left=a, right=b, clocks=count, mean=total/count)
                                     for (a, b), (total, count) in self._pairs.items()]}


class QuoteCoverage(Actor):
    """Keep assigned and quoted names separate, even on idle days."""

    def __init__(self, sessions):
        super().__init__()
        dates = [s["date"] for s in sessions.values()]
        self.stats = dict(scheduled=len(dates), firstScheduled=min(dates, default=None),
                          lastScheduled=max(dates, default=None), closed=0, quotedDays=0,
                          rosterNames=0, assigned=0, observed=0, noQuotes=[], missingExamples=[])

    def on_start(self):
        self.msgbus.subscribe("alphazonai.session", self._open)

    def on_stop(self):
        self.msgbus.unsubscribe("alphazonai.session", self._open)

    def _open(self, row):
        self._row = row
        self.clock.set_time_alert_ns("coverage", int(row["close_ns"]), self._close, allow_past=False)

    def _close(self, event):
        row, stats = self._row, self.stats
        names, start = row["instrument_ids"], int(row["open_ns"])
        observed = 0
        for key in names:
            q = self.cache.quote_tick(InstrumentId.from_str(key))
            # The final minute's pre-close market events are released at the close.
            if q is not None and start <= q.ts_init <= event.ts_event:
                observed += 1
            elif len(stats["missingExamples"]) < 10:
                stats["missingExamples"].append(dict(date=row["date"], instrument=key))
        stats["closed"] += 1
        stats["rosterNames"] += len(row.get("roster_value", names))
        stats["assigned"] += len(names)
        stats["observed"] += observed
        stats["quotedDays"] += bool(observed)
        if not observed:
            stats["noQuotes"].append(row["date"])

    def report(self):
        return self.stats


def snapshot_only(cls):
    return all(getattr(cls, name) is getattr(Factor, name) for name in (
        "__init__", "on_start", "_session", "on_stop", "on_quote_tick", "handle_quote_tick",
        "subscribe_quote_ticks", "unsubscribe_quote_ticks", "register_indicator_for_quote_ticks"))


def register(engine, study, venues, latency, calendar):
    config = study["config"]
    sampling = study.get("sampled_quotes")
    execution = dict(study.get("execution", {}))
    # A signal may observe a quote longer than the venue can use it for pricing.
    age = execution.pop("max_age_ns", config["max_age_ns"])
    if sampling is not None:
        age = sampling["execution_max_age_ns"]
    modules = study["modules"]
    components = []
    weights = study.get("rank_weights") or [1] * len(modules)
    if len(weights) != len(modules) or any(type(w) is not int or not 1 <= w <= 10000 for w in weights):
        raise ValueError("Expected positive integer rank weights")
    for module, weight in zip(modules, weights):
        cls = import_module(module).Signal
        if not issubclass(cls, Factor):
            raise TypeError("Expected a native signal actor")
        if (sampling is not None) != issubclass(cls, SampledQuoteFactor):
            raise ValueError("Factor must match the receiver's sampled quote input")
        if sampling is not None and cls.on_quote_tick is not SampledQuoteFactor.on_quote_tick:
            raise ValueError("Sampled factors must use the on_sampled_quote hook")
        signal = cls(component_id=module, **config)
        signal.rank_component = len(components)
        signal.rank_weight = weight
        components.append(signal)
        # Signal exits use the horizon only for marks, which may land at the close.
        signal.mark_at_close = bool(execution.get("exit_on_deselection"))
        if len(modules) > 1:
            signal.topic = f"factor.component.{module}"
        # BacktestEngine ingests the configured QuoteTick stream independently
        # of actor subscriptions. Only register callbacks if the actor needs them.
        signal._shared_feed = snapshot_only(cls)
        engine.add_actor(signal)
    if len(modules) > 1:
        signal = EqualRanks(len(modules), **config)
        engine.add_actor(signal)
    structure = execution.pop("option_structure", None)
    short_put = structure == "secured_put"
    vertical = structure == "vertical_credit"
    observer = RankIC(age, short_put=short_put)
    engine.add_actor(observer)
    coverage = QuoteCoverage(calendar)
    engine.add_actor(coverage)
    reporters = dict(factor=signal, rank=observer, coverage=coverage)
    if study["execute"]:
        from .costs import ExecutionCosts

        venue, = venues
        fee = venue.fee_model
        if venue.allow_cash_borrowing or not fee or (venue.latency_model and venue.name not in latency):
            raise ValueError("Expected a cash venue with supported fees and fixed native latency")
        delay = latency[venue.name].insert_latency_nanos if venue.name in latency else 0
        if (fee.fee_model_path == "nautilus_ext.fees:PerShareBaseFeeModel"
                and fee.config_path == "nautilus_ext.fees:PerShareBaseFeeConfig"):
            from .fees import PerShareRule

            settings = {"fee_rule": PerShareRule.from_fields(fee.config)}
        elif (fee.fee_model_path == "nautilus_ext.fees:AlpacaRetailNmsFeeModel"
              and fee.config_path == "nautilus_ext.fees:AlpacaRetailNmsFeeConfig"):
            from .fees import AlpacaRetailNmsRule

            settings = {"fee_rule": AlpacaRetailNmsRule()}
        elif (fee.fee_model_path == "nautilus_ext.fees:AlpacaRetailOptionsFeeModel"
              and fee.config_path == "nautilus_ext.fees:AlpacaRetailOptionsFeeConfig"):
            from .fees import AlpacaRetailOptionsRule

            settings = {"fee_rule": AlpacaRetailOptionsRule()}
        elif (fee.fee_model_path == "nautilus_ext.fees:WeatherTakerFeeModel"
              and fee.config_path == "nautilus_ext.fees:WeatherTakerFeeConfig"):
            from .fees import WeatherTakerRule

            if execution.get("post_only_entry") or structure:
                raise ValueError("Weather replay requires outright taker orders")
            settings = {"fee_rule": WeatherTakerRule()}
        elif fee.fee_model_path.endswith(":FixedFeeModel") and fee.config.get("charge_commission_once", True):
            amount = Money.from_str(fee.config["commission"])
            if amount.currency != USD:
                raise ValueError("Expected USD fees")
            settings = {"fee_usd": amount.as_decimal()}
        else:
            raise ValueError("Unsupported native fee model")
        execution.pop("ticket_cap_usd", None)
        rates = execution.pop("daily_equity_assessments", None)
        assessments = None
        if rates is not None:
            if fee.fee_model_path in ("nautilus_ext.fees:AlpacaRetailNmsFeeModel", "nautilus_ext.fees:AlpacaRetailOptionsFeeModel"):
                raise ValueError("Alpaca retail native fee models include regulatory fees")
            from .fees import DailyEquityAssessment

            assessments = DailyEquityAssessment(rates)
            if {row["date"] for row in calendar.values()} - assessments.rates.keys():
                raise ValueError("Missing regulatory fee schedule for a replay session")
        cancel_delay = latency[venue.name].cancel_latency_nanos if venue.name in latency else 0
        strategy_type = CashExecution
        if structure == "straddle":
            from .paired_options import LongStraddleExecution
            strategy_type = LongStraddleExecution
        elif vertical:
            from .vertical import VerticalCreditExecution
            strategy_type = VerticalCreditExecution
        elif short_put:
            from .secured_put import CashSecuredPutExecution
            strategy_type = CashSecuredPutExecution
        elif structure is not None:
            raise ValueError("Unknown option structure")
        strategy = strategy_type(max_age_ns=age, order_latency_ns=delay, cancel_latency_ns=cancel_delay,
                                 **settings, assessments=assessments, **execution)
        sessions = TradingSessions(assessments, short_put=short_put, vertical_credit=vertical)
        costs = ExecutionCosts(age, assessments, short_put=short_put, vertical_credit=vertical)
        if not vertical:
            observer.selected_marks = costs.selected_marks
        engine.add_actor(sessions)
        engine.add_actor(costs)
        engine.add_strategy(strategy)
        for component in components:
            component.entry_cash_available_usd = strategy.entry_cash_available_usd
            if short_put:
                component.entry_put_collateral_usd = strategy.entry_put_collateral_usd
            elif not vertical:
                component.entry_buy_cost_usd = strategy.entry_buy_cost_usd
        reporters.update(sessions=sessions, execution=strategy, costs=costs)
    return reporters


def results(observers, study, config, sessions):
    """Only the reporting engine receives the benchmark, after the account replay."""
    report = {key: actor.report() for key, actor in observers.items() if key != "sessions"}
    venue, = config.venues
    report["icSamples"] = observers["rank"].ic_samples()
    if report.get("execution", {}).get("direction") == "vertical_credit":
        report["rank"]["scope"] = "individual_long_leg_marks_only"
        report["icSamples"] = {}
    report["retrospective"] = study.get("retrospective", False)
    report["market"] = dict(venue=venue.name, selectors=len(config.data),
                            liquidityConsumption=venue.liquidity_consumption,
                            barExecution=venue.bar_execution, tradeExecution=venue.trade_execution)
    if (sampling := study.get("sampled_quotes")) is not None:
        report["market"].update(signalQuotes="derived-minute-quote", pricingQuotes="venue-quote",
                                executionMaxAgeNs=str(sampling["execution_max_age_ns"]))
    if "sessions" in observers:
        values = None
        if rule := study.get("benchmark"):
            from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
            from .benchmark import benchmark_regimes

            values = benchmark_regimes(ParquetDataCatalog(config.data[0].catalog_path),
                                       rule["instrument_id"], (s["date"] for s in sessions.values()),
                                       rule["threshold"])
            report["benchmark"] = rule
        report["sessions"] = observers["sessions"].report(values)
    return report

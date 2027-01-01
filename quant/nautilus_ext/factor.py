"""One native decision stream for both factor measurement and account execution."""
from collections.abc import Mapping
from dataclasses import dataclass
from decimal import Decimal
from fractions import Fraction
from math import isfinite
from sys import maxsize
from types import MappingProxyType

from nautilus_trader.common.actor import Actor
from nautilus_trader.common.config import ActorConfig
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.identifiers import InstrumentId

def quote_key(q):
    if q is None:
        return None
    return (q.instrument_id, q.ts_event, q.ts_init, q.bid_price.raw, q.ask_price.raw,
            q.bid_size.raw, q.ask_size.raw)


def fresh_prices(quote, at_ns, max_age_ns, *, open_ns=0, allow_locked=False):
    """Read native price objects once when validating and pricing the same tick."""
    if (quote is not None and open_ns <= quote.ts_event <= quote.ts_init <= at_ns
            and at_ns - quote.ts_event <= max_age_ns
            and quote.bid_size.raw > 0 and quote.ask_size.raw > 0
            and 0 < (bid := quote.bid_price.raw) <= (ask := quote.ask_price.raw)
            and (allow_locked or bid < ask)):
        return bid, ask
    return None


def fresh_quote(quote, at_ns, max_age_ns, *, open_ns=0, allow_locked=False):
    return fresh_prices(quote, at_ns, max_age_ns, open_ns=open_ns, allow_locked=allow_locked) is not None


@dataclass(frozen=True, slots=True)
class Decision:
    at_ns: int
    exit_ns: int
    selected: tuple[InstrumentId, ...]
    quotes: Mapping[InstrumentId, QuoteTick]
    scores: Mapping[InstrumentId, int | Decimal | Fraction | float]
    venue_quotes: Mapping[InstrumentId, QuoteTick] | None = None

    entry_weights: Mapping[InstrumentId, Decimal] | None = None

    rank_weight: int = 1
    component: int = 0

    @property
    def pricing_quotes(self):
        # Only a legacy single stream may use the signal quote as an executable reference.
        return self.quotes if self.venue_quotes is None else self.venue_quotes


class Factor(Actor):
    """Subclass score() to return signed scores. Omit names to abstain."""

    _shared_feed = False
    mark_at_close = False
    rank_weight = 1
    rank_component = 0

    def __init__(self, *, offset_ns, horizon_ns, max_age_ns, top=1, min_names=1,
                 interval_ns=0, end_buffer_ns=0, max_decisions_per_session=None,
                 component_id=None, topic="factor.decision"):
        super().__init__(ActorConfig(component_id=component_id))
        if top is None:
            top = maxsize  # Explicitly keep all scored names, including in an ensemble.
        if any(type(n) is not int for n in (offset_ns, horizon_ns, max_age_ns, top, min_names,
                                            interval_ns, end_buffer_ns)):
            raise ValueError("Expected integer nanoseconds and counts")
        if min(horizon_ns, top, min_names) < 1 or min(max_age_ns, interval_ns, end_buffer_ns) < 0:
            raise ValueError("Expected positive horizon and counts, nonnegative age, interval and buffer")
        self.offset_ns = offset_ns
        self.horizon_ns = horizon_ns
        self.max_age_ns = max_age_ns
        self.top = top
        self.min_names = min_names
        self.interval_ns = interval_ns
        self.end_buffer_ns = end_buffer_ns
        self.topic = topic
        self.session = None
        self._members = {}
        self._report = dict(decisions=0, selected=0, insufficient=0, ties=0, examples=[])

    def score(self, quotes):
        raise NotImplementedError

    def on_start(self):
        self.msgbus.subscribe(topic="alphazonai.session", handler=self._session)

    def on_stop(self):
        self.msgbus.unsubscribe(topic="alphazonai.session", handler=self._session)
        if not self._shared_feed:
            for iid in self._members:
                self.unsubscribe_quote_ticks(iid)
        self._members.clear()

    def register_indicator_for_quote_ticks(self, instrument_id, indicator):
        super().register_indicator_for_quote_ticks(instrument_id, indicator)
        # A component may first register an indicator during score().
        if self._shared_feed:
            self._shared_feed = False
            for iid in self._members:
                self.subscribe_quote_ticks(iid)

    def _session(self, row):
        self._option_prints = None
        self._chains = None
        self.session = row
        members = dict.fromkeys(map(InstrumentId.from_str, row["instrument_ids"]))
        if not self._shared_feed:
            for iid in self._members.keys() - members.keys():
                self.unsubscribe_quote_ticks(iid)
            for iid in members.keys() - self._members.keys():
                self.subscribe_quote_ticks(iid)
        self._members = members
        opened, closed = int(row["open_ns"]), int(row["close_ns"])
        first = (opened if self.offset_ns >= 0 else closed) + self.offset_ns
        last = closed - max(0 if self.mark_at_close else 1, self.end_buffer_ns) - self.horizon_ns
        if not opened <= first <= last:
            return
        name = f"factor-{first}"
        if self.interval_ns and first + self.interval_ns <= last:
            self.clock.set_timer_ns(name, self.interval_ns, first, last, self._decide,
                                    allow_past=False, fire_immediately=True)
        else:
            self.clock.set_time_alert_ns(name, first, self._decide, allow_past=False)

    def option_chains(self):
        """Immutable current roster by underlying, expiry, multiplier and kind."""
        if self._chains is None:
            from nautilus_trader.model.instruments import OptionContract
            chains = {}
            for iid in self._members:
                leg = self.cache.instrument(iid)
                if isinstance(leg, OptionContract):
                    key = leg.underlying, leg.expiration_ns, leg.multiplier, leg.option_kind
                    chains.setdefault(key, []).append((leg.strike_price, iid))
            self._chains = MappingProxyType({
                k: tuple(sorted(v, key=lambda pair: pair[0])) for k, v in chains.items()})
        return self._chains

    def option_prints(self):
        """Consume this session's new prints strictly before the native clock."""
        if self._option_prints is None:
            from .option_prints import OptionPrints
            self._option_prints = OptionPrints(self.session)
            self._report.setdefault("optionPrintsConsumed", 0)
        rows = self._option_prints.before(self.clock.timestamp_ns())
        self._report["optionPrintsConsumed"] += len(rows)
        return rows

    def _decide(self, event):
        # Nautilus runs the cutoff timer after the aligned group of equal ts_init events.
        at = event.ts_event
        opened = int(self.session["open_ns"])
        quotes = MappingProxyType({
            iid: q for iid in self._members
            if fresh_quote(q := self.cache.quote_tick(iid), at, self.max_age_ns, open_ns=opened)
        })
        self.emit(at, quotes, self.score(quotes))

    def entry_weights(self, selected, quotes, scores):
        """Optional per-instrument fractions of available entry cash."""
        return None

    def emit(self, at_ns, quotes, scores, *, venue_quotes=None):
        """Select and publish once, also for ensembles on this clock."""
        if not isinstance(scores, dict):
            raise TypeError("score() must return a dict keyed by quoted InstrumentId")
        for iid, value in scores.items():
            if iid not in quotes:
                raise ValueError(f"Score outside the fresh quote set: {iid}")
            if not (type(value) is int or isinstance(value, float) and isfinite(value)
                    or isinstance(value, Fraction)
                    or isinstance(value, Decimal) and value.is_finite()):
                raise ValueError(f"Expected a finite numeric score for {iid}")
        ranked = sorted(scores, key=scores.get, reverse=True)
        insufficient = len(ranked) < self.min_names
        count = 0 if insufficient else min(self.top, len(ranked))
        while 0 < count < len(ranked) and scores[ranked[count - 1]] == scores[ranked[count]]:
            count += 1
        tie = count > self.top
        selected = tuple(ranked[:count])
        weights = self.entry_weights(selected, quotes, MappingProxyType(scores)) if selected else None
        if weights is not None:
            weights = {i: Decimal(str(w)) for i, w in weights.items()}
            if (not weights.keys() <= set(selected) or
                    any(not w.is_finite() or not 0 <= w <= 1 for w in weights.values()) or
                    sum(weights.values()) > Decimal("1.000000000001")):
                raise ValueError("Entry weights must allocate at most available cash across selected names")
            weights = MappingProxyType(weights)
        decision = Decision(at_ns, at_ns + self.horizon_ns, selected,
                            MappingProxyType(dict(quotes)), MappingProxyType(dict(scores)),
                            None if venue_quotes is None else MappingProxyType(dict(venue_quotes)), weights, self.rank_weight, self.rank_component)
        report = self._report
        # Keep the common daily single-name path compact even for a decade of sessions.
        if self.interval_ns == 0 and self.top == 1:
            report.setdefault("picks", {})[str(at_ns)] = (sorted(map(str, selected)) if tie else
                                                         str(selected[0]) if selected else None)
        report["decisions"] += 1
        report["selected"] += bool(selected)
        report["insufficient"] += insufficient
        report["ties"] += tie
        if len(report["examples"]) < 5:
            report["examples"].append(dict(atNs=str(at_ns), exitNs=str(decision.exit_ns), tie=tie,
                                           selected=list(map(str, selected)), quoted=len(quotes),
                                           scored=len(ranked), scores={str(i): str(scores[i]) for i in ranked[:10]}))
        if weights is not None:
            report["sizedDecisions"] = report.get("sizedDecisions", 0) + 1
            examples = report.setdefault("entryWeightExamples", [])
            if len(examples) < 5:
                examples.append(dict(atNs=str(at_ns), weights={str(i): str(w) for i, w in weights.items()}))
        self.msgbus.publish(topic=self.topic, msg=decision)
        return decision

    def report(self):
        return self._report

"""Signed cross-sectional rank IC and gross quote marks on native decision clocks."""
from collections import Counter
from fractions import Fraction
from statistics import StatisticsError, correlation, fmean

from nautilus_trader.common.actor import Actor

from .factor import Decision, fresh_prices


def ranks(values) -> list[Fraction]:
    """One-based ascending midranks in input order, preserving exact comparisons."""
    return [Fraction(rank, 2) for rank in _double_ranks(values)]


def _double_ranks(values, key=None):
    # Correlation is scale invariant. Twice every midrank is an exact integer.
    values = list(values)
    if key is None and _native_ranks is not None and values and type(values[0]) is float:
        ranked = _float_ranks(values)
        if ranked is not None:
            return ranked
    ranks = Counter(values)
    below = 0
    for value in sorted(ranks, key=key):
        size = ranks[value]
        ranks[value] = 2 * below + size + 1
        below += size
    return [ranks[value] for value in values]


try:
    from ._alpha_rank import float_ranks as _float_ranks, ratio_ranks as _native_ranks
except ImportError:
    _native_ranks = None


def _ratio_ranks(values):
    if _native_ranks is not None:
        try:
            return _native_ranks(values)
        except OverflowError:
            # Python supports arbitrary-size integers beyond the native input ABI.
            pass
    return _python_ranks(values)


def _python_ranks(values):
    # Positive denominators. Rounded quotients preserve order except inside
    # equal float buckets. Resolve only ambiguous buckets with exact ratios.
    keys = [a / b for a, b in values]
    order = sorted(range(len(keys)), key=keys.__getitem__)
    result = [0] * len(keys)
    start = 0
    while start < len(keys):
        first = order[start]
        a, b = values[first]
        stop = start + 1
        exact = True
        while stop < len(keys) and keys[order[stop]] == keys[first]:
            c, d = values[order[stop]]
            if a * d != b * c:
                exact = False
            stop += 1
        if stop == start + 1:
            result[first] = 2 * stop
        elif exact:
            for i in order[start:stop]:
                result[i] = start + stop + 1
        else:
            bucket = order[start:stop]
            for i, rank in zip(bucket, _double_ranks(Fraction(*values[k]) for k in bucket)):
                result[i] = 2 * start + rank
        start = stop
    return result


class RankIC(Actor):
    """Equal-weight clocks. Selected means require marks for the entire selection."""

    def __init__(self, max_age_ns=60_000_000_000, *, short_put=False, selection_only=False):
        super().__init__()
        if type(max_age_ns) is not int or max_age_ns < 0:
            raise ValueError("Expected nonnegative integer max_age_ns")
        self.max_age_ns = max_age_ns
        self.short_put = short_put
        self.selection_only = selection_only
        self.selected_marks = None
        self.on_reset()

    def on_reset(self):
        self._last_at = None
        self._free_names = []
        self._pending = {}
        self._examples = []
        self._counts = dict.fromkeys(("decisions", "exits", "scored", "priced", "missingEntry",
                                      "missingExit", "selectedDecisions", "selected",
                                      "selectedPriced", "selectedUnpriced", "selectedMeasured"), 0)
        self._totals = {k: Counter() for k in ("askToBid",)}
        if self.short_put:
            self._totals["bidToAsk"] = Counter()
        self._ic_days = {key: set() for key in self._totals}

    def on_start(self):
        self.msgbus.subscribe(topic="factor.decision", handler=self._decision)

    def on_stop(self):
        self.msgbus.unsubscribe(topic="factor.decision", handler=self._decision)

    def _decision(self, decision: Decision):
        if decision.at_ns == self._last_at:
            return
        if decision.at_ns != self.clock.timestamp_ns() or decision.exit_ns <= decision.at_ns:
            raise ValueError("Expected a current decision with a future exit")
        self._last_at = decision.at_ns
        c = self._counts
        c["decisions"] += 1
        c["scored"] += len(decision.scores)
        c["selectedDecisions"] += bool(decision.selected)
        c["selected"] += len(decision.selected)
        if self.selection_only:
            return
        example = None
        if len(self._examples) < 3:
            counts = Counter(decision.scores.values())
            example = dict(atNs=str(decision.at_ns), exitNs=str(decision.exit_ns), scored=len(decision.scores),
                           topTies=counts[max(counts)] if counts else 0, selected=len(decision.selected),
                           marks=[dict(instrument=str(i), score=str(decision.scores[i]),
                                       ties=counts[decision.scores[i]]) for i in decision.selected[:5]])
            self._examples.append(example)
        # Reuse native timer names across long intraday replays.
        name = self._free_names.pop() if self._free_names else str(len(self._pending))
        self._pending[name] = decision, example
        self.clock.set_time_alert_ns(name, decision.exit_ns, self._exit, allow_past=False)

    def _exit(self, event):
        d, example = self._pending.pop(event.name)
        self._free_names.append(event.name)
        self._counts["exits"] += 1
        self._measure(d, self._marks(d, d.scores, self._counts), example)

    def _marks(self, d, ids, c):
        marks = {}
        entry_quotes = d.pricing_quotes
        for iid in ids:
            entry = entry_quotes.get(iid)
            start_prices = fresh_prices(entry, d.at_ns, self.max_age_ns)
            if start_prices is None:
                c["missingEntry"] += 1
                continue
            end = self.cache.quote_tick(iid)
            end_prices = fresh_prices(end, d.exit_ns, self.max_age_ns, allow_locked=True)
            if end_prices is None or end.ts_init <= d.at_ns:
                c["missingExit"] += 1
                continue
            # Price.raw has one common scale. Keep exact ratios through tie handling.
            entry_bid, ask = start_prices
            bid, exit_ask = end_prices
            marks[iid] = ((bid - ask, ask),)
            if self.short_put:
                marks[iid] += ((entry_bid - exit_ask, entry_bid),)
        return marks

    def _measure(self, d, marks, example):
        c = self._counts
        entry_quotes = d.pricing_quotes
        selected = [marks[i] for i in d.selected if i in marks]
        complete = bool(selected) and len(selected) == len(d.selected)
        c["priced"] += len(marks)
        c["selectedPriced"] += len(selected)
        c["selectedUnpriced"] += len(d.selected) - len(selected)
        c["selectedMeasured"] += complete
        if self.selected_marks and d.selected:
            self.selected_marks(d.at_ns, (
                (i, (entry_quotes[i].bid_price.as_decimal() - self.cache.quote_tick(i).ask_price.as_decimal()
                    if self.short_put else self.cache.quote_tick(i).bid_price.as_decimal() - entry_quotes[i].ask_price.as_decimal())
                if i in marks else None) for i in d.selected
            ))
        if example is not None:
            example["priced"] = len(marks)
            for item, iid in zip(example["marks"], d.selected):
                item.update(askToBid=None)
                if iid in marks:
                    end = self.cache.quote_tick(iid)
                    item.update(entryAsk=str(entry_quotes[iid].ask_price), exitBid=str(end.bid_price),
                                exitReceiptNs=str(end.ts_init), askToBid=float(Fraction(*marks[iid][0])))
                    if self.short_put:
                        item.update(entryBid=str(entry_quotes[iid].bid_price), exitAsk=str(end.ask_price),
                                    bidToAsk=float(Fraction(*marks[iid][1])))
        scores = _double_ranks(d.scores[i] for i in marks)
        for j, (key, total) in enumerate(self._totals.items()):
            try:
                returns = _ratio_ranks([m[j] for m in marks.values()])
                total["ic"] += correlation(scores, returns)
                total["n"] += 1
                total["pairs"] += len(marks)
                self._ic_days[key].add(d.at_ns // 86_400_000_000_000)
                if total["n"] == 1 or d.at_ns < total["first"]:
                    total["first"] = d.at_ns
                    total["horizon"] = d.exit_ns - d.at_ns
                total["last"] = max(total["last"], d.at_ns)
            except StatisticsError:  # Fewer than two pairs or a constant rank.
                pass
            if complete:
                total["mean"] += fmean(Fraction(*m[j]) for m in selected)

    def ic_samples(self):
        """Coverage of defined correlations only. Equal summaries cannot establish equal samples."""
        return {key: dict(utcDays=len(self._ic_days[key]), pricedPairs=t["pairs"],
                          firstAtNs=str(t["first"]), lastAtNs=str(t["last"]), firstHorizonNs=str(t["horizon"]))
                for key, t in self._totals.items() if t["n"]}

    def report(self):
        if self.selection_only:
            return dict(scope="selection_only", askToBid=dict(rankIC=None, selectedMean=None),
                        **{k: self._counts[k] for k in ("decisions", "scored", "selected", "selectedDecisions")})
        measured = self._counts["selectedMeasured"]
        return dict(self._counts, pending=len(self._pending), examples=self._examples,
                    pendingScored=sum(len(d.scores) for d, _ in self._pending.values()),
                    pendingSelected=sum(len(d.selected) for d, _ in self._pending.values()),
                    **{key: dict(rankIC=t["ic"] / t["n"] if t["n"] else None,
                                 rankDecisions=t["n"], selectedMean=t["mean"] / measured if measured else None)
                       for key, t in self._totals.items()})

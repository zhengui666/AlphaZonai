"""Predictive statistics on native series and point-in-time quote panels."""
from hashlib import sha256
import numpy as np
import pandas as pd

from factor_plan import MODES
from snapshot_blocks import BATCH_ROWS

MIN_PAIRS = 5
MIN_MI_PAIRS = 16
MIN_NORMAL_NORM = np.sqrt(np.finfo(float).tiny)
BAR_RETURN = "bar.open_to_close"
QUOTE_RETURN = "quote.ask_to_bid"


def observation_price(target_field):
    """Price available now for controls and event triggers, never a future bar's open."""
    return "close" if target_field == BAR_RETURN else target_field


def _decision_clock(received, start, stop, interval, max_age):
    # Skip gaps with no fresh quote instead of building a grid over the entire catalog.
    breaks = np.flatnonzero(np.diff(received) > max_age + interval) + 1
    ticks = []
    for left, right in zip(np.r_[0, breaks], np.r_[breaks, len(received)]):
        earliest = max(start, int(received[left]))
        first = ((earliest + interval - 1) // interval) * interval
        last = min(stop - 1, int(received[right - 1]) + max_age)
        if first <= last:
            ticks.append(np.arange(first, last + 1, interval, dtype=np.int64))
    return np.concatenate(ticks) if ticks else np.empty(0, dtype=np.int64)


def ambiguous_streams(frame):
    if "bar_type" not in frame:
        return None
    streams = frame[["instrument", "bar_type"]].drop_duplicates()
    mixed = streams[streams.duplicated("instrument", keep=False)]
    if not mixed.empty:
        names = sorted(map(str, mixed.bar_type.unique()))
        return "Choose a single bar stream per instrument in data.identifiers. Found: " + ", ".join(names[:12])


def roster_mask(times, intervals):
    """Count half-open membership boundaries reached at each decision."""
    edges = np.asarray([row[:2] for row in intervals], dtype=np.int64).ravel()
    return edges.searchsorted(times, side="right") % 2 == 1


def _quote_lookup(book, max_age):
    received = book.ts.to_numpy(dtype=np.int64)
    exchange = book.ts_event.to_numpy(dtype=np.int64)
    bid = book.bid_price.to_numpy(dtype=float)
    ask = book.ask_price.to_numpy(dtype=float)
    mid = bid / 2 + ask / 2
    valid = np.isfinite(mid) & (bid > 0) & (ask >= bid) & (exchange <= received)
    for field in ("bid_size", "ask_size"):
        if field in book:
            size = book[field].to_numpy(dtype=float)
            valid &= np.isfinite(size) & (size > 0)

    def asof(times):
        # Last arrival wins ties. Never search past a bad quote for a better one.
        at = received.searchsorted(times, side="right") - 1
        age = times - exchange[at]
        fresh = (at >= 0) & valid[at] & (age >= 0) & (age <= max_age) & (times - received[at] <= max_age)
        return at, fresh

    return received, exchange, bid, ask, mid, asof


def scheduled_quote_marks(decisions, quotes, windows, age_seconds, end_ns, entry_delay_seconds=None):
    """Keep each scheduled leg independently, including missing books."""
    columns = ["entryBid", "entryAsk", "exitBid", "exitAsk"]
    if entry_delay_seconds:
        columns.extend(["laterEntryBid", "laterEntryAsk"])
        later_exit = np.zeros(len(decisions), dtype=bool)
    marks = np.full((len(decisions), len(columns)), np.nan)
    stamps = decisions.ts.to_numpy(dtype=np.int64)
    clocks = np.asarray([windows.get(t, (end_ns, end_ns)) for t in stamps], dtype=np.int64)
    native = decisions.groupby("instrument", sort=False).indices
    for asset, book in quotes.groupby("instrument", sort=False):
        rows = native.get(asset)
        if rows is None:
            continue
        book = book.sort_values("ts", kind="stable")
        received, _, bid, ask, _, asof = _quote_lookup(book, age_seconds * 1_000_000_000)
        entry, exit_ns = clocks[rows].T
        legs = [(0, entry), (2, exit_ns)]
        if entry_delay_seconds:
            later = entry + entry_delay_seconds * 1_000_000_000
            legs.append((4, later))
        for column, times in legs:
            at, fresh = asof(times)
            fresh &= (entry >= stamps[rows]) & (times < end_ns) & (bid[at] < ask[at])
            if column:
                fresh &= received[at] > entry
            if column == 2 and entry_delay_seconds:
                # Keep the original exit even if it was already visible at the delayed entry.
                later_exit[rows] = fresh & (received[at] > later)
            marks[rows[fresh], column] = bid[at[fresh]]
            marks[rows[fresh], column + 1] = ask[at[fresh]]
    result = pd.DataFrame(marks, index=decisions.index, columns=columns)
    if entry_delay_seconds:
        result["laterExitValid"] = later_exit
    return result


def decision_frames(frame, quotes, start_ns, end_exclusive_ns, horizon,
                    decision_interval_seconds, max_quote_age_seconds, roster=None):
    """Map UTC decisions into the receipt-ordered native frame and price their horizons."""
    interval = decision_interval_seconds * 1_000_000_000
    max_age = interval if max_quote_age_seconds is None else max_quote_age_seconds * 1_000_000_000
    if interval <= 0 or max_age <= 0:
        raise ValueError("Decision interval and quote age must be positive")
    conflict = ambiguous_streams(frame)
    if conflict:
        raise ValueError(conflict)
    horizon_ns = horizon * 60_000_000_000
    extras = [field for field in ("bid_size", "ask_size", "spread") if field in quotes]
    outcomes = ["target", "targetTs", "askToBidTarget", "targetLocked", "exitBid", "exitAsk"]
    columns = ["ts", "instrument", "source_row", "quote_ts", "quote_event_ts", "quote_bid", "quote_ask",
               "quote_mid", *("quote_" + field for field in extras), *outcomes]
    parts = []
    quote_ages, target_ages, source_ages = [], [], []
    native = frame.groupby("instrument", sort=False).indices
    native_ts = frame.ts.to_numpy(dtype=np.int64)
    for asset, book in quotes.groupby("instrument", sort=False):
        rows = native.get(asset)
        if rows is None or (roster is not None and not roster.get(asset)):
            continue
        book = book.sort_values("ts", kind="stable")
        received, exchange, bid, ask, mid, asof = _quote_lookup(book, max_age)
        event_times = native_ts[rows]
        decisions = _decision_clock(received, max(start_ns, int(event_times[0])),
                                    end_exclusive_ns, interval, max_age)
        if roster is not None:
            # Only entries require membership. Keep the full book for subsequent marks.
            decisions = decisions[roster_mask(decisions, roster[asset])]

        at, fresh = asof(decisions)
        decisions, at = decisions[fresh], at[fresh]
        if not len(decisions):
            continue
        source = rows[event_times.searchsorted(decisions, side="right") - 1]
        targets = np.full(len(decisions), np.nan)
        ask_to_bid = np.full(len(decisions), np.nan)
        exit_bid = np.full(len(decisions), np.nan)
        exit_ask = np.full(len(decisions), np.nan)
        locked = np.zeros(len(decisions), dtype=bool)
        target_ts = np.full(len(decisions), pd.NaT.value, dtype=np.int64)
        within = np.flatnonzero(decisions < end_exclusive_ns - horizon_ns)
        if len(within):
            later, fresh = asof(decisions[within] + horizon_ns)
            subsequent = received[later] > decisions[within]
            target_ts[within[subsequent]] = received[later[subsequent]]
            updated = fresh & subsequent
            selected = within[updated]
            targets[selected] = mid[later[updated]] / mid[at[selected]] - 1
            exit_bid[selected], exit_ask[selected] = bid[later[updated]], ask[later[updated]]
            ask_to_bid[selected] = exit_bid[selected] / ask[at[selected]] - 1
            locked[selected] = exit_bid[selected] == exit_ask[selected]
            if len(selected):
                origins = decisions[selected]
                quote_ages.append(origins - exchange[at[selected]])
                target_ages.append(origins + horizon_ns - exchange[later[updated]])
                source_ages.append(origins - native_ts[source[selected]])
        parts.append(pd.DataFrame({"ts": decisions, "instrument": asset, "source_row": source,
                                   "quote_ts": received[at], "quote_event_ts": exchange[at],
                                   **{"quote_" + field: book[field].to_numpy()[at] for field in extras},
                                   "quote_bid": bid[at], "quote_ask": ask[at],
                                   "quote_mid": mid[at], "target": targets, "targetTs": target_ts,
                                   "askToBidTarget": ask_to_bid, "targetLocked": locked,
                                   "exitBid": exit_bid, "exitAsk": exit_ask}))

    def p95_seconds(ages):
        return float(np.percentile(np.concatenate(ages), 95, overwrite_input=True) / 1e9) if ages else None

    age_stats = {"p95QuoteEventAgeSeconds": p95_seconds(quote_ages),
                 "p95TargetQuoteEventAgeSeconds": p95_seconds(target_ages),
                 "p95SourceAgeSeconds": p95_seconds(source_ages)}
    del quote_ages, target_ages, source_ages
    panel = (pd.concat(parts, ignore_index=True).sort_values(["ts", "instrument"], ignore_index=True)
             if parts else pd.DataFrame(columns=columns))
    labels = panel[["ts", "instrument", *outcomes]]
    labels.attrs["horizonNs"] = horizon_ns
    labels.attrs["ageStats"] = age_stats
    return panel.drop(columns=outcomes), labels


def _mutual_information(ranks):
    size, cols, groups = ranks.shape
    bins = min(8, int(np.sqrt(size)))
    idx = ((ranks - 1) * bins / size).astype(int)
    # Each signal/decision has its own contingency table, including empty cells.
    tables = np.arange((cols - 1) * groups).reshape(cols - 1, groups)
    cells = (tables * bins + idx[:, :-1]) * bins + idx[:, -1:]
    hist = np.bincount(cells.ravel(), minlength=tables.size * bins**2).reshape(-1, bins, bins)
    p = hist / size
    x = p.sum(axis=2)
    y = p.sum(axis=1)
    indep = x[:, :, None] * y[:, None, :]
    mask = p > 0
    terms = p[mask] * np.log(p[mask] / indep[mask])
    # Sum each table's occupied cells in the same order as a standalone calculation.
    offsets = np.r_[0, mask.sum(axis=(1, 2)).cumsum()]
    raw = [terms[a:b].sum() for a, b in zip(offsets, offsets[1:])]
    dof = (np.count_nonzero(x, axis=1) - 1) * (np.count_nonzero(y, axis=1) - 1)
    return np.maximum(0, raw - dof / (2 * size)).reshape(tables.shape)


def _correlations(data):
    # Remove the common level before summing. A large level can hide the entire spread.
    centered = np.subtract(data, data[0], order="F")
    centered -= centered.mean(axis=0)
    norms = np.sqrt(np.vecdot(centered, centered, axis=0))
    norms[~np.isfinite(norms) | (norms < MIN_NORMAL_NORM)] = np.nan
    cross = np.vecdot(centered[:, :-1], centered[:, -1:], axis=0)
    return cross / norms[:-1] / norms[-1]


def _statistics(data, ranks, with_mi=True):
    """Arrays have shape (observations, signals plus target, groups of equal size)."""
    with np.errstate(all="ignore"):
        ic = _correlations(data)
        bad = ~np.isfinite(ic).all(axis=0)
        if bad.any():
            # A power-of-two scale also preserves tiny differences in the other columns.
            _, exponents = np.frexp(np.abs(data[:, :, bad]).max(axis=0))
            ic[:, bad] = _correlations(np.ldexp(data[:, :, bad], -exponents))
    rank_ic = _correlations(ranks)
    mi = _mutual_information(ranks) if with_mi and len(data) >= MIN_MI_PAIRS else None
    valid = np.isfinite(ic).all(axis=0)
    values = mi.T.tolist() if mi is not None else [[None] * len(ic)] * len(valid)
    measures = zip(np.clip(ic.T, -1, 1).tolist(), np.clip(rank_ic.T, -1, 1).tolist(), values)
    return [list(zip(*row)) if ok else None for ok, row in zip(valid, measures)]


def _group_statistics(data, with_mi=True):
    if len(data) < MIN_PAIRS or not np.isfinite(data).all() or (data.min(axis=0) == data.max(axis=0)).any():
        return None, None
    ranks = pd.DataFrame(data, copy=False).rank().to_numpy()
    return _statistics(data[:, :, None], ranks[:, :, None], with_mi)[0], ranks


def _ir(values):
    if len(values) >= 2:
        sd = np.std(values, ddof=1)
        if sd > 1e-12:
            return float(np.mean(values) / sd)
    return None


def _direction(measures):
    ic, rank_ic, _ = measures
    return 1 if min(ic, rank_ic) > 0 else -1 if max(ic, rank_ic) < 0 else 0


def _majority(votes):
    votes = list(votes)
    half = len(votes) / 2
    return int(votes.count(1) > half) - int(votes.count(-1) > half)


def _series(frame):
    keys = ["instrument", "bar_type"] if "bar_type" in frame else ["instrument"]
    return frame.groupby(keys, sort=False)


class _SeriesSupport:
    """Check support across complete native series, including sparse or empty ones."""

    def __init__(self):
        self.nonempty = False
        self.longest = 0
        self.viable = False

    def update(self, frame, mask=None):
        if self.viable:
            return
        if mask is not None:
            frame = frame.loc[mask]
        if frame.empty:
            return
        self.nonempty = True
        streams = _series(frame).target.agg(["size", "min", "max"])
        if len(streams):
            self.longest = max(self.longest, int(streams["size"].max()))
            self.viable = bool(((streams["size"] >= MIN_PAIRS) & (streams["min"] < streams["max"])).any())

    def gap(self):
        if not self.nonempty:
            return "No eligible rows have an instrument and a forward return at the configured horizon."
        if self.longest < MIN_PAIRS:
            return f"The longest eligible native series has {self.longest} labeled rows and needs {MIN_PAIRS}."
        if not self.viable:
            return "Every adequately populated native series has constant forward returns."
        return None


def _decision_count(frame, min_assets):
    decisions = frame.groupby("ts", sort=False)
    return int(((decisions.instrument.nunique() >= min_assets) & (decisions.target.min() < decisions.target.max())).sum())


def _support_gap(frame, mode, min_assets, min_periods):
    if mode == "time_series":
        support = _SeriesSupport()
        support.update(frame)
        return support.gap()
    if frame.empty:
        return "No eligible rows have an instrument and a forward return at the configured horizon."
    periods = _decision_count(frame, min_assets)
    if periods < min_periods:
        return f"Only {periods} decisions have {min_assets} eligible instruments and varying returns. At least {min_periods} decisions are required."
    return None


def snapshot_support(labels, mode):
    labeled = labels.loc[labels.instrument.notna() & labels.target.notna()]
    if mode == "time_series":
        support = _SeriesSupport()
        support.update(labeled)
        gap = support.gap()
        facts = {"longestSeries": support.longest}
    else:
        count = _decision_count(labeled, MIN_PAIRS)
        gap = _support_gap(labeled, mode, MIN_PAIRS, MIN_PAIRS) if count < MIN_PAIRS else None
        facts = {"validDecisions": count}
    return {**facts, **({"status": "insufficient", "detail": gap} if gap else {"status": "supported"})}


class _Ranks:
    """Summarize comparable rows only. Negating the entire signal preserves its identity."""
    def __init__(self):
        self.groups = []
        self.binary = True

    @staticmethod
    def identities(group):
        keys = [name for name in ("ts", "instrument", "bar_type", "_ordinal") if name in group]
        return pd.util.hash_pandas_object(group[keys], index=False).to_numpy()

    def update(self, ranks, identity):
        ranks = ranks.astype("<f8", copy=False)
        self.binary = self.binary and np.unique(ranks).size == 2
        base = sha256(identity.tobytes())
        self.groups.append(tuple(sha256(base.digest() + values.tobytes()).digest()
                                 for values in (ranks, len(ranks) + 1 - ranks)))

    def summary(self):
        if not self.groups:
            return {}
        digests = [sha256(b"".join(sorted(items))).hexdigest() for items in zip(*self.groups)]
        return {"rankDigest": min(digests), "signalKind": "binary" if self.binary else "continuous"}


class _TimeSeriesStats:
    """Each update receives whole native series. Only scalar statistics survive the call."""

    def __init__(self, columns):
        self.columns = columns
        self.by_series = {column: [] for column in columns}
        self.votes = {column: {} for column in columns}
        self.samples = 0
        self.windows = 0
        self.independent = 0
        self.instruments = {}
        self.supported_rows = 0
        self.ranks = _Ranks()
        self.binary = True

    def update(self, frame, on_group=None):
        # Consecutive release pairs can touch, but never overlap at distinct origins.
        horizon = 1 if frame.attrs.get("labelClock") == "next_release" else frame.attrs.get("horizonNs", 1)
        for _, group in _series(frame):
            if not group.ts.is_monotonic_increasing:
                group = group.sort_values("ts", kind="stable")
            data = np.asarray([group[c].to_numpy(dtype=float, copy=False) for c in (*self.columns, "target")]).T
            stats, ranked = _group_statistics(data)
            if stats is None:
                continue
            size = len(group)
            times = group.ts.to_numpy()
            cuts = np.linspace(0, size, min(5, size // MIN_PAIRS) + 1, dtype=int)[1:-1]
            # Keep events received together in one chronological block.
            edges = np.unique(np.r_[0, times.searchsorted(times[cuts]), size])
            valid = []
            next_start = None
            independent_series = []
            for a, b in zip(edges, edges[1:]):
                measures = stats if len(edges) == 2 else _group_statistics(data[a:b], with_mi=False)[0]
                if measures is not None:
                    valid.append(measures)
                    if next_start is None or int(times[a]) >= next_start:
                        independent_series.append(measures)
                        next_start = int(times[b - 1]) + horizon
            self.independent = max(self.independent, len(independent_series))
            # Use identical blocks and series for each reported IR, including its
            # finite-variance requirement. Otherwise a constant series on one side
            # could silently change the instrument weights of a comparison.
            irs = [[_ir([block[i][metric] for block in valid]) for i in range(len(self.columns))] for metric in (0, 1)]
            instrument = group.instrument.iat[0]
            has_support = len(independent_series) >= 2
            counts = self.instruments.setdefault(str(instrument), {"series": 0, "supportedSeries": 0})
            counts["series"] += 1
            if has_support:
                counts["supportedSeries"] += 1
                self.supported_rows += size
                if on_group is not None:
                    on_group(group, ranked)
                else:
                    self.ranks.update(ranked[:, 0], self.ranks.identities(group))
            elif on_group is None:
                self.binary &= group[self.columns[0]].nunique() == 2
            for i, column in enumerate(self.columns):
                if has_support:
                    vote = _majority(_direction(block[i]) for block in independent_series)
                    self.votes[column].setdefault(instrument, []).append(vote)
                self.by_series[column].append({"instrument": instrument, "supported": has_support, "ic": stats[i][0],
                                               "rank_ic": stats[i][1], "mi": stats[i][2],
                                               "icir": irs[0][i] if None not in irs[0] else None,
                                               "rank_icir": irs[1][i] if None not in irs[1] else None})
            self.samples += size
            self.windows += len(valid)

    def result(self, coverage):
        first = self.by_series[self.columns[0]]
        coverage.update(instruments=len({s["instrument"] for s in first}), series=len(first),
                        samples=self.samples, irWindows=self.windows, independentBlocks=self.independent,
                        supportedInstruments=sum(item["supportedSeries"] > 0 for item in self.instruments.values()),
                        supportedSeries=sum(item["supportedSeries"] for item in self.instruments.values()),
                        supportedSamples=self.supported_rows, instrumentSupport=self.instruments,
                        sufficientSupport=self.independent >= 2, **self.ranks.summary())
        if not first:
            return {"failure": "INSUFFICIENT_TIME_SERIES", "coverage": coverage}
        if not self.supported_rows and len(self.columns) == 1:
            coverage["signalKind"] = "binary" if self.binary else "continuous"
        # Equal weight per instrument, including when it has multiple native bar streams.
        def mean_scores(series):
            frame = pd.DataFrame(series).drop(columns="supported").set_index("instrument")
            means = frame.astype(float).groupby(level=0).mean().mean()
            return {k: float(v) if np.isfinite(v) else None for k, v in means.items()}

        scores = {column: mean_scores(series) for column, series in self.by_series.items()}
        selection = {}
        if self.supported_rows:
            selection["selectionScores"] = {k: mean_scores([item for item in series if item["supported"]])
                                            for k, series in self.by_series.items()}
        supported = {k: _majority(_majority(streams) for streams in instruments.values())
                     for k, instruments in self.votes.items()}
        return {"scores": scores, **selection, "coverage": coverage, "supportedDirections": supported}


def _input_coverage(total, available):
    return {"scoringRows": total, "inputUnavailable": total - available, "eligibleRows": available,
            "abstained": None, "outputMissing": None, "scoredRows": 0, "missing": None}


def _unsupported(mode):
    return "INSUFFICIENT_TIME_SERIES" if mode == "time_series" else "INSUFFICIENT_CROSS_SECTIONS"


def _input_failure(coverage, gap, mode, inputs):
    if not gap:
        return None
    if inputs:
        available, total = coverage["eligibleRows"], coverage["scoringRows"]
        return {"failure": "INSUFFICIENT_INPUT_COVERAGE",
                "detail": f"{available} of {total} scoring rows meet the declared inputs {inputs}. {gap}",
                "coverage": coverage}
    coverage.update({"instruments": 0, "series": 0, "samples": 0, "irWindows": 0}
                    if mode == "time_series" else {"periods": 0, "miPeriods": 0, "samples": 0})
    return {"failure": _unsupported(mode), "detail": gap, "coverage": coverage}


def _output_result(coverage, expected, produced, scored_rows, max_nan, evaluation_mode, measure, support_gap):
    total, available = coverage["scoringRows"], coverage["eligibleRows"]
    abstained = available - expected
    missing = expected - produced
    missing_rate = missing / expected if expected else None
    coverage.update(abstained=abstained, abstentionRate=abstained / available if available else None,
                    outputMissing=missing, outputMissingRate=missing_rate, scoredRows=scored_rows,
                    missing=(total - produced) / total if total else None)
    if missing_rate is None or missing_rate <= max_nan:
        result = measure(coverage)
        if "scores" in result:
            result["scores"] = result["scores"]["factor"]
            if "selectionScores" in result:
                result["selectionScores"] = result["selectionScores"]["factor"]
            coverage["supportedDirection"] = result.pop("supportedDirections")["factor"]
        elif produced and not support_gap("paired"):
            result.setdefault("detail", "No scoring group has a varying finite signal and varying forward returns.")
        if "failure" not in result or not (abstained or missing):
            return result
        gap = support_gap("paired")
        if not gap:
            return result
        detail = f"{missing} active rows lack an output. {gap}"
    else:
        detail = f"{missing} missing values in {expected} rows requiring output ({missing_rate:.2%}). The allowed fraction is {max_nan:.2%}."
    # Repair missing outputs only when filling those particular rows could support a score.
    gap = support_gap("active")
    if gap:
        if abstained and not support_gap("observable"):
            return {"failure": "INSUFFICIENT_SIGNAL_COVERAGE",
                    "detail": f"The factor abstained on {abstained} eligible rows. {gap}", "coverage": coverage}
        return {"failure": _unsupported(evaluation_mode), "detail": gap, "coverage": coverage}
    return {"failure": "MISSING_VALUES", "detail": detail, "coverage": coverage}


class TimeSeriesScore:
    """Aggregate a factor across complete instruments; all aligned row arrays belong to the caller."""

    def __init__(self, max_nan=0.3, inputs=None):
        self.max_nan = max_nan
        self.inputs = inputs
        self.total = 0
        self.available = 0
        self.expected = 0
        self.produced = 0
        self.observable = _SeriesSupport()
        self.unfiltered = _SeriesSupport()
        self.active = _SeriesSupport()
        self.paired = _SeriesSupport()
        self.stats = _TimeSeriesStats(["factor"])

    def update_inputs(self, frame, *, track_inputs=True):
        """Continue checking declared inputs even if this candidate produced an evaluator error."""
        labeled = frame.instrument.notna() & frame.target.notna()
        observable = labeled & frame.inputEligible if "inputEligible" in frame else labeled
        self.total += int(labeled.sum())
        self.available += int(observable.sum())
        if track_inputs:
            self.unfiltered.update(frame, labeled)
            self.observable.update(frame, observable)
        return observable

    def input_failure(self):
        raw_gap = self.unfiltered.gap()
        return _input_failure(_input_coverage(self.total, self.available), raw_gap or self.observable.gap(),
                              "time_series", None if raw_gap else self.inputs)

    def update(self, frame, *, track_inputs=True):
        observable = self.update_inputs(frame, track_inputs=track_inputs)
        active = observable & ~frame.abstain if "abstain" in frame else observable
        paired = active & frame.factor.notna()
        self.expected += int(active.sum())
        self.produced += int(paired.sum())
        self.active.update(frame, active)
        # Rank and divide each complete bar stream into IR windows only after applying its mask.
        eligible = frame.loc[paired].assign(_ordinal=frame.groupby("instrument", sort=False).cumcount()[paired])
        self.paired.update(eligible)
        self.stats.update(eligible)

    def finish(self, *, known_input_ok=False):
        """Use known_input_ok only after a shared preflight passed for these inputs."""
        if not known_input_ok:
            failure = self.input_failure()
            if failure:
                return failure

        def support_gap(population):
            if population == "observable":
                return None  # Preflight established support on these exact rows.
            return self.active.gap() if population == "active" else self.paired.gap()

        coverage = _input_coverage(self.total, self.available)
        return _output_result(coverage, self.expected, self.produced, self.produced,
                              self.max_nan, "time_series", self.stats.result, support_gap)


def evaluate(frame, max_nan=0.3, min_assets=5, min_periods=5, *, evaluation_mode, inputs=None):
    """A frame without factor output measures the best coverage its native inputs allow."""
    if evaluation_mode not in MODES:
        raise ValueError("Unknown factor evaluation mode")
    if evaluation_mode == "time_series":
        score = TimeSeriesScore(max_nan, inputs)
        if "factor" in frame:
            score.update(frame)
            return score.finish()
        score.update_inputs(frame)
        return score.input_failure() or {"coverage": _input_coverage(score.total, score.available)}
    labeled = frame.instrument.notna() & frame.target.notna()
    observable = labeled & frame.inputEligible if "inputEligible" in frame else labeled
    coverage = _input_coverage(int(labeled.sum()), int(observable.sum()))
    if "factor" not in frame:
        gap = _support_gap(frame.loc[observable], evaluation_mode, min_assets, min_periods)
        raw_gap = _support_gap(frame.loc[labeled], evaluation_mode, min_assets, min_periods) if gap else None
        return _input_failure(coverage, raw_gap or gap, evaluation_mode, None if raw_gap else inputs) or {"coverage": coverage}
    active = observable & ~frame.abstain if "abstain" in frame else observable
    scored = active & frame.factor.notna()
    paired = scored & labeled

    def measure(coverage):
        columns = ["ts", "instrument", "target", "factor"]
        if "bar_type" in frame:
            columns.append("bar_type")
        rows = decision_rows(frame.loc[paired, columns], ["factor"])
        return grouped_scores(rows, coverage, evaluation_mode, ["factor"], min_assets, min_periods)

    def support_gap(population):
        mask = {"paired": paired, "active": active, "observable": observable}[population]
        return _support_gap(frame.loc[mask & labeled], evaluation_mode, min_assets, min_periods)

    return _output_result(coverage, int(active.sum()), int(scored.sum()), int(paired.sum()), max_nan,
                          evaluation_mode, measure, support_gap)


def decision_rows(frame, columns):
    """One instrument vote per decision, retaining the label index for delayed targets."""
    keys = ["ts", "instrument"]
    duplicates = frame.duplicated(keys)
    if not duplicates.any():
        return frame
    aggregation = dict.fromkeys([*columns, "target"], "mean")
    for outcome in ("askToBidTarget", "midpointTarget"):
        if outcome in frame:
            aggregation[outcome] = "mean"
    if "targetTs" in frame:
        aggregation["targetTs"] = "max"
    merged = frame.groupby(keys, sort=False, as_index=False).agg(aggregation)
    merged.index = frame.index[~duplicates]
    merged.attrs = frame.attrs
    return merged


def _decision_groups(frame, columns, minimum, ranks, on_group):
    """Batch decisions of equal width, then restore chronological order for time support."""
    if not frame.ts.is_monotonic_increasing:
        frame = frame.sort_values("ts", kind="stable")
    times = frame.ts.to_numpy()
    start = 0
    while start < len(frame):
        stop = min(start + BATCH_ROWS, len(frame))
        if stop < len(frame):
            stop = times.searchsorted(times[stop - 1], side="right")
        batch = frame.iloc[start:stop]
        start = stop
        data = batch[[*columns, "target"]].to_numpy(dtype=float, copy=False)
        ts = batch.ts.to_numpy()
        ranked = pd.DataFrame(data, copy=False).groupby(ts, sort=False).rank().to_numpy()
        edges = np.r_[0, np.flatnonzero(ts[1:] != ts[:-1]) + 1, len(ts)]
        sizes = np.diff(edges)
        starts = edges[:-1]
        invalid = ~np.isfinite(data).all(axis=1)
        flat = np.minimum.reduceat(data, starts) == np.maximum.reduceat(data, starts)
        constant = (sizes >= minimum) & flat[:, :-1].any(axis=1)
        valid = (sizes >= minimum) & ~flat.any(axis=1) & ~np.logical_or.reduceat(invalid, starts)
        stats = [None] * len(sizes)
        for size in np.unique(sizes[valid]):
            indices = np.flatnonzero(valid & (sizes == size))
            rows = starts[indices, None] + np.arange(size)
            measures = _statistics(data[rows].transpose(1, 2, 0), ranked[rows].transpose(1, 2, 0))
            for i, item in zip(indices, measures):
                stats[i] = item
                if item is None:
                    valid[i] = False
        if on_group is None:
            identity = _Ranks.identities(batch)
            for i in np.flatnonzero(valid):
                rows = slice(edges[i], edges[i + 1])
                ranks.update(ranked[rows, 0], identity[rows])
        elif valid.any():
            selected = np.repeat(valid, sizes)
            on_group(batch.loc[selected], ranked[selected])
        yield int(constant.sum()), [(ts[starts[i]], sizes[i], stats[i]) for i in np.flatnonzero(valid)]


def grouped_scores(eligible, coverage, evaluation_mode, columns, min_assets=5, min_periods=5, on_group=None):
    """Report each viable stream or chronological batch of decisions to on_group."""
    if evaluation_mode == "time_series":
        stats = _TimeSeriesStats(columns)
        stats.update(eligible, on_group)
        return stats.result(coverage)
    if evaluation_mode != "cross_sectional":
        raise ValueError("Unknown factor evaluation mode")
    horizon = 1 if eligible.attrs.get("labelClock") == "next_release" else eligible.attrs.get("horizonNs", 1)
    periods = []
    independent = []
    next_start = None
    samples = 0
    ranks = _Ranks()
    constant = 0
    for count, groups in _decision_groups(eligible, columns, min_assets, ranks, on_group):
        constant += count
        for ts, size, stats in groups:
            samples += int(size)
            periods.append(stats)
            if next_start is None or int(ts) >= next_start:
                independent.append(stats)
                next_start = int(ts) + horizon
    mi_periods = sum(period[0][2] is not None for period in periods)
    coverage.update(periods=len(periods), miPeriods=mi_periods, samples=samples, constantDecisions=constant, **ranks.summary(),
                    independentBlocks=len(independent), sufficientSupport=len(independent) >= min_periods)
    if len(periods) < min_periods:
        detail = (f"The signal is constant at {constant} decisions. " if constant else "") + (
            f"{len(periods)} decisions have {min_assets} instruments and varying returns and signals. Need {min_periods}.")
        return {"failure": "INSUFFICIENT_CROSS_SECTIONS", "detail": detail, "coverage": coverage}
    scores = {}
    for i, column in enumerate(columns):
        ic, rank_ic, mi = zip(*(period[i] for period in periods))
        scores[column] = {"ic": float(np.mean(ic)), "rank_ic": float(np.mean(rank_ic)),
                          "icir": _ir(ic), "rank_icir": _ir(rank_ic),
                          "mi": float(np.mean([v for v in mi if v is not None])) if mi_periods >= min_periods else None}
    supported = {k: _majority(_direction(period[i]) for period in independent) for i, k in enumerate(columns)}
    selection = {"selectionScores": scores} if coverage["sufficientSupport"] else {}
    return {"scores": scores, **selection, "coverage": coverage, "supportedDirections": supported}

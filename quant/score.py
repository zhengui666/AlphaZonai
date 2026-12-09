"""Predictive statistics on native series and point-in-time quote panels."""
import numpy as np
import pandas as pd

MIN_PAIRS = 5
MIN_MI_PAIRS = 16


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


def decision_frames(frame, quotes, start_ns, end_exclusive_ns, horizon,
                    decision_interval_seconds, max_quote_age_seconds, *, bar_streams=False):
    """Map UTC decisions into the receipt-ordered native frame and price their horizons."""
    interval = decision_interval_seconds * 1_000_000_000
    max_age = interval if max_quote_age_seconds is None else max_quote_age_seconds * 1_000_000_000
    if interval <= 0 or max_age <= 0:
        raise ValueError("Decision interval and quote age must be positive")
    horizon_ns = horizon * 60_000_000_000
    keys = ["instrument", "bar_type"] if bar_streams else ["instrument"]
    columns = ["ts", *keys, "source_row", "quote_ts", "quote_bid", "quote_ask", "quote_mid", "target"]
    parts = []
    native = {}
    for key, rows in frame.groupby(keys, sort=False, observed=True).indices.items():
        series = dict(zip(keys, key if bar_streams else (key,)))
        native.setdefault(series["instrument"], []).append((series, rows))
    native_ts = frame.ts.to_numpy(dtype=np.int64)
    for asset, book in quotes.groupby("instrument", sort=False):
        streams = native.get(asset)
        if not streams:
            continue
        book = book.sort_values("ts", kind="stable")
        received = book.ts.to_numpy(dtype=np.int64)
        quote_ts = book.quote_ts.to_numpy(dtype=np.int64) if "quote_ts" in book else received
        exchange = book.ts_event.to_numpy(dtype=np.int64)
        bid = book.bid_price.to_numpy(dtype=float)
        ask = book.ask_price.to_numpy(dtype=float)
        mid = bid / 2 + ask / 2
        valid = np.isfinite(mid) & (bid > 0) & (ask >= bid)

        def asof(times):
            # The clock starts at or after the first receipt. Last arrival wins ties.
            at = received.searchsorted(times, side="right") - 1
            age = times - exchange[at]
            fresh = valid[at] & (age >= 0) & (age <= max_age) & (times - received[at] <= max_age)
            return at, fresh

        for series, rows in streams:
            event_times = native_ts[rows]
            decisions = _decision_clock(received, max(start_ns, int(event_times[0])),
                                        end_exclusive_ns, interval, max_age)
            at, fresh = asof(decisions)
            decisions, at = decisions[fresh], at[fresh]
            if not len(decisions):
                continue
            source = rows[event_times.searchsorted(decisions, side="right") - 1]
            targets = np.full(len(decisions), np.nan)
            within = np.flatnonzero(decisions < end_exclusive_ns - horizon_ns)
            if len(within):
                later, fresh = asof(decisions[within] + horizon_ns)
                updated = fresh & (received[later] > decisions[within])
                selected = within[updated]
                targets[selected] = mid[later[updated]] / mid[at[selected]] - 1
            parts.append(pd.DataFrame({"ts": decisions, **series, "source_row": source,
                                       "quote_ts": quote_ts[at], "quote_bid": bid[at], "quote_ask": ask[at],
                                       "quote_mid": mid[at], "target": targets}))
    panel = (pd.concat(parts, ignore_index=True).sort_values(["ts", *keys], ignore_index=True)
             if parts else pd.DataFrame(columns=columns))
    labels = panel[["ts", *keys, "target"]]
    labels.attrs["horizonNs"] = horizon_ns
    return panel.drop(columns="target"), labels


def _statistics(group, minimum=MIN_PAIRS, min_distinct=3, with_mi=True, column="factor"):
    x, y = group[column], group.target
    size = len(group)
    if size < minimum or x.min() == x.max() or y.min() == y.max() or (min_distinct > 2 and x.nunique() < min_distinct):
        return None
    rx, ry = x.rank(method="average"), y.rank(method="average")
    mi = None
    if with_mi and size >= MIN_MI_PAIRS:
        bins = min(8, int(np.sqrt(size)))
        ix = ((rx - 1) * bins / size).to_numpy(dtype=int)
        iy = ((ry - 1) * bins / size).to_numpy(dtype=int)
        hist = np.bincount(ix * bins + iy, minlength=bins * bins).reshape(bins, bins)
        p = hist / size
        indep = p.sum(axis=1)[:, None] * p.sum(axis=0)[None, :]
        mask = p > 0
        raw = (p[mask] * np.log(p[mask] / indep[mask])).sum()
        dof = (np.count_nonzero(hist.sum(axis=1)) - 1) * (np.count_nonzero(hist.sum(axis=0)) - 1)
        mi = float(max(0, raw - dof / (2 * size)))
    with np.errstate(over="ignore", invalid="ignore", divide="ignore", under="ignore"):
        ic = x.corr(y)
        if not np.isfinite(ic):
            ic = (x / x.abs().max()).corr(y / y.abs().max())
    if not np.isfinite(ic):
        return None
    return float(ic), float(rx.corr(ry)), mi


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


def _support_gap(frame, mode, min_assets, min_periods):
    if mode == "time_series":
        support = _SeriesSupport()
        support.update(frame)
        return support.gap()
    if frame.empty:
        return "No eligible rows have an instrument and a forward return at the configured horizon."
    minimum = min_assets if mode else max(min_assets, MIN_MI_PAIRS)
    decisions = frame.groupby("ts", sort=False)
    periods = int(((decisions.instrument.nunique() >= minimum) & (decisions.target.min() < decisions.target.max())).sum())
    if periods < min_periods:
        return f"Only {periods} decisions have {minimum} eligible instruments and varying returns. At least {min_periods} decisions are required."
    return None


class _TimeSeriesStats:
    """Each update receives whole native series. Only scalar statistics survive the call."""

    def __init__(self, columns):
        self.columns = columns
        self.by_series = {column: [] for column in columns}
        self.votes = {column: {} for column in columns}
        self.samples = 0
        self.windows = 0
        self.independent = 0

    def update(self, frame, on_group=None):
        horizon = frame.attrs.get("horizonNs", 1)
        for _, group in _series(frame):
            if not group.ts.is_monotonic_increasing:
                group = group.sort_values("ts", kind="stable")
            stats = [_statistics(group, min_distinct=2, column=column) for column in self.columns]
            if any(result is None for result in stats):
                continue
            if on_group is not None:
                on_group(group)
            size = len(group)
            times = group.ts.to_numpy()
            cuts = np.linspace(0, size, min(5, size // MIN_PAIRS) + 1, dtype=int)[1:-1]
            # Keep events received together in one chronological block.
            edges = np.unique(np.r_[0, times.searchsorted(times[cuts]), size])
            valid = []
            next_start = None
            independent_series = []
            for a, b in zip(edges, edges[1:]):
                block = group.iloc[a:b]
                measures = stats if len(edges) == 2 else [
                    _statistics(block, min_distinct=2, with_mi=False, column=column) for column in self.columns]
                if all(measure is not None for measure in measures):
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
            for i, column in enumerate(self.columns):
                if len(independent_series) >= 2:
                    vote = _majority(_direction(block[i]) for block in independent_series)
                    self.votes[column].setdefault(instrument, []).append(vote)
                self.by_series[column].append({"instrument": instrument, "ic": stats[i][0],
                                               "rank_ic": stats[i][1], "mi": stats[i][2],
                                               "icir": irs[0][i] if None not in irs[0] else None,
                                               "rank_icir": irs[1][i] if None not in irs[1] else None})
            self.samples += size
            self.windows += len(valid)

    def result(self, coverage):
        first = self.by_series[self.columns[0]]
        coverage.update(instruments=len({s["instrument"] for s in first}), series=len(first),
                        samples=self.samples, irWindows=self.windows, independentBlocks=self.independent,
                        sufficientSupport=self.independent >= 2)
        if not first:
            return {"failure": "INSUFFICIENT_TIME_SERIES", "coverage": coverage}
        # Equal weight per instrument, including when it has multiple native bar streams.
        scores = {}
        for column, series in self.by_series.items():
            means = pd.DataFrame(series).set_index("instrument").astype(float).groupby(level=0).mean().mean()
            scores[column] = {k: float(v) if np.isfinite(v) else None for k, v in means.items()}
        supported = {k: _majority(_majority(streams) for streams in instruments.values())
                     for k, instruments in self.votes.items()}
        return {"scores": scores, "coverage": coverage, "supportedDirections": supported}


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
    if not total and evaluation_mode is None:
        return {"failure": "MISSING_VALUES", "detail": "There are no factor observations.", "coverage": coverage}
    if missing_rate is None or missing_rate <= max_nan:
        result = measure(coverage)
        if "scores" in result:
            result["scores"] = result["scores"]["factor"]
            coverage["supportedDirection"] = result.pop("supportedDirections")["factor"]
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
            self.observable.update(frame, observable)
        return observable

    def input_failure(self):
        return _input_failure(_input_coverage(self.total, self.available), self.observable.gap(), "time_series", self.inputs)

    def update(self, frame, *, track_inputs=True):
        observable = self.update_inputs(frame, track_inputs=track_inputs)
        active = observable & ~frame.abstain if "abstain" in frame else observable
        paired = active & frame.factor.notna()
        self.expected += int(active.sum())
        self.produced += int(paired.sum())
        self.active.update(frame, active)
        # Input has exactly one complete instrument. Rank and divide each complete
        # bar stream into its chronological IR windows only after applying its mask.
        eligible = frame.loc[paired]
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


def evaluate(frame, max_nan=0.3, min_assets=5, min_periods=5, evaluation_mode=None, inputs=None):
    """A frame without factor output measures the best coverage its native inputs allow."""
    if evaluation_mode not in (None, "time_series", "cross_sectional"):
        raise ValueError("Unknown factor evaluation mode")
    labeled = frame.instrument.notna() & frame.target.notna()
    # A saved run without a mode counts unlabeled rows in its output denominator.
    in_scope = labeled if evaluation_mode else pd.Series(True, index=frame.index)
    observable = in_scope & frame.inputEligible if "inputEligible" in frame else in_scope
    coverage = _input_coverage(int(in_scope.sum()), int(observable.sum()))
    if "factor" not in frame:
        gap = _support_gap(frame.loc[observable & labeled], evaluation_mode, min_assets, min_periods)
        return _input_failure(coverage, gap, evaluation_mode, inputs) or {"coverage": coverage}
    active = observable & ~frame.abstain if "abstain" in frame else observable
    scored = active & frame.factor.notna()
    paired = scored & labeled

    def measure(coverage):
        columns = ["ts", "instrument", "target", "factor"]
        if "bar_type" in frame:
            columns.append("bar_type")
        return grouped_scores(frame.loc[paired, columns], coverage, evaluation_mode, ["factor"], min_assets, min_periods)

    def support_gap(population):
        mask = {"paired": paired, "active": active, "observable": observable}[population]
        return _support_gap(frame.loc[mask & labeled], evaluation_mode, min_assets, min_periods)

    return _output_result(coverage, int(active.sum()), int(scored.sum()), int(paired.sum()), max_nan,
                          evaluation_mode, measure, support_gap)


def grouped_scores(eligible, coverage, evaluation_mode, columns, min_assets=5, min_periods=5, on_group=None):
    """Score every column over the same viable native streams/blocks or decisions."""
    if evaluation_mode == "time_series":
        stats = _TimeSeriesStats(columns)
        stats.update(eligible, on_group)
        return stats.result(coverage)
    horizon = eligible.attrs.get("horizonNs", 1)
    if eligible.duplicated(["ts", "instrument"]).any():
        eligible = eligible.groupby(["ts", "instrument"], sort=False, as_index=False)[[*columns, "target"]].mean()
    periods = []
    independent = []
    next_start = None
    samples = 0
    for ts, group in eligible.groupby("ts", sort=True):
        stats = [_statistics(group, minimum=min_assets, column=column) for column in columns]
        if all(result is not None for result in stats):
            if on_group is not None:
                on_group(group)
            samples += len(group)
            periods.append(stats)
            if next_start is None or int(ts) >= next_start:
                independent.append(stats)
                next_start = int(ts) + horizon
    mi_periods = sum(period[0][2] is not None for period in periods)
    coverage.update(periods=len(periods), miPeriods=mi_periods, samples=samples,
                    independentBlocks=len(independent), sufficientSupport=len(independent) >= min_periods)
    if len(periods) < min_periods or (evaluation_mode is None and mi_periods < min_periods):
        return {"failure": "INSUFFICIENT_CROSS_SECTIONS", "coverage": coverage}
    scores = {}
    for i, column in enumerate(columns):
        ic, rank_ic, mi = zip(*(period[i] for period in periods))
        scores[column] = {"ic": float(np.mean(ic)), "rank_ic": float(np.mean(rank_ic)),
                          "icir": _ir(ic), "rank_icir": _ir(rank_ic),
                          "mi": float(np.mean([v for v in mi if v is not None])) if mi_periods >= min_periods else None}
    supported = {k: _majority(_direction(period[i]) for period in independent) for i, k in enumerate(columns)}
    return {"scores": scores, "coverage": coverage, "supportedDirections": supported}

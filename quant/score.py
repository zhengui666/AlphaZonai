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
                    decision_interval_seconds, max_quote_age_seconds):
    """Map UTC decisions into the receipt-ordered native frame and price their horizons."""
    interval = decision_interval_seconds * 1_000_000_000
    max_age = interval if max_quote_age_seconds is None else max_quote_age_seconds * 1_000_000_000
    if interval <= 0 or max_age <= 0:
        raise ValueError("Decision interval and quote age must be positive")
    horizon_ns = horizon * 60_000_000_000
    columns = ["ts", "instrument", "source_row", "quote_ts", "quote_bid", "quote_ask", "quote_mid", "target"]
    parts = []
    native = frame.groupby("instrument", sort=False).indices
    native_ts = frame.ts.to_numpy(dtype=np.int64)
    for asset, book in quotes.groupby("instrument", sort=False):
        rows = native.get(asset)
        if rows is None:
            continue
        book = book.sort_values("ts", kind="stable")
        received = book.ts.to_numpy(dtype=np.int64)
        exchange = book.ts_event.to_numpy(dtype=np.int64)
        bid = book.bid_price.to_numpy(dtype=float)
        ask = book.ask_price.to_numpy(dtype=float)
        mid = bid / 2 + ask / 2
        valid = np.isfinite(mid) & (bid > 0) & (ask >= bid)
        event_times = native_ts[rows]
        decisions = _decision_clock(received, max(start_ns, int(event_times[0])),
                                    end_exclusive_ns, interval, max_age)

        def asof(times):
            # The clock starts at or after the first receipt. Last arrival wins ties.
            at = received.searchsorted(times, side="right") - 1
            age = times - exchange[at]
            fresh = valid[at] & (age >= 0) & (age <= max_age) & (times - received[at] <= max_age)
            return at, fresh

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
        parts.append(pd.DataFrame({"ts": decisions, "instrument": asset, "source_row": source,
                                   "quote_ts": received[at], "quote_bid": bid[at], "quote_ask": ask[at],
                                   "quote_mid": mid[at], "target": targets}))
    panel = (pd.concat(parts, ignore_index=True).sort_values(["ts", "instrument"], ignore_index=True)
             if parts else pd.DataFrame(columns=columns))
    return panel.drop(columns="target"), panel[["ts", "instrument", "target"]]


def _statistics(group, minimum=MIN_PAIRS, min_distinct=3, with_mi=True):
    x, y = group.factor, group.target
    size = len(group)
    if size < minimum or x.nunique() < min_distinct or y.nunique() < 2:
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
    return float(x.corr(y)), float(rx.corr(ry)), mi


def _ir(values):
    if len(values) >= 2:
        sd = np.std(values, ddof=1)
        if sd > 1e-12:
            return float(np.mean(values) / sd)
    return None


def _series(frame):
    keys = ["instrument", "bar_type"] if "bar_type" in frame else ["instrument"]
    return frame.groupby(keys, sort=False)


def _support_gap(frame, mode, min_assets, min_periods):
    paired = frame.dropna(subset=["instrument", "target"])
    if paired.empty:
        return "No eligible rows have an instrument and a forward return at the configured horizon."
    if mode == "time_series":
        streams = _series(paired)
        sizes = streams.size()
        longest = max(sizes, default=0)
        if longest < MIN_PAIRS:
            return f"The longest eligible native series has {longest} labeled rows and needs {MIN_PAIRS}."
        if not ((sizes >= MIN_PAIRS) & (streams.target.nunique() >= 2)).any():
            return "Every adequately populated native series has constant forward returns."
    else:
        minimum = min_assets if mode else max(min_assets, MIN_MI_PAIRS)
        decisions = paired.groupby("ts", sort=False)
        periods = int(((decisions.instrument.nunique() >= minimum) & (decisions.target.nunique() >= 2)).sum())
        if periods < min_periods:
            return f"Only {periods} decisions have {minimum} eligible instruments and varying returns. At least {min_periods} decisions are required."
    return None


def _time_series(frame, coverage):
    by_series = []
    samples = windows = 0
    for _, group in _series(frame):
        group = group.sort_values("ts", kind="stable")
        stats = _statistics(group, min_distinct=2)
        if stats is None:
            continue
        size = len(group)
        times = group.ts.to_numpy()
        cuts = np.linspace(0, size, min(5, size // MIN_PAIRS) + 1, dtype=int)[1:-1]
        # Keep events received together in one chronological block.
        edges = np.unique(np.r_[0, times.searchsorted(times[cuts]), size])
        blocks = [_statistics(group.iloc[a:b], min_distinct=2, with_mi=False) for a, b in zip(edges, edges[1:])]
        valid = [block for block in blocks if block is not None]
        by_series.append({"instrument": group.instrument.iloc[0], "ic": stats[0], "rank_ic": stats[1],
                          "icir": _ir([block[0] for block in valid]),
                          "rank_icir": _ir([block[1] for block in valid]), "mi": stats[2]})
        samples += size
        windows += len(valid)
    coverage.update(instruments=len({s["instrument"] for s in by_series}), series=len(by_series),
                    samples=samples, irWindows=windows)
    if not by_series:
        return {"failure": "INSUFFICIENT_TIME_SERIES", "coverage": coverage}
    # Equal weight per instrument, including when it has multiple native bar streams.
    means = pd.DataFrame(by_series).set_index("instrument").astype(float).groupby(level=0).mean().mean()
    return {"scores": {k: float(v) if np.isfinite(v) else None for k, v in means.items()}, "coverage": coverage}


def evaluate(frame, max_nan=0.3, min_assets=5, min_periods=5, evaluation_mode=None, inputs=None):
    """A frame without factor output measures the best coverage its native inputs allow."""
    if evaluation_mode not in (None, "time_series", "cross_sectional"):
        raise ValueError("Unknown factor evaluation mode")
    # A saved run without a mode keeps its original event-time cross-sections.
    sample = frame if evaluation_mode is None else frame.dropna(subset=["instrument", "target"])
    total = len(sample)
    observable = sample.get("inputEligible", pd.Series(True, index=sample.index))
    available = int(observable.sum())
    unavailable = total - available
    coverage = {"scoringRows": total, "inputUnavailable": unavailable, "eligibleRows": available,
                "abstained": None, "outputMissing": None, "scoredRows": 0, "missing": None}
    unsupported = "INSUFFICIENT_TIME_SERIES" if evaluation_mode == "time_series" else "INSUFFICIENT_CROSS_SECTIONS"
    if total and unavailable / total > max_nan:
        detail = (f"Only {available} of {total} scoring rows meet the native input requirements {inputs}. "
                  f"At least {1-max_nan:.2%} must be observable. Select data that supply these inputs.")
        return {"failure": "INSUFFICIENT_INPUT_COVERAGE", "detail": detail, "coverage": coverage}
    if "factor" not in sample:
        gap = _support_gap(sample.loc[observable], evaluation_mode, min_assets, min_periods)
        if gap:
            if inputs:
                return {"failure": "INSUFFICIENT_INPUT_COVERAGE",
                        "detail": f"{gap} Select data that supply the declared inputs {inputs}.", "coverage": coverage}
            coverage.update({"instruments": 0, "series": 0, "samples": 0, "irWindows": 0}
                            if evaluation_mode == "time_series" else {"periods": 0, "miPeriods": 0, "samples": 0})
            return {"failure": unsupported, "detail": gap, "coverage": coverage}
        return {"coverage": coverage}
    abstaining = observable & sample.get("abstain", False)
    scored = observable & ~abstaining & sample.factor.notna()
    abstained, produced = int(abstaining.sum()), int(scored.sum())
    absent = (total - produced) / total if total else None
    paired = scored & sample.instrument.notna() & sample.target.notna()
    coverage.update(abstained=abstained, outputMissing=available-abstained-produced,
                    scoredRows=int(paired.sum()), missing=absent)
    if total and (unavailable + abstained) / total > max_nan:
        detail = (f"{abstained} of {available} eligible rows intentionally abstained. At most "
                  f"{available-abstained} of {total} scoring rows can produce a signal. "
                  f"Required coverage is {1-max_nan:.2%}.")
        return {"failure": "INSUFFICIENT_SIGNAL_COVERAGE", "detail": detail, "coverage": coverage}
    if absent is None and evaluation_mode is None:
        return {"failure": "MISSING_VALUES", "detail": "There are no factor observations.", "coverage": coverage}
    if absent is None or absent <= max_nan:
        eligible = sample.loc[paired]
        result = (_time_series(eligible, coverage) if evaluation_mode == "time_series" else
                  _cross_sectional(eligible, coverage, min_assets, min_periods, evaluation_mode))
        if "failure" not in result or not (abstained or coverage["outputMissing"]):
            return result
        gap = _support_gap(eligible, evaluation_mode, min_assets, min_periods)
        if not gap:
            return result
        detail = f"{coverage['outputMissing']} eligible rows lack an output. {gap}"
    else:
        detail = (f"{total-produced} missing values in {total} rows ({absent:.2%}). "
                  f"The allowed fraction is {max_nan:.2%}. {coverage['outputMissing']} eligible rows lack an output.")
    # Repair missing outputs only when filling those particular rows could support a score.
    gap = _support_gap(sample.loc[observable & ~abstaining], evaluation_mode, min_assets, min_periods)
    if gap:
        if abstained and not _support_gap(sample.loc[observable], evaluation_mode, min_assets, min_periods):
            return {"failure": "INSUFFICIENT_SIGNAL_COVERAGE",
                    "detail": f"The factor abstained on {abstained} eligible rows. {gap}", "coverage": coverage}
        return {"failure": unsupported, "detail": gap, "coverage": coverage}
    return {"failure": "MISSING_VALUES", "detail": detail, "coverage": coverage}


def _cross_sectional(eligible, coverage, min_assets, min_periods, evaluation_mode):
    if eligible.duplicated(["ts", "instrument"]).any():
        eligible = eligible.groupby(["ts", "instrument"], sort=False, as_index=False)[["factor", "target"]].mean()
    ic, rank_ic, mi = [], [], []
    samples = 0
    for _, group in eligible.groupby("ts", sort=False):
        stats = _statistics(group, minimum=min_assets)
        if stats is not None:
            samples += len(group)
            ic.append(stats[0])
            rank_ic.append(stats[1])
            if stats[2] is not None:
                mi.append(stats[2])
    coverage.update(periods=len(ic), miPeriods=len(mi), samples=samples)
    if len(ic) < min_periods or (evaluation_mode is None and len(mi) < min_periods):
        return {"failure": "INSUFFICIENT_CROSS_SECTIONS", "coverage": coverage}
    scores = {"ic": float(np.mean(ic)), "rank_ic": float(np.mean(rank_ic)), "icir": _ir(ic),
              "rank_icir": _ir(rank_ic), "mi": float(np.mean(mi)) if len(mi) >= min_periods else None}
    return {"scores": scores, "coverage": coverage}

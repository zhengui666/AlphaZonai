"""Predictive statistics on native series and point-in-time quote panels."""
import numpy as np
import pandas as pd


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


def _statistics(group, minimum=5, min_distinct=3, with_mi=True):
    x, y = group.factor, group.target
    size = len(group)
    if size < minimum or x.nunique() < min_distinct or y.nunique() < 2:
        return None
    rx, ry = x.rank(method="average"), y.rank(method="average")
    mi = None
    if with_mi and size >= 16:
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


def _time_series(frame, missing):
    keys = ["instrument", "bar_type"] if "bar_type" in frame else ["instrument"]
    by_series = []
    samples = windows = 0
    for _, group in frame.groupby(keys, sort=False):
        group = group.sort_values("ts", kind="stable")
        stats = _statistics(group, min_distinct=2)
        if stats is None:
            continue
        size = len(group)
        times = group.ts.to_numpy()
        cuts = np.linspace(0, size, min(5, size // 5) + 1, dtype=int)[1:-1]
        # Keep events received together in one chronological block.
        edges = np.unique(np.r_[0, times.searchsorted(times[cuts]), size])
        blocks = [_statistics(group.iloc[a:b], min_distinct=2, with_mi=False) for a, b in zip(edges, edges[1:])]
        valid = [block for block in blocks if block is not None]
        by_series.append({"instrument": group.instrument.iloc[0], "ic": stats[0], "rank_ic": stats[1],
                          "icir": _ir([block[0] for block in valid]),
                          "rank_icir": _ir([block[1] for block in valid]), "mi": stats[2]})
        samples += size
        windows += len(valid)
    coverage = {"instruments": len({s["instrument"] for s in by_series}), "series": len(by_series),
                "samples": samples, "irWindows": windows, "missing": missing}
    if not by_series:
        return {"failure": "INSUFFICIENT_TIME_SERIES", "coverage": coverage}
    # Equal weight per instrument, including when it has multiple native bar streams.
    means = pd.DataFrame(by_series).set_index("instrument").astype(float).groupby(level=0).mean().mean()
    return {"scores": {k: float(v) if np.isfinite(v) else None for k, v in means.items()}, "coverage": coverage}


def evaluate(frame, max_nan=0.3, min_assets=5, min_periods=5, evaluation_mode=None):
    if evaluation_mode not in (None, "time_series", "cross_sectional"):
        raise ValueError("Unknown factor evaluation mode")
    # A saved run without a mode keeps its original event-time cross-sections.
    sample = frame if evaluation_mode is None else frame.dropna(subset=["instrument", "target"])
    missing = sample.factor.isna()
    absent = float(missing.mean()) if len(sample) else None
    if (absent is None and evaluation_mode is None) or (absent is not None and absent > max_nan):
        detail = (f"The factor returned {missing.sum()} missing values in {len(sample)} rows "
                  f"({absent:.2%}). The allowed fraction is {max_nan:.2%}." if len(sample) else "There are no factor observations.")
        return {"failure": "MISSING_VALUES", "detail": detail, "coverage": {"missing": absent}}
    eligible = sample.dropna(subset=["instrument", "factor", "target"])
    if evaluation_mode == "time_series":
        return _time_series(eligible, absent)
    if eligible.duplicated(["ts", "instrument"]).any():
        eligible = eligible.groupby(["ts", "instrument"], sort=False, as_index=False)[["factor", "target"]].mean()
    ic, rank_ic, mi = [], [], []
    for _, group in eligible.groupby("ts", sort=False):
        stats = _statistics(group, minimum=min_assets)
        if stats is not None:
            ic.append(stats[0])
            rank_ic.append(stats[1])
            if stats[2] is not None:
                mi.append(stats[2])
    coverage = {"periods": len(ic), "miPeriods": len(mi), "missing": absent}
    if len(ic) < min_periods or (evaluation_mode is None and len(mi) < min_periods):
        return {"failure": "INSUFFICIENT_CROSS_SECTIONS", "coverage": coverage}
    scores = {"ic": float(np.mean(ic)), "rank_ic": float(np.mean(rank_ic)), "icir": _ir(ic),
              "rank_icir": _ir(rank_ic), "mi": float(np.mean(mi)) if len(mi) >= min_periods else None}
    return {"scores": scores, "coverage": coverage}

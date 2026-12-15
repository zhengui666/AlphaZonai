"""Matched rank statistics shared by the benchmark and offline diagnostics."""
import numpy as np
import pandas as pd

from score import MIN_PAIRS
from snapshot_blocks import BATCH_ROWS

MINUTE = 60_000_000_000
DAY = 1440 * MINUTE


def streams(labels):
    return [labels[k] for k in ("instrument", "bar_type") if k in labels]


def typical_step_ns(labels):
    steps = labels.ts.astype("Int64").groupby(streams(labels), sort=False).diff()
    positive = steps[steps > 0]
    return int(positive.median()) if not positive.empty else None


def shifted_ns(labels, values, delay):
    """Match an exact receipt/decision time inside a native stream. Last receipt wins ties."""
    keys = streams(labels)
    index = pd.MultiIndex.from_arrays([*keys, labels.ts])
    at = pd.MultiIndex.from_arrays([*keys, labels.ts + delay])
    # Keep nullable nanosecond fields exact when unmatched timestamps introduce gaps.
    source = values.set_axis(index)
    return source[~index.duplicated(keep="last")].reindex(at).set_axis(labels.index)


def _rank_block(frame, ids, pairs):
    grouped = frame.groupby(ids)
    # Average ranks sum to n(n+1)/2, including ties.
    z = grouped.rank().sub((grouped.transform("size") + 1) / 2, axis=0)
    ss = (z * z).groupby(ids).sum()
    result = {}
    for name, (a, b) in pairs.items():
        cross = (z[a] * z[b]).groupby(ids).sum()
        result[name] = cross / np.sqrt(ss[a] * ss[b])
    return pd.DataFrame(result)


def groups(frame, keys, pairs):
    """Common rows and varying groups for every pair, including delayed labels."""
    frame = frame.replace([np.inf, -np.inf], np.nan).dropna()
    grouped = frame.groupby(keys, sort=False, observed=True)
    counts = grouped.size()
    ids = grouped.ngroup().to_numpy()
    if len(frame) > BATCH_ROWS:
        # Bound the temporary rank matrices without cutting a decision or native stream.
        stops = counts.cumsum().to_numpy()
        cuts = stops[np.flatnonzero(np.diff(stops // BATCH_ROWS))]
        parts = np.split(np.argsort(ids, kind="stable"), cuts)
        stats = pd.concat(_rank_block(frame.iloc[rows], ids[rows], pairs) for rows in parts)
    else:
        stats = _rank_block(frame, ids, pairs)
    return stats.set_axis(counts.index).loc[counts >= MIN_PAIRS].dropna()


def equal_assets(stats):
    return stats.groupby(level="instrument").mean().mean()


def decision_terms(group, ranks):
    """Decision ranks are integers or half-integers, including across ties."""
    ts = group.ts.to_numpy()
    starts = np.r_[0, np.flatnonzero(ts[1:] != ts[:-1]) + 1]
    counts = np.diff(np.r_[starts, len(ts)])
    size = np.repeat(counts, counts)[:, None]
    centered = ranks - (size + 1) / 2
    ss = np.add.reduceat(centered * centered, starts)
    norm = np.sqrt(ss)
    cross = np.add.reduceat(centered[:, 1:-1] * centered[:, :1], starts)
    rho = cross / norm[:, 1:-1] / norm[:, :1]
    labels = np.add.reduceat(centered[:, :-1] * centered[:, -1:], starts)
    rank_ic = labels / np.sqrt(ss[:, :-1] * ss[:, -1:])
    return size, rho, (ts[starts] // DAY, rank_ic)


def daily_rank_terms(group, ranks):
    """Keep the original ranks, including ties, and partition their dot products by UTC day."""
    center = (len(group) + 1) / 2
    x = ranks[:, :-1] - center
    y = ranks[:, -1] - center
    norm = np.sqrt(np.vecdot(x, x, axis=0) * np.dot(y, y))
    days = group.ts.to_numpy() // DAY
    starts = np.r_[0, np.flatnonzero(np.diff(days)) + 1]
    terms = np.add.reduceat(x * y[:, None], starts, axis=0) / norm
    weights = np.diff(np.r_[starts, len(group)]) / len(group)
    return days[starts], terms - weights[:, None] * terms.sum(axis=0)


def daily_residuals(by_instrument, totals, panel):
    """Native terms are centered within each stream. Panel terms are centered over decisions."""
    days, parts = [], []
    for series in by_instrument.values():
        weight = sum(len(dates) for dates, _ in series) if panel else len(series)
        for dates, terms in series:
            days.extend(dates)
            parts.append((terms - totals if panel else terms) / weight)
    return pd.DataFrame(np.concatenate(parts), index=days).groupby(level=0).sum() / len(by_instrument)


def native_days(frame, labels, pairs):
    day = (labels.ts // DAY).rename("day")
    by_day = groups(frame, [day, *streams(labels)], pairs)
    return by_day.groupby(level=["day", "instrument"]).mean().groupby(level="day").mean()

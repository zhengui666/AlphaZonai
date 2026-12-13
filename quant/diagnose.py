"""Offline diagnostics on a prepared snapshot and one or more research exports."""
import argparse
import itertools
import json
from pathlib import Path

import numpy as np
import pandas as pd

from bridge import score_frame
from factor_plan import MODES
from score import MIN_PAIRS
from score_cache import label_file

MINUTE = 60_000_000_000
DAY = 1440 * MINUTE
DRAWS = 10_000


def groups(frame, keys, pairs):
    """Common rows and varying groups for every pair, including delayed labels."""
    frame = frame.replace([np.inf, -np.inf], np.nan).dropna()
    grouped = frame.groupby(keys, sort=False, observed=True)
    ranks = grouped.rank()
    z = ranks - ranks.groupby(keys, sort=False, observed=True).transform("mean")
    ss = (z * z).groupby(keys, sort=False, observed=True).sum()
    result = {}
    for name, (a, b) in pairs.items():
        cross = (z[a] * z[b]).groupby(keys, sort=False, observed=True).sum()
        result[name] = cross / np.sqrt(ss[a] * ss[b])
    return pd.DataFrame(result).loc[grouped.size() >= MIN_PAIRS].dropna()


def equal_assets(stats):
    return stats.groupby(level="instrument").mean().mean()


def daily_stats(frame, labels, panel, pairs):
    if panel:
        stats = groups(frame, labels.ts, pairs)
        return stats, stats.groupby(stats.index // DAY)
    keys = [labels[k] for k in ("instrument", "bar_type") if k in labels]
    stats = groups(frame, keys, pairs)
    day = (labels.ts // DAY).rename("day")
    by_day = groups(frame, [day, *keys], pairs)
    daily = by_day.groupby(level=["day", "instrument"]).mean().groupby(level="day").mean()
    return stats, daily.groupby(level="day")


def interval(days, counts):
    """Resample whole UTC days and preserve decision weights within each draw."""
    n = len(days)
    if n < 2:
        return None
    samples = np.random.default_rng(42).integers(n, size=(DRAWS, n))
    delta = days.to_numpy()[samples].sum(axis=1) / counts.to_numpy()[samples].sum(axis=1)
    leave = (days.sum() - days) / (counts.sum() - counts)
    return {"mean": float(days.sum() / counts.sum()), "ci95": np.quantile(delta, [.025, .975]).tolist(),
            "leaveOneDayOut": [float(leave.min()), float(leave.max())]}


def family_test(daily):
    """Apply identical signs to all candidates observed on the same dates."""
    daily = daily.sort_index()
    x = daily.loc[:, daily.count() >= 10].dropna(how="all")
    if x.empty:
        return {}
    n = x.count().to_numpy()
    observed = np.abs(x.mean().to_numpy())
    report = {}
    for block in (1, 3, 5):
        totals = x.fillna(0).groupby(np.arange(len(x)) // block).sum().to_numpy()
        k = len(totals)
        exact = block > 1 and 2**k <= DRAWS
        signs = (np.array(list(itertools.product([-1, 1], repeat=k))) if exact
                 else np.random.default_rng(2026).choice([-1, 1], size=(DRAWS, k)))
        draws = np.abs(signs @ totals / n)
        maximum = draws.max(axis=1)
        correction = int(not exact)

        def exceed(null, value):
            return float((correction + (null >= value - 1e-12).sum()) / (len(null) + correction))

        report[str(block)] = {
            "draws": len(draws), "exact": exact, "max95": float(np.quantile(maximum, .95)),
            "candidates": {key: {"days": int(n[j]), "absMean": float(observed[j]),
                                 "p": exceed(draws[:, j], observed[j]), "pMax": exceed(maximum, observed[j])}
                           for j, key in enumerate(x)}}
    return report


def shifted(labels, values, minutes):
    """Match an exact receipt/decision time inside a native stream. Last receipt wins ties."""
    keys = [labels[k] for k in ("instrument", "bar_type") if k in labels]
    index = pd.MultiIndex.from_arrays([*keys, labels.ts])
    at = pd.MultiIndex.from_arrays([*keys, labels.ts + minutes * MINUTE])
    source = pd.Series(values.to_numpy(), index=index)
    return pd.Series(source[~index.duplicated(keep="last")].reindex(at).to_numpy(), index=labels.index)


def clocks(labels, source, current, lag, metadata):
    valid = labels.target.notna()
    ts = labels.ts
    duration = labels.targetTs - ts
    horizon = labels.attrs["horizonNs"]
    keys = [labels[k] for k in ("instrument", "bar_type") if k in labels]
    past = ts.astype("Int64").groupby(keys, sort=False).shift(lag)

    def count(mask):
        return int((valid & mask).sum())

    report = {"valid": int(valid.sum()), "wrongAsset": count(labels.instrument != source.instrument),
              "futureSource": count(source.ts > ts), "sourceOver60s": count(ts - source.ts > MINUTE),
              "nonForward": count(duration <= 0), "shortHorizon": count(duration < horizon),
              "longHorizon": count(duration > horizon), "lagRows": lag, "lagAvailable": count(past.notna()),
              "lagBeyondHorizon": count(ts - past > horizon), "lagCrossDay": count(ts // DAY != past // DAY)}
    if "ts_event" in source:
        report["futureEvent"] = count(source.ts_event > ts)
    if "quote_ts" in current:
        report.update(futureQuote=count(current.quote_ts > ts), quoteOver60s=count(ts - current.quote_ts > MINUTE))
    if metadata:
        report["outsideWindow"] = count((ts < int(metadata["startNs"])) |
                                        (labels.targetTs >= int(metadata["endExclusiveNs"])))
    return report


def controls(labels, source, current, panel, lag):
    if panel and {"bid_size", "ask_size"} <= set(source):
        bid, ask = source.bid_size, source.ask_size
        imbalance = (bid - ask) / (bid + ask).where(bid + ask > 0)
        price = current.quote_mid
        by_asset = imbalance.groupby(labels.instrument, sort=False)
        pressure = imbalance - by_asset.transform(lambda v: v.shift().rolling(lag).mean())
        reversal = 1 - price / price.groupby(labels.instrument, sort=False).shift(lag)
        return {"imbalance": imbalance, "pressure": pressure, "reversalRows": reversal}
    price = current.quote_mid if panel else source[labels.attrs["targetField"]]
    minutes = 5 if panel else 1
    return {f"reversal{minutes}m": 1 - price / shifted(labels, price, -minutes)}


def compare(frame, labels, panel, baselines, delayed=None):
    pairs = {"signal": ("signal", "target")}
    paired_frame = frame.assign(**baselines)
    if delayed is not None:
        paired_frame["delayed"] = delayed
        pairs["delayed"] = ("signal", "delayed")
    for name in baselines:
        pairs[name] = (name, "target")
        if delayed is not None:
            pairs[name + "Delayed"] = (name, "delayed")
        pairs[name + "Correlation"] = ("signal", name)
    paired, paired_days = daily_stats(paired_frame, labels, panel, pairs)
    result = {"pairedRows": int(np.isfinite(paired_frame).all(axis=1).sum()), "pairedGroups": len(paired)}
    if len(paired):
        result["paired"] = (paired.mean() if panel else equal_assets(paired)).to_dict()
        sums = paired_days.sum().sort_index()
        counts = paired_days.size().sort_index()
        result["pairedDays"] = len(sums)
        result["dailyDeltas"] = {
            key: interval(sums[metric] - sums[key], counts)
            for name in baselines for key, metric in ((name, "signal"), (name + "Delayed", "delayed"))
            if key in pairs}
    return result


def diagnose(signal, labels, panel, delayed, baselines):
    frame = pd.DataFrame({"signal": signal, "target": labels.target})
    pairs = {"signal": ("signal", "target")}
    full, days = daily_stats(frame, labels, panel, pairs)
    valid = signal.notna() & labels.target.notna()
    assets = labels.instrument[valid].value_counts()
    dates = (labels.ts[valid] // DAY).value_counts()
    result = {"rows": int(valid.sum()), "assets": len(assets), "days": len(dates), "groups": len(full)}
    if len(full):
        result["rankIC"] = float((full.mean() if panel else equal_assets(full))["signal"])
        largest = assets.index[0]
        without = (groups(frame[labels.instrument != largest], labels.ts, pairs) if panel else
                   full[full.index.get_level_values("instrument") != largest])
        result.update(largestAsset=str(largest), largestAssetShare=float(assets.iloc[0] / valid.sum()),
                      largestDayShare=float(dates.iloc[0] / valid.sum()),
                      withoutLargestAsset=float((without.mean() if panel else equal_assets(without))["signal"])
                      if len(without) else None)
    result.update(compare(frame, labels, panel, baselines, delayed))
    return result, days.mean().signal


def near_duplicates(signals, labels, panel):
    keys = labels.ts if panel else [labels[k] for k in ("instrument", "bar_type") if k in labels]
    for (left, x), (right, y) in itertools.combinations(signals.items(), 2):
        common = (x.notna() & y.notna()).sum()
        union = (x.notna() | y.notna()).sum()
        if not union or common < .8 * union:
            continue
        frame = pd.DataFrame({"x": x, "y": y}).dropna()
        stats = groups(frame, keys, {"rho": ("x", "y")})
        scored = frame.groupby(keys, sort=False).size().reindex(stats.index).sum()
        if scored >= .8 * union:
            rho = float((stats.mean() if panel else equal_assets(stats))["rho"])
            if abs(rho) >= .95:
                yield {"left": left, "right": right, "rho": rho, "overlap": float(scored / union),
                       "groups": len(stats)}


def run(path, exports, mode, lag, delay, metadata):
    panel = mode == "cross_sectional"
    labels = pd.read_parquet(path / label_file(mode))
    horizon = labels.attrs["horizonNs"] // MINUTE
    source = pd.read_parquet(path / "features.parquet")
    current = pd.read_parquet(path / "decisions.parquet") if panel else source
    if panel:
        source = source.iloc[current.source_row.to_numpy()].reset_index(drop=True)
    report = {"mode": mode, "horizonMinutes": horizon, "delayMinutes": delay,
              "clock": clocks(labels, source, current, lag, metadata), "candidates": {}}
    baselines = controls(labels, source, current, panel, lag)
    delayed = shifted(labels, labels.target, delay)
    signals, daily = {}, {}
    for export in exports:
        run = json.loads(export.read_text())
        revisions = {r["revisionId"]: r for r in run["lineage"]}
        scored = {}
        for generation in run["benchmarks"]:
            for candidate in generation["candidates"]:
                direction = candidate.get("direction")
                if direction not in (-1, 1):
                    continue
                rev = revisions[candidate["revisionId"]]
                if rev["evaluationMode"] != mode:
                    continue
                key = f'{export.stem}/{rev["revisionId"]}'
                if key in report["candidates"]:
                    raise ValueError(f"Duplicate export name and revision: {key}")
                result, rows = score_frame(path, rev["code"], .3, mode, rev["inputs"], rows="signals", horizon=horizon)
                if result.get("failure"):
                    report["candidates"][key] = {"failure": result["failure"]}
                    continue
                eligible = rows.get("inputEligible", pd.Series(True, index=rows.index))
                abstain = rows.get("abstain", pd.Series(False, index=rows.index))
                signal = direction * rows.factor.where(eligible & ~abstain)
                signals[key] = signal.where(labels.target.notna())
                summary, daily[key] = diagnose(signal, labels, panel, delayed, baselines)
                scored[candidate["id"]] = key
                parents = [scored[parent] for parent in candidate.get("parents", []) if parent in scored]
                if parents:
                    frame = pd.DataFrame({"signal": signal, "target": labels.target})
                    summary["parents"] = {name: compare(frame, labels, panel, {"parent": signals[name]})
                                          for name in parents}
                if "rankIC" in summary:
                    summary["rawRankIC"] = direction * summary["rankIC"]
                report["candidates"][key] = dict(summary, direction=direction, eligible=int(eligible.sum()),
                                                  abstain=int((eligible & abstain).sum()),
                                                  missing=int((eligible & ~abstain & rows.factor.isna()).sum()))
    report["family"] = family_test(pd.DataFrame(daily))
    report["nearDuplicates"] = list(near_duplicates(signals, labels, panel))
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("exports", type=Path, nargs="+")
    parser.add_argument("--mode", choices=MODES, required=True)
    parser.add_argument("--metadata", type=Path, help="prepare JSON containing startNs and endExclusiveNs")
    parser.add_argument("--lag-rows", type=int, default=3)
    parser.add_argument("--delay-minutes", type=int)
    args = parser.parse_args()
    delay = args.delay_minutes if args.delay_minutes is not None else (5 if args.mode == "cross_sectional" else 1)
    if delay < 1 or args.lag_rows < 1:
        parser.error("lag rows and delay minutes must be positive")
    print(json.dumps(run(args.snapshot, args.exports, args.mode, args.lag_rows, delay,
                         json.loads(args.metadata.read_text()) if args.metadata else None), allow_nan=False))

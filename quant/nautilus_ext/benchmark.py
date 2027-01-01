"""Ex-post benchmark observations from the reporting-only daily bar stream."""
from datetime import date, datetime, time, timedelta
from itertools import groupby
from math import isfinite
from zoneinfo import ZoneInfo

from nautilus_trader.indicators import RateOfChange, RateOfChangeMode
from nautilus_trader.model import Bar, BarType

from .catalog_window import read_data

NY = ZoneInfo("America/New_York")


def benchmark_regimes(path, instrument_id, dates, threshold):
    """Map ISO session dates to their open-to-close return and state, with an inclusive flat band."""
    if isinstance(threshold, bool) or not isfinite(threshold) or threshold < 0:
        raise ValueError("Expected a finite nonnegative benchmark return threshold")
    kind = BarType.from_str(f"{instrument_id}-1-DAY-LAST-EXTERNAL")
    releases = {}
    for day in dates:
        midnight = datetime.combine(date.fromisoformat(day) + timedelta(days=1), time.min, NY)
        releases[int(midnight.timestamp()) * 10**9] = day
    if not releases:
        return {}

    observations = {day: dict(regime="unclassified", benchmarkReturn=None) for day in releases.values()}
    roc = RateOfChange(1, mode=RateOfChangeMode.Ratio)
    bars = read_data(path, Bar, [str(kind)], min(releases), max(releases))
    for stamp, group in groupby(bars, key=lambda bar: bar.ts_init):
        bar = next(group)
        if stamp not in releases or next(group, None) is not None:
            continue
        if bar.bar_type != kind or bar.ts_event != stamp or bar.low <= 0 or bar.volume <= 0:
            continue
        roc.reset()
        roc.update_raw(bar.open.raw)
        roc.update_raw(bar.close.raw)
        # Compare ratios before subtracting one so exact band edges remain inclusive.
        ratio = roc.value
        regime = "rising" if ratio > 1 + threshold else "falling" if ratio < 1 - threshold else "sideways"
        observations[releases[stamp]] = dict(regime=regime, benchmarkReturn=ratio - 1)
    return observations

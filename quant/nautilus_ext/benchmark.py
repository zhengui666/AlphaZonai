"""Ex-post daily benchmark observations on a separate, reporting-only Nautilus engine."""
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from math import isfinite
from zoneinfo import ZoneInfo

from nautilus_trader.backtest.config import BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.common.actor import Actor
from nautilus_trader.config import LoggingConfig
from nautilus_trader.indicators import RateOfChange
from nautilus_trader.model.data import Bar, BarType

NY = ZoneInfo("America/New_York")


class _Benchmark(Actor):
    def __init__(self, kind, bars, threshold):
        super().__init__()
        self.kind, self.bars, self.threshold = kind, bars, threshold
        self.observations = {}
        self.roc = RateOfChange(2)

    def on_start(self):
        self.msgbus.subscribe(f"data.bars.{self.kind}", self.handle_bar)
        for t, group in self.bars.items():
            if len(group) == 1:
                self.clock.set_time_alert_ns(str(t), t, self._release, allow_past=False)

    def _release(self, event):
        self.msgbus.send("DataEngine.process", self.bars.pop(event.ts_event)[0])

    def on_bar(self, bar):
        if bar.ts_event != bar.ts_init or bar.low <= 0 or bar.volume <= 0:
            return
        self.roc.reset()
        # Both raw prices use the same native scale. Reset across overnight gaps.
        self.roc.update_raw(bar.open.raw)
        self.roc.update_raw(bar.close.raw)
        change = self.roc.value
        regime = "rising" if change > self.threshold else "falling" if change < -self.threshold else "sideways"
        self.observations[bar.ts_init] = dict(regime=regime, benchmarkReturn=change)


def benchmark_regimes(catalog, instrument_id, dates, threshold):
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

    bars = defaultdict(list)
    for bar in catalog.query(Bar, identifiers=[str(kind)], start=min(releases), end=max(releases)):
        if bar.ts_init in releases:
            bars[bar.ts_init].append(bar)
    observer = _Benchmark(kind, bars, threshold)
    if bars:
        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
        try:
            engine.add_actor(observer)
            engine.run(start=min(releases) - 1, end=max(releases))
        finally:
            engine.dispose()
    return {day: observer.observations.get(t, dict(regime="unclassified", benchmarkReturn=None))
            for t, day in releases.items()}

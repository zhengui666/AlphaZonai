"""Time signal-only replays in memory. Run with CATALOG OPEN_UTC CLOSE_UTC."""
from pathlib import Path
from statistics import median
import json
import sys
import os
from time import process_time

from nautilus_trader.backtest.config import BacktestDataConfig, BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.config import LoggingConfig
from nautilus_trader.core.datetime import time_object_to_dt
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.enums import AccountType, OmsType
from nautilus_trader.model.objects import Money
from nautilus_trader.persistence.catalog import ParquetDataCatalog

sys.path.insert(0, os.environ.get("QUANT_ROOT", str(Path(__file__).resolve().parents[1] / "quant")))
from nautilus_ext.factor import Factor
from nautilus_ext.rank import RankIC
from strategy_backtest import SessionSchedule

MINUTE = 60_000_000_000


class Spread(Factor):
    def score(self, quotes):
        return {i: q.bid_price.raw / q.ask_price.raw for i, q in quotes.items()}


def replay():
    engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
    try:
        engine.add_venue(assets[0].id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("6000 USD")])
        for asset in assets:
            engine.add_instrument(asset)
        engine.add_data(ticks)
        engine.add_actor(SessionSchedule([session], [config], start - 1, end))
        engine.add_actor(Spread(offset_ns=MINUTE, horizon_ns=MINUTE, max_age_ns=MINUTE, interval_ns=MINUTE))
        actor = RankIC()
        engine.add_actor(actor)
        before = process_time()
        engine.run(start=start - 1, end=end)
        return process_time() - before, actor.report()
    finally:
        engine.dispose()


if __name__ == "__main__":
    _, root, opened, closed = sys.argv
    catalog = ParquetDataCatalog(root)
    start, end = time_object_to_dt(opened).value, time_object_to_dt(closed).value
    files = catalog.filter_files(QuoteTick, catalog.get_file_list_from_data_cls(QuoteTick), None, start, end)
    # Register files separately because size metadata can differ across historical partitions.
    ticks = catalog._query_rust(QuoteTick, files=files, start=start, end=end)
    ids = sorted({str(t.instrument_id) for t in ticks})
    assets = catalog.instruments(instrument_ids=ids)
    config = BacktestDataConfig(catalog_path=root, data_cls=QuoteTick, instrument_ids=ids, start_time=start, end_time=end)
    session = dict(at_ns=start - 1, open_ns=start, close_ns=end)
    _, expected = replay()
    assert expected["selectedMeasured"] and expected["askToBid"]["rankDecisions"]
    times = []
    for _ in range(5):
        elapsed, report = replay()
        assert report == expected
        times.append(elapsed)
    print(json.dumps(dict(ticks=len(ticks), names=len(ids), cpuSeconds=median(times), runs=times, rank=expected)))

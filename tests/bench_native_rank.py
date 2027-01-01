"""Time signal-only replays in memory. Run with CATALOG OPEN_UTC CLOSE_UTC."""
from pathlib import Path
from statistics import median
import json
import sys
import os
from time import process_time

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.core import dt_to_unix_nanos
from nautilus_trader.execution import FixedFeeModel
from nautilus_trader.model import AccountType, Money, OmsType, QuoteTick

sys.path.insert(0, os.environ.get("QUANT_ROOT", str(Path(__file__).resolve().parents[1] / "quant")))
from nautilus_ext.actor import check_callbacks
from nautilus_ext.catalog_window import read_data, read_instruments, select_data
from nautilus_ext.factor import Factor
from nautilus_ext.rank import RankIC
from strategy_backtest import SessionSchedule

MINUTE = 60_000_000_000


class Spread(Factor):
    def score(self, quotes):
        return {i: q.bid_price.raw / q.ask_price.raw for i, q in quotes.items()}


def replay():
    engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
    try:
        engine.add_venue(assets[0].id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("6000 USD")],
                         fee_model=FixedFeeModel(Money.from_str("0 USD")))
        for asset in assets:
            engine.add_instrument(asset)
        engine.add_data(ticks)
        session = dict(at_ns=start - 1, open_ns=start, close_ns=end)
        data = [dict(data_cls="nautilus_trader.model:QuoteTick", instrument_ids=[str(asset.id) for asset in assets],
                     start_time=start, end_time=end)]
        engine.add_actor(SessionSchedule([session], select_data(data, start - 1, end), start - 1, end))
        engine.add_actor(Spread(offset_ns=MINUTE, horizon_ns=MINUTE, max_age_ns=MINUTE, interval_ns=MINUTE))
        actor = RankIC()
        engine.add_actor(actor)
        before = process_time()
        engine.run(start=start - 1, end=end)
        check_callbacks()
        return process_time() - before, actor.report()
    finally:
        engine.dispose()


if __name__ == "__main__":
    _, root, opened, closed = sys.argv
    start, end = dt_to_unix_nanos(opened), dt_to_unix_nanos(closed)
    ticks = list(read_data(root, QuoteTick, None, start, end))
    ids = sorted({str(t.instrument_id) for t in ticks})
    assets = list(read_instruments(root, ids))
    _, expected = replay()
    assert expected["selectedMeasured"] and expected["askToBid"]["rankDecisions"]
    times = []
    for _ in range(5):
        elapsed, report = replay()
        assert report == expected
        times.append(elapsed)
    print(json.dumps(dict(ticks=len(ticks), names=len(ids), cpuSeconds=median(times), runs=times, rank=expected)))

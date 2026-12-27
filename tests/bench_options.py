"""Synthetic OPRA chain. Run the same script against two quant roots with QUANT_ROOT."""
import hashlib
import json
import os
import sys
from pathlib import Path
from statistics import median

sys.path.insert(0, os.environ.get("QUANT_ROOT", str(Path(__file__).resolve().parents[1] / "quant")))
import bench_native_rank as b
from nautilus_trader.model.instruments import OptionContract
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

def run(n, clocks):
    from nautilus_ext import study
    if hasattr(study, "snapshot_only"):
        b.Spread._shared_feed = study.snapshot_only(b.Spread)
    b.start = 1704205800000000000
    b.end = b.start + clocks * b.MINUTE
    template = OptionContract.to_dict(TestInstrumentProvider.aapl_option())
    b.assets = []
    for i in range(n):
        strike = 10000 + i // 2 * 100
        side = 'CALL' if i % 2 else 'PUT'
        name = f'AAPL240119{side[0]}{strike:08}'
        b.assets.append(OptionContract.from_dict(dict(template, id=name+'.OPRA', raw_symbol=name,
            strike_price=f'{strike/1000:.2f}', option_kind=side, activation_ns=b.start-86400000000000,
            expiration_ns=b.end+86400000000000)))
    b.ticks = []
    for t in range(clocks+1):
        now = b.start+t*b.MINUTE
        for i, asset in enumerate(b.assets):
            bid = 1+((i*37+t*17)%3000)/100
            b.ticks.append(TestDataStubs.quote_tick(asset,bid,bid+(1+i%5)/100,ts_event=now,ts_init=now))
    b.config = b.BacktestDataConfig(catalog_path='.',data_cls=b.QuoteTick,
        instrument_ids=[str(a.id) for a in b.assets],start_time=b.start,end_time=b.end)
    b.session = dict(at_ns=b.start-1,open_ns=b.start,close_ns=b.end)
    _, report = b.replay()
    assert report['priced'] and report['askToBid']['rankDecisions']
    times = []
    for _ in range(5):
        elapsed, other = b.replay()
        assert report == other
        times.append(elapsed)
    print(json.dumps(dict(contracts=n, ticks=len(b.ticks), cpu=median(times),
        digest=hashlib.sha256(json.dumps(report,sort_keys=True).encode()).hexdigest())),flush=True)

if __name__ == '__main__':
    for n in map(int,sys.argv[1:] or [100,1000,10000]):
        run(n, max(6,min(120,60000//n)))

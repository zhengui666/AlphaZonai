"""Generate a private synthetic, immutable quote catalog for bench-research.mjs."""
from datetime import date, timedelta
from hashlib import sha256
import json
from pathlib import Path
import sys

from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

root = Path(sys.argv[1]).resolve()
catalog = ParquetDataCatalog(str(root / 'catalog'))
second = 10**9
schedule = []
for day in range(5):
    start = (1704205800 + 86400 * day) * second
    schedule.append(dict(date=str(date(2024, 1, 2) + timedelta(days=day)),
                         settlement_date=str(date(2024, 1, 4) + timedelta(days=day)),
                         at_ns=str(start-second), open_ns=str(start), close_ns=str(start+6*second)))
ids = []
for i in range(10):
    asset = TestInstrumentProvider.equity(symbol=f'S{i}', venue='XSIM')
    ids.append(str(asset.id))
    catalog.write_data([asset])
    ticks = []
    for row in schedule:
        for offset in (1, 4, 6):
            at = int(row['open_ns']) + offset*second
            price = 10+i+(offset*i % 7)/100
            ticks.append(TestDataStubs.quote_tick(asset, price, price+.01, ts_event=at-1, ts_init=at))
    catalog.write_data(ticks)
venue = dict(name='XSIM', account_type='CASH', oms_type='NETTING', starting_balances=['6000 USD'])
data = dict(data_cls='nautilus_trader.model.data:QuoteTick', instrument_ids=ids,
            start_time=int(schedule[0]['open_ns']), end_time=int(schedule[-1]['close_ns']))
digest = sha256()
for path in sorted((root/'catalog').rglob('*.parquet')):
    digest.update(str(path.relative_to(root)).encode())
    digest.update(path.read_bytes())
profile = dict(allow=['backtest'], catalog=str(root/'catalog'), session_schedule=schedule,
               immutable_catalog_sha256=digest.hexdigest(), window_cache=str(root/'windows'),
               run=dict(venues=[venue], data=[data]))
(root/'profile.json').write_text(json.dumps(profile))

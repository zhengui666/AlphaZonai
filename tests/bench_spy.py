"""Prepare a local, immutable historical SPY snapshot benchmark. No network or orders."""
import hashlib
import json
from pathlib import Path
import sys

import pandas as pd
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.instruments import OptionContract
from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider

FILES = ("cedc0f57f96deac6ac5c852b6eeea5de959da9a2d6da4b0a52425d507365c7a4",
         "f4d3b51d42e50052c265dab610f3243354f11049dc48f355ba01fdce6d2e0f8d")
S = 10**9


def read(path, digest):
    with path.open('rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != digest:
            raise ValueError(f'Unexpected data revision: {path}')
    cols = 'symbol time lastTradeDateOrContractMonth strike right multiplier bid ask bidSize askSize'.split()
    d = pd.read_csv(path, usecols=cols).dropna()
    d['time'] = pd.to_datetime(d.time, utc=True, format='mixed')
    d = d[(d.symbol == 'SPY') & (d.multiplier == 100) & (d.bid > 0) & (d.ask >= d.bid)
          & (d.askSize > 0) & (d.bidSize > 0) & (d.time.dt.strftime('%Y%m%d') ==
                                               d.lastTradeDateOrContractMonth.astype(str))]
    return d.sort_values('time', kind='stable')


def build(source, root):
    rows = pd.concat([read(source / f'historical{i}.csv', sha) for i, sha in enumerate(FILES, 1)])
    root.mkdir(parents=True)
    catalog = ParquetDataCatalog(str(root/'catalog'))
    sessions, data = [], []
    template = OptionContract.to_dict(TestInstrumentProvider.aapl_option())
    count = 0
    for day, frame in rows.groupby(rows.time.dt.normalize()):
        start, end = day.value + 48600*S, day.value + 72000*S
        ids = []
        frame = frame[(frame.time >= pd.Timestamp(start, tz='UTC')) & (frame.time < pd.Timestamp(end, tz='UTC'))]
        for (strike, right), group in frame.groupby(['strike', 'right']):
            symbol = f"SPY{day:%y%m%d}{right}{round(strike*1000):08d}"
            inst = OptionContract.from_dict({**template, 'id': symbol+'.OPRA', 'raw_symbol': symbol,
                'underlying': 'SPY', 'strike_price': f'{strike:.2f}', 'option_kind': {'C':'CALL','P':'PUT'}[right],
                'activation_ns': day.value, 'expiration_ns': end, 'ts_event':day.value, 'ts_init':day.value})
            ticks = [QuoteTick(inst.id, inst.make_price(r.bid), inst.make_price(r.ask),
                               inst.make_qty(r.bidSize), inst.make_qty(r.askSize), r.time.value, r.time.value)
                     for r in group.drop_duplicates('time', keep='first').itertuples()]
            catalog.write_data([inst])
            catalog.write_data(ticks)
            count += len(ticks)
            ids.append(str(inst.id))
        sessions.append(dict(date=str(day.date()), settlement_date=str((day+pd.offsets.BDay()).date()),
                             at_ns=str(start-S), open_ns=str(start), close_ns=str(end)))
        data.append(dict(data_cls='nautilus_trader.model.data:QuoteTick', instrument_ids=ids,
                         start_time=start, end_time=end))
    venue = dict(name='OPRA', account_type='CASH', oms_type='NETTING', starting_balances=['100000 USD'],
                 liquidity_consumption=True, fee_model=dict(fee_model_path='nautilus_ext.fees:AlpacaRetailOptionsFeeModel',
                 config_path='nautilus_ext.fees:AlpacaRetailOptionsFeeConfig', config={}),
                 latency_model=dict(latency_model_path='nautilus_trader.backtest.models:LatencyModel',
                 config_path='nautilus_trader.backtest.config:LatencyModelConfig', config=dict(base_latency_nanos=10000000)))
    profile = dict(allow=['backtest'], catalog=str(root/'catalog'), stream_by_day=True, session_schedule=sessions,
                   execution=dict(option_structure='straddle', exit_on_deselection=True, entry_cash_fraction='0.05',
                                  close_slots_ns=[[2700*S,1800*S],[1800*S,900*S],[900*S,S]]),
                   run=dict(venues=[venue], data=data, chunk_size=5000))
    (root/'profile.json').write_text(json.dumps(profile))
    print(len(sessions), 'days', count, 'quotes')


def replay(profile_path, result_path, *single):
    """Independent retrospective check for a frozen local study. No model feedback."""
    import time
    import uuid
    from strategy_receiver import receive

    profile = Path(profile_path)
    result = json.loads(Path(result_path).read_text())
    template = Path(__file__).with_name("spy_signal.py").read_text()
    if result["design"] == "Codex skills" or not result["holdout"]:
        raise ValueError("Requires a completed local template study")
    controls = [r["titles"][0] for r in result["validation"] if len(r["titles"]) == 1]
    if single and (len(single) != 1 or single[0] not in controls):
        raise ValueError("Choose one of the original standalone controls")
    titles = list(single) or result["holdout"]["titles"]
    factors = []
    for title in titles:
        direction, feature = title.split()
        if direction not in ("higher", "lower") or not feature.isalpha():
            raise ValueError("Unknown template")
        replacement = f"features['{feature}'] * {1 if direction == 'higher' else -1}"
        factors.append(dict(source=template.replace("features['relative'] * -1", replacement)))
    start = time.monotonic()
    receipt = receive(json.loads(profile.read_text()), dict(schema=3, kind="backtest", id=str(uuid.uuid4()),
        start="2025-04-08T00:00:00Z", end="2025-04-10T00:00:00Z", research_end="2025-04-08T00:00:00Z",
        study=dict(factors=factors, windowed=True, execute=True, config=result["raw"]["config"])))
    s = receipt["metrics"]["study"]
    payload = [s["sessions"], s["costs"]["pnl"], s["execution"]]
    print(json.dumps(dict(titles=titles, seconds=time.monotonic()-start,
                          net=s["sessions"].get("netPnl"), fills=s["sessions"]["fills"],
                          invalid=s["sessions"]["invalidSessions"], costs=s["costs"]["status"],
                          digest=hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest())))


if __name__ == '__main__':
    if sys.argv[1] == 'replay':
        replay(*sys.argv[2:])
    else:
        build(Path(sys.argv[1]), Path(sys.argv[2]).resolve())

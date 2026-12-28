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


def snapshots(source):
    files = sorted(source.glob("quotes_*.json"))
    h = hashlib.sha256()
    for path in files:
        h.update(path.name.encode())
        h.update(path.read_bytes())
    if h.hexdigest() != "d7aa3ca1c5238ee32e4ed783c0232654c44bbd6c15557b372d9af8a99b7668d2":
        raise ValueError("Unexpected SPY snapshot revision")
    # Source labels snapshots with the prior minute. Delay by two minutes.
    for path in files[1:]:  # opening date only covers the final 47 minutes
        day = pd.Timestamp(path.stem[7:], tz='UTC')
        start = day.tz_localize(None).replace(hour=9, minute=30).tz_localize('America/New_York')
        hours = 3.5 if path.stem[7:] in ('2026-11-27', '2026-12-24') else 6.5
        end = start + pd.Timedelta(hours=hours)
        records = []
        for symbol, series in json.loads(path.read_text()).items():
            for minute, (bid, ask) in series.items():
                if 0 < bid < ask:  # exclude trade-close backfills
                    hour, mm = map(int, minute.split(':'))
                    ts = day.value + ((hour*60+mm+2)*60)*S
                    if start.value+120*S <= ts < end.value:
                        records.append((ts, float(symbol[1:]), symbol[0], bid, ask, 1, 1))
        frame = pd.DataFrame(records, columns='time strike right bid ask bidSize askSize'.split())
        frame['time'] = pd.to_datetime(frame.time, unit='ns', utc=True)
        yield day, start.value, end.value, frame.sort_values("time")


def ibkr(source):
    rows = pd.concat([read(source / f'historical{i}.csv', sha) for i, sha in enumerate(FILES, 1)])
    for day, frame in rows.groupby(rows.time.dt.normalize()):
        yield day, day.value + 48600*S, day.value + 72000*S, frame


def build(source, root, indicative=False):
    root.mkdir(parents=True)
    catalog = ParquetDataCatalog(str(root/'catalog'))
    sessions, data = [], []
    template = OptionContract.to_dict(TestInstrumentProvider.aapl_option())
    count = 0
    for day, start, end, frame in (snapshots(source) if indicative else ibkr(source)):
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
    if indicative:
        profile["marketContext"] = "SPY 0DTE indicative quotes. Assumed single contract per leg. No depth signal."
        profile['window_cache'] = str(root/'windows')
        digest = hashlib.sha256()
        for file in sorted((root/'catalog').rglob('*.parquet')):
            digest.update(str(file.relative_to(root)).encode())
            digest.update(hashlib.sha256(file.read_bytes()).digest())
        profile["immutable_catalog_sha256"] = digest.hexdigest()
    (root/'profile.json').write_text(json.dumps(profile))
    print(len(sessions), 'days', count, 'quotes')


def replay(profile_path, result_path, *single):
    """Independent retrospective check for a frozen local study. No model feedback."""
    import time
    import uuid
    from strategy_receiver import receive

    profile = Path(profile_path)
    if result_path == "blind":
        result = dict(design="predeclared", validation=[],
                      holdout=dict(titles=["lower relative", "lower skew", "lower premium"]),
                      raw=dict(start="2026-10-09", end="2026-12-25",
                               config=dict(offset_ns=1800*S, horizon_ns=600*S, interval_ns=600*S,
                                           max_age_ns=300*S, top=2, min_names=2)))
    else:
        result = json.loads(Path(result_path).read_text())
    template = Path(__file__).with_name("spy_signal.py").read_text()
    extended = result["raw"]["start"] == "2026-10-09"
    if extended and result["raw"]["config"]["interval_ns"] == 600*S:
        template = template.replace("entry_end_seconds = 7200", "entry_end_seconds = 2400")
        template = template.replace("max_skew = 0.65", "max_skew = 0.35")
    if result["design"] == "Codex skills" or not result["holdout"]:
        raise ValueError("Requires a completed local template study")
    controls = [r["titles"][0] for r in result["validation"] if len(r["titles"]) == 1]
    if single in (("--max-net",), ("--max-worst",)) and extended:
        from decimal import Decimal
        eligible = [r for r in result["validation"] if len(r["titles"]) > 1 and r.get("net") is not None
                    and r["costs"] == "reconciled" and not r["invalid"] and r["fills"] > 0
                    and all(b["activeDays"] for b in r["stability"]["blocks"])]
        field = single[0]
        titles = max(eligible, key=lambda r: Decimal(r["net"] if field == "--max-net"
                                                    else r["stability"]["worstBlockNet"]))["titles"]
    else:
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
    begin = "2026-12-10T00:00:00Z" if extended else "2025-04-08T00:00:00Z"
    start = time.monotonic()
    receipt = receive(json.loads(profile.read_text()), dict(schema=3, kind="backtest", id=str(uuid.uuid4()),
        start=begin, end=result["raw"]["end"]+"T00:00:00Z", research_end=begin,
        study=dict(factors=factors, windowed=True, execute=True, config=result["raw"]["config"])))
    s = receipt["metrics"]["study"]
    stability = s["sessions"].pop("stability", None)
    payload = [s["sessions"], s["costs"]["pnl"], s["execution"]]
    print(json.dumps(dict(titles=titles, stability=stability, seconds=time.monotonic()-start,
                          net=s["sessions"].get("netPnl"), fills=s["sessions"]["fills"],
                          invalid=s["sessions"]["invalidSessions"], costs=s["costs"]["status"],
                          digest=hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest())))


if __name__ == '__main__':
    if sys.argv[1] == 'replay':
        replay(*sys.argv[2:])
    else:
        build(Path(sys.argv[1]), Path(sys.argv[2]).resolve(), "--indicative" in sys.argv)

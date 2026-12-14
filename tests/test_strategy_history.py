"""Native historical bars initialize state before dated mixed-stream replay."""
from datetime import datetime, timezone
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.backtest.config import BacktestDataConfig, BacktestEngineConfig, BacktestRunConfig, BacktestVenueConfig
from nautilus_trader.common.config import LoggingConfig
from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from strategy_backtest import DailyCatalogNode
from strategy_receiver import receive

START = datetime(2030, 1, 2, tzinfo=timezone.utc)
T = int(START.timestamp()) * 10**9
DAY = 86_400 * 10**9
SOURCE = f"""
from nautilus_trader.config import StrategyConfig
from nautilus_trader.core.datetime import unix_nanos_to_dt
from nautilus_trader.model.data import BarType
from nautilus_trader.trading.strategy import Strategy

T, DAY = {T}, {DAY}

class Config(StrategyConfig, frozen=True):
    bar_type: str
    releases: list[int]

class Probe(Strategy):
    def on_start(self):
        self.history = []
        self.releases = iter(self.config.releases)
        kind = BarType.from_str(self.config.bar_type)
        self.request_bars(kind, unix_nanos_to_dt(T - 2 * DAY), unix_nanos_to_dt(T - 1))
        self.subscribe_bars(kind)
        self.subscribe_quote_ticks(kind.instrument_id)

    def on_historical_data(self, bar):
        assert self.clock.timestamp_ns() == T and bar.ts_init < T
        self.history.append(bar.ts_init)

    def on_bar(self, bar):
        assert self.history == [T - DAY + 1, T - 1]
        assert self.clock.timestamp_ns() == bar.ts_init == T + next(self.releases)

    def on_quote_tick(self, tick):
        assert self.clock.timestamp_ns() == tick.ts_init == tick.ts_event + 1 == T + next(self.releases)
"""


class HistoryTest(unittest.TestCase):
    def test_dated_selectors_only_request_uncached_instruments(self):
        with TemporaryDirectory() as root:
            a, b, c = [TestInstrumentProvider.equity(symbol=s, venue="XSIM") for s in ("AAA", "BBB", "CCC")]
            ParquetDataCatalog(root).write_data([a, b, c])
            data = [BacktestDataConfig(catalog_path=root, data_cls="nautilus_trader.model.data:QuoteTick",
                                       instrument_ids=ids, start_time=T + i * DAY, end_time=T + (i + 1) * DAY - 1)
                    for i, ids in enumerate([[str(a.id)], [str(a.id), str(b.id)], [str(b.id)], None])]
            venue = BacktestVenueConfig(name="XSIM", oms_type="NETTING", account_type="CASH", starting_balances=["1000 USD"])
            engine = BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True))
            config = BacktestRunConfig(venues=[venue], engine=engine, data=data, chunk_size=1, raise_exception=True)
            node = DailyCatalogNode([config])
            self.addCleanup(node.dispose)
            with patch.object(ParquetDataCatalog, "instruments", autospec=True, side_effect=ParquetDataCatalog.instruments) as read:
                node.build()
            self.assertEqual([call.kwargs["instrument_ids"] for call in read.call_args_list], [[a.id], [b.id], None])
            self.assertEqual(node.get_engine(config.id).cache.instrument_ids(), [a.id, b.id, c.id])

    @unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1" or os.getenv("ALPHA_TEST_SSH") == "1",
                         "native sandbox runner required")
    def test_bars_before_start_and_dated_quotes(self):
        with TemporaryDirectory() as root:
            inst = TestInstrumentProvider.equity(symbol="ZZTEST", venue="XSIM")
            kind = BarType.from_str(f"{inst.id}-1-DAY-LAST-EXTERNAL")
            price = inst.make_price(10)

            def bar(t):
                return Bar(kind, price, price, price, price, inst.make_qty(1), t, t)

            history = ParquetDataCatalog(str(Path(root) / "history"))
            history.write_data([bar(T - DAY + 1), bar(T - 1)])
            catalog = ParquetDataCatalog(root)
            catalog.write_data([inst, bar(T + 3), bar(T + DAY + 3)])
            catalog.write_data([TestDataStubs.quote_tick(inst, 9.99, 10, ts_event=t - 1, ts_init=t)
                                for t in (T + 99, T + 100, T + DAY + 100, T + DAY + 101, T + 2 * DAY + 100)])
            # Subscriptions absent from the first chunk must still respect run.data bounds.
            catalogs = [{"path": "/input/catalog/history"}, {"path": "/input/catalog"}]
            profile = {"catalog": root, "allow": ["backtest"], "stream_by_day": True,
                       "cash_audit_daily_closes": True,
                       "cash_audit_checkpoints": list(map(str, (T + 10, T + 300, T + DAY + 300))),
                       "run": {"chunk_size": 1, "engine": {"catalogs": catalogs},
                               "venues": [{"name": "XSIM", "account_type": "CASH", "oms_type": "NETTING",
                                           "starting_balances": ["1000 USD"], "bar_execution": False}],
                               "data": [{"data_cls": "nautilus_trader.model.data:Bar",
                                         "instrument_ids": [str(inst.id)], "bar_spec": "1-DAY-LAST"},
                                        {"data_cls": "nautilus_trader.model.data:QuoteTick",
                                         "instrument_ids": [str(inst.id)],
                                         "start_time": T + 100, "end_time": T + DAY + 100}]}}
            request = {"schema": 3, "kind": "backtest", "id": "23fe0453-c85f-4d64-a199-75f54ac7b180",
                       "start": START.isoformat(), "research_end": START.isoformat(), "end": "2030-01-04T00:00:00Z",
                       "allow_zero_fills": True, "require_cash_audit": True,
                       "plan": {"title": "History", "source": SOURCE, "strategyClass": "Probe",
                                "configClass": "Config", "config": {"bar_type": str(kind),
                                                                    "releases": [3, 100, DAY + 3, DAY + 100]}}}
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual((metrics["iterations"], metrics["orders"]), (4, 0))
            self.assertEqual(len(metrics["cashAudit"]["daily"]["samples"]), 2)

            # The bare Bar selector keeps the intervening release while quotes skip a day and resume.
            bars, quotes = profile["run"]["data"]
            del bars["bar_spec"]
            bars["start_time"] = T + DAY
            quotes["end_time"] = T + DAY - 1
            profile["run"]["data"].append(dict(quotes, start_time=T + 2 * DAY, end_time=T + 3 * DAY - 1))
            profile["cash_audit_checkpoints"].append(str(T + 2 * DAY + 300))
            request["end"] = "2030-01-05T00:00:00Z"
            request["plan"]["config"]["releases"] = [100, DAY + 3, 2 * DAY + 100]
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual(metrics["iterations"], 3)
            self.assertEqual(len(metrics["cashAudit"]["daily"]["samples"]), 3)

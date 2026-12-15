"""Native historical bars initialize state before dated mixed-stream replay."""
from contextlib import contextmanager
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
from strategy_backtest import DailyCatalogNode, daily_inputs
from strategy_receiver import receive

START = datetime(2016, 12, 1, tzinfo=timezone.utc)
T = int(START.timestamp()) * 10**9
DAY = 86_400 * 10**9
SOURCE = f"""
from nautilus_trader.config import StrategyConfig
from nautilus_trader.core.datetime import unix_nanos_to_dt
from nautilus_trader.model.data import BarType
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.trading.strategy import Strategy

T, DAY = {T}, {DAY}

class Config(StrategyConfig, frozen=True):
    bar_type: str
    releases: list[int]
    sessions: list[dict] | None = None
    minute_type: str | None = None

class Probe(Strategy):
    def on_start(self):
        self.history = []
        self.releases = iter(self.config.releases)
        kind = BarType.from_str(self.config.bar_type)
        self.request_bars(kind, unix_nanos_to_dt(T - 2 * DAY), unix_nanos_to_dt(T - 1))
        self.subscribe_bars(kind)
        if self.config.minute_type:
            self.minute = BarType.from_str(self.config.minute_type)
            self.subscribe_bars(self.minute)
            self.clock.set_time_alert_ns("paired", T + 100, self.paired)
        if self.config.sessions:
            self.sessions = iter(self.config.sessions)
            self.msgbus.subscribe(topic="alphazonai.session", handler=self.on_session)
        else:
            self.subscribe_quote_ticks(kind.instrument_id)

    def on_session(self, row):
        assert row == next(self.sessions)
        assert self.clock.timestamp_ns() == int(row["at_ns"]) == T + next(self.releases)
        for name in row["instrument_ids"]:
            self.subscribe_quote_ticks(InstrumentId.from_str(name))

    def on_historical_data(self, bar):
        assert self.clock.timestamp_ns() == T and bar.ts_init < T
        self.history.append(bar.ts_init)

    def on_bar(self, bar):
        assert self.history == [T - DAY + 1, T - 1]
        assert self.clock.timestamp_ns() == bar.ts_init == T + next(self.releases)

    def on_quote_tick(self, tick):
        assert self.clock.timestamp_ns() == tick.ts_init == tick.ts_event + 1 == T + next(self.releases)

    def paired(self, event):
        assert self.cache.bar(self.minute).ts_init == event.ts_event
        assert self.cache.quote_tick(self.minute.instrument_id).ts_init == event.ts_event
        self.minute = None

    def on_stop(self):
        assert next(self.releases, None) is None
        assert not self.config.minute_type or self.minute is None
"""

native = unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1" or os.getenv("ALPHA_TEST_SSH") == "1",
                             "native sandbox runner required")


class HistoryTest(unittest.TestCase):
    def test_daily_disjoint_tables_keep_individual_inclusive_bounds(self):
        def selector(kind, spec=None, start=T, end=T + DAY + 20):
            return BacktestDataConfig(catalog_path="/empty", data_cls=f"nautilus_trader.model.data:{kind}",
                                      instrument_ids=["S.XSIM"], bar_spec=spec, start_time=start, end_time=end,
                                      optimize_file_loading=True)

        daily, quotes = selector("Bar", "1-DAY-LAST"), selector("QuoteTick", start=T + 5)
        minute = selector("Bar", "1-MINUTE-LAST", T + 10, T + 10)
        groups = list(daily_inputs([daily, quotes, minute], T + 1, T + DAY + 9))
        self.assertEqual([[(c.start_time - T, c.end_time - T) for c in group] for group in groups],
                         [[(1, DAY - 1), (5, DAY - 1), (10, 10)], [(DAY, DAY + 9), (DAY, DAY + 9)]])
        self.assertFalse(any(c.optimize_file_loading for group in groups for c in group))
        # An instrument-only Bar selector can match the same minute file.
        split = list(daily_inputs([selector("Bar"), minute], T, T + 20))
        self.assertEqual([len(g) for g in split], [1, 2, 1])

    def test_daily_inputs_keep_selector_order_across_boundaries(self):
        start = T + DAY - 5
        intervals = [(3, 6), (-1, 3), (3, 3), (8, 12), (11, 12)]
        configs = [BacktestDataConfig(catalog_path="/empty", data_cls="nautilus_trader.model.data:QuoteTick",
                                      instrument_ids=[f"S{i}.XSIM"], start_time=start + a, end_time=start + b)
                   for i, (a, b) in enumerate(intervals)]
        windows = [(rows[0].start_time - start, rows[0].end_time - start, [r.instrument_ids[0] for r in rows])
                   for rows in daily_inputs(configs, start, start + 9)]
        self.assertEqual(windows, [(0, 2, ["S1.XSIM"]), (3, 3, ["S0.XSIM", "S1.XSIM", "S2.XSIM"]),
                                   (4, 4, ["S0.XSIM"]), (5, 6, ["S0.XSIM"]), (8, 9, ["S3.XSIM"])])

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

    @contextmanager
    def replay_data(self):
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
                       "start": START.isoformat(), "research_end": START.isoformat(), "end": "2016-12-03T00:00:00Z",
                       "allow_zero_fills": True, "require_cash_audit": True,
                       "plan": {"title": "History", "source": SOURCE, "strategyClass": "Probe",
                                "configClass": "Config", "config": {"bar_type": str(kind),
                                                                    "releases": [3, 100, DAY + 3, DAY + 100]}}}
            yield catalog, profile, request

    @native
    def test_bars_before_start_and_dated_quotes(self):
        with self.replay_data() as (_, profile, request):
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
            request["end"] = "2016-12-04T00:00:00Z"
            request["plan"]["config"]["releases"] = [100, DAY + 3, 2 * DAY + 100]
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual(metrics["iterations"], 3)
            self.assertEqual(len(metrics["cashAudit"]["daily"]["samples"]), 3)

    @native
    def test_mixed_day_clips_minute_bars_and_fires_after_tied_quotes(self):
        with self.replay_data() as (catalog, profile, request):
            config = request["plan"]["config"]
            minute = BarType.from_str(config["bar_type"].replace("1-DAY", "1-MINUTE"))
            inst = catalog.instruments()[0]
            p = inst.make_price(11)
            catalog.write_data([Bar(minute, p, p, p, p, inst.make_qty(1), T + i, T + i) for i in (99, 100, 101)])
            data = profile["run"]["data"]
            data.append(dict(data[0], bar_spec="1-MINUTE-LAST", start_time=T + 100, end_time=T + 100))
            config.update(minute_type=str(minute), releases=[3, 100, 100, DAY + 3, DAY + 100])
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual(metrics["iterations"], 5)

    @native
    def test_split_quote_hours_with_one_daily_file(self):
        with self.replay_data() as (_, profile, request):
            data = profile["run"]["data"]
            # The daily Bar selector spans both quote windows, in reverse configuration order.
            data.append(dict(data[1], start_time=T + 90, end_time=T + 99))
            request["plan"]["config"]["releases"] = [3, 99, 100, DAY + 3, DAY + 100]
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual(metrics["iterations"], 5)
            self.assertEqual(len(metrics["cashAudit"]["daily"]["samples"]), 2)

    @native
    def test_preopen_roster_uses_dated_quotes_at_inclusive_open(self):
        with self.replay_data() as (catalog, profile, request):
            # Publish the opening roster before any quote, even for a name with no ticks.
            a, b, c = [TestInstrumentProvider.equity(symbol=s, venue="XSIM") for s in ("AAA", "BBB", "CCC")]
            hour = 3_600 * 10**9
            at, opened, closed = 14 * hour, 14 * hour + hour // 2, 21 * hour
            sessions = [{"date": date, "settlement_date": settlement,
                         "at_ns": str(t + at), "open_ns": str(t + opened), "close_ns": str(t + closed)}
                        for t, date, settlement in ((T, "2016-12-01", "2016-12-06"), (T + DAY, "2016-12-02", "2016-12-07"))]
            catalog.write_data([a, b, c])
            catalog.write_data([TestDataStubs.quote_tick(equity, 9.99, 10, ts_event=t - 1, ts_init=t)
                                for equity, t in ((a, T + opened), (b, T + DAY + opened))])
            profile["session_schedule"] = sessions
            profile["cash_audit_checkpoints"] = list(map(str, (T + at, T + closed, T + DAY + closed)))
            bars, quotes = profile["run"]["data"]
            profile["run"]["data"] = [bars, {"data_cls": quotes["data_cls"], "instrument_id": str(a.id),
                                             "start_time": T, "end_time": T + opened},
                                      dict(quotes, instrument_ids=[str(c.id), str(b.id)],
                                           start_time=T + DAY + opened, end_time=T + DAY + closed)]
            request["plan"]["config"].update(releases=[3, at, opened, DAY + 3, DAY + at, DAY + opened],
                                              sessions=[dict(sessions[0], instrument_ids=[str(a.id)]),
                                                        dict(sessions[1], instrument_ids=[str(b.id), str(c.id)])])
            metrics = receive(profile, request, "backtest")["metrics"]
            self.assertEqual((metrics["iterations"], metrics["orders"]), (4, 0))

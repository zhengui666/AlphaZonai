"""Native historical bars initialize state before dated mixed-stream replay."""
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.backtest.config import BacktestDataConfig, BacktestEngineConfig, BacktestRunConfig, BacktestVenueConfig
from nautilus_trader.common.config import LoggingConfig
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from strategy_backtest import DailyCatalogNode, daily_inputs

START = datetime(2016, 12, 1, tzinfo=timezone.utc)
T = int(START.timestamp()) * 10**9
DAY = 86_400 * 10**9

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

    def test_ordered_admission_requires_a_distinct_preopen_release(self):
        from strategy_receiver import ReceiverError, describe, run_backtest

        open_ns = T + 10
        good = {"at_ns": str(T + 9), "open_ns": str(open_ns), "close_ns": str(T + 20)}
        run = {"chunk_size": 1, "venues": [
            {"book_type": "L2_MBP", "trade_execution": False, "bar_execution": False},
        ], "data": [{"data_cls": f"nautilus_trader.model.data:{kind}", "instrument_id": "S.XSIM",
                     "start_time": T, "end_time": T + DAY} for kind in ("OrderBookDelta", "TradeTick")]}
        request = {"start": "2016-12-01T00:00:00Z", "end": "2016-12-02T00:00:00Z",
                   "research_end": "2016-12-01T00:00:00Z", "study": {"execute": False, "factors": [{}]}}

        with TemporaryDirectory() as root:
            path = Path(root) / "profile.json"
            for rows, code in (([dict(good, at_ns=str(open_ns))], "STRATEGY_PLAN_INVALID"),
                               ([dict(good, close_ns=str(open_ns))], "STRATEGY_PLAN_INVALID"),
                               ([good, good], "STRATEGY_PLAN_INVALID"),
                               ([good], "STRATEGY_BACKTEST_DATES")):
                profile = {"instance": "test", "allow": ["backtest"], "catalog": root,
                           "ordered_history": True, "session_schedule": rows, "run": run}
                path.write_text(json.dumps(profile))
                date_range = request if code != "STRATEGY_BACKTEST_DATES" else dict(request, end="2016-12-03T00:00:00Z")
                with self.subTest(rows=rows, code=code), patch("strategy_receiver.isolated_result") as isolate:
                    summary = describe(path)
                    if code == "STRATEGY_BACKTEST_DATES":
                        self.assertEqual(summary["dates"], ["2016-12-01"])
                        self.assertTrue(summary["observationOnly"])
                    else:
                        self.assertEqual(summary["error"], code)
                    with self.assertRaises(ReceiverError) as caught:
                        run_backtest(profile, date_range)
                    self.assertEqual(caught.exception.code, code)
                    isolate.assert_not_called()

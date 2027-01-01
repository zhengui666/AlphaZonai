"""Native historical bars initialize state before dated mixed-stream replay."""
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.execution import FixedFeeModel
from nautilus_trader.model import AccountType, Money, OmsType, Venue
from nautilus_trader.persistence import ParquetDataCatalog
from native_inputs import equity

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.catalog_window import add_instruments, daily_inputs, read_instruments, select_data

START = datetime(2016, 12, 1, tzinfo=timezone.utc)
T = int(START.timestamp()) * 10**9
DAY = 86_400 * 10**9

class HistoryTest(unittest.TestCase):
    def test_daily_disjoint_tables_keep_individual_inclusive_bounds(self):
        def selector(kind, spec=None, start=T, end=T + DAY + 20):
            return select_data([dict(data_cls=kind, instrument_ids=["S.XSIM"], bar_spec=spec)], start, end)[0]

        daily, quotes = selector("Bar", "1-DAY-LAST"), selector("QuoteTick", start=T + 5)
        minute = selector("Bar", "1-MINUTE-LAST", T + 10, T + 10)
        groups = list(daily_inputs([daily, quotes, minute], T + 1, T + DAY + 9))
        self.assertEqual([[(c.start_time_nanos - T, c.end_time_nanos - T) for c in group] for group in groups],
                         [[(1, DAY - 1), (5, DAY - 1), (10, 10)], [(DAY, DAY + 9), (DAY, DAY + 9)]])
        # An instrument-only Bar selector can match the same minute file.
        split = list(daily_inputs([selector("Bar"), minute], T, T + 20))
        self.assertEqual([len(g) for g in split], [1, 2, 1])

    def test_daily_inputs_keep_selector_order_across_boundaries(self):
        start = T + DAY - 5
        intervals = [(3, 6), (-1, 3), (3, 3), (8, 12), (11, 12)]
        configs = select_data([dict(data_cls="QuoteTick", instrument_ids=[f"S{i}.XSIM"],
                                    start_time=start + a, end_time=start + b)
                               for i, (a, b) in enumerate(intervals)], start, start + 9)
        windows = [(rows[0].start_time_nanos - start, rows[0].end_time_nanos - start, [r.instrument_ids[0] for r in rows])
                   for rows in daily_inputs(configs, start, start + 9)]
        self.assertEqual(windows, [(0, 2, ["S1.XSIM"]), (3, 3, ["S0.XSIM", "S1.XSIM", "S2.XSIM"]),
                                   (4, 4, ["S0.XSIM"]), (5, 6, ["S0.XSIM"]), (8, 9, ["S3.XSIM"])])

    def test_dated_selectors_only_request_uncached_instruments(self):
        with TemporaryDirectory() as root:
            a, b, c = [equity(symbol=s, venue="XSIM") for s in ("AAA", "BBB", "CCC")]
            ParquetDataCatalog(root).write_instruments([a, b, c])
            data = select_data([dict(catalog_path=root, data_cls="QuoteTick", instrument_ids=ids,
                                     start_time=T + i * DAY, end_time=T + (i + 1) * DAY - 1)
                                for i, ids in enumerate([[str(a.id)], [str(a.id), str(b.id)], [str(b.id)], None])],
                               T, T + 4 * DAY)
            engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
            self.addCleanup(engine.dispose)
            engine.add_venue(Venue("XSIM"), OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                             fee_model=FixedFeeModel(Money.from_str("1 USD")))
            with patch("nautilus_ext.catalog_window.read_instruments", wraps=read_instruments) as read:
                add_instruments(engine, data, [dict(name="XSIM", account_type="CASH")])
            read.assert_called_once_with(root, None)
            self.assertEqual(set(engine.cache.instrument_ids()), {a.id, b.id, c.id})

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

import asyncio
from datetime import datetime, timezone
from decimal import Decimal
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from uuid import uuid4

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.execution import FixedFeeModel
from nautilus_trader.model import AccountType, ClientOrderId, Money, OmsType, OrderSide, StrategyId
from nautilus_trader.trading import Strategy, StrategyConfig

from native_inputs import equity, quote_tick
from quant.nautilus_ext.performance import PerformanceReports
from quant.performance import _deliver, _import_report, _next_capture, performance_report, publish_daily_performance


class PerformanceTest(unittest.TestCase):
    def replay(self, start, trades):
        instrument = equity("AAA", "XSIM")

        class Orders(Strategy):
            def on_start(self):
                self.subscribe_quotes(instrument.id)

            def on_quote(self, tick):
                i = tick.ts_init - start
                _, quantity, owner = trades[i]
                if self.strategy_id == owner:
                    self.submit_order(self.order_factory.market(
                        instrument.id, OrderSide.BUY if quantity > 0 else OrderSide.SELL,
                        instrument.make_qty(abs(quantity)), client_order_id=ClientOrderId(f"O-{len(trades)-i}")))

        engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
        self.addCleanup(engine.dispose)
        engine.add_venue(instrument.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("1000000 USD")],
                         fee_model=FixedFeeModel(Money.from_str("1 USD")))
        engine.add_instrument(instrument)
        for owner in dict.fromkeys(owner for _, _, owner in trades):
            engine.add_strategy(Orders(StrategyConfig(strategy_id=owner)))
        engine.add_data([quote_tick(instrument, p, p, ts_event=start+i, ts_init=start+i)
                         for i, (p, _, _) in enumerate(trades)])
        engine.run()
        return engine

    def test_daily_capture_keeps_cross_day_positions_and_only_in_window_fills(self):
        midnight = datetime(2025, 1, 1, 16, tzinfo=timezone.utc)
        ns = int(midnight.timestamp()) * 1_000_000_000
        strategy = StrategyId("Trend-001")
        node = self.replay(ns - 2, [(1, 25, strategy), (1, 25, strategy), (1, 50, strategy)])
        position, = node.cache.positions()
        ids = [str(node.cache.order(ClientOrderId(f"O-{i}")).last_trade_id) for i in (3, 2, 1)]
        report = performance_report(node, mode="paper", account_id=str(position.account_id),
                                    strategy_id=str(strategy), coverage_start=midnight)
        self.assertEqual([f["tradeId"] for f in report["fills"]], ids[2:])
        self.assertEqual(Decimal(report["currencies"][0]["fees"]), 1)
        retained, = report["positions"]
        self.assertLess(retained["opened"], report["coverageStart"])
        self.assertEqual(retained["tradeIds"], ids[2:])
        self.assertEqual(retained["openingTradeId"], ids[0])
        self.assertEqual(Decimal(retained["quantity"]), 100)

    def test_native_history_is_scoped_and_snapshots_are_not_counted_twice(self):
        strategy = StrategyId("Trend-001")
        node = self.replay(1_700_000_000_000_000_001, [
            (1, 100, strategy), (1.1, -100, strategy), (1.2, 100, StrategyId("Other-002")),
        ])
        position, = node.cache.positions_closed()
        node.cache.snapshot_position(position)
        report = performance_report(node, mode="paper", account_id=str(position.account_id), strategy_id=str(strategy),
                                    parameters={"period": 20, "short": False})
        json.dumps(report, allow_nan=False)
        self.assertEqual(report["parameters"], {"period": 20, "short": False})
        self.assertEqual(len(report["positions"]), 1)
        self.assertEqual([f["tradeId"] for f in report["fills"]], report["positions"][0]["tradeIds"])
        self.assertEqual([f["orderId"] for f in report["fills"]], ["O-3", "O-2"])
        result, = report["currencies"]
        self.assertEqual((Decimal(result["realizedPnl"]), Decimal(result["fees"]), result["closedCount"]), (8, 2, 1))
        self.assertEqual(result["curve"][-1]["time"], report["positions"][0]["closed"])
        self.assertEqual(report["balances"][0]["total"], "999887.00")

    def test_drawdown_uses_simultaneous_closes_and_zero_baseline(self):
        amounts = [(10, Decimal("-3")), (20, Decimal("7")), (20, Decimal("-2")), (30, Decimal("-4"))]
        result = PerformanceReports.currency_summary("USD", amounts, Decimal("0.50"), 9)
        self.assertEqual([point["pnl"] for point in result["curve"]], ["0", "-3", "2", "-2"])
        self.assertEqual((result["maxDrawdown"], result["closedCount"], result["winRate"]), ("4", 4, 0.25))
        self.assertAlmostEqual(result["profitFactor"], 7/9)
        empty = PerformanceReports.currency_summary("BNB", [], Decimal("0.1"), None)
        self.assertEqual((empty["curve"], empty["winRate"], empty["profitFactor"]), ([], None, None))


class DailyPublisherTest(unittest.IsolatedAsyncioTestCase):
    def test_oversize_import_does_not_block_following_captures(self):
        response = SimpleNamespace(returncode=3, stderr='{"error":{"httpStatus":413}}')
        with patch("quant.performance.subprocess.run", return_value=response) as run, \
             self.assertLogs("quant.performance", level="ERROR"):
            _import_report({"id": str(uuid4())}, "strategy.token", None)
        self.assertEqual(run.call_args.args[0], [
            "alphazonai", "performance", "import", "--report-file", "-", "--token-file", "strategy.token",
        ])

    async def test_retries_the_same_snapshot_before_capturing_again(self):
        report = {"id": str(uuid4()), "asOf": "2026-11-27T16:01:00+00:00"}
        response = SimpleNamespace(returncode=0)
        origin = "https://research.example"
        with patch("quant.performance.subprocess.run", side_effect=[OSError("offline"), response]) as send, \
             patch("quant.performance.asyncio.sleep") as sleep:
            with self.assertLogs("quant.performance"):
                await _deliver(report, "strategy.token", origin)
        self.assertEqual(send.call_count, 2)
        self.assertEqual(send.call_args_list[0], send.call_args_list[1])
        self.assertEqual(json.loads(send.call_args.kwargs["input"]), report)
        self.assertEqual(send.call_args.args[0], [
            "alphazonai", "performance", "import", "--report-file", "-", "--token-file", "strategy.token", "--url", origin,
        ])
        self.assertEqual(sleep.call_args_list[0].args, (300,))
        self.assertEqual(_next_capture(report["asOf"]).isoformat(), "2026-11-28T00:05:00+08:00")
        self.assertEqual(_next_capture("2026-11-27T16:05:00Z").isoformat(), "2026-11-29T00:05:00+08:00")

    def test_timeout_looks_up_id_before_resubmitting_and_429_honors_retry_after(self):
        report = {"id": str(uuid4())}
        timeout = SimpleNamespace(returncode=4, stderr='{"error":{"code":"REQUEST_TIMEOUT"}}')
        stored = SimpleNamespace(returncode=0, stdout=json.dumps({"data": report}))
        throttled = SimpleNamespace(returncode=4, stderr='{"error":{"httpStatus":429,"retryAfterMs":7500}}')
        with patch("quant.performance.subprocess.run", side_effect=[timeout, stored, throttled]) as run:
            self.assertIsNone(_import_report(report, "token", None))
            self.assertEqual(run.call_args.args[0], ["alphazonai", "performance", "show", "--id", report["id"]])
            self.assertEqual(_import_report(report, "token", None), 7.5)

    async def test_conflict_is_final_and_does_not_hold_tomorrows_capture(self):
        reports = [{"id": str(uuid4())}, {"id": str(uuid4())}]
        response = SimpleNamespace(returncode=4, stderr='{"error":{"httpStatus":409}}')
        issued = []
        delivered = asyncio.Event()

        def reject(*args, **kwargs):
            issued.append(json.loads(kwargs["input"])["id"])
            return response

        async def sleep(seconds):
            self.assertGreater(seconds, 0)
            await delivered.wait()
            delivered.clear()
            if len(issued) == 2:
                raise asyncio.CancelledError

        async def upload(fn, *args):
            result = fn(*args)
            delivered.set()
            return result

        with patch("quant.performance.performance_report", side_effect=reports) as capture, \
             patch("quant.performance.subprocess.run", side_effect=reject), \
             patch("quant.performance.asyncio.sleep", side_effect=sleep), \
             patch("quant.performance.asyncio.to_thread", side_effect=upload):
            with self.assertLogs("quant.performance"), self.assertRaises(asyncio.CancelledError):
                await publish_daily_performance(object(), mode="paper", account_id="SIM-001", strategy_id="Trend-001",
                                                token_file="strategy.token", parameters=lambda: {"period": 9})
        self.assertEqual(issued, [r["id"] for r in reports])
        self.assertEqual(capture.call_args.kwargs["parameters"], {"period": 9})

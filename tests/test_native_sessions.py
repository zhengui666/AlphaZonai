import json
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

from nautilus_trader.analysis import ReturnsVolatility, SharpeRatio
from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig, SimulationModule
from nautilus_trader.execution import FixedFeeModel, StaticLatencyModel
from nautilus_trader.model import AccountType, Money, OmsType, OrderSide, TimeInForce
from nautilus_trader.trading import Strategy

from native_inputs import equity, quote_tick

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.actor import check_callbacks
from nautilus_ext.sessions import TradingSessions
from strategy_backtest import SessionSchedule


EQUITY = equity(symbol="AAA", venue="XSIM")
OPEN = datetime(2026, 11, 25, 14, 30, tzinfo=timezone.utc)
MINUTE = 60_000_000_000
DAY = 1440 * MINUTE
START = int(OPEN.timestamp()) * 10**9


def session(day):
    t = START + day * DAY
    return dict(date=(OPEN + timedelta(days=day)).date().isoformat(), at_ns=str(t - MINUTE),
                open_ns=str(t), close_ns=str(t + (210 if day == 2 else 390) * MINUTE))


class NativeSessionsTest(unittest.TestCase):
    def replay(self, sessions, orders=(), end=None, deposit=False, resting=False, latency=None):
        trades = {START + d * DAY + minute * MINUTE: (side, price) for d, minute, side, price in orders}

        class Orders(Strategy):
            def on_order_event(self, event):
                self.publish_message("alphazonai.order", event)

            def on_start(self):
                self.subscribe_quotes(EQUITY.id)

            def on_quote(self, tick):
                if tick.ts_event in trades:
                    args = EQUITY.id, trades[tick.ts_event][0], EQUITY.make_qty(10)
                    if resting:
                        self.submit_order(self.order_factory.limit(*args, EQUITY.make_price(9)))
                    else:
                        self.submit_order(self.order_factory.market(*args, time_in_force=TimeInForce.IOC))

        class Deposit(SimulationModule):
            def process(self, now, context):
                return [Money.from_str("100 USD")] if now == start else []

        engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
        self.addCleanup(engine.dispose)
        engine.add_venue(EQUITY.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                         fee_model=FixedFeeModel(Money.from_str("1 USD")), latency_model=latency,
                         modules=[Deposit()] if deposit else None)
        engine.add_instrument(EQUITY)
        start = int(sessions[0]["at_ns"]) - 1
        end = end or int(sessions[-1]["close_ns"]) + MINUTE
        prices = {start: 10, end: 10, **{t: p for t, (_, p) in trades.items()}}
        engine.add_data([quote_tick(EQUITY, p, p, ts_event=t, ts_init=t)
                         for t, p in sorted(prices.items())])
        engine.add_actor(SessionSchedule(sessions, [], start, end))
        actor = TradingSessions(venue=EQUITY.id.venue, portfolio=engine.portfolio)
        engine.add_actor(actor)
        if trades:
            engine.add_strategy(Orders())
        engine.run(start=start, end=end)
        check_callbacks()
        labels = {s["date"]: {"regime": s["regime"]} for s in sessions if "regime" in s}
        return json.loads(json.dumps(actor.report(labels or None), allow_nan=False))

    def test_native_stats_use_exact_closes_including_idle_early_close(self):
        days = [dict(session(d), regime=r) for d, r in [(0, "up"), (2, "up"), (5, "down")]]
        out = self.replay(days, [(0, 1, OrderSide.BUY, 10), (0, 2, OrderSide.SELL, 11.2)])
        self.assertEqual(out["invalidSessions"], [])
        self.assertEqual(out["zeroTradeDays"], 2)
        self.assertEqual(out["invalidZeroTradeDays"], 0)
        self.assertEqual(out["fills"], 2)
        self.assertEqual(float(out["openingBalance"]), 1000)
        self.assertEqual(float(out["latestBalance"]), 1010)
        self.assertEqual(float(out["maxFillExposure"]), 100)
        self.assertEqual([(r["date"], r["fills"]) for r in out["daily"]],
                         [("2026-11-25", 2), ("2026-11-27", 0), ("2026-11-30", 0)])
        for row, expected in zip(out["daily"], [0.01, 0, 0]):
            self.assertAlmostEqual(row["return"], expected)
        samples = {int(day["close_ns"]): r for day, r in zip(days, [0.01, 0.0, 0.0])}
        self.assertAlmostEqual(out["mean"], 0.0033333333333333335)
        self.assertAlmostEqual(out["stdDev"], ReturnsVolatility(period=1).calculate_from_returns(samples))
        self.assertAlmostEqual(out["annualizedSharpe"], SharpeRatio(period=252).calculate_from_returns(samples))
        self.assertAlmostEqual(out["regimes"]["up"]["mean"], 0.005)
        self.assertIsNone(out["regimes"]["down"]["annualizedSharpe"])

    def test_loss_uses_previous_close_after_idle_day(self):
        out = self.replay([session(0), session(2), session(5)], [
            (0, 1, OrderSide.BUY, 10), (0, 2, OrderSide.SELL, 11.2),
            (5, 1, OrderSide.BUY, 10), (5, 2, OrderSide.SELL, 9.19),
        ])
        self.assertEqual(float(out["latestBalance"]), 999.90)
        self.assertAlmostEqual(out["daily"][-1]["return"], -0.01)
        self.assertAlmostEqual(out["stdDev"], 0.01)
        self.assertAlmostEqual(out["annualizedSharpe"], 0)

    def test_monthly_cash_carries_across_idle_sessions_and_missing_month(self):
        out = self.replay([session(0), session(2), session(39), session(40)], [
            (0, 1, OrderSide.BUY, 10), (0, 2, OrderSide.SELL, 11.2),
            (40, 1, OrderSide.BUY, 10), (40, 2, OrderSide.SELL, 9.19),
        ])
        self.assertEqual(out["monthly"], [
            dict(month="2026-11", sessions=2, zeroTradeDays=1, netPnl="10.00", returnPct=0.01),
            dict(month="2027-01", sessions=2, zeroTradeDays=1, netPnl="-10.10", returnPct=-0.01),
        ])

    def test_no_fills_do_not_invent_sharpe(self):
        out = self.replay([session(i) for i in range(2512)])
        self.assertEqual((out["sessions"], out["zeroTradeDays"]), (2512, 2512))
        self.assertEqual(len(out["daily"]), 2512)
        self.assertEqual(out["mean"], 0)
        self.assertEqual(out["stdDev"], 0)
        self.assertIsNone(out["annualizedSharpe"])

    def test_native_cash_rejects_short_and_ledger_detects_external_deposit(self):
        rejected = self.replay([session(0)], [(0, 1, OrderSide.SELL, 10)])
        self.assertEqual(rejected["fills"], 0)
        self.assertEqual(rejected["invalidSessions"], [])
        deposited = self.replay([session(0)], deposit=True)
        self.assertIn("cash_mismatch", deposited["invalidSessions"][0]["reasons"])
        self.assertIsNone(deposited["daily"][0]["return"])

    def test_sale_at_early_close_is_late_even_if_flat_at_replay_end(self):
        out = self.replay([session(2)], [(2, 5, OrderSide.BUY, 10), (2, 210, OrderSide.SELL, 11)])
        self.assertEqual(out["outsideFills"], 1)
        self.assertIn("outside_session", out["invalidSessions"][0]["reasons"])
        self.assertIsNone(out["daily"][0]["return"])
        self.assertIsNone(out["mean"])

    def test_unfilled_buy_at_early_close_is_not_an_idle_return(self):
        for latency, reasons in [(None, ["locked_cash_at_close", "open_orders_at_close"]),
                                 (StaticLatencyModel(base_latency_nanos=2*MINUTE), ["inflight_orders_at_close"])]:
            with self.subTest(reasons=reasons):
                out = self.replay([session(2)], [(2, 209, OrderSide.BUY, 10)], resting=True, latency=latency)
                self.assertEqual(out["invalidSessions"], [{"date": "2026-11-27", "reasons": reasons}])
                self.assertEqual(out["zeroTradeDays"], 1)
                self.assertEqual(out["invalidZeroTradeDays"], 1)
                self.assertIsNone(out["daily"][0]["return"])
                self.assertIsNone(out["mean"])

    def test_inventory_or_missing_close_does_not_create_a_cash_return(self):
        out = self.replay([session(0)], [(0, 5, OrderSide.BUY, 10)])
        self.assertIn("open_at_close", out["invalidSessions"][0]["reasons"])
        self.assertIsNone(out["daily"][0]["return"])
        short = self.replay([session(0)], end=START + MINUTE)
        self.assertIn("missing_close", short["invalidSessions"][0]["reasons"])
        self.assertIsNone(short["latestBalance"])
        self.assertNotIn("monthly", short)

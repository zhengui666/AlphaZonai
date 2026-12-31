import json
import sys
import unittest
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

from nautilus_trader.backtest.config import BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.backtest.models import FixedFeeModel, LatencyModel
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.enums import AccountType, OmsType, OrderSide, TimeInForce
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import Money
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs
from nautilus_trader.trading.strategy import Strategy

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.costs import ExecutionCosts
from nautilus_ext.execution import CashExecution
from nautilus_ext.factor import Factor
from nautilus_ext.rank import RankIC
from strategy_backtest import SessionSchedule, VenueClock


STOCK = TestInstrumentProvider.equity(symbol="AAA", venue="XSIM")
T = 1_700_000_000_000_000_000
MS = 1_000_000


class NativeCostTest(unittest.TestCase):
    def replay(self, prices, orders, *, stock=STOCK, age=100*MS, size=100):
        class Orders(Strategy):
            def on_start(self):
                self.subscribe_quote_ticks(stock.id)
                for at in orders:
                    self.clock.set_time_alert_ns(str(at), T + at * MS, self.send)

            def send(self, event):
                qty, price = orders[int(event.name)]
                self.submit_order(self.order_factory.limit(
                    stock.id, OrderSide.BUY if qty > 0 else OrderSide.SELL,
                    stock.make_qty(abs(qty)), stock.make_price(price), time_in_force=TimeInForce.IOC))

        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
        self.addCleanup(engine.dispose)
        latency = LatencyModel(base_latency_nanos=10*MS)
        engine.add_venue(stock.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                         fee_model=FixedFeeModel(Money.from_str("1 USD"), charge_commission_once=True),
                         latency_model=latency, liquidity_consumption=True)
        engine.add_instrument(stock)
        engine.add_data([TestDataStubs.quote_tick(stock, bid, ask, size, size,
                                                  ts_event=T + at*MS - 1, ts_init=T + at*MS)
                         for at, bid, ask in prices])
        end = T + 1000*MS
        engine.add_actor(VenueClock({stock.id.venue.value: latency}, end))
        actor = ExecutionCosts(age)
        engine.add_actor(actor)
        engine.add_strategy(Orders())
        engine.run(start=T, end=end)
        return json.loads(json.dumps(actor.report(), allow_nan=False))

    def test_combined_close_attributes_overlapping_entries(self):
        out = self.replay([(100, 9, 10), (150, 9, 10), (200, 11, 12)],
                          {100: (2, 10), 150: (3, 10), 200: (-5, 11)})
        group = out["bySelection"]["unmatched"]
        self.assertEqual((group["decisions"], group["shares"], Decimal(group["net"])), (2, "5", 2))

    def test_crossing_and_price_drift_use_submission_quote(self):
        out = self.replay([(100, 9.99, 10), (105, 10, 10.02), (200, 10.10, 10.11), (205, 10.07, 10.08)],
                          {100: (3, 11), 200: (-3, 9)})
        self.assertEqual(out["status"], "reconciled")
        self.assertEqual((out["fills"], out["matchedFills"]), (2, 2))
        self.assertEqual({k: Decimal(v) for k, v in out["pnl"].items()},
                         dict(quoteSidePnl=Decimal(".30"), spreadCost=Decimal(".03"), fillVsQuoteCost=Decimal(".15"),
                              roundingCost=0, commission=2, beforeFees=Decimal(".15"), net=Decimal("-1.85")))
        self.assertEqual(Decimal(out["closingBalance"]), Decimal("998.15"))
        self.assertEqual(out["bySelection"]["unmatched"]["net"], out["cashEffect"])
        self.assertIsNone(out["bySelection"]["unmatched"]["paidMarkUsd"])
        buy = out["examples"][0]
        self.assertEqual(buy["submissionQuote"], dict(eventNs=str(T + 100*MS - 1), receiptNs=str(T + 100*MS),
                                                      bid="9.99", ask="10.00"))
        self.assertEqual((buy["submitNs"], buy["fillNs"]), (str(T + 100*MS), str(T + 110*MS)))
        self.assertEqual(buy["fillQuote"]["ask"], "10.02")

    def test_price_improvement_offsets_cost_and_locked_sale_is_eligible(self):
        out = self.replay([(100, 9.99, 10), (105, 9.97, 9.98), (200, 10, 10)], {100: (3, 11), 200: (-3, 9)})
        self.assertEqual(Decimal(out["pnl"]["fillVsQuoteCost"]), Decimal("-.06"))
        self.assertEqual(Decimal(out["pnl"]["spreadCost"]), Decimal(".015"))
        self.assertEqual(Decimal(out["pnl"]["beforeFees"]), Decimal(".06"))

    def test_partial_buy_and_missed_order_charge_only_filled_shares(self):
        out = self.replay([(100, 9.99, 10), (200, 10.01, 10.03), (300, 10.01, 10.03)],
                          {100: (8, 10), 200: (-3, 10), 300: (5, 9)}, size=3)
        self.assertEqual((out["submissions"], out["unfilledOrders"], out["partialOrders"]), (3, 1, 1))
        self.assertEqual(len(out["incompleteOrders"]), 2)
        self.assertEqual((out["matchedFills"], out["pendingOrders"]), (2, 0))
        self.assertEqual(out["examples"][0]["quantity"], "3")
        self.assertEqual(Decimal(out["pnl"]["spreadCost"]), Decimal(".045"))
        self.assertEqual(Decimal(out["cashEffect"]), Decimal("-1.97"))

    def test_native_cent_rounding_and_half_spread(self):
        equity = Equity.from_dict(dict(Equity.to_dict(STOCK), price_precision=4, price_increment="0.0001"))
        out = self.replay([(100, 9.9906, 10.0004), (200, 9.9906, 10.0004)],
                          {100: (10, 11), 200: (-10, 9)}, stock=equity)
        self.assertEqual(Decimal(out["pnl"]["roundingCost"]), Decimal("-.008"))
        self.assertEqual(Decimal(out["pnl"]["net"]), Decimal("-2.09"))

    def test_expired_reference_distinct_from_stale_fill_book(self):
        out = self.replay([(100, 9.99, 10), (105, 9.99, 10), (200, 10, 10.01)],
                          {100: (3, 11), 200: (-3, 9)}, age=7*MS)
        self.assertEqual((out["submissionQuotes"]["fresh"], out["expiredFills"]), (2, 2))
        self.assertEqual((out["fillQuotes"]["fresh"], out["fillQuotes"]["stale"]), (1, 1))
        self.assertTrue(out["cashReconciled"])
        self.assertEqual(out["status"], "unmatched")
        self.assertIsNone(out["pnl"])

    def test_new_quote_cannot_rescue_stale_submission(self):
        out = self.replay([(10, 9.99, 10), (105, 10, 10.01), (200, 10, 10.01)],
                          {100: (3, 11), 200: (-3, 9)}, age=20*MS)
        self.assertEqual(out["submissionQuotes"]["stale"], 1)
        self.assertEqual(out["fillQuotes"]["fresh"], 2)
        self.assertEqual(out["expiredFills"], 0)
        self.assertEqual(out["matchedFills"], 1)
        self.assertIsNone(out["pnl"])

    def test_unpriced_submission_open_position_and_no_fills(self):
        out = self.replay([(105, 9.99, 10), (200, 10, 10.01)], {100: (3, 11), 200: (-3, 9)})
        self.assertEqual(out["submissionQuotes"]["missing"], 1)
        self.assertEqual(out["matchedFills"], 1)
        self.assertIsNone(out["pnl"])
        opened = self.replay([(100, 9.99, 10)], {100: (3, 11)})
        self.assertEqual(opened["status"], "open_positions")
        self.assertIsNone(opened["pnl"])
        self.assertIsNone(opened["bySelection"])
        missed = self.replay([(100, 9.99, 10)], {100: (3, 9)})
        self.assertEqual(missed["status"], "no_fills")
        self.assertEqual(missed["unfilledOrders"], 1)
        order, = missed["incompleteOrders"]
        self.assertEqual((order["side"], order["quantity"], order["filledQuantity"]), ("BUY", "3", "0"))
        self.assertEqual(float(order["limitPrice"]), 9)
        self.assertEqual(order["submitNs"], str(T + 100*MS))
        self.assertEqual(float(order["closingQuote"]["ask"]), 10)
        self.assertIsNone(missed["pnl"])

    def test_paid_marks_on_funded_shares_and_missing_basket_retry_cash(self):
        class SelectBoth(Factor):
            def score(self, quotes):
                return {i: q.ask_price.raw for i, q in quotes.items()}

        a, b = STOCK, TestInstrumentProvider.equity(symbol="BBB", venue="XSIM")
        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
        self.addCleanup(engine.dispose)
        delay = LatencyModel(base_latency_nanos=10*MS)
        engine.add_venue(a.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                         fee_model=FixedFeeModel(Money.from_str("1 USD"), charge_commission_once=True),
                         latency_model=delay, liquidity_consumption=True)
        for i in (a, b):
            engine.add_instrument(i)
        end = T + 600*MS
        row = dict(date="2023-11-14", settlement_date="2023-11-16", at_ns=T-MS, open_ns=T, close_ns=end)
        data = SimpleNamespace(data_type=QuoteTick, instrument_id=None, instrument_ids=[a.id, b.id], start_time_nanos=T,
                               end_time_nanos=end)
        engine.add_actor(SessionSchedule([row], [data], T-MS, end))
        engine.add_actor(VenueClock({a.id.venue.value: delay}, end))
        age = 75*MS
        engine.add_actor(SelectBoth(offset_ns=100*MS, interval_ns=200*MS, horizon_ns=100*MS,
                                    max_age_ns=age, top=2, end_buffer_ns=MS))
        rank, costs = RankIC(age), ExecutionCosts(age)
        rank.selected_marks = costs.selected_marks
        engine.add_actor(rank)
        engine.add_actor(costs)
        engine.add_strategy(CashExecution(max_age_ns=age, retry_ns=30*MS))
        # First basket: partial A entry, B misses, A's planned sell misses then retries.
        # Second: A is priced, B has no new quote at 400 and sells in two later pieces.
        tape = [(100, a, 9.99, 10, 5), (100, b, 19.99, 20, 2), (105, a, 9.99, 10, 3), (105, b, 20, 21, 2),
                (200, a, 10.20, 10.21, 5), (200, b, 21, 22, 2), (205, a, 10.09, 10.10, 5), (230, a, 10.10, 10.11, 5),
                (300, a, 9.99, 10, 1), (300, b, 19.99, 20, 2), (400, a, 10.10, 10.11, 5),
                (430, b, 18, 19, 1), (460, b, 17, 18, 1)]
        engine.add_data([TestDataStubs.quote_tick(i, bid, ask, n, n, ts_event=T+t*MS, ts_init=T+t*MS)
                         for t, i, bid, ask, n in tape], validate=False)
        engine.run(start=T-MS, end=end)
        self.assertEqual(rank.report()["selectedMeasured"], 1)
        self.assertGreater(rank.report()["askToBid"]["selectedMean"], 0)
        result = costs.report()
        groups = result["bySelection"]
        self.assertEqual(groups["fullyPriced"], dict(decisions=1, purchases=1, fills=2, shares="3",
                         beforeFees="0.3", commission="2", net="-1.7", paidMarkUsd="0.6"))
        self.assertEqual(groups["missingMarks"], dict(decisions=1, purchases=2, fills=5, shares="3",
                         beforeFees="-4.9", commission="5", net="-9.9", paidMarkUsd=None))
        gap, = result["missingMarkExamples"]
        self.assertEqual(gap["basket"], groups["missingMarks"])
        self.assertEqual((gap["decisionNs"], gap["plannedExitNs"]), (str(T + 300*MS), str(T + 400*MS)))
        missing, = gap["missing"]
        self.assertEqual((missing["instrument"], missing["bought"]), (str(b.id), "2"))
        self.assertEqual(missing["latestQuote"]["receiptNs"], str(T + 300*MS))
        self.assertEqual(gap["lastSale"]["fillNs"], str(T + 470*MS))
        self.assertEqual(Decimal(gap["lastSale"]["price"]), Decimal(17))
        self.assertEqual(groups["unmatched"]["fills"], 0)
        self.assertEqual(Decimal(result["cashEffect"]), Decimal("-11.60"))
        self.assertEqual(result, costs.report())

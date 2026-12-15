"""Cash execution on synthetic, timestamped L1 events in the native backtest engine."""
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
import json
import sys
import unittest

from nautilus_trader.backtest.config import BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.backtest.models import FixedFeeModel, LatencyModel
from nautilus_trader.common.actor import Actor
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.enums import AccountType, OmsType, OrderSide, TimeInForce
from nautilus_trader.model.objects import Money
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.execution import CashExecution
from nautilus_ext.factor import Decision
from strategy_backtest import SessionSchedule, VenueClock

S = 1_000_000_000
DAY = 86_400 * S
T = int(datetime(2024, 1, 2, 14, 30, tzinfo=timezone.utc).timestamp()) * S
A, B = [TestInstrumentProvider.equity(symbol=s, venue="XSIM") for s in ("TESTA", "TESTB")]


def tick(offset, instrument=A, bid=9.99, ask=10, bid_size=100, ask_size=100, age=0):
    return TestDataStubs.quote_tick(instrument, bid, ask, bid_size, ask_size,
                                   ts_event=T + offset - age, ts_init=T + offset)


class Publisher(Actor):
    def __init__(self, selections):
        super().__init__()
        self.selections = selections

    def on_start(self):
        for i, (offset, exit_offset, ids) in enumerate(self.selections):
            self.clock.set_time_alert_ns(str(i), T + offset, self.publish)

    def publish(self, event):
        offset, exit_offset, ids = self.selections[int(event.name)]
        quotes = {iid: self.cache.quote_tick(iid) for iid in ids}
        self.msgbus.publish("factor.decision", Decision(T + offset, T + exit_offset, ids, quotes, {}))


class CashExecutionTest(unittest.TestCase):
    def replay(self, ticks, selections, *, days=1, close=6*S, **execution):
        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True)))
        self.addCleanup(engine.dispose)
        delay = LatencyModel(base_latency_nanos=10_000_000)
        engine.add_venue(A.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("101 USD")],
                         fee_model=FixedFeeModel(Money.from_str("1 USD"), charge_commission_once=True),
                         liquidity_consumption=True, latency_model=delay)
        for instrument in (A, B):
            engine.add_instrument(instrument)
        start, end = T - S, T + (days - 1) * DAY + close + S
        rows = [dict(date=f"2024-01-0{d+2}", settlement_date=f"2024-01-0{d+3}",
                     at_ns=str(T + d * DAY - S//2), open_ns=str(T + d * DAY),
                     close_ns=str(T + d * DAY + close)) for d in range(days)]
        data = SimpleNamespace(data_type=QuoteTick, instrument_id=None, instrument_ids=[A.id, B.id],
                               start_time_nanos=start, end_time_nanos=end)
        engine.add_data([tick(-S), *ticks, tick(end - T)])
        engine.add_actor(SessionSchedule(rows, [data], start, end))
        engine.add_actor(VenueClock({A.id.venue.value: delay}, end))
        engine.add_actor(Publisher(selections))
        strategy = CashExecution(allocation_divisor=1, retry_ns=S, **execution)
        engine.add_strategy(strategy)
        engine.run(start=start, end=end)
        orders = sorted(engine.cache.orders(), key=lambda o: (o.ts_init, str(o.instrument_id)))
        return orders, json.loads(json.dumps(strategy.report()))

    def test_release_from_actual_net_sales_and_idle_open(self):
        ticks = [tick(d*DAY + s*S) for d in range(3) for s in (1, 3)]
        signals = [(d*DAY + S, d*DAY + 3*S, (A.id,)) for d in range(3)]
        orders, report = self.replay(ticks, signals, days=3)
        self.assertEqual([o.ts_init for o in orders if o.side == OrderSide.BUY], [T + S, T + 2*DAY + S])
        self.assertEqual(report["unfunded"], 1)
        self.assertEqual(report["openPositions"], 0)
        self.assertEqual(report["pendingOrders"], 0)
        self.assertEqual(report["reservedUsd"], "0")
        orders, report = self.replay(ticks, signals[:2], days=3, release="open")
        self.assertEqual([o.ts_init for o in orders if o.side == OrderSide.BUY], [T + S, T + DAY + S])
        self.assertEqual(report["unsettledUsd"], "0")

    def test_basket_reserves_fees_blocks_overlap_and_does_not_replace_a_miss(self):
        ticks = [tick(S), tick(S, B), tick(S + 5_000_000, B, ask=11), tick(3*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id, B.id)), (S+1, 3*S, (A.id,))])
        self.assertEqual([int(o.quantity) for o in orders], [4, 4, 4])
        self.assertTrue(all(o.time_in_force == TimeInForce.IOC for o in orders))
        self.assertEqual(report["buyMissed"], 1)
        self.assertEqual(report["overlapping"], 1)
        self.assertEqual(report["unsettledUsd"], "38.96")
        self.assertEqual(report["openPositions"], 0)

    def test_partial_entry_missed_sale_and_depth_limited_retries_before_short_close(self):
        ticks = [tick(S, ask_size=5), tick(S + 5_000_000, ask_size=3),
                 tick(3*S), tick(3*S + 5_000_000, bid=9.98), tick(4*S, bid=9.97, bid_size=1),
                 tick(5*S, bid=9.96, bid_size=2)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], close=5*S + S//4)
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 0, 1, 2])
        self.assertTrue(all(o.is_reduce_only for o in orders[1:]))
        self.assertEqual(report["buyPartial"], 1)
        self.assertEqual(report["sellMissed"], 1)
        self.assertEqual(report["exitRetries"], 2)
        self.assertEqual(report["openPositions"], 0)

    def test_expired_at_arrival_and_no_execution_after_close(self):
        ticks = [tick(S, age=S), tick(2*S), tick(3*S, age=S), tick(4*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (2*S, 3*S, (A.id,))],
                                     max_age_ns=S, close=4*S)
        self.assertEqual(len(orders), 1)
        self.assertEqual(report["invalidEntryQuote"], 1)
        self.assertGreater(report["invalidExitQuote"], 0)
        self.assertEqual(report["openPositions"], 1)

    def test_last_retry_uses_new_quote_and_arrives_strictly_before_close(self):
        close = 3*S + S//2
        ticks = [tick(S), tick(3*S + S//4)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], close=close)
        self.assertEqual(report["invalidExitQuote"], 1)
        self.assertEqual(orders[-1].ts_last, T + close - 1)
        self.assertEqual(report["openPositions"], 0)

    def test_later_decision_at_old_retry_time_uses_only_remaining_settled_cash(self):
        ticks = [tick(S, ask_size=2), tick(3*S), tick(4*S), tick(5*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (4*S, 5*S, (A.id,))])
        self.assertEqual([int(o.quantity) for o in orders], [2, 2, 7, 7])
        self.assertEqual(report["fundingLimited"], 1)
        self.assertEqual(report["openPositions"], 0)

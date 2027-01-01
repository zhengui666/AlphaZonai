"""Exercise the shared factor actor on the native clock and quote cache."""
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
import sys
import unittest

from nautilus_trader.backtest.config import BacktestDataConfig, BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.enums import AccountType, OmsType
from nautilus_trader.model.objects import Money
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.factor import Factor, fresh_quote
from strategy_backtest import SessionSchedule, report_number

T = 1_700_000_000_000_000_000
DAY = 86_400_000_000_000
A, B, C = [TestInstrumentProvider.equity(symbol=s, venue="XSIM") for s in ("AAA", "BBB", "CCC")]


def tick(instrument, receipt, bid=10, ask=10.01, lag=0):
    return TestDataStubs.quote_tick(instrument, bid, ask, ts_event=T+receipt-lag, ts_init=T+receipt)


class Signal(Factor):
    def score(self, quotes):
        return {i: q.bid_price.raw - q.ask_price.raw for i, q in quotes.items()}


class FactorTest(unittest.TestCase):
    def test_exact_decimal_diagnostics(self):
        self.assertEqual(report_number(Decimal("0.0012345678901234567890")), "0.0012345678901234567890")
        with self.assertRaises(TypeError):
            report_number(Decimal("NaN"))

    def replay(self, factor, ticks, sessions=((100, (A, B)),), others=()):
        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True)))
        self.addCleanup(engine.dispose)
        engine.add_venue(A.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("6000 USD")])
        for inst in (A, B, C):
            engine.add_instrument(inst)
        engine.add_data(ticks)
        rows, configs, emitted = [], [], []
        for day, (length, members) in enumerate(sessions):
            start = T + DAY * day
            end = start + length
            rows.append(dict(date=f"2023-11-{14+day}", at_ns=str(start-5), open_ns=str(start),
                             close_ns=str(end), roster_value={str(i.id): day for i in members}))
            configs.append(BacktestDataConfig(catalog_path="/empty", data_cls="nautilus_trader.model.data:QuoteTick",
                                              instrument_ids=[str(i.id) for i in members], start_time=start, end_time=end))
        engine.add_actor(SessionSchedule(rows, configs, T-10, end))
        engine.add_actor(factor)
        for actor in others:
            engine.add_actor(actor)
        engine.kernel.msgbus.subscribe(topic="factor.decision", handler=emitted.append)
        engine.run(start=T-10, end=end)
        return emitted

    def test_signal_exit_clock_includes_last_second(self):
        second = 1_000_000_000
        signal = Signal(offset_ns=0, horizon_ns=second, max_age_ns=second, interval_ns=second)
        signal.mark_at_close = True
        events = self.replay(signal, [tick(A, 1), tick(A, 4*second)], ((4*second, (A,)),))
        self.assertEqual([event.at_ns - T for event in events], [0, second, 2*second, 3*second])
        self.assertEqual(events[-1].exit_ns, T + 4*second)

    def test_equal_receipts_at_cutoff_and_exact_spread_tie(self):
        signal = Signal(offset_ns=10, horizon_ns=12, max_age_ns=10, interval_ns=10,
                        end_buffer_ns=68)
        first, second = self.replay(signal, [tick(A, 9, ask=10.03), tick(A, 10, 1, 1.01, lag=2),
                                             tick(B, 10, 100, 100.01), tick(A, 11, ask=10.02)])
        self.assertEqual((first.at_ns, first.exit_ns, first.selected), (T+10, T+22, (A.id, B.id)))
        self.assertEqual(first.scores[A.id], first.scores[B.id])
        self.assertEqual(first.quotes[A.id].ts_event, T+8)
        self.assertEqual((second.at_ns, second.selected), (T+20, (B.id,)))
        self.assertEqual(signal.report()["ties"], 1)
        self.assertEqual(signal.report()["selected"], 2)
        with self.assertRaises(TypeError):
            first.scores[A.id] = 1
        with self.assertRaises(TypeError):
            first.quotes[A.id] = None
        with self.assertRaises(AttributeError):
            first.at_ns = T

    def test_close_relative_selection_and_roster_change(self):
        signal = Signal(offset_ns=-20, horizon_ns=15, max_age_ns=DAY*2, end_buffer_ns=5, min_names=2)
        first, second = self.replay(signal, [tick(A, 80), tick(B, 80, ask=10.02), tick(C, 80),
                                             tick(A, DAY+30), tick(B, DAY+30)],
                                    ((100, (A, B)), (50, (B, C))))
        self.assertEqual((first.exit_ns, first.selected), (T+95, (A.id,)))
        self.assertEqual((second.exit_ns, second.selected), (T+DAY+45, ()))
        self.assertEqual(list(second.quotes), [B.id])
        self.assertEqual(signal.session["roster_value"], {str(B.id): 1, str(C.id): 1})
        self.assertEqual(signal.report()["insufficient"], 1)

    def test_repeat_stops_before_close_and_skips_unusable_early_session(self):
        signal = Signal(offset_ns=10, horizon_ns=20, max_age_ns=10, interval_ns=10, end_buffer_ns=0,
                        max_decisions_per_session=1)
        rows = self.replay(signal, [tick(A, -1), tick(A, 10, lag=11), tick(B, 10), tick(B, DAY+10)],
                           ((50, (A, B)), (30, (A, B))))
        self.assertEqual([d.at_ns for d in rows], [T+10, T+20])
        self.assertTrue(all(list(d.quotes) == [B.id] for d in rows))

    def test_equal_fraction_and_decimal_at_top_two_cutoff(self):
        class Mixed(Factor):
            def score(self, quotes):
                return {A.id: 1.0, B.id: Fraction(1, 4), C.id: Decimal("0.25")}

        signal = Mixed(offset_ns=0, horizon_ns=1, max_age_ns=0, top=2, end_buffer_ns=0)
        row, = self.replay(signal, [tick(i, 0) for i in (A, B, C)], ((50, (A, B, C)),))
        self.assertEqual(row.selected, (A.id, B.id, C.id))
        self.assertEqual(signal.report()["ties"], 1)

    def test_latest_invalid_book_and_receipt_clock(self):
        locked = tick(A, 10, ask=10)
        signal = Signal(offset_ns=10, horizon_ns=10, max_age_ns=10)
        row, = self.replay(signal, [tick(A, 8), locked, tick(B, 10, lag=5)])
        self.assertEqual(list(row.quotes), [B.id])
        self.assertEqual(row.selected, (B.id,))
        self.assertTrue(fresh_quote(locked, T+10, 0, allow_locked=True))
        self.assertFalse(fresh_quote(tick(A, 10, lag=-1), T+11, 10))
        self.assertFalse(fresh_quote(tick(A, 11, lag=2), T+10, 10))
        self.assertFalse(fresh_quote(tick(A, 10, lag=5), T+10, 4))
        self.assertFalse(fresh_quote(tick(A, 10, ask=9), T+10, 1, allow_locked=True))

    def test_snapshot_components_share_quotes_and_keep_outputs_separate(self):
        params = dict(offset_ns=10, horizon_ns=5, max_age_ns=0, end_buffer_ns=0)
        left = Signal(component_id="left", **params)
        right = Signal(component_id="right", **params)
        right.topic = "factor.component.right"
        right._shared_feed = True
        row, = self.replay(left, [tick(A, 10), tick(B, 10, ask=10.03)], others=(right,))
        self.assertEqual(row.selected, (A.id,))
        self.assertEqual(left.report(), right.report())
        self.assertEqual(left.report()["picks"], {str(row.at_ns): str(A.id)})

    def test_reject_invalid_counts_and_scores(self):
        params = dict(offset_ns=10, horizon_ns=5, max_age_ns=0)
        for options in (dict(interval_ns=-1), dict(top=True)):
            with self.assertRaises(ValueError):
                Signal(**params, **options)
        signal = Signal(**params)
        for scores in ({B.id: 1}, {A.id: True}, {A.id: float("inf")}, {A.id: Decimal("NaN")}):
            with self.assertRaises(ValueError):
                signal.emit(T, {A.id: tick(A, 0)}, scores)

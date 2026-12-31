import json
import sys
import unittest
from decimal import Decimal
from fractions import Fraction
from pathlib import Path

from nautilus_trader.backtest.config import BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.common.actor import Actor
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.enums import AccountType, OmsType
from nautilus_trader.model.objects import Money
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.factor import Decision
from nautilus_ext.rank import RankIC, ranks


A, B, C, D = [TestInstrumentProvider.equity(symbol=s, venue="XSIM") for s in "ABCD"]
T = 1_700_000_000_000_000_000
S = 1_000_000_000


def quote(stock, at, bid, ask, event=None):
    return TestDataStubs.quote_tick(stock, bid, ask, ts_init=at, ts_event=at if event is None else event)


class NativeRankTest(unittest.TestCase):
    def replay(self, data, scores, selected, times=(T,), age=S, end=T + S + 1, split=False):
        class Publisher(Actor):
            def on_start(self):
                for stock in scores:
                    self.subscribe_quote_ticks(stock.id)
                for t in times:
                    self.clock.set_time_alert_ns(str(t), t, self.publish)

            def publish(self, event):
                t = event.ts_event
                d = Decision(t, t + S, tuple(s.id for s in selected),
                             {s.id: self.cache.quote_tick(s.id) for s in scores},
                             {s.id: v for s, v in scores.items()})
                if split:
                    d = Decision(d.at_ns, d.exit_ns, d.selected,
                                 {s.id: quote(s, t, 4, 5) for s in scores}, d.scores,
                                 {A.id: self.cache.quote_tick(A.id)})
                for _ in range(2):  # The same notification must not double-count a decision.
                    self.msgbus.publish(topic="factor.decision", msg=d)

        engine = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True), run_analysis=False))
        self.addCleanup(engine.dispose)
        engine.add_venue(A.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("6000 USD")])
        for stock in scores:
            engine.add_instrument(stock)
        engine.add_data(sorted(data, key=lambda q: q.ts_init))
        actor = RankIC(max_age_ns=age)
        engine.add_actor(actor)
        engine.add_actor(Publisher())
        engine.run(start=T - S, end=end)
        self.samples = actor.ic_samples()
        return json.loads(json.dumps(actor.report(), allow_nan=False))

    def test_exec_marks_use_only_separate_venue_quotes(self):
        data = [quote(A, T, 9, 10), quote(B, T, 8, 9),
                quote(A, T + S, 11, 12), quote(B, T + S, 10, 11)]
        out = self.replay(data, {A: 1, B: 2}, [A, B], split=True)
        self.assertEqual((out["priced"], out["missingEntry"], out["selectedMeasured"]), (1, 1, 0))
        a, b = out["examples"][0]["marks"]
        self.assertEqual(a["entryAsk"], "10.00")
        self.assertAlmostEqual(a["askToBid"], .1)
        self.assertIsNone(b["askToBid"])

    def test_midranks_are_exact_and_preserve_order(self):
        self.assertEqual(ranks([]), [])
        self.assertEqual(ranks([1.0, Decimal("0.5"), Fraction(1, 2), 1, Decimal("1.0000000000000000001")]),
                         [Fraction(7, 2), Fraction(3, 2), Fraction(3, 2), Fraction(7, 2), 5])

    def test_aligned_clocks_average_ties_and_use_last_exact_quote(self):
        data = [quote(s, T, 9.99, 10) for s in (A, B, C, D)]
        data += [quote(A, T + S, 9.98, 9.99), quote(B, T + S, 10, 10.01),
                 quote(C, T + S, 10, 10.01), quote(D, T + S, 7, 8),
                 quote(D, T + S, 10.01, 10.02), quote(D, T + S + 1, 1, 2)]
        out = self.replay(data, {A: 1, B: Decimal(1), C: 2, D: 3}, [D])
        self.assertEqual((out["decisions"], out["exits"], out["priced"]), (1, 1, 4))
        for name in ("askToBid", "midpoint"):
            self.assertAlmostEqual(out[name]["rankIC"], 5 / 6)
            self.assertEqual(out[name]["rankDecisions"], 1)
            self.assertEqual(self.samples[name], dict(utcDays=1, pricedPairs=4, firstAtNs=str(T),
                                                      lastAtNs=str(T), firstHorizonNs=str(S)))
        self.assertAlmostEqual(out["askToBid"]["selectedMean"], 0.001)
        mark = out["examples"][0]["marks"][0]
        self.assertEqual((mark["entryAsk"], mark["exitBid"], mark["exitReceiptNs"]), ("10.00", "10.01", str(T + S)))

    def test_midpoint_constant_does_not_mask_negative_crossing_or_reverse_sign(self):
        data = [quote(A, T, 9, 11), quote(B, T, 19.99, 20.01), quote(A, T + S, 10, 10),
                quote(B, T + S, 19.99, 20.01)]
        out = self.replay(data, {A: 1, B: 0}, [A])
        self.assertAlmostEqual(out["askToBid"]["rankIC"], -1)
        self.assertAlmostEqual(out["askToBid"]["selectedMean"], -1 / 11)
        self.assertEqual(out["midpoint"], dict(rankIC=None, rankDecisions=0, selectedMean=0))
        self.assertEqual(list(self.samples), ["askToBid"])

    def test_distinct_returns_with_the_same_float_still_rank(self):
        data = [quote(A, T, 99_999_999, 100_000_000), quote(B, T, 99_999_999, 100_000_000.01),
                quote(A, T + S, 1, 2), quote(B, T + S, 1, 2)]
        out = self.replay(data, {A: 2, B: 1}, [A, B])
        first, second = out["examples"][0]["marks"]
        self.assertEqual(first["askToBid"], second["askToBid"])
        self.assertEqual(out["askToBid"]["rankIC"], 1)

    def test_proportional_returns_tie_on_sparse_clocks(self):
        data = [quote(A, T - 1, 0.99, 1), quote(B, T - 1, 2.97, 3),
                quote(A, T + S - 1, 1.01, 1.02), quote(B, T + S - 1, 3.03, 3.06),
                quote(A, T + S + 1, 8, 9)]
        out = self.replay(data, {A: 5, B: 3}, [A, B], age=1)
        self.assertEqual(out["selectedMeasured"], 1)
        self.assertEqual(out["askToBid"], dict(rankIC=None, rankDecisions=0, selectedMean=0.01))
        self.assertIsNone(out["midpoint"]["rankIC"])

    def test_overlapping_observations_keep_separate_clocks(self):
        times = [T + i * S // 2 for i in range(4)]
        data = [quote(A, t, 9 + i, 10 + i) for i, t in enumerate(times)]
        out = self.replay(data, {A: 1}, [A], times, end=times[-1] + 1)
        self.assertEqual((out["priced"], out["pendingScored"], out["pendingSelected"]), (2, 2, 2))
        self.assertEqual([r["marks"][0]["exitBid"] for r in out["examples"][:2]], ["11.00", "12.00"])

    def test_partial_selection_missing_stale_locked_and_unchanged_receipts(self):
        data = [quote(s, T, 9, 10) for s in (A, B, C)] + [quote(D, T, 9, 9),
                quote(A, T + S, 11, 12), quote(B, T + S, 9, 10, event=T - 1)]
        out = self.replay(data, {A: 2, B: 2, C: 1, D: 0}, [A, B])
        self.assertEqual((out["priced"], out["missingEntry"], out["missingExit"]), (1, 1, 2))
        self.assertEqual((out["selectedPriced"], out["selectedUnpriced"], out["selectedMeasured"]), (1, 1, 0))
        self.assertEqual(out["examples"][0]["topTies"], 2)
        self.assertIsNone(out["examples"][0]["marks"][1]["askToBid"])
        self.assertEqual(out["askToBid"], dict(rankIC=None, rankDecisions=0, selectedMean=None))

    def test_abstention_pending_and_bounded_examples(self):
        times = [T + i * S for i in range(5)]
        out = self.replay([quote(A, t, 9, 10) for t in times], {A: 1}, [], times, end=times[-1] + 1)
        self.assertEqual((out["decisions"], out["exits"], out["pending"]), (5, 4, 1))
        self.assertEqual(out["selected"], 0)
        self.assertEqual([r["atNs"] for r in out["examples"]], list(map(str, times[:3])))


class ExactRanksTest(unittest.TestCase):
    def test_signed_ratios_ties_and_overflow(self):
        from random import Random
        from nautilus_ext.rank import _ratio_ranks, _python_ranks, _native_ranks
        rng = Random(123)
        bound = 2**127 - 1
        values = [(rng.randrange(-bound, bound), rng.randrange(1, bound)) for _ in range(1024)]
        values += [(0, 1), (0, 2), (-1, 3), (-2, 6), (bound, bound - 1),
                   (bound - 1, bound - 2), (-bound - 1, bound)]
        if _native_ranks is not None:
            self.assertEqual(_native_ranks(values), _python_ranks(values))
            self.assertEqual(_native_ranks([]), [])
            with self.assertRaises(ValueError):
                _native_ranks([(1, 0)])
        values.append((2**140, 2**150))
        self.assertEqual(_ratio_ranks(values), _python_ranks(values))

    def test_float_midranks_and_mixed_numeric_types(self):
        from nautilus_ext.rank import _double_ranks
        self.assertEqual(_double_ranks([1., 0., -0., -1., 1.]), [9, 5, 5, 2, 9])
        self.assertEqual(_double_ranks([float(2**53), 2**53+1, Fraction(1, 3), Decimal('0.3')]),
                         [6, 8, 4, 2])
        self.assertEqual(_double_ranks([1., 2.], key=lambda x: -x), [4, 2])


if __name__ == "__main__":
    unittest.main()

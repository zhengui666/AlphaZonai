import sys
import unittest
from pathlib import Path

from nautilus_trader.backtest.config import BacktestDataConfig, BacktestEngineConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.enums import AccountType, OmsType
from nautilus_trader.model.objects import Money
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.sampled_quotes import MINUTE_NS as M, SampledQuoteFactor
from strategy_backtest import SessionSchedule


A = TestInstrumentProvider.equity(symbol="A", venue="XSIM")
T = 1_700_000_000_000_000_000


def q(t, bid, ask):
    return TestDataStubs.quote_tick(A, bid, ask, ts_init=t, ts_event=t)


class Probe(SampledQuoteFactor):
    def __init__(self):
        super().__init__(offset_ns=2*M, horizon_ns=M//2, max_age_ns=M, top=1, min_names=1)
        self.samples = []

    def on_sampled_quote(self, tick):
        self.samples.append(tick)

    def score(self, quotes):
        return {i: x.ask_price.as_decimal() for i, x in quotes.items()}


class NativeSampledQuoteTest(unittest.TestCase):
    def replay(self, events):
        en = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True)))
        self.addCleanup(en.dispose)
        en.add_venue(A.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("6000 USD")])
        en.add_instrument(A)
        en.add_data(events)
        end=T+4*M
        row = dict(date="2024-01-02", settlement_date="2024-01-03", at_ns=str(T-1),
                   open_ns=str(T), close_ns=str(end))
        en.add_actor(SessionSchedule([row], [BacktestDataConfig(catalog_path="/unused",
                      data_cls="nautilus_trader.model.data:QuoteTick", instrument_ids=[str(A.id)],
                      start_time=T, end_time=end)], T-2, end))
        factor=Probe()
        en.add_actor(factor)
        decisions=[]
        en.kernel.msgbus.subscribe("factor.decision", decisions.append)
        en.run(start=T-2,end=end)
        self.assertEqual(len(decisions),1)
        return factor.samples, decisions[0]

    def test_boundary_event_only_updates_venue_side(self):
        samples, decision = self.replay([q(T+M-1,9,10), q(T+M,69,70),
            q(T+2*M-1,11,12), q(T+2*M,19,20), q(T+4*M,29,30)])
        self.assertEqual([(t.ts_init, t.ts_event, float(t.ask_price)) for t in samples[:2]],
                         [(T+M,T+M-1,10),(T+2*M,T+2*M-1,12)])
        self.assertEqual(float(decision.scores[A.id]),12)
        self.assertEqual(float(decision.pricing_quotes[A.id].ask_price),20)
        self.assertEqual(decision.pricing_quotes[A.id].ts_init,T+2*M)

    def test_conflicting_prior_book_does_not_promote_an_older_quote(self):
        samples, decision = self.replay([q(T+M-1,9,10), q(T+2*M-2,10,11), q(T+2*M-1,11,12),
             q(T+2*M-1,12,13), q(T+2*M,19,20), q(T+4*M,29,30)])
        self.assertNotIn(T+2*M, [s.ts_init for s in samples])
        self.assertFalse(decision.selected)
        self.assertEqual(decision.pricing_quotes,{})


    def test_conflicting_boundary_quote_is_not_an_execution_reference(self):
        _, decision = self.replay([q(T+M-1,9,10), q(T+2*M-1,11,12),
             q(T+2*M,19,20), q(T+2*M,20,21), q(T+4*M,29,30)])
        self.assertEqual(decision.selected,(A.id,))
        self.assertEqual(float(decision.scores[A.id]),12)
        self.assertEqual(decision.pricing_quotes,{})

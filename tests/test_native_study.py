"""An isolated Nautilus study reuses one set of factors with and without a cash account."""
from datetime import datetime, timezone
from decimal import Decimal
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from strategy_receiver import ReceiverError, receive
from nautilus_ext.factor import Decision
from nautilus_ext.study import EqualRanks

BASE = datetime(2024, 1, 2, tzinfo=timezone.utc)
SECOND = 1_000_000_000
OPEN = int(BASE.replace(hour=14, minute=30).timestamp()) * SECOND
SCORE = """
from nautilus_ext.factor import Factor

class Signal(Factor):
    def score(self, quotes):
        assert 'regime' not in self.session and 'outcome' not in self.session
        return {i: VALUE for i, q in quotes.items()}
"""


class NativeStudyTest(unittest.TestCase):
    def test_ensemble_preserves_unallocated_cash(self):
        signal = EqualRanks(3, offset_ns=0, horizon_ns=SECOND, max_age_ns=SECOND)
        a, b = [TestInstrumentProvider.equity(symbol=x, venue="XSIM").id for x in ("AAA", "BBB")]
        for weights in ({a: Decimal("0.2"), b: Decimal("0.3")}, {a: Decimal("0.4")}, None):
            signal.pending.append(Decision(OPEN, OPEN + SECOND, (a, b), {}, {}, entry_weights=weights))
        self.assertEqual(signal.entry_weights((a, b), {}, {}), {a: Decimal("0.3"), b: Decimal("0.15")})
        self.assertEqual(signal.entry_weights((a,), {}, {}), {a: Decimal("0.3")})
        signal.pending = signal.pending[-1:]
        self.assertIsNone(signal.entry_weights((a,), {}, {}))

    def test_receiver_requires_a_scheduled_study(self):
        profile = dict(allow=["backtest"])
        request = dict(schema=3, kind="backtest", id="2b26314a-cbc9-412c-8fc0-c5099214eadb",
                       start=BASE.isoformat(), end="2024-01-03T00:00:00Z", research_end=BASE.isoformat())
        with self.assertRaises(ReceiverError) as error:
            receive(profile, request)
        self.assertEqual(error.exception.code, "STRATEGY_PLAN_INVALID")

    @unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1",
                         "Native sandbox required")
    def test_one_signal_and_combination_with_aligned_chunks(self):
        with TemporaryDirectory() as root:
            catalog = ParquetDataCatalog(root)
            ids = []
            for symbol, price in (("AAA", 11), ("BBB", 9)):
                inst = TestInstrumentProvider.equity(symbol=symbol, venue="XSIM")
                ids.append(str(inst.id))
                catalog.write_data([inst])
                catalog.write_data([TestDataStubs.quote_tick(inst, price, price + 0.01,
                                    ts_event=t-1, ts_init=t)
                                    for t in (OPEN + SECOND, OPEN + 4*SECOND, OPEN + 6*SECOND)])
                kind = BarType.from_str(f"{inst.id}-1-MINUTE-LAST-EXTERNAL")
                p = inst.make_price(100)
                catalog.write_data([Bar(kind, p, p, p, p, inst.make_qty(price),
                                        OPEN + SECOND, OPEN + SECOND)])
            venue = dict(name="XSIM", account_type="CASH", oms_type="NETTING",
                         starting_balances=["6000 USD"], liquidity_consumption=True,
                         fee_model=dict(fee_model_path="nautilus_trader.backtest.models:FixedFeeModel",
                                        config_path="nautilus_trader.backtest.config:FixedFeeModelConfig",
                                        config=dict(commission="1 USD")),
                         latency_model=dict(latency_model_path="nautilus_trader.backtest.models:LatencyModel",
                                            config_path="nautilus_trader.backtest.config:LatencyModelConfig",
                                            config=dict(base_latency_nanos=10_000_000)))
            data = dict(data_cls="nautilus_trader.model.data:QuoteTick", instrument_ids=ids,
                        start_time=OPEN, end_time=OPEN + 6*SECOND)
            session = dict(date="2024-01-02", settlement_date="2024-01-04", at_ns=str(OPEN-SECOND),
                           regime="bad", outcome=1,
                           open_ns=str(OPEN), close_ns=str(OPEN+6*SECOND))
            profile = dict(allow=["backtest"], catalog=root, stream_by_day=True, session_schedule=[session],
                           run=dict(venues=[venue], data=[data], chunk_size=1))
            study = dict(windowed=True, config=dict(offset_ns=SECOND, horizon_ns=3*SECOND, max_age_ns=SECOND,
                                     end_buffer_ns=SECOND), execute=False, factors=[])
            request = dict(schema=3, kind="backtest", id="2b26314a-cbc9-412c-8fc0-c5099214eadb",
                           start=BASE.isoformat(), end="2024-01-03T00:00:00Z", research_end=BASE.isoformat(),
                           study=study)

            def replay():
                return receive(profile, request)["metrics"]["study"]

            study["factors"] = [dict(source=SCORE.replace("VALUE", "q.ask_price.raw"))]
            forecast = replay()
            self.assertNotIn("execution", forecast)
            self.assertEqual(forecast["coverage"]["quotedDays"], 1)
            self.assertEqual(forecast["coverage"]["observed"], 2)
            self.assertEqual(forecast["coverage"]["firstScheduled"], "2024-01-02")
            self.assertFalse(forecast["retrospective"])
            self.assertEqual(forecast["factor"]["examples"][0]["selected"], ["AAA.XSIM"])
            request["research_end"] = request["end"]
            with self.assertRaises(ReceiverError) as error:
                replay()
            self.assertEqual(error.exception.code, "STRATEGY_BACKTEST_DATES")
            study["retrospective"] = True
            study["execute"] = True
            profile["opening_snapshot"] = True
            account = replay()
            self.assertEqual(account["market"]["openingSnapshots"], 2)
            self.assertTrue(account["retrospective"])
            self.assertNotIn("regime", account["sessions"]["daily"][0])
            self.assertEqual(account["factor"], forecast["factor"])
            self.assertEqual(account["rank"], forecast["rank"])
            self.assertEqual(account["sessions"]["fills"], 2)
            self.assertEqual(account["sessions"]["invalidSessions"], [])
            self.assertEqual(account["costs"]["closingBalance"], account["sessions"]["latestBalance"])
            self.assertNotIn("dailyEquityAssessmentsUsd", account["execution"])
            profile["execution"] = dict(daily_equity_assessments={
                session["date"]: dict(sale_notional_rate="0.000001", share_rate="0.000001"),
            })
            assessed = replay()
            self.assertEqual(assessed["sessions"]["invalidSessions"], [])
            self.assertEqual(assessed["execution"]["dailyEquityAssessmentsUsd"], "0.02")
            self.assertEqual(assessed["costs"]["closingBalance"], assessed["sessions"]["latestBalance"])
            del profile["execution"]
            priced = account["costs"]["bySelection"]["fullyPriced"]
            self.assertEqual(priced["decisions"], 1)
            self.assertEqual(priced["paidMarkUsd"], priced["beforeFees"])
            study["factors"].append(dict(source=SCORE.replace("VALUE", "-q.bid_price.raw")))
            profile["benchmark"] = dict(instrument_id="AAA.XSIM", threshold=0.005)
            combined = replay()
            self.assertEqual(combined["sessions"]["daily"][0]["regime"], "unclassified")
            self.assertEqual(combined["factor"]["ties"], 1)
            self.assertAlmostEqual(combined["factor"]["rankCorrelations"][0]["mean"], -1)
            self.assertEqual(combined["sessions"]["zeroTradeDays"], 0)
            self.assertIsNotNone(combined["costs"]["bySelection"]["fullyPriced"]["paidMarkUsd"])
            self.assertEqual(combined["sessions"]["fills"], 4)
            self.assertIsNone(combined["sessions"]["annualizedSharpe"])
            study["rankWeights"] = [2, 1]
            weighted = replay()
            self.assertEqual(weighted["factor"]["examples"][0]["selected"], ["AAA.XSIM"])
            self.assertEqual(weighted["sessions"]["netPnl"], account["sessions"]["netPnl"])
            del study["rankWeights"]
            profile["run"]["data"].append(dict(data, data_cls="nautilus_trader.model.data:Bar",
                                               bar_spec="1-MINUTE-LAST"))
            with self.assertRaises(ReceiverError):
                replay()
            venue["bar_execution"] = False
            study["factors"] = [dict(source="from nautilus_trader.model.data import BarType\n" + SCORE.replace(
                "VALUE", 'int(self.cache.bar(BarType.from_str(f"{i}-1-MINUTE-LAST-EXTERNAL")).volume)'))]
            observed = replay()
            self.assertFalse(observed["market"]["barExecution"])
            self.assertEqual(observed["market"]["openingSnapshots"], 2)
            self.assertEqual(observed["factor"]["examples"][0]["selected"], ["AAA.XSIM"])
            self.assertEqual(observed["costs"], account["costs"])

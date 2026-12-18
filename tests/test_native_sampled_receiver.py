"""Opt-in receiver: separate sampled observations from raw execution references."""
import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from strategy_receiver import ReceiverError, describe, receive

OPEN = 1_704_205_800_000_000_000
S = 1_000_000_000
SIGNAL = """
from nautilus_ext.sampled_quotes import SampledQuoteFactor

class Signal(SampledQuoteFactor):
    def score(self, quotes):
        return {i:q.ask_price.as_decimal() for i,q in quotes.items()}
"""


def profile(root):
    return dict(allow=["backtest"], catalog=root, sampled_quotes={"execution_max_age_ns": S},
        session_schedule=[dict(date="2024-01-02", settlement_date="2024-01-04",
                at_ns=str(OPEN-S), open_ns=str(OPEN), close_ns=str(OPEN+240*S))],
        run=dict(chunk_size=1, venues=[dict(name="XSIM", account_type="CASH", oms_type="NETTING",
                starting_balances=["101 USD"], fee_model=dict(
                    fee_model_path="nautilus_ext.fees:PerShareBaseFeeModel",
                    config_path="nautilus_ext.fees:PerShareBaseFeeConfig",
                    config=dict(rate="0",minimum="0",cap_fraction="1")),
                latency_model=dict(latency_model_path="nautilus_trader.backtest.models:LatencyModel",
                    config_path="nautilus_trader.backtest.config:LatencyModelConfig",
                    config=dict(base_latency_nanos=10_000_000)))],
            data=[dict(data_cls="nautilus_trader.model.data:QuoteTick", instrument_ids=["AAA.XSIM"],
                       start_time=OPEN, end_time=OPEN+240*S)]))


def request(source=SIGNAL):
    return dict(schema=3, kind="backtest", id="2b26314a-cbc9-412c-8fc0-c5099214eadb",
        start="2024-01-02T00:00:00Z", end="2024-01-03T00:00:00Z", research_end="2024-01-02T00:00:00Z",
        study=dict(config=dict(offset_ns=60*S, horizon_ns=60*S, max_age_ns=60*S, min_names=1),
                   execute=True, factors=[dict(source=source)]))


class SampledReceiverTest(unittest.TestCase):
    def test_opt_in_is_explicit_and_requires_original_l1_selector_contract(self):
        with TemporaryDirectory() as root:
            p = Path(root) / "profile.json"
            good = profile(root)
            p.write_text(json.dumps(good))
            self.assertEqual(describe(p)["quoteSampling"], dict(seconds=60, executionMaxAgeNs=S))
            for bad in ({}, {"execution_max_age_ns": True}, {"execution_max_age_ns": -1}):
                with self.subTest(bad=bad):
                    p.write_text(json.dumps({**good, "sampled_quotes":bad}))
                    self.assertEqual(describe(p)["error"], "STRATEGY_PLAN_INVALID")
                    with self.assertRaisesRegex(ReceiverError, "explicit execution freshness"):
                        receive({**good, "sampled_quotes":bad},request())
            good["run"]["data"][0]["data_cls"]="nautilus_trader.model.data:TradeTick"
            p.write_text(json.dumps(good))
            self.assertEqual(describe(p)["error"],"STRATEGY_PLAN_INVALID")

    @unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1", "Native sandbox required")
    def test_sampled_components_keep_one_venue_input_and_cannot_mix(self):
        with TemporaryDirectory() as root:
            inst=TestInstrumentProvider.equity(symbol="AAA",venue="XSIM")
            catalog=ParquetDataCatalog(root)
            catalog.write_data([inst])
            def tick(t, bid, ask):
                return TestDataStubs.quote_tick(inst,bid,ask,ts_init=t,ts_event=t)
            catalog.write_data([tick(OPEN+60*S-100_000_000,9,10),
                                tick(OPEN+120*S,11,12),tick(OPEN+239*S,12,13)])
            req=request()
            req["study"]["factors"].append(dict(source=SIGNAL))
            out=receive(profile(root),req)["metrics"]
            self.assertEqual(out["filledOrders"],2)
            self.assertEqual(out["study"]["market"]["pricingQuotes"],"venue-quote")
            self.assertEqual(out["study"]["execution"]["openPositions"],0)
            req["study"]["factors"][1]["source"]=SIGNAL.replace(
                "from nautilus_ext.sampled_quotes import SampledQuoteFactor",
                "from nautilus_ext.factor import Factor").replace("Signal(SampledQuoteFactor)","Signal(Factor)")
            with self.assertRaises(ReceiverError):
                receive(profile(root),req)

    @unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1", "Native sandbox required")
    def test_receiver_uses_one_second_venue_age_on_minute_scores(self):
        for mode, age in (("too_old",1_200_000_000), ("expires_in_transit",995_000_000),
                          ("fresh",100_000_000), ("conflicting",100_000_000)):
            with self.subTest(mode=mode), TemporaryDirectory() as root:
                inst=TestInstrumentProvider.equity(symbol="AAA",venue="XSIM")
                catalog=ParquetDataCatalog(root)
                catalog.write_data([inst])
                def tick(t, bid=9, ask=10):
                    return TestDataStubs.quote_tick(inst,bid,ask,ts_init=t,ts_event=t)
                rows=[tick(OPEN+60*S-age)]
                if mode=="conflicting":
                    rows.append(tick(OPEN+60*S-age,10,11))
                rows.extend([tick(OPEN+120*S,11,12),tick(OPEN+239*S)])
                catalog.write_data(rows)
                out=receive(profile(root),request())["metrics"]
                study=out["study"]
                self.assertEqual(study["market"]["executionMaxAgeNs"],str(S))
                self.assertEqual(study["execution"]["maxAgeNs"],str(S))
                self.assertEqual(study["factor"]["selected"],int(mode!="conflicting"))
                self.assertEqual(study["execution"]["buyOrders"],int(mode=="fresh"))
                self.assertEqual(study["execution"]["invalidEntryQuote"],int(mode in ("too_old","expires_in_transit")))

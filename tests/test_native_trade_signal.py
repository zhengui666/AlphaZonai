"""Trade-only observations admit native signals, not quote ranks or cash execution."""
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.model.data import TradeTick
from nautilus_trader.model.enums import AggressorSide
from nautilus_trader.model.identifiers import TradeId
from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from strategy_receiver import ReceiverError, describe, receive

OPEN = 1704205800000000000
S = 1_000_000_000
SIGNAL = """
from nautilus_ext.factor import Factor
from nautilus_trader.model.identifiers import InstrumentId

class Signal(Factor):
    def on_start(self):
        self.trades = 0
        self.members = set()
        self.msgbus.subscribe("alphazonai.session", self.subscribe_session)

    def subscribe_session(self, row):
        self.session = row
        self.signal_inputs = row.get("signal_inputs")
        current = {InstrumentId.from_str(i) for i in row["instrument_ids"]}
        for i in self.members - current:
            self.unsubscribe_trade_ticks(i)
        for i in current - self.members:
            self.subscribe_trade_ticks(i)
        self.members = current

    def on_trade_tick(self, trade):
        if trade.instrument_id in self.members and (
            int(self.session["open_ns"]) <= trade.ts_event <= trade.ts_init < int(self.session["close_ns"])
        ):
            self.trades += 1

    def on_stop(self):
        self.msgbus.unsubscribe("alphazonai.session", self.subscribe_session)
        for i in self.members:
            self.unsubscribe_trade_ticks(i)

    def report(self):
        return {**super().report(), "diagnostics": {"trades": self.trades, "inputsPresent": self.signal_inputs is not None},
                "signal_inputs": self.signal_inputs}
"""


class TradeSignalTest(unittest.TestCase):
    def profile(self, root):
        return dict(allow=["backtest"], catalog=root,
                    session_schedule=[dict(date="2024-01-02", settlement_date="2024-01-04",
                                           at_ns=str(OPEN-S), open_ns=str(OPEN), close_ns=str(OPEN+6*S))],
                    run=dict(chunk_size=1, venues=[dict(name="XSIM", account_type="CASH", oms_type="NETTING",
                                                        starting_balances=["0 USD"], trade_execution=False)],
                             data=[dict(data_cls="nautilus_trader.model.data:TradeTick",
                                        instrument_ids=["AAA.XSIM"], start_time=OPEN, end_time=OPEN+6*S)]))

    def request(self, execute=False):
        return dict(schema=3, kind="backtest", id="2b26314a-cbc9-412c-8fc0-c5099214eadb",
                    start="2024-01-02T00:00:00Z", end="2024-01-03T00:00:00Z", research_end="2024-01-02T00:00:00Z",
                    study=dict(config=dict(offset_ns=2*S, horizon_ns=S, max_age_ns=S),
                               execute=execute, factors=[dict(source=SIGNAL)]))

    def test_discovery_and_execution_rejection(self):
        with TemporaryDirectory() as root:
            profile = self.profile(root)
            p = Path(root) / "profile.json"
            p.write_text(json.dumps(profile))
            result = describe(p)
            self.assertEqual(result["nameCount"], 1)
            self.assertEqual(result["inputs"], ["TradeTick"])
            self.assertEqual(result["dates"], ["2024-01-02"])
            with self.assertRaisesRegex(ReceiverError, "Cash execution requires explicit quote selectors") as e:
                receive(profile, self.request(execute=True))
            self.assertEqual(e.exception.code, "STRATEGY_PLAN_INVALID")
            profile["run"]["data"].append(dict(profile["run"]["data"][0],
                                               data_cls="nautilus_trader.model.data:OrderBookDelta"))
            p.write_text(json.dumps(profile))
            self.assertEqual(describe(p)["error"], "STRATEGY_PLAN_INVALID")

    def test_signal_inputs_invalid_or_future_are_rejected_at_admission(self):
        with TemporaryDirectory() as root:
            profile = self.profile(root)
            row = profile["session_schedule"][0]
            p = Path(root) / "profile.json"
            release = str(OPEN-S)
            valid = {"available_ns": release, "payload": {}}
            for bad, at in ((dict(valid, available_ns=str(OPEN-S+1)), release),
                            (dict(valid, available_ns=OPEN-S), release),
                            (dict(valid, available_ns="0"+release), release),
                            (dict(valid, payload=[]), release),
                            ({"available_ns": release}, release),
                            (dict(valid, payload={"nested": [float("nan")]}), release),
                            (valid, OPEN-S), (valid, "0"+release), (valid, None)):
                with self.subTest(bad=bad, at=at):
                    row["signal_inputs"], row["at_ns"] = bad, at
                    p.write_text(json.dumps(profile))
                    self.assertEqual(describe(p)["error"], "STRATEGY_PLAN_INVALID")
                    with self.assertRaisesRegex(ReceiverError, "Signal inputs must be available") as e:
                        receive(profile, self.request())
                    self.assertEqual(e.exception.code, "STRATEGY_PLAN_INVALID")

    @unittest.skipUnless(os.getenv("ALPHA_TEST_NATIVE") == "1", "Native sandbox required")
    def test_observes_real_native_events_without_marks_or_orders(self):
        with TemporaryDirectory() as root:
            inst = TestInstrumentProvider.equity(symbol="AAA", venue="XSIM")
            catalog = ParquetDataCatalog(root)
            catalog.write_data([inst])
            catalog.write_data([TradeTick(inst.id, inst.make_price(11), inst.make_qty(100),
                                          AggressorSide.BUYER, TradeId("1"), OPEN + S, OPEN + S)])
            profile = self.profile(root)
            unchanged = receive(profile, self.request())["metrics"]
            self.assertIsNone(unchanged["study"]["factor"]["signal_inputs"])
            row = profile["session_schedule"][0]
            envelope = {"available_ns": row["at_ns"], "payload": {"observation": {"value": 7}}}
            row["signal_inputs"] = envelope
            profile_path = Path(root) / "profile.json"
            profile_path.write_text(json.dumps(profile))
            self.assertEqual(describe(profile_path)["nameCount"], 1)
            result = receive(profile, self.request())["metrics"]
            self.assertEqual(result["study"]["factor"]["signal_inputs"], envelope)
            self.assertEqual(result["study"]["factor"]["diagnostics"], {"trades": 1, "inputsPresent": True})
            self.assertEqual(result["study"]["coverage"]["assigned"], 1)
            self.assertEqual(result["study"]["coverage"]["observed"], 0)
            self.assertEqual(result["orders"], 0)
            self.assertIsNone(result["study"]["rank"]["midpoint"]["rankIC"])
            self.assertEqual(result["study"]["rank"]["midpoint"]["rankDecisions"], 0)
            self.assertNotIn("execution", result["study"])

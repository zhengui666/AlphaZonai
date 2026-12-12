"""Local paired diagnostics through the real pinned worker and Bubblewrap."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

QUANT = Path(__file__).resolve().parents[1] / "quant"
sys.path.insert(0, str(QUANT))
from strategy_paired_diagnostic import canonical_digest, runtime_digest, snapshot_catalog

SOURCE = """
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.trading.strategy import Strategy

class Config(StrategyConfig, frozen=True):
    instrument: str
    mode: str

class Probe(Strategy):
    def on_start(self):
        self.iid = InstrumentId.from_str(self.config.instrument)
        self.inst = self.cache.instrument(self.iid)
        self.subscribe_quote_ticks(self.iid)
        self.n = 0

    def on_quote_tick(self, quote):
        self.n += 1
        if self.config.mode == "error":
            raise RuntimeError("private engine failure")
        if self.config.mode == "zero":
            return
        if self.n == 1 or (self.n == 2 and self.config.mode == "round-trip"):
            side = OrderSide.BUY if self.n == 1 else OrderSide.SELL
            self.submit_order(self.order_factory.market(self.iid, side, self.inst.make_qty(1),
                                                         time_in_force=TimeInForce.IOC))
"""


class PairedDiagnosticTest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("ALPHA_TEST_NATIVE") == "1" or
                         os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
    def test_exact_local_pair_and_fail_closed_invariants(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            p, m = root / "profile.json", root / "manifest.json"
            inst = TestInstrumentProvider.equity()
            catalog = root / "catalog"
            c = ParquetDataCatalog(str(catalog))
            t = int(datetime(2030, 4, 3, 15, tzinfo=timezone.utc).timestamp()) * 1_000_000_000
            c.write_data([inst] + [TestDataStubs.quote_tick(inst, 19.95, 20, 100, 100,
                          ts_event=t + i * 1_000_000_000, ts_init=t + i * 1_000_000_000) for i in range(4)])
            copied = root / "copy"
            copied.mkdir()
            input_pin = snapshot_catalog(str(catalog), copied)
            profile = {"catalog": str(catalog), "allow": ["backtest"], "allow_terminal_receipt": True,
                       "terminal_receipt_source_sha256": sha256(SOURCE.encode()).hexdigest(),
                       "run": {"venues": [{"name": "XNAS", "oms_type": "NETTING", "account_type": "CASH",
                                           "starting_balances": ["1000 USD"]}],
                               "data": [{"data_cls": "nautilus_trader.model.data:QuoteTick",
                                         "instrument_id": str(inst.id)}]}}

            def write(path, value):
                path.write_text(json.dumps(value, sort_keys=True))
                path.chmod(0o600)

            def seal(candidate, control):
                arms = {}
                for i, (arm, mode) in enumerate((("candidate", candidate), ("control", control)), start=1):
                    arms[arm] = {"id": f"00000000-0000-4000-8000-00000000000{i}", "plan": {
                        "title": "Synthetic diagnostic", "source": SOURCE, "strategyClass": "Probe",
                        "configClass": "Config", "config": {"instrument": str(inst.id), "mode": mode}}}
                manifest = {"version": 1, "id": "00000000-0000-4000-8000-000000000003",
                            "profileSha256": canonical_digest(profile), "inputSha256": input_pin, "runtimeSha256": runtime_digest(),
                            "start": "2030-04-03T14:00:00Z", "end": "2030-04-03T16:00:00Z",
                            "research_end": "2030-04-03T14:00:00Z", "arms": arms}
                write(m, manifest)
                write(p, {**profile, "paired_diagnostic": {"manifest": str(m),
                                                         "manifest_sha256": sha256(m.read_bytes()).hexdigest()}})
                return manifest

            def call(name="strategy_paired_diagnostic.py", input=None, options=()):
                return subprocess.run([sys.executable, str(QUANT / name), "--profile", str(p), *options],
                                      input=input, text=True, capture_output=True, timeout=40)

            manifest = seal("round-trip", "zero")
            pin = sha256(m.read_bytes()).hexdigest()
            pins = ("--expected-id", manifest["id"], "--expected-manifest-sha256", pin)
            bad_pin = call(options=(*pins[:-1], "0" * 64))
            self.assertNotEqual(bad_pin.returncode, 0)
            self.assertEqual(bad_pin.stdout, "")
            bad_id = call(options=(pins[0], manifest["arms"]["control"]["id"], *pins[2:]))
            self.assertNotEqual(bad_id.returncode, 0)
            self.assertEqual(bad_id.stdout, "")
            output = call(options=pins)
            self.assertEqual(output.returncode, 0, output.stderr)
            receipt = json.loads(output.stdout)
            self.assertEqual(receipt["status"], "completed_terminal_diagnostics")
            self.assertFalse(receipt["coverageAndBudgetAttested"])
            self.assertEqual(receipt["invariants"]["inputSha256"], input_pin)
            self.assertEqual(receipt["invariants"]["runtimeSha256"], runtime_digest())
            a, b = (receipt["arms"][x] for x in ("candidate", "control"))
            self.assertEqual((a["outcome"], a["filledOrders"], a["flat"]), ("completed_with_fills", 2, True))
            self.assertEqual((b["outcome"], b["filledOrders"], b["flat"]), ("completed_no_fills", 0, True))
            for text in ("pnl", "returns", "source", "orderId", "validated", "bundle"):
                self.assertNotIn(text, output.stdout)
            manifest["arms"]["candidate"], manifest["arms"]["control"] = manifest["arms"]["control"], manifest["arms"]["candidate"]
            write(m, manifest)
            self.assertEqual(call().stdout, "")
            seal("round-trip", "unresolved")
            output = call()
            self.assertEqual(output.returncode, 0, output.stderr)
            receipt = json.loads(output.stdout)
            self.assertEqual(receipt["status"], "unresolved")
            self.assertEqual(receipt["arms"]["control"]["outcome"], "unresolved_terminal")
            self.assertEqual(receipt["arms"]["control"]["openPositions"], 1)
            seal("round-trip", "error")
            failure = call()
            self.assertNotEqual(failure.returncode, 0)
            self.assertEqual(failure.stdout, "")
            self.assertNotIn("private engine failure", failure.stderr)
            manifest = seal("round-trip", "zero")
            ps = json.loads(p.read_bytes())
            ps["run"]["venues"][0]["starting_balances"] = ["1001 USD"]
            write(p, ps)
            self.assertEqual(call().stdout, "")
            seal("round-trip", "zero")
            (catalog / "extra.parquet").write_bytes(b"not in the pinned catalog")
            self.assertEqual(call().stdout, "")
            unsupported = call("strategy_receiver.py", input=json.dumps(
                {"schema": 3, "kind": "paired_diagnostic", "id": manifest["id"]}))
            self.assertEqual(unsupported.stdout, "")
            self.assertNotEqual(unsupported.returncode, 0)

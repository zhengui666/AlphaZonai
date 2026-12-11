"""Round-trip using an arbitrary generated-style module and the native Nautilus engine."""
from datetime import datetime, timezone
from pathlib import Path
import json
import os
import subprocess
import sys
from time import monotonic
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider

RECEIVER = Path(__file__).resolve().parents[1] / "quant" / "strategy_receiver.py"
ID = "23fe0453-c85f-4d64-a199-75f54ac7b180"
MODULE = "alpha_strategy_" + ID.replace("-", "")
SOURCE = '''
import os
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.data import BarType
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.objects import Quantity
from nautilus_trader.trading.strategy import Strategy

assert "ALPHA_TEST_STAGE_PHASE" not in os.environ
assert not os.path.isdir("/workspace")

class FixtureConfig(StrategyConfig, frozen=True):
    bar_type: str

class FixtureStrategy(Strategy):
    def __init__(self, config):
        super().__init__(config)
        self.n = 0
        self.bt = BarType.from_str(config.bar_type)

    def on_start(self):
        self.subscribe_bars(self.bt)

    def on_bar(self, bar):
        self.n += 1
        if self.n in (3,6):
            side = OrderSide.BUY if self.n == 3 else OrderSide.SELL
            order = self.order_factory.market(self.bt.instrument_id, side, Quantity.from_str("0.010"),
                                              time_in_force=TimeInForce.IOC, reduce_only=self.n == 6)
            self.submit_order(order)
'''


class StrategyDeliveryTest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox/SSH CI runner required")
    def test_native_backtest_and_stage_on_distinct_instances(self):
        with TemporaryDirectory() as sandbox:
            root = Path(sandbox)
            instrument = TestInstrumentProvider.btcusdt_perp_binance()
            bar_type = BarType.from_str(f"{instrument.id}-1-MINUTE-LAST-EXTERNAL")
            catalog_dir = root / "catalog"
            catalog_dir.mkdir()
            catalog = ParquetDataCatalog(str(catalog_dir))
            ts = int(datetime(2025, 3, 2, tzinfo=timezone.utc).timestamp()) * 1_000_000_000
            closes = [40_000, 41_000, 42_000, 43_000, 44_000, 42_000, 40_000, 43_000, 45_000, 44_000]
            bars = [
                Bar(bar_type, instrument.make_price(x), instrument.make_price(x + 10), instrument.make_price(x - 10),
                    instrument.make_price(x), instrument.make_qty(2), ts + i * 60_000_000_000, ts + i * 60_000_000_000)
                for i, x in enumerate(closes)
            ]
            catalog.write_data([instrument])
            catalog.write_data(bars)
            stage_dir = root / "deployment-receiver"
            stage_dir.mkdir()

            def receiver(profile, request):
                p = root / f'{profile["instance"]}.json'
                p.write_text(json.dumps(profile))
                return subprocess.run([sys.executable, str(RECEIVER), "--profile", str(p)],
                                      input=json.dumps({"schema": 2, "id": ID, **request}), text=True,
                                      env={**os.environ, "ALPHA_TEST_STAGE_PHASE": "1"},
                                      capture_output=True, timeout=30)

            backtest = {"instance": "research", "allow": ["backtest"], "catalog": str(catalog_dir),
                        "run": {"chunk_size": 1000,
                                "venues": [{"name": "BINANCE", "account_type": "MARGIN", "oms_type": "NETTING", "starting_balances": ["10000 USDT"]}],
                                "data": [{"data_cls": "nautilus_trader.model.data:Bar", "bar_types": [str(bar_type)]}]}}
            plan = {"title": "Generated strategy test", "source": SOURCE, "strategyClass": "FixtureStrategy",
                    "configClass": "FixtureConfig", "config": {"bar_type": str(bar_type)}}
            req = {"kind": "backtest", "plan": plan, "start": "2025-03-02T00:00:00Z",
                   "end": "2025-03-03T00:00:00Z", "research_end": "2025-03-02T00:00:00Z"}
            rejected = receiver(backtest, {**req, "research_end": "2025-03-02T01:00:00Z"})
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("non-overlapping", rejected.stderr)
            started = monotonic()
            completed = receiver(backtest, req)
            self.assertEqual(completed.returncode, 0, completed.stderr + completed.stdout)
            result = json.loads(completed.stdout)
            self.assertGreaterEqual(result["metrics"]["filledOrders"], 2)
            self.assertGreaterEqual(result["metrics"]["replayMs"], 0)
            self.assertLessEqual(result["metrics"]["replayMs"], (monotonic() - started) * 1000)
            self.assertEqual(result["source"], SOURCE)
            bundle = {"schema": 2, "id": ID, "nautilus": "1.231.0", "plan": plan,
                      "strategy": result["strategy"], "backtest": result}
            live = {"instance": "separate-runtime", "allow": ["stage"], "staging_dir": str(stage_dir)}
            changed = {**bundle, "plan": {**plan, "source": SOURCE + "\n# tampered"}}
            self.assertNotEqual(receiver(live, {"kind": "stage", "bundle": changed}).returncode, 0)
            self.assertFalse((stage_dir / ID).exists())
            for _ in range(2):
                staged = receiver(live, {"kind": "stage", "bundle": bundle})
                self.assertEqual(staged.returncode, 0, staged.stderr)
                receipt = json.loads(staged.stdout)
                self.assertEqual(receipt["instance"], "separate-runtime")
                self.assertFalse(receipt["activated"])
            self.assertEqual(json.loads((stage_dir / ID / "importable-strategy.json").read_text()), result["strategy"])
            self.assertEqual((stage_dir / ID / (MODULE + ".py")).read_text(), result["source"])
            self.assertEqual(sorted(x.name for x in stage_dir.iterdir()), [ID])
            from ssh_receiver import exercise_ssh
            exercise_ssh(root, backtest, live, {**req, "id": ID}, result["source"])


class ZeroFillDeliveryTest(unittest.TestCase):
    @unittest.skipUnless(os.environ.get("ALPHA_TEST_NATIVE") == "1" or
                         os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
    def test_completed_zero_fill_is_not_stage_evidence(self):
        from nautilus_trader.test_kit.stubs.data import TestDataStubs

        with TemporaryDirectory() as sandbox:
            root = Path(sandbox)
            catalog_dir = root / "catalog"
            catalog = ParquetDataCatalog(str(catalog_dir))
            inst = TestInstrumentProvider.equity()
            ts = int(datetime(2030, 1, 3, 15, tzinfo=timezone.utc).timestamp()) * 1_000_000_000
            catalog.write_data([inst] + [TestDataStubs.quote_tick(
                inst, 19.95, 20, 500, 500, ts_event=ts+i, ts_init=ts+i) for i in range(10)])
            profile = root / "native.json"
            stage_dir = root / "stage"
            stage_dir.mkdir()
            profile.write_text(json.dumps({"catalog": str(catalog_dir), "instance": "synthetic",
                "allow": ["backtest", "stage"], "staging_dir": str(stage_dir),
                "run": {"venues": [{"name": "XNAS", "oms_type": "NETTING", "account_type": "CASH",
                                    "starting_balances": ["5000 USD"]}],
                        "data": [{"data_cls": "nautilus_trader.model.data:QuoteTick",
                                  "instrument_id": str(inst.id)}]}}))
            source = """
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.trading.strategy import Strategy

class Cfg(StrategyConfig, frozen=True):
    instrument: str
    mode: str

class Probe(Strategy):
    def on_start(self):
        self.iid = InstrumentId.from_str(self.config.instrument)
        self.inst = self.cache.instrument(self.iid)
        self.subscribe_quote_ticks(self.iid)
        self.once = False

    def on_quote_tick(self, quote):
        if self.once:
            return
        self.once = True
        mode = self.config.mode
        if mode == "error":
            raise RuntimeError("synthetic replay failure")
        if mode == "no-attempt":
            return
        order = self.order_factory.limit(self.iid, OrderSide.BUY, self.inst.make_qty(1),
                        self.inst.make_price(20 if mode == "filled" else 19),
                        time_in_force=TimeInForce.GTC if mode == "open" else TimeInForce.IOC)
        self.submit_order(order)
"""
            common = {"schema": 2, "kind": "backtest", "id": ID, "start": "2030-01-03T14:00:00Z",
                      "research_end": "2030-01-03T14:00:00Z", "end": "2030-01-03T16:00:00Z"}

            def receiver(request):
                return subprocess.run([sys.executable, str(RECEIVER), "--profile", str(profile)],
                                      input=json.dumps(request), text=True, capture_output=True, timeout=20)

            def replay(mode, **options):
                plan = {"title": "Generic fixture", "source": source, "strategyClass": "Probe", "configClass": "Cfg",
                        "config": {"instrument": str(inst.id), "mode": mode}}
                return receiver({**common, "plan": plan, **options}), plan

            legacy, _ = replay("canceled")
            self.assertNotEqual(legacy.returncode, 0)
            self.assertIn("No executed orders in backtest", legacy.stderr)
            for mode, orders in [("no-attempt", 0), ("canceled", 1)]:
                result, plan = replay(mode, allow_zero_fills=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                receipt = json.loads(result.stdout)
                self.assertEqual(receipt["metrics"]["orders"], orders)
                self.assertEqual(receipt["metrics"]["filledOrders"], 0)
                self.assertEqual(receipt["metrics"]["disposition"], "completed_no_fills")
                self.assertGreater(receipt["metrics"]["iterations"], 0)
                bundle = {"schema": 2, "id": ID, "nautilus": "1.231.0", "plan": plan,
                          "strategy": receipt["strategy"], "backtest": receipt}
                response = receiver({"schema": 2, "id": ID, "kind": "stage", "bundle": bundle})
                self.assertNotEqual(response.returncode, 0)
                self.assertFalse((stage_dir / ID).exists())
            filled, _ = replay("filled", allow_zero_fills=True)
            self.assertEqual(filled.returncode, 0, filled.stderr)
            receipt = json.loads(filled.stdout)
            self.assertEqual(receipt["metrics"]["filledOrders"], 1)
            self.assertNotIn("disposition", receipt["metrics"])
            for mode, details, expected in [
                ("error", {}, "synthetic replay failure"),
                ("open", {}, "terminal state"),
                ("no-attempt", {"end": "2030-01-03T14:01:00Z"}, "Native isolated backtest failed"),
                ("no-attempt", {"allow_zero_fills": "true"}, "Invalid allow_zero_fills option"),
            ]:
                result, _ = replay(mode, **{"allow_zero_fills": True, **details})
                self.assertNotEqual(result.returncode, 0, mode)
                self.assertIn(expected, result.stderr, mode)

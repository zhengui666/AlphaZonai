"""Exercise opted-in native session receipts through the actual sandbox receiver."""
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase, main, skipUnless
import json
import os
import subprocess
import sys

from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import strategy_receiver
from session_policy import validate_policy

S = 10**9
T = 1_700_000_000 * S
INST = TestInstrumentProvider.equity(symbol="ZZTEST", venue="XSIM")

SOURCE = f"""
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.trading.strategy import Strategy
class Cfg(StrategyConfig, frozen=True):
    buys: list[int]
    sells: list[int]
class Fixture(Strategy):
    def on_start(self):
        self.iid = InstrumentId.from_str({str(INST.id)!r})
        self.inst = self.cache.instrument(self.iid)
        self.subscribe_quote_ticks(self.iid)
    def on_quote_tick(self, tick):
        if tick.ts_init in self.config.buys:
            side = OrderSide.BUY
        elif tick.ts_init in self.config.sells:
            side = OrderSide.SELL
        else:
            return
        order = self.order_factory.market(self.iid, side, self.inst.make_qty(1), time_in_force=TimeInForce.IOC)
        self.submit_order(order)
"""


def policy(windows):
    return {"version": 1, "calendar": "fixture-v1", "coverageSha256": "a"*64,
            "maxCloseQuoteAgeNs": str(S//2),
            "windows": [[str(T+a), str(T+b)] for a,b in windows]}


class SessionPolicyTest(TestCase):
    def test_geometry_and_half_open_windows(self):
        p = policy([(0, 4*S), (4*S, 8*S)])
        self.assertEqual(len(validate_policy(p, T, T+9*S)), 64)
        for windows in ([(0, 4*S), (3*S, 8*S)], [(0, 9*S+1)], [(0, S//2)]):
            with self.assertRaisesRegex(ValueError, "window geometry"):
                validate_policy(policy(windows), T, T+9*S)


@skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
class NativeSessionAuditTest(TestCase):
    def backtest(self, buys, sells, windows=None, required=True, quotes=None, cash=False):
        with TemporaryDirectory() as tmp:
            catalog = ParquetDataCatalog(tmp)
            catalog.write_data([INST])
            if quotes is None:
                quotes = [0, S, 2*S, 4*S-1, 4*S, 4*S+1, 5*S, 6*S, 7*S, 8*S, 9*S-1, 9*S]
            pairs = [t if isinstance(t, tuple) else (t,t) for t in quotes]
            catalog.write_data([TestDataStubs.quote_tick(INST, 9.99, 10, ts_event=T+e, ts_init=T+j) for j,e in pairs])
            profile = {"allow": ["backtest"], "catalog": tmp,
                       "run": {"venues": [{"name": str(INST.id.venue), "account_type": "CASH",
                                            "oms_type": "NETTING", "starting_balances": ["1000 USD"]}],
                               "data": [{"data_cls": "nautilus_trader.model.data:QuoteTick",
                                         "instrument_id": str(INST.id)}]}}
            if windows is not None:
                profile["session_audit"] = policy(windows)
            if cash:
                profile["cash_audit_checkpoints"] = [str(T+S//2),str(T+9*S-1)]
            path = Path(tmp) / "profile.json"
            path.write_text(json.dumps(profile))
            def stamp(delta):
                return datetime.fromtimestamp((T+delta)//S, timezone.utc).isoformat()
            request = {"schema": 2, "kind": "backtest", "id": "23fe0453-c85f-4d64-a199-75f54ac7b180",
                       "start": stamp(0), "end": stamp(10*S), "research_end": stamp(-S),
                       "require_session_audit": required, "require_cash_audit": cash,
                       "plan": {"title": "Session audit fixture", "source": SOURCE, "strategyClass": "Fixture",
                                "configClass": "Cfg",
                                "config": {"buys": [T+x for x in buys], "sells": [T+x for x in sells]}}}
            return subprocess.run([sys.executable, strategy_receiver.__file__, "--profile", str(path)],
                                  input=json.dumps(request), text=True, capture_output=True, timeout=30)

    def success(self, result):
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)["metrics"]

    def reject(self, result, error):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(error, result.stderr)

    def test_flat_daily_receipt_can_coexist_with_cash_audit(self):
        windows = [(0,4*S),(6*S,9*S)]
        receipt = self.success(self.backtest([S,7*S],[4*S-1,8*S],windows,cash=True))
        self.assertEqual(receipt["cashAudit"]["status"], "reconciled")
        self.assertEqual(receipt["sessionAudit"], {
            "version":1, "status":"reconciled", "calendar":"fixture-v1", "coverageSha256":"a"*64,
            "policySha256":validate_policy(policy(windows), T,T+10*S), "sessions":2, "fills":4})

    def test_cut_cut_plus_ns_and_gap_fills_rejected(self):
        for outside in (4*S,4*S+1,5*S):
            with self.subTest(offset=outside):
                self.reject(self.backtest([S],[outside],[(0,4*S),(6*S,9*S)]),
                            "fill outside a regular session")

    def test_nonflat_day_cannot_be_repaired_in_next_session(self):
        # A fill at the next open is in-session, but cannot flatten the preceding session.
        self.reject(self.backtest([S],[4*S],[(0,4*S),(4*S,9*S)]),"non-flat inventory at close")
        self.reject(self.backtest([S],[],[(0,4*S)]),"non-flat inventory at close")

    def test_flat_cache_with_truncated_feed_remains_unresolved(self):
        self.reject(self.backtest([S],[2*S],[(0,4*S)],quotes=[0,S,2*S]),"lacks near-close quote evidence")

    def test_recent_processing_cannot_rescue_stale_or_future_quote_events(self):
        for receipt,event,valid in ((4*S-1,2*S,False),(4*S-2,4*S-1,False),(4*S-1,4*S-2,True)):
            with self.subTest(receipt=receipt,event=event):
                result = self.backtest([S],[2*S],[(0,4*S)],quotes=[0,S,2*S,(receipt,event)])
                if valid:
                    self.assertEqual(self.success(result)["sessionAudit"]["status"], "reconciled")
                else:
                    self.reject(result,"lacks near-close quote evidence")

    def test_legacy_compatibility_and_required_fail_closed(self):
        self.reject(self.backtest([S],[4*S]),"Session audit required but not configured")
        receipt = self.success(self.backtest([S],[4*S],required=False))
        self.assertEqual(receipt["filledOrders"],2)
        self.assertNotIn("sessionAudit",receipt)


if __name__ == "__main__":
    main()

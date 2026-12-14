"""Exercise opted-in native session receipts through the actual sandbox receiver."""
from datetime import datetime, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, main, skipUnless
import json
import os
import subprocess
import sys

from nautilus_trader.backtest.config import BacktestRunConfig
from nautilus_trader.model.events import OrderFilled
from nautilus_trader.model.identifiers import PositionId
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs
from nautilus_trader.test_kit.stubs.events import TestEventStubs
from nautilus_trader.test_kit.stubs.execution import TestExecStubs

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import strategy_receiver
from session_policy import validate_policy
from strategy_session_audit import SessionAudit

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


def policy(windows, prohibitions=None):
    result = {"version": 1, "calendar": "fixture-v1", "coverageSha256": "a"*64,
            "maxCloseQuoteAgeNs": str(S//2),
            "windows": [[str(T+a), str(T+b)] for a,b in windows]}
    if prohibitions is not None:
        result["noTrading"] = {"evidenceSha256": "b"*64,
                               "windows": [[str(T+a), str(T+b)] for a,b in prohibitions]}
    return result


def quote_run(*selectors):
    return BacktestRunConfig.parse(json.dumps({
        "venues": [{"name": "XSIM", "oms_type": "NETTING", "account_type": "CASH", "starting_balances": ["1000 USD"]}],
        "data": [{"catalog_path": "/input/catalog", "data_cls": "nautilus_trader.model.data:QuoteTick", **selector}
                 for selector in selectors or [{"instrument_id": str(INST.id)}]],
    }).encode())


class SessionPolicyTest(TestCase):
    def test_close_coverage_needs_positive_display_and_allows_a_lock(self):
        actor = SessionAudit(policy([(0, 4*S)]), T, T+4*S, quote_run())
        cache = SimpleNamespace(orders=lambda: [], positions_open=lambda: [])
        when = T+4*S-1
        for bid, bid_size, ask_size in [(9.99, 0, 1), (9.99, 1, 0), (10.01, 1, 1)]:
            actor.on_quote_tick(TestDataStubs.quote_tick(INST, bid, 10, bid_size, ask_size, when, when))
            with self.assertRaisesRegex(ValueError, "near-close quote"):
                actor.reconcile(cache)
        actor.on_quote_tick(TestDataStubs.quote_tick(INST, 10, 10, 1, 1, when, when))
        self.assertEqual(actor.reconcile(cache)["status"], "reconciled")

    def test_dated_close_coverage_uses_all_active_selectors(self):
        other = TestInstrumentProvider.equity(symbol="SECOND", venue="XSIM")
        windows = policy([(0, 4*S), (4*S, 8*S), (8*S, 12*S)])
        early = {"instrument_id": str(INST.id), "end_time": T+8*S-1}
        late = {"instrument_ids": [str(other.id)], "start_time": datetime.fromtimestamp(T//S+4, timezone.utc).isoformat()}
        actor = SessionAudit(windows, T, T+12*S, quote_run(early, late))
        cache = SimpleNamespace(orders=lambda: [], positions_open=lambda: [])
        for inst, delta in [(INST, 4*S-1), (other, 8*S-1), (other, 12*S-1), (INST, 8*S)]:
            actor.on_quote_tick(TestDataStubs.quote_tick(inst, 9, 10, ts_event=T+delta, ts_init=T+delta))
        with self.assertRaisesRegex(ValueError, "near-close quote"):
            actor.reconcile(cache)
        actor.on_quote_tick(TestDataStubs.quote_tick(INST, 9, 10, ts_event=T+8*S-1, ts_init=T+8*S-1))
        self.assertEqual(actor.reconcile(cache)["sessions"], 3)
        gap = SessionAudit(windows, T, T+12*S, quote_run(early))
        gap.quotes = actor.quotes
        with self.assertRaisesRegex(ValueError, "near-close quote"):
            gap.reconcile(cache)

    def test_geometry_and_half_open_windows(self):
        p = policy([(0, 4*S), (4*S, 8*S)])
        self.assertEqual(len(validate_policy(p, T, T+9*S)), 64)
        for windows in ([(0, 4*S), (3*S, 8*S)], [(0, 9*S+1)], [(0, S//2)]):
            with self.assertRaisesRegex(ValueError, "window geometry"):
                validate_policy(policy(windows), T, T+9*S)
        with self.assertRaisesRegex(ValueError, "Invalid session policy"):
            validate_policy(policy([(i*S, (i+1)*S) for i in range(4097)]), T, T+4097*S)


    def test_prohibition_geometry_and_digest(self):
        sessions = [(0,4*S),(4*S,6*S),(7*S,9*S)]
        original = policy(sessions)
        p = policy(sessions, [(S,2*S),(2*S,3*S),(4*S,5*S)])
        self.assertNotEqual(validate_policy(p,T,T+10*S), validate_policy(original,T,T+10*S))
        changed = dict(p, noTrading=dict(p["noTrading"], evidenceSha256="c"*64))
        self.assertNotEqual(validate_policy(p,T,T+10*S), validate_policy(changed,T,T+10*S))
        for invalid in (
            None, {}, {"evidenceSha256": "z"*64, "windows": p["noTrading"]["windows"]},
            *(policy(sessions, w)["noTrading"] for w in (
                [], [(S,2*S)]*257, [(S,S)], [(2*S,S)], [(-1,S)], [(8*S,10*S)],
                [(S,2*S),(S,2*S)], [(2*S,3*S),(S,2*S)], [(S,3*S),(2*S,3*S)],
                [(3*S,5*S)], [(6*S,7*S)], [(6*S,8*S)])),
        ):
            with self.subTest(prohibition=invalid), self.assertRaisesRegex(ValueError, "no-trading"):
                validate_policy(dict(original, noTrading=invalid), T, T+10*S)

    def test_rejects_either_fill_clock_and_preserves_ns(self):
        actor = SessionAudit(policy([(0,4*S)],[(S,2*S)]),T,T+4*S,quote_run())
        native_order = TestExecStubs.market_order(instrument=INST)
        native = TestEventStubs.order_filled(native_order, INST, position_id=PositionId("P-1"))
        for event, processing in ((S-1,S), (2*S-1,2*S)):
            e = OrderFilled.from_dict(dict(OrderFilled.to_dict(native), ts_event=T+event, ts_init=T+processing))
            order = SimpleNamespace(events=[e], filled_qty=e.last_qty, account_id=e.account_id,
                                    instrument_id=e.instrument_id, side=e.order_side, client_order_id=e.client_order_id)
            cache = SimpleNamespace(orders=lambda:[order])
            with self.subTest(event=event, processing=processing), self.assertRaisesRegex(ValueError, "known no-trading"):
                actor.reconcile(cache)
            expired = quote_run({"instrument_id": str(INST.id), "end_time": T+event})
            with self.assertRaisesRegex(ValueError, "outside its quote selectors"):
                SessionAudit(policy([(0,4*S)]), T, T+4*S, expired).reconcile(cache)


@skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
class NativeSessionAuditTest(TestCase):
    def backtest(self, buys, sells, windows=None, required=True, quotes=None, cash=False, prohibitions=None, zero=False, daily=False):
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
                profile["session_audit"] = policy(windows, prohibitions)
            if cash:
                profile["cash_audit_checkpoints"] = [str(T+S//2),str(T+9*S-1)]
            if daily:
                profile["cash_audit_daily_closes"] = True
                profile["cash_audit_checkpoints"] = [str(T+1)] + [str(T+b) for _, b in windows]
            path = Path(tmp) / "profile.json"
            path.write_text(json.dumps(profile))
            def stamp(delta):
                return datetime.fromtimestamp((T+delta)//S, timezone.utc).isoformat()
            request = {"schema": 3, "kind": "backtest", "id": "23fe0453-c85f-4d64-a199-75f54ac7b180",
                       "start": stamp(0), "end": stamp(windows[-1][1]+S if daily else 10*S), "research_end": stamp(-S),
                       "require_session_audit": required, "require_cash_audit": cash,
                       **({"allow_zero_fills": True} if zero else {}),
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
        self.assertEqual(json.loads(result.stderr), {"stage":"backtest", "code":error})

    def test_multi_year_quote_and_cash_coverage(self):
        day = 86_400*S
        windows = [(i*day, i*day+4*S) for i in range(4096)]
        quotes = [0, *(end-1 for _, end in windows), windows[-1][1]]
        receipt = self.success(self.backtest([], [], windows, quotes=quotes, daily=True, zero=True))
        self.assertEqual(receipt["sessionAudit"]["sessions"], 4096)
        self.assertEqual(len(receipt["cashAudit"]["daily"]["samples"]), 4096)

    def test_flat_daily_receipt_can_coexist_with_cash_audit(self):
        windows = [(0,4*S),(6*S,9*S)]
        receipt = self.success(self.backtest([S,7*S],[4*S-1,8*S],windows,cash=True))
        self.assertEqual(receipt["cashAudit"]["status"], "reconciled")
        self.assertEqual(receipt["sessionAudit"], {
            "version":1, "status":"reconciled", "calendar":"fixture-v1", "coverageSha256":"a"*64,
            "policySha256":"f1ccfb87d9250e58178112b1c985823bb33b4437e772f5b0f04531649f59684a", "sessions":2, "fills":4})

    def test_cut_cut_plus_ns_and_gap_fills_rejected(self):
        for outside in (4*S,4*S+1,5*S):
            with self.subTest(offset=outside):
                self.reject(self.backtest([S],[outside],[(0,4*S),(6*S,9*S)]),
                            "STRATEGY_SESSION_OUTSIDE")

    def test_nonflat_day_cannot_be_repaired_in_next_session(self):
        # A fill at the next open is in-session, but cannot flatten the preceding session.
        self.reject(self.backtest([S],[4*S],[(0,4*S),(4*S,9*S)]),"STRATEGY_SESSION_OPEN")
        self.reject(self.backtest([S],[],[(0,4*S)]),"STRATEGY_SESSION_OPEN")

    def test_flat_cache_with_truncated_feed_remains_unresolved(self):
        self.reject(self.backtest([S],[2*S],[(0,4*S)],quotes=[0,S,2*S]),"STRATEGY_SESSION_QUOTES")

    def test_recent_processing_cannot_rescue_stale_or_future_quote_events(self):
        for receipt,event,valid in ((4*S-1,2*S,False),(4*S-2,4*S-1,False),(4*S-1,4*S-2,True)):
            with self.subTest(receipt=receipt,event=event):
                result = self.backtest([S],[2*S],[(0,4*S)],quotes=[0,S,2*S,(receipt,event)])
                if valid:
                    self.assertEqual(self.success(result)["sessionAudit"]["status"], "reconciled")
                else:
                    self.reject(result,"STRATEGY_SESSION_QUOTES")

    def test_known_no_trading_exact_native_boundaries(self):
        windows, blocked = [(0,4*S)], [(S,2*S)]
        quotes = [0,S-1,S,2*S-1,2*S,4*S-1]
        receipt = self.success(self.backtest([S-1],[2*S],windows,quotes=quotes,prohibitions=blocked))
        self.assertEqual(receipt["sessionAudit"]["fills"],2)
        self.assertEqual(receipt["sessionAudit"]["sessions"],1)  # May hold through the prohibition.
        self.assertEqual(receipt["sessionAudit"]["policySha256"], validate_policy(policy(windows,blocked),T,T+10*S))
        unblocked = self.success(self.backtest([S-1],[S],windows,quotes=quotes))
        self.assertEqual(unblocked["sessionAudit"]["fills"],2)  # The simulator fills at the trigger absent the audit.
        for sell in (S,2*S-1):
            with self.subTest(sell=sell):
                result = self.backtest([S-1],[sell],windows,quotes=quotes,prohibitions=blocked)
                self.reject(result,"STRATEGY_SESSION_BLOCKED")
                self.assertEqual(result.stdout, "")

    def test_no_fill_needs_valid_close_quote_outside_prohibition(self):
        windows, blocked = [(0,4*S)], [(4*S-3,4*S-1)]
        for quote in ((4*S-1,4*S-2),(4*S-1,4*S-4),4*S-2,4*S-4):
            with self.subTest(quote=quote):
                self.reject(self.backtest([],[],windows,quotes=[0,quote],prohibitions=blocked,zero=True),
                            "STRATEGY_SESSION_QUOTES")
        metrics = self.success(self.backtest([],[],windows,quotes=[0,4*S-1],prohibitions=blocked,zero=True))
        self.assertEqual(metrics["disposition"],"completed_no_fills")
        self.assertEqual(metrics["sessionAudit"]["fills"],0)

    def test_optional_and_required_session_audit(self):
        self.reject(self.backtest([S],[4*S]),"STRATEGY_SESSION_AUDIT_MISSING")
        receipt = self.success(self.backtest([S],[4*S],required=False))
        self.assertEqual(receipt["filledOrders"],2)
        self.assertNotIn("sessionAudit",receipt)


if __name__ == "__main__":
    main()

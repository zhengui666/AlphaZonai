"""Synthetic settled-funding bounds and exact receiver integration."""
from datetime import datetime, timezone
from decimal import Decimal as D
from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs

QUANT = Path(__file__).resolve().parents[1] / "quant"
sys.path.insert(0, str(QUANT))
from strategy_settlement_audit import daily_funding, execution_days, reconcile, validate

S = 10**9
def ts(day, hour, minute=0):
    return int(datetime(2031, 5, day, hour, minute, tzinfo=timezone.utc).timestamp()) * S

START, END = ts(28, 13), ts(29, 21)
RELEASE = ts(29, 16)
CLOCKS = [ts(28, 14), ts(28, 14, 5), ts(28, 14, 10), ts(28, 14, 15),
          ts(29, 14), ts(29, 14, 5), ts(29, 16, 5), ts(29, 16, 10)]
ID = "00000000-0000-4000-8000-000000000003"
SOURCE = """
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.enums import OrderSide,TimeInForce
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.trading.strategy import Strategy
class Config(StrategyConfig,frozen=True):
    instrument:str
    clocks:list[int]
class Probe(Strategy):
    def on_start(self):
        self.iid=InstrumentId.from_str(self.config.instrument)
        self.inst=self.cache.instrument(self.iid)
        self.subscribe_quote_ticks(self.iid)
    def on_quote_tick(self,q):
        if q.ts_event not in self.config.clocks:return
        i=self.config.clocks.index(q.ts_event)
        side=OrderSide.SELL if i%2 else OrderSide.BUY
        self.submit_order(self.order_factory.market(self.iid,side,self.inst.make_qty(499 if i<2 else 1),
                                                   time_in_force=TimeInForce.IOC))
"""
def digest(x):
    return sha256(json.dumps(x, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

def policy(release=RELEASE):
    q = lambda *a: list(map(str, a))
    return {"version": 1, "calendarZone": "America/New_York", "calendarAsOfNs": str(START - S),
            "calendarEvidenceSha256": "a" * 64, "openingEvidenceSha256": "b" * 64,
            "availabilityEvidenceSha256": "c" * 64, "openingSettledCash": "5000",
            "sessions": [q(ts(28, 14), ts(28, 20), ts(29, 13)) + [None if release is None else str(release)],
                         q(ts(29, 14), ts(29, 20), ts(30, 13)) + [None]]}

def diagnostic(p, fills):
    rows, sha = validate(p, digest(p), START, END)
    return reconcile((p, rows, sha), D(5000), fills)


class SettlementAuditTest(unittest.TestCase):
    def test_midpoint_gains_at_quotes_fills_and_after_commission(self):
        def day(mid, spread, net):
            return dict(fills=2, buyDebit="100", saleCredit=str(100 + net),
                        execution=dict(midpoint=str(mid), spreadCost=str(spread), commission="2"))
        rows = [day(6, 3, 1), day(1, 4, -5), day(4, 3, -2), day(2, 3, 0),
                day(2, 1, -1), day(-1, 1, 1), {"fills": 0}, {"fills": 2}]
        self.assertEqual(execution_days(rows), dict(
            idle=1, unpriced=1, measured=6, otherNetWins=1,
            midpointGains=dict(count=5, positiveAtQuotes=3, positiveAtFill=3, positiveBeforeFees=3, positiveNet=1,
                               flatNet=1, negativeNet=3, lostAtQuotes=1, lostAtFill=1, lostAtRounding=0, lostAtFees=2)))
        rounded = day(".005", ".002", -2)
        rounded["execution"].update(roundingCost=".003", fillVsQuoteCost="0")
        gains = execution_days([rounded])["midpointGains"]
        self.assertEqual([gains[k] for k in ("positiveAtFill", "positiveBeforeFees", "lostAtRounding", "lostAtFill")],
                         [1, 0, 1, 0])

    def test_daily_funding_withholds_sales_and_keeps_idle_and_early_closes(self):
        sessions = [{"date": f"2031-05-{day}", "open": "13:30", "close": "17:00",
                     "settlement_date": "2031-05-30" if day < 30 else "2031-06-02"}
                    for day in (28, 29, 30)]
        rows = [{"atNs": str(ts(day, 16, 55)), "closingCash": "100", "buyDebit": str(cost),
                 "saleCredit": str(cost), "fills": 2 if cost else 0}
                for day, cost in [(28, 80), (29, 30), (30, 0)]]
        rows[0]["fillTimeNs"] = [str(ts(28, 14)), str(ts(28, 15))]
        cash = {"daily": {"samples": rows}, "openingCash": "100", "closingCash": "100",
                "currency": "USD", "status": "reconciled", "checkpoints": 4}
        metrics = {"first": "2031-05-28T12:00:00Z", "endExclusive": "2031-05-31T00:00:00Z", "cashAudit": cash}
        summary = daily_funding(metrics, sessions, "UTC")
        self.assertEqual(summary["executionDays"]["unpriced"], 2)
        self.assertEqual(summary["executionDays"]["idle"], 1)
        self.assertEqual(summary["shortfalls"], {"2031-05-29": "10"})
        self.assertEqual(summary["untimedSessions"], ["2031-05-29"])
        self.assertEqual((summary["sessions"], summary["closingSettledCash"]), (3, "100"))
        rows[1]["saleCredit"] = rows[1]["buyDebit"] = "20"
        rows[2].update(fills=2, buyDebit="100", saleCredit="100",
                       fillTimeNs=[str(ts(30, 14)), str(ts(30, 17))])
        summary = daily_funding(metrics, sessions, "UTC")
        self.assertEqual(summary["shortfalls"], {})
        self.assertEqual(summary["outsideSessions"], ["2031-05-30"])
        self.assertEqual((summary["closingSettledCash"], summary["unsettledSales"]), ("0", "100"))
        later = daily_funding(metrics, sessions, "UTC", after_settlement=True)
        self.assertEqual(later["release"], "first_open_after_settlement_date")
        self.assertEqual(later["shortfalls"], {"2031-05-30": "100"})
        sessions.pop()
        with self.assertRaisesRegex(ValueError, "calendar"):
            daily_funding(metrics, sessions, "UTC")
        sessions[1].update(date="2031-05-31", settlement_date="2031-06-03")
        rows[1:] = [dict(atNs=str(ts(31, 16)), closingCash="100", buyDebit="100", saleCredit="100", fills=2)]
        cash["checkpoints"] = 3
        metrics["endExclusive"] = "2031-06-01T00:00:00Z"
        self.assertEqual(daily_funding(metrics, sessions, "UTC")["shortfalls"], {})
        self.assertEqual(daily_funding(metrics, sessions, "UTC", after_settlement=True)["shortfalls"], {})
        del rows[0]["saleCredit"]
        with self.assertRaisesRegex(ValueError, "saleCredit"):
            daily_funding(metrics, sessions, "UTC")

    def test_exposure_bounds_and_same_clock_grouping(self):
        fixture = [(t, j % 2 == 0, D(4990 if j < 2 else 10), D(".35")) for j, t in enumerate(CLOCKS)]
        fixed = diagnostic(policy(), fixture)
        unknown = diagnostic(policy(None), fixture)
        self.assertEqual((fixed["coveredGroups"], fixed["insufficientGroups"], fixed["unresolvedGroups"]), (2, 2, 0))
        self.assertEqual((unknown["coveredGroups"], unknown["insufficientGroups"], unknown["unresolvedGroups"]), (1, 1, 2))
        simultaneous = [(CLOCKS[0], True, D(4990), D(".35")), (CLOCKS[1], False, D(4990), D(".35")),
                        (RELEASE, True, D(5), D(".35")), (RELEASE, True, D(5), D(".35"))]
        equal = diagnostic(policy(), simultaneous)
        self.assertEqual((equal["buyGroups"], equal["unresolvedGroups"], equal["status"]), (2, 1, "unresolved"))
        self.assertEqual(diagnostic(policy(), [])["status"], "no_purchases")

    def test_unpinned_calendar_or_unproven_opening_fails(self):
        p = policy()
        with self.assertRaisesRegex(ValueError, "digest"):
            validate(p, "0" * 64, START, END)
        for field, value in [("calendarAsOfNs", str(START+1)), ("calendarZone", "unknown/timezone")]:
            with self.subTest(field=field),self.assertRaisesRegex(ValueError, "calendar|as-of"):
                bad = {**p, field: value}
                validate(bad, digest(bad), START, END)
        p["sessions"][0][2] = str(ts(28, 21))
        with self.assertRaisesRegex(ValueError, "same-date"):
            validate(p, digest(p), START, END)
        p = policy()
        rows, sha = validate(p, digest(p), START, END)
        with self.assertRaisesRegex(ValueError, "opening cash"):
            reconcile((p, rows, sha), D(5100), [])

    @unittest.skipUnless(os.environ.get("ALPHA_TEST_NATIVE") == "1" or
                         os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
    def test_exact_receiver_leaves_orders_and_default_cash_audit_unchanged(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            inst = TestInstrumentProvider.equity("FICT", "XSIM")
            catalog = root / "catalog"
            c = ParquetDataCatalog(str(catalog))
            ticks = [TestDataStubs.quote_tick(inst, *([9.99, 10] if j % 2 == 0 else [10, 10.01]),
                     800, 800, ts_event=t, ts_init=t) for j, t in enumerate(CLOCKS)]
            ticks += [TestDataStubs.quote_tick(inst, 9.99, 10, 800, 800, ts_event=t, ts_init=t)
                      for t in [START, ts(29, 13), ts(29, 20)]]
            c.write_data([inst] + sorted(ticks, key=lambda q:q.ts_init))
            checks = [START+1, ts(28, 20), ts(29, 20)]
            p = policy()
            profile = {"catalog": str(catalog), "allow": ["backtest", "stage"], "staging_dir": str(root),
                       "terminal_receipt_source_sha256": sha256(SOURCE.encode()).hexdigest(),
                       "cash_audit_checkpoints": list(map(str, checks)), "settlement_audit": p,
                       "cash_audit_daily_closes": True, "cash_audit_quote_age_seconds": 1, "allow_terminal_receipt": True,
                       "settlement_audit_sha256": digest(p),
                       "run": {"venues": [{"name":"XSIM","oms_type":"NETTING","account_type":"CASH",
                                           "starting_balances":["5000 USD"],"allow_cash_borrowing":False,
                                           "fee_model":{"fee_model_path":"nautilus_trader.backtest.models:FixedFeeModel",
                                                        "config_path":"nautilus_trader.backtest.config:FixedFeeModelConfig",
                                                        "config":{"commission":"0.35 USD"}}}],
                               "data": [{"data_cls":"nautilus_trader.model.data:QuoteTick","instrument_id":str(inst.id)}]}}
            f = root/"profile.json"
            f.write_text(json.dumps(profile))
            iso=lambda t:datetime.fromtimestamp(t//S,timezone.utc).isoformat()
            plan = {"title":"Synthetic replay only","source":SOURCE,"strategyClass":"Probe","configClass":"Config",
                    "config":{"instrument":str(inst.id),"clocks":CLOCKS}}
            req = {"schema":3,"id":ID,"kind":"backtest","plan":plan,"start":iso(START),
                   "research_end":iso(START),"end":iso(END)}

            def call(payload):
                return subprocess.run([sys.executable,str(QUANT/"strategy_receiver.py"),"--profile",str(f)],
                                      input=json.dumps(payload),capture_output=True,text=True,timeout=30)

            ordinary, audited = call(req), call({**req,"include_settlement_audit":True})
            terminal = call({**req, "include_terminal_receipt": True})
            for r in (ordinary, audited, terminal):
                self.assertEqual(r.returncode,0,r.stderr)
            old, new = json.loads(ordinary.stdout)["metrics"], json.loads(audited.stdout)
            self.assertEqual(old["filledOrders"],8)
            self.assertEqual(new["metrics"]["filledOrders"],8)
            self.assertEqual(new["metrics"]["cashAudit"],old["cashAudit"])
            self.assertEqual(json.loads(terminal.stdout)["metrics"]["cashAudit"], old["cashAudit"])
            self.assertEqual(len(old["cashAudit"]["daily"]["samples"]), 2)
            self.assertEqual(old["cashAudit"]["execution"]["matchedFills"], 8)
            self.assertNotIn("settlementAudit",old)
            self.assertNotIn("statistics",new["metrics"])
            s = new["metrics"]["settlementAudit"]
            self.assertEqual((s["status"],s["insufficientGroups"],s["unresolvedGroups"]),("insufficient",2,0))
            bundle={"schema":3,"id":ID,"nautilus":"1.231.0","plan":plan,"strategy":new["strategy"],"backtest":new}
            staged=call({"schema":3,"id":ID,"kind":"stage","bundle":bundle})
            self.assertNotEqual(staged.returncode,0)
            self.assertFalse((root/ID).exists())

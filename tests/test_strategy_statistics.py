"""Synthetic ledgers and protocol fixtures. No replay engine or strategy execution."""
from decimal import Decimal
import json
from pathlib import Path
import sys
from types import SimpleNamespace as Obj
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import patch

from nautilus_trader.model.objects import Price, Currency
from nautilus_trader.test_kit.providers import TestInstrumentProvider

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import strategy_paired_diagnostic as paired
import strategy_receiver as receiver
from strategy_statistics import statistics
from strategy_fills import order_fills


def cash(value, code="USD"):
    return Obj(currency=Currency.from_str(code), as_decimal=lambda: Decimal(value))


def account(name, opening, closing):
    return Obj(id=name, starting_balances=lambda: {Currency.from_str(c): cash(x, c) for c, x in opening.items()},
               balances_total=lambda: {Currency.from_str(c): cash(x, c) for c, x in closing.items()})


def report(accounts, positions=(), tick=None, snapshots=()):
    inst = TestInstrumentProvider.equity(symbol="EXAMPLE", venue="V")
    cache = Obj(accounts=lambda: accounts, positions=lambda: positions, position_snapshots=lambda: snapshots,
                quote_tick=lambda key: tick, instrument=lambda key: inst,
                account_for_venue=lambda v: next(a for a in accounts if a.id == str(v) + "-1"))
    return statistics(cache, [Obj(name=a.id[:-2]) for a in accounts], True, 10)


def position(closed, realized=0):
    return Obj(account_id="V-1", id="P-1", ts_opened=2, ts_closed=closed, opening_order_id="O-1",
               instrument_id="EXAMPLE.V", settlement_currency=Currency.from_str("USD"), realized_pnl=cash(realized),
               realized_return=0.02, signed_decimal_qty=lambda: Decimal("1"))


class AccountLedger(TestCase):
    def test_account_order_does_not_change_totals_or_combine_currencies(self):
        first = account("A-1", {"USD": 0, "EUR": 3}, {"USD": 100, "EUR": 3})
        second = account("B-1", {"USD": 500}, {"USD": 495})
        r = report([first, second])
        self.assertEqual(report([second, first]), r)
        self.assertIsNone(r["aggregate"])
        self.assertIsNone(r["equityReturn"])
        a, b = r["accounts"]
        self.assertEqual(a["venues"], ["A"])
        self.assertEqual([c["currency"] for c in a["currencies"]], ["EUR", "USD"])
        self.assertEqual(a["currencies"][1]["balanceChange"], "100")
        self.assertEqual(a["currencies"][1]["realizedPnl"], "0")
        self.assertEqual(b["currencies"][0]["balanceChange"], "-5")

    def test_cash_change_and_open_equity_valuation_are_separate(self):
        a = account("V-1", {"USD": 1000}, {"USD": 900})
        p = position(0)
        quote = Obj(ts_init=10, ts_event=9, bid_price=Price.from_str("100"), ask_price=Price.from_str("101"))
        r = report([a], [p], quote)
        row = r["accounts"][0]["currencies"][0]
        self.assertEqual((row["openingBalance"], row["closingBalance"], row["balanceChange"]), ("1000", "900", "-100"))
        self.assertEqual(row["realizedPnl"], "0")
        self.assertEqual(row["openPositions"], 1)
        self.assertEqual(row["inventory"][0]["value"], "100")
        self.assertEqual(row["inventory"][0]["atNs"], "9")
        self.assertEqual(row["returns"]["samples"], 0)
        self.assertIsNone(r["equityReturn"])
        quote.ts_init = 11
        missing = report([a], [p], quote)["accounts"][0]["currencies"][0]["inventory"][0]
        self.assertEqual(missing["reason"], "missing_quote")
        self.assertNotIn("value", missing)

    def test_closed_intraday_position_is_counted_once_without_annualization(self):
        a = account("V-1", {"USD": 1000}, {"USD": 1002})
        snapshot = position(5, 2)
        snapshot.id += "-" + "0" * 36
        r = report([a], [position(5, 2)], snapshots=[snapshot])
        row = r["accounts"][0]["currencies"][0]
        self.assertEqual(row["realizedPnl"], "2")
        self.assertEqual(row["openPositions"], 0)
        self.assertEqual(row["returns"], {"source": "position.realized_return", "frequency": "closed_position",
                                         "samples": 1, "mean": 0.02, "annualization": None})
        disabled = statistics(None, [], False, 10)
        self.assertEqual(disabled["status"], "not_computed")
        self.assertEqual(disabled["accounts"], [])


class Protocol(TestCase):
    def test_shared_limits(self):
        fixtures = json.loads(Path(__file__).with_name("strategy-limits.json").read_text())
        for sample in fixtures:
            config = {"x": sample["char"] * sample["length"]}
            if "numbers" in sample:
                config["n"] = sample["numbers"]
            plan = {"title": "📈" * sample["title"], "strategyClass": "S", "configClass": "C",
                    "source": "class S: pass\nclass C: pass", "config": config}
            with self.subTest(sample=sample):
                if sample["pass"]:
                    receiver.package_definition("sample", plan)
                else:
                    with self.assertRaises(receiver.ReceiverError) as error:
                        receiver.package_definition("sample", plan)
                    self.assertEqual(error.exception.code, "STRATEGY_TITLE_TOO_LONG" if sample["title"] > 96
                                     else "STRATEGY_CONFIG_TOO_LARGE")

    def test_staging_a_single_package_is_idempotent_and_config_types_must_match(self):
        key = "00000000-0000-4000-8000-000000000003"
        plan = {"title": "Fixture", "strategyClass": "S", "configClass": "C",
                "source": "class S: pass\nclass C: pass", "config": {"x": 1}}
        module, native = receiver.package_definition(key, plan)
        common = {"id": key, "schema": 3, "nautilus": "1.231.0", "strategy": native}
        receipt = {**common, "source": plan["source"], "kind": "backtest", "metrics": {"filledOrders": 1}}
        bundle = {**common, "plan": plan, "backtest": receipt}
        request = {"id": key, "bundle": bundle}
        with TemporaryDirectory() as tmp, patch.object(receiver, "compile", create=True):
            profile = {"staging_dir": tmp, "instance": "test"}
            first = receiver.stage(profile, request)
            self.assertFalse(first["activated"])
            self.assertEqual(receiver.stage(profile, request), first)
            self.assertEqual((Path(tmp) / key / (module + ".py")).read_text(), plan["source"])
            receipt["strategy"] = {**native, "config": {"x": True}}
            with self.assertRaises(receiver.ReceiverError) as error:
                receiver.stage(profile, request)
            self.assertEqual(error.exception.code, "STRATEGY_CONFIG_MISMATCH")

    def test_trade_identity_is_per_account_and_fill_quantity_is_checked(self):
        class Fill:
            pass

        def row(account, event_id):
            event = Fill()
            event.account_id, event.id, event.trade_id = account, event_id, "trade"
            event.instrument_id, event.client_order_id, event.order_side = "A", "order", "buy"
            event.last_qty = cash(1)
            return Obj(events=[event], filled_qty=cash(1), instrument_id="A", account_id=account,
                       client_order_id="order", side="buy")

        with patch("strategy_fills.OrderFilled", Fill):
            self.assertEqual(len(list(order_fills([row("A", "e1"), row("B", "e2")]))), 2)
            for other in (row("A", "e2"), row("B", "e1")):
                with self.assertRaisesRegex(ValueError, "duplicate fill identity"):
                    list(order_fills([row("A", "e1"), other]))
            broken = row("A", "e1")
            broken.filled_qty = cash(2)
            with self.assertRaisesRegex(ValueError, "quantity"):
                list(order_fills([broken]))

    def test_paired_replay_uses_one_deadline_and_names_the_expired_arm(self):
        with patch.object(paired, "runtime_digest", return_value="frozen"), patch.object(
                paired.time, "monotonic", side_effect=[5, 11]), patch.object(
                paired, "run_backtest") as worker, patch.object(paired, "summarize"):
            with self.assertRaises(paired.ArmFailure) as failure:
                paired.replay_arms({}, {"candidate": {}, "control": {}}, "frozen", 10)
            worker.assert_called_once_with({}, {}, deadline=10)
        self.assertEqual((failure.exception.stage, failure.exception.status), ("control", "timeout"))

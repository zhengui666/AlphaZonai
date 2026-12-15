"""Native cash evidence is opt-in, rounded from fill receipts, and fail closed."""
from datetime import datetime, timezone
from io import StringIO
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
import inspect
import json
import os
import subprocess
import sys
import unittest

from nautilus_trader.backtest.config import BacktestEngineConfig, BacktestRunConfig
from nautilus_trader.backtest.engine import BacktestEngine
from nautilus_trader.backtest.models import FixedFeeModel, LatencyModel
from nautilus_trader.config import LoggingConfig
from nautilus_trader.model.data import Bar, QuoteTick
from nautilus_trader.model.enums import AccountType, OmsType, OrderSide, TimeInForce
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import Money
from nautilus_trader.persistence.catalog.parquet import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.test_kit.stubs.data import TestDataStubs
from nautilus_trader.trading.strategy import Strategy

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import strategy_backtest
import strategy_receiver
from strategy_cash_audit import CashAudit

S = 1_000_000_000
T = 1_700_000_000 * S
DAY = 86_400 * S
INST = TestInstrumentProvider.equity(symbol="ZZTEST", venue="XSIM")


class Fixture(Strategy):
    def on_start(self):
        self.subscribe_quote_ticks(INST.id)

    def on_quote_tick(self, quote):
        if quote.ts_event in (T + S, T + 3 * S):
            side = OrderSide.BUY if quote.ts_event == T + S else OrderSide.SELL
            self.submit_order(self.order_factory.market(
                INST.id, side, INST.make_qty(10), time_in_force=TimeInForce.IOC))


def quotes(bid=9.99, ask=10):
    return [TestDataStubs.quote_tick(INST, bid_price=bid, ask_price=ask,
                                     ts_event=T + j * S, ts_init=T + j * S)
            for j in range(6)]


class CashAuditTest(unittest.TestCase):
    def exercise(self, offsets, daily_closes=False, trade=True, quote_age=None, latency=None,
                 strategy=Fixture, buy_iocs=False, sell_iocs=False, **prices):
        e = BacktestEngine(BacktestEngineConfig(logging=LoggingConfig(bypass_logging=True)))
        self.addCleanup(e.dispose)
        e.add_venue(INST.id.venue, OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                    fee_model=FixedFeeModel(Money.from_str("0.12 USD")), latency_model=latency)
        e.add_instrument(INST)
        e.add_data(quotes(**prices))
        end = T + max(5 * S, offsets[-1] + S)
        if latency:
            e.add_actor(strategy_backtest.VenueClock({INST.id.venue.value: latency}, end))
        audit = CashAudit([str(T + x) for x in offsets], T, end, daily_closes, quote_age, buy_iocs, sell_iocs)
        e.add_actor(audit)
        if trade:
            e.add_strategy(strategy())
        e.run(start=T, end=end)
        return audit, e.cache

    def test_iocs_keep_misses_with_their_own_submission_book(self):
        class BuyLimits(Fixture):
            def on_quote_tick(self, quote):
                if quote.ts_event == T + S:
                    for limit in (9.98, 10):
                        self.submit_order(self.order_factory.limit(
                            INST.id, OrderSide.BUY, INST.make_qty(10), INST.make_price(limit),
                            time_in_force=TimeInForce.IOC))
                elif quote.ts_event in (T + 2 * S, T + 3 * S):
                    price = 10 if quote.ts_event == T + 2 * S else 9.99
                    self.submit_order(self.order_factory.limit(
                        INST.id, OrderSide.SELL, INST.make_qty(10), INST.make_price(price),
                        time_in_force=TimeInForce.IOC))

        def run(enabled, sell=False):
            audit, cache = self.exercise([S // 2, 4 * S], daily_closes=True, quote_age=1,
                                         strategy=BuyLimits, buy_iocs=enabled, sell_iocs=sell)
            return audit.reconcile(cache)

        result = run(True)
        orders = result["execution"].pop("buyIocs")
        self.assertEqual(result, run(False))
        sales = run(False, True)
        tickets = sales["execution"].pop("sellIocs")
        self.assertEqual(result, sales)
        self.assertEqual([(r["filled"], r["quote"]["receiptNs"]) for r in tickets],
                         [("0", str(T + 2*S)), ("10", str(T + 3*S))])
        self.assertEqual(tickets[0]["quote"]["bid"], "9.99")
        self.assertEqual([(r["limit"], r["filled"]) for r in orders], [("9.98", "0"), ("10", "10")])
        for r in orders:
            self.assertTrue(r["terminal"])
            self.assertEqual(r["submittedNs"], str(T + S))
            self.assertEqual(r["quote"]["receiptNs"], r["submittedNs"])
            self.assertEqual(r["quote"]["ask"], "10")

    def test_native_account_and_fill_commissions_reconcile(self):
        audit, cache = self.exercise([S // 2, 2 * S, 4 * S])
        report = audit.reconcile(cache)
        self.assertEqual(report, {"version": 1, "status": "reconciled",
                                 "scope": "simulated_equity_cash", "currency": "USD",
                                 "fills": 2, "checkpoints": 3, "openingCash": "1000",
                                 "closingCash": "999.66", "chargedCommission": "0.24"})
        del audit.samples[T + 2 * S]
        with self.assertRaisesRegex(ValueError, "missing checkpoint"):
            audit.reconcile(cache)

    def test_subcent_fills_use_native_currency_rounding(self):
        equity = Equity.from_dict(dict(Equity.to_dict(INST), price_precision=8, price_increment="0.00000001"))
        with patch(f"{__name__}.INST", equity):
            audit, cache = self.exercise([S // 2, 4 * S], daily_closes=True, quote_age=1, bid=9.9906, ask=10.0004)
        report = audit.reconcile(cache)
        day = report["daily"]["samples"][0]
        self.assertEqual((day["buyDebit"], day["saleCredit"], day["closingCash"]), ("100.12", "99.79", "999.67"))
        self.assertEqual(report["execution"]["matchedFills"], 2)
        side = {"spreadCost": "0.0490", "fillVsQuoteCost": "0.0000"}
        self.assertEqual(report["execution"]["bySide"], {"buy": side, "sell": side})
        self.assertEqual(day["execution"], {
            "midpoint": "0.0000", "spreadCost": "0.0980", "fillVsQuoteCost": "0.0000",
            "roundingCost": "-0.0080", "commission": "0.24"})
        self.assertEqual(report["execution"]["pnl"], {
            "midpoint": "0.0000", "spreadCost": "0.0980", "fillVsQuoteCost": "0.0000",
            "roundingCost": "-0.0080", "beforeFees": "-0.09", "net": "-0.33"})

    def test_incomplete_submission_quotes_preserve_cash_without_partial_pnl(self):
        audit, cache = self.exercise([S // 2, 4 * S], daily_closes=True, quote_age=1)
        audit.submitted.popitem()
        report = audit.reconcile(cache)
        self.assertEqual(report["closingCash"], "999.66")
        self.assertNotIn("execution", report["daily"]["samples"][0])
        self.assertEqual(report["execution"], {"maxQuoteAgeSeconds": 1, "matchedFills": 1,
                                               "freshAtFill": 2, "expiredSubmissionQuotes": 0})

    def test_exit_quote_expires_during_latency(self):
        ticks = quotes()
        ticks[3:5] = [TestDataStubs.quote_tick(INST, 9.99, 10, ts_event=T + 3*S, ts_init=T + 4*S)]
        with patch(f"{__name__}.quotes", return_value=ticks):
            audit, cache = self.exercise([S // 2, 6*S], daily_closes=True, quote_age=1,
                                         latency=LatencyModel(base_latency_nanos=10_000_000))
        execution = audit.reconcile(cache)["execution"]
        self.assertEqual(execution["matchedFills"], 2)
        self.assertEqual(execution["freshAtFill"], 1)
        self.assertEqual(execution["expiredSubmissionQuotes"], 1)

    def test_daily_closes_include_fees_and_idle_days_only_when_flat(self):
        offsets = [S // 2, 4 * S, DAY + 4 * S]
        audit, cache = self.exercise(offsets, daily_closes=True)
        daily = audit.reconcile(cache)["daily"]
        self.assertEqual(daily["samples"], [
            {"atNs": str(T + 4 * S), "closingCash": "999.66", "netReturn": -0.00034,
             "fills": 2, "buyDebit": "100.12", "saleCredit": "99.78", "fillTimeNs": [str(T + S), str(T + 3*S)]},
            {"atNs": str(T + DAY + 4 * S), "closingCash": "999.66", "netReturn": 0,
             "fills": 0, "buyDebit": "0", "saleCredit": "0"}])
        self.assertAlmostEqual(daily["mean"], -0.00017)
        self.assertAlmostEqual(daily["sampleStdDev"], 0.00034 / 2**0.5)
        self.assertAlmostEqual(daily["annualizedSharpe"], -(126**0.5))
        audit, cache = self.exercise(offsets, daily_closes=True, quote_age=1)
        active, idle = audit.reconcile(cache)["daily"]["samples"]
        self.assertEqual(active["execution"]["commission"], "0.24")
        self.assertNotIn("execution", idle)
        audit, cache = self.exercise(offsets, daily_closes=True, trade=False)
        self.assertIsNone(audit.reconcile(cache)["daily"]["annualizedSharpe"])
        audit, cache = self.exercise([S // 2, 2 * S, DAY + 4 * S], daily_closes=True)
        report = audit.reconcile(cache)
        self.assertNotIn("daily", report)
        self.assertEqual(report["firstOpenPosition"], {"atNs": str(T + 2 * S),
                         "instrument": str(INST.id), "side": "LONG", "quantity": "10"})
        with self.assertRaisesRegex(ValueError, "one cash close"):
            CashAudit(["1", "2", "3"], 0, 4, daily_closes=True)

    def test_multi_year_daily_closes_fit_the_receiver_budget(self):
        offsets = [S // 2] + [day * DAY + 4 * S for day in range(4096)]
        audit, cache = self.exercise(offsets, daily_closes=True)
        report = audit.reconcile(cache)
        self.assertEqual(len(report["daily"]["samples"]), 4096)
        self.assertLess(len(json.dumps(report).encode()), 1_000_000)
        checkpoints = [str(T + x) for x in offsets]
        with self.assertRaisesRegex(ValueError, "2–256"):
            CashAudit(checkpoints[:257], T, T + offsets[-1])
        with self.assertRaisesRegex(ValueError, "2–4097"):
            CashAudit(checkpoints + [str(T + 4096 * DAY)], T, T + 4096 * DAY, daily_closes=True)

    def test_terminal_receipt_rejects_duplicate_real_fill_identity(self):
        from nautilus_trader.model.events import OrderFilled
        from strategy_terminal_receipt import capture

        _, cache = self.exercise([S // 2, 2 * S, 4 * S])
        clean = capture(cache, 6)
        self.assertTrue(clean["flat"])
        self.assertTrue(clean["allOrdersTerminal"])
        order = cache.orders()[0]
        fill = next(e for e in order.events if isinstance(e, OrderFilled))

        class Duplicate:
            events = [*order.events, fill]
            event_count = len(events)

            def __getattr__(self, name):
                return getattr(order, name)

        corrupt = SimpleNamespace(orders=lambda: [Duplicate()], positions_open=cache.positions_open)
        with self.assertRaisesRegex(ValueError, "duplicate fill identity"):
            capture(corrupt, 6)
        with self.assertRaisesRegex(ValueError, "order/position limit"):
            capture(SimpleNamespace(orders=lambda: [order] * 257, positions_open=cache.positions_open), 6)

    def test_native_same_clock_fill_rejected(self):
        audit, cache = self.exercise([S // 2, S, 4 * S])
        with self.assertRaisesRegex(ValueError, "fill coincides with checkpoint"):
            audit.reconcile(cache)

    def test_daily_files_preserve_native_identifier_and_time_selection(self):
        with TemporaryDirectory() as tmp:
            catalog = ParquetDataCatalog(tmp)
            files = [f"/bar/{name}/2024-01-{a}T12-00-00-000000000Z_2024-01-{b}T12-01-00-000000000Z.parquet"
                     for name, a, b in [("A.X", "01", "01"), ("A.X-1-MINUTE-LAST-EXTERNAL", "02", "02"),
                                        ("B.X", "01", "02"), ("C.X-1-MINUTE-LAST-EXTERNAL", "02", "02")]]
            files.append("/bar/AB.X/snapshot.parquet")
            first = 1704067200 * S
            daily = strategy_backtest.daily_catalog(catalog, first, first + 2 * DAY - 1)
            noon = first + DAY + 12 * 3600 * S
            parser = strategy_backtest._parse_filename_timestamps
            with patch.object(strategy_backtest, "_parse_filename_timestamps", wraps=parser) as parsed:
                for ids in ("B.X", ["A.X"], ["A.X", "B.X"], ["C.X"], ["B.X", "C.X"], ["A/B.X", "B.X", "B.X"], []):
                    for start, end in ((first, first + DAY - 1), (first + DAY, noon - 1), (first + DAY, noon)):
                        args = Bar, files, ids, start, end
                        self.assertEqual(daily.filter_files(*args), catalog.filter_files(*args))
                self.assertCountEqual([call.args[0] for call in parsed.call_args_list], files)

            self.assertEqual(daily.filter_files(QuoteTick, files, ["C.X"], first + DAY, noon), [])
            args = Bar, files[1:], ["A.X"], first + DAY, noon
            self.assertEqual(daily.filter_files(*args), catalog.filter_files(*args))
            remote = SimpleNamespace(fs_protocol="s3")
            self.assertIs(strategy_backtest.daily_catalog(remote, first, noon), remote)

    def test_worker_optional_cash_receipts(self):
        with TemporaryDirectory() as tmp:
            catalog = ParquetDataCatalog(tmp)
            catalog.write_data([INST])
            ticks = quotes()
            # A timer must see both updates even if the third row ends a catalog chunk.
            ticks.insert(3, TestDataStubs.quote_tick(INST, bid_price=10, ask_price=10.25,
                                                     ts_event=T + 2 * S, ts_init=T + 2 * S))
            catalog.write_data(ticks)

            def parse(buf):
                spec = json.loads(buf)
                for data in spec["data"]:
                    self.assertEqual(data["catalog_path"], "/input/catalog")
                    data["catalog_path"] = tmp  # Stand in for the receiver's read-only mount.
                return BacktestRunConfig.parse(json.dumps(spec).encode())

            request = {
                "run": {"venues": [{"name": str(INST.id.venue), "account_type": "CASH",
                                    "oms_type": "NETTING", "starting_balances": ["1000 USD"]}],
                        "data": [{"data_cls": "nautilus_trader.model.data:QuoteTick",
                                  "instrument_id": str(INST.id)}]},
                "strategy": {"strategy_path": f"{__name__}:Fixture",
                             "config_path": "nautilus_trader.config:StrategyConfig", "config": {}},
                "start": datetime.fromtimestamp(T // S, timezone.utc).isoformat(),
                "end": datetime.fromtimestamp(T // S + 6, timezone.utc).isoformat(),
            }
            cases = (None, [str(T + S // 2), str(T + 4 * S)])
            for checkpoints in cases:
                payload = dict(request)
                if checkpoints is not None:
                    payload["cash_audit_checkpoints"] = checkpoints
                    payload["cash_audit_daily_closes"] = True
                with patch.object(strategy_backtest, "BacktestRunConfig", SimpleNamespace(parse=parse)), \
                        patch("sys.stdin", StringIO(json.dumps(payload))):
                    metrics = strategy_backtest.main()
                self.assertEqual(metrics["filledOrders"], 2)
                if checkpoints is None:
                    self.assertNotIn("cashAudit", metrics)
                else:
                    self.assertEqual(metrics["cashAudit"]["status"], "reconciled")
                    self.assertIsNone(metrics["cashAudit"]["daily"]["sampleStdDev"])
                    self.assertIsNone(metrics["cashAudit"]["daily"]["annualizedSharpe"])

            # Cross midnight, an empty day and a final day with only a timer.
            midnight = (T // DAY + 1) * DAY
            catalog.write_data([TestDataStubs.quote_tick(INST, ts_event=t, ts_init=t)
                                for t in (midnight - 1, midnight, midnight + 2 * DAY, midnight + 4 * DAY)])
            payload["end"] = datetime.fromtimestamp((midnight + 4 * DAY) // S, timezone.utc).isoformat()
            payload["cash_audit_checkpoints"].extend(str(midnight + i * DAY + S) for i in range(4))
            payload["run"]["data"][0]["optimize_file_loading"] = True
            results = []
            observed = []

            def observe(strategy):
                strategy.subscribe_quote_ticks(INST.id)
                strategy.clock.set_time_alert_ns("observe", T + 2 * S, lambda _:
                    observed.append(strategy.cache.quote_tick(INST.id).ask_price.as_double()))

            for by_day, size in ((False, 3), (True, 3), (True, 1)):
                payload["run"]["chunk_size"] = size
                listing = ParquetDataCatalog.get_file_list_from_data_cls
                with patch.object(strategy_backtest, "BacktestRunConfig", SimpleNamespace(parse=parse)), \
                        patch.object(ParquetDataCatalog, "get_file_list_from_data_cls", autospec=True, side_effect=listing) as scans, \
                        patch.object(Fixture, "on_start", observe), \
                        patch("sys.stdin", StringIO(json.dumps(dict(payload, stream_by_day=by_day)))):
                    result = strategy_backtest.main()
                self.assertEqual(sum(call.args[-1] is QuoteTick for call in scans.call_args_list), 1)
                self.assertEqual(result["iterations"], 10)
                self.assertEqual(result["filledOrders"], 2)
                results.append(result["cashAudit"])
            self.assertEqual(observed, [10.25] * 3)
            self.assertEqual(results, [results[0]] * 3)
            self.assertEqual(len(results[1]["daily"]["samples"]), 5)

            # The next quote is a second away. Orders should reach the venue in 12 ms.
            request["run"]["venues"][0]["latency_model"] = {
                "latency_model_path": "nautilus_trader.backtest.models:LatencyModel",
                "config_path": "nautilus_trader.backtest.config:LatencyModelConfig",
                "config": {"base_latency_nanos": 10_000_000, "insert_latency_nanos": 2_000_000},
            }
            for by_day in (False, True):
                filled = []
                with patch.object(strategy_backtest, "BacktestRunConfig", SimpleNamespace(parse=parse)), \
                        patch.object(Fixture, "on_order_filled", lambda _, event: filled.append(event.ts_event)), \
                        patch("sys.stdin", StringIO(json.dumps(dict(request, stream_by_day=by_day)))):
                    strategy_backtest.main()
                self.assertEqual(filled, [T + S + 12_000_000, T + 3 * S + 12_000_000])

    def test_receiver_rejects_missing_required_audit(self):
        source = "class Strategy: pass\nclass Config: pass\n"
        with TemporaryDirectory() as tmp:
            profile = {"catalog": tmp, "run": {}}
            request = {"id": "23fe0453-c85f-4d64-a199-75f54ac7b180",
                       "plan": {"title": "Strategy", "source": source, "strategyClass": "Strategy",
                                "configClass": "Config", "config": {}},
                       "start": "2023-11-14T00:00:00Z", "end": "2023-11-15T00:00:00Z",
                       "research_end": "2023-11-13T00:00:00Z", "require_cash_audit": True}
            with patch.object(strategy_receiver, "isolated_result", return_value={"filledOrders": 1}) as worker:
                with self.assertRaisesRegex(ValueError, "not configured"):
                    strategy_receiver.run_backtest(profile, request)
                worker.assert_not_called()
                with self.assertRaisesRegex(ValueError, "did not reconcile"):
                    strategy_receiver.run_backtest({**profile, "cash_audit_checkpoints": ["1", "2"],
                                                    "cash_audit_daily_closes": True, "stream_by_day": True,
                                                    "cash_audit_quote_age_seconds": 2, "cash_audit_buy_iocs": True,
                                                    "cash_audit_sell_iocs": True,
                                                    "run": {"chunk_size": 1000}}, request)
                self.assertTrue(json.loads(worker.call_args.args[1])["stream_by_day"])
                self.assertEqual(json.loads(worker.call_args.args[1])["cash_audit_checkpoints"], ["1", "2"])
                self.assertTrue(json.loads(worker.call_args.args[1])["cash_audit_daily_closes"])
                self.assertEqual(json.loads(worker.call_args.args[1])["cash_audit_quote_age_seconds"], 2)
                self.assertTrue(json.loads(worker.call_args.args[1])["cash_audit_buy_iocs"])
                self.assertTrue(json.loads(worker.call_args.args[1])["cash_audit_sell_iocs"])

    @unittest.skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
    def test_required_audit_through_receiver_sandbox(self):
        source = """
from nautilus_trader.config import StrategyConfig
from nautilus_trader.model.enums import OrderSide, TimeInForce
from nautilus_trader.test_kit.providers import TestInstrumentProvider
from nautilus_trader.trading.strategy import Strategy
class FixtureConfig(StrategyConfig, frozen=True):
    pass
"""
        source += f"S = {S}\nT = {T}\n"
        source += f"INST = TestInstrumentProvider.equity(symbol={str(INST.id.symbol)!r}, venue={str(INST.id.venue)!r})\n"
        source += inspect.getsource(Fixture)
        with TemporaryDirectory() as tmp:
            catalog = ParquetDataCatalog(tmp)
            catalog.write_data([INST])
            catalog.write_data(quotes())
            profile_path = Path(tmp) / "profile.json"
            request = {"schema": 3, "kind": "backtest", "id": "23fe0453-c85f-4d64-a199-75f54ac7b180",
                       "start": datetime.fromtimestamp(T // S, timezone.utc).isoformat(),
                       "end": datetime.fromtimestamp(T // S + 6, timezone.utc).isoformat(),
                       "research_end": "2020-01-01T00:00:00Z", "require_cash_audit": True,
                       "plan": {"title": "Cash audit fixture", "source": source, "strategyClass": "Fixture",
                                "configClass": "FixtureConfig", "config": {}}}

            def backtest(checkpoint):
                profile = {"instance": "history", "allow": ["backtest"], "catalog": tmp,
                           "cash_audit_checkpoints": [str(T + S // 2), str(checkpoint), str(T + 4 * S)],
                           "run": {"venues": [{"name": str(INST.id.venue), "account_type": "CASH",
                                               "oms_type": "NETTING", "starting_balances": ["1000 USD"]}],
                                   "data": [{"data_cls": "nautilus_trader.model.data:QuoteTick",
                                             "instrument_id": str(INST.id)}]}}
                profile_path.write_text(json.dumps(profile))
                return subprocess.run([sys.executable, str(Path(strategy_receiver.__file__)), "--profile", str(profile_path)],
                                      input=json.dumps(request), text=True, capture_output=True, timeout=30)

            success = backtest(T + 2 * S)
            self.assertEqual(success.returncode, 0, success.stderr)
            self.assertEqual(json.loads(success.stdout)["metrics"]["cashAudit"]["status"], "reconciled")
            same_clock = backtest(T + S)
            self.assertNotEqual(same_clock.returncode, 0)
            self.assertIn("STRATEGY_CASH_CHECKPOINT", same_clock.stderr)


if __name__ == "__main__":
    unittest.main()

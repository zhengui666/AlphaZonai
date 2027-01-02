"""Cash execution on synthetic, timestamped L1 events in the native backtest engine."""
from datetime import datetime, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
import json
import sys
import unittest

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.execution import FixedFeeModel, StaticLatencyModel
from nautilus_trader.model import (AccountType, AssetClass, BinaryOption, BookType, Currency, InstrumentId,
                                   Money, OmsType, OptionContract, OrderSide, Price, Quantity, QuoteTick,
                                   StandardMarginModel, Symbol, TimeInForce)

from native_inputs import aapl_option, equity, quote_tick

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.actor import Actor, callback, check_callbacks
from nautilus_ext.execution import CashExecution
from nautilus_ext.vertical import VerticalCreditExecution
from nautilus_ext.paired_options import LongStraddleExecution
from nautilus_ext.secured_put import CashSecuredPutExecution
from nautilus_ext.factor import Decision, fresh_quote
from nautilus_ext.costs import ExecutionCosts
from nautilus_ext.sessions import TradingSessions
from nautilus_ext.fees import (AlpacaRetailNmsFeeModel, AlpacaRetailOptionsFeeModel, AlpacaRetailOptionsRule,
                                DailyEquityAssessment, PerShareBaseFeeModel, WeatherTakerFeeModel)
from nautilus_ext.opening_book import OpeningBooks
from strategy_backtest import SessionSchedule, VenueClock, order_counts

S = 1_000_000_000
DAY = 86_400 * S
T = int(datetime(2024, 1, 2, 14, 30, tzinfo=timezone.utc).timestamp()) * S
A, B = [equity(symbol=s, venue="XSIM") for s in ("TESTA", "TESTB")]


def tick(offset, instrument=A, bid=9.99, ask=10, bid_size=100, ask_size=100, age=0):
    return quote_tick(instrument, bid, ask, bid_size, ask_size, ts_event=T + offset - age, ts_init=T + offset)


class Publisher(Actor):
    def __init__(self, selections, venue_scope=None):
        super().__init__()
        self.selections = selections
        self.venue_scope = venue_scope

    def on_start(self):
        for i, (offset, exit_offset, ids) in enumerate(self.selections):
            self.clock.set_time_alert_ns(str(i), T + offset, self.publish)

    @callback
    def publish(self, event):
        offset, exit_offset, ids = self.selections[int(event.name)]
        weights = ids if isinstance(ids, dict) else None
        ids = tuple(ids)
        quotes = {iid: self.cache.quote(iid) for iid in ids}
        if not ids and fresh_quote(q := self.cache.quote(A.id), T + offset, S):
            quotes[A.id] = q
        venue = None if self.venue_scope is None else {i: q for i, q in quotes.items() if i in self.venue_scope}
        if venue is not None:
            quotes = {i: tick(offset, A if i == A.id else B, bid=4, ask=5) for i in ids}
        self.budgets.append(self.entry_cash_available_usd())
        self.publish_message("factor.decision", Decision(T + offset, T + exit_offset, ids, quotes, {}, venue, weights))


class CashExecutionTest(unittest.TestCase):
    def replay(self, ticks, selections, *, days=1, close=6*S, liquidity_consumption=True,
               opening_snapshot=False, fee_model=None, observe=False, venue_scope=None, instruments=(A, B), cash="101 USD",
               executor=CashExecution, margin=False, **execution):
        engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
        self.addCleanup(engine.dispose)
        latency = 10_000_000
        delay = StaticLatencyModel(base_latency_nanos=latency)
        first = instruments[0]
        engine.add_venue(first.id.venue, OmsType.NETTING, AccountType.MARGIN if margin else AccountType.CASH, [Money.from_str(cash)],
                         book_type=BookType.L2_MBP if opening_snapshot else BookType.L1_MBP,
                         default_leverage=Decimal(4 if margin else 1), margin_model=StandardMarginModel() if margin else None,
                         fee_model=fee_model or FixedFeeModel(Money.from_str("1 USD"), charge_commission_once=True),
                         liquidity_consumption=liquidity_consumption, latency_model=delay)
        for instrument in instruments:
            engine.add_instrument(instrument)
        start, end = T - S, T + (days - 1) * DAY + close + S
        rows = [dict(date=f"2024-01-0{d+2}", settlement_date=f"2024-01-0{d+3}",
                     at_ns=str(T + d * DAY - S//2), open_ns=str(T + d * DAY),
                     close_ns=str(T + d * DAY + close)) for d in range(days)]
        data = SimpleNamespace(data_type=QuoteTick, instrument_id=None, instrument_ids=[i.id for i in instruments],
                               start_time_nanos=start, end_time_nanos=end)
        calendar = SessionSchedule(rows, [data], start, end)
        events = [tick(-S, first), *ticks, tick(end - T, first)]
        if opening_snapshot:
            books = OpeningBooks(calendar, execution["max_age_ns"])
            events = books.apply(events[:2]) + books.apply(events[2:])
            self.assertEqual(books.count, days)
        engine.add_data(events, validate=False)
        engine.add_actor(calendar)
        engine.add_actor(VenueClock(latency, latency, latency, end))
        publisher = Publisher(selections, venue_scope)
        engine.add_actor(publisher)
        strategy = executor(venue=first.id.venue, allocation_divisor=3, retry_ns=S, **execution)
        publisher.entry_cash_available_usd = strategy.entry_cash_available_usd
        publisher.budgets = self.budgets = []
        if observe:
            assessments = execution.get("assessments")
            short = executor is CashSecuredPutExecution
            vertical = executor is VerticalCreditExecution
            sessions = TradingSessions(assessments, short_put=short, vertical_credit=vertical,
                                       venue=first.id.venue, portfolio=engine.portfolio)
            costs = ExecutionCosts(60*S, assessments, short_put=short, vertical_credit=vertical, venue=first.id.venue)
            engine.add_actor(sessions)
            engine.add_actor(costs)
        engine.add_strategy(strategy)
        engine.run(start=start, end=end)
        check_callbacks()
        orders = sorted(engine.cache.orders(), key=lambda o: (o.ts_init, str(o.instrument_id)))
        filled, invalid = order_counts(engine.cache)
        self.assertEqual(filled, sum(float(o.filled_qty) > 0 for o in orders))
        self.assertEqual(invalid, any(not o.is_closed or o.status.name in ("DENIED", "REJECTED") for o in orders))
        report = strategy.report()
        if observe:
            report.update(sessionReport=sessions.report(), costReport=costs.report())
        return orders, json.loads(json.dumps(report))

    def test_weather_binary_taker_and_minimum(self):
        token = BinaryOption(InstrumentId.from_str("123.POLYMARKET"), Symbol("123"), AssetClass.ALTERNATIVE,
                             Currency.from_str("pUSD"), T-DAY, T+DAY, 4, 6, Price.from_str("0.0001"),
                             Quantity.from_str("0.000001"), T-DAY, T-DAY)
        model = WeatherTakerFeeModel()
        def quote(at, size):
            return tick(at, token, bid=0.45, ask=0.50, ask_size=size)
        orders, report = self.replay([quote(S, 4), quote(2*S, 10), quote(4*S, 10)],
            [(S, 3*S, (token.id,)), (2*S, 4*S, (token.id,))], instruments=(token,),
            fee_model=model, fee_rule=model.rule, minimum_quantity=5, cash="6000 pUSD", observe=True)
        self.assertEqual([o.filled_qty.as_decimal() for o in orders], [10, 10])
        costs = report["costReport"]
        self.assertEqual((costs["currency"], costs["status"]), ("pUSD", "reconciled"))
        self.assertEqual(Decimal(costs["pnl"]["net"]), Decimal("-0.54975"))
        self.assertFalse(report["sessionReport"]["invalidSessions"])

    def test_native_equity_margin_round_trip(self):
        stock = type(A).from_dict(dict(A.to_dict(), margin_init="0.25", margin_maint="0.25"))
        orders, report = self.replay(
            [tick(S, stock, ask_size=2000), tick(3*S, stock, bid_size=2000)],
            [(S, 3*S, {stock.id: Decimal("0.75")}), (2*S, 3*S, ())], instruments=(stock,),
            cash="6000 USD", margin=True, observe=True,
        )
        self.assertEqual(self.budgets[0], Decimal(24000))
        self.assertLess(self.budgets[1], Decimal(6100))
        self.assertGreater(self.budgets[1], Decimal(5900))
        self.assertEqual([int(o.filled_qty) for o in orders], [1799, 1799])
        self.assertEqual(report["costReport"]["status"], "reconciled")

    def test_subcent_entry_reservation_and_unsettled_credit(self):
        stock = type(A).from_dict(dict(A.to_dict(), price_precision=4, price_increment="0.0001"))
        quotes = [tick(t, stock, bid=9.9906, ask=10.0004) for t in (S, 3*S)]
        orders, report = self.replay(quotes, [(S, 3*S, (stock.id,))], instruments=(stock,), cash="101 USD")
        # Ten shares plus the one-dollar commission require 101.004 USD.
        self.assertEqual([int(o.filled_qty) for o in orders], [9, 9])
        self.assertEqual(Decimal(report["unsettledUsd"]), Decimal("88.9154"))

    def test_entry_weights_reserve_cash_without_redistribution(self):
        orders, report = self.replay([tick(S), tick(S, B), tick(3*S), tick(3*S, B)],
                                [(S, 3*S, {A.id: Decimal("0.25"), B.id: Decimal("0.5")})], observe=True)
        self.assertEqual([int(o.filled_qty) for o in orders], [2, 4, 2, 4])

        fills = report["costReport"]["equityFillTimes"]
        self.assertCountEqual([f.get("entryWeight") for f in fills], ["0.25", "0.5", None, None])
        self.assertEqual([Decimal(f["entryBudgetUsd"]) for f in fills if "entryBudgetUsd" in f], [101, 101])

    def test_factor_budget_excludes_unsettled_sales(self):
        orders, _ = self.replay([tick(S), tick(2*S), tick(3*S), tick(4*S)],
                                [(S, 2*S, (A.id,)), (3*S, 4*S, (A.id,))],
                                entry_cash_fraction="0.5")
        self.assertEqual(self.budgets, [Decimal("50.5"), Decimal("30")])
        self.assertEqual([int(o.filled_qty) for o in orders], [4, 4, 2, 2])

    def test_reuse_proceeds_preserves_settlement_ledger(self):
        orders, report = self.replay([tick(S), tick(2*S), tick(3*S), tick(4*S)],
                                     [(S, 2*S, (A.id,)), (3*S, 4*S, (A.id,))],
                                     entry_cash_fraction="0.5", reuse_unsettled_proceeds=True)
        self.assertEqual(self.budgets, [Decimal("50.5"), Decimal("49.48")])
        self.assertEqual([int(o.filled_qty) for o in orders], [4, 4, 4, 4])
        self.assertEqual(Decimal(report["unsettledUsd"]), Decimal("77.92"))
        self.assertTrue(report["reuseUnsettledProceeds"])

    def test_sizing_skips_are_distinct_from_insufficient_funds(self):
        orders, report = self.replay([tick(S), tick(S, B)], [(S, 3*S, {A.id: Decimal("0.05"), B.id: 0})])
        self.assertEqual(orders, [])
        self.assertEqual((report["zeroWeight"], report["weightBelowUnit"], report["unfunded"]), (1, 1, 0))

    def test_option_orders_and_costs_use_contract_multiplier(self):
        template = aapl_option()
        option = OptionContract.from_dict({
            **template.to_dict(), "activation_ns": T - DAY, "expiration_ns": T + DAY,
        })
        orders, report = self.replay(
            [tick(S, option, bid=1.99, ask=2), tick(3*S, option, bid=2.10, ask=2.11)],
            [(S, 3*S, (option.id,))], instruments=(option,), cash="6000 USD",
            min_entry_depth_usd="10000", observe=True,
            fee_model=AlpacaRetailOptionsFeeModel(),
            fee_rule=AlpacaRetailOptionsRule(),
        )
        self.assertEqual([int(o.filled_qty) for o in orders], [29, 29])
        self.assertEqual(Decimal(report["unsettledUsd"]), Decimal("6088.71"))
        costs = report["costReport"]
        self.assertEqual(costs["status"], "reconciled")
        self.assertEqual(Decimal(costs["pnl"]["net"]), Decimal("287.53"))
        self.assertEqual(Decimal(costs["bySelection"]["unmatched"]["contracts"]), Decimal("29"))

    @staticmethod
    def option(kind):
        symbol = f"AAPL240103{kind[0]}00050000"
        return OptionContract.from_dict({
            **aapl_option().to_dict(),
            "id": symbol + ".OPRA", "raw_symbol": symbol, "strike_price": "50.00",
            "option_kind": kind, "activation_ns": T - DAY, "expiration_ns": T + DAY,
        })

    def test_put_sale_reserves_strike_and_closes_with_purchase(self):
        put = self.option("PUT")
        orders, report = self.replay(
            [tick(S, put, bid=2, ask=2.01), tick(5*S, put, bid=1.49, ask=1.50)],
            [(S, 2*S, (put.id,))], instruments=(put,), cash="6000 USD", observe=True,
            executor=CashSecuredPutExecution, exit_on_deselection=True, close_slots_ns=[[S, S//2]])
        self.assertEqual([o.side for o in orders], [OrderSide.SELL, OrderSide.BUY])
        self.assertEqual([int(o.filled_qty) for o in orders], [1, 1])
        self.assertEqual(Decimal(report["peakCollateralUsd"]), Decimal("5002"))
        self.assertEqual(Decimal(report["costReport"]["pnl"]["net"]), Decimal("48"))
        self.assertEqual(report["sessionReport"]["invalidSessions"], [])
        orders, report = self.replay(
            [tick(S, put, bid=2, ask=2.01)], [(S, 2*S, (put.id,))], instruments=(put,), cash="6000 USD",
            executor=CashSecuredPutExecution, exit_on_deselection=True, close_slots_ns=[[S, S//2]],
            max_entry_side_spread_bp="49.9")
        self.assertEqual(orders, [])
        self.assertEqual(report["entrySpreadSkipped"], 1)

    def test_vertical_shares_entry_decision_across_legs(self):
        short = self.option("CALL")
        symbol = "AAPL240103C00051000"
        hedge = OptionContract.from_dict({**short.to_dict(), "id": symbol + ".OPRA",
                                          "raw_symbol": symbol, "strike_price": "51.00"})
        ticks = [tick(t*S, leg, bid=b, ask=b+0.01) for t in range(1, 6)
                 for leg, b in [(short, 2.0), (hedge, 1.5)]]
        decisions = [(S, 3*S, {hedge.id: Decimal("0.03"), short.id: Decimal("0.02")})]
        settings = dict(instruments=(short, hedge), cash="6000 USD", observe=True,
                        executor=VerticalCreditExecution, exit_on_deselection=True, close_slots_ns=[[2*S, S], [S, S//2]])
        _, report = self.replay(ticks, decisions, **settings)
        fills = report["costReport"]["optionFillTimes"]
        self.assertEqual([f.get("entryWeight") for f in fills], ["0.03", "0.02", None, None])
        self.assertEqual([f["entryDecisionNs"] for f in fills[:2]], [str(T+S)] * 2)
        ticks[2] = tick(2*S, short, bid=2, ask=2.02)
        orders, report = self.replay(ticks, decisions, max_entry_side_spread_bp="99.5", **settings)
        self.assertEqual(report["entrySpreadSkipped"], 1)
        self.assertEqual([(o.instrument_id, o.side) for o in orders],
                         [(hedge.id, OrderSide.BUY), (hedge.id, OrderSide.SELL)])
        self.assertEqual(report["sessionReport"]["invalidSessions"], [])

    def test_straddle_budget_uses_one_combined_weight(self):
        call, put = self.option("CALL"), self.option("PUT")
        for weight, size in (("0.02", 0), ("0.02925", 0), ("0.03", 1)):
            orders, report = self.replay(
                [tick(S, call, bid=1.99, ask=2), tick(S, put, bid=1.49, ask=1.50),
                 tick(5*S, call, bid=2.50, ask=2.51), tick(5*S, put, bid=1.25, ask=1.26)],
                [(S, 2*S, {call.id: Decimal(weight), put.id: Decimal(weight)})],
                instruments=(call, put), cash="6000 USD", executor=LongStraddleExecution,
                exit_on_deselection=True, close_slots_ns=[[S, S//2]])
            self.assertEqual([int(o.filled_qty) for o in orders], [1] * (4 * size))
            self.assertEqual(report["weightBelowUnit"], 0 if size else 2)
            self.assertEqual(report["unfunded"], 0)

    def test_straddle_sizes_both_legs_to_thinner_ask_and_closes(self):
        call, put = self.option("CALL"), self.option("PUT")
        orders, report = self.replay(
            [tick(S, call, bid=1.99, ask=2, ask_size=3), tick(S, put, bid=1.49, ask=1.50),
             tick(5*S, call, bid=2.50, ask=2.51), tick(5*S, put, bid=1.25, ask=1.26)],
            [(S, 2*S, (call.id, put.id))], instruments=(call, put), cash="6000 USD", observe=True,
            executor=LongStraddleExecution, exit_on_deselection=True, close_slots_ns=[[S, S//2]])
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 3, 3, 3])
        self.assertEqual(report["pairSubmissions"], 1)
        self.assertEqual(Decimal(report["costReport"]["pnl"]["net"]), Decimal("71"))
        self.assertEqual(report["sessionReport"]["invalidSessions"], [])
        self.assertEqual(report["legExposure"]["intervals"], 0)

    def test_straddle_exit_exposure_between_fills(self):
        call, put = self.option("CALL"), self.option("PUT")
        _, report = self.replay(
            [tick(S, call, bid=1.99, ask=2, ask_size=3), tick(S, put, bid=1.49, ask=1.50),
             tick(4*S, call, bid=2.50, ask=2.51), tick(5*S, put, bid=1.25, ask=1.26)],
            [(S, 2*S, (call.id, put.id))], instruments=(call, put), cash="6000 USD",
            executor=LongStraddleExecution, exit_on_deselection=True, close_slots_ns=[[2*S, S], [S, S//2]])
        self.assertEqual(report["legExposure"], dict(entryContractSeconds=0, exitContractSeconds=3,
                                                      longestSeconds=1, intervals=1, unresolvedPairs=0))

    def test_separate_quote_uses_venue_price_for_actual_order(self):
        orders, report = self.replay([tick(S), tick(3*S)], [(S, 3*S, (A.id,))],
                                     venue_scope={A.id})
        self.assertEqual([int(o.filled_qty) for o in orders], [10, 10])
        self.assertEqual(orders[0].avg_px, 10)
        self.assertEqual(report["invalidEntryQuote"], 0)

    def test_entry_quote_limits_use_selected_venue_quotes_and_leave_exit_unchanged(self):
        ticks = [tick(S), tick(S, B, bid=9.90), tick(3*S, bid=9.90, bid_size=10)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id, B.id))],
                                     max_entry_spread_bp=12, min_entry_depth_usd="900")
        self.assertEqual([(o.instrument_id, o.side) for o in orders],
                         [(A.id, OrderSide.BUY), (A.id, OrderSide.SELL)])
        self.assertEqual([int(o.filled_qty) for o in orders], [10, 10])
        self.assertEqual(report["entrySpreadSkipped"], 1)
        self.assertEqual(report["entryDepthSkipped"], 0)

        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], max_entry_side_spread_bp=10)
        self.assertEqual(len(orders), 2)
        self.assertEqual(report["maxEntrySideSpreadBp"], "10")
        self.assertNotIn("maxEntrySpreadBp", report)
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], max_entry_spread_bp=10)
        self.assertEqual(orders, [])
        self.assertEqual(report["maxEntrySpreadBp"], "10")
        with self.assertRaises(ValueError):
            CashExecution(max_entry_spread_bp=10, max_entry_side_spread_bp=10)

        orders, report = self.replay([tick(S, bid_size=89)], [(S, 3*S, (A.id,))],
                                     min_entry_depth_usd=900)
        self.assertEqual(orders, [])
        self.assertEqual(report["entryDepthSkipped"], 1)

    def test_explicitly_empty_execution_feed_never_falls_back(self):
        orders, report = self.replay([tick(S), tick(3*S)], [(S, 3*S, (A.id,))], venue_scope=set())
        self.assertFalse(orders)
        self.assertEqual(report["invalidEntryQuote"], 1)

    def test_daily_assessments_require_exact_decimal_strings(self):
        rate = dict(sale_notional_rate="0", share_rate="0.02")
        valid = DailyEquityAssessment({"2024-01-02": rate})
        valid.begin("2024-01-02")
        self.assertEqual(valid.purchase_bound(50), Decimal("1.00"))
        for bad in (None, [], {}, {**rate, "share_rate": 0.02}, {**rate, "share_rate": "not decimal"}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                DailyEquityAssessment({"2024-01-02": bad})

    def test_resting_bid_requires_market_move_and_exits_on_signal_loss(self):
        orders, report = self.replay(
            [tick(S), tick(2*S), tick(3*S, bid=9.97, ask=9.98), tick(4*S), tick(5*S)],
            [(S, 2*S, (A.id,)), (2*S, 3*S, (A.id,)), (4*S, 5*S, ())],
            post_only_entry=True, exit_on_deselection=True, close_slots_ns=[[S, S//2]], observe=True)
        self.assertEqual(len(orders), 2)
        self.assertTrue(orders[0].is_post_only)
        self.assertEqual(orders[0].avg_px, Decimal("9.99"))
        self.assertEqual(orders[0].ts_last, T + 3*S)
        self.assertEqual(report["openPositions"], 0)
        self.assertEqual(report["costReport"]["status"], "reconciled")

        self.assertEqual(float(report["costReport"]["pnl"]["spreadCost"]), 0)
        self.assertEqual(float(report["costReport"]["pnl"]["fillVsQuoteCost"]), 0)

    def test_partial_resting_bid_keeps_signal_and_closes_filled_shares(self):
        orders, report = self.replay(
            [tick(S), tick(2*S, bid=9.97, ask=9.98, ask_size=3), tick(3*S), tick(4*S), tick(5*S)],
            [(S, 2*S, (A.id,)), (3*S, 4*S, (A.id,))],
            post_only_entry=True, exit_on_deselection=True, close_slots_ns=[[S, S//2]])
        self.assertEqual([(o.ts_init - T, int(o.filled_qty)) for o in orders], [(S, 3), (5*S, 3)])
        self.assertEqual(report["pendingOrders"], 0)
        self.assertIsNone(report["terminalInvalidSession"])

    def test_bid_expires_before_stale_quote_can_fill(self):
        orders, report = self.replay(
            [tick(S), tick(3*S, bid=9.97, ask=9.98), tick(5*S)],
            [(S, 2*S, (A.id,))], max_age_ns=S,
            post_only_entry=True, exit_on_deselection=True, close_slots_ns=[[S, S//2]])
        self.assertEqual(report["buyMissed"], 1)
        self.assertEqual(report["openPositions"], 0)

    def test_resting_bid_cancel_and_expiry(self):
        for selected in [(), (A.id,)]:
            orders, report = self.replay(
                [tick(S), tick(2*S), tick(3*S), tick(5*S), tick(5*S+S//4, bid=9.97, ask=9.98)],
                [(S, 2*S, (A.id,)), (2*S, 3*S, selected)],
                post_only_entry=True, exit_on_deselection=True, close_slots_ns=[[S, S//2]])
            self.assertEqual(len(orders), 1)
            self.assertEqual(int(orders[0].filled_qty), 0)
            self.assertTrue(orders[0].is_canceled)
            self.assertLess(orders[0].ts_last, orders[0].expire_time_ns)
            self.assertEqual(report["pendingOrders"], 0)
            self.assertIsNone(report["terminalInvalidSession"])

    def test_signal_exit_ignores_mark_horizon_and_retries_partial_sale(self):
        orders, _ = self.replay(
            [tick(S), tick(2*S, bid=10), tick(3*S, bid_size=4), tick(4*S), tick(5*S)],
            [(S, 2*S, (A.id,)), (2*S, 3*S, ()), (3*S, 4*S, ()), (4*S, 5*S, ())],
            exit_on_deselection=True, close_slots_ns=[[S, S//2]])
        self.assertEqual([(o.ts_init - T, int(o.filled_qty)) for o in orders],
                         [(S, 10), (3*S, 4), (4*S, 6)])

    def test_daily_assessments_partial_sales_reconcile_and_reset(self):
        rates = {f"2024-01-0{d}": dict(sale_notional_rate="0.00001", share_rate="0.000001")
                 for d in (2, 3)}
        assessments = DailyEquityAssessment(rates)
        ticks = []
        for d in (0, DAY):
            ticks.extend([tick(d+S, ask_size=3), tick(d+3*S, bid_size=4), tick(d+3*S+5_000_000, bid_size=1),
                          tick(d+5*S, bid_size=4)])
        signals = [(d+S, d+2*S, (A.id,)) for d in (0, DAY)]
        orders, report = self.replay(ticks, signals, days=2, release="open",
                                     close_slots_ns=[[3*S, 2*S], [S, S//2]], observe=True,
                                     opening_snapshot=True, max_age_ns=S,
                                     fee_model=PerShareBaseFeeModel(rate="0", minimum="0", cap_fraction="1"),
                                     fee_usd="0", assessments=assessments)
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 1, 2]*2)
        self.assertEqual(report["dailyEquityAssessmentsUsd"], "0.04")
        self.assertEqual(report["reservedUsd"], "0")
        self.assertEqual(report["unsettledUsd"], "29.96")
        self.assertEqual(report["sessionReport"]["invalidSessions"], [])
        self.assertEqual([row["balance"] for row in report["sessionReport"]["daily"]], ["100.95", "100.90"])
        self.assertTrue(report["costReport"]["cashReconciled"])
        self.assertEqual(report["costReport"]["closingBalance"], "100.90")
        self.assertEqual(report["costReport"]["dailyEquityAssessmentsUsd"], "0.04")
        self.assertEqual(Decimal(report["costReport"]["baseCommissionUsd"]), 0)

    def test_alpaca_retail_fees_post_to_native_cash_and_reset_by_day(self):
        model = AlpacaRetailNmsFeeModel()
        ticks = []
        for d in (0, DAY):
            ticks.extend([tick(d+S, ask_size=3), tick(d+3*S, bid_size=4), tick(d+3*S+5_000_000, bid_size=1),
                          tick(d+5*S, bid_size=4)])
        signals = [(d+S, d+2*S, (A.id,)) for d in (0, DAY)]
        orders, report = self.replay(ticks, signals, days=2, release="open",
                                     close_slots_ns=[[3*S, 2*S], [S, S//2]], observe=True,
                                     opening_snapshot=True, max_age_ns=S,
                                     fee_model=model, fee_rule=model.rule)
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 1, 2]*2)
        self.assertEqual(report["sessionReport"]["invalidSessions"], [])
        self.assertEqual([Decimal(row["balance"]) for row in report["sessionReport"]["daily"]],
                         [Decimal("100.95"), Decimal("100.90")])
        self.assertTrue(report["costReport"]["cashReconciled"])
        self.assertEqual(report["costReport"]["commission"], "0.04")
        self.assertEqual(report["feeSchedule"]["kind"], "alpaca_retail_nms")

    def test_per_share_base_fee_changes_affordable_quantity_and_native_commission(self):
        model = PerShareBaseFeeModel(rate="0.25", minimum="1", cap_fraction="0.5")
        orders, report = self.replay([tick(S), tick(3*S)], [(S, 3*S, (A.id,))],
                                     fee_model=model, fee_rule=model.rule)
        self.assertEqual([int(o.filled_qty) for o in orders], [9, 9])
        self.assertEqual([o.ts_last - o.ts_init for o in orders], [10_000_000] * 2)
        self.assertEqual([o.commission(A.quote_currency).as_decimal() for o in orders], [Decimal("2.25")]*2)
        self.assertEqual(report["feeSchedule"]["kind"], "per_share_base")
        self.assertEqual(report["reservedUsd"], "0")

    def test_fee_callback_failure_reaches_the_receiver(self):
        with self.assertRaisesRegex(ValueError, "pUSD binary option"):
            self.replay([tick(S), tick(3*S)], [(S, 3*S, (A.id,))], fee_model=WeatherTakerFeeModel())

    def test_per_share_minimum_and_cap_accrue_across_fills_only_within_one_order(self):
        model = PerShareBaseFeeModel(rate="0.005", minimum="1", cap_fraction="0.01")
        order = SimpleNamespace(client_order_id="order-a", quantity=A.make_qty(300))
        one = A.make_qty(1)
        units = [one, A.make_qty(99), A.make_qty(200)]
        paid = [model.get_commission(order, q, A.make_price(5), A).as_decimal() for q in units]
        self.assertEqual(paid, [Decimal("0.05"), Decimal("0.95"), Decimal("0.50")])
        other = SimpleNamespace(client_order_id="order-b", quantity=one)
        self.assertEqual(model.get_commission(other, one, A.make_price(5), A).as_decimal(), Decimal("0.05"))

    def test_release_from_actual_net_sales_and_idle_open(self):
        ticks = [tick(d*DAY + s*S) for d in range(3) for s in (1, 3)]
        signals = [(d*DAY + S, d*DAY + 3*S, (A.id,)) for d in range(3)]
        orders, report = self.replay(ticks, signals, days=3)
        self.assertEqual([o.ts_init for o in orders if o.side == OrderSide.BUY], [T + S, T + 2*DAY + S])
        self.assertEqual(report["unfunded"], 1)
        self.assertEqual(report["openPositions"], 0)
        self.assertEqual(report["pendingOrders"], 0)
        self.assertEqual(report["reservedUsd"], "0")
        orders, report = self.replay(ticks, signals[:2], days=3, release="open")
        self.assertEqual([o.ts_init for o in orders if o.side == OrderSide.BUY], [T + S, T + DAY + S])
        self.assertEqual(report["unsettledUsd"], "0")

    def test_entry_fraction_uses_remaining_cash_once_per_decision(self):
        ticks = [tick(S), tick(2*S, B), tick(3*S), tick(4*S, B)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (2*S, 4*S, (B.id,))],
                                     entry_cash_fraction="0.5")
        self.assertEqual([int(o.quantity) for o in orders if o.side == OrderSide.BUY], [4, 2])
        self.assertEqual(report["entryCashFraction"], "0.5")
        self.assertEqual(report["openPositions"], 0)

    def test_basket_reserves_fees_and_does_not_replace_a_miss(self):
        ticks = [tick(S), tick(S, B), tick(S + 5_000_000, B, ask=11), tick(3*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id, B.id)), (S+1, 3*S, (A.id,))])
        self.assertEqual([int(o.quantity) for o in orders], [5, 4, 5])
        self.assertTrue(all(o.time_in_force == TimeInForce.IOC for o in orders))
        self.assertEqual(report["buyMissed"], 1)
        self.assertEqual(report["unsettledUsd"], "48.95")
        self.assertEqual(report["openPositions"], 0)

    def test_partial_entry_missed_sale_and_depth_limited_retries_before_short_close(self):
        ticks = [tick(S, ask_size=5), tick(S + 5_000_000, ask_size=3),
                 tick(3*S), tick(3*S + 5_000_000, bid=9.98), tick(4*S, bid=9.97, bid_size=1),
                 tick(5*S, bid=9.96, bid_size=2)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], close=5*S + S//4)
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 0, 1, 2])
        self.assertTrue(all(o.is_reduce_only for o in orders[1:]))
        self.assertEqual(report["buyPartial"], 1)
        self.assertEqual(report["sellMissed"], 1)
        self.assertEqual(report["exitRetries"], 2)
        self.assertEqual(report["openPositions"], 0)

    def test_withdrawal_during_order_latency_clears_the_side_until_requoted(self):
        ticks = [tick(S), tick(S + 5_000_000, ask_size=0), tick(2*S),
                 tick(3*S), tick(3*S + 5_000_000, bid_size=0), tick(4*S)]
        for opening in (False, True):
            with self.subTest(opening=opening):
                orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (2*S, 3*S, (A.id,))],
                                             opening_snapshot=opening, max_age_ns=60*S)
                self.assertEqual([int(o.filled_qty) for o in orders], [0, 10, 0, 10])
                self.assertEqual(report["openPositions"], 0)

    def test_close_slots_use_only_actual_residual_or_stop_on_unflat_close(self):
        for has_second_slot in (True, False):
            with self.subTest(has_second_slot=has_second_slot):
                quotes = [tick(S, ask_size=4), tick(3*S, bid_size=4), tick(3*S+5_000_000, bid_size=1),
                          tick(3*S+S//2), tick(4*S+S//2)]
                if has_second_slot:
                    quotes.append(tick(5*S, bid_size=3))
                # At-close and next-session quotes cannot repair an invalid prior close.
                quotes.extend([tick(6*S), tick(DAY+S)])
                signals = [(S, 2*S, (A.id,))]
                if not has_second_slot:
                    signals.append((DAY+S, DAY+2*S, (A.id,)))
                orders, report = self.replay(
                    quotes, signals, days=2,
                    close_slots_ns=[[3*S, 2*S], [S, S//2]],
                )
                expected = [(S, 4, 4), (3*S, 4, 1)]
                if has_second_slot:
                    expected.append((5*S, 3, 3))
                self.assertEqual([(o.ts_init-T, int(o.quantity), int(o.filled_qty))
                                  for o in orders], expected)
                self.assertTrue(all(o.is_reduce_only and o.time_in_force == TimeInForce.IOC
                                    for o in orders[1:]))
                self.assertEqual(report["closeSlotAttempts"], [1, int(has_second_slot)])
                self.assertEqual(report["openPositions"], int(not has_second_slot))
                self.assertEqual(report["terminalInvalidSession"], None if has_second_slot else "2024-01-02")

    def test_expired_at_arrival_and_no_execution_after_close(self):
        ticks = [tick(S, age=S), tick(2*S), tick(3*S, age=S), tick(4*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (2*S, 3*S, (A.id,))],
                                     max_age_ns=S, close=4*S)
        self.assertEqual(len(orders), 1)
        self.assertEqual(report["invalidEntryQuote"], 1)
        self.assertGreater(report["invalidExitQuote"], 0)
        self.assertEqual(report["openPositions"], 1)

    def test_last_retry_uses_new_quote_and_arrives_strictly_before_close(self):
        close = 3*S + S//2
        ticks = [tick(S), tick(3*S + S//4)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], close=close)
        self.assertEqual(report["invalidExitQuote"], 1)
        self.assertEqual(orders[-1].ts_last, T + close - 1)
        self.assertEqual(report["openPositions"], 0)

    def test_later_decision_at_old_retry_time_uses_only_remaining_settled_cash(self):
        ticks = [tick(S, ask_size=2), tick(3*S), tick(4*S), tick(5*S)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (4*S, 5*S, (A.id,))])
        self.assertEqual([int(o.quantity) for o in orders], [2, 2, 7, 7])
        self.assertEqual(report["fundingLimited"], 1)
        self.assertEqual(report["openPositions"], 0)

    def test_independent_receipts_allow_same_price_and_depth_next_session(self):
        for excursion in ([], [tick(4*S, bid=10.99, ask=11)]):
            with self.subTest(excursion=bool(excursion)):
                ticks = [tick(S, ask_size=4), tick(3*S, bid_size=4), *excursion,
                         tick(DAY+S, ask_size=4), tick(DAY+3*S, bid_size=4)]
                orders, report = self.replay(ticks, [(S, 3*S, (A.id,)), (DAY+S, DAY+3*S, (A.id,))],
                                             days=2, liquidity_consumption=False, max_age_ns=S)
                self.assertEqual([int(o.filled_qty) for o in orders], [4, 4, 4, 4])
                self.assertEqual(report["openPositions"], 0)
                self.assertEqual((report["retryNs"], report["orderLatencyNs"],
                                  report["maxAgeNs"]), (str(S), "10000000", str(S)))

    def test_opening_snapshot_resets_consumption_only_across_sessions(self):
        quotes = [tick(S, ask_size=4), tick(3*S, bid_size=4), tick(4*S, bid=11, ask=12),
                  tick(DAY, age=S), tick(DAY+S, ask_size=4), tick(DAY+3*S, bid_size=4)]
        orders, report = self.replay(quotes, [(S, 3*S, (A.id,)), (DAY+S, DAY+3*S, (A.id,))],
                                     days=2, opening_snapshot=True, max_age_ns=S)
        self.assertEqual([int(o.filled_qty) for o in orders], [4, 4, 4, 4])
        self.assertEqual(report["openPositions"], 0)
        ticks = [tick(S, ask_size=5), tick(3*S, bid_size=2), tick(4*S, bid_size=2, ask=11),
                 tick(5*S, bid_size=3)]
        orders, _ = self.replay(ticks, [(S, 3*S, (A.id,))], opening_snapshot=True, max_age_ns=S)
        self.assertEqual([int(o.filled_qty) for o in orders], [5, 2, 0, 3])

    def test_partial_sale_cannot_reuse_depth_seen_during_latency(self):
        ticks = [tick(S, ask_size=5), tick(3*S, bid_size=5),
                 tick(3*S+5_000_000, bid_size=2), tick(5*S, bid_size=3)]
        orders, report = self.replay(ticks, [(S, 3*S, (A.id,))], liquidity_consumption=False)
        self.assertEqual([int(o.filled_qty) for o in orders], [5, 2, 3])
        self.assertEqual(orders[-1].ts_init, T+5*S)
        self.assertEqual(report["exitQuoteAlreadyUsed"], 1)
        self.assertEqual(report["exitRetries"], 1)
        self.assertEqual(report["sellPartial"], 1)
        self.assertEqual(report["openPositions"], 0)

    def test_new_entry_needs_a_receipt_after_the_last_buy_fill(self):
        ticks = [tick(S, ask_size=5), tick(S+10_000_000, ask_size=3), tick(4*S, ask_size=3), tick(5*S)]
        signals = [(S, 2*S, (A.id,)), (3*S, 4*S, (A.id,)), (4*S, 5*S, (A.id,))]
        orders, report = self.replay(ticks, signals, liquidity_consumption=False)
        self.assertEqual([o.ts_init for o in orders], [T+S, T+2*S, T+4*S, T+5*S])
        self.assertEqual([int(o.filled_qty) for o in orders], [3, 3, 3, 3])
        self.assertEqual(report["entryQuoteAlreadyUsed"], 1)
        self.assertEqual(report["openPositions"], 0)

    def test_overlapping_entries_exit_by_deadline_even_when_netted(self):
        for other in (A, B):
            with self.subTest(other=other):
                ticks = [tick(S, ask_size=2), tick(2*S, other), tick(3*S, other), tick(4*S)]
                orders, report = self.replay(ticks, [(S, 4*S, (A.id,)), (2*S, 3*S, (other.id,))])
                self.assertEqual([(o.ts_init-T, o.instrument_id, int(o.filled_qty)) for o in orders],
                                 [(S, A.id, 2), (2*S, other.id, 7), (3*S, other.id, 7), (4*S, A.id, 2)])
                self.assertEqual(report["openPositions"], 0)

    def test_pending_entry_reserves_only_its_own_budget(self):
        ticks = [tick(S, ask_size=2), tick(S, B), tick(3*S, B), tick(4*S)]
        orders, report = self.replay(ticks, [(S, 4*S, (A.id,)), (S+1, 3*S, (B.id,))])
        self.assertEqual([int(o.filled_qty) for o in orders], [2, 7, 7, 2])
        self.assertEqual(report["reservedUsd"], "0")

    def test_shallow_book_leaves_budget_for_other_pick(self):
        ticks = [tick(S, ask_size=2), tick(S, B), tick(3*S), tick(3*S, B)]
        orders, _ = self.replay(ticks, [(S, 3*S, (B.id, A.id))])
        self.assertEqual([int(o.filled_qty) for o in orders], [2, 7, 2, 7])

    def test_close_windows_allow_multiple_entries_and_partial_sales_per_name(self):
        ticks = [tick(S, ask_size=2), tick(S, B, ask_size=3), tick(2*S, ask_size=1)]
        for second in (3, 4, 5):
            ticks.extend([tick(second*S, name, bid_size=1) for name in (A, B)])
        orders, report = self.replay(ticks, [(S, 3*S, (A.id, B.id)), (2*S, 3*S, (A.id,))],
                                     close_slots_ns=[[3*S, 2*S], [2*S, S], [S, S//2]],
                                     liquidity_consumption=False)
        self.assertEqual([int(o.filled_qty) for o in orders], [2, 3, 1] + [1]*6)
        self.assertEqual(report["closeSlotAttempts"], [2, 2, 2])
        self.assertEqual(report["openPositions"], 0)

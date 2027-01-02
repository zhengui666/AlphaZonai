"""One scheduled historical study inside the isolated Nautilus receiver."""
import contextlib
import json
import re
import sys
import traceback
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from time import perf_counter_ns

from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.common import CacheConfig
from nautilus_trader.core import dt_to_unix_nanos
from nautilus_trader.execution import FixedFeeModel, StaticLatencyModel
from nautilus_trader.model import (
    AccountType, Bar, BookType, Currency, InstrumentId, Money, OmsType, OrderPendingCancel,
    OrderPendingUpdate, OrderSubmitted, QuoteTick, StandardMarginModel, Venue,
)

if __name__ == "__main__":
    sys.path.insert(0, "/work")

from nautilus_ext.actor import Actor, callback, check_callbacks


class VenueClock(Actor):
    """Wake the venue on arrival even if the next quote is much later."""

    def __init__(self, insert_ns, update_ns, cancel_ns, end_ns):
        super().__init__()
        self.delays = {OrderSubmitted: insert_ns, OrderPendingUpdate: update_ns, OrderPendingCancel: cancel_ns}
        self.end_ns = end_ns
        self.pending = set()

    def on_start(self):
        self.subscribe_topic("alphazonai.order", self.schedule)

    def on_stop(self):
        self.unsubscribe_topic("alphazonai.order", self.schedule)

    def schedule(self, event):
        delay = self.delays.get(type(event))
        if delay:
            when = event.ts_event + delay
            if when <= self.end_ns and when not in self.pending:
                self.pending.add(when)
                self.clock.set_time_alert_ns(f"arrival-{when}", when, allow_past=False)

    def on_time_event(self, event):
        self.pending.remove(event.ts_event)


class SessionSchedule(Actor):
    """Publish the opening universe at each configured pre-open release."""

    def __init__(self, sessions, configs, start, end, ordered=False):
        super().__init__()
        from nautilus_ext.history_selectors import distinct_session_releases, roster_kinds

        self.sessions = distinct_session_releases(sessions, start, end)
        opens = sorted({int(row["open_ns"]) for row in self.sessions.values()})
        self.selectors = defaultdict(list)
        self.ordered = ordered
        self.by_kind = defaultdict(lambda: defaultdict(list))
        chosen = roster_kinds((d.data_type.__name__ for d in configs), ordered)
        for data in configs:
            kind = data.data_type.__name__
            if kind in chosen:
                ids = [data.instrument_id] if data.instrument_id else data.instrument_ids
                if not ids:
                    raise ValueError("Session schedule needs explicit instrument selectors")
                group = tuple(map(str, ids))
                for i in range(bisect_left(opens, data.start_time_nanos), bisect_right(opens, data.end_time_nanos)):
                    self.selectors[opens[i]].append(group)
                    if ordered:
                        self.by_kind[opens[i]][kind].append(group)

    def on_start(self):
        for at in self.sessions:
            self.clock.set_time_alert_ns(f"session-{at}", at, self.release, allow_past=False)

    @callback
    def release(self, event):
        row = self.sessions[event.ts_event]
        opened = int(row["open_ns"])
        names = {name for ids in self.selectors[opened] for name in ids}
        message = dict(row, instrument_ids=sorted(names))
        if self.ordered:
            message["observation_inputs"] = {kind: sorted({name for ids in groups for name in ids})
                                             for kind, groups in sorted(self.by_kind[opened].items())}
        self.publish_message("alphazonai.session", message)


def add_market(engine, raw, execute):
    from nautilus_ext import fees

    options = dict(raw)
    venue = Venue(options.pop("name"))
    options["oms_type"] = OmsType.from_str(raw["oms_type"])
    options["account_type"] = AccountType.from_str(raw["account_type"])
    options["starting_balances"] = [Money.from_str(value) for value in raw["starting_balances"]]
    options["book_type"] = BookType.from_str(raw.get("book_type", "L1_MBP"))
    if raw.get("base_currency"):
        options["base_currency"] = Currency.from_str(raw["base_currency"])
    if raw.get("default_leverage") is not None:
        options["default_leverage"] = Decimal(str(raw["default_leverage"]))
    if raw.get("leverages"):
        options["leverages"] = {InstrumentId.from_str(i): Decimal(str(v)) for i, v in raw["leverages"].items()}
    if margin := raw.get("margin_model"):
        if margin.get("model_type") != "standard":
            raise ValueError("Unsupported margin model")
        options["margin_model"] = StandardMarginModel()

    delays = (0, 0, 0)
    if latency := raw.get("latency_model"):
        if latency["latency_model_path"].split(":")[-1] not in ("LatencyModel", "StaticLatencyModel"):
            raise ValueError("Expected fixed native latency")
        settings = latency["config"]
        options["latency_model"] = StaticLatencyModel(**settings)
        delays = tuple(settings.get("base_latency_nanos", 0) + settings.get(f"{k}_latency_nanos", 0)
                       for k in ("insert", "update", "cancel"))

    sizing = {}
    if execute and (raw.get("allow_cash_borrowing") or not raw.get("fee_model")):
        raise ValueError("Execution requires a funded venue with explicit fees")
    if fee := raw.get("fee_model"):
        path, name = fee["fee_model_path"].split(":")
        fields = fee.get("config", {})
        if name == "FixedFeeModel":
            commission = Money.from_str(fields["commission"])
            options["fee_model"] = FixedFeeModel(**dict(fields, commission=commission))
            if commission.currency == fees.USD and fields.get("charge_commission_once", True):
                sizing["fee_usd"] = commission.as_decimal()
        elif path == "nautilus_ext.fees" and name.endswith("FeeModel"):
            model = getattr(fees, name)(**fields)
            options["fee_model"] = model
            sizing["fee_rule"] = model.rule
        else:
            raise ValueError("Unsupported native fee model")
    else:
        # A data-only venue cannot submit orders, but Nautilus requires a fee model.
        options["fee_model"] = FixedFeeModel(Money(0, options["starting_balances"][0].currency))

    engine.add_venue(venue=venue, **options)
    return venue, delays, sizing


def order_counts(cache):
    # cache.orders() clones every order and its event history into Python at once.
    filled = 0
    invalid = False
    for key in cache.client_order_ids():
        order = cache.order(key)
        filled += float(order.filled_qty) > 0
        invalid = invalid or not order.is_closed or order.status.name in ("DENIED", "REJECTED")
    return filled, invalid


def main():
    from nautilus_ext.catalog_window import add_instruments, replay_data, select_data
    from nautilus_ext.study import register, results

    request = json.load(sys.stdin)
    raw, study = request["run"], request["study"]
    start, end = (datetime.fromisoformat(request[k]) for k in ("start", "end"))
    # Nautilus includes both endpoints. Study end dates are exclusive.
    start_ns, end_ns = dt_to_unix_nanos(start), dt_to_unix_nanos(end) - 1
    for item in raw["data"]:
        item["catalog_path"] = "/input/catalog"
    data = select_data(raw["data"], start_ns, end_ns)
    chunk = raw.get("chunk_size")
    spec, = raw["venues"]
    options = dict(raw.get("engine", {}), bypass_logging=True, run_analysis=False)
    options.pop("strategies", None)
    options.pop("logging", None)
    if "cache" in options:
        cache = dict(options["cache"])
        if "tick_capacity" in cache:
            cache["data_capacity"] = cache.pop("tick_capacity")
        options["cache"] = CacheConfig(**cache)
    if options.get("data_engine"):
        from nautilus_trader.data import DataEngineConfig
        options["data_engine"] = DataEngineConfig(**options["data_engine"])
    if options.get("catalogs"):
        from nautilus_trader.persistence import DataCatalogConfig
        options["catalogs"] = [DataCatalogConfig(**dict(c, path="/input/catalog", read_only=True))
                               for c in options["catalogs"]]
    engine = BacktestEngine(BacktestEngineConfig(**options))
    ordered = opening = None
    try:
        # rc12 only handles explicit session deletes in the depth matcher.
        # OpeningBooks supplies the single published level and no deeper liquidity.
        market = dict(spec, book_type="L2_MBP") if study["opening_snapshot"] else spec
        venue, delays, sizing = add_market(engine, market, study["execute"])
        add_instruments(engine, data, raw["venues"])
        if study["ordered_history"]:
            from nautilus_ext.ordered_history import OrderedHistory
            ordered = OrderedHistory(Path("/input/catalog/history-order.jsonl"), start_ns, end_ns)
        fields = ("date", "at_ns", "open_ns", "close_ns", "settlement_date",
                  "previous_session_date", "roster_value", "signal_inputs")
        schedule = [{k: row[k] for k in fields if k in row} for row in request["session_schedule"]]
        calendar = SessionSchedule(schedule, data, start_ns, end_ns, ordered is not None)
        engine.add_actor(calendar)
        if study["execute"] and any(delays):
            engine.add_actor(VenueClock(*delays, end_ns))
        if study["opening_snapshot"]:
            from nautilus_ext.opening_book import OpeningBooks

            kinds = {d.data_type for d in data}
            if (not chunk or QuoteTick not in kinds or kinds - {QuoteTick, Bar}
                    or spec.get("book_type", "L1_MBP") != "L1_MBP" or Bar in kinds and spec.get("bar_execution", True)):
                raise ValueError("Opening snapshots require streamed L1 quotes with quote-only execution")
            opening = OpeningBooks(calendar, study["config"]["max_age_ns"])
        observers = register(engine, study, venue, delays, sizing, calendar.sessions)
        if any("data.bars.*" in names for names in study["adapted"].values()):
            from nautilus_ext.signals import BarPublications

            engine.add_actor(BarPublications(data))
        try:
            replay_data(engine, data, start_ns, end_ns, chunk, stream_by_day=request.get("stream_by_day", False),
                        opening_books=opening, ordered_history=ordered)
        finally:
            check_callbacks()
        report = engine.get_result()
        filled, invalid = order_counts(engine.cache)
        metrics = {"orders": report.total_orders, "filledOrders": filled, "positions": report.total_positions,
                   "iterations": report.iterations, "first": start.isoformat(), "endExclusive": end.isoformat()}
        if filled == 0:
            # A successful native report alone does not distinguish empty input,
            # unfinished orders, or a rejected request from a zero-fill replay.
            if report.iterations <= 0 or engine.cache.positions_open() or invalid:
                raise ValueError("Zero-fill replay did not complete with populated input and terminal state")
            metrics["disposition"] = "completed_no_fills"
        if report.run_started is not None and report.run_finished is not None:
            metrics["replayMs"] = (report.run_finished - report.run_started) / 1_000_000

        reporting = perf_counter_ns()
        metrics["study"] = results(observers, study, spec, data, calendar.sessions)
        metrics["reportMs"] = (perf_counter_ns() - reporting) / 1_000_000
        if ordered is not None:
            metrics["study"]["market"]["orderedReceiptGroups"] = ordered.ordered_groups
        if opening is not None:
            metrics["study"]["market"]["openingSnapshots"] = opening.count
        return metrics
    finally:
        if ordered is not None:
            ordered.close()
        engine.dispose()


def factor_error(exc):
    if isinstance(exc, SyntaxError):
        frames = [(exc.filename, exc.lineno)]
    else:
        frames = [(frame.f_code.co_filename, line) for frame, line in traceback.walk_tb(exc.__traceback__)]
    for file, line in reversed(frames):
        match = re.fullmatch(r"/work/signal_(\d+)\.py", file or "")
        if match:
            field = exc.args[0] if isinstance(exc, KeyError) and exc.args else getattr(exc, "name", None)
            return dict(type=type(exc).__name__, index=int(match[1]), line=line,
                        field=field if isinstance(field, str) else None)


def report_number(value):
    if isinstance(value, Decimal) and value.is_finite():
        return str(value)
    raise TypeError(type(value).__name__)


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = main()
        print(json.dumps(result, default=report_number, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        print(json.dumps({"detail": factor_error(exc)}))
        raise SystemExit(1)

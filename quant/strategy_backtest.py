"""Run a native Nautilus backtest. Called only inside the isolated receiver."""
import json
import contextlib
import re
import traceback
import sys
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import datetime, timezone
from decimal import Decimal
from functools import cache
from itertools import pairwise
from operator import attrgetter
from pathlib import Path
from time import perf_counter_ns
from types import SimpleNamespace

from msgspec.structs import replace
from nautilus_trader.backtest.config import BacktestRunConfig
from nautilus_trader.backtest.node import BacktestNode, get_latency_model, is_backtest_force_stop
from nautilus_trader.common.actor import Actor
from nautilus_trader.core.datetime import time_object_to_dt
from nautilus_trader.data.messages import SubscribeData
from nautilus_trader.model.data import Bar, BarSpecification, OrderBookDelta, QuoteTick, TradeTick
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.events import OrderPendingCancel, OrderPendingUpdate, OrderSubmitted
from nautilus_trader.persistence.catalog.parquet import _parse_filename_timestamps
from nautilus_trader.persistence.funcs import urisafe_identifier

DAY = 86_400_000_000_000


def use_streamed_data(engine, configs):
    # Nautilus recognizes a stream only after its first chunk. An earlier subscription
    # would pull it again from the engine catalog without the selector's date bounds.
    streams = set()
    for item in configs:
        kind = item.data_type
        if kind in (Bar, QuoteTick, TradeTick):
            ids = replace(item, data_cls=kind).query["identifiers"]
            if ids:
                streams.update((kind, str(i)) for i in ids)
            else:
                streams.add((kind, None))
    bus = engine.kernel.msgbus
    execute = engine.kernel.data_engine.execute

    def dispatch(command):
        if isinstance(command, SubscribeData):
            kind = command.data_type.type
            key = getattr(command, "bar_type", None) if kind is Bar else command.instrument_id
            if ((kind, None) in streams or (kind, str(key)) in streams or
                    (kind is Bar and key is not None and (Bar, str(key.instrument_id)) in streams)):
                command.params["skip_catalog_data"] = True
        execute(command)

    bus.deregister("DataEngine.execute", execute)
    bus.register("DataEngine.execute", dispatch)


class VenueClock(Actor):
    """Wake the native venue when a command arrives between market updates."""

    def __init__(self, models, end_ns):
        super().__init__()
        self.delays = {}
        for name, model in models.items():
            self.delays[name, OrderSubmitted] = model.insert_latency_nanos
            self.delays[name, OrderPendingUpdate] = model.update_latency_nanos
            self.delays[name, OrderPendingCancel] = model.cancel_latency_nanos
        self.end_ns = end_ns

    def on_start(self):
        self.msgbus.subscribe(topic="events.order.*", handler=self.schedule)

    def on_stop(self):
        self.msgbus.unsubscribe(topic="events.order.*", handler=self.schedule)

    def schedule(self, event):
        delay = self.delays.get((event.instrument_id.venue.value, type(event)))
        if delay:
            when = event.ts_event + delay
            if when <= self.end_ns and str(when) not in self.clock.timer_names:
                # Nautilus drains due commands immediately after a timer callback.
                self.clock.set_time_alert_ns(str(when), when, lambda _: None, allow_past=False)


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

    def release(self, event):
        row = self.sessions[event.ts_event]
        opened = int(row["open_ns"])
        names = {name for ids in self.selectors[opened] for name in ids}
        message = dict(row, instrument_ids=sorted(names))
        if self.ordered:
            message["observation_inputs"] = {kind: sorted({name for ids in groups for name in ids})
                                             for kind, groups in sorted(self.by_kind[opened].items())}
        self.msgbus.publish(topic="alphazonai.session", msg=message)


class AlignedCatalogNode(BacktestNode):
    """Keep equal receipt times together when Nautilus splits data by row count."""

    opening_books = None
    ordered_history = None

    def _run_streaming(self, run_config_id, engine, data_configs, chunk_size, start=None, end=None):
        pending = []

        def replay(rows):
            if self.ordered_history is not None:
                rows = self.ordered_history.apply(rows)
            if self.opening_books is not None:
                rows = self.opening_books.apply(rows)
            engine.add_data(data=rows, validate=False, sort=True)
            engine.run(start=start, end=end, run_config_id=run_config_id, streaming=True)
            engine.clear_data()

        def collect(data, **_):
            # Nautilus fires same-time timers at the end of every engine.run().
            pending.extend(data)
            if pending:
                boundary = bisect_left(pending, pending[-1].ts_init, key=attrgetter("ts_init"))
                if self.ordered_history is not None:
                    from nautilus_ext.ordered_history import check_group_size

                    check_group_size(len(pending) - boundary)
                if boundary:
                    replay(pending[:boundary])
                    del pending[:boundary]

        stream = SimpleNamespace(add_data=collect, run=lambda **_: None,
                                 clear_data=lambda: None, end=lambda: None)
        super()._run_streaming(run_config_id, stream, data_configs, chunk_size, start, end)
        if pending and not is_backtest_force_stop():
            replay(pending)
        if not is_backtest_force_stop():
            if self.ordered_history is not None:
                self.ordered_history.finish()
            engine.end()


def daily_catalog(catalog, first, last):
    """Index the receiver's one read-only catalog for this replay only."""
    if catalog.fs_protocol != "file":
        return catalog
    indexes = {}

    def filter_files(data_cls, file_paths, identifiers, start, end):
        if data_cls not in indexes or indexes[data_cls][0] is not file_paths:
            pending = {}
            for i, path in enumerate(file_paths):
                pending.setdefault(path.rsplit("/", 2)[-2], []).append((i, path))
            indexes[data_cls] = file_paths, frozenset(pending), pending, {}
        _, names, pending, days = indexes[data_cls]
        selected = names
        if identifiers:
            if not isinstance(identifiers, list):
                identifiers = [identifiers]
            requested = {urisafe_identifier(i) for i in identifiers}
            selected = names & requested
            # Native Bar matching tries exact IDs before prefixes across the entire list.
            if not selected and data_cls in [Bar, *Bar.__subclasses__()]:
                prefixes = tuple(i + "-" for i in requested)
                selected = {name for name in names if name.startswith(prefixes)}

        # Dated selectors share intervals. Load each name once and retain catalog order.
        for name in pending.keys() & selected:
            for i, path in pending.pop(name):
                a, b = _parse_filename_timestamps(path) or (first, last)
                interval = (i, path, name, a, b)
                for day in range(max(a, first) // DAY, min(b, last) // DAY + 1):
                    days.setdefault(day, []).append(interval)
        lo, hi = time_object_to_dt(start).value, time_object_to_dt(end).value
        matches = ((i, path) for i, path, name, a, b in days.get(lo // DAY, ())
                   if name in selected and a <= hi and b >= lo)
        return [path for _, path in sorted(matches)]

    return SimpleNamespace(get_file_list_from_data_cls=cache(catalog.get_file_list_from_data_cls),
                           filter_files=filter_files, backend_session=catalog.backend_session)


def _selector_windows(configs, unit):
    starts, stops = defaultdict(list), defaultdict(list)
    for i, config in enumerate(configs):
        if config.start_time <= config.end_time:
            starts[config.start_time // unit].append(i)
            stops[config.end_time // unit + 1].append(i)
    active = set()
    for left, right in pairwise(sorted(starts.keys() | stops.keys())):
        active.difference_update(stops.get(left, ()))
        active.update(starts.get(left, ()))
        if active:
            yield left, right, [configs[i] for i in sorted(active)]


def _table_family(config):
    if config.instrument_id or config.instrument_ids:
        kind = config.data_type
        if kind in (QuoteTick, TradeTick):
            return kind
        if kind is Bar and config.bar_spec and config.bar_types is None:
            try:
                return kind, BarSpecification.from_str(str(config.bar_spec))
            except ValueError:
                return None


def daily_inputs(configs, lo, last):
    scoped = [replace(c, start_time=max(c.start_time_nanos, lo), end_time=min(c.end_time_nanos, last),
                      optimize_file_loading=False) for c in configs]
    for first, stop, group in _selector_windows(scoped, DAY):
        families = {_table_family(c) for c in group}
        for day in range(first, stop):
            rows = [replace(c, start_time=max(c.start_time, day * DAY),
                            end_time=min(c.end_time, (day + 1) * DAY - 1)) for c in group]
            # Disjoint tables can keep independent query bounds in one native session.
            if len(rows) == 1 or (None not in families and len(families) == len(rows)):
                yield rows
            else:
                # A file can only be registered once. Split possible repeats at selector changes.
                for left, right, active in _selector_windows(rows, 1):
                    yield [replace(c, start_time=left, end_time=right - 1) for c in active]


class DailyCatalogNode(AlignedCatalogNode):
    """Bound native catalog prefetch without restarting the engine or its clock."""

    def _create_engine(self, run_config_id):
        # Nautilus reads every dated selector, then discards definitions already in the engine.
        load = self.load_catalog
        venues = {v.name: v for v in self._configs[run_config_id].venues}

        def catalog(config):
            def instruments(instrument_ids):
                if instrument_ids:
                    cache = self.get_engine(run_config_id).cache
                    instrument_ids = [i for i in instrument_ids if cache.instrument(i) is None]
                    if not instrument_ids:
                        return []
                # BacktestNode 1.231 builds the complete cached ID set for
                # every definition. Preserve native insertion order and
                # first-definition wins with a single cache lookup per ID.
                engine = self.get_engine(run_config_id)
                for instrument in load(config).instruments(instrument_ids=instrument_ids) or []:
                    if engine.cache.instrument(instrument.id) is None:
                        venue = venues.get(instrument.id.venue.value)
                        if (venue and venue.account_type == "MARGIN" and isinstance(instrument, Equity)
                                and venue.margin_model and venue.margin_model.model_type == "standard"):
                            # SIP equity definitions omit margin rates. StandardMarginModel
                            # charges these rates directly, without another leverage division.
                            leverage = (venue.leverages or {}).get(str(instrument.id), venue.default_leverage)
                            rate = Decimal(1) / Decimal(str(leverage))
                            instrument = Equity.from_dict(dict(
                                Equity.to_dict(instrument),
                                margin_init=str(instrument.margin_init or rate),
                                margin_maint=str(instrument.margin_maint or rate),
                            ))
                        engine.add_instrument(instrument)
                return []

            return SimpleNamespace(instruments=instruments)

        self.load_catalog = catalog
        try:
            return super()._create_engine(run_config_id)
        finally:
            del self.load_catalog

    def _run_streaming(self, run_config_id, engine, data_configs, chunk_size, start=None, end=None):
        if not data_configs:
            raise ValueError("No data in the requested interval")
        lo, last = time_object_to_dt(start).value, time_object_to_dt(end).value
        files = daily_catalog(self.load_catalog(data_configs[0]), lo, last)
        self.load_catalog = lambda _: files
        try:
            self._stream_days(run_config_id, engine, data_configs, chunk_size, start, end, lo, last)
        finally:
            del self.load_catalog

    def _stream_days(self, run_config_id, engine, data_configs, chunk_size, start, end, lo, last):
        # Nautilus finalizes the engine after each query. Defer that call until all days are read.
        stream = SimpleNamespace(add_data=engine.add_data, run=engine.run,
                                 clear_data=engine.clear_data, end=lambda: None)
        for inputs in daily_inputs(data_configs, lo, last):
            super()._run_streaming(run_config_id, stream, inputs, chunk_size, start, end)
            if is_backtest_force_stop():
                return
        if not engine.iteration:
            raise ValueError("No data in the requested interval")
        engine.end()


def main():
    request = json.load(sys.stdin)
    raw = request["run"]
    # Nautilus end is inclusive. Stop one nanosecond before the exclusive end.
    # User date windows are whole UTC days. Keep the endpoint as a native ns integer.
    start = datetime.fromisoformat(request["start"])
    end = datetime.fromisoformat(request["end"])
    def ns(dt):
        delta = dt - datetime(1970, 1, 1, tzinfo=timezone.utc)
        return (delta.days * 86400 + delta.seconds) * 1_000_000_000 + delta.microseconds * 1000
    end_ns = ns(end) - 1
    raw["start"], raw["end"] = start.isoformat(), end_ns
    raw["dispose_on_completion"], raw["raise_exception"] = False, True
    for data in raw["data"]:
        data["catalog_path"] = "/input/catalog"
        data["catalog_fs_protocol"] = "file"
        data.pop("catalog_fs_storage_options", None)
        data.pop("catalog_fs_rust_storage_options", None)
    engine = raw.setdefault("engine", {})
    study = request["study"]
    engine["strategies"] = []
    # Study receipts use the native account and observers below. The end-of-run
    # Analyzer would also build a per-trade pandas series which we never export.
    engine["run_analysis"] = False
    engine.setdefault("logging", {})["bypass_logging"] = True
    sys.path.insert(0, "/work")
    config = BacktestRunConfig.parse(json.dumps(raw, allow_nan=False).encode())
    config = replace(config, data=[d for d in config.data
                                   if d.start_time_nanos <= end_ns and d.end_time_nanos >= ns(start)])
    node_type = DailyCatalogNode if request.get("stream_by_day") else AlignedCatalogNode
    node = node_type([config])
    try:
        if study.get("ordered_history"):
            from nautilus_ext.ordered_history import MAX_TIED_ROWS, OrderedHistory

            if (request.get("stream_by_day") or not config.chunk_size
                    or config.engine.catalogs or config.chunk_size > MAX_TIED_ROWS
                    or study["execute"] or study["opening_snapshot"]
                    or config.engine.data_engine.emit_quotes_from_book
                    or config.engine.data_engine.emit_quotes_from_book_depths
                    or {d.data_type for d in config.data} != {OrderBookDelta, TradeTick}
                    or any(v.book_type != "L2_MBP" or v.trade_execution or v.bar_execution
                           for v in config.venues)):
                raise ValueError("Ordered history requires streamed native L2 and trades without execution")
            node.ordered_history = OrderedHistory(Path("/input/catalog/history-order.jsonl"), ns(start), end_ns)
        models = {v.name: get_latency_model(v) for v in config.venues
                  if v.latency_model and v.latency_model.latency_model_path in (
                      "nautilus_trader.backtest.models:LatencyModel",
                      "nautilus_trader.backtest.models.latency:LatencyModel")}
        streaming_catalog = config.chunk_size and config.engine.catalogs
        schedule = request["session_schedule"]
        node.build()
        fields = ("date", "at_ns", "open_ns", "close_ns", "settlement_date",
                  "previous_session_date", "roster_value", "signal_inputs")
        schedule = [{k: row[k] for k in fields if k in row} for row in schedule]
        calendar = SessionSchedule(schedule, config.data, ns(start), end_ns, study.get("ordered_history") is True)
        node.get_engine(config.id).add_actor(calendar)
        if streaming_catalog:
            use_streamed_data(node.get_engine(config.id), config.data)
        if models:
            node.get_engine(config.id).add_actor(VenueClock(models, end_ns))
        from nautilus_ext.study import register

        if study["opening_snapshot"]:
            from nautilus_ext.opening_book import OpeningBooks

            kinds = {d.data_type for d in config.data}
            if (not config.chunk_size or QuoteTick not in kinds or kinds - {QuoteTick, Bar}
                    or any(v.book_type != "L1_MBP" or (Bar in kinds and v.bar_execution)
                           for v in config.venues)):
                raise ValueError("Opening snapshots require streamed L1 quotes with quote-only execution")
            node.opening_books = OpeningBooks(calendar, study["config"]["max_age_ns"])
        observers = register(node.get_engine(config.id), study, config.venues, models, calendar.sessions)
        reports = node.run()
        engine = node.get_engine(config.id)
        if len(reports) != 1 or engine is None:
            raise RuntimeError("Native backtest did not finish")
        report = reports[0]
        orders = engine.cache.orders()
        filled = sum(float(o.filled_qty) > 0 for o in orders)
        metrics = {"orders": report.total_orders, "filledOrders": filled, "positions": report.total_positions,
                   "iterations": report.iterations, "first": start.isoformat(), "endExclusive": end.isoformat()}
        if filled == 0:
            # A successful native report alone does not distinguish empty input,
            # unfinished orders, or a rejected request from a zero-fill replay.
            if (report.iterations <= 0 or engine.cache.positions_open() or
                    any(not o.is_closed or o.status.name in ("DENIED", "REJECTED") for o in orders)):
                raise ValueError("Zero-fill replay did not complete with populated input and terminal state")
            metrics["disposition"] = "completed_no_fills"
        if report.run_started is not None and report.run_finished is not None:
            metrics["replayMs"] = (report.run_finished - report.run_started) / 1_000_000
        from nautilus_ext.study import results

        reporting = perf_counter_ns()
        metrics["study"] = results(observers, study, config, calendar.sessions)
        metrics["reportMs"] = (perf_counter_ns() - reporting) / 1_000_000
        if node.ordered_history is not None:
            metrics["study"]["market"]["orderedReceiptGroups"] = node.ordered_history.ordered_groups
        if node.opening_books is not None:
            metrics["study"]["market"]["openingSnapshots"] = node.opening_books.count
        return metrics
    finally:
        if node.ordered_history is not None:
            node.ordered_history.close()
        node.dispose()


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

"""Read local historical partitions into a single native Nautilus replay."""
from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from decimal import Decimal
from functools import cache
from heapq import merge
from itertools import islice, pairwise
import json
from operator import attrgetter
import os
from pathlib import Path
import shutil

import fcntl
from hashlib import sha256
import re
import tempfile

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from nautilus_trader import model, persistence
from nautilus_trader.core import dt_to_unix_nanos, unix_nanos_to_iso8601
from nautilus_trader.model import Bar, BarType, Equity, OrderBookDelta, QuoteTick, TradeTick

DAY = 86_400_000_000_000
TAPE = {QuoteTick: ("quotes", "quote_tick"), Bar: ("bars", "bar"),
        TradeTick: ("trades", "trade_tick"), OrderBookDelta: ("order_book_deltas", "order_book_delta")}
RECEIVED = attrgetter("ts_init")


@dataclass
class Selector:
    catalog_path: str
    data_type: type
    instrument_id: str | None
    instrument_ids: list[str] | None
    bar_spec: str | None
    bar_types: list[str] | None
    start_time_nanos: int
    end_time_nanos: int

    @property
    def ids(self):
        return [self.instrument_id] if self.instrument_id else self.instrument_ids

    @property
    def series(self):
        if self.bar_types:
            return self.bar_types
        if self.bar_spec and self.ids:
            return [f"{i}-{self.bar_spec}-EXTERNAL" for i in self.ids]
        return self.ids


def select_data(data, start_ns, end_ns):
    """Resolve the profile's inclusive native selectors before reading any files."""
    selectors = []
    for row in data:
        lo, hi = row.get("start_time"), row.get("end_time")
        lo = max(start_ns, dt_to_unix_nanos(lo)) if lo is not None else start_ns
        hi = min(end_ns, dt_to_unix_nanos(hi)) if hi is not None else end_ns
        if lo > hi:
            continue
        name = row["data_cls"].split(":")[-1]
        kind = getattr(model, name, None)
        if kind not in TAPE or row.get("filter_expr"):
            raise ValueError(f"Unsupported historical selector for {name}")
        ids, bars = row.get("instrument_ids"), row.get("bar_types")
        if bars and not ids and not row.get("instrument_id"):
            ids = list(dict.fromkeys(str(BarType.from_str(b).instrument_id) for b in bars))
        selectors.append(Selector(row.get("catalog_path", "/input/catalog"), kind, row.get("instrument_id"),
                                  ids, row.get("bar_spec"), bars, lo, hi))
    return selectors


def _series(path, cls, identifiers):
    folders = TAPE.get(cls) or (re.sub(r"(?<!^)([A-Z])", r"_\1", cls.__name__).lower(),)
    roots = [Path(path) / "data" / folder for folder in folders]
    if not identifiers:
        return sorted(series for root in roots if root.is_dir() for series in root.iterdir() if series.is_dir())
    names = {str(i).replace("/", "") for i in identifiers}
    series = sorted(root / i for root in roots for i in names if (root / i).is_dir())
    if not series and cls is Bar:
        prefixes = tuple(i + "-" for i in names)
        series = sorted(d for root in roots if root.is_dir() for d in root.iterdir() if d.name.startswith(prefixes))
    return series


def parquet_files(path, data_cls, identifier=None):
    return [str(file) for directory in _series(path, data_cls, [identifier] if identifier else None)
            for file in sorted(directory.glob("*.parquet"))]


def _stamp(ns):
    return unix_nanos_to_iso8601(ns).replace(":", "-").replace(".", "-")


def _files(directory, left, right):
    # Nautilus uses fixed-width UTC filenames for both layouts. Unknown bounds
    # must pass through to the row-level timestamp filter.
    for name in sorted(os.listdir(directory)):
        if not name.endswith(".parquet"):
            continue
        if len(name) == 69 and name[30] == "_" and (name[:30] > right or name[31:61] < left):
            continue
        yield directory / name


def _instrument_series(path, instrument_ids):
    for root in sorted((Path(path) / "data").iterdir()):
        cls = getattr(model, "".join(s.title() for s in root.name.split("_")), None)
        if hasattr(cls, "notional_value"):
            for directory in _series(path, cls, instrument_ids):
                yield cls, directory


def read_instruments(path, instrument_ids=None):
    """Decode both original Python definitions and native 2.x Arrow definitions."""
    for cls, directory in _instrument_series(path, instrument_ids):
        for file in sorted(directory.glob("*.parquet")):
            table = pq.ParquetFile(file).read()
            for i, field in enumerate(table.schema):
                if pa.types.is_timestamp(field.type):
                    table = table.set_column(i, field.name, table.column(i).cast(pa.int64()))
            for row in table.to_pylist():
                if row.get("info"):
                    row["info"] = json.loads(row["info"])
                if cls is model.OptionContract and "currency" in row:
                    currency = row.pop("currency")
                    row.update(strike_currency=currency, quote_currency=currency, settlement_currency=currency)
                if cls is model.BinaryOption:
                    row.setdefault("margin_init", "0")
                    row.setdefault("margin_maint", "0")
                yield cls.from_dict(dict(type=cls.__name__, **row))


def add_instruments(engine, data, venues):
    requested = defaultdict(set)
    for selector in data:
        path = selector.catalog_path
        if not selector.ids:
            requested[path] = None
        elif requested[path] is not None:
            requested[path].update(selector.ids)
    venue_by_name = {v["name"]: v for v in venues}
    for path, ids in requested.items():
        for instrument in read_instruments(path, ids):
            if engine.cache.instrument(instrument.id) is not None:
                continue
            venue = venue_by_name.get(instrument.venue.value, {})
            if (isinstance(instrument, Equity) and venue.get("account_type") == "MARGIN" and
                    (venue.get("margin_model") or {}).get("model_type") == "standard"):
                # SIP omits margin rates. StandardMarginModel uses these rates directly.
                leverage = (venue.get("leverages") or {}).get(str(instrument.id), venue.get("default_leverage", 1))
                rate = Decimal(1) / Decimal(str(leverage))
                instrument = Equity.from_dict(dict(instrument.to_dict(),
                    margin_init=str(instrument.margin_init or rate), margin_maint=str(instrument.margin_maint or rate)))
            engine.add_instrument(instrument)


_ENUMS = {"side": ["NO_ORDER_SIDE", "BUY", "SELL"], "aggressor_side": ["NO_AGGRESSOR", "BUY", "SELL"],
          "action": ["", "ADD", "UPDATE", "DELETE", "CLEAR"]}


def native_batch(batch):
    """Expose the legacy fixed-point buffers to Nautilus 2 without a float round-trip."""
    if pa.types.is_timestamp(batch.column("ts_init").type):
        return batch
    columns = []
    for name, array in zip(batch.schema.names, batch.columns):
        if pa.types.is_fixed_size_binary(array.type):
            if array.type.byte_width == 8:
                array = array.view(pa.decimal64(18, 9)).cast(pa.decimal128(38, 16))
            else:
                array = array.view(pa.decimal128(38, 16))
        elif name in ("ts_init", "ts_event"):
            array = array.view(pa.timestamp("ns", "UTC"))
        elif name in _ENUMS and pa.types.is_integer(array.type):
            array = pa.DictionaryArray.from_arrays(array.cast(pa.int8()), pa.array(_ENUMS[name]))
        columns.append(array)
    return pa.record_batch(columns, names=batch.schema.names, metadata=batch.schema.metadata)


def _time_stats(reader):
    index = reader.schema.names.index("ts_init")
    return [reader.metadata.row_group(i).column(index).statistics for i in range(reader.num_row_groups)]


def _read_file(file, cls, start, end, batch_size):
    with pq.ParquetFile(file) as reader:
        meta = reader.schema_arrow.metadata
        key = b"bar_type" if cls is Bar else b"instrument_id"
        wrangler = getattr(persistence, cls.__name__ + "DataWrangler")(
            meta[key].decode(), int(meta[b"price_precision"]), int(meta[b"size_precision"]))
        groups = [i for i, s in enumerate(_time_stats(reader))
                  if not s or not s.has_min_max or s.min_raw <= end and s.max_raw >= start]
        for batch in reader.iter_batches(row_groups=groups, batch_size=batch_size, use_threads=False):
            times = batch.column("ts_init").view(pa.int64())
            if times[0].as_py() > end:
                break
            if times[-1].as_py() < start:
                continue
            if times[0].as_py() < start or times[-1].as_py() > end:
                batch = batch.filter(pc.and_(pc.greater_equal(times, start), pc.less_equal(times, end)))
                if not batch.num_rows:
                    continue
            batch = native_batch(batch)
            buffer = pa.BufferOutputStream()
            with pa.ipc.new_stream(buffer, batch.schema) as writer:
                writer.write_batch(batch)
            yield from wrangler.process_record_batch_bytes(buffer.getvalue().to_pybytes())


def _stream_reader(start_ns, end_ns):
    left, right = _stamp(start_ns), _stamp(end_ns)

    @cache
    def index(directory):
        files = list(_files(directory, left, right))
        disjoint = all(len(f.name) == 69 and f.name[30] == "_" for f in files) and all(
            a.name[31:61] < b.name[:30] for a, b in pairwise(files))
        return files, disjoint

    def read(directory, cls, start, end, batch_size):
        files, disjoint = index(directory)
        if not disjoint:
            yield from merge(*(_read_file(f, cls, start, end, batch_size) for f in files), key=RECEIVED)
            return
        # Sorted native partitions are disjoint. Keep one open file per series,
        # independent of the number of sessions in the request.
        lo = bisect_left(files, _stamp(start), key=lambda f: f.name[31:61])
        hi = bisect_right(files, _stamp(end), key=lambda f: f.name[:30])
        for i in range(lo, hi):
            yield from _read_file(files[i], cls, start, end, batch_size)

    return read


def read_data(path, cls, identifiers, start_ns, end_ns):
    """Merge selected streams in receipt order, inclusive at both endpoints."""
    read = _stream_reader(start_ns, end_ns)
    streams = (read(root, cls, start_ns, end_ns, 2048) for root in _series(path, cls, identifiers))
    return merge(*streams, key=RECEIVED)


def _selector_windows(configs, unit):
    starts, stops = defaultdict(list), defaultdict(list)
    for i, config in enumerate(configs):
        if config.start_time_nanos <= config.end_time_nanos:
            starts[config.start_time_nanos // unit].append(i)
            stops[config.end_time_nanos // unit + 1].append(i)
    active = set()
    for left, right in pairwise(sorted(starts.keys() | stops.keys())):
        active.difference_update(stops.get(left, ()))
        active.update(starts.get(left, ()))
        if active:
            yield left, right, [configs[i] for i in sorted(active)]


def _input_windows(rows):
    families = {(c.data_type, c.bar_spec) for c in rows}
    if len(families) == len(rows) and (len(rows) == 1 or (Bar, None) not in families):
        yield rows
        return
    # Split overlapping selectors, never deduplicate genuine same-time events.
    for left, right, active in _selector_windows(rows, 1):
        yield [replace(c, start_time_nanos=left, end_time_nanos=right - 1) for c in active]


def daily_inputs(configs, lo, last):
    scoped = [replace(c, start_time_nanos=max(c.start_time_nanos, lo),
                      end_time_nanos=min(c.end_time_nanos, last)) for c in configs]
    for first, stop, group in _selector_windows(scoped, DAY):
        for day in range(first, stop):
            rows = [replace(c, start_time_nanos=max(c.start_time_nanos, day * DAY),
                            end_time_nanos=min(c.end_time_nanos, (day + 1) * DAY - 1)) for c in group]
            yield from _input_windows(rows)


def aligned_chunks(rows, chunk_size, ordered_history=None):
    """Keep the final equal-receipt group intact across native run() calls."""
    from .ordered_history import check_group_size

    rows = iter(rows)
    pending = []
    while batch := list(islice(rows, chunk_size)):
        pending.extend(batch)
        boundary = bisect_left(pending, pending[-1].ts_init, key=RECEIVED)
        if ordered_history is not None:
            check_group_size(len(pending) - boundary)
        if boundary:
            yield pending[:boundary]
            del pending[:boundary]
    if pending:
        yield pending


def replay_data(engine, data, start_ns, end_ns, chunk_size, *, stream_by_day=False,
                opening_books=None, ordered_history=None):
    """Run all selected files on one engine with bounded prefetch across UTC days."""
    from .actor import check_callbacks

    chunks = chunk_size or 100_000
    read = _stream_reader(start_ns, end_ns)
    windows = daily_inputs(data, start_ns, end_ns) if stream_by_day else _input_windows(data)
    for window in windows:
        series = {}
        for selector in window:
            lo, hi = selector.start_time_nanos, selector.end_time_nanos
            for root in _series(selector.catalog_path, selector.data_type, selector.series):
                series[root, lo, hi] = selector.data_type
        batch_size = max(128, min(8192, chunks // max(1, len(series))))
        streams = (read(root, cls, lo, hi, batch_size) for (root, lo, hi), cls in series.items())
        for rows in aligned_chunks(merge(*streams, key=RECEIVED), chunks, ordered_history):
            if ordered_history is not None:
                rows = ordered_history.apply(rows)
            if opening_books is not None:
                rows = opening_books.apply(rows)
            engine.add_data(rows, validate=False)
            engine.run(start=start_ns, end=end_ns, streaming=True)
            check_callbacks()
            engine.clear_data()
            if engine.run_finished is not None:
                raise RuntimeError("Nautilus stopped before the historical input was complete")
    if ordered_history is not None:
        ordered_history.finish()
    if not engine.iteration:
        raise ValueError("No data in the requested interval")
    engine.end()


def replay_catalog(root, target, end, profile):
    """Only reuse windows for operator-pinned immutable catalogs in private storage."""
    cache = profile.get("window_cache")
    digest = profile.get("immutable_catalog_sha256")
    if not cache:
        return visible_catalog(root, target, end)
    if not isinstance(digest, str) or not re.fullmatch("[0-9a-f]{64}", digest):
        raise ValueError("Window cache requires immutable_catalog_sha256")
    directory = Path(cache)
    if not directory.is_absolute():
        raise ValueError("Expected absolute window cache path")
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o077 or directory.is_symlink():
        raise ValueError("Window cache must be private to receiver")
    key = sha256(repr((str(root), digest, end.isoformat(), sha256(Path(__file__).read_bytes()).hexdigest())).encode()).hexdigest()
    view = directory / key
    # A reader only ever observes a completed directory. Workers mount just
    # this one window read-only. Evict old windows only while jobs are idle.
    with (directory / (key + ".lock")).open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not view.exists():
            with tempfile.TemporaryDirectory(dir=directory) as tmp:
                visible_catalog(root, Path(tmp) / "new", end).rename(view)
    return view


def _copy(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, dest)
    except OSError:
        shutil.copyfile(source, dest)


def visible_catalog(root: Path, target: Path, end: datetime):
    target.mkdir()
    return populate_catalog(root, target, end)


def _partitions(data, first, cutoff, streams, benchmark):
    if not streams:
        yield from data.rglob('*.parquet')
        return
    # The receiver narrows only explicit streams without a separate history catalog.
    selectors = select_data(streams, first, cutoff - 1)
    names = defaultdict(set)
    instruments = set()
    for selector in selectors:
        kind = selector.data_type
        if not selector.series:
            names[kind] = None
        elif names[kind] is not None:
            names[kind].update(selector.series)
        if not selector.ids:
            instruments = None
        elif instruments is not None:
            instruments.update(selector.ids)
    if benchmark and names[Bar] is not None:
        names[Bar].add(f'{benchmark["instrument_id"]}-1-DAY-LAST-EXTERNAL')
    left, right = _stamp(first), _stamp(cutoff - 1)
    for cls, ids in names.items():
        for directory in _series(data.parent, cls, ids):
            yield from _files(directory, left, right)
    for _, directory in _instrument_series(data.parent, instruments):
        yield from directory.glob("*.parquet")


def populate_catalog(root, target, end, *, start=None, streams=None, benchmark=None):
    """Populate a fresh directory before releasing the worker's request."""
    # Keep earlier bars for historical requests. Only dated time series and
    # native instrument definitions are visible in portfolio research.
    cutoff = dt_to_unix_nanos(end)
    first = dt_to_unix_nanos(start) if start else 0
    for source in _partitions(root / 'data', first, cutoff, streams, benchmark):
        dest = target / source.relative_to(root)
        reader = pq.ParquetFile(source)
        if 'ts_init' not in reader.schema.names:
            raise ValueError("Unknown catalog time schema")
        groups = _time_stats(reader)
        if groups and all(s and s.has_min_max for s in groups):
            if all(s.min_raw >= cutoff for s in groups):
                continue
            if all(s.max_raw < cutoff for s in groups):
                _copy(source, dest)
                continue
        writer = None
        try:
            # Mixed partitions may contain entire later sessions. Avoid decoding
            # those groups, retaining the row-level filter for all unknown bounds.
            eligible = [i for i, stats in enumerate(groups)
                        if not (stats and stats.has_min_max and stats.min_raw >= cutoff)]
            for batch in reader.iter_batches(row_groups=eligible):
                time = batch.column('ts_init').view(pa.int64())
                filtered = batch.filter(pc.less(time, pa.scalar(cutoff, type=time.type)))
                if filtered.num_rows:
                    if writer is None:
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        writer = pq.ParquetWriter(dest, reader.schema_arrow)
                    writer.write_batch(filtered)
        finally:
            if writer:
                writer.close()
    for source in (root / 'option_trades').glob('*.parquet'):
        day = datetime.strptime(source.stem,'%Y-%m-%d').replace(tzinfo=timezone.utc)
        if day < end and (not start or day >= start):
            _copy(source, target / 'option_trades' / source.name)
    return target

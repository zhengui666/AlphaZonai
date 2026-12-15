"""Catalog adapter and trusted coordinator; never imports candidate code."""
import argparse
import builtins
from contextlib import redirect_stdout
from decimal import Decimal
import json
import os
from pathlib import Path
import posixpath
import re
import signal
import subprocess
import sys
import tempfile
import time
from hashlib import sha256

import numpy as np
import pandas as pd
from factor_plan import FACTOR_RUNTIME_VERSION, MODES, PANEL_FIELDS, compile_isolated, field_catalog
from causal import is_event_signal
from preflight import scoring_inputs, snapshot_facts
from score import BAR_RETURN, QUOTE_RETURN, ambiguous_streams, decision_frames, evaluate, observation_price, roster_mask, scheduled_quote_marks
from benchmark import compare_snapshot
from rank_stats import typical_step_ns
from score_cache import cache_entry, label_file, read_entry, save_entry

HERE = Path(__file__).resolve().parent


def _run_factor(script, features, timeout, decisions=None, eligible=None):
    start = time.monotonic()
    compiled = compile_isolated(script, timeout)
    if compiled.returncode:
        return compiled
    # Only trusted kernels read Parquet. The value/flag columns use their snapshot's physical row ordinal.
    if decisions is not None and eligible is not None:
        np.save(script.parent / "eligible.npy", eligible, allow_pickle=False)
    worker = [sys.executable, "-I", str(HERE / "factor.py"), str(features), str(script.parent), str(os.getpid())]
    if decisions is not None:
        worker.append(str(decisions))
    return subprocess.run(worker, input=compiled.stdout, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                          timeout=max(0, timeout - (time.monotonic() - start)),
                          env={"PATH": os.defpath, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"})


def _wall_seconds(seconds):
    # A single evaluator under a fractional cgroup CPU quota cannot spend
    # one second of CPU time per wall second, even on an otherwise idle host.
    try:
        quota, period = map(int, Path("/sys/fs/cgroup/cpu.max").read_text().split())
    except (OSError, ValueError):  # Includes the unrestricted "max" quota.
        return seconds
    return (seconds * period + quota - 1) // quota if 0 < quota < period else seconds


def evaluator_deadline(features, decisions=None):
    import pyarrow.parquet as pq
    rows = sum(pq.read_metadata(file).num_rows for file in (features, decisions) if file is not None)
    return _wall_seconds(30 + (rows + 49_999) // 50_000)


def sandbox_available():
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script, features = root / "probe.py", root / "features.parquet"
            script.write_text("def factor(df):\n    return df.close\n", encoding="utf8")
            pd.DataFrame({"ts": [0], "instrument": ["probe"], "close": [1.]}).to_parquet(features, index=False)
            result = _run_factor(script, features, timeout=15)
            if result.returncode:
                print("Trusted factor sandbox probe failed: " + result.stderr.decode(errors="replace")[-800:], file=sys.stderr)
                return False
            return np.array_equal(np.load(root / "values.npy"), [1.])
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return False


def catalog_class(name):
    from nautilus_trader.core.nautilus_pyo3 import convert_to_snake_case
    from nautilus_trader.persistence.funcs import filename_to_class
    from nautilus_trader.serialization.arrow.serializer import RUST_SERIALIZERS, list_schemas

    # Resolve only types registered in the operator's Nautilus runtime. A request
    # must never import a module or execute a constructor of its choosing.
    module, _, short_name = name.rpartition(":")
    if not module:
        by_filename = filename_to_class(short_name)
        if by_filename is not None:
            return by_filename
    snake = convert_to_snake_case(short_name)
    for cls in (filename_to_class(snake), filename_to_class("custom_" + snake),
                *list_schemas(), *RUST_SERIALIZERS):
        if cls and short_name == cls.__qualname__ and (not module or module == cls.__module__):
            return cls
    raise LookupError(f"No Nautilus catalog data class registered for {name!r}")


def catalog_files(catalog, files):
    # Explicit native file selectors are scoped to the operator's catalog just
    # like a discovered file. On local filesystems resolve symlinks as well.
    if not isinstance(files, list):
        raise TypeError("files must be a list of catalog paths")
    paths = []
    for file in files:
        path = catalog.fs._strip_protocol(file) if "://" in file else file
        if catalog.fs_protocol == "file":
            root = Path(catalog.path).resolve()
            selected = (root / path).resolve()
            contained = selected.is_relative_to(root)
        else:
            root = posixpath.normpath(catalog.path)
            selected = posixpath.normpath(path)
            if not selected.startswith(root.rstrip("/") + "/") and "://" not in file:
                selected = posixpath.normpath(posixpath.join(root, selected))
            contained = posixpath.commonpath([root, selected]) == root
        if not contained:
            raise ValueError("Requested file is outside the configured Nautilus catalog")
        paths.append(str(selected))
    return paths


def catalog_batches(catalog, data_cls, **query):
    from nautilus_trader.model.data import (
        Bar, MarkPriceUpdate, OrderBookDelta, OrderBookDepth10, QuoteTick, TradeTick,
    )

    # In the pinned catalog these exact classes use the same Rust session and
    # capsule decoder. Explicit files select PyArrow, even for an empty list.
    # Other classes can require custom decoding or cross-batch aggregation.
    if query.get("files") is not None or data_cls not in (
        Bar, QuoteTick, TradeTick, OrderBookDelta, OrderBookDepth10, MarkPriceUpdate,
    ):
        yield iter(catalog.query(data_cls=data_cls, **query))
        return

    if data_cls is QuoteTick:
        # Directory registration merges every period's metadata, even outside
        # the query. Preserve each partition's units and native time ordering.
        query["files"] = catalog._query_files(data_cls, query.get("identifiers"), query.get("start"), query.get("end"))
        query["optimize_file_loading"] = False
    yield from backend_batches(catalog.backend_session(data_cls=data_cls, **query))


def backend_batches(session):
    from nautilus_trader.core.nautilus_pyo3 import drop_cvec_pycapsule
    from nautilus_trader.model.data import capsule_to_list

    for capsule in session.to_query_result():
        try:
            records = capsule_to_list(capsule)
        finally:
            # Nautilus transfers ownership of this vector to the consumer.
            drop_cvec_pycapsule(capsule)
        yield records
        del records


def native_field(name):
    # Reserve the index names and the aliases used for native decision fields.
    if name is None:
        return None
    base = re.sub(r"^(?:native\.)+", "", name)
    if base in ("ts", "instrument") or (name != base and base in PANEL_FIELDS):
        return "native." + name
    return name


def _fixed_scale():
    from nautilus_trader.model.objects import FIXED_PRECISION

    # Integer division operands avoid rounding the large fixed-point numerator first.
    return 10 ** FIXED_PRECISION


def _quote_values(tick, scale):
    bid, ask = tick.bid_price.raw, tick.ask_price.raw
    # Equal tick widths must still tie across price levels.
    return (bid / scale, ask / scale, tick.bid_size.raw / scale, tick.ask_size.raw / scale,
            tick.ts_event, tick.ts_init, (ask - bid) / scale)


_QUOTE_COLUMNS = ["instrument_id", "bid_price", "ask_price", "bid_size", "ask_size", "ts_event", "ts_init", "spread"]


def _feature_batch(observations, instrument_field, data_cls=None):
    from nautilus_trader.model.data import Bar, QuoteTick, CustomData
    from nautilus_trader.model.identifiers import Identifier, InstrumentId
    from nautilus_trader.model.objects import Price, Quantity
    from nautilus_trader.serialization.arrow.serializer import ArrowSerializer

    scale = _fixed_scale()
    if instrument_field is None and data_cls is Bar:
        names = {}
        def bar_rows():
            for bar in observations:
                key = bar.bar_type
                if key not in names:
                    names[key] = (str(key), str(key.instrument_id))
                stream, instrument = names[key]
                yield ("Bar", stream, bar.open.raw / scale, bar.high.raw / scale, bar.low.raw / scale,
                       bar.close.raw / scale, bar.volume.raw / scale, bar.ts_event, bar.ts_init, bar.ts_init, instrument)
        return pd.DataFrame.from_records(bar_rows(), columns=[
            "type", "bar_type", "open", "high", "low", "close", "volume", "ts_event", "ts_init", "ts", "instrument"])
    if instrument_field is None and data_cls is QuoteTick:
        quotes = pd.DataFrame.from_records(
            (("QuoteTick", str(q.instrument_id), *_quote_values(q, scale)) for q in observations),
            columns=["type", *_QUOTE_COLUMNS])
        return quotes.assign(ts=quotes.ts_init, instrument=quotes.instrument_id)

    rows, timestamps, instruments = [], [], []
    for observation in observations:
        record = observation.data if isinstance(observation, CustomData) else observation
        cls = type(record)
        if hasattr(cls, "to_dict"):
            row = cls.to_dict(record)
        else:
            row = ArrowSerializer.serialize_batch([record], cls).to_pylist()[0]
        # Nautilus serializes prices and quantities as strings. Convert their native
        # typed attributes for arithmetic while keeping identifiers and text intact.
        for key, value in row.items():
            attr = getattr(record, key, None)
            if isinstance(attr, (Price, Quantity)):
                row[key] = attr.raw / scale
            elif isinstance(attr, Decimal):
                row[key] = float(attr)
            elif isinstance(value, Decimal):
                row[key] = float(value)
            elif isinstance(value, Identifier):
                row[key] = str(value)
        if isinstance(record, QuoteTick):
            row["spread"] = (record.ask_price.raw - record.bid_price.raw) / scale
        instrument = getattr(record, "instrument_id", None)
        if instrument is None:
            instrument = getattr(getattr(record, "bar_type", None), "instrument_id", None)
        if instrument is None and isinstance(getattr(record, "id", None), InstrumentId):
            instrument = record.id
        if instrument is None and isinstance(getattr(record, "instrument", None), InstrumentId):
            instrument = record.instrument
        rows.append(row)
        timestamps.append(record.ts_init)
        instruments.append(str(instrument) if instrument is not None else None)

    frame = pd.DataFrame.from_records(rows).rename(columns=native_field)
    if instrument_field is not None:
        def series_key(value):
            if not pd.api.types.is_scalar(value) or pd.isna(value):
                return None
            if isinstance(value, (float, np.floating)) and not np.isfinite(value):
                return None
            return str(value) or None

        source = native_field(instrument_field)
        instruments = frame[source].map(series_key) if source in frame else None
    frame["ts"] = timestamps
    frame["instrument"] = instruments
    return frame


def feature_frame(observations, instrument_field):
    return _feature_batch(observations, instrument_field).sort_values(
        ["ts", "instrument"], kind="stable", ignore_index=True)


def _concat_frames(parts):
    if len(parts) == 1:
        return parts[0]
    # A uint64 native field can fit in int64 in some batches. Pandas would
    # otherwise promote the concatenation to float64, losing integer precision.
    unsigned = {name for part in parts for name in part.select_dtypes(include="uint64")}
    for name in unsigned:
        for part in parts:
            if part[name].dtype == np.int64:
                part[name] = part[name].astype(np.uint64)
    return pd.concat(parts, ignore_index=True)


def research_features(batches, instrument_field, first_ns, last_ns, data_cls=None):
    parts = []
    for batch in batches:
        # Explicit files can include observations outside the receipt window.
        records = (record for record in batch if first_ns <= record.ts_init <= last_ns)
        part = _feature_batch(records, instrument_field, data_cls)
        del batch
        if not part.empty:
            parts.append(part)
    if not parts:
        return _feature_batch((), instrument_field)
    frame = _concat_frames(parts)
    del parts
    # Equal (receipt time, instrument) keys may straddle a native batch.
    return frame.sort_values(["ts", "instrument"], kind="stable", ignore_index=True)


def write_features(frame, path):
    import msgspec
    import pyarrow as pa
    import pyarrow.parquet as pq
    from nautilus_trader.common.config import msgspec_encoding_hook

    # An opaque native metadata field can contain e.g. {} or heterogeneous
    # nested values which have no Parquet type. Preserve only such columns as
    # MessagePack and restore them when the evaluator opens the snapshot.
    arrow_errors = (pa.ArrowInvalid, pa.ArrowTypeError, pa.ArrowNotImplementedError)
    try:
        frame.to_parquet(path, index=False)
        return
    except arrow_errors:
        encoded = []
        for name, column in frame.items():
            if not pd.api.types.is_object_dtype(column.dtype):
                continue
            try:
                schema = pa.Schema.from_pandas(frame[[name]], preserve_index=False)
                with pq.ParquetWriter(pa.BufferOutputStream(), schema):
                    pass
            except arrow_errors:
                frame[name] = frame[name].map(lambda value: msgspec.msgpack.encode(value, enc_hook=msgspec_encoding_hook))
                encoded.append(name)
        if not encoded:
            raise
    table = pa.Table.from_pandas(frame, preserve_index=False)
    metadata = {**table.schema.metadata, b"alphazonai.msgpack":json.dumps(encoded).encode()}
    pq.write_table(table.replace_schema_metadata(metadata), path)


def return_labels(frame, horizon, target_field, bar_streams, max_label_age_seconds=None, *, warmup_rows=0,
                  label_clock_ns=None):
    # Separate bar streams may publish different prices for the same instrument.
    keys = ["instrument", "bar_type"] if bar_streams and "bar_type" in frame else ["instrument"]
    labels = frame[["ts", *keys]].copy()
    target = np.full(len(frame), np.nan)
    target_ts = np.full(len(frame), pd.NaT.value, dtype=np.int64)
    labels.attrs["horizonNs"] = horizon * 60_000_000_000
    labels.attrs["targetField"] = target_field
    scheduled = None
    if label_clock_ns is not None:
        if not bar_streams or max_label_age_seconds != 0:
            raise ValueError("A label clock requires exact Bar endpoints")
        if (not isinstance(label_clock_ns, list) or len(label_clock_ns) < 2 or
                any(not isinstance(s, str) or not re.fullmatch(r"0|[1-9][0-9]{0,18}", s)
                    or int(s) > np.iinfo(np.int64).max for s in label_clock_ns)):
            raise ValueError("labelClockNs requires at least two Unix nanosecond strings")
        clock = np.asarray(label_clock_ns, dtype=np.int64)
        if np.any(clock[1:] <= clock[:-1]):
            raise ValueError("labelClockNs must be strictly increasing")
        # Map the common schedule before looking at any individual instrument's gaps.
        pairs = pd.Series(clock[1:], index=clock[:-1])
        pairs = pairs[np.diff(clock) <= labels.attrs["horizonNs"]]
        scheduled = pairs.reindex(frame.ts, fill_value=-1).to_numpy()
        labels.attrs["labelClock"] = "next_release"
    if target_field is None or frame.empty:
        return labels.assign(target=target, targetTs=target_ts)
    if target_field == BAR_RETURN and not bar_streams:
        raise ValueError("bar.open_to_close requires Nautilus Bar data")
    prices = pd.to_numeric(frame[observation_price(target_field)], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
    opens = (pd.to_numeric(frame["open"], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
             if target_field == BAR_RETURN else None)
    split_return = opens is not None and max_label_age_seconds == 0
    if split_return:
        gap_target = np.full(len(frame), np.nan)
        full_target = np.full(len(frame), np.nan)
    timestamps = frame.ts.to_numpy(dtype=np.int64)
    horizon_ns = horizon * 60_000_000_000
    for indices in frame.groupby(keys, sort=False).indices.values():
        times = timestamps[indices]
        if scheduled is None:
            if horizon_ns > int(times[-1]) - int(times[0]):
                continue
            current = indices[times <= int(times[-1]) - horizon_ns]
        else:
            current = indices[scheduled[indices] >= 0]
        if warmup_rows:
            current = current[current >= warmup_rows]
        if not len(current):
            continue
        origins = timestamps[current]
        endpoints = origins + horizon_ns if scheduled is None else scheduled[current]
        # Last observed price by the horizon, with actual subsequent data and
        # follow-through to that horizon. Never synthesize a minute grid.
        positions = times.searchsorted(endpoints, side="right") - 1
        future = indices[positions]
        subsequent = times[positions] > origins
        if scheduled is not None:
            subsequent &= times[positions] == endpoints
        target_ts[current[subsequent]] = times[positions[subsequent]]
        base = opens[future] if opens is not None else prices[current]
        later = prices[future]
        with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
            returns = later / base - 1
        eligible = subsequent & np.isfinite(base) & (base != 0) & np.isfinite(returns)
        if max_label_age_seconds is not None:
            eligible &= endpoints - times[positions] <= max_label_age_seconds * 1_000_000_000
        target[current[eligible]] = returns[eligible]
        if split_return:
            # Keep both extra legs in private labels, never in the feature stream.
            with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
                gap = base / prices[current] - 1
                full = later / prices[current] - 1
            matched = eligible & np.isfinite(gap) & np.isfinite(full)
            gap_target[current[matched]] = gap[matched]
            full_target[current[matched]] = full[matched]
    labels["target"] = target
    labels["targetTs"] = target_ts
    if split_return:
        labels["gapTarget"] = gap_target
        labels["closeToCloseTarget"] = full_target
    return labels


def label_stats(labels, mode, field, horizon, max_age):
    panel = mode == "cross_sectional" and labels.attrs.get("labelClock") != "next_release"
    valid = int(labels.target.count())
    known = labels.targetTs != pd.NaT.value
    clock = labels.attrs.get("labelClock", "decisions" if panel else "observations")
    gaps = (pd.Series(0., index=labels.index[known]) if clock == "next_release" else
            (labels.ts[known].astype("int64") + horizon * 60_000_000_000 - labels.targetTs[known]) / 1e9)
    return {"targetField": "quote_mid" if panel and field != QUOTE_RETURN else field, "clock": clock,
            "horizonMinutes": horizon, "maxAgeSeconds": max_age, "validRows": valid,
            "coverage": valid / len(labels) if len(labels) else None,
            "maxGapSeconds": float(gaps.max()) if len(gaps) else None,
            "p50GapSeconds": float(gaps.median()) if len(gaps) else None,
            "p95GapSeconds": float(gaps.quantile(.95)) if len(gaps) else None,
            **labels.attrs.get("ageStats", {})}


def snapshot_digest(snapshots):
    """Hash logical values in receipt order independently of Parquet pages or batch boundaries."""
    import pyarrow as pa
    digest = sha256()
    for name, frame in snapshots:
        digest.update(json.dumps([name, len(frame), sorted(frame.columns)]).encode())
        for column in sorted(frame.columns):
            values = frame[column]
            for start in range(0, len(values), 65_536):
                array = pa.array(values.iloc[start:start + 65_536], from_pandas=True)
                if isinstance(array, pa.ChunkedArray):
                    array = array.combine_chunks()
                if pa.types.is_dictionary(array.type):
                    array = array.dictionary_decode()
                record = pa.record_batch([array], names=[column])
                digest.update(record.schema.serialize())
                digest.update(record.serialize())
    return digest.hexdigest()


def decision_quotes(catalog, frame, data_cls, start_ns, end_ns, *, where=None):
    from nautilus_trader.model.data import QuoteTick

    columns = ["instrument", "bid_price", "ask_price", "bid_size", "ask_size", "ts_event", "ts", "spread"]
    if issubclass(data_cls, QuoteTick) and not frame.empty:
        frame = frame.iloc[frame.ts.searchsorted(start_ns):]
        return frame[_QUOTE_COLUMNS].set_axis(columns, axis=1)
    instruments = frame.instrument.dropna().unique().tolist()
    parts = []
    if instruments:
        scale = _fixed_scale()
        for ticks in catalog_batches(catalog, QuoteTick, identifiers=instruments, start=start_ns, end=end_ns, where=where):
            part = pd.DataFrame.from_records(
                ((str(tick.instrument_id), *_quote_values(tick, scale))
                 for tick in ticks if start_ns <= tick.ts_init <= end_ns), columns=columns,
            )
            del ticks
            if not part.empty:
                parts.append(part)
    return _concat_frames(parts) if parts else pd.DataFrame(columns=columns)


def catalog_interval(start, end, query, warmup_seconds=None):
    from nautilus_trader.core.datetime import time_object_to_dt

    def timestamp(value):
        # JSON clients carry full-precision Unix nanoseconds as decimal text.
        if isinstance(value, str) and re.fullmatch(r"[+-]?\d{16,}", value):
            value = int(value)
        return time_object_to_dt(value)

    requested_start, end_exclusive = timestamp(start), timestamp(end)
    lo, hi = requested_start, end_exclusive - pd.Timedelta(1, unit="ns")
    if lo > hi:
        raise ValueError("Research end must be later than start")
    if warmup_seconds:
        lo = timestamp(max(0, lo.value - warmup_seconds * 1_000_000_000))
    if query.get("start") is not None:
        lo = max(lo, timestamp(query["start"]))
    if query.get("end") is not None:
        hi = min(hi, timestamp(query["end"]))
    return requested_start, end_exclusive, lo, hi


def window_description(start, end, lo, hi):
    return {"startNs": str(start.value), "endExclusiveNs": str(end.value),
            "queryWindow": {"startNs": str(lo.value), "endExclusiveNs": str(hi.value + 1)}}


def scheduled_decisions(frame, clock, times, roster, end):
    """Match exact source releases before applying membership on the decision clock."""
    rows = np.flatnonzero(frame.ts.isin(clock))
    panel = frame.iloc[rows][["ts", "instrument"]].reset_index(drop=True)
    if panel.duplicated().any():
        raise ValueError("A scheduled Bar panel requires one row per instrument and release")
    panel["source_row"] = rows
    if times is not None:
        panel["ts"] = times[clock.searchsorted(panel.ts)]
    keep = (panel.ts < end).to_numpy(copy=True)
    if roster is not None:
        for asset, indices in panel.groupby("instrument", sort=False, dropna=False).indices.items():
            keep[indices] &= roster_mask(panel.ts.to_numpy()[indices], roster.get(asset, []))
    return panel.loc[keep].reset_index(drop=True)


def attach_roster_values(panel, roster):
    """Membership has already been applied on the decision clock, never on source timestamps."""
    values = np.full(len(panel), np.nan)
    for asset, ix in panel.groupby("instrument", sort=False).indices.items():
        intervals = roster[asset]
        starts = np.asarray([r[0] for r in intervals], dtype=np.int64)
        levels = np.asarray([r[2] if len(r) == 3 else np.nan for r in intervals], dtype=float)
        values[ix] = levels[starts.searchsorted(panel.ts.to_numpy()[ix], side="right") - 1]
    panel["roster_value"] = values


def _audit_minutes(windows, age, delay):
    """Read only UTC receipt minutes that could supply a scheduled mark. Exact checks stay in score."""
    minute = 60_000_000_000
    if age >= 86400:
        return None
    minutes = set()
    for buy, sell in windows.values():
        for stamp in (buy, sell, buy + (delay or 0) * 1_000_000_000):
            start = (stamp - age * 1_000_000_000) // minute
            minutes.update(t % 1440 for t in range(start, stamp // minute + 1))
    return f"(CAST(ts_init AS BIGINT) / {minute}) % 1440 IN ({','.join(map(str, sorted(minutes)))})"


def audit_bar_quotes(catalog, panel, labels, audit, times, releases, start, end):
    """Private outcome marks only. Never drop a scheduled decision for lack of a later book."""
    age = audit["maxAgeSeconds"]
    spans = audit["windowsNs"]
    delay = audit.get("entryDelaySeconds")
    if times is None or len(spans) != len(times) - 1 or type(age) is not int or age <= 0:
        raise ValueError("Quote audit requires a decision schedule, one window per release pair and a positive quote age")
    if "entryDelaySeconds" in audit and (type(delay) is not int or delay <= 0):
        raise ValueError("Quote audit entryDelaySeconds must be a positive integer")
    windows = {}
    for i, pair in enumerate(spans):
        if pair is None:
            continue
        buy, sell = map(int, pair)
        if not times[i] <= buy < sell < int(releases[i + 1]):
            raise ValueError("Quote audit times must follow the decision and precede the next release")
        if delay and buy + delay * 1_000_000_000 >= sell:
            raise ValueError("Delayed quote entry must precede the exit")
        if start <= times[i] < end and buy < end:
            windows[int(times[i])] = buy, sell
    quotes = pd.DataFrame(columns=["instrument"])
    if windows:
        first = max(0, min(t[0] for t in windows.values()) - age * 1_000_000_000)
        last = min(end - 1, max(t[1] for t in windows.values()))
        from nautilus_trader.model.data import Bar
        quotes = decision_quotes(catalog, panel, Bar, first, last, where=_audit_minutes(windows, age, delay))
    marks = scheduled_quote_marks(panel, quotes, windows, age, end, delay)
    labels[marks.columns] = marks
    return len(quotes)


def prepare(catalog_path, start, end, horizon, data, out, target_field=None, instrument_field=None,
            decision_interval_seconds=None, max_quote_age_seconds=None, evaluation_mode=None, benchmark_window=None,
            max_label_age_seconds=None, field_units=None, warmup_seconds=None, label_clock_ns=None, decision_roster=None):
    import nautilus_trader
    from nautilus_trader.model.data import Bar, MarkPriceUpdate, OrderBookDelta, OrderBookDepth10, QuoteTick, TradeTick
    from nautilus_trader.persistence.catalog import ParquetDataCatalog
    from nautilus_trader.persistence.funcs import parse_filters_expr

    if data is not None and not isinstance(data, dict):
        raise ValueError("Use a native data query including identifiers for bar streams")
    if evaluation_mode is not None and evaluation_mode not in MODES:
        raise ValueError("Unknown evaluation mode")
    if max_label_age_seconds is not None and (type(max_label_age_seconds) is not int or max_label_age_seconds < 0):
        raise ValueError("maxLabelAgeSeconds must be a non-negative integer")
    scheduled_panel = evaluation_mode == "cross_sectional" and label_clock_ns is not None
    crossed = target_field == QUOTE_RETURN
    if crossed and (evaluation_mode != "cross_sectional" or scheduled_panel or max_label_age_seconds is not None):
        raise ValueError("quote.ask_to_bid requires a cross-sectional quote clock")
    roster = times = None
    if decision_roster is not None:
        if evaluation_mode != "cross_sectional":
            raise ValueError("A decision roster requires a cross-sectional panel")
        roster = decision_roster["instruments"]
        if "decisionClockNs" in decision_roster:
            times = np.asarray(decision_roster["decisionClockNs"], dtype=np.int64)
            source = np.asarray(label_clock_ns or [], dtype=np.int64)
            if (not scheduled_panel or times.shape != source.shape or np.any(times < source)
                    or np.any(times[:-1] >= source[1:])):
                raise ValueError("Each decisionClockNs entry must fall between its source and the next release")
    if label_clock_ns is not None and (evaluation_mode is None or max_quote_age_seconds is not None or
                                       decision_interval_seconds is not None or
                                       (scheduled_panel and target_field not in ("close", BAR_RETURN))):
        raise ValueError("Label clock requires time-series scoring or an explicit close or bar.open_to_close panel without a quote clock")
    if warmup_seconds is not None:
        if type(warmup_seconds) is not int or warmup_seconds <= 0:
            raise ValueError("warmupSeconds must be a positive integer")
        if evaluation_mode is None or (evaluation_mode == "time_series" and
                                       (max_quote_age_seconds is not None or decision_interval_seconds is not None)):
            raise ValueError("Warm-up requires an explicit evaluation mode without a joint diagnostic")
    catalog = ParquetDataCatalog.from_uri(str(catalog_path))
    query = dict(data or {})
    data_cls = catalog_class(query.pop("data_cls", "Bar"))
    if benchmark_window:
        start, end = int(benchmark_window["startNs"]), int(benchmark_window["endExclusiveNs"])
    requested_start, end_exclusive, lo, hi = catalog_interval(start, end, query, warmup_seconds)
    query.update(start=lo, end=hi)
    if query.get("filter_expr") is not None:
        query["filter_expr"] = parse_filters_expr(query["filter_expr"])
    if query.get("files") is not None:
        query["files"] = catalog_files(catalog, query["files"])
    if query.get("where"):
        # Preserve precedence of predicates containing OR with native time bounds.
        query["where"] = f"({query['where']})"
    batches = catalog_batches(catalog, data_cls, **query) if lo <= hi else ()
    first_ns, last_ns = lo.value, hi.value
    frame = research_features(batches, instrument_field, first_ns, last_ns, data_cls)
    derived_mid = issubclass(data_cls, QuoteTick) and not frame.empty and "mid" not in frame
    if derived_mid:
        frame["mid"] = (frame.bid_price + frame.ask_price) / 2
    target_field = None if crossed else native_field(target_field)
    if target_field is None:
        target_field = next((field for field in ("close", "price", "mid", "close_price") if field in frame), None)
        if target_field is None and data_cls.__name__ in ("MarkPriceUpdate", "IndexPriceUpdate"):
            target_field = "value"
    if (target_field not in frame and target_field != BAR_RETURN) or frame.empty:
        target_field = None
    elif target_field not in ("instrument", BAR_RETURN) and pd.api.types.is_string_dtype(frame[target_field].dtype):
        values = pd.to_numeric(frame[target_field], errors="coerce")
        if values.notna().equals(frame[target_field].notna()):
            frame[target_field] = values
    warmup = {}
    prefix = 0
    if warmup_seconds:
        prefix = int(frame.ts.searchsorted(requested_start.value))
        warmup = {"warmupSeconds": warmup_seconds, "warmupRows": prefix, "inputStartNs": str(lo.value)}
    label_prefix = prefix
    if times is not None and prefix:
        # A Friday release in the input history may be Monday's first eligible decision.
        first = times.searchsorted(requested_start.value)
        if first < len(times):
            label_prefix = min(prefix, int(frame.ts.searchsorted(source[first])))
    labels = return_labels(frame, horizon, target_field, issubclass(data_cls, Bar), max_label_age_seconds,
                           warmup_rows=label_prefix, label_clock_ns=label_clock_ns)
    if prefix:
        # Keep complete native rows for the causal worker. Only private labels mark the boundary.
        labels["warmup"] = labels.ts < requested_start.value
    scored = labels.iloc[prefix:] if prefix else labels
    step = typical_step_ns(scored) if len(scored) else None
    labels.attrs["typicalStepNs"] = step
    snapshots = [("features",frame), ("labels",labels)]
    mode_labels = [] if evaluation_mode == "cross_sectional" else [("time_series", scored)]
    decision_coverage = {}
    if decision_interval_seconds is None:
        decision_interval_seconds = 60
    age = decision_interval_seconds if max_quote_age_seconds is None else max_quote_age_seconds
    conflict = ambiguous_streams(frame) if evaluation_mode != "time_series" else None
    if conflict and evaluation_mode == "cross_sectional":
        raise ValueError(conflict)
    if scheduled_panel:
        decisions = scheduled_decisions(frame, np.asarray(label_clock_ns, dtype=np.int64), times, roster, last_ns + 1)
        decision_labels = labels.iloc[decisions.source_row.to_numpy()].reset_index(drop=True)
        decision_labels["ts"] = decisions.ts
        if prefix:
            decision_labels["warmup"] = decisions.ts < requested_start.value
        scored = decision_labels.iloc[decisions.ts.searchsorted(requested_start.value):]
        decision_coverage = {"decisionInputRows": len(decisions), "decisionRows": len(scored),
                             "decisionLabelRows": int(scored.target.count())}
        if decision_roster and "quoteAudit" in decision_roster:
            decision_coverage["quoteRows"] = audit_bar_quotes(
                catalog, decisions, decision_labels, decision_roster["quoteAudit"], times, label_clock_ns,
                requested_start.value, last_ns + 1)
        mode_labels.append(("cross_sectional", scored))
        snapshots.extend([("decisions", decisions), ("decision_labels", decision_labels)])
    elif evaluation_mode != "time_series" and not conflict:
        # Keep source_row relative to the full history. Only quote decisions start at the scoring boundary.
        decision_start = max(first_ns, requested_start.value)
        quotes = decision_quotes(catalog, frame, data_cls, max(0, decision_start - age * 1_000_000_000), last_ns)
        decisions, decision_labels = decision_frames(
            frame, quotes, decision_start, last_ns + 1, horizon, decision_interval_seconds, age, roster,
        )
        if crossed:
            # Both outcomes use the same fresh books. Change only the private scoring label.
            target_field = QUOTE_RETURN
            decision_labels["midpointTarget"] = decision_labels.target
            decision_labels["target"] = decision_labels.askToBidTarget
            decision_labels.attrs["targetField"] = target_field
        if warmup_seconds or roster is not None:
            scored = decision_labels
        decision_coverage = {"quoteRows":len(quotes), "decisionRows":len(decisions),
                             "decisionLabelRows":int(decision_labels.target.count())}
        decision_labels.attrs["quoteRows"] = len(quotes)
        # In a joint snapshot, change only the price basis on exactly coincident receipts.
        # Never resample native inputs or make quotes mandatory for a time-series run.
        if evaluation_mode is None and target_field in ("close", "price") and len(decisions):
            take = decisions.source_row.to_numpy()
            start = decisions.ts.to_numpy()
            end = start + labels.attrs["horizonNs"]
            match = ((labels.ts.to_numpy()[take] == start) & (decisions.quote_ts.to_numpy() == start)
                     & (labels.targetTs.to_numpy()[take] == end) & (decision_labels.targetTs.to_numpy() == end)
                     & decision_labels.target.notna().to_numpy() & labels.target.notna().to_numpy()[take])
            if match.any():
                aligned = np.full(len(labels), np.nan)
                aligned[take[match]] = decision_labels.target.to_numpy()[match]
                labels["midpointTarget"] = aligned
        mode_labels.append(("cross_sectional", decision_labels))
        snapshots.extend([("decisions",decisions), ("decision_labels",decision_labels)])
        del quotes
    ts = pd.to_datetime(scored.ts, unit="ns", utc=True)
    valued = roster is not None and any(len(r) == 3 for rows in roster.values() for r in rows)
    if valued:
        attach_roster_values(decisions, roster)
    out.mkdir(parents=True,exist_ok=True)
    for name,df in snapshots:
        tmp = out / (name + ".tmp")
        if name == "features":
            write_features(df, tmp)
        else:
            df.to_parquet(tmp,index=False)
        tmp.replace(out / (name + ".parquet"))
    clock_units = {}
    if data_cls in (Bar, QuoteTick, TradeTick, OrderBookDelta, OrderBookDepth10, MarkPriceUpdate):
        clock_units = {field: "Unix timestamp in nanoseconds (UTC). " + meaning
                       for field, meaning in {
                           "ts_init": "Stored Nautilus availability timestamp and replay clock; its upstream receipt provenance is dataset-specific.",
                           "ts_event": "Stored Nautilus event timestamp; its upstream clock provenance is dataset-specific.",
                       }.items()
                       if field in frame and pd.api.types.is_integer_dtype(frame[field].dtype)}
    clock_units.update(field_units or {})
    if derived_mid and clock_units.get("bid_price") and clock_units["bid_price"] == clock_units.get("ask_price"):
        clock_units.setdefault("mid", clock_units["bid_price"])
        clock_units.setdefault("spread", clock_units["bid_price"])
        if not scheduled_panel and evaluation_mode != "time_series":
            clock_units.setdefault("quote_spread", clock_units["bid_price"])
    facts = snapshot_facts(frame, mode_labels)
    if conflict:
        facts["modes"]["cross_sectional"] = {"status": "insufficient", "detail": conflict}
    fields = {mode: field_catalog(frame.columns, mode, quote_panel=not scheduled_panel, roster_value=valued)
              for mode, _ in mode_labels}
    stats = {mode: label_stats(table, mode, target_field, horizon,
                               age if mode == "cross_sectional" and not scheduled_panel else max_label_age_seconds)
             for mode, table in mode_labels}
    if warmup_seconds:
        stats[evaluation_mode]["rows"] = len(scored)
    provenance = {"runtime": FACTOR_RUNTIME_VERSION, "nautilus": nautilus_trader.__version__,
                  "dataClass": data_cls.__module__ + ":" + data_cls.__name__,
                  "timezone": "UTC", "order": "ts_init,instrument,source-order",
                  "queryDigest": sha256(json.dumps(data or {}, default=str, sort_keys=True).encode()).hexdigest()}
    # A narrower catalog selection still reserves the whole research interval for discovery.
    instruments = scored.instrument.dropna().unique()
    sizes = frame.groupby("instrument", sort=False, dropna=False).size()
    return {"rows":len(frame), "medianPositiveNativeGapSeconds":step / 1e9 if step else None,
            "maxInstrumentRows":int(sizes.max()) if len(sizes) else 0,
            "instruments":len(instruments), "instrumentExamples":instruments[:12].tolist(), "preflightFacts":facts,
            "from":str(ts.min()) if len(ts) else None, "through":str(ts.max()) if len(ts) else None,
            "observedTimestamps":ts.nunique(), "columns":frame.columns.drop(["ts","instrument"]).tolist(),
            "targetField":target_field, "instrumentField":instrument_field, "fieldUnits":clock_units,
            "labelRows":int(labels.target.count()), **decision_coverage, **warmup,
            **window_description(requested_start, end_exclusive, max(lo, requested_start), hi),
            "snapshotId":snapshot_digest(snapshots), "provenance":provenance, "fieldCatalog":fields, "labelStats":stats}

def factor_failure(process, source):
    # Only decode recognized check/exception identifiers from the sandbox.
    # Never send its stderr, raw feature values or a host traceback to Pi.
    lines = process.stderr.splitlines()
    if any(line.startswith(b"bwrap:") for line in lines):
        raise RuntimeError("SANDBOX_UNAVAILABLE")
    last = lines[-1].decode(errors="replace") if lines else ""
    if process.returncode < 0 or process.returncode == 137 or last == "EVALUATOR_RESOURCE":
        return {"failure": "EVALUATOR_RESOURCE", "detail": "The evaluator exhausted its process or storage resources."}
    if last.startswith('{"failure":'):
        return json.loads(last)
    entry = last.partition(": ")[0]
    if not is_event_signal(entry):
        entry = "factor"
    last = last.removeprefix(f"{entry}: ")
    checks = {
        "OUTPUT_ALIGNMENT_TYPE": ("OUTPUT_ALIGNMENT", "Return a pandas Series or a DataFrame with factor and abstain columns."
                                  if entry == "factor" else "Return a pandas Series."),
        "ABSTAIN_TYPE": ("OUTPUT_ALIGNMENT", "Every abstain flag must be a boolean with no missing flags."),
        "ABSTAIN_VALUE": ("OUTPUT_ALIGNMENT", "Set the factor to NaN on rows marked abstain."),
        "FACTOR_NONNUMERIC": ("FACTOR_RUNTIME", "The returned factor contains values that cannot be converted to floats."),
        "NON_FINITE": ("NON_FINITE", "The returned factor contains positive or negative infinity."),
        "EVENT_FIELD_CONFLICT": ("FACTOR_INPUT", "Rename this event signal to avoid an existing native field."),
        "CROSS_SECTION_ONLY": ("UNSUPPORTED_FACTOR", "Use cs_rank, cs_sum, cs_mean or cs_count only in factor(df) at cross-sectional decisions."),
    }
    if last in checks:
        code, detail = checks[last]
        return {"failure":code, "detail":f"{entry}(df): {detail}"}
    match = re.fullmatch(r"FACTOR_RUNTIME ([A-Za-z_][A-Za-z_0-9]{0,79}) (\d{1,8})", last)
    if match:
        cls = getattr(builtins, match[1], None)
        name = cls.__name__ if isinstance(cls, type) and issubclass(cls, BaseException) else "Exception"
        line = int(match[2])
        code_lines = source.splitlines()
        detail = f"{name} while loading or calling {entry}(df)."
        if 0 < line <= len(code_lines):
            detail = f"{name} at {entry} line {line}: {code_lines[line-1].strip()[:200]}"
        return {"failure":"FACTOR_RUNTIME", "detail":detail}
    raise RuntimeError("QUANT_WORKER_FAILED")


def _score_frame(data, source, max_nan, evaluation_mode, inputs=None, horizon=None):
    decisions = data / "decisions.parquet" if evaluation_mode == "cross_sectional" else None
    labels, decision_coverage, infeasible = scoring_inputs(data, max_nan, evaluation_mode, inputs)
    if infeasible:
        return infeasible, None
    with tempfile.TemporaryDirectory(dir=data / "score-cache") as td:
        script=Path(td) / "source.py"
        script.write_text(source,encoding="utf8")
        features = data / "features.parquet"
        try:
            deadline = evaluator_deadline(features, decisions)
        except (OSError, ValueError) as exc:
            raise RuntimeError("QUANT_WORKER_FAILED") from exc
        try:
            eligible = labels.inputEligible.to_numpy() if "inputEligible" in labels else None
            p = _run_factor(script, features, timeout=deadline, decisions=decisions, eligible=eligible)
        except subprocess.TimeoutExpired:
            return {"failure": "EVALUATOR_TIMEOUT", "detail": f"The causal evaluator exceeded the {deadline}-second workload deadline."}, None
        if p.returncode:
            return factor_failure(p, source), None
        frame = labels.reset_index(drop=True)
        values = np.load(script.parent / "values.npy", mmap_mode="r")
        if len(values) != len(frame):
            raise RuntimeError("QUANT_WORKER_FAILED: snapshot row counts differ")
        frame["factor"] = values
        flags = script.parent / "abstain.npy"
        if flags.exists():
            frame["abstain"] = np.load(flags, mmap_mode="r")
    if horizon:
        frame.attrs.setdefault("horizonNs", horizon * 60_000_000_000)
    result = evaluate(frame, max_nan=max_nan, evaluation_mode=evaluation_mode, inputs=inputs)
    result["coverage"]["factorRuntime"] = FACTOR_RUNTIME_VERSION
    if decision_coverage:
        result["coverage"].update(decision_coverage)
    return result, frame


def score_frame(data, source, max_nan, evaluation_mode, inputs=None, *, rows="joined", horizon=None):
    """One execution per snapshot and declaration. Physical row positions identify observations."""
    with cache_entry(data, "factor", evaluation_mode, inputs, source, max_nan, horizon) as path:
        if path.exists():
            result, cached = read_entry(path)
            if rows == "none":
                return result, None
            output = cached.read().to_pandas()
            if rows == "signals":
                return result, output
            labels = pd.read_parquet(data / label_file(evaluation_mode))
            if horizon:
                labels.attrs.setdefault("horizonNs", horizon * 60_000_000_000)
            return result, labels.assign(**{key: output[key].to_numpy() for key in output})
        result, frame = _score_frame(data, source, max_nan, evaluation_mode, inputs, horizon)
        if frame is None:
            return result, None
        columns = {name: frame[name] for name in frame if name in ("factor", "abstain", "inputEligible")}
        save_entry(path, columns, result)
        if rows == "signals":
            return result, frame[list(columns)]
        return result, frame if rows == "joined" else None


def score(data, source, max_nan, evaluation_mode, inputs=None, horizon=None):
    return score_frame(data, source, max_nan, evaluation_mode, inputs, rows="none", horizon=horizon)[0]


def event_statistics(data, config):
    """Evaluate a strict adjacent-price drop before joining any future observations."""
    field, horizon = config.get("targetField"), config["horizon"]
    drop, cooldown = config["dropThreshold"], config["cooldown"]
    if not field or type(drop) not in (int, float) or not 0 < drop < 1 or type(cooldown) is not bool:
        return {"error": "Choose a price field, a fractional price drop and a cooldown policy."}
    labels = pd.read_parquet(data / "labels.parquet")
    window = horizon * 60_000_000_000
    if labels.attrs.get("targetField") != field or labels.attrs.get("horizonNs") != window:
        return {"error": "The selected price field or event horizon differs from the prepared labels."}
    # Compare ratios directly: subtracting one rounds 98 / 100 - 1 below -0.02.
    source = (f"def factor(df):\n    price = df[{observation_price(field)!r}]\n"
              "    previous = lag(price, 1)\n"
              "    eligible = np.isfinite(price) & np.isfinite(previous) & (previous > 0)\n"
              f"    hit = price / previous.where(eligible) < {1.0 - drop!r}\n"
              "    return hit.astype(float).where(eligible)\n")
    features = data / "features.parquet"
    with tempfile.TemporaryDirectory() as td:
        script = Path(td) / "event.py"
        script.write_text(source, encoding="utf8")
        try:
            process = _run_factor(script, features, evaluator_deadline(features))
        except subprocess.TimeoutExpired:
            return {"error": "Event evaluation timed out."}
        if process.returncode:
            failure = factor_failure(process, source)
            return {"error": failure.get("detail", failure["failure"])}
        signal = np.load(script.parent / "values.npy", allow_pickle=False)
    triggers = labels.loc[signal == 1]
    streams = ["instrument"] + (["bar_type"] if "bar_type" in labels else [])
    accepted = []
    overlapping = 0
    for _, stream in triggers.groupby(streams, sort=False):
        until = None
        for row, start in stream.ts.items():
            if until is not None and start < until:
                if cooldown:
                    continue
                overlapping += 1
            accepted.append(row)
            until = int(start) + window
    returns = labels.target.loc[accepted].dropna()
    hits, matured, up = len(accepted), len(returns), int((returns > 0).sum())
    condition = {"targetField": field, "horizon": horizon, "dropThreshold": drop, "cooldown": cooldown}
    return {"condition": condition, "eligibleRows": int(np.isfinite(signal).sum()), "hits": hits,
            "matured": matured, "missing": hits - matured, "up": up, "flat": int((returns == 0).sum()),
            "upRate": up / matured if matured else None, "meanReturn": float(returns.mean()) if matured else None,
            "overlapping": overlapping, "suppressed": len(triggers) - hits}


def _fixed_snapshot_spec(cfg):
    spec = {name: cfg.get(name) for name in (
        "benchmarkPhase", "benchmarkWindow", "horizon", "decisionIntervalSeconds",
        "maxQuoteAgeSeconds", "maxLabelAgeSeconds", "fixedReturnControlLag",
    )}
    for field in ("warmupSeconds", "labelClockNs", "decisionRoster"):
        if cfg.get(field) is not None:
            spec[field] = cfg[field]
    return spec


def _fixed_snapshot_hash(path, spec, modes):
    from hashlib import sha256

    h = sha256(json.dumps([1, spec, sorted(modes)], sort_keys=True, separators=(",", ":")).encode())
    names = ["features.parquet", "labels.parquet"]
    if "cross_sectional" in modes:
        names.extend(["decisions.parquet", "decision_labels.parquet"])
    for name in names:
        file_digest = sha256()
        with (path / name).open("rb") as handle:
            for block in iter(lambda: handle.read(4 << 20), b""):
                file_digest.update(block)
        h.update(name.encode() + b":" + file_digest.digest())
    return h.hexdigest()


def _fixed_prepare_receipt(cfg, path, modes=None):
    spec = _fixed_snapshot_spec(cfg)
    if modes is None:
        modes = [cfg["evaluationMode"]] if cfg.get("evaluationMode") else MODES
    modes = sorted(modes)
    return {"schema": 1, "spec": spec, "modes": modes,
            "digest": _fixed_snapshot_hash(path, spec, modes)}


def _fixed_verify_receipt(cfg, path):
    receipt = cfg.get("preparedBenchmarkReceipt")
    spec = _fixed_snapshot_spec(cfg)
    if (not isinstance(receipt, dict) or receipt.get("schema") != 1 or receipt.get("spec") != spec
            or spec["benchmarkPhase"] not in ("discovery", "confirmation", "evaluation")
            or not isinstance(spec["benchmarkWindow"], dict)):
        raise RuntimeError("BENCHMARK_SNAPSHOT_MISMATCH")
    modes = receipt.get("modes")
    if modes not in (["cross_sectional"], ["time_series"], ["cross_sectional", "time_series"]):
        raise RuntimeError("BENCHMARK_SNAPSHOT_MISMATCH")
    if cfg.get("evaluationMode") not in modes or receipt.get("digest") != _fixed_snapshot_hash(path, spec, modes):
        raise RuntimeError("BENCHMARK_SNAPSHOT_MISMATCH")
    return receipt


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("operation",choices=["describe","prepare","score","compare","score-batch","event"])
    p.add_argument("path",type=lambda x:Path(x).resolve())
    args=p.parse_args()
    cfg=json.load(sys.stdin)
    if args.operation == "score-batch" or (args.operation == "compare" and cfg.get("evaluationMode") == "time_series"):
        # Pi sends SIGTERM when every caller leaves. Unwind the coordinator so
        # its read-only mappings, temporary partitions and worker pool are freed.
        signal.signal(signal.SIGTERM, lambda signum, _frame: sys.exit(128 + signum))
    if args.operation in ("describe", "prepare"):
        try:
            with redirect_stdout(sys.stderr):
                data = cfg.get("data")
                if args.operation == "describe":
                    result = window_description(*catalog_interval(cfg["start"], cfg["end"], data if isinstance(data, dict) else {}))
                else:
                    import resource
                    result=prepare(cfg["catalog"],cfg["start"],cfg["end"],cfg["horizon"],
                                   data,args.path,cfg.get("targetField"),cfg.get("instrumentField"),
                                   cfg.get("decisionIntervalSeconds"),cfg.get("maxQuoteAgeSeconds"),cfg.get("evaluationMode"),
                                   cfg.get("benchmarkWindow"),cfg.get("maxLabelAgeSeconds"),cfg.get("fieldUnits"),
                                   cfg.get("warmupSeconds"),cfg.get("labelClockNs"),cfg.get("decisionRoster"))
                    if cfg.get("benchmarkWindow"):
                        result["preparedBenchmarkReceipt"] = _fixed_prepare_receipt(cfg, args.path, result["fieldCatalog"])
                    result["preparePeakBytes"] = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024
        except BaseException as exc:
            # PyO3 exposes Rust panics as a BaseException in a synthetic module.
            # Propagate cancellation and interpreter exits normally.
            if not isinstance(exc, Exception) and (type(exc).__module__, type(exc).__name__) != ("pyo3_runtime", "PanicException"):
                raise
            message = f"{type(exc).__name__}: {exc}"
            message = re.sub(r"(\w[\w+.-]*://)[^/\s]*@", r"\1[redacted]@", message)
            message = re.sub(r"(\w[\w+.-]*://[^?#\s]*)[?#][^\s]*", r"\1?[redacted]", message)
            print(json.dumps({"error":message[:1000]}))
            sys.exit(1)
        usable_labels = result.get("decisionLabelRows") or (cfg.get("evaluationMode") != "cross_sectional" and result.get("labelRows"))
        if usable_labels and not sandbox_available():
            raise RuntimeError("SANDBOX_UNAVAILABLE")
    elif args.operation=="event":
        result=event_statistics(args.path, cfg)
        if "error" in result:
            print(json.dumps(result))
            sys.exit(1)
    elif args.operation=="compare":
        sealed = None
        if cfg.get("benchmarkWindow") or cfg.get("fixedReturnControlLag") or cfg.get("preparedBenchmarkReceipt"):
            sealed = _fixed_verify_receipt(cfg, args.path)
        score_batch = None
        if cfg.get("evaluationMode") == "time_series":
            from batch_score import score_batch
        result=compare_snapshot(args.path,cfg,score_frame,score_batch)
        if sealed:
            _fixed_verify_receipt(cfg, args.path)
            result["scope"]["verifiedBenchmarkReceipt"] = sealed
    elif args.operation=="score-batch":
        from batch_score import score_batch
        result=score_batch(args.path, cfg)
    else:
        result=score(args.path,cfg["code"],cfg["nanLimit"],cfg["evaluationMode"],cfg.get("inputs"),cfg.get("horizon"))
    print(json.dumps(result, allow_nan=False))

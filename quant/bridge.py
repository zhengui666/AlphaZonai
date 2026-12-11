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
from uuid import uuid4

import numpy as np
import pandas as pd
from preflight import FACTOR_RUNTIME_VERSION, scoring_inputs, snapshot_facts, source_problem
from score import decision_frames, evaluate
from benchmark import compare_snapshot
from score_cache import cache_entry, label_file, read_entry, save_entry

HERE = Path(__file__).resolve().parent
def make_labels(frame, horizon):
    """Reproduce the contiguous minute labels of previously saved barSpec runs."""
    by_asset = frame.groupby("instrument", sort=False)
    future_close = by_asset.close.shift(-horizon)
    future_ts = by_asset.ts.shift(-horizon, fill_value=0)
    target = future_close.div(frame.close).sub(1)
    available = (future_ts - frame.ts == horizon * 60_000_000_000) & (frame.close > 0)
    labels = pd.DataFrame({"ts": frame.ts, "instrument": frame.instrument,
                           "target": target.where(available & np.isfinite(target))})
    labels.attrs["horizonNs"] = horizon * 60_000_000_000
    return labels

def compile_isolated(script, timeout):
    # The source compiler's namespace contains no observations, labels or snapshot files.
    interpreter = Path(sys.executable).resolve()
    cmd = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
           "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
           "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/work",
           "--ro-bind", str(HERE / "causal.py"), "/work/causal.py",
           "--ro-bind", str(script), "/work/source.py", "--setenv", "LD_LIBRARY_PATH", "/usr/local/lib"]
    base = Path(sys.base_prefix).resolve()
    if not base.is_relative_to("/usr"):
        cmd += ["--ro-bind", str(base), str(base)]
    cmd += ["--chdir", "/work", str(interpreter), "-IS", "/work/causal.py", "/work/source.py"]
    return subprocess.run(cmd, capture_output=True, timeout=timeout, env={"PATH": os.defpath})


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


def evaluator_deadline(features, decisions=None):
    import pyarrow.parquet as pq
    rows = sum(pq.read_metadata(file).num_rows for file in (features, decisions) if file is not None)
    return 30 + (rows + 49_999) // 50_000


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
    decision_fields = {"quote_bid", "quote_ask", "quote_mid", "quote_ts", "event_signal"}
    if base in ("ts", "instrument") or (name != base and base in decision_fields):
        return "native." + name
    return name


def _feature_batch(observations, instrument_field):
    from nautilus_trader.model.data import CustomData
    from nautilus_trader.model.identifiers import Identifier, InstrumentId
    from nautilus_trader.model.objects import Price, Quantity
    from nautilus_trader.serialization.arrow.serializer import ArrowSerializer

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
            if isinstance(attr, (Price, Quantity, Decimal)):
                row[key] = float(attr)
            elif isinstance(value, Decimal):
                row[key] = float(value)
            elif isinstance(value, Identifier):
                row[key] = str(value)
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


def research_features(batches, instrument_field, first_ns, last_ns, legacy_bar_spec):
    from nautilus_trader.model.enums import AggregationSource

    parts = []
    for batch in batches:
        # Explicit files can include observations outside the receipt window.
        records = (record for record in batch if first_ns <= record.ts_init <= last_ns)
        if legacy_bar_spec:
            records = (bar for bar in records if str(bar.bar_type.spec) == legacy_bar_spec
                       and bar.bar_type.aggregation_source == AggregationSource.EXTERNAL)
        part = _feature_batch(records, instrument_field)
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


def return_labels(frame, horizon, target_field, bar_streams):
    # Separate bar streams may publish different prices for the same instrument.
    keys = ["instrument", "bar_type"] if bar_streams and "bar_type" in frame else ["instrument"]
    labels = frame[["ts", *keys]].copy()
    labels["target"] = np.nan
    labels.attrs["horizonNs"] = horizon * 60_000_000_000
    if target_field is None or frame.empty:
        return labels
    prices = pd.to_numeric(frame[target_field], errors="coerce").to_numpy(dtype=float, na_value=np.nan)
    timestamps = frame.ts.to_numpy()
    horizon_ns = horizon * 60_000_000_000
    for indices in frame.groupby(keys, sort=False).indices.values():
        times = timestamps[indices]
        if horizon_ns > int(times[-1]) - int(times[0]):
            continue
        current = indices[times <= int(times[-1]) - horizon_ns]
        origins = timestamps[current]
        # Last observed price by the horizon, with actual subsequent data and
        # follow-through to that horizon. Never synthesize a minute grid.
        positions = times.searchsorted(origins + horizon_ns, side="right") - 1
        future = indices[positions]
        base = prices[current]
        later = prices[future]
        with np.errstate(divide="ignore", invalid="ignore", over="ignore"):
            returns = later / base - 1
        eligible = (times[positions] > origins) & np.isfinite(base) & (base != 0) & np.isfinite(returns)
        labels.loc[current[eligible], "target"] = returns[eligible]
    return labels


def decision_quotes(catalog, frame, data_cls, start_ns, end_ns):
    from nautilus_trader.model.data import QuoteTick

    columns = ["ts", "instrument", "ts_event", "bid_price", "ask_price"]
    if issubclass(data_cls, QuoteTick) and not frame.empty:
        return frame[["ts", "instrument_id", "ts_event", "bid_price", "ask_price"]].set_axis(columns, axis=1)
    instruments = frame.instrument.dropna().unique().tolist()
    parts = []
    if len(instruments) > 1:
        for ticks in catalog_batches(catalog, QuoteTick, identifiers=instruments, start=start_ns, end=end_ns):
            part = pd.DataFrame.from_records(
                ((tick.ts_init, str(tick.instrument_id), tick.ts_event, float(tick.bid_price), float(tick.ask_price))
                 for tick in ticks if start_ns <= tick.ts_init <= end_ns), columns=columns,
            )
            del ticks
            if not part.empty:
                parts.append(part)
    return _concat_frames(parts) if parts else pd.DataFrame(columns=columns)


def catalog_interval(start, end, query):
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
    if query.get("start") is not None:
        lo = max(lo, timestamp(query["start"]))
    if query.get("end") is not None:
        hi = min(hi, timestamp(query["end"]))
    return requested_start, end_exclusive, lo, hi


def window_description(start, end, lo, hi):
    return {"startNs": str(start.value), "endExclusiveNs": str(end.value),
            "queryWindow": {"startNs": str(lo.value), "endExclusiveNs": str(hi.value + 1)}}


def prepare(catalog_path, start, end, horizon, data, out, target_field=None, instrument_field=None,
            decision_interval_seconds=60, max_quote_age_seconds=None, evaluation_mode=None, benchmark_window=None):
    from nautilus_trader.model.data import Bar, MarkPriceUpdate, OrderBookDelta, OrderBookDepth10, QuoteTick, TradeTick
    from nautilus_trader.persistence.catalog import ParquetDataCatalog
    from nautilus_trader.persistence.funcs import parse_filters_expr

    catalog = ParquetDataCatalog.from_uri(str(catalog_path))
    legacy_bar_spec = data if isinstance(data, str) else None
    query = {} if legacy_bar_spec else dict(data or {})
    data_cls = catalog_class(query.pop("data_cls", "Bar"))
    if benchmark_window:
        start, end = int(benchmark_window["startNs"]), int(benchmark_window["endExclusiveNs"])
    requested_start, end_exclusive, lo, hi = catalog_interval(start, end, query)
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
    frame = research_features(batches, instrument_field, first_ns, last_ns, legacy_bar_spec)
    if legacy_bar_spec:
        frame = frame.reindex(columns=["ts","instrument","open","high","low","close","volume"])
    if issubclass(data_cls, QuoteTick) and not frame.empty and "mid" not in frame:
        frame["mid"] = (frame.bid_price + frame.ask_price) / 2
    target_field = native_field(target_field)
    if target_field is None:
        target_field = next((field for field in ("close", "price", "mid", "close_price") if field in frame), None)
        if target_field is None and data_cls.__name__ in ("MarkPriceUpdate", "IndexPriceUpdate"):
            target_field = "value"
    if target_field not in frame or frame.empty:
        target_field = None
    elif pd.api.types.is_string_dtype(frame[target_field].dtype) and target_field != "instrument":
        values = pd.to_numeric(frame[target_field], errors="coerce")
        if values.notna().equals(frame[target_field].notna()):
            frame[target_field] = values
    if legacy_bar_spec:
        labels = make_labels(frame, horizon)
    else:
        labels = return_labels(frame, horizon, target_field, issubclass(data_cls, Bar))
    snapshots = [("features",frame), ("labels",labels)]
    native_mode = "time_series" if decision_interval_seconds is not None else None
    mode_labels = [] if evaluation_mode == "cross_sectional" else [(native_mode, labels)]
    decision_coverage = {}
    if decision_interval_seconds is not None and evaluation_mode != "time_series":
        age = decision_interval_seconds if max_quote_age_seconds is None else max_quote_age_seconds
        quotes = decision_quotes(catalog, frame, data_cls, max(0, first_ns - age * 1_000_000_000), last_ns)
        decisions, decision_labels = decision_frames(
            frame, quotes, first_ns, last_ns + 1, horizon, decision_interval_seconds, age,
        )
        decision_coverage = {"quoteRows":len(quotes), "decisionRows":len(decisions),
                             "decisionLabelRows":int(decision_labels.target.count())}
        decision_labels.attrs["quoteRows"] = len(quotes)
        mode_labels.append(("cross_sectional", decision_labels))
        snapshots.extend([("decisions",decisions), ("decision_labels",decision_labels)])
        del quotes
    ts = pd.to_datetime(frame.ts, unit="ns", utc=True)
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
    # A narrower catalog selection still reserves the whole research interval for discovery.
    instruments = frame.instrument.dropna().unique()
    sizes = frame.groupby("instrument", sort=False, dropna=False).size()
    return {"rows":len(frame), "maxInstrumentRows":int(sizes.max()) if len(sizes) else 0,
            "instruments":len(instruments), "instrumentExamples":instruments[:12].tolist(), "preflightFacts":snapshot_facts(frame, mode_labels),
            "from":str(ts.min()) if len(ts) else None, "through":str(ts.max()) if len(ts) else None,
            "observedTimestamps":ts.nunique(), "columns":frame.columns.drop(["ts","instrument"]).tolist(),
            "targetField":target_field, "instrumentField":instrument_field, "fieldUnits":clock_units,
            "labelRows":int(labels.target.count()), **decision_coverage, **window_description(requested_start, end_exclusive, lo, hi),
            "snapshotId":str(uuid4())}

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
    entry = "factor"
    if last.startswith("event_signal: "):
        entry = "event_signal"
    last = last.removeprefix(f"{entry}: ")
    checks = {
        "OUTPUT_ALIGNMENT_TYPE": ("OUTPUT_ALIGNMENT", "Return a pandas Series or a DataFrame with factor and abstain columns."
                                  if entry == "factor" else "Return a pandas Series."),
        "ABSTAIN_TYPE": ("OUTPUT_ALIGNMENT", "Every abstain flag must be a boolean with no missing flags."),
        "ABSTAIN_VALUE": ("OUTPUT_ALIGNMENT", "Set the factor to NaN on rows marked abstain."),
        "FACTOR_NONNUMERIC": ("FACTOR_RUNTIME", "The returned factor contains values that cannot be converted to floats."),
        "NON_FINITE": ("NON_FINITE", "The returned factor contains positive or negative infinity."),
        "CROSS_SECTION_ONLY": ("UNSUPPORTED_FACTOR", "cs_rank requires the eligible universe of a cross-sectional decision."),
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


def _score_frame(data, source, max_nan, evaluation_mode=None, inputs=None, horizon=None):
    decisions = data / "decisions.parquet" if evaluation_mode == "cross_sectional" else None
    labels = None
    decision_coverage = {}
    if evaluation_mode or inputs:
        labels, decision_coverage, infeasible = scoring_inputs(data, max_nan, evaluation_mode, inputs)
        if infeasible:
            return infeasible, None
    problem = source_problem(source)
    if problem:
        return problem, None
    with tempfile.TemporaryDirectory(dir=data / "score-cache") as td:
        script=Path(td) / "source.py"
        script.write_text(source,encoding="utf8")
        features = data / "features.parquet"
        try:
            deadline = evaluator_deadline(features, decisions)
        except (OSError, ValueError) as exc:
            raise RuntimeError("QUANT_WORKER_FAILED") from exc
        try:
            eligible = labels.inputEligible.to_numpy() if labels is not None and "inputEligible" in labels else None
            p = _run_factor(script, features, timeout=deadline, decisions=decisions, eligible=eligible)
        except subprocess.TimeoutExpired:
            return {"failure": "EVALUATOR_TIMEOUT", "detail": f"The causal evaluator exceeded the {deadline}-second workload deadline."}, None
        if p.returncode:
            return factor_failure(p, source), None
        if labels is None:
            labels = pd.read_parquet(data / "labels.parquet")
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


def score_frame(data, source, max_nan, evaluation_mode=None, inputs=None, *, rows="joined", horizon=None):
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


def score(data, source, max_nan, evaluation_mode=None, inputs=None, horizon=None):
    return score_frame(data, source, max_nan, evaluation_mode, inputs, rows="none", horizon=horizon)[0]

def _fixed_snapshot_spec(cfg):
    return {name: cfg.get(name) for name in (
        "benchmarkPhase", "benchmarkWindow", "horizon", "decisionIntervalSeconds",
        "maxQuoteAgeSeconds", "fixedReturnControlLag",
    )}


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


def _fixed_prepare_receipt(cfg, path):
    spec = _fixed_snapshot_spec(cfg)
    modes = ["time_series"] if cfg.get("evaluationMode") == "time_series" else ["cross_sectional"]
    if cfg.get("evaluationMode") is None:
        modes.append("time_series")
    return {"schema": 1, "spec": spec, "modes": modes,
            "digest": _fixed_snapshot_hash(path, spec, modes)}


def _fixed_verify_receipt(cfg, path):
    receipt = cfg.get("preparedBenchmarkReceipt")
    spec = _fixed_snapshot_spec(cfg)
    if (not isinstance(receipt, dict) or receipt.get("schema") != 1 or receipt.get("spec") != spec
            or spec["benchmarkPhase"] not in ("discovery", "confirmation")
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
    p.add_argument("operation",choices=["describe","prepare","score","compare","score-batch"])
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
                data = cfg.get("data", cfg.get("barSpec"))
                if args.operation == "describe":
                    result = window_description(*catalog_interval(cfg["start"], cfg["end"], data if isinstance(data, dict) else {}))
                else:
                    result=prepare(cfg["catalog"],cfg["start"],cfg["end"],cfg["horizon"],
                                   data,args.path,cfg.get("targetField"),cfg.get("instrumentField"),
                                   cfg.get("decisionIntervalSeconds"),cfg.get("maxQuoteAgeSeconds"),cfg.get("evaluationMode"),
                                   cfg.get("benchmarkWindow"))
                    if cfg.get("fixedReturnControlLag") and cfg.get("benchmarkWindow"):
                        result["preparedBenchmarkReceipt"] = _fixed_prepare_receipt(cfg, args.path)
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
    elif args.operation=="compare":
        if cfg.get("fixedReturnControlLag"):
            sealed = _fixed_verify_receipt(cfg, args.path)
        score_batch = None
        if cfg.get("evaluationMode") == "time_series":
            from batch_score import score_batch
        result=compare_snapshot(args.path,cfg,score_frame,score_batch)
        if cfg.get("fixedReturnControlLag"):
            _fixed_verify_receipt(cfg, args.path)
            result["scope"]["verifiedBenchmarkReceipt"] = sealed
    elif args.operation=="score-batch":
        from batch_score import score_batch
        result=score_batch(args.path, cfg)
    else:
        result=score(args.path,cfg["code"],cfg["nanLimit"],cfg.get("evaluationMode"),cfg.get("inputs"),cfg.get("horizon"))
    print(json.dumps(result, allow_nan=False))

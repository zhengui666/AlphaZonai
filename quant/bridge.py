"""Catalog adapter and trusted coordinator; never imports candidate code."""
import argparse
import ast
import builtins
from bisect import bisect_right
from contextlib import redirect_stdout
from decimal import Decimal
import fcntl
import json
import os
from pathlib import Path
import posixpath
import re
import subprocess
import sys
import tempfile

import numpy as np
import pandas as pd
from score import decision_frames, evaluate

HERE = Path(__file__).resolve().parent
RUNTIME = Path(sys.prefix).resolve()
if RUNTIME == Path("/usr"):
    RUNTIME = Path("/usr")

def make_labels(frame, horizon):
    """Reproduce the contiguous minute labels of previously saved barSpec runs."""
    by_asset = frame.groupby("instrument", sort=False)
    future_close = by_asset.close.shift(-horizon)
    future_ts = by_asset.ts.shift(-horizon, fill_value=0)
    target = future_close.div(frame.close).sub(1)
    available = (future_ts - frame.ts == horizon * 60_000_000_000) & (frame.close > 0)
    return pd.DataFrame({"ts": frame.ts, "instrument": frame.instrument,
                         "target": target.where(available & np.isfinite(target))})

def _run_factor(script, features, timeout, decisions=None):
    # Bind only the runtime, candidate code and feature inputs.
    cmd=["bwrap","--unshare-all","--die-with-parent","--new-session","--clearenv",
         "--ro-bind","/usr","/usr","--ro-bind-try","/lib","/lib","--ro-bind-try","/lib64","/lib64",
         "--dev","/dev","--tmpfs","/tmp","--dir","/work",
         "--ro-bind",str(HERE/"factor.py"),"/work/factor.py",
         "--ro-bind",str(script),"/work/source.py",
         "--ro-bind",str(features),"/work/features.parquet",
         # The image installs CPython's shared library in this read-only path.
         # The isolated root does not include the host's ld.so.cache.
         "--setenv","LD_LIBRARY_PATH","/usr/local/lib",
         "--setenv","OPENBLAS_NUM_THREADS","1","--setenv","OMP_NUM_THREADS","1"]
    if not str(RUNTIME).startswith("/usr/") and RUNTIME != Path("/usr"):
        cmd += ["--ro-bind",str(RUNTIME),str(RUNTIME)]
    if decisions is not None:
        cmd += ["--ro-bind",str(decisions),"/work/decisions.parquet"]
    cmd += ["--chdir","/work",sys.executable,"-I","/work/factor.py","/work/source.py","/work/features.parquet"]
    if decisions is not None:
        cmd.append("/work/decisions.parquet")
    return subprocess.run(cmd,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=timeout,env={"PATH":os.defpath})


def sandbox_available():
    # Probe the actual isolated entry point before any provider calls.
    try:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            script = root / "probe.py"
            features = root / "features.parquet"
            script.write_text("def factor(df):\n    return df.close\n", encoding="utf8")
            pd.DataFrame({"ts":[0], "instrument":["probe"], "close":[1.0]}).to_parquet(
                features, index=False)
            result = _run_factor(script, features, timeout=15)
            if result.returncode:
                diagnostic = result.stderr.decode(errors="replace").strip()[-800:]
                print(f"Trusted factor sandbox probe failed: {diagnostic}", file=sys.stderr)
                return False
            return json.loads(result.stdout) == [1.0]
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


def walk_forward_field(name):
    if name is None:
        return None
    base = re.sub(r"^(?:native\.)+", "", name)
    decision_fields = {"quote_bid", "quote_ask", "quote_mid", "quote_ts", "event_signal"}
    if base in ("ts", "instrument") or (name != base and base in decision_fields):
        return "native." + name
    return name


def feature_frame(observations, instrument_field, stable_names=False):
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

    frame = pd.DataFrame.from_records(rows)
    aliases = {}
    if stable_names:
        # Keep the same raw field behind an alias even when later periods add
        # a field literally named native.ts or native.quote_mid.
        frame = frame.rename(columns=walk_forward_field)
        source = walk_forward_field(instrument_field)
    else:
        for key in ("ts", "instrument"):
            if key in frame:
                alias = "native." + key
                while alias in frame:
                    alias = "native." + alias
                aliases[key] = alias
        if aliases:
            frame = frame.rename(columns=aliases)
        source = aliases.get(instrument_field, instrument_field)
    if instrument_field is not None:
        def series_key(value):
            if not pd.api.types.is_scalar(value) or pd.isna(value):
                return None
            if isinstance(value, (float, np.floating)) and not np.isfinite(value):
                return None
            return str(value) or None

        instruments = frame[source].map(series_key) if source in frame else None
    frame["ts"] = timestamps
    frame["instrument"] = instruments
    return frame.sort_values(["ts", "instrument"], kind="stable", ignore_index=True), aliases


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


QUOTE_COLUMNS = ["ts", "instrument", "ts_event", "bid_price", "ask_price"]


def native_quotes(frame):
    if frame.empty:
        return pd.DataFrame(columns=QUOTE_COLUMNS)
    return frame[["ts", "instrument_id", "ts_event", "bid_price", "ask_price"]].set_axis(QUOTE_COLUMNS, axis=1)


def catalog_quotes(catalog, instruments, start, end):
    from nautilus_trader.model.data import QuoteTick

    ticks = catalog.query(QuoteTick, identifiers=sorted(instruments), start=start, end=end) if len(instruments) > 1 else ()
    return pd.DataFrame.from_records(
        ((tick.ts_init, str(tick.instrument_id), tick.ts_event, float(tick.bid_price), float(tick.ask_price))
         for tick in ticks), columns=QUOTE_COLUMNS,
    )


def prepare(catalog_path, start, end, horizon, data, out, target_field=None, instrument_field=None,
            decision_interval_seconds=60, max_quote_age_seconds=None, evaluation_mode=None, walk_forward_folds=0):
    from nautilus_trader.core.datetime import time_object_to_dt
    from nautilus_trader.model.data import Bar, QuoteTick
    from nautilus_trader.model.enums import AggregationSource
    from nautilus_trader.persistence.catalog import ParquetDataCatalog
    from nautilus_trader.persistence.funcs import parse_filters_expr

    catalog = ParquetDataCatalog.from_uri(str(catalog_path))
    legacy_bar_spec = data if isinstance(data, str) else None
    query = {} if legacy_bar_spec else dict(data or {})
    data_cls = catalog_class(query.pop("data_cls", "Bar"))
    def timestamp(value):
        # JSON clients carry full-precision Unix nanoseconds as decimal text.
        if isinstance(value, str) and re.fullmatch(r"[+-]?\d{16,}", value):
            value = int(value)
        return time_object_to_dt(value)

    lo, hi = timestamp(start), timestamp(end) - pd.Timedelta(1, unit="ns")
    if lo > hi:
        raise ValueError("Research end must be later than start")
    requested_start, requested_end = lo.value, hi.value + 1
    if type(walk_forward_folds) is not int or not 0 <= walk_forward_folds <= 1000:
        raise ValueError("walkForwardFolds must be an integer between 0 and 1000")
    if walk_forward_folds:
        discovery_end = (requested_start + requested_end) // 2
        bounds = [discovery_end + i * (requested_end - discovery_end) // walk_forward_folds
                  for i in range(walk_forward_folds + 1)]
        if discovery_end <= requested_start or len(set(bounds)) != len(bounds):
            raise ValueError("Research interval is too short for the requested walk-forward folds")
    if query.get("start") is not None:
        lo = max(lo, timestamp(query["start"]))
    if query.get("end") is not None:
        hi = min(hi, timestamp(query["end"]))
    query.update(start=lo, end=hi)
    if query.get("filter_expr") is not None:
        query["filter_expr"] = parse_filters_expr(query["filter_expr"])
    if query.get("files") is not None:
        query["files"] = catalog_files(catalog, query["files"])
    if query.get("where"):
        # Preserve precedence of predicates containing OR with native time bounds.
        query["where"] = f"({query['where']})"
    records = () if walk_forward_folds and lo > hi else catalog.query(data_cls=data_cls, **query)
    if legacy_bar_spec:
        # A durable task created before native queries had a different selection
        # and fixed feature schema. Resume it with its recorded contract.
        records = [bar for bar in records if str(bar.bar_type.spec) == legacy_bar_spec
                   and bar.bar_type.aggregation_source == AggregationSource.EXTERNAL]
    is_quote = issubclass(data_cls, QuoteTick)
    def native_batch(batch):
        frame, aliases = feature_frame(batch, instrument_field, stable_names=bool(walk_forward_folds))
        if legacy_bar_spec:
            frame = frame.reindex(columns=["ts","instrument","open","high","low","close","volume"])
        if is_quote and not frame.empty and "mid" not in frame:
            frame["mid"] = (frame.bid_price + frame.ask_price) / 2
        return frame, aliases

    instruments = set()
    if walk_forward_folds:
        archive = out / "walk-forward"
        archive.mkdir(parents=True, exist_ok=True)
        (archive / "current" / "end").unlink(missing_ok=True)
        buckets = [[] for _ in bounds]
        for record in records:
            if lo.value <= record.ts_init <= hi.value:
                buckets[bisect_right(bounds, record.ts_init)].append(record)
        del records
        # Infer columns from each period independently. A late native field must
        # never appear in an earlier miner's schema or sandbox.
        frame, aliases = native_batch(buckets[0])
        buckets[0].clear()
        shards = []
        for stop, batch in zip(bounds[1:], buckets[1:]):
            if batch:
                part, _ = native_batch(batch)
                instruments.update(part.instrument.dropna().unique())
                write_features(part, archive / f"{stop}.parquet")
                shards.append(stop)
                del part
            batch.clear()
        del buckets
    else:
        frame, aliases = native_batch(records)
        del records
    target_field = walk_forward_field(target_field) if walk_forward_folds else aliases.get(target_field, target_field)
    if target_field is None:
        target_field = next((field for field in ("close", "price", "mid", "close_price") if field in frame), None)
        if target_field is None and data_cls.__name__ in ("MarkPriceUpdate", "IndexPriceUpdate"):
            target_field = "value"
    if target_field not in frame or frame.empty:
        target_field = None
    instruments.update(frame.instrument.dropna().unique())
    interval = decision_interval_seconds if evaluation_mode != "time_series" else None
    age = interval if max_quote_age_seconds is None else max_quote_age_seconds
    cfg = dict(start=lo.value, stop=hi.value+1, horizon=horizon, target_field=target_field,
               instrument_field=instrument_field, bar_streams=issubclass(data_cls, Bar),
               legacy=bool(legacy_bar_spec), is_quote=is_quote, interval=interval, age=age)
    quotes = None
    if interval is not None and not is_quote:
        first = max(0, lo.value - age * 1_000_000_000)
        quotes = catalog_quotes(catalog, instruments, first, hi)
        if walk_forward_folds:
            quotes = quotes.loc[(quotes.ts >= first) & (quotes.ts <= hi.value)].astype({"ts":"int64"})
            quotes.to_parquet(archive / "quotes.parquet", index=False)
            # A discovery panel uses quotes only for assets observed by then.
            assets = frame.instrument.dropna().unique()
            quotes = quotes.loc[(quotes.ts < discovery_end) & quotes.instrument.isin(assets)] if len(assets) > 1 else quotes.iloc[:0]
    coverage = write_snapshot(out, frame, quotes, min(discovery_end, cfg["stop"]) if walk_forward_folds else cfg["stop"], cfg)
    if walk_forward_folds:
        manifest = dict(cfg=cfg, bounds=bounds, shards=shards)
        (archive / "manifest.tmp").write_text(json.dumps(manifest), encoding="utf8")
        (archive / "manifest.tmp").replace(archive / "manifest.json")
        coverage["endExclusiveNs"] = str(requested_end)
        coverage["walkForward"] = {"discoveryEndNs":str(discovery_end), "folds":[
            {"trainStartNs":str(requested_start), "testStartNs":str(left), "testEndNs":str(right)}
            for left, right in zip(bounds, bounds[1:])]}
    return coverage


def write_snapshot(out, frame, quotes, stop, cfg):
    target_field = cfg["target_field"]
    if target_field and target_field != "instrument" and pd.api.types.is_string_dtype(frame[target_field].dtype):
        values = pd.to_numeric(frame[target_field], errors="coerce")
        if values.notna().equals(frame[target_field].notna()):
            frame[target_field] = values
    if cfg["legacy"]:
        labels = make_labels(frame, cfg["horizon"])
    else:
        labels = return_labels(frame, cfg["horizon"], target_field, cfg["bar_streams"])
    snapshots = [("features",frame), ("labels",labels)]
    decision_coverage = {}
    if cfg["interval"] is not None:
        if cfg["is_quote"]:
            quotes = native_quotes(frame)
        decisions, decision_labels = decision_frames(
            frame, quotes, cfg["start"], stop, cfg["horizon"], cfg["interval"], cfg["age"],
        )
        decision_coverage = {"quoteRows":len(quotes), "decisionRows":len(decisions),
                             "decisionLabelRows":int(decision_labels.target.count())}
        decision_labels.attrs["quoteRows"] = len(quotes)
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
    # The subsequent holdout must begin after both the requested window and
    # the latest availability timestamp actually used by the evaluator.
    last_ns = max(stop-1, int(frame.ts.max())) if len(frame) else stop-1
    return {"rows":len(frame), "instruments":frame.instrument.nunique(),
            "from":str(ts.min()) if len(ts) else None, "through":str(ts.max()) if len(ts) else None,
            "observedTimestamps":ts.nunique(), "columns":frame.columns.drop(["ts","instrument"]).tolist(),
            "targetField":target_field, "instrumentField":cfg["instrument_field"],
            "labelRows":int(labels.target.count()), **decision_coverage, "endExclusiveNs":str(last_ns + 1)}

def factor_failure(process, source):
    # Only decode recognized check/exception identifiers from the sandbox.
    # Never send its stderr, raw feature values or a host traceback to Pi.
    lines = process.stderr.splitlines()
    if b"ALPHA_FACTOR_READY" not in lines:
        if any(line.startswith(b"bwrap:") for line in lines):
            raise RuntimeError("SANDBOX_UNAVAILABLE")
        raise RuntimeError("QUANT_WORKER_FAILED")
    last = lines[-1].decode(errors="replace")
    entry = "factor"
    if last.startswith("event_signal: "):
        entry = "event_signal"
    last = last.removeprefix(f"{entry}: ")
    checks = {
        "FACTOR_ENTRY": ("FACTOR_ENTRY", "Define a callable top-level function with this name."),
        "OUTPUT_ALIGNMENT_TYPE": ("OUTPUT_ALIGNMENT", "Return a pandas Series or a DataFrame with factor and abstain columns."
                                  if entry == "factor" else "Return a pandas Series."),
        "OUTPUT_ALIGNMENT_INDEX": ("OUTPUT_ALIGNMENT", "Keep the input MultiIndex, order and repeated rows in your output."),
        "ABSTAIN_TYPE": ("OUTPUT_ALIGNMENT", "Every abstain flag must be a boolean with no missing flags."),
        "ABSTAIN_VALUE": ("OUTPUT_ALIGNMENT", "Set the factor to NaN on rows marked abstain."),
        "FACTOR_NONNUMERIC": ("FACTOR_RUNTIME", "The returned factor contains values that cannot be converted to floats."),
        "NON_FINITE": ("NON_FINITE", "The returned factor contains positive or negative infinity."),
        "LOOKAHEAD_PREFIX": ("LOOKAHEAD", "Earlier outputs change when later observations are removed."),
        "LOOKAHEAD_PERTURBATION": ("LOOKAHEAD", "Earlier outputs change when future feature values are perturbed."),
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
    return {"failure":"FACTOR_RUNTIME", "detail":f"The isolated factor process exited with status {process.returncode} before returning its output."}


def input_eligibility(features, inputs, labels, decisions):
    import pyarrow.parquet as pq

    schema = pq.read_schema(features)
    fields = inputs.get("fields", [])
    if any(name not in schema.names for name in fields):
        return np.zeros(len(labels), dtype=bool)
    keys = ["instrument", "bar_type"] if "bar_type" in schema.names else ["instrument"]
    columns = {"ts", *keys, *fields}
    age = inputs.get("maxAgeSeconds")
    if age is not None and "ts_event" in schema.names:
        columns.add("ts_event")
    native = pd.read_parquet(features, columns=list(columns))
    received = native.ts.to_numpy(dtype=np.int64)
    valid = native.instrument.notna().to_numpy(copy=True)
    packed = json.loads((schema.metadata or {}).get(b"alphazonai.msgpack", b"[]"))
    for name in fields:
        values = native[name]
        if name in packed:
            import msgspec
            values = values.map(msgspec.msgpack.decode)
        valid &= (np.isfinite(values.to_numpy(dtype=float, na_value=np.nan)) if pd.api.types.is_numeric_dtype(values)
                  else values.notna().to_numpy())
    if age is not None:
        event = native.get("ts_event", native.ts)
        observed = event.to_numpy(dtype=np.int64, na_value=pd.NaT.value)
        delay = received - observed
        valid &= event.notna().to_numpy() & (delay >= 0) & (delay <= age * 1_000_000_000)

    oldest = received
    minimum = inputs.get("minHistory", 1)
    if minimum > 1:
        # The snapshot retains receipt order within each stream, including ties.
        oldest = received.copy()
        enough = np.zeros(len(native), dtype=bool)
        for indices in native.groupby(keys, sort=False).indices.values():
            history = indices[valid[indices]]
            if len(history) >= minimum:
                ready = history[minimum-1:]
                enough[ready] = True
                oldest[ready] = received[history[:len(ready)]]
        valid = enough
    rows = pd.read_parquet(decisions, columns=["source_row"]).source_row.to_numpy(dtype=int) if decisions else slice(None)
    scoring_ts = labels.ts.to_numpy(dtype=np.int64)
    eligible = valid[rows]
    if age is not None:
        eligible &= scoring_ts - observed[rows] <= age * 1_000_000_000
    if "windowSeconds" in inputs:
        eligible &= scoring_ts - oldest[rows] <= inputs["windowSeconds"] * 1_000_000_000
    return eligible


def read_native(path):
    import msgspec
    import pyarrow.parquet as pq

    table = pq.read_table(path)
    frame = table.to_pandas()
    for name in json.loads((table.schema.metadata or {}).get(b"alphazonai.msgpack", b"[]")):
        frame[name] = frame[name].map(msgspec.msgpack.decode)
    return frame


def score(data, source, max_nan, evaluation_mode=None, inputs=None, window=None):
    if window is None:
        return score_snapshot(data, source, max_nan, evaluation_mode, inputs)
    start, end = int(window["startNs"]), int(window["endNs"])
    archive = data / "walk-forward"
    manifest = json.loads((archive / "manifest.json").read_text(encoding="utf8"))
    if end not in manifest["bounds"] or start >= end:
        raise ValueError("Unknown walk-forward window")
    cfg = manifest["cfg"]
    sample_start = start if start > cfg["start"] else None
    if end == manifest["bounds"][0]:
        return score_snapshot(data, source, max_nan, evaluation_mode, inputs, sample_start)

    # All candidates at an origin reuse one bounded prefix. The marker is
    # installed last so an interrupted write can be retried from the shards.
    current = archive / "current"
    marker = current / "end"
    with (archive / "current.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if not marker.exists() or marker.read_text() != str(end):
            marker.unlink(missing_ok=True)
            files = [data / "features.parquet", *(archive / f"{t}.parquet" for t in manifest["shards"] if t <= end)]
            frame = pd.concat((read_native(path) for path in files), ignore_index=True)
            stop = min(end, cfg["stop"])
            quotes = None
            if cfg["interval"] is not None and not cfg["is_quote"]:
                assets = frame.instrument.dropna().unique()
                quotes = pd.read_parquet(archive / "quotes.parquet", filters=[("ts", "<", stop)])
                quotes = quotes.loc[quotes.instrument.isin(assets)] if len(assets) > 1 else quotes.iloc[:0]
            write_snapshot(current, frame, quotes, stop, cfg)
            del frame, quotes
            marker.with_suffix(".tmp").write_text(str(end))
            marker.with_suffix(".tmp").replace(marker)
        return score_snapshot(current, source, max_nan, evaluation_mode, inputs, sample_start)


def score_snapshot(data, source, max_nan, evaluation_mode, inputs, start=None):
    decisions = data / "decisions.parquet" if evaluation_mode == "cross_sectional" else None
    labels = None
    decision_coverage = {}
    if evaluation_mode or inputs:
        labels = pd.read_parquet(data / ("decision_labels.parquet" if decisions else "labels.parquet"))
        if inputs and not labels.empty:
            labels["inputEligible"] = input_eligibility(data / "features.parquet", inputs, labels, decisions)
        sample = labels if start is None else labels.loc[labels.ts >= start]
        if decisions:
            decision_coverage = {"decisionRows":len(sample), "decisionLabelRows":int(sample.target.count()),
                                 **(labels.attrs if start is None else {})}
        estimate = evaluate(sample, max_nan=max_nan, evaluation_mode=evaluation_mode, inputs=inputs)
        if "failure" in estimate:
            estimate["coverage"].update(decision_coverage)
            return estimate
    try:
        tree = ast.parse(source)
    except SyntaxError as exc:
        where = f" at line {exc.lineno}, column {exc.offset}" if exc.lineno is not None else ""
        return {"failure":"FACTOR_INPUT", "detail":f"SyntaxError{where}: {exc.msg[:200]}"}
    except UnicodeEncodeError:
        return {"failure":"FACTOR_INPUT", "detail":"The submitted Python source contains invalid Unicode."}
    if not any(isinstance(n, ast.FunctionDef) and n.name=="factor" for n in tree.body):
        return {"failure":"FACTOR_ENTRY", "detail":"Define a top-level Python function named factor(df)."}
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr in {"bfill","backfill"}:
                return {"failure":"LOOKAHEAD", "detail":f"Line {node.lineno}: {node.func.attr}() fills earlier rows from future observations."}
            if node.func.attr in {"shift","diff","pct_change"} and any(isinstance(a,ast.UnaryOp) and isinstance(a.op,ast.USub) for a in [*node.args,*[k.value for k in node.keywords if k.arg=="periods"]]):
                return {"failure":"LOOKAHEAD", "detail":f"Line {node.lineno}: {node.func.attr}() with a negative lag reads future observations."}
    with tempfile.TemporaryDirectory(dir=data) as td:
        script=Path(td) / "source.py"
        script.write_text(source,encoding="utf8")
        try:
            p = _run_factor(script, data / "features.parquet", timeout=120, decisions=decisions)
        except subprocess.TimeoutExpired as exc:
            if b"ALPHA_FACTOR_READY" not in (exc.stderr or b"").splitlines():
                raise RuntimeError("QUANT_WORKER_FAILED") from exc
            return {"failure":"FACTOR_RUNTIME", "detail":f"The isolated factor checks exceeded the {exc.timeout}-second limit."}
        if p.returncode:
            return factor_failure(p, source)
        try:
            values = json.loads(p.stdout)
        except (ValueError, UnicodeDecodeError):
            return {"failure":"FACTOR_RUNTIME", "detail":"The factor worker produced invalid output. Return the factor without printing to stdout or exiting early."}
    # The isolated entry point returns values in its sorted (ts, instrument)
    # index order, not physical parquet row order. Align labels to that order.
    if labels is None:
        labels = pd.read_parquet(data / "labels.parquet")
    frame = labels.set_index(["ts","instrument"]).sort_index().reset_index()
    if isinstance(values, dict):
        flags = values.get("abstain")
        if not isinstance(flags, list) or len(flags) != len(frame) or not all(type(flag) is bool for flag in flags):
            return {"failure":"OUTPUT_ALIGNMENT", "detail":"Return one boolean abstain flag for every input row."}
        frame["abstain"] = flags
        values = values.get("values")
    if not isinstance(values,list) or len(values)!=len(frame):
        return {"failure":"OUTPUT_ALIGNMENT", "detail":f"Return one value per input observation ({len(frame)} values in order)."}
    if "abstain" in frame and any(flag and value is not None for flag, value in zip(flags, values)):
        return {"failure":"OUTPUT_ALIGNMENT", "detail":"Set the factor to NaN on rows marked abstain."}
    frame["factor"]=pd.to_numeric(pd.Series(values),errors="coerce")
    if start is not None:
        frame = frame.loc[frame.ts >= start]
    result = evaluate(frame, max_nan=max_nan, evaluation_mode=evaluation_mode, inputs=inputs)
    if decision_coverage:
        result["coverage"].update(decision_coverage)
    return result

if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("operation",choices=["prepare","score"])
    p.add_argument("path",type=lambda x:Path(x).resolve())
    args=p.parse_args()
    cfg=json.load(sys.stdin)
    if args.operation=="prepare":
        try:
            with redirect_stdout(sys.stderr):
                result=prepare(cfg["catalog"],cfg["start"],cfg["end"],cfg["horizon"],
                               cfg.get("data", cfg.get("barSpec")),args.path,cfg.get("targetField"),cfg.get("instrumentField"),
                               cfg.get("decisionIntervalSeconds"),cfg.get("maxQuoteAgeSeconds"),cfg.get("evaluationMode"),
                               cfg.get("walkForwardFolds", 0))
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
        usable_labels = result.get("decisionLabelRows") or (cfg.get("evaluationMode") != "cross_sectional" and result["labelRows"])
        if usable_labels and not sandbox_available():
            raise RuntimeError("SANDBOX_UNAVAILABLE")
    else:
        result=score(args.path,cfg["code"],cfg["nanLimit"],cfg.get("evaluationMode"),cfg.get("inputs"),cfg.get("window"))
    print(json.dumps(result, allow_nan=False))

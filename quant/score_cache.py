"""Short-lived, row-aligned scoring artifacts beside the snapshot that owns them."""
from contextlib import contextmanager
import fcntl
import hashlib
import json
import sys

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

from factor_plan import FACTOR_RUNTIME_VERSION, MODES


def label_file(mode):
    if mode not in MODES:
        raise ValueError("Specify time_series or cross_sectional")
    return "decision_labels.parquet" if mode == "cross_sectional" else "labels.parquet"


def cache_path(data, kind, mode, inputs, *settings):
    names = ["features.parquet", label_file(mode)]
    if mode == "cross_sectional":
        names.append("decisions.parquet")
    files = []
    for name in names:
        try:
            s = (data / name).stat()
            files.append((name, s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns))
        except FileNotFoundError:
            files.append((name, None))  # Let the scorer diagnose incomplete snapshots.
    runtime = (FACTOR_RUNTIME_VERSION, sys.version_info[:3], np.__version__, pd.__version__, pa.__version__)
    requirements = dict(inputs or {})
    if "fields" in requirements:
        requirements["fields"] = sorted(set(requirements["fields"]))
    key = json.dumps([runtime, mode, files, requirements, settings], sort_keys=True).encode()
    directory = data / "score-cache"
    directory.mkdir(exist_ok=True)
    return directory / f"{kind}-{hashlib.blake2s(key, digest_size=20).hexdigest()}.parquet"


@contextmanager
def locked_entry(path):
    if path.exists():
        yield path
        return
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield path


def cache_entry(data, kind, mode, inputs, *settings):
    return locked_entry(cache_path(data, kind, mode, inputs, *settings))


def save_entry(path, columns, result):
    table = pa.table(columns).replace_schema_metadata({b"result": json.dumps(result, allow_nan=False).encode()})
    temporary = path.with_suffix(".tmp")
    try:
        pq.write_table(table, temporary, compression="zstd", compression_level=1, use_dictionary=False)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def save_aligned_entry(path, instrument_columns, physical_columns, positions, result, checkpoint=None):
    """Write candidate signals in the original snapshot order without a full aligned copy."""
    if not (instrument_columns or physical_columns):
        return save_entry(path, {}, result)
    arrays = {**physical_columns, **instrument_columns}
    metadata = {b"result": json.dumps(result, allow_nan=False).encode()}
    schema = pa.schema([(name, pa.from_numpy_dtype(values.dtype)) for name, values in arrays.items()],
                       metadata=metadata)
    temporary = path.with_suffix(".tmp")
    try:
        with pq.ParquetWriter(temporary, schema, compression="zstd", compression_level=1,
                              use_dictionary=False) as writer:
            for start in range(0, len(positions), 131_072):
                if checkpoint is not None:
                    checkpoint()
                chunk = slice(start, start + 131_072)
                order = positions[chunk]
                columns = [pa.array(values[order] if name in instrument_columns else values[chunk])
                           for name, values in arrays.items()]
                writer.write_table(pa.Table.from_arrays(columns, schema=schema))
        if checkpoint is not None:
            checkpoint()
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def read_entry(path):
    parquet = pq.ParquetFile(path)
    return json.loads(parquet.schema_arrow.metadata[b"result"]), parquet

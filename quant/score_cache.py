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

from preflight import FACTOR_RUNTIME_VERSION


def label_file(mode):
    return "decision_labels.parquet" if mode == "cross_sectional" else "labels.parquet"


@contextmanager
def cache_entry(data, kind, mode, inputs, *settings):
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
    # An explicit empty field list still requests an eligibility mask.
    fields = inputs.get("fields", []) if isinstance(inputs, dict) and inputs else None
    if isinstance(fields, list) and all(isinstance(field, str) for field in fields):
        inputs = {**inputs, "fields": sorted(set(fields))}
        if inputs.get("minHistory") == 1:
            del inputs["minHistory"]
    key = json.dumps([runtime, mode, files, inputs or {}, settings], sort_keys=True).encode()
    directory = data / "score-cache"
    directory.mkdir(exist_ok=True)
    path = directory / f"{kind}-{hashlib.blake2s(key, digest_size=20).hexdigest()}.parquet"
    if path.exists():
        yield path
        return
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield path


def save_entry(path, columns, result):
    table = pa.table(columns).replace_schema_metadata({b"result": json.dumps(result, allow_nan=False).encode()})
    temporary = path.with_suffix(".tmp")
    try:
        pq.write_table(table, temporary, compression="zstd", compression_level=1, use_dictionary=False)
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def read_entry(path):
    parquet = pq.ParquetFile(path)
    return json.loads(parquet.schema_arrow.metadata[b"result"]), parquet

"""Project the snapshot once and visit complete native instrument histories."""
import json
from functools import lru_cache
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq

from factor import decode_native_fields
from preflight import block_eligibility, eligibility_columns


BATCH_ROWS = 65_536


def _aligned_batches(features, labels):
    """Pair physical rows even when the two Parquet files have different row groups."""
    native = label = None
    while True:
        if native is None or not len(native):
            native = next(features, None)
        if label is None or not len(label):
            label = next(labels, None)
        if native is None or label is None:
            if native is not None or label is not None:
                raise RuntimeError("QUANT_WORKER_FAILED: snapshot row counts differ")
            return
        size = min(len(native), len(label))
        if size:
            yield native.slice(0, size), label.slice(0, size)
        native, label = native.slice(size), label.slice(size)


def _instrument_slices(native, label, offset):
    # Ordinals remain in the snapshot's physical order, including duplicate receipts.
    arrays = [*native.columns, *label.columns, pa.array(np.arange(offset, offset + len(native), dtype=np.int64))]
    joined = pa.RecordBatch.from_arrays(arrays, names=[str(i) for i in range(len(arrays))])
    instrument = pc.dictionary_encode(native.column("instrument"))
    names = instrument.dictionary
    indices = instrument.indices
    if indices.null_count:
        indices = pc.fill_null(indices.cast(pa.int64()), len(names))
    codes = indices.to_numpy()
    order = np.argsort(codes, kind="stable")
    ordered = codes[order]
    bounds = np.r_[0, np.flatnonzero(ordered[1:] != ordered[:-1]) + 1, len(native)]
    if len(bounds) == 2:
        code = ordered[0]
        yield names[code].as_py() if code < len(names) else None, joined
        return
    sorted_rows = joined.take(order)
    # Visit instruments in their original encounter order even if the Parquet
    # dictionary was created by a writer that uses a different ordering.
    for index in np.argsort(order[bounds[:-1]]):
        start, end = bounds[index:index+2]
        code = ordered[start]
        name = names[code].as_py() if code < len(names) else None
        yield name, sorted_rows.slice(start, end - start)


def _partition(features, labels, native_names, label_names, scratch, checkpoint, diagnostics):
    total = features.metadata.num_rows
    if total != labels.metadata.num_rows:
        raise RuntimeError("QUANT_WORKER_FAILED: snapshot row counts differ")
    blocks = {}
    if not total:
        return blocks
    if diagnostics is not None:
        for key in ("decodedFeaturePasses", "decodedLabelPasses"):
            diagnostics[key] = diagnostics.get(key, 0) + 1
    native_rows = features.iter_batches(batch_size=BATCH_ROWS, columns=native_names, use_threads=False)
    label_rows = labels.iter_batches(batch_size=BATCH_ROWS, columns=label_names, use_threads=False)
    offset = 0
    for chunk, (native, label) in enumerate(_aligned_batches(native_rows, label_rows)):
        if checkpoint is not None:
            checkpoint()
        slices = _instrument_slices(native, label, offset)
        if total <= BATCH_ROWS:
            for name, part in slices:
                blocks.setdefault(name, []).append((len(part), part))
        else:
            # One uncompressed IPC file per input chunk bounds open descriptors,
            # even when thousands of instrument histories are interleaved.
            path = scratch / f"{chunk}.arrow"
            if diagnostics is not None:
                diagnostics["partitionFiles"] = chunk + 1
            first_name, first = next(slices)
            with pa.OSFile(str(path), "wb") as out, pa.ipc.new_file(out, first.schema) as writer:
                writer.write_batch(first)
                blocks.setdefault(first_name, []).append((len(first), (path, 0)))
                for record, (name, part) in enumerate(slices, 1):
                    writer.write_batch(part)
                    blocks.setdefault(name, []).append((len(part), (path, record)))
        offset += len(native)
    return blocks


def _worker_blocks(blocks, checkpoint):
    # Pack whole histories before reading spilled data. Oversized instruments run alone.
    pending = []
    rows = 0
    for parts in blocks.values():
        size = sum(count for count, _ in parts)
        if pending and rows + size > BATCH_ROWS:
            yield pending
            pending = []
            rows = 0
        if checkpoint is not None:
            checkpoint()
        pending.extend(part for _, part in parts)
        rows += size
    if pending:
        yield pending


def _read_chunk(location, reader):
    if isinstance(location, pa.RecordBatch):
        return location
    path, record = location
    return reader(path).get_batch(record)


def _block_frames(parts, native_names, native_metadata, label_schema, reader):
    block = pa.Table.from_batches([_read_chunk(part, reader) for part in parts])
    split = len(native_names)
    native = block.select(range(split)).rename_columns(native_names).replace_schema_metadata(native_metadata)
    labels = block.select(range(split, split + len(label_schema))).rename_columns(label_schema.names)
    # Native IDs and bar stream identifiers repeat on almost every row. Their
    # compact IPC dictionaries are a storage detail; preserve the label file's dtypes.
    labels = labels.cast(label_schema).to_pandas(use_threads=False)
    # pandas writes the label horizon under this key, including older snapshots
    # whose Arrow pandas schema doesn't carry DataFrame attributes itself.
    if label_schema.metadata and b"PANDAS_ATTRS" in label_schema.metadata:
        labels.attrs = json.loads(label_schema.metadata[b"PANDAS_ATTRS"])
    return block.column(-1).to_numpy(), decode_native_fields(native.to_pandas(use_threads=False), native_metadata), labels


def instrument_blocks(data, columns, scratch, *, checkpoint=None, diagnostics=None):
    """Yield original ordinals, native data and private labels for complete instruments."""
    columns = set(columns) | {"ts", "instrument", "bar_type"}
    feature_path = data / "features.parquet"
    available = pq.read_schema(feature_path).names
    grouped = [name for name in ("instrument", "bar_type") if name in available]
    label_path = data / "labels.parquet"
    label_schema = pq.read_schema(label_path)
    label_schema = pa.schema([f for f in label_schema if f.name in {"ts", "instrument", "bar_type", "target"}],
                             metadata=label_schema.metadata)
    label_ids = [f.name for f in label_schema if f.name in ("instrument", "bar_type")
                 and (pa.types.is_string(f.type) or pa.types.is_large_string(f.type))]
    with TemporaryDirectory(prefix="instruments-", dir=scratch) as temp:
        with (pq.ParquetFile(feature_path, read_dictionary=grouped) as features,
              pq.ParquetFile(label_path, read_dictionary=label_ids) as labels):
            native_schema = features.schema_arrow
            native_names = [name for name in native_schema.names if name in columns]
            blocks = _partition(features, labels, native_names, label_schema.names, Path(temp), checkpoint, diagnostics)
        # Each IPC chunk contains many instruments. Limit open readers per invocation.
        reader = lru_cache(maxsize=64)(pa.ipc.open_file)
        try:
            for parts in _worker_blocks(blocks, checkpoint):
                yield _block_frames(parts, native_names, native_schema.metadata, label_schema, reader)
        finally:
            if diagnostics is not None:
                diagnostics["partitionReaderOpens"] = reader.cache_info().misses
            reader.cache_clear()

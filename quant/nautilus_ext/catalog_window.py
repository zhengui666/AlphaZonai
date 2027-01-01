"""Build a replay-only catalog without later partitions, including mixed files."""
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil

import fcntl
from hashlib import sha256
import re
import tempfile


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
    # DailyCatalogNode reads exactly these native partitions. Only narrow
    # explicit streams when there is no separate engine catalog for history.
    from nautilus_trader.persistence.catalog.parquet import _parse_filename_timestamps
    from nautilus_trader.persistence.funcs import urisafe_identifier

    kinds = {"QuoteTick": ("quote_tick", "instrument_ids"), "Bar": ("bar", "bar_types")}
    names = {"quote_tick": set(), "bar": set()}
    if benchmark:
        # Reporting reads this separately after execution. It is not a signal subscription.
        names["bar"].add(urisafe_identifier(f'{benchmark["instrument_id"]}-1-DAY-LAST-EXTERNAL'))
    for selector in streams:
        kind = selector["data_cls"].split(":")[-1]
        if kind not in kinds:
            yield from data.rglob("*.parquet")
            return
        folder, field = kinds[kind]
        ids = selector.get(field)
        if not ids:
            names.pop(folder, None)  # Wildcards and bar prefixes stay with Nautilus.
        elif folder in names:
            names[folder].update(map(urisafe_identifier, ids))
    for folder in data.iterdir():
        if folder.name not in ("quote_tick", "bar"):
            yield from folder.rglob("*.parquet")
            continue
        for series in folder.iterdir():
            if folder.name in names and series.name not in names[folder.name]:
                continue
            for path in series.rglob("*.parquet"):
                bounds = _parse_filename_timestamps(str(path))
                if not bounds or bounds[0] < cutoff and bounds[1] >= first:
                    yield path


def populate_catalog(root, target, end, *, start=None, streams=None, benchmark=None):
    """Populate a fresh directory before releasing the worker's request."""
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq

    # Keep earlier bars for historical requests. Only dated time series and
    # native instrument definitions are visible in portfolio research.
    cutoff = int(end.timestamp()) * 1_000_000_000
    first = int(start.timestamp()) * 1_000_000_000 if start else 0
    for source in _partitions(root / 'data', first, cutoff, streams, benchmark):
        dest = target / source.relative_to(root)
        reader = pq.ParquetFile(source)
        if 'ts_init' not in reader.schema.names:
            raise ValueError("Unknown catalog time schema")
        index = reader.schema.names.index('ts_init')
        groups = [reader.metadata.row_group(i).column(index).statistics for i in range(reader.num_row_groups)]
        if groups and all(s and s.has_min_max for s in groups):
            if all(s.min >= cutoff for s in groups):
                continue
            if all(s.max < cutoff for s in groups):
                _copy(source, dest)
                continue
        writer = None
        try:
            # Mixed partitions may contain entire later sessions. Avoid decoding
            # those groups, retaining the row-level filter for all unknown bounds.
            eligible = [i for i, stats in enumerate(groups)
                        if not (stats and stats.has_min_max and stats.min >= cutoff)]
            for batch in reader.iter_batches(row_groups=eligible):
                time = batch.column('ts_init')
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

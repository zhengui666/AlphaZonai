"""Build a replay-only catalog without later partitions, including mixed files."""
from datetime import datetime, timezone
import os
from pathlib import Path
import shutil

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq


def _copy(source, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.link(source, dest)
    except OSError:
        shutil.copyfile(source, dest)


def visible_catalog(root: Path, target: Path, end: datetime):
    # Keep earlier bars for historical requests. Only dated time series and
    # native instrument definitions are visible in portfolio research.
    cutoff = int(end.timestamp()) * 1_000_000_000
    target.mkdir()
    for source in (root / 'data').rglob('*.parquet'):
        dest = target / source.relative_to(root)
        reader = pq.ParquetFile(source)
        schema = reader.schema_arrow
        if 'ts_init' not in schema.names:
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
            for batch in reader.iter_batches():
                time = batch.column('ts_init')
                filtered = batch.filter(pc.less(time, pa.scalar(cutoff, type=time.type)))
                if filtered.num_rows:
                    if writer is None:
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        writer = pq.ParquetWriter(dest, schema)
                    writer.write_batch(filtered)
        finally:
            if writer:
                writer.close()
    for source in (root / 'option_trades').glob('*.parquet'):
        if datetime.strptime(source.stem,'%Y-%m-%d').replace(tzinfo=timezone.utc) < end:
            _copy(source, target / 'option_trades' / source.name)
    return target

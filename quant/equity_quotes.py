"""Import native Equity and QuoteTick files into a separate whole-share catalog."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import FIXED_PRECISION
from nautilus_trader.persistence.catalog import ParquetDataCatalog


def copy_quotes(path, destination, identifier, previous_end):
    if destination.exists():
        raise ValueError(f"Duplicate quote filename for {identifier}: {path.name}")
    with pq.ParquetFile(path) as quotes:
        schema = quotes.schema_arrow
        if schema.metadata[b"instrument_id"].decode() != identifier:
            raise ValueError(f"Expected {identifier} in {path}")
        schema = schema.with_metadata({**schema.metadata, b"size_precision": b"0"})
        end = previous_end
        with pq.ParquetWriter(destination, schema, compression="zstd") as writer:
            for batch in quotes.iter_batches(use_threads=False):
                bounds = pc.min_max(batch.column("ts_init"))
                if bounds["min"].as_py() <= previous_end:
                    raise ValueError(f"Overlapping quote partitions for {identifier}: {path}")
                end = max(end, bounds["max"].as_py())
                for side in ("bid_size", "ask_size"):
                    # Nautilus stores 128-bit quantities at a fixed scale. A safe cast rejects any remainder.
                    values = batch.column(side).view(pa.decimal128(38, FIXED_PRECISION))
                    try:
                        values.cast(pa.decimal128(38, 0))
                    except pa.ArrowInvalid as exc:
                        raise ValueError(f"Fractional {side} in {path}") from exc
                writer.write_batch(batch)
        if end == previous_end:
            raise ValueError(f"Empty quote partition: {path}")
        return quotes.metadata.num_rows, end


def import_equity_quotes(source, output, quote_root=None):
    source, output = source.resolve(), output.resolve()
    if output.exists() or source in output.parents or (quote_root and quote_root.resolve() in output.parents):
        raise ValueError("Choose a new output catalog outside the source")
    catalog = ParquetDataCatalog(str(source))
    instruments = {str(item.id) for item in catalog.instruments(Equity)}
    if not instruments:
        raise ValueError("No Equity instruments in source catalog")
    partitions = defaultdict(list)
    if quote_root:
        for path in quote_root.rglob("data/quote_tick/*/*.parquet"):
            partitions[path.parent.name].append(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    with TemporaryDirectory(dir=output.parent) as work:
        target = Path(work) / "catalog"
        shutil.copytree(source / "data/equity", target / "data/equity")
        for identifier in sorted(instruments):
            directory = Path(catalog._make_path(QuoteTick, identifier))
            files = partitions[directory.name] if quote_root else list(directory.glob("*.parquet"))
            if not files:
                raise ValueError(f"No quotes for {identifier}")
            destination = target / directory.relative_to(source)
            destination.mkdir(parents=True)
            previous_end = -1
            for path in sorted(files, key=lambda f: f.name):
                count, previous_end = copy_quotes(path, destination / path.name, identifier, previous_end)
                rows += count
        target.rename(output)
    return {"instruments": len(instruments), "quotes": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-catalog", type=Path, required=True)
    parser.add_argument("--quote-root", type=Path, help="Read partitioned QuoteTick catalogs under this directory")
    parser.add_argument("--output-catalog", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(import_equity_quotes(args.source_catalog, args.output_catalog, args.quote_root)))

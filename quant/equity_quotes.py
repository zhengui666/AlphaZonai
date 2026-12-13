"""Import native Equity and QuoteTick files into a separate whole-share catalog."""
import argparse
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

import pyarrow as pa
import pyarrow.parquet as pq
from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import FIXED_PRECISION
from nautilus_trader.persistence.catalog import ParquetDataCatalog


def copy_quotes(path, destination, identifier):
    with pq.ParquetFile(path) as quotes:
        schema = quotes.schema_arrow
        if schema.metadata[b"instrument_id"].decode() != identifier:
            raise ValueError(f"Expected {identifier} in {path}")
        schema = schema.with_metadata({**schema.metadata, b"size_precision": b"0"})
        with pq.ParquetWriter(destination, schema, compression="zstd") as writer:
            for batch in quotes.iter_batches():
                for side in ("bid_size", "ask_size"):
                    # Nautilus stores 128-bit quantities at a fixed scale. A safe cast rejects any remainder.
                    values = batch.column(side).view(pa.decimal128(38, FIXED_PRECISION))
                    try:
                        values.cast(pa.decimal128(38, 0))
                    except pa.ArrowInvalid as exc:
                        raise ValueError(f"Fractional {side} in {path}") from exc
                writer.write_batch(batch)
        return quotes.metadata.num_rows


def import_equity_quotes(source, output):
    source, output = source.resolve(), output.resolve()
    if output.exists() or source in output.parents:
        raise ValueError("Choose a new output catalog outside the source")
    catalog = ParquetDataCatalog(str(source))
    instruments = {str(item.id) for item in catalog.instruments(Equity)}
    if not instruments:
        raise ValueError("No Equity instruments in source catalog")
    output.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    with TemporaryDirectory(dir=output.parent) as work:
        target = Path(work) / "catalog"
        shutil.copytree(source / "data/equity", target / "data/equity")
        for identifier in sorted(instruments):
            directory = Path(catalog._make_path(QuoteTick, identifier))
            files = sorted(directory.glob("*.parquet"))
            if not files:
                raise ValueError(f"No quotes for {identifier}")
            destination = target / directory.relative_to(source)
            destination.mkdir(parents=True)
            for path in files:
                rows += copy_quotes(path, destination / path.name, identifier)
        target.rename(output)
    return {"instruments": len(instruments), "quotes": rows}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-catalog", type=Path, required=True)
    parser.add_argument("--output-catalog", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(import_equity_quotes(args.source_catalog, args.output_catalog)))

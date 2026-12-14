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
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.instruments import Equity
from nautilus_trader.model.objects import Currency, FIXED_PRECISION, Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog


def sip_size_unit(path, units, metadata):
    reports = path.parents[3] / "sip-quote-snapshots"
    if not reports.is_dir():
        # Rejoined Equity partitions carry their original unit in the Parquet schema.
        tag = metadata.get(b"sip_source_size_unit")
        if tag is None:
            return None
        if tag not in (b"round_lots", b"shares"):
            raise ValueError(f"Invalid SIP quote units: {path}")
        return units.setdefault(tag, tag.decode())
    report = reports / (path.name[:7] + ".json")
    if report not in units:
        receipt = json.loads(report.read_bytes())
        if receipt["month"] != report.stem or receipt["size_unit"] not in ("round_lots", "shares"):
            raise ValueError(f"Invalid SIP quote units: {report}")
        units[report] = receipt["size_unit"]
    return units[report]


def copy_quotes(path, destination, identifier, previous_end, units, one_share_per_lot):
    if destination.exists():
        raise ValueError(f"Duplicate quote filename for {identifier}: {path.name}")
    with pq.ParquetFile(path) as quotes:
        schema = quotes.schema_arrow
        if schema.metadata[b"instrument_id"].decode() != identifier:
            raise ValueError(f"Expected {identifier} in {path}")
        size_unit = sip_size_unit(path, units, schema.metadata)
        if size_unit == "round_lots" and not one_share_per_lot:
            raise ValueError(f"SIP round lots are not shares: {path}. For a depth sensitivity only, use --one-share-per-lot")
        metadata = {**schema.metadata, b"size_precision": b"0"}
        if size_unit:
            metadata[b"sip_source_size_unit"] = size_unit.encode()
            if size_unit == "round_lots":
                metadata[b"assumed_shares_per_round_lot"] = b"1"
        schema = schema.with_metadata(metadata)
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
        return quotes.metadata.num_rows, end, int(schema.metadata[b"price_precision"])


def import_equity_quotes(source, output, quote_root=None, *, assume_equities=None, one_share_per_lot=False):
    source, output = source.resolve(), output.resolve()
    if output.exists() or source in output.parents or (quote_root and quote_root.resolve() in output.parents):
        raise ValueError("Choose a new output catalog outside the source")
    catalog = ParquetDataCatalog(str(source))
    instruments = {str(item.id) for item in catalog.instruments(Equity)}
    if assume_equities is not None:
        if instruments or quote_root:
            raise ValueError("Assumed equities require a quote-only source without a separate quote root")
        currency = Currency.from_str(assume_equities, strict=True)
        if currency is None:
            raise ValueError(f"Unknown currency: {assume_equities}")
        instruments = {p.parent.name for p in source.glob("data/quote_tick/*/*.parquet")}
        if not instruments:
            raise ValueError("No QuoteTick files in source catalog")
    if not instruments:
        raise ValueError("No Equity instruments in source catalog")
    partitions = defaultdict(list)
    if quote_root:
        for path in quote_root.rglob("data/quote_tick/*/*.parquet"):
            partitions[path.parent.name].append(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    units = {}
    with TemporaryDirectory(dir=output.parent) as work:
        target = Path(work) / "catalog"
        if assume_equities is None:
            shutil.copytree(source / "data/equity", target / "data/equity")
        definitions = []
        for identifier in sorted(instruments):
            directory = Path(catalog._make_path(QuoteTick, identifier))
            files = partitions[directory.name] if quote_root else list(directory.glob("*.parquet"))
            if not files:
                raise ValueError(f"No quotes for {identifier}")
            destination = target / directory.relative_to(source)
            destination.mkdir(parents=True)
            previous_end = -1
            precision = None
            for path in sorted(files, key=lambda f: f.name):
                count, previous_end, digits = copy_quotes(
                    path, destination / path.name, identifier, previous_end, units, one_share_per_lot)
                rows += count
                if assume_equities is not None and precision is not None and precision != digits:
                    raise ValueError(f"Inconsistent price precision for {identifier}")
                precision = digits
            if assume_equities is not None:
                key = InstrumentId.from_str(identifier)
                # Represent stored prices exactly. This is not a historical exchange tick rule.
                tick = Price.from_raw(10 ** (FIXED_PRECISION - precision), precision)
                definitions.append(Equity(key, key.symbol, currency, precision, tick,
                                          Quantity.from_int(1), 0, 0, info={"source": "assumed_from_quotes"}))
        if definitions:
            ParquetDataCatalog(str(target)).write_data(definitions)
        if units:
            sizes = {"sourceUnits": sorted(set(units.values())), "outputUnit": "shares"}
            if "round_lots" in sizes["sourceUnits"]:
                sizes["assumedSharesPerRoundLot"] = 1
            (target / "sip-quote-units.json").write_text(json.dumps(sizes))
        target.rename(output)
    result = {"instruments": len(instruments), "quotes": rows}
    if units:
        result["sipQuoteUnits"] = sizes
    if definitions:
        result["assumedEquityCurrency"] = currency.code
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-catalog", type=Path, required=True)
    parser.add_argument("--quote-root", type=Path, help="Read partitioned QuoteTick catalogs under this directory")
    parser.add_argument("--assume-equities", metavar="CURRENCY",
                        help="Research only. Treat a quote-only catalog as whole-share equities in this currency")
    parser.add_argument("--one-share-per-lot", action="store_true",
                        help="Depth sensitivity only. Count one share per historical SIP snapshot round lot")
    parser.add_argument("--output-catalog", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(import_equity_quotes(args.source_catalog, args.output_catalog, args.quote_root,
                                         assume_equities=args.assume_equities, one_share_per_lot=args.one_share_per_lot)))

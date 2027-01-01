"""Import native Equity and QuoteTick files into a separate whole-share catalog."""
import argparse
from collections import defaultdict
import csv
from datetime import date
from itertools import chain
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
from nautilus_trader.model import Currency, Equity, FIXED_PRECISION, InstrumentId, Price, Quantity, QuoteTick
from nautilus_trader.persistence import ParquetDataCatalog

from nautilus_ext.catalog_window import TAPE, _stamp, native_batch, parquet_files, read_instruments


def partition_name(start, end):
    return f"{_stamp(start)}_{_stamp(end)}.parquet"


def native_table(reader):
    return pa.Table.from_batches(native_batch(b) for b in reader.iter_batches(use_threads=False))


def read_lot_sizes(path):
    lots = defaultdict(dict)
    with path.open(newline="") as stream:
        reader = csv.DictReader(stream)
        if not {"date", "instrument_id", "shares_per_lot"}.issubset(reader.fieldnames or []):
            raise ValueError("Expected a date,instrument_id,shares_per_lot CSV")
        for row in reader:
            day, key, size = date.fromisoformat(row["date"]), row["instrument_id"], int(row["shares_per_lot"])
            month = lots[key, day.isoformat()[:7]]
            if size <= 0 or day in month:
                raise ValueError(f"Expected one positive lot size per date and instrument: {day} {key}")
            month[day] = dict(date=day, instrument_id=key, shares_per_lot=size, quotes=0)
    if not lots:
        raise ValueError("No dated lot sizes")
    return lots


LOT_COVERAGE = "sip-lot-coverage.csv"


def write_lot_coverage(target, records):
    requested = converted = 0
    with (target / LOT_COVERAGE).open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=["date", "instrument_id", "shares_per_lot", "quotes"])
        writer.writeheader()
        for row in records:
            writer.writerow(row)
            requested += 1
            converted += int(row["quotes"]) > 0
    return dict(coverageFile=LOT_COVERAGE, requestedSymbolDays=requested, convertedSymbolDays=converted)


def sip_size_unit(path, units, metadata):
    reports = path.parents[3] / "sip-quote-snapshots"
    if not reports.is_dir():
        reports = path.parents[3] / "sip-quote-ticks"
    if b"sip_output_size_unit" in metadata or not reports.is_dir():
        # A dated conversion already contains shares, even when its input was round lots.
        tag = metadata.get(b"sip_output_size_unit", metadata.get(b"sip_source_size_unit"))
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


def whole_sizes(column, side, path):
    # Nautilus stores 128-bit quantities at a fixed scale. A safe cast rejects any remainder.
    try:
        return column.view(pa.decimal128(38, FIXED_PRECISION)).cast(pa.decimal128(38, 0))
    except pa.ArrowInvalid as exc:
        raise ValueError(f"Fractional {side} in {path}") from exc


def convert_snapshot_days(quotes, path, directory, metadata, days, previous_end):
    # A symbol's SIP partition can cover several days in the same month.
    table = native_table(quotes)
    events = table["ts_event"].cast(pa.date32())
    # Nautilus merges partition metadata per instrument. Keep varying sizes in the dated coverage CSV.
    metadata.update({b"sip_output_size_unit": b"shares", b"sip_lot_conversion": b"dated"})
    count = 0
    for day, row in sorted(days.items()):
        part = table.filter(pc.equal(events, day))
        if not len(part):
            continue
        bounds = pc.min_max(part["ts_init"].cast(pa.int64()))
        start, end = bounds["min"].as_py(), bounds["max"].as_py()
        if start <= previous_end:
            raise ValueError(f"Overlapping quote partitions for {row['instrument_id']}: {path}")
        size = row["shares_per_lot"]
        for side in ("bid_size", "ask_size"):
            column = part[side].combine_chunks()
            lots = whole_sizes(column, side, path).cast(pa.int64())
            shares = pc.multiply_checked(lots, size).cast(pa.decimal128(38, FIXED_PRECISION))
            part = part.set_column(part.schema.get_field_index(side), part.schema.field(side), shares.view(column.type))
        with (directory / partition_name(start, end)).open("xb") as stream:
            pq.write_table(part.replace_schema_metadata(metadata), stream, compression="zstd")
        previous_end = end
        row["quotes"] += len(part)
        count += len(part)
    return count, previous_end, int(metadata[b"price_precision"])


def copy_quotes(path, destination, identifier, previous_end, units, one_share_per_lot, days=None):
    if destination.exists():
        raise ValueError(f"Duplicate quote filename for {identifier}: {path.name}")
    with pq.ParquetFile(path) as quotes:
        schema = quotes.schema_arrow
        if schema.metadata[b"instrument_id"].decode() != identifier:
            raise ValueError(f"Expected {identifier} in {path}")
        size_unit = sip_size_unit(path, units, schema.metadata)
        metadata = {**schema.metadata, b"size_precision": b"0", b"type_name": b"QuoteTick"}
        if size_unit:
            metadata.setdefault(b"sip_source_size_unit", size_unit.encode())
        if days is not None:
            if size_unit != "round_lots" or b"assumed_shares_per_round_lot" in metadata:
                raise ValueError(f"Dated lot sizes require original SIP round lots: {path}")
            return convert_snapshot_days(quotes, path, destination.parent, metadata, days, previous_end)
        if size_unit == "round_lots":
            if not one_share_per_lot:
                raise ValueError(f"SIP round lots are not shares: {path}. Supply --lot-sizes "
                                 "or use --one-share-per-lot for sensitivity only")
            metadata[b"assumed_shares_per_round_lot"] = b"1"
        batches = map(native_batch, quotes.iter_batches(use_threads=False))
        first = next(batches, None)
        if first is None:
            raise ValueError(f"Empty quote partition: {path}")
        end = previous_end
        with pq.ParquetWriter(destination, first.schema.with_metadata(metadata), compression="zstd") as writer:
            for batch in chain((first,), batches):
                bounds = pc.min_max(batch.column("ts_init").cast(pa.int64()))
                if bounds["min"].as_py() <= previous_end:
                    raise ValueError(f"Overlapping quote partitions for {identifier}: {path}")
                end = max(end, bounds["max"].as_py())
                for side in ("bid_size", "ask_size"):
                    whole_sizes(batch.column(side), side, path)
                writer.write_batch(batch)
        return quotes.metadata.num_rows, end, int(schema.metadata[b"price_precision"])


def import_equity_quotes(source, output, quote_root=None, *, assume_equities=None, one_share_per_lot=False,
                         lot_sizes=None):
    source, output = source.resolve(), output.resolve()
    if output.exists() or source in output.parents or (quote_root and quote_root.resolve() in output.parents):
        raise ValueError("Choose a new output catalog outside the source")
    if one_share_per_lot and lot_sizes is not None:
        raise ValueError("Choose either dated lot sizes or one-share sensitivity")
    lots = read_lot_sizes(lot_sizes) if lot_sizes is not None else {}
    requested = {key for key, _ in lots}
    equities = [inst for inst in read_instruments(source) if isinstance(inst, Equity)]
    instruments = {str(inst.id) for inst in equities}
    if assume_equities is not None:
        if instruments or quote_root:
            raise ValueError("Assumed equities require a quote-only source without a separate quote root")
        currency = Currency.from_str(assume_equities, strict=True)
        if currency is None:
            raise ValueError(f"Unknown currency: {assume_equities}")
        instruments = requested or {p.parent.name for kind in TAPE[QuoteTick] for p in source.glob(f"data/{kind}/*/*.parquet")}
        if not instruments:
            raise ValueError("No QuoteTick files in source catalog")
    if not instruments:
        raise ValueError("No Equity instruments in source catalog")
    if lots:
        instruments &= requested
    partitions = defaultdict(list)
    if quote_root:
        for kind in TAPE[QuoteTick]:
            for path in quote_root.rglob(f"data/{kind}/*/*.parquet"):
                if not lots or (path.parent.name, path.name[:7]) in lots:
                    partitions[path.parent.name].append(path)
    output.parent.mkdir(parents=True, exist_ok=True)
    rows = 0
    units = {}
    with TemporaryDirectory(dir=output.parent) as work:
        target = Path(work) / "catalog"
        definitions, covered_ids = [], set()
        for identifier in sorted(instruments):
            files = partitions[identifier] if quote_root else list(map(Path, parquet_files(source, QuoteTick, identifier)))
            if lots and not quote_root:
                files = [f for f in files if (identifier, f.name[:7]) in lots]
            if not files:
                if lots:
                    continue
                raise ValueError(f"No quotes for {identifier}")
            destination = target / "data/quotes" / files[0].parent.name
            destination.mkdir(parents=True)
            previous_end = -1
            precision = None
            for path in sorted(files, key=lambda f: f.name):
                count, previous_end, digits = copy_quotes(
                    path, destination / path.name, identifier, previous_end, units, one_share_per_lot,
                    lots.get((identifier, path.name[:7])))
                if not count:
                    continue
                rows += count
                if assume_equities is not None and precision is not None and precision != digits:
                    raise ValueError(f"Inconsistent price precision for {identifier}")
                precision = digits
            if precision is None:
                destination.rmdir()
                continue
            covered_ids.add(identifier)
            if assume_equities is not None:
                key = InstrumentId.from_str(identifier)
                # Represent stored prices exactly. This is not a historical exchange tick rule.
                tick = Price.from_raw(10 ** (FIXED_PRECISION - precision), precision)
                definitions.append(Equity(key, key.symbol, currency, precision, tick, 0, 0,
                                          lot_size=Quantity.from_int(1), info={"source": "assumed_from_quotes"}))
        if not covered_ids:
            raise ValueError("No matching dated SIP snapshots")
        ParquetDataCatalog(str(target)).write_instruments(
            definitions or [item for item in equities if str(item.id) in covered_ids])
        if units:
            sizes = {"sourceUnits": sorted(set(units.values())), "outputUnit": "shares"}
            if lots:
                records = (row for month in lots.values() for row in month.values())
                sizes.update(write_lot_coverage(target, records))
            elif "round_lots" in sizes["sourceUnits"]:
                sizes["assumedSharesPerRoundLot"] = 1
            (target / "sip-quote-units.json").write_text(json.dumps(sizes))
        target.rename(output)
    result = {"instruments": len(covered_ids), "quotes": rows}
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
    parser.add_argument("--lot-sizes", type=Path,
                        help="Select and convert raw SIP snapshots by UTC date,instrument_id,shares_per_lot CSV")
    parser.add_argument("--output-catalog", type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(import_equity_quotes(args.source_catalog, args.output_catalog, args.quote_root,
                                         assume_equities=args.assume_equities, one_share_per_lot=args.one_share_per_lot,
                                         lot_sizes=args.lot_sizes)))

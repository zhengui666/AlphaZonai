"""Separate reused US tickers in native SIP research catalogs by effective trading date."""
import argparse
from collections import Counter
import csv
from datetime import date, datetime, time
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import pyarrow.compute as pc
import pyarrow.parquet as pq
from nautilus_trader.model.data import Bar, QuoteTick
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.model.instruments import Equity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.persistence.catalog.parquet import _timestamps_to_filename

from equity_quotes import LOT_COVERAGE, sip_size_unit, write_lot_coverage
from sip_trade_bars import NY


def split_file(path, catalog, original, segments, spec, units):
    table = pq.read_table(path)
    info = table.schema.metadata
    if info[b"instrument_id"].decode() != original or (spec and info[b"bar_type"].decode() != original + spec):
        raise ValueError(f"Unexpected instrument in {path}")
    # SIP daily Bars put both clocks at midnight *after* the source session.
    # At exactly midnight the release still belongs to yesterday's issue.
    if not spec:
        unit = sip_size_unit(path, units, info)
        if unit:
            info.setdefault(b"sip_source_size_unit", unit.encode())
    offset = 1 if spec == "-1-DAY-LAST-EXTERNAL" else 0
    stamp = table["ts_event"]
    for (start, key), (end, _) in zip(segments, segments[1:] + [(None, None)]):
        mask = pc.greater_equal(stamp, start + offset) if start else None
        if end is not None:
            before = pc.less(stamp, end + offset)
            mask = before if mask is None else pc.and_(mask, before)
        part = table.filter(mask) if mask is not None else table
        if not len(part):
            continue
        meta = {**info, b"instrument_id": key.encode()}
        if spec:
            meta[b"bar_type"] = (key + spec).encode()
        folder = Path(catalog._make_path(Bar if spec else QuoteTick, key + spec))
        folder.mkdir(parents=True, exist_ok=True)
        ticks = part["ts_init"]
        target = folder / _timestamps_to_filename(ticks[0].as_py(), ticks[-1].as_py())
        with target.open("xb") as stream:
            pq.write_table(part.replace_schema_metadata(meta), stream, compression="zstd")
        yield key, len(part)


def split_catalog(source, output, breaks):
    """Emit only the requested histories. Keep the raw exchange symbol on technical equities."""
    source, output = source.resolve(), output.resolve()
    if output.exists() or source in output.parents or not breaks:
        raise ValueError("Supply dated breaks and a new catalog outside the source")
    output.parent.mkdir(parents=True, exist_ok=True)
    stocks = {str(x.id): x for x in ParquetDataCatalog(str(source)).instruments(Equity)}
    counts, mapping, units = Counter(), {}, {}
    with TemporaryDirectory(dir=output.parent) as work:
        dest = Path(work) / "catalog"
        main = ParquetDataCatalog(str(dest))
        for original, dates in breaks.items():
            key = InstrumentId.from_str(original)
            if not isinstance(dates, list) or not dates or dates != sorted(set(dates)):
                raise ValueError(f"Expected increasing effective dates for {key}")
            segments = [(0, original)]
            mapping[original] = {}
            for raw in dates:
                day = date.fromisoformat(raw)
                start = int(datetime.combine(day, time.min, NY).timestamp()) * 1_000_000_000
                alias = f"{key.symbol}_{day:%Y%m%d}.{key.venue}"
                if alias in stocks or alias in breaks:
                    raise ValueError(f"Existing instrument: {alias}")
                mapping[original][raw] = alias
                segments.append((start, alias))
            found = set()
            for root in (Path("."), Path("history")):
                if not (source / root / "data").is_dir():
                    continue
                src = ParquetDataCatalog(str(source / root))
                target = ParquetDataCatalog(str(dest / root))
                for spec in ("", "-1-MINUTE-LAST-EXTERNAL", "-1-DAY-LAST-EXTERNAL"):
                    directory = Path(src._make_path(Bar if spec else QuoteTick, original + spec))
                    for f in directory.glob("*.parquet"):
                        for name, rows in split_file(f, target, original, segments, spec, units):
                            counts[str(root / (spec.lstrip("-") or "QuoteTick"))] += rows
                            found.add(name)
            if not found:
                raise ValueError(f"No native SIP history for {original}")
            if original in stocks:
                stock = stocks[original]
                if (stock.info or {}).get("source") != "assumed_from_quotes":
                    raise ValueError(f"Cannot transfer actual instrument terms to a different issue: {original}")
                main.write_data([Equity.from_dict(dict(Equity.to_dict(stock), id=name)) for name in sorted(found)])
        source_units = source / "sip-quote-units.json"
        if source_units.exists():
            sizes = json.loads(source_units.read_bytes())
            if sizes.get("coverageFile") == LOT_COVERAGE:
                # These are original UTC-date requests. A New York issue break can fall within a UTC day.
                with (source / LOT_COVERAGE).open(newline="") as f:
                    rows = (r for r in csv.DictReader(f) if r["instrument_id"] in breaks)
                    sizes.update(write_lot_coverage(dest, rows))
            (dest / source_units.name).write_text(json.dumps(sizes))
        result = {"identifiers": mapping, "rows": counts}
        (dest / "sip-identity.json").write_text(json.dumps(result))
        dest.rename(output)
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-catalog", type=Path, required=True)
    parser.add_argument("--output-catalog", type=Path, required=True)
    parser.add_argument("--breaks", type=Path, required=True, help="JSON map of native IDs to effective US dates")
    args = parser.parse_args()
    print(json.dumps(split_catalog(args.source_catalog, args.output_catalog, json.loads(args.breaks.read_bytes()))))

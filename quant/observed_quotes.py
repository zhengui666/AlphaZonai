"""Convert complete historical Nautilus L2 snapshots to native top-of-book quotes."""
import argparse
from collections import Counter
import json
from hashlib import file_digest, sha256
from pathlib import Path
import shutil
import sys

import pandas as pd
from nautilus_trader.model.book import OrderBook
from nautilus_trader.model.data import OrderBookDelta, OrderBookDeltas, QuoteTick
from nautilus_trader.model.enums import BookAction, BookType, RecordFlag
from nautilus_trader.model.identifiers import InstrumentId
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.persistence.catalog.parquet import _parse_filename_timestamps

from bridge import backend_batches

NS = 1_000_000_000
SNAPSHOT = int(RecordFlag.F_SNAPSHOT)
LAST = int(RecordFlag.F_LAST)


def quotes_from_snapshots(deltas, instrument, *, summary=None):
    """Emit only after CLEAR through F_LAST; never infer continuity from a partial book."""
    if summary is None:
        summary = Counter()
    book = OrderBook(instrument, BookType.L2_MBP)
    pending = []
    previous = -1
    for delta in deltas:
        if delta.instrument_id != instrument or delta.ts_init < previous:
            raise ValueError("Expected a single receipt-ordered instrument")
        previous = delta.ts_init
        if delta.action == BookAction.CLEAR:
            if pending:
                summary["incomplete"] += 1
            pending = [delta] if delta.flags & SNAPSHOT else []
        elif pending:
            opening = pending[0]
            if (delta.ts_init, delta.ts_event, delta.sequence) != (opening.ts_init, opening.ts_event, opening.sequence) or not delta.flags & SNAPSHOT:
                pending = []
                summary["incomplete"] += 1
            else:
                pending.append(delta)
        if delta.flags & LAST and pending:
            book.apply_deltas(OrderBookDeltas(instrument, pending))
            pending = []
            bid, ask = book.best_bid_price(), book.best_ask_price()
            bid_size, ask_size = book.best_bid_size(), book.best_ask_size()
            if (bid is None or ask is None or bid <= 0 or ask < bid or
                    bid_size is None or ask_size is None or bid_size <= 0 or ask_size <= 0 or
                    delta.ts_event > delta.ts_init):
                summary["invalid_top"] += 1
                continue
            summary["quotes"] += 1
            yield QuoteTick(instrument, bid, ask, bid_size, ask_size, delta.ts_event, delta.ts_init)
    if pending:
        summary["incomplete"] += 1


def source_windows(catalog, identifier, start_ns, stop_ns, chunk_ns):
    # Index filenames once for this instrument. An ordinary catalog query
    # relists all book files per window; an explicit Rust session does not.
    directory = Path(catalog._make_path(OrderBookDelta, identifier))
    intervals = []
    for path in directory.glob("*.parquet"):
        lower, upper = _parse_filename_timestamps(path.name) or (start_ns, stop_ns - 1)
        if lower < stop_ns and upper >= start_ns:
            intervals.append((lower, upper, str(path)))
    intervals.sort()
    cursor = 0
    active = []
    for start in range(start_ns, stop_ns, chunk_ns):
        stop = min(start + chunk_ns, stop_ns)
        active = [row for row in active if row[1] >= start]
        while cursor < len(intervals) and intervals[cursor][0] < stop:
            if intervals[cursor][1] >= start:
                active.append(intervals[cursor])
            cursor += 1
        yield start, stop, [row[2] for row in active]


class ProvenanceUnknown(ValueError):
    """An observed book cannot be established from directory names or snapshot flags."""


def verified_import(catalog, record_path=None):
    root = Path(catalog.path).resolve()
    try:
        raw = (record_path or root / "observed-import.json").read_bytes()
        record = json.loads(raw)
        clocks = [record[k] for k in ("observedFromNs", "observedThroughNs", "importedAtNs")]
        if not all(isinstance(v, str) and v.isascii() and v.isdecimal() for v in clocks):
            raise ValueError
        first, last, imported = map(int, clocks)
        if (record["kind"] != "observed_l2" or not isinstance(record["snapshotSource"], str)
                or not record["snapshotSource"].strip() or not 0 <= first <= last <= imported
                or not isinstance(record["files"], dict) or not record["files"]):
            raise ValueError
    except (OSError, TypeError, ValueError, KeyError) as exc:
        raise ProvenanceUnknown("Missing or invalid observed snapshot import record") from exc
    verified = set()

    def verify(paths):
        for file in set(paths) - verified:
            try:
                path = Path(file).resolve()
                key = path.relative_to(root).as_posix()
                with path.open("rb") as source:
                    checksum = file_digest(source, "sha256").hexdigest()
            except (ValueError, OSError) as exc:
                raise ProvenanceUnknown("Could not verify the snapshot file") from exc
            if checksum != record["files"].get(key):
                raise ProvenanceUnknown("Snapshot file does not match the import record")
            verified.add(file)

    def observed(rows):
        for row in rows:
            if not first <= row.ts_event <= last or row.ts_init > imported:
                raise ProvenanceUnknown("Snapshot clocks fall outside the import record")
            yield row

    return sha256(raw).hexdigest(), verify, observed


def export_quotes(source, output, instruments, start_ns, stop_ns, chunk_seconds=3600,
                  *, before_write=None, on_instrument=None, record_path=None):
    """Read one instrument/window at a time; output is not written for empty windows."""
    if start_ns < 0 or stop_ns <= start_ns or chunk_seconds < 1:
        raise ValueError("Expected a positive chunk size and a nonempty UTC date range")
    record_hash, verify, observed = verified_import(source, record_path)
    provenance = Path(output.path) / "quote-import.sha256"
    if provenance.exists():
        if provenance.read_text().strip() != record_hash:
            raise ProvenanceUnknown("Output quotes refer to a different source import")
    elif any(Path(output._make_path(QuoteTick)).rglob("*.parquet")):
        raise ProvenanceUnknown("Existing quotes have no source import record")
    chunk_ns = chunk_seconds * NS
    totals = {}
    for identifier in instruments:
        instrument = InstrumentId.from_str(identifier)
        initial = [pair for pair in output.get_intervals(QuoteTick, identifier)
                   if pair[0] < stop_ns and pair[1] >= start_ns]
        stats = Counter()
        for start, stop, files in source_windows(source, identifier, start_ns, stop_ns, chunk_ns):
            verify(files)
            overlaps = [(a, b) for a, b in initial if a < stop and b >= start]
            if overlaps:
                if any(a <= start and b >= stop - 1 for a, b in overlaps):
                    stats["existing_windows"] += 1
                    continue
                raise ValueError(f"Partial quote overlap for {identifier} at [{start}, {stop}); use a separate output catalog")
            if not files:
                stats["empty_windows"] += 1
                continue
            session = source.backend_session(OrderBookDelta, start=start, end=stop - 1, files=files)
            batches = backend_batches(session)
            rows = (row for batch in batches for row in batch if start <= row.ts_init < stop)
            quotes = list(quotes_from_snapshots(observed(rows), instrument, summary=stats))
            if quotes:
                if before_write:
                    before_write()
                if not provenance.exists():
                    provenance.parent.mkdir(parents=True, exist_ok=True)
                    provenance.write_text(record_hash + "\n")
                output.write_data(quotes, start=start, end=stop - 1)
                stats["written_windows"] += 1
            else:
                stats["empty_windows"] += 1
        totals[identifier] = dict(stats)
        if on_instrument:
            on_instrument(identifier, totals[identifier])
    return totals


def utc_ns(value):
    timestamp = pd.Timestamp(value)
    return (timestamp.tz_localize("UTC") if timestamp.tzinfo is None else timestamp.tz_convert("UTC")).value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--observed-catalog", type=Path, required=True,
                        help="A local Nautilus catalog containing only observed snapshots; never point at estimated layers.")
    parser.add_argument("--import-record", type=Path, help="Trusted observed-import.json from the catalog importer.")
    parser.add_argument("--output-catalog", type=Path, required=True,
                        help="A separate local Nautilus catalog for the derived QuoteTick files.")
    parser.add_argument("--instrument", action="append", required=True)
    parser.add_argument("--start", type=utc_ns, required=True, help="UTC, inclusive.")
    parser.add_argument("--end-exclusive", type=utc_ns, required=True, help="UTC, exclusive.")
    parser.add_argument("--chunk-seconds", type=int, default=3600)
    parser.add_argument("--min-free-gib", type=int, default=0, help="Stop writing below this free-space floor.")
    parser.add_argument("--progress", action="store_true", help="Print a JSON progress line per completed instrument to stderr.")
    args = parser.parse_args()
    source, target = args.observed_catalog.resolve(), args.output_catalog.resolve()
    if not source.is_dir() or not (source / "data" / "order_book_deltas").is_dir():
        parser.error("The input must be a local Nautilus OrderBookDelta catalog.")
    if source == target:
        parser.error("The source and output catalogs must be separate.")
    if args.min_free_gib < 0:
        parser.error("The free-space floor must be non-negative.")
    target.mkdir(parents=True, exist_ok=True)

    def check_space():
        if shutil.disk_usage(target).free < (args.min_free_gib << 30):
            raise OSError("Insufficient free disk space to continue deriving quotes")

    def progress(instrument, counts):
        print(json.dumps({"instrument": instrument, **counts}), file=sys.stderr, flush=True)

    check_space()
    try:
        result = export_quotes(ParquetDataCatalog.from_uri(str(source)), ParquetDataCatalog.from_uri(str(target)),
                               list(dict.fromkeys(args.instrument)), args.start, args.end_exclusive, args.chunk_seconds,
                               before_write=check_space, on_instrument=progress if args.progress else None,
                               record_path=args.import_record)
    except ProvenanceUnknown as exc:
        parser.exit(2, json.dumps({"provenance": "unknown", "reason": str(exc)}) + "\n")
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()

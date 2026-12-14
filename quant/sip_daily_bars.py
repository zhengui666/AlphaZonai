"""Import completed raw SIP daily OHLCV blocks at the following New York midnight."""
import argparse
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta
from decimal import Decimal
import gzip
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog

from sip_trade_bars import DECODE, NY


def read_block(path, year, symbols, start, end, days, selected):
    if str(path.stat().st_size) != path.with_suffix(".done").read_text().strip():
        raise ValueError(f"Incomplete daily block: {path}")
    empty = 0
    kinds = {s: BarType.from_str(f"{s}.SIP-1-DAY-LAST-EXTERNAL") for s in symbols}
    grouped, previous = defaultdict(list), {}
    with gzip.open(path, "rb") as stream:
        for line in stream:
            symbol, row = DECODE(line)
            stamp = datetime.fromisoformat(row["t"])
            local = stamp.astimezone(NY)
            day = local.date()
            if (symbol not in kinds or not stamp.tzinfo or local.time() != time.min
                    or day.year != year or day <= previous.get(symbol, date.min)):
                raise ValueError(f"Unexpected symbol or daily timestamp in {path}")
            previous[symbol] = day
            if symbol not in selected or not start <= day < end:
                continue
            volume = row["v"]
            if volume == 0 and row["n"] == 0:
                empty += 1
                continue
            prices = [row[k] for k in "ohlc"]
            if (volume <= 0 or int(volume) != volume or min(prices) <= 0 or
                    any(isinstance(x, Decimal) and x.as_tuple().exponent < -8 for x in prices)):
                raise ValueError(f"Unsupported daily OHLCV for {symbol} on {day}")
            # The source labels the beginning of the day, before its OHLCV is known.
            close = int((local + timedelta(days=1)).timestamp()) * 1_000_000_000
            grouped[symbol].append(Bar(kinds[symbol], *(Price.from_str(f"{x:.8f}") for x in prices),
                                       Quantity.from_int(int(volume)), close, close))
            days[day.isoformat()] += 1
    return grouped, empty


def import_daily(input_dirs, output_catalog, start, end, block_size=30, symbols_file=None):
    """Bounds apply to the source's New York dates, end exclusive."""
    output = output_catalog.resolve()
    if end <= start or not input_dirs:
        raise ValueError("Choose an input and a nonempty date range")
    if block_size < 1:
        raise ValueError("Expected a positive request block size")
    wanted = json.loads(symbols_file.read_bytes()) if symbols_file else None
    if symbols_file and (not isinstance(wanted, list) or not wanted or not all(isinstance(s, str) for s in wanted)):
        raise ValueError("Expected a nonempty JSON array of symbols")
    if output.exists() or any(root.resolve() in output.parents for root in input_dirs):
        raise ValueError("Choose a new catalog outside the inputs")
    output.parent.mkdir(parents=True, exist_ok=True)
    counts, days, requested = Counter(), Counter(), set()
    empty = blocks = 0
    with TemporaryDirectory(dir=output.parent) as tmp:
        target = Path(tmp) / "catalog"
        catalog = ParquetDataCatalog(str(target))
        for root in input_dirs:
            names = json.loads((root / "candidate-symbols.json").read_bytes())
            selected = set(names) if wanted is None else set(names).intersection(wanted)
            if (not names or not all(re.fullmatch(r"[A-Z][A-Z0-9.\-]*", n) for n in names)
                    or len(names) != len(set(names)) or requested.intersection(selected)):
                raise ValueError(f"Expected distinct SIP symbols in {root}")
            requested.update(selected)
            for year in range(start.year, (end - timedelta(days=1)).year + 1):
                for n, i in enumerate(range(0, len(names), block_size)):
                    path = root / f"{year}-{n:03d}.jsonl.gz"
                    grouped, excluded = read_block(path, year, names[i:i + block_size], start, end, days, selected)
                    blocks += 1
                    empty += excluded
                    for symbol, bars in grouped.items():
                        catalog.write_data(bars)
                        counts[symbol] += len(bars)
                if (root / f"{year}-{n+1:03d}.jsonl.gz").exists():
                    raise ValueError(f"Unexpected extra daily block in {root} for {year}. Check --block-size")
        if wanted is not None and requested != set(wanted):
            raise ValueError("Requested symbols missing from the source lists")
        if not counts:
            raise ValueError("No observed daily bars in the requested range")
        summary = dict(start=start.isoformat(), end_exclusive=end.isoformat(), blocks=blocks, block_size=block_size,
                       requested=len(requested), instruments=len(counts), bars=sum(counts.values()),
                       dates=len(days), empty_rows=empty, release="following midnight America/New_York")
        (target / "sip-daily-bars.json").write_text(json.dumps(dict(summary, symbols=counts, by_date=days)))
        target.rename(output)
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input-dir", dest="input_dirs", action="append", type=Path, required=True)
    parser.add_argument("--block-size", type=int, default=30, help="Number of requested names per source block")
    parser.add_argument("--symbols-file", type=Path, help="JSON array of symbols to include across input directories")
    parser.add_argument("--output-catalog", type=Path, required=True)
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    print(json.dumps(import_daily(**vars(parser.parse_args()))))

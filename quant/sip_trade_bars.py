"""Import historical SIP LAST bars, minute snapshots or full-resolution QuoteTicks."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ProcessPoolExecutor
from contextlib import nullcontext
from datetime import datetime, timezone
from decimal import Decimal
from functools import lru_cache
import gzip
import json
from multiprocessing import get_context
import os
from pathlib import Path
import re
from tempfile import TemporaryDirectory
from time import monotonic
from zoneinfo import ZoneInfo

import msgspec
from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.core import dt_to_unix_nanos
from nautilus_trader.data import DataEngineConfig
from nautilus_trader.execution import FixedFeeModel
from nautilus_trader.model import (AccountType, AggressorSide, AggregationSource, Bar, BarIntervalType,
                                   BarSpecification, BarType, Currency, Equity, InstrumentId, Money, OmsType,
                                   Price, Quantity, QuoteTick, TradeId, TradeTick)
from nautilus_trader.persistence import ParquetDataCatalog

from nautilus_ext.actor import Actor, check_callbacks


NY = ZoneInfo("America/New_York")
MINUTE = BarSpecification.from_str("1-MINUTE-LAST")
TICK_BATCH = 100_000
SCOPE = ("Observed SIP reports in regular hours. Tape A/B space or C @, alone or with F. "
         "Positive prices and whole shares, provider order, minute-end release. "
         "No correction lineage, observed arrival times, official consolidated bars or quote data.")
CONDITIONS = {t: ([m], [m, "F"], ["F", m]) for t, m in {"A": " ", "B": " ", "C": "@"}.items()}
EXCLUDED_UPDATES = {"reported": (), "original": ("corrected",), "revised": ("incorrect", "canceled")}
UPDATE_SCOPE = ("Eligible SIP trade update flags before exclusions, grouped by UTC source minute. "
                "Block row counts include unselected reports. No correction arrival clock.")
DECODE = msgspec.json.Decoder(float_hook=Decimal).decode
QUOTE_SCOPE = ("Last SIP update strictly before each observed minute end. Original event ns, "
               "minute-end publication. No carried quotes, arrival measurement or condition model. "
               "Raw feed sizes, not comparable across the November 2025 unit change.")
TICK_SCOPE = ("Regular-hours SIP updates including withdrawals and crossed books. "
              "A side without a price has zero size. Receipt equals event ns, not measured arrival. "
              "Raw feed sizes, not comparable across the November 2025 unit change.")


class QuoteTime(msgspec.Struct):
    t: str


QUOTE_TIME = msgspec.json.Decoder(QuoteTime).decode


def utc_minute(day, clock):
    local = datetime.fromisoformat(f"{day}T{clock}").replace(tzinfo=NY)
    return local.astimezone(timezone.utc).strftime("%Y%m%dT%H%M")


@lru_cache(maxsize=10000)
def endpoint(minute):
    return dt_to_unix_nanos(minute) + MINUTE.get_interval_ns()


def select_blocks(directory, sessions, block_rows=None):
    blocks = []
    for receipt in directory.glob("*.done.json"):
        name = receipt.name.removesuffix(".done.json")
        path = directory / (name + ".jsonl.gz")
        info = json.loads(receipt.read_bytes())
        if info["feed"] != "sip" or info["asof"] != "-" or not path.is_file():
            continue
        if path.stat().st_size != info["bytes"]:
            raise ValueError(f"Trade file length mismatch: {path}")
        left, right = name.split("-")
        blocks.append((left, right, path, info))
        if block_rows is not None:
            block_rows[path] = sum(info["rows_by_day"].values())
    selected = defaultdict(dict)
    missing = []
    for day, (start, end) in sessions.items():
        cursor, parts = start, []
        # A whole-month download may coexist with earlier split downloads.
        while cursor < end:
            options = (b for b in blocks if b[0] <= cursor < b[1] and day in b[3]["sessions"])
            block = max(options, key=lambda b: b[1], default=None)
            if block is None:
                missing.append(day)
                break
            _, right, path, info = block
            parts.append((path, cursor, min(right, end), info["rows_by_day"].get(day, 0)))
            cursor = right
        else:
            for path, left, right, expected in parts:
                selected[path][day] = (left, right, expected)
    return selected, missing


def update_lines(stream, path, expected):
    # The exporter writes literal JSON keys. Finish each chunk's last line before searching.
    rows = 0
    while chunk := stream.read(1 << 20):
        if not chunk.endswith(b"\n"):
            chunk += stream.readline()
        rows += chunk.count(b"\n") + int(not chunk.endswith(b"\n"))
        cursor = 0
        while (key := chunk.find(b'"u"', cursor)) >= 0:
            start = chunk.rfind(b"\n", 0, key) + 1
            end = chunk.find(b"\n", key)
            if end < 0:
                end = len(chunk)
            yield chunk[start:end]
            cursor = end + 1
    if rows != expected:
        raise ValueError(f"Block report counts disagree with receipt: {path}")


def timestamp_ns(stamp, end):
    time = re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:([0-5]\d)(?:\.(\d{1,9}))?Z", stamp)
    if not time:
        raise ValueError(f"Invalid UTC report timestamp: {stamp}")
    return end - (60 - int(time[1])) * 1_000_000_000 + int((time[2] or "").ljust(9, "0"))


class _MinuteBars(Actor):
    def __init__(self, instrument_id):
        super().__init__()
        self.kind = BarType(instrument_id, MINUTE)
        self.bars = []

    def on_start(self):
        self.subscribe_bars(BarType(self.kind.instrument_id, MINUTE, AggregationSource.INTERNAL))

    def on_bar(self, bar):
        self.bars.append(Bar(self.kind, bar.open, bar.high, bar.low, bar.close,
                             bar.volume, bar.ts_event, bar.ts_init))


def build_minutes(trades, end):
    """Nautilus 2 exposes the time-bar builder through internal subscriptions."""
    key = trades[0].instrument_id
    usd = Currency.from_str("USD")
    actor = _MinuteBars(key)
    config = DataEngineConfig(time_bars_build_with_no_updates=False, time_bars_timestamp_on_close=True,
                              time_bars_interval_type=BarIntervalType.RIGHT_OPEN)
    engine = BacktestEngine(BacktestEngineConfig(data_engine=config, bypass_logging=True, run_analysis=False))
    try:
        # A venue registers the instrument for aggregation. No strategy or orders.
        zero = Money.from_str("0 USD")
        engine.add_venue(key.venue, OmsType.NETTING, AccountType.CASH, [zero], usd,
                         fee_model=FixedFeeModel(zero), bar_execution=False, trade_execution=False)
        engine.add_instrument(Equity(key, key.symbol, usd, 8, Price.from_str("0.00000001"),
                                     0, 0, lot_size=Quantity.from_int(1)))
        engine.add_actor(actor)
        engine.add_data(trades)
        engine.run(start=trades[0].ts_event, end=end)
    finally:
        engine.dispose()
        check_callbacks()
    return actor.bars


def quote_tick(identifier, minute, row, *, snapshot):
    bid, ask, bid_size, ask_size = row["bp"], row["ap"], row["bs"], row["as"]
    if snapshot and (not 0 < bid <= ask or min(bid_size, ask_size) <= 0):
        return None
    # A zero-size side removes that ladder in the native L1 book.
    if bid <= 0:
        bid_size = 0
    if ask <= 0:
        ask_size = 0
    if int(bid_size) != bid_size or int(ask_size) != ask_size or any(
            isinstance(x, Decimal) and x.as_tuple().exponent < -8 for x in (bid, ask)):
        raise ValueError(f"Unsupported quote precision at {row['t']}")
    end = endpoint(minute)
    event = timestamp_ns(row["t"], end)
    return QuoteTick(identifier, Price.from_str(f"{bid:.8f}"), Price.from_str(f"{ask:.8f}"),
                     Quantity.from_int(int(bid_size)), Quantity.from_int(int(ask_size)), event, end if snapshot else event)


def import_symbol(task):
    source, destination, symbol, sessions, quotes, trade_updates = task
    audit = destination is None
    block_rows = {} if audit else None
    blocks, missing = select_blocks(source / symbol / ("quotes" if quotes else "trades"), sessions, block_rows)
    raw = accepted = withdrawn_or_crossed = 0
    updates = Counter()
    exclude = EXCLUDED_UPDATES[trade_updates]
    key = InstrumentId.from_str(f"{symbol}.SIP")
    minutes = {}
    ticks, bars = [], []
    last_end = None
    if quotes:
        catalog = ParquetDataCatalog(str(destination))
    populated = set()
    for path, windows in sorted(blocks.items()):
        counts = Counter()
        previous = ""
        prior_minute = None
        with gzip.open(path, "rb") as stream:
            lines = update_lines(stream, path, block_rows[path]) if audit else stream
            for line in lines:
                if quotes == "snapshots":
                    stamp = QUOTE_TIME(line).t
                else:
                    row = DECODE(line)
                    stamp = row["t"]
                day = stamp[:10]
                if day not in windows:
                    continue
                counts[day] += 1
                left, right, _ = windows[day]
                if stamp[:16] != prior_minute:
                    prior_minute = stamp[:16]
                    minute = prior_minute.replace("-", "").replace(":", "")
                if not left <= minute < right:
                    continue
                raw += 1
                if not quotes and row.get("c") not in CONDITIONS.get(row["z"], ()):
                    continue
                clock = stamp[:19] + stamp[20:-1].ljust(9, "0")
                if not stamp.endswith("Z") or clock < previous:
                    raise ValueError(f"Expected ordered UTC reports in {path}")
                previous = clock
                if quotes == "ticks":
                    tick = quote_tick(key, minute, row, snapshot=False)
                    # Keep equal event times together, even across a batch boundary.
                    if len(ticks) >= TICK_BATCH and ticks[-1].ts_init < tick.ts_init:
                        catalog.write_quotes(ticks)
                        ticks.clear()
                    ticks.append(tick)
                    populated.add(day)
                    if not tick.bid_size.raw or not tick.ask_size.raw or tick.bid_price > tick.ask_price:
                        withdrawn_or_crossed += 1
                    continue
                if quotes:
                    minutes[minute] = line
                    continue
                price, size = row["p"], row["s"]
                if price <= 0 or size <= 0:
                    continue
                if int(size) != size or (isinstance(price, Decimal) and price.as_tuple().exponent < -8):
                    raise ValueError(f"Unsupported trade precision at {stamp} in {path}")
                # Historical update flags do not carry a separate correction arrival time.
                if update := row.get("u"):
                    updates[update] += 1
                    if audit:
                        minutes.setdefault((day, stamp[11:16]), Counter())[update] += 1
                    if update in exclude:
                        continue
                if audit:
                    continue
                accepted += 1
                populated.add(day)
                end = endpoint(minute)
                event = timestamp_ns(stamp, end)
                # Keep each minute in one native aggregation batch, including ties.
                if len(ticks) >= TICK_BATCH and end != last_end:
                    bars.extend(build_minutes(ticks, last_end))
                    ticks.clear()
                last_end = end
                ticks.append(TradeTick(key, Price.from_str(f"{price:.8f}"), Quantity.from_int(int(size)),
                                       AggressorSide.NO_AGGRESSOR, TradeId(str(row.get("i", accepted))), event, event))
        if not audit and any(counts[d] != expected for d, (_, _, expected) in windows.items()):
            raise ValueError(f"Daily report counts disagree with receipt: {path}")
        if quotes == "ticks" and ticks:
            catalog.write_quotes(ticks)
            ticks.clear()
    if audit:
        return symbol, sum(block_rows[p] for p in blocks), minutes, missing, updates
    count = len(minutes)
    if quotes == "ticks":
        accepted, count = withdrawn_or_crossed, raw
    elif quotes:
        # Filter after selection so a withdrawal invalidates the entire minute.
        for minute, line in sorted(minutes.items()):
            tick = quote_tick(key, minute, DECODE(line), snapshot=True)
            if tick is not None:
                ticks.append(tick)
                populated.add(minute[:4] + "-" + minute[4:6] + "-" + minute[6:8])
        accepted, count = len(minutes) - len(ticks), len(ticks)
        if ticks:
            catalog.write_quotes(ticks)
    elif ticks:
        bars.extend(build_minutes(ticks, last_end))
        ParquetDataCatalog(str(destination)).write_bars(bars)
        count = len(bars)
    empty = sorted(set(sessions) - populated - set(missing))
    return symbol, raw, accepted, count, missing, empty, updates


def month_range(start, end):
    first, last = (datetime.strptime(m, "%Y-%m") for m in (start, end))
    if first > last:
        raise ValueError("Start month follows end month")
    while first <= last:
        yield first.strftime("%Y-%m")
        first = first.replace(year=first.year + (first.month == 12), month=first.month % 12 + 1)


def publish(source, target):
    # A rename alone can leave zero-byte partitions or a blank month after a power loss.
    with source.open("rb") as stream:
        os.fsync(stream.fileno())
    source.replace(target)
    directory = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def import_months(source_root, output_catalog, start_month, end_month, manifest="monthly-admitted",
                  workers=1, quote_snapshots=False, trade_updates="reported", audit_trade_updates=False,
                  quote_ticks=False):
    if quote_ticks and quote_snapshots:
        raise ValueError("Choose either full-resolution quotes or minute snapshots")
    quotes = "ticks" if quote_ticks else "snapshots" if quote_snapshots else None
    if quotes and (trade_updates != "reported" or audit_trade_updates):
        raise ValueError("Trade update selection applies only to trades")
    source, output = source_root.resolve(), output_catalog.resolve()
    reports = output / ("sip-trade-updates" if audit_trade_updates else
                        f"sip-quote-{quotes}" if quotes else "sip-trade-bars")
    kind = "quotes" if quotes else "bars"
    fields = (("raw_quotes", "withdrawn_or_crossed" if quote_ticks else "invalid_minutes", "quotes")
              if quotes else ("raw_trades", "accepted_trades", "bars"))
    count_field = fields[-1]
    if source == output or source in output.parents or (
            output.exists() and any(output.iterdir()) and not reports.is_dir()):
        raise ValueError("Choose a new catalog outside the archive or resume the same SIP import")
    inputs = source / "universe-inputs"
    calendar = {row["date"]: row for row in json.loads((inputs / "alpaca-calendar.json").read_bytes())}
    reports.mkdir(parents=True, exist_ok=True)
    with (nullcontext() if workers == 1 else ProcessPoolExecutor(workers, mp_context=get_context("spawn"))) as pool:
        dispatch = pool.map if pool else map
        for month in month_range(start_month, end_month):
            started = monotonic()
            report = reports / (month + ".json")
            plan = json.loads((inputs / manifest / report.name).read_bytes())
            chosen = defaultdict(dict)
            for job in plan["jobs"]:
                symbol, day = job["symbol"], job["date"]
                if day[:7] != month or not re.fullmatch(r"[A-Z0-9][A-Z0-9.-]*", symbol):
                    raise ValueError(f"Invalid monthly SIP job: {job}")
                session = calendar[day]
                close = min(session["close"], job.get("close_et", "16:00"))
                hours = [utc_minute(day, session["open"]), utc_minute(day, close)]
                if hours[0] >= hours[1] or chosen[symbol].setdefault(day, hours) != hours:
                    raise ValueError(f"Conflicting session: {job}")
            if report.exists() and report.stat().st_size:
                previous = json.loads(report.read_bytes())
                if (previous["manifest"] != manifest or previous["sessions"] != chosen or
                        quote_ticks and "withdrawn_or_crossed" not in previous or
                        not audit_trade_updates and previous.get("trade_updates", "reported") != trade_updates):
                    raise ValueError(f"Different import already completed for {month}")
                # Retry missing inputs only when there are no existing rows to duplicate.
                if audit_trade_updates:
                    if not previous["missing_days"]:
                        yield {"month": month, "resumed": True, "eligible_updates": previous["eligible_updates"],
                               "updated_minutes": previous["updated_minutes"], "missing_days": 0}
                        continue
                elif previous[count_field] or not previous["missing_days"]:
                    yield {"month": month, "resumed": True, count_field: previous[count_field],
                           "missing_days": previous["missing_days"], "empty_days": previous["empty_days"]}
                    continue
            folder = source / f"sip-{month[:4]}" / month
            totals = Counter(dict.fromkeys(fields, 0))
            updates = Counter()
            missing, empty = [], []
            if audit_trade_updates:
                minutes = []
                scanned = 0
                tasks = ((folder, None, name, dates, False, "reported") for name, dates in chosen.items())
                for name, rows, groups, gaps, flags in dispatch(import_symbol, tasks):
                    scanned += rows
                    updates.update(flags)
                    missing.extend([name, day] for day in gaps)
                    minutes.extend(dict(symbol=name, date=day, minute_utc=clock, flags=counts)
                                   for (day, clock), counts in sorted(groups.items()))
                summary = dict(month=month, manifest=manifest, symbol_days=sum(map(len, chosen.values())),
                               block_rows=scanned, eligible_updates=dict(updates), updated_minutes=len(minutes),
                               missing_days=len(missing), seconds=round(monotonic() - started, 3))
                with TemporaryDirectory(dir=reports) as work:
                    receipt = Path(work) / report.name
                    receipt.write_text(json.dumps(dict(summary, scope=UPDATE_SCOPE, sessions=chosen,
                                                       minutes=minutes, missing=missing),
                                                  separators=(",", ":")))
                    publish(receipt, report)
                yield summary
                continue
            with TemporaryDirectory(dir=reports) as work:
                tasks = ((folder, work, name, dates, quotes, trade_updates) for name, dates in chosen.items())
                for name, raw, middle, count, gaps, filtered, flags in dispatch(import_symbol, tasks):
                    totals.update(dict(zip(fields, (raw, middle, count))))
                    updates.update(flags)
                    missing.extend([name, day] for day in gaps)
                    empty.extend([name, day] for day in filtered)
                summary = dict(month=month, manifest=manifest, status=plan.get("status"),
                               symbol_days=sum(map(len, chosen.values())), **totals,
                               missing_days=len(missing), empty_days=len(empty),
                               seconds=round(monotonic() - started, 3))
                if quotes:
                    summary["size_unit"] = "round_lots" if month < "2025-11" else "shares"
                else:
                    summary.update(trade_updates=trade_updates, eligible_updates=dict(updates))
                for file in Path(work).glob(f"data/{kind}/*/*.parquet"):
                    target = output / file.relative_to(work)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    publish(file, target)
                receipt = Path(work) / report.name
                receipt.write_text(json.dumps(dict(summary, scope=TICK_SCOPE if quote_ticks else QUOTE_SCOPE if quotes else SCOPE,
                                                  sessions=chosen, missing=missing, empty=empty)))
                publish(receipt, report)
            yield summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, required=True)
    parser.add_argument("--output-catalog", type=Path, required=True)
    parser.add_argument("--start-month", required=True, help="First YYYY-MM to import")
    parser.add_argument("--end-month", required=True, help="Last YYYY-MM to import, inclusive")
    parser.add_argument("--manifest", default="monthly-admitted", help="Job directory under universe-inputs or an absolute path")
    parser.add_argument("--workers", type=int, default=1)
    parser.add_argument("--quote-snapshots", action="store_true", help="Import minute-end SIP quotes to a separate catalog")
    parser.add_argument("--quote-ticks", action="store_true", help="Import SIP QuoteTicks at original event times")
    parser.add_argument("--audit-trade-updates", action="store_true",
                        help="Write only eligible trade update counts by symbol and UTC minute to a separate directory")
    parser.add_argument("--trade-updates", choices=EXCLUDED_UPDATES, default="reported",
                        help="Keep all reports, omit replacement prints (original), or use revised trades for retrospective checks")
    args = parser.parse_args()
    scope = (UPDATE_SCOPE if args.audit_trade_updates else TICK_SCOPE if args.quote_ticks else
             QUOTE_SCOPE if args.quote_snapshots else SCOPE)
    print(json.dumps({"scope": scope}), flush=True)
    for result in import_months(**vars(args)):
        print(json.dumps(result), flush=True)

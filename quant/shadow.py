"""Prospective observation and quote measurement for one locked cohort."""
from collections import Counter
from contextlib import closing
from decimal import Decimal
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import time

import msgspec
import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.dataset as ds
import pyarrow.parquet as pq

from bridge import (
    _run_factor, catalog_class, catalog_files, catalog_interval, evaluator_deadline,
    factor_failure, native_field, research_features, write_features,
)
from preflight import block_eligibility
from score import decision_frames

NS = 1_000_000_000


class ShadowError(ValueError):
    pass


def source_version(stat):
    return ":".join(str(value) for value in (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns))


def check_sources(root, sources):
    for source, version in sources.items():
        file = root / source
        try:
            if file.resolve(strict=True) == file and source_version(file.stat()) == version:
                continue
        except FileNotFoundError:
            pass
        raise ShadowError(f"Observed catalog fragment changed or disappeared: {source}.")


def batches(catalog, data_cls, query, lo, hi, sources):
    from nautilus_trader.persistence.funcs import parse_filters_expr

    if query.get("where"):
        raise ShadowError("Shadow capture requires a filter_expr instead of SQL where to preserve physical source rows.")
    if lo > hi:
        return
    files = query.get("files")
    if files is None:
        files = catalog._query_files(data_cls, query.get("identifiers"), lo, hi)
    bounds = (ds.field("ts_init") >= lo) & (ds.field("ts_init") <= hi)
    predicate = parse_filters_expr(query.get("filter_expr"))
    if predicate is not None:
        bounds &= predicate
    root = Path(catalog.path).resolve()
    for path in sorted(set(catalog_files(catalog, files))):
        file = Path(path)
        source = str(file.relative_to(root))
        with file.open("rb") as stream:
            version = source_version(os.fstat(stream.fileno()))
            if sources.setdefault(source, version) != version:
                raise ShadowError(f"Observed catalog fragment changed: {source}.")
            offset = 0
            for batch in pq.ParquetFile(stream).iter_batches(batch_size=8192, use_threads=False):
                # Assign physical ordinals before either the receipt window or the selector filters rows.
                ordinals = pa.array(np.arange(offset, offset + batch.num_rows, dtype=np.int64))
                offset += batch.num_rows
                table = pa.Table.from_batches([batch]).append_column("__shadow_source_ordinal", ordinals).filter(bounds)
                if not table.num_rows:
                    continue
                records = catalog._handle_table_nautilus(table.remove_column(len(batch.schema)), data_cls=data_cls)
                if len(records) != table.num_rows:
                    raise ShadowError(f"Nautilus decoding changed the number of source rows: {source}.")
                yield source, table.column(len(batch.schema)).to_pylist(), records


def quote_payload(tick):
    return {
        "instrument": str(tick.instrument_id), "ts_event": tick.ts_event, "ts_init": tick.ts_init,
        "bid": str(tick.bid_price), "ask": str(tick.ask_price),
        "bidSize": str(tick.bid_size), "askSize": str(tick.ask_size),
    }


def capture(directory, cfg, now_ns=time.time_ns):
    from nautilus_trader.common.config import msgspec_encoding_hook
    from nautilus_trader.model.data import QuoteTick
    from nautilus_trader.persistence.catalog import ParquetDataCatalog

    slot = int(cfg["captureAtNs"])
    directory.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(directory / "observations.sqlite")) as store, store:
        store.executescript("""
            CREATE TABLE IF NOT EXISTS batches(slot INTEGER PRIMARY KEY, available INTEGER, rows INTEGER);
            CREATE TABLE IF NOT EXISTS sources(id TEXT PRIMARY KEY, version TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS observations(
                ordinal INTEGER PRIMARY KEY, kind TEXT, payload BLOB, slot INTEGER,
                source TEXT, source_ordinal INTEGER, instrument TEXT, UNIQUE(kind, source, source_ordinal)
            );
        """)
        store.execute("BEGIN IMMEDIATE")
        sources = stored_sources(store)
        prior = store.execute("SELECT rows, available FROM batches WHERE slot=?", (slot,)).fetchone()
        if prior is not None:
            return {"rows": prior[0], "observedAtNs": str(prior[1])}
        observed = now_ns()
        if observed >= int(cfg["captureBeforeNs"]):
            return {"status": "missed", "detail": "The scheduled catalog read deadline passed."}

        catalog = ParquetDataCatalog.from_uri(cfg["catalog"])
        if catalog.fs_protocol != "file":
            raise ShadowError("Shadow confirmation requires a local Nautilus catalog.")
        root = Path(catalog.path).resolve()
        check_sources(root, sources)
        selector = cfg.get("data")
        legacy = selector if isinstance(selector, str) else cfg.get("barSpec")
        query = dict(selector) if isinstance(selector, dict) else {}
        data_cls = catalog_class(query.pop("data_cls", "Bar"))
        query.pop("membershipField", None)
        start, stop = int(cfg["startNs"]), int(cfg["endExclusiveNs"])
        age = cfg["maxQuoteAgeSeconds"] * NS
        first = int(cfg.get("warmupStartNs", max(0, start - age)))
        _, _, lo, hi = catalog_interval(first, stop, query)
        lo, hi = lo.value, min(hi.value, observed)
        query.pop("start", None)
        query.pop("end", None)
        added = 0

        def observe(kind, source, ordinal, row):
            nonlocal added
            payload = msgspec.msgpack.encode(row, enc_hook=msgspec_encoding_hook, order="deterministic")
            added += store.execute(
                "INSERT INTO observations(kind,payload,slot,source,source_ordinal,instrument) "
                "VALUES (?,?,?,?,?,?) ON CONFLICT(kind,source,source_ordinal) DO NOTHING",
                (kind, payload, slot, source, ordinal, row.get("instrument")),
            ).rowcount

        for source, ordinals, records in batches(catalog, data_cls, query, lo, hi, sources):
            native = research_features([records], cfg.get("instrumentField"), lo, hi, legacy, source_ordinals=True)
            if issubclass(data_cls, QuoteTick):
                for i, tick in zip(ordinals, records, strict=True):
                    observe("quote", source, i, quote_payload(tick))
                if not native.empty:
                    native["mid"] = native.bid_price / 2 + native.ask_price / 2
                    native["__shadow_quote_feature"] = True
            for row in native.to_dict("records"):
                observe("feature", source, ordinals[row.pop("__shadow_source_ordinal")], row)

        if not issubclass(data_cls, QuoteTick):
            instruments = [row[0] for row in store.execute(
                "SELECT DISTINCT instrument FROM observations WHERE kind='feature' AND instrument IS NOT NULL"
            )]
            if instruments:
                for source, ordinals, ticks in batches(catalog, QuoteTick, {"identifiers": instruments}, lo, hi, sources):
                    for i, tick in zip(ordinals, ticks, strict=True):
                        observe("quote", source, i, quote_payload(tick))

        check_sources(root, sources)
        available = now_ns()
        store.executemany("INSERT OR IGNORE INTO sources VALUES (?,?)", sources.items())
        store.execute("INSERT INTO batches VALUES (?,?,?)", (slot, available, added))
        return {"rows": added, "observedAtNs": str(available)}


def stored_sources(store):
    if store.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sources'").fetchone() is None or store.execute(
        "SELECT 1 FROM observations LEFT JOIN sources ON source=id WHERE id IS NULL LIMIT 1"
    ).fetchone():
        raise ShadowError("Stored observations lack physical catalog provenance.")
    return dict(store.execute("SELECT id,version FROM sources"))


def load_observations(directory, catalog_root=None):
    records = {"feature": [], "quote": []}
    counts = Counter()
    with closing(sqlite3.connect(directory / "observations.sqlite")) as store:
        sources = stored_sources(store)
        if catalog_root is not None:
            check_sources(catalog_root, sources)
        captures = [dict(captureAtNs=str(slot), observedAtNs=str(available), rows=rows)
                    for slot, available, rows in store.execute("SELECT slot,available,rows FROM batches ORDER BY slot")]
        query = """
            SELECT kind,payload,ordinal,source,source_ordinal,available
            FROM observations JOIN batches USING(slot)
            ORDER BY ordinal
        """
        for kind, payload, ordinal, source, source_ordinal, available in store.execute(query):
            row = msgspec.msgpack.decode(payload)
            event, init = row.get("ts_event"), row.get("ts_init")
            # Arithmetic on malformed clocks must never reach the factor history.
            if not (isinstance(event, int) and isinstance(init, int) and 0 <= event <= init <= available):
                counts["invalidFeatureClock" if kind == "feature" else "invalidQuoteClock"] += 1
                continue
            if not row.get("instrument"):
                counts["missingInstrument"] += 1
                continue
            if row.pop("__shadow_quote_feature", False) and not (
                row["bid_price"] > 0 and row["ask_price"] >= row["bid_price"]
                and row["bid_size"] > 0 and row["ask_size"] > 0
            ):
                counts["invalidFeatureBook"] += 1
                continue
            row.update(__shadow_available=available, __shadow_ordinal=ordinal, __shadow_source=source,
                       __shadow_source_ordinal=source_ordinal, __shadow_source_version=sources[source])
            records[kind].append(row)
    return pd.DataFrame(records["feature"]), records["quote"], counts, captures


def observed_book(quotes, age):
    columns = ["ts", "instrument", "ts_event", "bid_price", "ask_price", "quote_ts"]
    books = {}
    latest = {}
    for row in sorted(quotes, key=lambda q: (q["__shadow_available"], q["ts_init"], q["__shadow_ordinal"])):
        bid, ask = Decimal(row["bid"]), Decimal(row["ask"])
        valid = bid > 0 and ask >= bid and Decimal(row["bidSize"]) > 0 and Decimal(row["askSize"]) > 0
        row["valid"] = valid and row["__shadow_available"] - row["ts_event"] <= age
        instrument = row["instrument"]
        row["latestReceipt"] = row["ts_init"] >= latest.get(instrument, 0)
        if row["latestReceipt"]:
            latest[instrument] = row["ts_init"]
        books.setdefault(instrument, []).append(row)
    view = pd.DataFrame.from_records(
        [(q["__shadow_available"], q["instrument"], q["ts_event"],
          float(q["bid"]) if q["valid"] else np.nan, float(q["ask"]), q["ts_init"])
         for book in books.values() for q in book if q["latestReceipt"]], columns=columns,
    )
    return view, books


def shared_inputs(native, panel, members):
    mask = np.ones(len(panel), dtype=bool)
    if len(panel) == 0:
        return mask
    rows = panel.source_row.to_numpy(dtype=int)
    available = native.__shadow_available.to_numpy(dtype=np.int64)
    for member in members:
        inputs = member["factor"].get("inputs") or {}
        if not inputs:
            continue
        if inputs.get("minHistory", 1) == 1 or np.all(available[1:] >= available[:-1]):
            mask &= block_eligibility(native, panel, inputs, rows=rows)
            continue
        for cutoff, indices in panel.groupby("__shadow_cutoff", sort=False).indices.items():
            visible = np.flatnonzero(available <= cutoff)
            mask[indices] &= block_eligibility(native.iloc[visible], panel.iloc[indices], inputs,
                                               rows=visible.searchsorted(rows[indices]))
    return mask


def build_panel(native, quotes, cfg, counts):
    modes = {member.get("evaluationMode") for member in cfg["members"]}
    if modes not in ({"time_series"}, {"cross_sectional"}):
        raise ShadowError("Shadow members must use one matching evaluation mode.")
    keys = ["instrument"]
    if "bar_type" in native:
        if modes == {"time_series"}:
            keys.append("bar_type")
        elif native.groupby("instrument").bar_type.nunique().gt(1).any():
            raise ShadowError("Cross-sectional shadow requires a single bar stream per instrument.")
    start, stop = int(cfg["startNs"]), int(cfg["endExclusiveNs"])
    selector = cfg.get("data")
    selector = selector if isinstance(selector, dict) else {}
    _, _, lo, hi = catalog_interval(start, stop, selector)
    if lo > hi:
        counts["sourceTimeSelectorExcludesInterval"] += 1
        return pd.DataFrame()
    if "files" in selector and (native.empty or not native.ts.between(lo.value, hi.value).any()):
        counts["sourceFilesHaveNoFutureRows"] += 1
        return pd.DataFrame()
    if native.empty or quotes.empty:
        counts["noNativeRows" if native.empty else "noQuotes"] += 1
        return pd.DataFrame()

    # The latest native receipt visible at each publication can stay unchanged
    # when an older correction arrives. Its earlier version stays addressable.
    lookup = native.sort_values(["__shadow_available", "ts", "__shadow_ordinal"])
    latest = lookup.ts.eq(lookup.groupby(keys, sort=False).ts.cummax())
    lookup = lookup.loc[latest, [*keys, "__shadow_available"]].rename(columns={"__shadow_available": "ts"})
    lookup = lookup.reset_index(names="physical")
    panel, _ = decision_frames(lookup, quotes, lo.value, hi.value + 1, 0,
                               cfg["decisionIntervalSeconds"], cfg["maxQuoteAgeSeconds"], bar_streams=len(keys) == 2)
    if panel.empty:
        counts["noFreshNativeQuotePairs"] += 1
        return panel
    panel["source_row"] = lookup.physical.to_numpy()[panel.source_row.to_numpy(dtype=int)]
    availability = np.sort(native.__shadow_available.unique())
    panel["__shadow_cutoff"] = availability[availability.searchsorted(panel.ts, side="right") - 1]
    membership = selector.get("membershipField")
    if membership:
        field = native_field(membership)
        if field not in native:
            counts["membershipFieldUnavailable"] += len(panel)
            return panel.iloc[0:0]
        member = native[field].iloc[panel.source_row].eq(True).fillna(False).to_numpy(dtype=bool)
        counts["membershipExcluded"] += int((~member).sum())
        panel = panel.loc[member].reset_index(drop=True)
    return panel


def compute_actions(directory, native, panel, members):
    from benchmark import shadow_actions

    with tempfile.TemporaryDirectory(dir=directory) as temp:
        root = Path(temp)
        features = root / "features.parquet"
        decisions = root / "decisions.parquet"
        write_features(native, features)
        panel.to_parquet(decisions, index=False)
        deadline = evaluator_deadline(features, decisions)
        outputs = []
        for member in members:
            factor = member["factor"]
            scratch = root / str(len(outputs))
            scratch.mkdir()
            script = scratch / "source.py"
            script.write_text(factor["code"], encoding="utf8")
            mode = member.get("evaluationMode", factor.get("evaluationMode"))
            process = _run_factor(script, features, deadline, decisions, shadow_mode=mode)
            if process.returncode:
                try:
                    error = factor_failure(process, factor["code"])["failure"]
                except RuntimeError as exc:
                    error = str(exc)
                raise ShadowError(f"Shadow strategy {member['strategyId']} failed ({error}).")
            values = np.load(scratch / "values.npy")
            flag_file = scratch / "abstain.npy"
            flags = np.load(flag_file) if flag_file.is_file() else None
            outputs.append(shadow_actions(values, member["policy"], flags))
        return outputs


def reference(row):
    return {
        "row": int(row["__shadow_ordinal"]), "sourceId": row["__shadow_source"],
        "sourceOrdinal": int(row["__shadow_source_ordinal"]), "sourceVersion": row["__shadow_source_version"],
        "tsEventNs": str(int(row["ts_event"])),
        "tsInitNs": str(int(row["ts_init"])), "availableAtNs": str(int(row["__shadow_available"])),
    }


def quote_reference(row):
    if row is None:
        return None
    return {**reference(row), **{key: row[key] for key in ("bid", "ask", "bidSize", "askSize")}}


def after_quote(book, observed, axis, age, stop):
    for row in book[observed.searchsorted(axis, side="right"):observed.searchsorted(min(stop - 1, axis + age), side="right")]:
        if row["valid"] and row["ts_init"] > axis:
            return row
    return None


def gross_move(action, entry, exit_):
    if entry is None or exit_ is None:
        return None
    if action == "long":
        first, last = Decimal(entry["ask"]), Decimal(exit_["bid"])
        return float((last - first) / first * 10_000)
    first, last = Decimal(entry["bid"]), Decimal(exit_["ask"])
    return float((first - last) / first * 10_000)


def decision_ledger(native, panel, books, actions, members, age, stop):
    observed = {instrument: np.array([q["__shadow_available"] for q in book], dtype=np.int64)
                for instrument, book in books.items()}
    top_rows = {instrument: np.array([i for i, q in enumerate(book) if q["latestReceipt"]], dtype=int)
                for instrument, book in books.items()}
    top_times = {instrument: observed[instrument][rows] for instrument, rows in top_rows.items()}
    for i, decision in enumerate(panel.itertuples(index=False)):
        axis = decision.ts
        stream = getattr(decision, "bar_type", None)
        book, times = books[decision.instrument], observed[decision.instrument]
        top = top_times[decision.instrument].searchsorted(axis, side="right") - 1
        asof = book[top_rows[decision.instrument][top]]
        entry = after_quote(book, times, axis, age, stop)
        rows = []
        for member, values in zip(members, actions):
            action = values[i]
            active = action in ("long", "short")
            due = axis + member["policy"]["exit"]["horizonSeconds"] * NS if active else None
            exit_ = after_quote(book, times, due, age, stop) if active and due < stop else None
            if entry is not None and exit_ is not None and exit_["ts_init"] <= entry["ts_init"]:
                exit_ = None
            gross = gross_move(action, entry, exit_) if active else None
            rows.append({
                "strategyId": member["strategyId"], "evidenceId": member["evidenceId"], "action": action,
                "dueExitNs": str(due) if active else None, "entryQuote": quote_reference(entry) if active else None,
                "exitQuote": quote_reference(exit_), "grossBps": gross, "pairedDeltaBps": None,
            })
        incumbent = rows[0]["grossBps"]
        if incumbent is not None:
            for row in rows[1:]:
                if row["grossBps"] is not None:
                    row["pairedDeltaBps"] = row["grossBps"] - incumbent
        yield {
            "decisionId": f"{axis}:{decision.instrument}" + (f":{stream}" if stream is not None else ""),
            "instrument": decision.instrument, **({"barType": stream} if stream is not None else {}),
            "decisionNs": str(axis), "source": reference(native.iloc[decision.source_row]),
            "asOfQuote": quote_reference(asof), "members": rows,
        }


def evaluate_shadow(directory, cfg):
    from nautilus_trader.persistence.catalog import ParquetDataCatalog

    summary_path = directory / "summary.json"
    if summary_path.is_file():
        return json.loads(summary_path.read_text(encoding="utf8"))
    catalog = ParquetDataCatalog.from_uri(cfg["catalog"])
    native, quote_rows, exclusions, captures = load_observations(directory, Path(catalog.path).resolve())
    age = cfg["maxQuoteAgeSeconds"] * NS
    stop = int(cfg["endExclusiveNs"])
    quotes, books = observed_book(quote_rows, age)
    if not native.empty:
        native = native.sort_values(["ts", "__shadow_ordinal"], kind="stable", ignore_index=True)
    exclusions["unusableQuotesAtObservation"] = sum(not row["valid"] for row in quote_rows)
    members = cfg["members"]
    panel = build_panel(native, quotes, cfg, exclusions)
    eligible = shared_inputs(native, panel, members)
    exclusions["missingSharedInputs"] = int((~eligible).sum())
    panel = panel.loc[eligible].reset_index(drop=True)
    actions = compute_actions(directory, native, panel, members) if len(panel) else []
    totals = [dict(strategyId=member["strategyId"], evidenceId=member["evidenceId"], eligible=len(panel),
                   flat=0, abstained=0, missing=0, long=0, short=0, priced=0, paired=0,
                   grossBpsTotal=0., pairedDeltaBpsTotal=0.) for member in members]
    path = directory / "decisions.tmp"
    with path.open("w", encoding="utf8") as output:
        for row in decision_ledger(native, panel, books, actions, members, age, stop):
            output.write(json.dumps(row, allow_nan=False) + "\n")
            for total, outcome in zip(totals, row["members"]):
                total[outcome["action"]] += 1
                if outcome["grossBps"] is not None:
                    total["priced"] += 1
                    total["grossBpsTotal"] += outcome["grossBps"]
                if outcome["pairedDeltaBps"] is not None:
                    total["paired"] += 1
                    total["pairedDeltaBpsTotal"] += outcome["pairedDeltaBps"]
    path.replace(directory / "decisions.jsonl")
    for member in totals:
        priced, paired = member["priced"], member["paired"]
        member["meanGrossBps"] = member.pop("grossBpsTotal") / priced if priced else None
        member["meanPairedDeltaBps"] = member.pop("pairedDeltaBpsTotal") / paired if paired else None
    report = {"status": "complete" if len(panel) else "no_eligible_data", "ledgerRows": len(panel),
              "captures": captures, "exclusions": dict(exclusions), "members": totals}
    summary_tmp = summary_path.with_suffix(".tmp")
    summary_tmp.write_text(json.dumps(report, allow_nan=False), encoding="utf8")
    summary_tmp.replace(summary_path)
    return report

"""Run a scheduled Nautilus study in an isolated worker."""
import argparse
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import selectors
import time
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

from nautilus_ext.history_selectors import distinct_session_releases, roster_kinds, validate_ordered_profile


FACTOR_ERRORS = {"AttributeError", "KeyError", "NameError", "TypeError", "IndexError", "ValueError",
                 "SyntaxError", "IndentationError", "ZeroDivisionError", "ImportError", "ModuleNotFoundError",
                 "UnboundLocalError", "OverflowError", "AssertionError", "RuntimeError"}

SCHEMA = 3
NAUTILUS = "2.0.0rc12"
WORKER = Path(__file__).with_name("strategy_backtest.py")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


class ReceiverError(ValueError):
    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.detail = detail


def normalize_time(text):
    value = datetime.fromisoformat(text)
    if value.tzinfo is None:
        raise ValueError("Explicit UTC time required")
    return value.astimezone(timezone.utc)


def isolated_result(command, payload, seconds, prepare=None):
    # Use a bounded stdio protocol. The sandbox need not have any writable host mount.
    output = bytearray()
    payload = memoryview(payload)
    deadline = time.monotonic() + seconds
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p, selectors.DefaultSelector() as sel:
        try:
            # Worker imports Nautilus concurrently. Its main() blocks on JSON
            # before loading user modules or querying any catalog.
            if prepare:
                prepare()
                deadline = time.monotonic() + seconds
            sel.register(p.stdin, selectors.EVENT_WRITE)
            sel.register(p.stdout, selectors.EVENT_READ)
            while sel.get_map():
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    raise subprocess.TimeoutExpired(command[0], seconds)
                events = sel.select(timeout)
                for key, _ in events:
                    if key.fileobj is p.stdin:
                        try:
                            payload = payload[os.write(p.stdin.fileno(), payload[:4096]):] if payload else payload
                        except BrokenPipeError:
                            payload = payload[:0]
                        if not payload:
                            sel.unregister(p.stdin)
                            p.stdin.close()
                    else:
                        chunk = os.read(p.stdout.fileno(), 65536)
                        if not chunk:
                            sel.unregister(p.stdout)
                        else:
                            output.extend(chunk)
                            if len(output) > 256 * 1024 * 1024:
                                raise ReceiverError("STRATEGY_RECEIPT_TOO_LARGE", "Native backtest exceeded response budget")
            if p.wait(timeout=max(0, deadline - time.monotonic())):
                # The worker can run arbitrary code. Never forward exception text.
                if output:
                    detail = json.loads(output).get("detail")
                    if isinstance(detail, dict) and detail.get("type") in FACTOR_ERRORS:
                        line, index = detail.get("line"), detail.get("index")
                        if type(line) is int and line > 0 and type(index) is int and index >= 0:
                            clean = dict(type=detail["type"], line=line, index=index)
                            field = detail.get("field")
                            if isinstance(field, str) and re.fullmatch(r"[A-Za-z_]\w{0,63}", field):
                                clean["field"] = field
                            raise ReceiverError("STRATEGY_FACTOR_ERROR", "Factor code failed", clean)
                raise ReceiverError("STRATEGY_BACKTEST_FAILED", "Native isolated backtest failed")
            return json.loads(output)
        finally:
            if p.poll() is None:
                p.kill()


def validate_signal_inputs(schedule):
    for row in schedule:
        if "signal_inputs" not in row:
            continue
        data = row["signal_inputs"]
        error = ReceiverError("STRATEGY_PLAN_INVALID", "Signal inputs must be available at session release")
        if not isinstance(data, dict) or data.keys() != {"available_ns", "payload"} or not isinstance(data["payload"], dict):
            raise error
        available, release = data["available_ns"], row.get("at_ns")
        clocks = (available, release)
        if (not all(isinstance(n, str) and re.fullmatch(r"0|[1-9][0-9]{0,18}", n) for n in clocks)
                or int(available) > int(release)):
            raise error
        try:
            json.dumps(data["payload"], allow_nan=False)
        except (TypeError, ValueError):
            raise error from None


def sampled_quote_settings(profile):
    if "sampled_quotes" not in profile:
        return None
    config = profile["sampled_quotes"]
    run = profile["run"]
    if (not isinstance(config, dict) or config.keys() != {"execution_max_age_ns"}
            or type(config["execution_max_age_ns"]) is not int
            or not 0 <= config["execution_max_age_ns"] <= 60_000_000_000
            or not run["data"] or any(d["data_cls"].split(":")[-1] != "QuoteTick" for d in run["data"])
            or profile.get("ordered_history") is True
            or any(v.get("book_type", "L1_MBP") != "L1_MBP" for v in run["venues"])):
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Sampled quotes require a native L1 quote tape and explicit execution freshness")
    return config


def run_backtest(profile, request):
    start, end, research_end = map(normalize_time, (request["start"], request["end"], request["research_end"]))
    study = request.get("study")
    if (not isinstance(study, dict) or not profile.get("session_schedule")
            or not study.get("factors") or type(study.get("execute")) is not bool):
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Expected a scheduled native factor study")
    schedule = profile["session_schedule"]
    validate_signal_inputs(schedule)
    paired = study.get("pairedObservation", False)
    if type(paired) is not bool or paired and (
            study["execute"] or len(study["factors"]) != 2 or study.get("rankWeights") is not None
            or profile.get("ordered_history")
            or not any(d["data_cls"].split(":")[-1] == "QuoteTick" for d in profile["run"]["data"])):
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Paired observation requires two uncombined signals on a quote tape without execution")
    if profile.get("ordered_history") is True:
        if study["execute"]:
            raise ReceiverError("STRATEGY_PLAN_INVALID", "Ordered history is observation only")
        data = profile.get("run", {}).get("data", [])
        try:
            validate_ordered_profile(profile, data, (d["data_cls"].split(":")[-1] for d in data))
            schedule = ordered_schedule(schedule, data)
        except ValueError as exc:
            raise ReceiverError("STRATEGY_PLAN_INVALID", str(exc)) from None
        # The worker's data selectors and sidecar both span the full request.
        # A gap in the admitted dates would still feed callbacks into a live subscription.
        days = (end.date() - start.date()).days
        admitted = {release_date(row).date() for row in schedule
                    if start.date() <= release_date(row).date() < end.date()}
        if (start != start.replace(hour=0, minute=0, second=0, microsecond=0)
                or end != end.replace(hour=0, minute=0, second=0, microsecond=0)
                or days <= 0 or len(admitted) != days):
            raise ReceiverError("STRATEGY_BACKTEST_DATES", "Ordered backtest requires every UTC date to be admitted")
    if study["execute"] and trade_only(profile.get("run", {}).get("data", [])):
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Cash execution requires explicit quote selectors")
    retrospective = study.get("retrospective") is True
    if end <= start or (start < research_end and not retrospective):
        raise ReceiverError("STRATEGY_BACKTEST_DATES", "Use a later, non-overlapping backtest interval")
    sources = {f"signal_{i}": item["source"] for i, item in enumerate(study["factors"])}
    native = {"modules": list(sources), "rank_weights": study.get("rankWeights"), "config": study["config"], "execute": study["execute"],
              "execution": profile.get("execution", {}), "retrospective": retrospective, "paired_observation": paired,
              "benchmark": profile.get("benchmark"),
              "ordered_history": profile.get("ordered_history") is True,
              "opening_snapshot": profile.get("opening_snapshot") is True,
              "sampled_quotes": sampled_quote_settings(profile)}
    catalog = Path(profile["catalog"]).resolve(strict=True)
    if not catalog.is_dir() or not isinstance(profile["run"], dict):
        raise ValueError("Invalid native backtest profile")
    with tempfile.TemporaryDirectory(prefix="alpha-backtest-") as tmp:
        temp = Path(tmp)
        prepare = None
        if study.get("windowed"):
            from nautilus_ext.catalog_window import populate_catalog, replay_catalog

            if profile.get("ordered_history"):
                raise ReceiverError("STRATEGY_PLAN_INVALID", "Portfolio research requires quote data")
            if profile.get("window_cache"):
                catalog = replay_catalog(catalog, temp / "visible", end, profile)
            else:
                from functools import partial
                source_root, catalog = catalog, temp / "visible"
                catalog.mkdir()
                run = profile["run"]
                daily = profile.get("stream_by_day") is True and not run.get("engine", {}).get("catalogs")
                prepare = partial(populate_catalog, source_root, catalog, end,
                                  start=start if daily else None, streams=run["data"] if daily else None,
                                  benchmark=profile.get("benchmark") if study["execute"] else None)
            schedule = [row for row in schedule if release_date(row) < end]
        source_binds = []
        for module, text in sources.items():
            source = temp / (module + ".py")
            source.write_bytes(text.encode())
            source_binds.extend(["--ro-bind", str(source), "/work/" + source.name])
        source_binds.extend(["--ro-bind", str(WORKER.with_name("nautilus_ext")), "/work/nautilus_ext"])
        # Give the strategy engine only the selected Catalog and normalization inputs.
        # This process remains separate and never imports the generated strategy.
        bind = ["--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64"]
        runtimes = sorted({str(Path(sys.prefix).resolve()), str(Path(sys.base_prefix).resolve())}, key=len)
        for path in runtimes:
            if path not in ("/usr", "/") and not path.startswith("/usr/"):
                bind.extend(["--ro-bind", path, path])
        library_paths = ":".join([p + "/lib" for p in runtimes if p != "/"] + ["/usr/local/lib"])
        sandbox = [
            "bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", *bind,
            "--setenv", "LD_LIBRARY_PATH", library_paths, "--setenv", "OPENBLAS_NUM_THREADS", "1",
            "--setenv", "OMP_NUM_THREADS", "1", "--setenv", "LANG", "C.UTF-8",
            "--dev", "/dev", "--size", "67108864", "--tmpfs", "/tmp", "--dir", "/work", "--dir", "/input",
            "--ro-bind", str(WORKER), "/work/strategy_backtest.py",
            *source_binds,
            "--ro-bind", str(catalog), "/input/catalog",
            "--chdir", "/work",
            sys.executable, "-I", "/work/strategy_backtest.py",
        ]
        try:
            payload = {"run": profile["run"], "study": native,
                       "start": start.isoformat(), "end": end.isoformat()}
            payload["session_schedule"] = schedule
            if profile.get("stream_by_day") is True:
                if not profile["run"].get("chunk_size"):
                    raise ValueError("Daily streaming requires run.chunk_size")
                payload["stream_by_day"] = True
            seconds = int(os.environ.get("ALPHA_BACKTEST_TIMEOUT_SECONDS", "900"))
            if not 0 < seconds <= 2_147_478:
                raise ValueError("Invalid receiver time limit")
            metrics = isolated_result(sandbox, json.dumps(payload).encode(), seconds=seconds, prepare=prepare)
        except subprocess.TimeoutExpired:
            raise ReceiverError("STRATEGY_RECEIVER_TIMEOUT", "Backtest timed out") from None
        except OSError:
            raise ValueError("Native isolated backtest unavailable") from None
        fills = metrics.get("filledOrders")
        if type(fills) is not int or fills < 0:
            raise ValueError("Invalid native fill count")
        if fills == 0:
            if (metrics.get("disposition") != "completed_no_fills" or
                    type(metrics.get("iterations")) is not int or metrics["iterations"] <= 0):
                raise ValueError("Missing completed zero-fill replay evidence")
        elif "disposition" in metrics:
            raise ValueError("Unexpected zero-fill replay evidence")
    if sessions := metrics.get("study", {}).get("sessions"):
        from nautilus_ext.relative import compare_account

        compare_account(sessions, profile["run"]["venues"][0]["name"])
    return {"schema": SCHEMA, "kind": "backtest", "id": request["id"], "nautilus": NAUTILUS, "metrics": metrics}


def revision(file):
    meta = os.fstat(file.fileno())
    return f"{meta.st_ino}-{meta.st_mtime_ns}-{meta.st_ctime_ns}"


def load_profile(path, expected=None):
    with path.open() as file:
        before = revision(file)
        profile = json.load(file)
        if (expected and before != expected) or before != revision(file):
            raise ReceiverError("STRATEGY_TARGET_CHANGED", "Profile changed")
        return profile, before


def trade_only(data):
    return bool(data) and all(d["data_cls"].split(":")[-1] == "TradeTick" for d in data)


def instrument_names(data, kind):
    names = set()
    for selector in data:
        if selector["data_cls"].split(":")[-1] == kind:
            names.update(selector.get("instrument_ids") or [selector.get("instrument_id")])
    names.discard(None)
    return names


def release_date(row):
    return datetime.fromtimestamp(int(row["at_ns"]) // 10**9, timezone.utc)


def ordered_schedule(schedule, data):
    # Reuse Nautilus's exact selector clock (including ISO nanoseconds).
    from nautilus_trader.core.datetime import dt_to_unix_nanos

    def bound(value, default):
        return default if value is None else dt_to_unix_nanos(value)

    selectors = [(d["data_cls"].split(":")[-1], bound(d.get("start_time"), 0),
                  bound(d.get("end_time"), sys.maxsize)) for d in data]
    day_ns = 86_400 * 10**9
    rows = []
    for row in schedule:
        at, opened = int(row["at_ns"]), int(row["open_ns"])
        # Study generation can run a single UTC date. Both roster inputs must
        # cover that session's open inside the date defined by its release.
        if at // day_ns == opened // day_ns and len({kind for kind, lo, hi in selectors if lo <= opened <= hi}) == 2:
            rows.append(row)
    return list(distinct_session_releases(rows).values())


def describe(path):
    try:
        profile, rev = load_profile(path)
        schedule = profile.get("session_schedule")
        if not schedule:
            return {"revision": rev, "error": "STRATEGY_PLAN_INVALID"}
        if "backtest" not in profile["allow"] or not Path(profile["catalog"]).is_dir():
            return {"revision": rev, "error": "STRATEGY_TARGET_MISSING"}
        try:
            validate_signal_inputs(schedule)
            sampled = sampled_quote_settings(profile)
        except ReceiverError as exc:
            return {"revision": rev, "error": exc.code}
        ordered = profile.get("ordered_history") is True
        venue, = profile["run"]["venues"]
        data = profile["run"]["data"]
        kinds = {d["data_cls"].split(":")[-1] for d in data}
        bar_specs, bar_types = set(), set()
        for d in data:
            if d["data_cls"].split(":")[-1] != "Bar":
                continue
            if d.get("bar_types"):
                bar_types.update(d["bar_types"])
            elif d.get("bar_spec") and (d.get("instrument_id") or d.get("instrument_ids")):
                bar_specs.add(f'{d["bar_spec"]}-EXTERNAL')
        # A daily selector can repeat the same BarType over thousands of sessions.
        bar_specs.update("-".join(name.rsplit("-", 4)[1:]) for name in bar_types if name.count("-") >= 4)
        try:
            chosen = validate_ordered_profile(profile, data, kinds) if ordered else roster_kinds(kinds)
            if ordered:
                schedule = ordered_schedule(schedule, data)
        except ValueError:
            return {"revision": rev, "error": "STRATEGY_PLAN_INVALID"}
        names = set().union(*(instrument_names(data, kind) for kind in chosen))
        if not names or not schedule:
            return {"revision": rev, "error": "STRATEGY_PLAN_INVALID"}
        # The native calendar filters on UTC release time, not the venue's local date.
        dates = sorted({release_date(s).date().isoformat() for s in schedule})
        model = venue.get("fee_model") or {}
        config = model.get("config", {})
        fee = config.get("commission", "")
        if model.get("fee_model_path") == "nautilus_ext.fees:AlpacaRetailNmsFeeModel":
            fee = "Alpaca retail NMS (2026-12-11): zero base, daily SEC and CAT"
        elif model.get("fee_model_path") == "nautilus_ext.fees:AlpacaRetailOptionsFeeModel":
            fee = "Alpaca retail US options: per-contract regulatory and clearing fees"
        elif "rate" in config:
            fee = f'{config["rate"]} USD/share, min {config["minimum"]}, cap {config["cap_fraction"]}'
        delay = (venue.get("latency_model") or {}).get("config", {})
        cache = {}
        digest = profile.get("immutable_catalog_sha256")
        if isinstance(digest, str) and re.fullmatch("[0-9a-f]{64}", digest):
            # Only an operator-pinned immutable catalog permits cross-task reuse.
            code = sha256()
            for file in [Path(__file__), WORKER, *sorted(WORKER.with_name("nautilus_ext").glob("*.py")),
                         *sorted(WORKER.with_name("nautilus_ext").glob("_alpha_rank*.so"))]:
                code.update(file.name.encode())
                code.update(file.read_bytes())
            cache.update(catalogDigest=digest, engineDigest=code.hexdigest())
        execution = profile.get("execution", {})
        account = {}
        if "QuoteTick" in kinds and not ordered:
            account["exitRule"] = ("deselection" if execution.get("exit_on_deselection")
                                   else "close" if execution.get("close_slots_ns") else "horizon")
            if execution.get("post_only_entry"):
                account["postOnlyEntry"] = True
        return dict(revision=rev, dates=dates, **cache, **account,
                    **({"barSpecs": sorted(bar_specs)} if bar_specs else {}),
                    **({"optionStructure": execution["option_structure"]} if execution.get("option_structure") else {}),
                    inputs=sorted(kinds),
                    fee=fee, latencyNs=delay.get("base_latency_nanos", 0) + delay.get("insert_latency_nanos", 0),
                    nameCount=len(names), nautilus=NAUTILUS,
                    **({"observationOnly": True} if ordered else {}),
                    **({"quoteSampling": {"seconds": 60, "executionMaxAgeNs": sampled["execution_max_age_ns"]}}
                       if sampled is not None else {}))
    except (KeyError, TypeError, ValueError, OSError, OverflowError, AttributeError, ImportError):
        return {"error": "STRATEGY_TARGET_CONFIG"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--profile", type=Path)
    mode.add_argument("--describe", nargs="+", type=Path)
    args = parser.parse_args()
    if args.describe:
        print(json.dumps([describe(p) for p in args.describe], separators=(",", ":")))
        return
    try:
        request = json.load(sys.stdin)
        profile, _ = load_profile(args.profile, request.get("profileRevision"))
        result = receive(profile, request)
        print(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        code = exc.code if isinstance(exc, ReceiverError) else "STRATEGY_BACKTEST_FAILED"
        problem = {"stage": "backtest", "code": code}
        if isinstance(exc, ReceiverError) and exc.detail:
            problem["detail"] = exc.detail
        print(json.dumps(problem), file=sys.stderr)
        raise SystemExit(1) from None


def receive(profile, request):
    if version("nautilus_trader") != NAUTILUS or request.get("schema") != SCHEMA or not UUID.fullmatch(request.get("id", "")):
        raise ValueError("Unsupported NautilusTrader version or request")
    if request.get("kind") != "backtest":
        raise ValueError("Unsupported receiver operation")
    if "backtest" not in profile["allow"]:
        raise ReceiverError("STRATEGY_TARGET_MISSING", "Operation not allowed by this instance")
    return run_backtest(profile, request)


if __name__ == "__main__":
    main()

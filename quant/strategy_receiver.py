"""Run a scheduled Nautilus study in an isolated worker."""
import argparse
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


SCHEMA = 3
NAUTILUS = "1.231.0"
WORKER = Path(__file__).with_name("strategy_backtest.py")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


class ReceiverError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def normalize_time(text):
    value = datetime.fromisoformat(text)
    if value.tzinfo is None:
        raise ValueError("Explicit UTC time required")
    return value.astimezone(timezone.utc)


def isolated_result(command, payload, seconds):
    # Use a bounded stdio protocol. The sandbox need not have any writable host mount.
    output = bytearray()
    payload = memoryview(payload)
    deadline = time.monotonic() + seconds
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p, selectors.DefaultSelector() as sel:
        try:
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
                            if len(output) > 2 * 1024 * 1024:
                                raise ValueError("Native backtest exceeded response budget")
            if p.wait(timeout=max(0, deadline - time.monotonic())):
                raise ReceiverError("STRATEGY_BACKTEST_FAILED", "Native isolated backtest failed")
            return json.loads(output)
        finally:
            if p.poll() is None:
                p.kill()


def run_backtest(profile, request):
    start, end, research_end = map(normalize_time, (request["start"], request["end"], request["research_end"]))
    study = request.get("study")
    if (not isinstance(study, dict) or not profile.get("session_schedule")
            or not study.get("factors") or type(study.get("execute")) is not bool):
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Expected a scheduled native factor study")
    retrospective = study.get("retrospective") is True
    if end <= start or (start < research_end and not retrospective):
        raise ReceiverError("STRATEGY_BACKTEST_DATES", "Use a later, non-overlapping backtest interval")
    sources = {f"signal_{i}": item["source"] for i, item in enumerate(study["factors"])}
    native = {"modules": list(sources), "config": study["config"], "execute": study["execute"],
              "execution": profile.get("execution", {}), "retrospective": retrospective,
              "benchmark": profile.get("benchmark"),
              "ordered_history": profile.get("ordered_history") is True,
              "opening_snapshot": profile.get("opening_snapshot") is True}
    catalog = Path(profile["catalog"]).resolve(strict=True)
    if not catalog.is_dir() or not isinstance(profile["run"], dict):
        raise ValueError("Invalid native backtest profile")
    with tempfile.TemporaryDirectory(prefix="alpha-backtest-") as tmp:
        temp = Path(tmp)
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
            payload["session_schedule"] = profile["session_schedule"]
            if profile.get("stream_by_day") is True:
                if not profile["run"].get("chunk_size"):
                    raise ValueError("Daily streaming requires run.chunk_size")
                payload["stream_by_day"] = True
            seconds = int(os.environ.get("ALPHA_BACKTEST_TIMEOUT_SECONDS", "900"))
            if not 0 < seconds <= 2_147_478:
                raise ValueError("Invalid receiver time limit")
            metrics = isolated_result(sandbox, json.dumps(payload).encode(), seconds=seconds)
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
    return {"schema": SCHEMA, "kind": "backtest", "id": request["id"], "nautilus": NAUTILUS, "metrics": metrics}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    args = parser.parse_args()
    try:
        request = json.load(sys.stdin)
        profile = json.loads(args.profile.read_text())
        result = receive(profile, request)
        print(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        code = exc.code if isinstance(exc, ReceiverError) else "STRATEGY_BACKTEST_FAILED"
        print(json.dumps({"stage": "backtest", "code": code}), file=sys.stderr)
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

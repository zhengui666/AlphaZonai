"""Compare cold, ready time-series factors on a prepared discovery snapshot.

Use one invocation per fresh Linux cgroup for a trial-local memory.peak.
Only the temporary working directory receives score caches and cancellation files.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from threading import Event, Thread
import time


BRIDGE = Path(__file__).resolve().parents[1] / "quant" / "bridge.py"
CGROUP = Path("/sys/fs/cgroup")


def candidates():
    factors = []
    for window in (4, 8, 16, 24, 32, 48):
        formulas = {
            "reversal": f"-pct_change(df['close'], {window})",
            "range": f"rolling_mean((df.high - df.low) / df.close, {window})",
            "volume": f"df.volume - rolling_mean(df.volume, {window})",
            "volatility": f"rolling_std(pct_change(df.close, 1), {window})",
        }
        for name, formula in formulas.items():
            factors.append({"id": f"{name}-{window}", "code": f"def factor(df):\n    return {formula}\n",
                            "evaluationMode": "time_series", "nanLimit": 0.3, "horizon": 20, "inputs": {}})
    return factors


def make_fixture(directory, rows, instruments):
    import numpy as np
    import pandas as pd

    sys.path.insert(0, str(BRIDGE.parent))
    from bridge import return_labels

    directory.mkdir()  # Never replace an existing snapshot.
    rng = np.random.default_rng(48)
    ticks = (rows + instruments - 1) // instruments
    shocks = rng.normal(0, 0.001, (ticks, instruments))
    close = (100 * np.exp(shocks.cumsum(axis=0))).ravel()[:rows]
    assets = pd.Categorical.from_codes(np.arange(rows) % instruments, [f"A{i}" for i in range(instruments)])
    minute = 60_000_000_000
    frame = pd.DataFrame({"instrument": assets, "bar_type": "1-MINUTE-LAST", "ts": np.arange(rows) // instruments * minute,
                          "close": close, "high": close * (1 + rng.uniform(0, 0.002, rows)),
                          "low": close * (1 - rng.uniform(0, 0.002, rows)), "volume": rng.lognormal(2, 1, rows)})
    frame.to_parquet(directory / "features.parquet", index=False)
    return_labels(frame, 20, "close", True).to_parquet(directory / "labels.parquet", index=False)


def invoke(operation, snapshot, body):
    process = subprocess.run([sys.executable, str(BRIDGE), operation, str(snapshot)],
                             input=json.dumps(body), text=True, capture_output=True,
                             env={**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"})
    if process.returncode:
        raise RuntimeError(f"{operation} exited with {process.returncode}: {process.stderr[-1500:]}")
    return json.loads(process.stdout)


def memory_peak():
    path = CGROUP / "memory.peak"
    return int(path.read_text()) if path.exists() else None


def swap_stats():
    # New Linux kernels export per-cgroup swap traffic. Older ones only
    # expose host-wide page counts in /proc/vmstat.
    for path in (CGROUP / "memory.stat", Path("/proc/vmstat")):
        if path.exists():
            fields = dict(line.split() for line in path.read_text().splitlines())
            if {"pswpin", "pswpout"} <= fields.keys():
                return str(path), int(fields["pswpin"]), int(fields["pswpout"])
    return None, None, None


def sample_memory(stopped, peaks):
    # memory.peak covers the cgroup's lifetime. Also record a sampled high
    # water mark for the trial interval, including charged filesystem cache.
    # In a shared cgroup, proportional resident memory attributes fork-shared
    # pages only once and excludes unrelated processes.
    current = CGROUP / "memory.current"
    if not current.exists():
        return
    while True:
        peaks["cgroupSampledBytes"] = max(peaks.get("cgroupSampledBytes", 0), int(current.read_text()))
        by_parent = {}
        for process in Path("/proc").glob("[0-9]*"):
            try:
                parent = int((process / "stat").read_text().rsplit(")", 1)[1].split()[1])
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
            by_parent.setdefault(parent, []).append(int(process.name))
        todo = [os.getpid()]
        resident = 0
        while todo:
            pid = todo.pop()
            todo.extend(by_parent.get(pid, ()))
            try:
                with Path(f"/proc/{pid}/smaps_rollup").open() as mapping:
                    resident += next(int(line.split()[1]) * 1024 for line in mapping if line.startswith("Pss:"))
            except (FileNotFoundError, ProcessLookupError, PermissionError, StopIteration):
                continue
        peaks["processTreePssSampledBytes"] = max(peaks.get("processTreePssSampledBytes", 0), resident)
        if stopped.wait(0.1):
            return


def run(snapshot, method, factors, workers):
    if method == "standalone":
        with ThreadPoolExecutor(max_workers=workers) as pool:
            outcomes = pool.map(lambda f: invoke("score", snapshot, f), factors)
            results = dict(zip((f["id"] for f in factors), outcomes, strict=True))
        # Each distinct successful cold standalone plan must execute one
        # read_columns(features, ...) in its independent numerical process.
        return results, {"decodedFeaturePasses": sum("scores" in score for score in results.values())}
    payload = {"candidates": factors, "workers": workers}
    if method == "batch":
        response = invoke("score-batch", snapshot, payload)
    else:
        response = run_isolation(snapshot, payload)
    return response["results"], {key: value for key, value in response.items() if key != "results"}


def run_isolation(snapshot, payload):
    sys.path.insert(0, str(BRIDGE.parent))
    from score_cache import cache_path

    cancel_dir = snapshot / "cancellations"
    cancel_dir.mkdir()
    factors = payload["candidates"]
    target = factors[1]
    key = cache_path(snapshot, "factor", target["evaluationMode"], target["inputs"],
                     target["code"], target["nanLimit"], target["horizon"]).stem
    stop = Event()

    def cancel_after_block():
        while not stop.wait(0.02):
            # The worker appended this factor's first instrument values.
            if any((snapshot / "score-cache").glob(f"*/{key}/factor")):
                (cancel_dir / target["id"]).touch()
                return

    monitor = Thread(target=cancel_after_block)
    monitor.start()
    try:
        rejected = {**factors[0], "id": "rejected", "code": "def factor(df): return df.iloc[-1]"}
        return invoke("score-batch", snapshot, {**payload, "cancelDir": str(cancel_dir),
                                                "candidates": [*factors, rejected]})
    finally:
        stop.set()
        monitor.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    fixture = commands.add_parser("make-fixture", help="Generate reproducible synthetic bars")
    fixture.add_argument("directory", type=Path, help="New fixture directory")
    fixture.add_argument("--rows", type=int, default=262144)
    fixture.add_argument("--instruments", type=int, default=8)
    trial = commands.add_parser("run", help="Time one scoring trial")
    trial.add_argument("snapshot", type=Path, help="Directory containing features.parquet and labels.parquet")
    trial.add_argument("--method", required=True, choices=("standalone", "batch", "isolation"))
    trial.add_argument("--ready", required=True, type=int, choices=(1, 4, 8, 24))
    trial.add_argument("--workers", type=int, default=1, help="Maximum simultaneous independent calculations")
    trial.add_argument("--expect-rows", type=int, help="Check both row counts before starting")
    trial.add_argument("--scratch", type=Path, help="Temporary-output parent on a filesystem with sufficient space")
    args = parser.parse_args()
    if args.action == "make-fixture":
        if min(args.rows, args.instruments) < 1:
            parser.error("rows and instruments must be positive")
        return make_fixture(args.directory, args.rows, args.instruments)
    if args.workers < 1 or args.method == "isolation" and args.ready < 4:
        parser.error("workers must be positive and isolation requires at least four ready factors")

    import pyarrow.parquet as pq
    source = args.snapshot.resolve(strict=True)
    factors = candidates()[:args.ready]
    with tempfile.TemporaryDirectory(dir=args.scratch) as tmp:
        snapshot = Path(tmp)
        counts = []
        for name in ("features.parquet", "labels.parquet"):
            file = source / name
            counts.append(pq.read_metadata(file).num_rows)
            (snapshot / name).symlink_to(file)
        if counts[0] != counts[1] or args.expect_rows is not None and counts[0] != args.expect_rows:
            parser.error(f"unexpected feature/label row counts: {counts}")
        metadata = pq.read_schema(snapshot / "labels.parquet").metadata or {}
        labels = json.loads(metadata.get(b"PANDAS_ATTRS", b"{}"))
        if labels.get("horizonNs") != 20 * 60_000_000_000 or labels.get("targetField") != "close":
            parser.error("this workload requires native close labels at a 20-minute horizon")
        peak_before = memory_peak()
        swap_source, swap_in, swap_out = swap_stats()
        stopped, sampled = Event(), {}
        monitor = Thread(target=sample_memory, args=(stopped, sampled))
        monitor.start()
        try:
            started = time.monotonic()
            results, diagnostics = run(snapshot, args.method, factors, args.workers)
            elapsed = time.monotonic() - started
        finally:
            stopped.set()
            monitor.join()
        peak_after = memory_peak()
        _, swap_in_after, swap_out_after = swap_stats()
    failures = {key: value.get("failure", "NO_SCORES") for key, value in results.items() if "scores" not in value}
    report = {"method": args.method, "rows": counts[0], "ready": args.ready, "workerLimit": args.workers,
              **diagnostics, "wallSeconds": elapsed, "scoredPerSecond": (len(results) - len(failures)) / elapsed,
              "cgroupPeakBeforeBytes": peak_before, "cgroupPeakAfterBytes": peak_after, **sampled,
              "swapCounter": swap_source, "swapInPages": swap_in_after - swap_in if swap_source else None,
              "swapOutPages": swap_out_after - swap_out if swap_source else None, "failures": failures,
              "scores": {key: value["scores"] for key, value in results.items() if "scores" in value},
              "selectionScores": {key: value["selectionScores"] for key, value in results.items() if "selectionScores" in value},
              "coverage": {key: value["coverage"] for key, value in results.items() if "coverage" in value}}
    print(json.dumps(report, allow_nan=False, sort_keys=True))
    expected = {f["id"] for f in factors}
    if args.method == "isolation":
        expected.add("rejected")
        if failures != {factors[1]["id"]: "CANDIDATE_INTERRUPTED", "rejected": "UNSUPPORTED_FACTOR"}:
            raise SystemExit("candidate isolation did not preserve the requested outcomes")
    elif failures:
        raise SystemExit("one or more timed candidates failed")
    if set(results) != expected:
        raise SystemExit("one or more candidate IDs were lost")


if __name__ == "__main__":
    main()

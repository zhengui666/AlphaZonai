"""Local operator entrypoint for two pinned native diagnostic arms."""
import argparse
from hashlib import sha256
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import stat
import time
from tempfile import TemporaryDirectory

from strategy_receiver import ReceiverError, NAUTILUS, SCHEMA, UUID, normalize_time, package_definition, run_backtest

SOURCE_SIZE = 640_000
INPUT_BYTES = 64 * 1024 * 1024
INPUT_FILES = 512


def require(condition):
    if not condition:
        raise ValueError("Invalid or unpinned paired diagnostic")


def exact_keys(value, keys):
    require(isinstance(value, dict) and set(value) == set(keys.split()))


def unique(pairs):
    value = {}
    for key, item in pairs:
        require(key not in value)
        value[key] = item
    return value


def canonical_digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True,
                             allow_nan=False).encode()).hexdigest()


def runtime_digest():
    root = Path(__file__).resolve().parent
    components = ("strategy_paired_diagnostic.py", "strategy_receiver.py", "strategy_backtest.py",
                  "strategy_terminal_receipt.py", "strategy_cash_audit.py", "strategy_fills.py", "strategy_statistics.py",
                  "session_policy.py", "strategy_session_audit.py")
    return canonical_digest([version("nautilus_trader"),
                             *[[name, sha256((root / name).read_bytes()).hexdigest()] for name in components]])


def owned_json(path, limit):
    p = Path(path)
    require(p.is_absolute() and p.resolve(strict=True) == p)
    with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and not st.st_mode & 0o077 and st.st_size <= limit)
        raw = f.read(limit + 1)
    require(len(raw) <= limit)
    return raw, json.loads(raw, object_pairs_hook=unique)


def snapshot_catalog(catalog, target):
    """Hash the actual bounded bytes copied once for both isolated receivers."""
    root = Path(catalog)
    require(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir())
    paths = []
    size = entries = 0
    def walk_error(error):
        raise error

    for base, dirs, files in os.walk(root, followlinks=False, onerror=walk_error):
        for name in dirs + files:
            p = Path(base) / name
            rel = p.relative_to(root)
            entries += 1
            require(entries <= INPUT_FILES * 2 and len(rel.parts) <= 12 and len(str(rel)) <= 512)
            st = p.lstat()
            require(not p.is_symlink() and (stat.S_ISDIR(st.st_mode) if name in dirs else
                   stat.S_ISREG(st.st_mode) and p.suffix == ".parquet"))
            if name in files:
                paths.append((rel, st.st_size))
                size += st.st_size
                require(size <= INPUT_BYTES and len(paths) <= INPUT_FILES)
    require(bool(paths))
    rows = []
    for rel, expected in sorted(paths):
        source, out = root / rel, target / rel
        require(source.resolve(strict=True) == source)
        out.parent.mkdir(parents=True, exist_ok=True)
        with os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as r, out.open("xb") as w:
            st = os.fstat(r.fileno())
            require(stat.S_ISREG(st.st_mode) and st.st_size == expected)
            h, left = sha256(), expected
            while left:
                block = r.read(min(left, 1024 * 1024))
                require(bool(block))
                h.update(block)
                w.write(block)
                left -= len(block)
            require(not r.read(1))
        out.chmod(0o400)
        rows.append([rel.as_posix(), expected, h.hexdigest()])
    return canonical_digest(rows)


def summarize(receipt, request):
    require((receipt["id"], receipt["kind"], receipt["source"]) ==
            (request["id"], "backtest", request["plan"]["source"]))
    require(receipt["strategy"] == package_definition(request["id"], request["plan"])[1])
    m = receipt["metrics"]
    require("statistics" not in m and "pnl" not in m and "returns" not in m and m["iterations"] > 0)
    t = m["terminalReceipt"]
    require(t["version"] == 1 and t["flat"] == (not t["openPositions"]) and
            t["allOrdersTerminal"] == all(o["terminal"] for o in t["orders"]))
    if not t["flat"] or not t["allOrdersTerminal"] or any(o["status"] in ("REJECTED", "DENIED") for o in t["orders"]):
        outcome = "unresolved_terminal"
    elif m["filledOrders"] == 0:
        require(m["disposition"] == "completed_no_fills")
        outcome = "completed_no_fills"
    else:
        outcome = "completed_with_fills"
    return {"outcome": outcome, "iterations": m["iterations"], "orders": m["orders"],
            "filledOrders": m["filledOrders"], "fillEvents": sum(len(o["fills"]) for o in t["orders"]),
            "openPositions": len(t["openPositions"]), "flat": t["flat"], "allOrdersTerminal": t["allOrdersTerminal"]}


class ArmFailure(Exception):
    def __init__(self, arm, timeout):
        self.stage = arm
        self.status = "timeout" if timeout else "failed"


def replay_arms(scoped, requests, runtime, deadline):
    summaries = {}
    for arm in ("candidate", "control"):
        try:
            require(runtime_digest() == runtime)
            if time.monotonic() >= deadline:
                raise TimeoutError
            receipt = run_backtest(scoped, requests[arm], deadline=deadline)
            summaries[arm] = summarize(receipt, requests[arm])
        except Exception as error:
            timeout = isinstance(error, TimeoutError) or (
                isinstance(error, ReceiverError) and error.code == "STRATEGY_RECEIVER_TIMEOUT")
            raise ArmFailure(arm, timeout) from None
    return summaries


def paired_diagnostic(profile_path, expected_id=None, expected_manifest_sha256=None, seconds=180):
    deadline = time.monotonic() + seconds
    _, profile = owned_json(profile_path, 128_000)
    opt = profile.pop("paired_diagnostic", None)
    exact_keys(opt, "manifest manifest_sha256")
    require(version("nautilus_trader") == NAUTILUS and profile.get("allow_terminal_receipt") is True and
            "backtest" in profile["allow"])
    raw, manifest = owned_json(opt["manifest"], SOURCE_SIZE)
    exact_keys(manifest, "version id profileSha256 inputSha256 runtimeSha256 start end research_end arms")
    if expected_id is not None or expected_manifest_sha256 is not None:
        require(manifest["id"] == expected_id and opt["manifest_sha256"] == expected_manifest_sha256 and
                expected_id is not None and expected_manifest_sha256 is not None)
    require(type(manifest["version"]) is int and manifest["version"] == 1 and UUID.fullmatch(manifest["id"]) and
            sha256(raw).hexdigest() == opt["manifest_sha256"] and canonical_digest(profile) == manifest["profileSha256"] and runtime_digest() == manifest["runtimeSha256"])
    exact_keys(manifest["arms"], "candidate control")
    window = {k: manifest[k] for k in ("start", "end", "research_end")}
    start, end, research_end = (normalize_time(window[k]) for k in ("start", "end", "research_end"))
    require(research_end <= start < end)
    requests = {}
    for arm, spec in manifest["arms"].items():
        exact_keys(spec, "id plan")
        require(UUID.fullmatch(spec["id"]) and spec["id"] != manifest["id"])
        package_definition(spec["id"], spec["plan"])
        require(sha256(spec["plan"]["source"].encode()).hexdigest() == profile["terminal_receipt_source_sha256"])
        requests[arm] = {**spec, **window, "schema": SCHEMA, "kind": "backtest",
                         "allow_zero_fills": True, "include_terminal_receipt": True}
    require(requests["candidate"]["id"] != requests["control"]["id"])
    with TemporaryDirectory(prefix="alpha-paired-input-") as temp:
        target = Path(temp) / "catalog"
        target.mkdir()
        require(snapshot_catalog(profile["catalog"], target) == manifest["inputSha256"])
        scoped = {**profile, "catalog": str(target)}
        summaries = replay_arms(scoped, requests, manifest["runtimeSha256"], deadline)
        require(runtime_digest() == manifest["runtimeSha256"])
    return {"version": 1, "kind": "paired_diagnostic", "id": manifest["id"], "nautilus": NAUTILUS,
            "invariants": {"profileSha256": manifest["profileSha256"], "inputSha256": manifest["inputSha256"],
                           "manifestSha256": opt["manifest_sha256"], "runtimeSha256": manifest["runtimeSha256"], **window},
            "status": "unresolved" if any(x["outcome"] == "unresolved_terminal" for x in summaries.values())
                      else "completed_terminal_diagnostics",
            "coverageAndBudgetAttested": False, "arms": summaries}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    parser.add_argument("--expected-id")
    parser.add_argument("--expected-manifest-sha256")
    parser.add_argument("--seconds", type=int, default=180)
    args = parser.parse_args()
    try:
        require(0 < args.seconds <= 180)
        result = paired_diagnostic(args.profile, args.expected_id, args.expected_manifest_sha256, args.seconds)
    except ArmFailure as error:
        parser.exit(1, json.dumps({"status": error.status, "stage": error.stage}) + "\n")
    except Exception:
        # No arm is published and no untrusted strategy error/body is projected.
        parser.exit(1, json.dumps({"status": "failed", "stage": "prepare"}) + "\n")
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()

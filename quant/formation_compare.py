"""Local label-free comparison of two causal factors on an explicitly frozen quote census."""
import argparse
from datetime import datetime
from hashlib import sha256
import json
import math
from pathlib import Path
from subprocess import TimeoutExpired
import re
from tempfile import TemporaryDirectory
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from bridge import _run_factor, factor_failure

NY = ZoneInfo("America/New_York")
S = 1_000_000_000
MAX_INPUT = 8 * 1024 * 1024
MAX_ROWS = 50_000
PRICE = ("bid_price", "ask_price", "bid_size", "ask_size")
FIELDS = {"instrument", "decisionNs", "tsEventNs", "availableNs", *PRICE}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def pinned(path, expected, cap):
    require(isinstance(expected, str) and re.fullmatch("[0-9a-f]{64}", expected), "invalid digest")

    def unique(pairs):
        out = dict(pairs)
        require(len(out) == len(pairs), "duplicate JSON member")
        return out

    with path.open("rb") as handle:
        raw = handle.read(cap + 1)
    require(len(raw) <= cap and sha256(raw).hexdigest() == expected, "input size or digest mismatch")
    return json.loads(raw, object_pairs_hook=unique,
                      parse_constant=lambda _: require(False, "nonfinite JSON value"))


def ns(value):
    require(isinstance(value, str) and re.fullmatch(r"0|[1-9][0-9]{0,18}", value), "invalid nanosecond clock")
    t = int(value)
    require(t <= (1 << 63) - 1, "clock exceeds exact native range")
    return t


def instrument(value):
    require(isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:/@+-]{1,128}", value),
            "invalid canonical instrument")
    return value


def date_ny(value):
    return datetime.fromtimestamp(value // S, NY).date().isoformat()



def quote_float(value):
    # Freeze evaluator arithmetic before constructing the frame; Pandas must not
    # choose earlier rows' arithmetic dtype from later observations.
    require(type(value) in (int, float), "quote values must be numeric")
    try:
        numeric = float(value)
    except OverflowError:
        raise ValueError("quote value exceeds float64 precision range") from None
    require(math.isfinite(numeric) and (type(value) is not int or int(numeric) == value),
            "quote value is not exactly representable as a finite float64")
    return numeric

def prepare(manifest, raw):
    require(type(manifest.get("version")) is int and manifest["version"] == 1, "unsupported manifest")
    start, end = ns(manifest["startNs"]), ns(manifest["endExclusiveNs"])
    require(start < end, "invalid input interval")
    require(isinstance(manifest["calendar"], str) and 0 < len(manifest["calendar"]) <= 128,
            "invalid calendar identifier")
    require(isinstance(manifest["coverageSha256"], str)
            and re.fullmatch("[0-9a-f]{64}", manifest["coverageSha256"]), "invalid external coverage digest")
    max_age = ns(manifest["maxAgeNs"])
    require(0 < max_age <= 60 * S, "invalid maximum quote age")
    cells = {}
    require(isinstance(manifest["cells"], list) and 1 <= len(manifest["cells"]) <= 256, "cell limit")
    for cell in manifest["cells"]:
        require(set(cell) == {"decisionNs", "dateNY", "censusAsOfNs", "eligible"}, "invalid census shape")
        t = ns(cell["decisionNs"])
        require(t not in cells and start <= t < end and date_ny(t) == cell["dateNY"], "ambiguous date or decision clock")
        names = cell["eligible"]
        if names is None:
            require(cell["censusAsOfNs"] is None, "unknown census cannot claim an availability time")
        else:
            require(isinstance(names, list) and len(names) <= MAX_ROWS, "invalid census")
            require(len({instrument(x) for x in names}) == len(names) and ns(cell["censusAsOfNs"]) < t,
                    "duplicate instruments or future census")
        cells[t] = (cell["dateNY"], None if names is None else sorted(names))
    require(isinstance(raw, list) and len(raw) <= MAX_ROWS, "row limit")
    panel = {}
    for row in raw:
        require(isinstance(row, dict) and set(row) == FIELDS, "non-quote or unrecognized input field")
        t, event, seen = (ns(row[key]) for key in ("decisionNs", "tsEventNs", "availableNs"))
        name = instrument(row["instrument"])
        require(start <= t < end and 0 <= event <= seen < t and t - event <= max_age,
                "quote not causally available or stale at exact decision")
        values = [quote_float(row[k]) for k in PRICE]
        require(0 < values[0] <= values[1] and min(values[2:]) > 0, "invalid quote")
        require((t, name) not in panel, "duplicate exact quote/decision key")
        panel[t, name] = (event, seen, *values)
    keys = sorted(panel)
    frame = pd.DataFrame([(t, key, *panel[t, key]) for t, key in keys],
                         columns=("ts", "instrument", "ts_event", "ts_init", *PRICE))
    if keys:
        clocks = ([t for t, _ in keys], [panel[key][0] for key in keys], [panel[key][1] for key in keys])
        require(all(frame[field].dtype == np.dtype("int64") and frame[field].tolist() == values
                    for field, values in zip(("ts", "ts_event", "ts_init"), clocks)),
                "native clock resolution lost")
        require(all(frame[field].dtype == np.dtype("float64") for field in PRICE),
                "native quote precision changed")
        frame["quote_mid"] = frame["bid_price"] / 2 + frame["ask_price"] / 2
    return cells, keys, frame


def run_arm(arm, base, features, keys):
    require(set(arm) == {"source", "sourceSha256", "direction"}
            and type(arm["direction"]) is int and arm["direction"] in (-1, 1), "invalid frozen arm")
    code = arm["source"].encode()
    require(0 < len(code) <= 32_000 and sha256(code).hexdigest() == arm["sourceSha256"],
            "factor source digest mismatch")
    if not keys:
        return "no_input"
    base.mkdir()
    script = base / "source.py"
    script.write_bytes(code)
    try:
        # Native per-instrument mode disallows cross-sectional ranks in source.
        # Only the trusted kernel receives strict quote fields, never labels.
        process = _run_factor(script, features, timeout=30)
        if process.returncode:
            failure = factor_failure(process, arm["source"])["failure"]
            return {"UNSUPPORTED_FACTOR": "unsupported_formula", "FACTOR_INPUT": "missing_input",
                    "EVALUATOR_TIMEOUT": "timeout", "EVALUATOR_RESOURCE": "resource_limit"}.get(failure, "runtime_error")
    except TimeoutExpired:
        return "timeout"
    except (RuntimeError, OSError):
        return "evaluator_unavailable"
    try:
        values = np.load(base / "values.npy", allow_pickle=False)
        flags = base / "abstain.npy"
        abstain = np.load(flags, allow_pickle=False) if flags.exists() else np.zeros(len(keys), dtype=bool)
    except (OSError, ValueError, EOFError):
        return "invalid_output"
    if (values.shape != abstain.shape or values.shape != (len(keys),)
            or abstain.dtype != np.dtype("bool") or values.dtype.kind not in "fiu"):
        return "invalid_output"
    return {key: ("abstained" if flag else "finite" if np.isfinite(value) else "missing",
                  float(value) * arm["direction"]) for key, value, flag in zip(keys, values, abstain)}


def summary(cells, keys, arms, k):
    present = set(keys)
    rows = []
    for t, (day, names) in sorted(cells.items()):
        row = {"decisionNs": str(t), "dateNY": day, "expected": None if names is None else len(names)}
        rows.append(row)
        if names is None:
            row.update(status="unknown", reason="census_unavailable")
            continue
        if not names:
            row.update(status="verified_empty", observed=0, common=0)
            continue
        observed = [name for name in names if (t, name) in present]
        row.update(observed=len(observed), missingInput=len(names) - len(observed))
        for label, a in zip(("candidate", "baseline"), arms):
            if isinstance(a, str) or not observed:
                row[label] = {"reason": a if isinstance(a, str) else "no_input"}
            else:
                row[label] = {code: sum(a[t, name][0] == code for name in observed)
                              for code in ("finite", "abstained", "missing")}
        if not observed or any(isinstance(a, str) for a in arms):
            row.update(status="unknown", reason="arm_unavailable", common=None)
            continue
        common = [name for name in observed if all(a[t, name][0] == "finite" for a in arms)]
        row["common"] = len(common)
        if row["missingInput"] or any(row[label]["missing"] for label in ("candidate", "baseline")):
            row.update(status="unknown", reason="incomplete_common_support")
        elif len(common) < k:
            row.update(status="below_quota")
        else:
            selected = [sorted(common, key=lambda n: (-a[t, n][1], n))[:k] for a in arms]
            row.update(status="quota_ready", quota=k, overlap=len(set(selected[0]) & set(selected[1])),
                       commonDigest=digest(common), candidateDigest=digest(selected[0]),
                       baselineDigest=digest(selected[1]))
    return rows


def compare(manifest_path, manifest_sha, input_path):
    manifest = pinned(manifest_path, manifest_sha, 1024 * 1024)
    raw = pinned(input_path, manifest["inputSha256"], MAX_INPUT)
    k = manifest["quota"]
    require(type(k) is int and 1 <= k <= MAX_ROWS, "invalid fixed rank quota")
    cells, keys, frame = prepare(manifest, raw)
    with TemporaryDirectory(prefix="alpha-formation-") as tmp:
        base = Path(tmp)
        features = base / "quotes.parquet"
        if keys:
            frame.to_parquet(features, index=False)
        arms = [run_arm(manifest[name], base / name, features, keys) for name in ("candidate", "baseline")]
    scope_keys = ("inputSha256", "calendar", "coverageSha256", "quota",
                  "startNs", "endExclusiveNs", "maxAgeNs")
    return {"version": 1, "scope": "local_label_free_quote_formation", "manifestSha256": manifest_sha,
            **{key: manifest[key] for key in scope_keys},
            "arms": {arm: {key: manifest[arm][key] for key in ("sourceSha256", "direction")}
                     for arm in ("candidate", "baseline")},
            "cells": summary(cells, keys, arms, k)}


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("--manifest", type=Path, required=True)
    p.add_argument("--manifest-sha256", required=True)
    p.add_argument("--input", type=Path, required=True)
    args = p.parse_args()
    print(json.dumps(compare(args.manifest, args.manifest_sha256, args.input), allow_nan=False))

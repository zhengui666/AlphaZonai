"""Local checks shared by research review and scoring. Never execute the candidate."""

import ast
import json
from pathlib import Path
import sys


def source_problem(source):
    try:
        tree = ast.parse(source)
        # Parsing alone accepts constructs such as return outside a function.
        compile(tree, "candidate.py", "exec", dont_inherit=True)
    except SyntaxError as exc:
        where = f" at line {exc.lineno}, column {exc.offset}" if exc.lineno is not None else ""
        return {"failure":"FACTOR_INPUT", "detail":f"SyntaxError{where}: {exc.msg[:200]}"}
    except UnicodeEncodeError:
        return {"failure":"FACTOR_INPUT", "detail":"The submitted Python source contains invalid Unicode."}
    if not any(isinstance(n, ast.FunctionDef) and n.name == "factor" for n in tree.body):
        return {"failure":"FACTOR_ENTRY", "detail":"Define a top-level Python function named factor(df)."}
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
            continue
        method = node.func.attr
        if method in {"bfill", "backfill"}:
            return {"failure":"LOOKAHEAD", "detail":f"Line {node.lineno}: {method}() fills earlier rows from future observations."}
        if method in {"shift", "diff", "pct_change"}:
            arguments = [*node.args, *(kw.value for kw in node.keywords if kw.arg == "periods")]
            if any(isinstance(arg, ast.UnaryOp) and isinstance(arg.op, ast.USub) for arg in arguments):
                return {"failure":"LOOKAHEAD", "detail":f"Line {node.lineno}: {method}() with a negative lag reads future observations."}
    return None


def input_eligibility(features, inputs, labels, decisions):
    import numpy as np
    import pandas as pd
    import pyarrow.parquet as pq

    schema = pq.read_schema(features)
    fields = inputs.get("fields", [])
    if any(name not in schema.names for name in fields):
        return np.zeros(len(labels), dtype=bool)
    keys = ["instrument", "bar_type"] if "bar_type" in schema.names else ["instrument"]
    columns = {"ts", *keys, *fields}
    age = inputs.get("maxAgeSeconds")
    if age is not None and "ts_event" in schema.names:
        columns.add("ts_event")
    native = pd.read_parquet(features, columns=list(columns))
    received = native.ts.to_numpy(dtype=np.int64)
    valid = native.instrument.notna().to_numpy(copy=True)
    packed = json.loads((schema.metadata or {}).get(b"alphazonai.msgpack", b"[]"))
    for name in fields:
        values = native[name]
        if name in packed:
            import msgspec
            values = values.map(msgspec.msgpack.decode)
        valid &= (np.isfinite(values.to_numpy(dtype=float, na_value=np.nan)) if pd.api.types.is_numeric_dtype(values)
                  else values.notna().to_numpy())
    if age is not None:
        event = native.get("ts_event", native.ts)
        observed = event.to_numpy(dtype=np.int64, na_value=pd.NaT.value)
        delay = received - observed
        valid &= event.notna().to_numpy() & (delay >= 0) & (delay <= age * 1_000_000_000)

    oldest = received
    minimum = inputs.get("minHistory", 1)
    if minimum > 1:
        # The snapshot retains receipt order within each stream, including ties.
        oldest = received.copy()
        enough = np.zeros(len(native), dtype=bool)
        for indices in native.groupby(keys, sort=False).indices.values():
            history = indices[valid[indices]]
            if len(history) >= minimum:
                ready = history[minimum-1:]
                enough[ready] = True
                oldest[ready] = received[history[:len(ready)]]
        valid = enough
    rows = pd.read_parquet(decisions, columns=["source_row"]).source_row.to_numpy(dtype=int) if decisions else slice(None)
    scoring_ts = labels.ts.to_numpy(dtype=np.int64)
    eligible = valid[rows]
    if age is not None:
        eligible &= scoring_ts - observed[rows] <= age * 1_000_000_000
    if "windowSeconds" in inputs:
        eligible &= scoring_ts - oldest[rows] <= inputs["windowSeconds"] * 1_000_000_000
    return eligible


def scoring_inputs(data, max_nan, evaluation_mode, inputs):
    import pandas as pd
    from score import evaluate

    decisions = data / "decisions.parquet" if evaluation_mode == "cross_sectional" else None
    labels = pd.read_parquet(data / ("decision_labels.parquet" if decisions else "labels.parquet"))
    decision_coverage = {}
    if decisions:
        decision_coverage = {"decisionRows": len(labels), "decisionLabelRows": int(labels.target.count()), **labels.attrs}
    if inputs and not labels.empty:
        labels["inputEligible"] = input_eligibility(data / "features.parquet", inputs, labels, decisions)
    estimate = evaluate(labels, max_nan=max_nan, evaluation_mode=evaluation_mode, inputs=inputs)
    if "failure" in estimate:
        estimate["coverage"].update(decision_coverage)
        return labels, decision_coverage, estimate
    return labels, decision_coverage, None


def snapshot_facts(native, mode_labels):
    """Record cases where every row meets a simple declaration, once per snapshot."""
    import numpy as np
    import pandas as pd
    from score import evaluate

    if native.empty or native.instrument.hasnans:
        return None
    supported = [mode for mode, labels in mode_labels if "failure" not in evaluate(labels, evaluation_mode=mode)]
    if not supported:
        return None
    # Numeric Arrow columns round-trip without object decoding. More complex
    # types and partial columns use the ordinary per-row eligibility checks.
    complete = [name for name, values in native.items() if pd.api.types.is_numeric_dtype(values.dtype)
                and np.isfinite(values.to_numpy(dtype=float, na_value=np.nan)).all()]
    return {"supportedModes": supported, "completeFields": complete}


def preflight(data, source, max_nan, evaluation_mode=None, inputs=None, facts=None):
    problem = source_problem(source)
    requirements = inputs or {}
    known_eligible = (facts and evaluation_mode in facts["supportedModes"]
                      and requirements.keys() <= {"fields", "minHistory"} and requirements.get("minHistory", 1) == 1
                      and set(requirements.get("fields", [])) <= set(facts["completeFields"]))
    # If eligibility is unknown, preserve the evaluator's terminal diagnosis
    # before spending a model call on review or repair. Old snapshots have no facts.
    if not known_eligible and (inputs or (problem and evaluation_mode)):
        _, _, infeasible = scoring_inputs(data, max_nan, evaluation_mode, inputs)
        if infeasible:
            return infeasible
    return problem or {}


if __name__ == "__main__":
    cfg = json.load(sys.stdin)
    result = preflight(Path(sys.argv[1]), cfg["code"], cfg["nanLimit"], cfg.get("evaluationMode"),
                       cfg.get("inputs"), cfg.get("preflightFacts"))
    print(json.dumps(result, allow_nan=False))

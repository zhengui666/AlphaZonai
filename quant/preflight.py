"""Local checks shared by research review and scoring. Never execute the candidate."""

import json
from pathlib import Path
import sys

FACTOR_RUNTIME_VERSION = "causal-v1"


def source_problem(source):
    # The compiler has only standard-library dependencies, including during early review.
    if __name__ == "__main__" and sys.flags.isolated:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
    from causal import FactorSyntax, compile_factor
    try:
        compile_factor(source)
    except FactorSyntax as exc:
        return exc.problem
    return None


def eligibility_columns(inputs):
    columns = {"ts", "instrument", "bar_type", *inputs.get("fields", [])}
    if "maxAgeSeconds" in inputs:
        columns.add("ts_event")
    return columns


def block_eligibility(native, labels, inputs, *, rows=slice(None)):
    """Evaluate input availability on complete native histories in physical receipt order."""
    import numpy as np
    import pandas as pd

    fields = inputs.get("fields", [])
    if any(name not in native for name in fields):
        return np.zeros(len(labels), dtype=bool)
    keys = ["instrument", "bar_type"] if "bar_type" in native else ["instrument"]
    age = inputs.get("maxAgeSeconds")
    received = native.ts.to_numpy(dtype=np.int64)
    valid = native.instrument.notna().to_numpy(copy=True)
    for name in fields:
        values = native[name]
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
    scoring_ts = labels.ts.to_numpy(dtype=np.int64)
    eligible = valid[rows]
    if age is not None:
        eligible &= scoring_ts - observed[rows] <= age * 1_000_000_000
    if "windowSeconds" in inputs:
        eligible &= scoring_ts - oldest[rows] <= inputs["windowSeconds"] * 1_000_000_000
    return eligible


def input_eligibility(features, inputs, labels, decisions):
    import numpy as np
    import pandas as pd
    import pyarrow.parquet as pq
    from factor import decode_native_fields

    schema = pq.read_schema(features)
    if any(name not in schema.names for name in inputs.get("fields", [])):
        return np.zeros(len(labels), dtype=bool)
    columns = eligibility_columns(inputs).intersection(schema.names)
    native = decode_native_fields(pd.read_parquet(features, columns=list(columns)), schema.metadata)
    rows = pd.read_parquet(decisions, columns=["source_row"]).source_row.to_numpy(dtype=int) if decisions else slice(None)
    return block_eligibility(native, labels, inputs, rows=rows)


def _time_series_preflight(data, path, max_nan, inputs):
    """Build the shared input cache without loading the full native or label frame."""
    from tempfile import TemporaryDirectory
    import numpy as np
    import pyarrow.parquet as pq
    from score import TimeSeriesScore
    from score_cache import save_aligned_entry
    from snapshot_blocks import instrument_blocks

    score = TimeSeriesScore(max_nan, inputs)
    rows = pq.read_metadata(data / "labels.parquet").num_rows
    with TemporaryDirectory(prefix="preflight-", dir=path.parent) as temp:
        scratch = Path(temp)
        mask = np.memmap(scratch / "eligible.bool", dtype=np.bool_, mode="w+", shape=rows) if inputs and rows else None
        for ordinals, native, labels in instrument_blocks(data, eligibility_columns(inputs or {}), scratch):
            if mask is not None:
                eligible = block_eligibility(native, labels, inputs)
                mask[ordinals] = eligible
                labels["inputEligible"] = eligible
            score.update_inputs(labels)
            del ordinals, native, labels
        failure = score.input_failure()
        # The mask is already in physical order, so there is no row-sized
        # in-memory permutation or full Arrow/Pandas frame to materialize.
        save_aligned_entry(path, {}, {"inputEligible": mask} if mask is not None else {}, range(rows), [{}, failure])
    return failure


def scoring_inputs(data, max_nan, evaluation_mode, inputs, *, with_labels=True):
    import pandas as pd
    from score import evaluate
    from score_cache import cache_entry, label_file, read_entry, save_entry

    decisions = data / "decisions.parquet" if evaluation_mode == "cross_sectional" else None
    with cache_entry(data, "inputs", evaluation_mode, inputs, max_nan) as path:
        if path.exists():
            (coverage, failure), cached = read_entry(path)
            labels = pd.read_parquet(data / label_file(evaluation_mode)) if with_labels else None
            if labels is not None and cached.schema_arrow.names:
                labels["inputEligible"] = cached.read().column("inputEligible").to_numpy()
            return labels, coverage, failure
        if not with_labels and evaluation_mode == "time_series":
            return None, {}, _time_series_preflight(data, path, max_nan, inputs)
        labels = pd.read_parquet(data / label_file(evaluation_mode))
        coverage = {"decisionRows": len(labels), "decisionLabelRows": int(labels.target.count()), **labels.attrs} if decisions else {}
        columns = {}
        if inputs and not labels.empty:
            columns["inputEligible"] = input_eligibility(data / "features.parquet", inputs, labels, decisions)
            labels["inputEligible"] = columns["inputEligible"]
        estimate = evaluate(labels, max_nan=max_nan, evaluation_mode=evaluation_mode, inputs=inputs)
        failure = estimate if "failure" in estimate else None
        if failure:
            failure["coverage"].update(coverage)
        save_entry(path, columns, [coverage, failure])
        return labels if with_labels else None, coverage, failure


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
        _, _, infeasible = scoring_inputs(data, max_nan, evaluation_mode, inputs, with_labels=False)
        if infeasible:
            return infeasible
    return problem or {}


if __name__ == "__main__":
    cfg = json.load(sys.stdin)
    result = preflight(Path(sys.argv[1]), cfg["code"], cfg["nanLimit"], cfg.get("evaluationMode"),
                       cfg.get("inputs"), cfg.get("preflightFacts"))
    print(json.dumps(result, allow_nan=False))

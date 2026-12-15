"""Local checks shared by research review and scoring. Never execute the candidate."""

import json
from pathlib import Path
import sys

if __name__ == "__main__" and sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from factor_plan import field_catalog, inspect_source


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
    with cache_entry(data, "inputs", evaluation_mode, inputs) as path:
        if path.exists():
            (coverage, failure), cached = read_entry(path)
            labels = pd.read_parquet(data / label_file(evaluation_mode)) if with_labels else None
            if labels is not None and cached.schema_arrow.names:
                labels["inputEligible"] = cached.read().column("inputEligible").to_numpy()
            return labels, coverage, failure
        if not with_labels and evaluation_mode == "time_series":
            return None, {}, _time_series_preflight(data, path, max_nan, inputs)
        labels = pd.read_parquet(data / label_file(evaluation_mode))
        coverage = {}
        if decisions:
            warmup = int(labels.warmup.sum()) if "warmup" in labels else 0
            coverage = {"decisionRows": len(labels) - warmup, "decisionLabelRows": int(labels.target.count()), **labels.attrs}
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
    """A measured empty mode list is different from missing or unmeasured facts."""
    import numpy as np
    import pandas as pd
    from score import snapshot_support

    modes = {mode: snapshot_support(labels, mode) for mode, labels in mode_labels}
    # Numeric Arrow columns round-trip without object decoding. More complex
    # types and partial columns use the ordinary per-row eligibility checks.
    complete = [name for name, values in native.items() if not native.empty and pd.api.types.is_numeric_dtype(values.dtype)
                and np.isfinite(values.to_numpy(dtype=float, na_value=np.nan)).all()]
    return {"supportedModes": [k for k, v in modes.items() if v["status"] == "supported"],
            "completeFields": complete, "modes": modes}


def preflight(data, source, max_nan, evaluation_mode, inputs=None, facts=None, catalog=None):
    requirements = inputs or {}
    known_eligible = (facts and evaluation_mode in facts["supportedModes"]
                      and requirements.keys() <= {"fields", "minHistory"} and requirements.get("minHistory", 1) == 1
                      and set(requirements.get("fields", [])) <= set(facts["completeFields"]))
    support = (facts or {}).get("modes", {}).get(evaluation_mode, {})
    if support.get("status") == "insufficient":
        code = "INSUFFICIENT_TIME_SERIES" if evaluation_mode == "time_series" else "INSUFFICIENT_CROSS_SECTIONS"
        return {"failure": code, "detail": support["detail"]}
    if not known_eligible and (inputs or (data / "labels.parquet").exists()):
        _, _, infeasible = scoring_inputs(data, max_nan, evaluation_mode, inputs, with_labels=False)
        if infeasible:
            return infeasible
    if catalog is None and (data / "features.parquet").exists():
        import pyarrow.parquet as pq
        decisions = data / "decisions.parquet"
        fields = pq.read_schema(decisions).names if evaluation_mode == "cross_sectional" and decisions.exists() else []
        catalog = field_catalog(pq.read_schema(data / "features.parquet").names, evaluation_mode,
                                quote_panel="quote_mid" in fields, roster_value="roster_value" in fields)
    return inspect_source(source, evaluation_mode, catalog)


if __name__ == "__main__":
    cfg = json.load(sys.stdin)
    mode = cfg["evaluationMode"]
    result = preflight(Path(sys.argv[1]), cfg["code"], cfg["nanLimit"], mode,
                       cfg.get("inputs"), cfg.get("preflightFacts"), cfg.get("fieldCatalog", {}).get(mode))
    print(json.dumps(result, allow_nan=False))

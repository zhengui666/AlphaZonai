"""Trusted entry point inside the candidate sandbox."""
import json
import sys
import numpy as np
import pandas as pd
import pyarrow.parquet as pq

source, data, *decision_file = sys.argv[1:]
scope = {}


def candidate_error(exc):
    # Return the location in the submitted code. Exception messages and logs
    # can contain feature values and are not part of the repair protocol.
    line = 0
    tb = exc.__traceback__
    while tb is not None:
        if tb.tb_frame.f_code.co_filename == "<factor>":
            line = tb.tb_lineno
        tb = tb.tb_next
    raise SystemExit(f"FACTOR_RUNTIME {type(exc).__name__} {line}")


table = pq.read_table(data)
frame = table.to_pandas()
packed = json.loads((table.schema.metadata or {}).get(b"alphazonai.msgpack", b"[]"))
if packed:
    import msgspec
    for name in packed:
        frame[name] = frame[name].map(msgspec.msgpack.decode)
del table
frame = frame.set_index(["ts", "instrument"])


def run(fn, df, allow_abstain):
    with np.errstate(over="raise", invalid="raise", divide="raise", under="ignore"):
        try:
            output = fn(df.copy(deep=True))
        except (Exception, SystemExit) as exc:
            candidate_error(exc)
    abstain = None
    if allow_abstain and isinstance(output, pd.DataFrame):
        if len(output.columns) != 2 or set(output.columns) != {"factor", "abstain"}:
            raise SystemExit("OUTPUT_ALIGNMENT_TYPE")
        flags = output["abstain"]
        if not pd.api.types.is_bool_dtype(flags.dtype) or flags.isna().any():
            raise SystemExit("ABSTAIN_TYPE")
        abstain = flags.to_numpy(dtype=bool)
        output = output["factor"]
    if not isinstance(output, pd.Series):
        raise SystemExit("OUTPUT_ALIGNMENT_TYPE")
    if not output.index.equals(df.index):
        raise SystemExit("OUTPUT_ALIGNMENT_INDEX")
    try:
        if output.dtype == object:
            output = output.mask(output.isna(), np.nan)
        output = output.astype(float).to_numpy()
    except (TypeError, ValueError, OverflowError):
        raise SystemExit("FACTOR_NONNUMERIC")
    if np.isinf(output).any():
        raise SystemExit("NON_FINITE")
    if abstain is not None:
        if np.isfinite(output[abstain]).any():
            raise SystemExit("ABSTAIN_VALUE")
        return np.column_stack((output, abstain))
    return output


def same_output(before, after):
    return before.shape == after.shape and np.allclose(before, after, rtol=1e-8, atol=1e-10, equal_nan=True)


def checked(fn, df, allow_abstain):
    base = run(fn, df, allow_abstain)
    ts = df.index.get_level_values("ts")
    cutoffs = ts.unique().sort_values()
    if len(cutoffs) < 2:
        return base
    idx = sorted({int((len(cutoffs)-1)*x) for x in (.25, .5, .75)})
    for i in idx:
        keep = ts <= cutoffs[i]
        prefix = base[keep]
        if not same_output(prefix, run(fn, df[keep], allow_abstain)):
            raise SystemExit("LOOKAHEAD_PREFIX")
        changed = df.copy()
        future = ~keep
        for name, values in df.items():
            later = values[future]
            # Preserve native types, including nested metadata and integer timestamps.
            perturbed = later * 1.11 if pd.api.types.is_float_dtype(values) else later.iloc[::-1]
            changed.loc[future, name] = perturbed.array
        if not same_output(prefix, run(fn, changed, allow_abstain)[keep]):
            raise SystemExit("LOOKAHEAD_PERTURBATION")
    return base


def checked_entry(entry, df):
    try:
        fn = scope.get(entry)
        if not callable(fn):
            raise SystemExit("FACTOR_ENTRY")
        return checked(fn, df, allow_abstain=entry == "factor")
    except SystemExit as exc:
        raise SystemExit(f"{entry}: {exc}") from None


if decision_file:
    quotes = pd.read_parquet(decision_file[0]).set_index(["ts", "instrument"]).sort_index()
    rows = quotes.pop("source_row").to_numpy(dtype=int)
    # Source positions refer to the full, stably ordered native snapshot.
    panel = frame.iloc[rows].copy()
    panel.index = quotes.index
else:
    frame = frame.sort_index()

with open(source, encoding="utf8") as f:
    program = f.read()
# At this point the trusted worker has loaded its dependencies and snapshot.
print("ALPHA_FACTOR_READY", file=sys.stderr, flush=True)
try:
    exec(compile(program, "<factor>", "exec"), scope)
except (Exception, SystemExit) as exc:
    candidate_error(exc)

if decision_file:
    if "event_signal" in scope:
        quotes["event_signal"] = checked_entry("event_signal", frame)[rows]
    for name in quotes.columns.intersection(panel.columns):
        alias = "native." + name
        while alias in panel.columns:
            alias = "native." + alias
        panel.rename(columns={name: alias}, inplace=True)
    frame = pd.concat([panel, quotes], axis=1)
values = checked_entry("factor", frame)
abstain = None
if values.ndim == 2:
    abstain = values[:, 1].astype(bool).tolist()
    values = values[:, 0]
result = [float(x) if np.isfinite(x) else None for x in values]
print(json.dumps(result if abstain is None else {"values": result, "abstain": abstain}, allow_nan=False))

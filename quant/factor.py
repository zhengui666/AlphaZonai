"""Trusted entry point inside the candidate sandbox."""
import json
import sys
import numpy as np
import pandas as pd
import pyarrow.parquet as pq

source, data, *decision_file = sys.argv[1:]
scope = {}
with open(source, encoding="utf8") as f:
    exec(compile(f.read(), "<factor>", "exec"), scope)
table = pq.read_table(data)
frame = table.to_pandas()
packed = json.loads((table.schema.metadata or {}).get(b"alphazonai.msgpack", b"[]"))
if packed:
    import msgspec
    for name in packed:
        frame[name] = frame[name].map(msgspec.msgpack.decode)
del table
frame = frame.set_index(["ts", "instrument"])


def run(fn, df):
    with np.errstate(over="raise", invalid="raise", divide="raise", under="ignore"):
        output = fn(df.copy(deep=True))
    if not isinstance(output, pd.Series) or not output.index.equals(df.index):
        raise ValueError("OUTPUT_ALIGNMENT")
    output = output.astype(float).to_numpy()
    if np.isinf(output).any():
        raise ValueError("NON_FINITE")
    return output


def checked(fn, df):
    base = run(fn, df)
    ts = df.index.get_level_values("ts")
    cutoffs = ts.unique().sort_values()
    if len(cutoffs) < 2:
        return base
    idx = sorted({int((len(cutoffs)-1)*x) for x in (.25, .5, .75)})
    for i in idx:
        keep = ts <= cutoffs[i]
        if not np.allclose(base[keep], run(fn, df[keep]), rtol=1e-8, atol=1e-10, equal_nan=True):
            raise ValueError("LOOKAHEAD")
        changed = df.copy()
        future = ~keep
        for name, values in df.items():
            later = values[future]
            # Preserve native types, including nested metadata and integer timestamps.
            perturbed = later * 1.11 if pd.api.types.is_float_dtype(values) else later.iloc[::-1]
            changed.loc[future, name] = perturbed.array
        if not np.allclose(base[keep], run(fn, changed)[keep], rtol=1e-8, atol=1e-10, equal_nan=True):
            raise ValueError("LOOKAHEAD")
    return base


if decision_file:
    quotes = pd.read_parquet(decision_file[0]).set_index(["ts", "instrument"]).sort_index()
    rows = quotes.pop("source_row").to_numpy(dtype=int)
    # Source positions refer to the full, stably ordered native snapshot.
    panel = frame.iloc[rows].copy()
    panel.index = quotes.index
    if "event_signal" in scope:
        quotes["event_signal"] = checked(scope["event_signal"], frame)[rows]
    for name in quotes.columns.intersection(panel.columns):
        alias = "native." + name
        while alias in panel.columns:
            alias = "native." + alias
        panel.rename(columns={name: alias}, inplace=True)
    frame = pd.concat([panel, quotes], axis=1)
else:
    frame = frame.sort_index()
values = checked(scope["factor"], frame)
print(json.dumps([float(x) if np.isfinite(x) else None for x in values], allow_nan=False))

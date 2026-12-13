"""Run inside the built image without network, market data, or credentials."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import sys

import numpy as np
import pandas as pd

QUANT = Path(__file__).resolve().parent.parent / "quant"
sys.path.insert(0, str(QUANT))
from bridge import sandbox_available, score

assert sandbox_available(), "The deployed image cannot open the candidate sandbox"
random = np.random.default_rng(31)
with TemporaryDirectory() as tmp:
    state = Path(tmp)
    rows = []
    for t in range(120):
        for i in range(40):
            rows.append((t, str(i), float(i + t + 1), float(t) + random.normal(0, 1 + i / 10)))
    data = pd.DataFrame(rows, columns=["ts", "instrument", "close", "target"])
    data.drop(columns="target").to_parquet(state / "features.parquet", index=False)
    data.drop(columns="close").to_parquet(state / "labels.parquet", index=False)
    source = "def factor(df): return df.close / 2"
    result = score(state, source, 0.3, "time_series")
    assert result.get("scores", {}).get("ic", 0) > 0.8, result
    rejection = score(state, "def factor(df):\n    return df.close * df.close.mean()\n", 0.3, "time_series")
    assert rejection.get("failure") == "LOOKAHEAD", rejection
    forbidden = score(state, "def factor(df): return open('/work/features.parquet').read()", 0.3, "time_series")
    assert forbidden.get("failure") == "UNSUPPORTED_FACTOR", forbidden
    candidates = [{"id": name, "evaluationMode": "time_series", "nanLimit": 0.3, "code": source}
                  for name, source in (("clock", "def factor(df): return df.ts"),
                                       ("lagged", "def factor(df): return -lag(df.ts, 1)"))]
    batch = json.loads(subprocess.check_output(
        [sys.executable, str(QUANT / "bridge.py"), "score-batch", str(state)],
        input=json.dumps({"candidates": candidates, "workers": 2}), text=True, timeout=60))
    assert batch["decodedFeaturePasses"] == batch["decodedLabelPasses"] == 1, batch
    assert batch["results"]["clock"]["coverage"]["samples"] == len(data), batch
    assert batch["results"]["lagged"]["coverage"]["samples"] == len(data) - 40, batch
print("Built-image isolated factor execution, leakage rejection and batch scoring passed")

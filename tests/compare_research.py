"""Alternate baseline and updated studies. Only use a synthetic benchmark profile."""
import json
import os
from pathlib import Path
import resource
import statistics
import subprocess
import sys

baseline, profile = map(Path, sys.argv[1:])
current = Path(__file__).resolve().parents[1]
versions = [('baseline', baseline), ('updated', current)]
rows = []
for sample in range(6):
    for label, root in (versions if sample % 2 == 0 else reversed(versions)):
        env = os.environ.copy()
        if label == 'updated':
            env['ALPHA_BACKTEST_CONCURRENCY'] = '3'
        else:
            env.pop('ALPHA_BACKTEST_CONCURRENCY', None)
        before = resource.getrusage(resource.RUSAGE_CHILDREN)
        raw = subprocess.check_output(['node', root/'tests/bench-research.mjs', profile, '1'], env=env)
        after = resource.getrusage(resource.RUSAGE_CHILDREN)
        cpu = after.ru_utime + after.ru_stime - before.ru_utime - before.ru_stime
        data = dict(json.loads(raw), version=label, sample=sample, cpu=cpu)
        rows.append(data)
        assert data['digest'] == rows[0]['digest'], 'Study receipts diverged'
        print(json.dumps(data), flush=True)

for label, _ in versions:
    measured = [row for row in rows if row['sample'] and row['version'] == label]
    print(label, {k: statistics.median(row[k] for row in measured)
                  for k in ('ms', 'calls', 'peak', 'receiverMs', 'cpu')})

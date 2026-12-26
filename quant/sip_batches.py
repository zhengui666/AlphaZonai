"""Balance one session of SIP backfill requests by prior trade counts."""

import json
from pathlib import Path


def volumes(month):
    # The roster can change in place when a symbol stops trading mid-month.
    picks = json.loads(Path("ranked", month + ".json").read_text())
    return {
        symbol: pick["trades"]
        for pick in picks
        for symbol in (pick["symbol"], pick.get("replaces", pick["symbol"]))
    }


def balanced(tasks, size):
    if not tasks:
        return []
    load = volumes(tasks[0][1][:7])
    batches = [[] for _ in range((len(tasks) + size - 1) // size)]
    totals = [0] * len(batches)
    for task in sorted(tasks, key=lambda t: -load[t[0]]):
        i = min((i for i, batch in enumerate(batches) if len(batch) < size), key=totals.__getitem__)
        batches[i].append(task)
        totals[i] += load[task[0]]
    return [batch for _, batch in sorted(zip(totals, batches), reverse=True)]

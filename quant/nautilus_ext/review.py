"""Combine immutable native ReportProvider captures. No signal code or price reconstruction."""
from collections import Counter, defaultdict
import json
import sys


def group_summary(captures, period):
    # Captures carry UTC nanosecond strings. Preserve input order for provenance.
    first = captures[0]
    ordered = sorted(captures, key=lambda r: r['id'])
    ordered.sort(key=lambda r: r['asOf'], reverse=True)
    executions, cycles = {}, set()
    duplicate = 0
    positions = []
    start, end = period or ('', '')
    for row in ordered if period else captures:
        low, high = row['coverage'], row['asOf']
        for index, (time, instrument, order, trade, price, quantity, status, amount, currency) in enumerate(row['fills']):
            if not low <= time <= high or period and not start <= time < end:
                continue
            key = instrument, order, trade, time
            terms = price, quantity, status, amount, currency
            if key in executions:
                duplicate += 1
                old = executions[key]
                old['conflict'] |= old['terms'] != terms
            else:
                executions[key] = dict(owner=row['id'], index=index, conflict=False, terms=terms)
        if period:
            for index, (instrument, opened, side, trade, closed) in enumerate(row['positions']):
                done = bool(closed and start <= closed < end and low <= closed <= high)
                carried = low <= end <= high and opened < end and (not closed or closed >= end)
                key = instrument, opened, side, trade
                if (done or carried) and key not in cycles:
                    cycles.add(key)
                    positions.append(dict(owner=row['id'], index=index, closed=done))
    statuses, currencies = Counter(), Counter()
    for execution in executions.values():
        _, _, status, _, currency = execution.pop('terms')
        statuses['conflicts' if execution['conflict'] else status] += 1
        if currency:
            currencies[currency] += 1
    native = first['currencies'] if len(captures) == 1 else []
    fees = dict(ref=first['id']+'/fee-total', mode=first['mode'], accountId=first['accountId'],
                strategyId=first['strategyId'], sourceReportIds=[c['id'] for c in captures],
                fillCount=len(executions), duplicateCount=duplicate,
                completeCoverage=bool(native and first['coverage']),
                currencies=[dict(currency=c, total=v, count=currencies[c]) for c, v in native],
                **{k: statuses[k] for k in ('known','missing','invalid','conflicts')})
    return dict(fees=fees, fills=list(executions.values()) if period else [], positions=positions)


def summarize(request):
    groups = defaultdict(list)
    for r in request['reports']:
        groups[r['mode'], r['accountId'], r['strategyId']].append(r)
    return [group_summary(rows, request.get('period')) for rows in groups.values()]


if __name__ == '__main__':
    print(json.dumps(summarize(json.load(sys.stdin)), allow_nan=False))

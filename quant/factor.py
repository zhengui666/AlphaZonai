"""Trusted columnar executor. The generated source only enters the data-free compiler."""
import json
import operator
import os
from pathlib import Path
import signal
import sys
from typing import NamedTuple
from zoneinfo import ZoneInfo


if __name__ == "__main__":
    import ctypes
    # Cancel the numerical worker when Pi cancels its bridge, including during a native kernel.
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL) or os.getppid() != int(sys.argv[3]):
        sys.exit(1)

import numpy as np
import pandas as pd
import pyarrow.parquet as pq

if __name__ == "__main__" and sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from causal import PANEL_OPS
from factor_plan import field_catalog


class FactorOutput(ValueError):
    pass


ARITHMETIC = {"add": operator.add, "sub": operator.sub, "mul": operator.mul, "div": operator.truediv,
              "mod": operator.mod, "pow": operator.pow, "neg": operator.neg, "pos": operator.pos,
              "abs": np.abs, "sqrt": np.sqrt, "log": np.log, "log1p": np.log1p, "sign": np.sign}
ELEMENTWISE = {"eq": operator.eq, "ne": operator.ne, "lt": operator.lt, "le": operator.le,
               "gt": operator.gt, "ge": operator.ge, "and": operator.and_, "or": operator.or_,
               "invert": operator.invert, "isfinite": lambda v: pd.notna(v) & np.isfinite(v),
               "notna": pd.notna, "isna": pd.isna}

CLOCK_FIELDS = {"ts", "ts_event", "ts_init", "quote_ts", "quote_event_ts"}


def fields(steps, stream):
    columns = set()

    def visit(node):
        if not isinstance(node, list) or not node:
            return
        if node[0] == "field":
            columns.add(node[1])
        elif node[0] == "history":
            columns.update(["ts", "instrument"])
            if stream:
                columns.add("bar_type")
        elif node[0] in PANEL_OPS:
            columns.add("ts")
        for child in node[1:]:
            visit(child)
    for _, value in steps:
        visit(value)
    return columns


def read_columns(file, names):
    schema = pq.read_schema(file)
    columns = [name for name in schema.names if name in names]
    grouped = [name for name in ("instrument", "bar_type") if name in columns]
    table = pq.read_table(file, columns=columns, read_dictionary=grouped)
    return decode_native_fields(table.to_pandas(), schema.metadata)


def decode_native_fields(frame, metadata):
    packed = json.loads((metadata or {}).get(b"alphazonai.msgpack", b"[]"))
    if packed:
        import msgspec
        for name in set(packed).intersection(frame):
            frame[name] = frame[name].map(msgspec.msgpack.decode)
    return frame


class _Percentile(NamedTuple):
    value: pd.Series
    numerator: pd.Series
    count: pd.Series
    scale: float = 1.
    offset: float = 0.


def _rank_arithmetic(op, operands, result, ts):
    """Keep average ranks in numerator units across affine operations on the same cohort."""
    fn = ARITHMETIC[op]
    if op in ("neg", "pos"):
        rank, = operands
        return rank._replace(value=result, scale=fn(rank.scale), offset=fn(rank.offset))
    if op not in ("add", "sub", "mul", "div"):
        return result
    a, b = operands
    if isinstance(a, _Percentile) and isinstance(b, _Percentile):
        if op in ("mul", "div"):
            return result
        same = a.numerator.isna().eq(b.numerator.isna()).groupby(ts, sort=False).transform("all")
        count = a.count.where(same & a.count.eq(b.count))
        # Factor out a common weight before addition so even a non-binary weight
        # leaves half-integer rank sums exact for the next comparison or rank.
        if abs(a.scale) == abs(b.scale):
            scale = a.scale
            numerator = fn(a.numerator, b.numerator if a.scale == b.scale else -b.numerator)
        else:
            scale = 1.
            numerator = fn(a.numerator * a.scale, b.numerator * b.scale)
        offset = fn(a.offset, b.offset)
        exact = (numerator * scale + count * offset) / count
        value = exact.where(np.isfinite(exact) & np.isfinite(result), result)
        return _Percentile(value, numerator, count, scale, offset)
    rank, scalar = (a, b) if isinstance(a, _Percentile) else (b, a)
    if not np.isscalar(scalar):
        return result
    if op in ("add", "sub"):
        offset = fn(rank.offset, scalar) if a is rank else fn(scalar, rank.offset)
        scale = -rank.scale if op == "sub" and b is rank else rank.scale
    elif op == "div" and (b is rank or scalar == 0):
        return result
    else:
        scale, offset = fn(rank.scale, scalar), fn(rank.offset, scalar)
    return rank._replace(value=result, scale=scale, offset=offset)


def evaluate_entry(steps, frame, panel, name):
    saved = []
    keys = None
    single_stream = False

    def series(value):
        return value if isinstance(value, pd.Series) else pd.Series(value, index=frame.index)

    def unpack(value):
        return value.value if isinstance(value, _Percentile) else value

    def apply(node):
        nonlocal keys, single_stream
        op, *args = node
        if op == "ref":
            return saved[args[0]]
        if op == "field":
            column = frame[args[0]]
            # A missing lag would otherwise promote nanosecond clocks to float64.
            if args[0] in CLOCK_FIELDS and pd.api.types.is_integer_dtype(column.dtype):
                return column.astype("Int64")
            return column
        if op == "literal":
            return np.nan if args[0] is None else args[0]
        if op == "local_minute":
            local = pd.to_datetime(frame.ts, unit="ns", utc=True).dt.tz_convert(ZoneInfo(args[1]))
            return local.dt.hour * 60 + local.dt.minute
        if op == "history":
            method, child, options = args
            if keys is None:
                keys = [frame.instrument]
                if not panel and "bar_type" in frame:
                    keys.append(frame.bar_type)
                # Batch scoring often supplies one complete stream. Keep grouped semantics for null keys.
                single_stream = not panel and all(not key.hasnans and key.nunique() == 1 for key in keys)
            current = series(unpack(apply(child)))
            if method == "lag_seconds":
                from rank_stats import shifted_ns
                delay = options[0] * 1_000_000_000
                if frame.empty or delay > int(frame.ts.iat[-1]) - int(frame.ts.iat[0]):
                    return current.shift(len(frame))
                result = shifted_ns(frame, current, -delay)
                for key in keys:
                    if key.hasnans:
                        result = result.where(key.notna())
                return result
            by_stream = current if single_stream and method not in ("diff", "cumsum") else current.groupby(
                keys, observed=True, sort=False)
            if method == "lag":
                return by_stream.shift(options[0])
            if method == "diff":
                return by_stream.diff(options[0])
            if method == "pct_change":
                # Division on the original row order avoids sorting a second copy of every stream.
                return current / by_stream.shift(options[0]) - 1
            if method == "cumsum":
                return by_stream.cumsum()
            if single_stream:
                return current.rolling(options[0], min_periods=options[1]).agg(method[8:])
            return by_stream.transform(lambda s: s.rolling(options[0], min_periods=options[1]).agg(method[8:]))
        if op in PANEL_OPS:
            if not panel:
                raise FactorOutput("CROSS_SECTION_ONLY")
            current = series(unpack(apply(args[0])))
            if op in ("cs_sum", "cs_mean"):
                if not pd.api.types.is_numeric_dtype(current):
                    raise TypeError
                current = current.astype(float, copy=False)
            grouped = current.groupby(frame.ts, sort=False)
            if op == "cs_sum":
                return grouped.transform("sum", min_count=1)
            if op != "cs_rank":
                return grouped.transform(op[3:])
            if args[1].get("pct"):
                raw = grouped.rank(ascending=args[1].get("ascending", True))
                counts = grouped.transform("count")
                return _Percentile(raw / counts, raw, counts)
            return grouped.rank(**args[1])
        if op == "cast":
            return series(unpack(apply(args[0]))).astype(args[1])
        if op in ("frame", "group"):
            raise FactorOutput("OUTPUT_ALIGNMENT_TYPE")
        operands = [apply(v) for v in args]
        values = [unpack(v) for v in operands] if panel else operands
        if op in ARITHMETIC:
            if any(not pd.api.types.is_numeric_dtype(v.dtype if isinstance(v, pd.Series) else type(v)) for v in values):
                raise TypeError
            if op == "pow" and all(type(v) is int for v in values):
                values[0] = np.float64(values[0])
            result = ARITHMETIC[op](*values)
            if panel and any(isinstance(v, _Percentile) for v in operands):
                return _rank_arithmetic(op, operands, result, frame.ts)
            return result
        if op in ELEMENTWISE:
            return ELEMENTWISE[op](*values)
        if op == "output":
            return tuple(map(series, values))
        if op == "copy":
            return operands[0]
        if op in ("where", "mask"):
            return getattr(series(values[0]), op)(series(values[1]), *values[2:])
        if op == "fillna":
            return series(values[0]).fillna(values[1])
        if op == "clip":
            return series(values[0]).clip(*values[1:])
        raise ValueError("Invalid compiled operator")

    # All historical operators walk receipt order. Equal-time events keep their original positions.
    ordered = "ts" not in frame or frame.ts.is_monotonic_increasing
    if not ordered:
        frame = frame.sort_values("ts", kind="stable")
    flags = None
    try:
        for line, expression in steps:
            saved.append(apply(expression))
        values = unpack(saved[-1])
        if isinstance(values, tuple):
            if name != "factor":
                raise FactorOutput("OUTPUT_ALIGNMENT_TYPE")
            values, flags = values
            if not pd.api.types.is_bool_dtype(flags.dtype) or flags.hasnans:
                raise FactorOutput("ABSTAIN_TYPE")
            flags = (flags if ordered else flags.sort_index()).to_numpy(dtype=bool)
        if not isinstance(values, pd.Series):
            raise FactorOutput("OUTPUT_ALIGNMENT_TYPE")
        values = values if ordered else values.sort_index()
        if name != "factor" and pd.api.types.is_integer_dtype(values.dtype):
            return values.array, None
        try:
            values = values.to_numpy(dtype=float, na_value=np.nan)
        except (TypeError, ValueError, OverflowError):
            raise FactorOutput("FACTOR_NONNUMERIC") from None
        if np.isinf(values).any():
            raise FactorOutput("NON_FINITE")
        if flags is not None and np.isfinite(values[flags]).any():
            raise FactorOutput("ABSTAIN_VALUE")
        return values, flags
    except FactorOutput as exc:
        raise FactorOutput(f"{name}: {exc}") from None
    except (ValueError, TypeError, OverflowError, KeyError, ZeroDivisionError, FloatingPointError, ArithmeticError) as exc:
        raise FactorOutput(f"{name}: FACTOR_RUNTIME {type(exc).__name__} {line}") from None


def time_series_factor(plan):
    if len(plan) > 1:
        raise FactorOutput("factor: CROSS_SECTION_ONLY")
    return plan["factor"]


def execute_plan(plan, features, decisions=None, eligible=None):
    if decisions is None:
        factor = time_series_factor(plan)
        native = read_columns(features, fields(factor, stream=True))
        return evaluate_entry(factor, native, False, "factor")

    factor = plan["factor"]
    requested = fields(factor, stream=False)
    events = {name: steps for name, steps in plan.items() if name != "factor"}
    native_names = pq.read_schema(features).names
    decision_names = set(pq.read_schema(decisions).names) - {"source_row"}
    aliases = field_catalog(native_names, "cross_sectional", quote_panel="quote_mid" in decision_names,
                            roster_value="roster_value" in decision_names)["aliases"]
    needed = {name: aliases[name] for name in requested if name in aliases}
    columns = set(needed.values())
    for steps in events.values():
        columns.update(fields(steps, stream=True))
    native = read_columns(features, columns) if needed or events else None
    panel = read_columns(decisions, {"source_row"} | (requested & decision_names))
    rows = panel.pop("source_row").to_numpy(dtype=int)
    for name, field in needed.items():
        panel[name] = native[field].array.take(rows)
    for name, steps in events.items():
        if name in aliases:
            raise FactorOutput(f"{name}: EVENT_FIELD_CONFLICT")
        panel[name] = evaluate_entry(steps, native, False, name)[0][rows]
    del native
    if eligible is None or np.all(eligible):
        return evaluate_entry(factor, panel, True, "factor")
    # This universe uses only input availability. Forward-label availability never enters a decision.
    values, flags = evaluate_entry(factor, panel.loc[eligible], True, "factor")
    aligned = np.full(len(panel), np.nan)
    aligned[eligible] = values
    if flags is not None:
        abstain = np.zeros(len(panel), dtype=bool)
        abstain[eligible] = flags
        flags = abstain
    return aligned, flags


if __name__ == "__main__":
    features, directory, _, *decision = sys.argv[1:]
    directory = Path(directory)
    eligible = directory / "eligible.npy"
    try:
        values, flags = execute_plan(json.load(sys.stdin), features, decision[0] if decision else None,
                                     np.load(eligible, mmap_mode="r") if eligible.exists() else None)
        np.save(directory / "values.npy", values, allow_pickle=False)
        if flags is not None:
            np.save(directory / "abstain.npy", flags, allow_pickle=False)
    except MemoryError:
        sys.exit("EVALUATOR_RESOURCE")
    except OSError as exc:
        import errno
        if exc.errno in (errno.ENOSPC, errno.ENOMEM, errno.EDQUOT, errno.EFBIG):
            sys.exit("EVALUATOR_RESOURCE")
        raise
    except FactorOutput as exc:
        sys.exit(str(exc))

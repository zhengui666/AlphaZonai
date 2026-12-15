"""Compile the supported factor(df) syntax to a closed set of receipt-time operators."""
import ast
import json
import math
import sys
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


class FactorSyntax(ValueError):
    def __init__(self, code, detail):
        self.problem = {"failure": code, "detail": detail}
        super().__init__(detail)


def reject(node, detail, code="UNSUPPORTED_FACTOR"):
    raise FactorSyntax(code, f"Line {node.lineno}: {detail}")


BINARY = {ast.Add: "add", ast.Sub: "sub", ast.Mult: "mul", ast.Div: "div", ast.Mod: "mod",
          ast.Pow: "pow", ast.BitAnd: "and", ast.BitOr: "or", ast.Eq: "eq", ast.NotEq: "ne",
          ast.Gt: "gt", ast.GtE: "ge", ast.Lt: "lt", ast.LtE: "le"}
ROLLING = {"rolling_mean", "rolling_sum", "rolling_std", "rolling_min", "rolling_max"}
HISTORY = {"lag", "lag_seconds", "diff", "pct_change", "cumsum"} | ROLLING
PANEL_OPS = {"cs_rank", "cs_sum", "cs_mean", "cs_count"}


def literal(node):
    try:
        return ast.literal_eval(node)
    except (ValueError, TypeError, SyntaxError):
        reject(node, "Use a literal argument for this operator.")


def compile_entry(fn):
    if (len(fn.args.args) != 1 or fn.args.posonlyargs or fn.args.vararg or fn.args.kwarg or fn.args.kwonlyargs
            or fn.args.defaults or fn.decorator_list):
        reject(fn, "Use one frame argument and no decorators or defaults.")
    frame = fn.args.args[0].arg
    names = {}
    steps = []

    def temporal(node, op, value, args, kwargs):
        if op in ROLLING:
            if kwargs.pop("center", False) is not False:
                reject(node, "Centered windows read future observations.", "LOOKAHEAD")
            if len(args) > 2:
                reject(node, "Use window and optional min_periods for a trailing window.")
            window = args[0] if args else kwargs.pop("window", None)
            minimum = args[1] if len(args) == 2 else kwargs.pop("min_periods", window)
            if type(window) is not int or window < 1 or type(minimum) is not int or not 1 <= minimum <= window:
                reject(node, "Use a positive row window and min_periods between one and the window.")
            options = [window, minimum]
        elif op == "cumsum":
            options = []
            if args:
                reject(node, "cumsum takes only its input.")
        elif op == "lag_seconds":
            if len(args) != 1 or type(args[0]) is not int or args[0] == 0:
                reject(node, "lag_seconds requires a positive integer number of seconds.")
            if args[0] < 0:
                reject(node, "A negative time lag reads future observations.", "LOOKAHEAD")
            options = args
        else:
            periods = args[0] if args else kwargs.pop("periods", 1)
            if type(periods) is not int or len(args) > 1:
                reject(node, "Use a nonnegative integer lag.")
            if periods < 0:
                reject(node, f"{op}() with a negative lag reads future observations.", "LOOKAHEAD")
            if op == "pct_change" and kwargs.pop("fill_method", None) is not None:
                reject(node, "Use fill_method=None for pct_change.")
            options = [periods]
        if kwargs:
            reject(node, f"Unsupported argument to {op}.")
        return ["history", op, value, options]

    def expr(n):
        if isinstance(n, ast.Constant) and type(n.value) in (type(None), bool, int, float, str):
            if isinstance(n.value, float) and not math.isfinite(n.value):
                reject(n, "Use a finite numeric literal.")
            return ["literal", n.value]
        if isinstance(n, ast.Name):
            if n.id == frame:
                return ["frame"]
            if n.id in names:
                return names[n.id]
        if isinstance(n, ast.Attribute):
            if isinstance(n.value, ast.Name) and (n.value.id, n.attr) in {("np", "nan"), ("pd", "NA")}:
                return ["literal", None]
            base = expr(n.value)
            if base == ["frame"]:
                return ["field", n.attr]
        if isinstance(n, ast.Subscript):
            base = expr(n.value)
            if base[0] == "output" and literal(n.slice) == ["factor", "abstain"]:
                return base
            if isinstance(n.slice, ast.Constant) and isinstance(n.slice.value, str):
                if base == ["frame"]:
                    return ["field", n.slice.value]
            reject(n, "Only literal column names can index a frame. Row indexing is unavailable.")
        if isinstance(n, ast.BinOp) and type(n.op) in BINARY:
            return [BINARY[type(n.op)], expr(n.left), expr(n.right)]
        if isinstance(n, ast.Compare) and len(n.ops) == 1 and type(n.ops[0]) in BINARY:
            return [BINARY[type(n.ops[0])], expr(n.left), expr(n.comparators[0])]
        if isinstance(n, ast.UnaryOp) and type(n.op) in (ast.USub, ast.UAdd, ast.Invert):
            return [{ast.USub: "neg", ast.UAdd: "pos", ast.Invert: "invert"}[type(n.op)], expr(n.operand)]
        if not isinstance(n, ast.Call):
            reject(n, "Use point-in-time field, arithmetic or history operators.")
        func = n.func
        if isinstance(func, ast.Name):
            method, receiver = func.id, None
        elif isinstance(func, ast.Attribute):
            method, receiver = func.attr, func.value
        else:
            reject(n, "Only named causal operators can be called.")
        args = n.args
        kwargs = {kw.arg: kw.value for kw in n.keywords}
        if None in kwargs:
            reject(n, "Expanded keyword arguments are unavailable.")
        if method == "DataFrame" and isinstance(receiver, ast.Name) and receiver.id == "pd":
            if len(args) != 1 or kwargs or not isinstance(args[0], ast.Dict):
                reject(n, "Use pd.DataFrame({'factor': value, 'abstain': flag}).")
            if any(k is None for k in args[0].keys):
                reject(n, "Dictionary expansion is unavailable in factor output.")
            keys = [literal(k) for k in args[0].keys]
            if len(keys) != 2 or any(type(k) is not str for k in keys):
                reject(n, "Return exactly factor and abstain.")
            fields = dict(zip(keys, map(expr, args[0].values)))
            if set(fields) == {"factor", "abstain"}:
                return ["output", fields["factor"], fields["abstain"]]
        if method == "assign" and isinstance(receiver, ast.Name) and receiver.id == frame and not args:
            if set(kwargs) == {"factor", "abstain"}:
                return ["output", expr(kwargs["factor"]), expr(kwargs["abstain"])]
        if method == "get_level_values" and isinstance(receiver, ast.Attribute) and receiver.attr == "index":
            if len(args) == 1 and not kwargs and expr(receiver.value) == ["frame"] and literal(args[0]) in ("instrument", "ts"):
                return ["field", literal(args[0])]
        if method in {"groupby", "transform"}:
            reject(n, "History already runs per instrument and bar type. Use lag or rolling operators for history. "
                      "Use cs_rank, cs_sum, cs_mean or cs_count at a panel decision.")
        if method in {"sum", "mean", "std", "min", "max"}:
            if (isinstance(receiver, ast.Call) and isinstance(receiver.func, ast.Attribute)
                    and receiver.func.attr == "rolling" and not args and not kwargs):
                return temporal(n, "rolling_" + method, expr(receiver.func.value), list(map(literal, receiver.args)),
                                {kw.arg: literal(kw.value) for kw in receiver.keywords})
            reject(n, f"Whole-window {method}() uses later observations. Use a trailing window.", "LOOKAHEAD")
        if method in {"shift", *HISTORY}:
            op = "lag" if method == "shift" else method
            if receiver is None and not args:
                reject(n, f"{op} requires an input column.")
            value = expr(receiver if receiver is not None else args[0])
            return temporal(n, op, value, list(map(literal, args if receiver is not None else args[1:])),
                            {k: literal(v) for k, v in kwargs.items()})
        if method == "local_minute" and receiver is None and len(args) == 1 and not kwargs:
            zone = literal(args[0])
            try:
                ZoneInfo(zone)
            except (TypeError, ValueError, OSError, ZoneInfoNotFoundError):
                reject(n, "Use a literal IANA time zone such as America/New_York.")
            return ["local_minute", ["field", "ts"], zone]
        if method == "rank":
            reject(n, "Only the current decision universe can be ranked. Use cs_rank(value).", "LOOKAHEAD")
        if method in PANEL_OPS:
            options = {"ascending", "pct"} if method == "cs_rank" else set()
            if receiver is not None or len(args) != 1 or not kwargs.keys() <= options:
                reject(n, f"Use {method}(value) at a cross-sectional decision.")
            if all(type(literal(v)) is bool for v in kwargs.values()):
                return [method, expr(args[0]), {k: literal(v) for k, v in kwargs.items()}]
        if method in ("bfill", "backfill"):
            reject(n, f"{method}() fills earlier rows from future observations.", "LOOKAHEAD")
        if method == "float" and receiver is None and len(args) == 1 and not kwargs and literal(args[0]) == "nan":
            return ["literal", None]
        if method == "astype" and receiver is not None and len(args) == 1 and not kwargs:
            dtype = args[0].id if isinstance(args[0], ast.Name) else literal(args[0])
            if dtype in ("float", "float64", "bool", "boolean", "object"):
                return ["cast", expr(receiver), dtype]
        funcs = {"abs": 1, "sqrt": 1, "log": 1, "log1p": 1, "sign": 1, "isfinite": 1,
                 "isna": 1, "notna": 1, "copy": 1, "where": (2, 3), "mask": (2, 3), "fillna": 2, "clip": 3}
        if method in funcs and not kwargs:
            numpy = isinstance(receiver, ast.Name) and receiver.id == "np"
            operands = ([receiver] if receiver is not None and not numpy else []) + list(args)
            sizes = funcs[method]
            if len(operands) in (sizes if isinstance(sizes, tuple) else (sizes,)):
                if method == "where" and (receiver is None or numpy):
                    if len(operands) != 3:
                        reject(n, "where(condition, value, other) requires three arguments.")
                    operands[0], operands[1] = operands[1], operands[0]
                return [method, *map(expr, operands)]
        if method == "reset_index":
            reject(n, "Keep the input MultiIndex and observation order.", "OUTPUT_ALIGNMENT")
        reject(n, f"Migrate {method}() to a supported point-in-time factor operator.")

    for pos, stmt in enumerate(fn.body):
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant) and isinstance(stmt.value.value, str):
            continue
        if accepted_import(stmt):
            continue
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1 and isinstance(stmt.targets[0], ast.Name):
            value = expr(stmt.value)
            name = stmt.targets[0].id
            if name == frame:
                reject(stmt, "Keep the frame argument intact.")
            names[name] = ["ref", len(steps)]
            steps.append([stmt.lineno, value])
        elif isinstance(stmt, ast.Return) and stmt.value is not None and pos == len(fn.body) - 1:
            steps.append([stmt.lineno, expr(stmt.value)])
            return steps
        else:
            reject(stmt, "Use local expressions followed by a return. Arbitrary Python requires migration.")
    reject(fn, "End the function with a factor expression.")


def accepted_import(node):
    return isinstance(node, ast.Import) and all((x.name, x.asname) in {("pandas", "pd"), ("numpy", "np")}
                                                for x in node.names)


def is_event_signal(name):
    return name == "event_signal" or (name.startswith("event_signal_") and name != "event_signal_" and name.isidentifier())


def compile_factor(source):
    try:
        tree = ast.parse(source)
        compile(tree, "candidate.py", "exec", dont_inherit=True)
    except SyntaxError as exc:
        raise FactorSyntax("FACTOR_INPUT", f"SyntaxError at line {exc.lineno}, column {exc.offset}: {exc.msg[:200]}") from None
    except (UnicodeEncodeError, RecursionError, ValueError):
        raise FactorSyntax("FACTOR_INPUT", "The source is not a valid UTF-8 Python expression.") from None
    if not any(isinstance(n, ast.FunctionDef) and n.name == "factor" for n in tree.body):
        raise FactorSyntax("FACTOR_ENTRY", "Define a top-level Python function named factor(df).")
    plan = {}
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name not in plan and (node.name == "factor" or is_event_signal(node.name)):
            plan[node.name] = compile_entry(node)
        elif not (accepted_import(node) or isinstance(node, ast.Expr) and isinstance(node.value, ast.Constant)
                  and isinstance(node.value.value, str)):
            reject(node, "Use one factor(df), optional event_signal or event_signal_<name> functions and numpy/pandas aliases.")
    return plan


if __name__ == "__main__":
    try:
        with open(sys.argv[1], encoding="utf8") as source:
            print(json.dumps(compile_factor(source.read()), allow_nan=False))
    except FactorSyntax as exc:
        print(json.dumps(exc.problem), file=sys.stderr)
        sys.exit(2)

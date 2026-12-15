"""Shared field mapping and isolated compiler for candidate and reference factors."""
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from causal import PANEL_OPS, is_event_signal


FACTOR_RUNTIME_VERSION = "causal-v8"
MODES = ("time_series", "cross_sectional")
QUOTE_FIELDS = ("quote_bid", "quote_ask", "quote_mid", "quote_ts", "quote_event_ts",
                "quote_bid_size", "quote_ask_size", "quote_spread")
PANEL_FIELDS = (*QUOTE_FIELDS, "event_signal")


def field_catalog(columns, mode, *, quote_panel=True, roster_value=False):
    """Map exposed names to native snapshot fields, reserving panel names even before compilation."""
    if mode not in MODES:
        raise ValueError("Specify time_series or cross_sectional")
    index = ["ts", "instrument"]
    derived = []
    if mode == "cross_sectional":
        derived = [*QUOTE_FIELDS, "event_signal"] if quote_panel else ["event_signal"]
        if roster_value:
            derived.append("roster_value")
    aliases = {}
    for column in columns:
        if column in index:
            continue
        name = column
        if name in derived:
            while name in columns:
                name = "native." + name
        aliases[name] = column
    return {"native": list(aliases), "index": index, "derived": derived, "aliases": aliases}


def compile_isolated(script, timeout):
    interpreter = Path(sys.executable).resolve()
    cmd = ["bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
           "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
           "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/work",
           "--ro-bind", str(Path(__file__).with_name("causal.py")), "/work/causal.py",
           "--ro-bind", str(script), "/work/source.py", "--setenv", "LD_LIBRARY_PATH", "/usr/local/lib"]
    base = Path(sys.base_prefix).resolve()
    if not base.is_relative_to("/usr"):
        cmd += ["--ro-bind", str(base), str(base)]
    cmd += ["--chdir", "/work", str(interpreter), "-IS", "/work/causal.py", "/work/source.py"]
    return subprocess.run(cmd, capture_output=True, timeout=timeout, env={"PATH": os.defpath})


def inspect_source(source, mode, catalog):
    """Only the isolated compiler supplies a plan. Never accept a caller-supplied plan."""
    try:
        with TemporaryDirectory() as temp:
            path = Path(temp) / "source.py"
            path.write_text(source, encoding="utf8")
            result = compile_isolated(path, 15)
    except UnicodeEncodeError:
        return {"failure": "FACTOR_INPUT", "detail": "The factor source must be UTF-8."}
    except FileNotFoundError:
        return {"failure": "SANDBOX_UNAVAILABLE"}
    except subprocess.TimeoutExpired:
        return {"failure": "EVALUATOR_TIMEOUT"}
    if result.returncode:
        if result.returncode == 2 and result.stderr.startswith(b'{"failure":'):
            return json.loads(result.stderr)
        if result.stderr.startswith(b"bwrap:"):
            return {"failure": "SANDBOX_UNAVAILABLE"}
        return {"failure": "EVALUATOR_RESOURCE" if result.returncode < 0 else "QUANT_WORKER_FAILED"}

    plan = json.loads(result.stdout)
    native, events, used, operators = set(), set(), set(), set()
    if len(plan) > 1 and mode != "cross_sectional":
        return {"failure": "UNSUPPORTED_FACTOR", "detail": "event_signal requires cross-sectional evaluation."}

    def expressions(node):
        if isinstance(node, list) and node and isinstance(node[0], str):
            yield node
            for item in node[1:]:
                yield from expressions(item)

    for entry, steps in plan.items():
        panel = mode == "cross_sectional" and entry == "factor"
        if entry != "factor" and catalog and entry in catalog["aliases"]:
            return {"failure": "FACTOR_INPUT", "detail": f"Rename {entry} to avoid an existing native field."}
        for line, expression in steps:
            for node in expressions(expression):
                op = node[0]
                if op in PANEL_OPS and not panel:
                    return {"failure": "UNSUPPORTED_FACTOR",
                            "detail": f"{entry} line {line}: {op} requires a cross-sectional decision."}
                if op != "field":
                    if op not in ("literal", "ref", "output"):
                        operators.add(node[1] if op == "history" else op)
                    continue
                field = node[1]
                if entry == "factor":
                    used.add(field)
                if field in ("ts", "instrument"):
                    continue
                if panel and is_event_signal(field) and (not catalog or field not in catalog["aliases"]):
                    if field not in plan:
                        return {"failure": "FACTOR_INPUT", "detail": f"factor line {line}: define {field}(events)."}
                    continue
                if panel and field in (catalog.get("derived", PANEL_FIELDS) if catalog else (*PANEL_FIELDS, "roster_value")):
                    continue
                actual = field
                if catalog:
                    if entry != "factor":
                        actual = field if field in catalog["aliases"].values() else None
                    else:
                        actual = catalog["aliases"].get(field)
                    if actual is None:
                        return {"failure": "FACTOR_INPUT", "detail": f"{entry} line {line}: unavailable field {field!r}."}
                if entry != "factor":
                    events.add(actual)
                native.add(actual)
    return {"plan": {"fields": sorted(used), "nativeFields": sorted(native),
                     "eventFields": sorted(events), "operators": sorted(operators)}}

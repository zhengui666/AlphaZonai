"""Native receiver for backtesting or staging one arbitrary AlphaZonai strategy."""
import argparse
from hashlib import sha256
import ast
from decimal import Decimal
from importlib.metadata import version
import json
import os
from pathlib import Path
import re
import selectors
import time
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from session_policy import ns, validate_policy

SCHEMA = 3
NAUTILUS = "1.231.0"
WORKER = Path(__file__).with_name("strategy_backtest.py")
CASH_AUDIT = WORKER.with_name("strategy_cash_audit.py")
UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
CLASS = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,99}")


class ReceiverError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def config_size(config):
    """Compact UTF-8 JSON, with JSON.stringify's decimal/exponent boundaries."""
    encoded = json.dumps(config, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
    size = len(encoded)
    pending = [config]
    while pending:
        item = pending.pop()
        if isinstance(item, dict):
            pending.extend(item.values())
        elif isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, float):
            raw = repr(item)
            if item == 0:
                text = "0"
            elif 1e-6 <= abs(item) < 1e21:
                text = format(Decimal(raw), "f").removesuffix(".0")
            else:
                text = raw.replace("e-0", "e-")
            size += len(text) - len(raw)
    return size


def package_definition(id_, plan):
    try:
        return _package_definition(id_, plan)
    except ReceiverError:
        raise
    except (ValueError, SyntaxError, TypeError) as exc:
        raise ReceiverError("STRATEGY_PLAN_INVALID", "Invalid strategy plan") from exc


def _package_definition(id_, plan):
    if not isinstance(plan, dict) or set(plan) != {"title", "source", "strategyClass", "configClass", "config"}:
        raise ValueError("Invalid generated strategy plan")
    if not isinstance(plan["title"], str) or not plan["title"].strip():
        raise ValueError("Invalid strategy title")
    if len(plan["title"].strip()) > 96:
        raise ReceiverError("STRATEGY_TITLE_TOO_LONG", "Title exceeds 96 code points")
    if not isinstance(plan["source"], str) or not plan["source"].strip():
        raise ValueError("Empty strategy module")
    if len(plan["source"].encode()) > 256_000:
        raise ReceiverError("STRATEGY_SOURCE_TOO_LARGE", "Source exceeds 256000 bytes")
    tree = ast.parse(plan["source"], filename="generated_strategy.py")
    definitions = {n.name for n in tree.body if isinstance(n, ast.ClassDef)}
    names = [plan["strategyClass"], plan["configClass"]]
    if any(not isinstance(n, str) or not CLASS.fullmatch(n) or n not in definitions for n in names) or names[0] == names[1]:
        raise ValueError("Two distinct top-level strategy and config classes required")
    if not isinstance(plan["config"], dict):
        raise ValueError("Strategy config must be an object")
    if config_size(plan["config"]) > 64_000:
        raise ReceiverError("STRATEGY_CONFIG_TOO_LARGE", "Config exceeds 64000 bytes")
    module = "alpha_strategy_" + id_.replace("-", "")
    native = {"strategy_path": module + ":" + names[0], "config_path": module + ":" + names[1], "config": plan["config"]}
    return module, native


def normalize_time(text):
    value = datetime.fromisoformat(text)
    if value.tzinfo is None:
        raise ValueError("Explicit UTC time required")
    return value.astimezone(timezone.utc)


def isolated_result(command, payload, seconds):
    # Use a bounded stdio protocol. The sandbox need not have any writable host mount.
    output = bytearray()
    payload = memoryview(payload)
    deadline = time.monotonic() + seconds
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as p, selectors.DefaultSelector() as sel:
        try:
            sel.register(p.stdin, selectors.EVENT_WRITE)
            sel.register(p.stdout, selectors.EVENT_READ)
            while sel.get_map():
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    raise subprocess.TimeoutExpired(command[0], seconds)
                events = sel.select(timeout)
                for key, _ in events:
                    if key.fileobj is p.stdin:
                        try:
                            payload = payload[os.write(p.stdin.fileno(), payload[:4096]):] if payload else payload
                        except BrokenPipeError:
                            payload = payload[:0]
                        if not payload:
                            sel.unregister(p.stdin)
                            p.stdin.close()
                    else:
                        chunk = os.read(p.stdout.fileno(), 65536)
                        if not chunk:
                            sel.unregister(p.stdout)
                        else:
                            output.extend(chunk)
                            if len(output) > 2 * 1024 * 1024:
                                raise ValueError("Native backtest exceeded response budget")
            if p.wait(timeout=max(0, deadline - time.monotonic())):
                try:
                    detail = json.loads(output).get("error", "")
                except (ValueError, AttributeError):
                    detail = ""
                allowed = ("STRATEGY_CASH_CHECKPOINT", "STRATEGY_SESSION_OUTSIDE", "STRATEGY_SESSION_BLOCKED",
                           "STRATEGY_SESSION_OPEN", "STRATEGY_SESSION_QUOTES")
                code = detail if detail in allowed else "STRATEGY_BACKTEST_FAILED"
                raise ReceiverError(code, "Native isolated backtest failed")
            return json.loads(output)
        finally:
            if p.poll() is None:
                p.kill()


def run_backtest(profile, request, *, deadline=None):
    start, end, research_end = map(normalize_time, (request["start"], request["end"], request["research_end"]))
    study = request.get("study")
    retrospective = study is not None and study.get("retrospective") is True
    if end <= start or (start < research_end and not retrospective):
        raise ReceiverError("STRATEGY_BACKTEST_DATES", "Use a later, non-overlapping backtest interval")
    if study is not None:
        if (not profile.get("session_schedule") or type(study["execute"]) is not bool
                or not study["factors"] or "plan" in request or request.get("include_terminal_receipt")
                or request.get("include_settlement_audit")):
            raise ReceiverError("STRATEGY_PLAN_INVALID", "Expected a scheduled native factor study")
        sources = {f"signal_{i}": item["source"] for i, item in enumerate(study["factors"])}
        native = {"modules": list(sources), "config": study["config"], "execute": study["execute"],
                  "execution": profile.get("execution", {}), "retrospective": retrospective,
                  "benchmark": profile.get("benchmark"),
                  "opening_snapshot": profile.get("opening_snapshot") is True}
    else:
        module, native = package_definition(request["id"], request["plan"])
        sources = {module: request["plan"]["source"]}
    catalog = Path(profile["catalog"]).resolve(strict=True)
    if not catalog.is_dir() or not isinstance(profile["run"], dict):
        raise ValueError("Invalid native backtest profile")
    terminal = request.get("include_terminal_receipt") is True
    if terminal:
        if profile.get("allow_terminal_receipt") is not True:
            raise ReceiverError("STRATEGY_TARGET_MISSING", "Terminal receipt not enabled on receiver profile")
        if profile.get("terminal_receipt_source_sha256") != sha256(request["plan"]["source"].encode()).hexdigest():
            raise ReceiverError("STRATEGY_CONFIG_MISMATCH", "Terminal receipt requires a profile-pinned trusted strategy source")
    allow_zero_fills = study is not None or request.get("allow_zero_fills") is True
    audit = study is None and "cash_audit_checkpoints" in profile
    if request.get("require_cash_audit") is True and not audit:
        raise ReceiverError("STRATEGY_CASH_AUDIT_MISSING", "Cash audit required but not configured")
    settlement = request.get("include_settlement_audit") is True
    if settlement:
        from strategy_settlement_audit import validate

        if not audit or profile.get("terminal_receipt_source_sha256") != sha256(request["plan"]["source"].encode()).hexdigest():
            raise ValueError("Settlement diagnostic requires native cash audit and profile-pinned trusted strategy")
        settlement_policy = profile.get("settlement_audit")
        _, settlement_digest = validate(settlement_policy, profile.get("settlement_audit_sha256"), ns(start), ns(end))
    session = "session_audit" in profile
    if request.get("require_session_audit") is True and not session:
        raise ReceiverError("STRATEGY_SESSION_AUDIT_MISSING", "Session audit required but not configured")
    session_digest = validate_policy(profile["session_audit"], ns(start), ns(end)) if session else None
    with tempfile.TemporaryDirectory(prefix="alpha-backtest-") as tmp:
        temp = Path(tmp)
        source_binds = []
        for module, text in sources.items():
            source = temp / (module + ".py")
            source.write_bytes(text.encode())
            source_binds.extend(["--ro-bind", str(source), "/work/" + source.name])
        if study is not None:
            source_binds.extend(["--ro-bind", str(WORKER.with_name("nautilus_ext")), "/work/nautilus_ext"])
        # Give the strategy engine only the selected Catalog and normalization inputs.
        # This process remains separate and never imports the generated strategy.
        bind = ["--ro-bind", "/usr", "/usr", "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64"]
        runtimes = sorted({str(Path(sys.prefix).resolve()), str(Path(sys.base_prefix).resolve())}, key=len)
        for path in runtimes:
            if path not in ("/usr", "/") and not path.startswith("/usr/"):
                bind.extend(["--ro-bind", path, path])
        library_paths = ":".join([p + "/lib" for p in runtimes if p != "/"] + ["/usr/local/lib"])
        sandbox = [
            "bwrap", "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", *bind,
            "--setenv", "LD_LIBRARY_PATH", library_paths, "--setenv", "OPENBLAS_NUM_THREADS", "1",
            "--setenv", "OMP_NUM_THREADS", "1", "--setenv", "LANG", "C.UTF-8",
            "--dev", "/dev", "--size", "67108864", "--tmpfs", "/tmp", "--dir", "/work", "--dir", "/input",
            "--ro-bind", str(WORKER), "/work/strategy_backtest.py",
            "--ro-bind", str(WORKER.with_name("strategy_statistics.py")), "/work/strategy_statistics.py",
            "--ro-bind", str(WORKER.with_name("strategy_fills.py")), "/work/strategy_fills.py",
            *(["--ro-bind", str(WORKER.with_name("strategy_terminal_receipt.py")),
               "/work/strategy_terminal_receipt.py"] if terminal else []),
            *([arg for name in ("session_policy.py", "strategy_settlement_audit.py")
               for arg in ("--ro-bind", str(WORKER.with_name(name)), "/work/" + name)] if settlement else []),
            *(["--ro-bind", str(CASH_AUDIT), "/work/strategy_cash_audit.py"] if audit else []),
            *([arg for name in (("strategy_session_audit.py",) if settlement else ("session_policy.py", "strategy_session_audit.py"))
               for arg in ("--ro-bind", str(WORKER.with_name(name)), "/work/" + name)] if session else []),
            *source_binds,
            "--ro-bind", str(catalog), "/input/catalog",
            "--chdir", "/work",
            sys.executable, "-I", "/work/strategy_backtest.py",
        ]
        try:
            payload = {"run": profile["run"], "study" if study is not None else "strategy": native,
                       "start": start.isoformat(), "end": end.isoformat()}
            if "session_schedule" in profile:
                payload["session_schedule"] = profile["session_schedule"]
            if profile.get("stream_by_day") is True:
                if not profile["run"].get("chunk_size"):
                    raise ValueError("Daily streaming requires run.chunk_size")
                payload["stream_by_day"] = True
            if terminal:
                payload["include_terminal_receipt"] = True
            if allow_zero_fills:
                payload["allow_zero_fills"] = True
            if audit:
                payload["cash_audit_checkpoints"] = profile["cash_audit_checkpoints"]
                if profile.get("cash_audit_daily_closes") is True:
                    payload["cash_audit_daily_closes"] = True
                    if "cash_audit_quote_age_seconds" in profile:
                        payload["cash_audit_quote_age_seconds"] = profile["cash_audit_quote_age_seconds"]
                        for field in ("cash_audit_buy_iocs", "cash_audit_sell_iocs"):
                            if profile.get(field) is True:
                                payload[field] = True
            if settlement:
                payload["settlement_audit"] = settlement_policy
                payload["settlement_audit_sha256"] = settlement_digest
            if session:
                payload["session_audit"] = profile["session_audit"]
            seconds = int(os.environ.get("ALPHA_BACKTEST_TIMEOUT_SECONDS", "900"))
            if not 0 < seconds <= 2_147_478:
                raise ValueError("Invalid receiver time limit")
            if deadline is not None:
                seconds = min(seconds, deadline - time.monotonic())
            if seconds <= 0:
                raise subprocess.TimeoutExpired("backtest", 0)
            metrics = isolated_result(sandbox, json.dumps(payload).encode(), seconds=seconds)
        except subprocess.TimeoutExpired:
            raise ReceiverError("STRATEGY_RECEIVER_TIMEOUT", "Backtest timed out") from None
        except OSError:
            raise ValueError("Native isolated backtest unavailable") from None
        fills = metrics.get("filledOrders")
        if type(fills) is not int or fills < 0:
            raise ValueError("Invalid native fill count")
        if fills == 0 and not allow_zero_fills:
            raise ReceiverError("STRATEGY_NO_FILLS", "No executed orders in backtest")
        if fills == 0:
            if (metrics.get("disposition") != "completed_no_fills" or
                    type(metrics.get("iterations")) is not int or metrics["iterations"] <= 0):
                raise ValueError("Missing completed zero-fill replay evidence")
        elif "disposition" in metrics:
            raise ValueError("Unexpected zero-fill replay evidence")
        evidence = metrics.get("terminalReceipt")
        if terminal:
            if ("statistics" in metrics or not isinstance(evidence, dict) or evidence.get("version") != 1 or
                    not isinstance(evidence.get("orders"), list) or len(evidence["orders"]) != metrics["orders"] or
                    sum(bool(o["fills"]) for o in evidence["orders"]) != fills):
                raise ValueError("Missing same-run terminal receipt evidence")
        elif "terminalReceipt" in metrics:
            raise ValueError("Unexpected terminal receipt evidence")
        if audit:
            summary = metrics.get("cashAudit")
            if not isinstance(summary, dict) or summary.get("version") != 1 or summary.get("status") != "reconciled":
                raise ReceiverError("STRATEGY_RECEIPT_INVALID", "Required cash audit did not reconcile")
        diagnostic = metrics.get("settlementAudit")
        if settlement:
            if (not isinstance(diagnostic, dict) or diagnostic.get("version") != 1 or
                    diagnostic.get("policySha256") != settlement_digest or
                    diagnostic.get("status") not in ("covered", "insufficient", "unresolved", "no_purchases") or
                    "pnl" in metrics or "returns" in metrics or "statistics" in metrics):
                raise ValueError("Missing settled-cash diagnostic evidence")
        elif "settlementAudit" in metrics:
            raise ValueError("Unexpected settled-cash diagnostic evidence")
        if session:
            summary = metrics.get("sessionAudit")
            policy = profile["session_audit"]
            if (not isinstance(summary, dict) or summary.get("version") != 1 or
                    summary.get("status") != "reconciled" or summary.get("policySha256") != session_digest or
                    summary.get("coverageSha256") != policy["coverageSha256"] or
                    summary.get("calendar") != policy["calendar"] or
                    type(summary.get("sessions")) is not int or summary["sessions"] != len(policy["windows"]) or
                    type(summary.get("fills")) is not int or summary["fills"] < metrics["filledOrders"]):
                raise ReceiverError("STRATEGY_RECEIPT_INVALID", "Required session audit did not reconcile")
    result = {"schema": SCHEMA, "kind": "backtest", "id": request["id"], "nautilus": NAUTILUS, "metrics": metrics}
    if study is None:
        result.update(strategy=native, source=request["plan"]["source"])
    return result


def package_bytes(value):
    # Python equality treats True and 1 as interchangeable. The wire format does not.
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def stage(profile, request):
    bundle = request["bundle"]
    plan = bundle["plan"]
    module, native = package_definition(request["id"], plan)
    definition = package_bytes(native)
    if ((bundle["schema"], bundle["nautilus"], bundle["id"]) != (SCHEMA, NAUTILUS, request["id"])
            or package_bytes(bundle["strategy"]) != definition):
        raise ReceiverError("STRATEGY_CONFIG_MISMATCH", "Unsupported or inconsistent strategy package")
    receipt = bundle["backtest"]
    metrics = receipt["metrics"]
    if ((receipt["schema"], receipt["kind"], receipt["id"], receipt["nautilus"],
         receipt["source"]) != (SCHEMA, "backtest", request["id"], NAUTILUS, plan["source"])
            or package_bytes(receipt["strategy"]) != definition
            or type(metrics["filledOrders"]) is not int or metrics["filledOrders"] < 1
            or any(k in metrics for k in ("disposition", "terminalReceipt", "settlementAudit"))):
        raise ReceiverError("STRATEGY_CONFIG_MISMATCH", "Source or config differs from evidence")
    # Compile only. Importing a Python module can execute top-level statements.
    # Inactive staging must not execute untrusted code on the deployment host.
    compiled_source = plan["source"].encode()
    compile(compiled_source, module + ".py", "exec")
    root = Path(profile["staging_dir"]).resolve(strict=True)
    dest = root / request["id"]
    expected = {
        module + ".py": compiled_source,
        "importable-strategy.json": definition,
        "strategy-package.json": package_bytes(bundle),
    }
    with tempfile.TemporaryDirectory(prefix=".alpha-", dir=root) as tmp:
        work = Path(tmp) / "package"
        work.mkdir(mode=0o750)
        for name, content in expected.items():
            (work / name).write_bytes(content)
        try:
            work.rename(dest)
        except OSError:
            if not dest.exists():
                raise
            if (not dest.is_dir() or dest.is_symlink()
                    or any((dest / name).is_symlink() or not (dest / name).is_file() or
                           (dest / name).read_bytes() != content for name, content in expected.items())):
                raise ReceiverError("STRATEGY_CONFIG_MISMATCH", "Conflicting staged package") from None
    return {"schema": SCHEMA, "kind": "stage", "id": request["id"], "nautilus": NAUTILUS,
            "instance": profile["instance"], "status": "staged", "activated": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", type=Path, required=True)
    args = parser.parse_args()
    op = "request"
    try:
        request = json.load(sys.stdin)
        if request.get("kind") in ("backtest", "stage"):
            op = request["kind"]
        profile = json.loads(args.profile.read_text())
        result = receive(profile, request, op)
        print(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")))
    except Exception as exc:
        fallback = "STRATEGY_PUSH_FAILED" if op == "stage" else "STRATEGY_BACKTEST_FAILED"
        code = exc.code if isinstance(exc, ReceiverError) else fallback
        print(json.dumps({"stage": op, "code": code}), file=sys.stderr)
        raise SystemExit(1) from None


def receive(profile, request, op):
    if version("nautilus_trader") != NAUTILUS or request.get("schema") != SCHEMA or not UUID.fullmatch(request.get("id", "")):
        raise ValueError("Unsupported NautilusTrader version or request")
    for option in ("require_cash_audit", "require_session_audit", "allow_zero_fills",
                   "include_terminal_receipt", "include_settlement_audit"):
        if option in request and (op != "backtest" or type(request[option]) is not bool):
            raise ValueError("Invalid diagnostic option")
    if op not in profile["allow"]:
        raise ReceiverError("STRATEGY_TARGET_MISSING", "Operation not allowed by this instance")
    if op == "backtest":
        return run_backtest(profile, request)
    if op == "stage":
        return stage(profile, request)
    raise ValueError("Unsupported receiver operation")


if __name__ == "__main__":
    main()

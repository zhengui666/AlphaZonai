"""Run a native Nautilus backtest. Called only inside the isolated receiver."""
import json
import contextlib
import math
import sys
from datetime import datetime, timezone

from nautilus_trader.backtest.config import BacktestRunConfig
from nautilus_trader.backtest.node import BacktestNode


def sanitize(x):
    if isinstance(x, dict):
        return {str(k): sanitize(v) for k, v in x.items()}
    if isinstance(x, (int, float)):
        return x if math.isfinite(x) else None
    if x is None or isinstance(x, str):
        return x
    return str(x)


def main():
    request = json.load(sys.stdin)
    raw = request["run"]
    # Nautilus end is inclusive; shift the exclusive HTTP end by one microsecond.
    # User date windows are whole UTC days. Keep the endpoint as a native ns integer.
    start = datetime.fromisoformat(request["start"])
    end = datetime.fromisoformat(request["end"])
    def ns(dt):
        delta = dt - datetime(1970, 1, 1, tzinfo=timezone.utc)
        return (delta.days * 86400 + delta.seconds) * 1_000_000_000 + delta.microseconds * 1000
    end_ns = ns(end) - 1
    raw["start"], raw["end"] = start.isoformat(), end_ns
    raw["dispose_on_completion"], raw["raise_exception"] = False, True
    for data in raw["data"]:
        data["catalog_path"] = "/input/catalog"
        data["catalog_fs_protocol"] = "file"
        data.pop("catalog_fs_storage_options", None)
        data.pop("catalog_fs_rust_storage_options", None)
    engine = raw.setdefault("engine", {})
    engine["strategies"] = [request["strategy"]]
    engine.setdefault("logging", {})["bypass_logging"] = True
    sys.path.insert(0, "/work")
    session_audit = None
    if "session_audit" in request:
        from strategy_session_audit import SessionAudit, audited_instruments
        session_audit = SessionAudit(request["session_audit"], ns(start), end_ns + 1, audited_instruments(raw))
    settlement = None
    if "settlement_audit" in request:
        from strategy_settlement_audit import validate

        if "cash_audit_checkpoints" not in request:
            raise ValueError("Settlement diagnostic requires native cash audit")
        policy = request["settlement_audit"]
        rows, digest = validate(policy, request["settlement_audit_sha256"], ns(start), end_ns + 1)
        settlement = (policy, rows, digest)
    config = BacktestRunConfig.parse(json.dumps(raw, allow_nan=False).encode())
    node = BacktestNode([config])
    try:
        audit = None
        if "cash_audit_checkpoints" in request:
            from strategy_cash_audit import CashAudit

            if len(config.venues) != 1:
                raise ValueError("Cash audit requires one venue")
            audit = CashAudit(request["cash_audit_checkpoints"], ns(start), end_ns)
            node.build()
            node.get_engine(config.id).add_actor(audit)
        if session_audit is not None:
            if audit is None:
                node.build()
            node.get_engine(config.id).add_actor(session_audit)
        reports = node.run()
        engine = node.get_engine(config.id)
        if len(reports) != 1 or engine is None:
            raise RuntimeError("Native backtest did not finish")
        report = reports[0]
        orders = engine.cache.orders()
        filled = sum(float(o.filled_qty) > 0 for o in orders)
        metrics = {"orders": report.total_orders, "filledOrders": filled, "positions": report.total_positions,
                   "iterations": report.iterations, "first": start.isoformat(), "endExclusive": end.isoformat(),
                   "pnl": sanitize(report.stats_pnls), "returns": sanitize(report.stats_returns)}
        if request.get("allow_zero_fills") is True and filled == 0:
            # A successful native report alone does not distinguish empty input,
            # unfinished orders, or a rejected request from a zero-fill replay.
            if (report.iterations <= 0 or engine.cache.positions_open() or
                    any(not o.is_closed or o.status.name in ("DENIED", "REJECTED") for o in orders)):
                raise ValueError("Zero-fill replay did not complete with populated input and terminal state")
            metrics["disposition"] = "completed_no_fills"
        if request.get("include_terminal_receipt") is True:
            from strategy_terminal_receipt import capture

            metrics["terminalReceipt"] = capture(engine.cache, report.iterations)
            metrics.pop("pnl")
            metrics.pop("returns")
        if report.run_started is not None and report.run_finished is not None:
            metrics["replayMs"] = (report.run_finished - report.run_started) / 1_000_000
        if audit is not None:
            metrics["cashAudit"] = audit.reconcile(engine.cache, settlement)
            if settlement is not None:
                if report.iterations <= 0:
                    raise ValueError("Settlement diagnostic requires processed replay input")
                metrics["settlementAudit"] = audit.settlement_receipt
                metrics.pop("pnl", None)
                metrics.pop("returns", None)
        if session_audit is not None:
            metrics["sessionAudit"] = session_audit.reconcile(engine.cache)
        return metrics
    finally:
        node.dispose()


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = main()
        print(json.dumps(result, allow_nan=False))
    except Exception as exc:
        print(json.dumps({"error": type(exc).__name__ + ": " + str(exc)[:220]}))
        raise SystemExit(1)

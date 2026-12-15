"""Read-only performance snapshots for an existing NautilusTrader node."""
import asyncio
import json
import logging
import subprocess
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .nautilus_ext.performance import PerformanceReports

performance_report = PerformanceReports.performance_report


def _next_capture(as_of):
    captured = datetime.fromisoformat(as_of).astimezone(ZoneInfo("Asia/Shanghai"))
    boundary = captured.replace(hour=0, minute=5, second=0, microsecond=0)
    return boundary if boundary > captured else boundary + timedelta(days=1)


def _reconcile(report, url):
    command = ["alphazonai", "performance", "show", "--id", report["id"]]
    if url is not None:
        command.extend(["--url", url])
    result = subprocess.run(command, text=True, capture_output=True, timeout=60)
    if result.returncode:
        raise RuntimeError(f"Snapshot {report['id']} could not be confirmed")
    stored = json.loads(result.stdout)["data"]
    if stored == report:
        return
    logging.getLogger(__name__).error("Snapshot %s already has different contents. Check the source ID.", report["id"])


def _import_report(report, token_file: str, url: str | None):
    """Return a provider-directed retry delay for a throttled request."""
    command = ["alphazonai", "performance", "import", "--report-file", "-", "--token-file", token_file]
    if url is not None:
        command.extend(["--url", url])
    try:
        result = subprocess.run(
            command,
            input=json.dumps(report, allow_nan=False), text=True, capture_output=True, timeout=60,
        )
    except subprocess.TimeoutExpired:
        return _reconcile(report, url)
    if not result.returncode:
        return
    try:
        error = json.loads(result.stderr).get("error", {})
    except (json.JSONDecodeError, AttributeError):
        error = {}
    status = error.get("httpStatus")
    if error.get("code") == "REQUEST_TIMEOUT" or status == 408:
        return _reconcile(report, url)
    if status == 429:
        return max(1, error.get("retryAfterMs", 300000) / 1000)
    if status and 400 <= status < 500:
        reason = "Check the strategy token or permissions" if status in (401, 403) else "Check the snapshot and its ID"
        logging.getLogger(__name__).error("Snapshot %s rejected (HTTP %s, %s). %s. Next capture remains scheduled.",
                                          report["id"], status, error.get("code", "unknown"), reason)
        return
    raise RuntimeError(error.get("code", f"alphazonai exited with status {result.returncode}"))


async def _deliver(report, token_file, url):
    # Keep at most one week of pending daily captures in memory. A later
    # snapshot can upload while a network outage delays this one.
    logger = logging.getLogger(__name__)
    expires = datetime.now(timezone.utc) + timedelta(days=7)
    while True:
        try:
            delay = await asyncio.to_thread(_import_report, report, token_file, url)
            if delay is None:
                return
        except (ValueError, RuntimeError, OSError, subprocess.SubprocessError) as error:
            logger.warning("Will retry snapshot %s after %s", report["id"], error)
            delay = 300
        if datetime.now(timezone.utc) + timedelta(seconds=delay) >= expires:
            logger.error("Snapshot %s expired without confirmation.", report["id"])
            return
        await asyncio.sleep(delay)


async def publish_daily_performance(node, *, mode: str, account_id: str, strategy_id: str, token_file: str,
                                    url: str | None = None, parameters=None):
    """Capture on attachment and at 00:05 Asia/Shanghai, independently of pending uploads."""
    zone = ZoneInfo("Asia/Shanghai")
    pending = set()
    try:
        while True:
            now = datetime.now(zone)
            due = _next_capture(now.isoformat())
            try:
                previous_day = now - timedelta(days=1)
                # Native cache access stays on the node thread. HTTP runs outside it.
                report = performance_report(
                    node, mode=mode, account_id=account_id, strategy_id=strategy_id,
                    parameters=parameters() if callable(parameters) else parameters,
                    coverage_start=previous_day.replace(hour=0, minute=0, second=0, microsecond=0),
                )
                task = asyncio.create_task(_deliver(report, token_file, url))
                pending.add(task)
                task.add_done_callback(pending.discard)
            except (ValueError, RuntimeError, OSError) as error:
                logging.getLogger(__name__).warning("Capture for %s/%s failed: %s", account_id, strategy_id, error)
                due = min(due, now + timedelta(minutes=5))
            await asyncio.sleep(max(0, (due - datetime.now(zone)).total_seconds()))
    finally:
        for task in pending:
            task.cancel()
        await asyncio.gather(*pending, return_exceptions=True)

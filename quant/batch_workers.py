"""Supervise individual calculations over one private read-only mapping per instrument."""
import ctypes
from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass
import mmap
import multiprocessing
from multiprocessing.connection import wait
import os
from pathlib import Path
import pickle
import signal
import time

import numpy as np

from factor import FactorOutput
from score import TimeSeriesScore


@contextmanager
def shared_block(path, native, labels):
    # These frames come exclusively from the trusted Parquet decoder. The
    # pickle metadata and buffers never leave the bridge's private scratch dir.
    buffers = []
    with path.open("xb") as stream:
        def store(buffer):
            stream.write(bytes(-stream.tell() % 64))
            raw = buffer.raw()
            buffers.append((stream.tell(), len(raw)))
            stream.write(raw)

        metadata = pickle.dumps((native, labels), protocol=5, buffer_callback=store)
        start = stream.tell()
        stream.write(metadata)
    try:
        yield path, start, buffers
    finally:
        path.unlink(missing_ok=True)


def open_block(path, start, buffers):
    with path.open("rb") as stream:
        mapping = mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ)
    data = memoryview(mapping)
    # Numeric, categorical and Arrow string storage are backed by the same
    # OS pages in every worker. A worker reconstructs pandas objects once/block.
    return pickle.loads(data[start:], buffers=(data[a:a+n] for a, n in buffers))


@dataclass
class Calculation:
    cfg: dict
    steps: list
    scratch: Path
    score: TimeSeriesScore


def _merge_instrument(total, block):
    """Each worker saw one whole instrument; the coordinator keeps previous instruments."""
    total.total += block.total
    total.available += block.available
    total.expected += block.expected
    total.produced += block.produced
    for support, increment in ((total.active, block.active), (total.paired, block.paired)):
        if not support.viable:
            support.viable = increment.viable
            support.nonempty |= increment.nonempty
            support.longest = max(support.longest, increment.longest)
    stats, added = total.stats, block.stats
    stats.samples += added.samples
    stats.windows += added.windows
    stats.independent = max(stats.independent, added.independent)
    stats.instruments.update(added.instruments)
    stats.supported_rows += added.supported_rows
    stats.binary &= added.binary
    stats.ranks.binary &= added.ranks.binary
    stats.ranks.groups.extend(added.ranks.groups)
    stats.by_series["factor"].extend(added.by_series["factor"])
    stats.votes["factor"].update(added.votes["factor"])


def _worker(connection, parent, evaluate, infrastructure_failure):
    if ctypes.CDLL(None).prctl(1, signal.SIGKILL) or os.getppid() != parent:
        os._exit(1)
    block = current = None
    while True:
        job = connection.recv()
        if job is None:
            return
        if job == "release":
            block = current = None
            continue
        descriptor, candidate, mask_file = job
        try:
            if current != descriptor[0]:
                block = open_block(*descriptor)
                current = descriptor[0]
            mask = np.memmap(mask_file[0], dtype=np.bool_, mode="r", offset=mask_file[1],
                             shape=len(block[1])) if mask_file else None
            evaluate(candidate, *block, mask)
            connection.send((candidate.score, None))
        except FactorOutput as exc:
            # Only the supervisor has the source used to format line diagnostics.
            connection.send((None, {"factorError": str(exc)}))
        except Exception as exc:
            connection.send((None, infrastructure_failure(exc)))
        mask = candidate = job = None


def memory_budget():
    """Return currently available bytes and the hard memory ceiling, independently if known."""
    available = hard = None
    try:
        with open("/proc/meminfo") as meminfo:
            for line in meminfo:
                if line.startswith("MemAvailable:"):
                    available = int(line.split()[1]) * 1024
                elif line.startswith("MemTotal:"):
                    hard = int(line.split()[1]) * 1024
    except (OSError, ValueError):
        pass
    cgroup = Path("/sys/fs/cgroup")
    try:
        maximum = (cgroup / "memory.max").read_text().strip()
        if maximum != "max":
            hard = min(int(maximum), hard) if hard is not None else int(maximum)
    except (OSError, ValueError):
        pass
    try:
        current = int((cgroup / "memory.current").read_text())
        ceiling = hard
        try:
            high = int((cgroup / "memory.high").read_text())
            ceiling = min(ceiling, high) if ceiling is not None else high
        except (OSError, ValueError):
            pass
        if ceiling is not None:
            try:
                stat = dict(line.split() for line in (cgroup / "memory.stat").read_text().splitlines())
                reclaimable = int(stat.get("inactive_file", 0)) // 2
            except (OSError, ValueError):
                reclaimable = 0
            free = max(0, ceiling - current + reclaimable)
            available = min(available, free) if available is not None else free
    except (OSError, ValueError):
        pass
    return available, hard


def worker_limit(requested, candidates, native, diagnostics=None):
    """A zero budget is known exhaustion. Unknown memory allows one worker."""
    available, hard = memory_budget()
    # Plan assignments can each retain a numeric column. Allow for a separate
    # interpreter, ranks, correlations, pandas group indexes and aligned output.
    steps = max((len(c.steps) for c in candidates), default=0)
    scratch = 128 * 1024**2 + len(native) * (40 + steps) * 8
    if diagnostics is not None:
        diagnostics.update(memoryKnown=available is not None, availableBytes=available,
                           hardLimitBytes=hard, workerBytes=scratch)
    if hard is not None and scratch > hard:
        return 0
    capacity = int(available * 0.8) // scratch if available is not None else 1
    return min(requested, len(os.sched_getaffinity(0)), capacity)


class Workers:
    def __init__(self, scratch, requested, evaluate, infrastructure_failure, format_error, timeout_failure):
        self.scratch = scratch
        self.requested = requested
        self.evaluate = evaluate
        self.infrastructure_failure = infrastructure_failure
        self.format_error = format_error
        self.timeout_failure = timeout_failure
        self.context = multiprocessing.get_context("spawn")
        self.pool = {}

    def start(self):
        connection, child = self.context.Pipe()
        process = self.context.Process(target=_worker, args=(child, os.getpid(), self.evaluate, self.infrastructure_failure))
        try:
            process.start()
        except BaseException:
            connection.close()
            raise
        finally:
            child.close()
        self.pool[connection] = process
        return connection

    def stop(self, connection):
        process = self.pool.pop(connection)
        process.kill()
        process.join()
        process.close()
        connection.close()

    def close(self):
        for connection in list(self.pool):
            self.stop(connection)

    def run(self, candidates, native, labels, offset, check_cancel, diagnostics):
        pending = deque(c for c in candidates if c.ids and not c.failure)
        if not pending:
            return
        deadline = time.monotonic() + 3
        while True:
            check_cancel()
            limit = worker_limit(self.requested, pending, native, diagnostics)
            while len(self.pool) > limit:
                self.stop(next(iter(self.pool)))
            if limit:
                break
            hard = diagnostics["hardLimitBytes"]
            needed = diagnostics["workerBytes"]
            if (hard is not None and needed > hard) or time.monotonic() >= deadline:
                # The coordinator has already reduced the block to one full instrument.
                # Never truncate a rolling history to fit the remaining memory.
                detail = (f"One full instrument needs about {needed} bytes per worker. "
                          f"Available: {diagnostics['availableBytes']}, hard limit: {hard}.")
                for candidate in pending:
                    candidate.failure = {"failure": "EVALUATOR_RESOURCE", "detail": detail}
                return
            time.sleep(0.1)
        running = {}
        with shared_block(self.scratch / f"block-{offset}.bin", native, labels) as descriptor:
            while pending or running:
                check_cancel()
                while pending and len(running) < limit:
                    candidate = pending.popleft()
                    if not candidate.ids:
                        continue
                    connection = next((conn for conn in self.pool if conn not in running), None)
                    try:
                        connection = connection or self.start()
                        config = {k: v for k, v in candidate.cfg.items() if k != "code"}
                        increment = TimeSeriesScore(config["nanLimit"], config.get("inputs"))
                        # Stop scanning support after the first viable series, like the single scorer.
                        increment.active.viable = candidate.score.active.viable
                        increment.paired.viable = candidate.score.paired.viable
                        calculation = Calculation(config, candidate.steps, candidate.scratch, increment)
                        connection.send((descriptor, calculation, candidate.declaration.block_mask(offset)))
                    except OSError as exc:
                        if connection is not None:
                            self.stop(connection)
                        candidate.failure = self.infrastructure_failure(exc)
                        continue
                    running[connection] = (candidate, time.monotonic())
                    diagnostics["workers"] = max(diagnostics["workers"], len(running))
                if not running:
                    continue
                ready = wait(running, timeout=0.05)
                for connection, (candidate, started) in list(running.items()):
                    elapsed = time.monotonic() - started
                    if not candidate.ids or elapsed >= candidate.remaining and connection not in ready:
                        self.stop(connection)
                        candidate.failure = self.timeout_failure
                    elif connection in ready:
                        try:
                            increment, candidate.failure = connection.recv()
                            if not candidate.failure:
                                _merge_instrument(candidate.score, increment)
                            elif "factorError" in candidate.failure:
                                candidate.failure = self.format_error(candidate, candidate.failure["factorError"])
                        except (EOFError, OSError):
                            process = self.pool[connection]
                            process.join()
                            candidate.failure = {"failure": "EVALUATOR_RESOURCE" if process.exitcode == -signal.SIGKILL
                                                 else "QUANT_WORKER_FAILED"}
                            self.stop(connection)
                    else:
                        continue
                    running.pop(connection)
                    candidate.remaining -= elapsed
            for connection in list(self.pool):
                try:
                    connection.send("release")
                except OSError:
                    self.stop(connection)

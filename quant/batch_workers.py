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
    score: object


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


def worker_limit(requested, candidates, native):
    """Measure host and container headroom before admitting calculations for a block."""
    available = os.sysconf("SC_AVPHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
    try:
        with open("/proc/meminfo") as meminfo:
            for line in meminfo:
                if line.startswith("MemAvailable:"):
                    available = int(line.split()[1]) * 1024
                    break
        cgroup = Path("/sys/fs/cgroup")
        current = int((cgroup / "memory.current").read_text())
        inactive_file = dict(line.split() for line in (cgroup / "memory.stat").read_text().splitlines()).get("inactive_file", 0)
        # The kernel can evict cold, clean file pages without swapping process memory.
        reclaimable = int(inactive_file) // 2
        for name in ("memory.max", "memory.high"):
            limit = (cgroup / name).read_text().strip()
            if limit != "max":
                available = min(available, int(limit) - current + reclaimable)
    except (OSError, ValueError):
        pass
    # Plan assignments can each retain a numeric column. Allow for a separate
    # interpreter, ranks, correlations, pandas group indexes and aligned output.
    steps = max((len(c.steps) for c in candidates), default=0)
    scratch = 128 * 1024**2 + len(native) * (40 + steps) * 8
    return max(1, min(requested, len(os.sched_getaffinity(0)), int(available * 0.8) // scratch))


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
        limit = worker_limit(self.requested, pending, native)
        while len(self.pool) > limit:
            self.stop(next(iter(self.pool)))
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
                        calculation = Calculation(config, candidate.steps, candidate.scratch, candidate.score)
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
                            candidate.score, candidate.failure = connection.recv()
                            if candidate.failure and "factorError" in candidate.failure:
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

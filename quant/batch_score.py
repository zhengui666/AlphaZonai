"""Score independent causal plans against shared, complete native instrument blocks."""
from contextlib import ExitStack, closing
from dataclasses import dataclass, field
import errno
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
import time

import numpy as np
import pyarrow.parquet as pq

from bridge import compile_isolated, evaluator_deadline, factor_failure
from batch_workers import Workers
from factor import FactorOutput, evaluate_entry, fields, time_series_factor
from factor_plan import FACTOR_RUNTIME_VERSION
from score import TimeSeriesScore
from score_cache import cache_path, locked_entry, read_entry, save_aligned_entry
from snapshot_blocks import block_eligibility, eligibility_columns, instrument_blocks


def infrastructure_failure(exc):
    if isinstance(exc, MemoryError) or isinstance(exc, OSError) and exc.errno in (
        errno.ENOSPC, errno.ENOMEM, errno.EDQUOT, errno.EFBIG, errno.EAGAIN
    ):
        return {"failure": "EVALUATOR_RESOURCE"}
    if str(exc) == "SANDBOX_UNAVAILABLE":
        return {"failure": "SANDBOX_UNAVAILABLE"}
    return {"failure": "QUANT_WORKER_FAILED"}


def timeout_result(deadline):
    return {"failure": "EVALUATOR_TIMEOUT",
            "detail": f"The causal evaluator exceeded the {deadline}-second workload deadline."}


def append_array(path, array):
    with path.open("ab") as out:
        array.tofile(out)


def array_file(path, dtype, count):
    if path.stat().st_size != count * np.dtype(dtype).itemsize:
        raise RuntimeError("QUANT_WORKER_FAILED: incomplete aligned signal")
    return np.memmap(path, dtype=dtype, mode="r") if count else np.empty(0, dtype=dtype)


class Declaration:
    """Share preflight and its aligned input mask across identical declarations."""
    def __init__(self, path, cfg, scratch, rows):
        self.path = path
        self.inputs = cfg.get("inputs")
        self.mask_path = scratch / (path.stem + ".bool")
        self.block_path = scratch / (path.stem + ".block")
        self.preflight = TimeSeriesScore(cfg["nanLimit"], self.inputs)
        self.known = path.exists()
        self.failure = None
        self.cached_mask = None
        if self.known:
            (_, self.failure), cached = read_entry(path)
            if not self.failure and "inputEligible" in cached.schema_arrow.names:
                # Expand a cached bit mask once, in bounded chunks. Later blocks
                # gather precisely their physical ordinals from the mapped file.
                for chunk in cached.iter_batches(columns=["inputEligible"], use_threads=False):
                    append_array(self.mask_path, chunk.column(0).to_numpy(zero_copy_only=False))
                self.cached_mask = array_file(self.mask_path, np.bool_, rows)

    def observe(self, native, labels, ordinals):
        if self.known:
            if self.cached_mask is not None:
                self.cached_mask[ordinals].tofile(self.block_path)
            return
        mask = None
        frame = labels
        if self.inputs:
            mask = block_eligibility(native, labels, self.inputs)
            append_array(self.mask_path, mask)
            frame = labels.assign(inputEligible=mask)
        self.preflight.update_inputs(frame)

    def block_mask(self, offset):
        # Only the admitted workers map the masks they need. Multiple factors
        # with one declaration share the same file pages for the current block.
        if self.cached_mask is not None:
            return self.block_path, 0
        if self.inputs and not self.known:
            return self.mask_path, offset
        return None

    def finish(self, positions, check_cancel):
        if not self.known:
            self.failure = self.preflight.input_failure()
            signals = self.mask_columns(len(positions))
            save_aligned_entry(self.path, signals, {}, positions, [{}, self.failure], check_cancel)

    def mask_columns(self, rows):
        if self.inputs and rows:
            mask = self.cached_mask if self.known else array_file(self.mask_path, np.bool_, rows)
            if mask is not None:
                return {"inputEligible": mask}
        return {}


@dataclass(eq=False)
class Candidate:
    cfg: dict
    path: Path
    scratch: Path
    ids: list = field(default_factory=list)
    declaration: Declaration | None = None
    steps: list | None = None
    failure: dict | None = None
    remaining: float = 0
    score: TimeSeriesScore | None = None

    def compile(self, deadline):
        self.score = TimeSeriesScore(self.cfg["nanLimit"], self.cfg.get("inputs"))
        self.remaining = deadline
        self.scratch.mkdir()
        source = self.cfg["code"]
        script = self.scratch / "source.py"
        started = time.monotonic()
        try:
            script.write_text(source, encoding="utf8")
            process = compile_isolated(script, deadline)
            if process.returncode:
                self.failure = factor_failure(process, source)
            else:
                self.steps = time_series_factor(json.loads(process.stdout))
        except FactorOutput as exc:
            self.failure = kernel_error(self, str(exc))
        except subprocess.TimeoutExpired:
            self.failure = timeout_result(deadline)
        except UnicodeEncodeError:
            self.failure = {"failure": "FACTOR_INPUT", "detail": "The source is not a valid UTF-8 Python expression."}
        except FileNotFoundError:
            self.failure = {"failure": "SANDBOX_UNAVAILABLE"}
        except (OSError, ValueError, RuntimeError, MemoryError) as exc:
            self.failure = infrastructure_failure(exc)
        self.remaining -= time.monotonic() - started

    def publish(self, positions, checkpoint):
        if self.declaration.failure:
            return self.declaration.failure
        if self.failure:
            return self.failure
        result = self.score.finish(known_input_ok=True)
        result["coverage"]["factorRuntime"] = FACTOR_RUNTIME_VERSION
        mask = self.declaration.mask_columns(len(positions))
        physical = mask if self.declaration.known else {}
        instrument = {} if physical else mask
        for name, dtype in (("factor", np.float64), ("abstain", np.bool_)):
            path = self.scratch / name
            if name == "factor" or path.exists():
                instrument[name] = array_file(path, dtype, len(positions))
        save_aligned_entry(self.path, instrument, physical, positions, result, checkpoint)
        return result


def _evaluate_block(candidate, native, labels, mask):
    # Only projection of native observations enters the trusted plan executor.
    # Labels, availability masks and per-factor outputs belong to the scorer.
    values, flags = evaluate_entry(candidate.steps, native, False, "factor")
    frame = labels.assign(factor=values)
    if candidate.cfg.get("horizon"):
        frame.attrs.setdefault("horizonNs", candidate.cfg["horizon"] * 60_000_000_000)
    if mask is not None:
        frame["inputEligible"] = mask
    if flags is not None:
        frame["abstain"] = flags
    candidate.score.update(frame, track_inputs=False)
    append_array(candidate.scratch / "factor", values)
    if flags is not None:
        append_array(candidate.scratch / "abstain", flags)


def kernel_error(candidate, message):
    result = subprocess.CompletedProcess([], 1, stderr=message.encode())
    return factor_failure(result, candidate.cfg["code"])


class BatchCancelled(Exception):
    pass


def request_problem(spec):
    if spec.get("evaluationMode") != "time_series":
        return {"failure": "QUANT_WORKER_FAILED"}
    if type(spec.get("nanLimit")) not in (float, int) or not 0 <= spec["nanLimit"] <= 1:
        return {"failure": "QUANT_WORKER_FAILED"}
    if "horizon" in spec and spec["horizon"] is not None:
        if type(spec["horizon"]) not in (float, int) or not math.isfinite(spec["horizon"]) or spec["horizon"] <= 0:
            return {"failure": "QUANT_WORKER_FAILED"}
    if not isinstance(spec.get("code"), str):
        return {"failure": "FACTOR_INPUT", "detail": "Supply the factor as source text."}
    inputs = spec.get("inputs")
    if inputs is None:
        return None
    if (not isinstance(inputs, dict) or not isinstance(inputs.get("fields", []), list)
            or not all(isinstance(k, str) and k for k in inputs.get("fields", []))
            or type(inputs.get("minHistory", 1)) is not int or not 0 < inputs.get("minHistory", 1) <= 2**53 - 1):
        return {"failure": "FACTOR_INPUT", "detail": "Use native field names and a positive integer minHistory."}
    for name in ("maxAgeSeconds", "windowSeconds"):
        if name not in inputs:
            continue
        value = inputs[name]
        if type(value) not in (float, int) or not 0 <= value < math.inf or (name == "windowSeconds" and value == 0):
            return {"failure": "FACTOR_INPUT", "detail": "Use a positive finite windowSeconds and a nonnegative finite maxAgeSeconds."}
    return None


def evaluate_misses(data, candidates, scratch, locks, cfg, diagnostics, check_cancel):
    rows = pq.read_metadata(data / "features.parquet").num_rows
    deadline = evaluator_deadline(data / "features.parquet")
    declarations = {}
    links = {c: cache_path(data, "inputs", "time_series", c.cfg.get("inputs"))
             for c in candidates}
    # Standalone scores also hold a factor lock before acquiring their input lock.
    for path in sorted(set(links.values())):
        locks.enter_context(locked_entry(path))
    for c in candidates:
        check_cancel()
        path = links[c]
        if path not in declarations:
            declarations[path] = Declaration(path, c.cfg, scratch, rows)
        c.declaration = declarations[path]
        if c.ids and not c.declaration.failure:
            c.compile(deadline)
    active = [c for c in candidates if c.ids and not c.declaration.failure
              and not (c.failure and c.declaration.known)]
    if not active:
        return {c: c.declaration.failure or c.failure for c in candidates}
    required = set()
    for c in active:
        if c.steps is not None:
            required.update(fields(c.steps, stream=True))
        if not c.declaration.known:
            required.update(eligibility_columns(c.cfg.get("inputs") or {}))

    # Signals append in instrument order. A single shared inverse permutation
    # restores physical ordinals while writing each ordinary Parquet cache entry.
    positions = np.memmap(scratch / "positions.i64", dtype=np.int64, mode="w+", shape=rows) if rows else []
    written = 0
    used = {c.declaration for c in active}
    blocks = instrument_blocks(data, required, scratch, checkpoint=check_cancel, diagnostics=diagnostics)
    pool = Workers(scratch, cfg.get("workers", 1), _evaluate_block, infrastructure_failure,
                   kernel_error, timeout_result(deadline))
    with closing(pool), closing(blocks):
        for ordinals, native, labels in blocks:
            positions[ordinals] = np.arange(written, written + len(ordinals), dtype=np.int64)
            for declaration in used:
                declaration.observe(native, labels, ordinals)
            pool.run(active, native, labels, written, check_cancel, diagnostics)
            written += len(ordinals)
            del native, labels, ordinals
    if written != rows:
        raise RuntimeError("QUANT_WORKER_FAILED: snapshot row counts differ")
    for declaration in used:
        declaration.finish(positions, check_cancel)
    results = {}
    for c in candidates:
        check_cancel()
        if c.ids:
            def checkpoint():
                check_cancel()
                if not c.ids:
                    raise BatchCancelled

            try:
                results[c] = c.publish(positions, checkpoint)
            except BatchCancelled:
                continue
            except (OSError, MemoryError, RuntimeError) as exc:
                results[c] = infrastructure_failure(exc)
    return results


def score_batch(data, cfg):
    """Batch only explicit time-series scores for one snapshot and one holdout."""
    results = {}
    diagnostics = {"decodedFeaturePasses": 0, "decodedLabelPasses": 0, "workers": 0}
    cancel_dir = Path(cfg["cancelDir"]) if cfg.get("cancelDir") else None
    specs = cfg["candidates"]
    ids = [c["id"] for c in specs]
    if any(not isinstance(i, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", i) for i in ids) or len(set(ids)) != len(ids):
        raise ValueError("A score batch requires unique candidate IDs.")
    directory = data / "score-cache"
    directory.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=directory) as tmp, ExitStack() as locks:
        scratch = Path(tmp)
        by_path = {}
        for spec in specs:
            problem = request_problem(spec)
            if problem:
                results[spec["id"]] = problem
                continue
            path = cache_path(data, "factor", "time_series", spec.get("inputs"),
                              spec["code"], spec["nanLimit"], spec.get("horizon"))
            if path not in by_path:
                by_path[path] = Candidate(spec, path, scratch / path.stem)
            by_path[path].ids.append(spec["id"])

        def check_cancel():
            if cancel_dir:
                for candidate in by_path.values():
                    for candidate_id in candidate.ids.copy():
                        if (cancel_dir / candidate_id).exists():
                            results[candidate_id] = {"failure": "CANDIDATE_INTERRUPTED"}
                            candidate.ids.remove(candidate_id)
            if all(not c.ids for c in by_path.values()):
                raise BatchCancelled

        try:
            check_cancel()
            misses = []
            # Global path order avoids cycles across overlapping batches and singletons.
            for path, candidate in sorted(by_path.items()):
                if not candidate.ids:
                    continue
                locks.enter_context(locked_entry(path))
                if path.exists():
                    result, _ = read_entry(path)
                    results.update(dict.fromkeys(candidate.ids, result))
                    candidate.ids.clear()
                else:
                    misses.append(candidate)
            if misses:
                computed = evaluate_misses(data, misses, scratch, locks, cfg, diagnostics, check_cancel)
                check_cancel()
                for candidate, result in computed.items():
                    results.update(dict.fromkeys(candidate.ids, result))
        except BatchCancelled:
            pass
        except (OSError, MemoryError, RuntimeError, ValueError) as exc:
            failure = infrastructure_failure(exc)
            results.update({i: failure for i in ids if i not in results})
    return {"results": results, **diagnostics,
            "decodedInputPasses": max(diagnostics["decodedFeaturePasses"], diagnostics["decodedLabelPasses"])}

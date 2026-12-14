from contextlib import redirect_stdout
from io import StringIO
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd

QUANT = Path(__file__).resolve().parents[1] / "quant"
sys.path.insert(0, str(QUANT))
import bridge
import batch_score
from benchmark import compare_snapshot, controls
from snapshot_blocks import instrument_blocks


SECOND = 1_000_000_000
MINUTE = 60 * SECOND
CONFIG = {"evaluationMode": "time_series", "horizon": 2, "nanLimit": .3, "targetField": "close"}
ROLLING = {
    "id": "rolling", "kind": "candidate", "parentId": "instrument",
    "code": ("def factor(df):\n"
             "    value = rolling_mean(df.close, 4)\n"
             "    active = df.size_flag > 0\n"
             "    return pd.DataFrame({'factor': value.where(active), 'abstain': ~active})"),
    "inputs": {"fields": ["amount"], "minHistory": 2, "windowSeconds": 210, "maxAgeSeconds": 9},
}
INSTRUMENT = {
    "id": "instrument", "kind": "baseline",
    "code": "def factor(df): return lag(df.close, 1)",
}
run_kernel = batch_score._evaluate_block


def interrupt_test_kernel(candidate, native, labels, mask):
    """Picklable fault injection for the child that owns the indicated calculation."""
    key = candidate.cfg["id"]
    if key == "cancel":
        # The real coordinator observes this marker after the child starts this calculation.
        Path(candidate.cfg["testCancelMarker"]).touch()
    if key == "stop-bridge":
        ready = Path(candidate.cfg["testReady"])
        writing = ready.with_suffix(".tmp")
        writing.write_text(str(os.getpid()))
        writing.replace(ready)
        time.sleep(60)
    if key in ("cancel", "timeout"):
        time.sleep(bridge._wall_seconds(15))
    if key == "exhausted":
        raise MemoryError
    return run_kernel(candidate, native, labels, mask)


def snapshot(directory, start_minute, seed):
    rng = np.random.default_rng(seed)
    rows = []
    for minute in range(90):
        ts = (start_minute + minute) * MINUTE + (minute * 17 % 19) * SECOND
        for asset, stream, skip in [("A", "fast", 0), ("A", "slow", 5), ("B", "fast", 7), ("C", "slow", 9)]:
            if skip and minute % skip == 0:
                continue
            for _ in range(2 if minute % 11 == 0 else 1):
                i = len(rows)
                rows.append({"instrument": asset, "bar_type": stream, "ts": ts,
                             "ts_event": ts - (17 if i % 13 == 0 else 1) * SECOND,
                             "close": 100 + rng.normal(), "size_flag": int(i % 8 != 0),
                             "amount": np.nan if i % 14 == 0 else rng.uniform()})
    native = pd.DataFrame(rows)
    labels = bridge.return_labels(native, CONFIG["horizon"], "close", bar_streams=True)
    directory.mkdir()
    # Native receipt ties span row groups, and labels have different physical grouping.
    native.to_parquet(directory / "features.parquet", row_group_size=7, index=False)
    labels.to_parquet(directory / "labels.parquet", row_group_size=13, index=False)
    return native, labels


def request(*entries):
    return {"candidates": [{**CONFIG, **entry} for entry in entries], "workers": 2}


def standalone(data, entry):
    return bridge.score_frame(data, entry["code"], CONFIG["nanLimit"], CONFIG["evaluationMode"],
                              entry.get("inputs"), horizon=CONFIG["horizon"])


def compare(data, **phase):
    return compare_snapshot(data, {**CONFIG, "factors": [INSTRUMENT, ROLLING], **phase}, bridge.score_frame)


class InstrumentBlocks(unittest.TestCase):
    def test_short_histories_share_a_block_without_splitting_long_ones(self):
        native = pd.DataFrame({"instrument": list("ABCABCCCCD"), "ts": np.arange(10) // 2,
                               "sequence": np.arange(10, dtype=np.uint64) + np.uint64(2**62)})
        labels = native[["instrument", "ts"]].assign(target=np.arange(10, dtype=float))
        with TemporaryDirectory() as tmp:
            data = Path(tmp)
            native.to_parquet(data / "features.parquet", index=False, row_group_size=3)
            labels.to_parquet(data / "labels.parquet", index=False, row_group_size=2)
            for limit, expected in [(4, [[0, 3, 1, 4], [2, 5, 6, 7, 8], [9]]),
                                    (10, [[0, 3, 1, 4, 2, 5, 6, 7, 8, 9]])]:
                with self.subTest(limit=limit), patch("snapshot_blocks.BATCH_ROWS", limit):
                    blocks = list(instrument_blocks(data, ["sequence"], data))
                    self.assertEqual([positions.tolist() for positions, _, _ in blocks], expected)
                    for positions, features, targets in blocks:
                        pd.testing.assert_series_equal(features.sequence, native.sequence.iloc[positions].reset_index(drop=True))
                        pd.testing.assert_frame_equal(targets, labels.iloc[positions].reset_index(drop=True))


class SharedTimeSeriesScoring(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not bridge.sandbox_available():
            raise unittest.SkipTest("the local Bubblewrap factor worker is unavailable")

    def test_distinct_plans_and_cached_comparisons_match_standalone_on_both_windows(self):
        # Warm control signals through the same cache that the matched-support comparison consumes.
        references = [{**control, "id": f"control{i}"} for i, control in enumerate(controls("time_series", "close"))]
        factors = [INSTRUMENT, ROLLING, *references]
        directions = {}
        with TemporaryDirectory() as tmp:
            for phase, start, seed in [("discovery", 0, 491), ("confirmation", 90, 170)]:
                with self.subTest(phase=phase):
                    isolated = Path(tmp) / (phase + "-standalone")
                    shared = Path(tmp) / (phase + "-batch")
                    snapshot(isolated, start, seed)
                    native, labels = snapshot(shared, start, seed)
                    expected = {entry["id"]: standalone(isolated, entry) for entry in factors}
                    phase_config = {"benchmarkPhase": phase, "directions": directions}
                    expected_comparison = compare(isolated, **phase_config)

                    process = subprocess.run([sys.executable, str(QUANT / "bridge.py"), "score-batch", str(shared)],
                                             input=json.dumps(request(*factors)), capture_output=True, text=True,
                                             check=True, timeout=60)
                    batch = json.loads(process.stdout)
                    self.assertEqual(batch["decodedInputPasses"], 1)
                    # A standalone recalculation here would mask missing or incompatible batch output files.
                    with patch("bridge._score_frame", side_effect=AssertionError("Missing batch score cache")):
                        actual_comparison = compare(shared, **phase_config)
                        self.assertEqual(actual_comparison, expected_comparison)
                        self.assertEqual(len(actual_comparison["comparisons"]), 3)
                        for entry in factors:
                            result, rows = standalone(shared, entry)
                            expected_result, expected_rows = expected[entry["id"]]
                            self.assertEqual(batch["results"][entry["id"]], expected_result)
                            self.assertEqual(result, expected_result)
                            pd.testing.assert_frame_equal(rows, expected_rows, check_exact=True, check_like=True)

                    result, rolling_rows = expected["rolling"]
                    # Fixed outputs of the v0.4.2 standalone evaluator, before the shared-kernel refactor.
                    reference_scores = ([-.36743429230999247, -.3338317153277368, .06241518151951425,
                                         -2.4506383461410977, -2.5768085093753337] if phase == "discovery" else
                                        [-.3771515033351391, -.3439567585437468, .14921528539296905,
                                         -2.4759109617783612, -2.1096235577622813])
                    metrics = ("ic", "rank_ic", "mi", "icir", "rank_icir")
                    np.testing.assert_allclose([result["scores"][k] for k in metrics], reference_scores, rtol=1e-12)
                    coverage = result["coverage"]
                    counts = ("instruments", "series", "inputUnavailable", "abstained", "outputMissing",
                              "scoredRows", "irWindows", "independentBlocks", "supportedDirection")
                    self.assertEqual([coverage[k] for k in counts], [3, 4, 51, 32, 5, 240, 20, 3, -1])
                    self.assertEqual(coverage["scoringRows"], int(labels.target.notna().sum()))
                    pair = actual_comparison["comparisons"][0]
                    self.assertEqual(pair["coverage"]["pairedRows"], 240)
                    self.assertEqual(pair["candidate"]["direction"], expected_comparison["standalone"][-1]["direction"])
                    if phase == "discovery":
                        directions = {row["id"]: row["direction"] for row in actual_comparison["standalone"]}
                    else:
                        self.assertEqual({row["id"]: row["direction"] for row in actual_comparison["standalone"]}, directions)
                        parent = next(row for row in actual_comparison["standalone"] if row["id"] == "instrument")
                        self.assertGreater(parent["rawScores"]["rank_ic"], 0)
                        self.assertLess(parent["scores"]["rank_ic"], 0)

                    # Even the first tied receipts in confirmation start with an empty history for that window.
                    rolling = native.groupby(["instrument", "bar_type"], sort=False).close.transform(
                        lambda s: s.rolling(4).mean()).where(native.size_flag > 0)
                    np.testing.assert_equal(rolling_rows.factor.to_numpy(), rolling.to_numpy())
                    previous = native.groupby(["instrument", "bar_type"], sort=False).close.shift(1)
                    np.testing.assert_equal(expected["instrument"][1].factor.to_numpy(), previous.to_numpy())
                    for _, group in labels.groupby(["instrument", "bar_type"]):
                        self.assertTrue(group.target.loc[group.ts > group.ts.max() - CONFIG["horizon"] * MINUTE].isna().all())

    def test_cold_compare_command_batches_only_scoreable_held_out_definitions(self):
        skipped = [
            {"id": "unused", "kind": "baseline", "code": "def factor(df): return -df.amount"},
            {"id": "unavailable", "kind": "candidate", "unavailable": "No source was recovered.",
             "code": "def factor(df): return df.ts"},
            {"id": "panel", "kind": "candidate", "evaluationMode": "cross_sectional",
             "code": "def factor(df): return cs_rank(df.close)"},
            {"id": "late", "kind": "candidate", "code": "def factor(df): return df.close.shift(-1)"},
        ]
        references = controls("time_series", CONFIG["targetField"])
        required = [INSTRUMENT, ROLLING, *references]
        directions = {entry["id"]: -1 for entry in [*required, *skipped[:-1]]}
        config = {**CONFIG, "benchmarkPhase": "confirmation", "directions": directions,
                  "factors": [INSTRUMENT, ROLLING, *skipped]}
        run_batch = batch_score.score_batch
        submissions = []

        def measured_batch(data, body):
            response = run_batch(data, body)
            submissions.append(([entry["code"] for entry in body["candidates"]], response["decodedInputPasses"]))
            return response

        def command(data):
            stdout = StringIO()
            previous = signal.getsignal(signal.SIGTERM)
            try:
                with patch.object(sys, "argv", [str(QUANT / "bridge.py"), "compare", str(data)]), \
                     patch.object(sys, "stdin", StringIO(json.dumps(config))), redirect_stdout(stdout), \
                     patch("batch_score.score_batch", measured_batch):
                    runpy.run_path(str(QUANT / "bridge.py"), run_name="__main__")
            finally:
                signal.signal(signal.SIGTERM, previous)
            return json.loads(stdout.getvalue())

        with TemporaryDirectory() as tmp:
            isolated, shared = Path(tmp) / "isolated", Path(tmp) / "shared"
            snapshot(isolated, 90, 170)
            snapshot(shared, 90, 170)
            expected = compare_snapshot(isolated, config, bridge.score_frame)
            result = command(shared)
            self.assertEqual(result, expected)
            self.assertEqual(sum(passes for _, passes in submissions), 1)
            self.assertCountEqual([code for codes, _ in submissions for code in codes],
                                  [entry["code"] for entry in required])
            by_id = {row["id"]: row for row in result["standalone"]}
            self.assertNotIn("unused", by_id)
            self.assertEqual(by_id["unavailable"]["failure"], "BASELINE_UNAVAILABLE")
            self.assertEqual(by_id["panel"]["failure"], "EVALUATION_MODE_MISMATCH")
            self.assertEqual(by_id["late"]["failure"], "MISSING_DISCOVERY_DIRECTION")
            submissions.clear()
            self.assertEqual(command(shared), expected)
            self.assertEqual(sum(passes for _, passes in submissions), 0)

    def test_rejection_and_cancellation_leave_other_ready_candidates_scoreable(self):
        hidden_label = {"id": "label", "code": "def factor(df): return df.target"}
        lookahead = {"id": "lookahead", "code": "def factor(df): return df.close.shift(-1)"}
        event = {"id": "event", "code": "def event_signal_move(e): return e.close\ndef factor(df): return df.close"}
        missing = {**lookahead, "id": "missing", "inputs": {"fields": ["missing_field"]}}
        malformed = {**INSTRUMENT, "id": "malformed", "inputs": {"fields": None}}
        cancelled = {"id": "cancelled", "code": "def factor(df): return df.amount"}
        with TemporaryDirectory() as tmp:
            shared, isolated = Path(tmp) / "shared", Path(tmp) / "isolated"
            snapshot(shared, 0, 398)
            snapshot(isolated, 0, 398)
            cancelled_dir = Path(tmp) / "cancel"
            cancelled_dir.mkdir()
            marker = cancelled_dir / cancelled["id"]
            marker.touch()
            # A prior independent preflight caches eligibility in physical row order.
            bridge.scoring_inputs(shared, CONFIG["nanLimit"], "time_series", ROLLING["inputs"])
            twin = {**ROLLING, "id": "twin"}
            cfg = {**request(hidden_label, lookahead, event, missing, malformed, cancelled, INSTRUMENT, ROLLING, twin),
                   "cancelDir": str(cancelled_dir)}
            compiler = batch_score.compile_isolated
            compiled = []

            def count_compile(script, deadline):
                compiled.append(script.read_text())
                return compiler(script, deadline)

            with patch("batch_score.compile_isolated", count_compile):
                batch = batch_score.score_batch(shared, cfg)
            self.assertEqual(batch["decodedInputPasses"], 1)
            self.assertEqual(compiled.count(ROLLING["code"]), 1)
            results = batch["results"]
            self.assertEqual(results["label"]["failure"], "FACTOR_RUNTIME")
            self.assertEqual(results["lookahead"]["failure"], "LOOKAHEAD")
            self.assertEqual(results["event"]["failure"], "UNSUPPORTED_FACTOR")
            self.assertEqual(results["missing"]["failure"], "INSUFFICIENT_INPUT_COVERAGE")
            self.assertEqual(results["malformed"]["failure"], "FACTOR_INPUT")
            self.assertEqual(results["cancelled"]["failure"], "CANDIDATE_INTERRUPTED")
            for entry in (hidden_label, lookahead, event, missing, INSTRUMENT):
                self.assertEqual(results[entry["id"]], standalone(isolated, entry)[0])
            expected_rolling, expected_rows = standalone(isolated, ROLLING)
            self.assertEqual(results["twin"], expected_rolling)
            self.assertEqual(results["rolling"], expected_rolling)
            with patch("bridge._score_frame", side_effect=AssertionError("Lost completed sibling")):
                self.assertEqual(standalone(shared, INSTRUMENT)[0], results["instrument"])
                pd.testing.assert_frame_equal(standalone(shared, twin)[1], expected_rows, check_exact=True, check_like=True)

            marker.unlink()
            retried = batch_score.score_batch(shared, {**request(cancelled, INSTRUMENT), "cancelDir": str(cancelled_dir)})
            self.assertEqual(retried["results"]["cancelled"], standalone(isolated, cancelled)[0])
            self.assertEqual(retried["results"]["instrument"], results["instrument"])
            self.assertEqual(batch_score.score_batch(shared, request(cancelled, INSTRUMENT))["decodedInputPasses"], 0)

    def test_spilled_native_rows_survive_interrupted_peer_kernels(self):
        count = 128
        rng = np.random.default_rng(47)
        native = pd.DataFrame({
            "instrument": ["B", "A", None, "A"] * (count // 4),
            "ts": np.arange(count) // 5 * SECOND,
            "close": 20 + rng.normal(size=count),
            "sequence": np.uint64(2**62) + np.arange(count, dtype=np.uint64),
            # The native Arrow fallback packs this heterogeneous field, including None.
            "opaque": [None, {}, ["feed"], {"x": 1}] * (count // 4),
        })
        # Older snapshots may require a stable timestamp sort before running history operators.
        native = native.iloc[np.roll(np.arange(count), 19)].reset_index(drop=True)
        labels = native[["ts", "instrument"]].assign(target=rng.normal(size=count))
        survivor = {"id": "survivor", "inputs": {"fields": ["opaque"]},
                    "code": "def factor(df): return (df.sequence - 4611686018427387904) + lag(df.close, 1)"}
        timeout = {"id": "timeout", "code": "def factor(df): return -df.close"}
        cancelled = {"id": "cancel", "code": "def factor(df): return df.close"}
        exhausted = {"id": "exhausted", "code": "def factor(df): return df.sequence"}
        with TemporaryDirectory() as temp:
            isolated, shared, cancel_dir = (Path(temp) / name for name in ("isolated", "shared", "cancel"))
            cancel_dir.mkdir()
            for data in (isolated, shared):
                data.mkdir()
                bridge.write_features(native.copy(), data / "features.parquet")
                labels.to_parquet(data / "labels.parquet", row_group_size=7, index=False)
            cancelled["testCancelMarker"] = str(cancel_dir / cancelled["id"])
            with patch("batch_score._evaluate_block", interrupt_test_kernel), patch("batch_score.evaluator_deadline", return_value=bridge._wall_seconds(3)), \
                 patch("snapshot_blocks.BATCH_ROWS", 11):
                cfg = {**request(timeout, cancelled, exhausted, survivor), "cancelDir": str(cancel_dir)}
                batch = batch_score.score_batch(shared, cfg)
            results = batch["results"]
            self.assertEqual((batch["decodedFeaturePasses"], batch["decodedLabelPasses"]), (1, 1))
            self.assertGreater(batch["partitionReaderOpens"], 0)
            self.assertEqual(batch["partitionReaderOpens"], batch["partitionFiles"])
            self.assertEqual(results["timeout"]["failure"], "EVALUATOR_TIMEOUT")
            self.assertEqual(results["cancel"]["failure"], "CANDIDATE_INTERRUPTED")
            self.assertEqual(results["exhausted"]["failure"], "EVALUATOR_RESOURCE")
            expected, expected_rows = standalone(isolated, survivor)
            self.assertIn("scores", expected)
            self.assertEqual(results["survivor"], expected)
            with patch("bridge._score_frame", side_effect=AssertionError("Lost completed sibling")):
                _, actual_rows = standalone(shared, survivor)
            pd.testing.assert_frame_equal(actual_rows, expected_rows, check_exact=True, check_like=True)
            np.testing.assert_equal(actual_rows.inputEligible.to_numpy(),
                                    (native.instrument.notna() & native.opaque.notna()).to_numpy())

    def test_sigterm_reaps_an_active_worker_and_removes_private_scratch(self):
        with TemporaryDirectory() as tmp:
            data, ready = Path(tmp) / "discovery", Path(tmp) / "worker-ready"
            snapshot(data, 0, 491)
            original, original_rows = standalone(data, ROLLING)
            cache = data / "score-cache"
            entries = set(cache.glob("*.parquet"))
            paused = {**INSTRUMENT, "id": "stop-bridge", "testReady": str(ready)}
            # Use the real CLI, sandbox compiler and worker pool. Block only the trusted test
            # kernel, after the child has opened the first read-only instrument mapping.
            launch = ("import runpy, sys\n"
                      "import test_batch_score as fixture\n"
                      "fixture.batch_score._evaluate_block = fixture.interrupt_test_kernel\n"
                      "sys.argv = sys.argv[1:]\n"
                      "runpy.run_path(sys.argv[0], run_name='__main__')")
            with subprocess.Popen([sys.executable, "-c", launch, str(QUANT / "bridge.py"), "score-batch", str(data)],
                                  cwd=Path(__file__).parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, text=True) as proc:
                try:
                    proc.stdin.write(json.dumps(request(ROLLING, paused)))
                    proc.stdin.close()
                    deadline = time.monotonic() + 20
                    while not ready.exists() and proc.poll() is None and time.monotonic() < deadline:
                        time.sleep(.02)
                    self.assertTrue(ready.exists(), proc.stderr.read() if proc.poll() is not None else "Worker never opened the block")
                    self.assertTrue(any(cache.glob("tmp*/block-*.bin")))
                    worker_pid = int(ready.read_text())
                    proc.terminate()
                    self.assertEqual(proc.wait(timeout=10), 128 + signal.SIGTERM)
                    self.assertFalse(Path(f"/proc/{worker_pid}").exists())
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
            self.assertEqual(set(cache.glob("*.parquet")), entries)
            self.assertFalse(any(p.is_dir() or p.suffix == ".tmp" for p in cache.iterdir()))
            with patch("bridge._score_frame", side_effect=AssertionError("Lost preexisting score")):
                result, rows = standalone(data, ROLLING)
            self.assertEqual(result, original)
            pd.testing.assert_frame_equal(rows, original_rows, check_exact=True, check_like=True)
            recovered = batch_score.score_batch(data, request(ROLLING, INSTRUMENT))
            self.assertEqual(recovered["decodedInputPasses"], 1)
            self.assertIn("scores", recovered["results"]["instrument"])

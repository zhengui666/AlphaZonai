"""Synthetic worker receipt cannot be reused after file/scope substitution."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from bridge import _fixed_prepare_receipt, _fixed_verify_receipt

class SealedFixedBenchmark(unittest.TestCase):
    def test_scope_and_bytes_are_bound_for_evaluator(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            files = ("features.parquet", "labels.parquet", "decisions.parquet", "decision_labels.parquet")
            for name in files:
                (path / name).write_bytes(name.encode())
            config = dict(benchmarkPhase="discovery", benchmarkWindow=dict(startNs="1",endExclusiveNs="2"),
                          evaluationMode="cross_sectional", horizon=1, decisionIntervalSeconds=60,
                          maxQuoteAgeSeconds=15, fixedReturnControlLag=3)
            config["preparedBenchmarkReceipt"] = _fixed_prepare_receipt(config, path)
            self.assertEqual(_fixed_verify_receipt(config, path), config["preparedBenchmarkReceipt"])
            for change in (dict(benchmarkPhase="confirmation"), dict(horizon=2), dict(maxLabelAgeSeconds=0),
                           dict(decisionIntervalSeconds=90), dict(maxQuoteAgeSeconds=16),
                           dict(evaluationMode="time_series"), dict(benchmarkWindow=dict(startNs="2",endExclusiveNs="3")),
                           dict(preparedBenchmarkReceipt=None)):
                with self.assertRaisesRegex(RuntimeError, "BENCHMARK_SNAPSHOT_MISMATCH"):
                    _fixed_verify_receipt(config | change, path)
            for name in files:
                file = path / name
                previous = file.read_bytes()
                file.write_bytes(previous + b"w")
                with self.assertRaisesRegex(RuntimeError, "BENCHMARK_SNAPSHOT_MISMATCH"):
                    _fixed_verify_receipt(config, path)
                file.write_bytes(previous)

    def test_unmodified_controls_still_require_a_matching_scope(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            for name in ("features.parquet", "labels.parquet"):
                (path / name).write_bytes(name.encode())
            config = dict(benchmarkPhase="discovery", benchmarkWindow=dict(startNs="1", endExclusiveNs="2"),
                          evaluationMode="time_series", horizon=1, maxLabelAgeSeconds=0)
            config["preparedBenchmarkReceipt"] = _fixed_prepare_receipt(config, path)
            self.assertEqual(_fixed_verify_receipt(config, path), config["preparedBenchmarkReceipt"])
            with self.assertRaisesRegex(RuntimeError, "BENCHMARK_SNAPSHOT_MISMATCH"):
                _fixed_verify_receipt(config | {"maxLabelAgeSeconds": None}, path)
            with self.assertRaisesRegex(RuntimeError, "BENCHMARK_SNAPSHOT_MISMATCH"):
                _fixed_verify_receipt(config | {"warmupSeconds": 60}, path)

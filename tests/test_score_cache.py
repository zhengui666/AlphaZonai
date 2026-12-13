from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Barrier
import unittest
from unittest.mock import patch

import numpy as np
import pandas as pd
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import bridge
import preflight
from benchmark import common_scores, compare_snapshot


class SnapshotReuse(unittest.TestCase):
    def test_concurrent_retry_publishes_one_result_and_preserves_its_failure_status(self):
        failed = {"failure": "EVALUATOR_TIMEOUT"}
        insufficient = {"failure": "INSUFFICIENT_TIME_SERIES"}
        output = pd.DataFrame({"factor": [1., 1.]})
        with TemporaryDirectory() as tmp, patch("bridge._score_frame", side_effect=[(failed, None), (insufficient, output)]) as calculate:
            arguments = (Path(tmp), "def factor(df): return df.price", .3, "time_series")
            self.assertEqual(bridge.score(*arguments), failed)
            start = Barrier(2)

            def retry():
                start.wait(timeout=5)
                return bridge.score(*arguments)

            with ThreadPoolExecutor(max_workers=2) as pool:
                retries = [pool.submit(retry) for _ in range(2)]
                self.assertEqual([call.result() for call in retries], [insufficient, insufficient])
            self.assertEqual(calculate.call_count, 2)

    def test_preflight_mask_changes_with_the_declaration_and_decision_mapping(self):
        second = 1_000_000_000
        native = pd.DataFrame({"ts": np.repeat(np.arange(12) * second, 6), "instrument": list("ABCDEF") * 12,
                               "price": np.arange(72, dtype=float)})
        native["ts_event"] = native.ts
        native.loc[6, "ts_event"] -= second
        native.loc[0, "price"] = np.nan
        panel = native[["ts", "instrument"]].assign(source_row=np.arange(len(native)))
        with TemporaryDirectory() as tmp, patch("preflight.input_eligibility", wraps=preflight.input_eligibility) as calculate:
            data = Path(tmp)
            native.to_parquet(data / "features.parquet", index=False)
            panel.to_parquet(data / "decisions.parquet", index=False)
            native[["ts", "instrument"]].assign(target=np.arange(len(native))).to_parquet(data / "decision_labels.parquet", index=False)
            mode = "cross_sectional"
            fields = {"fields": ["price"]}
            self.assertIn("plan", preflight.preflight(data, "def factor(df): return df.price", .3, mode, fields))

            def mask(inputs):
                labels, _, failure = preflight.scoring_inputs(data, .3, mode, inputs)
                self.assertIsNone(failure)
                return labels.inputEligible

            self.assertEqual((mask(fields).sum(), calculate.call_count), (71, 1))
            self.assertEqual((mask({"fields": ["ts_event"]}).sum(), calculate.call_count), (72, 2))
            self.assertEqual((mask({**fields, "minHistory": 2}).sum(), calculate.call_count), (65, 3))
            self.assertFalse(mask({**fields, "maxAgeSeconds": .5}).iat[6])
            panel.loc[6, "source_row"] = 0
            panel.to_parquet(data / "decisions.parquet", index=False)
            self.assertFalse(mask(fields).iat[6])
            self.assertEqual(calculate.call_count, 5)

    def test_time_series_preflight_uses_complete_instruments_and_keeps_physical_mask(self):
        from score import evaluate

        # Two streams per instrument, interleaved keys and same-receipt ties.
        second = 1_000_000_000
        n = 96
        rows = np.arange(n)
        native = pd.DataFrame({"ts": (rows // 8) * second,
                               "instrument": [*"ABABABAB"] * (n // 8),
                               "bar_type": [*"xxxyyyxy"] * (n // 8),
                               "ts_event": (rows // 8) * second - (rows % 6 == 1) * 2 * second,
                               "price": np.where(rows % 9 == 0, np.nan, rows.astype(float)),
                               "side": np.where(rows % 7 == 0, None, "buy")})
        native.loc[24, "instrument"] = None
        native.loc[12, "bar_type"] = None
        labels = native[["ts", "instrument", "bar_type"]].assign(target=np.where(rows % 5 == 0, np.nan, rows % 11))
        source = "def factor(df): return df.price"
        mixed = {"fields": ["price", "side"], "minHistory": 3, "windowSeconds": 4, "maxAgeSeconds": 1}
        with TemporaryDirectory() as tmp:
            data = Path(tmp)
            pq.write_table(pa.Table.from_pandas(native, preserve_index=False), data / "features.parquet", row_group_size=7)
            pq.write_table(pa.Table.from_pandas(labels, preserve_index=False), data / "labels.parquet", row_group_size=13)
            for inputs in (mixed, {**mixed, "minHistory": 100}, {"fields": ["absent"]}, None):
                with self.subTest(inputs=inputs):
                    expected = labels.copy()
                    if inputs:
                        expected["inputEligible"] = preflight.input_eligibility(data / "features.parquet", inputs, expected, None)
                    result = evaluate(expected, evaluation_mode="time_series", inputs=inputs)
                    failure = result if "failure" in result else None
                    with patch("snapshot_blocks.BATCH_ROWS", 5), patch("pandas.read_parquet", side_effect=AssertionError("Preflight loaded a full frame")):
                        self.assertEqual(preflight.scoring_inputs(data, .3, "time_series", inputs, with_labels=False), (None, {}, failure))
                        if inputs:
                            result = preflight.preflight(data, source, .3, "time_series", inputs)
                            if failure:
                                self.assertEqual(result, failure)
                            else:
                                self.assertIn("plan", result)
                    cached, coverage, warm_failure = preflight.scoring_inputs(data, .3, "time_series", inputs)
                    self.assertEqual((coverage, warm_failure), ({}, failure))
                    pd.testing.assert_frame_equal(cached, expected)
            self.assertEqual(list((data / "score-cache").glob("preflight-*")), [])

    def test_common_denominators_use_eligibility_abstention_and_output_in_order(self):
        n = 120
        labels = pd.DataFrame({"ts": np.repeat(np.arange(n // 2), 2), "instrument": "A", "target": np.arange(n)})
        signal = np.arange(n, dtype=float)
        signal[1:4] = np.nan
        requirements = {"a": np.arange(n) < 100, "b": np.arange(n) % 2 == 1}
        abstention = {"a": np.arange(n) % 4 == 1, "b": np.arange(n) > 95}
        covered, scores, _, failure = common_scores(labels, {"a": signal, "b": -labels.target.to_numpy()},
            "time_series", n, abstention, requirements)
        self.assertIsNone(failure)
        self.assertEqual({k: covered[k] for k in ("eligibleRows", "inputUnavailable", "abstained", "expectedRows", "outputMissing", "scoredRows")},
                         {"eligibleRows": 50, "inputUnavailable": 70, "abstained": 26, "expectedRows": 24, "outputMissing": 1, "scoredRows": 23})
        self.assertAlmostEqual(scores["b"]["rank_ic"], -1)

    @unittest.skipUnless(bridge.sandbox_available(), "the local Bubblewrap factor worker is unavailable")
    def test_two_generations_reuse_candidate_parent_controls_and_eligibility(self):
        minute = 60_000_000_000
        rng = np.random.default_rng(41)
        n = 120
        feature = pd.DataFrame({"ts": np.repeat(np.arange(n // 2) * minute, 2), "instrument": "A",
                                "close": 100 + rng.normal(size=n), "x": rng.normal(size=n), "y": rng.normal(size=n)})
        inputs = {"fields": ["x"], "minHistory": 2}
        candidate = {"id": "c1", "kind": "candidate", "code": "def factor(df): return -df.x", "inputs": inputs, "parentId": "p"}
        parent = {"id": "p", "kind": "baseline", "code": "def factor(df): return df.y", "inputs": {"fields": ["y"]}}
        unused = {"id": "unrelated", "kind": "baseline", "code": "def factor(df): return df.x + df.y"}
        config = {"evaluationMode": "time_series", "nanLimit": .3, "targetField": "close", "horizon": 1}
        with TemporaryDirectory() as tmp, patch("bridge._run_factor", wraps=bridge._run_factor) as run, \
             patch("preflight.block_eligibility", wraps=preflight.block_eligibility) as calculate:
            data = Path(tmp)
            feature.to_parquet(data / "features.parquet", index=False)
            labels = feature[["ts", "instrument"]].assign(target=feature.x + .1 * rng.normal(size=n))
            labels.to_parquet(data / "labels.parquet", index=False)
            arguments = (data, candidate["code"], .3, "time_series", inputs)
            preflight.preflight(*arguments)
            cold, cold_rows = bridge.score_frame(*arguments, horizon=1)
            warm, warm_rows = bridge.score_frame(*arguments, horizon=1)
            pd.testing.assert_frame_equal(cold_rows, warm_rows)
            self.assertEqual(cold, warm)
            self.assertEqual((run.call_count, calculate.call_count), (1, 1))
            for generation in ["c1", "c2"]:
                factors = [parent, unused, {**candidate, "id": generation}]
                result = compare_snapshot(data, {**config, "factors": factors}, bridge.score_frame)
                rows = {row["id"]: row for row in result["standalone"]}
                self.assertNotIn("unrelated", rows)
                self.assertEqual(rows[generation]["rawScores"], cold["scores"])
                self.assertEqual(rows[generation]["direction"], -1)
                self.assertEqual(len(result["comparisons"]), 3)
                self.assertEqual((run.call_count, calculate.call_count), (4, 3))
            extra = compare_snapshot(data, {**config, "factors": factors, "benchmarkComparisons": "all"}, bridge.score_frame)
            self.assertEqual(len(extra["comparisons"]), 4)
            self.assertEqual(run.call_count, 5)
            bridge.score(data, candidate["code"], .3, "time_series", {**inputs, "minHistory": 3}, horizon=1)
            self.assertEqual((run.call_count, calculate.call_count), (6, 4))
            # Same row count and duplicate receipt keys, independently replaced labels.
            labels.assign(target=-labels.target).to_parquet(data / "labels.parquet", index=False)
            directions = {row["id"]: row["direction"] for row in result["standalone"]}
            held = compare_snapshot(data, {**config, "factors": factors, "benchmarkPhase": "confirmation", "directions": directions}, bridge.score_frame)
            held_candidate = next(row for row in held["standalone"] if row["id"] == "c2")
            self.assertEqual(held_candidate["direction"], -1)
            self.assertLess(held_candidate["scores"]["rank_ic"], 0)
            self.assertEqual(run.call_count, 10)
            self.assertTrue(all(pair["status"] != "better" for pair in held["comparisons"]))


if __name__ == "__main__":
    unittest.main()

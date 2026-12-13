from pathlib import Path
import json
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from benchmark import common_scores, compare_snapshot
from bridge import prepare, sandbox_available, score_frame
from score import evaluate


class CommonSupport(unittest.TestCase):
    def test_reserved_and_duplicate_factor_ids_cannot_shadow_builtin_controls(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            pd.DataFrame(columns=["ts", "instrument", "target"]).to_parquet(
                path / "decision_labels.parquet", index=False)
            for ids in (["control:trailing-return:3"], ["child", "child"]):
                config = {"evaluationMode": "cross_sectional", "nanLimit": 0.3,
                          "fixedReturnControlLag": 3, "factors": [
                              {"id": i, "kind": "candidate"} for i in ids]}
                with self.assertRaisesRegex(ValueError, "Duplicate or reserved"):
                    compare_snapshot(path, config, score_frame)

    def test_partition_uses_independent_snapshots_and_horizon_labels(self):
        from nautilus_trader.persistence.catalog import ParquetDataCatalog
        from test_research_catalog import bar, LAST, MINUTE, START

        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            uri = (root / "catalog").as_uri()
            catalog = ParquetDataCatalog.from_uri(uri)
            catalog.write_data([bar(LAST, i, 100 + i) for i in range(6)])
            snapshots = []
            for a, b in [(0, 3), (3, 6)]:
                window = {"startNs": str(START.value + a * MINUTE), "endExclusiveNs": str(START.value + b * MINUTE)}
                out = root / str(a)
                scope = prepare(uri, START.isoformat(), (START + pd.Timedelta(minutes=6)).isoformat(), 1, {}, out,
                                evaluation_mode="time_series", benchmark_window=window)
                self.assertEqual(scope["queryWindow"], window)
                self.assertEqual(scope["rows"], 3)
                labels = pd.read_parquet(out / "labels.parquet")
                self.assertTrue(np.isnan(labels.target.iloc[-1]))
                self.assertEqual(labels.target.count(), 2)
                snapshots.append(scope["snapshotId"])
            self.assertNotEqual(*snapshots)

    def test_duplicate_native_keys_and_constant_series_share_one_effective_sample(self):
        rows = [(i // 2, asset, "bar", float(i)) for i in range(30) for asset in ["A", "B"]]
        labels = pd.DataFrame(rows, columns=["ts", "instrument", "bar_type", "target"])
        # A is negatively predicted by both signals. Only the candidate has a
        # variable output on B. Its standalone score would include that series.
        parent = np.where(labels.instrument == "A", -labels.target, 1.0)
        candidate = np.where(labels.instrument == "A", 2 * parent + 10, labels.target)
        coverage, scores, copied, failure = common_scores(
            labels, {"derivative": candidate, "parent": parent}, "time_series", len(rows))
        self.assertIsNone(failure)
        self.assertEqual((coverage["pairedRows"], coverage["scoredRows"], coverage["instruments"]), (60, 30, 1))
        self.assertTrue(copied["parent"])
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], -1)
        self.assertEqual(coverage["similarity"]["parent"]["overlap"], .5)
        self.assertFalse(coverage["similarity"]["parent"]["highSimilarity"])
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], scores["parent"]["rank_ic"])

    def test_matched_cross_sections_exclude_constant_decisions_and_detect_sign_recycling(self):
        labels = pd.DataFrame([(t, i, float(i)) for t in range(6) for i in range(8)],
                              columns=["ts", "instrument", "target"])
        parent = labels.target.to_numpy()
        candidate = np.where(labels.ts == 5, 1.0, 10 - parent ** 3)
        coverage, scores, copied, failure = common_scores(
            labels, {"derivative": candidate, "parent": parent}, "cross_sectional", len(labels))
        self.assertIsNone(failure)
        self.assertEqual(coverage["periods"], 5)
        self.assertEqual(coverage["scoredRows"], 40)
        self.assertTrue(copied["parent"])
        self.assertAlmostEqual(coverage["similarity"]["parent"]["rankCorrelation"], -1)
        self.assertAlmostEqual(coverage["similarity"]["parent"]["overlap"], 5 / 6)
        self.assertTrue(coverage["similarity"]["parent"]["highSimilarity"])
        self.assertAlmostEqual(scores["parent"]["rank_ic"], 1)
        self.assertAlmostEqual(scores["derivative"]["rank_ic"], -1)

    def test_ir_uses_the_same_chronological_blocks_and_instruments(self):
        rng = np.random.default_rng(12)
        labels = pd.DataFrame({"ts": np.tile(np.arange(50), 2), "instrument": np.repeat(["A", "B"], 50),
                               "target": rng.normal(size=100)})
        parent = rng.normal(size=100)
        candidate = rng.normal(size=100)
        candidate[:10] = 1.0
        coverage, scores, _, failure = common_scores(labels, {"c": candidate, "p": parent}, "time_series", 100)
        self.assertIsNone(failure)
        self.assertEqual(coverage["irWindows"], 9)
        # The first series loses one block for both sides. The whole series
        # still contributes to IC and Rank IC; the other instrument is intact.
        parent_ir = []
        for block in range(1, 10):
            a = block * 10
            parent_ir.append(float(labels.target.iloc[a:a + 10].corr(pd.Series(parent[a:a + 10], index=range(a, a+10)))))
        expected = np.mean([np.mean(chunk) / np.std(chunk, ddof=1) for chunk in (parent_ir[:4], parent_ir[4:])])
        self.assertAlmostEqual(scores["p"]["icir"], expected)
        self.assertAlmostEqual(scores["p"]["rank_ic"], evaluate(
            labels.assign(factor=parent), evaluation_mode="time_series")["scores"]["rank_ic"])

    def test_empty_decision_panel_returns_a_coverage_failure(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            pd.DataFrame(columns=["ts", "instrument", "target"]).to_parquet(path / "decision_labels.parquet", index=False)
            result = compare_snapshot(path, {"evaluationMode": "cross_sectional", "nanLimit": 0.3,
                                            "factors": [{"kind": "candidate", "id": "c", "code": "def factor(df): pass"}]},
                                      score_frame)
        self.assertEqual(result["scope"]["scoringRows"], 0)
        self.assertEqual({row["failure"] for row in result["standalone"]}, {"INSUFFICIENT_CROSS_SECTIONS"})
        self.assertEqual({p["status"] for p in result["comparisons"]}, {"unavailable"})

    @unittest.skipUnless(sandbox_available(), "the local Bubblewrap factor worker is unavailable")
    def test_real_worker_separates_standalone_from_incremental_scores_and_skips_bad_references(self):
        rng = np.random.default_rng(17)
        n = 100
        raw = rng.normal(size=n)
        target = raw.copy()
        target[:15] *= -1
        minute = 60_000_000_000
        feature = pd.DataFrame({"ts": np.arange(n) * minute, "instrument": "A", "close": 100 + rng.normal(size=n),
                                "raw": raw, "edge": target + 0.05 * rng.normal(size=n),
                                "quiet": np.arange(n) < 15})
        definitions = [
            {"id": "parent", "kind": "baseline", "code": "def factor(df): return df.raw", "inputs": {"fields": ["raw"]}},
            {"id": "missing", "kind": "baseline", "code": "def factor(df): return df.absent", "inputs": {"fields": ["absent"]}},
            {"id": "malformed", "kind": "baseline", "code": None},
            {"id": "partial", "kind": "baseline", "code": f"def factor(df): return df.raw.mask(df.index.get_level_values('ts') < {20 * minute})"},
            {"id": "copy", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return (2 * df.raw).mask(df.quiet)"},
            {"id": "reverse", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return -df.raw"},
            {"id": "derived", "kind": "candidate", "parentId": "parent", "code": "def factor(df): return df.edge"},
            {"id": "narrow", "kind": "candidate", "parentId": "partial",
             "code": f"def factor(df): return df.edge.mask(df.index.get_level_values('ts') >= {80 * minute})"},
            {"id": "unreviewed", "kind": "candidate", "parentId": "parent",
             "unavailable": "Failed independent review.", "failure": "REVIEW_REJECTED", "coverage": {"scoredRows": 0}},
        ]
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            feature.to_parquet(path / "features.parquet", index=False)
            feature[["ts", "instrument"]].assign(target=target).to_parquet(path / "labels.parquet", index=False)
            result = compare_snapshot(path, {"factors": definitions, "benchmarkComparisons": "all", "evaluationMode": "time_series", "horizon": 1,
                                              "targetField": "close", "nanLimit": 0.3}, score_frame)
            directions = {"control:price-level": 1, "control:one-step-return": -1, "control:trailing-return:7": -1}
            again = compare_snapshot(path, {"factors": [{"id": "c", "kind": "candidate", "direction": 1,
                                      "code": "def factor(df): return df.edge"}], "evaluationMode": "time_series",
                                      "horizon": 1, "targetField": "close", "nanLimit": .3, "benchmarkPhase": "evaluation",
                                      "directions": directions}, score_frame)
            self.assertEqual({r["referenceId"]: r["reference"]["direction"] for r in again["comparisons"]}, directions)
            self.assertTrue(all("delta" in r for r in again["comparisons"]))
        json.dumps(result, allow_nan=False)
        rows = {row["id"]: row for row in result["standalone"]}
        self.assertEqual(rows["parent"]["coverage"]["scoredRows"], 100)
        self.assertEqual(rows["copy"]["coverage"]["scoredRows"], 85)
        self.assertGreater(rows["copy"]["scores"]["rank_ic"], rows["parent"]["scores"]["rank_ic"])
        self.assertEqual(rows["missing"]["failure"], "INSUFFICIENT_INPUT_COVERAGE")
        self.assertEqual(rows["malformed"]["failure"], "FACTOR_INPUT")
        self.assertEqual(rows["unreviewed"]["failure"], "REVIEW_REJECTED")
        self.assertEqual(rows["unreviewed"]["coverage"]["scoredRows"], 0)
        self.assertEqual(result["scope"]["instrumentIds"], ["A"])
        pairs = {(p["candidateId"], p["referenceId"]): p for p in result["comparisons"]}
        copy = pairs["copy", "parent"]
        self.assertEqual(copy["status"], "recycled")
        self.assertEqual(copy["delta"]["rank_ic"], 0)
        self.assertEqual(copy["coverage"]["scoredRows"], 85)
        self.assertEqual(pairs["reverse", "parent"]["status"], "recycled")
        self.assertEqual(pairs["derived", "missing"]["status"], "unavailable")
        self.assertEqual(pairs["unreviewed", "parent"]["status"], "unavailable")
        self.assertEqual(pairs["narrow", "partial"]["coverage"]["scoredRows"], 60)
        self.assertEqual(pairs["narrow", "partial"]["status"], "unavailable")
        family = ["parent", "control:price-level", "control:one-step-return"]
        for reference in family:
            pair = pairs["derived", reference]
            self.assertEqual(pair["coverage"]["factorIds"], ["derived", *family])
            self.assertEqual(pair["coverage"]["scoredRows"], 99)
            self.assertEqual(pair["coverage"], pairs["derived", "parent"]["coverage"])
            self.assertEqual(pair["status"], "better", pair)


if __name__ == "__main__":
    unittest.main()

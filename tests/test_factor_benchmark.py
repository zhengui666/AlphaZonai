from pathlib import Path
import json
import sys
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from benchmark import common_scores, compare_snapshot, shadow_actions
from bridge import prepare, sandbox_available, score_frame
from score import evaluate


class CommonSupport(unittest.TestCase):
    def test_shadow_shortlist_excludes_proposals_on_a_different_clock(self):
        policy = {"version": "oriented_quartiles_v1", "direction": 1, "lower": 1, "upper": 2,
                  "exit": {"kind": "horizon", "horizonSeconds": 60}}
        incumbent = {"id": "incumbent", "code": "incumbent", "evaluationMode": "time_series", "policy": policy}
        contender = {**incumbent, "id": "contender", "code": "contender", "evaluationMode": "cross_sectional"}
        scored = []

        def aligned_score(_data, code, *_args, **_kwargs):
            scored.append(code)
            return {"scores": {"rank_ic": 1.0}}, pd.DataFrame({"factor": [1.0]})

        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            labels = pd.DataFrame({"ts": [0], "instrument": ["A"], "target": [0.1]})
            for file in ("labels.parquet", "decision_labels.parquet"):
                labels.to_parquet(path / file, index=False)
            result = compare_snapshot(path, {"horizon": 1, "nanLimit": 0.3, "shadowShortlist": {
                "incumbent": incumbent, "proposals": [contender]}}, aligned_score)

        self.assertEqual(scored, ["incumbent"])
        self.assertEqual(result["status"], "no_challengers")
        self.assertEqual(result["challengers"], [])
        self.assertEqual(result["decisions"][0]["status"], "insufficient_support")
        self.assertIn("incomparable", result["decisions"][0]["reason"])

    def test_shadow_shortlist_matches_oriented_behavior_at_physical_rows(self):
        n = 100
        raw = np.arange(n, dtype=float)
        labels = pd.DataFrame({"ts": (np.arange(n) // 2) * 60_000_000_000, "instrument": "A", "target": raw})
        lower, upper = np.quantile(raw, [0.25, 0.75])
        baseline_policy = {"version": "oriented_quartiles_v1", "direction": 1, "lower": float(lower), "upper": float(upper),
                           "exit": {"kind": "horizon", "horizonSeconds": 60}}
        series = {
            "incumbent": pd.DataFrame({"factor": raw}),
            "renamed": pd.DataFrame({"factor": 2 * raw + 11}),
            "reversed": pd.DataFrame({"factor": -raw}),
            "narrow": pd.DataFrame({"factor": raw, "inputEligible": raw < 5}),
            "other-exit": pd.DataFrame({"factor": raw}),
            "abstention": pd.DataFrame({"factor": np.where(raw == 0, np.nan, raw), "abstain": raw == 0}),
            "missing": pd.DataFrame({"factor": np.where(raw == 0, np.nan, raw)}),
        }

        def definition(key, **extras):
            return {"id": key, "name": "Same name", "code": key, "evaluationMode": "time_series", "direction": 1, **extras}

        def aligned_score(_data, code, *_args, **_kwargs):
            return {"scores": {"rank_ic": 1.0}}, series[code]

        entries = [definition("renamed"), definition("reversed", direction=-1), definition("narrow"),
                   definition("other-exit", policy={**baseline_policy, "exit": {"kind": "horizon", "horizonSeconds": 120}}),
                   definition("abstention", policy=baseline_policy), definition("missing", policy=baseline_policy),
                   definition("beyond-limit")]
        with TemporaryDirectory() as tmp:
            path = Path(tmp)
            labels.to_parquet(path / "labels.parquet", index=False)
            result = compare_snapshot(path, {"horizon": 1, "nanLimit": 0.3, "shadowShortlist": {
                "incumbent": definition("incumbent", policy=baseline_policy), "proposals": entries}}, aligned_score)

        json.dumps(result, allow_nan=False)
        self.assertEqual(result["status"], "ready")
        self.assertEqual(result["incumbent"]["policy"], baseline_policy)
        self.assertEqual([row["id"] for row in result["challengers"]], ["other-exit", "abstention", "missing"])
        pairs = {(p["candidateId"], p["referenceId"]): p for p in result["decisions"]}
        for key in ("renamed", "reversed"):
            pair = pairs[key, "incumbent"]
            self.assertTrue(pair["rankEquivalent"])
            self.assertEqual(pair["status"], "equivalent")
            self.assertEqual(pair["coverage"]["behaviorRows"], n)
        self.assertEqual(pairs["narrow", "incumbent"]["status"], "insufficient_support")
        self.assertEqual(pairs["narrow", "incumbent"]["coverage"]["pairedRows"], 5)
        self.assertEqual(pairs["other-exit", "incumbent"]["coverage"]["exitDifferences"], 50)
        self.assertEqual(pairs["missing", "abstention"]["coverage"]["actionDifferences"], 1)
        self.assertEqual(shadow_actions([0, 25, 100, np.nan, np.nan], baseline_policy,
                                        [False, False, False, True, False]).tolist(),
                         ["short", "flat", "long", "abstained", "missing"])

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
            shadow = compare_snapshot(path, {"horizon": 1, "nanLimit": 0.3, "shadowShortlist": {
                "incumbent": {**definitions[0], "evaluationMode": "time_series"},
                "proposals": [{**entry, "evaluationMode": "time_series", "direction": direction}
                              for entry, direction in [(definitions[5], -1), (definitions[6], 1)]]}}, score_frame)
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
        self.assertEqual([row["id"] for row in shadow["challengers"]], ["derived"])
        self.assertEqual([p["status"] for p in shadow["decisions"]], ["equivalent", "distinct"])


if __name__ == "__main__":
    unittest.main()

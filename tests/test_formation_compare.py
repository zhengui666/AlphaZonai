from copy import deepcopy
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from subprocess import CompletedProcess, TimeoutExpired
from unittest import TestCase, skipUnless
from unittest.mock import patch

import numpy as np
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
import formation_compare as f

T = int(datetime(2024, 1, 4, 17, tzinfo=timezone.utc).timestamp()) * f.S


def arm(body):
    src = f"def factor(df):\n    return {body}\n"
    return {"source": src, "sourceSha256": sha256(src.encode()).hexdigest(), "direction": 1}


def row(t, key, bid=10):
    return {"decisionNs": str(t), "instrument": key, "tsEventNs": str(t-2),
            "availableNs": str(t-1), "bid_price": bid, "ask_price": bid+1,
            "bid_size": 10, "ask_size": 10}


def manifest(cells):
    return {"version": 1, "startNs": str(T-10), "endExclusiveNs": str(T+10),
            "calendar": "test-v1", "coverageSha256": "1"*64, "maxAgeNs": "10",
            "cells": [{"decisionNs": str(t), "dateNY": "2024-01-04", "eligible": names,
                       "censusAsOfNs": None if names is None else str(t-1)} for t, names in cells],
            "quota": 1, "candidate": arm("df['bid_price']"), "baseline": arm("df['ask_price']")}


class FormationTest(TestCase):
    def test_exact_clocks_ordering_duplicate_and_forward(self):
        m = manifest([(T+1, ["Z"]), (T, ["Z"])])
        raw = [row(T+1, "Z"), row(T, "Z")]
        cells, keys, frame = f.prepare(m, raw)
        self.assertEqual(keys, [(T, "Z"), (T+1, "Z")])
        self.assertEqual(frame.ts.tolist(), [T, T+1])
        self.assertEqual(set(cells), {T, T+1})
        histories = [row(T-1, "Y"), *raw]
        self.assertEqual(f.prepare(m, histories)[1][0], (T-1, "Y"))
        with self.assertRaisesRegex(ValueError, "duplicate exact"):
            f.prepare(m, raw+[raw[0]])
        for change in [{"future_return": 0.2}, {"availableNs": str(T+1)}, {"tsEventNs": str(T+2)}]:
            with self.assertRaises(ValueError):
                f.prepare(m, [{**raw[0], **change}])
        wrong = deepcopy(m)
        wrong["cells"][0]["dateNY"] = "2024-01-05"
        with self.assertRaisesRegex(ValueError, "decision clock"):
            f.prepare(wrong, raw)

    def test_fixed_quote_precision_preserves_exact_ns(self):
        m = manifest([(T, ["A"]), (T+1, ["A"])])
        raw = [row(T, "A"), {**row(T+1, "A", 11.25), "bid_size": 10.5, "ask_size": 11.5}]
        _, _, frame = f.prepare(m, raw)
        for field, expected in zip(("ts", "ts_event", "ts_init"), ([T, T+1], [T-2, T-1], [T-1, T])):
            self.assertEqual(frame[field].dtype, np.dtype("int64"))
            self.assertEqual(frame[field].tolist(), expected)
        for field in f.PRICE:
            self.assertEqual(frame[field].dtype, np.dtype("float64"))
        for field, value in (("bid_price", True), ("ask_price", float("inf")), ("bid_size", 2**53+1),
                             ("ask_size", 10**400)):
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "numeric|float64"):
                f.prepare(m, [{**raw[0], field: value}])
        _, _, exact = f.prepare(m, [{**raw[0], "bid_size": 2**54}])
        self.assertEqual(int(exact.bid_size.iloc[0]), 2**54)

    def test_canonical_tie_equal_quota_and_empty_unknown(self):
        cells = {T: ("today", ["A", "Z"]), T+1: ("today", []), T+2: ("today", None),
                 T+3: ("today", ["A", "Z"]), T+4: ("today", ["A", "Z"])}
        keys = [(T, "Z"), (T, "A"), (T+3, "Z"), (T+3, "A"), (T+4, "Z")]
        candidate = {key: ("finite", 1.) for key in keys}
        baseline = dict(candidate)
        baseline[T+3, "A"] = ("abstained", np.nan)
        baseline[T+3, "Z"] = ("abstained", np.nan)
        result = f.summary(cells, keys, [candidate, baseline], 1)
        self.assertEqual([r["status"] for r in result],
                         ["quota_ready", "verified_empty", "unknown", "below_quota", "unknown"])
        self.assertEqual(result[0]["candidateDigest"], f.digest(["A"]))
        self.assertEqual(result[0]["baselineDigest"], f.digest(["A"]))
        self.assertEqual(result, f.summary(cells, keys[::-1], [candidate, baseline], 1))
        self.assertEqual(result[-1]["common"], 1)
        baseline[T, "A"] = ("missing", np.nan)
        self.assertEqual(f.summary(cells, keys, [candidate, baseline], 1)[0]["status"], "unknown")

    @staticmethod
    def run_files(base, m, rows):
        data = json.dumps(rows).encode()
        m["inputSha256"] = sha256(data).hexdigest()
        plan = json.dumps(m).encode()
        (base/"quotes.json").write_bytes(data)
        (base/"manifest.json").write_bytes(plan)
        return f.compare(base/"manifest.json", sha256(plan).hexdigest(), base/"quotes.json")

    def test_unavailable_arms_keep_distinct_reasons(self):
        m = manifest([(T, ["Z"])])
        failed = CompletedProcess([], 1, stderr=b"CROSS_SECTION_ONLY")
        with TemporaryDirectory() as tmp, patch.object(f, "_run_factor", side_effect=[failed, TimeoutExpired("worker", 30)]):
            cell = self.run_files(Path(tmp), m, [row(T, "Z")])["cells"][0]
        self.assertEqual(cell["status"], "unknown")
        self.assertEqual(cell["candidate"], {"reason": "unsupported_formula"})
        self.assertEqual(cell["baseline"], {"reason": "timeout"})
        with TemporaryDirectory() as tmp, patch.object(f, "_run_factor") as runner:
            cell = self.run_files(Path(tmp), m, [])["cells"][0]
            runner.assert_not_called()
        self.assertEqual(cell["candidate"], {"reason": "no_input"})
        self.assertEqual(cell["baseline"], {"reason": "no_input"})

    def test_only_private_quote_fields_reach_the_worker(self):
        m = manifest([(T, ["Z", "A"])])
        def kernel(script, features, timeout):
            self.assertEqual(features.name, "quotes.parquet")
            self.assertFalse((features.parent/"labels.parquet").exists())
            self.assertEqual(set(pq.read_schema(features).names),
                             {"instrument", "ts", "ts_event", "ts_init", "quote_mid", *f.PRICE})
            np.save(script.parent/"values.npy", np.ones(2), allow_pickle=False)
            return type("Worker", (), {"returncode": 0})
        with TemporaryDirectory() as tmp, patch.object(f, "_run_factor", side_effect=kernel):
            report = self.run_files(Path(tmp), m, [row(T, "Z"), row(T, "A")])
        self.assertEqual(report["cells"][0]["candidateDigest"], f.digest(["A"]))
        self.assertEqual(report["cells"][0]["overlap"], 1)

    @skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1",
                                                         "native sandbox CI runner required")
    def test_native_prefix_invariance_and_future_operator_rejection(self):
        m = manifest([(T, ["A", "Z"])])
        m["candidate"] = arm("lag(df['bid_price'], 1)")
        earlier = [row(T-1, "A", 10), row(T-1, "Z", 11), row(T, "A", 12), row(T, "Z", 12)]
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            result = self.run_files(base, m, earlier)
            # Prior rows are available to the factor but not eligible output clocks.
            self.assertEqual(result["cells"][0]["candidateDigest"], f.digest(["Z"]))
            self.assertEqual(result["cells"][0]["baselineDigest"], f.digest(["A"]))
            future = [row(T+1, "Z", 999), row(T+1, "A", 1000)]
            self.assertEqual(result["cells"], self.run_files(base, m, future+earlier[::-1])["cells"])
            m["candidate"] = arm("lag(df['bid_price'], -1)")
            self.assertEqual(self.run_files(base, m, earlier)["cells"][0]["status"], "unknown")


    @skipUnless(os.environ.get("ALPHA_TEST_SSH") == "1", "native sandbox CI runner required")
    def test_native_integer_arithmetic_never_changes_when_later_row_is_fractional(self):
        m = manifest([(T, ["A", "Z"])])
        m["candidate"] = arm("df['bid_size'] * df['bid_size']")
        first = [{**row(T, "A"), "bid_size": 4_000_000_000},
                 {**row(T, "Z"), "bid_size": 3_000_000_000}]
        fraction = [{**row(T+1, "A", 99.5), "bid_size": 10.5, "ask_size": 20.5}]
        with TemporaryDirectory() as tmp:
            base = Path(tmp)
            before = self.run_files(base, m, first)
            after = self.run_files(base, m, fraction+first[::-1])
        self.assertEqual(before["cells"][0]["status"], "quota_ready")
        self.assertEqual(before["cells"][0]["candidateDigest"], f.digest(["A"]))
        self.assertEqual(before["cells"], after["cells"])

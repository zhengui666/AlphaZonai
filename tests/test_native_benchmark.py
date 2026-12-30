import sys
import unittest
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory

from nautilus_trader.model.data import Bar, BarType
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.benchmark import benchmark_regimes


def bar(release, opening, closing, symbol="ABC", volume=5, offset=0):
    kind = BarType.from_str(f"{symbol}.SIP-1-DAY-LAST-EXTERNAL")
    stamp = int(datetime.fromisoformat(release).timestamp()) * 10**9
    a, b = Price(opening, 8), Price(closing, 8)
    return Bar(kind, a, max(a, b), min(a, b), b, Quantity.from_int(volume), stamp + offset, stamp)


class NativeBenchmarkTest(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.catalog = ParquetDataCatalog(root.name)

    def test_matching_session_across_dst_excludes_overnight_changes_and_other_symbols(self):
        self.catalog.write_data([
            bar("2026-03-07T05:00:00Z", 100, 102),
            bar("2026-03-10T04:00:00Z", 200, 198),
            bar("2026-03-11T04:00:00Z", 10, 10.05),
            bar("2026-03-12T04:00:00Z", 10, 9.95),
        ])
        self.catalog.write_data([bar("2026-03-07T05:00:00Z", 100, 80, symbol="XYZ")])
        days = ["2026-03-06", "2026-03-09", "2026-03-10", "2026-03-11"]
        self.assertEqual(benchmark_regimes(self.catalog, "ABC.SIP", days, 0.005), {
            days[0]: dict(regime="rising", benchmarkReturn=0.02),
            days[1]: dict(regime="falling", benchmarkReturn=-0.01),
            days[2]: dict(regime="sideways", benchmarkReturn=0.005),
            days[3]: dict(regime="sideways", benchmarkReturn=-0.005),
        })

    def test_final_session_reads_the_release_after_month_end(self):
        self.catalog.write_data([bar("2026-12-01T05:00:00Z", 30, 30)])
        self.assertEqual(benchmark_regimes(self.catalog, "ABC.SIP", ["2026-11-30"], 0),
                         {"2026-11-30": dict(regime="sideways", benchmarkReturn=0)})

    def test_missing_duplicate_wrong_clock_and_invalid_bars_stay_unclassified(self):
        self.catalog.write_data([
            bar("2026-11-24T05:00:00Z", 10, 11),
            bar("2026-11-24T05:00:00Z", 10, 12),
            bar("2026-11-25T05:00:00Z", 10, 11, volume=0),
            bar("2026-11-26T05:00:00Z", 10, 11, offset=-1),
            bar("2026-11-28T04:00:00Z", 10, 11),
            bar("2026-12-01T05:00:00Z", 0, 11),
        ])
        days = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-27", "2026-11-30", "2026-12-01"]
        missing = {day: dict(regime="unclassified", benchmarkReturn=None) for day in days}
        self.assertEqual(benchmark_regimes(self.catalog, "ABC.SIP", days, 0), missing)
        self.assertEqual(benchmark_regimes(self.catalog, "XYZ.SIP", days, 0), missing)
        self.assertEqual(benchmark_regimes(self.catalog, "ABC.SIP", [], 0), {})
        for threshold in (-1, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                benchmark_regimes(self.catalog, "ABC.SIP", days, threshold)


class RelativePerformanceTest(unittest.TestCase):
    def test_compounded_reference_and_missing_close(self):
        from nautilus_ext.relative import performance_benchmark
        rule = dict(name="NASDAQCOM", kind="close")
        days = [{"date": "2026-03-09", "return": .02}, {"date": "2026-03-10", "return": 0}]
        sessions = dict(daily=days, totalReturn=.02)
        data = {"2026-03-06": 100, "2026-03-09": 110, "2026-03-10": 99}
        performance_benchmark(sessions, rule, data)
        self.assertAlmostEqual(sessions["performanceBenchmark"]["excessReturn"], .03)
        self.assertAlmostEqual(days[0]["excessReturn"], -.08)
        del data["2026-03-10"]
        performance_benchmark(sessions, rule, data)
        self.assertEqual(sessions["performanceBenchmark"]["matched"], 1)
        self.assertIsNone(sessions["performanceBenchmark"]["excessReturn"])

    def test_cash_reference_uses_prior_date_including_weekend(self):
        from nautilus_ext.relative import performance_benchmark
        rows = [dict(date="2026-03-07", **{"return": 0}), dict(date="2026-03-08", **{"return": 0})]
        sessions = dict(daily=rows, totalReturn=0)
        performance_benchmark(sessions, dict(name="DGS3MO", kind="annual_percent"),
                              {"2026-03-06": 3.65, "2026-03-09": 5})
        self.assertAlmostEqual(sessions["performanceBenchmark"]["totalReturn"], 1.0001**2 - 1)
        self.assertAlmostEqual(rows[1]["excessReturn"], -.0001)

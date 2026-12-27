import sys
import unittest
from fractions import Fraction
from pathlib import Path
from datetime import datetime, timezone
from tempfile import TemporaryDirectory
from unittest.mock import patch

import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.catalog_window import visible_catalog
from nautilus_ext.rank import _ratio_ranks, _double_ranks
from nautilus_ext.fees import affordable_contracts
from nautilus_ext.option_prints import OptionPrints, _daily


class PortfolioChecks(unittest.TestCase):
    def test_float_collisions_and_exact_ties(self):
        n = 2**70
        pairs = [(n-1, n), (n, n), (n+1, n), (1, 1), (-1, 3), (-2, 6)]
        self.assertEqual(_ratio_ranks(pairs), _double_ranks([Fraction(*p) for p in pairs]))

    def test_penny_boundaries(self):
        required = lambda q: 100*q + (q+2)//3
        for size in (1, 3, 10, 10000):
            for shift in (-1, 0, 1):
                budget = required(size)+shift
                self.assertEqual(affordable_contracts(10000, budget, required), size-int(shift < 0))

    def test_mixed_partition_stops_before_holdout(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'data').mkdir()
            path = root/'data'/'ticks.parquet'
            pq.write_table(pa.table(dict(ts_init=pa.array([1, 999999999, 1000000000], type=pa.uint64()))), path)
            view = visible_catalog(root, root/'view', datetime.fromtimestamp(1, timezone.utc))
            self.assertEqual(pq.read_table(view/'data'/'ticks.parquet').num_rows, 2)
            self.assertEqual(pq.read_table(path).num_rows, 3)

    def test_shared_tape_separate_clocks(self):
        _daily.cache_clear()
        self.addCleanup(_daily.cache_clear)
        table = pa.table(dict(timestamp=[3,2,1], symbol=['a']*3, price=[1.0]*3, size=[1]*3))
        with patch('nautilus_ext.option_prints.pq.read_table',return_value=table) as load:
            a,b = [OptionPrints(dict(date='2024-01-01', open_ns='1', close_ns='4')) for _ in range(2)]
            self.assertEqual(len(a.before(2)), 1)
            self.assertEqual(len(b.before(3)), 2)
            self.assertEqual(len(a.before(3)), 1)
            load.assert_called_once()

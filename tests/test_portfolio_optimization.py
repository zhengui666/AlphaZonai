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
            pq.write_table(pa.table(dict(ts_init=pa.array([1, 999999999, 1000000000], type=pa.uint64()))), path, row_group_size=2)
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


class OptionFeeChecks(unittest.TestCase):
    def test_option_day_increment_matches_component_ceilings_across_dst(self):
        from types import SimpleNamespace
        from zoneinfo import ZoneInfo
        from decimal import Decimal, ROUND_CEILING
        from nautilus_trader.model.enums import OrderSide
        from nautilus_trader.test_kit.providers import TestInstrumentProvider
        from nautilus_ext.fees import AlpacaRetailOptionsFeeConfig, AlpacaRetailOptionsFeeModel

        inst = TestInstrumentProvider.aapl_option()
        model = AlpacaRetailOptionsFeeModel(AlpacaRetailOptionsFeeConfig())
        zone = ZoneInfo('America/New_York')
        for day in ('2025-03-09', '2025-03-10', '2025-11-02', '2025-11-03'):
            totals = [Decimal(0)] * 4
            billed = 0
            for i, clock in enumerate(('00:00', '01:30', '03:30', '20:00', '23:59')):
                ts = int(datetime.fromisoformat(day+'T'+clock).replace(tzinfo=zone).timestamp())*10**9
                for n in (1, 2, 117):
                    sell = (n+i)%2
                    order = SimpleNamespace(ts_last=ts, side=OrderSide.SELL if sell else OrderSide.BUY)
                    qty, price = inst.make_qty(n), inst.make_price('1.37')
                    billed += model.get_commission(order, qty, price, inst).as_decimal()
                    totals[0] += sell*inst.notional_value(qty, price).as_decimal()*model.rule.sec
                    totals[1] += n*inst.multiplier.as_decimal()*model.rule.cat
                    totals[2] += n*model.rule.orf
                    totals[3] += n*model.rule.occ
                    self.assertEqual(billed, sum(x.quantize(Decimal('0.01'), ROUND_CEILING) for x in totals))

    def test_reservation_cache_keys_include_schedule_and_multiplier(self):
        from decimal import Decimal
        from nautilus_ext.fees import AlpacaRetailOptionsRule
        rule = AlpacaRetailOptionsRule()
        self.assertEqual(rule.charge(100, 0, 100), Decimal('4.03'))
        self.assertEqual(rule.charge(100, 0, 10), Decimal('4.01'))
        rule.cat = Decimal('0.001')
        self.assertEqual(rule.charge(100, 0, 100), Decimal('14.00'))


class WindowChecks(unittest.TestCase):
    def test_window_is_atomic_private_and_bound_to_data_and_cutoff(self):
        from concurrent.futures import ThreadPoolExecutor
        from nautilus_ext.catalog_window import replay_catalog
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'data').mkdir()
            pq.write_table(pa.table({'ts_init': [1, 10**9]}), root/'data'/'ticks.parquet')
            profile = dict(window_cache=str(root/'cache'), immutable_catalog_sha256='1'*64)

            def view(sec):
                return replay_catalog(root, None, datetime.fromtimestamp(sec, timezone.utc), profile)

            with ThreadPoolExecutor(2) as workers:
                a, b = workers.map(view, [1, 1])
            self.assertEqual(a, b)
            self.assertEqual(pq.read_table(a/'data'/'ticks.parquet').num_rows, 1)
            self.assertEqual(pq.read_table(view(2)/'data'/'ticks.parquet').num_rows, 2)
            with patch('nautilus_ext.catalog_window.visible_catalog', side_effect=AssertionError):
                self.assertEqual(view(1), a)
            profile['immutable_catalog_sha256'] = '2'*64
            self.assertNotEqual(view(1), a)
            (root/'cache').chmod(0o755)
            with self.assertRaises(ValueError):
                view(1)
            del profile['immutable_catalog_sha256']
            with self.assertRaises(ValueError):
                view(1)

    def test_stability_preserves_idle_days_and_exact_pennies(self):
        from decimal import Decimal
        from nautilus_ext.sessions import stability
        rows = [dict(date=str(i), balance=v, fills=int(i != 2)) for i, v in enumerate(
            ['100.01', '110.00', '110.00', '109.98', '109.99', '110.01', '110.02'])]
        self.assertIsNone(stability(rows[:2], Decimal('100')))
        report = stability(rows, Decimal('100'))
        self.assertEqual(report['worstBlockNet'], '-0.02')
        self.assertEqual(report['netExBestDay'], '0.03')
        self.assertTrue(report['positiveExBestDay'])
        rows[-1]['balance'] = '109.98'
        self.assertFalse(stability(rows, Decimal('100'))['positiveExBestDay'])
        self.assertEqual(report['positiveBlocks'], 2)
        self.assertEqual([b['activeDays'] for b in report['blocks']], [2, 1, 3])

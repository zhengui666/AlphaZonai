"""Optional historical cash slot settings are bounded and do not change defaults."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.execution import CashExecution


class CashSlotSettingsTest(unittest.TestCase):
    def test_rejects_overlapping_plans_and_insufficient_arrival_margin(self):
        options = dict(ticket_cap_usd="21.75", order_latency_ns=3)
        for windows in ([[18, 10], [11, 5]], [[8, 2]], [[9, 8], [7, 6], [5, 4]], []):
            with self.subTest(windows=windows), self.assertRaises(ValueError):
                CashExecution(close_slots_ns=windows, **options)
        with self.assertRaises(ValueError):
            CashExecution(order_latency_ns=3, close_slots_ns=[[12, 4]])

    def test_default_and_opt_in_config_separate(self):
        default = CashExecution()
        self.assertEqual(default._slots, ())
        self.assertIsNone(default._ticket_cap)
        policy = CashExecution(ticket_cap_usd="21.75", order_latency_ns=3, close_slots_ns=[[18, 10], [8, 4]])
        self.assertEqual(policy._slots, ((18, 10), (8, 4)))
        self.assertEqual(str(policy._ticket_cap), "21.75")

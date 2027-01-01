from datetime import datetime, timezone
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.model import Bar, BarType, Price, Quantity
from nautilus_trader.persistence import ParquetDataCatalog

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.capitalization import Capitalization
from sip_capitalization import classify

T = int(datetime(2019, 2, 1, 5, tzinfo=timezone.utc).timestamp()) * 10**9
DAY = 86_400_000_000_000
SESSIONS = [dict(source_date="2019-01-31", recorded_ts_init_ns=T),
            dict(source_date="2019-02-01", recorded_ts_init_ns=T + DAY)]
REQUEST = dict(instrument_id="ABC.SIP", prior_instrument_id="ABC.SIP", status="ready",
               prior_release_ns=T, prior_date="2019-01-31", available_ns=T - 1,
               as_of="2019-01-30", shares="100", formation_ns=T + 1)


class NativeCapitalizationTest(unittest.TestCase):
    def setUp(self):
        root = TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.catalog = Path(root.name)

    def test_release_is_causal_with_one_nanosecond_between_formations(self):
        events = []

        class Observer(Capitalization):
            def on_bar(self, bar):
                events.append(("bar", self.clock.timestamp_ns()))
                super().on_bar(bar)

            def _form(self, formation):
                events.append(("formation", self.clock.timestamp_ns()))
                super()._form(formation)

        kind = BarType.from_str("ABC.SIP-1-DAY-LAST-EXTERNAL")
        price = Price.from_str("1.50")
        ParquetDataCatalog(str(self.catalog)).write_bars([Bar(kind, price, price, price, price, Quantity.from_int(5), T-10, T)])
        with patch("nautilus_ext.capitalization.Capitalization", Observer):
            before, after = classify(self.catalog, SESSIONS, [REQUEST, dict(REQUEST, formation_ns=T)],
                                     100, 150, 1, 180)
        self.assertEqual(events, [("formation", T), ("bar", T), ("formation", T + 1)])
        self.assertEqual(before["eligibility"], "unavailable")
        self.assertNotIn("market_cap", before)
        self.assertEqual(after["market_cap"], 150)

    def test_duplicate_release_error_reaches_the_importer(self):
        kind = BarType.from_str("ABC.SIP-1-DAY-LAST-EXTERNAL")
        price = Price.from_str("1.50")
        bar = Bar(kind, price, price, price, price, Quantity.from_int(5), T-10, T)
        ParquetDataCatalog(str(self.catalog)).write_bars([bar, bar])
        with self.assertRaisesRegex(ValueError, "Duplicate daily Bar"):
            list(classify(self.catalog, SESSIONS, [REQUEST], 100, 150, 1, 180))

    def test_all_empty_sessions_preserve_requests_without_prices(self):
        missing, unresolved = classify(self.catalog, SESSIONS, [REQUEST, dict(REQUEST, status="unknown")],
                                       100, 150, 1, 180)
        self.assertEqual((missing["eligibility"], missing["observed_sessions"]), ("missing_close", 0))
        self.assertEqual(unresolved["eligibility"], "unresolved")
        self.assertNotIn("market_cap", missing)
        self.assertNotIn("market_cap", unresolved)
        self.assertEqual(list(classify(self.catalog, SESSIONS, [], 100, 150, 1, 180)), [])

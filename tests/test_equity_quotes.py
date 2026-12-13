from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from nautilus_trader.model.data import QuoteTick
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.test_kit.providers import TestInstrumentProvider

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from equity_quotes import import_equity_quotes


class EquityQuotesTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.source = Path(temp.name) / "source"
        self.output = Path(temp.name) / "output"
        self.catalog = ParquetDataCatalog(str(self.source))

    def write(self, ask_size):
        stock = TestInstrumentProvider.equity(symbol="TEST", venue="XSIM")
        quote = QuoteTick(stock.id, Price.from_str("3.09"), Price.from_str("3.10"),
                          Quantity.from_str("10000.00000000"), Quantity.from_str(ask_size), 100, 101)
        self.catalog.write_data([stock, quote])
        return quote

    def test_preserves_native_values_and_source(self):
        original = self.write("27.00000000")
        self.assertEqual(import_equity_quotes(self.source, self.output), {"instruments": 1, "quotes": 1})
        result = ParquetDataCatalog(str(self.output))
        [stock] = result.instruments()
        [quote] = result.quote_ticks()
        for field in ("bid_size", "ask_size", "bid_price", "ask_price"):
            self.assertEqual(getattr(quote, field).raw, getattr(original, field).raw)
        self.assertEqual((quote.ts_event, quote.ts_init), (100, 101))
        self.assertEqual((quote.bid_size.precision, quote.ask_size.precision), (0, 0))
        self.assertEqual(str(quote.instrument_id), str(stock.id))
        self.assertEqual(self.catalog.quote_ticks()[0].ask_size.precision, 8)

    def test_fractional_quantity_cannot_publish_a_partial_catalog(self):
        self.write("27.00000001")
        with self.assertRaisesRegex(ValueError, "Fractional ask_size"):
            import_equity_quotes(self.source, self.output)
        self.assertFalse(self.output.exists())

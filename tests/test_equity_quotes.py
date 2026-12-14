import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import pyarrow.parquet as pq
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

    def test_sip_snapshot_round_lots_require_explicit_depth_assumption(self):
        original = self.write("27.00000000")
        reports = self.source / "sip-quote-snapshots"
        reports.mkdir()
        report = reports / "1970-01.json"
        report.write_text('{"month":"1970-01","size_unit":"round_lots"}')
        with self.assertRaisesRegex(ValueError, "round lots"):
            import_equity_quotes(self.source, self.output)
        self.assertFalse(self.output.exists())
        result = import_equity_quotes(self.source, self.output, one_share_per_lot=True)
        sizes = json.loads((self.output / "sip-quote-units.json").read_text())
        self.assertEqual(sizes, result["sipQuoteUnits"])
        self.assertEqual(sizes["assumedSharesPerRoundLot"], 1)
        [path] = self.output.glob("data/quote_tick/*/*.parquet")
        self.assertEqual(pq.read_schema(path).metadata[b"sip_source_size_unit"], b"round_lots")
        [tick] = ParquetDataCatalog(str(self.output)).quote_ticks()
        self.assertEqual(tick.ask_size.raw, original.ask_size.raw)
        joined = self.output.parent / "joined"
        with self.assertRaisesRegex(ValueError, "round lots"):
            import_equity_quotes(self.source, joined, self.output)
        import_equity_quotes(self.source, joined, self.output, one_share_per_lot=True)
        self.assertEqual(json.loads((joined / "sip-quote-units.json").read_text()), sizes)
        self.assertEqual(ParquetDataCatalog(str(joined)).quote_ticks(), [tick])
        report.write_text('{"month":"1970-01","size_unit":"shares"}')
        shares = import_equity_quotes(self.source, self.output.parent / "shares")
        self.assertEqual(shares["sipQuoteUnits"], {"sourceUnits": ["shares"], "outputUnit": "shares"})
        self.assertEqual(import_equity_quotes(self.output.parent / "shares", self.output.parent / "copy"), shares)

    def test_quote_only_equity_is_explicit_and_uses_no_future_definition(self):
        original = self.write("27.00000000")
        folder = self.source.parent / "quotes"
        quotes = ParquetDataCatalog(str(folder))
        quotes.write_data([original])
        with self.assertRaisesRegex(ValueError, "No Equity"):
            import_equity_quotes(folder, self.output)
        with self.assertRaisesRegex(ValueError, "quote-only"):
            import_equity_quotes(self.source, self.output, assume_equities="USD")
        report = import_equity_quotes(folder, self.output, assume_equities="USD")
        self.assertEqual(report, {"instruments": 1, "quotes": 1, "assumedEquityCurrency": "USD"})
        catalog = ParquetDataCatalog(str(self.output))
        [equity] = catalog.instruments()
        [tick] = catalog.quote_ticks()
        self.assertEqual(equity.info, {"source": "assumed_from_quotes"})
        self.assertEqual((equity.id, equity.quote_currency.code), (original.instrument_id, "USD"))
        self.assertEqual((str(equity.price_increment), str(equity.lot_size)), ("0.01", "1"))
        self.assertEqual((tick.bid_size.precision, tick.ts_init, tick.ts_event), (0, 101, 100))
        self.assertEqual(quotes.quote_ticks()[0].ask_size.precision, 8)

    def test_quote_only_rejects_inconsistent_price_precision(self):
        first = self.write("27.00000000")
        folder = self.source.parent / "quotes"
        quotes = ParquetDataCatalog(str(folder))
        quotes.write_data([first])
        quotes.write_data([QuoteTick(first.instrument_id, Price.from_str("3.090"), Price.from_str("3.100"),
                                    first.bid_size, first.ask_size, 103, 104)])
        with self.assertRaisesRegex(ValueError, "Inconsistent price precision"):
            import_equity_quotes(folder, self.output, assume_equities="USD")
        self.assertFalse(self.output.exists())

    def test_partitioned_quotes_use_only_source_equities_and_preserve_times(self):
        original = self.write("27.00000000")
        root = self.source.parent / "partitions"
        def tick(t, instrument=original.instrument_id):
            return QuoteTick(instrument, original.bid_price, original.ask_price,
                             original.bid_size, original.ask_size, t, t+1)
        other = TestInstrumentProvider.equity(symbol="OTHER", venue="XSIM")
        ParquetDataCatalog(str(root / "a")).write_data([tick(300), tick(400, other.id)])
        ParquetDataCatalog(str(root / "b")).write_data([tick(150), tick(200)])
        self.assertEqual(import_equity_quotes(self.source, self.output, root), {"instruments": 1, "quotes": 3})
        ticks = ParquetDataCatalog(str(self.output)).quote_ticks()
        self.assertEqual([(q.ts_event, q.ts_init) for q in ticks], [(150, 151), (200, 201), (300, 301)])
        ParquetDataCatalog(str(root / "c")).write_data([tick(300)])
        with self.assertRaisesRegex(ValueError, "Duplicate quote filename"):
            import_equity_quotes(self.source, root.parent / "duplicate", root)
        ParquetDataCatalog(str(root / "d")).write_data([tick(180)])
        with self.assertRaisesRegex(ValueError, "Overlapping quote partitions"):
            import_equity_quotes(self.source, root.parent / "overlap", root)

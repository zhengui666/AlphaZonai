import csv
from datetime import datetime
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import pyarrow.parquet as pq
from nautilus_trader.model.data import Bar, BarType, QuoteTick
from nautilus_trader.model.objects import Price, Quantity
from nautilus_trader.persistence.catalog import ParquetDataCatalog
from nautilus_trader.persistence.catalog.parquet import _timestamps_to_filename
from nautilus_trader.test_kit.providers import TestInstrumentProvider

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from equity_quotes import import_equity_quotes
from sip_identity import split_catalog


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

    def test_dated_lots_select_utc_events_keep_receipts_and_convert_once(self):
        q = self.write("27.00000000")
        raw = self.source.parent / "raw"
        day = 86_400_000_000_000
        def tick(t):
            return QuoteTick(q.instrument_id, q.bid_price, q.ask_price, q.bid_size, q.ask_size, t, t + 2)
        source = ParquetDataCatalog(str(raw))
        source.write_data([tick(t) for t in (day - 1, day + 1, 2 * day, 2 * day + 10, 3 * day)])
        source.write_data([tick(35 * day)])  # Unrequested month has no unit receipt.
        reports = raw / "sip-quote-snapshots"
        reports.mkdir()
        (reports / "1970-01.json").write_text('{"month":"1970-01","size_unit":"round_lots"}')
        lots = self.source.parent / "lots.csv"
        lots.write_text("date,instrument_id,shares_per_lot\n1970-01-03,TEST.XSIM,40\n"
                        "1970-01-01,TEST.XSIM,100\n1970-01-05,TEST.XSIM,1\n1970-01-03,MISS.XSIM,10\n")
        result = import_equity_quotes(raw, self.output, assume_equities="USD", lot_sizes=lots)
        self.assertEqual((result["instruments"], result["quotes"]), (1, 3))
        self.assertEqual(result["sipQuoteUnits"], {"sourceUnits": ["round_lots"], "outputUnit": "shares",
                         "coverageFile": "sip-lot-coverage.csv", "requestedSymbolDays": 4, "convertedSymbolDays": 2})
        with (self.output / "sip-lot-coverage.csv").open() as stream:
            coverage = {(r["date"], r["instrument_id"]): int(r["quotes"]) for r in csv.DictReader(stream)}
        self.assertEqual(coverage, {("1970-01-03", "TEST.XSIM"): 2, ("1970-01-01", "TEST.XSIM"): 1,
                                    ("1970-01-05", "TEST.XSIM"): 0, ("1970-01-03", "MISS.XSIM"): 0})
        files = sorted(self.output.glob("data/quote_tick/*/*.parquet"))
        self.assertEqual([p.name for p in files], [_timestamps_to_filename(day + 1, day + 1),
                                                    _timestamps_to_filename(2 * day + 2, 2 * day + 12)])
        for path in files:
            info = pq.read_schema(path).metadata
            self.assertEqual(info[b"sip_source_size_unit"], b"round_lots")
            self.assertEqual(info[b"sip_output_size_unit"], b"shares")
            self.assertEqual(info[b"sip_lot_conversion"], b"dated")
            self.assertNotIn(b"assumed_shares_per_round_lot", info)
        catalog = ParquetDataCatalog(str(self.output))
        self.assertEqual([s.id for s in catalog.instruments()], [q.instrument_id])
        ticks = catalog.quote_ticks()
        for actual, stamp, size in zip(ticks, (day - 1, 2 * day, 2 * day + 10), (100, 40, 40), strict=True):
            self.assertEqual((actual.ts_event, actual.ts_init), (stamp, stamp + 2))
            self.assertEqual((actual.bid_price, actual.ask_price), (q.bid_price, q.ask_price))
            self.assertEqual((actual.bid_size.raw, actual.ask_size.raw), (q.bid_size.raw * size, q.ask_size.raw * size))
            self.assertEqual((actual.bid_size.precision, actual.ask_size.precision), (0, 0))
        joined = self.source.parent / "joined"
        with self.assertRaisesRegex(ValueError, "original SIP round lots"):
            import_equity_quotes(self.output, joined, lot_sizes=lots)
        copy = import_equity_quotes(self.output, joined)
        self.assertEqual(copy["sipQuoteUnits"], {"sourceUnits": ["shares"], "outputUnit": "shares"})
        for path in joined.glob("data/quote_tick/*/*.parquet"):
            info = pq.read_schema(path).metadata
            self.assertEqual((info[b"sip_source_size_unit"], info[b"sip_output_size_unit"]), (b"round_lots", b"shares"))
        self.assertEqual(ParquetDataCatalog(str(joined)).quote_ticks(), ticks)

        split = self.source.parent / "split"
        split_catalog(self.output, split, {str(q.instrument_id): ["1970-01-02"]})
        for path in split.glob("data/quote_tick/*/*.parquet"):
            info = pq.read_schema(path).metadata
            self.assertEqual((info[b"sip_source_size_unit"], info[b"sip_output_size_unit"]), (b"round_lots", b"shares"))
        units = json.loads((split / "sip-quote-units.json").read_text())
        with (split / units["coverageFile"]).open() as stream:
            records = list(csv.DictReader(stream))
        self.assertEqual((units["requestedSymbolDays"], units["convertedSymbolDays"]), (3, 2))
        self.assertEqual({r["instrument_id"] for r in records}, {"TEST.XSIM"})
        self.assertEqual(sorted(int(r["quotes"]) for r in records), [0, 1, 2])

    def test_dated_lots_keep_only_covered_equities_and_require_raw_lots(self):
        q = self.write("1.00000000")
        self.catalog.write_data([TestInstrumentProvider.equity(symbol="OTHER", venue="XSIM")])
        lots = self.source.parent / "lots.csv"
        header = "date,instrument_id,shares_per_lot\n"
        record = "1970-01-01,TEST.XSIM,10\n"
        for row in (record + record, "1970-01-01,TEST.XSIM,0\n"):
            lots.write_text(header + row)
            with self.assertRaisesRegex(ValueError, "positive lot size"):
                import_equity_quotes(self.source, self.output, lot_sizes=lots)
        lots.write_text(header + record)
        with self.assertRaisesRegex(ValueError, "either"):
            import_equity_quotes(self.source, self.output, lot_sizes=lots, one_share_per_lot=True)
        with self.assertRaisesRegex(ValueError, "original SIP round lots"):
            import_equity_quotes(self.source, self.output, lot_sizes=lots)
        reports = self.source / "sip-quote-snapshots"
        reports.mkdir()
        (reports / "1970-01.json").write_text('{"month":"1970-01","size_unit":"round_lots"}')
        lots.write_text(header + "1970-01-02,TEST.XSIM,10\n")
        with self.assertRaisesRegex(ValueError, "No matching dated"):
            import_equity_quotes(self.source, self.output, lot_sizes=lots)
        self.assertFalse(self.output.exists())
        lots.write_text(header + record)
        import_equity_quotes(self.source, self.output, lot_sizes=lots)
        [stock] = ParquetDataCatalog(str(self.output)).instruments()
        self.assertEqual(stock.id, q.instrument_id)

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

    def test_reused_ticker_splits_native_history_on_session_not_release(self):
        old = self.write("27.00000000")
        midnight = int(datetime.fromisoformat("2020-07-21T00:00:00-04:00").timestamp()) * 10**9
        raw = self.source.parent / "quotes"
        ticks = [QuoteTick(old.instrument_id, old.bid_price, old.ask_price, old.bid_size, old.ask_size, t, t+2)
                 for t in (midnight-1, midnight+1)]
        ParquetDataCatalog(str(raw)).write_data(ticks)
        import_equity_quotes(raw, self.output, assume_equities="USD")
        original = str(old.instrument_id)
        def bar(spec, t):
            return Bar(BarType.from_str(f"{original}-1-{spec}-LAST-EXTERNAL"),
                       old.bid_price, old.ask_price, old.bid_price, old.ask_price, old.bid_size, t, t)
        day = 86_400_000_000_000
        ParquetDataCatalog(str(self.output)).write_data([bar("DAY", midnight), bar("DAY", midnight+day),
                                                        bar("MINUTE", midnight+1)])
        ParquetDataCatalog(str(self.output / "history")).write_data([bar("DAY", midnight-day)])
        target = self.source.parent / "split"
        summary = split_catalog(self.output, target, {original: ["2020-07-21"]})
        new = summary["identifiers"][original]["2020-07-21"]
        result = ParquetDataCatalog(str(target))
        self.assertEqual({str(stock.id): str(stock.raw_symbol) for stock in result.instruments()},
                         {original: "TEST", new: "TEST"})
        self.assertEqual([(str(q.instrument_id), q.ts_event, q.ts_init) for q in result.quote_ticks()],
                         [(original, midnight-1, midnight+1), (new, midnight+1, midnight+3)])
        self.assertEqual([(str(b.bar_type.instrument_id), b.ts_init) for b in result.bars()],
                         [(original, midnight), (new, midnight+1), (new, midnight+day)])
        [earlier] = ParquetDataCatalog(str(target / "history")).bars()
        self.assertEqual(str(earlier.bar_type.instrument_id), original)
        self.assertEqual(len(ParquetDataCatalog(str(self.output)).quote_ticks(instrument_ids=[original])), 2)

    def test_raw_sip_issue_does_not_lose_round_lot_unit(self):
        q = self.write("27.00000000")
        raw = self.source.parent / "raw"
        ParquetDataCatalog(str(raw)).write_data([q])
        reports = raw / "sip-quote-snapshots"
        reports.mkdir()
        (reports / "1970-01.json").write_text('{"month":"1970-01","size_unit":"round_lots"}')
        split_catalog(raw, self.output, {str(q.instrument_id): ["1970-01-02"]})
        with self.assertRaisesRegex(ValueError, "round lots"):
            import_equity_quotes(self.output, self.output.parent / "converted", assume_equities="USD")
        with self.assertRaisesRegex(ValueError, "actual instrument terms"):
            split_catalog(self.source, self.source.parent / "actual", {str(q.instrument_id): ["1970-01-02"]})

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

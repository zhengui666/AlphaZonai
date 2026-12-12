import json
from hashlib import sha256
import sys
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory

from nautilus_trader.model.data import BookOrder
from nautilus_trader.model.enums import OrderSide
from nautilus_trader.model.objects import Price, Quantity

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from observed_quotes import (LAST, NS, SNAPSHOT, BookAction, InstrumentId, OrderBookDelta,
                             ParquetDataCatalog, QuoteTick, export_quotes, quotes_from_snapshots)


class ObservedQuotesTest(unittest.TestCase):
    instrument = InstrumentId.from_str("TEST-USD-PERP.HYPERLIQUID")

    def snapshot(self, ts, bid="10.01", ask="10.03", complete=True):
        iid = self.instrument
        event = ts - 13
        return [
            OrderBookDelta(iid, BookAction.CLEAR, None, SNAPSHOT, ts, event, ts),
            OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.BUY, Price.from_str(bid),
                           Quantity.from_str("2.0000000000000001"), 0), SNAPSHOT, ts, event, ts),
            OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.SELL, Price.from_str(ask),
                           Quantity.from_str("3.0000000000000001"), 0), SNAPSHOT | (LAST if complete else 0), ts, event, ts),
        ]

    def test_incomplete_and_crossed_books_do_not_emit(self):
        batches = [self.snapshot(NS)[1:], self.snapshot(2 * NS, complete=False),
                   self.snapshot(3 * NS, bid="10.04"), self.snapshot(4 * NS)[:2],
                   self.snapshot(4 * NS)[2:]]
        stats = Counter()
        [quote] = list(quotes_from_snapshots((row for batch in batches for row in batch), self.instrument, summary=stats))
        self.assertEqual(stats, {"quotes": 1, "incomplete": 1, "invalid_top": 1})
        self.assertEqual((quote.ts_init, quote.ts_event), (4 * NS, 4 * NS - 13))
        self.assertEqual((str(quote.bid_price), str(quote.ask_price)), ("10.01", "10.03"))
        self.assertEqual((str(quote.bid_size), str(quote.ask_size)), ("2.0000000000000001", "3.0000000000000001"))

    def record(self, catalog):
        root = Path(catalog.path)
        record = {"kind": "observed_l2", "snapshotSource": "venue-archive-130",
                  "observedFromNs": "0", "observedThroughNs": str(3 * NS), "importedAtNs": str(4 * NS),
                  "files": {p.relative_to(root).as_posix(): sha256(p.read_bytes()).hexdigest()
                            for p in root.rglob("*.parquet")}}
        (root / "observed-import.json").write_text(json.dumps(record))

    def test_data_provenance_survives_rename_but_missing_record_does_not(self):
        with TemporaryDirectory() as root:
            path = Path(root) / "estimated"
            source = ParquetDataCatalog(str(path))
            output = ParquetDataCatalog(str(Path(root) / "derived"))
            source.write_data(self.snapshot(NS))
            self.record(source)
            asset = str(self.instrument)
            self.assertEqual(export_quotes(source, output, [asset], NS, 2*NS)[asset]["quotes"], 1)
            moved = path.rename(Path(root) / "observed")
            source = ParquetDataCatalog(str(moved))
            self.assertEqual(export_quotes(source, output, [asset], NS, 2*NS)[asset]["existing_windows"], 1)
            next(moved.rglob("*.parquet")).write_bytes(b"replaced")
            with self.assertRaisesRegex(ValueError, "does not match"):
                export_quotes(source, output, [asset], NS, 2*NS)
            (moved / "observed-import.json").unlink()
            with self.assertRaisesRegex(ValueError, "import record"):
                export_quotes(source, output, [asset], NS, 2*NS)

    def test_real_nautilus_catalog_boundaries_and_overlap(self):
        with TemporaryDirectory() as root:
            source = ParquetDataCatalog(str(Path(root) / "source"))
            output = ParquetDataCatalog(str(Path(root) / "output"))
            asset = str(self.instrument)
            source.write_data([d for ts in (NS, 2 * NS, 3 * NS) for d in self.snapshot(ts)])
            self.record(source)
            metrics = export_quotes(source, output, [asset], NS, 3 * NS, chunk_seconds=1)[asset]
            self.assertEqual(metrics, {"quotes": 2, "written_windows": 2})
            quotes = output.query(QuoteTick, identifiers=[asset])
            self.assertEqual([q.ts_init for q in quotes], [NS, 2 * NS])
            self.assertEqual(export_quotes(source, output, [asset], NS, 3 * NS, chunk_seconds=1)[asset],
                             {"existing_windows": 2})
            with self.assertRaisesRegex(ValueError, "Partial quote overlap"):
                export_quotes(source, output, [asset], NS + 1, 3 * NS, chunk_seconds=2)

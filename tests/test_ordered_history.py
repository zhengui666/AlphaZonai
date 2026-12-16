"""Atomic native book batches and witnessed same-time trade order."""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from nautilus_trader.model.data import BookOrder, OrderBookDelta, TradeTick
from nautilus_trader.model.enums import AggressorSide, BookAction, OrderSide, RecordFlag
from nautilus_trader.model.identifiers import InstrumentId, TradeId
from nautilus_trader.model.objects import Price, Quantity

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.ordered_history import OrderedHistory, book_batch_digest
from strategy_backtest import AlignedCatalogNode, BacktestNode


class OrderedHistoryTest(unittest.TestCase):
    def test_native_order_and_fail_closed_ties(self):
        a, b = map(InstrumentId.from_str, ("A.TEST", "B.TEST"))
        price, size = Price.from_str("0.55"), Quantity.from_str("10")
        # The backend emits a native trade before a simultaneously observed book
        # snapshot and intermixes flat delta rows for two different books.
        trade = TradeTick(a, price, size, AggressorSide.BUYER, TradeId("trade"), 9, 10)
        clear = OrderBookDelta.clear(b, 1, 9, 10)
        level = BookOrder(OrderSide.SELL, price, size, 0)
        snapshot = OrderBookDelta(b, BookAction.ADD, level, RecordFlag.F_LAST.value, 1, 9, 10)
        update = OrderBookDelta(a, BookAction.ADD, level, RecordFlag.F_LAST.value, 2, 9, 10)
        rows = [trade, clear, update, snapshot]
        events = [[1, "book", str(b), book_batch_digest([clear, snapshot])], [2, "book", str(a)], [3, "trade", str(a), "trade"]]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "history-order.jsonl"

            def index(ts, values):
                path.write_text(json.dumps([ts, values]) + "\n")
                return OrderedHistory(path, start=1, end=20)

            ordered = index(10, events)
            result = ordered.apply(rows)
            self.assertEqual(result[0].deltas, [clear, snapshot])
            self.assertEqual(result[1].deltas, [update])
            self.assertIs(result[2], trade)
            self.assertEqual([x.ts_init for x in result], [10, 10, 10])
            ordered.finish()

            for invalid, pattern in ((events[:2], "mismatched"), (events + [events[-1]], "Duplicate")):
                with self.subTest(invalid=invalid), self.assertRaisesRegex(ValueError, pattern):
                    index(10, invalid).apply(rows)
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                index(10, events).apply(rows[:-1])
            with self.assertRaisesRegex(ValueError, "unused"):
                index(11, events).finish()

    def test_single_batch_digest_and_cumulative_pending_bound(self):
        iid = InstrumentId.from_str("A.TEST")
        size = Quantity.from_str("10")
        def level(px, flags=0):
            return OrderBookDelta(iid, BookAction.ADD, BookOrder(OrderSide.SELL, Price.from_str(px), size, 0),
                                  flags, 4, 9, 10)
        clear = OrderBookDelta.clear(iid, 4, 9, 10)
        a, b, tail = level("0.50"), level("0.51"), level("0.52", RecordFlag.F_LAST.value)
        rows = [clear, a, b, tail]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "history-order.jsonl"
            path.write_text(json.dumps([10, [[4, "book", str(iid), book_batch_digest(rows)]]]) + "\n")

            def index():
                return OrderedHistory(path, start=1, end=20)

            ordered = index()
            self.assertEqual(ordered.apply(rows)[0].deltas, rows)
            ordered.finish()
            with self.assertRaisesRegex(ValueError, "mismatched ordered history book digest"):
                index().apply([clear, b, a, tail])

            def backend(node, run, stream, data, size, start, end):
                stream.add_data(rows[:2])
                stream.add_data(rows[2:])

            node = AlignedCatalogNode([])
            node.ordered_history = index()
            with (patch.object(BacktestNode, "_run_streaming", backend),
                  patch("nautilus_ext.ordered_history.MAX_TIED_ROWS", 3),
                  self.assertRaisesRegex(ValueError, "equal-receipt group exceeds")):
                node._run_streaming(None, None, [], 2)

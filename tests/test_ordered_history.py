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
                history = OrderedHistory(path, start=1, end=20)
                self.addCleanup(history.close)
                return history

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
                history = OrderedHistory(path, start=1, end=20)
                self.addCleanup(history.close)
                return history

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


    def test_streams_real_native_groups_across_old_index_limit(self):
        a, b = (InstrumentId.from_str(f"{token * 64}.TEST") for token in ("1", "2"))
        level = BookOrder(OrderSide.SELL, Price.from_str("0.55"), Quantity.from_str("10"), 0)
        groups = 30_000
        first = [[2, "book", str(b)], [3, "book", str(a)]]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "history-order.jsonl"
            with path.open("w") as stream:
                for ts in range(1, groups + 1):
                    stream.write(json.dumps([ts, first]) + "\n")
            self.assertGreater(path.stat().st_size, 4 * 1024 * 1024)
            ordered = OrderedHistory(path, start=1, end=groups)
            self.addCleanup(ordered.close)
            for first_time in range(1, groups + 1, 137):
                times = range(first_time, min(first_time + 137, groups + 1))
                rows = [
                    OrderBookDelta(iid, BookAction.ADD, level, RecordFlag.F_LAST.value, sequence, ts, ts)
                    for ts in times for iid, sequence in ((a, 3), (b, 2))
                ]
                result = ordered.apply(rows)
                self.assertEqual([x.instrument_id for x in result], [b, a] * len(times))
                self.assertEqual([x.ts_init for x in result], [t for t in times for _ in range(2)])
            ordered.finish()
            self.assertEqual(ordered.ordered_groups, groups)

    def test_unused_receipt_and_invalid_tail_still_fail(self):
        iid = InstrumentId.from_str("A.TEST")
        level = BookOrder(OrderSide.SELL, Price.from_str("0.55"), Quantity.from_str("10"), 0)
        row = OrderBookDelta(iid, BookAction.ADD, level, RecordFlag.F_LAST.value, 3, 2, 2)
        with TemporaryDirectory() as folder:
            path = Path(folder) / "history-order.jsonl"
            path.write_text(json.dumps([1, [[3, "book", str(iid)]]]) + "\n")
            ordered = OrderedHistory(path, start=1, end=5)
            self.addCleanup(ordered.close)
            with self.assertRaisesRegex(ValueError, "unused provenance"):
                ordered.apply([row])
            ordered.close()
            path.write_text('[10,[[0,"book","A.TEST"]]]\n[9,[[0,"book","A.TEST"]]]\n')
            with self.assertRaisesRegex(ValueError, "increasing timestamps"):
                OrderedHistory(path, start=1, end=5).finish()

    def test_stream_and_group_caps(self):
        with TemporaryDirectory() as folder:
            path = Path(folder) / "history-order.jsonl"
            path.write_text('[10,[[0,"book","A.TEST"]]]\n')
            with patch("nautilus_ext.ordered_history.MAX_GROUP_BYTES", 24), self.assertRaisesRegex(
                ValueError, "receipt group exceeds"
            ):
                OrderedHistory(path, 1, 20).finish()
            with patch("nautilus_ext.ordered_history.MAX_INDEX_BYTES", 24), self.assertRaisesRegex(
                ValueError, "index exceeds"
            ):
                OrderedHistory(path, 1, 20)
            path.write_text('[10,[[0,"book","A.TEST"],[1,"book","A.TEST"]]]\n')
            with patch("nautilus_ext.ordered_history.MAX_TIED_ROWS", 1), self.assertRaisesRegex(
                ValueError, "equal-receipt group exceeds"
            ):
                OrderedHistory(path, 1, 20).finish()

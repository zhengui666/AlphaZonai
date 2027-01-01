"""Exact catalog conversion and streamed replay through the public native API."""
from datetime import datetime, timezone
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

import pyarrow as pa
import pyarrow.parquet as pq
from nautilus_trader.backtest import BacktestEngine, BacktestEngineConfig
from nautilus_trader.execution import FixedFeeModel
from nautilus_trader.model import AccountType, Bar, BarType, BookType, Money, OmsType, QuoteTick, Venue
from nautilus_trader.persistence import ParquetDataCatalog
from native_inputs import equity, quote_tick

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "quant"))
from nautilus_ext.actor import Actor
from nautilus_ext.catalog_window import (
    add_instruments, parquet_files, read_data, replay_data, select_data, visible_catalog,
)
from nautilus_ext.opening_book import OpeningBooks


class CatalogWindowTest(unittest.TestCase):
    def test_native_and_legacy_columns_preserve_both_clocks_and_depth(self):
        inst = equity()
        with TemporaryDirectory() as root:
            catalog = ParquetDataCatalog(root)
            quotes = [quote_tick(inst, 10.01, 10.03, 7, 11, t-3, t)
                      for t in (999_999_998, 999_999_999, 1_000_000_000)]
            catalog.write_quotes(quotes)
            path, = parquet_files(root, QuoteTick, str(inst.id))
            expected = catalog.query_quotes([str(inst.id)], start=quotes[1].ts_init, end=quotes[1].ts_init)
            view = visible_catalog(Path(root), Path(root) / "view", datetime.fromtimestamp(1, timezone.utc))
            self.assertEqual(list(read_data(view, QuoteTick, None, 0, 10**9)), quotes[:2])
            self.assertEqual(catalog.query_quotes(), quotes)

            # Legacy Parquet used fixed-width little-endian bytes and unsigned timestamps.
            reader = pq.ParquetFile(path)
            table = reader.read().combine_chunks()
            arrays = [col.chunk(0).view(pa.uint64() if field.name.startswith("ts_") else pa.binary(16))
                      for field, col in zip(table.schema, table.columns)]
            old = Path(root) / "legacy"
            legacy = old / "data" / "quote_tick" / str(inst.id) / Path(path).name
            legacy.parent.mkdir(parents=True)
            pq.write_table(pa.table(arrays, names=table.schema.names, metadata=reader.schema_arrow.metadata), legacy)
            actual = list(read_data(old, QuoteTick, [str(inst.id)], quotes[1].ts_init, quotes[1].ts_init))
            self.assertEqual([q.to_dict() for q in actual], [q.to_dict() for q in expected])

    def test_tied_quotes_and_a_bar_before_any_quote(self):
        a, b = [equity(name, "XSIM") for name in ("AAA", "BBB")]
        ids = [str(a.id), str(b.id)]

        class Observer(Actor):
            def on_start(self):
                self.seen = []
                self.received = []
                self.subscribe_quotes([a.id, b.id])
                for t in (10, 20):
                    self.clock.set_time_alert_ns(str(t), t, self.read)

            def on_quote(self, quote):
                self.received.append(quote)

            def read(self, event):
                self.seen.append([self.cache.quote(i.id) for i in (a, b)])

        with TemporaryDirectory() as root:
            catalog = ParquetDataCatalog(root)
            catalog.write_instruments([a, b])
            qa = [quote_tick(a, 9.99, 10, ts_event=t-1, ts_init=t) for t in (10, 20)]
            qb = quote_tick(b, 5, 5.01, ts_event=19, ts_init=20)
            catalog.write_quotes(qa)
            catalog.write_quotes([qb])
            kind = BarType.from_str(f"{b.id}-1-SECOND-LAST-EXTERNAL")
            price = b.make_price(5)
            bar = Bar(kind, price, price, price, price, b.make_qty(50), 9, 10)
            catalog.write_bars([bar])
            self.assertEqual(list(read_data(root, Bar, [str(b.id)], 1, 21)), [bar])
            data = select_data([dict(catalog_path=root, data_cls="QuoteTick", instrument_ids=ids),
                                dict(catalog_path=root, data_cls="QuoteTick", instrument_ids=ids, start_time=20),
                                dict(catalog_path=root, data_cls="Bar", bar_types=[str(kind)])], 1, 21)
            for size, daily in ((1, True), (100000, False)):
                engine = BacktestEngine(BacktestEngineConfig(bypass_logging=True, run_analysis=False))
                self.addCleanup(engine.dispose)
                engine.add_venue(Venue("XSIM"), OmsType.NETTING, AccountType.CASH, [Money.from_str("1000 USD")],
                                 fee_model=FixedFeeModel(Money.from_str("1 USD")),
                                 book_type=BookType.L2_MBP, bar_execution=False)
                add_instruments(engine, data, [dict(name="XSIM")])
                observer = Observer()
                engine.add_actor(observer)
                calendar = SimpleNamespace(sessions={1: dict(open_ns=2, close_ns=21)}, selectors={2: [ids]})
                opening = OpeningBooks(calendar, max_age_ns=5)
                replay_data(engine, data, 1, 21, size, stream_by_day=daily, opening_books=opening)
                self.assertEqual(observer.seen, [[qa[0], None], [qa[1], qb]])
                self.assertEqual(observer.received, [*qa, qb])
                self.assertEqual(opening.count, 2)

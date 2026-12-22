"""Dated, newest-first option trades in the receiver's read-only catalog."""
from datetime import date
from pathlib import Path

import pyarrow.parquet as pq


class OptionPrints:
    def __init__(self, session):
        day = date.fromisoformat(session["date"]).isoformat()
        table = pq.read_table(Path("/input/catalog/option_trades") / f"{day}.parquet",
                              columns=["timestamp", "symbol", "price", "size"], use_threads=False)
        self.times = table["timestamp"].cast("int64").to_numpy()[::-1]
        if (self.times[1:] < self.times[:-1]).any():
            raise ValueError("Expected newest-first option prints")
        self.symbols = table["symbol"].combine_chunks()
        self.prices = table["price"].to_numpy()[::-1]
        self.sizes = table["size"].to_numpy()[::-1]
        self.close = int(session["close_ns"])
        self.cursor = int(self.times.searchsorted(int(session["open_ns"])))

    def before(self, now):
        stop = int(self.times.searchsorted(min(now, self.close)))
        if stop <= self.cursor:
            return ()
        rows = tuple((int(self.times[i]), self.symbols[len(self.times)-1-i].as_py(),
                      float(self.prices[i]), int(self.sizes[i])) for i in range(self.cursor, stop))
        self.cursor = stop
        return rows

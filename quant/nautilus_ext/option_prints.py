"""Dated, newest-first option trades in the receiver's read-only catalog."""
from datetime import date
from functools import lru_cache
from pathlib import Path

import pyarrow.parquet as pq


@lru_cache(maxsize=1)
def _daily(day):
    # Lifetime is one isolated replay. Only share immutable buffers.
    table = pq.read_table(Path("/input/catalog/option_trades") / f"{day}.parquet",
                          columns=["timestamp", "symbol", "price", "size"], use_threads=False)
    times = table["timestamp"].cast("int64").to_numpy()[::-1]
    if (times[1:] < times[:-1]).any():
        raise ValueError("Expected newest-first option prints")
    symbols = table["symbol"].combine_chunks()
    prices = table["price"].to_numpy()[::-1]
    sizes = table["size"].to_numpy()[::-1]
    for values in times, prices, sizes:
        values.setflags(write=False)
    return times, symbols, prices, sizes


class OptionPrints:
    def __init__(self, session):
        day = date.fromisoformat(session["date"]).isoformat()
        self.times, self.symbols, self.prices, self.sizes = _daily(day)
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

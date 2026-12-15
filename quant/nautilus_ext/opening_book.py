"""Start each L1 session from the first current two-sided quote, keeping original ticks."""
from bisect import bisect_left
from operator import attrgetter

from nautilus_trader.model.data import BookOrder, OrderBookDepth10, QuoteTick
from nautilus_trader.model.enums import OrderSide, RecordFlag
from nautilus_trader.model.identifiers import InstrumentId

from .factor import fresh_quote


class OpeningBooks:
    """One top-of-book snapshot per instrument and session, with no intra-day reset."""

    def __init__(self, calendar, max_age_ns):
        self.sessions = iter(sorted((int(s["open_ns"]), int(s["close_ns"]))
                                    for s in calendar.sessions.values()))
        self.selectors = calendar.selectors
        self.max_age = max_age_ns
        self.count = 0
        self._next()

    def _next(self):
        self.window = next(self.sessions, None)
        if self.window:
            self.waiting = {InstrumentId.from_str(i) for group in self.selectors[self.window[0]] for i in group}

    def apply(self, rows):
        # A chunk can contain several sessions. Skip the rest of a session once all names opened.
        result, left = [], 0
        while self.window and rows and self.window[0] <= rows[-1].ts_init:
            start, end = self.window
            if self.waiting:
                for index in range(bisect_left(rows, start, key=attrgetter("ts_init")), len(rows)):
                    q = rows[index]
                    if q.ts_init >= end:
                        break
                    if (not isinstance(q, QuoteTick) or q.instrument_id not in self.waiting or
                            not fresh_quote(q, q.ts_init, self.max_age, open_ns=start, allow_locked=True)):
                        continue
                    self.waiting.remove(q.instrument_id)
                    result.extend(rows[left:index])
                    result.append(OrderBookDepth10(
                        q.instrument_id, [BookOrder(OrderSide.BUY, q.bid_price, q.bid_size, 0)],
                        [BookOrder(OrderSide.SELL, q.ask_price, q.ask_size, 0)], [0], [0],
                        RecordFlag.F_TOB | RecordFlag.F_SNAPSHOT | RecordFlag.F_LAST, 0, q.ts_event, q.ts_init))
                    left = index
                    self.count += 1
                    if not self.waiting:
                        break
            if rows[-1].ts_init < end:
                break
            self._next()
        if not result:
            return rows
        result.extend(rows[left:])
        return result

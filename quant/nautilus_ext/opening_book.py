"""Feed each received quote to native matching as exactly one level per side."""
from nautilus_trader.model import (
    Bar, BookAction, BookOrder, InstrumentId, OrderBookDelta, OrderBookDeltas,
    OrderBookDepth, OrderSide, QuoteTick, RecordFlag,
)

from .factor import fresh_quote


LAST = RecordFlag.F_LAST.value
TOP = RecordFlag.F_TOB.value | RecordFlag.F_SNAPSHOT.value | LAST


class OpeningBooks:
    """Retire consumed levels on the first current two-sided quote of a new session."""

    def __init__(self, calendar, max_age_ns):
        self.sessions = sorted((int(s["open_ns"]), int(s["close_ns"]))
                               for s in calendar.sessions.values())
        self.selectors = calendar.selectors
        self.max_age = max_age_ns
        self.count = 0
        self.levels = {}
        self.initialized = set()
        self.index = -1
        self._next()

    def _next(self):
        self.index += 1
        self.waiting = set()
        if self.index < len(self.sessions):
            self.start, self.end = self.sessions[self.index]
            self.waiting = {InstrumentId.from_str(i) for group in self.selectors[self.start] for i in group}

    def apply(self, rows):
        result = []
        for quote in rows:
            if isinstance(quote, Bar):
                iid = quote.bar_type.instrument_id
                if iid not in self.initialized:
                    # The first batch for a depth venue needs book state. Before
                    # any quote the book is empty, even when a bar is available.
                    result.append(OrderBookDelta.clear(iid, 0, quote.ts_event, quote.ts_init))
                    self.initialized.add(iid)
            elif isinstance(quote, QuoteTick):
                while self.index < len(self.sessions) and quote.ts_init >= self.end:
                    self._next()
                iid = quote.instrument_id
                self.initialized.add(iid)
                if (iid in self.waiting and
                        fresh_quote(quote, quote.ts_init, self.max_age, open_ns=self.start, allow_locked=True)):
                    self.waiting.remove(iid)
                    self.count += 1
                    # In 2.0 snapshots preserve consumption. A native L2 delete
                    # retires it at a price, including previously displaced prices.
                    if old := self.levels.pop(iid, None):
                        result.append(OrderBookDeltas(iid, [
                            OrderBookDelta(iid, BookAction.DELETE, order, LAST if i == len(old) else 0,
                                           0, quote.ts_event, quote.ts_init)
                            for i, order in enumerate(old.values(), 1)
                        ]))
                bids = [BookOrder(OrderSide.BUY, quote.bid_price, quote.bid_size, 0)] if quote.bid_size.raw else []
                asks = [BookOrder(OrderSide.SELL, quote.ask_price, quote.ask_size, 0)] if quote.ask_size.raw else []
                if self.index + 1 < len(self.sessions) and iid not in self.waiting:
                    levels = self.levels.setdefault(iid, {})
                    if bids:
                        levels[OrderSide.BUY, quote.bid_price.raw] = bids[0]
                    if asks:
                        levels[OrderSide.SELL, quote.ask_price.raw] = asks[0]
                result.append(OrderBookDepth(iid, bids, asks, [0] * len(bids), [0] * len(asks),
                                             TOP, 0, quote.ts_event, quote.ts_init))
            result.append(quote)
        return result

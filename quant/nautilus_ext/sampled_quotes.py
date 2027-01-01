"""Provide minute observations from the venue tape without sending them to the venue."""
from types import MappingProxyType

from nautilus_trader.model import QuoteTick

from .actor import callback
from .factor import Factor, fresh_quote, quote_key


MINUTE_NS = 60_000_000_000


class SampledQuoteFactor(Factor):
    """Use on_sampled_quote and score for minute features; matching sees raw quotes."""

    def __init__(self, **config):
        super().__init__(**config)
        if self.offset_ns % MINUTE_NS or self.interval_ns % MINUTE_NS:
            raise ValueError("Sampled quote decisions must be minute-aligned")
        self._source = {}
        self._last_sample = None
        self._sampled = {}

    def _session(self, row):
        self._source.clear()
        self._sampled.clear()
        self._last_sample = None
        super()._session(row)
        opened, closed = int(row["open_ns"]), int(row["close_ns"])
        if opened + MINUTE_NS < closed:
            self.clock.set_timer_ns(f"sample-{opened}", MINUTE_NS, opened + MINUTE_NS,
                                    closed - 1, self._sample_event, allow_past=False,
                                    fire_immediately=True)

    def on_quote(self, tick):
        if tick.instrument_id not in self._members:
            return
        rows = self._source.setdefault(tick.instrument_id, [])
        if not rows or tick.ts_init > rows[-1][0].ts_init:
            rows.append((tick, False))
            if len(rows) > 2:
                del rows[0]
        elif tick.ts_init == rows[-1][0].ts_init and quote_key(tick) != quote_key(rows[-1][0]):
            rows[-1] = (rows[-1][0], True)

    def on_sampled_quote(self, tick):
        """Consume a derived observation; do not override the raw quote callback."""

    @callback
    def _sample_event(self, event):
        self._sample(event.ts_event)

    def _sample(self, at):
        if self._last_sample == at:
            return
        self._sampled.clear()
        self._last_sample = at
        opened = int(self.session["open_ns"])
        for iid in self._members:
            for q, conflicted in reversed(self._source.get(iid, ())):
                if q.ts_init >= at:
                    continue
                if not conflicted and fresh_quote(q, at, min(MINUTE_NS, self.max_age_ns), open_ns=opened):
                    sample = QuoteTick(iid, q.bid_price, q.ask_price, q.bid_size, q.ask_size, q.ts_event, at)
                    self._sampled[iid] = sample
                    self.on_sampled_quote(sample)
                break

    @callback
    def _decide(self, event):
        at = event.ts_event
        opened = int(self.session["open_ns"])
        if (at - opened) % MINUTE_NS:
            raise ValueError("Sampled quote decisions must be aligned to the session")
        self._sample(at)
        features = MappingProxyType(dict(self._sampled))
        venue = {}
        quote = self.cache.quote
        for iid in features:
            q = quote(iid)
            rows = self._source.get(iid, ())
            if q is not None and rows and not rows[-1][1] and quote_key(q) == quote_key(rows[-1][0]):
                venue[iid] = q
        self.emit(at, features, self.score(features), venue_quotes=venue)

    def report(self):
        return {**super().report(), "signalsSource": "derived-minute-quote", "pricingSource": "venue-quote"}

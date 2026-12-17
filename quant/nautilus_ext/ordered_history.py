"""Restore recorder order for equal-receipt native L2 and trade observations."""
from hashlib import sha256
import json
from itertools import groupby
from operator import attrgetter

from nautilus_trader.model.data import OrderBookDelta, OrderBookDeltas, TradeTick
from nautilus_trader.model.enums import BookAction, RecordFlag


MAX_INDEX_BYTES = 256 * 1024 * 1024
MAX_GROUP_BYTES = 4 * 1024 * 1024
MAX_TIED_ROWS = 65_536


def book_batch_digest(deltas):
    columns = [OrderBookDelta.to_dict(d) for d in deltas]
    return sha256(json.dumps(columns, separators=(",", ":"), sort_keys=True).encode()).hexdigest()


def check_group_size(size):
    if size > MAX_TIED_ROWS:
        raise ValueError("Ordered history equal-receipt group exceeds 65536 native rows")


class OrderedHistory:
    """Index tied semantic events, not individual level rows or untied observations."""

    def __init__(self, path, start, end):
        if path.stat().st_size > MAX_INDEX_BYTES:
            raise ValueError("Ordered history index exceeds 256 MiB")
        self.ordered_groups = 0
        self._groups = self._read_groups(path, start, end)
        self._pending = None

    @staticmethod
    def _read_groups(path, start, end):
        previous = -1
        total = 0
        with path.open("rb") as stream:
            while line := stream.readline(MAX_GROUP_BYTES + 1):
                total += len(line)
                if total > MAX_INDEX_BYTES:
                    raise ValueError("Ordered history index exceeds 256 MiB")
                if len(line) > MAX_GROUP_BYTES and not line.endswith(b"\n"):
                    raise ValueError("Ordered history receipt group exceeds 4 MiB")
                time, events = json.loads(line)
                if type(time) is not int or time <= previous or not isinstance(events, list) or not events:
                    raise ValueError("Expected increasing timestamps and nonempty indexed receipt groups")
                previous = time
                check_group_size(len(events))
                declared = []
                sequences = []
                for event in events:
                    seq, kind, iid, *identifier = event
                    digest = None
                    if (type(seq) is not int or seq < 0 or not isinstance(iid, str) or not iid
                            or kind not in ("book", "trade")):
                        raise ValueError("Invalid ordered history event")
                    if kind == "book":
                        if identifier:
                            digest, = identifier
                            if (not isinstance(digest, str) or len(digest) != 64 or
                                    any(c not in "0123456789abcdef" for c in digest)):
                                raise ValueError("Invalid ordered history book digest")
                        key = (kind, iid, seq)
                    else:
                        trade_id, = identifier
                        if not isinstance(trade_id, str) or not trade_id:
                            raise ValueError("Invalid ordered history trade ID")
                        key = (kind, iid, trade_id)
                    declared.append((key, digest))
                    sequences.append(seq)
                if sequences != sorted(set(sequences)) or len(declared) != len(dict(declared)):
                    raise ValueError("Duplicate identity or unordered recorder sequence")
                if start <= time <= end:
                    yield time, declared

    def _take(self, time):
        if self._pending is None:
            self._pending = next(self._groups, None)
        if self._pending is not None:
            indexed_time, declared = self._pending
            if indexed_time < time:
                raise ValueError("Ordered history contains unused provenance within the replay window")
            if indexed_time == time:
                self._pending = None
                return declared
        return None

    def apply(self, rows):
        ordered = []
        for time, group in groupby(rows, key=attrgetter("ts_init")):
            events, levels = {}, {}
            count = 0
            for count, row in enumerate(group, start=1):
                check_group_size(count)
                iid = str(row.instrument_id)
                if isinstance(row, OrderBookDelta):
                    levels.setdefault((iid, row.sequence), []).append(row)
                elif isinstance(row, TradeTick):
                    key = ("trade", iid, str(row.trade_id))
                    if key in events:
                        raise ValueError("Duplicate native trade identity in ordered history")
                    events[key] = row
                else:
                    raise ValueError("Expected native book deltas or trades in ordered history")
            for (iid, seq), deltas in levels.items():
                last = RecordFlag.F_LAST.value
                if (not deltas[-1].flags & last or any(d.flags & last for d in deltas[:-1])
                        or any(d.action == BookAction.CLEAR for d in deltas[1:])):
                    raise ValueError("Incomplete or ambiguous native book batch in ordered history")
                events["book", iid, seq] = OrderBookDeltas(deltas[0].instrument_id, deltas)
            declared = self._take(time)
            if count == 1 and declared is None:
                ordered.extend(events.values())
                continue
            if count == 1 or declared is None or events.keys() != dict(declared).keys():
                raise ValueError(f"Missing or mismatched ordered history provenance at {time}")
            for key, digest in declared:
                row = events[key]
                if isinstance(row, OrderBookDeltas) and len(row.deltas) > 1:
                    if digest is None or book_batch_digest(row.deltas) != digest:
                        raise ValueError(f"Missing or mismatched ordered history book digest at {time}")
                elif digest is not None:
                    raise ValueError(f"Unexpected ordered history book digest at {time}")
                ordered.append(row)
            self.ordered_groups += 1
        return ordered

    def finish(self):
        try:
            if self._pending is not None or next(self._groups, None) is not None:
                raise ValueError("Ordered history contains unused provenance within the replay window")
        finally:
            self.close()

    def close(self):
        self._groups.close()

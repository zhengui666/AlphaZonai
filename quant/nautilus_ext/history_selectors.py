"""Select published roster inputs without changing the semantics of execution."""

L2_INPUTS = frozenset(("OrderBookDelta", "TradeTick"))


def roster_kinds(kinds, ordered=False):
    kinds = frozenset(kinds)
    if ordered:
        if kinds != L2_INPUTS:
            raise ValueError("Ordered history needs native deltas and trades only")
        return L2_INPUTS
    if kinds == {"TradeTick"}:
        return kinds
    return frozenset(("QuoteTick",))


def validate_ordered_profile(profile, data, kinds):
    run = profile["run"]
    engine = run.get("engine", {})
    settings = engine.get("data_engine", {})
    venues = run["venues"]
    if (profile.get("stream_by_day") is True or profile.get("opening_snapshot") is True
            or type(run.get("chunk_size")) is not int or not 1 <= run["chunk_size"] <= 65_536
            or engine.get("catalogs") or settings.get("emit_quotes_from_book")
            or settings.get("emit_quotes_from_book_depths")
            or len(venues) != 1 or venues[0].get("book_type") != "L2_MBP"
            or venues[0].get("trade_execution", True) or venues[0].get("bar_execution", True)
            or any(not (d.get("instrument_id") or d.get("instrument_ids")) for d in data)
            or any(not d.get("instrument_id") or d.get("instrument_ids")
                   for d in data if d["data_cls"].split(":")[-1] == "OrderBookDelta")):
        raise ValueError("Ordered history needs a streamed no-execution L2 profile")
    return roster_kinds(kinds, ordered=True)


def distinct_session_releases(rows, start=None, end=None):
    sessions = {}
    for row in rows:
        at = int(row["at_ns"])
        if (start is None or at >= start) and (end is None or at <= end):
            if not at < int(row["open_ns"]) < int(row["close_ns"]) or at in sessions:
                raise ValueError("Expected distinct pre-open session releases")
            sessions[at] = row
    return sessions

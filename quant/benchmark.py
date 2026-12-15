"""Factor comparisons on one immutable snapshot. Factor code runs only in score_frame's sandbox."""
from decimal import Decimal
from hashlib import sha256
import json

import numpy as np
import pandas as pd
import pyarrow as pa

from rank_stats import (DAY, MINUTE, daily_rank_terms, daily_residuals, decision_terms, equal_assets, groups,
                        shifted_ns, streams, typical_step_ns)
from score import MIN_PAIRS, QUOTE_RETURN, _correlations, ambiguous_streams, decision_rows, grouped_scores, observation_price
from score_cache import label_file


MINIMUM_RANK_IC_GAIN = 1e-6
DECISION_KEYS = ["ts", "instrument"]


def market_control(mode, source, units, target_field=None, *, panel_sizes=False):
    """Compare against a simple observable mechanism on its own eligible rows."""
    source = source.removeprefix("nautilus_trader.model.data:")
    if source == "QuoteTick" or panel_sizes:
        bid, ask = ("quote_bid_size", "quote_ask_size") if panel_sizes else ("bid_size", "ask_size")
        if units.get(bid) != units.get(ask):
            return
        required = [bid, ask]
        fields = [] if panel_sizes else required
        key, name = "displayed-imbalance", "Displayed size imbalance"
        formula = f"({bid} - {ask}) / ({bid} + {ask})"
        code = (f"    total = df.{bid} + df.{ask}\n"
                "    skip = total <= 0\n"
                f"    value = (df.{bid} - df.{ask}) / total.where(~skip)\n"
                "    return pd.DataFrame({'factor': value, 'abstain': skip})\n")
    elif mode == "time_series" and source == "Bar" and target_field == "close":
        fields = required = ["open", "close"]
        key, name = "bar-return", "Open-to-close return"
        formula = "close / open - 1"
        code = "    return df.close / df['open'].where(df['open'] != 0) - 1\n"
    elif mode == "cross_sectional" and source in ("Bar", "TradeTick"):
        field = "close" if source == "Bar" else "price"
        fields, required = [field], [field, "quote_mid"]
        key, name = "price-mid-gap", "Native price relative to midpoint"
        formula = f"{field} / quote_mid - 1"
        code = f"    return df.{field} / df.quote_mid - 1\n"
    else:
        return
    return {"kind": "control", "id": f"control:{key}", "name": name, "formula": formula,
            "inputs": {"fields": fields}, "requiredData": required,
            "version": "2", "code": "def factor(df):\n" + code, "diagnostic": True}


def controls(mode, target_field, return_lag=None, diagnostics=()):
    field = "quote_mid" if mode == "cross_sectional" else target_field
    inputs = {"fields": [field]} if field and mode != "cross_sectional" else {}
    common = {"kind": "control", "version": "2", "inputs": inputs, "requiredData": [field] if field else []}
    if not field:
        common["unavailable"] = "No native price field was selected for the return label."
    price = f"df[{field!r}]"
    level = {"id": "control:price-level", "name": "Current price", "formula": f"current {field}",
             "code": f"def factor(df):\n    return {price}\n", **common}

    def trailing(lag):
        return {"id": "control:one-step-return" if lag == 1 else f"control:trailing-return:{lag}",
                "name": "One-step return" if lag == 1 else "Fixed trailing return",
                "formula": f"{field} / {field} lagged by {lag} observations - 1",
                "code": f"def factor(df):\n    price = {price}\n"
                        f"    previous = lag(price, {lag})\n"
                        f"    warmup = cumsum(1) <= {lag}\n"
                        "    value = (price / previous.where(previous != 0) - 1).where(~warmup)\n"
                        "    return pd.DataFrame({'factor': value, 'abstain': warmup})\n", **common}

    standard = [level, trailing(1)]
    if return_lag is not None:
        if type(return_lag) is not int or not 2 <= return_lag <= 256:
            raise ValueError("fixedReturnControlLag must be an integer in [2, 256]")
        standard.append(trailing(return_lag))
    standard.extend(diagnostics)
    for entry in standard:
        entry["definitionDigest"] = sha256(entry["code"].encode()).hexdigest()
    return standard


def _panel_labels(labels):
    # Delayed targets must still align after filtering one of several rows for a vote.
    if not labels.index.is_unique:
        labels = labels.reset_index(drop=True)
    return labels, labels.duplicated(DECISION_KEYS).any()


def delayed_target(labels, config):
    """Move the start and end of the return by one exact observation interval."""
    target = labels.target
    if config["evaluationMode"] == "cross_sectional":
        if config.get("labelClockNs") is not None:
            return None  # Scheduled releases have no fixed decision interval.
        delay = config.get("decisionIntervalSeconds", 60) * 1_000_000_000
        labels, repeated = _panel_labels(labels)
        if repeated:
            target = labels.groupby(DECISION_KEYS, sort=False).target.transform("mean")
    else:
        delay = labels.attrs.get("typicalStepNs") or typical_step_ns(labels)
        if delay is None:
            return None
    return delay / MINUTE, shifted_ns(labels, target, delay)


def _marks(means):
    return {col: float(means[col].mean()) if len(means) else None for col in means}


def _midpoint_gains(priced):
    """Compare positive midpoint moves with crossing both sides on the same complete decisions."""
    gains = priced.loc[priced.meanMidpoint > 0, ["meanMidpoint", "meanAskToBid"]]
    paid = gains.meanAskToBid
    return {"count": len(gains), "positive": int((paid > 0).sum()), "flat": int((paid == 0).sum()),
            "negative": int((paid < 0).sum()), **_marks(gains)}


def _side_moves(books):
    """Classify one actual book per selected name. Never average prices across tied leaders."""
    complete = books.dropna()
    opened = complete.loc[(complete.entryBid < complete.entryAsk) & (complete.exitBid < complete.exitAsk)]
    counts = dict(bidNotUp=0, offerNotUp=0, bothUpShort=0, flat=0, positive=0)
    for bid, ask, end_bid, end_ask in opened.itertuples(index=False, name=None):
        # Equal decimal midpoints can otherwise differ by a floating point unit.
        if Decimal(str(end_bid)) + Decimal(str(end_ask)) <= Decimal(str(bid)) + Decimal(str(ask)):
            continue
        if end_bid <= bid:
            counts["bidNotUp"] += 1
        elif end_ask <= ask:
            counts["offerNotUp"] += 1
        elif end_bid < ask:
            counts["bothUpShort"] += 1
        else:
            counts["flat" if end_bid == ask else "positive"] += 1
    losses = counts["bidNotUp"] + counts["offerNotUp"] + counts["bothUpShort"]
    return dict(decisions=len(books), missing=len(books)-len(complete), locked=len(complete)-len(opened),
                measured=len(opened), midpointGains=sum(counts.values()), **counts,
                bidNotUpLossShare=counts["bidNotUp"] / losses if losses else None,
                meanAskToBid=float((opened.exitBid / opened.entryAsk - 1).mean()) if len(opened) else None)


def _side_comparison(first, other):
    def unlocked(q):
        return (q.entryBid < q.entryAsk) & (q.exitBid < q.exitAsk)
    common = first.index[unlocked(first) & unlocked(other.reindex(first.index))]
    return dict(other=_side_moves(other), pairedFirst=_side_moves(first.loc[common]),
                pairedOther=_side_moves(other.loc[common]))


def _first_side_moves(rows, chosen, later_entry):
    fields = ["entryBid", "entryAsk", "exitBid", "exitAsk"]
    first = rows.loc[chosen].set_index("ts")[fields]
    result = _side_moves(first)
    peers = rows.loc[rows.ts.isin(first.index) & ~rows.index.isin(chosen)]
    second = peers.loc[peers.score == peers.groupby("ts").score.transform("max")].set_index("ts")
    tied = second.index.duplicated(keep=False)
    result["nextTier"] = dict(tied=len(second.index[tied].unique()), absent=len(first)-second.index.nunique(),
                              **_side_comparison(first, second.loc[~tied, fields]))
    if later_entry:
        delay, marks = later_entry
        later = marks.loc[chosen].set_index("ts")
        delayed = first.assign(entryBid=later.entryBid, entryAsk=later.entryAsk)
        result["later"] = dict(delaySeconds=delay, **_side_comparison(first, delayed))
    return result


def _audit_legs(entry_bid, entry_ask, exit_bid, exit_ask):
    mid = (entry_bid + entry_ask) / 2
    end = (exit_bid + exit_ask) / 2
    return pd.DataFrame({
        "meanMidpoint": end / mid - 1, "meanAskToBid": exit_bid / entry_ask - 1,
        "meanMidpointMove": (end - mid) / entry_ask,
        "meanEntryCost": (entry_ask - mid) / entry_ask, "meanExitCost": (end - exit_bid) / entry_ask,
    })


def _bar_quote_audit(chosen, delay):
    """Price only the names selected on the scheduled panel, even when their bar is missing."""
    chosen = chosen.set_index("ts")
    marks = _audit_legs(chosen.entryBid, chosen.entryAsk, chosen.exitBid, chosen.exitAsk)
    entry = marks.meanEntryCost.dropna()
    priced = marks.dropna()
    paired = priced[["meanMidpoint", "meanAskToBid"]].assign(meanBar=chosen.target).dropna()
    summary = {"decisions": len(chosen), "entries": len(entry), "measured": len(priced), **_marks(priced),
               "midpointGains": _midpoint_gains(priced),
               "meanEntryCostAll": float(entry.mean()) if len(entry) else None,
               "matched": {"measured": len(paired), **_marks(paired)}, "byDate": _leader_dates(marks, "meanAskToBid")}
    if delay:
        later = _audit_legs(chosen.laterEntryBid, chosen.laterEntryAsk, chosen.exitBid, chosen.exitAsk)
        later = later.where(chosen.laterExitValid, axis=0)
        # Entry-price drift needs both entries but no exit. Do not condition on the ability to close.
        changes = _audit_legs(chosen.entryBid, chosen.entryAsk, chosen.laterEntryBid, chosen.laterEntryAsk).dropna()
        pair = summary["sameExitLaterEntry"] = {
            "delaySeconds": delay, "entries": int(chosen.laterEntryAsk.count()), "pairedEntries": len(changes),
            **paired_leaders(marks, later),
        }
        if len(changes):
            drift = changes.meanMidpointMove
            spread = changes.meanExitCost - changes.meanEntryCost
            pair.update(meanMidpointDrift=float(drift.mean()), meanHalfSpreadChange=float(spread.mean()),
                        meanAskChange=float((drift + spread).mean()))
    return summary, marks


def _leader_dates(selected, field):
    """Give each UTC decision date one vote. Keep every selected clock on that date."""
    groups = selected[field].groupby(selected.index // DAY)
    daily = groups.mean()[groups.count() == groups.size()]
    result = {"field": field, "dates": groups.ngroups, "complete": len(daily)}
    if len(daily):
        result.update(mean=float(daily.mean()), median=float(daily.median()), positive=int((daily > 0).sum()),
                      flat=int((daily == 0).sum()), minimum=float(daily.min()), maximum=float(daily.max()))
    if len(daily) > 1:
        result["meanWithoutBest"] = float(daily.drop(daily.idxmax()).mean())
    return result


def _midpoint_field(labels):
    return "midpointTarget" if "midpointTarget" in labels else "target"


def _later_entry_marks(labels, book, delay_seconds):
    """Reprice the original exit from the very next decision, privately in the benchmark."""
    # decision_frames emits one fresh book per instrument and clock in time order.
    # Shift integer row positions so missing quotes never round nanosecond timestamps.
    positions = pd.Series(np.arange(len(labels)), index=labels.index)
    following = positions.groupby(labels.instrument, sort=False).shift(-1, fill_value=-1).to_numpy()
    ts = labels.ts.to_numpy()
    later = ts + delay_seconds * 1_000_000_000
    receipt = book.quote_ts.to_numpy()[following]
    available = (following >= 0) & (ts[following] == later) & (receipt > ts) & (receipt <= later)
    valid = available & (labels.targetTs.to_numpy() > later)
    marks = {"ts": ts}
    for target, field in ((_midpoint_field(labels), "quote_mid"), ("askToBidTarget", "quote_ask")):
        entry = book[field].to_numpy()
        if "exitBid" in labels:
            terminal = labels.exitBid.to_numpy()
            if field == "quote_mid":
                terminal = terminal / 2 + labels.exitAsk.to_numpy() / 2
        else:
            terminal = (1 + labels[target].to_numpy()) * entry
        move = terminal / entry[following] - 1
        move[~valid] = np.nan
        marks[target] = move
    # Keep entry changes observable even if no fresh terminal quote arrives.
    ask, mid = book.quote_ask.to_numpy(), book.quote_mid.to_numpy()
    if "entryBid" in labels:
        marks["entryBid"] = np.where(valid, book.quote_bid.to_numpy()[following], np.nan)
        marks["entryAsk"] = np.where(valid, ask[following], np.nan)
    marks["askChange"] = np.where(available, (ask[following] - ask) / ask, np.nan)
    marks["midpointDrift"] = np.where(available, (mid[following] - mid) / ask, np.nan)
    marks["entryLocked"] = available & (ask[following] == mid[following])
    if "targetLocked" in labels:
        marks["exitLocked"] = labels.targetLocked.to_numpy()
    return pd.DataFrame(marks, index=labels.index, copy=False)


def _first_entry(first, later, tickets, delay):
    entries = tickets.set_index("ts")
    priced = entries.askChange.notna()
    paired = later.loc[first.index]
    observed = paired.dropna().index
    missing = first.loc[~priced]
    result = {"delaySeconds": delay, **paired_leaders(first, paired),
              "entries": int(priced.sum()), "lockedEntries": int(entries.entryLocked.sum()),
              "withoutLaterEntry": {"decisions": len(missing), "measured": len(missing.dropna()),
                                    **_marks(missing.dropna())}}
    for t in first.index.difference(observed):
        exit_known = first.loc[t].notna().all()
        reason = ("exit_not_newer" if exit_known else "exit") if priced.at[t] else ("entry" if exit_known else "both")
        result.setdefault("unpricedByDate", {})[str(pd.Timestamp(t, unit="ns").date())] = reason
    if "exitLocked" in entries:
        result["lockedExits"] = int(entries.exitLocked.sum())
    if priced.any():
        changes = entries.loc[priced]
        result.update(meanAskChange=float(changes.askChange.mean()),
                      meanMidpointDrift=float(changes.midpointDrift.mean()),
                      meanHalfSpreadChange=float((changes.askChange - changes.midpointDrift).mean()))
    if len(observed):
        delta = entries.loc[observed, "askChange"]
        result.update(pairedAskChange=float(delta.mean()),
                      meanLaterOnInitialAsk=float((first.loc[observed, "meanAskToBid"] - delta).mean()))
    return result


def top_long_marks(labels, signals, direction, later_entry=None, audit_delay=None, *, trace=False):
    """Select before observing outcomes. Never replace a missing winner with a runner-up."""
    quote = "askToBidTarget" in labels
    if quote:
        midpoint = _midpoint_field(labels)
        fields = {midpoint: "meanMidpoint", "askToBidTarget": "meanAskToBid"}
    elif "gapTarget" in labels:
        fields = {"target": "meanOpenToClose", "gapTarget": "meanGap", "closeToCloseTarget": "meanCloseToClose"}
    else:
        fields = {"target": "meanCloseToClose"}
    valid = np.isfinite(signals.factor.to_numpy())
    if "inputEligible" in signals:
        valid &= signals.inputEligible.to_numpy()
    if "abstain" in signals:
        valid &= ~signals.abstain.to_numpy()
    rows = labels.loc[valid].assign(score=direction * signals.factor.to_numpy()[valid])
    rows = decision_rows(rows, ["score", "entryCost"] if "entryCost" in rows else ["score"])
    scores = rows.groupby("ts").score
    best, worst = scores.transform("max"), scores.transform("min")
    eligible = (scores.transform("size") >= MIN_PAIRS) & (best > worst)

    def outcomes(mask, source=rows):
        group = source.loc[mask, ["ts", *fields]].groupby("ts")
        complete = group.count().eq(group.size(), axis=0).all(axis=1)
        return group.mean().rename(columns=fields).where(complete, axis=0)

    # Keep the original leader result even when a peer's exit is unknown.
    highest = rows.score == best
    winners = eligible & highest
    del scores, best
    if quote:
        # Exclude the entire first tier before selecting the next distinct score.
        second = rows.score.mask(winners).groupby(rows.ts, sort=False).transform("max")
        runners = eligible & (rows.score == second)
        del second
    selected = outcomes(winners)
    # Select on scores alone. A missing exit must not move entry to a later clock.
    leaders = rows.loc[winners, ["ts", "score"]]
    tied = leaders.ts.duplicated(keep=False)
    qualifying = leaders.ts[~tied & (leaders.score > 0)]
    tickets = qualifying.groupby(qualifying // DAY).idxmin()
    first = selected.loc[qualifying.loc[tickets]]
    first_priced = first.dropna()
    top = selected.dropna()
    pool = outcomes(eligible).dropna()
    matched = {"measured": len(pool)}
    if len(pool):
        leaders = top.loc[pool.index]
        bottom = outcomes(eligible & (rows.score == worst)).loc[pool.index]
        matched.update(top=_marks(leaders), bottom=_marks(bottom), equalWeight=_marks(pool),
                       topExcess=_marks(leaders - pool))
    result = {"decisions": len(selected), "measured": len(top), **_marks(top),
              "tiedDecisions": len(selected) - int((~tied).sum()),
              "firstSinglePositive": {"decisions": len(first), "measured": len(first_priced), **_marks(first_priced)},
              "byDate": _leader_dates(selected, fields["askToBidTarget" if quote else "target"]),
              "matchedUniverse": matched}
    # A single-name choice need not be positive or form a five-name rank panel.
    clocks = rows.ts[highest]
    unique = clocks[~clocks.duplicated(keep=False)]
    chosen = unique.groupby(unique // DAY).idxmin()
    booked = outcomes(chosen)
    observed = booked.dropna()
    ticket = result["firstUnique"] = {
        "decisions": len(booked), "measured": len(observed), **_marks(observed),
        "belowRankMinimum": int((~eligible.loc[chosen]).sum()),
        "byDate": _leader_dates(booked, result["byDate"]["field"]),
    }
    if trace:
        # Keep the original choice even without an exit. A tie need not last all day.
        picks = rows.loc[chosen, ["ts", "instrument"]]
        ticket["instrumentsByTs"] = {str(t): str(i) for t, i in picks.itertuples(index=False, name=None)}
        counts = clocks.value_counts(sort=False)
        ties = counts[counts > 1].sort_index()
        first_ties = ties[~(ties.index // DAY).duplicated()]
        ticket["firstTiesByTs"] = {str(t): int(n) for t, n in first_ties.items()}
    audit = None
    if quote:
        result["midpointGains"] = _midpoint_gains(top)
        ticket["midpointGains"] = _midpoint_gains(observed)
        if trace and "entryBid" in rows and "exitBid" in rows:
            ticket["sideMoves"] = _first_side_moves(rows, chosen, later_entry)
        if "entryCost" in rows:
            # Share the Bar audit's clock alignment, including sparse first choices.
            audit = booked.assign(meanEntryCost=rows.loc[chosen].set_index("ts").entryCost)
            audit["meanMidpointMove"] = audit.meanMidpoint * (1 - audit.meanEntryCost)
            audit["meanExitCost"] = audit.meanMidpointMove - audit.meanEntryCost - audit.meanAskToBid
            if len(audit):
                costs = audit.loc[observed.index, ["meanEntryCost", "meanMidpointMove", "meanExitCost"]]
                ticket["onEntryAsk"] = {"meanEntryCostAll": float(audit.meanEntryCost.mean()), **_marks(costs)}
        adjacent = outcomes(runners)
        pair = result["topVsNext"] = paired_leaders(selected, adjacent)
        pair["referenceMeasured"] = len(adjacent.dropna())
        if later_entry is not None:
            delay, marks = later_entry
            later = outcomes(rows.index[winners], marks)
            result["sameExitLaterEntry"] = {"delaySeconds": delay, **paired_leaders(selected, later)}
            result["firstSinglePositive"]["sameExitLaterEntry"] = _first_entry(first, later, marks.loc[tickets], delay)
            ticket["sameExitLaterEntry"] = _first_entry(booked, outcomes(chosen, marks), marks.loc[chosen], delay)
    else:
        if "entryAsk" in rows:
            ticket["quoteAudit"], audit = _bar_quote_audit(rows.loc[chosen], audit_delay)
        positive = selected.loc[rows.ts[winners & (rows.score > 0)].unique()]
        priced = positive.dropna()
        result["positiveLeaders"] = {"decisions": len(positive), "measured": len(priced), **_marks(priced)}
    if quote and "entryCost" in rows and len(selected):
        # Express all legs per dollar at the initial ask, before averaging tied leaders.
        entries = rows.loc[winners, ["ts", "entryCost", midpoint]]
        move = entries[midpoint] * (1 - entries.entryCost)
        legs = entries.assign(move=move).groupby("ts")[["entryCost", "move"]].mean()
        costs = result["onEntryAsk"] = {"meanEntryCostAll": float(legs.entryCost.mean())}
        # Entry costs are known on every decision, including clocks with missing exits.
        next_cost = rows.loc[runners, ["ts", "entryCost"]].groupby("ts").entryCost.mean()
        pair["candidate"]["meanEntryCostAll"] = costs["meanEntryCostAll"]
        pair["reference"]["meanEntryCostAll"] = float(next_cost.mean())
        pair["difference"]["meanEntryCostAll"] = float((legs.entryCost - next_cost).mean())
        if len(top):
            entry, gross = legs.loc[top.index].mean()
            costs.update(meanMidpointMove=float(gross), meanEntryCost=float(entry),
                         meanExitCost=float(gross - entry - result["meanAskToBid"]))
    return result, selected, audit, booked if trace and not quote else None


def paired_leaders(candidate, reference):
    """Keep each original selection intact, including incomplete tied exits."""
    left, right = candidate.align(reference, join="inner", axis=0)
    complete = left.notna().all(axis=1) & right.notna().all(axis=1)
    a, b = left.loc[complete], right.loc[complete]
    result = {"decisions": len(left), "measured": len(a), "candidate": _marks(a),
              "reference": _marks(b), "difference": _marks(a - b)}
    # A timing rule can keep the same leaders on every shared clock.
    for key, frame in (("candidateOnly", candidate), ("referenceOnly", reference)):
        if len(frame) > len(left):
            exclusive = frame.loc[~frame.index.isin(left.index)]
            priced = exclusive.dropna()
            result[key] = {"decisions": len(exclusive), "measured": len(priced), **_marks(priced)}
    return result


def stability_metrics(frame, columns, directions, panel, delayed, scores, residuals):
    """Compare all required references on the same supported observations."""
    candidate, *references = columns
    if not directions.get(candidate):
        return {}
    days = residuals.index
    clock = frame.groupby(frame.ts // DAY)
    end = clock.targetTs.max() if "targetTs" in frame else clock.ts.max() + frame.attrs.get("horizonNs", 0)
    overlap = (end.loc[days[:-1]].to_numpy() > clock.ts.min().loc[days[1:]].to_numpy()).any()
    alternatives = {}
    if delayed is not None:
        alternatives["delayed"] = delayed[1]
    if "midpointTarget" in frame:
        alternatives["midpoint"] = frame.midpointTarget
    elif panel and "askToBidTarget" in frame:
        alternatives["askToBid"] = frame.askToBidTarget
    matched = {}
    for name, target in alternatives.items():
        values = frame[["target", *columns.values()]]
        pairs = {col: (col, "target") for col in columns.values()}
        paired = {**pairs, **{col + "_alt": (col, "alt") for col in columns.values()}}
        stats = groups(values.assign(alt=target), frame.ts if panel else streams(frame), paired)
        if len(stats):
            matched[name] = (len(stats), stats.mean() if panel else equal_assets(stats))
    result = {}
    a, sign = columns[candidate], directions[candidate]
    for reference in references:
        if not directions.get(reference):
            continue
        b, other = columns[reference], directions[reference]
        gain = sign * scores[candidate]["rank_ic"] - other * scores[reference]["rank_ic"]
        item = {"days": len(days), "meanGain": float(gain)}
        if len(days) > 1:
            errors = sign * residuals[candidate] - other * residuals[reference]
            item["standardError"] = float(np.sqrt(len(days) / (len(days) - 1) * errors.dot(errors)))
        if overlap:
            item["overlappingDays"] = True
        for name, (count, ranks) in matched.items():
            item[name] = {"groups": count,
                          "currentCandidate": float(sign * ranks[a]), "currentReference": float(other * ranks[b]),
                          "candidate": float(sign * ranks[a + "_alt"]), "reference": float(other * ranks[b + "_alt"])}
            if name == "delayed":
                item[name]["minutes"] = delayed[0]
        result[reference] = item
    return result


def common_scores(labels, signals, mode, scoring_rows, abstentions=None, eligibility=None, *, on_common=None):
    """Retain native row positions, including repeated (ts, instrument) events."""
    panel = mode == "cross_sectional"
    repeated = False
    if panel:
        labels, repeated = _panel_labels(labels)
    ids = list(signals)
    columns = [f"signal_{i}" for i in range(len(ids))]
    labeled_mask = (labels.instrument.notna() & labels.target.notna()).to_numpy()
    paired = labeled_mask.copy()
    labeled = int(paired.sum())
    for key in ids:
        if eligibility and key in eligibility:
            paired &= eligibility[key]
    available = int(paired.sum())
    for key in ids:
        if abstentions and key in abstentions:
            paired &= ~abstentions[key]
    expected = int(paired.sum())
    for values in signals.values():
        paired &= np.isfinite(values)
    frame = labels.loc[paired].copy()
    for column, values in zip(columns, signals.values()):
        frame[column] = values[paired]
    coverage = {"factorIds": ids, "scoringRows": scoring_rows, "labeledRows": labeled,
                "inputUnavailable": labeled - available, "eligibleRows": available, "abstained": available - expected,
                "abstentionRate": (available - expected) / available if available else None,
                "expectedRows": expected, "outputMissing": expected - len(frame), "pairedRows": len(frame)}
    same = np.ones(len(ids), dtype=bool)
    reversed_order = np.ones(len(ids), dtype=bool)

    correlations = {}
    supported = []
    terms = {}
    if repeated:
        frame = decision_rows(frame, columns)

    def check_ranks(group, ranked):
        ranks = ranked[:, :-1]
        # Copies, scale/offset changes and monotone transforms keep ranks. A
        # pure sign change reverses all ranks, including average ranks at ties.
        first = ranks[:, :1]
        same[:] &= (ranks == first).all(axis=0)
        if panel:
            size, rho, by_day = decision_terms(group, ranked)
            correlations.setdefault(None, []).extend(rho)
            unit = None
        else:
            size = len(group)
            unit = group.instrument.iat[0]
            correlations.setdefault(unit, []).append(_correlations(np.roll(ranks, -1, axis=1)))
        reversed_order[:] &= (ranks == size + 1 - first).all(axis=0)
        if on_common:
            supported.append(group.index)
            terms.setdefault(unit, []).append(by_day if panel else daily_rank_terms(group, ranked))

    result = grouped_scores(frame, coverage, mode, columns, on_group=check_ranks)
    coverage["scoredRows"] = coverage.get("supportedSamples", coverage["samples"]) if "selectionScores" in result else 0
    if "supportedDirections" in result:
        coverage["supportedDirections"] = {key: result["supportedDirections"][col] for key, col in zip(ids, columns)}
    scores = {key: result["selectionScores"][column] for key, column in zip(ids, columns)} if "selectionScores" in result else {}
    if scores and len(ids) > 1:
        rho = np.mean([np.mean(rows, axis=0) for rows in correlations.values()], axis=0)

        def emitted(key):
            rows = labeled_mask & np.isfinite(signals[key])
            if eligibility and key in eligibility:
                rows &= eligibility[key]
            if abstentions and key in abstentions:
                rows &= ~abstentions[key]
            return rows

        candidate = emitted(ids[0])
        similarity = {}
        for key, correlation in zip(ids[1:], rho):
            union = candidate | emitted(key)
            count = len(labels.loc[union, DECISION_KEYS].drop_duplicates()) if repeated else int(union.sum())
            overlap = coverage["scoredRows"] / count
            similarity[key] = {"rankCorrelation": float(np.clip(correlation, -1, 1)), "overlap": overlap,
                               "highSimilarity": bool(abs(correlation) >= .95 and overlap >= .8)}
        coverage["similarity"] = similarity
        if on_common:
            if coverage["scoredRows"] != len(frame):
                frame = frame.loc[np.concatenate(supported)]
            totals = np.array([scores[key]["rank_ic"] for key in ids])
            residuals = daily_residuals(terms, totals, panel).set_axis(ids, axis=1)
            on_common(frame, dict(zip(ids, columns)), scores, residuals)
    copied = {key: bool(a or b) for key, a, b in zip(ids, same, reversed_order)} if scores else {}
    return coverage, scores, copied, result.get("failure")


def compare_snapshot(data, config, score_frame, score_batch=None):
    mode = config["evaluationMode"]
    max_nan = config["nanLimit"]
    directions = config.get("directions", {})

    def parents(entry):
        return entry.get("parentIds") or ([entry["parentId"]] if entry.get("parentId") else [])

    factor_ids = [entry["id"] for entry in config["factors"]]
    if len(factor_ids) != len(set(factor_ids)) or any(i.startswith("control:") for i in factor_ids):
        raise ValueError("Duplicate or reserved benchmark factor identity")
    candidates = [entry for entry in config["factors"] if entry["kind"] == "candidate"]
    required = {parent for candidate in candidates for parent in parents(candidate)}
    all_references = config.get("benchmarkComparisons") == "all"
    references = [entry for entry in config["factors"] if entry["kind"] == "baseline" and (all_references or entry["id"] in required)]
    lag = config.get("fixedReturnControlLag")
    if config.get("benchmarkPhase") == "evaluation" and lag is None:
        # An evaluation can inherit a configured trailing control from the source discovery.
        lag = next((int(key.rsplit(":", 1)[1]) for key in directions if key.startswith("control:trailing-return:")), None)
    source, units = config.get("dataClass", ""), config.get("fieldUnits", {})
    target_field = config.get("targetField")
    price_field = observation_price(target_field)
    # Scheduled Bar panels use native-price controls, still scored across instruments.
    quote_panel = mode == "cross_sectional" and config.get("labelClockNs") is None
    control_mode = "cross_sectional" if quote_panel else "time_series"
    diagnostics = [market_control(control_mode, source, units, price_field)]
    if quote_panel and source.removeprefix("nautilus_trader.model.data:") in ("Bar", "TradeTick"):
        diagnostics.append(market_control(mode, source, units, panel_sizes=True))
    retest = config.get("benchmarkPhase") == "evaluation"
    simple = controls(control_mode, price_field, lag,
                      [d for d in diagnostics if d and (not retest or d["id"] in directions)])
    references.extend(simple)

    # Score ready definitions before loading the full matched-support labels. In
    # particular, the confirmation cache is empty on the first shortlisted group.
    failures = {}
    ready = []
    for entry in [*references, *candidates]:
        key = entry["id"]
        if entry.get("unavailable"):
            failures[key] = {"failure": entry.get("failure", "BASELINE_UNAVAILABLE"), "detail": entry["unavailable"]}
            if "coverage" in entry:
                failures[key]["coverage"] = entry["coverage"]
        elif entry.get("evaluationMode") and entry["evaluationMode"] != mode:
            failures[key] = {"failure": "EVALUATION_MODE_MISMATCH", "detail": "The original definition uses another scoring mode."}
        elif config.get("benchmarkPhase") == "confirmation" and directions.get(key, entry.get("direction")) not in (1, -1):
            failures[key] = {"failure": "MISSING_DISCOVERY_DIRECTION", "detail": "No signal direction was recorded on discovery."}
        elif mode == "time_series" and score_batch is not None:
            ready.append(entry)

    for start in range(0, len(ready), 24):
        group = ready[start:start + 24]
        batch = [{"id": str(i), "code": entry.get("code"), "inputs": entry.get("inputs"),
                  "evaluationMode": mode, "nanLimit": max_nan, "horizon": config.get("horizon")}
                 for i, entry in enumerate(group)]
        # The comparison bridge holds one CPU reservation. Aligned outputs go
        # through the same cache consumed by the row-by-row comparison below.
        results = score_batch(data, {"candidates": batch, "workers": 1})["results"]
        for i, entry in enumerate(group):
            result = results[str(i)]
            if "failure" in result:
                failures[entry["id"]] = result

    filename = label_file(mode)
    labels = pd.read_parquet(data / filename)
    prefix = int(labels.pop("warmup").sum()) if "warmup" in labels else 0
    if prefix:
        labels = labels.iloc[prefix:].reset_index(drop=True)
    if config.get("horizon"):
        labels.attrs.setdefault("horizonNs", config["horizon"] * MINUTE)
    later_entry = None
    if quote_panel and "askToBidTarget" in labels and len(labels):
        delay = config.get("decisionIntervalSeconds", 60)
        compare_entry = "targetTs" in labels and 0 < delay * 1_000_000_000 < labels.attrs.get("horizonNs", 0)
        columns = ["quote_ask", "quote_mid"] + (["quote_ts"] if compare_entry else [])
        if retest and "exitBid" in labels:
            columns.append("quote_bid")
        book = pd.read_parquet(data / "decisions.parquet", columns=columns)
        if "quote_bid" in book:
            labels["entryBid"], labels["entryAsk"] = book.quote_bid, book.quote_ask
        labels["entryCost"] = (book.quote_ask - book.quote_mid) / book.quote_ask
        if compare_entry:
            later_entry = delay, _later_entry_marks(labels, book, delay)
        del book
    labeled = labels.loc[labels.instrument.notna() & labels.target.notna(), ["ts", "instrument"]]
    scoring_rows = len(labeled)
    scope = {k: config[k] for k in ("snapshotId", "benchmarkWindow", "horizon", "decisionIntervalSeconds",
                                    "maxQuoteAgeSeconds", "maxLabelAgeSeconds", "warmupSeconds", "labelClockNs",
                                    "decisionRoster") if k in config}
    if quote_panel and target_field != QUOTE_RETURN:
        target_field = "quote_mid"
    scope.update(evaluationMode=mode, targetField=target_field,
                 observations=len(labels), scoringRows=scoring_rows, labeledRows=len(labeled),
                 instruments=labeled.instrument.nunique(), firstTsNs=str(labeled.ts.min()) if len(labeled) else None,
                 lastTsNs=str(labeled.ts.max()) if len(labeled) else None,
                 primaryMetric="rank_ic", minimumGain=MINIMUM_RANK_IC_GAIN, nanLimit=max_nan)
    if scope["instruments"] <= 128:
        ids = sorted(str(value) for value in labeled.instrument.unique())
        if sum(map(len, ids)) <= 8192:
            scope["instrumentIds"] = ids
    del labeled
    standalone = {}
    results = {}
    signals = {}
    leaders, audits, tickets = {}, {}, {}
    audit_delay = (config.get("decisionRoster") or {}).get("quoteAudit", {}).get("entryDelaySeconds")
    measure_legs = "topLongQuote" if "askToBidTarget" in labels else None
    scheduled_close = (mode == "cross_sectional" and config.get("labelClockNs") is not None
                       and config.get("maxLabelAgeSeconds") == 0 and config.get("targetField") == "close"
                       and labels.attrs.get("labelClock") == "next_release" and labels.attrs.get("targetField") == "close")
    if (("gapTarget" in labels or scheduled_close) and not ambiguous_streams(labels)
            and not labels.duplicated(DECISION_KEYS).any()):
        measure_legs = "topLongBar"
    abstentions = {}
    eligibility = {}

    def orient(raw, direction):
        if direction not in (1, -1):
            return {"rawScores": raw}
        return {"rawScores": raw, "scores": {k: v * direction if k != "mi" and v is not None else v
                                             for k, v in raw.items()}, "direction": direction}

    def measure(entry):
        key = entry["id"]
        direction = directions.get(key, entry.get("direction"))
        if key in failures:
            result = failures[key]
            frame = None
        else:
            try:
                result, frame = score_frame(data, entry["code"], max_nan, mode, entry.get("inputs"), rows="signals", horizon=config.get("horizon"))
                if prefix and frame is not None:
                    frame = frame.iloc[prefix:].reset_index(drop=True)
            except pa.ArrowException:
                # Native snapshot/cache I/O errors belong to the evaluator.
                raise
            except (TypeError, ValueError, KeyError, OverflowError, RecursionError) as exc:
                # One malformed declaration or unrepresentable output must not
                # erase other factors. Sandbox and worker infrastructure errors
                # propagate through their existing RuntimeError contract.
                result = {"failure": "FACTOR_INPUT", "detail": f"{type(exc).__name__} processing this definition or its declared inputs."}
                frame = None
        if "scores" in result:
            result = result.copy()
            raw = result.pop("scores")
            supported = result.pop("selectionScores", None)
            if supported and direction not in (1, -1) and config.get("benchmarkPhase", "discovery") == "discovery":
                direction = -1 if supported["rank_ic"] < 0 else 1
            result.update(orient(raw, direction))
            if supported:
                result["rawSelectionScores"] = supported
                if "direction" in result:
                    result["selectionScores"] = orient(supported, direction)["scores"]
        row = {k: entry[k] for k in ("id", "kind", "name", "parentId", "parentIds", "diagnostic") if k in entry}
        if entry["kind"] == "control":
            row.update({k: entry[k] for k in ("formula", "code", "inputs", "requiredData", "version", "definitionDigest")})
        elif isinstance(entry.get("code"), str):
            definition = [mode, entry["code"], entry.get("inputs") or {}]
            row["definitionDigest"] = sha256(json.dumps(definition, sort_keys=True).encode()).hexdigest()
        if frame is not None and result.get("direction") and measure_legs:
            row[measure_legs], leaders[key], audits[key], tickets[key] = top_long_marks(
                labels, frame, result["direction"], later_entry, audit_delay, trace=retest and entry["kind"] != "control")
        elif (retest and measure_legs and entry["kind"] != "control"
              and frame is not None and result.get("failure") in
              (None, "INSUFFICIENT_SIGNAL_COVERAGE", "INSUFFICIENT_CROSS_SECTIONS")):
            # A sparse or unsigned selector can still pick a name. Never sign a paired test from this mark.
            field = "rawTopLongQuote" if quote_panel else "rawTopLongBar"
            row[field], _, audits[key], tickets[key] = top_long_marks(labels, frame, 1, later_entry, audit_delay, trace=True)
        standalone[key] = {**row, **result}
        results[key] = result
        if frame is not None and "rawSelectionScores" in result:
            if "inputEligible" in frame and not frame.inputEligible.all():
                eligibility[key] = frame.inputEligible.to_numpy()
            if "abstain" in frame and frame.abstain.any():
                abstentions[key] = frame.abstain.to_numpy()
            signals[key] = frame.factor.to_numpy(dtype=float)

    for reference in references:
        measure(reference)
    delayed = delayed_target(labels, config) if signals and candidates else None
    comparisons = []
    # Shared hypotheses are diagnostics. Do not expand the confirmation shortlist
    # or let a component's coverage change any required parent/control comparison.
    components = {c["id"]: c.get("componentBranchIds", []) for c in candidates} if all_references else {}
    peers = {c["id"]: c for c in candidates}
    last_use = {i: c["id"] for c in candidates for i in [c["id"], *components.get(c["id"], [])]}
    for candidate in candidates:
        key = candidate["id"]
        siblings = components.get(key, [])
        for i in [key, *siblings]:
            if i in peers and i not in results:
                measure(peers[i])
        family = [*parents(candidate), *(control["id"] for control in simple if not control.get("diagnostic"))]
        for parent in parents(candidate):
            if parent in results:
                continue
            comparisons.append({"candidateId": key, "referenceId": parent, "referenceKind": "baseline",
                                "status": "unavailable", "reason": "The parent definition is unavailable in this scoring mode.",
                                "coverage": {"factorIds": [key, parent], "scoringRows": scoring_rows,
                                             "pairedRows": None, "scoredRows": None}})
        # All scoreable members of a derivative's family share one intersection.
        # Keep an unavailable member visible and compare unrelated baselines
        # pairwise so their data requirements cannot erase another comparison.
        family_ids = [rid for rid in family if rid in signals]
        grouped = None
        stability = {}

        def diagnostics(frame, columns, scores, residuals):
            signs = {i: results[i].get("direction") for i in columns}
            stability.update(stability_metrics(frame, columns, signs, mode == "cross_sectional", delayed, scores, residuals))

        extra = [{"id": i, "kind": "component", "diagnostic": True} for i in siblings]
        for reference in [*references, *extra]:
            rid = reference["id"]
            if not all_references and rid not in family and not reference.get("diagnostic"):
                continue
            comparison = {"candidateId": key, "referenceId": rid, "referenceKind": reference["kind"]}
            if key in leaders and rid in leaders:
                # Leaders can share a clock even when Rank IC has no common stocks.
                comparison["candidate"] = {"direction": results[key]["direction"]}
                comparison["reference"] = {"direction": results[rid]["direction"]}
                comparison["pairedLeaders"] = paired_leaders(leaders[key], leaders[rid])
            if tickets.get(key) is not None and tickets.get(rid) is not None:
                # The first choice is economic even when a rank test has too few names.
                comparison["pairedFirstUnique"] = dict(
                    paired_leaders(tickets[key], tickets[rid]),
                    candidateDirection=results[key].get("direction"),
                    referenceDirection=results[rid].get("direction"),
                )
            if audits.get(key) is not None and audits.get(rid) is not None:
                # Align the actual unique winners, even if one rank panel is too thin to sign.
                comparison["pairedQuoteAudit"] = paired_leaders(audits[key], audits[rid])
            if reference.get("diagnostic"):
                comparison["diagnostic"] = True
                if "formula" in reference:
                    comparison["referenceFormula"] = reference["formula"]
            problems = [f"{i}: {results[i]['failure']}. {results[i].get('detail', '')}".rstrip()
                        for i in (key, rid) if "failure" in results.get(i, {})]
            if rid not in results:
                problems.append("The component was not measured in this phase and scoring mode.")
            if key not in signals or rid not in signals:
                comparison.update(status="unavailable", reason=" ".join(problems) or "Insufficient independent time blocks.",
                                  coverage={"factorIds": [key, rid], "scoringRows": scoring_rows,
                                            "pairedRows": None, "scoredRows": None})
                comparisons.append(comparison)
                continue
            if rid in family_ids:
                if grouped is None:
                    grouped = common_scores(labels, {i: signals[i] for i in [key, *family_ids]}, mode, scoring_rows,
                                            abstentions, eligibility, on_common=diagnostics)
                coverage, scores, copied, failure = grouped
            else:
                report = reference.get("diagnostic") or config.get("benchmarkPhase") == "evaluation"
                coverage, scores, copied, failure = common_scores(labels, {key: signals[key], rid: signals[rid]}, mode,
                    scoring_rows, abstentions, eligibility, on_common=diagnostics if report else None)
            if rid in stability:
                comparison["stability"] = stability[rid]
            comparison["coverage"] = coverage
            if failure:
                problems.append(f"{failure}: insufficient common statistical support.")
            if coverage.get("sufficientSupport") is False:
                problems.append("Common signals have insufficient independent time blocks.")
            if "direction" not in results[key] or "direction" not in results[rid]:
                problems.append("A direction was not fixed before evaluation.")
            elif key in coverage.get("supportedDirections", {}) and coverage["supportedDirections"][key] != results[key]["direction"]:
                problems.append("The common observations do not support the candidate's discovery direction across time blocks.")
            if coverage["expectedRows"] and coverage["outputMissing"] / coverage["expectedRows"] > max_nan:
                problems.append("Unexpected missing outputs on eligible, non-abstaining common rows exceed the run's limit.")
            if scores:
                candidate_score = orient(scores[key], results[key].get("direction"))
                reference_score = orient(scores[rid], results[rid].get("direction"))
                # Both scores use exactly the rows described by comparison.coverage.
                comparison.update(candidate=candidate_score, reference=reference_score, recycled=copied[rid])
                if "scores" in candidate_score and "scores" in reference_score:
                    a, b = candidate_score["scores"], reference_score["scores"]
                    delta = {metric: a[metric] - b[metric] if a[metric] is not None and b[metric] is not None else None for metric in a}
                    comparison["delta"] = delta
            if problems:
                comparison.update(status="unavailable", reason=" ".join(problems))
            elif copied[rid]:
                comparison.update(status="recycled", reason="Signal ranks match or reverse the reference on every common scoring group.")
            elif delta["rank_ic"] > MINIMUM_RANK_IC_GAIN:
                comparison["status"] = "better"
            else:
                comparison.update(status="no_gain", reason="The common-support signed Rank IC gain does not exceed the minimum.")
            comparisons.append(comparison)
        for i in [key, *siblings]:
            if last_use[i] == key:
                leaders.pop(i, None)
                audits.pop(i, None)
                tickets.pop(i, None)
                signals.pop(i, None)
                abstentions.pop(i, None)
                eligibility.pop(i, None)
    return {"scope": scope, "standalone": [standalone[f["id"]] for f in [*references, *candidates]], "comparisons": comparisons}

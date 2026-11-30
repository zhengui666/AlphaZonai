"""Factor comparisons on one immutable snapshot. Factor code runs only in score_frame's sandbox."""
import hashlib

import numpy as np
import pandas as pd

from score import grouped_scores


MINIMUM_RANK_IC_GAIN = 1e-6


def controls(mode, target_field):
    field = "quote_mid" if mode == "cross_sectional" else target_field
    inputs = {"fields": [field]} if field and mode != "cross_sectional" else {}
    common = {"kind": "control", "version": "1", "inputs": inputs, "requiredData": [field] if field else []}
    if not field:
        common["unavailable"] = "No native price field was selected for the return label."
    price = f"df[{field!r}]"
    level = {"id": "control:price-level", "name": "Current price", "formula": f"current {field}",
             "code": f"def factor(df):\n    return {price}\n", **common}
    keys = "    keys = [df.index.get_level_values('instrument')]\n"
    if mode != "cross_sectional":
        keys += "    if 'bar_type' in df:\n        keys.append(df['bar_type'])\n"
    momentum = {"id": "control:one-step-return", "name": "One-step return",
                "formula": f"{field} / previous {field} within the same series - 1",
                "code": f"def factor(df):\n    price = {price}\n" + keys +
                        "    previous = price.groupby(keys, sort=False).shift()\n"
                        "    return price / previous.where(previous != 0) - 1\n", **common}
    return [level, momentum]


def common_scores(labels, signals, mode, scoring_rows):
    """Retain native row positions, including repeated (ts, instrument) events."""
    ids = list(signals)
    columns = [f"signal_{i}" for i in range(len(ids))]
    paired = labels.instrument.notna() & labels.target.notna()
    for values in signals.values():
        paired &= np.isfinite(values)
    frame = labels.loc[paired].copy()
    for column, values in zip(columns, signals.values()):
        frame[column] = values[paired]
    coverage = {"factorIds": ids, "scoringRows": scoring_rows, "pairedRows": len(frame)}
    same = np.ones(len(ids), dtype=bool)
    reversed_order = np.ones(len(ids), dtype=bool)
    used_rows = np.zeros(len(labels), dtype=bool)
    decisions = set()

    def check_ranks(group):
        # Copies, scale/offset changes and monotone transforms keep ranks. A
        # pure sign change reverses all ranks, including average ranks at ties.
        ranks = group[columns].rank().to_numpy()
        first = ranks[:, :1]
        same[:] &= (ranks == first).all(axis=0)
        reversed_order[:] &= (ranks == len(group) + 1 - first).all(axis=0)
        if mode == "time_series":
            used_rows[group.index] = True
        else:
            decisions.add(group.ts.iat[0])

    result = grouped_scores(frame, coverage, mode, columns, on_group=check_ranks)
    coverage["scoredRows"] = coverage["samples"]
    if mode != "time_series":
        used_rows = paired & labels.ts.isin(decisions)
    # Positions refer to the stable, sorted label snapshot, including repeated
    # receipt-time keys. Its parquet fingerprint is in the comparison scope.
    coverage["rowMaskSha256"] = hashlib.sha256(np.packbits(used_rows)).hexdigest()
    scores = {key: result["scores"][column] for key, column in zip(ids, columns)} if "scores" in result else {}
    copied = {key: bool(a or b) for key, a, b in zip(ids, same, reversed_order)} if scores else {}
    return coverage, scores, copied, result.get("failure")


def compare_snapshot(data, config, score_frame):
    mode = config.get("evaluationMode")
    max_nan = config["nanLimit"]
    filename = "decision_labels.parquet" if mode == "cross_sectional" else "labels.parquet"
    labels = pd.read_parquet(data / filename).set_index(["ts", "instrument"]).sort_index().reset_index()
    labeled = labels.loc[labels.instrument.notna() & labels.target.notna()]
    scoring_rows = len(labels) if mode is None else len(labeled)
    scope = {k: config[k] for k in ("benchmarkWindow", "horizon", "decisionIntervalSeconds", "maxQuoteAgeSeconds") if k in config}
    scope.update(evaluationMode=mode, targetField="quote_mid" if mode == "cross_sectional" else config.get("targetField"),
                 observations=len(labels), scoringRows=scoring_rows, labeledRows=len(labeled),
                 instruments=labeled.instrument.nunique(), firstTsNs=str(labeled.ts.min()) if len(labeled) else None,
                 lastTsNs=str(labeled.ts.max()) if len(labeled) else None,
                 primaryMetric="rank_ic", minimumGain=MINIMUM_RANK_IC_GAIN, nanLimit=max_nan)
    if "snapshotSha256" in config:
        files = ["features.parquet", filename, *(["decisions.parquet"] if mode == "cross_sectional" else [])]
        scope["snapshotSha256"] = {name: config["snapshotSha256"][name] for name in files if name in config["snapshotSha256"]}
    if scope["instruments"] <= 128:
        ids = sorted(str(value) for value in labeled.instrument.unique())
        if sum(map(len, ids)) <= 8192:
            scope["instrumentIds"] = ids
    standalone = []
    results = {}
    signals = {}

    def measure(entry):
        key = entry["id"]
        if entry.get("unavailable"):
            result = {"failure": entry.get("failure", "BASELINE_UNAVAILABLE"), "detail": entry["unavailable"]}
            if "coverage" in entry:
                result["coverage"] = entry["coverage"]
            frame = None
        elif entry.get("evaluationMode") and entry["evaluationMode"] != mode:
            result = {"failure": "EVALUATION_MODE_MISMATCH", "detail": "The original definition uses another scoring mode."}
            frame = None
        else:
            try:
                result, frame = score_frame(data, entry["code"], max_nan, mode, entry.get("inputs"))
            except (TypeError, ValueError, KeyError, OverflowError, RecursionError) as exc:
                # One malformed declaration or unrepresentable output must not
                # erase other factors. Sandbox and worker infrastructure errors
                # propagate through their existing RuntimeError contract.
                result = {"failure": "FACTOR_INPUT", "detail": f"{type(exc).__name__} processing this definition or its declared inputs."}
                frame = None
        row = {k: entry[k] for k in ("id", "kind", "name", "parentId") if k in entry}
        if entry["kind"] == "control":
            row.update({k: entry[k] for k in ("formula", "code", "inputs", "requiredData", "version")})
        standalone.append({**row, **result})
        results[key] = result
        if frame is not None:
            eligible = frame.get("inputEligible", True)
            if "abstain" in frame:
                eligible = eligible & ~frame.abstain
            signals[key] = np.where(eligible, frame.factor.to_numpy(dtype=float), np.nan)

    references = [entry for entry in config["factors"] if entry["kind"] == "baseline"]
    simple = controls(mode, config.get("targetField"))
    references.extend(simple)
    for reference in references:
        measure(reference)
    comparisons = []
    for candidate in (entry for entry in config["factors"] if entry["kind"] == "candidate"):
        measure(candidate)
        key = candidate["id"]
        parent = candidate.get("parentId")
        family = [parent, *(control["id"] for control in simple)] if parent else []
        if parent and parent not in results:
            comparisons.append({"candidateId": key, "referenceId": parent, "referenceKind": "baseline",
                                "status": "unavailable", "reason": "The parent definition is unavailable in this scoring mode.",
                                "coverage": {"factorIds": [key, parent], "scoringRows": scoring_rows,
                                             "pairedRows": None, "scoredRows": None}})
        # All scoreable members of a derivative's family share one intersection.
        # Keep an unavailable member visible and compare unrelated baselines
        # pairwise so their data requirements cannot erase another comparison.
        family_ids = [rid for rid in family if rid in signals and "scores" in results[rid]]
        grouped = None
        for reference in references:
            rid = reference["id"]
            comparison = {"candidateId": key, "referenceId": rid, "referenceKind": reference["kind"]}
            problems = [f"{i}: {results[i]['failure']}. {results[i].get('detail', '')}".rstrip()
                        for i in (key, rid) if "failure" in results[i]]
            if key not in signals or rid not in signals:
                comparison.update(status="unavailable", reason=" ".join(problems),
                                  coverage={"factorIds": [key, rid], "scoringRows": scoring_rows,
                                            "pairedRows": None, "scoredRows": None})
                comparisons.append(comparison)
                continue
            if rid in family_ids:
                if grouped is None:
                    grouped = common_scores(labels, {i: signals[i] for i in [key, *family_ids]}, mode, scoring_rows)
                coverage, scores, copied, failure = grouped
            else:
                coverage, scores, copied, failure = common_scores(labels, {key: signals[key], rid: signals[rid]}, mode, scoring_rows)
            comparison["coverage"] = coverage
            if failure:
                problems.append(f"{failure}: insufficient common statistical support.")
            if scoring_rows and (scoring_rows - coverage["scoredRows"]) / scoring_rows > max_nan:
                problems.append("Common scored observations fall below the run's coverage requirement.")
            if scores:
                a, b = scores[key], scores[rid]
                delta = {metric: a[metric] - b[metric] if a[metric] is not None and b[metric] is not None else None
                         for metric in a}
                comparison.update(candidate={"scores": a, "coverage": coverage}, reference={"scores": b, "coverage": coverage},
                                  delta=delta, recycled=copied[rid])
            if problems:
                comparison.update(status="unavailable", reason=" ".join(problems))
            elif copied[rid]:
                comparison.update(status="recycled", reason="Signal ranks match or reverse the reference on every common scoring group.")
            elif delta["rank_ic"] > MINIMUM_RANK_IC_GAIN:
                comparison["status"] = "better"
            else:
                comparison.update(status="no_gain", reason="The common-support signed Rank IC gain does not exceed the minimum.")
            comparisons.append(comparison)
        # Large snapshots retain only the small reference set across candidates.
        signals.pop(key, None)
    return {"scope": scope, "standalone": standalone, "comparisons": comparisons}

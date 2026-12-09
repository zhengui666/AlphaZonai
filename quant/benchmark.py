"""Factor comparisons on one immutable snapshot. Factor code runs only in score_frame's sandbox."""
import numpy as np
import pandas as pd
import pyarrow as pa

from score import grouped_scores
from score_cache import label_file


MINIMUM_RANK_IC_GAIN = 1e-6
SHADOW_POLICY_VERSION = "oriented_quartiles_v1"


def controls(mode, target_field):
    field = "quote_mid" if mode == "cross_sectional" else target_field
    inputs = {"fields": [field]} if field and mode != "cross_sectional" else {}
    common = {"kind": "control", "version": "1", "inputs": inputs, "requiredData": [field] if field else []}
    if not field:
        common["unavailable"] = "No native price field was selected for the return label."
    price = f"df[{field!r}]"
    level = {"id": "control:price-level", "name": "Current price", "formula": f"current {field}",
             "code": f"def factor(df):\n    return {price}\n", **common}
    momentum = {"id": "control:one-step-return", "name": "One-step return",
                "formula": f"{field} / previous {field} within the same series - 1",
                "code": f"def factor(df):\n    price = {price}\n"
                        "    previous = lag(price, 1)\n"
                        "    return price / previous.where(previous != 0) - 1\n", **common}
    return [level, momentum]


def common_scores(labels, signals, mode, scoring_rows, abstentions=None, eligibility=None, on_group=None):
    """Retain native row positions, including repeated (ts, instrument) events."""
    ids = list(signals)
    columns = [f"signal_{i}" for i in range(len(ids))]
    paired = (labels.instrument.notna() & labels.target.notna()).to_numpy(copy=True)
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

    def check_ranks(group):
        # Copies, scale/offset changes and monotone transforms keep ranks. A
        # pure sign change reverses all ranks, including average ranks at ties.
        ranks = group[columns].rank().to_numpy()
        first = ranks[:, :1]
        same[:] &= (ranks == first).all(axis=0)
        reversed_order[:] &= (ranks == len(group) + 1 - first).all(axis=0)
        if on_group is not None:
            on_group(group)

    result = grouped_scores(frame, coverage, mode, columns, on_group=check_ranks)
    coverage["scoredRows"] = coverage["samples"]
    if "supportedDirections" in result:
        coverage["supportedDirections"] = {key: result["supportedDirections"][col] for key, col in zip(ids, columns)}
    scores = {key: result["scores"][column] for key, column in zip(ids, columns)} if "scores" in result else {}
    copied = {key: bool(a or b) for key, a, b in zip(ids, same, reversed_order)} if scores else {}
    return coverage, scores, copied, result.get("failure")


def score_definition(data, config, mode, entry, score_frame):
    try:
        return score_frame(data, entry["code"], config["nanLimit"], mode, entry.get("inputs"),
                           rows="signals", horizon=config.get("horizon"))
    except pa.ArrowException:
        # Native snapshot/cache I/O errors belong to the evaluator.
        raise
    except (TypeError, ValueError, KeyError, OverflowError, RecursionError) as exc:
        return {"failure": "FACTOR_INPUT",
                "detail": f"{type(exc).__name__} processing this definition or its declared inputs."}, None


def shadow_actions(values, policy, abstain=None, eligible=None):
    """Apply the locked policy at physical row positions."""
    oriented = np.asarray(values, dtype=float) * policy["direction"]
    actions = np.full(len(oriented), "missing", dtype="<U9")
    finite = np.isfinite(oriented)
    actions[finite] = "flat"
    actions[finite & (oriented > policy["upper"])] = "long"
    actions[finite & (oriented < policy["lower"])] = "short"
    if abstain is not None:
        actions[np.asarray(abstain, dtype=bool)] = "abstained"
    if eligible is not None:
        actions[~np.asarray(eligible, dtype=bool)] = "missing"
    return actions


def valid_shadow_policy(policy):
    if (not isinstance(policy, dict) or set(policy) != {"version", "direction", "lower", "upper", "exit"}
            or policy["version"] != SHADOW_POLICY_VERSION):
        return False
    direction, lower, upper, exit_rule = (policy[key] for key in ("direction", "lower", "upper", "exit"))
    return (type(direction) is int and direction in (-1, 1)
            and all(type(value) in (int, float) and np.isfinite(float(value)) for value in (lower, upper))
            and lower <= upper and isinstance(exit_rule, dict) and set(exit_rule) == {"kind", "horizonSeconds"}
            and exit_rule["kind"] == "horizon" and type(exit_rule["horizonSeconds"]) is int and exit_rule["horizonSeconds"] > 0)


def shadow_policy(entry, score, frame, labeled, horizon):
    if "policy" in entry:
        return entry["policy"]
    direction = entry.get("direction")
    if direction not in (-1, 1) and "scores" in score:
        direction = -1 if score["scores"]["rank_ic"] < 0 else 1
    if direction not in (-1, 1):
        return None
    values = frame.factor.to_numpy(dtype=float)
    active = labeled & np.isfinite(values)
    if "inputEligible" in frame:
        active &= frame.inputEligible.to_numpy()
    if "abstain" in frame:
        active &= ~frame.abstain.to_numpy()
    if not active.any():
        return None
    with np.errstate(over="ignore", invalid="ignore"):
        lower, upper = np.quantile(values[active] * direction, [0.25, 0.75])
    if not np.isfinite([lower, upper]).all():
        return None
    return {"version": SHADOW_POLICY_VERSION, "direction": direction, "lower": float(lower), "upper": float(upper),
            "exit": {"kind": "horizon", "horizonSeconds": horizon * 60}}


def shadow_pair(labels, candidate, reference, max_nan):
    a, a_frame, a_policy = candidate
    b, b_frame, b_policy = reference
    ids = [a["id"], b["id"]]
    pair = {"candidateId": ids[0], "referenceId": ids[1], "status": "insufficient_support",
            "coverage": {"factorIds": ids, "pairedRows": 0, "scoredRows": 0}}
    mode = a["evaluationMode"]
    keys = ["ts"] if mode == "cross_sectional" else [key for key in ("instrument", "bar_type") if key in labels]
    groups = set()

    def remember(group):
        groups.add(tuple(group[key].iat[0] for key in keys))

    frames = {"candidate": a_frame, "reference": b_frame}
    signals = {key: frame.factor.to_numpy(dtype=float) for key, frame in frames.items()}
    abstentions = {key: frame.abstain.to_numpy() for key, frame in frames.items() if "abstain" in frame}
    eligibility = {key: frame.inputEligible.to_numpy() for key, frame in frames.items() if "inputEligible" in frame}
    labeled = (labels.instrument.notna() & labels.target.notna()).to_numpy()
    coverage, _, copied, failure = common_scores(labels, signals, mode, int(labeled.sum()), abstentions,
                                                  eligibility, on_group=remember)
    coverage["factorIds"] = ids
    coverage.pop("supportedDirections", None)
    pair["coverage"] = coverage
    if failure or not coverage["sufficientSupport"]:
        return {**pair, "reason": failure or "Common signals have insufficient independent time blocks."}
    if coverage["expectedRows"] and coverage["outputMissing"] / coverage["expectedRows"] > max_nan:
        return {**pair, "reason": "Unexpected missing outputs exceed the discovery limit on common observations."}

    # Include abstentions and missing values within viable groups. The factor
    # rank test itself can only see rows with two finite outputs.
    if len(keys) == 1:
        in_group = labels[keys[0]].isin([group[0] for group in groups]).to_numpy()
    else:
        in_group = pd.MultiIndex.from_frame(labels[keys]).isin(groups)
    common = labeled & in_group
    for values in eligibility.values():
        common &= values
    actions = []
    for key, policy in zip(frames, (a_policy, b_policy)):
        marks = abstentions[key][common] if key in abstentions else None
        actions.append(shadow_actions(signals[key][common], policy, marks))
    action_difference = actions[0] != actions[1]
    active = np.isin(actions[0], ["long", "short"]) & ~action_difference
    exit_difference = active & (a_policy["exit"]["horizonSeconds"] != b_policy["exit"]["horizonSeconds"])
    coverage.update(behaviorRows=int(common.sum()), actionDifferences=int(action_difference.sum()),
                    exitDifferences=int(exit_difference.sum()))
    pair["rankEquivalent"] = copied["reference"]
    if action_difference.any() or exit_difference.any():
        return {**pair, "status": "distinct", "reason": "Actions, abstentions, missing outputs or due exits differ on common observations."}
    return {**pair, "status": "equivalent", "reason": "Actions, abstentions, missing outputs and due exits agree on common observations."}


def shortlist_snapshot(data, config, score_frame):
    shortlist = config["shadowShortlist"]
    horizon = config["horizon"]
    labels = {}

    def measure(entry):
        mode = entry.get("evaluationMode")
        if mode not in ("time_series", "cross_sectional") or not (data / label_file(mode)).exists():
            return entry, None, None
        if "policy" in entry and not valid_shadow_policy(entry["policy"]):
            return entry, None, None
        if mode not in labels:
            panel = pd.read_parquet(data / label_file(mode))
            panel.attrs.setdefault("horizonNs", horizon * 60_000_000_000)
            labels[mode] = panel
        score, frame = score_definition(data, config, mode, entry, score_frame)
        if frame is None:
            return entry, None, None
        panel = labels[mode]
        policy = shadow_policy(entry, score, frame, (panel.instrument.notna() & panel.target.notna()).to_numpy(), horizon)
        return entry, frame, policy

    incumbent = measure(shortlist["incumbent"])
    baseline, _, policy = incumbent
    if policy is None:
        return {"status": "incompatible_incumbent", "detail": "The nominated revision's policy or inputs could not be reproduced on discovery.",
                "challengers": [], "decisions": []}
    retained = [incumbent]
    decisions = []
    for entry in shortlist["proposals"][:6]:
        matching_clock = entry.get("evaluationMode") == baseline["evaluationMode"]
        proposal = measure(entry) if matching_clock else None
        if proposal is None or proposal[2] is None:
            decisions.append({"candidateId": entry["id"], "referenceId": baseline["id"], "status": "insufficient_support",
                              "reason": ("The proposal has no reproducible policy on discovery." if matching_clock else
                                         "Native time-series rows and observation rows on the cross-sectional clock are incomparable."),
                              "coverage": {"factorIds": [entry["id"], baseline["id"]], "pairedRows": 0, "scoredRows": 0}})
            continue
        pairs = [shadow_pair(labels[entry["evaluationMode"]], proposal, reference, config["nanLimit"]) for reference in retained]
        decisions.extend(pairs)
        if any(pair["status"] != "distinct" for pair in pairs):
            continue
        retained.append(proposal)
        if len(retained) == 4:
            break
    challengers = [{"id": entry["id"], "policy": strategy} for entry, _, strategy in retained[1:]]
    return {"status": "ready" if challengers else "no_challengers", "incumbent": {"id": baseline["id"], "policy": policy},
            "challengers": challengers, "decisions": decisions}


def compare_snapshot(data, config, score_frame, score_batch=None):
    if "shadowShortlist" in config:
        return shortlist_snapshot(data, config, score_frame)
    mode = config.get("evaluationMode")
    max_nan = config["nanLimit"]
    directions = config.get("directions", {})

    def parents(entry):
        return entry.get("parentIds") or ([entry["parentId"]] if entry.get("parentId") else [])

    candidates = [entry for entry in config["factors"] if entry["kind"] == "candidate"]
    required = {parent for candidate in candidates for parent in parents(candidate)}
    all_references = config.get("benchmarkComparisons") == "all"
    references = [entry for entry in config["factors"] if entry["kind"] == "baseline" and (all_references or entry["id"] in required)]
    simple = controls(mode, config.get("targetField"))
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
    if config.get("horizon"):
        labels.attrs.setdefault("horizonNs", config["horizon"] * 60_000_000_000)
    labeled = labels.loc[labels.instrument.notna() & labels.target.notna(), ["ts", "instrument"]]
    scoring_rows = len(labels) if mode is None else len(labeled)
    scope = {k: config[k] for k in ("snapshotId", "benchmarkWindow", "horizon", "decisionIntervalSeconds", "maxQuoteAgeSeconds") if k in config}
    scope.update(evaluationMode=mode, targetField="quote_mid" if mode == "cross_sectional" else config.get("targetField"),
                 observations=len(labels), scoringRows=scoring_rows, labeledRows=len(labeled),
                 instruments=labeled.instrument.nunique(), firstTsNs=str(labeled.ts.min()) if len(labeled) else None,
                 lastTsNs=str(labeled.ts.max()) if len(labeled) else None,
                 primaryMetric="rank_ic", minimumGain=MINIMUM_RANK_IC_GAIN, nanLimit=max_nan)
    if scope["instruments"] <= 128:
        ids = sorted(str(value) for value in labeled.instrument.unique())
        if sum(map(len, ids)) <= 8192:
            scope["instrumentIds"] = ids
    del labeled
    standalone = []
    results = {}
    signals = {}
    abstentions = {}
    eligibility = {}

    def orient(raw, direction):
        return {"rawScores": raw, "scores": {k: v * direction if k != "mi" and v is not None else v
                                             for k, v in raw.items()}, "direction": direction}

    def measure(entry):
        key = entry["id"]
        direction = directions.get(key, entry.get("direction"))
        if key in failures:
            result = failures[key]
            frame = None
        else:
            result, frame = score_definition(data, config, mode, entry, score_frame)
        if "scores" in result:
            raw = result["scores"]
            if direction not in (1, -1):
                direction = -1 if raw["rank_ic"] < 0 else 1
            result = {**result, **orient(raw, direction)}
        row = {k: entry[k] for k in ("id", "kind", "name", "parentId", "parentIds") if k in entry}
        if entry["kind"] == "control":
            row.update({k: entry[k] for k in ("formula", "code", "inputs", "requiredData", "version")})
        standalone.append({**row, **result})
        results[key] = result
        if frame is not None and "scores" in result:
            if "inputEligible" in frame and not frame.inputEligible.all():
                eligibility[key] = frame.inputEligible.to_numpy()
            if "abstain" in frame and frame.abstain.any():
                abstentions[key] = frame.abstain.to_numpy()
            signals[key] = frame.factor.to_numpy(dtype=float)

    for reference in references:
        measure(reference)
    comparisons = []
    for candidate in candidates:
        measure(candidate)
        key = candidate["id"]
        family = [*parents(candidate), *(control["id"] for control in simple)]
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
        family_ids = [rid for rid in family if rid in signals and "scores" in results[rid]]
        grouped = None
        for reference in references:
            rid = reference["id"]
            if not all_references and rid not in family:
                continue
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
                    grouped = common_scores(labels, {i: signals[i] for i in [key, *family_ids]}, mode, scoring_rows, abstentions, eligibility)
                coverage, scores, copied, failure = grouped
            else:
                coverage, scores, copied, failure = common_scores(labels, {key: signals[key], rid: signals[rid]}, mode, scoring_rows, abstentions, eligibility)
            comparison["coverage"] = coverage
            if failure:
                problems.append(f"{failure}: insufficient common statistical support.")
            if coverage.get("sufficientSupport") is False:
                problems.append("Common signals have insufficient independent time blocks.")
            if key in coverage.get("supportedDirections", {}) and coverage["supportedDirections"][key] != results[key]["direction"]:
                problems.append("The common observations do not support the candidate's discovery direction across time blocks.")
            if coverage["expectedRows"] and coverage["outputMissing"] / coverage["expectedRows"] > max_nan:
                problems.append("Unexpected missing outputs on eligible, non-abstaining common rows exceed the run's limit.")
            if scores:
                candidate_score = orient(scores[key], results[key]["direction"])
                reference_score = orient(scores[rid], results[rid]["direction"])
                a, b = candidate_score["scores"], reference_score["scores"]
                delta = {metric: a[metric] - b[metric] if a[metric] is not None and b[metric] is not None else None for metric in a}
                comparison.update(candidate={**candidate_score, "coverage": coverage}, reference={**reference_score, "coverage": coverage},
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
        abstentions.pop(key, None)
        eligibility.pop(key, None)
    return {"scope": scope, "standalone": standalone, "comparisons": comparisons}

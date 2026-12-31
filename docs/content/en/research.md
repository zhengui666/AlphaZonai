# Research workflow
AlphaZonai's automatic research repeatedly turns a published mechanism into a native factor and tests it against a baseline. The primary unit of evidence is the saved definition and native receipt, not a generated narrative.

## Before running a study

Establish the market universe, exact data source/version, session coverage, clock semantics and outcome. Keep public keywords separate from private brief text and account results. Choose a direction, horizon, baseline, eligibility, and cost/latency scenario. A good brief describes a falsifiable mechanism, not a requested profit number with no definition of how to measure it.

The default automatic study has three consecutive development rounds, each with a scheduled session. Use `--generations N` for a different limit. `--fixed-generations` explicitly requests all rounds despite a stop recommendation. A longer run is not automatically more convincing.

## Literature

```sh
alphazonai literature search --query "intraday equity quote liquidity" \
  --before 2026-01-01 --token-file "$TOKEN_FILE" --format text
alphazonai literature arxiv --query "market microstructure" \
  --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature doi --doi "10.XXXX/EXAMPLE" \
  --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai papers list --format text
```

Replace the example DOI with a real one. Sources include arXiv, Crossref, OpenAlex, institutional reports and optionally Unpaywall. The strict cutoff excludes unverifiable or later versions; arXiv's initial publication and version update matter. At least one readable paper is required for generation. Abstract-only evidence is weaker: distinguish it from text or a PDF with page references.

The `--literature-limit` parameter controls primary paper count (1–12, default 2), not the publication cutoff or institutional report limit. Paper records retain identifiers, excerpts, notes and links to factor definitions. Search keywords should be shareable public terms.

## Generate alone or iterate automatically

For a single reusable factor without a replay:

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies generate --id "$FACTOR" \
  --brief-file brief.md --config-file factor-config.json \
  --research-end 2026-01-02 --query "relative book imbalance" \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$FACTOR" --format text
```

`research-end` is the first day after all research input dates; a replay before it requires a retrospective label. Inspect the stored source and configuration. The generator does not submit a trade or automatically start a separate replay.

For automatic iteration:

```sh
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start 2026-02-01 --end 2026-03-01 \
  --query "intraday quote imbalance" --generations 3 \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$ID" --format text
```

Default is signal measurement; add `--execute` only for a compatible native historical cash target and an intended execution outcome. Use `--search-file` for [multi-branch portfolio research](/portfolio/), not to simulate several separately funded accounts as a single portfolio.

## Reading the rounds

A three-round single workflow normally produces five native replays: one first-round factor, then a baseline and candidate on each later round. Each round's records link factor, replay, optional `baselineReplay`, decision and selected factor. Improvement retains the new candidate; keep retains the baseline; stop means the workflow may find no winner. Diagnostics are interpretation, not additional executions.

Compare on the same window. Read the complete child receipts, not just the top-line research text. A separate out-of-sample replay of the retained factor is needed for a meaningful validation claim; mark previously inspected windows as retrospective.

## Recovery and model usage

`studies get` and `studies wait` retrieve the original ID. An accepted 202 only means the job was admitted. A timeout from a CLI wait does not cancel work. Jobs can persist and resume after service restart. For a blocked model call use `calls list`, `calls show`, and intentionally resolve only the specified one. See [Operations](/operations/).

Read `usage` on the root study when evaluating cost. It aggregates the relevant model calls: distinguish input tokens, non-cached input, output and actual provider reporting. The application does not impose a universal model-token or spend cap per study; provider limits and runtime queues matter. Do not treat an estimated budget as a hard cap unless you configure it elsewhere.

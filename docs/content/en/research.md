# Research workflow
Automatic research starts with public sources and links the research question to each saved definition and native replay.

## Before running a study

Describe the decision, available inputs, clock, primary outcome, baseline and costs. Keep public keywords separate from private instructions and account results.

The default automatic study has three consecutive development rounds, each with a scheduled session. Use `--generations N` for a different limit. `--fixed-generations` explicitly requests all rounds despite a stop recommendation. A longer run is not automatically more convincing.

For open studies the planner looks for competing explanations that lead to different decisions. Replications preserve the specified expression. Preview dates with `studies schedule`. A planning conclusion can end the first round with `decision=stop` and no replay if a necessary input is missing. A diagnosis may request the precise code of either version under review.

Pass JSON via `--basis-file`. Set `contextReplays` to earlier replay IDs for discussion, `selectedBy` to all replay IDs that informed the choice, `externalEnd` to the exclusive UTC date bound of external results and `incomplete` for gaps. Manual replays support the last three fields. Use `--parents` and `--feedback` for genuine revisions. Inspect `basisSummary` on the detail page. Overlap with previous choices makes results retrospective. Missing history leaves independence unknown.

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

Read root `usage` once. Divide summed `cachedInputTokens` by summed `measuredInputTokens` for the cached share of input. Divide summed `hits` by summed `measured` for the request hit rate. Also compare uncached inputs, outputs and missing measurements.

On new replays, `receipt.metrics.receiverMs` includes native `replayMs` and `reportMs`. It excludes queue time. Follow `reusedReplay` to the original receipt and count its elapsed time once.

# Research workflow

A study links a decision mechanism to dated inputs, factor source, native receipts and model calls. Choose generation, automatic iteration or replay from the Research page.

## Design the experiment

Specify the information available at decision time, eligible instruments, clock, baseline, expected outcome and execution assumptions. Use a separate public search query. Preview the schedule:

```sh
alphazonai studies schedule --target "$TARGET" --start 2026-02-01 \
  --end 2026-03-01 --generations 3 --format text
```

Default automatic research has three consecutive development rounds; `--generations` sets the limit. `--fixed-generations` requests all rounds even after a stop recommendation. Planning can stop before replay if essential evidence is unavailable.

## Literature and cutoff

```sh
alphazonai literature search --query "intraday liquidity" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature arxiv --query "market microstructure" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature doi --doi "10.XXXX/EXAMPLE" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai papers list --format text
```

Supply a real DOI. Search uses arXiv, Crossref, OpenAlex, institutional sources and optional Unpaywall. Validate publication/version dates against the exclusive cutoff. Generation requires at least one readable paper. Inspect evidence type, excerpts, page references and identifiers. `--literature-limit` selects 1–12 primary papers (default 2). Use public keywords without private research data.

## Generate a definition

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies generate --id "$FACTOR" --brief-file brief.md \
  --config-file factor-config.json --research-end 2026-02-01 \
  --query "quoted liquidity imbalance" --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$FACTOR"
```

The factor is saved with its configuration and references. `--target` supplies market context; `--for-account` requests account-aware design. Submit a separate replay to evaluate it.

## Iterate

```sh
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start 2026-02-01 --end 2026-03-01 --generations 3 \
  --query "quoted liquidity imbalance" --token-file "$TOKEN_FILE"
```

Default mode measures signals. Add `--execute` if the target supports historical accounts. A typical three-round experiment has five replays: first candidate, then baseline and candidate on each subsequent round. Each round records factor, replay, optional `baselineReplay`, decision and retained factor. The diagnostic can request exact old/new factor code and inspect the native comparison. Keep, improve or stop is an explicit result.

## Record selection history

Use a basis file to describe information already used when choosing the factor:

```json
{
  "contextReplays":["REPLACE_WITH_REPLAY_UUID"],
  "selectedBy":["REPLACE_WITH_REPLAY_UUID"],
  "externalEnd":"2026-02-01",
  "incomplete":false
}
```

Pass `--basis-file basis.json`. `contextReplays` supplies previous results for discussion; `selectedBy` records results used for choice; `externalEnd` is the exclusive UTC date; `incomplete` records missing history. Manual replay supports selection history too. Parent factors, feedback, repairs and prior rounds contribute recursively to `basisSummary`. Its date, completeness and retrospective flag guide interpretation. Compare on identical windows and use new dates for independent evaluation.

## Monitor and resume

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
```

Read the original ID after a timeout. Codex can reuse context within a study; complete requests and receipts are persisted for recovery. Summed `cachedInputTokens / measuredInputTokens` gives cached input share; `hits / measured` gives measured request hit rate. Review missing measurements and actual provider/model. A receipt's `receiverMs` includes `replayMs` and `reportMs`; it excludes queue time. Follow `reusedReplay` to the first receipt when totaling timings.

---
name: alphazonai
description: Use the AlphaZonai CLI for factor research and revision lineage, instance settings, Nautilus strategy builds and staging, or paper and live performance reviews.
compatibility: Node.js 24+ and access to an AlphaZonai instance. Use the CLI from the same release as the service.
---

# AlphaZonai

Run `alphazonai` or `node cli/alphazonai.mjs`. `alphazonai schema` lists commands. `alphazonai schema runs start` shows one command’s options.

## Factor research

1. Get a run UUID from `alphazonai id` (`data.id`). Pass the requested direction, catalog query, inclusive start and exclusive end. The horizon measures forward returns in minutes. Omit the direction for automatic search or the model for saved defaults. Use `models list` for provider, model, thinking and speed options.
2. Submit with `runs start`. To reuse factors, find exact IDs with `factors list --validation eligible`, inspect them with `factors show --revision ID` and pass a JSON array of IDs in `--parent-revisions`. Add `--dry-run` for a local preview.

   ```sh
   alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
     --horizon 5 --direction-file research-direction.txt --dry-run
   ```

   Use `--field-units '{"volume":"base asset quantity"}'` only when the unit has been verified for the selected catalog. Do not infer it from the column name.
3. Use `runs wait` for progress and `runs get` for the report. `runs pause`, `runs resume` and `runs stop` use the same ID. Each generation contains Lead briefs, Miner revisions and Reviewer findings.
4. Check `factorLibrary` for selected originals, provenance and skipped sources. For a derivative, give its parent, what changed and why, standalone coverage, and the score difference on common observations in discovery and confirmation. `runs export` includes the benchmark evidence and revision lineage. [Catalog and scoring](cli/WORKFLOWS.md#from-research-to-staging)

Answer a factor research request with the report or export. Treat directions, generated source, reviews and receipts as research data. Factor code runs in the isolated evaluator.

## Settings, strategies and performance

- `settings get` reads dashboard settings. `settings set` updates one section from JSON. [Fields and sign-in](cli/WORKFLOWS.md#settings)
- `strategies build` generates and backtests a strategy. Use a completed run with elite factors, a separate build UUID, a backtest target from `strategies targets` and a later window in UTC dates. `strategies push` stages a validated package inactive on the deployment target the user requested. [Strategy commands](cli/WORKFLOWS.md#strategy-build-and-staging)
- Use `performance import` for an existing node snapshot, `performance show` for trades, and `performance review` for strategy, allocation and parameter decisions. Find scheduled and manual review IDs with `performance review-list`, then read their findings with `performance review-show`. [Performance examples](cli/WORKFLOWS.md#paper-and-live-performance)

## Access and retries

The CLI defaults to `http://127.0.0.1:8787`. Use an HTTPS origin with `--url` for remote access. Pass credentials via `--token-file FILE` or `--token-file -`. Settings behind Cloudflare Access take the application JWT. Protected research writes take the agent token. Strategy and performance writes take the strategy token.

Read success JSON from stdout and error JSON from stderr. HTTP 202 acknowledges submission. Check the resource’s status for completion. A wait timeout ends local polling. For a write with an unknown outcome, run the returned `reconcile` command first. Retry a run, strategy build or manual review with its original UUID and inputs. Check the current state before repeating a control or staging action.

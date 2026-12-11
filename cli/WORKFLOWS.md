# AlphaZonai CLI workflows

The standalone CLI runs on Node.js 24+. The examples use `alphazonai` in place of `node cli/alphazonai.mjs`. Use the release that matches the service.

## Reading CLI output

- `schema` lists commands. `schema strategies push` and `strategies push --help` show options and access for that command. `doctor` reads advertised models, receiver roles and whether strategy writes are enabled.
- Success writes `{ok:true,contract:1,data,meta}` to stdout. Errors write `{ok:false,contract:1,error:{code,message,...}}` to stderr. Exit codes are 1 for an unexpected CLI error, 2 for input or file errors, 3 for an API error or missing record, 4 for a transport or response error and 5 for a wait timeout.
- HTTP 202 means the server accepted the request. Check `data.status` on the subsequent read or wait. A wait can return successfully with a failed operation. Runs return on `completed`, `failed`, `stopped` or `paused`. Strategy builds return on `validated` or `failed`, staging on `staged` or `failed`.
- Use `--pretty` to indent JSON. `--output FILE` writes the raw export to a new file. `--dry-run` previews a POST locally. For settings, the preview shows the section URL and submitted field names.
- If a write returns `outcome: "unknown"`, use `error.reconcile` to read the resource before retrying. Keep the original UUID and inputs for a run, build or manual review. After a wait timeout, resume polling with the same IDs.

## Settings

The CLI defaults to `http://127.0.0.1:8787`. For initial setup, connect on the service host or through an SSH tunnel. Use `--url` with an HTTPS origin for remote access. Send a JSON object with the fields to change in one section.

| Section | Fields and behavior |
| --- | --- |
| `model` | Connect OpenAI with `{"action":"connect","key":"…"}`. For ChatGPT, send `{"action":"chatgpt-start"}` and read `data.model.chatGPT` in `settings get` for the device prompt when `status` is `waiting`. Use the `defaults` action to set `provider`, `model`, `thinking` and `speed`. The `profile` action sets these fields for one of `lead`, `research`, `coder` or `reviewer`. Choose supported values from `models list`. A null speed uses the provider default. |
| `nautilus` | `python` selects the interpreter. A supplied `targets` array replaces the receiver list. `strategyToken` authorizes CLI strategy and performance writes. [Local and SSH receiver fields](../docs/strategy-delivery.md) |
| `review` | `enabled` schedules daily reviews at `time` in Shanghai-local `HH:MM`. `language` (`zh-CN` or `en`) and `objective` set review defaults. |
| `data` | `catalog` accepts a path or URI. `factorSources.local` lists JSON manifests on the service host and `factorSources.public` lists HTTPS manifest URLs. Supply an empty array to clear that list. Changes to `host`, `port` and `stateDir` apply after restart. `agentToken` authorizes research writes. An empty token allows local research writes only. |

```sh
alphazonai settings get --pretty
alphazonai settings get --profile coder
alphazonai schema settings set
alphazonai settings set --section model --file private-model.json
printf '%s\n' '{"action":"profile","profile":"coder","provider":"openai-codex","model":"gpt-6.2-sol","thinking":"high","speed":"priority"}' | alphazonai settings set --section model --file -
printf '%s\n' '{"action":"profile","profile":"coder","model":null}' | alphazonai settings set --section model --file -
alphazonai settings set --section nautilus --file receivers.json
printf '%s\n' '{"enabled":true,"time":"09:30"}' | alphazonai settings set --section review --file -
printf '%s\n' '{"catalog":"/mnt/market-data"}' | alphazonai settings set --section data --file -
```

`settings get` lists explicit research overrides in `data.model.profiles` and the instance default in `data.model.defaults`. Use `--profile ROLE` to see that role's effective choice and whether it inherits. Sending a null model restores inheritance. When starting a run, any model settings supplied to `runs start` apply to roles that inherit.

Credential connection and token configuration status are also available in `settings get`. Omit a token field to keep its value, or set it to `""` to clear it. Read secrets from a private file or stdin. Only one input can use stdin per command.

For remote settings, set `accessTeam` (team slug) and `accessAud` (application Audience tag) in local data settings. Clear both to disable remote settings. Use the signed-in user’s application JWT with `--token-file`.

```sh
cloudflared access login "$APP_URL" >/dev/null
cloudflared access token --app "$APP_URL" | alphazonai settings get --url "$APP_URL" --token-file -
cloudflared access token --app "$APP_URL" | alphazonai settings set --url "$APP_URL" --token-file - --section review --file review.json
```

## From research to staging

Choose a period in the Nautilus catalog. Research uses an inclusive start and an exclusive end. Dates, ISO timestamps and nanosecond timestamps are accepted. The prediction horizon is in minutes. Use `--data-file FILE` or `--data-file -` for a native query. This `query.json` selects trade ticks.

```json
{"data_cls":"nautilus_trader.model.data:TradeTick"}
```

Omitting the query selects bars across instruments and bar types. Supply `identifiers` for specific instrument or bar type IDs. Nautilus’s Rust backend accepts a SQL predicate in `where`. Arrow reads accept a `filter_expr` such as `field("ts_event") > 0`. An ISO time such as `2026-10-01T09:30:00.000000001Z` preserves nanoseconds.

Generate `RUN_ID` once from `data.id`. Supply the agent token for protected research writes.

```sh
alphazonai doctor
alphazonai id
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --data-file query.json --direction-file direction.txt --dry-run
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --data-file query.json --direction-file direction.txt --token-file agent.token
alphazonai runs wait --id "$RUN_ID" --wait-ms 30000
alphazonai runs get --id "$RUN_ID"
alphazonai runs export --id "$RUN_ID" --output factors.json
```

Each candidate chooses a scoring mode unless the request sets `--evaluation-mode`.

- `time_series` scores each instrument’s own event stream. `--target-field` selects the numeric field for forward returns. For custom instrument IDs, pass the source column, for example `--instrument-field series_id`.
- `cross_sectional` ranks instruments at common UTC decisions. Quotes must be fresh at both the decision and its horizon. `--decision-interval-seconds 5 --max-quote-age-seconds 2` sets a five-second grid and a two-second quote age. The defaults are 60 seconds and one decision interval.

New runs search public papers and repositories and use prior local research and configured factor sources, even with empty manifest lists. To include a particular local or public library, pass a file with the following data settings to `alphazonai settings set --section data --file sources.json`. Replace the local path with a manifest readable by the service. [Example manifest](../examples/bar-factors.json)

```json
{
  "factorSources": {
    "local": ["/data/factors/library.json"],
    "public": ["https://raw.githubusercontent.com/zhengui666/AlphaZonai/main/examples/bar-factors.json"]
  }
}
```

`runs get` records the catalog query, columns, timestamps and rows with forward returns. If the query returns no observations or usable labels, the run stops before candidate generation. Native research reserves the last quarter of the effective query interval for independent confirmation. The report records the actual windows and any confirmation failure. Discovery determines the `confirmationShortlist` of revisions and their signal directions before any confirmation measurement. An empty shortlist leaves the reserved interval unread.

The Lead assigns briefs to Miners and summarizes measured results and Reviewer findings in `generations[].feedback.notes`. Read each generation’s `lead.briefs`, then follow the candidate’s sessions, reviews and operator revisions.

### Reuse a saved factor

Open **Factor Library** in the dashboard to search revisions, inspect their code and copy a parent selection for the CLI. A local revision shows its source run and evaluation scope. A public revision includes the pinned source version and executable definition. The same records are available from the CLI.

```sh
alphazonai factors list --validation eligible
alphazonai factors list --origin public --q 'Alpha #101'
alphazonai factors show --revision "$REVISION_ID"
alphazonai runs start --id "$NEXT_RUN_ID" --start 2026-10-08 --end 2026-10-15 \
  --parent-revisions "$PARENT_IDS_JSON"
```

`PARENT_IDS_JSON` is a JSON array of exact library IDs. One compatible parent enables mutation. Two distinct compatible parents also enable crossover and crossover followed by mutation. Read `parentSelection.skipped` in the run report for requested revisions the run could not use. Offspring go through the run’s usual checks and scoring.

In export schema 3, `factors` contains the elites and `lineage` contains all revisions from settled generations. Follow `parentLibraryIds` to a `libraryId` in that lineage or an `id` in `libraryAncestors`. Each external ancestor includes its pinned definition, provenance and any evaluation recorded by its source run. `sourceCatalogQueries` contains the exact catalog selection once per source run that recorded a query.

In `factors.json`, `webSearches` lists each query, any gap that triggered it and the returned URLs. Match a derivative’s `baselineId` to the `id` in `factorLibrary.selected`. Use its `libraryId` with `factors show --revision` to open the pinned definition. The snapshot includes the formula, code, inputs and source provenance. For web discoveries, provenance includes the citation and reason it fits. The `adaptation` field describes changes such as applying a daily formula on the run’s clock. In `factorLibrary.skipped`, inspiration-only entries can inform hypotheses, while unavailable or incompatible entries explain why a comparison was skipped.

In each `benchmarks` generation, `candidates` links a derivative to its parent, measured revision and verdict, including derivatives that did not enter the elite pool. The revision records the change and rationale. For offspring of two parents, follow both `parentLibraryIds` in the lineage. The factor library detail shows the recorded improvement verdict separately from the revision’s validation state.

Each entry in `evaluations` records one scoring mode. Its `discovery` and available `confirmation` results contain the evaluation scope, `standalone` scores and coverage, and `comparisons` on shared observations. By default, derivatives are compared with their parents and the simple controls. To include all compatible baselines, add `--benchmark-comparisons all` to `runs start`.

Use `--fixed-return-control-lag 3` to require improvement over an additional versioned trailing-return control. This option takes an integer from 2 through 256 and is fixed when the run is admitted. Omit it to leave the existing benchmark behavior unchanged. It does not enable comparisons against every compatible baseline.

The control divides the current price by its price that many observations earlier and subtracts 1. In time-series mode it uses the selected native price field and counts observations in the instrument's own stream. In cross-sectional mode it uses quote midpoints and counts available decision observations for that instrument. Missing observations and gaps between sessions mean the lag need not equal a fixed elapsed duration. This is neither the forward prediction horizon nor a holding period.

For opted-in runs, the discovery and independent confirmation evaluations include `scope.verifiedBenchmarkReceipt` on verified comparisons. Its spec records the phase, half-open window, prediction horizon, decision interval, max quote age and lag; its digest is bound to the prepared input files. Check the candidate's paired coverage and fixed-control comparison in both phases. Missing verified evidence or insufficient shared support cannot qualify a candidate. These scores are predictive comparisons, not execution or P&L results.

`rawScores` measures the factor as written. `scores` measures it after multiplying its output by the recorded `direction` (+1 or −1). A comparison’s `delta` subtracts the oriented reference score from the oriented candidate score on the same observations. To inspect held-out differences and their denominators, use the following query. [Scoring and promotion criteria](../docs/design.md#factor-libraries-and-comparisons)

```sh
jq '.benchmarks[]?.evaluations[]?.confirmation.comparisons[]? |
    {candidateId, referenceId, status, coverage, delta, reason}' factors.json
```

### Strategy build and staging

A strategy request uses a completed run with elite factors, a new strategy UUID and a target with the backtest role. Choose target IDs from `strategies targets`. Backtest start and exclusive end are UTC dates (`YYYY-MM-DD`), with start at or after the research end. Strategy writes use the strategy token.

```sh
alphazonai strategies targets
alphazonai id
alphazonai strategies build --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$BACKTEST_TARGET" --start 2026-10-08 --end 2026-10-15 --token-file strategy.token
alphazonai strategies wait --id "$RUN_ID" --strategy "$STRATEGY_ID"
alphazonai strategies export --id "$RUN_ID" --strategy "$STRATEGY_ID" --output strategy.json
```

To stage a validated package on the deployment target the user requested, use its build UUID.

```sh
alphazonai strategies push --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$DEPLOY_TARGET" --dry-run
alphazonai strategies push --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$DEPLOY_TARGET" --token-file strategy.token
alphazonai strategies wait --id "$RUN_ID" --strategy "$STRATEGY_ID" --target "$DEPLOY_TARGET"
```

A successful staging record has `status: "staged"` and `receipt.activated: false`. Read the same record with `strategies get --target` if the write’s outcome is unknown.

## Paper and live performance

Import a snapshot from an existing Nautilus node with the strategy token. Retain its report ID. Retry an interrupted import with the same file. Each new capture has its own ID. [Snapshot capture](../docs/performance.md#capture-an-existing-session)

```sh
alphazonai performance import --report-file report.json --token-file strategy.token
alphazonai performance list
alphazonai performance show --id "$REPORT_ID"
```

`review-list` shows the daily schedule and IDs for automatic and manual reviews.

```sh
alphazonai performance review-list
alphazonai performance review-show --review "$REVIEW_ID"
```

For a manual review, configure a default model and generate a review UUID. Supply the main report and up to seven distinct comparison reports. Omit `--language` and `--objective` to use review settings.

```sh
alphazonai performance review --id "$LIVE_REPORT" --with "$PAPER_REPORT" \
  --review "$REVIEW_ID" --language en --token-file strategy.token \
  --objective "Did costs explain the difference? Evaluate changing the entry threshold."
alphazonai performance review-show --review "$REVIEW_ID"
```

`diagnosing` and `deciding` are in progress. A completed review gives a judgment for the strategy, portfolio and parameters. If the decision step fails, the diagnosis remains available.

### Run independent seeds only

Use `alphazonai runs start … --seed-only` (`seedOnly: true` in API input)
to complete generation zero without inherited executable factor definitions,
library discovery or parented branches. Do not combine it with selected
parent revisions or a nonzero additional-generation limit. Default
`--generations 1` without this option means the seed generation plus one
additional generation, not seed-only. A run ID is bound to its admitted mode;
use a new ID to change it.

Seed-only still supports feedback, repairs within a candidate's own lineage,
and the ordinary discovery/confirmation rules. It does not establish novelty
or prevent reuse of concepts already known to the model or supplied in your
research direction.

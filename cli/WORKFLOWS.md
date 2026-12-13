# AlphaZonai CLI workflows

The standalone CLI runs on Node.js 24+. The examples use `alphazonai` in place of `node cli/alphazonai.mjs`. Use the release that matches the service.

## Reading CLI output

- `schema` lists commands. `schema strategies push` and `strategies push --help` show options and access for that command. `doctor` reads advertised models, receiver roles and whether strategy writes are enabled.
- Success writes `{ok:true,contract:3,data,meta}` to stdout. Errors write `{ok:false,contract:3,error:{code,message,...}}` to stderr. Exit codes are 1 for an unexpected CLI error, 2 for input or file errors, 3 for an API error or missing record, 4 for a transport or response error and 5 for a wait timeout.
- HTTP 202 means the server accepted the request. Check `data.status` on the subsequent read or wait. A blocked or failed operation or missing staging receipt makes `wait` exit 3 with `error.lastStatus` and `error.reconcile`. Check the receiver before repeating a staging attempt. Successful waits return the record on `completed`, `stopped` or `paused` for runs, `completed` for measurements, `validated` for builds and `staged` for staging.
- Use `--pretty` to indent JSON. `--output FILE` writes the raw export to a new file. `--dry-run` previews a POST locally. For settings, the preview shows the section URL and submitted field names.
- If a write returns `outcome: "unknown"`, use `error.reconcile` to read the resource before retrying. Keep the original UUID and inputs for a run, build or manual review. After a wait timeout, resume polling with the same IDs.

For a remote request, use the `origin` in `reconcile` as `--url`. Provide credentials separately. A request timing out gives `REQUEST_TIMEOUT` (exit 4). Reaching `--wait-ms` while polling, reading the response or sleeping gives `WAIT_TIMEOUT` (exit 5). The CLI reports the last known status when available. It only polls status until it needs the full result.

## Blocked model calls

`runs wait`, `strategies wait` and `performance review-wait` return immediately on `blocked`. Inspect the operation in `error.reconcile`. Use the owning operation's token with `--token-file`. Add `--auth strategy` for strategy builds and performance reviews.

```sh
alphazonai runtime
alphazonai calls list --run "$RUN_ID" --token-file agent.token
alphazonai calls show --id "$CALL_ID" --token-file agent.token
```

If Codex cannot confirm a result, the application may resend once. On `MODEL_OUTCOME_UNKNOWN`, inspect the call before deciding. `calls resolve --id "$CALL_ID" --action fail` applies the operation's normal failure handling. Use `--action retry` only with explicit approval for one additional attempt and possible duplicate charges. On a lost reply, use `calls show` before any further action.

## Settings

The CLI defaults to `http://127.0.0.1:8787`. For initial setup, connect on the service host or through an SSH tunnel. Use `--url` with an HTTPS origin for remote access. Send a JSON object with the fields to change in one section.

| Section | Fields and behavior |
| --- | --- |
| `model` | Use `{"action":"connect-api-key","key":"…"}` for OpenAI API access. For ChatGPT, send `{"action":"start-chatgpt-login"}` and read the verification URL and code in `data.model.chatGPT` from `settings get`. Use `cancel-chatgpt-login` to cancel. Disconnect each independently with `disconnect-api-key` or `disconnect-chatgpt`. The `set-default` and `set-profile` actions save `connection`, `model`, `effort` and `serviceTier`. Choose values from `models list`. A null service tier uses the service default. |
| `nautilus` | `python` selects the interpreter. To replace the receiver list, send `targets` with the `targetsRevision` you read from `data.nautilus`. After `TARGETS_CHANGED`, read the current list and merge your edits. `strategyToken` authorizes CLI strategy and performance writes. [Local and SSH receiver fields](../docs/strategy-delivery.md) |
| `review` | `enabled` schedules daily model reviews (off by default) at `time` in Shanghai-local `HH:MM`. `language` (`zh-CN` or `en`) and `objective` set review defaults. |
| `data` | `catalog` accepts a path or URI. `factorSources.local` lists JSON manifests on the service host and `factorSources.public` lists HTTPS manifest URLs. Supply an empty array to clear that list. Changes to `host`, `port` and `stateDir` apply after restart. `agentToken` authorizes research writes. An empty token allows local research writes only. |

```sh
alphazonai settings get --pretty
alphazonai settings get --profile coder
alphazonai schema settings set
alphazonai settings set --section model --file private-model.json
printf '%s\n' '{"action":"set-profile","profile":"coder","connection":"chatgpt","model":"<model-id>","effort":"high","serviceTier":null}' | alphazonai settings set --section model --file -
printf '%s\n' '{"action":"clear-profile","profile":"coder"}' | alphazonai settings set --section model --file -
alphazonai settings set --section nautilus --file receivers.json
printf '%s\n' '{"enabled":true,"time":"09:30"}' | alphazonai settings set --section review --file -
printf '%s\n' '{"catalog":"/mnt/market-data"}' | alphazonai settings set --section data --file -
```

`settings get` lists explicit research overrides in `data.model.profiles` and the instance default in `data.model.defaults`. Use `--profile ROLE` to see that role's effective choice and whether it inherits. Use `clear-profile` to restore inheritance for `lead`, `research`, `coder` or `reviewer`. When starting a run, any model settings supplied to `runs start` apply to roles that inherit.

Credential connection and token configuration status are also available in `settings get`. Omit a token field to keep its value, or set it to `""` to clear it. Read secrets from a private file or stdin. Only one input can use stdin per command.

For remote settings, set `accessTeam` (team slug) and `accessAud` (application Audience tag) in local data settings. Clear both to disable remote settings. Use the signed-in user’s application JWT with `--token-file`.

```sh
cloudflared access login "$APP_URL" >/dev/null
cloudflared access token --app "$APP_URL" | alphazonai settings get --url "$APP_URL" --token-file -
cloudflared access token --app "$APP_URL" | alphazonai settings set --url "$APP_URL" --token-file - --section review --file review.json
```

## Choose a measurement

Choose a period in the Nautilus catalog. Research uses an inclusive start and an exclusive end. Dates, ISO timestamps and nanosecond timestamps are accepted. The prediction horizon is in minutes. Use `--data-file FILE` or `--data-file -` for a native query. This `query.json` selects trade ticks.

```json
{"data_cls":"nautilus_trader.model.data:TradeTick"}
```

Omitting the query selects bars across instruments and bar types. Supply `identifiers` for specific instrument or bar type IDs. Nautilus’s Rust backend accepts a SQL predicate in `where`. Arrow reads accept a `filter_expr` such as `field("ts_event") > 0`. An ISO time such as `2026-10-01T09:30:00.000000001Z` preserves nanoseconds.

Generate a separate UUID for each request with `alphazonai id`. Save its `data.id` and reuse it to look up the result. Add `--token-file agent.token` to protected research writes.

### Retest a factor

Choose an exact executable revision from `factors list`. Each retest measures the entire requested period once. It needs no model. If the revision has no prior direction, the report shows raw scores. Use `--direction-from UUID` to specify a prior measurement of that revision with the same scoring scope and a known direction.

```sh
alphazonai factors show --revision "$REVISION_ID"
alphazonai factors evaluate --id "$MEASUREMENT_ID" --revision "$REVISION_ID" \
  --start 2026-10-01 --end 2026-10-08 --horizon 5 --data-file query.json
alphazonai evaluations wait --id "$MEASUREMENT_ID"
alphazonai evaluations show --id "$MEASUREMENT_ID"
```

Check `result.overlap` and `result.scopeMatch` before comparing periods. If the same revision has already been measured with that scope and effective interval, `previousMeasurement.content` reports whether the data has changed. The dashboard’s **Measurements** page links each result to its source revision and the earlier measurement.

For time-series revisions targeting `close` or `price`, add `--decision-interval-seconds 300 --max-quote-age-seconds 60` to compare native and midpoint returns at matching start and end receipts. Use the same quote settings across retests and read `stability.midpoint` on each supported comparison. Omit both options to skip the quote scan.

To compare on shared observations, add `--reference-revisions "$REFERENCE_IDS_JSON"`. Supply a JSON array of up to 32 other revision IDs using the same scoring mode. Revisions that failed earlier checks can serve as references. A comparison with insufficient support is reported as unavailable. Read `result.comparison.comparisons` for the measured differences and paired row counts.

### Count events

This measures a strict drop of more than 2% from the preceding price in the same stream. It reports how often prices rose five minutes later and what the mean return was. Zero valid horizon prices produces a missing rate and mean. Overlapping return windows count separately. Add `--cooldown` to skip new triggers within one horizon.

```sh
alphazonai events stats --id "$EVENT_ID" --data-file query.json --target-field price \
  --drop-threshold 0.02 --horizon 5 --max-label-age-seconds 30 \
  --start 2026-10-01 --end 2026-10-08
alphazonai evaluations show --id "$EVENT_ID"
alphazonai evaluations list
```

### Explore new factors

Set both `--max-candidates` and `--max-model-calls`. They limit total candidates and logical model submissions for the whole run, including planning, reviews and repairs. Codex resends increase `modelAttempts` and can incur additional charges. `--generations` counts the first generation and defaults to one. `--parallel` limits simultaneous candidates without changing the budget. Public and local searches default to off.

Inspect the local preview before sending the request. Select `--connection chatgpt` or `--connection api-key` with `--model` when a model appears on both connections. Choose `--effort` and `--service-tier` from `models list`. Use `--service-tier auto` to clear a saved tier.

```sh
alphazonai doctor
alphazonai id
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --max-candidates 8 --max-model-calls 40 --parallel 2 \
  --data-file query.json --direction-file direction.txt --dry-run
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --max-candidates 8 --max-model-calls 40 --parallel 2 \
  --data-file query.json --direction-file direction.txt --token-file agent.token
alphazonai runs wait --id "$RUN_ID" --wait-ms 30000
alphazonai runs get --id "$RUN_ID"
alphazonai runs export --id "$RUN_ID" --output factors.json
```

To pause between generations, use `alphazonai runs pause --id "$RUN_ID"` and wait for `paused`. Use `alphazonai runs resume --id "$RUN_ID" --pause-seq "$PAUSE_SEQ"` with the returned `data.pauseSeq` so a delayed retry cannot resume a later pause.

Candidates can use either scoring mode unless the request sets `--evaluation-mode`.

- `time_series` scores each instrument’s own event stream. `--target-field` selects the numeric field for forward returns. Set `--max-label-age-seconds` to reject stale horizon prices. Zero requires an exact match. For custom instrument IDs, pass the source column, for example `--instrument-field series_id`.
  With `close` or `price`, either quote clock option enables the same optional [midpoint comparison](#retest-a-factor) during research. Proposals and scoring remain time series only.
- `cross_sectional` ranks instruments at common UTC decisions. Quotes must be fresh at both the decision and its horizon. `--decision-interval-seconds 5 --max-quote-age-seconds 2` sets a five-second grid and a two-second quote age. The defaults are 60 seconds and one decision interval.

Use `--web-research` to allow public searches and public manifests. Use `--local-factor-search` to allow local searches and local manifests. Explicit parent revisions are separate. To include a particular local or public library, pass a file with the following data settings to `alphazonai settings set --section data --file sources.json`. Replace the local path with a manifest readable by the service. [Example manifest](../examples/bar-factors.json)

```json
{
  "factorSources": {
    "local": ["/data/factors/library.json"],
    "public": ["https://raw.githubusercontent.com/zhengui666/AlphaZonai/main/examples/bar-factors.json"]
  }
}
```

`runs get` records the catalog query, columns, timestamps and rows with forward returns. If the query returns no observations or usable labels, the run stops before candidate generation. Native research reserves the last quarter of the effective query interval for independent confirmation. The report records the actual windows and any confirmation failure. Discovery determines the `confirmationShortlist` of revisions and their signal directions before any confirmation measurement. An empty shortlist leaves the reserved interval unread.

Each generation records its planned hypotheses in `lead.briefs`, selection groups and thresholds in `selection.groups` and exclusion reasons in `reasons`. `feedback.sample` separates positive, negative and unscored examples. Inspect `firstFailure` and `failures` when a generation fails.

### Reuse a saved factor

Open **Factor Library** in the dashboard to search revisions, inspect their code and copy a parent selection for the CLI. A local revision shows its source run and evaluation scope. A public revision includes the pinned source version and executable definition. The same records are available from the CLI.

```sh
alphazonai factors list --validation eligible
alphazonai factors list --origin public --q 'Alpha #101'
alphazonai factors show --revision "$REVISION_ID"
alphazonai runs start --id "$NEXT_RUN_ID" --start 2026-10-08 --end 2026-10-15 \
  --max-candidates 8 --max-model-calls 40 --parent-revisions "$PARENT_IDS_JSON"
```

`PARENT_IDS_JSON` is a JSON array of exact library IDs. One compatible parent enables mutation. Two distinct compatible parents also enable crossover and crossover followed by mutation. Read `parentSelection.skipped` in the run report for requested revisions the run could not use. Offspring go through the run’s usual checks and scoring.

In export schema 5, `factors` contains the elites and `lineage` contains all revisions from settled generations. Follow `parentLibraryIds` to a `libraryId` in that lineage or an `id` in `libraryAncestors`. Each external ancestor includes its pinned definition, provenance and any evaluation recorded by its source run. `sourceCatalogQueries` contains the exact catalog selection once per source run that recorded a query.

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

A strategy request uses a completed run with elite factors, a new strategy UUID and a target with the backtest role. Choose target IDs from `strategies targets`. Backtest start and exclusive end are UTC dates (`YYYY-MM-DD`), with start at or after the research end. Strategy writes use the strategy token. If the run contains more than one eligible group, select it with `--evaluation-mode` and `--signal-kind` (binary or continuous).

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

For a single question, configure a default model and generate a review UUID. Supply the main report and up to seven distinct comparison reports. Omit `--language` and `--objective` to use review settings.

```sh
alphazonai performance review --id "$LIVE_REPORT" --with "$PAPER_REPORT" \
  --review "$REVIEW_ID" --language en --token-file strategy.token \
  --objective "Did costs explain the difference? Evaluate changing the entry threshold."
alphazonai performance review-wait --review "$REVIEW_ID"
```

The default `--kind question` answers the specified question. Use `--kind full` for diagnosis and decisions about strategy, portfolio and parameters. A fee summary needs no model. Set `--date` to select a Shanghai calendar day.

```sh
alphazonai performance review --id "$REPORT_ID" --kind fees --date 2026-10-08 \
  --review "$FEE_REVIEW_ID" --token-file strategy.token
alphazonai performance review-show --review "$FEE_REVIEW_ID"
```

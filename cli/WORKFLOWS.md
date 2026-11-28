# AlphaZonai external agent CLI

Use the CLI from the same release as the service. The command examples assume
`node cli/alphazonai.mjs` is installed as `alphazonai`. No dependency install is
needed for this CLI. The default origin is `http://127.0.0.1:8787`.
Pass `--url` for another instance. Use HTTPS for non-loopback addresses.

## Output and discovery

- `alphazonai schema` lists all commands with option types and documented access.
  `alphazonai schema strategies push` scopes discovery to one command.
- `doctor` reads advertised models and targets. It does not start a research
  run, spend model quota, validate tokens, or prove a receiver is reachable.
- Successful commands emit one `{ok:true,contract:1,data,meta}` object to stdout.
  With `--pretty` the JSON is indented. Errors emit one
  `{ok:false,contract:1,error:{code,message,...}}` object to stderr and exit
  nonzero: 2 input/output, 3 API or missing evidence, 4 transport/response, 5
  wait timeout, 1 unexpected. Check both exit code and the terminal state.
- Add `--dry-run` to preview a write locally. A settings preview shows the
  section URL and field names. Credentials for protected writes are read from
  `--token-file FILE` on submission.
- Watched terminal run states: completed, failed, stopped; paused also returns.
  Strategy states: validated or failed. Staging states: staged or failed.
  Timeout is local only. To resume observation use the same IDs.
- `--output` on an export writes the raw artifact at an exclusively created
  path. Without it, inspect `data` in the JSON envelope.

## Settings

Use the service's loopback address, an SSH tunnel or its Cloudflare Access HTTPS
address. Each update changes one section. Include only the fields you want
to change. A supplied `targets` array replaces the receiver list.

```sh
alphazonai settings get --pretty
alphazonai schema settings set
alphazonai settings set --section model --file private-model.json
alphazonai settings set --section nautilus --file receivers.json
printf '%s\n' '{"enabled":true,"time":"09:30"}' | alphazonai settings set --section review --file -
printf '%s\n' '{"catalog":"/mnt/market-data"}' | alphazonai settings set --section data --file -
```

To enable Cloudflare Access, first use the local dashboard or CLI to set
`accessTeam` to your team's slug and `accessAud` to the application's Audience
(AUD) tag in **Data settings**. Clear both fields to disable remote settings.
Sign in to the protected address, then pipe the application's JWT to the CLI.
Use a file for the JSON update when the token comes from stdin.

```sh
cloudflared access login "$APP_URL" >/dev/null
cloudflared access token --app "$APP_URL" | alphazonai settings get --url "$APP_URL" --token-file -
cloudflared access token --app "$APP_URL" | alphazonai settings set --url "$APP_URL" --token-file - --section review --file review.json
```

An OpenAI connection file contains `action` set to `connect` and a `key`.
For ChatGPT, submit `{"action":"chatgpt-start"}` and open the device URL from
`data.model.chatGPT` once its status is `waiting`. After connecting, select
a model from `models list` with the `defaults` action. A receiver update
contains `targets` using the local or SSH target format. [Strategy delivery](../docs/strategy-delivery.md)

## From research to staging

The dates below are illustrative. Choose ranges known to be in the Catalog.
Replace variables with the actual generated UUIDs and IDs returned by targets.

Use `--data-file FILE` (or `-` for stdin) for the native NautilusTrader catalog
query. For example, this `query.json` requests trade ticks across the catalog.

```json
{"data_cls":"nautilus_trader.model.data:TradeTick"}
```

Supply native `identifiers` when the run calls for particular instruments or
full bar type IDs. NautilusTrader selects the query backend. Its Rust backend
accepts a SQL predicate in `where`. For Arrow reads, use a native
`filter_expr` such as `field("ts_event") > 0`. Omitting the file queries
`Bar` across instruments and bar types. Set the research window with
`--start` and `--end` (exclusive), using
UTC dates or precise timestamps such as `2026-10-01T09:30:00.000000001Z`.
The prediction horizon is measured in minutes. Use `--target-field FIELD`
to calculate time-series returns from a numeric field in the selected records.
For custom data that identifies instruments with its own column (for example,
`series_id`), pass `--instrument-field series_id` to score within each series.

```sh
alphazonai doctor
alphazonai id
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --data-file query.json --direction-file direction.txt --dry-run
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --data-file query.json --direction-file direction.txt --token-file agent.token
alphazonai runs wait --id "$RUN_ID" --wait-ms 30000
alphazonai runs get --id "$RUN_ID"
alphazonai strategies targets
alphazonai id
alphazonai strategies build --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$BACKTEST_TARGET" --start 2026-10-08 --end 2026-10-15 --token-file strategy.token
alphazonai strategies wait --id "$RUN_ID" --strategy "$STRATEGY_ID"
alphazonai strategies export --id "$RUN_ID" --strategy "$STRATEGY_ID" --output strategy.json
```

The run report records the query, observed timestamps, available feature
columns and number of rows with forward returns. An empty result and a result
with no usable forward returns each stop the run before factor generation.
A failed Nautilus query reports the underlying error. Each candidate declares
`time_series` for an instrument's own signal or `cross_sectional` for relative
ranking. To apply one mode throughout a run, pass
`--evaluation-mode time_series` or `--evaluation-mode cross_sectional`.
Time-series runs read only the requested native event stream. Cross-sectional factors use
each instrument's last received quote at shared UTC decision times, including
when the source events arrive at different times. Use
`--decision-interval-seconds 5 --max-quote-age-seconds 2` for five-second
decisions with quotes up to two seconds old. The default interval is 60 seconds
and the default maximum quote age is one interval. Both the decision and its
horizon need fresh quotes.

After a separate request to stage the validated version:

```sh
alphazonai strategies push --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$DEPLOY_TARGET" --dry-run
alphazonai strategies push --id "$RUN_ID" --strategy "$STRATEGY_ID" \
  --target "$DEPLOY_TARGET" --token-file strategy.token
alphazonai strategies wait --id "$RUN_ID" --strategy "$STRATEGY_ID" --target "$DEPLOY_TARGET"
```

Verify the returned receipt has `status: staged` and `activated: false`.
Distinguish a failed or unknown outcome from a completed action.

## Paper and live performance

Export a snapshot from an existing Nautilus node as described in
[performance and trade review](../docs/performance.md). Import it using the
strategy token and retain the report ID returned by the service.

```sh
alphazonai performance import --report-file report.json --token-file strategy.token
alphazonai performance list
alphazonai performance show --id "$REPORT_ID"
```

Retry an interrupted import with the same file. Each new capture gets its own
report ID, so earlier snapshots remain available.

The review list shows the daily schedule status and IDs for automatic and
manual reviews. Use one of those IDs to read the findings.

```sh
alphazonai performance review-list
alphazonai performance review-show --review "$REVIEW_ID"
```

For a manual review, choose a default model in Settings or through `settings set`.
For the saved review language and objective, omit those options. Use a fresh review
UUID and optionally add comparison reports and a question. Reuse the review UUID
and identical inputs if the response is lost.

```sh
alphazonai performance review --id "$LIVE_REPORT" --with "$PAPER_REPORT" \
  --review "$REVIEW_ID" --language en --token-file strategy.token \
  --objective "Did costs explain the difference? Evaluate changing the entry threshold."
alphazonai performance review-show --review "$REVIEW_ID"
```

`diagnosing` and `deciding` are in progress. A completed review includes a
judgment for the strategy, portfolio and parameters. A failed second stage
preserves the first stage's diagnosis.

## Design references

The [official Lark CLI](https://github.com/larksuite/cli) informed the
discoverable schema, write previews, and distinct JSON success/error streams.
The [Agent Skills specification](https://agentskills.io/specification)
informed the trigger description and the split between the concise skill
and workflow detail. AlphaZonai keeps authenticated workflows explicit and
does not expose a generic API passthrough or activation command.

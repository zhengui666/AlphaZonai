# AlphaZonai

Use NautilusTrader catalog data to count events, retest an existing formula, or search for new factors. Codex App Server runs model turns. AlphaZonai records requests, measurements and job checkpoints in SQLite. The dashboard shows the evidence in English or Simplified Chinese.

| Question | Command | Model access | Observations used |
| --- | --- | --- | --- |
| How often does the price rise five minutes after a drop? | `events stats` | None | All eligible events in the requested interval |
| How did this exact revision perform? | `factors evaluate` | None | One measurement over the requested interval |
| Which new formulas should we investigate? | `runs start` | Required | First 75% for discovery, final 25% for a frozen shortlist |

Research ends with a report or export. Strategy delivery and performance review have separate commands and permissions.

## Run

Replace `TAG` with a published image tag. Mount the existing NautilusTrader
catalog read-only and start this release with a new persistent state volume.

```sh
docker run --rm --name alphazonai -p 127.0.0.1:8787:8787 \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -v alphazonai-state-v3:/state \
  --mount type=bind,source="$PWD/catalog",destination=/catalog,readonly \
  ghcr.io/zhengui666/alphazonai:TAG
```

Open http://127.0.0.1:8787. The Linux host must allow nested user and network
namespaces for Bubblewrap. The Docker flags permit the nested sandbox; the
service does not run privileged. Run only on a self-hosted machine you control.
Without a functioning sandbox, the research run stops before asking the model.

## Settings

Open **Settings** on the service host or through an SSH tunnel. For remote
access, enter the Cloudflare Access team name and application Audience (AUD)
tag in **Data settings**, then sign in at the protected HTTPS address. The CLI
reads and updates the same settings. [Open local settings](http://127.0.0.1:8787/#settings)

| Section | What you can do |
| --- | --- |
| Model settings | Connect OpenAI or ChatGPT and choose a default model, reasoning effort and service tier. Override all three for Lead, Research, Coder or Reviewer. View cumulative token usage by connection and model. |
| NautilusTrader settings | Select the Python interpreter, configure local and SSH strategy targets, and set the strategy token for delivery and performance uploads. |
| Performance review settings | Enable daily reviews (off by default), set the Shanghai time (default 08:00) and choose the review language and objective. |
| Data settings | Set the Nautilus catalog, local and public factor manifests, state directory, server address and port, research agent token and Cloudflare Access application. |

```sh
alphazonai settings get
printf '%s\n' '{"time":"09:30","language":"en"}' | alphazonai settings set --section review --file -
```

Settings are stored in `state/settings.json` relative to the native service's
working directory, or in `/state/settings.json` inside the container. The address, port and state directory take effect on restart. Model credentials come from the saved settings.

**Changing releases.** This version uses CLI contract 3, state protocol 3 and factor export schema 5. Keep the old state directory separate. Stop the previous scheduler and resolve any pending external deliveries before switching. Start the matching service, CLI, dashboard and receivers, then configure the catalog, models and permissions again. The service rejects old state and creates a new `alpha.sqlite` in an empty directory. To roll back, stop writes first and use the previous release with its own directory. A rollback cannot undo external deliveries.

Each research role inherits the run's default model settings until you save an override.
New runs retain their selected connection, model, effort and service tier on restart.
The settings page and `alphazonai models list` show each account's available options.
Use the device code for ChatGPT or connect an API key. Each connection uses
a separate Codex home under the state directory. Keep both directories private.

The image pins Codex through the npm lockfile. Node starts it inside Bubblewrap.
Use `GET /api/runtime` to check the version, connections and job counts.
`ALPHA_MODEL_CONCURRENCY` sets the parallel turn limit per connection (default 8).
A missing model leaves fixed evaluations, event statistics and fee summaries available.

After an interrupted turn, AlphaZonai checks Codex history before resending.
One automatic resend may incur a duplicate charge. A second uncertain result
blocks the job. Inspect it with `alphazonai calls list --run "$RUN_ID"` and
`alphazonai calls show --id "$CALL_ID"`. Use `calls resolve --id "$CALL_ID" --action fail`
to record failure or `--action retry` to authorize one more attempt. Use
`--auth strategy` for a strategy or performance review. An uncertain strategy
delivery always requires checking the receiver before further action.

## CLI and external agents

Use the [external agent skill](SKILL.md) and the [CLI workflows](cli/WORKFLOWS.md).
The standalone `cli/alphazonai.mjs` from the release works with Node.js 24,
without installing application dependencies. The same executable is installed
as `alphazonai` in the service image. To list runs in the container above, use

```sh
docker exec alphazonai alphazonai runs list
```

For each command below, use a fresh UUID from `alphazonai id` (the `data.id` field). The examples assume a bar catalog. Use `--data-file FILE` to select native data classes and specific streams. Times include the start and exclude the end.

```sh
alphazonai events stats --id "$EVENT_ID" --start 2026-10-01 --end 2026-10-08 \
  --target-field close --drop-threshold 0.02 --horizon 5
alphazonai evaluations wait --id "$EVENT_ID"

alphazonai factors list
alphazonai factors evaluate --id "$MEASUREMENT_ID" --revision "$REVISION_ID" \
  --start 2026-10-08 --end 2026-10-15 --horizon 5
alphazonai evaluations wait --id "$MEASUREMENT_ID"

alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --direction "Test whether a high-volume reversal persists" --generations 1 \
  --max-candidates 6 --max-model-calls 32 --parallel 2 --dry-run
```

The last command previews a request locally. Remove `--dry-run` to submit it. One generation includes the initial candidates. The model limit counts logical submissions, including reviews and repairs. Transport retries and token usage appear separately. Public lookup and local factor search require `--web-research` and `--local-factor-search` respectively. The configured model provider still receives prompts during exploration.

Use `runs start --single-model` to apply one model, effort and tier to every research role for that run. Otherwise saved role profiles take precedence. Version 6 exports include `modelUsage` by connection, model, role and first or later attempt on a thread. The weighted hit rate divides reported cached input tokens by reported input tokens. Check `missingUsage` before comparing runs.

Use `alphazonai evaluations batch --file batch.json` or POST `/api/evaluations/batch` with an object containing an `items` array of ordinary evaluation requests. Give each item a unique UUID. Identical normalized scopes share one preparation and run sequentially. The response lists the IDs in request order. Read each with `evaluations wait`. Repeating an unchanged request with the same ID reuses the stored measurement. Each new measurement records overlapping time windows in this SQLite store, including prior discovery, confirmation and evaluation windows. A time intersection alone cannot establish identical sample membership. See the [offline diagnostics guide](docs/research-diagnostics.zh-CN.md) for matched baselines, delay sensitivity and multiple comparisons.

Inspect the original and executed event conditions, missing labels, and independent support in the report. A repeated interval is a repeat measurement. A favorable score alone does not establish an independent result or a trading return.

[Example factor manifest](examples/bar-factors.json) · [Research examples](cli/WORKFLOWS.md#choose-a-measurement)

Use `--url` to select another instance. For settings behind Cloudflare Access,
pass the application's user JWT with `--token-file FILE`. Research and strategy
writes use the corresponding token set in the dashboard.
[CLI and reporting design](docs/agent-cli-design.md)

## Strategy delivery

Open **Backtests** in the dashboard to browse strategies by research run.
Select a strategy to see its NautilusTrader backtest, including P&L by currency,
return statistics and order activity.

Configure separate local or SSH targets and complete a native backtest before pushing
an inactive package. See [strategy delivery](docs/strategy-delivery.md) for the
operator configuration, protocol and runtime requirements.

## Development

Use Node.js 24, Python 3.12, Bubblewrap and a Linux host that permits user namespaces. In a Python virtual environment run

```sh
npm ci --ignore-scripts
python3 -m pip install -r quant/requirements.txt
npm run typecheck
npm test
npm start
```

The full CI suite enables `ALPHA_TEST_SSH=1` and requires OpenSSH for the temporary receiver fixtures. The same built image passes HTTP and isolated scoring checks before it can be published. [Performance reports and daily reviews](docs/performance.md)

[重构范围与测试记录（中文）](docs/refactor-validation.zh-CN.md)

## Skills and source

[External Agent skill](SKILL.md) · [Method mapping](docs/method-mapping.md) ·
[Research measurement rules](docs/design.md) ·
[Previous independent Nautilus skill](https://github.com/zhengui666/nautilus-quant-research)

Based on [Cognitive Alpha Mining via LLM-Driven Code-Based Evolution](https://aclanthology.org/2026.acl-long.538/).
The application implements the search method. It does not reproduce the authors'
market data, trained models, backtest results, or returns.

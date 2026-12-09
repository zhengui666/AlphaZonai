# AlphaZonai

CogAlpha search and evolution on Pi Durable, with NautilusTrader market data.

- Use the CLI to start, pause, stop and resume research runs.
- Read charts and reports in the Web dashboard, configure the service in Settings and request AI performance reviews.
- Follow the Lead’s research briefs, parallel Miner and Reviewer sessions, and each factor revision back to its parents and operator Skill.
- Search the Factor Library for saved revisions and pinned public definitions, inspect their code and select parents for a later run.
- Inspect each generation’s factor scores, coverage and selected elites.
- Export research factors or generate a free-form native Nautilus strategy.
- Backtest on one configured instance and stage an inactive package on another.
- Schedule separate daily AI reviews of paper and live trading. Each reviews the previous day's strategy, portfolio and parameters down to native fills. See [performance and trade review](docs/performance.md).
- English and Simplified Chinese.

## Run

Replace `TAG` with a published image tag. Mount the existing NautilusTrader
catalog read-only and keep a persistent state volume.

```sh
docker run --rm --name alphazonai -p 127.0.0.1:8787:8787 \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined \
  -v alphazonai-state:/state \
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
| Model settings | Connect OpenAI or ChatGPT and choose a default model, reasoning effort and speed. Override all three for Lead, Research, Coder or Reviewer. View cumulative token usage by provider and model. |
| NautilusTrader settings | Select the Python interpreter, configure local and SSH strategy targets, and set the strategy token for delivery and performance uploads. |
| Performance review settings | Enable daily reviews, set the Shanghai time (default 08:00) and choose the review language and objective. |
| Data settings | Set the Nautilus catalog, local and public factor manifests, Pi state directory, server address and port, research agent token and Cloudflare Access application. |

```sh
alphazonai settings get
printf '%s\n' '{"time":"09:30","language":"en"}' | alphazonai settings set --section review --file -
```

Settings are stored in `state/settings.json` relative to the native service's
working directory, or in `/state/settings.json` inside the container. When
upgrading from environment variables or a `.env` file, enter those values in
Settings and reconnect your model provider.
Changes to the address, port and Pi state directory apply after restart.
Selecting a different state directory opens the history in that directory.
To keep the current history there, move the database and research files while
the service is stopped. The settings file stays in its fixed location.

Each research role inherits the run's default model settings until you save an override.
New runs record the resolved choices and reuse them on resume. **Provider default**
leaves speed to the provider. The settings page and `alphazonai models list` show
which models offer **Standard**, **Fast** and **Ultrafast**. Access to faster
tiers depends on your account. [ChatGPT speeds](https://learn.chatgpt.com/docs/agent-configuration/speed) · [OpenAI API Fast](https://openai.com/api-fast-mode/) · [OpenAI API Ultrafast](https://developers.openai.com/api/docs/guides/ultrafast-mode)

## CLI and external agents

Use the [external agent skill](SKILL.md) and the [CLI workflows](cli/WORKFLOWS.md).
The standalone `cli/alphazonai.mjs` from the release works with Node.js 24,
without installing application dependencies. The same executable is installed
as `alphazonai` in the service image. To list runs in the container above, use

```sh
docker exec alphazonai alphazonai runs list
```

To select research inputs, pass a native NautilusTrader catalog query with
`alphazonai runs start --data-file FILE`. The file selects a data class and
optional identifiers, such as full bar type IDs. Omitting it queries bars
across the configured catalog for the requested interval. Runs search arXiv,
Crossref and GitHub alongside prior runs and configured factor libraries.
The Lead can request a follow-up search for a specific gap. Add a local or
public manifest in **Data settings** to include a particular library.
Open **Factor benchmarks** for search queries, cited research leads and
comparisons on common observations. A matched preprint and journal article
share one entry with links to both sources.
[Example bar factor manifest](examples/bar-factors.json) · [Research workflow examples](cli/WORKFLOWS.md#from-research-to-staging)

Use `runs start --shadow-minutes N --shadow-incumbent ID` to compare mined
challengers with a designated research reference on prospective catalog data.
The optional run reports quote-based measurements through the existing CLI.
[Shadow comparison workflow](cli/WORKFLOWS.md#compare-challengers-in-shadow)

Use `--url` to select another instance. For settings behind Cloudflare Access,
pass the application's user JWT with `--token-file FILE`. Research and strategy
writes use the corresponding token set in the dashboard.
[CLI and reporting design](docs/agent-cli-design.md)

## Strategy delivery

Open **Portfolios** in the dashboard to browse strategies by research run.
Select a strategy to see its NautilusTrader backtest, including P&L by currency,
return statistics and order activity.

Configure separate local or SSH targets and complete a native backtest before pushing
an inactive package. See [strategy delivery](docs/strategy-delivery.md) for the
operator configuration, protocol and runtime requirements.

## Skills and source

[External Agent skill](SKILL.md) · [Method mapping](docs/method-mapping.md) ·
[Development and API](docs/design.md) ·
[Previous independent Nautilus skill](https://github.com/zhengui666/nautilus-quant-research)

Based on [Cognitive Alpha Mining via LLM-Driven Code-Based Evolution](https://aclanthology.org/2026.acl-long.538/).
The application implements the search method. It does not reproduce the authors'
market data, trained models, backtest results, or returns.

# Configuration
Configure the instance through the Settings page or the same HTTP/CLI contract. Treat provider access, strategy-write authorization, target metadata and process resources as distinct concerns.

## Model connection and roles

Open Settings locally. Connect ChatGPT via the official device flow or an OpenAI API key. Use the model list returned for that connection, then select the default model, effort and service tier. Set optional per-role overrides for `lead`, `research`, `coder`, `diagnostician`, `reviewer`, `translator`.

```sh
alphazonai models list --format text
alphazonai settings get --format text
alphazonai settings get --profile coder --format text
```

Example JSON for `settings set --section model --file model.json` (replace the model ID using the actual list):

```json
{"action":"set-default","connection":"chatgpt","model":"MODEL_ID"}
```

To set a role use `set-profile` with `profile`, `connection`, `model`, optional `effort`, `serviceTier`. `clear-profile` restores inheritance. The translator's inherited effort can default to `low` if supported. `start-chatgpt-login` / `cancel-chatgpt-login` manage device flow; `connect-api-key` / `disconnect-api-key` and `disconnect-chatgpt` manage the separate provider connections. Use the UI for secrets when possible. Never commit a key or token to the repository.

The server validates native Codex models and supported effort/tier against its provider catalog; custom API model IDs are free-form and the upstream provider determines support. Changing a billable account can invalidate earlier call authorization. An outstanding job may need reconciliation, rather than automatically retrying an ambiguous call on a different account.

## Provider priority and automatic failover

Settings → Models → Third-party providers supports user-configured OpenAI-compatible API base URLs, private API keys, Responses and Chat Completions protocols, and schema/object/prompt structured-output modes. The base URL defaults to `https://api.openai.com/v1` and can be edited. No supported model list is required: enter any model ID in the default or task settings. Model outputs are validated even in prompt-only mode. Enter a new key when the endpoint changes. A direct OpenAI Responses endpoint is separate from Codex API-key login; consult OpenAI's current credit terms. Third-party requests include the assigned research input; use trusted providers.

In Automatic failover, add only authorized providers to the queue, reorder them from highest to lowest priority, set the quota thresholds and explicitly enable/save. The default is disabled. Native connections match model, effort and service tier. A custom provider uses the task model ID as-is unless an explicit fallback model and effort are configured for switching to it. Direct APIs use the standard service tier; incompatible effort is still skipped. The default ChatGPT five-hour/weekly thresholds of 95%/98% follow [CC Switch's quota protection](https://github.com/farion1231/cc-switch/blob/main/src-tauri/src/proxy/codex_quota_protection.rs). Known official usage at or above the threshold is skipped until the next refresh/reset; definitive quota and rate-limit rejections move to the next compatible provider (with cooldown), then return to higher priority when eligible. An unknown outcome, transport interruption, unconfirmed billing outcome, or changed account authorization does not automatically resend to another provider. A direct provider cannot reconcile an unknown remote outcome through a portable history API.

New studies freeze their eligible route/model/account references; existing studies retain their prior configuration, and switching credentials requires authorization. Attempts record the actual provider and model separately, including failed calls. Selecting a paid fallback can incur charges, and using an alternate model can change research results. No paid fallback is enabled by default.

CLI actions: `save-provider` (id, name, apiKey, protocol; optional baseUrl/structuredOutput/fallbackModel/fallbackEffort), `delete-provider` (id), and `set-routing` (enabled, order, fiveHourThreshold, weeklyThreshold). A provider connection identifier is `provider:<id>`. Keep keys out of shell history and repositories.

## Nautilus targets and strategy token

Choose a random private strategy token in Settings. It authorizes literature/study submissions, model-call inspection/resolution and performance imports. It is not an OpenAI API key. The readable settings view reports whether the token is configured, not its value.

The Nautilus section has `python`, `targets`, `targetsRevision`, `strategyToken`. For the image use the installed `python3`; targets are local and their role is `backtest`. A target entry (not a full receiver profile) is:

```json
{
  "id":"example-l1",
  "label":"Example L1 quotes",
  "kind":"local",
  "roles":["backtest"],
  "profile":"/catalog/profiles/example.json",
  "marketContext":"USD equities, dated L1, actual quote units."
}
```

Target ID must match `[A-Za-z0-9][A-Za-z0-9_.-]{0,79}`. IDs must be unique; profile path must be absolute and visible inside the receiver. When updating the full target list, include the latest `targetsRevision` alongside `targets` or the write rejects; merge your change with the existing list instead of wiping unrelated targets.

```sh
alphazonai strategies targets --format text
alphazonai strategies targets --target example-l1 --format text
```

The target summary reports its revision, admitted dates, data classes, name count, fee, latency, Nautilus version, optional quote-sampling/observation flags and errors. See [Historical data & targets](/data/) for the profile.

## Data, web and persistence

| Field | Default | Meaning |
|---|---|---|
| `catalog` | `/catalog` | Default data location shown in settings; profiles define actual replay inputs |
| `stateDir` | `/state` in Docker; `state` from source | Persistent settings/workflow and provider state |
| `host` | `0.0.0.0` in container, `127.0.0.1` from source | Bind address |
| `port` | `8787` | HTTP port |
| `accessTeam` / `accessAud` | unset | Optional Cloudflare Access team and application audience for remote settings |

The review section has `enabled` (false by default), `time` (08:00), `language` (`zh-CN` or `en`), `objective`. It schedules reviews of imported reports, not trades.

## Runtime resource controls

These environment variables are read by the service. Set them in the container deployment, not in a public document containing credentials.

| Name | Default / purpose |
|---|---|
| `ALPHA_MODEL_CONCURRENCY` | 4 model calls per connection lane; positive integer override |
| `ALPHA_BACKTEST_CONCURRENCY` | 1–4 by available memory/CPU (~3 GiB per slot); positive integer override |
| `ALPHA_SCREEN_CONCURRENCY` | Optional capacity for locally configured `screen-*` targets |
| `ALPHA_BACKTEST_TIMEOUT_SECONDS` | 900; isolated replay timeout |
| `ALPHA_UNPAYWALL_EMAIL` | Optional contact email for Unpaywall literature lookup |
| `ALPHAZONAI_TRUSTED_FACTOR_IMPORT` | Unset; opt in with `1` for loopback trusted manual factor import |
| `ALPHA_PDF_FAKE_IP` | Unset; only use with trusted transparent proxy synthetic DNS in 198.18.0.0/15 |

Increasing concurrency can exhaust memory/I/O and reduce throughput. Measure realistic catalogs and preserve headroom. Changing deployment-level variables usually requires a controlled restart. Start with defaults; increase only when measured resource capacity supports it.

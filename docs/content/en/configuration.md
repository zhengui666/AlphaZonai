# Configuration

Open Settings on the local instance. Configure the model connection, strategy token, native replay targets, reviewer and runtime separately.

## Model connections

| Connection | Authentication | Model selection |
|---|---|---|
| ChatGPT | Official Codex device login | Native catalog returned by the account |
| API key | Codex API-key connection | Native catalog |
| Third-party provider | Direct OpenAI-compatible endpoint and key | Free-form model ID |

Add a direct provider with these fields: name, API key, base URL (default `https://api.openai.com/v1`), protocol (`responses` or `chat-completions`), and structured output (`json-schema`, `json-object`, or `prompt`). Supply the API base, not the full operation URL. HTTPS public endpoints and explicit HTTP loopback are supported; private non-loopback addresses are rejected. Direct providers have no mandatory model catalog. Enter the exact upstream model ID when assigning the default or role. Direct requests validate structured output locally and use standard service tier. Re-enter the key when changing the endpoint.

```sh
alphazonai models list --format text
alphazonai settings get --format text
alphazonai settings get --profile coder --format text
```

Example `model.json` for `alphazonai settings set --section model --file model.json`:

```json
{"action":"set-default","connection":"chatgpt","model":"MODEL_ID"}
```

For per-role choice use `set-profile` with `profile`, `connection`, `model`, optional `effort` and `serviceTier`. Use `clear-profile` to inherit the default. Native models must support the chosen effort/tier. The translator can inherit low effort if provided.

## Automatic failover

Settings → Models → Automatic failover. Add configured connections to the priority queue; drag or reorder as desired and enable routing. Disabled by default.

| Event | Result |
|---|---|
| Official ChatGPT quota reaches five-hour 95% or weekly 98% (defaults) | Skip until eligible; thresholds are editable |
| Definitive quota/rate-limit rejection | Cooldown; next compatible route |
| Higher-priority route recovers | Subsequent eligible requests use it |
| Transport interruption or unknown remote outcome | Reconcile the original attempt; automatic resend stops |
| Credentials changed | Existing authorization must be reconciled |

Native fallback requires the same model, effort and compatible tier. A direct provider may use the selected model ID or an explicit fallback model/effort when switching to it. New studies freeze eligible routes and account references. Review each provider's billing before enabling paid fallback. Direct API usage and Codex API-key usage can have different credit terms.

Model CLI actions: `save-provider`, `delete-provider`, `set-routing`. Provider identifiers use `provider:<id>`. Routing accepts `enabled`, `order`, `fiveHourThreshold`, `weeklyThreshold`. Prefer entering secrets in the UI.

## Historical target

Set a strategy token for writes and model-call inspection, separate from model keys. Register a local Nautilus profile:

```json
{
  "id":"equity-l1",
  "label":"Equity L1",
  "kind":"local",
  "roles":["backtest"],
  "profile":"/catalog/profiles/equity.json",
  "marketContext":"USD equity quotes"
}
```

Use an absolute, container-visible profile path. IDs contain 1–80 letters, digits, dots, underscores or hyphens, starting with a letter or digit. Target list writes include current `targetsRevision`; preserve other entries. See [profile format](/data/).

```sh
alphazonai strategies targets --target equity-l1 --format text
```

## Other settings

| Setting | Default |
|---|---|
| `host`, `port` | Container `0.0.0.0`, source loopback; 8787 |
| `stateDir`, `catalog` | Container `/state`, `/catalog` |
| `accessTeam`, `accessAud` | Optional remote settings Cloudflare Access JWT |
| Review | Disabled; 08:00; configurable language and objective |
| `ALPHA_MODEL_CONCURRENCY` | 4 per connection lane |
| `ALPHA_BACKTEST_CONCURRENCY` | 1–4 by CPU and ~3 GiB available per slot |
| `ALPHA_SCREEN_CONCURRENCY` | Optional separate `screen-*` capacity |
| `ALPHA_BACKTEST_TIMEOUT_SECONDS` | 900 |
| `ALPHA_UNPAYWALL_EMAIL` | Optional literature lookup contact |
| `ALPHAZONAI_TRUSTED_FACTOR_IMPORT` | Unset; 1 enables trusted loopback import |

Restart for startup environment/host/port changes; tune concurrency from measured memory and I/O.

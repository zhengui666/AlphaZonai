# Native strategy delivery

AlphaZonai uses Pi Durable to turn factor research into a complete native
NautilusTrader strategy, not to select a fixed strategy family. It delivers the
same source and configuration the selected Nautilus backtest instance evaluated.
Backtest and deployment instances have separate configuration and may both be
remote.

## User workflow

1. Start research through the CLI and wait for a completed run with usable
   elite candidates. You can set an optional research direction at admission.
2. Use the CLI to choose a configured backtest target and a later UTC date
   range. Add a free-text strategy brief if useful. The model receives the
   original research direction and selected factor evidence.
3. The build inherits the run's connected provider (OpenAI API or ChatGPT via
   Pi's Codex OAuth), model, reasoning intensity and service tier. Defaults
   changed after the run do not alter a build. Pi Durable generates a standalone native Python module: strategy class, config class and configuration values. The code can implement any native strategy compatible with the available Nautilus data and dependencies; there are no built-in strategy presets.
4. The backtest target runs the requested module in an isolated NautilusTrader
   engine. Inspect the technical receipt and the exact source and configuration
   in the downloadable package.
5. Use the CLI to push an inactive package to an independently configured deployment target. The receiver checks that the source and config
   match the receipt, compiles syntax without importing it, and writes the
   native package atomically. The verified receipt says which instance staged
   it. It does not start a trading node or place any orders.
6. Activation is a separate operator action in the target Nautilus setup. Review
   source, configure live adapters/account/risk separately, then load the
   importable configuration in the existing Nautilus instance. A generated
   package is suitable for review and loading, not guaranteed profitable or
   approved for unattended live operation.

The model generates the source; it may use the studied factors or implement a different proposition. Review the source and holdout evidence to understand what was actually tested.

## Profiles and entry points

Use **Settings → NautilusTrader settings** to save the strategy token and
targets. Supply the same token to authorized CLI commands with
`--token-file FILE`. Run on a private interface, SSH forward, or authenticated
TLS proxy. Each target specifies its allowed operations and the receiver on
which they run. To apply the following object from a file, use
`alphazonai settings set --section nautilus --file targets.json`.

```json
{
  "targets": [
    {"id":"history","label":"Historical runner","kind":"local","roles":["backtest"],"profile":"/etc/alpha/history.json"},
    {"id":"runtime","label":"Remote strategy host","kind":"ssh","roles":["deploy"],"alias":"alpha-runtime","sshConfig":"/etc/alpha/ssh/config"}
  ]
}
```

A target can have both roles. An optional `marketContext` string on the
backtest registry entry describes available data streams and venue details for
the model, without sharing filesystem paths or credentials. For a remote target, pin the host key in the
client SSH config, and create a dedicated identity scoped to this receiver.
The private key stays on the AlphaZonai host. On the remote side, configure
OpenSSH to use a forced command with no interactive shell, TTY, agent or
port forwarding, for example:

```text
/path/to/python /path/to/strategy_receiver.py --profile /etc/alpha/receiver.json
```

Install the strategy receiver, worker and audit modules from the same
AlphaZonai release: `quant/strategy_receiver.py`, `quant/strategy_backtest.py`,
`quant/strategy_cash_audit.py`, `quant/session_policy.py`, and
`quant/strategy_session_audit.py`, and `quant/strategy_terminal_receipt.py`. Use NautilusTrader 1.231.0 in the receiver interpreter.
The Python environment should contain only runtime libraries, never secrets.
A local target uses the Python interpreter set in **NautilusTrader settings**,
read-only Catalog access and the same receiver. A remote backtest additionally needs Bubblewrap and a host policy
that allows the runtime to open isolated user/PID/network namespaces.
A stage-only target needs no Bubblewrap, Catalog, or market/exchange keys.
Capabilities are checked on both the sender and the receiver.

### Backtest profile

The `run` field is an operator-provided native Nautilus `BacktestRunConfig`.
Populate its data/venues and latency, fee or slippage settings as needed.
This server does not provide strategy presets or fabricate prices. The user
selects a later time window. The receiver substitutes its read-only catalog
mount, exclusive end and generated native strategy configuration. Do not
put account credentials or custom execution clients in the backtest profile.

```json
{
  "instance":"history",
  "allow":["backtest"],
  "catalog":"/catalog",
  "run":{
    "chunk_size":100000,
    "venues":[{"name":"HYPERLIQUID","account_type":"MARGIN","oms_type":"NETTING","starting_balances":["10000 USDC"]}],
    "data":[{"data_cls":"nautilus_trader.model.data:Bar","bar_types":["ASSET-PERP.HYPERLIQUID-1-MINUTE-LAST-EXTERNAL"]}]
  }
}
```

Replace the illustrative, neutral instrument identifier and settings with
your Nautilus catalog's native IDs. For other data types or multiple markets,
provide their native data configurations. Source and config must match those
available streams. Credentials never enter the backtest sandbox. It uses an
isolated network namespace, a read-only Catalog, no writable host mount, a
bounded scratch area and a bounded result pipe. The sandbox cannot make a
native same-process strategy mathematically trustworthy: malicious Python
could distort its own measurements. Review code and verify behavioral and
risk claims before activation. No paper- or live-account requests happen here.

### Optional native cash audit

For a simulated equity strategy using one cash account and one currency,
the operator can add `cash_audit_checkpoints` to its backtest profile: an
ordered array of 2–256 absolute UTC nanosecond strings inside the replay
window. The first and last must strictly bracket all fills. Pick checkpoints
that do not share timestamps with fills; ordering a native cash snapshot
against a fill at the same timestamp is ambiguous and the audit rejects it.
Configure `"requireCashAudit": true` on the corresponding AlphaZonai
backtest target to also reject a response from a receiver lacking the audit.

The worker reconciles the simulated account cash at the recorded checkpoints
against native fill amounts and **actual simulated charged commissions**, not
estimated spread. The receipt contains only version/status, scope, counts,
currency, opening and closing cash and charged commission; it does not include
an order ledger. A configured audit fails if checkpoints cannot be sampled or
cash cannot be reconciled. This is not a proof of market-data coverage,
session-close flatness, executable liquidity, or broker settlement. Profiles
without this audit keep their existing receipt, and staging is unchanged.

### Deployment profile and activation

```json
{"instance":"production-runtime","allow":["stage"],"staging_dir":"/srv/alpha-packages"}
```

Create a receiver-owned staging directory, distinct from any auto-load or
auto-restart directory. The receiver writes a directory named by the package
UUID with `alpha_strategy_<uuid>.py`, `importable-strategy.json` and
`strategy-package.json`. The unique module name lets a native instance load
more than one staged strategy without module collisions. Push does not
import or execute the source; only syntax and receipt checks occur.
At the intended Nautilus startup, explicitly add the staged directory to
that process's Python import path and add the config to its native
`ImportableStrategyConfig` list. Broker credentials are configured on the
existing live node and never travel through AlphaZonai.

## Durable operations, atomicity and protocol

- `GET /api/strategy-targets` exposes only permitted IDs, labels and roles.
- `POST /api/runs/:researchId/strategies` with Bearer token sends
  `{"action":"build","id":UUID,"target":backtestId,"start":"YYYY-MM-DD","end":"YYYY-MM-DD","brief":"optional instructions"}`
  or `{"action":"push","id":strategyId,"target":deploymentId}`. Reuse the
  same UUID on a retry of the same build. A settings mismatch is rejected.
- `GET /api/runs/:researchId/strategies?download=:strategyId` downloads the
  validated bundle; the existing run state and SSE expose persisted stage
  outcomes. The model does not choose the deployment target or initiate push.
- Pi Durable checkpoints generated source and configuration before native
  backtesting. Backtest is repeatable after interruption; only a complete
  receipt with actual simulated fills can be staged. This is a technical
  criterion, not a profitability threshold. Use separate risk evaluation.
- Receiver protocol v2 is one JSON request on stdin and receipt on stdout.
  The sender checks Nautilus version, operation, UUID, exact source and config.
  Stage compares them again and fails before disk publication if modified.
  Stage uses an atomic same-filesystem rename. The same UUID and same bytes
  can be retried; different content is never overwritten. The receiver is a
  user-controlled trusted endpoint, not an external attestation service.
- No unpublished strategy is automatically activated, and no account,
  leverage, adapter, position or live order state is modified.

## Verification

A CI round trip takes an unrestricted generated-style Nautilus Python module,
loads it in the isolated native backtest on a later data window, asserts native
simulated fills, then stages identical source and config in a separate target.
It checks altered-source rejection and repeated stage. A loopback OpenSSH
test exercises distinct target identities/forced commands through the actual
TypeScript transport. Neither test connects to a market or invokes a paid
model. A real-host rollout still needs its own receiver and compatibility
checks.

Pinned upstream:
[StrategyFactory](https://github.com/nautechsystems/nautilus_trader/blob/v1.231.0/nautilus_trader/trading/config.py),
[BacktestNode](https://github.com/nautechsystems/nautilus_trader/blob/v1.231.0/nautilus_trader/backtest/node.py).

### Optional regular-session backtest receipt audit

For quote-only equity backtests on one netting venue, the operator may put
`session_audit` in the **receiver profile**. Its fields are `version: 1`, an
operator-reviewed `calendar` identifier/version, `coverageSha256` for the
operator's session/source coverage evidence, `maxCloseQuoteAgeNs` (an absolute
duration in decimal nanoseconds, at most 60 seconds), and `windows` (one to
256 ordered nonoverlapping half-open UTC nanosecond string pairs inside the
replay interval). Set `requireSessionAudit: true` on the backtest target to
require the receipt, including when talking to an older receiver.

Source scope is explicit ordinary QuoteTick instruments only, not auction
trade messages or other streams. The worker rejects fills with an event or
processing timestamp outside a regular window, positions that do not net
flat by each window's exclusive close, and sessions without a witnessed valid
near-close quote (both source and processing timestamps within the same session) for each configured symbol. Its versioned receipt binds the
canonical policy hash and the operator-supplied coverage digest. The quote
witness is not a guarantee of continuous tape, and the audit records rather
than independently authenticates the coverage evidence digest. This is an
after-run fill/inventory audit, **not** order prevention, assessment of working
orders, or a deployment guarantee. Defaults and other market types are
unchanged; a cash audit may be requested independently.

Optionally add `noTrading` to the same operator profile policy with
`evidenceSha256` (the SHA-256 of separately retained prohibition evidence) and
`windows` (one to 256 sorted, nonoverlapping, half-open UTC nanosecond string
pairs, each wholly inside a single configured session). Include only intervals
known to prohibit all trading for the audited venue and instruments, ending
no later than the earliest time trading could be permitted, including at an
auction. The policy hash binds both fields; the receiver does not authenticate
the evidence itself. Any original fill with either timestamp in an interval
causes the replay receipt to be rejected. Close coverage requires a valid quote on both
clocks at or after the last such interval in the session, if one exists. Intervals do not split
sessions or change matching, and their end is not evidence of a reopening.
This is a backtest-only audit and does not change staging or the App API.

### Opt-in zero-fill replay diagnostics

Trusted lower-level backtest callers may send the optional boolean
`allow_zero_fills: true` in a schema 2 receiver request. The TypeScript
`callTarget` backtest caller opts in with its final argument,
`{allowZeroFills: true}`. Omitted or false retains the existing no-fills
failure. The existing strategy build API and UI do not opt in.

A native replay with no fills must process input and finish with flat
inventory and terminal orders (or no orders). A failed engine, empty
input, rejected/denied orders, unresolved orders or positions, and any
required audit failure remain errors. An accepted zero-fill receipt has
`metrics.filledOrders: 0` and `metrics.disposition: "completed_no_fills"`.
It records a completed replay, not a performance result, session-coverage
proof, validation of the strategy, or evidence eligible for staging.

### Opt-in native terminal evidence

A trusted receiver profile must set `allow_terminal_receipt: true` and
`terminal_receipt_source_sha256` to the SHA-256 of the reviewed strategy
source (UTF-8 bytes) to permit
`include_terminal_receipt: true` in a schema 2 backtest request. The internal
TypeScript `callTarget` opts in via its final argument,
`{includeTerminalReceipt: true}`; request-body metadata does not opt in, and
the existing build API and UI do not use this option. To accept a completed
zero-fill replay, additionally opt in to `allow_zero_fills` as described above.

The version 1 `metrics.terminalReceipt` is captured from the same engine run
before disposal. It includes native client order IDs, terminal statuses,
order times, fill event and trade IDs, fill quantities, prices, commissions,
and any still-open positions. Nanoseconds use decimal strings. Empty input,
duplicate, inconsistent or oversized evidence fails closed. The receipt
describes terminal engine state, not coverage, a flat-at-close session audit,
or strategy validation. Enable this only for operator-reviewed code within
this trust boundary. It omits performance statistics and cannot be used
for staging. The receiver does not enable these receipts for legacy requests.

### Local sealed-pair diagnostics

An operator can run `python quant/strategy_paired_diagnostic.py --profile /absolute/profile.json`.
This is a local interpreter command, not a receiver protocol kind, HTTP action, SSH
receiver command, or staging path. Use owner-only regular files for the profile
and manifest. In addition to the trusted backtest/terminal receipt configuration,
the profile sets `paired_diagnostic: {manifest, manifest_sha256}` with the manifest's
absolute path and exact byte digest. The command does not accept strategy, catalog,
or date inputs on stdin. It emits nothing on stdout if either arm fails.

The version 1 pinned manifest has `id` (UUID), `profileSha256`,
`inputSha256`, `runtimeSha256`, `start`, `end`, `research_end`, and
`arms: {candidate, control}`. Each arm has a distinct `id` and exact
`plan` in the existing receiver format. Both sources must match the trusted
terminal receipt source configured on the profile. The common profile hash
is the canonical hash of all profile fields except `paired_diagnostic`.
For offline provisioning, the module exposes `canonical_digest(profile)`,
`runtime_digest()`, and `snapshot_catalog(catalog, empty_directory)`
(the latter copies and hashes the exact relative file paths, lengths and bytes).
Only a small local Parquet catalog is supported (512 files and 64 MiB).
The catalog is copied once to private scratch, and the two existing isolated
backtest workers mount those same bytes read-only.

The response reports each arm's native fill counts, open inventory count,
flatness, and terminal order status. A completed no-fill is a native outcome,
not evidence for missing opportunities, feed completeness or identical budgets.
An unresolved terminal state marks the pair unresolved. The command does not
compare performance, emit P&L or a package, or mark either arm validated.

#### Optional loopback diagnostic API

This API is disabled by default. The Strategy Portfolios page offers a
collapsed Paired replay diagnostics panel only on loopback HTTP. Enter the
separate token to check status, then explicitly start the sealed pair. The
panel keeps the token only in page memory and clears it when closed. It is
intended only for a directly connected, single-owner loopback instance.
It does not accept forwarded connections or provide LAN, Docker gateway,
proxy, or remote access. Configure the process environment explicitly:

- `ALPHA_PAIRED_DIAGNOSTICS=1`
- `ALPHA_PAIRED_ORIGIN`: the exact loopback HTTP origin, including its
  port when non-default.
- `ALPHA_PAIRED_TOKEN_FILE`: absolute path to an operator-provisioned,
  owner-only token file (32–256 printable non-space ASCII characters,
  optionally ending with one newline). Use a distinct token from the
  general agent and strategy tokens. The app does not create, write or
  expose this credential.
- `ALPHA_PAIRED_PYTHON`, `ALPHA_PAIRED_PROFILE`: absolute paths to the local
  interpreter and sealed-pair receiver profile.
- `ALPHA_PAIRED_ID`, `ALPHA_PAIRED_MANIFEST_SHA256`: the one allowed pair ID
  and pinned manifest digest. Both are checked again by the local CLI
  before starting the native workers.

Both requests to `/api/portfolios?view=paired-diagnostics` require the
diagnostic bearer. A POST additionally requires same-origin browser
headers and JSON `{"id":"<the configured pair ID>"}`; it cannot supply
plans, paths, strategy flags, targets or dates. An authorized GET returns
only status and sanitized counts, not the manifest, plan, fills ledger or
performance. The separately protected state directory retains a one-shot
claim across restarts. An interrupted claim is not retried automatically.
Ordinary portfolio and run reads, exports, downloads, staging and settings
are unchanged.

### Optional post-replay settlement evidence

The native backtest protocol accepts `include_settlement_audit: true` only
with existing cash-audit checkpoints, a profile-pinned trusted strategy
source, and an explicit `settlement_audit` plus
`settlement_audit_sha256` in the receiver profile. The SHA-256 covers
canonical JSON (sorted keys, compact separators). This is a local
diagnostic caller option; the App, main strategy caller and paired model
do not request it. Its receipt omits performance statistics and is not
eligible for staging. Unrequested backtests remain unchanged.

Policy version 1 declares `calendarZone` (IANA timezone),
`calendarAsOfNs` (at or before replay start), `calendarEvidenceSha256`,
`availabilityEvidenceSha256`, `openingEvidenceSha256`,
`openingSettledCash`, and `sessions`. A session is
`[openNs, closeExclusiveNs, earliestCreditNs, knownCreditNsOrNull]` and
covers one distinct local trading date. Use absolute UTC integer
nanosecond strings; the fourth item is null if release time cannot be
verified. Earliest sale credit must be on a later local date. The operator
is responsible for authenticating the declared evidence; this checksum
does not certify an exchange calendar, release time, or broker policy.
Version 1 requires the explicitly settled opening balance to match the
opening simulated cash-account balance and does not model prior pending
credits or external deposits. No built-in settlement schedule is assumed.

The diagnostic audits the original native equity cash fills and commissions
across all admitted sessions without resetting balances. It classifies
simultaneous purchases as one group, does not assume that equal-clock
credits are available first, and keeps unverified credit release in the
uncertainty range. Results distinguish covered, insufficient, unresolved
and no purchases. It neither blocks nor changes orders, and its coverage
does not establish broker entitlement or packet/feed completeness.

### Local label-free quote formation comparison

This operator-only diagnostic uses the native causal per-instrument factor
evaluator before outcomes. It is not a prepared backtest, strategy benchmark,
API action, or staging path. Invoke with a private manifest and input and the
independently recorded manifest SHA-256:

```sh
python quant/formation_compare.py --manifest manifest.json \
  --manifest-sha256 <sha256> --input quotes.json
```

Version 1 uses a manifest with `version: 1`, `calendar` (identifier/version),
`coverageSha256` (identity of separately verified source/census coverage),
`inputSha256` (exact input file bytes), `startNs`, `endExclusiveNs`,
`maxAgeNs` (no more than 60 seconds), integer `quota`, `candidate` and
`baseline` (each has `source`, its UTF-8 `sourceSha256`, and `direction`
of 1 or -1), and `cells`. Each cell has exact UTC `decisionNs`, `dateNY`,
`censusAsOfNs` strictly before the decision, and `eligible` canonical
instrument IDs. Use an empty list only with a verified dated empty census;
use null for both census fields if census support is unknown. All clocks are
decimal-string nanoseconds.

The input is a JSON array of prepared point-in-time records with exactly
`instrument`, `decisionNs`, `tsEventNs`, `availableNs`, `bid_price`,
`ask_price`, `bid_size` and `ask_size`. Each quote must be fresh, positive
and noncrossed, and known strictly before its decision. Use genuine
availability clocks; a checksum binds bytes, not their truth or provenance.
Supply causal history rows separately from the frozen eligibility cells.
The worker sorts unique native int64 clock/instrument keys without clock
conversion or duplicate averaging, projects only quote fields and quote
midpoint, and runs the native causal per-instrument expression evaluator.
The factor compiler has no input mount; the trusted evaluator sees only
the private quote projection and supports trailing operators, not source-side
cross-sectional rank. All prices and sizes use fixed IEEE binary64 arithmetic,
including integer-only prefixes (integers not exactly representable are
rejected); decision, event and availability times stay exact signed int64. No labels, arbitrary prepared features or economic
observations are read. Support is single-CPU and capped at 256 cells,
50,000 rows, 8 MiB input and 30 seconds per factor.

Both rankings use the exact finite common set, oriented score descending
with canonical instrument identifier ascending for ties. Rows with declared
abstention are distinct from unexpected missing scores; missing census,
quote, or factor output makes the cell unknown, even if other names could
fill the quota. Known-but-insufficient support never silently lowers quota.
Results include counts, fixed-quota overlap and ordered membership digests
only, not selected names, factor values, returns, or fill assumptions.

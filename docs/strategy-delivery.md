# Native strategy delivery

A build turns confirmed factor revisions into a Python strategy for
NautilusTrader 1.231.0. SQLite stores the request, generated plan and
receipt. Backtesting and staging can run on separate hosts.

## Build and inspect a strategy

1. Choose a completed research run and a backtest interval starting at or
   after the end of the research window. Start and end are UTC dates. The end
   is exclusive.
2. Use `alphazonai strategies build` with the run ID, a new strategy UUID,
   target and dates. Add a brief if you have execution requirements. Select
   the source with `--evaluation-mode time_series|cross_sectional` and
   `--signal-kind continuous|binary` when more than one group qualifies.
3. The build uses the original connection, model, reasoning and service tier.
   It takes up to eight confirmed revisions from one group in frozen
   discovery order. Each includes its original direction, discovery and
   confirmation results, inputs and revision ID. Source longer than 12,000
   code points is omitted and flagged. A formula longer than 1,500 code
   points cannot be sent in full, so its revision is recorded in `skipped`.
4. Inspect the generated source and the native receipt under **Backtests**.
   `sourceCandidates` identifies the revisions given to the model. Check
   the source to see how the strategy used them.
5. An explicit `alphazonai strategies push` sends an inactive package to a
   configured deployment target. The receiver checks the source and config
   against the backtest receipt, compiles without importing the module and
   publishes the package atomically. Review the destination and its receipt
   before activating anything separately in NautilusTrader.

## Reading a backtest

Global counts describe all processed events, orders with fills and positions.
For ordinary receipts, `metrics.statistics` version 1 names the engine and
groups accounts by their mapped venues. Each account has its own currency
rows. With `run_analysis: false` its status is `not_computed`. If no account
can be read, the status is `unavailable`.

- Opening and closing balances come from the native account. Their difference
  includes cash used to buy assets and any external funding. For example, a
  cash purchase of 100 from a balance of 1,000 leaves 900 in cash. It does
  not establish a loss of 100.
- Realized P&L uses the native position amounts once per position cycle.
  Fees already included by Nautilus are never deducted again. An incomplete
  realized ledger has a null result.
- Each open equity position has its signed quantity. With a usable quote
  from the replay, the receipt also reports a bid mark for a long position
  or an ask mark for a short position, its event time in UTC nanoseconds,
  and the signed marked value. This is the last observed quote. Other
  contracts and missing marks carry a reason.
- Return samples come from `position.realized_return` for closed positions.
  The mean is unannualized. Sample count and frequency appear alongside it.
  There is no account daily Sharpe estimate, currency conversion or sum of
  percentages. Aggregate equity return remains null without a complete
  valuation and external-funding ledger.

## Profiles and entry points

Use **Settings → NautilusTrader settings** to save the strategy token and
targets. Supply the same token to authorized CLI commands with
`--token-file FILE`. Run on a private interface, SSH forward, or authenticated
TLS proxy. Each target specifies its allowed operations and the receiver on
which they run. To apply the following object from a file, use
`alphazonai settings set --section nautilus --file targets.json`. Each
replacement of `targets` must include the current `nautilus.targetsRevision`
from `alphazonai settings get`. A new registry starts at zero.

```json
{
  "targetsRevision": 0,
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

Install the receiver and its dependencies together. Use the same release
of `quant/strategy_receiver.py`, `strategy_backtest.py`, `strategy_statistics.py`,
`strategy_fills.py`, `strategy_cash_audit.py`, `session_policy.py`,
`strategy_session_audit.py`, `strategy_settlement_audit.py` and
`strategy_terminal_receipt.py`. Use NautilusTrader 1.231.0 in the receiver interpreter.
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

## Durable operations and protocol

- `GET /api/strategy-targets` lists permitted IDs, labels and roles.
- `POST /api/runs/:researchId/strategies` requires the current strategy
  bearer. For a build, send
  `{"action":"build","id":"<uuid>","target":"history","start":"2026-10-01","end":"2026-11-01","evaluationMode":"time_series","signalKind":"continuous","brief":"optional instructions"}`.
  For staging, send `{"action":"push","id":"<uuid>","target":"runtime"}`.
- A build UUID is unique across research runs in the application database. Matching
  retries return the recorded status even if the model or target was removed.
  Different build parameters or a different research owner return 409.
  Concurrent matching calls create one task. New tasks return 202.
- The task checks the configured endpoint, market notes and audit flags
  before dispatch. A label change alone is harmless. The comparison covers
  saved settings, including the profile path or SSH alias and config path.
  The operator remains responsible for the files and remote host behind
  those identifiers. No access token is frozen in the task.
- `GET /api/runs/:researchId?view=strategy&strategy=<uuid>` reads one
  strategy record. `GET /api/runs/:researchId/strategies?download=<uuid>`
  downloads its validated bundle. `GET /api/backtests` lists results grouped
  by research run.
- Each deployment records the package digest, destination digest and
  dispatch time. A lost stage receipt or restart after dispatch leaves the
  result `unknown`. Check the UUID on the receiver before deciding what to
  do next. AlphaZonai will not silently send the package again.
- Receiver schema 3 uses one JSON request on stdin, one success receipt on
  stdout or a structured error on stderr. For example,
  `{"stage":"backtest","code":"STRATEGY_CASH_AUDIT_MISSING"}` means the
  selected profile needs cash checkpoints. The API only recognizes known
  error codes for the requested operation.
- Plan titles allow 96 Unicode code points after trimming. Source allows
  256,000 UTF-8 bytes. Config allows 64,000 bytes of compact UTF-8 JSON
  with unescaped non-ASCII text and JavaScript number formatting. See
  `tests/strategy-limits.json` for shared boundary cases.
- The sender checks the UUID, operation, Nautilus version, source and
  configuration. The receiver independently checks the package before
  publication. Repeated delivery of identical files is idempotent.
  A package with no actual fills or with terminal or settlement diagnostic
  evidence cannot be staged.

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
`allow_zero_fills: true` in a schema 3 receiver request. The TypeScript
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
`include_terminal_receipt: true` in a schema 3 backtest request. The internal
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
for staging. These receipts require an explicit request.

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

This API is disabled by default. The Backtests page offers a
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

Both requests to `/api/backtests?view=paired-diagnostics` require the
diagnostic bearer. A POST additionally requires same-origin browser
headers and JSON `{"id":"<the configured pair ID>"}`; it cannot supply
plans, paths, strategy flags, targets or dates. An authorized GET returns
only status and sanitized counts, not the manifest, plan, fills ledger or
performance. A private SQLite record binds the pair ID to its manifest,
owner and dispatch time. It never enters research reports or exports.
The API returns 202 only while the current process is running the pair.
A restart without a saved result returns 200 with `unknown`, and the ID
cannot be reused. Check any unfinished external actions before switching
services and provision fresh execution IDs for the new service.

The two arms share one deadline. The web process allows 180 seconds and
reserves two seconds for returning the final summary. A `timeout` or
`failed` result names the candidate or control when known. Neither arm
is published on failure.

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
An unavailable arm reports its reason separately, such as `no_input`,
`unsupported_formula`, `timeout`, `runtime_error` or `evaluator_unavailable`.
A sufficient common sample only establishes that selection is possible.
Results contain counts, fixed-quota overlap and ordered membership digests.
They omit selected names, factor values, returns and fill assumptions.

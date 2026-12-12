# CLI and report API

Use the standalone Node 24 CLI from the same release as the service. The
[workflow examples](../cli/WORKFLOWS.md) cover exact commands. AlphaZonai
owns task execution and state. NautilusTrader reads market data and runs
backtests. The dashboard displays results and manages settings. Research
submissions and strategy delivery go through the CLI.

## Choose the question first

| Task | CLI command | API | What to inspect |
| --- | --- | --- | --- |
| Measure one revision on a new interval | `factors evaluate` | `POST /api/evaluations` with `kind: "factor"` | Raw scores, prior direction if known, coverage, comparisons, scope and overlap |
| Count price drops and later returns | `events stats` | `POST /api/evaluations` with `kind: "event"` | Requested and measured condition, hits, missing horizon prices, up rate, mean return and overlapping windows |
| Explore predictive factors | `runs start` | `POST /api/runs` | Candidate and model limits, selection group, discovery scores, independent checks and reasons for exclusion |
| Summarize fees from existing snapshots | `performance review --kind fees` | `POST /api/performance/reviews` | Totals by currency and missing fees. `--date` selects a Shanghai calendar day |
| Ask a question or request a full review | `performance review --kind question` or `--kind full` | `POST /api/performance/reviews` | Selected reports, answer or decisions, and source references |

Retests, event statistics and fee summaries require no model. Exploration
requires explicit `--max-candidates` and `--max-model-calls`. Generation
counts include the initial generation. The default is one. Public searches
and local discovery are independent opt-ins. A parent revision ID requests
that exact definition. The prediction horizon fixes the return measurement.
A strategy can separately specify entry and exit conditions.

For a retest, `--reference-revisions` supplies the `referenceIds` array of
up to 32 other revisions in the same mode. Compare their shared observations
even when a previous revision failed. `previousMeasurement` identifies an
earlier retest on the same effective period and whether its data changed.

## Submission and recovery

The CLI option table drives `schema`, help and local argument checks.
`--dry-run` previews the actual request without contacting the service.
For settings, the preview shows only field names. The API validates the
native market query and model choices at admission or data preparation.
The service normalizes dates without dropping timestamp precision, fills
static defaults and compares the request with the one stored for its UUID.
An identical run retry reuses the original admission even after model
settings change. Different inputs require a new UUID.

CLI contract 3 writes one JSON object to stdout on success or stderr on
failure. Errors include `code` and `message`, with `field`, `reason` and
displayable `params` when available. A 202 response confirms acceptance.
Check the resulting record's status before reporting success. A request
whose response was lost may already have taken effect. Use the origin,
read command and IDs from `error.reconcile` to check before retrying.
Reconciliation data excludes credentials.

The application starts with a fresh state directory and records protocol
version 3 in `protocol.json`. Old Pi databases require a separate directory.
The market data catalog can stay in place.

## Read only what is needed

- `GET /api/runs` returns summaries. The dashboard opens a single report by
  ID and subscribes to its `/events` stream. Each connection starts with
  a status snapshot. Sequence numbers apply to that connection only.
- `runs wait` polls `?view=status`. Strategy waits filter that status by
  strategy ID and optional receiver. On success, the CLI fetches the report
  or `?view=strategy&strategy=…` for the selected strategy. A failed operation
  or unknown staging outcome exits 3 and gives the status and lookup IDs.
  A paused run can resume using `--pause-seq` with its current `pauseSeq`.
- `evaluations list` and `evaluations show` read the measurement index
  and one measurement. The factor library links revisions to their history.
- `runs export` includes lineage, pinned source definitions, selection
  reasons and measurement evidence. A strategy export contains a validated
  package. Pushing it stages the package inactive.

## Credentials and settings

Configure the service locally or over an SSH tunnel. Use HTTPS for remote
commands and provide credentials separately with `--token-file`. The
research token authorizes exploration, retests and event studies. The
strategy token authorizes strategy writes, uploads and CLI reviews.
Browser-origin research and strategy writes are rejected. Local dashboard
users may request reviews. Keep the reporting API on a private interface
or behind a trusted access layer.

For remote settings, configure the Cloudflare Access team and application
audience. The browser uses its session and the CLI takes the application
JWT. Settings hide saved tokens. To replace the receiver list, send the
latest `targetsRevision` alongside `targets`. If another editor saved first,
the service returns `409 TARGETS_CHANGED`. Read the current list and merge
the changes. Other settings sections can be edited independently.

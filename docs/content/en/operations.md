# Operations & troubleshooting
Operate a self-hosted instance with reproducible data profiles, durable job IDs and explicit resource limits. Fix the failing layer rather than restarting healthy research or repeating expensive work.

## Routine checks

```sh
alphazonai runtime --format text
alphazonai doctor --format text
alphazonai strategies targets --format text
alphazonai studies get --id "$STUDY_ID" --format text
docker logs --tail 100 alphazonai
```

`runtime` exposes model connectivity and job queues. An empty or erroring target summary can mean a missing profile, catalog, clock schedule, selector or unsupported native configuration. A failed job is not a successful trade. Inspect the exact job and relevant child receipt; do not infer all jobs are stopped from a single waiting worker.

## Common problems

| Error or symptom | What to check |
|---|---|
| `MODEL_REQUIRED` / `MODEL_UNKNOWN` | Connect the desired provider and select a model actually returned by `models list` |
| `MODEL_CREDENTIAL` / `MODEL_CONNECTION_FAILED` | Connection validity, provider account status, network, official device login/API permissions |
| `EFFORT_UNSUPPORTED` / `SERVICE_TIER_UNSUPPORTED` | Role setting must be supported by actual model catalog |
| `STRATEGY_AUTH_REQUIRED` | Configure token in instance and pass it via `--token-file`; don't use model key |
| `SETTINGS_ACCESS` / `WEB_READ_ONLY` | Local loopback eligibility, configured Access application JWT, origin and route requirements |
| `TARGETS_CHANGED` | Re-read current revision and merge your change with current target list |
| `STRATEGY_TARGET_CONFIG` / `STRATEGY_TARGET_MISSING` | Absolute profile/catalog paths visible inside receiver, readable data and valid selectors |
| `STRATEGY_PLAN_INVALID` | Native data mode, schedule, fee/latency, input availability and execution compatibility |
| `STRATEGY_BACKTEST_DATES` | UTC end-exclusive dates, research cutoff and admitted session coverage |
| `STRATEGY_FACTOR_ERROR` | Review the actual generated source and error detail; correct only the defect, preserve hypothesis |
| `STRATEGY_RECEIVER_TIMEOUT` | Check catalog size, memory/I/O, concurrency, and allow longer timeout if justified |
| `STRATEGY_RECEIPT_INVALID` | Inspect native process output/version, receipt schema and original request ID |
| `STUDY_LITERATURE_UNAVAILABLE` | Search terms, network, paper readability/version cutoff; don't invent a missing reference |
| `SANDBOX_UNAVAILABLE` | Linux user namespace and Bubblewrap availability; confirm container host restrictions and logs |
| `STATE_PROTOCOL_MISMATCH` | Incompatible old state format (including legacy Pi state); use compatible state/migration, not a forced marker edit |

The source contains an isolated receiver, Codex isolation and image CI tests. On a restrictive host, test a dedicated container and approved namespace configuration without weakening the production instance indiscriminately. Do not mount unrelated host directories or secrets into the receiver to try to fix failures.

## Recover a blocked call

```sh
alphazonai calls list --token-file "$TOKEN_FILE" --format text
alphazonai calls show --id "$CALL_ID" --token-file "$TOKEN_FILE"
```

Unknown provider outcomes are recorded with attempts and reconciliation information. An explicit `calls resolve --id "$CALL_ID" --action retry --token-file "$TOKEN_FILE"` permits one additional attempt and may incur duplicate charges; `--action fail` ends that blocked call. Confirm intent before retrying, especially after a different account connection. A second unknown result stops automatic resends. Do not create a new study ID as a workaround for a call still in progress.

## Memory, disk and throughput

Native replay can be RAM- and I/O-intensive. The default queue estimates available memory and caps ordinary replays; tune [concurrency settings](/configuration/) against representative real runs. Prefer streamed catalogs with appropriate chunk size; do not use minute-derived data as a replacement for the venue tape when execution fidelity matters. Use independent immutable catalog digests only with operator-verified complete manifests; window cache may increase disk requirements.

If disk is nearly full, stop only the relevant known job gracefully if necessary, preserve primary data and receipts, and remove only confirmed disposable artifacts. After recovery verify target revision, data and original job ID before resuming. Never delete state simply to clear an issue.

## Backup and restore

Persist the state and native catalogs independently. Capture the SQLite state consistently (stop the service for an offline backup or use SQLite backup semantics), save the version and exact configuration, and keep private authentication/strategy tokens out of public artifacts. Restore on a compatible release. Verify the original study IDs and target revision with read-only commands before creating a new job. Profile/path changes must be intentional and documented.

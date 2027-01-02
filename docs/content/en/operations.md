# Operations and troubleshooting

Check runtime, target and study receipts independently. Use original IDs to resume and inspect the affected job.

```sh
alphazonai runtime --format text
alphazonai doctor --format text
alphazonai strategies targets --format text
alphazonai studies get --id "$STUDY_ID" --format text
docker logs --tail 100 alphazonai
```

## Error reference

| Error | Next check |
|---|---|
| `MODEL_REQUIRED`, `MODEL_UNKNOWN` | Native model catalog or exact configured direct model ID |
| `MODEL_CREDENTIAL`, `MODEL_CONNECTION_FAILED` | Connection authentication and endpoint |
| `DIRECT_PROVIDER_URL`, `DIRECT_PROVIDER_CONFIG` | Base URL, public HTTPS/explicit loopback and protocol |
| `EFFORT_UNSUPPORTED`, `SERVICE_TIER_UNSUPPORTED` | Model and effort/tier combination |
| `STRATEGY_AUTH_REQUIRED` | Strategy token |
| `SETTINGS_ACCESS`, `WEB_READ_ONLY` | Local eligibility, origin and Access JWT |
| `TARGETS_CHANGED` | Fetch latest target revision, merge patch |
| `STRATEGY_TARGET_CONFIG`, `STRATEGY_TARGET_MISSING` | Absolute paths, catalog, selectors and session schedule |
| `STRATEGY_PLAN_INVALID`, `STRATEGY_BACKTEST_DATES` | Replay mode, profile, dates, fee and latency assumptions |
| `STRATEGY_FACTOR_ERROR` | Actual actor source and traceback |
| `STRATEGY_RECEIVER_TIMEOUT` | Memory, CPU, I/O, timeout and catalog scope |
| `STRATEGY_RECEIPT_INVALID` | Native output, schema, original UUID and engine version |
| `STRATEGY_RECEIPT_TOO_LARGE` | Complete receipt exceeds 256 MiB; inspect fill/order logs and custom report fields |
| `STUDY_LITERATURE_UNAVAILABLE` | Search terms, publication cutoff and document readability |
| `SANDBOX_UNAVAILABLE` | Kernel/user namespaces, Bubblewrap and container environment |
| `STATE_PROTOCOL_MISMATCH` | State/version compatibility, migration |

The dedicated CI containers test isolation with specific container settings. Investigate kernel/runtime configuration before changing a shared host.

## Recover a model call

```sh
alphazonai calls list --token-file "$TOKEN_FILE" --format text
alphazonai calls show --id "$CALL_ID" --token-file "$TOKEN_FILE"
```

Review recorded request, provider, usage and attempts. Definitive rejected requests may switch routes automatically if enabled. An unknown remote outcome stays blocked. Resolve only after checking the original attempt. `calls resolve --id "$CALL_ID" --action retry --token-file "$TOKEN_FILE"` authorizes one further attempt and may charge twice; `--action fail` closes the call. A further unknown result stops resends. Preserve the study ID.

## Large replay

Set `stream_by_day:true` and positive chunk size. Estimate memory using representative catalogs. Native streams preserve account cash and complete order histories over the full interval; independently reset daily accounts change the experiment. Inspect incomplete orders and custom reports for oversized receipts. Tune [runtime environment](/configuration/) only after measuring queue, receiver and report time. Use immutable window caches only with verified input digests. Remove confirmed disposable cache data only while relevant jobs are stopped.

## Backup

Persist state and catalogs separately. Stop for an offline backup or use SQLite backup semantics. Include settings, protocol metadata and model state in private storage. Record the source/image revision, catalog digest and mount paths. Restore compatible state and verify original IDs and target revision before new submissions.

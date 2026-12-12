# Measuring Codex prompt caching

Codex manages its own prompt cache. AlphaZonai keeps role instructions and operator descriptions ahead of changing candidate data. Repairs continue on the corresponding role thread. Each candidate has separate threads, and promotion uses an independent review thread. The application no longer routes requests through a shared cache key.

## Measure a run

Run the benchmark on the service host against the application database. It opens SQLite read-only, sends no requests and omits prompts, credentials, thread identifiers and answers.

```sh
node tests/bench-prompt-cache.mjs /state/alpha.sqlite "$RUN_ID"
```

The report contains overall statistics and groups by connection, model, purpose and first or later turn on each Codex thread. Run it after completion to include all observed turns. An in-progress report can contain running attempts with incomplete usage.

- Requests count distinct logical calls. A resend can add another attempt for one call. A new thread can put the same call in two groups, so use the overall count for the whole run.
- Weighted cache fraction divides total cached input by total input across successful turns reporting both counts. Turn hit rate counts successful measured turns with any cached input. A turn may include more than one tool round.
- Token counts use differences in cumulative Codex thread usage. Missing observations remain unknown. Output tokens include reasoning tokens. Internal transport attempts and prices are unavailable.
- Timing percentiles use only measured events. First text is the first nonempty text delta. Dispatch covers acknowledgment of a turn. Queue and recovery time are separate.

For a comparison, keep the query, research limits, role choices and concurrency fixed. Record the Codex version and account type. Use only runs approved for the expected model spend. Observed latency and cache reuse vary with workload and service conditions. Historical routing experiments used different sampling temperatures and output caps. Their results cannot predict native Codex cache hits, token costs or model quality.

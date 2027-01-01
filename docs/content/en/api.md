# HTTP API reference
The HTTP API is the same service used by the web interface and CLI. Use the generated v{{VERSION}} command contract for current endpoints, parameter shapes and authentication. The documentation site itself is static and does not proxy any private instance.

## Read-only example

```sh
curl -fsS http://127.0.0.1:8787/api/strategy-targets
curl -fsS 'http://127.0.0.1:8787/api/strategy-targets?target=example-l1'
curl -fsS 'http://127.0.0.1:8787/api/studies?limit=20&compact=1'
```

The server returns raw JSON; the CLI adds a versioned envelope. `GET /api/studies` supports optional `limit` (1–500), `before` (previous `next` cursor) and `q` (filter by title, query or ID), `compact=1`. ETags allow conditional revalidation for studies. The CLI may expose fewer options than the raw API; consult the generated reference and endpoint source.

## Request and authorization

- JSON POSTs must use `Content-Type: application/json`. If an `Origin` header is present it must match the host; remote settings also check the expected HTTPS origin.
- Strategy-write requests and model-call inspection/resolution use `Authorization: Bearer` with the instance's strategy token. Local model/settings operations use local eligibility, or a validated `Cf-Access-Jwt-Assertion` for remote settings if configured.
- The web interface can initiate local performance reviews under its local origin rules. Non-browser CLI review requests require the strategy token. A read-only remote visitor cannot use a private settings write route.
- Some read endpoints are not individually authenticated. Protect the whole running service; never publish its raw data or tokens as part of the static documentation.

Example request shape (all values are placeholders, no actual token or market implied):

```json
{
  "action": "research",
  "id": "00000000-0000-0000-0000-000000000001",
  "query": "intraday liquidity",
  "brief": "Test a causal mechanism and compare against the same baseline.",
  "config": {"offset_ns":0,"horizon_ns":1000000000,"max_age_ns":1000000000,"interval_ns":1000000000,"top":null},
  "target": "YOUR_TARGET",
  "start": "2026-01-02",
  "end": "2026-02-01",
  "execute": false,
  "generations": 3
}
```

Use a newly generated UUID for actual submissions. `POST /api/studies` uses `research`, `generate` or `replay`; trusted `import` uses `/api/studies/import` with loopback and opt-in. `POST /api/literature` accepts `{query,before?,source?}` or `{doi,before?}`. Settings sections accept only their section-specific fields. Use CLI `--dry-run` to inspect what the client would send, then submit only once.

## HTTP responses and reconciliation

| Status | Meaning |
|---|---|
| 200 | Resource or repeated compatible operation returned |
| 201 | A new performance report imported |
| 202 | Job/call resolution accepted, not finished |
| 304 | Conditional read unchanged |
| 400 | Invalid dates/model/request/profile or other structured input error |
| 401 / 403 | Missing strategy authorization or not permitted by route/origin/access |
| 404 | ID or required resource not found |
| 409 | Conflicting ID, changed target revision, mismatched comparison or inactive call |
| 413 | Performance report too large |
| 502 / 503 | Workflow/provider or unavailable execution/literature dependency |

Check the response body and original UUID. If write delivery is unknown, reconcile against `GET /api/studies/:id` on the original origin before retry; never assume that an HTTP connection timeout means an action did not execute.

Additional server routes include `GET /api/settings/model/quota`, `GET /api/settings/model/usage` and `POST /api/translate` under settings access. They support the dashboard's live model limits, usage and translation. The raw [server route](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/src/server.ts), [study schema](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/src/study-input.ts) and [contract JSON](/contract.json) are the canonical references for integrations.

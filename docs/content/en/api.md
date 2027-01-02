# HTTP API

The web application and CLI use the same local HTTP service. Responses are raw JSON; the CLI wraps them in its versioned envelope.

## Read examples

```sh
curl -fsS http://127.0.0.1:8787/api/strategy-targets
curl -fsS 'http://127.0.0.1:8787/api/strategy-targets?target=equity-l1'
curl -fsS 'http://127.0.0.1:8787/api/studies?limit=20&compact=1'
curl -fsS http://127.0.0.1:8787/api/portfolio-library
```

Studies support `limit` 1–500, `before` cursor from the previous `next`, `q` title/query/ID filter and `compact=1`. ETags support conditional reads. Portfolio library returns an array of groups with `signals` (ID, weight, title) and `runs` (replay summary, research ID/role and valid historical account data when available).

## Write request

```json
{
  "action":"research",
  "id":"00000000-0000-0000-0000-000000000001",
  "query":"quoted liquidity",
  "brief":"Compare recorded quote-side outcomes.",
  "config":{"offset_ns":0,"horizon_ns":1000000000,"max_age_ns":1000000000,"interval_ns":1000000000,"top":null},
  "target":"equity-l1",
  "start":"2026-01-02","end":"2026-02-01",
  "execute":false,"generations":3
}
```

`POST /api/studies` accepts research, generate, and replay. Generate a fresh UUID for an actual write. Trusted import uses `POST /api/studies/import` and explicit loopback enablement. `POST /api/literature` accepts query/before/source or doi/before. Supply JSON content type and `Authorization: Bearer` for strategy writes and call inspection/resolution. If present, Origin must match the host. Local settings check eligibility; configured remote settings require a validated Cloudflare Access JWT and expected HTTPS origin. CLI performance reviews use strategy authorization. Keep the entire instance private or authenticated; several read endpoints have no separate route-level authorization.

## Response handling

| HTTP | Meaning |
|---|---|
| 200 | Read or repeated compatible operation |
| 201 | Performance report imported |
| 202 | Accepted job or call resolution |
| 304 | Unchanged conditional read |
| 400 | Request or configuration invalid |
| 401/403 | Missing authorization or route/origin access |
| 404 | Resource missing |
| 409 | Conflict, stale target revision, comparison mismatch or inactive call |
| 413 | Performance report too large |
| 502/503 | Provider or external dependency unavailable |

After a write timeout, retrieve the original UUID before deciding whether to resubmit. Additional settings endpoints include `GET /api/settings/model/quota`, `GET /api/settings/model/usage`, and `POST /api/translate`. See [server routes](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/src/server.ts), [study schema](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/src/study-input.ts) and [contract.json](/contract.json). The following mapping is generated from the CLI; web-only endpoints are documented above.

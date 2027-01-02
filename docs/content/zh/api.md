# HTTP API 参考

网页与 CLI 使用相同 HTTP 服务。服务端返回原始 JSON，CLI 附加带协议版本的外层结构。

## 读取示例

```sh
curl -fsS http://127.0.0.1:8787/api/strategy-targets
curl -fsS 'http://127.0.0.1:8787/api/strategy-targets?target=equity-l1'
curl -fsS 'http://127.0.0.1:8787/api/studies?limit=20&compact=1'
curl -fsS http://127.0.0.1:8787/api/portfolio-library
```

研究列表支持 `limit`（1–500）、前次 `next` 游标作为 `before`、按标题/查询/ID 过滤的 `q` 及 `compact=1`。ETag 支持条件读取。组合库返回分组数组，含 `signals`（ID、权重、标题）与 `runs`（回测摘要、来源研究及角色、可用的有效原生账户结果）。

## 写入示例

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

`POST /api/studies` 接受 research、generate、replay，实际写入使用新 UUID。可信导入走 `POST /api/studies/import`，需明确启用回环导入。`POST /api/literature` 接受 query/before/source 或 doi/before。

JSON 写入需设置 Content-Type。策略写入及模型调用检查、处理使用 `Authorization: Bearer`；携带 Origin 时须匹配主机。本地设置校验访问条件，已配置的远程设置需要有效的 Cloudflare Access JWT 及 HTTPS origin。CLI 绩效复盘需要策略授权。多个读取接口无单独认证，整个实例需处于私网或认证代理后。

## 响应处理

| HTTP | 含义 |
|---|---|
| 200 | 读取或重复的兼容操作 |
| 201 | 已导入绩效报告 |
| 202 | 已受理任务或调用处理 |
| 304 | 条件读取未变化 |
| 400 | 请求或配置无效 |
| 401/403 | 缺失授权或路由、来源访问条件未满足 |
| 404 | 资源不存在 |
| 409 | ID 冲突、目标版本过期、比较不兼容或调用已失效 |
| 413 | 绩效报告过大 |
| 502/503 | 供应商或外部依赖不可用 |

写入超时后先按原 UUID 查询，再决定是否重试。其他设置接口包括 `GET /api/settings/model/quota`、`GET /api/settings/model/usage` 与 `POST /api/translate`。参阅[服务路由](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/src/server.ts)、[研究 schema](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/src/study-input.ts) 和 [contract.json](/contract.json)。下表由 CLI 自动生成；仅网页使用的接口见上文。

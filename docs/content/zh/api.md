# HTTP API 参考
网页与 CLI 调用同一个 AlphaZonai HTTP 服务。本静态文档站不代理任何私人运行实例；以下端点对应 v{{VERSION}} 实际契约和服务路由。

## 只读请求

```sh
curl -fsS http://127.0.0.1:8787/api/strategy-targets
curl -fsS 'http://127.0.0.1:8787/api/strategy-targets?target=example-l1'
curl -fsS 'http://127.0.0.1:8787/api/studies?limit=20&compact=1'
```

原始 HTTP 返回 JSON；CLI 包装为标准契约对象。研究列表支持 `limit`（1–500）、`before`（上页 `next`）、`q`（标题/关键词/ID 查询）、`compact=1`；研究列表和详情可使用 ETag 重新验证。CLI 不一定提供所有原始服务选项。

## 请求体和鉴权

- JSON POST 应使用 `Content-Type: application/json`，如果有 Origin 必须与服务 host 匹配；远程设置还需符合 HTTPS 来源。
- 文献、研究写入、模型调用查看/处理以及绩效导入使用 `Authorization: Bearer <策略令牌>`。模型/设置通过本地 loopback 或配置且有效的 `Cf-Access-Jwt-Assertion` 认证。
- 本地 Web 复盘受本地来源规则控制；非浏览器 CLI 复盘使用策略令牌。
- 某些只读端点没有单独认证。保护整个自己的服务，不应把研究记录或账户绩效公开到互联网。

研究请求结构示例（目标、日期等自行替换，提交用新 UUID）：

```json
{
  "action":"research",
  "id":"00000000-0000-0000-0000-000000000001",
  "query":"intraday liquidity",
  "brief":"Test a causal mechanism with a baseline.",
  "config":{"offset_ns":0,"horizon_ns":1000000000,"max_age_ns":1000000000,"interval_ns":1000000000,"top":null},
  "target":"YOUR_TARGET",
  "start":"2026-01-02","end":"2026-02-01",
  "execute":false,"generations":3
}
```

`/api/studies` 接受 research/generate/replay；可信本地因子 import 有独立端点并要求 opt-in；`POST /api/literature` 接受 `{query,before?,source?}` 或 `{doi,before?}`。配置按 section 独立写入。先用 CLI `--dry-run` 检查请求，再提交一次。

## 状态解释

| 状态码 | 含义 |
|---|---|
| 200 | 已返回资源、已有同内容记录等 |
| 201 | 新绩效报告已导入 |
| 202 | 任务或调用处理已受理，不代表完成 |
| 304 | 条件查询内容未变化 |
| 400 | 请求、模型、日期、配置等无效 |
| 401/403 | 鉴权、来源或权限问题 |
| 404 | 资源或所需记录不存在 |
| 409 | UUID冲突、目标修订变化、比较不一致、调用状态冲突 |
| 413 | 绩效报告过大 |
| 502/503 | 工作流、提供方或隔离/文献服务不可用 |

网络超时后使用原 UUID 向原服务查询，不能假定没有受理而重复产生新任务。`GET /api/settings/model/quota`、`GET /api/settings/model/usage`、`POST /api/translate` 也是服务端设置授权下的功能。完整字段参阅[路由源码](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/src/server.ts)、[研究输入](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/src/study-input.ts)及[机器可读契约](/contract.json)。

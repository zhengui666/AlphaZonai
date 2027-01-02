# 实例配置

打开本地实例的设置页，分别配置模型连接、策略 Token、回测目标、复盘及运行资源。

## 模型连接

| 连接 | 认证 | 模型选择 |
|---|---|---|
| ChatGPT | Codex 官方设备登录 | 账号返回的模型目录 |
| API Key | Codex API Key 连接 | 原生模型目录 |
| 第三方供应商 | OpenAI 兼容接口和密钥 | 自由填写模型 ID |

添加第三方供应商时，填写名称、API Key、Base URL（默认 `https://api.openai.com/v1`）、协议（`responses` 或 `chat-completions`）、结构化输出（`json-schema`、`json-object`、`prompt`）。Base URL 填基础地址；客户端自动拼接接口路径。支持 HTTPS 公网及明确指定的 HTTP 回环地址，拒绝其他内网地址。

第三方无需预设支持的模型列表。设置默认或角色模型时，直接输入供应商的实际模型 ID。直连请求使用标准服务档位，输出由本地校验。变更接口地址时重新输入密钥。

```sh
alphazonai models list --format text
alphazonai settings get --format text
alphazonai settings get --profile coder --format text
```

`alphazonai settings set --section model --file model.json` 示例：

```json
{"action":"set-default","connection":"chatgpt","model":"MODEL_ID"}
```

单独设置角色使用 `set-profile`，传入 `profile`、`connection`、`model`，可选 `effort`、`serviceTier`；`clear-profile` 恢复继承。原生模型必须支持指定的推理强度与服务档位。翻译角色可继承支持的 low 强度。

## 优先级和自动切换

设置 → 模型 → 自动故障切换。把已配置连接加入队列，按优先级排序，再启用并保存。默认关闭。

| 情况 | 行为 |
|---|---|
| ChatGPT 官方 5 小时额度达到 95% 或周额度达到 98% | 暂时跳过；阈值可修改 |
| 明确的额度耗尽或限流拒绝 | 冷却，尝试下一个兼容连接 |
| 高优先级连接恢复 | 后续符合条件的请求优先使用 |
| 网络中断、远程结果未知 | 停止自动重发，核实原调用 |
| 已绑定账号凭据发生变化 | 核实既有授权 |

原生连接切换要求模型、推理强度及档位兼容。第三方可沿用选定模型 ID，也可配置切入时使用的替代模型和强度。新研究固定候选连接及账号引用。启用付费后备连接前检查计费；直连 API 与 Codex API Key 适用的赠送额度可能不同。

CLI 动作：`save-provider`、`delete-provider`、`set-routing`。供应商连接标识为 `provider:<id>`；路由字段为 `enabled`、`order`、`fiveHourThreshold`、`weeklyThreshold`。密钥建议在设置页填写。

## 历史回测目标

设置策略 Token，用于研究提交和模型调用检查等操作，与模型密钥分开。注册本地 Nautilus profile：

```json
{
  "id":"equity-l1",
  "label":"Equity L1",
  "kind":"local",
  "roles":["backtest"],
  "profile":"/catalog/profiles/equity.json",
  "marketContext":"USD equity quotes"
}
```

路径必须为容器内可见的绝对路径。ID 由 1–80 个字母、数字、点、下划线或连字符组成，首字符为字母或数字。更新目标清单须携带最新 `targetsRevision`，保留其他目标。参见[数据配置](/zh/data/)。

```sh
alphazonai strategies targets --target equity-l1 --format text
```

## 其他设置

| 设置 | 默认值或作用 |
|---|---|
| `host`、`port` | 容器 `0.0.0.0`，源码回环；8787 |
| `stateDir`、`catalog` | 容器 `/state`、`/catalog` |
| `accessTeam`、`accessAud` | 可选的远程设置 Cloudflare Access JWT |
| 复盘 | 默认关闭；08:00，可配置语言和目标 |
| `ALPHA_MODEL_CONCURRENCY` | 每连接队列 4 |
| `ALPHA_BACKTEST_CONCURRENCY` | 1–4，按 CPU 和每槽约 3 GiB 可用内存估算 |
| `ALPHA_SCREEN_CONCURRENCY` | 可选 `screen-*` 独立队列 |
| `ALPHA_BACKTEST_TIMEOUT_SECONDS` | 900 秒 |
| `ALPHA_UNPAYWALL_EMAIL` | 可选文献检索联系邮箱 |
| `ALPHAZONAI_TRUSTED_FACTOR_IMPORT` | 默认未设置；1 启用可信回环导入 |

启动参数或环境变量变更需重启。根据实际内存、I/O 和回放耗时调整并发。

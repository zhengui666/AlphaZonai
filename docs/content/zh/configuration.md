# 实例配置
设置页和 CLI 使用同一接口。区别模型连接、策略写入授权、历史目标配置与进程资源，操作对应部分即可。

## 模型连接及角色

在本地 Settings 通过官方 ChatGPT 设备登录或 OpenAI API Key 连接 Codex App Server。选择由实际连接返回的默认模型、推理力度和服务档位，可覆盖 `lead`、`research`、`coder`、`diagnostician`、`reviewer`、`translator` 各角色。

```sh
alphazonai models list --format text
alphazonai settings get --format text
alphazonai settings get --profile coder --format text
```

设置默认模型的 JSON 示例（`MODEL_ID` 必须替换成实际返回值）：

```json
{"action":"set-default","connection":"chatgpt","model":"MODEL_ID"}
```

```sh
alphazonai settings set --section model --file model.json
```

`set-profile` 需要 `profile`、`connection`、`model`，可选 `effort`、`serviceTier`；`clear-profile` 恢复继承。API Key 连接与设备登录是独立操作。翻译角色继承时可选支持的 `low` effort。不同账户的实际账单和权限不同，切换模型账户后不可把先前未知调用直接当作未执行并重发。

## Nautilus 设置

`python` 为接收器 Python 路径，`targets` 为本地目标列表，`targetsRevision` 为列表修订版本、`strategyToken` 为策略写入令牌。令牌不是模型密钥，用于文献/研究/复盘等写入、模型调用查询及处理。设置读取只显示它是否已经配置。

单个目标项示例（并非完整 Profile）：

```json
{
  "id":"example-l1",
  "label":"Example L1 quotes",
  "kind":"local",
  "roles":["backtest"],
  "profile":"/catalog/profiles/example.json",
  "marketContext":"USD equities, dated L1, actual quote units."
}
```

目标 ID 唯一，须符合 `[A-Za-z0-9][A-Za-z0-9_.-]{0,79}`；Profile 是容器可见的绝对路径。提交新目标列表时需携带读取到的 `targetsRevision`。如并发修改，不要覆盖别人的目标，重新读取后合并。

```sh
alphazonai strategies targets --format text
alphazonai strategies targets --target example-l1 --format text
```

检查日期、输入类型、标的数、费用、延迟、Profile 修订版本和错误，确保实际资料与目标说明相符。配置方法详见[数据指南](/zh/data/)。

## Data 与 Review

| 字段 | 默认/作用 |
|---|---|
| `catalog` | `/catalog`，界面默认目录；实际输入由 Profile 指定 |
| `stateDir` | Docker `/state`，源码 `state`，持久状态 |
| `host` | Docker `0.0.0.0`，源码 `127.0.0.1` |
| `port` | 8787 |
| `accessTeam` / `accessAud` | 可选 Cloudflare Access team 和应用 audience，控制远程设置写入 |
| Review `enabled` | 默认 false，不做每日复盘 |
| Review `time` / `language` / `objective` | 默认 08:00、`zh-CN`、空目标，复盘已经导入的绩效 |

## 运行参数

| 环境变量 | 默认/用途 |
|---|---|
| `ALPHA_MODEL_CONCURRENCY` | 4，按连接的模型调用并发 |
| `ALPHA_BACKTEST_CONCURRENCY` | 默认1–4，根据实际资源估计每个约3 GiB |
| `ALPHA_SCREEN_CONCURRENCY` | 可选的本地 `screen-*` 目标独立运行容量 |
| `ALPHA_BACKTEST_TIMEOUT_SECONDS` | 900 秒，单次隔离回放时限 |
| `ALPHA_UNPAYWALL_EMAIL` | 可选的 Unpaywall 文献联系邮箱 |
| `ALPHAZONAI_TRUSTED_FACTOR_IMPORT` | `1` 显式开启仅 loopback 的可信因子导入 |
| `ALPHA_PDF_FAKE_IP` | 默认不开启，仅适用于可信透明代理的 198.18.0.0/15 假 IP DNS |

环境变量在进程层配置，修改通常需要维护性重启。先用代表性真实行情测量内存和 I/O 再调并发，不要盲目扩大并行或修改正在工作的实例。秘密与账户数据不得上传到文档站。

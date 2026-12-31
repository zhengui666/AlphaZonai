# 运维与故障排除
维护时优先恢复具体失败步骤，保留原任务 ID、真实历史目录和原生回执；不要因单个研究等待，就中断其他正在运行的工作。

## 基础检查

```sh
alphazonai runtime --format text
alphazonai doctor --format text
alphazonai strategies targets --format text
alphazonai studies get --id "$STUDY_ID" --format text
docker logs --tail 100 alphazonai
```

runtime 展示模型连接与调度队列。目标描述异常可能来自 Profile 不存在、行情目录不兼容、无有效日程、选择器不符合要求，或者原生版本问题。查看真实的任务与子回执，不把错误状态当成成功。

## 常见故障

| 错误 | 排查重点 |
|---|---|
| `MODEL_REQUIRED` / `MODEL_UNKNOWN` | 连接模型账户后选择实际返回的 ID |
| `MODEL_CREDENTIAL` / `MODEL_CONNECTION_FAILED` | 核实设备登录、API 权限、网络和账户身份 |
| `EFFORT_UNSUPPORTED` / `SERVICE_TIER_UNSUPPORTED` | 选择该模型确实支持的参数 |
| `STRATEGY_AUTH_REQUIRED` | 设置策略令牌，使用 `--token-file` |
| `SETTINGS_ACCESS` / `WEB_READ_ONLY` | Loopback、配置过的 Access JWT、请求来源 |
| `TARGETS_CHANGED` | 重新读取目标修订，合并后提交 |
| `STRATEGY_TARGET_CONFIG` / `STRATEGY_TARGET_MISSING` | 容器路径、行情权限、选择器和 Profile |
| `STRATEGY_PLAN_INVALID` | 数据模式、日程、费用、延迟、信号可用性 |
| `STRATEGY_BACKTEST_DATES` | UTC日期区间、研究截止和可用日程 |
| `STRATEGY_FACTOR_ERROR` | 真实源码错误；修复错误本身，保留研究机制 |
| `STRATEGY_RECEIVER_TIMEOUT` | 检查目录规模、RAM、I/O、并发、时限 |
| `STRATEGY_RECEIPT_INVALID` | 原生输出、版本、回执 schema 与任务 ID |
| `STUDY_LITERATURE_UNAVAILABLE` | 检索词、网络、论文版本及可读性 |
| `SANDBOX_UNAVAILABLE` | Linux 用户命名空间、Bubblewrap 和容器约束 |
| `STATE_PROTOCOL_MISMATCH` | 旧状态协议（含旧 Pi 状态）；使用兼容版本/正式迁移 |

受限主机可以先在独立容器检查发行测试，不因报错就让整个生产实例任意访问主机目录或关闭隔离。

## 模型调用恢复

```sh
alphazonai calls list --token-file "$TOKEN_FILE" --format text
alphazonai calls show --id "$CALL_ID" --token-file "$TOKEN_FILE"
```

如果提供方结果不明，先核对原调用及 attempts。明确授权重试时才执行 `calls resolve --id "$CALL_ID" --action retry --token-file "$TOKEN_FILE"`（可能重复计费）；决定终止可用 `--action fail`。第二次未知结果会停止自动重发。不要通过新建研究绕开旧调用仍未解决的状态。

## 资源与备份

原生行情回放主要依赖真实内存/I/O；默认并发估计与 CPU/可用内存相关，依据代表性数据测量。合理采用按日流式读取；不能为了加速就将分钟行情当完整撮合盘口。不可变目录摘要和缓存需确证对应所有输入并保留充足磁盘空间。

若磁盘不足，确认文件责任和用途，只清理真正可重建的缓存或废弃输出；保留主要行情、研究回执和数据库。恢复后重新核对原任务与 Profile 修订。不要清空状态仅为了移除错误。

备份采用一致的 SQLite snapshot 或受控停服务备份，分别持久保存状态、历史目录、发行版本及相关配置。认证凭据保密，不能写进公开文档和 issue。恢复后先只读核对已有 ID 与目标再运行。

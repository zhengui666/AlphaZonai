# 运维与故障排除

分别检查运行状态、目标和研究回执，用原有 ID 继续查询受影响的任务。

```sh
alphazonai runtime --format text
alphazonai doctor --format text
alphazonai strategies targets --format text
alphazonai studies get --id "$STUDY_ID" --format text
docker logs --tail 100 alphazonai
```

## 错误排查

| 错误 | 排查内容 |
|---|---|
| `MODEL_REQUIRED`、`MODEL_UNKNOWN` | 原生模型目录或实际第三方模型 ID |
| `MODEL_CREDENTIAL`、`MODEL_CONNECTION_FAILED` | 连接认证及地址 |
| `DIRECT_PROVIDER_URL`、`DIRECT_PROVIDER_CONFIG` | Base URL、公网 HTTPS/明确回环及协议 |
| `EFFORT_UNSUPPORTED`、`SERVICE_TIER_UNSUPPORTED` | 模型支持的强度与档位 |
| `STRATEGY_AUTH_REQUIRED` | 策略 Token |
| `SETTINGS_ACCESS`、`WEB_READ_ONLY` | 本地访问条件、Origin、Access JWT |
| `TARGETS_CHANGED` | 获取最新目标版本，合并修改 |
| `STRATEGY_TARGET_CONFIG`、`STRATEGY_TARGET_MISSING` | 绝对路径、行情、选择器、场次日历 |
| `STRATEGY_PLAN_INVALID`、`STRATEGY_BACKTEST_DATES` | 回测模式、profile、日期、费用与延迟 |
| `STRATEGY_FACTOR_ERROR` | Actor 实际源码及异常堆栈 |
| `STRATEGY_RECEIVER_TIMEOUT` | 内存、CPU、I/O、超时、行情范围 |
| `STRATEGY_RECEIPT_INVALID` | 原生输出、schema、请求 ID、引擎版本 |
| `STRATEGY_RECEIPT_TOO_LARGE` | 完整回执超过 256 MiB；检查订单、成交及自定义详情 |
| `STUDY_LITERATURE_UNAVAILABLE` | 检索词、公开日期、文献可读性 |
| `SANDBOX_UNAVAILABLE` | 内核、user namespace、Bubblewrap、容器环境 |
| `STATE_PROTOCOL_MISMATCH` | 状态版本兼容性及迁移 |

CI 使用专用容器验证隔离环境。调整共享主机前先定位内核及容器运行时问题。

## 恢复模型调用

```sh
alphazonai calls list --token-file "$TOKEN_FILE" --format text
alphazonai calls show --id "$CALL_ID" --token-file "$TOKEN_FILE"
```

检查已记录请求、供应商、用量和尝试历史。启用故障切换时，明确拒绝的请求可自动切换。远端结果未知则暂停，核实原调用后处理。`calls resolve --id "$CALL_ID" --action retry --token-file "$TOKEN_FILE"` 授权额外一次尝试，可能重复计费；`--action fail` 结束该调用。再次出现未知结果会停止重发。保留研究原 ID。

## 长周期回测

设 `stream_by_day:true` 和正数分块大小，使用代表性行情测内存。引擎在全区间保持账户资金和完整订单历史；每日重置资金会改变实验。回执超限时检查未完成订单、成交记录和自定义报告。先测排队、回放及报告耗时，再调整[运行资源](/zh/configuration/)。不可变窗口缓存需有经核实的行情摘要；仅在相关任务停止后清理确认可丢弃的缓存。

## 备份

分别持久化状态和行情。停机备份或使用 SQLite 一致性备份，私有存储设置、协议标记及模型状态。保存源码/镜像版本、行情摘要与挂载路径。使用兼容状态恢复，然后检查历史 ID 和目标版本。

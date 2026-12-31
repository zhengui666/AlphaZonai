# 快速上手
从本地实例开始，完成一次可复现的原生历史研究。以下先演示信号观察，再独立测试历史资金账户；示例参数不是经过验证的交易策略。

## 1. 启动和检查

按[安装指南](/zh/installation/)启动容器，浏览器打开 `http://127.0.0.1:8787`。用实例对应版本的 CLI 检查服务状态：

```sh
alphazonai version --format text
alphazonai doctor --format text
alphazonai runtime --format text
```

也可在同版本源码目录用 `node cli/alphazonai.mjs` 代替 `alphazonai`。检查的是契约和运行状态，还没有完成研究。

## 2. 连接模型并登记历史目标

在设置页连接 ChatGPT 官方设备登录或 OpenAI API Key，选择真实可用模型、推理力度、服务档位。各研究角色可分别覆盖默认配置。

在 Nautilus 设置中生成私有策略令牌（与模型 API Key 不同），登记一个指向真实本地历史数据的目标。完整 Profile 格式看[历史数据与目标](/zh/data/)。

```sh
alphazonai models list --format text
alphazonai strategies targets --format text
alphazonai strategies targets --target YOUR_TARGET --format text
```

选择日期范围和输入类型合适的目标。自动研究默认三个连续轮次，因此至少需要三个有效日程会话。把策略令牌保存在私有文件中，不要放进公开文档或截图。

## 3. 写研究 Brief 和配置

`brief.md`：

```text
研究短期相对盘口强度是否能预测随后5分钟的有符号收益。
只用决策时刻已知信息，得分越大越优，无法定义的标的不参与。
在相同标的、时钟、窗口下比较基准，分别报告中间价与买卖价结果、
覆盖率和缺失退出。只使用历史回放，不下实际订单。
```

`factor-config.json`：

```json
{
  "offset_ns": 60000000000,
  "horizon_ns": 300000000000,
  "max_age_ns": 1000000000,
  "top": 5,
  "min_names": 20,
  "interval_ns": 60000000000
}
```

所有时长使用整数纳秒：开盘一分钟首次决策，每分钟一次，持有观察五分钟，报价新鲜度一秒。参数是演示，不是收益保证。

## 4. 提交研究

设置真实目标与 UTC 日期，结束日期不包含在研究窗口中。先用 `--dry-run` 检查请求结构；它不会向服务提交或证明历史数据可用。

```sh
export TARGET=YOUR_TARGET
export TOKEN_FILE=/path/to/private/strategy-token
export START=2026-01-02
export END=2026-02-01
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" \
  --brief-file brief.md --config-file factor-config.json \
  --target "$TARGET" --start "$START" --end "$END" \
  --query "intraday equity relative strength bid ask" \
  --token-file "$TOKEN_FILE" --dry-run
```

确认后去掉 `--dry-run` 提交。HTTP 202 只是任务受理，原始 UUID 是持久任务识别码。可以在网页研究列表或 CLI 中查看。

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
alphazonai factors list --format text
```

等待超时只结束本次 CLI 轮询，不会自动取消后台任务。用同一个 ID 查询，不能因为超时就重复发起新研究。

## 5. 判断结果并独立回测

先看 `metrics.study.coverage`、`factor`、`rank.midpoint` 与 `rank.askToBid`，再看本轮候选、基准和诊断。中间价表现不能等同于实际可成交利润。

审核保存的因子源码，选择研究截止日期之后、此前未查看的时间窗。兼容资金账户目标还需要真实报价、手续费、延迟、交易与结算日历。

```sh
FACTOR=REPLACE_WITH_SAVED_FACTOR_UUID
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --format text
```

审阅真实模拟成交、资金余额、未平仓位、费用、无成交日及无效会话。如果之前已经研究过同一日期，使用 `--retrospective` 标注。组合与封存盲测请见[组合研究](/zh/portfolio/)。

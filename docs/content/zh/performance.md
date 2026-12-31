# 绩效与复盘
绩效模块导入已有 NautilusTrader 模拟或实盘节点的只读快照，不启动节点、不下订单，也不把历史回放冒充实盘。

## 接入已有节点

发行源码 `quant/performance.py` 提供 `performance_report` 和 `publish_daily_performance`，基于 `quant/nautilus_ext/performance.py`。调用由用户已存在的 Nautilus 节点生命周期决定。捕获原生 cache 在节点线程完成；HTTP 发布可独立运行。辅助发布功能在接入时和每日上海时间 00:05 捕获，故障时独立重试不超过一周，不干扰后续快照。

```python
from quant.performance import performance_report

report = performance_report(
    node,
    mode="paper",
    account_id="YOUR_ACCOUNT_ID",
    strategy_id="YOUR_STRATEGY_ID",
)
```

上面 `node` 等由真实外部项目提供。使用真实原生账户、策略 ID 和场景，不能为了展示而构造虚假成交数据。实际函数及参数见[发布辅助](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/performance.py)和[原生快照](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/nautilus_ext/performance.py)。

## 导入与查看

```sh
alphazonai performance import --report-file report.json --token-file "$TOKEN_FILE"
alphazonai performance list --format text
alphazonai performance show --id "$REPORT_ID"
```

快照 `id`、`sessionId` 为 UUID，`mode` 为 paper/live，另有 `accountId`、`strategyId`、`asOf`、可选 `coverageStart` 与参数。`currencies` 逐币种记录 P&L、费用、胜率、盈亏比、曲线；`balances`、`fills`、`positions` 保留原生值及 ID。金额按契约使用十进制字符串。单次报告上限32MiB。相同 ID 且内容相同的重复上传幂等；不同内容的同 ID 冲突。不同账户或币种不能直接拼成一条净值曲线。

## 复盘与每日计划

```sh
REVIEW=$(alphazonai id --format text)
alphazonai performance review --id "$REPORT_ID" --review "$REVIEW" \
  --kind fees --token-file "$TOKEN_FILE"
alphazonai performance review-wait --review "$REVIEW" --format text
```

`fees` 直接读取原生费用（不用模型）；`question` 为聚焦问题，`full` 为综合复盘。可通过 `--with` 选择另外不重复的报告，总数最多8份。费用复盘可指定上海交易日 `--date`。准确参数见 [CLI 参考](/zh/cli/)。缺失的原生合计为不可用，不是零。

设置页 Review 可配置启用、时间、语言及复盘目标，默认未启用。它根据已导入的快照工作，使用 reviewer 连接/模型，不触发历史策略或现实订单。`performance review-list` 查看计划与记录，`performance review-show` 查看复盘内容。

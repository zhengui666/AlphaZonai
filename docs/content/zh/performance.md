# 绩效与复盘

导入既有 NautilusTrader 模拟或实盘账户快照，查看原生余额、成交、持仓、已实现损益、费用及策略范围。交易节点由原有系统管理。

## 采集快照

在节点或引擎线程调用 `quant/performance.py` 提供的原生采集函数：

```python
from quant.performance import performance_report

report = performance_report(
    node,
    mode="paper",
    account_id="YOUR_ACCOUNT_ID",
    strategy_id="YOUR_STRATEGY_ID",
)
```

可选发布辅助函数见[源文件](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/performance.py)，支持挂接时及上海时间 00:05 采集，未发送快照独立重试最长一周。保持原有节点生命周期。mode 按来源账户填写。

## 导入

```sh
alphazonai performance import --report-file report.json --token-file "$TOKEN_FILE"
alphazonai performance list --format text
alphazonai performance show --id "$REPORT_ID"
```

报告包含 UUID `id`、`sessionId`，以及 `mode`、`accountId`、`strategyId`、`asOf`、可选 `coverageStart`、参数、币种、余额、成交及持仓。保留原生 ID 与单位。各币种记录已实现损益、费用、已平仓数量、时间序列，以及可取得的胜率、利润因子。按合同用小数字符串表示货币金额。报告上限 32 MiB；同一 ID 的相同内容幂等，内容变更触发冲突。比较时保留各自账户和币种。

## 复盘

```sh
REVIEW=$(alphazonai id --format text)
alphazonai performance review --id "$REPORT_ID" --review "$REVIEW" \
  --kind fees --token-file "$TOKEN_FILE"
alphazonai performance review-wait --review "$REVIEW" --format text
```

`fees` 直接读取原生费用，无模型调用；可选 `--date` 指定上海交易日。`question`、`full` 使用 reviewer，支持 `--objective`、`--language`、`--with` 追加最多七份不同报告（共八份）。缺失的原生合计显示不可用。在设置 → 复盘中配置时间、语言及目标，并开启每日复盘，默认为关闭。通过 `performance review-list` 和 `performance review-show` 读取计划及历史。表现页与历史回测页各自展示。

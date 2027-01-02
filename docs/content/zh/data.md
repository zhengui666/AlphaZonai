# 历史数据与回测目标

目标指向本地接收器 profile。由使用者提供 Nautilus 原生合约、行情事件、场次日历、报价单位，以及结算、费用和延迟参数。

## 输入类型

| 行情 | 可用分析 |
|---|---|
| `QuoteTick` | 报价侧排名、兼容的原生账户回测 |
| 报价及外部 `Bar` | K 线供观察，关闭 Bar 撮合 |
| 仅 `TradeTick` | 成交价格观察 |
| `OrderBookDelta` 与成交，有序来源 | 有序 L2 观察 |
| 原始 L1 上的 `sampled_quotes` | 分钟信号采样，原始报价参与撮合 |

每个标的须有正确的原生精度、币种、数量单位和 ID。基于历史当时可用的元数据与日历，显式记录缺失、交叉、陈旧或深度不足的报价。

## Profile 示例

保存为 `/catalog/profiles/equity.json`，在设置页注册。将示例标的、时间及交易所替换为实际行情。这是单场次配置示例，基础费用为 0；实际回测需使用对应日期的费用规则。

```json
{
  "allow":["backtest"],
  "catalog":"/catalog/equity",
  "stream_by_day":true,
  "session_schedule":[{
    "date":"2024-01-02",
    "settlement_date":"2024-01-04",
    "at_ns":"1704205799000000000",
    "open_ns":"1704205800000000000",
    "close_ns":"1704206040000000000"
  }],
  "run":{
    "chunk_size":10000,
    "venues":[{
      "name":"XSIM","account_type":"CASH","oms_type":"NETTING",
      "starting_balances":["6000 USD"],
      "liquidity_consumption":true,
      "fee_model":{
        "fee_model_path":"nautilus_ext.fees:PerShareBaseFeeModel",
        "config":{"rate":"0","minimum":"0","cap_fraction":"1"}
      },
      "latency_model":{
        "latency_model_path":"nautilus_trader.execution:StaticLatencyModel",
        "config":{"base_latency_nanos":10000000}
      }
    }],
    "data":[{
      "data_cls":"nautilus_trader.model:QuoteTick",
      "instrument_ids":["AAA.XSIM","BBB.XSIM"],
      "start_time":1704205800000000000,
      "end_time":1704206040000000000
    }]
  }
}
```

```sh
alphazonai strategies targets --target equity-l1 --format text
```

检查返回的场次、选择器、标的数量、版本、引擎和账户能力。开发每轮至少须有一个场次；组合还要预留验证期与留出期。

## 历史可用性

场次时钟使用整数纳秒字符串。接收器于 `at_ns` 通过 `alphazonai.session` 发布当日成员；交易日日期可能与 UTC 日期不同。可选 `signal_inputs` 包含 `available_ns` 与 `payload`，可用时间须早于或等于发布时钟。基准可指定 `instrument_id` 和小数比例 `threshold`，实际日收益在回放后计算。

历史预热使用 2.x 原生历史目录及 `run.engine.catalogs:[{}]`。将 `request_bars` 截止时间设在回放开始之前，并从回调检查实际覆盖。旧 1.x 文件可由回放选择器读取。

## 流式读取与事件排序

`stream_by_day:true` 配合正数 `chunk_size`，分 UTC 日读入并保留整个历史期间的同一引擎和账户。目标发现复用日期检查；重叠历史选择器共享读取。相同接收时戳的全部事件在同一时戳的决策前处理。兼容的 L1 profile 可使用 `opening_snapshot:true` 初始化开盘流动性。

有序 L2：`ordered_history:true`；每个盘口选择器仅指定一个 `instrument_id`；`chunk_size` 为 1–65536；行情根目录内需有可信的 `history-order.jsonl`，保留原始录制顺序、盘口摘要和成交 ID。此模式仅观察，关闭分日流式、引擎历史目录和成交回测。[文件格式](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/ordered-history.md)。

报价采样：`"sampled_quotes":{"execution_max_age_ns":1000000000}`，因子继承 `SampledQuoteFactor`。每分钟边界前取唯一最新接收记录；缺失或冲突时省略采样。订单仍使用原始交易所报价流。

## SIP 转换工具

已有归档可转换为 Nautilus 原生格式：

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2025-01 --end-month 2025-03 --manifest monthly-admitted --workers 4
```

月份起止均包含。输入依赖 `universe-inputs/alpaca-calendar.json`、有日期的 manifest、`sip-YYYY/YYYY-MM/SYMBOL/trades` 文件及回执。检查各月输出中缺失和空场次。默认 `--trade-updates reported` 保留已报告成交；`original` 省略替换成交，`revised` 含事后修订，仅另行研究。审计元数据用 `--audit-trade-updates`。

`--quote-snapshots` 与 `--quote-ticks` 分别写入不同目录：前者在分钟边界前取最新接收记录，后者保留完整报价变化。SIP 数量单位需依据日期转换，包括 2025-11-03 的变化；`equity_quotes.py --lot-sizes` 接受按日期及 ID 审查过的单位。

其他脚本：`sip_daily_bars.py`（年度块，纽约次日零点可用）、`sip_identity.py`（按日期区分复用代码）、`sip_capitalization.py`（历史股数与前收盘价）。完整参数运行 `--help`，参阅[源码 Skill](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/SKILL.md)；审计后再注册目录。

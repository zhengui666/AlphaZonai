# 历史数据与目标
目标是已登记的本地 NautilusTrader 历史 Profile，包含原生行情路径、选择器、交易日程、时钟和费用/延迟。它描述可用的研究环境，不保证每个标的都具备有效报价。

## 选择正确的数据模式

| 输入 | 可用于 | 不能证明 |
|---|---|---|
| 原始 `QuoteTick` | 报价排名、兼容资金账户回放 | 实盘排队位置及完整订单簿 |
| `QuoteTick` + 外部 `Bar` | 报价执行、K线信号观察 | K线本身可成交 |
| `TradeTick` | 成交观察 | 同时刻真实买卖价 |
| 有序 L2 + 逐笔成交 | 有序原生盘口观察 | 本模式的资金账户执行不支持 |
| 原始 L1 上的分钟采样 | 分钟信号 + 原始盘口执行 | 采样点之间的真实盘口变化无法仅由采样确定 |

不要把成交、K线或中间价当成买卖盘口。数据目录应保存原生合约定义、精度、合约乘数、报价单位及真实 ID。

## Profile 示例

将下面 JSON 保存为 `/catalog/profiles/example.json`。这是结构示例，`AAA.XSIM`、`BBB.XSIM` 与四分钟的演示时段必须换成目录中实际存在的原生标的及真实日历。

```json
{
  "allow": ["backtest"],
  "catalog": "/catalog/example",
  "stream_by_day": true,
  "session_schedule": [{
    "date": "2024-01-02",
    "settlement_date": "2024-01-04",
    "at_ns": "1704205799000000000",
    "open_ns": "1704205800000000000",
    "close_ns": "1704206040000000000"
  }],
  "run": {
    "chunk_size": 10000,
    "venues": [{
      "name": "XSIM", "account_type": "CASH", "oms_type": "NETTING",
      "starting_balances": ["6000 USD"], "liquidity_consumption": true,
      "fee_model": {
        "fee_model_path": "nautilus_ext.fees:PerShareBaseFeeModel",
        "config": {"rate":"0", "minimum":"0", "cap_fraction":"1"}
      },
      "latency_model": {
        "latency_model_path": "nautilus_trader.execution:StaticLatencyModel",
        "config": {"base_latency_nanos": 10000000}
      }
    }],
    "data": [{
      "data_cls": "nautilus_trader.model:QuoteTick",
      "instrument_ids": ["AAA.XSIM", "BBB.XSIM"],
      "start_time": 1704205800000000000,
      "end_time": 1704206040000000000
    }]
  }
}
```

示例中手续费为零只是基础佣金演示，不等于实际经纪商的全费用。将 Profile 注册为[目标](/zh/configuration/)后，检查 `alphazonai strategies targets --target example-l1` 的日期、名字、数据类型、费用、延迟、修订版本。单个交易日只能用于独立回放，不足以支持多个研究轮次及组合验证。

## 日历、时钟及可用数据

`session_schedule` 的 `date`、`settlement_date` 是交易日和结算日；`at_ns`、`open_ns`、`close_ns` 使用字符串形式 UTC 纳秒，避免 JavaScript 数字精度丢失。研究窗口为 UTC 开始包含、结束不包含。成员由真实选择器及日程决定，不凭下载列表推断历史资格。

可选的 `signal_inputs` 如 `{"available_ns":"1704205798000000000","payload":{"values":{}}}` 应在会话发布时已经可用。运营者仍需核实发布时间和含义。可选的 `benchmark` 用 `instrument_id` 和 `threshold` 指定对照。账户回放结束后才用 Nautilus 的 `RateOfChange` 计算基准每日涨跌，因子看不到这项结果。

回放选择器可以读取 1.x 和 2.x 行情。需要提前加载历史 K 线时，在 2.x 格式目录上设置 `run.engine.catalogs` 为 `[{}]`。接收器只读挂载当前目标的目录。`request_bars` 的结束时刻应早于回放起点，因子在 `on_historical_bars` 接收数据后检查覆盖范围。原生历史请求无法直接读取 1.x 目录。

`stream_by_day: true` 配正的 `run.chunk_size` 可按 UTC 日读取大目录，同时维持同一引擎和账户。同接收时间的事件先于相同时钟的决策，在跨块时也保持顺序。L1 可用 `opening_snapshot: true` 每日首次有效报价原生重置流动性，而非每个报价都虚构补充深度。

有序 L2：`ordered_history: true` 要求原生 `OrderBookDelta` 和 `TradeTick`、单标的 book selector、1–65536 的 chunk size，并在目录根提供 `history-order.jsonl`（记录相同接收时钟的原始 recorder sequence，多个 book delta 的真实顺序摘要）。每个 UTC 日都要完整准入；缺失、不一致的顺序证据会拒绝运行。本模式仅观察。见[精确文件契约](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/ordered-history.md)。

分钟采样：在原始 L1 Profile 配置 `"sampled_quotes":{"execution_max_age_ns":1000000000}`，因子继承 `SampledQuoteFactor`，以每分钟边界之前唯一的最后接收为观察。缺失/冲突则不使用。执行仍用原始行情及独立新鲜度（含到达延迟），不是把分钟采样作为交易所撮合行情。

## SIP 历史归档导入工具

工具处理已经获得的本地数据，不提供行情本身，也不授予供应商数据使用权。

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2025-01 --end-month 2025-03 \
  --manifest monthly-admitted --workers 4
```

需要 `universe-inputs/alpaca-calendar.json`、有日期的清单、原始 `sip-YYYY/YYYY-MM/SYMBOL/trades` 文件及回执；月份两端包含。检查 `sip-trade-bars/YYYY-MM.json` 的缺失/空日期、成交条件等。成交生成无填充的一分钟 LAST；`reported`（默认）保留合格报告；`original` 排除标记 corrected 的替代成交；`revised` 排除被取消/错误的原始交易，含事后信息，不能冒充实时观察。`--audit-trade-updates` 只做元数据审计。

对应 quotes 目录：`--quote-snapshots` 为分钟边界前最后更新，`--quote-ticks` 为全分辨率 native QuoteTick，分别写入新目录，不能混用。全量报价保留单边消失和交叉状态；过去忽略其变化的导入应从原始数据重新导入。在支持的 Alpaca SIP 归档中，2025年10月以前原始数量是 round lot，2025-11-03 起为股数。必须依据带日期的 lot 资料转换，不能一律乘100。`quant/equity_quotes.py --lot-sizes` 依据日期/标的转换；`--one-share-per-lot` 仅用于敏感度比较。

其他工具：

- `quant/sip_daily_bars.py` 导入原始日线，下一纽约午夜才发布前一交易日 LAST，防止将收盘信息提前使用。
- `quant/sip_identity.py` 依据已证实的换股日期拆分重用 ticker，不自动推断公司身份、拼接或复权。
- `quant/sip_capitalization.py` 用时间点股数、上一收盘价及已知的股本变化筛选市值，未解决信息明确留空。

运行 `python quant/<script>.py --help` 查看实际选项；复用原有清单仅在输入一致时，新版本数据用新目录。更多工具细节见[发行 Skill](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/SKILL.md)。

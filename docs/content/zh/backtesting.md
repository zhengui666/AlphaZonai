# 原生回放与成交

已保存因子在历史市场事件上回放。仅信号模式测报价侧表现与覆盖率；账户模式在 NautilusTrader 内执行同一决策流。

## 发起或重跑回测

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --output receipt.json
```

兼容历史账户使用 `--execute`。重跑和比较：

```sh
NEW=$(alphazonai id --format text)
alphazonai studies rerun --id "$NEW" --from-replay "$REPLAY" --token-file "$TOKEN_FILE"
alphazonai studies compare --baseline "$BASELINE" --id "$CANDIDATE" --format text
```

比较已完成且目标、日期和模式一致的回测，核对已知引擎及环境。查看 `sameConfig`、`environmentKnown`、实际 `receipt.nautilus`。升级后历史回执继续标注原先引擎版本。已观察日期用 `--retrospective` 标记。

## 配对观察

两个无权重因子可传入 `--factors "$BASE,$CANDIDATE" --paired-observation`（基线在前），不启用成交。查看 `factor.pairedObservation` 内的双边、单边、空选中、缺失报价及完整配对的 bp 差值。独立账户回测比较时，`risk` 报告共同亏损日，`fillOverlap` 按标的和提交/成交时刻归类实际成交。`fillOverlap.equityBuys` 为匹配的累计买入周转额，`sessions.maxFillExposure` 为峰值敞口。资金反复周转时累计额可超过初始本金。担保卖出看跌使用 bid-to-ask；信用价差组合的现金结果从实际腿成交评价。

## 原生账户

默认主动 IOC 在订单到达时按可用卖价买入、买价卖出，受配置延迟和显示深度限制。整数数量、费用与挂单预留约束买入。现金账户按交易日结算释放卖出款项（`release:after` 默认，可按适用规则设置 `open`）。兼容 USD 股票保证金 profile 使用原生可用余额和杠杆，检查 `accountType`、`leverage`、`peakBuyingPowerUsd`。

成交参数包括 `retry_ns`、`release`、`close_slots_ns`、`exit_on_deselection`、`post_only_entry` 及可选仓位设置。收盘退出窗口为按时间排列、互不重叠的距收盘纳秒偏移；每个窗口按剩余持仓和买方深度提交 reduce-only IOC，订单须在收盘前到达。未完成的清仓会使场次无效。

被动买入对照：使用 `post_only_entry:true`、`exit_on_deselection` 与收盘窗口。GTD 被动限价买单在报价有效期或清算窗口开始时到期。资金预留持续至订单终态，卖出仍为 reduce-only IOC。检查遗漏入场与不利价格变化；L1 无法还原真实排队顺序。

## 费用与合约

| 原生费用模型 | 适用 |
|---|---|
| `FixedFeeModel` | 原生 USD 固定手续费 |
| `nautilus_ext.fees:PerShareBaseFeeModel` | 小数费率、最低费用与费用上限；累计部分成交 |
| `AlpacaRetailNmsFeeModel` | 按历史规则版本的美国零售股票监管费 |
| `AlpacaRetailOptionsFeeModel` | 美国期权每合约费用 |
| `WeatherTakerFeeModel` | pUSD 原生 BinaryOption 天气盘 taker 费率 0.01，指数 1 |

后三个扩展类位于 `nautilus_ext.fees`。匹配 [fees.py](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/nautilus_ext/fees.py) 中配置类。单独计提时，`execution.daily_equity_assessments` 按日期传入小数字符串 `sale_notional_rate`、`share_rate`。缺日期报错，各项按场次汇总向上取整，避免与适用的内置 Alpaca 模型重复计费。

兼容期权 profile 的 `execution.option_structure` 支持 `straddle`（买入跨式）、`vertical_credit`、`secured_put`。查看每条腿、乘数、担保金、到期及清仓。天气盘 taker 模式不支持被动入场和期权结构。参阅[原生账户合同](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/quant/historical-cash-slots.md)。

## 回执指标

`metrics.study` 下的字段：

| 字段 | 检查内容 |
|---|---|
| `coverage` | 已排期、报价、分配及观察数量 |
| `factor` | 决策、选中、并列、覆盖不足 |
| `rank.askToBid`、`rank.bidToAsk` | 报价侧评价、配对和已选数量 |
| `execution` | 订单、成交、剩余仓位与账户类型 |
| `costs` | 基于实际模拟成交的归因和对账 |
| `sessions` | 每日观察、净现金、空闲/无效场次、收益、夏普、回撤和基准 |

先查看覆盖率，再检查成交及账户平仓有效性。对照 `costs.bySelection.fullyPriced.paidMarkUsd` 与扣费前后现金；通过 `missingMarkExamples` 定位缺失报价。净现金已计入价差和费用。统计包含空闲日期；账户无效时可能省略汇总指标。夏普基于每日实际账户现金采样。超额收益使用相同场次日历的基准。

长周期回放保持单引擎、单账户，保存完整订单历史并避免复制全部缓存。回执上限 256 MiB，超限见[运维](/zh/operations/)。

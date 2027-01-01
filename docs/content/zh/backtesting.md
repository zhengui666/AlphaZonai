# 原生回放与执行
按实际接收的买卖边观察信号。账户结果以原生回放实际成交和扣费后的余额为准。

## 回放与比较

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --output receipt.json
```

默认观察信号。用 `--execute` 请求历史账户回放。撮合取决于订单到达时可用的买卖报价、数量、费用与延迟模型。

```sh
NEW=$(alphazonai id --format text)
alphazonai studies rerun --id "$NEW" --from-replay "$REPLAY" \
  --token-file "$TOKEN_FILE"
alphazonai studies compare --baseline "$BASELINE" --id "$CANDIDATE" \
  --format text
```

重跑复制原因子、目标、时间及模式，写入新 UUID。对照比较必须是同目标、区间和执行模式已完成的回放，产生 `environmentKnown`、`sameConfig`、`comparison` 等。若改变条件使用显式 `studies replay` 加 `--from-replay` 标注，已查看过或早于研究时间截止的回放需 `--retrospective`。

给 `studies replay` 传 `--factors "$BASE,$CANDIDATE" --paired-observation`，两份定义在相同时钟下各自选股。此模式不传排名权重，不下单。`factor.pairedObservation` 分开列出双方、单方、都未选中及缺失报价。共同完整定价的差值为候选减基准，单位 bp。账户问题另跑 `--execute` 并比较两份回执。查看 `risk` 的共同亏损日，以及 `fillOverlap` 中实际成交的提交时刻和成交时刻重合情况。

股票逐笔完整时，`fillOverlap.equityBuys` 列出各账户累计买入额，以及同股同刻提交且双方都有成交的买入额。两者都按成交价乘股数累计。同一笔资金可以反复使用，峰值敞口另看 `sessions.maxFillExposure`。配对观察中，担保卖出看跌按卖出买一、买回卖一计价。信用价差只对齐入选记录，整组盈亏要看真实双腿成交。

## 原生资金与订单

默认使用原生可成交 IOC 买卖订单，买入报价为 ask，卖出报价为 bid，受真实可见数量、资金、费用和到达延迟约束。并行入场共享剩余已结算资金，待提交/成交的买单占用预留资金。卖出现金根据结算日及 `execution.release` 规则释放（默认 `after`；若实际券商在结算日开盘前释放，才采用 `open`）。`retry_ns` 默认60秒；`close_slots_ns` 可配置收盘前的非重叠半开时间窗口，逐步 reduce-only IOC 退出，收盘后仍有仓位则标记会话无效。

兼容股票目标可使用 `post_only_entry: true`、`exit_on_deselection` 与 `close_slots_ns` 比较被动买单：post-only GTD bid，至新鲜度截止或退出时间前结束。部分成交继续保留实际仓位，剩余订单预留资金直到终止；退出仍采用 reduce-only IOC。历史报价不能证明排队位置，请比较成交缺失及逆向波动，而不是将触价当作保证成交。详见[现金执行契约](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/quant/historical-cash-slots.md)。

## 费用与不同市场

| 原生费用模型 | 用途 |
|---|---|
| Nautilus `FixedFeeModel` | 支持的 USD 每订单一次固定佣金 |
| `nautilus_ext.fees:PerShareBaseFeeModel` | USD 股票 `rate`、`minimum`、`cap_fraction` 为十进制字符串；部分成交按同一订单累计最低/封顶 |
| `nautilus_ext.fees:AlpacaRetailNmsFeeModel` | 版本定义的 Alpaca 美国 NMS 零基础佣金及特定监管费用 |
| `nautilus_ext.fees:AlpacaRetailOptionsFeeModel` | 版本定义的美国期权逐张监管及清算费用 |
| `nautilus_ext.fees:WeatherTakerFeeModel` | pUSD BinaryOption，Polymarket V2 天气盘历史 taker 费率（0.01，指数1），不支持 post-only 入场或期权结构 |

选择对应的 config class、合约、币种及真正日期的费率。零基础佣金不意味所有费用为零。通用逐股模型可用带日期 `daily_equity_assessments` 按真实卖出金额及成交股数累计/进位收费；内置 Alpaca 对应模型已含费用时不能重复叠加。真实券商更改费率必须以相关日期的说明为准。

本版本还包含 `execution.option_structure` 值 `straddle`、`vertical_credit`、`secured_put` 等期权执行路径。适用条件为兼容的原生期权行情及现金/担保配置，不代表现实中所有券商支持或多腿同时成交；需审阅实际腿成交、费用、乘数、担保、到期以及残余仓位。实现见[原生扩展](https://github.com/zhengui666/AlphaZonai/tree/v{{VERSION}}/quant/nautilus_ext)。

## 读懂回执

| 路径 | 含义 |
|---|---|
| `metrics.study.coverage` | 日程、已报价、分配、观察数 |
| `metrics.study.factor` | 决策数、选中、同分、不足数 |
| `metrics.study.rank.askToBid` | 报价层面的 ask-to-bid 标记，不是实际成交 |
| `metrics.study.execution` | 原生模拟订单、成交及未平仓等 |
| `metrics.study.costs` | 成交成本分解，确认对账状态 |
| `metrics.study.sessions` | 实际回放现金、净盈亏、回撤、日化统计、夏普、无成交/无效会话（可用时） |

依次确认覆盖率、实际原生模拟成交、仓位平仓、资金与费用对账，再看净收益。`costs.bySelection.fullyPriced.paidMarkUsd` 与同一批实际买入的 beforeFees/net 对照；有缺失参考退出的持仓仍需记录真实后续模拟平仓现金，不得排除亏损。`costs.missingMarkExamples` 辅助找出无效或陈旧报价。费用与点差已影响净现金，成本归因不是再次扣款的金额。

真实资金回放应计入无成交日；无效会话可能抑制汇总。夏普与收益不能由各自独立重置资金的回放直接拼接获得。不同市场阶段、极端日、成本、可成交性和样本外稳定性必须分开观察。

# 因子编写与血缘

因子继承 AlphaZonai 提供的 Nautilus 原生 Actor。因子实现信号逻辑，接收器负责排名、时间调度、成交与报告。

## 最小 L1 因子

保存为 `signal.py`：

```python
from nautilus_ext.factor import Factor

class Signal(Factor):
    def score(self, quotes):
        scores = {}
        for instrument_id, q in quotes.items():
            bid, ask = q.bid_size.as_decimal(), q.ask_size.as_decimal()
            total = bid + ask
            if total > 0:
                scores[instrument_id] = (bid - ask) / total
        return scores
```

返回以原生 `InstrumentId` 为键的有限数值字典。允许负分，保留选中边界的并列项；未定义的标的直接省略。状态按场次管理。因子避免自行下单、创建独立定时器、依赖父因子模块或读写外部资源。

额外读取缓存报价时，复用 `nautilus_ext.factor` 的 `fresh_quote`、`fresh_prices` 和 `as_decimal()` 等原生精确转换。核查报价年龄、开盘边界及锁盘/交叉报价。详细约定见[原生因子 Skill](https://github.com/zhengui666/AlphaZonai/blob/{{SOURCE_REVISION}}/skills/native-factor/SKILL.md)。

## Actor 参数

| 字段 | 含义 |
|---|---|
| `offset_ns` | 相对开盘偏移，负数相对收盘 |
| `horizon_ns` | 正数观察时间跨度，受场次边界约束 |
| `max_age_ns` | 非负报价最大年龄 |
| `top` | 正数选中数量，默认 1；null 保留全部 |
| `min_names` | 最小覆盖数量，默认 1 |
| `interval_ns` | 0 单次决策；正数为重复决策间隔 |
| `end_buffer_ns` | 非负收盘前缓冲 |

`self.session` 包含场次时间及可选的历史可用 `signal_inputs`。使用原生指标注册和事件回调。`SampledQuoteFactor` 提供 `on_sampled_quote` 分钟观测；成交及有序 L2 使用相应输入回调。

账户仓位可实现 `entry_weights(self, selected, quotes, scores)`，返回可用已结算资金的分配比例。`entry_cash_available_usd()` 与 `entry_buy_cost_usd(quote, quantity)` 提供账户信息；提前返回前重置本次决策的仓位输入。查看目标的 `exitRule`，分别处理取消选中、收盘及观察跨度退出；取消选中模式下观察跨度仅用于评价。

## 本地导入

可信实例启用 `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1`。使用回环地址与策略 Token 导入：

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies import --id "$FACTOR" --title "Book imbalance" \
  --source-file signal.py --config-file factor-config.json \
  --research-end 2026-02-01 --token-file "$TOKEN_FILE"
```

源码上限 256,000 字节，标题最多 96 字符。导入的代码在后续回放执行；先审查外部代码。同一 UUID 只能对应相同定义。

## 血缘及改进

```sh
CHILD=$(alphazonai id --format text)
alphazonai studies generate --id "$CHILD" --brief-file followup.md \
  --config-file factor-config.json --parents "$FACTOR" --feedback "$REPLAY" \
  --research-end 2026-03-01 --query "order flow liquidity" --token-file "$TOKEN_FILE"
alphazonai factors list --format text
```

算子包括 seed（无父项）、mutate（单父项）、improve（父项及反馈）、crossover（多个父项）。子因子为独立模块，代次等于最大父代次加一。信号库可追踪祖先、子项及回测。记录参与选择的全部历史结果，在独立区间评价改进。

## 特殊合约

期权因子接收原生期权 ID；`option_chains()` 按标的、到期日、乘数和类型分组。提供有日期的 `option_trades` 时，`option_prints()` 读取决策前的新成交。按合约乘数计算权利金与深度；成交记录无主动方向。二元合约保留准确的仓位标识、价格/数量步长、币种及结算规则。

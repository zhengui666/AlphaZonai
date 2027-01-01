# 因子编写与血缘
因子是独立的 Nautilus Actor，定义研究机制及打分，而非重新编写撮合、资金、回测统计引擎。原生接收器完成决策和计算。

## 最小因子示例

以下 `signal.py` 演示盘口数量不平衡，未验证收益，不作为交易建议：

```python
from nautilus_ext.factor import Factor

class Signal(Factor):
    def score(self, quotes):
        scores = {}
        for instrument_id, quote in quotes.items():
            bid = quote.bid_size.as_decimal()
            ask = quote.ask_size.as_decimal()
            total = bid + ask
            if total > 0:
                scores[instrument_id] = (bid - ask) / total
        return scores
```

`quotes` 是以 `InstrumentId` 为键的只读合格报价映射。返回相同 ID 的有限数值，得分越大优先级越高；保留有意义的负分。无法计算的标的应省略。选中边界同分可超过 `top`。不要在因子里下单、自己构造决策时钟、读取外部文件或联网，或直接 import 父因子模块。滚动状态按交易会话重置，保持原生行情订阅。

## 配置字段

| 参数 | 含义 |
|---|---|
| `offset_ns` | 开盘后偏移，负值表示从收盘向前 |
| `horizon_ns` | 正整数纳秒观察时长，决定当日最后一个可完整观察的决策时点 |
| `max_age_ns` | 非负新鲜度 |
| `top` / `min_names` | 正整数，均默认 1。显式设为 `"top":null` 保留所有有分数的标的 |
| `interval_ns` | 默认0仅一次决策，正值周期决策 |
| `end_buffer_ns` | 默认0，额外收盘前缓冲 |

用 `alphazonai strategies targets` 查看账户退出规则。日内信号研究选 `exitRule` 为 `deselection` 的环境，观察时长不规定持仓多久。旧环境中的 `close` 仅按收盘时段平仓，`horizon` 按观察时长安排退出。`postOnlyEntry` 表示入场只挂单，不能假定成交。

原生 `self.session` 是字典，用 `int(self.session["open_ns"])` 转为整数纳秒。`signal_inputs` 是会话发布前可用的外部已声明输入。分钟采样继承 `SampledQuoteFactor` 并用 `on_sampled_quote`。成交或有序盘口观察按原始输入回调，不假定存在报价排名。会话时间、字段和数据模式见[数据](/zh/data/)。

资金研究可实现 `entry_weights(self, selected, quotes, scores)` 返回所选标的占剩余可用于入场资金的比例，相关状态每次 `score` 都重新初始化，不因早退保留陈旧的权重。`entry_cash_available_usd()`、`entry_buy_cost_usd(quote, quantity)` 用于资金账户回放；观察模式无资金可用时返回 `None`。期权的组合、乘数和担保资金不同，不能套普通股票公式。详见[原生因子契约](https://github.com/zhengui666/AlphaZonai/blob/v{{VERSION}}/skills/native-factor/SKILL.md)。

## 导入手写因子

本地可信实例设置 `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1`，必须 loopback + 策略令牌。导入保存源码，不执行 Python，也不会调用模型或启动回放。只导入你已经审核过的代码。

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies import --id "$FACTOR" --title "Book imbalance example" \
  --source-file signal.py --config-file factor-config.json \
  --research-end 2026-01-02 --token-file "$TOKEN_FILE"
alphazonai studies get --id "$FACTOR"
```

标题最多96字符、源码最多256000字节。无父因子的定义为第1代。ID 与相同定义关联，不可用旧 ID 覆盖其他定义。因子可以在多个独立回放 ID 中复用。

## 代际演化与组合

手动生成时可加 `--target "$TARGET"`，让模型看到实际输入类型、外部 K 线规格、费用和延迟。准备做历史账户比较时加 `--for-account`。网页的“信号运行环境”和账户选项传递相同信息。这一步只生成代码，回测日期在提交回放时选择。

```sh
CHILD=$(alphazonai id --format text)
alphazonai studies generate --id "$CHILD" \
  --brief-file followup.md --config-file factor-config.json \
  --parents "$FACTOR" --feedback "$REPLAY" \
  --research-end 2026-03-01 --query "order flow liquidity" \
  --token-file "$TOKEN_FILE"
alphazonai factors list --format text
```

`--parents` 可传一个或多个 UUID；`--feedback` 是已完成的回放 ID。子因子为最新父代 +1，独立可执行，继承兼容配置，并记录覆盖反馈内容的时间截止。改写方向独立保存、分别用未见日期回放。不要围绕某次已观察结果拟合常量再当样本外证据。

期权因子应对实际 `OptionContract` 标的打分，使用真实乘数。`option_chains()` 返回按标的、到期、乘数、类型组织的结构；有实际 `option_trades` 数据时 `option_prints()` 读取当前决策前新增成交，不能把成交当作已知买卖方向或凭空推导隐波。PM 二元合约需精确位置 ID、报价币种、价格与数量刻度及结算规则；原生历史执行不能保证实盘成交或组合原子性。

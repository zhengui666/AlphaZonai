# 研究工作流
自动研究以文献和机制假设为输入，保存可独立复用的因子并使用原生回放对照。评价依据是可查的因子与回执，而不是生成文字本身。

## 研究前冻结条件

明确目标市场、真实行情源、可用时段、方向、持有时间、基准、测量指标与费用假设。公开英文搜索词和私有 brief 分开。不要把已经见过的末端数据填进事前信号。一次自动研究默认三个连续研究轮次，各需至少一个有效会话；`--generations N` 改轮数，`--fixed-generations` 显式要求继续指定轮次。多运行几轮不等于更加可信。

## 文献服务

```sh
alphazonai literature search --query "intraday equity quote liquidity" \
  --before 2026-01-01 --token-file "$TOKEN_FILE" --format text
alphazonai literature arxiv --query "market microstructure" \
  --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature doi --doi "10.XXXX/EXAMPLE" \
  --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai papers list --format text
```

DOI 请换成真实值。来源包括 arXiv、Crossref、OpenAlex、机构报告及可选 Unpaywall。历史研究的截止日期约束论文的发布与版本，无法确证的版本不当成事前资料。生成至少需一份可读取论文；只读摘要要标注，PDF 引用使用真实原文页码。`--literature-limit` 仅规定主要论文数量（1–12，默认2），不改变发表截止或机构报告限制。

## 生成一个因子

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies generate --id "$FACTOR" \
  --brief-file brief.md --config-file factor-config.json \
  --research-end 2026-01-02 --query "relative book imbalance" \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$FACTOR" --format text
```

`research-end` 是所有研究输入之后第一日，不能用早于研究截止的时间作真正样本外结果。生成只保存定义，**不启动回测，也不下订单**。从因子库选择定义在新的时间区间独立回放。

## 自动迭代

```sh
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start 2026-02-01 --end 2026-03-01 \
  --query "intraday quote imbalance" --generations 3 \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$ID" --format text
```

默认信号观察。只有 compatible 原生现金账户目标需要执行结果时才加 `--execute`；多分支用 `--search-file`，见[组合研究](/zh/portfolio/)。

三个完整单因子轮次通常产生五次原生回放：首轮一份，之后每轮相同窗口的候选/基准两份。读取 `rounds`、`baselineReplay`、`selectedFactor`、诊断与每份实际回执；improve 保留候选，keep 保留基准，stop 可无获胜因子。对保留因子安排此前未查看的时间窗测试，不将连续分轮独立资金账户曲线直接拼接。

## 恢复与成本

受理 HTTP202 不是完成。`studies get` 或 `studies wait` 始终沿用原始 ID；本地等待超时不停止后台研究。恢复时复用已完成记录。模型调用不确定需按[运维](/zh/operations/)检查，不因网络错误盲重试。

使用根任务 `usage` 查看相关模型调用的输入、非缓存输入、输出等真实提供数据。平台不会给每一场研究自动提供固定模型 token/费用预算上限，需要结合账户和并发设置合理安排。

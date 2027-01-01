# 研究工作流
自动研究从公开文献出发，记录研究问题、因子版本和原生回放。

## 提出研究问题

先写清想改变的决策、可见数据、市场、时钟、成本和主要结果。公开检索词与私有简报分开。开放任务默认最多三轮，使用 `--generations N` 修改上限。`--fixed-generations` 显式要求跑完指定轮次。

开放题由规划者提出可互相区分的解释，复现任务保留指定表达式。用 `studies schedule` 预览各轮实际交易日期。若缺必要输入，规划可以直接结束。第一轮 `decision=stop` 且无回放时查看计划中的原因。需要核查实现时，诊断可回读该轮对应的源码。

用 `--basis-file` 传 JSON。`contextReplays` 列出可供研究参考的早期回放 ID。`selectedBy` 列出影响本次选择的全部回放 ID。`externalEnd` 是外部资料的 UTC 日期上界，不含当日。`incomplete` 表示历史不完整。手工回放支持后三项。同题修订仍使用 `--parents` 和 `--feedback`。详情中的 `basisSummary` 只追溯本次决策输入。已用于选题的时段按回顾性解释，缺少历史时无法确认独立性。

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

默认只观察信号。需要账户结果时，选择支持成交的历史报价目标并加 `--execute`。多分支用 `--search-file`，见[组合研究](/zh/portfolio/)。

三个完整单因子轮次通常产生五次原生回放：首轮一份，之后每轮相同窗口的候选/基准两份。读取 `rounds`、`baselineReplay`、`selectedFactor`、诊断与每份实际回执；improve 保留候选，keep 保留基准，stop 可无获胜因子。对保留因子安排此前未查看的时间窗测试，不将连续分轮独立资金账户曲线直接拼接。

## 恢复与成本

受理 HTTP202 不是完成。`studies get` 或 `studies wait` 始终沿用原始 ID；本地等待超时不停止后台研究。恢复时复用已完成记录。模型调用不确定需按[运维](/zh/operations/)检查，不因网络错误盲重试。

在根任务读取一次 `usage`。按有计量的输入汇总，缓存占比为 `sum(cachedInputTokens) / sum(measuredInputTokens)`，请求命中率为 `sum(hits) / sum(measured)`。同时比较未缓存输入、输出与缺失次数。

新回执的 `receipt.metrics.receiverMs` 是接收器总耗时，含原生回放 `replayMs` 和报告 `reportMs`，不含排队。复用同一回执时按 `reusedReplay` 找到原任务，耗时只计一次。

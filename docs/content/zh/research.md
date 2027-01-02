# 研究工作流

每项研究关联决策机制、历史输入、因子源码、原生回执和模型调用。研究页可发起因子生成、自动迭代或历史回放。

## 设计实验

明确决策时刻可获取的信息、标的范围、时钟、基线、期望结果和成交条件。另填公开检索关键词。预览日期分配：

```sh
alphazonai studies schedule --target "$TARGET" --start 2026-02-01 \
  --end 2026-03-01 --generations 3 --format text
```

自动研究默认三个连续开发轮次；`--generations` 指定上限，`--fixed-generations` 要求在建议停止的情况下仍完成指定轮次。规划阶段发现缺少关键观测时，可以在回放前停止。

## 文献与截止日期

```sh
alphazonai literature search --query "intraday liquidity" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature arxiv --query "market microstructure" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai literature doi --doi "10.XXXX/EXAMPLE" --before 2026-01-01 --token-file "$TOKEN_FILE"
alphazonai papers list --format text
```

填写真实 DOI。资料来自 arXiv、Crossref、OpenAlex、机构文献和可选的 Unpaywall。按排除结束日的截止时间核对公开日期与版本。因子生成至少需要一篇可读文献。查阅摘要、正文摘录、页码与文献标识。`--literature-limit` 控制主要文献 1–12 篇，默认 2 篇。公开检索词避免包含私有研究信息。

## 单独生成因子

```sh
FACTOR=$(alphazonai id --format text)
alphazonai studies generate --id "$FACTOR" --brief-file brief.md \
  --config-file factor-config.json --research-end 2026-02-01 \
  --query "quoted liquidity imbalance" --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$FACTOR"
```

保存定义、配置及参考资料。`--target` 提供行情上下文，`--for-account` 指定账户回测设计。生成后单独提交回放进行评价。

## 自动迭代

```sh
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start 2026-02-01 --end 2026-03-01 --generations 3 \
  --query "quoted liquidity imbalance" --token-file "$TOKEN_FILE"
```

默认仅测信号；兼容账户目标可增加 `--execute`。典型三轮实验有五次回放：首轮候选；后续每轮各有基线和候选。轮次保存因子、回放、可选 `baselineReplay`、决策与保留因子。诊断可调取新旧源码并查看原生对照，得出保留、改进或停止的结论。

## 记录选择依据

用 basis 文件记录选因子时已用过的信息：

```json
{
  "contextReplays":["REPLACE_WITH_REPLAY_UUID"],
  "selectedBy":["REPLACE_WITH_REPLAY_UUID"],
  "externalEnd":"2026-02-01",
  "incomplete":false
}
```

通过 `--basis-file basis.json` 传入。`contextReplays` 为讨论引用的已有回放；`selectedBy` 为影响选择的回放；`externalEnd` 为外部结果 UTC 排除结束日；`incomplete` 标记缺失历史。手工回放也支持选择依据。父因子、反馈、修复和此前轮次递归纳入 `basisSummary`。根据其日期、完整性和回顾性标记解释结果。使用相同区间比较，并在新日期验证保留方案。

## 观察和恢复

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
```

超时后继续使用原 ID。Codex 可复用同项研究的上下文，完整请求和回执用于恢复。缓存输入比例为累计 `cachedInputTokens / measuredInputTokens`，已测调用命中率为累计 `hits / measured`。同时查看缺失统计及实际供应商、模型。回执 `receiverMs` 含 `replayMs` 与 `reportMs`，排除排队时间。计算耗时合计时沿 `reusedReplay` 追溯至初始回执。

# 组合研究

在同一决策时钟上合并兼容因子的排名；账户回测共享一个原生账户、资金和费用模型。

## 自动组合搜索

新建 `search.json`：

```json
{
  "objective":"Maximize native net P&L on validation",
  "constraints":["Use the same dated universe and fee assumptions","Require reconciled cash"],
  "branches":4,
  "additionalGroups":[[1,3],[2,4]],
  "rankWeights":[2,1,1,1]
}
```

分支数量 2–8，默认 4。额外组合组至少包含两个互异分支编号，从 1 开始。权重为 1–10000 的正整数，按分支顺序对应，重复组自动去重。权重用于带符号的中间排名聚合；仓位根据选中标的和原生账户资金分配。验证前固定权重和组合候选。

```sh
PORTFOLIO=$(alphazonai id --format text)
alphazonai studies research --id "$PORTFOLIO" --brief-file brief.md \
  --config-file factor-config.json --search-file search.json --target "$TARGET" \
  --start 2026-01-02 --end 2026-06-01 --query "cross sectional liquidity" \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$PORTFOLIO"
```

网页研究表单填写组合目标后进入组合模式。现金收益评价要求兼容的账户目标。

## 区间划分

默认前 60% 已排期场次作为开发期，接下来 20% 为验证期，最后 20% 为留出期。可用目标日历中的 UTC 日期指定 `validationStart` 和 `holdoutStart`。开发每轮、验证及留出均至少有一个场次。

各分支共享初始文献，独立开发。验证期测试完整组合、单因子、三成员以上逐个剔除，以及额外候选组。两成员组合的剔除对照复用单因子结果。验证选择出的方案进入留出期；若验证未通过，研究可以没有最终方案。

可选 `holdoutControls`：`members`、`leaveOneOut`、`equalWeight`。选定方案后才在留出期运行这些对照，复用重复结果。`holdoutComparisons` 给出主组减对照的差值；`holdoutBasis` 记录选择依据。

可选稳定性要求：

```json
{"stability":{"minActiveDaysPerBlock":2,"minPositiveBlocks":2,"beatSinglesBy":"netExBestDay","holdoutProfit":"positiveExBestDay"}}
```

验证和留出各按场次时间分为三块，现金跨块延续。启用稳定性时，默认每块至少 1 个活跃日，允许正收益块数量为 0。`beatSinglesBy` 可用 `netPnl`、`worstBlockNet`、`netExBestDay`，组合需严格超过全部兼容单因子。`holdoutProfit` 可用 `positiveNet` 或 `positiveExBestDay`。证据不完整时相应条件不通过。

## 手工组合回测

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR_A,$FACTOR_B" \
  --rank-weights 2,1 --target "$TARGET" --start 2026-06-01 --end 2026-07-01 \
  --execute --token-file "$TOKEN_FILE"
```

因子配置需兼容。默认等权排名；合并使用共同已评分标的的交集。在同一时钟检查覆盖率和相关性。

## 组合库

组合库按照两个及以上因子的准确 ID 与对应整数权重归类，同组可包含多次回测，与输入顺序无关。配对观察留在回测页。支持按信号名称、ID、目标或研究 ID 搜索。每行链接至具体回测和来源研究，显示区间、目标、来源（手工、验证、留出主组或对照）、状态；账户有效时展示 USD 净损益、基准超额收益、年化夏普与最大回撤。

原始接口为 `GET /api/portfolio-library`。根研究记录中可查看 `branchIds`、`validationIds`、`holdoutReplay`、`holdoutControlIds`、`skippedGroups`、`validationIssues`、`diagnosis` 与 `verdict`。

## 回放复用

为经过完整清单核验、不会变化的行情目录设置 `immutable_catalog_sha256`，自动研究的相同输入可复用回执。任何输入变化都需更新摘要。手工回放始终执行。可选 `window_cache` 使用专用私有目录保存不可变窗口视图，清理前先停止相关任务。

# 组合研究
多个因子通过共同的决策时钟与组合排名形成统一信号，兼容情况下使用同一个资金账户。它不是多份分别重置账户的收益曲线相加。

## 定义搜索任务

选择一致的历史目标、日期、Actor 参数和执行模式。`search.json`：

```json
{
  "objective": "Maximize native net return on the validation interval",
  "constraints": ["Use the same dated universe and fee model", "Require reconciled cash"],
  "branches": 4,
  "additionalGroups": [[1,3],[2,4]],
  "rankWeights": [2,1,1,1]
}
```

`branches` 2–8，默认4；`additionalGroups` 中标号从1开始、组内至少2个不同分支，重复组合仅运行一次。`rankWeights` 每个为1–10000的正整数，按分支相同顺序设置；影响有符号 midrank，不是直接的资金权重。额外组合与权重应在查看验证集结果前决定。

```sh
PORTFOLIO=$(alphazonai id --format text)
alphazonai studies research --id "$PORTFOLIO" \
  --brief-file brief.md --config-file factor-config.json \
  --search-file search.json --target "$TARGET" \
  --start 2026-01-02 --end 2026-06-01 \
  --query "cross sectional intraday liquidity" --execute \
  --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$PORTFOLIO" --format text
```

网页研究表单有组合目标时支持该模式。资金收益目标应搭配兼容现金报价目标和 `--execute`；仅观察的目标用原单因子工作流。

## 开发、验证、留出期

默认按准入会话 60%、80% 的位置划分三个时间段；可通过 `validationStart` 和 `holdoutStart` 指定实际 UTC 会话日期。每个开发轮次和后两个窗口至少需要一个会话；真正有效性需要更多独立样本。

```text
开发集：分支 A、B、C、D 各自迭代
                 ↓
验证集：全组合、单因子、逐一剔除、额外组
                 ↓
留出期  入选组合及请求的同期对照
```

初次文献共享，各分支独立演化。验证阶段先全组合，再独立单因子，三个及以上分支时逐一去除一个分支，最后附加组；两个分支时单因子等同剔除控制。无组合满足条件可以不选获胜者；留出期结果不反向喂给同一开发任务。

需要衡量边际贡献时，在 `search.json` 中加入 `"holdoutControls":["members","leaveOneOut","equalWeight"]` 的必要子集。默认只跑入选组合。分别比较单体、逐一去成员及等权排名。两成员的单体与去一共用回放。已等权时无需再跑等权组。查看 `holdoutControlIds` 和 `holdoutComparisons`，差额按主组减对照计算。缺失对照时相应问题仍未解决。

在目标里分开写验证期的选择条件和留出期要回答的问题。`holdoutControls` 仅在选择后运行。根任务的 `basisSummary` 记录发起时的输入，`holdoutBasis` 还包括影响最终选择的开发和验证回放。

## 可选稳定性条件

```json
{
  "stability": {
    "minActiveDaysPerBlock": 2,
    "minPositiveBlocks": 2,
    "beatSinglesBy": "netExBestDay",
    "holdoutProfit": "positiveExBestDay"
  }
}
```

验证和留出期各划分为3段连续会话。`minActiveDaysPerBlock` 默认1，`minPositiveBlocks` 默认0（存在 stability 配置时）。`beatSinglesBy` 可选 `netPnl`、`worstBlockNet`、`netExBestDay`，要求严格胜过各单因子验证对照。`holdoutProfit` 的 `positiveNet` / `positiveExBestDay` 分别是净收益为正与剔除表现最佳一日后净收益为正。现金和结算跨区块连续。缺失、不对齐或不能对账的证据不能当通过。

## 查看结果及手动组合

根任务查看 `branchIds`、`validationIds`、`selectedReplay`、`holdoutReplay`、`diagnosis`、`verdict`；同时检查 `skippedGroups`、`validationIssues` 和原始回执。相关性使用同一时钟共有标的。高相关性只提供诊断，不能自动得出“因子一定应剔除”。

```sh
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR_A,$FACTOR_B" \
  --rank-weights 2,1 --target "$TARGET" \
  --start 2026-06-01 --end 2026-07-01 \
  --execute --token-file "$TOKEN_FILE"
```

缺省等权，因子配置必须兼容，共同打分标的才进入组合。组合回放的账户、费用和选择结果直接看回执，不能另行相加净值。

`immutable_catalog_sha256` 只应为所有数据经运营者校验而且不再变化的输入设置，允许相同自动研究复用原生回放；必须在任何输入变动时修改摘要。`window_cache` 可设置为与摘要关联的专用本地目录；手动 replay 始终独立运行。变化中的行情目录不要设置不可变标记。

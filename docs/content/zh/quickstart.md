# 快速上手

使用已配置的 L1 报价目录运行一次信号研究。先验证盘口假设，再进行历史账户成交回测。

## 1. 检查实例

完成[安装](/zh/installation/)和[配置](/zh/configuration/)。Docker 镜像内已安装 CLI。在宿主机使用匹配版本的源码目录（Node.js 24+），可先定义 shell 函数以执行下文示例：

```sh
node ./cli/alphazonai.mjs doctor --format text
alphazonai() { node ./cli/alphazonai.mjs "$@"; }
```

也可用 `docker exec alphazonai alphazonai` 调用容器内 CLI。检查实例：

```sh
alphazonai doctor --format text
alphazonai models list --format text
alphazonai strategies targets --format text
```

选择包含至少三个交易场次、具备原始买卖价和数量的目标。将策略 Token 存在私有文件中。使用 `docker exec` 时，输入文件路径需在容器内可见。

## 2. 准备实验

新建 `brief.md`：

```text
在卖一价不变时，比较卖一挂单量减少后与补充后下一秒的买一价。
每秒根据已收到的报价采样。排除缺失或陈旧报价。
在相同标的、相同决策时钟下比较，报告覆盖率、报价侧收益与缺失退出。
```

新建 `factor-config.json`：

```json
{"offset_ns":0,"horizon_ns":1000000000,"max_age_ns":1000000000,"interval_ns":1000000000,"top":null}
```

每秒决策一次，观察下一秒的报价；报价最大允许年龄为 1 秒。`top:null` 保留所有已评分标的。

## 3. 提交研究

替换为实际目标与数据范围。结束日期采用 UTC，不含当天。

```sh
TARGET=equity-l1
TOKEN_FILE=/path/to/private/strategy-token
START=2026-01-02
END=2026-02-01
ID=$(alphazonai id --format text)
alphazonai studies research --id "$ID" --brief-file brief.md \
  --config-file factor-config.json --target "$TARGET" \
  --start "$START" --end "$END" --query "quoted liquidity imbalance" \
  --token-file "$TOKEN_FILE" --dry-run
```

删除 `--dry-run` 后正式提交，保存任务 ID。网页亦可从研究台 → 新建研究填写 brief、关键词、目标、日期与因子配置，选择仅信号模式。

```sh
alphazonai studies wait --id "$ID" --wait-ms 60000 --format text
alphazonai studies get --id "$ID" --output study.json
alphazonai factors list --format text
```

轮询超时时，继续用原 ID 读取或等待。查阅覆盖率、候选与基线、最终保留的因子；打开关联回测查看原生回执。

## 4. 回测已保存因子

选择尚未用于研究的历史区间。如需原生账户回测，增加 `--execute`。

```sh
FACTOR=REPLACE_WITH_SAVED_FACTOR_UUID
REPLAY=$(alphazonai id --format text)
alphazonai studies replay --id "$REPLAY" --factors "$FACTOR" \
  --target "$TARGET" --start 2026-02-02 --end 2026-03-01 \
  --execute --token-file "$TOKEN_FILE"
alphazonai studies wait --id "$REPLAY" --format text
```

检查成交、费用、空闲及无效场次、账户现金对账。账户回测要求兼容的交易所、费用、延迟和结算配置。复用已观察区间时增加 `--retrospective`。多个假设的实验见[组合研究](/zh/portfolio/)。

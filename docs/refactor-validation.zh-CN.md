# AlphaZonai 重构验收记录

基线为 2026-12-12 核对的 [main · b726647](https://github.com/zhengui666/AlphaZonai/tree/b726647487ea69b09a0a8f6c48b9174adee695cc)。编号对应[原方案](main-review-and-simplification.zh-CN.md)。原方案保留问题出现时的文件和行号，以下链接指向本版实现和回归测试。

## 使用时最明显的变化

| 要回答的问题 | 入口 | 实际行为 |
|---|---|---|
| 单笔跌超 2% 后五分钟涨了几次 | `events stats` | 逐流找相邻观测，计算有效到期收益。示例五次全跌时显示 **0/5、平均 −3%**。到期价全缺时不报 0%。 |
| 同一公式换个时段还有效吗 | `factors evaluate` | 只测指定修订和窗口。保留原始分数，方向可取自先前同口径测量。可点名对照，无方向时不根据本次得分选符号。 |
| 找新的反转机制 | `runs start` | 明确候选数和模型提交上限。只在发现期设计、选取，再打开留出窗口。检索按需开启。 |
| 昨天实际付了多少手续费 | `performance review --kind fees` | 对成交先去重再汇总，按账户、策略、币种给出已知费用和缺口。 |

只有表中的开放探索需要模型。前三项都在研究结果处结束。具体参数见 [CLI 工作流](../cli/WORKFLOWS.md)。模型问答、完整复盘和策略交付分别请求。

## A　请求、存储和任务状态

| 编号 | 实现和验证 |
|---|---|
| 26、27 | [请求解析](../src/research-context.ts)统一默认值和业务字段。重试先比较已受理请求，再读当前模型配置。同 ID 改数据或目标会冲突。CLI 保留字段名和原因。[请求测试](../tests/research-context.test.ts) · [CLI 测试](../tests/cli.test.ts) |
| 30 | [模型设置](../src/model-settings.ts)按模型能力解析角色、推理档位和速度。验证切换模型和角色覆盖时的有效选择。[测试](../tests/model-settings.test.ts) |
| 36、37 | [Pi 记录](../src/run-state.ts)按研究 ID 分开，索引只存摘要。[等待与订阅](../src/run-api.ts)只发状态，慢连接合并为最新值。候选、源码和完整证据单独读。[事务测试](../tests/durable.test.ts) · [订阅测试](../tests/run-api.test.ts) |
| 38、39 | [扩展](../src/extension.ts)负责注册任务和工具。规划、候选、评价、结算与策略分别实现。移除旧折数、历史角色、旧检查点解析和扫描补录。启动时拒绝旧应用库。修订创建时记录直接来源，导出使用第 4 版格式。[集成测试](../tests/factor-benchmark-integration.test.ts) · [谱系测试](../tests/method.test.ts) |
| 56、57 | [调度](../src/run-tasks.ts)按暂停序号恢复，核对 Pi 终态和未完成清理。覆盖同代暂停两次、过期信号、睡眠中重启、停止和工作进程故障。[测试](../tests/durable.test.ts) |
| 64 | [CLI](../cli/alphazonai.mjs)在查询写入结果时保留原服务地址。等待时限覆盖请求和响应体，断线后不自动重发写操作。[测试](../tests/cli.test.ts) |
| 66、67 | [严格类型检查](../tsconfig.json)覆盖生产 TypeScript。[CI](../.github/workflows/ci.yml)将类型、完整测试、SSH、镜像 HTTP 和隔离求值放在同一发布依赖里。标签发布下载已验证镜像并复核 ID。 |

## B　固定复测与证据

| 编号 | 实现和验证 |
|---|---|
| 01、02 | [对照判定](../src/factor-benchmark.ts)分窗核对快照、候选和对照定义、方向、共同样本与差值。缺任一直接亲代或必要对照、重复配对、数据不一致都无法确认。实测无增益单列。[双窗测试](../tests/workflow-benchmarks.test.ts) · [快照测试](../tests/test_fixed_receipt_binding.py) |
| 03 | [结算](../src/run-results.ts)区分正常低分、缺样本和执行故障。记录第一处失败和分类计数。留出计算失败时保留发现期结果。[故障测试](../tests/durable.test.ts) |
| 07、08、09、12 | [输入分析](../quant/factor_plan.py)统一字段、因果算子和声明检查。明确无数据时停止，未知时按实际实现预检。对照按流预热，缺价保留为缺失。移除会混合不同频率的旧写法。[评价器测试](../tests/test_evaluator_contract.py) · [评分测试](../tests/test_quant.py) |
| 22、48 | [Pi 测量任务](../src/evaluations.ts)允许直接测预置或登记的修订。输入按声明和实际读取检查。无模型、重试、进程恢复、指定失败修订作对照、引用其他方向和改参数冲突均有测试。对照资格不会升级成派生资格。[复测测试](../tests/evaluations.test.ts) |
| 28、40 | [选取图表](../web/feedback.js)读已保存的分组和阈值。并发从 8 调到 2 再切回自动时，只改变新增任务数，进度分母保持不变。[界面测试](../tests/ui.test.ts) · [并发测试](../tests/workflow-benchmarks.test.ts) |
| 41、58 | [资源调度](../src/score-resources.ts)区分内存未知、暂时不足和超过硬限制，取消后等进程退出再释放。按完整流分批，分别缓存输入资格与最终分数。[调度测试](../tests/score-resources.test.ts) · [批量测试](../tests/test_batch_score.py) · [缓存测试](../tests/test_score_cache.py) |
| 49、50 | [取数和标签](../quant/bridge.py)按可用时间、标的和数据流对齐。区分报价时效与到期价容忍度。截面使用报价中点，歧义数据流不混用。[目录测试](../tests/test_research_catalog.py) · [时钟测试](../tests/test_evaluator_contract.py) |
| 55 | 对逻辑内容算摘要，记录查询、字段、时钟、运行时和数据版本。同修订同区间再次测量可回看前次记录并核对数据是否变化。数据摘要不能还原原始行情。[摘要测试](../tests/test_evaluator_contract.py) · [历史展示](../web/evaluations.js) |

## C　问题与统计口径

| 编号 | 实现和验证 |
|---|---|
| 10、51 | [评分](../quant/score.py)区分可用输入、主动不发信号、意外缺失和实际配对。说明全部样本的描述性分数和支持方向选择的子样本，缺乏独立支持的序列不参与方向与选取。[测试](../tests/test_series_score.py) |
| 47 | [事件计算](../quant/bridge.py)用隔离评价器识别严格超过阈值的相邻跌幅，再关联未来收益。统计命中、有效、上涨、持平、缺失和重叠。可选择冷却。执行条件与原请求不一致时拒绝给出答案。[数值测试](../tests/test_evaluator_contract.py) · [请求测试](../tests/evaluations.test.ts) |
| 52 | [选取](../src/method.ts)先剔除不合格和重复排名，再按模式、二值或连续信号分组。发现期固定分位、名额、方向和顺序。留出失败或复核否决不能换人递补。[选取测试](../tests/method.test.ts) · [双窗测试](../tests/workflow-benchmarks.test.ts) |

## D　开放探索与来源

| 编号 | 实现和验证 |
|---|---|
| 04、05 | [反馈](../src/run-results.ts)把正例、负例和未评分项分开。[规划](../src/planning.ts)只交叉兼容的亲代，找不到第二个亲代时记录改用变异的原因。[测试](../tests/durable.test.ts) |
| 11、16 | [候选流程](../src/candidate.ts)记录输入变更前后及理由，再复核并使用同一份声明。纯声明修复跳过 Coder。格式纠正、实现返工和执行故障分开，原样重复不无限重试。[测试](../tests/candidate.test.ts) |
| 13、14、15 | [角色指令](../src/agent.ts)和[候选提示](../src/candidate-prompts.ts)只给当前步骤需要的信息。Lead 分配可验证的不同假说，程序填写已有的时钟和字段。初审一次返回代码与逻辑两项结论，最终复核使用新会话。[提示测试](../tests/prompt-cache-contract.test.ts) · [回放](candidate-latency.md) |
| 17、18 | 每代保存可检查的样例，下一轮直接引用。末代没有额外的反馈模型调用。回归用例检查执行次数、可用字段、方向、选择和故障结果。[工作流测试](../tests/durable.test.ts) · [选取测试](../tests/method.test.ts) |
| 19、20、54 | [本地查询](../src/local-factor-search.ts)冻结可见修订和验证状态。自动派生要求历史资格，精确 ID 也遵守时间范围。四个自动名额由多次检索共享。显式选择的公开草稿与自动派生分开。[重启测试](../tests/factor-library-integration.test.ts) · [亲代测试](../tests/factor-parents.test.ts) |
| 21、23 | [因子发现](../src/factor-discovery.ts)统一清单解析，保留版本、改编关系、原作与引文。缺原作时只作灵感。区分搜索到的资料与分支实际采用的来源。[清单测试](../tests/factor-discovery.test.ts) · [文献测试](../tests/publication-discovery.test.ts) |
| 24、25 | [检索工具](../src/research-tools.ts)给 Lead 和 Research 使用同样的外发检查。公开检索和本地检索单独开启，关闭前者也排除远程清单。排队超时与无结果分开。预览展示任务规模和预算。[队列测试](../tests/arxiv.test.ts) · [命令测试](../tests/cli.test.ts) |
| 53 | [预算](../src/agent.ts)按 Pi 任务和请求 ID 计逻辑提交，传输重试单列。末代先预留独立复核额度，确认后按实际名单调整。8 次调用的测试中，第二个候选返工耗尽可用额度，第一个仍能复核。记录不同实现数、入围与通过数、同一查询已揭示的重叠区间。[并发与重启测试](../tests/durable.test.ts) |

## E　绩效与配置

| 编号 | 实现和验证 |
|---|---|
| 29、63 | [复盘页](../web/reviews.js)按参与快照查结果，模式总览单独查询。中英文区分研究右开区间与复盘截止时刻，分别显示无记录、未测和实测为零。[界面测试](../tests/ui.test.ts) · [复盘测试](../tests/review.test.ts) |
| 31、32、33 | [复盘计算](../src/review-analysis.ts)分出费用、问答、完整分析。[金额解析](../src/review-money.ts)保留十进制数和返佣。先按成交身份去重再取样，缺失、解析失败、冲突单列，跨币种不相加。没有共同区间不计算差额。[测试](../tests/review-analysis.test.ts) |
| 34、35 | [上传](../quant/performance.py)按日采集，拒收单独记日志，超时按 ID 对账，限流按响应退避。新安装的[自动复盘](../src/daily-review.ts)默认关闭，开启后关联实际复盘 ID，支持迟到数据与漏跑日期。[发布器测试](../tests/test_performance.py) · [调度测试](../tests/daily-review.test.ts) |
| 62 | [日报](../src/review-day.ts)用实际覆盖范围。更早开仓不扩展记录区间，跨日持仓和区间成交分别统计。[覆盖测试](../tests/review-analysis.test.ts) |
| 65 | [配置](../src/settings.ts)检查编辑版本，页面只提交改动项。过期页面不能覆盖目标审计要求或清空未编辑的凭据。[并发修改测试](../tests/settings.test.ts) |

## F　策略与诊断

| 编号 | 实现和验证 |
|---|---|
| 06 | [策略证据](../src/strategy.ts)按指定组的封存排名取最终通过者，最多八项，列出省略项。十取八使用前八，公式与实现保持完整。[测试](../tests/strategy_delivery.test.ts) |
| 42、44 | 发送端与[接收端](../quant/strategy_receiver.py)共用[边界样例](../tests/strategy-limits.json)。按 Unicode 和 UTF-8 字节核对长度，保留具体错误。现金、时段和结算审计复用[成交读取](../quant/strategy_fills.py)，各项独立判断。[协议测试](../tests/test_strategy_statistics.py) |
| 43、59 | [Pi 策略任务](../src/strategy-tasks.ts)全局登记构建 ID，绑定研究与目标，重试先查结果。派发后回执不明保留待核对状态，不自动重推。暂存不会激活。[重试测试](../tests/strategy_delivery.test.ts) · [接收测试](../tests/test_strategy_delivery.py) |
| 45、46 | [配对诊断](../src/paired-diagnostics.ts)私有登记，两个执行共用时限，指出超时一方。对照与候选分别说明不可测原因。[盘口导入](../quant/observed_quotes.py)按可查的采集记录核实来源。改目录名不改变资格。[诊断测试](../tests/paired-diagnostics.test.ts) · [来源测试](../tests/test_observed_quotes.py) |
| 60、61 | [统计](../quant/strategy_statistics.py)和[回测页](../web/backtests.js)保留场所、账户与币种，区分余额变化、已实现盈亏、持仓估值和收益。交换账户顺序不改变合计。估值或资金流水不足时不推算总权益收益。[统计测试](../tests/test_strategy_statistics.py) |

## 验证方法和适用范围

**最终通过 342 项，零失败、零跳过。** 其中 Node.js 216 项，Python 126 项。严格类型检查、网页与 CLI 脚本语法检查、三类研究命令预览、镜像 HTTP 与隔离测试、`git diff --check` 均通过。验证镜像 ID 为 `sha256:bd48224e72b2ec629b0a2c07b833eef388e5d0526297048cf564df8511d069e0`。

第一次全量复验时，Docker VFS 重复保存目录层耗尽了本机磁盘，78 个 Python 用例出现磁盘写入错误，容器无法启动。清理本轮旧构建产物后，将应用目录合并为一层，重新构建并从头运行所有检查。以上数字取自最后一次完整运行。NautilusTrader 测试中仍有依赖库调用 `Timestamp.utcnow` 的弃用警告。

运行环境为 Node.js 24、Python 3.12、Linux、Bubblewrap 和本机临时 OpenSSH 接收端。安装步骤见 [README](../README.md)。在项目根目录执行以下命令。

```sh
npm run typecheck
ALPHA_TEST_SSH=1 npm test
docker build -t alphazonai:verify-work .
bash tests/check_image.sh alphazonai:verify-work http
bash tests/check_image.sh alphazonai:verify-work isolated
git diff --check
```

本次构建通过 BuildKit 的 `build-ca` 临时挂载使用本机证书链。它只供依赖安装使用。HTTP 检查覆盖冷启动、设置、静态资源、网页写权限和真实 CLI 受理。隔离检查覆盖求值、未来信息拒绝与批量评分。发布路径仅在本地模拟依赖失败、普通分支、镜像 ID 不符和合格标签，未向仓库或镜像服务发布。

- [完整研究流程](../tests/factor-benchmark-integration.test.ts)使用合成行情、真实 NautilusTrader、Pi SQLite、隔离评价器和脚本化模型回复。覆盖关停重开、复测、事件统计、研究详情、轻量状态与导出。界面测试覆盖数据、文案、路由和交互函数，未进行真实浏览器逐页验收。
- [候选回放](candidate-latency.md)两次得到相同的 4 个可评分候选和 26 次模型提交。[提示缓存](prompt-cache-study.md)的独立样例记录 93 次本地提交。没有调用外部模型，无法据此推算真实价格、缓存命中率或模型质量。
- [状态写入测量](method-mapping.md#cost-of-a-progress-update-36)分别保留 1、10、100 份历史报告，每组对活动研究更新 40 次。每次 Pi 增量均为 36 字节，SQLite WAL 平均增长 16,686 字节。未覆盖长任务内的周期性全量检查点。
- [评分对照](scoring-performance.md)用 4,096 条合成观测、8 个标的、4 个因子、2 个工作进程检查单项与批量结果。两者的分数、选取分数和覆盖一致。数据规模不足以推断生产吞吐。
- 75% 发现、25% 确认，组内名额和信号支持门槛属于本版研究方法。测试可检查时间隔离、方向和样本口径。市场上的稳定性与统计显著性仍需独立数据验证。

## 切换时需要知道的事

1. 使用空的应用状态目录，重新配置模型、权限、接收目标和 Nautilus 目录。服务、CLI、网页与接收器一起切换。保留旧状态和原始行情，不导入旧任务。
2. 切换前核对旧调度器、未结束任务和已派发的外部动作。一次只运行一套调度。回退要使用旧应用及其自己的状态目录。
3. 上传失败后的暂存位于节点内存，最长七天。节点退出会失去待重试内容。目标变更检查覆盖已保存路径、别名和审计设置，无法证明远端文件内容保持不变。
4. 本轮没有接触生产账户，没有启动研究用的纸面基准、模拟盘或实盘。策略接收和原生回测测试均限于自动化夹具及临时目录。

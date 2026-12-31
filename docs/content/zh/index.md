# 让量化研究有证据可循
AlphaZonai 是一个开源、自托管的量化研究工作台，将 Codex App Server 的研究判断与因子编写能力连接到 NautilusTrader 的原生历史回放，并记录每次研究的数据假设、因子血缘、回测结果与证据。

**版本 v{{VERSION}} · CLI 契约 4 · MIT 协议。** 文档依据已发行的真实实现，而非托管交易服务的宣传。

[开始使用 →](/zh/quickstart/) · [Docker 安装](/zh/installation/) · [GitHub 源码](https://github.com/zhengui666/AlphaZonai)

## 可以做什么

| 功能 | 产物 |
|---|---|
| 文献驱动研究 | 有时间边界的论文、公开来源与机制假设 |
| 因子生成/导入 | 可独立复用的 Python 因子、配置、参考资料及血缘 |
| 历史信号观察 | 原生决策、覆盖率、报价标记及 Rank IC |
| 历史资金账户回测 | 原生模拟订单、成交、费用、现金、仓位和绩效 |
| 多分支组合研究 | 多个独立分支、验证控制组、组合及封存盲测 |
| 实际绩效复盘 | 已有 Nautilus 模拟/实盘节点的只读快照及 AI 复盘 |

## 三层分工

```text
                 网页 / CLI / HTTP API
                         |
                     AlphaZonai
        配置 · 文献检索 · 持久任务 · 证据记录
                      /       \\
            Codex App Server   NautilusTrader 原生接收器
            假设、计划和代码    行情 → 时钟 → 信号 → 订单 → 账户
                      \\       /
                       SQLite
```

AlphaZonai 负责胶水；Codex 做研究判断；NautilusTrader 负责量化计算、撮合和账户统计。研究请求只做历史回放。不能把生成的研究文字、正向信号或中间价标记当成已经实现的交易收益。绩效导入不会启动实盘交易。

## 按角色阅读

- 第一次使用：先看[安装](/zh/installation/)、[配置](/zh/configuration/)和[快速上手](/zh/quickstart/)。
- 研究人员：阅读[数据契约](/zh/data/)、[研究流程](/zh/research/)、[因子](/zh/factors/)、[组合](/zh/portfolio/)与[执行](/zh/backtesting/)。
- 开发及运维：阅读[架构](/zh/architecture/)、[CLI](/zh/cli/)、[API](/zh/api/)、[排障](/zh/operations/)与[贡献指南](/zh/contributing/)。

## 当前版本的边界

项目推荐使用 Docker 镜像在自己的设备/服务器部署。用户负责提供兼容的 Nautilus 历史目录、真实日历、数据可用性和费用假设。当前版本包含符合配置条件的历史股票、期权、pUSD 二元合约执行路径，以及成交观察、有序 L2 观察等模式。它不随镜像赠送全市场历史行情、券商账户或通用实盘交易接口。

文档依据发行源代码 `{{REVISION}}`；可用 AI 模型由真实账户动态返回。任何策略效果都应由其数据、时钟、费用、账户和独立样本支撑。

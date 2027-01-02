# 系统架构

AlphaZonai 负责编排研究流程；Codex 及配置的模型供应商负责研究判断，NautilusTrader 负责量化计算。

```text
                Web · CLI · HTTP
                       |
                   AlphaZonai
         设置 · 任务 · 研究记录 · SQLite
              /                   \
     Codex / 直连 API         隔离接收器
     规划、代码、复盘         NautilusTrader
                                 |
                         行情 · 原生账户
```

## 源码分布

| 组件 | 文件 |
|---|---|
| 界面与接口 | `web/src/`、`cli/alphazonai.mjs`、`src/server.ts` |
| 持久化流程 | `src/store.ts`、`src/studies.ts`、`src/study-input.ts`、`src/study-basis.ts` |
| 模型连接 | `src/codex/`、`src/model-settings.ts`、`src/model-turn.ts`、`src/direct-provider.ts` |
| 文献 | `src/literature.ts`、`src/arxiv*.ts`、`src/papers.ts`、`src/pdf.ts` |
| 原生进程 | `quant/strategy_receiver.py`、`quant/strategy_backtest.py` |
| 量化计算 | `quant/nautilus_ext/`、`native/` |
| 研究指令 | `skills/` |

## 任务生命周期

提交时固定请求 UUID 和输入；文献检索记录可用日期；编写因子后，由隔离接收器执行回放。诊断角色读取回执，提出保留、改进或停止。调度器保存依赖和已完成步骤，重启后复用已完成的调用与回执。结果未知的模型调用进入待核实状态。

## 模型角色

| 角色 | 任务 |
|---|---|
| `lead` | 假设与实验规划 |
| `research` | 文献依据 |
| `coder` | 因子实现和修复 |
| `diagnostician` | 原生结果对照与解释 |
| `reviewer` | 绩效快照复盘 |
| `translator` | 界面文本翻译 |

角色可继承默认模型，也可独立设定多个角色使用的同一模型。详见[配置](/zh/configuration/)。

## 时间与数据

`ts_event` 为事件时间，`ts_init` 为数据记录中的可用时间。数据所有者负责核实历史可用性。场次发布、决策、订单到达、收盘、资金结算分别有独立时钟。分日流式读取维持同一个原生引擎与账户；每份回执记录实际运行的 Nautilus 版本。网页和 CLI 共用接口及持久化记录。

# AlphaZonai

Self-hosted quantitative research with Codex and NautilusTrader. Develop factors, measure signals, run native historical accounts and review existing trading performance from one workbench.

**Source edition:** `{{REVISION}}` · **Package:** v{{VERSION}} · **License:** MIT

[Quickstart](/quickstart/) · [Docker installation](/installation/) · [GitHub](https://github.com/zhengui666/AlphaZonai)

## Workbench

| Page | Work |
|---|---|
| Workspace | Literature search, factor generation, iterative experiments and evidence |
| Signals | Saved Python actors, source, ancestry and replay history |
| Portfolios | Combinations grouped by member IDs and rank weights; each backtest retains its own metrics |
| Backtests | Signal observation, paired comparisons, historical cash accounts and native receipts |
| Library | Papers, excerpts and source references |
| Performance | Imported paper/live account snapshots |
| Reviews | Scheduled or on-demand review of imported accounts |
| Settings | Model connections, role configuration, fallback priority and native targets |

## Research pipeline

1. Define an observable mechanism, a dated universe and a comparison.
2. Search publications available before the research cutoff.
3. Generate or import a standalone Nautilus actor.
4. Replay development sessions; inspect coverage, executable-side marks and account cash.
5. Compare controls and freeze the selected definition before holdout.
6. Retain the source, inputs, model calls and native receipts for subsequent experiments.

See [research](/research/), [factor authoring](/factors/), [portfolio experiments](/portfolio/) and [execution](/backtesting/).

## Requirements and scope

Bring a Linux Docker host, model credentials, historical Nautilus catalogs and dated instrument/venue metadata. Supported inputs include original L1 quotes, trades, selected bar inputs, sampled quotes and ordered L2 observation. Compatible historical targets cover equities, options and pUSD binary contracts. Research runs are historical. Performance imports read existing paper or live nodes; there is no general-purpose live order endpoint.

The source edition follows the main branch. Published Docker tags may lag development features; consult [installation](/installation/) for the matching build.

# Research with evidence, not just ideas.
AlphaZonai is an open-source, self-hosted quantitative research workbench. It connects Codex App Server's research and code generation to NautilusTrader's native historical replay, preserving the lineage, data assumptions and evidence behind every factor.

**Release: v{{VERSION}} · CLI contract 4 · MIT.** This documentation describes the released implementation, not a hosted trading service.

[Get started →](/quickstart/) · [Install with Docker](/installation/) · [Source on GitHub](https://github.com/zhengui666/AlphaZonai)

## What you can do

| Workflow | Output |
|---|---|
| Literature-driven research | Dated papers, sources and falsifiable hypotheses |
| Generate or import factors | Reusable Python definitions, configuration, references and lineage |
| Historical signal replay | Native decision counts, coverage, executable-side quote marks, rank IC |
| Historical account replay | Native orders, fills, commissions, cash, positions and performance statistics |
| Portfolio research | Independent branches, validation controls, ranked combinations and a sealed holdout |
| Performance review | Read-only snapshots of existing paper or live accounts and structured AI review |

## The division of responsibilities

```text
                 Web / CLI / HTTP API
                          |
                     AlphaZonai
      settings · literature · scheduler · durable evidence
                       /       \\
             Codex App Server   Native NautilusTrader receiver
              plans and code    data → clock → signal → orders → account
                       \\       /
                     SQLite records
```

AlphaZonai is orchestration and presentation. Codex reasons about the research; NautilusTrader computes the result. The platform does not implement a competing backtest engine or automatically convert a promising paper into a profitable trade. Historical replay is the research boundary. Performance import does not start a live strategy.

## Choose your path

- **First-time user:** [Install](/installation/), [configure a connection](/configuration/), and follow the [quickstart](/quickstart/).
- **Quant researcher:** understand [data contracts](/data/), [research](/research/), [factor lineage](/factors/), [portfolios](/portfolio/) and [native execution](/backtesting/).
- **Operator or developer:** use the [CLI reference](/cli/), [HTTP API](/api/), [operations](/operations/) and [contribution guide](/contributing/).

## Scope of the current release

The application runs locally or on your own server (Docker image recommended). You provide a compatible historical Nautilus catalog, dated market metadata, model access and any broker-specific fee assumptions. The release includes optional historical equity, option and pUSD binary-option execution paths subject to compatible input and venue profiles, plus trade-only and ordered L2 observation modes. No universal market data feed, brokerage account, or guaranteed live execution is included.

The documentation is pinned to release source `{{REVISION}}`; model availability is discovered from the connected account at runtime. A result is only as good as the historical data, clocks, execution assumptions and test window used to produce it.

# Architecture

AlphaZonai coordinates the research workflow. Codex and configured model providers make research decisions; NautilusTrader performs quantitative computation.

```text
                Web · CLI · HTTP
                       |
                   AlphaZonai
        settings · jobs · evidence · SQLite
              /                   \
     Codex / direct API       isolated receiver
     plans, code, review      NautilusTrader
                                 |
                        catalog · native account
```

## Source map

| Component | Files |
|---|---|
| UI and endpoints | `web/src/`, `cli/alphazonai.mjs`, `src/server.ts` |
| Persistent workflow | `src/store.ts`, `src/studies.ts`, `src/study-input.ts`, `src/study-basis.ts` |
| Model connections | `src/codex/`, `src/model-settings.ts`, `src/model-turn.ts`, `src/direct-provider.ts` |
| Literature | `src/literature.ts`, `src/arxiv*.ts`, `src/papers.ts`, `src/pdf.ts` |
| Native process | `quant/strategy_receiver.py`, `quant/strategy_backtest.py` |
| Quantitative computation | `quant/nautilus_ext/`, `native/` |
| Research instructions | `skills/` |

## Lifecycle

Admission fixes the input and request UUID. Literature establishes dated sources. A coder writes a factor; the isolated receiver executes that definition against the target. Diagnosis reads the receipt and proposes keep, improve or stop. The scheduler saves dependencies and work completed so far. Following a restart it can reuse completed calls and receipts. Uncertain calls enter reconciliation.

## Roles

| Role | Task |
|---|---|
| `lead` | Hypothesis and experiment plan |
| `research` | Literature evidence |
| `coder` | Factor implementation and repair |
| `diagnostician` | Native comparison and explanation |
| `reviewer` | Performance snapshot review |
| `translator` | Text translation in the UI |

Roles inherit defaults or have independent model settings. The same model can serve several roles. Model routing is described in [configuration](/configuration/).

## Clocks and ownership

`ts_event` is source event time; `ts_init` is recorded availability time. The owner supplies credible point-in-time provenance. Separate clocks identify session release, decision, order arrival, close and cash settlement. One native engine carries account state across streamed days; its receipt records the actual Nautilus version. The UI renders these records through the same HTTP contract as the CLI.

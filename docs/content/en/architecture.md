# Architecture
AlphaZonai deliberately stays small: the web/CLI/API use one durable workflow, Codex makes research decisions, and NautilusTrader owns the quantitative computation.

## Components and ownership

| Layer | Responsibility | Implementation |
|---|---|---|
| Interface | Research lists, factor library, backtests, performance, settings & language | React/Vite (`web/`), `cli/alphazonai.mjs`, HTTP server (`src/server.ts`) |
| Orchestration | Validate inputs, persist jobs and lineage, resume work, route model roles | `src/store.ts`, `src/studies.ts`, `src/study-input.ts`, `src/extension.ts` |
| Codex | Account connection, role prompts, model turns, research and diagnosis | `src/codex/`, `src/model-*`, `skills/` |
| Literature | Retrieval, publication cutoffs, document extraction and paper notes | `src/literature.ts`, `src/papers.ts`, `src/arxiv*`, `src/pdf.ts` |
| Historical receiver | Prepare native replay, inspect target, isolate code, validate receipt | `quant/strategy_receiver.py`, `quant/strategy_backtest.py` |
| Native computation | Actors, rank observation, cash execution, fees, settlement, comparison and performance | `quant/nautilus_ext/` and native Rust ranking in `native/` |

## A research job's lifecycle

1. **Admission:** request UUID, dates, target, configuration and (where necessary) model/account settings are checked. The job is persisted; an accepted request resumes the durable scheduler.
2. **Evidence:** public English keywords locate papers. The planner receives the current brief and dated source material, not hidden future results.
3. **Definition:** coder returns self-contained factor source/config, hypothesis and references, saved as a factor.
4. **Replay:** an isolated Python receiver opens only the configured local profile and native data inputs. The factor uses the native clock, actor subscriptions and cache; replay results are stored with receipts.
5. **Diagnosis:** compare a candidate to baseline on the same round window; retain, improve or stop. Portfolio mode separates branch development, validation and a final holdout.
6. **Record:** result, relevant model calls, usage, parent factors, data profile identity and links are saved. The UI and CLI read the same IDs and receipts.

Resuming work reuses completed calls/receipts instead of restarting the entire study. An unknown model-call outcome may require explicit resolution. See [Operations](/operations/).

## Model roles

| Role | Typical task |
|---|---|
| `lead` | Plan hypothesis, experimental structure and objective |
| `research` | Read literature and extract methods |
| `coder` | Author or repair standalone Python factors |
| `diagnostician` | Examine causal evidence and round/portfolio results |
| `reviewer` | Interpret imported paper or live performance reports |
| `translator` | Translate selected text in the web interface |

Each role may inherit the default model or override it. Different roles can use the same model. Model selection is configuration, not hard-coded research logic.

## Data and clock boundaries

A data record's `ts_event` represents event time; `ts_init` represents availability/receipt time as recorded by the provider. The session schedule defines dated release, open, close and settlement. A factor acts at a native decision timestamp. Modeled order arrival and exit are separate clocks. Source timestamps must not be promoted into publication/receipt times without evidence.

The receiver admits a time window and the configured data streams; a trusted data owner must still establish point-in-time provenance. Sealed windows and read-only mounts do not mathematically prove that arbitrary Python code cannot inspect later events. Review factor code and input provenance, not only the scheduler's timestamps.

## Boundaries with external systems

AlphaZonai research is historical replay only. The dashboard's performance tools import read-only snapshots of a separately operated Nautilus paper or live node. AlphaZonai does not expose a general live broker order API. Data providers, broker accounts, trading credentials, model usage and third-party access arrangements remain the operator's responsibility.

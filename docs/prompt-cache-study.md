# Prompt-cache routing in the research swarm

**Codex research uses a shared cache key across candidates with the same model, role and fixed prompt prefix.** Research, Coder, candidate review and independent promotion review each have a separate key. The maintainer enabled this routing and deferred the live ChatGPT OAuth measurement. Its effect on cache hits and latency is unmeasured. The 207 responses from v0.3.2 predate the current workflow. [Issue #20](https://github.com/zhengui666/AlphaZonai/issues/20)

## Request contract

Pi Durable 1.6.0 assigns each conversation its own provider session ID. Pi AI 1.6.0 builds the Codex Responses body with that ID in `prompt_cache_key`, then calls the Durable `GenerationTask.beforeProviderRequest` hook. The adapter builds the `session-id` and `x-client-request-id` headers from the original ID. It also uses that identity for WebSocket reuse and continuation. An SSE fallback sends the full body with the same session headers.

The workflow records the prompt family in Pi before submitting a candidate or promotion request. The generation hook reads the family on every attempt, including retries and recovery. The experiment exercises the same hook with three choices.

| Arm | Codex request body |
| --- | --- |
| `session` | The adapter's original session key, used as the control. |
| `family` | The production default. A SHA-256 digest of the routing version, model, research role and leading system/developer instructions. A change to the fixed prefix produces a new digest. |
| `omit` | The body omits `prompt_cache_key`. Transport identity and cache retention follow the adapter defaults. |

Candidate prompts put the shared research context and stage rules before the branch ID, brief, code, parent evidence and repair feedback. Promotion prompts use the same layout without sharing the candidate Reviewer’s conversation. An identical prefix gives the provider a chance to reuse it; routing keys alone do not guarantee a hit.

The Lead, strategy and performance-review workflows use the adapter's session key. Only the fixed leading instructions contribute to the prefix digest. Research questions, candidate IDs, user messages, prior answers and run identifiers never enter it. The public prompt-caching guide describes prefix matching and routing on the API. ChatGPT OAuth reuse and quota consumption require evidence from that service. [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)

## Fixed workload

Each arm runs the current Pi research workflow on a fresh SQLite store, with minute-preset seed 17, the same synthetic Nautilus trade catalog and all 24 initial candidates eligible to start together. The scripted responses exercise preflight rejection, implementation repair and redesign. The same provider adapter renders the role prompts for every run. One incomplete first promotion verdict per promoted candidate exercises a later turn in that fresh conversation. The isolated evaluator scores the fixed revisions on the same observations. “First” means the first turn of a new Pi conversation. The provider can have a warm prefix from another arm or repetition.

| Role | First turns | Later turns |
| --- | ---: | ---: |
| Research | 24 | 2 |
| Coder | 24 | 4 |
| Candidate Reviewer | 23 | 1 |
| Promotion Reviewer | 7 | 7 |
| Lead | 1 | 0 |
| **Total** | **79** | **14** |

The offline session control produced 93 submissions with the local SSE fixture,
the Codex renderer for `gpt-6.2-astra` at medium reasoning, and the isolated
evaluator. One branch exhausted its repairs before reaching initial review.
These counts describe this fixed workload. It sends no model requests to an
external service and provides no evidence about provider cache hits, latency
or cost.

In a live arm the adapter sends the frozen input to the provider and measures the real response. The workflow then receives the scripted answer so the next prompt, history, operator, scoring input and review decision match across arms. This measures cache routing on this transcript at full fan-out. Model quality and the frequency of repair or promotion on new research questions require a different workload.

Pi's default transport setting here is unset. The Codex adapter can still choose WebSocket and reuse a per-session connection. In 1.6.0 it enables delta continuations only when the caller explicitly selects `auto` or `websocket-cached`. The contract test exercises continuation separately. On a configuration that uses deltas, a live reply differing from the frozen assistant history can cause the adapter to resend the full history.

## Reading the measurements

Compare each arm with the session control within the same repetition, separately for each role and turn. Weighted cached input is the sum of reported cached input tokens divided by the sum of total input tokens on the same successful requests. Request hit rate is the fraction of successful requests with observed cache counts that have at least one cached token. The report includes denominators and leaves unobserved values empty.

First-token latency starts at request dispatch and ends at the first nonempty streamed content delta. The report gives median and P90 latency, request duration including adapter retries, attempt counts, provider failures and interruptions. Responses usage reports total output including reasoning. The report lists total output, reasoning and their difference when both fields are available.

The live runner counts WebSocket reconnects, fallbacks and HTTP retries made by Pi's Codex adapter. When the adapter returns a terminal failure the run stops. Pi Durable can ordinarily retry a failed generation and include that failure in its subsequent history. That recovery path is covered by the contract test. A partial live run cannot establish the latency or reliability of recovered generations.

The JSON report records `dispatchComplete` when the required arms finish. It records `evidenceComplete` when their expected role and turn measurements are also present. `missingEvidence` identifies missing observations. Compare the per-repetition first-turn gains with later-turn cache rates, tail latency and reliability. Check whether the first-turn gain persists when arm order changes and how many promotion requests support the comparison.

## Reproduce

Use Node 24, the Python packages pinned in `quant/requirements.txt` and a working Bubblewrap evaluator. Set `PYTHON` to the Python executable with those packages. The plan command generates and scores the workload locally and prints its model, call count and request-body digest.

```sh
node tests/bench-prompt-cache.mjs --plan --model gpt-6.2-astra --thinking medium --pairs 2
```

Run the live command on an AlphaZonai research instance where the operator has connected ChatGPT in Model settings. Set `--state-dir` to the directory containing that instance's `settings.json`. At 93 calls per arm, two repetitions with all three arms would require 558 logical calls. Check the local plan before setting a live budget. The example allows 62 extra attempts and gives the live phase 45 minutes.

```sh
node tests/bench-prompt-cache.mjs --live --state-dir state \
  --model gpt-6.2-astra --thinking medium --pairs 2 \
  --max-requests 620 --max-minutes 45 > prompt-cache-results.json
```

All provider cache, latency and token comparisons await an authenticated run. ChatGPT plan quota savings are unknown.

# Candidate workflow replay

Run `node tests/bench-candidate-latency.mjs . . 1` with the development dependencies in [README](../README.md). The two dots select the same checkout for both runs. The replay creates a temporary Nautilus catalog and fresh Pi SQLite stores. A local transport returns scripted responses after 350 ms. Bubblewrap runs the factor code. No account or model credentials are needed.

## One pair on the refactored workflow

Six concurrent candidates used seed 17, two repair attempts per branch, one generation, one parent slot and a limit of 100 model submissions. Both runs produced the same decisions, revision counts and score vectors. Candidates 0.0, 0.1, 0.2 and 0.5 reached scoring. Candidate 0.3 failed the logic review and 0.4 failed the code quality check. Neither failed implementation was sent for scoring.

| Request type | Submissions per run | Characters in the latest user message, summed across calls |
|---|---:|---:|
| Lead | 1 | 1,851 |
| Research | 8 | 19,280 |
| Coder | 10 | 68,459 |
| Candidate review | 6 | 15,273 |
| Final review | 1 | 4,419 |

Each run recorded 26 Pi submissions and 26 successful transport attempts. The counts include corrections. The character totals exclude system messages, prior turns and generated output. Provider token counts, cache hits and actual costs require a separate measurement.

| Sample | Median candidate | Candidate P90 | Generation |
|---|---:|---:|---:|
| First | 3.241 s | 4.414 s | 8.687 s |
| Second | 4.666 s | 5.805 s | 11.494 s |

The [runner](../tests/bench-candidate-latency.mjs) measures each candidate from its queue timestamp through task completion. Generation timing starts after discovery preparation and ends at settlement. These two samples check reproducibility on a shared development machine. They cannot establish a speedup or predict latency under live model traffic. For the request routing experiment see [prompt-cache study](prompt-cache-study.md).

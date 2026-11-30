# Candidate research latency

On ten paired development generations, the updated workflow used 27 provider requests per generation, down from 40. Five of six candidates reached scoring each time. Both versions selected the same elite and produced identical score vectors. The timings include a scripted 350 ms provider response and real local scoring.

| Wall time | Before | After | Reduction |
|---|---:|---:|---:|
| Candidate median | 2.747 s | 1.917 s | 30.2% |
| Candidate P90 | 4.361 s | 3.802 s | 12.8% |
| Generation median | 5.118 s | 4.920 s | 3.9% |
| Generation P90 | 5.164 s | 5.090 s | 1.4% |

Candidate wall time runs from generation dispatch to the candidate task's terminal timestamp. Generation wall time starts when the scoring inputs are ready and ends when the single-generation research task settles, including Lead planning, candidate work, promotion, feedback and cleanup. The median and P90 use linear interpolation over 60 candidates or ten generations per version.

## Fixed development workload

The baseline is `4ae344041c3a7bd26777828581fa6163a25100b1`, including persistent implementation repairs from PR #18. The updated runtime and measurement script are from `9e0cc275609cc30f72b6d627f42b038e4f537cd8`. Both versions ran on the same Linux x86-64 host with a four-CPU quota, 16 GiB memory limit, Node 24.22.3 and Python 3.12.14. Both used NautilusTrader 1.231.0, NumPy 2.5.5, pandas 3.1.1 and PyArrow 26.0.1.

The comparison runs the Pi Durable candidate workflow with a usable Lead brief for each of six seed candidates. Each version processes ten independent generations with six parallel slots, seed 17 and a logic repair limit of one. Implementation repairs continue until the code passes. The runner alternates the order of the two versions for successive pairs and starts each generation with a fresh Pi SQLite database.

The OpenAI Responses adapter sends `gpt-5.4` with medium reasoning effort. A local HTTP transport returns scripted SSE responses, with the first event after 50 ms and completion after 350 ms. Pi handles the requests, conversations and persistence. On the updated version the runner checks that the reported attempts match the observed requests and that each one has a measured first response. Live model latency and the judgment of a live reviewer require a separate measurement.

NautilusTrader reads 120 synthetic minute-spaced trades with 119 mature one-minute return labels. Each revision declares the same price and size inputs. The production Bubblewrap evaluator executes the factor, checks its outputs and computes the five research metrics. For reproducible promotion, the workload ranks the five fully scored candidates by IC and selects one parent and elite. The runner checks that all five score vectors and the selected candidate match in every pair.

## Review outcomes and request counts

Each generation produced the following outcomes in both versions.

| Candidate | Review and evaluation |
|---|---|
| 0.0, 0.1 | Passed on the first draft. Candidate 0.0 was promoted. |
| 0.2 | Restored the input index after code-quality review and passed. |
| 0.3 | The logic gate rejected the reversed prediction sign, including after repair. |
| 0.4 | The code-quality gate rejected the lost index in the draft and its first two repairs. Only the third repair restored the index and reached scoring. |
| 0.5 | Corrected the prediction sign after logic review and passed. |

Outside the timed runs, the isolated evaluator reported `OUTPUT_ALIGNMENT` for the original implementation of candidate 0.4. For candidate 0.3 it measured IC −0.991406, the opposite of the corrected factor's +0.991406 on the same observations.

| Provider requests per generation | Before | After |
|---|---:|---:|
| Lead planning | 1 | 1 |
| Guidance rewrite | 6 | 0 |
| Draft | 6 | 6 |
| Code-quality and logic review | 20 | 12 |
| Repair | 6 | 6 |
| Independent promotion confirmation | 0 | 1 |
| Lead feedback | 1 | 1 |
| **Total** | **40** | **27** |

The reviewers rejected four revisions for code quality and three for logic in each generation. The combined reviewer also recorded a logic verdict on the four revisions where the previous workflow stopped at the code-quality gate. The independent reviewer passed both criteria on the promoted revision.

## Reproduce

Use Linux with Bubblewrap, Node 24, Python 3.12 and the packages in `quant/requirements.txt`. The two checkouts share the same pinned Node dependencies.

```sh
git worktree add --detach ../alphazonai-before-17 4ae344041c3a7bd26777828581fa6163a25100b1
git worktree add --detach ../alphazonai-after-17 9e0cc275609cc30f72b6d627f42b038e4f537cd8
cd ../alphazonai-after-17
npm ci --ignore-scripts
ln -s "$PWD/node_modules" ../alphazonai-before-17/node_modules
PYTHON=python3 node tests/bench-candidate-latency.mjs ../alphazonai-before-17 . 10
```

The runner prints the median and P90, each generation's wall time, call counts, review verdict counts and the candidate score vectors. It exits on an unexpected outcome or a difference between paired score vectors.

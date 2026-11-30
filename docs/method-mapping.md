# CogAlpha method mapping

Reference: ACL 2026 final paper, §§3–4 and Appendices A–C.
The implementation is independent; paper figures and upstream prompts are not vendored.

| Method | Implementation | Engineering choices |
|---|---|---|
| Seven layers / 21 roles | `src/method.ts`, generation planning | Seeded 13-role selection per run and round-robin role allocation. Roles are discovery lenses, not a strategy allowlist. |
| Five paraphrasing styles | Candidate guidance stage | Select a style with a seeded PRNG; get an actual rewritten instruction before generating code. |
| Four reviewer / repair roles | Pi Durable candidate phases | The Miner repairs implementation defects reported by the Reviewer or evaluator until the revision passes, including when the same defect recurs. Each revision returns to code and logic review before scoring. Logic improvements and missing-output repairs each have a separate budget per stage (default two) and stop on repeated diagnostics. |
| Numerical and leakage checks | `quant/bridge.py` and `quant/factor.py` | Static negative-lag/backfill check plus prefix and future-perturbation checks at three time cutoffs. Numerical overflow, divide-by-zero and invalid operations fail; benign floating-point underflow to zero is not rejected in isolation. |
| IC, RankIC, ICIR, RankICIR, MI | `quant/score.py` | Pearson IC, midrank Spearman IC and equal-frequency rank bins for bias-corrected MI in nats. Series or decision times supply the observations according to the candidate's declared evaluation mode. The authors do not specify this MI estimator. |
| Qualified and elite pools | `select` in `src/method.ts` | Linear-interpolated per-metric quantiles over valid scored candidates; strict percentile and inclusive floors; ties ordered by metric vector then candidate ID. |
| Adaptive generation | Run settlement | Two seeded valid examples and up to two diagnostic or below-threshold examples. Candidates without a complete metric vector appear under `unscored` with their available coverage. Only measured below-threshold results enter `negative`. |
| Evolution | Candidate planning and checks | Mutation, crossover, crossover-then-mutation, with independent checks; sample second parent without replacement. A one-parent pool runs mutations; an empty pool starts a new seed batch rather than silently weakening cutoffs. |
| Periodic injection and elite retention | Run settlement | Add eight fresh candidates on eligible paper generations; check against peers and carry two prior elites. Eight is an engineering choice. |
| Stop conditions | Run settlement | Fixed generation limit, or optional plateau using the mean first fitness metric of elite candidates; default off. |
| Paper sampling | Native Pi provider hook | Output cap 4,096; generation and evolution temperatures from 0.7 to 1.2; reviews/repairs at 0.8. Providers or models that do not accept temperature use provider defaults. |
| Stock experiments | Outside runtime | No market data recreation, model training, benchmark portfolio, or claimed performance reproduction. |

The Lead now coordinates the discovery lenses using persistent Miner and
Reviewer sessions. Seed, injection, crossover, mutation, repair and logic
improvement each load a named Skill. Each new revision records the Skill and
the exact revision IDs it derives from. A repaired crossover links to the
crossover revision, which in turn links to both original parents. This keeps
the causal mechanism inspectable through later generations. The original
search method and an example of agent-based hypothesis review are described in
[CogAlpha](https://aclanthology.org/2026.acl-long.538/) and
[AlphaAgent](https://arxiv.org/abs/2502.16789).

The minute preset uses separate starting floors. They are hypotheses to validate,
not estimated optimal thresholds or evidence of out-of-sample performance.

Time-series IC and RankIC use at least five factor/return pairs from the same
instrument and native series. Each valid native observation counts, including
several at the same receipt time. MI needs 16 pairs. IRs use up to five
consecutive, roughly equal-sized blocks per series. Observations received at
the same instant stay together. Each block needs at least five pairs, with at least
two valid blocks with a nonzero sample standard deviation of correlations.
Scores average series equally within each instrument, then instruments equally.

Cross-sectional ICs need at least five instruments at each of five decisions.
MI needs at least 16 instruments at five decisions. The report retains computed
metrics when others lack support. Selection uses candidates with all five
finite metrics.

The missing-rate denominator is the number of labeled instrument rows in
the selected scoring mode. Legacy exact-timestamp runs retain their original
denominator. The scorer first checks whether the declared inputs allow enough
observations, then whether intentional abstentions leave enough possible scores.
Unexpected missing output can be repaired. If the same failure recurs, the
missing rate must have recovered at least 10% of the previous excess over
the configured limit for another repair. When the rate already meets the
limit but missing outputs leave too few pairs in each group, a further
repair requires a lower missing rate.

# CogAlpha method mapping

Reference: ACL 2026 final paper, §§3–4 and Appendices A–C.
The implementation is independent; paper figures and upstream prompts are not vendored.

| Method | Implementation | Engineering choices |
|---|---|---|
| Seven layers / 21 roles | `src/method.ts`, generation planning | Seeded 13-role selection per run and round-robin role allocation. Roles are discovery lenses, not a strategy allowlist. |
| Five paraphrasing styles | Candidate guidance | For a seed or injection, Research receives the lens, Lead brief when available, and style selected by the seeded PRNG. It turns them into a hypothesis and formula for Coder. |
| Four reviewer / repair roles | Pi Durable candidate phases | Each review records separate code-quality and logic verdicts. Both must pass before scoring. The Miner repairs implementation defects until the revision passes, including when the same defect recurs. Logic improvements and missing-output repairs each have their own budget per stage (default two) and stop on repeated diagnostics. |
| Factor execution | `quant/causal.py`, `quant/bridge.py` and `quant/factor.py` | The isolated compiler translates supported expressions into point-in-time operators. Only trusted operators handle native columns, history and decision panels. Forward references and whole-window statistics have no corresponding operator. |
| IC, RankIC, ICIR, RankICIR, MI | `quant/score.py` | Pearson IC, midrank Spearman IC and equal-frequency rank bins for bias-corrected MI in nats. Series or decision times supply the observations according to the candidate's declared evaluation mode. The authors do not specify this MI estimator. |
| Qualified and elite pools | Generation selection and promotion review | For native factors, discovery sets the sign, checks oriented IC and ranks qualifying factors by oriented Rank IC. Independent confirmation uses the recorded direction, followed by reviewer assessment. |
| Adaptive generation | Run settlement | Two seeded valid examples and up to two diagnostic or below-threshold examples. The report keeps available measurements and coverage for revisions with insufficient support. |
| Evolution | Candidate planning and checks | Mutation, crossover, crossover-then-mutation, with independent checks; sample second parent without replacement. A one-parent pool runs mutations; an empty pool starts a new seed batch rather than silently weakening cutoffs. |
| Periodic injection and elite retention | Run settlement | Add eight fresh candidates on eligible paper generations; check against peers and carry two prior elites. Eight is an engineering choice. |
| Stop conditions | Run settlement | Fixed generation limit, or optional plateau using the mean first fitness metric of elite candidates; default off. |
| Paper sampling | Native Pi provider hook | Output cap 4,096; generation and evolution temperatures from 0.7 to 1.2; reviews/repairs at 0.8. Providers or models that do not accept temperature use provider defaults. |
| Stock experiments | Outside runtime | No market data recreation, model training, benchmark portfolio, or claimed performance reproduction. |

The Lead coordinates the discovery lenses. Each candidate has separate Pi
conversations for Research, Coder and Reviewer. Seed, injection, crossover, mutation, repair and logic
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
MI needs at least 16 instruments at five decisions. Reports retain each
computable metric. For promotion, a time-series factor needs at least two
valid chronological blocks in one native series with non-overlapping label
horizons. Cross-sectional factors need five such decisions with adequate
instrument breadth. IC and Rank IC must agree on the chosen direction in
a majority of independent decisions or blocks. Time-series support gives
each instrument one vote. ICIR, RankICIR and MI remain descriptive.

Coverage starts with labeled instrument rows in the selected mode. Legacy
exact-timestamp runs keep their original denominator. The abstention rate is
intentional abstentions divided by input-eligible rows. The missing-output rate
is unexpected missing values divided by eligible rows remaining after
abstentions. Only the latter rate is subject to the configured missing-output
limit. Matched comparisons report the active observations and breadth shared
with each reference.

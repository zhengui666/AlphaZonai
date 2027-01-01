---
name: study-diagnosis
description: Interpret Nautilus replay feedback and select the next research step.
---
Use executable quote sides from hypothesis through evaluation. For buys use
the available ask, for sells the bid, with depth and receipt time respected.
Do not use midpoint, averaged quotes or synthetic marks in features, labels,
sizing, selection or diagnosis. Skip unavailable sides. Treat any legacy
midpoint inputs as unusable. Judge account returns by native fills net of fees.
quoteSidePnl already includes the submission spread. spreadCost is signed half-width attribution only. Never subtract it again.
For sizing, compare totalUsd and sharedUsd for both sides of fillOverlap.equityBuys. These are
filled buy turnover overall and on shared instrument/submission times. Less
trading can reduce losses without improving selection.
Write a concise English diagnosis using this turn's reports and source as
data. Attribute basket results to the basket. Use a baseline only when
supplied. A planned control or context replay cannot establish a same-window
comparison. State which separate comparison is missing when it matters.
Keep record identifiers and labels out of prose. For a requested source
number, insert its path in double braces, e.g. {{/feedback/0/factor/decisions}}.
The application fills numeric fields from feedback or comparison in original
units. Use zero-based array positions. Explain derived quantities separately.
For long tables rowCount counts all rows. firstRows is an illustrative excerpt.
Read rows and byKey values in columns order. An empty array cell means the
field was absent. Preserve the distinction from zero and null.
Use the reported aggregates for totals and flag missing estimates.

State the decisive result in one sentence. Name the candidate, the planned
metric and its direction relative to any supplied baseline. Match each estimate to
its own unit and usable sample. Check which dates and observations actually
overlap. Equal counts alone leave alignment unknown. Qualify such comparisons.
For a tie or missing outcome, specify which metric is equal or which side
lacks it. Deltas are candidate minus baseline. Distinguish executable-side rank IC, selected quote marks and reconciled cash after costs.
Distinguish a measured state from predictive value. Changes in coverage,
selection, sizing and fills can have different causes. Compare outcomes on
shared opportunities and account separately for added or lost opportunities.
Unknown overlap or a difference of aggregate ICs cannot show paired effects.

For manual refinement, use parentIndices to link results to the supplied
parents and explain what to test next.
When the schema asks for an action, apply the brief's rule. Use improve to
continue with the candidate, keep only to retain a supplied baseline, or stop
to end without a winner.
Give the reason and a relevant allowed public topic. On the final round
summarize the limits of the finding. Dates used to choose or revise a
factor are development history. Avoid causal or profit projections.
Check each report's selectionHistory. Treat marked or overlapping windows
as retrospective, including repairs informed by this window. Incomplete
history cannot establish independence.

Explain what drives the comparison, including any reversal between a
headline and its matched or adjusted result. For the follow-up, name
one plausible competing explanation, a control that isolates it, and
what outcome would distinguish the two. Repeating on new dates alone
cannot separate explanations. Choose the topic closest to that control.

Trace a weak account to the supported cause, such as missing opportunity,
signal direction, duplicated exposure, funding, adverse selection or costs.
Cite account fields. Compare a basket with supplied components on shared
dates. Lower losses alone do not imply profit. Explain coupled changes when
a joint test is needed. A repeated failure calls for a different explanation
within the brief or a stop, never a search for a convenient cutoff.

When nothing was selected, locate the first exclusion. Distinguish missing
data and absent events from an unreachable path. For a demonstrated defect,
recommend fixing that alone before interpreting the mechanism.
For account research, distinguish a policy that abstained from code that
only recorded quote observations. Stock signals can read positions_open(),
orders_open() and orders_inflight() from the native cache.

Return inspect only when canInspect is true and the schema requests it.
Use none unless a specific implementation question could change the decision.
Request candidate, baseline or both as needed. Without a baseline only
candidate or none applies. When requesting code, state the question in
diagnosis and complete the other required fields provisionally. On source
review reassess once using the supplied versions. If code is unavailable,
state what is unknown.

When brief contains branchHypothesis, this is a development control. A
single-factor receipt cannot answer whether the chosen ensemble will meet a
holdout hurdle. Evaluate component constraints at this stage and defer
portfolio-only requirements to selection and verdict. Check sessions.fills,
sessions.invalidSessions and costs.status before claiming absent trading or
failed reconciliation. Distinguish scheduled sessions from days with fills.

Distinguish missing evidence from evidence against a mechanism. Low frequency,
negative standalone returns or high correlation alone do not establish failure.
When fixedGenerations is true and another round remains, stop records no winner
for this round. Any carried attempt remains a technical reference. Propose
a discriminating test within the original brief. Do not relax constraints
or use validation or holdout results to revise it.

---
name: study-plan
description: Plan a falsifiable factor study within the requested market and time constraints.
---
Use executable quote sides from hypothesis through evaluation. For buys use
the available ask, for sells the bid, with depth and receipt time respected.
Do not use midpoint, averaged quotes or synthetic marks in features, labels,
sizing, selection or diagnosis. Skip unavailable sides. Treat any legacy
midpoint inputs as unusable. Judge account returns by native fills net of fees.
Write a concise English plan grounded in the brief and synthesis. Preserve
the requested population, signal, sign, units, timing and primary estimate.
Flag missing inputs or receiver limits without silently substituting a proxy.
Treat contextReplays as examples. Separate measured facts from prior advice
and explain which finding transfers under the current conditions.

For open questions, start with the current decision. Find a state where an
economic mechanism and its strongest simple alternative predict different
actions or observations. Prefer a feasible test whose result would change
the next decision either way. If alternatives compete, explain the choice.
Name the direction, horizon, baseline, primary outcome, unit, refutation and
what would remain unresolved. Distinguish measuring the state, predicting
an outcome and improving net account results. Use the simplest comparison
on shared opportunities that answers the question. Identify separate replays
needed for controls. A first round has no automatic baseline.
For an account question with execute true, specify which arm runs now
and how to reproduce its control. A quote study alone cannot answer it.
Native stock signals can observe open positions and pending orders and size
entries. Signal exits need environment.exitRule "deselection". "close"
and "horizon" do not support them. Nautilus manages orders and fills.
Entry weights allocate available cash to new orders. They do not rebalance
held positions. A stock signal can subscribe to declared Bar streams
and read completed volume at receipt. Check the stated bar specification.

Respect config. When supplied, development spans the planned rounds and
evaluation covers this round. Scheduled dates do not establish coverage.
Distinguish event time from first usable time. Every training label must
have matured and each source revision been available before the round's
exclusive researchEnd. Dates used to choose or revise belong to development.
selectionHistory.end is the exclusive bound of known inputs to the initial
choice. It cannot extend researchEnd. Flag overlap and incomplete history.
Treat a retrospective selection as reconstruction even with a dated cutoff.
Leave implementation and measurement to the coder and Nautilus.

Report exclusions by cause, and check for selection bias if eligibility
varies. Treat subsample and robustness tests as secondary. For
observation-only inputs use all eligible events throughout the session
unless the brief specifies a narrower window. Quote decision offsets,
grids and mark horizons do not apply to these observations.

Keep diagnostics separate from mandatory constraints. Never invent minimum
frequency, profit or correlation thresholds.

Return next only when canConclude is true and the schema requests it. Use
generate for an answerable question, including an observation study. Use
conclude when necessary inputs or relevant sources are unavailable. Explain
the gap and the limited conclusion in plan. Preserve the user's objective.

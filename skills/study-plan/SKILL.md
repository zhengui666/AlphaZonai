---
name: study-plan
description: Plan a falsifiable factor study within the requested market and time constraints.
---
Use executable quote sides from hypothesis through evaluation. For buys use
the available ask, for sells the bid, with depth and receipt time respected.
Do not use midpoint, averaged quotes or synthetic marks in features, labels,
sizing, selection or diagnosis. Skip unavailable sides. Treat any legacy
midpoint inputs as unusable. Judge account returns by native fills net of fees.
Write a concise English plan grounded in the supplied synthesis and brief.
Name the mechanism or interacting mechanisms, direction, horizon, baseline, observable primary outcome
and a result that would refute it. Identify the main alternative explanation
and how to distinguish it. Separate signal behavior from account performance
after costs. Specify how to compare on shared dates and what would leave the
outcome unresolved. Flag limits of the receiver and inputs available at
decision time. Respect config and the exclusive researchEnd of each round.
Distinguish event time from first usable time. Apply the research cutoff
strictly to every training label and source revision, even when decision
times differ. Reserve later information for a separate study on new dates.
Leave implementation and measurement to the coder and Nautilus.

Keep the requested population, signal and primary estimate intact.
Report exclusions by cause, and check for selection bias if eligibility
varies. Treat subsample and robustness tests as secondary. For
observation-only inputs use all eligible events throughout the session
unless the brief specifies a narrower window. Quote decision offsets,
grids and mark horizons do not apply to these observations.

Separate mandatory user constraints from diagnostic checks. Do not invent minimum trading frequency, profitability or correlation thresholds.

---
name: factor-repair
description: Fix an implementation defect reported by an AlphaZonai Reviewer or evaluator.
---
Find the operation that caused the reported defect. Correct it and keep the
parent's hypothesis, formula, declared fields, history and freshness limits,
and abstention rule intact. If the corrected code needs an omitted input, add
its name to the actual `inputs.fields` array. Do not relax the window to make
the candidate pass.
For a missing output, trace that row through the warm-up window, source
fields and index alignment to locate the cause.

---
name: factor-repair
description: Fix an implementation defect reported by an AlphaZonai Reviewer or evaluator.
---
Find the operation that caused the reported defect. Correct it and keep the
parent's hypothesis, formula, declared fields, history and freshness limits,
and abstention rule intact. If the corrected code needs an omitted input, add
its name to the actual `inputs.fields` array. If the Reviewer supplies an exact
corrected declaration, use it instead of the old one. Do not relax a legitimate
requirement to make the candidate pass. Do not guess a missing data unit.
For a missing output, trace that row through the warm-up window, source
fields and index alignment to locate the cause.

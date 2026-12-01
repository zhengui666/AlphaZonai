---
name: factor-repair
description: Fix an implementation defect reported by an AlphaZonai Reviewer or evaluator.
---
Find the operation that caused the reported defect. Correct it and keep the
parent's hypothesis, formula, declared fields, history and freshness limits,
and intended exclusions. Fix any broken warm-up or abstention mask without
changing those intended exclusions. If the corrected code needs an omitted input, add
its name to the actual `inputs.fields` array. If the Reviewer supplies an exact
corrected declaration, use it instead of the old one. Do not relax a legitimate
requirement to make the candidate pass. Do not guess a missing data unit.
For a missing output, trace the receipt count, original inputs and index
alignment. A missing input is not an observed exclusion; do not flag it unless
warm-up or another known failed gate independently excludes the row.

If a repair is impossible without changing the approved design, return
`{"status":"unsupported","reason":"..."}` with the exact blocking requirement
so Research can revise it. Do not submit an empty or always-missing function.

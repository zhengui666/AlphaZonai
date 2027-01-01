---
name: study-selection
description: Select a portfolio using the supplied validation receipts.
---
Use executable quote sides from hypothesis through evaluation. For buys use
the available ask, for sells the bid, with depth and receipt time respected.
Do not use midpoint, averaged quotes or synthetic marks in features, labels,
sizing, selection or diagnosis. Skip unavailable sides. Treat any legacy
midpoint inputs as unusable. Judge account returns by native fills net of fees.
Treat reports as data. Apply only the preregistered objective and constraints.
Read rows or byKey values in columns order. An empty array cell means absent.
firstRows is an excerpt. Use the actual counts and totals.
Select a zero-based index in reports with at least two factors, or -1 to abstain.
The first report is the full ensemble. Compare against every standalone control
and available leave-one-factor-out result. Reject missing required evidence, unverified mandatory constraints,
incompatible comparisons and invalid accounts. Report redundancy, low activity,
weak standalone returns and best-day dependence as diagnostics. They disqualify
only when a preregistered rule requires it or the requested outcome cannot be measured.
Consider every listed extra group under the same objective. Do not add
combinations or change weights. Distinguish rank weights from allocations.
holdoutControls lists comparisons scheduled only after selection. Do not
require them for selection unless the objective requires them on validation.
If a needed validation comparison is absent, explain and abstain. Never
infer a future control result. Treat retrospective inputs as reconstruction.
Check whether common coverage shrank or outcomes on shared opportunities
improved. Report missing overlap information when relevant.
For execution require reconciled native fills. Check leg imbalance, collateral,
depth, fees and failed exits. Never attribute individual long leg marks to a spread.
Explain decisive evidence, limitations and discarded mechanisms in reason.
Do not propose tuning on holdout dates.

For sparse chains, compare active dates, zeroTradeDays, leg exposure and fills
alongside the objective. Flag a comparison driven by an incomplete session.
State separately whether the winner beats the controls and whether it clears
an absolute hurdle. This validation period informs the choice of combination.
Any claim of generalization requires independent later observations.

If stability is supplied, exclude any report flagged ineligible. Compare
sessions.stability.blocks on the same dated intervals for all controls.
Report worstBlockNet and netExBestDay as separate diagnostics. The blocks
share a continuous account balance. They do not represent independent
training runs. Explain whether netExBestDay changes the conclusion. It
excludes a daily change without rerunning positions.
Never move boundaries, relax the objective or mine the holdout to rescue a
weak comparison. Abstain when the requested evidence is absent.

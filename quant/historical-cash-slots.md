# Historical cash tickets and quote-driven close slots

A trusted local historical target can set the optional execution fields below. The usual CLI replay requires --execute as before; no new CLI options are needed. No default behavior changes.

- ticket_cap_usd caps the combined all-in buy allocation per decision, split among selected instruments in ordinary timer mode. Sizing uses protected limit, whole shares, configured fees and available settled cash; the setting is a maximum, not a promise to allocate that amount.
- close_slots_ns enables a one-instrument, one-entry-opportunity-per-session mode and requires a ticket cap. Supply one or two windows as pairs of positive offsets from actual session close, in chronological order. Each window is half-open [close − first offset, close − second offset), disjoint from the next, and must allow modeled arrival before close. The signal must publish before the first slot, with time for the entry to arrive.
- In each slot, the first fresh qualifying quote with a displayed bid sufficient for the actual remaining whole-share position triggers one protected reduce-only IOC. A rejected, missed or partially filled order consumes that slot. The next slot uses only the actual residual. No timer retries or forced closing marks in slot mode. A residual or still-pending order at scheduled close stays in the record and prevents later entries; the existing session auditor treats the account as invalid.

Use only with a data source and profile for which quote ordering and historical orderability are independently justified. This mode does not supply halt history, exchange receipt times, queue position or a guarantee of fills.

### Dated daily equity assessments (optional)

In the market profile's `execution` object, set `daily_equity_assessments` to a mapping from each replay session's ISO date to both `sale_notional_rate` (USD per USD of executed sale principal) and `share_rate` (USD per executed share on either side). Use decimal strings; use explicit zero on dates with no assessment. The fee types accrue separately per USD account and session on actual fills and round upward to one cent only after aggregation. Missing dates are errors. This mode is disabled without the field and does not express capped per-trade fees.

Assessment cost is separate from the venue's commission model. When a broker's base commission is zero, configure the existing per-share base model with `rate: "0"`, `minimum: "0"`, and `cap_fraction: "1"`. Before each buy, reserve at most the upward-rounded amount for that IOC independently; unused reservation is released at terminal state. This preserves an all-in cap under multiple in-flight IOC orders. The standard cash and cost reports reconcile net of assessed amounts; native venue balances themselves report base-commission cash before this adjustment. The execution report shows total assessed USD.

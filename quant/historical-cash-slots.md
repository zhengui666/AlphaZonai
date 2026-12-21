# Historical cash execution

Ordinary decisions can overlap. Each exits its own filled quantity at its scheduled time. Eligible names initially share settled cash equally. Before submission, remaining cash is distributed in rank order subject to fees, whole shares and displayed depth. Cash reserved for pending buys is unavailable.

Optional `close_slots_ns` replaces scheduled exits with quote-driven windows for all entered instruments. Supply disjoint pairs of offsets in chronological order. Each window is half-open [close − first offset, close − second offset) and must allow arrival before close. Entries must arrive before the first window. In each window each instrument can submit one reduce-only IOC up to displayed bid size. Later windows use the actual remaining position. An unresolved close invalidates the session.

### Dated daily equity assessments (optional)

In the market profile's `execution` object, set `daily_equity_assessments` to a mapping from each replay session's ISO date to both `sale_notional_rate` (USD per USD of executed sale principal) and `share_rate` (USD per executed share on either side). Use decimal strings; use explicit zero on dates with no assessment. The fee types accrue separately per USD account and session on actual fills and round upward to one cent only after aggregation. Missing dates are errors. This mode is disabled without the field and does not express capped per-trade fees.

Assessment cost is separate from the venue's commission model. When a broker's base commission is zero, configure the existing per-share base model with `rate: "0"`, `minimum: "0"`, and `cap_fraction: "1"`. Before each buy, reserve at most the upward-rounded amount for that IOC independently; unused reservation is released at terminal state. This preserves an all-in cap under multiple in-flight IOC orders. The standard cash and cost reports reconcile net of assessed amounts; native venue balances themselves report base-commission cash before this adjustment. The execution report shows total assessed USD.

### Resting bid entries

Set `execution.post_only_entry` to `true` with `exit_on_deselection` and `close_slots_ns` for a historical quote-based comparison. The default remains marketable IOC. Each selected equity can have one resting post-only GTD bid, sized against displayed bid size and settled cash. The bid expires at the earlier of the submission quote's freshness deadline and the start of liquidation. Deselection requests cancellation. A partial fill retains its signal and the outstanding order reserves cash until terminal. Sales remain reduce-only IOC.

A quote replay cannot establish queue position or intrasecond liquidity. Compare funded returns, missed entries and adverse moves with identical IOC runs. For post-only buys, `spreadCost` credits the bid relative to the submission midpoint and `fillVsQuoteCost` measures deviation from that bid. Marketable fills use the opposite quote. These components explain the native fill cash flow and are never charged again.

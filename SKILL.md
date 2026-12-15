---
name: alphazonai
description: Use the AlphaZonai CLI for factor research and revision lineage, instance settings, Nautilus strategy builds and staging, or paper and live performance reviews.
compatibility: Node.js 24+ and access to an AlphaZonai instance. Use the CLI from the same release as the service.
---

# AlphaZonai

Use CLI contract 3 and factor export schema 5. Run `alphazonai` or `node cli/alphazonai.mjs`. `alphazonai schema` lists commands. `alphazonai schema runs start` shows one command’s options.

## Choose the question first

Read the selected catalog, price field, stream, start (inclusive), end (exclusive) and horizon in minutes. Use a fresh `data.id` from `alphazonai id` for each submission. Pass `--data-file FILE` for native Nautilus queries. Supply units only when verified for the requested data.

### Historical SIP trade archives

For a local monthly archive with `universe-inputs/alpaca-calendar.json`, dated `monthly-admitted` or `monthly-prepared` jobs, and `sip-YYYY/YYYY-MM/SYMBOL/trades` payloads and receipts, use the native importer. Month bounds are inclusive. Resume with the same catalog and manifest.

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2016-12 --end-month 2026-11 --manifest monthly-admitted --workers 4
```

Read `sip-trade-bars/YYYY-MM.json` for selected sessions, sale conditions, missing and empty dates. The observed trade subset produces one-minute LAST bars at minute end with no gap filling. Use time-series research for bar-only inputs. Actual receipt latency, corrections, quotes, equity definitions and historical security eligibility require separate inputs. A download list alone cannot establish membership.

For historical SIP trade updates, the default `--trade-updates reported` retains all otherwise eligible reports. The `original` view omits replacement trades marked `corrected`. The `revised` view excludes `canceled` and `incorrect` originals and uses hindsight. Write each view to its own catalog. Monthly `eligible_updates` counts flags before the chosen exclusions. The archive does not establish when corrections became available. Do not treat revised prices as decision-time observations.

For metadata only, add `--audit-trade-updates` with a separate `--output-catalog` directory. Read `sip-trade-updates/YYYY-MM.json` for missing symbol-days and eligible update counts by symbol, date and UTC source minute before any view exclusions. The scan checks full block row totals and decodes only lines containing the literal JSON key `"u"`. It writes no Parquet. Resume unchanged inputs in the same directory or choose a new one after changing the manifest or calendar.

Resuming with unchanged inputs rebuilds months with a blank report after interruption, or missing inputs and no output. For a partial month with published observations, import into a new catalog after restoring the missing files.

For the corresponding SIP `quotes` folders, use the same command with `--quote-snapshots` and a separate output catalog. Read `sip-quote-snapshots/YYYY-MM.json`. The last update strictly before each observed minute boundary becomes a QuoteTick with the original event time and minute-end availability. Withdrawn or crossed final updates leave the minute empty. Use minute-aligned decisions and a maximum event age of 60 seconds or less. These snapshots do not model intervening ticks, routing or fills. Alpaca SIP sizes remain in raw round lots through October 2025 and shares from November 3, 2025. Do not mix units or infer a share multiplier without dated reference data.

### Reused SIP tickers

For a documented change of security, use `python quant/sip_identity.py --source-catalog SOURCE --output-catalog NEW --breaks DATES.json`. Supply the first US trading dates of each replacement in order, for example `{"ABC.SIP":["2020-07-21"]}`. The new catalog contains **only the requested histories**. It keeps the old ID before the break and assigns `ABC_20200721.SIP` from that session. Use the returned IDs in dated queries and subscriptions.

This splits native QuoteTicks, one-minute LAST Bars and following-midnight daily LAST Bars, including a separate `history` catalog. A daily release at the boundary midnight still belongs to the earlier session. Dated lot coverage keeps the original UTC dates and source IDs for the requested histories. Use the new IDs for the split quotes. Technical Equity definitions retain the raw symbol. Historical listing terms cannot transfer to a new issue. The tool does not infer identity, stitch ticker changes, adjust prices or determine when a notice became public.

### Historical SIP daily archives

For raw daily SIP directories with `candidate-symbols.json` and annual `YYYY-NNN.jsonl.gz` blocks with corresponding `.jsonl.done` byte counts, use `python quant/sip_daily_bars.py --input-dir DIRECTORY --output-catalog NEW --start YYYY-MM-DD --end YYYY-MM-DD`. Set `--block-size` to the source request size in symbols (default 30). Repeat `--input-dir` for archives with the same block size. To limit output pass `--symbols-file` with a JSON array of tickers. Each selected name must occur in exactly one source list. Selection preserves the original block boundaries. Bounds are New York source dates, end exclusive. The source labels each day at its start. The importer publishes positive-volume `1-DAY-LAST-EXTERNAL` bars at the following New York midnight. Check `sip-daily-bars.json` for dates, symbols and excluded zero-activity rows. Use publication time to set the UTC research window. A daily close-to-close return includes overnight moves.

For a dated capitalization screen, use `python quant/sip_capitalization.py --catalog CATALOG --sessions DAYS.csv --requests SHARES.csv.gz --output RESULTS.csv --min-cap MIN --max-cap MAX --history-sessions N --max-share-age-days DAYS`. The exchange calendar includes source_date and recorded_ts_init_ns of each daily LAST release. Each request supplies formation_ns, instrument_id, prior_instrument_id, prior_date, prior_release_ns, status, available_ns, shares and as_of. Use UTC nanoseconds and New York dates. Set status to ready only for a documented issue, share basis and corporate actions known before formation. Use the latest availability of those inputs. The report keeps unresolved requests, checks all N previous sessions, and uses the exact preceding close with shares aged at that session. Bounds are inclusive. It cannot identify omitted issuers or repair the input roster.

For changes to raw prices or share units, provide `--share-basis-changes EVENTS.csv` to the capitalization screen. Supply `instrument_id,effective_date,available_ns` for the first adjusted trading date and the notice's public timestamp. Only changes known strictly before formation apply. The default `basis_kind` of `shares` excludes a prior share count or close with `share_basis_change`. Use `basis_kind=price` when parent share units stay unchanged, as in a spin-off. This excludes an old close with `price_basis_change` but keeps compatible share counts. Both reset the history window without rescaling raw bars. Use enough sessions for the intended lookback.

For native Bar research, `--target-field bar.open_to_close` uses the open and close of the same future bar selected by the horizon. Choose nonoverlapping bars released at interval end. This excludes the gap since the current close. `--max-label-age-seconds 0` requires the exact endpoint, so weekends and missing bars can reduce coverage. Price controls and event-drop triggers use the current close. The label does not include execution costs.

For the next scheduled Bar release, use `--label-clock-file FILE` with an explicit evaluation mode, `--max-label-age-seconds 0` and a horizon in minutes long enough for the largest planned gap. Supply an ordered JSON array of distinct UTC Unix nanosecond strings for the complete external schedule. Both the current clock and its immediate successor must have an observation on the same stream in the scoring window. Missing bars stay unpriced. Check the mode's `labelStats` for `next_release`. The time-series delay comparison still uses a fixed elapsed interval.

For simultaneous releases use `--evaluation-mode cross_sectional --target-field bar.open_to_close` or `--target-field close` with that schedule. Omit quote options. A panel includes only instruments released at exactly that clock, including names with no later price. Use one Bar stream per instrument. Panel lags use eligible scheduled observations. Native event histories can include earlier off-schedule records. Check `topLongBar.measured` against `decisions` for either target. Neither displayed spreads nor fixed-minute delay are available on these panels.

For dated membership use `--decision-roster-file FILE` on `runs start --evaluation-mode cross_sectional` or `factors evaluate` for a cross-sectional revision. The CLI sends the file as `decisionRoster`. Its JSON object `{"instruments":{"ABC.SIP":[["1790816400000000000","1790902800000000000"]]}}` maps full native instrument IDs to sorted, nonoverlapping `[fromNs,endExclusiveNs)` pairs. Use nonnegative int64 Unix nanoseconds as decimal strings without leading zeros. Only listed instruments inside their intervals can be selected. Delayed entries also require eligibility at the later decision. The roster preserves native input history and all future exit labels, including those outside membership.

An interval can also carry a finite number as a third item, `[fromNs,endExclusiveNs,value]`. Use values already public at the start of their interval, such as a dated capitalization from the native share screen. Set `fieldUnits.roster_value` to describe the measurement. In a valued roster, `factor(df)` sees `df.roster_value` on the decision clock. Intervals without a value have NaN. This field is absent from native history, so leave it out of `inputs.fields` and `event_signal_` functions.

Only scheduled Bar panels can add `decisionClockNs` to this object. Supply one string per `labelClockNs` release with `source[i] <= decision[i] < source[i+1]` and a final decision at or after its release. Use historical schedules and membership known at each decision. For example, a prior session’s Bar released at New York midnight can support a 09:15 decision on the next trading day. Include enough warm-up history for that earlier release. The horizon still bounds the interval between releases. Use the next daily Bar’s open-to-close target only when the decision precedes its open.

To check a scheduled Bar choice against the same catalog's QuoteTicks, add `quoteAudit` inside the roster. Give it a positive integer `maxAgeSeconds` and a `windowsNs` array with one item per adjacent release pair. Each item is null or two decimal nanosecond strings `[entry,exit]` with `decision[i] <= entry < exit < source[i+1]`. Choose both times from the session calendar before scoring. A null window supplies no prices. The most recent book on each side must have positive prices and sizes, a positive spread, and fresh event and receipt times. Exit needs a new receipt after entry. These prices are private labels. They cannot remove a candidate or replace the original winner.

Read `topLongBar.firstUnique.quoteAudit` or its raw counterpart. Compare decisions, available entries and measured round trips. For the same subset with both quoted outcomes and a Bar target, `matched` reports `meanBar`, `meanMidpoint` and `meanAskToBid`. On all measured round trips, the midpoint move and both half-spreads use the entry ask as denominator. Missing books are unpriced. This is a quote comparison before latency, fees, quantity and fill risk. The original Bar target and promotion criteria stay unchanged.

`meanEntryCostAll` includes entries without a priced exit. For a timing comparison, set `quoteAudit.entryDelaySeconds` to a positive whole number of seconds that leaves the delayed entry strictly before every exit. `sameExitLaterEntry` compares the initial and delayed entries on the same original selection. `entries` counts available delayed entries. The ask change, midpoint drift and half-spread change use all `pairedEntries`, scaled by the initial ask. Return comparisons require both entries and a subsequent fresh exit. A delayed entry requires a new quote after the first scheduled entry.

Use `comparisons[].pairedQuoteAudit` to compare each selector's original first unique choice at a shared decision time. The candidate and reference use their own choices. Both must have complete books for a measured difference. Check each standalone direction or raw selection before interpreting the result. This diagnostic can be available when signed rank comparison fails.

For an explicit evaluation mode, `--warmup-seconds N` on `runs start` or `factors evaluate` loads up to N earlier seconds of native features before each scoring window. Explicit catalog bounds still apply. Check `inputStartNs` and `warmupRows`. Total input rows include that history. Scores and leader decisions exclude it. On quote panels only `event_signal_` functions see earlier rows. Decision lags start inside the scoring window. Quote freshness does not guarantee a recent native feature. Set its age limit separately. Keep joint time-series midpoint diagnostics separate.

For an intraday factor, `local_minute("America/New_York")` returns 0–1439 from the current row's UTC receipt or decision time. Use the exchange's IANA zone for daylight saving transitions. This clock does not determine holiday or early-close dates.

Use `lag_seconds(x, 300)` to retrieve the exact value five minutes earlier in the same instrument and Bar stream, even if intermediate rows are missing. The lag must be a positive integer in seconds. Tied historical times use the last receipt. Missing endpoints stay missing. Use `lag(x, n)` when the intended distance is n observed rows.

### Conditional event rate

```sh
alphazonai events stats --id "$EVENT_ID" --start 2026-10-01 --end 2026-10-08 \
  --target-field close --drop-threshold 0.02 --horizon 5
alphazonai evaluations wait --id "$EVENT_ID"
```

This counts strict falls greater than 2% from the previous observation in the same stream. A fall over the previous five minutes is a different event. Report hits, valid horizon prices, missing prices, positive and flat returns, the rate among valid observations, mean return and overlap. Add `--cooldown` only when the question excludes overlapping triggers. If the requested definition is unsupported, say which part is missing.

### One fixed revision

```sh
alphazonai factors list
alphazonai factors show --revision "$REVISION_ID"
alphazonai factors evaluate --id "$MEASUREMENT_ID" --revision "$REVISION_ID" \
  --start 2026-10-08 --end 2026-10-15 --horizon 5
alphazonai evaluations wait --id "$MEASUREMENT_ID"
```

Use the exact library ID. Report the frozen direction if known, raw statistics, support, sample overlap and changes in scope. Both measurement commands use one interval and require no model or web search. If scoring fails, use `evaluations show --id "$MEASUREMENT_ID"` to inspect `error` and any `detail` and `coverage` returned by the evaluator.

The scope includes declared and inferred field units, including timestamp meanings. Keep the same unit declarations when using `--direction-from`. A new unit or clock interpretation requires a separate measurement. An existing revision retains its recorded sign, while controls cannot inherit directions across different units.

### Explore new formulas

Use `cs_rank`, `cs_sum`, `cs_mean` and `cs_count` in `factor(df)` at a cross-sectional decision. They use only the current eligible panel. Mask the inputs before summing, averaging or counting. Missing values do not contribute. An all-missing group has count zero and missing sum and mean. Keep native event histories per stream.

```sh
alphazonai runs start --id "$RUN_ID" --start 2026-10-01 --end 2026-10-08 \
  --horizon 5 --direction-file research-direction.txt --generations 1 \
  --max-candidates 6 --max-model-calls 32 --parallel 2 --dry-run
```

Use `runtime` to check Codex availability. Choose `--connection chatgpt` or `--connection api-key` and matching `--model`, `--effort` and `--service-tier` from `models list`, or use the saved defaults. Confirm any role overrides with `settings get --profile ROLE`. Use the agreed budgets. Preview locally, then remove `--dry-run` for submission. The first generation counts as one. The model may receive research inputs. Public and local searches are off unless explicitly selected. Use `--parent-revisions` with a JSON array of exact IDs to request derivatives. Use `runs wait`, `runs get` and `runs export` to read evidence and lineage.

Separate discovery, holdout prediction, paired improvement and review. List the required comparisons and identify any missing evidence. Research ends here. Factor code belongs in the isolated evaluator. A request for research does not authorize trading, a strategy build or deployment.

For combinations, have the Lead name each ingredient in `componentBranchIds` and use `--benchmark-comparisons all`. Read `referenceKind: "component"` for paired diagnostics against those branches in the same phase and scoring mode. An unselected component remains unavailable on confirmation. These comparisons neither change the required controls nor prove that independent implementations use identical inputs. Check the formulas, signs, paired rows and scored rows.

Quote panels score midpoint returns by default and report matched `stability.askToBid`. To score future bid divided by current ask minus one, start discovery with `--evaluation-mode cross_sectional --target-field quote.ask_to_bid` and inspect matched `stability.midpoint`. `factors evaluate` inherits the mode from the revision. Repeat `--target-field quote.ask_to_bid` explicitly on each evaluation. Use the regular decision clock with `--max-quote-age-seconds`. Omit `--label-clock-file` and `--max-label-age-seconds`. Keep the target consistent across discovery and confirmation.

Both endpoints require uncrossed positive quotes, positive displayed sizes when provided, and an event time no later than receipt. Each signed standalone factor's `topLongQuote` selects the highest score among at least five eligible names with varying scores before checking outcomes. Decisions have equal weight. Tied leaders share weight and all must have fresh outcomes. Report measured and total decisions and both mean returns. Positive Rank IC can coexist with a losing leader. Ask-to-bid returns already include the displayed spread. Fees, size, latency and fills still require a native account backtest.

`topLongQuote.matchedUniverse` measures the long returns of the top, bottom and equally weighted eligible names on decisions with complete outcomes for the entire ranked set. `topExcess` is the top minus this average. Compare its support to the leader-only measure. Incomplete outcomes can select a different subset.

`topLongQuote.onEntryAsk` uses the initial ask as denominator. For measured leaders, `meanMidpointMove` minus `meanEntryCost` minus `meanExitCost` equals `meanAskToBid`. The costs are displayed half-spreads. In `midpointGains` on quote leaders, their first unique choices and scheduled `quoteAudit`, read the crossed positive, flat and negative counts only among complete decisions with positive midpoint return. These are conditional marks before fees. Compare `meanEntryCostAll` across all chosen leaders, including decisions with missing exits. Only the current spread is known at entry.

`topLongBar` ranks signed scores on shared native timestamps with one observation stream per name. Use comparable scores and synchronized Bar definitions. Scheduled cross-sectional `close` panels report only `meanCloseToClose`, from the current close to the next scheduled close. This can include overnight moves. For `bar.open_to_close` with exact endpoints, compare the future Bar's return with the change from current close to its open and the full close-to-close return. The means are not additive. `positiveLeaders` retains only strictly positive winning scores. `matchedUniverse` requires outcomes for every ranked name. These gross price marks exclude trading costs.

For either leader summary, `byDate` groups decisions by UTC origin date. Compare `complete` with `dates`. Every clock and tied winner on a date needs an outcome. Each complete date gets equal weight. Read the median, positive and flat counts, range and mean without one best date. This uses ask-to-bid for quotes and the selected return for Bars. It omits dates with no decisions and cannot replace account returns.

`tiedDecisions` counts clocks with multiple leaders. For a rule that skips ties and trades once per day, `firstSinglePositive` uses the first clock per UTC origin date with a unique strictly positive signed leader. An unpriced exit remains unmeasured. No later clock replaces it. Check its decision count against `byDate.dates` and the full session calendar before interpreting the mean.

For QuoteTick widths use `spread` in native features and `quote_spread` in ordinary quote decisions. Both subtract fixed-point prices before conversion. Ranking the difference of two floats can turn equal tick widths into false unique winners. An explicitly requested historical arithmetic control can still use the original subtraction.

In fixed evaluations, non-control `firstUnique` records include `instrumentsByTs` for original choices, including unpriced ones, and `firstTiesByTs` for the number of co-leaders at the first tied clock each UTC day. Keys are decision nanoseconds as decimal strings. A day can contain both. Compare these names and clocks with the entry requests before attributing missing orders to fills.

On new fixed quote evaluations, `firstUnique.sideMoves` keeps missing and locked books separate. Among fresh unlocked endpoints with a positive midpoint move, `bidNotUp` counts bids that did not rise, `offerNotUp` counts rising bids without a higher ask, and `bothUpShort` counts two rising prices that still lost money. `flat` and `positive` compare the exit bid to the entry offer. `bidNotUpLossShare` divides `bidNotUp` by the three loss counts together. `meanAskToBid` includes all measured returns. `nextTier` excludes tied runners and `later` uses a fresh entry before the same exit. Compare `pairedFirst` with `pairedOther` on common clocks only.

For quote selectors such as a negative spread score, `topLongQuote.firstUnique` takes the first unique highest signed score per UTC date at any score level or pool size. It respects input eligibility and abstention. `belowRankMinimum` counts selected clocks with fewer than five scored instruments. Inspect `byDate`, `onEntryAsk` and `sameExitLaterEntry` on this same ticket. Use `comparisons[].pairedQuoteAudit` for the two original choices at identical clocks. Only `meanEntryCostAll` includes missing exits. This diagnostic leaves rank tests and promotion unchanged. It omits dates without a unique leader and makes no fill assumption.

The same selection rule applies to `topLongBar.firstUnique` at scheduled Bar decisions. For fixed evaluations without a signed result, `rawTopLongQuote` and `rawTopLongBar` report the highest **unmodified** value. Inspect them only for a predeclared high-score long rule. When a sparse selection fails rank scoring, `evaluations show` can retain the marks under `diagnosticComparison` and record the window exposure. The evaluation still failed.

For fixed Bar evaluations, `comparisons[].pairedFirstUnique` compares each rule's original first unique selection at shared decision times, including sparse clocks. A null `candidateDirection` or `referenceDirection` means that side uses the raw maximum. Check one-sided decisions and missing outcomes separately. These gross marks never establish a signed rank gain or an executable return.

For quotes, `firstSinglePositive.sameExitLaterEntry` holds that first ticket and terminal time fixed. On `entries` with a fresh next ask, `meanAskChange` is the midpoint drift plus the change in the ask half-spread, divided by the original ask. Positive means waiting cost more. This includes entries missing a later exit. On jointly `measured` tickets compare `pairedAskChange` and `meanLaterOnInitialAsk` to the original leader. The reference return uses the later ask as its own denominator. Inspect `withoutLaterEntry` and the locked quote counts. Marks do not imply fills.

`pairedLeaders` compares each rule's original leaders at shared decision times, without replacing any unpriced name. Check `measured` against `decisions`. All tied winners of both rules need outcomes. The difference is candidate minus reference. The two selected pools can differ from the matched rows used for Rank IC.

For timing rules, check `candidateOnly` and `referenceOnly` when present. Each reports the number of decision times with a leader for that rule alone, the number with complete prices and the mean marks over those priced times. A shared clock with a missing exit is still shared. Different input coverage can also produce one-sided selections. Clocks with neither leader need a separate trading calendar.

Two `topLongQuote` comparisons use the same convention. In `topVsNext`, compare the highest signed tier to the next distinct tier. Entry costs include decisions without exits. Compare the leader count, `referenceMeasured` and joint `measured` for coverage. In `sameExitLaterEntry`, compare the original leaders to the same names entered one decision interval later, retaining the original exit. Both the later entry and exit require fresh updates. This shortens the holding period and does not model order latency.

## Settings, strategies and performance

- `settings get` reads dashboard settings. `settings set` updates one section from JSON.
- `strategies build` generates and backtests a strategy. Use a completed run with elite factors, a separate build UUID, a backtest target from `strategies targets` and a later window in UTC dates. `strategies push` stages a validated package inactive on the deployment target the user requested.
- For whole-share Equity data with excess QuoteTick size precision, run `python quant/equity_quotes.py --source-catalog INPUT --output-catalog NEW`. This copies equities and quotes only and rejects fractional sizes.
- Keep SIP snapshot receipts alongside their catalog. The importer reads the recorded size unit for each partition. For a conservative display sensitivity only, `--one-share-per-lot` treats each historical round lot as one share and leaves share counts unchanged. Check `sip-quote-units.json` and the original unit on each output partition. This assumption cannot establish actual depth, fill probability or a bound on profit.
- For original SIP round-lot snapshots, `--lot-sizes FILE.csv` accepts `date,instrument_id,shares_per_lot` with one positive integer per reviewed UTC event date and native ID. Only matching snapshots are converted to shares. Check `sip-lot-coverage.csv` for counts including unmatched requests. Use a separate catalog for the one-share sensitivity.
- Add `--quote-root DIRECTORY` to read native QuoteTick partitions for the source catalog’s equities, including files spanning multiple sessions.
- For historical research with a quote-only source, `--assume-equities USD` supplies technical Equity definitions for every quoted ID using the specified currency, a unit lot and the stored price precision. The output records this assumption. Verify listing identity, tick rules and displayed size units independently. This option cannot be combined with `--quote-root`.
- Daily reporting accepts up to 4,096 sessions. For long native runs, set `ALPHA_BACKTEST_TIMEOUT_SECONDS` on the service and on any remote receiver. The default is 900 seconds.
- For wide historical catalogs, set `stream_by_day` to true in the receiver profile with a positive `run.chunk_size`. Nautilus reads UTC days separately and preserves one engine, strategy and account for the full run. Both streaming modes process all rows with the same `ts_init` before same-time decision timers, even across chunk boundaries.
- With streaming and an engine catalog, explicit Bar, QuoteTick and TradeTick selectors supply those subscriptions once, even when the first chunk lacks a subscribed name. Historical requests remain separate. Use `request_bars` ending strictly before start and handle `on_historical_data` for earlier releases. Subscribe only to the current profile's input streams.
- With the native fixed `LatencyModel`, the receiver schedules a venue clock event at the configured order arrival even if the next market update is later. The exchange still matches against the available book. Minute snapshots do not establish what liquidity remained between updates.
- To deliver dated rosters to a historical strategy, put `session_schedule` in the receiver profile and mention it in market notes. Each row has `date`, `settlement_date` (local YYYY-MM-DD) and UTC nanosecond strings `at_ns`, `open_ns`, `close_ns`. Set each release after its inputs are available and before the open. Subscribe to `alphazonai.session` on the native message bus in `on_start`. At the release the receiver sends that row plus sorted `instrument_ids` from explicit QuoteTick selectors covering the open. Bar history alone does not confer membership. Calendar delivery does not enforce settlement or prove the original roster was knowable.
- For an ordinary QuoteTick profile on one netting venue, `session_audit` accepts up to 4,096 regular sessions. Every session needs active selectors at close minus one nanosecond and a fresh quote before close for each active instrument. Keep the actual early closes. Both fill timestamps must lie within the session and the instrument's selection periods. The separate settlement diagnostic retains its own limits.
- For flat intraday cash backtests, set `cash_audit_daily_closes` to true in the receiver profile. Supply the opening time and one closing time for every session as UTC nanoseconds in `cash_audit_checkpoints`. Read `metrics.cashAudit.daily` for net returns and Sharpe (252 sessions, zero risk-free rate). Open inventory at a checkpoint prevents this calculation. `cashAudit.firstOpenPosition` identifies one position at the first affected checkpoint, even if it closes later.
- To review daily purchases against settled funds in a native historical receipt, run `python quant/strategy_settlement_audit.py --receipt ACCOUNT.json --sessions SESSIONS.json --timezone America/New_York`. Supply ordered sessions with local `date`, `open`, `close` and `settlement_date`. This assumes settled opening cash and proceeds available before trading on the settlement date. Add `--after-settlement` to defer credit until the first trading open strictly after that date. Inspect `shortfalls`, `outsideSessions` and `untimedSessions`. In `executionDays`, keep `idle` and `unpriced` separate. Among `midpointGains`, inspect positive days at quotes, at fills before rounding, before fees and net. Nonpositive final outcomes count once at the last loss of a gain under `lostAtQuotes`, `lostAtFill`, `lostAtRounding` or `lostAtFees`. Without `roundingCost` the two fill steps coincide. It checks filled debits only. It cannot establish actual broker availability or pending order reservations.
- To compare historical account days by market breadth, add `--breadth-catalog DIRECTORY` and supply an `instruments` array of native IDs on each session. Use daily LAST Bars released the following local midnight. The report groups existing net returns by the difference between advances and declines from open to close divided by observed names. Unchanged issues stay in the denominator. `--breadth-band 0.2` includes both boundaries in the mixed group. Check requested and observed counts, unclassified dates and idle days. The end-of-day grouping describes that cohort and is unavailable for trading that session.
- On quote-driven daily cash profiles set `cash_audit_quote_age_seconds` to a positive integer for submission-price attribution. Compare `cashAudit.execution.matchedFills` with `cashAudit.fills`. A complete, flat result with trades reports `execution.pnl` in account currency. Midpoint cash flow less displayed half-spreads, signed fill costs relative to the submitted side, currency rounding and commissions equals net P&L. The quote is the last one cached at order submission. These are the actual quantities filled. This cannot measure earlier decision delay, missed trades or causal market impact.
- Add `cash_audit_buy_iocs: true` to that profile for a small historical comparison of buy limit IOC orders, including misses. For exit attempts set `cash_audit_sell_iocs: true`. Each side is optional. `cashAudit.execution.buyIocs` and `sellIocs` retain each submission book even if stale. Check for partial sales and later retries before assigning the first exit time to a trade. Compare two receipts against the same native catalog with `python quant/strategy_entry_selection.py --first A.json --second B.json --catalog PATH --horizon-seconds N --max-age-seconds S`. Add `--strict-before` for strictly earlier quote receipts. Check unpriced, unmatched and partial quantities. The diagnostic measures whether fills select stronger or weaker ask-to-later-bid paths than proportional fills, before fees. No differing fills means no paired contrast.
- Read `execution.bySide` for separate buy and sell costs. For a daily interval with fills, `fillTimeNs` gives the first and last fill event in UTC nanoseconds. Check both against the intended session, including early closes. Flat checkpoints alone do not identify a late fill.
- Compare `execution.freshAtFill` with total fills. It counts fresh two-sided quotes visible in the cache at each fill event. `expiredSubmissionQuotes` counts matched fills whose original quote exceeded the age limit by then. A later update can refresh the cache. These counts describe available marks and cannot identify the exact venue book used to match an order.
- For multi-session cash strategies, specify when sale proceeds become spendable. Inspect daily `fills`, `buyDebit` including commissions and `saleCredit` after commissions. These record execution cash flows. Settlement timing requires separate information. A flat return alone does not establish an idle session.
- Use `performance import` for an existing node snapshot, `performance show` for trades, and `performance review --kind fees` for exact fee arithmetic. Use `--kind question` for one answer or `--kind full` for a detailed review. Find scheduled and manual review IDs with `performance review-list`, then read their findings with `performance review-show`.

## Access and retries

If `runtime` reports `SANDBOX_UNAVAILABLE`, check Bubblewrap and the container's user namespace permissions before reconnecting an account.

The CLI defaults to `http://127.0.0.1:8787`. Use an HTTPS origin with `--url` for remote access. Pass credentials via `--token-file FILE` or `--token-file -`. Settings behind Cloudflare Access take the application JWT. Protected research writes take the agent token. Strategy and performance writes take the strategy token.

Read success JSON from stdout and error JSON from stderr. HTTP 202 acknowledges submission. Check the resource’s status for completion. A wait timeout ends local polling. For a write with an unknown outcome, reconcile against the original service with the returned `origin` as `--url`. Retry a run, strategy build or manual review with its original UUID and inputs. Check the current state before repeating a control or staging action.

If a run, strategy or review wait reports `blocked`, read `error.reconcile` and inspect the call with `calls list` and `calls show --id "$CALL_ID"`. Filter research calls with `--run "$RUN_ID"`. For a strategy or performance review use `--auth strategy` and its token. A second unknown result stops automatic resends. Only resolve a call with the user's chosen action. `retry` authorizes another attempt and may incur duplicate charges.

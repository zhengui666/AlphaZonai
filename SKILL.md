---
name: alphazonai
description: Use the AlphaZonai CLI for native Nautilus factor research, historical account replay, instance settings, or paper and live performance reviews.
---

# AlphaZonai

Use Node.js 24+ and a CLI matching the service release. Check the CLI contract with `alphazonai version` or `node cli/alphazonai.mjs version`. Inspect commands with `alphazonai schema` or `alphazonai schema studies research`. Research requests cover historical replay only.

`research` reads sources, `lead` plans, `coder` writes factors and `diagnostician` evaluates each round. `reviewer` interprets trading reports. The web `translator` translates selected research text into the current interface language on demand. Each inherits the default model unless overridden. Inspect one with `alphazonai settings get --profile translator`.

The CLI defaults to contract v4 JSON. For readable command lists use `alphazonai studies --help --format text`. Use `--format text` with doctor, targets, study history, results and comparisons for a summary. Keep JSON for automation and complete receipts. Offline previews validate inputs only. Check server calendars and saved IDs separately.

## Automatic research

Preview actual session counts with `alphazonai studies schedule --target TARGET --start YYYY-MM-DD --end YYYY-MM-DD`. Use the same `--generations`, `--execute` and optional `--search-file` as the planned study. No model or replay starts.

1. Run `alphazonai id` and `alphazonai strategies targets --target TARGET` (omit `--target` to list). Check the summary for inputs, scheduled dates, fees, latency and errors. A schedule alone cannot confirm coverage.
2. Read relevant work and the closest earlier attempts, including failures and their baselines. For an open task give BRIEF the actual decision, current practice, measurable objective, available inputs and constraints. Let the lead propose competing explanations and where their predictions differ. A paper's limits, conflicting results, a missing observable or a shared portfolio loss can suggest the next question. Preserve an exact user specification verbatim. Keep private text, account details and IDs out of public searches.
3. Run `alphazonai studies research --id UUID --brief-file BRIEF --config-file CONFIG --target TARGET --start YYYY-MM-DD --end YYYY-MM-DD --query "intraday stock liquidity" --token-file TOKEN`. Dates are UTC, end exclusive. Default to signal measurement. Add `--execute` for a historical cash account on a compatible quote target. Never submit research to check connectivity.
4. Inspect `studies wait --id UUID` or `studies get --id UUID`. The service splits scheduled sessions into three consecutive rounds by default. Set `--generations N` for another limit or `--fixed-generations` to continue despite a stop. Each round needs a session. Read task `usage` once across children. Compare input tokens, uncached tokens and output tokens by purpose when investigating cost.

Allow open studies to finish at planning if the question cannot be answered. A completed first round with `decision=stop` and no replay means the plan explains what is missing. For an existing simple control, replay it under identical first-round conditions and compare explicitly. Automated first rounds have no baseline. A diagnostic may consult either saved source before deciding.

After the first round, compare each candidate to its `baselineReplay` on the same window. Three full rounds normally mean five replays. Check `comparison`, diagnosis and `selectedFactor`. An improvement continues the candidate, keep retains the baseline and stop selects no winner. Test the retained definition separately on unseen dates. Keep prior dates in the development history. Never join independently reset accounts into one equity curve.

Use the original per-second decision clock for intraday tasks, signal-driven exits and an intraday close. Choose a target with `exitRule: "deselection"` for this account behavior. Here the observation horizon labels outcomes and limits the last decision. Other profiles exit at the close or after a fixed horizon. Read the received ask to buy and bid to sell, executable size, fees and order latency. No midpoint, synthetic marks or fills without quotes, including in an inherited definition. Preserve original event times across instruments. Inventory actual arrival times and missing sides before interpreting coverage.

## Literature and feedback

Pass `--basis-file FILE` to research, generate or replay. It contains a JSON object with optional fields. Use `contextReplays` for the few finished replay IDs the model should read (research and generate only, through the input cutoff). Use `selectedBy` for all replay IDs that affected selection, including rejected alternatives. Only the former sends summaries. Record external results with `externalEnd` (exclusive UTC date) and `incomplete: true` for unresolved sources. Omission leaves provenance unknown. Inspect `basisSummary` for the latest known boundary and retrospective status. Copying replay settings inherits the selection inputs, without claiming the outcome was seen.

Keep actual parents and their feedback in `--parents` and `--feedback`. Never transplant a previous diagnosis into a new topic. Match cases by decision, data availability, horizon and mechanism. Read the original plan, attempted code, failures and comparison together. Refer to a case by ID instead of pasting ledgers or old instructions. Use `papers list` and `studies list --q TEXT` for retrieval. Reuse an existing case only if it can challenge the proposed interpretation.

Use `alphazonai literature search --query "intraday stock liquidity" --token-file TOKEN` for arXiv, Crossref, OpenAlex and New York Fed results. Read `data.literature`. Use `literature arxiv --query QUERY` for preprints or `literature doi --doi DOI` for one article, also with `--token-file TOKEN`. Add `--before YYYY-MM-DD` for a strict publication cutoff. At least one readable paper is required for generation. For research or generation, set `--literature-limit N` (API `literatureLimit`, 1–12, default 2) to cap primary papers. This does not change the publication cutoff or institutional report limit. Supplementary searches combine the diagnostic topic with the public query and relevant option context. Cite reports when relevant and identify gaps in support.

- arXiv requires all keywords. It searches quantitative finance and, for financial terms, machine learning. Identical searches are shared for one hour, requests spaced by at least three seconds. A failed arXiv search leaves other sources available. Check initial `published`, versioned `arxivId` and `updated` against the cutoff. Historical search skips unverifiable versions and prefers HTML, then PDF, then abstract.
- DOI lookup checks Crossref, OpenAlex and optionally Unpaywall (`ALPHA_UNPAYWALL_EMAIL` on the server). Verify preprints and repository copies against the requested version and period.
- Read `source`, `doi`, `format`, `fullTextUrl` and `text`. Cite original PDF page numbers from `pdf.pages`. HTML and JATS XML have no inferred pages. Label abstract-only results. For non-container PDF extraction install poppler-utils and util-linux. Use `ALPHA_PDF_FAKE_IP=1` only with a trusted transparent proxy using synthetic DNS in 198.18.0.0/15.
- `alphazonai papers list` reads stored metadata, excerpts, notes and linked factors without another search. Match `paperId`, section and application to the generated hypothesis. Only identical excerpts share notes. Use the study's own material if the passage changed. With parent feedback inspect `diagnosis` and `followupQuery` for the motivation and supplemental public search.

## Native factors and historical accounts

The isolated receiver uses NautilusTrader 2.0.0rc12 (release candidate). It maps known 1.x API names only while loading a saved definition and reports changes under `metrics.study.market.adaptedSignalAPIs`. Use the original configuration and research cutoff. Match the class to target inputs. Trade-only and ordered depth targets support observation without quote ranks or cash execution. An `observationOnly` target needs every UTC date in the window. For `quoteSampling` see the minute observation rules below.

For streamed L1 targets with native liquidity consumption, `opening_snapshot: true` adds the first current quote of each instrument and session as a native top-of-book snapshot immediately before the original quote. This resets prior-day consumption without refreshing it on every tick. Leave synthetic quote emission from book depth off. External Bar selectors can provide observations to the signal cache under `bar_execution: false`. Only quotes drive matching.

Use `metrics.study.coverage` for scheduled, assigned and observed counts. The optional target field `benchmark` accepts `instrument_id` and a fractional `threshold`. After the replay, Nautilus `RateOfChange` uses daily LAST bars released at the next New York midnight. Regimes describe the benchmark's open-to-close return. They remain unavailable to factors.

1. Use `alphazonai id` for each new definition and replay. Write the brief and the JSON actor configuration separately. Specify `offset_ns` from the session open (negative values count from the close), `horizon_ns` and `max_age_ns`. Optional fields are `top`, `min_names`, `interval_ns` and `end_buffer_ns`. Use `"interval_ns":1000000000,"top":null` to decide every second and keep all scored names. Omitting `top` selects the highest rank with ties. A zero interval schedules one decision. The event, receipt, decision, venue arrival and exit clocks have separate meanings.
2. Run `alphazonai studies generate --id UUID --brief-file BRIEF --config-file CONFIG --research-end YYYY-MM-DD --query "intraday stock liquidity" --token-file TOKEN`. Add `--target ID` to supply native stream and cost information and `--for-account` to design for a later historical account replay. Neither starts a replay. Specify the first day after all research inputs. A retrospective design remains retrospective. Inspect `studies wait --id UUID` and the stored source before replay. If a call blocks use `calls show` with the strategy token and follow the call approval instructions below.
3. Choose a local historical target from `strategies targets`. Run `alphazonai studies replay --id NEW_UUID --factors FACTOR_UUID --target TARGET --start YYYY-MM-DD --end YYYY-MM-DD --token-file TOKEN`. End is exclusive. Supply comma-separated IDs with identical configurations for an equal-weight average of signed midranks on names covered by every factor. All names tied at the selection boundary are included, even beyond `top`. First compare components on identical dates.
4. Add `--execute` for an account replay on the same decisions. Read `studies get --id NEW_UUID` or `studies wait --id NEW_UUID --output FILE`. `metrics.study.rank` reports cross-sectional rank IC and descriptive quote marks. Check missing exits and full-selection coverage. `sessions` contains actual trading-day cash observations including idle dates. Invalid dates suppress aggregate statistics. `costs` attributes native fills at their submitted book when fully matched and reconciled. Commissions and spread are already reflected in cash.

A quote-ranked target needs a dated `session_schedule` and native QuoteTick selectors spanning the open for the eligible names. Each pre-open message provides the ISO date, settlement date, times and optional dated metadata. The cash extension uses one native USD cash venue, whole-share Equity instruments, a supported fee model and fixed latency if configured. Optional profile `execution` fields include `retry_ns` (60 seconds) and `release` (`after` by default, or `open` if the broker releases funds before trading on the settlement date). The calendar and depth units must come from the data provider. A snapshot cannot establish the book between arrivals.

For a reconciled flat account, `costs.bySelection` separates funded decisions with complete planned marks, incomplete marks and unmatched orders. Compare `fullyPriced.paidMarkUsd` on purchased quantities with that group's `beforeFees` and `net`. Missing planned marks do not erase subsequent liquidation cash or fees. The rank observer's selected mean uses equal weights and only complete selections.

`costs.missingMarkExamples` shows up to four funded selections with incomplete marks. Inspect the latest book at the scheduled exit for up to four missing names, the last actual sale and the whole basket's cash result. A stale book is not an executable price.

For two independent signals use `studies replay --factors BASELINE,CANDIDATE --paired-observation` with the usual ID, quote target, dates and token. Omit weights and execution. Inspect `metrics.study.factor.pairedObservation` for common, exclusive and missing decisions, complete baskets, ties, quote differences in bp and daily coverage. The remaining rank report describes the candidate. A quote comparison cannot estimate account profit. Replay path-dependent decisions in independent native accounts.

When an entry spread limit is needed use the receiver's `max_entry_side_spread_bp` with a threshold in bp of the executed side (including the bid for a passive buy). Do not combine with the legacy spread option or copy a legacy threshold without reconsidering the units.

Use `alphazonai studies rerun --id NEW_UUID --from-replay OLD_UUID --token-file TOKEN` to copy the saved factors, target, dates, selection inputs, weights and observation, execution and retrospective modes. Verify the target revision and input data before interpreting the result. To change conditions, use `studies replay` with explicit arguments and `--from-replay OLD_UUID`. An offline `--dry-run` needs the explicit form.

Use `alphazonai studies compare --baseline BASE_REPLAY_UUID --id CANDIDATE_REPLAY_UUID` for two completed replays on the same target, dates and execution mode. This reads existing receipts. Inspect `environmentKnown`, `sameConfig` and `comparison`. Report unknown revisions and configuration changes. Check shared coverage and idle days, inspect extreme days and gaps, and avoid inferring account returns from quote marks. A multi-factor replay measures the combined signal.

Use `--retrospective` on `studies replay` for previously examined dates. It is required when the start precedes any factor’s research cutoff. Keep the original cutoff even for a ten-year replay. The saved study labels the result as retrospective, which cannot establish independent validation.

## Factor library and generations

Use `alphazonai factors list` to find reusable definitions, parents, children and replay IDs. Inspect source and individual receipts with `studies get --id UUID`. Generation 1 includes existing native definitions without lineage.

To save a factor authored outside the model, set `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1` on a trusted local instance and use `alphazonai studies import --id UUID --title TITLE --source-file SIGNAL.py --config-file CONFIG.json --research-end YYYY-MM-DD --token-file TOKEN` through loopback. Import stores the definition at generation 1 without running Python, starting a model, or scheduling a replay. Use trusted source. The receiver loads it only on replay. Reusing an ID is allowed only with the same definition.

For a USD-equity cash replay using per-share base fees, the local venue profile can set `fee_model_path` to `nautilus_ext.fees:PerShareBaseFeeModel`, `config_path` to `nautilus_ext.fees:PerShareBaseFeeConfig`, and string config fields `rate`, `minimum`, and `cap_fraction`. The same rule governs order affordability, cash reservation and commission charged to each filled order; partial fills accrue one order minimum and cap on cumulative notional. Explicitly supply the documented schedule for the replay scenario. This models base commission, not exchange, regulatory or routing charges. Existing fixed-commission profiles are unchanged.

To evolve a factor, use the same `studies generate` command with a new ID and `--parents UUID,UUID` (one or more). Optionally pass `--feedback REPLAY_UUID,REPLAY_UUID` for completed parent replays. Use the parents' configuration and a research cutoff covering all inputs, including feedback. Describe the specific hypothesis or change in the brief. Codex receives the saved definitions and selected feedback. Each child is a standalone definition one generation beyond its latest parent. Keep alternative branches separate. Replay the child explicitly on fresh dates before drawing conclusions. Generating a child never starts a replay.

Use `studies list` for job history.

### Derived minute observations on a native quote tape

For a historical native L1 profile with explicit original QuoteTick selectors, opt
in with `"sampled_quotes": {"execution_max_age_ns": 1000000000}`. The CLI target
summary shows `quoteSampling`; leave legacy profiles unchanged. All components
must inherit `SampledQuoteFactor` and use `on_sampled_quote` for minute history.
Minute slots require a unique most recent receipt strictly before the boundary;
the sampled observation stays out of matching. An absent or conflicting latest
receipt cannot be used as a sampled feature or a selected entry reference.
The factor config's `max_age_ns` applies to features. Cash IOC orders use actual
venue quotes with an independent age limit that includes modeled venue arrival.
Priced rank marks use quote-time freshness, not order-arrival timestamps or
fills. Existing exits follow the recorded native venue/cache order. This
option does not add a maker queue or passive fill model. Do not select a
minute-sampled catalog as the venue tape.

### Historical SIP trade archives

For a local monthly archive with `universe-inputs/alpaca-calendar.json`, dated `monthly-admitted` or `monthly-prepared` jobs, and `sip-YYYY/YYYY-MM/SYMBOL/trades` payloads and receipts, use the native importer. Month bounds are inclusive. Resume with the same catalog and manifest.

```sh
python quant/sip_trade_bars.py --source-root ARCHIVE --output-catalog NEW \
  --start-month 2016-12 --end-month 2026-11 --manifest monthly-admitted --workers 4
```

Read `sip-trade-bars/YYYY-MM.json` for selected sessions, sale conditions, missing and empty dates. The observed trade subset produces one-minute LAST bars at minute end with no gap filling. Actual receipt latency, corrections, quotes, equity definitions and historical security eligibility require separate inputs. A download list alone cannot establish membership.

For historical SIP trade updates, the default `--trade-updates reported` retains all otherwise eligible reports. The `original` view omits replacement trades marked `corrected`. The `revised` view excludes `canceled` and `incorrect` originals and uses hindsight. Write each view to its own catalog. Monthly `eligible_updates` counts flags before the chosen exclusions. The archive does not establish when corrections became available. Do not treat revised prices as decision-time observations.

For metadata only, add `--audit-trade-updates` with a separate `--output-catalog` directory. Read `sip-trade-updates/YYYY-MM.json` for missing symbol-days and eligible update counts by symbol, date and UTC source minute before any view exclusions. The scan checks full block row totals and decodes only lines containing the literal JSON key `"u"`. It writes no Parquet. Resume unchanged inputs in the same directory or choose a new one after changing the manifest or calendar.

Resuming with unchanged inputs rebuilds months with a blank report after interruption, or missing inputs and no output. For a partial month with published observations, import into a new catalog after restoring the missing files.

For the corresponding SIP `quotes` folders, use the same command with `--quote-snapshots` and a separate output catalog. Read `sip-quote-snapshots/YYYY-MM.json`. The last update strictly before each observed minute boundary becomes a QuoteTick with the original event time and minute-end availability. Withdrawn or crossed final updates leave the minute empty. Use minute-aligned decisions and a maximum event age of 60 seconds or less. These snapshots do not model intervening ticks, routing or fills. Alpaca SIP sizes remain in raw round lots through October 2025 and shares from November 3, 2025. Do not mix units or infer a share multiplier without dated reference data.

For full-resolution SIP quotes, replace `--quote-snapshots` with `--quote-ticks` in a new catalog. An absolute job directory supplied to `--manifest` can limit the import to particular symbol-days. Every update becomes a native QuoteTick. A missing price clears that side with zero size. Crossed prices retain their reported sizes. The native book can match pending orders on a remaining side. Check both sizes and prices before using cached ticks or updating indicators. Receipt time equals the source event time. Equal timestamps retain input order within the instrument. Read `sip-quote-ticks/YYYY-MM.json` for units, `withdrawn_or_crossed`, missing and empty days. Earlier imports that omitted these transitions need a new import from the source. Use the same dated share conversion as for snapshots.

### Reused SIP tickers

For a documented change of security, use `python quant/sip_identity.py --source-catalog SOURCE --output-catalog NEW --breaks DATES.json`. Supply the first US trading dates of each replacement in order, for example `{"ABC.SIP":["2020-07-21"]}`. The new catalog contains **only the requested histories**. It keeps the old ID before the break and assigns `ABC_20200721.SIP` from that session. Use the returned IDs in dated queries and subscriptions.

This splits native QuoteTicks, one-minute LAST Bars and following-midnight daily LAST Bars, including a separate `history` catalog. A daily release at the boundary midnight still belongs to the earlier session. Dated lot coverage keeps the original UTC dates and source IDs for the requested histories. Use the new IDs for the split quotes. Technical Equity definitions retain the raw symbol. Historical listing terms cannot transfer to a new issue. The tool does not infer identity, stitch ticker changes, adjust prices or determine when a notice became public.

### Historical SIP daily archives

For raw daily SIP directories with `candidate-symbols.json` and annual `YYYY-NNN.jsonl.gz` blocks with corresponding `.jsonl.done` byte counts, use `python quant/sip_daily_bars.py --input-dir DIRECTORY --output-catalog NEW --start YYYY-MM-DD --end YYYY-MM-DD`. Set `--block-size` to the source request size in symbols (default 30). Repeat `--input-dir` for archives with the same block size. To limit output pass `--symbols-file` with a JSON array of tickers. Each selected name must occur in exactly one source list. Selection preserves the original block boundaries. Bounds are New York source dates, end exclusive. The source labels each day at its start. The importer publishes positive-volume `1-DAY-LAST-EXTERNAL` bars at the following New York midnight. Check `sip-daily-bars.json` for dates, symbols and excluded zero-activity rows. Use publication time to set the UTC research window. A daily close-to-close return includes overnight moves.

For a dated capitalization screen, use `python quant/sip_capitalization.py --catalog CATALOG --sessions DAYS.csv --requests SHARES.csv.gz --output RESULTS.csv --min-cap MIN --max-cap MAX --history-sessions N --max-share-age-days DAYS`. The exchange calendar includes source_date and recorded_ts_init_ns of each daily LAST release. Each request supplies formation_ns, instrument_id, prior_instrument_id, prior_date, prior_release_ns, status, available_ns, shares and as_of. Use UTC nanoseconds and New York dates. Set status to ready only for a documented issue, share basis and corporate actions known before formation. Use the latest availability of those inputs. The report keeps unresolved requests, checks all N previous sessions, and uses the exact preceding close with shares aged at that session. Bounds are inclusive. It cannot identify omitted issuers or repair the input roster.

For changes to raw prices or share units, provide `--share-basis-changes EVENTS.csv` to the capitalization screen. Supply `instrument_id,effective_date,available_ns` for the first adjusted trading date and the notice's public timestamp. Only changes known strictly before formation apply. The default `basis_kind` of `shares` excludes a prior share count or close with `share_basis_change`. Use `basis_kind=price` when parent share units stay unchanged, as in a spin-off. This excludes an old close with `price_basis_change` but keeps compatible share counts. Both reset the history window without rescaling raw bars. Use enough sessions for the intended lookback.

## Settings, targets and performance

- `settings get` reads dashboard settings. `settings set` updates one section from JSON.
- For whole-share Equity data with excess QuoteTick size precision, run `python quant/equity_quotes.py --source-catalog INPUT --output-catalog NEW`. This copies equities and quotes only and rejects fractional sizes.
- Keep SIP snapshot receipts alongside their catalog. The importer reads the recorded size unit for each partition. For a conservative display sensitivity only, `--one-share-per-lot` treats each historical round lot as one share and leaves share counts unchanged. Check `sip-quote-units.json` and the original unit on each output partition. This assumption cannot establish actual depth, fill probability or a bound on profit.
- For original SIP round-lot snapshots, `--lot-sizes FILE.csv` accepts `date,instrument_id,shares_per_lot` with one positive integer per reviewed UTC event date and native ID. Only matching snapshots are converted to shares. Check `sip-lot-coverage.csv` for counts including unmatched requests. Use a separate catalog for the one-share sensitivity.
- Add `--quote-root DIRECTORY` to read native QuoteTick partitions for the source catalog’s equities, including files spanning multiple sessions.
- For historical research with a quote-only source, `--assume-equities USD` supplies technical Equity definitions for every quoted ID using the specified currency, a unit lot and the stored price precision. The output records this assumption. Verify listing identity, tick rules and displayed size units independently. This option cannot be combined with `--quote-root`.
- Use `ALPHA_BACKTEST_CONCURRENCY` to override the worker limit. The default at worker creation is one to four slots based on available CPUs and 3 GiB of available memory per slot. Measure memory with representative catalogs before increasing concurrency.
- For long native runs, set `ALPHA_BACKTEST_TIMEOUT_SECONDS` on the service. The default is 900 seconds.
- `STRATEGY_RECEIPT_TOO_LARGE` means the complete historical receipt exceeded 256 MiB. Check the fill and incomplete order logs and any custom detail in the factor report. Restarting each day with fresh cash changes the account path.
- For wide historical catalogs, set `stream_by_day` to true in the receiver profile with a positive `run.chunk_size`. Nautilus reads UTC days separately and preserves one engine, strategy and account for the full run. Both streaming modes process all rows with the same `ts_init` before same-time decision timers, even across chunk boundaries.
- Subscribe only to the current profile's streams. For earlier bars use a 2.x history catalog (`run.engine.catalogs: [{}]`), call `request_bars` ending strictly before start and handle `on_historical_bars`. Check coverage before using the history. Legacy files are readable through the replay selectors only.
- With the native `StaticLatencyModel`, the receiver schedules a venue clock event at the configured order arrival even if the next market update is later. The exchange still matches against the available book. Minute snapshots do not establish what liquidity remained between updates.
- To deliver dated rosters to a historical strategy, put `session_schedule` in the receiver profile and mention it in market notes. Each row has `date`, `settlement_date` (local YYYY-MM-DD) and UTC nanosecond strings `at_ns`, `open_ns`, `close_ns`. Set each release after its inputs are available and before the open. Subscribe to `alphazonai.session` on the native message bus in `on_start`. At the release the receiver sends that row plus sorted `instrument_ids` from explicit QuoteTick selectors covering the open. Bar history alone does not confer membership. Calendar delivery does not enforce settlement or prove the original roster was knowable.
- A session row may include `signal_inputs: {available_ns, payload}`. Use a UTC nanosecond string for `available_ns` and a JSON object for `payload`. Set availability to the latest time any payload value was available; future or malformed envelopes are rejected. Factors receive the envelope in `alphazonai.session` without reading external files. The profile owner must establish publication times and omit information unavailable at release.
- Use `performance import` for an existing node snapshot, `performance show` for trades, and `performance review --kind fees` to read native fee totals. Each account and strategy needs a single report matching the period. A missing total is unavailable. Use `--kind question` for one answer or `--kind full` for a detailed review. Find scheduled and manual review IDs with `performance review-list`, then read their findings with `performance review-show`.

## Access and retries

If `runtime` reports `SANDBOX_UNAVAILABLE`, check Bubblewrap and the container's user namespace permissions before reconnecting an account.

The CLI defaults to `http://127.0.0.1:8787`. Use an HTTPS origin with `--url` for remote access. Pass credentials via `--token-file FILE` or `--token-file -`. Settings behind Cloudflare Access take the application JWT. Study and performance writes take the strategy token.

Read success JSON from stdout and error JSON from stderr. HTTP 202 acknowledges submission. Check the resource’s status for completion. A wait timeout ends local polling. For a write with an unknown outcome, reconcile against the original service with the returned `origin` as `--url`. Check the original UUID before repeating a submission.

When a campaign can identify an implementation error in the candidate replay, the coder can attempt one correction on the same window. Inspect the revised definition’s `repairOf` and `failedReplay` links. If a study fails, inspect `studies get --id UUID` and the affected round’s replay. Resolve environment and calendar problems before replaying. For code corrections preserve the original factor and record the change. A factor’s `self.session` is a mapping, for example `int(self.session["close_ns"])`.

If a study or review wait reports `blocked`, read `error.reconcile` and inspect the call with `calls list` and `calls show --id "$CALL_ID"`. For a study or performance review use the strategy token. A second unknown result stops automatic resends. Only resolve a call with the user's chosen action. `retry` authorizes another attempt and may incur duplicate charges.

## Portfolio research in 0.11

Use `studies research` with `--search-file search.json` for automated combinations on a QuoteTick target. The Web form enables this mode when its objective is filled in. The API accepts the same object under `search`. For example

```json
{
  "objective": "Maximize daily mean net return over the validation interval",
  "constraints": ["Require a reconciled cash account", "Require positive net P&L"],
  "branches": 4,
  "additionalGroups": [[1, 3], [2, 4]],
  "rankWeights": [2, 1, 1, 1],
  "holdoutControls": ["members", "leaveOneOut", "equalWeight"]
}
```

Use `--execute` for cash objectives. Supply the execution structure and fees in the trusted receiver profile. Choose a primary outcome appropriate to each task. Keep the quoted market, clocks, liquidity, expiry, fill and collateral assumptions identical across controls. For observation-only profiles use the original single workflow.

The default is four hypotheses (two through eight supported). The first reading is shared. Each branch has its own history, rolling development rounds and retained definition. The last two windows are validation and holdout. Defaults split scheduled sessions at 60% and 80%. Override with the scheduled UTC dates `validationStart` and `holdoutStart`. Each development round and each other window needs at least one session. The system never feeds final results back into development. A separate study reusing those dates is retrospective.

Specify optional `additionalGroups` with the research objective. Use distinct one-based branch numbers per group, at least two. On the Web enter one comma-separated group per line. The example adds two pairs to nine default groups if all four factors are distinct. Duplicate groups run once. Check `skippedGroups` for unavailable or duplicate factors and `validationIssues` for mandatory exclusions by replay ID. Standard controls run first, then extra groups in request order. Evaluate each against the original objective. High correlation or weak standalone results are diagnostic unless a mandatory rule applies. Keep selection on validation dates and evaluate the chosen portfolio only once on holdout dates.

The first validation ID is the full portfolio. The next IDs are standalone factors, followed by one omission per component for three or more factors. With two factors the standalone controls already implement both omissions. Rank weights are positive integers up to 10000 in branch order. The default is equal. Weights affect signed midranks, independently of available-cash sizing. The remaining weights follow the surviving factors through exclusions. On `studies replay` use `--rank-weights 2,1` in factor order. Rerun preserves the weights. Correlation indexes refer to this order and use the common scored universe at each clock.

Request only the holdout controls needed to answer the question. Omission adds no replays. With two members each standalone also supplies an omission. Equal-weight controls are omitted when ranks are already equally weighted. See `holdoutControlIds` and `holdoutComparisons`. Roles refer to one-based positions among selected members. Differences are main minus control. Compare on the same calendar and account terms. Inspect `risk`, `pickCoverage` and `fillOverlap` when available. Missing controls leave their relative claims open.

Specify which comparisons determine validation selection. The requested `holdoutControls` are run only after selection. The root’s `basisSummary` describes launch inputs. Its `holdoutBasis` includes the development and validation inputs used to choose the portfolio.

Read `branchIds`, `validationIds`, `selectedReplay`, `holdoutReplay`, `diagnosis` and `verdict` from the root. A completed experiment may have no winner. Constraints are evaluated by the diagnostic model using receipts. No model-call or token quota is imposed by the study. Concurrency limits control simultaneous work.

Each portfolio replay mounts a read-only view through the exclusive end. Daily streams without an engine history catalog use the requested partitions plus any reporting benchmark. Retain the history catalog for requests that need earlier warmup data. Keep the source catalog outside runtime mounts, with dated option prints filed under their actual session. Calendar splits cannot certify the publication time of source data or prevent arbitrary Python from reading later ticks inside its own allowed window. Use trusted sources and causal factors.

For elapsed cost use `receipt.metrics.receiverMs` when available. It includes native `replayMs` and `reportMs`, excludes the queue, and is shared on `reusedReplay`. Never sum these three times or count reused work twice.

For method comparisons, group related tasks by decision, mechanism, sources and parent. Separate topic generation, within-task feedback and cross-task memory experiments. Compare complete workflows with the same model, public inputs, decision times, calendar and resources in separate threads. Count all assigned tasks, technical failures, abstentions, repeated attempts and all tested definitions and weights. Keep dates already used for any choice in the development history. Report later net account results separately, including zero-trade days and uncertainty. Compare cache hits per measured attempt and summed cached over measured input tokens, plus uncached and output tokens. Missing usage stays unknown.

List studies with optional `limit` (1–500), `before` (the previous page's `next`) and `q` (title, query or ID). Unpaged clients remain supported. Use ETags to revalidate list and detail responses.

For cash portfolio studies, optionally add `"stability":{"minActiveDaysPerBlock":2,"minPositiveBlocks":2}`
to the search JSON. Each of validation and holdout is divided into three
contiguous blocks of scheduled sessions. This example requires trades on
at least two days in each block and strictly positive net P&L in at least
two blocks of each window. The two thresholds default to 1 and 0 when the
object is present. Omit the object for no gate. The receiver reports USD
net per block and total net excluding the largest daily change. Cash and
settlement carry across blocks. No model-call or token ceiling is added.

To reuse filtered history across factors, set `window_cache` in the receiver
profile to a dedicated absolute directory owned by the receiver (0700).
It requires an operator-verified `immutable_catalog_sha256`. Keep both paths
outside runtime mounts and outside the input catalog. Use a local filesystem
with locking and atomic rename. Complete views can hard-link source files.
Never modify the input in place. Replace the digest for new data and clear
old views while jobs are stopped. Without this option each study constructs
a fresh private view as Nautilus imports in its isolated process.

The optional `stability.beatSinglesBy` requires a combination to strictly
beat every standalone validation control by `netPnl`, `worstBlockNet`, or
`netExBestDay`. Missing, misaligned, unreconciled or under-sampled controls
prevent selection. A losing single still counts as a control. This comparison
never opens a second holdout. No portfolio is selected if all combinations
fail the validation rules.

Use `stability.holdoutProfit` only when the task explicitly requires positive
net P&L (`positiveNet`) or positive net after removing the best day
(`positiveExBestDay`). A failed native condition forces failure. Missing
evidence forces an insufficient verdict. Passing the numeric check still
requires the independent model to review the remaining constraints.

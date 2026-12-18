---
name: alphazonai
description: Use the AlphaZonai CLI for native Nautilus factor research, historical account replay, instance settings, or paper and live performance reviews.
compatibility: Node.js 24+ and access to an AlphaZonai instance. Use the CLI from the same release as the service.
---

# AlphaZonai

Use CLI contract 4. The `research` role reads the excerpts before `lead` plans the study. The `coder` implements the factor. The `diagnostician` evaluates historical feedback and campaign results, including the final round. The `reviewer` handles trading reports separately. Each role inherits the default model unless overridden. Check a role with `alphazonai settings get --profile lead`. Run `alphazonai` or `node cli/alphazonai.mjs`. `alphazonai schema` lists commands. `alphazonai schema studies research` shows one command’s options.

## Automatic research

For a new research campaign, default to `alphazonai studies research --id UUID --brief-file BRIEF --config-file CONFIG --target TARGET --start YYYY-MM-DD --end YYYY-MM-DD --query "intraday stock liquidity" --token-file TOKEN`. Use `alphazonai id` and `alphazonai strategies targets` first. Add `--execute` for historical cash-account feedback. Without it the replay measures signals only. Never start research for a connectivity check.

Read the target's `summary` for scheduled sessions, date range, inputs, fees, latency and any error. Run `alphazonai strategies targets --target TARGET` for `summary.dates`. A schedule alone cannot confirm quote coverage. Use UTC dates with an exclusive end.

The service partitions scheduled sessions into up to three consecutive rounds by default. Set the limit with `--generations N`. Add `--fixed-generations` to continue through all requested rounds despite a stop recommendation. Track progress with `studies get --id UUID` or `studies wait --id UUID`. Read the task's `usage` by purpose and model. Child studies can share one task. Do not sum those totals across children.

Inspect `rounds` for the factor, replay, diagnosis and decision. After the first round, compare the candidate with a separate `baselineReplay` on the same window. Three full rounds normally mean five replays. Check `comparison` and `selectedFactor`. Distinguish support for a mechanism from net performance. Keep dates that informed a revision in the research history. Evaluate a retained definition on unseen dates separately. Never stitch independently reset accounts into a single equity curve.

Use `alphazonai literature search --query "intraday stock liquidity" --token-file TOKEN` to check both source types without generating factors or launching a replay. Read `data.literature` for the references. Add `--before YYYY-MM-DD` to limit publication dates. Both automatic research and manual generation require short public English keywords in `--query`. Never submit the private brief as search terms. Only publications predating the generation cutoff qualify. The service searches the official arXiv API, Crossref, OpenAlex and the New York Fed concurrently. Use at least one readable paper. Cite institutional reports only where relevant. Explain any lack of direct support in the synthesis and factor documentation.

Use `alphazonai literature arxiv --query "intraday stock liquidity" --before 2016-12-01 --token-file TOKEN` to inspect the arXiv search alone. This command does not generate a factor. Searches include quantitative finance and, for financial keywords, machine learning. Use concise English terms. All terms must match. The service shares identical searches for an hour and spaces API requests by at least three seconds. If arXiv is unavailable, the other research sources remain active.

For arXiv, `published` is the initial submission date, `updated` is the selected version date and `arxivId` includes the version suffix. Historical searches use the latest verifiable submission strictly before the cutoff and skip unverified revisions. The reader tries that version's HTML, then its PDF, then its abstract. Cite the version and distinguish preprints from published findings.

Use `alphazonai literature doi --doi 10.5539/ijef.v4n5p156 --token-file TOKEN` to inspect an individual paper without generating a factor. The same optional `--before` applies. The service follows Crossref links and checks OpenAlex and Unpaywall for open copies. Set `ALPHA_UNPAYWALL_EMAIL` on the server to enable Unpaywall with a contact address authorized for that API. Repository results can include arXiv, SSRN and university copies. Check the version and study period before relying on a preprint.

Read `source`, `doi`, `format`, `fullTextUrl` and `text` when available. PDF results include `pdf.pages` and original page numbers. HTML and JATS XML passages have no inferred page numbers. The model receives excerpts. A result marked `abstract` provides no evidence of a full-text read. Access restrictions or timeouts may leave only the abstract. Install poppler-utils and util-linux for non-container deployments. On a trusted transparent proxy that uses synthetic DNS addresses in 198.18.0.0/15, set ALPHA_PDF_FAKE_IP=1 for the service.

## Paper library and research feedback

Searches automatically save papers and reports. Run `alphazonai papers list` to inspect `data.papers` without another search or model call. Each entry has an `id`, source metadata, retrieved text and linked factor IDs in `factors`. When generating a factor, Codex extracts reusable `notes` for new sources covering `formula`, `market`, `costs`, `section` and `mechanism`. Notes are reusable for the same excerpt. For a changed passage, inspect the study’s own reading material and citations.

Use `alphazonai studies get --id UUID` to inspect a generated factor's `hypothesis` and `references`. Match each `paperId` to the library entry and read `section` and `application` to see how the factor uses the source. When replay feedback is supplied, an additional Codex turn diagnoses the prior Nautilus results. The service supplements the baseline search with a targeted public topic from a controlled list. Private briefs and account results stay out of search terms. Inspect `diagnosis` and `followupQuery` to trace the change.

## Native factors and historical accounts

For a single manual generation, Codex writes an importable `Signal(Factor)`. AlphaZonai stores its source, configuration and exclusive input cutoff. A replay uses the original saved definitions inside the isolated Nautilus receiver. No tabular factor score or strategy rewrite is involved.

For streamed L1 targets with native liquidity consumption, `opening_snapshot: true` adds the first current quote of each instrument and session as a native top-of-book snapshot immediately before the original quote. This resets prior-day consumption without refreshing it on every tick. Leave synthetic quote emission from book depth off. External Bar selectors can provide observations to the signal cache under `bar_execution: false`. Only quotes drive matching.

Use `metrics.study.coverage` for scheduled, assigned and observed counts. The optional target field `benchmark` accepts `instrument_id` and a fractional `threshold`. A second Nautilus engine reads daily LAST bars released at the next New York midnight only after the account finishes. Regimes describe the benchmark's open-to-close return. They remain unavailable to factors.

1. Use `alphazonai id` for each new definition and replay. Write the brief and the JSON actor configuration separately. Specify `offset_ns` from the session open (negative values count from the close), `horizon_ns` and `max_age_ns`. Optional fields are `top`, `min_names`, `interval_ns`, `max_decisions_per_session` and `end_buffer_ns`. A zero interval schedules one decision. The event, receipt, decision, venue arrival and exit clocks have separate meanings.
2. Run `alphazonai studies generate --id UUID --brief-file BRIEF --config-file CONFIG --research-end YYYY-MM-DD --query "intraday stock liquidity" --token-file TOKEN`. Specify the first day after all research inputs. A retrospective design remains retrospective. Inspect `studies wait --id UUID` and the stored source before replay. If a call blocks use `calls show` with the strategy token and follow the call approval instructions below.
3. Choose a local historical target from `strategies targets`. Run `alphazonai studies replay --id NEW_UUID --factors FACTOR_UUID --target TARGET --start YYYY-MM-DD --end YYYY-MM-DD --token-file TOKEN`. End is exclusive. Supply comma-separated IDs with identical configurations for an equal-weight average of signed midranks on names covered by every factor. Ties crossing the selection boundary produce no selection. First compare components on identical dates.
4. Add `--execute` for an account replay on the same decisions. Read `studies get --id NEW_UUID` or `studies wait --id NEW_UUID --output FILE`. `metrics.study.rank` reports cross-sectional rank IC and descriptive quote marks. Check missing exits and full-selection coverage. `sessions` contains actual trading-day cash observations including idle dates. Invalid dates suppress aggregate statistics. `costs` attributes native fills at their submitted book when fully matched and reconciled. Commissions and spread are already reflected in cash.

The target needs a dated `session_schedule` and native QuoteTick selectors spanning the open for the eligible names. Each pre-open message provides the ISO date, settlement date, times and optional dated metadata. The cash extension uses one native USD cash venue, whole-share Equity instruments, a fixed fee per order, and a fixed latency if configured. Optional profile `execution` fields include `allocation_divisor` (3), `retry_ns` (60 seconds) and `release` (`after` by default, or `open` if the broker releases funds before trading on the settlement date). The calendar and depth units must come from the data provider. A snapshot cannot establish the book between arrivals.

For a reconciled flat account, `costs.bySelection` separates funded decisions with complete planned marks, incomplete marks and unmatched orders. Compare `fullyPriced.paidMarkUsd` on purchased quantities with that group's `beforeFees` and `net`. Missing planned marks do not erase subsequent liquidation cash or fees. The rank observer's selected mean uses equal weights and only complete selections.

`costs.missingMarkExamples` shows up to four funded selections with incomplete marks. Inspect the latest book at the scheduled exit for up to four missing names, the last actual sale and the whole basket's cash result. A stale book is not an executable price.

Use `alphazonai studies rerun --id NEW_UUID --from-replay OLD_UUID --token-file TOKEN` to copy the saved factors, target, dates and execution and retrospective modes. Verify the target revision and input data before interpreting the result. To change conditions, use `studies replay` with explicit arguments and `--from-replay OLD_UUID`. An offline `--dry-run` needs the explicit form.

Use `alphazonai studies compare --baseline BASE_REPLAY_UUID --id CANDIDATE_REPLAY_UUID` for two completed replays on the same target, dates and execution mode. This reads existing receipts. Inspect `environmentKnown`, `sameConfig` and `comparison`. Report unknown revisions and configuration changes. Check shared coverage and idle days, inspect extreme days and gaps, and avoid inferring account returns from quote marks. A multi-factor replay measures the combined signal.

Use `--retrospective` on `studies replay` for previously examined dates. It is required when the start precedes any factor’s research cutoff. Keep the original cutoff even for a ten-year replay. The saved study labels the result as retrospective, which cannot establish independent validation.

## Factor library and generations

Use `alphazonai factors list` to find reusable definitions, parents, children and replay IDs. Inspect source and individual receipts with `studies get --id UUID`. Generation 1 includes existing native definitions without lineage.

To save a factor authored outside the model, set `ALPHAZONAI_TRUSTED_FACTOR_IMPORT=1` on a trusted local instance and use `alphazonai studies import --id UUID --title TITLE --source-file SIGNAL.py --config-file CONFIG.json --research-end YYYY-MM-DD --token-file TOKEN` through loopback. Import stores the definition at generation 1 without running Python, starting a model, or scheduling a replay. The file must contain trusted source: the existing isolated historical receiver loads it when you explicitly replay. Reusing an ID is allowed only with the same definition.

For a USD-equity cash replay using per-share base fees, the local venue profile can set `fee_model_path` to `nautilus_ext.fees:PerShareBaseFeeModel`, `config_path` to `nautilus_ext.fees:PerShareBaseFeeConfig`, and string config fields `rate`, `minimum`, and `cap_fraction`. The same rule governs order affordability, cash reservation and commission charged to each filled order; partial fills accrue one order minimum and cap on cumulative notional. Explicitly supply the documented schedule for the replay scenario. This models base commission, not exchange, regulatory or routing charges. Existing fixed-commission profiles are unchanged.

To evolve a factor, use the same `studies generate` command with a new ID and `--parents UUID,UUID` (one or more). Optionally pass `--feedback REPLAY_UUID,REPLAY_UUID` for completed parent replays. Use the parents' configuration and a research cutoff covering all inputs, including feedback. Describe the specific hypothesis or change in the brief. Codex receives the saved definitions and selected feedback. Each child is a standalone definition one generation beyond its latest parent. Keep alternative branches separate. Replay the child explicitly on fresh dates before drawing conclusions. Generating a child never starts a replay.

Use `studies list` for the job history. Native studies support historical replay only.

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
- For long native runs, set `ALPHA_BACKTEST_TIMEOUT_SECONDS` on the service. The default is 900 seconds.
- For wide historical catalogs, set `stream_by_day` to true in the receiver profile with a positive `run.chunk_size`. Nautilus reads UTC days separately and preserves one engine, strategy and account for the full run. Both streaming modes process all rows with the same `ts_init` before same-time decision timers, even across chunk boundaries.
- With streaming and an engine catalog, explicit Bar, QuoteTick and TradeTick selectors supply those subscriptions once, even when the first chunk lacks a subscribed name. Historical requests remain separate. Use `request_bars` ending strictly before start and handle `on_historical_data` for earlier releases. Subscribe only to the current profile's input streams.
- With the native fixed `LatencyModel`, the receiver schedules a venue clock event at the configured order arrival even if the next market update is later. The exchange still matches against the available book. Minute snapshots do not establish what liquidity remained between updates.
- To deliver dated rosters to a historical strategy, put `session_schedule` in the receiver profile and mention it in market notes. Each row has `date`, `settlement_date` (local YYYY-MM-DD) and UTC nanosecond strings `at_ns`, `open_ns`, `close_ns`. Set each release after its inputs are available and before the open. Subscribe to `alphazonai.session` on the native message bus in `on_start`. At the release the receiver sends that row plus sorted `instrument_ids` from explicit QuoteTick selectors covering the open. Bar history alone does not confer membership. Calendar delivery does not enforce settlement or prove the original roster was knowable.
- A session row may include `signal_inputs: {available_ns, payload}`. Use a UTC nanosecond string for `available_ns` and a JSON object for `payload`. Set availability to the latest time any payload value was available; future or malformed envelopes are rejected. Factors receive the envelope in `alphazonai.session` without reading external files. The profile owner must establish publication times and omit information unavailable at release.
- Use `performance import` for an existing node snapshot, `performance show` for trades, and `performance review --kind fees` to read native fee totals. Each account and strategy needs a single report matching the period. A missing total is unavailable. Use `--kind question` for one answer or `--kind full` for a detailed review. Find scheduled and manual review IDs with `performance review-list`, then read their findings with `performance review-show`.

## Access and retries

If `runtime` reports `SANDBOX_UNAVAILABLE`, check Bubblewrap and the container's user namespace permissions before reconnecting an account.

The CLI defaults to `http://127.0.0.1:8787`. Use an HTTPS origin with `--url` for remote access. Pass credentials via `--token-file FILE` or `--token-file -`. Settings behind Cloudflare Access take the application JWT. Study and performance writes take the strategy token.

Read success JSON from stdout and error JSON from stderr. HTTP 202 acknowledges submission. Check the resource’s status for completion. A wait timeout ends local polling. For a write with an unknown outcome, reconcile against the original service with the returned `origin` as `--url`. Check the original UUID before repeating a submission.

When a campaign can identify an implementation error in the candidate replay, the coder can attempt one correction on the same window. Inspect the revised definition’s `repairOf` and `failedReplay` links. If a study fails, inspect `studies get --id UUID` and the affected round’s replay. Resolve environment and calendar problems before replaying. For code corrections preserve the original factor and record the change. A factor’s `self.session` is a mapping, for example `int(self.session["close_ns"])`.

If a study or review wait reports `blocked`, read `error.reconcile` and inspect the call with `calls list` and `calls show --id "$CALL_ID"`. For a study or performance review use the strategy token. A second unknown result stops automatic resends. Only resolve a call with the user's chosen action. `retry` authorizes another attempt and may incur duplicate charges.

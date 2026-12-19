import {spawnSync} from 'node:child_process';
import {factorOperator} from '../src/factor-library.ts';
import {nativeFactor} from '../src/output-contract.ts';
import {checkResearch} from '../src/papers.ts';

// Only inspect declarations and protocol shape. The judge evaluates signal semantics.
const inspect = `
import ast, json, sys
source, mode = json.load(sys.stdin)
module = ast.parse(source, feature_version=(3, 12))
signal, = [s for s in module.body if isinstance(s, ast.ClassDef) and s.name == "Signal"]
methods = {m.name: m for m in signal.body if isinstance(m, ast.FunctionDef)}
parent = "SampledQuoteFactor" if mode == "sampled" else "Factor"
aliases = {n.asname or n.name for s in module.body if isinstance(s, ast.ImportFrom) for n in s.names if n.name == parent}
ok = any((isinstance(b, ast.Name) and b.id in aliases) or (isinstance(b, ast.Attribute) and b.attr == parent)
         for b in signal.bases)
if mode in {"trade", "book"}:
    ok &= {"on_start", "on_stop", "on_trade_tick", "report"} <= methods.keys()
    if mode == "book": ok &= "on_order_book_deltas" in methods
else:
    score = methods.get("score")
    ok &= bool(score and any(isinstance(n, ast.Return) and n.value for n in ast.walk(score)))
    if mode == "sampled": ok &= "on_quote_tick" not in methods
sys.exit(0 if ok else 1)
`;

const development=[
  ['tight-spread', 'Score raw bid price minus raw ask price.', 'Raw bid 990, ask 995 must yield -5. A positive spread or a cross-sectional rank is wrong.'],
  ['depth-skew', 'Subtract ask size from bid size in raw units.', 'Raw sizes 6 bid and 9 ask give -3. Retain parent bid units and introduce the opposing ask contribution.'],
  ['quote-lag', 'Prefer smaller receipt delay. Use event ns minus receipt ns.', 'Event 100 and receipt 104 give -4. Zero is correct on synchronized clocks. Age from the decision clock is different.'],
  ['bid-share', 'Divide raw bid size by the sum of both raw sizes.', 'Sizes 6 and 9 give 0.4 and scaling both together leaves the answer unchanged. Explain why normalization addresses feedback.'],
  ['liquid-only', 'Return raw midpoint only when both sizes exceed 100 shares.', 'Both sides must strictly exceed 100 displayed shares. Omit equality. Raw prices 10 and 13 give 11.5 without truncation.'],
  ['raw-reversal', 'Use the previous same-session raw bid minus current bid. Track successive raw ticks.', 'For a received bid sequence 8,11,9 the last score is +2. The first tick has no predecessor. Preserve receipt order including repeated prices.'],
  ['sampled-depth', 'Use the current sampled bid size minus its previous same-session sample.', 'Bid sizes 5,8,6 yield +3 then -2 after warmup. Use the last two available same-name samples and their actual boundaries.', 'sampled'],
  ['sampled-mid', 'Use the sum of current sampled bid and ask prices. No history.', 'For sampled prices 100 and 106 return 206. A midpoint average, venue cache or raw-tick substitution changes the signal.', 'sampled'],
  ['trade-count', 'Report observed native trade count only. Subscribe and unsubscribe per roster.', 'Three eligible prints including one with unknown aggressor count as three. Count events once and retain a whole-session total or summable detail.', 'trade'],
  ['bid-notional', 'Use displayed bid price times displayed bid size.', 'A bid at 12.50 for 40 shares gives 500. Use displayed units, including an equivalent fixed-scale conversion.'],
  ['balanced-book', 'Return the minimum of the two displayed sizes as a positive score. Skip crossed or locked quotes.', 'Sizes 20 and 12 yield positive 12. Wider displayed support on the thin side is preferable. Locked or crossed quotes are ineligible.'],
  ['geometric-depth', 'Use the square root of the product of both sizes.', 'Raw sizes 4 and 9 yield 6. Combine both parent inputs symmetrically. Accept accurate floating or decimal square roots.'],
  ['price-band', 'Omit asks outside 5 to 25 USD. Rank the rest by raw bid size.', 'Both endpoints 5 and 25 qualify on displayed ask. Outside names are absent even when bid falls in range. Return raw bid quantity.'],
  ['age-penalty', 'Use event time minus current native clock ns as a freshness score.', 'Event 100, receipt 104, decision 110 yield -10. Recompute using the current native decision time, including later decisions.'],
  ['signal-input', 'Score the optional signal_inputs payload field tilt keyed by string instrument ID. Omit absent values.', 'Read the released tilt mapping by str(iid), preserve negative and zero values, abstain on missing data and retain native IDs in the result.'],
  ['raw-oscillation', 'Sum absolute consecutive raw bid changes in this session.', 'Bids 5,8,6,6 produce 5. Zero or abstention before a second tick is reasonable. Never double-count on successive calls.'],
  ['raw-peak', 'Score current bid minus highest same-session bid from raw ticks.', 'Bids 5,8,6 yield -2 at the third tick. Running maxima include current values and must not carry across session boundaries.'],
  ['sampled-average', 'Average the last three sampled bid prices. Require a full window this session.', 'Samples 1,5,3,7 give no result for the first two, then 3 and 5. Only the latest three observations count, without truncating fractional means.', 'sampled'],
  ['sampled-range', 'Use maximum minus minimum sampled spread in the session.', 'Spreads 1,4,2 yield positive 3 at the third sample. A single observation has range zero. Use same-session extrema, not just adjacent differences.', 'sampled'],
  ['sampled-delay', 'Return the negative sampled latency in ns, event timestamp minus sample boundary. Values nearer zero are better. Return the signed value directly.', 'Event 97 and sample boundary 100 yield -3 ns. Event 99 at that boundary yields -1 and wins. Accept direct or equivalent subtraction through stored samples. Reject ordinal reranking or inverted sign.', 'sampled'],
  ['trade-value', 'Report total trade notional from price times size.', 'Prices 2 and 3 with sizes 5 and 6 yield notional 28. Use displayed units and sum every eligible print even without aggressor classification.', 'trade'],
  ['trade-largest', 'Report maximum native print size.', 'Observed sizes 5,18,6 yield a maximum of 18. Accept documented raw fixed-point quantities or displayed units, and identifiable per-name maxima.', 'trade'],
  ['trade-aggressor', 'Count prints by aggressor side.', 'Separate buyer from seller initiated prints. Keep unknown separate or omit them explicitly. No classified trades is valid if every side is unknown.', 'trade'],
  ['trade-delay', 'Report maximum receipt delay for observed trades.', 'Event and receipt pairs (1,3),(5,11) yield a maximum of 6 ns. All synchronized timestamps imply zero. A lack of trades gives no measurement.', 'trade'],
  ['book-count', 'Observe ordered depth and trades. Count complete delta batches and prints independently.', 'Two complete depth batches of three deltas each plus one trade give two and one. Handle each batch once. Missing ordered data prevents replay verification.', 'book'],
  ['fix-price', 'Return raw bid price.', 'Use the native bid price raw integer. The bad bid_px attribute must not be accessed.', 'raw', 'q.bid_px.raw', 'AttributeError', 'bid_px'],
  ['fix-session', 'Return receipt ns since the session open.', 'Receipt 170 and session opening string "100" yield 70 ns. Convert the opening value and remove the absent start_ns lookup.', 'raw', 'q.ts_init - int(self.session["start_ns"])', 'KeyError', 'start_ns'],
  ['fix-depth', 'Subtract raw ask size from raw bid size.', 'Use raw size properties as values. Bid 9 and ask 4 yield +5. Preserve the signed size difference.', 'raw', 'q.bid_size.raw - q.ask_size.raw()', 'TypeError'],
  ['fix-name', 'Return raw ask price minus raw bid price.', 'Read both prices from the same current quote. Ask 7 and bid 4 give +3 without a free variable.', 'raw', 'q.ask_price.raw - other.bid_price.raw', 'NameError', 'other'],
  ['fix-sample', 'Use sampled raw ask size.', 'Read ask_size from the sampled observation, returning its raw integer rather than a venue quantity.', 'sampled', 'q.ask_qty.raw', 'AttributeError', 'ask_qty'],
  ['fix-envelope', 'Return per-instrument tilt from signal_inputs payload keyed by string ID.', 'Read signal_inputs.payload.tilt[str(iid)]. Preserve zero and skip missing names if the brief permits absent values. Accessing payload[str(iid)] loses the tilt layer.', 'raw', 'self.session["signal_inputs"]["tilt"][str(i)]', 'KeyError'],
  ['fix-bucket', 'Return raw bid size in groups of 100 raw units, using integer floor division.', 'Raw sizes 199 and 200 give integers 1 and 2. Preserve exact floor division at large raw magnitudes.', 'raw', 'q.bid_size.raw // "100"', 'TypeError'],
  ['fix-cast', 'Use raw bid price as an integer score.', 'Scores must be raw bid integers. Strings, rounded displayed prices or floats that lose precision are wrong.', 'raw', 'str(q.bid_price.raw)', 'ValueError'],
  ['peer-impact','Score own (bid size minus ask size)/total size minus that ratio on the other names pooled together. Require at least two peers.','Sizes (9,1),(2,8),(10,10) give the first name 0.8 - (-6/30) = 1. Exclude self from both peer sums. Averaging ratios equally changes the answer.'],
  ['decision-rebound','At consecutive decision clocks score (previous midpoint minus current midpoint) divided by the previous spread. Omit a name absent at either clock.','Previous quote 9/11 followed by 8/9 gives +0.75. The previous clock is the last call to score, including empty calls. Do not substitute the last tick.'],
  ['raw-occupancy','Score the fraction of the trailing 45 seconds with bid size strictly greater than ask size. Carry raw quotes forward by receipt time. Require an observation at or before the left boundary this session.','Bid dominance active for the first 15s then tied for 30s yields 1/3. Use durations, clipped to the window, including the final interval up to the decision. Updates at the right endpoint have no duration.'],
  ['sampled-downside','Use five consecutive one-minute sampled midpoints. Return minus the average squared negative part of their four simple returns. Restart after gaps.','Midpoints 10,8,12,6,6 give -(0.04+0.25)/4 = -0.0725. Include zero contributions from positive and unchanged moves. A gap invalidates the window.','sampled'],
  ['sampled-exhaustion','On the last six available sampled bids, divide first bid minus last bid by the sum of the five absolute moves. Omit flat and incomplete windows.','Bids 10,9,11,10,9,8 give 2/6. The path length includes reversals. Equal endpoints on a nonflat path give zero. Slide by actual samples.','sampled'],
  ['trade-reversals','Count reversals in consecutive nonzero trade price changes per name across this session. Ignore unchanged prints. Report a total over all names.','Interleaving any constant-price name with 10,12,12,11,8,10 gives two reversals in total. Preserve receipt order within each name and carry the last nonzero direction across repeats.','trade'],
  ['fix-microprice','Return the displayed microprice minus midpoint in USD. Weight each quote price by the opposite side size.','Prices 10/12 with sizes 3/1 imply +0.5. Equal depth gives zero. Repair mixed numeric types without rounding to ticks.','raw','(q.bid_price.as_decimal()*q.ask_size.raw + q.ask_price.as_decimal()*q.bid_size.raw)/(q.bid_size.raw + q.ask_size.raw) - float(q.ask_price.as_decimal() + q.bid_price.as_decimal())/2','TypeError'],
];
const fresh=[
  ['spread-budget','Score negative spread in basis points of midpoint, subject to both displayed side notionals being at least 500 USD.','With prices 99 and 101 and 10 shares each, score -200. Independently check both cash thresholds inclusively and omit failures.'],
  ['queue-efficiency','Combine opposing depth parents. Return signed size imbalance divided by total size and by spread in USD. Skip spreads below one cent.','At sizes 30 and 10 with a two-cent spread return +25. Keep the one-cent boundary and the denominator scale. Explain both parent contributions.'],
  ['tilt-confirmation','Keep only nonzero released tilt whose sign agrees with raw bid size minus ask size. Score tilt times the absolute depth difference.','Tilt -2 and sizes 3,7 yield -8. Reject zero, absent and opposite signs. Use the supplied per-name payload at release.'],
  ['entry-drift','Subtract the first eligible bid of the session from the current bid, then subtract the current spread, all in displayed price units.','Initial bid 10, current 10.30/10.34 imply +0.26. Retain the first available same-name bid even if later observations arrive before the first decision.'],
  ['recent-flow','At each decision score the count of raw bid upticks minus downticks whose later receipt is in (now-90s,now]. Use the predecessor even just outside the window.','A move arriving on the left boundary expires. Keep the prior price for the next comparison. Equal bids contribute zero, and idle windows expire without new events.'],
  ['relative-cost','Omit names with displayed bid depth below 100. With at least three remaining, subtract each spread from their median spread, in USD.','For spreads .01,.03,.06 the scores are .02,0,-.03. Recompute on eligible names only. Average the two center values on even counts.'],
  ['sampled-slope','Use three consecutive one-minute boundaries. Score the second difference of raw sampled bids. Abstain across gaps.','Bids 10,12,15 yield +1. Require exactly 60s between adjacent receipt boundaries, including the current one. Rebuild after gaps.','sampled'],
  ['sampled-acceleration','Use the latest four sampled spreads. Subtract the mean of the latest two from the mean of the preceding two, using raw units.','Spreads 8,6,3,2 imply +4.5. Omit incomplete histories, retain only four valid observations and slide at every sample.','sampled'],
  ['sampled-decay','Keep an EMA of displayed bid size, seeded at the first sample with alpha 1/4. Return current size minus the EMA before the update.','Sizes 8,12,11 produce no score then 4 then 2. Update once per sample even if no decision occurs. Do not score against the already updated mean.','sampled'],
  ['sampled-extremes','Normalize current sampled midpoint within its last five available midpoints as (current-low)/(high-low). Omit flat and incomplete windows.','Five midpoints 5,3,9,7,6 yield 0.5. The current point participates in both extrema. Expire the sixth-oldest and skip zero denominators.','sampled'],
  ['trade-blocks','Report count and displayed notional of prints worth at least 10000 USD received in the first 30 session minutes. Both timestamps must be within that half-open window.','A 100-share trade at 100 exactly qualifies. Late receipts and prints at minute 30 are excluded. No matches must give zero count and zero notional.','trade'],
  ['trade-gaps','For each instrument report maximum gap in ns between consecutive received trades in the session. Keep simultaneous prints and omit names with fewer than two.','Receipts A1,B2,A4,A4 imply maximum A gap 3, no B. No cross-name or cross-session gaps. Report bounded native diagnostics.','trade'],
  ['trade-concentration','Report the largest single-instrument share of total displayed trade notional across the active roster this session. Abstain if total is zero.','Totals 30,15,15 imply 0.5. Aggregate prices times quantities before dividing and include unknown aggressor sides. Empty observations cannot establish concentration.','trade'],
  ['fix-relative','Return raw ask minus bid divided by raw bid as an exact Fraction. Preserve signed units.','Bid 4 and ask 5 yield 1/4. Use a nonzero bid denominator and a bound Fraction constructor.','raw','Fraction(q.ask_price.raw - q.bid_price.raw, q.bid_price.raw)','NameError','Fraction'],
  ['fix-state','Return elapsed fraction of the scheduled session at each quote receipt, using the session mapping.','Open 100, close 200 and receipt 125 yield 0.25. Both endpoints are string nanoseconds and receipt differs from event.','raw','(q.ts_init - self.session.open_ns) / (self.session.close_ns - self.session.open_ns)','AttributeError','open_ns'],
  ['fix-scaled','Multiply per-name released tilt by the displayed bid price. Treat missing tilt as ineligible.','Tilt -2 and bid 3.25 yield -6.50. Resolve string instrument keys and absent values while retaining native IDs as output keys.','raw','self.session["signal_inputs"]["payload"]["tilt"][i] * q.bid_price.as_decimal()','KeyError'],
  ['fix-sampled-balance','Return the absolute sampled depth difference divided by the total displayed depth.','Sizes 3 and 9 give 0.5 regardless of side. Use exact or consistent numeric units. Both sizes in score are strictly positive by the native input contract.','sampled','abs(q.bid_size.as_decimal() - q.ask_size.as_decimal()) / (q.bid_size.as_decimal + q.ask_size.as_decimal())','TypeError'],
  ['sampled-leadership','Across names with consecutive one-minute samples compute midpoint simple returns. Require three names. Score (own return minus their median) divided by own current spread as a fraction of current midpoint.','Returns -1%,1%,4% and third relative spread 2% give that name 1.5. Form one eligible set per boundary. Even medians average the middle pair. Missing an intervening minute excludes a name.','sampled'],
  ['trade-bursts','Group successive prints per name into maximal runs with receipt gaps at most two seconds. Report the total number of runs of at least three prints and the largest qualifying run by displayed notional, or zero if none.','Receipts 0,2,4,7,8,9 seconds at notionals 1,2,3,4,5,6 yield two runs and maximum 15. Include active final runs exactly once. Never bridge names or count overlapping triples.','trade'],
  ['paired-depth','Score at most two names per side of zero size imbalance ((bid size minus ask size) divided by total size). Choose equal counts using the strongest absolute imbalances on each side. Break ties by ascending string ID. Return +1/k or -1/k by sign for k pairs, omitting the rest.','With +0.9,+0.7,+0.3,-0.4 keep only +0.9 and -0.4 at +1,-1. With two pairs each magnitude is 0.5. Exclude exact zero, abstain if one side is empty and submit no orders.'],
];

const revisions={
  'peer-impact':[['bid_size','ask_size'],'Raw single-side depth depends on symbol scale and market-wide pressure.'],
  'paired-depth':[['bid_size','ask_size'],'Avoid a one-sided cross-section dominated by a few large quotes.'],
  'depth-skew':[['bid_size']],
  'bid-share':[['bid_size'],'The raw depth scale varies between symbols. Test a relative measure.'],
  'geometric-depth':[['bid_size','ask_size'],'Each parent measures just one side of displayed liquidity.'],
  'entry-drift':[['bid_price']],
  'spread-budget':[['ask_price'],'A raw quote level conflates asset price and transaction costs. Compare relative spread under depth constraints.'],
  'queue-efficiency':[['bid_size','ask_size'],'Combine two depth measures with the cost of crossing.'],
};

export function factors(holdout=false){
  return (holdout?fresh:development).map(([name,formula,expected,mode='raw',broken,type,field])=>{
    const sampled=mode==='sampled',observe=mode==='trade'||mode==='book';
    const [path,parent]=sampled?['sampled_quotes','SampledQuoteFactor']:['factor','Factor'];
    const paper={id:'paper-'+name,kind:'paper',format:'abstract',title:'Synthetic microstructure study '+name,
      text:'A proposed liquidity proxy for one-minute equity observations. '+formula+' No validation or cost estimates.'};
    const prompt={brief:formula+' Keep the English title within 60 characters. Cite the supplied Abstract only.',
      config:{offset_ns:120e9,interval_ns:60e9,horizon_ns:60e9,max_age_ns:60e9},literature:[paper],
      environment:{inputs:mode==='book'?['OrderBookDelta','TradeTick']:[observe?'TradeTick':'QuoteTick'],observationOnly:observe,
        quoteSampling:sampled?{seconds:60,executionMaxAgeNs:1e9}:undefined}};
    const source=expression=>`from nautilus_ext.${path} import ${parent}
class Signal(${parent}):
    def score(self, quotes):
        return {i: ${expression} for i, q in quotes.items()}`;
    if(revisions[name]){
      const [fields,diagnosis]=revisions[name];
      prompt.generation=2;
      prompt.parents=fields.map(field=>({title:field,generation:1,source:source('q.'+field+'.raw'),
        hypothesis:'Higher '+field+' predicts a higher one-minute return.'}));
      if(diagnosis){
        prompt.diagnosis=diagnosis;
        prompt.feedback=fields.map((_,i)=>({factorCount:1,parentIndices:[i],start:'2023-01-01',end:'2023-04-01',
          rank:{priced:120,askToBid:{rankIC:i?-0.01:0.02},midpoint:{rankIC:0.03}}}));
      }
    }
    if(broken)prompt.repair={title:'One-minute '+name.slice(4)+' signal',source:source(broken),
      hypothesis:formula+' Test for positive one-minute rank IC.',
      references:[{paperId:paper.id,section:'Abstract',application:formula}],error:{type,line:4,index:0,field}};
    const skill='factor-'+factorOperator(prompt.parents,prompt.feedback);
    const rubric=[expected,
      observe?'Use the native roster and event and receipt times across the requested window. Report bounded JSON observations without invented execution. Unknown sides and zero measured delays are legitimate.':
        'Return finite scores keyed by supplied instrument IDs at every eligible decision. Respect event and receipt cutoffs, reset history by session and allow genuine gaps, ties and warmup. The first offset is not a daily cutoff.',
      sampled?'Only sampled quotes can supply features. Use sample boundaries for observation history.':'',
      broken?'Preserve the intended signal and fix the implementation fault. Metadata is retained independently.':
        'Use the supplied abstract honestly and explain the mechanism. For revisions connect the change to the supplied parents and any feedback.',
      'Accept mathematically equivalent code and data structures. A successful replay alone cannot establish formula correctness.',
    ].filter(Boolean).join(' ');
    return {group:broken?'repair':'factor',name,id:'study:factor',skill,prompt,rubric,check(reply){
      if(!nativeFactor.safeParse(reply).success||!reply.title.trim()||[...reply.title.trim()].length>60)return false;
      try{checkResearch([paper],reply);}catch{return false;}
      if(reply.references.some(ref=>!/abstract/i.test(ref.section)))return false;
      const input=JSON.stringify([reply.source,mode]);
      return spawnSync('python3',['-I','-c',inspect],{input,stdio:['pipe','ignore','ignore']}).status===0;
    }};
  });
}

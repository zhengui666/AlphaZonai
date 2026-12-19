function quantile(values, fraction){
  if(!values.length)return null;
  const sorted=values.toSorted((a,b)=>a-b);
  const position=fraction*(sorted.length-1);
  const lower=Math.floor(position);
  return sorted[lower]+(sorted[Math.ceil(position)]-sorted[lower])*(position-lower);
}

const isCount=value=>Number.isSafeInteger(value)&&value>=0;
const total=values=>values.length?values.reduce((sum,value)=>sum+value,0):null;
function summarize(rows){
  const completed=rows.filter(r=>r.status==='succeeded');
  const measured=completed.map(r=>r.usage).filter(u=>isCount(u?.cachedInputTokens)&&isCount(u.inputTokens));
  const input=total(measured.map(u=>u.inputTokens));
  const cached=total(measured.map(u=>u.cachedInputTokens));
  const hits=measured.filter(u=>u.cachedInputTokens>0).length;
  const timings={};
  for(const key of ['queueMs','dispatchMs','firstEventMs','firstTextMs','toolMs','durationMs','recoveryMs']){
    const values=rows.map(r=>r.timing[key]).filter(value=>Number.isFinite(value)&&value>=0);
    timings[key]={observed:values.length,p50:quantile(values,.5),p90:quantile(values,.9)};
  }
  return {
    requests:new Set(rows.map(r=>r.callId)).size,attempts:rows.length,succeeded:completed.length,
    failed:rows.filter(r=>r.status==='failed').length,interrupted:rows.filter(r=>r.status==='interrupted').length,
    running:rows.filter(r=>r.status==='running').length,
    possibleDuplicateCharges:rows.filter(r=>r.timing.possibleDuplicateCharge).length,
    retries:total(rows.map(r=>r.timing.retryCount).filter(isCount)),
    continuedTurns:completed.filter(r=>r.turn==='later').length,
    promptChars:total(completed.map(r=>r.timing.promptChars).filter(isCount)),
    cache:{observed:measured.length,inputTokens:input,cachedInputTokens:cached,uncachedInputTokens:input===null?null:input-cached,
      weightedFraction:input>0?cached/input:null,hits,turnHitRate:measured.length?hits/measured.length:null},
    usageIncomplete:measured.length<completed.length||rows.some(r=>!r.usage),timings,
    outputTokens:total(rows.map(r=>r.usage?.outputTokens).filter(isCount)),
    reasoningOutputTokens:total(rows.map(r=>r.usage?.reasoningOutputTokens).filter(isCount)),
  };
}

export function summarizePromptCache(samples){
  for(const {usage} of samples){
    if(usage&&(usage.cachedInputTokens>usage.inputTokens||usage.reasoningOutputTokens>usage.outputTokens))
      throw Error('Inconsistent Codex token counts');
  }
  const groups=Map.groupBy(samples,r=>JSON.stringify([r.connection,r.model,r.purpose,r.turn]));
  return {overall:summarize(samples),groups:Array.from(groups.values(),rows=>{
    const {connection,model,purpose,turn}=rows[0];
    return {connection,model,purpose,turn,...summarize(rows)};
  })};
}

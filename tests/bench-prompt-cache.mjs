import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';

// Observe existing Codex turns without opening a model connection or reading prompt bodies.
export function measurePromptCache(db,studyId=null,prices={}){
  const rows=db.prepare(`
    SELECT c.connection,c.model,c.purpose,a.call_id,a.status,a.timing_json,a.usage_json,
      max(a.status='succeeded') OVER (
        PARTITION BY a.thread_id ORDER BY a.rowid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS continued
    FROM model_attempts a JOIN model_calls c ON c.id=a.call_id
    WHERE $study IS NULL OR (c.owner_type='study' AND (c.owner_id=$study OR c.task_id IN (
      SELECT id FROM jobs WHERE root_id=(SELECT json_extract(data,'$.task') FROM studies WHERE id=$study)
    ) OR c.task_id=(
      SELECT json_extract(data,'$.task') FROM studies WHERE id=$study
    ))) ORDER BY a.rowid
  `).all({$study:studyId});
  const samples=rows.map(row=>{
    const timing=JSON.parse(row.timing_json);
    return {connection:timing.connection??row.connection,model:timing.model??row.model,
      purpose:row.purpose,callId:row.call_id,turn:row.continued?'later':'first',status:row.status,
      timing,usage:row.usage_json?JSON.parse(row.usage_json):null};
  });
  const report=summarizePromptCache(samples);
  let estimatedUsd=0,pricedAttempts=0;
  for(const {connection,model,usage} of samples){
    const rate=prices[connection+'/'+model];
    if(!rate||!usage||![rate.input,rate.cached,rate.output,usage.inputTokens,usage.cachedInputTokens,usage.outputTokens]
        .every(n=>Number.isFinite(n)&&n>=0))continue;
    estimatedUsd+=((usage.inputTokens-usage.cachedInputTokens)*rate.input+
      usage.cachedInputTokens*rate.cached+usage.outputTokens*rate.output)/1e6;
    pricedAttempts++;
  }
  return {...report,cost:{pricedAttempts,estimatedUsd:pricedAttempts&&pricedAttempts===samples.length?estimatedUsd:null}};
}

if(import.meta.main){
  const [path,studyId,priceFile]=process.argv.slice(2);
  if(!path||!studyId)throw Error('Usage: node tests/bench-prompt-cache.mjs /path/to/alpha.sqlite STUDY_ID');
  const db=new DatabaseSync(path,{readOnly:true});
  try{console.log(JSON.stringify(measurePromptCache(db,studyId,priceFile?JSON.parse(readFileSync(priceFile,'utf8')):{}),null,2));}
  finally{db.close();}
}

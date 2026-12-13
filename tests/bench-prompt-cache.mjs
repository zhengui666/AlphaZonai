import {DatabaseSync} from 'node:sqlite';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';

// Observe existing Codex turns without opening a model connection or reading prompt bodies.
export function measurePromptCache(db,runId){
  const rows=db.prepare(`
    SELECT c.connection,c.model,c.purpose,a.call_id,a.status,a.timing_json,a.usage_json,
      row_number() OVER (PARTITION BY a.thread_id ORDER BY a.rowid) AS sequence
    FROM model_attempts a JOIN model_calls c ON c.id=a.call_id
    WHERE c.owner_type='run' AND c.owner_id=? ORDER BY a.rowid
  `).all(runId);
  return summarizePromptCache(rows.map(row=>({
    connection:row.connection,model:row.model,purpose:row.purpose,callId:row.call_id,
    turn:row.sequence===1?'first':'later',status:row.status,
    timing:JSON.parse(row.timing_json),usage:row.usage_json?JSON.parse(row.usage_json):null,
  })));
}

if(import.meta.main){
  const [path,runId]=process.argv.slice(2);
  if(!path||!runId)throw Error('Usage: node tests/bench-prompt-cache.mjs /path/to/alpha.sqlite RUN_ID');
  const db=new DatabaseSync(path,{readOnly:true});
  try{console.log(JSON.stringify(measurePromptCache(db,runId),null,2));}
  finally{db.close();}
}

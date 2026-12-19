import {DatabaseSync} from 'node:sqlite';
import {summarizePromptCache} from './prompt-cache-metrics.mjs';

// Observe existing Codex turns without opening a model connection or reading prompt bodies.
export function measurePromptCache(db,studyId=null){
  const rows=db.prepare(`
    SELECT c.connection,c.model,c.purpose,a.call_id,a.status,a.timing_json,a.usage_json,
      max(a.status='succeeded') OVER (
        PARTITION BY a.thread_id ORDER BY a.rowid ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
      ) AS continued
    FROM model_attempts a JOIN model_calls c ON c.id=a.call_id
    WHERE $study IS NULL OR (c.owner_type='study' AND (c.owner_id=$study OR c.task_id=(
      SELECT json_extract(data,'$.task') FROM studies WHERE id=$study
    ))) ORDER BY a.rowid
  `).all({$study:studyId});
  return summarizePromptCache(rows.map(row=>({
    connection:row.connection,model:row.model,purpose:row.purpose,callId:row.call_id,
    turn:row.continued?'later':'first',status:row.status,
    timing:JSON.parse(row.timing_json),usage:row.usage_json?JSON.parse(row.usage_json):null,
  })));
}

if(import.meta.main){
  const [path,studyId]=process.argv.slice(2);
  if(!path||!studyId)throw Error('Usage: node tests/bench-prompt-cache.mjs /path/to/alpha.sqlite STUDY_ID');
  const db=new DatabaseSync(path,{readOnly:true});
  try{console.log(JSON.stringify(measurePromptCache(db,studyId),null,2));}
  finally{db.close();}
}

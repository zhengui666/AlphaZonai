import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {DatabaseSync} from 'node:sqlite';
import type {Tx} from './store.ts';
import {researchInputs} from './research-context.ts';
import type {AgentPurpose} from './output-contract.ts';
import type {ModelChoice} from './model-settings.ts';
import type {Attempt} from './provider-timings.ts';
import type {TurnResult} from './codex/client.ts';

export function initializeModelLog(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_authorizations(
      owner_type TEXT,owner_id TEXT,connection TEXT,auth_ref TEXT NOT NULL,PRIMARY KEY(owner_type,owner_id,connection)
    );
    CREATE TABLE IF NOT EXISTS model_calls(
      id TEXT PRIMARY KEY,task_id TEXT NOT NULL,owner_type TEXT NOT NULL,owner_id TEXT NOT NULL,
      request_key TEXT NOT NULL,session_key TEXT NOT NULL,purpose TEXT NOT NULL,connection TEXT NOT NULL,model TEXT NOT NULL,
      request_json TEXT NOT NULL,status TEXT NOT NULL,replay_used INTEGER NOT NULL DEFAULT 0,rate_waits INTEGER NOT NULL DEFAULT 0,
      result TEXT,accepted_attempt_id TEXT,error_code TEXT,created_at INTEGER NOT NULL,completed_at INTEGER,
      UNIQUE(owner_type,owner_id,request_key)
    );
    CREATE TABLE IF NOT EXISTS model_attempts(
      id TEXT PRIMARY KEY,call_id TEXT NOT NULL REFERENCES model_calls(id),attempt_no INTEGER NOT NULL,
      thread_id TEXT NOT NULL,turn_id TEXT,status TEXT NOT NULL,timing_json TEXT NOT NULL,usage_json TEXT,
      UNIQUE(call_id,attempt_no)
    );
    CREATE TABLE IF NOT EXISTS model_sessions(
      id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,last_turn_id TEXT,total_json TEXT
    );
    CREATE TABLE IF NOT EXISTS model_tools(
      thread_id TEXT NOT NULL,turn_id TEXT NOT NULL,tool_call_id TEXT NOT NULL,
      call_id TEXT NOT NULL REFERENCES model_calls(id),query TEXT NOT NULL,output TEXT,
      PRIMARY KEY(thread_id,turn_id,tool_call_id)
    );
    CREATE INDEX IF NOT EXISTS model_tool_budget ON model_tools(call_id);
  `);
}
export type Request={
  taskId:string;ownerType:'run'|'strategy'|'study'|'review';ownerId:string;requestKey:string;sessionKey:string;
  purpose:AgentPurpose;runId?:string;
  model:ModelChoice;instructions:string;prompt:string;tools:string[];
};
export type Call={id:string;status:string;result?:string;errorCode?:string;replayUsed:number;rateWaits:number};
export function reserveCall(tx:Tx,request:Request,resume=false):Call&{created:boolean;request:Request}{
  const {taskId,ownerType,ownerId,requestKey,sessionKey,purpose,model}=request;
  const data=JSON.stringify(request);
  const prior=tx.db.prepare(`SELECT id,status,result,error_code as errorCode,request_json,replay_used as replayUsed,rate_waits as rateWaits
    FROM model_calls WHERE owner_type=? AND owner_id=? AND request_key=?`).get(ownerType,ownerId,requestKey);
  if(prior){
    // A resumed phase can render different text after an upgrade. Deliver the original turn.
    const saved:Request=JSON.parse(String(prior.request_json));
    if(prior.request_json!==data&&(!resume||!isDeepStrictEqual(
      {...saved,instructions:request.instructions,prompt:request.prompt},JSON.parse(data)
    )))throw Error('MODEL_INPUT_CHANGED');
    return {...prior as unknown as Call,created:false,request:saved};
  }
  const id=randomUUID();
  tx.db.prepare(`INSERT INTO model_calls(id,task_id,owner_type,owner_id,request_key,session_key,purpose,connection,model,request_json,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'ready',?)`).run(id,taskId,ownerType,ownerId,requestKey,sessionKey,purpose,model.connection,model.model,data,Date.now());
  return {id,status:'ready',created:true,replayUsed:0,rateWaits:0,request};
}

type Usage=NonNullable<TurnResult['usage']>;
export function deltaUsage(total:Usage,prior?:Usage):Usage|undefined{
  if(!prior)return total;
  const delta={...total};
  for(const key of Object.keys(delta) as (keyof Usage)[]){
    delta[key]-=prior[key];
    if(!Number.isSafeInteger(delta[key])||delta[key]<0)return;
  }
  return delta;
}
export type Session={threadId:string;lastTurnId?:string;total?:Usage};
export function readSession(tx:Tx,key:string):Session|undefined{
  const row=tx.db.prepare('SELECT * FROM model_sessions WHERE id=?').get(key);
  if(row)return {threadId:String(row.thread_id),lastTurnId:row.last_turn_id as string|undefined,
    total:row.total_json?JSON.parse(String(row.total_json)):undefined};
}
// Only reuse text from the most recent accepted turn in this exact role thread.
export function dispatchPrompt(tx:Tx,request:Request,threadId:string){
  const {requestKey,sessionKey,prompt,ownerId,ownerType,purpose}=request;
  const format=/^(.+):format:(\d+)$/.exec(requestKey);
  if(!format&&!['research','coder','reviewer'].includes(purpose))return prompt;
  const row=tx.db.prepare(`SELECT prior.request_json FROM model_sessions s
    JOIN model_calls prior ON prior.session_key=s.id
    JOIN model_attempts a ON prior.accepted_attempt_id=a.id AND a.thread_id=s.thread_id AND a.turn_id=s.last_turn_id
    WHERE s.id=? AND s.thread_id=? AND prior.owner_type=? AND prior.owner_id=? AND prior.purpose=?`)
    .get(sessionKey,threadId,ownerType,ownerId,purpose);
  if(!row)return prompt;
  const prior:Request=JSON.parse(String(row.request_json));
  if(!isDeepStrictEqual(prior.model,request.model)||prior.instructions!==request.instructions||
    !isDeepStrictEqual(prior.tools,request.tools))return prompt;
  if(format){
    const previous=Number(format[2])-1;
    if(prior.requestKey!==(previous?format[1]+':format:'+previous:format[1]))return prompt;
    const original=previous?tx.db.prepare(`SELECT json_extract(request_json,'$.prompt') AS prompt FROM model_calls
      WHERE owner_type=? AND owner_id=? AND session_key=? AND request_key=?`).get(ownerType,ownerId,sessionKey,format[1])?.prompt:prior.prompt;
    return typeof original==='string'&&prompt.startsWith(original)&&prompt.length>original.length
      ?prompt.slice(original.length).trimStart():prompt;
  }
  // Keep all new instructions, inputs, design, implementation and feedback on revisions.
  const marker='\n'+researchInputs+'\n';
  const end=prior.prompt.indexOf(marker)+1;
  return end&&prompt.startsWith(prior.prompt.slice(0,end))&&prompt.includes(marker)
    ?'Apply the same instructions to this revision.\n'+prompt.slice(end):prompt;
}
export type Dispatch={id:string;threadId:string;turnId?:string;timing:Attempt};
export function pendingDispatch(tx:Tx,callId:string):Dispatch|undefined{
  const row=tx.db.prepare("SELECT * FROM model_attempts WHERE call_id=? AND status='running'").get(callId);
  if(row)return {id:String(row.id),threadId:String(row.thread_id),turnId:row.turn_id as string|undefined,timing:JSON.parse(String(row.timing_json))};
}
export function beginDispatch(tx:Tx,callId:string,threadId:string,queueMs:number,now:number):Dispatch{
  const row=tx.db.prepare(`SELECT count(*) as attempts,sum(status='interrupted') as unknown FROM model_attempts WHERE call_id=?`).get(callId)!;
  const id=randomUUID(),replayCount=Number(row.unknown);
  const timing:Attempt={number:Number(row.attempts)+1,startedAt:now,status:'running',queueMs,replayCount,
    ...(replayCount&&{possibleDuplicateCharge:true})};
  tx.db.prepare("INSERT INTO model_attempts(id,call_id,attempt_no,thread_id,status,timing_json) VALUES(?,?,?,?,'running',?)")
    .run(id,callId,timing.number,threadId,JSON.stringify(timing));
  tx.db.prepare("UPDATE model_calls SET status='running',error_code=NULL WHERE id=?").run(callId);
  return {id,threadId,timing};
}
export function saveDispatch(tx:Tx,dispatch:Dispatch,usage?:Usage){
  const {timing,id,turnId}=dispatch;
  const {changes}=tx.db.prepare(`UPDATE model_attempts SET turn_id=?,status=?,timing_json=?,usage_json=? WHERE id=? AND status='running'`)
    .run(turnId??null,timing.status,JSON.stringify(timing),usage?JSON.stringify(usage):null,id);
  if(!changes)throw Error('STALE_MODEL_ATTEMPT');
}
export function accountDispatch(tx:Tx,key:string,attempt:Dispatch,total?:Usage){
  const previous=readSession(tx,key);
  // Forked histories and missing baselines cannot be attributed to this turn.
  const usage=total&&(!previous||previous.threadId===attempt.threadId&&previous.total)
    ?deltaUsage(total,previous?.total):undefined;
  saveDispatch(tx,attempt,usage);
  const baseline=total?JSON.stringify(total):null;
  if(attempt.timing.status==='succeeded'){
    tx.db.prepare('INSERT OR REPLACE INTO model_sessions VALUES(?,?,?,?)').run(key,attempt.threadId,attempt.turnId!,baseline);
  }else if(previous?.threadId===attempt.threadId&&attempt.turnId){
    // A failed turn can consume tokens without advancing the last accepted message.
    tx.db.prepare('UPDATE model_sessions SET total_json=? WHERE id=?').run(baseline,key);
  }
  return usage;
}
export function accept(tx:Tx,callId:string,key:string,attempt:Dispatch,result:TurnResult){
  attempt.turnId=result.turnId;
  attempt.timing.status='succeeded';
  const usage=accountDispatch(tx,key,attempt,result.usage);
  const {changes}=tx.db.prepare(`UPDATE model_calls SET status='completed',result=?,accepted_attempt_id=?,completed_at=?,error_code=?
    WHERE id=? AND status='running' AND accepted_attempt_id IS NULL`).run(result.text,attempt.id,Date.now(),
      result.replyKind==='conflict'?'MODEL_CONFLICT':null,callId);
  if(!changes)throw Error('STALE_MODEL_ATTEMPT');
  return usage;
}

const summary=`SELECT id,owner_type as ownerType,owner_id as ownerId,request_key as requestKey,purpose,connection,model,
  status,error_code as errorCode,created_at as createdAt,completed_at as completedAt FROM model_calls`;
export function listCalls(tx:Tx,runId?:string){
  return runId?tx.db.prepare(summary+" WHERE owner_type='run' AND owner_id=? ORDER BY created_at DESC").all(runId)
    :tx.db.prepare(summary+' ORDER BY created_at DESC').all();
}
export function showCall(tx:Tx,id:string){
  const row=tx.db.prepare(summary+' WHERE id=?').get(id);
  if(!row)return;
  const attempts=tx.db.prepare('SELECT * FROM model_attempts WHERE call_id=? ORDER BY attempt_no').all(id)
    .map(a=>({id:a.id,threadId:a.thread_id,turnId:a.turn_id,...JSON.parse(String(a.timing_json)),usage:a.usage_json?JSON.parse(String(a.usage_json)):null}));
  return {...row,ownerType:String(row.ownerType),ownerId:String(row.ownerId),attempts};
}
export async function resolveCall(tx:Tx,id:string,action:'retry'|'fail'){
  const row=tx.db.prepare("SELECT * FROM model_calls WHERE id=? AND status='blocked'").get(id);
  if(!row||!['retry','fail'].includes(action))throw Error('BAD_REQUEST');
  if(!tx.wake(String(row.task_id)))throw Error('MODEL_CALL_INACTIVE');
  const pending=pendingDispatch(tx,id);
  if(action==='fail'&&pending){
    pending.timing.status='interrupted';
    saveDispatch(tx,pending);
  }
  const status=action==='fail'?'failed':pending?'running':'retry';
  tx.db.prepare('UPDATE model_calls SET status=?,error_code=?,completed_at=? WHERE id=?')
    .run(status,action==='retry'?null:'MODEL_UNANSWERED',action==='retry'?null:Date.now(),id);
  const request:Request=JSON.parse(String(row.request_json));
  if(action==='retry'&&request.model.authRef){
    const {allowReauth}=await import('./model-routes.ts');
    await allowReauth(tx,request);
  }
  await updateOwner(tx,request);
}
export async function updateOwner(tx:Tx,request:Request,reason?:string){
  const {ownerType,ownerId,purpose}=request;
  const blocked=tx.db.prepare("SELECT id,error_code FROM model_calls WHERE owner_type=? AND owner_id=? AND status='blocked' ORDER BY created_at LIMIT 1").get(ownerType,ownerId);
  if(ownerType==='review'){
    const {Reviews}=await import('./review.ts');
    const review=(await tx.edit(Reviews)).reviews[ownerId];
    review.status=reason?'blocked':purpose==='review-question'?'answering':purpose==='review-diagnosis'?'diagnosing':'deciding';
    review.blockedCallId=blocked?String(blocked.id):undefined;
    if(reason)review.error=reason;
    else delete review.error;
    return;
  }
  const {editRun,indexRun,terminal}=await import('./run-state.ts');
  if(ownerType==='strategy'||ownerType==='study'){
    const item=ownerType==='strategy'?(await editRun(tx,request.runId??ownerId)).strategies![ownerId]:
      await tx.edit((await import('./studies.ts')).StudyRecord,ownerId,null);
    item.status=reason?'blocked':'generating';
    item.blockedCallId=blocked?String(blocked.id):undefined;
    if(reason)item.error=reason;
    else delete item.error;
    return;
  }
  const run=await editRun(tx,request.runId??ownerId);
  if(terminal(run.status))throw Error('MODEL_CALL_INACTIVE');
  if(blocked){
    run.status='blocked';
    run.blockedCallId=String(blocked.id);
    run.blockedReason=String(blocked.error_code);
  }else{
    run.status='running';
    delete run.blockedReason;
    delete run.blockedCallId;
  }
  await indexRun(tx,run);
}
export function modelUsage(tx:Tx){
  const models:Record<string,Partial<Usage>&{incomplete:boolean}>={};
  for(const {connection,model,usage_json} of tx.db.prepare('SELECT connection,model,usage_json FROM model_attempts JOIN model_calls ON model_calls.id=call_id').iterate()){
    const key=connection+'/'+model;
    const tally=models[key]??={incomplete:false};
    if(!usage_json){tally.incomplete=true;continue;}
    const usage:Usage=JSON.parse(String(usage_json));
    for(const field of Object.keys(usage) as (keyof Usage)[])tally[field]=(tally[field]??0)+usage[field];
  }
  return {models};
}

// Weight by reported input tokens. Missing provider usage is not a cache miss.
export function runUsage(tx:Tx,runId:string){
  const rows=tx.db.prepare(`SELECT purpose,connection,model,thread_id,usage_json,timing_json
    FROM model_calls c JOIN model_attempts a ON a.call_id=c.id
    WHERE owner_type='run' AND owner_id=? ORDER BY a.rowid`).iterate(runId);
  const threads=new Set<string>();
  const totals=()=>({attempts:0,missingUsage:0,withCache:0,inputTokens:0,cachedInputTokens:0,
    outputTokens:0,reasoningOutputTokens:0,retries:0,rateLimits:0,queueMs:0,durationMs:0,omittedPromptChars:0});
  const all=totals(),groups=new Map<string,ReturnType<typeof totals>>();
  for(const row of rows){
    const thread=String(row.thread_id);
    const key=[row.connection,row.model,row.purpose,threads.has(thread)?'followup':'first'].join('/');
    threads.add(thread);
    const group=groups.get(key)??totals();
    groups.set(key,group);
    const timing:Attempt=JSON.parse(String(row.timing_json));
    const usage:Usage|undefined=row.usage_json?JSON.parse(String(row.usage_json)):undefined;
    for(const item of [all,group]){
      item.attempts++;
      item.queueMs+=timing.queueMs;
      item.omittedPromptChars+=timing.omittedPromptChars??0;
      item.durationMs+=timing.durationMs??0;
      item.retries+=timing.retryCount??0;
      item.rateLimits+=timing.rateLimitCount??0;
      if(!usage){item.missingUsage++;continue;}
      if(usage.cachedInputTokens>0)item.withCache++;
      item.inputTokens+=usage.inputTokens;
      item.cachedInputTokens+=usage.cachedInputTokens;
      item.outputTokens+=usage.outputTokens;
      item.reasoningOutputTokens+=usage.reasoningOutputTokens;
    }
  }
  const report=(item:ReturnType<typeof totals>)=>({...item,uncachedInputTokens:item.inputTokens-item.cachedInputTokens,
    weightedHitRate:item.inputTokens?item.cachedInputTokens/item.inputTokens:null});
  return {threads:threads.size,...report(all),byRoleAndTurn:Object.fromEntries([...groups].map(([key,item])=>[key,report(item)]))};
}

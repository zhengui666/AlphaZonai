import {randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import type {DatabaseSync} from 'node:sqlite';
import type {Tx} from './store.ts';
import type {AgentPurpose} from './output-contract.ts';
import {effectiveRoute,type ModelChoice,type Connection} from './model-settings.ts';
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
    CREATE INDEX IF NOT EXISTS model_calls_task ON model_calls(task_id);
    CREATE TABLE IF NOT EXISTS model_attempts(
      id TEXT PRIMARY KEY,call_id TEXT NOT NULL REFERENCES model_calls(id),attempt_no INTEGER NOT NULL,
      thread_id TEXT NOT NULL,turn_id TEXT,status TEXT NOT NULL,timing_json TEXT NOT NULL,usage_json TEXT,
      UNIQUE(call_id,attempt_no)
    );
    CREATE TABLE IF NOT EXISTS model_route_context(
      session_key TEXT PRIMARY KEY,connection TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_route_blocks(
      connection TEXT NOT NULL,auth_ref TEXT NOT NULL,model TEXT NOT NULL,until_ms INTEGER NOT NULL,reason TEXT NOT NULL,
      PRIMARY KEY(connection,auth_ref,model)
    );
    CREATE TABLE IF NOT EXISTS model_sessions(
      id TEXT PRIMARY KEY,thread_id TEXT NOT NULL,last_turn_id TEXT,total_json TEXT
    );
  `);
}
export type Request={
  taskId:string;ownerType:'study'|'review'|'translation';ownerId:string;requestKey:string;sessionKey:string;
  purpose:AgentPurpose;
  model:ModelChoice;instructions:string;prompt:string;continuation?:string[];tools:string[];
};
export type Call={id:string;request:Request;status:string;result?:string;errorCode?:string;replayUsed:number;rateWaits:number;route?:Connection};
export function reserveCall(tx:Tx,request:Request,resume=false):Call{
  const {taskId,ownerType,ownerId,requestKey,sessionKey,purpose,model}=request;
  const data=JSON.stringify(request);
  const prior=tx.db.prepare(`SELECT id,status,result,connection as route,error_code as errorCode,request_json,replay_used as replayUsed,rate_waits as rateWaits
    FROM model_calls WHERE owner_type=? AND owner_id=? AND request_key=?`).get(ownerType,ownerId,requestKey);
  if(prior){
    // A resumed phase can render different text after an upgrade. Deliver the original turn.
    const saved:Request=JSON.parse(String(prior.request_json));
    if(prior.request_json!==data&&(!resume||!isDeepStrictEqual(
      {...saved,sessionKey,instructions:request.instructions,prompt:request.prompt,
        ...(request.continuation&&{continuation:request.continuation})},JSON.parse(data)
    )))throw Error('MODEL_INPUT_CHANGED');
    return {...prior as unknown as Call,request:saved};
  }
  const id=randomUUID();
  tx.db.prepare(`INSERT INTO model_calls(id,task_id,owner_type,owner_id,request_key,session_key,purpose,connection,model,request_json,status,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'ready',?)`).run(id,taskId,ownerType,ownerId,requestKey,sessionKey,purpose,model.connection,model.model,data,Date.now());
  return {id,status:'ready',replayUsed:0,rateWaits:0,request};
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
export function setCallRoute(tx:Tx,callId:string,model:ModelChoice){
  if(pendingDispatch(tx,callId))throw Error('MODEL_OUTCOME_UNKNOWN');
  tx.db.prepare("UPDATE model_calls SET connection=?,model=?,status='ready',error_code=NULL WHERE id=?")
    .run(model.connection,model.model,callId);
}
export function routeBlockUntil(tx:Tx,model:ModelChoice,now:number){
  const row=tx.db.prepare(`SELECT max(until_ms) until_ms FROM model_route_blocks WHERE connection=? AND auth_ref=? AND (model=? OR model='*')`)
    .get(model.connection,model.authRef??'',model.model);
  return Math.max(0,Number(row?.until_ms??0)-now);
}
export function blockRoute(tx:Tx,model:ModelChoice,until:number,reason:string){
  tx.db.prepare(`INSERT INTO model_route_blocks VALUES(?,?,?,?,?) ON CONFLICT(connection,auth_ref,model)
    DO UPDATE SET until_ms=max(until_ms,excluded.until_ms),reason=excluded.reason`)
    .run(model.connection,model.authRef??'',reason==='MODEL_QUOTA'&&model.connection!=='chatgpt'?'*':model.model,until,reason);
}
export function routeContext(tx:Tx,key:string){
  return tx.db.prepare('SELECT connection FROM model_route_context WHERE session_key=?').get(key)?.connection;
}
export function recordRouteContext(tx:Tx,key:string,connection:Connection){
  tx.db.prepare('INSERT OR REPLACE INTO model_route_context VALUES(?,?)').run(key,connection);
}
export type Dispatch={id:string;threadId:string;turnId?:string;timing:Attempt};
export function pendingDispatch(tx:Tx,callId:string):Dispatch|undefined{
  const row=tx.db.prepare("SELECT * FROM model_attempts WHERE call_id=? AND status='running'").get(callId);
  if(row)return {id:String(row.id),threadId:String(row.thread_id),turnId:row.turn_id as string|undefined,timing:JSON.parse(String(row.timing_json))};
}
export function dispatchKey(tx:Tx,call:Call,recover:boolean){
  // A pending attempt belongs to the account that sent it, even after a new login.
  if(recover)return String(tx.db.prepare('SELECT session_key FROM model_calls WHERE id=?').get(call.id)!.session_key);
  const {sessionKey,model,ownerType,ownerId}=call.request;
  const route=call.request.model.routing||model.connection.startsWith('provider:')?sessionKey+':route:'+model.connection:sessionKey;
  if(!model.authRef||(!call.request.continuation&&!model.connection.startsWith('provider:')&&!model.routing))return route;
  const ref=tx.db.prepare('SELECT auth_ref FROM model_authorizations WHERE owner_type=? AND owner_id=? AND connection=?')
    .get(ownerType,ownerId,model.connection)?.auth_ref;
  return route+':'+(ref??model.authRef);
}
export function beginDispatch(tx:Tx,callId:string,threadId:string,queueMs:number,now:number,key?:string,model?:ModelChoice):Dispatch{
  const row=tx.db.prepare(`SELECT count(*) as attempts,sum(status='interrupted') as unknown FROM model_attempts WHERE call_id=?`).get(callId)!;
  const id=randomUUID(),replayCount=Number(row.unknown);
  const timing:Attempt={number:Number(row.attempts)+1,startedAt:now,status:'running',queueMs,replayCount,
    ...(replayCount&&{possibleDuplicateCharge:true}),...(model&&{connection:model.connection,model:model.model})};
  tx.db.prepare("INSERT INTO model_attempts(id,call_id,attempt_no,thread_id,status,timing_json) VALUES(?,?,?,?,'running',?)")
    .run(id,callId,timing.number,threadId,JSON.stringify(timing));
  tx.db.prepare("UPDATE model_calls SET status='running',error_code=NULL,session_key=coalesce(?,session_key) WHERE id=?")
    .run(key??null,callId);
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
  status,error_code as errorCode,created_at as createdAt,completed_at as completedAt FROM model_calls
  WHERE owner_type IN ('study','review','translation')`;
export function listCalls(tx:Tx){
  return tx.db.prepare(summary+' ORDER BY created_at DESC').all();
}
export function showCall(tx:Tx,id:string){
  const row=tx.db.prepare(summary+' AND id=?').get(id);
  if(!row)return;
  const attempts=tx.db.prepare('SELECT * FROM model_attempts WHERE call_id=? ORDER BY attempt_no').all(id)
    .map(a=>({id:a.id,threadId:a.thread_id,turnId:a.turn_id,...JSON.parse(String(a.timing_json)),usage:a.usage_json?JSON.parse(String(a.usage_json)):null}));
  return {...row,ownerType:String(row.ownerType),ownerId:String(row.ownerId),attempts};
}
export async function resolveCall(tx:Tx,id:string,action:'retry'|'fail'){
  const row=tx.db.prepare("SELECT * FROM model_calls WHERE id=? AND owner_type IN ('study','review') AND status='blocked'").get(id);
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
    request.model=effectiveRoute(request.model,row.connection as Connection);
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
  const {StudyRecord}=await import('./studies.ts');
  const factor=await tx.edit(StudyRecord,ownerId,null);
  const progress={status:reason?'blocked' as const:'generating' as const,
    blockedCallId:blocked?String(blocked.id):undefined,error:reason};
  Object.assign(factor,progress);
  if(factor.researchId){
    const branch=await tx.edit(StudyRecord,factor.researchId,null);
    Object.assign(branch,progress);
    if(branch.search||branch.researchId){
      const parent=branch.search?branch:await tx.edit(StudyRecord,branch.researchId!,null);
      const other=tx.db.prepare(`SELECT c.id,c.error_code FROM model_calls c JOIN jobs j ON c.task_id=j.id
        WHERE j.root_id=? AND c.status='blocked' ORDER BY c.created_at LIMIT 1`).get(parent.task!);
      Object.assign(parent,other?{status:'blocked',error:other.error_code,blockedCallId:other.id}:
        {status:'generating',error:undefined,blockedCallId:undefined});
    }
  }
}
export function modelUsage(tx:Tx){
  const models:Record<string,Partial<Usage>&{incomplete:boolean;recorded:number;missing:number;pending:number}>={};
  for(const {connection,model,usage_json,status} of tx.db.prepare(`SELECT coalesce(json_extract(timing_json,'$.connection'),connection) connection,coalesce(json_extract(timing_json,'$.model'),model) model,usage_json,model_attempts.status FROM model_attempts JOIN model_calls ON model_calls.id=call_id`).iterate()){
    const key=connection+'/'+model;
    const tally=models[key]??={incomplete:false,recorded:0,missing:0,pending:0};
    if(status==='running'){tally.pending++;continue;}
    if(!usage_json){tally.incomplete=true;tally.missing++;continue;}
    tally.recorded++;
    const usage:Usage=JSON.parse(String(usage_json));
    if(usage.cachedInputTokens===undefined)tally.incomplete=true;
    for(const field of Object.keys(usage) as (keyof Usage)[])tally[field]=(tally[field]??0)+usage[field];
  }
  return {models};
}

// A research task owns its generations and replays. Count actual attempts, including retries.
export function studyUsage(tx:Tx,task:string){
  return tx.db.prepare(`
    SELECT purpose,coalesce(json_extract(timing_json,'$.model'),c.model) model,coalesce(json_extract(timing_json,'$.connection'),c.connection) connection,count(*) attempts,
      count(json_extract(usage_json,'$.cachedInputTokens')) measured,
      sum(CASE WHEN json_extract(usage_json,'$.cachedInputTokens') IS NOT NULL THEN json_extract(usage_json,'$.inputTokens') ELSE 0 END) measuredInputTokens,
      sum(coalesce(json_extract(usage_json,'$.cachedInputTokens'),0)>0) hits,
      count(json_extract(usage_json,'$.totalTokens')) recorded,
      count(json_extract(timing_json,'$.durationMs')) timed,
      sum(coalesce(json_extract(usage_json,'$.totalTokens'),0)) totalTokens,
      sum(coalesce(json_extract(usage_json,'$.inputTokens'),0)) inputTokens,
      sum(coalesce(json_extract(usage_json,'$.outputTokens'),0)) outputTokens,
      sum(coalesce(json_extract(usage_json,'$.cachedInputTokens'),0)) cachedInputTokens,
      sum(coalesce(json_extract(timing_json,'$.durationMs'),0)) durationMs,
      sum(a.status='running') pending,sum(a.status!='running' AND usage_json IS NULL) missing
    FROM model_calls c JOIN model_attempts a ON a.call_id=c.id
    WHERE (task_id=? OR task_id IN (SELECT id FROM jobs WHERE root_id=?)) AND owner_type='study' GROUP BY purpose,coalesce(json_extract(timing_json,'$.model'),c.model),coalesce(json_extract(timing_json,'$.connection'),c.connection) ORDER BY min(c.rowid)
  `).all(task,task);
}

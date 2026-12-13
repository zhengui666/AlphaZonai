import {TurnError,type Client,type Connection,type TurnResult} from './codex/client.ts';
import {authReady} from './model-routes.ts';
import {concurrency} from './model-settings.ts';
import {accept,accountDispatch,beginDispatch,dispatchPrompt,pendingDispatch,readSession,saveDispatch,updateOwner,type Call,type Dispatch,type Request} from './model-log.ts';
import {TurnQueue,type ResearchCallTarget} from './provider-timings.ts';
import {searchTools,dispatchSearch} from './research-tools.ts';
import {editRun} from './run-state.ts';
import {WorkflowError,type AgentApi} from './agent.ts';
import type {Context,Tx} from './store.ts';

type Transport=Pick<Client,'createThread'|'forkThread'|'resumeThread'|'execute'|'reconcile'|'unsubscribe'>;
export type Connect=(connection:Connection)=>Promise<Transport>;
const queues={chatgpt:new TurnQueue(),'api-key':new TurnQueue()};
const researchBase='You are an AlphaZonai factor research agent. Complete your assigned role using the supplied context and available tools. Return only the requested JSON object.';

function classify(error:unknown){
  const code=error instanceof TurnError?error.code:'';
  const detail=code+' '+(error instanceof Error?error.message:'');
  if(/unauthorized|authenticat|login required|invalid api key|401/i.test(detail))return 'MODEL_AUTH_REQUIRED';
  if(/usageLimitExceeded|spendLimitExceeded|quota|credits exhausted/i.test(detail))return 'MODEL_QUOTA';
  if(/rateLimit|rate limit|429/i.test(detail))return 'MODEL_RATE_LIMIT';
  if(/sandbox|bubblewrap|bwrap/i.test(detail))return 'SANDBOX_UNAVAILABLE';
  if(/modelNotFound|model.*not found/i.test(detail))return 'MODEL_UNKNOWN';
  if(code==='inProgress')return 'MODEL_IN_PROGRESS';
  if(/httpConnection|responseStream|responseTooManyFailedAttempts|serverOverloaded/i.test(code))return 'MODEL_TRANSPORT';
  return code?'MODEL_UNANSWERED':'MODEL_OUTCOME_UNKNOWN';
}
function retryDelay(error:unknown){
  const hint=error instanceof Error?error.message.toLowerCase().match(/(?:retry[- ]after:?|try again in)\s*(\d+(?:\.\d+)?)\s*(ms|s|m)?/):null;
  return hint?Math.max(1000,Number(hint[1])*(hint[2]==='m'?60_000:hint[2]==='ms'?1:1000)):undefined;
}
export async function performTurn(connect:Connect,api:AgentApi,ctx:Context,
  call:Call,request:Request,contract:{schema:object;decode:(answer:string)=>string},target?:ResearchCallTarget):Promise<string>{
  const {model,sessionKey,requestKey,instructions}=request;
  const {transaction,signal,now}=api;
  const tools=searchTools(request.tools).map(({name,description,inputSchema})=>({name,description,inputSchema}));
  const queue=queues[model.connection];
  function limited(error:unknown,attempt?:Dispatch,retrying=false){
    const hint=retryDelay(error),delay=hint??60_000;
    queue.rateLimited(delay,retrying&&hint===undefined?attempt?.id:undefined);
    if(attempt){
      const {timing}=attempt;
      timing.rateLimitCount=(timing.rateLimitCount??0)+1;
      timing.retryAfterMs=delay;
    }
    return delay;
  }
  async function progress(tx:Tx,attempt:Dispatch,usage?:boolean){
    if(!target)return;
    const run=await editRun(tx,target.runId);
    if(run.current!==target.generation||!run.progress)return;
    const {timing}=attempt;
    const calls=run.progress.modelCalls??={};
    const record=calls[requestKey]??={id:requestKey,...(target.candidateId&&{candidateId:target.candidateId}),attempts:[]};
    if(!record.attempts[timing.number-1]){
      run.modelAttempts=(run.modelAttempts??0)+1;
      if(timing.possibleDuplicateCharge)run.possibleDuplicateCharges=(run.possibleDuplicateCharges??0)+1;
    }
    if(usage!==undefined)run.usageComplete=(run.usageComplete??true)&&usage;
    record.attempts[timing.number-1]={...timing};
  }
  async function dispatch(transport:Transport,attempt:Dispatch,prompt:string){
    const {threadId,id:attemptId,timing}=attempt;
    return transport.execute({threadId,attemptId,prompt,...model,outputSchema:contract.schema,decode:contract.decode,
      onRetry:error=>{
        timing.retryCount=(timing.retryCount??0)+1;
        if(classify(error)==='MODEL_RATE_LIMIT')limited(error,attempt,true);
      },
      onTurn:turnId=>transaction(tx=>{
        attempt.turnId=turnId;
        timing.dispatchMs=now()-timing.startedAt;
        saveDispatch(tx,attempt);
      }),
      ...(tools.length&&{tool:async(name:string,args:unknown,callId:string,turnId:string)=>{
        const start=now();
        try{return await dispatchSearch({commit:transaction,snapshot:api.snapshot},ctx,sessionKey,attemptId,threadId,turnId,callId,name,args);}
        finally{timing.toolMs=(timing.toolMs??0)+now()-start;}
      }}),
    },signal);
  }
  for(;;){
    let release:(()=>void)|undefined;
    try{
      signal.throwIfAborted();
      let attempt=await transaction(tx=>pendingDispatch(tx,call.id));
      const queued=now();
      if(!attempt)release=await queue.acquire(request.ownerId,concurrency(model.connection),signal);
      const queueMs=now()-queued;
      signal.throwIfAborted();
      let transport:Transport|undefined,threadId=attempt?.threadId;
      let result:TurnResult|null=null,failure:unknown;
      let recover=!!attempt;
      try{
        if(model.authRef&&!await transaction(tx=>authReady(tx,request)))throw new TurnError('unauthorized');
        transport=await connect(model.connection);
        if(!attempt){
          const session=await transaction(tx=>readSession(tx,sessionKey));
          if(session?.lastTurnId&&(call.replayUsed||call.status==='retry')){
            threadId=await transport.forkThread(session.threadId,session.lastTurnId);
          }else if(session){
            threadId=session.threadId;
            await transport.resumeThread(threadId);
          }else threadId=await transport.createThread({model:model.model,instructions,tools,
            baseInstructions:request.ownerType==='run'?researchBase:undefined});
          signal.throwIfAborted();
          const nextThread=threadId;
          const next=await transaction(async tx=>{
            if(model.authRef&&!authReady(tx,request))throw new TurnError('unauthorized');
            const dispatch=beginDispatch(tx,call.id,nextThread,queueMs,now());
            const prompt=session?.threadId===nextThread?dispatchPrompt(tx,request,nextThread):request.prompt;
            dispatch.timing.promptChars=prompt.length;
            if(prompt.length<request.prompt.length)dispatch.timing.omittedPromptChars=request.prompt.length-prompt.length;
            await progress(tx,dispatch);
            return {dispatch,prompt};
          });
          attempt=next.dispatch;
          try{result=await dispatch(transport,attempt,next.prompt);}
          catch(error){
            signal.throwIfAborted();
            if(classify(error)!=='MODEL_OUTCOME_UNKNOWN')throw error;
            recover=true;
          }
        }
        if(recover){
          const start=now();
          transport=await connect(model.connection);
          try{result=await transport.reconcile(attempt.threadId,attempt.id,attempt.turnId,contract.decode);}
          finally{attempt.timing.recoveryMs=now()-start;}
        }
      }catch(error){
        signal.throwIfAborted();
        failure=error;
      }finally{
        if(threadId&&transport)void transport.unsubscribe(threadId).catch(()=>{});
      }
      signal.throwIfAborted();
      if(result&&attempt){
        const {retryCount,firstEventMs,firstTextMs,replyKind}=result;
        if(!recover)queue.completed(retryCount===0,attempt.id);
        if(replyKind==='conflict')call.errorCode='MODEL_CONFLICT';
        const complete=attempt,answer=result;
        Object.assign(complete.timing,{retryCount,firstEventMs,firstTextMs,replyKind,durationMs:now()-complete.timing.startedAt});
        await transaction(tx=>progress(tx,complete,!!accept(tx,call.id,sessionKey,complete,answer)));
        return result.text;
      }
      const code=classify(failure);
      const delay=code==='MODEL_RATE_LIMIT'?limited(failure,attempt):1000*2**call.rateWaits;
      if(release)queue.completed(false);
      if(code==='MODEL_IN_PROGRESS')return api.suspend(()=>{},now()+2000);
      const ambiguous=!!attempt&&code==='MODEL_OUTCOME_UNKNOWN';
      const replay=ambiguous&&!call.replayUsed;
      const transient=code==='MODEL_RATE_LIMIT'||code==='MODEL_TRANSPORT';
      const wait=transient&&call.rateWaits<3;
      const block=(!replay&&ambiguous)||code==='MODEL_AUTH_REQUIRED'||code==='MODEL_QUOTA'||(transient&&!wait);
      const reason=!attempt&&code==='MODEL_OUTCOME_UNKNOWN'?'MODEL_UNANSWERED':code;
      const finish=async(tx:Tx)=>{
        // An account change during recovery leaves the existing send pending for history reconciliation.
        if(attempt&&!(recover&&code==='MODEL_AUTH_REQUIRED')){
          Object.assign(attempt.timing,{status:ambiguous?'interrupted':'failed',reason,durationMs:now()-attempt.timing.startedAt});
          const usage=accountDispatch(tx,sessionKey,attempt,failure instanceof TurnError?failure.usage:undefined);
          await progress(tx,attempt,!!usage);
        }
        const status=block?'blocked':wait?'waiting':replay?'retry':'failed';
        tx.db.prepare(`UPDATE model_calls SET status=?,error_code=?,replay_used=?,rate_waits=?,completed_at=? WHERE id=?`)
          .run(status,reason,replay?1:call.replayUsed,call.rateWaits+Number(wait),status==='failed'?now():null,call.id);
        if(block)await updateOwner(tx,request,reason);
      };
      if(block||wait)return api.suspend(finish,wait?now()+delay:undefined);
      await transaction(finish);
      if(!replay)throw new WorkflowError(reason);
      call.replayUsed=1;
    }finally{release?.();}
  }
}

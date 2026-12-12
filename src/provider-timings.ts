import {LiveDoc,ProviderDoc,type TaskRuntime,type LiveState,type ConversationId,type HookApi} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';
import type {Api,AssistantMessage} from '@earendil-works/pi-ai';
import type {Provider} from '@earendil-works/pi-ai/models';
import {retryDelayMs} from '@earendil-works/pi-ai/utils/retry';

export type ResearchCallTarget={runId:string;generation:number;candidateId?:string};
type Reason='overload'|'stream_interrupted'|'provider_error';
type Attempt={
  number:number;durableAttempt?:number;startedAt:number;status:'running'|'succeeded'|'failed'|'interrupted';
  durationMs?:number;firstResponseMs?:number;backoffMs?:number;retryGapMs?:number;reason?:Reason;httpStatus?:number;
};
export type ResearchCall={id:string;candidateId?:string;attempts:Attempt[]};
type Edit=(change:(call:ResearchCall)=>void)=>Promise<void>;
type Recorder={
  start:(number:number)=>Promise<void>;
  firstEvent:()=>Promise<void>;
  httpRetry:()=>Promise<void>;
  httpError:(status?:number)=>Promise<void>;
  finish:(message:AssistantMessage,durableAttempt?:number)=>Promise<void>;
};
// Pi's provider identity is stable across restart and unique per conversation, including forks.
const recording=new Map<string,Recorder>();

function reason(error:string):Reason {
  if(/overload|server is busy/i.test(error))return 'overload';
  if(/stream.*(?:interrupt|disconnect|ended|closed)|(?:disconnect|closed).*stream|connection.*(?:lost|closed|reset)/i.test(error))return 'stream_interrupted';
  return 'provider_error';
}

function interrupted(attempt:Attempt|undefined){
  // A host may have been offline for hours. The time of the interruption is unknown.
  if(attempt?.status==='running')attempt.status='interrupted';
}

export function interruptResearchCalls(calls:Record<string,ResearchCall>|undefined,candidateId?:string){
  for(const call of Object.values(calls??{})){
    if(candidateId===undefined||call.candidateId===candidateId)interrupted(call.attempts.at(-1));
  }
}

// A child conversation can finish on reopen before its parent reattaches. Pi's immutable answer is evidence
// for that result. It cannot supply missing HTTP attempts, provider events or a duration it didn't measure.
export function settleResearchCall(call:ResearchCall,answer:AssistantMessage|undefined,settlement?:string){
  const last=call.attempts.at(-1);
  if(answer){
    if(last?.status==='succeeded')return;
    interrupted(last);
    call.attempts.push({number:call.attempts.length+1,startedAt:answer.timestamp,status:'succeeded',
      ...(answer.durationMs!==undefined&&{durationMs:answer.durationMs})});
  }else if(last?.status==='running'){
    if(settlement==='model_error')last.status='failed';
    else interrupted(last);
  }
}

export async function recordResearchCall(api:Pick<TaskRuntime<unknown,unknown,unknown,object>,"signal"|"watchDoc"|"report"|"settings"|"now">,ctx:Context,cid:ConversationId,session:string,write:Edit){
  const edit:Edit=async change=>{
    try{await write(change);}catch(error){if(!api.signal.aborted)api.report(error);}
  };
  const now=()=>api.now();
  const elapsed=(start:number,end:number)=>Math.max(0,end-start);
  function start(call:ResearchCall,durableAttempt:number|undefined,startedAt:number){
    call.attempts.push({number:call.attempts.length+1,...(durableAttempt!==undefined&&{durableAttempt}),startedAt,status:'running'});
  }
  const recorder:Recorder={
    start:async durableAttempt=>{
      const at=now();
      await edit(call=>{
        const last=call.attempts.at(-1);
        interrupted(last);
        start(call,durableAttempt,at);
      });
    },
    firstEvent:async()=>{
      const at=now();
      await edit(call=>{
        const attempt=call.attempts.at(-1);
        if(attempt?.status==='running')attempt.firstResponseMs??=elapsed(attempt.startedAt,at);
      });
    },
    httpRetry:async()=>{
      const at=now();
      await edit(call=>{
        const last=call.attempts.at(-1);
        if(!last)return;
        if(last.durationMs!==undefined)last.retryGapMs=elapsed(last.startedAt+last.durationMs,at);
        interrupted(last);
        start(call,last.durableAttempt,at);
      });
    },
    httpError:async status=>{
      const at=now();
      await edit(call=>{
        const last=call.attempts.at(-1);
        if(last?.status!=='running')return;
        last.status='failed';
        last.durationMs=elapsed(last.startedAt,at);
        last.reason='provider_error';
        if(status!==undefined)last.httpStatus=status;
      });
    },
    finish:async(message,durableAttempt)=>{
      const at=now();
      await edit(call=>{
        let last=call.attempts.at(-1);
        if(!last||last.status==='interrupted'||(durableAttempt!==undefined&&last.durableAttempt!==durableAttempt)){
          interrupted(last);
          start(call,durableAttempt,message.timestamp);
          last=call.attempts.at(-1)!;
        }
        if(last.status==='running'){
          last.status=message.stopReason==='error'?'failed':message.stopReason==='aborted'?'interrupted':'succeeded';
          last.durationMs=elapsed(last.startedAt,at);
        }
        if(last.status!=='succeeded')last.reason=reason(message.errorMessage??'');
      });
    }
  };
  const watch=await api.watchDoc(LiveDoc,cid,ctx);
  recording.set(session,recorder);
  let lastDeadline:number|undefined;
  const observeRetry=async(live:LiveState)=>{
    const generation=live?.generation, deadline=generation?.retry?.at;
    if(typeof deadline!=='number'||lastDeadline===deadline)return;
    lastDeadline=deadline;
    await edit(call=>{
      const attempt=call.attempts.at(-1);
      if(!attempt||!generation||attempt.durableAttempt!==generation.attempt)return;
      interrupted(attempt);
      // This deadline is Pi's actual retry checkpoint. A late scheduler wake or restart is not extra backoff.
      attempt.backoffMs=retryDelayMs(api.settings.retry,generation.attempt);
    });
  };
  if(watch){
    await observeRetry(watch.value);
    watch.start(async change=>{if(change.kind==='value')await observeRetry(change.value);});
  }
  return async()=>{
    if(recording.get(session)===recorder)recording.delete(session);
    await watch?.stop();
  };
}

async function currentRecorder(api:HookApi,ctx:Context){
  if(!recording.size)return;
  const provider=await api.snapshot(ProviderDoc,api.conversationId,ctx);
  return provider&&recording.get(provider.sessionId);
}
export const researchAttemptHooks={
  beforeRequest:async(_request:unknown,api:HookApi,ctx:Context):Promise<undefined>=>{
    const recorder=await currentRecorder(api,ctx);
    if(recorder){
      const live=await api.snapshot(LiveDoc,api.conversationId,ctx);
      if(live?.generation)await recorder.start(live.generation.attempt);
    }
  },
  afterResponse:async(message:AssistantMessage,api:HookApi,ctx:Context):Promise<undefined>=>{
    const recorder=await currentRecorder(api,ctx);
    if(recorder){
      const live=await api.snapshot(LiveDoc,api.conversationId,ctx);
      await recorder.finish(message,live?.generation?.attempt);
    }
  },
};

// These Pi adapters expose the underlying fetch and parsed stream-event callbacks. Preserve their transport,
// Retry-After handling, retry limits and stream. Only the first event time and failed HTTP status are recorded.
export function observeResearchProvider<A extends Api>(provider:Provider<A>):Provider<A>{
  return {...provider,streamSimple(model,context,options){
    const recorder=options?.sessionId&&recording.get(options.sessionId);
    if(!recorder)return provider.streamSimple(model,context,options);
    let sent=false,first=true;
    const send=options.fetch??globalThis.fetch;
    return provider.streamSimple(model,context,{...options,
      fetch:async(input,init)=>{
        if(sent)await recorder.httpRetry();
        sent=true;
        first=true;
        let response;
        try{response=await send(input,init);}
        catch(error){if(!options.signal?.aborted)await recorder.httpError();throw error;}
        if(!response.ok)await recorder.httpError(response.status);
        return response;
      },
      onProviderStreamEvent:async(event,source)=>{
        if(first){first=false;await recorder.firstEvent();}
        await options.onProviderStreamEvent?.(event,source);
      }
    });
  }};
}

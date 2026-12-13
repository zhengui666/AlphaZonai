export type ResearchCallTarget={runId:string;generation:number;candidateId?:string};
export type Attempt={
  number:number;startedAt:number;status:'running'|'succeeded'|'failed'|'interrupted';
  rateLimitCount?:number;retryAfterMs?:number;promptChars?:number;omittedPromptChars?:number;replyKind?:'multiple'|'conflict'|'invalid'|'empty';
  queueMs:number;dispatchMs?:number;firstEventMs?:number;firstTextMs?:number;durationMs?:number;
  recoveryMs?:number;toolMs?:number;retryCount?:number;replayCount:number;possibleDuplicateCharge?:boolean;reason?:string;
};
export type ResearchCall={id:string;candidateId?:string;attempts:Attempt[]};

export function interruptResearchCalls(calls:Record<string,ResearchCall>|undefined,candidateId?:string){
  for(const call of Object.values(calls??{})){
    if(candidateId!==undefined&&call.candidateId!==candidateId)continue;
    const last=call.attempts.at(-1);
    if(last?.status==='running')last.status='interrupted';
  }
}

// Rotate owners at slot release so a large fan-out cannot monopolize the next batch.
type Waiter={grant:()=>void;cancel:()=>void};
export class TurnQueue {
  active=0;
  pending=new Map<string,Set<Waiter>>();
  private ceiling=2;
  private limit=2;
  private clean=0;
  private pauses=new Map<string,number>();
  private timer?:NodeJS.Timeout;

  private get pausedUntil(){return Math.max(0,...this.pauses.values());}
  rateLimited(delayMs:number,nativeRetry=''){
    const now=Date.now();
    if(this.pausedUntil<=now)this.limit=Math.max(1,Math.floor(this.limit/2));
    this.clean=0;
    for(const [id,end] of this.pauses)if(end<=now)this.pauses.delete(id);
    this.pauses.set(nativeRetry,Math.max(this.pauses.get(nativeRetry)??0,now+delayMs));
  }
  completed(clean:boolean,succeededAttempt?:string){
    // A successful native retry can release only its own estimated cooldown.
    if(succeededAttempt&&this.pauses.delete(succeededAttempt)){
      clearTimeout(this.timer);
      this.timer=undefined;
      this.drain();
    }
    if(!clean||Date.now()<this.pausedUntil){this.clean=0;return;}
    if(++this.clean===10){
      this.limit=Math.min(this.limit+1,this.ceiling);
      this.clean=0;
      this.drain();
    }
  }
  private drain(){
    while(this.pending.size&&this.active<this.limit){
      const delay=this.pausedUntil-Date.now();
      if(delay>0){
        this.timer??=setTimeout(()=>{this.timer=undefined;this.drain();},delay);
        return;
      }
      const [key,queue]=this.pending.entries().next().value!;
      const waiter=queue.values().next().value!;
      this.pending.delete(key);
      queue.delete(waiter);
      if(queue.size)this.pending.set(key,queue);
      this.active++;
      waiter.grant();
    }
  }
  async acquire(owner:string,limit:number,signal:AbortSignal){
    signal.throwIfAborted();
    this.ceiling=limit;
    this.limit=Math.min(this.limit,limit);
    await new Promise<void>((resolve,reject)=>{
      const queue=this.pending.get(owner)??new Set<Waiter>();
      this.pending.set(owner,queue);
      const waiter:Waiter={
        grant:()=>{signal.removeEventListener('abort',waiter.cancel);resolve();},
        cancel:()=>{
          queue.delete(waiter);
          if(!queue.size)this.pending.delete(owner);
          if(!this.pending.size){clearTimeout(this.timer);this.timer=undefined;}
          reject(signal.reason);
        },
      };
      queue.add(waiter);
      signal.addEventListener('abort',waiter.cancel,{once:true});
      this.drain();
    });
    return ()=>{this.active--;this.drain();};
  }
}

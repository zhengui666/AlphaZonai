export type ResearchCallTarget={runId:string;generation:number;candidateId?:string};
export type Attempt={
  number:number;startedAt:number;status:'running'|'succeeded'|'failed'|'interrupted';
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
  async acquire(owner:string,limit:number,signal:AbortSignal){
    signal.throwIfAborted();
    if(this.active<limit)this.active++;
    else await new Promise<void>((resolve,reject)=>{
      const queue=this.pending.get(owner)??new Set<Waiter>();
      this.pending.set(owner,queue);
      const waiter:Waiter={
        grant:()=>{signal.removeEventListener('abort',waiter.cancel);resolve();},
        cancel:()=>{queue.delete(waiter);if(!queue.size)this.pending.delete(owner);reject(signal.reason);},
      };
      queue.add(waiter);
      signal.addEventListener('abort',waiter.cancel,{once:true});
    });
    return ()=>{
      const next=this.pending.entries().next().value;
      if(!next){this.active--;return;}
      const [key,queue]=next,waiter=queue.values().next().value!;
      this.pending.delete(key);
      queue.delete(waiter);
      if(queue.size)this.pending.set(key,queue);
      waiter.grant();
    };
  }
}

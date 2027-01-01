import {isDeepStrictEqual} from 'node:util';
import {startCodex,type Connection} from './process.ts';
import {Rpc,RpcError} from './rpc.ts';
import type {TokenUsageBreakdown} from './TokenUsageBreakdown.ts';
export type {Connection};

export type TurnResult={turnId:string;text:string;usage?:TokenUsageBreakdown;retryCount:number;contextRemaining?:number;
  firstTextMs?:number;firstEventMs?:number;replyKind?:'multiple'|'conflict'|'invalid'|'empty'};
export type ThreadRequest={model:string;instructions:string;baseInstructions?:string};
export type TurnRequest={threadId:string;attemptId:string;prompt:string;model:string;effort:string;
  serviceTier?:string|null;outputSchema?:object;onTurn:(turnId:string)=>void|Promise<void>;
  decode?:(answer:string)=>string;onRetry?:(error:TurnError)=>void};
type Item={type:string;id:string;clientId?:string;text?:string;phase?:string|null};
type Turn={id:string;status:string;error?:{codexErrorInfo:string|object|null;message:string;additionalDetails?:string|null};items?:Item[]};
const restrictions={approvalPolicy:'never',sandbox:'read-only',cwd:'/workspace'};


export class TurnError extends Error {
  code:string;
  usage?:TokenUsageBreakdown;
  failedTurnId?:string;
  constructor(code:string,message=code){super(message);this.code=code;}
}

function nativeError(error:Turn['error'],status:string){
  const info=error?.codexErrorInfo;
  const code=typeof info==='string'?info:Object.keys(info??{})[0]??status;
  const http=typeof info==='object'&&info?Object.values(info)[0]?.httpStatusCode:undefined;
  return new TurnError(code,[error?.message,error?.additionalDetails,http].filter(Boolean).join(' ')||code);
}
function answer(turn:Turn,items:Item[],decode?:TurnRequest['decode']):TurnResult{
  if(turn.status!=='completed'){
    const error=nativeError(turn.error,turn.status);
    if(turn.status==='failed')error.failedTurnId=turn.id;
    throw error;
  }
  const messages=new Map<string,Item>();
  const result:TurnResult={turnId:turn.id,text:'',retryCount:0};
  for(const item of [...items,...turn.items??[]]){
    if(item.type==='agentMessage')messages.set(item.id,item);
    if(item.type==='contextCompaction')result.contextRemaining=0;
  }
  const finals=[...messages.values()].filter(x=>x.phase==='final_answer');
  const answers=finals.length?finals:[...messages.values()].filter(x=>x.phase==null);
  const texts=answers.map(x=>x.text??'').filter(x=>x.trim());
  result.text=texts[0]??'';
  if(!texts.length)return {...result,replyKind:'empty'};
  if(texts.length===1)return result;
  // Keep the wire text for replay. Some contracts transform the decoded object.
  let selected:string|undefined,value:unknown;
  for(const text of texts){
    let parsed:unknown;
    try{parsed=decode?JSON.parse(decode(text)):text;}
    catch{continue;}
    if(selected!==undefined&&!isDeepStrictEqual(value,parsed))return {...result,text:'',replyKind:'conflict'};
    selected=text;
    value=parsed;
  }
  return selected?{...result,text:selected,replyKind:'multiple'}:{...result,replyKind:'invalid'};
}

type Active={event:(method:string,p:any)=>void;
  fail:(error:Error)=>void};

export class Client extends Rpc {
  private active=new Map<string,Active>();

  protected override stop(error:Error){
    for(const turn of this.active.values())turn.fail(error);
    super.stop(error);
  }
  protected override notify(method:string,params:any){
    this.active.get(params?.threadId)?.event(method,params);
  }
  async createThread({model,instructions,baseInstructions}:ThreadRequest){
    const {thread}=await this.request<{thread:{id:string}}>('thread/start',{...restrictions,model,
      baseInstructions,developerInstructions:instructions,ephemeral:false,environments:[],historyMode:'paginated'});
    return thread.id;
  }
  async resumeThread(threadId:string){
    await this.request('thread/resume',{threadId,...restrictions,excludeTurns:true});
  }
  async forkThread(threadId:string,lastTurnId:string){
    const {thread}=await this.request<{thread:{id:string}}>('thread/fork',{threadId,lastTurnId,...restrictions,excludeTurns:true});
    return thread.id;
  }
  async unsubscribe(threadId:string){
    if(!this.active.has(threadId))await this.request('thread/unsubscribe',{threadId});
  }
  async interrupt(threadId:string,turnId:string){
    await this.request('turn/interrupt',{threadId,turnId});
  }
  async execute(request:TurnRequest,signal:AbortSignal):Promise<TurnResult>{
    signal.throwIfAborted();
    const {threadId,attemptId,prompt,model,effort,serviceTier,outputSchema}=request;
    if(this.active.has(threadId))throw new TurnError('inProgress');
    const started=Date.now();
    const done=Promise.withResolvers<Turn>();
    const id=this.request<{turn:Turn}>('turn/start',{threadId,clientUserMessageId:attemptId,
      input:[{type:'text',text:prompt,text_elements:[]}],environments:[],model,effort,serviceTier,outputSchema})
      .then(async({turn})=>{await request.onTurn(turn.id);return turn.id;},error=>{
        if(error instanceof RpcError)throw new TurnError('rejected',error.message);
        throw error;
      });
    const timings:Partial<TurnResult>={};
    const items:Item[]=[];
    let retryCount=0;
    const idle=new AbortController();
    const idleMs=15*60_000;
    let lastProgress=Date.now();
    function checkIdle(){
      const remaining=idleMs-(Date.now()-lastProgress);
      if(remaining>0)timer=setTimeout(checkIdle,remaining);
      else idle.abort(new DOMException('Codex turn idle','TimeoutError'));
    }
    let timer=setTimeout(checkIdle,idleMs);
    const active:Active={fail:done.reject,event(method,p){
      const elapsed=Date.now()-started;
      // Native events can precede the RPC response. Correlate only after the turn ID is persisted.
      id.then(turnId=>{
        if((p.turnId??p.turn?.id)!==turnId)return;
        if(method.startsWith('item/')||method==='thread/tokenUsage/updated')lastProgress=Date.now();
        timings.firstEventMs??=elapsed;
        if(method==='item/agentMessage/delta'&&p.delta?.trim())timings.firstTextMs??=elapsed;
        if(method==='item/completed'&&['agentMessage','contextCompaction'].includes(p.item.type))items.push(p.item);
        if(method==='thread/tokenUsage/updated'&&p.tokenUsage.total.totalTokens>=(timings.usage?.totalTokens??0)){
          const {total,last,modelContextWindow}=p.tokenUsage;
          timings.usage=total;
          if(modelContextWindow&&last)timings.contextRemaining=modelContextWindow-last.totalTokens;
        }
        if(method==='error'&&p.willRetry){
          retryCount++;
          request.onRetry?.(nativeError(p.error,'retry'));
        }
        if(method==='turn/completed')done.resolve(p.turn);
      }).catch(done.reject);
    }};
    this.active.set(threadId,active);
    const limit=AbortSignal.any([signal,idle.signal]);
    const abort=()=>{
      id.then(turnId=>this.interrupt(threadId,turnId)).catch(()=>{});
      done.reject(limit.reason);
    };
    limit.addEventListener('abort',abort,{once:true});
    try{
      const [,turn]=await Promise.all([id,done.promise]);
      return {...timings,...answer(turn,items,request.decode),retryCount};
    }catch(error){
      if(error instanceof TurnError)error.usage=timings.usage;
      throw error;
    }finally{
      clearTimeout(timer);
      limit.removeEventListener('abort',abort);
      this.active.delete(threadId);
    }
  }

  async *pages<T>(method:string,params:object={}){
    let cursor:string|null=null;
    do{
      const page:{data:T[];nextCursor:string|null}=await this.request(method,{...params,cursor,limit:50});
      yield* page.data;
      cursor=page.nextCursor;
    }while(cursor);
  }
  async reconcile(threadId:string,attemptId:string,turnId?:string,decode?:TurnRequest['decode']):Promise<TurnResult|null>{
    for await(const turn of this.pages<Turn>('thread/turns/list',{threadId})){
      if(turnId&&turn.id!==turnId)continue;
      const items:Item[]=[];
      for await(const {item} of this.pages<{item:Item}>('thread/items/list',{threadId,turnId:turn.id}))items.push(item);
      if(!turnId&&!items.some(item=>item.type==='userMessage'&&item.clientId===attemptId))continue;
      if(turn.status==='interrupted')return null;
      return answer(turn,items,decode);
    }
    // Listing can lag turn/start. Use the bounded history-read retries for an acknowledged turn.
    if(turnId)throw new Error('Acknowledged Codex turn missing from history');
    return null;
  }
}

let state:string;
const clients=new Map<Connection,Promise<Client>>();
export function configureCodex(stateDir:string){state=stateDir;}
export async function client(connection:Connection):Promise<Client>{
  if(!state)throw Error('Codex state directory not configured');
  if(!clients.has(connection)){
    const instance=new Client(startCodex(state,connection));
    instance.on('closed',()=>clients.delete(connection));
    clients.set(connection,instance.initialize().catch(error=>{void instance.close();throw error;}));
  }
  return clients.get(connection)!;
}
export async function closeCodex(){
  await Promise.allSettled([...clients.values()].map(async connected=>(await connected).close()));
}

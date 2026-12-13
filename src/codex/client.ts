import {isDeepStrictEqual} from 'node:util';
import {startCodex,type Connection} from './process.ts';
import {Rpc,RpcError} from './rpc.ts';
import type {TokenUsageBreakdown} from './TokenUsageBreakdown.ts';
export type {Connection};

export type TurnResult={turnId:string;text:string;usage?:TokenUsageBreakdown;retryCount:number;
  firstTextMs?:number;firstEventMs?:number;replyKind?:'multiple'|'conflict'|'invalid'|'empty'};
export type ThreadRequest={model:string;instructions:string;baseInstructions?:string;tools?:{name:string;description:string;inputSchema:object}[]};
export type TurnRequest={threadId:string;attemptId:string;prompt:string;model:string;effort:string;
  serviceTier?:string|null;outputSchema?:object;onTurn:(turnId:string)=>void|Promise<void>;
  decode?:(answer:string)=>string;onRetry?:(error:TurnError)=>void;
  tool?:(name:string,args:unknown,callId:string,turnId:string)=>Promise<string>};
type Item={type:string;id:string;clientId?:string;text?:string;phase?:string|null};
type Turn={id:string;status:string;error?:{codexErrorInfo:string|object|null;message:string;additionalDetails?:string|null};items?:Item[]};
const restrictions={approvalPolicy:'never',sandbox:'read-only',cwd:'/workspace'};
const allowedTools=new Set(['search_local_factors','search_public_research']);

export class TurnError extends Error {
  code:string;
  usage?:TokenUsageBreakdown;
  constructor(code:string,message=code){super(message);this.code=code;}
}

function nativeError(error:Turn['error'],status:string){
  const info=error?.codexErrorInfo;
  const code=typeof info==='string'?info:Object.keys(info??{})[0]??status;
  const http=typeof info==='object'&&info?Object.values(info)[0]?.httpStatusCode:undefined;
  return new TurnError(code,[error?.message,error?.additionalDetails,http].filter(Boolean).join(' ')||code);
}
function answer(turn:Turn,items:Item[],decode?:TurnRequest['decode']):TurnResult{
  if(turn.status!=='completed')throw nativeError(turn.error,turn.status);
  const messages=new Map<string,Item>();
  for(const item of [...items,...turn.items??[]])if(item.type==='agentMessage')messages.set(item.id,item);
  const finals=[...messages.values()].filter(x=>x.phase==='final_answer');
  const answers=finals.length?finals:[...messages.values()].filter(x=>x.phase==null);
  const texts=answers.map(x=>x.text??'').filter(x=>x.trim());
  const result:TurnResult={turnId:turn.id,text:texts[0]??'',retryCount:0};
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

type Active={id:Promise<string>;request:TurnRequest;event:(method:string,p:any)=>void;
  tools:Map<string,Promise<string>>;fail:(error:Error)=>void};

export class Client extends Rpc {
  private active=new Map<string,Active>();

  protected override stop(error:Error){
    for(const turn of this.active.values())turn.fail(error);
    super.stop(error);
  }
  protected override notify(method:string,params:any){
    this.active.get(params?.threadId)?.event(method,params);
  }
  protected override async dispatch(method:string,p:any){
    const active=this.active.get(p?.threadId);
    if(method!=='item/tool/call'||!active?.request.tool||!allowedTools.has(p.tool)||p.namespace!=null||
      !p.callId||await active.id!==p.turnId||this.active.get(p.threadId)!==active)throw Error('Tool denied');
    let result=active.tools.get(p.callId);
    if(!result){
      if(active.tools.size>=8)throw Error('Tool limit');
      result=active.request.tool(p.tool,p.arguments,p.callId,p.turnId);
      active.tools.set(p.callId,result);
    }
    try{return {success:true,contentItems:[{type:'inputText',text:await result}]};}
    catch{return {success:false,contentItems:[{type:'inputText',text:'Search failed'}]};}
  }
  async createThread({model,instructions,baseInstructions,tools=[]}:ThreadRequest){
    if(tools.some(tool=>!allowedTools.has(tool.name)))throw new TurnError('Tool denied');
    const {thread}=await this.request<{thread:{id:string}}>('thread/start',{...restrictions,model,
      baseInstructions,developerInstructions:instructions,ephemeral:false,environments:[],historyMode:'paginated',
      dynamicTools:tools.map(tool=>({...tool,type:'function'}))});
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
    const active:Active={id,request,tools:new Map(),fail:done.reject,event(method,p){
      const elapsed=Date.now()-started;
      // Native events can precede the RPC response. Correlate only after the turn ID is persisted.
      id.then(turnId=>{
        if((p.turnId??p.turn?.id)!==turnId)return;
        timings.firstEventMs??=elapsed;
        if(method==='item/agentMessage/delta'&&p.delta?.trim())timings.firstTextMs??=elapsed;
        if(method==='item/completed'&&p.item.type==='agentMessage')items.push(p.item);
        if(method==='thread/tokenUsage/updated'&&p.tokenUsage.total.totalTokens>=(timings.usage?.totalTokens??0))
          timings.usage=p.tokenUsage.total;
        if(method==='error'&&p.willRetry){
          retryCount++;
          request.onRetry?.(nativeError(p.error,'retry'));
        }
        if(method==='turn/completed')done.resolve(p.turn);
      }).catch(done.reject);
    }};
    this.active.set(threadId,active);
    const limit=AbortSignal.any([signal,AbortSignal.timeout(15*60_000)]);
    const abort=()=>{
      id.then(turnId=>this.interrupt(threadId,turnId)).catch(()=>{});
      done.reject(limit.reason);
    };
    limit.addEventListener('abort',abort,{once:true});
    try{
      const [,turn]=await Promise.all([id,done.promise]);
      return {...answer(turn,items,request.decode),...timings,retryCount};
    }catch(error){
      if(error instanceof TurnError)error.usage=timings.usage;
      throw error;
    }finally{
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

import {randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {BlockList,isIP} from 'node:net';
import {TurnError,type ThreadRequest,type TurnRequest,type TurnResult} from './codex/client.ts';
import type {TokenUsageBreakdown} from './codex/TokenUsageBreakdown.ts';
import {validDirectModelId} from './model-settings.ts';

export type DirectProvider={id:string;name:string;baseUrl:string;apiKey:string;
  protocol:'responses'|'chat-completions';models?:string[]; // Legacy suggestions only; never an allowlist.
  structuredOutput?:'json-schema'|'json-object'|'prompt';fallbackModel?:string;fallbackEffort?:'none'|'low'|'medium'|'high'|'xhigh'|'max'|'ultra'|'persistent'};

type Address={address:string;family:number};
const blockedV4=new BlockList();
for(const [address,prefix] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4],
] as const)blockedV4.addSubnet(address,prefix,'ipv4');
const globalV6=new BlockList();
globalV6.addSubnet('2000::',3,'ipv6');
const blockedV6=new BlockList();
for(const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]] as const)
  blockedV6.addSubnet(address,prefix,'ipv6');
const hostName=(url:URL)=>url.hostname.replace(/^\[|\]$/g,'');
const loopbackHost=(host:string)=>['localhost','127.0.0.1','::1'].includes(host);
const loopbackAddress=({address,family}:Address)=>family===4?address==='127.0.0.1':address==='::1';
function publicAddress({address,family}:Address){
  return family===4?!blockedV4.check(address,'ipv4'):
    family===6&&globalV6.check(address,'ipv6')&&!blockedV6.check(address,'ipv6');
}
function safeUrl(raw:unknown){
  if(typeof raw!=='string'||raw.length>2048||raw!==raw.trim()||/[\x00-\x20\x7f]/.test(raw))
    throw Error('DIRECT_PROVIDER_URL');
  let url:URL;
  try{url=new URL(raw);}catch{throw Error('DIRECT_PROVIDER_URL');}
  const host=hostName(url),family=isIP(host),local=loopbackHost(host);
  if((url.protocol!=='https:'&&!(url.protocol==='http:'&&local))||url.username||url.password||url.search||url.hash||
    !host||(!local&&family&&!publicAddress({address:host,family})))throw Error('DIRECT_PROVIDER_URL');
  // Local addresses must be explicit: do not accept alternative spellings of an IPv4 loopback literal.
  if(local&&!/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(raw))
    throw Error('DIRECT_PROVIDER_URL');
  return url;
}
export function validateDirectProvider(input:DirectProvider):DirectProvider{
  if(!input||typeof input!=='object'||typeof input.id!=='string'||!/^[a-zA-Z0-9_-]{1,64}$/.test(input.id)||
    typeof input.name!=='string'||!input.name.trim()||input.name.length>120||/[\x00-\x1f\x7f]/.test(input.name)||
    typeof input.apiKey!=='string'||!/^[\x21-\x7e]{1,4096}$/.test(input.apiKey)||
    !['responses','chat-completions'].includes(input.protocol)||
    (input.models!==undefined&&(!Array.isArray(input.models)||input.models.length>100||input.models.some(model=>!validDirectModelId(model))))||
    (input.structuredOutput!==undefined&&!['json-schema','json-object','prompt'].includes(input.structuredOutput))||
    (input.fallbackModel!==undefined&&!validDirectModelId(input.fallbackModel))||
    (input.fallbackEffort!==undefined&&!['none','low','medium','high','xhigh','max','ultra','persistent'].includes(input.fallbackEffort)))
    throw Error('DIRECT_PROVIDER_CONFIG');
  const url=safeUrl(input.baseUrl);
  return {id:input.id,name:input.name.trim(),baseUrl:url.href.replace(/\/+$/,''),apiKey:input.apiKey,
    protocol:input.protocol,...(input.models&&{models:[...new Set(input.models)]}),...(input.structuredOutput&&{structuredOutput:input.structuredOutput}),
    ...(input.fallbackModel&&{fallbackModel:input.fallbackModel}),...(input.fallbackEffort&&{fallbackEffort:input.fallbackEffort})};
}

type Reply={status:number;body:unknown;retryAfter?:string};
type Send=(url:URL,headers:Record<string,string>,body:object,signal:AbortSignal)=>Promise<Reply>;
// DNS is resolved and checked before any credential leaves the process. Pin the checked address
// in the same request rather than asking the network stack to resolve a second time.
async function endpointAddress(url:URL,signal:AbortSignal):Promise<Address>{
  const host=hostName(url),family=isIP(host),local=loopbackHost(host);
  signal.throwIfAborted();
  let addresses:Address[];
  try{addresses=family?[{address:host,family}]:await lookup(host,{all:true});}
  catch{throw new TurnError('httpConnection','Provider DNS lookup failed');}
  signal.throwIfAborted();
  if(!addresses.length||!addresses.every(local?loopbackAddress:publicAddress))
    throw new TurnError('rejected','Provider endpoint address is not allowed');
  return addresses[0];
}
async function sendHttp(url:URL,headers:Record<string,string>,body:object,signal:AbortSignal):Promise<Reply>{
  const pinned=await endpointAddress(url,signal),payload=JSON.stringify(body);
  return new Promise<Reply>((resolve,reject)=>{
    const request=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{
      method:'POST',headers:{...headers,'Content-Length':String(Buffer.byteLength(payload))},
      signal,agent:false,family:pinned.family as 4|6,
      lookup:(_host,_opts,callback)=>callback(null,pinned.address,pinned.family),
    },response=>{
      const status=response.statusCode??0;
      const chunks:Buffer[]=[];let size=0;
      // Never follow a redirect or send credentials to a new origin.
      if(status>=300&&status<400){response.destroy();resolve({status,body:null});return;}
      response.on('data',(chunk:Buffer)=>{
        size+=chunk.length;
        if(size>16*1024*1024){response.destroy();reject(Error('Direct provider response exceeded the size limit; outcome unknown'));return;}
        chunks.push(chunk);
      });
      response.on('error',()=>reject(Error('Direct provider response interrupted; outcome unknown')));
      response.on('aborted',()=>reject(Error('Direct provider response interrupted; outcome unknown')));
      response.on('end',()=>{
        let body:unknown;
        try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{
          // A confirmed rejection is still useful when its textual error body is not JSON.
          if(status>=400&&status<500)body=null;
          else{reject(Error('Direct provider response is not valid JSON; outcome unknown'));return;}
        }
        const retryAfter=response.headers['retry-after'];
        resolve({status,body,...(typeof retryAfter==='string'&&{retryAfter})});
      });
    });
    request.on('error',()=>reject(Error('Direct provider request interrupted; outcome unknown')));
    request.end(payload);
  });
}
function object(value:unknown):Record<string,unknown>{
  return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};
}
function array(value:unknown):unknown[]{return Array.isArray(value)?value:[];}
const quotaCodes=new Set(['insufficient_quota','credit_balance_exhausted','billing_hard_limit_reached','quota_exceeded',
  'usage_limit_exceeded','spend_limit_exceeded','insufficient_balance','payment_required','credits_exhausted']);
const rateCodes=new Set(['rate_limit_exceeded','rate_limit_error','rate_limit_reached','too_many_requests']);
const authCodes=new Set(['invalid_api_key','authentication_error','invalid_token','unauthorized']);
const modelCodes=new Set(['model_not_found','invalid_model']);
function retryHint(value?:string){
  if(!value)return '';
  const seconds=/^\d+$/.test(value)?Number(value):Math.ceil((Date.parse(value)-Date.now())/1000);
  return Number.isSafeInteger(seconds)&&seconds>0&&seconds<=7*24*3600?`; retry after: ${seconds}s`:'';
}
function errorCode(value:unknown){
  return [object(value).code,object(value).type].filter((item):item is string=>typeof item==='string').map(item=>item.toLowerCase());
}
function finalError(value:unknown,status?:number,retryAfter?:string){
  const codes=errorCode(value),suffix=status?` (HTTP ${status})`:'';
  if(status===402||codes.some(code=>quotaCodes.has(code)))return new TurnError('usageLimitExceeded','Provider quota exhausted'+suffix);
  if(status===401||status===403||codes.some(code=>authCodes.has(code)))return new TurnError('unauthorized','Provider authentication rejected'+suffix);
  if(codes.some(code=>modelCodes.has(code)))return new TurnError('modelNotFound','Provider model not found'+suffix);
  if(status===429||codes.some(code=>rateCodes.has(code)))return new TurnError('rateLimit','Provider rate limit'+suffix+retryHint(retryAfter));
  return new TurnError('rejected','Provider rejected request'+suffix);
}
function responseError(reply:Reply){
  const {status,body,retryAfter}=reply;
  if(status>=200&&status<300)return;
  // An upstream gateway can return 5xx/408 after forwarding the request. Do not treat it as
  // a definitive failure or automatically resend to another account/provider.
  if(status===408||status<300||status>=500)throw Error('Direct provider outcome unknown');
  throw finalError(object(body).error??body,status,retryAfter);
}
function count(value:unknown){return typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:undefined;}
function usageFor(protocol:DirectProvider['protocol'],value:unknown):TokenUsageBreakdown|undefined{
  const usage=object(value),responses=protocol==='responses';
  const input=count(usage[responses?'input_tokens':'prompt_tokens']);
  const output=count(usage[responses?'output_tokens':'completion_tokens']);
  const total=count(usage.total_tokens);
  if(input===undefined||output===undefined||total===undefined)return;
  const inputDetails=object(usage[responses?'input_tokens_details':'prompt_tokens_details']);
  const outputDetails=object(usage[responses?'output_tokens_details':'completion_tokens_details']);
  const cached=count(inputDetails.cached_tokens)??count(usage.prompt_cache_hit_tokens);
  const cacheWrite=count(inputDetails.cache_creation_input_tokens)??count(usage.cache_creation_input_tokens);
  const reasoning=count(outputDetails.reasoning_tokens);
  // Missing optional breakdowns are not observations of zero. Existing receipts accept partial
  // JSON usage and aggregate only supplied keys; a single direct thread has no prior total.
  return {totalTokens:total,inputTokens:input,outputTokens:output,
    ...(cached!==undefined&&{cachedInputTokens:cached}),...(cacheWrite!==undefined&&{cacheWriteInputTokens:cacheWrite}),
    ...(reasoning!==undefined&&{reasoningOutputTokens:reasoning})} as TokenUsageBreakdown;
}
function textParts(value:unknown,kind:'text'|'output_text'){
  return typeof value==='string'?value:array(value).map(object).filter(part=>part.type===kind&&typeof part.text==='string')
    .map(part=>part.text as string).join('');
}
function decodeReply(provider:DirectProvider,reply:Reply,attemptId:string):TurnResult{
  responseError(reply);
  const data=object(reply.body),usage=usageFor(provider.protocol,data.usage);
  if(data.error||data.status==='failed'){
    const error=finalError(data.error);error.usage=usage;throw error;
  }
  const fail=(message:string)=>{const error=new TurnError('rejected',message);error.usage=usage;throw error;};
  let text='';
  if(provider.protocol==='responses'){
    if(data.status==='queued'||data.status==='in_progress')throw Error('Direct provider outcome unknown');
    if(data.status!==undefined&&data.status!=='completed')fail('Provider returned incomplete output');
    if(typeof data.output_text==='string')text=data.output_text;
    else if(Array.isArray(data.output))text=array(data.output).map(object).filter(item=>item.type==='message'&&item.role==='assistant')
      .map(item=>textParts(item.content,'output_text')).join('');
    else fail('Provider returned an incompatible Responses result');
  }else{
    const choices=array(data.choices);
    if(choices.length!==1)fail('Provider returned an incompatible Chat Completions result');
    const selected=object(choices[0]);
    if(selected.finish_reason!=null&&selected.finish_reason!=='stop')fail('Provider returned incomplete output');
    const message=object(selected.message);
    if(message.tool_calls||message.function_call)fail('Provider unexpectedly requested a tool');
    text=textParts(message.content,'text');
  }
  // Use our own per-attempt ID, which remains unique even when an upstream omits or reuses id.
  return {turnId:attemptId,text,retryCount:0,...(usage&&{usage}),...(!text.trim()&&{replyKind:'empty' as const})};
}
function requestPayload(provider:DirectProvider,thread:ThreadRequest,turn:TurnRequest){
  if(thread.model!==turn.model||!validDirectModelId(turn.model))throw new TurnError('modelNotFound','Invalid provider model');
  const mode=provider.structuredOutput??(provider.protocol==='responses'?'json-schema':'json-object');
  let instructions=[thread.baseInstructions,thread.instructions].filter(Boolean).join('\n\n');
  if(turn.outputSchema&&mode!=='json-schema')instructions+='\n\nReturn one JSON value matching this schema exactly: '+JSON.stringify(turn.outputSchema);
  const common={model:turn.model,...(turn.serviceTier!=null&&{service_tier:turn.serviceTier})};
  const reason=turn.effort&&turn.effort!=='none';
  if(provider.protocol==='responses')return {...common,instructions,input:turn.prompt,stream:false,store:false,
    ...(reason&&{reasoning:{effort:turn.effort}}),...(turn.outputSchema&&mode!=='prompt'&&{text:{format:mode==='json-schema'?
      {type:'json_schema',name:'alphazonai_output',strict:true,schema:turn.outputSchema}:{type:'json_object'}}})};
  return {...common,messages:[{role:'system',content:instructions},{role:'user',content:turn.prompt}],stream:false,
    ...(reason&&{reasoning_effort:turn.effort}),...(turn.outputSchema&&mode!=='prompt'&&{response_format:mode==='json-schema'?
      {type:'json_schema',json_schema:{name:'alphazonai_output',strict:true,schema:turn.outputSchema}}:{type:'json_object'}})};
}
export function directTransport(input:DirectProvider,send:Send=sendHttp){
  const provider=validateDirectProvider(input),threads=new Map<string,ThreadRequest>();
  const path=provider.protocol==='responses'?'responses':'chat/completions';
  const url=new URL(provider.baseUrl+'/'+path);
  const headers={'Content-Type':'application/json','Accept':'application/json','Authorization':'Bearer '+provider.apiKey};
  return {
    async createThread(thread:ThreadRequest){const id=randomUUID();threads.set(id,thread);return id;},
    // Stateless APIs cannot restore Codex conversations. Trigger full-prompt rebuild, never use a continuation on an unrelated thread.
    async resumeThread(_threadId:string):Promise<void>{throw Error('Direct provider thread not found');},
    async forkThread(_threadId:string,_lastTurnId:string):Promise<string>{throw Error('Direct provider thread not found');},
    async execute(turn:TurnRequest,signal:AbortSignal):Promise<TurnResult>{
      signal.throwIfAborted();
      const thread=threads.get(turn.threadId);
      if(!thread)throw new TurnError('rejected','Direct provider thread unavailable before request');
      threads.delete(turn.threadId);
      const body=requestPayload(provider,thread,turn);
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(15*60_000)]);
      const started=Date.now();
      let reply:Reply;
      try{reply=await send(url,headers,body,deadline);}
      catch(error){
        signal.throwIfAborted();
        if(error instanceof TurnError)throw error;
        // Neither gateway exception strings nor an ambiguous transport failure can safely select another provider.
        throw Error('Direct provider outcome unknown');
      }
      const result=decodeReply(provider,reply,turn.attemptId);
      signal.throwIfAborted();
      const firstEventMs=Date.now()-started;
      await turn.onTurn(result.turnId);
      return {...result,firstEventMs,...(result.text&&{firstTextMs:firstEventMs})};
    },
    async reconcile(_threadId:string,_attemptId:string,_turnId?:string,_decode?:TurnRequest['decode']):Promise<TurnResult|null>{
      // No portable request lookup/idempotency contract across arbitrary compatible gateways.
      // A plain error deliberately leaves the original turn pending instead of declaring it unprocessed.
      throw Error('Direct provider outcome unknown; reconciliation is unavailable');
    },
    async unsubscribe(threadId:string){threads.delete(threadId);},
  };
}

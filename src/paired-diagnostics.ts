import {spawn} from 'node:child_process';
import {randomUUID,timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {defineDocFamily,type Conversation} from '@earendil-works/pi-durable';
import {BACKGROUND_CONTEXT as ctx} from '@earendil-works/chord/context';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';

const idFormat=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const cli=fileURLToPath(new URL('../quant/strategy_paired_diagnostic.py',import.meta.url));
type Config={origin:string;host:string;token:string;profile:string;python:string;id:string;manifest:string};
type Arm={outcome:string;iterations:number;orders:number;filledOrders:number;fillEvents:number;
  openPositions:number;flat:boolean;allOrdersTerminal:boolean};
type Summary={status:'unresolved'|'completed_terminal_diagnostics';arms:{candidate:Arm;control:Arm}};
const terminalOutcomes=new Set(['completed_no_fills','completed_with_fills','unresolved_terminal']);

async function config(env:NodeJS.ProcessEnv, otherTokens:readonly string[]):Promise<Config|null>{
  if(env.ALPHA_PAIRED_DIAGNOSTICS!=='1')return null;
  const {ALPHA_PAIRED_ORIGIN:origin='',ALPHA_PAIRED_TOKEN_FILE:tokenFile='',ALPHA_PAIRED_PROFILE:profile='',
    ALPHA_PAIRED_PYTHON:python='',ALPHA_PAIRED_ID:id='',ALPHA_PAIRED_MANIFEST_SHA256:manifest=''}=env;
  if(!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?$/.test(origin)||!URL.canParse(origin)||
    ![python,profile,tokenFile].every(p=>isAbsolute(p)&&p.length<=512&&!/[\0\r\n]/.test(p))||
    !idFormat.test(id)||!digest.test(manifest))return null;

  try{
    const f=await open(tokenFile,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const s=await f.stat();
      if(!s.isFile()||s.uid!==process.getuid?.()||(s.mode&0o077)!==0||s.size>257)return null;
      const raw=Buffer.alloc(258),{bytesRead}=await f.read(raw,0,raw.length,0);
      if(bytesRead!==s.size)return null;
      const token=raw.subarray(0,bytesRead).toString('utf8').replace(/\n$/,'');
      if(!/^[!-~]{32,256}$/.test(token)||otherTokens.includes(token))return null;
      return {origin,host:origin.slice(7),token,profile,python,id,manifest};
    }finally{await f.close();}
  }catch{return null;}
}

function publishable(input:unknown):Summary{
  const x=input as Summary;
  const arm=(a:Arm):Arm=>{
    const int=(k:keyof Pick<Arm,'iterations'|'orders'|'filledOrders'|'fillEvents'|'openPositions'>,max:number)=>Number.isSafeInteger(a?.[k])&&a[k]>=0&&a[k]<=max;
    if(!terminalOutcomes.has(a?.outcome)||!int('iterations',Number.MAX_SAFE_INTEGER)||a.iterations<1||
      !int('orders',256)||!int('filledOrders',256)||!int('fillEvents',512)||!int('openPositions',256)||
      typeof a.flat!=='boolean'||a.flat!==(a.openPositions===0)||typeof a.allOrdersTerminal!=='boolean'||
      a.fillEvents<a.filledOrders||a.filledOrders>a.orders||
      (a.outcome!=='unresolved_terminal'&&(!a.flat||!a.allOrdersTerminal||
        (a.outcome==='completed_no_fills')!==(a.filledOrders===0))))throw Error('Invalid paired summary');
    const {outcome,iterations,orders,filledOrders,fillEvents,openPositions,flat,allOrdersTerminal}=a;
    return {outcome,iterations,orders,filledOrders,fillEvents,openPositions,flat,allOrdersTerminal};
  };
  const arms={candidate:arm(x?.arms?.candidate),control:arm(x?.arms?.control)};
  const status=Object.values(arms).some(a=>a.outcome==='unresolved_terminal')?'unresolved':'completed_terminal_diagnostics';
  if(x?.status!==status)throw Error('Invalid paired summary');
  return {status,arms};
}

type Failure={status:'failed'|'timeout';stage?:'candidate'|'control'|'prepare'};
type PairedState={dispatch?:{manifest:string;owner:string;startedAt:number};result?:Failure|Summary};
const Paired=defineDocFamily<PairedState,null>({
  kind:'alpha.private.paired',version:1,scope:'session',family:true,initial:()=>({}),checkpointWhen:()=>true,
});

function execute(c:Config):Promise<unknown>{
  return new Promise((resolve,reject)=>{
    const signal=AbortSignal.timeout(180_000);
    const child=spawn(c.python,[cli,'--profile',c.profile,'--expected-id',c.id,'--expected-manifest-sha256',c.manifest,'--seconds','178'],
      {signal,stdio:['ignore','pipe','pipe'],
       env:{PATH:process.env.PATH,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    let output='',bytes=0,diagnostic='';
    child.stderr.on('data',d=>{diagnostic=(diagnostic+d.toString()).slice(-512);});
    child.stdout.on('data',(chunk:Buffer)=>{
      bytes+=chunk.length;
      if(bytes>16_384){child.kill();reject(Error('Paired output exceeded budget'));}
      else output+=chunk.toString('utf8');
    });
    child.on('error',()=>resolve({status:signal.aborted?'timeout':'failed'}));
    child.on('close',code=>{
      try{
        const data=JSON.parse(code===0?output:diagnostic);
        if(code!==0&&data?.status!=='timeout'&&data?.status!=='failed')throw Error('Paired diagnostic failed');
        resolve(data);
      }catch(e){reject(e);}
    });
  });
}

function send(res:ServerResponse,status:number,result:object){
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Vary':'Authorization',
    'X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(result));
}
function resultOf(c:Config,value:unknown):Summary|Failure{
  const x=value as {status?:string;version?:number;kind?:string;id?:string;stage?:string;
    invariants?:{manifestSha256?:string};coverageAndBudgetAttested?:boolean};
  const status=String(x?.status);
  if(status==='failed'||status==='timeout'){
    const stage=x.stage;
    return {status,...((stage==='prepare'||stage==='candidate'||stage==='control')&&{stage})};
  }
  if(x?.version!==1||x.kind!=='paired_diagnostic'||x.id!==c.id||x.invariants?.manifestSha256!==c.manifest||
    x.coverageAndBudgetAttested!==false)throw Error('Unpinned paired output');
  return publishable(x);
}

export async function pairedDiagnostics(root:Pick<Conversation,'commit'>,env=process.env,
  otherTokens:readonly string[]=[],run=execute){
  const c=await config(env,otherTokens);
  const owner=randomUUID();
  let running=false;
  async function dispatch(config:Config){
    running=true;
    try{
      let result:Summary|Failure;
      try{result=resultOf(config,await run(config));}
      catch{result={status:'failed'};}
      await root.commit(async tx=>{
        const state=await tx.doc(Paired,config.id,null);
        if(state.dispatch?.owner===owner)state.result=result;
      },ctx);
    }catch{
      console.error('Paired diagnostic result could not be saved',config.id);
    }finally{running=false;}
  }
  return async(req:IncomingMessage,res:ServerResponse,url:URL)=>{
    if(url.pathname!=='/api/backtests'||!url.searchParams.getAll('view').includes('paired-diagnostics'))return false;
    if(!c||url.search!=='?view=paired-diagnostics')return send(res,404,{code:'NOT_FOUND'}),true;
    const peer=req.socket.remoteAddress;
    if(req.headers.host!==c.host||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer??'')||
      Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')))
      return send(res,403,{code:'PAIRED_ACCESS'}),true;
    const supplied=Buffer.from(req.headers.authorization??''),expected=Buffer.from('Bearer '+c.token);
    if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))
      return send(res,401,{code:'PAIRED_AUTH_REQUIRED'}),true;
    const {origin,'sec-fetch-site':site,'sec-fetch-mode':mode}=req.headers;
    if((origin!==undefined&&origin!==c.origin)||(site!==undefined&&site!=='same-origin'))
      return send(res,403,{code:'PAIRED_ACCESS'}),true;
    if(req.method!=='GET'&&req.method!=='POST')return send(res,405,{code:'METHOD_NOT_ALLOWED'}),true;
    if(req.method==='POST'){
      if(origin!==c.origin||site!=='same-origin'||(mode!=='cors'&&mode!=='same-origin')||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']??''))
        return send(res,403,{code:'PAIRED_ACCESS'}),true;
      let size=0,text='';
      try{
        for await(const chunk of req.iterator({destroyOnReturn:false})){
          size+=Buffer.byteLength(chunk);
          if(size>256){req.resume();throw Error('Oversized paired request');}
          text+=chunk.toString();
        }
        // One canonical request shape; reject alternate config, repeated or unknown keys.
        if(!new RegExp('^\\s*\\{\\s*"id"\\s*:\\s*"'+c.id+'"\\s*\\}\\s*$').test(text))
          throw Error('Unpinned paired request');
      }catch{return send(res,400,{code:'BAD_REQUEST'}),true;}
    }
    try{
      const lookup=await root.commit(async tx=>{
        const state=await tx.doc(Paired,c.id,null);
        if(!state.dispatch){
          if(req.method!=='POST')return {code:200,body:{id:c.id,status:'not_started'}};
          state.dispatch={manifest:c.manifest,owner,startedAt:Date.now()};
          return {code:202,body:{id:c.id,status:'running'},start:true};
        }
        if(state.dispatch.manifest!==c.manifest)return {code:409,body:{code:'PAIRED_ID_CONFLICT'}};
        if(state.result)return {code:200,body:{id:c.id,...('arms' in state.result?publishable(state.result):state.result)}};
        const active=running&&state.dispatch.owner===owner;
        return {code:active?202:200,body:{id:c.id,status:active?'running':'unknown'}};
      },ctx);
      if(lookup.start)void dispatch(c);
      send(res,lookup.code,lookup.body);
    }catch{
      console.error('Paired diagnostic state unavailable',c.id);
      send(res,503,{code:'PAIRED_UNAVAILABLE'});
    }
    return true;
  };
}

import {spawn} from 'node:child_process';
import {timingSafeEqual} from 'node:crypto';
import {constants} from 'node:fs';
import {link,lstat,mkdir,mkdtemp,open,rm} from 'node:fs/promises';
import type {IncomingMessage,ServerResponse} from 'node:http';
import {isAbsolute,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const idFormat=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest=/^[0-9a-f]{64}$/;
const cli=fileURLToPath(new URL('../quant/strategy_paired_diagnostic.py',import.meta.url));
type Config={origin:string;host:string;token:string;profile:string;python:string;id:string;manifest:string};
type Arm={outcome:string;iterations:number;orders:number;filledOrders:number;fillEvents:number;
  openPositions:number;flat:boolean;allOrdersTerminal:boolean};
type Summary={status:string;arms:{candidate:Arm;control:Arm}};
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

function publishable(x:any):Summary{
  const arm=(a:any):Arm=>{
    const int=(k:string,max:number)=>Number.isSafeInteger(a?.[k])&&a[k]>=0&&a[k]<=max;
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

function execute(c:Config):Promise<Summary>{
  return new Promise((resolve,reject)=>{
    const child=spawn(c.python,[cli,'--profile',c.profile,'--expected-id',c.id,'--expected-manifest-sha256',c.manifest],
      {signal:AbortSignal.timeout(180_000),stdio:['ignore','pipe','ignore'],
       env:{PATH:process.env.PATH,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    let output='',bytes=0;
    child.stdout.on('data',(chunk:Buffer)=>{
      bytes+=chunk.length;
      if(bytes>16_384){child.kill();reject(Error('Paired output exceeded budget'));}
      else output+=chunk.toString('utf8');
    });
    child.on('error',reject);
    child.on('close',code=>{
      try{
        if(code!==0||bytes>16_384)throw Error('Paired native diagnostic failed');
        const x=JSON.parse(output);
        if(x?.version!==1||x.kind!=='paired_diagnostic'||x.id!==c.id||x.invariants?.manifestSha256!==c.manifest||
          x.coverageAndBudgetAttested!==false)throw Error('Unpinned paired output');
        resolve(publishable(x));
      }catch(e){reject(e);}
    });
  });
}

function send(res:ServerResponse,status:number,result:object){
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','Vary':'Authorization',
    'X-Content-Type-Options':'nosniff'});
  res.end(JSON.stringify(result));
}
function hasCode(e:unknown,code:string){return !!e&&typeof e==='object'&&'code' in e&&e.code===code;}

export async function pairedDiagnostics(stateDir:string,env=process.env,otherTokens:readonly string[]=[]){
  const c=await config(env,otherTokens);
  // This state is never imported into Runs, Settings, or package/export projections.
  const dir=join(stateDir,'paired-diagnostics');
  const own=(s:Awaited<ReturnType<typeof lstat>>)=>s.uid===process.getuid?.()&&(s.mode&0o077)===0;
  async function read(path:string){
    const f=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try{
      const s=await f.stat();
      if(!s.isFile()||!own(s)||s.size>4096)throw Error('Invalid private paired state');
      const b=Buffer.alloc(4097),{bytesRead}=await f.read(b,0,b.length,0);
      if(bytesRead!==s.size)throw Error('Invalid private paired state');
      return JSON.parse(b.subarray(0,bytesRead).toString('utf8'));
    }finally{await f.close();}
  }
  async function maybe(path:string){
    try{return await read(path);}catch(e){if(hasCode(e,'ENOENT'))return null;throw e;}
  }
  async function syncDirectory(path:string){
    const f=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{await f.sync();}finally{await f.close();}
  }
  async function publish(path:string,value:object){
    const temp=await mkdtemp(join(dir,'.summary-'));
    try{
      const f=await open(join(temp,'summary.json'),'wx',0o600);
      try{await f.writeFile(JSON.stringify(value));await f.sync();}finally{await f.close();}
      await link(join(temp,'summary.json'),path);
      await syncDirectory(dir);
    }finally{await rm(temp,{recursive:true,force:true});}
  }
  return async(req:IncomingMessage,res:ServerResponse,url:URL)=>{
    if(url.pathname!=='/api/portfolios'||!url.searchParams.getAll('view').includes('paired-diagnostics'))return false;
    if(!c||url.search!=='?view=paired-diagnostics')return send(res,404,{error:'NOT_FOUND'}),true;
    const peer=req.socket.remoteAddress;
    if(req.headers.host!==c.host||!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(peer??'')||
      Object.keys(req.headers).some(k=>k==='forwarded'||k.startsWith('x-forwarded-')))
      return send(res,403,{error:'PAIRED_ACCESS'}),true;
    const supplied=Buffer.from(req.headers.authorization??''),expected=Buffer.from('Bearer '+c.token);
    if(supplied.length!==expected.length||!timingSafeEqual(supplied,expected))
      return send(res,401,{error:'PAIRED_AUTH_REQUIRED'}),true;
    const {origin,'sec-fetch-site':site,'sec-fetch-mode':mode}=req.headers;
    if((origin!==undefined&&origin!==c.origin)||(site!==undefined&&site!=='same-origin'))
      return send(res,403,{error:'PAIRED_ACCESS'}),true;
    if(req.method!=='GET'&&req.method!=='POST')return send(res,405,{error:'METHOD_NOT_ALLOWED'}),true;
    if(req.method==='POST'){
      if(origin!==c.origin||site!=='same-origin'||(mode!=='cors'&&mode!=='same-origin')||
        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']??''))
        return send(res,403,{error:'PAIRED_ACCESS'}),true;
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
      }catch{return send(res,400,{error:'BAD_REQUEST'}),true;}
    }
    try{
      await mkdir(dir,{mode:0o700}).then(()=>syncDirectory(stateDir),e=>{if(!hasCode(e,'EEXIST'))throw e;});
      const s=await lstat(dir);
      if(!s.isDirectory()||!own(s))throw Error('Invalid private paired directory');
      const lock=join(dir,c.id+'.claim'),result=join(dir,c.id+'.summary');
      if(req.method==='POST'){
        let claimed=false;
        // An interruption after claim is terminal until deliberate operator reconciliation.
        try{
          await publish(lock,{manifest:c.manifest});
          claimed=true;
        }catch(e){if(!hasCode(e,'EEXIST'))throw e;}
        if(claimed){
          void execute(c).then(value=>publish(result,{summary:value}),()=>publish(result,{failed:true})).catch(()=>{});
          return send(res,202,{id:c.id,status:'pending_or_interrupted'}),true;
        }
      }
      const claim=await maybe(lock);
      if(!claim)return send(res,200,{id:c.id,status:'not_started'}),true;
      if(claim.manifest!==c.manifest)return send(res,409,{error:'PAIRED_ID_CONFLICT'}),true;
      const saved=await maybe(result);
      if(saved?.summary)return send(res,200,{id:c.id,...publishable(saved.summary)}),true;
      if(saved?.failed===true)return send(res,200,{id:c.id,status:'failed'}),true;
      return send(res,202,{id:c.id,status:'pending_or_interrupted'}),true;
    }catch{return send(res,503,{error:'PAIRED_UNAVAILABLE'}),true;}
  };
}

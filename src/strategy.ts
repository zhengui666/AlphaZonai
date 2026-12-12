import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {isJsonValue,type JsonValue} from '@earendil-works/chord/json';
import {arr,bool,compile,int,lit,nul,nullable,num,obj,oneOf,opt,str,unknown as anyValue} from '@earendil-works/pi-schema';
import type {Candidate,EvaluationMode,FrozenSelection} from './method.ts';
import type {RunRecordData} from './run-state.ts';

export type StrategyPlan={title:string;source:string;strategyClass:string;configClass:string;config:Record<string,JsonValue>};
export type BacktestReceipt={
  schema:3;kind:'backtest';id:string;nautilus:string;source:string;
  strategy:{strategy_path:string;config_path:string;config:StrategyPlan['config']};
  metrics:{filledOrders:number;first:string;endExclusive:string;[key:string]:JsonValue};
};
export type StageReceipt={schema:3;kind:'stage';id:string;nautilus:string;status:'staged';activated:false;instance:string};

export type Target = { id:string; label:string; kind:'local'|'ssh'; roles:('backtest'|'deploy')[]; profile?:string; alias?:string; sshConfig?:string; marketContext?:string; requireCashAudit?:boolean; requireSessionAudit?:boolean };
export type ReceiverSettings = {python:string;targets:Target[]};
const slug = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const strategyId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const receiver=fileURLToPath(new URL('../quant/strategy_receiver.py',import.meta.url));

export function validateTargets(raw:unknown):Target[] {
  if(!Array.isArray(raw)||new Set(raw.map(x=>x?.id)).size!==raw.length)throw Error('STRATEGY_TARGET_CONFIG');
  return raw.map((x:Target)=>{
    if(!x||typeof x.id!=='string'||!slug.test(x.id)||typeof x.label!=='string'||!x.label.trim()||
       (x.marketContext!==undefined&&(typeof x.marketContext!=='string'||x.marketContext.length>3000))||
       (x.requireCashAudit!==undefined&&typeof x.requireCashAudit!=='boolean')||
       (x.requireSessionAudit!==undefined&&typeof x.requireSessionAudit!=='boolean')||
       !Array.isArray(x.roles)||x.roles.length<1||!x.roles.every((r:string)=>['backtest','deploy'].includes(r)))
      throw Error('STRATEGY_TARGET_CONFIG');
    if(x.kind==='local'&&typeof x.profile==='string'&&x.profile.startsWith('/'))return x;
    if(x.kind==='ssh'&&typeof x.alias==='string'&&slug.test(x.alias)&&typeof x.sshConfig==='string'&&x.sshConfig.startsWith('/'))return x;
    throw Error('STRATEGY_TARGET_CONFIG');
  });
}

export function authorizedStrategyWrite(header:string|undefined,token:string){
  if(!token||typeof header!=='string'||!header.startsWith('Bearer '))return false;
  const a=Buffer.from(header.slice(7)),b=Buffer.from(token);
  return a.length===b.length&&timingSafeEqual(a,b);
}

function strategyDate(value:unknown){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value)||!Number.isFinite(Date.parse(value)))return null;
  const iso=new Date(value).toISOString();
  return iso.slice(0,10)===value?iso:null;
}

export function strategyWindow(run:{input:{end:unknown};coverage?:{endExclusiveNs?:string}|null;benchmarkWindows?:{confirmation?:{endExclusiveNs:string}}},request:{start:unknown;end:unknown}){
  const start=strategyDate(request.start),end=strategyDate(request.end);
  if(!start||!end||end<=start)return null;
  let researchEnd;
  const bounds=[run.coverage?.endExclusiveNs,run.benchmarkWindows?.confirmation?.endExclusiveNs].filter(ns=>ns!==undefined).map(BigInt);
  if(!bounds.length){
    researchEnd=strategyDate(run.input.end);
  }else{
    // Round up for the receiver's ISO datetime so it cannot start inside the research interval.
    const nanos=bounds.reduce((a,b)=>a>b?a:b);
    const millis=nanos/1_000_000n+(nanos%1_000_000n>0n?1n:0n);
    researchEnd=new Date(Number(millis)).toISOString();
  }
  return researchEnd&&start>=researchEnd?{start,end,researchEnd}:null;
}

export function validateStrategyPlan(value:unknown):StrategyPlan {
  const raw=value as StrategyPlan;
  const allowed=['config','configClass','source','strategyClass','title'];
  const className=/^[A-Za-z][A-Za-z0-9_]{0,99}$/;
  if(raw===null||typeof raw!=='object'||Array.isArray(raw)||!isDeepStrictEqual(Object.keys(raw).sort(),allowed)||
     typeof raw.title!=='string'||!raw.title.trim()||!raw.title.isWellFormed()||
     typeof raw.source!=='string'||!raw.source.trim()||!raw.source.isWellFormed()||
     typeof raw.strategyClass!=='string'||!className.test(raw.strategyClass)||
     typeof raw.configClass!=='string'||!className.test(raw.configClass)||raw.strategyClass===raw.configClass||
     raw.config===null||typeof raw.config!=='object'||Array.isArray(raw.config)||!isJsonValue(raw.config))throw Error('STRATEGY_PLAN_INVALID');
  const title=raw.title.trim();
  if([...title].length>96)throw Error('STRATEGY_TITLE_TOO_LONG');
  if(Buffer.byteLength(raw.source)>256000)throw Error('STRATEGY_SOURCE_TOO_LARGE');
  const config=JSON.stringify(raw.config,(key,item:unknown)=>{
    if(!key.isWellFormed()||typeof item==='string'&&!item.isWellFormed())throw Error('STRATEGY_PLAN_INVALID');
    return item;
  });
  if(Buffer.byteLength(config)>64000)throw Error('STRATEGY_CONFIG_TOO_LARGE');
  return {...raw,title};
}
export const planInstructions=`Write your own strategy for NautilusTrader 1.231.0.
Return one JSON object with exactly these fields
{"title": string, "source": string, "strategyClass": string, "configClass": string, "config": object}

In source, define two top-level classes with different names in one self-contained Python module.
Subclass nautilus_trader.trading.strategy.Strategy and accept the config in __init__.
Subclass nautilus_trader.config.StrategyConfig for the config. StrategyFactory must be able to load its values from JSON.
Put those class names in strategyClass and configClass, and the config values in config. The receiver supplies the module paths.

Implement the formulas on received market events. Multiply each signal by its discovery direction. The confirmation results describe out-of-sample evidence. Keep the recorded direction.`;

export type EvidenceSelector={evaluationMode?:EvaluationMode;signalKind?:'binary'|'continuous'};
export type Omission={id:string;reason:'FORMULA_TOO_LONG'|'MISSING_REVISION'|'MISSING_EVIDENCE'};
type EvidenceRun={generations:{selection:FrozenSelection;elites:string[];rows:Candidate[];exploratory:boolean}[]};

export function strategyEvidence(run:EvidenceRun,selector:EvidenceSelector={},skipped:Omission[]=[]){
  const generation=run.generations.findLast(g=>!g.exploratory);
  if(!generation)return [];
  const eligible=new Set(generation.elites);
  const groups=generation.selection.groups.filter(g=>
    (!selector.evaluationMode||selector.evaluationMode===g.mode)&&
    (!selector.signalKind||selector.signalKind===g.signalKind)&&g.elites.some(id=>eligible.has(id)));
  if(groups.length>1)throw Error('STRATEGY_GROUP_REQUIRED');
  if(!groups.length)return [];
  const group=groups[0],rows=new Map(generation.rows.map(row=>[row.id,row]));
  const evidence=[];
  for(const [rank,id] of group.ordered.entries()){
    if(!eligible.has(id)||!group.elites.includes(id))continue;
    const row=rows.get(id),revision=row?.revisions.at(-1);
    if(!row||!revision?.revisionId){skipped.push({id,reason:'MISSING_REVISION'});continue;}
    if(!row.direction||!row.scores||row.confirmation?.status!=='passed'||!revision.formula.trim()){
      skipped.push({id,reason:'MISSING_EVIDENCE'});continue;
    }
    const {formula,revisionId,inputs,evaluationMode,name,code}=revision;
    if([...formula].length>1500){skipped.push({id,reason:'FORMULA_TOO_LONG'});continue;}
    evidence.push({id,revisionId,name,inputs,evaluationMode,signalKind:group.signalKind,rank:rank+1,
      scores:row.scores,direction:row.direction,confirmation:row.confirmation,
      ...(row.rawScores&&{rawScores:row.rawScores}),...(row.selectionScores&&{selectionScores:row.selectionScores}),
      ...(row.coverage&&{coverage:row.coverage}),formula,
      ...(code&&[...code].length<=12000?{source:code}:{omitted:['source']})});
    if(evidence.length===8)break;
  }
  return evidence;
}

export function strategyPortfolios(runs:Record<string,Pick<RunRecordData,'strategies'|'input'|'preset'|'created'>>){
  const orderedRuns=Object.entries(runs).sort(([,a],[,b])=>(b.created??'').localeCompare(a.created??''));
  return orderedRuns.flatMap(([runId,run])=>{
    const entries=Object.entries(run.strategies??{}).reverse();
    if(!entries.length)return [];
    const strategies=entries.map(([id,item])=>{
      const {bundle,plan}=item;
      const metrics=bundle?.backtest?.metrics??null;
      return {id,title:plan?.title??null,
        strategyClass:plan?.strategyClass??null,
        status:item.status,target:item.target,
        start:metrics?.first??item.start??null,end:metrics?.endExclusive??item.end??null,brief:item.brief??'',error:item.error??null,
        nautilus:bundle?.nautilus??null,sourceCandidates:bundle?.sourceCandidates??[],metrics};
    });
    strategies.sort((a,b)=>(b.end??'').localeCompare(a.end??''));
    return [{runId,runPreset:run.preset,runDirection:run.input.direction,strategies}];
  });
}

type Operation='backtest'|'stage';
type Options={allowZeroFills?:boolean;includeTerminalReceipt?:boolean};
type Request={id:string;[key:string]:JsonValue};
const reasons=new Set(['STRATEGY_RECEIVER_TIMEOUT','STRATEGY_CONFIG_MISMATCH','STRATEGY_NO_FILLS',
  'STRATEGY_BACKTEST_DATES','STRATEGY_CASH_AUDIT_MISSING','STRATEGY_SESSION_AUDIT_MISSING',
  'STRATEGY_TITLE_TOO_LONG','STRATEGY_SOURCE_TOO_LARGE','STRATEGY_CONFIG_TOO_LARGE',
  'STRATEGY_PLAN_INVALID','STRATEGY_RECEIPT_INVALID','STRATEGY_TARGET_MISSING','STRATEGY_BACKTEST_FAILED',
  'STRATEGY_SESSION_OUTSIDE','STRATEGY_SESSION_BLOCKED','STRATEGY_SESSION_OPEN','STRATEGY_SESSION_QUOTES',
  'STRATEGY_CASH_CHECKPOINT','STRATEGY_PUSH_FAILED']);

export function receiverProblem(operation:Operation,stderr:string){
  try{
    const {code,stage}=JSON.parse(stderr.trim().split('\n').at(-1)!);
    if(reasons.has(code)&&stage===operation)return String(code);
  }catch{/* SSH may fail before the receiver starts. */}
  return operation==='stage'?'STRATEGY_STAGE_UNKNOWN':'STRATEGY_BACKTEST_FAILED';
}

export function callTarget(settings:ReceiverSettings,targetId:string,operation:'stage',request:Request,taskSignal:AbortSignal):Promise<StageReceipt>;
export function callTarget(settings:ReceiverSettings,targetId:string,operation:'backtest',request:Request,taskSignal:AbortSignal,options?:Options):Promise<BacktestReceipt>;
export async function callTarget(settings:ReceiverSettings,targetId:string,operation:Operation,request:Request,taskSignal:AbortSignal,options?:Options){
  const role=operation==='backtest'?'backtest':'deploy';
  const target=settings.targets.find(x=>x.id===targetId&&x.roles.includes(role));
  if(!target)throw Error('STRATEGY_TARGET_MISSING');
  const timeout=AbortSignal.timeout(operation==='backtest'?905_000:45_000);
  const signal=AbortSignal.any([taskSignal,timeout]);
  const command=target.kind==='local'?settings.python:'ssh';
  const args=target.kind==='local'?[receiver,'--profile',target.profile!]:
    ['-F',target.sshConfig!,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes',
     '-o','PermitLocalCommand=no','-o','ForwardAgent=no','-o','ForwardX11=no','-o','IdentitiesOnly=yes','-o','ControlPath=none','-o','ConnectTimeout=10','-T',target.alias!,'alphazonai-receive'];
  const requireCashAudit=operation==='backtest'&&target.requireCashAudit===true;
  const requireSessionAudit=operation==='backtest'&&target.requireSessionAudit===true;
  const allowZeroFills=operation==='backtest'&&options?.allowZeroFills===true;
  const includeTerminalReceipt=operation==='backtest'&&options?.includeTerminalReceipt===true;
  const payload={...request,schema:3,kind:operation,allow_zero_fills:allowZeroFills?true:undefined,
    include_terminal_receipt:includeTerminalReceipt?true:undefined,include_settlement_audit:undefined,...(requireCashAudit&&{require_cash_audit:true}),
    ...(requireSessionAudit&&{require_session_audit:true})};
  return await new Promise<BacktestReceipt|StageReceipt>((resolve,reject)=>{
    const p=spawn(command,args,{signal,stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const fail=(code:string)=>reject(Error(code)); const out:Buffer[]=[]; let n=0, stderr='';
    p.stdout.on('data',d=>{n+=d.length; if(n>2*1024*1024){p.kill();fail('STRATEGY_RECEIPT_INVALID');} else out.push(d);});
    p.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-4096);});
    p.on('error',()=>fail(timeout.aborted?'STRATEGY_RECEIVER_TIMEOUT':receiverProblem(operation,'')));
    p.stdin.on('error',()=>{});
    p.on('close',code=>{
      if(code!==0)return fail(receiverProblem(operation,stderr));
      let result:unknown;
      try{result=JSON.parse(Buffer.concat(out).toString('utf8'));}catch{return fail('STRATEGY_RECEIPT_INVALID');}
      try{
        validateReceipt(result,operation,request.id,{allowZeroFills,includeTerminalReceipt,requireCashAudit,requireSessionAudit});
      }catch{return fail('STRATEGY_RECEIPT_INVALID');}
      resolve(result as BacktestReceipt|StageReceipt);
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

const count=int({minimum:0,maximum:Number.MAX_SAFE_INTEGER});
const text=str({minLength:1});
const money=nullable(text);
const statistic=obj({
  version:lit(1),engine:lit('NautilusTrader/1.231.0'),status:oneOf(['not_computed','computed','unavailable']),
  equityReturn:nul(),aggregate:nul(),accounts:arr(obj({account:text,venues:arr(text),currencies:arr(obj({
    currency:text,openingBalance:money,closingBalance:money,balanceChange:money,realizedPnl:money,openPositions:count,
    inventory:arr(obj({instrument:text,quantity:money,value:opt(text),price:opt(text),side:opt(oneOf(['bid','ask'])),
      atNs:opt(str({pattern:'^[0-9]{1,20}$'})),reason:opt(text)})),
    returns:obj({source:lit('position.realized_return'),frequency:lit('closed_position'),samples:count,mean:nullable(num()),annualization:nul()}),
  }))})),
});
const terminal=obj({version:lit(1),flat:bool(),allOrdersTerminal:bool(),openPositions:arr(anyValue(),{maxItems:256}),
  orders:arr(obj({terminal:bool(),fills:arr(anyValue())},{open:true}),{maxItems:256})});
const hash=str({pattern:'^[0-9a-f]{64}$'});
const audit={version:lit(1),status:lit('reconciled')};
const backtest=compile(obj({
  strategy:obj({strategy_path:text,config_path:text,config:obj({},{open:true})}),source:text,
  metrics:obj({
    orders:count,filledOrders:count,positions:count,iterations:count,first:text,endExclusive:text,replayMs:opt(num({minimum:0})),
    disposition:opt(lit('completed_no_fills')),terminalReceipt:opt(terminal),statistics:opt(statistic),
    cashAudit:opt(obj({...audit,scope:lit('simulated_equity_cash'),currency:text,checkpoints:count,fills:count,
      openingCash:text,closingCash:text,chargedCommission:text})),
    sessionAudit:opt(obj({...audit,calendar:str({pattern:'^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$'}),
      policySha256:hash,coverageSha256:hash,sessions:int({minimum:1,maximum:256}),fills:count})),
  }),
},{open:true}));

export function validateReceipt(value:unknown,operation:Operation,id:string,
  {allowZeroFills,includeTerminalReceipt,requireCashAudit,requireSessionAudit}:Options&Pick<Target,'requireCashAudit'|'requireSessionAudit'>={}){
  const result=value as Partial<BacktestReceipt|StageReceipt>;
  const invalid=()=>Error('STRATEGY_RECEIPT_INVALID');
  if(result?.schema!==3||result.kind!==operation||result.id!==id||result.nautilus!=='1.231.0')throw invalid();
  if(result.kind==='stage'){
    if(result.status!=='staged'||result.activated!==false||typeof result.instance!=='string')throw invalid();
    return;
  }
  if(!backtest.check(value))throw invalid();
  const metrics=value.metrics,{filledOrders,terminalReceipt:r,sessionAudit,cashAudit,statistics}=metrics;
  if(filledOrders>metrics.orders)throw invalid();
  if(filledOrders===0?(!allowZeroFills||!metrics.disposition||!metrics.iterations):!!metrics.disposition)throw invalid();
  if((requireCashAudit&&!cashAudit)||(requireSessionAudit&&!sessionAudit))throw invalid();
  if((cashAudit&&cashAudit.fills<filledOrders)||(sessionAudit&&sessionAudit.fills<filledOrders))throw invalid();
  if(!includeTerminalReceipt){
    if(r||!statistics)throw invalid();
    for(const account of statistics.accounts)for(const c of account.currencies){
      if(c.openPositions!==c.inventory.length||c.inventory.some(x=>x.value!=null&&(!x.atNs||!x.price||!x.side)))throw invalid();
    }
    return;
  }
  if(!r||statistics||r.orders.length!==metrics.orders||r.flat!==(r.openPositions.length===0)||
    r.allOrdersTerminal!==r.orders.every(o=>o.terminal)||
    r.orders.reduce((n,o)=>n+o.fills.length,0)>512||
    r.orders.filter(o=>o.fills.length>0).length!==filledOrders)throw invalid();
}

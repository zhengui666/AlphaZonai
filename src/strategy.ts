import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {eliteCandidates,recordedScores} from './evolution.ts';

export type Target = { id:string; label:string; kind:'local'|'ssh'; roles:('backtest'|'deploy')[]; profile?:string; alias?:string; sshConfig?:string; marketContext?:string; requireCashAudit?:boolean; requireSessionAudit?:boolean };
export type ReceiverSettings = {python:string;targets:Target[]};
const slug = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
export const strategyId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const receiver=fileURLToPath(new URL('../quant/strategy_receiver.py',import.meta.url));

export function validateTargets(raw:unknown):Target[] {
  if(!Array.isArray(raw)||new Set(raw.map(x=>x?.id)).size!==raw.length)throw Error('STRATEGY_TARGET_CONFIG');
  return raw.map((x:any)=>{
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

export function validateStrategyPlan(raw:any) {
  const allowed=['config','configClass','source','strategyClass','title'];
  const className=/^[A-Za-z][A-Za-z0-9_]{0,99}$/;
  if(raw===null||typeof raw!=='object'||Array.isArray(raw)||!isDeepStrictEqual(Object.keys(raw).sort(),allowed)||
     typeof raw.title!=='string'||!raw.title.trim()||raw.title.trim().length>96||
     typeof raw.source!=='string'||!raw.source.trim()||Buffer.byteLength(raw.source)>256000||
     typeof raw.strategyClass!=='string'||!className.test(raw.strategyClass)||
     typeof raw.configClass!=='string'||!className.test(raw.configClass)||raw.strategyClass===raw.configClass||
     raw.config===null||typeof raw.config!=='object'||Array.isArray(raw.config)||
     Buffer.byteLength(JSON.stringify(raw.config))>64000)throw Error('STRATEGY_PLAN_INVALID');
  return {...raw,title:raw.title.trim()};
}
export const planInstructions=`Write your own strategy for NautilusTrader 1.231.0.
Return one JSON object with exactly these fields
{"title": string, "source": string, "strategyClass": string, "configClass": string, "config": object}

In source, define two top-level classes with different names in one self-contained Python module.
Subclass nautilus_trader.trading.strategy.Strategy and accept the config in __init__.
Subclass nautilus_trader.config.StrategyConfig for the config. StrategyFactory must be able to load its values from JSON.
Put those class names in strategyClass and configClass, and the config values in config. The receiver supplies the module paths.

For each factor, scores come from discovery. Implement the formula on received market events and multiply the raw output by its recorded direction (default +1). The scores measure predictive association with forward returns.`;

export function strategyEvidence(run:any){
  const folds=run.walkForward?.folds;
  const selected=new Set(folds?.map((fold:any)=>fold.selected));
  const kept=eliteCandidates(run).sort((a,b)=>Number(selected.has(a.id))-Number(selected.has(b.id))).slice(-8);
  return kept.map(x=>{
    const r=x.revisions.at(-1);
    const windows=folds?.filter((fold:any)=>fold.selected===x.id).map(({testStartNs,testEndNs,test}:any)=>({testStartNs,testEndNs,test}));
    return {id:x.id,...recordedScores(x),parents:x.parents,...(x.coverage&&{coverage:x.coverage}),...(r?.inputs&&{inputs:r.inputs}),...(r?.evaluationMode?{evaluationMode:r.evaluationMode}:{}),
      ...(r?.revisionId&&{revisionId:r.revisionId}),...(windows&&{walkForward:windows}),
      name:r?.name?.slice(0,120),hypothesis:r?.hypothesis?.slice(0,500),
      formula:r?.formula?.slice(0,1500),source:r?.code?.slice(0,12000)};
  });
}

export function strategyPortfolios(runs:Record<string,any>){
  const orderedRuns=Object.entries(runs).sort(([,a],[,b])=>(b.created??'').localeCompare(a.created??''));
  return orderedRuns.flatMap(([runId,run])=>{
    const entries=Object.entries<any>(run.strategies??{}).reverse();
    if(!entries.length)return [];
    const strategies=entries.map(([id,item])=>{
      const {bundle}=item;
      const plan=item.plan??bundle?.plan??bundle?.strategy?.config?.plan;
      const metrics=bundle?.backtest?.metrics??null;
      return {id,title:plan?.title??null,
        strategyClass:plan?.strategyClass??bundle?.strategy?.strategy_path?.split(':').at(-1)??null,
        status:item.status,target:bundle?.backtestTarget??item.target??null,
        start:metrics?.first??item.start??null,end:metrics?.endExclusive??item.end??null,brief:item.brief??'',error:item.error??null,
        nautilus:bundle?.nautilus??null,sourceCandidates:bundle?.sourceCandidates??[],metrics};
    });
    strategies.sort((a,b)=>(b.end??'').localeCompare(a.end??''));
    return [{runId,runPreset:run.preset,runDirection:run.input?.direction||run.direction||'',strategies}];
  });
}

export async function callTarget(settings:ReceiverSettings,targetId:string, operation:'backtest'|'stage', request:any, taskSignal:AbortSignal, options?:{allowZeroFills?:boolean,includeTerminalReceipt?:boolean}){
  const role=operation==='backtest'?'backtest':'deploy';
  const target=settings.targets.find(x=>x.id===targetId&&x.roles.includes(role));
  if(!target)throw Error('STRATEGY_TARGET_MISSING');
  const signal=AbortSignal.any([taskSignal,AbortSignal.timeout(operation==='backtest'?900_000:45_000)]);
  const command=target.kind==='local'?settings.python:'ssh';
  const args=target.kind==='local'?[receiver,'--profile',target.profile!]:
    ['-F',target.sshConfig!,'-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes',
     '-o','PermitLocalCommand=no','-o','ForwardAgent=no','-o','ForwardX11=no','-o','IdentitiesOnly=yes','-o','ControlPath=none','-o','ConnectTimeout=10','-T',target.alias!,'alphazonai-receive'];
  const requireCashAudit=operation==='backtest'&&target.requireCashAudit===true;
  const requireSessionAudit=operation==='backtest'&&target.requireSessionAudit===true;
  const allowZeroFills=operation==='backtest'&&options?.allowZeroFills===true;
  const includeTerminalReceipt=operation==='backtest'&&options?.includeTerminalReceipt===true;
  const payload={...request,schema:2,kind:operation,allow_zero_fills:allowZeroFills?true:undefined,
    include_terminal_receipt:includeTerminalReceipt?true:undefined,include_settlement_audit:undefined,...(requireCashAudit&&{require_cash_audit:true}),
    ...(requireSessionAudit&&{require_session_audit:true})};
  return await new Promise<any>((resolve,reject)=>{
    const p=spawn(command,args,{signal,stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1'}});
    const fail=(code:string)=>reject(Error(code)); const out:Buffer[]=[]; let n=0, stderr='';
    p.stdout.on('data',d=>{n+=d.length; if(n>2*1024*1024){p.kill();fail('STRATEGY_RECEIPT_INVALID');} else out.push(d);});
    p.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-4096);});
    p.on('error',()=>fail(operation==='backtest'?'STRATEGY_BACKTEST_FAILED':'STRATEGY_PUSH_FAILED'));
    p.stdin.on('error',()=>{});
    p.on('close',code=>{
      if(code!==0){
        if(stderr.includes('No executed orders in backtest'))return fail('STRATEGY_NO_FILLS');
        if(stderr.includes('Source or config differs from evidence'))return fail('STRATEGY_CONFIG_MISMATCH');
        return fail(operation==='backtest'?'STRATEGY_BACKTEST_FAILED':'STRATEGY_PUSH_FAILED');
      }
      let result;
      try{result=JSON.parse(Buffer.concat(out).toString('utf8'));}catch{return fail('STRATEGY_RECEIPT_INVALID');}
      if(result?.schema!==2||result?.kind!==operation||result?.id!==request.id||result?.nautilus!=='1.231.0')return fail('STRATEGY_RECEIPT_INVALID');
      if(operation==='backtest'){
        const metrics=result.metrics, fills=metrics?.filledOrders;
        if(!result.strategy?.strategy_path||!result.strategy?.config_path||typeof result.source!=='string'||!result.source.length||!Number.isSafeInteger(fills)||fills<0)
          return fail('STRATEGY_RECEIPT_INVALID');
        if(fills===0 ? (!allowZeroFills||metrics.disposition!=='completed_no_fills'||!Number.isSafeInteger(metrics.iterations)||metrics.iterations<1)
          : Object.hasOwn(metrics,'disposition'))return fail('STRATEGY_RECEIPT_INVALID');
      }
      if(operation==='backtest'){
        const r=result.metrics.terminalReceipt;
        if(includeTerminalReceipt){
          if(!r||r.version!==1||!Array.isArray(r.orders)||r.orders.length>256||
            !Array.isArray(r.openPositions)||r.openPositions.length>256||
            r.orders.length!==result.metrics.orders||typeof r.flat!=='boolean'||r.flat!==(r.openPositions.length===0)||
            typeof r.allOrdersTerminal!=='boolean'||r.orders.some((o:any)=>!o||typeof o.terminal!=='boolean'||!Array.isArray(o.fills))||
            r.allOrdersTerminal!==r.orders.every((o:any)=>o.terminal)||
            r.orders.reduce((n:number,o:any)=>n+o.fills.length,0)>512||
            r.orders.filter((o:any)=>o.fills.length>0).length!==result.metrics.filledOrders||
            Object.hasOwn(result.metrics,'pnl')||Object.hasOwn(result.metrics,'returns'))
            return fail('STRATEGY_RECEIPT_INVALID');
        }else if(Object.hasOwn(result.metrics,'terminalReceipt'))return fail('STRATEGY_RECEIPT_INVALID');
      }
      if(operation==='backtest'&&Object.hasOwn(result.metrics,'settlementAudit'))return fail('STRATEGY_RECEIPT_INVALID');
      if(requireCashAudit&&(result.metrics?.cashAudit?.version!==1||result.metrics?.cashAudit?.status!=='reconciled'))return fail('STRATEGY_RECEIPT_INVALID');
      const session=result.metrics?.sessionAudit;
      if(requireSessionAudit&&(!session||session.version!==1||session.status!=='reconciled'||
        typeof session.policySha256!=='string'||!/^[0-9a-f]{64}$/.test(session.policySha256)||
        typeof session.coverageSha256!=='string'||!/^[0-9a-f]{64}$/.test(session.coverageSha256)||
        typeof session.calendar!=='string'||!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/.test(session.calendar)||
        !Number.isInteger(session.sessions)||session.sessions<1||session.sessions>256||
        !Number.isSafeInteger(session.fills)||session.fills<result.metrics.filledOrders))return fail('STRATEGY_RECEIPT_INVALID');
      if(operation==='stage'&&(result.status!=='staged'||result.activated!==false||typeof result.instance!=='string'))return fail('STRATEGY_RECEIPT_INVALID');
      resolve(result);
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

import {readdir,stat} from 'node:fs/promises';
import {availableParallelism} from 'node:os';
import {promisify} from 'node:util';
import {execFile,spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {timingSafeEqual} from 'node:crypto';
import {z,type JSONType as JsonValue} from 'zod';

const targetSchema=z.object({
  id:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
  label:z.string().trim().min(1),kind:z.literal('local'),roles:z.tuple([z.literal('backtest')]),
  profile:z.string().startsWith('/'),marketContext:z.string().max(3000).optional(),
});
export type Target=z.infer<typeof targetSchema>;
export type ReceiverSettings={python:string;targets:Target[]};
export const strategyId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const receiver=fileURLToPath(new URL('../quant/strategy_receiver.py',import.meta.url));

export function validateTargets(raw:unknown):Target[] {
  const result=z.array(targetSchema).safeParse(raw);
  if(!result.success||new Set(result.data.map(x=>x.id)).size!==result.data.length)
    throw Error('STRATEGY_TARGET_CONFIG');
  return result.data;
}

export function authorizedStrategyWrite(header:string|undefined,token:string){
  if(!token||typeof header!=='string'||!header.startsWith('Bearer '))return false;
  const a=Buffer.from(header.slice(7)),b=Buffer.from(token);
  return a.length===b.length&&timingSafeEqual(a,b);
}

export type TargetSummary={dates:string[];inputs:string[];barSpecs?:string[];fee:string;latencyNs:number;nameCount:number;
  exitRule?:'deselection'|'close'|'horizon';postOnlyEntry?:true;
  revision:string;catalogDigest?:string;engineDigest?:string;optionStructure?:string;nautilus?:string;error?:string;observationOnly?:true;
  quoteSampling?:{seconds:number;executionMaxAgeNs:number}};
const summaries=new Map<string,{stamp:string;summary:TargetSummary}>();
const inspecting=new Map<string,Promise<TargetSummary[]>>();

async function engineStamp(){
  const root=new URL('../quant/nautilus_ext/',import.meta.url);
  const files=(await readdir(root)).filter(name=>name.endsWith('.py')||/^_alpha_rank.*\.so$/.test(name)).sort();
  return (await Promise.all(['../strategy_receiver.py','../strategy_backtest.py',...files].map(async name=>{
    const info=await stat(new URL(name,root),{bigint:true});
    return [name,info.ino,info.ctimeNs].join(':');
  }))).join('|');
}
const inspect=promisify(execFile);

export async function targetViews({python,targets}:ReceiverSettings){
  const stamp=targets.length?await engineStamp():'';
  const profiles=new Map<string,TargetSummary>(),pending:string[]=[];
  const key=(profile:string)=>python+'\0'+profile;
  await Promise.all([...new Set(targets.map(t=>t.profile))].map(async profile=>{
    const file=await stat(profile,{bigint:true}).catch(()=>undefined);
    // Python reports st_ino as unsigned even on overlay filesystems with the high bit set.
    const revision=file?.isFile()?[BigInt.asUintN(64,file.ino),file.mtimeNs,file.ctimeNs].join('-'):'';
    const cached=summaries.get(key(profile));
    if(cached?.stamp===stamp&&cached.summary.revision===revision)return profiles.set(profile,cached.summary);
    profiles.set(profile,{dates:[],inputs:[],fee:'',latencyNs:0,nameCount:0,revision,error:'STRATEGY_TARGET_CONFIG'});
    if(revision)pending.push(profile);
  }));
  // Cold profiles can contain years of daily selectors. Read independent files concurrently.
  const batches=Array.from({length:Math.min(pending.length,availableParallelism(),4)},():string[]=>[]);
  pending.sort().forEach((profile,i)=>batches[i%batches.length].push(profile));
  await Promise.all(batches.map(async batch=>{
    const id=JSON.stringify([python,stamp,batch.map(p=>[p,profiles.get(p)!.revision])]);
    let task=inspecting.get(id);
    if(!task){
      task=inspect(python,[receiver,'--describe',...batch],{
        maxBuffer:16*1024*1024,timeout:30000,env:{PATH:process.env.PATH,LANG:'C.UTF-8'},
      }).then(({stdout})=>JSON.parse(stdout) as TargetSummary[]).catch(()=>[]).finally(()=>inspecting.delete(id));
      inspecting.set(id,task);
    }
    const rows=await task;
    for(const [i,profile] of batch.entries()){
      const summary=profiles.get(profile)!;
      if(rows[i]?.revision!==summary.revision)continue;
      Object.assign(summary,{error:undefined},rows[i]);
      if(!summary.error||summary.error==='STRATEGY_PLAN_INVALID')summaries.set(key(profile),{stamp,summary});
    }
  }));
  return targets.map(({id,label,roles,profile})=>({id,label,roles,summary:profiles.get(profile)!}));
}

export async function targetSummary(settings:ReceiverSettings,id:string):Promise<TargetSummary>{
  const target=settings.targets.find(t=>t.id===id);
  if(!target)throw Error('STRATEGY_TARGET_MISSING');
  return (await targetViews({python:settings.python,targets:[target]}))[0].summary;
}

type Request={id:string;profileRevision?:string;study:JsonValue;start:string;end:string;research_end:string};
const reasons=new Set(['STRATEGY_RECEIVER_TIMEOUT','STRATEGY_CONFIG_MISMATCH','STRATEGY_BACKTEST_DATES',
  'STRATEGY_TITLE_TOO_LONG','STRATEGY_SOURCE_TOO_LARGE','STRATEGY_CONFIG_TOO_LARGE',
  'STRATEGY_PLAN_INVALID','STRATEGY_FACTOR_ERROR','STRATEGY_RECEIPT_INVALID','STRATEGY_RECEIPT_TOO_LARGE',
  'STRATEGY_TARGET_MISSING','STRATEGY_TARGET_CHANGED','STRATEGY_BACKTEST_FAILED']);

export function receiverProblem(stderr:string){
  try{
    const {code,stage}=JSON.parse(stderr.trim().split('\n').at(-1)!);
    if(reasons.has(code)&&stage==='backtest')return String(code);
  }catch{/* The process may exit before reporting a structured error. */}
  return 'STRATEGY_BACKTEST_FAILED';
}

export async function callTarget(settings:ReceiverSettings,targetId:string,request:Request,taskSignal:AbortSignal){
  const target=settings.targets.find(x=>x.id===targetId&&x.kind==='local'&&x.roles.includes('backtest'));
  if(!target)throw Error('STRATEGY_TARGET_MISSING');
  const seconds=Number(process.env.ALPHA_BACKTEST_TIMEOUT_SECONDS??900);
  if(!Number.isSafeInteger(seconds)||seconds<=0||(seconds+5)*1000>2**31-1)throw Error('STRATEGY_TARGET_CONFIG');
  const timeout=AbortSignal.timeout((seconds+5)*1000);
  const signal=AbortSignal.any([taskSignal,timeout]);
  const payload={...request,schema:3,kind:'backtest'};
  const started=performance.now();
  return new Promise<StudyReceipt>((resolve,reject)=>{
    const p=spawn(settings.python,[receiver,'--profile',target.profile],{signal,stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',
        ALPHA_BACKTEST_TIMEOUT_SECONDS:String(seconds)}});
    const fail=(code:string)=>reject(Error(code));
    let bytes=0, out='', stderr='';
    p.stdout.setEncoding('utf8').on('data',(chunk:string)=>{
      bytes+=Buffer.byteLength(chunk);
      if(bytes>256*1024*1024){p.kill();fail('STRATEGY_RECEIPT_TOO_LARGE');}
      else out+=chunk;
    });
    p.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-4096);});
    p.on('error',()=>fail(timeout.aborted?'STRATEGY_RECEIVER_TIMEOUT':'STRATEGY_BACKTEST_FAILED'));
    p.stdin.on('error',()=>{});
    p.on('close',code=>{
      if(code!==0){
        const problem=receiverProblem(stderr);
        if(problem==='STRATEGY_FACTOR_ERROR'){
          const {detail}=JSON.parse(stderr.trim().split('\n').at(-1)!);
          return reject(Object.assign(Error(problem),{detail}));
        }
        return fail(problem);
      }
      try{
        const report=studyReceipt.parse(JSON.parse(out));
        if(report.id!==request.id)return fail('STRATEGY_RECEIPT_INVALID');
        report.metrics.receiverMs=performance.now()-started;
        resolve(report);
      }catch{fail('STRATEGY_RECEIPT_INVALID');}
    });
    p.stdin.end(JSON.stringify(payload));
  });
}

const count=z.int().nonnegative();
const text=z.string().min(1);
const money=text.nullable();
const mark=z.looseObject({rankIC:z.number().nullable(),selectedMean:z.number().nullable()});
const studyReceipt=z.object({
  schema:z.literal(3),kind:z.literal('backtest'),id:text,nautilus:text,
  metrics:z.looseObject({orders:count,filledOrders:count,positions:count,iterations:count,first:text,endExclusive:text,
    replayMs:z.number().optional(),reportMs:z.number().optional(),receiverMs:z.number().optional(),
    study:z.looseObject({
      factor:z.looseObject({decisions:count,selected:count,ties:count,insufficient:count}),
      coverage:z.looseObject({scheduled:count,quotedDays:count,assigned:count,observed:count}).optional(),
      rank:z.looseObject({askToBid:mark,bidToAsk:mark.optional()}),
      execution:z.record(z.string(),z.json()).optional(),
      costs:z.looseObject({status:text,pnl:z.record(z.string(),text).nullable()}).optional(),
      sessions:z.looseObject({totalReturn:z.number().optional(),netPnl:text.optional(),maxDrawdown:z.number().nullable().optional(),sessions:count,openingBalance:text,latestBalance:money,zeroTradeDays:count,
        mean:z.number().nullable(),stdDev:z.number().nullable(),annualizedSharpe:z.number().nullable(),
        performanceBenchmark:z.looseObject({name:text,totalReturn:z.number().nullable(),excessReturn:z.number().nullable(),
          matched:count,sessions:count}).optional(),
        invalidSessions:z.array(z.object({date:money,reasons:z.array(text)})),
        daily:z.array(z.looseObject({date:text,balance:money,cumulativeReturn:z.number().optional(),drawdown:z.number().optional()})).optional(),
        stability:z.object({blocks:z.array(z.object({first:text,last:text,activeDays:count,netPnl:text})).length(3),
          positiveNet:z.boolean().optional(),positiveExBestDay:z.boolean().optional(),
          worstBlockNet:text,netExBestDay:text,positiveBlocks:count.max(3)}).optional(),
        monthly:z.array(z.object({month:z.string().regex(/^\d{4}-\d{2}$/),sessions:count,zeroTradeDays:count,
          netPnl:text,returnPct:z.number()})).optional()}).optional(),
    }),
  }),
});
export type StudyReceipt=z.infer<typeof studyReceipt>;

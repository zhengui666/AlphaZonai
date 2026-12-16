import {spawn} from 'node:child_process';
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

type Request={id:string;study:JsonValue;start:string;end:string;research_end:string};
const reasons=new Set(['STRATEGY_RECEIVER_TIMEOUT','STRATEGY_CONFIG_MISMATCH','STRATEGY_BACKTEST_DATES',
  'STRATEGY_TITLE_TOO_LONG','STRATEGY_SOURCE_TOO_LARGE','STRATEGY_CONFIG_TOO_LARGE',
  'STRATEGY_PLAN_INVALID','STRATEGY_RECEIPT_INVALID','STRATEGY_TARGET_MISSING','STRATEGY_BACKTEST_FAILED']);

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
  return new Promise<StudyReceipt>((resolve,reject)=>{
    const p=spawn(settings.python,[receiver,'--profile',target.profile],{signal,stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,HOME:process.env.HOME,LANG:'C.UTF-8',OPENBLAS_NUM_THREADS:'1',OMP_NUM_THREADS:'1',
        ALPHA_BACKTEST_TIMEOUT_SECONDS:String(seconds)}});
    const fail=(code:string)=>reject(Error(code)); const out:Buffer[]=[]; let n=0, stderr='';
    p.stdout.on('data',d=>{n+=d.length; if(n>2*1024*1024){p.kill();fail('STRATEGY_RECEIPT_INVALID');} else out.push(d);});
    p.stderr.on('data',d=>{stderr=(stderr+d.toString()).slice(-4096);});
    p.on('error',()=>fail(timeout.aborted?'STRATEGY_RECEIVER_TIMEOUT':'STRATEGY_BACKTEST_FAILED'));
    p.stdin.on('error',()=>{});
    p.on('close',code=>{
      if(code!==0)return fail(receiverProblem(stderr));
      try{
        const report=studyReceipt.parse(JSON.parse(Buffer.concat(out).toString('utf8')));
        if(report.id!==request.id)return fail('STRATEGY_RECEIPT_INVALID');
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
    study:z.looseObject({
      factor:z.looseObject({decisions:count,selected:count,ties:count,insufficient:count}),
      rank:z.looseObject({askToBid:mark,midpoint:mark}),
      execution:z.record(z.string(),z.json()).optional(),
      costs:z.looseObject({status:text,pnl:z.record(z.string(),text).nullable()}).optional(),
      sessions:z.looseObject({sessions:count,openingBalance:text,latestBalance:money,zeroTradeDays:count,
        mean:z.number().nullable(),stdDev:z.number().nullable(),annualizedSharpe:z.number().nullable(),
        invalidSessions:z.array(z.object({date:money,reasons:z.array(text)})),
        daily:z.array(z.looseObject({date:text,balance:money})).optional(),
        monthly:z.array(z.object({month:z.string().regex(/^\d{4}-\d{2}$/),sessions:count,zeroTradeDays:count,
          netPnl:text,returnPct:z.number()})).optional()}).optional(),
    }),
  }),
});
export type StudyReceipt=z.infer<typeof studyReceipt>;

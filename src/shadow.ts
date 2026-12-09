import {randomUUID} from 'node:crypto';
import {defineDocFamily,defineTask,type ConversationId,type TaskId,type Tx} from '@earendil-works/pi-durable';
import {isDeepStrictEqual} from 'node:util';
import type {Window} from './factor-benchmark.ts';
import type {FactorDefinition} from './factor-library.ts';
import type {EvaluationMode,FactorInputs,SignalDirection} from './method.ts';
import type {Runs} from './extension.ts';

export type ShadowPolicy={
  version:'oriented_quartiles_v1';direction:SignalDirection;lower:number;upper:number;
  exit:{kind:'horizon';horizonSeconds:number};
};
type Proposal={id:string;code:string;evaluationMode:EvaluationMode;inputs?:FactorInputs;
  direction?:SignalDirection;operator?:string;parentIds?:string[];policy?:ShadowPolicy;strategyId?:string};
export type ShadowSelectionInput={incumbent:Proposal;proposals:Proposal[]};
type MemberSelection={id:string;policy:ShadowPolicy};
type Deduplication={candidateId:string;referenceId:string;status:'equivalent'|'distinct'|'insufficient_support';
  reason:string;coverage:Record<string,unknown>;rankEquivalent?:boolean};
export type ShadowSelection={status:'ready'|'missing_incumbent'|'incompatible_incumbent'|'no_challengers'|'failed';
  incumbent?:MemberSelection;challengers?:MemberSelection[];decisions?:Deduplication[];detail?:string};

type ShadowSource={catalog:string;data:Record<string,unknown>;barSpec?:string;instrumentField?:string;
  decisionIntervalSeconds:number;maxQuoteAgeSeconds:number;
  warmup:'available_receipt_history_v1';pricing:'native_quote_gross_bps_v1'};
export type ShadowMember={strategyId:string;evidenceId:string;factor:FactorDefinition;evaluationMode:EvaluationMode;policy:ShadowPolicy};
export type ShadowSavedStrategy=ShadowMember & {window:Window;source:ShadowSource};
export const ShadowStrategy=defineDocFamily<ShadowSavedStrategy,ShadowSavedStrategy>({
  kind:'alpha.shadow.strategy_revision',version:1,scope:'session',family:true,
  initial:strategy=>strategy,checkpointWhen:()=>true,
});
type Lock={status:'pending_evidence';evidenceId:string;task:TaskId;window:Window;lockedAtNs:string;
  captureIntervalMs:number;members:ShadowMember[];source:ShadowSource;discoverySnapshotId:string;
  warmupStartNs:string;captures?:{batches:number;rows:number;lastObservedAtNs:string}};
type Result={status:'complete'|'no_eligible_data'|'incomplete_evidence'|'failed';detail?:string;[key:string]:unknown};
export type ShadowCohort= (Pick<ShadowSelection,'detail'|'decisions'> & {incumbentId?:string}) & (
  {status:Exclude<ShadowSelection['status'],'ready'>} |
  (Omit<Lock,'status'> & {status:Lock['status']|Result['status'];summary?:Result})
);
type EvidenceSource=ShadowSource & {runId:string;evidenceId:string;members:ShadowMember[];warmupStartNs:string} & Window;
export type ShadowEvidenceRequest=EvidenceSource & (
  {operation:'capture';captureAtNs:string;captureBeforeNs:string} | {operation:'evaluate'}
);
export type ShadowCapture={rows:number;observedAtNs:string};
export type ShadowEvidenceResult=ShadowCapture|Result|{status:'missed';detail:string};
type EvidenceDriver={shadowEvidence?:(request:ShadowEvidenceRequest,signal:AbortSignal)=>Promise<ShadowEvidenceResult>};
type TaskInput={docId:ConversationId;runId:string;firstCaptureAt:number};
const nsPerMs=1_000_000n;
const nsPerSecond=1_000_000_000n;
const ns=(ms:number)=>BigInt(ms)*nsPerMs;

export function shadowEndNs(value:unknown):string|undefined{
  if(typeof value==='number'&&Number.isSafeInteger(value))return String(value);
  if(typeof value!=='string')return;
  if(/^[+-]?\d{16,}$/.test(value))return String(BigInt(value));
  const match=/^(.*?)(?:\.(\d{1,9}))?(Z|[+-]\d\d:?\d\d)$/i.exec(value);
  const millis=Date.parse(match?match[1]+match[3]:value);
  if(Number.isFinite(millis))return String(ns(millis)+BigInt(match?.[2]?.padEnd(9,'0')??'0'));
}

export function createShadowTask(runs:typeof Runs,driver:EvidenceDriver){
  return defineTask<TaskInput,{phase:'observe';due:number},null>({
    name:'alphazonai.shadow_evidence',version:1,initial:({firstCaptureAt})=>({phase:'observe',due:firstCaptureAt}),
    phases:{observe:async(task,api,ctx)=>{
      const {runId,docId}=task.input,{due}=task.state.checkpoint;
      const cohort=(await api.snapshot(runs,docId,ctx))?.runs[runId]?.shadow as Lock;
      const start=Number(BigInt(cohort.window.startNs)/nsPerMs), end=Number(BigInt(cohort.window.endExclusiveNs)/nsPerMs);
      if(api.now()<due)return api.sleepUntil(due,{phase:'observe',due},ctx);
      const input={runId,evidenceId:cohort.evidenceId,members:cohort.members,warmupStartNs:cohort.warmupStartNs,
        ...cohort.source,...cohort.window};
      const finish=(status:Result['status'],detail?:string,summary?:Result)=>api.commit(async tx=>{
        const shadow=(await tx.doc(runs,docId)).runs[runId].shadow;
        Object.assign(shadow,{status,...(detail&&{detail}),...(summary&&{summary})});
        return {status:'terminal',outcome:{status:'completed',result:null}};
      },ctx);
      try{
        if(!driver.shadowEvidence)return finish('failed','Shadow evidence is unavailable in this evaluator.');
        if(due===end){
          const report=await driver.shadowEvidence({...input,operation:'evaluate'},api.signal);
          if(!('status' in report)||report.status==='missed')throw Error('SHADOW_REPORT_INVALID');
          return finish(report.status,report.detail,report);
        }
        const deadline=Math.min(end,due+cohort.captureIntervalMs);
        const result=await driver.shadowEvidence({...input,operation:'capture',captureAtNs:String(ns(due)),
          captureBeforeNs:String(ns(deadline))},api.signal);
        if('status' in result){
          if(result.status==='failed')return finish('failed',result.detail);
          return finish('incomplete_evidence',result.detail??`Capture missed at ${new Date(due).toISOString()}.`);
        }
        if(BigInt(result.observedAtNs)>=ns(deadline))
          return finish('incomplete_evidence',`Capture missed at ${new Date(due).toISOString()}.`);
        const nextDue=due<start?start:deadline;
        await api.commit(async tx=>{
          const shadow=(await tx.doc(runs,docId)).runs[runId].shadow;
          shadow.captures={batches:(shadow.captures?.batches??0)+1,rows:(shadow.captures?.rows??0)+result.rows,lastObservedAtNs:result.observedAtNs};
          return {status:'sleeping',until:nextDue,checkpoint:{phase:'observe',due:nextDue}};
        },ctx);
      }catch(error){
        api.signal.throwIfAborted();
        return finish('failed',error instanceof Error?error.message:'SHADOW_WORKER_FAILED');
      }
    }},
    abort:(task,api,ctx)=>api.commit(async tx=>{
      const {docId,runId}=task.input;
      const shadow=(await tx.doc(runs,docId)).runs[runId].shadow;
      if(shadow?.status==='pending_evidence')Object.assign(shadow,{status:'incomplete_evidence',detail:'Stopped before evidence completed.'});
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
  });
}

export async function lockShadow(tx:Tx,task:ReturnType<typeof createShadowTask>,input:{
  runId:string;docId:ConversationId;ownerId:TaskId;now:number;config:any;selection:ShadowSelection;
  definitions:FactorDefinition[];savedIncumbent?:ShadowSavedStrategy;incumbentMode?:EvaluationMode;
}):Promise<ShadowCohort>{
  const {config:c,selection,definitions,savedIncumbent}=input;
  const report={...(c.shadowIncumbent&&{incumbentId:c.shadowIncumbent}),...(selection.decisions&&{decisions:selection.decisions})};
  if(selection.status!=='ready')return {...report,status:selection.status,...(selection.detail&&{detail:selection.detail})};
  const source:ShadowSource={
    catalog:c.catalog,data:c.data??{data_cls:'nautilus_trader.model.data:Bar'},
    ...(c.barSpec&&{barSpec:c.barSpec}),...(c.instrumentField&&{instrumentField:c.instrumentField}),
    decisionIntervalSeconds:c.decisionIntervalSeconds??60,maxQuoteAgeSeconds:c.maxQuoteAgeSeconds??c.decisionIntervalSeconds??60,
    warmup:'available_receipt_history_v1',pricing:'native_quote_gross_bps_v1',
  };
  if(savedIncumbent&&!isDeepStrictEqual(savedIncumbent.source,source))
    return {...report,status:'incompatible_incumbent',detail:'The saved strategy uses a different source, decision clock or quote convention.'};
  const lockedAt=ns(input.now), grid=BigInt(source.decisionIntervalSeconds)*nsPerSecond;
  const preparationEnd=[c.end,c.ancestryEndNs,c.benchmarkWindow?.endExclusiveNs,savedIncumbent?.window.endExclusiveNs]
    .map(shadowEndNs).filter((value):value is string=>value!==undefined).map(BigInt)
    .reduce((latest,value)=>value>latest?value:latest,lockedAt+1n);
  const start=(preparationEnd+grid-1n)/grid*grid, end=start+BigInt(c.shadowMinutes)*60n*nsPerSecond;
  const warmupStartNs=shadowEndNs(c.start);
  if(!warmupStartNs||!c.snapshotId||!selection.incumbent||!selection.challengers?.length||end>9_223_372_036_854_775_807n)
    return {...report,status:'failed',detail:'A discovery snapshot, complete selection and supported future interval are required.'};
  const window={startNs:String(start),endExclusiveNs:String(end)};
  const members:ShadowMember[]=[];
  for(const entry of [selection.incumbent,...selection.challengers]){
    const saved=members.length===0?savedIncumbent:undefined;
    const factor=saved?.factor??definitions.find(definition=>definition.id===entry.id);
    if(!factor)return {...report,status:'failed',detail:`Missing factor revision ${entry.id}.`};
    const evaluationMode=saved?.evaluationMode??factor.evaluationMode??(members.length===0?input.incumbentMode:undefined);
    if(!evaluationMode)return {...report,status:'failed',detail:`Missing evaluation mode for ${entry.id}.`};
    if(members.length&&evaluationMode!==members[0].evaluationMode)
      return {...report,status:'failed',detail:`The revision ${entry.id} uses a different evaluation clock.`};
    members.push({factor,evaluationMode,policy:saved?.policy??entry.policy,strategyId:saved?.strategyId??`shadow:${randomUUID()}`,evidenceId:randomUUID()});
  }
  for(const member of members.slice(savedIncumbent?1:0))
    await tx.doc(ShadowStrategy,member.strategyId,{...member,window,source});
  const captureIntervalMs=Math.min(15_000,Math.max(1000,Math.min(source.decisionIntervalSeconds,source.maxQuoteAgeSeconds)*500));
  const firstCaptureAt=Math.max(input.now,Number(start/nsPerMs)-captureIntervalMs);
  const taskId=await tx.createTask(task,{runId:input.runId,docId:input.docId,firstCaptureAt},
    {ownership:{kind:'task',taskId:input.ownerId}});
  return {...report,status:'pending_evidence',task:taskId,evidenceId:randomUUID(),members,source,window,warmupStartNs,
    lockedAtNs:String(lockedAt),captureIntervalMs,discoverySnapshotId:c.snapshotId};
}

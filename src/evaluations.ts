import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {defineDoc,defineDocFamily,defineTask,type Tx,type TaskId} from '@earendil-works/pi-durable';
import type {JsonValue} from '@earendil-works/chord/json';
import {researchScope,scopeFields} from './research-context.ts';
import {FactorIndex,FactorRecord,type FactorEntry} from './factor-library.ts';
import type {BenchmarkResult} from './factor-benchmark.ts';
import type {Coverage,Driver,DriverConfig,EventReport} from './driver.ts';
import {orientScores,minute,type EvaluationMode,type SignalDirection,type Scores} from './method.ts';

type Scope=ReturnType<typeof researchScope>&{data:Record<string,JsonValue>;evaluationMode:EvaluationMode};
type Request={id:string;scope:Scope}&(
  {kind:'event';dropThreshold:number;cooldown:boolean}|
  {kind:'factor';revisionId:string;referenceIds?:string[];directionFrom?:string});
type FactorResult={rawScores:Scores;rawSelectionScores?:Scores;direction?:SignalDirection;scores?:Scores;
  selectionScores?:Scores;coverage?:Record<string,JsonValue>;comparison:BenchmarkResult;
  overlap:'earlier'|'later'|'overlap'|'unknown';scopeMatch:'same'|'changed'|'unknown'};
type Evaluation=Request&{created:string;task:TaskId<null>;status:'queued'|'running'|'completed'|'failed';
  snapshot?:Coverage;previousMeasurement?:{id:string;snapshotId:string;content:'same'|'changed'};result?:FactorResult|EventReport;error?:string;completedAt?:string};
type Summary=Pick<Evaluation,'id'|'created'|'kind'|'status'|'completedAt'|'error'>&{revisionId?:string};
type Input={request:Request;catalog:string;referenceDirections?:Record<string,SignalDirection>;directionSourceStart?:string;direction?:SignalDirection;directionSourceEnd?:string;sourceScope?:Record<string,JsonValue>};
export const EvaluationIndex=defineDoc<{entries:Record<string,Summary>}>({
  kind:'alpha.evaluations',version:1,scope:'session',checkpointWhen:(_value,_ops,info)=>info.deltasSinceBase>=255,initial:()=>({entries:{}}),
});
export const EvaluationRecord=defineDocFamily<Evaluation,Evaluation|null>({
  kind:'alpha.measurement',version:1,scope:'session',family:true,checkpointWhen:()=>true,
  initial:value=>{if(!value)throw Error('EVALUATION_MISSING');return value;},
});

const LastMeasurement=defineDocFamily<{id?:string;snapshotId?:string},null>({
  kind:'alpha.latest.measurement',version:1,scope:'session',family:true,checkpointWhen:()=>true,initial:()=>({}),
});
function invalid(field:string,reason:string):never{throw Object.assign(Error('BAD_REQUEST'),{field,reason});}
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function requestFrom(raw:Record<string,unknown>,mode:EvaluationMode):Request{
  const {kind,id,revisionId,directionFrom,dropThreshold,cooldown=false}=raw;
  if(typeof id!=='string'||!uuid.test(id))invalid('id','INVALID_UUID');
  const fields=new Set(['id','kind',...scopeFields,...(kind==='factor'?['revisionId','directionFrom','referenceIds']:['dropThreshold','cooldown'])]);
  for(const k of Object.keys(raw))if(!fields.has(k))invalid(k,'UNKNOWN_FIELD');
  const base=researchScope(raw);
  if(mode==='time_series'){
    for(const k of ['decisionIntervalSeconds','maxQuoteAgeSeconds'])if(raw[k]!==undefined)invalid(k,'CROSS_SECTIONAL_ONLY');
  }else{
    if(base.targetField)invalid('targetField','TIME_SERIES_ONLY');
    if(base.maxLabelAgeSeconds!==undefined)invalid('maxLabelAgeSeconds','TIME_SERIES_ONLY');
  }
  const clock=base.decisionIntervalSeconds??60;
  const scope={...base,evaluationMode:mode,data:{data_cls:'nautilus_trader.model.data:Bar',...base.data},
    ...(mode==='cross_sectional'&&{decisionIntervalSeconds:clock,maxQuoteAgeSeconds:base.maxQuoteAgeSeconds??clock})};
  if(kind==='event'){
    if(typeof dropThreshold!=='number'||!(dropThreshold>0&&dropThreshold<1))invalid('dropThreshold','FRACTION_REQUIRED');
    if(typeof cooldown!=='boolean')invalid('cooldown','BOOLEAN_REQUIRED');
    return {kind,id,scope,dropThreshold,cooldown};
  }
  if(kind!=='factor')invalid('kind','UNKNOWN_KIND');
  if(typeof revisionId!=='string'||!revisionId)invalid('revisionId','REQUIRED');
  if(directionFrom!==undefined&&(typeof directionFrom!=='string'||!uuid.test(directionFrom)))invalid('directionFrom','INVALID_UUID');
  const ids=raw.referenceIds===undefined?[]:raw.referenceIds;
  if(!Array.isArray(ids)||ids.length>32||ids.some(key=>typeof key!=='string'||!key.trim()||key.length>512))
    invalid('referenceIds','INVALID_REVISION_IDS');
  if(ids.includes(revisionId))invalid('referenceIds','SELF_REFERENCE');
  return {kind,id,scope,revisionId,...(ids.length&&{referenceIds:[...new Set<string>(ids)]}),...(directionFrom&&{directionFrom})};
}

function comparable(scope:Record<string,JsonValue>){
  const {horizon,instrumentField,targetField,evaluationMode,maxLabelAgeSeconds}=scope;
  const data=scope.queryDigest??scope.data??scope.dataSource;
  return {horizon,instrumentField,targetField:evaluationMode==='cross_sectional'?'quote_mid':targetField,
    evaluationMode,data,maxLabelAgeSeconds,...(evaluationMode==='cross_sectional'&&{
      decisionIntervalSeconds:scope.decisionIntervalSeconds,maxQuoteAgeSeconds:scope.maxQuoteAgeSeconds})};
}
function summary(record:Evaluation):Summary{
  const {id,kind,created,status,completedAt,error}=record;
  return {id,kind,created,status,...(completedAt&&{completedAt}),...(error&&{error}),
    ...(record.kind==='factor'&&{revisionId:record.revisionId})};
}

export async function submitEvaluation(tx:Tx,task:ReturnType<typeof createEvaluationTask>,raw:Record<string,unknown>,catalog:string){
  const {entries}=await tx.doc(EvaluationIndex);
  if(typeof raw.id==='string'&&Object.hasOwn(entries,raw.id)&&entries[raw.id].revisionId!==raw.revisionId)throw Error('EVALUATION_ID_CONFLICT');
  let revision:FactorEntry|undefined;
  if(raw.kind==='factor'&&typeof raw.revisionId==='string'){
    if(!Object.hasOwn((await tx.doc(FactorIndex)).entries,raw.revisionId))throw Error('FACTOR_REVISION_MISSING');
    revision=await tx.doc(FactorRecord,raw.revisionId,null);
  }
  const request=requestFrom(raw,revision?.evaluationMode??'time_series');
  const {id}=request;
  if(entries[id]){
    const prior=await tx.doc(EvaluationRecord,id,null);
    const {task,status,created,error,completedAt,snapshot,result,previousMeasurement,...original}=prior;
    if(!isDeepStrictEqual(request,original))
      throw Error('EVALUATION_ID_CONFLICT');
    return id;
  }
  const input:Input={request,catalog};
  if(request.kind==='factor'&&revision){
    if(request.referenceIds){
      const index=await tx.doc(FactorIndex);
      input.referenceDirections={};
      for(const key of request.referenceIds){
        if(!Object.hasOwn(index.entries,key))throw Error('FACTOR_REVISION_MISSING');
        const ref=await tx.doc(FactorRecord,key,null);
        if(ref.evaluationMode!==revision.evaluationMode)invalid('referenceIds','EVALUATION_MODE_MISMATCH');
        if(ref.evaluation?.direction)input.referenceDirections[key]=ref.evaluation.direction;
      }
    }
    if(request.directionFrom){
      if(entries[request.directionFrom]?.revisionId!==request.revisionId)invalid('directionFrom','REVISION_MISMATCH');
      const prev=await tx.doc(EvaluationRecord,request.directionFrom,null);
      const direction=prev.result&&'direction' in prev.result&&prev.result.direction;
      if(prev.status!=='completed'||!direction)invalid('directionFrom','MISSING_DIRECTION');
      if(!isDeepStrictEqual(comparable(prev.scope),comparable(request.scope)))invalid('directionFrom','SCOPE_MISMATCH');
      input.direction=direction;
      const end=prev.snapshot?.queryWindow?.endExclusiveNs??prev.snapshot?.endExclusiveNs;
      if(end)input.directionSourceEnd=end;
      const start=prev.snapshot?.queryWindow?.startNs??prev.snapshot?.startNs;
      if(start)input.directionSourceStart=start;
      const targetField=prev.snapshot?.targetField;
      const queryDigest=prev.snapshot?.provenance?.queryDigest;
      input.sourceScope={...prev.scope,...(targetField&&{targetField}),...(queryDigest&&{queryDigest})};
    }else{
      if(revision.evaluation?.direction)input.direction=revision.evaluation.direction;
      if(revision.sourceEndNs)input.directionSourceEnd=revision.sourceEndNs;
      if(revision.evaluation){
        input.sourceScope=revision.evaluation.scope;
        const d=input.sourceScope.discoveryWindow;
        if(d&&typeof d==='object'&&'startNs' in d&&typeof d.startNs==='string')input.directionSourceStart=d.startNs;
      }
    }
  }
  const job=await tx.createTask(task,input,{ownership:{kind:'conversation'}});
  const record:Evaluation={...request,status:'queued',created:new Date().toISOString(),task:job};
  await tx.doc(EvaluationRecord,id,record);
  entries[id]=summary(record);
  return id;
}

async function measure(driver:Driver,input:Input,revision:FactorEntry|undefined,references:FactorEntry[],snapshot:Coverage,config:DriverConfig,signal:AbortSignal){
  const {request,direction,sourceScope,directionSourceEnd}=input;
  if(request.kind==='event'){
    if(!driver.event)throw Error('EVENT_UNAVAILABLE');
    const options={dropThreshold:request.dropThreshold,cooldown:request.cooldown};
    const result=await driver.event(config,options,signal);
    if(!isDeepStrictEqual(result.condition,{...options,horizon:config.horizon,targetField:config.targetField}))
      throw Error('EVENT_CONDITION_MISMATCH');
    return result;
  }
  if(!revision||!driver.compare)throw Error('COMPARISON_UNAVAILABLE');
  const scope={...request.scope,...(config.targetField&&{targetField:config.targetField}),
    ...(sourceScope?.queryDigest&&{queryDigest:snapshot.provenance?.queryDigest})};
  const scopeMatch=!sourceScope?'unknown':isDeepStrictEqual(comparable(sourceScope),comparable(scope))?'same':'changed';
  if(request.directionFrom&&scopeMatch!=='same')throw Error('DIRECTION_SCOPE_CHANGED');
  const {code,inputs,id,evaluationMode}=revision;
  const baselines=references.map(({id,code,inputs})=>({id,kind:'baseline' as const,code,inputs}));
  const comparison=await driver.compare([...baselines,{id,kind:'candidate',code,inputs,...(direction&&{direction})}],
    {...config,benchmarkComparisons:'all',directions:input.referenceDirections},signal,evaluationMode);
  const factor=comparison.standalone.find(f=>f.id===id);
  if(!factor?.rawScores)throw Error(factor?.failure??comparison.failure??'SCORE_UNAVAILABLE');
  const {rawScores,rawSelectionScores,coverage}=factor;
  const start=snapshot.queryWindow?.startNs??snapshot.startNs;
  const end=snapshot.queryWindow?.endExclusiveNs??snapshot.endExclusiveNs;
  return {
    rawScores,...(rawSelectionScores&&{rawSelectionScores}),...(direction&&orientScores(rawScores,direction,rawSelectionScores)),
    ...(coverage&&{coverage}),comparison,
    overlap:!start||!directionSourceEnd?'unknown':BigInt(start)>=BigInt(directionSourceEnd)?'later':
      end&&input.directionSourceStart&&BigInt(end)<=BigInt(input.directionSourceStart)?'earlier':'overlap',
    scopeMatch,
  } satisfies FactorResult;
}

async function finish(tx:Tx,id:string,now:number,error?:string,result?:Evaluation['result']){
  const record=await tx.doc(EvaluationRecord,id,null);
  record.status=error?'failed':'completed';
  if(error)record.error=error;
  if(result)record.result=result;
  const snapshot=record.snapshot;
  if(result&&snapshot?.snapshotId&&record.kind==='factor'){
    const key=createHash('sha256').update(JSON.stringify([record.revisionId,snapshot.queryWindow??[snapshot.startNs,snapshot.endExclusiveNs],
      comparable({...record.scope,targetField:snapshot.targetField??null,queryDigest:snapshot.provenance?.queryDigest??null})])).digest('hex');
    const last=await tx.doc(LastMeasurement,key,null);
    if(last.id&&last.snapshotId)record.previousMeasurement={id:last.id,snapshotId:last.snapshotId,
      content:last.snapshotId===snapshot.snapshotId?'same':'changed'};
    last.id=record.id;
    last.snapshotId=snapshot.snapshotId;
  }
  record.completedAt=new Date(now).toISOString();
  (await tx.doc(EvaluationIndex)).entries[id]=summary(record);
  return {status:'terminal',outcome:error?{status:'failed' as const,error:{message:error}}:{status:'completed' as const,result:null}} as const;
}

export async function reconcileEvaluations(tx:Tx,id?:string){
  const {entries}=await tx.doc(EvaluationIndex);
  for(const e of id?[entries[id]]:Object.values(entries)){
    if(!e||e.status==='completed'||e.status==='failed')continue;
    const record=await tx.doc(EvaluationRecord,e.id,null);
    const task=await tx.task(record.task);
    if(!task||task.state.status==='terminal')await finish(tx,e.id,task?.endedAt??Date.now(),
      task?'TASK_'+task.state.outcome!.status.toUpperCase():'TASK_ORPHANED');
  }
}

export function createEvaluationTask(driver:Driver){
  return defineTask<Input,{phase:'measure';attempt:number},null>({
    name:'alpha.evaluate',version:1,initial:()=>({phase:'measure',attempt:0}),
    phases:{measure:async(task,api,ctx)=>{
      const input=task.input,{request}=input,{id,scope}=request;
      const config:DriverConfig={...scope,id:'evaluation-'+id,catalog:input.catalog,
        rules:{nanLimit:minute.nanLimit},benchmarkPhase:'evaluation'};
      let result:Evaluation['result'],failure:string|undefined;
      try{
        const revision=request.kind==='factor'?await api.snapshot(FactorRecord,request.revisionId,ctx):undefined;
        const references=request.kind==='factor'?await Promise.all((request.referenceIds??[]).map(async key=>{
          const ref=await api.snapshot(FactorRecord,key,ctx);
          if(!ref)throw Error('FACTOR_REVISION_MISSING');
          return ref;
        })):[];
        const snapshot=await driver.prepare(config,api.signal);
        await api.commit(async tx=>{
          const record=await tx.doc(EvaluationRecord,id,null);
          if(record.snapshot&&record.snapshot.snapshotId!==snapshot.snapshotId)throw Error('SNAPSHOT_CHANGED');
          record.status='running';
          record.snapshot=snapshot;
          (await tx.doc(EvaluationIndex)).entries[id]=summary(record);
          return undefined;
        },ctx);
        result=await measure(driver,input,revision,references,snapshot,{...config,...snapshot,featureColumns:snapshot.columns},api.signal);
      }catch(error){
        api.signal.throwIfAborted();
        failure=error instanceof Error?error.message:'EVALUATION_FAILED';
        if(failure==='QUANT_WORKER_FAILED'&&task.state.checkpoint.attempt===0)
          return api.commit(()=>({status:'running',checkpoint:{phase:'measure',attempt:1}}),ctx);
      }finally{
        await driver.release?.(config.id).catch(error=>api.report(error));
      }
      return api.commit(tx=>finish(tx,id,api.now(),failure,result),ctx);
    }},
    abort:(task,api,ctx)=>api.commit(async tx=>{
      await finish(tx,task.input.request.id,api.now(),'ABORTED');
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
  });
}

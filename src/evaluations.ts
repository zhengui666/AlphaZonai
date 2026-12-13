import {insufficientData} from './run-results.ts';
import {registerWindow,type Exposure} from './run-state.ts';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {tableRecord,workflowJob,type Tx,type JobId} from './store.ts';
import type {JSONType as JsonValue} from 'zod';
import {researchScope,scopeFields} from './research-context.ts';
import {FactorRecord,type FactorEntry} from './factor-library.ts';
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
type Evaluation=Request&{created:string;task:JobId<null>;status:'queued'|'running'|'completed'|'failed';
  snapshot?:Coverage;exposure?:Exposure;previousMeasurement?:{id:string;snapshotId:string;content:'same'|'changed'};result?:FactorResult|EventReport;error?:string;completedAt?:string};
type Summary=Pick<Evaluation,'id'|'created'|'kind'|'status'|'completedAt'|'error'>&{revisionId?:string};
type Input={request:Request;catalog:string;controlDirections?:Record<string,SignalDirection>;referenceDirections?:Record<string,SignalDirection>;directionSourceStart?:string;direction?:SignalDirection;directionSourceEnd?:string;sourceScope?:Record<string,JsonValue>};
export const EvaluationIndex=tableRecord<{entries:Record<string,Summary>}>({
  table:'evaluations',initial:()=>({entries:{}}),
});
export const EvaluationRecord=tableRecord<Evaluation,Evaluation|null>({
  table:'measurements',
  initial:value=>{if(!value)throw Error('EVALUATION_MISSING');return value;},
});

const LastMeasurement=tableRecord<{id?:string;snapshotId?:string},null>({
  table:'latest_measurements',initial:()=>({}),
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
  return {horizon,instrumentField:instrumentField??null,targetField:evaluationMode==='cross_sectional'?'quote_mid':targetField,
    evaluationMode,data,maxLabelAgeSeconds,...(evaluationMode==='cross_sectional'&&{
      decisionIntervalSeconds:scope.decisionIntervalSeconds,maxQuoteAgeSeconds:scope.maxQuoteAgeSeconds})};
}
function summary(record:Evaluation):Summary{
  const {id,kind,created,status,completedAt,error}=record;
  return {id,kind,created,status,...(completedAt&&{completedAt}),...(error&&{error}),
    ...(record.kind==='factor'&&{revisionId:record.revisionId})};
}

function controlDirections(standalone:BenchmarkResult['standalone']){
  return Object.fromEntries(standalone.flatMap(f=>f.kind==='control'&&f.version==='2'&&f.direction?[[f.id,f.direction]]:[]));
}

// Read the measured revision's own discovery group, never a later revision or the confirmation window.
function discoveryControls(tx:Tx,revision:FactorEntry){
  if(!revision.runId||!revision.candidateId)return;
  const row=tx.db.prepare(`SELECT json_extract(b.value,'$.discovery.standalone') AS factors
    FROM candidates c JOIN generations g USING(run_id,generation), json_each(g.data,'$.benchmarks') b
    WHERE c.run_id=? AND c.candidate_id=? AND json_extract(b.value,'$.evaluationMode')=?
      AND (json_extract(c.data,'$.revisions[#-1].libraryId')=? OR EXISTS (
        SELECT 1 FROM json_each(b.value,'$.discovery.standalone') f
        WHERE json_extract(f.value,'$.kind')='baseline' AND json_extract(f.value,'$.id')=?))`)
    .get(revision.runId,revision.candidateId,revision.evaluationMode,revision.id,revision.revisionId);
  if(row?.factors)return controlDirections(JSON.parse(String(row.factors)));
}

async function resolveInput(tx:Tx,raw:Record<string,unknown>,catalog:string):Promise<Input|string>{
  const {entries}=await tx.edit(EvaluationIndex);
  if(typeof raw.id==='string'&&Object.hasOwn(entries,raw.id)&&entries[raw.id].revisionId!==raw.revisionId)throw Error('EVALUATION_ID_CONFLICT');
  let revision:FactorEntry|undefined;
  if(raw.kind==='factor'&&typeof raw.revisionId==='string'){
    revision=await tx.edit(FactorRecord,raw.revisionId,null);
  }
  const request=requestFrom(raw,revision?.evaluationMode??'time_series');
  const {id}=request;
  if(entries[id]){
    const prior=await tx.edit(EvaluationRecord,id,null);
    const {task,status,created,error,completedAt,snapshot,result,exposure,previousMeasurement,...original}=prior;
    if(!isDeepStrictEqual(request,original))
      throw Error('EVALUATION_ID_CONFLICT');
    return id;
  }
  const input:Input={request,catalog};
  if(request.kind==='factor'&&revision){
    if(request.referenceIds){
      input.referenceDirections={};
      for(const key of request.referenceIds){
        const ref=await tx.edit(FactorRecord,key,null);
        if(ref.evaluationMode!==revision.evaluationMode)invalid('referenceIds','EVALUATION_MODE_MISMATCH');
        if(ref.evaluation?.direction)input.referenceDirections[key]=ref.evaluation.direction;
      }
    }
    if(request.directionFrom){
      if(entries[request.directionFrom]?.revisionId!==request.revisionId)invalid('directionFrom','REVISION_MISMATCH');
      const prev=await tx.edit(EvaluationRecord,request.directionFrom,null);
      const direction=prev.result&&'direction' in prev.result&&prev.result.direction;
      if(prev.status!=='completed'||!direction)invalid('directionFrom','MISSING_DIRECTION');
      if(!isDeepStrictEqual(comparable(prev.scope),comparable(request.scope)))invalid('directionFrom','SCOPE_MISMATCH');
      input.direction=direction;
      if(prev.result&&'comparison' in prev.result)input.controlDirections=controlDirections(prev.result.comparison.standalone);
      const end=prev.snapshot?.queryWindow?.endExclusiveNs??prev.snapshot?.endExclusiveNs;
      if(end)input.directionSourceEnd=end;
      const start=prev.snapshot?.queryWindow?.startNs??prev.snapshot?.startNs;
      if(start)input.directionSourceStart=start;
      const targetField=prev.snapshot?.targetField;
      const queryDigest=prev.snapshot?.provenance?.queryDigest;
      input.sourceScope={...prev.scope,...(targetField&&{targetField}),...(queryDigest&&{queryDigest})};
    }else{
      if(revision.evaluation?.direction){
        input.direction=revision.evaluation.direction;
        input.controlDirections=discoveryControls(tx,revision);
      }
      if(revision.sourceEndNs)input.directionSourceEnd=revision.sourceEndNs;
      if(revision.evaluation){
        input.sourceScope=revision.evaluation.scope;
        const d=input.sourceScope.discoveryWindow;
        if(d&&typeof d==='object'&&'startNs' in d&&typeof d.startNs==='string')input.directionSourceStart=d.startNs;
      }
    }
  }
  return input;
}

type EvaluateTask=ReturnType<typeof createEvaluationTask>;
export async function submitEvaluation(tx:Tx,task:EvaluateTask,raw:Record<string,unknown>,catalog:string){
  return (await submitEvaluationBatch(tx,task,[raw],catalog))[0];
}

export async function submitEvaluationBatch(tx:Tx,task:EvaluateTask,items:unknown,catalog:string){
  if(!Array.isArray(items)||!items.length)invalid('items','NONEMPTY_ARRAY_REQUIRED');
  const ids:string[]=[],groups:Input[][]=[];
  for(const raw of items){
    if(!raw||typeof raw!=='object'||Array.isArray(raw))invalid('items','OBJECT_REQUIRED');
    const input=await resolveInput(tx,raw,catalog);
    const id=typeof input==='string'?input:input.request.id;
    if(ids.includes(id))invalid('id','DUPLICATE_ID');
    ids.push(id);
    if(typeof input==='string')continue;
    const group=groups.find(([first])=>isDeepStrictEqual(first.request.scope,input.request.scope));
    if(group)group.push(input);
    else groups.push([input]);
  }
  const {entries}=await tx.edit(EvaluationIndex);
  for(const group of groups){
    const [first,...others]=group;
    const job=await tx.enqueue(task,others.length?{...first,others}:first);
    for(const {request} of group){
      const record:Evaluation={...request,status:'queued',created:new Date().toISOString(),task:job};
      await tx.edit(EvaluationRecord,request.id,record);
      entries[request.id]=summary(record);
    }
  }
  return ids;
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
  const problem=insufficientData(snapshot,request.scope.evaluationMode);
  if(problem)throw Error(problem);
  const scope={...request.scope,...(config.targetField&&{targetField:config.targetField}),
    ...(sourceScope?.queryDigest&&{queryDigest:snapshot.provenance?.queryDigest})};
  const scopeMatch=!sourceScope?'unknown':isDeepStrictEqual(comparable(sourceScope),comparable(scope))?'same':'changed';
  if(request.directionFrom&&scopeMatch!=='same')throw Error('DIRECTION_SCOPE_CHANGED');
  const {code,inputs,id,evaluationMode}=revision;
  const baselines=references.map(({id,code,inputs})=>({id,kind:'baseline' as const,code,inputs}));
  const directions={...input.referenceDirections,...(scopeMatch==='same'&&input.controlDirections)};
  const comparison=await driver.compare([...baselines,{id,kind:'candidate',code,inputs,...(direction&&{direction})}],
    {...config,benchmarkComparisons:'all',directions},signal,evaluationMode);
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
  const record=await tx.edit(EvaluationRecord,id,null);
  record.status=error?'failed':'completed';
  if(error)record.error=error;
  if(result)record.result=result;
  const snapshot=record.snapshot;
  const window=snapshot?.queryWindow??(snapshot?.startNs&&snapshot.endExclusiveNs?
    {startNs:snapshot.startNs,endExclusiveNs:snapshot.endExclusiveNs}:undefined);
  if(result&&window)record.exposure=await registerWindow(tx,id,'evaluation',window,snapshot?.provenance?.queryDigest);
  if(result&&snapshot?.snapshotId&&record.kind==='factor'){
    const key=createHash('sha256').update(JSON.stringify([record.revisionId,snapshot.queryWindow??[snapshot.startNs,snapshot.endExclusiveNs],
      comparable({...record.scope,targetField:snapshot.targetField??null,queryDigest:snapshot.provenance?.queryDigest??null})])).digest('hex');
    const last=await tx.edit(LastMeasurement,key,null);
    if(last.id&&last.snapshotId)record.previousMeasurement={id:last.id,snapshotId:last.snapshotId,
      content:last.snapshotId===snapshot.snapshotId?'same':'changed'};
    last.id=record.id;
    last.snapshotId=snapshot.snapshotId;
  }
  record.completedAt=new Date(now).toISOString();
  (await tx.edit(EvaluationIndex)).entries[id]=summary(record);
  return {status:'terminal',outcome:error?{status:'failed' as const,error:{message:error}}:{status:'completed' as const,result:null}} as const;
}

export async function reconcileEvaluations(tx:Tx,id?:string){
  const {entries}=await tx.edit(EvaluationIndex);
  for(const e of id?[entries[id]]:Object.values(entries)){
    if(!e||e.status==='completed'||e.status==='failed')continue;
    const record=await tx.edit(EvaluationRecord,e.id,null);
    const task=await tx.job(record.task);
    if(!task||task.state.status==='terminal')await finish(tx,e.id,task?.endedAt??Date.now(),
      task?'TASK_'+task.state.outcome!.status.toUpperCase():'TASK_ORPHANED');
  }
}

export function createEvaluationTask(driver:Driver){
  return workflowJob<Input & {others?:Input[]},{phase:'measure';retried:string[]},null>({
    name:'alpha.evaluate',initial:()=>({phase:'measure',retried:[]}),
    phases:{measure:async(task,api,ctx)=>{
      const inputs=[task.input,...task.input.others??[]];
      const {scope,id}=task.input.request;
      const config:DriverConfig={...scope,id:'evaluation-'+id,catalog:task.input.catalog,
        rules:{nanLimit:minute.nanLimit},benchmarkPhase:'evaluation'};
      const {retried}=task.state.checkpoint;
      let preparation:Promise<Coverage>|undefined;
      let snapshotId:string|undefined,failed:string|undefined;
      try{
        for(const input of inputs){
          const {request}=input,key=request.id;
          const current=await api.snapshot(EvaluationRecord,key,ctx);
          snapshotId??=current?.snapshot?.snapshotId;
          if(current?.status==='failed')failed??=current.error;
          if(current?.status==='completed'||current?.status==='failed')continue;
          let snapshot:Coverage|undefined;
          let result:Evaluation['result'],failure:string|undefined;
          try{
            const revision=request.kind==='factor'?await api.snapshot(FactorRecord,request.revisionId,ctx):undefined;
            const references=request.kind==='factor'?await Promise.all((request.referenceIds??[]).map(async refId=>{
              const ref=await api.snapshot(FactorRecord,refId,ctx);
              if(!ref)throw Error('FACTOR_REVISION_MISSING');
              return ref;
            })):[];
            preparation??=driver.prepare(config,api.signal);
            snapshot=await preparation;
            const prepared=snapshot;
            if(snapshotId&&snapshotId!==prepared.snapshotId)throw Error('SNAPSHOT_CHANGED');
            await api.transaction(async tx=>{
              const record=await tx.edit(EvaluationRecord,key,null);
              record.status='running';
              record.snapshot=prepared;
              (await tx.edit(EvaluationIndex)).entries[key]=summary(record);
            },ctx);
            result=await measure(driver,input,revision,references,snapshot,{...config,...snapshot,featureColumns:snapshot.columns},api.signal);
          }catch(error){
            api.signal.throwIfAborted();
            failure=error instanceof Error?error.message:'EVALUATION_FAILED';
            const retry=snapshot?key:'prepare';
            if(failure==='QUANT_WORKER_FAILED'&&!retried.includes(retry))
              return api.commit(()=>({status:'running',checkpoint:{phase:'measure',retried:[...retried,retry]}}),ctx);
            failed??=failure;
          }
          await api.transaction(tx=>finish(tx,key,api.now(),failure,result),ctx);
        }
      }finally{
        await driver.release?.(config.id).catch(error=>api.report(error));
      }
      return api.commit(()=>({status:'terminal',outcome:failed?{status:'failed',error:{message:failed}}:{status:'completed',result:null}}),ctx);
    }},
    abort:(task,api,ctx)=>api.commit(async tx=>{
      for(const {request} of [task.input,...task.input.others??[]]){
        const record=await tx.edit(EvaluationRecord,request.id,null);
        if(record.status==='queued'||record.status==='running')await finish(tx,request.id,api.now(),'ABORTED');
      }
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
  });
}

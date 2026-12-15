import {insufficientData} from './run-results.ts';
import {ScoreResourceError} from './score-resources.ts';
import {registerWindow,type Exposure} from './run-state.ts';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {tableRecord,workflowJob,type Tx,type JobId} from './store.ts';
import type {JSONType as JsonValue} from 'zod';
import {askToBidTarget,researchScope,scopeFields} from './research-context.ts';
import {FactorRecord,type FactorEntry} from './factor-library.ts';
import type {BenchmarkFactor,BenchmarkResult} from './factor-benchmark.ts';
import type {Coverage,Driver,DriverConfig,EventReport} from './driver.ts';
import {orientScores,minute,type EvaluationMode,type SignalDirection,type Scores} from './method.ts';

type Scope=ReturnType<typeof researchScope>&{data:Record<string,JsonValue>;evaluationMode:EvaluationMode};
type Request={id:string;scope:Scope}&(
  {kind:'event';dropThreshold:number;cooldown:boolean}|
  {kind:'factor';revisionId:string;referenceIds?:string[];directionFrom?:string});
type FactorResult={rawScores:Scores;rawSelectionScores?:Scores;direction?:SignalDirection;scores?:Scores;
  selectionScores?:Scores;coverage?:Record<string,JsonValue>;comparison:BenchmarkResult;
  overlap:'earlier'|'later'|'overlap'|'unknown';scopeMatch:'same'|'changed'|'unknown';controlDirectionSource?:'original_universe'};
type Measurement={result?:FactorResult|EventReport;error?:string;detail?:string;coverage?:FactorResult['coverage'];diagnosticComparison?:BenchmarkResult};
type Evaluation=Request&Measurement&{created:string;task:JobId<null>;status:'queued'|'running'|'completed'|'failed';
  snapshot?:Coverage;exposure?:Exposure;previousMeasurement?:{id:string;snapshotId:string;content:'same'|'changed'};completedAt?:string};
type Summary=Pick<Evaluation,'id'|'created'|'kind'|'status'|'completedAt'|'error'>&{revisionId?:string};
type Input={request:Request;catalog:string;controlDirections?:Record<string,SignalDirection>;referenceDirections?:Record<string,SignalDirection>;
  changedUniverse?:boolean;directionSourceStart?:string;direction?:SignalDirection;directionSourceEnd?:string;sourceScope?:Record<string,JsonValue>};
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
  if(kind==='event')for(const key of ['warmupSeconds','labelClockNs','decisionRoster'])if(raw[key]!==undefined)invalid(key,'FACTOR_ONLY');
  const base=researchScope(raw,mode);
  if(kind==='event'){
    for(const k of ['decisionIntervalSeconds','maxQuoteAgeSeconds'])if(raw[k]!==undefined)invalid(k,'CROSS_SECTIONAL_ONLY');
  }
  const scope={...base,evaluationMode:mode,data:{data_cls:'nautilus_trader.model.data:Bar',...base.data}};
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

function withUnits(scope:Scope,snapshot?:Coverage){
  return {...scope,fieldUnits:{...snapshot?.fieldUnits,...scope.fieldUnits}};
}
function comparable(scope:Record<string,JsonValue>,data=scope.queryDigest??scope.data??scope.dataSource){
  const {horizon,instrumentField,targetField,evaluationMode,maxLabelAgeSeconds,warmupSeconds,labelClockNs,decisionRoster}=scope;
  const units=Object.entries(scope.fieldUnits??{});
  const quotes=evaluationMode==='cross_sectional'&&!labelClockNs;
  return {horizon,instrumentField:instrumentField??null,targetField:quotes&&targetField!==askToBidTarget?'quote_mid':targetField,
    ...(units.length&&{fieldUnits:Object.fromEntries(units.sort(([a],[b])=>a<b?-1:a>b?1:0))}),
    evaluationMode,data,maxLabelAgeSeconds,warmupSeconds,labelClockNs,decisionRoster,...(quotes&&{
      decisionIntervalSeconds:scope.decisionIntervalSeconds,maxQuoteAgeSeconds:scope.maxQuoteAgeSeconds})};
}
// A midpoint diagnostic changes the snapshot, but leaves native signal and control directions intact.
function measurementScope(scope:Record<string,JsonValue>){
  return {...comparable(scope),decisionIntervalSeconds:scope.decisionIntervalSeconds,maxQuoteAgeSeconds:scope.maxQuoteAgeSeconds};
}
function summary(tx:Tx,id:string):Summary|undefined{
  const row=tx.db.prepare('SELECT data FROM evaluations WHERE id=?').get(id);
  if(row)return JSON.parse(String(row.data));
}
function indexEvaluation(tx:Tx,record:Evaluation){
  const {id,kind,created,status,completedAt,error}=record;
  const entry:Summary={id,kind,created,status,...(completedAt&&{completedAt}),...(error&&{error}),
    ...(record.kind==='factor'&&{revisionId:record.revisionId})};
  tx.db.prepare(`INSERT INTO evaluations(id,data) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET data=excluded.data,revision=revision+1 WHERE data<>excluded.data`).run(id,JSON.stringify(entry));
}

function controlDirections(standalone:BenchmarkResult['standalone']){
  return Object.fromEntries(standalone.flatMap(f=>f.kind==='control'&&f.version==='2'&&f.direction?[[f.id,f.direction]]:[]));
}

// A native identifier includes the venue and, for bars, interval, price and aggregation source.
function marketQuery({identifiers,...query}:Scope['data']){
  if(!Array.isArray(identifiers)||!identifiers.length)return;
  const type=query.data_cls;
  if(typeof type!=='string'||!(type.startsWith('nautilus_trader.model.data:')||['Bar','TradeTick','QuoteTick'].includes(type)))return;
  let stream:string|undefined;
  for(const id of identifiers){
    if(typeof id!=='string')return;
    const split=id.lastIndexOf('.');
    if(split<1||split===id.length-1)return;
    const suffix=id.slice(split);
    if(stream&&stream!==suffix)return;
    stream=suffix;
  }
  return {query,stream};
}

// Read the measured revision's own discovery group, never a later revision or the confirmation window.
function discoveryControls(tx:Tx,revision:FactorEntry,data:Scope['data']){
  if(!revision.runId||!revision.candidateId)return;
  const row=tx.db.prepare(`SELECT json_extract(b.value,'$.discovery.standalone') AS factors,json_extract(r.data,'$.input.data') AS source
    FROM candidates c JOIN generations g USING(run_id,generation) LEFT JOIN runs r ON r.id=c.run_id, json_each(g.data,'$.benchmarks') b
    WHERE c.run_id=? AND c.candidate_id=? AND json_extract(b.value,'$.evaluationMode')=?
      AND (json_extract(c.data,'$.revisions[#-1].libraryId')=? OR EXISTS (
        SELECT 1 FROM json_each(b.value,'$.discovery.standalone') f
        WHERE json_extract(f.value,'$.kind')='baseline' AND json_extract(f.value,'$.id')=?))`)
    .get(revision.runId,revision.candidateId,revision.evaluationMode,revision.id,revision.revisionId);
  if(!row?.factors)return;
  const source=row.source&&JSON.parse(String(row.source));
  const query=source&&!isDeepStrictEqual(source.identifiers,data.identifiers)&&marketQuery(data);
  return {controlDirections:controlDirections(JSON.parse(String(row.factors))),
    ...(query&&isDeepStrictEqual(query,marketQuery(source))&&{changedUniverse:true})};
}

async function resolveInput(tx:Tx,raw:Record<string,unknown>,catalog:string):Promise<Input|string>{
  const existing=typeof raw.id==='string'&&summary(tx,raw.id);
  if(existing&&existing.revisionId!==raw.revisionId)throw Error('EVALUATION_ID_CONFLICT');
  let revision:FactorEntry|undefined;
  if(raw.kind==='factor'&&typeof raw.revisionId==='string'){
    revision=await tx.edit(FactorRecord,raw.revisionId,null);
  }
  const request=requestFrom(raw,revision?.evaluationMode??'time_series');
  const {id}=request;
  if(existing){
    const prior=await tx.edit(EvaluationRecord,id,null);
    const {task,status,created,error,detail,coverage,completedAt,snapshot,result,diagnosticComparison,exposure,previousMeasurement,...original}=prior;
    if(!isDeepStrictEqual(request,original))
      throw Error('EVALUATION_ID_CONFLICT');
    return id;
  }
  const input:Input={request,catalog};
  if(request.kind==='factor'&&revision){
    // Re-measuring a revision never learns a new direction or changes its original dates.
    input.directionSourceEnd=revision.sourceEndNs;
    const d=revision.evaluation?.scope.discoveryWindow;
    if(d&&typeof d==='object'&&'startNs' in d&&typeof d.startNs==='string')input.directionSourceStart=d.startNs;
    if(request.referenceIds){
      input.referenceDirections={};
      for(const key of request.referenceIds){
        const ref=await tx.edit(FactorRecord,key,null);
        if(ref.evaluationMode!==revision.evaluationMode)invalid('referenceIds','EVALUATION_MODE_MISMATCH');
        if(ref.evaluation?.direction)input.referenceDirections[key]=ref.evaluation.direction;
      }
    }
    if(request.directionFrom){
      if(summary(tx,request.directionFrom)?.revisionId!==request.revisionId)invalid('directionFrom','REVISION_MISMATCH');
      const prev=await tx.edit(EvaluationRecord,request.directionFrom,null);
      const direction=prev.result&&'direction' in prev.result&&prev.result.direction;
      if(prev.status!=='completed'||!direction)invalid('directionFrom','MISSING_DIRECTION');
      if(!isDeepStrictEqual(measurementScope(prev.scope),measurementScope(request.scope)))invalid('directionFrom','SCOPE_MISMATCH');
      input.direction=direction;
      if(prev.result&&'comparison' in prev.result){
        input.controlDirections=controlDirections(prev.result.comparison.standalone);
        if(prev.result.controlDirectionSource)input.changedUniverse=true;
      }
      const targetField=prev.snapshot?.targetField;
      const queryDigest=prev.snapshot?.provenance?.queryDigest;
      input.sourceScope={...withUnits(prev.scope,prev.snapshot),...(targetField&&{targetField}),...(queryDigest&&{queryDigest})};
    }else{
      if(revision.evaluation?.direction){
        input.direction=revision.evaluation.direction;
        Object.assign(input,discoveryControls(tx,revision,request.scope.data));
      }
      input.sourceScope=revision.evaluation?.scope;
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
  for(const group of groups){
    const [first,...others]=group;
    const job=await tx.enqueue(task,others.length?{...first,others}:first);
    for(const {request} of group){
      const record:Evaluation={...request,status:'queued',created:new Date().toISOString(),task:job};
      await tx.edit(EvaluationRecord,request.id,record);
      indexEvaluation(tx,record);
    }
  }
  return ids;
}

function comparisonScope({request,sourceScope,changedUniverse,controlDirections}:Input,snapshot:Coverage,config:DriverConfig){
  const scope={...withUnits(request.scope,snapshot),...(config.targetField&&{targetField:config.targetField}),
    ...(sourceScope?.queryDigest&&{queryDigest:snapshot.provenance?.queryDigest})};
  const scopeMatch:FactorResult['scopeMatch']=!sourceScope?'unknown':isDeepStrictEqual(comparable(sourceScope),comparable(scope))?'same':'changed';
  const transfer=changedUniverse&&sourceScope&&isDeepStrictEqual(comparable(sourceScope,null),comparable(scope,null))
    &&Object.keys(controlDirections??{}).length>0;
  const directions=scopeMatch==='same'||transfer?{...controlDirections}:{};
  return {scopeMatch,transfer,directions};
}

function candidate({id,code,inputs}:FactorEntry,direction?:SignalDirection):BenchmarkFactor{
  return {id,kind:'candidate',code,inputs,...(direction&&{direction})};
}

async function measure(driver:Driver,input:Input,revision:FactorEntry|undefined,references:FactorEntry[],snapshot:Coverage,config:DriverConfig,signal:AbortSignal,
  shared?:BenchmarkResult):Promise<Measurement>{
  const {request,direction,directionSourceEnd}=input;
  if(request.kind==='event'){
    if(!driver.event)throw Error('EVENT_UNAVAILABLE');
    const options={dropThreshold:request.dropThreshold,cooldown:request.cooldown};
    const result=await driver.event(config,options,signal);
    if(!isDeepStrictEqual(result.condition,{...options,horizon:config.horizon,targetField:config.targetField}))
      throw Error('EVENT_CONDITION_MISMATCH');
    return {result};
  }
  if(!revision||!driver.compare)throw Error('COMPARISON_UNAVAILABLE');
  const problem=insufficientData(snapshot,request.scope.evaluationMode);
  if(problem)throw Error(problem);
  const {scopeMatch,transfer,directions}=comparisonScope(input,snapshot,config);
  if(request.directionFrom&&scopeMatch!=='same')throw Error('DIRECTION_SCOPE_CHANGED');
  const {id,evaluationMode}=revision;
  const baselines=references.map(({id,code,inputs})=>({id,kind:'baseline' as const,code,inputs}));
  const start=snapshot.queryWindow?.startNs??snapshot.startNs;
  Object.assign(directions,input.referenceDirections);
  for(const ref of references){
    if(!start||!ref.sourceEndNs||BigInt(start)<BigInt(ref.sourceEndNs))delete directions[ref.id];
  }
  const comparison=shared??await driver.compare([...baselines,candidate(revision,direction)],
    {...config,benchmarkComparisons:'all',directions},signal,evaluationMode);
  const factor=comparison.standalone.find(f=>f.id===id);
  if(!factor?.rawScores)return {error:factor?.failure??comparison.failure??'SCORE_UNAVAILABLE',
    detail:factor?.detail,coverage:factor?.coverage,
    ...((factor?.rawTopLongQuote||factor?.rawTopLongBar)&&{diagnosticComparison:comparison})};
  const {rawScores,rawSelectionScores,coverage}=factor;
  const end=snapshot.queryWindow?.endExclusiveNs??snapshot.endExclusiveNs;
  return {result:{
    rawScores,...(rawSelectionScores&&{rawSelectionScores}),...(direction&&orientScores(rawScores,direction,rawSelectionScores)),
    ...(coverage&&{coverage}),comparison,
    overlap:!start||!directionSourceEnd?'unknown':BigInt(start)>=BigInt(directionSourceEnd)?'later':
      end&&input.directionSourceStart&&BigInt(end)<=BigInt(input.directionSourceStart)?'earlier':'overlap',
    scopeMatch,...(transfer&&{controlDirectionSource:'original_universe'}),
  }};
}

async function finish(tx:Tx,id:string,now:number,measurement:Measurement){
  const record=await tx.edit(EvaluationRecord,id,null);
  const {error,result}=measurement;
  record.status=error?'failed':'completed';
  Object.assign(record,measurement);
  const snapshot=record.snapshot;
  const window=snapshot?.queryWindow??(snapshot?.startNs&&snapshot.endExclusiveNs?
    {startNs:snapshot.startNs,endExclusiveNs:snapshot.endExclusiveNs}:undefined);
  if((result||measurement.diagnosticComparison)&&window)record.exposure=await registerWindow(tx,id,'evaluation',window,snapshot?.provenance?.queryDigest);
  if(result&&snapshot?.snapshotId&&record.kind==='factor'){
    const key=createHash('sha256').update(JSON.stringify([record.revisionId,snapshot.queryWindow??[snapshot.startNs,snapshot.endExclusiveNs],
      measurementScope({...withUnits(record.scope,snapshot),targetField:snapshot.targetField??null,queryDigest:snapshot.provenance?.queryDigest??null})])).digest('hex');
    const last=await tx.edit(LastMeasurement,key,null);
    if(last.id&&last.snapshotId)record.previousMeasurement={id:last.id,snapshotId:last.snapshotId,
      content:last.snapshotId===snapshot.snapshotId?'same':'changed'};
    last.id=record.id;
    last.snapshotId=snapshot.snapshotId;
  }
  record.completedAt=new Date(now).toISOString();
  indexEvaluation(tx,record);
  return {status:'terminal',outcome:error?{status:'failed' as const,error:{message:error}}:{status:'completed' as const,result:null}} as const;
}

export async function reconcileEvaluations(tx:Tx,id?:string){
  const pending="SELECT id FROM evaluations WHERE data->>'$.status' IN ('queued','running')";
  const rows=id?tx.db.prepare(pending+' AND id=?').all(id):tx.db.prepare(pending+' ORDER BY rowid').all();
  for(const row of rows){
    const record=await tx.edit(EvaluationRecord,String(row.id),null);
    const task=await tx.job(record.task);
    if(!task||task.state.status==='terminal')await finish(tx,record.id,task?.endedAt??Date.now(),
      {error:task?'TASK_'+task.state.outcome!.status.toUpperCase():'TASK_ORPHANED'});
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
      const shared=new Map<string,BenchmarkResult>();
      let separate=retried.length>0;
      // The evaluator already compares multiple candidates independently against one set of controls.
      async function compareTogether(index:number,snapshot:Coverage,prepared:DriverConfig){
        if(separate||!driver.compare||index+1>=inputs.length||insufficientData(snapshot,scope.evaluationMode))return;
        const {directions}=comparisonScope(inputs[index],snapshot,prepared);
        const factors=new Map<string,BenchmarkFactor>();
        for(const item of inputs.slice(index,index+24)){
          const r=item.request;
          if(r.kind!=='factor'||r.referenceIds||r.directionFrom||factors.has(r.revisionId)||
            !isDeepStrictEqual(comparisonScope(item,snapshot,prepared).directions,directions))break;
          const record=await api.snapshot(EvaluationRecord,r.id,ctx);
          if(record?.status==='completed'||record?.status==='failed'||record?.snapshot&&record.snapshot.snapshotId!==snapshot.snapshotId)break;
          const rev=await api.snapshot(FactorRecord,r.revisionId,ctx);
          if(!rev)break;
          factors.set(rev.id,candidate(rev,item.direction));
        }
        if(factors.size<2)return;
        let result:BenchmarkResult;
        try{
          result=await driver.compare([...factors.values()],{...prepared,benchmarkComparisons:'all',directions},api.signal,scope.evaluationMode);
        }catch{
          api.signal.throwIfAborted();
          separate=true;
          return; // Individual measurements retain their own failure and retry handling.
        }
        // A shared field set can exceed memory even when each formula fits on its own.
        if(result.standalone.some(f=>f.failure==='EVALUATOR_RESOURCE')){
          separate=true;
          return;
        }
        for(const [offset,key] of [...factors.keys()].entries()){
          shared.set(inputs[index+offset].request.id,{...result,
            standalone:result.standalone.filter(f=>f.kind==='control'||f.id===key),
            comparisons:result.comparisons.filter(p=>p.candidateId===key)});
        }
      }
      let preparation:Promise<Coverage>|undefined;
      let snapshotId:string|undefined,failed:string|undefined;
      try{
        for(const [index,input] of inputs.entries()){
          const {request}=input,key=request.id;
          const current=await api.snapshot(EvaluationRecord,key,ctx);
          snapshotId??=current?.snapshot?.snapshotId;
          if(current?.status==='failed')failed??=current.error;
          if(current?.status==='completed'||current?.status==='failed')continue;
          let snapshot:Coverage|undefined;
          let measurement:Measurement;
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
              indexEvaluation(tx,record);
            },ctx);
            const merged={...config,...snapshot,featureColumns:snapshot.columns};
            if(!shared.has(key))await compareTogether(index,snapshot,merged);
            const comparison=shared.get(key);
            shared.delete(key);
            measurement=await measure(driver,input,revision,references,snapshot,merged,api.signal,comparison);
          }catch(error){
            api.signal.throwIfAborted();
            measurement={error:error instanceof Error?error.message:'EVALUATION_FAILED',
              ...(error instanceof ScoreResourceError&&{coverage:error.coverage})};
          }
          if(measurement.error){
            const retry=snapshot?key:'prepare';
            if(measurement.error==='QUANT_WORKER_FAILED'&&!retried.includes(retry))
              return api.commit(()=>({status:'running',checkpoint:{phase:'measure',retried:[...retried,retry]}}),ctx);
            failed??=measurement.error;
          }
          await api.transaction(tx=>finish(tx,key,api.now(),measurement),ctx);
        }
      }finally{
        await driver.release?.(config.id).catch(error=>api.report(error));
      }
      return api.commit(()=>({status:'terminal',outcome:failed?{status:'failed',error:{message:failed}}:{status:'completed',result:null}}),ctx);
    }},
    abort:(task,api,ctx)=>api.commit(async tx=>{
      for(const {request} of [task.input,...task.input.others??[]]){
        const record=await tx.edit(EvaluationRecord,request.id,null);
        if(record.status==='queued'||record.status==='running')await finish(tx,request.id,api.now(),{error:'ABORTED'});
      }
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
  });
}

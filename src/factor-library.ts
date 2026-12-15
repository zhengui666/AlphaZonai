import {tableRecord,type Tx} from './store.ts';
import type {JSONType as JsonValue} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import type {Candidate,Revision,FactorInputs,EvaluationMode} from './method.ts';
import {askToBidTarget,researchDataSource} from './research-context.ts';
import type {FactorSource} from './factor-discovery.ts';

type Source = {name:string;url:string;version:string};
export type FactorDefinition = Pick<Revision,'stage'|'name'|'hypothesis'|'formula'|'code'|'change'|'rationale'|'evaluationPlan'|'sourceIds'|'sources'> & {
  evaluationMode:EvaluationMode;inputs:FactorInputs;sourceEndNs?:string;
  id:string;origin:'local'|'public';runId?:string;candidateId?:string;source?:Source;
  revisionId:string;operator:string;parentRevisionIds:string[];baselineId?:string;benchmarkId?:string;sourceProvenance?:FactorSource;adaptation?:string;
};
export type FactorValidation = 'draft'|'evaluated'|'eligible'|'failed';
export type FactorEvaluation = Pick<Candidate,'scores'|'rawScores'|'direction'|'selectionScores'|'rawSelectionScores'> & {
  runId:string;scope:Record<string,JsonValue>;
  failure?:string;detail?:string;coverage?:JsonValue;
};
export type FactorEntry = FactorDefinition & {
  validation:FactorValidation;validationDetail?:string;evaluation?:FactorEvaluation;
  confirmation?:Candidate['confirmation'];
  benchmark?:NonNullable<Candidate['benchmark']>&{runId:string;baselineId?:string;evidence?:JsonValue};
};
export type FactorSummary = Omit<FactorEntry,'code'|'hypothesis'|'stage'|'evaluation'|'confirmation'|'validationDetail'|'benchmark'|'sourceProvenance'|'evaluationPlan'|'sourceIds'|'sources'|'rationale'|'change'>;

export function searchFactorLibrary(source:FactorSummary[]|Tx['db'],params:URLSearchParams){
  const origin=params.get('origin'),validation=params.get('validation');
  if((origin!==null&&!['public','local'].includes(origin))||
     (validation!==null&&!['draft','evaluated','eligible','failed'].includes(validation)))throw Error('BAD_REQUEST');
  function pageParameter(key:string,fallback:number,min:number,max:number){
    const raw=params.get(key);
    if(raw===null)return fallback;
    const n=Number(raw);
    if(!/^\d+$/.test(raw)||!Number.isSafeInteger(n)||n<min||n>max)throw Error('BAD_REQUEST');
    return n;
  }
  const limit=pageParameter('limit',50,1,200),offset=pageParameter('offset',0,0,Number.MAX_SAFE_INTEGER);
  const query=(params.get('q')??'').trim().toLowerCase();
  if(!Array.isArray(source)&&!query&&!origin&&!validation){
    const total=Number(source.prepare('SELECT count(*) AS n FROM factor_index').get()!.n);
    const entries=source.prepare('SELECT data FROM factor_index ORDER BY rowid DESC LIMIT ? OFFSET ?')
      .all(limit,offset).map(row=>JSON.parse(String(row.data)) as FactorSummary);
    return {entries,total,limit,offset};
  }
  const entries=Array.isArray(source)?source:source.prepare('SELECT data FROM factor_index ORDER BY rowid')
    .all().map(row=>JSON.parse(String(row.data)) as FactorSummary);
  const matching=entries.filter(entry=>{
    if((origin&&origin!==entry.origin)||(validation&&validation!==entry.validation))return false;
    return !query||[entry.name,entry.id,entry.formula,entry.operator,entry.source?.name,entry.source?.version,
      ...(entry.inputs?.fields??[])].some(text=>text?.toLowerCase().includes(query));
  }).reverse();
  return {entries:matching.slice(offset,offset+limit),total:matching.length,limit,offset};
}

/** Entries are supplied in creation order. A public pin ends in its immutable content digest. */
export function relatedRevisions(source:FactorSummary[]|Tx['db'],entry:FactorEntry){
  const series=entry.id.slice(0,entry.id.lastIndexOf(':'));
  const local=entry.origin==='local'&&entry.runId;
  const entries=Array.isArray(source)?source:(local?
    source.prepare("SELECT data FROM factor_index WHERE json_extract(data,'$.runId')=? AND json_extract(data,'$.candidateId') IS ?")
      .all(entry.runId!,entry.candidateId??null):
    source.prepare('SELECT data FROM factor_index WHERE id>=? AND id<? ORDER BY rowid').all(series+':',series+';'))
    .map(row=>JSON.parse(String(row.data)) as FactorSummary);
  if(local){
    const revisionNumber=(revision:FactorSummary)=>Number(revision.revisionId.split('@').at(-1));
    return entries.filter(other=>other.origin==='local'&&other.runId===entry.runId&&other.candidateId===entry.candidateId)
      .sort((a,b)=>revisionNumber(a)-revisionNumber(b));
  }
  return entries.filter(other=>other.origin===entry.origin&&other.id.slice(0,other.id.lastIndexOf(':'))===series);
}

export const FactorIndex=tableRecord<{entries:Record<string,FactorSummary>}>({
  table:'factor_index',initial:()=>({entries:{}}),
});
export const FactorRecord=tableRecord<FactorEntry,FactorEntry|null>({
  table:'revisions',
  initial:entry=>{
    if(!entry)throw Error('FACTOR_REVISION_MISSING');
    return entry;
  },
});

export function localDefinition(runId:string,row:Candidate,index:number,sourceEndNs?:string):FactorDefinition{
  const revision=row.revisions[index];
  const {libraryId,revisionId,parentLibraryIds,operator,inputs,evaluationMode}=revision;
  if(!libraryId||!revisionId||!parentLibraryIds||!operator||!inputs||!evaluationMode)throw Error('FACTOR_DEFINITION_INCOMPLETE');
  return {
    id:libraryId,origin:'local',runId,candidateId:row.id,revisionId,parentRevisionIds:parentLibraryIds,
    operator,stage:revision.stage,name:revision.name,hypothesis:revision.hypothesis,formula:revision.formula,code:revision.code,
    inputs,evaluationMode,...(sourceEndNs&&{sourceEndNs}),...(revision.evaluationPlan&&{evaluationPlan:revision.evaluationPlan}),
    ...(revision.sourceIds?.length&&revision.sources&&{sourceIds:revision.sourceIds,sources:revision.sources}),
    ...(revision.change&&{change:revision.change}),...(revision.rationale&&{rationale:revision.rationale}),...(row.baselineId&&{baselineId:row.baselineId}),
  };
}

export function evaluationScope(input:Record<string,unknown>,revision?:Pick<Revision,'evaluationMode'>):FactorEvaluation['scope']{
  const scope:FactorEvaluation['scope']={};
  for(const key of ['start','end','horizon','discoveryWindow','instrumentField','targetField',
    'evaluationMode','decisionIntervalSeconds','maxQuoteAgeSeconds','maxLabelAgeSeconds','fieldUnits','snapshotId','featureColumns',
    'warmupSeconds','warmupRows','inputStartNs','labelClockNs','decisionRoster']){
    if(input[key]!==undefined)scope[key]=input[key] as JsonValue;
  }
  // The evaluation's runId locates its full catalog query, including long file lists.
  const source=input.dataSource??(input.data&&researchDataSource(input.data as Parameters<typeof researchDataSource>[0]));
  if(source)scope.dataSource=source as JsonValue;
  const digest=(input.provenance as {queryDigest?:string}|undefined)?.queryDigest;
  if(digest)scope.queryDigest=digest;
  const mode=revision?.evaluationMode;
  if(mode){
    scope.evaluationMode=mode;
    const labels=(input.labelStats as Partial<Record<EvaluationMode,JsonValue>>|undefined)?.[mode];
    if(labels)scope.labels=labels;
    if(mode==='cross_sectional'&&!(input.evaluationMode===mode&&scope.labelClockNs)){
      if(scope.targetField!==askToBidTarget)scope.targetField='quote_mid';
      delete scope.maxLabelAgeSeconds;
      if(input.evaluationMode!==mode){
        delete scope.warmupSeconds;
        delete scope.warmupRows;
        delete scope.inputStartNs;
      }
      delete scope.labelClockNs;
    }else{
      delete scope.maxQuoteAgeSeconds;
      delete scope.decisionIntervalSeconds;
    }
  }
  return scope;
}

/** Create the immutable definition and its searchable summary in the caller's transaction. */
export async function saveLibraryRevision(tx:Tx,definition:FactorDefinition){
  const validation='draft' as const;
  const initial={...definition,validation};
  const record=await tx.edit(FactorRecord,definition.id,initial);
  if(record!==initial){
    const {validation:status,validationDetail,evaluation,benchmark,confirmation,...stored}=record;
    if(!isDeepStrictEqual(stored,definition))throw Error('FACTOR_REVISION_CONFLICT');
    return;
  }
  const {code,hypothesis,stage,sourceProvenance,sources,sourceIds,rationale,change,evaluationPlan,...summary}=definition;
  tx.db.prepare('INSERT INTO factor_index(id,data) VALUES (?,?)').run(definition.id,JSON.stringify({...summary,validation}));
}

export async function saveLibraryConfirmation(tx:Tx,id:string,runId:string,confirmation:NonNullable<Candidate['confirmation']>){
  const entry=await tx.edit(FactorRecord,id,null);
  if(entry.runId!==runId)throw Error('FACTOR_EVALUATION_SOURCE_MISMATCH');
  if(entry.confirmation&&!isDeepStrictEqual(entry.confirmation,confirmation))throw Error('FACTOR_EVALUATION_CONFLICT');
  entry.confirmation=confirmation;
}

export async function saveLibraryBenchmark(tx:Tx,id:string,runId:string,baselineId:string|undefined,
  verdict:NonNullable<Candidate['benchmark']>,evidence?:JsonValue){
  const record=await tx.edit(FactorRecord,id,null);
  if(record.runId!==runId||record.baselineId!==baselineId)throw Error('FACTOR_EVALUATION_SOURCE_MISMATCH');
  const result={runId,...(baselineId&&{baselineId}),...verdict};
  const pending=record.benchmark?.status==='unconfirmed'&&record.benchmark.detail==='confirmation · NOT_MEASURED';
  if(record.benchmark&&!(pending&&record.confirmation)){
    const {evidence:prior,...stored}=record.benchmark;
    if(!isDeepStrictEqual(stored,result)||prior!==undefined&&evidence!==undefined&&!isDeepStrictEqual(prior,evidence))throw Error('FACTOR_EVALUATION_CONFLICT');
    if(prior!==undefined||evidence===undefined)return;
  }
  record.benchmark={...result,...(evidence!==undefined&&{evidence})};
}

/** Only the source run can attach its result. Updating qualification must preserve that observation. */
export async function setLibraryEvaluation(tx:Tx,id:string,validation:FactorValidation,evaluation?:FactorEvaluation,validationDetail?:string){
  const entry=await tx.edit(FactorRecord,id,null);
  if(validation==='eligible'&&entry.confirmation&&entry.confirmation.status!=='passed')throw Error('FACTOR_CONFIRMATION_REQUIRED');
  if(validation==='eligible'&&(entry.baselineId||entry.benchmark)&&entry.benchmark?.status!=='supported')throw Error('FACTOR_CONFIRMATION_REQUIRED');
  if(validation==='eligible'&&!Object.values(evaluation?.scores??entry.evaluation?.scores??{}).some(Number.isFinite))
    throw Error('FACTOR_EVALUATION_REQUIRED');
  if(evaluation){
    if(evaluation.runId!==entry.runId)throw Error('FACTOR_EVALUATION_SOURCE_MISMATCH');
    if(entry.evaluation&&!isDeepStrictEqual(entry.evaluation,evaluation))throw Error('FACTOR_EVALUATION_CONFLICT');
    if(!entry.evaluation)entry.evaluation=evaluation;
  }
  entry.validation=validation;
  if(validationDetail)entry.validationDetail=validationDetail;
  tx.db.prepare("UPDATE factor_index SET data=json_set(data,'$.validation',?),revision=revision+1 WHERE id=? AND json_extract(data,'$.validation')<>?")
    .run(validation,id,validation);
}

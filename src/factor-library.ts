import {defineDoc,defineDocFamily,type Tx} from '@earendil-works/pi-durable';
import type {JsonValue} from '@earendil-works/chord/json';
import {equal} from '@earendil-works/pi-schema';
import {operatorFor,revisionId,revisionReferences} from './evolution.ts';
import {hasScores,metrics,type Candidate,type Revision} from './method.ts';
import {barColumns,researchDataSource} from './research-context.ts';

type Source = {name:string;url:string;version:string};
export type FactorDefinition = Pick<Revision,'stage'|'name'|'hypothesis'|'formula'|'code'|'inputs'|'evaluationMode'> & {
  id:string;origin:'local'|'public';runId?:string;candidateId?:string;source?:Source;
  revisionId:string;operator:string;parentRevisionIds:string[];
};
export type FactorValidation = 'draft'|'evaluated'|'eligible'|'failed';
export type FactorEvaluation = {
  runId:string;scope:Record<string,JsonValue>;scores?:Record<string,number|null>;
  failure?:string;detail?:string;coverage?:JsonValue;
};
export type FactorEntry = FactorDefinition & {
  validation:FactorValidation;validationDetail?:string;evaluation?:FactorEvaluation;
};
export type FactorSummary = Omit<FactorEntry,'code'|'hypothesis'|'stage'|'evaluation'|'validationDetail'>;

export function searchFactorLibrary(entries:FactorSummary[],params:URLSearchParams){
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
  const matching=entries.filter(entry=>{
    if((origin&&origin!==entry.origin)||(validation&&validation!==entry.validation))return false;
    return !query||[entry.name,entry.id,entry.formula,entry.operator,entry.source?.name,entry.source?.version,
      ...(entry.inputs?.fields??[])].some(text=>text?.toLowerCase().includes(query));
  }).reverse();
  return {entries:matching.slice(offset,offset+limit),total:matching.length,limit,offset};
}

/** Entries are supplied in creation order. A public pin ends in its immutable content digest. */
export function relatedRevisions(entries:FactorSummary[],entry:FactorEntry){
  if(entry.origin==='local'){
    const revisionNumber=(revision:FactorSummary)=>Number(revision.revisionId.split('@').at(-1));
    return entries.filter(other=>other.origin==='local'&&other.runId===entry.runId&&other.candidateId===entry.candidateId)
      .sort((a,b)=>revisionNumber(a)-revisionNumber(b));
  }
  const series=entry.id.slice(0,entry.id.lastIndexOf(':'));
  return entries.filter(other=>other.origin==='public'&&other.id.slice(0,other.id.lastIndexOf(':'))===series);
}

export const FactorIndex=defineDoc<{entries:Record<string,FactorSummary>}>({
  kind:'alpha.factors.index',version:1,scope:'session',initial:()=>({entries:{}}),
  checkpointWhen:(_value,_ops,info)=>info.deltasSinceBase>=255,
});
export const FactorRecord=defineDocFamily<FactorEntry,FactorEntry|null>({
  kind:'alpha.factors.revision',version:1,scope:'session',family:true,
  initial:entry=>{
    if(!entry)throw Error('FACTOR_REVISION_MISSING');
    return entry;
  },checkpointWhen:()=>true,
});
const Backfill=defineDoc<{generations:Record<string,number>}>({
  kind:'alpha.factors.backfill',version:1,scope:'session',initial:()=>({generations:{}}),checkpointWhen:()=>true,
});

/** legacyParents holds the last exact revision of each parent of a pre-lineage candidate. */
export function localDefinition(runId:string,row:Candidate,index:number,legacyParents:string[]=[]):FactorDefinition{
  const revision=row.revisions[index];
  const {libraryId,revisionId,parentLibraryIds}=revisionReferences(runId,row,index,legacyParents);
  return {
    id:libraryId,origin:'local',runId,candidateId:row.id,revisionId,
    parentRevisionIds:parentLibraryIds,operator:revision.operator??operatorFor(revision.stage,row.operation),
    stage:revision.stage,name:revision.name,hypothesis:revision.hypothesis,formula:revision.formula,code:revision.code,
    ...(revision.inputs&&{inputs:revision.inputs}),...(revision.evaluationMode&&{evaluationMode:revision.evaluationMode}),
  };
}

export function evaluationScope(input:Record<string,unknown>,revision?:Pick<Revision,'evaluationMode'>):FactorEvaluation['scope']{
  const scope:FactorEvaluation['scope']={};
  for(const key of ['start','end','horizon','barSpec','discoveryWindow','instrumentField','targetField',
    'evaluationMode','decisionIntervalSeconds','maxQuoteAgeSeconds','featureColumns']){
    if(input[key]!==undefined)scope[key]=input[key] as JsonValue;
  }
  // The evaluation's runId locates its full catalog query, including long file lists.
  const source=input.dataSource??(input.data&&researchDataSource(input.data as Parameters<typeof researchDataSource>[0]));
  if(source)scope.dataSource=source as JsonValue;
  if(input.barSpec&&!scope.featureColumns)scope.featureColumns=barColumns;
  if(revision?.evaluationMode)scope.evaluationMode=revision.evaluationMode;
  return scope;
}

/** Create the immutable definition and its searchable summary in the caller's transaction. */
export async function saveLibraryRevision(tx:Tx,definition:FactorDefinition,validation:FactorValidation='draft'){
  const index=await tx.doc(FactorIndex);
  const record=await tx.doc(FactorRecord,definition.id,{...definition,validation});
  if(Object.hasOwn(index.entries,definition.id)){
    const {validation:status,validationDetail,evaluation,...stored}=record;
    if(!equal(stored,definition))throw Error('FACTOR_REVISION_CONFLICT');
    return;
  }
  const {code,hypothesis,stage,...summary}=definition;
  index.entries[definition.id]={...summary,validation};
}

/** Only the source run can attach its result. Updating qualification must preserve that observation. */
export async function setLibraryEvaluation(tx:Tx,id:string,validation:FactorValidation,evaluation?:FactorEvaluation,validationDetail?:string){
  const index=await tx.doc(FactorIndex);
  if(!Object.hasOwn(index.entries,id))throw Error('FACTOR_REVISION_MISSING');
  const entry=await tx.doc(FactorRecord,id,null);
  if(evaluation){
    if(evaluation.runId!==entry.runId)throw Error('FACTOR_EVALUATION_SOURCE_MISMATCH');
    if(entry.evaluation&&!equal(entry.evaluation,evaluation))throw Error('FACTOR_EVALUATION_CONFLICT');
    if(!entry.evaluation)entry.evaluation=evaluation;
  }
  entry.validation=validation;
  if(validationDetail)entry.validationDetail=validationDetail;
  index.entries[id].validation=validation;
}

type SavedGeneration = {rows:Candidate[];keys?:string[];elites?:string[];parents?:string[]};
type SavedRun = {
  input?:Record<string,unknown>;generations?:SavedGeneration[];
  coverage?:{columns?:string[];targetField?:string|null;instrumentField?:string|null;
    walkForward?:{discoveryEndNs:string;folds:{trainStartNs:string}[]}}|null;
};

/** Upgrade existing run histories once. Newer checkpoints may already have richer per-step evidence. */
export async function backfillFactorLibrary(tx:Tx,runs:Record<string,SavedRun>){
  const cursor=await tx.doc(Backfill);
  const index=await tx.doc(FactorIndex);
  for(const [runId,run] of Object.entries(runs)){
    const generations=run.generations??[];
    const from=cursor.generations[runId]??0;
    if(from>=generations.length)continue;
    const coverage=run.coverage,folds=coverage?.walkForward;
    const input={...run.input,...(coverage?.columns&&{featureColumns:coverage.columns}),
      ...(coverage?.targetField!==undefined&&{targetField:coverage.targetField}),
      ...(coverage?.instrumentField!==undefined&&{instrumentField:coverage.instrumentField}),
      ...(folds?.folds.length&&{discoveryWindow:{startNs:folds.folds[0].trainStartNs,endExclusiveNs:folds.discoveryEndNs}})};
    const latest=new Map<string,string>();
    for(const [g,generation] of generations.entries()){
      const selected=new Set([...(generation.parents??[]),...(generation.elites??[])]);
      for(const row of generation.rows){
        const count=row.revisions.length;
        if(!count)continue;
        const parents=row.parents.map(candidate=>latest.get(candidate)).filter(id=>id!==undefined);
        latest.set(row.id,revisionId(row));
        if(g<from)continue;
        for(let i=0;i<count;i++){
          const definition=localDefinition(runId,row,i,parents);
          if(Object.hasOwn(index.entries,definition.id))continue;
          await saveLibraryRevision(tx,definition);
          const final=i===count-1;
          const rejected=row.reviews?.find(review=>!review.pass&&review.revisionId===definition.revisionId);
          if(!final){
            if(rejected)await setLibraryEvaluation(tx,definition.id,'failed',undefined,rejected.reason);
            continue;
          }
          const measured=hasScores(row,generation.keys??metrics);
          const promotion=row.promotion?.status;
          const denied=Boolean(row.failure||rejected||promotion==='rejected'||promotion==='unconfirmed');
          const status=denied?'failed':measured&&selected.has(row.id)?'eligible':row.scores?'evaluated':'draft';
          const scope=evaluationScope(input,definition);
          const evaluation:FactorEvaluation|undefined=row.scores||row.failure?{runId,scope,...(row.scores&&{scores:row.scores}),
            ...(row.coverage!=null&&{coverage:row.coverage as JsonValue}),...(row.failure&&{failure:row.failure}),...(row.detail&&{detail:row.detail})}:undefined;
          await setLibraryEvaluation(tx,definition.id,status,evaluation,row.promotion?.detail??rejected?.reason);
        }
      }
    }
    cursor.generations[runId]=generations.length;
  }
}

import {createHash} from 'node:crypto';
import type {Tx} from '@earendil-works/pi-durable';
import {saveLibraryRevision,type FactorDefinition,type FactorEntry} from './factor-library.ts';
import type {FieldCatalog,PreflightFacts} from './driver.ts';
import type {EvaluationMode,FactorInputs} from './method.ts';

// Local translations of Appendix A's daily formulas. The research run
// determines the bar frequency and return horizon used for its offspring.
function pinAlpha(evaluationMode:EvaluationMode,number:number,page:number,factor:Pick<FactorDefinition,'hypothesis'|'formula'|'code'|'inputs'>):FactorDefinition{
  const name=`Alpha #${number}`;
  const definition={
    origin:'public',stage:'public',operator:'public-import',parentRevisionIds:[],
    source:{name:'101 Formulaic Alphas, Appendix A, '+name,
      url:`https://arxiv.org/pdf/1601.00991v1#page=${page}`,version:'arXiv:1601.00991v1'},
    name,evaluationMode,...factor,
  } satisfies Omit<FactorDefinition,'id'|'revisionId'>;
  const digest=createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  const id=`public:alpha${number}:${evaluationMode}:${digest}`;
  return {...definition,id,revisionId:id};
}
export const publicFactorPins:readonly FactorDefinition[]=(['time_series','cross_sectional'] as const).flatMap(mode=>[
  pinAlpha(mode,101,15,{
    hypothesis:'The published signal uses the open-to-close move relative to the daily range to predict momentum on the following day.',
    formula:'(close - open) / ((high - low) + 0.001)',
    code:'def factor(df):\n    return (df["close"] - df["open"]) / ((df["high"] - df["low"]) + 0.001)',
    inputs:{fields:['open','high','low','close']},
  }),
  pinAlpha(mode,41,10,{
    hypothesis:'The difference between the geometric mean of the daily high and low and the daily volume-weighted average price predicts the next return.',
    formula:'sqrt(high * low) - vwap',
    code:'def factor(df):\n    return (df["high"] * df["low"]) ** 0.5 - df["vwap"]',
    inputs:{fields:['high','low','vwap']},
  }),
]);

export async function installPublicFactors(tx:Tx){
  for(const pin of publicFactorPins)await saveLibraryRevision(tx,pin);
}

export function canDerive(entry:Pick<FactorEntry,'origin'|'operator'|'validation'>,requested:boolean){
  return entry.validation==='eligible'||requested&&entry.origin==='public'&&entry.operator==='public-import'&&entry.validation==='draft';
}

export function visibleBefore(entry:Pick<FactorEntry,'sourceEndNs'|'operator'>,startNs?:string){
  if(!startNs||entry.operator==='public-import')return true;
  return entry.sourceEndNs!==undefined&&BigInt(entry.sourceEndNs)<=BigInt(startNs);
}

export type ParentData={
  fieldCatalog?:Partial<Record<EvaluationMode,FieldCatalog>>;evaluationMode?:EvaluationMode;
  preflightFacts?:PreflightFacts|null;confirmationStartNs?:string;
};
export type ParentIssue={code:'SOURCE_OVERLAP'|'PARENT_INELIGIBLE'|'FACTOR_REVISION_MISSING'|'MISSING_FIELDS'|'MODE_MISMATCH'|'EVALUATOR_UNAVAILABLE'|'PREFLIGHT_FAILED';reason:string};
export function inputProblem({inputs,evaluationMode:mode}:{inputs:FactorInputs;evaluationMode:EvaluationMode},data:ParentData):ParentIssue|undefined{
  if(data.evaluationMode&&mode!==data.evaluationMode)return {code:'MODE_MISMATCH',reason:`Definition requires ${mode}. This run uses ${data.evaluationMode}.`};
  const facts=data.preflightFacts?.modes[mode];
  if(facts?.status==='insufficient')return {code:'PREFLIGHT_FAILED',reason:facts.detail??`Insufficient labels for ${mode}.`};
  const catalog=data.fieldCatalog?.[mode];
  if(!catalog)return {code:'MODE_MISMATCH',reason:`No field catalog for ${mode}.`};
  // inputs.fields controls native row eligibility. The design can separately use indices, aliases and panel fields.
  const fields=new Set(Object.values(catalog.aliases));
  const missing=inputs.fields?.filter(field=>!fields.has(field));
  if(missing?.length)return {code:'MISSING_FIELDS',reason:'Missing required fields: '+missing.join(', ')+'.'};
}

export type CheckDefinition<T>=(entry:T,mode:EvaluationMode)=>Promise<{failure?:string;detail?:string}>;
export async function preflightProblem<T extends {evaluationMode:EvaluationMode}>(entry:T,check?:CheckDefinition<T>,signal?:AbortSignal):Promise<ParentIssue|undefined>{
  if(!check)return {code:'EVALUATOR_UNAVAILABLE',reason:'Evaluator unavailable.'};
  try{
    const result=await check(entry,entry.evaluationMode);
    if(result.failure)return {code:'PREFLIGHT_FAILED',reason:[result.failure,result.detail].filter(Boolean).join(' · ')};
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof Error&&error.name==='AbortError')throw error;
    return {code:'EVALUATOR_UNAVAILABLE',reason:'Evaluator unavailable'+(error instanceof Error?': '+error.message:'.')};
  }
}

export async function resolveLibraryParents(entries:readonly (FactorEntry|null|undefined)[],requestedIds:readonly string[],
  config:ParentData,check?:CheckDefinition<FactorEntry>,signal?:AbortSignal){
  const eligible:FactorEntry[]=[], skipped:({id:string}&ParentIssue)[]=[];
  const modesById:Record<string,EvaluationMode[]>={};
  const seen=new Set<string>();
  for(const [index,id] of requestedIds.entries()){
    signal?.throwIfAborted();
    if(seen.has(id))continue;
    seen.add(id);
    const entry=entries[index];
    if(!entry||entry.id!==id){skipped.push({id,code:'FACTOR_REVISION_MISSING',reason:'Revision is unavailable.'});continue;}
    const problem:ParentIssue|undefined=!canDerive(entry,true)?{code:'PARENT_INELIGIBLE',reason:`Validation status ${entry.validation} prevents parent selection.`}:
      !visibleBefore(entry,config.confirmationStartNs)?{code:'SOURCE_OVERLAP',reason:'Source research overlaps confirmation or has no known end.'}:
      inputProblem(entry,config)??await preflightProblem(entry,check,signal);
    if(problem)skipped.push({id,...problem});
    else {eligible.push(entry);modesById[id]=[entry.evaluationMode];}
  }
  return {eligible,skipped,modesById};
}

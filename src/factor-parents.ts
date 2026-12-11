import {createHash} from 'node:crypto';
import type {Tx} from '@earendil-works/pi-durable';
import {saveLibraryRevision,type FactorDefinition,type FactorEntry} from './factor-library.ts';
import type {EvaluationMode} from './method.ts';

// Local translations of Appendix A's daily formulas. The research run
// determines the bar frequency and return horizon used for its offspring.
function pinAlpha(number:number,page:number,factor:Pick<FactorDefinition,'hypothesis'|'formula'|'code'|'inputs'>):FactorDefinition{
  const name=`Alpha #${number}`;
  const definition={
    origin:'public',stage:'public',operator:'public-import',parentRevisionIds:[],
    source:{name:'101 Formulaic Alphas, Appendix A, '+name,
      url:`https://arxiv.org/pdf/1601.00991v1#page=${page}`,version:'arXiv:1601.00991v1'},
    name,...factor,
  } satisfies Omit<FactorDefinition,'id'|'revisionId'>;
  const digest=createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  const id=`public:alpha${number}:${digest}`;
  return {...definition,id,revisionId:id};
}
export const publicFactorPins:readonly FactorDefinition[]=[
  pinAlpha(101,15,{
    hypothesis:'The published signal uses the open-to-close move relative to the daily range to predict momentum on the following day.',
    formula:'(close - open) / ((high - low) + 0.001)',
    code:'def factor(df):\n    return (df["close"] - df["open"]) / ((df["high"] - df["low"]) + 0.001)',
    inputs:{fields:['open','high','low','close']},
  }),
  pinAlpha(41,10,{
    hypothesis:'The difference between the geometric mean of the daily high and low and the daily volume-weighted average price predicts the next return.',
    formula:'sqrt(high * low) - vwap',
    code:'def factor(df):\n    return (df["high"] * df["low"]) ** 0.5 - df["vwap"]',
    inputs:{fields:['high','low','vwap']},
  }),
];

export async function installPublicFactors(tx:Tx){
  for(const pin of publicFactorPins)await saveLibraryRevision(tx,pin,'eligible');
}

type ParentData={
  featureColumns?:readonly string[];evaluationMode?:EvaluationMode;decisionIntervalSeconds?:number;
  rows?:number|null;labelRows?:number|null;decisionLabelRows?:number|null;
  preflightFacts?:{supportedModes:readonly (EvaluationMode|null)[]}|null;
};
type ParentCheck=(parent:FactorEntry,mode?:EvaluationMode)=>Promise<{failure?:string;detail?:string}>;

function definitionProblem(entry:FactorEntry,config:ParentData):string|undefined{
  if(entry.validation!=='eligible')return `Current validation status (${entry.validation}) prevents parent selection.`;
  if(!entry.code?.trim())return 'No executable definition was recorded.';
  if(entry.origin==='public'&&(!entry.source?.version?.trim()||!entry.source.url?.trim()||!/^def\s+factor\s*\(/m.test(entry.code)))
    return 'Public parent needs a recorded factor(df) implementation and a versioned source.';
  if(entry.evaluationMode&&config.evaluationMode&&entry.evaluationMode!==config.evaluationMode)
    return `The parent requires ${entry.evaluationMode}. The run uses ${config.evaluationMode}.`;

  // Historical revisions sometimes omit inputs. Only reuse these when the
  // current snapshot supplies every native column present in the measured run.
  const fields=entry.inputs?(entry.inputs.fields??[]):entry.evaluation?.scope.featureColumns;
  if(!Array.isArray(fields)||!fields.every(field=>typeof field==='string'))
    return 'Required native fields and source schema are unknown.';
  if(fields.length&&!config.featureColumns)return 'Current native input schema is unavailable.';
  const available=new Set(['ts','instrument',...config.featureColumns??[]]);
  const missing=fields.filter(field=>!available.has(field));
  if(missing.length)return `The snapshot lacks native fields ${missing.join(', ')}.`;
  if(config.rows!=null&&entry.inputs?.minHistory&&config.rows<entry.inputs.minHistory)
    return `The snapshot has ${config.rows} rows and this parent requires a history of ${entry.inputs.minHistory}.`;
}

function parentModes(entry:FactorEntry,config:ParentData):(EvaluationMode|null)[]{
  const mode=config.evaluationMode??entry.evaluationMode;
  if(mode)return [mode];
  return config.decisionIntervalSeconds===undefined?[null]:['time_series','cross_sectional'];
}

async function modeProblem(entry:FactorEntry,config:ParentData,mode:EvaluationMode|null,check?:ParentCheck,signal?:AbortSignal){
  if(config.preflightFacts&&!config.preflightFacts.supportedModes.includes(mode))
    return 'The snapshot does not support this evaluation mode.';
  if((mode==='cross_sectional'?config.decisionLabelRows:config.labelRows)===0)
    return 'The snapshot has no forward-return labels for this mode.';
  if(!check){
    const inputs=entry.inputs;
    if((inputs?.minHistory??1)>1||inputs?.windowSeconds!==undefined||inputs?.maxAgeSeconds!==undefined)
      return 'Preflight is unavailable for the declared history or time requirements.';
    return;
  }
  try{
    const result=await check(entry,mode??undefined);
    if(result.failure)return [result.failure,result.detail].filter(Boolean).join(' · ');
  }catch(error){
    signal?.throwIfAborted();
    if(error instanceof Error&&error.name==='AbortError')throw error;
    return 'The parent could not be checked on this snapshot.';
  }
}

/** The caller loads each requested ID once from Pi, then checks its snapshot outside the transaction. */
export async function resolveLibraryParents(entries:readonly (FactorEntry|null|undefined)[],requestedIds:readonly string[],
  config:ParentData,check?:ParentCheck,signal?:AbortSignal){
  const eligible:FactorEntry[]=[], skipped:{id:string;reason:string}[]=[];
  const modesById:Record<string,(EvaluationMode|null)[]>={};
  const seen=new Set<string>();
  for(const [index,id] of requestedIds.entries()){
    signal?.throwIfAborted();
    if(seen.has(id))continue;
    seen.add(id);
    const entry=entries[index];
    if(!entry||entry.id!==id){skipped.push({id,reason:'Revision is unavailable.'});continue;}
    const problem=definitionProblem(entry,config);
    if(problem){skipped.push({id,reason:problem});continue;}
    const modes:(EvaluationMode|null)[]=[], reasons:string[]=[];
    for(const mode of parentModes(entry,config)){
      const reason=await modeProblem(entry,config,mode,check,signal);
      if(reason)reasons.push(`${mode??'legacy'} · ${reason}`);
      else modes.push(mode);
    }
    if(modes.length){eligible.push(entry);modesById[id]=modes;}
    else skipped.push({id,reason:reasons.join(' / ')});
  }
  return {eligible,skipped,modesById};
}

import {isDeepStrictEqual} from 'node:util';
import {factorInputs,type EvaluationMode,type FactorInputs,type Revision} from './method.ts';
import {invalidReply,object,strings,searchInstructions,type Source} from './agent.ts';
import {researchPromptContext} from './research-context.ts';
import {loadOperator,operatorFor} from './evolution.ts';
import type {Driver,FactorResult} from './driver.ts';
import type {Branch} from './planning.ts';
import type {ResearchEvaluationPlan} from './design-feasibility.ts';

export type CandidateInput=Branch & {queuedAt?:number;brief?:string;sources?:Source[]};
export type Design=Pick<Revision,'name'|'formula'|'hypothesis'|'change'|'sourceIds'|'sources'> & {
  rationale:string;evaluationPlan:ResearchEvaluationPlan;sparse?:true;
};
export type Objection={reason:string;counterexample?:string};
export type InputChange={before:FactorInputs;after:FactorInputs;reason:string};
type Answer=Record<string,unknown>;
function text(value:unknown,path:string){
  if(typeof value!=='string'||!value.trim())invalidReply(path+' must be a nonempty string.');
  return value.trim();
}
function declaration(value:unknown,path:string){
  const result=factorInputs.safeParse(value);
  if(!result.success)invalidReply(result.error.issues.map(e=>[path,...e.path].join('/')+' '+e.message).join('\n'));
  return result.data;
}
function unsupported(reply:Answer){
  return {unsupported:text(reply.reason,'reason')};
}

export function readDesign(reply:Answer,modes:EvaluationMode[],derived:boolean){
  if(reply.status==='unsupported')return unsupported(reply);
  const mode=modes.length===1?modes[0]:modes.find(m=>m===reply.mode);
  if(!mode||reply.mode!==undefined&&reply.mode!==mode)invalidReply('mode must be '+modes.join(' or ')+'.');
  const fields=strings(reply.fields,'fields');
  if(!fields.length)invalidReply('fields must name the inputs used by the formula.');
  const idea={name:text(reply.name,'name'),hypothesis:text(reply.hypothesis,'hypothesis'),formula:text(reply.formula,'formula'),
    rationale:text(reply.rationale,'rationale'),...(derived&&{change:text(reply.change,'change')}),
    ...(reply.sparse===true&&{sparse:true as const}),
    ...(reply.sourceIds!==undefined&&{sourceIds:strings(reply.sourceIds,'sourceIds')})};
  return {idea,mode,fields};
}

function canonical(inputs:FactorInputs){
  return {...inputs,fields:[...new Set(inputs.fields??[])].sort()};
}
export function sameInputs(a:FactorInputs,b:FactorInputs){return isDeepStrictEqual(canonical(a),canonical(b));}
export function readImplementation(reply:Answer,design:Design,previous?:Revision){
  if(reply.status==='unsupported')return unsupported(reply);
  const mode=design.evaluationPlan.mode;
  for(const field of ['mode','evaluationMode']){
    if(reply[field]!==undefined&&reply[field]!==mode)invalidReply(field+' conflicts with the agreed mode '+mode+'. Omit it.');
  }
  const code=text(reply.code,'code');
  const inputs=previous&&reply.inputs===undefined?previous.inputs:declaration(reply.inputs,'inputs');
  if(!previous||sameInputs(previous.inputs,inputs))return {code,inputs};
  const before=previous.inputs;
  const {fields:original=[],...limits}=before,{fields:proposed=[],...changes}=inputs;
  const explain=!isDeepStrictEqual(limits,changes)||original.some(f=>!proposed.includes(f));
  const reason=explain?text(reply.inputsReason,'inputsReason'):'Added fields read by the implementation.';
  return {code,inputs,inputChange:{before,after:inputs,reason}};
}

export function readReview(reply:Answer){
  function verdict(value:Answer,path:string){
    if(typeof value.pass!=='boolean')invalidReply(path+'.pass must be a boolean.');
    const reason=value.pass&&value.reason===undefined?'':value.pass&&typeof value.reason==='string'?value.reason.trim():text(value.reason,path+'.reason');
    return {pass:value.pass,reason};
  }
  const quality=object(reply.codeQuality,'codeQuality');
  const codeQuality=verdict(quality,'codeQuality'),logic=verdict(object(reply.logic,'logic'),'logic');
  if(quality.inputCorrection!==undefined&&codeQuality.pass)invalidReply('codeQuality.inputCorrection requires codeQuality.pass=false.');
  return {codeQuality,logic,
    ...(quality.inputCorrection!==undefined&&{inputCorrection:declaration(quality.inputCorrection,'codeQuality.inputCorrection')}),
    ...(typeof quality.counterexample==='string'&&{counterexample:quality.counterexample}),
    ...(typeof reply.missingUnit==='string'&&{missingUnit:reply.missingUnit})};
}

function parentSummary({name,hypothesis,formula,evaluationMode,inputs}:Revision){
  return {name,hypothesis,formula,evaluationMode,inputs};
}
const blocked='Set status to supported, or unsupported with a reason if an essential requirement is impossible. Use null for unused nullable fields and [] for empty lists.';
export async function designPrompt(input:CandidateInput,driver:Driver,key:string,modes:EvaluationMode[],objection?:Objection,prior?:unknown,mutation?:Revision){
  const {config,role,ancestors,operation,benchmarkParents,sources}=input;
  const parents=mutation?[parentSummary(mutation)]:ancestors.map(p=>parentSummary(p.revisions.at(-1)!));
  const derived=Boolean(benchmarkParents?.length);
  const sample=input.feedback?.sample;
  const tried=operation==='inject'&&sample?[...sample.positive,...sample.negative].map(r=>r.hypothesis).filter(Boolean):undefined;
  return [researchPromptContext(config,modes.length===1?modes[0]:undefined),
    driver.operatorContract,await loadOperator(operatorFor(key,operation)),
    'Specify the expected direction, exact field names, literal row windows and any exclusions. A row lag counts observations. Preserve required conditions. IC measures predictive association and cannot establish a causal effect or matched-cohort difference.',
    derived&&'The assigned parent is compared on common observations. Include change describing what differs from it.',
    modes.length>1&&'Choose mode from '+modes.join(' or ')+'.',
    searchInstructions(config),
    'Return JSON with strings name, hypothesis, formula, rationale and an array fields. For intentional abstentions include sparse=true.',blocked,
    JSON.stringify({branch:input.id,...(objection?{prior,objection}:{brief:input.brief,lens:role.name,guide:role.guide,variation:input.mode,tried}),
      ...(parents.length&&{parents}),benchmarkParents,sources})].filter(Boolean).join('\n');
}

export async function implementationPrompt(input:CandidateInput,driver:Driver,design:Design,objection?:Objection,previous?:Revision){
  const sparse=design.sparse||previous?.code.includes('abstain');
  return [researchPromptContext(input.config,design.evaluationPlan.mode,false),driver.contract,sparse&&driver.sparseContract,
    previous&&await loadOperator('factor-repair'),
    'Implement this formula. Return JSON with the full function in code and its native input requirements in inputs (fields, minHistory, windowSeconds, maxAgeSeconds).',blocked,
    JSON.stringify({design,objection,...(previous&&{previous:{code:previous.code,inputs:previous.inputs}})})].filter(Boolean).join('\n');
}

const verdictFormat='Give separate codeQuality and logic verdicts. Set pass=true and reason="" for acceptance and null for unused fields. For each rejection set pass=false and give a reason identifying the expression or assumption and when it fails.';
const sparseReview='Trace warm-up, a known exclusion with another input missing, and an unknown input with no known exclusion.';
export function reviewPrompt(input:CandidateInput,revision:Revision,plan?:FactorResult['plan'],inputChange?:InputChange,evidence?:FactorResult){
  return [researchPromptContext(input.config,revision.evaluationMode,false),
    'Check codeQuality against the formula, prediction time, actual field use and declared requirements. Check logic separately. Can this measurement answer the hypothesis? An implementation error alone leaves the design intact.',
    revision.code.includes('abstain')&&sparseReview,
    inputChange&&'Review the proposed input change and its effect on eligible observations. Reject codeQuality if unjustified.',
    'You may give a minimal counterexample in codeQuality.counterexample. For a declaration-only defect, give the entire corrected inputs object in codeQuality.inputCorrection. Preserve real requirements. If a missing unit blocks the verdict, reject and identify the field in missingUnit.',
    verdictFormat,JSON.stringify({revision,preflight:plan,inputChange,evidence,
      ...(input.benchmarkParents?.length&&{parent:parentSummary(input.ancestors[0].revisions.at(-1)!)})})].filter(Boolean).join('\n');
}

export function promotionPrompt(context:string,revision:Revision,prediction:unknown,increment:unknown){
  return [context,'Independently check the code against the formula and the claim against the measurements. Compare discovery and confirmation coverage. Use the discovery direction throughout. A useful reversed signal can contradict the original prediction.',
    increment&&'For each claimed improvement, check the difference and sample size on common observations against that parent.',
    revision.code.includes('abstain')&&sparseReview,verdictFormat,JSON.stringify({revision,prediction,increment})].filter(Boolean).join('\n');
}

import {isDeepStrictEqual} from 'node:util';
import {factorInputs,type EvaluationMode,type FactorInputs,type Revision} from './method.ts';
import {invalidReply,object,strings,searchInstructions} from './agent.ts';
import type {ResearchSource} from './research-tools.ts';
import {researchPromptContext} from './research-context.ts';
import {barGuidance,loadOperator,operatorFor,quoteGuidance} from './evolution.ts';
import type {Driver,FactorResult} from './driver.ts';
import type {Branch} from './planning.ts';
import type {ResearchEvaluationPlan} from './design-feasibility.ts';

export type CandidateInput=Branch & {queuedAt?:number;brief?:string;sources?:ResearchSource[]};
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
  const {expectedDirection}=reply;
  if(expectedDirection!=='positive'&&expectedDirection!=='negative'&&expectedDirection!=='exploratory')
    invalidReply('expectedDirection must be positive, negative or exploratory.');
  const idea={name:text(reply.name,'name'),hypothesis:text(reply.hypothesis,'hypothesis'),formula:text(reply.formula,'formula'),
    rationale:text(reply.rationale,'rationale'),...(derived&&{change:text(reply.change,'change')}),
    ...(reply.sparse===true&&{sparse:true as const}),
    ...(reply.sourceIds!==undefined&&{sourceIds:strings(reply.sourceIds,'sourceIds')})};
  return {idea,mode,fields,expectedDirection} as const;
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
  return [driver.operatorContract,
    'Specify one output vector. Include exact fields, literal windows, relevant timing assumptions, component definitions and all exclusions in formula. The coder cannot see other branches. A row lag counts observations. Preserve user conditions. Narrow optional branch suggestions to one testable association. A single IC cannot establish a causal effect, a difference between regimes or a null effect in excluded rows.',
    'State the measurable prediction in hypothesis. Keep its possible cause in rationale. There identify the simplest comparable signal, what information should remain beyond it at this horizon and what would refute the prediction. Justify lookbacks and exclusions from the mechanism. Prefer continuous exposure over optional filters. Consider whether stale inputs or bid-ask bounce alone could explain the sign.',
    'Set expectedDirection to positive or negative for the raw formula versus forward returns. Use exploratory only for an explicitly two-sided hypothesis. Return name, hypothesis, formula, rationale and fields. For intentional abstentions include sparse=true.',blocked,
    searchInstructions(config),await loadOperator(operatorFor(key,operation)),
    config.webResearch&&'A title alone cannot establish a finding. For cited excerpts, distinguish the reported mechanism and required inputs from your assumptions about this market, sampling interval and horizon.',
    derived&&'The assigned parent is compared on common observations. Include change describing what differs from it.',
    modes.length>1&&'Choose mode from '+modes.join(' or ')+'.',
    researchPromptContext(config,modes.length===1?modes[0]:undefined),
    JSON.stringify({sources,branch:input.id,brief:input.brief,fixedReturnControlLag:config.fixedReturnControlLag,...(objection?{prior,objection}:{lens:role.name,guide:role.guide,variation:input.mode,tried}),
      ...(parents.length&&{parents}),benchmarkParents})].filter(Boolean).join('\n');
}

const nativeInputs='inputs.fields names physical native columns only (values of fieldCatalog.aliases). Index and derived decision fields need no declaration. minHistory counts required native observations including the current one. Account for nested lags and full native windows. Decision-row history is separate. windowSeconds must be positive. Set maxAgeSeconds to 0 to require the source event at the observation or decision time, or null for no age limit. maxLabelAgeSeconds applies only to the target.';
export async function implementationPrompt(input:CandidateInput,driver:Driver,design:Design,objection?:Objection,previous?:Revision){
  const sparse=design.sparse||previous?.code.includes('abstain');
  return [driver.contract,
    'Implement this formula. Return JSON with the full function in code and its native input requirements in inputs (fields, minHistory, windowSeconds, maxAgeSeconds).',nativeInputs,blocked,
    sparse&&driver.sparseContract,previous&&await loadOperator('factor-repair'),
    researchPromptContext(input.config,design.evaluationPlan.mode,false),
    JSON.stringify({design,objection,...(previous&&{previous:{code:previous.code,inputs:previous.inputs}})})].filter(Boolean).join('\n');
}

const verdictFormat='Give separate codeQuality and logic verdicts. Set pass=true and reason="" for acceptance and null for unused fields. For each rejection set pass=false and give a reason identifying the expression or assumption and when it fails.';
const sparseReview='Trace warm-up, a known exclusion with another input missing, and an unknown input with no known exclusion. Use only cases possible under the stated input guarantees.';
export function reviewPrompt(input:CandidateInput,revision:Revision,plan?:FactorResult['plan'],inputChange?:InputChange,evidence?:FactorResult,unread?:string[]){
  return ['Check codeQuality against the formula, prediction time, actual field use and declared requirements. Check logic separately. Does expectedDirection match the hypothesis and raw formula? Can this measurement answer the hypothesis? An implementation error alone leaves the design intact.',
    'You may give a minimal counterexample in codeQuality.counterexample. For a declaration-only defect, give the entire corrected inputs object in codeQuality.inputCorrection. Preserve real requirements. If a missing unit blocks the verdict, reject and identify the field in missingUnit.',
    verdictFormat,nativeInputs,
    plan&&'preflight.nativeFields lists every physical column read, including event inputs. An empty list is valid.',
    unread&&'Reconsider the declaration. Your proposed additions are not native inputs read by this code: '+unread.join(', '),
    revision.code.includes('abstain')&&sparseReview,
    inputChange&&'Review the proposed input change and its effect on eligible observations. Reject codeQuality if unjustified.',
    researchPromptContext(input.config,revision.evaluationMode,false),JSON.stringify({revision,preflight:plan,inputChange,evidence,
      ...(input.benchmarkParents?.length&&{parent:parentSummary(input.ancestors[0].revisions.at(-1)!)})})].filter(Boolean).join('\n');
}

export function promotionPrompt(context:string,revision:Revision,prediction:unknown,increment:unknown){
  return ['Independently check the code against the formula and the claim against the measurements. Compare discovery and confirmation coverage. Check the raw association against expectedDirection. Exploratory direction is chosen once on discovery and cannot establish a prespecified prediction.',
    increment&&'Check every required control and parent on common observations. A diagnostic compares a simple market mechanism on its own paired rows. Matching it can replicate a known effect. Do not claim novelty or added value without beating it. Compare gains, UTC-day clustered standard errors and any reported same-row current vs delayed Rank IC. A gain lost after one step cannot support persistence. Compare the configured target with stability.midpoint or stability.askToBid on matched observations when present. Limit conclusions to the price basis supported. Treat adjustedGain as a discovery ranking heuristic. Reused dates and multiple trials weaken claims of independent replication. Reject claims exceeding the measurements.',
    typeof prediction==='object'&&prediction!==null&&'topLongQuote' in prediction&&quoteGuidance,
    typeof prediction==='object'&&prediction!==null&&'topLongBar' in prediction&&barGuidance,
    revision.code.includes('abstain')&&sparseReview,verdictFormat,context,JSON.stringify({revision,prediction,increment},function(key,value){
      // Totals already describe the all-supported case. Keep per-name exceptions for review.
      if(key==='instrumentSupport'&&this.supportedSeries===this.series)return;
      return value;
    })].filter(Boolean).join('\n');
}

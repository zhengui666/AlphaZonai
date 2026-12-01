import type {EvaluationMode} from './method.ts';

export type ResearchEvaluationPlan={
  mode:EvaluationMode;
  clock:'observations'|'decisions';
  method:'predictive_association'|'aligned_baseline';
  fields:string[];
};

export const researchPlanRules=[
  'Include evaluationPlan: {mode, clock, method, fields}. List only the exact native or documented decision fields the hypothesis needs.',
  'Use clock "observations" for time_series and "decisions" for cross_sectional. A fixed-duration prerequisite may use observed timestamp guards; do not promise duration-based rolling on irregular observations.',
  'Method "predictive_association" measures association with forward returns (IC/rank IC), not incremental effects conditional on matched controls. Use "aligned_baseline" only for an assigned baseline comparison on their common observations. Neither method runs an arbitrary matched-cohort, subgroup, residualization, or causality test.',
  'If a desired test needs a missing field, unavailable operator, or unavailable evaluation method, either specify a narrower executable hypothesis and what its results can establish or return {"status":"unsupported","reason":"<exact missing capability>"}.',
].join('\n');

const panelFields=new Set(['quote_bid','quote_ask','quote_mid','quote_ts','event_signal']);
export function designFeasibility(plan:unknown,config:{featureColumns?:string[];decisionLabelRows?:number;labelRows?:number;
  preflightFacts?:{supportedModes:(EvaluationMode|null)[]}},requested:EvaluationMode|undefined,baseline:boolean):
  {plan:ResearchEvaluationPlan}|{reason:string}{
  const p=plan as Partial<ResearchEvaluationPlan>|null;
  if(!p||typeof p!=='object'||!Array.isArray(p.fields)||p.fields.some(field=>typeof field!=='string'||!field.trim()))
    return {reason:'Declare an evaluationPlan with an explicit mode, clock, method, and exact input fields.'};
  if((p.mode!=='time_series'&&p.mode!=='cross_sectional')||(requested&&p.mode!==requested))
    return {reason:'The proposed evaluation mode is not available for this branch.'};
  if((p.mode==='cross_sectional'&&p.clock!=='decisions')||(p.mode==='time_series'&&p.clock!=='observations'))
    return {reason:'The declared clock does not match the selected evaluator. Event counts cannot stand in for fixed-duration windows.'};
  if(p.method!=='predictive_association'&&!(p.method==='aligned_baseline'&&baseline))
    return {reason:'This branch cannot execute the proposed method. Ordinary IC does not measure a matched-control claim.'};
  if(config.preflightFacts&&!config.preflightFacts.supportedModes.includes(p.mode)||
     p.mode==='cross_sectional'&&config.decisionLabelRows===0||p.mode==='time_series'&&config.labelRows===0)
    return {reason:'The prepared snapshot has no eligible evaluation support for this mode.'};
  if(config.featureColumns){
    const unavailable=p.fields.filter(field=>!config.featureColumns!.includes(field)&&!(p.mode==='cross_sectional'&&panelFields.has(field)));
    if(unavailable.length)return {reason:'Unavailable input fields: '+unavailable.join(', ')};
  }
  return {plan:{mode:p.mode,clock:p.clock,method:p.method,fields:[...new Set(p.fields)]}};
}

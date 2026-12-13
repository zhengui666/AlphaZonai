import type {EvaluationMode} from './method.ts';
import type {Coverage} from './driver.ts';

export type ResearchEvaluationPlan={
  mode:EvaluationMode;
  expectedDirection:'positive'|'negative'|'exploratory';
  clock:'observations'|'decisions';
  method:'predictive_association'|'aligned_baseline';
  fields:string[];
  baselineId?:string;
};
type Snapshot=Pick<Coverage,'fieldCatalog'|'preflightFacts'|'labelRows'|'decisionLabelRows'>&{
  evaluationMode?:EvaluationMode;featureColumns?:string[];
};
const modes:EvaluationMode[]=['time_series','cross_sectional'];

// A preparation shortcut that didn't prove eligibility is not proof of failure.
export function availableModes(config:Snapshot,inherited?:EvaluationMode){
  return modes.filter(mode=>(!config.evaluationMode||config.evaluationMode===mode)&&(!inherited||inherited===mode)&&
    (!config.fieldCatalog||config.fieldCatalog[mode])&&config.preflightFacts?.modes[mode]?.status!=='insufficient'&&
    (mode==='cross_sectional'?config.decisionLabelRows:config.labelRows)!==0);
}

export function designFeasibility(config:Snapshot,mode:EvaluationMode,fields:string[],baselineId?:string,expectedDirection:ResearchEvaluationPlan['expectedDirection']='exploratory'):
  {plan:ResearchEvaluationPlan}|{reason:string}{
  if(!availableModes(config).includes(mode))return {reason:config.preflightFacts?.modes[mode]?.detail??'No eligible observations for '+mode+'.'};
  const columns=config.fieldCatalog?.[mode];
  const available=columns?[...columns.native,...columns.index,...columns.derived]:config.featureColumns;
  if(available){
    const missing=fields.filter(field=>!available.includes(field));
    if(missing.length)return {reason:'Unavailable fields for '+mode+' — '+missing.join(', ')};
  }
  return {plan:{mode,expectedDirection,clock:mode==='time_series'?'observations':'decisions',
    method:baselineId?'aligned_baseline':'predictive_association',...(baselineId&&{baselineId}),fields:[...new Set(fields)]}};
}

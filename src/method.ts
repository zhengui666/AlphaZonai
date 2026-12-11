import {arr,compile,int,num,obj,opt,str,type Static} from '@earendil-works/pi-schema';
import type {ResearchEvaluationPlan} from './design-feasibility.ts';

export const metrics = ['ic','rank_ic','icir','rank_icir','mi'] as const;
export const paper = {initial:80, parents:32, children:96, generations:24, subcycle:8, injectEvery:2, inject:8, repairs:2, plateauWindow:0, plateauDelta:0.001, nanLimit:0.3, qualified:0.65, elite:0.8, floors:[0.005,0.005,0.05,0.05,0.02], eliteFloors:[0.01,0.01,0.1,0.1,0.02]};
export const minute = {...paper, initial:24, parents:12, children:36, generations:8, inject:4, floors:[0.002,0.002,0.025,0.025,0.005], eliteFloors:[0.004,0.004,0.05,0.05,0.01]};
export const roles = [
  [['MarketCycle','Compare returns over short and long windows to find recurring phases and turning points.'],['VolatilityRegime','Compare current volatility with this instrument’s own history.']],
  [['TailRisk','Measure the size of large losses and how often they cluster.'],['CrashPredictor','Look for changes that tend to precede a sudden price drop.']],
  [['Liquidity','Estimate price impact from how far the price moves for a given volume.'],['OrderImbalance','Estimate buying and selling pressure from the available bar fields.'],['PriceVolumeCoherence','Test how volume changes when prices rise or fall.'],['VolumeStructure','Track shifts in traded volume and how long high or low volume persists.']],
  [['DailyTrend','Test whether prices keep moving in the same direction across rolling windows.'],['Reversal','Identify price moves that tend to reverse and the conditions under which they do.'],['RangeVol','Estimate volatility from the high–low range and the open-to-close move.'],['LagResponse','Measure how prices respond in the periods after a shock.'],['VolAsymmetry','Compare the variability of positive and negative returns.']],
  [['Drawdown','Measure the decline from a prior peak and the path of the recovery.'],['Fractal','Compare price roughness and persistence across time scales.']],
  [['RegimeGating','Use an observable change in market conditions to decide when the signal applies.'],['Stability','Test whether the same relationship holds as local market conditions change.']],
  [['BarShape','Compare the candle body with its upper and lower wicks.'],['Creative','Propose an explanation the other hypotheses do not cover. Say which observation would contradict it.'],['Composite','Combine signals that measure different effects and identify what each adds.'],['Herding','Use observations from the same point in time to detect instruments moving together.']]
].flatMap((tier,i)=>tier.map(([name,guide])=>({name,guide,tier:i+1})));
export const modes = [
  'Light rewrite. Change the wording and keep the prediction.',
  'Moderate rewrite. Frame the same question from another angle.',
  'Creative rewrite. Give another explanation for the same effect and say why it fits.',
  'Divergent rewrite. Ask a different question about a related effect.',
  'Concrete rewrite. Express the prediction as calculations on the available fields.'
];
export function rng(seed:number) {let state=seed>>>0; return ()=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return state/4294967296;};}
export function shuffle<T>(xs:T[], random:()=>number) {const result=[...xs];for(let i=result.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[result[i],result[j]]=[result[j],result[i]];}return result;}
export function quantile(xs:number[], q:number) {if(!xs.length)return null;const a=[...xs].sort((x,y)=>x-y), p=q*(a.length-1), i=Math.floor(p);return a[i]+(a[Math.ceil(p)]-a[i])*(p-i);}
export type EvaluationMode = 'time_series'|'cross_sectional';
export type Scores = Record<string,number|null>;
export type SignalDirection = 1|-1;
const seconds=opt(num({exclusiveMinimum:0}));
const inputsSchema=obj({fields:opt(arr(str({minLength:1}))),minHistory:opt(int({minimum:1,maximum:Number.MAX_SAFE_INTEGER})),windowSeconds:seconds,maxAgeSeconds:seconds});
export const factorInputs=compile(inputsSchema);
export type FactorInputs=Static<typeof inputsSchema>;
export type CandidateTimings = Partial<Record<'queue'|'generation'|'preflightWait'|'preflight'|'review'|'repair'|'reviewRepair'|'factorScoring',number>>;
export type FactorOperator = 'factor-seed'|'factor-inject'|'factor-mutate'|'factor-crossover'|'factor-repair'|'factor-improve';
export type Revision = {
  stage:string; name:string; hypothesis:string; formula:string; code:string; evaluationMode?:EvaluationMode; inputs?:FactorInputs;
  revisionId?:string; operator?:FactorOperator; parentRevisionIds?:string[]; libraryId?:string; parentLibraryIds?:string[];
  change?:string; rationale?:string; evaluationPlan?:ResearchEvaluationPlan;
};
export type Candidate = {
  id:string; parents:string[]; operation:string; parentFallback?:string; role:string; mode:string; brief?:string; sessions?:Partial<Record<'miner'|'research'|'coder'|'reviewer',string>>;
  revisions:Revision[]; reviews:{stage:string; reason:string; pass:boolean; revisionId?:string}[];
  promotion?:{status:'confirmed'|'rejected'|'unconfirmed';sessionId?:string;detail?:string};
  baselineId?:string;fixedControlRequired?:boolean;
  benchmark?:{status:'supported'|'unsupported'|'unconfirmed';detail:string};
  scores?:Scores; rawScores?:Scores; direction?:SignalDirection;
  confirmation?:{status:'passed'|'failed'|'unconfirmed';scores?:Scores;rawScores?:Scores;direction?:SignalDirection;coverage?:unknown;detail?:string};
  failure?:string; detail?:string; coverage?:unknown; timingsMs?:CandidateTimings;
};
type ScoreResult = Pick<Candidate,'scores'|'failure'|'coverage'|'direction'>;
export function orientScores(rawScores:Scores,direction:SignalDirection=rawScores.rank_ic!<0?-1:1){
  return {direction,rawScores,scores:Object.fromEntries(Object.entries(rawScores).map(([k,v])=>
    [k,v!=null&&['ic','rank_ic','icir','rank_icir'].includes(k)?direction*v:v]))};
}
export function predictiveKeys(keys:readonly string[]){
  return keys.includes('ic')&&keys.includes('rank_ic');
}
export function hasScores(row:ScoreResult,keys:readonly string[]=metrics){
  const required=predictiveKeys(keys)?['ic','rank_ic']:keys;
  return !row.failure&&(row.coverage as {sufficientSupport?:boolean}|undefined)?.sufficientSupport!==false&&
    required.every(k=>Number.isFinite(row.scores?.[k]));
}
export function signedSupport(row:ScoreResult,rankFloor:number){
  const observed=(row.coverage as {supportedDirection?:number}|undefined)?.supportedDirection;
  return hasScores(row)&&row.scores!.ic!>0&&row.scores!.rank_ic!>=rankFloor&&
    (observed===undefined||observed===(row.direction??1));
}
export function scoringOrder(a:ScoreResult&{id:string},b:ScoreResult&{id:string},keys:readonly string[]=metrics){
  const order=predictiveKeys(keys)?['rank_ic','ic']:keys;
  return order.map(k=>b.scores![k]! - a.scores![k]!).find(n=>n!==0) || a.id.localeCompare(b.id);
}
export function select(rows:Candidate[], prior:Candidate[], config=paper, keys:readonly string[]=metrics,
  allowExploratoryLibraryParents=false) {
  const scored=(a:Candidate)=>hasScores(a,keys);
  const measured=rows.filter(scored);
  // Explicit library searches can breed on discovery scores while the holdout is still sealed.
  const promotable=(a:Candidate)=>(!a.fixedControlRequired||a.benchmark?.status==='supported')&&
    (!a.baselineId||a.benchmark?.status==='supported'||allowExploratoryLibraryParents)&&
    (!a.confirmation||a.confirmation.status==='passed')&&(!a.promotion||a.promotion.status==='confirmed');
  const eligible=measured.filter(promotable);
  // Confirmation can veto a measured revision without moving the generation's cutoffs.
  const bands=(q:number)=>keys.map(k=>quantile(measured.flatMap(a=>Number.isFinite(a.scores![k])?[a.scores![k]!]:[]),q));
  const qualified=bands(config.qualified), elite=bands(config.elite);
  const rank=keys.indexOf('rank_ic');
  const pass=(a:Candidate,b:(number|null)[],floors:number[])=>predictiveKeys(keys)?
    signedSupport(a,floors[rank])&&(!a.confirmation?.scores||signedSupport(a.confirmation,floors[rank]))&&
      (measured.length===1||a.scores!.rank_ic!>b[rank]!):
    keys.every((k,i)=>b[i]!==null && a.scores![k]!>b[i]! && a.scores![k]!>=floors[i]);
  const compare=(a:Candidate,b:Candidate)=>scoringOrder(a,b,keys);
  const elites=eligible.filter(a=>pass(a,elite,config.eliteFloors)).sort(compare);
  const carry=prior.filter(a=>scored(a)&&promotable(a)).sort(compare).slice(0,2);
  const parents=[...new Map([...carry,...eligible.filter(a=>pass(a,qualified,config.floors)).sort(compare)].map(a=>[a.id,a])).values()].slice(0,config.parents);
  const unscored=rows.filter(a=>!scored(a)).sort((a,b)=>Number(!a.failure)-Number(!b.failure) || a.id.localeCompare(b.id)).slice(0,2);
  const negative=eligible.filter(a=>!pass(a,qualified,config.floors)).sort((a,b)=>compare(b,a)).slice(0,2-unscored.length);
  return {qualified,elite,elites,parents,unscored,negative,eligible};
}

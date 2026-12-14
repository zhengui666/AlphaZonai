import {z,type JSONType as JsonValue} from 'zod';
import type {ResearchEvaluationPlan} from './design-feasibility.ts';

export const metrics = ['ic','rank_ic','icir','rank_icir','mi'] as const;
export const paper = {initial:80, parents:32, children:96, generations:24, subcycle:8, injectEvery:2, inject:8, repairs:2, plateauWindow:0, plateauDelta:0.001, nanLimit:0.3, qualified:0.65, elite:0.8, floors:[0.005,0.005,0.05,0.05,0.02], eliteFloors:[0.01,0.01,0.1,0.1,0.02]};
export const minute = {...paper, initial:24, parents:12, children:36, generations:8, inject:4, floors:[0.002,0.002,0.025,0.025,0.005], eliteFloors:[0.004,0.004,0.05,0.05,0.01]};
export type Rules=typeof paper & {parallel?:number; maxCandidates:number; maxModelCalls:number};
export const roles = [
  [['MarketCycle','Compare returns over short and long windows to find recurring phases and turning points.'],['VolatilityRegime','Compare current volatility with this instrument’s own history.']],
  [['TailRisk','Measure the size of large losses and how often they cluster.'],['CrashPredictor','Look for changes that tend to precede a sudden price drop.']],
  [['Liquidity','Estimate price impact from how far the price moves for a given volume.'],['OrderImbalance','Estimate buying and selling pressure from observed quantities on each side or signed trade sizes.'],['PriceVolumeCoherence','Test how volume changes when prices rise or fall.'],['VolumeStructure','Track shifts in traded volume and how long high or low volume persists.']],
  [['DailyTrend','Test whether prices keep moving in the same direction across rolling windows.'],['Reversal','Identify price moves that tend to reverse and the conditions under which they do.'],['RangeVol','Estimate volatility from the high–low range and the open-to-close move.'],['LagResponse','Measure how prices respond in the periods after a shock.'],['VolAsymmetry','Compare the variability of positive and negative returns.']],
  [['Drawdown','Measure the decline from a prior peak and the path of the recovery.'],['Fractal','Compare price roughness and persistence across time scales.']],
  [['RegimeGating','Use an observable change in market conditions to decide when the signal applies.'],['Stability','Test whether the same relationship holds as local market conditions change.']],
  [['BarShape','Compare the candle body with its upper and lower wicks.'],['Creative','Propose an explanation the other hypotheses do not cover. Say which observation would contradict it.'],['Composite','Combine signals that measure different effects and identify what each adds.'],['Herding','Use observations from the same point in time to detect instruments moving together.']]
].flatMap((tier,i)=>tier.map(([name,guide])=>({name,guide,tier:i+1})));
export const modes = [
  'Test the immediate response to the observed change.',
  'Test whether the effect reverses at a longer observation lag.',
  'Test a competing explanation with a distinct measurable prediction.',
  'Use one continuously measured state to scale the exposure and predict its signed association.',
  'Test whether the effect survives scaling by the recent level of activity.',
  'Contrast a level with its change over a short trailing window.',
  'Compare the latest observation with the midpoint of its trailing range.',
  'Isolate the contribution of one component of a composite signal.'
];
export function rng(seed:number) {let state=seed>>>0; return ()=>{state=(Math.imul(1664525,state)+1013904223)>>>0;return state/4294967296;};}
export function shuffle<T>(xs:T[], random:()=>number) {const result=[...xs];for(let i=result.length-1;i>0;i--){const j=Math.floor(random()*(i+1));[result[i],result[j]]=[result[j],result[i]];}return result;}
export function quantile(xs:number[], q:number) {if(!xs.length)return null;const a=[...xs].sort((x,y)=>x-y), p=q*(a.length-1), i=Math.floor(p);return a[i]+(a[Math.ceil(p)]-a[i])*(p-i);}
export type EvaluationMode = 'time_series'|'cross_sectional';
export type Scores = Record<string,number|null>;
export type SignalDirection = 1|-1;
export type DiscoveryGain={trials:number;minGain:number;adjustedGain?:number};
export const factorInputs=z.strictObject({
  fields:z.array(z.string().min(1)).optional(),minHistory:z.int().positive().optional(),
  windowSeconds:z.number().positive().optional(),maxAgeSeconds:z.number().nonnegative().optional(),
});
export type FactorInputs=z.infer<typeof factorInputs>;
export type CandidateTimings = Partial<Record<'queue'|'generation'|'preflightWait'|'preflight'|'review'|'repair'|'reviewRepair'|'factorScoring',number>>;
export type FactorOperator = 'factor-seed'|'factor-inject'|'factor-mutate'|'factor-crossover'|'factor-repair'|'factor-improve';
export type Revision = {
  stage:string; name:string; hypothesis:string; formula:string; code:string; evaluationMode:EvaluationMode; inputs:FactorInputs;
  sourceIds?:string[]; sources?:{id:string;title:string;url?:string}[];
  revisionId?:string; operator?:FactorOperator; parentRevisionIds?:string[]; libraryId?:string; parentLibraryIds?:string[];
  crossoverDirection?:SignalDirection;
  change?:string; rationale?:string; evaluationPlan?:ResearchEvaluationPlan;
};
export type Candidate = {
  id:string; parents:string[]; operation:string; parentFallback?:string; role:string; mode:string; brief?:string; sessions?:Partial<Record<'research'|'coder'|'reviewer',string>>;
  revisions:Revision[]; reviews:{stage:string; reason:string; pass:boolean; revisionId?:string}[];
  promotion?:{status:'confirmed'|'rejected'|'unconfirmed';sessionId?:string;detail?:string};
  duplicateOf?:string;baselineId?:string;componentBranchIds?:string[];fixedControlRequired?:boolean;
  discoveryBenchmark?:Candidate['benchmark'] & {quality?:DiscoveryGain};
  benchmark?:{status:'supported'|'unsupported'|'unconfirmed';detail:string};
  scores?:Scores; rawScores?:Scores;rawSelectionScores?:Scores;selectionScores?:Scores; direction?:SignalDirection;
  confirmation?:{status:'passed'|'failed'|'unconfirmed';scores?:Scores;rawScores?:Scores;rawSelectionScores?:Scores;selectionScores?:Scores;direction?:SignalDirection;coverage?:Record<string,JsonValue>;detail?:string};
  failure?:string; detail?:string; coverage?:Record<string,JsonValue>; timingsMs?:CandidateTimings;
};

type ScoreResult=Pick<Candidate,'scores'|'selectionScores'|'failure'|'coverage'|'direction'>;

function oriented(values:Scores,direction:SignalDirection):Scores {
  return Object.fromEntries(Object.entries(values).map(([k,v])=>
    [k,v!=null&&['ic','rank_ic','icir','rank_icir'].includes(k)?direction*v:v]));
}

export function orientScores(rawScores:Scores,fixed?:SignalDirection,rawSelectionScores?:Scores) {
  const direction:SignalDirection=fixed??((rawSelectionScores??rawScores).rank_ic!<0?-1:1);
  return {direction,rawScores,scores:oriented(rawScores,direction),
    ...(rawSelectionScores&&{rawSelectionScores,selectionScores:oriented(rawSelectionScores,direction)})};
}

export function predictiveKeys(keys:readonly string[]){
  return keys.includes('ic')&&keys.includes('rank_ic');
}
const ranking=(row:ScoreResult)=>row.selectionScores??row.scores;
export function hasScores(row:ScoreResult,keys:readonly string[]=metrics){
  const required=predictiveKeys(keys)?['ic','rank_ic']:keys;
  return !row.failure&&row.coverage?.sufficientSupport!==false&&required.every(k=>Number.isFinite(ranking(row)?.[k]));
}
export function signedSupport(row:ScoreResult,rankFloor:number){
  const observed=row.coverage?.supportedDirection;
  const score=ranking(row);
  return hasScores(row)&&score!.ic!>0&&score!.rank_ic!>=rankFloor&&
    (observed===undefined||observed===(row.direction??1));
}
export function scoringOrder(a:ScoreResult&{id:string},b:ScoreResult&{id:string},keys:readonly string[]=metrics){
  const order=predictiveKeys(keys)?['rank_ic','ic']:keys;
  return order.map(k=>ranking(b)![k]! - ranking(a)![k]!).find(n=>n!==0) || a.id.localeCompare(b.id);
}

type Band=(number|null)[];
type SelectionGroup={
  mode:EvaluationMode;signalKind:'binary'|'continuous';
  ordered:string[];parents:string[];elites:string[];
  qualified:Band;elite:Band;quantileApplied:boolean;rankingMetric?:'pairedGain';
};
export type FrozenSelection={groups:SelectionGroup[];reasons:Record<string,string>;controlGains?:Record<string,DiscoveryGain>};

function discoveryPools(rows:Candidate[],config:typeof paper,keys:readonly string[],exploratory:boolean):FrozenSelection {
  const pools=new Map<string,{mode:EvaluationMode;signalKind:SelectionGroup['signalKind'];rows:Candidate[]}>();
  const reasons:Record<string,string>={};
  const rank=keys.indexOf('rank_ic'),predictive=predictiveKeys(keys);
  const absolute=(a:Candidate,floors:number[])=>predictive?signedSupport(a,floors[rank]):
    keys.every((k,i)=>ranking(a)![k]!>=floors[i]);
  for(const row of rows){
    const compared=row.discoveryBenchmark??row.benchmark;
    if(!hasScores(row,keys))reasons[row.id]=row.failure??'INSUFFICIENT_SUPPORT';
    else if(!absolute(row,config.floors))reasons[row.id]='DIRECTION_OR_FLOOR';
    else if((row.fixedControlRequired||row.discoveryBenchmark||(!exploratory&&row.baselineId))&&compared?.status!=='supported')
      reasons[row.id]='DISCOVERY_COMPARISON';
    else {
      const mode=row.revisions.at(-1)?.evaluationMode??'time_series';
      const signalKind=row.coverage?.signalKind==='binary'?'binary':'continuous';
      // Within a run, data source, universe, label field and horizon are fixed per mode.
      const key=mode+'/'+signalKind;
      if(!pools.has(key))pools.set(key,{mode,signalKind,rows:[]});
      pools.get(key)!.rows.push(row);
    }
  }
  const groups:SelectionGroup[]=[];
  const sorted=[...pools.entries()].sort(([a],[b])=>a.localeCompare(b));
  for(const [i,[,{mode,signalKind,rows:pool}]] of sorted.entries()){
    const seen=new Set<string>();
    const paired=predictive&&pool.every(row=>row.discoveryBenchmark?.quality);
    // With no estimate of day-to-day variation a raw gain must not outrank an adjusted gain.
    function byGain(a:Candidate,b:Candidate){
      const x=a.discoveryBenchmark!.quality!,y=b.discoveryBenchmark!.quality!;
      return Number(y.adjustedGain!=null)-Number(x.adjustedGain!=null)||
        (y.adjustedGain??y.minGain)-(x.adjustedGain??x.minGain);
    }
    const unique=pool.sort((a,b)=>(paired&&byGain(a,b))||scoringOrder(a,b,keys)).filter(row=>{
      const fingerprint=row.coverage?.rankDigest;
      if(typeof fingerprint!=='string'||!fingerprint)return true;
      if(seen.has(fingerprint)){reasons[row.id]='DUPLICATE_RANKS';return false;}
      seen.add(fingerprint);
      return true;
    });
    const band=(q:number)=>keys.map(k=>quantile(unique.flatMap(a=>{
      const v=ranking(a)![k];
      return v!==null&&Number.isFinite(v)?[v]:[];
    }),q));
    const qualified=band(config.qualified),elite=band(config.elite);
    const slots=Math.floor(config.parents/sorted.length)+(i<config.parents%sorted.length?1:0);
    // Keep the same percentile capacity when ordering by paired gain. Absolute floors stay in raw score units.
    const choose=(q:number,cutoff:Band,floors:number[])=>{
      const boundary=unique[Math.floor((1-q)*(unique.length-1)+1e-10)];
      return unique.filter(a=>absolute(a,floors)&&(unique.length===1||(paired?byGain(a,boundary)<=0:
        predictive?ranking(a)!.rank_ic!>=cutoff[rank]!:
          keys.every((k,j)=>cutoff[j]!==null&&ranking(a)![k]!>=cutoff[j]!))))
        .slice(0,Math.min(slots,Math.max(1,Math.ceil(unique.length*(1-q)-1e-10)))).map(a=>a.id);
    };
    const parents=choose(config.qualified,qualified,config.floors);
    const elites=choose(config.elite,elite,config.eliteFloors);
    for(const row of unique)if(!parents.includes(row.id)&&!elites.includes(row.id))reasons[row.id]='BELOW_GROUP_CUTOFF';
    groups.push({mode,signalKind,ordered:unique.map(a=>a.id),parents,elites,qualified,elite,quantileApplied:unique.length>1,...(paired&&{rankingMetric:'pairedGain' as const})});
  }
  return {groups,reasons};
}

// Once frozen, this list can only lose members. Holdout scores never move a discovery boundary.
export function select(rows:Candidate[],prior:Candidate[],config=paper,keys:readonly string[]=metrics,
                       exploratory=false,frozen?:FrozenSelection) {
  const selection=frozen??discoveryPools(rows,config,keys,exploratory);
  const reasons={...selection.reasons};
  const byId=new Map(rows.map(row=>[row.id,row]));
  function accepted(row:Candidate){
    if(!hasScores(row,keys))return false;
    if(row.confirmation&&row.confirmation.status!=='passed')reasons[row.id]=row.confirmation.status==='failed'?'CONFIRMATION_FAILED':'UNCONFIRMED';
    else if(row.confirmation?.scores&&predictiveKeys(keys)&&!signedSupport(row.confirmation,config.floors[keys.indexOf('rank_ic')]))reasons[row.id]='CONFIRMATION_FAILED';
    else if(!exploratory&&(row.fixedControlRequired||row.baselineId||row.discoveryBenchmark)&&row.benchmark?.status!=='supported')reasons[row.id]='COMPARISON_UNCONFIRMED';
    else if(row.promotion?.status==='unconfirmed')reasons[row.id]='REVIEW_UNCONFIRMED';
    else if(row.promotion?.status==='rejected')reasons[row.id]='REVIEW_REJECTED';
    return !reasons[row.id];
  }
  const retained=(ids:string[])=>ids.flatMap(id=>{
    const row=byId.get(id);
    return row&&accepted(row)?[row]:[];
  });
  const elites=selection.groups.flatMap(group=>retained(group.elites));
  const fresh=selection.groups.flatMap(group=>retained(group.parents));
  const carry=prior.filter(accepted).slice(0,Math.min(2,Math.max(0,config.parents-fresh.length)));
  const parents=[...new Map([...fresh,...carry].map(a=>[a.id,a])).values()];
  const positive=[...new Map([...elites,...fresh].map(a=>[a.id,a])).values()];
  const unscored=rows.filter(a=>!hasScores(a,keys)).sort((a,b)=>Number(!a.failure)-Number(!b.failure)||a.id.localeCompare(b.id)).slice(0,2);
  const negative=rows.filter(a=>hasScores(a,keys)&&['BELOW_GROUP_CUTOFF','DIRECTION_OR_FLOOR','DISCOVERY_COMPARISON'].includes(reasons[a.id]))
    .sort((a,b)=>scoringOrder(b,a,keys)).slice(0,2);
  const single=selection.groups.length===1?selection.groups[0]:undefined;
  return {selection,reasons,qualified:single?.qualified??keys.map(()=>null),elite:single?.elite??keys.map(()=>null),
    elites,parents,positive,negative,unscored,eligible:positive};
}

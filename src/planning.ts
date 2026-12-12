import {modes,roles,rng,shuffle,type Candidate,type EvaluationMode} from './method.ts';
import type {DiscoveredFactor} from './factor-discovery.ts';
import type {FactorEntry} from './factor-library.ts';
import type {Feedback,RunConfig} from './run-state.ts';

export type ParentSource=Pick<Candidate,'id'|'revisions'>&{compatibleModes?:EvaluationMode[]};
export function libraryParent(entry:FactorEntry,compatibleModes:EvaluationMode[]):ParentSource {
  const {id,name,stage,hypothesis,formula,code,inputs,evaluationMode}=entry;
  return {id,compatibleModes,revisions:[{revisionId:id,libraryId:id,stage,name,hypothesis,formula,code,inputs,evaluationMode}]};
}
export function parentModes(parent:ParentSource):EvaluationMode[]{
  const mode=parent.revisions.at(-1)?.evaluationMode;
  return parent.compatibleModes??(mode?[mode]:[]);
}
type BenchmarkParent=Pick<DiscoveredFactor,'id'|'evaluationMode'|'adaptation'>;
type PlannedBranch={id:string;role:{name:string;guide:string;tier?:number};mode:string;operation:string;ancestors:ParentSource[];
  inheritedMode?:EvaluationMode;parentFallback?:string;
  benchmarkParents?:BenchmarkParent[];baselineId?:string};
// Only the run needs model routing, source paths and the full Nautilus catalog query.
export function candidateConfig(c:RunConfig){
  const {profiles,connection,model,serviceTier,effort,catalog,data,factorSources,preparedBenchmarkReceipt,...context}=c;
  return context;
}
export type Branch=PlannedBranch&{feedback:Feedback|null;config:ReturnType<typeof candidateConfig>};

function explorationRoles(c:RunConfig){
  if(c.direction.trim())return [{name:'Research question',guide:'Keep the requested conditions fixed. Use them to make a testable prediction.'}];
  const available=new Set(c.featureColumns??[]);
  for(const [mode,fields] of Object.entries(c.fieldCatalog??{})){
    if(c.evaluationMode&&mode!==c.evaluationMode)continue;
    for(const field of [...fields.native,...fields.derived,...Object.values(fields.aliases)])available.add(field);
  }
  const bars=['open','high','low','close'].every(field=>available.has(field));
  const volume=['volume','size','quantity'].some(field=>available.has(field));
  const compatible=roles.filter(({name})=>{
    if(name==='BarShape'||name==='RangeVol')return bars;
    if(['PriceVolumeCoherence','VolumeStructure','Liquidity'].includes(name))return volume;
    if(name==='OrderImbalance')return available.has('bid_size')&&available.has('ask_size')||available.has('aggressor_side')&&volume;
    if(name==='Herding')return c.evaluationMode!=='time_series'&&!!c.decisionLabelRows;
    return true;
  });
  return shuffle(compatible,rng(c.seed)).slice(0,13);
}

export function generationPlan(c:RunConfig,g:number,retained:ParentSource[],
  library:ParentSource[]=[],baselines:DiscoveredFactor[]=[],terminal=false,budget=c.rules.maxCandidates) {
  const parents=[...retained,...library];
  const random=rng(c.seed+g*7919);
  const active=explorationRoles(c);
  const variations=shuffle(modes,rng(c.seed+g));
  const assignments=new Map<string,Branch['role']>();
  const repeats=new Map<string,number>();
  const count=g===0||!parents.length?c.rules.initial:c.rules.children;
  const hasInjection=g>0&&parents.length>0&&g%c.rules.injectEvery===0;
  const branch=(i:number,sources:ParentSource[]=[])=>{
    let role:Branch['role']=active[i%active.length];
    if(sources.length){
      const key=JSON.stringify(sources.map(source=>source.id));
      if(!assignments.has(key)){
        const formulas=sources.map(p=>p.revisions.at(-1)!.formula);
        const guide=sources.length===1?'Keep the parent mechanism. Vary a single calculation, such as its window or normalization.':
          'Combine the two parent mechanisms. Identify what each contributes.';
        assignments.set(key,{name:'Parent '+(assignments.size+1),guide:guide+' Parent formulas '+JSON.stringify(formulas)});
      }
      role=assignments.get(key)!;
    }
    const repeat=repeats.get(role.name)??0;
    repeats.set(role.name,repeat+1);
    random(); // Preserve seeded parent selection after removing per-branch temperature.
    return {id:`${g}.${i}`,role,
      mode:variations[repeat%variations.length]};
  };
  const plan:PlannedBranch[]=Array.from({length:Math.min(budget,count+(hasInjection?c.rules.inject:0))},(_,i)=>{
    const p=parents.length&&i<count?parents[i%parents.length]:undefined;
    if(!p)return {...branch(i),operation:g===0?'seed':'inject',ancestors:[]};
    const available=parentModes(p).filter(mode=>!c.evaluationMode||mode===c.evaluationMode);
    const alternatives=parents.filter(other=>other.id!==p.id&&parentModes(other).some(mode=>available.includes(mode)));
    const second=alternatives.length?alternatives[Math.floor(random()*alternatives.length)]:undefined;
    const desired=['mutation','crossover','crossover_mutation'][i%3];
    const operation=second?desired:'mutation';
    const sources=operation==='mutation'?[p]:[p,second!];
    const ancestors=sources.map(source=>({id:source.id,revisions:[source.revisions.at(-1)!]}));
    const compatible=sources.length===2?available.filter(mode=>parentModes(second!).includes(mode)):available;
    const matched=operation==='mutation'?baselines.filter(b=>b.requestedParentIds?.includes(p.id)&&compatible.includes(b.evaluationMode)):[];
    const inheritedMode=matched.length===1?matched[0].evaluationMode:compatible.length===1?compatible[0]:undefined;
    const parentFallback=desired!=='mutation'&&parents.length>1&&!second?
      'NO_COMPATIBLE_SECOND_PARENT':undefined;
    return {...branch(i,ancestors),operation,ancestors,...(inheritedMode&&{inheritedMode}),...(parentFallback&&{parentFallback}),
      ...(matched.length&&{benchmarkParents:matched.map(({id,evaluationMode,adaptation})=>({id,evaluationMode,...(adaptation&&{adaptation})}))}),
      ...(matched.length===1&&{baselineId:matched[0].id})};
  });
  if(terminal){
    const planned=new Set(plan.map(item=>item.baselineId));
    for(const baseline of baselines){
      if(plan.length>=budget)break;
      if(!baseline.canDerive||planned.has(baseline.id))continue;
      const requested=library.find(parent=>baseline.requestedParentIds?.includes(parent.id)&&parentModes(parent).includes(baseline.evaluationMode));
      if(baseline.requestedParentIds?.length&&!requested)continue;
      const {id,libraryId,name,hypothesis,formula,code,evaluationMode,inputs,adaptation}=baseline;
      const revision={revisionId:id,libraryId,stage:'unchanged_baseline',name,hypothesis,formula,code,evaluationMode,inputs};
      const ancestors=[requested??{id,revisions:[revision]}];
      plan.push({...branch(plan.length,ancestors),operation:'mutation',inheritedMode:evaluationMode,ancestors,
        baselineId:id,benchmarkParents:[{id,evaluationMode,...(adaptation&&{adaptation})}]});
    }
  }
  return plan;
}

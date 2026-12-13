import {modes,roles,rng,shuffle,type Candidate,type EvaluationMode} from './method.ts';
import type {DiscoveredFactor} from './factor-discovery.ts';
import type {FactorEntry} from './factor-library.ts';
import type {Feedback,RunConfig} from './run-state.ts';

export type ParentSource=Pick<Candidate,'id'|'revisions'|'direction'>&{compatibleModes?:EvaluationMode[]};
export function libraryParent(entry:FactorEntry,compatibleModes:EvaluationMode[]):ParentSource {
  const {id,name,stage,hypothesis,formula,code,inputs,evaluationMode}=entry;
  return {id,compatibleModes,...(entry.evaluation?.direction&&{direction:entry.evaluation.direction}),
    revisions:[{revisionId:id,libraryId:id,stage,name,hypothesis,formula,code,inputs,evaluationMode}]};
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

function explorationRoles(c:RunConfig,g:number){
  if(c.direction.trim())return [{name:'Research question',guide:'Keep the requested conditions fixed. Use them to make a testable prediction.'}];
  const available=new Set(c.featureColumns??[]);
  for(const [mode,fields] of Object.entries(c.fieldCatalog??{})){
    if(c.evaluationMode&&mode!==c.evaluationMode)continue;
    for(const field of [...fields.native,...fields.derived,...Object.values(fields.aliases)])available.add(field);
  }
  const bars=['open','high','low','close'].every(field=>available.has(field));
  const volume=['volume','size','quantity'].some(field=>available.has(field));
  const pressure=available.has('bid_size')&&available.has('ask_size')||available.has('quote_bid_size')&&available.has('quote_ask_size')||
    available.has('aggressor_side')&&volume;
  const panel=c.evaluationMode!=='time_series'&&!!c.decisionLabelRows;
  // Small budgets should see each available source of information before repeating a lens family.
  function family(name:string){
    if(name==='BarShape'||name==='RangeVol')return bars&&'bars';
    if(['PriceVolumeCoherence','VolumeStructure','Liquidity'].includes(name))return volume&&'activity';
    if(name==='OrderImbalance')return pressure&&'pressure';
    if(name==='Herding')return panel&&'panel';
    return 'price';
  }
  const seen=new Set<string>(),first:typeof roles=[],rest:typeof roles=[];
  for(const role of shuffle(roles,rng(c.seed+g))){
    const key=family(role.name);
    if(!key)continue;
    (seen.has(key)?rest:first).push(role);
    seen.add(key);
  }
  return [...first,...rest].slice(0,13);
}

export function generationPlan(c:RunConfig,g:number,retained:ParentSource[],
  library:ParentSource[]=[],baselines:DiscoveredFactor[]=[],terminal=false,budget=c.rules.maxCandidates) {
  const parents=[...retained,...library];
  const random=rng(c.seed+g*7919);
  const active=explorationRoles(c,g);
  // Give a single seed two comparable mechanisms, irrespective of their discovery scores.
  const formulas=c.discoveryControls?.filter(x=>x.formula)??[];
  const components=g===0&&!parents.length&&!c.direction.trim()&&
    Object.values(Object.groupBy(formulas,x=>x.mode)).find(group=>group.length>=2)?.slice(0,2);
  if(components){
    const index=active.findIndex(r=>r.name==='Composite');
    if(index>=0)active.splice(index,1);
    active.splice(1,0,roles.find(r=>r.name==='Composite')!);
  }
  const variations=shuffle(modes,rng(c.seed));
  const assignments=new Map<string,Branch['role']>();
  const nextVariation=new Map<string,number>();
  const count=g===0||!parents.length?c.rules.initial:c.rules.children;
  const hasInjection=g>0&&parents.length>0&&g%c.rules.injectEvery===0;
  let independent=0;
  const branch=(i:number,sources:ParentSource[]=[])=>{
    let role:Branch['role']=active[independent%active.length];
    if(!sources.length)independent++;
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
    // Stagger the first variation across lenses, then cycle within each lens.
    const index=nextVariation.get(role.name)??g+nextVariation.size;
    nextVariation.set(role.name,index+1);
    const reference=g===0&&i===0&&!sources.length&&!c.direction.trim();
    random(); // Preserve seeded parent selection after removing per-branch temperature.
    const mode=reference?'Start with the simplest continuous measure of one mechanism. Prefer broad coverage even if the lens suggests extra conditions.':
      components&&i===1?
        'Test complementarity of '+components.map(x=>x.id).join(' and ')+' from discoveryControls. Combine their formulas on comparable scales into one '+components[0].mode+' signal. Justify both signs independently of observed scores. Use no fitted weights.':
        variations[index%variations.length];
    return {id:`${g}.${i}`,role,mode};
  };
  const plan:PlannedBranch[]=Array.from({length:Math.min(budget,count+(hasInjection?c.rules.inject:0))},(_,i)=>{
    const p=parents.length&&i<count?parents[i%parents.length]:undefined;
    if(!p)return {...branch(i),operation:g===0?'seed':'inject',ancestors:[]};
    const available=parentModes(p).filter(mode=>!c.evaluationMode||mode===c.evaluationMode);
    const alternatives=parents.filter(other=>other.id!==p.id&&parentModes(other).some(mode=>available.includes(mode)));
    const second=alternatives.length?alternatives[Math.floor(random()*alternatives.length)]:undefined;
    const desired=['mutation','crossover','crossover_mutation'][i%3];
    // With no compatible partner, use open crossover slots to explore another mechanism.
    if(g>0&&!second&&desired!=='mutation'&&!c.direction.trim()&&!library.length)
      return {...branch(i),operation:'inject',ancestors:[]};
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

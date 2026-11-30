import type {Candidate,EvaluationMode,FactorInputs,Scores,SignalDirection} from './method.ts';
import {independentSources,isPublicManifestUrl,type DiscoveredFactor,type FactorLibrary} from './factor-discovery.ts';
import type {Driver} from './extension.ts';

export type Window={startNs:string;endExclusiveNs:string};
export type BenchmarkFactor={id:string;kind:'baseline'|'candidate';code:string;inputs?:FactorInputs;parentId?:string;parentIds?:string[];direction?:SignalDirection;
  unavailable?:string;failure?:string;coverage?:unknown};
type Comparison={candidateId:string;referenceId:string;referenceKind:'baseline'|'control';status:'better'|'no_gain'|'recycled'|'unavailable';reason?:string};
export type BenchmarkResult={scope:Record<string,unknown>;standalone:{id:string;kind:string;direction?:SignalDirection;scores?:Scores;rawScores?:Scores;coverage?:unknown;failure?:string}[];comparisons:Comparison[];failure?:string};
export type ModeBenchmark={evaluationMode:EvaluationMode;discovery:BenchmarkResult;confirmation?:BenchmarkResult};
type Windows={discovery?:Window;confirmation?:Window;confirmationFailure?:string};

export function splitBenchmarkWindow(window:Window) {
  const start=BigInt(window.startNs), end=BigInt(window.endExclusiveNs);
  const boundary=start+(end-start)*3n/4n;
  if(boundary<=start||boundary>=end)return;
  return {discovery:{startNs:window.startNs,endExclusiveNs:String(boundary)},
    confirmation:{startNs:String(boundary),endExclusiveNs:window.endExclusiveNs}};
}

type Parent=Pick<Candidate,'id'|'revisions'>;
export function benchmarkParents(row:Candidate,baselines:DiscoveredFactor[],parents:Parent[]){
  const mode=row.revisions.at(-1)?.evaluationMode;
  const ids=row.parents.flatMap(id=>{
    const baseline=baselines.find(b=>b.evaluationMode===mode&&(b.id===id||b.requestedParentIds?.includes(id)));
    return baseline?[baseline.id]:parents.some(p=>p.id===id)?[id]:[];
  });
  return [...new Set([...(row.baselineId?[row.baselineId]:[]),...ids])];
}

export async function benchmarkGeneration(driver:Driver,config:any,rows:Candidate[],baselines:DiscoveredFactor[],parents:Parent[],
  phase:'discovery'|'confirmation',windows:Windows,signal:AbortSignal,discovered:ModeBenchmark[]=[]) {
  const results:ModeBenchmark[]=[];
  const all=config.benchmarkComparisons==='all';
  for(const mode of new Set(rows.map(row=>row.revisions.at(-1)?.evaluationMode))){
    if(!mode)continue;
    const candidates:BenchmarkFactor[]=rows.filter(row=>row.revisions.at(-1)?.evaluationMode===mode).flatMap(row=>{
      const revision=row.revisions.at(-1)!;
      const parentIds=benchmarkParents(row,baselines,parents);
      if(!all&&(row.failure||!parentIds.length))return [];
      return [{kind:'candidate',id:row.id,code:revision.code,inputs:revision.inputs,...(row.direction&&{direction:row.direction}),
        ...(parentIds.length&&{parentId:parentIds[0],parentIds}),
        ...(row.failure&&{failure:row.failure,unavailable:row.detail||row.failure,coverage:row.coverage})}];
    });
    if(!candidates.length)continue;
    const needed=new Set(candidates.flatMap(f=>f.parentIds??[]));
    const definitions:BenchmarkFactor[]=baselines.filter(b=>b.evaluationMode===mode&&(all||needed.has(b.id))).map(b=>
      ({kind:'baseline',id:b.id,code:b.code,inputs:b.inputs}));
    for(const p of parents){
      if(!all&&!needed.has(p.id)||definitions.some(b=>b.id===p.id))continue;
      const revision=p.revisions.at(-1);
      if(revision&&(!revision.evaluationMode||revision.evaluationMode===mode))
        definitions.push({kind:'baseline',id:p.id,code:revision.code,inputs:revision.inputs});
    }
    const previous=discovered.find(group=>group.evaluationMode===mode);
    const directions=Object.fromEntries((previous?.discovery.standalone??[]).filter(f=>f.direction).map(f=>[f.id,f.direction]));
    const window=windows[phase],scope={benchmarkWindow:window,evaluationMode:mode,horizon:config.horizon,
      targetField:mode==='cross_sectional'?'quote_mid':config.targetField,decisionIntervalSeconds:config.decisionIntervalSeconds,maxQuoteAgeSeconds:config.maxQuoteAgeSeconds};
    let result:BenchmarkResult;
    try{
      if(!driver.compare)throw Error('COMPARISON_UNAVAILABLE');
      const measured=await driver.compare([...definitions,...candidates],{...config,benchmarkWindow:window,directions},signal,mode);
      result={...measured,scope:{...scope,...measured.scope}};
    }catch(error){
      signal.throwIfAborted();
      result={scope,failure:error instanceof Error?error.message:'COMPARISON_FAILED',standalone:[],comparisons:[]};
    }
    if(phase==='discovery')results.push({evaluationMode:mode,discovery:result});
    else if(previous)results.push({...previous,confirmation:result});
  }
  return phase==='discovery'?results:discovered.map(group=>results.find(r=>r.evaluationMode===group.evaluationMode)??group);
}

export function incrementalEvidence(row:Candidate,group:ModeBenchmark,parents:string[]=row.baselineId?[row.baselineId]:[]) {
  const references=(result:BenchmarkResult)=>result.comparisons.filter(pair=>pair.candidateId===row.id&&
    (pair.referenceKind==='control'||parents.includes(pair.referenceId)));
  return {discovery:references(group.discovery),confirmation:group.confirmation?references(group.confirmation):[]};
}

export function researchExamples(library:FactorLibrary|undefined,window:Window|undefined,config:any,preferredUrls:string[]=[]) {
  if(!library)return [];
  const compatible=library.skipped.filter(f=>f.status==='inspiration'&&(!f.evaluationMode||!config.evaluationMode||f.evaluationMode===config.evaluationMode)&&
    (f.inputs?.fields??[]).every(field=>config.featureColumns?.includes(field)));
  const examples=[...library.selected,...compatible].filter(f=>!window||independentSources(f.provenance,window.startNs));
  const preferred=new Set(preferredUrls);
  const recent=(f:typeof examples[number])=>f.provenance.find(source=>preferred.has(source.location));
  if(preferred.size)examples.sort((a,b)=>Number(Boolean(recent(b)))-Number(Boolean(recent(a))));
  return examples.slice(0,8).map(f=>{
    const source=recent(f)??f.provenance[0];
    const citation=isPublicManifestUrl(source.reference)?source.reference:source.kind==='public'?source.location:source.factorId;
    const publications=f.provenance.filter(p=>p.publication&&isPublicManifestUrl(p.location));
    return {use:'status' in f?'inspiration only':f.adaptation?'run-specific adaptation':'unchanged baseline',id:f.id,
      ...('adaptation' in f&&{adaptation:f.adaptation}),name:f.name?.slice(0,120),formula:f.formula?.slice(0,300),
      hypothesis:f.hypothesis?.slice(0,300),fields:(f.inputs?.fields??source.requiredInputs)?.slice(0,20),citation:citation?.slice(0,2048),
      ...(publications.length>1&&{publicationLinks:[...new Set(publications.map(p=>p.location))].slice(0,4)}),
      ...(source.citation&&{sourceCitation:source.citation.slice(0,300),fit:source.fitReason?.slice(0,300),
        mechanism:source.mechanism?.slice(0,500),originalMarket:source.originalMarket,originalHorizon:source.originalHorizon})};
  });
}

export function improvementVerdict(row:Candidate,baseline:DiscoveredFactor|undefined,group:ModeBenchmark|undefined,windows:Windows,
  parents=baseline?[baseline.id]:[],discoveryOnly=false):NonNullable<Candidate['benchmark']> {
  const unavailable=(detail:string)=>({status:'unconfirmed' as const,detail});
  if(row.failure)return unavailable(row.detail??row.failure);
  if(!group)return unavailable('No comparison was available for the parent’s evaluation mode.');
  if(!windows.confirmation||windows.confirmationFailure)
    return unavailable(windows.confirmationFailure??'No independent confirmation window was available.');
  if(baseline&&!independentSources(baseline.provenance,windows.confirmation.startNs))
    return unavailable('The recorded source research overlaps the confirmation window or has no known end.');
  const phases=discoveryOnly?['discovery'] as const:['discovery','confirmation'] as const;
  for(const phase of phases){
    const result=group[phase];
    if(!result)return unavailable('This revision was measured on discovery only.');
    if(result.failure)return unavailable(phase+' · '+result.failure);
    const controls=result.standalone.filter(item=>item.kind==='control').map(item=>item.id);
    if(controls.length<2)return unavailable(phase+' · The two simple controls were unavailable.');
    for(const id of [...parents,...controls]){
      const comparison=result.comparisons.find(pair=>pair.candidateId===row.id&&pair.referenceId===id);
      if(!comparison||comparison.status==='unavailable')return unavailable(phase+' · '+id+' · '+(comparison?.reason??'Common-support evidence unavailable.'));
      if(comparison.status!=='better')return {status:'unsupported',detail:phase+' · '+id+' · '+(comparison.reason??comparison.status)};
    }
  }
  return {status:'supported',detail:'The derivative improved common-support oriented Rank IC over its parents and both controls in '+phases.join(' and ')+'.'};
}

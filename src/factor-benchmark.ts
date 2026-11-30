import type {Candidate,EvaluationMode,FactorInputs} from './method.ts';
import {isPublicManifestUrl,type DiscoveredFactor,type FactorLibrary,type FactorSource} from './factor-discovery.ts';
import type {Driver} from './extension.ts';

export type Window={startNs:string;endExclusiveNs:string};
export type BenchmarkFactor={id:string;kind:'baseline'|'candidate';code:string;inputs?:FactorInputs;parentId?:string;
  unavailable?:string;failure?:string;coverage?:unknown};
type Comparison={candidateId:string;referenceId:string;referenceKind:'baseline'|'control';status:'better'|'no_gain'|'recycled'|'unavailable';reason?:string};
export type BenchmarkResult={scope:Record<string,unknown>;standalone:{id:string;kind:string}[];comparisons:Comparison[];failure?:string};
export type ModeBenchmark={evaluationMode:EvaluationMode;discovery:BenchmarkResult;confirmation?:BenchmarkResult};
type Windows={discovery?:Window;confirmation?:Window;confirmationFailure?:string};

export function splitBenchmarkWindow(window:Window) {
  const start=BigInt(window.startNs), end=BigInt(window.endExclusiveNs);
  const boundary=start+(end-start)*3n/4n;
  if(boundary<=start||boundary>=end)return;
  return {discovery:{startNs:window.startNs,endExclusiveNs:String(boundary)},
    confirmation:{startNs:String(boundary),endExclusiveNs:window.endExclusiveNs}};
}

export async function benchmarkGeneration(driver:Driver,config:any,rows:Candidate[],baselines:DiscoveredFactor[],
  windows:Windows,confirmationCoverage:Record<string,any>|undefined,terminal:boolean,signal:AbortSignal) {
  const definitions=baselines.map(b=>({mode:b.evaluationMode,factor:{kind:'baseline' as const,id:b.id,code:b.code,inputs:b.inputs}}));
  const candidates=rows.flatMap(row=>{
    const revision=row.revisions.at(-1);
    if(!revision?.evaluationMode)return [];
    return [{mode:revision.evaluationMode,factor:{kind:'candidate' as const,id:row.id,code:revision.code,inputs:revision.inputs,
      ...(row.baselineId&&{parentId:row.baselineId}),...(row.failure&&{failure:row.failure,unavailable:row.detail||row.failure,coverage:row.coverage})}}];
  });
  const entries=[...definitions,...candidates];
  const results:ModeBenchmark[]=[];
  for(const mode of new Set(entries.map(entry=>entry.mode))){
    const factors:BenchmarkFactor[]=entries.filter(entry=>entry.mode===mode).map(entry=>entry.factor);
    const measure=async(phase:'discovery'|'confirmation'):Promise<BenchmarkResult>=>{
      const window=windows[phase], heldOut=phase==='confirmation';
      const context=heldOut?{...config,...confirmationCoverage,benchmarkPhase:'confirmation'}:config;
      const scope={benchmarkWindow:window,evaluationMode:mode,horizon:config.horizon,targetField:mode==='cross_sectional'?'quote_mid':context.targetField,
        decisionIntervalSeconds:config.decisionIntervalSeconds,maxQuoteAgeSeconds:config.maxQuoteAgeSeconds};
      const unavailable=(failure:string)=>({scope,failure,standalone:[],comparisons:[]});
      if(heldOut&&windows.confirmationFailure)return unavailable(windows.confirmationFailure);
      if(!driver.compare)return unavailable('COMPARISON_UNAVAILABLE');
      try{
        const selected=heldOut?factors.map(f=>f.failure?{...f,coverage:undefined,unavailable:'Not confirmed after discovery failed. '+f.unavailable}:f):factors;
        const result=await driver.compare(selected,{...context,benchmarkWindow:window},signal,mode);
        return {...result,scope:{...scope,...result.scope}};
      }catch(error){
        signal.throwIfAborted();
        return unavailable(error instanceof Error?error.message:'COMPARISON_FAILED');
      }
    };
    const discovery=await measure('discovery');
    results.push({evaluationMode:mode,discovery,...(terminal&&windows.confirmation&&{confirmation:await measure('confirmation')})});
  }
  return results;
}

export function incrementalEvidence(row:Candidate,group:ModeBenchmark) {
  const references=(result:BenchmarkResult)=>result.comparisons.filter(pair=>pair.candidateId===row.id&&
    (pair.referenceKind==='control'||pair.referenceId===row.baselineId));
  return {discovery:references(group.discovery),confirmation:group.confirmation?references(group.confirmation):[]};
}

function independentSources(provenance:FactorSource[],startNs:string) {
  const references=provenance.flatMap(source=>[source,...(source.derivedFrom?.sources??[])]);
  return references.every(source=>{
    if(source.invalidEnd)return false;
    if(source.endExclusiveNs!==undefined)
      return /^-?\d+$/.test(source.endExclusiveNs)&&BigInt(source.endExclusiveNs)<=BigInt(startNs);
    return source.kind!=='run'&&!source.originRun&&source.end===undefined;
  });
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
    return {use:'status' in f?'inspiration only':f.adaptation?'run-specific adaptation':'unchanged baseline',id:f.id,
      ...('adaptation' in f&&{adaptation:f.adaptation}),name:f.name?.slice(0,120),formula:f.formula?.slice(0,300),
      hypothesis:f.hypothesis?.slice(0,300),fields:(f.inputs?.fields??source.requiredInputs)?.slice(0,20),citation:citation?.slice(0,2048),
      ...(source.citation&&{sourceCitation:source.citation.slice(0,300),fit:source.fitReason?.slice(0,300),
        mechanism:source.mechanism?.slice(0,500),originalMarket:source.originalMarket,originalHorizon:source.originalHorizon})};
  });
}

export function improvementVerdict(row:Candidate,baseline:DiscoveredFactor,group:ModeBenchmark|undefined,windows:Windows):NonNullable<Candidate['benchmark']> {
  const unavailable=(detail:string)=>({status:'unconfirmed' as const,detail});
  if(row.failure)return unavailable(row.detail??row.failure);
  if(!group)return unavailable('No comparison was available for the parent’s evaluation mode.');
  if(!windows.confirmation||windows.confirmationFailure)
    return unavailable(windows.confirmationFailure??'No independent confirmation window was available.');
  // An implementation rediscovered in an old run may have already been chosen on the reserved dates.
  if(!independentSources(baseline.provenance,windows.confirmation.startNs))
    return unavailable('The recorded source research overlaps the confirmation window or has no known end.');
  const evidence=incrementalEvidence(row,group);
  for(const phase of ['discovery','confirmation'] as const){
    const result=group[phase], pairs=evidence[phase];
    if(phase==='confirmation'&&!result)return unavailable('This exploratory revision was measured on discovery only. The holdout is reserved for the terminal batch.');
    if(result?.failure)return unavailable(phase+' · '+result.failure);
    const controls=result?.standalone.filter(item=>item.kind==='control').map(item=>item.id)??[];
    if(controls.length<2)return unavailable(phase+' · The two simple controls were unavailable.');
    for(const id of [baseline.id,...controls]){
      const comparison=pairs.find(pair=>pair.referenceId===id);
      if(!comparison||comparison.status==='unavailable')return unavailable(phase+' · '+id+' · '+(comparison?.reason??'Common-support evidence unavailable.'));
      if(comparison.status!=='better')return {status:'unsupported',detail:phase+' · '+id+' · '+(comparison.reason??comparison.status)};
    }
  }
  return {status:'supported',detail:'The derivative improved common-support Rank IC over the unchanged parent and both controls in discovery and confirmation.'};
}

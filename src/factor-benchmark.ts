import {isDeepStrictEqual} from 'node:util';
import type {Candidate,EvaluationMode,FactorInputs,Scores,SignalDirection} from './method.ts';
import {independentSources,isPublicManifestUrl,type DiscoveredFactor,type FactorLibrary} from './factor-discovery.ts';
import type {Driver} from './extension.ts';

export type Window={startNs:string;endExclusiveNs:string};
export type BenchmarkFactor={id:string;kind:'baseline'|'candidate';code:string;inputs?:FactorInputs;parentId?:string;parentIds?:string[];direction?:SignalDirection;
  unavailable?:string;failure?:string;coverage?:unknown};
export type BenchmarkReceipt={schema:1;spec:Record<string,unknown>;modes:EvaluationMode[];digest:string};
type Comparison={candidateId:string;referenceId:string;referenceKind:'baseline'|'control';status:'better'|'no_gain'|'recycled'|'unavailable';reason?:string;candidate?:{scores?:Scores};reference?:{scores?:Scores};delta?:Scores;coverage?:{factorIds?:string[];scoredRows?:number;pairedRows?:number;sufficientSupport?:boolean}};
export type BenchmarkResult={scope:Record<string,unknown>;standalone:{id:string;kind:string;version?:string;code?:string;direction?:SignalDirection;scores?:Scores;rawScores?:Scores;coverage?:unknown;failure?:string}[];comparisons:Comparison[];failure?:string};
export type ModeBenchmark={evaluationMode:EvaluationMode;discovery:BenchmarkResult;confirmation?:BenchmarkResult;prepared?:Partial<Record<'discovery'|'confirmation',BenchmarkReceipt>>};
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
      if(!all&&(row.failure||!parentIds.length&&!config.fixedReturnControlLag))return [];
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
    if(phase==='discovery')results.push({evaluationMode:mode,discovery:result,...(config.fixedReturnControlLag&&{prepared:{discovery:config.preparedBenchmarkReceipt}})});
    else if(previous)results.push({...previous,confirmation:result,...(config.fixedReturnControlLag&&{prepared:{...previous.prepared,confirmation:config.preparedBenchmarkReceipt}})});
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
  parents=baseline?[baseline.id]:[],discoveryOnly=false,fixedLag?:number):NonNullable<Candidate['benchmark']> {
  const unavailable=(detail:string)=>({status:'unconfirmed' as const,detail});
  if(row.failure)return unavailable(row.detail??row.failure);
  if(!group)return unavailable('No comparison was available for the parent’s evaluation mode.');
  if(!windows.confirmation||windows.confirmationFailure)
    return unavailable(windows.confirmationFailure??'No independent confirmation window was available.');
  if(baseline&&!independentSources(baseline.provenance,windows.confirmation.startNs))
    return unavailable('The recorded source research overlaps the confirmation window or has no known end.');
  const fixedId=fixedLag!==undefined?'control:trailing-return:'+fixedLag:undefined;
  const phases=discoveryOnly?['discovery'] as const:['discovery','confirmation'] as const;
  for(const phase of phases){
    const result=group[phase];
    if(!result)return unavailable('This revision was measured on discovery only.');
    if(result.failure)return unavailable(phase+' · '+result.failure);
    if(fixedId){
      const definitions=result.standalone.filter(item=>item.id===fixedId);
      const pairs=result.comparisons.filter(item=>item.candidateId===row.id&&item.referenceId===fixedId);
      const [def]=definitions,[pair]=pairs;
      const discovery=group.discovery.standalone.find(item=>item.kind==='control'&&item.id===fixedId);
      const prepared=group.prepared?.[phase];
      const scope=result.scope;
      const discoverySpec=group.prepared?.discovery?.spec;
      const delta=pair?.delta?.rank_ic,a=pair?.candidate?.scores?.rank_ic,b=pair?.reference?.scores?.rank_ic;
      const coverage=pair?.coverage;
      if(!prepared||prepared.schema!==1||!(/^[a-f0-9]{64}$/).test(prepared.digest)||
         !scope||!isDeepStrictEqual(scope.verifiedBenchmarkReceipt,prepared)||
         !Array.isArray(prepared.modes)||!prepared.modes.includes(group.evaluationMode)||scope.evaluationMode!==group.evaluationMode||
         prepared.spec.benchmarkPhase!==phase||prepared.spec.fixedReturnControlLag!==fixedLag||
         !isDeepStrictEqual(prepared.spec.benchmarkWindow,windows[phase])||
         !isDeepStrictEqual(scope.benchmarkWindow,windows[phase])||
         (['horizon','decisionIntervalSeconds','maxQuoteAgeSeconds'] as const).some(k=>
           !Number.isSafeInteger(prepared.spec[k])||Number(prepared.spec[k])<=0||prepared.spec[k]!==scope[k]||
           (phase==='confirmation'&&prepared.spec[k]!==discoverySpec?.[k]))||
         (phase==='confirmation'&&group.prepared?.discovery?.digest===prepared.digest)||
         definitions.length!==1||def.kind!=='control'||def.version!=='1'||typeof def.code!=='string'||!def.code||
         ![1,-1].includes(def.direction??0)||def.code!==discovery?.code||def.direction!==discovery.direction||
         pairs.length!==1||pair.referenceKind!=='control'||!Array.isArray(coverage?.factorIds)||
         !coverage.factorIds.includes(row.id)||!coverage.factorIds.includes(fixedId)||
         !Number.isSafeInteger(coverage.scoredRows)||coverage.scoredRows!<=0||
         !Number.isSafeInteger(coverage.pairedRows)||coverage.pairedRows!<coverage.scoredRows!||
         coverage.sufficientSupport!==true||
         (pair.status==='better'&&(!Number.isFinite(a)||Math.abs(a!)>1||!Number.isFinite(b)||Math.abs(b!)>1||
           !Number.isFinite(delta)||Math.abs(delta!-(a!-b!))>1e-12||delta!<=1e-6)))
        return unavailable(phase+' · Auditable common support for the fixed control was unavailable.');
    }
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

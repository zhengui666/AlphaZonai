import {createHash} from 'node:crypto';
import type {JSONType as JsonValue} from 'zod';
import {isDeepStrictEqual} from 'node:util';
import {predictiveKeys,type Candidate,type EvaluationMode,type FactorInputs,type Scores,type SignalDirection} from './method.ts';
import {independentSources,isPublicManifestUrl,type DiscoveredFactor,type FactorLibrary} from './factor-discovery.ts';
import type {Driver,DriverConfig} from './driver.ts';

export type Window={startNs:string;endExclusiveNs:string};
export type BenchmarkFactor={id:string;kind:'baseline'|'candidate';code:string;inputs?:FactorInputs;parentId?:string;parentIds?:string[];direction?:SignalDirection;
  componentBranchIds?:string[];unavailable?:string;failure?:string;coverage?:JsonValue};
export type BenchmarkReceipt={schema:1;spec:Record<string,JsonValue>;modes:EvaluationMode[];digest:string};
type PairedRanks={groups:number;candidate:number;reference:number;currentCandidate:number;currentReference:number};
type Stability={days:number;meanGain:number;standardError?:number;overlappingDays?:boolean;
  delayed?:PairedRanks & {minutes:number};midpoint?:PairedRanks;askToBid?:PairedRanks};
type QuoteMeans={meanMidpoint:number|null;meanAskToBid:number|null};
type MidpointGains=QuoteMeans & {count:number;positive:number;flat:number;negative:number};
type SideMoves=Counted & {missing:number;locked:number;midpointGains:number;bidNotUp:number;offerNotUp:number;
  bothUpShort:number;flat:number;positive:number;bidNotUpLossShare:number|null;meanAskToBid:number|null};
type SideComparison={other:SideMoves;pairedFirst:SideMoves;pairedOther:SideMoves};
type FirstSideMoves=SideMoves & {nextTier:SideComparison & {tied:number;absent:number};
  later?:SideComparison & {delaySeconds:number}};
type BarMeans={meanOpenToClose?:number|null;meanGap?:number|null;meanCloseToClose:number|null};
type Counted={decisions:number;measured:number};
type LeaderDates={field:string;dates:number;complete:number;mean?:number;median?:number;positive?:number;flat?:number;
  minimum?:number;maximum?:number;meanWithoutBest?:number};
type LongMarks<T>=Counted & T & {byDate?:LeaderDates;tiedDecisions?:number;firstSinglePositive?:Counted & T;
  firstUnique?:Counted & T & {belowRankMinimum:number;byDate:LeaderDates;
    instrumentsByTs?:Record<string,string>;firstTiesByTs?:Record<string,number>};
  matchedUniverse?:{measured:number;top?:T;bottom?:T;equalWeight?:T;topExcess?:T}};
type LaterQuote=PairedLeaders<QuoteMeans> & {delaySeconds:number};
type FirstEntry=LaterQuote & {entries:number;lockedEntries:number;lockedExits?:number;withoutLaterEntry:Counted & QuoteMeans;
  unpricedByDate?:Record<string,'entry'|'exit'|'both'|'exit_not_newer'>;
  meanAskChange?:number;meanMidpointDrift?:number;meanHalfSpreadChange?:number;pairedAskChange?:number;meanLaterOnInitialAsk?:number};
type EntryCosts={meanEntryCostAll:number;meanMidpointMove?:number|null;meanEntryCost?:number|null;meanExitCost?:number|null};
type TopLongQuote=LongMarks<QuoteMeans> & {
  midpointGains?:MidpointGains;
  firstUnique?:{sameExitLaterEntry?:FirstEntry;onEntryAsk?:EntryCosts;midpointGains?:MidpointGains;sideMoves?:FirstSideMoves};
  sameExitLaterEntry?:LaterQuote;firstSinglePositive?:Counted & QuoteMeans & {sameExitLaterEntry?:FirstEntry};
  onEntryAsk?:EntryCosts};
type AuditMeans=QuoteMeans & {meanMidpointMove:number|null;meanEntryCost:number|null;meanExitCost:number|null};
type BarQuoteAudit=Counted & AuditMeans & {entries:number;meanEntryCostAll:number|null;
  midpointGains?:MidpointGains;
  sameExitLaterEntry?:PairedLeaders<AuditMeans> & {delaySeconds:number;entries:number;pairedEntries:number;
    meanAskChange?:number;meanMidpointDrift?:number;meanHalfSpreadChange?:number};
  matched:QuoteMeans & {measured:number;meanBar:number|null};byDate:LeaderDates};
type TopLongBar=LongMarks<BarMeans> & {positiveLeaders?:Counted & BarMeans;firstUnique?:{quoteAudit?:BarQuoteAudit}};
type PairedLeaders<T>=Counted & {candidate:T;reference:T;difference:T;candidateOnly?:Counted & T;referenceOnly?:Counted & T};
type FirstPair=PairedLeaders<BarMeans> & {candidateDirection:SignalDirection|null;referenceDirection:SignalDirection|null};
type Comparison={candidateId:string;pairedFirstUnique?:FirstPair;pairedQuoteAudit?:PairedLeaders<AuditMeans>;pairedLeaders?:PairedLeaders<QuoteMeans>|PairedLeaders<BarMeans>;diagnostic?:boolean;referenceFormula?:string;stability?:Stability;referenceId:string;referenceKind:'baseline'|'control'|'component';status:'better'|'no_gain'|'recycled'|'unavailable';reason?:string;candidate?:{scores?:Scores;direction?:SignalDirection};reference?:{scores?:Scores;direction?:SignalDirection};delta?:Scores;coverage?:{factorIds?:string[];scoredRows?:number;pairedRows?:number;sufficientSupport?:boolean;similarity?:Record<string,{rankCorrelation:number;overlap:number;highSimilarity:boolean}>}};
export type BenchmarkResult={scope:Record<string,JsonValue>;standalone:{id:string;kind:string;diagnostic?:boolean;formula?:string;version?:string;definitionDigest?:string;selectionScores?:Scores;rawSelectionScores?:Scores;code?:string;direction?:SignalDirection;scores?:Scores;rawScores?:Scores;coverage?:Record<string,JsonValue>;failure?:string;detail?:string;topLongQuote?:TopLongQuote;rawTopLongQuote?:TopLongQuote;rawTopLongBar?:TopLongBar;topLongBar?:TopLongBar}[];comparisons:Comparison[];failure?:string};
export type ModeBenchmark={required?:Record<string,string[]>;evaluationMode:EvaluationMode;discovery:BenchmarkResult;confirmation?:BenchmarkResult;prepared?:Partial<Record<'discovery'|'confirmation',BenchmarkReceipt>>};
type Windows={discovery?:Window;confirmation?:Window;confirmationFailure?:string};

export function splitBenchmarkWindow(window:Window) {
  const start=BigInt(window.startNs), end=BigInt(window.endExclusiveNs);
  const boundary=start+(end-start)*3n/4n;
  if(boundary<=start||boundary>=end)return;
  return {discovery:{startNs:window.startNs,endExclusiveNs:String(boundary)},
    confirmation:{startNs:String(boundary),endExclusiveNs:window.endExclusiveNs}};
}

type Parent=Pick<Candidate,'id'|'revisions'|'direction'>;
export function benchmarkParents(row:Candidate,baselines:DiscoveredFactor[]){
  const mode=row.revisions.at(-1)?.evaluationMode;
  const ids=row.parents.map(id=>{
    const baseline=baselines.find(b=>b.evaluationMode===mode&&(b.id===id||b.requestedParentIds?.includes(id)));
    // A missing parent must leave a missing comparison, never a standalone success.
    return baseline?.id??id;
  });
  for(const rev of row.revisions)if(rev.crossoverDirection&&rev.revisionId)ids.push(rev.revisionId);
  return [...new Set([...(row.baselineId?[row.baselineId]:[]),...ids])];
}

// Production research compares every scored candidate. Score-only drivers still support standalone measurements.
export function needsComparison(driver:Driver,config:DriverConfig,parents:string[]){
  return !!(parents.length||config.fixedReturnControlLag||config.benchmarkComparisons==='all'||driver.compare&&predictiveKeys(driver.keys));
}

export async function benchmarkGeneration(driver:Driver,config:DriverConfig,rows:Candidate[],baselines:DiscoveredFactor[],parents:Parent[],
  phase:'discovery'|'confirmation',windows:Windows,signal:AbortSignal,discovered:ModeBenchmark[]=[]) {
  const results:ModeBenchmark[]=[];
  const all=config.benchmarkComparisons==='all';
  for(const mode of new Set(rows.map(row=>row.revisions.at(-1)?.evaluationMode))){
    if(!mode)continue;
    const candidates:BenchmarkFactor[]=rows.filter(row=>row.revisions.at(-1)?.evaluationMode===mode).flatMap(row=>{
      const revision=row.revisions.at(-1)!;
      const parentIds=benchmarkParents(row,baselines);
      if((!all&&row.failure)||!needsComparison(driver,config,parentIds))return [];
      return [{kind:'candidate',id:row.id,code:revision.code,inputs:revision.inputs,...(row.direction&&{direction:row.direction}),
        ...(all&&row.componentBranchIds&&{componentBranchIds:row.componentBranchIds}),
        ...(parentIds.length&&{parentId:parentIds[0],parentIds}),
        ...(row.failure&&{failure:row.failure,unavailable:row.detail||row.failure,coverage:row.coverage})}];
    });
    if(!candidates.length)continue;
    const needed=new Set(candidates.flatMap(f=>f.parentIds??[]));
    const definitions:BenchmarkFactor[]=baselines.filter(b=>b.evaluationMode===mode&&(all||needed.has(b.id))).map(b=>
      ({kind:'baseline',id:b.id,code:b.code,inputs:b.inputs,...(b.direction&&{direction:b.direction})}));
    // A post-crossover mutation must add information beyond its measured intermediate formula.
    for(const row of rows)for(const rev of row.revisions){
      if(rev.crossoverDirection&&rev.revisionId&&needed.has(rev.revisionId)&&rev.evaluationMode===mode)
        definitions.push({kind:'baseline',id:rev.revisionId,code:rev.code,inputs:rev.inputs,direction:rev.crossoverDirection});
    }
    for(const p of parents){
      if(!all&&!needed.has(p.id)||definitions.some(b=>b.id===p.id))continue;
      const revision=p.revisions.at(-1);
      if(revision?.evaluationMode===mode)
        definitions.push({kind:'baseline',id:p.id,code:revision.code,inputs:revision.inputs,...(p.direction&&{direction:p.direction})});
    }
    const previous=discovered.find(group=>group.evaluationMode===mode);
    const directions=Object.fromEntries((previous?.discovery.standalone??[]).filter(f=>f.direction).map(f=>[f.id,f.direction!]));
    const window=windows[phase];
    const required=Object.fromEntries(candidates.map(c=>[c.id,requiredReferences(c.parentIds??[],config.fixedReturnControlLag)]));
    let result:BenchmarkResult;
    try{
      if(!driver.compare)throw Error('COMPARISON_UNAVAILABLE');
      result=await driver.compare([...definitions,...candidates],{...config,benchmarkWindow:window,directions},signal,mode);

    }catch(error){
      signal.throwIfAborted();
      result={scope:{evaluationMode:mode},failure:error instanceof Error?error.message:'COMPARISON_FAILED',standalone:[],comparisons:[]};
    }
    if(phase==='discovery')results.push({evaluationMode:mode,required,discovery:result,...(config.preparedBenchmarkReceipt&&{prepared:{discovery:config.preparedBenchmarkReceipt}})});
    else if(previous)results.push({...previous,confirmation:result,...(config.preparedBenchmarkReceipt&&{prepared:{...previous.prepared,confirmation:config.preparedBenchmarkReceipt}})});
  }
  return phase==='discovery'?results:discovered.map(group=>results.find(r=>r.evaluationMode===group.evaluationMode)??group);
}

export function incrementalEvidence(row:Candidate,group:ModeBenchmark,parents:string[]=row.baselineId?[row.baselineId]:[]) {
  const references=(result:BenchmarkResult)=>result.comparisons.filter(pair=>pair.candidateId===row.id&&
    (pair.referenceKind==='control'||pair.referenceKind==='component'||parents.includes(pair.referenceId)));
  return {discovery:references(group.discovery),confirmation:group.confirmation?references(group.confirmation):[]};
}

// Rank on the weakest paired improvement. This search penalty is a heuristic, not a confidence interval.
export function discoveryQuality(row:Candidate,group:ModeBenchmark,trials:number,controlsOnly=false){
  const required=group.required?.[row.id]?.filter(id=>!controlsOnly||id.startsWith('control:'));
  if(!required?.length)return;
  const pairs=indexed(group.discovery).pairs;
  const gains:number[]=[],adjusted:number[]=[];
  const penalty=Math.sqrt(2*Math.log(trials));
  const {horizon,labelClockNs}=group.discovery.scope;
  const scheduledPanel=group.evaluationMode==='cross_sectional'&&Array.isArray(labelClockNs);
  for(const id of required){
    const pair=pairs.get(JSON.stringify([row.id,id]));
    const gain=pair?.delta?.rank_ic,days=pair?.stability;
    if(gain==null||!Number.isFinite(gain))return;
    gains.push(gain);
    if(days?.standardError!=null&&(scheduledPanel ? !days.overlappingDays : Number(horizon)<1440))
      adjusted.push(gain-penalty*days.standardError);
  }
  const minGain=Math.min(...gains);
  return {trials,minGain,...(adjusted.length===gains.length&&{adjustedGain:Math.min(...adjusted)})};
}

export function researchExamples(library:FactorLibrary|undefined,window:Window|undefined,config:{evaluationMode?:EvaluationMode;featureColumns?:string[]},preferredUrls:string[]=[]) {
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

function requiredReferences(parents:string[],lag?:number){
  return [...new Set(['control:price-level','control:one-step-return',...(lag?['control:trailing-return:'+lag]:[]),...parents])];
}

type Phase='discovery'|'confirmation';
type Verdict=NonNullable<Candidate['benchmark']>;
const unavailable=(detail:string):Verdict=>({status:'unconfirmed',detail});

function indexUnique<T>(items:T[],key:(item:T)=>string){
  const index=new Map<string,T|null>();
  for(const item of items){
    const id=key(item);
    index.set(id,index.has(id)?null:item);
  }
  return index;
}

// A comparison is immutable once it leaves the evaluator. Index its definitions and pairs once.
function comparisonIndex(result:BenchmarkResult){
  const definitions=indexUnique(result.standalone,x=>x.id);
  const pairs=indexUnique(result.comparisons,x=>JSON.stringify([x.candidateId,x.referenceId]));
  const invalidControls=new Set(result.standalone.filter(item=>item.kind==='control'&&
    (item.version!=='2'||!item.code||createHash('sha256').update(item.code).digest('hex')!==item.definitionDigest)).map(item=>item.id));
  return {definitions,pairs,invalidControls};
}
const indexes=new WeakMap<BenchmarkResult,ReturnType<typeof comparisonIndex>>();
function indexed(result:BenchmarkResult){
  let value=indexes.get(result);
  if(!value){value=comparisonIndex(result);indexes.set(result,value);}
  return value;
}
function validWindow(group:ModeBenchmark,result:BenchmarkResult,phase:Phase,window:Window,lag?:number){
  const receipt=group.prepared?.[phase],scope=result.scope;
  if(!receipt||receipt.schema!==1||!receipt.modes.includes(group.evaluationMode)||
    !/^[a-f0-9]{64}$/.test(receipt.digest)||!isDeepStrictEqual(scope.verifiedBenchmarkReceipt,receipt))return false;
  const spec=receipt.spec;
  if(typeof spec.horizon!=='number'||!Number.isSafeInteger(spec.horizon)||spec.horizon<1||
    scope.evaluationMode!==group.evaluationMode||spec.benchmarkPhase!==phase||
    (spec.fixedReturnControlLag??undefined)!==lag||!isDeepStrictEqual(spec.benchmarkWindow,window)||
    !isDeepStrictEqual(scope.benchmarkWindow,window))return false;
  const first=group.prepared?.discovery;
  if(phase==='confirmation'&&(receipt.digest===first?.digest||scope.targetField!==group.discovery.scope.targetField))return false;
  return ['horizon','decisionIntervalSeconds','maxQuoteAgeSeconds','maxLabelAgeSeconds','warmupSeconds','labelClockNs','decisionRoster'].every(k=>
    isDeepStrictEqual(spec[k]??null,scope[k]??null)&&(phase==='discovery'||isDeepStrictEqual(spec[k],first?.spec[k])));
}

function compareWindow(row:Candidate,group:ModeBenchmark,phase:Phase,window:Window,required:string[],lag?:number):Verdict{
  const result=group[phase];
  if(!result||result.failure)return unavailable(phase+' · '+(result?.failure??'NOT_MEASURED'));
  if(!validWindow(group,result,phase,window,lag))return unavailable(phase+' · SNAPSHOT_MISMATCH');
  const {definitions,pairs,invalidControls}=indexed(result);
  const original=indexed(group.discovery).definitions;
  const candidate=definitions.get(row.id);
  if(!candidate||candidate.kind!=='candidate'||!row.direction||candidate.direction!==row.direction)
    return unavailable(phase+' · CANDIDATE_DIRECTION');
  if(!candidate.definitionDigest||candidate.definitionDigest!==original.get(row.id)?.definitionDigest)
    return unavailable(phase+' · CANDIDATE_DEFINITION_CHANGED');
  let rejected:string|undefined;
  for(const id of required){
    const prefix=phase+' · '+id+' · ';
    const def=definitions.get(id),discovery=original.get(id);
    const kind=id.startsWith('control:')?'control':'baseline';
    if(!def||def.kind!==kind||invalidControls.has(id)||!def.definitionDigest||def.definitionDigest!==discovery?.definitionDigest)
      return unavailable(prefix+'DEFINITION_MISSING_OR_CHANGED');
    if(!def.direction||def.direction!==discovery?.direction)return unavailable(prefix+'DIRECTION_MISMATCH');
    const pair=pairs.get(JSON.stringify([row.id,id]));
    if(!pair||pair.referenceKind!==kind)return unavailable(prefix+'PAIR_MISSING_OR_DUPLICATE');
    if(pair.status==='unavailable')return unavailable(prefix+(pair.reason??'UNAVAILABLE'));
    const c=pair.coverage;
    if(!c?.sufficientSupport||!c.factorIds?.includes(id)||!c.factorIds.includes(row.id)||
       !Number.isSafeInteger(c.scoredRows)||c.scoredRows!<=0||!Number.isSafeInteger(c.pairedRows)||c.pairedRows!<c.scoredRows!)
      return unavailable(prefix+'INSUFFICIENT_SUPPORT');
    if(pair.candidate?.direction!==row.direction||pair.reference?.direction!==def.direction)
      return unavailable(prefix+'DIRECTION_MISMATCH');
    const a=pair.candidate.scores?.rank_ic,b=pair.reference.scores?.rank_ic,delta=pair.delta?.rank_ic;
    if(a==null||b==null||delta==null||![a,b,delta].every(Number.isFinite)||Math.abs(a)>1||Math.abs(b)>1||
       Math.abs(a-b-delta)>1e-12||(pair.status!=='recycled'&&(pair.status==='better')!==(delta>1e-6)))
      return unavailable(prefix+'INCONSISTENT_GAIN');
    if(pair.status!=='better')rejected??=prefix+pair.status.toUpperCase();
  }
  return rejected?{status:'unsupported',detail:rejected}:{status:'supported',detail:phase+' · '+required.join(', ')};
}

export function improvementVerdict(row:Candidate,baseline:DiscoveredFactor|undefined,group:ModeBenchmark|undefined,windows:Windows,
  parents=baseline?[baseline.id]:[],discoveryOnly=false,fixedLag?:number):Verdict {
  if(row.failure)return unavailable(row.detail??row.failure);
  if(!group||!windows.discovery)return unavailable('discovery · NOT_MEASURED');
  const required=[...new Set([...requiredReferences(parents,fixedLag),...(group.required?.[row.id]??[])])];
  const discovery=compareWindow(row,group,'discovery',windows.discovery,required,fixedLag);
  if(discoveryOnly||discovery.status!=='supported')return discovery;
  if(!windows.confirmation||windows.confirmationFailure)return unavailable('confirmation · '+(windows.confirmationFailure??'NOT_MEASURED'));
  if(BigInt(windows.discovery.endExclusiveNs)>BigInt(windows.confirmation.startNs)||
    baseline&&!independentSources(baseline.provenance,windows.confirmation.startNs))
    return unavailable('confirmation · OVERLAPPING_OR_UNKNOWN_SOURCE');
  const confirmation=compareWindow(row,group,'confirmation',windows.confirmation,required,fixedLag);
  return confirmation.status==='supported'?{status:'supported',detail:'discovery + confirmation · '+required.join(', ')}:confirmation;
}

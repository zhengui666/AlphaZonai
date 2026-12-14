import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {factorInputs,type EvaluationMode,type FactorInputs,type SignalDirection} from './method.ts';
import {isEvaluationMode} from './research-context.ts';
import type {Tx} from './store.ts';
import {saveLibraryRevision,type FactorDefinition,type FactorEntry} from './factor-library.ts';
import {canDerive,inputProblem,preflightProblem,type ParentData,type CheckDefinition,type ParentIssue} from './factor-parents.ts';
import {readPublicBody} from './public-fetch.ts';
import type {PublicFinding} from './public-research.ts';
import {isPublication,reconcilePublications,refreshPublicationMetadata,type Publication} from './publication.ts';

export const MAX_FACTOR_SOURCES=16;
export const MAX_SOURCE_LENGTH=2048;
const manifestBytes=1024*1024;
const manifestEntries=4096;
const shortlistSize=4;
const identityScript=fileURLToPath(new URL('../quant/factor_identity.py',import.meta.url));
export type FactorSources={local?:string[];public?:string[]};
type SourceKind='run'|'local'|'public';
type SourceReference={kind:SourceKind;location:string;reference?:string;factorId?:string;revision?:string;libraryId?:string;
  start?:string|number;end?:string|number;endExclusiveNs?:string;invalidEnd?:true;originRun?:string;publication?:Publication};
export type FactorSource=SourceReference & {
  adapted?:true;formula?:string;codeSha256?:string;parentRevisionIds?:string[];adaptation?:string;change?:string;rationale?:string;
  citation?:string;fitReason?:string;mechanism?:string;requiredInputs?:string[];originalMarket?:string;originalHorizon?:string;
  relatedPublication?:true;
  derivedFrom?:{id:string;sources?:SourceReference[]};
};
export type DiscoveredFactor={
  id:string;name:string;hypothesis:string;formula:string;code:string;evaluationMode:EvaluationMode;direction?:SignalDirection;
  canDerive:boolean;inputs:FactorInputs;provenance:FactorSource[];reason:string;libraryId?:string;requestedParentIds?:string[];adaptation?:string;
};
export type DiscoverySkip={
  code?:ParentIssue['code']|'SOURCE_ADAPTED'|'SOURCE_INCOMPLETE'|'NO_RELEVANCE'|'SLOTS_FULL';
  id?:string;name?:string;eligibleLibraryId?:string;status:'unavailable'|'inspiration'|'incompatible'|'lower_rank';reason:string;
  formula?:string;hypothesis?:string;inputs?:FactorInputs;evaluationMode?:EvaluationMode;provenance:FactorSource[];
};
export type FactorLibrary={selected:DiscoveredFactor[];skipped:DiscoverySkip[]};

const digest=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const nonempty=(s:unknown):s is string=>typeof s==='string'&&s.trim().length>0;
const version=(s:unknown)=>nonempty(s)||typeof s==='number'&&Number.isFinite(s)?String(s):undefined;
const timestamp=(s:unknown)=>nonempty(s)||typeof s==='number'&&Number.isSafeInteger(s)?s:undefined;

export function isPublicManifestUrl(value:unknown):boolean {
  if(!nonempty(value)||value.length>MAX_SOURCE_LENGTH||value.trim()!==value||/[?#\s]/.test(value))return false;
  try{
    const url=new URL(value);
    return url.protocol==='https:'&&Boolean(url.hostname)&&!url.username&&!url.password&&!url.search&&!url.hash;
  }catch{return false;}
}

async function readManifest(kind:'local'|'public',location:string,signal?:AbortSignal){
  if(kind==='local'){
    const handle=await open(location,constants.O_RDONLY|constants.O_NONBLOCK);
    try{
      const stat=await handle.stat();
      if(!stat.isFile())throw Error('Expected a regular JSON manifest file.');
      if(stat.size>manifestBytes)throw Error('Manifest exceeds 1 MiB.');
      // Read at most one extra byte even if the file grows after stat.
      const chunks:Buffer[]=[];
      for await(const data of handle.createReadStream({end:manifestBytes,autoClose:false,signal}))chunks.push(data);
      const body=Buffer.concat(chunks);
      if(body.length>manifestBytes)throw Error('Manifest exceeds 1 MiB.');
      return new TextDecoder('utf-8',{fatal:true}).decode(body);
    }finally{await handle.close();}
  }
  if(!isPublicManifestUrl(location))throw Error('Expected a public HTTPS manifest URL without credentials, query or fragment.');
  const timeout=AbortSignal.timeout(5000);
  // The operator supplies the destination. Citations and redirects must never initiate requests.
  const response=await fetch(location,{headers:{Accept:'application/json'},credentials:'omit',redirect:'error',
    signal:signal?AbortSignal.any([signal,timeout]):timeout});
  return readPublicBody(response);
}

type RecordFields=Partial<Pick<FactorEntry,'name'|'formula'|'hypothesis'|'code'|'inputs'|'evaluationMode'|'evaluation'|'change'|'rationale'|'parentRevisionIds'>>&{
  source?:string|FactorEntry['source'];adapted?:boolean;
};
type Entry={record:RecordFields;source:FactorSource;aliases?:FactorSource[];canDerive?:boolean;requested?:boolean;adaptation?:string};
type Inventory={entries:Entry[];skipped:DiscoverySkip[]};

// Match research input's UTC ISO or Unix-nanosecond convention, preserving sub-millisecond precision.
function endNanoseconds(value:unknown,ns:boolean):string|undefined{
  if(typeof value==='number'&&Number.isSafeInteger(value))return String(value);
  if(typeof value!=='string')return;
  if((ns?/^[+-]?\d{1,20}$/:/^[+-]?\d{16,20}$/).test(value))return String(BigInt(value));
  if(ns)return;
  const iso=value.match(/^(\d{4}(?:-\d\d(?:-\d\d)?)?)(?:[T ](\d\d:\d\d(?::\d\d)?)(?:\.(\d{1,9}))?(Z|[+-]\d\d:?\d\d)?)?$/i);
  if(!iso)return;
  const [,date,clock,fraction='',zone='Z']=iso;
  const milliseconds=Date.parse(clock?`${date}T${clock.length===5?clock+':00':clock}.${fraction.padEnd(3,'0').slice(0,3)}${zone}`:date);
  if(!Number.isFinite(milliseconds))return;
  return String(BigInt(milliseconds)*1000000n+BigInt(fraction.padEnd(9,'0').slice(3)));
}
function scope(startRaw:unknown,endRaw:unknown,bound:unknown) {
  const start=timestamp(startRaw),end=timestamp(endRaw);
  const bounds=[...(bound!=null?[endNanoseconds(bound,true)]:[]),...(endRaw!=null?[endNanoseconds(endRaw,false)]:[])];
  const known=bounds.filter(nonempty).map(BigInt);
  return {...(start!==undefined&&{start}),...(end!==undefined&&{end}),
    ...(known.length&&{endExclusiveNs:String(known.reduce((a,b)=>a>b?a:b))}),...(bounds.includes(undefined)&&{invalidEnd:true as const})};
}
type ManifestSource=FactorSource&{derivedFrom?:{id:string;sources?:ManifestSource[]}};
type ManifestOrigin={runId?:string;id?:string;baselineId?:string;provenance?:ManifestSource[];
  sourceProvenance?:ManifestSource;parentRevisionIds?:string[];sourceEndNs?:string};
type ManifestContext={run?:string;input?:{start?:unknown;end?:unknown};coverage?:{endExclusiveNs?:unknown};
  benchmarkWindows?:{confirmation?:{endExclusiveNs?:unknown};discovery?:{endExclusiveNs?:unknown}};
  factorLibrary?:{selected?:ManifestOrigin[]}};
function runScope(run:ManifestContext){
  return scope(run.input?.start,run.input?.end,
    run.benchmarkWindows?.confirmation?.endExclusiveNs??run.coverage?.endExclusiveNs??run.benchmarkWindows?.discovery?.endExclusiveNs);
}
function publicSourceDetails(raw:Partial<FactorSource>){
  const research:Partial<FactorSource>={};
  for(const key of ['citation','fitReason','mechanism','originalMarket','originalHorizon'] as const)
    if(nonempty(raw[key]))research[key]=raw[key];
  if(Array.isArray(raw.requiredInputs))research.requiredInputs=raw.requiredInputs.filter(nonempty);
  if(isPublication(raw.publication)){
    research.publication=raw.publication;
    if(raw.relatedPublication===true)research.relatedPublication=true;
  }
  return research;
}
function sourceReference(raw:ManifestSource):FactorSource|null {
  if(!raw||!['run','local','public'].includes(raw.kind)||!nonempty(raw.location))return null;
  const {kind,location,reference,factorId,revision,originRun,formula,codeSha256,libraryId,adaptation,change,rationale}=raw;
  return {kind,location,...publicSourceDetails(raw),...scope(raw.start,raw.end,raw.endExclusiveNs),...(raw.invalidEnd===true&&{invalidEnd:true}),
    ...(raw.adapted===true&&{adapted:true}),...(nonempty(reference)&&{reference}),...(nonempty(factorId)&&{factorId}),...(nonempty(revision)&&{revision}),
    ...(nonempty(originRun)&&{originRun}),...(nonempty(formula)&&{formula}),...(nonempty(libraryId)&&{libraryId}),...(nonempty(adaptation)&&{adaptation}),
    ...(nonempty(change)&&{change}),...(nonempty(rationale)&&{rationale}),
    ...(typeof codeSha256==='string'&&/^[a-f0-9]{64}$/.test(codeSha256)&&{codeSha256})};
}
function parentSources(rows:ManifestSource[]):SourceReference[]{
  const sources=new Map<string,FactorSource>(),pending=rows.slice().reverse();
  while(pending.length){
    const raw=pending.pop()!,source=sourceReference(raw);
    if(source)sources.set(JSON.stringify(source),source);
    const parents=raw?.derivedFrom?.sources;
    if(Array.isArray(parents))for(let i=parents.length-1;i>=0;i--)pending.push(parents[i]);
  }
  return [...sources.values()];
}
function archivedSource(raw:ManifestSource):FactorSource|null{
  const source=sourceReference(raw);
  if(!source)return null;
  const parent=raw.derivedFrom;
  if(nonempty(parent?.id))source.derivedFrom={id:parent.id,...(Array.isArray(parent.sources)&&{sources:parentSources(parent.sources)})};
  if(Array.isArray(raw.parentRevisionIds))source.parentRevisionIds=raw.parentRevisionIds.filter(nonempty);
  return source;
}
function priorParent(record:ManifestOrigin,library:ManifestContext['factorLibrary']):FactorSource['derivedFrom'] {
  if(!nonempty(record?.baselineId))return;
  const parent=Array.isArray(library?.selected)?library.selected.find(p=>p?.id===record.baselineId):undefined;
  const sources=Array.isArray(parent?.provenance)?parentSources(parent.provenance):[];
  return {id:record.baselineId,...(sources.length&&{sources})};
}
export function manifestOrigin(manifest:ManifestContext,record:ManifestOrigin,interval=runScope(manifest)){
  const originRun=nonempty(manifest.run)?manifest.run:record?.runId;
  const original=priorParent(record,manifest.factorLibrary);
  const aliases:FactorSource[]=[...(Array.isArray(record?.provenance)?record.provenance:[]),...(record?.sourceProvenance?[record.sourceProvenance]:[])]
    .map(archivedSource).filter((p:FactorSource|null)=>p!==null);
  // The persistent pin holds one provenance record. Carry the history of a re-export into that record as well.
  const derivedFrom=aliases.length?{id:original?.id??(nonempty(record?.id)?record.id:aliases[0].location),
    sources:parentSources([...(original?.sources??[]),...aliases])}:original;
  const parentRevisionIds=Array.isArray(record?.parentRevisionIds)?record.parentRevisionIds.filter(nonempty):[];
  const end=record?.sourceEndNs===undefined?undefined:endNanoseconds(record.sourceEndNs,true);
  const later=end&&(!interval.endExclusiveNs||BigInt(end)>BigInt(interval.endExclusiveNs));
  return {scope:{...interval,...(later&&{endExclusiveNs:end}),...(record?.sourceEndNs!==undefined&&!end&&{invalidEnd:true as const}),...(nonempty(originRun)&&{originRun}),...(derivedFrom&&{derivedFrom})},aliases,parentRevisionIds};
}
function entrySource(record:RecordFields,base:FactorSource):FactorSource{
  const reference=nonempty(record?.source)?record.source:base.reference;
  const parentRevisionIds=Array.isArray(record?.parentRevisionIds)?record.parentRevisionIds.filter(nonempty):[];
  return {...base,...(record?.adapted&&{adapted:true as const}),...(reference&&{reference}),...(nonempty(record?.formula)&&{formula:record.formula}),
    ...(nonempty(record?.change)&&{change:record.change}),...(nonempty(record?.rationale)&&{rationale:record.rationale}),
    ...(nonempty(record?.code)&&{codeSha256:digest(record.code)}),...(parentRevisionIds.length&&{parentRevisionIds})};
}
function publicInventory(findings:PublicFinding[],previous?:FactorLibrary):Inventory{
  const entries:Entry[]=[],skipped:DiscoverySkip[]=[];
  const key=(p:FactorSource,unavailable:boolean)=>JSON.stringify([p.location,p.factorId,p.factorId&&p.revision,unavailable,
    p.codeSha256]);
  const seen=new Set([...(previous?.selected??[]),...(previous?.skipped??[])].flatMap(row=>
    row.provenance.filter(p=>p.citation).map(p=>key(p,'status' in row&&row.status==='unavailable'))));
  for(const finding of findings){
    const {status,url,name,reason,definition,adaptation,manifestOrigin:origin}=finding;
    const record={...definition,name,hypothesis:definition?.hypothesis??finding.mechanism,parentRevisionIds:origin?.parentRevisionIds};
    const source=entrySource(record,{kind:'public',location:url,reference:url,revision:finding.manifestVersion??finding.version??finding.citation,
      ...(status==='source'&&{factorId:definition?.id??name,fitReason:reason}),...origin?.scope,...(adaptation&&{adaptation}),...publicSourceDetails(finding)});
    const id=key(source,status==='unavailable');
    if(seen.has(id))continue;
    seen.add(id);
    if(status==='unavailable')skipped.push({name,status,reason,provenance:[source]});
    else entries.push({record,source,adaptation,aliases:origin?.aliases});
  }
  return {entries,skipped};
}
export type ManifestRow={
  version:string;origin:ReturnType<typeof manifestOrigin>;
  definition:{id:string;name?:string;formula?:string;hypothesis?:string;code?:string;inputs?:FactorInputs;
    evaluationMode?:EvaluationMode;adapted?:true;adaptation?:string;source?:string;change?:string;rationale?:string;
    originalHorizon?:string;originalMarket?:string};
};
export function parseManifest(body:string):ManifestRow[]{
  let manifest;
  try{manifest=JSON.parse(body);}catch{throw Error('Source does not contain a UTF-8 JSON factor manifest.');}
  if(!Array.isArray(manifest?.factors))throw Error('Expected a factors array in the JSON manifest.');
  if((manifest.run!==undefined||manifest.schemaVersion!==undefined)&&manifest.schemaVersion!==5&&manifest.schemaVersion!==6)
    throw Error('Expected a version 5 or 6 research export.');
  const cached=nonempty(manifest.run)&&Array.isArray(manifest.factorLibrary?.selected)?manifest.factorLibrary.selected:[];
  if(manifest.factors.length+cached.length>manifestEntries)throw Error(`Manifest exceeds ${manifestEntries} factor entries.`);
  const manifestRevision=version(manifest.version)??'sha256:'+digest(body);
  const interval=runScope(manifest);
  return [...manifest.factors,...cached].map((raw,i)=>{
    const record=typeof raw==='string'?{name:raw,source:raw}:raw;
    const origin=manifestOrigin(manifest,record,interval);
    const definition:ManifestRow['definition']={id:nonempty(record?.id)?record.id:`factors[${i}]`};
    for(const key of ['name','formula','hypothesis','code','change','rationale','adaptation'] as const)
      if(nonempty(record?.[key]))definition[key]=record[key];
    if(record?.adapted||record?.implementation==='adaptation')definition.adapted=true;
    const inputs=factorInputs.safeParse(record?.inputs);
    if(inputs.success)definition.inputs=inputs.data;
    if(isEvaluationMode(record?.evaluationMode))definition.evaluationMode=record.evaluationMode;
    const source=record?.source?.url??record?.source??record?.citation;
    if(nonempty(source))definition.source=source;
    const market=record?.originalMarket??record?.market??manifest.market;
    if(nonempty(market))definition.originalMarket=market;
    const bound=manifest.input?.horizon;
    const horizon=record?.originalHorizon??record?.horizon??
      (bound&&manifest.input?.labelClockNs?`next scheduled release within ${bound} minutes`:bound);
    if(horizon)definition.originalHorizon=typeof horizon==='number'?horizon+' minutes':String(horizon);
    return {definition,origin,version:version(record?.revision)??version(record?.revisionId)??version(record?.version)??manifestRevision};
  });
}
async function loadSource(kind:'local'|'public',configured:string,signal?:AbortSignal):Promise<Inventory>{
  const location=kind==='local'?resolve(configured):configured;
  try{
    const body=await readManifest(kind,location,signal);
    const rows=parseManifest(body);
    const entries=rows.map(({definition:record,version:revision,origin:{scope,aliases,parentRevisionIds}})=>{
      const source=entrySource({...record,parentRevisionIds},{kind,location,revision,factorId:record.id,...scope,...publicSourceDetails(record)});
      const {adaptation}=record;
      return {record,source:{...source,...(adaptation&&{adaptation})},aliases,...(adaptation&&{adaptation})};
    });
    return {entries,skipped:entries.length?[]:[{status:'unavailable',reason:'Manifest contains no factors.',provenance:[{kind,location}]}]};
  }catch(error){
    signal?.throwIfAborted();
    const reason=error instanceof Error?error.message:'Cannot read the factor manifest.';
    // A misconfigured URL can contain credentials. Never copy it into the report.
    const safeLocation=kind==='public'&&!isPublicManifestUrl(location)?'(invalid public manifest URL)':location;
    return {entries:[],skipped:[{status:'unavailable',reason,provenance:[{kind,location:safeLocation}]}]};
  }
}

// Read the syntax with Python's own parser so changing spacing around a token,
// or adding a comment, cannot create a second benchmark. Keep original code byte-for-byte.
async function inspectBatch(codes:string[],python:string,signal?:AbortSignal):Promise<(string|null)[]>{
  return new Promise((accept,reject)=>{
    const child=spawn(python,['-I','-B',identityScript],{signal,timeout:8000,stdio:['pipe','pipe','ignore']});
    let output='';
    child.stdout.on('data',chunk=>{output+=chunk;});
    child.stdin.on('error',()=>{});
    child.once('error',reject);
    child.once('close',status=>{
      if(status!==0){reject(Error('Could not inspect factor definitions.'));return;}
      try{
        const result=JSON.parse(output);
        if(!Array.isArray(result)||result.length!==codes.length)throw Error('Incomplete factor inspection.');
        accept(result);
      }catch(error){reject(error);}
    });
    child.stdin.end(JSON.stringify(codes));
  });
}

const stopwords=new Set(['the','this','that','and','for','from','with','using','factor','factors','research','predict','predicts','test','whether','returns']);
const words=new Intl.Segmenter(undefined,{granularity:'word'});
function terms(value:string){
  const text=value.normalize('NFKC').replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
  return new Set(Array.from(words.segment(text)).filter(t=>t.isWordLike&&!stopwords.has(t.segment)).map(t=>t.segment));
}

type Ranked=Omit<DiscoveredFactor,'id'|'reason'> & {matches:string[]};
function prepareEntry({record,source,aliases=[],canDerive=false,requested,adaptation}:Entry,query:Set<string>):Ranked|DiscoverySkip{
  const name=nonempty(record?.name)?record.name:source.factorId;
  const formula=nonempty(record?.formula)?record.formula:undefined;
  const hypothesis=nonempty(record?.hypothesis)?record.hypothesis:undefined;
  const {inputs,evaluationMode}=record;
  const provenance=[source,...aliases];
  const summary={name,...(formula&&{formula}),...(hypothesis&&{hypothesis}),...(inputs&&{inputs}),...(evaluationMode&&{evaluationMode}),provenance};
  if(record?.adapted)return {...summary,status:'inspiration',code:'SOURCE_ADAPTED',
    reason:'The source describes an adaptation. Its unchanged original is unavailable.'};
  if(!formula||!nonempty(record?.code)||!inputs||!evaluationMode){
    const missing=[!formula&&'original formula',!nonempty(record?.code)&&'original factor code',!inputs&&'declared inputs',!evaluationMode&&'evaluation mode'].filter(Boolean);
    return {...summary,status:'inspiration',code:'SOURCE_INCOMPLETE',reason:'Missing '+missing.join(', ')+'.'};
  }
  if(Buffer.byteLength(record.code)>64*1024)return {...summary,status:'unavailable',reason:'Implementation exceeds 64 KiB.'};
  const keywords=query.size?terms([name,hypothesis,formula,...(inputs.fields??[])].join(' ')):new Set<string>();
  const matches=[...query].filter(term=>keywords.has(term));
  return {canDerive,name:name!,hypothesis:hypothesis??'',formula,code:record.code,evaluationMode,inputs,provenance,matches,
    ...(record.evaluation?.direction&&{direction:record.evaluation.direction}),
    ...(source.libraryId&&{libraryId:source.libraryId}),...(requested&&source.libraryId&&{requestedParentIds:[source.libraryId]}),...(adaptation&&{adaptation})};
}

type RequestedParents={entries:readonly FactorEntry[];modesById:Record<string,EvaluationMode[]>;
  scope?:{start?:string|number;end?:string|number;decisionIntervalSeconds?:number;horizon?:number;scheduled?:boolean}};
function libraryEntry(entry:FactorEntry,requested:boolean,scope?:RequestedParents['scope']):Entry{
  const adaptation=entry.operator==='public-import'?
    `Local translation of the daily formula. Applied to ${entry.evaluationMode}`+
      (scope?.scheduled?` for the next scheduled release within ${scope.horizon} minutes.`:
        scope?.horizon?` with a ${scope.horizon}-minute horizon.`:'.'):entry.adaptation;
  const source=entrySource(entry,{...(entry.sourceProvenance??{
    kind:entry.runId?'run':entry.origin,location:entry.runId??entry.source?.url??entry.id,
    ...(entry.source?.url&&{reference:entry.source.url}),factorId:entry.candidateId??entry.id,revision:entry.source?.version??entry.revisionId,
    ...(entry.sourceEndNs&&{endExclusiveNs:entry.sourceEndNs}),
  }),...(adaptation&&{adaptation}),libraryId:entry.id});
  return {record:entry,source,requested,canDerive:canDerive(entry,requested),...(adaptation&&{adaptation})};
}

function manifestPin(factor:Ranked,source:FactorSource,benchmarkId:string):FactorDefinition{
  const {name,hypothesis,formula,code,inputs,evaluationMode}=factor;
  const origin=source.kind==='public'?'public':'local';
  // Relevance belongs to the run. The same source revision can answer different questions.
  const {fitReason,...sourceProvenance}=source;
  const provenance=[source,...source.derivedFrom?.sources??[]];
  const unknown=provenance.some(p=>p.invalidEnd||((p.kind==='run'||p.originRun)&&!p.endExclusiveNs));
  const ends=provenance.flatMap(p=>p.endExclusiveNs?[BigInt(p.endExclusiveNs)]:[]);
  const sourceEndNs=!unknown&&ends.length?String(ends.reduce((a,b)=>a>b?a:b)):undefined;
  const definition={name,hypothesis,formula,code,inputs,evaluationMode,origin,benchmarkId,
    ...(sourceEndNs&&{sourceEndNs}),stage:'manifest',operator:'manifest-import',parentRevisionIds:[],
    ...(source.change&&{change:source.change}),...(source.rationale&&{rationale:source.rationale}),...(factor.adaptation&&{adaptation:factor.adaptation}),
    source:{name:source.factorId??name,url:source.reference??source.location,version:source.revision!},sourceProvenance};
  const series=digest(JSON.stringify([source.location,source.factorId])).slice(0,24);
  const id=`${origin}:manifest-${series}:${digest(JSON.stringify(definition))}`;
  return {...definition,origin,id,revisionId:id};
}
function implementationId(syntax:string,mode:EvaluationMode,inputs:FactorInputs){
  // The same Python code with different eligibility or clock rules is a different baseline.
  const requirements=[[...new Set(inputs.fields??[])].sort(),inputs.minHistory??1,inputs.windowSeconds??null,inputs.maxAgeSeconds??null];
  return 'baseline-'+digest(JSON.stringify([syntax,mode,requirements]));
}
function summaryOf({id,name,hypothesis,formula,evaluationMode,inputs,provenance}:Omit<DiscoveredFactor,'reason'>){
  return {id,name,hypothesis,formula,evaluationMode,inputs,provenance};
}
export function publicationBefore(publication?:Publication,startNs?:string){
  if(!publication||!startNs)return true;
  const cutoff=BigInt(startNs);
  return [publication.published,publication.updated].every(date=>{
    if(!date)return true;
    // A year, month or calendar date only locates the paper within that UTC period.
    if(/^\d{4}(?:-\d\d){0,2}$/.test(date))
      return date<new Date(Number(cutoff/1000000n)).toISOString().slice(0,date.length);
    const instant=endNanoseconds(date,false);
    return instant===undefined||BigInt(instant)<cutoff;
  });
}
export function independentSources(provenance:FactorSource[],startNs:string) {
  const references=provenance.flatMap(source=>[source,...(source.derivedFrom?.sources??[])]);
  return references.every(source=>{
    if(source.invalidEnd||!publicationBefore(source.publication,startNs))return false;
    if(source.endExclusiveNs!==undefined)
      return /^-?\d+$/.test(source.endExclusiveNs)&&BigInt(source.endExclusiveNs)<=BigInt(startNs);
    return source.kind!=='run'&&!source.originRun&&source.end===undefined;
  });
}

type DiscoveryInput=ParentData & {
  runId:string;localEntries?:readonly FactorEntry[];direction?:string;
  readRevision?:(id:string)=>Promise<FactorEntry|null|undefined>;
  sources?:FactorSources;python?:string;signal?:AbortSignal;parents?:RequestedParents;
  findings?:PublicFinding[];previous?:FactorLibrary;check?:CheckDefinition<DiscoveredFactor>;
};
export async function discoverFactors(input:DiscoveryInput){
  const {runId,localEntries=[],direction='',sources={},python='python3',signal,parents,confirmationStartNs,check}=input;
  const findings=(input.findings??[]).filter(f=>publicationBefore(f.publication,confirmationStartNs));
  let {previous}=input;
  signal?.throwIfAborted();
  if(previous)previous=refreshPublicationMetadata(previous,findings);
  const requested=parents?.entries.filter(entry=>canDerive(entry,true))??[];
  const requestedIds=new Set(requested.map(entry=>entry.id));
  const entries=previous?[]:[...requested.map(entry=>libraryEntry(entry,true,parents?.scope)),
    ...localEntries.filter(entry=>entry.runId!==runId&&!requestedIds.has(entry.id)&&canDerive(entry,false)).map(entry=>libraryEntry(entry,false))];
  const skipped:DiscoverySkip[]=[...(previous?.skipped??[])];
  const configured=previous?[]:(['local','public'] as const).flatMap(kind=>
    [...new Set(sources[kind]??[])].map(location=>({kind,location})));
  const inventories=await Promise.all(configured.map(({kind,location})=>loadSource(kind,location,signal)));
  inventories.push(publicInventory(findings,previous));
  for(const inventory of inventories){entries.push(...inventory.entries);skipped.push(...inventory.skipped);}
  const query=terms(direction),pending:Ranked[]=[];
  for(const entry of entries){
    const factor=prepareEntry(entry,query);
    if('status' in factor)skipped.push(factor);
    else if(confirmationStartNs&&!independentSources(factor.provenance,confirmationStartNs)){
      const {code,matches,...metadata}=factor;
      skipped.push({...metadata,status:'incompatible',code:'SOURCE_OVERLAP',reason:'The source research overlaps confirmation or has no known end.'});
    }else pending.push(factor);
  }
  const unique=[...new Set(pending.map(factor=>factor.code))];
  const syntax=new Map<string,string|null>();
  for(let i=0;i<unique.length;i+=64){
    signal?.throwIfAborted();
    const batch=unique.slice(i,i+64);
    try{
      const hashes=await inspectBatch(batch,python,signal);
      batch.forEach((code,j)=>syntax.set(code,hashes[j]));
    }catch{signal?.throwIfAborted();}
  }
  const groups=new Map<string,Ranked>();
  const pins=new Map<string,FactorDefinition>();
  for(const factor of pending){
    const hash=syntax.get(factor.code);
    if(!hash){
      const {code,matches,...metadata}=factor;
      skipped.push({...metadata,status:hash===null?'inspiration':'unavailable',reason:hash===null?
        'Source lacks a parseable top-level Python factor definition.':'Could not inspect factor definitions.'});
      continue;
    }
    const id=implementationId(hash,factor.evaluationMode,factor.inputs);
    const source=factor.provenance[0];
    if(!factor.libraryId&&source.kind!=='run'){
      const definition=manifestPin(factor,source,id);
      factor.libraryId=definition.id;
      source.libraryId=definition.id;
      pins.set(definition.id,definition);
    }
    const prior=groups.get(id);
    if(prior){
      // Keep the eligible revision as the parent even when a manifest describes its syntax in more relevant words.
      const preferred=prior.requestedParentIds?prior:factor.requestedParentIds?factor:
        prior.canDerive!==factor.canDerive?(prior.canDerive?prior:factor):prior.matches.length>=factor.matches.length?prior:factor;
      const matches=[...new Set([...prior.matches,...factor.matches])];
      const requestedParentIds=[...new Set([...(prior.requestedParentIds??[]),...(factor.requestedParentIds??[])])];
      // Re-exports can carry an origin already seen in the local run history.
      prior.provenance.push(...factor.provenance);
      const adaptation=preferred.adaptation??prior.adaptation??factor.adaptation;
      groups.set(id,{...preferred,matches,provenance:prior.provenance,...(requestedParentIds.length&&{requestedParentIds}),...(adaptation&&{adaptation})});
    }else groups.set(id,factor);
  }

  const retained=new Map(previous?.selected.map(f=>[f.id,f]));
  const priorCandidates=new Map(skipped.filter(f=>f.code==='NO_RELEVANCE'&&f.eligibleLibraryId).map(f=>[f.id,f]));
  const ranked:{factor:DiscoveredFactor;relevance:number}[]=[];
  for(const [id,{matches,...metadata}] of groups){
    const existing=retained.get(id);
    metadata.provenance=[...new Map([...(existing?.provenance??[]),...metadata.provenance].map(source=>[JSON.stringify(source),source])).values()];
    if(existing){
      retained.set(id,{...existing,provenance:metadata.provenance});
      continue;
    }
    if(!metadata.requestedParentIds&&direction.trim()&&!matches.length){
      skipped.push({...summaryOf({id,...metadata}),...(metadata.canDerive&&{eligibleLibraryId:metadata.libraryId}),
        status:'lower_rank',code:'NO_RELEVANCE',reason:'No matching research terms.'});
      continue;
    }
    // A follow-up may supply a better description of an unchanged implementation.
    // Read only the immutable revision admitted in the frozen local search.
    const prior=priorCandidates.get(id);
    if(prior?.eligibleLibraryId&&input.readRevision){
      const entry=await input.readRevision(prior.eligibleLibraryId);
      if(!entry)throw Error('FACTOR_REVISION_MISSING');
      const {name,formula,hypothesis,code,inputs,evaluation}=entry;
      Object.assign(metadata,{name,formula,hypothesis,code,inputs,libraryId:entry.id,canDerive:true,
        ...(evaluation?.direction&&{direction:evaluation.direction}),
        provenance:[...prior.provenance,...metadata.provenance]});
      skipped.splice(skipped.indexOf(prior),1);
    }
    const problem=inputProblem(metadata,input);
    const factor={id,...metadata,reason:matches.length?'Matching research terms: '+matches.join(', ')+'.':'Compatible inputs.'};
    if(problem)skipped.push({...summaryOf(factor),status:'incompatible',...problem});
    else ranked.push({factor,relevance:matches.length});
  }
  ranked.sort((a,b)=>b.relevance-a.relevance||a.factor.id.localeCompare(b.factor.id));
  const selectedFactors=[...retained.values()];
  let remaining=shortlistSize-selectedFactors.filter(f=>!f.requestedParentIds?.length).length;
  for(const {factor} of ranked){
    if(factor.requestedParentIds?.length){selectedFactors.push(factor);continue;}
    if(remaining<=0){
      skipped.push({...summaryOf(factor),status:'lower_rank',code:'SLOTS_FULL',reason:`Ranked below the ${shortlistSize} benchmark slots. `+factor.reason});
      continue;
    }
    const problem=await preflightProblem(factor,check,signal);
    if(problem){
      skipped.push({...summaryOf(factor),status:problem.code==='EVALUATOR_UNAVAILABLE'?'unavailable':'incompatible',...problem});
      continue;
    }
    selectedFactors.push(factor);
    remaining--;
  }
  const needed=new Set(selectedFactors.map(f=>f.id));
  return {...reconcilePublications({selected:selectedFactors,skipped}),pins:[...pins.values()].filter(pin=>needed.has(pin.benchmarkId!))};
}

export async function pinDiscoveredFactors(tx:Tx,{selected,skipped,pins}:Awaited<ReturnType<typeof discoverFactors>>):Promise<FactorLibrary>{
  for(const definition of pins)await saveLibraryRevision(tx,definition);
  const exists=tx.db.prepare('SELECT 1 FROM factor_index WHERE id=?');
  const savedSource=(source:FactorSource)=>{
    if(!source.libraryId||exists.get(source.libraryId))return source;
    const {libraryId,...citation}=source;
    return citation;
  };
  return {selected,skipped:skipped.map(f=>({...f,provenance:f.provenance.map(savedSource)}))};
}

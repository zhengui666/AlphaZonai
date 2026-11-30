import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import {open} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {factorInputs,type EvaluationMode,type FactorInputs} from './method.ts';
import {isEvaluationMode} from './research-context.ts';
import type {Tx} from '@earendil-works/pi-durable';
import {FactorIndex,saveLibraryRevision,type FactorDefinition,type FactorEntry,type FactorSummary} from './factor-library.ts';
import {localRevisionId} from './evolution.ts';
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
  start?:string|number;end?:string|number;endExclusiveNs?:string;invalidEnd?:true;originRun?:string};
export type FactorSource=SourceReference & {
  formula?:string;codeSha256?:string;parentRevisionIds?:string[];adaptation?:string;change?:string;rationale?:string;
  citation?:string;fitReason?:string;mechanism?:string;requiredInputs?:string[];originalMarket?:string;originalHorizon?:string;
  publication?:Publication;relatedPublication?:true;
  derivedFrom?:{id:string;sources?:SourceReference[]};
};
export type DiscoveredFactor={
  id:string;name:string;hypothesis:string;formula:string;code:string;evaluationMode:EvaluationMode;
  inputs:FactorInputs;provenance:FactorSource[];reason:string;libraryId?:string;requestedParentIds?:string[];adaptation?:string;
};
export type DiscoverySkip={
  id?:string;name?:string;status:'unavailable'|'inspiration'|'incompatible'|'lower_rank';reason:string;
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
      return body;
    }finally{await handle.close();}
  }
  if(!isPublicManifestUrl(location))throw Error('Expected a public HTTPS manifest URL without credentials, query or fragment.');
  const timeout=AbortSignal.timeout(5000);
  // The operator supplies the destination. Citations and redirects must never initiate requests.
  const response=await fetch(location,{headers:{Accept:'application/json'},credentials:'omit',redirect:'error',
    signal:signal?AbortSignal.any([signal,timeout]):timeout});
  if(!response.ok||Number(response.headers.get('content-length'))>manifestBytes){
    await response.body?.cancel();
    throw Error(response.ok?'Manifest exceeds 1 MiB.':`Manifest HTTP ${response.status}.`);
  }
  if(!response.body)throw Error('Manifest response was empty.');
  const chunks:Buffer[]=[];
  let bytes=0;
  for await(const chunk of response.body){
    bytes+=chunk.byteLength;
    if(bytes>manifestBytes)throw Error('Manifest exceeds 1 MiB.');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks,bytes);
}

type Entry={record:any;source:FactorSource;aliases?:FactorSource[];tags?:string[];excluded?:string;requested?:boolean;adaptation?:string};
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
function runScope(run:any){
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
function sourceReference(raw:any):FactorSource|null {
  if(!raw||!['run','local','public'].includes(raw.kind)||!nonempty(raw.location))return null;
  const {kind,location,reference,factorId,revision,originRun,formula,codeSha256,libraryId,adaptation,change,rationale}=raw;
  return {kind,location,...publicSourceDetails(raw),...scope(raw.start,raw.end,raw.endExclusiveNs),...(raw.invalidEnd===true&&{invalidEnd:true}),
    ...(nonempty(reference)&&{reference}),...(nonempty(factorId)&&{factorId}),...(nonempty(revision)&&{revision}),
    ...(nonempty(originRun)&&{originRun}),...(nonempty(formula)&&{formula}),...(nonempty(libraryId)&&{libraryId}),...(nonempty(adaptation)&&{adaptation}),
    ...(nonempty(change)&&{change}),...(nonempty(rationale)&&{rationale}),
    ...(typeof codeSha256==='string'&&/^[a-f0-9]{64}$/.test(codeSha256)&&{codeSha256})};
}
function parentSources(rows:any[]):SourceReference[]{
  const sources=new Map<string,FactorSource>(),pending=rows.slice().reverse();
  while(pending.length){
    const raw=pending.pop(),source=sourceReference(raw);
    if(source)sources.set(JSON.stringify(source),source);
    const parents=raw?.derivedFrom?.sources;
    if(Array.isArray(parents))for(let i=parents.length-1;i>=0;i--)pending.push(parents[i]);
  }
  return [...sources.values()];
}
function archivedSource(raw:any):FactorSource|null{
  const source=sourceReference(raw);
  if(!source)return null;
  const parent=raw.derivedFrom;
  if(nonempty(parent?.id))source.derivedFrom={id:parent.id,...(Array.isArray(parent.sources)&&{sources:parentSources(parent.sources)})};
  if(Array.isArray(raw.parentRevisionIds))source.parentRevisionIds=raw.parentRevisionIds.filter(nonempty);
  return source;
}
function priorParent(record:any,library:any):FactorSource['derivedFrom'] {
  if(!nonempty(record?.baselineId))return;
  const parent=Array.isArray(library?.selected)?library.selected.find((p:any)=>p?.id===record.baselineId):undefined;
  const sources=Array.isArray(parent?.provenance)?parentSources(parent.provenance):[];
  return {id:record.baselineId,...(sources.length&&{sources})};
}
export function manifestOrigin(manifest:any,record:any,interval=runScope(manifest)){
  const originRun=nonempty(manifest.run)?manifest.run:record?.runId;
  const original=priorParent(record,manifest.factorLibrary);
  const aliases:FactorSource[]=[...(Array.isArray(record?.provenance)?record.provenance:[]),...(record?.sourceProvenance?[record.sourceProvenance]:[])]
    .map(archivedSource).filter((p:FactorSource|null)=>p!==null);
  // The persistent pin holds one provenance record. Carry the history of a re-export into that record as well.
  const derivedFrom=aliases.length?{id:original?.id??(nonempty(record?.id)?record.id:aliases[0].location),
    sources:parentSources([...(original?.sources??[]),...aliases])}:original;
  const parentRevisionIds=Array.isArray(record?.parentRevisionIds)?record.parentRevisionIds.filter(nonempty):[];
  return {scope:{...interval,...(nonempty(originRun)&&{originRun}),...(derivedFrom&&{derivedFrom})},aliases,parentRevisionIds};
}
function entrySource(record:any,base:FactorSource):FactorSource{
  const reference=nonempty(record?.source)?record.source:base.reference;
  const parentRevisionIds=Array.isArray(record?.parentRevisionIds)?record.parentRevisionIds.filter(nonempty):[];
  return {...base,...(reference&&{reference}),...(nonempty(record?.formula)&&{formula:record.formula}),
    ...(nonempty(record?.change)&&{change:record.change}),...(nonempty(record?.rationale)&&{rationale:record.rationale}),
    ...(nonempty(record?.code)&&{codeSha256:digest(record.code)}),...(parentRevisionIds.length&&{parentRevisionIds})};
}
function publicInventory(findings:PublicFinding[],previous?:FactorLibrary):Inventory{
  const entries:Entry[]=[],skipped:DiscoverySkip[]=[];
  const key=(p:FactorSource,unavailable:boolean)=>JSON.stringify([p.location,p.factorId,p.factorId&&p.revision,unavailable,
    p.publication&&p.codeSha256]);
  const seen=new Set([...(previous?.selected??[]),...(previous?.skipped??[])].flatMap(row=>
    row.provenance.filter(p=>p.citation).map(p=>key(p,'status' in row&&row.status==='unavailable'))));
  for(const finding of findings){
    const {status,url,name,reason,definition,adaptation,manifestOrigin:origin}=finding;
    const record={...definition,name,hypothesis:definition?.hypothesis??finding.mechanism,parentRevisionIds:origin?.parentRevisionIds};
    const source=entrySource(record,{kind:'public',location:url,reference:url,revision:finding.version??finding.citation,
      ...(status==='source'&&{factorId:definition?.id??name,fitReason:reason}),...origin?.scope,...(adaptation&&{adaptation}),...publicSourceDetails(finding)});
    const id=key(source,status==='unavailable');
    if(seen.has(id))continue;
    seen.add(id);
    if(status==='unavailable')skipped.push({name,status,reason,provenance:[source]});
    else entries.push({record,source,adaptation,aliases:origin?.aliases});
  }
  return {entries,skipped};
}
function priorEntries(runs:Record<string,any>,runId:string,index?:Record<string,FactorSummary>){
  const entries:Entry[]=[];
  for(const [id,run] of Object.entries(runs)){
    if(id===runId||!Array.isArray(run?.generations))continue;
    const interval=runScope(run);
    for(const generation of run.generations){
      for(const row of generation?.rows??[]){
        const revision=row?.revisions?.at(-1);
        if(!revision)continue;
        const derivedFrom=priorParent(row,run.factorLibrary);
        const alias=revision.revisionId??`${row.id}@${row.revisions.length}`;
        const libraryId=revision.libraryId??localRevisionId(id,alias);
        const source=entrySource(revision,{kind:'run',location:id,factorId:row.id,libraryId,revision:alias,...interval,...(derivedFrom&&{derivedFrom})});
        const rejection=row.reviews?.find((v:any)=>v.revisionId===alias&&v.pass===false);
        const excluded=row.failure||rejection?.reason||(['rejected','unconfirmed'].includes(row.promotion?.status)&&row.promotion.status)||
          (row.baselineId&&row.benchmark?.status!=='supported'&&'incremental result unconfirmed')||(index?.[libraryId]?.validation==='failed'&&'failed validation');
        entries.push({record:revision,source,tags:[row.role,run.input?.direction].filter(nonempty),...(excluded&&{excluded:'Prior revision: '+excluded+'.'})});
      }
    }
  }
  return entries;
}
async function loadSource(kind:'local'|'public',configured:string,signal?:AbortSignal):Promise<Inventory>{
  const location=kind==='local'?resolve(configured):configured;
  try{
    const body=await readManifest(kind,location,signal);
    let manifest;
    try{manifest=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));}catch{throw Error('Source does not contain a UTF-8 JSON factor manifest.');}
    if(!Array.isArray(manifest?.factors))throw Error('Expected a factors array in the JSON manifest.');
    const cached=nonempty(manifest.run)&&Array.isArray(manifest.factorLibrary?.selected)?manifest.factorLibrary.selected:[];
    if(manifest.factors.length+cached.length>manifestEntries)throw Error(`Manifest exceeds ${manifestEntries} factor entries.`);
    const manifestRevision=version(manifest.version)??'sha256:'+digest(body);
    const interval=runScope(manifest);
    const entries=[...manifest.factors,...cached].map((raw:any,i:number)=>{
      const record=typeof raw==='string'?{name:raw,source:raw}:raw;
      const {scope,aliases}=manifestOrigin(manifest,record,interval);
      const adaptation=i>=manifest.factors.length?(nonempty(record?.adaptation)?record.adaptation:aliases.find((p:FactorSource)=>p.adaptation)?.adaptation):undefined;
      const source=entrySource(record,{kind,location,revision:version(record?.revision)??version(record?.revisionId)??version(record?.version)??manifestRevision,
        factorId:nonempty(record?.id)?record.id:`factors[${i}]`,...scope});
      return {record,source:{...source,...(adaptation&&{adaptation})},aliases,...(adaptation&&{adaptation})};
    });
    return {entries,skipped:entries.length?[]:[{status:'unavailable',reason:'Manifest contains no factors.',provenance:[{kind,location,revision:manifestRevision}]}]};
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
function prepareEntry({record,source,aliases=[],tags=[],excluded,requested,adaptation}:Entry,query:Set<string>):Ranked|DiscoverySkip{
  const name=nonempty(record?.name)?record.name:source.factorId;
  const formula=nonempty(record?.formula)?record.formula:undefined;
  const hypothesis=nonempty(record?.hypothesis)?record.hypothesis:undefined;
  const inputs=factorInputs.check(record?.inputs)?record.inputs as FactorInputs:undefined;
  const evaluationMode=isEvaluationMode(record?.evaluationMode)?record.evaluationMode:undefined;
  const provenance=[source,...aliases];
  const summary={name,...(formula&&{formula}),...(hypothesis&&{hypothesis}),...(inputs&&{inputs}),...(evaluationMode&&{evaluationMode}),provenance};
  if(excluded)return {...summary,status:'incompatible',reason:excluded};
  if(record?.adapted||record?.implementation==='adaptation')return {...summary,status:'inspiration',
    reason:'The source describes an adaptation. Its unchanged original is unavailable.'};
  if(!formula||!nonempty(record?.code)||!inputs||!evaluationMode){
    const missing=[!formula&&'original formula',!nonempty(record?.code)&&'original factor code',!inputs&&'declared inputs',!evaluationMode&&'evaluation mode'].filter(Boolean);
    return {...summary,status:'inspiration',reason:'Missing '+missing.join(', ')+'.'};
  }
  if(Buffer.byteLength(record.code)>64*1024)return {...summary,status:'unavailable',reason:'Implementation exceeds 64 KiB.'};
  const keywords=query.size?terms([name,hypothesis,formula,...(inputs.fields??[]),...tags].join(' ')):new Set<string>();
  const matches=[...query].filter(term=>keywords.has(term));
  return {name:name!,hypothesis:hypothesis??'',formula,code:record.code,evaluationMode,inputs,provenance,matches,
    ...(source.libraryId&&{libraryId:source.libraryId}),...(requested&&source.libraryId&&{requestedParentIds:[source.libraryId]}),...(adaptation&&{adaptation})};
}

type RequestedParents={entries:readonly FactorEntry[];modesById:Record<string,(EvaluationMode|null)[]>;
  scope?:{start?:string|number;end?:string|number;decisionIntervalSeconds?:number;horizon?:number}};
function requestedEntries(parents:RequestedParents|undefined,runs:Record<string,any>):Entry[]{
  if(!parents)return [];
  return parents.entries.flatMap(entry=>{
    const oldRun=entry.runId?runs[entry.runId]:undefined;
    const source=entrySource(entry,{...(entry.sourceProvenance??{
      kind:entry.runId?'run':entry.origin,location:entry.runId??entry.source?.url??entry.id,
      ...(entry.source?.url&&{reference:entry.source.url}),factorId:entry.candidateId??entry.id,revision:entry.source?.version??entry.revisionId,
      ...runScope(oldRun??{input:entry.evaluation?.scope}),
    }),libraryId:entry.id});
    const requested={source,requested:true};
    if(entry.validation!=='eligible')return [{...requested,record:entry,excluded:`Prior validation status: ${entry.validation}.`}];
    // The built-in public pins are published daily formulas translated locally. Running that
    // translation under a selected clock is an adaptation even though its Python is unchanged.
    if(entry.origin==='public'&&entry.operator==='public-import'&&!entry.evaluationMode){
      const modes=(parents.modesById[entry.id]??[]).filter(isEvaluationMode);
      if(modes.length)return modes.map(mode=>{
        const adaptation=`Local translation of the published daily formula evaluated in ${mode} under this run’s clock and label horizon. ${JSON.stringify(parents.scope??{})}`;
        return {...requested,record:{...entry,evaluationMode:mode},source:{...source,adaptation},adaptation};
      });
    }
    return [{...requested,record:entry,...(entry.adaptation&&{adaptation:entry.adaptation})}];
  });
}

function manifestPin(factor:Ranked,source:FactorSource,benchmarkId:string):FactorDefinition{
  const {name,hypothesis,formula,code,inputs,evaluationMode}=factor;
  const origin=source.kind==='public'?'public':'local';
  // Relevance belongs to the run. The same source revision can answer different questions.
  const {fitReason,...sourceProvenance}=source;
  const definition={name,hypothesis,formula,code,inputs,evaluationMode,origin,benchmarkId,stage:'manifest',operator:'manifest-import',parentRevisionIds:[],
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
function summaryOf({id,name,hypothesis,formula,evaluationMode,inputs,provenance}:DiscoveredFactor){
  return {id,name,hypothesis,formula,evaluationMode,inputs,provenance};
}
export function independentSources(provenance:FactorSource[],startNs:string) {
  const references=provenance.flatMap(source=>[source,...(source.derivedFrom?.sources??[])]);
  return references.every(source=>{
    if(source.invalidEnd)return false;
    if(source.endExclusiveNs!==undefined)
      return /^-?\d+$/.test(source.endExclusiveNs)&&BigInt(source.endExclusiveNs)<=BigInt(startNs);
    return source.kind!=='run'&&!source.originRun&&source.end===undefined;
  });
}

type DiscoveryInput={
  runId:string;runs:Record<string,any>;direction?:string;featureColumns:readonly string[];
  evaluationMode?:EvaluationMode;sources?:FactorSources;python?:string;signal?:AbortSignal;parents?:RequestedParents;indexEntries?:Record<string,FactorSummary>;
  findings?:PublicFinding[];previous?:FactorLibrary;confirmationStartNs?:string;
};
export async function discoverFactors({runId,runs,direction='',featureColumns,evaluationMode,sources={},python='python3',signal,parents,indexEntries,findings=[],previous,confirmationStartNs}:DiscoveryInput){
  signal?.throwIfAborted();
  if(previous)previous=refreshPublicationMetadata(previous,findings);
  const entries=previous?[]:[...requestedEntries(parents,runs),...priorEntries(runs,runId,indexEntries)];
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
      skipped.push({...metadata,status:'incompatible',reason:'The source research overlaps confirmation or has no known end.'});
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
      const preferred=prior.requestedParentIds?prior:factor.requestedParentIds?factor:prior.matches.length>=factor.matches.length?prior:factor;
      const requestedParentIds=[...new Set([...(prior.requestedParentIds??[]),...(factor.requestedParentIds??[])])];
      // Re-exports can carry an origin already seen in the local run history.
      prior.provenance.push(...factor.provenance);
      const adaptation=preferred.adaptation??prior.adaptation??factor.adaptation;
      groups.set(id,{...preferred,provenance:prior.provenance,...(requestedParentIds.length&&{requestedParentIds}),...(adaptation&&{adaptation})});
    }else groups.set(id,factor);
  }

  // Preparation lists data columns separately from the two native index columns.
  const available=new Set(['ts','instrument',...featureColumns]);
  const retained=new Map(previous?.selected.map(f=>[f.id,f]));
  const ranked:{factor:DiscoveredFactor;relevance:number}[]=[];
  for(const [id,{matches,...metadata}] of groups){
    metadata.provenance=[...new Map(metadata.provenance.map(source=>[JSON.stringify(source),source])).values()];
    const existing=retained.get(id);
    if(existing){
      retained.set(id,{...existing,provenance:[...existing.provenance,...metadata.provenance]});
      continue;
    }
    const missing=(metadata.inputs.fields??[]).filter(field=>!available.has(field));
    const reason=evaluationMode&&metadata.evaluationMode!==evaluationMode?
      `Source uses ${metadata.evaluationMode}. This run requires ${evaluationMode}.`:
      missing.length?'Missing required native fields: '+missing.join(', ')+'.':'';
    const factor={id,...metadata,reason:reason||(matches.length?'Matching research terms: '+matches.join(', ')+'. ':
      query.size?'No matching research terms. ':'')+'Declared native fields are available.'};
    if(reason)skipped.push({...summaryOf(factor),status:'incompatible',reason});
    else ranked.push({factor,relevance:matches.length});
  }
  ranked.sort((a,b)=>b.relevance-a.relevance||a.factor.id.localeCompare(b.factor.id));
  const selected=new Set<DiscoveredFactor>(ranked.filter(({factor})=>factor.requestedParentIds?.length).map(r=>r.factor));
  // Preserve a relevant representative of each origin even if one catalog has many near neighbors.
  for(const kind of ['run','local','public'] as const){
    if(selected.size>=shortlistSize)break;
    if([...selected].some(f=>f.provenance.some(p=>p.kind===kind)))continue;
    const best=ranked.find(({factor,relevance})=>relevance>=Math.min(1,ranked[0].relevance)&&factor.provenance.some(p=>p.kind===kind));
    if(best)selected.add(best.factor);
  }
  for(const {factor} of ranked)if(selected.size<shortlistSize)selected.add(factor);
  for(const {factor} of ranked)if(!selected.has(factor))skipped.push({...summaryOf(factor),status:'lower_rank',
    reason:`Ranked below the ${shortlistSize} benchmark slots. `+factor.reason});
  const selectedFactors=[...retained.values(),...ranked.filter(item=>selected.has(item.factor)).map(item=>item.factor)];
  const needed=new Set(selectedFactors.map(f=>f.id));
  return {...reconcilePublications({selected:selectedFactors,skipped}),pins:[...pins.values()].filter(pin=>needed.has(pin.benchmarkId!)),retainedIds:[...retained.keys()]};
}

/** Pin exact manifest definitions without inheriting qualification or scores from another observation. */
export async function pinDiscoveredFactors(tx:Tx,{selected,skipped,pins,retainedIds}:Awaited<ReturnType<typeof discoverFactors>>):Promise<FactorLibrary>{
  for(const definition of pins)await saveLibraryRevision(tx,definition);
  const index=await tx.doc(FactorIndex);
  const library:FactorLibrary={selected:[],skipped:[...skipped]};
  for(const factor of selected){
    const usable=(id?:string)=>id&&Object.hasOwn(index.entries,id)&&index.entries[id].validation!=='failed';
    if(retainedIds.includes(factor.id)||usable(factor.libraryId)){library.selected.push(factor);continue;}
    const reason='The exact source revision is unavailable or failed validation in the factor library.';
    library.skipped.push({...summaryOf(factor),status:'unavailable',reason});
    // Backfill or a concurrent review can reject one local origin after discovery. Fall back only
    // to another definition from the same syntax/clock/inputs group, using its actual source text.
    const entry=pins.find(pin=>pin.benchmarkId===factor.id&&usable(pin.id));
    if(entry)library.selected.push({...factor,name:entry.name,hypothesis:entry.hypothesis,
      code:entry.code,formula:entry.formula,libraryId:entry.id,provenance:factor.provenance.filter(p=>p.libraryId!==factor.libraryId)});
  }
  // A web result outside the shortlist can cite the source even when there is no local revision to link.
  const savedSource=(source:FactorSource)=>{
    if(!source.citation||!source.libraryId||Object.hasOwn(index.entries,source.libraryId))return source;
    const {libraryId,...citation}=source;
    return citation;
  };
  return {...library,skipped:library.skipped.map(f=>({...f,provenance:f.provenance.map(savedSource)}))};
}

import {parseManifest,type ManifestRow} from './factor-discovery.ts';
import {arxivEndpoint,searchArxiv} from './arxiv.ts';
import {readPublicBody} from './public-fetch.ts';
import type {Publication} from './publication.ts';

export type PublicResearchContext={confirmationStartNs?:string};
export type PublicFinding={
  status:'source'|'unavailable';url:string;citation:string;name:string;reason:string;version?:string;empty?:true;
  mechanism?:string;requiredInputs?:string[];originalMarket?:string;originalHorizon?:string;adaptation?:string;
  publication?:Publication;
  definition?:ManifestRow['definition'];manifestOrigin?:ManifestRow['origin'];manifestVersion?:string;
};
export const publicProviders=['github','arxiv','crossref'] as const;
export type PublicProvider=typeof publicProviders[number];
export type WebSearch={generation:number;query:string;provider:PublicProvider;urls:string[];found:number;error?:string;sourceIds:string[]};
export type ResearchSearch=WebSearch&{candidateId:string};

const github='https://api.github.com',crossref='https://api.crossref.org/works';
const clean=(v:unknown,n=300)=>typeof v==='string'?v.replace(/\s+/g,' ').trim().slice(0,n):'';
const terms=(s:string)=>new Set(s.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]);

function unavailable(url:string,name:string,reason:string):PublicFinding{
  return {status:'unavailable',url,name,citation:name,reason};
}
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Public source unavailable.';
async function read(url:string,signal:AbortSignal){
  const response=await fetch(url,{signal,redirect:'error',credentials:'omit',headers:{'User-Agent':'AlphaZonai (https://github.com/zhengui666/AlphaZonai)'}});
  return readPublicBody(response);
}
const json=async(url:string,signal:AbortSignal)=>JSON.parse(await read(url,signal));
const revisionBodies=new Map<string,string>();
async function readRevision<T>(url:string,ref:string,signal:AbortSignal,parse:(body:string)=>T):Promise<T>{
  signal.throwIfAborted();
  const pinned=ref.length===40||ref.length===64;
  const body=(pinned?revisionBodies.get(url):undefined)??await read(url,signal);
  const result=parse(body);
  if(pinned){
    revisionBodies.delete(url);
    revisionBodies.set(url,body);
    if(revisionBodies.size>12)revisionBodies.delete(revisionBodies.keys().next().value!);
  }
  return result;
}
function plain(text:string){
  return text.replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/<[^>]+>/g,' ')
    .replace(/&(?:nbsp|#160);/gi,' ').replace(/&quot;/gi,'"').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1');
}
async function papers(query:string,signal:AbortSignal){
  const url=new URL(crossref);
  url.search=new URLSearchParams({'query.bibliographic':query,rows:'5',select:'DOI,title,author,published,abstract,type'}).toString();
  const response=await json(url.href,signal),results=new Map<string,PublicFinding>();
  for(const work of response.message.items){
    const title=plain(String(work?.title?.[0]??''));
    const doi=clean(work?.DOI),name=clean(title),abstract=plain(String(work?.abstract??'')).slice(0,4000);
    if(!/^10\.\d{4,9}\/[^\s<>"]+$/i.test(doi)||!name)continue;
    const authors=(Array.isArray(work.author)?work.author:[]).map((a:{given?:string;family?:string;name?:string})=>clean([a?.given,a?.family].filter(Boolean).join(' ')||a?.name));
    const date=work.published?.['date-parts']?.[0];
    const published=Array.isArray(date)&&date.length<=3&&date.every(Number.isInteger)?date.map(n=>String(n).padStart(2,'0')).join('-'):undefined;
    const author=clean(work.author?.[0]?.family??work.author?.[0]?.name),year=date?.[0];
    const citation=[author&&author+(work.author.length>1?' et al.':''),year&&String(year),name,'doi:'+doi].filter(Boolean).join('. ');
    const lead:PublicFinding={status:'source',name,url:'https://doi.org/'+doi.toLowerCase().split('/').map(encodeURIComponent).join('/'),citation,reason:'Matched the supplied Crossref query.',
      publication:{provider:'crossref',doi:doi.toLowerCase(),title:clean(title,4096),authors,journal:work.type==='journal-article',...(published&&{published})},
      ...(abstract&&{mechanism:clean(abstract,800)})};
    results.set(lead.url,lead);
  }
  return [...results.values()];
}

async function preprints(query:string,signal:AbortSignal):Promise<PublicFinding[]>{
  const papers=await searchArxiv(query,signal,true);
  return papers.map(({id,version,title,authors,published,updated,abstract,doi,url})=>{
    const citation=[authors[0]&&authors[0]+(authors.length>1?' et al.':''),published.slice(0,10),title,'arXiv:'+id+(version??'')].filter(Boolean).join('. ');
    // The Atom feed supplies abstracts. Keep them as leads, including when
    // the summary mentions an equation without its full implementation.
    return {status:'source',name:title,url,citation,...(version&&{version}),reason:'Matched the supplied arXiv query.',mechanism:clean(abstract,800),
      publication:{provider:'arxiv',arxivId:id,title,authors,published,...(updated&&{updated}),...(doi&&{doi})}};
  });
}

function bestPassage(readme:string,wanted:Set<string>){
  return readme.split(/\n\s*\n/).filter(s=>s.trim()&&!s.startsWith('[![')&&!/^\s*```/.test(s))
    .map(s=>({s:clean(plain(s),650),score:[...terms(s)].filter(w=>wanted.has(w)).length}))
    .sort((a,b)=>b.score-a.score)[0]?.s;
}

function manifestRows(body:string,base:PublicFinding):PublicFinding[]{
  return parseManifest(body).map(({definition,origin,version})=>{
    // Reusing a published formula also requires that the revision was already available.
    const published=base.manifestOrigin?.scope.endExclusiveNs,{endExclusiveNs,originRun}=origin.scope;
    if(published&&(endExclusiveNs?BigInt(published)>BigInt(endExclusiveNs):!originRun))
      origin.scope.endExclusiveNs=published;
    const {name,id,formula,hypothesis,inputs,adaptation,originalMarket,originalHorizon}=definition;
    const mechanism=clean(formula||hypothesis,800);
    return {...base,name:name??id,definition,manifestOrigin:origin,manifestVersion:version,
      ...(mechanism&&{mechanism}),...(inputs?.fields&&{requiredInputs:inputs.fields}),...(adaptation&&{adaptation}),
      ...(originalMarket&&{originalMarket}),...(originalHorizon&&{originalHorizon})};
  });
}

type TreeEntry={type:string;mode:string;path:string};
type Repository={full_name:string;description?:string;created_at?:string};
async function repository(repo:Repository,query:string,signal:AbortSignal,until?:string){
  const full=repo.full_name,home='https://github.com/'+full,api=github+'/repos/'+full;
  const created=until&&repo.created_at?Date.parse(repo.created_at):0;
  if(until&&created>Date.parse(until))return [];
  const description=until?'':clean(repo.description,650);
  const base:PublicFinding={status:'source',name:full,url:home,citation:full,reason:'Matched the supplied GitHub query.',
    ...(description&&{mechanism:description})};
  const wanted=terms(query.replace(/\b[\w-]+:\S+/g,''));
  const words=terms(full+' '+description);
  if(!until&&wanted.size&&![...wanted].some(word=>words.has(word)))return [base];
  try{
    const commits=await json(api+'/commits?per_page=1'+(until?'&until='+until:''),signal);
    if(until){
      if(!commits.length)return [];
      const at=Math.max(created,Date.parse(commits[0].commit?.committer?.date));
      if(!(at<=Date.parse(until)))return [];
      base.manifestOrigin={scope:{endExclusiveNs:String(BigInt(at)*1000000n+1n)},aliases:[],parentRevisionIds:[]};
    }
    const ref=commits[0]?.sha;
    if(typeof ref!=='string'||!/^[\da-f]{7,64}$/i.test(ref))throw Error('Repository has no published revision.');
    base.version=ref;base.citation=full+' @ '+ref;
    const {tree}=await readRevision(api+'/git/trees/'+ref+'?recursive=1',ref,signal,JSON.parse);
    const files:TreeEntry[]=tree.filter((entry:TreeEntry)=>entry?.type==='blob'&&entry.mode!=='120000'&&typeof entry.path==='string');
    const readme=files.find(f=>/^readme(?:\.md|\.rst|\.txt)?$/i.test(f.path));
    const manifest=files.find(f=>/(?:^|\/)(?:[\w-]*(?:factors?|alphas?)[\w-]*|manifest)\.json$/i.test(f.path));
    const selected=[manifest,readme].filter(file=>file!==undefined);
    if(!selected.length)return until?[]:[base];
    const results=await Promise.all(selected.map(async file=>{
      const path=file.path.split('/').map(encodeURIComponent).join('/'),url=home+'/blob/'+ref+'/'+path;
      const source={...base,url,citation:base.citation+' · '+file.path};
      try{
        return await readRevision('https://raw.githubusercontent.com/'+full+'/'+ref+'/'+path,ref,signal,body=>{
        if(file===manifest){
          const rows=manifestRows(body,source);
          return rows.length?rows:[{...unavailable(url,file.path,'No published factor definitions in this JSON file.'),empty:true as const}];
        }
        const passage=bestPassage(body,wanted);
        return [{...source,...(passage&&{mechanism:passage})}];
        });
      }catch(error){return [unavailable(url,file.path,errorMessage(error))];}
    }));
    return results.flat();
  }catch(error){return [...(until?[]:[base]),unavailable(home+'/commits',full,errorMessage(error))];}
}
async function repositories(query:string,signal:AbortSignal,confirmationStartNs?:string){
  // GitHub accepts whole seconds and can include a commit exactly at 'until'.
  const cutoff=confirmationStartNs?BigInt(confirmationStartNs):undefined;
  if(cutoff!==undefined&&cutoff<=0n)return [];
  const until=cutoff?new Date(Number((cutoff-1n)/1000000000n)*1000).toISOString().replace('.000Z','Z'):undefined;
  const url=new URL(github+'/search/repositories');
  url.search=new URLSearchParams({q:query,per_page:'2'}).toString();
  const {items}=await json(url.href,signal);
  const repos:Repository[]=items.slice(0,2).filter((r:Repository)=>/^[\w-]+\/[\w.-]+$/.test(r?.full_name)&&!r.full_name.split('/').some(p=>p==='.'||p==='..'));
  return (await Promise.all(repos.map(repo=>repository(repo,query,signal,until)))).flat();
}

// The requesting agent supplies provider-native syntax; the transport never derives or truncates it.
export async function searchExactPublicResearch(provider:PublicProvider,query:string,signal?:AbortSignal,confirmationStartNs?:string){
  signal?.throwIfAborted();
  const deadline=AbortSignal.timeout(8500), request=signal?AbortSignal.any([signal,deadline]):deadline;
  const endpoint=provider==='github'?github+'/search/repositories':provider==='arxiv'?arxivEndpoint:crossref;
  try{
    const hits=await (provider==='github'?repositories(query,request,confirmationStartNs):
      provider==='arxiv'?preprints(query,request):papers(query,request));
    signal?.throwIfAborted();
    return hits;
  }catch(error){
    signal?.throwIfAborted();
    return [unavailable(endpoint,provider,errorMessage(error))];
  }
}

import {searchArxiv} from './arxiv-search.ts';
import {historicalArxiv} from './arxiv-history.ts';
import type {Literature} from './literature.ts';
import {readDocument} from './pdf.ts';
import {passages} from './passages.ts';

type Entry=Awaited<ReturnType<typeof searchArxiv>>[number];
export function arxivId(raw:string){
  const url=URL.parse(raw);
  if(!url||!/(^|\.)arxiv\.org$/.test(url.hostname))return;
  return url.pathname.match(/^\/(?:abs|pdf|html)\/((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?)(?:\.pdf)?$/i)?.[1];
}

export async function arxivPaper(entry:Entry,terms:string[],before?:string,signal?:AbortSignal,
  read=readDocument,history=historicalArxiv):Promise<Literature|undefined>{
  if(before&&entry.published>=before)return;
  // A headline and abstract from a later revision can also carry future information.
  const version=before&&entry.updated>=before?await history(entry.id,before,signal):entry;
  if(!version||!version.updated||(before&&version.updated>=before)||!/v\d+$/.test(version.id))return;
  const {id,title,published,updated}=version;
  const item:Literature={kind:'paper',source:'arXiv',arxivId:id,title,published,updated,
    url:'https://arxiv.org/abs/'+id,format:'abstract',text:version.text.slice(0,3000),
    ...(version===entry&&entry.doi?{doi:entry.doi}:{})};
  for(const format of ['html','pdf'] as const){
    const url='https://arxiv.org/'+format+'/'+id;
    const doc=await read(url,signal).catch(()=>undefined);
    if(signal?.aborted)break;
    if(!doc||arxivId(doc.url)!==id||doc.format!==format)continue;
    const text=passages(doc.text,terms,format==='pdf');
    if(text.length>=200)return {...item,format,text,fullTextUrl:url,
      ...(format==='pdf'?{pdf:{url,pages:doc.pages}}:{})};
  }
  return item.text.length>=200?item:undefined;
}

export async function arxivCopy(id:string,terms:string[],before?:string,signal?:AbortSignal,read=readDocument){
  const version=await historicalArxiv(id,before??'9999-12-31',signal);
  if(version)return arxivPaper(version,terms,before,signal,read);
}

export async function arxivPapers(query:string,before?:string,signal?:AbortSignal){
  const terms=query.toLowerCase().match(/[a-z0-9]+/g)??[];
  const entries=await searchArxiv(query,before,signal);
  const budget=AbortSignal.timeout(22000);
  const stop=signal?AbortSignal.any([signal,budget]):budget;
  const papers=await Promise.all(entries.map(e=>arxivPaper(e,terms,before,stop).catch(()=>undefined)));
  signal?.throwIfAborted();
  return papers.filter((p):p is Literature=>!!p);
}

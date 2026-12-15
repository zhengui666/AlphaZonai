import {arxivId,arxivCopy} from './arxiv.ts';
import {locations} from './locations.ts';
import {readDocument} from './pdf.ts';
import {passages} from './passages.ts';
import type {Literature} from './literature.ts';

export type Paper={title:string[];author?:{family?:string}[];abstract?:string;DOI:string;published:{'date-parts':number[][]};
  link?:{URL:string;'content-type'?:string}[];resource?:{primary?:{URL?:string}}};

export function paperRecord(p:Paper,clean:(s:string)=>string):Literature{
  const [year,month,day]=p.published['date-parts'][0];
  const published=new Date(Date.UTC(year,(month??12)-(day?1:0),day??0)).toISOString().slice(0,10);
  return {kind:'paper',title:clean(p.title[0]),doi:p.DOI,url:'https://doi.org/'+p.DOI,published,
    text:clean(p.abstract??'').slice(0,3000),format:'abstract',source:'Crossref'};
}

export async function resolvePaper(item:Literature,p:Paper,terms:string[],before?:string,signal?:AbortSignal,
  read=readDocument,find=locations):Promise<Literature>{
  const deadline=AbortSignal.timeout(21000);
  const stop=signal?AbortSignal.any([signal,deadline]):deadline;
  const seen=new Set<string>();
  async function attempt(raw:string,source:string){
    const link=URL.parse(raw.replace(/^http:/i,'https:'));
    if(!link||link.protocol!=='https:'||link.username||link.password||seen.has(link.href))return;
    seen.add(link.href);
    const id=arxivId(link.href);
    if(id){
      const copy=await arxivCopy(id,terms,before,stop,read);
      return copy?.fullTextUrl?{...copy,doi:p.DOI}:undefined;
    }
    const doc=await read(link.href,stop).catch(()=>undefined);
    stop.throwIfAborted();
    if(!doc||arxivId(doc.url))return;
    const text=passages(doc.text,terms,doc.format==='pdf');
    if(text.length<200)return;
    // Redirects can include temporary access signatures. Keep a stable public link.
    const fullTextUrl=doc.url.includes('?')?link.href:doc.url;
    return {...item,source,format:doc.format,text,fullTextUrl,
      ...(doc.format==='pdf'?{pdf:{url:fullTextUrl,pages:doc.pages}}:{})};
  }
  // Overlap repository discovery with publisher I/O, but keep the DOI link first.
  const alternatives=find(p.DOI,item.title,before,stop,p.author?.[0]?.family).catch(()=>[]);
  try{
    for(const link of p.link??[]){
      if(!link.URL)continue;
      const result=await attempt(link.URL,'Crossref');
      if(result)return result;
    }
    for(const {url,source} of await alternatives){
      const result=await attempt(url,source);
      if(result)return result;
    }
    const landing=p.resource?.primary?.URL;
    if(landing)return await attempt(landing,'Crossref')??item;
  }catch{signal?.throwIfAborted();}
  return item;
}

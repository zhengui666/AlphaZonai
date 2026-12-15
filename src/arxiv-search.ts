import {setTimeout as sleep} from 'node:timers/promises';

type Entry={id:string;title:string;text:string;published:string;updated:string;doi?:string};
const cache=new Map<string,{expires:number;results:Promise<Entry[]>}>();
let queue=Promise.resolve(),next=0;

function entries(xml:string,before?:string){
  const papers:Entry[]=[];
  for(const [,entry] of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/g)){
    const field=(tag:string)=>(entry.match(new RegExp('<'+tag+'(?:\\s[^>]*)?>([\\s\\S]*?)</'+tag+'>'))?.[1]??'')
      .replace(/\s+/g,' ').trim().replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"')
      .replaceAll('&apos;',"'").replaceAll('&amp;','&');
    const id=field('id').match(/^https?:\/\/arxiv\.org\/abs\/((?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})v[1-9]\d*)$/i)?.[1];
    const published=field('published').slice(0,10),updated=field('updated').slice(0,10);
    const title=field('title'),text=field('summary'),doi=field('arxiv:doi');
    if(!id||!title||!text||!Number.isFinite(Date.parse(published))||!Number.isFinite(Date.parse(updated))||
       updated<published||(before&&published>=before))continue;
    papers.push({id,title,text,published,updated,...(doi&&{doi})});
    if(papers.length===2)break;
  }
  return papers;
}

export async function searchArxiv(query:string,before?:string,signal?:AbortSignal):Promise<Entry[]>{
  signal?.throwIfAborted();
  const words=[...new Set(query.toLowerCase().match(/[a-z0-9]+/g)??[])].filter(w=>w.length>1&&!['the','and','for','of','in','on'].includes(w));
  if(!words.length)return [];
  const finance=words.some(w=>/^(stocks?|trading|equit(y|ies)|liquidity|financial|finance|portfolio|returns|volatility|forex|futures|options|bonds?)$/.test(w));
  const categories='(cat:q-fin.TR OR cat:q-fin.ST OR cat:q-fin.PM OR cat:q-fin.CP OR cat:q-fin.MF'+
    (finance?' OR cat:cs.LG OR cat:stat.ML':'')+')';
  const clauses=[categories,...words.map(w=>'all:'+w)];
  if(before){
    const until=new Date(Date.parse(before)-86400000).toISOString().slice(0,10).replaceAll('-','');
    clauses.push('submittedDate:[199101010000 TO '+until+'2359]');
  }
  const key=clauses.join(' AND ');
  let hit=cache.get(key);
  if(!hit||hit.expires<Date.now()){
    // The official API allows one connection and one request per three seconds.
    const deadline=AbortSignal.timeout(15000);
    const results=queue.then(async()=>{
      deadline.throwIfAborted();
      if(next>Date.now())await sleep(next-Date.now(),undefined,{signal:deadline});
      next=Date.now()+3000;
      const params=new URLSearchParams({search_query:key,max_results:'10'});
      const response=await fetch('https://export.arxiv.org/api/query?'+params,{signal:AbortSignal.any([deadline,AbortSignal.timeout(12000)]),redirect:'error'});
      if(!response.ok||!response.headers.get('content-type')?.includes('xml'))throw Error('STUDY_LITERATURE_UNAVAILABLE');
      return entries(await response.text(),before);
    }).catch(()=>{cache.delete(key);throw Error('STUDY_LITERATURE_UNAVAILABLE');});
    queue=results.then(()=>{},()=>{});
    if(cache.size>=64)cache.delete(cache.keys().next().value!);
    hit={expires:Date.now()+3600000,results};
    cache.set(key,hit);
  }
  if(!signal)return hit.results;
  const result=await Promise.race([hit.results,new Promise<Entry[]>(resolve=>signal.addEventListener('abort',()=>resolve([]),{once:true}))]);
  signal?.throwIfAborted();
  return result;
}

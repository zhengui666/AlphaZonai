import {arxivId,arxivCopy,arxivPapers} from './arxiv.ts';
import {paperRecord,resolvePaper,type Paper} from './paper.ts';
import {reportPdfs} from './report-pdf.ts';
import {readPdf} from './pdf.ts';
import {passages} from './passages.ts';

export type Literature={kind:'paper'|'report';title:string;url:string;text:string;published:string;doi?:string;source?:string;arxivId?:string;updated?:string;
  format?:'pdf'|'html'|'xml'|'abstract';fullTextUrl?:string;pdf?:{url:string;pages:number}};
const fed='https://libertystreeteconomics.newyorkfed.org/';
function clean(html:string){
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ')
    .replace(/&#(\d{1,6});/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&amp;/g,'&')
    .replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
}
type Post={title:{rendered:string};content:{rendered:string};link:string;date:string};

export async function lookupPaper(doi:string,before?:string){
  const response=await fetch('https://api.crossref.org/works/'+encodeURIComponent(doi),{signal:AbortSignal.timeout(12000),redirect:'error'}).catch(()=>undefined);
  if(!response)throw Error('STUDY_LITERATURE_UNAVAILABLE');
  if(!response.ok)throw Error(response.status===404?'STUDY_PAPER_NOT_FOUND':'STUDY_LITERATURE_UNAVAILABLE');
  const p:Paper=(await response.json()).message;
  if(!p.title?.[0]||!p.published?.['date-parts']?.[0]||p.DOI?.toLowerCase()!==doi.toLowerCase())throw Error('STUDY_PAPER_NOT_FOUND');
  const item=paperRecord(p,clean);
  if(before&&item.published>=before)throw Error('STUDY_PAPER_NOT_FOUND');
  const result=await resolvePaper(item,p,item.title.toLowerCase().match(/[a-z]{4,}/g)??[],before);
  if(!result.text)throw Error('STUDY_LITERATURE_UNAVAILABLE');
  return result;
}

const searches=new Map<string,{expires:number;result:Promise<Literature[]>}>();

export async function searchLiterature(query:string,signal?:AbortSignal,before?:string,parse=readPdf,supplement:boolean|string=false,limit=2):Promise<Literature[]>{
  signal?.throwIfAborted();
  if(parse!==readPdf)return collectLiterature(query,signal,before,parse,supplement,limit);
  const key=JSON.stringify([query,before,supplement,limit]);
  let hit=searches.get(key);
  if(!hit||hit.expires<=Date.now()){
    // Cancel only the requesting wait, as another study can share this search.
    const result=collectLiterature(query,undefined,before,parse,supplement,limit);
    hit={expires:Date.now()+60000,result};
    if(searches.size>=32)searches.delete(searches.keys().next().value!);
    searches.set(key,hit);
    result.catch(()=>{if(searches.get(key)===hit)searches.delete(key);});
  }
  if(!signal)return hit.result;
  const stop=Promise.withResolvers<never>();
  const abort=()=>stop.reject(signal.reason);
  signal.addEventListener('abort',abort,{once:true});
  try{return await Promise.race([hit.result,stop.promise]);}
  finally{signal.removeEventListener('abort',abort);}
}

async function collectLiterature(query:string,signal:AbortSignal|undefined,before:string|undefined,parse:typeof readPdf,supplement:boolean|string,limit:number):Promise<Literature[]>{
  let answered=false;
  const until=before?new Date(Date.parse(before)-86400000).toISOString().slice(0,10):undefined;
  async function read(endpoint:string,params:Record<string,string>){
    const timeout=AbortSignal.timeout(18000);
    const response=await fetch(endpoint+'?'+new URLSearchParams(params),{
      signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',
      headers:{'User-Agent':'AlphaZonai (https://github.com/zhengui666/AlphaZonai)'},
    });
    if(!response.ok)throw Error('STUDY_LITERATURE_UNAVAILABLE');
    const data=await response.json();
    answered=true;
    return data;
  }
  const terms=query.toLowerCase().match(/[a-z0-9]+/g)??[];
  const stocks=terms.some(t=>['equity','equities','stocks','stock','cap'].includes(t));
  const market=/\b(equities|equity (markets?|returns?|investors?|trading|prices?|premium)|stocks?|market making|flash (events?|crashes?)|trading|intraday|bid.ask|price discovery|market liquidity|market volatility)\b/i;
  function select(items:Literature[],includeEmpty=false,cap=limit){
    const score=(item:Literature)=>terms.reduce((n,term)=>n+Number(item.title.toLowerCase().includes(term))*3+
      Number(item.text.toLowerCase().includes(term)),0);
    return items.filter(x=>x.title&&(includeEmpty||x.text.length>=200)&&(!before||x.published<before)&&score(x)&&
      (x.kind!=='report'||market.test(x.title)||(!stocks&&terms.some(t=>x.title.toLowerCase().includes(t)))))
      .sort((a,b)=>Number(!!b.fullTextUrl)-Number(!!a.fullTextUrl)||score(b)-score(a)).slice(0,cap);
  }
  async function crossref(){
    const filter='type:journal-article'+(until?',until-pub-date:'+until:'');
    const data=await read('https://api.crossref.org/works',{'query.title':query,filter,rows:'20',select:'title,abstract,DOI,published,link,resource,author'});
    const records=new Map<string,Paper>();
    const items:Literature[]=[];
    for(const p of data.message.items as Paper[]){
      if(!p.title?.[0]||!p.published?.['date-parts']?.[0]||!p.DOI)continue;
      const item=paperRecord(p,clean);
      records.set(item.url,p);
      items.push(item);
    }
    const selected=select(items.sort((a,b)=>Number(!!b.text)-Number(!!a.text)),true);
    const budget=AbortSignal.timeout(12000);
    const stop=signal?AbortSignal.any([signal,budget]):budget;
    const results=await Promise.all(selected.map(x=>resolvePaper(x,records.get(x.url)!,terms,before,stop).catch(()=>x)));
    return select(results);
  }
  async function pdf(item:Literature,url:string){
    const result=await parse(url,signal);
    if(!result)return item;
    const text=passages(result.text,terms);
    return text.length>=200?{...item,text,format:'pdf' as const,fullTextUrl:url,pdf:{url,pages:result.pages}}:item;
  }
  async function openPapers(){
    const filter='is_oa:true,has_abstract:true,type:article'+(until?',to_publication_date:'+until:'');
    const data=await read('https://api.openalex.org/works',{filter:filter+',title.search:'+query.replace(/[^a-zA-Z0-9 ]/g,' '),per_page:'10',
      select:'title,doi,open_access,best_oa_location,publication_date,abstract_inverted_index'});
    type Work={title:string;doi?:string;best_oa_location?:{pdf_url?:string};open_access:{oa_url:string|null};publication_date:string;abstract_inverted_index:Record<string,number[]>};
    const links=new Map<string,string>();
    const papers=select(data.results.flatMap((work:Work)=>{
      const url=work.open_access.oa_url;
      if(!url?.startsWith('https://')||!work.abstract_inverted_index||!work.publication_date)return [];
      const link=work.best_oa_location?.pdf_url;
      if(link?.startsWith('https://'))links.set(url,link);
      const words:string[]=[];
      for(const [word,positions] of Object.entries(work.abstract_inverted_index))
        for(const i of positions)words[i]=word;
      return [{kind:'paper',source:'OpenAlex',format:'abstract',doi:work.doi?.replace('https://doi.org/',''),title:work.title,url,published:work.publication_date,text:clean(words.join(' ')).slice(0,3000)}];
    }));
    const results=await Promise.all(papers.map(p=>{
      const link=links.get(p.url);
      const id=arxivId(link??p.url)??arxivId(p.url);
      if(id)return arxivCopy(id,terms,before,signal);
      return link?pdf(p,link):p;
    }));
    return results.filter((p):p is Literature=>!!p);
  }
  async function papers(){
    const [journal,open,preprints]=await Promise.all([crossref().catch(()=>[]),openPapers().catch(()=>[]),
      arxivPapers(query,before,signal).catch(()=>[])]);
    const candidates=[...preprints.slice(0,1),...journal,...open,...preprints.slice(1)].sort((a,b)=>Number(!!b.fullTextUrl)-Number(!!a.fullTextUrl));
    return candidates.filter((x,i)=>candidates.findIndex(y=>(x.arxivId&&x.arxivId===y.arxivId)||(x.doi&&x.doi.toLowerCase()===y.doi?.toLowerCase())||y.title.toLowerCase()===x.title.toLowerCase())===i).slice(0,limit);
  }
  async function institutionalPdfs(){
    const links=await reportPdfs(query,before,signal);
    const docs=await Promise.all(links.map(d=>pdf({...d,kind:'report',source:'New York Fed',text:''},d.url)));
    return docs.filter(d=>d.pdf);
  }
  async function reports(){
    const search=terms.find(t=>/^(intraday|momentum|volatility|liquidity|spread|trading|reversal|execution|turnover|returns)$/.test(t))??(stocks?'liquidity':query);
    const load=async(search:string)=>{
      const posts:Post[]=await read(fed+'wp-json/wp/v2/posts',{search,per_page:'20',_fields:'title,content,link,date',
        ...(before?{before:before+'T00:00:00'}:{})});
      return select(posts.filter(p=>p.link.startsWith(fed)).map(p=>({kind:'report',source:'New York Fed',format:'html',title:clean(p.title.rendered),
        url:p.link,text:clean(p.content.rendered).slice(0,4500),published:p.date.slice(0,10)})),false,2);
    };
    const results=await load(stocks?search+' stock':search);
    return results.length?results:load('equity returns');
  }
  try{
    const [p,articles,files]=await Promise.all([papers(),reports().catch(()=>[]),institutionalPdfs()]);
    signal?.throwIfAborted();
    const reportsFound=[...articles.slice(0,1),...files,...articles.slice(1)].slice(0,2);
    const found=[...p,...reportsFound];
    if(!supplement&&p.length)return found;
    if(supplement){
      // Match the diagnosed issue and the public research context separately.
      const topic=typeof supplement==='string'?supplement.split(' '):terms.filter(t=>!['stock','stocks','equity','market'].includes(t));
      const context=terms.filter(t=>!topic.includes(t)&&t.length>2&&!['the','and','for','with','from','market'].includes(t));
      const related=found.filter(doc=>{
        const words=new Set((doc.title+' '+doc.text).toLowerCase().match(/[a-z0-9]+/g));
        const has=(term:string)=>words.has(term)||words.has(term.replace(/s$/,''))||words.has(term+'s');
        return topic.some(has)&&(!context.length||context.some(has));
      });
      if(related.length||answered||found.length)return related;
    }
  }catch{signal?.throwIfAborted();}
  throw Error('STUDY_LITERATURE_UNAVAILABLE');
}

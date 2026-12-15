export type Literature={kind:'paper'|'report';title:string;url:string;text:string;published:string};
const fed='https://libertystreeteconomics.newyorkfed.org/';
function clean(html:string){
  return html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]+>/g,' ')
    .replace(/&#(\d{1,6});/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&amp;/g,'&')
    .replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim();
}
type Paper={title:string[];abstract:string;DOI:string;published:{'date-parts':number[][]}};
type Post={title:{rendered:string};content:{rendered:string};link:string;date:string};

export async function searchLiterature(query:string,signal?:AbortSignal,before?:string):Promise<Literature[]>{
  const until=before?new Date(Date.parse(before)-86400000).toISOString().slice(0,10):undefined;
  async function read(endpoint:string,params:Record<string,string>){
    const timeout=AbortSignal.timeout(18000);
    const response=await fetch(endpoint+'?'+new URLSearchParams(params),{
      signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',
      headers:{'User-Agent':'AlphaZonai (https://github.com/zhengui666/AlphaZonai)'},
    });
    if(!response.ok)throw Error('STUDY_LITERATURE_UNAVAILABLE');
    return response.json();
  }
  const terms=query.toLowerCase().match(/[a-z0-9]+/g)??[];
  const stocks=terms.some(t=>['equity','equities','stocks','stock','cap'].includes(t));
  const market=/\b(equities|equity (markets?|returns?|investors?|trading|prices?|premium)|stocks?|market making|flash (events?|crashes?)|trading|intraday|bid.ask|price discovery|market liquidity|market volatility)\b/i;
  function select(items:Literature[]){
    const score=(item:Literature)=>terms.reduce((n,term)=>n+Number(item.title.toLowerCase().includes(term))*3+
      Number(item.text.toLowerCase().includes(term)),0);
    return items.filter(x=>x.title&&x.text.length>=200&&(!before||x.published<before)&&score(x)&&
      (x.kind!=='report'||market.test(x.title)||(!stocks&&terms.some(t=>x.title.toLowerCase().includes(t)))))
      .sort((a,b)=>score(b)-score(a)).slice(0,2);
  }
  async function crossref(){
    const filter='has-abstract:true,type:journal-article'+(until?',until-pub-date:'+until:'');
    const data=await read('https://api.crossref.org/works',{'query.title':query,filter,rows:'12',select:'title,abstract,DOI,published'});
    return select(data.message.items.map((p:Paper)=>{
      const [year,month,day]=p.published['date-parts'][0];
      const published=new Date(Date.UTC(year,(month??12)-(day?1:0),day??0)).toISOString().slice(0,10);
      return {kind:'paper',title:clean(p.title[0]),url:'https://doi.org/'+p.DOI,text:clean(p.abstract).slice(0,3000),published};
    }));
  }
  async function papers(){
    const results=await crossref().catch(()=>[]);
    if(results.length)return results;
    const filter='is_oa:true,has_abstract:true,type:article'+(until?',to_publication_date:'+until:'');
    const data=await read('https://api.openalex.org/works',{filter:filter+',title.search:'+query.replace(/[^a-zA-Z0-9 ]/g,' '),per_page:'10',
      select:'title,open_access,publication_date,abstract_inverted_index'});
    type Work={title:string;open_access:{oa_url:string|null};publication_date:string;abstract_inverted_index:Record<string,number[]>};
    return select(data.results.flatMap((work:Work)=>{
      const url=work.open_access.oa_url;
      if(!url?.startsWith('https://')||!work.abstract_inverted_index||!work.publication_date)return [];
      const words:string[]=[];
      for(const [word,positions] of Object.entries(work.abstract_inverted_index))
        for(const i of positions)words[i]=word;
      return [{kind:'paper',title:work.title,url,published:work.publication_date,text:clean(words.join(' ')).slice(0,3000)}];
    }));
  }
  async function reports(){
    const search=terms.find(t=>/^(intraday|momentum|volatility|liquidity|spread|trading|reversal|execution|turnover|returns)$/.test(t))??(stocks?'liquidity':query);
    const load=async(search:string)=>{
      const posts:Post[]=await read(fed+'wp-json/wp/v2/posts',{search,per_page:'20',_fields:'title,content,link,date',
        ...(before?{before:before+'T00:00:00'}:{})});
      return select(posts.filter(p=>p.link.startsWith(fed)).map(p=>({kind:'report',title:clean(p.title.rendered),
        url:p.link,text:clean(p.content.rendered).slice(0,4500),published:p.date.slice(0,10)})));
    };
    const results=await load(stocks?search+' stock':search);
    return results.length?results:load('equity returns');
  }
  try{
    const [p,r]=await Promise.all([papers(),reports()]);
    if(p.length&&r.length)return [...p,...r];
  }catch{signal?.throwIfAborted();}
  throw Error('STUDY_LITERATURE_UNAVAILABLE');
}

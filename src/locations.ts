type Place={is_oa?:boolean;pdf_url?:string;landing_page_url?:string;source?:{type:string}};
type Work={authorships?:{author?:{display_name?:string}}[];doi?:string;title:string;publication_date?:string;locations:Place[]};
type Access={doi:string;published_date?:string;oa_locations:{url_for_pdf?:string;url_for_landing_page?:string;oa_date?:string}[]};

const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
const doiKey=(s:string)=>s.toLowerCase().replace(/^https?:\/\/(?:dx\.)?doi\.org\//,'');

export async function locations(doi:string,title:string,before?:string,signal?:AbortSignal,family?:string){
  const key=doiKey(doi),name=normalize(title);
  const timeout=AbortSignal.timeout(5500);
  const stop=signal?AbortSignal.any([signal,timeout]):timeout;
  async function read<T>(url:string){
    try{
      const response=await fetch(url,{signal:stop,redirect:'error'});
      if(response.ok)return await response.json() as T;
    }catch{signal?.throwIfAborted();}
  }
  const base='https://api.openalex.org/works';
  const select='doi,title,publication_date,locations,authorships';
  const query=new URLSearchParams({select,'per_page':'8',filter:'is_oa:true,title.search:"'+title.replace(/[^\p{L}\p{N} ]/gu,' ')+'"'});
  const email=process.env.ALPHA_UNPAYWALL_EMAIL?.trim();
  const id=encodeURIComponent(key).replace('%2F','/');
  const [work,related,access]=await Promise.all([
    key&&read<Work>(base+'/https://doi.org/'+id+'?select='+select),
    name&&read<{results:Work[]}>(base+'?'+query),
    key&&email&&read<Access>('https://api.unpaywall.org/v2/'+id+'?email='+encodeURIComponent(email)),
  ]);
  signal?.throwIfAborted();
  const pdf=new Map<string,string>(),html=new Map<string,string>();
  function add(map:Map<string,string>,raw:string|undefined,source:string){
    if(!raw)return;
    const url=URL.parse(raw);
    if(!url||url.username||url.password||!['http:','https:'].includes(url.protocol))return;
    url.protocol='https:';
    if(url.hostname==='doi.org'&&doiKey(url.href)!==key)return;
    if(/(^|\.)arxiv\.org$/.test(url.hostname)){
      source='arXiv';
      if(url.pathname.startsWith('/abs/'))pdf.set('https://arxiv.org/pdf/'+url.pathname.slice(5),source);
    }else if(/(^|\.)ssrn\.com$/.test(url.hostname))source='SSRN';
    if(!map.has(url.href))map.set(url.href,source);
  }
  const ssrn=key.match(/^10\.2139\/ssrn\.(\d+)$/);
  if(ssrn)add(html,'https://papers.ssrn.com/sol3/papers.cfm?abstract_id='+ssrn[1],'SSRN');
  const eligible=(date?:string)=>!before||!!date&&date<before;
  for(const item of [work,...(related&&related.results||[])]){
    if(!item||!eligible(item.publication_date))continue;
    const exact=!!key&&doiKey(item.doi??'')===key;
    if(!exact&&(!name||!item.title||normalize(item.title)!==name))continue;
    if(item===work&&!exact)continue;
    if(!exact&&family&&!item.authorships?.some(a=>normalize(a.author?.display_name??'').endsWith(normalize(family))))continue;
    for(const loc of item.locations??[]){
      const repository=loc.source?.type==='repository';
      const host=URL.parse(loc.landing_page_url??'')?.hostname??'';
      if(!loc.is_oa||(!exact&&!repository&&!/(^|\.)(ssrn\.com|arxiv\.org)$/.test(host)))continue;
      const source=repository?'OpenAlex repository':'OpenAlex';
      add(pdf,loc.pdf_url,source);
      add(html,loc.landing_page_url,source);
    }
  }
  if(access&&doiKey(access.doi??'')===key&&eligible(access.published_date)){
    for(const loc of access.oa_locations??[]){
      if(before&&loc.oa_date&&loc.oa_date>=before)continue;
      add(pdf,loc.url_for_pdf,'Unpaywall');
      add(html,loc.url_for_landing_page,'Unpaywall');
    }
  }
  for(const url of pdf.keys())html.delete(url);
  return [...pdf,...html].map(([url,source])=>({url,source}));
}

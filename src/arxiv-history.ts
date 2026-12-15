type Version={id:string;updated:string;published:string;title:string;text:string};
const cache=new Map<string,{expires:number;page:Promise<string>}>();

function page(id:string){
  const hit=cache.get(id);
  if(hit&&hit.expires>Date.now())return hit.page;
  const pending=fetch('https://arxiv.org/abs/'+id,{signal:AbortSignal.timeout(6000),redirect:'error'})
    .then(r=>r.ok?r.text():'').catch(()=>'');
  if(cache.size>=48)cache.delete(cache.keys().next().value!);
  cache.set(id,{expires:Date.now()+3600000,page:pending});
  void pending.then(html=>{if(!html)cache.delete(id);});
  return pending;
}
function meta(html:string,key:string){
  const value=html.match(new RegExp('name="citation_'+key+'" content="([^"]*)"'))?.[1]??'';
  return value.replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>')
    .replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
}
export async function historicalArxiv(id:string,before:string,signal?:AbortSignal):Promise<Version|undefined>{
  signal?.throwIfAborted();
  const base=id.replace(/v\d+$/,'');
  if(!/^(?:\d{4}\.\d{4,5}|[a-zA-Z][\w.-]*\/\d{7})$/.test(base))return;
  const latest=await page(base);
  signal?.throwIfAborted();
  const history=latest.split('class="submission-history">')[1]?.split('</div>')[0]??'';
  let published='',updated='',version='';
  for(const [,v,stamp] of history.matchAll(/\[(v\d+)\](?:<\/a>)?<\/strong>\s*([^<]+? UTC)/g)){
    const time=Date.parse(stamp);
    if(!Number.isFinite(time))return;
    const date=new Date(time).toISOString().slice(0,10);
    if(date>=before)break;
    if(v==='v1')published=date;
    updated=date;
    version=v;
  }
  if(!published)return;
  const current='<strong>['+version+']</strong>';
  const html=history.includes(current)?latest:await page(base+version);
  signal?.throwIfAborted();
  if(!html.includes(current)||meta(html,'arxiv_id')!==base)return;
  const title=meta(html,'title'),text=meta(html,'abstract');
  if(title&&text)return {id:base+version,published,updated,title,text};
}

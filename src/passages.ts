// Keep page references and a bounded context even for long working papers.
export function passages(text:string,terms:string[],paginated=true){
  const chunks=paginated?text.split('\f'):text.match(/[\s\S]{1,2400}/g)??[];
  const pages=chunks.map((raw,index)=>{
    const body=raw.replace(/(\p{Ll})-\s*\n(\p{Ll})/gu,'$1$2').replace(/\s+/g,' ').trim();
    const lower=body.toLowerCase();
    const heading=/\b(?:empirical results|transaction costs|methodology|robustness|conclusions?|data and methods)\b/i.exec(body);
    const score=terms.reduce((n,t)=>n+Number(lower.includes(t)),0)+(heading?3:0);
    return {page:index+1,body,score,offset:heading?.index??0};
  }).filter(p=>p.body.length>=160&&!/^(?:\d+\s+)?(?:references|bibliography)\b/i.test(p.body));
  if(!pages.length)return '';
  const selected=[pages[0],...pages.slice(1).sort((a,b)=>b.score-a.score).slice(0,3)];
  return selected.sort((a,b)=>a.page-b.page).map(({page,body,offset})=>{
    const start=Math.max(0,Math.min(offset-150,body.length-1800));
    return (paginated?'[p. '+page+'] ':'')+body.slice(start,start+1800);
  }).join('\n\n');
}

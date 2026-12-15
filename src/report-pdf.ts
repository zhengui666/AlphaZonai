type Report={title:string;publication_date:string;locations:{pdf_url:string|null}[]};

export async function reportPdfs(query:string,before?:string,signal?:AbortSignal){
  const terms=query.toLowerCase().match(/[a-z]{4,}/g)??[];
  if(!terms.length)return [];
  // New York Fed Economic Policy Review and New York Fed eBooks.
  const filter='primary_location.source.id:S2764452022|S4306470628,title.search:'+terms.join('|')+
    (before?',to_publication_date:'+before:'');
  const params=new URLSearchParams({filter,select:'title,publication_date,locations',per_page:'20'});
  const timeout=AbortSignal.timeout(6000);
  try{
    const response=await fetch('https://api.openalex.org/works?'+params,{
      signal:signal?AbortSignal.any([signal,timeout]):timeout,redirect:'error',
    });
    if(!response.ok)return [];
    const {results}:{results:Report[]}=await response.json();
    return results.flatMap(({title,publication_date:published,locations})=>{
      const url=locations.find(l=>l.pdf_url?.startsWith('https://www.newyorkfed.org/medialibrary/media/research/'))?.pdf_url;
      if(!url||!published||!terms.some(t=>title.toLowerCase().includes(t)))return [];
      // OpenAlex can date an earlier working paper instead of the linked issue.
      const issue=url.match(/\/epr\/(\d{2})v\d+n\d+\/(\d{2})(\d{2})/);
      if(issue&&issue[1]===issue[2]){
        const year=Number(issue[1])+(Number(issue[1])>80?1900:2000);
        const end=new Date(Date.UTC(year,Number(issue[3]),0)).toISOString().slice(0,10);
        if(end>published)published=end;
      }
      if(before&&published>=before)return [];
      return [{title,url,published}];
    }).slice(0,2);
  }catch{signal?.throwIfAborted();return [];}
}

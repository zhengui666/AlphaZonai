import {factorInputs,type EvaluationMode,type FactorInputs} from './method.ts';
import {barColumns,isEvaluationMode} from './research-context.ts';
import {manifestOrigin} from './factor-discovery.ts';
import {arxivEndpoint,searchArxiv} from './arxiv.ts';
import {readPublicBody} from './public-fetch.ts';
import type {Publication} from './publication.ts';

type CatalogSource={data_cls?:string;identifiers?:readonly unknown[]};
export type PublicResearchContext={
  direction?:string;featureColumns?:readonly string[];dataSource?:CatalogSource;data?:CatalogSource;
  instruments?:number|readonly unknown[];barSpec?:string;horizon?:number;targetField?:string;
  decisionIntervalSeconds?:number;evaluationMode?:EvaluationMode;
};
export type PublicFinding={
  status:'source'|'unavailable';url:string;citation:string;name:string;reason:string;version?:string;empty?:true;
  mechanism?:string;requiredInputs?:string[];originalMarket?:string;originalHorizon?:string;adaptation?:string;
  publication?:Publication;
  definition?:{id?:string;formula:string;code:string;evaluationMode:EvaluationMode;inputs:FactorInputs;hypothesis?:string};
  manifestOrigin?:ReturnType<typeof manifestOrigin>;
};
export const publicProviders=['github','arxiv','crossref'] as const;
export type PublicProvider=typeof publicProviders[number];
export type WebSearch={generation:number;query:string;provider?:PublicProvider;gap?:string;urls:string[];found:number;error?:string};
export type ResearchSearch=WebSearch&{candidateId:string;sources:Pick<PublicFinding,'name'|'url'|'citation'|'version'|'mechanism'|'requiredInputs'>[]};

const github='https://api.github.com',crossref='https://api.crossref.org/works';
const stop=new Set('a an at the find test whether with for and how can this that research evidence alternative comparator repeated mechanism than from forecast predicting predict using uses does explain hypothesis reference signals strategy factor search any different'.split(' '));
const themes:[RegExp,string][]=[
  [/order[ -]?flow imbalance|\bofi\b|订单流(?:不平衡|失衡)/i,'order flow imbalance'],
  [/order[ -]?book imbalance|queue imbalance|盘口(?:不平衡|失衡)|订单簿(?:不平衡|失衡)/i,'order book imbalance'],
  [/bid[ -]ask bounce|买卖价差反弹/i,'bid ask bounce'],[/order[ -]?flow|订单流/i,'order flow'],
  [/momentum|动量/i,'price momentum'],[/reversal|(?:价格)?反转/i,'price reversal'],
  [/volatility|波动率/i,'volatility'],[/liquidity|流动性/i,'market liquidity'],
  [/microprice|micro-price|微价格/i,'microprice'],[/funding rate|资金费率/i,'funding rate'],
];
const markets:[RegExp,string][]=[
  [/crypto|bitcoin|ethereum|binance|hyperliquid|coinbase|bybit|deribit|okx|usdt|usdc|\b(?:btc|eth)\b|加密货币|比特币/i,'cryptocurrency'],
  [/equit(?:y|ies)|\bstocks?\b|nasdaq|nyse|xnas|xnys|股票/i,'equities'],
  [/\bfutures\b|\bfuture contracts?\b|\b(?:cme|cbot|nymex)\b|期货/i,'futures'],[/forex|foreign exchange|\bfx\b|外汇/i,'foreign exchange'],
];
const clean=(v:unknown,n=300)=>typeof v==='string'?v.replace(/\s+/g,' ').trim().slice(0,n):'';
const terms=(s:string)=>(s.toLowerCase().match(/[\p{L}\p{N}]+/gu)??[]).filter(word=>word.length>1&&!stop.has(word));
const fieldNames=(c:PublicResearchContext)=>c.featureColumns??(c.barSpec?barColumns:[]);
function market(s:string){return markets.filter(([pattern])=>pattern.test(s)).map(([,name])=>name).join(' / ');}
function marketInputs(c:PublicResearchContext){
  const data=c.dataSource??c.data,fields=fieldNames(c);
  const venue=[...(data?.identifiers??c.data?.identifiers??[]),...(Array.isArray(c.instruments)?c.instruments:[])].filter(v=>typeof v==='string').join(' ');
  const kind=data?.data_cls?.split(/[:.]/).at(-1);
  const book=kind?.includes('Book')||kind==='QuoteTick'||fields.some(f=>/^(bid|ask)[_A-Z]/.test(f));
  const series=book?'order book':kind==='TradeTick'?'trade ticks':c.barSpec||kind==='Bar'||fields.includes('close')?'price bars':kind;
  return {market:market(venue)||market(c.direction??''),series,topic:book?'order book imbalance':kind==='TradeTick'?'trade imbalance':'asset pricing factors'};
}

function topic(c:PublicResearchContext,gap?:string){return clean(gap,160)||clean(c.direction,160)||marketInputs(c).topic;}
function repositoryTerms(s:string){
  const matches=themes.flatMap(([pattern,text])=>{const match=pattern.exec(s);return match?[{text,at:match.index}]:[];});
  return matches.sort((a,b)=>a.at-b.at)[0]?.text??(terms(s).slice(0,4).join(' ')||'asset pricing factors');
}
export function publicResearchQuery(c:PublicResearchContext,gap?:string){
  const subject=topic(c,gap),alias=repositoryTerms(subject),inputs=marketInputs(c);
  // Avoid weighting "bid" four times when the catalog exposes bid_size, bid_price and several book levels.
  const fields=[...new Set(fieldNames(c).slice(0,8).flatMap(f=>terms(f.replace(/([a-z])([A-Z])/g,'$1 $2'))))];
  return [subject,...(/[\u3400-\u9fff]/.test(subject)&&!subject.includes(alias)?[alias]:[]),inputs.market,inputs.series,
    fields.slice(0,10).join(' '),c.horizon?`${c.horizon}-minute forward returns`:'asset returns'].filter(Boolean).join(' ');
}

function arxivQuery(c:PublicResearchContext,subject:string){
  // arXiv uses Boolean field queries. Keep the mechanism central and let any of
  // the native inputs, market or horizon establish context for a transferable paper.
  const phrase=(s:string)=>s.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0,8).join(' ').slice(0,100)??'';
  const mechanism=repositoryTerms(subject);
  const focus=themes.some(([,alias])=>alias===mechanism)?[`all:"${phrase(mechanism)}"`]:
    terms(mechanism).map(word=>`all:"${phrase(word)}"`);
  const {market,series}=marketInputs(c);
  const fields=fieldNames(c).slice(0,6).map(field=>field.replace(/([a-z])([A-Z])/g,'$1 $2'));
  const mainWords=new Set(terms(mechanism));
  const details=terms(subject).filter(word=>!mainWords.has(word)).slice(0,4);
  const hints=[...market.split(' / '),series,...fields,c.horizon&&c.horizon+' minute',...details].filter((s):s is string=>typeof s==='string');
  const context=[...new Set(hints.map(phrase).filter(Boolean))];
  return [focus.join(' AND '),context.length&&'('+context.map(s=>`all:"${s}"`).join(' OR ')+')'].filter(Boolean).join(' AND ');
}

function unavailable(url:string,name:string,reason:string):PublicFinding{
  return {status:'unavailable',url,name,citation:name,reason};
}
const errorMessage=(error:unknown)=>error instanceof Error?error.message:'Public source unavailable.';
async function read(url:string,signal:AbortSignal){
  const response=await fetch(url,{signal,redirect:'error',credentials:'omit',headers:{'User-Agent':'AlphaZonai (https://github.com/zhengui666/AlphaZonai)'}});
  return readPublicBody(response);
}
const json=async(url:string,signal:AbortSignal)=>JSON.parse(await read(url,signal));
function plain(text:string){
  return text.replace(/&amp;/gi,'&').replace(/&lt;/gi,'<').replace(/&gt;/gi,'>').replace(/<[^>]+>/g,' ')
    .replace(/&(?:nbsp|#160);/gi,' ').replace(/&quot;/gi,'"').replace(/\[([^\]]+)\]\([^)]+\)/g,'$1');
}
function sourceScope(text:string){
  const originalMarket=market(text);
  const declared=text.match(/\b(?:required (?:inputs?|fields?)|input fields?|inputs?)\s*(?:are\b|include\b|:|=)\s*([^.;\n]{1,180})/i)?.[1];
  const requiredInputs=declared?.split(/,\s*|\s+and\s+/).map(s=>s.replace(/[`*]/g,'').trim()).filter(Boolean);
  const originalHorizon=text.match(/(?:prediction|forecast|return)\s+horizons?\s*(?:of|:|=)\s*((?:\d+|one|five|ten)[ -](?:second|minute|hour|day|week|month)s?)/i)?.[1]??
    text.match(/\b(?:(?:next|subsequent)\s+(?:(?:\d+|one|five|ten)\s+)?(?:second|minute|hour|day|week|month)s?\b|(?:\d+[ -](?:second|minute|hour|day|week|month)|daily|weekly|monthly)(?:[ -]ahead|\s+(?:forward\s+)?returns?)\b)/i)?.[0];
  return {...(originalMarket&&{originalMarket}),...(originalHorizon&&{originalHorizon}),...(requiredInputs?.length&&{requiredInputs})};
}
function relevance(body:string,subject:string,query:string){
  const sourceWords=new Set(terms(body)),requested=new Set(terms(subject+' '+repositoryTerms(subject)));
  const matches=[...requested].filter(word=>sourceWords.has(word)||body.toLowerCase().includes(word)&&/[^\x00-\x7f]/.test(word));
  if(matches.length)return 'Matches '+matches.join(', ')+' in the research question.';
  const context=[...new Set(terms(query).filter(word=>!['asset','returns','minute','forward','price'].includes(word)&&sourceWords.has(word)))];
  return context.length?'Matches research context: '+context.slice(0,5).join(', ')+'.':'';
}

async function papers(c:PublicResearchContext,query:string,subject:string,signal:AbortSignal,exact=false){
  const url=new URL(crossref);
  url.search=new URLSearchParams({'query.bibliographic':query,...(!exact&&{'query.title':repositoryTerms(subject)}),rows:'5',select:'DOI,title,author,published,abstract,type'}).toString();
  const response=await json(url.href,signal),results:PublicFinding[]=[];
  for(const work of response.message.items){
    const title=plain(String(work?.title?.[0]??''));
    const doi=clean(work?.DOI),name=clean(title),abstract=plain(String(work?.abstract??'')).slice(0,4000);
    if(!/^10\.\d{4,9}\/[^\s<>"]+$/i.test(doi)||!name)continue;
    const reason=relevance(name+' '+abstract,subject,query);
    if(!reason&&!exact)continue;
    const authors=(Array.isArray(work.author)?work.author:[]).map((a:any)=>clean([a?.given,a?.family].filter(Boolean).join(' ')||a?.name));
    const date=work.published?.['date-parts']?.[0];
    const published=Array.isArray(date)&&date.length<=3&&date.every(Number.isInteger)?date.map(n=>String(n).padStart(2,'0')).join('-'):undefined;
    const author=clean(work.author?.[0]?.family??work.author?.[0]?.name),year=date?.[0];
    const citation=[author&&author+(work.author.length>1?' et al.':''),year&&String(year),name,'doi:'+doi].filter(Boolean).join('. ');
    const lead:PublicFinding={status:'source',name,url:'https://doi.org/'+doi.toLowerCase().split('/').map(encodeURIComponent).join('/'),citation,reason:reason||'Matched the supplied Crossref query.',
      publication:{provider:'crossref',doi:doi.toLowerCase(),title:clean(title,4096),authors,journal:work.type==='journal-article',...(published&&{published})},
      ...(abstract&&{mechanism:clean(abstract,800)}),...sourceScope(name+' '+abstract),...(market(name)&&{originalMarket:market(name)})};
    results.push(lead,...equations(abstract.replace(/\.\s+/g,'\n').replace(/\.$/,''),lead,c));
  }
  return results;
}

async function preprints(c:PublicResearchContext,query:string,subject:string,signal:AbortSignal,exact=false):Promise<PublicFinding[]>{
  const papers=await searchArxiv(exact?query:arxivQuery(c,subject),signal,exact);
  return papers.flatMap(({id,version,title,authors,published,abstract,doi,url})=>{
    const body=title+' '+abstract,reason=relevance(body,subject,query);
    if(!reason&&!exact)return [];
    const citation=[authors[0]&&authors[0]+(authors.length>1?' et al.':''),published.slice(0,10),title,'arXiv:'+id+(version??'')].filter(Boolean).join('. ');
    // The Atom feed supplies abstracts. Keep them as leads, including when
    // the summary mentions an equation without its full implementation.
    return [{status:'source',name:title,url,citation,version,reason:reason||'Matched the supplied arXiv query.',mechanism:clean(abstract,800),...sourceScope(body),
      ...(market(title)&&{originalMarket:market(title)}),
      publication:{provider:'arxiv',arxivId:id,title,authors,published,...(doi&&{doi})}}];
  });
}

function bestPassage(readme:string,subject:string){
  const wanted=new Set(terms(subject+' '+repositoryTerms(subject)));
  return readme.split(/\n\s*\n/).filter(s=>s.trim().length>38&&!s.startsWith('[![')&&!/^\s*```/.test(s))
    .map(s=>({s:clean(plain(s),650),score:[...new Set(terms(s))].filter(w=>wanted.has(w)).length}))
    .sort((a,b)=>b.score-a.score)[0]?.s;
}
function clock(c:PublicResearchContext){
  return [marketInputs(c).market,c.evaluationMode??'time_series',c.evaluationMode==='cross_sectional'&&c.decisionIntervalSeconds&&`${c.decisionIntervalSeconds}s decisions`,
    c.horizon&&`${c.horizon}-minute forward returns`].filter(Boolean).join(', ');
}

// Rebuild displayed arithmetic from column names and operators. A function call or missing operand is not an equation we can transcribe.
function rowExpression(text:string,columns:Map<string,string>){
  const ascii=text.replace(/[−–]/g,'-').replace(/[×·]/g,'*').replace(/÷/g,'/');
  const tokens=ascii.match(/[A-Za-z_]\w*|\d+(?:\.\d+)?|\S/g)??[],fields=new Set<string>(),parts:string[]=[];
  if(tokens.length>60||!/[+*/-]/.test(ascii))return;
  let depth=0,operand=true;
  for(const token of tokens){
    if(token==='('&&operand)depth++;
    else if(token===')'&&depth&&!operand)depth--;
    else if(/^[-+*/]$/.test(token)&&(!operand||/^[+-]$/.test(token)))operand=true;
    else{
      if(!operand)return;
      const field=columns.get(token.replace(/_/g,'').toLowerCase());
      if(field){parts.push(`df[${JSON.stringify(field)}]`);fields.add(field);}
      else if(/^\d+(?:\.\d+)?$/.test(token))parts.push(token);
      else return;
      operand=false;
      continue;
    }
    parts.push(token);
  }
  if(!depth&&!operand&&fields.size)return {code:'def factor(df):\n    return '+parts.join(' '),fields:[...fields]};
}
function equations(readme:string,base:PublicFinding,c:PublicResearchContext){
  const columns=fieldNames(c),fieldMap=new Map(columns.map(field=>[field.replace(/_/g,'').toLowerCase(),field]));
  const found:PublicFinding[]=[];
  for(const line of readme.split('\n')){
    const pair=line.match(/^\s*(?:[-*]\s+)?[\x60*]*([\w -]{2,45})(?:\([^)]*\))?[\x60*]*\s*[—–:]\s*\x60([^\x60]{3,160})\x60/) ??
      line.match(/^\s*(?:[-*]\s+)?[\x60$]*([\w -]{2,45}?)\s*=\s*([^=\x60$]{3,160}?)[\x60$]*\s*$/);
    if(!pair||!/imbalance|pressure|spread|momentum|return|factor|alpha|signal|microprice|liquidity|volatility|vwap/i.test(pair[1]))continue;
    const [,name,expression]=pair;
    const translated=rowExpression(expression,fieldMap);
    if(!translated)continue;
    const formula=name+' = '+expression,inputs={fields:translated.fields};
    if(found.some(f=>f.mechanism===formula))continue;
    found.push({...base,name:name.trim(),mechanism:formula,requiredInputs:inputs.fields,
      definition:{id:name.trim(),formula,code:translated.code,evaluationMode:c.evaluationMode??'time_series',inputs},
      reason:base.reason+' The equation uses the available fields '+inputs.fields.join(', ')+'.',
      adaptation:'Transcribed the displayed row-wise equation into pandas for '+clock(c)+'.'});
    if(found.length===3)break;
  }
  return found;
}

function manifestRows(raw:any,base:PublicFinding,c:PublicResearchContext){
  const factors=Array.isArray(raw)?raw:[...(Array.isArray(raw?.factors)?raw.factors:[]),
    ...(Array.isArray(raw?.factorLibrary?.selected)?raw.factorLibrary.selected:[])];
  const ids=raw?.input?.data?.identifiers??raw?.input?.dataSource?.identifiers;
  const archiveMarket=Array.isArray(ids)?market(ids.filter(v=>typeof v==='string').join(' ')):'';
  const archiveHorizon=Number.isSafeInteger(raw?.input?.horizon)&&raw.input.horizon>0?raw.input.horizon+' minutes':'';
  return factors.slice(0,32).flatMap((f,i):PublicFinding[]=>{
    const name=clean(f?.name??f?.id),formula=clean(f?.formula,4096);
    if(!name)return [];
    const mechanism=formula||clean(f.mechanism??f.hypothesis??f.description,800);
    const citation=clean(f.citation??f.source?.url??f.source);
    const originalMarket=clean(f.originalMarket??f.market??raw.originalMarket??raw.market)||archiveMarket;
    const declared=f.originalHorizon??f.horizon??raw.originalHorizon??raw.horizon;
    const originalHorizon=clean(declared)||(typeof declared==='number'?String(declared)+' (units unspecified)':archiveHorizon);
    const inputs=factorInputs.check(f.inputs)?f.inputs as FactorInputs:undefined;
    const required=inputs?.fields??(Array.isArray(f.requiredInputs)?f.requiredInputs:Array.isArray(f.inputs)?f.inputs:[]);
    const requiredInputs=required.filter((field:unknown)=>typeof field==='string'&&field.length);
    const explicit=clean(f.adaptation)||(f.adapted||f.implementation==='adaptation'?'The source describes this implementation as adapted.':'');
    const runMarket=marketInputs(c).market;
    const changedMarket=originalMarket&&runMarket&&market(originalMarket)!==runMarket;
    const minutes=originalHorizon.match(/^(\d+)[ -]?(?:min(?:ute)?s?|m)(?: forward returns?)?$/i)?.[1];
    const changedHorizon=originalHorizon&&c.horizon&&Number(minutes)!==c.horizon;
    const adaptation=explicit||((changedMarket||changedHorizon)?'Applied the published definition to '+clock({...c,evaluationMode:f.evaluationMode??c.evaluationMode})+'.':'');
    return [{...base,name,manifestOrigin:manifestOrigin(raw,f),...(mechanism&&{mechanism}),...(citation&&{citation:base.citation+' · '+citation}),
      ...(originalMarket&&{originalMarket}),...(originalHorizon&&{originalHorizon}),...(requiredInputs.length&&{requiredInputs}),...(adaptation&&{adaptation}),
      ...(formula&&typeof f.code==='string'&&f.code.trim()&&inputs&&isEvaluationMode(f.evaluationMode)&&{definition:{
        id:clean(f.id)||'factors['+i+']',formula,code:f.code,inputs,evaluationMode:f.evaluationMode,...(clean(f.hypothesis)&&{hypothesis:clean(f.hypothesis,1500)})}})}];
  });
}
async function repository(repo:any,c:PublicResearchContext,subject:string,query:string,signal:AbortSignal){
  const full=repo.full_name,home='https://github.com/'+full,api=github+'/repos/'+full;
  const description=clean(repo.description,650),reason=relevance(full+' '+description,subject,query);
  const base:PublicFinding={status:'source',name:full,url:home,citation:full,reason:reason||'GitHub repository search matched '+repositoryTerms(subject)+'.',
    ...(description&&{mechanism:description}),...sourceScope(description)};
  try{
    const commits=await json(api+'/commits?per_page=1',signal);
    const ref=commits[0]?.sha;
    if(typeof ref!=='string'||!/^[\da-f]{7,64}$/i.test(ref))throw Error('Repository has no published revision.');
    base.version=ref;base.citation=full+' @ '+ref;
    const {tree}=await json(api+'/git/trees/'+ref+'?recursive=1',signal);
    const files=tree.filter((entry:any)=>entry?.type==='blob'&&entry.mode!=='120000'&&typeof entry.path==='string');
    const readme=files.find((f:any)=>/^readme(?:\.md|\.rst|\.txt)?$/i.test(f.path));
    const manifest=files.find((f:any)=>/(?:^|\/)(?:[\w-]*(?:factors?|alphas?)[\w-]*|manifest)\.json$/i.test(f.path));
    const selected=[manifest,readme].filter(Boolean);
    if(!selected.length)return [base];
    const results=await Promise.all(selected.map(async file=>{
      const path=file.path.split('/').map(encodeURIComponent).join('/'),url=home+'/blob/'+ref+'/'+path;
      const source={...base,url,citation:base.citation+' · '+file.path};
      try{
        const body=await read('https://raw.githubusercontent.com/'+full+'/'+ref+'/'+path,signal);
        if(file===manifest){
          const rows=manifestRows(JSON.parse(body),source,c);
          return rows.length?rows:[{...unavailable(url,file.path,'No published factor definitions in this JSON file.'),empty:true as const}];
        }
        const passage=bestPassage(body,subject)??description;
        const lead={...source,...(passage&&{mechanism:passage}),...sourceScope(passage??'')};
        return [lead,...equations(body,lead,c)];
      }catch(error){return [unavailable(url,file.path,errorMessage(error))];}
    }));
    return results.flat();
  }catch(error){return [base,unavailable(home+'/commits',full,errorMessage(error))];}
}
async function repositories(c:PublicResearchContext,query:string,subject:string,gap:string|undefined,signal:AbortSignal,exact=false){
  const words=repositoryTerms(subject);
  const distinguishing=gap&&words===repositoryTerms(topic(c))?terms(gap).find(w=>!terms(topic(c)+' '+words).includes(w)):undefined;
  const search=exact?query:[words,distinguishing,'in:name,description'].filter(Boolean).join(' ');
  const url=new URL(github+'/search/repositories');
  url.search=new URLSearchParams({q:search,per_page:'2'}).toString();
  const {items}=await json(url.href,signal);
  const repos=items.slice(0,2).filter((r:any)=>/^[\w-]+\/[\w.-]+$/.test(r?.full_name)&&!r.full_name.split('/').some((p:string)=>p==='.'||p==='..'));
  return (await Promise.all(repos.map((repo:any)=>repository(repo,c,subject,query,signal)))).flat();
}
export async function searchPublicResearch(c:PublicResearchContext,gap?:string,signal?:AbortSignal):Promise<{query:string;findings:PublicFinding[]}>{
  signal?.throwIfAborted();
  const deadline=AbortSignal.timeout(8500),request=signal?AbortSignal.any([signal,deadline]):deadline;
  const query=publicResearchQuery(c,gap),subject=topic(c,gap);
  const collect=async(name:string,endpoint:string,search:Promise<PublicFinding[]>)=>{
    try{const hits=await search;return hits.length?hits:[{...unavailable(endpoint,name,'No relevant public sources found for this query.'),empty:true as const}];}
    catch(error){signal?.throwIfAborted();return [unavailable(endpoint,name,errorMessage(error))];}
  };
  const results=await Promise.all([collect('Crossref',crossref,papers(c,query,subject,request)),
    collect('GitHub',github+'/search/repositories',repositories(c,query,subject,gap,request)),
    collect('arXiv',arxivEndpoint,preprints(c,query,subject,request))]);
  signal?.throwIfAborted();
  const unique=new Map<string,PublicFinding>();
  for(const hit of results.flat()){
    const name=hit.definition?.id??(hit.publication?'':hit.name);
    unique.set(JSON.stringify([hit.url,name,hit.publication&&hit.definition?.formula]),hit);
  }
  return {query,findings:[...unique.values()]};
}

// The requesting agent supplies provider-native syntax; the transport never derives or truncates it.
export async function searchExactPublicResearch(c:PublicResearchContext,provider:PublicProvider,query:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  const deadline=AbortSignal.timeout(8500), request=signal?AbortSignal.any([signal,deadline]):deadline;
  const endpoint=provider==='github'?github+'/search/repositories':provider==='arxiv'?arxivEndpoint:crossref;
  try{
    return await (provider==='github'?repositories(c,query,query,undefined,request,true):
      provider==='arxiv'?preprints(c,query,query,request,true):papers(c,query,query,request,true));
  }catch(error){
    signal?.throwIfAborted();
    return [unavailable(endpoint,provider,errorMessage(error))];
  }
}

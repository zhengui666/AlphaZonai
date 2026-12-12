import {copyJson} from '@earendil-works/chord/json';
import {createHash} from 'node:crypto';
import {defineDoc,defineDocFamily,defineTool,type ConversationId,type Tx} from '@earendil-works/pi-durable';
import {obj,oneOf,str} from '@earendil-works/pi-schema';
import {editRun} from './run-state.ts';
import {independentSources} from './factor-discovery.ts';
import {searchLocalFactors} from './local-factor-search.ts';
import {searchExactPublicResearch,publicProviders,type PublicFinding,type PublicProvider,type PublicResearchContext,type WebSearch} from './public-research.ts';
export {freezeLocalFactors,visibleFactors} from './local-factor-search.ts';

type Source={id:string;title:string;url?:string};
type SearchOwner={runId:string;generation:number;candidateId?:string;confirmationStartNs?:string};
export type PublicSearchEntry={record:WebSearch;findings:PublicFinding[]};
const State=defineDoc<{owner?:SearchOwner;seen:Record<string,Source>;queries:Record<string,WebSearch>}>({
  kind:'alpha.search',version:1,scope:'conversation',history:'latest',fork:'initial',
  initial:()=>({seen:{},queries:{}}),checkpointWhen:()=>true,
});
type Results={findings:PublicFinding[]};
const PublicResults=defineDocFamily<Results,Results|null>({
  kind:'alpha.public-results',version:1,scope:'session',family:true,checkpointWhen:()=>true,
  initial:data=>{if(!data)throw Error('SEARCH_MISSING');return data;},
});
export async function prepareSearch(tx:Tx,cid:ConversationId,
  {runId,generation,candidateId,sources=[],context}:SearchOwner&{context:PublicResearchContext;sources?:Source[]}){
  const state=await tx.doc(State,cid);
  const changed=state.owner?.runId!==runId||state.owner.candidateId!==candidateId;
  if(changed||state.owner?.generation!==generation){
    // A continuing Lead can still cite earlier messages in the same conversation.
    if(changed)state.seen={};
    state.owner={runId,generation,...(candidateId&&{candidateId}),...(context.confirmationStartNs&&{confirmationStartNs:context.confirmationStartNs})};
    state.queries={};
  }
  for(const source of sources)state.seen[source.id]=source;
}

export async function leadSearches(tx:Tx,cid:ConversationId):Promise<PublicSearchEntry[]>{
  const {queries}=await tx.doc(State,cid);
  const entries:PublicSearchEntry[]=[];
  for(const [key,record] of Object.entries(queries)){
    const {findings}=await tx.doc(PublicResults,key,null);
    entries.push({record,findings});
  }
  return copyJson(entries) as PublicSearchEntry[];
}

export async function resolveSources(tx:Tx,cid:ConversationId,ids:readonly string[]=[]){
  const {seen}=await tx.doc(State,cid);
  const sourceIds=[...new Set(ids)];
  if(!sourceIds.every(id=>Object.hasOwn(seen,id)))return;
  return {sourceIds,sources:sourceIds.map(id=>({...seen[id]}))};
}
const respond=(value:object)=>({output:[{type:'text' as const,text:JSON.stringify(value)}]});
export const LocalFactorSearch=defineTool({
  name:'search_local_factors',
  description:'Search local revisions visible in this study by name, formula or input. Use * for recent entries or an exact ID for hypothesis and parent IDs.',
  parameters:obj({query:str({minLength:1})}),
  replay:'safe',executionMode:'sequential',
  execute:async({query},api,ctx)=>{
    const cid=api.conversationId;
    const owner=(await api.snapshot(State,cid,ctx))?.owner;
    if(!owner)throw Error('SEARCH_MISSING');
    const matches=await searchLocalFactors(api,ctx,owner.runId,query);
    await api.commit(async tx=>{
      const {seen}=await tx.doc(State,cid);
      for(const {id,name} of matches.results)seen[id]={id,title:name};
    },ctx);
    return respond({source:'local',status:matches.total?'matched':'no_match',...matches});
  },
});

const digest=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type Lookup={result:Promise<PublicFinding[]>;readers:number;controller:AbortController};
const pending=new Map<string,Lookup>();
async function sharedSearch(key:string,provider:PublicProvider,query:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  let request=pending.get(key);
  if(!request){
    const controller=new AbortController();
    request={controller,readers:0,result:searchExactPublicResearch(provider,query,controller.signal)};
    pending.set(key,request);
  }
  const {promise,reject}=Promise.withResolvers<never>();
  const cancel=()=>reject(signal?.reason);
  signal?.addEventListener('abort',cancel,{once:true});
  request.readers++;
  try{return await Promise.race([request.result,promise]);}
  finally{
    signal?.removeEventListener('abort',cancel);
    if(--request.readers===0){
      pending.delete(key);
      if(signal?.aborted)request.controller.abort(signal.reason);
    }
  }
}

export const PublicResearchSearch=defineTool({
  name:'search_public_research',
  description:'Search public references with a provider-native query. arXiv accepts all:"order flow imbalance", GitHub takes repository terms and qualifiers, Crossref takes bibliographic text.',
  parameters:obj({provider:oneOf(publicProviders),query:str({minLength:1})}),
  replay:'safe',executionMode:'sequential',
  execute:async({provider,query},api,ctx)=>{
    const cid=api.conversationId;
    const owner=(await api.snapshot(State,cid,ctx))?.owner;
    if(!owner||!query.trim())throw Error('SEARCH_MISSING');
    const {runId,generation,candidateId,confirmationStartNs}=owner;
    if(privateResearchQuery(query,[runId,String(cid)]))
      return respond({status:'rejected',error:'Use public research terms only. Remove private paths, identifiers and credentials.'});

    const key=digest([runId,provider,query]);
    const cached=await api.snapshot(PublicResults,key,ctx);
    const findings=cached?.findings??await sharedSearch(key,provider,query,ctx.abortSignal);
    ctx.abortSignal?.throwIfAborted();
    const results=findings.filter(f=>{
      if(f.status!=='source')return false;
      if(!f.manifestOrigin||!confirmationStartNs)return true;
      const {scope,aliases}=f.manifestOrigin;
      return independentSources([{kind:'public',location:f.url,...scope},...aliases],confirmationStartNs);
    }).slice(0,32).map(f=>({
      id:'ref:'+digest([f.url,f.version,f.manifestVersion,f.definition?.id,f.definition?.code,f.name]).slice(0,24),title:f.name,url:f.url,
      mechanism:f.mechanism,citation:f.citation,requires:f.requiredInputs,
    }));
    const error=findings.filter(f=>f.status==='unavailable'&&!f.empty).map(f=>f.reason).join('\n');
    // Preserve a failed attempt for inspection, but let a later call retry the provider.
    const savedKey=error&&!results.length?digest([key,cid,generation,api.callId]):key;
    const urls=[...new Set(results.map(f=>f.url))];
    const record:WebSearch={generation,provider,query,urls,found:urls.length,sourceIds:results.map(f=>f.id),...(error&&{error})};
    await api.commit(async tx=>{
      const state=await tx.doc(State,cid);
      if(state.queries[savedKey])return;
      await tx.doc(PublicResults,savedKey,{findings});
      state.queries[savedKey]=record;
      for(const {id,title,url} of results)state.seen[id]={id,title,url};
      if(candidateId){
        const run=await editRun(tx,runId);
        (run.researchSearches??=[]).push({...record,candidateId});
      }
    },ctx);
    return respond({provider,query,status:results.length?'matched':error?'unavailable':'no_match',...(error&&{error}),results});
  },
});
function privateResearchQuery(query:string,ids:string[]) {
  return ids.some(id=>typeof id==='string'&&id.length>=8&&query.includes(id))||
    /(?:\/(?:home|Users|root|tmp|mnt|run\/secrets)\/|\b(?:gh[pousr]_|github_pat_|hf_|sk-(?:proj-|svcacct-)?)[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b0x[\da-f]{40}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b)/i.test(query);
}

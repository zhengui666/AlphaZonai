import {createHash} from 'node:crypto';
import {z} from 'zod';
import {tableRecord,type Context,type Store,type Tx} from './store.ts';
import {editRun} from './run-state.ts';
import {independentSources,publicationBefore} from './factor-discovery.ts';
import {searchLocalFactors} from './local-factor-search.ts';
import {searchExactPublicResearch,publicProviders,type PublicFinding,type PublicProvider,type PublicResearchContext,type WebSearch} from './public-research.ts';
export {freezeLocalFactors,visibleFactors} from './local-factor-search.ts';

export type ResearchSource={id:string;title:string;url?:string;mechanism?:string;requires?:string[]};
type SearchOwner={runId:string;generation:number;candidateId?:string;confirmationStartNs?:string};
export type PublicSearchEntry={record:WebSearch;findings:PublicFinding[]};
const State=tableRecord<{owner?:SearchOwner;seen:Record<string,ResearchSource>;queries:Record<string,WebSearch>}>({
  table:'search_sessions',
  initial:()=>({seen:{},queries:{}}),
});
type Results={findings:PublicFinding[]};
const PublicResults=tableRecord<Results,Results|null>({
  table:'search_results',
  initial:data=>{if(!data)throw Error('SEARCH_MISSING');return data;},
});
export async function prepareSearch(tx:Tx,cid:string,
  {runId,generation,candidateId,sources=[],context}:SearchOwner&{context:PublicResearchContext;sources?:ResearchSource[]}){
  const state=await tx.edit(State,cid);
  const changed=state.owner?.runId!==runId||state.owner.candidateId!==candidateId;
  const newWindow=state.owner?.confirmationStartNs!==context.confirmationStartNs;
  if(changed||newWindow||state.owner?.generation!==generation){
    // A continuing Lead can still cite earlier messages in the same conversation.
    if(changed||newWindow&&context.confirmationStartNs)state.seen={};
    state.owner={runId,generation,...(candidateId&&{candidateId}),...(context.confirmationStartNs&&{confirmationStartNs:context.confirmationStartNs})};
    state.queries={};
  }
  // Research reads Lead's excerpts in the design prompt. Only citations travel into code and review.
  for(const {mechanism,requires,...source} of sources)state.seen[source.id]=source;
}

export async function leadSearches(tx:Tx,cid:string):Promise<PublicSearchEntry[]>{
  const {queries}=await tx.edit(State,cid);
  const entries:PublicSearchEntry[]=[];
  for(const [key,record] of Object.entries(queries)){
    const {findings}=await tx.edit(PublicResults,key,null);
    entries.push({record,findings});
  }
  return structuredClone(entries);
}

export async function resolveSources(tx:Tx,cid:string,ids:readonly string[]=[]){
  const {seen}=await tx.edit(State,cid);
  const sourceIds=[...new Set(ids)];
  if(!sourceIds.every(id=>Object.hasOwn(seen,id)))return;
  return {sourceIds,sources:sourceIds.map(id=>({...seen[id]}))};
}
type SearchApi=Pick<Store,'snapshot'|'commit'> & {sessionKey:string;callId?:string};
const query=z.string().trim().min(1).max(2048);
const localInput=z.strictObject({query});
const publicInput=z.strictObject({provider:z.enum(publicProviders),query});
export const LocalFactorSearch={
  name:'search_local_factors',
  description:'Search local revisions visible in this study by name, formula or input. Use * for recent entries or an exact ID for hypothesis and parent IDs.',
  inputSchema:z.toJSONSchema(localInput),
  execute:async(args:unknown,api:SearchApi,ctx:Context)=>{
    const {query}=localInput.parse(args);
    const cid=api.sessionKey;
    const owner=(await api.snapshot(State,cid,ctx))?.owner;
    if(!owner)throw Error('SEARCH_MISSING');
    const matches=await searchLocalFactors(api,ctx,owner.runId,query);
    await api.commit(async tx=>{
      const {seen}=await tx.edit(State,cid);
      for(const {id,name} of matches.results)seen[id]={id,title:name};
    },ctx);
    return JSON.stringify({source:'local',status:matches.total?'matched':'no_match',...matches});
  },
};

const digest=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
type Lookup={result:Promise<PublicFinding[]>;readers:number;controller:AbortController};
const pending=new Map<string,Lookup>();
async function sharedSearch(key:string,provider:PublicProvider,query:string,signal?:AbortSignal,cutoff?:string){
  signal?.throwIfAborted();
  let request=pending.get(key);
  if(!request){
    const controller=new AbortController();
    request={controller,readers:0,result:searchExactPublicResearch(provider,query,controller.signal,cutoff)};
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

export const PublicResearchSearch={
  name:'search_public_research',
  description:'Search public references with a provider-native query. arXiv accepts all:"order flow imbalance", GitHub takes repository terms and qualifiers, Crossref takes bibliographic text.',
  inputSchema:z.toJSONSchema(publicInput),
  execute:async(args:unknown,api:SearchApi,ctx:Context)=>{
    const {provider,query}=publicInput.parse(args);
    const cid=api.sessionKey;
    const owner=(await api.snapshot(State,cid,ctx))?.owner;
    if(!owner||!query.trim())throw Error('SEARCH_MISSING');
    const {runId,generation,candidateId,confirmationStartNs}=owner;
    if(privateResearchQuery(query,[runId,String(cid)]))
      return JSON.stringify({status:'rejected',error:'Use public research terms only. Remove private paths, identifiers and credentials.'});

    const cutoff=provider==='github'?confirmationStartNs:undefined;
    const key=digest(cutoff?[runId,provider,query,cutoff]:[runId,provider,query]);
    const cached=await api.snapshot(PublicResults,key,ctx);
    const findings=(cached?.findings??await sharedSearch(key,provider,query,ctx.abortSignal,cutoff))
      .filter(f=>publicationBefore(f.publication,confirmationStartNs));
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
      const state=await tx.edit(State,cid);
      if(state.queries[savedKey])return;
      await tx.edit(PublicResults,savedKey,{findings});
      state.queries[savedKey]=record;
      for(const {id,title,url,mechanism,requires} of results)state.seen[id]={id,title,url,...(!candidateId&&{mechanism,requires})};
      if(candidateId){
        const run=await editRun(tx,runId);
        (run.researchSearches??=[]).push({...record,candidateId});
      }
    },ctx);
    return JSON.stringify({provider,query,status:results.length?'matched':error?'unavailable':'no_match',...(error&&{error}),results});
  },
};
function privateResearchQuery(query:string,ids:string[]) {
  return ids.some(id=>typeof id==='string'&&id.length>=8&&query.includes(id))||
    /(?:\/(?:home|Users|root|tmp|mnt|run\/secrets)\/|\b(?:gh[pousr]_|github_pat_|hf_|sk-(?:proj-|svcacct-)?)[\w-]{12,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b0x[\da-f]{40}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b)/i.test(query);
}

export function searchTools(names:string[]){
  return [LocalFactorSearch,PublicResearchSearch].filter(tool=>names.includes(tool.name));
}

export async function dispatchSearch(api:Pick<Store,'snapshot'|'commit'>,ctx:Context,
  sessionKey:string,attemptId:string,threadId:string,turnId:string,callId:string,name:string,args:unknown){
  const query=JSON.stringify([name,args]);
  const {tool,output}=await api.commit(tx=>{
    const {db}=tx;
    const row=db.prepare(`SELECT call_id,request_json FROM model_attempts a JOIN model_calls c ON a.call_id=c.id
      WHERE a.id=? AND thread_id=? AND turn_id=? AND a.status='running' AND c.status='running' AND session_key=?`)
      .get(attemptId,threadId,turnId,sessionKey);
    if(!row)throw Error('STALE_MODEL_ATTEMPT');
    const request=JSON.parse(String(row.request_json));
    const tool=searchTools(request.tools).find(t=>t.name===name);
    if(!tool||!['lead','research'].includes(request.purpose))throw Error('SEARCH_DENIED');
    const previous=db.prepare('SELECT output,query FROM model_tools WHERE thread_id=? AND turn_id=? AND tool_call_id=?').get(threadId,turnId,callId);
    if(previous){
      if(!previous.output||previous.query!==query)throw Error('REPEATED_SEARCH');
      return {tool,output:String(previous.output)};
    }
    const used=db.prepare('SELECT count(*) n,sum(query=?) repeats FROM model_tools WHERE call_id=?').get(query,row.call_id)!;
    if(Number(used.n)>=8||Number(used.repeats)>=2)throw Error('SEARCH_LIMIT');
    db.prepare('INSERT INTO model_tools VALUES(?,?,?,?,?,NULL)').run(threadId,turnId,callId,row.call_id,query);
    return {tool};
  },ctx);
  if(output)return output;
  const reply=await tool.execute(args,{sessionKey,callId,commit:api.commit,snapshot:api.snapshot},ctx);
  await api.commit(tx=>{
    tx.db.prepare('UPDATE model_tools SET output=? WHERE thread_id=? AND turn_id=? AND tool_call_id=?').run(reply,threadId,turnId,callId);
  },ctx);
  return reply;
}

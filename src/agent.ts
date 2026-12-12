import {AssistantEntry, GenerationTask, LiveDoc, ProviderDoc, configure, defineDoc, hook,
  type ConversationId,type TaskRuntime,type Tx} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';
import type {AssistantMessage} from '@earendil-works/pi-ai';
import {readFile} from 'node:fs/promises';
import {providerSpeed,type ResearchProfile,type ServiceTier} from './model-settings.ts';
import {routePromptCache,type CacheArm,type CacheFamily} from './prompt-cache.ts';
import {recordResearchCall,researchAttemptHooks,settleResearchCall,type ResearchCallTarget} from './provider-timings.ts';
import type {PublicResearchContext} from './public-research.ts';
import {PublicResearchSearch,LocalFactorSearch,prepareSearch} from './research-tools.ts';
import {researchPromptContext} from './research-context.ts';
import {reviewInstructions} from './review-analysis.ts';
import {editRun,type RunConfig,type RunRecordData} from './run-state.ts';
import type {Branch} from './planning.ts';
import type {Driver} from './driver.ts';

export class WorkflowError extends Error {
  readonly detail?:string;
  constructor(code:string,detail?:string){super(code);this.detail=detail;}
}
export function invalidReply(detail:string):never{throw new WorkflowError('MODEL_FORMAT',detail);}
export function json(text:string):unknown {
  try{return JSON.parse(text.replace(/^\s*```(?:json)?\s*/i,'').replace(/\s*```\s*$/,''));}
  catch {invalidReply('Return one valid JSON object.');}
}
export function object(value:unknown,field='$'):Record<string,unknown>{
  if(!value||typeof value!=='object'||Array.isArray(value))invalidReply(field+' must be an object.');
  return value as Record<string,unknown>;
}
export function strings(value:unknown,field:string){
  if(!Array.isArray(value)||value.some(item=>typeof item!=='string'||!item.trim()))invalidReply(field+' must be an array of nonempty strings.');
  return [...new Set<string>(value.map(s=>s.trim()))];
}
export const formatCorrections=2;
export async function askParsed<T>(id:string,send:(key:string,correction:string)=>Promise<string>,parse:(value:Record<string,unknown>)=>T|Promise<T>):Promise<T>{
  let correction='';
  for(let attempt=0;;attempt++){
    try{
      const reply=await send(attempt?id+':format:'+attempt:id,correction);
      return await parse(object(json(reply)));
    }catch(error){
      if(!(error instanceof WorkflowError)||!['MODEL_FORMAT','MODEL_EMPTY'].includes(error.message))throw error;
      const detail=error.detail??'The reply was empty.';
      if(attempt===formatCorrections)throw new WorkflowError(error.message,id+' — '+detail);
      correction='\nCorrect your last reply. '+detail+' Return the full JSON object.';
    }
  }
}

export const researchRoles={
  lead:'Lead\nChoose distinct hypotheses that can be tested on these observations.',
  research:'Research\nExplain the prediction and give Coder a formula that can be tested as written.',
  coder:'Coder\nImplement the agreed formula and declare the data it needs.',
  reviewer:'Reviewer\nCheck whether the implementation follows the formula and whether the measurement supports the claim.'
};
export const localSearchInstructions='Use search_local_factors to check related hypotheses and their validation status.';
export function searchInstructions(config:Pick<RunConfig,'webResearch'|'localFactorSearch'>){
  return [config.webResearch&&'Use search_public_research for specific questions about prior work. Send public research terms only. Keep user text, unpublished data, local records, paths and private identifiers out of queries.',
    config.localFactorSearch&&localSearchInstructions,
    (config.webResearch||config.localFactorSearch)&&'Cite results you use in sourceIds with their exact IDs.'].filter(Boolean).join('\n');
}
type Lens=Branch['role'];
export function leadPrompt(config:RunConfig,driver:Driver,lenses:Lens[],feedback:unknown,examples:unknown[],searches:unknown[],retry?:string){
  return [researchPromptContext(config),driver.operatorContract,
    'For each lens, name an observable change, its expected effect on forward returns and when it applies. Vary the prediction or conditions across branches. Preserve all requested conditions.',
    feedback&&'Use the measured differences and failures to choose the next tests.',
    searchInstructions(config),'Return JSON {"briefs":{"<lens name>":"<hypothesis>"}}.',
    JSON.stringify({lenses,...(feedback?{previousGeneration:feedback}:{}),...(examples?.length&&{examples}),...(searches?.length&&{previousSearches:searches})}),
    retry].filter(Boolean).join('\n');
}
export function readLead(answer:string,lenses:Lens[]){
  const reply=object(json(answer)),briefs=object(reply.briefs,'briefs'),valid:Record<string,string>={};
  for(const {name} of lenses){
    const brief=briefs[name];
    if(typeof brief==='string'&&brief.trim())valid[name]=brief.trim();
  }
  return {briefs:valid,sourceIds:reply.sourceIds===undefined?[]:strings(reply.sourceIds,'sourceIds')};
}

export const Calls=defineDoc<{byKey:Record<string,ConversationId>;charged:Record<string,true>}>({
  kind:'alpha.calls',version:1,scope:'task',initial:()=>({byKey:{},charged:{}}),checkpointWhen:()=>true});
const Request=defineDoc<{cacheFamily?:CacheFamily;maxTokens?:number;temperature?:number|null;speed?:ServiceTier|null}>({
  kind:'alpha.request',version:1,scope:'conversation',history:'latest',fork:'initial',initial:()=>({}),checkpointWhen:()=>true});
export async function setModelSpeed(tx:Tx,id:ConversationId,speed:ServiceTier|null){
  (await tx.doc(Request,id)).speed=speed;
}

type AgentApi=Pick<TaskRuntime<unknown,unknown,unknown,object>,
  'taskId'|'conversationId'|'signal'|'now'|'settings'|'watchDoc'|'report'|'snapshot'|'conversation'> & {
    commit(change:(tx:Tx)=>Promise<undefined>,ctx:Context):Promise<void>
  };
export type Source={id:string;title:string;url?:string};
type Target=ResearchCallTarget & {cacheFamily?:CacheFamily;publicSearch?:PublicResearchContext;localFactorSearch?:boolean;sources?:Source[]};
export type Ask=(api:AgentApi,ctx:Context,id:string,prompt:string,sampling?:number,role?:ResearchProfile,target?:Target)=>Promise<string>;

// Reserve once per Pi request, including format corrections. Reattaching after a crash and
// provider transport retries reuse this reservation.
export function budgetedAsk(ask:Ask):Ask{
  return async(api,ctx,id,prompt,sampling,role,target)=>{
    if(target)await api.commit(async tx=>{
      const calls=await tx.doc(Calls,api.taskId);
      if(calls.charged[id])return;
      const run=await editRun(tx,target.runId);
      const reserved=run.progress?.promotionReserve??0;
      const firstReview=target.cacheFamily==='promotion'&&id.endsWith(':promotion');
      const limit=run.input.rules.maxModelCalls-(firstReview?0:reserved);
      if(run.modelSubmissions>=limit)throw new WorkflowError('MODEL_BUDGET_EXHAUSTED');
      if(firstReview&&reserved)run.progress!.promotionReserve=reserved-1;
      run.modelSubmissions++;
      calls.charged[id]=true;
    },ctx);
    return ask(api,ctx,id,prompt,sampling,role,target);
  };
}

async function instructions(id:string,role?:ResearchProfile){
  if(id.startsWith('review:'))return reviewInstructions;
  const file=role?'cogalpha':'strategy';
  const skill=(await readFile(new URL('../skills/'+file+'/SKILL.md',import.meta.url),'utf8')).replace(/^---[\s\S]*?---\s*/, '').trim();
  return role?researchRoles[role]+'\n'+skill:skill;
}

export const piAsk:Ask=async (api,ctx,id,prompt,sampling,role,target)=>{
  const system=await instructions(id,role);
  let cid!:ConversationId,session:string|undefined;
  const trackedRun=async(tx:Tx)=>target&&editRun(tx,target.runId);
  const callRecord=(run?:RunRecordData)=>{
    if(!target||run?.current!==target.generation||!run.progress)return;
    run.progress.modelCalls??={};
    return run.progress.modelCalls[id]??={id,...(target.candidateId&&{candidateId:target.candidateId}),attempts:[]};
  };
  const parentRequest=await api.snapshot(Request,api.conversationId,ctx);
  await api.commit(async tx=>{
    const calls=await tx.doc(Calls,api.taskId);
    const key=role??id;
    const run=await trackedRun(tx);
    const profile=role?run?.profiles?.[role]:undefined;
    cid=calls.byKey[key];
    const prior=target&&cid?await tx.submissionByRequest(cid,id):undefined;
    if(!cid){
      const child=await tx.createConversation({ownership:{kind:'task',taskId:api.taskId}});
      await configure(tx,child.id,{instructions:system,tools:[],maxTurns:1,
        ...(profile&&{model:{provider:profile.provider,modelId:profile.model},thinkingLevel:profile.thinking})});
      cid=calls.byKey[key]=child.id;
    }
    if(target&&(role==='lead'||role==='research')){
      const tools=[...(target.publicSearch?[PublicResearchSearch]:[]),...(target.localFactorSearch?[LocalFactorSearch]:[])];
      await configure(tx,cid,{tools,maxTurns:tools.length?8:1});
      if(tools.length||target.sources?.length)await prepareSearch(tx,cid,{runId:target.runId,generation:target.generation,
        candidateId:target.candidateId,context:target.publicSearch??{},sources:target.sources});
    }
    const request=await tx.doc(Request,cid);
    if(target?.cacheFamily)request.cacheFamily=target.cacheFamily;
    request.maxTokens=role?4096:16000;
    request.temperature=sampling??null;
    request.speed=profile?profile.speed:parentRequest?.speed??null;
    const call=callRecord(run);
    if(call&&prior?.status==='placed'){
      const last=call.attempts.at(-1);
      if(last?.status==='running')last.status='interrupted';
    }
    if(target&&prior?.status!=='done'&&prior?.status!=='unanswered'){
      session=(await tx.doc(ProviderDoc,cid)).sessionId;
      await tx.doc(LiveDoc,cid);
    }
  },ctx);
  const conversation=await api.conversation(cid,ctx);
  if(!conversation)throw new WorkflowError('MODEL_UNANSWERED','Missing agent conversation.');
  const stop=target&&session?await recordResearchCall(api,ctx,cid,session,change=>api.commit(async tx=>{
    const call=callRecord(await trackedRun(tx));
    if(call)change(call);
  },ctx)):undefined;
  let result;
  try{result=await (await conversation.submit({type:'input',content:prompt,requestId:id},ctx)).wait(ctx);}
  finally{await stop?.();}
  let message:AssistantMessage|undefined;
  await api.commit(async tx=>{
    if(result.status==='done'&&result.type==='input'){
      const first=(await tx.entry(AssistantEntry,result.answer))?.model?.[0];
      if(first?.role==='assistant')message=first;
    }
    const call=callRecord(await trackedRun(tx));
    if(call)settleResearchCall(call,message,result.reason??result.status);
  },ctx);
  if(result.status!=='done'||result.type!=='input')throw new WorkflowError('MODEL_UNANSWERED',result.reason);
  const answer=message?.content.filter(item=>item.type==='text').map(item=>item.text).join('').trim();
  if(!answer)throw new WorkflowError('MODEL_EMPTY');
  return answer;
};

export function providerHook(promptCacheArm:CacheArm){
  return hook(GenerationTask,{...researchAttemptHooks,beforeProviderRequest:async (request,api,ctx)=>{
    const options=await api.snapshot(Request,api.conversationId,ctx);
    if(!options||!['openai-responses','openai-codex-responses'].includes(request.model.api)||!request.payload||typeof request.payload!=='object')return;
    const payload=providerSpeed({...request.payload,...(request.model.api==='openai-responses'&&options.maxTokens?{max_output_tokens:options.maxTokens}:{})},request.model,options.speed);
    if(request.model.api==='openai-responses'&&options.temperature!=null&&(!request.model.reasoning||request.model.id.startsWith('gpt-oss-')))payload.temperature=options.temperature;
    return routePromptCache(promptCacheArm,options.cacheFamily,{model:request.model,payload})??{payload};
  }});
}

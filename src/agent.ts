import {readFile} from 'node:fs/promises';
import {tableRecord,type Context,type JobRuntime,type Tx} from './store.ts';
import type {ResearchProfile,ModelChoice} from './model-settings.ts';
import type {ResearchCallTarget} from './provider-timings.ts';
import {reserveCall,type Request} from './model-log.ts';
import {client} from './codex/client.ts';
import {performTurn,type Connect} from './model-turn.ts';
import {outputContract} from './output-contract.ts';
import type {PublicResearchContext} from './public-research.ts';
import {prepareSearch} from './research-tools.ts';
import {researchPromptContext} from './research-context.ts';
import {reviewInstructions} from './review-analysis.ts';
import {editRun,type RunConfig} from './run-state.ts';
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
export type LeadBranch=Pick<Branch,'id'|'role'|'mode'|'operation'|'inheritedMode'>;
export function leadPrompt(config:RunConfig,driver:Driver,plan:LeadBranch[],feedback:unknown,examples:unknown[],searches:unknown[],retry?:string){
  const lenses=[...new Map(plan.map(({role})=>[role.name,role])).values()];
  const branches=plan.map(({id,role,mode,operation,inheritedMode})=>({branchId:id,lens:role.name,variation:mode,operation,inheritedMode}));
  return [driver.operatorContract,
    config.webResearch&&!searches.length&&!retry&&'Before proposing hypotheses, call search_public_research and read the results for mechanisms relevant to this horizon and price measure. If unavailable or mismatched, proceed without claiming support.',
    'Give each branchId one falsifiable prediction, expected direction and one signal vector. Keep explicit user conditions and fixed formulas intact. Otherwise vary mechanisms, available inputs and time scales across branches. Lens and variation are suggestions. Each candidate gets one pooled association at one horizon. Keep competing regimes or disappearance tests in separate hypotheses. Add a condition only if the mechanism needs it.',
    feedback&&'Use discovery failures to test different explanations. Do not flip a sign or tune cutoffs to the observed scores.',
    'Workers run independently. Give each branch a complete definition. For a combination, list the other branch IDs whose definitions it needs in componentBranchIds. Only definitions from this reply can be shared, never other workers’ results.',
    searchInstructions(config),'Return JSON {"briefs":[{"branchId":"<branch ID>","hypothesis":"<hypothesis>","componentBranchIds":[]}],"sourceIds":[]}.',
    researchPromptContext(config),JSON.stringify({branches,lenses,fixedReturnControlLag:config.fixedReturnControlLag,...(feedback?{previousGeneration:feedback}:{}),...(examples?.length&&{examples}),...(searches?.length&&{previousSearches:searches})}),
    retry].filter(Boolean).join('\n');
}
export function readLead(answer:string,plan:LeadBranch[]){
  const reply=object(json(answer)),valid:Record<string,string>={};
  if(!Array.isArray(reply.briefs))invalidReply('briefs must be an array.');
  const remaining=new Set(plan.map(item=>item.id));
  const components=new Map<string,string[]>();
  for(const item of reply.briefs){
    const {branchId,hypothesis,componentBranchIds}=object(item);
    if(typeof branchId!=='string'||!remaining.delete(branchId))invalidReply('Use each requested branchId once.');
    if(typeof hypothesis==='string'&&hypothesis.trim())valid[branchId]=hypothesis.trim();
    if(componentBranchIds!==undefined&&valid[branchId]){
      const ids=[...new Set(strings(componentBranchIds,'componentBranchIds'))];
      if(ids.length)components.set(branchId,ids);
    }
  }
  const briefs={...valid};
  for(const [branch,ids] of components){
    for(const id of ids){
      if(id===branch||!Object.hasOwn(valid,id))invalidReply('Reference only other defined branches in this reply.');
      briefs[branch]+='\nComponent '+id+' — '+valid[id];
    }
  }
  return {briefs,components:Object.fromEntries(components),sourceIds:reply.sourceIds===undefined?[]:strings(reply.sourceIds,'sourceIds')};
}

export const Calls=tableRecord<{byKey:Record<string,string>;charged:Record<string,true>}>({
  table:'role_sessions',initial:()=>({byKey:{},charged:{}})});

export type AgentApi=Pick<JobRuntime<unknown,unknown>,'taskId'|'signal'|'now'|'snapshot'|'transaction'|'suspend'>;
export type Source={id:string;title:string;url?:string};
type Target=ResearchCallTarget & {publicSearch?:PublicResearchContext;localFactorSearch?:boolean;sources?:Source[]};
type Owner={ownerId:string;runId?:string;model:ModelChoice};
export type Ask=(api:AgentApi,ctx:Context,id:string,prompt:string,role?:ResearchProfile,target?:Target,owner?:Owner)=>Promise<string>;

async function charge(tx:Tx,id:string,target:Target){
  const run=await editRun(tx,target.runId);
  const reserved=run.progress?.promotionReserve??0;
  const firstReview=id.endsWith(':promotion');
  const limit=run.input.rules.maxModelCalls-(firstReview?0:reserved);
  if(run.modelSubmissions>=limit)throw new WorkflowError('MODEL_BUDGET_EXHAUSTED');
  if(firstReview&&reserved)run.progress!.promotionReserve=reserved-1;
  run.modelSubmissions++;
}

export function budgetedAsk(ask:Ask):Ask{
  if(nativeAgents.has(ask))return ask;
  return async(...args)=>{
    const [api,ctx,id,,,target]=args;
    if(target)await api.transaction(async tx=>{
      const calls=await tx.edit(Calls,api.taskId);
      if(calls.charged[id])return;
      await charge(tx,id,target);
      calls.charged[id]=true;
    },ctx);
    return ask(...args);
  };
}

async function instructions(id:string,role?:ResearchProfile){
  if(id.startsWith('review:'))return reviewInstructions;
  const file=role?'cogalpha':id==='study:factor'?'native-factor':'strategy';
  const skill=(await readFile(new URL('../skills/'+file+'/SKILL.md',import.meta.url),'utf8')).replace(/^---[\s\S]*?---\s*/, '').trim();
  return role?researchRoles[role]+'\n'+skill:skill;
}

const nativeAgents=new WeakSet<Ask>();
export function createAgent(connect:Connect):Ask{
  const ask:Ask=async(api,ctx,id,prompt,role,target,owner)=>{
    const purpose=role?(id.includes(':promotion')?'promotion':role):id==='strategy:plan'?'strategy':id==='study:factor'?'factor':
      id==='review:question'?'review-question':id==='review:diagnosis'?'review-diagnosis':'review-decision';
    const system=await instructions(id,role);
    const call=await api.transaction(async tx=>{
      const model=target&&role?(await editRun(tx,target.runId)).profiles[role]:owner?.model;
      if(!model)throw new WorkflowError('MODEL_REQUIRED');
      const key=role??purpose,sessionKey=api.taskId+':'+key;
      const request:Request={taskId:api.taskId,ownerType:target?'run':purpose==='strategy'?'strategy':purpose==='factor'?'study':'review',
        ownerId:target?.runId??owner!.ownerId,runId:owner?.runId,requestKey:id,sessionKey,purpose,
        model,instructions:system,prompt,tools:[]};
      const search=target&&(role==='lead'||role==='research');
      if(search&&target.publicSearch)request.tools.push('search_public_research');
      if(search&&target.localFactorSearch)request.tools.push('search_local_factors');
      const call=reserveCall(tx,request,true);
      if(target&&call.created){
        if(search)await prepareSearch(tx,sessionKey,{...target,context:target.publicSearch??{}});
        await charge(tx,id,target);
      }
      (await tx.edit(Calls,api.taskId)).byKey[key]=sessionKey;
      return call;
    },ctx);
    if(['failed','blocked','cancelled'].includes(call.status))throw new WorkflowError(call.errorCode??'MODEL_UNANSWERED');
    const contract=outputContract(purpose);
    const answer=call.result??await performTurn(connect,api,ctx,call,call.request,contract,target);
    if(call.errorCode==='MODEL_CONFLICT')invalidReply('Conflicting final answers. Return one unambiguous JSON object.');
    if(!answer.trim())throw new WorkflowError('MODEL_EMPTY');
    try{return contract.decode(answer);}
    catch(error){invalidReply(error instanceof Error?error.message.slice(0,1024):'Invalid model output.');}
  };
  nativeAgents.add(ask);
  return ask;
}
export const codexAsk=createAgent(client);

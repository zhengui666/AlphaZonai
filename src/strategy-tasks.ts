import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {defineDocFamily,defineTask,type Conversation,type ConversationId,type TaskId,type Tx} from '@earendil-works/pi-durable';
import type {Context} from '@earendil-works/chord/context';
import type {Workers} from './driver.ts';
import {WorkflowError,json,type Ask} from './agent.ts';
import {editRun,RunIndex,RunRecord,type RunRecordData} from './run-state.ts';
import type {ModelChoice} from './model-settings.ts';
import {researchPromptContext} from './research-context.ts';
import {callTarget,planInstructions,strategyEvidence,strategyId,strategyWindow,validateStrategyPlan,
  type BacktestReceipt,type EvidenceSelector,type Omission,type ReceiverSettings,type StageReceipt,type StrategyPlan,type Target} from './strategy.ts';

type Bundle={schema:3;plan:StrategyPlan;id:string;researchRun:string;modelSettings:ModelChoice;sourceCandidates:string[];
  nautilus:string;backtestTarget:string;strategy:BacktestReceipt['strategy'];backtest:BacktestReceipt};
type Deployment={task:TaskId<null>;status:'pushing'|'staged'|'failed'|'unknown';targetDigest:string;packageDigest:string;
  targetsRevision?:number;dispatchedAt?:number;receipt?:StageReceipt;error?:string};
export type StrategyRecord=EvidenceSelector & {
  id:string;task:TaskId<null>;target:string;targetDigest:string;targetsRevision?:number;start:string;end:string;brief:string;
  modelSettings:ModelChoice;status:'generating'|'backtesting'|'validated'|'failed';plan?:StrategyPlan;bundle?:Bundle;
  skipped:Omission[];deployments:Record<string,Deployment>;error?:string;
};
function building(item:StrategyRecord){
  return item.status==='generating'||item.status==='backtesting';
}

export function hasPendingStrategies(run:Pick<RunRecordData,'strategies'>){
  return Object.values(run.strategies??{}).some(item=>
    building(item)||Object.values(item.deployments).some(op=>op.status==='pushing'));
}

function interruptStage(op:Deployment,error:string){
  const dispatched=op.dispatchedAt!==undefined;
  op.status=dispatched?'unknown':'failed';
  op.error=dispatched?'STRATEGY_STAGE_UNKNOWN':error;
}

// A scheduler fault or missing task can bypass the task's own abort phase.
export async function reconcileStrategies(tx:Tx,id?:string){
  const {runs}=await tx.doc(RunIndex);
  async function interrupted(taskId:TaskId<null>){
    const task=await tx.task(taskId);
    if(!task)return 'TASK_ORPHANED';
    if(task.state.status!=='terminal')return;
    return task.state.outcome.status==='orphaned'?'TASK_ORPHANED':'TASK_FAULTED';
  }
  for(const key of id?[id]:Object.keys(runs)){
    if(!runs[key]?.hasStrategies)continue;
    const run=await editRun(tx,key);
    for(const item of Object.values(run.strategies??{})){
      if(building(item)){
        const error=await interrupted(item.task);
        if(error){item.status='failed';item.error=error;}
      }
      for(const op of Object.values(item.deployments)){
        if(op.status!=='pushing')continue;
        const error=await interrupted(op.task);
        if(error)interruptStage(op,error);
      }
    }
  }
}

type Key={runId:string;id:string;target:string;targetDigest:string};
type Build=Key & {start:string;end:string;researchEnd:string;prompt:string;sourceCandidates:string[]};
type Phase={phase:'plan'}|{phase:'backtest';plan:StrategyPlan};
const complete={status:'terminal',outcome:{status:'completed',result:null}} as const;
const aborted={status:'terminal',outcome:{status:'aborted'}} as const;
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record=async(tx:Tx,{id,runId}:Key)=>(await editRun(tx,runId)).strategies![id];

function destination(settings:ReceiverSettings,target:Target){
  return {id:target.id,kind:target.kind,...(target.kind==='local'?
    {profile:target.profile!,python:settings.python}:{alias:target.alias!,sshConfig:target.sshConfig!}),
    marketContext:target.marketContext??'',cash:!!target.requireCashAudit,session:!!target.requireSessionAudit};
}
export function targetDigest(settings:ReceiverSettings,target:Target){
  return digest(destination(settings,target));
}
const Builds=defineDocFamily<{owner?:{runId:string;request:string;target:ReturnType<typeof destination>}},null>({
  kind:'alpha.strategy.build',scope:'session',version:1,family:true,initial:()=>({}),checkpointWhen:()=>true,
});

function problem(e:unknown,fallback:string){
  return e instanceof Error&&/^STRATEGY_[A-Z_]+$/.test(e.message)?e.message:fallback;
}
async function currentTarget(workers:Workers,input:Key,role:'backtest'|'deploy'){
  const settings=await workers.nautilusSettings();
  const target=settings.targets.find(t=>t.id===input.target&&t.roles.includes(role));
  if(!target||targetDigest(settings,target)!==input.targetDigest)throw Error('STRATEGY_TARGET_CHANGED');
  return settings;
}

export function createStrategyTasks(workers:Workers,ask:Ask,receive=callTarget){
  const StrategyBuild=defineTask<Build,Phase,null>({
    name:'alphazonai.strategy_build',version:2,initial:()=>({phase:'plan'}),
    abort:({input},api,ctx)=>api.commit(async tx=>{
      const item=await record(tx,input);
      item.status='failed';item.error='STRATEGY_BUILD_FAILED';
      return aborted;
    },ctx),
    phases:{
      plan:async({input},api,ctx)=>{
        let plan:StrategyPlan;
        try{
          await currentTarget(workers,input,'backtest');
          plan=validateStrategyPlan(json(await ask(api,ctx,'strategy:plan',input.prompt,0.8)));
        }catch(e){
          if(api.signal.aborted)throw e;
          return api.commit(async tx=>{
            const item=await record(tx,input);
            item.status='failed';item.error=e instanceof WorkflowError?e.message:problem(e,'STRATEGY_PLAN_INVALID');
            return complete;
          },ctx);
        }
        return api.commit(async tx=>{
          const item=await record(tx,input);
          item.status='backtesting';item.plan=plan;
          return {status:'running',checkpoint:{phase:'backtest',plan}};
        },ctx);
      },
      backtest:async({input,state},api,ctx)=>{
        const {plan}=state.checkpoint;
        let receipt:BacktestReceipt;
        try{
          const settings=await currentTarget(workers,input,'backtest');
          receipt=await receive(settings,input.target,'backtest',
            {id:input.id,plan,start:input.start,end:input.end,research_end:input.researchEnd},api.signal);
          const module='alpha_strategy_'+input.id.replaceAll('-','');
          if(receipt.source!==plan.source||receipt.strategy.strategy_path!==module+':'+plan.strategyClass||
             receipt.strategy.config_path!==module+':'+plan.configClass||!isDeepStrictEqual(receipt.strategy.config,plan.config))
            throw Error('STRATEGY_RECEIPT_INVALID');
        }catch(e){
          if(api.signal.aborted)throw e;
          return api.commit(async tx=>{
            const item=await record(tx,input);
            item.status='failed';item.error=problem(e,'STRATEGY_BACKTEST_FAILED');
            return complete;
          },ctx);
        }
        return api.commit(async tx=>{
          const item=await record(tx,input);
          item.bundle={schema:3,plan,nautilus:receipt.nautilus,id:input.id,researchRun:input.runId,modelSettings:{...item.modelSettings},
            sourceCandidates:input.sourceCandidates,backtestTarget:input.target,strategy:receipt.strategy,backtest:receipt};
          item.status='validated';
          return complete;
        },ctx);
      },
    },
  });

  const StrategyPush=defineTask<Key,{phase:'stage'},null>({
    name:'alphazonai.strategy_push',version:2,initial:()=>({phase:'stage'}),
    abort:({input},api,ctx)=>api.commit(async tx=>{
      const op=(await record(tx,input)).deployments[input.target];
      interruptStage(op,'STRATEGY_PUSH_FAILED');
      return aborted;
    },ctx),
    phases:{stage:async({input},api,ctx)=>{
      const item=(await api.snapshot(RunRecord,input.runId,ctx))!.strategies![input.id];
      let receipt:StageReceipt|undefined,error:string|undefined;
      try{
        const op=item.deployments[input.target];
        if(op.dispatchedAt!==undefined)throw Error('STRATEGY_STAGE_UNKNOWN');
        if(!item.bundle||digest(item.bundle)!==op.packageDigest)throw Error('STRATEGY_CONFIG_MISMATCH');
        const settings=await currentTarget(workers,input,'deploy');
        // A restart after this commit must never repeat an external write.
        await api.commit(async tx=>{
          (await record(tx,input)).deployments[input.target].dispatchedAt=api.now();
          return undefined;
        },ctx);
        receipt=await receive(settings,input.target,'stage',{id:input.id,bundle:item.bundle},api.signal);
      }catch(e){
        if(api.signal.aborted)throw e;
        error=problem(e,'STRATEGY_STAGE_UNKNOWN');
      }
      return api.commit(async tx=>{
        const op=(await record(tx,input)).deployments[input.target];
        if(receipt){op.status='staged';op.receipt=receipt;}
        else{
          op.error=error!;
          op.status=['STRATEGY_STAGE_UNKNOWN','STRATEGY_RECEIVER_TIMEOUT','STRATEGY_RECEIPT_INVALID'].includes(error!)?'unknown':'failed';
        }
        return complete;
      },ctx);
    }},
  });
  return {StrategyBuild,StrategyPush};
}

type Admission=ReturnType<typeof createStrategyTasks> & {
  root:Pick<Conversation,'id'|'commit'>;ctx:Context;run:RunRecordData;raw:unknown;
  settings:ReceiverSettings&{targetsRevision?:number};model:()=>Promise<ModelChoice>;
  modelConversation:(tx:Tx,choice:ModelChoice)=>Promise<{id:ConversationId}>;
};
const failure=(status:number,error:string)=>({status,body:{code:error}});
const conflict=failure(409,'STRATEGY_ID_CONFLICT');
const missing=failure(404,'STRATEGY_TARGET_MISSING');
const accepted=(id:string)=>({status:202,body:{id}});

export async function submitStrategy({root,ctx,run,raw,settings,model,modelConversation,StrategyBuild,StrategyPush}:Admission){
  const {id,target,action,start,end,brief='',evaluationMode,signalKind}=(raw??{}) as Record<string,unknown>;
  if(typeof id!=='string'||!strategyId.test(id)||typeof target!=='string'||!target||
    (action!=='build'&&action!=='push'))return failure(400,'BAD_REQUEST');
  const runId=run.id;
  if(action==='push'){
    return root.commit(async tx=>{
      const claim=(await tx.doc(Builds,id,null)).owner;
      if(claim&&claim.runId!==runId)return conflict;
      const item=(await editRun(tx,runId)).strategies?.[id];
      if(!item?.bundle||item.status!=='validated')return failure(409,'STRATEGY_NOT_VALIDATED');
      const packageDigest=digest(item.bundle);
      if(Object.hasOwn(item.deployments,target)){
        const prior=item.deployments[target];
        if(prior.packageDigest!==packageDigest)return conflict;
        return {status:200,body:{id,status:prior.status,...(prior.error&&{error:prior.error}),
          ...(prior.receipt&&{receipt:{...prior.receipt}})}};
      }
      const selected=settings.targets.find(t=>t.id===target&&t.roles.includes('deploy'));
      if(!selected)return missing;
      const key={runId,id,target,targetDigest:targetDigest(settings,selected)};
      const task=await tx.createTask(StrategyPush,key,{ownership:{kind:'conversation'},conversationId:root.id});
      item.deployments[target]={task,status:'pushing',targetDigest:key.targetDigest,packageDigest,
        ...(settings.targetsRevision!==undefined&&{targetsRevision:settings.targetsRevision})};
      return accepted(id);
    },ctx);
  }
  if(typeof brief!=='string'||brief.length>2000||
    (evaluationMode!==undefined&&evaluationMode!=='cross_sectional'&&evaluationMode!=='time_series')||
    (signalKind!==undefined&&signalKind!=='binary'&&signalKind!=='continuous'))return failure(400,'BAD_REQUEST');
  const request=digest({runId,target,start,end,brief:brief.trim(),evaluationMode,signalKind});
  const prior=async(tx:Tx)=>{
    const {owner}=await tx.doc(Builds,id,null);
    if(!owner)return;
    if(owner.runId!==runId||owner.request!==request)return conflict;
    const item=(await editRun(tx,runId)).strategies![id];
    return {status:200,body:{id,status:item.status,...(item.error&&{error:item.error})}};
  };
  const existing=await root.commit(prior,ctx);
  if(existing)return existing;
  if(run.status!=='completed')return failure(409,'STRATEGY_RUN_INCOMPLETE');
  const selected=settings.targets.find(t=>t.id===target&&t.roles.includes('backtest'));
  if(!selected)return missing;
  const window=strategyWindow(run,{start,end});
  if(!window)return failure(400,'STRATEGY_BACKTEST_DATES');
  const skipped:Omission[]=[];
  let evidence:ReturnType<typeof strategyEvidence>;
  try{evidence=strategyEvidence(run,{evaluationMode,signalKind},skipped);}
  catch(e){if(e instanceof Error&&e.message==='STRATEGY_GROUP_REQUIRED')return failure(409,e.message);throw e;}
  if(!evidence.length)return {status:409,body:{code:'STRATEGY_NO_ELITES',skipped}};
  const tracked=await model();
  const coverage=run.discoveryCoverage??run.coverage;
  const context=researchPromptContext({...run.input,instruments:coverage?.instruments,featureColumns:coverage?.columns,
    fieldCatalog:coverage?.fieldCatalog,targetField:coverage?.targetField??run.input.targetField},evidence[0].evaluationMode);
  const prompt=[planInstructions,context,'For units in the backtest, follow the operator’s market notes.',
    JSON.stringify({brief:brief.trim(),marketNotes:selected.marketContext??'',factors:evidence})].join('\n');
  return root.commit(async tx=>{
    const duplicate=await prior(tx);
    if(duplicate)return duplicate;
    const record=await editRun(tx,runId);
    const key={id,runId,target,targetDigest:targetDigest(settings,selected)};
    (await tx.doc(Builds,id,null)).owner={runId,request,target:destination(settings,selected)};
    const conversation=await modelConversation(tx,tracked);
    const task=await tx.createTask(StrategyBuild,{...key,...window,prompt,sourceCandidates:evidence.map(x=>x.revisionId)},
      {ownership:{kind:'conversation'},conversationId:conversation.id});
    (await tx.doc(RunIndex)).runs[runId].hasStrategies=true;
    record.strategies??={};
    record.strategies[id]={id,task,status:'generating',target,targetDigest:key.targetDigest,
      ...(settings.targetsRevision!==undefined&&{targetsRevision:settings.targetsRevision}),
      start:window.start,end:window.end,brief:brief.trim(),modelSettings:tracked,deployments:{},skipped,
      evaluationMode:evidence[0].evaluationMode,signalKind:evidence[0].signalKind};
    return accepted(id);
  },ctx);
}

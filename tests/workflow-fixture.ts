import type {Tx} from '@earendil-works/pi-durable';
import {createRun,type RunConfig} from '../src/run-state.ts';
import {minute} from '../src/method.ts';
import type {createCogAlpha} from '../src/extension.ts';

const choice={model:'gpt-5.4',provider:'openai',speed:null,thinking:'off'} as const;
export function config(id='test',overrides:Partial<RunConfig>={}):RunConfig{
  return {id,...choice,profiles:{lead:choice,research:choice,coder:choice,reviewer:choice},
    start:'100',end:'200',horizon:1,seed:23,direction:'Test a price hypothesis.',
    data:{data_cls:'price'},catalog:'fixture',preset:'minute',webResearch:false,localFactorSearch:false,
    evaluationMode:'time_series',rules:{...minute,initial:1,children:1,generations:1,maxCandidates:100,maxModelCalls:1000},
    ...overrides};
}
export async function startRun(tx:Tx,Run:ReturnType<typeof createCogAlpha>['Run'],c:RunConfig){
  const {id,preset,model,provider,speed,thinking,profiles,catalog,factorSources,...input}=c;
  const task=await tx.createTask(Run,c,{ownership:{kind:'conversation'}});
  await createRun(tx,{id,preset,model,provider,speed,thinking,profiles,input,task,
    status:'queued',created:new Date().toISOString(),admission:{},current:0,generations:[],limit:c.rules.generations,
    modelSubmissions:0,candidateSubmissions:0});
  return task;
}

import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {BACKGROUND_CONTEXT as ctx,withAbortSignal} from '@earendil-works/chord/context';
import {Harness,createRegistry,type TaskId} from '@earendil-works/pi-durable';
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {createModels} from '@earendil-works/pi-ai/models';
import {createCogAlpha as createExtension,type Ask,type Driver} from '../src/extension.ts';
import {RunRecord} from '../src/run-state.ts';
import {metrics} from '../src/method.ts';

export const testWindow={startNs:'100',endExclusiveNs:'200'};
export const columns=['price','open','close','high','low'];
export const prepared={columns,rows:30,labelRows:20,decisionLabelRows:20,
  fieldCatalog:{time_series:{native:columns,index:['ts','instrument'],derived:[],aliases:Object.fromEntries(columns.map(column=>[column,column]))}}};
export const scores=(rank_ic=.2)=>({ic:rank_ic,rank_ic,icir:.1,rank_icir:.1,mi:.15});
export const success:Ask=async(_api,_ctx,id,prompt,_sampling,role,target)=>{
  if(role==='lead'){
    const {lenses}=JSON.parse(prompt.split('\n').find(line=>line.startsWith('{"lenses":'))!);
    return JSON.stringify({briefs:Object.fromEntries(lenses.map(({name}:{name:string})=>[name,'Price predicts a reversal.']))});
  }
  if(role==='research')return JSON.stringify({name:'price',hypothesis:'A higher price predicts reversal.',
    formula:'price',fields:['price'],change:'Use the current price.',rationale:'Test a short-term reversal.'});
  if(role==='coder')return JSON.stringify({code:target?.candidateId,inputs:{fields:['price']}});
  if(role==='reviewer')return JSON.stringify({codeQuality:{pass:true},logic:{pass:true}});
  throw Error('Unexpected request '+id);
};
export async function workflow(t:TestContext,overrides:Partial<Driver>={},ask:Ask=success){
  const dir=await mkdtemp(join(tmpdir(),'az-workflow-'));
  const driver:Driver={
    keys:metrics,contract:'Test fixture',describe:async()=>({queryWindow:testWindow}),prepare:async()=>prepared,
    score:async()=>({scores:scores()}),preflight:async()=>({}),...overrides,
  };
  const {Run,extension}=createExtension({stateDir:dir,nautilusSettings:async()=>({python:'python3',targets:[]})},driver,ask);
  const registry=createRegistry();registry.install(extension);
  const reports:unknown[]=[];
  const open=async()=>Harness.open(await openNodeSqliteStorage(join(dir,'state.db')),{models:createModels(),registry,
    onReport:report=>reports.push(report)},ctx);
  let h=await open(),root=await h.root(ctx);
  t.after(async()=>{await h.close(ctx);await rm(dir,{recursive:true,force:true});});
  return {
    get h(){return h;},get root(){return root;},Run,reports,driver,registry,
    start:async(c=config())=>{const task=await root.commit(tx=>startRun(tx,Run,c),ctx);h.resume();return task;},
    read:async(id='test')=>(await h.snapshot(RunRecord,id,ctx))!,
    restart:async()=>{await h.close(ctx);h=await open();root=await h.root(ctx);h.resume();},
    wait:async(task:TaskId<null>)=>(await h.waitForTask(task,withAbortSignal(AbortSignal.timeout(10_000),ctx))).state.outcome,
  };
}
export async function until(check:()=>boolean|Promise<boolean>){
  const signal=AbortSignal.timeout(5_000);
  while(!await check())await delay(5,undefined,{signal});
}

import {isDeepStrictEqual} from 'node:util';
import {z,type JSONType} from 'zod';
import {json,type Ask} from './agent.ts';

import type {ModelChoice} from './model-settings.ts';
import {nativeFactor} from './output-contract.ts';
import {tableRecord,workflowJob,type Context,type JobId,type Store,type Tx} from './store.ts';
import {callTarget,strategyId,type ReceiverSettings,type StudyReceipt} from './strategy.ts';

export type Workers={nautilusSettings:()=>Promise<ReceiverSettings>};
const id=z.string().regex(strategyId),date=z.iso.date();
const ids=z.array(id).min(1).refine(values=>new Set(values).size===values.length);
const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('generate'),id,brief:z.string().max(8000).trim().min(1),
    parents:ids.optional(),feedback:ids.optional(),researchEnd:date,config:z.record(z.string(),z.json())}),
  z.strictObject({action:z.literal('replay'),id,factors:ids,
    target:z.string().min(1),start:date,end:date,execute:z.boolean(),retrospective:z.boolean().optional()}),
]);
export type StudyRecord={
  id:string;action:'generate'|'replay';task:JobId<null>;createdAt:number;researchEnd:string;config:Record<string,JSONType>;
  status:'generating'|'ready'|'backtesting'|'completed'|'blocked'|'failed';error?:string;blockedCallId?:string;
  parents?:string[];feedback?:string[];generation?:number;
  brief?:string;title?:string;source?:string;factors?:string[];target?:string;start?:string;end?:string;execute?:boolean;
  retrospective?:boolean;receipt?:StudyReceipt;
};
export type StudySummary=Omit<StudyRecord,'brief'|'source'|'receipt'>;
export const StudyRecord=tableRecord<StudyRecord,StudyRecord|null>({table:'studies',initial:item=>{
  if(!item)throw Error('STUDY_NOT_FOUND');
  return item;
}});
export function getStudy(tx:Tx,id:string):StudyRecord|undefined{
  const row=tx.db.prepare('SELECT data FROM studies WHERE id=?').get(id);
  return row&&JSON.parse(String(row.data));
}
export function listStudies(tx:Tx):StudySummary[]{
  return tx.db.prepare("SELECT json_remove(data,'$.brief','$.source','$.receipt') AS item FROM studies ORDER BY rowid DESC")
    .all().map(row=>JSON.parse(String(row.item)));
}
function destination(settings:ReceiverSettings,id:string){
  const target=settings.targets.find(t=>t.id===id&&t.kind==='local'&&t.roles.includes('backtest'));
  return target&&{python:settings.python,target};
}
type Input={id:string;model:ModelChoice}|{id:string;destination:NonNullable<ReturnType<typeof destination>>};
const iso=(date:string)=>new Date(date).toISOString();

export function createStudyTask(workers:Workers,ask:Ask,receive=callTarget){
  return workflowJob<Input,{phase:'run'},null>({
    name:'alphazonai.study',initial:()=>({phase:'run'}),
    abort:({input},api,ctx)=>api.commit(async tx=>{
      Object.assign(await tx.edit(StudyRecord,input.id,null),{status:'failed',error:'STUDY_ABORTED'});
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{run:async({input},api,ctx)=>{
      const {id}=input;
      let update:Partial<StudyRecord>;
      try{
        const record=(await api.snapshot(StudyRecord,id,ctx))!;
        const {config,researchEnd}=record;
        if('model' in input){
          const lineage=record.parents&&await api.transaction(tx=>({
            generation:record.generation,
            parents:record.parents!.map(key=>{
              const {id,title,source,generation=1}=getStudy(tx,key)!;
              return {id,title,source,generation};
            }),
            feedback:record.feedback?.map(key=>{
              const {id,factors,start,end,target,retrospective,receipt}=getStudy(tx,key)!;
              const {factor,rank,costs,sessions,coverage,execution}=receipt!.metrics.study;
              return {id,factors,start,end,target,retrospective,factor,rank,costs,coverage,execution,
                sessions:sessions&&{sessions:sessions.sessions,regimes:sessions.regimes,zeroTradeDays:sessions.zeroTradeDays,
                  mean:sessions.mean,stdDev:sessions.stdDev,annualizedSharpe:sessions.annualizedSharpe,
                  invalidSessions:sessions.invalidSessions.length}};
            }),
          }));
          const prompt=JSON.stringify({brief:record.brief,config,researchEnd,...lineage});
          const answer=await ask(api,ctx,'study:factor',prompt,{ownerId:id,model:input.model});
          const {title,source}=nativeFactor.parse(json(answer));
          if(!title.trim()||!title.isWellFormed()||[...title.trim()].length>96||!source.trim()||
             !source.isWellFormed()||Buffer.byteLength(source)>256000)throw Error('STUDY_FACTOR_INVALID');
          update={status:'ready',title:title.trim(),source};
        }else{
          const factors=await api.transaction(tx=>record.factors!.map(id=>{
            const factor=getStudy(tx,id)!;
            return {id,title:factor.title!,source:factor.source!};
          }));
          const settings=await workers.nautilusSettings();
          if(!isDeepStrictEqual(destination(settings,record.target!),input.destination))throw Error('STRATEGY_TARGET_CHANGED');
          const receipt=await receive(settings,record.target!,{id,start:iso(record.start!),end:iso(record.end!),
            research_end:iso(researchEnd),study:{config,execute:record.execute!,factors,
              ...(record.retrospective?{retrospective:true}:{})}},api.signal);
          update={status:'completed',receipt};
        }
      }catch(e){
        if(api.signal.aborted)throw e;
        const error=e instanceof Error&&/^(STUDY|STRATEGY|MODEL)_[A-Z_]+$/.test(e.message)?e.message:
          'model' in input?'STUDY_FACTOR_INVALID':'STRATEGY_BACKTEST_FAILED';
        update={status:'failed',error};
      }
      return api.commit(async tx=>{
        Object.assign(await tx.edit(StudyRecord,id,null),update);
        return {status:'terminal',outcome:{status:'completed',result:null}};
      },ctx);
    }},
  });
}

type Admission={root:Pick<Store,'commit'>;ctx:Context;raw:unknown;settings:ReceiverSettings;
  model:()=>Promise<ModelChoice>;Study:ReturnType<typeof createStudyTask>};
const failure=(status:number,code:string)=>({status,body:{code}});
export async function submitStudy({root,ctx,raw,settings,model,Study}:Admission){
  const parsed=request.safeParse(raw);
  if(!parsed.success)return failure(400,'BAD_REQUEST');
  const data=parsed.data,{id}=data;
  function prior(tx:Tx){
    const item=getStudy(tx,id);
    if(!item)return;
    // Compare optional request fields even when omitted on retry.
    const defaults={retrospective:false,parents:undefined,feedback:undefined};
    return isDeepStrictEqual({...defaults,...item},{...item,...defaults,...data})?
      {status:200,body:{id,status:item.status}}:failure(409,'STUDY_ID_CONFLICT');
  }
  const existing=await root.commit(prior,ctx);
  if(existing)return existing;
  const choice=data.action==='generate'?await model():undefined;
  return root.commit(async tx=>{
    const duplicate=prior(tx);
    if(duplicate)return duplicate;
    const createdAt=Date.now();
    let item:StudyRecord;
    if(data.action==='generate'){
      let generation=1;
      for(const key of data.parents??[]){
        const parent=getStudy(tx,key);
        if(parent?.action!=='generate'||parent.status!=='ready')return failure(409,'STUDY_FACTOR_NOT_READY');
        if(!isDeepStrictEqual(parent.config,data.config))return failure(409,'STUDY_CONFIG_MISMATCH');
        if(parent.researchEnd>data.researchEnd)return failure(400,'STUDY_LINEAGE_DATES');
        generation=Math.max(generation,(parent.generation??1)+1);
      }
      for(const key of data.feedback??[]){
        const replay=getStudy(tx,key);
        if(replay?.action!=='replay'||replay.status!=='completed'||!replay.receipt||
          !replay.factors!.some(f=>data.parents?.includes(f)))return failure(409,'STUDY_FEEDBACK_INVALID');
        if(replay.end!>data.researchEnd||replay.researchEnd>data.researchEnd)return failure(400,'STUDY_LINEAGE_DATES');
      }
      const task=await tx.enqueue(Study,{id,model:choice!});
      item={...data,generation,task,createdAt,status:'generating'};
    }else{
      const local=destination(settings,data.target);
      if(!local)return failure(404,'STRATEGY_TARGET_MISSING');
      const factors=data.factors.map(id=>getStudy(tx,id));
      if(factors.some(f=>f?.action!=='generate'||f.status!=='ready'))return failure(409,'STUDY_FACTOR_NOT_READY');
      const config=factors[0]!.config;
      if(factors.some(f=>!isDeepStrictEqual(f!.config,config)))return failure(409,'STUDY_CONFIG_MISMATCH');
      const researchEnd=factors.map(f=>f!.researchEnd).sort().at(-1)!;
      if(data.start>=data.end||(!data.retrospective&&data.start<researchEnd))return failure(400,'STUDY_REPLAY_DATES');
      const task=await tx.enqueue(Study,{id,destination:local});
      item={...data,config,researchEnd,task,createdAt,status:'backtesting'};
    }
    await tx.edit(StudyRecord,id,item);
    return {status:202,body:{id,status:item.status}};
  },ctx);
}

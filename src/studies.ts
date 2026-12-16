import {factorOperator,readyFactor} from './factor-library.ts';
import {randomUUID} from 'node:crypto';
import {searchLiterature} from './literature.ts';
import {researchWindow} from './windows.ts';
import {isDeepStrictEqual} from 'node:util';
import {z,type JSONType} from 'zod';
import {json,type Ask} from './agent.ts';

import type {ModelChoice} from './model-settings.ts';
import {type Factor,archivePapers,annotatedReading,paperId,readingList,checkResearch,linkResearch} from './papers.ts';
import {nativeFactor,studyDiagnosis,studyPlan,studyLiterature} from './output-contract.ts';
import {tableRecord,workflowJob,type Context,type JobId,type Store,type Tx} from './store.ts';
import {callTarget,strategyId,type ReceiverSettings,type StudyReceipt} from './strategy.ts';

export type Workers={nautilusSettings:()=>Promise<ReceiverSettings>};
const id=z.string().regex(strategyId),date=z.iso.date();
const ids=z.array(id).min(1).refine(values=>new Set(values).size===values.length);
const generationInput={id,brief:z.string().max(8000).trim().min(1),query:z.string().max(300).trim().min(1),
  config:z.record(z.string(),z.json())};
const validSource=(source:string)=>source.trim().length>0&&source.isWellFormed()&&Buffer.byteLength(source)<=256000;
const validTitle=(title:string)=>title.trim().length>0&&title.isWellFormed()&&[...title.trim()].length<=96;
const request=z.discriminatedUnion('action',[
  z.strictObject({action:z.literal('import'),id,title:z.string().refine(validTitle).transform(value=>value.trim()),
    source:z.string().refine(validSource),config:generationInput.config,researchEnd:date}),
  z.strictObject({action:z.literal('generate'),...generationInput,
    parents:ids.optional(),feedback:ids.optional(),researchEnd:date}),
  z.strictObject({action:z.literal('research'),...generationInput,target:z.string().min(1),
    start:date,end:date,generations:z.int().positive().default(3),execute:z.boolean()}),
  z.strictObject({action:z.literal('replay'),id,factors:ids,
    target:z.string().min(1),start:date,end:date,execute:z.boolean(),retrospective:z.boolean().optional()}),
]);
export type FactorSkill=`factor-${ReturnType<typeof factorOperator>}`;
function generationSkill({parents,feedback}:{parents?:string[];feedback?:string[]}){
  const operator=factorOperator(parents,feedback);
  return {operator,skill:`factor-${operator}`} as const;
}
export type StudyRecord={
  id:string;action:'generate'|'import'|'replay'|'research';task?:JobId<null>;createdAt:number;researchEnd:string;config:Record<string,JSONType>;
  status:'generating'|'ready'|'backtesting'|'completed'|'blocked'|'failed';error?:string;blockedCallId?:string;
  researchId?:string;query?:string;generations?:number;rounds?:{factor:string;replay?:string}[];
  literature?:Awaited<ReturnType<typeof searchLiterature>>;
  newPaperIds?:string[];followupPaperIds?:string[];
  hypothesis?:string;references?:z.infer<typeof nativeFactor>['references'];
  plan?:string;synthesis?:string;diagnosis?:string;followupQuery?:string;followupError?:string;
  operator?:ReturnType<typeof factorOperator>|'import';skill?:FactorSkill;
  parents?:string[];feedback?:string[];generation?:number;
  brief?:string;title?:string;source?:string;factors?:string[];target?:string;start?:string;end?:string;execute?:boolean;
  retrospective?:boolean;receipt?:StudyReceipt;
};
export type StudySummary=Omit<StudyRecord,'brief'|'source'|'receipt'|'literature'|'plan'|'synthesis'>;
export const StudyRecord=tableRecord<StudyRecord,StudyRecord|null>({table:'studies',initial:item=>{
  if(!item)throw Error('STUDY_NOT_FOUND');
  return item;
}});
export function getStudy(tx:Tx,id:string):StudyRecord|undefined{
  const row=tx.db.prepare('SELECT data FROM studies WHERE id=?').get(id);
  return row&&JSON.parse(String(row.data));
}
export function listStudies(tx:Tx):StudySummary[]{
  return tx.db.prepare("SELECT json_remove(data,'$.brief','$.source','$.receipt','$.literature','$.plan','$.synthesis') AS item FROM studies ORDER BY rowid DESC")
    .all().map(row=>JSON.parse(String(row.item)));
}
function destination(settings:ReceiverSettings,id:string){
  const target=settings.targets.find(t=>t.id===id&&t.kind==='local'&&t.roles.includes('backtest'));
  return target&&{python:settings.python,target};
}
type StudyModels={lead:ModelChoice;research:ModelChoice;coder:ModelChoice;diagnostician?:ModelChoice};
type Input={id:string;models?:StudyModels;destination?:NonNullable<ReturnType<typeof destination>>};

async function nextFactor(tx:Tx,root:StudyRecord){
  const rounds=root.rounds!,previous=rounds.at(-1);
  const id=randomUUID();
  const lineage=previous?{parents:[previous.factor],feedback:[previous.replay!]}:{};
  rounds.push({factor:id});
  root.status='generating';
  await tx.edit(StudyRecord,id,{action:'generate',id,task:root.task,researchId:root.id,createdAt:Date.now(),
    config:root.config,brief:root.brief,query:root.query,generation:rounds.length,
    researchEnd:previous?(await tx.edit(StudyRecord,previous.replay!,null)).end!:root.start!,status:'generating',
    ...lineage,...generationSkill(lineage)});
}
function activeId(root:StudyRecord){
  const current=root.rounds?.at(-1);
  return current?.replay??current?.factor??root.id;
}

const iso=(date:string)=>new Date(date).toISOString();

export function createStudyTask(workers:Workers,ask:Ask,receive=callTarget,search=searchLiterature){
  return workflowJob<Input,{phase:'run'},null>({
    name:'alphazonai.study',initial:()=>({phase:'run'}),
    abort:({input},api,ctx)=>api.commit(async tx=>{
      const root=await tx.edit(StudyRecord,input.id,null);
      const failure={status:'failed',error:'STUDY_ABORTED'};
      Object.assign(root,failure);
      if(root.rounds)Object.assign(await tx.edit(StudyRecord,activeId(root),null),failure);
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{run:async({input},api,ctx)=>{
      const root=(await api.snapshot(StudyRecord,input.id,ctx))!;
      const id=activeId(root);
      let update:Partial<StudyRecord>,research:Factor|undefined;
      try{
        const record=root.id===id?root:(await api.snapshot(StudyRecord,id,ctx))!;
        const {config,researchEnd}=record;
        if(record.action==='generate'){
          const lineage=record.parents&&await api.transaction(tx=>({
            generation:record.generation,
            parents:record.parents!.map(key=>{
              const {id,title,source,hypothesis,generation=1}=getStudy(tx,key)!;
              return {id,title,source,hypothesis,generation};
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
          const models=input.models!;
          const owner=(model:ModelChoice)=>({ownerId:id,model});
          const {query,brief}=record;
          if(!query)throw Error('STUDY_QUERY_REQUIRED');
          let {diagnosis,followupQuery,followupError,followupPaperIds,literature}=record;
          if(!literature){
            literature=await search(query,api.signal,researchEnd);
            await api.transaction(async tx=>{
              (await tx.edit(StudyRecord,id,null)).literature=literature;
              await archivePapers(tx,literature!);
            });
          }
          let plan=root.plan;
          if(!plan){
            const scope=JSON.stringify({brief,query,config,researchEnd,generations:root.generations});
            plan=studyPlan.parse(json(await ask(api,ctx,'study:plan',scope,owner(models.lead)))).plan;
            await api.transaction(async tx=>{(await tx.edit(StudyRecord,root.id,null)).plan=plan;});
          }
          if(lineage?.feedback?.length&&!diagnosis){
            const prior=JSON.stringify({query,researchEnd,feedback:lineage.feedback});
            const result=studyDiagnosis.parse(json(await ask(api,ctx,'study:diagnosis',prior,owner(models.diagnostician!))));
            diagnosis=result.diagnosis.trim();
            if(!diagnosis)throw Error('STUDY_DIAGNOSIS_INVALID');
            followupQuery=query.toLowerCase()==='stock '+result.topic?result.topic:'stock '+result.topic;
            try{
              const extra=await search(followupQuery,api.signal,researchEnd,undefined,true);
              followupPaperIds=extra.map(paperId);
              literature=[...literature,...extra];
            }catch(e){
              if(api.signal.aborted||!(e instanceof Error)||e.message!=='STUDY_LITERATURE_UNAVAILABLE')throw e;
              followupError=e.message;
            }
          }
          const papers=await api.transaction(async tx=>{
            const rows=await archivePapers(tx,literature!);
            const item=await tx.edit(StudyRecord,id,null);
            // Resume with the same reading assignment even if a parallel study added notes.
            item.newPaperIds??=rows.filter(p=>!p.notes).map(p=>p.id);
            const docs=rows.map(({factors,...doc})=>item.newPaperIds!.includes(doc.id)?{...doc,notes:undefined}:doc);
            Object.assign(item,{literature:docs,diagnosis,followupQuery,followupError,followupPaperIds});
            return docs;
          });
          const context={plan,query,researchEnd,diagnosis,followupQuery,followupError,followupPaperIds};
          const reading=JSON.stringify({...context,literature:readingList(papers)});
          const {notes,synthesis}=studyLiterature.parse(json(await ask(api,ctx,'study:literature',reading,owner(models.research))));
          const annotated=annotatedReading(papers,notes);
          const prompt=JSON.stringify({...context,brief,config,synthesis,literature:annotated,...lineage});
          const reply=await ask(api,ctx,'study:factor',prompt,{...owner(models.coder),skill:record.skill});
          const answer={...nativeFactor.parse(json(reply)),notes};
          const {title,source,hypothesis,references}=answer;
          if(!validTitle(title)||!validSource(source))throw Error('STUDY_FACTOR_INVALID');
          checkResearch(papers,answer);
          research=answer;
          update={status:'ready',synthesis,title:title.trim(),source,hypothesis,references};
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
          root.status==='generating'?'STUDY_FACTOR_INVALID':'STRATEGY_BACKTEST_FAILED';
        update={status:'failed',error};
      }
      return api.commit(async tx=>{
        if(research)await linkResearch(tx,id,research);
        Object.assign(await tx.edit(StudyRecord,id,null),update);
        if(root.rounds){
          const plan=await tx.edit(StudyRecord,input.id,null),rounds=plan.rounds!;
          if(update.status==='failed')Object.assign(plan,update);
          else if(update.status==='ready'){
            const replay=randomUUID();
            rounds.at(-1)!.replay=replay;
            const window=researchWindow(plan.start!,plan.end!,plan.generations!,rounds.length-1);
            const factor=await tx.edit(StudyRecord,id,null);
            await tx.edit(StudyRecord,replay,{id:replay,task:plan.task,action:'replay',researchId:plan.id,
              createdAt:Date.now(),status:'backtesting',target:plan.target,config:plan.config,execute:plan.execute,
              factors:[id],researchEnd:factor.researchEnd,...window});
            plan.status='backtesting';
          }else if(rounds.length<plan.generations!)await nextFactor(tx,plan);
          else plan.status='completed';
          if(plan.status==='generating'||plan.status==='backtesting')return {status:'running',checkpoint:{phase:'run'}};
        }
        return {status:'terminal',outcome:{status:'completed',result:null}};
      },ctx);
    }},
  });
}

type Admission={root:Pick<Store,'commit'>;ctx:Context;raw:unknown;settings:ReceiverSettings;
  models:(diagnose:boolean)=>Promise<StudyModels>;Study:ReturnType<typeof createStudyTask>};
const failure=(status:number,code:string)=>({status,body:{code}});
export async function submitStudy({root,ctx,raw,settings,models,Study}:Admission){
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
  const selected=data.action==='generate'||data.action==='research'
    ?await models(data.action==='research'?data.generations>1:!!data.feedback?.length):undefined;
  return root.commit(async tx=>{
    const duplicate=prior(tx);
    if(duplicate)return duplicate;
    const createdAt=Date.now();
    let item:StudyRecord;
    if(data.action==='import'){
      await tx.edit(StudyRecord,id,{...data,operator:'import',createdAt,generation:1,status:'ready'});
      return {status:201,body:{id,status:'ready'}};
    }
    if(data.action==='research'){
      const local=destination(settings,data.target);
      if(!local)return failure(404,'STRATEGY_TARGET_MISSING');
      try{researchWindow(data.start,data.end,data.generations);}catch{return failure(400,'STUDY_RESEARCH_DATES');}
      const task=await tx.enqueue(Study,{id,models:selected,destination:local});
      item={...data,task,createdAt,status:'generating',researchEnd:data.start,rounds:[]};
      await nextFactor(tx,item);
    }else if(data.action==='generate'){
      let generation=1;
      for(const key of data.parents??[]){
        const parent=getStudy(tx,key);
        if(!parent||!readyFactor(parent))return failure(409,'STUDY_FACTOR_NOT_READY');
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
      const task=await tx.enqueue(Study,{id,models:selected});
      item={...data,...generationSkill(data),generation,task,createdAt,status:'generating'};
    }else{
      const local=destination(settings,data.target);
      if(!local)return failure(404,'STRATEGY_TARGET_MISSING');
      const factors=data.factors.map(id=>getStudy(tx,id));
      if(factors.some(f=>!readyFactor(f)))return failure(409,'STUDY_FACTOR_NOT_READY');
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

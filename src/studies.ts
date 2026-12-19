import {factorOperator,readyFactor} from './factor-library.ts';
import {randomUUID} from 'node:crypto';
import {searchLiterature} from './literature.ts';
import {researchWindow} from './windows.ts';
import {isDeepStrictEqual} from 'node:util';
import {z,type JSONType} from 'zod';
import {json,type Ask} from './agent.ts';

import type {ModelChoice} from './model-settings.ts';
import {type Factor,archivePapers,annotatedReading,paperId,readingList,checkResearch,linkResearch} from './papers.ts';
import {nativeFactor,parentDiagnosis,studyDiagnosis,studyPlan,studyLiterature} from './output-contract.ts';
import {tableRecord,workflowJob,type Context,type JobId,type Store,type Tx} from './store.ts';
import {compareReceipts,type Comparison} from './comparison.ts';
import {targetSummary,type TargetSummary,callTarget,strategyId,type ReceiverSettings,type StudyReceipt} from './strategy.ts';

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
    start:date,end:date,fixedGenerations:z.boolean().optional(),generations:z.int().positive().default(3),execute:z.boolean()}),
  z.strictObject({action:z.literal('replay'),id,factors:ids,fromReplay:id.optional(),
    target:z.string().min(1),start:date,end:date,execute:z.boolean(),retrospective:z.boolean().optional()}),
]);
export type FactorSkill=`factor-${ReturnType<typeof factorOperator>}`;
function generationSkill({parents,feedback}:{parents?:string[];feedback?:string[]}){
  const operator=factorOperator(parents,feedback);
  return {operator,skill:`factor-${operator}`} as const;
}
type Round={
  factor:string;replay?:string;baselineReplay?:string;comparison?:Comparison;
  diagnosis?:string;decision?:'improve'|'keep'|'stop';selectedFactor?:string;topic?:string;
};
export type StudyRecord={
  id:string;action:'generate'|'import'|'replay'|'research';task?:JobId<null>;createdAt:number;researchEnd:string;config:Record<string,JSONType>;
  status:'generating'|'ready'|'backtesting'|'completed'|'blocked'|'failed';error?:string;blockedCallId?:string;
  researchId?:string;query?:string;generations?:number;rounds?:Round[];fixedGenerations?:boolean;
  environment?:Omit<TargetSummary,'dates'>;fromReplay?:string;repairOf?:string;failedReplay?:string;
  detail?:{type:string;line:number;field?:string;index:number};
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
    .all().map(row=>{
      const item:StudySummary=JSON.parse(String(row.item));
      for(const round of item.rounds??[])delete round.comparison;
      return item;
    });
}
function destination(settings:ReceiverSettings,id:string){
  const target=settings.targets.find(t=>t.id===id&&t.kind==='local'&&t.roles.includes('backtest'));
  return target&&{python:settings.python,target};
}
type StudyModels={lead:ModelChoice;research:ModelChoice;coder:ModelChoice;diagnostician?:ModelChoice};
type Input={id:string;dates?:string[];models?:StudyModels;destination?:NonNullable<ReturnType<typeof destination>>};

async function nextFactor(tx:Tx,root:StudyRecord){
  const rounds=root.rounds!,previous=rounds.at(-1);
  const id=randomUUID();
  const lineage=previous?{parents:[previous.selectedFactor??previous.factor],
    feedback:previous.baselineReplay?[previous.replay!,previous.baselineReplay]:[previous.replay!],
    diagnosis:previous.diagnosis}:{};
  rounds.push({factor:id});
  root.status='generating';
  await tx.edit(StudyRecord,id,{action:'generate',id,task:root.task,researchId:root.id,createdAt:Date.now(),
    config:root.config,brief:root.brief,query:root.query,generation:rounds.length,
    researchEnd:previous?(await tx.edit(StudyRecord,previous.replay!,null)).end!:root.start!,status:'generating',
    ...lineage,...generationSkill(lineage)});
}
function activeId(root:StudyRecord){
  const current=root.rounds?.at(-1);
  return current?.baselineReplay??current?.replay??current?.factor??root.id;
}

function feedback({factors,start,end,target,retrospective,receipt}:StudyRecord,parents?:string[]){
  const {factor:{...factor}={},rank,icSamples,costs,sessions,coverage,execution}=receipt!.metrics.study;
  delete (factor as Record<string,unknown>).picks;
  const {daily,...summary}=sessions??{};
  return {start,end,target,retrospective,factor,rank,icSamples,costs,coverage,execution,
    factorCount:factors!.length,parentIndices:parents?.flatMap((id,i)=>factors!.includes(id)?[i]:[]),
    sessions:sessions&&{...summary,invalidSessions:sessions.invalidSessions.length}};
}

// Use a single header for long tables in diagnostic prompts. Receipts retain the original rows.
function diagnosticTable(value:unknown):unknown{
  if(!value||typeof value!=='object')return value;
  if(!Array.isArray(value))return Object.fromEntries(Object.entries(value)
    .map(([key,item])=>[key,key==='examples'?item:diagnosticTable(item)]));
  if(value.length<8||value.some(row=>!row||typeof row!=='object'||Array.isArray(row)))return value;
  const columns=Object.keys(value[0]);
  if(!columns.length||!value.every(row=>isDeepStrictEqual(Object.keys(row),columns)
    &&Object.values(row).every(v=>v===null||typeof v!=='object')))return value;
  return {columns,rows:value.map(row=>Object.values(row))};
}

async function addReplay(tx:Tx,plan:StudyRecord,factorId:string,dates?:string[]){
  const id=randomUUID(),factor=await tx.edit(StudyRecord,factorId,null);
  const window=researchWindow(plan.start!,plan.end!,plan.generations!,plan.rounds!.length-1,dates);
  await tx.edit(StudyRecord,id,{id,task:plan.task,action:'replay',researchId:plan.id,environment:plan.environment,
    createdAt:Date.now(),status:'backtesting',target:plan.target,config:plan.config,execute:plan.execute,
    factors:[factor.id],researchEnd:factor.researchEnd,...window});
  plan.status='backtesting';
  return id;
}

const iso=(date:string)=>new Date(date).toISOString();

export function createStudyTask(workers:Workers,ask:Ask,receive=callTarget,search=searchLiterature){
  return workflowJob<Input,{phase:'run';diagnose?:boolean},null>({
    name:'alphazonai.study',initial:()=>({phase:'run'}),
    abort:({input,state},api,ctx)=>api.commit(async tx=>{
      const root=await tx.edit(StudyRecord,input.id,null);
      const failure={status:'failed',error:'STUDY_ABORTED'};
      Object.assign(root,failure);
      if(root.rounds&&!state.checkpoint.diagnose)Object.assign(await tx.edit(StudyRecord,activeId(root),null),failure);
      return {status:'terminal',outcome:{status:'aborted'}};
    },ctx),
    phases:{run:async({input,state},api,ctx)=>{
      const root=(await api.snapshot(StudyRecord,input.id,ctx))!;
      const id=state.checkpoint.diagnose?root.id:activeId(root);
      const market={target:root.target,marketContext:input.destination?.target.marketContext,
        environment:root.environment&&{...root.environment,revision:undefined},
        execute:root.execute,initialCutoff:root.researchEnd};
      const current=root.rounds?.at(-1),previous=root.rounds?.at(-2);
      let conclusion:Partial<Round>|undefined;
      let update:Partial<StudyRecord>,research:Factor|undefined;
      try{
        const record=root.id===id?root:(await api.snapshot(StudyRecord,id,ctx))!;
        const {config,researchEnd}=record;
        if(record.action==='research'){
          const round=current!;
          const candidate=(await api.snapshot(StudyRecord,round.replay!))!;
          const baseline=round.baselineReplay&&await api.snapshot(StudyRecord,round.baselineReplay);
          const comparison=baseline?await compareReceipts(input.destination!.python,baseline.receipt!,candidate.receipt!,api.signal):undefined;
          const reports=await api.transaction(tx=>(baseline?[candidate,baseline]:[candidate]).map(replay=>{
            const {hypothesis,title}=getStudy(tx,replay.factors![0])!;
            const report=feedback(replay);
            return {...report,factor:diagnosticTable(report.factor),role:replay===candidate?'candidate':'baseline',title,hypothesis};
          }));
          const {daily,...comparisonSummary}=comparison??{};
          const continuation={researchEnd:candidate.end,feedback:reports,
            comparison:comparison&&{...comparisonSummary,days:daily?.length},final:root.rounds!.length===root.generations};
          const prompt=JSON.stringify({...market,brief:root.brief,query:root.query,plan:root.plan,config,...continuation});
          const {diagnosis,topic,action}=studyDiagnosis.parse(json(await ask(api,ctx,'study:diagnosis:'+candidate.id,
            prompt,{ownerId:root.id,model:input.models!.diagnostician!,generation:root.rounds!.length,continuation})));
          if(!diagnosis.trim())throw Error('STUDY_DIAGNOSIS_INVALID');
          conclusion={comparison,diagnosis,topic,decision:action,
            selectedFactor:action==='stop'?undefined:action==='keep'&&baseline?baseline.factors![0]:round.factor};
          update={diagnosis};
        }else if(record.action==='generate'){
          const lineage=record.parents&&await api.transaction(tx=>({
            generation:record.generation,
            parents:record.parents!.map(key=>{
              const {title,source,hypothesis,generation=1}=getStudy(tx,key)!;
              return {title,source,hypothesis,generation};
            }),
            feedback:record.feedback?.map(key=>feedback(getStudy(tx,key)!,record.parents)),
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
          let topic=previous?.topic;
          if(lineage?.feedback?.length&&!diagnosis){
            const prior=JSON.stringify({...market,query,brief,config,researchEnd,parents:lineage.parents,feedback:lineage.feedback});
            const result=parentDiagnosis.strip().parse(json(await ask(api,ctx,'study:diagnosis',prior,owner(models.diagnostician!))));
            diagnosis=result.diagnosis.trim();
            if(!diagnosis)throw Error('STUDY_DIAGNOSIS_INVALID');
            topic=result.topic;
          }
          if(topic&&!followupQuery){
            followupQuery=query.toLowerCase()==='stock '+topic?topic:'stock '+topic;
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
            const item=await tx.edit(StudyRecord,id,null);
            if(item.newPaperIds)return item.literature as NonNullable<Factor['papers']>;
            const rows=await archivePapers(tx,literature!);
            // Resume with the same reading assignment even if a parallel study added notes.
            item.newPaperIds=rows.filter(p=>!p.notes).map(p=>p.id);
            const docs=rows.map(({factors,...doc})=>doc);
            Object.assign(item,{literature:docs,diagnosis,followupQuery,followupError,followupPaperIds});
            return docs;
          });
          const evaluation=root.rounds&&researchWindow(root.start!,root.end!,root.generations!,root.rounds.length-1,input.dates);
          const window={researchEnd,evaluation,diagnosis,followupQuery,followupError,followupPaperIds};
          const context={...market,brief,config,query,...window};
          let plan=root.plan;
          const repair=record.repairOf?await api.snapshot(StudyRecord,record.repairOf):undefined;
          const {notes,synthesis}=repair?{notes:[],synthesis:repair.synthesis}:
            studyLiterature.parse(json(await ask(api,ctx,'study:literature',
              JSON.stringify({...context,plan,literature:readingList(papers)}),owner(models.research))));
          const annotated=repair?readingList(papers):annotatedReading(papers,notes);
          if(!plan){
            const scope=JSON.stringify({...context,synthesis,literature:annotated,generations:root.generations});
            plan=studyPlan.parse(json(await ask(api,ctx,'study:plan',scope,owner(models.lead)))).plan;
            await api.transaction(async tx=>{(await tx.edit(StudyRecord,root.id,null)).plan=plan;});
          }
          const continuation={...window,synthesis,literature:annotated,...lineage,
            repair:repair&&{title:repair.title,source:repair.source,hypothesis:repair.hypothesis,
              references:repair.references,error:record.detail}};
          const prompt=JSON.stringify({...market,brief,config,query,plan,...continuation});
          const reply=await ask(api,ctx,'study:factor',prompt,{...owner(models.coder),skill:record.skill,
            generation:record.generation,continuation:repair?{repair:continuation.repair}:continuation});
          const answer={...nativeFactor.parse(json(reply)),notes};
          // A code correction cannot redefine the experiment or change its citations.
          if(repair)Object.assign(answer,{title:repair.title,hypothesis:repair.hypothesis,references:repair.references});
          const {title,source,hypothesis,references}=answer;
          if(!validTitle(title)||!validSource(source))throw Error('STUDY_FACTOR_INVALID');
          checkResearch(papers,answer);
          research={...answer,papers};
          update={status:'ready',synthesis,title:title.trim(),source,hypothesis,references,
            literature:papers.map(p=>({...p,notes:p.notes??notes.find(n=>n.paperId===p.id)}))};
        }else{
          const factors=await api.transaction(tx=>record.factors!.map(id=>{
            const factor=getStudy(tx,id)!;
            return {id,title:factor.title!,source:factor.source!};
          }));
          const settings=await workers.nautilusSettings();
          if(!isDeepStrictEqual(destination(settings,record.target!),input.destination))throw Error('STRATEGY_TARGET_CHANGED');
          const receipt=await receive(settings,record.target!,{id,start:iso(record.start!),end:iso(record.end!),
            research_end:iso(researchEnd),...(record.environment?{profileRevision:record.environment.revision}:{}),study:{config,execute:record.execute!,factors,
              ...(record.retrospective?{retrospective:true}:{})}},api.signal);
          update={status:'completed',receipt};
        }
      }catch(e){
        if(api.signal.aborted)throw e;
        const error=e instanceof Error&&/^(STUDY|STRATEGY|MODEL)_[A-Z_]+$/.test(e.message)?e.message:
          root.status==='generating'?'STUDY_FACTOR_INVALID':'STRATEGY_BACKTEST_FAILED';
        update={status:'failed',error,detail:error==='STRATEGY_FACTOR_ERROR'?(e as StudyRecord).detail:undefined};
      }
      return api.commit(async tx=>{
        if(research)await linkResearch(tx,id,research);
        Object.assign(await tx.edit(StudyRecord,id,null),update);
        if(root.rounds){
          const plan=await tx.edit(StudyRecord,input.id,null),rounds=plan.rounds!;
          const round=rounds.at(-1)!;
          const running={status:'running',checkpoint:{phase:'run'}} as const;
          if(conclusion){
            Object.assign(round,conclusion);
            if(rounds.length===plan.generations||(!plan.fixedGenerations&&round.decision==='stop'))plan.status='completed';
            else {
              await nextFactor(tx,plan);
              return running;
            }
          }else if(update.status==='failed'){
            const factor=await tx.edit(StudyRecord,round.factor,null);
            if(update.detail&&id===round.replay&&!factor.repairOf){
              const revision=randomUUID();
              await tx.edit(StudyRecord,revision,{...factor,id:revision,createdAt:Date.now(),status:'generating',
                repairOf:factor.id,failedReplay:id,detail:update.detail,title:undefined,source:undefined,
                references:undefined,hypothesis:undefined,newPaperIds:[]});
              round.factor=revision;
              delete round.replay;
              plan.status='generating';
              return running;
            }
            Object.assign(plan,update);
          }else if(update.status==='ready'){
            round.replay=await addReplay(tx,plan,id,input.dates);
            return running;
          }else if(previous&&!round.baselineReplay){
            round.baselineReplay=await addReplay(tx,plan,previous.selectedFactor??previous.factor,input.dates);
            return running;
          }else{
            plan.status='generating';
            return {status:'running',checkpoint:{phase:'run',diagnose:true}};
          }
        }
        if(update.status==='failed')return {status:'terminal',outcome:{status:'failed',error:{message:update.error!}}};
        return {status:'terminal',outcome:{status:'completed',result:null}};
      },ctx);
    }},
  });
}

type Admission={describe?:typeof targetSummary;root:Pick<Store,'commit'>;ctx:Context;raw:unknown;settings:ReceiverSettings;
  models:(diagnose:boolean)=>Promise<StudyModels>;Study:ReturnType<typeof createStudyTask>};
const failure=(status:number,code:string)=>({status,body:{code}});
export async function submitStudy({root,ctx,raw,settings,models,Study,describe=targetSummary}:Admission){
  const parsed=request.safeParse(raw);
  if(!parsed.success)return failure(400,'BAD_REQUEST');
  const data=parsed.data,{id}=data;
  function prior(tx:Tx){
    const item=getStudy(tx,id);
    if(!item)return;
    // Compare optional request fields even when omitted on retry.
    const defaults={retrospective:false,parents:undefined,feedback:undefined,fromReplay:undefined,fixedGenerations:false};
    return isDeepStrictEqual({...defaults,...item},{...item,...defaults,...data})?
      {status:200,body:{id,status:item.status}}:failure(409,'STUDY_ID_CONFLICT');
  }
  const existing=await root.commit(prior,ctx);
  if(existing)return existing;
  const local='target' in data?destination(settings,data.target):undefined;
  let dates:string[]|undefined,environment:StudyRecord['environment'];
  if(data.action==='research'||data.action==='replay'){
    if(!local)return failure(404,'STRATEGY_TARGET_MISSING');
    const summary=await describe(settings,data.target);
    if(summary?.error)return failure(400,summary.error);
    if(summary?.observationOnly){
      if(data.execute)return failure(400,'STRATEGY_PLAN_INVALID');
      // The ordered tape and sidecar use the entire UTC request window.
      const days=(Date.parse(data.end)-Date.parse(data.start))/86_400_000;
      const admitted=new Set(summary.dates.filter(d=>data.start<=d&&d<data.end));
      if(days<=0||admitted.size!==days)return failure(400,'STRATEGY_BACKTEST_DATES');
    }
    if(summary)({dates,...environment}=summary);
    if(data.action==='replay'&&dates&&!dates.some(d=>d>=data.start&&d<data.end))
      return failure(400,'STRATEGY_BACKTEST_DATES');
    if(data.action==='research'){
      try{researchWindow(data.start,data.end,data.generations,0,dates);}catch{return failure(400,'STUDY_RESEARCH_DATES');}
    }
  }
  const selected=data.action==='generate'||data.action==='research'
    ?await models(data.action==='research'||!!data.feedback?.length):undefined;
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
      const task=await tx.enqueue(Study,{id,models:selected,destination:local,dates});
      item={...data,environment,task,createdAt,status:'generating',researchEnd:data.start,rounds:[]};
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
      if(data.fromReplay&&getStudy(tx,data.fromReplay)?.action!=='replay')return failure(400,'STUDY_FEEDBACK_INVALID');
      const factors=data.factors.map(id=>getStudy(tx,id));
      if(factors.some(f=>!readyFactor(f)))return failure(409,'STUDY_FACTOR_NOT_READY');
      const config=factors[0]!.config;
      if(factors.some(f=>!isDeepStrictEqual(f!.config,config)))return failure(409,'STUDY_CONFIG_MISMATCH');
      const researchEnd=factors.map(f=>f!.researchEnd).sort().at(-1)!;
      if(data.start>=data.end||(!data.retrospective&&data.start<researchEnd))return failure(400,'STUDY_REPLAY_DATES');
      const task=await tx.enqueue(Study,{id,destination:local});
      item={...data,environment,config,researchEnd,task,createdAt,status:'backtesting'};
    }
    await tx.edit(StudyRecord,id,item);
    return {status:202,body:{id,status:item.status}};
  },ctx);
}
